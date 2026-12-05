// 构建后运行：node tests/tour/local-env-cli.mjs。仅在临时沙箱中写入测试 .env。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cli = join(repo, "port/dist/cli/port-cli.cjs");
assert.ok(existsSync(cli), "请先执行 pnpm --dir port run build");
const sandbox = mkdtempSync(join(tmpdir(), "reelkiln-cli-env-"));
try {
  const target = join(sandbox, "port/dist/cli/port-cli.cjs");
  mkdirSync(dirname(target), { recursive: true });
  cpSync(cli, target);
  writeFileSync(join(sandbox, ".env"), "MINIMAX_MODEL=本地配置模型\nMINIMAX_API_KEY=fixture-not-a-secret\n");
  const env = { ...process.env };
  delete env.MINIMAX_MODEL;
  delete env.MINIMAX_API_KEY;
  const run = (extra = {}) => JSON.parse(execFileSync(process.execPath, [target, "minimax-config"], {
    cwd: tmpdir(), env: { ...env, ...extra }, encoding: "utf8", timeout: 10000,
  }).trim());
  const loaded = run();
  assert.equal(loaded.minimax.model, "本地配置模型");
  const overridden = run({ MINIMAX_MODEL: "进程变量优先" });
  assert.equal(overridden.minimax.model, "进程变量优先");
  console.log("CLI dotenv 真实链路通过：与 cwd 无关，且进程环境优先。");
} finally { rmSync(sandbox, { recursive: true, force: true }); }
