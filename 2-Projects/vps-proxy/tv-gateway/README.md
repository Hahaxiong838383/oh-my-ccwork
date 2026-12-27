# 电视盒播放与网关 DNS

## 2026-12-27 13 时 SmartTube 取格式超时

补充下文的缓冲救援，尤其是出第一帧之前的判定。13:06 独立圣何塞测速连续 26.10、25.73 Mbps。13:08:05 打开播放页，13:08:25 和 13:08:46 的 `getVideoInfo` 在 `Http1Codec.readResponseHeaders` 超时，状态为 0，位置和缓冲均为 0，无解码器。网关跟踪到 YouTube 连接上传增加、下载不动。之前的 204 和独立测速漏掉了这类故障。

在同一网关对照相同的匿名 HTTP/1.1 播放器 POST，独立圣何塞端口 19202 连续收到响应，生产 SOCKS 1080 经同名出口却两次完成 TLS 后 4 秒无首字节，随后也有成功样本。两条路径的连接独立。该对照证明生产路径曾间歇超时，不能确定远端故障位置。13:10 在浏览页确认无播放后人工切到 ZGO。13:12:59 起两个 Googlevideo 连接均经 ZGO 收流，SmartTube 状态 3，硬解帧持续增长。同期点踩统计域名解析失败，视频分片仍继续推进。

- 只有确认同一 SmartTube 前台会话状态 0 且位置、缓冲均为 0、明确无解码器持续至少 15 秒，或状态 6 同样零进度持续至少 6 秒，才做起播接口检查。无会话继续仅排队。生产路径连续两次在 TLS 成功后等不到首字节才认定这类故障。单次超时、HTTP 拒绝、空响应或状态不明均不足以触发此判定。状态 6 原带宽救援仍独立有效。
- 故障出口暂避 15 分钟。候选仍需两次 20 Mbps、YouTube 204 和播放器接口结构化响应。切后再测生产端口，最终以真实分片及同一会话硬解帧推进验收。探测不携带视频编号、账号或 Cookie，只验证通信。空闲择优切换前后都查生产路径，切后连续超时且原路径验证通过时，仅在仍空闲才回切。
- 查 `journalctl -t dsh-watch -t dsh-pick`、`/run/dsh-player-timeout` 和播放帧。回归运行 `bash dsh-media-test.sh`。本次只更新网关 `dsh_media_exit.py`，原件在 `/var/backups/dsh-player-20261227.ML1u14wc/before/`。只重启 `dsh-watch-exit.service`，不重启转发或 DNS。

## 2026-12-27 缓冲救援复核与 DNS 超时

以下为现行策略。12 月 22 日的三个脚本在事故前仍与部署记录一致。12:21:39 旧救援把香港 0.23 Mbps 切至圣何塞 7.35 Mbps，达到当时单次 5 Mbps 的门槛。12:22:59 和 12:25 又出现媒体请求超时，12:23:16 再次卡顿仍在全局 120 秒冷却内。盒端 DNS 最近 128 条有 22 条超时，另见直播应用域名解析失败。这两类故障同时存在，不能把每条视频分片超时都归因于 DNS。

- 救援只在 SmartTube 前台同一会话持续缓冲、进度与解码均停滞至少 6 秒时测带宽。各出口用独立探针，单次最多 4 MiB、2.5 秒，计入握手耗时。旧样本 1 MiB 在握手超过 0.42 秒时即使传输极快也达不到 20 Mbps。香港、圣何塞优先，主力不够时每轮最多轮测两个备用。新出口须两次均达到 20 Mbps 且 YouTube 返回 204。进度恢复、会话或出口改变即取消。测速目标为 Google 下载站，不能代替真实分片吞吐。
- 全局冷却 30 秒，刚被换下的故障线路避开 120 秒。切换后查 `journalctl -t dsh-watch` 的 `rescue Mbps` 和 `post-switch`，需同一会话进入播放态且两次硬解帧数递增才记录恢复。播放器尚未创建时只排队等待空闲复测。
- 旧的普通 DNS 查询最多等 6 秒，失败时可能不回包，超过 Android 单次约 5 秒的等待时间。现在标准单问题查询总预算 4 秒。媒体及更新白名单 A 记录保留两级加密 DNS 后备，补入 `www.googleapis.com`。其余查询保留原分流，首查和同上游 TCP 重试各 1.6 秒，均失败时明确返回 SERVFAIL。保留正常否定答复，不开启 IPv6。查 `journalctl -u dsh-dns-relay` 的 `split_retry_*`、`split_recovered`、`rcode_2` 和 `deadline_or_io`，对照盒端同一时段新增错误。
- 当天早晨有 74 次空闲比较取消，旧日志不足以判定每次原因。已确认关机后的复查若遇邻居记录消失或解析未完成，仅允许重新完整确认一次。出现活动、状态不明或仍无离线证据即取消。下一次自然关机查日志及 `/run/dsh-pick-pair.stamp`，不为验收打断播放。

