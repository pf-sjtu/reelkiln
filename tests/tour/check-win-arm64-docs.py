"""离线校验 Windows ARM64 文档与已保存的实验快照，不重跑包或引擎探针。"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import sys
import unittest
from urllib.parse import unquote, urlsplit

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[2]
CANONICAL = ROOT / "docs/win-arm64.md"
DOCS = (
    "docs/win-arm64.md",
    "docs/44-local-tools-and-arm64.md",
    "docs/08-local-windows-plan.md",
    "docs/09-engine-windows-compat.md",
    "README.md",
    "port/README.md",
    "AGENTS.md",
)


class WinArm64Docs(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.doc = CANONICAL.read_text(encoding="utf-8")
        cls.official = json.loads(
            (ROOT / "tests/tour/python-arm64-audit.json").read_text(encoding="utf-8")
        )
        cls.thirdparty = json.loads(
            (ROOT / "tests/tour/python-thirdparty-arm64-audit.json").read_text(encoding="utf-8")
        )
        cls.opencv = json.loads(
            (ROOT / "tests/tour/python-opencv-arm64-audit.json").read_text(encoding="utf-8")
        )

    def test_relative_markdown_links(self):
        for name in DOCS:
            path = ROOT / name
            content = path.read_text(encoding="utf-8")
            for href in re.findall(r"\]\(([^\s)]+)\)", content):
                parsed = urlsplit(href)
                if parsed.scheme or parsed.netloc:
                    continue
                target = (path.parent / unquote(parsed.path)).resolve() if parsed.path else path
                with self.subTest(document=name, link=href):
                    self.assertTrue(target.is_file(), f"本地文档引用不存在：{target}")
                    if parsed.fragment:
                        headings = re.findall(r"^#{1,6}\s+(.+)$", target.read_text(encoding="utf-8"), re.M)
                        slugs = {
                            re.sub(r"[^\w\s-]", "", heading.casefold()).replace(" ", "-")
                            for heading in headings
                        }
                        self.assertIn(unquote(parsed.fragment), slugs)

    def test_documentation_entry_points(self):
        for name in DOCS[1:]:
            with self.subTest(document=name):
                self.assertIn("win-arm64.md", (ROOT / name).read_text(encoding="utf-8"))
        self.assertNotIn("第三方二进制未下载、未安装、未验证运行", (ROOT / DOCS[1]).read_text(encoding="utf-8"))

    def test_official_locked_table_matches_snapshot(self):
        target = self.official["targets"]["cp314-arm64"]
        self.assertEqual(target["active"], 116)
        self.assertEqual(len(target["missing"]), 9)
        for package in target["missing"]:
            row = f"| `{package['name']}` | `{package['version']}` |"
            with self.subTest(package=package["name"]):
                self.assertIn(row, self.doc)
        self.assertIn(self.official["python_pin"], self.doc)
        self.assertIn(str(self.official["native_runtime_test"]["native_extensions_checked"]), self.doc)

    def test_verified_versions_and_python_are_not_mixed(self):
        expected = {
            "grpc312": ("1.80.0", "3.12.12", "cp312-cp312-win_arm64"),
            "grpc313": ("1.81.1", "3.13.11", "cp313-cp313-win_arm64"),
            "crypto49": ("49.0.0", "3.14.6", "cp313-abi3-win_arm64"),
            "psycopg3": ("3.3.4", "3.13.11", None),
        }
        records = {record["mode"]: record for record in self.thirdparty["runtime_passed"]}
        self.assertEqual(set(records), set(expected))
        for mode, (version, python, abi) in expected.items():
            record = records[mode]
            key = "grpcio" if mode.startswith("grpc") else "cryptography" if mode == "crypto49" else "psycopg"
            with self.subTest(mode=mode):
                self.assertEqual(record[key], version)
                self.assertEqual(record["python"], python)
                self.assertEqual(record["platform"], "win-arm64")
                rows = [line for line in self.doc.splitlines() if line.startswith("| ") and version in line and python in line]
                self.assertTrue(rows, f"未找到匹配版本和实测解释器的表格行：{mode}")
                if abi:
                    self.assertTrue(any(abi in row for row in rows))
        self.assertFalse(records["psycopg3"]["connection_tested"])
        self.assertTrue(records["psycopg3"]["not_drop_in_psycopg2"])
        self.assertIn("未连接数据库", self.doc)

    def test_opencv_failure_and_architecture_boundaries(self):
        probe = self.thirdparty["opencv_4_12_test"]
        self.assertFalse(probe["runtime_features_tested"])
        for token in ("NumPy >=2,<2.3", "NEON_DOTPROD", "NEON_FP16", "0x8664", "没有进入图像运算或视频解码测试", "不是原锁的 4.13.0.92"):
            with self.subTest(token=token):
                self.assertIn(token, self.doc)
        self.assertIn("不能将该 DLL 当作已经证实的本次导入失败原因", self.doc)
        cv = next(r for r in self.thirdparty["wheel_static_pe_checks"] if r["file"].startswith("opencv_python-"))
        self.assertFalse(cv["all_native_binaries_arm64"])
        self.assertEqual(cv["non_arm64_binaries"][0]["machine"], "0x8664")

    def test_provenance_and_unverified_scope(self):
        for asset in self.thirdparty["assets_downloaded_and_github_digest_verified"]:
            self.assertTrue(asset["hash_verified"])
            self.assertEqual(asset["actual_sha256"], asset["digest"])
        for token in ("不等于安全审计", "不持续维护", "未下载或执行", "原调查沙箱和下载资产已清理", "不是 Chroma Rust 绑定", "不是一键重放脚本"):
            with self.subTest(token=token):
                self.assertIn(token, self.doc.replace("**", ""))

    def test_no_engine_configuration_change_since_snapshot(self):
        lock = hashlib.sha256((ROOT / "engine/uv.lock").read_bytes()).hexdigest()
        self.assertEqual(lock, self.official["lock_sha256_before"])
        self.assertEqual(lock, self.thirdparty["lock_sha256_after"])
        self.assertEqual((ROOT / "engine/.python-version").read_text(encoding="utf-8").strip(), self.official["python_pin"])
        for token in ("不修改 `engine/uv.lock`", "不修改 `.python-version`", "UV_PYTHON_PREFERENCE=only-managed", "默认原生 ARM64"):
            with self.subTest(token=token):
                self.assertIn(token, self.doc)

    def test_autosplit_native_positive_and_delivery_limits(self):
        source = self.opencv["autosplit"]
        image = self.opencv["runtime"]["image"]
        self.assertEqual(source["package_from_ci"], "opencv-contrib-python-headless==4.11.0.86")
        self.assertTrue(source["artifact_sha256_verified"])
        self.assertEqual(source["uv_numpy_override"], "numpy >=2.5.2")
        self.assertIn("override-dependencies", self.doc)
        self.assertEqual(source["embedded_python_version"], 314)
        pyd = next(f for f in source["cv2_files"] if f["path"] == "cv2/cv2.pyd")
        self.assertEqual(pyd["machine"], "0xaa64")
        self.assertFalse(source["standalone_wheel_obtained"])
        self.assertEqual(image["python"], "3.14.6")
        self.assertEqual(image["platform"], "win-arm64")
        self.assertEqual(image["numpy"], "2.5.0")
        self.assertFalse(image["cpu_baseline_bypassed"])
        self.assertFalse(image["dnn_present"])
        for tracker in ("TrackerCSRT_create", "TrackerKCF_create"):
            self.assertTrue(image["tracking"][tracker]["init_and_update_passed"])
        for token in ("AutoSplit", "4.11.0.86", "CSRT / KCF", "未取得独立 wheel", "-DENABLE_NEON=OFF", "DNN 被关闭", "原生运算路线已证实可用"):
            with self.subTest(token=token):
                self.assertIn(token, self.doc.replace("**", ""))
        self.assertEqual(self.thirdparty["opencv_followup"], "python-opencv-arm64-audit.json")

    def test_autosplit_video_results_are_not_overgeneralized(self):
        video = self.opencv["runtime"]["video"]
        self.assertTrue(video["mp4_default"]["result"]["read_frame"])
        self.assertEqual(video["mp4_default"]["result"]["backend"], "MSMF")
        self.assertFalse(video["mp4_ffmpeg"]["result"]["opened"])
        self.assertFalse(video["mkv_ffmpeg"]["result"]["opened"])
        self.assertTrue(video["mkv_default"]["timed_out"])
        self.assertEqual(video["mkv_default"]["timeout_seconds"], 12)
        self.assertNotIn("FFmpeg 后端不可用", self.doc)
        self.assertNotIn("FFmpeg后端不可用", self.opencv["conclusion"])
        for token in ("1 秒 H.264/MP4", "12 秒限时内未完成", "不能外推所有 MKV", "强制 **FFmpeg** 后端"):
            with self.subTest(token=token):
                self.assertIn(token, self.doc)

    def test_old_aarch64_package_is_elf_not_windows_pe(self):
        package = self.opencv["aarch64_package"]
        self.assertEqual(package["filename"], "opencv_python_aarch64-3.3.0.1-cp34-cp34m-any.whl")
        self.assertTrue(package["upload_time"].startswith("2017-09-20"))
        binary = package["binaries"][0]
        self.assertEqual(binary["format"], "ELF")
        self.assertEqual(binary["machine"], 183)
        for token in ("cv2/cv2.cpython-34m.so", "ELF / AArch64", "不是 Windows PE"):
            with self.subTest(token=token):
                self.assertIn(token, self.doc)

    def test_current_core_install_is_not_full_render_acceptance(self):
        evidence = json.loads((ROOT / "tests/tour/windows-arm64-install-app-audit.json").read_text(encoding="utf-8"))
        self.assertTrue(evidence["core_install_ok"])
        self.assertTrue(evidence["packaged_gui_ok"])
        self.assertFalse(evidence["full_application_ok"])
        self.assertEqual(evidence["target"], "win32-arm64")
        self.assertEqual(evidence["renderer_environment"]["node_arch"], "arm64")
        self.assertFalse(evidence["renderer_environment"]["checks"]["compositor_default"]["ok"])
        self.assertTrue(all(n == 0 for n in evidence["regression_counts"]["fail"]))
        for token in ("115", "独立 profile", "Remotion 4.0.505", "verify-full", "企业 GSS/SSPI 未验", "full_application_ok=false"):
            with self.subTest(token=token):
                self.assertIn(token, self.doc)
        for name in ["python-native-engine-deps-arm64-audit.json", "python-chroma-native-arm64-audit.json", "python-opencv-native-runtime-audit.json", "python-native-services-final-arm64-audit.json"]:
            with self.subTest(report=name):
                report=json.loads((ROOT / "tests/tour" / name).read_text(encoding="utf-8"))
                self.assertTrue(report["ok"])
                self.assertEqual(report["runtime"]["platform"], "win-arm64")

    def test_core_document_size_limits(self):
        for name, limit in (("README.md", 500), ("AGENTS.md", 300)):
            with self.subTest(document=name):
                self.assertLessEqual(len((ROOT / name).read_text(encoding="utf-8").splitlines()), limit)


if __name__ == "__main__":
    unittest.main(verbosity=2)
