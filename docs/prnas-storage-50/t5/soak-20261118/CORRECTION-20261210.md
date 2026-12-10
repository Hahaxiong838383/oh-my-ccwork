# T5 历史证据更正与口径变更说明（2026-12-10）

> 本文件仅作勘误与口径说明，**不修改任何历史证据 JSON 文件**，以保留原始审计链完整可追溯。

---

## 1. 历史证据文件勘误

### 1.1 `CPU-PERIOD-COMPARISON.json` 的 `scope` 标签失实

- **问题**：历史归档中的 `CPU-PERIOD-COMPARISON.json` 将 `scope` 标为 `"copied-mature-DB"`，但同期的 FOLLOWUP 说明文档与 `SQL-PERIOD-FINDINGS.md` 明确记载该实验实际使用**两份原 300,000 条合成库的副本**（仅覆盖约 1 日、30 万条，非 90 天 50 台设备 5000 万级成熟库）。
- **更正结论**：该实验结论仅代表 30 万条小规模合成库拷贝上的顺序观测，**不得视为成熟库（mature DB）上的 CPU 周期对比结论**，也不构成 T5 混合通过依据。

### 1.2 `scripts/storage-period-diagnostic.ts` 缺失（不可直接复跑）

- **问题**：上述周期诊断实验引用的脚本 `scripts/storage-period-diagnostic.ts` 未纳入仓库版本控制（仓库内仅有 `scripts/storage-query-diagnostic.ts`），导致原周期对照实验无法按原脚本逐字复跑。
- **处理**：历史记录保留备查；后续任何 CPU 周期对比必须在 Harness v2 下使用 `scripts/storage-t5-launch.sh`（支持 `T5_SUT_CPU_PERIOD` 显式配置并记录 `cpu.max` 原始 `quota`/`period` 到 `config.json` 与 `resources.jsonl`）重新采集。

---

## 2. Harness v1 → v2 口径与判门变更清单（2026-12-10）

由于以下 6 项统计口径与拓扑归因发生实质性变更，**2026-11-18 及之前的历史压测数值不得与 Harness v2 新结果或新判门直接横向对比**：

