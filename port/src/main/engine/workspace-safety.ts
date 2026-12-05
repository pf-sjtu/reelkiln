// 移植 app/out/main/index.js L3325–3538 的工作区认领和审计。
// 安全增强：逐级拒绝目录链接（含根的祖先）、识别悬空链接、校验文件父链；
// 保留普通文件硬链接可读语义。调用方写文件时仍须使用原子替换，避免改写共享 inode。
import { randomUUID } from "node:crypto";
import {
  closeSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

const AUDIT_SCHEMA = "videoclaw.workspace-channel-audit/v1";
const AUDIT_NAME = "channel-workspace-audit.json";
const CLAIM_SCHEMA = "videoclaw.workspace-channel-claim/v1";
const CLAIM_NAME = "channel-workspace-claim.json";

interface ChannelRecord {
  schema: string;
  channel: string;
  workspace: string;
  [key: string]: unknown;
}

// 原版仅验证三项 owner 字段，历史记录的时间和计数字段不假定存在或类型正确。
export interface WorkspaceChannelAudit extends ChannelRecord {
  schema: typeof AUDIT_SCHEMA;
  auditedAt?: unknown;
  removedSessionMarkers?: unknown;
}

export interface WorkspaceRootIdentity {
  lexical: string;
  real: string;
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

// 不使用 existsSync：悬空符号链接是已存在的对象，不能按缺失处理。
function optionalLstat(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

function pathIsWithin(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
}

function requireDirectory(path: string, label: string): void {
  const metadata = lstatSync(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory: ${path}`);
  }
}

export function workspaceRootIdentity(workspace: string): WorkspaceRootIdentity {
  const lexical = resolve(workspace);
  // 先逐级 lstat，再 realpath，避免把根链接或祖先 junction 洗成正常路径。
  let current = parse(lexical).root;
  requireDirectory(current, "workspace root");
  for (const part of relative(current, lexical).split(sep).filter(Boolean)) {
    current = join(current, part);
    requireDirectory(current, "workspace root");
  }
  return { lexical, real: realpathSync(lexical) };
}

function checkDirectoryChain(
  root: WorkspaceRootIdentity, directory: string, label: string, create: boolean,
): string {
  const lexical = resolve(directory);
  if (!pathIsWithin(root.lexical, lexical)) {
    throw new Error(`${label} escapes the channel workspace: ${directory}`);
  }
  let current = root.lexical;
  const suffix = relative(root.lexical, lexical);
  for (const part of suffix ? suffix.split(sep) : []) {
    current = join(current, part);
    if (create && !optionalLstat(current)) {
      try {
        mkdirSync(current);
      } catch (error) {
        // 同频道并发初始化可以复用刚创建的真目录，但仍须重新检查。
        if (!hasCode(error, "EEXIST")) throw error;
      }
    }
    requireDirectory(current, label);
    if (!pathIsWithin(root.real, realpathSync(current))) {
      throw new Error(`${label} resolves outside the channel workspace: ${current}`);
    }
  }
  return lexical;
}

export function assertRealWorkspaceDirectory(
  workspace: string, directory: string, label = "workspace directory",
): string {
  return checkDirectoryChain(workspaceRootIdentity(workspace), directory, label, false);
}

export function ensureRealWorkspaceDirectory(
  workspace: string, directory: string, label = "workspace directory",
): string {
  return checkDirectoryChain(workspaceRootIdentity(workspace), directory, label, true);
}

export function assertRealWorkspaceFile(
  workspace: string, file: string, label = "workspace file",
): string {
  const root = workspaceRootIdentity(workspace);
  const lexical = resolve(file);
  if (!pathIsWithin(root.lexical, lexical)) {
    throw new Error(`${label} escapes the channel workspace: ${file}`);
  }
  // 文件恰为根时应以“非文件”拒绝，而非检查根外的父目录。
  if (relative(root.lexical, lexical) !== "") {
    checkDirectoryChain(root, dirname(lexical), label, false);
  }
  const metadata = lstatSync(lexical);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label} must be a real file: ${file}`);
  }
  if (!pathIsWithin(root.real, realpathSync(lexical))) {
    throw new Error(`${label} resolves outside the channel workspace: ${file}`);
  }
  return lexical;
}

function readRecord(path: string, schema: string, label: string): ChannelRecord | undefined {
  try {
    const metadata = optionalLstat(path);
    if (!metadata) return undefined;
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error(`${label} must be a real file: ${path}`);
    }
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof value !== "object" || value === null || !("schema" in value)
      || value.schema !== schema || !("channel" in value) || typeof value.channel !== "string"
      || !("workspace" in value) || typeof value.workspace !== "string") {
      throw new Error(`${label} is malformed: ${path}`);
    }
    return value as ChannelRecord;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(label)) throw error;
    throw new Error(`${label} is unreadable: ${path}`);
  }
}

