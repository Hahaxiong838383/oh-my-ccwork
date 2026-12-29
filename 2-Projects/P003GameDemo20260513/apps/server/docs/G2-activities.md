# G2 活动接口候选 v1 · 会议 000002

供刘子贤和服务端对齐。按 v1、v1.1、v1.2 和 v1.3，开发 12/29–31，保留 1/4–6 三天联测。以下字段细节、预算、原语格式和错误码均为候选。12/29 已在本机隔离环境核验客户端六包和配对，隔离 HTTPS 地址、候选构建及白名单仍待核验。开发机 v582 不代表已登记。无线上投放。

## 客户端接入

相对产品同源 HTTPS，不跟重定向。每次均带现有设备 Authorization Bearer，禁止在 URL 放凭据。服务端从凭据取 SN，拒收请求体 SN。JSON 严格校验，无扩展字段，时间为 UTC 毫秒。ID 为 1–96 位英数、下划线、短横线或点，首位不能为点。以下为合成数据。

`POST /v1/device/activities/resolve`

```json
{"schema_version":1,"request_id":"q1","product_model":"G2","trigger":"click","activity_id":"thanksgiving-2026","package_name":"example.g2","version_code":582,"version_name":"example-beta","build_track":"beta","host_api":1,"capabilities":["timeline_v1","pair_v1"],"known_revision":0,"current_release_id":null}
```

- trigger 为 boot / idle / click / resume / heartbeat / ready。省略或置空 activity_id 查默认入口。click 和下载后 ready 必带目标 ID。可另加 running_release_id，仅对应当前局。按渠道保存最高 revision，同序号仅接收最新请求代次，绑定当前设备、宿主与目标。切入口后旧点击不得自动进入新活动。
- 200 回显 request_id，返回 schema_version=1、server_time_ms、channel、revision、action、reason、lease_until_ms、running_action、release。仅 offer 带 release 和租约。其余 none / blocked / revoked 都为 null，禁用对应入场权。未能识别设备渠道时 channel=null，不能清空历史最高序号。keep 仅允许按原局原授权收尾，stop 立即封操作和发奖。高 known_revision 不得回退。
- release 包含 activity_id、period_id、release_id、start_ms、end_ms、host_api_min/max、requires、save_schema、readable_save_schemas、reward_scope=local、entry 和 content。每包给同源相对 url、sha256（小写 hex）、bytes、unpacked_bytes，按摘要复用。默认常驻 end_ms=null，[start_ms,end_ms) 之外禁入，未开始可预取。感恩节固定 legacy-20261126、1795622400000。两包须同版，先入口再正文，ready 后仍获同版才切。显式改投后失败不能回旧。前台 60 秒、恢复联网立即复核，点击查新 3 秒超时。只有断网或超时、时间可信、同域完整已验且未被拒绝，才沿用剩余授权，最长 24 小时且不跨截止。
- 感恩节旧档 `thanksgiving-2026` 的设备响应始终显式返回 `release.end_ms=null`，表示活动无自然截止。管理端仍可设置投放批次的 `end_ms`，`lease_until_ms` 不得超过该值。批次到点后停止在局、拒绝下载，查新和点击均不再授予租约。其他限时活动仍返回数字截止时间。
- `GET/HEAD /v1/device/activities/files/{release_id}/{sha256}.zip`。先 resolve，200 或单段 Range 如 bytes=512-、bytes=0-31、bytes=-32 返回 206。校验 Content-Range、长度、强 ETag 和最终 SHA-256，收到完整 200 从头写。416 清分段重查，404 重查，401/403/410 停用。禁跨渠道取包。
- `POST /v1/device/activities/report` 仅已获版本。stage 为 download / verify / activate / enter / first_screen / exit / rollback / revoke，result 为 ok / failed / cancelled。reason 为短码，限 1–64 位英数、点、短横线、下划线。禁止身份、档案、凭据或自由文本。按 SN 与 event_id 去重，原样重试。仅诊断，端侧 Rust 单写进度和本地奖励，服务端无发奖或钱包写入。
- 客户端在活动首帧实际可见后上报 `first_screen`（成功示例为 `result=ok`、`reason=ready`）。服务端独立统计，不与 `enter` 或 `activate` 互相推断。事件保留端上报的 `duration_ms`（非负整数）。当前客户端计时从查新到 `ready`，不含加载和绘制，不能用作点击到首屏可见的总耗时。

