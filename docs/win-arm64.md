# Windows ARM64 兼容状态与 Python 依赖缺口

> 核查快照：**2026-10-24（UTC+08:00）**，Windows ARM64 实机。本文维护 Python 依赖与第三方二进制的兼容状态；不是桌面、引擎或真实创作流程的完整验收报告。
> 本机工具复用、配置和端口侧测试见 [44 · 本机工具复用](44-local-tools-and-arm64.md)；Windows x64 操作流程见 [08 · 本地执行计划](08-local-windows-plan.md)。后者不能当作原生 ARM64 验收证明。

## 1. 结论与不变边界

**已在 CPython 3.14.6 原生 ARM64 中凑齐并冻结安装 115 个运行依赖，核心功能、打包 GUI 及受控本地声画已通过；原版生产 job 与完整应用仍未通过。**

- 默认按真实 Windows 宿主选择 ARM64 / x64，保留显式 x64 选择，不以 Node 进程架构误判，不静默退回 x64。用户允许跳过 x64 专项实机回归；保留配置单元测试不等于 x64 验收。
- ARM 独立 profile 在 `port/vendor/python-runtime/win32-arm64`，解析 116 条目（含虚拟项目）、全新 venv 实装 **115** 包，`--frozen --no-build` 和依赖一致性检查通过。原锁没有被换成这份 overlay。
- OpenCV full contrib `4.14.0+reelkiln.conda.1` 独立 wheel 的图像、CSRT/KCF、ONNX DNN、H.264/MP4 和 MKV/FFV1 原生 FFmpeg 读取及视频写入已通过；不是 AutoSplit 旧 headless 二进制的外推，也不是原锁 4.13.0.92 的原样安装。
- Chroma 稳定 `1.5.9` 源码 wheel 已通过建库、向量查询/过滤、更新/删除和独立进程重开持久化；gRPC `1.83.0` 真 RPC/流式/deadline/TLS、cryptography `49.0.0` 签名通过。
- psycopg2-binary `2.9.12` build2 与同版 libpq18.4 通过 TLS `verify-full` / SCRAM、SQL、事务、COPY、大对象、连接池及未指定 GSS 参数的默认连接。该构建报告原生默认 `gssencmode=disable`，不是应用关闭 TLS；企业 GSS/SSPI 未验。
- 真实 `port-cli` 在新 userData 中安装引擎、`.port-node` 与完整 Python 环境通过。顺序修正后的 `release-arm64-guards-final-smoke` 新隔离安装已通过引擎、115 环境、Remotion、Hyperframes、空 `notPorted` 工作区守卫和引擎契约；标准 doctor 仍只有 gateway 缺真实账户 key。原 `check_remotion(True)` 在该包安装出的 venv 上只完成版本检查，不是视频。证据见 [packaged-full-install-arm64-audit.json](../tests/tour/packaged-full-install-arm64-audit.json)。打包 ARM64 Electron GUI、184 项 preload、设置切换、内置 SDK/SQLite 冒烟及入口 PE/资源 hash 已通过。
- **Remotion 4.0.505 独立原生声画小样本已通过**：自建FFmpeg7.1.1 SDK、固定Rust compositor、本机LLVM21真实ARM绑定与MSVC日志ABI适配，复用本机n8.0 static FFmpeg/ffprobe及AA64 Chrome。1秒H.264/AAC-LC、12个变化帧与非静音音频均已解码校验。默认libfdk_aac缺失时仅在隔离试验显式映射内置aac，非bit-exact；没有改用户工具或node_modules源码。**产品默认bootstrap/worker/打包/修复已实现受控接线，三入口声画与包后无开发覆盖发现已通过**（[接线说明](45-native-remotion-runtime.md)），stock Windows ARM分支仍拒绝，不把这个小样本称作全应用验收。
- SHA256/静态 PE/本机运行都不等于安全审计或再分发许可审批。完整创作会话、付费服务、全部编解码/GPU/字体、NSIS/portable 与真实更新回滚仍未验。

