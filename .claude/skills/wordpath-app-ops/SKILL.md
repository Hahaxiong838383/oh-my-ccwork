---
name: wordpath-app-ops
description: 家庭英语学习 App「词途」(com.hahaxiong.wordpath) 的构建、发布、装机验收与常见坑。覆盖 Gradle 构建、版本号与三通道更新发布、模拟器快速验收、安装权限自动续装、返回手势与 edge-to-edge、多邻国设计 token、练字字体子集、中文 OCR、英语听写判分、笔迹标注与训练复验。触发词："英语听写"、"笔迹标注"、"字母训练"、"词途"、"wordpath"、"背单词 app"、"发布 APK"、"练字模块"。
layer: 项目层
authorization: A区（构建/发布/装机验证自由；改签名、清备份、动生产更新通道先说明）
output_levels: L1
---

# 词途 App 运维（P02-英语学习App）

## 真值

| 项 | 值 |
|---|---|
| 仓库 | `~/MyAgent/2-Projects/P02-英语学习App`（remote `Hahaxiong838383/MyAgent`） |
| 包名 | `com.hahaxiong.wordpath`；debug 签名，家庭侧载 |
| 构建 | `JAVA_HOME=~/local/jdk/current`、`ANDROID_HOME=~/Android/Sdk`，Gradle wrapper 自带 |
| 更新通道 | 内网 `http://192.168.1.133:8899` → Lucky `https://wordpath.hahaxiong.cc:8666` → VPS `https://142.11.225.39.sslip.io/wordpath` |
| APK 归档 | `/data/home-studio/artifacts/english-app/WordPath-<ver>.apk`，飞牛2 `/vol1/1000/文件临时缓存/` |
| 模拟器 | `emulator-5554`（AOSP API30，无 KVM/GMS，冷启动 20–30s） |
| 当前版本 | 0.9.2（versionCode 22），156.2MB，APK 内置 Piper joe-medium-int8 |

## 构建 / 发布（照做不出错）

```bash
cd ~/MyAgent/2-Projects/P02-英语学习App
export JAVA_HOME=$HOME/local/jdk/current ANDROID_HOME=$HOME/Android/Sdk
export PATH=$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH

# 1) 改版本（app/build.gradle.kts 的 versionCode/versionName）
./gradlew testDebugUnitTest assembleDebug

# 2) 发三通道（内网目录 + VPS，Lucky 反代指回内网）
python3 content/publish_update.py --apk app/build/outputs/apk/debug/app-debug.apk \
  --version-code N --version-name X.Y.Z --notes "..." --sync-public

# 3) 归档 + 传飞牛2
cp app/build/outputs/apk/debug/app-debug.apk /data/home-studio/artifacts/english-app/WordPath-<ver>-debug.apk
trim-cli --profile fnos2 file upload /vol1/1000/文件临时缓存 <apk> --overwrite rename --yes

# 4) 回读三处清单，确认 versionCode 一致
curl -s http://127.0.0.1:8899/update.json | head -3
curl -s --noproxy '*' https://142.11.225.39.sslip.io/wordpath/update.json | head -3
```

## 装机验收（模拟器）

```bash
adb -s emulator-5554 install -r app/build/outputs/apk/debug/app-debug.apk
adb -s emulator-5554 shell am force-stop com.hahaxiong.wordpath
adb -s emulator-5554 shell am start -n com.hahaxiong.wordpath/.MainActivity
sleep 25   # 冷启动很慢，截图早了是白屏
adb -s emulator-5554 exec-out screencap -p > /tmp/shot.png
adb -s emulator-5554 shell uiautomator dump /sdcard/ui.xml && adb -s emulator-5554 shell cat /sdcard/ui.xml
```

- 安装权限：`adb shell appops set com.hahaxiong.wordpath REQUEST_INSTALL_PACKAGES allow|deny` 可模拟/恢复。
- 导航模式：`cmd overlay enable com.android.internal.systemui.navbar.gestural|threebutton`。

## 已踩过的坑（按重要性）

