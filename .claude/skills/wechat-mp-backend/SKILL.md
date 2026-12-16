---
name: wechat-mp-backend
description: 微信公众平台（mp.weixin.qq.com）小程序后台的登录与自动化操作。覆盖容器内 headless Chrome 部署、扫码登录流程（Agent 备好浏览器 + 提取二维码给用户扫）、xdotool 精确点击、服务器域名三段配置（request/uploadFile/downloadFile）、二次安全验证、后台各页面 URL 与 token 结构。触发词："小程序后台"、"mp.weixin.qq.com"、"服务器域名"、"合法域名"、"downloadFile 合法域名"、"小程序配置"、"后台扫码登录"、"小程序提审验收"、"AppSecret"。
---

# 微信小程序后台操作

**核心约束**：微信公众平台**只支持扫码登录**，截图二维码给川哥扫是不可绕的一步；扫完之后所有配置由 Agent 完成。手机端后台极难用（表单窄、弹窗多），全程在容器内的 Chrome 里操作。

## 一、为什么在容器里做

home-studio 有现成的 `wxdt-ide` 容器（Xvfb :1 + selkies 远程桌面），微信开发者工具也在里面跑。**同一个 Xvfb 再起一个 Chrome** 就能操作 mp 后台，截图、点击都用 `xdotool` + `bin/wxdt-ide shot`。

## 二、装 Chrome（容器里没有）

容器自带的 `google-chrome-for-testing` 目录是**空的残留**，需要现装：

```bash
docker exec wxdt-ide sh -c '
cd /tmp
VER=$(curl -s --noproxy "*" "https://registry.npmmirror.com/-/binary/chrome-for-testing/" \
  | python3 -c "import sys,json;d=json.load(sys.stdin);v=[x[\"name\"].rstrip(\"/\") for x in d if x[\"name\"].startswith(\"14\")];print(sorted(v,key=lambda s:tuple(int(p) for p in s.split(\".\") if p.isdigit()))[-1])")
curl -sL --noproxy "*" -o chrome.zip \
  "https://registry.npmmirror.com/-/binary/chrome-for-testing/$VER/linux64/chrome-linux64.zip"
python3 -c "import zipfile;zipfile.ZipFile(\"chrome.zip\").extractall(\"/tmp/cft\")"
'
```

**⚠️ 关键坑：必须修可执行位**。`zipfile.extractall` 不保留权限，直接跑会报
`posix_spawn chrome_crashpad_handler: Permission denied (13)`：

```bash
docker exec wxdt-ide sh -c '
cd /tmp/cft/chrome-linux64
find . -maxdepth 2 -type f -exec sh -c "head -c4 \"\$1\" | grep -q ELF && chmod +x \"\$1\"" _ {} \;
chmod +x chrome chrome_crashpad_handler chrome_sandbox
chown -R abc:abc /tmp/cft
'
```

## 三、起 Chrome（必须 setsid + 首启旗标）

```bash
docker exec -d wxdt-ide sh -c 'su abc -s /bin/sh -c "DISPLAY=:1 setsid \
  /tmp/cft/chrome-linux64/chrome \
  --no-sandbox --disable-dev-shm-usage --disable-gpu --disable-crash-reporter \
  --no-first-run --no-default-browser-check --disable-fre --disable-sync \
  --remote-debugging-port=9333 --remote-allow-origins=* \
  --user-data-dir=/config/.config/cft-mp --window-size=1600,1000 \
  https://mp.weixin.qq.com/ >/tmp/chrome-mp.log 2>&1 < /dev/null &"'
```

**三个必须**：
- `setsid` —— 不加的话 `docker exec -d` 退出时 Chrome 被连带杀掉（表现为 CDP 刚起来就 ECONNREFUSED）
- `--no-first-run --no-default-browser-check --disable-fre` —— 不加会卡在「Sign in to Chromium」欢迎页，xdotool 打不进去
- `--no-sandbox` —— 容器里没有 user namespace

**CDP 只监听容器内 `127.0.0.1:9333`**，容器端口只映射了 `3001→3002`（selkies），所以**宿主机访问不到 CDP**，要用就在容器内跑脚本，或者干脆用 xdotool。

## 四、登录流程

1. 等 Chrome 打开 `https://mp.weixin.qq.com/`，页面右侧是登录二维码
2. **截图 → 裁二维码 → 交给川哥扫**
   ```bash
   ./bin/wxdt-ide shot /tmp/mp3.png          # 2048x1536
   python3 -c "
   from PIL import Image
   im = Image.open('/tmp/mp3.png')
   qr = im.crop((1130,236,1504,520)).convert('RGB')   # 半尺寸 (565,118)-(752,260) ×2
   qr = qr.resize((qr.size[0]*3, qr.size[1]*3), Image.LANCZOS)
   qr.save('/data/home-studio/artifacts/mp-login-qr.png')"
   ```
