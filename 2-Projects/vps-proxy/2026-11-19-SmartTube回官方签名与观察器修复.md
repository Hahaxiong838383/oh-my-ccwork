# SmartTube 回官方签名与 PlaybackObserver 修复（2026-11-19）

结论：按川哥选择走 B（可自助更新），beta 已换官方 32.79、数据与账号保留；观察器回归正常采样。
代价与现状：官方线**没有全局画质上限**，4K60 在当晚 4–10Mbps 链路仍周期性重缓冲，需在播放器内选一次 1080p（App 会记住）。

## 一、为什么会“更新装不上”

| 项 | 值 |
|---|---|
| 已装（旧） | `org.smarttube.beta` 32.71/2461，证书 `38:49:58…`（`CN=SmartTube Local Client Preference`，本地重签） |
| 官方包 | 32.79/2469，证书 `10:97:35…`（`C=US,O=SmartTube,CN=Yurii L`） |
| 结果 | `PackageManager: signatures do not match previously installed version; ignoring!` |

下载链路本身没问题（19:33 经隧道从 `release-assets.githubusercontent.com` 拿到 25.5MB）。同包名不同签名，Android 必然拒装——
这是 11-11 为打“默认客户端 / 10s 起播缓冲 / 画质上限”补丁而本地重签的代价。

## 二、迁移做了什么

- 卸载本地重签包 → 装官方 32.79；UID **10086 → 10087**（Android 不复用卸载后的 UID）
- 数据：`/data/adb/smarttube-official-20261119/data-32.71.tar` → 解包 → `chown 10087` → `restorecon`（10 个 shared_prefs / 8 个 app_prefs 全在，账号未掉）
- 选路事务 release `d46d8d6d…`：
  - `config.json` 与 `youtube-failover/main-config.json` 三处 `user_id`（tun `include_uid`、正向规则、反向 logical 规则）换 10087
  - `active-main.sha256`=`2e394ecc…`、`release-id`=`enabled`=新 release、`uid-map.json`、`manifest.json`（files 哈希 / uid_map / previous_release_id）
  - 旧事务文件备份 `/data/adb/smarttube-official-20261119/txn-before/`
- 只热重启 main sing-box（worker / guard 未动）

验收：`service.sh check`→`service_files_checked`；`status`→`guard_running pid=3979`；`main_matches=yes`；
App 流量实测 `inbound/tun → outbound/socks[yt-zgo-hy2]`；`127.0.0.1:5354` DNS 正常。

## 三、PlaybackObserver 假死

`observer.dex`（11-08 构建）内嵌的 `YoutubeFailover.Config.parseCandidates` 硬校验候选顺序+worker；
11-12 把 `guard-config.json` 改成 HY2-first 后，观察器每 30s 崩 `TypedError: CandidateOrderOrWorker`，
`observations.jsonl` 静默停在 11-12。修法：只重建 observer.dex（默认候选改 zgo-hy2→zgo-reality→rack-hy2→rack-reality，
IPv6 追加到尾），`guard.dex` 未动。新 dex sha `bc05f668…`，旧 dex 备份 `observer.dex.backup-bc05…`，循环重启后正常出样本。

**规则**：以后改 `guard-config.json` 候选顺序，必须同步重建 observer。

## 四、当晚链路真值（探针口 19101–19105 实测）

| 路径 | 结果 |
|---|---|
| ZGO HY2 单流 6MB | 522 KB/s（≈4.2Mbps） |
| ZGO HY2 3×2MB 并行 | 合计 465 KB/s（**无增益**） |
| ZGO Reality / Rack IPv6 | 545 / 464 KB/s |
| Rack HY2 / Rack Reality | 33 KB/s / 近 0（24443 频繁 5s i/o timeout） |
| 主机直连国际 6MB | 1.06 MB/s（晚高峰出口本身就挤） |

观察器样本：4K60 AV1 播放中 `existing_flow_download_delta` 12–13MB/10s，缓存仅 ~2.5s，随即回 `state=6`。
4K60 需 20–25Mbps，该链路（守护近月中位探针 2–7Mbps）不满足。

## 五、回滚

```bash
adb shell 'pm uninstall org.smarttube.beta'
adb shell 'pm install -r /data/adb/smarttube-autocap-20261119/installed-before.apk'
adb shell 'cd /data/data && tar -xf /data/adb/smarttube-official-20261119/data-32.71.tar --no-same-owner'
# 再按当时 UID 重新 chown/restorecon，并把 txn-before/ 的 config 与事务文件覆盖回去
```

证据：`/data/home-studio/artifacts/vps-proxy/official-migration-20261119/`（SUMMARY.md、manifest before/after、observer dex 与源码、measure 数据）。

署名：DeepSeek（DSH）| 2026-11-19 21:07 CST