function validateOwner(record: ChannelRecord, workspace: string, channel: string): void {
  if (record.workspace !== workspace || record.channel !== channel) {
    throw new Error(`workspace ${workspace} belongs to ${record.channel}, not ${channel}`);
  }
}

function completedAudit(path: string, workspace: string, channel: string): WorkspaceChannelAudit | undefined {
  const audit = readRecord(path, AUDIT_SCHEMA, "workspace channel audit");
  if (audit) validateOwner(audit, workspace, channel);
  return audit as WorkspaceChannelAudit | undefined;
}

// wx 独占创建临时文件，硬链接发布提供不覆盖 owner 的 first-writer 语义。
// fd 创建成功后即进入清理保护，写入失败也不泄漏临时文件；不删除陌生锁。
function publishRecord<T extends ChannelRecord>(
  controlDir: string, name: string, record: T, readWinner: () => T | undefined, label: string,
): T {
  const path = join(controlDir, name);
  const temporary = join(controlDir, `.${name}.${process.pid}.${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temporary, path);
      return record;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const winner = readWinner();
      if (!winner) throw new Error(`${label} disappeared: ${path}`);
      return winner;
    }
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}

function claimWorkspaceChannel(workspace: string, channel: string): ChannelRecord {
  const controlDir = ensureRealWorkspaceDirectory(workspace, join(workspace, ".videoclaw"), "workspace control path");
  const claimPath = join(controlDir, CLAIM_NAME);
  const claim: ChannelRecord = { schema: CLAIM_SCHEMA, channel, workspace, claimedAt: new Date().toISOString() };
  return publishRecord(controlDir, CLAIM_NAME, claim, () => {
    const owner = readRecord(claimPath, CLAIM_SCHEMA, "workspace channel claim");
    if (owner) validateOwner(owner, workspace, channel);
    return owner;
  }, "workspace channel claim");
}

export function auditWorkspaceChannel(workspace: string, channel = "prod"): WorkspaceChannelAudit {
  workspaceRootIdentity(workspace);
  const controlDir = join(workspace, ".videoclaw");
  if (optionalLstat(controlDir)) {
    assertRealWorkspaceDirectory(workspace, controlDir, "workspace control path");
  }
  const auditPath = join(controlDir, AUDIT_NAME);
  const prior = completedAudit(auditPath, workspace, channel);
  if (prior) {
    claimWorkspaceChannel(workspace, channel);
    return prior;
  }
  claimWorkspaceChannel(workspace, channel);
  const completedAfterClaim = completedAudit(auditPath, workspace, channel);
  if (completedAfterClaim) return completedAfterClaim;

  const markersDir = join(controlDir, "session-markers");
  let removedSessionMarkers = 0;
  const markers = optionalLstat(markersDir);
  if (markers) {
    try {
      // 遗留 marker 链接只删除链接自身，不读取或清理其目标。
      removedSessionMarkers = markers.isDirectory() && !markers.isSymbolicLink() ? readdirSync(markersDir).length : 1;
      // Windows 的 rmSync(force) 可能静默保留悬空目录链接，显式 unlink。
      if (markers.isSymbolicLink()) unlinkSync(markersDir);
      else rmSync(markersDir, { recursive: true, force: true });
    } catch (error) {
      const completedByContender = completedAudit(auditPath, workspace, channel);
      if (completedByContender) return completedByContender;
      if (hasCode(error, "ENOENT")) removedSessionMarkers = 0;
      else throw new Error(`could not audit legacy session markers in ${workspace}`);
    }
  }
  const audit: WorkspaceChannelAudit = {
    schema: AUDIT_SCHEMA, channel, workspace, auditedAt: new Date().toISOString(), removedSessionMarkers,
  };
  ensureRealWorkspaceDirectory(workspace, controlDir, "workspace control path");
  const completedByContender = completedAudit(auditPath, workspace, channel);
  if (completedByContender) return completedByContender;
  return publishRecord(controlDir, AUDIT_NAME, audit,
    () => completedAudit(auditPath, workspace, channel), "workspace channel audit");
}
