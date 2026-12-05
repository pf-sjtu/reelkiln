import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { REMOTION_PRELOAD_SOURCE } from "../src/shared/remotion-preload-source.mjs";
import { REQUIRED_REMOTION_FILES, REQUIRED_RENDERER_FILES } from "../src/shared/remotion-profile.mjs";

// 只验证 controlled scope / guard / config priority，不做视频或原生能力验收。
// VM 仅替换 process 平台字段；FS、摘要、CJS require 均为真实操作。
// fake AA64 PE 只有静态头，绝不执行；CI 不依赖本机另装的 ARM64 Node。
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const OPTIONS = [
  ["browser-executable", "browserExecutableOption", null, "browserExecutable"],
  ["binaries-directory", "binariesDirectoryOption", null, "binariesDirectory"],
  ["chrome-mode", "chromeModeOption", "headless-shell", "chromeMode"],
];
const BINARIES = [...REQUIRED_REMOTION_FILES, "ffmpeg.exe", "ffprobe.exe"];
const put = (path, bytes) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
};
const save = (path, value) => put(path, JSON.stringify(value));
function fakeAA64PE(machine = 0xaa64) {
  const bytes = Buffer.alloc(128);
  bytes.write("MZ");
  bytes.writeUInt32LE(64, 60);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(machine, 68);
  return bytes;
}
function snapshot(root) {
  const rows = [];
  function walk(dir, prefix = "") {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const relative = prefix + name;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) rows.push([relative, "link", readlinkSync(full)]);
      else if (stat.isDirectory()) { rows.push([relative, "directory"]); walk(full, relative + "/"); }
      else rows.push([relative, "file", hash(readFileSync(full)), stat.mtimeMs]);
    }
  }
  walk(root);
  return rows;
}
function optionSource(name, key, fallback) {
  // 最小 CJS fixture：真实 getValue({commandLine}) / setConfig(value) 形状及 CLI > config > default。
  return `let configured;\nexports.${key} = {\n` +
    `  setConfig(value) { configured = value; },\n` +
    `  getValue({commandLine = {}} = {}) {\n` +
    `    if (commandLine[${JSON.stringify(name)}] !== undefined) return {source: 'cli', value: commandLine[${JSON.stringify(name)}]};\n` +
    `    if (configured !== undefined) return {source: 'config', value: configured};\n` +
    `    return {source: 'default', value: ${JSON.stringify(fallback)}};\n` +
    `  }\n};\n`;
}
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "remotion-preload-中文 空格-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const engine = join(base, "engine");
  const root = join(engine, ".port-remotion", "a".repeat(64));
  const modules = join(engine, "remotion", "node_modules");
  const entry = join(modules, "@remotion/cli/remotion-cli.js");
  const preload = join(root, "preload.cjs");
  const bindingPath = join(root, "binding.json");
  const browser = join(base, "browser", "chrome.exe");
  const sourceFor = (relative) => {
    if (relative.endsWith("package.json")) return JSON.stringify({
      name: relative.slice(0, -"/package.json".length), version: "4.0.505",
    });
    if (relative === "@remotion/cli/remotion-cli.js") return "throw new Error('测试不得执行 Remotion CLI');\n";
    if (relative.endsWith("audio-codec.js")) return "exports.mapAudioCodecToFfmpegAudioCodecName = (codec) => ({aac: 'libfdk_aac', mp3: 'libmp3lame', opus: 'libopus', pcm: 'pcm_s16le', flac: 'flac'}[codec] ?? codec);\n";
    const row = OPTIONS.find(([name]) => relative.endsWith("/" + name + ".js"));
    assert(row, relative);
    return optionSource(...row);
  };
  for (const relative of REQUIRED_RENDERER_FILES) put(join(modules, relative), sourceFor(relative));
  for (const name of BINARIES) put(join(root, "bin", name), fakeAA64PE());
  put(browser, fakeAA64PE());
  put(preload, REMOTION_PRELOAD_SOURCE);
  const rendererFiles = REQUIRED_RENDERER_FILES.map((path) => ({ path, sha256: hash(readFileSync(join(modules, path))) }));
  const profile = {
    schemaVersion: 1, targetId: "win32-arm64", status: "ready",
    preparedBy: "reelkiln.promote-remotion-native", rendererVersion: "4.0.505", aacEncoder: "aac",
    files: REQUIRED_REMOTION_FILES.map((path) => ({ path, sha256: hash(fakeAA64PE()) })),
    rendererFiles,
  };
  save(join(root, "profile.json"), profile);
  const binding = {
    schemaVersion: 1, preparedBy: "reelkiln.install-remotion-native", enginePath: engine,
    profileSha256: hash(readFileSync(join(root, "profile.json"))),
    browser: { path: browser, sha256: hash(readFileSync(browser)) },
    rendererFiles: rendererFiles.map((item) => ({ ...item })),
    files: ["profile.json", "preload.cjs", ...BINARIES.map((name) => "bin/" + name)].map((path) => ({
      path, sha256: hash(readFileSync(join(root, path))),
    })),
  };
  const localRequire = createRequire(preload);
  const f = {
    base, engine, root, modules, entry, preload, browser, binding, bindingPath,
    save() { save(bindingPath, binding); },
    relockFile(relative) {
      binding.files.find((item) => item.path === relative).sha256 = hash(readFileSync(join(root, relative)));
      f.save();
    },
    relockRef(relative) {
      binding.rendererFiles.find((item) => item.path === relative).sha256 = hash(readFileSync(join(modules, relative)));
      const profilePath = join(root, "profile.json");
      const profile = JSON.parse(readFileSync(profilePath, "utf8"));
      profile.rendererFiles = binding.rendererFiles.map((item) => ({ ...item }));
      save(profilePath, profile);
      binding.profileSha256 = hash(readFileSync(profilePath));
      f.relockFile("profile.json");
    },
    option(name, key) { return localRequire(join(modules, "@remotion/renderer/dist/options", name + ".js"))[key]; },
    audio() { return localRequire(join(modules, "@remotion/renderer/dist/options/audio-codec.js")); },
    run({ force = false, argvEntry = entry, bound = true, platform = "win32", arch = "arm64", bindingFile = bindingPath } = {}) {
      const before = snapshot(base);
      const loaded = [];
      const module = { exports: {} };
      const context = vm.createContext({
        module,
        require(specifier) { loaded.push(specifier); return localRequire(specifier); },
        process: {
          env: bound ? { VIDEOCLAW_PORT_REMOTION_BINDING: bindingFile } : {},
          argv: [process.execPath, argvEntry], platform, arch,
        },
      });
      try {
        vm.runInContext(REMOTION_PRELOAD_SOURCE, context, { filename: preload, timeout: 1500 });
        const result = force ? module.exports.apply(true) : undefined;
        return { result, loaded, api: module.exports };
      } finally {
        // 包含失败路径：预加载不得修改 binding、资源、npm fixture 或浏览器。
        assert.deepEqual(snapshot(base), before, "预加载修改了 fixture 文件/mtime");
      }
    },
  };
  f.save();
  return f;
}
function assertUnloaded(result) {
  assert.deepEqual(result.loaded, ["node:fs", "node:path", "node:crypto"]);
  assert.equal(result.api.apply(), null);
}
function makeLink(t, target, path, directory = false) {
  try {
    symlinkSync(target, path, directory ? (process.platform === "win32" ? "junction" : "dir") : "file");
    return true;
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) {
      t.skip(`系统不允许创建真实链接：${error.code}`);
      return false;
    }
    throw error;
  }
}

