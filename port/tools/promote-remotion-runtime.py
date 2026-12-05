"""只提升已实测的 Remotion ARM64 字节；不构建、不执行输入、不作安全/许可批准。

调用者须保证操作期间源树和输出父目录不被其他进程替换。已有资源以共享静态
门禁和原清单完整性认领；同 profile 只读返回。目录替换由同卷 rename + 回滚完成。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
from uuid import uuid4

ROOT = Path(__file__).absolute().parents[2]
PRODUCER = "reelkiln.promote-remotion-native"
VERSION = "4.0.505"
NATIVE = (
    "remotion.exe", "avcodec-61.dll", "avformat-61.dll", "avfilter-10.dll",
    "avdevice-61.dll", "avutil-59.dll", "swresample-5.dll", "swscale-8.dll",
)
RENDERER = (
    "@remotion/renderer/package.json", "@remotion/cli/package.json",
    "@remotion/cli/remotion-cli.js",
    "@remotion/renderer/dist/options/audio-codec.js",
    "@remotion/renderer/dist/options/browser-executable.js",
    "@remotion/renderer/dist/options/binaries-directory.js",
    "@remotion/renderer/dist/options/chrome-mode.js",
)
SCOPE = "仅提升已实测 ARM64 native 字节及静态完整性；非完整应用、安全审计或再分发许可批准"
BAD_NAME = re.compile(r'[<>:"|?*\x00-\x1f\x7f]')
RESERVED = re.compile(r"^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)", re.I)
HASH = re.compile(r"[a-fA-F0-9]{64}\Z")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def safe_name(name):
    require(isinstance(name, str) and name not in ("", ".", "..")
            and "/" not in name and "\\" not in name
            and not BAD_NAME.search(name) and not name[-1].isspace()
            and not name.endswith(".") and not RESERVED.match(name), "危险文件名")


def relative(value):
    require(isinstance(value, str) and value and not value.startswith("/")
            and "\\" not in value, "相对成员路径非法")
    for part in value.split("/"):
        safe_name(part)
    return value


def path_arg(value):
    """在规范化之前拒绝 ..、设备路径及危险段，不能用 resolve 隐藏链接。"""
    require(isinstance(value, (str, os.PathLike)), "路径非法")
    raw = os.fspath(value)
    require(bool(raw), "空路径")
    path = Path(raw)
    parts = raw.replace("\\", "/").split("/") if os.name == "nt" else raw.split("/")
    if os.name == "nt":
        require(not raw.startswith(("\\\\", "//")), "禁止 UNC/设备路径")
        if re.match(r"^[a-zA-Z]:", raw):
            require(len(raw) > 2 and raw[2] in "/\\", "禁止驱动器相对路径")
            parts = parts[1:]
    for part in parts:
        if part not in ("", "."):
            safe_name(part)
    return path.absolute()


def checked(path, kind=None, missing=False):
    """逐级 lstat，拒绝所有 Windows reparse point（包括 junction）。"""
    current = Path(path.anchor)
    chain = [current]
    for part in path.parts[1:]:
        current = current / part
        chain.append(current)
    for index, current in enumerate(chain):
        try:
            info = current.lstat()
        except FileNotFoundError:
            require(missing, "路径不存在")
            return False
        require(not stat.S_ISLNK(info.st_mode)
                and not (getattr(info, "st_file_attributes", 0) & 0x400), "禁止 symlink/junction/reparse point")
        if index < len(chain) - 1 or kind == "dir":
            require(stat.S_ISDIR(info.st_mode), "路径不是目录")
        elif kind == "file":
            require(stat.S_ISREG(info.st_mode), "路径不是普通文件")
    return True


def read(path):
    checked(path, "file")
    return path.read_bytes()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def digest(value):
    require(isinstance(value, str) and HASH.fullmatch(value), "证据 SHA256 非法")
    return value.lower()


def pairs(items):
    result = {}
    for key, value in items:
        require(key not in result, "JSON 含重复字段")
        result[key] = value
    return result


def decode(data):
    return json.loads(data.decode("utf-8"), object_pairs_hook=pairs)


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8")


def pe(data):
    require(len(data) >= 64 and data[:2] == b"MZ", "MZ/PE 头非法")
    offset = struct.unpack_from("<I", data, 0x3c)[0]
    require(64 <= offset <= len(data) - 24 and data[offset:offset + 4] == b"PE\0\0", "PE 头非法")
    require(struct.unpack_from("<H", data, offset + 4)[0] == 0xaa64, "PE 架构不是 AA64")


def text_license(data):
    text = data.decode("utf-8")
    require(not re.search(r"[\x00-\x08\x0b\x0e-\x1f\x7f]", text), "许可证不是 UTF-8 文本")


def same_path(value, expected):
    actual = path_arg(value)
    checked(actual, "file")
    require(actual == expected, "证据 source 路径不是同一成员")


def index_records(rows, key):
    require(isinstance(rows, list), "证据 files 必须是数组")
    result = {}
    aliases = set()
    for row in rows:
        require(isinstance(row, dict), "证据成员非法")
        name = relative(row[key])
        require(name.lower() not in aliases, "证据含重复/大小写别名成员")
        aliases.add(name.lower())
        digest(row["sha256"])
        result[name] = row
    return result


def license_files(root):
    checked(root, "dir")
    result = {}
    aliases = {}

    def walk(parent, prefix=""):
        for child in sorted(parent.iterdir()):
            name = relative(prefix + child.name)
            alias = name.lower()
            require(alias not in aliases, "许可证含大小写别名")
            aliases[alias] = name
            checked(child)
            if child.is_dir():
                walk(child, name + "/")
            else:
                data = read(child)
                text_license(data)
                result["licenses/" + name] = data

    walk(root)
    require(bool(result), "缺少许可证文本")
    return result


def check_profile(node, directory):
    # 唯一执行的是用户选定的 Node 及本仓库源码；不 import/执行输入资源。
    module = ROOT / "port/src/shared/remotion-profile.mjs"
    checked(module, "file")
    code = ("const {readRemotionProfile}=await import(process.argv[1]);"
            "const r=readRemotionProfile(process.argv[2]);"
            "console.log(JSON.stringify({profileSha256:r.profileSha256}));")
    result = subprocess.run(
        [str(node), "--input-type=module", "-e", code, module.as_uri(), str(directory)],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
    )
    require(result.returncode == 0, "Node readRemotionProfile 静态校验失败")
    claim = decode(result.stdout.encode("utf-8"))
    require(digest(claim["profileSha256"]) == sha(read(directory / "profile.json")), "Node 清单摘要不符")
    return claim["profileSha256"]


def arguments(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    defaults = {
        "build-info": "tmp/arm64-gap-closure/remotion-native-build-info.json",
        "sdk-audit": "tests/tour/remotion-native-sdk-arm64-audit.json",
        "render-audit": "tests/tour/remotion-native-render-arm64-audit.json",
        "sdk-dir": "tmp/arm64-gap-closure/ffmpeg7-sdk",
        "out": "port/vendor/remotion-runtime/win32-arm64",
    }
    for name, default in defaults.items():
        parser.add_argument("--" + name, default=str(ROOT / default))
    parser.add_argument("--engine-dir")
    parser.add_argument("--node", help="受信 Node 可执行文件的绝对路径；默认从 PATH 查找 node")
    return parser.parse_args(argv)


def promote(args):
    output = path_arg(args.out)
    require(output != Path(output.anchor), "输出不能是文件系统根目录")
    checked(output, "dir", missing=True)
    sdk = path_arg(args.sdk_dir)
    checked(sdk, "dir")
    report_paths = [path_arg(value) for value in (args.build_info, args.sdk_audit, args.render_audit)]
    report_bytes = [read(path) for path in report_paths]
    build, audit, render = [decode(data) for data in report_bytes]
    engine = args.engine_dir
    bootstrap = None
    if engine is None:
        bootstrap = ROOT / "tmp/arm64-engine-e2e/bootstrap-install-result.json"
        engine = decode(read(bootstrap))["engine_path"]
    engine = path_arg(engine)
    checked(engine, "dir")
    require(build.get("compiled") is True and build.get("target") == "aarch64-pc-windows-msvc",
            "构建证据未通过/目标错误")
    require(audit.get("ok") is True and audit.get("same_build_inputs_verified") is True
            and audit.get("target") == "win32-arm64", "SDK 同源门禁未通过")
    require(render.get("ok") is True and render.get("render_smoke_passed") is True
            and render.get("full_application_ok") is False and render.get("target") == "win32-arm64"
            and render["render"].get("ok") is True
            and render["render"].get("node_arch") == "arm64", "真实 ARM64 render 门禁未通过")
    compatibility = render["render"]["compatibility"]
    require(compatibility.get("rendererVersion") == VERSION and compatibility.get("aacEncoder") == "aac",
            "render 版本/编码器不符")
    require(path_arg(build["sdk"]) == sdk and path_arg(audit["sdk"]) == sdk, "SDK 路径不绑定构建/审计")
    sdk_records = index_records(audit["files"], "path")
    runtime = index_records(render["runtime_inputs"]["files"], "target")
    require(set(NATIVE) <= runtime.keys() and set(runtime) <= set(NATIVE) | {"ffmpeg.exe", "ffprobe.exe"},
            "render native 成员不完整或未知")
    exe = path_arg(build["executable"])
    sources = {}
    contents = {}
    for name in NATIVE:
        source = exe if name == "remotion.exe" else sdk / "bin" / name
        expected = digest(build["sha256"] if name == "remotion.exe" else sdk_records["bin/" + name]["sha256"])
        observed = runtime[name]
        same_path(observed["source"], source)
        require(digest(observed["sha256"]) == expected, "render 与构建/SDK 成员 SHA256 不符")
        data = read(source)
        require(sha(data) == expected, "native 源 SHA256 不符")
        pe(data)
        sources[name] = {"source": str(source), "sha256": expected}
        contents[name] = data
    # CLI 的实测摘要单独留证，不晋升/执行 ffmpeg.exe 或 ffprobe.exe。
    cli_evidence = {}
    for name in sorted(set(runtime) - set(NATIVE)):
        row = runtime[name]
        source = path_arg(row["source"])
        data = read(source)
        require(sha(data) == digest(row["sha256"]), "render CLI 源 SHA256 不符")
        pe(data)
        cli_evidence[name] = {"source": str(source), "sha256": sha(data)}
    contents.update(license_files(sdk / "licenses"))
    npm = engine / "remotion/node_modules"
    renderer_files = []
    for name in RENDERER:
        data = read(npm / name)
        if name.endswith("package.json"):
            package = decode(data)
            require(package.get("version") == VERSION and package.get("name") == name.rsplit("/", 1)[0],
                    "renderer/CLI package 版本或身份不符")
        renderer_files.append({"path": name, "sha256": sha(data)})
    protected = [sdk, engine, exe.parent] + report_paths + [path_arg(r["source"]) for r in cli_evidence.values()]
    if bootstrap is not None:
        protected.append(bootstrap)
    for source in protected:
        require(not (output == source or output in source.parents or source in output.parents), "输出与源路径重叠")
    node_value = args.node or shutil.which("node")
    require(node_value is not None and Path(node_value).is_absolute(), "需要绝对路径 Node（--node 或 PATH）")
    node = path_arg(node_value)
    checked(node, "file")
    require(not (output == node or output in node.parents), "输出不能覆盖 Node")
    contents["provenance.json"] = encoded({
        "preparedBy": PRODUCER, "scope": SCOPE,
        "compiled": True, "same_build_inputs_verified": True, "render_smoke_passed": True,
        "full_application_ok": False, "security_audit_performed": False,
        "redistribution_approval_performed": False,
        "nativeSources": sources, "renderCliInputs": cli_evidence,
        "rendererFiles": renderer_files,
        "reports": [{"path": str(path), "sha256": sha(data)} for path, data in zip(report_paths, report_bytes)],
        "note": "仅绑定所给报告与实际成员；SHA256 不等于来源可信、安全审计或再分发审批。npm 文件仅锁定引用，不复制。",
    })
    profile = {
        "schemaVersion": 1, "targetId": "win32-arm64", "status": "ready", "preparedBy": PRODUCER,
        "rendererVersion": VERSION, "aacEncoder": "aac",
        "files": [{"path": name, "sha256": sha(data)} for name, data in sorted(contents.items())],
        "rendererFiles": renderer_files,
    }
    profile_bytes = encoded(profile)
    prior_sha = None
    if output.exists():
        prior_sha = check_profile(node, output)
        if read(output / "profile.json") == profile_bytes:
            return result(output, profile_bytes, profile)
    checked(output.parent, "dir", missing=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    checked(output.parent, "dir")
    staging = Path(tempfile.mkdtemp(prefix="." + output.name + ".staging-", dir=output.parent))
    backup = None
    try:
        for name, data in contents.items():
            target = staging / relative(name)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        (staging / "profile.json").write_bytes(profile_bytes)
        check_profile(node, staging)
        # 再查旧树，避免在漫长的源读取/Node 校验期间盲目替换脏目标。
        checked(output, "dir", missing=True)
        if prior_sha is not None:
            require(check_profile(node, output) == prior_sha, "已有资源在晋升期间变化")
            backup = output.with_name("." + output.name + ".backup-" + uuid4().hex)
            os.rename(output, backup)
        else:
            require(not output.exists(), "目标被并发创建")
        try:
            os.rename(staging, output)
        except OSError:
            if backup is not None:
                os.rename(backup, output)
                backup = None
            raise
        if backup is not None:
            shutil.rmtree(backup)
            backup = None
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    return result(output, profile_bytes, profile)


def result(output, profile_bytes, profile):
    return {"ok": True, "output": str(output), "profileSha256": sha(profile_bytes),
            "files": len(profile["files"]), "scope": SCOPE}


def main(argv=None):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    try:
        print(json.dumps(promote(arguments(argv)), ensure_ascii=False))
        return 0
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        # 不输出子进程 stderr、进程环境或 traceback。
        message = str(error) if isinstance(error, ValueError) else type(error).__name__
        print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