回归用 `bash dsh-media-test.sh` 和 `python3 -B dsh-dns-relay-test.py`。隔离丢弃上游 UDP 后，普通 A、AAAA 经 TCP 在约 1.65 秒内返回，双协议阻断约 3.22 秒返回 SERVFAIL。上线后圣何塞两次 33.87、27.29 Mbps，盒端 DNS 复测 12/12，HTTPS 4/4。只重启 DNS 中继与监测服务，未切生产出口。网关原件在 `/var/backups/dsh-guard-20261227.Dk6SYQJA/before/`。真实故障下自动换线仍需自然样本验证。

<a id="x96-playback-20261222"></a>

## 2026-12-22 SmartTube 与原版 YouTube 起播故障、DNS 超时和自动择优

**SmartTube 已恢复实播，桌面空闲择优已生效。** 本次同时更新了播放器、修复 DNS 并发生了自动换线，无法单独归功于其中一项。原版 YouTube 的账户刷新和正片播放仍待单独验证。修复见 `196a2ac3`，网关三项部署指纹见 `63aeddd6`。以下均为北京时间。

19:24:23 进入 SmartTube 播放页，19:25:17 已离开。19:25:45 同一取格式线程记录 `getPlayerDataExtractorSync` 等锁 73.231 秒，倒推约从 19:24:32 开始，覆盖了大部分等待时间。后续 `InterruptedIOException` 发生在退出之后。无法从等待线程得知持锁线程为何耗时。32.97 发布记录包含起播改进。核对包名、签名和 ABI 后，将 SmartTube Beta 从 32.93 原位升级到 32.99（2489，armeabi-v7a），开机检查器已回读一致。

19:25:19 进入原版 YouTube 7.28.300，期间反复出现令牌过期和 `starboard_SyncAuth` 刷新失败。此前后台和前一天也有相似告警，单凭此项无法判定账号失效。开机五次采样中网关及 DNS 均为 .19，未发现相同时段的网关切换。两款应用均未清数据或退出登录。

- **DNS**。盒端对 .19 的 86 次 UDP 查询中有 11 次超时，SmartTube 实际报错域名 `yt4.ggpht.com` 未纳入原备用范围。线上还曾将四个备用入口串行尝试，最坏预算 7.2 秒超过 Android 5 秒。现按下方 DNS 策略执行。隔离主上游无应答时，四个域名经 UDP、TCP 均取得 A 记录，耗时 0.78–1.12 秒。生产盒端另验四个域名共八次解析及四次公开 HTTPS 请求。公开登录配置和播放器脚本可读不代表登录或正片实播通过。
- **关机窗口**。435 次取消中有 418 次处于 `dsh-tv-guard` 重连窗口。隔离网络复现了关机时 ARP 从 `FAILED` 变为 `INCOMPLETE` 再回到 `FAILED`，旧脚本在中间状态退出。现仅对唯一目标的 `INCOMPLETE` 每 0.2 秒复读，最多约 4 秒，最终必须明确 `FAILED` 并复核 ADB 和转发流量。模拟恢复为 `REACHABLE` 时已验证取消。自然关机分支仍待实机验证。
- **起播监测**。同一 SmartTube 播放页持续至少 15 秒，明确无硬解且会话数为零或唯一活动会话状态为 0 时，记录 `waiting for player`、排队空闲复评。该信号不触发测速、切线或重启。12 月 21 日已有实际 `frozen buffer` 切换记录，此分支与未建立播放器时的等待分开验收。

