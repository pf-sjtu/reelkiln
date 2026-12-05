// PORT-NEW verification CLI (NOT part of the original app). Runs the *ported* main-process
// code paths without Electron so each Windows step can be verified in isolation:
//   node dist/cli/port-cli.cjs install-engine <bootstrapDir> <userDataDir>
//   node dist/cli/port-cli.cjs venv <engineDir>
//   node dist/cli/port-cli.cjs remotion <engineDir> [bootstrapDir]
//   node dist/cli/port-cli.cjs hyperframes <engineDir> [bootstrapDir]
//   node dist/cli/port-cli.cjs shims <engineDir>
//   node dist/cli/port-cli.cjs stage-workspace <engineDir> <workspaceDir>
//   node dist/cli/port-cli.cjs engine-contracts <engineDir>
//   node dist/cli/port-cli.cjs doctor <engineDir> <workspaceDir> [bootstrapDir]
//   node dist/cli/port-cli.cjs codex-handshake <codexExe>
//   node dist/cli/port-cli.cjs run-bash "<command>"
//   node dist/cli/port-cli.cjs llm-providers           (offline; registered providers, keys only as configured:true/false)
//   node dist/cli/port-cli.cjs llm-providers-validate [file]   (strict pre-deploy check of a providers file; exit 1 if invalid)
//   VIDEOCLAW_LLM_LIVE=1 node dist/cli/port-cli.cjs llm-ping <provider> [prompt] [image.png]   (ONE real request via the main-process route service)
//   VIDEOCLAW_LLM_LIVE=1 node dist/cli/port-cli.cjs llm-structured <provider> [--mode native|tool|off]
//        (ONE real structured-output helper request; reports whether the reply is schema-valid JSON; docs/17)
//   node dist/cli/port-cli.cjs agent-sdk-check        (offline: where the Claude Agent SDK was discovered, version, native binary; docs/17 §4)
//   VIDEOCLAW_LLM_LIVE=1 [VIDEOCLAW_CLAUDE_AGENT_SDK=<dir>] node dist/cli/port-cli.cjs llm-agent-smoke <provider> [prompt] [--tool|--key-probe]
//        (ONE real Claude Agent SDK turn: sessionRuntimeConfig() env/model → query(); docs/16)
//   node dist/cli/port-cli.cjs models-sync [--db P] [--force]   (models.dev → SQLite; see docs/15)
//   node dist/cli/port-cli.cjs sqlite-check            (node:sqlite capability: runtime, SQLite version, minimums)
//   node dist/cli/port-cli.cjs models-list [--provider ID] [--search Q] [--limit N]
//   node dist/cli/port-cli.cjs models-show <provider/model | model> [--raw]
//   node dist/cli/port-cli.cjs llm-model-info <provider>  (provider config → models.dev metadata)
//   node dist/cli/port-cli.cjs minimax-config          (docs/14 alias; = the "minimax" preset)
//   VIDEOCLAW_MINIMAX_LIVE=1 node dist/cli/port-cli.cjs minimax-ping   (docs/14 alias of llm-ping minimax)
// Every subcommand prints one JSON line `{ok, step, ...}` so results can be pasted back.
import "../main/load-local-env";
import { agentSdkStatus } from "../main/port-diagnostics";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BootstrapCore, createRunner, notPortedHooks, resolveBundledEngineSource, type BootstrapEnv } from "../main/engine/bootstrap";
import { resolveWindowsRuntime } from "../shared/runtime-architecture.mjs";
import { installWindowsArm64Runtime, readRuntimeProfileDigest, resolveWindowsRuntimeDirectory } from "../main/engine/windows-runtime";
import { ensureEngineCommandShims } from "../main/engine/command-shims";
import { writeWorkspacePartial } from "../main/engine/workspace";
import { validateEngineSessionContext } from "../main/engine/session-context.generated";
import { assertEngineMoneyCompatibility, inspectEngineMoneyCompatibility } from "../main/engine/money-compat.generated";
import { assertInstalledEngineProductionContract, inspectInstalledEngineProductionContract } from "../main/engine/production-contract.generated";
import { CodexAppServerClient } from "../main/codex/app-server-client";
import { runBash } from "../main/engine/run-bash";
import { bootstrapTool, resolveBootstrapToolRoots } from "../main/platform";
import { installRemotionRuntime, remotionInstallerEnv, remotionRuntimeEnv, resolveRemotionRuntimeDirectory } from "../main/engine/remotion-runtime";
import { toolFileExists } from "../main/platform/local-tools";
import { describeMiniMaxConfig, minimaxConfig } from "../main/llm/minimax";
import { LlmRouteService } from "../main/llm/route-service";
import { describeProvider, getProviderRegistry, loadProviderRegistry, PROVIDERS_FILE_ENV } from "../main/llm/provider-registry";
import { MODELS_COMMANDS, runModelsCommand } from "./models-cli";
import { checkSqliteCapability } from "../main/models-dev/sqlite";
import { claudeCodeExecutableFor, loadClaudeAgentSdk, runAgentTurn } from "../main/llm/agent-sdk";
import { anthropicMessages } from "../main/llm/llm-route";

