import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import {
  detectWindowsHostArch,
  normalizeWindowsArch,
  resolveWindowsRuntime,
  selectWindowsRuntime,
  type WindowsHostArchOptions,
  type WindowsRuntimeOverride,
} from "../src/shared/runtime-architecture.mjs";

// 所有探测都显式注入 fixture；默认探针的测试也拦截子进程，绝不访问宿主 PowerShell。
const fixture = (options: WindowsHostArchOptions = {}): WindowsHostArchOptions => ({
  env: {}, processArch: "x64", machine: "unknown", nativeMachineProbe: null, ...options,
});

test("架构别名规范化，不将未知值默认为 x64", () => {
  for (const value of ["arm64", "ARM64", " aarch64 "]) assert.equal(normalizeWindowsArch(value), "arm64");
  for (const value of ["x64", "AMD64", " x86_64 "]) assert.equal(normalizeWindowsArch(value), "x64");
  for (const value of [undefined, null, 0xaa64, "unknown", "ia32", "", "auto"]) {
    assert.equal(normalizeWindowsArch(value), undefined);
  }
});

test("nativeMachine 解析 ARM64/x64 的整数、十进制及十六进制输出", () => {
  for (const value of [0xaa64, "43620\r\n", "0xAA64", "\uFEFF43620"]) {
    assert.deepEqual(detectWindowsHostArch(fixture({ nativeMachineProbe: () => value })), {
      hostArch: "arm64", source: "native-machine-probe",
    });
  }
  for (const value of [0x8664, "34404", "0X8664\r\n"]) {
    assert.deepEqual(detectWindowsHostArch(fixture({ nativeMachineProbe: () => value })), {
      hostArch: "x64", source: "native-machine-probe",
    });
  }
});

test("成功探针的未知原生码不允许被 ARM64 fallback 掩盖", () => {
  for (const value of [0, 0x14c, 0xa641, "unknown", "arm64", "43620 trailing", "", NaN]) {
    assert.throws(() => detectWindowsHostArch(fixture({
      processArch: "arm64", nativeMachineProbe: () => value,
    })), /未知 nativeMachine/);
  }
});

test("Windows ARM64 默认原生 ARM64，包括 x64 仿真进程", () => {
  for (const processArch of ["arm64", "x64"]) {
    assert.deepEqual(resolveWindowsRuntime(fixture({
      processArch, nativeMachineProbe: () => 0xaa64,
    })), {
      hostArch: "arm64", processArch, runtimeArch: "arm64", targetId: "win32-arm64",
      emulated: false, source: "native-machine-probe",
    });
  }
});

test("Windows x64 宿主默认 x64，接受 ia32 进程", () => {
  for (const processArch of ["x64", "ia32"]) {
    assert.deepEqual(resolveWindowsRuntime(fixture({
      processArch, nativeMachineProbe: () => 0x8664,
    })), {
      hostArch: "x64", processArch, runtimeArch: "x64", targetId: "win32-x64",
      emulated: false, source: "native-machine-probe",
    });
  }
});

test("machine=unknown 时 ARM64 process.arch 足以识别 ARM 主机", () => {
  assert.deepEqual(detectWindowsHostArch(fixture({ processArch: "arm64" })), {
    hostArch: "arm64", source: "process-arch",
  });
  assert.equal(resolveWindowsRuntime(fixture({ processArch: "arm64" })).runtimeArch, "arm64");
});

test("探针执行失败允许明确 native 环境信号 fallback，并标注来源", () => {
  const unavailable = () => { throw new Error("模拟探针不可执行"); };
  for (const [value, expected] of [["ARM64", "arm64"], ["AMD64", "x64"]] as const) {
    assert.deepEqual(detectWindowsHostArch(fixture({
      env: { PROCESSOR_ARCHITEW6432: value }, nativeMachineProbe: unavailable,
    })), { hostArch: expected, source: "env:PROCESSOR_ARCHITEW6432" });
  }
  assert.deepEqual(detectWindowsHostArch(fixture({
    env: { processor_architecture: "ARM64" }, nativeMachineProbe: unavailable,
  })), { hostArch: "arm64", source: "env:PROCESSOR_ARCHITECTURE" });
  assert.deepEqual(detectWindowsHostArch(fixture({ machine: "aarch64" })), {
    hostArch: "arm64", source: "machine-arm64",
  });
});

test("探针抛出非 Error 值仍按执行失败处理，未知 native 环境架构不可降级", () => {
  for (const error of [undefined, null, 0, "失败"]) {
    assert.equal(detectWindowsHostArch(fixture({
      processArch: "arm64", nativeMachineProbe: () => { throw error; },
    })).hostArch, "arm64");
  }
  assert.throws(() => detectWindowsHostArch(fixture({
    processArch: "arm64", env: { PROCESSOR_ARCHITEW6432: "riscv64" },
  })), /未知 Windows 原生环境架构/);
});

