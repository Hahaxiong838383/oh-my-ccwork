# TypeSafe / Jev 接入 Hermes：官方文档与源码核查

日期：2026-09-20；执行：codex（OpenAI）。
范围：官方 cookbook、Hermes 官方目录及评测、两个社区插件源码。未安装插件、执行第三方代码、读取凭据、调用模型或修改 Codeg；本报告不代表本机运行验收。

## 结论

**Hermes 已有官方插件目录收录、可以按名称安装的 Jev 社区插件。** 此前只核到 cookbook 或文档仓的认识不完整。本轮既确认了真实 API 调用，也确认了运行时 hook。

这里的“官方目录收录”不等于 Nous 官方维护、默认内置或已启用。目录明确标记 `tier: community`；主生成模型继续负责规划、写作、工具执行，Jev 承担判断、排序或检查。

对当前使用场景，若选择试 Hermes，优先小范围验证自动 Skill 推荐；不建议因单次 Jev 调用便宜就替换整段历史压缩。Codeg 与 Hermes 的本机联调仍未验收。

## 官方目录里具体有什么

Hermes 官方仓库本轮固定版本：`b5251aa44c7476a8195a77bb60c1b3a9458664ba`。

| 插件名 | 社区仓库 | 已核实范围 |
|---|---|---|
| `typesafe-skill-router` | `DECRUX9812/typesafe-skill-router` | 主模型调用前推荐技能；本轮核查实现 |
| `hermes-jev` | `keeltrace/hermes-jev` | 8 个工具、7 种 hook、异步检查和可选上下文治理；本轮核查实现 |
| `jev-typesafe` | `ajensenwaud/hermes-jev-plugin` | 目录声明 evaluate/check/route/score；本轮仅核目录 |
| `jev` | `ourines/hermes-jev` | 目录声明显式判断工具；本轮仅核目录 |

