# TypeSafe Jev / System One 可复用项目调研

- 调研身份：Grok（xAI），独立只读研究
- 日期：2026-09-19
- 对照背景：`/home/hahaxiong83/mycc/2-Projects/multi-runtime-orchestration/typesafe-codeg-integration-2026-09-19.md`
- 目标机：hahaxiong-home-studio，Codeg 0.30.10，现有 Codex/Grok/Claude 的 mycc stdio MCP
- 方法边界：**静态抓取与源码阅读，未经运行任何第三方项目，未调用 TypeSafe 付费 API，未改 Codeg/引擎配置**
- 证据目录：`/tmp/typesafe-jev-research-grok/`
- 查询路径与限制：`/tmp/typesafe-jev-research-grok/00-query-log.md`

证据标签：`已验证` = 本轮抓到的原始页面/仓库/包元数据/源码；`本轮观察` = 对已验证材料的归纳；`转述` = 项目自述、未运行；`推断` = 结合本机 Codeg/mycc 现状的判断；`未知` = 本次检索未覆盖。

---

## 0. 先回答用户要的决策

**截至 2026-09-19，Jev 已有可复用官方 SDK、官方 Agent skill、官方 cookbooks，以及大量第三方 MCP。没有发现官方运行时 MCP。** `已验证`

对 Codeg 接入路径：

| 选项 | 是否发现现成物 | 是否适合直接接到 home-studio Codeg |
|---|---|---|
| 直接装官方 MCP | 本次检索范围内**未发现**官方 MCP 仓库或官方文档页 | 否 |
| 直接装第三方 MCP | **有**，且部分源码确实调用 `POST /v1/systemone` 或官方 SDK | **不建议作为首版默认**。它们几乎都要求主智能体把候选正文当作参数传入，解决不了归档方案里“主模型先读完全文再筛选”的成本问题 |
| 基于现成 MCP 大改 | 最近 48h 内出现大量同名/仿写仓库，接口和 npm 包名已冲突 | 可参考问题设计，不宜当稳定上游去 fork 进生产配置 |
| 复用官方 SDK，自己写小 stdio 适配器 | 官方 Python/JS SDK 已发布；现有 mycc MCP hub 是 Node stdio | **推荐**。与归档方案一致 |

官方 **Agent skill ≠ 运行时 MCP**。前者是教编码智能体如何写 TypeSafe 调用的说明文件；装上它不会在 Codeg 里出现 `typesafe_*` 工具。`已验证`

Jev 不是生成式大模型，也不是完整 Agent。它只对给定 `state` 回答 Choice / Score / Noul。代码负责检索、截断、排序、回退和执行。`已验证`

---

## 1. 官方组织：GitHub `typesafe-ai`

组织页 `https://github.com/typesafe-ai`：`type=Organization`，`public_repos=10`。`已验证`（GitHub REST，未认证，2026-09-19）

