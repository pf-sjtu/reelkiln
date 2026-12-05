import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, parse, resolve, sep, win32 } from "node:path";
import { TextDecoder } from "node:util";

export const REQUIRED_REMOTION_FILES = Object.freeze([
  "remotion.exe", "avcodec-61.dll", "avformat-61.dll", "avfilter-10.dll",
  "avdevice-61.dll", "avutil-59.dll", "swresample-5.dll", "swscale-8.dll",
]);
export const REQUIRED_RENDERER_FILES = Object.freeze([
  "@remotion/renderer/package.json", "@remotion/cli/package.json",
  "@remotion/cli/remotion-cli.js",
  "@remotion/renderer/dist/options/audio-codec.js",
  "@remotion/renderer/dist/options/browser-executable.js",
  "@remotion/renderer/dist/options/binaries-directory.js",
  "@remotion/renderer/dist/options/chrome-mode.js",
]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hashPattern = /^[a-f0-9]{64}$/i;
const nativeFiles = new Set(REQUIRED_REMOTION_FILES);
const rendererFiles = new Set(REQUIRED_RENDERER_FILES);

function fail(message) { throw new Error(`Remotion 资源：${message}`); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function exactKeys(value, keys) {
  return object(value) && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}
function safePath(value) {
  return typeof value === "string" && value.length > 0
    && !isAbsolute(value) && !win32.isAbsolute(value) && !value.includes("\\")
    && value.split("/").every((part) => part !== "" && part !== "." && part !== ".."
      && !/[<>:"|?*\x00-\x1f\x7f]/.test(part) && !/[.\s]$/u.test(part)
      && !/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}
function entries(value, required, allowed, label) {
  if (!Array.isArray(value)) fail(`${label} 必须是数组`);
  const files = new Set();
  const aliases = new Map();
  for (const item of value) {
    if (!exactKeys(item, ["path", "sha256"]) || !safePath(item.path)
      || typeof item.sha256 !== "string" || !hashPattern.test(item.sha256)) {
      fail(`${label} 路径或 SHA256 非法`);
    }
    const parts = item.path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join("/");
      const key = path.toLowerCase();
      if (aliases.has(key) && aliases.get(key) !== path) fail(`${label} 存在大小写别名`);
      aliases.set(key, path);
    }
    const key = item.path.toLowerCase();
    if (files.has(key)) fail(`${label} 存在重复文件`);
    files.add(key);
  }
  for (const path of files) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (files.has(parts.slice(0, i).join("/"))) fail(`${label} 存在目录前缀冲突`);
    }
  }
  for (const item of value) {
    if (!allowed(item.path)) fail(`${label} 不允许此文件：${item.path}`);
  }
  if (required.some((path) => !value.some((item) => item.path === path))) {
    fail(`${label} 缺少必需文件`);
  }
  return value;
}

/** 仅解析严格清单；不读取文件，不执行程序，不代表功能、安全或许可批准。 */
export function parseRemotionProfile(bytes) {
  if (!Buffer.isBuffer(bytes) && typeof bytes !== "string") fail("清单必须是 Buffer 或字符串");
  let profile;
  try {
    const text = Buffer.isBuffer(bytes) ? new TextDecoder("utf-8", { fatal: true }).decode(bytes) : bytes;
    profile = JSON.parse(text);
  } catch { fail("profile.json 不是合法 UTF-8 JSON"); }
  if (!exactKeys(profile, ["schemaVersion", "targetId", "status", "preparedBy",
    "rendererVersion", "aacEncoder", "files", "rendererFiles"])) fail("清单字段非法");
  if (profile.schemaVersion !== 1) fail("schemaVersion 必须为 1");
  if (profile.targetId !== "win32-arm64") fail("targetId 必须为 win32-arm64，不允许架构回退");
  if (profile.status !== "ready") fail("status 必须为 ready");
  if (profile.preparedBy !== "reelkiln.promote-remotion-native") fail("preparedBy 不符");
  if (profile.rendererVersion !== "4.0.505") fail("rendererVersion 必须为 4.0.505");
  if (profile.aacEncoder !== "aac") fail("aacEncoder 必须为 aac");
  entries(profile.files, REQUIRED_REMOTION_FILES,
    (path) => nativeFiles.has(path) || path === "provenance.json" || path.startsWith("licenses/"), "files");
  entries(profile.rendererFiles, REQUIRED_RENDERER_FILES, (path) => rendererFiles.has(path), "rendererFiles");
  return profile;
}

function checkedStat(path, relativePath) {
  let stat;
  try { stat = lstatSync(path); } catch { fail(`路径不存在或不可读取：${relativePath}`); }
  if (stat.isSymbolicLink()) fail(`禁止符号链接或目录联接：${relativePath}`);
  return stat;
}
function checkedRoot(directory) {
  if (typeof directory !== "string" || directory.length === 0) fail("资源根目录非法");
  // 必须先检查调用者给出的原路径，不能先 realpath 消除根链接。
  if (!checkedStat(directory, directory).isDirectory()) fail("资源根路径不是目录");
  // 保留原始分段，连 link/../root 也不能用规范化路径掩盖。
  const absolute = isAbsolute(directory) ? directory : `${process.cwd()}${sep}${directory}`;
  const anchor = parse(absolute).root;
  let current = anchor;
  for (const part of absolute.slice(anchor.length).split(sep === "\\" ? /[\\/]/ : /\//)) {
    if (!part || part === ".") continue;
    current = join(current, part);
    if (!checkedStat(current, current).isDirectory()) fail("资源根路径经过非目录");
  }
  return resolve(directory);
}
function checkPE(bytes, path) {
  if (bytes.length < 64 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) fail(`MZ/PE 头非法：${path}`);
  const offset = bytes.readUInt32LE(0x3c);
  if (offset < 64 || offset > bytes.length - 24
    || bytes.readUInt32LE(offset) !== 0x00004550) fail(`MZ/PE 头非法：${path}`);
  if (bytes.readUInt16LE(offset + 4) !== 0xaa64) fail(`PE 架构不是 ARM64：${path}`);
}
function checkText(bytes, path) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { fail(`许可证不是 UTF-8 文本：${path}`); }
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) fail(`许可证不是文本材料：${path}`);
}

