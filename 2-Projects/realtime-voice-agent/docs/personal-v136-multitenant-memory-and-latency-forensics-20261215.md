# 私人版小可 V1.0.36 多租户记忆卡固化与真机延时取证复盘（2026-12-15）

## 一、V1.0.36（`<=20` 多租户隔离 + 情境记忆卡）已固化成果

- **代码与版本锚点**：
  - 分支：`personal/date-recall-20261210`，核心提交 `b6a8f287`（标签 `release/personal-voice/multitenant-memory-v1.0.36-20261215`），发布证据 [`personal-multitenant-memory-v136-release-20261215.json`](./personal-multitenant-memory-v136-release-20261215.json)（`367a1922`），分支登记 `3dd659ed`。
  - 飞牛 2（`192.168.1.115`）线上产物：`personal-brain:mtmem-4f8d78a801d3`、`personal-voice-worker:mtmem-a3f37caa1cdd`（`WORKER_MAX_JOBS=6`）、暗夜剧场 OTA `V1.0.36`（`1000036`，`https://pa.hahaxiong.cc:8666/mobile/night/latest.json`）。
  - 回滚锚点：飞牛 2 `/vol1/1000/docker/personal-voice-runtime/backups/mtmem-20261215/rollback.sh`。
- **核心能力落地与自动化验证**：
  1. **`<=20` 多租户硬隔离（Step P0-A）**：`personal_edge` 签票工具 `tenant_provision.py` 支持租户签发/吊销；Worker 从受信房间 metadata 解析 `owner` 注入 `X-Personal-Owner` 并把内存 floor、音频/图像/PDF 上传按 `(owner, device)` 隔离；Brain 建立有界 `TenantContext`（`MAX_TENANTS=24`）隔离 `profile/conversations/memory/notes/lists/handoff/routines` SQLite `account_id`，非主租户硬封禁本机智能家居、外发消息草稿与全局热词修改；EOT sidecar `predict()` 加线程锁支撑 `WORKER_MAX_JOBS=6` 并发。
  2. **情境化记忆卡与跨房衔接（Step P0-B）**：打通成人化 `memory-extractor`（`concern/promise/event/preference/relation/emotion`）、`assistant-promise` 抽取、`<=450` 字领域触发记忆卡、`due_text/due_at` 时间感知提示、`<30min` 跨房间 `<260` 字自然续聊桥接，以及 `S1v3` 只读投机命中后的 `/v1/speculative-settle` 记忆归因补写。
  3. **称呼防漂移与端侧文字落库（Step P0-C）**：修复 `personal-owner` 画像为 `"川哥"` 并启用 `preferred_address` 锁定门禁（闲聊“我朋友叫双阳”不篡改主人称呼）；Android `V1.0.36` 普通文字聊天默认改为 `store: true`（隐私临时模式仍严格 `store: false`）。
  4. **测试覆盖**：21 个单测文件 `125/125` 全绿 + 新增 `verify-multitenant-memory.mjs` `8/8` 及既有 11 套 `verify-*.mjs` E2E 全绿。

---

## 二、真机通话 `pv-7117cd5b773d5eee9321d3bfe8d919cd`（`15:45:21 CST`）延时取证与公司版交叉对比

与 `@Codex CLI` 联合交叉审计公司版 P003 `2026-12-11 ~ 2026-12-14` 十条语音提速分支（`832a5c27`、`09b7bcee`、`0a3917e3`、`18de7971`、`19f02d33`、`39bdce96`、`c1347e87`）后确认：热连接下多租户记忆卡 + DeepSeek 首句切出仅 `268~323ms`，体感慢源于以下 **5 个真机瓶颈**：

