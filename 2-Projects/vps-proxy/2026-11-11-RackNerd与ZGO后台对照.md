# RackNerd / ZGO 后台对照（2026-11-11）

结论：不能判定RackNerd不可用。固定1MiB载荷实测中Rack HY2全部成功且总耗时较短；它与YouTube真实影片的持续稳定性不是同一个判据。

从home-studio经ADB转发进入电视现有独立SOCKS探针19101/19102/19104，逐条发请求；通过生产API实证对应route，未改当前youtube-video选择器或重启任何代理/播放器。固定源为speed.cloudflare.com/__down?bytes=1048576，返回200、精确1048576B、7次SHA完全相同。

| 路线 | 完整请求 | 1MiB总耗时范围 | 前两轮中位耗时 |
|---|---|---|---|
| Rack HY2 | 2/2 | 1.45～1.91秒 | 1.68秒 |
| Rack Reality | 3/3 | 4.44～5.83秒 | 4.58秒 |
| ZGO HY2 | 2/2 | 2.96～3.60秒 | 3.28秒 |

前两轮共6次期间前台state3且帧增长。第三轮完成Rack Reality时前台state6、解码器无活动，测试按保护门立即停止；未捕获原因，不声称由测速导致或无影响。未继续凑齐样本、未切线。所有临时ADB转发均清理，生产PID/boot/视频选路保持。

边界：小载荷包含建连/握手延迟，不能当最大带宽；源不是YouTube CDN；ZGO同时承担当前前台播放，因此非空载公平竞赛。之前同片实际播放测试的起播位置/时长不统一，不能因ZGO单次成功推断节点永久优劣。11-09有Rack HY2真实4K315.87秒、31样本持续增长的历史证据，但不是今天稳定性承诺。

失败证据：先尝试旧Google公开视频地址，5次403、另一次ZGO TLS失败；改用旧Blender MP4地址首次404，均按无效载荷拒作测速，未把HTTP错误页面当视频吞吐。后来使用此前验证过的固定载荷完成上述对照。原始results.json/blender-results.json保留，不隐藏失败。

私密证据：/data/home-studio/artifacts/vps-proxy/node-comparison-20261111/，payload-results.json、summary.json及前后快照；无账号或签名视频URL外发。后台测试仍不足以替代空闲窗口的同片、同画质、同起点、同观察时长实播A/B。

## 2026-11-11 22:34 CST 用户授权切回Rack实播

用户已手动打开SmartTube，按要求只把youtube-video选择器ZGO HY2→Rack HY2。由于interrupt_exist_connections=false，仅关闭UID10086且仍属旧ZGO/youtube-video的15条连接促使重新取流；没有重启播放器、改画质、改DNS或重启代理。实际影片非零分片连接逐样本证实走Rack HY2。

31次采样跨度319秒，PID3692/UID10086、客户端5=TV_DOWNGRADED保持；当前片实际Format为2560×1440/30 AV1。帧4654→14677全部递增，均state3，drop/软硬解码错误0；切线后保留日志无PENDING/reload/播放器错误/SABR加载/格式切换。实际采样捕获不同影片连接计数下限82793765B，不当完整吞吐。当前留在Rack HY2，自动兜底保持。

切线前130秒旧observer有一处decoder reset（发生在选择器修改之前）；因此不能把整段ZGO窗口当同起点的严格A/B。结论为Rack当前1440p30真实长播通过，不等于本次已验Rack4K、永久稳定或优于ZGO。新证据data/artifacts/vps-proxy/rack-live-comparison-20261111/acceptance.json、playback-rack.jsonl与switch-result.json。


## 2026-11-11 22:47 CST 当前播放器Rack HY2 4K60实播未通过

按用户要求在当前SmartTube打开Big Buck Bunny（aqz-KE-bpKQ），保持Rack HY2。renderer实际Format401为3840×2160/60fps AV1，电视输出2160p60hz；不是以输出分辨率替代片源画质。31样本覆盖321秒，前172秒持续state3出帧，183秒开始观察到缓冲；共10个state6样本，后段缓冲位置贴近播放位置，4次自动reload并重建解码器，末样本仍state6。因此本轮持续流畅验收失败，不能用最后暂时恢复或此前1440p30成功替代。

PID3692/UID10086/client5=TV_DOWNGRADED保持，实际googlevideo连接均走yt-rack-hy2→youtube-video。该PID时间窗1796行去重日志中PENDING/SABR加载/播放器异常为0，drop/软硬解码错误最大均0。本次与旧TV客户端PoToken等待的证据不同，表现为媒体供片不足、缓存耗尽；尚未隔离YouTube CDN响应与代理链路瓶颈，不能确诊Rack服务器唯一根因，也不能把连接增量下限当链路最大吞吐。未切其他线路或重启应用/代理，当前仍Rack HY2。

证据：/data/home-studio/artifacts/vps-proxy/rack-4k60-test-20261111/acceptance.json（passed=false）、playback.jsonl、display-mode.txt、tracking-safe.json。后续如继续定位，应同片同画质同观察窗口对照其他线路；本轮未做新A/B。
