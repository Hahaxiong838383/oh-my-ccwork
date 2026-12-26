---
name: xray
description: dev198 Grok 与 Antigravity 固定出口及断流排查，Xray 客户端与 VLESS/REALITY 服务端运维，含 Hostinger Claude 的 SSH 入口、固定 ISP 出口、回显测速与部署验收，Mac mini headless mihomo TUN、pf fail-closed、Proxy302 美国入口与 Stripe 全链路验证，手机节点排障、VPS 迁移与双栈接入，Android 电视盒后台测试、X96 静态 IPv4 冷启动、DIYP 直播、SmartTube 卡顿与更新转圈、YouTube DNS、启动提速与联网浮窗，网关 TUN 分流、双网关冗余、多出口择优、IPv6 出口与证书续期，以及 X 平台定向路由（ZGO）与 DSH 进程局部代理核验。Netflix 登录、遥控适配和 DRM 不在此技能范围内。
---

# xray - Xray 代理管理

> 管理 Xray 代理引擎：启动/停止/切换/状态检查/分流测试。触发词："/xray"、"代理状态"、"网络不通"

## 电视出口与 NAS 回源共用 VPS

分别核对电视网关的实时选择、实际连接和 NAS 中转的后端流量计数。候选列表里有日本节点，并不说明电视正在使用它。两者共用同一台 VPS 时才计入该机的总负载。测 NAS 播放要从外网取家里的资源，电视向外下载的速度不能代替这个结果。详见[测量与切换验收](../ssh-tunnel/references/nas-hy2-recovery.md)。

## 触发条件

- 用户说"切换代理"、"关 v2ray"、"启动 xray"、"代理不通"、"网络不行"
- 需要检查或修复代理配置时

## Hostinger Claude 部署与排查

从[完整部署手册（含流程图和架构图）](../../../2-Projects/vps-proxy/Hostinger-VPS与固定家宽出口部署Claude-Code.md)查当前拓扑；按故障发生的位置取证。

- **桌面连入。** 从 Air 的 Dock 或 Windows 快捷方式打开新窗口，在新 Bash 中检查 `id -un`、`pwd` 和 `SSH_CONNECTION`，并核对本次客户端 Xray 的对端。正常落点是开发用户家目录；需要接续任务时再进入 tmux。验证换机接回已有会话，要查新接入的 tmux 客户端；旧 Claude 进程可能保留首次连接的环境。
- **应用出口。** 在同一登录 shell 核对代理变量是否存在，并将实测公网 IP 与私有配置约定的出口比对。只输出核对结果，避免带认证信息的代理 URL 进入日志。未认证 API 的 401 证明请求到达认证端点；账号能否工作要由授权后的真实模型答复验证。固定出口的测量无法推断封号概率。
- **凭据与恢复。** EasyTier 可供用户访问 home-studio 的密码库；维护端经 Tailscale SSH 下发指定凭据，并主动拉取备份。GitHub 以认证身份和实际私库操作验收。恢复演练选未提交修改、未跟踪文件和真实会话，核对内容、Git 状态及原会话 ID。未登录阶段可在隔离断网副本用真实 CLI 续接，在线追问单列待验。具体命令见[备份与容量保护手册](../../../2-Projects/vps-proxy/hostinger-protection/README.md)。

**Web 终端与附件。** 浏览器通过 Tailscale 接入 VPS 上的官方 CLI。遇到「发送后还要回车」或「换机找不到附件」时，用独立测试项目和会话复现。未发送草稿属于浏览器标签页，已发送附件在 VPS。用 Air、Windows 各自磁盘上的小文件，放入不同校验词，正文里不写校验词。每端各点一次「发送到终端」，在同一会话核对 CLI 的实际回复。用同名文件查覆盖，用同一请求编号重试并核对官方历史只增加一条用户消息。

窄终端会折叠长草稿的开头。排查自动回车时，检查光标所在的编辑框和可见末尾；旧对话回显也可能命中相同文字。接管输入、目录信任和工具授权分别验证。排查项目目录时，从选择器新建带空格的中文目录，在另一台电脑找到它，点「＋」启动后核对 CLI 工作目录。操作入口、附件限额和存放位置见[Web 使用说明](../../../2-Projects/vps-proxy/hostinger-claude-web/README.md)，已发布版本的实测项见[验收记录](../../../2-Projects/vps-proxy/hostinger-claude-web/release-evidence.json)。

比较线路时，用同一台客户端、同一 SSH 程序和同一台目标机交替测试。让远端收到一个按键后返回可区分的字符，分别记握手时间、回显中位数、P90 和超时次数。Tailscale 同时采样实际 peer 路径；到最近 DERP 的 ping 只覆盖第一段。端口分工、换机验收和恢复入口见[项目交接记录](../../../2-Projects/vps-proxy/2026-11-26-Hostinger-Claude-远程开发交接.md)。

## Mac mini 美国环境（headless mihomo TUN + Proxy302 美国入口）

Mac mini 全系统 TUN、pf fail-closed、Proxy302 换入口或 Stripe/Claude 付款链路核验时，读
[Mac mini 美国环境运维](references/mac-mini-us-tun-proxy302.md)。`e4.proxy302.com`（香港入口）的 ~55 KB/s
是入口计数瓶颈，不是 DMIT 限速；美国入口 `192.210.144.218:3333` 可恢复 26–31 Mbps 且出口仍为 `128.241.44.8`。
macOS 时区自动跳回可能来自 Location Services；Squirrel 在 macOS 27 需手写 third-party 输入源列表并重启；
换 Wi‑Fi/有线前先把静态 IP 改 DHCP 或新网段地址。

## VLESS / REALITY 端口不可达模式

手机 v2rayNG 或其他客户端旧节点突然超时、服务器其他端口仍可达时，先读
[端口路径取证与备用入口](references/reality-port-path.md)。通过双侧包头、正对照和原认证真实请求区分路径与服务故障；
不要把服务监听、新端口成功或手机恢复等同于全部客户端及冷启动已通过。

## VPS 迁移、双栈节点与电视后台测试

迁移机房或 IP、交付 IPv4/IPv6 节点，或要求不影响电视前台验证新线路时，读
[迁移与双栈验收](references/migration-dualstack.md)。先核备份与主机身份，再处理运行时引用；
从实际交付 URI 验证两种地址，电视使用独立有界探针，保留初次失败与正式切换的边界。

