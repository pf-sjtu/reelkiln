# Remotion 4.0.505 Windows ARM64 原生案例

此目录保存本机已运行案例的**文本输入、原始文件/补丁、精确 Cargo.lock、工具版本和摘要**，不保存编译二进制，不是通用一键安装器。安全、发布者/PGP与再分发许可没有批准。

## 已通过与尚未通过

- 官方 FFmpeg n7.1.1 源码 → MSVC19.44 HostARM64/ARM64 共享 SDK；7 类 DLL 与导入库均 AA64，152 个头/lib/DLL与同次构建树逐项一致，版本调用通过。
- Remotion v4.0.505 业务 Rust、固定 ffmpeg-next/sys 源码，经**外部 SDK 路径、MSVC C 探针、原生生成 bindings 和日志格式化**适配，`--locked` 编出 AA64 compositor。
- 本机 LLVM21.1.8 与 bindgen0.70.1 通过全部布局断言；LLVM22曾生成 opaque 单字节结构，被断言正确拦住，没有关闭校验或复制 x64 bindings。
- 真正 C `av_log` → Rust callback 的中文/整数/浮点/4096 字节日志通过；MSVC 分支使用同 build FFmpeg `AVBPrint`，释放前复制字符串。
- 本机已安装 n8.0 static FFmpeg/ffprobe 和原生 Chrome 继续复用。7.1 动态库仅给 compositor，不与8.x混ABI；没有替换用户工具。
- 独立1秒 OffthreadVideo + H.264/AAC-LC 小样本已出片，320×180 / 12变化帧，音频解码非静音。Remotion写死libfdk_aac而本机没有，**隔离试验显式运行时映射为内置aac**，不是bit-exact；不修改node_modules源码。
- **尚未接上产品默认 bootstrap/CLI/worker/打包/修复流程**。不能把小样本、SDK或日志测试当成整个应用验收。

真实证据：[SDK](../remotion-native-sdk-arm64-audit.json)、[声画](../remotion-native-render-arm64-audit.json)。

## 回放约束与顺序

脚本里的 `OUT/ROOT` 推导假定路径是 `<项目>/tmp/arm64-gap-closure/`。**先把脚本和4份索引（含research子目录）复制到该位置，不在本归档目录直接运行。** `case-manifest.json` 记录全部本地文件摘要及下载 URL/摘要，先核对来源和工具。路径与版本为本机案例，不适合其他机器不检查照抄。

1. 下载 manifest 中的三个固定归档，核 SHA256；源码哈希只是内容一致，不是 PGP 或安全批准。
2. `python prepare_ffmpeg7.py --configure-timeout 420`：配置独立 `tmp/f7b`，保留原 `tmp/f7`源码，不触碰8.x SDK或运行的目标venv。
3. `python build_ffmpeg7.py --timeout 420 --jobs 4`：超时保留缓存，先确认本次子树确实终止后才增量续编。Windows make install 把 `.lib` 放在 **bin**、`.def`在lib，不能假定lib目录有导入库。`process_tree.py` 清理失败留阻断标记，必须先核归属再处理，不能删标记直接重试。
4. `python prepare_remotion_sources.py`：按保存的 blob 索引取 compositor、固定 sys/wrapper；不拉 sys 大型预编译 zips。`python read_upstream_bindgen.py`提取官方7.1.0绑定配方。
5. `python prepare_native_compositor.py` 生成隔离补丁；将本目录精确 `Cargo.lock`放入`tmp/rm/Cargo.lock`，用本机原生Rust/MSVC/LLVM21。`python build_native_compositor.py --locked --timeout 300`。
6. `python build_native_compositor.py --test-logger --timeout 120`；必须实际发现1项并通过，不接受0测试。
7. `python prepare_renderer_smoke.py`生成本地声画输入/独立runtime。用原生Node运行`run_native_remotion_smoke.mjs`，再`python verify_native_render.py`核实际帧、AAC-LC及音频RMS。

完整回放还需要项目原版引擎的 Remotion npm 依赖以及 `bootstrap-install-result.json` 指向的隔离引擎；这些是本项目案例前提，不是本目录自动安装的内容。全部为本地合成样本，不调用付费模型/生产库。
