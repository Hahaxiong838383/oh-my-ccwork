# P003 实时语音提速、投机隔离与双路赛马运维真值（2026-12-11）

## 1. 大脑双路赛马模型选型与静默退化排查

- **生产同机（`aliyun-hk` `8.218.26.17`）12 模型实测真值**：
  - 火山 Coding Plan（`/api/coding/v3`）最快模型为现役 **`doubao-seed-2.0-mini`**（热连接首字 TTFT P50 **`305ms`**、最快 `269ms`，首句可播 P50 `515ms`），断层领先第 2 名 `doubao-seed-2.1-lite`（`820ms`）与第 3 名火山托管 `deepseek-v4.1-flash`（`939ms`）。
  - 主路 DeepSeek 官方直连 **`deepseek-v4-flash`**（首字 P50 `478ms`、吞吐 `173~196 字/s`）与备路火山 `doubao-seed-2.0-mini` 互补最佳：常态火山快 `~170ms` 抢首字，火山偶发抖动时官方直连以 `~400ms` 反超并承担高吞吐长文本。
  - **换模红线排雷**：`glm-5.3-flash` / `glm-5.4` 会无视 `thinking: { type: "disabled" }` 偷跑 `reasoning_content`（`glm-5.3-flash` 强吐 2400+ 字思考致首声近 7s）；`kimi-k3.1-pro` 服务端锁死 `temperature=0.6`（传其他温度直接 HTTP 400）。
- **备路欠费静默退化判据**：火山 Coding Plan 到期/欠费返回 `403 InvalidSubscription` 时，赛马自动退化为单路 DeepSeek，表面对话不中断但长尾 TTFT 退化至 `1.0~1.8s`。排查命令：`pm2 logs p003-voice --lines 200 | grep -E "\[race\]|InvalidSubscription"`，若连续 `won_by=main` 且 `fallback` 为 0，优先核查备路订阅与 Key。

## 2. 无 IPv6 云主机 Node 20+/22 建连铁律

- `aliyun-hk` 等无 IPv6 出网的云主机在 Node 20+/22 下，**仅调用 `dns.setDefaultResultOrder('ipv4first')` 不能阻止 IPv6 建连尝试**：Node `net.Socket` 默认 `autoSelectFamily=true`（Happy Eyeballs），冷连接时仍会交错探测 `AAAA` 地址造成长尾超时或抖动。
- **标准配置（`apps/server/src/net-tuning.ts`）**：必须同时设置 `dns.setDefaultResultOrder('ipv4first')` + `net.setDefaultAutoSelectFamily(false)` + 全局 `undici.Agent` `60s` Keep-Alive 连接池，并在 `/v1/device/session` 设备签票入房阶段异步预热上游 TLS 连接。

## 3. S1v3 静音抢跑（Speculative LLM）零副作用合同

- **问题**：Worker 在用户静音窗提前发起 S1v3 抢跑请求，若未命中被丢弃，传统路径仍会在 Brain 侧写入废对话历史、触发后台记忆抽取并继续跑完上游流。
- **双端合同**：
  1. Worker 抢跑请求携带 `X-Xiaoke-Speculative: 1`（`llm::stream_chat_speculative`），并容忍句尾弱语气词差异提升命中率；
  2. Brain 识别该头后跳过 `conversationStore` / `persona` / `memory` 落库，且监听 `stream.onAbort` 在 Worker 取消时立即 `abortUpstream()` 掐断上游 token 消耗；
  3. 仅当 Worker 真正采用该抢跑流且自然播报有效时，异步调用 `POST /v1/internal/speculative-persist` 补写本轮对话与成长状态。

## 4. 判停、预热、垫音与真机断线归因纪律

- **明确完整短问句快车道**：像 `"现在几点"` 等结构完整短问句豁免 `950ms` `MAX_ENDPOINTING_DELAY` 慢车道，实测 `stt_ms=648ms -> eou_ms=651ms`，仅在 `vad_onset` 未重开口时提交防句中气口误切。
- **讯飞 TTS 预热前移与句间双缓冲**：首句预热在 `S1v3 preflight` 阶段提前触发（`prewarm_wait_ms=0ms`）；多句播报若串行等待上一句 `synthesize` 收尾再发下一句，会因每句 `250~350ms` 讯飞首包空窗导致短首句后出现 `underrun`，须采用句间 `Lookahead=1` 并行预合成并严格按句序推进 `track(&sentence, bytes)`。
- **慢轮自适应兜底垫音**：快轮（首句 `<580ms` 切出）取消垫音直接播正文，超过 `580ms` 未切出首句再注入 `<=1150ms` 短思考音，兼顾快轮干脆度与慢轮体感响应。
- **真机中途断讲先查退房信令**：遇到“讲故事讲一半停了”，先对撞 LiveKit 断连原因（如 `CLIENT_REQUEST_LEAVE`）与设备 `diaglog` 中 MCU `workState` / `volume_percent` 跳变（`0006` 实案为 `volume_percent 5->0` 触发端侧主动退房），确认非端侧退房后再查 Worker `playout metrics` 的 `ExitWhy` 与 `underrun`。
