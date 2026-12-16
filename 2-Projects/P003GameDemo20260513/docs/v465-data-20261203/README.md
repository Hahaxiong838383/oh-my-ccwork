# V465 数据通信开放与联调

任务：按 2026-12-03 端侧回执开放 `/v1/device/telemetry` 和 `POST /v1/device/ark/records:batch`（`p003-ark-records-r1`），服务现有小程序数据接口。用户已授权上线，不增加专项压测或24小时长稳。

本分支是独立服务端发布任务；旧 mini008 分支的家长任务未提交工作留在原树。先将生产11月19日以来的六个家长任务源文件原样回流，随后仅修改两个生产文件：多设备R1 scope解析与首页音量/信号映射。不部署家长任务基线文件。

## 业务口径

- 使用时长继续按当前服务端规则（有效区间并集，重叠拒收规则不变）。
- 钱包/库存baseline是已有资产，不能计算为本轮新增领取；GM/unknown与normal分开。
- R1每台分别核当前设备账号、家长、binding_version、epoch、grant；原C机scope原样保留以保住历史与cursor。
- 服务器允许当前绑定域导入设备积压记录，`origin_verified:false`保持；不据此宣称历史原始归属已验证。
- 小程序新增 `data.device.volume_percent`（0–100）、`signal_strength`（0–3）；未上报null，0是有效值。
- 初次扫码/蓝牙配对、家长任务执行、23点原始埋点日批未改。

## 拟开放范围与容量

18台active且device/parent账号角色正确、设备账号唯一的绑定设备分别授权；2台未绑定设备保留关闭。配置使用逐SN `ark_records.enabled`，没有全局自动准入。

R1全局限额按50台×原单机限额设置：300次/分钟、6000次/小时、500000条、1677721600字节。单机6次/分钟、120次/小时、10000条、33554432字节及现有2GiB剩余磁盘门不变。限额是接收上限，不预分配磁盘，也不是50台压测验收。未来新增设备要有自己的绑定和grant，不能复制C scope。R1明细仍在云端，PRnas当前归档范围不自动扩成R1全历史。

## 已知端侧阻断

截至17:11，03800006自报465，04800006已自报466；466沿用465全部七份数据通道关键源文件。

18台绑定设备中14台为legacy binding_version=0。端侧 `ArkRecordsIdentity.fromCredential()` 只接受正整数；有效旧token缺字段或0都会在本地拒绝，故服务端放开不能使这14台自动传通。配置/遥测200不会触发401恢复，不改registry制造新代际，不清凭据。

端侧需兼容合法旧凭据：保留精确token指纹的legacy域；正代际继续SN+binding_version；禁止所有旧token合并成SN:0。换绑时复用完整本地清理边界，必须核Native incoming/durable/flight、持久队列与Rust pending journal，不能仅清Native表或把旧记录重新附到新家长。迟到ACK不得作用新域。服务端当前可接收合法legacy凭据并继续按当前授权域隔离。此项等待端侧修复版本后做一次自然上传联调。

## 验证

- 新多scope隔离SQLite回归7项；原legacy配置/HTTP/摘要/解析52项；dashboard26项，通过。
- 两套旧standard夹具47项在业务断言前被STORAGE_CAPACITY_LIMIT阻断；未修改records-store基线复现。未关闭生产容量门制造测试通过。
- 修改前两台真实遥测入库，admin与小程序同reader的dashboard HTTP200，原始695350ms/737486ms均映射12分钟。该同源读取不等于微信真机页面验收。
- `open-data.mjs inspect/prepare/apply-env/enable` 仅在阿里云本机运行，凭据取现有进程环境且不打印。prepare前有幂等保护；env替换核原摘要及身份未变；enable使用现有admin API。

正式部署、现网SHA与联调结果见同目录回执和 RELEASE.json。原始取证在本机 `~/.local/state/p003-v465-data-20261203/`。
