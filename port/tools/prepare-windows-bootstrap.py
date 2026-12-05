#!/usr/bin/env python
"""离线准备 Reelkiln 的 win32-arm64 bootstrap（仅支持 ARM64，不下载资源）。

构建依赖：Python 3.12+、pefile（不是项目运行时依赖）。例如：
  uv run --no-project --with pefile python port/tools/prepare-windows-bootstrap.py \
    --ffmpeg-bin C:/absolute/ffmpeg/bin --uv C:/absolute/uv.exe \
    --node-dir C:/absolute/nodejs
已安装 pefile 的构建 venv 也可直接运行本脚本；严格离线时不要让 uv 安装依赖。
所有 CLI 路径必须为绝对路径。--ffmpeg-bin（兼容别名 --sdk-bin）指定 CLI
FFmpeg provider 的目录，可为静态发行版或带 DLL 的目录，不是 Python/SDK ABI。
未指定时先通过有效 PATH 查找 ffmpeg.exe，再查 ffmpeg；无候选才用原 DEFAULT_SDK。
发现不执行源文件，也不保证其可信或为 ARM64；两个 CLI 仍必须通过 AA64 检查。
默认输出：port/build/native/win32-arm64/bootstrap；不修改当前 engine 或源文件。

只从选定 CLI provider bin 递归解析 FFmpeg 的 import / delay-import；存在于本机
System32 的 DLL 不分发。Node 的非系统 DLL 只从 node-dir 查找。uv 须为独立
单文件。所有分发 PE（包括 npm 中的原生文件）必须为 0xaa64。静态导入闭包
不覆盖运行时动态插件/编解码器。除六个版本探针外，要求 staging FFmpeg 的
-encoders 输出含 libx264 视频编码器和 aac 音频编码器；列表不等于编码或视频验收。

先复制到相邻临时目录，重新验证 PE、闭包、hash 和隔离环境下的版本及能力命令，
再提升为正式目录；只替换本脚本拥有且未修改的输出。PATH 仅在探针子进程
设置为 System32，不继承 SDK/用户 PATH，不改变全局环境，也不读取 .env。
npm 探针使用临时空配置与 home，不读取用户 npm 配置。来源/许可一律记录为
unreviewed；SHA256、架构和本机运行成功均不代表安全或再分发获得批准。
"""
from __future__ import annotations

import argparse
import ctypes
import hashlib
from functools import lru_cache
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from uuid import uuid4

try:
    import pefile
except ImportError:
    pefile = None

ARM64 = 0xAA64
OWNER = "reelkiln.prepare-windows-bootstrap"
MANIFEST = "bootstrap-tools.json"
REPO = Path(__file__).resolve().parents[2]
DEFAULT_SDK = REPO / "tmp/arm64-gap-closure/opencv-sdk/Library/bin"
DEFAULT_UV = Path.home() / ".local/bin/uv.exe"
DEFAULT_NODE = Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "nodejs"
DEFAULT_OUTPUT = REPO / "port/build/native/win32-arm64/bootstrap"
NATIVE_SUFFIXES = {".exe", ".dll", ".node"}


class PreparationError(RuntimeError):
    """输入或验收失败；不能把失败输出当成可用资源。"""


@dataclass(frozen=True)
class PEInfo:
    machine: int
    imports: tuple[str, ...]


def pe_info(path: Path) -> PEInfo:
    if pefile is None:
        raise PreparationError("缺少构建依赖 pefile；请在构建 venv 安装，或使用 uv run --with pefile")
    try:
        with pefile.PE(str(path), fast_load=True) as image:
            if image.FILE_HEADER.Machine != ARM64:
                raise PreparationError(
                    f"拒绝非 ARM64 PE：{path} machine=0x{image.FILE_HEADER.Machine:04x}，要求 0xaa64"
                )
            kinds = (("IMAGE_DIRECTORY_ENTRY_IMPORT", "DIRECTORY_ENTRY_IMPORT"),
                     ("IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT", "DIRECTORY_ENTRY_DELAY_IMPORT"))
            image.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY[k] for k, _ in kinds])
            imports = set()
            for kind, attr in kinds:
                index = pefile.DIRECTORY_ENTRY[kind]
                if index < len(image.OPTIONAL_HEADER.DATA_DIRECTORY):
                    directory = image.OPTIONAL_HEADER.DATA_DIRECTORY[index]
                    if directory.VirtualAddress and not getattr(image, attr, None):
                        raise PreparationError(f"无法解析 {kind}：{path}")
                for entry in getattr(image, attr, ()):
                    name = entry.dll.decode("ascii", errors="strict")
                    if not re.fullmatch(r"[A-Za-z0-9_.+-]+\.dll", name, flags=re.IGNORECASE):
                        raise PreparationError(f"不安全或非 DLL 的导入名 {name!r}：{path}")
                    imports.add(name.lower())
            return PEInfo(ARM64, tuple(sorted(imports)))
    except (OSError, ValueError, UnicodeError, pefile.PEFormatError) as exc:
        raise PreparationError(f"无效 PE {path}：{exc}") from exc


