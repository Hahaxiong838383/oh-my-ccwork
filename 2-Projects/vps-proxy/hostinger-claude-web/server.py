"""Private single-user terminal for the official Claude Code process."""
import asyncio
import contextlib
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import shlex
import signal
import struct
import subprocess
import termios
import time
import uuid

from aiohttp import WSMsgType, web

BASE = Path(__file__).resolve().parent
HOME = Path.home()
PROJECTS = HOME / "mycc/2-Projects"
CLI = HOME / ".local/bin/claude"
CONFIG = json.loads((HOME / ".config/hostinger-claude-web/access.json").read_text())
PORT = CONFIG["port"]
HOSTS = {f'{h}:{PORT}' for h in [CONFIG["address"], CONFIG["dns"]]}
peers = {}
writers = {}
identity_cache = {}
hist_lock = asyncio.Lock()
start_lock = asyncio.Lock()
hist_cache = (0, [])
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
    return [HOME] + sorted(p for p in PROJECTS.iterdir() if p.is_dir() and p.resolve() == p
                           and not p.name.startswith("."))


def session_uuid(pid):
    try:
        record = json.loads((HOME / f".claude/sessions/{int(pid)}.json").read_text())
        return str(uuid.UUID(record["sessionId"]))
    except (OSError, ValueError, KeyError):
        return ""


async def sessions():
    rc, raw = await run("tmux", "list-sessions", "-F", "#{session_name}")
    data = []
    for key in raw.decode().splitlines() if rc == 0 else []:
        if not valid_name.fullmatch(key):
            continue
        rc, info = await run("tmux", "display-message", "-p", "-t", "="+key+":",
                             "#{pane_current_path}\t#{pane_pid}\t#{@hcw_title}\t#{@hcw_id}")
        if not rc:
            cwd, pid, title, sid = info.decode(errors="replace").rstrip("\n").split("\t", 3)
            data.append(dict(key=key, cwd=cwd, title=title or key, sid=session_uuid(pid) or sid))
    return data


async def find(key):
    for s in await sessions():
        if s["key"] == key:
            return s
    raise web.HTTPNotFound(text="会话已结束")


async def history():
    global hist_cache
    async with hist_lock:
        if hist_cache[0] < time.monotonic():
            rc, raw = await run("node", BASE/"history.mjs", timeout=15, limit=1048576)
            if rc:
                raise web.HTTPServiceUnavailable(text="官方历史索引暂不可用")
            hist_cache = (time.monotonic()+25, json.loads(raw))
        return hist_cache[1]


async def state(req):
    return web.json_response(dict(live=await sessions(), projects=list(map(str, projects()))))


async def recent(req):
    return web.json_response(await history())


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
            if cwd not in projects():
                raise web.HTTPBadRequest(text="请选择现有项目目录")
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
                          ";", "set-option", "-t", key, "status", "off")
        if rc:
            raise web.HTTPServiceUnavailable(text="无法启动官方 CLI")
        return web.json_response({"key": key})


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
            await ws.send_json(dict(type="role", writer=writers.get(key) is ws))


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
                if data.get("type") == "resize":
                    window_size(master,data["cols"],data["rows"])
                elif data.get("type") == "take":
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
app.add_routes([web.get("/api/state",state),web.get("/api/history",recent),web.get("/api/preview",preview),web.post("/api/session",launch),
                web.get("/api/review",review),web.get("/ws",stream)])
if __name__ == "__main__":
    web.run_app(app,host=CONFIG["address"],port=PORT,access_log=None)
