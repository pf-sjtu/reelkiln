import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import * as B from "../src/main/engine/bootstrap";
import { resolveWindowsRuntime, selectWindowsRuntime } from "../src/shared/runtime-architecture.mjs";

const PIN = "3.11.13";
const PROFILE = "a".repeat(64);
const NEXT_PROFILE = "b".repeat(64);
const windowsTest = process.platform === "win32" ? test : test.skip;
type Arch = "arm64" | "x64";

function writePe(path: string, arch: Arch | "unknown") {
  const bytes = Buffer.alloc(128);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x00004550, 64);
  bytes.writeUInt16LE(arch === "arm64" ? 0xaa64 : arch === "x64" ? 0x8664 : 0x14c, 68);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "vc-runtime-bootstrap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls: { cmd: string; args: string[]; opts?: B.RunOpts }[] = [];
  const installs: { path: string; options: Parameters<NonNullable<B.BootstrapHooks["installWindowsArm64Runtime"]>>[1] }[] = [];
  const state: { peArch?: Arch; identity?: string; profile: string } = { profile: PROFILE };
  const pythonPath = (path: string) => join(path, ".venv", "Scripts", "python.exe");
  const stampPath = (path: string) => join(path, ".videoclaw-runtime.json");
  function makeEngine(path: string, version = "1.0.0") {
    mkdirSync(join(path, "bin"), { recursive: true });
    mkdirSync(join(path, "remotion", "node_modules"), { recursive: true });
    mkdirSync(join(path, "hyperframes", "node_modules", "hyperframes"), { recursive: true });
    writeFileSync(join(path, "hyperframes", "node_modules", "hyperframes", "package.json"), "{}");
    writeFileSync(join(path, "ENGINE_VERSION.json"), JSON.stringify({ version }));
    writeFileSync(join(path, ".python-version"), `${PIN}\n`);
    writeFileSync(join(path, ".videoclaw-build-sha256"), "1".repeat(64));
    return path;
  }
  const run: B.Runner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args[0] === "sync") {
      writePe(pythonPath(opts!.cwd!), state.peArch ?? "x64");
      return "";
    }
    if (args[0] === "-c") {
      assert.equal(cmd, pythonPath(opts!.cwd!));
      assert.equal(win32.isAbsolute(cmd), true);
      assert.match(args[1], /sys\.version_info\[:3\]/);
      assert.match(args[1], /sysconfig\.get_platform\(\)/);
      return state.identity ?? JSON.stringify({ pythonVersion: PIN, platform: B.inspectPythonPeArchitecture(cmd) === "arm64" ? "win-arm64" : "win-amd64" });
    }
    if (args.includes("--json")) return JSON.stringify({ ok: true, checks: {} });
    throw new Error(`夹具禁止真实外部调用：${cmd} ${args.join(" ")}`);
  };
  function makeCore(arch: Arch = "arm64", extraEnv: Partial<B.BootstrapEnv> = {}, extraHooks: Partial<B.BootstrapHooks> = {}) {
    const runtime = selectWindowsRuntime({ hostArch: "arm64", processArch: "x64", override: arch });
    const core = new B.BootstrapCore({
      platform: "win32", userData: join(root, "ud"), workspaceRoot: join(root, "ws"), bootstrapRoots: [], packaged: true,
      bootstrapTool: () => undefined, toolEnv: {}, windowsRuntime: runtime,
      inspectPythonArch: B.inspectPythonPeArchitecture, ...extraEnv,
    }, B.notPortedHooks({
      resolveEngineSource: async () => ({ manifest: { version: "1.0.0", minAppVersion: "0.0.12" }, fetch: async () => { throw new Error("夹具不下载归档"); } }),
      inspectProductionCompatible: () => true, assertInstalledEngineProductionContract: () => {}, validateEngineSessionContext: () => {}, writeWorkspace: () => {},
      assertEngineMoneyCompatibility: async () => {}, ensureEngineCommandShims: () => {},
      installWindowsArm64Remotion: async () => ({ profileSha256: PROFILE }),
      remotionRuntimeEnv: () => ({ NODE_OPTIONS: "--require=controlled-port-preload.cjs", VIDEOCLAW_PORT_REMOTION_BINDING: "controlled-fixture-binding.json" }),
      installWindowsArm64Runtime: async (path, options) => {
        installs.push({ path, options });
        writePe(pythonPath(path), state.peArch ?? "arm64");
        return { profileSha256: state.profile };
      }, ...extraHooks,
    }), run, () => {});
    return core;
  }
  async function install(core: B.BootstrapCore, version = "1.0.0", suffix = "") {
    const path = makeEngine(join(core.enginesRoot(), `engine-${version}${suffix}`), version);
    await core.ensureVenv(path);
    await core.activateEngine(path);
    return path;
  }
  return { root, calls, installs, state, makeCore, makeEngine, install, pythonPath, stampPath };
}

