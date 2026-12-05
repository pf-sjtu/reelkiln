import assert from "node:assert/strict";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import {
  assertRealWorkspaceDirectory, assertRealWorkspaceFile, auditWorkspaceChannel,
  ensureRealWorkspaceDirectory, workspaceRootIdentity,
} from "../src/main/engine/workspace-safety";
import type { WorkspaceChannelAudit } from "../src/main/engine/workspace-safety";

const CLAIM = "channel-workspace-claim.json";
const AUDIT = "channel-workspace-audit.json";
const schemaFor = (name: string): string => `videoclaw.workspace-channel-${name === CLAIM ? "claim" : "audit"}/v1`;

function fixture(t: TestContext): { base: string; workspace: string; outside: string; control: string } {
  // 真实临时文件系统，根路径同时覆盖中文和空格；不访问任何用户工作区。
  const base = realpathSync(mkdtempSync(join(tmpdir(), "reelkiln 安全测试 ")));
  const workspace = join(base, "工作 区");
  const outside = join(base, "工作 区-外部");
  mkdirSync(workspace);
  mkdirSync(outside);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, workspace, outside, control: join(workspace, ".videoclaw") };
}

function seed(control: string, name: string, workspace: string, channel = "prod", extra: object = {}): void {
  mkdirSync(control, { recursive: true });
  writeFileSync(join(control, name), JSON.stringify({ schema: schemaFor(name), channel, workspace, ...extra }));
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function noTemporary(control: string): void {
  assert.deepEqual(readdirSync(control).filter(name => name.endsWith(".tmp")), []);
}

function makeLink(t: TestContext, target: string, path: string, type: "file" | "dir" | "junction"): boolean {
  try {
    symlinkSync(target, path, type);
    assert.equal(lstatSync(path).isSymbolicLink(), true);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(code ?? "")) {
      t.skip(`当前文件系统/权限不支持 ${type} 链接：${code}`);
      return false;
    }
    throw error;
  }
}

interface ContenderResult {
  ok: boolean;
  audit?: WorkspaceChannelAudit;
  error?: string;
}

function contender(workspace: string, channel: string): Promise<ContenderResult> {
  return new Promise((resolveResult, reject) => {
    const worker = new Worker(__filename, { workerData: { workspaceSafety: true, workspace, channel } });
    worker.once("message", (value: ContenderResult) => resolveResult(value));
    worker.once("error", reject);
    worker.once("exit", code => { if (code !== 0) reject(new Error(`认领线程退出：${code}`)); });
  });
}

