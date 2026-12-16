# P003 小可实时语音 P0/P1 提速、0006 真机复盘优化与火山 12 模型赛马实测回执（2026-12-11）

## 1. 结论与生产现态

- **阶段状态**：P0（3 项）+ P1 第一梯队（6 项）+ `BJP00326070804800006` 真机复盘第一部分服务端/Worker 优化（5 项）已 **100% 生产上线并通过三通道（音频 / 字幕 / metrics）E2E 验收**；代码已合入统一 `main`。端侧 APK 相关项按川哥要求暂缓。
- **现役生产锚点（固化时刻 `2026-12-11 16:10 CST`）**：
  - **Brain（`8.218.26.17` `p003-voice`）**：分支 `codex/p003-brain-p1-20261211`（`832a5c27`），PM2 `online`，火山 Coding Plan 订阅续费后双路赛马恢复（`[race] won_by=fallback ttft_ms=323~450ms`，`InvalidSubscription=0`）。回滚脚本：`/opt/p003/server/backups/p1-voice-opt-20261211/rollback-brain-p1.sh`。
  - **Worker（`64.90.13.177` `voice-worker-rust`）**：分支 `codex/p003-voice-p2-20261211`（`0a3917e3`，含 `ca372e31` + `09b7bcee`），二进制 SHA-256 `ab04e634c35733d90444b0e18f9c091fdc7f6a9de960fefbe64d1a89f2d208c4`（`MainPID=2934848, NRestarts=0`）。回滚脚本：`/root/rust-worker/backups/p2-voice-opt-20261211/rollback-worker-p2.sh`。

---

## 2. 已上线改动矩阵与验收证据

| 批次 | 端 | 核心改动 | 关键验收指标 / 线上证据 |
| :--- | :--- | :--- | :--- |
| **P0**（`ca372e31` + env） | Worker | 快车道判停（`MIN_ENDPOINTING_DELAY=0.40`, `MAX=0.95`, `POC_EOU_UNLIKELY_THRESHOLD=0.32`）、非零风格策略保留 `boost`/`device` 必播垫音、讯飞真流式 + 首句逗号早切 | 判停进入 `400~650ms` 档，非静音风格档打断与设备控制承接音不丢失 |
| **P1 第一梯队**（`832a5c27`） | Brain | ① `dns.setDefaultResultOrder('ipv4first')` + 内置 `undici` `60s` Keep-Alive 连接池（`src/net-tuning.ts`）；② `companion-kg` `<4` 字非主题 0ms 快跳 + 128 条向量 LRU + `160ms` 超时 + 与 `arkContext` `Promise.all` 并行；③ `/v1/device/session` Twirp `CreateRoom` 显式建房预派单；④ `X-Xiaoke-Speculative: 1` 废轮禁写库 + 断连即 `abortUpstream` + `/v1/internal/speculative-persist` 命中补落库 | 单测 `p1-voice-optimizations.test.ts` `4/4` + `device-session.test.ts` `45/45` 全绿；线上进房 `input_ready=384.8ms` / `output_ready=288.5ms`，`companion-kg` 命中轮总 TTFT `489.7ms` |
| **P1 第一梯队**（`09b7bcee`） | Worker | ① 火山 ASR `100ms` 分片（`VOLC_ASR_SEGMENT_MS=100`）；② `S1v3` 句尾弱语气词容错命中 + 命中后异步调 `speculative-persist`；③ `580ms` 慢轮自适应兜底垫音（快轮零垫音直出）；④ 开场单字回声门收窄至首轮回复前 `4.5s`；⑤ 长回复（`>=80` 字）附和词播放尾窗保护 + `BACKCHANNEL_MODE=enforce` | `home-studio` 单测 `619/619` 全绿；线上快轮 `733ms` 零垫音直出、慢轮 `580ms` 精准兜底、`5.89s` 单字 `"好"` 正常放行、长故事插 `"对呀"` 不误断且说 `"停"` 秒停 |
| **0006 复盘第一部分**（`0a3917e3` + 火山续费） | Brain + Worker | ① 火山方舟 Coding Plan 续费恢复备路赛马；② RTC `S1v3 preflight` 同步预热讯飞 TTS；③ 天气路由剥离无逗号口语前缀（`"嗯"`）与泛方位词（`"外面"`等）走设备 IP 城市自动定位；④ 明确完整短问句（`"现在几点"`等）豁免 `950ms` 慢判停；⑤ 首句子句早切扩展 `：` 与 `——` 并调优 `TTS_FIRST_CLAUSE_MIN=4` | `home-studio` 单测 `621/621` 全绿；线上 E2E 房间 `sn-BJP00326121199999901-1796974685`：`"现在几点"` `stt_ms=648ms -> eou_ms=651ms`（快出 `316~560ms`），`used_warm=true, prewarm_wait_ms=0ms, first_pcm_ms=250ms` |

---