test("只读 PE helper 不把缺文件、损坏头或未知机器码当作通过", (t) => {
  const f = fixture(t);
  const path = join(f.root, "python.exe");
  assert.equal(B.inspectPythonPeArchitecture(path), undefined);
  for (const arch of ["arm64", "x64"] as const) {
    writePe(path, arch);
    const before = readFileSync(path);
    assert.equal(B.inspectPythonPeArchitecture(path), arch);
    assert.deepEqual(readFileSync(path), before);
  }
  writePe(path, "unknown");
  assert.equal(B.inspectPythonPeArchitecture(path), undefined);
  for (const bytes of [Buffer.from("not PE"), Buffer.alloc(64), Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62, 255)])]) {
    writeFileSync(path, bytes);
    assert.equal(B.inspectPythonPeArchitecture(path), undefined);
  }
});

test("Windows mergeEnv 清理所有键的大小写冲突与 undefined；非 Win 语义不变", () => {
  const base = { Path: "old", uv_python: "wrong", UV_PYTHON: "also-wrong", pythonpath: "polluted", OTHER: "kept" };
  const extra = { PATH: "new", UV_PYTHON: "selected", PYTHONPATH: undefined };
  assert.deepEqual(B.mergeEnv(base, extra, "win32"), { OTHER: "kept", PATH: "new", UV_PYTHON: "selected" });
  assert.deepEqual(B.mergeEnv(base, extra, "linux"), { ...base, ...extra });
  assert.deepEqual(B.mergeEnv({}, { UV_PROJECT: "a", uv_project: undefined }, "win32"), {});
});

test("ARM 主机加 x64 进程自动选 ARM，显式 x64 覆盖不调用真实探针", () => {
  const auto = resolveWindowsRuntime({ env: {}, processArch: "x64", machine: "unknown", nativeMachineProbe: () => 0xaa64 });
  assert.equal(auto.runtimeArch, "arm64");
  assert.equal(auto.targetId, "win32-arm64");
  assert.equal(auto.emulated, false);
  const x64 = resolveWindowsRuntime({ env: { VIDEOCLAW_PORT_RUNTIME_ARCH: "x64" }, processArch: "x64", machine: "unknown", nativeMachineProbe: () => 0xaa64 });
  assert.equal(x64.runtimeArch, "x64");
  assert.equal(x64.emulated, true);
});

windowsTest("ARM hook 得到 aarch64 请求与安装 env，stamp、doctor、status 使用同一 runtime", async (t) => {
  const f = fixture(t);
  const core = f.makeCore();
  const path = await f.install(core);
  assert.equal(f.installs.length, 1);
  const { options } = f.installs[0];
  assert.equal(options.uv, "uv.exe");
  assert.equal(options.pythonRequest, `cpython-${PIN}-windows-aarch64`);
  assert.equal(options.env.UV_NO_SYNC, undefined);
  assert.equal(options.env.UV_PROJECT_ENVIRONMENT, join(path, ".venv"));
  assert.equal(f.calls.some((c) => c.args[0] === "sync"), false);
  assert.deepEqual(JSON.parse(readFileSync(f.stampPath(path), "utf8")), { targetId: "win32-arm64", pythonVersion: PIN, profileSha256: PROFILE });
  await core.doctor(path);
  const doctor = f.calls.find((c) => c.args.includes("--json"))!;
  for (const [key, value] of Object.entries(core.runtimeEnv(path))) assert.equal(doctor.opts!.env![key], value, key);
  const merged = B.mergeEnv({ uv_python: "foreign", uv_no_sync: "0", UV_PROJECT: "foreign", Virtual_Env: "foreign", conda_prefix: "foreign", PythonHome: "foreign", PythonPath: "foreign" }, doctor.opts!.env, "win32");
  assert.equal(merged.UV_PYTHON, options.pythonRequest);
  assert.equal(merged.UV_NO_SYNC, "1");
  for (const key of ["UV_PROJECT", "VIRTUAL_ENV", "CONDA_PREFIX", "PYTHONHOME", "PYTHONPATH"]) assert.equal(Object.keys(merged).some((k) => k.toUpperCase() === key), false, key);
  assert.equal(core.status().runtimeArchitecture, "arm64");
  assert.equal(core.status().runtimeTarget, "win32-arm64");
});