const [, , cmd, a1, a2, a3] = process.argv;
const out = (o: Record<string, unknown>) => console.log(JSON.stringify(o));

function core(o: { roots: string[]; userData?: string; workspace?: string }) {
  const run = createRunner();
  const appPath = join(__dirname, "../..");
  const packaged = /(?:^|[\\/])app\.asar$/i.test(appPath);
  const resourcesPath = packaged ? dirname(appPath) : "";
  const roots = o.roots.length ? o.roots : resolveBootstrapToolRoots({ resourcesPath, appPath, packaged });
  const rendererRun = createRunner({ baseEnv: {} });
  const windowsRuntime = process.platform === "win32" ? resolveWindowsRuntime({ env: process.env }) : undefined;
  const runtimeDirectory = windowsRuntime?.runtimeArch === "arm64"
    ? resolveWindowsRuntimeDirectory({ resourcesPath, appPath, packaged, env: process.env })
    : undefined;
  const remotionDirectory = windowsRuntime?.runtimeArch === "arm64" ? resolveRemotionRuntimeDirectory({ resourcesPath, appPath, packaged, env: process.env }) : undefined;
  const env: BootstrapEnv = {
    platform: process.platform,
    windowsRuntime,
    userData: o.userData ?? mkdtempSync(join(tmpdir(), "vc-ud-")),
    workspaceRoot: o.workspace ?? mkdtempSync(join(tmpdir(), "vc-ws-")),
    bootstrapRoots: roots,
    packaged,
    inheritedPath: process.env.PATH ?? process.env.Path,
    bootstrapTool: (n) => bootstrapTool(n, { roots, exists: toolFileExists }),
  };
  const hooks = notPortedHooks({
    resolveEngineSource: async () => {
      const source = await resolveBundledEngineSource({ resourcesPath, env: { ...process.env, ...(o.roots[0] ? { VIDEOCLAW_ENGINE_DIST: o.roots[0] } : {}) }, appVersion: JSON.parse(readFileSync(join(appPath, "package.json"), "utf8")).version, packaged });
      if (runtimeDirectory) env.runtimeProfileSha256 = readRuntimeProfileDigest(runtimeDirectory);
      return source;
    },
    ...(runtimeDirectory ? { installWindowsArm64Runtime: (enginePath, options) => installWindowsArm64Runtime(enginePath, { ...options, runtimeDirectory, run }) } : {}),
    ...(remotionDirectory ? {
      installWindowsArm64Remotion: (enginePath, options) => installRemotionRuntime(enginePath, { ...options, runtimeDirectory: remotionDirectory, env: remotionInstallerEnv(process.env, options.env), run: rendererRun }),
      remotionRuntimeEnv: (enginePath) => remotionRuntimeEnv(enginePath, { env: process.env }),
    } : {}),
    assertInstalledEngineProductionContract: (e) => assertInstalledEngineProductionContract(e),
    inspectProductionCompatible: (e) => inspectInstalledEngineProductionContract(e).compatible,
    validateEngineSessionContext: (e) => { validateEngineSessionContext(e); },
    assertEngineMoneyCompatibility: (e) => assertEngineMoneyCompatibility(e),
    ensureEngineCommandShims: (e) => ensureEngineCommandShims(e),
  });
  return new BootstrapCore(env, hooks, run, (p) => out({ progress: p }));
}

