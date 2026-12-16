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
  4. **🔴 带状态副作用的语音意图（如语音切换风格模式 `style-intent.ts`，2026-12-16 `0006` 真机实证）**：严禁在投机轮直接写 DB（半句误命中会污染状态），**也严禁简单 `if (!isSpeculative)` 跳过**（Worker 命中 `S1v3` 直采后不再重发 `/chat/completions`，只调 `/v1/internal/speculative-persist`）——标准范式为「投机轮调只读 `previewVoiceStyle` 生成播报短句 + 预览 `styleRule`，正式 `/chat/completions` 或直采回调 `/v1/internal/speculative-persist`（判 `turnSummary.state !== 'completed'` 防重放）调 `applyVoiceStyle` 真实写库记账」；且确认短句（如 `已切换为安静模式。`）**严禁包裹 `【...】`**（会被 `stripUnspokenStageDirectionsForHistory` 当旁白整段剥空），新增 Brain 控制词前必须与 Worker `stop_variants.rs` 退房词表（如 `"安静一点"` 属 Worker 闭嘴退房词）交叉对撞防上游吞句。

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

- **离线唤醒“回复慢（~2.5~3s）”与“首句前半句被吞”收敛真值（2026-12-14 二轮闭环）**：
  1. **历史演进与 `14:29:57` 吞半句根因**：`v274` 初版 `320ms` → `v382` 临时拉到 `1600ms` → `v534`（`3c588141`）压回 `420ms` 后，`0021` 真机暴露用户在 `wake+500~600ms` 慢半拍连说 `"天空为什么是蓝色的"` 时被吞成 `"蓝色的"`。逐毫秒对账揭示双盲失聪区高达 **`1,529ms`（`439..1968ms`）**：不仅 `"在呢"` 播报占 `736ms`（`478..1214ms`），**播完后还白等了 `754ms`（`1214..1968ms`）才开麦**（因纯唤醒仍把 `2.44s` 无用静音拆成 61 个 chunk 上传给 Worker `stt1` 做空跑判空并重拉 `stt2`）。
  2. **三端收敛方案（`600ms` 默认 + 0-sample 零样本秒切 + 保留独立本地 `AudioTrack` + 后台动态调参）**：
     - **端侧窗口默认 `600ms`（词后 `~0.82s` 连说窗）+ 原子冻结 `tryFreezeForGreeting(requiredQuietMs)`**：覆盖 90%+ 自然换气连说；
     - **0-sample 零样本空交接（`empty_greet_handoff_enabled=true`）**：纯唤醒（`!localReceipt`）发 `begin(start=F, end=F, keep_from=F, local_receipt=false)` + `end(start=F, end=F)`（**0 个 PCM chunk**）。Worker `ordered_pcm.rs` 严格校验 `0 chunks / 0 samples / first_sample==keep_from==recv_next==start==end` 后走 `Action::EmptyGreetHandoff`，**跳过 `stt1` 静音上传与重拉，原位零延迟复用已预热的 `stt1`（`reuse_or_rebuild_idle_stt`，若空闲关闭则自动重建）**。生产 WebRTC 实测纯唤醒交接 RTT 从 `~754ms+` 压至 **`14.6ms`**，`"在呢"` 播完瞬间（`~1320ms`）即可无缝开麦，双盲窗从 `1,529ms` 砍半至 `~589ms`。
     - **🔴 Wire 协议兼容红线**：端侧 `FirstTurnHandoffObserver.kt:142` 硬校验 `session.input_phase` 的 `payload.reason == "first_turn_no_task"`（传其他字符串直接抛 `IllegalArgumentException` 废掉交接！），因此 Worker 线协议 `reason` **必须保持 `"first_turn_no_task"`**，仅通过日志/状态字段 `"empty_handoff": true` 与 `"decision_source": "client_greet_empty_handoff"` 区分零样本秒切。
     - **坚持保留独立本地 `AudioTrack` 播 `"在呢"` + 播完秒开麦（拒绝“边播边开麦”与“纯云端 RTC 播在呢”）**：RK3562 硬件无双讲参考回采，软件 WebRTC AEC3 在独立 `AudioTrack` 下无参考流必自激自听，而把 `"在呢"` 改走云端 RTC 会破坏弱网 100% 兜底确定性并引入首帧抖动。
  3. **Worker 管理后台可视化动态调参（`Worker 管理 → 🎙 语音链路 → ⚡ 唤醒与延时参数`）**：
     - Brain 持久化于 `config.db` `runtime_flag`（key: `xiaoke.voice_chain_tuning_v1`），接口 `GET / PUT / DELETE /api/admin/worker-voice/tuning`（支持 `420/500/600/680/1200ms` 五档预设 + 7 项微调，实时展示收益与风险边界）。
     - **双端下发免重启/免发包**：端侧参数（`greeting_speech_grace_ms` / `empty_greet_handoff_enabled` / `greeting_fresh_quiet_ms`）随 `/v1/device/session` 与 `/v1/device/session/prefetch` 顶层 `voice_tuning` 下发并由 `VoiceFirstTurnTuningStore` 持久化至 `SharedPreferences`；云端参数（`empty_greet_shortcut_enabled` / `filler_hedge_delay_ms` / `tts_first_clause_min` / `tts_lookahead_enabled` / `device_reply_exit_coalesce_ms`）写入签名 `agentMetadata.voice_tuning`，下一通会话即时生效。
  4. 再核设备 `ota.db` / `telemetry.db` 实际运行 `versionCode`：低于 `v532` 的旧包（如 `v466`）未启用 `shortCompleteWakePrompts = productMode`（`WakePromptAudibleEnd` 跳过本地 WAV 末尾 `400ms` 纯数字零静音），会比新版额外慢 `~400ms`。
