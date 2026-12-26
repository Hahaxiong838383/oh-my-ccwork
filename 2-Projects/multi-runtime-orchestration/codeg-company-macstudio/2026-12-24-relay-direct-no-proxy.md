# 2026-12-24 公司 Mac Studio：Codeg 中继链路改为直连

## 现象
手机 Codeg Mesh 0.3.0 通过自建中继 `https://codeg-relay.hahaxiong.cc:8666`（飞牛2）访问公司 Mac Studio 上的 Codeg 很慢。

## 根因
- root runner `/Library/Application Support/Codeg-company-studio/runner.py` 给 codeg-server 注入 `HTTP(S)_PROXY=http://127.0.0.1:10808` 和 `ALL_PROXY=socks5://127.0.0.1:10808`。
- Xray 除私网外的公网流量全部发往美国 DMIT（`131.143.181.60:11443`），中继的控制 WebSocket 和数据 WebSocket 因此都绕「Mac → 美国 → 北京家中继」。
- 实测（Mac Studio 上）：
  - 到 DMIT 往返 186 ms；经代理到中继，TLS 1.2–2.6 s，单次请求往返 0.4–1.5 s。
  - 直连中继往返 24 ms，单次请求往返约 0.05 s。

## 处理（用户授权）
- 只在 `NO_PROXY`/`no_proxy` 末尾追加 `codeg-relay.hahaxiong.cc`，共 2 处。
- 原文件备份为 `runner.py.pre-relay-direct-20261224`（root 600）。runner SHA256 从 `ece3ed45d3ee5a4af7e05cc55267261e6b8ba4f54dd9caf4e801c5af485b447f` 变为 `0852364f0d3ec94098c1e61ea26b4951f806be1cdaf8adf012beeee81ba8d39b`。
- 用 `launchctl kickstart -k system/cc.codeg-company-studio` 重启。
- 不改 Xray，不改其他代理策略，模型和 API 流量照旧走代理。

## 验证
- 新 codeg-server 进程的 `NO_PROXY` 已包含该域名。
- codeg-server 只剩一条中继出站：`192.168.61.177 → 120.244.92.58:8666` 直连，已无 `127.0.0.1:10808`。
- 本地 `127.0.0.1:3080` 返回 200，Air 与组网客户端已重连。
- 用户手机实测确认「目前很快了」。

## 注意
- sudo 密码在 Vaultwarden「公司Mac Studio sudo 密码」；条目刚加入时需先 `vw sync`。
- 非 tty 下每次 `sudo -n` 都要重新认证，所以把操作写成一个 root 脚本，用一次 `sudo -S` 执行。
- 以后若重新部署 runner、回滚到旧备份或升级覆盖，必须保留这个 NO_PROXY 例外，否则中继会再次绕美国。
- 回滚：`sudo cp -p runner.py.pre-relay-direct-20261224 runner.py`，然后执行上面的 `kickstart -k`。