test("fixture 固定 7 个真实 npm 引用与 10 个静态 AA64 资源", (t) => {
  const f = fixture(t);
  assert.deepEqual([...REQUIRED_RENDERER_FILES], [
    "@remotion/renderer/package.json", "@remotion/cli/package.json", "@remotion/cli/remotion-cli.js",
    "@remotion/renderer/dist/options/audio-codec.js", "@remotion/renderer/dist/options/browser-executable.js",
    "@remotion/renderer/dist/options/binaries-directory.js", "@remotion/renderer/dist/options/chrome-mode.js",
  ]);
  assert.equal(BINARIES.length, 10);
  assert.equal(f.binding.files.length, 12);
  assert.equal(hash(readFileSync(f.preload)), hash(REMOTION_PRELOAD_SOURCE));
});

for (const name of ["ordinary.cjs", "npx-cli.js", "npm-cli.js"]) {
  test(`VM 纯环境单元模拟：${name} 不访问无效绑定、不加载 Remotion`, (t) => {
    const f = fixture(t);
    const result = f.run({ argvEntry: join(f.base, name), bindingFile: join(f.base, "不存在.json") });
    assertUnloaded(result);
  });
}
test("VM 纯环境单元模拟：没有 argv[1] 或没有绑定均 no-op", (t) => {
  const f = fixture(t);
  assertUnloaded(f.run({ argvEntry: "" }));
  const result = f.run({ bound: false });
  assertUnloaded(result);
  assert.equal(result.api.apply(true), null);
});
test("VM 纯环境单元模拟：受控目标外同名 CLI 在合法绑定下 no-op", (t) => {
  const f = fixture(t);
  const foreign = join(f.base, "foreign", "remotion-cli.js");
  put(foreign, "throw new Error('不能执行');");
  assertUnloaded(f.run({ argvEntry: foreign }));
});
test("VM 纯环境单元模拟：目标外同名 CLI 遇缺失绑定当前会先报 ENOENT", (t) => {
  const f = fixture(t);
  const foreign = join(f.base, "foreign", "remotion-cli.js");
  put(foreign, "");
  assert.throws(() => f.run({ argvEntry: foreign, bindingFile: join(f.base, "missing.json") }), { code: "ENOENT" });
});

