// 仅验证打包选择和资源接线；electron-builder 使用本地 fixture，不构建安装器或下载资源。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { builderConfig, selectPackageArch } from "../tools/packaging-config.mjs";
import { resolveWindowsRuntime } from "../src/shared/runtime-architecture.mjs";

const root = resolve(__dirname, "..");
const windows = { platform: "win" as const, hostPlatform: "win", processArch: "x64" };

test("Windows ARM 宿主+x64 Node 默认选择 ARM Electron，显式目标可交叉编译且不探宿主", () => {
  let calls = 0;
  assert.equal(selectPackageArch({ ...windows, detectWindowsHost: (o) => {
    calls++;
    assert.deepEqual(o, { override: "auto", processArch: "x64" });
    return { hostArch: "arm64" };
  } }), "arm64");
  assert.equal(calls, 1);
  const forbiddenProbe = () => { throw new Error("不应执行宿主探针"); };
  assert.equal(selectPackageArch({ ...windows, explicitArch: "x64", detectWindowsHost: forbiddenProbe }), "x64");
  assert.equal(selectPackageArch({ ...windows, explicitArch: "arm64", detectWindowsHost: forbiddenProbe }), "arm64");
  assert.equal(selectPackageArch({ ...windows, hostPlatform: "linux", explicitArch: "arm64", detectWindowsHost: forbiddenProbe }), "arm64");
  assert.equal(selectPackageArch({ ...windows, hostPlatform: "win32", detectWindowsHost: () => ({ hostArch: "x64" }) }), "x64");
});

test("打包架构仅接受精确 x64/arm64；未知值和探测失败不得静默降级", () => {
  for (const explicitArch of ["", "auto", "AMD64", "aarch64", "ia32", "unknown"]) {
    assert.throws(() => selectPackageArch({ ...windows, explicitArch }), /架构非法/);
  }
  for (const processArch of ["unknown", "ia32", "riscv64", ""]) {
    assert.throws(() => selectPackageArch({ platform: "linux", hostPlatform: "linux", processArch }), /架构非法/);
    assert.throws(() => selectPackageArch({ ...windows, processArch }), /架构非法/);
  }
  assert.throws(() => selectPackageArch({ ...windows, detectWindowsHost: () => ({ hostArch: "unknown" }) }), /架构非法/);
  assert.throws(() => selectPackageArch({ ...windows, detectWindowsHost: () => { throw new Error("宿主证据不足"); } }), /宿主证据不足/);
});

test("Linux/macOS 及跨平台默认保持 process.arch，不运行 Windows 探针", () => {
  for (const [platform, hostPlatform] of [
    ["linux", "linux"], ["mac", "mac"], ["win", "linux"], ["win", "darwin"], ["mac", "win"], ["linux", "win32"],
  ] as const) {
    for (const processArch of ["arm64", "x64"]) {
      assert.equal(selectPackageArch({ platform, hostPlatform, processArch, detectWindowsHost: () => {
        throw new Error("非 Windows 本机打包不应探测");
      } }), processArch);
    }
  }
});

test("VIDEOCLAW_PORT_RUNTIME_ARCH 不得覆盖 Electron 默认目标", () => {
  const previous = process.env.VIDEOCLAW_PORT_RUNTIME_ARCH;
  try {
    for (const override of ["x64", "arm64", "auto", "invalid", ""]) {
      process.env.VIDEOCLAW_PORT_RUNTIME_ARCH = override;
      assert.equal(selectPackageArch({ ...windows, detectWindowsHost: (options) =>
        resolveWindowsRuntime({ ...options, hostArch: "arm64" }),
      }), "arm64");
      assert.equal(selectPackageArch({ ...windows, explicitArch: "x64" }), "x64");
    }
  } finally {
    if (previous === undefined) delete process.env.VIDEOCLAW_PORT_RUNTIME_ARCH;
    else process.env.VIDEOCLAW_PORT_RUNTIME_ARCH = previous;
  }
});

test("两种 Windows Electron 架构都复制完整 Python runtime 到 asar 外，且与 SDK/bootstrap 隔离", () => {
  for (const arch of ["arm64", "x64"] as const) {
    const c = builderConfig({
      platform: "win", arch, sdkDir: "/staged/sdk", version: "1",
      pythonRuntimeDir: "/staged/python-runtime",
      bootstrapDir: `/staged/native/win32-${arch}/bootstrap`,
    });
    assert.equal(c.asar, true);
    assert.deepEqual(c.win.target, [{ target: "nsis", arch: [arch] }, { target: "portable", arch: [arch] }]);
    assert.deepEqual(c.extraResources.find((r: any) => r.to === "python-runtime"), {
      from: "/staged/python-runtime", to: "python-runtime",
    }, "整目录复制，不按 Electron 架构筛掉其他 profile 或 wheel");
    assert.ok(c.extraResources.some((r: any) => r.to === "bootstrap" && r.from.endsWith(`win32-${arch}/bootstrap`)));
    assert.ok(c.extraResources.some((r: any) => r.to === "claude-agent-sdk/node_modules"));
    assert.ok(c.files.includes("!vendor{,/**/*}"));
    assert.ok(!c.files.some((f: string) => f.startsWith("vendor") || f.includes("python-runtime")));
  }
  assert.ok(!builderConfig({ platform: "win", arch: "x64", version: "1" }).extraResources.some((r: any) => r.to === "python-runtime"));
});

