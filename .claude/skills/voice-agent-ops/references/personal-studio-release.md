# 小可私人版发布与排障

2026-11-25 的已验基线为 mycc 标签 `release/personal-voice/2026-11-25-local-five-voices`，指向 `3a88bb3d`。11 项运行实物见项目 `docs/personal-studio-release-20261125.json`，各自的运行镜像和源码提交分别核对。回退时使用对应服务的镜像和发布配置；Git 标签用于找回源码，不会自动回退容器、私有配置或数据库。

- Lucky 返回 403 时从用户实际网络验证域名、端口、TLS 与页面正文。私人配置工作室的子规则恢复为默认黑名单，公司出口可直接访问。改规则从单条完整 GET 起步，整条回读比较仅目标字段改变。匿名设置接口应为 401，再经相同出口实际登录读取状态、退出并复测旧会话。
- 音色生效以合成服务回读、真实通话的 Worker 音色回执和浏览器非零音轨三者为准。固定问句可做 ASR 回送检查。试听不修改配置，通话占用或心跳未知时不应用。修改后重启读回，验证选择持久化。
- P003 的签票、管理、供应商配置和发布物与私人实例独立。当主人要求复制供应商配置时，仅从明确的 P003 配置只读取需要字段，写入飞牛私人实例的独立存储，再核对源配置未变。密钥不出现在页面回读、Git、日志、回执和记忆中。

## 在线供应商的维护

个人后台是供应商目录的唯一写入端。Worker 和个人大脑按目录只读挂载，便于观察原子替换后的新修订。飞牛创建私密文件时显式设置并回读 0600。编辑时保持密钥输入框为空可保留已有值。个人大脑负责 DeepSeek、工具和记忆，Worker 按房间固定识别和合成的选择。

验收在线语音时组合两种识别与三种合成，从 Lucky 发起真实通话，同时核对输入字幕、回复字幕、Worker 的供应商名称与 PCM 交付、浏览器收到的非零音轨。测试结束后回读原来的三个选择。使用临时数据库验证模型切换后的跨房间记忆和成长，正式画像保留主人的真实数据。[供应商操作与实测](../../../../2-Projects/realtime-voice-agent/docs/个人后台在线供应商.md)

## 暗夜剧场的表情、查询追问与延时

**听声音核对表情。** 用个人后台当前选中的讯飞音色合成一句含提问、重音和停顿的话，仅记录回包字段名、音频帧数和首包耗时。V1.0.5 的抽样回包只含音频帧信息。客户端从当前句子的文字估计语气，远端音轨的实际音量变化驱动眼形与停顿；更换供应商或音色后重新核对字段。Worker 根据已播放的采样数发送分句字幕（`SG_a<轮次>_<句序>`），开始时发 interim，结束时发 final。收到即可显示，出声时应用对应表情；手机另估句长会把字幕和表情一起拖晚。用同一段中文音频比较新旧包的眼形类别，再验静音时字幕可读、问句出声时出现疑问表情、插话后旧句无法恢复。对应客户端测试是 `android-personal/tests/avatar.cjs` 与 `playback.cjs`。

**按原话连续测查询。** 从同一个房间先说「今天天气怎么样」，再说「就看看北京的呗」。验第二句确实进入天气工具，同时回读城市、目标日期、预报和出处。另开房间单说城市、原房间换话题后重试，验证上下文不会串用。V1.0.5 房内追问的有效期最长为 90 秒。A 股用「今天股票市场怎么样」接「那 A 股呢」，核对指数、来源以及行情自身的时间，开盘前也应播数据上的日期。按该轮的 ASR 原文、工具路由、来源数量及错误原因依次定位；澄清城市和回答能力范围时，空来源是预期结果。对已提交的联网任务，再核对 `answered`、`no_evidence` 或执行错误。独立天气备源要从飞牛运行环境验证同一站点、发布日期与目标日。最后另选一个需要网页检索的开放问题，核对答复引用的原文页面。