```json
{"schema_version":1,"event_id":"e1","revision":2,"release_id":"A","channel":"beta","stage":"download","result":"ok","reason":"resumed","duration_ms":1560}
```

**T08 按会议 #45 兼容约定，客户端 β 实现待联测。** report 增加可选 `channel`（beta / stable），取自**产生该事件的原 offer**。同一 SN 可先后在两个渠道拿到完全相同的 release_id 和 revision，旧报文无法唯一标识这两次授权。resolve 格式、schema_version 和唯一键均不变。

1. 服务端先兼容两种报文。首报按凭据 SN、release_id、revision 和所带 channel 核对真实授权记录。历史授权可证明离线事件归属，不恢复下载或入场权。无对应授权返回 403 forbidden。省略 channel 时只有唯一匹配才接受。多条匹配返回 403 ambiguous_grant，不写事件或成功统计。
2. 端侧在事件入队时持久保存 event_id、载荷和原 offer 的 channel、release_id、revision，切渠道和重启后按原值重传。不得从当前构建、当前登录渠道或新查新结果推断旧归属。部署顺序待另批，旧服务会拒绝新字段。
3. 旧队列先原样重传。已收录事件按原报文返回 duplicated，增删 channel 也算变更载荷。仅首次明确收到 ambiguous_grant 且可核实原 offer 时才补原渠道重报。首次 403 不占事件号。证据不足或 403 forbidden 留本机诊断待核，禁止换号猜测或轮询两个渠道。仅真实 206 续传并校验成功才报 resumed。事件仍是诊断用途，不能据此发奖。

回执 200 `{"status":"accepted"}` 或 `{"status":"duplicated"}`，409 event_conflict 隔离异载荷。错误 JSON 的 error 为短码。400 invalid_request，401 unauthorized，403 forbidden，404 not_found，409 revision_ahead（保留最高序号，联系服务端），410 revoked，413 too_large，416 invalid_range，422 invalid_archive，503 unavailable。异常不签发授权，限频或故障延迟重试。

## 双 ZIP 与原语候选

| 包 | 根文件 | 压缩上限 | 解压上限 | 文件数 |
|---|---|---:|---:|---:|
| 入口 | entry.json | 2 MiB | 8 MiB | 64 |
| 正文 | activity.json | 32 MiB | 96 MiB | 512 |

实测 A 压缩后为 56,033 和 18,329,979 字节，展开后为 56,064 和 18,976,737 字节。每包独立目录，根 JSON ≤1 MiB，资源为包内 PNG/WebP/WAV/Ogg 相对路径。允许纯文字。普通 ZIP store 或 deflate，禁加密、ZIP64、链接、重复路径、脚本和外链。两种格式都要求根活动与期次匹配发行记录。通用格式可省略 release_id 以便复用。下列通用配对示例依次为入口、正文。

```json
{"activity_id":"pair","period_id":"p1","entries":[{"tank_id":"default","label":"进入","hotspot":[0.1,0.2,0.3,0.4]}]}
```
```json
{"activity_id":"pair","period_id":"p1","primitive":"pair_v1","nodes":[{"id":"pair","pairs":[["甲","A"],["乙","B"]],"on_match":"ok","on_miss":"retry"},{"id":"retry","text":"重选","next":"pair"},{"id":"ok","text":"成功"}]}
```

hotspot 为归一化 x,y,w,h。timeline_v1 用 duration_ms 与 next。节点 ID 和 reward_id 在同一期跨换版、回滚保持稳定。首节点为起点。通用节点示例只用于协议回归。

## 宿主双包与逐版清单

宿主两包均要求 `schema_version=1`、`activity_id`、`period_id`。上传按校验结果记录 `format`（host 或 generic），旧库无此字段按通用处理。两种格式不得混填或交叉建版。ZIP 原样保存，仅将正文 `mechanic` 映射到已有的 `primitive` 元数据，草稿 `requires` 须包含该能力。设备接口不变。