| 维度 | 旧口径（Harness v1 / 2026-11-18） | 新口径（Harness v2 / 2026-12-10） | 不可直接对比的原因 |
|---|---|---|---|
| **ACK 时延** | `storage-load-ledger.ts` 仅将 `status==200` 的单次尝试 `ms` 计入 `p95`/`p99`；429/503 重试与退避完全落出分布（幸存者偏差，如历史 18165/17809 次尝试仅 1500 次 200） | 主口径改为端到端批次时延 `e2e_p95`/`e2e_p99`（取 `batch_elapsed_ms`，含全部重试与退避）；原单次尝试保留为诊断字段 `attempt_success_p95`/`attempt_success_p99`；新增 `reject_ratio` 与 actor 排空时长 `actor_drain_max_ms`/`actor_drain_p95_ms`；preflight/fullDay 强制预登记 `T5_MAX_REJECT_RATIO` 门 | 旧 `p95/p99` 掩盖了大量 429/503 退避耗时，与新 `e2e_p95/e2e_p99` 并非同一物理量 |
| **资源归因（cgroup 拓扑）** | receiver + client 子进程 + 进程内 Ark producer Worker + 维护/备份/导出子进程全部混在同一 `0.5CPU / 768MiB` cgroup 内，负载生成器占约 14% 内存，峰值 `memory.current` 触顶 99.995%（`memory.events max` 达数千次） | preflight/fullDay 强制 `T5_LOADGEN=external`，通过 `storage-t5-launch.sh` 将 SUT 放入 `p003-t5-sut-<run>.slice`（受配额约束），将 client / `storage-ark-producer-cli.ts` / `storage-resource-sampler.ts` 放入 `p003-t5-load-<run>.slice`（无配额），启动时核验 `/proc/<pid>/cgroup` 不在 SUT 子树内 | 旧内存与 CPU 占用混入了压测客户端和进程内 producer 的开销，无法直接与纯净 SUT slice 对比 |
| **CPU / 内存 / PSI 指标与门** | 仅记录 `quota/period` 比值与 `usage_usec`；未采 `memory.peak`、PSI、refault；仅报单一保守工作集；`memory.events max` 未入硬门 | 采原始 `cpu.max`（`quota` + `period`）、`cpu.stat`（`nr_periods`/`nr_throttled`/`throttled_usec`/`usage_usec`）、前台上传窗口节流比、`memory.peak`、`memory.events` 全 5 项、`memory.stat` 全 8 项、CPU/Mem/IO PSI；同报 `ws_conservative`（判门）与 `ws_cadvisor`（诊断）；preflight/fullDay 新增 **`memory.events` `max` 与 `oom_kill` 增量必须为 0** 门 | 历史曾出现 `memory.events max > 0`（如 3251 / 8530 次）却仅靠回收压低工作集；新门下任何顶到 `memory.max` 均直接判定不通过 |
| **Ark 历史查询模式与判门** | 每次 `maintain()`（每 5 分钟）闭环串行查 50 次（间隔 50ms），preflight 仅 n≈250，全局单点 P99（组内强相关，95% CI 约 `[96.9, 139.5]ms` 覆盖 100ms 门槛） | preflight/fullDay 强制 `T5_QUERY_MODE=open` 开环泊松查询（固定种子、默认 `rate=1/s`、并发上限 8，超限记 `skipped_overload` 不丢弃）；主时延取 **`scheduled→done`**（防 coordinated omission），`send→done` 作诊断；增加四阶段多标签与 60s 块 bootstrap（2000 次）95% CI，判门改为 **CI 上界 ≤ 100ms** 且 preflight 样本数 ≥ **1000**；首轮冷查询全量计门并单独报告去首 60s 诊断 P99 | 闭环查询存在 coordinated omission 且样本量不足，单点 P99 与开环 `scheduled→done` 95% CI 上界不可混为一谈 |
| **基础库与 B 树键分布** | 大多数旧跑从空库或 30 万条单日库起步；`storage-mature-fixture.py` 用 `printf('%064x', n)` 顺序键，B 树形态偏乐观 | `storage-mature-fixture.py` 改用 `sha256(seed:kind:n)` 随机分布键并按 `received_at_ms` 升序插入；`fullDay` 强制提供 `T5_BASE_DB`（只读复制并校验前后 SHA/大小不变），且源库 `analytics_rollup_fact` 行数 ≥ `T5_BASE_DB_MIN_ROWS`（默认 50,000,000；90 天 50 台库约 5400 万行 facts / 2700 万行 seen / 420 万行 14 天 raw） | 空库/顺序键与 5000 万行随机 sha256 键成熟库的冷读页命中率、B 树分裂与 WAL 写入代价差异显著 |
| **客户端退避抖动 RNG** | `storage-capacity-client.ts` 全 actor 共享单一 LCG 状态，随机抖动依赖并发调度顺序 | 每个 actor 独立 RNG（`seed ⊕ actor`），消除跨 actor 调度导致的不可复现抖动 | 旧跑的重试退避序列无法按 actor 独立复现 |

---

## 3. 受影响的历史证据范围

以下 `docs/prnas-storage-50/t5/` 与 `docs/prnas-storage-50/t5/soak-20261118/` 历史产物均基于 v1 口径生成，仅作历史排障档案保留，**不作为 v2 验收或对比基线**：

- `soak-20261118/ARK-OWNER-CADENCE-SUMMARY.json`、`ARK-OWNER-MIXED-RESULT.md`
- `soak-20261118/SQL-PERIOD-INDEPENDENT.json`、`SQL-PERIOD-FINDINGS.md`（及原记录中提及的 `CPU-PERIOD-COMPARISON.json`）
- `soak-20261118/BOUNDED-MIXED-INDEPENDENT.json`、`CLAIM8-MIXED-INDEPENDENT.json`、`IO-MIXED-INDEPENDENT.json`、`PACING-MIXED-INDEPENDENT.json`、`V2-MIXED-INDEPENDENT.json`、`WAL64-MIXED-INDEPENDENT.json`、`SCHED-CADENCE-INDEPENDENT.json`
- `LOAD-50x6000-01.json`、`LOAD-50x6000-COVER01.json` 及 `review-followup-v4/` 下的 v1 压测记录

新口径与执行 SOP 见 [HARNESS-V2-20261210.md](../HARNESS-V2-20261210.md)。

署名：gemini（Google Gemini）| 2026-12-10
