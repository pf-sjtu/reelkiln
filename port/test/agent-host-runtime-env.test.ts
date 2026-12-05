import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentHost, auxiliaryAgentEnv } from "../src/main/agent/agent-host";
import { venvPython } from "../src/main/platform";
import { createLogger } from "../src/main/llm/logger";

test("AgentHost ARM 收集器把受控 UV 运行时传入真实子进程，清除污染且隔离 session 凭证", { timeout: 10000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vc-agent-runtime-"));
  const engine = join(root, "fake-engine");
  const workspace = join(root, "workspace");
  const python = venvPython(engine);
  const snapshot = join(root, "child-env.json");
  const priorProject = process.env.uv_project;
  process.env.uv_project = "inherited-project-pollution";
  let host: AgentHost | undefined;
  try {
    mkdirSync(dirname(python), { recursive: true });
    // 以当前原生 Node 充当假 Python，只检查真实 execFile 边界，不需 Python/uv/LLM。
    copyFileSync(process.execPath, python);
    mkdirSync(join(engine, "tools"));
    writeFileSync(join(engine, "tools", "_operations.py"), `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(snapshot)}, JSON.stringify({
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(UV_|PATH$|VIDEOCLAW_|API_KEY$|GATEWAY|CANARY)/i.test(key))),
  arch: process.arch
}));
const operation = process.argv[process.argv.indexOf("--operation-id") + 1];
console.log(JSON.stringify({ operation_id: operation, status: "running", complete: false }));
`);
    const runtime: NodeJS.ProcessEnv = {
      [process.platform === "win32" ? "pAtH" : "PATH"]: dirname(python),
      UV_NO_SYNC: "1",
      UV_PYTHON: python,
      UV_PROJECT_ENVIRONMENT: join(engine, ".venv"),
      UV_PROJECT: undefined,
      UV_PYTHON_PREFERENCE: undefined,
      API_KEY: "session-api-canary",
      UV_INDEX_PASSWORD: "session-uv-password-canary",
      VIDEOCLAW_API_KEY: "session-videoclaw-api-canary",
      VIDEOCLAW_GATEWAY_URL: "https://session-gateway-canary.invalid",
      GATEWAY: "session-gateway-canary",
      CANARY: "session-unrelated-canary",
    };
    host = new AgentHost({
      emit: { sessionEvent: () => {}, sessionsChanged: () => {} },
      service: {
        newSessionLlmRoute: () => "minimax",
        llmRouteReadiness: async () => undefined,
        sessionAgentRuntime: async () => { throw new Error("不应调用 LLM"); },
      },
      loadSdk: async () => { throw new Error("不应加载 SDK"); },
      sessionsRoot: join(root, "sessions"),
      logger: createLogger({ level: "silent" }),
      engine: {
        workspaceRoot: () => workspace,
        currentEngine: () => ({ path: engine }),
        engineSessionEnv: () => runtime,
        assertProductionContract: () => {},
        isPackaged: false,
        projectBrief: () => "",
      },
      gatewaySettings: () => ({ gatewayUrl: "http://127.0.0.1:1", gatewayKey: "fake-authority" }),
      agentGatewayProxy: () => ({
        auxiliaryCredentials: () => ({ gatewayUrl: "http://127.0.0.1:1", gatewayKey: "dedicated-recovery-capability" }),
      }) as any,
      operationSweepMs: 0,
    });
    const meta = host.createSession({});
    const jobId = "job-runtime";
    mkdirSync(join(meta.cwd, "jobs", jobId), { recursive: true });
    const session = (host as any).sessions.get(meta.sessionId);
    host.commitBind(session, jobId, "test", false);
    session.meta.acceptedOperations = [{
      id: "12345678-1234-4123-8123-123456789abc",
      path: "/v1/model_call",
      sha256: "a".repeat(64),
      owner: { account_id: "b".repeat(64), gateway_url: "http://127.0.0.1:1", environment: "local", project_id: meta.clientId, client_job: jobId },
      cwd: meta.cwd,
      createdAt: Date.now(),
    }];
    const pending = host.collectAcceptedOperations();
    assert.equal(pending.length, 1, "必须运行真正的收集器入口");
    await Promise.all(pending);
    const child = JSON.parse(readFileSync(snapshot, "utf8"));
    assert.equal(child.arch, process.arch);
    assert.equal(child.env.UV_NO_SYNC, "1");
    assert.equal(child.env.UV_PYTHON, python);
    assert.equal(child.env.UV_PROJECT_ENVIRONMENT, join(engine, ".venv"));
    assert.equal(child.env.PATH, dirname(python));
    assert.equal(Object.keys(child.env).some((key) => key.toUpperCase() === "UV_PROJECT"), false);
    assert.equal(child.env.UV_PYTHON_PREFERENCE, undefined);
    assert.equal(child.env.API_KEY, undefined);
    assert.equal(child.env.UV_INDEX_PASSWORD, undefined);
    assert.equal(child.env.GATEWAY, undefined);
    assert.equal(child.env.CANARY, undefined);
    assert.equal(child.env.VIDEOCLAW_API_KEY, "dedicated-recovery-capability");
    assert.equal(child.env.VIDEOCLAW_GATEWAY_URL, "http://127.0.0.1:1");
    assert.equal(child.env.VIDEOCLAW_ENGINE, engine);
    assert.equal(child.env.VIDEOCLAW_WORKSPACE, meta.cwd);
  } finally {
    host?.closeAll();
    if (priorProject === undefined) delete process.env.uv_project;
    else process.env.uv_project = priorProject;
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("辅助环境无 engine 或 session 回调异常时仍回退 only-managed，且不泄露父进程密钥", () => {
  const source = { PATH: "fallback-path", UV_PYTHON_PREFERENCE: "system", API_KEY: "parent-canary", KEEP: "safe" };
  for (const callback of [undefined, () => { throw new Error("session unavailable"); }]) {
    const env = auxiliaryAgentEnv(callback, source);
    assert.equal(env.PATH, "fallback-path");
    assert.equal(env.UV_PYTHON_PREFERENCE, "only-managed");
    assert.equal(env.API_KEY, undefined);
    assert.equal(env.KEEP, "safe");
  }
});

test("辅助环境保留 UV undefined 删除标记，并覆盖 Windows 大小写变体", () => {
  const source = { Path: "inherited-path", uv_project: "polluted", uv_no_sync: "0" };
  const runtime = { PATH: "runtime-path", UV_PROJECT: undefined, UV_NO_SYNC: "1", UV_PYTHON_PREFERENCE: undefined };
  const env = auxiliaryAgentEnv(() => runtime, source);
  assert.equal(env.PATH, "runtime-path");
  assert.equal(env.UV_NO_SYNC, "1");
  assert.equal(env.UV_PROJECT, undefined);
  assert.equal(env.UV_PYTHON_PREFERENCE, undefined);
  if (process.platform === "win32") {
    assert.equal(Object.keys(env).some((key) => key.toUpperCase() === "UV_PROJECT"), false);
    assert.deepEqual(Object.keys(env).filter((key) => key.toUpperCase() === "PATH"), ["PATH"]);
    assert.deepEqual(Object.keys(env).filter((key) => key.toUpperCase() === "UV_NO_SYNC"), ["UV_NO_SYNC"]);
  }
  assert.equal(source.uv_project, "polluted", "不得修改输入环境");
  assert.equal(Object.hasOwn(runtime, "UV_PROJECT"), true);
});