- 入口 `entries` 中 `tank` 是 0–3 的唯一整数，`image` 必须引用包内图片。绘制 `rect` 和命中 `hit` 分别为左上原点像素 [x,y,w,h]，尺寸为正，均在 800×480 内且有面积交集。
- `pair_v1` 使用 `config.title` 和 `config.pairs`，2–6 对，id、left、right 各自唯一。配对和重选由客户端处理。
- `timeline_v1` 保留 `config.plays` 的节点、门槛、揭示、提示和 `catalog`。校验各玩法的数组长度、场景、图层、音频和演出引用。正文允许相对坐标和小数。演出使用场景与空 actors，或非空 actors 且无场景。A、A2 均有 4+5+3 个节点、15 条音频、398 个图片标识共用 200 个路径。每个标识的 SHA-256 与对应的解压后文件字节核对。

宿主 ZIP 不含发行号。隔离管理员从**独立核准的逐版交付清单**逐行抄录以下五项到 UTF-8 JSON 数组。摘要取原始 ZIP 字节，不能用本次上传结果、文件名或建版请求生成信任依据。示例仅演示结构，摘要为占位值。

```json
[{"release_id":"example","activity_id":"demo","period_id":"p1","entry_sha256":"0000000000000000000000000000000000000000000000000000000000000000","content_sha256":"1111111111111111111111111111111111111111111111111111111111111111"}]
```

清单放在仓库和上传目录外，服务进程只读。将隔离进程的 `ACTIVITIES_RELEASE_PAIRS_FILE` 指向其绝对路径。启动加载一次，更换清单需重启隔离进程。指定文件不可读、行格式错误、重复版本号会阻止启动。未配置时可验包上传，宿主建版返回 409 manifest_mismatch。版本号未登记、身份或双摘要不符也拒绝，通用包不能占用清单内的版本号。已建版本仍不可变，回滚使用原版记录，无需重建。

在 apps/server 将 `G2_LAB_DIR` 指向只读交付目录，按下列命令预检和回放。实包回放只监听 localhost 临时端口，使用临时库与合成身份。不设置这两个变量时，`npm run test:activities` 使用合成夹具。

```sh
export ACTIVITIES_RELEASE_PAIRS_FILE=/absolute/path/to/approved-pairs.json
export G2_LAB_DIR=/absolute/path/to/delivery
for v in a a2 b; do
  node --import tsx scripts/activity-inspect.ts "lab-$v" "$G2_LAB_DIR/G2-20261228-$v-entry.zip" "$G2_LAB_DIR/G2-20261228-$v-content.zip" || exit 1
done
node --experimental-sqlite --import tsx --test --test-name-pattern=宿主 scripts/activities.test.ts
```

回放先验证同期双向串包和整对错绑在建版前被拒，再创建三版，依次查新、下载校验双摘要和 ready，覆盖 A → A2 → 高修订回滚 A → B。此项不验证客户端解码、演出、存档迁移或真机联测。

## 通用格式离线重放

在 apps/server 用 Node 24 和锁定依赖运行 `pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts`、`node --import tsx scripts/activity-samples.ts`。输出为新建的临时目录，含 A/A2/B 六个合成 ZIP、对应 draft、click、offer、ready、report JSON。offer 是固定时钟下登记一次后投 A 的完整 200 示例，真实联调应以同轮生成的 ZIP 与服务端实际时间、revision 为准。取 offer.release.entry.url 和 content.url，逐个 HEAD、GET Range 再拼接验摘要。ready 回应仍为 A 才可激活，最后原样 POST report 两次，再改 duration_ms 重发同号验证冲突。

另有 `report-legacy.json`（旧形状，与 report.json 共用同一事件号，二者择一）、`report-stable.json`（另一事件，需该 SN 的稳定渠道同版同序号授权）。收到首次 accepted 后原样重试应 duplicated，改报文同号应 409。

在另一空隔离库准备 A、A2 双包和草稿后，可按 `rollout.json` 顺序将六条命令分别提交到管理接口。前两条登记三台合成设备并投 A 给前两台。分别查新，再执行第三条仅给第一台 A2，两台 ready 分别得到 A2 和 A。第四条暂停，第五条全量回滚至 A，此时第一台故障局 stop、第二台原 A 可续、第三台 none。执行第六条 resume 后第三台才可查到 A。每个操作号重放都应返回第一次的回执。

