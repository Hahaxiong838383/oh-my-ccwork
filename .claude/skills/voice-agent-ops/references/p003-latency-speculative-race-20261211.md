# P003 实时语音提速、投机隔离与双路赛马运维真值（2026-12-11）

## 1. 大脑双路赛马模型选型与静默退化排查

- **生产同机（`aliyun-hk` `8.218.26.17`）12 模型实测真值**：
  - 火山 Coding Plan（`/api/coding/v3`）最快模型为现役 **`doubao-seed-2.0-mini`**（热连接首字 TTFT P50 **`305ms`**、最快 `269ms`，首句可播 P50 `515ms`），断层领先第 2 名 `doubao-seed-2.1-lite`（`820ms`）与第 3 名火山托管 `deepseek-v4.1-flash`（`939ms`）。
  - 主路 DeepSeek 官方直连 **`deepseek-v4-flash`**（首字 P50 `478ms`、吞吐 `173~196 字/s`）与备路火山 `doubao-seed-2.0-mini` 互补最佳：常态火山快 `~170ms` 抢首字，火山偶发抖动时官方直连以 `~400ms` 反超并承担高吞吐长文本。
  - **换模红线排雷**：`glm-5.3-flash` / `glm-5.4` 会无视 `thinking: { type: "disabled" }` 偷跑 `reasoning_content`（`glm-5.3-flash` 强吐 2400+ 字思考致首声近 7s）；`kimi-k3.1-pro` 服务端锁死 `temperature=0.6`（传其他温度直接 HTTP 400）。
- **备路欠费静默退化判据**：火山 Coding Plan 到期/欠费返回 `403 InvalidSubscription` 时，赛马自动退化为单路 DeepSeek，表面对话不中断但长尾 TTFT 退化至 `1.0~1.8s`。排查命令：`pm2 logs p003-voice --lines 200 | grep -E "\[race\]|InvalidSubscription"`，若连续 `won_by=main` 且 `fallback` 为 0，优先核查备路订阅与 Key。

## 2. 无 IPv6 云主机 Node 20+/22 建连与会话预热铁律

- `aliyun-hk` 等无 IPv6 出网的云主机在 Node 20+/22 下，**仅调用 `dns.setDefaultResultOrder('ipv4first')` 不能阻止 IPv6 建连尝试**：Node `net.Socket` 默认 `autoSelectFamily=true`（Happy Eyeballs），冷连接时仍会交错探测 `AAAA` 地址造成长尾超时或抖动。
- **标准配置（`apps/server/src/net-tuning.ts`）**：
  1. 同时设置 `dns.setDefaultResultOrder('ipv4first')` + `net.setDefaultAutoSelectFamily?.(false)` + 全局 `undici.Agent` `60s` Keep-Alive 连接池；
  2. 在 `/v1/device/session` 与 `/session/prefetch` 签票阶段异步调用 `prewarmUpstreamPools()`（`35s` 冷却，发 `GET /models` 零 LLM token 建连）。
- **🔴 `undici` 热连接归池两坑（2026-12-11 P2 实证）**：
  1. **禁止对火山方舟 `/chat/completions` 发 `OPTIONS` 预热**：火山网关对 `OPTIONS` 返回带 `Content-Encoding: gzip` 的空包体，Node `undici` 解压触发 `Z_DATA_ERROR` 直接销毁底层 Socket，不仅没预热反而多建一次连接；必须用 `GET /models`。
  2. **`await res.arrayBuffer()` 返回当拍 Socket 尚未回到空闲池**：`undici` 在 body promise resolve 后的下一个事件循环 tick 才把连接挂回 idle pool，若立即发下一请求会新建第 2 条 TCP 连接（实测 `tcpConnections=2`）；排空 body 后加 `await new Promise<void>((r) => setImmediate(r))` 即可确定性复用同一条 TLS 连接（`tcpConnections=1`，冷 `888ms` -> 热 `67ms`）。

## 3. S1v3 静音抢跑（Speculative LLM）零副作用合同

