# SmartTube 卡顿只读排查（2026-11-08）

已确认两轮多线路连接异常，可解释用户报告的数次卡顿；尚不能判定故障具体发生在家宽出口、运营商跨境路径还是其他共享环节。本轮未改配置、切换应用/节点或重启设备。

## 证据

- 当前前台org.smarttube.beta/PlaybackActivity，版本32.68/code2458，UID10082。boot d1b03fba-ce44-4882-b143-79451ff3d681。
- 守护日志统一从UTC转为北京时间：20:26:57～20:27:27与20:28:33～20:29:17集中失败；并非断言这些区间每一秒都断网。20:17:54另有一次DNS探针超时。
- 失败涉及Rack HY2、Rack REALITY v4/v6、ZGO REALITY、ZGO HY2及三条DNS候选。主代理独立记录对Rack/ZGO服务器IP的TCP connect i/o timeout，说明不只是Cloudflare/YouTube探测目标网页失败；不据此断言服务器宕机或被封。
- 共3次video all_candidates_unhealthy、2次DNS all_candidates_unhealthy；事件明确NoSwitchNoRestart。候选全不合格时保留原连接，不强切坏出口、不反复重启。这一窗口未见守护切换或worker重启。
- Rack HY2在20:27:30短暂恢复，20:29:29后重新连续通过，DNS于20:29:18恢复。到20:33:36，主路径约1.5～2秒完成含真实正文的探测。ZGO HY2随后通过但部分需5～11秒，不能认定切ZGO一定更快。
- 20:29:23主代理flow859404189/2800978901把UID10082发往173.194.167.134的连接交给yt-rack-hy2；同时间DNS记录该IP为googlevideo CDN，证明实际视频流路由，非仅配置推断。
- 20:32:11与20:33:46实播样本1920×1080/60fps，解码帧5028→7884，drop/软硬解码错误均0。主代理/守护/两worker/SmartTube PID与startticks保持。这里只证明观察期持续播放，帧计数差不能直接当输出帧率或证明此前未缓冲。
- 有线1000Mbps/full，eth0收发errors/drop为0，温度45.1～47.8°C、MemAvailable约4.36GiB。没有当前过热、内存不足或网口错误的证据；不外推排除故障时的所有资源问题。

## 证据边界与建议

播放器main日志环仅256KiB且大量chatty丢弃，保留窗口未找到明确buffering/timeout回调，因此不能逐次把用户卡顿和媒体分片失败直接配对。DefaultSabrChunkSource以E级输出的Load media chunk本身是正常取片信息，不能统计为播放器故障。worker中stream canceled by remote error code 0亦不能孤立当成根因。

当前链路已自行恢复，保持生产配置。若再次复发，优先同时采样电视→网关、国内公网及两VPS路径，配合持续保留的播放器状态/流量日志，区分家庭出口与跨境路径；单纯换端口、重装APP或重启无法从现有证据获得支持。本轮未新增持续采集服务、未做抢带宽测速。

原始日志仅保存在权限受限数据盘目录，不入Git：`/data/home-studio/artifacts/vps-proxy/smarttube-stutter-20261108-2033/`。本报告包含脱敏归纳；未commit/push。

署名：codex（OpenAI）| 2026-11-08 20:35 CST