| 仓库 | stars（本轮 API） | 最近 push | 许可证 | 与 Jev 关系 |
|---|---:|---|---|---|
| [typesafe-ai/skills](https://github.com/typesafe-ai/skills) | 425 | 2026-09-12 | MIT | **官方 Agent skill**，不是 MCP |
| [typesafe-ai/typesafe-sdk-js](https://github.com/typesafe-ai/typesafe-sdk-js) | 154 | 2026-09-15 | MIT | **官方 JS/TS SDK** |
| [typesafe-ai/system-one-adapter-python](https://github.com/typesafe-ai/system-one-adapter-python) | 147 | 2026-09-18 | MIT | 官方 `TypeSafeClient` **替身**，后端走 LLM，不是 Jev |
| [typesafe-ai/typesafe-sdk-python](https://github.com/typesafe-ai/typesafe-sdk-python) | 109 | 2026-09-18 | MIT | **官方 Python SDK** |
| [typesafe-ai/daggerverse](https://github.com/typesafe-ai/daggerverse) | 10 | 2026-09-09 | Apache-2.0 | 公司内部 Dagger CI 模块，README 无 Jev API |
| [typesafe-ai/Overwatch](https://github.com/typesafe-ai/Overwatch) | 2 | 2026-09-03 | 未声明 | SkyPilot/W&B 资源面板，不是 Jev 客户端 |
| [typesafe-ai/typesafe-ai.github.io](https://github.com/typesafe-ai/typesafe-ai.github.io) | 1 | 2026-06-04 | 无 LICENSE | 静态页 |
| [typesafe-ai/LLaDA](https://github.com/typesafe-ai/LLaDA) | 4 | 2025-06-17 | MIT | fork，扩散语言模型论文实现 |
| [typesafe-ai/vllm](https://github.com/typesafe-ai/vllm) | 1 | 2025-05-23 | Apache-2.0 | fork |
| [typesafe-ai/pulumi-clickhouse](https://github.com/typesafe-ai/pulumi-clickhouse) | 1 | 2026-07-08 | Apache-2.0 | fork |

`org:typesafe-ai MCP` issue 搜索：`total_count=0`。`已验证`（未认证 search/issues）

**本轮观察：** 官方公开面就是 SDK + skill + 对照用 LLM adapter + 文档站。没有名为 mcp / server / connector 的官方仓库。

---

## 2. 官方 HTTP 与模型（接入时要用的真值）

官方 API：`POST https://api.typesafe.ai/v1/systemone`，Bearer key。`已验证`（`docs.typesafe.ai/api.md`）

官方模型页（抓取当日）：

- 版本 ID：`jev-1.13.0`
- 别名：`jev-latest` → `jev-1.13.0`；`jev-preview` 当前也指向同一版本
- 价格：每百万输入 token **$0.042**，输出免费
- 上下文：每请求 64k；`state` + 最长 question 32k
- 输入：仅文本
- 语言：英语为主，含中文在内的其他语言准确率较弱，需自测
- 官方 JS SDK 默认模型就是 `jev-latest`：`typesafe-sdk-js/src/client.ts:41-42`

产品博客 [Introducing System One Models & Jev](https://typesafe.ai/blog/introducing-system-one-models-and-jev) HTML 含 `Published Sep 18, 2026`。`已验证`

官方评测站：[evals.typesafe.ai](https://evals.typesafe.ai/) 可打开。`已验证`（抓到页面，未逐条复现评测数字）

---

## 3. 官方 SDK（可直接复用）

### 3.1 Python：`typesafe-sdk` / import `typesafe_sdk`

| 项 | 内容 |
|---|---|
| 仓库 | https://github.com/typesafe-ai/typesafe-sdk-python |
| 文档 | https://docs.typesafe.ai/sdk/python |
| PyPI | `typesafe-sdk==0.7.0`，wheel 上传时间 2026-09-18T09:12:29Z |
| 许可证 | MIT |
| 依赖 | `httpx2`、`pydantic`、`tenacity` 等；Python ≥3.10 |
| 调用 | `TypeSafeClient.system_one(...)` |
| 端点常量 | `src/typesafe_sdk/_core/constants.py:5` → `SYSTEM_ONE_PATH = "/v1/systemone"` |
| 请求构造 | `src/typesafe_sdk/_core/endpoints.py:17-34` → `prepare_system_one` POST 该路径 |
| 最近提交 | 2026-09-18 `Release v0.7.0`（bot） |

README 示例用 `Choice` 对票据分类。`已验证`

对 Codeg：现有 mycc MCP 脚本是 **Node `.mjs`**，Python SDK 不是零成本插入；若坚持 Python，需要新的 Python stdio MCP 进程。`推断`

### 3.2 JavaScript/TypeScript：`@typesafe-ai/sdk`

| 项 | 内容 |
|---|---|
| 仓库 | https://github.com/typesafe-ai/typesafe-sdk-js |
| 文档 | https://docs.typesafe.ai/sdk/javascript |
| npm | `@typesafe-ai/sdk@0.6.0`，发布时间 2026-09-15T18:17:19Z |
| 许可证 | MIT |
| 引擎 | Node ≥20 |
| 默认 | `DEFAULT_BASE_URL = "https://api.typesafe.ai"`；`DEFAULT_MODEL = "jev-latest"`（`src/client.ts:41-42`） |
| 调用 | `client.systemOne(...)` → `POST /v1/systemone`（`src/client.ts:311-321`） |
| 示例 | `examples/demo.ts` 同时演示 noul/choice/score |
| 最近提交 | 2026-09-15 `Release v0.6.0` |

对 Codeg：**与现有 `probe-server.mjs` / `memory-server.mjs` / `handoff-server.mjs` 同栈**，是自己写小适配器时最省事的官方库。`推断`

### 3.3 官方 LLM 替身：`system-one-adapter`

- 仓库：https://github.com/typesafe-ai/system-one-adapter-python
- PyPI：`system-one-adapter==0.2.0`（2026-09-18）
- 用途：同一套 `system_one(state, questions)` 接口，后端换成 OpenAI/Anthropic。用于对照成本和智力，**不是 Jev 生产路径**。
- 依赖：`typesafe-sdk>=0.7.0`

### 3.4 第三方语言 SDK（非官方，但有真实调用面）

| 项目 | 归属 | 包 | 说明 |
|---|---|---|---|
| [douglance/typesafe-sdk-rs](https://github.com/douglance/typesafe-sdk-rs) | 第三方 | crates 拆成 `typesafe-sdk-client` 等 0.6 | README 有 `client.system_one`；配套 CLI 是 jevon |
| [codeitlikemiley/typesafe-sdk-rust](https://github.com/codeitlikemiley/typesafe-sdk-rust) | 第三方 | crates.io `typesafe-sdk` 0.1.2（2026-09-17，downloads=43） | 同名 crate，**不要和官方 Python 包或 douglance 套件混为一谈** |
| Vercel AI SDK | [vercel/ai `packages/typesafe-ai`](https://github.com/vercel/ai) | npm `@ai-sdk/typesafe-ai@3.0.4`（2026-09-18，Apache-2.0） | `experimental_evaluate` + `typeSafeAi.evaluationModel('jev-latest')`；env 是 `TYPESAFE_AI_API_KEY`（注意不是 `TYPESAFE_API_KEY`）；Noul 在此映射为 `boolean` |

Vercel provider **不是 MCP**，也不是 Codeg 现成插件。若将来在 Node 服务里做判断，它是另一条 SDK 路径。`已验证` README；**未经运行**。

---

## 4. 官方 Agent skill（必须和 MCP 分开）

### 4.1 官方 skill 仓库

- URL：https://github.com/typesafe-ai/skills
- 文档：https://docs.typesafe.ai/agent-skill
- 内容只有一份 skill：`skills/typesafe-ai/SKILL.md`
- Claude 插件清单：`.claude-plugin/plugin.json` 版本 **0.5.7**，最近 release 2026-09-12
- 安装（官方文档原文）：
  - Claude Code：`claude plugin marketplace add typesafe-ai/skills` 然后 `claude plugin install typesafe@typesafe-ai`
  - 其他 agent：`npx skills add typesafe-ai/skills --skill typesafe-ai`
- 许可证：MIT

SKILL.md 开头就写：读 live docs，按 cookbook 拆判断，**代码拥有工作流，模型只给 typed judgment**。它指导智能体去**编写** TypeSafe 调用，不注册运行时工具。`已验证`

官方 `llms.txt` 全文检索 `mcp` / `model context protocol`：**0 次**。`已验证`

### 4.2 社区 skill（同样不是 MCP）

- [dbreunig/building-with-jev-skill](https://github.com/dbreunig/building-with-jev-skill)（本轮 API 曾见 109 stars，push 2026-09-17）
- README：写/改进调用 Jev 的程序；目标 `jev-1.13`
- 安装：Claude plugin 或 `npx skills add dbreunig/building-with-jev-skill`
- 对 Codeg：最多当写作说明书，不能替代 stdio MCP

---

## 5. 官方 cookbooks（模式可复用，不是可安装服务）

官方索引：https://docs.typesafe.ai/llms.txt  
多数 cookbook 安装行写：

```bash
pip install ... "typesafe-sdk>=0.5.7" cooksafe --extra-index-url https://pypi.typesafe.ai/
```

本次未认证访问 `https://pypi.typesafe.ai/` 与 `/simple/` 返回 **404**；PyPI 公共索引无 `cooksafe`。因此 **cookbook 可运行性只核实到文档正文，未核实 `cooksafe` 包能否安装**。`已验证`/`未知`

与归档方案最相关的三份：

| Cookbook | URL | 实际模式 | 对 Codeg 的启发 |
|---|---|---|---|
| Classifying RAG passages | https://docs.typesafe.ai/cookbooks/classifying_rag_passages | 先用确定性检索取 top-N，再对每段发一组 Noul，**代码**决定保留/冲突/丢弃 | **首版筛选的正典**。数字来自文档自述 `jev-1.12` + `claude-sonnet-5`，日期 2026-08-27，未复现 |
| Line-by-line search | https://docs.typesafe.ai/cookbooks/semantic_find | 给每行 ID，一次 Choice 排全部 ID，另加 Noul 问“文档里有没有答案” | 对应“候选片段筛选 + 全部无关” |
| Skill suggestion | https://docs.typesafe.ai/cookbooks/skill_suggestion | 两阶段：先对 182 个技能短描述排序并判断要不要技能，再精读 top3，允许全拒 | 后续技能推荐；不是 MCP |

**转述/未经运行：** cookbook 里的准确率表、费用倍数都是文档数字。

官方文档还覆盖 function calling、citation check、LLM guardrails、rerank 等。它们证明 Jev 适合做**有界判断**，不适合做生成。

---

## 6. 第三方 MCP：有，而且有源码级真接入

GitHub 仓库搜索 `typesafe MCP jev`：`total_count=62`（未认证 search，2026-09-19）。多数创建于 **2026-09-16 至 2026-09-19**。`已验证`

下面只详写**源码确认调用了 Jev/System One**、且和 Codeg 最相关的项目。README 里出现 “Jev” 但没核对到调用代码的，不当成已接入。

### 6.1 `itsmostafa/typesafe-mcp` — 最像“装上就能给 Codex 用”的通用 MCP

| 项 | 内容 |
|---|---|
| URL | https://github.com/itsmostafa/typesafe-mcp |
| 归属 | 第三方（Mostafa） |
| 用途 | 单个 stdio 工具 `evaluate`，把 `state+questions` 原样 POST 到 TypeSafe 或 OpenRouter Decisions |
| stars / push | 91 / 2026-09-18 |
| 许可证 | MIT |
| 语言 | Go 1.27；MCP 用 `modelcontextprotocol/go-sdk` |
| 依赖 | 无官方 SDK，自写 HTTP 客户端 |
| 可运行程度 | 静态看是单一二进制 + `evaluate setup mcp`；**未经运行、未执行 install.sh** |

真调用：

- `cmd/evaluate/main.go:107-114`：若设置 `TYPESAFE_API_KEY`，`URL = "https://api.typesafe.ai/v1/systemone"`，`Model = "jev-latest"`
- `cmd/evaluate/client.go:26-65`：`POST` + `Authorization: Bearer`
- `cmd/evaluate/tools.go:35-59`：注册 MCP 工具 `evaluate`
- `cmd/evaluate/setup.go:32-38`：检测到 Claude Code / Codex CLI 就写入它们的 MCP 配置，并把当前环境里的 `TYPESAFE_*` / `OPENROUTER_API_KEY` **烘焙进客户端配置**

对 Codeg：

- 传输形态匹配（stdio）
- **不能**自己在仓库里检索文件；主模型必须把候选文本放进 `state`
- `evaluate setup mcp` 会改 Claude/Codex 原生配置，和 Codeg「设置 → MCP」以及 mycc 现有 server ID 纪律冲突风险高。归档分析已强调：不要复用 `mycc-memory` 等名字、不要默认勾全部引擎
- OpenRouter 路径是 alpha：`https://openrouter.ai/api/alpha/decisions`

### 6.2 `jkudish/jev-mcp` — 最接近“候选筛选工具集”，但仍要宿主传入正文

| 项 | 内容 |
|---|---|
| URL | https://github.com/jkudish/jev-mcp |
| npm | `@jkudish/jev-mcp@0.5.0`（2026-09-19T07:32:55Z） |
| 归属 | 第三方（Joey Kudish） |
| 用途 | 10 个判断工具，不是裸 API 透传 |
| stars / push | 89 / 2026-09-19 |
| 许可证 | MIT |
| 依赖 | `@typesafe-ai/sdk ^0.6.0`、`@modelcontextprotocol/sdk`、`zod`、`ai` |
| Node | ≥20 |
| 可运行程度 | npm 已发布；有 unit/mock/e2e 脚本；**未经运行、未做 e2e** |

真调用：

- `src/index.ts:20`：`import { choice, noul, score } from "@typesafe-ai/sdk"`
- `src/provider.ts:63-72`：`new TypeSafeClient(...); client.systemOne({ state, questions, model })`
- 同文件还实现 OpenRouter Decisions、Cloudflare、Vercel AI Gateway 分支
- `src/index.ts:282-334`：`jev_find` 明确引用官方 cookbook `semantic_find`：对候选 ID 做 Choice，另加 Noul 问是否存在答案

工具与归档方案的对应：

| 工具 | 像不像我们要的 |
|---|---|
| `jev_find` / `jev_rerank` | 像候选筛选，**但 candidates 必须由调用方传入** |
| `jev_screen` | 像资料进上下文前的注入检查 |
| `jev_verify` / `jev_review` / `jev_gate` | 像事后核对，不是首版检索 |
| `jev_extract` / `jev_classify` / `jev_decide` | 通用判断，不是 Codeg 检索器 |

README 给出 Codex 配置：

```toml
[mcp_servers.jev]
command = "npx"
args = ["-y", "@jkudish/jev-mcp"]
```

对 Codeg：

- 可以直接当 stdio MCP 注册做**试验**，验证工具发现与 Jev 往返
- **不能**实现归档第 6 节的关键约束：MCP 自己在指定范围内读片段。若主模型先 `Read` 全部候选再传给 `jev_find`，筛选省不下阅读量
- 项目仅数日龄；OpenRouter/Cloudflare/Vercel 多后端增加密钥与路由复杂度
- npm 包名与下面的 `jev-mcp`（无 scope）不是同一个项目

### 6.3 `burnigtm/jev-mcp` — Codex 编码环路由，不是资料筛选器

| 项 | 内容 |
|---|---|
| URL | https://github.com/burnigtm/jev-mcp |
| 归属 | 第三方 |
| stars / push | 8 / 2026-09-19 |
| 许可证 | MIT |
| 依赖 | `@typesafe-ai/sdk ^0.6.0` |
| package.json name | `jev-mcp`（**未在 npm 以该名独立核实到此仓库**；npm 上的 `jev-mcp` 指向 rashedInt32） |

真调用：`src/typesafe.ts:1-6, 103-111` 创建 `TypeSafeClient` 并 `client.systemOne`。

工具：`jev_step` / `jev_coding_loop` / `jev_tool_route` / `jev_rank` / `jev_evaluate` 等。README 写明 `jev_rank` **不索引仓库**，候选由宿主提供。`转述`+源码注册表 `已验证`

对 Codeg：方向是“少调用生成模型”，不是“少读检索结果”。与首版试点目标不一致。且 npm 短名冲突，不能 `npx jev-mcp` 当这个仓库。

### 6.4 `douglance/jevon` — Rust CLI + MCP，官方 API 的命令行封装

| 项 | 内容 |
|---|---|
| URL | https://github.com/douglance/jevon |
| crates.io | `jevon` 0.8.0，更新 2026-09-19T12:10:45Z，downloads=50 |
| 许可证 | MIT（workspace） |
| 依赖 | 发布版 `typesafe-sdk-*` 0.6（作者自己的 Rust SDK，非官方） |

README：`jev ask` / `jev classify` / `jev mcp add` / `jev skills add`。明确“不生成任何东西”。作者还写：本仓库测试**不打 API**，线上一致性测试在 SDK 仓。`转述`

对 Codeg：多一个 Rust 二进制运行时；home-studio 现有 hub 是 Node。不如官方 JS SDK 贴合。`jev mcp add` 同样会写引擎配置。

### 6.5 `tacticocc/Jevbridge` — ACP+MCP 桥，无官方 SDK，可无 key 走启发式

| 项 | 内容 |
|---|---|
| URL | https://github.com/tacticocc/Jevbridge |
| npm | `@tacticocc/jevbridge` **404**（未发布或名不同） |
| stars / push | 21 / 2026-09-18 |
| Node | ≥22（高于现有 hub 的 20） |
| 真调用 | `src/client.ts:12-18` `fetch(url)` POST，`Authorization: Bearer`；默认端点在 types 里（README 写 `POST https://api.typesafe.ai/v1/systemone`） |
| 回退 | 无 key 时 `heuristic` 或 LLM adapter（`src/evaluate.ts`） |

对 Codeg：ACP 路径与 Codeg 自带 ACP 叠加，范围过大。无 key 启发式会把“没接上 Jev”伪装成判断，违反归档“失败不伪装成无相关资料”。

### 6.6 `Brainwires/jevwire` — MCP + Claude Code hook 插件

| 项 | 内容 |
|---|---|
| URL | https://github.com/Brainwires/jevwire |
| npm | `jevwire` 本次 404 |
| package.json | `jevwire@0.5.2`，依赖 `@modelcontextprotocol/sdk`，**没有** `@typesafe-ai/sdk` |
| 真调用迹象 | `src/index.ts:13-32` `JevDecisionModel({ apiKey, baseUrl, model })`；README 默认模型钉 `jev-1.13.0` |
| 用途 | Claude Code plugin + MCP；强调 escalate-only |

对 Codeg：Claude hook 不会自动作用到 Codex/Grok。未展开 `jev/client.js` 全文，HTTP 细节标 `本轮观察`（入口文件已见，传输实现未逐行核对）。

### 6.7 其他 MCP 名字（本轮只读 README 或包元数据，深度低于上面）

这些仓库**存在**，且描述指向 TypeSafe Jev。除另注明外，**未把调用行钉到文件:行**。不能把“仓库存在”写成“已生产接入”。

| 仓库 | 本轮看到的信号 | Codeg 含义 |
|---|---|---|
| [rashedInt32/jev-mcp](https://github.com/rashedInt32/jev-mcp) | npm 短名 `jev-mcp@0.4.0`，依赖 `@typesafe-ai/sdk` | 与 burnigtm 短名冲突；`npx jev-mcp` 会落到这个包 |
| [y0usaf/typesafe-mcp](https://github.com/y0usaf/typesafe-mcp) | README：`npx -y @y0usaf/typesafe-mcp`，单工具 `evaluate` | 又一个透传 |
| [blakestone-x/jev-mcp](https://github.com/blakestone-x/jev-mcp) | README 默认 `jev-latest` | 同类 |
| [tamaratran/jev-pruner](https://github.com/tamaratran/jev-pruner) | **不是 MCP**。Claude/Codex **hook**：Bash 输出过长时用 Jev noul 决定保留哪些 chunk。`src/jev.ts:1-2,75-96` 组装 `POST https://api.typesafe.ai/v1/systemone` | 有真实调用，但是输出裁剪，不是候选检索 |
| [0xNatoshi/jev-codex-router](https://github.com/0xNatoshi/jev-codex-router) | **不是 MCP**。依赖本机 Codex Router `:4202` + `jev_server.py:77-78` 调 System One，按 turn 在 luna/sol/astra 间路由 | 与 Codeg 0.30.10 / CPA 网关模型选择是另一套问题 |
| [andyholst/hermes-typesafe-jev](https://github.com/andyholst/hermes-typesafe-jev) | README 提 Hermes Agent | 未核源码 |
| [pedroknigge/mcp_jev](https://github.com/pedroknigge/mcp_jev)、[sf-stav/mcp_typesafe](https://github.com/sf-stav/mcp_typesafe)、[pZacca/askjev](https://github.com/pZacca/askjev)、[hangarbay/jev.mcp](https://github.com/hangarbay/jev.mcp)、[raj8525/universal-jev](https://github.com/raj8525/universal-jev) | 搜索命中，多为当日/次日新建 | 不建议当依赖 |

**本轮观察：** Jev 公开后出现一波 MCP 克隆。真正值得看的是 itsmostafa（安装器+透传）和 jkudish（工具设计对齐官方 cookbook）。没有一个实现“服务端自己 grep/读文件再送 Jev”。

---

## 7. 第三方应用与框架集成（非 MCP，但证明 Jev 被当真用）

只列本轮读到 README 或源码、且用途不是 awesome 列表本身的：

| 项目 | 用途 | 调用证据级别 | 能否用于 Codeg |
|---|---|---|---|
| [thruwire/foreman](https://github.com/thruwire/foreman) | Codex worker 之上用 Jev 做完成度/测试是否够的监督循环 | README 写 `AsyncTypeSafeClient` + `jev-latest` + `system_one` | 否。是另一套 runtime，不是 MCP |
| [jkudish/jev-browser](https://github.com/jkudish/jev-browser) | LLM 规划、Jev 决定浏览器动作；也有 MCP | README 提到 OpenRouter `typesafe/jev-1.13` | 否。浏览器自动化 |
| [superagents-lab/jev-search](https://github.com/superagents-lab/jev-search) | 用 Jev 做检索源选择与相关性 | README 级 | 否 |
| [devagrawal09/jev-review](https://github.com/devagrawal09/jev-review) | 分阶段 code review + 本地 dashboard | README 级 | 否 |
| [fhshaik/typesafe-mario](https://github.com/fhshaik/typesafe-mario) | 用结构化模拟器状态让 Jev 玩马里奥 | README 级 | 否。演示 Jev 不是聊天模型 |
| [githubnext/localjev](https://github.com/githubnext/localjev) | 本地兼容 `POST /v1/systemone`，后端 DiffusionGemma，**不是 TypeSafe 云** | README 明确 wire-compatible 但概率来自生成 JSON | 不能当官方 Jev |
| [TheoLeeCJ/SemIf](https://github.com/TheoLeeCJ/SemIf) | 自述独立，不隶属 TypeSafe | README 404 于 main，未深挖 | 排除 |

LangChain / LangGraph / CrewAI / AutoGen **官方集成**：本次仓库搜索没有看到官方 `typesafe-ai` 适配包；第三方列表里的命中多为 awesome 或 MCP，**不能写成“已有 LangGraph 官方集成”**。`本次检索范围未发现`

---

## 8. 索引站与噪声

社区索引（独立、非官方）：

- https://github.com/AbdelStark/awesome-typesafe — 明确写 unaffiliated；官方资源段与本轮核对一致
- https://github.com/yzfly/awesome-jev-zh — 中文索引，含 SDK/MCP/应用；条目多、更新快，**只能当线索**
- 另有大量 `awesome-jev*`，创建时间集中在 2026-09-18/19

**本轮观察：** 索引能帮忙找名字，不能当“已接入”证据。同一波窗口里 stars 很高的列表，质量参差。

---

## 9. 按类别：发现了什么 / 本次没发现什么

| 类别 | 结论 | 依据 |
|---|---|---|
| 官方 SDK | **有** Python + JS，已发布到 PyPI/npm | 仓库 + 注册表 + 源码端点 |
| 官方 Agent skill | **有** `typesafe-ai/skills` | 仓库 + docs/agent-skill.md |
| 官方 cookbooks | **有**，在 docs 站；`cooksafe` extra index 本次打不开 | llms.txt + 正文；pypi.typesafe.ai 404 |
| 官方运行时 MCP | **本次检索范围未发现** | 组织 10 个公开仓无 MCP；llms.txt 无 MCP；org issue 搜 MCP=0 |
| 官方 Codeg / Codex / Grok 插件 | **本次检索范围未发现** | 同上；agent-skill 只教写代码 |
| 第三方 MCP | **有**，且至少 2–3 个源码级真调用 | itsmostafa、jkudish、burnigtm、jevon、Jevbridge |
| 第三方“自己读仓库再筛选”的 MCP | **本次检索范围未发现** | 已核的 MCP 都要求宿主传入 state/candidates |
| Vercel AI SDK provider | **有** `@ai-sdk/typesafe-ai` | npm + 官方 README |
| OpenRouter 上的 Jev | 多个第三方 README 写 `~typesafe/jev-latest` 与 `/api/alpha/decisions` | **转述**；本次未登录 OpenRouter、未调其 API |
| 官方 Scala/TS 无关项目干扰 | 已排除 | 见查询日志 |

不能把“搜索失败”写成“世界上不存在”。尤其是：

1. GitHub **代码搜索 API 需登录**（401），本机 `gh` 未登录
2. 未认证 GitHub search 在中途 **403 限额**
3. grep.app **429**
4. 未扫完 62 个 MCP 仓库的全部源码
5. 私有仓库、未推送的 gist、Discord 附件不在范围

---

## 10. 对 home-studio Codeg 的具体建议

对照归档方案：首版要的是 **stdio MCP + 本地确定性检索 + Jev 筛选 + 失败回退**，挂到现有 mycc hub，先给 Codex。

### 10.1 不要把官方 skill 当接入完成

在 Claude/Grok 上安装 `typesafe-ai/skills` 只会多一份说明书。Codex 还受 skill 预算截断影响（mycc mcp-hub 已记录 5440 token 预算）。它**不会**出现 `typesafe_select_context`。

若写适配器时需要对照提问方式，可以把官方 SKILL.md 当参考，而不是当运行时依赖。

### 10.2 不要直接 `npx` 一个现成 MCP 当首版

原因（均为已验证事实 + 针对本机的推断）：

1. **数据流反了。** 归档第 6 节要求 MCP 自己读有限片段。jkudish/itsmostafa/burnigtm 都把正文当工具参数。主模型仍会先读。
2. **配置冲突。** itsmostafa/jevon 的 `setup`/`mcp add` 写 Claude/Codex 原生配置；Codeg 也写同一层；grok 还会重写 `config.toml` 丢掉注释。mycc 已踩过跨机绝对路径和“禁用段必须自洽”。
3. **生态太新且包名冲突。** `jev-mcp` 短名在 npm 上是 rashedInt32，不是 burnigtm。两天内几十个 MCP。
4. **失败语义。** Jevbridge 无 key 走启发式，可能把失败变成假判断。
5. **密钥。** 若干 README 示例把 `TYPESAFE_API_KEY` 写进 JSON。本机纪律是 secret 只进变量/stdin，不进 argv 和对话。

### 10.3 推荐：复用官方 JS SDK，自己写小 mycc stdio 适配器

理由：

- 现有 hub 三个 server 都是 `~/mycc/.claude/skills/mcp-hub/scripts/*.mjs` + Node
- `@typesafe-ai/sdk@0.6.0` 已实现重试、默认 `jev-latest`、`POST /v1/systemone`
- 问题设计直接抄官方 cookbook：`classifying_rag_passages`（逐段 Noul/Score）+ `semantic_find`（Choice 排序 + Noul 是否存在）。jkudish 的 `jev_find` 是同一模式的第三方实现，可当**问题文案参考**，不必当运行时依赖
- 新 server ID，例如归档建议的 `mycc-typesafe`，只先挂 Codex
- 工具自己做：路径范围 → rg/读片段 → 去重截断 → Jev → 返回带路径行号的原文。主模型只给任务和范围

需要从第三方抄的，是**模式**不是**进程**：

- 从 jkudish 抄：`exists` Noul，避免 Choice 总有第一名
- 从 itsmostafa 抄：stdio、只读 annotation、把 API 错误当 tool error 而不是空结果
- **不要**抄它们的 setup 写配置逻辑

Python SDK 适合以后做离线批处理或对照 `system-one-adapter`；Codeg 热路径更顺 JS。

### 10.4 若只想做“Jev 能不能被 Codeg 调到”的 30 分钟探针

在**不改生产默认、不跑 setup 脚本**的前提下，可以手工把 `@jkudish/jev-mcp` 或自建的最小 `evaluate` 注册到**新** server ID，新开会话看工具列表。这只能证明 MCP 握手和 API key，**不能**代替筛选试点。本次未做。

### 10.5 明确不要做的

- 不要把 Jev 配成 Codeg 的主模型 / Codex Router 的 `jev/auto`
- 不要把 `jev-pruner` 当通用 MCP
- 不要把 `githubnext/localjev` 或 SemIf 当 TypeSafe 云
- 不要对 `jev-latest` 调完阈值后不记版本；官方已说明别名会移动
- 不要调用付费 API 做这次调研式“试通”——归档已写尚未联调

---

## 11. 最重要的 5 条发现（摘要）

1. **官方可复用物是 SDK + skill + cookbooks，不是 MCP。** 组织 10 个公开仓，无 MCP；文档索引无 MCP 字样。
2. **官方 JS/Python SDK 已发布且源码直打 `POST /v1/systemone`，默认 `jev-latest`（当前等于 `jev-1.13.0`）。** npm `@typesafe-ai/sdk@0.6.0`（2026-09-15），PyPI `typesafe-sdk==0.7.0`（2026-09-18）。
3. **第三方 MCP 真实存在**，至少 `itsmostafa/typesafe-mcp` 和 `jkudish/jev-mcp` 有文件:行级调用证据，后者还发布了 npm 并实现了与 `semantic_find` 同构的 `jev_find`。
4. **现成 MCP 都不自己读仓库。** 无法直接满足归档方案“减少主模型阅读量”的首版目标。
5. **Codeg 应走：官方 `@typesafe-ai/sdk` + 自写 mycc stdio 小适配器；官方 skill 仅作写作参考。** 不要 `npx` 两天龄 MCP 当默认，也不要把 Jev 当生成式主模型。

---

## 12. 关键来源 URL

官方：

- https://github.com/typesafe-ai
- https://docs.typesafe.ai/llms.txt
- https://docs.typesafe.ai/introduction
- https://docs.typesafe.ai/api
- https://docs.typesafe.ai/models
- https://docs.typesafe.ai/agent-skill
- https://docs.typesafe.ai/sdk/python
- https://docs.typesafe.ai/sdk/javascript
- https://docs.typesafe.ai/cookbooks/classifying_rag_passages
- https://docs.typesafe.ai/cookbooks/semantic_find
- https://docs.typesafe.ai/cookbooks/skill_suggestion
- https://github.com/typesafe-ai/typesafe-sdk-python
- https://github.com/typesafe-ai/typesafe-sdk-js
- https://github.com/typesafe-ai/skills
- https://github.com/typesafe-ai/system-one-adapter-python
- https://evals.typesafe.ai/
- https://typesafe.ai/blog/introducing-system-one-models-and-jev

第三方（已核调用或已核包）：

- https://github.com/itsmostafa/typesafe-mcp
- https://github.com/jkudish/jev-mcp
- https://www.npmjs.com/package/@jkudish/jev-mcp
- https://github.com/burnigtm/jev-mcp
- https://github.com/douglance/jevon
- https://github.com/douglance/typesafe-sdk-rs
- https://github.com/tacticocc/Jevbridge
- https://github.com/tamaratran/jev-pruner
- https://github.com/vercel/ai/tree/main/packages/typesafe-ai
- https://www.npmjs.com/package/@ai-sdk/typesafe-ai
- https://github.com/AbdelStark/awesome-typesafe

本机对照：

- `/home/hahaxiong83/mycc/2-Projects/multi-runtime-orchestration/typesafe-codeg-integration-2026-09-19.md`
- `/home/hahaxiong83/mycc/.claude/skills/mcp-hub/SKILL.md`

---

署名：grok（xAI）| 完成时间 2026-09-19