for (const bound of [false, true]) {
  test(`真实 child Node：普通脚本 ${bound ? "有绑定" : "无绑定"} 0 退出且不加载 Remotion`, (t) => {
    const f = fixture(t);
    const script = join(f.base, "ordinary.cjs");
    put(script, `const assert = require('node:assert/strict');\n` +
      `const p = require(${JSON.stringify(f.preload)});\n` +
      `assert.equal(p.apply(), null);\n` +
      `assert.equal(Object.keys(require.cache).some(x => x.includes('@remotion')), false);\n` +
      `console.log(JSON.stringify({ok:true, platform:process.platform, arch:process.arch}));\n`);
    const env = { ...process.env, NODE_OPTIONS: "" };
    delete env.VIDEOCLAW_PORT_REMOTION_BINDING;
    if (bound) env.VIDEOCLAW_PORT_REMOTION_BINDING = f.bindingPath;
    const parentEnv = { NODE_OPTIONS: process.env.NODE_OPTIONS, binding: process.env.VIDEOCLAW_PORT_REMOTION_BINDING };
    const before = snapshot(f.base);
    const result = spawnSync(process.execPath, ["--require", f.preload, script], {
      env, encoding: "utf8", timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, platform: process.platform, arch: process.arch });
    assert.deepEqual(snapshot(f.base), before);
    assert.deepEqual({ NODE_OPTIONS: process.env.NODE_OPTIONS, binding: process.env.VIDEOCLAW_PORT_REMOTION_BINDING }, parentEnv);
  });
}

for (const force of [false, true]) {
  test(`VM 纯环境单元模拟：${force ? "显式 apply(true) 探针" : "选定 CLI 自动 apply"} 配置和 AAC 映射`, (t) => {
    const f = fixture(t);
    const audio = f.audio();
    const codecs = ["mp3", "opus", "pcm", "flac", "unknown"];
    const before = codecs.map((codec) => audio.mapAudioCodecToFfmpegAudioCodecName(codec));
    assert.equal(audio.mapAudioCodecToFfmpegAudioCodecName("aac"), "libfdk_aac");
    const result = f.run({ force, argvEntry: force ? join(f.base, "probe.cjs") : f.entry });
    const expected = { browserExecutable: f.browser, binariesDirectory: join(f.root, "bin"), chromeMode: "chrome-for-testing", aacEncoder: "aac" };
    const applied = force ? result.result : result.api.apply();
    assert.deepEqual(JSON.parse(JSON.stringify(applied)), expected);
    assert.strictEqual(result.api.apply(true), applied, "成功后重复 apply 必须复用结果");
    for (const [name, key, , output] of OPTIONS) {
      const configured = f.option(name, key).getValue({ commandLine: {} });
      // 返回对象属于 VM realm；严格验证字段，不把不同 realm 的原型当成业务失败。
      assert.deepEqual(Object.keys(configured).sort(), ["source", "value"]);
      assert.equal(configured.source, "config");
      assert.equal(configured.value, expected[output]);
    }
    assert.equal(audio.mapAudioCodecToFfmpegAudioCodecName("aac"), "aac");
    assert.deepEqual(codecs.map((codec) => audio.mapAudioCodecToFfmpegAudioCodecName(codec)), before);
    assert(!result.loaded.includes(f.entry), "预加载不能执行 CLI fixture");
  });
}