test("无探针且仅有 AMD64/x86_64 信号时拒绝猜测宿主", () => {
  for (const machine of ["unknown", "x86_64", "AMD64"]) {
    for (const env of [{}, { PROCESSOR_ARCHITECTURE: "AMD64" }]) {
      assert.throws(() => detectWindowsHostArch(fixture({ machine, env })), /不能排除 ARM64 仿真/);
    }
  }
  assert.throws(() => resolveWindowsRuntime({
    ...fixture(), override: "x64",
  }), /无法确认 Windows 主机架构/);
  assert.throws(() => detectWindowsHostArch(fixture({ processArch: "riscv64", machine: "riscv64" })), /无法确认/);
});

test("相互矛盾的 fallback 证据必须明确报错", () => {
  assert.throws(() => detectWindowsHostArch(fixture({
    processArch: "arm64", env: { PROCESSOR_ARCHITEW6432: "AMD64" },
  })), /互相矛盾/);
  assert.throws(() => detectWindowsHostArch(fixture({ env: {
    PROCESSOR_ARCHITEW6432: "AMD64", processor_architew6432: "ARM64",
  } })), /互相矛盾/);
});

test("ARM64 可强制 x64 runtime，仿真标志描述 runtime 而非当前进程", () => {
  for (const processArch of ["arm64", "x64"]) {
    assert.deepEqual(selectWindowsRuntime({ hostArch: "arm64", processArch, override: "x64" }), {
      hostArch: "arm64", processArch, runtimeArch: "x64", targetId: "win32-x64", emulated: true,
    });
    for (const override of [undefined, "auto", "arm64"] as const) {
      assert.equal(selectWindowsRuntime({ hostArch: "arm64", processArch, override }).emulated, false);
    }
  }
});

test("x64 主机拒绝 ARM64 runtime/进程，未知主机/进程拒绝选择", () => {
  assert.throws(() => selectWindowsRuntime({ hostArch: "x64", processArch: "x64", override: "arm64" }), /不能选择 ARM64/);
  assert.throws(() => selectWindowsRuntime({ hostArch: "x64", processArch: "arm64" }), /不能运行 ARM64/);
  assert.throws(() => selectWindowsRuntime({ hostArch: "unknown" as "x64", processArch: "x64" }), /未知 Windows 主机架构/);
  assert.throws(() => selectWindowsRuntime({ hostArch: "x64", processArch: "riscv64" }), /未知 Windows 进程架构/);
});

test("非法 override 不接受空值、别名、大写或空白", () => {
  for (const override of ["", "ARM64", "AMD64", "x86_64", " auto ", "riscv64", null, 0]) {
    assert.throws(() => selectWindowsRuntime({
      hostArch: "arm64", processArch: "arm64", override: override as WindowsRuntimeOverride,
    }), /VIDEOCLAW_PORT_RUNTIME_ARCH 非法/);
  }
  assert.throws(() => resolveWindowsRuntime({
    ...fixture({ processArch: "arm64", env: { VIDEOCLAW_PORT_RUNTIME_ARCH: "" } }),
  }), /非法/);
  assert.throws(() => resolveWindowsRuntime({
    ...fixture({ processArch: "arm64" }), override: null as unknown as WindowsRuntimeOverride,
  }), /非法/);
});

test("resolve 使用环境 override；显式 auto 优先，hostArch 可用于受控跨编译", () => {
  let calls = 0;
  const options = {
    ...fixture({ env: { VIDEOCLAW_PORT_RUNTIME_ARCH: "x64" }, nativeMachineProbe: () => { calls++; return 0xaa64; } }),
    hostArch: "arm64" as const,
  };
  assert.equal(resolveWindowsRuntime(options).runtimeArch, "x64");
  assert.deepEqual(resolveWindowsRuntime({ ...options, override: "auto" }), {
    hostArch: "arm64", processArch: "x64", runtimeArch: "arm64", targetId: "win32-arm64",
    emulated: false, source: "explicit-host-arch",
  });
  assert.equal(calls, 0);
  assert.equal(resolveWindowsRuntime({
    ...fixture(), hostArch: "x64", override: "x64",
  }).runtimeArch, "x64");
});

test("每次显式 fixture/fake 不受全局缓存污染，复用 fake 仍重新探测", () => {
  let calls = 0;
  const probe = () => ++calls === 1 ? 0xaa64 : 0x8664;
  assert.equal(detectWindowsHostArch(fixture({ nativeMachineProbe: probe })).hostArch, "arm64");
  assert.equal(detectWindowsHostArch(fixture({ nativeMachineProbe: probe })).hostArch, "x64");
  assert.equal(calls, 2);
  assert.equal(detectWindowsHostArch(fixture({ processArch: "arm64" })).hostArch, "arm64");
  assert.throws(() => detectWindowsHostArch(fixture()), /无法确认/);
  assert.equal(detectWindowsHostArch(fixture({ nativeMachineProbe: () => 0xaa64 })).hostArch, "arm64");
});

