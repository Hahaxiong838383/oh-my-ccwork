# 代理链路拓扑 · r.chenchuan.cc 永活 dest（2026-07-12）

> 无密钥/无 UUID。客户端参数在服务器 `/root/*-params.json` 与会话交付链接，**禁止**写入 git 或 `0-System` 明文密钥。  
> 三引擎共享记忆：`0-System/RECENT_EVENTS.md`、`0-System/memory-items.md` → `[project/代理-vps-proxy]`。

## 目标

把 Reality 的 **dest/SNI** 从会 502 的业务站 `my.chenchuan.cc` 解耦到 **CF 永活静态域** `r.chenchuan.cc`，并在丽萨 / ZGO 上**只新增**链路，不改旧 inbound。

## CF 永活静态域

| 项 | 值 |
|----|-----|
| 域名 | `r.chenchuan.cc` |
| 托管 | Cloudflare Pages 项目 `reality-static-ok` |
| DNS | CNAME `r` → `reality-static-ok.pages.dev`，**小橙云** |
| 内容 | 静态页 `ok`（HTTPS 200） |
| 证书 | 区级 `*.chenchuan.cc` |

业务站 `my.chenchuan.cc` 继续独立发版；其 502 **alone 通常不杀 Reality**（TLS 握手层仍可成功），但 dest 绑业务站会带来误判与偶发风险，故不再作 dest。

## 2026-09-11 变更（限速 + admin + home-studio 直连）

- 非 admin 通道（`443/10086/5443/6443/7443/8446/8447/9443`）共享 **5Mbps** HTB（脚本仍由 `dmit-limited-4mbit.service` 开机执行，2026-09-14 由 1Mbps 上调）：回国 **sport** + 中转去 ZGO `38.49.38.237:{8447,443}` + 中转去丽萨 `154.44.3.170:{8446,8444,8445}`。**Alex 专用** `gost-alex-lisa` `:11444 → 丽萨:11444` dest `r.chenchuan.cc`，独立 HTB `1:20` **10Mbps**（回国 sport + 落地 dport）。**不限**：SSH 22、admin 丽萨 `:11443`、admin ZGO `:11447`、菲律宾 `:8448`。u32 只匹配 IPv4 包；`ss` 里的 `[::ffff:x.x.x.x]` 是 IPv4 客户在双栈套接字上的显示，网上仍走 IPv4。真 IPv6 客户才会绕过（现网 0 条）。
- 2026-09-11：DMIT `gost.service` `:8443 → 丽萨:8443` 已停用下线（备份 `/root/backup-gost-8443/`）。落地丽萨 `:8443` inbound 未动。
- admin ZGO 新 inbound `:11447` dest `r.chenchuan.cc`（新 UUID/密钥）；DMIT `gost-admin-zgo` `:11447 → 38.49.38.237:11447`。参数 `/root/zgo-admin-r-chenchuan-params.json`。
- admin 丽萨新 inbound `:11443` dest `r.chenchuan.cc`（新 UUID/密钥）；DMIT `gost-admin-lisa` `:11443 → 154.44.3.170:11443`。参数 `/root/lisa-admin-r-chenchuan-params.json`。
- home-studio Xray：原 DMIT→丽萨规则改 balancer `lisa-direct-then-dmit`（直连 `美宅-Claude-GPT_mychenchuan`，fallback `新美宅-Claude-GPT`）；原 DMIT→ZGO 改 `zgo-direct-then-dmit`（直连 `Gemini专用-US2-VLESS-Reality-IP`，fallback `DMIT-Gemini-vps-chenchuan`）。备份 `config.json.bak-direct-fallback-20260911-101229`。

## 中转 DMIT（`lax-relay` / `64.186.235.107` / fqzz）


