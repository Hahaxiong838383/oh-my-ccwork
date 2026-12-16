# P003 小可实时语音 P2（服务端/Worker 第二梯队）生产上线与 0006 真机体验审计收口回执（2026-12-11）

## 1. 结论与生产终态

- **收口结论**：P2 全部 4 项服务端/Worker 优化（**P2-1** `Lookahead=1` 讯飞 TTS 句间双缓冲并行预合成、**P2-2** 大脑 Node 22 `autoSelectFamily=false` + 会话上游 TLS 连接池预热 & Worker 45s TTL 约束 DNS Keep-Warm、**P2-3** `L1g` `DEVICE_GRAMMAR_MODE=execute` 本地语法控设全量开启、**P2-4** 后台 `release_todo #2/#5` 状态闭环）已全部上线生产，完成合成 E2E 三通道探针验收及 **`BJP00326070804800006` 真机人工体验全量日志取证审计**，运行零异常，正式合入 `origin/main` 收口。
- **现役生产锚点（`2026-12-11 18:05 CST`）**：
  - **Brain（`8.218.26.17` `p003-voice`）**：`18de7971`（`src/net-tuning.ts`, `src/routes/device-session.ts`），PM2 `online`（`restarts=3` 自 `16:48` 上线起零重启，`unstable=0`，`InvalidSubscription=0`）。`config.db` 中 `release_todo #2`（`P003_DNS_KEEPWARM_V1`）与 `#5`（`DEVICE_GRAMMAR_MODE=execute`）均已标记 `done`。
    - 回滚锚：`/opt/p003/server/backups/p2-voice-opt-20261211/rollback-brain-p2.sh`（`before.sha256` 校验通过 + `release_todo.before.json`）。
  - **Worker（`64.90.13.177` `voice-worker-rust`）**：`18de7971`，`home-studio-mesh` `scripts/build-local.sh` 洁净编译产物 `sha256=a045c27f3944a01cc9792387cd2013aaebebef9c2c7a3d465b8d7752b0194cef`（`md5=8e9501402e62fd0751f0fa30aee1bc9c`，`GLIBC<=2.39, GLIBCXX<=3.4.33`），`MainPID=2938589`，`ActiveState=active`，`NRestarts=0`。
    - 现役新增开关：`TTS_LOOKAHEAD_ENABLED=1`（默认开启）、`DEVICE_GRAMMAR_MODE=execute`、`P003_DNS_KEEPWARM_V1=1`、`P003_ASYNC_DNS_V1=1`、`P003_ASR_CONNECT_RECOVERY_V1=1`、`P003_TTS_DNS_HEDGE_V1=1`、`P003_ASR_DNS_HEDGE_V1=1`。
    - 回滚锚：`/root/rust-worker/backups/p2-stage2-voice-opt-20261211/rollback-worker-p2-stage2.sh`（一键还原 `ab04e634...` 二进制与 env）。

---

## 2. P2 四项改动与单测/集成测试矩阵

| 编号 | 端 | 实施内容 | 自动化验证结果 |
| :--- | :--- | :--- | :--- |
| **P2-1** | Worker | `pipeline.rs` + `tts.rs` + `tts_xfyun.rs` + `filler.rs` 实现 `Lookahead=1` 句间双缓冲并行预合成：通过 `mpsc::channel(1)` + `prep_tx.reserve().await` 严格限制并发合成槽位 `<= 2`（1 句当前消费 + 1 句后台预合成）；`AbortJoinOnDrop` 确保 Barge-in 打断瞬间取消在途预合成且不污染 `progress`/`synth_text`；消费侧流式边收边播并处理半途报错已收 PCM 的 `track(&sentence, bytes)` 对齐 | `lookahead_tts_tests` `2/2` 通过（并发上限硬门 `max_active == 2` + 4 句 `280ms TTFB` 合成总墙钟 `< 750ms`），全量 `cargo test` **`675/675`** 全绿（含 23 项 Node+SQLite `voice_onboarding` 真联调） |
| **P2-2a** | Brain | `src/net-tuning.ts` 增加 `net.setDefaultAutoSelectFamily?.(false)` 彻底消除无 IPv6 云主机 Node 22 Happy Eyeballs 冷连接 `AAAA` 探测抖动；新增 `prewarmUpstreamPools()`（`GET /models` + `arrayBuffer()` + `setImmediate` 归还热套接字，`35s` 冷却、`0` LLM token 消耗），挂载于 `/v1/device/session` 与 `/session/prefetch` | `scripts/p2-voice-optimizations.test.ts` `3/3` 通过（`tcpConnections == 1` 热套接字 100% 复用证明），`device-session.test.ts` `45/45` + `p1-voice-optimizations.test.ts` `4/4` + `tsc --noEmit` 全绿 |
| **P2-2b** | Worker | `main.rs` 启用 `voice_connect::spawn_dns_keepwarm_if_enabled()`，启动即预热火山 ASR 与讯飞 TTS 域名 IPv4 `A` 记录，按上游真实最短 TTL 缓存并以 `45s` 周期后台刷新，同时开启 DNS Hedge 与 ASR 建连恢复 | `voice_connect::tests` `27/27` 全绿；线上 `keepwarm_cache` 命中 `dns_ms=0ms` |
| **P2-3** | Worker | `/root/rust-worker/rust-worker.env` 将 `DEVICE_GRAMMAR_MODE` 由 `observe` 切换为 `execute`，放开 `L1g` 槽位语法控设（保留数字/否定/疑问/故事等全部 veto 护栏） | 合成 E2E 正向 `"把灯弄亮一点吧"` `0.13ms` 命中 `brightness_up`，负向 `"灯光为什么不亮"` 命中 `negation_adj` veto 零误触发 |
| **P2-4** | Brain DB | 更新 `/opt/p003/server/data/config.db` `release_todo` `#2` 与 `#5` 为 `status='done'` 并落盘核验备注 | 管理台发布待办清单状态同步收口 |

