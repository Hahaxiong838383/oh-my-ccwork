# P003 小可实时语音 600ms 零样本秒切、可视化动态调参后台与时序图收口回执（2026-12-14）

## 1. 结论与当前终态

- **云端 Brain & Worker 管理后台（已上线生产并经公网 Chromium 实测与川哥确认收口）**：
  - 上线 `GET / PUT / DELETE /api/admin/worker-voice/tuning`（持久化于 `config.db` `runtime_flag` `xiaoke.voice_chain_tuning_v1`），在 `/v1/device/session`、`/v1/device/session/prefetch` 顶层 `voice_tuning` 与签名 `agentMetadata.voice_tuning` 双通道下发，免重启 Worker、免重发 APK 即时热生效。
  - 上线 `https://kidshub-ai.hahaxiong.cc/admin/` → **`Worker 管理 → 🎙 语音链路 → ⚡ 唤醒与延时参数`** 可视化页：支持 `420 / 500 / 600[默认] / 680 / 1200ms` 五档快捷卡片 + 7 项滑杆/开关手动微调 + 实时联动收益/风险边界说明 + **四视图全链路唤醒与交接可视化双轨时序对比图**（修复 `voiceDiff` 未导出导致的挂载报错，公网无头 Chromium 实测 `pageerror=0, console.error=0`）。
- **云端 Rust Worker（已上线生产并经真实 WebRTC 双房探针验证）**：
  - 上线严格 0-sample `Action::EmptyGreetHandoff` 与 `reuse_or_rebuild_idle_stt` 原位复用热连接 `stt1`，及 `job.metadata.voice_tuning` 会话级动态覆盖；线协议保持 `session.input_phase.reason = "first_turn_no_task"` 100% 兼容存量 `v532~v534` APK。
  - 生产 `64.90.13.177` 实测：0-sample `begin(48000)+end(48000)` 交接 RTT 从旧版 `~754ms+` 压缩至 **`14.6 ms`**（`reused_stt1=true`），紧接提问 **`"天空为什么是蓝色的"` 完整识别零吞字**，播报 `underrun_count=0`。
- **端侧 Android 补丁（独立分支已推送远端并输出交接单，等待端侧发 `v535+` 包实测）**：
  - 基于端侧最新 `v534`（`0d37a4f2`）推送 `fix/voice-first-turn-600ms-empty-handoff-tuning-20261214`（Commit `eb4b7abcdb2372ad627d688f6c4d5fda2837c8c4`）：默认 `DEFAULT_GREETING_SPEECH_GRACE_MS = 600L`、单锁原子冻结 `tryFreezeForGreeting(requiredQuietMs)`、纯唤醒 0-sample `begin(F)+end(F)`、保留独立本地 `AudioTrack` 弱网 100% 兜底、接入云端 `voice_tuning` 本地 `SharedPreferences` 缓存，并在 `check_voice_wake_performance.py` 新增纯唤醒播后开麦 `after_prompt_gap_ms <= 120ms` 门禁；通过 `:payload:testDebugUnitTest` **`2,103/2,103`** 与 Python 契约/钩子 **`188/188`** 全绿。

---

## 2. 生产与代码锚点汇总

