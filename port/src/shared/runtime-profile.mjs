import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep, win32 } from "node:path";

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const validHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);

function safePath(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes("\0") || isAbsolute(value) || win32.isAbsolute(value)) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== ".."
    && !/[<>:"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

export function parseProfile(bytes) {
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("运行时 profile.json 不是合法 JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("运行时 profile.json 必须是对象");
  const p = value;
  if (p.schemaVersion !== 1 || p.targetId !== "win32-arm64" || typeof p.pythonVersion !== "string"
    || !/^\d+\.\d+\.\d+$/.test(p.pythonVersion) || !validHash(p.baseLockSha256) || !Array.isArray(p.files)) {
    throw new Error("运行时 profile.json 的版本、目标、Python 精确版本或基锁摘要非法");
  }
  if (p.status !== "ready") throw new Error("运行时资源未经验证：只允许 status 为 ready");
  const seen = new Set();
  for (const item of p.files) {
    if (!item || typeof item !== "object" || !safePath(item.path) || !validHash(item.sha256)) {
      throw new Error("运行时文件条目的路径或 SHA256 非法");
    }
    const key = item.path.toLowerCase();
    if (key === "profile.json" || seen.has(key)) throw new Error("运行时文件条目重复或覆盖 profile.json");
    seen.add(key);
  }
  if (!p.files.some((item) => item.path === "pyproject.toml") || !p.files.some((item) => item.path === "uv.lock")
    || !p.files.some((item) => /^wheels\/[^/]+\.whl$/.test(item.path))) {
    throw new Error("运行时资源必须包含 pyproject.toml、uv.lock 和至少一个 wheels/*.whl");
  }
  // 拒绝文件与目录前缀冲突，也按 Windows 规则拒绝大小写别名。
  for (const path of seen) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join("/"))) throw new Error("运行时文件条目存在目录前缀冲突");
    }
  }
  return p;
}

export function checkedFile(root, path) {
  const file = join(root, ...path.split("/"));
  const actual = realpathSync(file);
  const rel = relative(root, actual);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`运行时文件符号链接越界：${path}`);
  if (!statSync(actual).isFile()) throw new Error(`运行时资源不是普通文件：${path}`);
  return file;
}

/** 共享文件完整性与引擎 pin 校验；不执行程序，也不表示功能或实机验收通过。 */
export function readProfile(directory, { engineDirectory } = {}) {
  const root = realpathSync(directory);
  const bytes = readFileSync(checkedFile(root, "profile.json"));
  const profile = parseProfile(bytes);
  if (engineDirectory !== undefined) {
    if (readFileSync(join(engineDirectory, ".python-version"), "utf8").trim() !== profile.pythonVersion) throw new Error("引擎 .python-version 与运行时 Python 精确版本不符");
    if (digest(readFileSync(join(engineDirectory, "uv.lock"))) !== profile.baseLockSha256.toLowerCase()) throw new Error("引擎 uv.lock 与运行时基锁 SHA256 不符");
  }
  for (const file of profile.files) {
    if (digest(readFileSync(checkedFile(root, file.path))) !== file.sha256.toLowerCase()) throw new Error(`运行时源文件 SHA256 不符：${file.path}`);
  }
  return { root, bytes, profile };
}