3. 川哥扫完 → 截图确认（应看到「小程序开发与发布流程」首页 + 左侧菜单）
4. **登录后会有弹窗**：「微信认证将于 YYYY-MM-DD 到期」→ 点右上角 `×` 关掉（半尺寸 643,330 → 全尺寸 1286,660）

**token 在地址栏里**：`https://mp.weixin.qq.com/wxamp/home/guide?lang=zh_CN&token=135721922`
—— 后续所有页面 URL 都要带这个 token。

## 五、点菜单（xdotool 坐标法）

**坐标换算**：截图是 2048×1536，`resize((1024,768))` 后看到的坐标要 **×2** 才是真实坐标。

```bash
docker exec -u abc -e DISPLAY=:1 wxdt-ide sh -c '
W=$(xdotool search --name "微信公众平台" | head -1)
xdotool windowactivate $W; sleep 1
xdotool mousemove <真实x> <真实y> click 1; sleep 4
'
```

**坑**：点「开发与服务」这种一级菜单，**先点它展开子菜单，再点子项**。直接点一级菜单有时只展开不跳转。

**兜底：直接导航 URL**（比点菜单可靠）：

```bash
xdotool key --clearmodifiers ctrl+l; sleep 1
xdotool type --delay 20 "https://mp.weixin.qq.com/wxamp/<路由>?token=<TOKEN>&lang=zh_CN"
xdotool key Return; sleep 12
```

| 页面 | 路由 |
|---|---|
| 首页 | `home/guide` |
| **开发管理 → 开发设置** | `devprofile/get_profile` |
| 服务器域名 | `devprofile/get_domain` |
| 成员管理 | `mpplugin/mp_member` |
| 版本管理 | `devtools/versionlist` |

**注意**：SPA 直接导航偶尔白屏（路由没初始化），**优先点菜单**，URL 只做兜底。

## 五·补、★ 首选：CDP + JS 直接操作 DOM（比 xdotool 可靠 10 倍）

**坐标点击在这套环境里极不可靠**（窗口偏移、弹窗遮挡、devicePixelRatio、Vue 组件不吃原生点击）。第一选择是 **CDP 执行 JS**。

### 容器内 CDP 客户端（30 行）

```python
# /tmp/cdp.py —— 容器内调用，宿主访问不到 9333
import json, sys, urllib.request
import websocket   # pip3 install websocket-client

def targets():
    with urllib.request.urlopen("http://127.0.0.1:9333/json/list", timeout=10) as r:
        return [t for t in json.load(r) if t.get("type") == "page"]

def js(expr):
    t = targets()[0]
    ws = websocket.create_connection(t["webSocketDebuggerUrl"], timeout=20)
    ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
                        "params": {"expression": expr, "returnByValue": True, "awaitPromise": True}}))
    while True:
        m = json.loads(ws.recv())
        if m.get("id") == 1:
            ws.close()
            r = m.get("result", {})
            if "exceptionDetails" in r:
                return f"EX: {r['exceptionDetails'].get('text','')}"
            return r.get("result", {}).get("value")

print(js(sys.argv[1]))
```

```bash
docker cp /tmp/cdp.py wxdt-ide:/tmp/cdp.py
docker exec wxdt-ide sh -c 'pip3 install -q websocket-client'
docker exec wxdt-ide sh -c 'python3 /tmp/cdp.py "document.title"'
```

### 点击按钮：按文本精确匹配，不依赖坐标

```js
Array.from(document.querySelectorAll("a")).filter(e => e.textContent.trim() === "修改")[3].click()
```

先列一遍带位置和所在行文本，确认索引：

```js
JSON.stringify(Array.from(document.querySelectorAll("a"))
  .filter(e => e.textContent.trim() === "修改")
  .map((e,i) => { const r = e.getBoundingClientRect();
    const row = e.closest("tr") || e.parentElement;
    return {i, vis: e.offsetParent !== null, x: r.x|0, y: r.y|0,
            row: (row?row.textContent:"").replace(/\s+/g," ").slice(0,25)}; }))
```

### ★ 填 textarea / input：必须走原生 setter + 派发事件

Vue / React 的受控组件，**直接 `el.value = txt` 不会更新数据绑定**，字数计数器不刷新、按钮保持禁用：

