# TypeSafe / Jev 项目生态与 home-studio Codeg 接入建议

日期：2026-09-19（Asia/Shanghai）  
调研：用户指定的 Grok（xAI）；补充源码核查与整理：codex（OpenAI）。

## 结论

**已有真实使用 Jev 的开源项目，包括 stdio MCP、代码审查、搜索排序、编程智能体监督、游戏控制和工具输出裁剪。** 接入建议因此增加现成 MCP 的试用路线。

对当前 home-studio Codeg，优先审查并小范围试用 `jkudish/jev-mcp`；需要极简接口时选 `itsmostafa/typesafe-mcp`。若主要问题是构建/测试长日志占上下文，另外评估 `jev-pruner`。需要减少主模型首次读取大量文件的成本时，再补现成 MCP 缺少的本地候选收集层。

这些主要是近期发布的早期项目。本轮只读核查仓库、源码、包元数据与文档，没有安装或运行第三方项目、修改 Codeg 配置或调用 Jev API；没有复现作者的效果/费用指标。

## 优先候选

| 项目 | 用途与已核实内容 | 对 Codeg 的意义 |
|---|---|---|
| [jkudish/jev-mcp](https://github.com/jkudish/jev-mcp) | Node stdio MCP，提供 verify/screen/find/rerank/classify/decide/compare/extract/review/gate；provider 真实调用官方 SDK | **第一试用候选**。已有任务级工具，与既有 MCP 接入方式一致；兼容性仍需实测 |
| [itsmostafa/typesafe-mcp](https://github.com/itsmostafa/typesafe-mcp) | Go 二进制，`evaluate mcp` 提供通用 state/questions 工具，真实请求 `/v1/systemone` | **轻量备选**。工具少、接口直接；工作流和候选内容由调用方提供 |
| [tamaratran/jev-pruner](https://github.com/tamaratran/jev-pruner) | 在长命令 stdout 返回主模型前，以 Jev 判断保留哪些原文块；有归档与失败回退 | **长日志候选**。Codex 通过显式命令 wrapper + skill 接入；Codeg ACP/hook/history 兼容性未测 |
| [devagrawal09/jev-review](https://github.com/devagrawal09/jev-review) | Git diff/代码库审查工作流；源码通过官方 SDK 评估风险、选择证据区域与审查方向 | 可以参考文件收集与多阶段审查；当前是独立应用，不是直接挂载的 Codeg MCP |
| [superagents-lab/jev-search](https://github.com/superagents-lab/jev-search) | Jev 选择搜索条件，Search1API 检索，Jev 排序结果；源码含真实 TypeSafe HTTP client | 适合参考“检索→筛选→呈现证据”；另需搜索服务，是独立 Web 应用 |
| [thruwire/foreman](https://github.com/thruwire/foreman) | 编程智能体监督实验：评估是否卡住、是否需要验证等，再由确定性策略控制动作 | 适合后续研究多智能体编排；依赖独立 Codex app-server 工作流，不是 Codeg 即插即用组件 |
| [fhshaik/typesafe-mario](https://github.com/fhshaik/typesafe-mario) | 将游戏状态变为结构化数据，让 Jev 从合法动作中选择控制输入 | 展示 Jev 可作为有限动作智能体的决策部件；与当前开发工作流关联较小 |

前五项的关键 Jev 调用或输出处理链路已额外核查源码。Foreman/Mario 的用途说明主要依据项目 README、依赖声明及 Grok 的研究记录，不把这等同于端到端验证。

## 两个 MCP 应该如何选

### jkudish/jev-mcp

- 核查时 main package 为 `@jkudish/jev-mcp` 0.5.0，MIT，Node.js >=20；GitHub 显示创建于 2026-09-17。
- [MCP 入口](https://github.com/jkudish/jev-mcp/blob/main/src/index.ts) 使用 `StdioServerTransport`，不是只有 README 的占位项目。
- [provider](https://github.com/jkudish/jev-mcp/blob/main/src/provider.ts) 的 TypeSafe 分支调用 `TypeSafeClient.systemOne`。后续试用显式选 `JEV_PROVIDER=typesafe`，便于确认实际请求走向；该分支缺 Key 会报错。
- `jev_rerank` 接收 query 和 `{id,text}` 候选，返回排序、片段与用量。它校验重复 ID，并把不合法回答标记为 `invalid_response`。
- **局限：不自行读取项目文件。** 如果主模型先读完全部文件，再把正文传给排序工具，这部分主模型输入已经发生，不能声称被节省。
- 建议从“现成搜索结果的相关性排序”或“少量候选材料选择”开始，确认调用有效再扩展。

### itsmostafa/typesafe-mcp

- MIT，Go 实现；[main.go](https://github.com/itsmostafa/typesafe-mcp/blob/main/cmd/evaluate/main.go) 配置官方 endpoint、`jev-latest` 和 stdio transport。
- 一个通用 `evaluate` 工具直接传 state/questions；缺 Key 返回错误。
- [client.go](https://github.com/itsmostafa/typesafe-mcp/blob/main/cmd/evaluate/client.go) 有 HTTP 超时与针对 429/529 的有限重试。
- 适合小接口接入，但中文问题模板、文件读取、结果处理仍要设计。
- README setup 会写入客户端配置。实施时应走本机既有 MCP/凭据布局，不直接执行一键安装流程。

## jev-pruner：更贴近长日志，但接入和数据范围不同

固定核查 commit：`47d017c34eab7690b95f075ce6f4839247c5dc0a`；MIT，package `fast-jev-output` 0.1.0。

- [run.ts](https://github.com/tamaratran/jev-pruner/blob/47d017c34eab7690b95f075ce6f4839247c5dc0a/src/codex/run.ts) 先执行并缓冲子命令 stdout，再调用 prune，最后输出。确实有机会在主模型读入之前减少内容；stderr 原样输出。
- [Jev client](https://github.com/tamaratran/jev-pruner/blob/47d017c34eab7690b95f075ce6f4839247c5dc0a/src/jev.ts) 真实向官方 `/v1/systemone` 发请求。
- [Codex skill](https://github.com/tamaratran/jev-pruner/blob/47d017c34eab7690b95f075ce6f4839247c5dc0a/codex/skills/jev-pruner/SKILL.md) 要求显式通过 wrapper 执行命令；[hook](https://github.com/tamaratran/jev-pruner/blob/47d017c34eab7690b95f075ce6f4839247c5dc0a/src/codex/hook.ts) 只存 transcript 指针。不能描述为自动拦截所有 Codeg shell 输出。
- [history.ts](https://github.com/tamaratran/jev-pruner/blob/47d017c34eab7690b95f075ce6f4839247c5dc0a/src/codex/history.ts) 会读取用户/助手历史和工具输入输出；历史分段连同日志片段送往 Jev。末三条用户消息只是另一个任务摘要，不代表只发送这些消息。
- [prune.ts](https://github.com/tamaratran/jev-pruner/blob/47d017c34eab7690b95f075ce6f4839247c5dc0a/src/codex/prune.ts) 对缺 Key、历史不可用、归档或请求失败等原样回退。命令失败、源码/文档、较小输出、超过 8 MiB 输出等也会跳过处理。
- 处理门槛为严格超过 10,000 **估算** token，不是实际模型计费量。历史分段会增加 Jev 请求，日志压缩比例不等于总费用降低比例。
- 当前命令/输出有凭据特征检查，但历史不具有对应的完整脱敏保证。用于私有会话前应明确发送范围，或改成任务摘要与指定片段的受控输入。

因此它适合单独试验一条可公开、成功、非交互而且输出很长的构建/测试命令，验证保留质量、归档恢复、Codeg 兼容性与总费用，再决定是否扩大使用。

## 其他值得知道的真实集成与易混淆项

| 项目 | 判断 |
|---|---|
| [Vercel AI SDK TypeSafe provider](https://github.com/vercel/ai/tree/main/packages/typesafe-ai) | 有真实 `/systemone` 调用；`evaluationModel` + `experimental_evaluate`，核查到 npm `@ai-sdk/typesafe-ai` 3.0.4。适合开发自己的应用；不是聊天模型或 MCP |
| [Effect TypeSafe provider](https://github.com/Effect-TS/effect/tree/main/packages/ai/typesafe) | 已有 DecisionModel 源码；npm latest 0.0.1 是发布设置占位包，不能直接认为可用。作者还明确了一些未验证的 API 行为 |
| [effect-agent/ai-decision](https://github.com/danieljvdm/effect-agent/tree/main/packages/ai-decision) | 用 Jev 做逐线程模型选择；仓库说明本地 TypeSafe 实现已迁到 Effect，旧包与当前源码不能混用 |
| [DevMortimer/pi-typesafe](https://github.com/DevMortimer/pi-typesafe) | Pi 专用扩展及独立库，真实官方 SDK 调用；批处理、预算和阈值校准值得参考。不是通用 MCP |
| [aoprisan/jev-ts-repl](https://github.com/aoprisan/jev-ts-repl) | 终端/Web 请求实验台；无 Key 会生成模拟答案，JSON 分支缺少普通 stderr 模拟提示，不适合作为自动化判断后端直接依赖 |
| [tacticocc/Jevbridge](https://github.com/tacticocc/Jevbridge) | MCP/ACP 原型，README 明列上游代理、session load/resume 等待办；auto 后端可退到 heuristic。不能当完整 Codeg agent |
| [0xNatoshi/jev-codex-router](https://github.com/0xNatoshi/jev-codex-router) | 仓库已 archived，依赖作者 macOS Router 链路；费用收益未复现，不优先搬到 home-studio |
| [官方 JS SDK](https://github.com/typesafe-ai/typesafe-sdk-js)、[Python SDK](https://github.com/typesafe-ai/typesafe-sdk-python)、[skills](https://github.com/typesafe-ai/skills) | 官方基础件，SDK 有真实 API；skill 是集成说明，不等于运行时 MCP |
| [官方 system-one-adapter-python](https://github.com/typesafe-ai/system-one-adapter-python) | 普通生成式模型模拟同一评价接口，用于对照；不是 Jev 权重自部署 |

## 对“能不能当智能体”的更新

可以作为智能体里的判断与动作选择模块。应用把环境转为状态，代码给出候选动作，Jev 选择或评分，执行器执行，再收集新状态。Mario、Foreman、搜索与审查工作流分别展示了这种分工。

这些项目并不能证明 Jev 单独能承担完整的自然语言规划、写代码、执行命令和开放式交互。对当前 Codeg，继续由现有编程模型负责生成与执行，让 Jev 处理范围明确的候选筛选、路由或辅助审查，更值得先测。

## 建议的下一步（尚未实施）

1. **默认先试现成 MCP：**核对依赖和凭据接入后，在 Codeg 一个新会话验证 `jkudish/jev-mcp` 的候选排序/分类工具；记录真实调用与返回。
2. **若核心痛点是文件上下文：**加入本地候选收集，让工具按指定范围检索、读取有限片段，交给 Jev 后仅返回必要原文、路径和行号。失败保留原检索流程。
3. **若核心痛点是长日志：**单独验证 jev-pruner wrapper，不把未验证的 hook/transcript 能力写成全自动接入。
4. 用 10 个实际开发任务对照：证据是否遗漏、结果是否可用、端到端时间、主模型与 Jev 合计费用、调用与回退是否真实发生。不能以 Jev 的 review/gate 分数代替测试或代码正确性的证据。

本报告更新的是接入建议；旧分析 `typesafe-codeg-integration-2026-09-19.md` 保留为当时记录。没有部署、注册 MCP、修改服务，也没有运行成本基准。

## Grok 原始报告与整合说明

[Grok 完整报告](./typesafe-jev-ecosystem-grok-2026-09-19.md) 保留原文。真实 Grok 委派任务为 `4b96555f-679e-4fae-9550-449f4579d46b`（Codeg 子会话 77），已完成。

- Grok 更倾向首版直接使用官方 SDK 自写适配器，理由是归档目标要求工具自己读片段。本文采纳这个数据流约束，并把“用现成 MCP 验证判断价值”和“实现少读文件的工作流”分为两步；不是声称现成 MCP 已满足全部要求。
- 原报告部分摘要写“现成 MCP 都不自己读仓库”。准确范围是本轮已检查的 jkudish、itsmostafa、burnigtm 等候选；不能推断所有未检查项目都没有这个能力。GitHub 代码搜索认证与 API 限流也限制了覆盖。
- 原报告将 jev-pruner 概括为 Claude/Codex hook。补充源码确认：Codex 路径是显式 wrapper + skill，hook 只记历史指针；详见上文固定 commit 的源码链接。
- 原报告应用表中的“不能用于 Codeg”，应理解为未发现可直接挂载的接入方式，不等于以后无法通过工具封装复用。本文另外核实了 jev-review 和 jev-search 的实际 SDK/HTTP 调用。
- 补充核查还覆盖 Vercel provider 源码、Effect/Pi 集成、REPL 模拟行为与 Router archived 状态；未把 awesome 列表数量当成已验证应用总数。

署名：codex（OpenAI）｜2026-09-19
