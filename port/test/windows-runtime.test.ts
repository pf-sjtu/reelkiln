import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "../src/main/engine/bootstrap";
import { installWindowsArm64Runtime, readRuntimeProfileDigest, resolveWindowsRuntimeDirectory } from "../src/main/engine/windows-runtime";

const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const pythonVersion = "3.14.6";
const pythonRequest = `cpython-${pythonVersion}-windows-aarch64`;
const fileBytes: Record<string, string> = {
  "pyproject.toml": "[project]\nname = 'runtime-test'\nversion = '0.0.0'\n",
  "uv.lock": "运行时覆盖锁\n",
  "wheels/native-1.0-cp314-cp314-win_arm64.whl": "二进制 wheel 夹具\n",
};

type Call = { cmd: string; args: string[]; options: Parameters<Runner>[2] };
function fixture(existingVenv = false) {
  const root = mkdtempSync(join(tmpdir(), "vc-windows-runtime-"));
  const engine = join(root, "engine");
  const runtimeDirectory = join(root, "resource");
  mkdirSync(engine, { recursive: true });
  if (existingVenv) mkdirSync(join(engine, ".venv"));
  mkdirSync(join(runtimeDirectory, "wheels"), { recursive: true });
  writeFileSync(join(engine, ".python-version"), `${pythonVersion}\n`);
  writeFileSync(join(engine, "uv.lock"), "原始引擎基锁\n");
  writeFileSync(join(engine, "pyproject.toml"), "原始引擎项目\n");
  if (existingVenv) writeFileSync(join(engine, ".venv", "marker"), "保留虚拟环境");
  writeFileSync(join(engine, ".runtime-pointer"), "保留外部指针");
  const profile = {
    schemaVersion: 1, targetId: "win32-arm64", pythonVersion,
    baseLockSha256: sha("原始引擎基锁\n"), status: "ready",
    files: Object.entries(fileBytes).map(([path, data]) => ({ path, sha256: sha(data) })),
    provenance: { source: "本地测试资源", license: "测试许可" },
  };
  for (const [path, data] of Object.entries(fileBytes)) writeFileSync(join(runtimeDirectory, path), data);
  const save = () => writeFileSync(join(runtimeDirectory, "profile.json"), JSON.stringify(profile, null, 2) + "\n");
  save();
  const calls: Call[] = [];
  const run: Runner = async (cmd, args, options) => {
    calls.push({ cmd, args, options });
    if (!args.includes("--check")) {
      mkdirSync(join(engine, ".venv"));
      writeFileSync(join(engine, ".venv", "marker"), "新安装虚拟环境");
    }
    return "";
  };
  const options = { runtimeDirectory, uv: join(root, "uv.exe"), pythonRequest, env: { KEEP: "保留", UV_NO_SYNC: "1", uv_python_preference: "system", uv_project_environment: "错误环境" }, run };
  return { root, engine, runtimeDirectory, profile, save, calls, options, existingVenv, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function assertPreserved(f: ReturnType<typeof fixture>, venvMarker = f.existingVenv ? "保留虚拟环境" : undefined) {
  if (venvMarker !== undefined) assert.equal(readFileSync(join(f.engine, ".venv", "marker"), "utf8"), venvMarker);
  else assert.equal(existsSync(join(f.engine, ".venv")), false, "不能遗留本次失败创建的虚拟环境");
  assert.equal(readFileSync(join(f.engine, ".runtime-pointer"), "utf8"), "保留外部指针");
  assert.equal(readFileSync(join(f.engine, "pyproject.toml"), "utf8"), "原始引擎项目\n");
  assert.equal(readFileSync(join(f.engine, "uv.lock"), "utf8"), "原始引擎基锁\n");
  assert.deepEqual(readdirSync(f.engine).filter((name) => /^\.port-runtime-(staging|backup)-/.test(name)), []);
}

function oldOverlay(f: ReturnType<typeof fixture>, sameProfile = false) {
  const overlay = join(f.engine, ".port-runtime");
  mkdirSync(overlay);
  writeFileSync(join(overlay, "old-marker"), "保留旧覆盖");
  if (sameProfile) {
    for (const file of f.profile.files) {
      const target = join(overlay, file.path);
      mkdirSync(join(target, ".."), { recursive: true });
      copyFileSync(join(f.runtimeDirectory, file.path), target);
    }
    copyFileSync(join(f.runtimeDirectory, "profile.json"), join(overlay, "profile.json"));
  }
}

/** 同时记录字节和目录身份，避免恢复了部分内容就误判为从未触碰。 */
function snapshot(directory: string): unknown {
  const info = lstatSync(directory);
  return {
    inode: info.ino, modified: info.mtimeMs,
    content: info.isDirectory()
      ? readdirSync(directory).sort().map((name) => [name, snapshot(join(directory, name))])
      : readFileSync(directory),
  };
}

test("资源目录：打包与开发默认值以及绝对路径覆盖", { timeout: 5000 }, () => {
  const base = { resourcesPath: join(tmpdir(), "resources"), appPath: join(tmpdir(), "app"), env: {} };
  assert.equal(resolveWindowsRuntimeDirectory({ ...base, packaged: true }), join(base.resourcesPath, "python-runtime", "win32-arm64"));
  assert.equal(resolveWindowsRuntimeDirectory({ ...base, packaged: false }), join(base.appPath, "vendor", "python-runtime", "win32-arm64"));
  for (const directory of [join(tmpdir(), "自定义资源"), "C:\\运行时资源", "\\\\server\\share\\runtime"]) {
    assert.equal(resolveWindowsRuntimeDirectory({ ...base, packaged: true, env: { VIDEOCLAW_PORT_ARM64_RUNTIME_DIR: ` ${directory} ` } }), directory);
  }
  for (const directory of ["", " ", "relative/runtime", "C:runtime", "\\runtime", "bad\0path"]) {
    assert.throws(() => resolveWindowsRuntimeDirectory({ ...base, packaged: false, env: { VIDEOCLAW_PORT_ARM64_RUNTIME_DIR: directory } }), /必须是绝对路径/);
  }
});

test("全新候选没有 .venv：完整复制原始字节，返回 profile SHA 并仅调用一次受限 uv sync", { timeout: 5000 }, async () => {
  const f = fixture();
  try {
    oldOverlay(f);
    const originalEnv = { ...f.options.env };
    const rawProfile = readFileSync(join(f.runtimeDirectory, "profile.json"));
    assert.equal(existsSync(join(f.engine, ".venv")), false, "成功新装必须从没有虚拟环境开始");
    const result = await installWindowsArm64Runtime(f.engine, f.options);
    const overlay = join(f.engine, ".port-runtime");
    assert.deepEqual(result, { profileSha256: sha(rawProfile) });
    assert.equal(readRuntimeProfileDigest(overlay), sha(rawProfile));
    assert.deepEqual(readFileSync(join(overlay, "profile.json")), rawProfile);
    for (const [path, bytes] of Object.entries(fileBytes)) assert.equal(readFileSync(join(overlay, path), "utf8"), bytes);
    assert.equal(existsSync(join(overlay, "old-marker")), false);
    assert.deepEqual(f.calls, [{
      cmd: f.options.uv,
      args: ["sync", "--frozen", "--no-build", "--no-dev", "--project", overlay, "--python", pythonRequest],
      options: { cwd: f.engine, timeoutMs: 20 * 60 * 1000, env: { KEEP: "保留", UV_PROJECT_ENVIRONMENT: join(f.engine, ".venv"), UV_NO_SYNC: undefined, UV_PYTHON_PREFERENCE: "only-managed" } },
    }]);
    assert.deepEqual(f.options.env, originalEnv);
    assertPreserved(f, "新安装虚拟环境");
  } finally { f.cleanup(); }
});

for (const [name, change, expected] of [
  ["candidate 未验证", (f: ReturnType<typeof fixture>) => { f.profile.status = "candidate"; f.save(); }, /只允许 status 为 ready/],
  ["dev 未验证", (f: ReturnType<typeof fixture>) => { f.profile.status = "dev"; f.save(); }, /只允许 status 为 ready/],
  ["目标不是 ARM64", (f: ReturnType<typeof fixture>) => { f.profile.targetId = "win32-x64"; f.save(); }, /目标/],
  ["schemaVersion 非法", (f: ReturnType<typeof fixture>) => { f.profile.schemaVersion = 2; f.save(); }, /版本/],
  ["Python 版本非精确", (f: ReturnType<typeof fixture>) => { f.profile.pythonVersion = "3.14"; f.save(); }, /精确版本/],
  ["SHA 格式非法", (f: ReturnType<typeof fixture>) => { f.profile.files[0].sha256 = "错误摘要"; f.save(); }, /SHA256 非法/],
  ["基锁 SHA 格式非法", (f: ReturnType<typeof fixture>) => { f.profile.baseLockSha256 = "abc"; f.save(); }, /基锁摘要非法/],
  ["源文件 SHA 不符", (f: ReturnType<typeof fixture>) => { writeFileSync(join(f.runtimeDirectory, "uv.lock"), "被篡改"); }, /源文件 SHA256 不符/],
  ["基锁不符", (f: ReturnType<typeof fixture>) => { f.profile.baseLockSha256 = "0".repeat(64); f.save(); }, /基锁 SHA256 不符/],
  ["引擎 Python pin 不符", (f: ReturnType<typeof fixture>) => { writeFileSync(join(f.engine, ".python-version"), "3.14.5"); }, /\.python-version/],
  ["Python request 是 x64", (f: ReturnType<typeof fixture>) => { f.options.pythonRequest = `cpython-${pythonVersion}-windows-x86_64`; }, /pythonRequest/],
  ["Python request 缺少精确目标", (f: ReturnType<typeof fixture>) => { f.options.pythonRequest = pythonVersion; }, /pythonRequest/],
  ["缺少项目文件", (f: ReturnType<typeof fixture>) => { f.profile.files.shift(); f.save(); }, /必须包含/],
  ["缺少覆盖锁", (f: ReturnType<typeof fixture>) => { f.profile.files.splice(1, 1); f.save(); }, /必须包含/],
  ["缺少 wheel", (f: ReturnType<typeof fixture>) => { f.profile.files.pop(); f.save(); }, /必须包含/],
  ["源条目是目录", (f: ReturnType<typeof fixture>) => { const path = join(f.runtimeDirectory, "uv.lock"); rmSync(path); mkdirSync(path); }, /不是普通文件/],
] as const) {
  test(`验证失败保留虚拟环境和旧覆盖：${name}`, { timeout: 5000 }, async () => {
    const f = fixture(true);
    try {
      oldOverlay(f);
      change(f);
      await assert.rejects(installWindowsArm64Runtime(f.engine, f.options), expected);
      assert.equal(f.calls.length, 0);
      assert.equal(readFileSync(join(f.engine, ".port-runtime", "old-marker"), "utf8"), "保留旧覆盖");
      assertPreserved(f);
    } finally { f.cleanup(); }
  });
}

for (const path of ["/absolute", "C:/absolute", "C:relative", "../escape", "wheels/../escape", "wheels\\escape.whl", "wheels/bad\0.whl", "wheels//bad.whl", "wheels/./bad.whl", "wheels/ads:stream.whl", "wheels/NUL.whl", "wheels/trailing. ", "profile.json", "UV.LOCK", "uv.lock", "wheels"]) {
  test(`拒绝危险、重复或前缀冲突路径：${JSON.stringify(path)}`, { timeout: 5000 }, async () => {
    const f = fixture(true);
    try {
      f.profile.files.push({ path, sha256: sha("不存在的文件") }); f.save();
      await assert.rejects(installWindowsArm64Runtime(f.engine, f.options), /路径|重复|前缀冲突/);
      assert.equal(f.calls.length, 0);
      assertPreserved(f);
    } finally { f.cleanup(); }
  });
}

for (const failCheck of [false, true]) {
  test(`既有同 profile 环境只执行 uv sync --check，${failCheck ? "验收失败" : "验收成功"}均不改旧覆盖或 .venv`, { timeout: 5000 }, async () => {
    const f = fixture(true);
    try {
      oldOverlay(f, true);
      const before = snapshot(f.engine);
      const run: Runner = async (cmd, args, options) => {
        f.calls.push({ cmd, args, options });
        if (failCheck) throw new Error("模拟只读验收失败");
        return "";
      };
      const result = installWindowsArm64Runtime(f.engine, { ...f.options, run });
      if (failCheck) await assert.rejects(result, /模拟只读验收失败/);
      else assert.deepEqual(await result, { profileSha256: sha(readFileSync(join(f.runtimeDirectory, "profile.json"))) });
      assert.deepEqual(f.calls, [{
        cmd: f.options.uv,
        args: ["sync", "--frozen", "--no-build", "--no-dev", "--project", join(f.engine, ".port-runtime"), "--python", pythonRequest, "--check"],
        options: { cwd: f.engine, timeoutMs: 20 * 60 * 1000, env: { KEEP: "保留", UV_PROJECT_ENVIRONMENT: join(f.engine, ".venv"), UV_NO_SYNC: undefined, UV_PYTHON_PREFERENCE: "only-managed" } },
      }]);
      assert.deepEqual(snapshot(f.engine), before);
      assertPreserved(f);
    } finally { f.cleanup(); }
  });
}

for (const kind of ["缺失覆盖", "缺失 profile", "非法 profile", "不同 profile 原始字节"] as const) {
  test(`既有虚拟环境在任何移动前拒绝${kind}并要求 bootstrap 并排 repair`, { timeout: 5000 }, async () => {
    const f = fixture(true);
    try {
      if (kind !== "缺失覆盖") oldOverlay(f, kind === "不同 profile 原始字节");
      const profilePath = join(f.engine, ".port-runtime", "profile.json");
      if (kind === "非法 profile") writeFileSync(profilePath, "{}");
      if (kind === "不同 profile 原始字节") {
        // 元数据完全相同，仅序列化字节不同也不得复用。
        writeFileSync(profilePath, JSON.stringify(f.profile));
      }
      const before = snapshot(f.engine);
      await assert.rejects(installWindowsArm64Runtime(f.engine, f.options), /bootstrap.*并排 repair/);
      assert.equal(f.calls.length, 0);
      assert.deepEqual(snapshot(f.engine), before);
      assertPreserved(f);
    } finally { f.cleanup(); }
  });
}

test("既有同 profile 仍先校验源 SHA，损坏来源不能绕过校验而仅执行 check", { timeout: 5000 }, async () => {
  const f = fixture(true);
  try {
    oldOverlay(f, true);
    writeFileSync(join(f.runtimeDirectory, "uv.lock"), "来源已损坏");
    const before = snapshot(f.engine);
    await assert.rejects(installWindowsArm64Runtime(f.engine, f.options), /源文件 SHA256 不符/);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(snapshot(f.engine), before);
    assertPreserved(f);
  } finally { f.cleanup(); }
});

for (const type of process.platform === "win32" ? ["dir", "junction"] as const : ["dir"] as const) {
  test(`拒绝既有 .venv 目录链接：${type}`, { timeout: 5000 }, async (t) => {
    const f = fixture(true);
    try {
      oldOverlay(f, true);
      const outside = join(f.root, "outside-venv");
      mkdirSync(outside);
      writeFileSync(join(outside, "marker"), "保留虚拟环境");
      rmSync(join(f.engine, ".venv"), { recursive: true });
      try { symlinkSync(outside, join(f.engine, ".venv"), type); } catch (error) {
        if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          t.skip("当前账号不支持目录符号链接"); return;
        }
        throw error;
      }
      const before = snapshot(outside);
      const overlayBefore = snapshot(join(f.engine, ".port-runtime"));
      await assert.rejects(installWindowsArm64Runtime(f.engine, f.options), /symlink\/junction.*bootstrap.*repair/);
      assert.equal(f.calls.length, 0);
      assert.equal(lstatSync(join(f.engine, ".venv")).isSymbolicLink(), true);
      assert.deepEqual(snapshot(outside), before);
      assert.deepEqual(snapshot(join(f.engine, ".port-runtime")), overlayBefore);
      assertPreserved(f);
    } finally { f.cleanup(); }
  });
}

for (const existing of [false, true]) {
  test(`Runner 失败恢复覆盖并清理暂存：原覆盖${existing ? "存在" : "不存在"}`, { timeout: 5000 }, async () => {
    const f = fixture();
    try {
      if (existing) oldOverlay(f);
      let calls = 0;
      const run: Runner = async () => {
        calls++;
        assert.equal(readFileSync(join(f.engine, ".port-runtime", "uv.lock"), "utf8"), fileBytes["uv.lock"]);
        mkdirSync(join(f.engine, ".venv"));
        writeFileSync(join(f.engine, ".venv", "新建文件"), "只删除本次创建");
        throw new Error("模拟安装失败");
      };
      await assert.rejects(installWindowsArm64Runtime(f.engine, { ...f.options, run }), /模拟安装失败/);
      assert.equal(calls, 1);
      assert.equal(existsSync(join(f.engine, ".port-runtime")), existing);
      if (existing) assert.equal(readFileSync(join(f.engine, ".port-runtime", "old-marker"), "utf8"), "保留旧覆盖");
      assertPreserved(f);
    } finally { f.cleanup(); }
  });
}

test("复制后 SHA 再校验失败：保留旧覆盖并删除已创建 staging", { timeout: 5000 }, async (t) => {
  const f = fixture();
  const originalCopy = copyFileSync;
  try {
    oldOverlay(f);
    const mocked = t.mock.method(require("node:fs"), "copyFileSync", (source: string, target: string) => {
      originalCopy(source, target);
      writeFileSync(target, "模拟复制损坏");
    });
    try {
      await assert.rejects(installWindowsArm64Runtime(f.engine, f.options), /复制后 SHA256 不符/);
    } finally { mocked.mock.restore(); }
    assert.equal(f.calls.length, 0);
    assert.equal(readFileSync(join(f.engine, ".port-runtime", "old-marker"), "utf8"), "保留旧覆盖");
    assertPreserved(f);
  } finally { f.cleanup(); }
});

test("拒绝越界文件 symlink 与目录 junction", { timeout: 5000 }, async (t) => {
  const f = fixture(true);
  try {
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "native.whl"), "外部文件");
    const link = join(f.runtimeDirectory, "wheels", "escape.whl");
    try { symlinkSync(join(outside, "native.whl"), link, "file"); } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) t.diagnostic("当前账号不支持文件 symlink，仍验证真实目录 junction");
      else throw error;
    }
    if (existsSync(link)) {
      f.profile.files.push({ path: "wheels/escape.whl", sha256: sha("外部文件") }); f.save();
      await assert.rejects(installWindowsArm64Runtime(f.engine, f.options), /符号链接越界/);
      f.profile.files.pop();
    }
    symlinkSync(outside, join(f.runtimeDirectory, "outside-dir"), process.platform === "win32" ? "junction" : "dir");
    f.profile.files.push({ path: "outside-dir/native.whl", sha256: sha("外部文件") }); f.save();
    await assert.rejects(installWindowsArm64Runtime(f.engine, f.options), /符号链接越界/);
    assert.equal(f.calls.length, 0);
    assertPreserved(f);
  } finally { f.cleanup(); }
});

