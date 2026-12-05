// PORT-NEW (docs/18): electron-builder configuration for the port, as a pure function so it can be
// unit-tested (test/packaging.test.ts) and driven by tools/package.mjs.
//
// Layout of a packaged app (all targets):
//   resources/app.asar                    dist/** (esbuild bundles: main, preload, renderer, worker, cli)
//                                         + package.json. No node_modules: every runtime dependency is
//                                         bundled by esbuild (only `electron` is external).
//   resources/claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk          (SDK, ESM)
//   resources/claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk-<os>-<arch>/claude[.exe]
//   resources/claude-agent-sdk/node_modules/<peer deps: @anthropic-ai/sdk, @modelcontextprotocol/sdk, zod …>
// → agent-sdk.ts discovery candidate #4 `<resourcesPath>/claude-agent-sdk` (resolveSdkPackageDir
//   checks <dir>/node_modules/@anthropic-ai/claude-agent-sdk). Kept OUTSIDE app.asar on purpose: the
//   SDK spawns the native `claude` executable, which cannot be executed from inside an asar archive
//   (the original solves the same problem with asarUnpack → app.asar.unpacked/node_modules, which our
//   discovery also checks as candidate #3).
// 可选 bootstrapDir 携带 FFmpeg/Node/npm/uv 工具；engineDistDir 携带独立的引擎源码
// manifest + tar 到 resources/bootstrap，供新机器自举。Codex 和 Claude Code 登录不在此接线。
// 可选的 Windows Python runtime 整目录放在 resources/python-runtime，不进入 asar 或 SDK。
// Windows ARM64 Remotion 原生资源放在 resources/remotion-runtime/win32-arm64；preload 随主 bundle。

// 导入不执行宿主探针；仅 Windows 默认目标选择时调用，测试可注入检测器。
import { resolveWindowsRuntime } from "../src/shared/runtime-architecture.mjs";

/** Electron 目标架构独立于 Python runtime 覆盖；显式目标允许交叉编译。 */
export function selectPackageArch({ platform, hostPlatform, processArch, explicitArch, detectWindowsHost = resolveWindowsRuntime }) {
  const requireArch = (arch) => {
    if (arch !== "x64" && arch !== "arm64") throw new Error(`打包架构非法：${arch}；仅支持 x64 或 arm64（--arch）`);
    return arch;
  };
  if (explicitArch !== undefined) return requireArch(explicitArch);
  requireArch(processArch);
  if (platform === "win" && (hostPlatform === "win" || hostPlatform === "win32")) {
    return requireArch(detectWindowsHost({ override: "auto", processArch }).hostArch);
  }
  return requireArch(processArch);
}

/** electron-builder platform keys → node process.platform values. */
export const PLATFORMS = {
  linux: { os: "linux", targets: ["AppImage", "deb"], exe: "claude", verifiedOnBox: true },
  win: { os: "win32", targets: ["nsis", "portable"], exe: "claude.exe", verifiedOnBox: false },
  mac: { os: "darwin", targets: ["dmg"], exe: "claude", verifiedOnBox: false },
};
export const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
export const SDK_RESOURCE_DIR = "claude-agent-sdk";
export const ORIGINAL_RENDERER_RESOURCE_DIR = "renderer-original";

/** Native-binary package name for a node platform/arch (what install-agent-sdk.mjs pulls in). */
export const nativeSdkPackage = (os, arch) => `${SDK_PACKAGE}-${os}-${arch}`;

/** Filter for extraResources: keep the SDK + its peers, drop native packages of OTHER platforms
 *  (npm --os/--cpu already avoids most; this is a guard against a stale multi-platform vendor dir). */
export function sdkResourceFilter(os, arch) {
  const keep = nativeSdkPackage(os, arch);
  const drop = [];
  for (const p of Object.values(PLATFORMS)) for (const a of ["x64", "arm64"]) for (const suf of ["", "-musl"]) {
    const name = `${nativeSdkPackage(p.os, a)}${suf}`;
    // the -musl build of the target is dropped too (glibc assumed; 200+ MB) — see docs/18 §6
    if (name !== keep) drop.push(`!${name}{,/**/*}`);
  }
  return ["**/*", ...drop, "!**/.bin{,/**/*}", "!**/*.map"];
}

/**
 * @param {{ platform: "linux"|"win"|"mac", arch: "x64"|"arm64", sdkDir?: string|null, version: string, outDir?: string }} o
 *   sdkDir = an install-agent-sdk.mjs directory (contains node_modules/@anthropic-ai/claude-agent-sdk),
 *   null = package WITHOUT the SDK (agent path then needs VIDEOCLAW_CLAUDE_AGENT_SDK / ~/.videoclaw).
 *   originalRendererDir (docs/21 M1) = the shipped, unmodified app/out/renderer → resources/renderer-original
 *   (the window's default page, see src/main/renderer-entry.ts).
 *   quickstartsDir (docs/24) = the shipped app/resources/quickstarts → resources/quickstarts.
 *   pythonRuntimeDir = 完整 profile/wheel 目录 → resources/python-runtime，保留所有架构。
 *   remotionRuntimeDir = 已完整校验的 ARM64 profile 根目录 → resources/remotion-runtime/win32-arm64。
 *   engineDistDir = 独立引擎源码目录，仅复制 manifest + engine*.tar.gz → resources/bootstrap。
 */
