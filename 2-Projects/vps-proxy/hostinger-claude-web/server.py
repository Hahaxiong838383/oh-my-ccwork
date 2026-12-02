"""Private single-user terminal for the official Claude Code process."""
import asyncio
import contextlib
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import pty
import re
import select
import secrets
import shlex
import signal
import struct
import subprocess
import termios
import time
import uuid

from aiohttp import WSMsgType, web

import workspace

BASE = Path(__file__).resolve().parent
HOME = Path.home()
PROJECTS = HOME / "mycc/2-Projects"
CLI = HOME / ".local/bin/claude"
CONFIG = json.loads((HOME / ".config/hostinger-claude-web/access.json").read_text())
PORT = CONFIG["port"]
HOSTS = {f'{h}:{PORT}' for h in [CONFIG["address"], CONFIG["dns"]]}
peers = {}
writers = {}
input_locks = {}
identity_cache = {}
hist_lock = asyncio.Lock()
start_lock = asyncio.Lock()
hist_cache = (0, [])
history_version = 0
valid_name = re.compile(r'hostinger-claude|hcw-[a-f0-9]{12}')


async def run(*args, limit=512000, timeout=8):
    proc = await asyncio.create_subprocess_exec(*map(str, args), stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.DEVNULL)
    try:
        async with asyncio.timeout(timeout):
            buf = bytearray()
            while len(buf) <= limit:
                part = await proc.stdout.read(min(65536, limit + 1 - len(buf)))
                if not part:
                    break
                buf.extend(part)
            if len(buf) > limit:
                return 2, bytes(buf[:limit])
            return await proc.wait(), bytes(buf)
    finally:
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            await proc.communicate()


@web.middleware
async def guard(req, handler):
    if req.host not in HOSTS or req.remote not in CONFIG["peers"]:
        raise web.HTTPForbidden()
    if req.method not in {"GET", "HEAD"} or req.path == "/ws":
        if req.headers.get("Origin") != f"http://{req.host}":
            raise web.HTTPForbidden()
    if req.headers.get("Sec-Fetch-Site") == "cross-site" and req.path != "/":
        raise web.HTTPForbidden()
    if identity_cache.get(req.remote, 0) < time.monotonic():
        code, raw = await run("tailscale", "whois", "--json", req.remote)
        if code:
            raise web.HTTPForbidden()
        peer = json.loads(raw)
        if (str(peer["UserProfile"]["ID"]) != CONFIG["owner"] or
                peer["Node"]["StableID"] != CONFIG["peers"][req.remote]):
            raise web.HTTPForbidden()
        identity_cache[req.remote] = time.monotonic() + 20
    return await handler(req)