/**
 * 只读静态完整性门禁；rendererFiles 仅锁定引用，不读取或验证实际 npm 树。
 * 不执行资源，不代表功能、安全或许可批准；调用方须保证校验期间资源树不被并发替换。
 */
export function readRemotionProfile(directory) {
  const root = checkedRoot(directory);
  const manifest = join(root, "profile.json");
  if (!checkedStat(manifest, "profile.json").isFile()) fail("profile.json 不是普通文件");
  let bytes;
  try { bytes = readFileSync(manifest); } catch { fail("profile.json 不可读取"); }
  const profile = parseRemotionProfile(bytes);
  const declared = new Map(profile.files.map((file) => [file.path, file]));
  const directories = new Set();
  for (const path of declared.keys()) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
  }
  const found = new Set();
  function walk(parent, prefix = "") {
    let names;
    try { names = readdirSync(parent); } catch { fail(`目录不可读取：${prefix || "."}`); }
    for (const name of names) {
      const relativePath = prefix ? `${prefix}/${name}` : name;
      const path = join(parent, name);
      const stat = checkedStat(path, relativePath);
      if (stat.isDirectory()) {
        if (!directories.has(relativePath)) fail(`未声明目录：${relativePath}`);
        walk(path, relativePath);
      } else {
        if (!stat.isFile()) fail(`不是普通文件：${relativePath}`);
        if (relativePath === "profile.json") continue;
        const declaration = declared.get(relativePath);
        if (!declaration) fail(`未声明文件：${relativePath}`);
        let content;
        try { content = readFileSync(path); } catch { fail(`文件不可读取：${relativePath}`); }
        if (sha256(content) !== declaration.sha256.toLowerCase()) fail(`SHA256 不符：${relativePath}`);
        if (nativeFiles.has(relativePath)) checkPE(content, relativePath);
        if (relativePath.startsWith("licenses/")) checkText(content, relativePath);
        found.add(relativePath);
      }
    }
  }
  walk(root);
  for (const path of declared.keys()) {
    if (!found.has(path)) fail(`声明文件不存在：${path}`);
  }
  return { root, bytes, profile, profileSha256: sha256(bytes) };
}
