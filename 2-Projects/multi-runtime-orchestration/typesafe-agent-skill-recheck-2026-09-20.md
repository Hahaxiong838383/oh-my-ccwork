# TypeSafe 官方 Agent Skill：运行时用法复核与建议更正

日期：2026-09-20。用户指出官方已有可直接给运行时使用的 Agent Skill，本轮重新读取官方文档、SKILL.md 和完整仓库结构，纠正此前接入建议。

## 结论

**用户理解正确：官方 Skill 可以直接安装给支持技能的编程智能体，由智能体在工作会话中依照技能指引调用 TypeSafe。MCP 不是使用 Jev 的前提。**

此前把它概括为“只当写作说明书”，并优先讨论自写/第三方 MCP，低估了现有运行时通过终端与代码执行工具使用 SDK/API 的能力。当前建议更新为：先使用官方 Skill 验证真实任务；重复流程需要稳定参数、复用和用量管理时，再判断是否封装脚本或 MCP。

## 官方证据

- [Agent skill 文档](https://docs.typesafe.ai/agent-skill)直接称其为 **“Drop-in skill for Claude Code, Codex, and other agent environments.”**
- 文档不仅提供探索项目的示例，还明确提供以下运行实验的提示词：

  > Using the TypeSafe skill, run some experiments using the TypeSafe API key that I've exported to `TYPESAFE_API_KEY`. Propose changes based on the most promising results.

- [官方 SKILL.md](https://github.com/typesafe-ai/skills/blob/65a39f393687675ce170e6094757de20370365b9/skills/typesafe-ai/SKILL.md)指导读取实时文档、选择判断原语、构造状态、检索候选、组合调用和验证结果；对明确任务要求选择模式并构建，不必停在头脑风暴。
- 固定仓库 commit：`65a39f393687675ce170e6094757de20370365b9`。完整结构为 Claude marketplace/plugin 清单、README、LICENSE、SKILL.md 及 skill LICENSE，共六个文件。没有执行脚本、SDK 实现、MCP 或 hook。

## “直接给运行时使用”的准确含义

运行时加载 Skill → 主智能体按指令设计调用 → 用已有终端/代码执行工具运行 SDK 或 HTTP 请求 → Jev 返回判断 → 主智能体继续任务。

这是可实际执行的使用路线，包含按任务写小脚本和运行 API 实验。安装 Skill 不会自动提供凭据、注册新的 MCP 工具、替换主模型，或强制所有会话每轮调用 Jev；这些都不是官方 Skill 声称提供的机制。

## 官方安装方式（本轮仅核查，未执行）

- Claude Code：`claude plugin marketplace add typesafe-ai/skills`，然后 `claude plugin install typesafe@typesafe-ai`。
- 其他 agent：`npx skills add typesafe-ai/skills --skill typesafe-ai`，安装时选运行时；默认项目级，`-g` 为全局。
- 官方也支持手动复制完整 skill 目录，要求只选一种方式避免重复安装。
- 使用时点名“use the TypeSafe skill”；Claude plugin 还提供 `/typesafe:typesafe-ai`。

## 对 home-studio Codeg 的更新建议

1. 首先让 Codeg 背后的主用运行时能够加载官方 Skill；验证技能发现路径，不把“Codeg 原生插件”和“底层运行时技能”混为一谈。官方没有单独声明 Codeg 原生集成。
2. 没有 API 调用时，也可让 agent 使用 Skill 分析项目适用场景；需要真实调用时，由运行时通过已配置凭据和 SDK/HTTP 执行。
3. 若目标是少读文件，可由运行时写脚本直接检索、读取限定片段、调用 Jev，只输出筛选后的正文与出处；这条数据流不要求先有 MCP。主模型先读完全文再筛选的成本限制仍然成立。
4. 先验证一个真实任务的判断质量、时间和总费用；反复使用的模式再固定成脚本、技能辅助资源或 MCP。

本更正优先于先前报告中的“Skill 仅是写作参考”和“MCP 优先”建议；保留早期报告及 Grok 原文作为调研历史。本轮未安装 Skill、读凭据、调用付费 API 或改动 Codeg。

署名：codex（OpenAI）｜2026-09-20