windowsTest("x64 保留原冻结同步并强制精确 x86_64 Python，不调用 ARM hook", async (t) => {
  const f = fixture(t);
  const core = f.makeCore("x64", {}, { nativePythonArgs: async () => { throw new Error("Win 不应调用 macOS Python 参数 hook"); } });
  const path = await f.install(core);
  const sync = f.calls.find((c) => c.args[0] === "sync")!;
  assert.deepEqual(sync.args, ["sync", "--frozen", "--project", path, "--python", `cpython-${PIN}-windows-x86_64`]);
  assert.equal(sync.opts!.env!.UV_NO_SYNC, undefined);
  assert.equal(sync.opts!.env!.UV_PYTHON_PREFERENCE, "only-managed");
  assert.equal(f.installs.length, 0);
  assert.equal(B.mergeEnv({ uv_no_sync: "1" }, core.runtimeEnv(path), "win32").uv_no_sync, undefined);
  assert.deepEqual(JSON.parse(readFileSync(f.stampPath(path), "utf8")), { targetId: "win32-x64", pythonVersion: PIN });
});

windowsTest("ARM hook 缺失、失败或非法 profile 时绝不回退 x64，也不 stamp/activate", async (t) => {
  for (const hook of [undefined, async () => { throw new Error("profile install failed"); }, async () => ({ profileSha256: "invalid" })]) {
    const f = fixture(t);
    const core = f.makeCore("arm64", {}, { installWindowsArm64Runtime: hook });
    const path = f.makeEngine(join(core.enginesRoot(), "engine-1"));
    await assert.rejects(core.ensureVenv(path), /hook is required|profile install failed|invalid profile/);
    assert.equal(f.calls.length, 0);
    assert.equal(existsSync(f.stampPath(path)), false);
    assert.equal(core.currentEngine(), null);
    assert.equal(existsSync(core.enginePointerFile()), false);
  }
});

windowsTest("Python pin 必须是 engine 内的精确 x.y.z，profile 必须匹配显式期待", async (t) => {
  const f = fixture(t);
  const core = f.makeCore();
  const path = f.makeEngine(join(core.enginesRoot(), "engine-1"));
  rmSync(join(path, ".python-version"));
  assert.throws(() => core.runtimeEnv(path));
  for (const pin of ["3.11", "cpython-3.11.13", "3.11.13\n3.12.1", "03.11.13", "3.11.13rc1"]) {
    writeFileSync(join(path, ".python-version"), pin);
    await assert.rejects(core.ensureVenv(path), /exact x.y.z/);
  }
  writeFileSync(join(path, ".python-version"), PIN);
  const expected = f.makeCore("arm64", { runtimeProfileSha256: NEXT_PROFILE });
  await assert.rejects(expected.ensureVenv(path), /does not match expected/);
  assert.equal(existsSync(f.stampPath(path)), false);
});