- 非 admin 通道（`443/10086/5443/6443/7443/8446/8447/9443`）共享 **5Mbps** HTB（脚本仍由 `dmit-limited-4mbit.service` 开机执行，2026-09-14 由 1Mbps 上调）：回国 **sport** + 中转去 ZGO `38.49.38.237:{8447,443}` + 中转去丽萨 `154.44.3.170:{8446,8444,8445}`。**Alex 专用** `gost-alex-lisa` `:11444 → 丽萨:11444` dest `r.chenchuan.cc`，独立 HTB `1:20` **10Mbps**（回国 sport + 落地 dport）。**不限**：SSH 22、admin 丽萨 `:11443`、admin ZGO `:11447`、菲律宾 `:8448`。u32 只匹配 IPv4 包；`ss` 里的 `[::ffff:x.x.x.x]` 是 IPv4 客户在双栈套接字上的显示，网上仍走 IPv4。真 IPv6 客户才会绕过（现网 0 条）。
- 2026-09-11：DMIT `gost.service` `:8443 → 丽萨:8443` 已停用下线（备份 `/root/backup-gost-8443/`）。落地丽萨 `:8443` inbound 未动。
- admin ZGO 新 inbound `:11447` dest `r.chenchuan.cc`（新 UUID/密钥）；DMIT `gost-admin-zgo` `:11447 → 38.49.38.237:11447`。参数 `/root/zgo-admin-r-chenchuan-params.json`。
- admin 丽萨新 inbound `:11443` dest `r.chenchuan.cc`（新 UUID/密钥）；DMIT `gost-admin-lisa` `:11443 → 154.44.3.170:11443`。参数 `/root/lisa-admin-r-chenchuan-params.json`。
- home-studio Xray：`lisa-direct-then-dmit` 自 2026-10-12 起主用 admin `131.143.181.60:11443`（`admin-LISA-DMIT-11443`），探测失败才切 ZGO `38.49.38.237:11445` → 丽萨 `:11443`（`admin-LISA-via-ZGO-11445`，不进 Alex 10Mbps）。`zgo-direct-then-dmit`（Gemini/GitHub）未改。备份 `config.json.bak-admin-dmit-zgo-20261012-152256`。

## 中转 DMIT（`lax-relay` / `131.143.181.60` / fqzz）

2026-10-05 工单更换 IPv4：旧地址 `64.186.235.107` 已被中国防火墙封锁，不再使用。IPv6 未变。vless/vmess 只改服务器地址，端口和密钥不变。`alex.chenchuan.cc` 仍指向 ZGO，不要改成这个新 IP。

既有 gost（勿删）：`gost-lisa2` 7443、`gost-lisa3` 5443、`gost-usvps2` 6443、`gost-us-vps` 等。`gost.service` `:8443` 已下线。

| 新增 unit | 监听 | 目标 |
|-----------|------|------|
| `gost-lisa-r` | `:8446` | 丽萨 `154.44.3.170:8446` |
| `gost-zgo-r` | `:8447` | ZGO `38.49.38.237:8447` |
| `gost-ph-r` | `:8448` | 菲律宾 Makati `61.245.11.252:443` |
| `gost-admin-lisa` | `:11443` | 丽萨 `154.44.3.170:11443`（admin，不限速） |
| `gost-admin-zgo` | `:11447` | ZGO `38.49.38.237:11447`（admin，不限速） |
| `gost-alex-lisa` | `:11444` | 丽萨 `154.44.3.170:11444`（Alex 专用，独立 10Mbps） |
| `gost-alex-lisa` | `:11444` | 丽萨 `154.44.3.170:11444`（Alex 专用，独立 10Mbps；国内 IPv4 现不可达） |

2026-10-03 国内入口改到 ZGO：`gemini-special` `38.49.38.237` 上同名 `gost-alex-lisa`，`:11444 → 154.44.3.170:11444`，ens3 class `1:20` 独立 10Mbps。客户端地址用灰云 `alex.chenchuan.cc`（A 记录直连 ZGO，不橙云）。丽萨 Reality 仍是原来的 Alex inbound，没有新 UUID。

2026-10-12 home-studio 兜底：ZGO `gost-admin-lisa-via-zgo` `:11445 → 154.44.3.170:11443`，走默认不限速类，不进 Alex 的 `1:20`。只给 home-studio 的 `lisa-direct-then-dmit` 当备用。

2026-11-03 **仅 home-studio 本机**（`/usr/local/etc/xray/config.json`，不进 git、禁止同步到公司 Mac Studio / Air / 电视 / 其他设备）：Anthropic、OpenAI、GitHub、Google、Gmail，以及同一条冲突规则里的 YouTube、Gemini，强制走 `lisa-direct-then-dmit`（主用 `admin-LISA-DMIT-11443`，失败再走 `admin-LISA-via-ZGO-11445`）。公司 Mac Studio 仍是单独的固定路由，不要套用这次改动。备份 `config.json.bak-lisa-domains-20261103-213038`。

## 落地丽萨（`lisa` / `154.44.3.170`，SSH 端口见本地 RTF）

