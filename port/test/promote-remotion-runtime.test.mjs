import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  readRemotionProfile, REQUIRED_REMOTION_FILES as NATIVE,
  REQUIRED_RENDERER_FILES as RENDERER,
} from "../src/shared/remotion-profile.mjs";

// 不构建、不接触实际 SDK/engine；每个 Python 命令都有独立超时。
const SCRIPT = fileURLToPath(new URL("../tools/promote-remotion-runtime.py", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hashFile = (path) => hash(readFileSync(path));
const put = (path, bytes) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
};
const save = (path, value) => put(path, JSON.stringify(value));
function pe(name, machine = 0xaa64) {
  const bytes = Buffer.alloc(256);
  bytes.write("MZ");
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(machine, 68);
  bytes.write(name, 100);
  return bytes;
}
function snapshot(root) {
  const rows = {};
  function walk(dir, prefix = "") {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const rel = prefix + name;
      const info = lstatSync(path);
      if (info.isDirectory() && !info.isSymbolicLink()) walk(path, rel + "/");
      else rows[rel] = hashFile(path);
    }
  }
  walk(root);
  return rows;
}
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "晋升 Remotion 隔离-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const sdk = join(base, "源 SDK 中文 空格");
  const engine = join(base, "引擎 空格");
  const out = join(base, "资源 父目录", "win32-arm64");
  const exe = join(base, "编译", "remotion.exe");
  const buildPath = join(base, "报告", "build.json");
  const sdkPath = join(base, "报告", "sdk.json");
  const renderPath = join(base, "报告", "render.json");
  const build = {
    target: "aarch64-pc-windows-msvc", compiled: true,
    sdk, executable: exe, sha256: hash(pe("remotion.exe")), machine: "0xaa64",
  };
  const sdkReport = { ok: true, target: "win32-arm64", same_build_inputs_verified: true, sdk, files: [] };
  const render = {
    ok: true, target: "win32-arm64", render_smoke_passed: true, full_application_ok: false,
    render: { ok: true, node_arch: "arm64", compatibility: { rendererVersion: "4.0.505", aacEncoder: "aac" } },
    runtime_inputs: { files: [] },
  };
  put(exe, pe("remotion.exe"));
  for (const name of NATIVE) {
    const source = name === "remotion.exe" ? exe : join(sdk, "bin", name);
    const bytes = pe(name);
    put(source, bytes);
    render.runtime_inputs.files.push({ target: name, source, sha256: hash(bytes), machine: "0xaa64" });
    if (name !== "remotion.exe") {
      sdkReport.files.push({ path: `bin/${name}`, build_source: join(base, "构建树", name), sha256: hash(bytes) });
    }
  }
  for (const name of ["ffmpeg.exe", "ffprobe.exe"]) {
    const source = join(base, "CLI", name);
    put(source, pe(name));
    render.runtime_inputs.files.push({ target: name, source, sha256: hashFile(source), machine: "0xaa64" });
  }
  put(join(sdk, "licenses", "FFmpeg", "COPYING.LGPLv2.1"), "源许可证\n许可条款原文保留\n");
  put(join(sdk, "licenses", "LICENSE.md"), "来源及限制\n");
  for (const name of RENDERER) {
    const path = join(engine, "remotion", "node_modules", name);
    if (name.endsWith("package.json")) {
      save(path, { name: name.slice(0, -"/package.json".length), version: "4.0.505" });
    } else {
      // 如果 producer 错误执行任一 npm 引用，立即失败；这里只应该读取字节。
      put(path, `throw new Error('输入代码不得执行：${name}');\n`);
    }
  }
  const f = {
    base, sdk, engine, out, exe, build, sdkReport, render,
    buildPath, sdkPath, renderPath,
    sync() { save(buildPath, build); save(sdkPath, sdkReport); save(renderPath, render); },
    argv(extra = []) {
      return ["--build-info", buildPath, "--sdk-audit", sdkPath, "--render-audit", renderPath,
        "--sdk-dir", sdk, "--engine-dir", engine, "--out", out, "--node", process.execPath, ...extra];
    },
    run(extra = [], harness) {
      const result = spawnSync("python", harness ? [harness, SCRIPT, ...f.argv(extra)] : [SCRIPT, ...f.argv(extra)], {
        encoding: "utf8", timeout: 15000, windowsHide: true,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null, result.stderr);
      assert.equal(result.stderr, "", result.stderr);
      let json;
      try { json = JSON.parse(result.stdout); }
      catch { assert.fail(`不是 JSON 输出：${result.stdout}`); }
      assert.equal(json.ok, result.status === 0, result.stdout);
      return { ...result, json };
    },
  };
  f.sync();
  return f;
}
function rejects(f, pattern) {
  const r = f.run();
  assert.equal(r.status, 1, r.stdout);
  if (pattern) assert.match(r.json.error, pattern);
  assert(!existsSync(f.out));
}
function noDebris(f) {
  const parent = dirname(f.out);
  if (existsSync(parent)) {
    assert.deepEqual(readdirSync(parent).filter((name) => /\.(staging|backup)-/.test(name)), []);
  }
}
function link(t, target, path, directory = false) {
  try { symlinkSync(target, path, directory && process.platform === "win32" ? "junction" : directory ? "dir" : "file"); }
  catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) {
      t.skip(`系统不允许创建链接：${error.code}`);
      return false;
    }
    throw error;
  }
  return true;
}
function harness(f, mode) {
  const path = join(f.base, "故障注入.py");
  // 只在独立 Python 进程内拦截测试模块；不修改 producer 或共享门禁。
  put(path, `import importlib.util, pathlib, sys\n` +
    `script = sys.argv.pop(1)\n` +
    `spec = importlib.util.spec_from_file_location("producer", script)\n` +
    `m = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\n` +
    (mode === "validator" ?
      `original = m.check_profile\ndef check(node, directory):\n` +
      `    if ".staging-" in directory.name: raise ValueError("注入 staging 门禁失败")\n` +
      `    return original(node, directory)\nm.check_profile = check\n` :
      mode === "rename" ?
        `original = m.os.rename\ndef rename(source, target):\n` +
        `    if ".staging-" in pathlib.Path(source).name: raise OSError("注入 rename 失败")\n` +
        `    return original(source, target)\nm.os.rename = rename\n` :
        mode === "concurrent" ?
          `original = m.check_profile\ndef check(node, directory):\n` +
          `    result = original(node, directory)\n` +
          `    if ".staging-" in directory.name: (directory.parent / "win32-arm64" / "unknown.txt").write_text("脏文件")\n` +
          `    return result\nm.check_profile = check\n` :
          `original = m.check_profile\ndef check(node, directory):\n` +
          `    if ".staging-" in directory.name: raise PermissionError("注入目录权限失败")\n` +
          `    return original(node, directory)\nm.check_profile = check\n`) +
    `raise SystemExit(m.main())\n`);
  return path;
}