**把首声和正文分别计时。** 同一轮对齐停说、ASR 定稿、检索拿到有效来源、模型首个可朗读句、TTS 首包、客户端首个非静音音频与正文字幕。首声可能只是「我来查一下」；若要报告正文开始发声的时间，用远端音轨定位正文。保留计时起点、样本数以及测的是哪个环节。比较快速模式与默认推理时，同模型、同题目成对测量；语音房另存整轮指标。最后用正式 APK 内资产接入个人房间，验证有声、插话取消回执和下一问，再分别记录模拟器升级结果与 S24 实机反馈。

首次验证的数据和版本见[暗夜剧场 V1.0.5 发布回执](../../../../2-Projects/realtime-voice-agent/docs/personal-s24-query-prosody-release-20261127.json)。

## 私人版语音退出与挂断

复用 P003 的停播实现时，在个人语音房按私人版的交互验收。小可播报中说「退出」，确认播报停止，再直接问「现在几点」，应在同一房间听到回答并看到新字幕。小可聆听时也测一次。最后点「挂断」，确认通话结束。分别记录自动化房间测试和使用者的真机反馈。[V1.0.8 发布与验收记录](../../../../2-Projects/realtime-voice-agent/docs/personal-s24-exit-pulse-release-20261127.json)

## 安卓头像命名与实时换色

- 中文名只用于展示。在 `android-personal/assets/appearance.js` 维护头像、材质与表情的中文名，保留存盘的 `family`、`variant` 和原作者署名。同名皮肤保留可辨识的编号，例如「湖蓝（102）」。覆盖升级前先在旧版选定一个具体形象，升级后核对同一个 ID 和新显示名。
- 圆盘选择色相与饱和度，明暗单独调节。沿用 `color-wheel.js` 与 `night.js` 的预览和保存回调。手指按住移动时，直接更新主头像材质，保留纹理、明暗和眼睛。松手时保存并同步一次。拖动期间收到后台配色，继续显示手指所选颜色；取消拖动或切后台时恢复到最近已提交的颜色。未自定义过的头像保留原配色。
- 从 OTA 下载签名 APK 并解包，在 `android-personal/` 运行 `node tests/appearance.cjs <解包目录>/assets`。安卓验收用「番茄红电视」和带编号的「湖蓝（102）」分别覆盖两套渲染。等头像材质显示后按住色盘从红拖到绿，在抬手前采样**主头像区域**的像素，再抬手并重启应用核对保存色。回执里分别记录自动化覆盖范围、设备型号和使用者原话。[V1.0.13 发布与验收记录](../../../../2-Projects/realtime-voice-agent/docs/personal-s24-palette-v113-release-20261127.json)

## 头像动效与 OTA 验收

- **先查遮挡，再看运动。** 前后层对齐当前皮肤实际绘制的头部轮廓。固定同一个拖动位置和动画时刻，对比前景开、关两帧。眼睛移到极限并保持时，检查整个眼部区域以及头下的语音脉冲是否仍清晰。另取头部边缘检查前景确实可见，头部内部检查后层确实被遮挡。V1.0.21 曾在趣物偶转头时让粒子的光晕擦到眼睛，只看待机正面容易漏掉。遇到拖动回归，用旧 APK 的同一皮肤、手势和取样时刻作对照。
- **在有声的轮次验互动。** 用候选 APK 内的前端接入私人语音房，同步记录远端非静音 PCM、星尘强弱、字幕款式和轮次。在播报中插话，再接一个完整问答，核对插话延续原款、换轮按洗牌顺序切换。待机、仅有本地麦克风输入、远端播报分别取样，另验减动效和窄屏。
- **从旧包走一次用户的更新入口。** 先选一个非默认头像、皮肤和自定义色，再从旧版点「安装新版」，经系统安装器确认后重开。用 `adb shell pm path cc.hahaxiong.xiaoke.night` 定位实际安装的基础 APK，回拉整包并同公网 APK 核对 SHA256，核对签名证书。进入外观面板，逐一切四个系列，核对高亮卡片、主头像与保存色。把覆盖安装、应用内 OTA、模拟器记录和 S24 使用者反馈分别标明。

在 `android-personal/` 中，`tests/avatar-halo.cjs`、`tests/appearance-restore.cjs` 和 `tests/letter-field.cjs` 都可用 `node <脚本> <APK解包目录>/assets` 对发布资产回归。已验版本的样本、安装流程与整包摘要见 [V1.0.21 发布回执](../../../../2-Projects/realtime-voice-agent/docs/personal-s24-stardust-v121-release-20261207.json)。