- **问题**：Worker 在用户静音窗提前发起 S1v3 抢跑请求，若未命中被丢弃，传统路径仍会在 Brain 侧写入废对话历史、触发后台记忆抽取并继续跑完上游流。
- **双端合同**：
  1. Worker 抢跑请求携带 `X-Xiaoke-Speculative: 1`（`llm::stream_chat_speculative`），并容忍句尾弱语气词差异提升命中率；
  2. Brain 识别该头后跳过 `conversationStore` / `persona` / `memory` 落库，且监听 `stream.onAbort` 在 Worker 取消时立即 `abortUpstream()` 掐断上游 token 消耗；
  3. 仅当 Worker 真正采用该抢跑流且自然播报有效时，异步调用 `POST /v1/internal/speculative-persist` 补写本轮对话与成长状态（`0006` 真机日志锚：`[custom-llm][speculative-persist] account=device-BJP003... memory_excluded=false`）。

## 4. 判停、Lookahead=1 双缓冲 TTS、DNS Keep-Warm 与 L1g 语法控设（P2 收口真值）

- **明确完整短问句快车道**：像 `"现在几点"` 等结构完整短问句豁免 `950ms` `MAX_ENDPOINTING_DELAY` 慢车道，实测 `stt_ms=648ms -> eou_ms=651ms`，仅在 `vad_onset` 未重开口时提交防句中气口误切。
- **`Lookahead=1` 讯飞 TTS 句间双缓冲四条不变量（`pipeline.rs`，开关 `TTS_LOOKAHEAD_ENABLED` 默认 `true`）**：
  1. **先 `prep_tx.reserve().await` 拿槽位、再取 `warm` 连接并 `tokio::spawn`**：容量为 1 的 `mpsc` 通道若先 spawn 再 `send().await`，第 3 句任务会在阻塞等待 `send` 前提前起跑造成 `max_active=3` 抢占讯飞并发与预热连接；先 `reserve()` 可硬锁 `1 句当前播报 + 1 句后台预合成`（`max_active==2`）。
  2. **`AbortJoinOnDrop` 守护在途任务**：Barge-in 打断 drop 队列时立即 `abort()` 后台预合成协程，严禁未入轨预合成句写入 `progress` 或 `synth_text`（真机 19.2s 7 句长故事中途打断实测 `spoken_chars=78 / synth_chars=89`，句间 `underrun_count=0`）。
  3. **消费端流式转发 + 半途报错对账**：当前句必须通过流式 `rx` 边收边推 `pcm_tx`（绝不能等整句合成完再播，否则首句多加整句合成延迟）；且即使某句中途网络报错，只要已推过 `bytes > 0` 的部分 PCM，也必须调用 `progress.track(&sentence, bytes)`，保持 `played_samples -> spoken_chars` 截断坐标严格对齐。
- **Worker 45s DNS Keep-Warm（`P003_DNS_KEEPWARM_V1=1`）**：`voice_connect::spawn_dns_keepwarm_if_enabled()` 按上游 DNS 响应真实最短 TTL 缓存 `A` 记录（不强行延长短 TTL 防边缘摘流黑洞），每 `45s` 后台刷新；短 TTL 到期至下次刷新间的数秒空窗自动无感回退 `system_resolver`（`7~70ms`），常态命中 `resolver_path="keepwarm_cache" dns_ms=0`。
- **`L1g` 本地语法控设（`DEVICE_GRAMMAR_MODE=execute`）**：覆盖不在精确短语表内的自然口语变体（如 `0006` 真机 `"颜色调亮一点"` -> `label=4 brightness_up`），同时内置 `number` / `negation` / `question` / `story` 硬否决门（如 `"音量调节到10"` 触发 `device grammar veto: reason=number`，绝不误映射为相对调音）。
- **慢轮自适应兜底垫音与 `underrun` 判读**：快轮（首句 `<580ms` 切出）零垫音直出，超过 `580ms` 注入短思考音。注意：若打断轮先播了 `~1.0s` 短 `barge` 垫音而当轮 LLM TTFT `>1.1s`，`playout metrics` 会把“垫音播完→首句正文到达”之间的 `200~500ms` 气口计为 1 次 `first_underrun`，排障时对照 `filler playout done` 与 `tts provider first PCM observed` 时间戳即可区分“首句等 LLM 气口”与“正文句间断流”。
- **真机中途断讲先查退房信令**：遇到“讲故事讲一半停了”，先对撞 LiveKit 断连原因（如 `CLIENT_REQUEST_LEAVE`）与设备 `diaglog` 中 MCU `workState` / `volume_percent` 跳变（`0006` 实案为 `volume_percent 5->0` 触发端侧主动退房），确认非端侧退房后再查 Worker `playout metrics` 的 `ExitWhy` 与 `underrun`。

