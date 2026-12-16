# Air ChatGPT App 502 — 暂停交接（2026-10-08）

状态：用户明确要求暂停。根因已定位，代码和部署脚本已准备，尚未部署，两个原会话尚未恢复验收。必须等用户明确恢复才继续。

## 已确认的原因与证据

运行的是 /Applications/ChatGPT.app（bundle com.openai.codex），26.924.22138 (11645)，bundled CLI 0.158.0-alpha.2.1。另一个旧 Codex.app 未运行。

两个原线程：
- sol：019fa27d-86eb-7843-9132-f7718398aa10。
- astra历史线程：019fa1e9-2c2f-7392-a2ad-8114ac09b0fc；最新失败实际也使用gpt-6.1-sol。

真实日志是 pre-sampling compact 失败，/v1/responses 返回502 “response protection is unavailable”，不是普通短请求普遍不可用。两个原线程历史web_search_call的最小回放均能复现；只补 tools:[{type:web_search}] 就能完成并返回准确测试正文，保留原item/id/action/metadata。加tool_choice:none的小请求同样通过。更换模型/stream=false未修复；最早/最新单个旧加密reasoning、成对function_call/output与1023/1025项纯文本均通过，不能把全部历史密文或简单1024项数门槛当根因。精确Codex源码tag的compact.rs构造Prompt使用Default，历史带search而当前tools为空，与抓到的请求一致。

sol完整ephemeral clone保留1386 input项（207 message、467 encrypted reasoning、342 call+342 output、28 search）、3,075,457 bytes；只加声明后HTTP200、response.completed、原生contextCompaction已出现，但当时诊断程序先收到contextCompaction即结束，最终turn.completed未独立确认。原线程完全未改。后续全量+none并发180s及astra序贯300s发生等待/读超时；序贯astra已HTTP200且收到365,389 bytes，但无completed。超时不是保护502，不等于none一定不兼容，不能当修复已完成。第二线程完整当前input为1056项、17 search、3,284,472 bytes。

## 暂停时的生产状态

2026-10-08 10:46 CST只读复核：
- 四服务cliproxy / cpa-smart-router / cpa-desktop-bridge / nginx均active。
- Router MainPID=136917，运行/磁盘SHA256均为 9d18c3d1fbe19a908533ac2106ab2d9a581d0f0afad1f35caab8c3e13aea57a1。
- CLIProxyAPI保持官方8.0.12；未升级CPA/Bridge/Nginx、未改配置/认证、未轮换凭据。
- 18327无监听；baseline.json、verify-canary.json、ACTIVATE_STARTED.json、LAUNCHED.json、SUCCESS.json、WATCHDOG.json均不存在。
- 仅上传了staged binary/gzip和deploy.py；传输结束且SHA核对通过，没有调用prepare/canary/launch。
- 原App线程/数据库/rollout未修改，没有发送/compact或测试消息，未重启App。临时AXEnhancedUserInterface已恢复false。
- 没有活跃goal，子agent修复工作已暂停，不设置自动续办。

## 已完成的修复产物

[源码与44项新测试补丁](./2026-10-08-air-chatgpt-502-router.patch)已做git apply --check（仅检查，未应用主仓）。主代码仍未改；补丁可在恢复后新建隔离worktree重新应用/测试。

补正范围：/v1/responses + gpt-* + input顶层历史web_search_call + tools缺失/null/[]。只补web_search声明；显式auto/none原样保留，缺省/null choice补none；已有非空tools、required/structured/非法choice等不动。history及security metadata不删。UseNumber防大整数/高精度小数重编码损失，并保持拒绝多个JSON/尾垃圾语义。

已通过全量go test -race ./...、go vet、gofmt、diff检查；44新增案例覆盖真实handler→default/candidate/alias→upstream→SSE，以及精确数字负锚。撤UseNumber的独立副本3条数字测试确实失败。Go1.27.1官方linuxamd64包验SHA，临时工具链/缓存均在/tmp；go.mod/go.sum未改。两次CGO0/buildvcs=false/trimpath构建SHA一致。

持久服务器暂存目录：aliyun-jp:/opt/cpa-smart-router/repairs/20261008-air-websearch-502
- router.staged SHA256 = f22882e12a418bf3dbc10dff01085130d86f42caea9cf038e07df70e2a0f7d84
- deploy.py SHA256 = 342fa41a113577ce8b52546b679a36d5cc80c89d23104e9a51adf8f5a3c256d4

deploy.py已审阅并通过24项本地测试，含真实tmp文件回滚/执行权限/OAuth保留/flock测试；尚未生产实跑。支持prepare→18327 canary→独立100s激活job及120s watchdog→verify→clearcanary，只回滚Router binary，绝不自动回滚auth-dir。最终仍须检查运行/proc/PID/exe SHA、新PID、实际SSE载荷，不能只认SUCCESS文件。

本机临时产物（可能被重启/清理，恢复前必须检查）：
- worktree /tmp/air-502-router-fix.DPPJg8/worktree；binary /tmp/air-502-router-fix.DPPJg8/router.staged。
- Go工具链/cache /tmp/air-502-go.79JQZk。
- 部署脚本/测试 /tmp/cpa-air502-deploy.FFiQiB。
- 最小探针脱敏JSON /tmp/cpa-websearch-probes.zWQ3cl。
- ephemeral compact诊断脚本 /tmp/air-compact-diagnostic.vPOqL1/diagnose_compact.py。
- 原App自动化草稿 /tmp/air-native-compact.JWV5wP/app_compact.py，尚未完成主agent审阅/实跑；绝不能直接认为安全可执行。
- Air传输暂存 /private/tmp/cpa-air502-staging.8t3Mai，仅非敏感构建产物/脚本。

## 恢复后剩余工作（现在不执行）

1. 重新锁生产基线并复核暂停后是否有其他部署/账号状态改变；查artifact SHA，临时文件消失则从已归档补丁重新隔离构建测试。
2. prepare和独立18327 canary；目录和普通Codex/Grok真实SSE通过后，用编译后的Router而非仅诊断注入，对两个完整ephemeral clone分别验contextCompaction + turn.completed以及无新search动作。大上下文可能需数分钟，不能把自设deadline当上游保护错误，避免重复长请求堆积。
3. 通过独立激活job/watchdog受控切换，仅Router；公开实际SSE与运行SHA/PID/四服务等验收完成。
4. 沿现有Air App writer对两个原thread原生/compact，先本机700/600备份rollout并记录prefixSHA，不跨机复制聊天正文。App inactive writer TTL3h，不得另开CLI直接resume争写。
5. deeplink已验证为codex://threads/<id>?hostId=local，指定ChatGPT.app避免旧Codex.app接管；/compact静态菜单为“压缩/压缩此聊天的上下文”。必须composer空且idle，选择真实Compact菜单，绝不覆盖草稿或把/compact当普通消息发送。只读检查发现当前未定位窗口有未发送输入，切到目标后必须重验。
6. 验原文件前缀不变、新compacted/非空摘要或replacement、投影contextCompaction新增，再原App完成禁止工具/写入的固定标记短回复。原thread失败→成功才可报告修好；不能用clone200代替。
7. 清理canary临时敏感配置，保留0700恢复备份；更新共享记忆，提交权按HOME规则交cc。当前未commit/push。

Air接入已验证为 ssh -J dev198 rayman.chen@RaymanMacBook-Air.local；日本VPS通过Air现有aliyun-jp别名。不得直连Air VIP 10.10.10.31:22，不猜新接线。凭据只用既有服务器受限环境文件/SSH配置指针，明文不进入报告/补丁/记忆。