windowsTest("PE 与真实运行身份必须同时正确；失败不留下 stamp 或 pointer", async (t) => {
  for (const failure of ["pe", "platform", "version", "json"] as const) {
    const f = fixture(t);
    const core = f.makeCore();
    const path = f.makeEngine(join(core.enginesRoot(), "engine-1"));
    if (failure === "pe") f.state.peArch = "x64";
    if (failure === "platform") f.state.identity = JSON.stringify({ pythonVersion: PIN, platform: "win-amd64" });
    if (failure === "version") f.state.identity = JSON.stringify({ pythonVersion: "3.11.12", platform: "win-arm64" });
    if (failure === "json") f.state.identity = "not JSON";
    await assert.rejects(core.ensureVenv(path));
    assert.equal(existsSync(f.stampPath(path)), false);
    await assert.rejects(core.activateEngine(path));
    assert.equal(core.currentEngine(), null);
    assert.equal(existsSync(core.enginePointerFile()), false);
  }
});

windowsTest("缺少真实 python.exe 时，即使注入 inspector 声称正确也不能通过", async (t) => {
  const f = fixture(t);
  const core = f.makeCore("arm64", { inspectPythonArch: () => "arm64" }, { installWindowsArm64Runtime: async () => ({ profileSha256: PROFILE }) });
  const path = f.makeEngine(join(core.enginesRoot(), "engine-1"));
  await assert.rejects(core.ensureVenv(path), /PE architecture/);
  assert.equal(existsSync(f.stampPath(path)), false);
});

windowsTest("同版本 ARM/x64 根目录、pointer、previous 和 prune 互不覆盖", async (t) => {
  const f = fixture(t);
  const arm = f.makeCore();
  const x64 = f.makeCore("x64");
  const a1 = await f.install(arm);
  const x1 = await f.install(x64);
  assert.equal(arm.enginesRoot(), join(f.root, "ud", "engines", "win32-arm64"));
  assert.equal(x64.enginesRoot(), join(f.root, "ud", "engines", "win32-x64"));
  assert.notEqual(a1, x1);
  const xPointer = readFileSync(x64.enginePointerFile(), "utf8");
  const a2 = await f.install(arm, "2.0.0");
  assert.equal(arm.previousEngine()!.path, a1);
  assert.equal(x64.previousEngine(), null);
  assert.equal(readFileSync(x64.enginePointerFile(), "utf8"), xPointer);
  const obsolete = f.makeEngine(join(arm.enginesRoot(), "engine-obsolete"));
  assert.deepEqual(arm.pruneOldEngines(a2, a1), ["engine-obsolete"]);
  assert.equal(existsSync(obsolete), false);
  assert.equal(existsSync(x1), true);
  assert.equal(x64.currentEngine()!.path, x1);
  assert.equal(JSON.parse(readFileSync(arm.enginePointerFile(), "utf8")).runtimeTarget, "win32-arm64");
});

windowsTest("旧 x64 仅新 pointer 不存在且 PE 为 x64 时只读接纳；不移动、不补 stamp", (t) => {
  const f = fixture(t);
  const x64 = f.makeCore("x64");
  const arm = f.makeCore();
  const legacy = f.makeEngine(join(f.root, "ud", "engines", "engine-legacy"));
  const pointerFile = join(f.root, "ud", "engine-current.json");
  const pointer = JSON.stringify({ path: legacy, version: "1.0.0" });
  writeFileSync(pointerFile, pointer);
  assert.equal(x64.currentEngine(), null);
  writePe(f.pythonPath(legacy), "arm64");
  assert.equal(x64.currentEngine(), null);
  writePe(f.pythonPath(legacy), "x64");
  assert.equal(x64.currentEngine()!.path, legacy);
  assert.equal(arm.currentEngine(), null);
  assert.equal(readFileSync(pointerFile, "utf8"), pointer);
  assert.equal(existsSync(f.stampPath(legacy)), false);
  assert.equal(existsSync(x64.enginePointerFile()), false);
  mkdirSync(dirname(x64.enginePointerFile()), { recursive: true });
  writeFileSync(x64.enginePointerFile(), "{}");
  assert.equal(x64.currentEngine(), null, "新 pointer 无效也不能回退旧 pointer");
});