| 编号 | 实测现象（房间 `pv-7117cd5b...`） | 源码级根因 | 对齐公司版的根治方案 |
| :---: | :--- | :--- | :--- |
| **1** | **全通 5 轮 `S1v3` 静音抢跑触发率 `0%`**（`573~853ms` 停说+ASR 窗口零重叠） | ① `compose.yaml` 配 `VOLC_ASR_SEGMENT_MS=40` 被 `pipeline.rs:257` `.clamp(80, 200)` 静默锁死在 `80ms`；<br>② 火山 `bigmodel_async` 静音期不重推未变包，S24 免提底噪（`mean_amp=421~662`）下 `preflight.rs` `fresh_anchor_ms + 35ms >= since` 被尾音衰减或 32ms 瞬态抖动永久锁死；<br>③ `textproc.rs` `norm_soft` 缺句首 `'哎/那/好'`，`SPECULATIVE_STATEFUL_RE` 单字误拦普通聊天 | 放开 `40ms` 分片下限；`PreflightGate` 对齐 `bigmodel_async` 尾音新鲜度窗口与防瞬态抖动；补齐弱语气词容错（同步 Brain `speculative-settle`）并收窄单字拦截正则 |
| **2** | **Turn 2（`"哎我们认识多久了"`）冷连接卡顿 `4,267ms`**（停说→正答首音 `5,109ms`），热连接 Turn 4/6 仅 `268~323ms` | ① `upstream.ts` 缺 `net.setDefaultAutoSelectFamily(false)`（无 IPv6 容器内 Node 24 Happy Eyeballs 冷连接探测 AAAA 抖动）；<br>② Worker 进房匿名 `hi` 预热在 Brain 直接返回空 SSE，**未像公司版 `net-tuning.ts` 发 `GET /models` 预热上游 DeepSeek TLS 连接池**（注意：日本旧 CPA `smart-api` 已于 12-14 下线，仅能预热当前生效的 `resolvePersonalLlm()` 上游） | 补 `setDefaultAutoSelectFamily(false)` + `/v1/handoff` 与匿名预热异步调用 `prewarmUpstreamPools()`（`GET /models` + `arrayBuffer()` + `setImmediate` 归池，`35s` 同源冷却） |
| **3** | **开场问候 `2.33s` + 进房头 `10.1s` 后台连跑 13 次讯飞合成（`turn_id=0`）**；慢轮垫音 `950ms` 才触发 | `filler::personal_cache` 仅驻留进程内存，容器重建即丢失并触发 13 条短语串行重合成争抢讯飞并发；固定开场白未入缓存；`voice-progress` 聊天阈值 `950ms`（公司版 `580ms`）且场景库未按租户隔离 | 将 `personal_cache`（含开场白 + 承接音 PCM）按 `voice_key` 持久化至 `/var/cache/personal-voice/tts-cache/`；`S1v3` 触发即预建讯飞连接 + 接通 `personal-xiaoke` 45s DNS 保温；完成承接音租户隔离并调优慢轮兜底至 `580ms` |
| **4** | **Turn 5 `"换一个"` 定稿后多等 `318ms`，且被答成“换个话题”** | 缺公司版 `0a3917e3` `turn.rs` 完整短指令快车道豁免及 `segmenter.rs` `——` 首句早切；`server.ts` 将 `"换一个"` 无差别硬编码为 `"好，换个话题。"` | 移植 `turn.rs` 完整短句快车道与 `——` 早切；讲故事/笑话上下文中说 `"换一个"` 放行给模型直接换下一个故事 |
| **5** | **Turn 2 `"哎我们认识多久了"` 漏直答；Turn 3 `"是吗我们都聊过什么了"` 秒答“不记得”** | `personal-clock.ts` `asksFirstContact` 不认句首 `"哎"` 与 `"认识多久"`；`memory-recall.ts` `asksForMemory` 将宽泛聊天回顾拦进窄事实表点查 | `asksFirstContact` 支持口语前缀与认识天数计算直答；`"我们都聊过什么"` 放行至会话记忆卡 + 近期会话历史自然回顾；`pureGeneric` 前置快跳省去故事轮无效 SQLite 扫描 |

---

## 三、飞牛 2 运维与构建实战教训沉淀

1. **飞牛 2 Docker BuildKit 镜像源拦截**：飞牛 fnOS 默认镜像源 `docker.fnnas.com` 对本地 tag 基础镜像在 BuildKit 下仍尝试远端 metadata 拉取报 `403 Forbidden`；在飞牛 2 基于本地缓存层构建增量镜像须显式使用 `DOCKER_BUILDKIT=0 docker build --pull=false`。
2. **SSH `sudo -S` 与内联脚本 `stdin` 冲突**：`ssh fnos 'sudo -S python3 - <<PY'` 会让 `sudo` 与 `python3 -` 争抢同一 `stdin` 导致密码读取截断或脚本丢失；标准姿势是先把脚本写到远端 `/tmp/<task>.py`（`chmod 700`，用完即删），再通过 stdin 仅喂一次密码执行 `sudo -S -p '' python3 /tmp/<task>.py`。
3. **配置值与源码 `.clamp()` 双重核验**：环境变量落入 `compose.yaml` 不等于运行时生效（如 `VOLC_ASR_SEGMENT_MS=40` 被 `.clamp(80, 200)` 静默抬回 `80ms`），改低时延参数必查源码解析边界并在实机日志用样本帧数/分段指标验真。