export function builderConfig(o) {
  const p = PLATFORMS[o.platform];
  if (!p) throw new Error(`unknown platform ${o.platform}`);
  const extraResources = [
    ...(o.sdkDir ? [{ from: `${o.sdkDir}/node_modules`, to: `${SDK_RESOURCE_DIR}/node_modules`, filter: sdkResourceFilter(p.os, o.arch) }] : []),
    ...(o.originalRendererDir ? [{ from: o.originalRendererDir, to: ORIGINAL_RENDERER_RESOURCE_DIR, filter: ["**/*", "!**/*.map"] }] : []),
    // docs/24: the shipped bundled Quickstart catalog (app/resources/quickstarts) → resources/quickstarts,
    // the original QuickstartCatalogStore candidate root join(process.resourcesPath, "quickstarts") (L61021)
    ...(o.quickstartsDir ? [{ from: o.quickstartsDir, to: "quickstarts" }] : []),
    // docs/39 M22: the original's bootstrap tool root join(process.resourcesPath, "bootstrap") (L9296) — on macOS it
    // carries the `voice-dictation` helper built from app/native/VoiceDictation.swift (voiceTools L10465)
    ...(o.bootstrapDir ? [{ from: o.bootstrapDir, to: "bootstrap" }] : []),
    ...(o.engineDistDir ? [{ from: o.engineDistDir, to: "bootstrap", filter: ["engine.manifest.json", "engine*.tar.gz"] }] : []),
    // x64 Electron 在 ARM 宿主上也可能需要 ARM profile；不可按 Electron 架构过滤。
    ...(o.pythonRuntimeDir ? [{ from: o.pythonRuntimeDir, to: "python-runtime" }] : []),
    ...(p.os === "win32" && o.arch === "arm64" && o.remotionRuntimeDir
      ? [{ from: o.remotionRuntimeDir, to: "remotion-runtime/win32-arm64" }] : []),
  ];
  return {
    appId: "com.videoclaw.port",
    // distinct from the original "Videoclaw" → separate userData dir (~/.config/Videoclaw Port),
    // so a packaged port never rewrites the real app's settings.json
    productName: "Videoclaw Port",
    executableName: "videoclaw-port",
    copyright: "Videoclaw port (reconstruction) — not an official build",
    artifactName: "Videoclaw-Port-${version}-${os}-${arch}.${ext}",
    directories: { output: o.outDir ?? "release", buildResources: "build-resources" },
    asar: true,
    files: ["package.json", "dist/**/*", "!dist/**/*.map", "!node_modules{,/**/*}", "!vendor{,/**/*}", "!dist-test{,/**/*}"],
    extraMetadata: { main: "dist/main/index.cjs", version: o.version, desktopName: "videoclaw-port.desktop" },
    extraResources,
    // node:sqlite is a Node builtin inside Electron (no native addon) → nothing to rebuild
    npmRebuild: false,
    nodeGypRebuild: false,
    buildDependenciesFromSource: false,
    // docs/33 M16 T3: a generic publish target so electron-builder writes resources/app-update.yml
    // (updaterCacheDirName) — electron-updater's download helper reads it even when createAppUpdater sets the feed
    // URL itself (L2257 setFeedURL `${gateway}/v1/app/updates/${channel}/`). Nothing is uploaded (publish: "never").
    publish: [{ provider: "generic", url: "https://videoclaw-gw-650303209435.us-central1.run.app/v1/app/updates/latest/" }],
    linux: {
      target: p.os === "linux" ? p.targets.map((t) => ({ target: t, arch: [o.arch] })) : undefined,
      category: "AudioVideo",
      syncDesktopName: true,
      maintainer: "Videoclaw port <port@videoclaw.invalid>",
      synopsis: "Videoclaw desktop (port)",
      description: "Cross-platform port of the Videoclaw 0.0.40 Electron shell (custom LLM routes, Claude Agent SDK).",
    },
    deb: { depends: ["libgtk-3-0", "libnotify4", "libnss3", "libxss1", "libxtst6", "xdg-utils", "libatspi2.0-0", "libuuid1", "libsecret-1-0"] },
    // UNVERIFIED on the box (no wine / macOS): config only, see docs/18 §6
    win: { target: p.os === "win32" ? p.targets.map((t) => ({ target: t, arch: [o.arch] })) : undefined },
    nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, artifactName: "Videoclaw-Port-${version}-win-${arch}-setup.${ext}" },
    // docs/34 M17: a portable single-file .exe next to the installer (distinct name — both would be .exe)
    portable: { artifactName: "Videoclaw-Port-${version}-win-${arch}-portable.${ext}" },
    mac: { target: p.os === "darwin" ? p.targets.map((t) => ({ target: t, arch: [o.arch] })) : undefined, category: "public.app-category.video", hardenedRuntime: true, identity: null },
    dmg: { artifactName: "Videoclaw-Port-${version}-${arch}.dmg" },
  };
}

/** Checks a staged SDK dir before packaging (pure; fs injected). Returns problems (empty = ok). */
export function validateSdkStaging(sdkDir, { os, arch, pinned, strictVersion = false, exists, readJson }) {
  const problems = [];
  const sdkPkg = `${sdkDir}/node_modules/${SDK_PACKAGE}`;
  if (!exists(`${sdkPkg}/package.json`) || !exists(`${sdkPkg}/sdk.mjs`)) { problems.push(`SDK not installed under ${sdkDir} (run npm run agent-sdk:install)`); return problems; }
  const pkg = readJson(`${sdkPkg}/package.json`);
  const v = pkg.version;
  if (pkg.name !== SDK_PACKAGE || typeof v !== "string" || !v.trim()) problems.push("SDK 包身份或版本字段无效");
  if (strictVersion && v !== pinned) problems.push(`SDK version ${v} != pinned ${pinned}`);
  const exe = `${sdkDir}/node_modules/${nativeSdkPackage(os, arch)}/${os === "win32" ? "claude.exe" : "claude"}`;
  if (!exists(exe)) problems.push(`native claude binary missing: ${exe} (install with --os ${os} --cpu ${arch})`);
  return problems;
}
