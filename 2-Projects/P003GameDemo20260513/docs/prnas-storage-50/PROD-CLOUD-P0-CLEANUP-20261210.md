# 云端主机盘点、P0（B+C 档）生产清理回执与经验复盘（2026-12-10）

## 1. 背景与云端主机拓扑基线

在完成 PRnas Batch A（`4a1f4563`，见 `PROD-BATCH-A-20261210.md`）生产上线后，针对全量云端主机分配与历史灰度/验证遗留项开展只读盘点，并于 `2026-12-10 19:36–19:44 CST` 执行 **方案 1（B 档双机联动停闲置灰度 + C 档零耦合静态垃圾与僵尸单元清理）**。

### 现役云主机分工真值（截至 2026-12-10）

| 主机 / 别名 | IP / 归属 | 承载核心业务 | 本轮变更 |
|---|---|---|---|
| **阿里云香港 1 号机**（`aliyun-hk`） | `8.218.26.17`（国际站 ECS，2C / 3.5G / 40G） | P003 主大脑 `p003-voice`(`3001`)、埋点 `p003-analytics`(`3006`)、韩国个人站绿卡语音后端 `kidshub-voice`(`3002`)、紫卡火山 RTC `/myjavis/` 回调中转、H 平台控制面(`18790`/`8443`)、`frps` 及 4 条反向 SSH 隧道公网入口 | **执行 B 档 + C1/C2 档清理** |
| **阿里云香港 2 号机** | `47.239.204.68`（中国站 ECS，2C / 1.6G / 40G） | LiveKit 信令与 SFU/TURN（`voice-hk.hahaxiong.cc` `443/7880/7881`）、个人站紫卡公开语音 `myjavis-ccsite`（`javis.chenchuan.cc` `3003`） | 未改动（状态全绿） |
| **Worker 云**（`voice-worker-hk2`） | `64.90.13.177`（香港算力云，8C / 8G / 80G） | P003 现役语音单池 `voice-worker-rust`（合入 One-shot 首句，20 路）+ 判停/声纹边车 `eot_sidecar.py` | **执行 B 档停闲置灰度进程与空转候选 timer** |
| **阿里云韩国机**（`aliyun-kr`） | `8.213.134.133`（轻量 SWAS） | 个人站主站 `my.chenchuan.cc`（Next.js）、Theory Radar 每日唯一生产者、私人 IPTV M3U 聚合发布 | 未改动（双语音公网验收全绿） |
| **阿里云日本机** / **北京机** | `47.74.43.55` / `60.205.5.246` | CPA Smart Router（日本）/ 私人小可信令入口 + 飞牛 2 推理（北京） | 不在本轮范围 |
| **野草云香港** / **RackNerd LA** | `207.57.124.191`(`85.189.55.23`) / `142.11.225.39` | EasyTier `chuan-mesh` 发现中继 / AI Ops 运维驾驶舱（Kuma + n8n + Grok 巡检） | 不在本轮范围 |

---

## 2. 盘点识别的三条跨机保留红线（严禁误清）

1. **韩国个人站绿卡「小可 · 儿童语音 AI」跨国回源**：`my.chenchuan.cc` DNS 虽在韩国 `8.213.134.133`，但韩国 Nginx 将 `/kidshub-ai/`、`/kidshub/`、`wss://my.chenchuan.cc/ws/voice` 及 `/api/vision/` 跨国回源至香港 `8.218.26.17:3002` 的 PM2 `kidshub-voice`（`/opt/kidshub-personal`）与 Nginx `chenchuan-site`。
2. **韩国个人站紫卡「AI 战略镜像语音」火山回调中转**：服务本体在香港 2 号机 `47.239.204.68:3003`（`myjavis-ccsite`），但火山 RTC CustomLLM 出境仅可达 `8.218.26.17` 国际站网段，依赖香港 1 号机 Nginx `kidshub-ai` 的 `location ^~ /myjavis/`（`upstream myjavis_kr`）中转至 `47.239.204.68:443`。
3. **主大脑与本机观察脚本对灰度目录的只读文件引用**：`p003-voice` `.env.local`（`SEARCH_DEVICE_ROUTING_DB_PATH`、`SEARCH_CANARY_DEVICE_LOCATION_DB_PATH`、`SEARCH_CANARY_OBSERVER_*`）及开发机被动报时语料观察脚本 `observe-clock.py` 仍只读打开 `/opt/p003/search-canary-20261021/brain/data/` 与 `/opt/p003/listening-canary-20261030/brain/data/` 下的 SQLite 库，且 `listening-canary` 的 `node_modules` 软链指向 `search-canary`——**因此灰度候选池只能停进程释放内存，必须保留上述两个目录不删**。