| 端口 | dest / SNI | 状态 |
|------|------------|------|
| 8443 | microsoft | 旧，保留 |
| 8444 | my.chenchuan.cc | 旧，保留 |
| 8445 | api.hahaxiong.top | 旧，保留 |
| **8446** | **r.chenchuan.cc** | **2026-07-12 新增** |
| **11443** | **r.chenchuan.cc** | **admin，不限速** |
| **11444** | **r.chenchuan.cc** | **Alex 专用，DMIT 独立 10Mbps** |

参数指针：`/root/r-chenchuan-link-params.json`（服务器本地）。

## 落地 ZGO / us-vps2（`38.49.38.237`，hostname `gemini-special`，x-ui）

| 端口 | 说明 | 状态 |
|------|------|------|
| 443 | VLESS Reality（旧 dest 可能仍为 my.chenchuan.cc） | 旧，保留 |
| 10086 | VMess WS | 旧，保留 |
| **8447** | VLESS Reality **r.chenchuan.cc** | **2026-07-12 新增** |

- SSH：本机 `Host us-vps2` / `~/.ssh/us_vps2_rsa`（`zgo 服务器私钥.rtf` 可能与 authorized_keys 不一致）。
- 参数指针：`/root/zgo-r-chenchuan-params.json`。
- 性能：BBR+fq 已开；`/etc/sysctl.d/99-tcp-buffers.conf` 将 TCP 缓冲上限调至 **16MB**，`tcp_fastopen=3`。2G 内存不建议再上 64MB+。

## 客户端怎么走

```
手机/电脑
  → DMIT 131.143.181.60:<8446|8447|8448>
  → 丽萨:8446、ZGO:8447 或菲律宾:443
  → Reality dest TLS: r.chenchuan.cc
  → 出口：住宅(丽萨) / 美国机房(ZGO) / 菲律宾机房(Makati)
```

| 场景 | 建议 |
|------|------|
| ChatGPT / Claude / 需住宅 | DMIT **:8446** → 丽萨 |
| 速度 / Gemini / 机房即可 | DMIT **:8447** → ZGO |
| 菲律宾出口 / 独立测试 | DMIT **:8448** → 菲律宾 Makati |

导入链接以会话交付为准；重建时从对应服务器 params 生成。

## 排障要点

1. 多条订阅节点若都指向同一 DMIT IP，入口抖动会表现为「所有链接都挂」。
2. Reality 客户端**不需要**浏览器能打开 SNI 域名。
3. dest 应用永活静态域；业务站 502 ≠ 必然代理挂。
4. DMIT 面板强制重启日志像硬切（无优雅 shutdown 序列），属正常。

## 落地菲律宾（`ph-makati` / `61.245.11.252`，Makati AS19970）

> 2026-07-24 补完：xray bare core（非 3x-ui）+ systemd + healthcheck。

| 端口 | 协议 | dest / SNI | 状态 |
|------|------|------------|------|
| **443** | VLESS Reality Vision | **r.chenchuan.cc** | 已验收 E2E |
| **10086** | VMess WS | path 见服务器 params | 已验收 E2E |

- 参数指针：服务器 `/root/ph-vps-proxy-params.json`；本机密钥目录 `Documents/陈川个人站/自建 vps 密钥/菲律宾-vps-proxy-params.env`（不进 git）。
- DMIT 中转：`gost-ph-r.service`，监听 `131.143.181.60:8448`，转发到菲律宾 `:443`；`Restart=always`，随系统启动。
- 客户端导入：DMIT 中转 VLESS 链接保存在本机密钥 env 的 `VLESS_DMIT_LINK`，不写入 `~/xray/config.json`，不新增本地监听端口。
- 性能：BBR+fq、`tcp_fastopen=3`、16MB buffer、1G swap、healthcheck 每 2min、`Restart=always`。
- 2026-08-04 优化：修正网卡实际 qdisc 从 `pfifo_fast` 为 `fq`，由 `proxy-fq-qdisc.service` 开机持久化；TCP keepalive 调为 `120/30/4`；healthcheck 增加配置校验、dest TLS 与本地 Reality TLS 闭环。
- 2026-08-04 验收：使用临时 Xray 客户端验证 `VLESS_DMIT_LINK`，出口确认为菲律宾公网，OpenAI 返回预期 401；此前压力测试 Cloudflare 20/20 成功，5MB 下载约 1.37–1.42 MB/s（约 11 Mbps）。
- 备注：Reality **不要**对 inbound 开 `sockopt.tcpFastOpen`（曾导致握手 incomplete）；dest 优先用永活静态域 `r.chenchuan.cc`，勿绑业务站。

