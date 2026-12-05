// Port of the Bootstrap setup pipeline (main/index.js):
//   tool/run/classifyBootstrapFailure/sha256$3   L9427-9463
//   engineManifestCompatibility                   L9465-9495   compareEngineVersions L9243-9261
//   runDoctor / engineDoctorGatewayEnv / engineDoctorEnv  L9689-9727
//   class Bootstrap: status L9802, runAll L9863-9988, installEngineDir L9990-10035,
//   ensureVenv L10036-10046, ensureRemotion L10047-10066, ensureHyperframes L10067-10081,
//   writeEnvFile L10082-10085, doctor L10086-10089, activateEngine L10219-10237
//   doctorFailures L10446-10451, scrubEngineGatewaySecrets L9333-9353
// Real logic is ported line-for-line. Pieces that depend on modules NOT yet ported (Studio
// bundles, feature flags, session-context hashing, production-contract inspection, money
// compatibility, workspace writer, engine source/gateway download) are injected via
// `BootstrapHooks` and listed as stubs in docs/10.
// OS-specific behaviour goes through the platform layer: PATH delimiter/keys, exe suffixes,
// npm/npx (.cmd + CVE-2024-27980), tar (System32 bsdtar), chmod no-op on win32.
import { writeWindowsExecShim } from "./win-exec-shim";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { EngineMoneyCompatibilityError } from "./money-compat.generated";
import { composeEnginePath, exeName, nativePythonArgs, isWin, npmInvocation, pathEnvKey, pathMod, tarInvocation, type Invocation, type Plat } from "../platform";

import { bindLocalTool, bindLocalTools, localNodeDirs, localToolPath, toolFileExists } from "../platform/local-tools";
import { resolveWindowsRuntime, type WindowsRuntimeSelection } from "../../shared/runtime-architecture.mjs";
import { copyBootstrapToolSnapshot } from "./bootstrap-tool-snapshot";
import { copyBootstrapNodeSnapshot } from "./bootstrap-node-snapshot";

export const UV_PYTHON_POLICY_ENV = { UV_PYTHON_PREFERENCE: "only-managed" } as const; // L7145
import { compareEngineVersions, engineManifestCompatibility } from "../../shared/engine-manifest.mjs";
import type { EngineManifest } from "../../shared/engine-manifest.mjs";
export { compareEngineVersions, engineManifestCompatibility, MIN_PLAN_FREE_ENGINE_APP_VERSION } from "../../shared/engine-manifest.mjs";
export type { EngineManifest } from "../../shared/engine-manifest.mjs";
export const STORAGE_FAILURE = /\bENOSPC\b|no space left on device|not enough space|insufficient (disk )?space|disk (is )?full|out of disk space/i; // L9439

export function classifyBootstrapFailure(e: unknown): "storage" | undefined { // L9441
  let cursor: any = e;
  for (let depth = 0; cursor && depth < 5; depth++) {
    if (cursor.code === "ENOSPC") return "storage";
    const text = [cursor.message, cursor.stderr, cursor.stdout].filter((v) => typeof v === "string").join("\n");
    if (text && STORAGE_FAILURE.test(text)) return "storage";
    cursor = cursor.cause;
  }
  return undefined;
}

export function doctorFailures(report: { checks: Record<string, { ok: boolean; detail?: string; fix?: string }> }): string { // L10446
  return Object.entries(report.checks).filter(([, c]) => !c.ok).map(([n, c]) => `${n}: ${c.fix ?? c.detail}`).join(" · ");
}

export function readHashFile(path: string): string | undefined { // L9419
  try {
    const value = readFileSync(path, "utf-8").trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(value) ? value : undefined;
  } catch { return undefined; }
}

export function sha256File(file: string): Promise<string> { // sha256$3 L9454
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });
}

/** Windows 的覆盖按所有键大小写去重，undefined 表示真正删除；其他平台保留原语义。 */
export function mergeEnv(base: NodeJS.ProcessEnv, extra: Record<string, string | undefined> = {}, p: Plat = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  if (!isWin(p)) return Object.assign(out, extra);
  for (const [key, value] of Object.entries(extra)) {
    for (const inherited of Object.keys(out)) if (inherited.toUpperCase() === key.toUpperCase()) delete out[inherited];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** 只读 PE 头；缺失文件、损坏格式和未知机器码均不能作为架构证明。 */
export function inspectPythonPeArchitecture(pythonPath: string): "arm64" | "x64" | undefined {
  try {
    const bytes = readFileSync(pythonPath);
    if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return undefined;
    const offset = bytes.readUInt32LE(0x3c);
    if (offset < 64 || offset > bytes.length - 6 || bytes.readUInt32LE(offset) !== 0x00004550) return undefined;
    const machine = bytes.readUInt16LE(offset + 4);
    return machine === 0xaa64 ? "arm64" : machine === 0x8664 ? "x64" : undefined;
  } catch { return undefined; }
}

interface WindowsRuntimeStamp { targetId: WindowsRuntimeSelection["targetId"]; pythonVersion: string; profileSha256?: string }
const PYTHON_IDENTITY_SCRIPT = 'import json,sys,sysconfig; print(json.dumps({"pythonVersion":".".join(map(str,sys.version_info[:3])),"platform":sysconfig.get_platform()}))';
const validSha256 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);

export interface RunOpts { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number; shell?: boolean }
export type Runner = (cmd: string, args: string[], opts?: RunOpts) => Promise<string>;

/** Port of run() L9430-9438 (15 min default timeout, 32 MiB maxBuffer). */
export function createRunner(o: { platform?: Plat; baseEnv?: NodeJS.ProcessEnv; execFileImpl?: typeof execFile } = {}): Runner {
  const p = o.platform ?? process.platform;
  const execFileP = promisify(o.execFileImpl ?? execFile) as any;
  return async (cmd, args, opts = {}) => {
    const { stdout } = await execFileP(cmd, args, {
      cwd: opts.cwd,
      env: mergeEnv(o.baseEnv ?? process.env, opts.env, p),
      timeout: opts.timeoutMs ?? 15 * 6e4,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true, // PORT
      ...(opts.shell ? { shell: true } : {}),
    });
    return stdout;
  };
}
const runInv = (run: Runner, inv: Invocation, opts: RunOpts = {}) => run(inv.file, inv.args, { ...opts, ...(inv.shell ? { shell: true } : {}) });

export function doctorArgv(enginePath: string, p: Plat = process.platform): string[] { // L9692
  return ["run", "--project", enginePath, "python", pathMod(p).join(enginePath, "tools", "doctor.py"), "--json"];
}
export function syncArgv(enginePath: string, python: string[] = []): string[] { // L10043
  return ["sync", "--frozen", "--project", enginePath, ...python];
}
export function parseDoctorOutput(out: string): any { // L9701-9702
  const jsonStart = out.indexOf("{");
  return JSON.parse(out.slice(jsonStart));
}
export function engineDoctorGatewayEnv(gatewayUrl?: string): Record<string, string> { // L9704
  return gatewayUrl ? { VIDEOCLAW_GATEWAY_URL: gatewayUrl, VIDEOCLAW_API_KEY: "vcs_doctor_no_authority" } : {};
}
export function engineDoctorEnv(o: { enginePath: string; workspace: string; enginePathEnv: string; gatewayUrl?: string; platform?: Plat }): Record<string, string> { // L9715
  return {
    ...engineDoctorGatewayEnv(o.gatewayUrl),
    VIDEOCLAW_ENGINE: o.enginePath,
    VIDEOCLAW_WORKSPACE: o.workspace,
    VIDEOCLAW_JOBS_DIR: pathMod(o.platform).join(o.workspace, "jobs"),
    ...UV_PYTHON_POLICY_ENV,
    PATH: o.enginePathEnv,
  };
}

/** scrubEngineGatewaySecrets L9333-9353, verbatim. */
export function scrubEngineGatewaySecrets(enginePath: string, p: Plat = process.platform): void {
  const envPath = pathMod(p).join(enginePath, ".env");
  let existing = "";
  try { existing = readFileSync(envPath, "utf8"); } catch {}
  const kept = existing
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:export\s+)?VIDEOCLAW_(?:API_KEY|GATEWAY_URL|GW_URL)\s*=/.test(line) && line !== "# Videoclaw injects a private session gateway credential at runtime.")
    .filter((line, index, lines) => line.length > 0 || index < lines.length - 1);
  const content = [...kept, "# Videoclaw injects a private session gateway credential at runtime.", ""].join("\n");
  const tmp = `${envPath}.tmp-${randomUUID()}`;
  writeFileSync(tmp, content, { mode: 384 });
  renameSync(tmp, envPath);
}

