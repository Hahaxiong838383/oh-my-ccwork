# SmartTube 约 60 秒卡住：取证与后台更新

2026-11-08 23:17 CST，codex（OpenAI）。状态：**故障链路已定位，官方应用已更新；实际播放恢复尚未验收，不宣称彻底解决。**

## 本次与较早故障的区别

20:26～20:29 的事件有多条代理/DNS路线同时超时。22:55～23:02 的新事件具有不同证据：

- 22:55:36～22:56:26，10 秒窗口既有媒体流下载约 17～20 MiB，解码帧持续增长。
- 之后出现持续停帧，同时流量降至几十 KB/10 秒；探针与网络小请求仍可达，不能仅据此保证吞吐，但需结合下项判断。
- 23:02:30.915～23:02:38.830，SmartTube 日志出现 24 次 `ATTESTATION_PENDING`，25 次视频 chunk 请求始终停在 `startTimeMs=60001`，服务端要求 `backoffTimeMs=2000`。媒体供片没有前进。未知 UMP part 并不单独构成根因证据。
- 同期 guardian 持续有成功轻探测/真实 DNS 响应，无主代理、worker 重启或选路切换证据。日志窗口没有 SocketTimeout、403、OOM、解码初始化错误；阴性结论仅限保留窗口。

结论：这次直接卡点是播放器/服务端播放校验等待，旧客户端重复请求空转。**尚未确定为何校验一直未完成**，不能将它直接断言为账号问题、出口封禁或 WebView 故障。增加 High 缓冲不能突破服务端停止供片；此前代理优化也不能代替应用协议兼容修复。

## 官方源码核对

- 已装版本原为 32.68/code2458/armeabi-v7a。
- 官方 32.71：<https://github.com/yuliskov/SmartTube/releases/tag/32.71>，固定 commit `1d4d9b27a6fd24c2cdb3f03fb6dd2278961111f3`。
- 32.68→32.71 的 `SabrExtractorInput.fetchData()` 增加对较短 `backoffMs` 的实际 `Thread.sleep(backoffMs)`，旧版本没有这段等待；与现场 2 秒退避却快速重复请求相符。
- `ErrorFixerController` 注释明确提及 60 秒 PoToken attestation 窗口；新版收窄自动改 DNS 条件。仍保留“禁自动网络错误修复”，避免覆盖既有 DNS 策略。
- 中途曾添加 PoToken error 传播，后续又撤回不可靠部分，不能把中间提交当现版行为。
- 官方 issue [6404](https://github.com/yuliskov/SmartTube/issues/6404)、[6411](https://github.com/yuliskov/SmartTube/issues/6411)、[6425](https://github.com/yuliskov/SmartTube/issues/6425) 有相近缓冲反馈，32.71仍有报告；不以升级成功替代实播通过。
- 当前系统 WebView 为 `com.android.webview 83.0.4103.120`。源码 TV/Web PoToken provider 依赖 WebView，故为待验证兼容性因素；尚未抓到本次生成失败或 JS 错误，不擅自更新系统 WebView。SmartTube 支持检测只检查 CookieManager 与少量设备特例，不能由“支持检测通过”推导现代 JS 校验必成功。

## 已实施及独立验收

1. 官方下载 32.71 32位 APK，SHA256 `e49d3d1e0e063ea9a6d86e468c79b7d3cb09c9801b9071958a4d4ee0957a4705` 与 GitHub release digest 一致。
2. 新旧 APK 均通过 apksigner 校验，签名证书 SHA256 同为 `109735aa24fe85e2e1623ebb3b1ecc4bf4263f4c6374e4411d646bfa2eda482a`，包名/ABI一致。旧 APK 已保留。
3. 再核前台是极空间播放，仅停止后台 SmartTube。设备 root-only 备份 `files/shared_prefs/databases` 为 tar，归档可列出，SHA256 `35325bbb09d8d53e244b6fbf84d0aa039c72bc6944a4320887779d6b90ffb3a8`。这不是已演练的数据恢复。
4. `adb install -r` 成功；独立 `dumpsys package` 回读32.71/code2461。安装前后上述全部数据文件 SHA 清单完全一致，未卸载、清账号或清应用数据。
5. 主代理4261/Rack4741/ZGO5280/guardian25725及各自startticks、boot保持。安装瞬间前台Activity不变，极空间1080p仍增帧，drop/软硬解码错误均0。后续用户前台仍极空间。
6. 再读有效 profile：High缓冲index12=1，禁自动网络修复index51=true；DNS=1（系统解析且IPv4优先）保持。这里是保存状态，SmartTube升级后尚未重新创建播放器验证运行时效果。
7. 已启动本机20分钟/16MiB上限的只读脱敏采集（约23:15:58至23:35:58），记录SABR状态、chunk时间、退避数值和设备帧状态，不记录播放URL、PoToken、账号或标题。用本次真实故障日志回放，检出24 pending/25chunk，敏感测试串不外泄。最终unit与连续快照已实际回读。首次因systemd PATH缺adb、第二次因设备logcat不支持`--uid`失败，均已修正为绝对adb路径与固定播放器tag；旧失败记录保留。旧SDK/发行版标签不能保证命令参数支持。

未重启盒子或代理。更新的是SmartTube应用本身，下次打开即使用新版本。

## 待实播闭环

为保留正在进行的极空间播放，尚未切前台。已询问可用测试窗口，未收到答复不自动抢前台。

验收必须在32.71打开后：原失败影片连续播放至少5分钟跨过60秒，chunk时间继续增长；同一SmartTube实际媒体流和解码帧持续增长；检查是否再次pending、WebView/PoToken生成错误或客户端切换。再做第二段影片和中途续播。不能用极空间帧增长、首页可打开或HTTP 200替代。

若仍复现，按新采集证据判断PoToken/WebView执行、客户端选择和对应请求出口；不要把系统WebView太旧直接当已证根因，也不要凭播放器卡顿重启健康代理。需要应用/系统组件进一步变更时先做备份和影响面核对。

## 私密证据与回滚入口

本机：`/data/home-studio/artifacts/vps-proxy/smarttube-stall-20261108-2303/`（700，原始日志与备份文件600，不入Git）。旧APK `SmartTube_beta_32.68_original.apk` SHA256 `a5cd4348126d53d7adf29517fc49ce17601f5cd6d7c05e9881c8b660c79d7e47`。

设备应用数据备份：`/data/adb/video-proxy/smarttube-backup-20261108-2330/app-data.tar`，目录名2330只是标识，真实执行约23:11，不作时间证据。应用回退需要先确认无SmartTube播放并保存新版新增数据；普通APK降级可能被系统禁止，尚未实测，不承诺一键降级。不得为回退直接卸载丢账号。

本轮未改代理源码/发布事务，未commit/push其他工作区改动。原守护实现仍为home-lan本地9172dd4。