async function main() {
  const t0 = Date.now();
  try {
    if ((MODELS_COMMANDS as readonly string[]).includes(cmd)) {
      const r = await runModelsCommand(cmd, process.argv.slice(3));
      out(r);
      if (r.ok === false) process.exitCode = 1;
      return;
    }
    switch (cmd) {
      case "install-engine": {
        const c = core({ roots: [a1], userData: a2 });
        const src = await (c as any).hooks.resolveEngineSource();
        const path = await c.installEngineDir(src.manifest, src.fetch, join(c.enginesRoot(), `engine-${src.manifest.version}`), (phase: string) => out({ phase }));
        return out({ ok: true, step: cmd, path, ms: Date.now() - t0 });
      }
      case "shims": ensureEngineCommandShims(a1); return out({ ok: true, step: cmd });
      case "engine-contracts": // PORT-NEW: the three activation-time engine/app contracts, run for real
        return out({ ok: true, step: cmd, sessionContext: validateEngineSessionContext(a1), production: inspectInstalledEngineProductionContract(a1), money: await inspectEngineMoneyCompatibility(a1) });
      case "stage-workspace": return out({ ok: true, step: cmd, ...writeWorkspacePartial(a1, a2) });
      case "venv": return out({ ok: true, step: cmd, detail: await core({ roots: a2 ? [a2] : [] }).ensureVenv(a1), ms: Date.now() - t0 });
      case "remotion": return out({ ok: true, step: cmd, detail: await core({ roots: a2 ? [a2] : [] }).ensureRemotion(a1), ms: Date.now() - t0 });
      case "hyperframes": return out({ ok: true, step: cmd, detail: await core({ roots: a2 ? [a2] : [] }).ensureHyperframes(a1), ms: Date.now() - t0 });
      case "doctor": {
        const c = core({ roots: a3 ? [a3] : [], workspace: a2 });
        const report = await c.runDoctor(a1, a2);
        if (!report.ok) process.exitCode = 1;
        return out({ ok: report.ok, step: cmd, failing: Object.entries(report.checks).filter(([, v]: any) => !v.ok).map(([k, v]: any) => ({ check: k, detail: v.detail, fix: v.fix })), ms: Date.now() - t0 });
      }
      case "codex-handshake": {
        const home = mkdtempSync(join(tmpdir(), "vc-codex-home-"));
        const client = new CodexAppServerClient({ executable: a1, env: { ...process.env, CODEX_HOME: home }, profileDir: home, appVersion: "0.0.40" });
        const warnings: string[] = [];
        client.onEvent((e) => { if (e.kind !== "notification") warnings.push(`${e.kind}: ${e.message}`); });
        try {
          await client.initialize();
          const account = await client.request("account/read", { refreshToken: false });
          return out({ ok: true, step: cmd, account, warnings, ms: Date.now() - t0 });
        } finally {
          client.close();
          // docs/35 M18: never let a leftover app-server child keep this one-shot CLI alive (the runbook pipes it to tail)
          setTimeout(() => { console.error("[codex-handshake] app server still alive 10 s after close(); exiting"); process.exit(process.exitCode ?? 0); }, 10_000).unref();
        }
      }
      case "run-bash": {
        const r = await runBash({ command: a1 }, { cwd: process.cwd(), env: process.env });
        return out({ ok: !r.isError, step: cmd, output: r.output.slice(-2000) });
      }
      case "minimax-config": return out({ ok: true, step: cmd, minimax: describeMiniMaxConfig(minimaxConfig()) });
      case "llm-providers": {
        const reg = getProviderRegistry();
        return out({ ok: !reg.configError, step: cmd, providers: reg.summaries(), ...(reg.configError ? { configError: reg.configError } : {}) });
      }
      case "sqlite-check": { const c = checkSqliteCapability(); if (!c.ok) process.exitCode = 1; return out({ ...c, step: cmd }); }
      case "llm-providers-validate": { // PORT-NEW: validate before swapping the watched file (hot reload)
        const file = a1 ?? process.env[PROVIDERS_FILE_ENV]?.trim();
        if (!file) return out({ ok: false, step: cmd, error: `usage: llm-providers-validate <file> (or set ${PROVIDERS_FILE_ENV})` });
        if (!existsSync(file)) return out({ ok: false, step: cmd, file, error: "file not found" }), void (process.exitCode = 1);
        const reg = loadProviderRegistry({ file }); // strict: throws CONFIG_INVALID → caught below, exit 1
        return out({ ok: true, step: cmd, file, providers: reg.summaries() });
      }
      case "minimax-ping":
      case "llm-ping": { // PORT-NEW live check; explicit opt-in so CI/tests never hit a real provider
        const name = cmd === "minimax-ping" ? "minimax" : a1;
        const prompt = cmd === "minimax-ping" ? a1 : a2;
        const live = process.env.VIDEOCLAW_LLM_LIVE === "1" || (cmd === "minimax-ping" && process.env.VIDEOCLAW_MINIMAX_LIVE === "1");
        if (!live) return out({ ok: false, step: cmd, error: `set VIDEOCLAW_LLM_LIVE=1 to make a real request` });
        if (!name) return out({ ok: false, step: cmd, error: "usage: llm-ping <provider> [prompt]" });
        const p = getProviderRegistry().resolveOrThrow(name);
        // a3 (llm-ping only): optional image file → sent as an Anthropic image block, i.e. through the
        // same anthropic→provider-protocol content conversion the app uses (docs/15 §3.3)
        const image = cmd === "llm-ping" && a3 ? readFileSync(a3).toString("base64") : undefined;
        const mediaType = a3 && /\.jpe?g$/i.test(a3) ? "image/jpeg" : "image/png";
        const content = image
          ? [{ type: "text", text: prompt || "Describe this image in one short sentence." }, { type: "image", source: { type: "base64", media_type: mediaType, data: image } }]
          : prompt || "Say hello in one short sentence.";
        // Through the main-process route service (a video pinned to this provider), not a side path.
        const service = new LlmRouteService({ settings: () => ({ gatewayUrl: "", llmRoute: name }), profileDir: () => tmpdir() });
        const r = await service.sessionHelperComplete({ llmRoute: name }, { max_tokens: 512, messages: [{ role: "user", content }] }, { timeoutMs: p.timeoutMs, deadlineMs: 180_000 });
        const result = r.ok ? { ok: true, text: r.text.slice(0, 400), chars: r.text.length } : r;
        return out({ ok: r.ok, step: cmd, provider: describeProvider(p), image: image ? { bytes: Buffer.from(image, "base64").length, mediaType } : undefined, result, ms: Date.now() - t0 });
      }
      case "agent-sdk-check": { // PORT-NEW docs/17 §4 / docs/18 (offline; does not import the SDK)
        const st = agentSdkStatus();
        if (!st.ok) process.exitCode = 1;
        return out({ step: cmd, ...st, resourcesPath: (process as { resourcesPath?: string }).resourcesPath ?? null });
      }
      case "llm-structured": { // PORT-NEW docs/17: structured output through the route service
        if (process.env.VIDEOCLAW_LLM_LIVE !== "1") return out({ ok: false, step: cmd, error: "set VIDEOCLAW_LLM_LIVE=1 to make a real request" });
        const args = process.argv.slice(3);
        const mi = args.indexOf("--mode");
        const modeArg = mi >= 0 ? args[mi + 1] : undefined;
        if (modeArg !== undefined && !["native", "tool", "off"].includes(modeArg)) return out({ ok: false, step: cmd, error: "--mode must be native | tool | off" });
        const name = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--mode");
        if (!name) return out({ ok: false, step: cmd, error: "usage: llm-structured <provider> [--mode native|tool|off]" });
        const p = getProviderRegistry().resolveOrThrow(name);
        const service = new LlmRouteService({ settings: () => ({ gatewayUrl: "", llmRoute: name }), profileDir: () => tmpdir() });
        const creds = service.sessionHelperCreds({ llmRoute: name });
        if (!creds) return out({ ok: false, step: cmd, error: "no helper credentials" });
        const mode = (modeArg ?? creds.structuredOutput ?? "native") as "native" | "tool" | "off";
        // deliberately NOT asking for JSON in the prompt: only the structured-output mechanism can make it JSON
        const schema = { type: "object", properties: { title: { type: "string" }, tags: { type: "array", items: { type: "string" } } }, required: ["title", "tags"], additionalProperties: false };
        const body = { max_tokens: 2048, output_config: { effort: "low", format: { type: "json_schema", schema } }, messages: [{ role: "user", content: "A short video shows a cat riding a surfboard at sunset. Propose a title and three tags for it." }] };
        const r = await anthropicMessages({ ...creds, structuredOutput: mode }, body, { timeoutMs: p.timeoutMs, deadlineMs: 180_000 });
        let verdict = "ERROR";
        if (r.ok) {
          try {
            const o = JSON.parse(r.text);
            verdict = o && typeof o.title === "string" && Array.isArray(o.tags) && o.tags.every((t: unknown) => typeof t === "string") && Object.keys(o).every((k) => k === "title" || k === "tags") ? "SCHEMA_VALID" : "JSON_NOT_SCHEMA";
          } catch { verdict = "NOT_JSON"; }
        }
        return out({ ok: r.ok && verdict === "SCHEMA_VALID", step: cmd, provider: describeProvider(p), structuredOutput: mode, verdict, result: r.ok ? { text: r.text.slice(0, 400) } : r, ms: Date.now() - t0 });
      }
      case "llm-agent-smoke": { // PORT-NEW docs/16: real agent turn through the Claude Agent SDK
        if (process.env.VIDEOCLAW_LLM_LIVE !== "1") return out({ ok: false, step: cmd, error: "set VIDEOCLAW_LLM_LIVE=1 to start a real Claude Agent SDK session" });
        const args = process.argv.slice(3);
        // --tool: one Bash `echo <marker>` round trip. --key-probe: the agent's Bash tool prints the
        // LENGTH of $ANTHROPIC_AUTH_TOKEN (never the value) to prove the provider key is not in the child env.
        const mode = args.includes("--key-probe") ? "key-probe" : args.includes("--tool") ? "tool" : "plain";
        const [name, prompt] = args.filter((a) => !a.startsWith("--"));
        if (!name) return out({ ok: false, step: cmd, error: "usage: llm-agent-smoke <provider> [prompt] [--tool | --key-probe]" });
        const p = getProviderRegistry().resolveOrThrow(name);
        const { sdk, packageDir, version, source: sdkSource } = await loadClaudeAgentSdk();
        const executable = claudeCodeExecutableFor(packageDir);
        const profileDir = mkdtempSync(join(tmpdir(), "vc-agent-profile-")); // isolated CLAUDE_CONFIG_DIR
        const cwd = mkdtempSync(join(tmpdir(), "vc-agent-cwd-"));
        const service = new LlmRouteService({ settings: () => ({ gatewayUrl: "", llmRoute: name }), profileDir: () => profileDir });
        const meta = { llmRoute: name };
        const readiness = await service.llmRouteReadiness(meta);
        const runtime = await service.sessionAgentRuntime(meta);
        const marker = `vc-tool-${Date.now().toString(36)}`;
        const PROBE = "echo LEN=${#ANTHROPIC_AUTH_TOKEN}";
        const text = prompt || (mode === "tool" ? `Use the Bash tool to run exactly: echo ${marker}\nThen reply with only the command output.`
          : mode === "key-probe" ? `Use the Bash tool to run exactly this command: ${PROBE}\nThen reply with only its output.`
          : "Reply with one short sentence confirming you are working.");
        const r = await runAgentTurn(sdk, {
          runtime, prompt: text, cwd, executable,
          allowedTools: mode === "plain" ? [] : ["Bash"],
          allowTool: (n, input) => n === "Bash" && typeof input.command === "string" && (mode === "key-probe" ? input.command.trim() === PROBE : /^echo [A-Za-z0-9 _.-]+$/.test(input.command.trim())),
          timeoutMs: 240_000,
        }).finally(() => runtime.close());
        const envNames = Object.keys(runtime.env).filter((k) => /^(ANTHROPIC_|CLAUDE_)/.test(k)).sort();
        const childTokenLength = runtime.env.ANTHROPIC_AUTH_TOKEN?.length ?? 0;
        const seenLen = mode === "key-probe" ? Number(/LEN=(\d+)/.exec(r.toolResults.map((t) => t.text).join("\n"))?.[1] ?? NaN) : undefined;
        const keyProbe = mode === "key-probe" ? { childSawTokenLength: seenLen, sessionTokenLength: childTokenLength, providerKeyLength: p.key.length, childSawProviderKey: seenLen === p.key.length } : undefined;
        const ok = r.ok && (mode !== "tool" || r.toolResults.some((t) => !t.isError && t.text.includes(marker))) && (mode !== "key-probe" || (seenLen === childTokenLength && seenLen !== p.key.length));
        return out({ ok, step: cmd, mode, sdk: { package: "@anthropic-ai/claude-agent-sdk", version, source: sdkSource, executable }, provider: describeProvider(p), readiness, childEnvNames: envNames, childEnvHasProviderKey: Object.values(runtime.env).includes(p.key), gateProxy: runtime.proxy ? runtime.proxy.stats() : undefined, toolMarker: mode === "tool" ? marker : undefined, keyProbe, turn: r, ms: Date.now() - t0 });
      }
      default:
        out({ ok: false, error: `unknown subcommand ${cmd}` });
        process.exitCode = 2;
    }
  } catch (e: any) {
    out({ ok: false, step: cmd, error: String(e?.message ?? e).slice(0, 2000), stderr: typeof e?.stderr === "string" ? e.stderr.slice(-2000) : undefined, ms: Date.now() - t0 });
    process.exitCode = 1;
  }
}
void main();
void readFileSync;
