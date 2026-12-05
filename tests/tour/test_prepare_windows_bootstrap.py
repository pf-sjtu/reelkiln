"""bootstrap 准备脚本的离线窄测试；不会触及 port/dist-test 或真实 .env。

用已安装 pefile 的构建 Python：
  tmp/arm64-gap-closure/venv/Scripts/python.exe tests/tour/test_prepare_windows_bootstrap.py -v
追加 --live 会复制本机默认候选源并真实运行工具；不联网，每个子进程 timeout=30s。
单元测试的 PE 是真实可解析的最小静态样本，不执行；仅版本探针在事务测试中被替换。
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "port/tools/prepare-windows-bootstrap.py"
spec = importlib.util.spec_from_file_location("prepare_windows_bootstrap", SCRIPT)
bootstrap = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bootstrap
spec.loader.exec_module(bootstrap)
LIVE = "--live" in sys.argv
if LIVE:
    sys.argv.remove("--live")


def make_pe(path: Path, imports=(), delayed=(), machine=0xAA64) -> None:
    """含普通/延迟导入表的 PE32+ 样本，供 pefile 真实解析。"""
    image = bytearray(0x2200)
    image[0:2] = b"MZ"
    struct.pack_into("<I", image, 0x3C, 0x80)
    image[0x80:0x84] = b"PE\0\0"
    struct.pack_into("<HHIIIHH", image, 0x84, machine, 1, 0, 0, 0, 0xF0, 0x2022)
    optional = 0x98
    struct.pack_into("<H", image, optional, 0x20B)
    struct.pack_into("<Q", image, optional + 24, 0x140000000)
    struct.pack_into("<II", image, optional + 32, 0x1000, 0x200)
    struct.pack_into("<II", image, optional + 56, 0x4000, 0x200)
    struct.pack_into("<I", image, optional + 108, 16)
    section = optional + 0xF0
    struct.pack_into("<8sIIIIIIHHI", image, section, b".rdata\0\0", 0x2000, 0x1000,
                     0x2000, 0x200, 0, 0, 0, 0, 0x40000040)
    cursor = 0x1400

    def offset(rva):
        return rva - 0x1000 + 0x200

    for directory_index, names, start, width in ((1, imports, 0x1000, 20), (13, delayed, 0x1100, 32)):
        if not names:
            continue
        struct.pack_into("<II", image, optional + 112 + directory_index * 8, start, (len(names) + 1) * width)
        for i, name in enumerate(names):
            encoded = name.encode("ascii") + b"\0"
            name_rva = cursor
            image[offset(cursor):offset(cursor) + len(encoded)] = encoded
            cursor += (len(encoded) + 7) // 8 * 8
            hint_rva = cursor
            image[offset(cursor):offset(cursor) + 9] = b"\0\0symbol\0"
            cursor += 16
            thunk_rva = cursor
            struct.pack_into("<QQ", image, offset(cursor), hint_rva, 0)
            cursor += 16
            descriptor = offset(start + width * i)
            if directory_index == 1:
                struct.pack_into("<IIIII", image, descriptor, thunk_rva, 0, 0, name_rva, thunk_rva)
            else:
                struct.pack_into("<IIIIIIII", image, descriptor, 1, name_rva, 0, thunk_rva, thunk_rva, 0, 0, 0)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(image)


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="reelkiln-bootstrap-unit-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.sdk, self.system, self.node = (self.root / name for name in ("sdk", "System32", "nodejs"))
        for directory in (self.sdk, self.system, self.node):
            directory.mkdir()
        # 系统目录内确实存在才排除，而不是用 DLL 名白名单猜测。
        (self.system / "kernel32.dll").write_bytes(b"system fixture")
        make_pe(self.sdk / "ffmpeg.exe", ["KERNEL32.dll", "a.dll"], ["late.dll"])
        make_pe(self.sdk / "ffprobe.exe", ["a.dll"])
        make_pe(self.sdk / "a.dll", ["b.dll"])
        make_pe(self.sdk / "b.dll", ["a.dll"])
        make_pe(self.sdk / "late.dll", delayed=["b.dll"])
        self.uv = self.root / "uv.exe"
        make_pe(self.uv, ["kernel32.dll"])
        make_pe(self.node / "node.exe", ["kernel32.dll"])
        npm = self.node / "node_modules/npm"
        for relative in ("bin/npm-cli.js", "bin/npx-cli.js", "lib/cli.js", "node_modules/sample/index.js"):
            path = npm / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("// 静态测试占位，不执行\n", encoding="utf-8")
        (npm / "package.json").write_text('{"name":"npm"}', encoding="utf-8")
        for name in ("npm", "npx", "npm.cmd", "npx.cmd", "npm.ps1", "npx.ps1"):
            (self.node / name).write_text("test launcher", encoding="utf-8")
        self.output = self.root / "build/bootstrap"

    def prepare(self):
        with mock.patch.object(bootstrap, "probe_tools", return_value={"versionProbes": {"fixture": {"returncode": 0}}, "capabilityProbes": {"fixture": {"returncode": 0}}}):
            return bootstrap.prepare(self.sdk, self.uv, self.node, self.output, self.system)

    def test_import_delay_transitive_cycle_and_case(self):
        info = bootstrap.pe_info(self.sdk / "ffmpeg.exe")
        self.assertEqual(info.imports, ("a.dll", "kernel32.dll", "late.dll"))
        closure = bootstrap.DependencyResolver(self.sdk, self.system).closure("ffmpeg.exe")
        self.assertEqual(set(closure), {"ffmpeg.exe", "a.dll", "b.dll", "late.dll"})

    def test_system_dll_only_excluded_when_really_present(self):
        (self.system / "kernel32.dll").unlink()
        with self.assertRaisesRegex(bootstrap.PreparationError, "kernel32.dll"):
            self.prepare()
        self.assertFalse(self.output.exists())

    def test_system_api_contract_without_physical_file_is_resolved(self):
        make_pe(self.sdk / 'a.dll', ['api-ms-win-crt-string-l1-1-0.dll'])
        with mock.patch.object(bootstrap, 'system_api_contract', return_value=True) as check:
            result = bootstrap.DependencyResolver(self.sdk, self.system).closure('ffmpeg.exe')
            self.assertIn('a.dll', result)
            self.assertNotIn('api-ms-win-crt-string-l1-1-0.dll', result)
            check.assert_called_with('api-ms-win-crt-string-l1-1-0.dll')

    def test_api_contract_not_silently_allowlisted(self):
        make_pe(self.sdk / "a.dll", ["api-ms-win-nonexistent.dll"])
        with self.assertRaisesRegex(bootstrap.PreparationError, "api-ms-win-nonexistent.dll"):
            self.prepare()

    def test_missing_transitive_and_delay_dll_rejected(self):
        for missing in ("b.dll", "late.dll"):
            with self.subTest(missing=missing):
                path = self.sdk / missing
                original = path.read_bytes()
                path.unlink()
                try:
                    with self.assertRaisesRegex(bootstrap.PreparationError, missing):
                        self.prepare()
                finally:
                    path.write_bytes(original)
                self.assertFalse(self.output.exists())

    def test_x64_entries_and_attached_dll_rejected(self):
        for path in (self.sdk / "ffmpeg.exe", self.sdk / "ffprobe.exe", self.sdk / "b.dll",
                     self.sdk / "late.dll", self.uv, self.node / "node.exe"):
            with self.subTest(path=path.name):
                original = path.read_bytes()
                try:
                    make_pe(path, machine=0x8664)
                    with self.assertRaisesRegex(bootstrap.PreparationError, "0x8664"):
                        self.prepare()
                finally:
                    path.write_bytes(original)
                self.assertFalse(self.output.exists())

    def test_x64_native_module_in_npm_rejected(self):
        make_pe(self.node / "node_modules/npm/node_modules/sample/binding.node", machine=0x8664)
        with self.assertRaisesRegex(bootstrap.PreparationError, "0x8664"):
            self.prepare()
        self.assertFalse(self.output.exists())

    def test_invalid_pe_rejected(self):
        (self.sdk / "a.dll").write_bytes(b"not a PE")
        with self.assertRaisesRegex(bootstrap.PreparationError, "无效 PE"):
            self.prepare()

    def test_missing_npm_or_launcher_rejected_explicitly(self):
        for relative in ("node_modules/npm/bin/npm-cli.js", "node_modules/npm/lib/cli.js", "npm.cmd", "npx.cmd"):
            with self.subTest(relative=relative):
                path = self.node / relative
                original = path.read_bytes()
                path.unlink()
                try:
                    with self.assertRaisesRegex(bootstrap.PreparationError, "npm|npx|cli"):
                        self.prepare()
                finally:
                    path.write_bytes(original)
                self.assertFalse(self.output.exists())

    def test_uv_non_system_dependency_rejected(self):
        make_pe(self.uv, ["a.dll"])
        with self.assertRaisesRegex(bootstrap.PreparationError, "uv.exe.*独立"):
            self.prepare()

    def test_complete_manifest_hashes_and_node_tree(self):
        original_path = os.environ.get("PATH")
        manifest = self.prepare()
        self.assertEqual(os.environ.get("PATH"), original_path)
        self.assertEqual(manifest["schemaVersion"], 1)
        self.assertEqual(manifest["targetId"], "win32-arm64")
        self.assertEqual(manifest["toolGroups"], {
            "ffmpeg": ["a.dll", "b.dll", "ffmpeg.exe", "late.dll"],
            "ffprobe": ["a.dll", "b.dll", "ffprobe.exe"], "uv": ["uv.exe"],
        })
        for record in manifest["files"]:
            path = self.output / record["path"]
            self.assertEqual(record["sha256"], hashlib.sha256(path.read_bytes()).hexdigest())
            if "machine" in record:
                self.assertEqual(record["machine"], "0xaa64")
        self.assertTrue((self.output / "node/node_modules/npm/node_modules/sample/index.js").is_file())
        for name in ("npm.cmd", "npx.cmd", "npm.ps1", "npx.ps1"):
            self.assertTrue((self.output / "node" / name).is_file())
        source = json.loads((self.output / "bootstrap-sources.json").read_text(encoding="utf-8"))
        for category in ("licenseReview", "securityReview", "redistributionReview"):
            self.assertEqual(source[category], "unreviewed")
        bootstrap.check_owned_output(self.output)

    def test_owned_output_can_be_replaced(self):
        self.prepare()
        (self.node / "npm.cmd").write_text("changed source", encoding="utf-8")
        self.prepare()
        self.assertEqual((self.output / "node/npm.cmd").read_text(encoding="utf-8"), "changed source")
        self.assertEqual(list(self.output.parent.glob(".bootstrap.*")), [])

    def test_foreign_output_refused_without_changes(self):
        self.output.mkdir(parents=True)
        (self.output / "keep.txt").write_text("keep", encoding="utf-8")
        with self.assertRaisesRegex(bootstrap.PreparationError, "拒绝覆盖"):
            self.prepare()
        self.assertEqual((self.output / "keep.txt").read_text(encoding="utf-8"), "keep")

    def test_modified_or_untracked_owned_output_refused(self):
        self.prepare()
        (self.output / "user.txt").write_text("do not delete", encoding="utf-8")
        with self.assertRaisesRegex(bootstrap.PreparationError, "未记录"):
            self.prepare()
        (self.output / "user.txt").unlink()
        (self.output / "uv.exe").write_bytes(b"changed")
        with self.assertRaisesRegex(bootstrap.PreparationError, "已修改"):
            self.prepare()

    def test_failed_probe_preserves_old_output_and_cleans_staging(self):
        self.prepare()
        old = (self.output / bootstrap.MANIFEST).read_bytes()
        with mock.patch.object(bootstrap, "probe_tools", side_effect=bootstrap.PreparationError("probe failed")):
            with self.assertRaisesRegex(bootstrap.PreparationError, "probe failed"):
                bootstrap.prepare(self.sdk, self.uv, self.node, self.output, self.system)
        self.assertEqual((self.output / bootstrap.MANIFEST).read_bytes(), old)
        self.assertEqual(list(self.output.parent.glob(".bootstrap.*")), [])

    def test_promotion_failure_rolls_back(self):
        self.prepare()
        old = (self.output / bootstrap.MANIFEST).read_bytes()
        real_rename = Path.rename

        def rename(path, target):
            if ".stage-" in path.name:
                raise OSError("simulated promotion failure")
            return real_rename(path, target)

        with mock.patch.object(Path, "rename", rename):
            with self.assertRaisesRegex(OSError, "promotion failure"):
                self.prepare()
        self.assertEqual((self.output / bootstrap.MANIFEST).read_bytes(), old)
        self.assertEqual(list(self.output.parent.glob(".bootstrap.*")), [])

    def test_overlap_relative_and_existing_lock_rejected(self):
        for output in (self.sdk / "bootstrap", self.root, Path("relative/bootstrap")):
            with self.subTest(output=output):
                with self.assertRaises(bootstrap.PreparationError):
                    bootstrap.prepare(self.sdk, self.uv, self.node, output, self.system)
        self.output.parent.mkdir(parents=True)
        lock = self.output.parent / ".bootstrap.prepare.lock"
        lock.write_text("other build", encoding="utf-8")
        with self.assertRaisesRegex(bootstrap.PreparationError, "准备锁"):
            self.prepare()
        self.assertEqual(lock.read_text(encoding="utf-8"), "other build")


@unittest.skipUnless(LIVE, "真实本机 staging 需显式 --live；单元测试不执行静态样本")
class LiveBootstrapTests(unittest.TestCase):
    def test_real_cli_stage_hash_pe_and_independent_engine_bin(self):
        system32 = bootstrap.native_system32()
        with tempfile.TemporaryDirectory(prefix="reelkiln-bootstrap-live-") as temporary:
            root = Path(temporary)
            output = root / "bootstrap"
            command = [sys.executable, str(SCRIPT), "--sdk-bin", str(bootstrap.default_ffmpeg_bin()),
                       "--uv", str(bootstrap.DEFAULT_UV), "--node-dir", str(bootstrap.DEFAULT_NODE),
                       "--output", str(output)]
            staged = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
            self.assertEqual(staged.returncode, 0, staged.stdout + staged.stderr)
            print(staged.stdout)
            manifest = json.loads((output / bootstrap.MANIFEST).read_text(encoding="utf-8"))
            actual = {p.relative_to(output).as_posix() for p in output.rglob("*") if p.is_file()}
            self.assertEqual(actual, {record["path"] for record in manifest["files"]} | {bootstrap.MANIFEST})
            for record in manifest["files"]:
                path = output / record["path"]
                self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), record["sha256"])
                if path.suffix.lower() in bootstrap.NATIVE_SUFFIXES:
                    self.assertEqual(bootstrap.pe_info(path).machine, 0xAA64)
                    self.assertEqual(record["machine"], "0xaa64")
            for group, names in manifest["toolGroups"].items():
                self.assertTrue(names)
                self.assertTrue(all(Path(name).name == name and "/" not in name and "\\" not in name for name in names))
                if group != "uv":
                    self.assertEqual(set(names), set(bootstrap.DependencyResolver(output, system32).closure(group + ".exe")))
            # 模拟未来安装器按组将文件固定复制到独立 engine/bin，不能借原 SDK 或 bootstrap 路径找 DLL。
            engine = root / "engine/bin"
            engine.mkdir(parents=True)
            for names in manifest["toolGroups"].values():
                for name in names:
                    shutil.copyfile(output / name, engine / name)
            empty = root / "empty-cwd"
            empty.mkdir()
            user_config = empty / "empty-user.npmrc"
            global_config = empty / "empty-global.npmrc"
            user_config.write_text("", encoding="utf-8")
            global_config.write_text("", encoding="utf-8")
            env = {"PATH": str(system32), "SystemRoot": str(system32.parent), "WINDIR": str(system32.parent),
                   "TEMP": str(empty), "TMP": str(empty), "HOME": str(empty), "USERPROFILE": str(empty),
                   "APPDATA": str(empty), "LOCALAPPDATA": str(empty), "UV_NO_CONFIG": "1", "UV_OFFLINE": "1",
                   "npm_config_userconfig": str(user_config), "npm_config_globalconfig": str(global_config),
                   "npm_config_cache": str(empty / "cache"), "npm_config_offline": "true",
                   "npm_config_update_notifier": "false"}
            for tool in ("uv", "ffmpeg", "ffprobe", "node"):
                executable = output / "node/node.exe" if tool == "node" else engine / f"{tool}.exe"
                flag = "-version" if tool in ("ffmpeg", "ffprobe") else "--version"
                probe = subprocess.run([str(executable), flag], cwd=empty, env=env, capture_output=True,
                                       text=True, encoding="utf-8", errors="replace", timeout=30)
                self.assertEqual(probe.returncode, 0, f"{tool}: {probe.stderr}")
                self.assertTrue(probe.stdout.strip())
                print(f"独立路径 {tool}: {probe.stdout.splitlines()[0]}")
            for launcher in ("npm.cmd", "npx.cmd"):
                probe = subprocess.run([str(system32 / "cmd.exe"), "/d", "/c", str(output / "node" / launcher), "--version"],
                                       cwd=empty, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
                self.assertEqual(probe.returncode, 0, probe.stdout + probe.stderr)
                print(f"启动脚本 {launcher}: {probe.stdout.strip()}")



class CapabilityTests(unittest.TestCase):
    def probes(self, output):
        def run(command, **kwargs):
            text = output if "-encoders" in command else "fixture version\n"
            self.assertEqual(kwargs["timeout"], 30)
            self.assertNotIn("VIDEOCLAW_API_KEY", kwargs["env"])
            return subprocess.CompletedProcess(command, 0, text, "")
        with mock.patch.object(bootstrap.subprocess, "run", side_effect=run):
            return bootstrap.probe_tools(Path(tempfile.gettempdir()) / "stage", Path(tempfile.gettempdir()) / "System32")

    def test_required_encoder_columns(self):
        result = self.probes(" V....D libx264 H264\n A....D aac AAC\n")
        self.assertEqual(len(result["versionProbes"]), 6)
        self.assertEqual(result["capabilityProbes"]["ffmpegEncoders"]["presentEncoders"], ["libx264", "aac"])

    def test_missing_or_wrong_type_encoders(self):
        for text in [" A....D aac AAC\n", " V....D libx264 H264\n", " V....D libx264rgb description libx264\n A....D aac AAC\n", " A....D libx264 wrong media\n A....D aac AAC\n"]:
            with self.subTest(text=text), self.assertRaises(bootstrap.PreparationError):
                self.probes(text)

    def test_default_discovery_and_fallback(self):
        candidate = str(Path(tempfile.gettempdir()) / "native ffmpeg" / "ffmpeg.exe")
        with mock.patch.object(bootstrap.shutil, "which", return_value=candidate):
            self.assertEqual(bootstrap.default_ffmpeg_bin(), Path(candidate).parent)
        with mock.patch.object(bootstrap.shutil, "which", return_value=None):
            self.assertEqual(bootstrap.default_ffmpeg_bin(), bootstrap.DEFAULT_SDK)

    def test_cli_aliases_keep_explicit_provider(self):
        directory = str(Path(tempfile.gettempdir()) / "provider")
        for flag in ["--ffmpeg-bin", "--sdk-bin"]:
            with mock.patch.object(bootstrap.shutil, "which", side_effect=AssertionError("显式路径不应发现其他来源")):
                self.assertEqual(bootstrap.parse_args([flag, directory]).sdk_bin, Path(directory))


if __name__ == "__main__":
    unittest.main()
