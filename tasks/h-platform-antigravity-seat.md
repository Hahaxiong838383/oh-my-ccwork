# H 平台 Antigravity 席位授权与运行维护

2026-12-07 dev198。执行器发布标签为 `release/rayman-antigravity-seat-20261207`，网关为 `e413107`。该记录描述 Rayman 席位的现场状态。

- [project/H平台] dev198 Antigravity 单席发布 `22a4bc92`。2026-12-07 13:39 北京时间，原飞书私聊卡与策略版本相符，九项均由生产 CLI 钩子判为自动批准；执行器另查五项有范围的权限。日历可查询空闲会议室、在本人主日历创建单次日程并预订会议室。验收日程已删除，会议室已释放。状态可由本人随时撤销。[生产依据与回滚](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/7efe001a4cad4f8f34c86dea18cdf574afc55a5a/docs/rollbacks/2026-12-07-antigravity-seat-scopes.md) #Antigravity #飞书 #权限

13:25 的七项授权核验通过。随后的订会议室任务因搜索 Skill 的 Shell 命令进入逐次审批，当时尚未执行日历操作。修正任务提示并接入两项日历工具后，独立验收会话用本人的飞书身份完成查询、预订与回读。资格、默认开启范围和本人后续选择应分别记录。其他租户未作本次实测。

