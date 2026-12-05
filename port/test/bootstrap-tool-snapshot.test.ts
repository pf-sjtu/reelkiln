import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyBootstrapToolSnapshot } from "../src/main/engine/bootstrap-tool-snapshot";

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
function pe(machine = 0xaa64, marker = 0) {
  const bytes = Buffer.alloc(128); bytes.write("MZ"); bytes.writeUInt32LE(64, 0x3c);
  bytes.write("PE\0\0", 64); bytes.writeUInt16LE(machine, 68); bytes[90] = marker; return bytes;
}
function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), "vc-tool-snapshot-"));
  const source = join(root, "bootstrap"), bin = join(root, "engine", "bin");
  mkdirSync(source, { recursive: true }); mkdirSync(bin, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const files = ["ffmpeg.exe", "ffprobe.exe", "helper.dll"].map((path) => {
    const data = pe(); writeFileSync(join(source, path), data);
    return { path, sha256: sha(data), machine: "0xaa64" };
  });
  const manifest = { schemaVersion: 1, targetId: "win32-arm64", files,
    toolGroups: { ffmpeg: ["ffmpeg.exe", "helper.dll"], ffprobe: ["ffprobe.exe", "helper.dll"] } };
  const save = () => writeFileSync(join(source, "bootstrap-tools.json"), JSON.stringify(manifest));
  save(); return { root, source, bin, manifest, save, copied: new Map<string, string>() };
}

test("无清单资源保留既有单文件安装路径", (t) => {
  const f = fixture(t); rmSync(join(f.source, "bootstrap-tools.json"));
  assert.equal(copyBootstrapToolSnapshot(join(f.source, "ffmpeg.exe"), "ffmpeg", f.bin, f.copied), false);
  assert.equal(existsSync(join(f.bin, "ffmpeg.exe")), false);
});

test("按工具组复制完整DLL闭包并去重，资源删除后快照仍保留", (t) => {
  const f = fixture(t);
  for (const tool of ["ffmpeg", "ffprobe"] as const) assert.equal(copyBootstrapToolSnapshot(join(f.source, tool + ".exe"), tool, f.bin, f.copied), true);
  assert.equal(f.copied.size, 3);
  rmSync(f.source, { recursive: true });
  for (const name of ["ffmpeg.exe", "ffprobe.exe", "helper.dll"]) assert.equal(readFileSync(join(f.bin, name)).readUInt16LE(68), 0xaa64);
});

test("SHA不符在写目标前拒绝，不把损坏资源当作独立exe", (t) => {
  const f = fixture(t); writeFileSync(join(f.source, "helper.dll"), pe(0xaa64, 1));
  assert.throws(() => copyBootstrapToolSnapshot(join(f.source, "ffmpeg.exe"), "ffmpeg", f.bin, f.copied), /SHA256/);
  assert.equal(existsSync(join(f.bin, "ffmpeg.exe")), false);
});

test("不覆盖解包已有的不同内容DLL", (t) => {
  const f = fixture(t); const prior = pe(0xaa64, 8); writeFileSync(join(f.bin, "helper.dll"), prior);
  assert.throws(() => copyBootstrapToolSnapshot(join(f.source, "ffmpeg.exe"), "ffmpeg", f.bin, f.copied), /已有同名不同内容/);
  assert.deepEqual(readFileSync(join(f.bin, "helper.dll")), prior);
  assert.equal(existsSync(join(f.bin, "ffmpeg.exe")), false);
});

test("拒绝写穿解包目标硬链接", (t) => {
  const f = fixture(t); const shared = join(f.root, "shared.dll"); writeFileSync(shared, pe());
  linkSync(shared, join(f.bin, "helper.dll"));
  assert.throws(() => copyBootstrapToolSnapshot(join(f.source, "ffmpeg.exe"), "ffmpeg", f.bin, f.copied), /独立普通文件/);
  assert.deepEqual(readFileSync(shared), pe());
});

test("拒绝平铺工具组路径越界", (t) => {
  const f = fixture(t); f.manifest.toolGroups.ffmpeg.push("../outside.dll"); f.save();
  assert.throws(() => copyBootstrapToolSnapshot(join(f.source, "ffmpeg.exe"), "ffmpeg", f.bin, f.copied), /工具组路径/);
});

test("拒绝附属DLL的错误架构，即使其SHA与清单一致", (t) => {
  const f = fixture(t); const data = pe(0x8664); writeFileSync(join(f.source, "helper.dll"), data);
  f.manifest.files[2].sha256 = sha(data); f.save();
  assert.throws(() => copyBootstrapToolSnapshot(join(f.source, "ffmpeg.exe"), "ffmpeg", f.bin, f.copied), /PE 架构/);
});

test("跨来源同名不同内容DLL不能遮蔽已复制快照", (t) => {
  const f = fixture(t);
  copyBootstrapToolSnapshot(join(f.source, "ffmpeg.exe"), "ffmpeg", f.bin, f.copied);
  const data = pe(0xaa64, 3); writeFileSync(join(f.source, "helper.dll"), data); f.manifest.files[2].sha256 = sha(data); f.save();
  assert.throws(() => copyBootstrapToolSnapshot(join(f.source, "ffprobe.exe"), "ffprobe", f.bin, f.copied), /同名 DLL 冲突/);
  assert.equal(existsSync(join(f.bin, "ffprobe.exe")), false);
});

test("拒绝Windows保留设备名工具组", (t) => {
  const f = fixture(t); f.manifest.toolGroups.ffmpeg.push("con.dll"); f.save();
  assert.throws(() => copyBootstrapToolSnapshot(join(f.source, "ffmpeg.exe"), "ffmpeg", f.bin, f.copied), /工具组路径/);
});

test("拒绝将bin目录junction写到引擎外", (t) => {
  const f = fixture(t); const outside = join(f.root, "outside"); mkdirSync(outside); rmSync(f.bin, { recursive: true });
  try { symlinkSync(outside, f.bin, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("本机不允许创建链接"); throw error; }
  assert.throws(() => copyBootstrapToolSnapshot(join(f.source, "ffmpeg.exe"), "ffmpeg", f.bin, f.copied), /bin 必须是非链接目录/);
  assert.equal(existsSync(join(outside, "ffmpeg.exe")), false);
});
