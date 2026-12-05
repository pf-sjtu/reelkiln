export const MIN_PLAN_FREE_ENGINE_APP_VERSION: "0.0.11";
export interface EngineManifest { version: string; minAppVersion: string; sha256?: string; file?: string; url?: string; [key: string]: unknown }
export function compareEngineVersions(a: string, b: string): number;
export function engineManifestCompatibility(value: unknown, appVersion: string): { compatible: true; manifest: EngineManifest } | { compatible: false; reason: string };
