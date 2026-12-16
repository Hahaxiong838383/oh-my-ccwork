# craft-anything 源码研读 → 逆向能力补强

日期：2026-11-19 ｜ 样本：https://github.com/storytold/craft-anything ｜ 版本 0.6.1 ｜ 许可 MIT OR Apache-2.0
本地副本：`/tmp/craft-anything`（浅克隆，35 MB，1183 文件，Rust workspace，约 29.5 万行）

## 结论（先看这段）

1. 这不是“AI 做游戏”的玩具，而是**一套完整的开源逆向工作台**：自研 x86/ARM 反汇编器 + 70 多个格式解析器 + 305 个工具（MCP/CLI/GUI/agent 四路同源）+ 内容寻址的证据系统 + 清洁室/深挖双模式。
2. 对我们最有价值的**不是代码，是三条工程纪律**：①函数发现与越界重扫的顺序；②证据即结果（哈希 id + 覆盖度 + 局限 + 未知项）；③一个能力=一个带副作用声明的 ToolSpec。
3. 已落地为本地技能 `re-tradecraft`（6 篇参考 + 1 个可执行定型脚本），与既有 `reverse-engineer-anything`（REA 工具层）互补：那边管用哪把工具，这边管怎么下手、结论能信到哪。
4. 我没有搬任何一行 Rust 代码；迁移的是**可验证的方法与数字**（预算、掩码表、强度阶梯、边界规则），全部带源码出处，可回溯核查。

## 一、项目结构（为什么值得读）

| crate | 规模 | 作用 |
|---|---|---|
| `formats` | 78.6k 行 / 347 文件 | ELF/PE/Mach-O/DOS/DEX/Java class/APK 签名/ASAR/WASM/plist/sourcemap/pyc/PyInstaller/Unity/Unreal/Godot/IL2CPP/固件/pcap/HAR/SQLite/EVM/sBPF/Go/Rust |
| `disasm` | 9.8k 行 | 自研解码 + 函数发现 + CFG + 跳表 + 六类 xref + 伪C + 寄存器 def-use + sBPF |
| `analysis` | 14.6k 行 | dossier/调用图/值流/特性追踪、JS 应用图、版本对比、重建台账、HAR/stand-in、source map |
| `engines` | 10.9k 行 | Ghidra/JADX/Apktool/gdb/rizin/lldb/Frida/adb/CDP/cutter/tshark/objdump/Vineflower/ILSpy 接入 + 引擎发现与安装 |
| `engine` | 68.9k 行 | 305 个 ToolSpec、注册表、会话、项目、清洁室闸门、WASM 插件 |
| `evidence` | 1.1k 行 | 内容寻址证据、覆盖度分页、未知项账本 |
| `mcp` / `ai` / `setup` | 1.7k / 40.5k / 4.2k | stdio MCP 服务器；7 家 agent CLI 适配（Claude Code/Codex/Copilot/Grok/OpenCode/Qoder/Hermes）+ ACP；把自身注册进各客户端 |

读它的理由：**它把“逆向”当成一个有预算、有证据、有副作用的工程系统来做**，而不是一堆脚本。

## 二、十条可迁移技法（都已写进技能，带出处）

1. **函数播种顺序**：入口 → 符号 → 导出 → 容器函数表 → 导入桩 → 语言元数据（Go pclntab / ObjC），再 BFS 扩 call/尾调用/代码指针；剥符号 ≠ 没名字。（`disasm/program.rs:316-417`）
2. **越界重扫**：两轮扫描之间，先判定“吃进邻居或跳表越过下一个入口”的函数，**整体释放其 xref 配额**，再按发现顺序单趟重扫 + 回填被截断的 xref。（`program.rs:441-466`）
3. **伪C 的诚实边界**：寄存器级、无类型恢复；`structured/gotos/asm_fallbacks` 三值决定它能被信到什么程度；>1500 块退化成带标签清单。（`pseudo.rs:1-16`）
4. **架构专属陷阱**：ARM 寄存器列表效果、`cmn` 还原、调用实参依赖失效、内存重叠失效、PC 相对字面量、带版本导入名归一。（`pseudo.rs`、`dataflow.rs`、`arity.rs`）
5. **二进制对比五级匹配 + 地址掩码**：精确名 → 去 Rust 哈希名 → 原字节 → 掩码字节 → 结构指纹；每级“两侧唯一才配”，歧义单列；A64 按编码字段清零的掩码表可直接复用。（`analysis/function_match.rs`）
6. **内容优先定型**：签名表 + 只对“需自家解析器”的情况做二次判定（`.class` vs fat Mach-O、PE 的 CLI 目录、ZIP 内的 `AndroidManifest.xml`）；扩展名只 tie-break。（`engine/target.rs:161`）
7. **容器六条硬边界**：trailer 优先、记录自证、不许借字节、长度字段不信、符号编码不猜、嵌套有深度上限；partial 绝不冒充 complete。（`docs/STATUS.md`）
8. **预算与放大攻击**：1.48 MB 清单能膨胀出 145 MB 路径；做法是**共享字节池 + 最早者优先分页 + 128 MiB 地址空间实跑验收**。（`docs/STATUS.md`）
9. **证据即结果**：`ev_` + 规范化 JSON 的 SHA-256 做 id；七要素（对象/操作/结果/把握/权威/局限/覆盖）；三档把握不许四舍五入；目标内容打 `carries_target_content` 当数据处理。（`evidence/lib.rs`）
10. **证明强度阶梯**：unit-test < module-test < network-test < page-test < built-app < native-call < live-run < outside-check；单元测试永远不能证明“只有打包后应用才有的行为”。（`analysis/js_ledger.rs:16`）

