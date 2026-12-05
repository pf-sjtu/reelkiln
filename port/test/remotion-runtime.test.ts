import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { REQUIRED_REMOTION_FILES, REQUIRED_RENDERER_FILES, type RemotionProfile } from "../src/shared/remotion-profile.mjs";
import { installRemotionRuntime, remotionRuntimeEnv, resolveNativeBrowser, resolveRemotionRuntimeDirectory } from "../src/main/engine/remotion-runtime";
import type { Runner } from "../src/main/engine/bootstrap";

// 仅测试真实临时 FS 上的安装契约；fake PE 和命令边界不代表 Windows ARM64 实机能力。
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
function fakePe(tag: string, machine = 0xaa64): Buffer {
  const bytes = Buffer.alloc(256);
  bytes.write("MZ", 0, "ascii");
  bytes.writeUInt32LE(80, 60);
  bytes.write("PE\0\0", 80, "ascii");
  bytes.writeUInt16LE(machine, 84);
  bytes.write(tag, 112, "utf8");
  return bytes;
}
function put(path: string, bytes: Buffer | string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}
interface Command {
  file: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
  cwd: string;
  timeoutMs: number | undefined;
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "reelkiln-remotion-unit-"));
  const engine = join(root, "engine");
  const runtime = join(root, "runtime");
  mkdirSync(engine);
  mkdirSync(runtime);
  const files = REQUIRED_REMOTION_FILES.map((path) => {
    const bytes = fakePe(path);
    put(join(runtime, path), bytes);
    return { path, sha256: sha256(bytes) };
  });
  const rendererFiles = REQUIRED_RENDERER_FILES.map((path) => {
    const bytes = path.endsWith("package.json")
      ? JSON.stringify({ name: path.includes("/renderer/") ? "@remotion/renderer" : "@remotion/cli", version: "4.0.505" })
      : `// 假 JS 引用：${path}\nmodule.exports = {};\n`;
    put(join(engine, "remotion", "node_modules", ...path.split("/")), bytes);
    return { path, sha256: sha256(bytes) };
  });
  const profile: RemotionProfile = {
    schemaVersion: 1,
    targetId: "win32-arm64",
    status: "ready",
    preparedBy: "reelkiln.promote-remotion-native",
    rendererVersion: "4.0.505",
    aacEncoder: "aac",
    files,
    rendererFiles,
  };
  const profilePath = join(runtime, "profile.json");
  put(profilePath, JSON.stringify(profile));
  const node = put(join(engine, ".port-node", "node.exe"), fakePe("node"));
  const browser = put(join(root, "chrome.exe"), fakePe("chrome"));
  const tools = {
    ffmpeg: put(join(root, "tools", "ffmpeg.exe"), fakePe("ffmpeg")),
    ffprobe: put(join(root, "tools", "ffprobe.exe"), fakePe("ffprobe")),
  };
  const env: Record<string, string | undefined> = {
    VIDEOCLAW_PORT_BROWSER_EXECUTABLE: browser,
    NODE_OPTIONS: "--max-old-space-size=512",
  };
  const calls: Command[] = [];
  const run: Runner = async (file, args, options = {}) => {
    calls.push({ file, args: [...args], env: { ...options.env }, cwd: options.cwd ?? "", timeoutMs: options.timeoutMs });
    if (args.includes("-version")) return "ffmpeg version fake --enable-static --disable-shared\n";
    if (file === node) return '诊断信息\n{"portRemotionReady":true,"nodeArch":"arm64","width":16,"height":16}\n';
    return "";
  };
  const install = (runner: Runner = run) => installRemotionRuntime(engine, { runtimeDirectory: runtime, tools, env, run: runner });
  const container = join(engine, ".port-remotion");
  const pointer = join(container, "current.json");
  const npmFile = (path: string) => join(engine, "remotion", "node_modules", ...path.split("/"));
  const snapshotPath = (snapshot: string) => join(container, snapshot);
  const assertClean = () => {
    if (existsSync(container)) assert.deepEqual(readdirSync(container).filter((name) => name.startsWith(".staging-") || name.startsWith(".pointer-")), []);
    assert.deepEqual(readdirSync(engine).filter((name) => name.startsWith(".port-remotion-probe-")), []);
  };
  return { root, engine, runtime, files, rendererFiles, profile, profilePath, node, browser, tools, env, calls, run, install, container, pointer, npmFile, snapshotPath, assertClean };
}
type Fixture = ReturnType<typeof fixture>;
function scenario(name: string, body: (f: Fixture) => void | Promise<void>) {
  test(name, { timeout: 30_000 }, async () => {
    const f = fixture();
    try { await body(f); } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
}
function treeBytes(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path, key);
      else result[key] = sha256(readFileSync(path));
    }
  };
  walk(root, "");
  return result;
}