### 修复后的实机验收

| 时间 | 观察结果 |
|---|---|
| 19:59:11–20:00:12 | 飞牛影视播放时择优推迟。19:59:59 离开播放页，20:00:06 回当贝，20:00:12 启动空闲测速。 |
| 20:00:44–20:02:22 | 单流中位数香港 0.39、圣何塞 5.36 Mbps，均低于 20 Mbps，才评估备用。ZGO 42.26、Rack 日本中转 28.15 Mbps，ZGO 复测 37.00 Mbps 后自动从 `hk-hy2` 切到 `zgo-hy2`。成功时间戳与出口匹配，待评标记清除。这组晚间读数无法还原 19:24 时的带宽。 |
| 20:03:34 | 新的 YouTube 播放器脚本请求经 `zgo-hy2` 返回 HTTP 200、993 字节。 |
| 20:06:08–20:06:14 | 用户确认 SmartTube 正常。只读核对 32.99 同一前台播放页，两条 20:04:47 建立的 Googlevideo 连接均经 ZGO，合计增加 10,382,936 字节。硬解帧 4999 → 5381，掉帧和错误均为 0。此时 MediaSession 位置仍为 0，不能据此判卡。 |

部署仅替换网关的 `dsh-dns-relay.py`、`dsh-media-state.sh`、`dsh_media_exit.py`，原件在 `/var/backups/dsh-repair-20261222.40npz6IH/before/`。回退先确认现役指纹及播放窗口，恢复对应文件与权限，按需重启独立 DNS 中继和监测服务。无需重启 sing-box。升级与部署前后飞牛影视保持相同 NAS 连接、硬解帧推进、零掉帧。

## 2026-12-20 香港与圣何塞双主力

网关每分钟查一次空闲窗口。仅在当贝桌面且无活动播放和硬解，或已核实盒子离线时，经独立 SOCKS 探针交替测 `hk-hy2`、`tv-hy2`。关机判据按字段读邻居状态，兼容 `ip neigh` 在 FAILED 后输出的空格，同时要求路由器正常、盒子不应答、没有盒端转发连接。测速途中复查，一旦播放或状态不明就终止。每条线路三次单流取中位数（每次最多 12 MiB、5 秒，含建连），选快者，切换前复测并确认 YouTube 或 Google 可达。双主力均低于 20 Mbps 时再检查备用。成功后 30 分钟重评，卡顿或出口变化会提前重评。

`dsh-watch-exit.timer` 在开机后启动常驻服务。每 3 秒读取同一 SmartTube 前台会话的播放状态、位置、缓冲和硬解帧。连续 6 秒都没有推进才记录并排队。正常播放状态的旧进度、低码率、手动暂停均不触发换线。持续缓冲时仅做小流量复核（每次至多 1 MiB、2 秒），当前低于 5 Mbps 且另一主力达到 5 Mbps 才考虑切换，提交前再次核对原会话仍冻结及选择器未变。缓冲救援后冷却 120 秒。另每分钟检查可达性，连续两次失联且确认可恢复时才启用可达备用。选择器只改变新连接。

同目录部署 `dsh_media_exit.py` 和下表的脚本至 `/usr/local/sbin/`，服务与定时器同名放在 `/etc/systemd/system/`。只需重新加载 systemd，重启 `dsh-watch-exit.service` 和 `dsh-pick-exit.timer`。查 `/run/dsh-watch-state.json`、`/run/dsh-pick-pair.stamp`、`/run/dsh-pick-pending` 及 `journalctl -t dsh-watch -t dsh-pick`。用 `/connections` 核对电视发往 Googlevideo 的实际链路。离线回归运行 `bash dsh-media-test.sh`。

<a id="smarttube-stall-20261220"></a>

### 12 月 20 日 SmartTube 卡顿复盘

**确认发生过卡顿，无法把原卡点归到某一节点。** 当天 X96 使用有线 IPv4，TR3000 已关机。改动只涉及 Armbian 的外网出口，未调整盒端网关或 DNS。以下均为北京时间。