另开空隔离库上传 A、A2、B 后可重放 `split.json`。执行第 1、2 条后两台都查 A。第 3 条让第一台查 A2，第 4 条将第二台的 A 设为主批次。第 5 条回滚第一台，回执 `faulty_release_ids=["A2"]`，A2 局 stop，第一台重新查 A。第 6 条仅给第一台投 B，第二台应仍可 HEAD 和续传 A。第 7 条下架 B，第一台默认查新为空，第二台仍获 A。第三台一直未获批。自动化用本机临时端口重放这七条命令并核对再次切回 A 需新授权。

客户端可在同一目录只读预检任意本地双包。将最后两个参数换为本地文件，输出身份、原语、两个长度和 SHA-256。失败退出 1。无需登录、启动服务或传输素材。

```sh
dir=$(node --import tsx scripts/activity-samples.ts) || exit 1
for id in A A2 B; do
  node --import tsx scripts/activity-inspect.ts "$id" "$dir/$id-entry.zip" "$dir/$id-content.zip" || exit 1
done
```

- 同批合成 A 与 A2 的任务顺序、入口和热区不同，奖励键相同。早期样例 d7fcf9ed 的正文更简，切勿混用不同批次清单与 ZIP。重放用空隔离库，正式发行不得覆盖同名版本。
- 根可带 schema_version=1。入口 entries 1–64 项，每个 tank_id 唯一，label 或 image 至少一个，可带整数 z_index。正文 nodes 1–512 项，普通节点有 text、image、audio 之一，audio 为单路径或 1–64 条有序音频。配对节点要求 2–64 对不重复选项和不同的 on_match、on_miss。无 next 的普通节点结束。所有节点从首项可达且有路径到终点。无脚本、表达式或未声明扩展字段。
- 路径 UTF-8 ≤240 字节，压缩条目按本地记录顺序，允许 JVM 数据描述符，禁 ZIP 注释，扩展仅时间和 UID/GID。限制含目录条目。检查媒体文件头、包内引用和 ZIP CRC，媒体实际解码、画面和演出由客户端验证。
- 默认入口按 SN 选择。局部换入口后，未切换的设备继续使用原活动，包括 click、ready、HEAD 与 Range。已切换的设备查询仍在投的旧 ID 返回 none / default_changed，旧链接失效。新入口下架或到期不会自动回退。查新结果与在局裁决分开，查 B 即便未命中、暂停、下架、过期或不兼容，仍按 A 本身的授权、原租期、范围、构建及能力决定 keep 或 stop。重新以 boot、idle 或 resume 省略目标获取默认入口，语义变化须重点击。只有明确 keep 可收尾，旧局不得套用新租期。旧局上报用当时 offer 的 revision 和 release_id，包括撤回触达，禁止使用撤回指令的新序号替代。回报的 reason 用固定短码，不传 URL、用户或设备信息。

## 隔离环境管理

管理入口为独立页 `/admin/activities.html`，经现有运营台登录，仅 admin 角色可调用。后台前缀 `/api/admin/activities`。设备侧沿用现有凭据签名、绑定代次、撤销校验和设备台账，台账无记录才回落现有许可名单。此后另做活动准入。空库、未知设备组、构建元组不匹配、缺少宿主能力都不能取包。构建由客户端报告，四元组与服务端 SN 分组相交，不提供客户端完整性证明。

| 操作 | 内容 |
|---|---|
| GET /state?channel=beta | 返回修订号、登记构建及 SN、默认入口、分活动投放、共用的不可变发行、最近 50 条审计、设备最新查新决策和回报（各取 50 条，只显示 SN 后四位）及分版本统计 |
| PUT /uploads/entry 或 /uploads/content | application/zip 原始字节，可附 X-Content-SHA256。服务端实测、校验后按摘要写不可变文件。201 返回包身份、摘要及大小，422 integrity_mismatch 或 invalid_archive 拒绝入库 |
| POST /releases | 上传对应的 *-draft.json，201 创建不可变版本，不自动投放。入口和正文须同活动同期次，若声明 release_id 也须一致，requires 必须包含正文原语，宿主格式另核逐版清单 |
| POST /commands | 以下命令均含 channel、expected_revision、operation_id 和 reason。成功返回新序号和作用范围。相同管理员同号同内容重试返回原回执，异内容 operation_conflict，过期 revision_conflict 都返回 409 |

以下仅为独立测试库的合成参数。每条都发独立请求。实际操作前重新 GET /state 取得当前序号。