def is_link(path: Path) -> bool:
    return path.is_symlink() or path.is_junction()


def plain_file(path: Path) -> None:
    if is_link(path) or not path.is_file():
        raise PreparationError(f"要求普通文件（不能是链接）：{path}")


def file_index(directory: Path) -> dict[str, Path]:
    if is_link(directory) or not directory.is_dir():
        raise PreparationError(f"要求存在的非链接目录：{directory}")
    result = {}
    for path in directory.iterdir():
        key = path.name.lower()
        if key in result:
            raise PreparationError(f"大小写冲突：{directory / key}")
        result[key] = path
    return result


@lru_cache(maxsize=256)
def system_api_contract(name: str) -> bool:
    """API-set 是虚拟契约；仅让系统加载器在 System32 范围解析，不按前缀盲放行。"""
    if os.name != 'nt' or not name.startswith(('api-ms-', 'ext-ms-')):
        return False
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.LoadLibraryExW.argtypes = [ctypes.c_wchar_p, ctypes.c_void_p, ctypes.c_uint32]
    kernel.LoadLibraryExW.restype = ctypes.c_void_p
    kernel.FreeLibrary.argtypes = [ctypes.c_void_p]
    kernel.FreeLibrary.restype = ctypes.c_int
    handle = kernel.LoadLibraryExW(name, None, 0x00000800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    if not handle:
        return False
    kernel.FreeLibrary(handle)
    return True


class DependencyResolver:
    def __init__(self, source: Path, system32: Path):
        self.source = file_index(source)
        self.system = file_index(system32)
        self.cache: dict[Path, PEInfo] = {}
        self.system_imports: set[str] = set()

    def is_system(self, name: str) -> bool:
        path = self.system.get(name)
        available = (path is not None and path.is_file()) or (
            name.startswith(('api-ms-', 'ext-ms-')) and system_api_contract(name))
        if available:
            self.system_imports.add(name)
        return available

    def inspect(self, path: Path) -> PEInfo:
        if path not in self.cache:
            plain_file(path)
            self.cache[path] = pe_info(path)
        return self.cache[path]

    def closure(self, executable: str) -> dict[str, Path]:
        pending = [(executable.lower(), "入口")]
        selected = {}
        while pending:
            name, importer = pending.pop()
            if name in selected:
                continue
            path = self.source.get(name)
            if path is None:
                raise PreparationError(f"缺失非系统 DLL/入口 {name}（由 {importer} 导入）；仅查指定源目录")
            info = self.inspect(path)
            selected[name] = path
            for dependency in info.imports:
                if self.is_system(dependency):
                    continue
                pending.append((dependency, path.name))
        return dict(sorted(selected.items()))


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def walk_files(root: Path) -> list[Path]:
    result = []
    for directory, dirs, files in os.walk(root, followlinks=False):
        for name in dirs + files:
            path = Path(directory) / name
            if is_link(path):
                raise PreparationError(f"不允许目录树中的链接：{path}")
        result.extend(Path(directory) / name for name in files)
    return sorted(result)


def inventory(root: Path) -> list[dict]:
    records = []
    for path in walk_files(root):
        relative = path.relative_to(root).as_posix()
        if relative == MANIFEST:
            continue  # manifest 不自引用哈希。
        record = {"path": relative, "sha256": sha256(path)}
        with path.open("rb") as stream:
            magic = stream.read(2)
        if path.suffix.lower() in NATIVE_SUFFIXES or magic == b"MZ":
            record["machine"] = f"0x{pe_info(path).machine:04x}"
        records.append(record)
    return records


def check_owned_output(output: Path) -> None:
    if not output.exists() and not is_link(output):
        return
    if is_link(output) or not output.is_dir():
        raise PreparationError(f"拒绝覆盖非本脚本输出：{output}")
    try:
        manifest = output / MANIFEST
        plain_file(manifest)
        data = json.loads(manifest.read_text(encoding="utf-8"))
        if (not isinstance(data, dict) or data.get("preparedBy") != OWNER
                or data.get("schemaVersion") != 1 or data.get("targetId") != "win32-arm64"
                or not isinstance(data.get("files"), list) or not data["files"]):
            raise ValueError("不是本脚本的 manifest")
        # 先检查整棵树的链接，再读取 manifest 列出的文件，防止通过链接读取目录外内容。
        actual = {p.relative_to(output).as_posix() for p in walk_files(output)}
        expected = {MANIFEST}
        for item in data["files"]:
            relative = item["path"]
            parts = PurePosixPath(relative)
            if (not isinstance(relative, str) or not relative or parts.is_absolute()
                    or ".." in parts.parts or "\\" in relative or ":" in relative
                    or parts.as_posix() != relative or relative in expected):
                raise ValueError("manifest 路径无效")
            expected.add(relative)
            if sha256(output / relative) != item["sha256"]:
                raise ValueError(f"文件已修改：{relative}")
        if actual != expected:
            raise ValueError("目录含有未记录文件或缺失文件")
    except (OSError, ValueError, KeyError, TypeError, PreparationError) as exc:
        raise PreparationError(f"拒绝覆盖非本脚本拥有或已修改的输出 {output}：{exc}") from exc


def copy_node(node_dir: Path, destination: Path, system32: Path) -> None:
    npm = node_dir / "node_modules/npm"
    for directory in (node_dir, node_dir / "node_modules", npm):
        file_index(directory)
    for relative in ("package.json", "bin/npm-cli.js", "bin/npx-cli.js", "lib/cli.js"):
        plain_file(npm / relative)
    try:
        if json.loads((npm / "package.json").read_text(encoding="utf-8")).get("name") != "npm":
            raise ValueError("package.name 不是 npm")
    except (ValueError, AttributeError) as exc:
        raise PreparationError(f"npm 包无效：{npm}：{exc}") from exc
    for name in ("npm.cmd", "npx.cmd"):
        plain_file(node_dir / name)
    walk_files(npm)  # copytree 前拒绝 symlink / junction，不读取外部配置或目录。
    node_files = DependencyResolver(node_dir, system32).closure("node.exe")
    destination.mkdir()
    for name, source in node_files.items():
        shutil.copyfile(source, destination / name)
    shutil.copytree(npm, destination / "node_modules/npm")
    for name in ("npm", "npx", "npm.cmd", "npx.cmd", "npm.ps1", "npx.ps1"):
        source = node_dir / name
        if source.exists():
            plain_file(source)
            shutil.copyfile(source, destination / name)


def native_system32() -> Path:
    if os.name != "nt" or struct.calcsize("P") != 8:
        raise PreparationError("本脚本仅支持 Windows ARM64 主机上的 64 位 Python")
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCurrentProcess.restype = ctypes.c_void_p
    kernel32.IsWow64Process2.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ushort),
                                       ctypes.POINTER(ctypes.c_ushort)]
    process, native = ctypes.c_ushort(), ctypes.c_ushort()
    if not kernel32.IsWow64Process2(kernel32.GetCurrentProcess(), ctypes.byref(process), ctypes.byref(native)):
        raise PreparationError("无法通过 IsWow64Process2 确认本机原生架构")
    if native.value != ARM64:
        raise PreparationError(f"仅支持明确 ARM64 主机，native machine=0x{native.value:04x}")
    buffer = ctypes.create_unicode_buffer(32768)
    length = kernel32.GetSystemWindowsDirectoryW(buffer, len(buffer))
    if not length or length >= len(buffer):
        raise PreparationError("无法确定系统 Windows 目录")
    return Path(buffer.value) / "System32"


