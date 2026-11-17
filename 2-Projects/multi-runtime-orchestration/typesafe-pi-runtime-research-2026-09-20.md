# Pi 等轻量运行时调用 Jev：已有实现与试用方向

日期：2026-09-20。范围：只读 GitHub 源码、npm 元数据与 TypeSafe 官方文档。未安装 Pi/扩展、未调用 Jev、未修改 Codeg，也未复现项目评测。

## 结论

**网上已有真实实现：既有 Pi 主模型可调用的 Jev 工具，也有 Pi 扩展在运行时事件中直接调用 Jev。** 后一种不要求主模型每次额外发出一个判断工具调用，也不需要 MCP。

现成方案通常是：Pi 管理工具与运行流程，主生成模型负责写代码/解释，Jev 处理有限范围的选择、评分和检查。Pi 的轻量不等于整个任务只付 Jev 的费用；这条云 API 路线不要求本机运行 GPU 模型。

## 1. pi-typesafe：最直接的现成入口

- [仓库](https://github.com/DevMortimer/pi-typesafe)；核查 commit `b822b8a0e4d729bd0db055a72581f21da686dd42`；npm 已发布 `pi-typesafe` 0.6.0，MIT。
- [extension.ts:67](https://github.com/DevMortimer/pi-typesafe/blob/b822b8a0e4d729bd0db055a72581f21da686dd42/src/extension.ts#L67) 用 `pi.registerTool` 注册 `typesafe_evaluate`；[client.ts:250](https://github.com/DevMortimer/pi-typesafe/blob/b822b8a0e4d729bd0db055a72581f21da686dd42/src/client.ts#L250) 真实调用官方 SDK `client.systemOne`。
- 支持 Choice/Score/Noul 批量判断；有 `/typesafe test`、`/typesafe playground`、状态和预算管理。终端测试/Playground 的结果不进入主模型上下文。
- 主模型工具默认未启用，通过 `/typesafe enable` 或显式 headless 配置启用。工具接收调用方提供的 state/questions，不自动读取全仓库。
- 作者安装入口为 `pi install npm:pi-typesafe`；package 要求 Node >=22.19.0、Pi >=0.85.1 <1。本轮没有执行这些命令。
- 适合分类、候选选择、按量表评分等小任务，也为其他 Pi 扩展提供独立的 TypeSafe 客户端库。

## 2. pi-warden：运行时直接调用 Jev

- [仓库](https://github.com/DevMortimer/pi-warden)；固定 commit `7a6d65cbf7d1992131789b3d6a75f85d6071b5dd`；package 0.29.3，依赖 `pi-typesafe ^0.6.0`。
- [extension.ts](https://github.com/DevMortimer/pi-warden/blob/7a6d65cbf7d1992131789b3d6a75f85d6071b5dd/src/extension.ts#L574) 监听 `tool_call`、`tool_result`、`agent_end` 等 Pi hook；[guard.ts:910](https://github.com/DevMortimer/pi-warden/blob/7a6d65cbf7d1992131789b3d6a75f85d6071b5dd/src/guard.ts#L910) 等实现真实 `ask(judge, request)`。
- 用于动作是否偏离任务、项目规则、反复失败、完成声明及工具输出保留策略。触发受配置、凭据、预算和具体事件条件控制，并非每个事件都调用。
- 这是运行时扩展直接发 API 请求的实例；主模型继续承担原来的编程任务。
- 没有 Key 时使用离线规则或保留原输出，不应把它误认为 Jev 在线工作。作者维护的 benchmark 没有在本轮复现。

## 3. pi-jev-context：主模型读到之前筛选工具输出

- [仓库](https://github.com/Nyarlathoteppppp/pi-jev-context)；固定 commit `bfda6c806ce3ff49aac260e70848642fefec078f`。
- [Jev client](https://github.com/Nyarlathoteppppp/pi-jev-context/blob/bfda6c806ce3ff49aac260e70848642fefec078f/src/jev.ts#L145) 真实 POST TypeSafe System One，也支持显式使用其他传输。
- [tool_result hook](https://github.com/Nyarlathoteppppp/pi-jev-context/blob/bfda6c806ce3ff49aac260e70848642fefec078f/src/index.ts#L197) 在新工具输出交给主模型前判断可省略块；代码保留选中的原文，不让 Jev 生成摘要。
- 默认 shadow，只判断和记录；on 模式才替换内容。旧历史裁剪仍只观察，`context` hook 不修改旧消息。
- 保存 hook 收到的原始输出，提供 `context_recall` 分页恢复；无 Key、错误或超时保留原结果。Jev 请求包含相关输出、请求及部分近期对话。
- 作者真实会话回放报告了符合条件输出 token 减少19%，43次裁剪中1次隐藏后来需要的信息；这些不是完整任务总费用或成功率结果。本轮未复现，作者也把完整任务A/B列为后续工作。

该项目为前期“少让主模型读无关内容”的目标提供了更直接的运行时接法；仍需测遗漏、延迟、恢复成本与总费用。

## 4. 其他轻量运行时：证据要分级

- [TypeSafe 官方 Skill suggestion cookbook](https://docs.typesafe.ai/cookbooks/skill_suggestion)：基于 Hermes 的182项技能目录及提示结构，先由 Jev 排序，再复看前三项，把建议交给生成模型。代码包含独立评测 harness；这支持“Jev给智能体选技能”的模式，不能说完整Hermes运行时已经默认开启这项能力。官方指标未在本轮复现。
- [andyholst/hermes-typesafe-jev](https://github.com/andyholst/hermes-typesafe-jev) 当前核查树只有三份Markdown，没有执行实现。它对Hermes工具和压缩收益的说明只作为进一步检索线索。
- GitHub还能检索到多个Pi路由、审批和压缩项目。本报告不把搜索命中总数当作已核验项目数量。

## 对当前 Codeg 的建议

如果只是让现有编程智能体按需调用 Jev，上轮确认的官方 Skill 路线仍可直接试。如果目标是把判断稳定嵌入工具执行和结果处理，Pi 原生扩展值得单独试点。

推荐从 `pi-typesafe` 验证API调用与实际任务开始；需要长日志优化时，选择一个输出处理扩展先观察，再比较真实任务效果。不要同时堆多个重叠的输出裁剪器，避免难以判断损失与收益来源。

正式接入前还要核对 Codeg 启动的 Pi 版本、扩展加载和会话行为；本轮未证明当前 Codeg/Pi 链路已跑通。以上项目仍需要主生成模型，不能据此认为“Pi + Jev”已独立提供完整的开放式编程智能体。

署名：codex（OpenAI）｜2026-09-20