test("中文空格目录：真实 subprocess 晋升、精确 schema、7 npm 摘要、许可保留及 provenance 边界", (t) => {
  const f = fixture(t);
  const sourcesBefore = [snapshot(f.sdk), snapshot(f.engine), hashFile(f.exe)];
  const r = f.run();
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(Object.keys(r.json).sort(), ["ok", "output", "profileSha256", "files", "scope"].sort());
  const validated = readRemotionProfile(f.out);
  const profile = validated.profile;
  assert.deepEqual(Object.keys(profile).sort(), ["schemaVersion", "targetId", "status", "preparedBy",
    "rendererVersion", "aacEncoder", "files", "rendererFiles"].sort());
  assert.equal(validated.profileSha256, r.json.profileSha256);
  assert.equal(profile.preparedBy, "reelkiln.promote-remotion-native");
  assert.equal(profile.files.length, 11); // native 8 + license 2 + provenance 1
  assert.equal(r.json.files, 11);
  assert.deepEqual(profile.rendererFiles, RENDERER.map((path) => ({
    path, sha256: hashFile(join(f.engine, "remotion/node_modules", path)),
  })));
  assert.equal(profile.rendererVersion, "4.0.505");
  assert.equal(profile.aacEncoder, "aac");
  assert.deepEqual(readFileSync(join(f.out, "licenses/FFmpeg/COPYING.LGPLv2.1")),
    readFileSync(join(f.sdk, "licenses/FFmpeg/COPYING.LGPLv2.1")));
  assert(!existsSync(join(f.out, "node_modules")));
  assert(!existsSync(join(f.out, "ffmpeg.exe")));
  const provenance = JSON.parse(readFileSync(join(f.out, "provenance.json"), "utf8"));
  for (const flag of ["full_application_ok", "security_audit_performed", "redistribution_approval_performed"]) {
    assert.equal(provenance[flag], false);
  }
  assert.equal(provenance.nativeSources["remotion.exe"].sha256, f.build.sha256);
  assert.equal(provenance.renderCliInputs["ffmpeg.exe"].sha256, hashFile(join(f.base, "CLI/ffmpeg.exe")));
  assert.deepEqual([snapshot(f.sdk), snapshot(f.engine), hashFile(f.exe)], sourcesBefore);
  noDebris(f);
});