windowsTest("current/previous 拒绝丢失或不一致 stamp，activate 重新运行身份验证", async (t) => {
  const f = fixture(t);
  const core = f.makeCore();
  const first = await f.install(core);
  const second = await f.install(core, "2.0.0");
  const stamp = readFileSync(f.stampPath(second), "utf8");
  writeFileSync(f.stampPath(second), JSON.stringify({ targetId: "win32-x64", pythonVersion: PIN, profileSha256: PROFILE }));
  assert.equal(core.currentEngine(), null);
  await assert.rejects(core.activateEngine(second));
  writeFileSync(f.stampPath(second), stamp);
  const pointer = JSON.parse(readFileSync(core.enginePointerFile(), "utf8"));
  pointer.profileSha256 = NEXT_PROFILE;
  writeFileSync(core.enginePointerFile(), JSON.stringify(pointer));
  assert.equal(core.currentEngine(), null);
  pointer.profileSha256 = PROFILE;
  writeFileSync(core.enginePointerFile(), JSON.stringify(pointer));
  rmSync(f.stampPath(first));
  assert.equal(core.previousEngine(), null);
  assert.equal(core.currentEngine()!.path, second);
  f.state.identity = JSON.stringify({ pythonVersion: PIN, platform: "win-amd64" });
  const before = readFileSync(core.enginePointerFile(), "utf8");
  await assert.rejects(core.activateEngine(second), /identity/);
  assert.equal(readFileSync(core.enginePointerFile(), "utf8"), before);
  rmSync(f.stampPath(second));
  assert.equal(core.currentEngine(), null);
});

windowsTest("同版本预期 profile 改变会并排重装；无预期不无故重装", async (t) => {
  const f = fixture(t);
  const firstCore = f.makeCore();
  const old = await f.install(firstCore);
  let installs = 0;
  const core = f.makeCore("arm64", { runtimeProfileSha256: NEXT_PROFILE });
  core.installEngineDir = async (manifest, _fetch, target) => { installs++; return f.makeEngine(target, manifest.version); };
  f.state.profile = NEXT_PROFILE;
  assert.equal(await core.checkForEngineUpdate(), "updated");
  assert.equal(installs, 1);
  assert.notEqual(core.currentEngine()!.path, old);
  assert.equal(core.currentEngine()!.profileSha256, NEXT_PROFILE);
  assert.equal(core.previousEngine()!.path, old);
  assert.equal(existsSync(old), true);
  const noExpectation = f.makeCore();
  noExpectation.installEngineDir = async () => { throw new Error("同版本不该再次安装"); };
  assert.equal(await noExpectation.checkForEngineUpdate(), "current");
});

// 按路径与文件原始字节快照，避免仅检查 pointer 却漏掉被覆盖的 venv 或 stamp。
function engineBytes(path: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else files[win32.relative(path, file)] = readFileSync(file);
    }
  };
  visit(path);
  return files;
}

windowsTest("legacy x64 current 更新到 namespace 后可 revert，旧 pointer/venv 不移动且不补 stamp", async (t) => {
  const f = fixture(t);
  const checks: string[] = [];
  let legacy = "";
  const core = f.makeCore("x64", {}, {
    assertInstalledEngineProductionContract: (path) => { if (path === legacy) checks.push("production"); },
    validateEngineSessionContext: (path) => { if (path === legacy) checks.push("session"); },
    assertEngineMoneyCompatibility: async (path) => { if (path === legacy) checks.push("money"); },
    resolveEngineSource: async () => ({ manifest: { version: "2.0.0", minAppVersion: "0.0.12" }, fetch: async () => "unused" }),
  });
  legacy = f.makeEngine(join(f.root, "ud", "engines", "engine-legacy"));
  writePe(f.pythonPath(legacy), "x64");
  const oldPointerFile = join(f.root, "ud", "engine-current.json");
  const oldPointer = JSON.stringify({ version: "1.0.0", path: legacy });
  writeFileSync(oldPointerFile, oldPointer);
  const python = readFileSync(f.pythonPath(legacy));
  core.installEngineDir = async (manifest, _fetch, target) => f.makeEngine(target, manifest.version);
  assert.equal(await core.checkForEngineUpdate(), "updated");
  const updated = core.currentEngine()!.path;
  assert.equal(core.previousEngine()!.path, legacy);
  assert.equal((core.previousEngine() as B.EngineRef & { legacyX64?: boolean }).legacyX64, true);
  const probesBefore = f.calls.filter((call) => call.args[0] === "-c").length;
  assert.equal((await core.revertEngine()).enginePath, legacy);
  assert.equal(core.previousEngine()!.path, updated);
  assert.equal(f.makeCore("x64").currentEngine()!.path, legacy, "重启后仍接受明确的 legacy pointer");
  assert.equal(f.makeCore().currentEngine(), null);
  assert.equal(f.calls.filter((call) => call.args[0] === "-c").length, probesBefore + 1);
  assert.deepEqual(checks.sort(), ["money", "production", "session"]);
  assert.equal(readFileSync(oldPointerFile, "utf8"), oldPointer);
  assert.deepEqual(readFileSync(f.pythonPath(legacy)), python);
  assert.equal(existsSync(f.stampPath(legacy)), false);
});

