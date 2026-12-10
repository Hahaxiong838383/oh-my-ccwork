# S24 私人客户端 ↔ Worker / Brain 消息与 RPC 契约

本文档定义 `android-personal`（S24 暗夜剧场私人版）与私人 Worker / Personal Brain 之间的 LiveKit DataChannel / RPC 协议，覆盖场景 06、13–16、23、24、26、34，并保留附件扩展接线（供 `NightDocuments.java` / `night-documents.js` 独立接入）。

所有 DataChannel 消息均使用 `reliable: true` 定向发送，客户端仅接受已校验 `lk.agent.name == "personal-xiaoke"` 的 Worker（及文字通道 `personal-text-relay`）。

## 1. 上行（S24 → Worker：`topic = "personal.v1.input"`）

| `type` | 字段 | 场景 | 说明 |
| --- | --- | --- | --- |
| `hello` | `id`, `recipient`, `text_only`, `barge_mode`, `night_whisper`, `capabilities[]` | 15/14/34 | 握手探测；`capabilities` 声明 `text,sources,vision,calendar,reminders,night_whisper,tap_interrupt`。 |
| `session_config` | `id`, `recipient`, `barge_mode` (`"natural"\|"tap"`), `night_whisper` (`bool`), `tts_style` (`"normal"\|"whisper"`), `gain_db` (`0\|-8.4`), `audio_route`, `dnd_quiet` | 14/34/23 | 会话内切换点按打断、夜间低语或路由变化时实时通知 Worker。私人 Worker 按请求 ID 回报生效状态。 |
| `text` | `id`, `client_request_id`, `recipient`, `text`, `store`, `reply_audio: false`, `attachment?`, `attachment_ref?`, `document_attachment?` | 15/16/26 | 同房文字提问（复用网页文字通道）。断网重连原样重发同一个 `client_request_id` 去重。单张图 <=42KB Base64 内联 `attachment: {kind:"image", id, mime, width, height, data_base64}`，超长走 `image_chunk` + `attachment_ref`；发送即清除，下一轮无附件。 |
| `image_chunk` | `id`, `recipient`, `attachment_id`, `index`, `total`, `mime`, `width`, `height`, `chunk` | 26 | 大图可靠分片（每片 32,000 Base64 字符），随后发送带 `attachment_ref` 的 `text`。 |
| `cancel` | `id`, `recipient` | 15 | 取消正在进行的同房文字请求。 |
| `playback_pause` | `id`, `recipient`, `reason` (`"incoming_call"\|"headset_disconnected"\|"audio_focus_lost"`), `turn`, `last_confirmed_idx`, `resume_from_idx` | 16 | 来电/拔耳机/失焦时上报最后已播完句索引，要求 Worker 停播并保留断点。 |
| `playback_resume` | `id`, `recipient`, `turn`, `last_confirmed_idx`, `resume_from_idx` | 16 | 主人手动点击「恢复通话」后发送，从 `resume_from_idx` 接续，不重播 `<= last_confirmed_idx`。 |
| `reminder_receipt` | `id`, `recipient`, `reminder_id`, `ok`, `status` (`"saved"\|"scheduled_local"\|"delivered"\|"snoozed"\|"cancelled"\|"acknowledged"\|"permission_denied"\|"deferred_dnd"`), `message` | 23 | 本机系统通知排程、延后、取消、确认或订阅推送回执。 |

## 2. 上行打断控制（S24 → Worker：`topic = "control"`）

```json
{
  "type": "cancel",
  "src": "android",
  "lane": "L2",
  "trace_id": "<32hex>",
  "seq": 1,
  "ts_ms": 1797318000000,
  "payload": {
    "reason": "tap_interrupt | user_barge",
    "barge_mode": "tap | natural",
    "confirmed": true,
    "turn": 3,
    "cancel_turn_ids": [3]
  }
}
```
Worker 回复 `control` `cancel.ack` 时可附带 `cancelled_turn` 或 `cancelled_turns: [3]`，客户端将其加入 `cancelledTurns` 集合，丢弃一切迟到的音频、字幕与来源。

## 3. 下行（Worker → S24：`topic = "personal.v1.output"` / `"state"`）