现场排障步骤见 [H 平台运维技能](../.claude/skills/h-platform-ops/SKILL.md#antigravity-席位授权文件和日历验收)。

## 真实私聊验收和租户飞书执行

12 月 7 日续查发现，之前的独立日历验收漏测了分发层追加的 Grok 指令。修复后用生产原私聊预订专用日程并验证房间释放。随后对真实云文档、仪表盘和订单 Excel 验收。生产助手更新专用表记录和图表，回读字段值并将结果发回原私聊。Rayman 的 16 项授权已核对。H 的租户身份、官方飞书 CLI 与验证逻辑由执行层负责。

发布版本 `09363195`，源码标签 `release/rayman-antigravity-tenant-lark-20261207`。正常读取、现有记录更新和图表配置已接通，独立第二租户和其余飞书业务域仍待验收。

## 12 月 7 日 16:49 · 新会话与全量回归

飞书 CLI 升到 1.0.100 后，读取私聊历史和附件的检查漏掉了「新会话」按钮。网关收到点击时漏传本人及原私聊信息，执行器拒绝初始化。修复后，本人文字 `/new` 与原卡真实点击分别通过会话轮换及下一条消息回读。网关为 `b0f83737`，执行器为 `2fb8a336`。

测试提交 `bf72c6e` 补入 10 个漏跑的测试文件，并消除了 RPC 回收和定时任务恢复用例对固定等待时间的依赖。全量 Node 测试 1,648 项、Linux Python 测试 24 项通过。16:49 北京时间在原私聊再次实发，Bot 完成卡与 Antigravity 最终答复逐字相符，原会话延续，15 个 Bot 在线。本次生产对话验收覆盖 Rayman 单席。[项目回执与回滚点](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/e50bd5088235744d17cb845357e2373dd017c1d9/docs/rollbacks/2026-12-07-feishu-new-session.md)

## 12 月 7 日 · PR #4 在 dev198 上线

生产网关与执行器均为 main 的 `f4e9d62c8f32cd5f89f38092b46a89b3e7aa8eb9`，各自实物清单 390 项。发布时在途均为 0，网关静默 1467 秒、执行器静默 60 秒，原 15 个 Bot 全部恢复。Rayman 原私聊用同一份 Excel 的日期汇总回读到 2 笔、300 元。本人实点新卡后，卡片和策略版本更新，16 项权限逐项回读生效。保留运维分支供下次发布比对。[实物、验收及回滚记录](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/de7210d641af405f51e82bc1422b0a91d414c589/docs/rollbacks/2026-12-07-dev198-pr4-production.md)

## 12 月 8 日 · Rayman 定时任务

dev198 网关与执行器已发布 `78952b78`。10:08 从 Rayman 原飞书私聊读到定时自检卡「H-0094 每日链路自检正常」，另一次本人实发也收到匹配回复。工时任务实读本人 P2、日历、工时与待审记录，日报草稿由官方 CLI 生成。填报、审批只做模拟，首次真实业务结果待 18:30 自然触发后核账。发布前后的 15 个 Bot 和那条已批准保留的送达重试均已核对。[实测与回滚记录](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/d5ddfd6b4b934bcd5cb0a28663dcb46171a8527c/docs/rollbacks/2026-12-08-dev198-antigravity-schedules.md)

## 12 月 9 日 · 工时审批回读

昨天本人 8 小时已入账，7 条成员记录完成直属领导审批后，仍由本人在项目经理节点处理。原验收在第一节点后清空模拟队列，漏掉同一记录继续流转的情形。dev198 单独发布执行器 `47637f18`，模拟验证同 ID 两次节点回执、按 7 条去重计数。原私聊实发通过。7 条真实记录留给正常流程，首次真实两级审批结果待自然触发后核账。[发布与回滚记录](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/f7c45b2dfd0f4789fb3dc3f295916e69f0fa5d9a/docs/rollbacks/2026-12-09-dev198-hours-approval-stages.md)

## 12 月 9 日 · 飞书逐条转发附件与并行任务

12:02 的三份 Excel 均已下载，说明先进入官方 CLI，后到的文件任务被 H 的同会话限制拒绝。原文件已核对来源并逐份只读找回。dev198 网关、执行器上线 `c5fe485`。13:38 原私聊逐条转发 XLSX、TXT，两份内容均由 Bot 正确读回。另发的独立任务与附件任务重叠 6.663 秒，两张完成卡对应各自结果，主会话映射一致。15 个 Bot 全部恢复，两条经批准的卡片送达重试均保留。Rayman 在生产回卡核对后确认可用。[实发验收与回滚点](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/35b1db6ff58f65cdfbda765f7d9596f53f28e84b/docs/rollbacks/2026-12-09-dev198-forwarded-attachments.md)

## 12 月 9 日 · 混合附件正文与飞书电子表格追加

13:58 的六份附件全部到达。执行器读取 Word 时尝试调用未获准的 Python，同批说明里的 Wiki 分享链接也未识别。dev198 执行器 `d7fb9f3` 已提供当轮 DOCX 正文并从同批本人消息定位资料链接。14:10 在本人原私聊用虚构 Word、PDF、四张图片和限定工作表的链接实测，Bot 完成卡给出两个校验码、四种颜色和目标工作表名。15 个 Bot 在线。[生产读取与回滚](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/6bab36bc5b5e3f5fa8173688090364cce9230720/docs/rollbacks/2026-12-09-dev198-word-sheet-read.md)

14:27 在候选执行器 `08be37f` 的独立会话，使用专用表和本人飞书身份验收 Sheets 写入。官方 CLI 新增虚构行，整行回读正确，重复提交后该编号仍只有一行。同键冲突保留原值，撤权后新编号写入被拒，表内查到零行。生产仍为 16 项授权。真实简历表本轮只读。任务分支继续保留，供后续获准上线时核对候选提交与授权范围。[专用表验收](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/4027adc7795f5afc2b7ed10a3a420b4300971278/docs/rollbacks/2026-12-09-dev198-sheets-append-candidate.md)

## 2026-12-10 · 飞书帮助卡引擎与参数

旧卡把标题写成 Grok，并给不同引擎展示同一组 Grok 参数。dev198 网关 `3f71d1b` 已按当前助手引擎构造卡片。10:30 在 Rayman 原私聊实发 `/help`，验得 Antigravity、模型偏好 `gemini-4-neon-high`、轻量/常规/复杂/超长单轮预算 8/15/30/45 分钟、普通文本合并等待 300 毫秒。五种引擎做了本地回归，原私聊生产验收覆盖 Rayman 的 Antigravity。[生产回执](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/b7444d610ba150bca89c89a6825eb77010ad213e/docs/rollbacks/2026-12-10-dev198-help-card.json)

网关发布前其他在途连续 61 秒为零。重载一次后 15 个 Bot 在线，执行器仍是 `d95b460`，进程未变。三条投递重试只按本次批准逐条保留。下次遇到权限位用例失败，应在同一 umask 下对照上一版，再判断是否由本次修改引入。

## 2026-12-14 · 工时日历误报

12 月 12、13 日 18:30 的任务均止于工作日判断。两天均无该任务的写入锁，只读回查各为 0 小时。执行器曾把日历脚本表示休息日的退出码 1 转成“工时 Skill 调用未获成功回执”。旧测试直接模拟 `workday=false`，跳过了出错的子进程调用。

dev198 执行器 `92250c3` 已用真实日历回放这两天，均正常跳过。原私聊另行实发日期题，Bot 完成卡回了“星期六 星期日”。本次业务写入为 0。发布窗口、测试数、实机摘要与回滚入口见[生产验收与回滚记录](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/c99aa4e58d96443065d3da0c91317b7547eea6f5/docs/rollbacks/2026-12-14-dev198-hours-calendar.json)。

## 2026-12-15 · 单席模式、版本检测与投递故障

- [project/H平台/引擎] 12 月 14 日在原私聊分别核对拒绝与单次允许。12 月 15 日 HK 控制面 `27e1e61`、dev198 执行器 `f6f8a93` 接入 CLI 1.5.31。本人助手的 Accept Edits → Default → Accept Edits 在飞书和 H 的读数一致。Turbo 只在独立测试会话验证。更新服务使用主机已有代理后，缓存到期再次取到官方清单。[审批记录](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/230abe54474e55a707343ba7b2ebc49085a12ed2/docs/rollbacks/2026-12-14-dev198-dm-bound-round2.json) · [升级记录](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/2dc6a788612a64c9a1d7f0b93ecd17cd90327b64/docs/rollbacks/2026-12-15-dev198-antigravity-1531.json)
- [feedback/H平台/投递] 8 条晨报回执累计尝试 8,441 次。时间上跨越 CLI 升级，实际来源是另一助手。飞书明确拒收后，内层停止请求，外层仍持续重试。两条链路要分别定位。经批准只暂停该晨报。写入前重新核对已变化的 Bot 状态，保留原记录和历史。
- [project/H平台/生产版本] 投递修复后 dev198 网关为 `7c8ef0b`，执行器仍为 `f6f8a93`。网关重载前后在线集合均为 14 个。8 条回执记为未送达，原 332 条 ACK 保留。新旧版只读模拟 30 天后均无重放。以后按当次实机清单核验，不能固定使用 14 或 15 作为发布要求。[投递验收](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/0dbc635f794989feffb0ad20074047f38571bc04/docs/rollbacks/2026-12-15-dev198-feishu-230013.json)

维护分支继续保留，供后续发布或归档时核对实物与回滚依据。操作步骤见[定时投递排障](../.claude/skills/h-platform-ops/SKILL.md#每日回执反复重试与飞书-230013)。

## 2026-12-19 分片和模型连接复盘

维护工作树为 `~/.codex/worktrees/h-antigravity-seat-ops`，分支 `codex/h-antigravity-seat-ops`。前文按当时的单席配置记录。12 月 18 日后，已验证租户共用 Turbo 逻辑，各自保留模式偏好、授权和运行目录。

| 现场 | 教训与修复 | 可复核的证据 |
|---|---|---|
| 开了 Turbo，仍有单次审批 | Grok Build 在启动时设置自动批准。Antigravity 由 H 接收 ACP 的逐次请求，飞书业务和私聊附件还有各自的审批入口。三处都要核对本轮模式，保留会话和租户校验。 | [PR #7 多租户审批](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/b75205960652024651c1ddd3c86eb404f2db19f0/docs/rollbacks/2026-12-18-turbo-all.md) |
| 已能写分享设置，外部成员仍无权限 | 分开回读密级、外分享和目标成员权限。标签拦截、待审批、请求结果未知分别处理。回滚代码不会撤销文档变更。 | [PR #8 外分享验收](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/769a83cfc3a945aad2ae72891e1908268b5a52da/docs/rollbacks/2026-12-18-drive-sharing.md) |
| `#1081` 运行约 30 分钟，`#fbbe` 延长至约 38 分钟后仍中断 | 第一次按工具进展续时，仍会撞到单轮上限。第二次把长任务分片，同时调整网关等待时间。实机两片核对会话连续性，回归另测去重与无进展停止。 | [PR #9 续时](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/f8d8f11e4dcc4c342744a997f32cef3033c6993f/docs/rollbacks/2026-12-18-agy-timeout.json) · [PR #10 分片](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/a296a48e14a2b60baf970318c6ae85c90253c09d/docs/rollbacks/2026-12-19-agy-slices.json) |
| `#b95d` 已跑过九片，下一片报模型不可用 | 新建与加载原会话均能读到所选模型和档位，故障瞬间目录未留存。旧提示混淆目录缺失与偏好不可用。修复后仅在提交前重连，回读不一致时停止。 | [PR #11 模型恢复](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/2f8c4d0bd75637d57b92d23c223b361b8604621b/docs/rollbacks/2026-12-19-agy-model-recovery.json) |

12 月 19 日 01:50 的 dev198 发布回执记录网关 `5df3da19`、执行器 `42f005ac`。本次仅替换执行器。独立连接隐藏首次模型目录后，第二次握手成功，只发一次无业务提示词。原业务会话只核验到提交前，提示词为零，状态未变。14 个 Bot 在线，投递重试为零，8 条历史拒收仍封存。在线数不能代表实测席位数。

**交接要点。** 先核实原任务终态和清单，再按对象回读。已完成、失败、待查分开统计。新消息的幂等键会变，禁止直接重发整批。具体步骤及回归命令见[运维技能](../.claude/skills/h-platform-ops/SKILL.md#antigravity-长任务与模型连接排障)。保留本分支供多租户运维知识更新，合入知识库或维护移交时再复核。

## 2026-12-24 私聊文档与代理断流

私聊指令和链接相隔约 1.6 秒，被拆成两个任务。客户端以正常结束标志返回网络告警，旧逻辑可能误报成功。先核实旧任务退出和原表内容，只补空白，51 个公式逐格回读匹配。进度查询、业务重试和断点续跑各走独立判断，禁止把原消息再次提交当成恢复。

- [应用复盘](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/7593ab464fe60729a74617054f9768aa031fa2d3/docs/retrospectives/2026-12-24-antigravity-network.md)与[分组件版本及回滚](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/7593ab464fe60729a74617054f9768aa031fa2d3/docs/rollbacks/2026-12-24-agy-network.json)记录 `fix/h-agy-feishu-network-20261224` 的发布。网关 `fa72a678`、执行器 `70069b2a`、双层 HAProxy `bf4e83ac` 分开核验。旧 45 秒空闲限制已改为 5 分钟，隔离测试空置 55 秒仍可传输。不得由一次 EOF 推断所有故障均来自代理。
- [Xray 实机回执](evidence/2026-12-24-dev198-xray.json)对应 `release/dev198-xray-policy-20261224`。dev198 主入口对 Antigravity 指定域名首选 DMIT → Lisa，备用独立 ZGO，移除 Mini。飞书直连，Grok 保留原有选择策略。实测模型 8.526 秒完成，7 条对应请求均走主线。隔离切换时点不构成时限承诺。
- 固化时按[应用运维步骤](../.claude/skills/h-platform-ops/SKILL.md#antigravity-私聊拆单与网络断流)跑定向回归，53 项通过，退出码 0。按[路由核验步骤](../.claude/skills/xray/SKILL.md#dev198-antigravity-主备路由)复核在用配置及受限快照，退出码 0，另检出 5 种篡改。14 个 Bot 在线，8 条历史拒收保留。此次只固化记录，未重载生产。
- Mac Studio 保留 `codex/h-antigravity-seat-ops` 和应用维护分支，待合入或维护移交时复核两仓引用、实机摘要与任务状态。

## 2026-12-26 固定出口与按引擎探测

dev198 的 Grok 和 Antigravity 已固定走 DMIT → Lisa，取消两者自动切线。其他业务选路不变。之前的 Grok 探针会误拦 Antigravity，网关现在按引擎探测，未派发的每日任务遇短时故障最多等待 5 分钟。执行器未重启。主线失效会影响两者，禁止以探针正常代替端到端验证。

[网关验收与回滚](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/0cba179c82a694246d0a0943c890af0ac4702bcd/docs/handoffs/2026-12-26-engine-egress.md) · [固定出口回执](evidence/2026-12-26-dev198-xray.json) · [运维步骤](../.claude/skills/xray/SKILL.md#dev198-模型固定出口)。复用原维护分支，保留至合入或移交。