## S24 外放路由抢占与 WebView 回放失声排障

**典型症状**：S24 通话双方字幕正常滚动、Worker 日志 `tts_xfyun` 与 `playout` 全播完、边缘 `SUBSCRIBER` UDP 无丢包、系统通话/媒体音量均非 0，但手机扬声器外放无声（`V1.0.22` 与 `V1.0.34` 曾两次出现，根治于 `V1.0.35` / `1000035`）。

- **根因三咬合（禁止只测 JVM 桩就宣称修完）**：
  1. **开麦前过早锁死 `selectedSpeaker`**：`enterCall()` 在 `getUserMedia` 前调用 `setCommunicationDevice(speaker)` 只是采集前默认路由；约 1.2s 后同进程 Chromium `AudioManagerAndroid` 打开原生 WebRTC `AudioRecord`（`VOICE_COMMUNICATION` + `echoCancellation:true`）时，在带听筒手机（`hasEarpiece()==true` 如 S24）上会重置通话路由偏向听筒。若 `captureStarted()` 因 `selectedSpeaker && route==SPEAKER` 直接短路返回，外放绑定立即失效。
  2. **超过 450ms 的迟到抢占与点按打断重开麦**：单次延迟检查管不住通话中途 AEC/系统切回听筒，且 `Room({stopMicTrackOnMute:true})` 在点按打断模式每次关开麦都会销毁重建 `AudioRecord`。`AudioGuard.java` 必须区分 `postCaptureSpeakerPinned` 与 `nativeRecordingActive`，在 `captureStarted`、`AudioRecordingCallback` 原生录音首次激活、`OnCommunicationDeviceChangedListener` 捕获到非拔耳机掉回 `EARPIECE/null`（带 120ms 防重入节流）、以及每轮新回复开口前 `NightBridge.observePlayback()` 四处闭环重绑扬声器；**耳机拔出（`speakerBlockedAfterUnplug=true`）严禁自动恢复外放**。
  3. **WebView 切通话 HAL 半途抢挂 `<audio>` 与 `rx_audio` 假阳性**：Agent 音轨比手机开麦早约 600ms 入房。若在 `setMicrophoneEnabled(true)` 切换 Android 全双工音频 HAL 的 ~220ms 窗口内抢先挂载 `<audio>`，且 `room.startAudio()` 在 `<audio>` 创建前空跑，三星 WebView 的 `WebRtcAudioRenderer` 会偶发冻结（`audio.paused===false` 但 `audio.currentTime` 停滞）；而用 SFU 远端 `peer.isSpeaking` 兜底能量表会伪造 `rx_audio`。`session.js` 必须用 `playbackArmed` 门控，等 `setMicrophoneEnabled(true)` + `captureStarted(false)` 完成后再 `syncPeers` 挂载 `<audio>` → `room.startAudio()`；`rx_audio` 须校验本地 PCM 或 `audio.currentTime > 0`；播放期若 `currentTime` 冻结 `>=950ms` 自动 detach/attach 重建一次输出流。
- **三层必过验收门**：
  1. `python3 android-personal/tests/speaker-route.py`（含 `--compare-notification`，覆盖开麦前锁死回归、迟到切听筒夺回、每轮 `observePlayback` 自愈、蓝牙优先、拔耳机防外放）+ `node tests/playback.cjs build/assets`（验证 `getUserMedia` 未完成前 `<audio>` 数为 0、完成后立即挂载并发 `observePlayback`）。
  2. 解包正式签名 APK 的 `assets/`，在 `home-studio` 起独立 PipeWire `null-audio-sink` + Chromium（禁用 `--mute-audio`）直连公网 `wss://pa.hahaxiong.cc:8666` 实测混音 PCM：核对时序 `captureStarted:false → mic_on → connected → rx_audio → observePlayback`，有声轮 `peak > 10000` / `msWithVoice >= 1000`，App 静音轮 `msWithVoice == 0`，`finally` 必吊销临时测试凭据。
  3. S24 真机 OTA 升级后回读飞牛 2 `night-ota` 的 `diagnostics.sqlite3`，确认 `version = 1000035+`、首秒上报 `out_speaker` 且整通零 `out_earpiece/out_unknown`。