## 相关路径

- 项目：`2-Projects/vps-proxy/`
- 本机 xray 配置（分流规则）：`~/xray/config.json`（本地，非本仓）
- 共享记忆：`0-System/memory-items.md` → `[project/代理-vps-proxy]`

## 2026-10-03 · 国内 IPv4 回程异常后的恢复路径

国内多个出口连 DMIT `64.186.235.107` 和丽萨 `154.44.3.170` 的 IPv4 TCP 超时。DMIT 收到 SYN 并发出 SYN-ACK，但收不到最终 ACK；外部出口可完整连接，原 VLESS 参数经其他可达入口仍能得到 OpenAI 401 与正确丽萨出口。不能只凭此判定是哪家运营商或哪条过滤规则丢包，也不要通过重启节点、轮换密钥掩盖路径问题。

| 客户端 | 当前入口 | 丽萨出口链路 |
|--------|----------|--------------|
| Air Xray 的 `admin-dmit-LISA-不限速` | DMIT IPv6 `2605:52c0:2:c1a:e896:25ff:fe53:fea7:11443` | DMIT → 丽萨 `:11443` |
| Air v2rayN 的 `admin-LISA-ZGO-12443` | ZGO IPv4 `38.49.38.237:12443`，兼容无 IPv6 网络 | ZGO → 丽萨 `:11443` |
| Air Xray 的 `新美宅-Claude-GPT` | DMIT IPv6 `:7443` | DMIT → 丽萨 `:8444` |
| home-studio 的 `lisa-direct-then-dmit`（历史标签名沿用） | 主用 DMIT IPv6 `:7443`，备用 ZGO IPv4 `38.49.38.237:12444`，两者探测均失败才直连 ZGO `:443` | 前两路到丽萨 `:8444`，最后一路出口是 ZGO |
| Mini 的 `admin-dmit-LISA-不限速` | ZGO IPv4 `:12443` | ZGO → 丽萨 `:11443` |
| Mini 的 `新美宅-Claude-GPT` | ZGO IPv4 `:12444` | ZGO → 丽萨 `:8444` |

ZGO 上两个持久 systemd 服务 `zgo-lisa-admin-relay.service`、`zgo-lisa-legacy-relay.service` 使用 `socat` 裸 TCP 转发，分别监听 `:12443→154.44.3.170:11443`、`:12444→154.44.3.170:8444`；Reality 鉴权仍在丽萨端完成，转发端不保存节点密钥。服务以 `DynamicUser` 运行，已 enabled、active。**不经过 RackNerd**。Mini 和 dev198 的 DMIT→ZGO 旧 IPv4 出站也改为已有直连 ZGO 的 `:443`/`:11447`（保留原 VLESS 凭据与规则标签）；dev198 不配置丽萨出站。

home-studio 的旧 `lisa-direct-then-dmit` 标签保留，以免改动三条现有业务规则。Xray 本机 `127.0.0.1:14990` 开启 RoutingService；三个仅监听 `127.0.0.1` 的 SOCKS 探针口 `:14881/:14882/:14883` 分别直测 DMIT IPv6→丽萨、ZGO→丽萨、直连 ZGO。`lisa-failover-controller.timer` 每 30 秒调用 `lisa-failover-controller.service`，对 `http://cp.cloudflare.com/generate_204` 做 HTTP 204 探测：主链**连续两次失败**才选次链，两条丽萨链均连续两次失败才选直连 ZGO；恢复时需连续两次成功，优先回主链。切换通过 Xray API `bo` 覆盖选择，无需重启 Xray；状态保存在 `/var/lib/xray-lisa-failover/state.json`（root 600，只有健康状态与标签，无密钥）。Xray 刚启动时默认主链，不会因探测结果尚未生成而提前落入 ZGO。已有 TCP 连接不会迁移。

控制器源文件：本目录 `lisa-failover-controller.py`、`lisa-failover-controller.service`、`lisa-failover-controller.timer`；home-studio 分别部署在 `/usr/local/sbin/xray-lisa-failover`、`/etc/systemd/system/`。`burstObservatory` 原有的 30 秒/双样本探测继续服务其它均衡器，**不决定丽萨三级路由**。隔离 API 实测默认/主断/双断/主恢复，实际出站依次为 `新美宅-Claude-GPT`/丽萨、`美宅-Claude-GPT_mychenchuan`/丽萨、`Gemini专用-US2-VLESS-Reality-IP`/ZGO、再回主链；每步 OpenAI 无凭据请求均为 401。