test("摘要读取：缺文件 undefined，非法 JSON、profile、目录及悬空链接均报错", { timeout: 5000 }, (t) => {
  const f = fixture();
  try {
    const profile = join(f.runtimeDirectory, "profile.json");
    assert.equal(readRuntimeProfileDigest(join(f.root, "missing")), undefined);
    assert.equal(readRuntimeProfileDigest(f.runtimeDirectory), sha(readFileSync(profile)));
    writeFileSync(profile, "{");
    assert.throws(() => readRuntimeProfileDigest(f.runtimeDirectory), /验证失败/);
    f.profile.status = "candidate"; f.save();
    assert.throws(() => readRuntimeProfileDigest(f.runtimeDirectory), /验证失败/);
    rmSync(profile); mkdirSync(profile);
    assert.throws(() => readRuntimeProfileDigest(f.runtimeDirectory), /验证失败/);
    rmSync(profile, { recursive: true });
    assert.equal(readRuntimeProfileDigest(f.runtimeDirectory), undefined);
    try { symlinkSync(join(f.root, "不存在"), profile, "file"); } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) { t.diagnostic("当前账号不支持悬空 symlink，跳过该项"); return; }
      throw error;
    }
    assert.throws(() => readRuntimeProfileDigest(f.runtimeDirectory), /验证失败/);
  } finally { f.cleanup(); }
});