| 时间 | 现场证据 | 判断 |
|---|---|---|
| 09:46:27–09:47:34 | SmartTube Beta 32.93 的 `DefaultSabrChunkSource track=2` 分片起点从 318967 到 339634 ms，67.4 秒内只前进 20.7 秒。09:47 同一 AudioTrack 两次暂停约 14.7 秒、9.5 秒 | 符合媒体供给间歇中断。同期未见匹配的 403、持续 PoToken 错误、DNS 失联或硬解报错。播放器释放时的 `InterruptedIOException` 单独不足以证明断网 |
| 09:48:58、09:49:47 | 这两批电视 Googlevideo 连接实际走 `zgo-reality`。09:49:50 左右重新初始化后播放已恢复 | 缺少 09:47 的逐连接记录，也没有 ZGO 最初接管的判决记录。线路波动是可能原因，无法归因于更新或断言切线治好了这次卡顿 |
| 10:11:16 | 按用户要求手动从 ZGO 切到 `hk-hy2`。每条主力 3 次 512 KiB 短测中位数为香港 7.635、圣何塞 5.204 Mbps。新 YouTube 请求经香港返回 200 和 792 字节 | 证明新连接选路生效。短测不能推算持续 4K 吞吐，也不能算作自动切换验收 |
| 10:23:13–10:23:26 | 两条 09:49:47 的旧视频连接仍经 ZGO 收流，硬解帧 124480 → 125228，播放位置和缓冲读数却停在 29602 和 32533 ms | 帧在推进，保留原连接。此时 `defer` 符合播放保护预期 |

**自动择优失效有可复现的原因。**

- 关机后 `ip -4 neigh` 输出的 `FAILED` 带尾空格，旧正则 `(^| )FAILED$` 漏掉全部 3 条现场样本。定时任务正常退出，却一直等不到关机窗口。改为校验同一接口唯一一行的目标 IP 和末字段，3 条均识别，仍需同时通过路由、主路由连通、电视无应答、ADB 与连接检查。
- 旧策略要求主力比当前出口快至少 25% 才回切，可能让合格主力输给备用。现在先比两条主力，取消相对旧出口的增幅门槛，保留候选复测。旧监测按分钟连续确认，容易漏掉十几秒的卡顿。现按上文分开处理缓冲冻结和持续失联。
- 修复后复查发现，生产 SOCKS `1080` 对测速域 `dl.google.com` 命中 `direct`，会把直连速度算给当前节点。缓冲救援改为双方都走各自专用探针。找不到当前节点映射就跳过救援，保留空闲复评。

**验收与回退。** 修复提交 `82f14fec`、`c506f7fe`，实机登记 `f646f1b0`、`3a29df7f`。六个部署文件 SHA-256 与仓库一致。离线回归覆盖双向选择、播放中止测速、状态缺失、尾空格及探针选路。前台未停播，未重启 sing-box。实机仍待自然空闲出现 `median Mbps`、`keep` 或 `switch` 和对应时间戳，真实缓冲救援另看 `frozen buffer` 与新媒体流。不要为验收制造断网。原版备份在网关 `/var/backups/dsh-dual-20261220.0GpiARzn/before/`，探针修正前的单文件在 `/var/backups/dsh-probe-fix.yCTYPtjB/before.py`。回退前确认版本和播放窗口，整套回退应配套恢复脚本与 systemd 单元，单文件回退会重新引入直连误判。

## 盒端双网关

2026-11-26 在 X96 和 Armbian 网关验证。电视以太网使用静态 IPv4，网关和 DNS 均为 `192.168.1.19`。DIYP 的家庭直播源由同一局域网的 `192.168.1.211:4022` 提供。

X96 自行探测 Armbian 主网关 `192.168.1.19` 和 TR3000 备网关 `192.168.1.254`。每次探测并行核验该网关的 TCP DNS A 记录及经其 SOCKS5 出口取得的 HTTP 204。主网关连续两次失败且备网关通过才切换。主网关连续三次通过后，空闲或 DIYP 正从家庭直播源收流时允许回切。外网播放中或播放状态不明时，健康的备网关继续承载流量；此时备网关也失效才切回已验证的主网关。