def shield(req, resp):
    cache = "private, no-cache" if req.path.endswith((".css", ".js")) else "no-store"
    resp.headers.update({"Cache-Control": cache, "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        "connect-src 'self' ws://" + req.host + "; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"})


async def headers(req, resp):
    shield(req, resp)


def projects():
    defaults = sorted(p for p in PROJECTS.iterdir() if p.is_dir() and not p.name.startswith(".")) if PROJECTS.is_dir() else []
    return list(dict.fromkeys([HOME, *defaults, *map(Path, workspace.selected_folders())]))


def process_record(pid):
    try:
        record = json.loads((HOME / f".claude/sessions/{int(pid)}.json").read_text())
        # procStart is Linux /proc/PID/stat field 22 in the CLI registry.
        start = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()[19]
        return record if record.get("pid") == int(pid) and str(record.get("procStart")) == start else {}
    except (OSError, ValueError, KeyError, IndexError):
        return {}


async def login_terminal_token(pid, pane):
    # Only a single, direct official CLI showing its sign-in chooser can use this path.
    proc = Path(f"/proc/{pid}")
    try:
        if (proc/"exe").resolve(strict=True).parent != CLI.resolve(strict=True).parent:
            return ""
        start = (proc/"stat").read_text().rsplit(") ", 1)[1].split()[19]
    except (OSError, IndexError):
        return ""
    rc, screen = await run("tmux", "capture-pane", "-p", "-t", pane)
    if rc or b"Select login method" not in screen or b"Claude account" not in screen:
        return ""
    return f"{pane}:{pid}:{start}"


async def sessions():
    rc, raw = await run("tmux", "list-sessions", "-F", "#{session_name}")
    data = []
    for key in raw.decode().splitlines() if rc == 0 else []:
        if not valid_name.fullmatch(key):
            continue
        rc, info = await run("tmux", "display-message", "-p", "-t", "="+key+":",
                             "#{pane_current_path}\t#{pane_pid}\t#{@hcw_title}\t#{@hcw_id}\t#{pane_id}\t#{session_windows}:#{window_panes}\t#{@hcw_dir}")
        if not rc:
            cwd, pid, title, sid, pane, layout, launch_dir = info.decode(errors="replace").rstrip("\n").split("\t")
            record = process_record(pid)
            current = record.get("sessionId") or sid
            login = await login_terminal_token(pid, pane) if not record and layout == "1:1" else ""
            data.append(dict(key=key, cwd=cwd, projectDir=launch_dir or record.get("cwd"), title=title or key, sid=current, pid=int(pid), loginToken=login,
                             managed=key.startswith("hcw-") and bool(record.get("sessionId")),
                             busy=record.get("status") != "idle"))
    return data


async def find(key):
    for s in await sessions():
        if s["key"] == key:
            return s
    raise web.HTTPNotFound(text="会话已结束")


async def history(refresh=False):
    global hist_cache
    async with hist_lock:
        if refresh or hist_cache[0] < time.monotonic():
            rc, raw = await run("node", BASE/"history.mjs", timeout=15, limit=1048576)
            if rc:
                raise web.HTTPServiceUnavailable(text="官方历史索引暂不可用")
            hist_cache = (time.monotonic()+25, json.loads(raw))
        return hist_cache[1]


async def state(req):
    return web.json_response(dict(live=await sessions(), projects=list(map(str, projects())), historyVersion=history_version, pinned=workspace.selected_folders(), defaultFolder=str(PROJECTS if PROJECTS.is_dir() else HOME)))


def ping_route(via):
    region = re.fullmatch(r"DERP\(([\w-]+)\)", via)
    if region:
        return {"kind": "derp", "region": region[1]}
    if via.startswith("peer-relay("):
        return {"kind": "peer-relay"}
    address, sep, port = via.rpartition(":")
    if sep and port.isdigit():
        with contextlib.suppress(ValueError):
            ipaddress.ip_address(address.strip("[]"))
            return {"kind": "direct"}
    return {"kind": "unknown"}


async def connection(req):
    # Probe only the authenticated caller. A cold peer can answer over DERP
    # before NAT traversal completes; use the last reply and retain the first.
    try:
        _, raw = await run("tailscale", "ping", "--c=3", "--until-direct=true",
                           "--timeout=2s", req.remote, timeout=10)
    except TimeoutError:
        raw = b""
    hops = re.findall(r"(?m)^pong from .+ via (.+) in \S+$", raw.decode(errors="replace"))
    paths = [ping_route(via) for via in hops]
    last = paths[-1] if paths else {"kind": "unknown"}
    return web.json_response({**last, "first": paths[0] if paths else None})


async def recent(req):
    return web.json_response(await history(refresh=req.query.get("refresh") == "1"))


async def preview(req):
    sid = req.query.get("id")
    if not any(row["id"] == sid for row in await history()):
        raise web.HTTPNotFound()
    rc, raw = await run("node", BASE/"history.mjs", sid, timeout=15)
    if rc:
        raise web.HTTPServiceUnavailable(text="暂时无法读取历史会话")
    return web.json_response(json.loads(raw))


async def launch(req):
    payload = await req.json()
    async with start_lock:
        live = await sessions()
        sid = payload.get("resume")
        title = str(payload.get("title", "")).strip()[:70]
        cwd = Path(payload.get("cwd") or str(HOME))
        args = [str(CLI)]
        if sid:
            entry = next((r for r in await history() if r["id"] == sid), None)
            if not entry:
                raise web.HTTPNotFound()
            for s in live:
                if s["sid"] == sid:
                    return web.json_response(s)
            if not entry.get("cwd") or not Path(entry["cwd"]).is_dir():
                raise web.HTTPConflict(text="原项目目录已不存在")
            cwd = Path(entry["cwd"])
            title = title or entry["title"]
            args += ["--resume", str(uuid.UUID(sid))]
        else:
            cwd = workspace.directory(str(cwd))
            sid = str(uuid.uuid4())
            args += ["--session-id", sid]
        if len(live) >= 8:
            raise web.HTTPConflict(text="已有 8 个运行会话，请先在闲置会话输入 /exit")
        title = "".join(c for c in title if c.isprintable()) or cwd.name
        if not payload.get("resume"):
            args.append("--name="+title)
        key = "hcw-"+uuid.uuid4().hex[:12]
        command = "exec /bin/bash -lc " + shlex.quote("exec "+shlex.join(args))
        rc, _ = await run("systemd-run", "--user", "--scope", "--quiet", "tmux", "new-session", "-d", "-s", key, "-c", cwd, "-x", "110", "-y", "32",
                          command, ";", "set-option", "-t", key, "@hcw_id", sid,
                          ";", "set-option", "-t", key, "@hcw_title", title,
                          ";", "set-option", "-t", key, "@hcw_dir", str(cwd),
                          ";", "set-option", "-t", key, "status", "off")
        if rc:
            raise web.HTTPServiceUnavailable(text="无法启动官方 CLI")
        return web.json_response({"key": key})


def registered_pids(sid):
    return {int(p.stem) for p in (HOME/".claude/sessions").glob("*.json")
            if p.stem.isdecimal() and process_record(p.stem).get("sessionId") == sid}


async def stop_cli(row, sid, login_token=None):
    # Pin the exact process before rechecking its live CLI identity.
    try:
        fd = os.pidfd_open(row["pid"])
    except ProcessLookupError:
        return
    try:
        record = process_record(row["pid"])
        if login_token is not None:
            latest = await find(row["key"])
            if not login_token or latest["loginToken"] != login_token or latest["pid"] != row["pid"] or process_record(row["pid"]):
                raise web.HTTPConflict(text="终端状态已变化，请重新打开会话菜单。")
        elif not row["managed"] or record.get("sessionId") != sid or record.get("status") != "idle":
            raise web.HTTPConflict(text="请等当前任务完成，或在官方终端输入 /exit，再从最近会话删除。")
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        poller = select.poll()
        poller.register(fd, select.POLLIN)
        if not await asyncio.to_thread(poller.poll, 6000):
            raise web.HTTPConflict(text="CLI 正在退出，历史仍保留。请稍后重试。")
    finally:
        os.close(fd)


async def manage_session(req):
    global hist_cache, history_version
    data = await req.json()
    action, sid, key = data.get("action"), data.get("sid"), data.get("key")
    if action not in {"rename", "delete", "close-login"}:
        raise web.HTTPBadRequest()
    title = data.get("title", "")
    if action == "rename" and (not isinstance(title, str) or not title.strip()
                               or len(title) > 70 or not title.isprintable()):
        raise web.HTTPBadRequest(text="名称需为 1 至 70 个可显示字符。")
    async with start_lock:
        live = await sessions()
        row = next((r for r in live if r["key"] == key), None)
        if key and (not row or row["sid"] != sid):
            raise web.HTTPConflict(text="会话已切换，请刷新列表后重试。")
        if action == "close-login":
            if not row or not row["loginToken"] or data.get("confirm") != row["loginToken"]:
                raise web.HTTPConflict(text="待授权终端已变化，请刷新后再试。")
            await stop_cli(row, sid, row["loginToken"])
            return web.json_response({"ok": True})
        if not sid and row and action == "rename":
            # Legacy SSH launcher does not always publish a Claude session UUID.
            rc, _ = await run("tmux", "set-option", "-t", key, "@hcw_title", title.strip())
            if rc:
                raise web.HTTPConflict(text="终端已退出")
            return web.json_response({"labelOnly": True})
        try:
            if str(uuid.UUID(sid)) != sid:
                raise ValueError()
        except (ValueError, TypeError, AttributeError):
            raise web.HTTPConflict(text="此终端尚未报告 Claude 会话 ID，请在 CLI 输入 /exit 后从最近会话操作。")
        matches = [r for r in live if r["sid"] == sid]
        if not key and matches:
            raise web.HTTPConflict(text="会话正在运行，请从运行中选择它。")
        if not row:
            entry = next((r for r in await history() if r["id"] == sid), None)
            if not entry:
                raise web.HTTPNotFound(text="会话已不在列表中")
            if action == "delete" and any(not r["sid"] and r["cwd"] == entry["cwd"] for r in live):
                raise web.HTTPConflict(text="这个项目有未报告会话 ID 的 SSH 终端，请先在该终端确认并退出。")
        empty_live = False
        if action == "delete":
            if data.get("confirm") != sid:
                raise web.HTTPBadRequest(text="请确认要删除的会话")
            pids = registered_pids(sid)
            if len(matches) > 1 or pids - ({row["pid"]} if row else set()):
                raise web.HTTPConflict(text="其他官方 CLI 正在使用这条会话，请先在该终端退出。")
            if row:
                rc, exists = await run("node", BASE/"history.mjs", "exists", sid)
                if rc:
                    raise web.HTTPServiceUnavailable(text="无法核对官方会话记录")
                empty_live = not json.loads(exists)
                await stop_cli(row, sid)
        args = [title.strip()] if action == "rename" else []
        async with hist_lock:
            hist_cache = (0, [])
            history_version = time.time_ns() // 1000000
            rc, _ = await run("node", BASE/"history.mjs", action, sid, *args, timeout=15)
            if rc == 3 and empty_live:
                # A never-used CLI may exit without writing a transcript.
                checked, exists = await run("node", BASE/"history.mjs", "exists", sid)
                if not checked and not json.loads(exists):
                    rc = 0
            if rc:
                raise web.HTTPConflict(text="官方 SDK 未能完成操作，请刷新会话列表后重试。")
        if row and action == "rename":
            await run("tmux", "set-option", "-t", key, "@hcw_title", title.strip())
        return web.json_response({"ok": True})


async def review(req):
    s = await find(req.query.get("key"))
    base = ["git","--no-optional-locks","-C",s["cwd"]]
    rc, _ = await run(*base, "rev-parse", "--show-toplevel")
    if rc:
        return web.json_response({"git": False})
    _, branch = await run(*base,"rev-parse","--abbrev-ref","HEAD")
    output = []
    for label, extra in [("已暂存", ["--cached"]), ("未暂存", [])]:
        rc, raw = await run(*base, "diff", "--no-ext-diff", "--no-textconv", "--no-color", *extra, limit=96000)
        if raw:
            output.append(dict(label=label, text=raw.decode(errors="replace"), limited=bool(rc)))
    rc, raw = await run(*base, "ls-files","--others","--exclude-standard","-z",limit=16000)
    if raw:
        output.append(dict(label="未跟踪文件", text=raw.decode(errors="replace").replace("\0","\n"), limited=bool(rc)))
    return web.json_response(dict(git=True, branch=branch.decode().strip(), sections=output))


def window_size(master, cols, rows):
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH",max(5,min(150,int(rows))),
                max(20,min(360,int(cols))),0,0))