验收：Air、Mini、home-studio 的 OpenAI 无凭据请求均为预期 401，Air/home-studio 出口验证为丽萨；ZGO IPv4 `:12443` 已用原 VLESS 凭据验出 401 和丽萨出口。dev198 两条 ZGO 出站用隔离 SOCKS 分别验出 401。v2rayN 仅验数据库完整性与同凭据临时 Xray 闭环，未同时启动其 GUI/TUN，以免和常驻 Xray 抢系统代理。Air `typesafe.ai` 为 200、Gemini 模型列表为预期 403、个人 CPA 未认证模型列表为预期 401。`console.typesafe.ai` 当次返回 403，是站点层响应，**不能**据此声称注册流程已成功。

回滚须**先恢复客户端配置，再停 ZGO 转发服务**，否则 Mini/home-studio 会立刻断线：

- Air：`~/xray/config.json.bak-dmit-ipv6-20261003-003557`；v2rayN 变更前备份 `~/Library/Application Support/v2rayN/guiConfigs/guiNDB.db.bak-dmit-ipv6-20261003-003712`，改用 ZGO 前备份 `guiNDB.db.bak-lisa-zgo-20261003-005947`。
- Mini：`~/xray/config.json.bak-zgo-lisa-20261003-004539`（丽萨出站改动前）及 `config.json.bak-zgo-direct-20261003-005450`（ZGO 出站改动前）。
- home-studio：回退前先 `systemctl disable --now lisa-failover-controller.timer`，再恢复 `/usr/local/etc/xray/config.json.bak-three-tier-20261003-011300`（两层，ZGO→丽萨主用、DMIT IPv6 备用）并重启 xray。`config.json.bak-lisa-api-controller-20261003-012702` 仅供对照，它保留的旧 loopback 方案在刚启动时会过早直连 ZGO，不建议作为运行回滚点。若要完全拆除 ZGO 新入口，须恢复更早的 `config.json.bak-lisa-v6-zgo-20261003-005020` 或另行改路由。dev198：`~/.config/xray/config.json.bak-zgo-direct-20261003-005525`。
- ZGO：客户端回退后执行 `systemctl disable --now zgo-lisa-admin-relay.service zgo-lisa-legacy-relay.service` 关闭两个新公网监听口。旧 DMIT `:8443` 已停用，不应作为回滚目标。

## 2026-10-08 · Air 分流更新

上节的 Air Xray `admin-dmit-LISA-不限速` 行仅记录 10-03 当时入口；10-08 起，原引用该标签的 4 条业务规则改走新出站 `admin-LISA-DMIT-11443`，入口 `131.143.181.60:11443`，仍由丽萨出网。旧出站保留但路由引用为 0。涉及 Proton、OpenAI/ChatGPT/Anthropic、后序 Google 规则及 TypeSafe；前序 Google 大规则优先于后序丽萨规则。回滚备份为 `~/xray/config.json.bak-admin-lisa-switch-20261008-075307`。

同日当前 Wi-Fi 无全局 IPv6，原 `admin-dmit-ZGO-不限速` 的 DMIT IPv6 入口不可达。只把该出站的入口地址换为 ZGO IPv4 `38.49.38.237:11447`，端口、Reality 参数和路由规则均未改；标签沿用旧名，但物理路径已不经过 DMIT。Google、Accounts、Gemini、Notion 经此入口恢复 200，Google API 无凭据返回预期 403；OpenAI 经新丽萨出站无凭据 401，TypeSafe 200，个人 CPA 仍 Xray `direct`、无凭据 401。回滚备份为 `~/xray/config.json.bak-google-zgo-direct-20261008-080057`。两次修改均已通过 `xray run -test` 并重载 `com.xray.proxy`；原始配置和凭据不入 Git。

## 2026-12-12 · 丽萨 US 退役前无缝接管（DMIT + ZGO 双机解耦）与德国 DE-FRA-01 停用清理

丽萨 US（`154.44.3.170`）即将到期不续；为保证所有客户端已有节点链接**一字不改**，在到期前从丽萨完整提取 `/usr/local/etc/xray/config.json`（含原始 Reality `privateKey`/UUID/shortId，备份保存在 home-studio `~/.local/share/vps-proxy/lisa-us-xray-config.bak-20261212.json`，600 权限，不入 Git），按「轮流切换、始终保留至少一条已验证链路」顺序完成双机解耦接管：