```json
{"action":"register","channel":"beta","expected_revision":0,"operation_id":"reg1","reason":"合成测试","build":{"package_name":"example.g2","version_code":582,"version_name":"example-beta","build_track":"beta"},"sns":["BJP00326010100000001"]}
```
```json
{"action":"publish","channel":"beta","expected_revision":1,"operation_id":"pub1","reason":"合成测试","release_id":"A","sns":["BJP00326010100000001"],"all":false,"start_ms":1795622400000,"end_ms":null}
```
```json
{"action":"revoke","channel":"beta","expected_revision":2,"operation_id":"stop1","reason":"模拟急停","activity_id":"thanksgiving-2026"}
```

- register 按渠道整体替换。首版 beta、stable 各一组构建，最多 1000 个 SN，两组 SN 与四元组分别互斥。更换构建先停投，需重新发布。移除设备即停旧授权并缩小定向名单。旧端只识别 SN，感恩节急停期间冻结本渠道登记，避免在恢复前误换归属。
- publish 或 rollback 以 release_id 指定目标并切换所选设备的默认入口，按渠道递增 revision。指定 SN 不得为空，只有显式 all=true 且 sns=[] 才覆盖本渠道所有已登记设备。仅在投且未到期的全量批次随登记扩围，分批换版时原全量中未升级的部分固定为当时已登记的剩余 SN，后续登记不会补入该保留批次。按 β 定向、稳定定向、逐批扩大、另批全量的次序评审，稳定构建目前仅做隔离模拟。稳定投放必须另建，真实发布审批不在本页完成。
- 同渠道、同活动、同期次，publish 指定的是**该版本的完整名单**。换新版本只接管选中的 SN。其他在投版本保留剩余设备、原档期、取包授权和在局租约。同版本收窄时，移出的 SN 立即失去该版准入，不回退到更旧版本。退出登记、下架、失效或换期后不得自动恢复历史批次。重新 publish 已投过的版本也遵循这个规则。仍有效的同版同起点延期（含延至常驻）保留原范围内有效的下载和暂停资格。不同截止日的同版批次合并时仍逐台遵守原租约。管理操作不能续租，过期授权不能复活。
- GET /state 的 entries 按 SN 保存入口指针 activity_id 及切换序号 since，旧字段 default_activity_id 仅记录最近一次发布或回滚指定的活动。取包还须有本次入口切换以来、同版本和代次的有效授权。旧格式只从原默认活动的范围初始化入口，不从历史发行记录补发。每个 targets 项代表一个活动。顶层投放字段为主批次，retained 为仍在投的其他批次，SN 互斥。每个 SN 只能按其所属批次查新、ready 和取包。管理页分批显示，暂停、恢复、下架、撤回按活动操作。审计回执的 batches 保存各批配置，scope 为各批名单并集，paused_sns 为当时的有效命中名单。paused_until 记录暂停资格截止时间，paused_scope 用于区分暂停前的投放范围和待恢复的扩围。all 批次的 sns 也列出当时具体设备。实际运行仍受状态、档期、设备凭据、构建、能力与授权约束。
- rollback 目标须在本渠道同活动同期次投过。由所选 SN 的实际批次找出与安全版不同的故障版本，回执和审计列出 faulty_release_ids。无差异、跨期、无历史目标均拒绝并返回 409 invalid_rollback。故障版可以是主批次或保留批次，故障局必须 stop，旧包拒发，切至安全版须重新授权。故障批次中未选入回滚名单的设备停用。已在安全版且未被调整的设备仍用原分配，可继续续传。每次投放都校验可读格式覆盖本期历史写入格式。409 incompatible_save 保持原指针，禁止客户端覆盖新档。故障版不能继续时先 offline 或 revoke，再补兼容版本。实际读档、迁移和本地领奖由 Rust 复核，发布评审核对稳定 node_id + reward_id。
- pause 冻结各批次仍有效的命中资格，原租约到期即失效。A 已命中但尚未查到 A2 时暂停，不能首次取 A2。紧急回滚到 A 时复核该设备本期 A 的有效授权，可重新查到 A。移除再登记、换构建、换期、被停用、过期的历史记录均不能授予资格。更宽名单或 all 回滚不开放未命中者，须显式 resume。定向回滚中需延后切换入口的 SN 记在 pending_sns。恢复仅执行仍有效的决定，移除和后续重新指定入口会取消待切换。命令重放返回原回执。
- offline 同时下架所有批次并停局，保留存档。revoke 急停且拒发，restore 解除后新版保持下架，需另发 publish。感恩节急停与恢复仅向受影响的主批次和保留批次设备明确写 false、true 并推进 cfg-N。含原投放中尚未查新的设备。暂停、终止或换构建后固定范围，移除设备同步剔除，新增登记不追补，暂停期间待扩围的设备待 resume 后才纳入。旧格式 all 缺少范围时按原登记和操作审计还原通知名单。普通切换、普通下架不触碰旧版键。旧版正常约 30 分钟复核，新版联网前台每 60 秒，离线不保证立即撤回。
- 使用当前 config.db 内独立 activity_ 表，使旧开关、授权变更、审计同事务。ZIP 独立持久目录 ACTIVITIES_DIR（默认 ./data/activities），须在静态服务之外，仅服务进程可写，支持同目录硬链接。禁止公开映射文件。入库时实测摘要和解压量，出流前复核授权及文件大小，终端仍须核验最终摘要。暂不自动回收资源或历史。隔离入口代理需支持至少 32 MiB PUT、Authorization、Range 和 206，不跨域、不缓存。线上代理和容量未核验。