---

## 3. 执行明细、资源收益与回滚锚点

### 3.1 B 档：由外向内双机联动停用已关窗灰度进程

- **前置门禁核实**：`config.db` 中 `p003.search.canary.enabled="0"`、`listening_settings.enabled=false`（已于 `2026-11-18 08:46` 自动关窗）；`64.90.13.177` 两侧 `window.json` 均为 `enabled:false`、3 个候选 `cleanup-status.json` 均为 `remaining:0`。
- **步骤 1（先停上游 Worker 云 `64.90.13.177`）**：
  - `systemctl disable --now p003-listening-worker.service p003-search-worker.service`（连带退出各自 `310 MB` 的 `/run/p003-*-canary/eot.sock` 边车，切断发往香港机的 `canary-health` / `worker-ready` 心跳）；
  - `systemctl disable --now p003-listening-room-cleanup.timer p003-search-room-cleanup.timer p003-search-verification-cleanup.timer p003-listening-v374-expiry.timer p003-search-expire-session13-20261026T031900Z.timer`（消除每 5 秒拉起 3 次、日均 51,840 次的空转 Python 进程；**保留生产 `p003-business-room-cleanup.timer`、`p003-host-journal-cache.timer`、`device-cmd-daily.timer`**）；
  - `systemctl reset-failed` 清理 3 个 10 月遗留一次性 `failed` 单元。
  - **一键恢复脚本**：`64.90.13.177:/root/p003-rollback-20261210-1936/rollback-b-tier.sh`
- **步骤 2（后停下游香港 1 号机 `8.218.26.17`）**：
  - `systemctl disable --now p003-listening-brain.service p003-search-brain.service`（释放 `3007`/`3008` 监听与常驻内存，保留目录不动）。
  - **一键恢复脚本**：`aliyun-hk:/opt/p003/_backup/20261210-1936-p0-cleanup-b-c/rollback-b-tier.sh`

### 3.2 C 档：香港 1 号机僵尸单元归档与零句柄静态目录清理

- **C1（13 组过期/失败 systemd 单元 + 死端口 `3018` Nginx 块）**：
  - 将 11 组 10~11 月一次性历史窗口 `timer+service`、`failed` 态 `p003-search-verification-brain.service` 及废弃 `p003-server.service` 移入 `/opt/p003/_backup/20261210-1936-p0-cleanup-b-c/systemd-retired/`，`daemon-reload` 后仅剩 3 组在产定时任务（`p003-prnas-ark-export`、`p003-analytics-rollup`、`p003-analytics-backup`）；
  - 移除 `/etc/nginx/sites-enabled/kidshub-ai` 中指向已死端口 `3018` 的 R17 合成验证段，`nginx -t && systemctl reload nginx` 平滑生效（原文件备份于回滚目录 `nginx/kidshub-ai.before`）。
- **C2（126 项静态垃圾路径清理，全量通过 `/proc/*/fd` 零打开句柄门禁）**：
  - 清理 `/var/www/chenchuan-site/{public,node_modules,directus,.next}` 6 月迁站前遗留构建目录（`1.85 GiB`），**完整保留 `media/`（`641 MB` 视频回源兜底）与 `data/`**；
  - 清理 `/opt/p003/_inbox/*` 9 月手工上传暂存 APK/PCK（`598 MB`，正式 `/opt/p003/ota/` `2.6 GiB` 不动）；
  - 将 `/opt/p003/archive-t{2,3,4,5}-2026111*` 压测日志打包校验至 `/opt/p003/_audit/20261116-18-prnas-t2-t5-logs.tar.gz`（`122.8 MiB`）后删除原解压目录；
  - 清理 20 个 10~11 月一次性验证/staging 目录与 `_backup/` 下 6~8 月远古备份（保留 9~12 月全部近期回滚锚点）。
  - **审计回执**：`aliyun-hk:/opt/p003/_audit/20261210-p0-b-c-cleanup-receipt.json`

### 3.3 清理前后资源实测对比

