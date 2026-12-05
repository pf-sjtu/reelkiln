// 仅开发入口调用；不在测试模块或打包应用中自动读取配置。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

export function loadLocalEnv(o: { appRoot: string; env?: NodeJS.ProcessEnv; packaged?: boolean }): string | undefined {
  if (o.packaged) return undefined;
  const file = resolve(o.appRoot, "..", ".env");
  let content: string;
  try { content = readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const env = o.env ?? process.env;
  for (const [key, value] of Object.entries(parseEnv(content))) {
    if (env[key] === undefined) env[key] = value;
  }
  return file;
}