async def role(key):
    for ws in list(peers.get(key, {})):
        if not ws.closed:
            await ws.send_json(dict(type="role", writer=writers.get(key) is ws,
                                    lease=ws["lease"] if writers.get(key) is ws else None))


async def prompt_value(pane, *, ignore_suggestion=False):
    """Read the editor around the live cursor, excluding previous user turns."""
    rc, position = await run("tmux", "display-message", "-p", "-t", pane, "#{cursor_x} #{cursor_y} #{pane_height}")
    if rc or not position.strip():
        return None
    x, y, height = map(int, position.split())
    rc, raw = await run("tmux", "capture-pane", "-p", "-S", "-128", "-t", pane)
    lines = raw.decode(errors="replace").splitlines()
    cursor = len(lines) - height + y
    if rc or not 0 <= cursor < len(lines):
        return None
    # On short screens the CLI scrolls the first lines of a long draft and
    # labels the upper border "↑ … more". The visible tail still belongs to
    # the editor even though the prompt glyph has scrolled out of view.
    borders = [i for i, line in enumerate(lines) if line.lstrip().startswith("───")]
    if len(borders) < 2:
        return None
    top, bottom = borders[-2:]
    if not top < cursor <= bottom or bottom <= top + 1:
        return None
    block = [line.strip() for line in lines[top+1:bottom]]
    if block[0].startswith("❯"):
        block[0] = block[0][1:].strip()
    elif "↑" not in lines[top]:
        return None
    value = "".join(block).replace("\xa0", " ").strip()
    if ignore_suggestion and x == 2 and value.startswith("Try "):
        return ""
    return value