原配置仍为 `engine/.python-version` 的 **3.14.6**，`engine/pyproject.toml` 声明 Python `>=3.11`。本轮不修改 `engine/uv.lock`，不修改 `.python-version`，不修改 `engine/pyproject.toml`，不改变 `UV_PYTHON_PREFERENCE=only-managed` 策略。

## 2. 原锁的历史官方分发快照

本节以及 §3–§5 保留初轮失败/候选材料；不代表上面独立 ARM profile 的当前失败状态。

按 Windows / ARM64 / CPython 环境标记过滤后，Python 3.14 目标有 **116 个有效锁定包，9 个缺少匹配的官方 wheel**。Python 3.12 / 3.13 目标也有这 9 项缺口；只降 Python 次版本并不能消除它们。

| 包 | 锁定版本 | 本轮查证的补齐情况 |
|---|---|---|
| `brotli` | `1.2.0` | 官方 `1.2.1` 有 ARM64 wheel，隔离压缩 / 解压探针通过；未更新项目锁 |
| `httptools` | `0.8.0` | 官方 `0.9.0` 有 ARM64 wheel，隔离 HTTP 解析探针通过；未更新项目锁 |
| `pillow-heif` | `1.4.0` | 官方 `1.8.1` 有 ARM64 wheel，隔离 HEIF 编码 / 解码通过；未更新项目锁 |
| `cryptography` | `49.0.0` | 找到同版本第三方 ARM64 构建，在 Python 3.14.6 签名 / 验签通过；见 §3 |
| `grpcio` | `1.81.1` | 找到同版本第三方 **cp313 专用 ABI** 构建，不可直接装入当前 Python 3.14.6 |
| `opencv-python` | `4.13.0.92` | `4.12.0.88` 在本机失败；另有 AutoSplit `4.11.0.86` contrib headless 二进制正例，不等于同名同锁版本安装通过 |
| `opencv-contrib-python` | `4.13.0.92` | 已验证 AutoSplit `4.11.0.86` 的 contrib 跟踪二进制；不是这个 distribution / 锁版本的直接替代 |
| `chromadb` | `1.5.9` | 本轮未找到可下载且已验证的目标构建 |
| `psycopg2-binary` | `2.9.12` | 本机源码构建缺少 `pg_config`；其他 driver / distribution 不是原样替换 |

验证使用官方 PyPI 和 `uv pip compile --no-build`：原锁全量 ARM64 解析失败；x64 / Python 3.14 目标的 **117 包完整依赖解析通过**。117 / 116 是平台标记后的数量差异，不是丢掉一个依赖换取通过。x64 的结果只是依赖解析，不是完整安装、运行或端到端出片成功。

官方基础栈已在隔离的原生 Python 3.14.6 中执行 SciPy 特征值计算、HEIF 编解码、Rust 分词、Pydantic 验证、Brotli 压缩及 HTTP 解析，并导入 ONNX Runtime、PortAudio 绑定。该轮检查的 **141 个 `.pyd` 均为 PE ARM64（`0xaa64`）**；不代表所有 DLL、所有包或完整引擎已经验收。

## 3. 第三方构建：已通过的探针

| 包 / 构建 | wheel ABI 或运行条件 | 本机实测 Python | 已通过范围 |
|---|---|---|---|
| `grpcio 1.81.1` | `cp313-cp313-win_arm64` | `3.13.11` | 本地服务端与客户端真实回显 RPC；原生扩展为 ARM64 |
| `grpcio 1.80.0` | `cp312-cp312-win_arm64` | `3.12.12` | 本地服务端与客户端真实回显 RPC；原生扩展为 ARM64 |
| `cryptography 49.0.0` | `cp313-abi3-win_arm64` | `3.14.6` | Ed25519 签名与验签；与原锁版本相同，无需退回 46.0.3 |
| `psycopg 3.3.4` + libpq | Python adapter + 第三方 ARM64 DLL | `3.13.11` | libpq 及依赖 DLL 确认为 ARM64，成功装入并调用版本接口（`180004`）；**未连接数据库** |
| OpenCV contrib headless `4.11.0.86` | 从 AutoSplit 应用提取的 ARM64 `cv2.pyd`；**未取得独立 wheel** | `3.14.6` + NumPy `2.5.0` | 图像 / 光流、CSRT/KCF 跟踪、单个 H.264/MP4 样本经 MSMF 读取；限制见 §4.2 |

