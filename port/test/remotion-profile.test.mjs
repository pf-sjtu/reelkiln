import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import {
  REQUIRED_REMOTION_FILES, REQUIRED_RENDERER_FILES,
  parseRemotionProfile, readRemotionProfile,
} from "../src/shared/remotion-profile.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const record = (path, bytes = "材料") => ({ path, sha256: hash(bytes) });
function fakeAA64PE(machine = 0xaa64) {
  const bytes = Buffer.alloc(128);
  bytes.write("MZ");
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x00004550, 64);
  bytes.writeUInt16LE(machine, 68);
  return bytes;
}
function profile() {
  return {
    schemaVersion: 1, targetId: "win32-arm64", status: "ready",
    preparedBy: "reelkiln.promote-remotion-native", rendererVersion: "4.0.505", aacEncoder: "aac",
    files: REQUIRED_REMOTION_FILES.map((path) => record(path, fakeAA64PE())),
    rendererFiles: REQUIRED_RENDERER_FILES.map((path) => record(path, `锁定：${path}`)),
  };
}
test("GNU许可证换页符保留原始字节，不误判二进制", (t) => {
  const f = fixture(t); const original = "LGPL text" + String.fromCharCode(12) + "next page\n";
  f.add("licenses/COPYING.LGPLv2.1", original);
  assert.doesNotThrow(() => readRemotionProfile(f.root));
  assert.equal(readFileSync(join(f.root, "licenses/COPYING.LGPLv2.1"), "utf8"), original);
});
const parseProfile = (value) => parseRemotionProfile(JSON.stringify(value));
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "remotion-profile-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "resource");
  mkdirSync(root);
  const p = profile();
  for (const path of REQUIRED_REMOTION_FILES) writeFileSync(join(root, path), fakeAA64PE());
  const save = () => writeFileSync(join(root, "profile.json"), JSON.stringify(p, null, 2));
  const add = (path, bytes) => {
    const full = join(root, ...path.split("/"));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, bytes);
    p.files.push(record(path, bytes));
    save();
  };
  save();
  return { base, root, p, save, add };
}
function symlink(t, target, path, type) {
  try { symlinkSync(target, path, type); return true; }
  catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) {
      t.skip(`环境不允许创建 ${type}：${error.code}`);
      return false;
    }
    throw error;
  }
}