scenario("运行时目录：开发版与打包版默认位置", (f) => {
  const base = { resourcesPath: join(f.root, "resources"), appPath: join(f.root, "app"), env: {} };
  assert.equal(resolveRemotionRuntimeDirectory({ ...base, packaged: false }), join(base.appPath, "vendor", "remotion-runtime", "win32-arm64"));
  assert.equal(resolveRemotionRuntimeDirectory({ ...base, packaged: true }), join(base.resourcesPath, "remotion-runtime", "win32-arm64"));
});
scenario("运行时目录：显式绝对路径及同值大小写变量", (f) => {
  assert.equal(resolveRemotionRuntimeDirectory({ resourcesPath: f.root, appPath: f.root, packaged: true, env: {
    VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR: f.runtime, videoclaw_port_remotion_runtime_dir: f.runtime,
  } }), f.runtime);
});
for (const value of ["", " ", "relative/runtime", "C:runtime", "\\runtime"]) {
  scenario(`运行时目录拒绝非绝对路径 ${JSON.stringify(value)}`, (f) => {
    assert.throws(() => resolveRemotionRuntimeDirectory({ resourcesPath: f.root, appPath: f.root, packaged: false, env: { VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR: value } }), /绝对路径/);
  });
}
scenario("运行时目录拒绝大小写冲突", (f) => {
  assert.throws(() => resolveRemotionRuntimeDirectory({ resourcesPath: f.root, appPath: f.root, packaged: false, env: {
    VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR: f.runtime, videoclaw_port_remotion_runtime_dir: f.engine,
  } }), /大小写冲突/);
});
scenario("浏览器：接受显式 ARM64 PE", (f) => {
  assert.equal(resolveNativeBrowser(f.env), resolve(f.browser));
});
scenario("浏览器：按 PROGRAMW6432 和 LOCALAPPDATA 查找", (f) => {
  const system = join(f.root, "Program Files");
  const local = join(f.root, "Local AppData");
  const suffix = ["Google", "Chrome", "Application", "chrome.exe"];
  const fallback = put(join(local, ...suffix), fakePe("local chrome"));
  assert.equal(resolveNativeBrowser({ PROGRAMW6432: system, LOCALAPPDATA: local }), fallback);
  const primary = put(join(system, ...suffix), fakePe("system chrome"));
  assert.equal(resolveNativeBrowser({ PROGRAMW6432: system, LOCALAPPDATA: local }), primary);
});
scenario("浏览器：无显式回退且拒绝 x64", (f) => {
  writeFileSync(f.browser, fakePe("x64 chrome", 0x8664));
  assert.throws(() => resolveNativeBrowser(f.env), /ARM64 PE/);
  assert.throws(() => resolveNativeBrowser({ VIDEOCLAW_PORT_BROWSER_EXECUTABLE: join(f.root, "missing.exe") }), /未找到/);
});
scenario("浏览器：拒绝现存相对路径和大小写冲突", (f) => {
  assert.throws(() => resolveNativeBrowser({ VIDEOCLAW_PORT_BROWSER_EXECUTABLE: "package.json" }), /绝对路径/);
  assert.throws(() => resolveNativeBrowser({ ...f.env, videoclaw_port_browser_executable: f.node }), /大小写冲突/);
});
scenario("正常安装：8 项原生资源、7 项 npm 引用、命令边界及 env 保留 NODE_OPTIONS", async (f) => {
  assert.equal(Object.keys(f.profile).length, 8);
  assert.equal(f.profile.files.length, 8);
  assert.equal(f.profile.rendererFiles.length, 7);
  const result = await f.install();
  assert.equal(result.profileSha256, sha256(readFileSync(f.profilePath)));
  assert.match(result.snapshot, /^[a-f0-9]{64}$/);
  assert.equal(JSON.parse(readFileSync(f.pointer, "utf8")).snapshot, result.snapshot);
  const snapshot = f.snapshotPath(result.snapshot);
  for (const file of f.files) assert.equal(sha256(readFileSync(join(snapshot, "bin", file.path))), file.sha256);
  for (const name of ["ffmpeg", "ffprobe"] as const) assert.deepEqual(readFileSync(join(snapshot, "bin", `${name}.exe`)), readFileSync(f.tools[name]));
  const env = remotionRuntimeEnv(f.engine, { env: f.env, expectedProfileSha256: result.profileSha256 });
  assert.equal(env.NODE_OPTIONS, `${f.env.NODE_OPTIONS} --require="${join(snapshot, "preload.cjs").replace(/\\/g, "/")}"`);
  assert.equal(env.VIDEOCLAW_PORT_REMOTION_BINDING, join(snapshot, "binding.json"));
  assert.equal(f.env.NODE_OPTIONS, "--max-old-space-size=512");
  assert.equal(f.calls.filter((call) => call.args.includes("-version")).length, 2);
  const mediaCall = f.calls.find((call) => call.args.includes("lavfi"));
  assert.ok(mediaCall);
  assert.equal(mediaCall.file, join(snapshot, "bin", "ffmpeg.exe"));
  assert.equal(mediaCall.timeoutMs, 30_000);
  const probe = f.calls.find((call) => call.file === f.node);
  assert.ok(probe);
  assert.equal(probe.args[0], join(snapshot, "probe.cjs"));
  assert.equal(probe.env.NODE_OPTIONS, env.NODE_OPTIONS);
  assert.equal(probe.env.VIDEOCLAW_PORT_REMOTION_BINDING, env.VIDEOCLAW_PORT_REMOTION_BINDING);
  assert.equal(probe.timeoutMs, 60_000);
  assert.ok(f.calls.every((call) => call.cwd === f.engine));
  f.assertClean();
});
scenario("同 profile 安装仍重新探针并复用同一 snapshot", async (f) => {
  const first = await f.install();
  const original = treeBytes(f.snapshotPath(first.snapshot));
  const second = await f.install();
  assert.deepEqual(second, first);
  assert.equal(f.calls.filter((call) => call.file === f.node).length, 2);
  assert.deepEqual(treeBytes(f.snapshotPath(first.snapshot)), original);
  f.assertClean();
});
scenario("env 无 NODE_OPTIONS 时不加前导空格，同值大小写可用", async (f) => {
  await f.install();
  assert.match(remotionRuntimeEnv(f.engine, { env: {} }).NODE_OPTIONS, /^--require="/);
  assert.match(remotionRuntimeEnv(f.engine, { env: { NODE_OPTIONS: "--trace-warnings", node_options: "--trace-warnings" } }).NODE_OPTIONS, /^--trace-warnings --require=/);
});
scenario("env 拒绝 NODE_OPTIONS 大小写冲突及非预期 profile", async (f) => {
  await f.install();
  assert.throws(() => remotionRuntimeEnv(f.engine, { env: { NODE_OPTIONS: "a", node_options: "b" } }), /大小写冲突/);
  assert.throws(() => remotionRuntimeEnv(f.engine, { env: {}, expectedProfileSha256: "0".repeat(64) }), /profile已变更/);
});
scenario("安装拒绝 NODE_OPTIONS 大小写冲突并清理新 snapshot", async (f) => {
  f.env.node_options = "--trace-warnings";
  await assert.rejects(f.install(), /大小写冲突/);
  assert.equal(existsSync(f.pointer), false);
  assert.deepEqual(readdirSync(f.container), [".owner.json"]);
  f.assertClean();
});
scenario("未安装和相对 engine 路径拒绝使用", async (f) => {
  assert.throws(() => remotionRuntimeEnv(f.engine, { env: {} }), /尚未安装/);
  assert.throws(() => remotionRuntimeEnv("relative-engine", { env: {} }), /绝对路径/);
  await assert.rejects(installRemotionRuntime("relative-engine", { runtimeDirectory: f.runtime, tools: f.tools, env: f.env, run: f.run }), /绝对路径/);
});
for (const resource of REQUIRED_REMOTION_FILES) {
  scenario(`源 hash 篡改被拒绝：${resource}`, async (f) => {
    writeFileSync(join(f.runtime, resource), fakePe(`changed ${resource}`));
    await assert.rejects(f.install(), /SHA|sha|哈希|不符|更改/i);
    assert.equal(existsSync(f.pointer), false);
    f.assertClean();
  });
}
for (const reference of REQUIRED_RENDERER_FILES) {
  scenario(`目标 npm 漂移被拒绝：${reference}`, async (f) => {
    writeFileSync(f.npmFile(reference), "changed npm reference");
    await assert.rejects(f.install(), /npm文件不符/);
    assert.equal(existsSync(f.pointer), false);
    assert.equal(f.calls.length, 0);
  });
}
for (const target of ["node", "ffmpeg", "ffprobe"] as const) {
  scenario(`拒绝非 ARM64 ${target} 并清理`, async (f) => {
    writeFileSync(target === "node" ? f.node : f.tools[target], fakePe(target, 0x8664));
    await assert.rejects(f.install(), /ARM64 PE/);
    assert.equal(existsSync(f.pointer), false);
    f.assertClean();
  });
}
scenario("缺失自带 .port-node/node.exe 时不激活", async (f) => {
  rmSync(f.node);
  await assert.rejects(f.install(), /ENOENT/);
  assert.equal(existsSync(f.pointer), false);
  f.assertClean();
});
scenario("相对工具或 runtime 路径拒绝安装", async (f) => {
  await assert.rejects(installRemotionRuntime(f.engine, { runtimeDirectory: "relative-runtime", tools: f.tools, env: f.env, run: f.run }));
  await assert.rejects(installRemotionRuntime(f.engine, { runtimeDirectory: f.runtime, tools: { ...f.tools, ffmpeg: "relative.exe" }, env: f.env, run: f.run }), /绝对路径/);
  assert.equal(existsSync(f.pointer), false);
  f.assertClean();
});
scenario("共享 FFmpeg 缺闭包清单时拒绝且清理 staging", async (f) => {
  await assert.rejects(f.install(async (file, args, options) => args.includes("-version") ? "ffmpeg --enable-shared" : f.run(file, args, options)), /共享工具闭包清单/);
  assert.deepEqual(readdirSync(f.container), [".owner.json"]);
  f.assertClean();
});
scenario("未知 .port-remotion 目录不覆盖用户文件", async (f) => {
  const sentinel = put(join(f.container, "user.txt"), "用户文件");
  await assert.rejects(f.install());
  assert.equal(readFileSync(sentinel, "utf8"), "用户文件");
  assert.equal(existsSync(f.pointer), false);
});
scenario("未知容器条目、未知指针均拒绝且不改原文件", async (f) => {
  await f.install();
  const pointer = readFileSync(f.pointer);
  const unknown = put(join(f.container, "unknown.txt"), "用户文件");
  await assert.rejects(f.install(), /未知条目/);
  assert.deepEqual(readFileSync(f.pointer), pointer);
  rmSync(unknown);
  writeFileSync(f.pointer, JSON.stringify({ schemaVersion: 1, preparedBy: "unknown", snapshot: "a".repeat(64) }));
  const invalid = readFileSync(f.pointer);
  await assert.rejects(f.install(), /未知运行时指针/);
  assert.throws(() => remotionRuntimeEnv(f.engine, { env: {} }), /未知运行时指针/);
  assert.deepEqual(readFileSync(f.pointer), invalid);
});
scenario("目标 npm 目录 junction 被拒绝", async (f) => {
  const target = join(f.engine, "remotion", "node_modules", "@remotion", "renderer");
  const external = join(f.root, "external-renderer");
  mkdirSync(external);
  rmSync(target, { recursive: true });
  symlinkSync(external, target, "junction");
  await assert.rejects(f.install(), /禁止链接/);
  assert.equal(existsSync(f.pointer), false);
});
scenario("安装容器 junction 被拒绝且不触碰目标", async (f) => {
  const external = join(f.root, "external-container");
  const sentinel = put(join(external, "user.txt"), "保留");
  symlinkSync(external, f.container, "junction");
  await assert.rejects(f.install(), /禁止链接/);
  assert.equal(readFileSync(sentinel, "utf8"), "保留");
});
for (const [label, output] of [
  ["能力失败", '{"portRemotionReady":false,"nodeArch":"arm64"}'],
  ["架构失败", '{"portRemotionReady":true,"nodeArch":"x64"}'],
  ["没有 JSON", "probe finished without JSON"],
  ["非法 JSON", "{broken}"],
] as const) {
  scenario(`探针${label}：失败不翻旧 pointer 且清理并排 snapshot`, async (f) => {
    const first = await f.install();
    const old = treeBytes(f.snapshotPath(first.snapshot));
    const pointer = readFileSync(f.pointer);
    writeFileSync(f.browser, fakePe(`updated browser ${label}`));
    await assert.rejects(f.install(async (file, args, options) => file === f.node ? output : f.run(file, args, options)));
    assert.deepEqual(readFileSync(f.pointer), pointer);
    assert.deepEqual(treeBytes(f.snapshotPath(first.snapshot)), old);
    assert.deepEqual(readdirSync(f.container).sort(), [".owner.json", "current.json", first.snapshot].sort());
    f.assertClean();
  });
}
scenario("已有同 profile 的 snapshot 探针抛错也不删除旧 snapshot", async (f) => {
  const first = await f.install();
  const before = treeBytes(f.container);
  await assert.rejects(f.install(async (file, args, options) => {
    if (file === f.node) throw new Error("模拟 node 执行失败");
    return f.run(file, args, options);
  }), /模拟 node 执行失败/);
  assert.deepEqual(treeBytes(f.container), before);
  assert.equal(JSON.parse(readFileSync(f.pointer, "utf8")).snapshot, first.snapshot);
  f.assertClean();
});
scenario("浏览器更新：旧 env 拒绝，新绑定并排修复且旧 snapshot 本体不变", async (f) => {
  const first = await f.install();
  const old = treeBytes(f.snapshotPath(first.snapshot));
  writeFileSync(f.browser, fakePe("browser update"));
  assert.throws(() => remotionRuntimeEnv(f.engine, { env: {} }), /浏览器已变更/);
  const second = await f.install();
  assert.notEqual(second.snapshot, first.snapshot);
  assert.equal(second.profileSha256, first.profileSha256);
  assert.equal(JSON.parse(readFileSync(f.pointer, "utf8")).snapshot, second.snapshot);
  assert.deepEqual(treeBytes(f.snapshotPath(first.snapshot)), old);
  assert.equal(remotionRuntimeEnv(f.engine, { env: {} }).VIDEOCLAW_PORT_REMOTION_BINDING, join(f.snapshotPath(second.snapshot), "binding.json"));
  f.assertClean();
});
for (const reference of REQUIRED_RENDERER_FILES) {
  scenario(`安装后 npm drift 拒绝 env：${reference}`, async (f) => {
    await f.install();
    writeFileSync(f.npmFile(reference), "changed after install");
    assert.throws(() => remotionRuntimeEnv(f.engine, { env: {} }), /npm文件漂移/);
  });
}
for (const path of ["preload.cjs", "probe.cjs", "profile.json", "bin/remotion.exe", "bin/ffmpeg.exe", "bin/ffprobe.exe"]) {
  scenario(`snapshot 文件篡改拒绝 env 和重装：${path}`, async (f) => {
    const first = await f.install();
    const pointer = readFileSync(f.pointer);
    writeFileSync(join(f.snapshotPath(first.snapshot), ...path.split("/")), "tampered");
    assert.throws(() => remotionRuntimeEnv(f.engine, { env: {} }), /安装文件被更改/);
    await assert.rejects(f.install(), /安装文件被更改/);
    assert.deepEqual(readFileSync(f.pointer), pointer);
    f.assertClean();
  });
}
for (const kind of ["file", "directory"] as const) {
  scenario(`snapshot 未知${kind}拒绝 env`, async (f) => {
    const first = await f.install();
    const unknown = join(f.snapshotPath(first.snapshot), "unknown");
    if (kind === "file") put(unknown, "unknown"); else mkdirSync(unknown);
    assert.throws(() => remotionRuntimeEnv(f.engine, { env: {} }), /未知文件|未知目录/);
    await assert.rejects(f.install(), /未知文件|未知目录/);
  });
}
scenario("binding 文件篡改拒绝激活", async (f) => {
  const first = await f.install();
  const path = join(f.snapshotPath(first.snapshot), "binding.json");
  const binding = JSON.parse(readFileSync(path, "utf8"));
  binding.browser.sha256 = "0".repeat(64);
  writeFileSync(path, JSON.stringify(binding));
  assert.throws(() => remotionRuntimeEnv(f.engine, { env: {} }), /安装绑定身份不符/);
  await assert.rejects(f.install(), /安装绑定身份不符/);
});
scenario("探针期间 npm drift：再验证失败且不激活", async (f) => {
  await assert.rejects(f.install(async (file, args, options) => {
    if (file === f.node) writeFileSync(f.npmFile(REQUIRED_RENDERER_FILES[0]), "drift during probe");
    return f.run(file, args, options);
  }), /npm文件漂移/);
  assert.equal(existsSync(f.pointer), false);
  assert.deepEqual(readdirSync(f.container), [".owner.json"]);
  f.assertClean();
});
scenario("探针期间 preload drift：再验证失败且不激活", async (f) => {
  await assert.rejects(f.install(async (file, args, options) => {
    if (file === f.node) put(join(dirname(args[0]), "preload.cjs"), "drift during probe");
    return f.run(file, args, options);
  }), /安装文件被更改/);
  assert.equal(existsSync(f.pointer), false);
  assert.deepEqual(readdirSync(f.container), [".owner.json"]);
  f.assertClean();
});
scenario("探针期间浏览器 drift：再验证失败且不激活", async (f) => {
  await assert.rejects(f.install(async (file, args, options) => {
    if (file === f.node) writeFileSync(f.browser, fakePe("drift during probe"));
    return f.run(file, args, options);
  }), /浏览器已变更/);
  assert.equal(existsSync(f.pointer), false);
  f.assertClean();
});
scenario("版本命令或媒体命令失败：清理 staging 与 probe 临时目录", async (f) => {
  for (const boundary of ["version", "media"] as const) {
    await assert.rejects(f.install(async (file, args, options) => {
      if ((boundary === "version" && args.includes("-version")) || (boundary === "media" && basename(file) === "ffmpeg.exe" && args.includes("lavfi"))) throw new Error(`模拟 ${boundary} 失败`);
      return f.run(file, args, options);
    }), /模拟 .* 失败/);
    assert.equal(existsSync(f.pointer), false);
    assert.deepEqual(readdirSync(f.container), [".owner.json"]);
    f.assertClean();
  }
});

for (const failFirst of [false, true]) {
  scenario("同引擎事务互斥与锁释放：" + (failFirst ? "首实例失败" : "首实例成功"), async (f) => {
    let entered!: () => void; let release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = f.install(async (file, args, options) => {
      if (file === f.node) { entered(); await gate; if (failFirst) throw new Error("first probe failure"); }
      return f.run(file, args, options);
    });
    await waiting;
    try { await assert.rejects(f.install(), /安装锁被占用/); } finally { release(); }
    if (failFirst) await assert.rejects(first, /first probe failure/); else await first;
    assert.equal(existsSync(join(f.container, ".install-lock")), false);
    const final = await f.install();
    assert.equal(JSON.parse(readFileSync(f.pointer, "utf8")).snapshot, final.snapshot);
    assert.ok(existsSync(f.snapshotPath(final.snapshot)));
    f.assertClean();
  });
}
scenario("静态能力绑定 staging 字节，源在探针期间更新不影响本次复制", async (f) => {
  const expected = readFileSync(f.tools.ffmpeg);
  const installed = await f.install(async (file, args, options) => {
    if (args[0] === "-version" && basename(file) === "ffmpeg.exe") {
      assert.notEqual(file, f.tools.ffmpeg);
      writeFileSync(f.tools.ffmpeg, fakePe("changed original while staged probe"));
    }
    return f.run(file, args, options);
  });
  assert.deepEqual(readFileSync(join(f.snapshotPath(installed.snapshot), "bin/ffmpeg.exe")), expected);
});
scenario("staging 工具在能力探针中变化拒绝，保留已激活指针", async (f) => {
  await f.install(); const old = readFileSync(f.pointer);
  await assert.rejects(f.install(async (file, args, options) => {
    if (args[0] === "-version" && basename(file) === "ffprobe.exe") writeFileSync(file, fakePe("staged mutation"));
    return f.run(file, args, options);
  }), /静态能力检查期间工具字节变动/);
  assert.deepEqual(readFileSync(f.pointer), old); f.assertClean();
});
scenario("未知残留锁不被自动删除或覆盖", async (f) => {
  await f.install(); const lock = join(f.container, ".install-lock");
  writeFileSync(lock, "unknown old lock");
  await assert.rejects(f.install(), /安装锁被占用/);
  assert.equal(readFileSync(lock, "utf8"), "unknown old lock");
});