Android 的有线设置始终显示 `.19`。盒端用表 189 选择 IPv4 外网下一跳，将普通 UDP/TCP DNS 交给选中的网关，家庭直播仍在同一局域网直连。网关端的 `dsh-tv-guard.sh` 识别盒端本次启动的备用回执，开机审计另行核对实际路由和规则。下文 11 月 26 日的帧数和冷启动记录对应当时的固定主网关版本。双网关的构建、真实报文验读和撤回步骤见[盒端接线与回退](x96-install.md)。

2026-11-27 中午在 DIYP 直播期间演练。仅阻断主网关的健康探针，电视于 12:44:02 自动转到 `.254`。12:44:11 恢复探测，12:44:36 自动回到 `.19`。在切换前、备用期间和回切后，普通 UDP/TCP DNS 得到有效回答，HTTPS 下载的 JPEG 均为 4523 字节，抓包确认三种流量的下一跳依次为主、备、主。31 次采样中直播维持同一条 TCP 连接，硬解增加 3368 帧，掉帧、帧错误和硬件错误均为零，默认 netId 一直是 101。已启用开机入口，本次演练在同一次开机内完成。

## SmartTube Beta 开机更新提示

盒端的 Magisk 入口 `/data/adb/service.d/96-smarttube-update.sh` 在 Android 启动完成后读取已装 Beta 的版本码，并以独立提示应用的 UID，通过系统 HTTPS 查询 SmartTube 内置更新器使用的官方 ARMv7 Beta 清单。每次启动成功检查一次，离线时逐步延长重试间隔至 15 分钟。版本相同则安静退出。上游有新版时，等待屏幕亮起、当贝等默认桌面在前台、硬解与媒体会话空闲且无媒体音轨播放，再用遥控器显示对话框。选择“稍后”结束本次提醒；选择“打开 SmartTube”进入官方应用，可在“设置 → 关于 → 检查更新”确认安装。盒子既可使用主网关，也可使用备用网关。

`/data/misc/x96-boot-status/smarttube-update` 依次记录启动编号、状态、已装版本码与名称、官方版本码与名称、成功查询时间戳。状态包括 `retry`、`current`、`installed_ahead`、`available`、`prompted`。在当前启动手动运行一次晚期入口可核对实际请求；同一次启动的已完成记录会去重。现场回滚时移出本入口，按完整参数停止本入口的后台脚本，再移除独立提示包 `cn.hahaxiong.tvupdate`。SmartTube Beta 由其官方更新器管理。

