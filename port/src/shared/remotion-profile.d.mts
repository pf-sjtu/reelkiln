/// <reference types="node" />

export const REQUIRED_REMOTION_FILES: readonly [
  "remotion.exe", "avcodec-61.dll", "avformat-61.dll", "avfilter-10.dll",
  "avdevice-61.dll", "avutil-59.dll", "swresample-5.dll", "swscale-8.dll",
];
export const REQUIRED_RENDERER_FILES: readonly [
  "@remotion/renderer/package.json", "@remotion/cli/package.json",
  "@remotion/cli/remotion-cli.js",
  "@remotion/renderer/dist/options/audio-codec.js",
  "@remotion/renderer/dist/options/browser-executable.js",
  "@remotion/renderer/dist/options/binaries-directory.js",
  "@remotion/renderer/dist/options/chrome-mode.js",
];
export interface RemotionProfileFile { path: string; sha256: string }
export interface RemotionProfile {
  schemaVersion: 1;
  targetId: "win32-arm64";
  status: "ready";
  preparedBy: "reelkiln.promote-remotion-native";
  rendererVersion: "4.0.505";
  aacEncoder: "aac";
  files: RemotionProfileFile[];
  rendererFiles: RemotionProfileFile[];
}
/** 纯 JSON schema 解析；不读取资源或实际 npm 文件。 */
export function parseRemotionProfile(bytes: Buffer | string): RemotionProfile;
/** 只读静态完整性校验；不代表功能、安全、许可批准或实际 npm 树通过校验。 */
export function readRemotionProfile(directory: string): {
  root: string;
  bytes: Buffer;
  profile: RemotionProfile;
  profileSha256: string;
};