| 维度 | 坐标 / 锚点 |
|------|------------|
| **Brain 生产主机** | `aliyun-hk`（`8.218.26.17`）`p003-voice` `online`（`pid=129235`，`voice_tuning` 当前处于干净默认 `600ms` 均衡档 `source="default"`） |
| **管理后台静态页** | `/opt/p003/web/dist/admin/index.html`（`chmod 644`，公网 HTTPS `SHA256=b709a26c0cd108a31bccabc67a1fbb9d6ea43ff6c44a688c1ed08215092d75e6`，`LiveKit=0`） |
| **Brain & 后台回滚锚** | `/opt/p003/_backup/20261214-voice-tuning-600ms/rollback-brain-voice-tuning.sh`（另有静态页热修前备份 `admin-index.html.pre-diagram-hotfix`） |
| **Worker 生产主机** | `64.90.13.177`（`voice-worker-rust.service`，`MainPID=3169566`，`ActiveState=active`，`NRestarts=0`） |
| **Worker 二进制产物** | `/root/rust-worker/voice-rust-worker` `SHA256=17a13a575b558538103f74286f8a6d4990482a8c03805af820fef614eee01e52`（`682/682` 单测全绿，`4/4` 符号天花板通过） |
| **Worker 一键回滚锚** | `/root/rust-worker/backups/empty-greet-tuning-20261214/rollback-worker-empty-greet-tuning.sh`（回退至 `c4c661ff...`） |
| **`oh-my-ccwork` 主干** | PR #76（`ba469996`，三端核心代码与交接单）+ PR #77（`22b290ab`，后台 `voiceDiff` 修复与四场景可视化时序图）+ 本归档收口 PR |
| **Android `v535+` 补丁** | `FUTURUS-ProductResearch/kidshub-ai---godot` 分支 `fix/voice-first-turn-600ms-empty-handoff-tuning-20261214`，Commit **`eb4b7abcdb2372ad627d688f6c4d5fda2837c8c4`** |
| **端侧交接文档** | `2-Projects/realtime-voice-agent/docs/P003-离线唤醒600ms零样本秒切与后台动态调参补丁交接单-20261214.md` |

---

## 3. 本轮 6 条核心经验教训沉淀

1. **排“首句前半段被吞”必拆“本地播完→物理开麦”死等窗（`after_prompt_gap_ms`）**：
   - `v534`（`420ms`）`14:29:57` 吞掉 `"天空为什么是"` 的主凶不仅是 `420ms` 观察窗偏紧，更是本地 `"在呢"` 在 `1214ms` 播完后仍把 `2.44s` 无用静音拆 61 包上传云端判空并重拉 `stt2`，导致 **`1214..1968ms` 白捂麦 `754ms`（总双盲区 `1,529ms`）**。用 0-sample `begin(F)+end(F)` + 原位复用 `stt1` 将播后开麦压至 `~15ms` 才是治本解。
2. **RK3562 唤醒音架构双红线**：
   - 严禁在独立本地 `AudioTrack` 播 `"在呢"` 期间开麦（无硬件回采参考流，软件 WebRTC AEC3 必自激自听）；严禁废除本地音全改走云端 WebRTC 下行（弱网/慢建连会造成唤醒死寂黑洞）。
3. **扩展控制信令必查端侧解码器硬枚举**：
   - `FirstTurnHandoffObserver.kt:142` 硬校验 `session.input_phase` 的 `payload.reason == "first_turn_no_task"`（其他值直接抛异常废掉交接）。服务端新增快速分支时线协议枚举必须保持不变，通过扩展状态字段或日志标签区分以保障存量 APK 100% 兼容。
4. **DOM 内 Vue3（`admin/index.html`）渲染排雷铁律：单靠 `pageerror` 会漏掉模板绑定错误**：
   - Vue3 在 `v-if` 块渲染遇到未在 `setup() return` 导出的函数（如 `voiceDiff()`）时，内部 `handleError` 会把异常吞进 `console.error` 并静默丢弃整个 DOM 子树，`window.onerror` / Playwright `pageerror` 完全不触发！**发布前必须用无头 Chromium 登录并真实点击打开目标 Tab，同时断言 `pageerror == []` 且 `console.error == []` + 截图目视复核**。
5. **macOS `/tmp` 导出静态页 `scp` 权限铁律**：
   - macOS `/tmp` 新建文件默认 `0600`，`scp` 覆盖 Nginx 静态目录后 `www-data` 无读取权限会立即触发公网 `403 Forbidden`。静态单文件发布必须 `chmod 644` + `mv` 原子替换 + 公网 HTTPS `curl` SHA256 对撞。
6. **端侧多组件阈值参数必须同源透传**：
   - 动态配置 `greeting_fresh_quiet_ms` 时，必须同时驱动 `FirstTurnCapture` 的 Silero `quietMs` 与 `FirstTurnQuietGuard.greetingReady(requiredQuietMs)` 的 PCM 样本门限（`requiredQuietMs * 16L`），避免单改上层而底层守护锁死旧常量。
