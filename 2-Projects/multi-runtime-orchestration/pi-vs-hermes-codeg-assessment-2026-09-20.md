# Pi 与 Hermes：当前 Codeg 场景的选型比较

日期：2026-09-20；执行：codex（OpenAI）。只读源码与文档，未安装、调用模型或改运行配置。

## 推荐结论

**针对 home-studio 现有 Codeg＋共享记忆/MCP＋多引擎协作，新增试点优先 Hermes；Pi 保留为定制轻量编程运行时的候选。** 这是接入适配和预期投入产出判断，不是实测认定 Hermes 故障更少或模型费更低。无需为了 Jev 替换已有主力引擎。

本轮补齐关键证据：与此前实机版本对应的 Codeg **v0.30.10**，固定提交 `1121ba27a9176774056a9378a8c19635e4cd3d8a`，源码已明确支持两者；“Codeg 是否有接入路径”可以确认，“本机完整运行链路已跑通”仍未确认。

## 影响本用户选择的差别

| 维度 | Pi | Hermes | 本场景判断 |
|---|---|---|---|
| Codeg 启动通路 | `pi-acp@0.0.33` → `pi --mode rpc` | `hermes acp`，管理安装入口为社区 npm bridge `hermes-agent@0.21.3`，PATH 官方安装优先 | 两者已有适配 |
| 复用现有 MCP | Pi 核心无原生 MCP，当前 ACP 适配器丢弃传入配置；另装扩展才可使用 | 原生读取 config.yaml 的 mcp_servers，Codeg 可管理 | Hermes 少一层补接 |
| Codeg 委派/反馈工具 | Codeg 明确跳过 Pi 的内置 codeg-mcp 注入 | Hermes 不被此门控排除 | Hermes 更符合现有协作体系，仍需验收 |
| Jev 技能推荐 | 已核项目主要为判断工具、监督和输出处理 | 已有官方目录收录的 typesafe-skill-router | 技能推荐试点偏 Hermes |
| Jev 新工具输出筛选 | pi-jev-context 有实际 hook、原文回查 | hermes-jev 有上下文治理，但不是同一策略 | 特定输出筛选试验可选 Pi |
| 自定义运行时 | 官方 SDK、RPC、事件扩展；核心默认 read/write/edit/bash | 官方 ACP、插件/hook、可选 HTTP API，内置组件更多 | 自建流程时 Pi 更值得考虑 |
| 记忆与长期助手 | 更多依靠现有外围系统或扩展拼接 | 有内置持久记忆、历史检索、gateway/cron/多入口 | Hermes 功能较全，但与 mycc 有重叠 |
| 总费用和可靠性 | 未做本机同任务 A/B | 未做本机同任务 A/B | 暂无量化赢家 |

### MCP 差异的源码依据

Codeg `registry.rs` L1883–1908 指定 Pi 适配器；`commands/mcp.rs` L3245–3264 对 Pi 返回空服务器表，Hermes 则读取原生配置。`acp/connection.rs` L4554–4565 的 `agent_delivers_wire_mcp` 明确排除 Pi，L5707 据此跳过 codeg-mcp 注入。这直接关系到现有共享记忆、交接和协作工具的复用。

**Pi 并非完全不能用 MCP。** 同版 `commands/mcp.rs` L2619 起已支持扫描第三方扩展的 mcp.json，保留已有分配并支持更新/移除；但未提供普通新增分配入口，也不会把它变成 ACP 转发。这条扩展路线需要另外安装、配置和验证。

Hermes 内置记忆不会自动读取 mycc 共享记忆。Hermes 的 cron、消息投递在 ACP 工具集中被排除，必须另启并配置 gateway 才能获得对应收益；不能把完整产品能力全部计入只用 Codeg 的回报。

## 怎样理解“更靠谱”和“收益更高”

- 就**当前 Codeg 能力复用和接线完整程度**而言，Hermes 更有依据优先试。它组件更多，不意味着维护绝对更简单。
- 就**定制编程循环和事件处理**而言，Pi 的 SDK/RPC 有明确价值；如果专门验证 Jev 的长工具输出筛选，Pi 可单独试验。
- 就**Jev 插件质量**而言，两边都不能当作成熟保证。Pi 有实际实现和已发布包；Hermes 有目录审阅与 SHA 固定。发行机制不等于任务质量验证。
- Pi 输出筛选作者自报的 19% 是符合条件输出的局部 token 降幅，不是整项任务降费；Hermes 某套长历史压缩负面评测也不能用来推断整个运行时不可靠。
- 两者都还需要主生成模型。总收益要比较任务成功率、主模型＋Jev 总费用、补读/返工、端到端耗时和维护负担。

建议下一阶段只增加一个 Hermes 试点，先验证 Codeg 会话、共享记忆 MCP、协作工具，再开启技能推荐；保留原主力引擎。用同一主模型和同一批真实中文任务对照 Jev 开/关，未验证前不默认开启历史裁剪。本轮未执行该试点。

## 可复查来源

- [Codeg v0.30.10 Hermes 注册](https://github.com/xintaofei/codeg/blob/1121ba27a9176774056a9378a8c19635e4cd3d8a/src-tauri/src/acp/registry.rs#L1675)
- [Codeg v0.30.10 Pi 注册](https://github.com/xintaofei/codeg/blob/1121ba27a9176774056a9378a8c19635e4cd3d8a/src-tauri/src/acp/registry.rs#L1883)
- [Codeg MCP 路径及 Pi 扩展边界](https://github.com/xintaofei/codeg/blob/1121ba27a9176774056a9378a8c19635e4cd3d8a/src-tauri/src/commands/mcp.rs#L2619)
- [Codeg 排除 Pi 的 MCP 注入](https://github.com/xintaofei/codeg/blob/1121ba27a9176774056a9378a8c19635e4cd3d8a/src-tauri/src/acp/connection.rs#L4554)
- [Pi 官方 SDK](https://github.com/badlogic/pi-mono/blob/d1230ea2000d876b479a69b8b061f9d670f262f5/packages/coding-agent/docs/sdk.md) 与 [设计范围](https://github.com/badlogic/pi-mono/blob/d1230ea2000d876b479a69b8b061f9d670f262f5/packages/coding-agent/README.md#philosophy)
- [Hermes 官方 ACP 能力边界](https://github.com/NousResearch/hermes-agent/blob/b5251aa44c7476a8195a77bb60c1b3a9458664ba/website/docs/user-guide/features/acp.md#L26)
- Jev 插件固定版本和评测来源：同目录 `typesafe-pi-runtime-research-2026-09-20.md`、`typesafe-hermes-runtime-research-2026-09-20.md`。