- **🔴 本地人格音频 WAV 裁剪红线与 `ordered_pcm cancel` 协议陷阱**：
  1. **只准跳过纯数字零尾静音，严禁按振幅阈值（如 `|sample|<200`）硬裁讯飞 WAV 非零首尾**：`20ms` 波形审计实证中文塞擦音起音（如 `"在"` 首辅音 `"z"` 前 `20ms` `peak=117`）与句尾鼻音韵尾（`"呢"` 末 `60ms` `peak=208->56`）振幅均低于 `200`，硬裁仅省 `~90ms` 却会导致吞首字、句尾发闷和自然气口消失。
  2. **纯唤醒（`wake_only`）严禁改发 `ordered_pcm cancel`**：协议上 `cancel` 会返回 `outcome="cancelled"`，端侧 `FirstTurnHandoffObserver` 映射为 `FirstTurnOutcome.FAILED -> needsRepeatPrompt=true` 误播 `"请再说一遍。"`；保持标准 `begin + end` 在 `420ms` 窗口下于本地欢迎语播完前即可在后台收到 `no_task(wake_only)` 并无感切回 `rtc`。
- **`v532+` 点屏/语令统一退房合同与 Worker 四项收口（`19f02d33`）**：
  - `v532` 起点屏退房（`reason="touch_exit"`）与控设完成退房（`reason="device_command_completed"`）统一先发 `xiaoke.voice.control` `type="cancel"` → mute → disconnect：
    1. **`succeeded` 确认语 `140ms` 退房合并窗（`say_defer.rs`）**：控设 `succeeded` 后缓冲 `140ms`（或显式 `will_exit: true` 立即抑制），窗口内收到退房 `cancel`/断连则跳过 `"好嘞，调好啦"` 零讯飞 TTS 浪费（日志锚 `suppressed_device_reply=true`）；非退房轮仅延 `140ms` 照常播报。
    2. **终态退房锁门（`control.rs` / `pipeline.rs` / `ready_confirm.rs`）**：任意 `cancel` 立即终止在途 `S1v3` 投机流；`touch_exit` / `device_command_completed` 立即封死 `session_close` 输入门并将 `ready_confirm` 置 `Closed`，防退房尾窗漏入半截 ASR 废轮。
    3. **`MuteWarnGate` `350ms` 退房静音消噪（`job.rs`）**：退房前后 `350ms` 内的 `TrackMuted` 降为 `DEBUG`，仅持续存活 `>=350ms` 仍静音（如意外息屏夺麦）才打 `WARN`。
    4. **口语调音同义词归一（`device_intent.rs`）**：`"调节到/调整到/调成/设成/设置到"` 统一归一为 `"调到"`，解决 `"音量调节到10"` 漏入 LLM 的边角。

