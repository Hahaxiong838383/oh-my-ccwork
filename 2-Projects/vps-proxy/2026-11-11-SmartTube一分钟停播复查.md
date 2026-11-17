# SmartTube 约一分钟停播复查（2026-11-11）

结论：未根治。11-08 已证明的 SABR/PoToken 校验卡点，在当前 32.71 源码仍存在持续重试而不及时恢复的路径；11-11 的停帧和微小周期流量与之相符，但当时应用详细日志已覆盖，本次归因仍是较强假设。不能把现阶段播放正常、测速或节点切换当作修复验收。

## 现场及时间线

- 用户回忆发生在 19:20 前后。设备/主机时钟本轮一致；保留观测最近的 SmartTube 停帧实际位于 19:00–19:13。19:14–19:25 观测标记 SmartTube 不在前台，不能用那段其他解码器增长证明 SmartTube 正常。用户提供的是约略时间，不据此否定其现象。
- 19:03:24–19:04:24 帧数 289→3711，随后停止；19:11:24–19:12:24 帧数 142→1864，随后停止。期间既有 googlevideo 连接每 10 秒常只收 3736/4670 B；19:06:24–19:10:44 帧数保持105。
- 3736=4×934、4670=5×934，仅说明计数规律；不能直接推出 SABR 状态、每次响应大小、10秒 backoff 或响应内容。旧 observer 未计新建/关闭连接的完整流量，UID 归属字段也未识别 `app_process32 (10082)`，因此不把它当完整吞吐或播放进度。
- 19:45:05/19 连续 YouTube **网页正文**探测超时，19:45:26 自动切 Rack Reality，清理9条旧连接。不是影片分片探测，不能据此断言特定视频/PoToken失败。
- 20:07:23 自动恢复 Rack HY2，清理2条旧连接；这不是本轮手动切线。
- 19:45:44–20:23:34 共228个观测样本，SmartTube前台样本没有 `decoder_frame_delta=0`；含用户自然切片/解码器重建，不能称为同一视频连续38分钟验收。两条线路都有持续出帧样本。当前drop/解码错误0，未做物理声画确认。
- 32.71 beta/code2461、UID10082；boot `83508ba9-4f4e-41e0-8ba4-c3ceda7a99d4`。主3934/2951、guard4088/3057、Rack4442/3226、ZGO4931/3454身份保持。未改代理、重启设备、升级应用或操控前台。
- 11-09 **我们主动移除**的 Rack HY2 up40/down18Mbps 配置仍然保持，manifest核对通过；不是本轮新增发现的限速，也没有恢复。已修带宽瓶颈不等于修复校验卡点。

## 应用源码证据

固定 SmartTube `1d4d9b27a6fd24c2cdb3f03fb6dd2278961111f3`，MediaServiceCore `4010903f075bbef0721bf6789b0d7707e9155726`。本轮新增下载六份源码均按 Git blob SHA 与原固定 tree 核对一致。

1. `SabrProcessor.processStreamProtectionStatus` 将 `ATTESTATION_PENDING` 记录为 PENDING/PENDING_MISSING，故意不抛 PoTokenError，注释说明暂时失败可能恢复。因此不能把首次 pending 直接定义为永久失败。
2. `SabrExtractorInput.fetchData` 读完响应后，backoff≤15000ms则sleep，之后继续后续请求；该分支不负责刷新token或切客户端。32.71修掉了旧版短backoff忙循环，未为持续无媒体且pending的情况建立有界恢复。
3. `ErrorFixerController.onLongBuffering` 对曾可播放的普通视频主要reloadVideo；尚未成功播放时才有直接切client分支。大backoff触发的SABR错误另有最多3次重载；不能混同两条分支。
4. `VideoInfoService.getClient` 优先内存mNextClient，缺省CLIENT_LIST[0]=TV；成功客户端类型虽写入MediaServiceData用于记录，该入口不以它恢复mNextClient。重启应用会重新从TV开始尝试，不能继承一次成功fallback的长期稳定结论。
5. 20:16及20:23读取的最近保存client ordinal=5，对应固定`AppClient.TV_DOWNGRADED`；`isTvPotRequired`仅对TV成立。当前实际连接中UID10082的www.youtube.com与googlevideo同走youtube-video→Rack HY2，没观察到控制/影片跨节点。保存client是近况证据，不冒充直接读取Java内存。它也提供了“当前正常是因为换client”的解释，不能只归功于某次token铸造成功。
6. WebView为83.0.4103.120，但本轮没有当时SyntaxError/Uncaught或铸造失败日志，不能将旧WebView定为根因并盲目升级。

## Grok 复核及上游状态

用户指定 Grok4.7/high。Codeg委派任务`fc4be530-4ee0-423f-b794-f89cae603091`、子会话380完成；本机模型默认effort=high，子任务报告4.7/high。旧379任务被父会话中断，Codeg曾仍返回running，但本地事件已turn_ended，未把它当持续工作。

