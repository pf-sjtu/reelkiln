// 本机验证（Node 24+ 原生 TypeScript 支持）：node tests/tour/local-tools.mjs <无密钥配置示例>
// 仅读取用户指定的 .env.example，不读取真实 .env；所有绑定放入临时沙箱。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { bindLocalTools, LOCAL_TOOL_ENV, toolFileExists } from "../../port/src/main/platform/local-tools.ts";

assert.ok(process.argv[2]?.endsWith(".env.example"), "只接受显式指定的 .env.example 示例，不读取真实 .env");
const env = parseEnv(readFileSync(process.argv[2], "utf8"));
const engine = mkdtempSync(join(tmpdir(), "reelkiln-local-tools-"));
try {
  bindLocalTools(engine, env, toolFileExists, process.platform);
  for (const [tool, key] of Object.entries(LOCAL_TOOL_ENV)) {
    if (!env[key] || !toolFileExists(env[key])) continue;
    const target = join(engine, "bin", process.platform === "win32" ? `${tool}.exe` : tool);
    const args = tool === "ffmpeg" || tool === "ffprobe" ? ["-version"] : ["--version"];
    const version = execFileSync(target, args, { encoding: "utf8", timeout: 5000 }).split(/\r?\n/)[0];
    assert.ok(version);
    const sourceStat = statSync(env[key]);
    const targetStat = statSync(target);
    console.log(JSON.stringify({ tool, version, hardLinked: sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino }));
  }
} finally { rmSync(engine, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