## 3+3 提测记录

基线 origin/main 726d9903，分支 task/1，服务端 0.0.1，协议 1，Node 24.19.0，pnpm 9.0.0。按锁文件使用 Hono 4.12.25、Zod 3.25.76。合成 DB 与文件在临时目录，HTTP 仅本机临时端口，未启动语音、OTA 或生产服务。可执行 `npm run test:activities`、`npm run test:device-config`、`node_modules/.bin/tsc --noEmit --pretty false`。T09 有意让测试库拒绝审计写入，会出现一次 ERR_SQLITE_ERROR，断言 503 及事务回退。

| 编号 | 本地可复验证据 | 联测保留项 |
|---|---|---|
| T01 | 合成 A → A2 → 回滚 A → B → 下架，逐轮比对清单、序号、无残余取包权限 | 指定 G2 同 APK、主资源、MCU 和进程下验证画面、流程、热区和退出 |
| T02 | 同号不同构建、渠道与设备交叉、凭据撤销、名单移除、暂停回滚、分批续传、管理角色 | 获准隔离域、β 真构建四元组及指定 SN，稳定对照只在隔离环境 |
| T03 | 未开始可预取、click 与 ready 复核、摘要复用、HEAD | 合并静默下载与点击、退出丢弃迟到回调 |
| T04 | 错摘要、截断、非法路径、超限、引用缺失、416。合成 56,033 和 18,329,979 字节通过本机 HTTP 上传、分段拼接和摘要复核 | 真实双包、端侧坏分段、磁盘满和断电恢复。合成填充只验体积 |
| T05 | 固定测试时钟验证租期和左闭右开截止 | 3 秒超时、可信时钟、长离线、回拨与重启 |
| T06 | 原局明确 keep、回滚 stop、拒序号倒退、并发旧操作失败 | 客户端迟到响应和无热替换 |
| T07 | 旧版开关、历史可读格式、拒不兼容投放 | v1.3 改为 10 份模拟旧档，用旧版读写逻辑生成或校验，覆盖未参与、进行中、演出待确认、已完成。逐份记依据、构建、步骤、前后差异。真机迁移、重启、换版、回滚、撤回、补 ID、换档、保档停写与防重均待验。禁用真实用户档案 |
| T08 | 同 SN 同号去重、异载荷隔离、跨 SN 独立、跨渠道同版同序号归属、重开库后不丢回执 | Rust 单写、双击与强杀防重、跨版本不重奖、主钱包不变 |
| T09 | 急停拒发、反馈统计、旧开关恢复、注入事务失败未留半状态 | 联网触达、离线重连、语音和主游戏并行、资源释放 |

12/31 目标冻结两端候选、双包摘要及测试配置。服务端待核授权隔离 HTTPS、代理与存储、β 构建及 SN 登记，刘子贤侧待交付候选元组、指定 G2 和模拟档证据。1/4 验 T01–03、T07 并开始离线计时，1/5 验 T04–06、T08，1/6 验 T09 和全量回归。前置缺口影响冻结时保留三个完整测试日。证据不足、串渠道、丢档、重奖、未授权运行、撤回失效、入口正文错配或主游戏受阻均不申请放量。

