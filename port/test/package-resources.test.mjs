// 独立运行：node --test --test-timeout=30000 test/package-resources.test.mjs；不写 dist/dist-test。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateBootstrapTools, validateEngineSource, validateWindowsArmResources } from "../tools/package-resources.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const put = (root, path, bytes) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
};
const json = (root, path, value) => put(root, path, JSON.stringify(value));

function fixture(run) {
  mkdirSync(join(root, "tmp"), { recursive: true });
  const workspace = mkdtempSync(join(root, "tmp", "package-resources-"));
  const port = join(workspace, "port");
  const pythonRuntimeDir = join(port, "vendor/python-runtime");
  const profileDir = join(pythonRuntimeDir, "win32-arm64");
  const bootstrapDir = join(port, "build/native/win32-arm64/bootstrap");
  const engineDistDir = join(port, "build/native/win32-arm64/engine");
  const engineDirectory = join(workspace, "engine");
  try {
    for (const name of ["tools/package.mjs", "tools/packaging-config.mjs", "tools/package-resources.mjs",
      "src/shared/runtime-profile.mjs", "src/shared/runtime-architecture.mjs", "src/shared/engine-manifest.mjs"]) {
      mkdirSync(dirname(join(port, name)), { recursive: true });
      copyFileSync(join(root, name), join(port, name));
    }
    json(port, "package.json", { type: "module", version: "1.0.0", config: { claudeAgentSdkVersion: "0.3.305" } });
    put(port, "dist/main/index.cjs", "// 不构建应用");
    put(engineDirectory, ".python-version", "3.14.6\n");
    put(engineDirectory, "uv.lock", "base lock");
    const profileFiles = { "pyproject.toml": "fixture project", "uv.lock": "fixture lock", "wheels/fixture.whl": "fake wheel" };
    for (const [path, data] of Object.entries(profileFiles)) put(profileDir, path, data);
    const profile = { schemaVersion: 1, targetId: "win32-arm64", pythonVersion: "3.14.6", status: "ready",
      baseLockSha256: hash("base lock"), files: Object.entries(profileFiles).map(([path, data]) => ({ path, sha256: hash(data) })) };
    json(profileDir, "profile.json", profile);
    const pe = Buffer.alloc(128);
    pe.write("MZ"); pe.writeUInt32LE(64, 0x3c); pe.write("PE\0\0", 64); pe.writeUInt16LE(0xaa64, 68);
    const files = {
      "ffmpeg.exe": pe, "ffprobe.exe": pe, "uv.exe": pe, "node/node.exe": pe,
      "node/npm.cmd": "fixture npm", "node/npx.cmd": "fixture npx",
      "node/node_modules/npm/package.json": JSON.stringify({ name: "npm" }),
      "node/node_modules/npm/bin/npm-cli.js": "throw new Error('不得执行资源代码')",
      "node/node_modules/npm/bin/npx-cli.js": "throw new Error('不得执行资源代码')",
      "node/node_modules/npm/lib/cli.js": "throw new Error('不得执行资源代码')",
    };
    for (const [path, bytes] of Object.entries(files)) put(bootstrapDir, path, bytes);
    const tools = { schemaVersion: 1, targetId: "win32-arm64", preparedBy: "reelkiln.prepare-windows-bootstrap",
      files: Object.entries(files).map(([path, bytes]) => ({ path, sha256: hash(bytes), ...(path.endsWith(".exe") ? { machine: "0xaa64" } : {}) })),
      toolGroups: { ffmpeg: ["ffmpeg.exe"], ffprobe: ["ffprobe.exe"], uv: ["uv.exe"] } };
    json(bootstrapDir, "bootstrap-tools.json", tools);
    const source = { version: "0.1.57", minAppVersion: "0.0.40-port.0", file: "engine-fixture.tar.gz", sha256: hash("source archive fixture") };
    put(engineDistDir, source.file, "source archive fixture");
    json(engineDistDir, "engine.manifest.json", source);
    // SDK 安装桩只记录事件：损坏资源必须在它执行前被拒绝，不联网、不安装。
    put(port, "tools/install-agent-sdk.mjs", `import { writeFileSync } from 'node:fs'; writeFileSync(new URL('../sdk-invoked', import.meta.url), 'called'); process.exit(93);`);
    json(port, "node_modules/electron-builder/package.json", { type: "module", exports: "./index.mjs" });
    put(port, "node_modules/electron-builder/index.mjs", `
import { mkdirSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
const target = { createTarget: () => [] }; export const Platform = { WINDOWS: target, LINUX: target, MAC: target };
export async function build({config}) { mkdirSync(config.directories.output, {recursive:true}); writeFileSync(join(config.directories.output, 'captured.json'), JSON.stringify(config)); return []; }
`);
    const cli = (flags = []) => spawnSync(process.execPath, [join(port, "tools/package.mjs"), "--platform", "win", "--arch", "arm64", ...flags], {
      encoding: "utf8", timeout: 5000, windowsHide: true,
    });
    run({ port, pythonRuntimeDir, profileDir, bootstrapDir, engineDistDir, engineDirectory, profile, tools, source, cli,
      saveTools: () => json(bootstrapDir, "bootstrap-tools.json", tools), saveSource: () => json(engineDistDir, "engine.manifest.json", source) });
  } finally { rmSync(workspace, { recursive: true, force: true }); }
}