def probe_tools(stage: Path, system32: Path) -> dict:
    commands = {
        "uv": [stage / "uv.exe", "--version"],
        "node": [stage / "node/node.exe", "--version"],
        "ffmpeg": [stage / "ffmpeg.exe", "-version"],
        "ffprobe": [stage / "ffprobe.exe", "-version"],
        "npm": [stage / "node/node.exe", stage / "node/node_modules/npm/bin/npm-cli.js", "--version"],
        "npx": [stage / "node/node.exe", stage / "node/node_modules/npm/bin/npx-cli.js", "--version"],
    }
    results = {}
    with tempfile.TemporaryDirectory(prefix="reelkiln-bootstrap-probe-") as temporary:
        scratch = Path(temporary)
        user_config = scratch / "empty-user.npmrc"
        global_config = scratch / "empty-global.npmrc"
        user_config.write_text("", encoding="utf-8")
        global_config.write_text("", encoding="utf-8")
        env = {
            "PATH": str(system32), "SystemRoot": str(system32.parent), "WINDIR": str(system32.parent),
            "ComSpec": str(system32 / "cmd.exe"), "TEMP": str(scratch), "TMP": str(scratch),
            "HOME": str(scratch), "USERPROFILE": str(scratch), "APPDATA": str(scratch / "appdata"),
            "LOCALAPPDATA": str(scratch / "localappdata"),
            "npm_config_userconfig": str(user_config), "npm_config_globalconfig": str(global_config),
            "npm_config_cache": str(scratch / "npm-cache"), "npm_config_offline": "true",
            "npm_config_update_notifier": "false", "npm_config_audit": "false",
            "UV_NO_CONFIG": "1", "UV_OFFLINE": "1", "UV_CACHE_DIR": str(scratch / "uv-cache"),
        }
        for name, command in commands.items():
            try:
                completed = subprocess.run([str(x) for x in command], cwd=scratch, env=env,
                                           capture_output=True, text=True, encoding="utf-8", errors="replace",
                                           timeout=30, check=False)
            except (OSError, subprocess.TimeoutExpired) as exc:
                raise PreparationError(f"staging 版本探针失败 {name}：{exc}") from exc
            if completed.returncode != 0 or not completed.stdout.strip():
                raise PreparationError(f"staging 版本探针失败 {name} rc={completed.returncode}："
                                       f"{completed.stderr[-2000:]}")
            results[name] = {"firstLine": completed.stdout.splitlines()[0], "returncode": 0}
        # 仅执行已完成 PE/闭包检查的 staging CLI，沿用同一隔离环境，不执行来源目录。
        try:
            encoded = subprocess.run([str(stage / "ffmpeg.exe"), "-hide_banner", "-encoders"],
                                     cwd=scratch, env=env, capture_output=True, text=True,
                                     encoding="utf-8", errors="replace", timeout=30, check=False)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise PreparationError(f"staging 编码器能力探针失败 ffmpeg：{exc}") from exc
        if encoded.returncode != 0:
            raise PreparationError(f"staging 编码器能力探针失败 ffmpeg rc={encoded.returncode}："
                                   f"{encoded.stderr[-2000:]}")
        # 按六列能力标记后的编码器名称列精确匹配；描述、配置开关和相似名称均不算。
        encoders = {}
        for line in encoded.stdout.splitlines():
            match = re.fullmatch(r"\s*([VAS][A-Z.]{5})\s+(\S+)\s+.+", line)
            if match:
                encoders[match[2]] = match[1][0]
        required = {"libx264": "V", "aac": "A"}
        missing = [name for name, kind in required.items() if encoders.get(name) != kind]
        if missing:
            raise PreparationError(f"staging 编码器能力探针失败 ffmpeg：缺少编码器列 {', '.join(missing)}")
        capabilities = {"ffmpegEncoders": {
            "command": ["ffmpeg.exe", "-hide_banner", "-encoders"], "returncode": 0,
            "requiredEncoders": list(required), "presentEncoders": list(required),
            "scope": "encoder-list only; not an encode/decode or video validation",
        }}
    return {"versionProbes": results, "capabilityProbes": capabilities}


