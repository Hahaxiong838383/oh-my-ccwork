# P003 小可实时语音 v532 退房收口上线与离线唤醒 420ms 提速补丁归档回执（2026-12-14）

## 1. 结论与当前终态

- **服务端 / Worker 侧（已上线生产并经 18 房真机流量验证）**：
  - 针对端侧 `v532` 点屏退房与控设完成退房统一改走标准退房序列（先发 `xiaoke.voice.control` `type="cancel"` → mute → disconnect），已完成 Rust Worker 四项收口优化（Commit `19f02d33`），零在途部署至 `64.90.13.177`（`voice-worker-rust` `MainPID=3122146`，`NRestarts=0`）。
  - 线上 3 房正负向 WebRTC E2E 自检 + `0006`/`0021` 18 个真机房间实测：**`10/10` 调音退房轮全部命中 `suppressed_device_reply=true`（零讯飞 TTS 浪费），`18/18` 房间 `0 WARN / 0 ERROR`**。
- **端侧 Android 侧（420ms 独立补丁已推送远端并完成转交留档）**：
  - 针对 `0021`（`v532`）与 `0006`（`v466`）离线唤醒“小可小可”后回复接近 3 秒的反馈，全链路对账实锤云端正常（签票 `8~9ms` / 派单 `188~241ms` / LLM TTFT `195~321ms` / TTS TTFB `276~288ms`），瓶颈为端侧 `FirstTurnSession.DEFAULT_GREETING_SPEECH_GRACE_MS = 1_600L` 历史静默死等窗（12/15 唤醒房为纯唤醒 `no_task(wake_only)`，`trailing_quiet = 1,800~2,030ms`）。
  - 经 20ms WAV 波形审计排除有吞首字辅音与鼻音韵尾风险的服务端 WAV 非零裁剪方案，在 `kidshub-ai---godot` 基于 `v532`（`55881b731863`）推送分支 `fix/voice-first-turn-greeting-grace-420ms-20261214`（Commit `493749228d62da6f7143a74da139121475e1fc57`），将窗口收敛至 **`420L`**（纯唤醒首字出声 `~2.0~2.5s -> ~0.82s`，净省 `1,180ms`），通过全模块 `2,097/2,097` JVM 单测与 `167/167` Python 契约测试，已通过交接单转交端侧合入 `v533+`。

---

## 2. 生产与代码锚点汇总

| 维度 | 坐标 / 锚点 |
|------|------------|
| **Worker 生产主机** | `64.90.13.177`（`voice-worker-rust.service`，`MainPID=3122146`，`NRestarts=0`） |
| **Worker 代码与产物** | `oh-my-ccwork` Commit `19f02d33`，二进制 SHA-256 `c4c661ff1a53d2c70f85b378435d2ac448694ffe8d522d649985f601cb18e610`（`678/678` 单测全绿） |
| **Worker 一键回滚锚** | `/root/rust-worker/backups/v532-exit-polish-20261214/rollback-worker-v532-exit-polish.sh`（回退至 P2 `a045c27f...`） |
| **Brain 生产状态** | `aliyun-hk`（`8.218.26.17`）`p003-voice` `online`（`pid=4007889, restarts=0`，本轮无需改动） |
| **Android 420ms 补丁** | `FUTURUS-ProductResearch/kidshub-ai---godot` 分支 `fix/voice-first-turn-greeting-grace-420ms-20261214`，Commit `493749228d62da6f7143a74da139121475e1fc57`（基线 `v532` `55881b731863`） |
| **端侧交接留档单** | `2-Projects/realtime-voice-agent/docs/P003-离线唤醒420ms提速补丁交接单-20261214.md` |

---

## 3. 本轮落地改动与技术决策矩阵

