// writeWorkspace（原版L9650–9689）及频道初始化；保留历史导出名以兼容调用方。
// 现已接上所有权审计和真实目录/文件守卫。写入采用原子替换，不改写硬链接的外部inode。
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { migrateWorkspaceClaudeMd, workspaceClaudeMd } from "../agent/session-assembly.generated";
import { validateEngineSessionContext } from "./session-context.generated";
import { assertRealWorkspaceDirectory, assertRealWorkspaceFile, auditWorkspaceChannel, ensureRealWorkspaceDirectory } from "./workspace-safety";

export const WORKSPACE_DIRS = ["jobs", "assets", "incoming", "taste", join("taste", "packs"), ".claude"];

function existingFile(workspace: string, file: string) {
  const metadata = lstatSync(file, { throwIfNoEntry: false });
  if (metadata) assertRealWorkspaceFile(workspace, file);
  return metadata;
}
function atomicFile(workspace: string, target: string, contents: string | Buffer, defaultMode = 0o600): void {
  const parent = dirname(target);
  assertRealWorkspaceDirectory(workspace, parent);
  const metadata = existingFile(workspace, target);
  const temporary = join(parent, `.${target.slice(parent.length + 1)}.${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temporary, "wx", metadata ? metadata.mode & 0o777 : defaultMode);
    created = true;
    try { writeFileSync(fd, contents); } finally { closeSync(fd); }
    assertRealWorkspaceDirectory(workspace, parent);
    existingFile(workspace, target);
    renameSync(temporary, target);
  } finally { if (created) rmSync(temporary, { force: true }); }
}

export function writeWorkspacePartial(enginePath: string, ws: string): { notPorted: string[] } {
  const workspace = resolve(ws);
  // 从真实盘根逐级创建，不能先mkdir(recursive)穿过既有junction，再检查根。
  ensureRealWorkspaceDirectory(parse(workspace).root, workspace, "workspace root");
  auditWorkspaceChannel(workspace, "prod");
  for (const d of WORKSPACE_DIRS) ensureRealWorkspaceDirectory(workspace, join(workspace, d));
  const claudeMd = join(workspace, "CLAUDE.md");
  const settings = join(workspace, ".claude", "settings.json");
  existingFile(workspace, claudeMd);
  for (const pack of ["_starter", "_default"]) {
    const dst = join(workspace, "taste", "packs", pack);
    if (lstatSync(dst, { throwIfNoEntry: false })) { assertRealWorkspaceDirectory(workspace, dst); continue; }
    const src = join(enginePath, "taste", "packs", pack);
    if (!existsSync(src)) continue;
    ensureRealWorkspaceDirectory(workspace, dst);
    for (const f of readdirSync(src)) if (statSync(join(src, f)).isFile()) atomicFile(workspace, join(dst, f), readFileSync(join(src, f)), 0o666);
  }
  if (lstatSync(claudeMd, { throwIfNoEntry: false })) {
    const existing = readFileSync(claudeMd, "utf8");
    const migrated = migrateWorkspaceClaudeMd(existing);
    if (migrated !== existing) atomicFile(workspace, claudeMd, migrated, 0o666);
  } else atomicFile(workspace, claudeMd, workspaceClaudeMd(), 0o666);
  // 与原版保持相同顺序：上下文契约通过后才复制实际settings。
  validateEngineSessionContext(enginePath);
  atomicFile(workspace, settings, readFileSync(join(enginePath, ".claude", "settings.json")));
  return { notPorted: [] };
}
