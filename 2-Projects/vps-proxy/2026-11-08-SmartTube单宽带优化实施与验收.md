# SmartTube 单宽带优化实施与验收

2026-11-08：优化已上线，无需重启电视盒；本轮没有重启主代理或两条HY2，没有强停或启动前台应用。

- 两级探测、视频/DNS独立调度、先采用已完成完整验证的备用、全坏退避及轮转恢复检查已启用。
- 日常完整探测间隔300秒，20分钟常规正文预算15MiB（预算，不是实测流量）；事故确认/恢复不受此预算限制。当前轻探测10秒，故障完整扫描30→60→120秒退避，期间仍轻探测恢复。
- High缓冲已趁SmartTube自然退出保存，从30秒目标提高到50秒目标，下一次创建播放器生效；保留画质及其余字段，不保证始终实有50秒内容。
- 有界后台观测已运行，记录媒体流增量、解码帧、网口及异常分段探测；没有可信缓冲水位时记unknown，不以0流量判坏。API缺少UID时不伪装成SmartTube已归属。

实现真源与完整回滚说明：[home-lan维护记录](/home/hahaxiong83/home-lan/4-Assets/Code/youtube-failover/STABILITY-20261108.md)。本地commit `9172dd4`，已合入home-lan main；本轮未push。

运行stage `/data/adb/video-proxy/guard-live-20261108`，release `303724427eaa44d16f4fe5751edb3f1f0a8b8a0180ea40f41ba9dcdcaf762475`，16文件事务及外部启动资产一致。guardian4349→25725，main4261、Rack4741、ZGO5280与startticks保持，boot未改变。新模式实际state=tiered/gate=true，连续10次上线后DoT有效响应；观测sample_error为0。设备DEX与最终构建逐字节一致。

验证完成：Java传输15/原守护74/新策略26项断言，34项事务测试；实际Android隔离更新/回滚/误操作拒绝；5条视频完整正文、3条DoT、5条轻探测、最终代码真实两级流程dry-run。ZGO HY2一次完整正文11.559秒，保留12秒完整超时。初次实际验收非零但旧包装器未保留明细；带退出码复测通过，不能据此保证长期无间歇性。

最后电视处于当贝桌面，未验证持续实际影片、真实50秒缓冲储备、故障切换P95≤15秒或该版物理断电启动。单宽带共同故障仍可能同时影响多个出口，未宣称卡顿根因已消除。

证据（私密、不入Git）：`/data/home-studio/artifacts/vps-proxy/smarttube-stability-20261108/`，含部署、最终状态/DEX SHA、真实探针、Android隔离事务和源码测试日志。