windowsTest("连续同版本 profile 更新第二次 doctor 失败不改 current/previous 任一字节", async (t) => {
  const f = fixture(t);
  const initial = f.makeCore();
  const original = await f.install(initial);
  const env = { runtimeProfileSha256: NEXT_PROFILE };
  let accepted = true;
  const targets: string[] = [];
  const core = f.makeCore("arm64", env, {
    resolveEngineSource: async () => {
      (core as unknown as { env: B.BootstrapEnv }).env.runtimeProfileSha256 = env.runtimeProfileSha256;
      return { manifest: { version: "1.0.0", minAppVersion: "0.0.12" }, fetch: async () => "unused" };
    },
    runDoctor: async () => ({ ok: accepted, checks: {} }),
  });
  core.installEngineDir = async (manifest, _fetch, target) => {
    targets.push(target);
    // 模拟原安装器的覆盖行为，测试必须抓住错误选中 previous 的回归。
    rmSync(target, { recursive: true, force: true });
    return f.makeEngine(target, manifest.version);
  };
  f.state.profile = NEXT_PROFILE;
  assert.equal(await core.checkForEngineUpdate(), "updated");
  const current = core.currentEngine()!.path;
  assert.equal(core.previousEngine()!.path, original);
  const before = [engineBytes(original), engineBytes(current)];
  const pointer = readFileSync(core.enginePointerFile());
  env.runtimeProfileSha256 = f.state.profile = "c".repeat(64);
  accepted = false;
  assert.equal(await core.checkForEngineUpdate(), "failed");
  assert.notEqual(targets[1], original);
  assert.notEqual(targets[1], current);
  assert.deepEqual([engineBytes(original), engineBytes(current)], before);
  assert.deepEqual(readFileSync(core.enginePointerFile()), pointer);
});

windowsTest("同 V 的 profile B 失败会抑制 B，但 source 动态改为 C 后允许重试", async (t) => {
  const f = fixture(t);
  const core = f.makeCore();
  await f.install(core);
  let profile = NEXT_PROFILE;
  let attempts = 0;
  let accepted = false;
  const retry = f.makeCore("arm64", {}, {
    resolveEngineSource: async () => {
      (retry as unknown as { env: B.BootstrapEnv }).env.runtimeProfileSha256 = profile;
      return { manifest: { version: "1.0.0", minAppVersion: "0.0.12" }, fetch: async () => "unused" };
    },
    runDoctor: async () => ({ ok: accepted, checks: {} }),
  });
  retry.installEngineDir = async (manifest, _fetch, target) => { attempts++; return f.makeEngine(target, manifest.version); };
  f.state.profile = profile;
  assert.equal(await retry.checkForEngineUpdate(), "failed");
  assert.equal(await retry.checkForEngineUpdate(), "failed");
  assert.equal(attempts, 1);
  profile = f.state.profile = "c".repeat(64);
  accepted = true;
  assert.equal(await retry.checkForEngineUpdate(), "updated");
  assert.equal(attempts, 2);
  assert.equal(retry.currentEngine()!.profileSha256, profile);
});