SmartTube 开机提示有新版，进入「设置 → 关于 → 检查更新」一直转圈时，分别验证原生检查器读版本清单、原生下载器取完整 APK 两步。前台有人观看时可在盒上后台验证。[SmartTube 原生更新排障](references/tv-gateway-architecture-20261121.md#smarttube-原生更新转圈)

## X96 断电后无网、DIYP 断流或 SmartTube 卡住

SmartTube 点开不播、原版 YouTube 也卡住时，先读[起播、认证与 DNS 排查](references/tv-gateway-architecture-20261121.md#x96-startup-dns)。按应用分别核对前台时间、线程等待、DNS 和实播结果。保留当前播放，勿凭令牌告警清账号、清缓存或重启应用。[12 月 22 日故障与实播记录](../../../2-Projects/vps-proxy/tv-gateway/README.md#x96-playback-20261222)

现役 X96 有线口仅走 IPv4，首选 Armbian（.19）。截至 2026-12-20 用户已关停备用 TR3000（.254），排查时先确认是否重新启用。Armbian 上的香港、圣何塞出口择优不改变盒端网关与 DNS。前台有人观看时，复用已有 ADB 会话，记录前台应用、启动编号与 uptime，保留当前频道、视频和播放器进程。排障从同一段播放的被动采样开始。[盒端主备与实播验收](references/tv-gateway-architecture-20261121.md#现役盒端-ipv4-主备2026-11-27)

1. **辨认开机故障。** 从盒上读取 `/proc/sys/kernel/random/boot_id`，在已有 ADB 连接的网关取 `/var/lib/dsh-tv-boot-audit/<boot-id>.json`。若为 `observing`，等该编号的采样收尾。`observed_checks_pass` 覆盖实际开机，`late_join_checks_pass` 只覆盖接入后的时段。核对同次 early、late、transport 回执、分时 netId 和 IpClient 配网历史。核验双网关还要看 `/data/misc/x96-boot-status/gateway` 的 boot ID 与所选地址、`ha_controller_count` 是否为 1，以及路由、DNS 转发规则和流量计数。旧版审计缺少这些字段时，记为主备未核验。判断真实下一跳时，核对普通套接字的 DNS 回答、HTTPS 正文与对应以太网目的 MAC。[盒端验读方法](../../../2-Projects/vps-proxy/tv-gateway/x96-install.md#双网关验读)
2. **定位重复配网。** 在同一启动内，将 Android 默认网络重建、IpClient 配网失败和 DIYP 读流错误按时序对齐。核对 Magisk 启动目录中的可执行备份及真实进程命令行。退役入口应移出启动目录，并查清它此前拉起的进程。保留 Android 对地址和路由的管理，核对有线口的实际 IPv4 网关与唯一 DNS，并确认全局 IPv6 地址数和 IPv6 默认路由数均为零。`fe80::` 链路本地地址可以保留。[盒端启动接线与回退](../../../2-Projects/vps-proxy/tv-gateway/x96-install.md)
3. **核对实播。** DIYP 在前台时，对齐同一直播连接的收包增量与 `/sys/class/vdec/vdec_status` 的帧数、掉帧及错误数。DIYP 可能没有 MediaSession；独立取得的 MPEG-TS 只证明直播源可读。SmartTube 在前台时，对齐同一视频、清晰度、缓冲位置、媒体分片与硬解帧增量，检查是否越过原卡点。换片或切台后另起一段。若前台一直是 DIYP，YouTube 的 DNS、204 或缩略图成功只记为相应服务可达，SmartTube 本次实播记为未观察。

4. **读到 PoToken 报错时，展开异常链。** `TvPoTokenProvider` 获取令牌也依赖 DNS。底层出现 `UnknownHostException` 或 `EAI_NODATA` 时，按报错时间核对 Android `dumpsys dnsresolver`、网关 `dsh-dns-relay.service` 的超时和媒体出口。远程 DNS 与视频可能同时受一个出口失联影响。若出现持续的 `SabrPoTokenError` 且详情为 `PoToken error: PENDING` 且同期解析、连接正常，再查播放器挑战缓存。[两种报错的现场记录](references/tv-gateway-architecture-20261121.md)
5. **把恢复时间对到具体动作。** 当前台 SmartTube 状态为 7（错误）且硬解已停止，核对原出口连续失败、备用探测和 `journalctl -t dsh-watch` 的实际切换时间，再看同一视频连接的出口、字节和帧数。若还有 DNS 回退改动，在独立回环测试端口让测试实例的主上游失联，分别用 UDP、TCP 查询支持回退的媒体域 A 记录，核对有效回答及 `media A fallback answered via` 日志。一次运行中实播恢复和一次备用解析验证应各有自己的时间与证据。[故障时序与验证方法](../../../2-Projects/vps-proxy/tv-gateway/README.md#冷启动通过后的第二次播放错误)
6. **认领崩溃进程。** 开机广播会短暂拉起播放器。按包名、PID 对齐 events 的启动、退出、`am_crash`、`am_anr` 与 `dumpsys activity exit-info <包名>`。退出原因为系统回收且标注 `empty` 时，归为后台空进程回收。crash 缓冲如报厂商音频 HAL 的原生崩溃，单列该进程，再核对 HAL、audioserver 是否运行及当前播放器 UID 的音轨是否 started。开机校时前的日志按启动顺序定位。

## 盒端运行 sing-box 的旧部署

电视盒 Android 上的 SmartTube / YouTube DNS、断电后代理恢复或开机缓存问题，先读
[电视 DNS 与冷启动维护](references/tv-dns-coldboot.md)。该模式维护设备上的 sing-box、
Magisk 启动链和应用偏好；下面的 `launchctl`、`networksetup`、`~/xray/` 客户端命令不用于电视。
先核当前前台与用户允许的中断范围，再选择只读取证、下次启动部署或已授权的重启验收。

2026-12-22 `org.smarttube.beta` 已从官方 32.93 原位升级至 32.99（2489，armeabi-v7a），实播通过。现场版本和 UID 用 `dumpsys package` 回读。
UID 迁移、观察器重建与更新线取舍见该参考。
启动慢、桌面联网浮窗或重启截图验收，再读
[启动耗时与联网提示](references/tv-startup-status.md)：按本 boot 的真实就绪门计时，保留播放归属与验收边界。

线路优先级、探针口、软件重启后的选择器恢复和吞吐比较，读
[电视 HY2 路径与恢复](references/tv-hy2-path-20261112.md)。配置里的 selector 默认值不等于守护优先级；当前线路健康时，空等 5 分钟不会切回更高优先级。

断电后代理栈不自启、DNS 全挂、以及"某条线优先"的正确做法，先读
[自愈入口与线路偏好](references/tv-proxy-selfheal-20261120.md)：事务重基线要自带兜底，守护的 `recovery_hold_ms` 与候选顺序都不可改，线路偏好只能由 lane-hold 断言实现。

## 电视盒改「网关层代理」模式（2026-11-21）

电视盒里不再跑 sing-box、改为把默认网关/DNS 指向局域网网关机（Armbian）时，先读
[电视盒网关层架构](references/tv-gateway-architecture-20261121.md)。该文给出一套已验收的架构
（4K60 连续 5.5 分钟）、**七个必修坑**：`sniff` 必须显式给 sniffer、TUN 转发流量不按域名路由要用
IP 段兜底、Android 按网卡分表、旧栈 `VIDEO_DNS` 链残留、Magisk 启动目录扫描可执行文件等。X96 现役静态地址由 Android 管理，路由偏离时的应急条件与 DNS 转发见上面的冷启动入口。
盒端主备切换和回切的现役判据见该文开头。第 4 节保留 TR3000 的安装细节与 **extroot 死锁**教训（U 盘只能做数据盘）。

## 网关双主力择优、SmartTube 卡顿与上游 IPv6（2026-12-22）

排查卡顿、自动择优失效、增删出口或换测速源，先读[双主力排障与验收](references/tv-gateway-exit-picking-20261122.md)。关机后若一直推迟，查[邻居状态尾空格](../../../2-Projects/vps-proxy/tv-gateway/README.md#smarttube-stall-20261220)。若启动后反复取消，查[ADB 重连与 ARP 状态变化](../../../2-Projects/vps-proxy/tv-gateway/README.md#x96-playback-20261222)。

- **先查 CPU 和磁盘，再怀疑出口**：`/var/log` 是 47M zram 卷，写满会让 rsyslog 自旋（实测 1.5 核、
  5 分钟 5 万条日志），同一出口吞吐从 19 掉到 9 MB/s。已装 `dsh-log-guard.timer` 兜底。
- **先确认卡点和实际出口。** 对齐分片、AudioTrack、硬解帧和电视 Googlevideo 连接的起始时间、链路及下载增量。进度静止但帧在增加时保留连接。不要用低码率、单次 204、切换后的选择器值推断旧视频卡顿原因。
- **查判决是否发生。** 核对监测心跳、空闲条件、择优日志和成功时间戳。前台不跑大流量测速、不重启网关、不切断旧连接。空闲时香港和圣何塞各用专用探针交替做单流测速，按含建连耗时的中位数比较。生产 1080 对测速域可能直连。
- **REALITY 兼容坑**：sing-box 1.14.4 ↔ Xray 26.11.9 握手不通（`reality verification failed`），
  同参数换 xray 客户端可通 → 服务端无罪；新 v6 出口改 **VLESS+TLS** 即通。
- **野草云端口 ACL**：面板防火墙客户不可关，新端口不报白在 v6 上会被静默丢弃；放行后由
  `dsh-enable-hkv6.sh` 自动接入（幂等）。
- **原生 v6 到 HK 不稳**：首采 13–15 MB/s，随后 0.04–0.4（xray 客户端复测同样坍缩 → 网络层），
  只能当备路；`dns.strategy=ipv4_only` 必须保留，v6 出口写字面地址。
- **证书**：xray 以 `xray` 用户运行，读不到 `/etc/letsencrypt`；用
  `/etc/letsencrypt/renewal-hooks/deploy/sync-xray-cert.sh` 比对 sha256 后同步到 `/etc/xray/tls` 并重启 xray。

## Grok Bot App 无法刷新、网页版正常

先读 `2-Projects/vps-proxy/grok-bot-proxy.md`，不要直接切节点或重启主 Xray。

1. **确认故障界面与进程**：只读查看 App 是否“无法刷新”；按安装路径匹配主进程。安装器卷可能有同 bundle ID 的副本，桌面操作优先指定 `/Applications/Grok Bot.app`。
2. **区分两套网络栈**：Chromium 使用系统代理不代表 Node 后端也代理。只提取主进程的 `NODE_USE_ENV_PROXY`、HTTP/HTTPS_PROXY 和 `--proxy-server`；不要输出完整环境、Cookies 或认证数据。当前专用方案期望 `NODE_USE_ENV_PROXY=1` 且代理为 `127.0.0.1:10809`。
3. **核对真实流量**：用主进程及 Helper 的 TCP 连接、主/专用 access.log 增量确认请求入口和出站。监听端口存在不代表 App 在使用；主配置的 `grok.com` 规则也不能代表 `api2.cursor.sh`、`api3.cursor.sh`、`*.cursorvm.com` 的路由。不要记录工作区私有完整域名。
4. **同期重复对照**：对已观测到的后端分别测清除代理的直连、主入口 10808、专用入口 10809，记录 TCP/TLS/HTTP 与时间。直连 SYN_SENT、专用入口成功时，先检查启动参数，而不是把历史丽萨故障套到本次。
5. **授权后只重启 App**：使用 `grok-bot-lisa-launch.command --restart`，正常退出后重新启动；主 Xray 不重启。启动器会按主 Grok 规则同步专用配置，若目标变化须先说明专用代理重载/连接中断影响。禁止改包、重签名、清会话或关闭 TLS 校验。
6. **三层验收**：启动参数正确、核心后端新增日志命中目标节点、真实界面刷新恢复。短时 HTTP 200 不能代表长期稳定或完整 Bot/远程桌面工作流通过。

**临时启动约定（2026-10-16 用户确认）**：退出后双击专用 `.command`；已正确运行时可用原 Dock 图标唤起。包外启动器不修改原 App，但更新器自动重启和原图标冷启动不保证保留代理环境。不能无证据归因“更新清掉配置”；更新后复核，必要时在维护窗口重新通过启动器启动。当前不加守护、不替换 Dock、不宣称更新后永久生效，也不等同于 TUN 全流量收口。

### 命令行 403 与浏览器验收

遇到 Cloudflare 403，不直接认定节点断连或 IP 被封。核对响应标记和真实浏览器页面；登录态页面只核对加载/错误状态，不复制密钥或账号凭据。2026-10-16 TypeSafe 控制台与 GPT 的新日志均命中 `admin-LISA-DMIT-11443`，curl 返回 403，但 Brave 刷新密钥管理页正常；未因此改路由。节点标签是当日观察，后续仍须现查。

## Codeg / ChatGPT 重连与公司 Lisa 自动容灾

控制器版本不一致、慢响应误触发block、或仅更新控制器时，先读 [Studio容灾升级与验收](references/studio-failover-ops.md)。仓库源码存在改进不等于目标机已部署；用实际文件SHA与运行服务确认。

遇到 `Reconnecting`、`workspace routing discovery timed out` 或DMIT/ZGO/home备用切换时，先读项目交付入口：`2-Projects/vps-proxy/company-lisa-failover/README.md`、`DEPLOYMENT.md`。若当前checkout尚无这些文件，查询本任务所附工作树，不把缺文件误判为未部署。部署日期、PID、选路均须实时复核。

- **分开四层**：Air→Studio SSH/鉴权健康接口（按当前版本确认方法、路径和JSON响应；0.42.2实测POST `/api/health`，GET `/health`可能只是SPA HTML）、远端回环HTTP/文件权限、ACP/原生模型请求、模型上游出站。UI重连文字和同名节点不证明是哪段断了；workspace routing超时不能直接归咎公司→DMIT。WS回落后仍查HTTPS/SSE；200响应头不等于流完整完成。
- **对照要同条件**：同设备/同时间/同目标/真实HTTP mixed与SOCKS入口，多轮采样；固定路径探针绕过自动选路以免自证。401只证到站，最终补现有账号隔离短推理及真实长任务结果，不动原auth/session。历史长流断开仍不能由短canary排除。
- **容灾不扩范围**：精确替换已授权Lisa规则，保留GitHub balancer、X/Grok和其他分流；dev198 仅对已核准的精确域名固定出口，保留 main-balancer 的其他业务。日常API改新连接出口；首次重载须授权和任务空闲门，旧连接不能迁移。
- **状态正确解读**：以state更新时间和进程启动时间解释累计计数；`ALL_DOWN`是本轮三路探测均失败，一轮容忍期间selected仍可能是旧出口，不等于已切block。连续失败门槛后才block；`CONTROL_ERROR`是控制面异常，不能伪装为节点失败；日志读回/配置哈希冲突须停止变更。
- **家中备用隔离**：Studio mesh10810与Air SSH→home loopback10811是不同服务。Air曾在home被观察为改写后的来源IP；先核对两端socket实际源地址，不盲目扩大ACL。SSH使用既有授权密钥、严格hostkey校验、仅loopback本地转发和独立SOCKS认证；不能绕过权限或重启家中原代理。
- **失败留证与可恢复**：每次验收保存无凭据exit/http/耗时/路径回执。未达标恢复原配置，并核对原始字节和服务；回滚必须支持“文件已恢复、重载未完成”的再次执行。禁止遇未知失败反复上线，先隔离复测。只操作本次拥有的进程/目录；配置漂移不强覆盖。
- **验证与告警边界**：三路最终都依赖Lisa，不能覆盖Lisa整体故障、物理断网、账号权益或TCC权限；短时全失败后自恢复与持续故障分开报告。只读观察不自动改生产，健康不刷屏；部署完成不等于一个工作日或长SSE观察已通过。

## dev198 模型固定出口

2026-12-26 起，dev198 上 Grok 的 5 个和 Antigravity 的 9 个精确域名从本机 10808 的 `in-main` 直接指定 `outboundTag=cf-dmit`，固定 DMIT → Lisa。两者均不经过均衡器，主线故障时不会改走 ZGO、US2 或 Mini。飞书优先直连。其余请求仍走 `main-balancer`，它的 Grok 探测流量不代表 H 实际派发路径。

1. 对照设备记忆确认主机和用户服务，核对 `systemctl --user status xray.service`、在用文件摘要与[发布回执](../../../tasks/evidence/2026-12-26-dev198-xray.json)。[版本转换脚本](scripts/pin_dev198_20261226.py)只能从上版受限备份生成独立候选，漂移时停止。禁止输出节点参数或上传配置。
2. 检查两引擎真实请求所在时段的 `journalctl --user -u xray.service`。确认模型目标都命中 `[in-main -> cf-dmit]`。分别核对 H 的 `egressByEngine`、实际回复及飞书直连。TLS 成功只说明网络握手成功。
3. 停线验证仅限隔离实例，确认没有其他出站被选中。涉及重载先检查任务、审批、队列、活动连接、连续静默和私有回滚快照。恢复旧版会重新开启自动切线，需要明确确认。

## dev198 Antigravity 主备路由

以下为 2026-12-24 的历史版本。现行配置见[模型固定出口](#dev198-模型固定出口)。先对照设备记忆确认别名，用 `systemctl --user status xray.service` 和 `ss -ltnp` 核对实际进程及监听。主入口为本机回环 mixed 10808，10809 已撤。核对 `~/.config/xray/config.json` 的规则顺序。

| 流量 | 路由和验收 |
|---|---|
| 飞书 | 5 条后缀匹配优先直连。核对直连规则在模型分流及兜底之前。 |
| Antigravity | `in-main` 的 9 个精确域名见[只读核验脚本](scripts/verify_dev198_20261224.py)。`agy-lisa` 只选 `cf-dmit`，即 Air 实测的 DMIT → Lisa。`fallbackTag` 为独立的 `admin-dmit-ZGO-不限速`。Air 的 `cf-zgo` 也经过 Lisa，不能替代这个备用出口。 |
| Grok 和其他请求 | `main-balancer` 保留 ZGO 和两条 US2 的 leastPing 选择，保底 ZGO。不要全局改为 Lisa。 |

- 核对 Air 时先看 `xray api bi` 中 `cf-lisa` 的实际选择，再用同时间的请求日志确认。只在私有环境比对出站参数。停用 Mini 要同时检查监听、入站、出站、规则、选择器、保底和探测列表，旧备份不能整份回灌。
- 对本次发布，在仓库根目录执行下方只读命令。使用 dev198 上的私有原件在内存重建并比对字节和摘要。失败先查版本与备份，禁止自动覆盖。验收快照另存为同目录的 `accepted-config.json`，不得提交原件或输出节点链接。

```sh
ssh -T dev198 'cd ~/.local/state/h-main-dmit-20261224 && python3 -IB - original.json ~/.config/xray/config.json' < .claude/skills/xray/scripts/verify_dev198_20261224.py
```

- 配置一致后仍要验证运行态。涉及重载时先核实授权、在途任务、投递队列、连续静默及现有连接。以真实席位完整回复和同时间 `journalctl --user -u xray.service` 路由记录验收，另核对飞书直连及 Grok 选路。
- 只在隔离实例模拟主线失效与恢复，复用生产探测节奏。`burstObservatory` 共用 Grok 探针，间隔 15 秒、采样 2 次、超时 8 秒，可能漏掉 Google 单站故障。[实机回执](../../../tasks/evidence/2026-12-24-dev198-xray.json)中的 28 秒和 6 秒仅是观测值。

## Air 受管代理、ChatGPT 重连与维护

处理 Air 的 `cf-lisa`、ChatGPT 反复重连/功能缺失、8888 管理页或规则更新时，先读 [Air 受管代理维护](references/air-managed-failover-maintenance.md)。静态 `cf-block` 不代表当前正在阻断；核实际override、状态新鲜度与目标日志。受管安装不直接套用下方批量切换、独立改配置或自动重启流程。

## X 平台与 DSH 局部代理

处理 Mini/DSH 的 X 访问、ZGO 路由或“代理通但读不到帖子”时，先读 [X 定向分流与公开帖验收](references/x-public-post-access.md)。已有 DSH/模型直连要求时，默认 switch/proxy on 流程不适用：只处理授权目标的路由与抓取子进程，不为 X 开启全局代理。

## 可用命令

### /xray switch — 从 v2rayN 切换到 xray（最常用）

关闭 v2rayN 后一键切换。等同于 `bash ~/xray/switch-to-xray.sh`。

执行流程：
```bash
bash ~/xray/switch-to-xray.sh
```

脚本自动完成：
1. 杀掉所有残留 xray 进程（包括 v2rayN 的）
2. 通过 launchctl 启动 xray
3. 启动 xray-manager Web UI (localhost:8888)
4. 设置系统代理（SOCKS + HTTP + HTTPS → 10808）
5. 验证 Anthropic / Gemini 连通性

### /xray status — 检查代理状态

```bash
echo "=== xray 进程 ==="
ps aux | grep '[x]ray/xray' | grep -v Claude

echo "=== 系统代理 ==="
networksetup -getsocksfirewallproxy Wi-Fi | grep -E "Enabled|Port"
networksetup -getwebproxy Wi-Fi | grep -E "Enabled|Port"
networksetup -getsecurewebproxy Wi-Fi | grep -E "Enabled|Port"

echo "=== Web UI ==="
curl -s http://127.0.0.1:8888/api/sysproxy --connect-timeout 2

echo "=== 连通性 ==="
for domain in api.anthropic.com gemini.google.com www.youtube.com; do
    code=$(curl --socks5 127.0.0.1:10808 "https://$domain" -o /dev/null -w "%{http_code}" -s --connect-timeout 5)
    echo "$domain -> $code"
done
```

### /xray restart — 重启 xray

```bash
launchctl unload ~/Library/LaunchAgents/com.xray.proxy.plist 2>/dev/null
sleep 1
launchctl load ~/Library/LaunchAgents/com.xray.proxy.plist
sleep 2
echo "xray 已重启"
```

**绝对不要用 `kill` 或 `killall xray`**，launchd 的 KeepAlive 会导致多进程抢端口。

### /xray proxy on|off — 开关系统代理

```bash
# 开启
networksetup -setsocksfirewallproxy Wi-Fi 127.0.0.1 10808
networksetup -setsocksfirewallproxystate Wi-Fi on
networksetup -setwebproxy Wi-Fi 127.0.0.1 10808
networksetup -setwebproxystate Wi-Fi on
networksetup -setsecurewebproxy Wi-Fi 127.0.0.1 10808
networksetup -setsecurewebproxystate Wi-Fi on

# 关闭
networksetup -setsocksfirewallproxystate Wi-Fi off
networksetup -setwebproxystate Wi-Fi off
networksetup -setsecurewebproxystate Wi-Fi off
```

必须同时设三个（SOCKS + HTTP + HTTPS），否则部分应用不走代理。

### /xray log — 查看日志

```bash
strings ~/xray/xray.log | tail -30
```

排查路由问题时临时开 info 日志：
```bash
# 修改 config.json 的 log.loglevel 为 "info"，然后 launchctl 重启
# 排查完改回 "warning"
```

### /xray dns — 移动热点与 DoH 故障排查

页面打不开时，先判断请求消失在哪一层，**不要看到网页故障就重启远端服务**：

1. `ipconfig getsummary en0` 检查 DHCP 与 `ANDROID_METERED`，确认是否为移动热点；移动公网
   出口频繁变化会让持久 DoH 连接出现 `context deadline exceeded` 或 `read/write on closed pipe`。
2. `~/xray/access.log` 的 `accepted` 只表示本机 mixed/SOCKS 入口接单，不表示 DNS、出站 TCP/TLS
   或远端服务成功；必须与目标服务器 nginx/access log 按秒对撞。
3. 旧页面还能轮询、新页面打不开，优先检查 DNS cache 与 keep-alive：旧连接可能复用现有
   HTTP/2/TLS，新连接必须重新解析域名。
4. 国内域名不要只依赖 DoH。推荐配置语义：系统 resolver + `223.5.5.5` + `119.29.29.29`
   并行、`serveStale=true`、`serveExpiredTTL=86400`、`disableFallbackIfMatch=true`。server 级
   `skipFallback` 不能替代顶层 `disableFallbackIfMatch`；否则命中国内规则后仍可能触发默认 DoH。
5. 仅对自有、IP 稳定且有回滚备份的关键域名设置 `dns.hosts`；固定 IP 后同时核对 domain/IP
   路由标签，避免域名解析改变后落入错误的默认 outbound。第三方域名禁止随意固定。

修改后必须完成：

```bash
~/xray/xray run -test -c ~/xray/config.json
launchctl kickstart -k gui/$(id -u)/com.xray.proxy

START=$(date '+%Y/%m/%d %H:%M:%S')
for url in https://<关键入口> https://open.feishu.cn/document/home/index https://www.baidu.com; do
  curl -x socks5h://127.0.0.1:10808 -sS -L -o /dev/null --max-time 15 \
    -w "$url %{http_code} %{time_total}\n" "$url"
done
awk -v s="$START" '$0 >= s && /app\/dns: failed/ {print}' ~/xray/xray.log
```

验收至少包括：`Configuration OK`、launchd 单一 PID、目标路由标签正确、目标服务器确有请求、
重载后主动探测的新增 DNS 错误为 0。物理断网无法由 DNS 配置消除，结论必须明确边界。

## 路由规则速查

> ⚠️ 下表是 **2026-08-21 从 `access.log` 实测**得到的，不是读配置推的。
> **读配置推不出实际走向**——规则自上而下先匹配先生效，靠后的规则会被前面的抢走。
> 实例：配置里规则 #18 明写 `x.com → HK-HKT-A`，而实测 `x.com` 走的是 DMIT-Gemini（被前序规则截胡）。
> ⇒ **判断"某域名走哪个节点"唯一可信的方法**：
> `grep -F "<域名>:" ~/xray/access.log | tail -1` 看 `[socks -> <出站tag>]`。
> ⚠️ access.log **两种行格式并存**：SOCKS 入站记 `tcp:host:port`、HTTP 代理入站（浏览器系统代理）记
> `//host:port`——grep 模式别只写一种，否则对另一形态的流量全体假阴性（2026-08-31 差点漏判）。

| 分组 | 实测出站（2026-08-21） |
|------|------|
| `api.anthropic.com` | **新美宅-Claude-GPT**（64.186.235.107:7443 → 落地 lisa 154.44.3.170） |
| `github.com` 系 27 域 | **balancer `github-us2`**（两个 Gemini专用-US2 leastPing 优选，fallbackTag=DMIT-Gemini；JP-Linode-V1 手动兜底预案）—— 2026-09-01 因 DMIT 流量限速切换，**五台全同步**：Air / Mini / home-studio / linux-lan(sudo 密码在 hs Vaultwarden 条目 `linux-lan`) / **公司 Studio(fu-121 用户 ~/xray，2026-08-13 起有本机 xray，旧记载「Studio 无 xray」作废)** |
| `chatgpt.com`/`openai.com` 系 79 域 | **新美宅-Claude-GPT**（2026-09-03 统一，Air 已改；Mini/hs/linux-lan/Studio 未同步）——旧记载「chatgpt.com 走 DMIT-Gemini」已作废，`yecaoyun.com`（野草云，与 ChatGPT 无关，此前误混进同一条规则）单独留在 DMIT-Gemini 未动 |
| `gmail.com` / `yt4.ggpht.com` | JP-Linode-V1 |
| `youtube.com` / `x.com` | DMIT-Gemini-vps-chenchuan |
| `registry.npmjs.org` | 新美宅-Claude-GPT |
| `dmit.io`（DMIT 官网/客户后台） | **direct**（2026-09-11 并入规则 #15 自有服务商 direct 组，与 contabo.com/hostinger.com 同类） |
| 大陆域名（`geosite:cn`） | direct |
| **其他（兜底）** | **DMIT-Gemini-vps-chenchuan**（⚠️ 真实落地出口 IP = `38.49.38.237`，2026-09-03 实测——**与两个 `Gemini专用-US2-*` 节点同一台机器**，不是"美宅系"记载的 lisa 154.44.3.170；那条记载专指「新美宅-Claude-GPT」与「美宅-Claude-GPT_mychenchuan」两个节点）← 见下方"改默认节点" |

### 🔴 DMIT admin 不限速端口切换（2026-09-11）——五台现状 + 摸排方法论坑

DMIT 常规端口（6443/7443 等）流量超额被限速后，DMIT 新开了两个不限速的 admin 端口，落地跟旧端口完全相同（丽萨 154.44.3.170 / ZGO 落地 38.49.38.237），只是走 `64.186.235.107` 中转口的端口号不同：`admin-dmit-LISA-不限速`(11443→丽萨)、`admin-dmit-ZGO-不限速`(11447→ZGO落地)。用批量改 `outboundTag`/`balancer.selector`+`fallbackTag` 的方式把旧节点引用切到新节点（不覆写旧节点定义，保留可回退）。**五台现状**：

| 机器 | 补的新节点 | 改动 | 备注 |
|---|---|---|---|
| Air | LISA+ZGO | 11 条规则 + 1 balancer(`github-us2` fallbackTag) | B组(US2/美宅_mychenchuan 直连)未动 |
| Mini | LISA+ZGO | 2 条规则(#4/#8) + 1 balancer | 复刻 Air |
| Studio | 只ZGO | 1 条规则(#1) + 1 balancer | 本来就没走丽萨这条线 |
| dev198 | 当时只换 ZGO | 当时修改 `main-balancer` 的 selector | 历史记录，现行规则见 [dev198 固定出口](#dev198-模型固定出口) |
| home-studio/linux-lan | 未处理 | — | 这次范围限定"公司里"设备，家用机未动 |

**dev198 旧配置排查记录，已于 2026-12-24 更新主备线路**
1. **身份陷阱**：`ssh dev198` 的 `~.ssh/config` 没写 `User`，实际登录身份是 `chuan` 不是我以为的默认用户——之前"无标准xray config"的判断是错的，只是没找对路径模式（真实路径 `/home/chuan/.config/xray/config.json`，既不是 `~/xray/` 也不是 `/usr/local/etc/xray/`）。排查"某机器没有 xray"前必须先 `ss -tlnp`/`lsof -i :<port>` 查真实监听进程 + `cat /proc/<pid>/cmdline` 反查配置路径，标准路径试不到不等于没有。
2. **猜错转发方向**：一开始猜"10808 是被 frp 从别的机器转发进来的"，结果 `frpc.toml` 其实是反方向（把 dev198 自己的服务暴露到公网），跟 10808 毫无关系——10808 是本机自己的 xray 在监听（`systemctl --user` 管理，unit 名 `xray.service`）。
3. **access.log 不是想当然的"同目录文件"**：这台配置里 `log` 没有 `access` 字段，不产生文件日志，走 stdout 被 `systemd-journald` 接管——查日志要 `journalctl --user -u xray`，不是 grep 一个瞎拼的文件路径（瞎拼路径去 grep 违反不准猜红线，必须先读 config 确认 `log.access` 字段存在与否）。
4. 旧配置曾因探测失败转到 Mini。当前已移除该线路。核验要同时看选择器、保底出口、探测状态和真实请求日志。

**摸排方法论坑（最贵的一个，进了 memory `feedback_xray_domain_ip_and_rule`）**：判断"哪些 outbound 指向丽萨/ZGO 这两个落地"时，一开始只查 outbound 的 `settings.address` 字段是否**直接等于**落地 IP——完全漏掉了「新美宅-Claude-GPT」「DMIT-Gemini-vps-chenchuan」这两个经 `64.186.235.107` 中转访问同一落地的节点（它们的 `address` 字段是中转 IP 不是落地 IP），而这两个恰恰是本次真正要换的对象。查某个落地 IP 归属，必须同时覆盖"直连该 IP"和"经中转到该 IP"两种 outbound 定义模式，只查字面地址字段相等 = 只覆盖了对象的一种形态。

**Mini 的 X 专项更新（2026-10-19）**：上表是历史快照，不代表所有设备当前路由。Mini 的 `x.com/twitter.com/twimg.com/t.co` 已单独指向 `admin-dmit-ZGO-不限速`，真实 X 请求日志验证通过；其他设备未同步。用前仍查当前配置与对应请求日志，细节见 [专项参考](references/x-public-post-access.md)。

### 🔴 domain+ip 写进同一条规则 = AND = 整条静默失效（2026-08-31 事故）

- xray 语义：**同条规则内 domain 与 ip 是 AND**（需同时满足）；且 `domainStrategy: AsIs` 下域名流量不解析 IP → 含 ip 条件的规则**对域名流量永不命中**。想要「域名或 IP 任一命中就走 X」必须写两条规则。
- 事故：47 域名的 direct 规则被 Web UI 编辑时补了 `ip: 8.218.26.17/32`（aliyun-hk，意图是给它直连）→ 整条失效一个月。隐蔽在于：列表里国内大厂/.cn 域名被后面的 `geosite:cn` 兜住，只有非 .cn 自有域名（hahaxiong.cc 全系/chenchuan.cc/hf-mirror.com）漏进兜底绕道境外——fn2 NAS 访问 3.9s，拆分后 0.03s。同一坑 7-29（H平台DNS抢修）、8-16（cli4）两次写入，根因是 **UI「域名/IP」两框并列直觉是 OR，引擎语义是 AND**。
- **守护已机械化（2026-08-31）**：manager `POST/PUT /api/route` 遇 domains+ips 并存自动拆两条独立规则；rule-updater 每日 03:00 lint 全配置混写，结果写 `rule-updater.status` 的 `config_lint` 字段 + log 行 `CONFIG-LINT`（status=`lint_warning`）。手改 config 后想主动查：`python3 -c` 扫 rules 里同时含非空 domain+ip 的条目即可。

### 🔴 改默认节点：开关是**兜底规则**，不是 `outbounds[0]`

配置末尾有一条 `{"network":"tcp,udp"}` 的规则（本机是 #22），它**匹配一切**，
于是**所有没被前面规则命中的流量都被它抓走，`outbounds[0]` 永远轮不到**。

⇒ 想换默认节点，**改这条规则的 `outboundTag`**；只把节点挪到 `outbounds` 数组第一位
= **零效果，而且从配置表面完全看不出来**（本 skill 之前就把 `outbounds[0]` 的 HK-HKT-A
误记成"默认"，实际从来没生效过）。改完仍按上面的方法查 `access.log` 验证。

### Linux 机器上的 xray（home-studio / linux-lan）

与本机（macOS + launchd）形态不同，**别把命令跨平台照抄**：

| | Air (macOS) | home-studio / linux-lan (Ubuntu) |
|---|---|---|
| 托管 | launchd `com.xray.proxy` | systemd `xray`（`User=xray`） |
| 重启 | `launchctl kickstart -k gui/$(id -u)/com.xray.proxy` | `sudo systemctl restart xray` |
| config | `~/xray/config.json` | `/usr/local/etc/xray/config.json`（home-studio 为 640 root:xray） |
| geo 资产 | 同目录 | `/usr/local/share/xray/`，靠 unit 里 `Environment=XRAY_LOCATION_ASSET` 指过去 |
| 日志 | `~/xray/access.log` | `/var/log/xray/access.log`（需 sudo 读） |

⚠️ **少了 `geoip.dat`/`geosite.dat`，`geosite:cn`/`geoip:cn` 规则会静默失效**，国内流量全绕道出国。

#### 🔴 代理环境变量注入在哪：两处互补，缺一有形态漏网（2026-08-21 实测）

Linux 机器上让程序走代理，**别只做 wrapper**——wrapper 的作用域是
**「谁的 PATH 命中它」，不是「这个命令」**。只要存在第二条抵达同一程序的路径，包装就形同虚设。
（实例：`/usr/local/bin/claude` 是 wrapper，但 `.bashrc` 的 PATH 让 `~/local/node/bin/claude`
排更前，远程 IDE 调的是后者 ⇒ 拿不到代理 ⇒ `403 Request not allowed`，
**症状像账号/网络问题，完全不像 PATH 问题**。）

| 注入点 | 覆盖的调用形态 |
|---|---|
| `~/.bashrc` **最顶部**（必须在 `case $- in *i*) ;; *) return` **之前**） | `ssh host 'cmd'` 非交互非登录 shell |
| `/etc/profile.d/xray-proxy.sh` | 登录 shell、桌面会话、`su -` |

- 两处都写 `export HTTPS_PROXY/HTTP_PROXY/https_proxy/http_proxy`（大小写都给，工具习惯不一）
- `NO_PROXY` 写**整段私网空间** `10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`，
  🔴 **禁止逐段枚举——枚举必然漏**（2026-08-25 实证：枚举写法漏掉公司侧
  `10.10.61.0/24`/`192.168.61.0/24`，curl 打公司 mesh 地址被 xray 吃掉回 503，
  地址本身直连 0.07s 通；ssh 不读 http_proxy 所以洞潜伏到 curl 才炸）。
  curl ≥7.86 才认 CIDR，老 curl 只认字面匹配
- ⚠️ **第二写入方会还原修复**：home-studio `~/.xray-proxy.sh` 的 `proxy_on()` 曾硬赋值
  一份**更窄**的 no_proxy（无 `${VAR:-}` 兜底），手敲一次洞就回来——
  **已删（2026-08-25 川哥批准**，备份 `~/.xray-proxy.sh.bak-20260825`，`proxy_off` 保留）。
  ⚠️ linux-lan 的同名文件**不是同病不要动**：那台没有全局注入，`proxy_on` 是它唯一的
  代理开关，且实现是从 `$NO_PROXY` 派生而非硬赋值。同类残留见开发机
  `~/.claude/plans/home-studio-*-tranquil-snail.md` 自查报告 §1.3–1.8
  （theory-radar/github-radar/codex_run/omp-xai-relogin/multica-update-check 等仓内脚本同病，未修）
- 两处都用 `${VAR:-默认}` ⇒ **先设的那份赢**，改一处必须同步另一处（否则旧值挡住新值）
- ⚠️ **systemd 服务不读这两处**，需要出网的 unit 要单独写 `Environment=`
- ⚠️ **环境变量在进程启动时固化**：改完配置，已在跑的进程不会追溯生效。
  判据是 **`/proc/<pid>/environ` 与配置文件 `mtime` 对撞**——进程启动早于配置落地就必须重启。
- ❌ **不建议 TUN/透明代理**：那才是字面全局，但远程操作时配错会接管网络导致失联，
  且**无法远程回退**。收益不值这个风险。


⚠️ 装机时若以 root 跑过 `xray -test`，它会把 `access.log` 建成 **root:root**，
之后 `User=xray` 的服务启动就 `permission denied`——unit 里的 `ExecStartPre=chown` 只管目录、
管不到目录内已存在的文件，须用 `chown -R`。

### Mini Wi-Fi 热点给手机/电脑访问 Grok（2026-08-11 实测）

**目标**：连接 Mini 热点的 iPhone/Mac/电脑，通过 Mini Xray 访问 Grok 网页和 Grok App。

**当前配置**：
- 热点 SSID：`kidshub-ai`
- 热点网关：`192.168.2.1`
- 代理入口：`192.168.2.1:10808`，认证关闭
- Xray 源网段规则：`192.168.2.0/24 -> H-xAI-DMIT`
- Mini 本机代理：`127.0.0.1:10808` 保持原有路由，不被热点规则影响

**设备侧必须手动填代理**：这不是透明 VPN。iPhone 进入 Wi-Fi 详情 → `配置代理` → `手动`，服务器 `192.168.2.1`、端口 `10808`、认证关闭；Mac/电脑同理填写 HTTP/HTTPS/SOCKS 代理。

**Mini 安全边界**：Mini 主出网必须保持有线 `en0 -> 192.168.61.254`；不要为了热点改默认路由、不要改有线静态 IP。`cc.brain.tunnel` 已按用户确认归档，后续需要时再恢复，不能擅自重启。

**验收命令**：
```bash
~/xray/xray run -test -c ~/xray/config.json
launchctl kickstart -k gui/$(id -u)/com.xray.proxy

curl --interface 192.168.2.1 -x http://192.168.2.1:10808 \
  -sS -L -o /dev/null --max-time 25 \
  -w "hotspot grok.com %{http_code} %{time_total}\n" https://grok.com

tail -50 ~/xray/access.log | grep -E '192\.168\.2\.|grok\.com|openai\.com'
```

验收标准：`grok.com` 返回 `200`，热点来源日志显示 `[socks -> H-xAI-DMIT]`；同时本机 `127.0.0.1:10808` 访问 Grok/OpenAI 仍显示原有节点标签，证明只影响热点设备。

### Google Cloud Code Assist 路由（antigravity / gemini-cli，2026-06-19 实测加固）

team 的 gemini lane（omp `google-antigravity/*`）和 antigravity 调用走 **`cloudcode-pa.googleapis.com`** 系列（不是 `generativelanguage`）。这条通道对出口 IP 风控极严：

- **症状**：`Cloud Code Assist API error (400): User location is not supported`。普通美宅/机房节点会被判 400（≠ 限流，≠ token 问题）。
- **根因坑**：`domain:googleapis.com` 这类**宽匹配规则会先截走**所有 `*.googleapis.com` 子域，把 cloudcode-pa 导到通用美宅节点 → 400。
- **修复**：在 `~/xray/config.json` 的 `routing.rules` **最前面**（抢在 `domain:googleapis.com` 之前）加精确规则，3 个域名 → `Gemini专用-US2-VLESS-Reality-IP`：
  ```
  domain:cloudcode-pa.googleapis.com
  domain:daily-cloudcode-pa.googleapis.com
  domain:daily-cloudcode-pa.sandbox.googleapis.com
  ```
- **改后**：`~/xray/xray run -test -c config.json` 验 `Configuration OK` → `launchctl kickstart -k gui/$(id -u)/com.xray.proxy`（原子重启）。
- **验证走对节点**：`grep cloudcode ~/xray/access.log | tail` 看 `[socks -> Gemini专用-US2-...]`（不是美宅）。
- 详见 memory `project_antigravity_team_b3`。

### GitHub / HuggingFace / 包管理器下载节点优化（2026-06-24）

#### GitHub 强制出口（2026-08-05，川哥确认）

- **所有 GitHub clone/fetch/pull/push/ls-remote 必须显式走本机 xray**：`socks5h://127.0.0.1:10808`。
- **fail-closed**：xray 不可用或代理请求失败时立即停止，禁止去掉代理参数改成直连重试。
- Git 命令统一加：`-c http.proxy=socks5h://127.0.0.1:10808 -c http.version=HTTP/1.1`。
- push 使用本机凭据时，可额外加：`-c credential.helper='!gh auth git-credential'`，但 token 不得出现在命令行或日志。
- 验收不能只看 Git 返回成功，还必须检查 `~/xray/access.log` 新增的 `github.com:443 [socks -> <节点>]`；**2026-09-01 起 github 系走 balancer `github-us2`**（正常应见 `Gemini专用-US2-*`，DMIT-Gemini 为自动降级），旧记载「固定 JP-Linode-V1」已过时（JP 降为手动预案）。
- ⚠️ balancer 依赖 `burstObservatory` 探测（2026-09-01 重建，probeURL=cp.cloudflare.com，10m 间隔）；若 access.log 里 github 长期只走 fallback 的 DMIT-Gemini，先查探测是否全挂（历史坑：探测 URL 不可达→全 fallback）。
- **Studio 已有本机 xray**（2026-09-01 实测纠正：fu-121 用户 `~/xray/`，launchd `com.xray.proxy`，2026-08-13 部署，mixed 10808，github 同走 `github-us2` balancer）。旧记载「Studio 无本机 xray、走 Git bundle 同步」作废；GitHub 凭据是否在 Studio 配置仍需按当时实况验证。

标准探测：

```bash
git -c http.proxy=socks5h://127.0.0.1:10808 \
  -c http.version=HTTP/1.1 \
  ls-remote https://github.com/<org>/<repo>.git refs/heads/main
rg 'github\.com' ~/xray/access.log | tail -3
```

rule[5] 是「开发者下载」大组（github + githubusercontent + codeload + PyPI + crates + conda + **huggingface.co + cdn-lfs**）。原走 `美宅-Claud-GPT专用US` 单住宅节点 → **git clone/push、HF 大文件下载反复 `SSL_ERROR_SYSCALL` / curl `exit 35` / `000`**（住宅节点带宽小 + 无冗余，还挤占 Claude 命脉节点）。

**连锁病根（最关键）**：observatory + burstObservatory 探测 URL 是 `google.com/generate_204`（**被墙**）→ 所有节点探测超时被判 dead → **所有 leastPing/leastLoad balancer 失效、全 fallback 美宅**。balancer 形同虚设（这也是 media/asia-fast balancer 一直只走美宅的原因）。

**修复**：
1. 探测 URL `google.com` → `http://cp.cloudflare.com/generate_204`（节点真能到，恢复活性判断）。改 `observatory.probeURL` + `burstObservatory.pingConfig.destination`。
2. rule[5] outboundTag 美宅 → **JP-Linode-V1**（rule[17] 默认出站 = 日常验证可用机房；**不赌脆弱的 balancer 探测，直接钉死可用节点**）。
3. `~/xray/xray run -test -c config.json` → `launchctl kickstart -k gui/$(id -u)/com.xray.proxy`。
4. 验证三件套：`git ls-remote https://github.com/<x> HEAD`（之前 SSL EOF→现返回 hash）+ `grep github ~/xray/access.log`（→ JP-Linode-V1）+ HF resolve `307→200`。

**坑**：① balancer 探测 URL 必须选节点真能到的（cloudflare 非 google），否则全 fallback。② **节点别假设可用**：US-V1 实测死（cloudflare 探测也超时），用默认节点最稳。③ 单次 curl `exit 35` 可能瞬时抖动，多测几次。④ 改 config 先 `cp` 备份（本次 `config.json.bak-github-opt-20260624`），`xray -test` 过了再 kickstart；排查完 loglevel 记得改回 `warning`。

## 排查清单

当"网络不通"时按顺序检查：

1. **xray 进程在跑吗？** → `ps aux | grep xray`
2. **系统代理开了吗？** → 三个都要检查（SOCKS/HTTP/HTTPS）
3. **端口对吗？** → 必须是 10808
4. **Chrome 有代理扩展吗？** → 用 Safari 对比验证
5. **v2rayN 残留进程？** → 多个 xray 抢端口会异常
6. **终端环境变量？** → `echo $ALL_PROXY` 应为 `socks5://127.0.0.1:10808`

### 节点连得上但整体慢 → 先问「流量配额限速」再谈线路劣化（2026-09-01）

同节点全站慢（TLS 1s+/吞吐被压/入口 RTT 高抖）时，**配额限速与线路劣化症状完全同形**，链路层测不出区别；真值在服务商面板的流量余额，cc 够不到 → **直接问川哥该节点流量是否用完**，别急着给「切节点/等自愈」建议（限速不会自愈，等的是账期重置或补流量）。实例：DMIT 流量用尽限速，github 组 total 3.3s/吞吐 1.6MB/s，全套观测像极了「早高峰拥塞」。

### 合并/删除路由规则前，先做完整域名差集比对（2026-09-03）

把「域名 A 拆两条规则」收口成一条时，别凭肉眼扫一眼「看着差不多」就删旧留新——两个真实事故都在证明这一步必须用代码做精确差集：
- **遗漏**：旧规则里的域名不一定是新规则的子集。实例：`ws.chatgpt.com` 只在旧的 DMIT 规则里，新美宅那条 79 域列表里没有；肉眼扫一遍 20 个相似域名很容易漏看这一个。
- **混入**：历史编辑可能往规则里塞过完全不相关的域名。实例：`domain:yecaoyun.com`（野草云，EasyTier mesh 用的域名）混进了标注为 ChatGPT 专用的规则里，字面意思对不上，删规则前不细看会被一起错误迁移。
- **做法**：`python3` 里对两个 `domain` 列表取差集（`[d for d in old if d not in new]`），非空就先分类每一项「该并入」还是「该保留独立」，绝不整条规则不做检查地删/并。

### 用第三方域名测「当前页面走哪个出口」，探针域名必须和被测域名命中同一条路由规则（2026-09-03）

排查 chatgpt.com/openai.com 时，为确认 Browser pane 真实走的出口 IP，先后两次用 `fetch('https://ifconfig.me/ip')` 探测：一次测出 `38.49.38.237`（跟当时被测页面 chatgpt.com 命中同一条规则，可信），另一次在 openai.com 页面里测也是 `38.49.38.237`，但 access.log 一查，openai.com 主文档实际走的是「新美宅-Claude-GPT」（应落地 154.44.3.170）——**`ifconfig.me` 这个域名本身不在任何自定义规则里，会单独命中兜底规则**，测出来的是探针自己的路由，不是被测页面的路由。跟 [[channel_exclusive_anchor_and_single_variable]]「验多通道系统的单通道，锚必须该通道独占」同族：这里的「通道」是路由规则而非系统层，用探针域名测某站点出口前，先确认探针域名和被测域名会命中同一条 rule（不同域名即使同时打开也可能各走各的），权威判据永远是 `access.log` 里**该域名自己**的 `[socks -> tag]`，不是找个通用探针站替它作证。

### 节点连得上但目标站 403/连不上 → 查出口IP信誉（非配置问题）

现象：某节点能连（reality 握手成功），但 ChatGPT/Claude 等站 **403 或 000**，google 却 200。
- **403 ≠ 000**：reality 握手成功时目标站返 403（流量出去被目标拦）；握手失败才 000/exit35。有 403 说明节点本身通，问题在**出口IP信誉**。
- **查真实出口IP**：`curl -x http://127.0.0.1:10808 https://ifconfig.me` → 再 `curl https://ipinfo.io/<IP>/json` 看归属。**ColoCrossing 等机房IP 会被 OpenAI/Cloudflare 403**（google 不严所以 200）。
- **同一中转入口不同端口落到不同出口机**：住宅IP中转常在一个入口IP开多端口，每端口NAT到不同落地。「v2rayN 正常、xray 不通」且其他参数全同时，**重点核对端口**。让用户导出 v2rayN 的 `vless://` 链接逐字段比对，差异常藏在端口。改 reality 节点要**按分享链接完整重建 outbound**，别在旧配置改单字段（残留临时字段会干扰）。
- 详见 memory `feedback_xray_port_routes_different_landing`。
- ⚠️ **403 不总是 Cloudflare 挑战**——2026-09-11 `dmit.io` 客户后台 curl 测 403，实为 WHMCS **应用层鉴权拒绝**（该页面本来就要登录，返回 "This page is restricted"），跟节点/出口 IP 毫无关系，跟直连还是代理也无关。看返回内容判断具体是哪种 403：`cf-mitigated`/`__cf_chl` 头是 Cloudflare 挑战（走浏览器验证）；登录页/"restricted" 字样是业务鉴权（本来就该这样，别去查出口IP）。

## 重要注意事项

- **Claude 必须走美宅系节点**，不要尝试其他节点。注意有**两个**名字相近的：
  `新美宅-Claude-GPT`（`64.186.235.107:7443`，DMIT 中转→lisa）**← 实测 `api.anthropic.com` 走的是这个**；
  `美宅-Claude-GPT_mychenchuan`（`154.44.3.170:8444`，直连 lisa）。两者终点同为 lisa 住宅落地，别搞混
- **curl 测 claude.ai 返回 403 是正常的**（Cloudflare challenge），用浏览器验证
- **balancer 必须用 burstObservatory**，不能用 observatory（会导致规则被跳过）
- **代理重启会中断所有 API 调用** 1-2 秒，修改前检查有无执行中的任务

## 相关文件

| 文件 | 说明 |
|------|------|
| `~/xray/config.json` | 路由规则配置 |
| `~/xray/xray-manager.py` | Web UI + API |
| `~/xray/switch-to-xray.sh` | 一键切换脚本 |
| `~/xray/xray.log` | 运行日志 |
| `~/Library/LaunchAgents/com.xray.proxy.plist` | launchd 服务 |
| `~/.zshrc` | 终端代理环境变量 |

## 多机部署（2026-05-27 加）

**当前 xray 已在两台 Mac 部署**：

| 机器 | binary | config 来源 | 用途 |
|------|--------|------------|------|
| Air M5 | v25.10.15 darwin/amd64 (Rosetta) | 主配 (V1.6) | 川哥日常 AI CLI 走代理 |
| Mini M4 | **v26.3.23 darwin/arm64 (原生)** | rsync from Air | multica daemon + AI CLI runtime 走代理 |

**Mini 部署经验**：
- 推 config + scripts + geo dat（不推 binary, Mini 原生 arm64 v26.x 更新更原生）
- 推 3 launchd plist (proxy/manager/rule-updater), 不推 proxy-setup (Mini 无需 macOS 系统代理设置)
- 路由规则一致: GPT/Claude → **美宅-Claude-GPT_mychenchuan** (154.44.3.170:8444 直连, 2026-06-25 从旧节点 美宅-Claud-GPT专用US 迁移), Gemini → Gemini 专用-US2-VLESS-Reality-IP
- Web UI: http://10.9.1.54:8888 (Mini) 同 http://127.0.0.1:8888 (Air)

**多机扩展 rsync 命令模板**:
```bash
rsync -avz --delete \
    --exclude='xray' --exclude='xray-*.bak' \
    --exclude='*.log*' --exclude='config.json.bak*' \
    --exclude='backups/' \
    ~/xray/ TARGET:~/xray/

# scp 3 plists (不含 proxy-setup, 服务器机器无需)
for p in com.xray.proxy com.xray.manager com.xray.rule-updater; do
    scp ~/Library/LaunchAgents/$p.plist TARGET:~/Library/LaunchAgents/$p.plist
done

# 远程 bootstrap
ssh TARGET 'for p in com.xray.proxy com.xray.manager com.xray.rule-updater; do
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$p.plist
done'
```

**关联**: [project_multica_team_deploy.md](memory/project_multica_team_deploy.md) 14:30-14:40 段落

---

## REALITY 服务端运维（换伪装域名 / 加节点）—— VPS 侧，2026-06-25

> ⚠️ 上面全是**客户端**（本机走代理）。这一节是**服务端**：在 VPS 上管 Xray REALITY inbound。配置通常 `/usr/local/etc/xray/config.json`，systemd 服务 `xray.service`（**服务端用 `systemctl restart xray`，不是 launchd**）。

### DMIT 裸 TCP 中转落地节点（直连路径不可用，2026-08-04 实战）

适用：客户端直连落地公网端口超时，但中转机到落地端口正常。目标是**不改落地现有 Reality inbound**，只在中转机增加独立 TCP 透传端口。

1. **先分段取证**：客户端→中转、中转→落地分别测 RTT 和 TCP 端口；不能用「ping 通」替代端口验证。
2. **中转增量上线**：选未占用端口，新建独立 gost unit，旧链路一律不动：

```ini
[Unit]
Description=gost relay to Reality landing
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/gost -L tcp://:<中转监听端口>/<落地IP>:<Reality端口>
Restart=always
RestartSec=5
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

3. **客户端链接只替换入口**：`address/port` 改为中转机，其余 UUID、flow、SNI、publicKey、shortId、fingerprint 必须继续取 secret 文件原值。链接存 Documents/Keychain/secret env，不进 git、skill 或 memory。
4. **不要擅自写入本机主配置**：用户要的是导入链接时，不新增 `~/xray/config.json` 的永久 inbound/outbound。验收用临时 Xray SOCKS 入口，测完立即退出；必须同时证明出口 IP 和目标站状态码。
5. **队列真值看网卡，不看 sysctl 声明**：`net.core.default_qdisc=fq` 不代表已运行网卡就是 fq，必须执行 `tc qdisc show dev <iface>`。若仍为 `pfifo_fast`，用 oneshot systemd unit 在 `network-online.target` 后执行 `tc qdisc replace dev <iface> root fq` 并复验。
6. **健康检查分层**：配置无效时保留当前工作进程、禁止盲重启；端口缺失才重启；dest TLS 不通只告警；dest 正常但本地 Reality TLS 闭环失败时才重启 Xray。

验收门：gost/Xray `NRestarts=0`、临时客户端出口 IP=落地公网、关键目标返回预期状态码、连续请求无失败、服务端无新增 Reality 握手错误。只测 TCP OPEN 或回落证书仍是假绿。

### 换伪装域名（dest / serverNames）零风险 SOP

REALITY 的 `serverNames`/`dest` **不是「随便填的伪装名」**：它去「借」一个真实站的 TLS 握手，非法探测来访时把流量回落转发到 `dest`。填错=代理握手失败用不了；**绝不直接改生产口断现网**。

**① dest 选站三硬条件**（填前 openssl 实测，别猜）：
```bash
D=<候选域名>
echo | openssl s_client -connect $D:443 -servername $D -tls1_3 2>/dev/null | grep "Verify return code"  # 要 0 (ok)
echo | openssl s_client -connect $D:443 -servername $D -alpn h2  2>/dev/null | grep -i ALPN              # 要 h2
# 且 dest 不能解析到 VPS 自己（防回环）。自己的 CF 后端站默认达标（CF 给 TLS1.3+H2+X25519）。
```

**② 加测试端口验证（不碰生产口）**：
```bash
CFG=/usr/local/etc/xray/config.json
cp "$CFG" "$CFG.bak.$(date +%s)"
# python3 deepcopy 生产 inbound → 只改 port + realitySettings.dest + serverNames，复用同 keypair/UUID/shortId
xray -test -config "$CFG" | grep "Configuration OK" && systemctl restart xray
ss -tlnp | grep -E ":<生产口>|:<测试口>"   # 新老端口都要在听
```

**③ 伪装层验证**（合法探测会回落到 dest）：
```bash
echo | openssl s_client -connect 127.0.0.1:<测试口> -servername <新域名> 2>/dev/null | openssl x509 -noout -subject
# subject == <新域名> 的证书 = 伪装生效；对比老口 -servername <老域名> 看老证书
```

**④ 出网闭环（终极）**：VPS 本地起临时客户端（socks → REALITY 测试口，SNI=新域名）：
```bash
# 推 publicKey： xray x25519 -i <privateKey>   ← 26.x 输出里标 "Password:" 那行就是 publicKey！
# /tmp/xc.json: socks inbound(10808) + vless outbound(127.0.0.1:<测试口>, reality serverName=<新域名>, 复用 UUID/pbk/sid/flow)
nohup xray run -c /tmp/xc.json >/tmp/xc.log 2>&1 & CPID=$!; sleep 3
curl -s --max-time 15 --socks5-hostname 127.0.0.1:10808 https://ifconfig.me; echo " exit=$?"
grep tunneling /tmp/xc.log     # exit 0 + 日志 "tunneling request ... via 127.0.0.1:<测试口>" = 全链路通
kill $CPID; rm -f /tmp/xc.json /tmp/xc.log
```

### 坑（实测）
- **`xray x25519 -i <priv>` 在 26.x 把 publicKey 标成 `Password:`**（不是 `Public key`），另有 `Hash32`（客户端不用）。别认错字段。
- **keypair 与 dest/serverName 正交**：换伪装域名**不用换密钥**，客户端只改 SNI(serverName)，publicKey/UUID/shortId/端口都不变。
- **同机客户端+服务端测试，socks 出口 IP == 直连 IP**（都是 VPS 自己）→ 判断走没走代理靠 `socks exit 0 + 客户端日志 tunneling`，不靠 IP。
- **测试口公网可达性看云安全组**（机器内 `ufw`/`iptables` 看不到云控制台规则）；本地闭环不受影响、最可靠。便宜 VPS 常默认全放行。
- **凭证（IP/UUID/pbk/sid/privateKey/密码）是 secret**，只对话交付，**绝不写进本 skill / 记忆 / git**。
- 详见 memory `feedback_xray_reality_serverName_swap`。

### 变体 A：x-ui / 3x-ui 面板管理的节点（2026-06-25 实战）

识别：xray 进程 args 是相对路径 `bin/xray-linux-amd64 -c bin/config.json`、cwd `/usr/local/x-ui`、systemd unit 叫 **`x-ui`**（非 `xray`）。

- **真源是 `/etc/x-ui/x-ui.db`（SQLite），不是 `bin/config.json`**（后者面板按 db 生成，直接改会被 `x-ui restart` 覆盖）。
- 换域名：备份 db → sqlite3 改 `inbounds.stream_settings` 的 `realitySettings.dest`+`serverNames` → **`x-ui restart`**（重启面板+重生成 config+拉起 xray；别用 `systemctl restart xray`）。

```bash
DB=/etc/x-ui/x-ui.db; cp "$DB" "$DB.bak.$(date +%s)"
python3 - <<'PY'
import sqlite3,json
con=sqlite3.connect("/etc/x-ui/x-ui.db")
ss=json.loads(con.execute("SELECT stream_settings FROM inbounds WHERE id=<N>").fetchone()[0])
rs=ss["realitySettings"]; rs["dest"]="<新域名>:443"; rs["serverNames"]=["<新域名>"]
con.execute("UPDATE inbounds SET stream_settings=? WHERE id=<N>",(json.dumps(ss),)); con.commit()
PY
x-ui restart
echo | openssl s_client -connect 127.0.0.1:443 -servername <新域名> 2>/dev/null | openssl x509 -noout -subject  # 验回落证书
```

### 变体 B：服务端节点是 cc 工作出口（如 Gemini 专用）→ 双侧多机联动

换了**服务端**伪装域名，**所有客户端**对应 outbound 的 `serverName` 必须同步改，否则该引擎链路立断（客户端 SNI ∉ 服务端 serverNames → 握手失败）。本案要改 **Air + Mini 两台** `~/xray/config.json` 的 `Gemini专用-US2-VLESS-Reality-IP`：

```bash
# 每台客户端（ssh mini 远程同样）：python3 匹配 address+reality 改 serverName（不靠 tag 名）→ 原子重启 → E2E
~/xray/xray -test -config ~/xray/config.json                     # Configuration OK（WS/VMess deprecated 警告无关）
launchctl kickstart -k gui/$(id -u)/com.xray.proxy
curl -s -o /dev/null -w "%{http_code}" --socks5-hostname 127.0.0.1:10808 https://generativelanguage.googleapis.com/v1beta/models  # 非000(403正常)=通
grep generativelanguage ~/xray/access.log | tail -1             # 见 [socks -> 节点tag] = 走对节点
```
客户端 serverName 必须 ∈ 服务端 serverNames 且与 dest 证书域名一致 → 同口换 serverNames 时 dest 单一=证书单一，**无法零中断**，切换有几秒窗口（cc 自用节点可接受）。

### 切换策略（决定客户端链接命运）

换域名后客户端分享链接**只改 `sni` 一个字段**（UUID/pbk/sid/端口/flow 全不变，因 keypair 与 serverName 正交）。两种切法对旧链接影响完全不同：

- **单口直切**（改原端口 serverNames 只留新域名，如 x-ui 改 db）→ **旧 SNI 链接立即失效**，所有客户端必须同步更新 sni，否则握手失败。适合 cc 自用节点（Air/Mini 能一起改）。
- **双口并存**（旧端口不动 + 新域名挂新端口）→ 旧链接照用、新链接是增量，**平滑迁移零中断**。这才是零中断的正解（≠ 同口多挂 serverNames，那个 dest/证书单一做不到）。适合客户端分散 / 不能同时改 / 要过渡期。

详见 memory `feedback_xray_reality_serverName_swap`。

### 从零搭一台 Linux 服务端节点（REALITY 直连 + 加固 + 保活，2026-11-19 实测）

> 场景：拿到一台干净 Linux VPS，要交付「直连」节点（不中转），要求稳定 + 性能 + 安全。
> 本例：Ubuntu 24.04 / 1C1G / 法兰克福 / 家宽入向硬限 46Mbps。全程只用 Ubuntu 自带工具 + Xray 官方脚本。

**1）先摸环境，别急着装**

```bash
ss -tlnp | awk 'NR>1{print $4}' | sort -u      # 443/80 有没有被占
ip -6 addr show; ip -6 route show default      # 有没有 IPv6（没有就务必走 UseIPv4，见第 4 步）
sysctl -n net.ipv4.tcp_congestion_control      # 是否已是 bbr
curl -s -o /dev/null -w '%{http_code}' https://github.com   # 出网可用性
```

**2）装 Xray（官方脚本，自带 systemd unit，用户 `xray`）**

```bash
bash -c "$(curl -sL https://github.com/XTLS/Xray-install/raw/main/install-release.sh)" @ install
```

**3）生成密钥与配置（VLESS + REALITY + Vision）**

```bash
UUID=$(xray uuid); KEYOUT=$(xray x25519)
PRIV=$(echo "$KEYOUT" | awk -F': *' '/[Pp]rivate/{print $2}')
PUB=$(echo "$KEYOUT"  | awk -F': *' '/[Pp]ublic|[Pp]assword/{print $2}')
SID=$(openssl rand -hex 8)
# 参数存服务器本地：/root/xray-de/params.json（600），**永不入 git / 不入记忆**
```

inbound 关键字段：`"listen":"0.0.0.0"`（Xray 26 实测会绑成 `[::]`，天然双栈）、`"port":443`、
`"flow":"xtls-rprx-vision"`、`realitySettings.dest/serverNames` 用**永活静态域**（本例 `r.chenchuan.cc`）、
`sockopt:{tcpFastOpen:true,tcpCongestion:"bbr"}`；outbound `freedom` 用 `sockopt.domainStrategy:"UseIPv4"`
（机器无 IPv6 时必须，且能固定落地 IP）；`log.access:"none"` 省盘。

**4）内核调优（/etc/sysctl.d/99-xray-tune.conf 要点）**

```ini
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.core.rmem_max = 16777216          # BDP: 1Gbps × 121ms ≈ 15MB
net.ipv4.tcp_rmem = 4096 87380 16777216
net.ipv4.tcp_wmem = 4096 65536 16777216
net.ipv4.tcp_fastopen = 3
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_tw_reuse = 1
```

**5）加固 + 保活**

```bash
# systemd drop-in：/etc/systemd/system/xray.service.d/90-hardening.conf
[Unit] StartLimitIntervalSec=0
[Service] Restart=always / RestartSec=3 / OOMScoreAdjust=-500
          ProtectSystem=full / ProtectHome=true / PrivateTmp=true / PrivateDevices=true
          RestrictSUIDSGID=true / MemoryMax=800M
```

- `ufw default deny incoming` + 只放行 443 与 SSH（SSH 用 `limit` 而非 `allow`）；先 `ufw show added` 确认规则再 `--force enable`，避免锁死。
- `fail2ban`（sshd，5 次/10min 封 1h）+ `unattended-upgrades` 自动安全更新。
- 看门狗 timer（60s）：**进程/端口/出口连通性三查，出口连续 3 次失败才重启**（单次抖动不动服务）。

**6）验收三件套（缺一不算过）**

```bash
echo | openssl s_client -connect <IP>:443 -servername <dest域名> 2>/dev/null | openssl x509 -noout -subject  # 必须回 dest 的真证书
curl -s -o /dev/null -w '%{http_code}\n' --socks5-hostname 127.0.0.1:10809 https://api.anthropic.com/v1/models  # 401 = 通（不是 000）
tail -c 20000 /var/log/xray/access.log | grep <域名>   # 期望 [socks -> <outbound tag>]，证明走的是你以为的那条
kill -9 $(systemctl show -p MainPID --value xray); sleep 5; systemctl is-active xray   # 自愈
```

**6.5）🔴 身份类域名的出口要「固定」，不要做自动 fallback**
Claude / Anthropic / 支付 / KYC 这类域名，出口 IP 就是账号身份的一部分：德国节点挂了宁可**连不上**，
也不要让它自动切到另一个落地（换 IP 会显著提高风控/封号风险）。反之 GitHub / npm / GCS / 字体 / CDN
这些与身份无关的依赖，应该放回带宽更大、更稳的通道，不要占身份链路的出口。

**7）两个必踩的坑**

- 🔴 **服务商"加 IPv6 / 重置密码"会重启机器，cloud-init 会用 datasource 的空 key 列表把
  `/root/.ssh/authorized_keys` 覆写成 0 字节，同时重新生成 SSH 主机密钥**（2026-11-19 实测：
  客户端报 `REMOTE HOST IDENTIFICATION HAS CHANGED` + 公钥登录失效）。处置顺序：
  ① 先用密码登录；② 核身份（我们自己写进机器的东西还在不在：节点参数文件里的公钥、服务状态、主机名）；
  ③ 确认是同一台后再 `ssh-keygen -R` 更新 known_hosts、重装公钥；④ 装自愈：
  `/etc/ssh/root-authorized-keys` + oneshot service（`After=cloud-init.target`）+ 每小时 timer，
  被清自动补回（实测清空后能恢复）。
- 🔴 **"带宽上不去"先怀疑上游限速，但不是一次测量就能定论**：本例上午单流 5.6MB/s、4 并发总和仍 5.8MB/s、
  换 OVH/Hetzner 同为 5.6–5.7MB/s，看着像 46Mbps 硬限；**4 小时后同一台机复测 78MB/s（Cloudflare/OVH）**，
  说明那是临时限速或链路拥塞。判据要四步：单流 → 多并发看总和 → 换 2–3 个源站 → **隔 ≥2 小时再测一次**，
  四步都齐才敢写「硬限」。另注意方向不对称（同机回传中国当时 118Mbps），别把一个方向套到另一个。