/** 隔离的 CLI fixture：只写本地假资源，build 替身记录配置而不生成安装器。 */
function withPackager(run: (fixture: string) => void) {
  mkdirSync(join(root, "tmp"), { recursive: true });
  const workspace = mkdtempSync(join(root, "tmp", "vc-package-arch-"));
  const fixture = join(workspace, "port");
  const put = (relative: string, content: string) => {
    const path = join(fixture, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  try {
    for (const file of ["tools/package.mjs", "tools/packaging-config.mjs", "tools/package-resources.mjs", "src/shared/runtime-architecture.mjs", "src/shared/runtime-profile.mjs", "src/shared/remotion-profile.mjs", "src/shared/engine-manifest.mjs"]) {
      mkdirSync(dirname(join(fixture, file)), { recursive: true });
      copyFileSync(join(root, file), join(fixture, file));
    }
    put("package.json", JSON.stringify({ type: "module", version: "1.0.0", config: { claudeAgentSdkVersion: "0.3.305" } }));
    put("dist/main/index.cjs", "// 已有产物占位；测试不构建应用");
    put("../engine/.python-version", "3.14.6\n");
    put("../engine/uv.lock", "测试引擎基锁\n");
    put("node_modules/electron-builder/package.json", JSON.stringify({ type: "module", exports: "./index.mjs" }));
    put("node_modules/electron-builder/index.mjs", `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const target = { createTarget: () => [] };
export const Platform = { WINDOWS: target, LINUX: target, MAC: target };
export async function build({ config }) {
  mkdirSync(config.directories.output, { recursive: true });
  writeFileSync(join(config.directories.output, "captured.json"), JSON.stringify(config));
  return [];
}
`);
    nativeRemotion(fixture);
    run(fixture);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
}

function nativeRemotion(fixture: string) {
  const directory = join(fixture, "vendor/remotion-runtime/win32-arm64");
  mkdirSync(directory, { recursive: true });
  const binary = Buffer.alloc(128); binary.write("MZ"); binary.writeUInt32LE(64, 60); binary.writeUInt32LE(0x00004550, 64); binary.writeUInt16LE(0xaa64, 68);
  const names = ["remotion.exe", "avcodec-61.dll", "avformat-61.dll", "avfilter-10.dll", "avdevice-61.dll", "avutil-59.dll", "swresample-5.dll", "swscale-8.dll"];
  const refs = ["@remotion/renderer/package.json", "@remotion/cli/package.json", "@remotion/cli/remotion-cli.js", ...["audio-codec", "browser-executable", "binaries-directory", "chrome-mode"].map((name) => "@remotion/renderer/dist/options/" + name + ".js")];
  for (const name of names) writeFileSync(join(directory, name), binary);
  const digest = createHash("sha256").update(binary).digest("hex");
  writeFileSync(join(directory, "profile.json"), JSON.stringify({ schemaVersion: 1, targetId: "win32-arm64", status: "ready", preparedBy: "reelkiln.promote-remotion-native", rendererVersion: "4.0.505", aacEncoder: "aac", files: names.map((path) => ({ path, sha256: digest })), rendererFiles: refs.map((path) => ({ path, sha256: "1".repeat(64) })) }));
}

/** 最小资源夹具：只满足清单/PE 头/摘要契约，不运行工具，也不声称功能或实机已验收。 */
function nativeBootstrap(fixture: string) {
  const bootstrap = join(fixture, "build/native/win32-arm64/bootstrap");
  const engineDist = join(fixture, "build/native/win32-arm64/engine");
  const put = (directory: string, path: string, bytes: string | Buffer) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), bytes);
  };
  const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const pe = Buffer.alloc(128);
  pe.write("MZ"); pe.writeUInt32LE(64, 0x3c); pe.write("PE\0\0", 64); pe.writeUInt16LE(0xaa64, 68);
  const files: Record<string, string | Buffer> = {
    "ffmpeg.exe": pe, "ffprobe.exe": pe, "uv.exe": pe, "node/node.exe": pe,
    "node/npm.cmd": "fixture npm", "node/npx.cmd": "fixture npx",
    "node/node_modules/npm/package.json": JSON.stringify({ name: "npm" }),
    "node/node_modules/npm/bin/npm-cli.js": "throw new Error('不得执行夹具');",
    "node/node_modules/npm/bin/npx-cli.js": "throw new Error('不得执行夹具');",
    "node/node_modules/npm/lib/cli.js": "throw new Error('不得执行夹具');",
  };
  for (const [path, bytes] of Object.entries(files)) put(bootstrap, path, bytes);
  put(bootstrap, "bootstrap-tools.json", JSON.stringify({
    schemaVersion: 1, targetId: "win32-arm64", preparedBy: "reelkiln.prepare-windows-bootstrap",
    files: Object.entries(files).map(([path, bytes]) => ({ path, sha256: hash(bytes), ...(path.endsWith(".exe") ? { machine: "0xaa64" } : {}) })),
    toolGroups: { ffmpeg: ["ffmpeg.exe"], ffprobe: ["ffprobe.exe"], uv: ["uv.exe"] },
  }));
  // 真实的最小 ustar + gzip，内容仅为 fixture 版本 JSON；预检只核摘要，不解包/执行。
  const payload = Buffer.from(JSON.stringify({ version: "fixture" }));
  const header = Buffer.alloc(512);
  header.write("engine/ENGINE_VERSION.json");
  const octal = (offset: number, length: number, value: number) => header.write(value.toString(8).padStart(length - 1, "0") + "\0", offset, length);
  octal(100, 8, 0o644); octal(108, 8, 0); octal(116, 8, 0); octal(124, 12, payload.length); octal(136, 12, 0);
  header.fill(32, 148, 156); header.write("0", 156); header.write("ustar\0", 257); header.write("00", 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  const tar = gzipSync(Buffer.concat([header, payload, Buffer.alloc(512 - payload.length), Buffer.alloc(1024)]));
  const file = "engine-fixture.tar.gz";
  put(engineDist, file, tar);
  put(engineDist, "engine.manifest.json", JSON.stringify({ version: "fixture", minAppVersion: "0.0.40-port.0", file, sha256: hash(tar) }));
  return { bootstrap, engineDist };
}

/** fake wheel 只验证清单完整性，不运行 uv、不表示原生功能已验收。 */
function nativeRuntime(fixture: string) {
  const runtime = join(fixture, "vendor/python-runtime");
  const directory = join(runtime, "win32-arm64");
  const hash = (data: string) => createHash("sha256").update(data).digest("hex");
  const files = {
    "pyproject.toml": "[project]\nname = 'fixture'\nversion = '0.0.0'\n",
    "uv.lock": "测试覆盖锁\n",
    "wheels/fixture-cp314-cp314-win_arm64.whl": "假 wheel，仅验证文件完整性，不实际安装\n",
  };
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), data);
  }
  const profile = {
    schemaVersion: 1, targetId: "win32-arm64", pythonVersion: "3.14.6", status: "ready",
    baseLockSha256: hash("测试引擎基锁\n"),
    files: Object.entries(files).map(([path, data]) => ({ path, sha256: hash(data) })),
  };
  const save = () => writeFileSync(join(directory, "profile.json"), JSON.stringify(profile) + "\n");
  save();
  const { bootstrap, engineDist } = nativeBootstrap(fixture);
  return { runtime, directory, profile, save, bootstrap, engineDist };
}

