// 独立窄测；只在临时 fixture 内合成静态材料，不执行/安装 SDK，不代表实机能力。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { builderConfig } from "../tools/packaging-config.mjs";
import { REQUIRED_REMOTION_FILES, REQUIRED_RENDERER_FILES } from "../src/shared/remotion-profile.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const put = (root, name, bytes) => {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), bytes);
};
const json = (root, name, value) => put(root, name, JSON.stringify(value));
function pe(machine = 0xaa64) {
  const bytes = Buffer.alloc(128);
  bytes.write("MZ"); bytes.writeUInt32LE(64, 0x3c);
  bytes.write("PE\0\0", 64); bytes.writeUInt16LE(machine, 68);
  return bytes;
}
function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), "remotion-packaging-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const port = join(workspace, "port");
  for (const name of ["tools/package.mjs", "tools/packaging-config.mjs", "tools/package-resources.mjs",
    "src/shared/runtime-architecture.mjs", "src/shared/runtime-profile.mjs",
    "src/shared/engine-manifest.mjs", "src/shared/remotion-profile.mjs"]) {
    mkdirSync(dirname(join(port, name)), { recursive: true });
    copyFileSync(join(root, name), join(port, name));
  }
  json(port, "package.json", { type: "module", version: "1.0.0", config: { claudeAgentSdkVersion: "0.3.305" } });
  put(port, "dist/main/index.cjs", "// 仅 fixture 占位，不运行共享构建");
  put(port, "tools/install-agent-sdk.mjs", `import {writeFileSync} from "node:fs";
writeFileSync(new URL("../sdk-invoked", import.meta.url), "called"); process.exit(93);`);
  json(port, "node_modules/electron-builder/package.json", { type: "module", exports: "./index.mjs" });
  put(port, "node_modules/electron-builder/index.mjs", `
import {mkdirSync, writeFileSync} from "node:fs"; import {join} from "node:path";
const target = {createTarget: () => []}; export const Platform = {WINDOWS: target, LINUX: target, MAC: target};
export async function build({config}) {
  mkdirSync(config.directories.output, {recursive: true});
  writeFileSync(join(config.directories.output, "captured.json"), JSON.stringify(config)); return [];
}`);
  const native = join(port, "vendor/remotion-runtime/win32-arm64");
  const materials = Object.fromEntries(REQUIRED_REMOTION_FILES.map((name) => [name, pe()]));
  materials["licenses/fixture.txt"] = "仅测试静态材料";
  materials["provenance.json"] = '{"fixture":true}';
  for (const [name, bytes] of Object.entries(materials)) put(native, name, bytes);
  const profile = {
    schemaVersion: 1, targetId: "win32-arm64", status: "ready",
    preparedBy: "reelkiln.promote-remotion-native", rendererVersion: "4.0.505", aacEncoder: "aac",
    files: Object.entries(materials).map(([path, bytes]) => ({ path, sha256: hash(bytes) })),
    rendererFiles: REQUIRED_RENDERER_FILES.map((path) => ({ path, sha256: hash(`fixture 引用：${path}`) })),
  };
  const save = () => json(native, "profile.json", profile);
  save();
  const captured = join(port, "release/captured.json");
  const cli = ({ arch = "arm64", platform = "win", sdk = false, env = {} } = {}) => {
    const environment = { ...process.env };
    delete environment.VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR;
    return spawnSync(process.execPath, [join(port, "tools/package.mjs"),
      "--platform", platform, "--arch", arch, "--no-native-runtime", ...(sdk ? [] : ["--no-sdk"])],
    { cwd: port, env: { ...environment, ...env }, encoding: "utf8", timeout: 5000, windowsHide: true });
  };
  return { workspace, port, native, profile, save, cli, captured };
}
function rejected(f, expected, env = {}) {
  const result = f.cli({ sdk: true, env });
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0, result.stderr);
  assert.match(result.stderr, expected);
  assert.equal(existsSync(join(f.port, "sdk-invoked")), false, "预检失败不得安装 SDK");
  assert.equal(existsSync(f.captured), false, "预检失败不得调用 builder");
}
test("ARM 清单仅将已验证整根映射到 asar 外，无独立 preload；保留安装器/便携目标", (t) => {
  const f = fixture(t);
  const result = f.cli();
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(readFileSync(f.captured, "utf8"));
  assert.equal(config.asar, true);
  assert.deepEqual(config.extraResources, [{ from: f.native, to: "remotion-runtime/win32-arm64" }]);
  assert.deepEqual(config.win.target, [{ target: "nsis", arch: ["arm64"] }, { target: "portable", arch: ["arm64"] }]);
});
test("绝对开发覆盖：清单与校验同根，不要求默认资源存在", (t) => {
  const f = fixture(t);
  const override = join(f.workspace, "override");
  renameSync(f.native, override);
  const result = f.cli({ env: { VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR: override } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(f.captured, "utf8")).extraResources,
    [{ from: override, to: "remotion-runtime/win32-arm64" }]);
});
for (const [name, corrupt, expected, overrideEnv = {}] of [
  ["缺目录", (f) => rmSync(f.native, { recursive: true }), /路径不存在/],
  ["缺 profile", (f) => rmSync(join(f.native, "profile.json")), /profile.json/],
  ["缺 native 文件", (f) => rmSync(join(f.native, "remotion.exe")), /声明文件不存在/],
  ["未声明文件", (f) => put(f.native, "undeclared.txt", "extra"), /未声明文件/],
  ["未声明目录", (f) => mkdirSync(join(f.native, "extra")), /未声明目录/],
  ["错误目标", (f) => { f.profile.targetId = "win32-x64"; f.save(); }, /targetId/],
  ["错误状态", (f) => { f.profile.status = "candidate"; f.save(); }, /status/],
  ["非 exact8keys", (f) => { f.profile.extra = true; f.save(); }, /清单字段/],
  ["非 AA64 且 hash 匹配", (f) => {
    put(f.native, "remotion.exe", pe(0x8664));
    f.profile.files[0].sha256 = hash(pe(0x8664)); f.save();
  }, /PE 架构不是 ARM64/],
  ["相对路径覆盖", () => {}, /必须为绝对路径/, { VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR: "relative" }],
  ["绝对覆盖缺失不得回退", () => {}, /路径不存在/, (f) => ({ VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR: join(f.workspace, "missing") })],
]) {
  test(`CLI 在 SDK 及 builder 之前拒绝：${name}（Python 开发开关不能绕过）`, (t) => {
    const f = fixture(t); corrupt(f);
    rejected(f, expected, typeof overrideEnv === "function" ? overrideEnv(f) : overrideEnv);
  });
}
for (const name of [...REQUIRED_REMOTION_FILES, "licenses/fixture.txt", "provenance.json"]) {
  test(`完整读取并拒绝 hash 错误：${name}`, (t) => {
    const f = fixture(t); put(f.native, name, "tampered"); rejected(f, /SHA256 不符/);
  });
}
for (const location of ["根", "祖先", "子目录"]) {
  test(`拒绝资源${location} junction/symlink`, (t) => {
    const f = fixture(t);
    const path = location === "根" ? f.native
      : location === "祖先" ? dirname(f.native) : join(f.native, "licenses");
    const outside = join(f.workspace, "linked");
    renameSync(path, outside);
    try { symlinkSync(outside, path, process.platform === "win32" ? "junction" : "dir"); }
    catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) { t.skip(`环境不允许创建链接：${error.code}`); return; }
      throw error;
    }
    rejected(f, /禁止符号链接或目录联接/);
  });
}
for (const platform of ["win", "linux", "mac"]) {
  test(`${platform}-x64 不要求、不携带 ARM 资源并忽略覆盖`, (t) => {
    const f = fixture(t); rmSync(f.native, { recursive: true });
    const result = f.cli({ arch: "x64", platform, env: { VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR: "relative-invalid" } });
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(readFileSync(f.captured, "utf8"));
    assert.deepEqual(config.extraResources, []);
    if (platform === "win") assert.deepEqual(config.win.target,
      [{ target: "nsis", arch: ["x64"] }, { target: "portable", arch: ["x64"] }]);
  });
}
test("builderConfig 即使收到 ARM 根也不在其他目标携带；Python 映射保持独立", () => {
  for (const [platform, arch] of [["win", "x64"], ["linux", "arm64"], ["mac", "arm64"]]) {
    const config = builderConfig({ platform, arch, version: "1", remotionRuntimeDir: "/verified",
      pythonRuntimeDir: "/python" });
    assert.deepEqual(config.extraResources, [{ from: "/python", to: "python-runtime" }]);
  }
});
test("完整 Remotion 静态资源通过后才可触达 SDK 安装", (t) => {
  const f = fixture(t);
  const result = f.cli({ sdk: true });
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(f.port, "sdk-invoked")), true);
  assert.equal(existsSync(f.captured), false);
});
test("独立 engine manifest/tar SHA256 检查仍保留，不能从相邻原源码目录代替", (t) => {
  const f = fixture(t);
  const source = join(f.port, "build/native/win32-arm64/engine");
  const manifest = { version: "fixture", minAppVersion: "0.0.40-port.0", file: "engine-fixture.tar.gz", sha256: hash("source") };
  json(source, "engine.manifest.json", manifest);
  put(source, manifest.file, "source");
  const valid = f.cli();
  assert.equal(valid.status, 0, valid.stderr);
  const config = JSON.parse(readFileSync(f.captured, "utf8"));
  assert(config.extraResources.some((r) => r.from === source && r.to === "bootstrap"));
  rmSync(f.captured);
  put(join(f.workspace, "engine"), manifest.file, "source");
  put(source, manifest.file, "tampered");
  rejected(f, /tar SHA256 不符/);
});