| 机器 | 新建独立服务与配置 | 接管端口（原丽萨源口） | 停用的旧转发 unit | 实际出口 |
|---|---|---|---|---|
| **ZGO** (`38.49.38.237`) | `xray-zgo-lisa-takeover.service`<br>`/usr/local/etc/xray-zgo-lisa-takeover/config.json` (600) | `:12443`(←11443)、`:11445`(←11443)、`:12444`(←8444)、`:11444`(←11444) | `zgo-lisa-admin-relay`、`zgo-lisa-legacy-relay`、`gost-admin-lisa-via-zgo`、`gost-alex-lisa` | ZGO IPv4 `38.49.38.237`（`UseIPv4` + 封禁私网） |
| **DMIT** (`131.143.181.60`) | `xray-dmit-lisa-takeover.service`<br>`/usr/local/etc/xray-dmit-lisa-takeover/config.json` (600) | `:11443`(←11443)、`:7443`(←8444)、`:8446`(←8446)、`:11444`(←11444)、`:5443`(←8445) | `gost-admin-lisa`、`gost-lisa2`、`gost-lisa-r`、`gost-alex-lisa`、`gost-lisa3` | DMIT IPv4 `131.143.181.60`（双栈入站 + `UseIPv4` 出站 + 封禁私网） |

- **命名漂移提示**：各客户端里的 `admin-LISA-DMIT-11443`、`admin-ZGO-LISA-12443`、`cf-lisa`、`lisa-direct-then-dmit` 等历史标签保持不变，但实际出口已分别变为 **DMIT `131.143.181.60`** 与 **ZGO `38.49.38.237`**，不再经过 `154.44.3.170`（实测丽萨 US 活跃代理连接数已清零）。
- **必须硬锁纯 IPv4 原因（`ForceIPv4` + `sendThrough` + 封 `::/0`）**：当日实测两处坑：①DMIT IPv6 访问 `grok.com` 返回 `403`（IPv4 `200`）；②Xray `freedom` 的 **`UseIPv4` 在遇到纯 AAAA 域名（如 `ipv6.ping0.cc`、`api6.ipify.org`）时会静默回退走系统 IPv6**，且不拦字面 IPv6。现已把 DMIT `xray-dmit-lisa-takeover`（`:11443/:7443/:8446/:11444/:5443`）和 `xray-dmit-direct`（`:11449`）统一加固为 `freedom.domainStrategy=ForceIPv4` + `sendThrough=131.143.181.60` + `routing.rules` 拦截 `::/0`，同时保持双栈入站不受影响（已验 DMIT IPv6 `:7443` 接入仍正常且仅从 IPv4 `131.143.181.60` 出站，`ipv6.ping0.cc` / `api6.ipify.org` / 字面 IPv6 全部拦截）。
- **home-studio 与德国 `DE-FRA-01`（`82.139.235.204`）退场**：先将 home-studio `/usr/local/etc/xray/config.json` 中第 3 条规则（23 个 Claude/SSO/支付/KYC 域名）从 `DE-FRA-01-Claude` 改为 `balancerTag: admin-lisa-primary-backup` 并移除 `DE-FRA-01-Claude` 出站（回滚备份 `config.json.bak-remove-de-fra-20261212`），验证通过后登录 `82.139.235.204:64380` 停用并清理 `xray.service`、`xray-watchdog.timer/service`、`/usr/local/etc/xray`、`/root/xray-de`、`/usr/local/bin/xray*` 及 UFW 443 放行。
- **Hostinger + Proxy302 口径更新**：川哥确认 Hostinger 经 Proxy302 访问 Claude 同样触发 KYC，仅租用 1 个月，到期后不再续用（本次未提前关停）。
- **验收**：ZGO 4 口隔离 E2E 出口全为 `38.49.38.237`（OpenAI/Anthropic 401）；DMIT 5 路 IPv4 + 2 路 IPv6 隔离 E2E 出口全为 `131.143.181.60`（Anthropic 401）；home-studio `127.0.0.1:10808` 出口 `131.143.181.60`（Anthropic/OpenAI 401、ChatGPT/Grok/GitHub/Stripe 200、Google Accounts 302、Baidu `direct` 200）；公司 Mac Studio 与 MacBook Air 的 `company-lisa-failover` 均 `status=OK`、`dmit/zgo/home` 三路探针全绿，Studio 实测出口 `131.143.181.60`。
- **回滚（丽萨 US 到期前）**：停 `xray-dmit-lisa-takeover.service` / `xray-zgo-lisa-takeover.service` 并重新 `enable --now` 对应旧 `gost`/`socat` 转发 unit 即可。

