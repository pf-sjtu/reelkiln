# port/ — Windows port scaffold of the original macOS app (0.0.40)

Faithful (not redesigned) cross-platform port of the Electron shell. See
`../docs/07-windows-port-plan.md` for the full plan (Chinese).

本机工具复用：开发版 Electron 与 CLI 自动读取仓库根目录 `.env`（见 `../.env.example`）。配置路径为空或不存在时回退既有安装；引擎通过硬链接复用外部工具，跨盘不支持时才复制。Codex/SDK 版本检查默认非严格，隔离和包身份检查保留。配置与端口侧测试见 [本机工具复用](../docs/44-local-tools-and-arm64.md)，Python 依赖实测、剩余缺口及验证边界见 [Windows ARM64 兼容状态](../docs/win-arm64.md)；部分包通过不等于原生引擎全链路通过。使用 pnpm 时直接依赖已补齐，不依赖 npm 扁平化。

```bash
cd port
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install   # box/CI: no Electron binary needed to build
npm run build      # gen IPC contract → tsc --noEmit → esbuild (dist/)
npm test           # node:test — platform layer, IPC table vs app/out, preload fidelity, main IPC
# On Windows (with the Electron binary installed by a plain `npm install`):
npm run start      # electron .  → Settings page (LLM route selector) + Debug tab (184 window.videoclaw methods)
# Installable app (docs/18): Linux verified, Windows/macOS config only
npm run agent-sdk:install   # optional: package.mjs stages the pinned Claude Agent SDK on demand
npm run package:linux       # → release/Videoclaw-Port-<v>-linux-x86_64.AppImage + -linux-amd64.deb
npm run package:smoke -- release/*.AppImage release/*.deb   # launch smoke (xvfb) [--live: 1 real agent turn]
# Agent tab (docs/19): a real agent turn FROM THE UI — see docs/19 §6 (VIDEOCLAW_PORT_SMOKE_AGENT / _AGENT_STOP drive it headless)
```

| Path | What |
|---|---|
| `tools/gen-ipc-contract.mjs` | generator: `artifacts/manifests/ipc-channels.json` + `tools/ipc-verified-shapes.json` + `tools/bridge-order.json` → `src/shared/ipc-contract.ts`, `src/preload/bridge.generated.ts` |
| `src/shared/ipc-contract.ts` | GENERATED typed contract (184 channels, 157 invoke / 3 send / 23 push / 1 unused) |
| `src/preload/` | contextBridge `window.videoclaw`, generated member-for-member from the original |
| `src/main/index.ts` | BrowserWindow + IPC registration (original pattern), fake backend |
| `src/main/fake-backend.ts` | QA-fixture-derived fake (qaFixtures-E0ox5qGv.js), rest = logged stubs |
| `src/main/platform/` | macOS→Windows platform abstraction (tested) |
| `src/renderer/` | Settings page (PORT-NEW LLM route selector + About this build, docs/18 §5) + Agent tab (PORT-NEW minimal chat: input / Send / Stop / streamed transcript over the original `session:*` IPC, docs/19) + Debug/IPC smoke tab |
| `src/main/agent/` | PORT-NEW minimal AgentHost (docs/19): session lifecycle (create / streaming-input `query()` per video / Stop / route-switch teardown / 1-turn gate) + glue onto the original `session:create`/`send`/`interrupt`/`list` handlers and `session:event`/`session:changed` pushes |
| `tools/packaging-config.mjs`, `tools/package.mjs`, `tools/packaged-smoke.mjs` | PORT-NEW electron-builder config (pure, tested), packaging driver (stages the Claude Agent SDK per target → `resources/claude-agent-sdk`), packaged-app launch smoke (docs/18) |
| `src/main/llm/` | PORT-NEW generic custom-LLM provider framework (docs/15; MiniMax = built-in preset, docs/14): zod-validated providers config, anthropic-messages / openai-chat-completions / openai-responses, x-api-key / bearer / custom-header auth, per-provider gate + retry policy, redacting logger; sanitizedAgentEnv/resolveHelperCreds/anthropicMessages ports |
| `src/main/models-dev/` | PORT-NEW models.dev catalog → SQLite (node:sqlite) sync + metadata lookup (docs/15); CLI `models-sync` / `models-list` / `models-show` / `llm-model-info` |