test("同 profile 只读复验：只读文件、目录及 mtime 不重写", (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  const before = snapshot(f.out);
  const files = ["profile.json", ...Object.keys(before).filter((name) => name !== "profile.json")];
  const times = files.map((name) => statSync(join(f.out, name)).mtimeMs);
  const directory = statSync(f.out).mtimeMs;
  for (const name of files) chmodSync(join(f.out, name), 0o444);
  chmodSync(f.out, 0o555);
  try {
    const r = f.run();
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual(snapshot(f.out), before);
    assert.equal(statSync(f.out).mtimeMs, directory);
    assert.deepEqual(files.map((name) => statSync(join(f.out, name)).mtimeMs), times);
    noDebris(f);
  } finally {
    chmodSync(f.out, 0o755);
    for (const name of files) chmodSync(join(f.out, name), 0o644);
  }
});

test("已认领完整旧目录可替换：新许可被晋升，旧目录无额外残留", (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  const oldHash = hashFile(join(f.out, "profile.json"));
  put(join(f.sdk, "licenses", "新增 中文.txt"), "补充源许可\n");
  const r = f.run();
  assert.equal(r.status, 0, r.stdout);
  assert.notEqual(r.json.profileSha256, oldHash);
  assert.equal(readRemotionProfile(f.out).profile.files.length, 12);
  noDebris(f);
});

const evidenceCases = [
  ["compiled false", (f) => { f.build.compiled = false; }],
  ["构建目标错误", (f) => { f.build.target = "x86_64-pc-windows-msvc"; }],
  ["SDK 未通过", (f) => { f.sdkReport.ok = false; }],
  ["SDK 同源未通过", (f) => { f.sdkReport.same_build_inputs_verified = false; }],
  ["SDK 路径不符", (f) => { f.sdkReport.sdk = f.engine; }],
  ["build SDK 路径不符", (f) => { f.build.sdk = f.engine; }],
  ["render 未通过", (f) => { f.render.ok = false; }],
  ["render smoke 未通过", (f) => { f.render.render_smoke_passed = false; }],
  ["未保持完整应用 false", (f) => { f.render.full_application_ok = true; }],
  ["render 子结果未通过", (f) => { f.render.render.ok = false; }],
  ["render 架构错误", (f) => { f.render.render.node_arch = "x64"; }],
  ["render 版本错误", (f) => { f.render.render.compatibility.rendererVersion = "4.0.506"; }],
  ["render 编码器错误", (f) => { f.render.render.compatibility.aacEncoder = "libfdk_aac"; }],
  ["SDK 成员缺失", (f) => { f.sdkReport.files.shift(); }],
  ["render native 成员缺失", (f) => { f.render.runtime_inputs.files.shift(); }],
  ["render native 重复", (f) => { f.render.runtime_inputs.files.push(f.render.runtime_inputs.files[0]); }],
  ["SDK 成员重复", (f) => { f.sdkReport.files.push(f.sdkReport.files[0]); }],
  ["SDK 成员大小写别名", (f) => { f.sdkReport.files.push({ ...f.sdkReport.files[0], path: "bin/AVCODEC-61.dll" }); }],
  ["SDK 成员危险路径", (f) => { f.sdkReport.files[0].path = "x/../bin/avcodec-61.dll"; }],
  ["SDK 凭 basename 冒充成员", (f) => { f.sdkReport.files[0].path = "other/avcodec-61.dll"; }],
  ["render 凭 basename 冒充成员", (f) => { f.render.runtime_inputs.files[1].target = "other/avcodec-61.dll"; }],
  ["render 未知成员", (f) => { f.render.runtime_inputs.files.push({ ...f.render.runtime_inputs.files[0], target: "extra.exe" }); }],
  ["exe metadata hash 不符", (f) => { f.build.sha256 = "0".repeat(64); }],
  ["SDK 与 render hash 不符", (f) => { f.sdkReport.files[0].sha256 = "1".repeat(64); }],
  ["render hash 不符", (f) => { f.render.runtime_inputs.files[0].sha256 = "2".repeat(64); }],
  ["hash 非十六进制", (f) => { f.sdkReport.files[0].sha256 = "z".repeat(64); }],
  ["相同字节错误 render source", (f) => {
    const other = join(f.base, "同名但不同源", "remotion.exe");
    put(other, readFileSync(f.exe));
    f.render.runtime_inputs.files[0].source = other;
  }],
  ["DLL 实际源 hash 不符", (f) => { put(join(f.sdk, "bin", NATIVE[1]), pe("修改字节")); }],
  ["exe 实际源 hash 不符", (f) => { put(f.exe, pe("修改 exe")); }],
  ["CLI 实际源 hash 不符", (f) => { put(join(f.base, "CLI/ffmpeg.exe"), pe("修改 CLI")); }],
];
for (const [name, mutate] of evidenceCases) {
  test(`证据拒绝：${name}`, (t) => {
    const f = fixture(t);
    mutate(f);
    f.sync();
    rejects(f);
    noDebris(f);
  });
}
for (const [name, machine, corrupt] of [
  ["exe x64", 0x8664, null], ["DLL x64", 0x8664, null],
  ["exe 非 PE", 0xaa64, "MZ"], ["exe PE 越界", 0xaa64, "offset"],
]) {
  test(`独立 PE 校验：${name}，即使报告 hash 一致仍拒绝`, (t) => {
    const f = fixture(t);
    const member = name.startsWith("DLL") ? NATIVE[1] : NATIVE[0];
    let bytes = pe(member, machine);
    if (corrupt === "MZ") bytes = Buffer.from("非 PE");
    if (corrupt === "offset") bytes.writeUInt32LE(0xfffffff0, 0x3c);
    put(member === NATIVE[0] ? f.exe : join(f.sdk, "bin", member), bytes);
    f.render.runtime_inputs.files.find((r) => r.target === member).sha256 = hash(bytes);
    if (member === NATIVE[0]) f.build.sha256 = hash(bytes);
    else f.sdkReport.files.find((r) => r.path === "bin/" + member).sha256 = hash(bytes);
    f.sync();
    rejects(f, /PE|AA64/);
  });
}
for (const pkg of ["renderer", "cli"]) {
  for (const field of ["version", "name"]) {
    test(`拒绝 ${pkg} package ${field} 错误`, (t) => {
      const f = fixture(t);
      const packagePath = join(f.engine, "remotion/node_modules/@remotion", pkg, "package.json");
      save(packagePath, { name: `@remotion/${pkg}`, version: "4.0.505", [field]: "错误" });
      rejects(f, /版本或身份/);
    });
  }
}

