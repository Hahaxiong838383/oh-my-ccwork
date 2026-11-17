# Rack HY2 旧带宽上限修正（2026-11-09）

状态：已热更，并通过新HY2上的315.87秒连续4K后台实播验证。电视物理画面/声音与最终配置的新冷启动尚未确认。

## 原因与范围

SmartTube 32.71在本次开机后没有重现昨晚24次ATTESTATION_PENDING/60001ms卡点，但高码率4K AV1出现约37～63秒自动reload。日志不是手动导航的充分证据，单独追加了只读遥控事件观察；该窗口没有EV_KEY事件。首段结束/跳片的原因仍未完全归因，不把所有重建合并算一个故障。

Rack worker继承2026-10-18的`down_mbps=18/up_mbps=40`，真实媒体下载约20.8～22.1MB/10s，贴近18Mbps上限。切同一Rack VPS的Reality后，10秒窗口约28～53Mbps、约3分钟持续增帧，无新的自动reload；保持4K，未降低画质。协议对照同时改变了TCP/UDP，故不能由此独自证明全部卡顿都由限速导致。

隔离删除带宽参数的HY2首次20MB请求SOCKS失败，第二次完整成功34.96Mbps。正式新worker旧Java HttpsURLConnection探针一次TLS connection closed；新探针沿用守护实际remote-SOCKS-DNS/TLS实现，完整20,000,000B成功，4628ms/34.57Mbps。首次失败保留，不删掉后只报成功；尚未独立证明旧探针失败的根因。

本次只删**Rack worker**的两项显式带宽，保留认证/TLS、入站、DNS、mark、网卡、主配置和ZGO。没有修改服务端，未核服务端拥塞配置，不把删字段写成服务端BBR已确认。主配置其他未经过worker的旧HY2条目不在本次范围。

## 部署与保护

- 新入口 `stage_rack_bandwidth.py` 从live生成新的16文件`rack-dualstack-v2`事务；只接受已知18/40基线。原配置与回滚留设备root-only目录，凭据不入仓。
- `dns-upgrade-apply.sh --apply-rack-worker-live/--rollback-rack-worker-live`允许Rack配置/hash及release/boot接线变化；主配置/service/workerctl/DEX/guard JSON必须逐字节保持。Rack或guardian仍在跑时拒绝，主代理/ZGO可保持运行。
- 先切已验证的Reality，精确收尾原Rack HY2的YouTube连接；停止guardian防回迁，`workerctl stop rack`仍自行查选择器/存量流/授权/PID/startticks/exe；备用健康由此前实播和独立探测验证，worker-safe本身不测健康。保持授权直到停worker；然后撤gate、应用事务、更新hook/assets、恢复授权、启动Rack与guardian。
- 第一stage `rack-bandwidth-20261109`因6条YouTube控制/后台连接仍引用旧HY2，worker安全门拒绝。没有绕过门，guardian恢复；原worker/主代理未停。核UID10076为官方YouTube后，迁移这6条既有YouTube连接再重试。
- 最终stage `/data/adb/video-proxy/rack-bandwidth-20261109-v2`已激活。主PID3738/startticks2893、ZGO4773/3408、boot不变；Rack4333→24783/133640，guardian3935→（首拒后20021）→24876/133732。没有重启盒子。
- workerctl status=running/authorized=true，显式up/down字段不存在。新引擎与仓库源码按helper SHA替换后逐字节一致。开机事务已接线，**最终版本尚未重新开机/断电验收**。

## 验证

- 主机事务40项测试通过：旧模式不回归；worker-live允许main存活，拒绝活Rack/guardian、未授权、合法主配置三件套改写、service/workerctl/guard改写；失败rename实际恢复全部旧字节。
- Android BusyBox隔离root/proc真机：新动作实际apply/rollback逐文件一致，活Rack/guardian负锚拒绝，生产进程不变。
- Grok经Codeg只读复核（task87620309/session362），结论与上述事务边界一致；其工具自述完成时间未用作现场时间。
- `CapacityProbe.java`请求固定20MB，不保存正文，校验200/精确字节/identity编码，remote SOCKS DNS与HTTPS主机名验证、60秒总超时。用`build-capacity.sh`构建，产物不入Git：
  `CLASSPATH=<capacity.dex> app_process /system/bin CapacityProbe <guard-config.json> 19201`。

最终新HY2实播保留当前片、同一SmartTube PID7282，按连接链/UID、逐10秒媒体字节、解码帧、前台与生命周期日志验收。媒体会话position/updated可能长期不刷新，不用静态buffered position推算当前缓存。

AV1 vdec驱动回报宽高0；实际`/sys/class/video/frame_width/frame_height`及媒体metrics独立报告3840×2160。截图接口全黑、窗口没有SECURE标志；不把截图当真实电视黑屏，也不把后台计数当物理画面/声音确认，已向用户询问，待答复。

私密证据：`/data/home-studio/artifacts/vps-proxy/smarttube-test-20261109/`。原视频ID未能从昨晚剩余日志恢复，首片使用公开测试片；不宣称同一原失败影片复测通过。

## 最终生产实播验收

北京时间09:43:50～09:49:05，315.87秒、31次采样，始终选`yt-rack-hy2`，同一SmartTube播放器/PID7282。帧10660→20236，30个相邻采样区间全部正增长；drop/软硬解码错误均0；独立VideoLoaderController日志窗口自动reload=0。没有主动降画质，video输出/媒体metrics为3840×2160 AV1。该窗口媒体session位置不更新，不以它冒充实测进度。

既有媒体连接累计761,504,337B，约19.29Mbps平均，10秒窗口中位19.76Mbps、最大34.66Mbps；最低0对应缓存供片节奏，解码帧仍增长，不判断网。平均需求超过旧18Mbps配置/约17Mbps有效传输，支持旧限速为本轮高码率持续缓冲的原因。不是峰值带宽承诺，也不代表任何网络波动已被消除。

最终release `371d016710e1aac2f48175a9ff136d67a0cdcce0dbe5d3c9c589de9c8173eafd`。独立回读24项manifest与3项boot-assets无漂移，16文件事务verify成功；guardian `authorized=true/dry_run=false/tiered`、5视频/3DNS候选保持。主代理/ZGO/boot不变，新Rack/guardian身份与部署回读一致。保留新HY2为首选，Reality与ZGO兜底仍在。

有界本机采集已停止，临时无上限worker及测试DEX已清理；设备原有PlaybackObserver继续运行。本轮不重启盒子、不改系统WebView、不清登录。昨晚校验等待在本轮未复现，不能由此单独断言其所有触发条件已彻底消除。
