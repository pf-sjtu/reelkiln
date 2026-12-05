export type WindowsArch = "arm64" | "x64";
export type WindowsProcessArch = WindowsArch | "ia32";
export type WindowsRuntimeOverride = "auto" | WindowsArch;
export type WindowsHostArchSource =
  | "native-machine-probe"
  | "native-system-registry"
  | "process-arch"
  | "env:PROCESSOR_ARCHITEW6432"
  | "env:PROCESSOR_ARCHITECTURE"
  | "machine-arm64"
  | "explicit-host-arch";

/** 返回 WinAPI nativeMachine 整数或其十进制/十六进制文本；抛错表示探针不可执行。 */
export type NativeMachineProbe = () => number | string;

export interface WindowsHostArchOptions {
  env?: NodeJS.ProcessEnv;
  processArch?: string;
  machine?: string;
  /** null 禁用外部探针；fake 每次调用，不与默认探针共享缓存。 */
  nativeMachineProbe?: NativeMachineProbe | null;
}

export interface WindowsHostArchitecture {
  hostArch: WindowsArch;
  source: Exclude<WindowsHostArchSource, "explicit-host-arch">;
}

export interface WindowsRuntimeSelection {
  hostArch: WindowsArch;
  processArch: WindowsProcessArch;
  runtimeArch: WindowsArch;
  targetId: `win32-${WindowsArch}`;
  /** 表示所选 runtime 在主机上是否仿真，不表示当前进程是否仿真。 */
  emulated: boolean;
}

export interface WindowsRuntimeSelectionOptions {
  hostArch: WindowsArch;
  processArch?: string;
  override?: WindowsRuntimeOverride;
}

export interface WindowsRuntimeOptions extends WindowsHostArchOptions {
  /** 受控跨编译测试可直接指定；此时不会调用原生探针。 */
  hostArch?: WindowsArch;
  override?: WindowsRuntimeOverride;
}

export interface ResolvedWindowsRuntime extends WindowsRuntimeSelection {
  source: WindowsHostArchSource;
}

export function normalizeWindowsArch(value: unknown): WindowsArch | undefined;
export function detectWindowsHostArch(options?: WindowsHostArchOptions): WindowsHostArchitecture;
export function selectWindowsRuntime(options: WindowsRuntimeSelectionOptions): WindowsRuntimeSelection;
export function resolveWindowsRuntime(options?: WindowsRuntimeOptions): ResolvedWindowsRuntime;
