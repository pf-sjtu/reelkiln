import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Plat } from "../platform";

const ROOT = "${VIDEOCLAW_ENGINE:-$CLAUDE_PROJECT_DIR}";
const canonical = {
  PreToolUse: `"${ROOT}/.venv/bin/python" "${ROOT}/.claude/hooks/production_guard.py"`,
  Stop: `"${ROOT}/.venv/bin/python" "${ROOT}/tools/qa_gate.py" --hook`,
};

/** 仅修复安装副本中已知的原版 POSIX Python hook 路径，不替换/新增授权规则。 */
export function ensurePortableHookSettings(engineDirectory: string, platform: Plat = process.platform): number {
  if (platform !== "win32") return 0;
  const directory = join(engineDirectory, ".claude");
  const file = join(directory, "settings.json");
  if (!existsSync(file)) return 0;
  const folder = lstatSync(directory), info = lstatSync(file);
  if (!folder.isDirectory() || folder.isSymbolicLink() || !info.isFile() || info.isSymbolicLink() || info.nlink > 1) {
    throw new Error("不能修复链接或非独立普通文件形式的 engine hook settings");
  }
  const settings = JSON.parse(readFileSync(file, "utf8"));
  let changed = 0;
  for (const [event, expected] of Object.entries(canonical)) {
    const entries = settings?.hooks?.[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (event === "PreToolUse" && entry?.matcher !== "Bash|mcp__device__bash") continue;
      if (!Array.isArray(entry?.hooks)) continue;
      for (const hook of entry.hooks) {
        if (hook?.type === "command" && hook.command === expected) {
          hook.command = expected.replace("/.venv/bin/python", "/.venv/Scripts/python.exe");
          changed++;
        }
      }
    }
  }
  if (!changed) return 0;
  const temporary = join(directory, `.settings-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: info.mode & 0o777 });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
  return changed;
}