| `topic` / `type` | 字段 | 场景 | 客户端行为 |
| --- | --- | --- | --- |
| `personal.v1.output` / `ready` | `id`, `voice`, `vision_enabled?`, `hotword_version?`, `night_whisper?` | 13/15/26/34 | 私人 Worker 报告该房间当前低音量档位。建立语音/文字通道；`vision_enabled: false` 时拦截图片上传（发送附件数为 0）并保留文字入口。 |
| `personal.v1.output` / `voice_result` | `id` (数字轮次串，如 `"1"`), `metadata: { tool, sources: [{ title, url, date?, event_date?, published_at?, sampled_at? }] }` | 06 | 严格按 `turn = Number(id)` 绑定当前语音回复字幕；仅接受 `https://` 无凭据 URL，点卡调原生 `NightHost.openSourceUrl` 外开。空/超时/取消/新轮次清零，不串轮。 |
| `personal.v1.output` / `text_result` | `id`, `text`, `metadata?` | 15/06 | 按请求 `id` 去重渲染同房文字答复与来源卡片，零扬声器输出。 |
| `personal.v1.output` / `bridge` | `turn?`, `text?` | 13 | 标记进入衔接短语/检索阶段，单独记录 `bridgeCaptionAt`/`bridgeAudioAt`，与正式首音 `formalAudioAt` 分开计时；若在正式字幕前被打断，整轮作废。 |
| `personal.v1.output` / `turn_cancelled` | `turn?`, `cancelled_turns?` | 13 | 同步取消轮次集合，丢弃迟到字幕和来源。 |
| `personal.v1.output` / `hotwords_updated` | `version`, `count` | 13 | 记录热词表版本回执（`Voice.debugState().hotwordVersion`）。 |
| `personal.v1.output` / `session_mode` | `id?`, `night_whisper` (`bool`), `barge_mode?`, `scope?` | 34/14 | 按钮回报须匹配最新配置请求 ID。明确语音指令由当前 Worker 主动推送，无请求 ID。手机更新界面和本通增益（0.38，再乘当前路由上限），不回发同一变更。私人合成端同时调整音量，新房恢复标准档。 |
| `personal.v1.output` / `voice_result` 或 `text_result` | `metadata.saved_note`（已提交的私人笔记 ID） | 21、34 | Brain 在事务提交后附回执，Worker 验证工具、提交标记及笔记 ID。手机按原轮次或文字请求核对，重复回执至多提示一次。夜间语音播短确认音，文字请求仅更新保存状态。 |
| `personal.v1.output` / `action_receipt` | `id`, `ok`, `needs_choice?`, `message`, `confirm_sound?` | 34 | 仅当 `ok === true && !needs_choice && confirm_sound !== false` 时播放一次短确认音并出字幕；失败或需选择时绝不响成功音，直接显示原因。 |
| `personal.v1.output` / `reminder_sync` \| `reminder_snooze` \| `reminder_cancel` \| `reminder_ack` \| `subscription_update` | 见 `NightReminderManager` 字段 | 23 | 调度/延后/取消/确认本机系统通知，或按 `A,A,B,B` 去重与勿扰判定处理订阅更新，并回发 `reminder_receipt`。 |
| `state` / `k: "searching"` \| `"speaking"` | `searching`/`speaking`, `turn?` | 13/14 | 更新状态；`tap` 模式下播报期自动静音本地麦上行防旁人/电视误打断。 |

## 4. 反向 RPC（Worker → S24）

- `personal.avatar.v1`（已有）：`{ op: "inspect" | "express", ... }`
- `personal.calendar.v1`（新增，场景 24）：仅接受已验证同房 Worker 调用。
  - 请求：`{ op: "list" | "select" | "query" | "create" | "update" | "delete", calendarId?, eventId?, title?, startMs?, endMs?, timeZone?, description? }`
  - 响应：
    - 无读权限：`{ ok: false, code: "no_read_permission", message }`
    - 只读权限：`{ ok: false, code: "read_only", message }`
    - 时段冲突：`{ ok: false, code: "conflict", conflicts: [...], suggestions: [{ startMs, endMs, durationMinutes, timeZone, startIso, endIso }] }`（零写入）
    - 成功：`{ ok: true, code: "created" | "updated" | "deleted", eventId, calendarId, startMs, endMs, durationMinutes, timeZone, startIso, endIso }`（`update` 原地更新保留同一 `eventId`）

## 5. 为附件扩展预留的前端接线（供 `night-documents.js` / `NightDocuments.java` 独立接入）

- `window.Voice.registerOutputHandler(type, handlerFn)`：订阅自定义 `personal.v1.output` 下行类型。
- `window.Voice.sendInputFrame(body)`：向当前已验证同房 Worker 发送可靠 `personal.v1.input` 数据包。
- `window.NightDocuments.consumePendingAttachment()`：若存在，发文字轮时自动读取并单轮附带 `document_attachment`。
- `window.NightDocuments.openSource(sourceItem)`：点击来源卡片时优先尝试交由文档查看器打开（返回 `true` 即接管）。
