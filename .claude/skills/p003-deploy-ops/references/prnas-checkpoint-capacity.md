# P003 PRnas 检查点与容量验证

用于Ark历史归档、Analytics容量/维护与小程序并行开发的接续。固定阶段结论和测试入口见项目 `docs/prnas-storage-50/`（2026-12-10 生产上线与云主机 P0 清理回执见 `docs/prnas-storage-50/PROD-BATCH-A-20261210.md`、`docs/prnas-storage-50/PROD-CLOUD-P0-CLEANUP-20261210.md`），每次先读最新阶段回执，不用旧status的“尚未实施”覆盖较新的提交。

## R1 领奖流水的安卓 OTA 放量时机

2026-11-18 内测决定：R1 仅开在 C 机（尾号 02000031）；2026-12-03 V465 收口时服务端已对 18 台已绑定内测机逐台开放 R1（旧凭据设备待安卓端兼容）。推广与核验时按设备自身的绑定、grant、epoch 和存档隔离流水，不能复制单机的旧 scope。

## 接续时的判断

- 同库的Ark最新状态、业务流水和归档表是不同合同。先核并行小程序会话的固定SHA及真实部署差异；保留其records、telemetry、Ark挂载和历史对话模块。组合测试用隔离归档，不整树覆盖生产或他人工作树。
- 最新状态与需要留档的版本同事务；duplicate不新增历史。首次、距上次已提交检查点5分钟、经济关键字段变化才留档，倒数/boot/sequence噪声不刷新基线。关闭只停新增，已接受积压继续补送。
- 设备HTTP及语音查询只用云端本地状态；NAS访问、生成文件、校验与清理由独立任务完成。NAS未确认时保留原ID、原正文与预留额度。

## 空间与清理的两个已证反例

1. 接收时只检查“4.5GiB地板＋本行”会漏掉已经排队、未来才落盘的文件。实际空闲门槛须纳入累计待确认预留；精确等额接受，差1字节回滚。导出前再查空间，防其他任务在接受后占盘。预留系数是保守模型，必须由后续实测校准。
2. 同轮批次共用时间戳，UUID排序不等于生成顺序。低磁盘批次不能阻止后面已经确认的批次清理：有界检查已有批次，明确低磁盘错误延后报，先释放可确认数据；错误ACK/内容不一致仍拒绝。测“未发布在前、已确认在后”，单批测试不够。

## 容量与证据口径

- 分开列实际库/索引/WAL、已保留备份、生成中副本、NAS待确认正文、Ark积压及预留。实测迁移期为live+旧keep2+最新ACK包+下一快照五份；未证明旧副本退出前不降低系数，不能用Ark归档开关推断Analytics备份timer已替换。
- raw14天、facts90天与永久seen不同；30天增量不能代表90/180天成熟占用。SQLite删除后文件不一定缩小，freelist可复用不能当磁盘空闲重复加回。
- 维护要测净回收速度和短事务锁占用，并发写者的ACK分位数须来自真实HTTP。NAS上的大库备份/恢复不能代替阿里云写入吞吐，模拟50身份不能当50台真机已开通。
- 用固定候选交叉复验；原失败保留，修复需红绿证据。候选变更后只有字节相同的模块可复用旧证据。证据文件按候选命名，避免覆盖前版让审核引用漂移。
- 本地/远端阶段与生产分开：T4容量、T5混合负载、T6资源及灰度。修改规划台数不自动改设备范围或已验证能力档。

## 常见夹具问题

Mac临时目录先resolve，不能为/var符号链接放宽Spool检查；git archive须带实际测试引用的项目docs夹具。Node使用固定绝对路径。服务端脚本替换占位符应先完成模板再填base64，避免替换误中编码数据。暂存、执行、传输、确认按依赖串行；并行仅用于独立步骤。

## T4实测后追加（2026-11-17）