function packageCli(fixture: string, arch: "x64" | "arm64", flags: string[] = []) {
  return spawnSync(process.execPath, [join(fixture, "tools/package.mjs"), "--platform", "win", "--arch", arch, "--no-sdk", ...flags], {
    encoding: "utf8", timeout: 15000, windowsHide: true,
  });
}

test("CLI：ARM64 缺 profile 默认失败，--no-native-runtime 明确生成未完备开发包而非改成 x64", () => {
  withPackager((fixture) => {
    const missing = packageCli(fixture, "arm64");
    assert.notEqual(missing.status, 0, missing.stderr);
    assert.match(missing.stderr, /win32-arm64.*profile\.json/);
    assert.match(missing.stderr, /--no-native-runtime/);
    assert.equal(existsSync(join(fixture, "release/captured.json")), false);
    const development = packageCli(fixture, "arm64", ["--no-native-runtime"]);
    assert.equal(development.status, 0, development.stderr);
    assert.match(development.stderr, /未完备开发包/);
    const config = JSON.parse(readFileSync(join(fixture, "release/captured.json"), "utf8"));
    assert.deepEqual(config.win.target[0].arch, ["arm64"]);
    assert.ok(!config.extraResources.some((r: any) => r.to === "python-runtime"));
    assert.equal(JSON.parse(development.stdout).arch, "arm64");
  });
});

