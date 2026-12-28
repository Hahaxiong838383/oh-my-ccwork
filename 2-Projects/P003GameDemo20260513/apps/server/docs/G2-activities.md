# G2 活动接口候选 v1 · 会议 000002

供刘子贤和服务端对齐。按 v1、v1.1、v1.2 和 v1.3，开发 12/29–31，保留 1/4–6 三天联测。以下字段细节、预算、原语格式和错误码均为候选。尚未核验客户端的六包内容、隔离 HTTPS 地址、候选构建及白名单。开发机 v582 不代表已登记。无线上投放。

## 客户端接入

相对产品同源 HTTPS，不跟重定向。每次均带现有设备 Authorization Bearer，禁止在 URL 放凭据。服务端从凭据取 SN，拒收请求体 SN。JSON 严格校验，无扩展字段，时间为 UTC 毫秒。ID 为 1–96 位英数、下划线、短横线或点，首位不能为点。以下为合成数据。

`POST /v1/device/activities/resolve`

```json
{"schema_version":1,"request_id":"q1","product_model":"G2","trigger":"click","activity_id":"thanksgiving-2026","package_name":"example.g2","version_code":582,"version_name":"example-beta","build_track":"beta","host_api":1,"capabilities":["timeline_v1","pair_v1"],"known_revision":0,"current_release_id":null}
```

- trigger 为 boot / idle / click / resume / heartbeat / ready。省略或置空 activity_id 查默认入口。click 和下载后 ready 必带目标 ID。可另加 running_release_id，仅对应当前局。按渠道保存最高 revision，同序号仅接收最新请求代次，绑定当前设备、宿主与目标。切入口后旧点击不得自动进入新活动。
- 200 回显 request_id，返回 schema_version=1、server_time_ms、channel、revision、action、reason、lease_until_ms、running_action、release。仅 offer 带 release 和租约。其余 none / blocked / revoked 都为 null，禁用对应入场权。未能识别设备渠道时 channel=null，不能清空历史最高序号。keep 仅允许按原局原授权收尾，stop 立即封操作和发奖。高 known_revision 不得回退。
- release 包含 activity_id、period_id、release_id、start_ms、end_ms、host_api_min/max、requires、save_schema、readable_save_schemas、reward_scope=local、entry 和 content。每包给同源相对 url、sha256（小写 hex）、bytes、unpacked_bytes，按摘要复用。默认常驻 end_ms=null，[start_ms,end_ms) 之外禁入，未开始可预取。感恩节固定 legacy-20261126、1795622400000。两包须同版，先入口再正文，ready 后仍获同版才切。显式改投后失败不能回旧。前台 60 秒、恢复联网立即复核，点击查新 3 秒超时。只有断网或超时、时间可信、同域完整已验且未被拒绝，才沿用剩余授权，最长 24 小时且不跨截止。
- `GET/HEAD /v1/device/activities/files/{release_id}/{sha256}.zip`。先 resolve，200 或单段 Range 如 bytes=512-、bytes=0-31、bytes=-32 返回 206。校验 Content-Range、长度、强 ETag 和最终 SHA-256，收到完整 200 从头写。416 清分段重查，404 重查，401/403/410 停用。禁跨渠道取包。
- `POST /v1/device/activities/report` 仅已获版本。stage 为 download / verify / activate / enter / exit / rollback / revoke，result 为 ok / failed / cancelled。reason 为短码，限 1–64 位英数、点、短横线、下划线。禁止身份、档案、凭据或自由文本。按 SN 与 event_id 去重，原样重试。仅诊断，端侧 Rust 单写进度和本地奖励，服务端无发奖或钱包写入。

```json
{"schema_version":1,"event_id":"e1","revision":2,"release_id":"A","stage":"download","result":"ok","reason":"resumed","duration_ms":1560}
```

回执 200 `{"status":"accepted"}` 或 `{"status":"duplicated"}`，409 event_conflict 隔离异载荷。错误 JSON 的 error 为短码。400 invalid_request，401 unauthorized，403 forbidden，404 not_found，409 revision_ahead（保留最高序号，联系服务端），410 revoked，413 too_large，416 invalid_range，422 invalid_archive，503 unavailable。异常不签发授权，限频或故障延迟重试。

## 双 ZIP 与原语候选

| 包 | 根文件 | 压缩上限 | 解压上限 | 文件数 |
|---|---|---:|---:|---:|
| 入口 | entry.json | 2 MiB | 8 MiB | 64 |
| 正文 | activity.json | 32 MiB | 96 MiB | 512 |

已报 A 为 56,033 和 18,329,979 字节，解压量待核。每包独立目录，根 JSON ≤1 MiB，资源为包内 PNG/WebP/WAV/Ogg 相对路径。允许纯文字。普通 ZIP store 或 deflate，禁加密、ZIP64、链接、重复路径、脚本和外链。根两项身份必须匹配发行记录，release_id 可省以便复用。B 纯文字最小示例依次为入口、正文。

```json
{"activity_id":"pair","period_id":"p1","entries":[{"tank_id":"default","label":"进入","hotspot":[0.1,0.2,0.3,0.4]}]}
```
```json
{"activity_id":"pair","period_id":"p1","primitive":"pair_v1","nodes":[{"id":"pair","pairs":[["甲","A"],["乙","B"]],"on_match":"ok","on_miss":"retry"},{"id":"retry","text":"重选","next":"pair"},{"id":"ok","text":"成功"}]}
```

hotspot 为归一化 x,y,w,h。timeline_v1 用 duration_ms 与 next。节点 ID 和 reward_id 在同一期跨换版、回滚保持稳定。首节点为起点。A 的完整 3 玩法、12 节点、15 条旁白及演出需端侧确认表达能力和实包校验，合成样例不代表完整迁移。

## 离线重放

在 apps/server 用 Node 24 和锁定依赖运行 `pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts`、`node --import tsx scripts/activity-samples.ts`。输出为新建的临时目录，含 A/A2/B 六个合成 ZIP、对应 draft、click、offer、ready、report JSON。offer 是固定时钟下登记一次后投 A 的完整 200 示例，真实联调应以同轮生成的 ZIP 与服务端实际时间、revision 为准。取 offer.release.entry.url 和 content.url，逐个 HEAD、GET Range 再拼接验摘要。ready 回应仍为 A 才可激活，最后原样 POST report 两次，再改 duration_ms 重发同号验证冲突。