if (!isMainThread && workerData?.workspaceSafety === true) {
  try {
    parentPort!.postMessage({ ok: true, audit: auditWorkspaceChannel(workerData.workspace, workerData.channel) });
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
} else {
  test("首认领默认 prod，写入原版 schema，重复调用复用记录且清理原子临时文件", t => {
    const { workspace, control } = fixture(t);
    const audit = auditWorkspaceChannel(workspace);
    assert.equal(audit.schema, schemaFor(AUDIT));
    assert.equal(audit.channel, "prod");
    assert.equal(audit.workspace, workspace);
    assert.equal(audit.removedSessionMarkers, 0);
    assert.equal(typeof audit.auditedAt, "string");
    const claimPath = join(control, CLAIM);
    const claimText = readFileSync(claimPath, "utf8");
    assert.equal(readJson(claimPath).schema, schemaFor(CLAIM));
    assert.equal(typeof readJson(claimPath).claimedAt, "string");
    assert.deepEqual(auditWorkspaceChannel(workspace), audit);
    assert.equal(readFileSync(claimPath, "utf8"), claimText);
    noTemporary(control);
  });

  test("同频道认领没有审计时可以恢复；已有审计没有认领时补回同频道认领", t => {
    const { workspace, control } = fixture(t);
    seed(control, CLAIM, workspace, "staging", { claimedAt: "保留" });
    const claim = readFileSync(join(control, CLAIM), "utf8");
    const audit = auditWorkspaceChannel(workspace, "staging");
    assert.equal(audit.channel, "staging");
    assert.equal(readFileSync(join(control, CLAIM), "utf8"), claim);
    rmSync(join(control, CLAIM));
    assert.deepEqual(auditWorkspaceChannel(workspace, "staging"), audit);
    assert.equal(readJson(join(control, CLAIM)).channel, "staging");
    noTemporary(control);
  });

  for (const name of [CLAIM, AUDIT]) {
    for (const wrong of ["channel", "workspace"] as const) {
      test(`${name} 的 ${wrong} 不符时拒绝，不偷偷把 staging 认作 prod`, t => {
        const { workspace, control } = fixture(t);
        seed(control, name, wrong === "workspace" ? `${workspace}-未知` : workspace,
          wrong === "channel" ? "staging" : "prod");
        const path = join(control, name);
        const before = readFileSync(path, "utf8");
        const marker = join(control, "session-markers");
        mkdirSync(marker);
        writeFileSync(join(marker, "保留"), "unchanged");
        assert.throws(() => auditWorkspaceChannel(workspace), /belongs to/);
        assert.equal(readFileSync(path, "utf8"), before);
        assert.equal(readFileSync(join(marker, "保留"), "utf8"), "unchanged");
        assert.equal(existsSync(join(control, name === CLAIM ? AUDIT : CLAIM)), false);
        noTemporary(control);
      });
    }
    for (const malformed of ["{", "null", "{}", '{"schema":"wrong","channel":"prod","workspace":"x"}']) {
      test(`${name} 拒绝不合法记录 ${malformed}`, t => {
        const { workspace, control } = fixture(t);
        mkdirSync(control);
        writeFileSync(join(control, name), malformed);
        assert.throws(() => auditWorkspaceChannel(workspace), /workspace channel (claim|audit) is (malformed|unreadable)/);
        assert.equal(readFileSync(join(control, name), "utf8"), malformed);
        noTemporary(control);
      });
    }
    test(`${name} 拒绝目录伪装的记录`, t => {
      const { workspace, control } = fixture(t);
      mkdirSync(join(control, name), { recursive: true });
      assert.throws(() => auditWorkspaceChannel(workspace), /must be a real file/);
      noTemporary(control);
    });
    for (const dangling of [false, true]) {
      test(`${name} 拒绝${dangling ? "悬空" : "已有目标"}的记录链接`, t => {
        const { workspace, control, outside } = fixture(t);
        mkdirSync(control);
        const target = join(outside, "外部记录.json");
        if (!dangling) writeFileSync(target, JSON.stringify({ schema: schemaFor(name), channel: "prod", workspace }));
        if (!makeLink(t, target, join(control, name), "file")) return;
        assert.throws(() => auditWorkspaceChannel(workspace), /must be a real file/);
        assert.equal(lstatSync(join(control, name)).isSymbolicLink(), true);
        assert.equal(existsSync(target), !dangling);
        noTemporary(control);
      });
    }
  }

  test("历史 audit 只验证原版三项 owner 字段，已完成审计不再清 marker", t => {
    const { workspace, control } = fixture(t);
    seed(control, AUDIT, workspace);
    const markers = join(control, "session-markers");
    mkdirSync(markers);
    writeFileSync(join(markers, "保留"), "marker");
    assert.deepEqual(auditWorkspaceChannel(workspace), { schema: schemaFor(AUDIT), channel: "prod", workspace });
    assert.equal(existsSync(markers), true);
  });

  for (const kind of ["directory", "file"] as const) {
    test(`清理遗留 marker ${kind}，计数保持原版语义`, t => {
      const { workspace, control } = fixture(t);
      mkdirSync(control);
      const markers = join(control, "session-markers");
      if (kind === "directory") {
        mkdirSync(markers);
        writeFileSync(join(markers, "a"), "a");
        mkdirSync(join(markers, "nested"));
        writeFileSync(join(markers, "nested", "child"), "child");
      } else writeFileSync(markers, "old marker");
      assert.equal(auditWorkspaceChannel(workspace).removedSessionMarkers, kind === "directory" ? 2 : 1);
      assert.equal(existsSync(markers), false);
      noTemporary(control);
    });
  }

  for (const dangling of [false, true]) {
    test(`遗留 marker ${dangling ? "悬空" : "目录"}链接仅删除自身，不清外部目标`, t => {
      const { workspace, control, outside } = fixture(t);
      mkdirSync(control);
      const target = dangling ? join(outside, "missing") : outside;
      writeFileSync(join(outside, "keep"), "keep");
      const markers = join(control, "session-markers");
      if (!makeLink(t, target, markers, "dir")) return;
      assert.equal(auditWorkspaceChannel(workspace).removedSessionMarkers, 1);
      assert.throws(() => lstatSync(markers), { code: "ENOENT" });
      assert.equal(readFileSync(join(outside, "keep"), "utf8"), "keep");
    });
  }

  test("保留陌生临时锁，失败认领仅清理自己的临时文件", t => {
    const { workspace, control } = fixture(t);
    seed(control, CLAIM, workspace, "staging");
    const lock = join(control, ".stranger.tmp");
    writeFileSync(lock, "不可删除");
    assert.throws(() => auditWorkspaceChannel(workspace), /belongs to/);
    assert.deepEqual(readdirSync(control).sort(), [".stranger.tmp", CLAIM].sort());
    assert.equal(readFileSync(lock, "utf8"), "不可删除");
  });

  test("正常根、逐级目录及普通文件可通过，允许只读硬链接 source", t => {
    const { workspace, outside } = fixture(t);
    assert.deepEqual(workspaceRootIdentity(workspace), { lexical: resolve(workspace), real: realpathSync(workspace) });
    assert.equal(assertRealWorkspaceDirectory(workspace, workspace), workspace);
    assert.equal(ensureRealWorkspaceDirectory(workspace, workspace), workspace);
    const nested = join(workspace, "taste", "packs", "中文 目录");
    assert.equal(ensureRealWorkspaceDirectory(workspace, nested), nested);
    assert.equal(assertRealWorkspaceDirectory(workspace, nested), nested);
    const source = join(outside, "source.txt");
    const file = join(nested, "source.txt");
    writeFileSync(source, "只读共享 inode");
    linkSync(source, file);
    assert.equal(assertRealWorkspaceFile(workspace, file), file);
    assert.equal(readFileSync(file, "utf8"), "只读共享 inode");
  });

  test("拒绝 ../、同前缀邻居、缺失路径和非目录；文件 API 拒绝根与目录", t => {
    const { workspace, outside } = fixture(t);
    writeFileSync(join(workspace, "plain"), "plain");
    for (const directory of [join(workspace, "..", "escape"), outside]) {
      assert.throws(() => assertRealWorkspaceDirectory(workspace, directory), /escapes/);
      assert.throws(() => ensureRealWorkspaceDirectory(workspace, directory), /escapes/);
      assert.throws(() => assertRealWorkspaceFile(workspace, join(directory, "file")), /escapes/);
    }
    assert.throws(() => assertRealWorkspaceDirectory(workspace, join(workspace, "missing")), { code: "ENOENT" });
    assert.throws(() => assertRealWorkspaceFile(workspace, join(workspace, "missing")), { code: "ENOENT" });
    assert.throws(() => assertRealWorkspaceDirectory(workspace, join(workspace, "plain")), /real directory/);
    assert.throws(() => ensureRealWorkspaceDirectory(workspace, join(workspace, "plain", "child")), /real directory/);
    assert.throws(() => assertRealWorkspaceFile(workspace, workspace), /real file/);
    assert.throws(() => workspaceRootIdentity(join(workspace, "plain")), /real directory/);
    assert.throws(() => workspaceRootIdentity(join(workspace, "missing")), { code: "ENOENT" });
    assert.equal(existsSync(join(outside, "file")), false);
  });

  for (const type of ["dir", "junction"] as const) {
    const options = { skip: type === "junction" && process.platform !== "win32" ? "Windows junction 专项仅在 Windows 运行" : false };
    test(`${type} 根和根的祖先链接均拒绝（先 lstat 后 realpath）`, options, t => {
      const { workspace, base, outside } = fixture(t);
      const linkedRoot = join(base, "linked root");
      if (!makeLink(t, workspace, linkedRoot, type)) return;
      assert.throws(() => workspaceRootIdentity(linkedRoot), /real directory/);
      assert.throws(() => auditWorkspaceChannel(linkedRoot), /real directory/);
      const ancestor = join(base, "linked ancestor");
      mkdirSync(join(outside, "root"));
      if (!makeLink(t, outside, ancestor, type)) return;
      assert.throws(() => workspaceRootIdentity(join(ancestor, "root")), /real directory/);
      assert.equal(existsSync(join(workspace, ".videoclaw")), false);
    });
    for (const targetKind of ["inside", "outside", "dangling"] as const) {
      test(`${type} ${targetKind} 目标及文件父链拒绝，ensure 不向外部写入`, options, t => {
        const { workspace, outside } = fixture(t);
        const inside = join(workspace, "real");
        mkdirSync(inside);
        writeFileSync(join(inside, "file"), "inside");
        writeFileSync(join(outside, "file"), "outside");
        const target = targetKind === "inside" ? inside : targetKind === "outside" ? outside : join(outside, "missing");
        const link = join(workspace, "linked");
        if (!makeLink(t, target, link, type)) return;
        assert.throws(() => assertRealWorkspaceDirectory(workspace, link), /real directory/);
        assert.throws(() => assertRealWorkspaceDirectory(workspace, join(link, "child")), /real directory/);
        assert.throws(() => ensureRealWorkspaceDirectory(workspace, join(link, "created")), /real directory/);
        assert.throws(() => assertRealWorkspaceFile(workspace, join(link, "file")), /real directory/);
        assert.equal(existsSync(join(target, "created")), false);
        assert.equal(lstatSync(link).isSymbolicLink(), true);
      });
    }
    test(`${type} marker 仅删除自身并保留外部文件`, options, t => {
      const { workspace, outside, control } = fixture(t);
      mkdirSync(control);
      writeFileSync(join(outside, "keep"), "keep");
      const markers = join(control, "session-markers");
      if (!makeLink(t, outside, markers, type)) return;
      assert.equal(auditWorkspaceChannel(workspace).removedSessionMarkers, 1);
      assert.throws(() => lstatSync(markers), { code: "ENOENT" });
      assert.equal(readFileSync(join(outside, "keep"), "utf8"), "keep");
    });
    test(`${type} control 目录拒绝，外部不产生 claim/audit`, options, t => {
      const { workspace, outside, control } = fixture(t);
      if (!makeLink(t, outside, control, type)) return;
      assert.throws(() => auditWorkspaceChannel(workspace), /real directory/);
      assert.deepEqual(readdirSync(outside), []);
    });
  }

  test("control 普通文件或悬空目录链接均拒绝，不作为不存在处理", t => {
    const { workspace, outside, control } = fixture(t);
    writeFileSync(control, "keep");
    assert.throws(() => auditWorkspaceChannel(workspace), /real directory/);
    assert.equal(readFileSync(control, "utf8"), "keep");
    rmSync(control);
    if (!makeLink(t, join(outside, "missing"), control, "dir")) return;
    assert.throws(() => auditWorkspaceChannel(workspace), /real directory/);
    assert.equal(lstatSync(control).isSymbolicLink(), true);
  });

  test("悬空根链接拒绝，不生成真正根或认领记录", t => {
    const { base, outside } = fixture(t);
    const root = join(base, "dangling root");
    const missing = join(outside, "missing");
    if (!makeLink(t, missing, root, "dir")) return;
    assert.throws(() => workspaceRootIdentity(root), /real directory/);
    assert.throws(() => auditWorkspaceChannel(root), /real directory/);
    assert.equal(existsSync(missing), false);
  });

  for (const dangling of [false, true]) {
    test(`文件 API 拒绝${dangling ? "悬空" : "普通"}文件符号链接`, t => {
      const { workspace, outside } = fixture(t);
      const target = join(outside, "target.txt");
      if (!dangling) writeFileSync(target, "keep");
      const link = join(workspace, "file.txt");
      if (!makeLink(t, target, link, "file")) return;
      assert.throws(() => assertRealWorkspaceFile(workspace, link), /real file/);
      assert.equal(existsSync(target), !dangling);
    });
  }

  test("并发同频道认领均复用先写者 claim/audit，结果相同且无临时文件", { timeout: 15000 }, async t => {
    const { workspace, control } = fixture(t);
    mkdirSync(join(control, "session-markers"), { recursive: true });
    writeFileSync(join(control, "session-markers", "old"), "legacy");
    const results = await Promise.all(Array.from({ length: 6 }, () => contender(workspace, "staging")));
    assert.equal(results.every(result => result.ok), true, JSON.stringify(results));
    for (const result of results) assert.deepEqual(result.audit, results[0].audit);
    assert.equal(readJson(join(control, CLAIM)).channel, "staging");
    assert.equal(existsSync(join(control, "session-markers")), false);
    assert.ok([0, 1].includes(results[0].audit!.removedSessionMarkers as number));
    assert.deepEqual(readJson(join(control, AUDIT)), results[0].audit);
    noTemporary(control);
  });

  test("并发跨频道只有先写者频道成功，失败者不改 owner", { timeout: 15000 }, async t => {
    const { workspace, control } = fixture(t);
    const channels = ["prod", "staging", "prod", "staging", "prod", "staging"];
    const results = await Promise.all(channels.map(channel => contender(workspace, channel)));
    const owner = readJson(join(control, CLAIM)).channel;
    assert.ok(owner === "prod" || owner === "staging");
    for (let i = 0; i < results.length; i++) {
      assert.equal(results[i].ok, channels[i] === owner, JSON.stringify(results));
      if (!results[i].ok) assert.match(results[i].error!, /belongs to/);
    }
    assert.equal(readJson(join(control, AUDIT)).channel, owner);
    noTemporary(control);
  });
}
