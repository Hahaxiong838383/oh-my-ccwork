# SmartTube 卡顿优化方案（2026-11-08）

结论：先补可回放的观测、降低守护探测开销，再做点播缓冲对照与单线路故障切换优化。不同出口的评估取决于下次同步测量结果。本轮仅研究与读取有效profile的缓冲字段，没有部署、改设置、切节点或重启。

## 已核实的事实

1. [本次故障报告](2026-11-08-SmartTube卡顿日志排查.md)记录两轮五视频/三DNS候选失败，主代理还记录对两台VPS数字IP的TCP connect超时。30秒/44秒是失败日志窗口长度，不是已证实的连续零流量或逐次播放卡顿时长。HY2外层是UDP，不能把五条线路全部称为TCP故障。
2. 电视有效profile保存的`video_player_data`第12项为0，即Medium；来自`files/app_prefs`真源，未改任何字段。保存值不等于独立读出了当前播放器内存设置或实时已缓存秒数。
3. 固定SmartTube 32.68提交`ffa16426ea3c7c82077e0f00228818b85f373588`，前向加载目标Low=5秒、Medium=30秒、High=50秒、Highest=50～100秒。Highest另受内存/18字节目标约束。High/Highest的50秒back buffer是已播放内容，不可算作抵抗未来断流的储备。
4. SABR也受播放器LoadControl约束，同时存在服务器供片与backoff限制。因此上限调高不等于一定填满；持续平均下载速度低于码率时，任何有限缓存都不能无限维持播放。不能将这次1080p60样本单凭分辨率认定为点播而非直播。
5. 本地守护源码为30秒周期，当前线路Cloudflare 256KiB与YouTube完整首页并行；失败等待2秒后五候选并行，连接/读超时默认6秒，整探针12秒。视频和DNS步骤串行。健康时还有备用HY2维护；全候选失败保留当前连接、禁止重启。切换确认后清理旧连接是让播放器重建请求，不是无缝迁移TCP。
6. 20:05～20:25实际日志中，视频探测正文共59,120,070字节（56.38MiB，平均约0.394Mbps），不含协议头与重传。该量可以优化，但远不足以单独证明它造成此次卡顿；故障时并发探测可能加剧拥塞，仍是待验证假设。

## 推荐实施顺序

| 优先级 | 具体工作 | 验收与边界 |
|---|---|---|
| 1 | 有界保留SmartTube状态、真实媒体流增量与守护事件；异常时同步测电视到网关、国内公网、Rack/ZGO路径 | 秒级统一时间、记录采样失败；不保存账号、签名URL、token；媒体会话可能陈旧，不能用旧bufferedPosition冒充实时水位。直播/点播明确区分 |
| 2 | 两级探测：低成本响应检查＋低频完整正文验证；DNS与视频分开调度，变更操作仍串行；全坏时退避、轮换候选、限制并发 | 同样持续播放20分钟，探测正文目标≤15MiB（相对本次约降73%，待验）；轻探针不能单独宣布视频链路健康；备用维护不得永久跳过，否则恢复备用会被饿死 |
| 3 | 在空闲窗口针对同片同画质，对照Medium30秒、High50秒，再视实测尝试Highest50～100秒 | 不降低用户清晰度；记录真实前向缓冲、起播时间、重缓冲次数/总时长及内存。改偏好需下一次重建播放器才确认生效，不在运行中外写偏好；直播另测 |
| 4 | 单路故障且存在新鲜完整验证通过的备用时，提前处理合格结果，避免总等最慢候选 | 隔离故障注入目标：从注入到新请求经备用成功P95≤15秒，目标未验；保留双次失败、授权/身份/回滚门。几秒零流量可能是缓存已满，不足以触发DELETE；不得只因网页探针失败打断仍在前进的视频 |
| 5 | 根据同时测量的故障范围评估真正不同路径 | 国内通、两个海外方向失败时可试不同运营商/路由的入口；若家宽共同出口故障，更可靠的是第二宽带/蜂窝WAN。同WAN第三VPS可能有不同跨境路由，不能说一定有效，也不能断言一定无效；购置与切换不在本轮执行范围 |