## 6. `v538~v542` 早开麦零吞字、开场回声精准收敛、天气口播净化与反过度工程化铁律（2026-12-16）

- **🔴 反过度工程化铁律（最高协作纪律）**：
  1. **先跑起来再迭代，修真实问题而非穷举合成幻象**：双引擎评审与实现严格聚焦有生产日志/真机证据的主路径问题与 P0 风险（崩溃/丢数据/失声/越权），**最多 1～2 轮有界收敛**，严禁为“多重极端异常叠加 + 罕见合成句式”堆叠复杂状态机、拖慢主线交付。
  2. **最小改动面优先**：能利用现成状态标志（如 `ordered_empty_greet_handoff`）10～20 行纯函数在云端热修闭环的，绝不扩协议、不逼端侧重发 APK。
- **纯唤醒播完即开麦零吞字与签票 `RPM=0`（`v538~v542`）**：
  - Brain `DEVICE_SESSION_RPM=0`、`DEVICE_SESSION_PREFETCH_RPM=0`（`<=0` 彻底不限流、独立分桶），下发 `"empty_greet_early_mic_v1"`；端侧本地欢迎语播完 `0ms` 解开 `capture_silence` 推 RTP，Worker 用 `3,000ms`（`48,000` 样本）`early_mic` 环形预缓冲无损回灌热 `stt1`。
  - `kidshub-ai---godot` 中 `v540`（`2022fcf3`）与 `v541`（`d170cd30` G2 `terminalExitTraceId` 终态退房 ACK 跨会话保护）语音栈在 **`v542`（`3b5b2a1e`，`1.2.2-canary.542`）** 已 100% 无损合包。
- **开场 15s 本地欢迎语回声门误杀「你好」根治与时间窗边界（`textproc.rs` / `pipeline.rs`）**：
  - **事故根因**：`textproc::local_audio_echo_hit` 早期假设“「你好」不是任何招呼语子串”，后因词库加入 `greeting.cover_open`（`「灯亮啦，你好呀。」`）与 `greeting.builtin`（`「哎，你好呀。」`），全槽位混装 + `2~3` 字 `contains` 子串匹配导致普通唤醒后 15s 内用户说「你好」100% 被误吞并撤回字幕。
  - **方案 A 真值**：当 `ordered_empty_greet_handoff == true`（普通唤醒捂麦交接完成）时，`is_normal_wake_echo_slot_allowed` 仅允许对撞 `greeting.normal` / `greeting.builtin`（自动排除 `cover_open` / `presence_return`），且 `is_human_opening_greeting_exempt` 豁免整句 `"你好" | "你好呀" | "你好啊"`。
  - **严禁盲目将 15s 窗口砍到 `2.5~3.0s`**：独立本地播放通道不进 RTC AEC 参考流，真实长欢迎语回声到达判停点的物理上界 = `最长欢迎语(3.0~3.2s) + ASR定稿(0.3~0.5s) + EOU判停(0.6~0.9s) ≈ 4.0~4.8s`；砍到 `2.5~3.0s` 会导致开盖长欢迎语与旧版未捂麦 APK 穿窗自激。
- **天气查询精准化、口播净化、打断实播截断与动态 `80%-TTL` DNS 保温**：
  - 查天气工具轮禁播重复衔接词消除重叠；墨迹+百度双源融合并**隐藏“百度天气预报”来源口播**；
  - 打断轮经 `POST /v1/internal/spoken-truncate` 按真实已播文本截断对话与记忆账本；
  - Worker `voice_connect` 按上游真实 TTL 的 `80%`（`1s~45s`）动态刷新 DNS 缓存。
