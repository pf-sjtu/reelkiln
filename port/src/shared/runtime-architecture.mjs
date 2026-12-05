import { execFileSync } from "node:child_process";
import { machine as osMachine } from "node:os";
import { win32 } from "node:path";

// 固定脚本不插入用户字符串；输出仅为 IsWow64Process2 的 nativeMachine 数值。
const NATIVE_MACHINE_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RuntimeArchitectureNative {
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWow64Process2(IntPtr process, out ushort processMachine, out ushort nativeMachine);
    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();
}
'@
[UInt16]$processMachine = 0
[UInt16]$nativeMachine = 0
if (-not [RuntimeArchitectureNative]::IsWow64Process2([RuntimeArchitectureNative]::GetCurrentProcess(), [ref]$processMachine, [ref]$nativeMachine)) {
    throw 'IsWow64Process2 调用失败'
}
[Console]::WriteLine($nativeMachine)
`;
const ENCODED_COMMAND = Buffer.from(NATIVE_MACHINE_SCRIPT, "utf16le").toString("base64");
const defaultProbeCache = new Map();

/** 仅规范化已知别名；未知值由调用方决定是否报错。 */
export function normalizeWindowsArch(value) {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "arm64":
    case "aarch64":
      return "arm64";
    case "x64":
    case "amd64":
    case "x86_64":
      return "x64";
    default:
      return undefined;
  }
}

function parseNativeMachine(value) {
  // 原生探针允许返回 WinAPI 整数、十进制或十六进制文本，不接受含糊的架构别名。
  const text = typeof value === "string" ? value.trim().replace(/^\uFEFF/, "").trim() : value;
  const code = typeof text === "number" ? text
    : typeof text === "string" && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(text) ? Number(text) : NaN;
  if (code === 0xaa64) return "arm64";
  if (code === 0x8664) return "x64";
  throw new Error("Windows 原生探针返回未知 nativeMachine，必须为 0xAA64 或 0x8664");
}

function readDefaultProbe(env) {
  const root = env.SystemRoot ?? env.SYSTEMROOT;
  if (!root || !win32.isAbsolute(root)) {
    throw new Error("无法执行 Windows 原生探针：SystemRoot 必须为绝对路径");
  }
  const executable = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // 只缓存默认探针（含执行失败），按绝对程序路径隔离；导入模块时不会执行探测。
  const key = executable.toLowerCase();
  if (!defaultProbeCache.has(key)) {
    try {
      const value = execFileSync(executable, [
        "-NoProfile", "-NonInteractive", "-EncodedCommand", ENCODED_COMMAND,
      ], { encoding: "utf8", timeout: 5000, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
      defaultProbeCache.set(key, { value, source: "native-machine-probe" });
    } catch (probeError) {
      // 企业环境可能禁用 PowerShell/Add-Type；读取系统级注册表，不把进程的 AMD64 当宿主。
      try {
        const text = execFileSync(win32.join(root, "System32", "reg.exe"), [
          "query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "/v", "PROCESSOR_ARCHITECTURE",
        ], { encoding: "utf8", timeout: 5000, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
        const value = /PROCESSOR_ARCHITECTURE\s+REG_SZ\s+(\S+)/i.exec(text)?.[1];
        const arch = normalizeWindowsArch(value);
        defaultProbeCache.set(key, {
          value: arch === "arm64" ? 0xaa64 : arch === "x64" ? 0x8664 : value ?? "",
          source: "native-system-registry",
        });
      } catch (registryError) {
        defaultProbeCache.set(key, { error: new AggregateError([probeError, registryError], "Windows 本机架构探针均不可用") });
      }
    }
  }
  const cached = defaultProbeCache.get(key);
  if (cached.error) throw cached.error;
  return cached;
}

function environmentValue(env, name) {
  const values = Object.entries(env)
    .filter(([key, value]) => key.toUpperCase() === name && value !== undefined)
    .map(([, value]) => value);
  // Windows 环境变量名不区分大小写；人工 fixture 中的冲突也不可悄悄覆盖。
  const normalized = values.map(normalizeWindowsArch);
  if (new Set(normalized).size > 1) throw new Error("Windows 主机环境信号互相矛盾：" + name);
  if (name === "PROCESSOR_ARCHITEW6432" && values.some((value) => normalizeWindowsArch(value) === undefined)) {
    throw new Error("未知 Windows 原生环境架构：" + name);
  }
  return normalized[0];
}

/**
 * 证据等级：WinAPI 原生码 > 明确 ARM64 进程/native 环境信号 > 无法确认。
 * x64 进程、PROCESSOR_ARCHITECTURE=AMD64、machine=x86_64 均可能来自 ARM 仿真。
 * nativeMachineProbe=null 禁用外部探针；注入函数每次调用，绝不使用默认全局缓存。
 */
export function detectWindowsHostArch(options = {}) {
  const env = options.env ?? process.env;
  const processArch = options.processArch ?? process.arch;
  const machine = options.machine ?? osMachine();
  let probeValue;
  let source = "native-machine-probe";
  let probeFailure;
  let probeFailed = false;
  try {
    if (options.nativeMachineProbe === null) throw new Error("已禁用原生探针");
    if (options.nativeMachineProbe) probeValue = options.nativeMachineProbe();
    else {
      const detected = readDefaultProbe(env);
      probeValue = detected.value;
      source = detected.source;
    }
  } catch (error) {
    probeFailed = true;
    probeFailure = error;
  }
  // 探针执行成功但输出未知时直接报错，不以较弱信号掩盖未知原生架构。
  if (!probeFailed) return { hostArch: parseNativeMachine(probeValue), source };

  const signals = [];
  if (normalizeWindowsArch(processArch) === "arm64") signals.push(["arm64", "process-arch"]);
  const nativeEnv = environmentValue(env, "PROCESSOR_ARCHITEW6432");
  if (nativeEnv) signals.push([nativeEnv, "env:PROCESSOR_ARCHITEW6432"]);
  if (environmentValue(env, "PROCESSOR_ARCHITECTURE") === "arm64") {
    signals.push(["arm64", "env:PROCESSOR_ARCHITECTURE"]);
  }
  // machine 的 ARM64 阳性信号可确认 ARM；其 x64 值不能排除仿真。
  if (normalizeWindowsArch(machine) === "arm64") signals.push(["arm64", "machine-arm64"]);
  if (new Set(signals.map(([arch]) => arch)).size > 1) {
    throw new Error("Windows 主机架构证据互相矛盾，不能自动选择 runtime");
  }
  if (signals.length) return { hostArch: signals[0][0], source: signals[0][1] };
  throw new Error(
    "无法确认 Windows 主机架构：原生探针不可用，且缺少可靠 native 信号；"
    + "x64 进程、AMD64 环境值或 x86_64 machine 不能排除 ARM64 仿真。"
    + "受控跨编译测试可显式传入 hostArch",
    { cause: probeFailure },
  );
}

/** 严格选择 runtime；emulated 表示所选 runtime 是否在主机上仿真，而非当前进程状态。 */
export function selectWindowsRuntime({ hostArch, processArch = process.arch, override } = {}) {
  if (hostArch !== "arm64" && hostArch !== "x64") {
    throw new Error("未知 Windows 主机架构：仅支持 arm64 或 x64");
  }
  if (processArch !== "arm64" && processArch !== "x64" && processArch !== "ia32") {
    throw new Error("未知 Windows 进程架构：仅支持 arm64、x64 或 ia32");
  }
  if (hostArch === "x64" && processArch === "arm64") {
    throw new Error("Windows x64 主机不能运行 ARM64 进程");
  }
  // 空字符串也属于非法配置，避免拼写错误或空环境变量被默认为 auto。
  if (override !== undefined && override !== "auto" && override !== "arm64" && override !== "x64") {
    throw new Error("VIDEOCLAW_PORT_RUNTIME_ARCH 非法：仅支持 auto、arm64 或 x64");
  }
  const runtimeArch = override === undefined || override === "auto" ? hostArch : override;
  if (hostArch === "x64" && runtimeArch === "arm64") {
    throw new Error("Windows x64 主机不能选择 ARM64 runtime");
  }
  return {
    hostArch, processArch, runtimeArch, targetId: "win32-" + runtimeArch,
    emulated: hostArch !== runtimeArch,
  };
}

/** 显式 hostArch 只用于受控调用，跳过探针；显式 override 优先于环境变量。 */
export function resolveWindowsRuntime(options = {}) {
  const env = options.env ?? process.env;
  const processArch = options.processArch ?? process.arch;
  const detected = options.hostArch !== undefined
    ? { hostArch: options.hostArch, source: "explicit-host-arch" }
    : detectWindowsHostArch({ ...options, env, processArch });
  const selected = selectWindowsRuntime({
    hostArch: detected.hostArch,
    processArch,
    override: Object.hasOwn(options, "override") ? options.override : env.VIDEOCLAW_PORT_RUNTIME_ARCH,
  });
  return { ...selected, source: detected.source };
}
