// 本机路径只作为优先选项；空值、非绝对路径、失效路径交给既有安装回退。
import { copyFileSync, linkSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { Plat } from "./types";
const pathMod = (platform: Plat) => platform === "win32" ? path.win32 : path.posix;

export const LOCAL_TOOL_ENV = {
  ffmpeg: "VIDEOCLAW_PORT_FFMPEG",
  ffprobe: "VIDEOCLAW_PORT_FFPROBE",
  uv: "VIDEOCLAW_PORT_UV",
  node: "VIDEOCLAW_PORT_NODE",
} as const;
type LocalTool = keyof typeof LOCAL_TOOL_ENV;

export function toolFileExists(file: string): boolean {
  try { return statSync(file).isFile(); } catch { return false; }
}

export function localToolPath(name: LocalTool, env: NodeJS.ProcessEnv, isFile: (p: string) => boolean = toolFileExists, platform: Plat = process.platform): string | undefined {
  const value = env[LOCAL_TOOL_ENV[name]]?.trim();
  return value && pathMod(platform).isAbsolute(value) && isFile(value) ? value : undefined;
}

/** Node 的原始安装目录供 npm/npx 查找相邻的 JS 入口，不整体加入 PATH。 */
export function localNodeDirs(env: NodeJS.ProcessEnv, exists: (p: string) => boolean, platform: Plat): string[] {
  const file = localToolPath("node", env, exists, platform);
  return file ? [pathMod(platform).dirname(file)] : [];
}

const copied = new Map<string, { source: string; stamp: string; mtime: number; size: number }>();
/** 管理引擎 bin/ 中的工具绑定：同盘硬链接，跨盘/不支持硬链接才复制。
 *  外部源删除后链接仍有效，是项目可用的本地安装，不依赖源目录继续在线。
 *  不删除既有引擎文件；先准备临时文件，成功后替换，避免绑定失败破坏旧工具。 */
export function bindLocalTool(source: string, target: string, warn: (message: string) => void = console.warn): void {
  const src = statSync(source);
  if (!src.isFile()) throw new Error(`本机工具不是文件：${source}`);
  const stamp = `${src.dev}:${src.ino}:${src.size}:${src.mtimeMs}`;
  try {
    const dst = statSync(target);
    if (src.dev === dst.dev && src.ino !== 0 && src.ino === dst.ino) return;
    const saved = copied.get(target);
    if (saved?.source === source && saved.stamp === stamp && saved.mtime === dst.mtimeMs && saved.size === dst.size) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.local-${process.pid}`;
  rmSync(temp, { force: true });
  let wasCopied = false;
  try {
    try { linkSync(source, temp); }
    catch (error) {
      if (!["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      copyFileSync(source, temp);
      wasCopied = true;
      warn(`无法为本机工具创建硬链接，已回退复制：${source}`);
    }
    renameSync(temp, target);
    if (wasCopied) {
      const dst = statSync(target);
      copied.set(target, { source, stamp, mtime: dst.mtimeMs, size: dst.size });
    } else copied.delete(target);
  } catch (error) {
    if (["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "") && toolFileExists(target)) {
      warn(`本机工具绑定暂时无法替换，保留既有工具，关闭占用进程后重试：${target}`);
      return;
    }
    throw error;
  } finally { rmSync(temp, { force: true }); }
}

export function bindLocalTools(engineDir: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean, platform: Plat): void {
  const pm = pathMod(platform);
  for (const name of Object.keys(LOCAL_TOOL_ENV) as LocalTool[]) {
    const source = localToolPath(name, env, exists, platform);
    if (source && toolFileExists(source)) bindLocalTool(source, pm.join(engineDir, "bin", platform === "win32" ? `${name}.exe` : name));
  }
}
