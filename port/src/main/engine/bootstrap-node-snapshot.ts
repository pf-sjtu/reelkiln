import { createHash } from "node:crypto";
import {
  constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep, win32 } from "node:path";

type FileRecord = { path: string; sha256: string; machine?: number };
type TreeEntry = { path: string; directory: boolean };
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const missing = (error: unknown) => object(error) && error.code === "ENOENT";
function fail(message: string): never { throw new Error(`bootstrap Node 快照：${message}`); }

function infoAt(path: string) {
  try { return lstatSync(path); } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function safePath(path: string): string[] {
  if (isAbsolute(path) || win32.isAbsolute(path) || path.includes("\\")) fail(`路径非法：${path}`);
  const parts = path.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || /[<>:"|?*~\x00-\x1f\x7f]/.test(part)
      || /[. ]$/.test(part) || part.normalize("NFC") !== part
      || /^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) {
      fail(`Windows 路径/保留名/别名非法：${path}`);
    }
  }
  return parts;
}

/** 拒绝目录链上的 symlink/junction，而不是仅检查最终文件。 */
function plainDirectoryChain(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const part of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = lstatSync(current);
    if (info.isSymbolicLink() || !info.isDirectory()) fail(`目录不是非链接普通目录：${current}`);
  }
}

function contained(root: string, path: string): void {
  const rel = relative(realpathSync(root), realpathSync(path));
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) fail(`路径越界：${path}`);
}

function peMachine(bytes: Buffer, name: string): number | undefined {
  if (bytes.length < 2 || bytes.toString("ascii", 0, 2) !== "MZ") return undefined;
  if (bytes.length < 64) fail(`PE 头损坏：${name}`);
  const offset = bytes.readUInt32LE(0x3c);
  if (offset < 64 || offset + 6 > bytes.length || bytes.toString("ascii", offset, offset + 4) !== "PE\0\0") {
    fail(`PE 头损坏：${name}`);
  }
  return bytes.readUInt16LE(offset + 4);
}

function verifyFile(path: string, record: FileRecord, machine: number, independent: boolean): void {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile() || (independent && info.nlink !== 1)) {
    fail(`文件不是${independent ? "独占的" : ""}非链接普通文件：${record.path}`);
  }
  const bytes = readFileSync(path);
  if (digest(bytes) !== record.sha256) fail(`SHA256 不符：${record.path}`);
  const actualMachine = peMachine(bytes, record.path);
  if (record.machine !== undefined || /\.(exe|dll|node)$/i.test(record.path) || actualMachine !== undefined) {
    if (actualMachine !== machine || (record.machine !== undefined && actualMachine !== record.machine)) {
      fail(`PE Machine 与 targetId/记录不符：${record.path}`);
    }
  }
}

/** 返回目录中的精确名称，避免在大小写不敏感文件系统上接受另一个拼写。 */
function exactChild(parent: string, name: string, names: Map<string, string[]>): string {
  let children = names.get(parent);
  if (!children) { children = readdirSync(parent); names.set(parent, children); }
  const matches = children.filter(child => child.toLowerCase() === name.toLowerCase());
  if (matches.length !== 1 || matches[0] !== name) fail(`源路径丢失或存在大小写别名：${join(parent, name)}`);
  return join(parent, name);
}

function verifyTarget(root: string, files: FileRecord[], tree: Map<string, TreeEntry>, machine: number): void {
  const rootInfo = lstatSync(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) fail(`已有目标不是非链接目录：${root}`);
  const seen = new Set<string>();
  const walk = (parent: string, prefix: string) => {
    for (const name of readdirSync(parent)) {
      const path = prefix ? `${prefix}/${name}` : name;
      safePath(path);
      const key = path.toLowerCase();
      const expected = tree.get(key);
      if (!expected || expected.path !== path || seen.has(key)) fail(`目标有未跟踪项或大小写别名：${path}`);
      seen.add(key);
      const absolute = join(parent, name);
      const info = lstatSync(absolute);
      if (info.isSymbolicLink() || (expected.directory ? !info.isDirectory() : !info.isFile())) {
        fail(`目标链接或目录/文件冲突：${path}`);
      }
      contained(root, absolute);
      if (expected.directory) walk(absolute, path);
    }
  };
  walk(root, "");
  if (seen.size !== tree.size) fail("已有目标缺少清单文件或目录");
  for (const file of files) verifyFile(join(root, ...file.path.split("/")), file, machine, true);
}

/**
 * 将 schemaVersion=1 清单的 node/ 子树复制到 engineDirectory/.port-node，返回该目录。
 * 无清单或无 Node 记录返回 undefined；不修改 PATH，不执行 Node/npm，不读取环境配置。
 * 已有目标必须精确匹配当前清单（包括无额外目录/文件），只读验证后返回；不修复/合并/覆盖。
 * 调用方应只对 Windows 的新引擎安装调用。来源 SHA256 仅用于完整性，不代表安全或许可审批。
 */