| 模块 | 问题 / 背景 | 落地实现与防呆边界 | 验证证据 |
|------|------------|-------------------|---------|
| **Worker 退房合并窗** (`say_defer.rs` / `job.rs`) | 语令控设 `succeeded` 后端侧立即发 `cancel(device_command_completed)` 退房，Worker 旧逻辑同步调讯飞 TTS 合成 `"好嘞，调好啦"` 随即被掐断浪费额度 | 新增 `140ms` 退房合并缓冲窗 + `will_exit: true` 显式标志兼容；窗口内收到终态退房 `cancel`/断连直接跳过合成，非退房轮仅延 `140ms` 正常播报确认语 | 线上 E2E 正负向全过；真机 10 轮音量控设退房 `10/10` 命中 `suppressed_device_reply=true` |
| **Worker 退房锁门与取消投机** (`control.rs` / `pipeline.rs` / `ready_confirm.rs`) | 点屏/控设退房 `cancel` 到达至房间物理拆除间存在 `100~300ms` 尾窗，旧逻辑未终止 `S1v3` 投机流也未锁输入门 | 解析 `cancel.reason` 白名单；任意 `cancel` 立即终止 `S1v3` 投机流；`touch_exit` / `device_command_completed` 立即封死 `session_close` 输入门并将 `ready_confirm` 置 `Closed` | 单元测试 + 线上 `touch_exit` E2E 零漏入废轮、零后台残留流 |
| **Worker 退房静音消噪** (`job.rs` `MuteWarnGate`) | 端侧退房前固定先 `setMicrophoneEnabled(false)`，导致每次正常退房必刷一条 `TrackMuted` `WARN` 淹没真故障 | `MuteWarnGate` 对退房前后 `350ms` 内的 `TrackMuted` 降级为 `DEBUG`；仅房间持续存活 `>=350ms` 仍静音（如意外息屏夺麦）才升级打 `WARN` | E2E `520ms` 真静音仍准时打 `WARN`；真机 18 房正常退房 `0 WARN` |
| **Worker 控设同义词归一** (`device_intent.rs`) | `0006` 真机曾说 `"音量调节到10"` 比精确表多 `"节"` 字落入 LLM 口头回复 | 归一化层扩充 `"调节到/调整到/调成/设成/设置到"` → `"调到"` 及口语数值表达 | `cargo test` `678/678` 全绿 |
| **Android 首轮欢迎语窗口** (`FirstTurnSession.kt`) | `v382` 临时拉大至 `1,600ms` 的静默等待窗在 `v383` 补齐 `96ms` `FirstTurnQuietGuard.speechPossible()` 后一直未回调 | `DEFAULT_GREETING_SPEECH_GRACE_MS: 1_600L -> 420L`（保留 `96ms` 校准能量快判 + `320ms` 新静音 `quietReady` 双护栏）；放弃 WAV 非零波形硬裁与纯唤醒 `ordered_pcm cancel` | `:payload:testDebugUnitTest` `2,097/2,097` + Python 契约 `167/167` 全绿 |

---

## 4. 关键经验教训沉淀

1. **纯离线唤醒慢响应先看 `ordered_pcm outcome` 再定端云责任**：当 `80%+` 唤醒房为 `no_task(wake_only)` 且 `trailing_quiet ≈ 1.8~2.0s` 时，延迟 100% 在端侧首轮静默等待窗与旧包本地 WAV 零静音尾，切忌在云端盲目大改或破坏音频协议。
2. **TTS 合成音频只裁“纯数字零静音”，绝不按振幅阈值硬裁非零首尾**：20ms 波形实测中文塞擦音起音（`"在"` 的 `"z"` `peak=117`）与句尾鼻音韵尾（`"呢"` `peak=208->56`）振幅极低，阈值硬裁仅省 `~90ms` 却极易吞首字、断尾音。
3. **协议状态码负向连带效应必查源码闭环**：`ordered_pcm cancel` 看似能省掉空音频包发送，但端侧 `FirstTurnHandoffObserver` 将 `cancelled` 映射为 `FAILED -> needsRepeatPrompt=true` 播报 `"请再说一遍。"`；`420ms` 窗口下标准 `begin+end` 在建房前已完成选择、在本地欢迎语播完前即切回 `rtc`，零协议风险。
4. **macOS 运行 `kidshub-ai---godot` JVM 单测路径铁律**：macOS 默认 `TMPDIR=/var/folders/...` 软链会触发 MCU/资源包套件 `mcu_path_alias_forbidden` 保护，必须指定 `-Djava.io.tmpdir=/private/tmp` 真实物理路径。