for (const [name, key, , output] of OPTIONS) {
  for (const source of ["cli", "config"]) {
    for (const conflict of [false, true]) {
      test(`VM 纯环境单元模拟：${name} 显式 ${source} ${conflict ? "冲突拒绝且不覆盖" : "同值保留来源"}`, (t) => {
        const f = fixture(t);
        const expected = { browserExecutable: f.browser, binariesDirectory: join(f.root, "bin"), chromeMode: "chrome-for-testing" }[output];
        const value = conflict ? "显式其他值" : expected;
        const object = f.option(name, key);
        const original = object.getValue;
        if (source === "config") object.setConfig(value);
        const args = { commandLine: source === "cli" ? { [name]: value } : {} };
        f.run();
        if (conflict) assert.throws(() => object.getValue(args), /显式 .* 配置与已验证运行时冲突/);
        else assert.deepEqual(object.getValue(args), { source, value });
        assert.deepEqual(original(args), { source, value }, "原 CLI/config 值不能被覆盖");
      });
    }
  }
}
test("VM 纯环境单元模拟：CLI 同值优先于冲突 config，移除 CLI 后拒绝 config", (t) => {
  const f = fixture(t);
  const object = f.option("browser-executable", "browserExecutableOption");
  object.setConfig("冲突 config");
  f.run();
  assert.deepEqual(object.getValue({ commandLine: { "browser-executable": f.browser } }), { source: "cli", value: f.browser });
  assert.throws(() => object.getValue({ commandLine: {} }), /显式 browser-executable/);
});

for (const [platform, arch] of [["win32", "x64"], ["win32", "ia32"], ["linux", "arm64"], ["darwin", "arm64"]]) {
  test(`VM 纯环境单元模拟：非原生目标 ${platform}/${arch} 在 require options 前拒绝`, (t) => {
    const f = fixture(t);
    assert.throws(() => f.run({ platform, arch, force: true, argvEntry: join(f.base, "probe.cjs") }), /只允许原生Windows ARM64 Node/);
    const object = f.option("browser-executable", "browserExecutableOption");
    assert.deepEqual(object.getValue({ commandLine: {} }), { source: "default", value: null });
    assert.equal(f.audio().mapAudioCodecToFfmpegAudioCodecName("aac"), "libfdk_aac");
  });
}

for (const relative of REQUIRED_RENDERER_FILES) {
  test(`锁定 npm 摘要漂移拒绝：${relative}`, (t) => {
    const f = fixture(t);
    put(join(f.modules, relative), "摘要已改变");
    assert.throws(() => f.run(), /锁定npm文件已改变/);
  });
  test(`npm 文件缺失拒绝：${relative}`, (t) => {
    const f = fixture(t);
    rmSync(join(f.modules, relative));
    assert.throws(() => f.run(), { code: "ENOENT" });
  });
  test(`binding 缺少 npm 引用拒绝：${relative}`, (t) => {
    const f = fixture(t);
    f.binding.rendererFiles = f.binding.rendererFiles.filter((item) => item.path !== relative);
    f.save();
    assert.throws(() => f.run(), /npm锁定引用不完整|绑定与profile不符/);
  });
}
for (const pkg of ["renderer", "cli"]) {
  test(`版本漂移即使重锁摘要也拒绝：${pkg}`, (t) => {
    const f = fixture(t);
    const relative = `@remotion/${pkg}/package.json`;
    save(join(f.modules, relative), { name: `@remotion/${pkg}`, version: "4.0.506" });
    f.relockRef(relative);
    assert.throws(() => f.run(), /Remotion版本不是4.0.505/);
  });
}
for (const [name, key] of OPTIONS) {
  test(`option 接口漂移拒绝：${name}`, (t) => {
    const f = fixture(t);
    const relative = `@remotion/renderer/dist/options/${name}.js`;
    put(join(f.modules, relative), `exports.${key} = {getValue() {return {source:'default', value:null};}};`);
    f.relockRef(relative);
    assert.throws(() => f.run(), /option接口漂移/);
  });
}
test("AAC 原映射漂移拒绝", (t) => {
  const f = fixture(t);
  const relative = "@remotion/renderer/dist/options/audio-codec.js";
  put(join(f.modules, relative), "exports.mapAudioCodecToFfmpegAudioCodecName = () => 'aac';");
  f.relockRef(relative);
  assert.throws(() => f.run(), /AAC映射接口漂移/);
});

