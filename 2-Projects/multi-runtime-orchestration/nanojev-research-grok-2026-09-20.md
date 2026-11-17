# nanojev 是什么：身份、能力、对 home-studio Codeg 的采用建议

- 调研身份：Grok（xAI），独立只读
- 日期：2026-09-20（Asia/Shanghai）
- 对照：`~/mycc/2-Projects/multi-runtime-orchestration/typesafe-jev-ecosystem-2026-09-19.md` 及 Grok 原文
- 目标场景：hahaxiong-home-studio Codeg（上轮实机 0.30.10），三引擎共享 stdio MCP；**尚未接入或实调 Jev**
- 方法边界：只读公网资料与源码；未安装依赖、未执行第三方项目、未下载权重、未调付费 API、未读凭据、未改 Codeg/配置、未 commit/push
- 证据目录：`/tmp/nanojev-research-grok-2026-09-20/`
- 证据标签：`已验证` = 本轮抓到的仓库/源码/包元数据；`转述` = 项目自述、未复跑；`推断` = 对 Codeg 场景的判断；`未知` = 检索失败或硬件未提供

**对本场景结论（先看这句）：不要把 nanojev 当 TypeSafe 云 Jev 的本地替代品接到 Codeg。** 源码可核的主项目是第三方 0.6B 决策头复刻，接口不是 `/v1/systemone`，没有 MCP，也不会自己读仓库候选。静态游戏回放可看；真推理要 CUDA。作者 maze/Snake 数字本轮未复现。`已验证`/`推断`

---

## 1. 身份：三个同名，不要混

公开检索里至少三套东西都叫 nanojev。按证据分开，不因名字合并。

### A. 本轮可核的主项目：Tianyu 的 NanoJev（建议默认指这个）