提示包使用本机专属签名。构建入口为 `smarttube-update/build.sh BUILD_DIR OUTPUT.apk KEYSTORE ALIAS`，环境变量 `KS_PASS` 提供密码。离线回归使用 `python3 -B smarttube-update/test-watch.py`。[官方 Beta 更新源配置](https://github.com/yuliskov/SmartTube/blob/32.85/common/src/stbeta/res/values/update_urls.xml)

### SmartTube 原生更新下载的香港出口（2026-12-05）

Armbian 主网关把电视 TUN 来源 `192.168.1.144/32`、TCP 443、目的域名为 `github.com` 或 `release-assets.githubusercontent.com` 的新连接送到 `hk-hy2`。规则在 TLS 嗅探之后、一般路由之前生效。运行中可从回环 Clash API 的 `/rules` 核对匹配条件，从 `/connections` 核对上述两个域的实际 `chains`。

09:12 原生下载器经 `direct` 超时。09:18 网关观测到两个发布域名均命中香港规则，SmartTube 自带检查器用 2.137 秒识别最新版 32.87（2477），原生下载器用 3.855 秒读完 25,625,420 字节，SHA-256 为 `cb034f249107805336982e2bb0a71c3a693ff453370c3bc5d9802047d9efd920`。期间 DIYP 沿同一局域网 TCP 连接继续播放，硬解帧增至 16320，掉帧和错误均为零。

重建私有网关配置时，在网关上运行 `python3 github-download-route.py /etc/dsh-gateway/config.json <新文件路径>`，把规则合入候选，再用 `sing-box check -c <新文件路径>` 校验。[配置生成脚本](smarttube-update/github-download-route.py) 与 [规则](smarttube-update/github-download-rule.json) 应放在同一目录。替换配置前将现役文件保存为仅 root 可读的备份。sing-box 1.14.4 的 SIGHUP 会重建内部实例并断开其承载的现有连接。此次在确认前台 DIYP 正由家庭局域网直接收流后加载，随后回读同一直播连接、硬解帧和原出口选择器。回滚时恢复备份并按同样条件加载。

## 11 月 27 日主备版本断电开机验收

用户断电重启后，网关审计于 12:56:12 开始记录，13:00:28 得到 `observed_checks_pass`。本次启动的早期网络、SmartTube 传输规则、晚期网络回执分别在第 7、15、25 秒写入。第 32、78、102、154、287 秒五次采样均确认主备守护只有一个实例，旧守护为零。业务默认网关和 UDP/TCP DNS 始终为 `.19`，默认网络编号为 101，配网失败为零，以太网没有全局 IPv6 地址或 IPv6 默认路由。另从电视发起普通 UDP/TCP DNS 和 HTTPS 请求，收到有效回答及 4523 字节的完整 JPEG，抓包确认三者的实际下一跳均为主网关。备用网关的独立探测也通过。本次开机验证的是自动启动和主态；主备往返的实测时序见上一节。

两路家庭直播源均返回有效 MPEG-TS。DIYP 在四次前台采样中每秒分别增加 52、50、50、52 个硬解帧；13:00:37 的硬解计数为 12506，掉帧、帧错误和硬件错误均为零。SmartTube 本次只验到网络可达，前台未播放。开机日志另有一次厂商音频服务 SIGSEGV，堆栈经过蓝牙音频输入流关闭。系统随后拉起服务，DIYP 音轨已启动，截至观察结束未再出现。后续若出现无声，可按同一启动编号核对崩溃次数、服务恢复和播放器音轨状态。

## 开机修复与验收（11 月 26 日晚）

旧脚本负责主备网关切换，并在循环里清除 eth0 的 IPv6 地址，以免电视经主路由直接出网。静态 IPv4 配置仍在，但 Android 11 的 IpClient 记录了 9 次已配通后再次配置失败，直播连接随默认网络重建而断开。Magisk 按执行权限运行通用启动脚本，文件名加 `.disabled` 后仍可能被运行。[Magisk 启动脚本说明](https://topjohnwu.github.io/Magisk/guides.html#boot-scripts)

开机现由早期入口拦截 eth0 的 IPv6 路由通告，晚期入口在网络变化后检查防火墙，保留 Android 安装的地址和路由。前五分钟按开机时钟在 30、60、120、240、300 秒补查，之后监听网络事件。SmartTube 的传输规则按实际 UID 安装。启动回执写在盒上 `/data/misc/x96-boot-status/`。原有的空 DNS 启动入口也已移出启动目录。[盒端接线与回退](x96-install.md)

网关的 `dsh-tv-guard.sh` 在同一次已完成启动且有线链路就绪后，连续两次查到相同的路由偏离才启用应急路由。择优测速和 IPv6 对照测速遇到播放器前台会跳过。独立的出口看门狗仍用小请求检测真实失联，切换前复核播放进度、备用可达性及当前出口。PoToken 守护只记诊断信息。网关运行文件映射如下。

| 仓库文件 | 网关位置 |
|---|---|
| `dsh-media-pick-exit.sh` | `/usr/local/sbin/dsh-pick-exit.sh` |
| `dsh-media-state.sh`、`dsh-watch-exit.sh`、`dsh-st-guard.sh`、`dsh-tv-guard.sh`、`dsh-tv-boot-audit.py` | `/usr/local/sbin/`，同名 |
| `dsh-media-v6ab.conf` | `/etc/systemd/system/dsh-v6ab.service.d/90-tv-idle.conf` |
| `dsh-tv-boot-audit.service`、`dsh-tv-boot-audit.timer` | `/etc/systemd/system/`，同名 |

网关已启用 `dsh-tv-boot-audit.timer`。每次观察到新的 boot ID，前四分钟分时记录 Android 配网失败次数、网卡和 DNS、规则、YouTube 可达性、两条家庭直播源的 TS 数据，并在播放器恰好处于前台时采样硬解帧。最近 12 次结果在 `/var/lib/dsh-tv-boot-audit/<boot-id>.json`。结果 `observed_checks_pass` 需要覆盖自然启动并收到本次启动的早期、晚期、SmartTube 三种回执。`late_join_checks_pass` 表示盒已运行后才开始观察。

2026-11-26 20:08 用户断电重启，启动编号 `1b0969ef-60c4-484d-b0e2-d9d2842e5ae8`，20:13 验收结果为 `observed_checks_pass`。开机第 45 至 295 秒共五次采样，默认网络编号始终为 101，IPv4 网关和唯一 DNS 均为 `192.168.1.19`，以太网无全局 IPv6 地址和 IPv6 默认路由。Android 配网失败 0 次，旧脚本进程 0 个。盒端两路家庭直播均读到有效 MPEG-TS。前台 DIYP 的 1080p 直播在 30 秒内从 275 增至 1936 帧。随后 SmartTube 同一条 1080p 视频在 65 秒内从 282 增至 4353 帧。两段的掉帧、帧错误和硬件错误均为 0，全程只读采样。

系统网络稳定期间还观察到独立的应用故障。1440p 视频在 262.168 秒缓冲见底并自动重载。短时把新请求换到 Rack 后仍报 SABR 重载和音轨选择数组越界，已恢复原 ZGO 出口。随后另一条 1080p 视频恢复硬解。此段无法证明原 1440p 视频已恢复，也不能用 YouTube 的 204 响应推定所有视频都可连续播放。[官方 32.80 音轨选择源码](https://github.com/yuliskov/SmartTube/blob/32.80/common/src/main/java/com/liskovsoft/smartyoutubetv2/common/exoplayer/selector/TrackSelectorManager.java#L319)

本次网关四份旧脚本保存在 `/var/backups/dsh-tv-boot-20261126.7XedRr/before/`。确需撤回网关部分时，先停用新增审计 timer，再从备份逐份原子恢复同名脚本至 `/usr/local/sbin/`，移出新增的 v6ab drop-in 并执行 `systemctl daemon-reload`。盒端旧入口在 `/data/adb/dsh-gateway/dsh-tv-boot-20261126.7XedRr/before/`。恢复旧网络策略会重新引入已记录的风险。

## 直播断流

19:31 的 DIYP 读流错误紧随 Android 默认网络断开。网络随后约每 10 秒重建。从旧进程的命令行核实，`/data/adb/dsh-gateway/watch.sh` 仍在循环清除 eth0 的 IPv6 地址。其启动入口虽有 `.disabled-20261125` 后缀，仍在 Magisk 的 `service.d` 内且可执行。

已将旧入口移至 `/data/adb/dsh-gateway/99-gateway.sh.disabled-20261125`（0600），终止了该脚本的旧实例。最后一次网络重建发生在终止进程之前，因此这一步消除的是重复触发条件。后续观察到默认网络保持在 110。盒端分别从“综合高清”和“北京卫视”读到 HTTP 200 及 261837 字节的 MPEG-TS 正文。此次验收保留 SmartTube 前台，未在 DIYP 里切台。

## SmartTube 卡在 127.538 秒

SmartTube 32.80 在同一位置反复重载，音视频缓冲见底。故障窗口内，一条 Googlevideo 连接约 38 KB/s，播放器仍收到正文并报告保护状态 OK。实播恢复时，网关记录到原 ZGO 出口的两条 TCP 视频连接持续收包。排查中曾把新连接短时指向 Rack，回读确认恢复播放的媒体连接仍在 ZGO，随后已将选择器恢复为 `zgo-hy2`。

电视端 `/data/adb/service.d/98-smarttube-transport.sh` 以 0700 安装。它在软件包可见后查询 SmartTube 的用户 0 UID，仅对该 UID 新建的 IPv4 UDP/443 流返回端口不可达，使客户端可以回退到 TCP。重复执行会复用现有规则。实机已验证规则命中、TCP 媒体正文和 1080p 持续解码；本次保留前台播放，未重启验证。

恢复后在 19:39:41 至 19:42:02 每约 12 秒采样，原视频保持播放，硬解帧从 502 增至 9170，掉帧、帧错误和硬件错误均为零。播放器已请求到 310 秒处的媒体分片。

撤回时把此入口移出 `service.d`，按 `iptables -S OUTPUT` 显示的实际 UID，将该条规则的 `-A` 改成 `-D` 单独删除。在生产盒上可用 `dumpsys media_session` 配合 `/sys/class/vdec/vdec_status` 间隔采样；状态为播放时进度字段可能保持上次发布的数值，应同时核对解码帧持续增长。

## 网关 DNS

电视把 UDP 和 TCP 53 发给网关。网关现役 `dsh-dns-relay.service` 运行 `/usr/local/sbin/dsh-dns-relay.py`，监听 LAN 的 UDP 53 和回环 TCP 19553。`dsh-dns-tcp.socket` 接收 LAN 的 TCP 53，由 `dsh-dns-tcp.service` 交给回环监听。两种协议优先走现有 sing-box DNS 分流。仅对脚本列出的媒体、图片、登录、更新域名的 A 查询，在主路超时、SERVFAIL、无有效 IPv4 地址或回复无效时启动独立 SOCKS 上的 DNS-over-TLS。先并行圣何塞和香港，均失败再并行 ZGO 和日本中转，按映射查端口。每组最多 1.55 秒，加主路 0.5 秒共 3.6 秒。保留 TLS 证书、问题和事务 ID 校验。国内域名、AAAA、明确 NXDOMAIN 和截断后 TCP 重试沿用原策略。

升级时先将中继部署到网关并确认回环 TCP 19553 已监听，再应用本目录 TCP 服务单元。离线回归运行 `python3 dsh-dns-relay-test.py` 和 `bash dsh-media-test.sh`。验证备用路径时，在单独的回环测试端口启动中继，将测试进程的主上游指向本地未监听端口。实测 UDP 与 TCP 各获得 8 条 A 记录。生产盒端验证了 YouTube UDP、缩略图 TCP、央视 IPv4、YouTube AAAA 空回答与无效域名 NXDOMAIN。

2026-12-04 21:27:29，SmartTube 更新器记录下载主机无地址。翌晨复核时主 DNS 已能返回 4 条 IPv4 地址，旧中继的备用名单遗漏了这条更新路径。当时上游究竟超时还是返回空答案，现存日志无法区分。

12 月 5 日开始，`github.com` 和 `release-assets.githubusercontent.com` 两个精确主机的 A 查询在主上游超时、SERVFAIL 或成功应答中缺少 IPv4 地址时，经证书校验的备用 DoT 查询。两种协议的 NXDOMAIN、截断应答及普通 AAAA 查询沿用原处理。部署前在独立回环端口分别模拟三种主上游故障，两个主机的 UDP、TCP 共 12 项均取回 IPv4 地址。生产 DNS 切换后，两个主机分别取得 1 条和 4 条 A 记录。

## 冷启动通过后的第二次播放错误

11 月 26 日 20:17:57 起，SmartTube 的两条流先超时，随后 YouTube 及缩略图域名报 `UnknownHostException`。网关同期记录电视 UDP DNS 超时，媒体和远程 DNS 都走失联的 ZGO 出口。Android 默认网络仍为 101。原线路短暂恢复后，同片又停在 607.024 秒。出口守护已连续两次探测失败，但旧逻辑只将播放器状态 6（缓冲）列入恢复条件，漏掉了状态 7（错误）且硬解已停止的现场。

修正后的守护复核当前出口故障、备用可达，以及前台 SmartTube 的活动会话和解码状态。20:22:10 它自动把新连接切到香港。20:22:54 至 20:24:26，同片 1080p 硬解从 633 帧增至 6227 帧，掉帧与解码错误均为 0。两条实际 Googlevideo 连接走香港，音视频分片推进到 730 秒和 732.5 秒。20:24:01 网关启用了上述 DNS 回退，播放窗口跨过了此次部署。

此次变更的旧文件位于网关 `/var/backups/dsh-tv-media-20261126.UzaaqH/before/`。撤回 DNS 时需成对恢复中继程序和 TCP 服务单元，再执行 `systemctl daemon-reload` 并重启这两个 DNS 服务。出口恢复条件可单独从同目录还原 `/usr/local/sbin/dsh-media-state.sh`。