- 单条正文长度不足以估容量，须计全部索引/结算。成熟库44.87GB校准raw+结算2093.89B、两维fact961.85B、seen373.97B，模型取2304/1024/400再加10%；永久seen不设TTL。30/90/180窗口、迁移五份下50×6000/日的180天预算约302GiB，不再沿用200GiB旧估计。
- NAS本次dbstat aggregate字节列出现2^32回绕；保留原值，按对象页数×页大小重新求和，核总页数与文件大小。不能把负值或6.2GB错误合计拿来选盘。
- 维护压测必须按真实prune→rollup顺序、成熟字段宽度；准备完成后再启动HTTP。CPUQuota不能隔离磁盘IO，基线与候选不可重叠；旧失败原样归档，运行ID与结果路径唯一。
- 一次小事务也可能删除整批结算：须同时限制事件行和批数。本次收敛到10行/1批/300段/30秒；实测ACK与锁时间合格只证明组件，不代表50设备或24小时通过。
- 扫描与发布保持同一DEFERRED快照；遇并发写入517则整体回滚，保留dirty和旧完整摘要。不要关闭读快照后无generation保护地发布。
- 分日预算之外必须有整轮预算，预留TTL/启动/收尾时间。150秒+末日30秒+TTL30秒小于外层240秒；同步IO下仍须实测，不声称硬实时保证。
- 按实测清理预算计算维护计划上限，与已验证档分开。清理可复用页不是磁盘free；后台变成0新增额度不等于应关闭现役已授权设备。
- 验收结束清理本任务作废合成DB/WAL前，先存结果/核固定目录和PREPARED、排除开放fd；保留最终夹具，绝不顺手删生产备份、其他任务数据。

## T5冷缓存反例（2026-11-17）

- 首轮30万事件上传/ACK通过不等于统计完成：维护budget_exceeded且dirty=1时整体验收失败；同时记录全部503和重试，不只列成功请求分位数。
- 同一库按顺序跑SELECT全列与窄列，会将首次冷读和后续暖读混成代码收益。须对每个方案做相同缓存处理；只针对隔离合成文件，不清生产全局缓存。
- 本轮全列/窄列冷读都约45秒、rowid重排约33秒，均超过30秒。顺序全表扫描在新鲜小库快，不能外推90天成熟库；先确认IO/资源边界，不能靠扩大预算或暖缓存宣布修复。
- 性能实验未通过时保留patch和失败日志，撤回本次实验运行源码；已验证的并发/预算和交错设备回归仍保留。规划50、已验证14、生产放量分别记载。

## 覆盖索引验证与容量联动

- 当同等缓存处理的索引回表扫描超过预算时，在独立合成库验证覆盖索引；记录前后原查询、优化器实际计划、全部结果摘要和新增索引字节，不能只看一次快查询。
- 读取加速后仍须重测写入、TTL、备份和整轮统计。30万新鲜日批通过只能关闭该子项，不能替代90天成熟库、600k积压或24小时耐久；保留所有503及重试。
- 索引增加空间后重新校准成熟库和副本预算。实验索引只在隔离新库创建，不自动纳入生产迁移；并行会话已发布时，以新线上SHA和部署记录建立下一阶段基线。

## PRnas 单写者与 Batch A 生产上线经验（2026-12-10）

