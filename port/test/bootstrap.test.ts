import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as B from "../src/main/engine/bootstrap";
import { resolveEditorRenderEngine, absCwd } from "../src/main/engine/engine-env";
import { npmInvocation, tarInvocation } from "../src/main/platform";
import { evalOriginal, fnText, lineOf, slice } from "./original-source";

test("pure helpers match the original source (compareEngineVersions, manifest compat, classify, doctorFailures, scrub regex)", () => {
  const code = [fnText(/^function compareEngineVersions\(/), slice(lineOf(/^const STORAGE_FAILURE =/), lineOf(/^const STORAGE_FAILURE =/) + 1), fnText(/^function classifyBootstrapFailure\(/), 'const MIN_PLAN_FREE_ENGINE_APP_VERSION = "0.0.11";', fnText(/^function engineManifestCompatibility\(/), fnText(/^function doctorFailures\(/)].join("\n");
  const o = evalOriginal<any>(code, "{ compareEngineVersions, classifyBootstrapFailure, engineManifestCompatibility, doctorFailures }");
  const vs = ["0.0.40", "0.0.9", "v1.2", "1.2.0", "1.2.0-rc1", "1.2.0-rc2", "x", "0.0.11"];
  for (const a of vs) for (const b of vs) assert.equal(Math.sign(B.compareEngineVersions(a, b)), Math.sign(o.compareEngineVersions(a, b)), `${a} ${b}`);
  const ms = [null, [], {}, { version: "1" }, { version: "1", minAppVersion: "bad" }, { version: "1", minAppVersion: "0.0.5" }, { version: "1", minAppVersion: "0.0.99" }, { version: "1", minAppVersion: "0.0.12" }];
  for (const m of ms) assert.deepEqual(B.engineManifestCompatibility(m, "0.0.40"), o.engineManifestCompatibility(m, "0.0.40"));
  const errs = [{ code: "ENOSPC" }, new Error("No space left on device"), { message: "x", cause: { stderr: "disk full" } }, new Error("nope")];
  for (const e of errs) assert.equal(B.classifyBootstrapFailure(e), o.classifyBootstrapFailure(e));
  const rep = { checks: { a: { ok: true }, b: { ok: false, detail: "d" }, c: { ok: false, detail: "d", fix: "f" } } };
  assert.equal(B.doctorFailures(rep), o.doctorFailures(rep));
});

test("argv / env builders match the original call sites", () => {
  assert.deepEqual(B.doctorArgv("/e", "darwin"), ["run", "--project", "/e", "python", "/e/tools/doctor.py", "--json"]);
  assert.deepEqual(B.doctorArgv("C:\\e", "win32"), ["run", "--project", "C:\\e", "python", "C:\\e\\tools\\doctor.py", "--json"]);
  assert.deepEqual(B.syncArgv("/e"), ["sync", "--frozen", "--project", "/e"]);
  assert.deepEqual(B.engineDoctorEnv({ enginePath: "/e", workspace: "/w", enginePathEnv: "P", gatewayUrl: "https://g", platform: "darwin" }), {
    VIDEOCLAW_GATEWAY_URL: "https://g", VIDEOCLAW_API_KEY: "vcs_doctor_no_authority", VIDEOCLAW_ENGINE: "/e", VIDEOCLAW_WORKSPACE: "/w", VIDEOCLAW_JOBS_DIR: "/w/jobs", UV_PYTHON_PREFERENCE: "only-managed", PATH: "P",
  });
  assert.deepEqual(B.parseDoctorOutput('warning: x\n{"ok":true,"checks":{}}'), { ok: true, checks: {} });
  assert.deepEqual(B.mergeEnv({ Path: "a", X: "1" }, { PATH: "b" }, "win32"), { X: "1", PATH: "b" });
  assert.deepEqual(B.mergeEnv({ Path: "a" }, { PATH: "b" }, "linux"), { Path: "a", PATH: "b" });
});

test("platform npm/tar invocations", () => {
  assert.deepEqual(npmInvocation("npm", ["ci"], { platform: "darwin" }), { file: "npm", args: ["ci"] });
  const ex = (p: string) => p.startsWith("C:\\b\\node\\");
  assert.deepEqual(npmInvocation("npx", ["remotion"], { platform: "win32", nodeDirs: ["C:\\b\\node"], exists: ex }), { file: "C:\\b\\node\\node.exe", args: ["C:\\b\\node\\node_modules\\npm\\bin\\npx-cli.js", "remotion"] });
  assert.deepEqual(npmInvocation("npm", ["ci"], { platform: "win32", nodeDirs: [], exists: () => false }), { file: "npm.cmd", args: ["ci"], shell: true });
  assert.deepEqual(tarInvocation(["-xf"], { platform: "win32", env: { SystemRoot: "C:\\WINDOWS" } }), { file: "C:\\WINDOWS\\System32\\tar.exe", args: ["-xf"] });
  assert.deepEqual(tarInvocation(["-xf"], { platform: "linux" }), { file: "tar", args: ["-xf"] });
});

test("scrubEngineGatewaySecrets output identical to original", () => {
  const d = mkdtempSync(join(tmpdir(), "vc-env-"));
  writeFileSync(join(d, ".env"), "A=1\nexport VIDEOCLAW_API_KEY=x\nVIDEOCLAW_GW_URL=y\n\nB=2\n");
  B.scrubEngineGatewaySecrets(d, "linux");
  assert.equal(readFileSync(join(d, ".env"), "utf8"), "A=1\n\nB=2\n# Videoclaw injects a private session gateway credential at runtime.\n");
});

const WINDOWS_X64_FIXTURE = { hostArch: "x64", processArch: "x64", runtimeArch: "x64", targetId: "win32-x64", emulated: false } as const;

function makeEngineTarball(root: string) {
  const src = join(root, "src", "engine");
  mkdirSync(join(src, "tools"), { recursive: true });
  writeFileSync(join(src, "ENGINE_VERSION.json"), JSON.stringify({ version: "9.9.9" }));
  if (process.platform === "win32") writeFileSync(join(src, ".python-version"), "3.11.13\n");
  mkdirSync(join(src, "hyperframes"), { recursive: true });
  writeFileSync(join(src, "hyperframes", "package-lock.json"), "{}");
  const tgz = join(root, "engine-9.9.9.tar.gz");
  const tar = tarInvocation(["-czf", tgz, "-C", join(root, "src"), "engine"], { platform: process.platform });
  execFileSync(tar.file, tar.args);
  const sha = createHash("sha256").update(readFileSync(tgz)).digest("hex");
  return { tgz, sha };
}

test("BootstrapCore.runAll: full step machine with a recording runner (real tar, fake uv/npm)", async () => {
  // The step machine runs with the HOST platform family so FS paths and platform paths agree
  // (on the Windows CI runner this exercises the win32 branches: uv.exe copy, npm.cmd, Path key).
  const P = process.platform === "win32" ? "win32" : "linux";
  const root = mkdtempSync(join(tmpdir(), "vc-boot-"));
  const { tgz, sha } = makeEngineTarball(root);
  const bootDir = join(root, "bootstrap");
  mkdirSync(bootDir);
  writeFileSync(join(bootDir, "uv"), "#!/bin/sh\n");
  const calls: any[] = [];
  const real = B.createRunner();
  const run: B.Runner = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts?.cwd, env: opts?.env });
    if (cmd === "tar" || /[\\/]tar\.exe$/i.test(cmd)) return real(cmd, args, opts); // win32: tarInvocation → %SystemRoot%\System32\tar.exe
    if (P === "win32" && args[0] === "sync") {
      const scripts = join(opts!.cwd!, ".venv", "Scripts");
      mkdirSync(scripts, { recursive: true });
      const pe = Buffer.alloc(128);
      pe.writeUInt16LE(0x5a4d, 0); pe.writeUInt32LE(64, 0x3c);
      pe.writeUInt32LE(0x00004550, 64); pe.writeUInt16LE(0x8664, 68);
      writeFileSync(join(scripts, "python.exe"), pe);
    }
    if (P === "win32" && args[0] === "-c") return JSON.stringify({ pythonVersion: "3.11.13", platform: "win-amd64" });
    if (args.includes("--json")) return 'noise {"ok":true,"checks":{"ffmpeg":{"ok":true}}}';
    return "";
  };
  const progress: any[] = [];
  const shims: string[] = [];
  const core = new B.BootstrapCore(
    { platform: P, userData: join(root, "ud"), workspaceRoot: join(root, "ws"), bootstrapRoots: [bootDir], packaged: true, inheritedPath: "/usr/bin", bootstrapTool: (n) => (n === "uv" ? join(bootDir, "uv") : undefined),
      ...(P === "win32" ? { windowsRuntime: WINDOWS_X64_FIXTURE, inspectPythonArch: B.inspectPythonPeArchitecture } : {}) },
    B.notPortedHooks({
      resolveEngineSource: async () => ({ manifest: { version: "9.9.9", minAppVersion: "0.0.12", sha256: sha }, fetch: async () => tgz }),
      validateEngineSessionContext: () => {},
      assertInstalledEngineProductionContract: () => {},
      inspectProductionCompatible: () => true,
      writeWorkspace: () => {},
      assertEngineMoneyCompatibility: async () => {},
      ensureEngineCommandShims: (e) => { shims.push(e); },
    }),
    run,
    (p) => progress.push(p),
  );
  const status = await core.runAll();
  const eng = join(root, "ud", "engines", ...(P === "win32" ? ["win32-x64"] : []), "engine-9.9.9");
  assert.deepEqual(progress.filter((p) => p.status !== "running").map((p) => `${p.step}:${p.status}`), ["layout:ok", "engine:ok", "venv:ok", "remotion:ok", "hyperframes:ok", "workspace:ok", "env:ok", "doctor:ok"]);
  assert.equal(status.ready, true);
  assert.equal(status.engineVersion, "9.9.9");
  assert.ok(existsSync(join(eng, "bin", P === "win32" ? "uv.exe" : "uv")));
  assert.equal(readFileSync(join(eng, ".videoclaw-build-sha256"), "utf8"), `${sha}\n`);
  const uvSync = calls.find((c) => c.args[0] === "sync");
  assert.deepEqual(uvSync, { cmd: join(bootDir, "uv"), args: ["sync", "--frozen", "--project", eng, ...(P === "win32" ? ["--python", "cpython-3.11.13-windows-x86_64"] : [])], cwd: eng,
    env: P === "win32" ? { ...core.runtimeEnv(eng), UV_NO_SYNC: undefined } : { UV_PYTHON_PREFERENCE: "only-managed" } });
  const npmCi = calls.filter((c) => c.cmd === (P === "win32" ? "npm.cmd" : "npm") && c.args[0] === "ci");
  assert.deepEqual(npmCi.map((c) => c.cwd), [join(eng, "remotion"), join(eng, "hyperframes")]);
  if (P === "win32") assert.ok(String(npmCi[0].env.PATH ?? npmCi[0].env.Path).startsWith(`${join(eng, "bin")};`));
  else assert.equal(npmCi[0].env.PATH, `${join(eng, "bin")}:/usr/bin`);
  const doc = calls.find((c) => c.args.includes("--json"));
  assert.deepEqual(doc.args, ["run", "--project", eng, "python", join(eng, "tools", "doctor.py"), "--json"]);
  assert.equal(JSON.parse(readFileSync(P === "win32" ? join(root, "ud", "engines", "win32-x64", "engine-current.json") : join(root, "ud", "engine-current.json"), "utf8")).path, eng);
  assert.deepEqual(shims, [eng, eng]);
});

test("BootstrapCore: sha mismatch fails the engine step with the original message; unported hooks never pass silently", async () => {
  const root = mkdtempSync(join(tmpdir(), "vc-boot2-"));
  const { tgz } = makeEngineTarball(root);
  const progress: any[] = [];
  const core = new B.BootstrapCore(
    { platform: "linux", userData: join(root, "ud"), workspaceRoot: join(root, "ws"), bootstrapRoots: [], packaged: true, bootstrapTool: () => undefined },
    B.notPortedHooks({ resolveEngineSource: async () => ({ manifest: { version: "1", minAppVersion: "0.0.12", sha256: "0".repeat(64) }, fetch: async () => tgz }) }),
    async () => "", (p) => progress.push(p));
  await assert.rejects(core.runAll(), /engine sha mismatch: got /);
  assert.equal(progress.at(-1).step, "engine");
  assert.equal(progress.at(-1).status, "fail");
  assert.throws(() => B.notPortedHooks().writeWorkspace("/x"), /NOT PORTED: writeWorkspace/);
});

test("resolveEditorRenderEngine mirrors the original branches", () => {
  const base = { env: { A: "1" } as NodeJS.ProcessEnv, engineSessionEnv: () => ({ VIDEOCLAW_ENGINE: "/eng" }), workspaceRoot: () => "/ws", platform: "linux" as const, home: "/h" };
  assert.equal(resolveEditorRenderEngine({ ...base, isPackaged: true, currentEngine: () => null }), null);
  const r = resolveEditorRenderEngine({ ...base, isPackaged: true, currentEngine: () => ({ path: "/eng" }), gatewayKey: () => "k", exists: (p) => p === "/eng/bin/uv" })!;
  assert.deepEqual(r, { root: "/eng", executable: "/eng/bin/uv", env: { A: "1", VIDEOCLAW_ENGINE: "/eng", VIDEOCLAW_API_KEY: "k", UV_PYTHON_PREFERENCE: "only-managed" } });
  const dev = resolveEditorRenderEngine({ ...base, env: { VIDEOCLAW_HYPERFRAMES_ENGINE: " ~/x " }, isPackaged: false, currentEngine: () => null, exists: () => true })!;
  assert.equal(dev.root, "/h/x");
  assert.equal(dev.env.VIDEOCLAW_WORKSPACE, "/ws");
  assert.equal(resolveEditorRenderEngine({ ...base, env: { VIDEOCLAW_HYPERFRAMES_ENGINE: "/x" }, isPackaged: true, currentEngine: () => null }), null, "dev override ignored when packaged");
  const w = resolveEditorRenderEngine({ ...base, platform: "win32", isPackaged: true, currentEngine: () => ({ path: "C:\\eng" }), exists: (p) => p === "C:\\eng\\bin\\uv.exe" })!;
  assert.equal(w.executable, "C:\\eng\\bin\\uv.exe");
  assert.equal(absCwd("~\\a", "win32", "C:\\h"), "C:\\h\\a");
});

import { claudeCodeExecutable, resolveCodexExecutable } from "../src/main/engine/engine-env";
test("claude / codex executable resolution (original order; win32 suffix)", () => {
  assert.equal(claudeCodeExecutable({ isPackaged: false, appPath: "/x" }), "claude");
  assert.equal(claudeCodeExecutable({ isPackaged: true, appPath: "/A/Resources/app.asar", platform: "darwin", arch: "arm64" }), "/A/Resources/app.asar.unpacked/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude");
  assert.equal(claudeCodeExecutable({ isPackaged: true, appPath: "C:\\V\\resources\\app.asar", platform: "win32", arch: "x64" }), "C:\\V\\resources\\app.asar.unpacked\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe");
  assert.equal(resolveCodexExecutable({ env: { VIDEOCLAW_CODEX_BIN: " C:\\c\\codex.exe " }, exists: (p) => p === "C:\\c\\codex.exe", platform: "win32" }), "C:\\c\\codex.exe");
  assert.equal(resolveCodexExecutable({ env: {}, resourcesPath: "C:\\r", exists: () => true, platform: "win32" }), "C:\\r\\bootstrap\\codex\\bin\\codex.exe");
  assert.equal(resolveCodexExecutable({ env: {}, resourcesPath: "/r", exists: () => false, platform: "darwin" }), "codex");
  assert.throws(() => resolveCodexExecutable({ env: {}, requireBundled: true, exists: () => false }), /The packaged Codex runtime is unavailable/);
});

import { writeWorkspacePartial } from "../src/main/engine/workspace";
test("writeWorkspacePartial: dirs, taste packs, CLAUDE.md (verbatim contract) then validateEngineSessionContext refuses an incomplete engine (L9650-9689 order)", () => {
  const root = mkdtempSync(join(tmpdir(), "vc-wsp-"));
  const eng = join(root, "e");
  mkdirSync(join(eng, ".claude"), { recursive: true });
  mkdirSync(join(eng, "taste", "packs", "_starter"), { recursive: true });
  writeFileSync(join(eng, "taste", "packs", "_starter", "README.md"), "x");
  writeFileSync(join(eng, ".claude", "settings.json"), '{"a":1}\r\n');
  const ws = join(root, "w");
  assert.throws(() => writeWorkspacePartial(eng, ws), /installed engine cannot start a session/);
  for (const d of ["jobs", "assets", "incoming", "taste/packs", ".claude"]) assert.ok(existsSync(join(ws, d)), d);
  assert.equal(readFileSync(join(ws, "taste", "packs", "_starter", "README.md"), "utf8"), "x");
  const md = readFileSync(join(ws, "CLAUDE.md"), "utf8");
  assert.match(md, /videoclaw-execution-contract:3/);
  assert.ok(!existsSync(join(ws, ".claude", "settings.json")), "settings copied only after validation");
  // migration: an old CLAUDE.md without the contract marker gains it, user text preserved
  writeFileSync(join(ws, "CLAUDE.md"), "# my notes\n");
  assert.throws(() => writeWorkspacePartial(eng, ws));
  const migrated = readFileSync(join(ws, "CLAUDE.md"), "utf8");
  assert.match(migrated, /# my notes/);
  assert.match(migrated, /videoclaw-execution-contract:3/);
});

test("真实解包链路：本机工具用硬链接，失效配置仍复制 bootstrap 工具", async () => {
  const root = mkdtempSync(join(tmpdir(), "vc-reuse-"));
  try {
    const { tgz, sha } = makeEngineTarball(root);
    const local = join(root, process.platform === "win32" ? "uv.exe" : "uv");
    writeFileSync(local, "local uv fixture");
    for (const valid of [true, false]) {
      const core = new B.BootstrapCore(
        { platform: process.platform, userData: join(root, "ud"), workspaceRoot: join(root, "ws"), bootstrapRoots: [], packaged: false,
          toolEnv: { VIDEOCLAW_PORT_UV: valid ? local : join(root, "missing-uv") },
          ...(process.platform === "win32" ? { windowsRuntime: WINDOWS_X64_FIXTURE, inspectPythonArch: B.inspectPythonPeArchitecture } : {}),
          bootstrapTool: (n) => n === "uv" ? local : undefined },
        B.notPortedHooks({ assertInstalledEngineProductionContract: () => {} }), B.createRunner(), () => {},
      );
      const target = join(root, valid ? "reused" : "copied");
      await core.installEngineDir({ version: "9.9.9", minAppVersion: "0.0.12", sha256: sha }, async () => tgz, target);
      const installed = join(target, "bin", process.platform === "win32" ? "uv.exe" : "uv");
      assert.ok(existsSync(installed));
      assert.equal(readFileSync(installed, "utf8"), "local uv fixture");
      assert.equal(readFileSync(local, "utf8"), "local uv fixture");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
