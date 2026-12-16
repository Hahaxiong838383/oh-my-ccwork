# Mac mini 美国环境：headless mihomo TUN + DMIT 11448 → Proxy302 美国入口（2026-12-15）

> 状态：已部署、重启验证、fail-closed 验证、测速验证通过。
> 节点入站链接未改：Mac mini → DMIT `131.143.181.60:11448`（VLESS + REALITY + Vision）。  
> 当前出口：Proxy302 `128.241.44.8`（Los Angeles, CA, US，AS2914 NTT America）。

## 1. 最终拓扑

```
Mac mini（macOS 27.2.1，en0 192.168.61.66 / en1 10.9.1.54，静态）
  └─ mihomo TUN（utun6：198.18.0.1/30；DNS fake-IP 198.18.0.0/16）
       └─ VLESS REALITY → DMIT 131.143.181.60:11448
            └─ DMIT xray outbound: socks 192.210.144.218:3333（Proxy302 美国入口，Buffalo NY）
                 └─ 出口 128.241.44.8（Los Angeles / NTT）
```

- 服务：`/usr/local/bin/mihomo`（从 Clash Verge 的 `verge-mihomo` 提取，v1.19.33）；
  `/usr/local/etc/mihomo/config.yaml`（600 root）；`/Library/LaunchDaemons/local.mihomo.tun.plist`。
- 配置：`tun.auto-route=true`、`auto-detect-interface=true`、`dns-mode=hijack`、`stack=system`、`mtu=1500`；
  DoH `1.1.1.1`/`8.8.8.8` 走代理；`ipv6: false`。
- 默认路由 `1.1.1.1 → 198.18.0.1 via utun6`；系统 DNS `198.18.0.2`；`scutil --proxy` 全关。
- 管理直连：局域网/私网、Tailscale、EasyTier、UU 远程（进程/端点）、DMIT 节点；
  其余所有域名最终 `MATCH,US`（**Stripe/Claude 域名无直连例外**）。

## 2. DMIT → Proxy302 入口变更

| 时间 | 入口 | 结果 |
|---|---|---|
| 原 | `proxy.proxy302.com:2222`（HTTP，明文） | 慢且老 |
| 2026-12-15 上午 | `e4.proxy302.com:3333`（111.68.5.50，香港） | 出口 IP 已换新，但经 HK 绕路，实测 0.4–1.8 Mbps |
| 2026-12-15 16:08 | **`192.210.144.218:3333`（美国入口，Buffalo NY，57ms from LA）** | 出口不变，实测 26–50 Mbps |

- DMIT 配置：`/usr/local/etc/xray/config.json`，`proxy302` outbound 保持 `socks`，地址改 `192.210.144.218:3333`。
- 备份：`/usr/local/etc/xray/config.json.bak-proxy302-us-20261215-080845`。
- DMIT 未对 11448 限速：HTB 默认 `1:30` 1Gbit，无 11448 iptables/nft 规则，直连 Cloudflare 5MB 0.116s = 346 Mbps。
- Proxy302 客服说明：原 `e4` 单节点跨机计数缓存问题导致 ~55 KB/s，非套餐限速；换美国入口后恢复。

### 实测速度（2026-12-15）

| 路径 | 结果 |
|---|---|
| DMIT 直连 5MB | 0.116s，43.2 MB/s，约 346 Mbps |
| DMIT → e4 香港入口 5MB | 42.55s，约 0.94 Mbps |
| DMIT → 美国入口 5MB Cloudflare | 2.46s，约 16.3 Mbps |
| DMIT → 美国入口 10MB Cachefly | 1.67s，约 50.3 Mbps |
| home-studio → 11448 → 美国入口 10MB | 2.80–3.23s，26–28.5 Mbps |
| Mac mini（TUN）10MB | 2.67–3.05s，**26–31 Mbps** |
| Mac mini 改动前（e4）10MB | 71s，约 1.18 Mbps |
| 北京直连 `e3` 5MB | 30s 未完成，约 0.4 Mbps（未复现客服 10.64 Mbps） |

- 注意：`192.210.144.218` 是纽约 Buffalo，不是洛杉矶本地；它是美国境内折返，不是“LA 本地入口”。
- 若继续排障，先分来源测：DMIT 直连、DMIT→入口、home 直连入口、11448 节点、Mac mini TUN；不要直接归因 DMIT。

## 3. fail-closed（代理挂掉不直连）

- `/etc/pf.anchors/local.claudeguard`：物理网卡 `en0–en10` 出站默认 drop；
  仅放行 LAN/私网、Tailscale、EasyTier、UU 必要端点、DMIT `131.143.181.60:11448`。
- `/etc/pf.conf` 追加 anchor；备份 `/etc/pf.conf.bak-claudeguard-20261215`；
  `/Library/LaunchDaemons/local.00-pf-claudeguard.plist` + `/usr/local/sbin/claude-egress-guard-pf` 常驻。
