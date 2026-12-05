import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

type Tool = "ffmpeg" | "ffprobe" | "uv";
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const flatName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_+.-]+$/.test(value)
  && value !== "." && value !== ".." && !value.endsWith(".")
  && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);

/** 将可信清单中的 exe/DLL 固定进新引擎，旧引擎不依赖未来会变化的 bootstrap PATH。 */
export function copyBootstrapToolSnapshot(source: string, tool: Tool, binDirectory: string, copied: Map<string, string>): boolean {
  const root = dirname(source);
  const manifestPath = join(root, "bootstrap-tools.json");
  if (!existsSync(manifestPath)) return false; // 保留无清单旧资源和用户独立工具的原有路径。
  const rootReal = realpathSync(root);
  const checkedSource = (name: string) => {
    const file = join(root, name);
    const actual = realpathSync(file);
    const rel = relative(rootReal, actual);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !lstatSync(file).isFile()) {
      throw new Error(`bootstrap 源文件越界或不是普通文件：${name}`);
    }
    return file;
  };
  if (lstatSync(manifestPath).isSymbolicLink()) throw new Error("bootstrap 清单不能是链接");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest?.schemaVersion !== 1 || !["win32-arm64", "win32-x64"].includes(manifest.targetId)
    || !Array.isArray(manifest.files) || !manifest.toolGroups || typeof manifest.toolGroups !== "object") {
    throw new Error("bootstrap 工具清单格式/目标非法");
  }
  const machine = manifest.targetId === "win32-arm64" ? 0xaa64 : 0x8664;
  const records = new Map<string, { path: string; sha256: string; machine?: string }>();
  for (const item of manifest.files) {
    if (!item || typeof item.path !== "string" || typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(item.sha256)
      || records.has(item.path.toLowerCase())) throw new Error("bootstrap 文件清单重复或摘要非法");
    records.set(item.path.toLowerCase(), item);
  }
  const group: unknown = manifest.toolGroups[tool];
  if (!Array.isArray(group) || !group.length || !group.every(flatName)
    || new Set(group.map((name: string) => name.toLowerCase())).size !== group.length
    || !group.includes(basename(source)) || basename(source).toLowerCase() !== `${tool}.exe`) {
    throw new Error(`bootstrap ${tool} 工具组路径/入口非法`);
  }
  const binInfo = lstatSync(binDirectory);
  if (!binInfo.isDirectory() || binInfo.isSymbolicLink()) throw new Error("引擎 bin 必须是非链接目录");
  const selected: { name: string; source: string; sha256: string }[] = [];
  for (const name of group as string[]) {
    const record = records.get(name.toLowerCase());
    if (!record || record.path !== name || !/\.(exe|dll)$/i.test(name)) throw new Error(`bootstrap 工具文件未声明：${name}`);
    const file = checkedSource(name);
    const bytes = readFileSync(file);
    if (hash(bytes) !== record.sha256.toLowerCase()) throw new Error(`bootstrap 源 SHA256 不符：${name}`);
    const offset = bytes.length >= 64 ? bytes.readUInt32LE(0x3c) : bytes.length;
    if (bytes.subarray(0, 2).toString() !== "MZ" || offset + 6 > bytes.length
      || bytes.subarray(offset, offset + 4).toString() !== "PE\0\0" || bytes.readUInt16LE(offset + 4) !== machine) {
      throw new Error(`bootstrap PE 架构与清单不符：${name}`);
    }
    const prior = copied.get(name.toLowerCase());
    if (prior && prior !== record.sha256.toLowerCase()) throw new Error(`bootstrap 同名 DLL 冲突：${name}`);
    const target = join(binDirectory, name);
    try {
      const info = lstatSync(target); // 不能用 existsSync 跳过悬空链接。
      if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) throw new Error(`引擎 bin 目标不是独立普通文件：${name}`);
      if (hash(readFileSync(target)) !== record.sha256.toLowerCase()) throw new Error(`引擎 bin 已有同名不同内容文件：${name}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    selected.push({ name, source: file, sha256: record.sha256.toLowerCase() });
  }
  for (const item of selected) {
    const target = join(binDirectory, item.name);
    if (copied.has(item.name.toLowerCase())) {
      if (hash(readFileSync(target)) !== item.sha256) throw new Error(`bootstrap 已复制文件被更改：${item.name}`);
      continue;
    }
    if (existsSync(target)) {
      if (hash(readFileSync(target)) !== item.sha256) throw new Error(`引擎 bin 同名文件在复制前变化：${item.name}`);
      copied.set(item.name.toLowerCase(), item.sha256);
      continue;
    }
    copyFileSync(item.source, target, constants.COPYFILE_EXCL);
    if (hash(readFileSync(target)) !== item.sha256) throw new Error(`bootstrap 复制后 SHA256 不符：${item.name}`);
    copied.set(item.name.toLowerCase(), item.sha256);
  }
  return true;
}