def write_json(path: Path, value: dict) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def prepare(sdk_bin: Path, uv: Path, node_dir: Path, output: Path, system32: Path) -> dict:
    for path in (sdk_bin, uv, node_dir, output, system32):
        if not path.is_absolute():
            raise PreparationError(f"必须提供绝对路径：{path}")
    for source in (sdk_bin, uv, node_dir):
        source, target = source.resolve(), output.resolve()
        if source == target or source.is_relative_to(target) or target.is_relative_to(source):
            raise PreparationError(f"输出不能与源路径重叠：{source} / {target}")
    # 最早检查所有入口架构；绝不将可运行的 x64 CLI 当作原生资源。
    for executable in (sdk_bin / "ffmpeg.exe", sdk_bin / "ffprobe.exe", uv, node_dir / "node.exe"):
        plain_file(executable)
        pe_info(executable)
    check_owned_output(output)
    resolver = DependencyResolver(sdk_bin, system32)
    groups = {name: resolver.closure(f"{name}.exe") for name in ("ffmpeg", "ffprobe")}
    uv_info = pe_info(uv)
    for name in uv_info.imports:
        if not resolver.is_system(name):
            raise PreparationError(f"uv.exe 必须为独立文件，缺失系统 DLL：{name}")
    output.parent.mkdir(parents=True, exist_ok=True)
    lock = output.parent / f".{output.name}.prepare.lock"
    try:
        lock_fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError as exc:
        raise PreparationError(f"存在准备锁，拒绝并发覆盖（确认无构建后才可手动清理）：{lock}") from exc
    stage = None
    try:
        os.close(lock_fd)
        stage = Path(tempfile.mkdtemp(prefix=f".{output.name}.stage-", dir=output.parent))
        for name, source in (groups["ffmpeg"] | groups["ffprobe"]).items():
            shutil.copyfile(source, stage / name)
        shutil.copyfile(uv, stage / "uv.exe")
        copy_node(node_dir, stage / "node", system32)
        staged = DependencyResolver(stage, system32)
        for tool, selected in groups.items():
            if set(staged.closure(f"{tool}.exe")) != set(selected):
                raise PreparationError(f"复制后 DLL 闭包发生变化：{tool}")
        DependencyResolver(stage / "node", system32).closure("node.exe")
        if set(staged.closure("uv.exe")) != {"uv.exe"}:
            raise PreparationError("复制后的 uv.exe 不是独立单文件")
        provenance = {
            "schemaVersion": 1, "targetId": "win32-arm64",
            "sources": {"sdkBin": str(sdk_bin), "uv": str(uv), "nodeDir": str(node_dir)},
            "licenseReview": "unreviewed", "redistributionReview": "unreviewed", "securityReview": "unreviewed",
            "notice": "来源为显式指定或有效 PATH/默认候选发现的本机文件，未联网核实来源或许可；SHA256/PE/探针运行不等于安全审计或再分发批准。",
            "limits": "仅静态 import/delay-import 闭包、版本及编码器列表探针，不覆盖动态插件、实际编解码、完整视频功能或应用验收。",
            "systemDllsNotBundled": sorted(resolver.system_imports),
        }
        records = inventory(stage)  # 包括 npm 原生模块；必须在任何 staged 代码执行前查 PE。
        probes = probe_tools(stage, system32)
        provenance["capabilityProbes"] = probes["capabilityProbes"]
        source_manifest = stage / "bootstrap-sources.json"
        write_json(source_manifest, provenance)
        records.append({"path": source_manifest.name, "sha256": sha256(source_manifest)})
        records.sort(key=lambda record: record["path"])
        manifest = {
            "schemaVersion": 1, "targetId": "win32-arm64", "preparedBy": OWNER,
            "files": records,
            "toolGroups": {**{name: list(selected) for name, selected in groups.items()}, "uv": ["uv.exe"]},
            **probes, "probePath": "System32 only; no SDK or inherited PATH",
        }
        write_json(stage / MANIFEST, manifest)
        check_owned_output(stage)  # 重新核 hash，manifest 不得记录目录外的文件。
        check_owned_output(output)
        backup = None
        if output.exists():
            backup = output.with_name(f".{output.name}.backup-{uuid4().hex}")
            output.rename(backup)
        try:
            stage.rename(output)
            stage = None
        except OSError:
            if backup is not None:
                backup.rename(output)
            raise
        if backup is not None:
            shutil.rmtree(backup)
        return manifest
    finally:
        if stage is not None:
            shutil.rmtree(stage)
        lock.unlink()