test("缺少 npm 七引用之一即失败", (t) => {
  const f = fixture(t);
  rmSync(join(f.engine, "remotion/node_modules", RENDERER[6]));
  rejects(f);
});
for (const [name, bytes] of [["UTF-8 错误", Buffer.from([0xff])], ["二进制控制字符", "许可\0字节"]]) {
  test(`拒绝许可证${name}`, (t) => {
    const f = fixture(t);
    put(join(f.sdk, "licenses/LICENSE.md"), bytes);
    rejects(f);
  });
}
test("拒绝空许可证树", (t) => {
  const f = fixture(t);
  rmSync(join(f.sdk, "licenses"), { recursive: true });
  mkdirSync(join(f.sdk, "licenses"));
  rejects(f, /许可证/);
});
test("拒绝许可证危险文件名", (t) => {
  const f = fixture(t);
  // Windows 可实际创建但会被 Win32 设备别名规则拒绝的文件名。
  put(join(f.sdk, "licenses/COM¹.txt"), "许可");
  rejects(f, /危险文件名/);
});
test("JSON 重复字段不接受 last-wins", (t) => {
  const f = fixture(t);
  put(f.buildPath, JSON.stringify(f.build).replace('"compiled":true', '"compiled":false,"compiled":true'));
  rejects(f, /重复字段/);
});

