// 打包前只读预检：不执行资源中的程序；SHA256 仅证明与清单一致，不是安全或许可批准。
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseProfile, readProfile } from "../src/shared/runtime-profile.mjs";
import { engineManifestCompatibility } from "../src/shared/engine-manifest.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const validHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
const safePath = (value) => typeof value === "string" && value.length > 0 && !value.includes("\\")
  && value.split("/").every((part) => part && part !== "." && part !== ".."
    && !/[<>:"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));

function plain(path, directory = false) {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) {
    throw new Error(`打包资源必须为非链接${directory ? "目录" : "普通文件"}：${path}`);
  }
  return path;
}

/** 只允许确实不存在时省略；畸形目录、悬空链接不能静默回退。 */
export function optionalResourceDirectory(path) {
  try { return plain(path, true); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function checked(root, path) {
  if (!safePath(path)) throw new Error(`打包资源路径非法：${path}`);
  const parts = path.split("/");
  let current = root;
  for (const [index, part] of parts.entries()) current = plain(join(current, part), index < parts.length - 1);
  return current;
}
const readJson = (root, path) => JSON.parse(readFileSync(checked(root, path), "utf8"));

export function validateEngineSource(directory, appVersion) {
  plain(directory, true);
  const manifest = readJson(directory, "engine.manifest.json");
  const compatible = engineManifestCompatibility(manifest, appVersion ?? manifest?.minAppVersion);
  if (!compatible.compatible) throw new Error(`引擎源码兼容性非法：${compatible.reason}`);
  if (!safePath(manifest?.file) || manifest.file.includes("/") || !/^engine.*\.tar\.gz$/.test(manifest.file)
    || !validHash(manifest.sha256)) throw new Error("引擎源码 manifest 的 file 必须为安全 tar basename，且 SHA256 合法");
  if (hash(readFileSync(checked(directory, manifest.file))) !== manifest.sha256.toLowerCase()) {
    throw new Error(`引擎源码 tar SHA256 不符：${manifest.file}`);
  }
  // builder 的窄 glob 也可能命中旧源码包；禁止其中的链接或 Windows 非法文件名。
  for (const name of readdirSync(directory)) {
    if (/^engine.*\.tar\.gz$/.test(name)) checked(directory, name);
  }
  return manifest;
}

export function validateBootstrapTools(directory) {
  plain(directory, true);
  const manifest = readJson(directory, "bootstrap-tools.json");
  if (manifest?.schemaVersion !== 1 || manifest.targetId !== "win32-arm64"
    || manifest.preparedBy !== "reelkiln.prepare-windows-bootstrap"
    || !Array.isArray(manifest.files) || !manifest.files.length
    || !manifest.toolGroups || typeof manifest.toolGroups !== "object" || Array.isArray(manifest.toolGroups)) {
    throw new Error("bootstrap 工具清单 schema/targetId/preparedBy/files/toolGroups 非法（要求 win32-arm64）");
  }
  const records = new Map();
  for (const item of manifest.files) {
    if (!item || !safePath(item.path) || !validHash(item.sha256)
      || ["bootstrap-tools.json", "engine.manifest.json"].includes(item.path.toLowerCase())
      || /^engine.*\.tar\.gz$/i.test(item.path) || records.has(item.path.toLowerCase())) {
      throw new Error("bootstrap 文件清单路径/SHA256 非法或重复");
    }
    records.set(item.path.toLowerCase(), item);
    const bytes = readFileSync(checked(directory, item.path));
    if (hash(bytes) !== item.sha256.toLowerCase()) throw new Error(`bootstrap 文件 SHA256 不符：${item.path}`);
    if (item.machine !== undefined || /\.(exe|dll|node)$/i.test(item.path) || bytes.subarray(0, 2).toString() === "MZ") {
      const offset = bytes.length >= 64 ? bytes.readUInt32LE(0x3c) : bytes.length;
      if ((item.machine !== undefined && item.machine !== "0xaa64") || bytes.subarray(0, 2).toString() !== "MZ"
        || offset + 6 > bytes.length || bytes.subarray(offset, offset + 4).toString() !== "PE\0\0"
        || bytes.readUInt16LE(offset + 4) !== 0xaa64) throw new Error(`bootstrap PE machine 非 ARM64：${item.path}`);
    }
  }
  for (const tool of ["ffmpeg", "ffprobe", "uv"]) {
    const group = manifest.toolGroups[tool];
    if (!Array.isArray(group) || !group.includes(`${tool}.exe`) || new Set(group).size !== group.length
      || !group.every((name) => safePath(name) && !name.includes("/") && /\.(exe|dll)$/i.test(name)
        && records.get(name.toLowerCase())?.path === name)) throw new Error(`bootstrap ${tool} 平面工具组/入口非法`);
  }
  for (const name of ["node/node.exe", "node/npm.cmd", "node/npx.cmd", "node/node_modules/npm/package.json",
    "node/node_modules/npm/bin/npm-cli.js", "node/node_modules/npm/bin/npx-cli.js", "node/node_modules/npm/lib/cli.js"]) {
    if (records.get(name.toLowerCase())?.path !== name) throw new Error(`bootstrap Node/npm 入口未声明：${name}`);
  }
  if (readJson(directory, "node/node_modules/npm/package.json")?.name !== "npm") throw new Error("bootstrap npm 包身份非法");
  // extraResources 复制整棵工具树：同时拒绝未声明文件、大小写别名和任意层级链接。
  const seen = new Set(["bootstrap-tools.json"]);
  const walk = (relative = "") => {
    for (const entry of readdirSync(join(directory, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (!safePath(name)) throw new Error(`bootstrap 树路径非法：${name}`);
      const full = join(directory, name);
      if (entry.isDirectory()) { plain(full, true); walk(name); }
      else {
        plain(full);
        if (name === "bootstrap-tools.json") continue;
        if (records.get(name.toLowerCase())?.path !== name || seen.has(name.toLowerCase())) throw new Error(`bootstrap 未声明文件/别名：${name}`);
        seen.add(name.toLowerCase());
      }
    }
  };
  walk();
  return manifest;
}

export function validateWindowsArmResources({ pythonRuntimeDir, bootstrapDir, engineDistDir, engineDirectory, appVersion }) {
  plain(pythonRuntimeDir, true);
  const directory = plain(join(pythonRuntimeDir, "win32-arm64"), true);
  const profile = parseProfile(readFileSync(checked(directory, "profile.json")));
  for (const item of profile.files) checked(directory, item.path);
  const result = readProfile(directory, { engineDirectory });
  validateBootstrapTools(bootstrapDir);
  validateEngineSource(engineDistDir, appVersion);
  return { profileFiles: result.profile.files.length };
}