证据与完整回执见 [V1.0.35 发布回执](../../../../2-Projects/realtime-voice-agent/docs/personal-s24-v135-speaker-fix-release-20261211.json) 与[复盘报告](../../../../2-Projects/realtime-voice-agent/docs/personal-s24-v135-retro-and-latency-acceptance-20261211.md)。

## 私人版三批低时延优化与实测基线

2026-12-11 完成私人版三批低时延改造 + `V1.0.34` 3D 纵深透视字幕（背景字符从远景 `#letter-field` 按近大远小穿入前景 `#letter-front` 汇聚成字）+ `V1.0.35` 外放根治；S24 真机 12 轮连续对话（`pv-8ef71771debcd6c1f00b7ef705484fb0`，含 6 次自然语音打断 + 1 轮联网检索）实测：**10 轮常规对话从火山 ASR 定稿到首帧音频入队最快 `267ms`、均值 `667ms`、中位数 `705ms`**；讯飞 TTS 全通 28 句 `provider_ttfb_ms` `145–229ms`（中位数 `187ms`，23/28 句热池 `prewarm_wait_ms=0ms`）。

- **高杠杆组合与排障锚点**：
  1. **签票预派单**（北京边缘 `ticket.py` `PERSONAL_TICKET_PREDISPATCH=1`）：签票即建房派单，将 Worker 入房（~104ms）藏入手机 WebRTC 建连窗（~800ms）。
  2. **只读 `S1v3` 静音投机 + `PreflightGate` 双时钟解耦**：用户句末停顿窗口提前向 `personal-brain` 发只读预生成，命中轮定稿后 `134–147ms` 即出首句、整轮首音 `410–424ms`。⚠️ **两坑勿复犯**：① `PreflightGate` 的文本静默时钟与音频静默时钟必须独立，混用同一时间戳会让投机静默失效；② 手机 WebRTC 采集带舒适底噪（`mean_amp ~350–560`），固定低阈值会永远判“仍在说话”，须保留舒适底噪自适应门限。
  3. **3 字首逗放行 + 讯飞 `PrewarmPool` + `Lookahead=1` 双句并发合成**：`Semaphore(2)` 在播第 N 句时并发预合成第 N+1 句，消除多句回复句间停顿；`spokenLead` 须包含「去/到/那去」等口语起手词，`stop_words()` 须排除「等会等会/等会儿」防误吞正常追问。
  4. **火山二遍 ASR `definite` 快提交 + `40ms` 分包 + `end_window_ms=180` + 19 项高频短词热词**，叠加 `personal-brain` 口语槽位直回与记忆抽取 `thinking:disabled` + `2200ms` 防抖（避免后台抽取占满连接拖慢下一轮主对话）。
- **诊断库与隐私日志判读铁律**：
  - `night-ota` 的 `diagnostics.sqlite3` 中 `events.ts` 是 **10 位秒级时间戳**，且 `events` 表为 `PRIMARY KEY (device, id) WITHOUT ROWID`（`id` 为随机 UUIDv4）——**同一秒内的 `mic_on`、`connected`、`rx_audio` 排序由随机 UUID 决定，严禁按 SQLite 行序推断亚秒先后**。
  - 私人版 `rust-worker/src/personal_log.rs` 会擦除自由文本，新增性能埋点必须走白名单数值字段（`key=123`），否则生产容器日志只剩行号。

## 私人版多租户记忆卡与真机低时延排障五锚点

2026-12-15 上线 `V1.0.36`（`1000036`，标签 `release/personal-voice/multitenant-memory-v1.0.36-20261215` → `b6a8f287`）：支持 `<=20` 多租户硬隔离（`tenant_provision.py` 签发/吊销、Worker `(owner, device)` 抢麦与媒体隔离、Brain `TenantContext` SQLite `account_id` 隔离且非主租户封禁本机智能家居/消息草稿/全局热词、EOT 线程锁 + `WORKER_MAX_JOBS=6`）、成人化情境记忆卡（`<=450` 字领域触发 + `due_at` 时间提示 + `<30min` 跨房间续聊桥接 + `S1v3` `/v1/speculative-settle` 归因）、`preferred_address` 称呼防漂移及 Android 普通文字 `store: true`（回执见 `docs/personal-multitenant-memory-v136-release-20261215.json`）。