---

## 3. `BJP00326070804800006` 真机体验全量日志取证报告（`16:53 ~ 18:02 CST`）

### 3.1 服务健康与稳定性总览
- **观察窗口**：`2026-12-11 16:53:00 ~ 18:02:30 CST`（共 70 分钟线上真实流量，覆盖体验机 `0006` 及常驻在线设备 `0004`、`0021`）。
- **稳定性指标**：
  - Worker `voice-worker-rust`：`NRestarts=0`、`0` panic、`0` `tts synthesize failed`、`0` `llm chat failed`（journal 中仅有的 `ERROR` 为设备空闲关房瞬间 WebRTC `publisher data channel closed unexpectedly` 正常拆除日志）。
  - Brain `p003-voice`：`restarts=0`（累计保持 `3` 不变）、`0` `InvalidSubscription`、`/v1/device/session` 签票与预派单响应稳定在 **`8~10ms`**。

### 3.2 `0006` 全部 7 个真机会话逐轮审计（`17:56:10 ~ 17:58:52 CST`）

| 会话 Room（尾号） | 时长 | 用户真机原话 / 操作 | 命中优化特性与关键耗时证据 | 播报 `underrun` |
| :--- | :---: | :--- | :--- | :---: |
| `...0006-1796982970` | 26s | ① `"哎现在天气怎么样"`<br>② `"嗯你讲一个长点的故事嘛"`<br>③ 播放中打断：`"颜色调亮一点"` | ① 天气后台检索首帧 `47ms` 承接，结果 `568` 帧播完；<br>② `581ms` 触发自适应短兜底垫音 `"稍等。"`，Brain `[race] won_by=main ttft_ms=665ms`；**`Lookahead=1` 连续并发预合成 4 句**（`connect_id=17..20` 全部 `used_warm=true, connect_ms=0`），播至 `607` 帧（6.1s）被主动打断；<br>③ **P2-3 `L1g` 语法层真机命中**：`'颜色调亮一点' -> label=4 action=brightness_up mode="execute"`（不在旧精确短语表内，靠 `L1g` 直接毫秒级控灯） | **3/3 轮均为 `0`** |
| `...0006-1796983008` | 43s | ① `"小可小可现在天气怎么样"`<br>② `"还不错你给我讲个故事"` -> 追补 `"长一点的"`<br>③ 听完 19.2s 后打断：`"换一个"`<br>④ `"小点声"` -> `"大点声"` | ① `ordered_pcm` 首轮 `eou_ms=19ms`，IP 自动定位天气播完 `816` 帧（8.2s）；<br>② Brain `[race] won_by=main ttft_ms=527ms`，首句逗号早切（`9` 字）+ **`Lookahead=1` 连续预合成 7 个长句**（`connect_id=26..32` `7/7 used_warm=true, connect_ms=0`，第 27 号连接在第 26 号后 `194ms` 即并发启动），**连续播放 `1,917` 帧（19.17 秒长故事）零句间卡顿**；中途 1 次 RTC `capture_frame InvalidState` 经内置重试窗口 `21ms`（`tries=1`）无感自愈；打断时 `spoken_chars=78 / synth_chars=89` 精准截断无预合成污染；<br>③ `"小点声"` 命中 `L1` `boundary_reached`（已在最低档），小可 `534ms` 语音温柔提示；`"大点声"` `L1` `succeeded` | **7/7 轮均为 `0`** |
| `...0006-1796983058` | 2s | `"小可小可大点声"` | ASR `keepwarm_cache` `dns_ms=0ms`（总建连 `162ms`），`L1` `semantic_label=37` `succeeded` | **`0`** |
| `...0006-1796983064` | 2s | `"小可小可音量调到30"` | ASR 双流 `keepwarm_cache` `dns_ms=0ms`（建连 `160ms/170ms`），`L1` `semantic_label=65` `121ms` `succeeded` | **`0`** |
| `...0006-1796983085` | 3s | `"小可小可暗一点"` | Brain 抢跑 `[race] won_by=fallback ttft_ms=416ms`；`L1` `semantic_label=6` MCU 调光确认 `succeeded` | **`0`** |
| `...0006-1796983099` | 9s | ① `"小可小可音量调节到10"`<br>② 端侧/二次指令 `[vad_label_61]` | ① **P2-3 `L1g` 数字护栏精准 veto**（`reason=number`，防误调相对音量），随即**命中 P1-2 `S1v3` 静音抢跑复用 + 火山备路胜出（`ttft_ms=436ms`）+ `[speculative-persist]` 异步补落库**，`body_ready_since_turn_ms=905ms` 播完 `320` 帧；<br>② `semantic_label=61`（音量 10%）`succeeded` | **2/2 轮均为 `0`** |
| `...0006-1796983129` | 2s | `"小可小可大点声"` | ASR 主流 `keepwarm_cache` `dns_ms=0ms`，`L1` `semantic_label=37` `succeeded` | **`0`** |

