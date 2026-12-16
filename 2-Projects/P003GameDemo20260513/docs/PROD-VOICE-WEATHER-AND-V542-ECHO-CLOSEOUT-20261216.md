# P003 实时语音天气优化、开场回声修复与 `v542` 合包收口回执（2026-12-16）

## 一、本轮生产交付总览

针对 `0006`（`v540`）真机体验反馈与 `0003`（`v540`/`v541`）下午测试日志，已完成云端 Brain（`aliyun-hk` `8.218.26.17`）与 Rust Worker（`64.90.13.177`）全套生产优化热更新、真房探针验收，并输出端侧 `v542` 合包联调与全量 OTA 准出文档。

| 模块 | 生产节点 / 指纹 | 本轮上线核心优化 | 验证结果与回滚锚点 |
| :--- | :--- | :--- | :--- |
| **云端 Brain (`p003-voice`)** | `8.218.26.17:/opt/p003/server`<br>18 项服务端及测试脚本文件 | 1. **天气查询精准化与口播净化**：墨迹+百度双源融合校验，彻底隐藏“百度天气预报”来源口播；<br>2. **打断实播截断与记忆一致性**：新增 `/v1/internal/spoken-truncate`，仅按用户真实听到的已播文本对账历史与记忆抽取；<br>3. 保持 `DEVICE_SESSION_RPM=0` / `DEVICE_SESSION_PREFETCH_RPM=0` 零限流与 `"empty_greet_early_mic_v1"` 下发。 | `tsc --noEmit` 通过；`spoken-truncate.test.ts`（`43/43` 套件）、`baidu-weather.test.ts`、`moji-weather.test.ts` 全绿。<br>回滚：`/opt/p003/_backup/20261215-pre-weather-voice-polish/` |
| **云端 Rust Worker (`voice-worker-rust`)** | `64.90.13.177:/root/rust-worker`<br>`MainPID=3304918`<br>`md5: 9f143021d360b19008b4739c9400e367`<br>`sha256: 7dea2410...512d672` | 1. **开场 15s 本地欢迎语回声精准收敛（方案 A）**：普通唤醒（`ordered_empty_greet_handoff=true`）仅对撞 `greeting.normal` / `greeting.builtin`，排除 `greeting.cover_open` / `greeting.presence_return`，并豁免整句 `"你好"` / `"你好呀"` / `"你好啊"`；保留 15s 窗口防开盖长欢迎语（`≤3.2s` + ASR/EOU 延迟）穿窗自激；<br>2. **查天气工具轮禁重复衔接词**：消除衔接音与回应词重叠；<br>3. **动态 `80%-TTL` DNS 保温**（`1s~45s` 自适应刷新）。 | `cargo test` **`709 / 709` 通过**；生产真房探针 `E2E_NIHAO_PASS`（`AUDIBLE_FRAMES=127`, `dropped_total=0`）。<br>回滚：`/root/rust-worker/_backup/20261215-pre-nihao-echo-fix/` |
| **端侧 `v542` 合包联调** | `kidshub-ai---godot`<br>`codex/g1-settings-ui-20260915`<br>`1.2.2-canary.542`（`3b5b2a1e`） | 核实 `v540`（`2022fcf3` 早开麦零吞字）与 `v541`（`d170cd30` G2 终态退房 ACK 保护）在 `v542` 语音栈上 100% 无损合包，叠加 `3b5b2a1e` G2 橙红可领取礼盒修复。 | 联调与全量 OTA 准出文档：`2-Projects/realtime-voice-agent/docs/P003-v542合包优化与开场回声修复联调回执-20261215.md` |

---

## 二、核心经验教训沉淀（重点：反过度工程化）

1. **🔴 最高工程铁律：严禁过度工程化（先跑起来再迭代，修真实问题而非穷举合成幻象）**
   - **教训复盘**：在打断截断与记忆账本第二批优化中，多引擎交叉对抗评审一度陷入“多重极端故障叠加 + 罕见合成句式边界”的无限追尾（耗费数小时反复雕琢线上几乎零概率同时触发的合成反例）；而在排查 `0003` 下午 8 次「你好」无响应时，双端日志一拉出来，本质只是 `textproc.rs` 一条失效旧假设（`2~3` 字子串误命中 `greeting.cover_open`），**仅 ~20 行纯函数收敛就在 5 分钟内彻底根治**。
   - **执行硬边界**：
     1. **只修有真机/生产日志证据或明确高概率主路径风险的问题**，不为“三层并发异常同时发生”的纯理论合成反例堆叠状态机；
     2. **双引擎交叉评审最多 1～2 轮有界收敛**：P0（崩溃/丢数据/主链路失声/安全越权）必封堵，低概率语义长尾留给线上真实样本驱动迭代（“先跑起来再迭代，够用就行”）；
     3. **优先最小改动面方案**：能用现成标志（如 `ordered_empty_greet_handoff`）10 行纯函数解决的，绝不改协议、不扩状态机、不强制重发 APK。

