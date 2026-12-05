import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyBootstrapNodeSnapshot } from "../src/main/engine/bootstrap-node-snapshot";

type RecordEntry = { path: string; sha256: string; machine?: string };
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
function pe(machine = 0xaa64): Buffer {
  const bytes = Buffer.alloc(128);
  bytes.write("MZ");
  bytes.writeUInt32LE(64, 0x3c);
  bytes.write("PE\0\0", 64);
  bytes.writeUInt16LE(machine, 68);
  return bytes;
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "reelkiln-node-snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "bootstrap");
  const engine = join(root, "engine");
  mkdirSync(source);
  mkdirSync(engine);
  const entries = new Map<string, Buffer | string>([
    ["node/node.exe", pe()],
    ["node/npm.cmd", "@echo off\r\nnode npm-cli.js\r\n"],
    ["node/npx.cmd", "@echo off\r\nnode npx-cli.js\r\n"],
    ["node/node_modules/npm/bin/npm-cli.js", "#!/usr/bin/env node\nconsole.log('npm');\n"],
    ["node/node_modules/npm/bin/npx-cli.js", "#!/usr/bin/env node\nconsole.log('npx');\n"],
    ["node/node_modules/npm/package.json", '{"name":"npm","version":"1.0.0"}'],
    ["node/node_modules/npm/node_modules/example/data.txt", "真实嵌套数据\n"],
  ]);
  let records: RecordEntry[] = [];
  for (const [path, bytes] of entries) {
    const file = join(source, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    records.push({ path, sha256: hash(bytes), ...(path.endsWith(".exe") ? { machine: "0xaa64" } : {}) });
  }
  const manifestPath = join(source, "bootstrap-tools.json");
  const save = (files: RecordEntry[] = records, extra: Record<string, unknown> = {}) => {
    records = files;
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1, targetId: "win32-arm64", preparedBy: "reelkiln.prepare-windows-bootstrap", files, ...extra,
    }));
  };
  save();
  return { root, source, engine, manifestPath, save, entries, records, target: join(engine, ".port-node") };
}
function noStage(engine: string) {
  assert.deepEqual(readdirSync(engine).filter(name => name.startsWith(".port-node-staging-")), []);
}
function assertUninstalled(f: ReturnType<typeof fixture>) {
  assert.equal(existsSync(f.target), false);
  noStage(f.engine);
}

test("复制完整 Node/npm 子树、数据与独占文件，返回目录且不复制无关工具", t => {
  const f = fixture(t);
  const extra = join(f.source, "uv.exe");
  writeFileSync(extra, "不选择也不执行");
  f.save([...f.records, { path: "uv.exe", sha256: hash("不选择也不执行") }]);
  const sourceExe = join(f.source, "node", "node.exe");
  const sourceHardlink = join(f.root, "source-link.exe");
  linkSync(sourceExe, sourceHardlink);
  assert.equal(copyBootstrapNodeSnapshot(f.source, f.engine), f.target);
  for (const [path, bytes] of f.entries) {
    const actual = join(f.target, ...path.split("/").slice(1));
    assert.equal(hash(readFileSync(actual)), hash(bytes), path);
    assert.equal(lstatSync(actual).nlink, 1, path);
  }
  assert.equal(existsSync(join(f.target, "uv.exe")), false);
  assert.equal(existsSync(join(f.target, "bootstrap-tools.json")), false);
  assert.notEqual(lstatSync(sourceExe).ino, lstatSync(join(f.target, "node.exe")).ino);
  noStage(f.engine);
});

test("同一快照只读复用，保留只读文件、inode 与目录时间，不依赖额外标记文件", t => {
  const f = fixture(t);
  copyBootstrapNodeSnapshot(f.source, f.engine);
  const file = join(f.target, "node.exe");
  const stamp = new Date("2001-02-03T04:05:06Z");
  utimesSync(file, stamp, stamp);
  utimesSync(f.target, stamp, stamp);
  chmodSync(file, 0o444);
  t.after(() => { if (existsSync(file)) chmodSync(file, 0o666); });
  const before = lstatSync(file);
  const directoryBefore = lstatSync(f.target);
  assert.equal(copyBootstrapNodeSnapshot(f.source, f.engine), f.target);
  const after = lstatSync(file);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.mode, before.mode);
  assert.equal(lstatSync(f.target).mtimeMs, directoryBefore.mtimeMs);
  noStage(f.engine);
});