## 12/28 二轮隔离复测

基线 `67a54c62`。仅增加复现用例的提交 `6cf568a3` 上运行下表第一条命令，5 项均失败，退出 1。二轮修复提交为 `5243b817dd365d1d7cb4254716abedcc337f5fcc`。

| 项目 | 原实现观察 | 修复后 |
|---|---|---|
| T02 暂停中回滚 | 未命中设备拿到 offer，HEAD 200 | 原名单、扩名单及 all 均为 none 和 403，原已命中者可取安全版，重复命令不额外推进 revision |
| T02 分批换版 | 未升级 SN 的 ready 没有版本，旧局 stop，续传 403，回滚和暂停也丢旧批次 | 仍获 A、keep、206，不能取 A2。扩围后可取 A2，同版缩量后两版都拒绝。下架和旧版开关覆盖两批 |
| T08 渠道重叠 | 双授权旧报文 403，补 channel 被旧校验拒绝 400 | 带原渠道的新旧事件分别归属各自真实授权。旧格式唯一匹配兼容，多匹配明确拒绝，无授权拒绝 |

另补两项边界回归。回滚后重新发布曾投过的 A2 曾再次误停 A，现按指令区分发布和回滚。暂停期间移出再登记的 SN 在重新打开数据库后仍需等恢复扩量。下表均为本轮隔离检查，退出 0。全部旧版开关和 ZIP 数据为合成数据，未执行客户端 T07 的 10 档迁移。

| 在 apps/server 执行 | 结果 |
|---|---|
| `node --experimental-sqlite --import tsx --test --test-name-pattern=复审 scripts/activities.test.ts` | 7/7 |
| `npm run test:activities` | 26/26，含原 19 项和新增 7 项 |
| `npm run test:device-config` | 47/47 |
| `node_modules/.bin/tsc --noEmit --pretty false` | 服务端源码通过 |
| `node_modules/.bin/tsc --noEmit --strict --esModuleInterop --target ES2022 --module NodeNext --moduleResolution NodeNext --types node --skipLibCheck scripts/activities.test.ts scripts/activity-archive.test.ts scripts/activity-inspect.ts` | 测试、样例和验包工具通过 |
| 上文离线重放命令 | A/A2/B 三组 ZIP 通过，另以 `node --experimental-sqlite --import tsx --input-type=module -` 在临时库重放样例及六条命令 |
| `node` 标准输入运行本地 Playwright + Chromium，拦截全部请求 | 双批次展示、暂停命中数、单活动撤回合计、取消不提交及回滚提示通过 |
| 仓库根 `git diff --check 67a54c62..HEAD`、`git diff --check origin/main...HEAD`、`git diff --name-status origin/main...HEAD` | 无空白问题，仍限原任务 17 个文件 |

## 12/28 三轮隔离复测

在二轮实现 `5243b817` 上先加 8 项回归，运行下表首条命令，8 项均失败，退出 1。仅含复现用例和重开临时库辅助方法的提交为 `4b0785bd540aef2c5564cf2d30f6dde5837829ef`。修复及补充边界在其下一提交，仓库根可用 `git rev-list --reverse --ancestry-path 4b0785bd..task/1 | head -1` 定位，完整 SHA 与最终复跑结果见看板。

| 场景 | 二轮实现的失败断言 | 修复后 |
|---|---|---|
| 暂停和回滚 | 有效 A 回滚后 none，过期 A 反获 offer | 有效设备重新查 A 后 HEAD 200。过期、撤权、换期、移除再登记不获准 |
| 保留批次回滚 | A 为主批次时 409，A3 为主批次时 A2 keep、A3 stop、漏选者获 offer | 故障 A2 stop 且无法续传，漏选停用，A 或 A3 正常。原回执可重放 |
| 感恩节通知 | 终止后新增 SN 被写 false，cfg-0 变 cfg-1 | 新增设备 cfg-0 不变。仍在投全量及保留批次应收设备均收到 false 和 true |
| 局部换入口 | 第二台默认无版本且 A 被误停。查 B 的五类拒绝均误停 A | 第二台 A 可查、可续，第一台切 B 后 A 不能下载。按原 A 授权 keep，到期或撤回 stop |
| 同版延期 | Range 403 且暂停名单空 | 原 SN 获 206 并保留命中，新 SN 被拒，原租约到期即失效 |