- 模拟 mihomo 停止：`launchctl bootout system/local.mihomo.tun` 后，直连 `160.79.104.10:443` 与 `1.1.1.1:443` 均超时；
  LAN/Tailscale/EasyTier/SSH 仍正常；重启 mihomo 后出口恢复 `128.241.44.8`、Anthropic 401。
- **重要**：给 pf 加 `pass in` 允许 LAN/Tailscale 管理来源，否则 pf 只给 outbound 规则时入站 SSH 会超时（实坑）。
- 局限：这是阻断直连，不主动杀 Claude Code 进程；上游 hang 时连接会超时失败而非切换直连。不要手动 `pfctl -d`。

## 4. 美区环境一致化

- 时区 `America/Los_Angeles`、语言 `en-US`、locale `en_US`、`Country=US`（系统级 GlobalPreferences 也要设）。
- **时区会被 Location Services 自动拉回 Asia/Shanghai**：禁用位置服务；
  `LocationServicesEnabled=false` 写进两个 `com.apple.locationd` ByHost plist，并保证 `com.apple.timezone.auto Active=0`。
- 网络：手动 DNS 已清空；macOS 以太网/Wi-Fi IPv6 Off；DNS 与代理只走 TUN。
- 静态 IP 陷阱：en0/en1 当前都是 Manual Configuration；换 Wi-Fi/有线网络前需改 DHCP 或新网段 IP，
  否则 TUN 起不来。新 USB/网卡服务还需补 `setv6off` 与 pf block（en11+ 或新服务）。
- 主机名：ComputerName `Mac mini`，HostName/LocalHostName `mac-mini`。
- 度量：Inches/Fahrenheit/12h；没有改 Apple ID / App Store 地区（需账号密码）。

## 5. 输入法：Squirrel（鼠须管）

- 版本 1.1.2（`rime/squirrel`），安装到 `/Library/Input Methods/Squirrel.app`；
  Rime 默认方案改为 `luna_pinyin_simp`（`~/Library/Rime/default.custom.yaml`）。
- **macOS 27 实坑**：安装包的 postinstall 调用 `--enable-input-source` 显示已启用，但输入源不出现；
  手动把 `im.rime.inputmethod.Squirrel.Hans` 写入 `com.apple.inputsources` 的
  `AppleEnabledThirdPartyInputSources` 和 `com.apple.HIToolbox` 的 `AppleEnabledInputSources` 后，
  `Squirrel --select-input-source` 成功；**必须重启/重新登录**才启动 Squirrel 进程并生成 `~/Library/Rime`。
- 隐私：本地开源、无网络连接、关闭 Sparkle 自动更新（`SUEnableAutomaticChecks=0`），清理旧 Sogou 残留。
- 当前已选中为输入源；系统自带拼音保留作备用。

## 6. ccauth 结论（未部署）

- 下载阅读了飞牛 2 `ccauth.zip`：`body.js/headers.js/telemetry.js/scrub.js/cch.js/proxy.js`。
- 默认配置是 Linux VPS 画像（`Linux/x64/bash//home/vpsuser//vps-prod-01`、CC 2.1.88），
  与 Mac mini 官方 macOS 客户端不一致；会改 system 提示、路径、device_id、account_uuid、UA、遥测。
- `cch` 算法来自 CC 2.1.112，`verifyIncomingCch` 不匹配直接 400；当前 CLI 版本变化极易断。
- `event_logging` block 本身是项目自己 ticket3 的 P0 风险；单账号单机无需重签 cch。
- 结论：Mac mini + 固定美区出口 + 官方 CLI 场景不部署 ccauth；若以后仅需业务脱敏，应另做与当前协议兼容的透明网关。

## 7. 运维命令

```bash
# TUN / DNS / 出口
route -n get 1.1.1.1 | egrep 'gateway|interface'     # 198.18.0.1 / utun6
scutil --dns | head -5                                # nameserver 198.18.0.2
curl --noproxy '*' -sS https://ipinfo.io/json         # 128.241.44.8
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' https://api.anthropic.com/v1/models  # 401

# 服务与安全
sudo launchctl print system/local.mihomo.tun | grep -E 'state =|pid ='
sudo launchctl print system/local.00-pf-claudeguard | grep -E 'state =|pid ='
sudo pfctl -s info | grep Status
sudo pfctl -a local.claudeguard -s rules | tail -3
```

回滚：
- DMIT：恢复 `/usr/local/etc/xray/config.json.bak-proxy302-us-20261215-080845` 后重启 xray（会回到慢 e4，不建议）。
- Mac mini pf：先 `bootout` guard，恢复 `/etc/pf.conf` 备份（不要在生产常态下关闭）。
- 输入法：移除 `/Library/Input Methods/Squirrel.app`，清理 HIToolbox/inputsources 对应条目。