for (const relative of ["preload.cjs", "profile.json", ...BINARIES.map((name) => "bin/" + name)]) {
  test(`snapshot 摘要漂移拒绝：${relative}`, (t) => {
    const f = fixture(t);
    put(join(f.root, relative), "改变字节");
    assert.throws(() => f.run(), /安装文件SHA变化/);
  });
  test(`snapshot 缺文件拒绝：${relative}`, (t) => {
    const f = fixture(t);
    rmSync(join(f.root, relative));
    assert.throws(() => f.run(), { code: "ENOENT" });
  });
}
test("独立 profileSha256 不符拒绝", (t) => {
  const f = fixture(t);
  f.binding.profileSha256 = "b".repeat(64); f.save();
  assert.throws(() => f.run(), /原生profile变化/);
});
for (const name of BINARIES) {
  test(`静态 PE 拒绝 x64，即使重锁摘要：${name}`, (t) => {
    const f = fixture(t);
    put(join(f.root, "bin", name), fakeAA64PE(0x8664));
    f.relockFile("bin/" + name);
    assert.throws(() => f.run(), /不是原生ARM64/);
  });
  test(`必需二进制缺声明且删文件拒绝：${name}`, (t) => {
    const f = fixture(t);
    const relative = "bin/" + name;
    f.binding.files = f.binding.files.filter((item) => item.path !== relative);
    rmSync(join(f.root, relative)); f.save();
    assert.throws(() => f.run(), /安装树缺少二进制|原生资源与profile字节不符/);
  });
}
for (const [label, bytes] of [
  ["非 MZ", Buffer.from("不是 PE")], ["x64", fakeAA64PE(0x8664)],
  ["越界 offset", (() => { const b = fakeAA64PE(); b.writeUInt32LE(0xffffffff, 60); return b; })()],
]) {
  test(`浏览器静态 PE 拒绝：${label}（摘要匹配）`, (t) => {
    const f = fixture(t);
    put(f.browser, bytes); f.binding.browser.sha256 = hash(bytes); f.save();
    assert.throws(() => f.run(), /PE非法|不是原生ARM64/);
  });
}
test("浏览器字节改变拒绝", (t) => {
  const f = fixture(t);
  const bytes = fakeAA64PE(); bytes[100] = 1; put(f.browser, bytes);
  assert.throws(() => f.run(), /浏览器已改变/);
});
test("浏览器缺失拒绝", (t) => {
  const f = fixture(t); rmSync(f.browser);
  assert.throws(() => f.run(), { code: "ENOENT" });
});
for (const relative of ["unknown.txt", "bin/unknown.dll", "empty/"]) {
  test(`snapshot 未声明内容拒绝：${relative}`, (t) => {
    const f = fixture(t);
    if (relative.endsWith("/")) mkdirSync(join(f.root, relative));
    else put(join(f.root, relative), "未知");
    assert.throws(() => f.run(), /未声明安装文件|未声明安装目录/);
  });
}
for (const [label, mutate, pattern] of [
  ["schema", (f) => { f.binding.schemaVersion = 2; }, /绑定格式非法/],
  ["preparedBy", (f) => { f.binding.preparedBy = "foreign"; }, /绑定格式非法/],
  ["profile hash 格式", (f) => { f.binding.profileSha256 = "z".repeat(64); }, /绑定格式非法/],
  ["文件重复", (f) => { f.binding.files.push({ ...f.binding.files[0] }); }, /越界\/重复/],
  ["文件路径越界", (f) => { f.binding.files[0].path = "../escape"; }, /路径\/SHA非法/],
  ["文件 hash 格式", (f) => { f.binding.files[0].sha256 = "no"; }, /路径\/SHA非法/],
  ["npm重复", (f) => { f.binding.rendererFiles[0] = { ...f.binding.rendererFiles[1] }; }, /npm锁定引用不完整|绑定与profile不符/],
]) {
  test(`绑定拒绝：${label}`, (t) => {
    const f = fixture(t); mutate(f); f.save();
    assert.throws(() => f.run(), pattern);
  });
}
test("绑定 snapshot 目录名非 64hex 拒绝", (t) => {
  const f = fixture(t);
  const moved = join(dirname(f.root), "not-a-hash"); renameSync(f.root, moved);
  assert.throws(() => f.run({ bindingFile: join(moved, "binding.json") }), /绑定不在受控引擎目录/);
});
test("绑定文件名不是 binding.json 拒绝", (t) => {
  const f = fixture(t);
  const alias = join(f.root, "other.json"); put(alias, readFileSync(f.bindingPath));
  assert.throws(() => f.run({ bindingFile: alias }), /绑定不在受控引擎目录/);
});
for (const kind of ["snapshot-file", "bin-directory", "browser", "npm-option", "binding", "snapshot-root"]) {
  test(`真实链接/junction 拒绝：${kind}`, (t) => {
    const f = fixture(t);
    const directory = kind === "bin-directory" || kind === "snapshot-root";
    const destination = {
      "snapshot-file": join(f.root, "preload.cjs"), "bin-directory": join(f.root, "bin"),
      browser: f.browser, "npm-option": join(f.modules, "@remotion/renderer/dist/options/browser-executable.js"),
      binding: f.bindingPath, "snapshot-root": f.root,
    }[kind];
    const target = join(f.base, "链接原材料"); renameSync(destination, target);
    if (!makeLink(t, target, destination, directory)) return;
    assert.throws(() => f.run(), /路径不是非链接普通文件\/目录|安装树含链接/);
  });
}