test("默认探针惰性调用固定 PowerShell 脚本、使用超时和缓存，并隔离路径", (t) => {
  let calls = 0;
  t.mock.method(childProcess, "execFileSync", (file: string, args: string[], options: Record<string, unknown>) => {
    calls++;
    assert.match(file, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    assert.equal(args.length, 4);
    const script = Buffer.from(args[3], "base64").toString("utf16le");
    assert.match(script, /IsWow64Process2/);
    assert.match(script, /GetCurrentProcess/);
    assert.doesNotMatch(script, /不可信输入|fixture/);
    assert.equal(options.timeout, 5000);
    assert.equal(options.shell, false);
    return calls === 1 ? "43620\r\n" : "34404\r\n";
  });
  syncBuiltinESMExports();
  try {
    // 尚未调用探测，不会启动子进程。
    assert.equal(calls, 0);
    const options = { env: { SystemRoot: "C:\\fixture-不可信输入" }, processArch: "x64", machine: "unknown" };
    assert.equal(detectWindowsHostArch(options).hostArch, "arm64");
    assert.equal(detectWindowsHostArch(options).hostArch, "arm64");
    assert.equal(calls, 1);
    assert.equal(detectWindowsHostArch({ ...options, env: { SystemRoot: "C:\\fixture-other" } }).hostArch, "x64");
    assert.equal(calls, 2);
    assert.throws(() => detectWindowsHostArch(fixture()), /无法确认/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("默认探针缓存执行失败，但不会缓存受调用参数影响的 fallback 结论", (t) => {
  let calls = 0;
  t.mock.method(childProcess, "execFileSync", () => { calls++; throw new Error("模拟启动失败"); });
  syncBuiltinESMExports();
  try {
    const options = { env: { SystemRoot: "C:\\fixture-failed" }, processArch: "arm64", machine: "unknown" };
    assert.equal(detectWindowsHostArch(options).hostArch, "arm64");
    assert.throws(() => detectWindowsHostArch({ ...options, processArch: "x64" }), /无法确认/);
    assert.equal(calls, 2); // WinAPI PowerShell 与只读注册表探针各失败一次，之后缓存。
    assert.throws(() => detectWindowsHostArch({ ...options, env: {}, processArch: "x64" }), /无法确认/);
    assert.throws(() => detectWindowsHostArch({
      ...options, env: { SystemRoot: "relative" }, processArch: "x64",
    }), /无法确认/);
    assert.equal(calls, 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("PowerShell 受限时从系统注册表识别宿主，不误用进程 AMD64", (t) => {
  let calls = 0;
  t.mock.method(childProcess, "execFileSync", (file: string, args: string[], options: Record<string, unknown>) => {
    calls++;
    if (file.endsWith("powershell.exe")) throw new Error("模拟企业策略禁用 PowerShell");
    assert.ok(file.endsWith("reg.exe"));
    assert.deepEqual(args, ["query", String.raw`HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment`, "/v", "PROCESSOR_ARCHITECTURE"]);
    assert.equal(options.shell, false);
    return "HKEY_LOCAL_MACHINE\r\n    PROCESSOR_ARCHITECTURE    REG_SZ    ARM64\r\n";
  });
  syncBuiltinESMExports();
  try {
    const options = { env: { SystemRoot: "C:/fixture-registry-arm" }, processArch: "x64", machine: "x86_64" };
    assert.deepEqual(detectWindowsHostArch(options), { hostArch: "arm64", source: "native-system-registry" });
    assert.equal(detectWindowsHostArch(options).hostArch, "arm64");
    assert.equal(calls, 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("注册表可确认 x64 主机，未知宿主值不能由 ARM 进程 fallback 掩盖", (t) => {
  t.mock.method(childProcess, "execFileSync", (file: string) => {
    if (file.endsWith("powershell.exe")) throw new Error("模拟不可执行");
    return file.includes("registry-unknown")
      ? "    PROCESSOR_ARCHITECTURE    REG_SZ    RISCV64\r\n"
      : "    PROCESSOR_ARCHITECTURE    REG_SZ    AMD64\r\n";
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(detectWindowsHostArch({ env: { SystemRoot: "C:/fixture-registry-x64" }, processArch: "x64", machine: "unknown" }), {
      hostArch: "x64", source: "native-system-registry",
    });
    assert.throws(() => detectWindowsHostArch({ env: { SystemRoot: "C:/fixture-registry-unknown" }, processArch: "arm64", machine: "unknown" }), /未知 nativeMachine/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
