# SmartTube 线路画质联动安装验收（2026-11-12）

已安装并启用；跨节点画质联动通过，持续播放稳定性未通过。用户本轮明确“看完了，安装吧”，取代11月11日暂缓安装要求。

## 部署与验证

- 同签名覆盖安装32.71补丁，UID10086保持；本次32个持久文件逐字保持，账号数据及原画质偏好保留。旧版与当前账号备份位于设备root私有目录 `/data/adb/smarttube-route-quality-20261112/`，解包校验通过。
- 新APK SHA256：`262e49a22e20b0b09ee51e2ea409ad87d947e6612dfe6ff8ff95851c6d9e7565`。
- 完整16文件事务 `guard-live-20261112-quality` 已激活，manifest、启动资产、事务verify及mutation_gate通过。仅重载guardian，主代理和两worker保持；未重启盒子。
- guardian启用route_quality_policy，真实策略文件owner/group10086、mode600、SELinux与App目录一致；由真实App消费，不只核配置。
- ZGO Reality→ZGO HY2→Rack HY2→Rack Reality IPv4→IPv6优先级保持，DNS仍Rack Reality。自动兜底可在协议间切换，不锁死单协议。

## 同进程实播证据

BBB测试片，SmartTube PID28039 / 默认客户端TV_DOWNGRADED：

| 时间（CST） | 实际操作及消费 | renderer选轨 |
|---|---|---|
| 00:03:14–21 | ZGO HY2，policy cap=0 | 3840×2160 / 60fps AV1 |
| 00:05:53–57 | 切Rack HY2，cap=1440 | 2560×1440 / 60fps AV1 |
| 00:07:50–53 | 切ZGO Reality，cap=0 | 恢复3840×2160 / 60fps AV1 |

只关闭该应用UID对应旧视频线路连接，没有为两次切线重启App。`video_player_data`与本次备份逐字相同，SHA256 `373cec0c1ff3a2387631de98d3219c3a2abf3d9d2695c50f69d3f57b2c057884`。

## 未解决与验收边界

三个测试阶段均出现缓冲/自动reload，不能称画质上限解决了全部卡顿。00:03–00:09保留日志中至少6次reload，该窗口没有PENDING、HTTP状态错误、PlaybackException或RouteQuality错误，解码drop/error为0；当前证据表现为缓存耗尽，尚未隔离CDN、链路或播放器请求原因。不能套用上轮403/PoToken故障解释本轮，也不能把先前版本257秒4K成功继承给新版本。

本版未做整盒重启/物理拔电验证；启动资产一致性已验，无需为安装主动重启盒子。

证据：`/data/home-studio/artifacts/vps-proxy/route-quality-20261112/`，包括install、guard-quality-deploy、switch-rack、switch-zgo、三段采样、safe-events-progress、live-verification与acceptance。原始日志可能含签名URL和账号，不入Git。

回退需上一同签名local-client APK，路径 `/data/home-studio/artifacts/vps-proxy/smarttube-client-default-20261111/SmartTube_beta_32.71_local-client.apk`，SHA256 `7f94485e44e6241323e3ed2fccdd2f20ebfcd8d2fdfc137c03069013036bcf77`；回退同时用完整事务关闭quality策略。不卸载、不用官方异签名APK覆盖、不直接改受管配置。此回退组合本轮未完整执行。

## 收尾采样

初始ZGO采样16次/161秒，其中6次state6；Rack采样10次/97秒，其中5次state6；回ZGO采样31次/321秒，其中11次state6。末段恢复出帧不能覆盖此前失败。测试结束已退出测试片，当前当贝桌面、无活动解码器，youtube-video为ZGO Reality。acceptance.json分别记录installation_passed=true、route_quality_functional_passed=true、continuous_playback_passed=false。
