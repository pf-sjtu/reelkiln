export interface RuntimeFile { path: string; sha256: string }
export interface RuntimeProfile {
  schemaVersion: 1;
  targetId: "win32-arm64";
  pythonVersion: string;
  baseLockSha256: string;
  status: "ready";
  files: RuntimeFile[];
}

export function digest(bytes: Buffer): string;
export function parseProfile(bytes: Buffer): RuntimeProfile;
export function checkedFile(root: string, path: string): string;
/** 检查清单文件完整性；指定引擎目录时同时校验 Python pin 与基锁。 */
export function readProfile(directory: string, options?: { engineDirectory?: string }): {
  root: string;
  bytes: Buffer;
  profile: RuntimeProfile;
};