def absolute_path(value: str) -> Path:
    path = Path(value)
    if not path.is_absolute():
        raise argparse.ArgumentTypeError(f"必须为绝对路径：{value}")
    return path


def default_ffmpeg_bin() -> Path:
    """只发现 CLI 路径，不执行、不信任候选；架构/闭包验收仍由 prepare 强制执行。"""
    candidate = shutil.which("ffmpeg.exe") or shutil.which("ffmpeg")
    return Path(candidate).absolute().parent if candidate else DEFAULT_SDK


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--ffmpeg-bin", "--sdk-bin", dest="sdk_bin", type=absolute_path,
                        help="CLI FFmpeg provider bin（静态或 DLL 发行版）；默认先查有效 PATH")
    parser.add_argument("--uv", type=absolute_path, default=DEFAULT_UV)
    parser.add_argument("--node-dir", type=absolute_path, default=DEFAULT_NODE)
    parser.add_argument("--output", type=absolute_path, default=DEFAULT_OUTPUT)
    args = parser.parse_args(argv)
    if args.sdk_bin is None:
        args.sdk_bin = default_ffmpeg_bin()
    return args


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    args = parse_args(argv)
    try:
        manifest = prepare(args.sdk_bin, args.uv, args.node_dir, args.output, native_system32())
    except (PreparationError, OSError, ValueError) as exc:
        print(f"准备失败：{exc}", file=sys.stderr)
        return 1
    print(f"已准备 {args.output}（{len(manifest['files'])} 个文件；许可/安全/再分发均为 unreviewed）")
    for name, probe in manifest["versionProbes"].items():
        print(f"{name}: {probe['firstLine']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
