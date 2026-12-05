# Windows ARM64 默认 Remotion 接线

## 当前边界

已实现 port 自有资源、安装器、固定原文 CJS preload、Bootstrap/GUI/CLI/worker 环境与打包接线。资源在原版 `app/`、`engine/` 之外；不改它们的锁、解释器 pin 或业务源码。独立原生声画样本已过；默认 CLI 的 compositor 元数据读取与本机 Chrome 启动探针已过。直接 CLI、npx、真实 worker→uv→Python→npx 三入口声画均通过；新的 ARM64 完整 SDK 未压缩包从 app.asar 运行 CLI，在不传开发路径覆盖时完成默认资源发现及 native compositor/Chrome 能力探针。**不得称完整应用或原版真实生产 job 已通过**。

本次父代理静态／单元回归：TS 597 项（584 通过、13 跳过、0 失败），原生 MJS 门禁 323 项全过。虚拟机平台模拟、fake PE、命令边界 mock 不等于实机验收。构建工具测试 22 项（21 通过、1 显式 live 跳过），另真实执行 staging 的六个版本及两个必需编码器列表检查。

## 资源和工具不是一件事

- 原生 compositor 使用同次构建的 FFmpeg 7.1.1 共享 SDK；其接口不能冒用 8.x ABI。
- 命令行 FFmpeg/ffprobe 继续复用用户已安装的 n8.0 ARM64 static 工具，生成的 bootstrap 带准确 SHA、PE、依赖闭包与工具组清单。没有替换用户文件。
- 原有 Conda CLI 缺 `libx264`，不能因 `-version` 成功就宣称渲染可用；准备脚本现要求 `libx264` 视频与 `aac` 音频编码器名称列。
- Remotion 4.0.505 将 `aac` 写死为 `libfdk_aac`，受控 preload 在精确版本和源码 SHA 校验后映射为内置 `aac`。已经验证 AAC-LC；**非 bit-exact**。
- Chrome 不随包分发。默认复用本机原生 ARM64 Chrome；缺失、改变或非 ARM64 明确报错，不下载 Win64 或静默仿真。

## 生产文件

- `port/src/shared/remotion-profile.mjs`：严格 8 字段 schema、8 个原生 PE、7 项 npm 源码引用、全部 SHA 与非链接目录树。
- `port/src/shared/remotion-preload-source.mjs`：随各 bundle 发布的固定原文字符串，不用 `function.toString()`，防止构建器重命名令 GUI/CLI 的字节不同；不从资源包接收任意脚本。
- `port/src/main/engine/remotion-runtime.ts`：资源安装、原生浏览器、受控环境、元数据／浏览器能力探针。
- `port/tools/promote-remotion-runtime.py`：将 native build、SDK 审计与实际声画输入成员逐一绑定，再原子晋升到 `port/vendor/remotion-runtime/win32-arm64`。只保存已通过字节，不编译、不执行输入 exe/DLL。
- `port/tools/prepare-windows-bootstrap.py`：优先发现 PATH 上现成 FFmpeg；`--ffmpeg-bin` 与旧 `--sdk-bin` 是同一参数。全部候选仍须 AA64 与隔离能力检查，不能把可运行 x64 当原生。

## 安装与运行约束

安装目录为引擎内 `.port-remotion/<绑定摘要>/`，包含独立 `bin/`、原清单、port 自有 preload/probe 和精确文件列表。未知目录、链接、缺文件或摘要变化拒绝覆盖。资源 source、复制后的 snapshot 和探针结束后都校验；成功前不翻转 `current.json`。

跨进程 `.install-lock` 覆盖 probe、发布和失败清理，防止失败实例删除另一成功实例复用的快照。锁不自动按 PID 猜测清除；残留应核实后走并排 repair。无闭包清单的静态工具先复制到 staging，在该副本运行版本检查，并再次核 SHA，不能在检查后从可变源重新复制。

preload 只在选定引擎的 Remotion CLI 生效，npm/npx 父进程及其他 Node 不加载 Remotion；受控能力探针可显式调用。真实 npm 文件必须匹配 4.0.505 和锁定 SHA。显式 CLI/config 与已验浏览器、二进制目录或 Chrome mode 冲突时失败，不悄悄覆盖自定义设置。

`core.runtimeEnv()` 向 doctor、会话及 editor worker 同源传递 `NODE_OPTIONS` 和绑定路径，保留用户原 Node options。Python 安装／身份探针使用独立 Python 环境，避免要求渲染器先安装。新增浏览器／构建探针采用系统环境白名单和空 baseEnv，不新增 API 或网关密钥授权；原生产命令授权及 job 审查保持不变。

## 默认位置与配置

开发版：`port/vendor/remotion-runtime/win32-arm64`。打包版：asar 外 `resources/remotion-runtime/win32-arm64`。

可选显式绝对路径：`VIDEOCLAW_PORT_REMOTION_RUNTIME_DIR`、`VIDEOCLAW_PORT_BROWSER_EXECUTABLE`。没有覆盖时无需设置；参考根 `.env.example` 的注释示例，不编辑真实 `.env`。

Win ARM64 打包在 SDK 安装和 builder 副作用前完整验资源，`--no-native-runtime` 只影响 Python 开发包，不能跳过 Remotion 门禁。x64 包不要求、不携带 ARM compositor，保留原路线。

## 验证和剩余工作

```text
cd port
pnpm run typecheck
pnpm test
```

`pnpm test` 已接入独立 MJS 门禁，不再遗漏 profile/preload/producer 测试。

[三入口实际证据](../tests/tour/remotion-product-entry-arm64-audit.json)：不显式传 native 参数，三个输出均 H.264 High/AAC-LC、12 个变化帧，音频 RMS 非零。worker 使用本地合成桥接样本，验证的是进程链与环境继承，不是原版生产 job 授权。

[实际打包默认发现证据](../tests/tour/remotion-packaged-defaults-arm64-audit.json)：运行 `release-arm64-renderer-smoke/win-arm64-unpacked/videoclaw-port.exe` 内的 app.asar CLI；没有 bootstrap、renderer 或 browser 开发路径覆盖，完整校验14个原生资源文件并完成 compositor/Chrome 探针。

持久化回放：`tests/tour/verify-remotion-product-entry.ts`（先用 esbuild 打成 CJS）与 `tests/tour/verify-remotion-packaged-defaults.mjs`。它们使用已安装的本地隔离引擎；不联网、不调用付费模型、不填假 key 骗 doctor。[顺序修正包的新隔离安装](../tests/tour/packaged-full-install-arm64-audit.json)：`release-arm64-guards-final-smoke` 的 app.asar CLI 在空 userData 上完成引擎、原生 Python 环境、Remotion、Hyperframes、工作区和引擎契约。工作区 `notPorted` 为空；原 `check_remotion(True)` 通过的是版本一致性，不是再渲染一段视频。标准 doctor 只剩 gateway 缺少真实 `VIDEOCLAW_API_KEY`，没有填假 key 或打开 `accept-gateway-red`。

上述验证不替代原版生产 job 授权、网关账户、所有编码格式、新机器安装或整个应用完整验收。

旧引擎的工具快照不因新 bootstrap 就地改写；其他 Python 工具若仍使用旧 CLI，应通过并排 repair 更新，不能拿新 renderer 的单条链路外推所有原工具。

来源、许可证、再分发和安全检查仍为 `unreviewed`；SHA/架构/运行成功不等于发布者签名或安全批准。底层证据见 [原生配方](../tests/tour/native-renderer-build/README.md) 与 [ARM64 状态](win-arm64.md)。