```js
const ta = document.querySelector("textarea");
const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
setter.call(ta, txt);
ta.dispatchEvent(new Event("input", {bubbles: true}));
ta.dispatchEvent(new Event("change", {bubbles: true}));
```

`input` 元素同理，把 `HTMLTextAreaElement` 换成 `HTMLInputElement`。

### ★ 截元素：CDP rect 要加 viewport 偏移

`getBoundingClientRect()` 返回的是**相对 viewport** 的坐标，而 `bin/wxdt-ide shot` 截的是**整屏**。两者差一个浏览器 chrome 高度：

```js
// 先查偏移
JSON.stringify({iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, sh: screen.height})
// 实测：innerHeight 1392，screen.height 1536 → 偏移 144
```

所以截二维码：`截图坐标 = (rect.x, rect.y + 144)`。

### 验证弹窗是否真的打开

```js
const ta = document.querySelector("textarea");
JSON.stringify({visible: ta.offsetParent !== null, val: ta.value.slice(0,20)})
```

**踩过的坑**：`querySelector("textarea")` 能找到元素，但 `offsetParent === null` 表示**弹窗在 DOM 里但被隐藏**（上一次没关干净）。这时点击无效，要先找到页面上真正可见的「修改」链接重新点开。

## 六、配服务器域名（最常用）

**路径**：开发与服务 → 开发管理 → 开发设置 → 滚动到「服务器域名」→ 点「开始配置」

**弹窗里 8 个字段**，本机平时只用前三个：

| 字段 | 填什么 | 说明 |
|---|---|---|
| **request 合法域名** | `https://bridge.hahaxiong.cc;` | `wx.request` 用 |
| socket 合法域名 | （空） | `wss://` |
| **uploadFile 合法域名** | `https://bridge.hahaxiong.cc;` | `wx.uploadFile` 用（OCR） |
| **downloadFile 合法域名** | `https://bridge.hahaxiong.cc;` | `wx.downloadFile` 用（音频） |
| udp / tcp 合法域名 | （空） | `udp://` `tcp://` |
| DNS 预解析域名 | （空） | 无协议头 |
| 预连接域名 | （空） | 需是 request 的子集 |

**硬规则**：
- **每个域名必须以 `;` 结尾**，漏了会有红色波浪线，保存时被拒
- 协议头必须是 `https://`（不支持 http、不支持端口号）
- 上限 200 个域名（request 是 300）
- **修改次数有限**：后台显示「本月还可修改 N 次」，改之前想清楚

填完点「保存并提交」→ **会再弹一次扫码验证**（安全确认）→ 川哥再扫一次 → 保存生效。

保存后**回读验证**：页面「服务器域名」表格里三行都应显示 `https://bridge.hahaxiong.cc`，且「本月还可修改」次数减 1。

## 六·补·零、★ 名称审核期间简称被锁死（重要顺序规则）

后台 `<a class="table_btn_disabled">` 是**禁用态**，点了没任何反应（不是坐标问题、不是选择器问题）。

**实测**：提交名称修改（16:02）后回看列表：

```json
links[0] 名称  修改  class=table_btn_disabled   ← 审核中，锁
links[1] 简称  修改  class=table_btn_disabled   ← 同一把锁，也锁
links[2] 头像  修改  class=""                    ← 可用
links[3] 介绍  修改  class=""                    ← 可用
```

**规则**：**名称审核期间，名称和简称两个字段一起锁死**，只锁这两个。

**正确顺序**：

1. 先改**名称**（提交 → 扫码验证 → 审核中）
2. **等 7 个工作日**审核通过
3. 再改**简称**

**反了就要等**：先改简称再改名称没问题；但名称一提交，简称就动不了了。

**另一个好消息**：名称「审核中」时后台显示「当前还能修改 1 次」——**审核期间不扣次数，只有审核通过才扣**。所以被拒不亏。

**判断禁用态的方法**（不要靠点不动猜）：

```js
Array.from(document.querySelectorAll("a"))
  .filter(e => e.textContent.trim() === "修改")
  .map((e,i) => ({i, disabled: (e.className||"").includes("disabled"), href: e.getAttribute("href")}))
```

## 六·补、改「小程序简介」（介绍字段）

路径：设置 → 基本设置 → 「介绍」行 → 修改

**硬限制 120 字**（微信后台计数器实时显示 `N/120`，超了「下一步」按钮变灰 + 红字提示「功能介绍长度不超过120个字」）。

**改一次少一次**：一个月 5 次额度，后台显示「本月还可修改 N 次」。**审核 7 个工作日**。

**流程三步**：①修改介绍（填文案）→ ②确认修改（预览）→ ③**扫码验证**（管理员或运营者微信）→ 保存生效。

