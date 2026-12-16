---
name: wechat-mp-ops
description: 微信小程序在本机的开发、真机调试与自建后端运维。覆盖 docker 远程桌面里的微信开发者工具（Xvfb+selkies）、appid 选择（小程序 vs 小游戏）、编译/预览码自动化、家里 Piper TTS 与 RapidOCR 服务、Lucky 反代到公网、真机 urlCheck 限制。触发词："小程序"、"微信开发者工具"、"小程序自检验收"、"小程序回归测试"、"秒懂预览码"、"拍课本识别"、"小程序发音"、"小程序 OCR"、"WechatSI"、"同声传译插件"、"urlCheck"、"downloadFile 合法域名"、"VisionKit"。
---

# 微信小程序开发与自建后端（本机真值）

**一句话**：微信给的两条原生能力（TTS 插件、VisionKit OCR）都不可用，**发音和 OCR 全部自建在家里
（Piper / RapidOCR）经 Lucky 反代暴露**；开发环境是 docker 里的 Xvfb + selkies 远程桌面跑官方
开发者工具，用 xdotool + CDP 自动化。

## 关键事实

| 项 | 值 |
|---|---|
| 项目 | `~/MyAgent/2-Projects/P02-英语学习App/miniprogram/` |
| 容器 | `wxdt-ide`（Ubuntu 24.04 + Xvfb 2048×1536 + openbox + selkies），GPU `/dev/dri` 映射；Docker data-root 已迁 `/data/docker`（`/var/lib/docker` 软链） |
| 远程桌面 | `https://10.10.10.23:3002/` |
| 容器内工程路径 | `/config/projects/wordpath`（`/config` 是挂载卷，重建不丢） |
| 启动/截图 | `~/mycc/2-Projects/wechat-mp-env/bin/wxdt-ide ide` / `wxdt-ide shot /tmp/x.png` |
| **可用 appid** | `wx55e19a8ad4ffc774`（HUD计算助手，**已认证已备案**，推荐）／`wx0cd11032ce83b77b`（新注册未认证） |
| **不可用 appid** | `wxdc44a36b9eb7bae6`（小游戏，要 `game.json`）、`wx0102ed7a38028e17`（测试号，无插件无域名） |
| TTS 服务 | home-studio `:8790`，`scripts/tts-server.py`，`wordpath-tts.service` |
| OCR 服务 | home-studio `:8791`，`scripts/ocr-server.py`，`wordpath-ocr.service` |
| 公网反代（内网） | Lucky（`192.168.1.115:16601/Max121211`）→ `tts/ocr.hahaxiong.cc:8666` |
| 公网反代（443） | 阿里云北京 `60.205.5.246` nginx → `bridge.hahaxiong.cc` → 回源家宽 |
| 小程序 BASE | `https://bridge.hahaxiong.cc`（家庭接口与发音等服务的入口，文件直传与下载按各自授权地址核验） |
| 公网 IPv4 | `120.244.92.4`（家宽，8666 已映射；80/443 未映射） |

## 一、appid 选择（先做这步，选错白干）

1. 后台 `https://mp.weixin.qq.com/` 登录 → 看左侧是否只有「小程序」而**没有**「游戏」字样
2. 「开发管理 → 开发设置」能正常显示 AppID + 服务器域名 + API 安全 → 是**小程序**
3. 类目**绝不能**带「游戏」：会连锁触发 IDE 的 `Error: game.json: 未找到 game.json 文件`
4. 改 `project.config.json` 的 `appid`，重新编译验证 `⊗ 0 ⚠ 0`

## 二、编译与预览码自动化

```bash
# 编译
docker exec -u abc -e DISPLAY=:1 wxdt-ide sh -c \
  'ID=$(xdotool search --name "wordpath"|head -1); xdotool windowactivate $ID; sleep 2; xdotool key --clearmodifiers ctrl+b; sleep 20'

# 预览码：工具菜单(254,18) → 预览(262,88) → 「有文件未保存」确定(1136,160)
docker exec -u abc -e DISPLAY=:1 wxdt-ide sh -c \
  'xdotool key --clearmodifiers ctrl+s; sleep 1; \
   xdotool mousemove 254 18 click 1; sleep 2; \
   xdotool mousemove 262 88 click 1; sleep 10; \
   xdotool mousemove 1136 160 click 1; sleep 18'
# 二维码区域：截图上 (1442,168)-(1612,338)，放大 4 倍落盘
```