## 2026-12-27 · 阿里云日本（`aliyun-jp` / `47.74.43.55`）独立 Xray 日本出口节点（IPv4 + IPv6 兼容）

- **落地机**：`aliyun-jp`（`47.74.43.55:52022`，阿里云国际东京 SWAS `3792460f545041cb9e61993d81919242`，2C / 894MiB RAM + 2G swap / BBR+fq / 200Mbps）。阿里云 SWAS 本身**无原生公网 IPv6**（元数据实测仅私有 IPv4 + 公网 NAT IPv4），因此采用「本机直连 IPv4/域名 + DMIT 原生 IPv6 透传」双入口，出口恒为东京 `47.74.43.55`（`AS45102`）：
  - **独立服务**：`xray-jp-exit.service`（`/usr/local/bin/xray` 26.3.27，配置 `/usr/local/etc/xray-jp-exit/config.json` 0600，`DynamicUser=yes`、`MemoryMax=96M`、`GOMEMLIMIT=64MiB`，监听 `*:24443` VLESS+REALITY+Vision，dest/SNI `r.chenchuan.cc`，`freedom` `ForceIPv4` + 封禁私网/IPv6）。
  - **SWAS 防火墙**：新增 TCP `24443` 放行规则（`FirewallId=c17a0870f3364b5f97953fa32795f244`，remark `xray-jp-reality-24443`）。
  - **域名直连（IPv4 + 蜂窝 NAT64/DNS64）**：AliDNS（`hahaxiong.cc`，profile `cc-remote`）新增 `jp-xray.hahaxiong.cc` `A -> 47.74.43.55`（RecordId `2137128227507504128`）；不挂 AAAA 避免双栈客户端默认绕美。
  - **原生 IPv6 入口**：DMIT（`131.143.181.60` / `2605:52c0:2:c1a:e896:25ff:fe53:fea7`）新增 `gost-jp-r.service`（`*:24443 -> 47.74.43.55:24443`），与日本本机共用同一套 Reality 认证参数。
- **参数与链接指针**（无密钥入 Git）：远端 `/root/aliyun-jp-xray-params.json`（0600）；本机 `~/.local/share/vps-proxy/aliyun-jp-xray-params.json` 与 `~/.local/share/vps-proxy/aliyun-jp-xray-links.txt`（0600）。
- **零扰动与验收**：部署前后 `aliyun-jp` 原有 `jp-nas-fast`(PID `3377935`)、`rack-jp-hy2`(PID `3377909`)、`rack-jp-relay`(PID `3377933`)、`ssh`(PID `3377860`) 全部零重启零变化，`xray-jp-exit` 实占约 19.5 MiB 内存；由交付 URI 反向解析构造隔离客户端实测：`jp-xray.hahaxiong.cc:24443`、`47.74.43.55:24443`、`[2605:52c0:2:c1a:e896:25ff:fe53:fea7]:24443` 三条链接出口均为 `47.74.43.55`（Tokyo/JP），OpenAI/Anthropic `401`、ChatGPT/GitHub/YouTube `200`、IANA 正文有效、1 MiB 载荷 1,048,576 字节精确通过；错误 UUID 负例拦截（rc=35，空正文）。
- **回滚**：日本机 `systemctl disable --now xray-jp-exit.service` + 删 SWAS 规则 `c17a0870f3364b5f97953fa32795f244`；DMIT `systemctl disable --now gost-jp-r.service`；AliDNS 删 `jp-xray.hahaxiong.cc`。

## 2026-12-28 · DMIT Reality 回落 Cloudflare 偷跑止血（SNI 闸门 + 回落限速）、僵尸口清理与 TC IPv6 补齐