来源：

- `bceverly/sysmanage` 的 [`windows-arm64-deps` 发布](https://github.com/bceverly/sysmanage/releases/tag/windows-arm64-deps)：`wheels-arm64.zip` 内含 grpcio 1.81.1 与 cryptography 49.0.0；`libpq-arm64.zip` 提供原生 DLL。
- `LucRoot/Windows_ARM64_grpcio` 的 [`v1.80.0` 发布](https://github.com/LucRoot/Windows_ARM64_grpcio/releases/tag/v1.80.0)：grpcio 1.80.0 / cp312。维护者声明它是**不持续维护的一次性构建**。

这些资产已下载并校验 GitHub 发布 SHA256；具体 URL、大小、摘要和结果在 [第三方核查记录](../tests/tour/python-thirdparty-arm64-audit.json)。**SHA256 只证明下载内容匹配发布摘要，不等于安全审计或发布者可信性证明。** 尚未完成发布者 / 构建来源审查和许可证适配，也未将第三方来源接入原项目的冻结安装流程。

`cp312-cp312` / `cp313-cp313` 是不同的版本专用 ABI，不可通过重命名 wheel 混用。此次 `cp313-abi3` 的 cryptography 在 Python 3.14.6 已实测通过，不表示所有标有 `abi3` 的包都适用任意 Python / NumPy 组合。

早先另测的官方 cryptography 46.0.3 仅作为历史兼容证据；没有进行安全审计，不建议据此直接降级生产安全库。现在已有同锁版本 49.0.0 的第三方探针结果。

## 4. OpenCV：失败构建与已证实的原生路线

### 4.1 ostris 4.12 构建在本机失败

候选来自 `ostris/ai-toolkit-spark-wheels` 的 [`cu134-20260727` 发布](https://github.com/ostris/ai-toolkit-spark-wheels/releases/tag/cu134-20260727)：

```text
opencv_python-4.12.0.88-cp312-cp312-win_arm64.whl
SHA256 e2db99961c8e78711014c639d5512bb75c16cd5915eb5603f0780b7f858e8937
```

下载及摘要校验成功，但不能列为本机可用构建：

1. 正常解析要求 `NumPy >=2,<2.3`；该区间在核查时没有可用的官方 Windows ARM64 wheel，`--no-build` 因而失败。
2. 为区分依赖声明与二进制问题，仅在沙箱使用 `--no-deps` 配 NumPy 2.5.0。随后 `import cv2` 因 CPU 特性检查中止：NEON 通过，但 `NEON_DOTPROD` / `NEON_FP16` 报不可用。**没有进入图像运算或视频解码测试**，没有绕过 CPU 检查继续执行。
3. 静态 PE 检查发现主 `cv2.pyd` 为 ARM64，但 `opencv_videoio_ffmpeg4120_64.dll` 为 **x64（`0x8664`）**。它是额外的视频后端兼容风险，不能将该 DLL 当作已经证实的本次导入失败原因。
4. 公开构建脚本声明关闭 DNN，不能据脚本假定发布资产已经修复上述问题。即使后续修复导入，也要单独验收视频后端及所需模块。

以上只说明**该资产在这台机器上没有通过**，不代表所有 Windows ARM64 OpenCV 构建都不可用。它也不是原锁的 4.13.0.92，更没有补齐 contrib。

### 4.2 用户线索补查：AutoSplit 4.11 contrib 原生二进制通过部分功能

此前只追了旧的 MugundanMCW artifact，没有继续追 issue #806 中的 AutoSplit，导致遗漏。维护者在 [issue #806 的 2025-11-30 评论](https://github.com/opencv/opencv-python/issues/806) 中给出了 headless contrib 构建路线；本次已核对当前 CI、实际下载产物并在本机验证，不再只把它当评论中的构想。

- 固定来源提交 `6d839ee0f8cd4ef3988a07e1dd2887e77db40e59`。`scripts/install.ps1` 设置 `CMAKE_ARGS=-DBUILD_opencv_dnn=OFF -DENABLE_NEON=OFF`，Windows ARM64 分支固定 `opencv-contrib-python-headless==4.11.*`，而非直接使用 5.x。
- 该项目还在 `tool.uv.override-dependencies` 中显式设置 `numpy >=2.5.2`，处理其 NumPy 元数据约束；不能把这个项目专用 override 当成本项目已应用或原锁默认解析已通过。本机使用 NumPy 2.5.0 的提取二进制探针也不是它的完整安装复现。
- [CI run 40047886269](https://github.com/Toufool/AutoSplit/actions/runs/40047886269) 的 Windows ARM64 / Python 3.14 job 成功，日志记录安装 `opencv-contrib-python-headless==4.11.0.86`、NumPy 2.5.2。其 2 项测试通过不代表全部 OpenCV 功能验收。
- 下载 artifact `12541804688` 并核对发布 SHA256，从 PyInstaller 包**静态提取** `cv2`，未启动 AutoSplit 应用。主 `cv2.pyd` 是 PE ARM64（`0xaa64`）；这不是独立 wheel 安装，也没有从文件名推断或伪造 wheel ABI。
- 在原生 Python **3.14.6 + NumPy 2.5.0** 下，未绕过 CPU 基线检查：颜色转换、Canny、ORB、PNG 无损编解码、稠密光流均通过；contrib 的 **CSRT / KCF 创建、初始化和更新通过**。
- 一个 1 秒 H.264/MP4 样本经默认 **MSMF** 后端成功读取；强制 **FFmpeg** 后端时 MP4 和 MKV 均打不开。另一个 MKV/FFV1 样本默认打开后，读取在 **12 秒限时内未完成**；不能外推所有 MKV 均不可用，也不能从单个 MP4 推断完整视频兼容。
- 此构建 **DNN 被关闭**，headless 不提供完整 GUI；包内 `opencv_videoio_ffmpeg4110_64.dll` 仍为 x64。视频后端失败和 DLL 架构分别有证据，不把所有失败武断归为同一个原因。

最初整体探针在视频阶段 90 秒超时，未记作完整通过；随后按独立子进程拆开图像与视频测试，正例和负例分别保留在 [OpenCV 补查记录](../tests/tour/python-opencv-arm64-audit.json)。

**应修正的判断：OpenCV/contrib 的原生运算路线已证实可用；剩余是可安装分发、原锁身份 / 版本接入和具体功能覆盖，而不是“没有第三方原生构建”。** 该 artifact 可能过期、下载可能需要 GitHub 登录；还需取得或重建可审计的独立 wheel，不能把提取的文件覆盖进生产环境就宣称依赖问题已解决。

## 5. 尚未验证或不能直接替代的候选

| 来源 / 候选 | 已知情况 | 不可计作已闭合的原因 |
|---|---|---|
| `Rurityan/windows-arm64-native-deps` | 仓库列出 headless 4.14.0.94 / `cp311-cp311-win_arm64` | 未下载或执行；不是 cp312 / cp313 / cp314；distribution 也不同 |
| `cgohlke/win_arm64-wheels` v2025.3.31 | 发布正文列 psycopg2 2.9.10、headless 4.10.0.84；CPython 3.13 汇总 ZIP 约 545 MB | 未下载整个 ZIP，不知道具体 wheel ABI / DLL；`psycopg2` 不等于 `psycopg2-binary` |
| cgohlke v2025.7.7 | 核查时最新发布，约 370 MB 的 cp313 汇总 ZIP | 范围请求失败，未核对 ZIP 内容；不能凭 asset 文件名筛选为空断言某包不存在 |
| Qualcomm qai-appbuilder 指南 | 引用 headless 4.10.0.82 / `cp39-abi3-win_arm64`，配 Python 3.12 / NumPy 1.26.4 | 未实测；不能直接配当前 NumPy 2.5，且不满足原 opencv-python / contrib 分发身份 |
| RockLakeGrass 工具链仓库 | 提供 opencv-python 4.6.0.66 / `cp38-abi3-win_arm64` | 低于项目 `opencv-python>=4.9.0` |
| `opencv-python-aarch64` 3.3.0.1 | 2017-09-20 上传的 `cp34-cp34m-any`；已下载并核对 PyPI SHA256 | 实际二进制为 `cv2/cv2.cpython-34m.so`，**ELF / AArch64（machine 183），不是 Windows PE**；并非 Python 3.14 的 Windows 候选 |

另外两个容易误判的来源：

- `LucRoot/ChromaDB-on-ARM64` 实际发布的是 **grpcio**，不是 Chroma Rust 绑定；不能据仓库名说 Chroma 已解决。
- 实际读取的 conda-forge `win-arm64` repodata 包含 cryptography 50.0.2，但未包含本轮目标 OpenCV / grpcio / Chroma / psycopg2 / libpq。conda 包也不是 uv wheel 的原样替代。

## 6. 当前组合、验收范围与剩余缺口

| 缺口 | 当前状态 / 影响 | 关闭条件 |
|---|---|---|
| **OpenCV/contrib** | 独立 full contrib wheel，cp314/NumPy2.5；图像、跟踪、DNN、指定视频样本通过 | 所有格式/GPU/GUI及真实业务素材仍不能外推 |
| **Chroma1.5.9** | 稳定源码构建及跨进程持久化通过；所有写入显式提供向量以避免默认模型下载 | 真实业务语义索引/远程 embedding 未验 |
| **psycopg2-binary2.9.12 build2** | 原 driver，86项 libpq 导入名/序号核对，TLS/SCRAM/SQL通过 | 企业 GSS/SSPI 与生产库未验 |
| **Python / 来源 overlay** | 单一 CPython3.14.6，115包全新安装；5个本地 wheel 与安装成员逐项绑定，其他原约束保留 | 原版锁仍独立保存，不声称原锁官方 wheel 全部齐全 |
| **桌面/安装** | ARM 原生入口、完整核心环境安装、GUI/IPC/SDK/SQLite通过 | gateway未登录；未完成用户真实创作/完整更新回滚 |
| **视频渲染** | 隔离API已用native compositor/SDK7+本机CLI8+Chrome输出H264/AAC-LC，非静音及变化帧通过；默认节点包未被改写 | 默认入口声画、实包默认发现、工作区守卫和原 doctor 版本深检已过；原生产 job 与完整应用仍另验；明确AAC替代并非bit-exact |

旧 psycopg3 装入探针与当前 psycopg2 的真实 TLS/SQL 验收是不同证据；不能相互替代。当前自建/封装不是官方 PyPI 原锁发行物。

## 7. 下一步顺序与验收纪律

1. 保留已过的核心 profile、来源/补丁/工具链和逐成员绑定，原版三份配置继续不变。
2. 三入口声画、打包默认发现、工作区守卫和原 doctor 版本深检已通过；离线安装现仅缺真实账户，继续原版生产 job 与完整应用验收；worker进程链小样本不替代原生产job授权和完整应用验收。
3. 在真实安装副本上验证素材、索引、渲染、重启修复与更新回滚，不绕过授权或填假key制造ready。
4. 当前已确定默认原生 ARM64 路线，显式 x64 保留；未经用户授权不把渲染底层降为 x64 仿真。发布前另做安全/许可证审核。

## 8. 证据、验证与维护

- [原生SDK逐项/COFF证据](../tests/tour/remotion-native-sdk-arm64-audit.json)、[原生声画样本](../tests/tour/remotion-native-render-arm64-audit.json)、[保存的精确构建配方与补丁](../tests/tour/native-renderer-build/README.md)：当前仅小样本通过，未接产品默认入口。
- [当前安装/GUI汇总证据](../tests/tour/windows-arm64-install-app-audit.json)：明确 `full_application_ok=false`；[Chroma](../tests/tour/python-chroma-native-arm64-audit.json)、[OpenCV独立wheel](../tests/tour/python-opencv-native-runtime-audit.json)、[最终RPC/SQL](../tests/tour/python-native-services-final-arm64-audit.json)、[直接依赖CPU](../tests/tour/python-native-engine-deps-arm64-audit.json) 是当前目标venv的真实报告。
- 原锁历史记录和当前专用profile分开；当前移植包为 cryptography49.0.0、grpcio1.83.0 build1、Chroma1.5.9、psycopg2-binary2.9.12 build2、opencv-contrib-python4.14.0+reelkiln.conda.1 build2，官方升级项为 brotli1.2.1、httptools0.9.0、pillow-heif1.8.1。
- [官方依赖核查记录](../tests/tour/python-arm64-audit.json)：平台标记、锁定 / 核查时版本、目标 wheel 覆盖、uv 参数及错误正文、基础栈探针、功能入口。
- [第三方核查记录](../tests/tour/python-thirdparty-arm64-audit.json)：发布资产 URL / 大小 / SHA256、PE 架构、ABI、通过的运行探针、OpenCV 负例和未验证候选。
- [OpenCV 用户线索补查](../tests/tour/python-opencv-arm64-audit.json)：AutoSplit 固定提交 / artifact / PE 架构、原生图像 / 跟踪及分项视频探针、旧 aarch64 包的 ELF 实证。
- 三份 JSON 是**已完成实验的记录，不是一键重放脚本**。原调查沙箱和下载资产已清理，记录中的旧 `tmp/arm64-audit/` 路径不可直接执行；共享 uv 缓存未清理。
- 初轮未执行第三方构建脚本或 MSI；后续稳定源码构建与封装另有记录。没有创建或修改真实 `.env`；原锁与 Python pin 保留，ARM使用独立profile。
- 独立复核已确认：不外推单个构建失败；不混淆版本专用 ABI 与 abi3；不把 SHA256 当安全背书；不把未连接数据库的装入探针当功能通过。

文档 / 证据一致性检查（不联网、不安装包、不调用付费服务）：

```powershell
python tests/tour/check-win-arm64-docs.py
```

此检查只校验文档引用、快照数据与表述边界，不会重新执行上述包或引擎探针。

### 一手来源

- [OpenCV issue #806](https://github.com/opencv/opencv-python/issues/806) / [构建参数来源 #1092](https://github.com/opencv/opencv-python/issues/1092#issuecomment-2862538656)
- [AutoSplit 固定提交安装脚本](https://github.com/Toufool/AutoSplit/blob/6d839ee0f8cd4ef3988a07e1dd2887e77db40e59/scripts/install.ps1) / [CI artifact](https://github.com/Toufool/AutoSplit/actions/runs/40047886269/artifacts/12541804688)
- [opencv-python-aarch64 的 PyPI 文件](https://pypi.org/project/opencv-python-aarch64/#files)
- [sysmanage 第三方依赖发布](https://github.com/bceverly/sysmanage/releases/tag/windows-arm64-deps)
- [LucRoot grpcio 构建](https://github.com/LucRoot/Windows_ARM64_grpcio/releases/tag/v1.80.0)
- [ostris OpenCV 发布](https://github.com/ostris/ai-toolkit-spark-wheels/releases/tag/cu134-20260727)
- [Rurityan 依赖仓库](https://github.com/Rurityan/windows-arm64-native-deps)
- [cgohlke v2025.3.31](https://github.com/cgohlke/win_arm64-wheels/releases/tag/v2025.3.31) / [汇总发布](https://github.com/cgohlke/win_arm64-wheels/releases)
- [Qualcomm Python ARM64 指南](https://github.com/qualcomm/qai-appbuilder/blob/main/docs/python_arm64.md)
- [RockLakeGrass OpenCV 目录](https://github.com/RockLakeGrass/Windows-on-ARM64-Toolchain/tree/main/Python/packages/opencv-python)
- [conda-forge win-arm64 repodata](https://conda.anaconda.org/conda-forge/win-arm64/repodata.json.zst)
- 官方 PyPI 包元数据地址形如 `https://pypi.org/pypi/<包名>/json`；本文是上述时间的快照，不自动代表之后的发布情况。