保留现有“全坏不乱切、不重启”行为和防抖。轻探针短超时与完整验证超时分开，不能把所有探针统一压到5秒：本次ZGO恢复后的完整探测仍有5～11秒样本。

有限缓存只在故障前已经预取到更多内容时提供缓冲；起播/刚跳转未填满、直播贴近直播点、或持续低吞吐时收益受限。DNS缓存缓存的是地址，不是视频；普通HTTPS代理不能凭空为SABR预取未请求的加密媒体。

先离线实现测试再部署。守护改动按现场stage/profile/16文件事务及实际运行版本核对，不能直接改release使现有守护失去授权。播放器设置与主动故障注入安排到允许中断的窗口；不预设必须整盒重启。

## Grok独立复核及采用范围

Codeg Grok task `2f1ffb54-0212-4b40-8a91-0a7837805bb7`，会话358，约11分钟只读调研。确认32.68缓冲档位、SABR消费路径、全坏保护、切换会关闭旧连接，以及长缓冲自动reload分支。主agent另核13个固定提交Java文件的Git blob摘要，并读取本机有效profile补足其“当前档位未知”的边界。

采用其减负、单路故障加快切换与共同故障同步测量建议；以下推断收紧后才进入本方案：

- 两VPS多路失败不足以证明必须增加物理WAN；共同故障具体位置仍未知。
- 失败日志跨度不能等同连续零入流；仅恢复后drop/error0不能证明故障时无解码问题。
- 零字节不能单独触发清连接；不能长期完全跳过备用维护，也不能全坏后永远只探当前路。
- 缓冲试验仍有价值，前提是实际供片能填出更长前向储备；不承诺覆盖今晚整个故障窗口。

额外源码发现：32.68在60秒窗口累计缓冲达到20秒时存在长缓冲处理；已开始播放分支会reloadVideo，且该分支不受“禁用自动网络错误修复”总括保护。这次没有捕获触发证据，不因此修改播放器。内存不足处理也可能降低缓冲档并重建引擎，最高档须测内存。

## 固定版本来源

- [缓冲构建与目标](https://github.com/yuliskov/SmartTube/blob/ffa16426ea3c7c82077e0f00228818b85f373588/common/src/main/java/com/liskovsoft/smartyoutubetv2/common/exoplayer/other/ExoPlayerInitializer.java)
- [保存字段与默认值](https://github.com/yuliskov/SmartTube/blob/ffa16426ea3c7c82077e0f00228818b85f373588/common/src/main/java/com/liskovsoft/smartyoutubetv2/common/prefs/PlayerData.java)
- [SABR片段加载](https://github.com/yuliskov/SmartTube/blob/ffa16426ea3c7c82077e0f00228818b85f373588/exoplayer-amzn-2.10.6/library/sabr/src/main/java/com/google/android/exoplayer2/source/sabr/DefaultSabrChunkSource.java)
- [长缓冲计时](https://github.com/yuliskov/SmartTube/blob/ffa16426ea3c7c82077e0f00228818b85f373588/common/src/main/java/com/liskovsoft/smartyoutubetv2/common/misc/BufferingDetector.java)与[错误恢复分支](https://github.com/yuliskov/SmartTube/blob/ffa16426ea3c7c82077e0f00228818b85f373588/common/src/main/java/com/liskovsoft/smartyoutubetv2/common/app/models/playback/controllers/ErrorFixerController.java)

源码证据与保存字段摘要：`/data/home-studio/artifacts/vps-proxy/smarttube-optimization-20261108/`。源实现`~/home-lan/4-Assets/Code/youtube-failover/YoutubeFailover.java`本轮只读。研究已落盘，未实施/commit/push。

署名：codex（OpenAI）| 2026-11-08 20:52 CST