1. **发版前必查 `4.5 GiB` 停写地板，低余量禁做整目录 `cp -a /opt/p003/server` 备份**：`Ark` 与 `Analytics` 均设 `4.5 GiB` 硬性停写熔断线，而 `/opt/p003/server` 含 `data/ + backups/ + .runtime/` 约 `1.3 GiB`——磁盘余量不足 6 GiB 时，整目录备份本身就会压穿 `4.5 GiB` 触发线上 `503` 拒写。清理历史压测目录须先 `lsof +D` 确认无开放 fd，仅删作废合成 `.db/-wal/-shm/payload.bin` 并写 `_audit/` 清单，保留 `.json/.jsonl` 结果回执；代码回滚锚点只拷 `{src,scripts,deploy}`（<5 MiB），必须附 `before/after.sha256`、`added-files.txt`（回滚时同步删除新增文件）及 `bash -n` 校验过的 `rollback.sh`。
2. **线上双 Node 运行时红线**：`aliyun-hk` 上 `p003-voice` 跑 `/usr/bin/node`（`v22.22.2` / SQLite `3.51.2`），而 `p003-analytics` 与 `analytics-maintenance.sh` 跑 `/opt/p003/server/.runtime/node-v24.19.0-linux-x64/bin/node`（SQLite `3.53.3`）。远端手动执行任何 Analytics 维护或验证脚本必须显式使用 `.runtime/node-v24.19.0`，严禁用裸 `node`/`tsx`（会命中 `3.51.2` 触发 `UNSAFE_ANALYTICS_SQLITE_VERSION`）；改 `sqlite-policy.mjs` 时须同步更新 `/opt/p003/archive-production/src/analytics/sqlite-policy.mjs`。
3. **白名单部分发布必须过「线上同源基线 `git archive` + 白名单覆盖 + `tsc`/冒烟」干跑**：不推无关在研目录（如 `economy-shadow`、`search-canary`）时，极易漏掉被入口静态 `import` 的新增模块（如 `warmup.ts`、`rollup-progress.ts`、`pacing.ts`）。上线前必须在临时目录用线上基线叠加精确白名单实跑 `tsc --noEmit` 与关键单测（记得把测试引用的 `docs/` 夹具一并解出）。**零降级重启顺序固定为：先 `pm2 restart p003-analytics`（等 `127.0.0.1:3006/ready=200`）→ 再 `pm2 restart p003-voice`**，确保主服务启动期 `warmArkHistory()` 一次命中就绪。
4. **`ark.db` 真·单写者与跨库只读隔离**：同进程内 `RecordsStore` 必须共享 `arkStore().db` 单写连接（`close()` 不关宿主句柄，启动用 `PRAGMA database_list` 校验 `realpath`），跨库 `devices.db` 走 `ATTACH DATABASE 'file:...?mode=ro'`，读路径用 `BEGIN DEFERRED`，写路径与 `/internal/ark-archive` 统一 `withZeroBusyTimeout` + `retryArkBusy`（严禁吞掉 401/403 业务错转成 503），外部 `storage-ark-export.py` 走 `--require-owner`。
5. **权限热路径禁扫会话流水表、禁加跨请求 TTL 缓存**：`deviceRegistryStore.list()` 含 `device_session_log` 非覆盖索引子查询，在高频调用链（`arkAuthorizedSubjects`、小程序看板、`/state`）会产生 `O(设备数 × 历史会话数)` 回表风暴。准入判断一律走 `device_registry` 主键点查 `isActive(sn)` / 纯台账列 `listActiveSns()`（微秒级），严禁为省查询加 TTL 内存缓存（会破坏停用/撤权 **0ms 立即失效**合同）。
6. **常驻只读 SQLite 句柄防坑四件套**：① 按路径惰性打开并设小 `cache_size`（防未建库阻断启动与页缓存膨胀）；② 每次读取 `statSync` 比对 `(dev, ino)` 自动重开原子 `rename` 替换的新库；③ `catch` 块必须在 `if (db)` 之外**无条件淘汰关闭缓存句柄**（防库文件被 `unlink` 时 `statSync` 先抛 `ENOENT` 导致旧 FD 与 `-shm` mmap 泄漏），并在真实进程核验连续请求前后 `/proc/<pid>/fd` 数量零增长；④ `finally` 检查 `db.isTransaction` 强制 `ROLLBACK`，杜绝长读快照钉死 WAL。
7. **SQLite 扩展锁错误码掩码与写锁减负**：Node `node:sqlite` 判断锁冲突必须写 `((errcode ?? 0) & 0xff)` 覆盖 `SQLITE_BUSY_RECOVERY (261)` / `SQLITE_BUSY_SNAPSHOT (517)`，否则外层包装（如 `AnalyticsStorageUnavailable.busy`）失真会让 `rollup` 放弃重试直接报错；批写入将纯 CPU 校验、`canonicalJson` 与 SHA-256 外提至 `BEGIN IMMEDIATE` 之前，配合 `PRAGMA journal_size_limit=16777216`（16MiB）在常规 WAL 重置回 frame 0 时无锁自动回缩 `-wal`。
8. **T5 压测统计口径防失真纪律（Harness v2）**：压测发压器必须通过独立 `systemd` slice 隔离在 SUT cgroup 之外，内存双口径记录 `ws_conservative` 与 `ws_cadvisor` 并校验 `memory.events` 的 `max/oom_kill` 零增量；批写入门禁必须统计包含重试/退避的客户端端到端耗时与 `reject_ratio`；读延迟探针必须采用并发受控的开环泊松调度（防闭环协调遗漏），并以 90 天成熟库只读复制为底库。
9. **云主机清盘门禁与候选目录保留红线（2026-12-10 P0 清理沉淀）**：清理 `aliyun-hk` 静态目录前必须全盘扫描 `/proc/[0-9]*/{cwd,fd/*}` 确认 `realpath` 零打开句柄，压测日志先 `tar -czf` 归档进 `_audit/` 并 `tar -tzf` 校验后再删原目录；韩国站跨国回源的 `/opt/kidshub-personal`（`3002`）、Nginx `/myjavis/` 中转、`/var/www/chenchuan-site/media/` 兜底，以及主服务 `.env.local` / 软链 / 被动语料脚本只读引用的 `/opt/p003/{search-canary-20261021,listening-canary-20261030}` 目录必须白名单保护。
