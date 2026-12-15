# Mac mini 美国环境：headless mihomo TUN + Proxy302 美国入口

> 2026-12-15 实测通过。适用：Mac mini 固定美区出口、全系统 TUN、Claude/Stripe 走美国、无 GUI 远程维护。
> 详细项目记录：[vps-proxy/Mac-mini 美国环境](../../../../2-Projects/vps-proxy/2026-12-15-Mac-mini-US-TUN-Proxy302-入口.md)

## 拓扑与文件

- Mac mini（macOS 27.2.1）`/usr/local/bin/mihomo` v1.19.33，headless root LaunchDaemon
  `/Library/LaunchDaemons/local.mihomo.tun.plist`，配置 `/usr/local/etc/mihomo/config.yaml`。
- VLESS+REALITY → `131.143.181.60:11448`（DMIT，节点入站链接不改）；DMIT `xray.service` 的 `proxy302` outbound：
  `socks 192.210.144.218:3333`（Proxy302 美国入口，Buffalo NY）→ 出口 `128.241.44.8`（LA / NTT）。
- TUN：`stack: system`、`auto-route: true`、`auto-detect-interface: true`、`dns-mode: hijack`、
  fake-IP `198.18.0.0/16`、`ipv6: false`、DoH 经代理。默认 `MATCH,US`；仅管理流量（LAN/Tailscale/EasyTier/UU/DMIT）直连。
- fail-closed：`/etc/pf.anchors/local.claudeguard` + `local.00-pf-claudeguard` LaunchDaemon；
  物理 en0–en10 出站默认 drop，放行管理白名单与 DMIT 节点。**必须有入站 pass 规则**，否则 pf 开启后 LAN SSH 超时。
- Squirrel 1.1.2 输入法：`/Library/Input Methods/Squirrel.app`，`~/Library/Rime/default.custom.yaml` 设
  `luna_pinyin_simp`；关闭 Sparkle 自动更新。macOS 27 需手动写 `com.apple.inputsources`
  `AppleEnabledThirdPartyInputSources` 与 `com.apple.HIToolbox` `AppleEnabledInputSources` 后重启才生效。

## 必查命令

```bash
route -n get 1.1.1.1                                  # gateway 198.18.0.1, interface utun6
scutil --dns | head -5                                # 198.18.0.2
curl --noproxy '*' -sS https://ipinfo.io/json         # 128.241.44.8 / Los Angeles / US
curl --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' https://api.anthropic.com/v1/models  # 401
sudo pfctl -s info | grep Status                      # Enabled
sudo pfctl -a local.claudeguard -s rules | tail -3    # block drop out quick on en* ...
```

付款/Stripe 验证：用 `curl --noproxy '*' -w 'remote_ip=%{remote_ip}' https://checkout.stripe.com`，
`remote_ip` 应为 `198.18.x.x`（fake-IP）；mihomo controller `/connections` 应显示 `chains: US-DMIT → US`。
Stripe、Claude、3DS 域名都命中 `MATCH,US`，无直连例外。系统代理全关；iCloud Private Relay 未启用。

## Proxy302 入口排障

- 客服换 IP 后若速度只有 ~0.4–1.8 Mbps，先看入口解析：
  `e4.proxy302.com` / `proxy.proxy302.com` → `111.68.5.50`（香港 AS45753 Netsec）。
  此时 DMIT LA → HK → LA 三角，`curl` 5MB 常 40–60s；DMIT 直连仍是 300+ Mbps。
- 要求客服切美国入口：`192.210.144.218:3333`（实际 Buffalo NY，非 LA，RTT ~57ms）。
  DMIT 直连入口实测 16–50 Mbps，11448 节点 26–28.5 Mbps，Mac mini 26–31 Mbps。
- 不要误判 DMIT 限速：`tc class show` 查看 1:30 默认 1Gbit；`iptables-save | grep 11448` 为空。
- 客服推荐北京直连的 `e3`（`182.16.109.94`）本机实测仅 ~0.4 Mbps，未复现其 10.64 Mbps；以实机为准。
- 变更 DMIT outbound 前备份 `/usr/local/etc/xray/config.json`，`xray -test` 通过再 `systemctl restart xray.service`。

## Mac mini 环境一致性

- 系统级 `/Library/Preferences/.GlobalPreferences.plist` 的 `AppleLocale` 常仍是 `zh_CN`，要同时设
  系统级 + 用户级 `en_US`/`en-US`/`Country=US`。
- 时区自己回到 `Asia/Shanghai` 的根因是 Location Services：关闭并写 `LocationServicesEnabled=false`
  到 `com.apple.locationd` ByHost plists；否则重启会被 Asia 定位覆盖。
- 以太网/Wi-Fi 当前为手动静态 IP；**换网络必须先改 DHCP 或新网段 IP**，否则拿不到地址/TUN 起不来。
  新 USB/网卡服务还要 `setv6off` 并检查 pf block 是否覆盖其接口。
- pf 只阻断普通出站，不杀 Claude Code 进程；上游失败时连接超时失败，不会回退直连。

## ccauth

Mac mini 不部署 ccauth：默认改 system/path/device_id/account_uuid/UA/遥测，且默认画像为 Linux VPS（CC 2.1.88），
与 macOS 官方客户端不一致；`cch` 校验来自 CC 2.1.112，不匹配直接 400；event_logging block 是项目自身 P0 风险。
单账号单机应保持官方客户端原样 + 固定美区出口。