for (const kind of ["unknown", "dirty", "damaged", "missing", "foreign", "extra-directory"]) {
  test(`已有目标 ${kind} 拒绝且不改旧字节`, (t) => {
    const f = fixture(t);
    if (kind !== "unknown") assert.equal(f.run().status, 0);
    if (kind === "unknown") put(join(f.out, "user.txt"), "用户目录");
    if (kind === "dirty") put(join(f.out, "unknown.txt"), "未知文件");
    if (kind === "damaged") put(join(f.out, NATIVE[1]), "已损坏");
    if (kind === "missing") rmSync(join(f.out, NATIVE[2]));
    if (kind === "extra-directory") mkdirSync(join(f.out, "empty"));
    if (kind === "foreign") {
      const path = join(f.out, "profile.json");
      const p = JSON.parse(readFileSync(path, "utf8")); p.preparedBy = "foreign"; save(path, p);
    }
    const before = snapshot(f.out);
    const r = f.run();
    assert.equal(r.status, 1, r.stdout);
    assert.deepEqual(snapshot(f.out), before);
    noDebris(f);
  });
}
for (const mode of ["validator", "rename", "permission", "concurrent"]) {
  test(`故障注入 ${mode}：保旧目录/清 staging，rename 失败可回滚`, (t) => {
    const f = fixture(t);
    assert.equal(f.run().status, 0);
    const before = snapshot(f.out);
    put(join(f.sdk, "licenses/LICENSE.md"), "新许可使 profile 变化\n");
    const r = f.run([], harness(f, mode));
    assert.equal(r.status, 1, r.stdout);
    const after = snapshot(f.out);
    if (mode === "concurrent") {
      assert.equal(readFileSync(join(f.out, "unknown.txt"), "utf8"), "脏文件");
      delete after["unknown.txt"];
    }
    assert.deepEqual(after, before);
    noDebris(f);
  });
}
test("首次晋升 staging 门禁失败也清理暂存", (t) => {
  const f = fixture(t);
  const r = f.run([], harness(f, "validator"));
  assert.equal(r.status, 1, r.stdout);
  assert(!existsSync(f.out));
  noDebris(f);
});

test("拒绝文件系统根目录输出", (t) => {
  const f = fixture(t);
  const r = f.run(["--out", parse(f.base).root]);
  assert.equal(r.status, 1);
  assert.match(r.json.error, /根目录/);
});
for (const variant of ["source-root", "source-ancestor", "source-descendant", "dotdot", "device-name", "relative-node"]) {
  test(`拒绝危险目标/参数：${variant}`, (t) => {
    const f = fixture(t);
    const args = {
      "source-root": ["--out", f.sdk],
      "source-ancestor": ["--out", f.base],
      "source-descendant": ["--out", join(f.sdk, "nested/output")],
      dotdot: ["--out", f.out + "/../other"],
      "device-name": ["--out", join(f.base, "NUL.txt")],
      "relative-node": ["--node", "node"],
    }[variant];
    const before = snapshot(f.sdk);
    assert.equal(f.run(args).status, 1);
    assert.deepEqual(snapshot(f.sdk), before);
  });
}
for (const kind of ["output-root", "output-parent", "sdk-root", "engine-root", "report", "native", "license"]) {
  test(`拒绝链接/junction：${kind}`, (t) => {
    const f = fixture(t);
    let extra = [];
    if (kind === "output-root") {
      mkdirSync(dirname(f.out), { recursive: true });
      if (!link(t, f.sdk, f.out, true)) return;
    } else if (kind === "output-parent") {
      if (!link(t, f.sdk, dirname(f.out), true)) return;
    } else if (["sdk-root", "engine-root"].includes(kind)) {
      const alias = join(f.base, "链接根");
      if (!link(t, kind === "sdk-root" ? f.sdk : f.engine, alias, true)) return;
      extra = [kind === "sdk-root" ? "--sdk-dir" : "--engine-dir", alias];
    } else {
      const path = kind === "report" ? f.buildPath : kind === "native" ? f.exe : join(f.sdk, "licenses/LICENSE.md");
      const original = join(f.base, "链接原文件");
      copyFileSync(path, original); rmSync(path);
      if (!link(t, original, path)) return;
    }
    assert.equal(f.run(extra).status, 1);
  });
}
test("拒绝已有资源内的 junction，不能借旧清单认领", (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  const licenses = join(f.out, "licenses");
  rmSync(licenses, { recursive: true });
  if (!link(t, join(f.sdk, "licenses"), licenses, true)) return;
  assert.equal(f.run().status, 1);
});
test("非法 Node 不回显环境和子进程 stderr", (t) => {
  const f = fixture(t);
  const r = f.run(["--node", join(f.base, "不存在 node.exe")]);
  assert.equal(r.status, 1);
  assert.deepEqual(Object.keys(r.json).sort(), ["error", "ok"]);
  assert(!r.stdout.includes("PATH="));
});