| 指标 | 清理前（Gate 0） | 清理后（5 分钟稳态） | 净改善 |
|---|---|---|---|
| `aliyun-hk`（`8.218.26.17`）根盘已用 / 可用 | `26G / 12G (70%)`（当日早些时候为 `86% / 5.4G`） | **`22G / 16G (58%)`** | 本轮净释 **`4.16 GiB`**（当日累计 **`+10.27 GiB`**） |
| `aliyun-hk`（`8.218.26.17`）可用内存 | `2221 MB` | **`2402 ~ 2435 MB`** | **`+181 ~ 214 MB`** |
| `aliyun-hk` P003 systemd timers / failed | `7` 个（含 `4` 个 `elapsed`） / `1` 个 `failed` | **`3` 个在产 / `0` `failed`** | 消除全部僵尸与失败单元 |
| `voice-worker-hk2`（`64.90.13.177`）可用内存 | `5488 MB`（已用 `2451 MB`） | **`6078 ~ 6090 MB`**（已用 `1848 MB`） | **`+590 ~ 602 MB`** |
| `voice-worker-hk2` 候选空转 timer / failed | `3` 个每 5s 空转 + `2` 个 `elapsed` / `3` 个 `failed` | **`0` 空转 / `0` `failed`** | 日均减少 **51,840 次** 无效进程拉起 |

---

## 4. 全链路回归验收（14/14 通过）

1. **现役生产单池零扰动**：`64.90.13.177` `voice-worker-rust` 保持原 `MainPID=1693659`、`NRestarts=0`，`/tmp/rust-worker-eot.sock`（`PID=1693668`）`state=ok`，LiveKit `state=registered`，`journal_cache` 自动刷新 `state=fresh, errors=[]`。
2. **三机监控与热词跨机 SSH 通道**：`GET /api/admin/hosts-status?fresh=1` 三机 `ok=true, errors=[]`；`GET /api/admin/hotwords` 实测 `ok=true, channel_ok=true, unit_active=true`。
3. **公网真机签票 E2E**：`POST https://kidshub-ai.hahaxiong.cc/v1/device/session`（含 `prefetch`、普通路径及 `oneshot_first_turn_v1` 路径）均 `200 OK`，响应与 JWT `agentName` 均为 `"rust-worker"`，`ordered_pcm` 合同对齐。
4. **核心业务与定时维护**：`3001`/`3006` `/health=200`、P1 搜索（`enabled=true, scope=all_registered`）、方舟 `/v1/device/ark/admin/settings=200`、Analytics `/overview=200`；`19:40:05 CST` 自然触发 `p003-prnas-ark-export` 与 `p003-analytics-rollup` 双双 `Result=success, ExecMainStatus=0`；`kidshub-ai-error.log` 保持 `7 -> 7` 行零新增错误。
5. **公网前端、韩国个人站双语音与本机观察器**：P003 三端页面与 `wss://kidshub-ai.hahaxiong.cc/ws/voice`(`101`) 全绿；韩国站 `my.chenchuan.cc`、`/kidshub-ai/`、`wss://my.chenchuan.cc/ws/voice`(`101` 跨国回源香港 `3002`)、`/api/chat/voice/quota`(`200 enabled=true`) 全绿；本机 `observe-clock.py --status` `exit 0`。

---

## 5. 沉淀的经验教训（已同步入 Skills 与共享记忆）

1. **云主机清理前必查「跨机回源与异地回调中转」**：DNS 迁走不代表源站无流量——不仅要查本机 `ss -tlnp`，还必须查本机 Nginx `access.log` 来源 IP 与 `upstream` 定义（本次提前识别韩国 `8.213.134.133` 跨国回源香港 `:3002` 与火山 RTC 借道香港 `/myjavis/` 中转 `47.239.204.68`）。
2. **跨机主从/探针进程停机必须遵守「由外向内（先停上游发送方、后停下游监听方）」**：先停 `64.90` 候选 worker 切断 `canary-health`/`worker-ready` 心跳，再停 `8.218` 候选 Brain，实现 Nginx 错误日志 0 刷屏。
3. **候选池休眠「停进程与删目录严格分离」**：主服务 `.env.local`、跨目录 `node_modules` 软链及开发机只读分析脚本常在关窗后继续引用候选目录下的 SQLite 文件；休眠期只 `disable --now` 释放内存，不删候选目录；停候选 worker 时必须同步停其配套高频 `*-room-cleanup.timer`（并白名单保护生产 `p003-business-room-cleanup.timer`）。
4. **磁盘清理硬门禁**：任何目录删除前必须用 `/proc/[0-9]*/{cwd,fd/*}` 全系统 `realpath` 扫描确认 0 打开句柄，压测文本证据先 `tar -czf` 归档进 `_audit/` 并 `tar -tzf` 校验通过后再删解压目录，输出结构化 JSON 回执备查。