**坑**：
- 点预览前先 `ctrl+s`，否则弹「有文件未保存」挡住流程
- 若出现 `未能保存 "settings.json"：文件的内容较新` → 点「覆盖」(1500,148)
- 二维码有效期约 25 分钟，过期要重出

### 词途的界面和美术回归

- **导航与图标**。页面复用 `app-nav` 和 `utils/layout.js`，按当前胶囊坐标对齐标题与返回图形。词途使用 24 px 图形和 44 × 44 px 点击区。分别从练习进入语文练字和拍课本选词，点返回核对前一步，再用另一种屏幕尺寸对照。样式从 `styles/tokens.wxss`、`styles/type.wxss` 和现有图标集取用。
- **角色与灯面**。用项目 README 中的生成命令从原始设定图出透明 PNG，逐款标头像框与头盔屏幕位置。按需加载的组件在所属分包读取角色位图，主包通过 `componentPlaceholder` 声明占位。覆盖旧眼部的局部底图与新 LED 同时就绪后再显示。父页刷新重复传入同一 `src` 时保留已加载位图，避免只换表情时角色消失。
- **实测与交付**。同步源文件到 IDE 实际打开的工程，编译后各抽一个分包角色走通试穿。同一角色只换灯面，回首页并重进伙伴页，检查身份、表情和选中态。预览码要能独立解码，回执写面板显示的失效时间。分别记录开发者工具画面、手机扫码结果及正式发布状态。

- **伙伴入口与编辑**。在首页直接点角色图，核对页面栈顶为伙伴页。进入编辑后分别保存和取消，返回首页、重进伙伴页复核两端的口号与穿戴状态。
- **多科地图与成绩返回**。用同一账户分别完成一个英语单元和一个语文字帖，切科再切回，核对两科的当前位置、共同积分和重复提交次数。批改页返回练习后还要开成绩时，等待 `navigateBack` 成功和练习页 `onShow`，待视图恢复再打开；在开发者工具中从真实入口走一遍返回链。
- **字帖与识别**。对照 Android 发布版字帖资源，用含最长一行的主题实际导出 PNG 和 PDF，检查末字、边距、纸型和 PDF 内嵌图像，并用微信打开 PDF。向实际批改接口上传具名测试样张，核对识别文本、是否走了离线分支和计数。把样张种类写进回执，手写准确率另用有标注的手写样本检验。