test("CLI：x64 缺 runtime 仍可打包并警告，不虚报实机验证", () => {
  withPackager((fixture) => {
    const result = packageCli(fixture, "x64");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /WARNING.*ARM64 Python profile/);
    assert.match(result.stderr, /UNVERIFIED/);
    const config = JSON.parse(readFileSync(join(fixture, "release/captured.json"), "utf8"));
    assert.deepEqual(config.win.target[0].arch, ["x64"]);
    assert.ok(!config.extraResources.some((r: any) => r.to === "python-runtime" || r.to === "bootstrap"));
  });
});

for (const [name, corrupt, expected] of [
  ["空对象", (f: ReturnType<typeof nativeRuntime>) => { writeFileSync(join(f.directory, "profile.json"), "{}"); }, /版本|目标/],
  ["candidate 状态", (f: ReturnType<typeof nativeRuntime>) => { f.profile.status = "candidate"; f.save(); }, /只允许 status 为 ready/],
  ["目标错误", (f: ReturnType<typeof nativeRuntime>) => { f.profile.targetId = "win32-x64"; f.save(); }, /目标/],
  ["Python pin 不符", (f: ReturnType<typeof nativeRuntime>) => { f.profile.pythonVersion = "3.14.5"; f.save(); }, /\.python-version/],
  ["基锁不符", (f: ReturnType<typeof nativeRuntime>) => { f.profile.baseLockSha256 = "0".repeat(64); f.save(); }, /基锁 SHA256 不符/],
  ["危险路径", (f: ReturnType<typeof nativeRuntime>) => { f.profile.files[0].path = "../escape"; f.save(); }, /路径/],
  ["篡改 wheel", (f: ReturnType<typeof nativeRuntime>) => { writeFileSync(join(f.directory, "wheels/fixture-cp314-cp314-win_arm64.whl"), "篡改资源"); }, /源文件 SHA256 不符/],
  ["缺少清单文件", (f: ReturnType<typeof nativeRuntime>) => { rmSync(join(f.directory, "uv.lock")); }, /ENOENT/],
  ["缺少 profile", (f: ReturnType<typeof nativeRuntime>) => { rmSync(join(f.directory, "profile.json")); }, /ENOENT/],
] as const) {
  test(`CLI：ARM64 和携带 ARM 资源的 x64 均拒绝${name}，显式禁用仍可生成开发包`, { timeout: 30000 }, () => {
    withPackager((fixture) => {
      const f = nativeRuntime(fixture);
      corrupt(f);
      for (const arch of ["arm64", "x64"] as const) {
        const result = packageCli(fixture, arch);
        assert.notEqual(result.status, 0, result.stderr);
        assert.match(result.stderr, expected);
        assert.match(result.stderr, /--no-native-runtime/);
        assert.equal(existsSync(join(fixture, "release/captured.json")), false);
      }
      const development = packageCli(fixture, "arm64", ["--no-native-runtime"]);
      assert.equal(development.status, 0, development.stderr);
      assert.match(development.stderr, /未完备开发包/);
      const config = JSON.parse(readFileSync(join(fixture, "release/captured.json"), "utf8"));
      assert.ok(!config.extraResources.some((r: any) => r.to === "python-runtime"));
    });
  });
}

test("CLI：两种 Electron 目标都携带 ARM profile 整目录，各自使用 win32-{arch}/bootstrap", () => {
  withPackager((fixture) => {
    const { runtime, engineDist } = nativeRuntime(fixture);
    mkdirSync(join(runtime, "win32-x64"), { recursive: true });
    writeFileSync(join(runtime, "win32-x64/profile.json"), "{}");
    for (const arch of ["x64", "arm64"] as const) {
      const bootstrap = join(fixture, `build/native/win32-${arch}/bootstrap`);
      mkdirSync(bootstrap, { recursive: true });
      const result = packageCli(fixture, arch);
      assert.equal(result.status, 0, result.stderr);
      const config = JSON.parse(readFileSync(join(fixture, "release/captured.json"), "utf8"));
      assert.deepEqual(config.extraResources, [
        { from: bootstrap, to: "bootstrap" },
        ...(arch === "arm64" ? [{ from: engineDist, to: "bootstrap", filter: ["engine.manifest.json", "engine*.tar.gz"] }] : []),
        { from: runtime, to: "python-runtime" },
        ...(arch === "arm64" ? [{ from: join(fixture, "vendor/remotion-runtime/win32-arm64"), to: "remotion-runtime/win32-arm64" }] : []),
      ]);
      assert.equal(JSON.parse(result.stdout).arch, arch);
    }
    const excluded = packageCli(fixture, "arm64", ["--no-native-runtime"]);
    assert.equal(excluded.status, 0, excluded.stderr);
    const config = JSON.parse(readFileSync(join(fixture, "release/captured.json"), "utf8"));
    assert.ok(!config.extraResources.some((r: any) => r.to === "python-runtime"), "显式禁用即使资源存在也不携带");
  });
});