test("无清单及不含 Node 的旧清单返回 undefined，不碰旧引擎内容", t => {
  const f = fixture(t);
  mkdirSync(f.target);
  writeFileSync(join(f.target, "keep.txt"), "保留");
  rmSync(f.manifestPath);
  assert.equal(copyBootstrapNodeSnapshot(f.source, f.engine), undefined);
  f.save([{ path: "uv.exe", sha256: hash("旧版本") }], { preparedBy: "旧版本" });
  assert.equal(copyBootstrapNodeSnapshot(f.source, f.engine), undefined);
  assert.equal(readFileSync(join(f.target, "keep.txt"), "utf8"), "保留");
});

test("声明 Node 但缺任一必需入口必须拒绝，不能回退", t => {
  for (const path of ["node/node.exe", "node/node_modules/npm/bin/npm-cli.js", "node/node_modules/npm/bin/npx-cli.js"]) {
    const f = fixture(t);
    f.save(f.records.filter(record => record.path !== path));
    assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine), /不完整.*缺少/);
    assertUninstalled(f);
  }
});

test("源缺失、摘要损坏与不完整 PE 拒绝，已有同快照也仍核对源", t => {
  for (const action of ["missing", "corrupt", "bad-pe", "existing"] as const) {
    const f = fixture(t);
    if (action === "existing") copyBootstrapNodeSnapshot(f.source, f.engine);
    const file = join(f.source, "node", "node_modules", "npm", "bin", "npm-cli.js");
    if (action === "missing" || action === "existing") rmSync(file);
    else if (action === "corrupt") writeFileSync(file, "破坏源");
    else {
      const bytes = Buffer.from("MZ");
      writeFileSync(join(f.source, "node", "node.exe"), bytes);
      f.save(f.records.map(record => record.path === "node/node.exe" ? { ...record, sha256: hash(bytes) } : record));
    }
    assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine));
    if (action === "existing") assert.equal(readFileSync(join(f.target, "node_modules", "npm", "bin", "npm-cli.js"), "utf8"), f.entries.get("node/node_modules/npm/bin/npm-cli.js"));
    else assertUninstalled(f);
    noStage(f.engine);
  }
});

test("清单目标、PE 实际 Machine 与 Machine 记录均核验，x64 也可正确复制", t => {
  for (const action of ["actual", "record", "target", "format", "missing-pe", "data-pe"] as const) {
    const f = fixture(t);
    if (action === "actual" || action === "missing-pe") {
      const bytes = action === "actual" ? pe(0x8664) : Buffer.from("not PE");
      writeFileSync(join(f.source, "node", "node.exe"), bytes);
      f.save(f.records.map(record => record.path === "node/node.exe" ? { ...record, sha256: hash(bytes) } : record));
    } else if (action === "record" || action === "format") {
      f.save(f.records.map(record => record.machine ? { ...record, machine: action === "record" ? "0x8664" : "AA64" } : record));
    } else if (action === "data-pe") {
      const path = "node/data.bin";
      const bytes = pe(0x8664);
      writeFileSync(join(f.source, "node", "data.bin"), bytes);
      f.save([...f.records, { path, sha256: hash(bytes) }]);
    } else f.save(f.records, { targetId: "linux-arm64" });
    assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine), /PE|Machine|目标/);
    assertUninstalled(f);
  }
  const f = fixture(t);
  const bytes = pe(0x8664);
  writeFileSync(join(f.source, "node", "node.exe"), bytes);
  f.save(f.records.map(record => record.machine ? { ...record, machine: "0x8664", sha256: hash(bytes) } : record), { targetId: "win32-x64" });
  assert.equal(copyBootstrapNodeSnapshot(f.source, f.engine), f.target);
});

test("拒绝绝对、穿越、ADS、Windows 保留名、8.3/大小写别名及目录文件前缀冲突", t => {
  const invalid = [
    "/node/evil.js", "C:/node/evil.js", "\\\\host\\share\\node\\evil.js", "node\\evil.js", "node/../escape.js",
    "node/./x", "node//x", "node/C:/x", "node/a:stream", "node/NUL.txt", "node/com¹.txt", "node/CONIN$",
    "node/a.", "node/a ", "node/FOO~1", "Node/evil.js", "node/NODE.EXE", "node/node_modules/NPM/a.js",
    "node/node.exe/child.js", "node/node_modules", "node/node.exe", "node",
  ];
  for (const path of invalid) {
    const f = fixture(t);
    f.save([...f.records, { path, sha256: hash("恶意") }]);
    assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine), { name: "Error" }, path);
    assertUninstalled(f);
  }
  const f = fixture(t);
  f.save([{ path: "NODE/only.js", sha256: hash("声明") }]);
  assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine), /路径非法/);
});