- **飞牛 2 构建与运维两条铁律**：
  1. 飞牛 fnOS 默认镜像源 `docker.fnnas.com` 在 BuildKit 下会对本地缓存基础镜像请求远端元数据报 `403`；基于本地镜像层增量构建须用 `DOCKER_BUILDKIT=0 docker build --pull=false`。
  2. 远程 `sudo -S` 禁止与 `python3 - <<PY` 共抢 `stdin`；先把脚本写到 `/tmp/<task>.py`（`chmod 700`，执行完即删），再单喂密码跑 `sudo -S -p '' python3 /tmp/<task>.py`。
- **真机觉得“比公司版慢”时的五层必查锚点**（详见[取证复盘](../../../../2-Projects/realtime-voice-agent/docs/personal-v136-multitenant-memory-and-latency-forensics-20261215.md)）：
  1. **核 `S1v3` 真实触发率（勿只看源码默认，必用 `docker inspect` 查 `.Config.Env`）**：飞牛 2 `private/brain.env` 历史遗留了 `VOLC_PREFLIGHT_ENABLED=0`（早于只读投机上线），若 `compose.worker.yaml` 的 `environment:` 未显式覆写 `VOLC_PREFLIGHT_ENABLED: "1"`，整套 `S1v3` 会被 `env_file` 静默关死！同时排查 `VOLC_ASR_SEGMENT_MS` `.clamp(40, 200)` 及火山 `bigmodel_async` 免提底噪下 `fresh_anchor_ms`（`on_frame_with_vad` 放宽至 `280ms`）。
  2. **核 Brain 上游冷连接（首轮 `>2s`、后续 `<350ms` 必为此因）**：Worker 匿名 `hi` 预热不能停在 Brain 空返回，必须在 `/v1/handoff` / 匿名预热时对**当前生效的 `resolvePersonalLlm()` 上游**（如 `https://api.deepseek.com/v1/models`，切勿误碰已于 2026-12-14 下线的旧日本 CPA 域名；识别测试 mock 用 `globalThis.fetch.name !== 'fetch'`，勿用 `[native code]` 误杀 Node 内置 Undici fetch）执行 `GET /models` + `arrayBuffer()` + `setImmediate` 归还 60s 连接池，并开启 `net.setDefaultAutoSelectFamily(false)`。2026-12-15 上线 `p0lat-5f4dd82ab0c7` 后飞牛 2 实测首轮 DeepSeek `TTFT = 255ms`（从 `4230ms` 降至 `255ms`）。
  3. **核容器重建后的 `turn_id=0` 垫音合成风暴与开场白缓存**：`personal_cache` 落盘 `/var/cache/personal-voice/tts-cache/`（严格白名单 `is_cacheable_phrase` 仅允许固定开场白与承接短语，严禁任何私人日程/提醒/动态回复落盘；锁外 `spawn_blocking` + `PhraseSlot` 原子单飞防重）。
  4. **核讯飞预建连前移与 `personal-xiaoke` DNS 保温双栈竞速**：`S1v3` 触发即预建讯飞连接（9s 保鲜），`voice_connect` 45s TTL DNS 保温对 `AGENT_NAME=personal-xiaoke` 放行，且缓存 IPv4 建连（`800ms` 超时保护）并入 `dial_resolvers_with_keepwarm` 与 `50ms` IPv6 保持 RFC8305 双栈竞速。
  5. **核窄规则截胡自然口语与投机隔离**：`"哎我们认识多久了"` 直答首次互动日期+天数（实测 `23ms`）；`"我们都聊过什么了"` 交由会话记忆卡+近期历史自然总结；故事上下文说 `"换一个"` 走快判停并直接讲新故事；所有租户统一拦截家居/消息草稿/热词纠错投机，并按唯一 `spec_id` 精确核销 `/v1/speculative-settle`（发布回执见 `docs/personal-p0-latency-release-20261215.json`）。
   6. **核 P1-1 大脑双路竞速（DeepSeek + 火山方舟 Coding Plan）与流式过滤器同步切句**（2026-12-15 上线 `p1race-9a633898bc9b` / `p1race-01b8dbb5aaff`，标签 `release/personal-voice/p1-volc-race-20261215` → `ac5a8c83`）：`personal-brain` 通过 `private/service.env`（`0600`，勿写入 `compose.brain.yaml` `environment:` 防空串覆盖）挂载 `BRAIN_VOLC_LLM_API_KEY`（完整 46 位 `ark-...` 串），对接 `https://ark.cn-beijing.volces.com/api/coding/v3` 的 `doubao-seed-2.0-mini`（`thinking: { type: "disabled" }`，飞牛 2 热连接 `TTFT ~354ms`，双源连接池同步 `GET /models` 预热，`BRAIN_LLM_RACE_HEDGE_MS=260` 超时自动并发对冲、主路 5xx `0ms` 瞬时切换，`voice_llm_ms` 输出 `win=primary|volc,hedge=0|1`）；同时 `search-claim-stream.ts` 必须与 `voice-progress` / Rust `Segmenter` 同步在 `——` 处即时放行第一人称安全子句，`on_rtc_final_held` 收到二遍 `definite` final 与早期 interim `self.spec` 不一致时立即替换重投机（发布回执见 `docs/personal-p1-volc-race-release-20261215.json`）。
   7. **核 P1.5 晚高峰 `0ms` 真并行竞速、`S1v3` 尾词刷新、事件驱动即刻提交与打断脱钩核销**（2026-12-15 上线 `p15lat-6744bf26011c` / `p15lat-9b19898863a2`，标签 `release/personal-voice/p15-latency-settle-20261215` → `16a9f8e7`）：①晚高峰 `pv-5ddb591290a41a6eb64a498ea23e83af` 取证揭示 `140ms` `PreflightGate` 在倒数第二拍 interim 过早锁死 `sent=true` 会导致 `18/18` 轮 `replaced_stale=true`（有效 `lead_ms` 跌至 `30ms`），且 `260ms` 对冲阈值会让 `350ms` 的火山副路永远慢于 `380–550ms` 的 DeepSeek 主路（`win=volc` `0/20`）；现已升级为 **`BRAIN_LLM_RACE_HEDGE_MS=0` 零延迟双路并行**（`allowLookup=true` 联网候选句保留 `260ms` 主路工具优先窗口；`upstream.ts` 缓冲纯空白 SSE delta 防空白抢跑获胜、同路出字后忽略迟到 `tool_calls`，并设置多租户投机上限 `MAX_ACTIVE_SPECULATIVE=12` / `MAX_TENANT_SPECULATIVE=2`）+ **`VOLC_PREFLIGHT_SILENCE_MS=180` 与每句最多 1 次尾词 `60ms` 刷新重投机**；②`SttEvent::Final`（先排空同包 `try_recv` 批次防拆多段 final）与 `VadEvent::SpeechEnd` 达标时**事件驱动立即 `commit_turn`**，消除 `0–50ms` `commit_tick` 量化等待及 `0ms` 提前量的无效重投机，同时第 1 句在 `tokio::spawn` 前同步抢占 `local_warm` 热讯飞连接；③`BriefSpeech` / `voice-progress` / `search-claim-stream` / Rust `Segmenter` 四层统一支持带后随空格的英法半角 `, ` / `: `（首子句）与非缩写 `. `（`No.`/`Mr.`/`Dr.`/`e.g.` 缩写保护，且 `track()` 自动补回词间空格对齐 `chars_cum`）；④**投机轮语音打断防丢轮**：`turn.task.abort()` 不再吞掉 `/v1/speculative-settle`，改由房间级独立串行 `spec_settle_worker` + `FinalizeOnce` + `InFlightSentence` 首句半途估算 + Brain `personal_speculative_settled` SQLite 幂等表保底落库（发布回执见 `docs/personal-p15-latency-settle-release-20261215.json`）。
