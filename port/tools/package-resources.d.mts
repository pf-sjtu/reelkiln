export function optionalResourceDirectory(path: string): string | null;
export function validateEngineSource(directory: string, appVersion?: string): { file: string; sha256: string; [key: string]: unknown };
export function validateBootstrapTools(directory: string): { schemaVersion: 1; targetId: "win32-arm64"; files: { path: string; sha256: string; machine?: string }[]; [key: string]: unknown };
export function validateWindowsArmResources(o: { pythonRuntimeDir: string; bootstrapDir: string; engineDistDir: string; engineDirectory?: string; appVersion?: string }): { profileFiles: number };