export function copyBootstrapNodeSnapshot(bootstrapRoot: string, engineDirectory: string): string | undefined {
  const sourceRoot = resolve(bootstrapRoot);
  const manifestPath = join(sourceRoot, "bootstrap-tools.json");
  const manifestInfo = infoAt(manifestPath);
  if (!manifestInfo) return undefined;
  plainDirectoryChain(sourceRoot);
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) fail("清单不是非链接普通文件");
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!object(manifest) || !Array.isArray(manifest.files)) fail("文件清单格式非法");
  const rawFiles: unknown[] = manifest.files;
  // 同时识别大小写、反斜杠和绝对路径形式的 Node 声明，随后明确拒绝这些非法形式。
  const declaresNode = (path: string) => /(?:^|[\\/])node(?:[\\/]|$)/i.test(path);
  if (!rawFiles.some(item => object(item) && typeof item.path === "string" && declaresNode(item.path))) return undefined;
  if (manifest.schemaVersion !== 1 || manifest.preparedBy !== "reelkiln.prepare-windows-bootstrap"
    || (manifest.targetId !== "win32-arm64" && manifest.targetId !== "win32-x64")) fail("清单版本、来源标识或目标非法");
  const machine = manifest.targetId === "win32-arm64" ? 0xaa64 : 0x8664;
  const files: FileRecord[] = [];
  const tree = new Map<string, TreeEntry>();
  const add = (path: string, directory: boolean) => {
    const key = path.toLowerCase();
    const prior = tree.get(key);
    if (prior && (prior.path !== path || prior.directory !== directory || !directory)) {
      fail(`清单大小写别名、重复或目录/文件冲突：${path}`);
    }
    tree.set(key, { path, directory });
  };
  for (const item of rawFiles) {
    if (!object(item) || typeof item.path !== "string") fail("文件清单记录格式非法");
    if (!declaresNode(item.path)) continue;
    const parts = safePath(item.path);
    if (parts[0] !== "node" || parts.length < 2) fail(`Node 子树路径非法：${item.path}`);
    if (typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(item.sha256)) fail(`摘要非法：${item.path}`);
    let declaredMachine: number | undefined;
    if (item.machine !== undefined) {
      if (typeof item.machine !== "string" || !/^0x[0-9a-f]{4}$/i.test(item.machine)) fail(`Machine 记录非法：${item.path}`);
      declaredMachine = Number.parseInt(item.machine.slice(2), 16);
      if (declaredMachine !== machine) fail(`Machine 记录与 targetId 不符：${item.path}`);
    }
    const path = parts.slice(1).join("/");
    for (let end = 1; end < parts.length - 1; end++) add(parts.slice(1, end + 1).join("/"), true);
    add(path, false);
    files.push({ path, sha256: item.sha256.toLowerCase(), machine: declaredMachine });
  }
  for (const required of ["node.exe", "node_modules/npm/bin/npm-cli.js", "node_modules/npm/bin/npx-cli.js"]) {
    const entry = tree.get(required);
    if (!entry || entry.path !== required || entry.directory) fail(`不完整的 Node/npm 清单，缺少 ${required}`);
  }

  const names = new Map<string, string[]>();
  const nodeRoot = exactChild(sourceRoot, "node", names);
  plainDirectoryChain(nodeRoot);
  const checkedDirectories = new Set<string>();
  for (const file of files) {
    let path = nodeRoot;
    const parts = file.path.split("/");
    for (let i = 0; i < parts.length; i++) {
      path = exactChild(path, parts[i], names);
      if (i < parts.length - 1 && !checkedDirectories.has(path)) {
        const info = lstatSync(path);
        if (info.isSymbolicLink() || !info.isDirectory()) fail(`源目录链接或目录/文件冲突：${path}`);
        contained(nodeRoot, path);
        checkedDirectories.add(path);
      }
    }
    contained(nodeRoot, path);
    verifyFile(path, file, machine, false);
  }

  const engineRoot = resolve(engineDirectory);
  plainDirectoryChain(engineRoot);
  const destination = join(engineRoot, ".port-node");
  // 即使是悬空链接也不能忽略；已有内容永远不写入。
  if (infoAt(destination)) {
    verifyTarget(destination, files, tree, machine);
    return destination;
  }
  const stage = mkdtempSync(join(engineRoot, ".port-node-staging-"));
  try {
    for (const file of files) {
      const parts = file.path.split("/");
      const target = join(stage, ...parts);
      mkdirSync(dirname(target), { recursive: true });
      // EXCL 保证不写穿旧文件/硬链接；staging 中也不使用 hardlink 复用来源。
      copyFileSync(join(nodeRoot, ...parts), target, constants.COPYFILE_EXCL);
      verifyFile(target, file, machine, true);
    }
    verifyTarget(stage, files, tree, machine);
    plainDirectoryChain(engineRoot);
    if (infoAt(destination)) fail("promote 前目标已出现，拒绝覆盖");
    renameSync(stage, destination);
    return destination;
  } finally {
    // 只清理本次独占 staging，失败时不触碰目标。
    rmSync(stage, { recursive: true, force: true });
  }
}
