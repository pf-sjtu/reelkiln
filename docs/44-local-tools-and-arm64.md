# 本机工具复用与 Windows ARM64 依赖调查

## 1. 续接范围

续接 Claude 会话 e19d128b-a00f-49bf-adce-93adaf021357：
复用本机工具、失效路径回退、放宽版本精确相等；最后的研究问题是第三方 Windows ARM64 Python wheels。

本次不修改原版源码，不切换 Python 架构，不改 engine/uv.lock 或 .python-version。
本机调查与隔离实测日期：2026-10-24（UTC+08:00）。已完成部分官方与第三方二进制探针，
不等于全量安装或创作链路通过；Python 兼容状态以 [Windows ARM64 专页](win-arm64.md) 为准。

## 2. 配置与优先级

开发版 Electron 主进程及 port-cli 自动读取仓库根目录 .env，路径与启动 cwd 无关；
主进程加载业务模块之前执行。已存在的进程环境变量优先，包括显式设置的空值。
采用 Node 内置 parseEnv（Node 20.12+），支持引号、中文、空格和 CRLF，不展开 ${VAR}。
打包版不会隐式读取邻接 .env；通过正常进程环境配置。

按约束不直接创建或修改真实 .env。仓库提供 .env.example；
本次本机已核实路径的无密钥模板位于忽略目录 tmp/local-tools.env.example。
用户可在仓库根目录执行以下 PowerShell 命令（不会覆盖已有配置）：

```powershell
if (-not (Test-Path .env)) { Copy-Item tmp/local-tools.env.example .env }
```

| 配置 | 类型与回退 |
|---|---|
| VIDEOCLAW_PORT_FFMPEG / FFPROBE / UV | 真实工具路径 → 原有 bootstrap → PATH |
| VIDEOCLAW_PORT_NODE | 真实 node 路径；在引擎 bin/ 中绑定 node.exe/node，优先于 bundled node，失效则保留原安装 |
| VIDEOCLAW_CODEX_BIN | 真实 Codex 二进制 → bundled/vendor → PATH；显式函数参数依旧严格使用 |
| VIDEOCLAW_CLAUDE_CODE_EXECUTABLE | 真实 Claude CLI → SDK 邻接平台二进制 → SDK 默认解析 |
| VIDEOCLAW_CLAUDE_AGENT_SDK | 包目录、node_modules 或安装根；失效时按原有 app/resources/vendor/home 顺序查找 |
| VIDEOCLAW_STRICT_TOOL_VERSIONS | 默认 0；1 恢复 Codex 与 SDK 打包的版本精确相等检查 |

路径使用绝对路径，推荐正斜杠。Windows 的 Codex/Claude 必须指向 .exe，不是 .cmd/.ps1。
pnpm store 路径会因更新或 prune 而变化；失效后回退不等于自动重新安装。
SDK 显式参数、损坏的 SDK 包或错误的包身份仍报错，不会把任意模块当作 SDK。
本机已核实 Claude CLI，不代表存在可复用的 Claude Agent SDK（Cherry Studio 目录仅发现平台二进制包）。

本机工具只接受绝对路径。ffmpeg/ffprobe/uv/node 在引擎 bin/ 内按工具名建立硬链接，
同盘不重复占用二进制空间；跨盘或文件系统不支持硬链接时提示并回退复制。
不把整个外部目录加入 PATH，避免某个工具目录夹带的其他程序遮蔽另一个显式配置。
外部源删除或配置清空后，已安装的硬链接仍是项目可用的本地安装；bootstrap 工具目录
也参与 PATH 回退。已有引擎使用新配置时会刷新绑定，且不修改外部源文件权限。
node 原始安装目录仅用于 Windows npm/npx 查找相邻入口。
目录不会当作可执行文件接受。Windows 已运行的工具暂时无法替换时保留原工具并警告，
退出占用进程后可重试。非可执行文件、ABI 不兼容等其他运行错误仍会如实报错。
本机真实执行已确认 ffmpeg、ffprobe、uv 可使用硬链接；Program Files 中的 Node 受 ACL 限制，
按设计回退复制。本次不改系统目录权限。

不同 Codex 版本只放宽版本号；无法识别的 userAgent 与 CODEX_HOME 不匹配仍拒绝。
版本不同时发出 warning；必须以真实握手/工具执行测试证明兼容，不能凭版本号假定。
SDK 保留包身份、版本字段存在性、目标平台原生 CLI 检查。打包脚本并不加载开发 .env，
如需严格打包，在 shell 中显式设置 VIDEOCLAW_STRICT_TOOL_VERSIONS=1。

## 3. Windows ARM64 兼容状态入口

Python 依赖、第三方构建、失败原因和验收边界已集中维护于
[Windows ARM64 兼容状态与 Python 依赖缺口](win-arm64.md)，不再在本页维护另一份版本表。

2026-10-24 当前状态：默认真实ARM宿主原生，保留显式x64；不改原版锁文件、Python pin 或 only-managed。