export type StepId = "layout" | "engine" | "venv" | "remotion" | "hyperframes" | "workspace" | "env" | "doctor";
export interface BootstrapProgress { step: StepId; status: "running" | "ok" | "skip" | "fail"; detail?: string; reason?: string; phase?: string; fraction?: number }
export interface EngineRef { version: string; path: string; buildSha256?: string; runtimeTarget?: WindowsRuntimeSelection["targetId"]; profileSha256?: string; legacyX64?: true }

/** Unported collaborators. Defaults throw `NOT PORTED` so a stub can never pass silently. */
export interface BootstrapHooks {
  /** PORT-NEW: optional acceptance override for the doctor verdict (default: report.ok, as in the original L9975). */
  doctorAccepts?: (report: any) => boolean;
  /** revertEngine (L10243): a running video blocks an engine flip (original hooks.safeToFlip). */
  safeToFlip?: () => boolean;
  /** §11.6 onEngineUpdated (L61160): a background engine update (tryFlipPendingEngine L10417) flipped the pointer. */
  onEngineUpdated?: (version: string) => void;
  resolveEngineSource(): Promise<{ manifest: EngineManifest; fetch: (onBytes?: (r: number, t?: number) => void) => Promise<string> }>; // L9496
  validateEngineSessionContext(enginePath: string): void; // L4188
  assertInstalledEngineProductionContract(enginePath: string): void; // L6982
  inspectProductionCompatible(enginePath: string): boolean; // L6952
  writeWorkspace(enginePath: string, ws?: string): void; // L9650
  assertEngineMoneyCompatibility(enginePath: string): Promise<void>;
  revalidateStudioBundle(): Promise<void>;
  nativePythonArgs(uv: string, o: { cwd: string; project: string }): Promise<string[]>; // L7171 (darwin-arm64 only → [] elsewhere)
  runDoctor?(enginePath: string, ws: string): Promise<any>;
  installWindowsArm64Runtime?: (enginePath: string, options: { uv: string; pythonRequest: string; env: Record<string, string | undefined> }) => Promise<{ profileSha256: string }>;
  installWindowsArm64Remotion?: (enginePath: string, options: { env: Record<string, string | undefined>; tools: { ffmpeg: string; ffprobe: string } }) => Promise<{ profileSha256: string }>;
  remotionRuntimeEnv?: (enginePath: string) => Record<string, string | undefined>;
  ensureEngineCommandShims(enginePath: string): void; // L7283 (ported: command-shims.ts)
}

export interface BootstrapEnv {
  platform: Plat;
  userData: string;
  workspaceRoot: string;
  bootstrapRoots: string[];
  packaged: boolean;
  inheritedPath?: string;
  gatewayUrl?: string;
  exists?: (p: string) => boolean;
  bootstrapTool: (name: "ffmpeg" | "ffprobe" | "uv") => string | undefined;
  /** 仅本机工具路径配置；默认继承进程环境，可注入以隔离测试。 */
  toolEnv?: NodeJS.ProcessEnv;
  windowsRuntime?: WindowsRuntimeSelection;
  inspectPythonArch?: (pythonPath: string) => "arm64" | "x64" | undefined;
  runtimeProfileSha256?: string;
}

