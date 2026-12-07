# H 平台 Antigravity 单席授权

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