修复期间额外发现并覆盖不同截止日的安全版批次合并，曾使其中一台续传返回 403，现两台均返回 206，分别到期。重开 SQLite 后的记录、旧格式 all、原版同版缩量、全量换入口、下架、兼容性、审计故障注入和跨渠道离线回报均保留。所有设备、凭据、ZIP、事件和库均为隔离合成数据。

| apps/server 中执行，另注明仓库根 | 修复版结果及退出码 |
|---|---|
| `node --experimental-sqlite --import tsx --test --test-name-pattern=三审 scripts/activities.test.ts` | 8 项复现和 6 项补充共 14/14，0 |
| `npm run test:activities` | 40/40，0 |
| `npm run test:device-config` | 47/47，0 |
| `node_modules/.bin/tsc --noEmit --pretty false` | 源码通过，0 |
| `node_modules/.bin/tsc --noEmit --strict --esModuleInterop --target ES2022 --module NodeNext --moduleResolution NodeNext --types node --skipLibCheck scripts/activities.test.ts scripts/activity-archive.test.ts scripts/activity-inspect.ts scripts/activity-samples.ts` | 脚本通过，0 |
| 上文离线重放命令及 `node --import tsx --input-type=module -` 校验生成 JSON | A/A2/B 三组双包、两组共 13 条管理指令、3 种回报通过，0 |
| `node` 标准输入运行本机 Playwright 和 Chromium，全部请求拦截 | 入口、暂停名单、故障版及漏选数、撤回范围、同版拦截和取消通过，0 次提交，退出 0 |
| 仓库根 `git diff --check 5243b817..HEAD`、`git diff --check origin/main...HEAD`、`git diff --name-status origin/main...HEAD` | 均退出 0，三轮仅动原 17 文件中的 5 个 |

T07 按 v1.3 和 #249 保留指定 G2、10 份模拟旧档与原验收指标。T08 仍需客户端确认原 offer 渠道随离线队列保存和回传。未连真机、未部署、未放量，以上不计入三天联测。

## 12/28 定向补丁 #340

联测基准仍为 `0668783770666a49c5dffc495e82ddf7a3110ab3`，验收官确认原五项、T08 四分支及 40+47 通过。仅加回归的 `6d9ae120c46129a557473837b8ab457ed3b923f0` 在该实现上三项均失败，退出 1。补丁 SHA 见看板回执，仅做隔离验证。

| 范围 | 基准复现 | 补丁结果 |
|---|---|---|
| T05/T06 | 到期首次 stop，重传、换号和重开后变 keep | 同版心跳不延长原截止。过期 stop，后台查新和 ready 不解锁旧局。退出后不带 running_release_id 成功点击可重新入场、取包 |
| T02/T06 | 指定回滚恢复后仍为 B、A | 暂停不新增命中，恢复后为 A、A。漏选、移除及后续另选 B 不被覆盖 |
| T02/T09 历史候选样库 | 旧格式暂停回滚后 s1 无资格，s2 误升 cfg-2 | 复用原审计读取，按暂停范围、命中和原授权时限保守处理。s2 保持 cfg-0。仅合成旧库复现，无线上事故证据，与 T07 无关 |

沿用 schema_version=1。按设备保留在局版本和截止，过期后记下触发 stop 的请求号。客户端仍须按原局租约和请求代次丢弃迟到响应。重新点击同版成功后，如果旧局再以全新请求号发心跳，现有字段可能与新局完全相同，服务端不能单独区分。如联测证实有此需要，可另议回传原入场授权标识，本轮未加字段。

在 apps/server 执行 `node --experimental-sqlite --import tsx --test --test-name-pattern=四审 scripts/activities.test.ts` 通过 6/6，换为 `--test-name-pattern=T08` 通过 2/2。按上节命令运行活动 46/46、设备配置 47/47、源码与脚本类型、合成双包和回报样例，退出均为 0。本机浏览器拦截全部请求，核对待切换、恢复和撤回范围，提交数 0。未做端侧 β、指定 G2、T07 十份模拟档或真实链路联测，保留完整三天联测。