test("源目录实际大小写必须与清单精确一致", t => {
  const f = fixture(t);
  const npm = join(f.source, "node", "node_modules", "npm");
  const intermediate = join(f.source, "node", "node_modules", "rename-intermediate");
  renameSync(npm, intermediate);
  renameSync(intermediate, join(dirname(npm), "NPM"));
  assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine), /大小写别名/);
  assertUninstalled(f);
});

test("源越界 junction/目录链接及已有目标 junction 均拒绝且不修改链接外内容", t => {
  for (const mode of ["source", "target", "ancestor"] as const) {
    const f = fixture(t);
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    const marker = join(outside, "keep.txt");
    writeFileSync(marker, "不得覆盖");
    if (mode === "source") {
      const npm = join(f.source, "node", "node_modules", "npm");
      renameSync(npm, join(outside, "npm"));
      symlinkSync(join(outside, "npm"), npm, "junction");
    } else if (mode === "target") symlinkSync(outside, f.target, "junction");
    else {
      const alias = join(f.root, "engine-alias");
      symlinkSync(f.engine, alias, "junction");
      assert.throws(() => copyBootstrapNodeSnapshot(f.source, alias), /非链接/);
      assertUninstalled(f);
      continue;
    }
    assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine), /链接|越界/);
    assert.equal(readFileSync(marker, "utf8"), "不得覆盖");
    if (mode === "target") assert.equal(lstatSync(f.target).isSymbolicLink(), true);
    else assertUninstalled(f);
    noStage(f.engine);
  }
});

test("已有未知、不同内容、缺文件、大小写或额外空目录的目标均原样保留", t => {
  for (const mode of ["unknown", "different", "missing", "extra-dir", "case", "file"] as const) {
    const f = fixture(t);
    if (mode === "file") writeFileSync(f.target, "旧文件");
    else if (mode === "unknown") { mkdirSync(f.target); writeFileSync(join(f.target, "unknown"), "保留"); }
    else {
      copyBootstrapNodeSnapshot(f.source, f.engine);
      if (mode === "different") writeFileSync(join(f.target, "npm.cmd"), "不同内容");
      if (mode === "missing") rmSync(join(f.target, "npm.cmd"));
      if (mode === "extra-dir") mkdirSync(join(f.target, "extra"));
      if (mode === "case") {
        renameSync(join(f.target, "npm.cmd"), join(f.target, "temporary"));
        renameSync(join(f.target, "temporary"), join(f.target, "NPM.cmd"));
      }
    }
    const before = lstatSync(f.target);
    assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine));
    assert.equal(lstatSync(f.target).ino, before.ino);
    assert.equal(lstatSync(f.target).mtimeMs, before.mtimeMs);
    if (mode === "different") assert.equal(readFileSync(join(f.target, "npm.cmd"), "utf8"), "不同内容");
    if (mode === "unknown") assert.equal(readFileSync(join(f.target, "unknown"), "utf8"), "保留");
    if (mode === "file") assert.equal(readFileSync(f.target, "utf8"), "旧文件");
    noStage(f.engine);
  }
});

test("目标同内容硬链接拒绝，只读检查绝不写穿其他文件", t => {
  const f = fixture(t);
  copyBootstrapNodeSnapshot(f.source, f.engine);
  const target = join(f.target, "node.exe");
  const external = join(f.root, "external.exe");
  renameSync(target, external);
  linkSync(external, target);
  const before = readFileSync(external);
  const inode = lstatSync(external).ino;
  assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine), /独占/);
  assert.deepEqual(readFileSync(external), before);
  assert.equal(lstatSync(external).ino, inode);
  assert.equal(lstatSync(external).nlink, 2);
  noStage(f.engine);
});

test("悬空目标 junction 不能当不存在；清单链接不能作为可信清单读取", t => {
  const f = fixture(t);
  symlinkSync(join(f.root, "does-not-exist"), f.target, "junction");
  assert.throws(() => copyBootstrapNodeSnapshot(f.source, f.engine));
  assert.equal(lstatSync(f.target).isSymbolicLink(), true);
  noStage(f.engine);
  const g = fixture(t);
  const outside = join(g.root, "manifest.json");
  renameSync(g.manifestPath, outside);
  try {
    symlinkSync(outside, g.manifestPath, "file");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPERM") {
      t.diagnostic("当前权限不能创建文件 symlink；目录 junction 用例已实际覆盖");
      return;
    }
    throw error;
  }
  assert.throws(() => copyBootstrapNodeSnapshot(g.source, g.engine), /清单不是非链接/);
  assertUninstalled(g);
});