- **根因定位**：DMIT（`131.143.181.60`）月流量意外耗尽并非 `tc` 限速失效（`dmit-limited-4mbit.service` 持续生效，`1:10` 5Mbps / `1:20` Alex 10Mbps 均正常工作），而是**未认证 Reality 回落被公网当成 Cloudflare ProxyIP 白嫖**：
  - `r.chenchuan.cc` / `api.hahaxiong.top` 经小橙云 Cloudflare 托管，陌生连接向 DMIT `:11449`（`xray-dmit-direct`，属 `1:30` 不限速类；唯一合法用户为家里 `maxtkf-server`）与已无客户端的 `:5443`（`dmit-takeover-lisa3-5443`）发送无 SNI 或自带 CF Worker SNI，触发 Xray 原生回落直连 Cloudflare IPv6（绕过 `outbounds.ForceIPv4` 与仅匹配 IPv4 的 `tc`）。
  - 12-26 重启后仅 2.5 天即消耗约 40.17 GB IPv6（双向 ~80 GB，占 `eth0` 总量 110.4 GB 的 ~73%）；抓取到 56 条活跃 Cloudflare IPv6 偷跑连接（`:11449` 31 条 + `:5443` 25 条），实时 IPv6 入站增量达 `1.09 MB / 10s`。
  - **关键实测教训**：仅加单连接 `limitFallbackUpload`/`limitFallbackDownload`（4 KB 后 1 KB/s）不足以归零——因 `:11449` 已进入公网 ProxyIP 采集列表，27 条并发白嫖连接叠加后每 10s 仍偷跑 ~490 KB（~4.2 GB/天）且内核 Recv-Q 积压 4.35 MB。
- **双保险根治（零改客户端、零新增进程、认证流量零降速）**：
  - 在三台 VPS 共 5 个 Xray 实例内统一加装 **`127.0.0.1` 回环 `dokodemo-door` TLS SNI 闸门**（`address: 127.0.0.2:443`，`sniffing: tls`，`routeOnly: false`）+ **`limitFallbackUpload`/`limitFallbackDownload`**（`afterBytes: 4096, bytesPerSec: 1024, burstBytesPerSec: 1024`）：Reality `dest` 指向本机回环闸门，`routing.rules` 顶部仅放行精确 `full:r.chenchuan.cc`（及老入口 `full:my.chenchuan.cc`）走 `direct`（`ForceIPv4`），其余任何 SNI / 无 SNI 直接 `blackhole` 毫秒级掐断；合法客户端认证在握手阶段完成，完全不走回落分支，速度零影响。
  - **覆盖范围**：DMIT `xray-dmit-direct`（`:11449 → 127.0.0.1:18449`）、`xray-dmit-lisa-takeover`（`:11443/:8446/:11444 → 18443`、`:7443 → 18444`）、`xray`（`:11448 → 18448`）；ZGO `xray-zgo-lisa-takeover`（`:12443/:11445/:11444 → 18443`、`:12444 → 18444`）；阿里云日本 `xray-jp-exit`（`:24443 → 18443`）。
- **僵尸口清理与 TC IPv6 补齐（DMIT）**：
  - 从 `xray-dmit-lisa-takeover` 移除 24h 零认证连接的 `:5443`；`disable --now` 死链 `gost-us-vps.service`（`:443/:9443/:10086`）与不可达的 `gost-ph-r.service`（`:8448`）。
  - 更新 `/usr/local/sbin/dmit-limited-4mbit.sh`：清理已退役丽萨 `154.44.3.170` 规则，保留 IPv4 限速（11 条）并新增 `protocol ipv6 prio 2 u32 match ip6 sport` 限速（9 条）。
- **验收**：DMIT 发往 Cloudflare 的 IPv6 活跃偷跑连接 `56 → 27 → 0`，10s IPv6 入站增量 `1.09 MB → 305 KB → 26.3 KB`（降幅 >97%），`:11449` 活跃连接仅剩自家 `maxtkf-server`；各口伪装探测 `r.chenchuan.cc` 保持 `200 ok`，伪造 CF SNI（`speed.cloudflare.com`）17 ms 即 `SSL_ERROR_SYSCALL` 掐断；`home-studio`（`:11443`，1 MiB `290 KB/s`）、`maxtkf-server`（`:11449`，1 MiB `298 KB/s`）、公司 `Mac Studio`（三路全绿，1 MiB `512 KB/s`）、`MacBook Air`（三路全绿）、ZGO（`38.49.38.237`，1 MiB `239 KB/s`）及阿里云日本（`47.74.43.55`，1 MiB `881 KB/s`，原服务 PID 零变化）全部实测通过。
- **回滚**：三机原配置均保留 `*.bak-before-antifallback-20261228`（0600），DMIT TC 脚本备份 `/usr/local/sbin/dmit-limited-4mbit.sh.bak-20261228`。
