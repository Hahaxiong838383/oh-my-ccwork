"""VPS project selection and private storage for files explicitly attached to a prompt."""
import contextlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
import unicodedata

from aiohttp import web

STORE = Path.home() / ".local/share/hostinger-claude-web"
UPLOADS = STORE / "attachments"
MIB = 1024 * 1024
MAX_FILE = 32 * MIB
MAX_TOTAL = 64 * MIB
MAX_FILES = 8


@contextlib.contextmanager
def database():
    with contextlib.closing(sqlite3.connect(STORE/"workspace.db")) as db, db:
        yield db


def initialize():
    UPLOADS.mkdir(mode=0o700, parents=True, exist_ok=True)
    with database() as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS folders (path TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS submissions (
                id TEXT PRIMARY KEY, session TEXT NOT NULL, sent INTEGER NOT NULL
            );
        """)


def selected_folders():
    with database() as db:
        return [r[0] for r in db.execute("SELECT path FROM folders ORDER BY path") if os.path.isdir(r[0])]


def directory(value):
    if not isinstance(value, str) or not value or not value.isprintable():
        raise web.HTTPBadRequest(text="请输入 VPS 上的绝对路径或 ~/ 路径。")
    path = Path(value).expanduser() if value == "~" or value.startswith("~/") else Path(value)
    if not path.is_absolute():
        raise web.HTTPBadRequest(text="请输入 VPS 上的绝对路径或 ~/ 路径。")
    try:
        path = path.resolve(strict=True)
        if not path.is_dir() or not os.access(path, os.R_OK | os.X_OK):
            raise PermissionError()
    except (OSError, RuntimeError):
        raise web.HTTPBadRequest(text="目录不存在，或当前 VPS 用户无法访问。")
    if not str(path).isprintable():
        raise web.HTTPBadRequest(text="目录路径含不可显示字符。")
    return path


async def browse(req):
    path = directory(req.query.get("path", str(Path.home())))
    show_hidden = req.query.get("hidden") == "1"
    try:
        with os.scandir(path) as it:
            dirs = []
            for entry in it:
                if not entry.name.isprintable() or (entry.name.startswith(".") and not show_hidden):
                    continue
                with contextlib.suppress(OSError):
                    if entry.is_dir():
                        dirs.append(entry.name)
    except OSError:
        raise web.HTTPForbidden(text="当前 VPS 用户无法列出这个目录。")
    return web.json_response(dict(path=str(path), parent=str(path.parent), dirs=sorted(dirs, key=str.casefold)))


async def select_folder(req):
    data = await req.json()
    path = directory(data.get("path"))
    with database() as db:
        db.execute("INSERT OR IGNORE INTO folders VALUES (?)", (str(path),))
    return web.json_response({"path": str(path)})


async def create_folder(req):
    data = await req.json()
    parent = directory(data.get("parent"))
    name = data.get("name")
    if not isinstance(name, str) or not name.strip() or not name.isprintable() or name in {".",".."} or "/" in name:
        raise web.HTTPBadRequest(text="请输入单个文件夹名称。")
    path = parent/name
    try:
        path.mkdir(mode=0o700)
    except FileExistsError:
        raise web.HTTPConflict(text="该名称已存在，请选择现有目录或换个名称。")
    except OSError:
        raise web.HTTPBadRequest(text="创建失败，请检查目录权限、名称长度和磁盘空间。")
    return web.json_response({"path": str(path)})


def receipt(request_id, session):
    with database() as db:
        row = db.execute("SELECT session, sent FROM submissions WHERE id=?", (request_id,)).fetchone()
    if row and row != (session, 1):
        raise web.HTTPConflict(text="上一笔发送状态待核对，请查看终端；为避免重复提交，此请求不会再投递。")
    return bool(row)


def remember(request_id, session, *, sent):
    with database() as db:
        if sent:
            db.execute("UPDATE submissions SET sent=1 WHERE id=? AND session=?", (request_id, session))
        else:
            db.execute("INSERT INTO submissions VALUES (?, ?, 0)", (request_id, session))


def attachment_name(raw):
    name = unicodedata.normalize("NFC", raw.replace("\\", "/").split("/")[-1])
    name = re.sub(r"[^\w.\-]+", "_", name).lstrip(".")
    return name.encode()[:190].decode(errors="ignore") or "attachment"


@contextlib.asynccontextmanager
async def receive_draft(req, check_owner):
    if req.content_length is not None and req.content_length > MAX_TOTAL + 256*1024:
        raise web.HTTPBadRequest(text="每次上传合计限 64 MiB。")
    try:
        reader = await req.multipart()
    except (ValueError, KeyError):
        raise web.HTTPBadRequest(text="无效的附件请求。")
    meta = await reader.next()
    if meta is None or meta.name != "draft":
        raise web.HTTPBadRequest(text="缺少草稿。")
    raw = bytearray()
    while part := await meta.read_chunk(8192):
        raw.extend(part)
        if len(raw) > 32768:
            raise web.HTTPBadRequest(text="草稿过长。")
    try:
        data = json.loads(raw)
        text, names = data["text"], data["names"]
    except (ValueError, KeyError, TypeError):
        raise web.HTTPBadRequest(text="草稿格式无效。")
    if (not isinstance(text, str) or len(text)>4000 or re.search(r"[\x00-\x1f\x7f-\x9f]", text)
            or not isinstance(names, list) or len(names)>MAX_FILES
            or not all(isinstance(s,str) and 0<len(s)<=512 for s in names)
            or not (text.strip() or names)):
        raise web.HTTPBadRequest(text="请填写单行文字或选择最多 8 个附件。")
    paths, total = [], 0
    with tempfile.TemporaryDirectory(dir=UPLOADS, prefix=".pending-") as temp:
        for i, name in enumerate(names):
            part = await reader.next()
            if part is None or part.name != "file":
                raise web.HTTPBadRequest(text="附件传输不完整。")
            relative = Path(str(i+1)) / attachment_name(name)
            target = Path(temp)/relative
            target.parent.mkdir()
            size = 0
            with target.open("xb") as out:
                while chunk := await part.read_chunk(128 * 1024):
                    check_owner()
                    total += len(chunk)
                    size += len(chunk)
                    if size > MAX_FILE or total > MAX_TOTAL:
                        raise web.HTTPBadRequest(text="单个附件限 32 MiB，每次合计限 64 MiB。")
                    if shutil.disk_usage(UPLOADS).free < 2*1024*MIB:
                        raise web.HTTPInsufficientStorage(text="VPS 剩余空间低于 2 GiB。")
                    out.write(chunk)
            paths.append(relative)
        if await reader.next() is not None:
            raise web.HTTPBadRequest(text="附件数量不符。")
        yield text, paths, Path(temp)