- [官方release](https://github.com/yuliskov/SmartTube/releases/tag/32.71)仍为32.71；master的`a945135eee6387cd6549b87604ad673944c06b5d`只bump32.72，无32.72正式包。
- [`aa862d40c8f21bfa6a7d4e63ef4a7768ff24b78b`](https://github.com/yuliskov/SmartTube/commit/aa862d40c8f21bfa6a7d4e63ef4a7768ff24b78b)将SABR错误重载上限3→1，不覆盖短backoff不抛错路径。
- [issue6370](https://github.com/yuliskov/SmartTube/issues/6370)为0:59停播相同症状，评论指向fork补丁，不是官方已发布修复。
- [issue6402](https://github.com/yuliskov/SmartTube/issues/6402)主要涉及冷启动token初始化/interpreter下载超时，与已播一分钟后停需分开。
- 主审修正Grok建议：不能从每10秒观测小包推定backoff=10秒；不能把任意一次PENDING+backoff立即升级为错误；当前TV_DOWNGRADED提供不依赖TV token的正常路径，不能唯一归因“token已成功”。

## 安全部署与后续验证

已新增**本机只读诊断**：`smarttube-capture-20261111.service`，按设备logcat的UID10082过滤所有tag，跟随应用进程变化，最多24小时、4×8MiB循环原始日志；权限目录700/日志600。已用真实UID日志正锚、其他UID负锚和PID变化样本验证过滤，现场回读确有新增日志。原始日志可能有签名URL，严禁入Git/记忆或外派。只读ADB和本机写文件，不改电视前台/配置。服务有时限，home-studio/ADB链路中断期间不是无缺口保证；不能称为永久故障录像。

原20分钟白名单采集已正常结束，只有快照没有SABR事件；当前没有走对应路径的证据时，事件零不证明校验正常。新的全tag UID采集解决“tag漏采”和PID改变漏采，保留覆盖范围限制。

根治候选应在应用层建立**连续pending且无媒体进展**的有界判据：保留服务端短退避与暂态恢复机会；达到条件后只作一次有证据的token失效/重铸，再失败则切备用client，有限重试并输出不含凭据的原因日志。不能靠反复切代理、无限reload或单纯加大缓存；也不宜立即安装未经验证的fork。

验收需要受控回放同一视频，覆盖50–70秒、继续多分钟、切视频及应用冷启动。必须同时看保护状态/重试/客户端、实际媒体分片进度或替代客户端真实持续帧、生产连接归属。切到非SABR客户端后没有`startTimeMs`日志并不自动判失败；反过来只有日志越过60001而没有实际帧也不够。

下一次复现先保存原始UID环形日志与observer/guard同窗数据；暂不重启播放器清掉token状态。若要主动重启应用复现，会打断当前节目，须安排用户允许的前台测试窗口。没有新的正式包可直接原签名覆盖；自建修补包还需独立签名/包名、登录迁移和回滚设计，不能对原包直接重签覆盖。

证据：`/data/home-studio/artifacts/vps-proxy/smarttube-recurrence-20261111/`；含源码、上游JSON、Grok原文、私密历史日志及有界采集器。raw日志不入Git。本轮未commit/push，未把其他任务修改纳入。

署名：codex（OpenAI）| 2026-11-11


## 21:47 维护窗口实施补充

已部署32.71本地签名最小补丁，新进程默认TV_DOWNGRADED，兜底保留。账号偏好53个持久文件恢复核对通过；首次安装因UID10082→10084触发旧脚本回滚，原版复装10085后又被同UID断言阻断，已先恢复数据再修正流程，最终候选UID10086。代理16文件事务smarttube-uid-20261111同步TUN/路由UID、manifest/release/启动接线，维护发生在桌面无解码器时，未重启盒子。旧10082日志采集停止，新10086只读采集24h，原PlaybackObserver旧UID归属统计不作为验收。

冷启动多次证实默认普通DASH/TV_DOWNGRADED；但HDR4K测试与Rack两协议仍有起播缓冲，自动换TV后抓到ATTESTATION_PENDING，不能称全部根治。最终ZGO HY2、进程22516，aqz-KE-bpKQ选3840×2160/60 AV1，起初一次重载，随后播放进度到338.640秒、state3/speed1，20140帧/drop和解码错误0；该进程PENDING与SABR加载均0，默认记录5保持。最高画质未降低；没有证明零缓冲或永久稳定，也没复验整盒/断电重启。存储app-op恢复曾正常杀死一轮测试进程，已与应用故障区分。

当前保持播放，youtube-video选中ZGO HY2；既有自动恢复仍运行，节点不是永久锁定。本地签名包后续不能原签名直接覆盖，更新需同中央签名构建或受控回官方；禁止关闭系统验签。完整实现、安装与回滚边界见home-lan独立工作树4-Assets/Code/smarttube-client-default/README.md；设备恢复用recovery-v2.sh，回滚后必须核实际UID并补分流，不能用旧固定10082恢复脚本。私密证据data/artifacts/vps-proxy/smarttube-client-default-20261111/。

## 2026-11-11 22:12 CST 重启后验收通过

实际软件重启，新boot 25249ec3-38ea-47bb-a7f1-826108b68c14，46.02秒完整ready。补丁SHA、UID10086、账号文件、启动事务保持；自动恢复ZGO HY2视频/Rack Reality DNS。原测试片4K60 AV1/TV_DOWNGRADED，257秒25次采样帧91→16209全递增、state3，drop/解码错误0；目标进程无PENDING/SABR加载/reload，无需手动切线或重开播放器。仅本次软件重启和采样范围内通过，不承诺永不卡，未物理拔电。证据reboot-before/after/acceptance.json及playback-after-reboot.jsonl。
