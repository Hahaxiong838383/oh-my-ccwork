# Codeg 会话 67 反复 Reconnecting：调度层恢复修复

2026-10-13，codex（OpenAI）。状态：调度层修复已部署并验收；OpenAI 上游偶发执行错误仍存在，不能宣称永久根治。

## 已确认的原因

- 用户原会话为家 Ubuntu home-studio 的 Codeg #67，native thread `01a0b1cc-5726-7d80-94f7-d16c95bfcab5`；不是公司 MacStudio。真实运行模型为 `gpt-6.1-sol` / max / Fast；数据库摘要中的 `gpt-6-astra` 过时。
- 原线程日志与日本 CPA 请求 trace 对齐，确认上游 `502 / server_error / upstream execution failed`。没有对应的 Codeg WebSocket 服务重启证据，不能解释为 EasyTier 或前端网络断线。
- 完整历史隔离 fork（约 1.49 MB、230 input items）实际抓到 HTTP 200 SSE：`response.created` → `response.in_progress` → `error`，没有正文、工具调用或 `response.completed`。旧 Router 按 HTTP 状态和 EOF 判成功，导致 Codex 报 `stream closed before response.completed`，界面显示 Reconnecting。
- Fast/default 对照均失败；故障时上下文未满。相同账号也有完成事件，不能外推账号失效，不改模型、推理强度、代理或凭据。
- 缓存键对照曾出现旧键失败、新键完成；两次请求只改 `prompt_cache_key` 且使用同一 Pro 账号。但随后新键也失败、旧键也成功。因此缓存键只是有界恢复手段，不能确定为唯一根因；OpenAI 内部产生 generic server_error 的具体实现原因不可见。

## 实际修改

只修改 CPA Smart Router，保持 CLIProxyAPI 官方 `8.0.22 / 67465884`（PID 634037）和 Codeg 服务运行。

1. Responses SSE 必须收到有效完成事件；终止错误和 EOF 缺完成事件均计失败，不能以 HTTP 200 计成功。
2. 仅缓冲 created/in_progress/queued 和注释。正文、工具项、未知事件立即交付，交付后不重放。启动缓冲上限 1 MiB / 128 帧 / 2 分钟；到上限即交付并禁止重放。
3. 无内容交付的 transient server_error / rate-limit / EOF 可同后端重试一次，等待 12 秒。失败预算用完返回明确 JSON HTTP 错误，交给 Codex 原有 HTTP 重试机制；不伪造 completed。
4. 仅安全重试时可更新已有 `prompt_cache_key`；完整历史、工具、模型、effort、service_tier 保留。成功的恢复键按客户端＋模型＋候选＋原键隔离，内存保留 1 小时、最多 4096 项；只在恢复成功后记忆，重启后重新建立。带 previous_response_id 的链不改缓存键。
5. 上游请求使用客户端 context；取消不继续占用模型请求，Responses 客户端取消不惩罚上游。
6. 候选路由依据 retryable 判断继续，修正 429 被提前当作已交付请求返回的旧分支。

生产新增配置（原有 auth_unavailable 恢复配置保留）：

```json
{
  "responses_stream_retries": 1,
  "responses_stream_retry_delay_ms": 12000,
  "responses_stream_refresh_cache_on_retry": true
}
```

## 验证及边界

- handler 回归采用真实失败事件结构，覆盖 early error/EOF、预算用尽、validation error 不重试、正文/工具/未知事件后不重放、CRLF/多行/末尾无分隔帧、usage、取消、Chat 透明转发、缓存键作用域与到期、stateful chain、缓冲上限。`go test -race -timeout 45s ./cmd/router`、`go vet ./...` 通过。
- 隔离 18327 与公开 smart-api 均用原生 app-server 的 ephemeral fork，保留原历史，禁用业务工具，未向原会话注入测试消息。原会话数据库和 rollout 未修改。
- 00:29—00:31 公开完整历史探针：Router 确实记录两次 SSE bootstrap server_error 为 502（13.031 / 13.440 秒），预算用尽对客户端返回 JSON 502；原生端按 HTTP 机制再试，最终收到 response.completed、native turn status=completed，未出现原来的 native stream-disconnect error 通知。这同时证明上游错误尚存，不能用最终成功掩盖失败样本。
- 公开 Grok 4.7 返回完整 completed 及预期 marker，约 3.07 秒。带 client_version 的模型目录 200、41 项、包含 gpt-6.1-sol；没有空壳 200。
- 正式 Router PID 728104，实际运行 exe SHA256：`99f478a6d5c31ea715c97f0530039752fc7162afcf7ad7cf6247a663c23f42ed`，NRestarts=0。CPA 核心 PID 未变。
- Nginx 临时切到已验隔离实例，旧 8327 请求连接归零后替换 Router，再恢复原 Nginx 上游地址。部署期间设磁盘持久化自动回滚 timer，验收后撤销；隔离实例无连接后停止。
- 原会话当前为 pending_review，原 ID/历史保留，未擅自续跑业务。原前端下一次交互仍需使用者体验确认；无法保证外部上游从此不再出错。

## 产物、源码基线与回退

- [源码补丁](2026-10-13-codeg-stream-recovery.patch)，3 个 Go 文件；SHA256 `280f3180534cfc058a9446cd7187c3aab08cc62cb4736a5a0a73ed3de7f8a920`，在实际构建源上 reverse apply check 通过。
- 补丁基于 mycc origin/main `23024920dfc26f2e72ff17870055d214091cf464`，基线 main.go SHA256 `0f16f54967eae5674195f44fcc191be315e98c7c05bef43ad26bf6e47c6f1d36`，与 Air 当前该源码逐字匹配，包含 e5d4a866 auth_unavailable 修复。home-studio 主 checkout 的旧 main.go 不可直接用来重建或覆盖生产。
- 补丁、报告已归档；未直接 commit/push mycc 或共享运行态仓，仍由 cc 按既有提交分工收口。本次没有恢复用户暂停的 10-08 Air ChatGPT App 排障任务。
- 服务器备份和部署助手：`/opt/cpa-smart-router/repairs/20261013-codeg-stream/`；旧二进制 SHA256 `9d18c3d1fbe19a908533ac2106ab2d9a581d0f0afad1f35caab8c3e13aea57a1`。配置备份按 600 保存，不抄入仓或记忆。
- 部署期间 timer 调用 `deploy.py rollback`，已验收 marker 存在时默认不回退。若以后明确决定人工回退，先安排请求排空，再执行 `python3 .../deploy.py rollback --force`；助手先核对各文件为本次已知版本，防止覆盖后来变更。备份载荷与 SHA 已核验，未在业务流量中演练强制回退。