| 项 | 值 |
|---|---|
| 代码仓 | https://github.com/TianyuCodings/NanoJev |
| 固定 commit | [`71a513bb0163b5634467842b523ee0c0ed6fb1c7`](https://github.com/TianyuCodings/NanoJev/tree/71a513bb0163b5634467842b523ee0c0ed6fb1c7)（2026-09-17T23:24:11Z，本轮 tree HEAD） |
| 作者 | GitHub 用户 [TianyuCodings](https://github.com/TianyuCodings)（显示名 Tianyu）；**不是** `typesafe-ai` 组织 |
| 创建 | 2026-09-17T16:08:30Z；首次提交「发布 NanoJev」`d087a10834a3` |
| 权重 | https://huggingface.co/C-Tianyu/NanoJev 快照 [`4a19595eada0857133c0d2be024f879a4077054b`](https://huggingface.co/C-Tianyu/NanoJev/tree/4a19595eada0857133c0d2be024f879a4077054b) |
| 数据 | https://huggingface.co/datasets/C-Tianyu/NanoJev-Data 快照 `87061eb91e8fc687e9b046454afdcc5551e3eff7`（GAME_RELEASE 自述） |
| 许可 | MIT；LICENSE 版权行写 **「Copyright (c) 2026 OpenJev contributors」**，不是 TypeSafe |
| 规模（本轮 API） | 870 stars / 118 forks / 0 GitHub Release |

自述：「A nano replica of Jev」。`已验证`

### B. 同名库：VishiATChoudhary/nanojev（不要当成 A）

https://github.com/VishiATChoudhary/nanojev · 2026-09-19 创建 · 0 star · MIT · Python 包名也叫 `nanojev`。README 写「a small local take on the "decision model" idea」，并刻意不绑 TypeSafe 产品名。它是**冻结公开 LM 的 prefill-logits 读取器**，不是 Tianyu 那套训练好的 decision head。`已验证`

### C. 搜索引擎里的 TypesafeAI/nanojev：本轮未能核正文

公开搜索索引出现过 `https://huggingface.co/TypesafeAI/nanojev` 卡片摘要（约 270M、Apache-2.0、蒸馏自 Jev、约 1.01GB）。**这不是源码级证据。** 本轮：

- `huggingface.co` 与 `hf-mirror.com` 同路径均 HTTP 401 `Invalid username or password`
- hf-mirror `?search=nanojev` 只返回 C-Tianyu 及其衍生 5 条，**没有** TypesafeAI/nanojev
- hf-mirror `?author=TypesafeAI` 返回 `[]`
- 官方 GitHub org `typesafe-ai` 10 个公开仓无 nanojev
- `https://docs.typesafe.ai/llms.txt` 对 nanojev/distill/huggingface：**0 次**

**不能确认 TypeSafe 已公开发布名为 nanojev 的官方权重；也不能因 401 断言其不存在（可能 gated/已撤/反爬）。** 未核正文前，禁止把它写成「官方开源 Jev」。`未知`

其他易混：`ZeroDegress/NanoJev-mlx-4bit`、`kuyu132/NanoJev-Mac-MPS-Patch`、`mrg123/nanojev-mlx` 是 A 的社区移植；`novvoo/nanojev` 无描述。GitHub 搜 nanojev 共 7 仓。`已验证`

---

## 2. 它究竟是什么

对 **A（Tianyu NanoJev）**：同时是（1）开源小模型权重；（2）训练+推理框架；（3）本地 HTTP 演示服务；（4）迷宫/贪吃蛇对照教程。**不是** TypeSafe API 兼容网关，不是 MCP，不是完整 Agent。`已验证`

机制（源码）：Qwen3-0.6B 作 backbone，去掉自回归解码，在每条「state + question + 单个 candidate」路径末隐藏状态上加 LayerNorm + 标量头；Choice 可再加 set-attention。一次前向对候选打分，softmax 成分布。`scripts/train_toy_decisions.py` `DecisionModel`；推理 `scripts/predict_toy_decisions.py`。`已验证`

根 checkpoint `config.json`：`parameter_count=596250498`（约 0.6B），`best.safetensors` 2,385,039,280 字节，底座 `Qwen/Qwen3-0.6B` revision `c1899de289a04d12100db370d81485cdf75e47ca`，训练 GPU 记录 `NVIDIA A100-SXM4-80GB`，`objective=teacher`（模仿教师分布，不是声称复现 Jev 网络）。`已验证`

对 **B**：封装层。默认 `Qwen/Qwen3-0.6B` 读 ` A`/` B`/` C` 的 next-token logit，或 DeBERTa-v3-base NLI；CUDA/MPS/CPU 都走。没有 Jev 蒸馏权重。`已验证`

---

## 3. 与 TypeSafe Jev / System One / OpenJev / LocalJev

| 名称 | 关系（按证据，不按名字） |
|---|---|
| **TypeSafe Jev** | 官方旗舰 **System One 云模型**（`POST https://api.typesafe.ai/v1/systemone`）。NanoJev README **链接官方介绍博客**并自称 replica；LICENSE 与 GitHub owner 都不是 TypeSafe。`已验证` |
| **System One** | TypeSafe 产品类别；Jev 是其旗舰。Tianyu 本地 schema 用 `boolean` 而非官方 `noul`，并省略 confidence / Score legend。见 [docs/TYPESAFE_CONTRACT.md](https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/docs/TYPESAFE_CONTRACT.md) |
| **OpenJev** | 社区伞名，**没有单一官方仓**。GitHub 搜到 30+ 同名。Tianyu LICENSE 署 OpenJev contributors；训练 `config.json` 路径含 `/home/rwang/openjev_codex_20260917/`。仓库内审计的是 [TheoLeeCJ/openjev](https://github.com/TheoLeeCJ/openjev)（冻结 Qwen logits，不是 NanoJev 本身）。另有 [razorback16/openjev](https://github.com/razorback16/openjev)（DiffusionGemma + Jev 线协议，Apache-2.0，125 stars）——**与 Tianyu 无源码归属关系** |
| **LocalJev** | [githubnext/localjev](https://github.com/githubnext/localjev)（409 stars，MIT，2026-09-18）。自述：Bun 上的 `POST /v1/systemone` **桥**，把问题译成 JSON 让 DiffusionGemma **生成**概率；明确「wire-compatible, but not mathematically equivalent to OpenJev's logit read」。**不是 nanojev，也不是 TypeSafe 官方** |

官方 `system-one-adapter-python` 是用普通 LLM **模拟**同一评价接口，仍不是 NanoJev。`已验证`（上轮+本轮 docs）

---

## 4. 输入输出、判别机制、实际功能

**A 的请求**（`validate_request`）：仅 `{"states":[{"id","state","questions"}]}`。题型 `boolean` / `choice`(2–255) / `score`(2–10 有序描述)。服务端限制 32 states / 96 questions / 256 candidate paths。`已验证`

**A 的输出**（`schema_version=openjev-toy-inference-v1`）：每题完整 `probabilities`；boolean 给 `p_true`；choice 给 argmax；score 给 `sum(i*p_i)`。`temperature` 默认 1，源码注明「不表示模型已校准」。无自回归：`autoregressive_decode_steps=0`。`已验证`

编码：每条候选独立拼 `State:\n...\nQuestion type: ...\nCandidate:\n...\nDecision:` + EOS；**当前推理 `prefix_sharing: False`**，前缀重复计算。超 `max_length` 直接报错，不截断。`已验证`

实际功能（仓库交付物，不是本轮复跑）：

- 持久 HTTP：`POST /api/evaluate` + 静态 web；`provider_calls=0`
- 训练流水线：程序化 `gold_probs` 或 Jev teacher 分布；CE / Brier / paired proper-reward 实验
- 游戏：模型只做局部安全/动作选择，**代码规划器**负责记忆碰撞、最短路过滤。README 自己写「Shared code planning remains part of each system」

作者自述数字（**未复现**）：50×50 迷宫 NanoJev 244 次尝试到达 vs Jev 2738；Snake 12×12 贪心 NanoJev 27 食物 vs Jev 30；早期 4×4/6×6 导航 95%/90% vs Jev 100%/95%。全图直接选动作的 128 步试点里，学到的模型与 Jev **都走不出**三张迷宫，只有参考最短路成功——作者用来论证必须拆成原子判断+代码。`转述`

**B**：Python `SystemOne().decide(state, questions)` + CLI；Choice/Score/Noul；banking77 自测 decoder acc 0.595 / encoder 0.700。`转述`/未复现

---

## 5. 能否本地跑 / home-studio

| 路径 | 官方源码要求 | 本轮 |
|---|---|---|
| 看录制回放 | `python3 -m http.server` 只服务 `web/`，**不加载模型** | 任意有 Python 的机器可看；未执行 |
| A 真推理 | `DecisionPredictor` **硬性 `cuda` + 可用 GPU**；bf16 还要 `torch.cuda.is_bf16_supported()`；无 CPU/远程回退 | 未运行 |
| A 训练环境记录 | Python 3.14.4 / torch 2.14.0 / A100 80GB（`requirements-toy.txt` 注释） | 作者机器，不是用户机器 |
| 权重体积 | 每个 variant 的 `best.safetensors` ≈ **2.39 GiB**（fp32 存盘） | 已验证清单；未下载 |
| CPU 推理 PR | [#2](https://github.com/TianyuCodings/NanoJev/pull/2) 已关、`merged_at=null`，**未进**固定 commit |
| MLX/MPS | [#4](https://github.com/TianyuCodings/NanoJev/pull/4) 仍 open；社区另有 mlx-4bit 衍生 | 非官方默认 |

**home-studio 能否跑真推理：待核。** 本任务未提供该机 GPU/驱动/显存；官方入口在无 CUDA 时会直接 `ValueError`。不猜有无 NVIDIA 卡。若只有 CPU/Apple 生态，官方 A 不能按现成脚本跑；B 声称 CUDA/MPS/CPU，但仍要下载 Qwen3-0.6B 或 DeBERTa，本轮未测。`未知`

隐私：A 服务源码不读 `.env`、推理设 `HF_HUB_OFFLINE=1`，本地 checkpoint 路径无 TypeSafe 出站。这只保证**这条服务进程**不调云；训练数据里的 teacher 分布来自先前 Jev API 调用（仓库研究记录）。`已验证`/`本轮观察`

---

## 6. 价值、权衡、成熟度

**有价值的点（研究/对照，不是生产 Jev）：**

- 把「判别式决策头 + 代码规划」做完整开源闭环，可本地复现接口形态
- 零 decode，批量候选，费用为电和显存，不按 TypeSafe token 计费
- 作者把 teacher 模仿与程序化条件概率分开验收，并记录 Choice/Noul 在同一随机事件上的校准差异（对云 Jev 的探针，不是 NanoJev 成绩）

**不该期待的：**

- 通用代码审查/文件筛选智力 ≈ 云 Jev：公开 checkpoint 主任务是迷宫局部安全、Snake 动态动作、导航 teacher 蒸馏
- 线协议替换：不是 `/v1/systemone`，`noul` 本地校验失败
- 成熟度：从创建到最后 push **约 7 小时**；无 Release；5 个未关 issue；依赖 torch 2.14 / transformers 5.17 的窄组合

成本：云 Jev 上轮文档为 $0.042/百万输入、输出免费；NanoJev 推理无 API 费，但要 2.4GB+ 权重与 CUDA。延迟：作者服务记录「6 states · 18 questions · 44 paths · 1 forward」，无本轮毫秒数。校准：temperature 默认 1 且明确未拟合。`已验证`/`转述`

---

## 7. 对 Codeg：接入路径与能力边界

| 能力 | A Tianyu NanoJev | B Vishi nanojev | 云 TypeSafe Jev |
|---|---|---|---|
| MCP | **无**（tree 无 MCP；stdio 未实现） | **无**（CLI + Python） | 官方仍无 MCP；第三方 MCP 调云 API |
| HTTP | `POST /api/evaluate`，自定义 schema | 无服务（库） | `POST /v1/systemone` |
| CLI | `predict_toy_decisions.py --input JSON` | `uv run nanojev` | 官方 SDK/Playground |
| 服务自己读候选文件 | **否**。调用方必须把 state/questions/criteria 放进 JSON。与 `jkudish/jev-mcp` 同一限制 | 否，state 是参数 | 否，state 是请求体 |
| 替代 TypeSafe 云 | **不能等同** | **不能等同** | 当前唯一已文档化的通用 Jev 智力 |

因此它**不解决**上轮归档的核心痛点：主模型先读完全文再筛选。本地 NanoJev 只是把「判断」从云换成本地头，候选收集仍要自己做。`推断`

若强行接到 Codeg：需新写 stdio MCP，把工具入参 POST 到 `127.0.0.1:8765/api/evaluate`，并处理 boolean≠noul、无 confidence、CUDA 进程常驻、中文/代码任务 OOD。这比复用官方 JS SDK 调云更重，收益是隐私与零 API 费，损失是任务域与校准未知。`推断`

**不能等同的能力：** 官方 64k 上下文与 Jev-1.13 判断质量、Noul/confidence/legend、多语言、cookbook 级 RAG/审查模式、托管 SLA、Playground 同一模型。NanoJev 能多的是：权重在自己磁盘、可改训练目标、游戏 demo。

---

## 8. 采用建议（Codeg / home-studio）

1. **默认不接入。** 继续上轮路线：要通用判断就用 TypeSafe 云 + 自己写「先本地收集片段再 evaluate」的适配器；现成 MCP 只适合验证 API，不省主模型读文件。
2. **值得做的只读动作（仍不要装依赖/下权重，除非川哥另批）：** 浏览器打开录制 demo https://nanojev.tianyuchen99.chatgpt.site 或只起静态 `web/`，理解「模型判断 + 代码规划」分工。
3. **只有在明确目标是「本地决策头研究 / 迷宫式控制器」且已核实 CUDA 时，再考虑 A。** 固定 commit `71a513bb` + HF snapshot `4a19595e`。不要用 B 的包名 `nanojev` 去 pip 装，会装到另一套东西。
4. **不要**把 OpenJev、LocalJev、NanoJev 配进同一 MCP 当 Jev 后端切换；线协议与概率语义都不同。
5. 若之后官方 TypesafeAI/nanojev 卡片能公开打开，再单独立项核许可、架构、是否 System One 兼容——**本轮证据不够，不能预支为「官方蒸馏版已可下」**。

---

## 9. 固定链接

- 代码：https://github.com/TianyuCodings/NanoJev/tree/71a513bb0163b5634467842b523ee0c0ed6fb1c7
- README：https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/README.md
- 契约审计：https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/docs/TYPESAFE_CONTRACT.md
- 推理服务：https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/scripts/serve_decisions.py
- 决策头：https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/scripts/train_toy_decisions.py
- 权重清单：https://huggingface.co/C-Tianyu/NanoJev/blob/4a19595eada0857133c0d2be024f879a4077054b/MODEL_MANIFEST.json
- 官方 Jev 介绍（被 NanoJev 链接）：https://typesafe.ai/blog/introducing-system-one-models-and-jev
- 官方文档索引：https://docs.typesafe.ai/llms.txt （无 nanojev）
- 同名库：https://github.com/VishiATChoudhary/nanojev
- LocalJev：https://github.com/githubnext/localjev
- 查询失败范围：`/tmp/nanojev-research-grok-2026-09-20/00-query-log.md`

署名：grok（xAI）｜2026-09-20