## 5. `v532+` 退房收口与离线唤醒首轮窗口真值（2026-12-14）

- **离线唤醒“回复慢（~2.5~3s）”三层归因铁律**：
  1. 先查 Worker `ordered_pcm` 日志 `outcome`：若大比例为 `no_task(wake_only)` 且 `trailing_quiet ≈ 1800~2030ms`（同时 Brain `/v1/device/session` `~8ms`、派单 `~200ms`），根因不在云端，而在**端侧首轮静默等待窗 `FirstTurnSession.DEFAULT_GREETING_SPEECH_GRACE_MS`**（`v274` 初版 `320ms` → `v382` 缺能量快判临时拉到 `1600ms` → `v383` 已补 `96ms` `FirstTurnQuietGuard.speechPossible()` 但未回调；`2026-12-14` 补丁 `49374922` 收回至 **`420ms`**，纯唤醒首字出声 `~0.82s`，保留词后 `~0.60~0.64s` One-Shot 连说窗与 `320ms` `quietReady` 新静音护栏）。
  2. 再核设备 `ota.db` / `telemetry.db` 实际运行 `versionCode`：低于 `v532` 的旧包（如 `v466`）未启用 `shortCompleteWakePrompts = productMode`（`WakePromptAudibleEnd` 跳过本地 WAV 末尾 `400ms` 纯数字零静音），会比新版额外慢 `~400ms`。
- **🔴 本地人格音频 WAV 裁剪红线与 `ordered_pcm cancel` 协议陷阱**：
  1. **只准跳过纯数字零尾静音，严禁按振幅阈值（如 `|sample|<200`）硬裁讯飞 WAV 非零首尾**：`20ms` 波形审计实证中文塞擦音起音（如 `"在"` 首辅音 `"z"` 前 `20ms` `peak=117`）与句尾鼻音韵尾（`"呢"` 末 `60ms` `peak=208->56`）振幅均低于 `200`，硬裁仅省 `~90ms` 却会导致吞首字、句尾发闷和自然气口消失。
  2. **纯唤醒（`wake_only`）严禁改发 `ordered_pcm cancel`**：协议上 `cancel` 会返回 `outcome="cancelled"`，端侧 `FirstTurnHandoffObserver` 映射为 `FirstTurnOutcome.FAILED -> needsRepeatPrompt=true` 误播 `"请再说一遍。"`；保持标准 `begin + end` 在 `420ms` 窗口下于本地欢迎语播完前即可在后台收到 `no_task(wake_only)` 并无感切回 `rtc`。
- **`v532+` 点屏/语令统一退房合同与 Worker 四项收口（`19f02d33`）**：
  - `v532` 起点屏退房（`reason="touch_exit"`）与控设完成退房（`reason="device_command_completed"`）统一先发 `xiaoke.voice.control` `type="cancel"` → mute → disconnect：
    1. **`succeeded` 确认语 `140ms` 退房合并窗（`say_defer.rs`）**：控设 `succeeded` 后缓冲 `140ms`（或显式 `will_exit: true` 立即抑制），窗口内收到退房 `cancel`/断连则跳过 `"好嘞，调好啦"` 零讯飞 TTS 浪费（日志锚 `suppressed_device_reply=true`）；非退房轮仅延 `140ms` 照常播报。
    2. **终态退房锁门（`control.rs` / `pipeline.rs` / `ready_confirm.rs`）**：任意 `cancel` 立即终止在途 `S1v3` 投机流；`touch_exit` / `device_command_completed` 立即封死 `session_close` 输入门并将 `ready_confirm` 置 `Closed`，防退房尾窗漏入半截 ASR 废轮。
    3. **`MuteWarnGate` `350ms` 退房静音消噪（`job.rs`）**：退房前后 `350ms` 内的 `TrackMuted` 降为 `DEBUG`，仅持续存活 `>=350ms` 仍静音（如意外息屏夺麦）才打 `WARN`。
    4. **口语调音同义词归一（`device_intent.rs`）**：`"调节到/调整到/调成/设成/设置到"` 统一归一为 `"调到"`，解决 `"音量调节到10"` 漏入 LLM 的边角。
