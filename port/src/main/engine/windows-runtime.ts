import { randomUUID } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import type { Runner } from "./bootstrap";
import { checkedFile, digest, readProfile } from "../../shared/runtime-profile.mjs";

export function resolveWindowsRuntimeDirectory(options: {
  resourcesPath: string;
  appPath: string;
  packaged: boolean;
  env: Record<string, string | undefined>;
}): string {
  const explicit = options.env.VIDEOCLAW_PORT_ARM64_RUNTIME_DIR;
  if (explicit !== undefined) {
    const directory = explicit.trim();
    // 同时支持 Windows 路径夹具与当前宿主的绝对路径，不接受盘符相对路径。
    const windowsAbsolute = win32.isAbsolute(directory) && !/^[\\/](?![\\/])/.test(directory);
    const hostAbsolute = process.platform !== "win32" && isAbsolute(directory);
    if (!directory || directory.includes("\0") || !(windowsAbsolute || hostAbsolute)) {
      throw new Error("VIDEOCLAW_PORT_ARM64_RUNTIME_DIR 必须是绝对路径");
    }
    return directory;
  }
  return options.packaged
    ? join(options.resourcesPath, "python-runtime", "win32-arm64")
    : join(options.appPath, "vendor", "python-runtime", "win32-arm64");
}

/** 缺失返回 undefined；存在但非法、不可读或越界时拒绝将其作为已安装标识。 */
export function readRuntimeProfileDigest(directory: string): string | undefined {
  try { lstatSync(join(directory, "profile.json")); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("无法读取运行时 profile.json", { cause: error });
  }
  try { return digest(readProfile(directory).bytes); } catch (error) {
    throw new Error("运行时 profile.json 验证失败", { cause: error });
  }
}

export async function installWindowsArm64Runtime(enginePath: string, options: {
  runtimeDirectory: string;
  uv: string;
  pythonRequest: string;
  env: Record<string, string | undefined>;
  run: Runner;
}): Promise<{ profileSha256: string }> {
  const engine = resolve(enginePath);
  const overlay = join(engine, ".port-runtime");
  let staging: string | undefined;
  let backup: string | undefined;
  let promoted = false;
  let newVenvSyncStarted = false;
  const venv = join(engine, ".venv");
  try {
    // 在检查或移动既有环境之前，完整核对源文件，不能仅相信 profile 元数据。
    const { root, bytes, profile } = readProfile(options.runtimeDirectory, { engineDirectory: engine });
    if (options.pythonRequest !== `cpython-${profile.pythonVersion}-windows-aarch64`) throw new Error("pythonRequest 必须匹配运行时版本和 Windows ARM64");
    let existingVenv = false;
    try {
      const info = lstatSync(venv);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("既有 .venv 必须是真实目录，不允许 symlink/junction；请通过 bootstrap 并排 repair");
      existingVenv = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const env = { ...options.env };
    for (const key of Object.keys(env)) {
      if (["UV_PROJECT_ENVIRONMENT", "UV_NO_SYNC", "UV_PYTHON_PREFERENCE"].includes(key.toUpperCase())) delete env[key];
    }
    Object.assign(env, {
      UV_PROJECT_ENVIRONMENT: venv,
      UV_NO_SYNC: undefined,
      UV_PYTHON_PREFERENCE: "only-managed",
    });
    const syncArgs = ["sync", "--frozen", "--no-build", "--no-dev", "--project", overlay, "--python", options.pythonRequest];
    const runOptions = { cwd: engine, env, timeoutMs: 20 * 60 * 1000 };
    if (existingVenv) {
      let installedDigest: string | undefined;
      try { installedDigest = readRuntimeProfileDigest(overlay); } catch (error) {
        throw new Error("既有 .venv 的运行时 profile 无法确认；请通过 bootstrap 并排 repair", { cause: error });
      }
      if (installedDigest !== digest(bytes)) throw new Error("既有 .venv 的运行时 profile 未知或不同；请通过 bootstrap 并排 repair");
      // 同 profile 只读验收，不暂存、不替换旧覆盖，也不就地修改虚拟环境。
      await options.run(options.uv, [...syncArgs, "--check"], runOptions);
      return { profileSha256: digest(bytes) };
    }
    staging = mkdtempSync(join(engine, ".port-runtime-staging-"));
    for (const file of profile.files) {
      const target = join(staging, ...file.path.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(checkedFile(root, file.path), target);
      if (digest(readFileSync(target)) !== file.sha256.toLowerCase()) throw new Error(`运行时复制后 SHA256 不符：${file.path}`);
    }
    writeFileSync(join(staging, "profile.json"), bytes, { flag: "wx" });
    if (digest(readFileSync(join(staging, "profile.json"))) !== digest(bytes)) throw new Error("运行时 profile.json 复制后 SHA256 不符");
    // 仅新装分支在暂存完整后换目录；安装失败恢复旧覆盖。
    try {
      lstatSync(overlay);
      backup = join(engine, `.port-runtime-backup-${randomUUID()}`);
      renameSync(overlay, backup);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      backup = undefined;
    }
    renameSync(staging, overlay);
    staging = undefined;
    promoted = true;
    // 此分支开始时没有 .venv；只清理本次 sync 可能创建的环境。
    newVenvSyncStarted = true;
    await options.run(options.uv, syncArgs, runOptions);
    if (backup) { rmSync(backup, { recursive: true, force: true }); backup = undefined; }
    return { profileSha256: digest(bytes) };
  } catch (error) {
    if (newVenvSyncStarted) rmSync(venv, { recursive: true, force: true });
    if (promoted) rmSync(overlay, { recursive: true, force: true });
    if (backup) renameSync(backup, overlay);
    throw new Error(`Windows ARM64 运行时安装失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}