1. **升级不弹权限**：Android 在 `REQUEST_INSTALL_PACKAGES` 变化时会**杀掉进程**。必须
   ① 无权限时主动跳 `ACTION_MANAGE_UNKNOWN_APP_SOURCES`；
   ② 把待安装 APK 路径持久化（`pending_apk`）；
   ③ 启动/前台/设置三处 `syncPendingInstall()` 自动续装；`LaunchedEffect(Unit)` 补首次组合。
2. **返回直接回桌面**：Compose 单 Activity 必须自己接 `BackHandler`，并在清单开
   `android:enableOnBackInvokedCallback="true"`；还要 `enableEdgeToEdge()` +
   `statusBarsPadding()`/`navigationBarsPadding()`，否则全屏时手势条压住按钮。
3. **字体子集**：霞鹜文楷完整版 cmap 会让 fontTools 报 `AttributeError: cmap`，改用
   `LXGWWenKaiLite-Regular.ttf`；`pyftsubset --text-file=<GB2312 一级 3755 字>` 后楷体 1.7MB、毛笔 3.0MB。
4. **中文 OCR**：ML Kit `text-recognition-chinese` 首次使用要靠 Google Play 服务下载模型，
   模拟器没有 GMS，必须准备兜底 UI（提示 + 人工核对）。
5. **APK 体积**：3 套音色约 33MB + ML Kit + 4.7MB 字体，已 ~94MB；再加资源先算体积。
6. **本机测更新**：`curl` 带 `--noproxy '*'`，否则走本机代理得到假 000/502。

## 设计 token（多邻国逆向所得）

- 主绿 `#58CC02` / 深 `#58A700`；蓝 `#1CB0F6`；红 `#FF4B4B`；黄 `#FFC800`；紫 `#CE82FF`
- 文本 `#4B4B4B` / `#777777`；描边 `#E5E5E5`
- 卡片圆角 16dp；按钮 3D：底部 4dp 深色硬阴影，按下下沉
- 字体 Nunito（OFL）替代商業 DIN Next Rounded

## 微信小程序端（2026-11-17 起）

同一套词库/判分/匹配逻辑已移植到微信小程序（`~/MyAgent/2-Projects/P02-英语学习App/miniprogram/`），
**发音与 OCR 不走微信原生能力，改为家里自建服务**。开发环境、appid 选择、预览码自动化、
真机 urlCheck 限制、Lucky 反代 —— 全部细节见 **`wechat-mp-ops` skill**。

要点速览：
- 可用 appid：`wx55e19a8ad4ffc774`（HUD计算助手，已认证已备案）
- TTS：`https://tts.hahaxiong.cc:8666` → home-studio `:8790`（Piper，5 音色）
- OCR：`https://ocr.hahaxiong.cc:8666` → home-studio `:8791`（RapidOCR）
- 真机必须开「开发调试 → 不校验合法域名」（当前用非标端口 8666）
- 后台配置类操作让川哥自己做（session 碎片化，自动化不可行）

## 微信英语听写、标注与复训

