# H 平台 Antigravity 单席授权

2026-12-07 dev198。执行器发布标签为 `release/rayman-antigravity-seat-20261207`，网关为 `e413107`。该记录描述 Rayman 席位的现场状态。

- [project/H平台] dev198 Antigravity 单席发布 `22a4bc92`。2026-12-07 13:39 北京时间，原飞书私聊卡与策略版本相符，九项均由生产 CLI 钩子判为自动批准；执行器另查五项有范围的权限。日历可查询空闲会议室、在本人主日历创建单次日程并预订会议室。验收日程已删除，会议室已释放。状态可由本人随时撤销。[生产依据与回滚](https://github.com/Hahaxiong838383/feishu-grok-bridge/blob/7efe001a4cad4f8f34c86dea18cdf574afc55a5a/docs/rollbacks/2026-12-07-antigravity-seat-scopes.md) #Antigravity #飞书 #权限

13:25 的七项授权核验通过。随后的订会议室任务因搜索 Skill 的 Shell 命令进入逐次审批，当时尚未执行日历操作。修正任务提示并接入两项日历工具后，独立验收会话用本人的飞书身份完成查询、预订与回读。资格、默认开启范围和本人后续选择应分别记录。其他租户未作本次实测。

现场排障步骤见 [H 平台运维技能](../.claude/skills/h-platform-ops/SKILL.md#antigravity-席位授权文件和日历验收)。
