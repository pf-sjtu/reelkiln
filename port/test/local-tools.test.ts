import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeEnginePath } from "../src/main/platform/paths";
import { bindLocalTool, bindLocalTools, localNodeDirs, localToolPath } from "../src/main/platform/local-tools";

const has = (...files: string[]) => (p: string) => files.includes(p);

test("本机工具：空值、失效或相对路径回退，绝对路径可复用", () => {
  const env = { VIDEOCLAW_PORT_FFMPEG: " C:\\Media Tools\\ffmpeg.exe ", VIDEOCLAW_PORT_UV: "C:\\missing\\uv.exe", VIDEOCLAW_PORT_NODE: "" };
  const exists = has("C:\\Media Tools\\ffmpeg.exe");
  assert.equal(localToolPath("ffmpeg", env, exists, "win32"), "C:\\Media Tools\\ffmpeg.exe");
  assert.equal(localToolPath("uv", env, exists, "win32"), undefined);
  assert.equal(localToolPath("node", env, exists, "win32"), undefined);
  assert.equal(localToolPath("uv", { VIDEOCLAW_PORT_UV: "tools/uv.exe" }, () => true, "win32"), undefined);
  assert.equal(localToolPath("uv", { VIDEOCLAW_PORT_UV: "tools/uv" }, () => true, "linux"), undefined);
  assert.deepEqual(localNodeDirs({ VIDEOCLAW_PORT_NODE: "C:\\Node\\node.exe" }, () => true, "win32"), ["C:\\Node"]);
});

test("PATH 不加入外部目录，缺少引擎副本时仍可回退 bootstrap", () => {
  const out = composeEnginePath({ env: { VIDEOCLAW_PORT_NODE: "C:\\Node\\node.exe" }, engineDir: "C:\\E", bootstrapRoots: ["C:\\R"], inheritedPath: "C:\\Windows", exists: has("C:\\Node\\node.exe", "C:\\R\\ffmpeg.exe", "C:\\R\\node\\node.exe"), platform: "win32" });
  assert.equal(out, "C:\\E\\bin;C:\\R;C:\\Windows");
});

test("真实硬链接按工具名隔离、不重复占用，失效源与配置变更后仍可运行", () => {
  const root = mkdtempSync(join(tmpdir(), "vc-links-"));
  try {
    const engine = join(root, "engine");
    const a = join(root, "A");
    const b = join(root, "B");
    mkdirSync(a); mkdirSync(b);
    const suffix = process.platform === "win32" ? ".exe" : "";
    const sourceA = join(a, "ffmpeg" + suffix);
    const sourceB = join(b, "ffprobe" + suffix);
    const wrongB = join(a, "ffprobe" + suffix);
    // 用真实 Node 可执行文件验证 execFile 和裸名称 PATH 查找，不用 mock。
    // 系统安装目录的 ACL 可能不允许创建硬链接，先复制一份归当前用户所有的夹具。
    copyFileSync(process.execPath, sourceA);
    linkSync(sourceA, sourceB);
    writeFileSync(wrongB, "不可执行的错误候选");
    assert.equal(localToolPath("uv", { VIDEOCLAW_PORT_UV: a }), undefined);
    bindLocalTools(engine, { VIDEOCLAW_PORT_UV: a }, existsSync, process.platform);
    assert.ok(!existsSync(join(engine, "bin", "uv" + suffix)));
    const env = { VIDEOCLAW_PORT_FFMPEG: sourceA, VIDEOCLAW_PORT_FFPROBE: sourceB };
    bindLocalTools(engine, env, existsSync, process.platform);
    const target = join(engine, "bin", "ffprobe" + suffix);
    assert.equal(statSync(target).ino, statSync(sourceB).ino);
    const pathValue = composeEnginePath({ env, engineDir: engine, bootstrapRoots: [], inheritedPath: "", exists: existsSync, platform: process.platform });
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(childEnv)) if (key.toUpperCase() === "PATH") delete childEnv[key];
    childEnv.PATH = pathValue;
    assert.match(execFileSync("ffprobe", ["--version"], { cwd: b, env: childEnv, encoding: "utf8", timeout: 5000 }), /^v\d/);
    bindLocalTools(engine, {}, existsSync, process.platform);
    assert.match(execFileSync(target, ["--version"], { encoding: "utf8", timeout: 5000 }), /^v\d/);
    rmSync(sourceB);
    bindLocalTools(engine, { VIDEOCLAW_PORT_FFPROBE: sourceB }, existsSync, process.platform);
    assert.match(execFileSync(target, ["--version"], { encoding: "utf8", timeout: 5000 }), /^v\d/);
    assert.match(execFileSync(target, ["--version"], { cwd: a, env: childEnv, encoding: "utf8", timeout: 5000 }), /^v\d/);
    // 覆盖现有安装不触碰源文件，且支持非标准文件名的显式配置。
    const renamed = join(root, "renamed-tool" + suffix);
    linkSync(sourceA, renamed);
    bindLocalTools(engine, { VIDEOCLAW_PORT_FFPROBE: renamed }, existsSync, process.platform);
    assert.equal(statSync(target).ino, statSync(renamed).ino);
    assert.equal(readFileSync(wrongB, "utf8"), "不可执行的错误候选");
    // 受保护安装目录不允许硬链接时，验证真实复制降级仍可执行。
    const fallback = join(root, "fallback" + suffix);
    bindLocalTool(process.execPath, fallback, () => {});
    assert.match(execFileSync(fallback, ["--version"], { encoding: "utf8", timeout: 5000 }), /^v\d/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Windows 正在执行的工具换源：保留旧工具，释放占用后可更新", { skip: process.platform !== "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vc-busy-link-"));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const oldSource = join(root, "old.exe");
    const newSource = join(root, "new.exe");
    const target = join(root, "bound.exe");
    const script = join(root, "hold.cjs");
    copyFileSync(process.execPath, oldSource);
    copyFileSync(process.execPath, newSource);
    writeFileSync(script, 'process.stdout.write("ready"); setInterval(() => {}, 1000);');
    bindLocalTool(oldSource, target);
    child = spawn(target, [script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    await once(child.stdout!, "data", { signal: AbortSignal.timeout(5000) });
    const warnings: string[] = [];
    // 文件共享锁因 Windows 版本而异，单独注入确定的占用错误来验证保留逻辑。
    const renamed = mock.method(require("node:fs"), "renameSync", () => { throw Object.assign(new Error("模拟文件占用"), { code: "EBUSY" }); });
    try {
      bindLocalTool(newSource, target, (message) => warnings.push(message));
      assert.equal(statSync(target).ino, statSync(oldSource).ino);
      assert.equal(warnings.length, 1);
    } finally { renamed.mock.restore(); }
    warnings.length = 0;
    bindLocalTool(newSource, target, (message) => warnings.push(message));
    assert.equal(statSync(target).ino, statSync(warnings.length ? oldSource : newSource).ino);
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
    child.kill("SIGKILL");
    await exited;
    child = undefined;
    bindLocalTool(newSource, target);
    assert.equal(statSync(target).ino, statSync(newSource).ino);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
      child.kill("SIGKILL");
      await exited;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
