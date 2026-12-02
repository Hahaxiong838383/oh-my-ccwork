# Hostinger Claude Web

通过浏览器接入 VPS 上的官方 Claude Code。左栏展示 tmux 里的运行会话和官方 SDK 找到的历史会话。主页保留官方终端，选择“检查改动”后展开当前目录的 Git 差异。主题跟随系统外观。终端的权限确认、模型与登录状态都由 VPS 上的官方 CLI 管理。

## 日常使用

两台电脑都先连接 Tailscale，再访问部署回执里的私网网址。如果 SSH 中运行着名为 `hostinger-claude` 的 tmux 会话，可以点它接回终端。点左上方新建按钮可以选择主目录或项目目录，首次打开项目时由 CLI 显示信任提示。

换电脑时，在第二台电脑的“运行中”点同名会话。第一台还开着时，第二台先以只读方式接入。点“接管输入”后，第一台的网页变成只读。关掉标签页会释放网页输入权，VPS 上的 Claude 继续运行。输入权协调覆盖此 Web 服务，直接使用 SSH/tmux 的客户端仍保留原生输入权。

“最近”展示最多 200 条本地历史。点一条可预览开头的对话，再点“接回会话”用官方 `--resume` 打开。找正在 SSH 里运行的会话时，优先点“运行中”。机器重启会结束活进程，可从“最近”恢复已保存的对话。网页的任务、记忆、用量和检查点入口提供官方命令，在准备好的 CLI 输入行粘贴并回车。终端内运行 `/help` 可查看当前版本支持的操作。

## 安装与恢复

服务依赖已登录 Tailscale 的 Linux 主机、tmux、systemd 用户服务、Python 3.11+、aiohttp、Node、npm 和用户自己的官方 CLI。CLI 路径为 `~/.local/bin/claude`，新会话通过登录 shell 继承该用户的环境。Tailscale 私网访问采用设备白名单，同时校验 tailnet 用户 ID 与节点身份。

将本目录的源码放到 `~/mycc/2-Projects/hostinger-claude-web/`。在 Ubuntu 上安装 `python3-aiohttp` 和 `tmux`，切换到源码目录后执行。下面的环境变量应填三台客户端在 Tailscale 中的实际 IPv4。

```bash
hostinger-build npm ci --omit=optional --ignore-scripts --no-audit --no-fund
python3 configure-access.py "$AIR_TAIL_IP" "$WINDOWS_TAIL_IP" "$STUDIO_TAIL_IP"
install -Dm644 hostinger-claude-web.service ~/.config/systemd/user/hostinger-claude-web.service
sudo loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now hostinger-claude-web
```

`hostinger-build` 是本 VPS 已部署的构建资源限制器。其他主机可直接使用同一条 npm 命令。依赖仅在安装或升级时下载，网页的字体、终端脚本与样式全部由 VPS 提供。

服务仅监听 VPS 的 Tailscale IPv4，默认端口 17865。入口格式为 `http://<VPS 的 Tailscale IPv4>:17865/`，走 WireGuard 加密的 tailnet 链路。浏览器会显示 HTTP 的“非安全”提示。新设备需由同一 Tailscale 用户拥有，重新运行配置脚本时应传入**完整**设备清单，然后重启用户服务。保留配置的备份位置为 `~/.config/hostinger-claude-web/access.json`。

## 检查

```bash
systemctl --user status hostinger-claude-web
ss -ltn | grep ':17865 '
tmux list-sessions
journalctl --user -u hostinger-claude-web -n 25
```

访问返回 403 时先检查浏览器所在电脑的 Tailscale 设备身份、代理是否绕过私网、以及地址栏是否使用配置的主机和端口。网页连接断开会尝试重连。检查改动只读展示暂存、未暂存差异及未跟踪文件名；大差异有长度上限。停用 Web 入口可用 `systemctl --user disable --now hostinger-claude-web`。

每条会话右侧的「⋯」可重命名或删除。网页调用官方 SDK 的 `renameSession` 和 `deleteSession`，删除前会显示目标名称并要求确认。空闲的 Web 终端可以直接结束并删除；正在执行任务时先等待完成。旧 SSH 终端若未报告官方会话 ID，网页可改其侧栏名称，官方对话名称请用 `/rename` 修改。退出后可到「最近」管理历史。

若官方 CLI 尚停在登录方式选择页，打开该行「⋯」→「结束待授权终端」→「确认结束终端」。这会关闭选中的登录进程，并保留已保存的对话。

## 项目列表和连接延迟

左侧按 VPS 上的实际项目目录归组。运行会话优先使用启动时的目录，历史会话采用官方 SDK 返回的工作目录。同一个会话 ID 只显示一次；不同的 Git worktree 分别显示。点目录名展开或收起，浏览器会记住选择。点可启动目录旁的加号，会在新建对话框预选该目录。「会话操作」位于左侧导航。

「连接信息」按需从 Hostinger 探测当前浏览器所在的 Tailscale 设备，同时在当前终端 WebSocket 上测五次往返。路径显示最近一次收到回复的类型，冷连接从中继转为直连时会显示变化；超时会显示未测得。网页沿用 Tailscale 自动选路。DMIT 11449 是单独的 SSH 入口。

点左栏「项目目录」旁的「选择文件夹」，可以逐级浏览 VPS，也可以输入绝对路径或 `~/` 路径后点「前往」。要建项目，先进入其父目录，填写新文件夹名称，点「新建文件夹」，然后点「使用此目录」。选过的目录保存在 VPS 上，两台电脑都能看到，即使里面还没有会话。点目录旁的「＋」即可从那里启动官方 CLI。在「新建会话」对话框也能打开同一个选择器。

## 本地输入和附件

1. 本地输入默认开启，可以在「连接信息」中开关。进入目标会话，如页面显示只读，先点「接管输入」。
2. 在终端下方输入单行消息，或点「添加附件」选择电脑上的文件。可以一次选多个、移除选错的文件，也可以只发附件。发送前的草稿暂存在当前标签页中。
3. 点一次「发送到终端」。网页把附件上传至 VPS，把正文和文件引用交给当前官方 CLI，并自动回车。显示「已提交到官方 CLI」后，可直接看终端回复。如果终端已有未发送的内容，或正在询问是否信任目录、是否允许操作，先处理终端里的提示。

每次最多 8 个附件，单个上限 32 MiB，合计上限 64 MiB。VPS 剩余空间低于 2 GiB 时会停止接收附件。已发送的文件保存在 `~/.local/share/hostinger-claude-web/attachments/`，同名文件分开存放。换电脑接回会话后仍可引用同一份文件；清理该目录会影响历史会话访问附件。项目目录列表和投递记录位于同级的 `workspace.db`。
