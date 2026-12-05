import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLocalEnv } from "../src/shared/local-env";

test("根目录 dotenv：支持中文、空格、引号、CRLF，不覆盖已设置的进程变量", () => {
  const root = mkdtempSync(join(tmpdir(), "reelkiln-env-"));
  try {
    const appRoot = join(root, "port");
    mkdirSync(appRoot);
    writeFileSync(join(root, ".env"), '# 本地路径\r\nVIDEOCLAW_PORT_FFMPEG="C:/媒体 Tools/ffmpeg.exe"\r\nVIDEOCLAW_CODEX_BIN=\r\nEXISTING=file\r\n');
    const env: NodeJS.ProcessEnv = { EXISTING: "process", UNRELATED: "keep" };
    assert.equal(loadLocalEnv({ appRoot, env }), join(root, ".env"));
    assert.equal(env.VIDEOCLAW_PORT_FFMPEG, "C:/媒体 Tools/ffmpeg.exe");
    assert.equal(env.VIDEOCLAW_CODEX_BIN, "");
    assert.equal(env.EXISTING, "process");
    assert.equal(env.UNRELATED, "keep");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("未配置和打包模式不加载 dotenv，读取错误不被静默忽略", () => {
  const root = mkdtempSync(join(tmpdir(), "reelkiln-env-"));
  try {
    const appRoot = join(root, "port");
    const env: NodeJS.ProcessEnv = {};
    assert.equal(loadLocalEnv({ appRoot, env }), undefined);
    writeFileSync(join(root, ".env"), "FROM_FILE=yes\n");
    assert.equal(loadLocalEnv({ appRoot, env, packaged: true }), undefined);
    assert.deepEqual(env, {});
    rmSync(join(root, ".env"));
    mkdirSync(join(root, ".env"));
    assert.throws(() => loadLocalEnv({ appRoot, env }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