2. **旧代码注释中的隐含假设随业务资产扩充会静默失效**
   - `textproc.rs` 早期写下 *“「你好」不是任何招呼语子串”* 时词库里确实没有「你好」；后续新增开盖欢迎语（`「灯亮啦，你好呀。」`）和内置兜底文案（`「哎，你好呀。」`）后，全槽位混装 + `2~3` 字 `contains` 子串匹配直接把用户最高频起手词封杀了 15 秒。
   - **准则**：回声词库比对必须**按当轮真实触发场景限定槽位作用域**（普通唤醒只对撞 `greeting.normal` / `greeting.builtin`），且高频用户起手短词（「你好」）需有显式正例单测守门。

3. **防自激时间窗须按完整物理链路算账，不能拍脑袋砍短**
   - 本地独立播放通道的欢迎语不进 RTC AEC 参考流，回声到达判停点的物理上界 = `最长欢迎语(3.0~3.2s) + ASR定稿(0.3~0.5s) + EOU判停(0.6~0.9s) ≈ 4.0~4.8s`。直接砍到 `2.5~3.0s` 会导致开盖长欢迎语穿窗自激；精准按槽位和词条豁免远优于盲缩全局时间窗。

---

## 三、2026-12-16 08:17 追加收口：语音切换四档风格模式（默认/话痨/安静/搞笑）生产热修

### 1. 实测问题与交付结果
针对 `BJP00326070804800006` 语音切档后台未变化，交叉对账定位并一次性闭环 4 项问题（Brain `8.218.26.17` `p003-voice` `pid=515469`，回滚 `/opt/p003/_backup/20261216-0815-style-voice-fix/`）：
- **补齐直呼模式名词表**（`src/style-intent.ts`）：新增 `安静/话痨/搞笑/默认/标准/正常 + 模式/风格/小可` 及 `退出/关闭/取消XX模式 -> default`，排除否定与“什么是XX模式”纯询问句（避免撞上 Worker `stop_variants.rs` 中将 `"安静一点"` 当退房吞句的冲突）。
- **投机隔离 + 直采回调落库**（`src/routes/custom-llm.ts`、`src/prompt-orchestrator.ts`）：`S1v3` 投机轮仅调只读 `previewVoiceStyle` 生成确认短句与预览风格，正式请求或直采回调 `/v1/internal/speculative-persist`（带幂等防重放）才调 `applyVoiceStyle` 写 `profile.db` 与 `growth_ledger`。
- **放宽防抖阈值**：默认 `VOICE_STYLE_COOLDOWN_MS=0`、`VOICE_STYLE_DAILY_MAX=100`（保留 env 覆盖能力），支持用户随时连续来回切档。
- **简短明确语音反馈**：纯切档口令免调上游 LLM 直接 SSE 播报 `已切换为XX模式。`（同档播报 `当前已经是XX模式啦。`），复合口令先播报 `已切换为XX模式。` 再按新风格回应后续问题。
- **验证证据**：`style-intent.test.ts` `121/121` + `style-intent-http.test.ts` 全绿；`0006` 真机实测非投机切 `chatty`（`daily_n=1`）与 `S1v3` 投机直采回调切 `funny`（`daily_n=2, speculative-persist persisted=true`）双路径均已在生产 `profile.db` 落库确认。

### 2. 新增经验沉淀
1. **双端词表交叉冲突必查**：给 Brain 增加语音控制词时，必须同时覆盖用户在 UI 看到的**直呼功能/模式名**，并与上游 Worker `stop_variants.rs` / `DEFAULT_EXIT_HOTWORDS` 对撞（防止如 `"安静一点"` 在 Worker 被当退房拦截而永远到不了 Brain）。
2. **`S1v3` 投机链路上带状态意图禁止简单 `if (!isSpeculative)` 一刀切跳过**：Worker 命中投机直采时不再重发 `/chat/completions`，只回调 `/v1/internal/speculative-persist`；带状态意图必须采用「投机轮只读预览出声 + 正式轮/直采回调幂等写库」双阶段范式。
3. **TTS/字幕确认文案禁用 `【...】` 方括号**：`conversation-store.ts` 的 `stripUnspokenStageDirectionsForHistory` 会将 `【...】` 当未播舞台旁白整段剥空，播报确认一律使用纯自然短句（如 `已切换为安静模式。`）。