## 3. `aliyun-hk` 生产同机火山 Coding Plan 12 模型赛马实测真值

测试条件：`8.218.26.17` 直连 `https://ark.cn-beijing.volces.com/api/coding/v3`（对照主路 `https://api.deepseek.com/v1`），注入真实 K1 人设+方舟+知识图谱 `~1,800` 字 System Prompt 与多轮历史，`thinking: { type: "disabled" }`，Keep-Alive 热连接池 + `net.setDefaultAutoSelectFamily(false)`：

| 排名 | 线路 / 模型 | 成功率 | 首字最快 | 首字 TTFT P50 | 首句可播 P50 | 流式吞吐 | 思考泄漏 | 结论 |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **1** | 火山 **`doubao-seed-2.0-mini`**（现役备路） | **6/6** | **269ms** | **305ms** | **515ms** | **96 字/s** | 0 | **断层最快，保持现役不换模** |
| *主路* | 官方直连 **`deepseek-v4-flash`**（现役主路） | **6/6** | **271ms** | **478ms** | **605ms** | **173~196 字/s** | 0 | 高吞吐 + 火山抖动时 ~400ms 反超削尾，与 `2.0-mini` 互补最佳 |
| 2 | 火山 `doubao-seed-2.1-lite` | 6/6 | 612ms | 820ms | 1,110ms | 58 字/s | 0 | 全模态底座偏重，慢 `515ms` |
| 3 | 火山 `deepseek-v4.1-flash` | 6/6 | 737ms | 939ms | 1,003ms | 104 字/s | 0 | 火山网关侧最快 DeepSeek，仍比 `2.0-mini` 慢 `634ms` |
| 4 | 火山 `doubao-seed-2.1-pro` | 3/5 | 909ms | 994ms | 1,223ms | 54 字/s | 0 | Pro 推理重、吞吐慢 |
| 5 | 火山 `deepseek-v4.1-flash-economy` | 6/6 | 811ms | 1,001ms | 1,013ms | 80 字/s | 0 | 经济池排队再慢 `60~200ms` |
| 6 | 火山 `deepseek-v4-flash` | 5/5 | 816ms | 1,070ms | 1,345ms | 74 字/s | 0 | 同模型经火山转发比官方直连慢一倍多 |
| 7 | 火山 `glm-5.4` | 5/5 | 813ms | 1,498ms | 1,847ms | 62 字/s | 63 字 | 偶发无视 `thinking:disabled` 偷跑思考 |
| 8 | 火山 `deepseek-v4-pro` | 2/2 | 1,377ms | 1,523ms | 2,181ms | 40 字/s | 0 | 重推理模型，不适合实时语音 |
| 9 | 火山 `doubao-seed-evolving` | 3/5 | 1,050ms | 1,823ms | 2,367ms | 46 字/s | 0 | 首字 1.8s+ 太慢 |
| 10 | 火山 `glm-5.3-flash` | 3/5 | 5,604ms | 6,945ms | 6,780ms | 84 字/s | **2,456 字** | **排雷禁用**：完全无视 `thinking:disabled` 强吐思考流 |
| 11 | 火山 `glm-5.3` | 0/2 | — | >12,000ms | — | — | 重度思考 | **排雷禁用**：12s 内零可播正文 |
| 12 | 火山 `kimi-k3.1-pro` | 0/2 | — | HTTP 400 | — | — | — | **排雷禁用**：强制锁死 `temperature=0.6` |

---

## 4. 经验教训与防复发沉淀

1. **讲故事中途断线必须先对撞端侧退房原因与 MCU 状态**：`0006` 在 `14:56:24.9` 讲故事中断并非 LLM/TTS 断流，而是 MCU `workState` 瞬变（`volume_percent 5->0`）触发端侧发 `CLIENT_REQUEST_LEAVE` 主动退房；排障必须先查 LiveKit disconnect reason 与端侧 `diaglog`，勿盲改服务端超时。
2. **双路赛马备路欠费属于“静默退化”**：火山 Coding Plan 欠费报 `403 InvalidSubscription` 时主路 DeepSeek 仍能顶住，外显不报错但失去 `305ms` 抢首字与削尾保护；巡检看 `[race] won_by=fallback` 占比突降为 0 即查备路额度。
3. **Node 20+/22 无 IPv6 主机仅设 `ipv4first` 不够**：`net.Socket` 默认开启 `autoSelectFamily=true`（Happy Eyeballs），冷连接仍会交错发起 `AAAA` IPv6 建连尝试造成长尾抖动；必须同时调用 `net.setDefaultAutoSelectFamily(false)`。
4. **投机生成（S1v3）必须前后端联合做副作用隔离**：前端发 `X-Xiaoke-Speculative: 1`，后端跳过落库与记忆抽取并在连接断开时立即 `abortUpstream`，命中后再走 `/v1/internal/speculative-persist` 补写库，既拿投机低延迟又零脏数据、零算力浪费。
