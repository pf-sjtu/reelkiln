# Reelkiln 开发约定

## 本机工具复用

- 原版字节级材料位于 app/、engine/；跨平台行为修改尽量限于 port/。
- 开发版 Electron 主进程和 port-cli 在其他业务模块加载前读取仓库根目录 .env；不覆盖已有进程变量；打包版不隐式读取邻接 .env。
- 不直接编辑真实 .env。维护 .env.example，必要时生成无密钥示例供用户复制。
- VIDEOCLAW_PORT_FFMPEG/FFPROBE/UV/NODE、VIDEOCLAW_CODEX_BIN、VIDEOCLAW_CLAUDE_CODE_EXECUTABLE、VIDEOCLAW_CLAUDE_AGENT_SDK 是优先配置；空或不存在时走原有回退路径。
- 本机工具必须是绝对路径。在引擎 bin/ 内按工具名建立硬链接（不同磁盘或不支持硬链接时提示并复制），不要整体前置外部目录导致互相遮蔽。保留现有副本，外部源删除后硬链接仍可运行；bootstrap 工具目录仍参与回退。
- Codex 默认不要求版本号精确相等，但仍校验 userAgent 可识别性和 CODEX_HOME 隔离。VIDEOCLAW_STRICT_TOOL_VERSIONS=1 可恢复严格模式；不能据此声称不同版本已经协议兼容。
- SDK 打包默认放宽版本号，但保留包身份与目标平台二进制检查。打包脚本的严格模式开关从进程环境读取。
- 不能仅凭 aarch64、abi3 或导入名 cv2 判断 wheel 可替代性；还需核对 win_arm64、Python ABI、NumPy ABI、distribution 名称与锁文件。
- 双架构目标已确定：Windows ARM64 系统默认原生 ARM64、Windows x64 默认 x64，按真实宿主架构而非 Node 进程架构路由，并保留显式 x64 选择；禁止把静默降级到 x64 当作原生验收。ARM 专用依赖使用 port 侧独立 profile，保留原版 engine/uv.lock、.python-version 与 only-managed 策略。核心115依赖真实安装、打包GUI和隔离原生声画小样本已通过；默认产品原生渲染资源/预载已接线，三入口声画、包后默认发现、工作区守卫和原 doctor 版本深检已通过；标准 doctor 仍缺真实账户，完整流程仍未闭合；细节见docs/45-native-remotion-runtime.md；兼容状态以 [docs/win-arm64.md](docs/win-arm64.md) 及 tests/tour/python*-arm64-audit.json 为准，区分源码/第三方构建、局部探针与完整功能，SHA256 不等于安全或再分发许可审计。

## 验证

- 从 port/ 目录运行测试；部分原版对照测试依赖该 cwd。
- 使用 pnpm；源码直接导入的模块须声明直接依赖，不能依赖 npm 扁平化间接导入。
- 快速验证：pnpm run typecheck，node tools/build.mjs --tests，然后 node --test --test-timeout=30000 dist-test/local-env.test.cjs dist-test/local-tools.test.cjs dist-test/platform.test.cjs dist-test/bootstrap.test.cjs dist-test/codex-client.test.cjs dist-test/codex-route.test.cjs dist-test/llm-agent-sdk.test.cjs dist-test/packaging.test.cjs。
- 完整构建：pnpm run build；完整测试：pnpm test。测试/构建命令须设超时。
- *.generated.ts 由生成器管理；修改生成行为应改 tools/gen-verbatim.mjs 并重新生成，不手改生成结果。
- 详细配置见 docs/44-local-tools-and-arm64.md；更新 Python ARM64 结论时同步 docs/win-arm64.md、README 导航及证据引用。文档一致性检查：python tests/tour/check-win-arm64-docs.py；它不会重新运行包或引擎探针。