export class BootstrapCore {
  lastDoctor: any;
  running = false;
  private exists: (p: string) => boolean;
  private pm: ReturnType<typeof pathMod>;
  private windowsRuntime?: WindowsRuntimeSelection;
  constructor(private env: BootstrapEnv, private hooks: BootstrapHooks, private run: Runner, private emitProgress: (p: BootstrapProgress) => void, private appendSetupLog: (line: string) => void = () => {}, private beacon?: (kind: string, detail: string) => void) {
    this.exists = env.exists ?? existsSync;
    this.pm = pathMod(env.platform);
    if (isWin(env.platform)) {
      this.windowsRuntime = env.windowsRuntime ?? resolveWindowsRuntime({ env: env.toolEnv ?? process.env });
      if (!["arm64", "x64"].includes(this.windowsRuntime.runtimeArch) || this.windowsRuntime.targetId !== `win32-${this.windowsRuntime.runtimeArch}`) throw new Error("invalid Windows runtime selection");
      if (env.runtimeProfileSha256 !== undefined && !validSha256(env.runtimeProfileSha256)) throw new Error("invalid expected runtime profile sha256");
    }
  }
  enginesRoot() {
    const root = this.pm.join(this.env.userData, "engines");
    return this.windowsRuntime ? this.pm.join(root, this.windowsRuntime.targetId) : root;
  } // L9181
  enginePointerFile() { return this.pm.join(this.windowsRuntime ? this.enginesRoot() : this.env.userData, "engine-current.json"); } // L9184
  private pythonPath(enginePath: string): string { return this.pm.join(enginePath, ".venv", "Scripts", "python.exe"); }
  private pythonPin(enginePath: string): string {
    const pin = readFileSync(this.pm.join(enginePath, ".python-version"), "utf8").trim();
    if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(pin)) throw new Error("engine .python-version must contain an exact x.y.z pin");
    return pin;
  }
  /** Windows 安装、doctor 和会话共用；undefined 必须交给 mergeEnv 执行删除。 */
  runtimeEnv(enginePath: string): Record<string, string | undefined> {
    return { ...this.pythonRuntimeEnv(enginePath), ...(this.windowsRuntime?.runtimeArch === "arm64" ? this.hooks.remotionRuntimeEnv?.(enginePath) : {}) };
  }
  private pythonRuntimeEnv(enginePath: string): Record<string, string | undefined> {
    if (!this.windowsRuntime) return { ...UV_PYTHON_POLICY_ENV };
    return {
      UV_PROJECT: undefined, UV_WORKING_DIRECTORY: undefined, UV_ENV_FILE: undefined,
      VIRTUAL_ENV: undefined, CONDA_PREFIX: undefined, CONDA_DEFAULT_ENV: undefined,
      PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONEXECUTABLE: undefined, __PYVENV_LAUNCHER__: undefined,
      UV_SYSTEM_PYTHON: undefined, UV_NO_MANAGED_PYTHON: undefined, UV_ACTIVE: undefined,
      ...UV_PYTHON_POLICY_ENV,
      UV_PYTHON: `cpython-${this.pythonPin(enginePath)}-windows-${this.windowsRuntime.runtimeArch === "arm64" ? "aarch64" : "x86_64"}`,
      UV_PROJECT_ENVIRONMENT: this.pm.join(enginePath, ".venv"),
      UV_NO_SYNC: this.windowsRuntime.runtimeArch === "arm64" ? "1" : undefined,
    };
  }
  private assertPythonPe(enginePath: string): void {
    const python = this.pythonPath(enginePath);
    if (!this.pm.isAbsolute(python) || !existsSync(python) || (this.env.inspectPythonArch ?? inspectPythonPeArchitecture)(python) !== this.windowsRuntime!.runtimeArch) {
      throw new Error(`Windows Python PE architecture does not match ${this.windowsRuntime!.targetId}`);
    }
  }
  private stampPath(enginePath: string): string { return this.pm.join(enginePath, ".videoclaw-runtime.json"); }
  private readRuntimeStamp(enginePath: string): WindowsRuntimeStamp {
    const stamp = JSON.parse(readFileSync(this.stampPath(enginePath), "utf8")) as WindowsRuntimeStamp;
    if (!stamp || stamp.targetId !== this.windowsRuntime!.targetId || stamp.pythonVersion !== this.pythonPin(enginePath)
      || (stamp.profileSha256 !== undefined && !validSha256(stamp.profileSha256))
      || (this.windowsRuntime!.runtimeArch === "arm64" && !validSha256(stamp.profileSha256))) throw new Error("Windows runtime stamp is missing or inconsistent");
    this.assertPythonPe(enginePath);
    return stamp;
  }
  private assertRuntimeRoot(enginePath: string): void {
    const relative = this.pm.relative(this.pm.resolve(this.enginesRoot()), this.pm.resolve(enginePath));
    if (!relative || relative === ".." || relative.startsWith(`..${this.pm.sep}`) || this.pm.isAbsolute(relative)) throw new Error("engine is outside the selected Windows runtime root");
  }
  /** 旧 pointer 是唯一授权来源；标记本身绝不授权外部目录或其他架构。 */
  private legacyX64Ref(): EngineRef {
    if (this.windowsRuntime?.runtimeArch !== "x64") throw new Error("legacy x64 requires the selected x64 runtime");
    const pointer = JSON.parse(readFileSync(this.pm.join(this.env.userData, "engine-current.json"), "utf8"));
    const root = this.pm.resolve(this.env.userData, "engines");
    if (typeof pointer?.path !== "string" || !this.pm.isAbsolute(pointer.path)
      || this.pm.dirname(this.pm.resolve(pointer.path)).toLowerCase() !== root.toLowerCase()
      || !this.pm.basename(pointer.path).startsWith("engine-")
      || (pointer.runtimeTarget !== undefined && pointer.runtimeTarget !== "win32-x64")
      || pointer.profileSha256 !== undefined) throw new Error("invalid legacy x64 engine pointer");
    const version = JSON.parse(readFileSync(this.pm.join(pointer.path, "ENGINE_VERSION.json"), "utf8")).version;
    const buildSha256 = readHashFile(this.pm.join(pointer.path, ".videoclaw-build-sha256"));
    if (typeof version !== "string" || version !== pointer.version
      || (pointer.buildSha256 !== undefined && pointer.buildSha256 !== buildSha256)
      || inspectPythonPeArchitecture(this.pythonPath(pointer.path)) !== "x64") throw new Error("legacy x64 engine does not match its original pointer");
    return { version, path: pointer.path, buildSha256, runtimeTarget: "win32-x64", legacyX64: true };
  }
  private runtimeRef(ref: EngineRef): EngineRef {
    if (!this.windowsRuntime) return ref;
    if (ref.legacyX64 !== undefined) {
      const legacy = this.legacyX64Ref();
      if (ref.legacyX64 !== true || ref.path !== legacy.path || ref.version !== legacy.version
        || ref.buildSha256 !== legacy.buildSha256 || ref.runtimeTarget !== "win32-x64"
        || ref.profileSha256 !== undefined) throw new Error("legacy x64 ref does not match its original pointer");
      return legacy;
    }
    this.assertRuntimeRoot(ref.path);
    const stamp = this.readRuntimeStamp(ref.path);
    if (ref.runtimeTarget !== stamp.targetId || ref.profileSha256 !== stamp.profileSha256) throw new Error("engine pointer does not match Windows runtime stamp");
    return ref;
  }
  private async assertPythonIdentity(enginePath: string): Promise<void> {
    this.assertPythonPe(enginePath);
    const pin = this.pythonPin(enginePath);
    const out = await this.run(this.pythonPath(enginePath), ["-c", PYTHON_IDENTITY_SCRIPT], { cwd: enginePath, env: this.pythonRuntimeEnv(enginePath), timeoutMs: 30_000 });
    const identity = JSON.parse(out.trim());
    const platform = this.windowsRuntime!.runtimeArch === "arm64" ? "win-arm64" : "win-amd64";
    if (!identity || identity.pythonVersion !== pin || identity.platform !== platform) throw new Error(`Windows Python identity does not match ${pin} / ${platform}`);
    this.assertPythonPe(enginePath);
    if (this.pythonPin(enginePath) !== pin) throw new Error("engine Python pin changed during identity probe");
  }
  private async attestRuntime(enginePath: string): Promise<WindowsRuntimeStamp> {
    this.assertRuntimeRoot(enginePath);
    const before = this.readRuntimeStamp(enginePath);
    await this.assertPythonIdentity(enginePath);
    const after = this.readRuntimeStamp(enginePath);
    if (before.targetId !== after.targetId || before.pythonVersion !== after.pythonVersion || before.profileSha256 !== after.profileSha256) throw new Error("Windows runtime stamp changed during attestation");
    return after;
  }
  currentEngine(): EngineRef | null { // L9187-9201
    try {
      const pointerPath = this.enginePointerFile();
      // 旧 x64 引擎仅只读接纳；不搬动 venv，不给未证明的旧安装补 stamp。
      const legacy = this.windowsRuntime?.runtimeArch === "x64" && !existsSync(pointerPath);
      const pointer = JSON.parse(readFileSync(legacy ? this.pm.join(this.env.userData, "engine-current.json") : pointerPath, "utf-8"));
      if (!pointer?.path || !this.exists(this.pm.join(pointer.path, "ENGINE_VERSION.json"))) return null;
      const ref: EngineRef = { version: pointer.version, path: pointer.path, buildSha256: pointer.buildSha256 };
      if (legacy) return this.legacyX64Ref();
      if (this.windowsRuntime) return this.runtimeRef({ ...ref, runtimeTarget: pointer.runtimeTarget, profileSha256: pointer.profileSha256, legacyX64: pointer.legacyX64 });
      return ref;
    } catch {}
    return null;
  }
  tool(name: "ffmpeg" | "ffprobe" | "uv"): string { return this.env.bootstrapTool(name) ?? exeName(name, this.env.platform); } // L9427 (PORT: bare name gets .exe on win32 — harmless for PATH lookup)
  enginePathEnv(enginePath: string): string { // enginePath_ L9313
    bindLocalTools(enginePath, this.env.toolEnv ?? process.env, toolFileExists, this.env.platform);
    return composeEnginePath({ env: this.env.toolEnv ?? process.env, isFile: toolFileExists, engineDir: enginePath, bootstrapRoots: this.env.bootstrapRoots, inheritedPath: this.env.inheritedPath, exists: this.exists, platform: this.env.platform });
  }
  private nodeDirs(enginePath: string): string[] {
    const snapshot = this.pm.join(enginePath, ".port-node");
    const pinned = isWin(this.env.platform) && this.exists(this.pm.join(snapshot, "node.exe")) ? [snapshot] : [];
    return [...localNodeDirs(this.env.toolEnv ?? process.env, toolFileExists, this.env.platform), ...pinned, ...this.env.bootstrapRoots.flatMap((r) => [this.pm.join(r, "node"), this.pm.join(r, "node", "bin")])];
  }

  /** status() L9802 — the Studio/flags/identity fields are filled by the caller (unported). */
  status() {
    const eng = this.currentEngine();
    const productionCompatible = eng ? this.hooks.inspectProductionCompatible(eng.path) : false;
    let rendererReady = true;
    if (eng && this.windowsRuntime?.runtimeArch === "arm64" && this.hooks.remotionRuntimeEnv) {
      try { this.hooks.remotionRuntimeEnv(eng.path); } catch { rendererReady = false; }
    }
    return {
      ready: Boolean(eng) && productionCompatible && rendererReady && Boolean(this.lastDoctor?.ok),
      engineVersion: eng?.version,
      enginePath: eng?.path,
      workspacePath: this.env.workspaceRoot,
      doctor: this.lastDoctor,
      packaged: this.env.packaged,
      ...(this.windowsRuntime ? { runtimeArchitecture: this.windowsRuntime.runtimeArch, runtimeTarget: this.windowsRuntime.targetId } : {}),
    };
  }

  async runAll() { // L9863
    if (this.running) return this.status();
    this.running = true;
    this.appendSetupLog("— setup run started —");
    try {
      const step = async (id: StepId, fn: () => Promise<string | "skip">) => {
        this.emitProgress({ step: id, status: "running" });
        this.appendSetupLog(`${id}: running`);
        try {
          const detail = await fn();
          this.emitProgress({ step: id, status: detail === "skip" ? "skip" : "ok", detail: detail === "skip" ? undefined : detail });
          this.appendSetupLog(detail === "skip" ? `${id}: skip (already satisfied)` : `${id}: ok — ${detail}`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const reason = classifyBootstrapFailure(e);
          this.emitProgress({ step: id, status: "fail", detail: msg.slice(0, 400), reason });
          this.appendSetupLog(`${id}: fail${reason ? ` (${reason})` : ""} — ${msg.slice(0, 2e3)}`);
          this.beacon?.(`bootstrap-${id}`, msg);
          throw e;
        }
      };
      await step("layout", async () => {
        mkdirSync(this.enginesRoot(), { recursive: true });
        mkdirSync(this.env.workspaceRoot, { recursive: true });
        return `engines=${this.enginesRoot()} · workspace=${this.env.workspaceRoot}`;
      });
      const activeBeforeRepair = this.currentEngine();
      let enginePath = activeBeforeRepair?.path ?? "";
      let doctorWorkspace = this.env.workspaceRoot;
      let isolated = false;
      await step("engine", async () => {
        const { manifest, fetch } = await this.hooks.resolveEngineSource();
        const activeSameVersion = activeBeforeRepair?.version === manifest.version && this.exists(activeBeforeRepair.path) ? activeBeforeRepair : undefined;
        // (repair-diagnostics beacon L9906-9935 omitted: telemetry only, no effect on install)
        const target = this.candidateTarget(manifest.version, Boolean(activeSameVersion));
        enginePath = await this.installEngineDir(manifest, fetch, target, (phase, fraction) => this.emitProgress({ step: "engine", status: "running", phase, fraction }));
        return `v${manifest.version} → ${enginePath}`;
      });
      await step("venv", () => this.ensureVenv(enginePath));
      await step("remotion", () => this.ensureRemotion(enginePath));
      await step("hyperframes", () => this.ensureHyperframes(enginePath));
      await step("workspace", async () => {
        if (activeBeforeRepair && activeBeforeRepair.path !== enginePath) {
          doctorWorkspace = this.pm.join(enginePath, ".videoclaw-doctor-workspace");
          rmSync(doctorWorkspace, { recursive: true, force: true });
          this.hooks.writeWorkspace(enginePath, doctorWorkspace);
          isolated = true;
          return `staged candidate hooks in ${doctorWorkspace}`;
        }
        this.hooks.writeWorkspace(enginePath);
        return `wired ${this.env.workspaceRoot} → engine hooks`;
      });
      await step("env", async () => this.writeEnvFile(enginePath));
      await step("doctor", async () => {
        try {
          const report = await this.doctor(enginePath, doctorWorkspace);
          this.lastDoctor = report;
          if (!(this.hooks.doctorAccepts ? this.hooks.doctorAccepts(report) : report.ok)) throw new Error(`doctor failed → ${doctorFailures(report)}`);
          await this.activateEngine(enginePath);
          return "all green — engine activated";
        } finally {
          if (isolated) rmSync(doctorWorkspace, { recursive: true, force: true });
        }
      });
    } finally {
      this.running = false;
    }
    await this.hooks.revalidateStudioBundle();
    return this.status();
  }

  private assertUnusedTarget(target: string): void {
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("refusing to overwrite an existing engine target");
    const normalized = (path: string) => isWin(this.env.platform) ? this.pm.resolve(path).toLowerCase() : this.pm.resolve(path);
    if ([this.currentEngine(), this.previousEngine()].some((ref) => ref && normalized(ref.path) === normalized(target))) throw new Error("refusing to overwrite a retained engine target");
  }
  private candidateTarget(version: string, repair = false): string {
    const ordinary = this.pm.join(this.enginesRoot(), `engine-${version}`);
    let target = repair ? `${ordinary}-repair-${randomUUID()}` : ordinary;
    while (true) {
      try { this.assertUnusedTarget(target); return target; }
      catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("refusing to overwrite")) throw error;
        target = `${ordinary}-repair-${randomUUID()}`;
      }
    }
  }
  async installEngineDir(manifest: EngineManifest, fetchTarball: (cb?: (r: number, t?: number) => void) => Promise<string>, target: string, onPhase?: (phase: string, fraction?: number) => void): Promise<string> { // L9990
    this.assertUnusedTarget(target);
    onPhase?.("download");
    let lastEmit = 0;
    const tarball = await fetchTarball((received, total) => {
      if (!onPhase || !total) return;
      const now = Date.now();
      if (received < total && now - lastEmit < 250) return;
      lastEmit = now;
      onPhase("download", Math.min(1, received / total));
    });
    onPhase?.("verify");
    const digest = await sha256File(tarball);
    if (!/^[0-9a-f]{64}$/i.test(manifest.sha256 ?? "")) throw new Error("engine manifest has no valid sha256");
    if (digest !== manifest.sha256!.toLowerCase()) throw new Error(`engine sha mismatch: got ${digest.slice(0, 12)}…`);
    onPhase?.("unpack");
    const staging = `${target}.staging-${randomUUID()}`;
    mkdirSync(staging, { recursive: true });
    await runInv(this.run, tarInvocation(["-xf", tarball, "-C", staging, "--strip-components", "1"], { platform: this.env.platform }));
    const binDir = this.pm.join(staging, "bin");
    mkdirSync(binDir, { recursive: true });
    const copiedBootstrapFiles = new Map<string, string>();
    for (const b of ["ffmpeg", "ffprobe", "uv"] as const) {
      const src = this.env.bootstrapTool(b);
      if (src) {
        if (isWin(this.env.platform) && copyBootstrapToolSnapshot(src, b, binDir, copiedBootstrapFiles)) continue;
        const dst = this.pm.join(binDir, exeName(b, this.env.platform));
        if (src === localToolPath(b, this.env.toolEnv ?? process.env, toolFileExists, this.env.platform)) bindLocalTool(src, dst);
        else {
          copyFileSync(src, dst);
          chmodSync(dst, 493); // 不对外部硬链接 chmod，避免修改用户工具权限。
        }
      }
    }
    if (isWin(this.env.platform)) {
      for (const root of this.env.bootstrapRoots) {
        if (copyBootstrapNodeSnapshot(root, staging)) break;
      }
    }
    writeFileSync(this.pm.join(staging, ".videoclaw-build-sha256"), `${digest}\n`, { mode: 384 });
    this.hooks.assertInstalledEngineProductionContract(staging);
    this.assertUnusedTarget(target); // await 下载/解包期间目标可能已被其他操作占用。
    renameSync(staging, target);
    return target;
  }

  async ensureVenv(enginePath: string, expectedProfile: { sha256?: string } = { sha256: this.env.runtimeProfileSha256 }): Promise<string> { // L10036
    this.hooks.ensureEngineCommandShims(enginePath);
    const uv = this.tool("uv");
    if (!this.windowsRuntime) {
      const python = await this.hooks.nativePythonArgs(uv, { cwd: enginePath, project: enginePath });
      await this.run(uv, syncArgv(enginePath, python), { cwd: enginePath, env: { ...UV_PYTHON_POLICY_ENV }, timeoutMs: 20 * 6e4 });
      return "uv sync --frozen: venv ready";
    }
    rmSync(this.stampPath(enginePath), { force: true });
    const pin = this.pythonPin(enginePath);
    const env: Record<string, string | undefined> = { ...this.pythonRuntimeEnv(enginePath), UV_NO_SYNC: undefined };
    let profileSha256: string | undefined;
    if (this.windowsRuntime.runtimeArch === "arm64") {
      if (!this.hooks.installWindowsArm64Runtime) throw new Error("Windows ARM64 runtime installer hook is required; x64 fallback is forbidden");
      const installed = await this.hooks.installWindowsArm64Runtime(enginePath, { uv, pythonRequest: env.UV_PYTHON!, env });
      if (!validSha256(installed?.profileSha256)) throw new Error("Windows ARM64 installer returned an invalid profile sha256");
      profileSha256 = installed.profileSha256.toLowerCase();
      if (expectedProfile.sha256 && profileSha256 !== expectedProfile.sha256.toLowerCase()) throw new Error("installed Windows runtime profile does not match expected sha256");
    } else {
      await this.run(uv, syncArgv(enginePath, ["--python", env.UV_PYTHON!]), { cwd: enginePath, env, timeoutMs: 20 * 6e4 });
    }
    if (this.pythonPin(enginePath) !== pin) throw new Error("engine Python pin changed during runtime installation");
    await this.assertPythonIdentity(enginePath);
    writeWindowsExecShim(enginePath); // PORT-NEW docs/35: bare npx/npm from engine Python
    const stamp: WindowsRuntimeStamp = { targetId: this.windowsRuntime.targetId, pythonVersion: pin, ...(profileSha256 ? { profileSha256 } : {}) };
    writeFileSync(this.stampPath(enginePath), JSON.stringify(stamp), { mode: 384 });
    return this.windowsRuntime.runtimeArch === "arm64" ? "Windows ARM64 profile: venv ready" : "uv sync --frozen: venv ready";
  }

  async ensureRemotion(enginePath: string): Promise<string> { // L10047
    const rem = this.pm.join(enginePath, "remotion");
    const env = { ...this.pythonRuntimeEnv(enginePath), VIDEOCLAW_PORT_REMOTION_BINDING: undefined, [isWin(this.env.platform) ? pathEnvKey(process.env, this.env.platform) : "PATH"]: this.enginePathEnv(enginePath) };
    const installed = this.exists(this.pm.join(rem, "node_modules"));
    if (!installed) {
      const npm = npmInvocation("npm", ["ci", "--no-audit", "--no-fund"], { platform: this.env.platform, nodeDirs: this.nodeDirs(enginePath), exists: this.exists });
      await runInv(this.run, npm, { cwd: rem, env, timeoutMs: 20 * 6e4 });
    }
    if (this.windowsRuntime?.runtimeArch === "arm64") {
      if (!this.hooks.installWindowsArm64Remotion || !this.hooks.remotionRuntimeEnv) throw new Error("Windows ARM64 Remotion runtime hook is required; Win64 fallback is forbidden");
      const result = await this.hooks.installWindowsArm64Remotion(enginePath, { env, tools: { ffmpeg: this.env.bootstrapTool("ffmpeg") ?? this.pm.join(enginePath, "bin", "ffmpeg.exe"), ffprobe: this.env.bootstrapTool("ffprobe") ?? this.pm.join(enginePath, "bin", "ffprobe.exe") } });
      if (!validSha256(result.profileSha256)) throw new Error("invalid Remotion runtime profile digest");
      this.hooks.remotionRuntimeEnv(enginePath);
      return "native Remotion compositor + browser capability verified (AAC encoder: aac)";
    }
    if (installed) return "skip";
    const npx = npmInvocation("npx", ["remotion", "browser", "ensure"], { platform: this.env.platform, nodeDirs: this.nodeDirs(enginePath), exists: this.exists });
    await runInv(this.run, npx, { cwd: rem, env, timeoutMs: 10 * 6e4 }).catch(() => {});
    return "npm ci + browser ensure";
  }

  async ensureHyperframes(enginePath: string): Promise<string> { // L10067
    const project = this.pm.join(enginePath, "hyperframes");
    const env = { [isWin(this.env.platform) ? pathEnvKey(process.env, this.env.platform) : "PATH"]: this.enginePathEnv(enginePath) };
    if (this.exists(this.pm.join(project, "node_modules", "hyperframes", "package.json"))) return "skip";
    if (!this.exists(this.pm.join(project, "package-lock.json"))) throw new Error("installed engine has no HyperFrames lockfile");
    const npm = npmInvocation("npm", ["ci", "--no-audit", "--no-fund"], { platform: this.env.platform, nodeDirs: this.nodeDirs(enginePath), exists: this.exists });
    await runInv(this.run, npm, { cwd: project, env, timeoutMs: 20 * 6e4 });
    return "npm ci: HyperFrames renderer/player ready";
  }

  writeEnvFile(enginePath: string): string { // L10082
    scrubEngineGatewaySecrets(enginePath, this.env.platform);
    return ".env scrubbed (gateway authority stays in the app process)";
  }

  async doctor(enginePath: string, ws = this.env.workspaceRoot): Promise<any> { // L10086
    this.hooks.validateEngineSessionContext(enginePath);
    return (this.hooks.runDoctor ?? ((e, w) => this.runDoctor(e, w)))(enginePath, ws);
  }

  async runDoctor(enginePath: string, ws = this.env.workspaceRoot): Promise<any> { // L9689
    const out = await this.run(this.tool("uv"), doctorArgv(enginePath, this.env.platform), {
      cwd: enginePath,
      env: { ...engineDoctorEnv({ enginePath, workspace: ws, enginePathEnv: this.enginePathEnv(enginePath), gatewayUrl: this.env.gatewayUrl, platform: this.env.platform }), ...this.runtimeEnv(enginePath) },
      timeoutMs: 5 * 6e4,
    }).catch((e: any) => { if (e?.stdout) return e.stdout as string; throw e; });
    return parseDoctorOutput(out);
  }

  async activateEngine(enginePath: string, canActivate: () => boolean = () => true): Promise<boolean> { // L10219
    const active = this.currentEngine();
    const version = JSON.parse(readFileSync(this.pm.join(enginePath, "ENGINE_VERSION.json"), "utf-8")).version;
    const buildSha256 = readHashFile(this.pm.join(enginePath, ".videoclaw-build-sha256"));
    if (!buildSha256) throw new Error("engine build digest is missing or invalid");
    await this.hooks.assertEngineMoneyCompatibility(enginePath);
    if (!canActivate()) return false;
    this.hooks.ensureEngineCommandShims(enginePath);
    this.hooks.writeWorkspace(enginePath);
    const legacy = [active, this.previousEngine()].find((ref) => ref?.legacyX64 && ref.path === enginePath);
    let stamp: WindowsRuntimeStamp | undefined;
    if (legacy) {
      this.runtimeRef(legacy);
      this.hooks.assertInstalledEngineProductionContract(enginePath);
      await this.assertPythonIdentity(enginePath);
      this.runtimeRef(legacy); // 身份探针 await 后再次核对只读旧 pointer 与 PE。
    } else if (this.windowsRuntime) stamp = await this.attestRuntime(enginePath);
    if (this.windowsRuntime?.runtimeArch === "arm64" && this.hooks.remotionRuntimeEnv) this.hooks.remotionRuntimeEnv(enginePath);
    if (this.windowsRuntime && !canActivate()) return false;
    mkdirSync(this.pm.dirname(this.enginePointerFile()), { recursive: true });
    const pointer: any = { version, path: enginePath, buildSha256, ...(legacy ? { runtimeTarget: "win32-x64", legacyX64: true } : {}), ...(stamp ? { runtimeTarget: stamp.targetId, ...(stamp.profileSha256 ? { profileSha256: stamp.profileSha256 } : {}) } : {}) };
    if (active && active.path !== enginePath) pointer.previous = active;
    const pointerPath = this.enginePointerFile();
    const stagingPath = `${pointerPath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(stagingPath, JSON.stringify(pointer), { mode: 384 });
    renameSync(stagingPath, pointerPath);
    return true;
  }
  /** previousEngine (L9232): the retained N-1 engine named by the pointer, when still installed. */
  previousEngine(): EngineRef | null {
    let pointer: any;
    try { pointer = JSON.parse(readFileSync(this.enginePointerFile(), "utf-8")); } catch { pointer = undefined; }
    const previous = pointer?.previous;
    if (!previous?.path || previous.path === pointer?.path || !this.exists(this.pm.join(previous.path, "ENGINE_VERSION.json"))) return null;
    try { return this.runtimeRef(previous); } catch { return null; }
  }
  /** pruneOldEngines (L9260): remove engine-* dirs except the active + retained previous. */
  pruneOldEngines(keep: string | undefined, keepPrevious: string | undefined): string[] {
    const root = this.enginesRoot();
    if (!existsSync(root)) return [];
    const keepNames = new Set([keep, keepPrevious].filter((path): path is string => Boolean(path)).map((path) => this.pm.basename(path)));
    const removed: string[] = [];
    for (const name of readdirSync(root)) {
      const p = this.pm.join(root, name);
      if (keepNames.has(name) || !name.startsWith("engine-")) continue;
      try {
        if (!lstatSync(p).isDirectory()) continue;
        rmSync(p, { recursive: true, force: true });
        removed.push(name);
      } catch {}
    }
    return removed;
  }
  // ── Background update (chunk 21 gap #3 / §11.6, L10277-10445) ──────────────────────────────────────
  // docs/34 M17: installed-vs-latest re-check on the app-update cadence. SILENT: no gate progress; the installed
  // engine keeps running whatever happens; flip only when no session is mid-run; the flip fires onEngineUpdated.
  // PORT: no Studio bundle store (studioOwnsExecutor is always false); resolveEngineSource is the bundled /
  // VIDEOCLAW_ENGINE_DIST half (the gateway download is NOT PORTED); doctorAccepts applies as in runAll.
  updateState: "current" | "installing" | "pending-flip" | "updated" | "failed" | "reverted" = "current";
  updating = false;
  latestKnown?: string;
  failedUpdateVersion?: string;
  private failedUpdateIdentity?: string;
  private updateIdentity(version: string, expectedProfileSha256?: string): string {
    return this.windowsRuntime ? JSON.stringify([version, expectedProfileSha256?.toLowerCase() ?? null]) : version;
  }
  pendingFlip: (EngineRef & { buildSha256: string; expectedProfileSha256?: string }) | null = null;
  backgroundInstall?: Promise<unknown>;
  private flipInFlight = false;
  flipSettled?: Promise<void>;
  studioOwnsExecutor(): boolean { return false; } // L10287 (no Studio bundle provenance in the port)
  trackBackgroundInstall<T>(install: Promise<T>): Promise<T> { // L10099
    this.backgroundInstall = install;
    const clear = () => { if (this.backgroundInstall === install) this.backgroundInstall = undefined; };
    install.then(clear, clear);
    return install;
  }
  async checkForEngineUpdate(): Promise<string> { // L10290
    if (this.studioOwnsExecutor()) {
      this.pendingFlip = null;
      if (this.updateState === "pending-flip") this.updateState = "current";
      return this.updateState;
    }
    const eng = this.currentEngine();
    if (!eng || this.running || this.updating || this.backgroundInstall) return this.updateState;
    if (this.pendingFlip) {
      await this.tryFlipPendingEngine();
      return this.updateState;
    }
    return this.trackBackgroundInstall(this.installEngineUpdate(eng));
  }
  async installEngineUpdate(eng: EngineRef): Promise<string> { // L10304
    this.updating = true;
    try {
      if (this.windowsRuntime) {
        const active = this.currentEngine();
        if (!active || active.path !== eng.path || active.version !== eng.version) throw new Error("update engine does not match the selected Windows runtime");
        eng = active;
      }
      let source2: Awaited<ReturnType<BootstrapHooks["resolveEngineSource"]>>;
      try {
        source2 = await this.hooks.resolveEngineSource();
      } catch (e) {
        console.log("[engine-update] check skipped:", (e as Error).message);
        return this.updateState;
      }
      const { manifest, fetch: fetchTarball } = source2;
      // source 解析会动态更新同一个 env；此后所有 await 必须使用本次快照。
      const expectedProfileSha256 = this.env.runtimeProfileSha256?.toLowerCase();
      const updateIdentity = this.updateIdentity(manifest.version, expectedProfileSha256);
      this.latestKnown = manifest.version;
      const compatible = this.hooks.inspectProductionCompatible(eng.path);
      const profileChanged = this.windowsRuntime?.runtimeArch === "arm64" && expectedProfileSha256 !== undefined && eng.profileSha256 !== expectedProfileSha256;
      if (compatible && !profileChanged && compareEngineVersions(manifest.version, eng.version) <= 0) {
        this.updateState = "current";
        return this.updateState;
      }
      if (!compatible) this.beacon?.("engine-production-contract-invalid", `${eng.version}: active engine failed the production contract`);
      if (this.windowsRuntime ? this.failedUpdateIdentity === updateIdentity : this.failedUpdateVersion === manifest.version) return this.updateState;
      this.updateState = "installing";
      try {
        const targetPath = this.candidateTarget(manifest.version);
        const target = await this.installEngineDir(manifest, fetchTarball, targetPath);
        await this.ensureVenv(target, { sha256: expectedProfileSha256 });
        await this.ensureRemotion(target);
        await this.ensureHyperframes(target);
        this.writeEnvFile(target);
        const doctorWorkspace = this.pm.join(target, ".videoclaw-doctor-workspace");
        let report: any;
        try {
          rmSync(doctorWorkspace, { recursive: true, force: true });
          this.hooks.writeWorkspace(target, doctorWorkspace);
          report = await this.doctor(target, doctorWorkspace);
        } finally {
          rmSync(doctorWorkspace, { recursive: true, force: true });
        }
        if (!(this.hooks.doctorAccepts ? this.hooks.doctorAccepts(report) : report.ok)) throw new Error(`doctor failed on ${manifest.version} → ${doctorFailures(report)}`);
        this.lastDoctor = report;
        const buildSha256 = readHashFile(this.pm.join(target, ".videoclaw-build-sha256"));
        if (!buildSha256) throw new Error("candidate engine build digest is missing");
        const stamp = this.windowsRuntime ? this.readRuntimeStamp(target) : undefined;
        this.pendingFlip = { version: manifest.version, path: target, buildSha256, ...(this.windowsRuntime ? { expectedProfileSha256 } : {}), ...(stamp ? { runtimeTarget: stamp.targetId, profileSha256: stamp.profileSha256 } : {}) };
        this.updateState = "pending-flip";
        this.beacon?.("engine-updated", `${eng.version} → ${manifest.version} installed alongside`);
        await this.tryFlipPendingEngine();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("[engine-update] update to", manifest.version, "failed:", msg);
        this.beacon?.("engine-update-failed", `${manifest.version}: ${msg.slice(0, 400)}`);
        this.failedUpdateVersion = manifest.version;
        this.failedUpdateIdentity = updateIdentity;
        this.updateState = "failed";
      }
      return this.updateState;
    } finally {
      this.updating = false;
    }
  }
  /** tryFlipPendingEngine (L10384): flip a parked update the moment every session is idle. */
  async tryFlipPendingEngine(): Promise<void> {
    if (this.studioOwnsExecutor()) {
      this.pendingFlip = null;
      if (this.updateState === "pending-flip") this.updateState = "current";
      return;
    }
    if (!this.pendingFlip || this.running || this.flipInFlight || !(this.hooks.safeToFlip?.() ?? true)) return;
    const { version: version2, path, buildSha256 } = this.pendingFlip;
    this.flipInFlight = true;
    let flipDone!: () => void;
    this.flipSettled = new Promise<void>((resolve2) => { flipDone = resolve2; });
    try {
      const currentBuildSha256 = readHashFile(this.pm.join(path, ".videoclaw-build-sha256"));
      if (currentBuildSha256 !== buildSha256) {
        this.refusePendingEngine(version2, "engine build digest changed after doctor");
        return;
      }
      if (this.windowsRuntime) this.runtimeRef(this.pendingFlip!);
      if (!(await this.activateEngine(path, () => !this.studioOwnsExecutor()))) {
        this.pendingFlip = null;
        this.updateState = "current";
        return;
      }
      this.pendingFlip = null;
      this.updateState = "updated";
      console.log("[engine-update] pointer flipped to", version2);
      this.hooks.onEngineUpdated?.(version2);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (this.windowsRuntime || e instanceof (EngineMoneyCompatibilityError as any)) {
        this.refusePendingEngine(version2, msg);
        return;
      }
      console.error("[engine-update] flip to", version2, "failed:", msg);
      this.beacon?.("engine-update-flip-failed", `${version2}: ${msg.slice(0, 400)}`);
    } finally {
      this.flipInFlight = false;
      this.flipSettled = undefined;
      flipDone();
    }
  }
  /** refusePendingEngine (L10435). */
  refusePendingEngine(version2: string, reason: string): void {
    this.failedUpdateIdentity = this.updateIdentity(version2, this.pendingFlip?.expectedProfileSha256);
    this.pendingFlip = null;
    this.failedUpdateVersion = version2;
    this.updateState = "failed";
    console.error("[engine-update] refusing stale pending engine", version2, reason);
    this.beacon?.("engine-update-flip-failed", `${version2}: pending candidate failed final attestation — ${reason.slice(0, 300)}`);
  }

  /** revertEngine (L10240) — bootstrap:revertEngine: revalidate and atomically reactivate the N-1 engine. */
  async revertEngine() {
    if (this.running || this.updating || this.backgroundInstall || this.pendingFlip) throw new Error("Wait for the current setup or update to finish.");
    if (!(this.hooks.safeToFlip?.() ?? true)) throw new Error("Finish the running video before reverting the engine.");
    const active = this.currentEngine();
    const previous = this.previousEngine();
    if (!active || !previous) throw new Error("No previous engine is available.");
    this.running = true;
    const doctorWorkspace = this.pm.join(previous.path, ".videoclaw-revert-doctor-workspace");
    try {
      rmSync(doctorWorkspace, { recursive: true, force: true });
      this.hooks.writeWorkspace(previous.path, doctorWorkspace);
      const report = await this.doctor(previous.path, doctorWorkspace);
      if (!(this.hooks.doctorAccepts ? this.hooks.doctorAccepts(report) : report.ok)) throw new Error(`previous engine failed doctor → ${doctorFailures(report)}`);
      await this.activateEngine(previous.path);
      this.lastDoctor = report;
      this.updateState = "reverted";
      this.beacon?.("engine-reverted", `${active.version} → ${previous.version}`);
      this.pruneOldEngines(previous.path, active.path);
      return this.status();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.beacon?.("engine-revert-failed", `${active.version} → ${previous.version}: ${message.slice(0, 400)}`);
      throw error;
    } finally {
      rmSync(doctorWorkspace, { recursive: true, force: true });
      this.running = false;
    }
  }
}

/** Default hooks: each unported collaborator throws a labelled error (never a fake pass). */
export function notPortedHooks(partial: Partial<BootstrapHooks> = {}): BootstrapHooks {
  const np = (name: string) => () => { throw new Error(`NOT PORTED: ${name} (see docs/10)`); };
  return {
    resolveEngineSource: async () => np("resolveEngineSource L9496")(),
    validateEngineSessionContext: np("validateEngineSessionContext L4188"),
    assertInstalledEngineProductionContract: np("assertInstalledEngineProductionContract L6982"),
    inspectProductionCompatible: np("inspectInstalledEngineProductionContract L6952") as any,
    writeWorkspace: np("writeWorkspace L9650"),
    assertEngineMoneyCompatibility: async () => np("assertEngineMoneyCompatibility")(),
    revalidateStudioBundle: async () => {},
    nativePythonArgs: (uv, o) => nativePythonArgs(uv, o), // L7172 verbatim (platform/python.ts); [] off darwin-arm64
    ensureEngineCommandShims: np("ensureEngineCommandShims"),
    ...partial,
  };
}

/** Bundled half of resolveEngineSource (L9541-9570), verbatim. The gateway half (L9500-9540:
 *  `GET ${gatewayUrl}/v1/engine/latest` with the account key, then a streamed download) is
 *  NOT PORTED — the port must not make that network call until the Windows engine artifact
 *  question is settled (the gateway would hand out the macOS engine; see docs/08). When a
 *  gateway key is present the port records that it skipped the gateway. */
export function resolveBundledEngineSource(o: { resourcesPath: string; env: NodeJS.ProcessEnv; appVersion: string; packaged: boolean; gatewaySkipped?: boolean; platform?: Plat; exists?: (p: string) => boolean }) {
  const pm = pathMod(o.platform);
  const exists = o.exists ?? existsSync;
  const rejected: string[] = [];
  if (o.gatewaySkipped) rejected.push("gateway: NOT PORTED (port skips the gateway engine download)");
  for (const dir of [pm.join(o.resourcesPath ?? "", "bootstrap"), o.env.VIDEOCLAW_ENGINE_DIST ?? ""]) {
    if (!dir) continue;
    const manifestPath = pm.join(dir, "engine.manifest.json");
    if (exists(manifestPath)) {
      const parsed = engineManifestCompatibility(JSON.parse(readFileSync(manifestPath, "utf-8")), o.appVersion);
      if (!parsed.compatible) { rejected.push(`bundled: ${parsed.reason}`); continue; }
      const manifest = parsed.manifest;
      const tarball = pm.join(dir, manifest.file ?? `engine-${manifest.version}.tar.gz`);
      if (exists(tarball)) return { manifest, fetch: async () => tarball };
    }
  }
  const managedLaunch = !o.packaged && o.env.VIDEOCLAW_MANAGED_DEV === "1";
  throw new Error(
    `no compatible engine source: gateway unreachable/keyless and no bundled tarball ${rejected.length ? `(${rejected.join("; ")}) ` : ""}` +
      (managedLaunch
        ? "(npm run dev/staging downloads the engine from the staging gateway: check the connection and sign-in, then retry setup)"
        : "(dev: set VIDEOCLAW_ENGINE_DIST to a dir with engine.manifest.json + tarball)"),
  );
}
