import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, lstatSync, openSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep, win32 } from "node:path";
import { parseRemotionProfile, readRemotionProfile } from "../../shared/remotion-profile.mjs";
import { REMOTION_PRELOAD_SOURCE } from "../../shared/remotion-preload-source.mjs";
import { copyBootstrapToolSnapshot } from "./bootstrap-tool-snapshot";
import type { Runner } from "./bootstrap";

const OWNER = "reelkiln.install-remotion-native";
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const validHash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const fail = (message: string): never => { throw new Error(`原生 Remotion：${message}`); };
type Entry = { path: string; sha256: string };
interface Binding { schemaVersion: 1; preparedBy: typeof OWNER; enginePath: string; profileSha256: string; browser: { path: string; sha256: string }; rendererFiles: Entry[]; files: Entry[] }

function plain(path: string, directory: boolean) {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) fail(`禁止链接或非普通路径：${path}`);
  return info;
}
function checked(path: string, directory: boolean): string {
  if (!isAbsolute(path) || path.split(/[\\/]/).some((part) => part === "." || part === "..")) fail("必须使用无相对分段的绝对路径");
  const full = resolve(path); const anchor = parse(full).root; let current = anchor;
  const parts = full.slice(anchor.length).split(sep).filter(Boolean);
  parts.forEach((part, index) => { current = join(current, part); plain(current, index < parts.length - 1 || directory); });
  return full;
}
function optional(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
function pe(bytes: Buffer, name: string) {
  const offset = bytes.length >= 64 ? bytes.readUInt32LE(60) : bytes.length;
  if (bytes.toString("ascii", 0, 2) !== "MZ" || offset < 64 || offset + 24 > bytes.length
    || bytes.toString("ascii", offset, offset + 4) !== "PE\0\0" || bytes.readUInt16LE(offset + 4) !== 0xaa64) fail(`文件不是 ARM64 PE：${name}`);
}
function envValue(env: Record<string, string | undefined>, key: string): string | undefined {
  const values = Object.entries(env).filter(([name]) => name.toUpperCase() === key).map(([, value]) => value).filter((v) => v !== undefined);
  if (new Set(values).size > 1) fail(`环境变量存在大小写冲突：${key}`);
  return values[0];
}
export function resolveRemotionRuntimeDirectory(o: { resourcesPath: string; appPath: string; packaged: boolean; env: Record<string, string | undefined> }): string {
  const explicit = envValue(o.env, "VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR");
  if (explicit !== undefined) {
    if (!explicit.trim() || !(isAbsolute(explicit) || win32.isAbsolute(explicit)) || /^[\\/](?![\\/])/.test(explicit)) fail("VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR 必须为绝对路径");
    return explicit;
  }
  return o.packaged ? join(o.resourcesPath, "remotion-runtime", "win32-arm64") : join(o.appPath, "vendor", "remotion-runtime", "win32-arm64");
}
/** 仅构建/浏览器能力探针的系统与配置环境，绝不新增宿主API/网关密钥。 */
export function remotionInstallerEnv(base: Record<string, string | undefined>, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const allowed = new Set(["SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP", "PATH", "PATHEXT", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "PROGRAMFILES", "PROGRAMW6432", "PROGRAMDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "LANG", "LC_ALL", "NODE_OPTIONS", "VIDEOCLAW_PORT_BROWSER_EXECUTABLE", "VIDEOCLAW_PORT_FFMPEG", "VIDEOCLAW_PORT_FFPROBE"]);
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) if (allowed.has(key.toUpperCase())) {
    const name = key.toUpperCase(); if (Object.hasOwn(out, name) && out[name] !== value) fail(`环境变量存在大小写冲突：${name}`); out[name] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (!allowed.has(key.toUpperCase()) && !key.toUpperCase().startsWith("UV_") && !["VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "PYTHONHOME", "PYTHONPATH", "PYTHONEXECUTABLE", "__PYVENV_LAUNCHER__"].includes(key.toUpperCase())) continue;
    for (const old of Object.keys(out)) if (old.toUpperCase() === key.toUpperCase()) delete out[old];
    out[key.toUpperCase()] = value;
  }
  return out;
}
export function resolveNativeBrowser(env: Record<string, string | undefined>): string {
  const explicit = envValue(env, "VIDEOCLAW_PORT_BROWSER_EXECUTABLE");
  const candidates = explicit !== undefined ? [explicit] : [
    join(envValue(env, "PROGRAMW6432") ?? envValue(env, "PROGRAMFILES") ?? "C:/Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    ...(envValue(env, "LOCALAPPDATA") ? [join(envValue(env, "LOCALAPPDATA")!, "Google", "Chrome", "Application", "chrome.exe")] : []),
  ];
  for (const candidate of candidates) {
    if (!optional(candidate)) continue;
    const file = checked(candidate, false); pe(readFileSync(file), file); return file;
  }
  return fail("未找到原生 ARM64 Chrome；请安装或配置 VIDEOCLAW_PORT_BROWSER_EXECUTABLE，不会下载 Win64 浏览器");
}
function container(engine: string, create = false): string {
  checked(engine, true);
  const root = join(engine, ".port-remotion");
  if (!optional(root)) {
    if (!create) fail("运行时尚未安装，请运行修复");
    mkdirSync(root);
    writeFileSync(join(root, ".owner.json"), JSON.stringify({ preparedBy: OWNER, enginePath: engine }), { flag: "wx" });
  }
  checked(root, true);
  const marker = join(root, ".owner.json"); plain(marker, false);
  const owner = JSON.parse(readFileSync(marker, "utf8"));
  if (owner.preparedBy !== OWNER || owner.enginePath !== engine) fail("拒绝覆盖未知 .port-remotion 目录");
  for (const name of readdirSync(root)) {
    if (name === ".owner.json" || name === "current.json" || name === ".install-lock") { plain(join(root, name), false); continue; }
    if (!/^[a-f0-9]{64}$/.test(name) && !/^\.staging-[A-Za-z0-9-]+$/.test(name)) fail("运行时容器有未知条目");
    plain(join(root, name), true);
  }
  return root;
}
function bindingAt(engine: string, root: string, checkInputs = true): Binding {
  checked(root, true);
  const file = join(root, "binding.json"); checked(file, false);
  const b: Binding = JSON.parse(readFileSync(file, "utf8"));
  if (b.schemaVersion !== 1 || b.preparedBy !== OWNER || b.enginePath !== engine || !validHash(b.profileSha256)
    || !b.browser || !validHash(b.browser.sha256) || !Array.isArray(b.files) || !Array.isArray(b.rendererFiles)
    || hash(JSON.stringify(b)) !== root.slice(root.lastIndexOf(sep) + 1)) fail("安装绑定身份不符");
  const expected = new Map<string, Entry>(); const dirs = new Set<string>();
  for (const item of b.files) {
    if (!item || typeof item.path !== "string" || !validHash(item.sha256) || item.path.includes("\\")
      || item.path.split("/").some((p) => !p || p === "." || p === ".." || /[<>:"|?*\x00-\x1f]/.test(p)) || expected.has(item.path.toLowerCase())) fail("安装绑定文件列表非法");
    expected.set(item.path.toLowerCase(), item);
    const parts = item.path.split("/"); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    const path = checked(join(root, ...parts), false); const bytes = readFileSync(path);
    if (hash(bytes) !== item.sha256) fail(`安装文件被更改：${item.path}`);
    if (/\.(exe|dll)$/i.test(item.path)) pe(bytes, item.path);
  }
  const walk = (dir: string, prefix = "") => {
    for (const name of readdirSync(dir)) {
      const rel = prefix ? `${prefix}/${name}` : name; const path = join(dir, name); const stat = lstatSync(path);
      if (stat.isSymbolicLink()) fail("安装树出现链接");
      if (stat.isDirectory()) { if (!dirs.has(rel)) fail("安装树出现未知目录"); walk(path, rel); }
      else if (!stat.isFile() || (rel !== "binding.json" && !expected.has(rel.toLowerCase()))) fail("安装树出现未知文件");
    }
  }; walk(root);
  if (hash(readFileSync(join(root, "profile.json"))) !== b.profileSha256 || (checkInputs && readFileSync(join(root, "preload.cjs"), "utf8") !== REMOTION_PRELOAD_SOURCE)) fail("预载或profile不符");
  const profile = parseRemotionProfile(readFileSync(join(root, "profile.json")));
  if (JSON.stringify(profile.rendererFiles) !== JSON.stringify(b.rendererFiles)) fail("npm引用与profile不符");
  for (const item of profile.files) {
    const path = /\.(?:exe|dll)$/.test(item.path) ? `bin/${item.path}` : item.path;
    if (expected.get(path.toLowerCase())?.sha256 !== item.sha256.toLowerCase()) fail("安装文件与原生profile不符");
  }
  if (!checkInputs) return b; // 旧拥有者可校验后保留；外部浏览器更新不应阻止新绑定的并排修复。
  const browserBytes = readFileSync(checked(b.browser.path, false)); pe(browserBytes, b.browser.path);
  if (hash(browserBytes) !== b.browser.sha256) fail("浏览器已变更，请重新运行修复");
  for (const item of b.rendererFiles) {
    const target = checked(join(engine, "remotion", "node_modules", ...item.path.split("/")), false);
    if (hash(readFileSync(target)) !== item.sha256) fail(`锁定npm文件漂移：${item.path}`);
  }
  return b;
}
export function remotionRuntimeEnv(enginePath: string, options: { env?: Record<string, string | undefined>; expectedProfileSha256?: string } = {}): Record<string, string> {
  const engine = checked(enginePath, true); const root = container(engine);
  const pointer = join(root, "current.json"); checked(pointer, false);
  const p = JSON.parse(readFileSync(pointer, "utf8"));
  if (p.schemaVersion !== 1 || p.preparedBy !== OWNER || !validHash(p.snapshot)) fail("未知运行时指针");
  const snapshot = join(root, p.snapshot); const b = bindingAt(engine, snapshot);
  if (options.expectedProfileSha256 && options.expectedProfileSha256 !== b.profileSha256) fail("资源profile已变更，请并排修复");
  const current = envValue(options.env ?? process.env, "NODE_OPTIONS") ?? "";
  const preload = join(snapshot, "preload.cjs").replace(/\\/g, "/");
  if (/[\r\n\0"]/u.test(preload)) fail("预载路径非法");
  return { NODE_OPTIONS: `${current}${current ? " " : ""}--require="${preload}"`, VIDEOCLAW_PORT_REMOTION_BINDING: join(snapshot, "binding.json") };
}
const PROBE_SOURCE = `const fs=require('node:fs');
(async()=>{const p=require('./preload.cjs').apply(true);const b=JSON.parse(fs.readFileSync(process.env.VIDEOCLAW_PORT_REMOTION_BINDING,'utf8'));const r=require(require('node:path').join(b.enginePath,'remotion/node_modules/@remotion/renderer'));const m=await r.getVideoMetadata(process.argv[2],{binariesDirectory:p.binariesDirectory,logLevel:'error'});if(m.width!==16||m.height!==16)throw new Error('native compositor metadata不符');const browser=await r.openBrowser('chrome',{browserExecutable:p.browserExecutable,chromeMode:p.chromeMode,logLevel:'error'});await browser.close({silent:true});console.log(JSON.stringify({portRemotionReady:true,nodeArch:process.arch,width:m.width,height:m.height}));})().catch(e=>{console.error(e.stack);process.exitCode=1;});\n`;

/** 原子、版本化安装；探针失败不翻指针，不修改既有源码/用户文件。 */
export async function installRemotionRuntime(enginePath: string, o: {
  runtimeDirectory: string; tools: { ffmpeg: string; ffprobe: string }; env: Record<string, string | undefined>; run: Runner;
}): Promise<{ profileSha256: string; snapshot: string }> {
  const engine = checked(enginePath, true);
  const source = readRemotionProfile(o.runtimeDirectory);
  const browser = resolveNativeBrowser(o.env);
  for (const item of source.profile.rendererFiles) {
    const file = checked(join(engine, "remotion", "node_modules", ...item.path.split("/")), false);
    if (hash(readFileSync(file)) !== item.sha256) fail(`目标npm文件不符：${item.path}`);
  }
  const root = container(engine, true); const pointer = join(root, "current.json");
  const lock = join(root, ".install-lock");
  let lockFd: number;
  try { lockFd = openSync(lock, "wx"); } catch (error) { throw new Error("原生 Remotion：同引擎安装锁被占用，请确认另一实例退出；残留锁应通过并排修复处理", { cause: error }); }
  let stage = ""; let created: string | undefined;
  let probeDir: string | undefined;
  try {
    writeFileSync(lockFd, JSON.stringify({ preparedBy: OWNER, pid: process.pid }));
    if (optional(pointer)) { const p = JSON.parse(readFileSync(pointer, "utf8")); if (p.preparedBy !== OWNER || !validHash(p.snapshot)) fail("拒绝覆盖未知运行时指针"); bindingAt(engine, join(root, p.snapshot), false); }
    stage = mkdtempSync(join(root, ".staging-"));
    probeDir = mkdtempSync(join(engine, ".port-remotion-probe-"));
    const files: Entry[] = []; const copied = new Map<string, string>(); const bin = join(stage, "bin"); mkdirSync(bin);
    const add = (relative: string, sourcePath: string, expectedHash: string) => {
      const target = join(stage, ...relative.split("/")); mkdirSync(dirname(target), { recursive: true });
      copyFileSync(checked(sourcePath, false), target, constants.COPYFILE_EXCL);
      const actual = hash(readFileSync(target));
      if (actual !== expectedHash) fail(`资源复制后SHA不符：${relative}`);
      files.push({ path: relative, sha256: actual });
    };
    for (const file of source.profile.files) {
      const dest = file.path.endsWith(".dll") || file.path.endsWith(".exe") ? `bin/${file.path}` : file.path;
      add(dest, join(source.root, ...file.path.split("/")), file.sha256);
      if (dest.startsWith("bin/")) copied.set(file.path.toLowerCase(), file.sha256);
    }
    for (const tool of ["ffmpeg", "ffprobe"] as const) {
      const selected = envValue(o.env, tool === "ffmpeg" ? "VIDEOCLAW_PORT_FFMPEG" : "VIDEOCLAW_PORT_FFPROBE");
      const path = checked(selected?.trim() || o.tools[tool], false); pe(readFileSync(path), path);
      if (!copyBootstrapToolSnapshot(path, tool, bin, copied)) {
        const stagedTool = join(bin, `${tool}.exe`);
        copyFileSync(path, stagedTool, constants.COPYFILE_EXCL);
        const stagedBytes = readFileSync(checked(stagedTool, false)); pe(stagedBytes, tool);
        const stagedHash = hash(stagedBytes);
        const version = await o.run(stagedTool, ["-version"], { cwd: engine, env: o.env, timeoutMs: 15000 });
        if (hash(readFileSync(stagedTool)) !== stagedHash) fail(`静态能力检查期间工具字节变动：${tool}`);
        if (!version.includes("--disable-shared") || !version.includes("--enable-static")) fail(`未提供共享工具闭包清单：${tool}`);
      }
    }
    // 工具闭包由既有严格snapshot函数复制；统一生成本次安装清单并拒绝同名非ARM项。
    for (const name of readdirSync(bin)) {
      const bytes = readFileSync(checked(join(bin, name), false)); pe(bytes, name);
      const path = `bin/${name}`; if (!files.some((f) => f.path === path)) files.push({ path, sha256: hash(bytes) });
    }
    writeFileSync(join(stage, "profile.json"), source.bytes, { flag: "wx" }); files.push({ path: "profile.json", sha256: source.profileSha256 });
    writeFileSync(join(stage, "preload.cjs"), REMOTION_PRELOAD_SOURCE, { flag: "wx" }); files.push({ path: "preload.cjs", sha256: hash(REMOTION_PRELOAD_SOURCE) });
    writeFileSync(join(stage, "probe.cjs"), PROBE_SOURCE, { flag: "wx" }); files.push({ path: "probe.cjs", sha256: hash(PROBE_SOURCE) });
    files.sort((a, b) => a.path.localeCompare(b.path));
    const b: Binding = { schemaVersion: 1, preparedBy: OWNER, enginePath: engine, profileSha256: source.profileSha256, browser: { path: browser, sha256: hash(readFileSync(browser)) }, rendererFiles: source.profile.rendererFiles, files };
    const id = hash(JSON.stringify(b)); const final = join(root, id);
    writeFileSync(join(stage, "binding.json"), JSON.stringify(b), { flag: "wx" });
    if (optional(final)) { bindingAt(engine, final); rmSync(stage, { recursive: true }); stage = ""; }
    else { renameSync(stage, final); stage = ""; created = final; }
    bindingAt(engine, final);
    const node = checked(join(engine, ".port-node", "node.exe"), false); pe(readFileSync(node), node);
    const media = join(probeDir, "probe.mp4");
    const ffmpeg = join(final, "bin", "ffmpeg.exe");
    await o.run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=size=16x16:rate=1", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", media], { cwd: engine, env: o.env, timeoutMs: 30000 });
    const preload = join(final, "preload.cjs").replace(/\\/g, "/");
    const currentOptions = envValue(o.env, "NODE_OPTIONS") ?? "";
    const probeEnv = { ...o.env, NODE_OPTIONS: `${currentOptions}${currentOptions ? " " : ""}--require="${preload}"`, VIDEOCLAW_PORT_REMOTION_BINDING: join(final, "binding.json") };
    const result = await o.run(node, [join(final, "probe.cjs"), media], { cwd: engine, env: probeEnv, timeoutMs: 60000 });
    const last = result.trim().split(/\r?\n/).reverse().find((line) => line.startsWith("{"));
    const verified = JSON.parse(last ?? "{}");
    if (verified.portRemotionReady !== true || verified.nodeArch !== "arm64") fail("原生compositor/浏览器能力探针没有通过");
    // 探针后再次验证，期间任何源模块/目标文件漂移都不激活。
    bindingAt(engine, final);
    const temporary = join(root, `.pointer-${randomUUID()}.json`);
    try { writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, preparedBy: OWNER, snapshot: id }), { flag: "wx" }); renameSync(temporary, pointer); }
    finally { if (optional(temporary)) rmSync(temporary); }
    created = undefined;
    return { profileSha256: source.profileSha256, snapshot: id };
  } finally {
    try {
      if (stage) rmSync(stage, { recursive: true, force: true });
      if (created) rmSync(created, { recursive: true, force: true });
      if (probeDir) rmSync(probeDir, { recursive: true, force: true });
    } finally { closeSync(lockFd); rmSync(lock); }
  }
}
