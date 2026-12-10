# P003 PRnas 单写者与 Batch A 生产部署回执及复盘（2026-12-10）

## 1. 版本与回滚锚点

- **发布时间**：`2026-12-10T17:27:29+08:00`
- **线上发布前基线**：`d1327ad7`（全量 `src/` SHA256 对撞零手工热修漂移）
- **合并链与上线目标提交**：
  - PR [#68](https://github.com/Hahaxiong838383/oh-my-ccwork/pull/68) → `beb011ef`（PRnas 分支合并 `main` + `RecordsStore` 共享 `ArkStore` 单写者 + T5 Harness v2 重构）
  - PR [#69](https://github.com/Hahaxiong838383/oh-my-ccwork/pull/69) → **`4a1f4563`**（Batch A 生产性能优化与边界修复）
- **生产主机与目标路径**：`aliyun-hk`（`/opt/p003/server` 37 个运行时文件 + `/opt/p003/archive-production` 1 个配套文件 `src/analytics/sqlite-policy.mjs`）
- **一键回滚记录点**：
  - 备份目录：`aliyun-hk:/opt/p003/_backup/20261210-1724-pre-prnas-batch-a/`（`4.4 MiB`）
  - 校验清单：`server-before.sha256`（375 文件）、`archive-production-before.sha256`（6 文件）、`added-files.txt`（6 新增模块）、`server-after.sha256`（37 文件）、`archive-production-after.sha256`（1 文件）
  - 一键回滚：`ssh aliyun-hk '/opt/p003/_backup/20261210-1724-pre-prnas-batch-a/rollback.sh'`
- **发版前磁盘清理审计日志**：
  - `aliyun-hk:/opt/p003/_audit/20261210-phase0-synthetic-db-cleanup.log`（核验 `lsof` 零占用后清理 `archive-t{2,4,5}-2026111*` 内 359 个作废合成 `.db/-wal/-shm/.db.gz/.sqlite3/payload.bin`，释放 `6.11 GiB`，保留全部 `.json/.jsonl` 回执；根盘可用空间 `5.4 GiB (86%) → 12 GiB (70%)`）

## 2. 本批生产实际生效的 8 项核心改进

1. **`ark.db` 彻底收敛为真·单写者**：`RecordsStore` 复用 `arkStore().db` 单连接，跨库 `devices.db` 改为 `file:...?mode=ro` 只读 `ATTACH`，读路径切换 `BEGIN DEFERRED`，写路径与 `/internal/ark-archive` 统一走 `withZeroBusyTimeout` + `retryArkBusy`（保留 401/403 业务错不误转 503），配合线上 `p003-prnas-ark-export.service --require-owner` 消除所有跨连接写锁争抢。
2. **设备准入热路径砍掉 `device_session_log` 关联扫描**：`DeviceRegistryStore` 新增 `isActive(sn)`（主键点查 ~10µs）与 `listActiveSns()`（~0.06ms），替换 `arkCeiling`、`recordsAllowed`、`dashboardArk`、`miniapp-dashboard` 及 `/internal/ark-facts`（`hasAllowed` 单设备点查）对 `list()` 的高频重复调用；既消除随日志增长的百毫秒~秒级主线程阻塞，又保留无 TTL 缓存的 **0ms 即时停用/撤权**。
3. **Ark `POST /v1/device/ark/state` 修复首次写入 TOCTOU 与撤权 `503` 死循环**：二次 `await verifyDeviceCredential` 后在 `attempt=0` 同步复核并锚定初始 `identity(sn, account_id, epoch)` 与 `grant_id`，`store.tryAccept` 抛 `not_authorized` 时准确返回 `403` 而非落入 `503`。
4. **`AnalyticsDeviceReader` 只读连接常驻化 + 换库/删库自愈**：按路径缓存只读 `DatabaseSync`（限 2MiB 页缓存），每次读取通过 `statSync` 核对 `(dev, ino)` 自动识别离线原子换库，异常时无条件淘汰关闭失效句柄（防止 `unlink` 后 FD/`-shm` 泄漏），`finally` 强制 `ROLLBACK` 杜绝钉死 WAL，接入服务 `stop()` 优雅释放。
5. **Analytics `overview` 零开库纯 HMAC 派生**：`GET /internal/analytics/overview` 改用 `arkDeviceKey` 纯内存 HMAC 计算设备键，消除每次请求 `N × 3` 次开关 SQLite 文件的阻塞。
6. **Analytics WAL 自动限额回缩（`16 MiB`）**：`configureAnalyticsWriter` 统一设置 `PRAGMA journal_size_limit=16777216`（主服务与 `archive-production` 同步），常态 `PASSIVE` checkpoint 完成后在下一次 WAL 重置回 frame 0 时自动无锁回缩 `-wal` 文件。
7. **Analytics 扩展锁错误码掩码修复（`errcode & 0xff`）**：修复 `AnalyticsStore.transaction()` 未识别 `SQLITE_BUSY_RECOVERY (261)` / `SQLITE_BUSY_SNAPSHOT (517)` 导致 `AnalyticsStorageUnavailable.busy=false`，进而引发 `rollup` 遇并发快照冲突放弃重试直接失败的连锁缺陷。
8. **Analytics 写锁内 CPU 减负与维护短事务有界重试**：`settleAnalyticsBatch` 将结构校验、同批冲突对比、`canonicalJson` 与 SHA-256 提至 `BEGIN IMMEDIATE` 锁外（实测 `FULL` 同步下 200 事件批写锁占用缩短 `29.5%`）；`rollup.ts` 的过期 dirty 清理、收尾 `analytics_meta` 写入与 `pruneChunk` 全部补齐有界 `retryWriter`。

## 3. 线上实测验收数据（2026-12-10 17:26–17:28 CST）

- **`p003-analytics`（3006）**：PID `3432555`（Node `v24.19.0` / SQLite `3.53.3`），`ready: true`，`wal_bytes: 4152`，`sql_busy: 0`，`storage_failures: 0`；连续 10 次查询 FD 恒定 `55 → 55`（`leaked: 0`）；`overview` 均耗 `4.96 ms`，`upload-status` 均耗 `4.54 ms`。
- **`p003-voice`（3001）**：启动输出 `[ark] history startup ready`，`ASR/LLM/TTS: ready`；`POST /internal/ark-facts` 跨进程端到端 `13.44 ms`；`GET /v1/device/ark/admin/settings`（20 台 `scope_ceiling` / 18 台 `grants`）均耗 `6.22 ms`。
- **定时维护任务**：
  - `p003-prnas-ark-export.service`：`{"published": 1, "confirmed": 0, "busy_retries": 0, "writer_mode": "brain-owner"}`，`last_error: null`。
  - `p003-analytics-rollup.service`：`ok: true, partial: false, failed_days: 0`，`prune` 单事务 `1.32 ms`，`analytics_rollup_{source,device_stage,distinct}` 及 3 个触发器就位。
- **周边隔离服务**：`kidshub-voice`（3002 `ok`）、`nginx`、`p003-listening-brain`、`p003-search-brain` 全部正常在线；根盘可用 `11.47 GiB`。

## 4. 明确暂缓项（未随本批启用）

- **T5 混合长稳压测**：Harness v2（外部 `LOADGEN` cgroup 隔离、端到端批 ACK 分位数、开环泊松查询 + 95% CI、54M 行成熟库只读复制）已合入 `origin/main`（`beb011ef`），按计划暂缓执行。
- **离线大覆盖索引（`analytics_rollup_device_rowid`、`analytics_ark_*_cover`）**：现网数据量小、查询已处于毫秒级，运行时代码已自动回退旧索引；待未来数据量增长且重算 5 份副本磁盘预算后，再独立执行离线建索引脚本。