词途方案 B 的体验基线为 MyAgent 标签 `wordpath-mp-baseline-20261201-b`，验收条目见[版本记录](https://github.com/Hahaxiong838383/MyAgent/blob/main/2-Projects/P02-英语学习App/miniprogram/VERSION.md)。角色原图与表情的历史基线（`wordpath-mp-v0.2.0`，含字体、返回规范与原图重建命令）见[角色版 README](https://github.com/Hahaxiong838383/MyAgent/blob/wordpath-mp-v0.2.0/2-Projects/P02-英语学习App/miniprogram/README.md)。

## 三、发音：家里 Piper（不要用插件）

**官方「同声传译」插件已下架**（搜不到 `wx069ba97219f66d99`），第三方插件不可控。

```
wx.downloadFile(BASE + '/tts?w=<word>&v=<voice>')
  → https://tts.hahaxiong.cc:8666 → Lucky → 192.168.1.133:8790 → Piper
  → wav 22050Hz mono 38-55KB → InnerAudioContext
```

- 音色：`hfc`（默认，与 Android 端一致）/ `amy` / `joe` / `lessac` / `ryan`
- 模型：`~/local/piper/en_US-*-medium.onnx`（已有，`bin/piper`）
- 缓存：`/data/home-studio/wordpath-tts-cache/<voice>/<sha1>.wav`
- 实测：首次 496 ms、缓存 5 ms

**`utils/tts.js` 铁律**：**必须 `wx.downloadFile` 落 tempFilePath 再播**。直接把
`audio.src` 设成 http URL 时，模拟器既不下载也不报错（服务端零日志），极易误判成网络问题。

## 四、OCR：家里 RapidOCR（VisionKit 真机不返回）

`wx.createVKSession` + `runOCR` 在真机上**回调永不触发**，页面卡死「识别中」且无错误。

```
wx.uploadFile(POST https://ocr.hahaxiong.cc:8666/ocr, 图片)
  → Lucky → 192.168.1.133:8791 → RapidOCR（PP-OCRv4 ONNX）
  → {"ok":true,"count":N,"lines":[{"text","confidence"}],"text":"..."}
```

- 依赖：`pip install --break-system-packages rapidocr_onnxruntime`
- 实测：429 ms，900×700 课本样张 6 个英文词 conf 0.97~1.00 全对；**音标符号识别乱**但不影响词匹配
- **服务端必须解析 multipart**：`wx.uploadFile` 发的是 `multipart/form-data`，
  整个 body 喂 PIL 会报 `cannot identify image file <_io.BytesIO ...>`。
  按 boundary 切段取 `filename=` 的 payload，同时保留原始字节透传

**产品逻辑铁律**：OCR 要**保留词库外的词**。只返回词库命中会让拍课外读物直接
「没识别到单词」。做法：`matcher.match()` 取命中 + `matcher.extractAll(text, dict)`
取全部英文 token，合并去重；词库外的标 `external:true`、打橙色「词库外」标签、照样能听写
（发音走 Piper，任意词都能合成）。短词（≤2）只在词库命中时保留，用来挡音标碎片。

## 五、Lucky 反代（新增域名）

走 `lucky-reverse-proxy` skill，注意两条：

1. **PUT 只能传 `rule` 那一层对象**，传整个 `{"ret":0,"rule":{...}}` 会 200 但静默不生效
2. 改完 `GET rules` 复核条目数 + 目标地址

```
RuleKey  AdMqS1jnVHj8YLVt（外网回家NAS，8666/TLS，Let's Encrypt *.hahaxiong.cc）
  tts.hahaxiong.cc  → http://192.168.1.133:8790
  ocr.hahaxiong.cc  → http://192.168.1.133:8791（HttpClientTimeout=60，OCR 慢）
  wordpath.hahaxiong.cc → http://192.168.1.133:8899（APK 更新）
```

**DNS 是反代的前提**：阿里云 A 记录必须指向家宽当前公网 IPv4（`120.244.92.4`）。
A 记录过期（指着旧 IP）表现为「Lucky 配得全对但外面进不来」。删 DNS ≠ 更安全，等于反代失效。

## 五·补、公网 443 入口（bridge 中转）

微信合法域名**只认 443/80 且不能带端口**，家里 8666 过不了白名单。方案：用一台境内
阿里云 ECS 做 443 入口，nginx 按路径分流并**改写 SNI/Host** 回源家宽 Lucky。

```
微信 → https://bridge.hahaxiong.cc/{tts,ocr}
     → VPS:443 nginx（Let's Encrypt）
     → proxy_set_header Host tts|ocr.hahaxiong.cc
       proxy_ssl_name    tts|ocr.hahaxiong.cc   ← 关键：改写 SNI 让 Lucky 分流
       proxy_pass        https://wordpath.hahaxiong.cc:8666
     → 家宽 Lucky（按 SNI → 8790 Piper / 8791 RapidOCR）
```

**nginx 要点**：
```nginx
resolver 223.5.5.5 119.29.29.29 valid=60s ipv6=off;   # 家宽 IP 变化 60s 内自动跟
set $origin "wordpath.hahaxiong.cc";
location /tts { proxy_pass https://$origin:8666; proxy_ssl_server_name on;
                proxy_ssl_name tts.hahaxiong.cc; proxy_set_header Host tts.hahaxiong.cc; }
location /ocr { ... proxy_ssl_name ocr.hahaxiong.cc; client_max_body_size 8m;
                proxy_read_timeout 60s; }   # OCR 慢
location = /health { proxy_pass https://$origin:8666/health; ... }  # ★ 别忘，probe() 打这里
```

**★ 血泪坑**：小程序 `probe()` 请求 `<BASE>/health`，如果 nginx 只配了 `/tts` `/ocr`
没给 `/health`，探测永远 404 → `healthOK=false` → 页面报「连不上发音服务」，
**但合成其实是好的**。改 nginx 后必须逐个 endpoint curl 验证。

**★ 备案前提**：境内 ECS 的 443 对**未备案域名做 SNI 拦截**（带 SNI 的 TLS 握手被 RST，
直连 IP + Host 头却 200）。备案流程见 `aliyun-icp-filing` skill。**备案没下来前 443 不可用**，
只能退回家里 8666 + 手机调试开关。

**VPS 安全基线**（新机必做，顺序不能反）：
```bash
# 1) 先装再 enable，避免锁死
apt install -y fail2ban ufw
cat > /etc/fail2ban/jail.local <<'EOF'
[DEFAULT]
ignoreip = 127.0.0.1/8 ::1 <家宽出口IP> <本机IP>
bantime=1h  findtime=10m  maxretry=3  backend=systemd
[sshd]
enabled=true
EOF
systemctl restart fail2ban
# 2) ufw：先 allow 22/80/443 再 enable
ufw default deny incoming; ufw default allow outgoing
ufw allow 22,80,443/tcp; ufw --force enable
# 3) SSH 用 drop-in，不动主配置（好回滚）
cat > /etc/ssh/sshd_config.d/99-hardening.conf <<'EOF'
PermitRootLogin yes          # 保留，云助手是兜底
PasswordAuthentication yes
MaxAuthTries 3
LoginGraceTime 20
AllowTcpForwarding no
EOF
sshd -t && systemctl reload ssh && <立即新建连接验证>
```

## 六、家庭版真机验收

在候选提交的 `miniprogram/project.config.json` 核对 `setting.urlCheck=true`，手机保持正常域名校验，打开同一提交生成的体验包。分别从页面发起微信登录、飞牛 2 照片直传、原件下载和公共教材阅读。授权成功后继续核对实际文件的传输与打开。早期未配置域名时的调试设置仅用于重现历史开发环境。

## 七、微信公众平台

后台域名配置、扫码与提审按 `wechat-mp-backend` 执行。用户授权的操作以重新打开后台后的实际状态为准。管理员扫码和手机确认分别记录。本机保活只检查后台登录状态，提审状态按用户约定查看。

## 八、日志与排障

```bash
journalctl --user -u wordpath-tts.service --since '-5min' --no-pager
journalctl --user -u wordpath-ocr.service --since '-5min' --no-pager
# 看真机请求来源：192.168.1.115 = 经 Lucky 反代；172.17.0.4 = 容器内模拟器
```

**判断链路通不通，看服务端 access log，不要只看前端提示。**

## 已验证清单（2026-11-17）

- ✅ appid `wx55e19a8ad4ffc774` 编译 0 error 0 warning，代码包 284 KB
- ✅ TTS 公网 HTTPS → wav → 真机出声（开调试开关后）
- ✅ OCR 公网 HTTPS → 11 行文本，印刷体单词全对
- ✅ Lucky 反代 `tts` / `ocr` 两条，Let's Encrypt 证书免 `-k`
- ✅ 预览码自动化产出（有效期 25 分钟）
- ⏳ 443 + 后台合法域名白名单（上线前）
- ⏳ 手写体 OCR 识别率（RapidOCR 弱项，可能需要 TrOCR）


## 家庭版发版与登录验收（0.4.1 起）

- 先确认当前发布的是哪个客户端。家庭小程序由北京 ECS 验证微信并授权，登录后选中的课本、听写和练字照片可直传飞牛 2，由家中 OCR 处理。验一次合法域名校验打开后的真实上传，用合成图核对识别文本。探测 OCR 要同时看引擎、就绪状态，单凭 HTTP 200 会把语音服务错认成 OCR。
- 用微信 A/B 同机往返验证隔离，再用同微信换空缓存设备验证找回。身份确认、网络失败、照片选择返回和旧数据迁移期间都不能展示上一户记录。伙伴改名测手输、随机、取消、保存、练习地图与跨端；界面显示与后端同步要分别取证。
- 提交审核前逐条对照「登录入口、关于页、公众平台隐私指引及附件、实际上传链路」，尤其检查仍称“只在本机”的历史文案。锁版标签指向实际上传的源码提交，另存线上版本和发布时间回执；注明源文件校验范围与真机、模拟测试的区别。

## 协作地图与体验版锁定

- 用两户的角标测试首次进入、收到邀请、主动接委托、完成、收起和换微信。让上一户请求晚于新户返回，确认新户数值不变。离线待同步时保持待确认，等服务端回执再显示贡献。
- 在独立数据库带四个家庭过关，核对每一户的到站记录，另用后来加入的家庭验证起点。重复学习回执和道具请求各单独验一次，离队或换机后再读个人记录。
- 共享入口沿用旧邀请卡路径，用新版客户端验证落点与主动入队确认。体验版锁定时把标签打在实际上传源提交，并核对公众平台体验状态、提交备注和正式版卡片。证据中区分数据库模拟、多账号真机与开发者工具点验。

## 英语听写选词与拍照批改

- 从练习地图和首页各打开一个超过 10 词的单元。选不相邻的词，再分别全选黑体词和全部词。通过开始听写、上一题、第 11 题和批改页，核对题数、词 ID 及教材顺序是否与选择一致。
- 排查照片时分别核对原始 OCR 读数、词框与题号的对应关系、家长确认后的成绩。按 EXIF 转正后的坐标对照原照。旋转或镜像导致显示方向不明时，给家长看整页。保留原始拼写，漏词、疑似涂改和无法可靠归题的笔迹交给家长确认。
- 跑 `tools/mp-tests/photo-alignment.test.cjs` 和 `photo-review.test.cjs` 后，用两行横排的合成样张走一次飞牛直传、家中识别和前端核对。样张留一个漏词和一个故意拼错的词，分别验后续题号没有前移、错拼仍可见。新版英语拍照请求在上传完成时传 `dictationWords: true`，回读 `local-ppocrv5-en` 的词框。另测旧版听写、教材、练字仍返回原行识别结果。真实照片仅在获准的家庭范围内复核，复盘保存方法和汇总结果。

## 词途小程序回归验收

1. 在正在交付的 MyAgent 工作树进入 `2-Projects/P02-英语学习App/`，先读 `56-微信小程序回归验收规范.md`。按改动选用例，按其中的命令分别跑前端、端间判分对照和受影响的家庭服务测试，单列跳过项。用测试家庭和临时数据库。
2. 登录、导航、文件、结算共用逻辑变化时，同时走教材返回与续读、同机换户与跨机找回、听写多选到结算。回放用户报错时保留应用与页面回调、家庭身份重验和迟到结果的顺序。教材首次下载和打开各一次，三次返回或恢复后计数不变，手动续读后下载仍为一次、打开累计两次。
3. 交付体验码前核对源码提交、体验包与运行画面。按规范留存四组画面及一页回执。微信两号切换、系统文件另存、出声、真实会话邀请等分别注明实测手机。截图自动比较和批量点击按仓库实际接入情况记录。

### 教材导入失败与核对页错位

- 家长报告 Word 试卷识别失败时，先区分原生段落、表格、公式对象和嵌入图片。按文件内容判断图片格式。旧公式的 WMF 预览在 Linux 上可以读出尺寸，光栅 OCR 却可能无法解码。用一份包含「题干 → 老公式 → 表格与单位 → PNG → 末题」的合成试卷走真实上传和识别，核对输出顺序。单图故障应保住可读题干，未读公式在原位提示查看原件。另测纯图片遇服务中断时可重试，只有占位文字的文件不能算识别成功。
- 已有失败草稿时从原草稿点「重试」验收。经授权回放家长原件时在私有存储原位只读，记录可匹配段落和表格数，真实正文留在家庭内。用独立测试家庭验证确认、重复确认的积分与跨户读取。
- 核对页的分类选择器要点整行。把宽度给原生 `picker`，用长书名和长版本在微信开发者工具的窄屏滚到底，实点文字和箭头，分别测取消和确认。正文另页编辑时，实测完成回填、返回取消和换户丢弃，检查固定底栏与滚动区域是否重叠。
- 离线打包通过后仍要打开实际分包页。若微信模拟器报 WXSS 编译失败，用同一版开发者工具自带的 `wcsc -pc 1 <文件.wxss>` 编译报错文件。曾在真实编译器复现 `.fields > :last-child` 失败，写明目标类 `.fields > .field-row:last-child` 后通过。

### 验收可滑动的关卡地图

- 进度图要让人读出「下一站在哪里、还差多少、做什么能前进」。用当前站、锁定站和已探索站各验一次。到锁定站点开说明时，确认目标、差额和可执行的练习与小队实际关卡对应。
- 从小程序底栏进入，连续左滑、右滑，再用翻页按钮切换。在每次动画结束时对照场景原画、站名、锁定说明和主按钮。发现画面与文案错位时，同时取原生轮播的当前项、视口内的卡片位置和页面选中索引；检查手势与程序切页各自的 change 回调。把会弹出剪贴板提示的读数放在连续操作结束后。若工程文件与模拟器画面不一致，重新编译并读回刚改过的原生组件属性。
- 用服务端测试验每日首次贡献、重复回执和能量芯晋级，再用连续快照验页面结转。例如温室 7/8 时队友首练贡献 3 枚，进入溪谷后应为 2/12。分别跑游客试放、同机换号、离队换队、第四程及后续轮换地图，核对各自的进度和提示。记录截图来自模拟器还是真机。

## 开发环境内存护栏与继续开发接手（2026-12-10）

- **当前版本与代码基线（承接会话 #625）**：小程序（AppID `wx55e19a8ad4ffc774`，线上名「哈哈熊成长学伴小助手」／简称「哈哈熊学伴」，开发代号「词途 WordPath / 星芽世界」）最新提审版为 **`0.4.36`**（2026-12-07 20:53:32 提交审核，当时线上版 `0.4.27`，按约定不设自动轮询，等川哥通知审核结果后再发布并只读回查）。提审源码锁定在 MyAgent 标签 `wordpath-mp-v0.4.36-review`（`4b9ddaa`，验收归档 `3eab3fc`）。继续开发从 `~/MyAgent/2-Projects/P02-英语学习App/` 接手，先读 `56-微信小程序回归验收规范.md` 与 `miniprogram/VERSION.md`，必跑三组回归（前端 `node --test tools/mp-tests/*.test.cjs` 339 项基线、`node tools/mp-tests/parity.test.js` 38 项、小队/家庭服务测试）。
- **`wxdt-ide`（`:3002`）已固化参数（2026-12-11 全量落地）**：`bin/wxdt-ide` 已固化 `--hostname wxdt-ide --memory=6g --memory-swap=10g --oom-score-adj=300 --shm-size=512m`（内核 `memory.max=6 GiB`、`memory.swap.max=4 GiB`），容器内工具（`cft`、`pw-core`、`mpauto`、`node`、`websocket`）已迁入持久卷 `/data/home-studio/wxdt-ide/config/tools/` 并在重建容器时自动挂回软链与清理陈旧 `SingletonLock`；`codeg-server.service` 已设 `MemoryLow=4G` 与 `OOMPolicy=continue`。已实测 `wxdt-ide reset && wxdt-ide up` 重建容器后免重扫恢复 `loginStatus=SUCCESS`、普通编译+预览峰值约 `3.58 GiB`。
- **日常开发与后台按需启停**：日常改码、同步 `/data/home-studio/wxdt-ide/config/projects/wordpath`（容器内 `/config/projects/...`）、编译、模拟器预览及出体验二维码**直接使用 3002 IDE 或 `wxdt-cli`，无需启动后台 `cft-chrome`**。仅在操作 `mp.weixin.qq.com` 后台时执行 `wxdt-ide mp-browser up` 按需拉起，办完执行 `wxdt-ide mp-browser down` 立即关闭释放内存。