**回读验证**：改完看「介绍」行是否显示新文案，且「本月还可修改」次数减 1。别只看 toast。

## 七、三个白名单是独立的（最重要的认知）

小程序里三条网络路径走**三个不同的白名单**，配一个不等于配全：

| 用途 | API | 白名单 |
|---|---|---|
| 健康探测 / 普通请求 | `wx.request` | **request** |
| 下载音频 / 图片 | `wx.downloadFile` | **downloadFile** |
| 上传图片 | `wx.uploadFile` | **uploadFile** |

**踩过的坑**：只配了 `downloadFile`，代码里 `probe()` 走 `wx.request` 打 `/health` 失败 → `available()=false` → 播放被硬拦 → 页面报「发音服务未连接」，**但其实音频能下载**。

**正确做法**：`probe()` 只做诊断日志，**不参与业务决策**。真连不上时让 `wx.downloadFile` 自己去 reject，catch 里给可诊断提示。

## 八、扫码验证的两种弹窗

| 场景 | 现象 | 处理 |
|---|---|---|
| **登录** | 页面右侧二维码 | 扫 → 手机确认 |
| **保存敏感配置**（服务器域名、AppSecret） | 弹窗中央二维码 + 「请使用微信扫码」 | **再扫一次**，扫完弹窗自动关 |
| **年审提醒** | 首页弹窗「微信认证将于 X 到期」 | 点 `×` 关掉，不影响配置 |

**二维码提取要点**：截图后按半尺寸坐标 ×2 裁，再 `×3` 放大，否则扫不出来。

## 九、本机真值

| 项 | 值 |
|---|---|
| AppID | `wx55e19a8ad4ffc774`（HUD计算助手，已认证已备案） |
| 小程序备案号 | `京ICP备2026008544号-1X` |
| 后台 token（本次会话） | `135721922`（重登会变） |
| 服务器域名 | `https://bridge.hahaxiong.cc`（request / uploadFile / downloadFile 三条） |
| Chrome 路径 | `/tmp/cft/chrome-linux64/chrome`（容器内，重装容器会丢） |
| Chrome profile | `/config/.config/cft-mp` |
| CDP | 容器内 `127.0.0.1:9333`，宿主机不可达 |

## 十、操作后的截图取证

每完成一步都截一张存 `/data/home-studio/artifacts/`，命名 `mp-<动作>-<时间>.png`。给川哥看结果时直接贴图，不靠文字描述。

**回读验证 > 操作成功提示**：微信的「保存成功」toast 有时是假的（尤其改域名），必须回到列表页看表格里的实际值。


## 正式版回执与网页会话核验（2026-12-02）

- 先确认后台账号；在版本管理的「线上版本」卡片同时读取版本号和发布时间。审核区显示通过、体验版二维码可用、管理员手机收到通知，都不能单独证明已上线。用户手动发布后只读回查。
- home-studio 的网页保活由 systemd 用户定时器 `wxdt-mp-keepalive.timer` 每 20 分钟运行。使用 `systemctl --user show wxdt-mp-keepalive.service -p ExecStart -p DropInPaths` 确认实际部署入口。直接运行该入口的 `--check-only` 模式可只读验登录，避免触发既有过期恢复动作。
- 区分 `LOGGED_IN`、`EXPIRED`、`UNKNOWN`。正例要刷新后仍读到目标账号和真实线上版本；负例覆盖平台中英文登录超时页，连接失败或只有页面外壳归未知。用独立无登录浏览器验过期，保留管理员当前会话。检查一次自然定时触发的 journal。一次成功刷新只证明当次登录有效。
- 回执截图只留版本卡片；记忆、技能和提交只记录版本、时间、分支和凭据位置，不记录二维码、后台会话参数或其值。

## 简称状态与代码提审

- 管理员扫码后，从本次登录的账号首页进入版本管理与账号设置。简称一栏可能同时显示「未设置」和「审核中」的候选名。以刷新后显示的生效值和本次提审表单的实际提示判断。历史拦截截图适合解释上一次失败，不能据此推断所有简称审核都会阻止提审。
- 核对开发者工具当前工程的 AppID、域名校验和上传源码摘要。上传后在「开发版本」卡片匹配版本号及提交备注，再打开该卡片的审核表单。重新核对表单中的版本号、更新说明、访客与微信登录路径、隐私指引。平台可能预填上一版说明。
- 提交后刷新「版本管理」，核对「审核版本」卡片的版本号、状态和提交审核时间，另读「线上版本」。提审基线的 Git 标签指向实际上传的源码提交。后补的复盘及版本记录单独提交。后台登录码过期时生成并解码新码，确认与过期码不同再交给管理员。