来源：[官方插件目录](https://github.com/NousResearch/hermes-agent/tree/b5251aa44c7476a8195a77bb60c1b3a9458664ba/plugin-catalog)、[安装说明](https://github.com/NousResearch/hermes-agent/blob/b5251aa44c7476a8195a77bb60c1b3a9458664ba/website/docs/user-guide/features/plugin-catalog.md)。安装固定目录指定的 SHA；安装之后仍需启用。

## 最贴近官方用法：typesafe-skill-router

固定源码：`e6cdac26f9ed588b4a94b8a2f7f9f026e1b9faf3`，与官方目录 pin 一致。

实际流程：当前用户请求 → 读取 Hermes 已安装技能目录 → Jev 粗排 → 前 3 个候选复核 → 返回 0 或 1 个技能推荐 → 主模型决定是否加载、执行。

- 在 `pre_llm_call` 注册，真正发生在主模型调用前；无需主模型每轮先调用判断工具。
- roster 来自实际 `<Hermes home>/skills/**/SKILL.md`，不是 cookbook 的固定 182 个技能附件。
- 客户端真正向 `https://api.typesafe.ai/v1/systemone` 发 HTTP POST，使用环境中的 API Key。
- 发送当前请求、技能描述，以及复核候选的部分正文；`recent_context` 默认空。当前请求本身若包含粘贴材料，这些材料也属于发送内容。
- 推荐写入用户消息的 `<skill_relevance>` 块；主模型仍可忽略。没有删除原完整技能索引，不能承诺节省其首次输入 token。
- 默认业务开关 `enabled=false`；插件启用和路由功能开启是两步。超时等异常返回 None，让原流程继续；超长请求、slash command、多模态消息等会跳过。
- 要求 Hermes >=0.21，Python 标准库实现。作者的 4 条使用日志同时出现误荐与漏荐，尚不足以证明稳定成功率；费用估算不作为官方价格引用。

安装路径已由官方文档和插件源码确认，但本轮没有执行：

```bash
hermes plugins install typesafe-skill-router
hermes plugins enable typesafe-skill-router
hermes typesafe-skill-router on
```

运行还需要安全配置 `TYPESAFE_API_KEY`，已有 Hermes 进程需重新加载插件。上述命令不是“已完成部署”的记录。

证据：[hook 注册](https://github.com/DECRUX9812/typesafe-skill-router/blob/e6cdac26f9ed588b4a94b8a2f7f9f026e1b9faf3/__init__.py#L395)、[HTTP 客户端](https://github.com/DECRUX9812/typesafe-skill-router/blob/e6cdac26f9ed588b4a94b8a2f7f9f026e1b9faf3/typesafe_router/client.py#L265)、[实际技能目录读取](https://github.com/DECRUX9812/typesafe-skill-router/blob/e6cdac26f9ed588b4a94b8a2f7f9f026e1b9faf3/typesafe_router/roster.py#L119)。

## hermes-jev：更广的运行时插件

官方目录固定版本：`92bd505f48338ec60bd31eb5fa0175d63afbaee1`。本轮另审计 main `f9cdeb11b630a82b9ed78f73735e89c75e9a62f7`；关键四文件 plugin.yaml、根 __init__.py、context_engine.py、client.py 与目录 pin 逐字一致。

- 提供 `jev_decide/rank/verify/assess/context_curate/context_rehydrate/stats/nervous_event` 共 8 个工具。
- 注册 `pre_tool_call/post_tool_call/pre_llm_call/transform_tool_result/pre_verify/post_llm_call/on_session_end` 共 7 种 hook，存在真正的后台异步判断。
- 可调用 TypeSafe API 或 OpenRouter Decisions；没有 Key 会报错，核查路径未发现自动 mock 成功回退。
- 默认 `nervous_enabled=true`、`nervous_mode=correct_next`；只有两项 context 模式默认 shadow，旧同步 gate 默认 off。**不能把整个插件描述为默认只观察。**
- 官方目录特别说明：默认开启的逐轮检查会发送当轮请求和经处理的工具结果预览，并消耗对应 API 额度。
- `select_context()` 明确 no-op、直接返回 None；上下文治理发生在明确压缩边界，并非每次主模型调用前重裁全部历史。
- 作者 live notes 的一次 4 调用记录里，curation 保留全部 4 项，零缩减；延长的 109 次调用记录未触发自动 shadow 压缩，不能支持“自动节省 75%”的说法。

证据：[官方条目](https://github.com/NousResearch/hermes-agent/blob/b5251aa44c7476a8195a77bb60c1b3a9458664ba/plugin-catalog/hermes-jev.yaml)、[真实注册](https://github.com/keeltrace/hermes-jev/blob/92bd505f48338ec60bd31eb5fa0175d63afbaee1/__init__.py)、[压缩边界](https://github.com/keeltrace/hermes-jev/blob/92bd505f48338ec60bd31eb5fa0175d63afbaee1/hermes_jev/context_engine.py#L468)、[作者运行记录](https://github.com/keeltrace/hermes-jev/blob/f9cdeb11b630a82b9ed78f73735e89c75e9a62f7/docs/LIVE_TEST_NOTES_2026-09-17.md)。

## TypeSafe 官方提到 Hermes，具体指什么

[官方 Skill Suggestion cookbook](https://docs.typesafe.ai/cookbooks/skill_suggestion) 复用 Hermes 的 182 个技能、提示词与工具描述；展示代码直接调用 Anthropic Haiku 4.5，配合 Jev 1.12，检查首次回复选了哪个 `skill_view`。

它没有启动完整 Hermes，也没有执行所选技能的后续任务循环。此结论只针对该页，不否定上面的可安装插件。

官方自报错误加载率 16.8%→7.3%，无匹配却加载率 9.8%→4.0%；这是指定数据和模型的首次技能选择结果，不是本次复现或当前 Hermes 的端到端成功率。它保留原完整索引，只追加推荐。

页面声称固定 Hermes commit，但未给 SHA；所需 roster、请求集和缓存没有正文直接下载链接。匿名可下载的 cooksafe 0.1.2 wheel 只含辅助代码，未包含这些数据，不能称为已经完整复现实验。

## 官方仓库的长历史压缩评测：不支持直接替换

[Nous 仓库 2026-09-19 scorecard](https://github.com/NousResearch/hermes-agent/blob/b5251aa44c7476a8195a77bb60c1b3a9458664ba/evals/compaction/results/SCORECARD-2026-09-19-jev.md) 测的是 `fast-jev-compaction` 策略的 Python 移植：3 段真实长会话，各 15 个召回问题；第 4 段无法适配输入上限，未评分。

| 该报告中的方案 | 召回率 | 保留上下文 | 单次压缩费用 / 耗时 |
|---|---:|---:|---:|
| Hermes 现有摘要＋session_search 恢复 | 78.9% | 55K tokens | $0.061 / 36.9 秒 |
| 被测 Jev 默认策略 | 75.5% | 115K tokens | $0.007 / 1.4 秒 |

单次压缩便宜、快，但保留上下文更多，后续每轮成本及缓存破坏抵消收益。报告明确建议不采用该 Jev 压缩方案及其保留规则。

这是作者发布的评测，本轮未独立复现；不是对 `keeltrace/hermes-jev` 同版本的独立 A/B，也不是对所有 Jev 用法的否定。不能拿来否定技能路由或直接套到 Pi 新工具输出筛选插件。

## 对 home-studio / Codeg 的建议

1. 当前高频工作流仍可先用官方 TypeSafe Skill，让已有运行时按需调用 API；这一建议不因 Hermes 有插件而改变。
2. 若要验证“运行时自动调用 Jev”，Hermes 的 `typesafe-skill-router` 已有现成接入点，适合先对真实中文任务测推荐正确率、漏荐、额外延迟和总费用。
3. 通过后再考虑 `hermes-jev` 的判断和监督功能，逐项开启、记录真实调用；不直接拿它替换长会话压缩。
4. 不能把 Hermes 插件直接当作 Codeg、Codex 或 Grok 插件安装。Codeg→Hermes 的启动、协议和会话链路需单独验证；本轮尚未确认该链路。

本轮已核查源码和文档并更新共享记忆；未安装、联调、commit 或 push。前轮 Pi 研究见同目录 `typesafe-pi-runtime-research-2026-09-20.md`。
