import { test } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensurePortableHookSettings } from "../src/main/engine/portable-hook-settings";
const root = "${VIDEOCLAW_ENGINE:-$CLAUDE_PROJECT_DIR}";
function fixture(t: any) {
  const engine = mkdtempSync(join(tmpdir(), "vc-hook-settings-"));
  mkdirSync(join(engine, ".claude")); t.after(() => rmSync(engine, { recursive: true, force: true }));
  const file = join(engine, ".claude/settings.json");
  const settings = { permissions: { deny: ["dangerous"] }, hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: `bash "${root}/.claude/hooks/preflight.sh"` }] }],
    PreToolUse: [{ matcher: "Bash|mcp__device__bash", hooks: [{ type: "command", command: `"${root}/.venv/bin/python" "${root}/.claude/hooks/production_guard.py"` }] }],
    Stop: [{ hooks: [{ type: "command", command: `"${root}/.venv/bin/python" "${root}/tools/qa_gate.py" --hook` }] }],
  }};
  writeFileSync(file, JSON.stringify(settings)); return { engine, file, settings };
}
test("Windows只更换已知canonical hook解释器路径且幂等，保留matcher和权限", (t) => {
  const f=fixture(t); assert.equal(ensurePortableHookSettings(f.engine,"win32"),2);
  const updated=JSON.parse(readFileSync(f.file,"utf8"));
  assert.match(updated.hooks.PreToolUse[0].hooks[0].command,/\.venv\/Scripts\/python\.exe/);
  assert.match(updated.hooks.Stop[0].hooks[0].command,/\.venv\/Scripts\/python\.exe/);
  assert.equal(updated.hooks.PreToolUse[0].matcher,"Bash|mcp__device__bash");
  assert.deepEqual(updated.permissions,f.settings.permissions); assert.deepEqual(updated.hooks.SessionStart,f.settings.hooks.SessionStart);
  const first=readFileSync(f.file); assert.equal(ensurePortableHookSettings(f.engine,"win32"),0); assert.deepEqual(readFileSync(f.file),first);
});
test("POSIX不改原版字节", (t)=>{const f=fixture(t),before=readFileSync(f.file);assert.equal(ensurePortableHookSettings(f.engine,"linux"),0);assert.deepEqual(readFileSync(f.file),before);});
test("不把自定义命令或其他matcher补成canonical授权",(t)=>{const f=fixture(t); f.settings.hooks.PreToolUse[0].matcher="Read";f.settings.hooks.Stop[0].hooks[0].command="custom-guard";writeFileSync(f.file,JSON.stringify(f.settings));const before=readFileSync(f.file);assert.equal(ensurePortableHookSettings(f.engine,"win32"),0);assert.deepEqual(readFileSync(f.file),before);});
test("已有settings硬链接拒绝写穿",(t)=>{const f=fixture(t);const copy=join(f.engine,"shared.json");linkSync(f.file,copy);const before=readFileSync(copy);assert.throws(()=>ensurePortableHookSettings(f.engine,"win32"),/独立普通文件/);assert.deepEqual(readFileSync(copy),before);});
test("缺settings不创建伪授权规则",(t)=>{const f=fixture(t);rmSync(f.file);assert.equal(ensurePortableHookSettings(f.engine,"win32"),0);});