### 3.3 核心指标汇总与诚实边角观察
1. **句间断流清零**：`0006` 全部 `16/16` 轮播报（含 4 句与 7 句共 25+ 秒长故事）**`underrun_count=0, underrun_ms=0`**；讯飞热连接命中率 **`100%`（`20/20 used_warm=true, connect_ms=0`）**，首包 `provider_ttfb_ms` 稳定在 `241~343ms` 且被 `Lookahead=1` 完全隐藏在上一句播放窗内。
2. **大脑双路赛马健康**：上线后共 25 次 `[race]` 统计，火山 `doubao-seed-2.0-mini`（`fallback`）胜出 **16 次（64%，最快 `405ms`、常态 `405~459ms`）**，官方直连 `deepseek-v4-flash`（`main`）胜出 **9 次（36%，最快 `288ms`）**，双路互补正常。
3. **三个细微观察（非缺陷，留作后续体验微调参考）**：
   - **同义词小边角**：`"小可小可音量调节到10"` 比 L1 精确表 `"音量调到10"` 多一个 `"节"` 字，且 `L1g` 按设计 veto 含数字句，因此首轮走了 LLM 口头回复而非直接设硬件音量；后续可在 L1 归一化里把 `"调节到"` 归一为 `"调到"`。
   - **DNS 短 TTL 空窗平滑回退**：全时段 `keepwarm_cache` 命中 **52 次 `dns_ms=0ms`**；因火山边缘 GSLB 偶发返回 `<45s` 的短 TTL A 记录，在 TTL 到期至下次 `45s` 刷新 tick 之间有 3 次 ASR 建连安全回退 `system_resolver`（耗时仅 `7ms / 60ms / 70ms`），零报错。
   - **垫音与首句衔接计数口径**：旁路设备 `0004` 在 `18:01` 多人背景旁白连续打断时，若 `1.0s` 短打断垫音（如 `"嗯嗯"`）播完而该轮 LLM TTFT 恰逢 `1.2s+`，`playout metrics` 会将“垫音结束→首句正文开始”之间 `280ms` 的自然气口计为 1 次 `first_underrun`，而正文句与句之间（Sentence 1→2→3）同样保持 **0 断流**。

---

## 4. 暂缓项备忘（按川哥指示延后）

- **端侧 Android / APK 相关项（当前不动）**：
  1. MCU `workState` `volume_percent` 瞬变（`5->0`）导致端侧误发 `CLIENT_REQUEST_LEAVE` 主动退房的防抖保护；
  2. 端侧麦克风上行帧长 / 本地 VAD 参数微调。