test("源码最低版本与端口预发行版使用同一运行时兼容规则", () => {
  fixture((f) => {
    f.source.minAppVersion = "0.0.40"; f.saveSource();
    assert.throws(() => validateEngineSource(f.engineDistDir,"0.0.40-port.0"),/requires app/);
    f.source.minAppVersion = "0.0.40-port.0"; f.saveSource();
    assert.equal(validateEngineSource(f.engineDistDir,"0.0.40-port.0").version,f.source.version);
  });
});

test("完整 ARM fixture：只读校验通过，工具和独立源码分别映射 bootstrap；完整资源后才允许进入 SDK 安装", { timeout: 30000 }, () => {
  fixture((f) => {
    assert.deepEqual(validateWindowsArmResources(f), { profileFiles: 3 });
    const result = f.cli(["--no-sdk"]);
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(readFileSync(join(f.port, "release/captured.json"), "utf8"));
    assert.deepEqual(config.extraResources, [
      { from: f.bootstrapDir, to: "bootstrap" },
      { from: f.engineDistDir, to: "bootstrap", filter: ["engine.manifest.json", "engine*.tar.gz"] },
      { from: f.pythonRuntimeDir, to: "python-runtime" },
    ]);
    assert.deepEqual(config.win.target[0].arch, ["arm64"]);
    const sdk = f.cli();
    assert.notEqual(sdk.status, 0);
    assert.equal(existsSync(join(f.port, "sdk-invoked")), true);
  });
});