windowsTest("profile 失败身份保留 source 快照，不受安装 await 或 pending 拒绝时的 env 变动影响", async (t) => {
  for (const phase of ["install", "doctor", "pending"] as const) {
    const f = fixture(t);
    await f.install(f.makeCore());
    const thirdProfile = "c".repeat(64);
    let sourceProfile = NEXT_PROFILE;
    let attempts = 0;
    let fail = true;
    let safe = phase !== "pending";
    const core = f.makeCore("arm64", {}, {
      resolveEngineSource: async () => {
        (core as unknown as { env: B.BootstrapEnv }).env.runtimeProfileSha256 = sourceProfile;
        return { manifest: { version: "1.0.0", minAppVersion: "0.0.12" }, fetch: async () => "unused" };
      },
      installWindowsArm64Runtime: async (path) => {
        const installedProfile = sourceProfile;
        writePe(f.pythonPath(path), "arm64");
        await Promise.resolve();
        if (fail) (core as unknown as { env: B.BootstrapEnv }).env.runtimeProfileSha256 = thirdProfile;
        if (fail && phase === "install") throw new Error("安装 B 失败但 env 已切 C");
        return { profileSha256: installedProfile };
      },
      runDoctor: async () => ({ ok: !(fail && phase === "doctor"), checks: {} }),
      safeToFlip: () => safe,
    });
    core.installEngineDir = async (manifest, _fetch, target) => { attempts++; return f.makeEngine(target, manifest.version); };
    assert.equal(await core.checkForEngineUpdate(), phase === "pending" ? "pending-flip" : "failed");
    if (phase === "pending") {
      assert.equal(core.pendingFlip!.profileSha256, NEXT_PROFILE, "安装验证也应使用 B 快照而非 live C");
      rmSync(f.stampPath(core.pendingFlip!.path));
      safe = true;
      await core.tryFlipPendingEngine();
      assert.equal(core.updateState, "failed");
    }
    assert.equal(await core.checkForEngineUpdate(), "failed", `${phase}: 同 B 应继续抑制`);
    assert.equal(attempts, 1);
    sourceProfile = thirdProfile;
    fail = false;
    assert.equal(await core.checkForEngineUpdate(), "updated", `${phase}: 同 V 的 C 应允许重试`);
    assert.equal(attempts, 2);
    assert.equal(core.currentEngine()!.profileSha256, thirdProfile);
  }
});

windowsTest("legacy 标记不能授权不同旧 ref、外部目录或 ARM，PE 与真实 Python 身份仍受验证", async (t) => {
  const f = fixture(t);
  const core = f.makeCore("x64");
  const legacy = f.makeEngine(join(f.root, "ud", "engines", "engine-legacy"));
  writePe(f.pythonPath(legacy), "x64");
  const oldPointerFile = join(f.root, "ud", "engine-current.json");
  const oldPointer = JSON.stringify({ version: "1.0.0", path: legacy });
  writeFileSync(oldPointerFile, oldPointer);
  const ref = core.currentEngine()!;
  const updated = await f.install(core, "2.0.0");
  const pointer = JSON.parse(readFileSync(core.enginePointerFile(), "utf8"));
  for (const forged of [
    { ...ref, path: updated }, { ...ref, version: "9.0.0" }, { ...ref, runtimeTarget: "win32-arm64" },
    { ...ref, legacyX64: false }, { ...ref, profileSha256: PROFILE }, { ...ref, buildSha256: "0".repeat(64) },
  ]) {
    writeFileSync(core.enginePointerFile(), JSON.stringify({ ...pointer, previous: forged }));
    assert.equal(core.previousEngine(), null);
    writeFileSync(core.enginePointerFile(), JSON.stringify(forged));
    assert.equal(core.currentEngine(), null);
  }
  writeFileSync(core.enginePointerFile(), JSON.stringify(pointer));
  const arm = f.makeCore();
  mkdirSync(dirname(arm.enginePointerFile()), { recursive: true });
  writeFileSync(arm.enginePointerFile(), JSON.stringify(ref));
  assert.equal(arm.currentEngine(), null);
  await assert.rejects(arm.activateEngine(legacy), /outside the selected/);
  const external = f.makeEngine(join(f.root, "external", "engine-legacy"));
  writePe(f.pythonPath(external), "x64");
  writeFileSync(oldPointerFile, JSON.stringify({ version: "1.0.0", path: external }));
  writeFileSync(core.enginePointerFile(), JSON.stringify({ ...ref, path: external }));
  assert.equal(core.currentEngine(), null, "同时伪造原 pointer 与 marker 也不能接纳外部路径");
  writeFileSync(oldPointerFile, oldPointer);
  writeFileSync(core.enginePointerFile(), JSON.stringify(pointer));
  writePe(f.pythonPath(legacy), "arm64");
  assert.equal(core.previousEngine(), null);
  writePe(f.pythonPath(legacy), "x64");
  const before = readFileSync(core.enginePointerFile());
  for (const identity of [{ pythonVersion: "3.11.12", platform: "win-amd64" }, { pythonVersion: PIN, platform: "win-arm64" }]) {
    f.state.identity = JSON.stringify(identity);
    await assert.rejects(core.revertEngine(), /identity/);
    assert.deepEqual(readFileSync(core.enginePointerFile()), before);
    assert.equal(existsSync(f.stampPath(legacy)), false);
  }
});

