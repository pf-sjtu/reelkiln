import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { REQUIRED_SESSION_CONTEXT_FILES } from "../src/main/engine/session-context.generated";
import { writeWorkspacePartial } from "../src/main/engine/workspace";
import { auditWorkspaceChannel } from "../src/main/engine/workspace-safety";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-integration-中文 空格-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const engine = join(root, "engine"), ws = join(root, "workspace"), outside = join(root, "outside");
  // 与既有session.test相同的最小上下文夹具；假tar摘要只用于离线契约测试，不是安装/生产认证。
  for (const rel of Object.values(REQUIRED_SESSION_CONTEXT_FILES)) {
    if (rel === ".videoclaw-build-sha256") continue;
    mkdirSync(dirname(join(engine, rel)), { recursive: true });
    cpSync(resolve("..", "engine", rel), join(engine, rel));
  }
  writeFileSync(join(engine, ".videoclaw-build-sha256"), createHash("sha256").update("workspace-unit-fixture").digest("hex") + "\n");
  mkdirSync(join(engine, "taste", "packs", "_starter"), { recursive: true });
  writeFileSync(join(engine, "taste", "packs", "_starter", "README.md"), "source seed");
  mkdirSync(ws); mkdirSync(outside); writeFileSync(join(outside, "sentinel"), "outside content");
  return { root, engine, ws, outside };
}
function makeLink(t: TestContext, target: string, link: string, directory: boolean) {
  try { symlinkSync(target, link, directory ? (process.platform === "win32" ? "junction" : "dir") : "file"); return true; }
  catch (error) { if (["EPERM", "EACCES", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) { t.skip("系统不允许创建此类链接"); return false; } throw error; }
}
test("工作区集成：合法上下文、频道审计、幂等和种子均完成，不再报notPorted", (t) => {
  const f = fixture(t);
  assert.deepEqual(writeWorkspacePartial(f.engine, f.ws), { notPorted: [] });
  assert.deepEqual(writeWorkspacePartial(f.engine, f.ws), { notPorted: [] });
  assert.equal(JSON.parse(readFileSync(join(f.ws, ".videoclaw/channel-workspace-claim.json"), "utf8")).channel, "prod");
  assert.equal(readFileSync(join(f.ws, "taste/packs/_starter/README.md"), "utf8"), "source seed");
  assert.equal(readFileSync(join(f.ws, ".claude/settings.json"), "utf8"), readFileSync(join(f.engine, ".claude/settings.json"), "utf8"));
  assert.match(readFileSync(join(f.ws, "CLAUDE.md"), "utf8"), /videoclaw-execution-contract:3/);
});
test("工作区集成：不把staging所有者重新认领为prod", (t) => {
  const f = fixture(t); auditWorkspaceChannel(f.ws, "staging");
  assert.throws(() => writeWorkspacePartial(f.engine, f.ws), /belongs to staging/);
  assert.equal(existsSync(join(f.ws, "jobs")), false);
});
for (const field of ["CLAUDE.md", ".claude/settings.json"]) {
  test("工作区集成：拒绝文件链接而不改外部内容：" + field, (t) => {
    const f = fixture(t); const target = join(f.ws, field); mkdirSync(dirname(target), { recursive: true });
    if (!makeLink(t, join(f.outside, "sentinel"), target, false)) return;
    assert.throws(() => writeWorkspacePartial(f.engine, f.ws), /must be a real file/);
    assert.equal(readFileSync(join(f.outside, "sentinel"), "utf8"), "outside content");
  });
}
test("工作区集成：根junction在创建任何外部子目录前拒绝", (t) => {
  const f = fixture(t); rmSync(f.ws, { recursive: true });
  if (!makeLink(t, f.outside, f.ws, true)) return;
  assert.throws(() => writeWorkspacePartial(f.engine, f.ws), /must be a real directory/);
  assert.deepEqual(readdirSync(f.outside), ["sentinel"]);
});
test("工作区集成：.claude目录junction不将settings写到外部", (t) => {
  const f = fixture(t); if (!makeLink(t, f.outside, join(f.ws, ".claude"), true)) return;
  assert.throws(() => writeWorkspacePartial(f.engine, f.ws), /must be a real directory/);
  assert.deepEqual(readdirSync(f.outside), ["sentinel"]);
});
test("工作区集成：不完整引擎先生成CLAUDE再报上下文错误，不提前检查settings链接", (t) => {
  const f = fixture(t); mkdirSync(join(f.ws, ".claude"));
  if (!makeLink(t, join(f.outside, "missing"), join(f.ws, ".claude/settings.json"), false)) return;
  const incomplete = join(f.root, "incomplete-engine"); mkdirSync(incomplete);
  assert.throws(() => writeWorkspacePartial(incomplete, f.ws), /installed engine cannot start a session/);
  assert.ok(existsSync(join(f.ws, "CLAUDE.md")));
  assert.match(readFileSync(join(f.ws, "CLAUDE.md"), "utf8"), /videoclaw-execution-contract:3/);
  assert.equal(existsSync(join(f.outside, "missing")), false);
});

test("工作区集成：原子替换CLAUDE/settings硬链接，不改外部共享inode", (t) => {
  const f = fixture(t); mkdirSync(join(f.ws, ".claude"));
  const note = join(f.outside, "notes.md"), settings = join(f.outside, "settings.json");
  writeFileSync(note, "# 用户笔记\n"); writeFileSync(settings, "outside settings");
  linkSync(note, join(f.ws, "CLAUDE.md")); linkSync(settings, join(f.ws, ".claude/settings.json"));
  assert.deepEqual(writeWorkspacePartial(f.engine, f.ws), { notPorted: [] });
  assert.equal(readFileSync(note, "utf8"), "# 用户笔记\n");
  assert.equal(readFileSync(settings, "utf8"), "outside settings");
  assert.match(readFileSync(join(f.ws, "CLAUDE.md"), "utf8"), /# 用户笔记/);
  assert.equal(readFileSync(join(f.ws, ".claude/settings.json"), "utf8"), readFileSync(join(f.engine, ".claude/settings.json"), "utf8"));
});