const cases = [
  ["源码缺 version", (f) => { delete f.source.version; f.saveSource(); }, /no version/],
  ["源码缺 minAppVersion", (f) => { delete f.source.minAppVersion; f.saveSource(); }, /no minAppVersion/],
  ["源码版本字段类型错误", (f) => { f.source.version = 12; f.saveSource(); }, /no version/],
  ["源码最小版本非法", (f) => { f.source.minAppVersion = "not-a-version"; f.saveSource(); }, /invalid app version/],
  ["源码低于plan-free契约", (f) => { f.source.minAppVersion = "0.0.10"; f.saveSource(); }, /predates/],
  ["源码需要更新的app", (f) => { f.source.minAppVersion = "2.0.0"; f.saveSource(); }, /requires app/],
  ["工具树占用源码manifest名", (f) => { const path = "engine.manifest.json"; put(f.bootstrapDir,path,"collision"); f.tools.files.push({path,sha256:hash("collision")});f.saveTools(); }, /文件清单路径/],
  ["工具树占用源码归档名", (f) => { const path = "engine-conflict.tar.gz"; put(f.bootstrapDir,path,"collision"); f.tools.files.push({path,sha256:hash("collision")});f.saveTools(); }, /文件清单路径/],
  ["缺 profile", (f) => rmSync(join(f.profileDir, "profile.json")), /ENOENT/],
  ["profile 非 ready", (f) => json(f.profileDir, "profile.json", { ...f.profile, status: "candidate" }), /status.*ready/],
  ["缺独立源码目录", (f) => rmSync(f.engineDistDir, { recursive: true }), /engine/],
  ["缺源码 manifest", (f) => rmSync(join(f.engineDistDir, "engine.manifest.json")), /engine.manifest/],
  ["源码 tar 改字节", (f) => put(f.engineDistDir, f.source.file, "tampered"), /tar SHA256/],
  ["源码 manifest 越界", (f) => { f.source.file = "../engine-escape.tar.gz"; f.saveSource(); }, /安全 tar basename/],
  ["源码 tar 缺失", (f) => rmSync(join(f.engineDistDir, f.source.file)), /ENOENT/],
  ["缺工具目录", (f) => rmSync(f.bootstrapDir, { recursive: true }), /bootstrap/],
  ["缺工具 manifest", (f) => rmSync(join(f.bootstrapDir, "bootstrap-tools.json")), /bootstrap-tools/],
  ["工具错误 target", (f) => { f.tools.targetId = "win32-x64"; f.saveTools(); }, /targetId/],
  ["工具错误 schema", (f) => { f.tools.schemaVersion = 2; f.saveTools(); }, /schema/],
  ["工具错误 preparedBy", (f) => { f.tools.preparedBy = "unrecognized"; f.saveTools(); }, /preparedBy/],
  ["工具哈希错误", (f) => put(f.bootstrapDir, "node/npm.cmd", "tampered"), /SHA256/],
  ["未声明工具文件", (f) => put(f.bootstrapDir, "extra.txt", "undeclared"), /未声明文件/],
  ["声明工具缺失", (f) => rmSync(join(f.bootstrapDir, "uv.exe")), /ENOENT/],
  ["工具越界路径", (f) => { f.tools.files[0].path = "../escape"; f.saveTools(); }, /路径/],
  ["工具大小写重复", (f) => { f.tools.files.push({ ...f.tools.files[0], path: "FFMPEG.exe" }); f.saveTools(); }, /重复/],
  ["缺 npm 入口声明", (f) => { f.tools.files = f.tools.files.filter((r) => !r.path.endsWith("npm-cli.js")); f.saveTools(); }, /入口未声明/],
  ["工具组越界", (f) => { f.tools.toolGroups.ffmpeg.push("../bad.dll"); f.saveTools(); }, /平面工具组/],
  ["工具错误 PE 架构", (f) => { f.tools.files[0].machine = "0x8664"; f.saveTools(); }, /PE machine/],
  ["已存在工具路径不是目录", (f) => { rmSync(f.bootstrapDir, { recursive: true }); put(f.port, "build/native/win32-arm64/bootstrap", "not directory"); }, /非链接目录/],
  ["目录越界 symlink/junction", (f) => {
    const npm = join(f.bootstrapDir, "node/node_modules/npm");
    const outside = join(f.port, "outside-npm");
    renameSync(npm, outside); symlinkSync(outside, npm, process.platform === "win32" ? "junction" : "dir");
  }, /非链接目录/],
  ["源码目录越界 symlink/junction", (f) => {
    const outside = join(f.port, "outside-engine");
    renameSync(f.engineDistDir, outside); symlinkSync(outside, f.engineDistDir, process.platform === "win32" ? "junction" : "dir");
  }, /非链接目录/],
];
for (const [name, corrupt, expected] of cases) {
  test(`CLI 完整 ARM 门禁在任何 SDK 安装前拒绝：${name}`, { timeout: 30000 }, () => fixture((f) => {
    corrupt(f);
    const result = f.cli();
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(result.error, undefined);
    assert.match(result.stderr, expected);
    assert.equal(existsSync(join(f.port, "sdk-invoked")), false, "不得先自动安装 SDK");
    assert.equal(existsSync(join(f.port, "release/captured.json")), false, "不得进入 builder");
  }));
}

test("--no-native-runtime 明确允许未完备开发包，保持 ARM 目标和警告", { timeout: 30000 }, () => fixture((f) => {
  rmSync(f.pythonRuntimeDir, { recursive: true });
  rmSync(f.bootstrapDir, { recursive: true });
  rmSync(f.engineDistDir, { recursive: true });
  const result = f.cli(["--no-native-runtime", "--no-sdk"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /未完备开发包/);
  assert.equal(JSON.parse(result.stdout).arch, "arm64");
  const config = JSON.parse(readFileSync(join(f.port, "release/captured.json"), "utf8"));
  assert.deepEqual(config.extraResources, []);
}));

test("工具声明的每个非入口文件也必须校验 SHA256", { timeout: 30000 }, () => fixture((f) => {
  put(f.bootstrapDir, "node/node_modules/npm/lib/cli.js", "changed dependency");
  assert.throws(() => validateBootstrapTools(f.bootstrapDir), /SHA256/);
}));