windowsTest("安装器拒绝覆盖 current、previous 及其他已存在目录，且不开始下载", async (t) => {
  const f = fixture(t);
  const core = f.makeCore();
  const first = await f.install(core);
  const second = await f.install(core, "2.0.0");
  const occupied = f.makeEngine(join(core.enginesRoot(), "engine-occupied"));
  for (const path of [first, second, occupied]) {
    const before = engineBytes(path);
    await assert.rejects(core.installEngineDir({ version: "1.0.0", minAppVersion: "0.0.12" }, async () => { throw new Error("不应下载"); }, path), /refusing to overwrite/);
    assert.deepEqual(engineBytes(path), before);
  }
});

windowsTest("pending flip 最后仍验证捕获 profile、stamp、PE 和身份", async (t) => {
  for (const mutation of ["profile", "pe", "identity", "stamp"] as const) {
    const f = fixture(t);
    const firstCore = f.makeCore();
    const old = await f.install(firstCore);
    let safe = false;
    const core = f.makeCore("arm64", { runtimeProfileSha256: NEXT_PROFILE }, { safeToFlip: () => safe });
    core.installEngineDir = async (manifest, _fetch, target) => f.makeEngine(target, manifest.version);
    f.state.profile = NEXT_PROFILE;
    assert.equal(await core.checkForEngineUpdate(), "pending-flip");
    const candidate = core.pendingFlip!.path;
    if (mutation === "profile") writeFileSync(f.stampPath(candidate), JSON.stringify({ targetId: "win32-arm64", pythonVersion: PIN, profileSha256: PROFILE }));
    if (mutation === "pe") writePe(f.pythonPath(candidate), "x64");
    if (mutation === "identity") f.state.identity = JSON.stringify({ pythonVersion: PIN, platform: "win-amd64" });
    if (mutation === "stamp") rmSync(f.stampPath(candidate));
    safe = true;
    await core.tryFlipPendingEngine();
    assert.equal(core.updateState, "failed");
    assert.equal(core.pendingFlip, null);
    assert.equal(core.currentEngine()!.path, old);
  }
});

windowsTest("update/revert 不跨架构；同目标正常回滚仍重新验证身份", async (t) => {
  const f = fixture(t);
  const arm = f.makeCore();
  const x64 = f.makeCore("x64");
  const a1 = await f.install(arm);
  await f.install(arm, "2.0.0");
  const x1 = await f.install(x64);
  await assert.rejects(arm.activateEngine(x1), /outside the selected/);
  await assert.rejects(arm.installEngineUpdate(x64.currentEngine()!), /selected Windows runtime/);
  const xPointer = readFileSync(x64.enginePointerFile(), "utf8");
  const original = readFileSync(arm.enginePointerFile(), "utf8");
  const pointer = JSON.parse(original);
  pointer.previous = x64.currentEngine();
  writeFileSync(arm.enginePointerFile(), JSON.stringify(pointer));
  assert.equal(arm.previousEngine(), null);
  await assert.rejects(arm.revertEngine(), /No previous/);
  writeFileSync(arm.enginePointerFile(), original);
  const status = await arm.revertEngine();
  assert.equal(status.enginePath, a1);
  assert.equal(arm.updateState, "reverted");
  assert.equal(existsSync(x1), true);
  assert.equal(readFileSync(x64.enginePointerFile(), "utf8"), xPointer);
});