交接体验版或提审时，从当前 MyAgent 工作树的 `2-Projects/P02-英语学习App/56-微信小程序回归验收规范.md` 取一页回执。逐项匹配回执里的源码提交、上传备注与平台版本卡，确认体验者使用了本次候选包。回执分别列出脚本、开发者工具、Android／iOS 微信的实测和待测项。串户、丢记录、重复结算或核心流程死循环仍可复现时，记录失败步骤，修复后重验再提审。

### 用已验收的新包替换排队中的审核版本

刷新目标账号的版本管理，同时读线上、审核和开发三张卡。若旧版仍在审核且新版「提交审核」已禁用，先说明撤回会失去原排队进度。用户要确认新包覆盖了哪些改动时，用两个实际上传的提交做 `git merge-base --is-ancestor <旧提交> <新提交>`，再用新包对应代码回归旧版代表功能。提交历史只能证明继承关系。

用户明确同意撤回后，核对旧卡版本号及提交时间，在该卡执行「撤回审核」。回读审核区已空，再从匹配新版版本号和提交备注的开发卡提审。覆盖上一版预填的更新说明，写明审核员能走通的访客和登录路径。提交后刷新一次，从审核卡记录新版本、状态和提交时间，锁版标签指向已上传源码。用户选择自行通知审核结果时，到本次回执为止。

### 扫码后从开发卡提审

管理员确认登录后，先回读账号名称。从本次登录首页的「版本管理」链接进入，确认落到版本列表，再按版本号和上传备注中的提交短 SHA 定位开发卡。后台可能另开审核表单页，同时保留旧表单；只在写有「你正在提交开发版」且版本号匹配的表单填写本次更新与审核员可复现的访客、登录路径，核对测试账号和隐私选项后提交。

提交完成时回读一次版本管理页，保存审核卡上的版本、状态和完整提交时间，另记当时的线上版本。把脱敏回执与指向上传源码的审核标签关联。用户约定通过后自行通知时，本次操作到审核回执为止。

## 后台浏览器按需启停与内存防爆铁律（2026-12-10 更新，覆盖上文常驻保活约定）

- **事故教训**：2026-12-07 至 12-10 主机连续 4 次全机 OOM（含误杀 `codeg-server` 及 28 分钟代码页缺页卡死），根因是 `wxdt-ide` 容器无内存上限，`cft-chrome(:9333)` 连续常驻 10 天累积 18+ 个未关闭 `mp.weixin.qq.com` 新标签页（单页涨至 1–5.2 GiB，合计 21.5–27.6 GiB），叠加 `wxdt-mp-keepalive.timer` WebSocket 超时漏 Tab 与 288 次无效密码自动重登（公众平台强制扫码，账号密码无法自动重登，`relogin.js` 无超时挂死）。
- **现行规则（常驻保活已停用，统一走 `wxdt-ide mp-browser` 按需用完即关，2026-12-11 已固化）**：
  1. `wxdt-mp-keepalive.timer` 与常驻 `cft-chrome` **已停用**，`wxdt-ide` 已在 `bin/wxdt-ide` 固化 `--hostname wxdt-ide --memory=6g --memory-swap=10g --oom-score-adj=300 --shm-size=512m`，且 `/tmp/cft`、`/tmp/pw-core`、`node`、`websocket` 已全部迁入持久卷 `/config/tools/`（重建容器自动恢复软链并清理陈旧 `SingletonLock`）。日常小程序编译、模拟器调试、出开发预览码**禁止启动 `cft-chrome`**。
  2. 仅在需要操作 `mp.weixin.qq.com`（提审、撤回替换审核版、核对线上版本卡、改合法域名/简介）时，使用 **`~/mycc/2-Projects/wechat-mp-env/bin/wxdt-ide mp-browser up`** 按需拉起（内置 `--renderer-process-limit=4 --js-flags=--max-old-space-size=1024 --disk-cache-size=104857600`，且就绪瞬间自动裁掉历史 Session Restore 残留标签页只留 1 页），截登录码请管理员扫码；可用 `wxdt-mp-keepalive --check-only` 只读验登录。
  3. **用完即关**：**当次提审或版本卡回读一完成，必须立即执行 `wxdt-ide mp-browser down` 优雅关闭释放内存**（若非 `--check-only` 调用 `wxdt-mp-keepalive` 遇到 `EXPIRED`，脚本也会自动执行 `mp-browser down`，不再跑无效密码重登）。