async def compose(req):
    key = req.query.get("key", "")
    nonce = req.headers.get("X-Request-Id", "")
    if not re.fullmatch(r"[0-9a-f]{32}", nonce):
        raise web.HTTPBadRequest(text="无效的发送编号。")
    sender = writers.get(key)
    def check_owner():
        if (sender is None or sender.closed or writers.get(key) is not sender
                or sender["remote"] != req.remote
                or not secrets.compare_digest(sender["lease"], req.headers.get("X-Writer", ""))):
            raise web.HTTPConflict(text="输入权已变化，请接管目标会话后再发送。")
    check_owner()
    if workspace.receipt(nonce, key):
        return web.json_response({"sent": True})
    lock = input_locks[key]
    async with workspace.receive_draft(req, check_owner) as (text, paths, temp):
        async with lock:
            check_owner()
            if workspace.receipt(nonce, key):
                return web.json_response({"sent": True})
            row = await find(key)
            rc, info = await run("tmux", "display-message", "-p", "-t", "="+key+":",
                                 "#{pane_id} #{pane_pid}")
            if rc or not info.strip():
                raise web.HTTPConflict(text="终端已关闭。")
            pane, pid = info.decode().split()
            def ready():
                rec = process_record(pid)
                return row["sid"] and rec.get("sessionId") == row["sid"] and rec.get("status") == "idle"
            before = await prompt_value(pane, ignore_suggestion=True)
            if not ready() or before != "":
                raise web.HTTPConflict(text="请先完成官方终端当前的操作，或清空已有输入，再发送草稿。")
            dest = workspace.UPLOADS / nonce
            references = " ".join("@"+str(dest/p) for p in paths)
            message = (text.strip() or "请查看附件。") + (" " + references + " " if references else "")
            # tmux's private paste buffer is loaded through stdin, keeping user text out of argv.
            buf = "hcw-"+nonce
            proc = await asyncio.create_subprocess_exec("tmux","load-buffer","-b",buf,"-",
                                                        stdin=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            await proc.communicate(message.encode())
            if proc.returncode:
                raise web.HTTPConflict(text="终端暂时无法接收草稿。")
            try:
                check_owner()
                workspace.remember(nonce, key, sent=False)
                if paths:
                    temp.rename(dest)
                rc, _ = await run("tmux","paste-buffer","-p","-d","-b",buf,"-t",pane)
                if rc:
                    raise web.HTTPConflict(text="投递状态待核对，请查看终端。")
                # Wait for the official TUI to render the paste before issuing Return.
                for _ in range(25):
                    await asyncio.sleep(0.08)
                    value = await prompt_value(pane)
                    if value and value != before and (value.startswith(message.strip()[:10]) or
                                                      value.startswith("[Pasted text") or
                                                      value.endswith(message.strip()[-10:])):
                        break
                else:
                    raise web.HTTPConflict(text="未确认 CLI 已接收草稿，请查看终端。")
                check_owner()
                if not ready():
                    raise web.HTTPConflict(text="终端状态已变化，请查看草稿。")
                rc, _ = await run("tmux","send-keys","-t",pane,"Enter")
                if rc:
                    raise web.HTTPConflict(text="未确认提交，请查看终端。")
                workspace.remember(nonce, key, sent=True)
            finally:
                await run("tmux","delete-buffer","-b",buf)
    return web.json_response({"sent": True})


async def stream(req):
    key = (await find(req.query.get("key")))["key"]
    ws = web.WebSocketResponse(heartbeat=25, max_msg_size=131072, compress=False)
    await ws.prepare(req)
    master, slave = pty.openpty()
    tty = os.ttyname(slave)
    initial = key not in writers
    def child_tty():
        os.setsid()
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    try:
        env = {**os.environ, "TERM":"xterm-256color", "LANG":"C.UTF-8"}
        args = ["tmux","attach-session","-f","ignore-size" if not initial else "!ignore-size","-t","="+key]
        proc = subprocess.Popen(args, stdin=slave, stdout=slave, stderr=slave, preexec_fn=child_tty, env=env)
    except BaseException:
        os.close(master)
        raise
    finally:
        os.close(slave)
    os.set_blocking(master,False)
    loop = asyncio.get_running_loop()
    readable = asyncio.Event()
    ws["lease"] = secrets.token_urlsafe(24)
    ws["remote"] = req.remote
    lock = input_locks.setdefault(key, asyncio.Lock())
    clients = peers.setdefault(key,{})
    clients[ws] = tty
    if initial:
        writers[key] = ws

    async def pump():
        try:
            while True:
                readable.clear()
                loop.add_reader(master, readable.set)
                try:
                    await readable.wait()
                finally:
                    loop.remove_reader(master)
                try:
                    chunk = os.read(master,32768)
                except BlockingIOError:
                    continue
                if not chunk:
                    break
                await ws.send_bytes(chunk)
        except (ConnectionError,OSError):
            pass
        finally:
            await ws.close()

    task = asyncio.create_task(pump())
    try:
        await role(key)
        async for msg in ws:
            if msg.type == WSMsgType.BINARY:
                async with lock:
                    if writers.get(key) is ws:
                        view = memoryview(msg.data)
                        while view:
                            try:
                                view = view[os.write(master,view):]
                            except BlockingIOError:
                                await asyncio.sleep(.01)
                                if writers.get(key) is not ws:
                                    break
            elif msg.type == WSMsgType.TEXT:
                data = json.loads(msg.data)
                if data.get("type") == "latency" and isinstance(data.get("seq"), int):
                    await ws.send_json({"type": "latency", "seq": data["seq"]})
                elif data.get("type") == "resize":
                    window_size(master,data["cols"],data["rows"])
                elif data.get("type") == "take":
                    async with lock:
                        ws["lease"] = secrets.token_urlsafe(24)
                        writers[key] = ws
                    for client, path in list(clients.items()):
                        await run("tmux","refresh-client","-t",path,"-f",
                                  "!ignore-size" if client is ws else "ignore-size")
                    await role(key)
    finally:
        clients.pop(ws,None)
        if writers.get(key) is ws:
            writers.pop(key,None)
        if not clients:
            peers.pop(key,None)
            input_locks.pop(key,None)
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError,ConnectionError):
            await task
        loop.remove_reader(master)
        os.close(master)
        if proc.poll() is None:
            with contextlib.suppress(ProcessLookupError):
                proc.terminate()
        await asyncio.to_thread(proc.wait)
        await role(key)
    return ws


def file(path):
    async def serve(req):
        return web.FileResponse(BASE/path)
    return serve


app = web.Application(middlewares=[guard],client_max_size=8192)
app.on_response_prepare.append(headers)
for url, path in {"/":"public/index.html","/app.css":"public/app.css","/app.js":"public/app.js",
                  "/xterm.js":"node_modules/@xterm/xterm/lib/xterm.js",
                  "/fit.js":"node_modules/@xterm/addon-fit/lib/addon-fit.js",
                  "/xterm.css":"node_modules/@xterm/xterm/css/xterm.css"}.items():
    app.router.add_get(url,file(path))
app.add_routes([web.get("/api/state",state),web.get("/api/connection",connection),web.get("/api/history",recent),web.get("/api/preview",preview),web.post("/api/session",launch),
                web.post("/api/session/manage",manage_session), web.post("/api/compose",compose),
                web.get("/api/directories",workspace.browse), web.post("/api/directories/create",workspace.create_folder),
                web.post("/api/directories/select",workspace.select_folder),
                web.get("/api/review",review),web.get("/ws",stream)])
if __name__ == "__main__":
    workspace.initialize()
    web.run_app(app,host=CONFIG["address"],port=PORT,access_log=None)