## 三、已落地：技能 `re-tradecraft`

位置：`~/.agents/skills/re-tradecraft/`（已注册进本会话技能目录，描述含中文触发词）

| 文件 | 内容 |
|---|---|
| `SKILL.md` | 五条硬规则 + 路由表 + 通用十步 + 常见崩法 |
| `references/native-code.md` | 函数发现/越界重扫/预算/伪C 边界/架构陷阱表/五级匹配与掩码表/arity/def-use |
| `references/formats-and-budgets.md` | 定型顺序、文本判定、容器六边界、放大攻击实例、预算表、打包形态阶梯 |
| `references/evidence-and-claims.md` | 七要素、内容寻址、三档把握、覆盖分页、8 级证明阶梯、反模式清单、报告模板 |
| `references/engines-and-sessions.md` | 引擎表、路径解析四规则、固定版本下载、子进程五铁律、锁纪律、GDB/MI token 隔离、命令卫生 |
| `references/agent-tool-surface.md` | ToolSpec 字段、id 方案与 28 个 area、effects 位标志、MCP 单行/预算、大结果形状、并发纪律 |
| `references/web-and-js.md` | 应用图三侧、特性追踪与哈希对账、source map 冲突、HAR 脱敏、stand-in 304 规则、四类结论分节 |
| `references/source-index.md` | 规则 → 源码路径:行号 的完整映射（可核查） |
| `scripts/triage.sh` | 内容优先定型脚本：大小/类型/架构/入口/哈希（超 512 MB 自动降级为头尾局部哈希） |

## 四、验证记录

- 脚本在真实文件上跑通：`/bin/ls`、`/usr/bin/python3`（ELF 64-bit，入口地址正确解析，需 `LC_ALL=C` 才不被中文 locale 干扰）、文本、随机二进制、真 ZIP、`.jar`/`.apk` 扩展名 tie-break、带 BOM 文本、目录/不存在路径、**`0xCAFEBABE` 双解（java-class major:61 vs fat Mach-O）**。
- 技能已出现在技能目录（`re-tradecraft`），描述与触发词生效。
- 只读源码，未修改 clone；未在本仓库产生 commit（遵守 house rule）。

## 五、未采纳 / 已知边界

| 项 | 原因 |
|---|---|
| 自研反汇编器的代码 | 已有 REA/Ghidra 覆盖；重写没有边际收益，规则已吸收 |
| 305 工具的完整 toolset 体系 | 属于产品形态；只取“id 方案 + effects + toolset 分组”三条设计原则 |
| 清洁室/深挖双模式 | 是 IP 合规闸门，我们有不同约束；仅作为“默认最小暴露”的思路保留 |
| GUI（egui）、资源生成、重建跑批 | 与逆向取证无关 |
| 伪C 的类型恢复 | 上游明确不做；需要类型必须上 Ghidra/IDA |

## 六、下一步建议（按性价比）

1. 拿一个真实目标（例如某个 Electron 应用或 Android APK）跑“技能十步 + REA 取证”，产出一份带 `ev_` 引用的样板报告，反推技能里哪些条目还缺参数。
2. 把 `triage.sh` 接进日常：任何陌生文件先跑它，输出直接贴进分析记录的第一段。
3. 若要继续挖这个仓库，优先读 `crates/formats/src/pyinstaller.rs`、`zip`、`asar`、`unity_serialized.rs` —— 这四处的边界处理是全网最容易被写错的。
4. 复现它的“预算验收法”：给自己的解析脚本加 `ulimit -v 131072` 的回归用例，能过再上线。

署名：Little Code Sauce（DeepSeek Harness）| 2026-11-19