- 入口为 [笔迹标注站](https://strokes.hahaxiong.cc:8666/)。飞牛 2 的 `wordpath-ink-portal.service` 保存快照，home-studio 用户服务 `wordpath-ink-worker.service` 训练候选，`wordpath-family-home-ocr.service` 处理实际听写。先看提交时间和作业状态。区分“标注已保存”“训练已完成”“正式模型已切换”。用户说已点击训练时先查该次任务，避免重复提交。
- 源码见 MyAgent 的 `2-Projects/P02-英语学习App/tools/ocr-bench/README.md`，按 [本轮收口版本](https://github.com/Hahaxiong838383/MyAgent/commit/2a8fb37573667027d642bbbb2f6e0ba8532ce0b6) 定位。先核对工作树、远端分支和运行版本；分词与标注站可独立更新。原图、裁图、逐词标注、候选及详细报告留在 `~/work-private/`，不得写入 Git、共享记忆或外发。
- 作业核验时比对快照、去重后的有效词、实际训练与留出清单。读取私有任务目录中的 `training/metrics.json`，分别核对 `validation.letters`、`validation.errors`、`holdoutRows`、`fit.markedTargets` 和候选文件 SHA256。逐行验证轮流留出整行，另存的候选只用固定训练组。改动落在留出行或定位点仍对齐到原帧时，保存权重可能不变。
- 复标后以同一份最新转写计分。核对裁图摘要和分组，按当时的原标注还原历史中省略的完全正确读数。分开报告字符错误率、整词完全一致数、整页写对且自动通过数、错词误放及待复核。词框数和题数不能互换。整行漏题先看分词、孤立词尾、连写和题号对齐。按纸面实际拼写训练，字母位置优先补疑难处。
- 2026-12-14 已暂停同页复训，保留正式权重。后续有不同日期的新作业时，先冻结原图和家长逐题判定，确保整页与裁图均未参与训练。固定校准参数和判分版本，分别用现用及候选经过 `dictation_ocr.py` 与 `gradePhoto` 回放。只有 `correct && !needsReview` 才算自动通过。先评估再训练，跨页按原图分组，禁止拿同页回放承诺泛化收益。

## 文档索引

`00-项目概览` `02-调研报告` `03-实施方案` `04-核心循环` `05-装机与试用` `06/07-模型评估`
`10-UX多邻国改造` `11-反编译环境-JADX` `12-路径地图与安装权限` `13-返回与全屏兼容` `14-中文练字模块`

## Android 14+ 下载闪退（0.9.1 修）

- 现象：点「下载新版本」立刻闪退，更新永远完不成；服务端 journal 同时刻出现 `ConnectionResetError`。
- 根因：API 34 起前台服务必须声明类型，WorkManager `setForeground()` 未传
  `FOREGROUND_SERVICE_TYPE_DATA_SYNC` → `MissingForegroundServiceTypeException`，进程被杀。
- 修法：`ForegroundInfo(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)`（API 29+）
  + 清单 `<service android:name="androidx.work.impl.foreground.SystemForegroundService"
  android:foregroundServiceType="dataSync" tools:replace="android:foregroundServiceType" />`
  + `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC` 权限。
- 诊断口诀：**客户端闪退 + 服务端 ConnectionResetError 同一秒 = 下载被客户端中断**，先查前台服务/权限，不要先怀疑网络。

## UX 结构（0.9.0 起，方案 A）

- 固定底栏：今天 / 练习 / 错词（角标）/ 我的；任务页（选词、听写、批改、结果、练字批改）隐藏底栏。
- 今天：连胜/积分 → 「继续这一组」CTA → 今日目标 → 学习路径；不再有相机/相册/快捷入口。
- 练习：教材版本 → 年级（七上–九上）→ 拍课本/相册 → 单元列表 → 语文练字入口。
- 我的：语音 / 更新 / 学习 三组；根页无返回箭头。
- 拍摄只在三处：练习（拍课本）、听写完成页（拍作业）、练字页（拍字帖）。
- 设计文档 `17-UX信息架构重构方案.md`、落地记录 `18-UX方案A落地.md`、预览图 `docs/ux-preview/`。

## 更新通道（含 DNS）

| 通道 | 地址 |
|---|---|
| 内网 | `http://192.168.1.133:8899` |
| 公网 | `https://wordpath.hahaxiong.cc:8666`（域名 A → 家宽 IP，AAAA → NAS GUA） |
| 备用 | `https://142.11.225.39.sslip.io/wordpath` |

App 存的是域名不是 IP，换 DNS 指向不用发版；只有换端口/路径才需要改默认地址。
公网 IPv6 由 Lucky DDNS 维护（V6 取址必须是 `netInterface`，细节见 lucky-reverse-proxy 技能）。

## 首页「常驻统计栏」约定（0.9.2）

- 顶部 🔥 连胜 / ⚡ 积分必须常驻：放在 `HomeScreen` 最外层 `Column` 的第一行，**不能**放进
  `verticalScroll` 的内容里。
- 正确结构：

```kotlin
Column(Modifier.fillMaxSize()) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp)) { /* 统计胶囊 */ }
    Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)) { /* 正文 */ }
}
```

- 给用户看的数据（积分、余额、倒计时）默认按常驻处理；页面正文才滚动。改完在模拟器划到底截图确认，
  不要只看首屏。

## 发版检查清单（照序执行）

1. `app/build.gradle.kts` 同时改 `versionCode` 与 `versionName`；
2. `./gradlew testDebugUnitTest assembleDebug`；
3. `python3 content/publish_update.py --apk … --version-code N --version-name X.Y.Z --notes "…" --sync-public`；
4. 归档 `WordPath-<ver>-debug.apk` 到 `/data/home-studio/artifacts/english-app/` + 传飞牛2；
5. 回读三处 `update.json` 的 versionCode 是否一致；
6. 模拟器 `install -r` 启动、截图；必要时走一遍「设置→检查更新→下载→安装」。

## 归档与磁盘（2026-11-18）

- 发版产物归档：`/data/home-studio/artifacts/english-app/`，**只保留最近 3 个 APK**（当前 0.13.1/0.13.0/0.12.3），旧包删。
- 大文件一律走 `/data`（数据集/模型/APK/备份），不要写 `/tmp`；Docker data-root 已在 `/data/docker`。
- 备份脚本：`/data/home-studio/work/backup_to_fnos2.py`（SFTP 到飞牛2，增量、按大小跳过）。

## 内置相机（CameraX）踩坑与验收（0.13.2）

- **必须申请 CAMERA 权限**：换成应用内 CameraX 后不再走系统相机 Intent，没权限时 `bindToLifecycle` 失败、预览纯黑且无报错。
  Manifest 加 `android.permission.CAMERA` + `uses-feature required=false`，进页面先 `RequestPermission`，拒绝要有说明页。
- 取景框不能用 `fillMaxWidth + padding(vertical)`（高度为 0，看不见）：用 `aspectRatio(0.707f)` 给高度。
- 快门要 `navigationBarsPadding()` 并留 ≥40dp；否则会被窗口底边裁掉，只剩几十像素，点不到。
- 相机是任务页：用 `cameraOpen` 状态在 AppRoot 隐藏 BottomTabBar。
- 绑定失败把异常写到预览上方，避免“黑屏无线索”。

## 无 KVM 权限时怎么跑真机级验收（2026-11-18 实测）

主机用户不在 `kvm` 组，但 docker 里是 root，可以：

```bash
docker run -d --name wx-emu --device /dev/kvm -p 5555:5555 --entrypoint sleep   docker.m.daocloud.io/budtmo/docker-android:emulator_11.0 infinity
docker exec --user root wx-emu sh -c 'echo no | /opt/android/cmdline-tools/tools/bin/avdmanager create avd -n wp -k "system-images;android-30;google_apis;x86_64" -d pixel_5 --force'
docker exec -d --user root wx-emu sh -c '/opt/android/emulator/emulator -avd wp -no-window -no-audio -no-gpu   -gpu swiftshader_indirect -camera-back virtualscene -no-snapshot -ports 5554,5555 > /tmp/emu.log 2>&1'
```

- 镜像放 `/data`（docker data-root 已迁），拉取用 `crane pull --format tarball` + `docker load`，别把 tar 写 `/tmp`。
- 容器内 adb 只监听 localhost，主机 `adb connect 127.0.0.1:5555` 会 offline；**所有 adb 命令走 `docker exec ... /opt/android/platform-tools/adb`**。
- 相机验收看两点：`adb shell run-as com.hahaxiong.wordpath ls -l cache` 应出现 `paper-*.jpg`；截图非黑（虚拟场景可见）。
- 权限用例：`pm revoke ... CAMERA` 后重进，应弹系统权限框；拒绝后应看到说明页。

## 练习页信息架构（0.14.0 起）

- 练习 = 科目 Tab（英语/语文，横滑 + 固定「全部」）→ 每科「继续卡 + 模块行」→ 模块设置（统一 StepHeader）→ 会话。
- 英语模块：单元听写 / 拍照识别 / 我的词库；语文模块：练字。
- 任务页（听写、设置、练字、相机）隐藏底部 Tab；`StepHeader` 在 `ui/Common.kt` 复用。
- 已经踩过的坑：底部 CTA 必须 `navigationBarsPadding()`，否则文字被导航栏裁掉；步骤页的 LazyColumn 要留 96dp 底部 padding。

## 返回规范（0.14.1，必须遵守）

- 任务页左上角用 **‹**，回到所属模块：练字→练习、练字批改→练字、听写批改→听写完成、选词→来源页、设置子页→我的。
- 任何子页不得直接 `backHome()`；`handleBack()` 与 `TopBar(onBack)` 必须指向同一逻辑。
- **✕** 只用于「放弃任务」的确认弹窗（听写中）。
- Tab 根页（今天/练习/错词/我的）不显示返回箭头；任务页隐藏底部 Tab。
- 新增页面时同时改两处：`Screen` 的 `when` 分支与顶栏 `onBack`；改完用模拟器逐层按返回验收。

## 游戏化方向（2026-11-18 定稿）

- 基线：4 Tab「今天(挑战) / 练习(任务) / 错词 / 我的」；收益、背包、商店是二级页；队伍归「我的」。
- 借鉴 Habitica：体力/掉血（0=强制休息，不做永久死亡）、四职业/技能/MP（只影响学习收益）、宝石（家庭版=家长奖励券，不接真实内购）、连续天数、单元 Boss、家庭队伍。
- 数值首版：等级上限 50；`toNext=20+10*lvl`；任务经验 10–30、金币 5–15；每日全完成 +20；连续 7 天 +50；体力 100、漏做 −15、补签 30 金币。
- 路线：0.15 角色卡+每日挑战+收益；0.16 职业/技能/单元 Boss/商店；0.17 家庭队伍+周报。
- 详细文档：MyAgent `2-Projects/P02-英语学习App/35-游戏化方向与信息架构.md`；Habitica 拆解在 mycc `3-Thinking/research-habitica/`。

## 角色与美术方向（2026-11-18 定稿）

- 入口：方案 B——今天页顶部角色卡（头肩像+Lv/HP/金币），点进角色页；**不做**底栏居中大按钮（中心位留给开始今日挑战/拍照）。
- 美术：多邻国扁平语言——4.5–5 头身、3px 炭灰描边、纯色块、有限色板（#58CC02/#58A700/#3C3C3C/#FF9600）、无腮红、一层轻阴影。
- 结构：外观层（肤色/发型/脸/外套/配饰）与装备层（头/上衣/手持/背饰/脸）分开；宠物几何化（几何狐/机械鸟），可 2–2.5 头身。
- 落地：0.15 基础形象 + 6 肤色/6 发型/4 外套/3 配饰；0.16 扩到 16 发型/8 外套/装备槽。
- 文档：MyAgent `35-游戏化方向与信息架构.md` ~ `39-多邻国风格角色规范.md`；预览图 `docs/ux-preview/`。

## OCR det 与模型按需下载（0.16.0）

- 模型不再随包：`en_rec.onnx`/`ch_rec.onnx`/字典/`det.onnx` 共约 29MB，放更新目录 `models/ppocrv5/`，App 从内网→Lucky→VPS 下载到 `files/ocr/ppocrv5`，启动预取 + `warmUp()`。
- 模型服务器目录：`/data/home-studio/artifacts/english-app/wordpath-updates/models/ppocrv5/`，需 rsync 到 `racknerd:/srv/wordpath/models/` 并复制进 Caddy 卷；验证 `…/wordpath/models/ppocrv5/det.onnx` 200。
- 下载校验按**每个文件最小体积**，不要只信 `.ready` 标记（旧目录可能缺 det）。
- det：PP-OCRv5 mobile 4.6MB，640×640、ImageNet 归一、DB 阈值 0.30、连通域+外接框+重叠合并；`det<3 行` 回退 ML Kit。
- 新装离线首次只能走 ML Kit，联网后自动补齐；下载失败不得阻塞批改。
- APK 体积：168.8→137.7MB（0.16.0）。

## 容器内跑仪器测试（主机 gradle 看不到模拟器）

```bash
./gradlew assembleDebug assembleDebugAndroidTest
docker cp app/build/outputs/apk/debug/app-debug.apk wx-emu:/tmp/app.apk
docker cp app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk wx-emu:/tmp/test.apk
docker exec --user root wx-emu sh -c '
  /opt/android/platform-tools/adb install -r /tmp/app.apk
  /opt/android/platform-tools/adb install -r /tmp/test.apk
  /opt/android/platform-tools/adb shell am instrument -w     -e class com.hahaxiong.wordpath.PpDetectorTest     com.hahaxiong.wordpath.test/androidx.test.runner.AndroidJUnitRunner'
```

`connectedDebugAndroidTest` 会报 `No connected devices`，不要在这上面耗时间。