- 独立ARM profile解析116条目（含虚拟项目），CPython3.14.6全新 `--frozen --no-build` 实装115包。
- 原生OpenCV full contrib独立wheel的视频/DNN、Chroma稳定1.5.9跨进程持久化、gRPC1.83 RPC/TLS、cryptography49签名通过。
- psycopg2-binary2.9.12 build2同版libpq18.4实际TLS/SCRAM/SQL通过；默认GSS值由库报告为disable，TLS仍verify-full，企业GSS未验。旧psycopg3“未连接”只是历史探针。
- 真实BootstrapCore安装、Node/npm与共享DLL快照、ARM打包GUI/IPC/SDK/SQLite通过；doctor仅缺真实账户key。
- 独立native compositor/SDK7+本机CLI8/Chrome已真实输出H264/AAC-LC声画样本；[证据与精确配方](../tests/tour/native-renderer-build/README.md)保留。默认Windows ARM入口、bootstrap/worker/打包/修复已增加受控接线，三入口声画、新包默认发现、工作区守卫和原 doctor 版本深检已通过；标准 doctor 仍缺真实账户；细节见[默认原生渲染接线](45-native-remotion-runtime.md)。AAC用内置编码器替代，非bit-exact，小样本不等于全流程。
- 安全、许可与再分发仍未审批；x64专项实机回归按用户要求跳过。完整创作会话仍未验。

## 4. 核查证据与来源

- [当前完整核心安装与GUI证据](../tests/tour/windows-arm64-install-app-audit.json)：`full_application_ok=false`，明确尚未出片；原锁历史调查与当前profile不得混为一谈。
- [官方依赖及解析记录](../tests/tour/python-arm64-audit.json)：标记过滤、锁定版本、uv 参数 / 错误、原生基础栈探针。
- [第三方构建及实测记录](../tests/tour/python-thirdparty-arm64-audit.json)：发布摘要、PE 架构、ABI、通过 / 失败 / 未验证的分界。
- [OpenCV 用户线索补查](../tests/tour/python-opencv-arm64-audit.json)：AutoSplit 实际产物与分项探针；旧 aarch64 包实测是 CPython 3.4 的 ELF，而非 Windows PE。
- 第三方资产地址和一手来源统一见 [兼容状态专页](win-arm64.md#一手来源)。SHA256 校验只证明发布内容匹配，不等于安全审计。
- 上游跟踪线索：[OpenCV issue #806](https://github.com/opencv/opencv-python/issues/806)、[PR #1143](https://github.com/opencv/opencv-python/pull/1143)。旧成功评论或过期 artifact 不等于可下载发行物。

## 5. 验证命令

从 port/ 运行：

```powershell
pnpm run typecheck
node tools/build.mjs --tests
node --test --test-timeout=30000 dist-test/local-env.test.cjs dist-test/local-tools.test.cjs dist-test/platform.test.cjs dist-test/bootstrap.test.cjs dist-test/codex-client.test.cjs dist-test/codex-route.test.cjs dist-test/llm-agent-sdk.test.cjs dist-test/packaging.test.cjs
pnpm run build
pnpm test
```

pnpm --ignore-scripts 可安装测试依赖而不下载 Electron。
原项目依赖 npm 扁平化间接暴露 semver，本次补为直接 devDependency，保持已有锁版本 7.8.5。
上述回归本身不能代替实机验收；独立ARM安装/GUI证据另见§4，真实AI创作端到端仍未验。

## 6. 本次验收记录

- 最新全量测试：522项，509通过、13按平台/可选条件跳过、0失败；另35项打包资源门禁通过。跳过数量会随本机链接/可选能力变化，原386项记录是较早阶段。
- pnpm run build：生成、TypeScript 检查及全部 bundle 通过。
- tests/tour/local-env-cli.mjs：在临时目录执行真实已构建 CLI，确认根目录配置加载不受 cwd 影响、已有进程变量优先。
- tests/tour/local-tools.mjs tmp/local-tools.env.example（Node 24+）：真实 ffmpeg n8.0、
  ffprobe n8.0、uv 0.13.3、Node v24.11.1 均可从临时引擎绑定执行；
  前三者为硬链接，Node 因 Program Files ACL 限制回退复制。沙箱已清理。
- 本机 Codex 0.163.0：通过独立临时 CODEX_HOME 的 initialize/account-read 握手。
  无账户登录、无付费模型调用；仅证明握手，不代表工具协议全量兼容。
  Codex 提示临时目录下不创建 helper aliases，本次握手不受影响。
- 完整 `pnpm run build`、TypeScript、`git diff --check` 通过，LSP无编译错误；保留原文件已有提示。新增35项门禁包括源码/工具目标冲突和端口预发行版本兼容。
- 独立审查先发现外部 PATH 遮蔽/失效/相对路径问题，改用按名称的硬链接绑定；
  又补目录过滤、Windows 占用替换降级，并经审查确认问题闭合。
- 全量测试暴露两项既有 Windows 夹具问题：run-bash 夹具漏传大小写兼容的 PATH；
  M16 closeAll 后同步删除阻塞 watcher 关闭。已分别修正环境传递与异步清理，并重跑通过。

真实 .env 未创建或修改；本机配置示例仍需用户自行复制后启用。