test("常量运行时冻结且精确列出 8 native / 7 npm 目标", () => {
  assert.equal(REQUIRED_REMOTION_FILES.length, 8);
  assert.equal(REQUIRED_RENDERER_FILES.length, 7);
  assert(Object.isFrozen(REQUIRED_REMOTION_FILES));
  assert(Object.isFrozen(REQUIRED_RENDERER_FILES));
  assert(REQUIRED_RENDERER_FILES.includes("@remotion/cli/remotion-cli.js"));
  assert(!REQUIRED_RENDERER_FILES.includes("@remotion/cli/remotion.js"));
  assert.throws(() => REQUIRED_REMOTION_FILES.push("x"));
});
test("纯解析接受字符串及 Buffer，不修改输入", () => {
  const p = profile();
  const bytes = Buffer.from(JSON.stringify(p));
  const before = Buffer.from(bytes);
  assert.deepEqual(parseRemotionProfile(bytes), p);
  assert.deepEqual(parseRemotionProfile(bytes.toString()), p);
  assert.deepEqual(bytes, before);
});
for (const [field, value] of [
  ["schemaVersion", 2], ["targetId", "win32-x64"], ["targetId", "linux-arm64"],
  ["targetId", "darwin-arm64"], ["status", "prepared"], ["preparedBy", "other"],
  ["rendererVersion", "4.0.506"], ["rendererVersion", "4.0.505-beta"], ["aacEncoder", "aac_mf"],
]) {
  test(`拒绝错误字段 ${field}=${value}`, () => {
    const p = profile(); p[field] = value;
    assert.throws(() => parseProfile(p), /Remotion 资源/);
  });
}
for (const value of ["{", "null", "[]", "1", "{}"]) {
  test(`拒绝非法 JSON/schema：${value}`, () => assert.throws(() => parseRemotionProfile(value), /Remotion 资源/));
}
test("拒绝非字符串输入和非法 UTF-8", () => {
  assert.throws(() => parseRemotionProfile({}), /Buffer 或字符串/);
  assert.throws(() => parseRemotionProfile(Buffer.from([0xff])), /UTF-8 JSON/);
  const p = profile(); p.extra = true;
  assert.throws(() => parseProfile(p), /字段非法/);
});
for (const path of REQUIRED_REMOTION_FILES) {
  test(`必须声明 native：${path}`, () => {
    const p = profile(); p.files = p.files.filter((f) => f.path !== path);
    assert.throws(() => parseProfile(p), /缺少必需文件/);
  });
}
for (const path of REQUIRED_RENDERER_FILES) {
  test(`必须锁定 npm：${path}`, () => {
    const p = profile(); p.rendererFiles = p.rendererFiles.filter((f) => f.path !== path);
    assert.throws(() => parseProfile(p), /缺少必需文件/);
  });
}
for (const key of ["files", "rendererFiles"]) {
  test(`${key} 必须是数组且条目字段严格`, () => {
    for (const value of [null, {}, [null], [{ path: "x", sha256: "a".repeat(64), extra: true }]]) {
      const p = profile(); p[key] = value;
      assert.throws(() => parseProfile(p), /Remotion 资源/);
    }
  });
  test(`${key} 拒绝重复、大小写别名及错误 hash`, () => {
    const p = profile(); p[key].push({ ...p[key][0] });
    assert.throws(() => parseProfile(p), /重复/);
    p[key].at(-1).path = p[key][0].path.toUpperCase();
    assert.throws(() => parseProfile(p), /大小写别名/);
    p[key].pop();
    for (const bad of ["", "a".repeat(63), "a".repeat(65), "g".repeat(64), 42]) {
      p[key][0].sha256 = bad;
      assert.throws(() => parseProfile(p), /SHA256 非法/);
    }
  });
}
for (const path of [
  "/abs", "C:/abs", "C:drive", "//server/share", "../x", "licenses/../x",
  "licenses/./x", "licenses//x", "licenses/", "licenses\\x", "licenses/x:stream",
  "licenses/NUL", "licenses/con.txt", "licenses/COM1.md", "licenses/LPT9",
  "licenses/COM¹.txt", "licenses/CONOUT$", "licenses/x.", "licenses/x ",
  "licenses/x\t", "licenses/x\0", "licenses/a?b",
  "profile.json", "preload.cjs", "remotion.js", "Remotion.exe", "Licenses/x",
]) {
  test(`拒绝危险或越权路径：${JSON.stringify(path)}`, () => {
    const p = profile(); p.files.push(record(path));
    assert.throws(() => parseProfile(p), /Remotion 资源/);
  });
}
test("拒绝目录级大小写别名与目录前缀冲突", () => {
  const p = profile();
  p.files.push(record("licenses/A/x"), record("licenses/a/y"));
  assert.throws(() => parseProfile(p), /大小写别名/);
  p.files.splice(-2, 2, record("licenses/a"), record("licenses/a/b"));
  assert.throws(() => parseProfile(p), /目录前缀冲突/);
});
test("npm 引用禁止换成 remotion.js、大小写变体或额外目标", () => {
  for (const path of ["@remotion/cli/remotion.js", "@remotion/CLI/remotion-cli.js", "other.js"]) {
    const p = profile(); p.rendererFiles[2].path = path;
    assert.throws(() => parseProfile(p), /Remotion 资源/);
  }
});
test("正常 ARM64 PE、精确摘要、许可证和 provenance；不读取 npm 引用", (t) => {
  const f = fixture(t);
  f.add("licenses/remotion/LICENSE.txt", "测试许可证\n\t材料\r\n");
  f.add("provenance.json", '{"source":"fixture"}');
  const bytes = readFileSync(join(f.root, "profile.json"));
  const nativeBefore = readFileSync(join(f.root, "remotion.exe"));
  const result = readRemotionProfile(f.root);
  assert.equal(result.root, resolve(f.root));
  assert.deepEqual(result.bytes, bytes);
  assert.deepEqual(result.profile, f.p);
  assert.equal(result.profileSha256, hash(bytes));
  assert.deepEqual(readFileSync(join(f.root, "remotion.exe")), nativeBefore);
  assert(!existsSync(join(f.root, "node_modules")));
});
test("SHA256 大写合法且按内容核对", (t) => {
  const f = fixture(t);
  f.p.files.forEach((item) => { item.sha256 = item.sha256.toUpperCase(); });
  f.p.rendererFiles.forEach((item) => { item.sha256 = item.sha256.toUpperCase(); });
  f.save(); assert(readRemotionProfile(f.root));
});
for (const [name, mutate] of [
  ["MZ 错", (b) => { b[0] = 0; }],
  ["PE 签名错", (b) => { b[64] = 0; }],
  ["PE 偏移越界", (b) => { b.writeUInt32LE(0xffffffff, 0x3c); }],
  ["PE 偏移过小", (b) => { b.writeUInt32LE(0, 0x3c); }],
  ["x64", (b) => { b.writeUInt16LE(0x8664, 68); }],
  ["x86", (b) => { b.writeUInt16LE(0x014c, 68); }],
]) {
  test(`真实读取拒绝错误 PE：${name}（hash 正确也拒绝）`, (t) => {
    const f = fixture(t); const bytes = fakeAA64PE(); mutate(bytes);
    writeFileSync(join(f.root, "remotion.exe"), bytes);
    f.p.files[0].sha256 = hash(bytes); f.save();
    assert.throws(() => readRemotionProfile(f.root), /PE/);
  });
}
test("8 个 native 均执行 PE machine 校验", (t) => {
  const f = fixture(t);
  for (let i = 0; i < REQUIRED_REMOTION_FILES.length; i++) {
    const bytes = fakeAA64PE(0x8664);
    const path = REQUIRED_REMOTION_FILES[i];
    writeFileSync(join(f.root, path), bytes);
    f.p.files[i].sha256 = hash(bytes); f.save();
    assert.throws(() => readRemotionProfile(f.root), /不是 ARM64/);
    writeFileSync(join(f.root, path), fakeAA64PE());
    f.p.files[i].sha256 = hash(fakeAA64PE());
  }
});
test("拒绝截断 PE", (t) => {
  const f = fixture(t); const bytes = Buffer.from("MZ");
  writeFileSync(join(f.root, "remotion.exe"), bytes);
  f.p.files[0].sha256 = hash(bytes); f.save();
  assert.throws(() => readRemotionProfile(f.root), /MZ\/PE/);
});
test("拒绝实际文件摘要不符", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, "avutil-59.dll"), Buffer.alloc(128));
  assert.throws(() => readRemotionProfile(f.root), /SHA256 不符/);
});
test("许可证和 provenance 也必须核对摘要", (t) => {
  const f = fixture(t);
  for (const path of ["licenses/NOTICE", "provenance.json"]) {
    f.add(path, "原始");
    writeFileSync(join(f.root, path), "篡改");
    assert.throws(() => readRemotionProfile(f.root), /SHA256 不符/);
    writeFileSync(join(f.root, path), "原始");
  }
});
for (const bytes of [Buffer.from([0xff]), Buffer.from([0, 1, 2])]) {
  test(`拒绝二进制许可证：${bytes.toString("hex")}`, (t) => {
    const f = fixture(t); f.add("licenses/NOTICE", bytes);
    assert.throws(() => readRemotionProfile(f.root), /许可证不是/);
  });
}
test("缺失根、清单、声明文件或使用非目录根均拒绝", (t) => {
  const f = fixture(t);
  assert.throws(() => readRemotionProfile(join(f.base, "absent")), /不存在/);
  assert.throws(() => readRemotionProfile(join(f.root, "remotion.exe")), /不是目录/);
  rmSync(join(f.root, "avcodec-61.dll"));
  assert.throws(() => readRemotionProfile(f.root), /声明文件不存在/);
  rmSync(join(f.root, "profile.json"));
  assert.throws(() => readRemotionProfile(f.root), /不存在/);
});
test("未声明根文件、嵌套文件、空目录均拒绝", (t) => {
  const f = fixture(t); f.add("licenses/NOTICE", "材料");
  for (const path of ["preload.cjs", "licenses/hidden.txt"]) {
    writeFileSync(join(f.root, path), "");
    assert.throws(() => readRemotionProfile(f.root), /未声明文件/);
    rmSync(join(f.root, path));
  }
  mkdirSync(join(f.root, "extra"));
  assert.throws(() => readRemotionProfile(f.root), /未声明目录/);
});
test("磁盘目录大小写必须精确", (t) => {
  const f = fixture(t); f.add("licenses/NOTICE", "材料");
  renameSync(join(f.root, "licenses"), join(f.root, "temporary"));
  renameSync(join(f.root, "temporary"), join(f.root, "Licenses"));
  assert.throws(() => readRemotionProfile(f.root), /未声明目录/);
});
test("磁盘清单及 native 文件名大小写必须精确", (t) => {
  const f = fixture(t);
  for (const path of ["profile.json", "remotion.exe"]) {
    const temporary = join(f.root, "temporary");
    const alias = join(f.root, path.toUpperCase());
    renameSync(join(f.root, path), temporary);
    renameSync(temporary, alias);
    assert.throws(() => readRemotionProfile(f.root), /Remotion 资源/);
    renameSync(alias, temporary);
    renameSync(temporary, join(f.root, path));
  }
});
test("文件不能替换成目录", (t) => {
  const f = fixture(t); rmSync(join(f.root, "remotion.exe"));
  mkdirSync(join(f.root, "remotion.exe"));
  assert.throws(() => readRemotionProfile(f.root), /未声明目录/);
});
for (const type of ["junction", "dir"]) {
  test(`拒绝根链接：${type}`, (t) => {
    const f = fixture(t); const alias = join(f.base, "alias");
    if (!symlink(t, f.root, alias, type)) return;
    assert(lstatSync(alias).isSymbolicLink());
    assert.throws(() => readRemotionProfile(alias), /禁止符号链接或目录联接/);
  });
}
test("拒绝根的祖先目录链接及 link/../root 掩盖", (t) => {
  const f = fixture(t); const alias = join(f.base, "alias");
  if (!symlink(t, f.base, alias, "junction")) return;
  assert.throws(() => readRemotionProfile(join(alias, "resource")), /禁止符号链接或目录联接/);
  const aliasRoot = join(f.base, "alias-root");
  if (!symlink(t, f.root, aliasRoot, "junction")) return;
  assert.throws(
    () => readRemotionProfile(`${aliasRoot}${sep}..${sep}${f.root.split(sep).at(-1)}`),
    /禁止符号链接或目录联接/,
  );
});
for (const path of ["remotion.exe", "profile.json"]) {
  test(`拒绝文件链接（含树内目标）：${path}`, (t) => {
    const f = fixture(t); const source = join(f.root, path);
    const target = join(f.base, `target-${path}`);
    renameSync(source, target);
    // remotion.exe 的目标改为树内正常 DLL，证明并非仅拒绝越界。
    if (!symlink(t, path === "remotion.exe" ? join(f.root, "avutil-59.dll") : target, source, "file")) return;
    assert.throws(() => readRemotionProfile(f.root), /禁止符号链接或目录联接/);
  });
}
test("拒绝许可证目录 junction（同树内目标）", (t) => {
  const f = fixture(t); f.add("licenses/source/NOTICE", "材料");
  if (!symlink(t, join(f.root, "licenses/source"), join(f.root, "licenses/alias"), "junction")) return;
  f.p.files.push(record("licenses/alias/NOTICE", "材料")); f.save();
  assert.throws(() => readRemotionProfile(f.root), /禁止符号链接或目录联接/);
});
test("拒绝许可证文件链接", (t) => {
  const f = fixture(t); f.add("licenses/NOTICE", "材料");
  const source = join(f.root, "licenses/NOTICE"); rmSync(source);
  const target = join(f.base, "text"); writeFileSync(target, "材料");
  if (!symlink(t, target, source, "file")) return;
  assert.throws(() => readRemotionProfile(f.root), /禁止符号链接或目录联接/);
});
test("未声明链接同样拒绝", (t) => {
  const f = fixture(t);
  if (!symlink(t, f.root, join(f.root, "hidden"), "junction")) return;
  assert.throws(() => readRemotionProfile(f.root), /禁止符号链接或目录联接/);
});
test("普通硬链接只读通过，目标内容保持不变", (t) => {
  const f = fixture(t);
  const target = join(f.base, "native-source");
  const bytes = fakeAA64PE(); writeFileSync(target, bytes);
  const destination = join(f.root, "remotion.exe"); rmSync(destination);
  linkSync(target, destination);
  assert(lstatSync(destination).isFile());
  assert(!lstatSync(destination).isSymbolicLink());
  assert(readRemotionProfile(f.root));
  assert.deepEqual(readFileSync(target), bytes);
});
