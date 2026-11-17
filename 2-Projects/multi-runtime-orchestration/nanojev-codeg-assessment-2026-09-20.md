# NanoJev 是什么，以及对 home-studio Codeg 的价值

日期：2026-09-20。调研由用户指定的 Grok 承担；本文为 codex 的独立源码、模型卡与本机条件核查。仅阅读公开资料及本机硬件信息，未安装依赖、运行模型、下载权重或修改 Codeg。

## 结论

本报告主要指 [TianyuCodings/NanoJev](https://github.com/TianyuCodings/NanoJev)。它是基于 Qwen3-0.6B、带决策输出头和训练流程的社区项目，并发布了可下载的模型与数据。它借鉴 Jev 的“直接给判断分布”思路；没有证据表明它是 TypeSafe 官方发布的轻量版 Jev 或官方权重。

**它有学习、训练自有决策模型和探索本地推理的价值；当前不宜把它直接作为 home-studio Codeg 的通用 Jev 替代品。** 原版推理入口要求 CUDA，本机可见设备只有 Intel 核显；接口不兼容 TypeSafe；公开模型的强结果主要来自游戏和模拟事件，中文文档与源码筛选能力尚需验证。

## 它实际做什么

输入是状态、问题与可选答案；输出包括每个答案的概率。程序据此选择动作、排序、评分或决定是否交给更强模型处理。

| 能力 | 当前实现 |
|---|---|
| Choice | 提供 2–255 个候选，输出候选分布 |
| Boolean | 判断完整命题成立的概率 |
| Score | 提供 2–10 个有序等级，返回分布与期望分数 |
| 并行 | 将多个状态、问题和候选路径组成 batch |
| 训练 | 数据生成、决策头训练、概率学习、评测与检查点保存 |
| 服务 | 模型常驻，通过 `POST /api/evaluate` 接收请求 |

它不逐 token 编写回答，而是从前向计算中读出决策分布。流程管理、环境记忆、执行动作和失败处理仍由外围代码承担。

“一次前向”不代表候选数量增加没有成本：当前实现为每个候选重复 state/question，批处理时按最长路径补齐，明确 `prefix_sharing: False`。文本和候选越多，输入计算及显存需求仍会增加。

## 价值与限制

1. **本地运行的控制权。** 完成模型和依赖准备后，可以自行托管推理，不必每次把判断数据发到云 API。实际成本转为硬件、电力、维护和训练评测。
2. **能训练自己的判断标准。** 比如受控动作选择或固定业务分类，可以构造领域数据训练决策头。它提供了研究整条链路的基础，而不是只有 API 包装。
3. **输出结构固定。** 程序可直接消费概率和选项，不必解析一段生成式回复；但结构正确不代表语义判断正确，输出概率也不自动等于可靠置信度。
4. **能力有明确范围。** 已发布变体主要用于迷宫局部安全、贪吃蛇动作与模拟事件概率；README 将更广泛语义任务列为后续工作。不能用游戏成绩推断中文记忆检索、源代码审查或任意业务分类的效果。
5. **演示需要区分回放与推理。** 网页比较展示了已记录的轨迹；游戏控制器还包含碰撞过滤、路径规划等代码。作者公布的成功率与单局结果没有在本机复现，也不是模型独立完成全部规划的证明。

## 本机能否直接用

源码固定版本：[`71a513bb0163b5634467842b523ee0c0ed6fb1c7`](https://github.com/TianyuCodings/NanoJev/tree/71a513bb0163b5634467842b523ee0c0ed6fb1c7)。

- 本机实测：Linux x86_64、31 GiB RAM、20 逻辑 CPU；`lspci` 可见 Intel UHD P630，`nvidia-smi` 不可用，未见 NVIDIA GPU。
- [predict_toy_decisions.py](https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/scripts/predict_toy_decisions.py#L199) 明确拒绝非 CUDA 设备；`--precision fp32` 不会启用 CPU。
- [serve_decisions.py](https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/scripts/serve_decisions.py) 沿用 CUDA 默认设备。
- 作者记录的开发环境为 A100 80GB，这不是已证实的最低显存要求；本轮没有得到可承诺的最低显存或本机 CPU 时延。
- 主要计算结构使用 PyTorch/Transformers，可研究 CPU 适配；改造成功和速度是否实用都尚未验证。社区 MPS/MLX 分支属于另一条平台路线，不能直接推导本机 Intel 设备受支持。

## 如何接入 Codeg

TypeSafe 云服务的路径是 `/v1/systemone`，NanoJev 的路径是 `/api/evaluate`。后者顶层是 `states[]`，使用 `boolean` 而非 `noul`，返回字段也不同。[作者接口对照](https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/docs/TYPESAFE_CONTRACT.md) 明确列出这些差距。

本轮检查的入口与依赖没有现成 MCP。接 Codeg 至少需要：能运行的模型服务、协议转换、MCP 或命令工具包装，以及针对实际中文开发任务的质量评估。它也没有自动提供“检索仓库→读取候选片段→返回出处”的完整工具流程。

**建议顺序：**主力 Codeg 先用现成 Jev MCP 测定什么判断任务有价值；积累样本后，再判断是否值得训练/适配 NanoJev。只有确实需要离线、可控或长期高频本地判断，且测得质量与总成本合适，迁移才有依据。本轮不部署。

## 同名与来源

另有 [VishiATChoudhary/nanojev](https://github.com/VishiATChoudhary/nanojev)，README 描述本地 encoder/decoder 判断接口并宣称支持 CPU、CUDA、Apple Silicon。它是不同实现；这些平台声明不能移用于 TianyuCodings 的版本，本轮也没有运行验证。

- [主要 GitHub 项目](https://github.com/TianyuCodings/NanoJev)：代码许可证 MIT；2026-09-17 创建，仍是早期项目。
- [模型与模型卡](https://huggingface.co/C-Tianyu/NanoJev)：公开权重及多个任务变体。
- [数据集](https://huggingface.co/datasets/C-Tianyu/NanoJev-Data)。
- [架构实现](https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/scripts/train_toy_decisions.py#L104)。
- [游戏版本说明](https://github.com/TianyuCodings/NanoJev/blob/71a513bb0163b5634467842b523ee0c0ed6fb1c7/docs/GAME_RELEASE.md)。

署名：codex（OpenAI）｜2026-09-20

## Grok 报告与补充核查

[Grok 原始报告](./nanojev-research-grok-2026-09-20.md)保留原文。任务 `1d0098e6-d643-4d03-b951-965913afe5aa`（Codeg 子会话79）曾中断，原进程已退出而界面仍显示进行中；恢复原任务后已完成。

Grok 报告中的本机 GPU“待核”已由本文硬件检查补齐。原文权重体积处把 GB/GiB 混用：2,385,039,280 字节约为2.385 GB、2.221 GiB；这只是一个权重文件大小，不是运行最低显存。未能访问的所谓官方NanoJev页面不作为模型已发布的证据。
