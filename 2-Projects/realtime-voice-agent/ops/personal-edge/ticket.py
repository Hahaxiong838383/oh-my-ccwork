"""Device registry and LiveKit ticket service for the personal edge."""
import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


STATE = Path("/var/lib/personal-edge-ticket/devices.sqlite3")
URL = os.environ.get("PERSONAL_EDGE_PUBLIC_URL", "wss://60.205.5.246:18784")
ORIGIN = URL.replace("wss:", "https:")
AGENT = "personal-xiaoke"
LIFETIME = 120
ISSUE_INTERVAL = 3
HANDOFF = os.environ.get("PERSONAL_HANDOFF_ENABLED") == "1"
CLAIM_ID = re.compile(r"[a-f0-9]{32}")
ROOM = re.compile(r"pv-[a-f0-9]{32}")
ID = re.compile(r"[a-z0-9][a-z0-9-]{0,31}")
BEARER = re.compile(r"(?i:Bearer) (pv1_[a-f0-9]{64})")


def database():
    db = sqlite3.connect(STATE, timeout=5)
    db.execute("""
        CREATE TABLE IF NOT EXISTS devices (
            owner TEXT NOT NULL,
            device TEXT NOT NULL,
            digest BLOB UNIQUE NOT NULL,
            revoked_at INTEGER,
            last_ticket INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (owner, device)
        )
    """)
    if HANDOFF:
        db.execute("""CREATE TABLE IF NOT EXISTS voice_floor (
            owner TEXT PRIMARY KEY, epoch INTEGER NOT NULL, room TEXT, device TEXT,
            worker TEXT, reserved_until INTEGER, next_device TEXT, claim TEXT, previous_room TEXT
        )""")
    return db


def digest(credential):
    return hashlib.sha256(credential.encode("ascii")).digest()


def reserve(db, owner, device, now, previous=None, claim=None):
    room = "pv-" + secrets.token_hex(16)
    db.execute("""INSERT INTO voice_floor(owner,epoch,room,device,reserved_until,previous_room,claim)
        VALUES(?,1,?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET
        epoch=voice_floor.epoch+1,room=excluded.room,device=excluded.device,worker=NULL,
        reserved_until=excluded.reserved_until,next_device=NULL,previous_room=excluded.previous_room,claim=excluded.claim""",
        (owner, room, device, now+LIFETIME+60, previous, claim))
    epoch = db.execute("SELECT epoch FROM voice_floor WHERE owner=?", (owner,)).fetchone()[0]
    return room, epoch


def floor_ticket(db, owner, device, now, expected, claim):
    row = db.execute("""SELECT epoch,room,device,worker,reserved_until,next_device,claim
        FROM voice_floor WHERE owner=?""", (owner,)).fetchone()
    if row:
        epoch, room, holder, worker, until, waiting, saved_claim = row
        if room and worker is None and until <= now:
            db.execute("UPDATE voice_floor SET room=NULL,previous_room=NULL,next_device=NULL,claim=NULL WHERE owner=?", (owner,))
            room = None
    if not row or not room:
        if expected is not None:
            return 409, {"error":"call_changed"}
        return 200, reserve(db,owner,device,now)
    if waiting:
        if waiting == device and saved_claim == claim and epoch == expected:
            return 202, {"state":"releasing"}
        return 409, {"error":"handoff_in_progress"}
    if worker is None and holder == device:
        if (saved_claim is None and expected is None) or (claim == saved_claim and expected == epoch-1):
            return 200, (room,epoch)
    if worker is None and saved_claim is not None:
        return 409, {"error":"handoff_in_progress"}
    if expected is None:
        return 409, {"error":"call_active","generation":epoch}
    if expected != epoch:
        return 409, {"error":"call_changed"}
    if worker is None:
        # This reservation has never been admitted to a Worker. An unexpired
        # ticket for the replaced room cannot start a pipeline after this write.
        return 200, reserve(db,owner,device,now,claim=claim)
    db.execute("UPDATE voice_floor SET next_device=?,claim=? WHERE owner=?", (device,claim,owner))
    return 202, {"state":"releasing"}


def issue(db, credential, now, expected=None, claim=None):
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            "SELECT owner,device,last_ticket FROM devices WHERE digest=? AND revoked_at IS NULL",
            (digest(credential),)).fetchone()
        if row is None:
            return 401, {"error":"invalid_device"}
        owner, device, last_ticket = row
        if HANDOFF:
            if (expected is None) != (claim is None):
                return 400, {"error":"invalid_handoff"}
            status, decision = floor_ticket(db,owner,device,now,expected,claim)
            if status != 200:
                return status, decision
            room, epoch = decision
        else:
            room, epoch = "pv-"+secrets.token_hex(16), None
        if now-last_ticket < ISSUE_INTERVAL:
            # A reserved room must not change when this transaction cannot issue its ticket.
            db.rollback()
            return 429, {"error":"rate_limited"}
        db.execute("UPDATE devices SET last_ticket=? WHERE owner=? AND device=?", (now,owner,device))
        return 200, (owner,device,room,epoch)


def worker_signature(scoped, stamp, body):
    return hmac.digest(scoped,stamp.encode("ascii")+b"\n"+body,"sha256").hex()


def worker_session(db, body, now):
    if not isinstance(body,dict):
        return 400, {"error":"invalid_request"}
    owner,device,room,worker=(body.get(k) for k in ("owner","device","room","instance"))
    epoch,op=body.get("generation"),body.get("op")
    if (not all(isinstance(x,str) for x in (owner,device,room,worker))
        or not ID.fullmatch(owner) or not ID.fullmatch(device) or not ROOM.fullmatch(room)
        or not CLAIM_ID.fullmatch(worker) or type(epoch) is not int or not 0<epoch<2**53
        or op not in ("begin","poll","release")):
        return 400, {"error":"invalid_request"}
    with db:
        db.execute("BEGIN IMMEDIATE")
        row=db.execute("""SELECT worker,reserved_until,next_device,claim,previous_room FROM voice_floor
            WHERE owner=? AND device=? AND room=? AND epoch=?""", (owner,device,room,epoch)).fetchone()
        if not row:
            return 410, {"state":"retired"}
        bound,until,waiting,claim,previous=row
        if bound is None and op=="begin" and until>now and not waiting:
            valid=db.execute("SELECT 1 FROM devices WHERE owner=? AND device=? AND revoked_at IS NULL",(owner,device)).fetchone()
            if not valid:
                return 410, {"state":"retired"}
            db.execute("UPDATE voice_floor SET worker=? WHERE owner=?",(worker,owner))
            bound=worker
        if bound!=worker:
            return 410, {"state":"retired"}
        if op=="release":
            if waiting:
                reserve(db,owner,waiting,now,previous=room,claim=claim)
            else:
                db.execute("""UPDATE voice_floor SET room=NULL,device=NULL,worker=NULL,next_device=NULL,
                    claim=NULL,previous_room=NULL,reserved_until=NULL WHERE owner=?""",(owner,))
            return 200, {"state":"released"}
        valid=db.execute("SELECT 1 FROM devices WHERE owner=? AND device=? AND revoked_at IS NULL",(owner,device)).fetchone()
        if waiting or not valid:
            return 200, {"state":"drain"}
        return 200, {"state":"active",**({"previous_room":previous} if op=="begin" and previous else {})}


def jwt(claims, secret):
    def encode(data):
        return base64.urlsafe_b64encode(data).rstrip(b"=")

    def segment(value):
        return encode(json.dumps(value, separators=(",", ":")).encode())

    unsigned = segment({"alg": "HS256", "typ": "JWT"}) + b"." + segment(claims)
    return (unsigned + b"." + encode(hmac.digest(secret, unsigned, "sha256"))).decode("ascii")


class TicketServer(HTTPServer):
    def get_request(self):
        client, address = super().get_request()
        client.settimeout(5)
        return client, address


class TicketHandler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def reply(self, status, payload):
        data = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if status == 429:
            self.send_header("Retry-After", str(ISSUE_INTERVAL))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/healthz":
            self.reply(200, {"service": "personal-edge-ticket"})
        else:
            self.reply(405, {"error": "method_not_allowed"})

    def do_POST(self):
        if self.path == "/api/voice/worker-session" and HANDOFF:
            self.handle_worker_session()
            return
        if self.path != "/api/voice/ticket":
            self.reply(404, {"error": "not_found"})
            return
        if self.headers.get("Origin", ORIGIN) != ORIGIN:
            self.reply(403, {"error": "invalid_origin"})
            return
        # The client cannot override the trusted owner, device, room or dispatch name.
        if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Length", "0") != "0":
            self.reply(400, {"error": "empty_body_required"})
            return
        authorization = self.headers.get_all("Authorization") or []
        match = BEARER.fullmatch(authorization[0]) if len(authorization) == 1 else None
        if not match:
            self.reply(401, {"error": "invalid_device"})
            return
        expected = self.headers.get_all("X-Personal-Handoff-Generation")
        claim = self.headers.get_all("X-Personal-Handoff-Id")
        if expected or claim:
            if (not HANDOFF or len(expected or []) != 1 or len(claim or []) != 1
                or not re.fullmatch(r"[1-9][0-9]{0,14}",expected[0]) or not CLAIM_ID.fullmatch(claim[0])):
                self.reply(400, {"error":"invalid_handoff"})
                return
        now = int(time.time())
        try:
            with closing(database()) as db:
                status, identity = issue(db,match[1],now,int(expected[0]) if expected else None,claim[0] if claim else None)
        except sqlite3.Error:
            self.reply(503, {"error": "ticket_unavailable"})
            return
        if status != 200:
            self.reply(status, identity)
            return
        owner, device, room, epoch = identity
        metadata = {"owner_id":owner,"device_id":device}
        if epoch is not None:
            metadata["generation"] = epoch
        token = jwt({
            "iss": self.server.api_key,
            "sub": f"personal:{owner}:{device}",
            "nbf": now - 5,
            "exp": now + LIFETIME,
            "video": {
                "room": room, "roomJoin": True, "canPublish": True,
                "canPublishSources": ["microphone"], "canSubscribe": True,
                "canPublishData": True,
            },
            "roomConfig": {
                "agents": [{
                    "agentName": AGENT,
                    "metadata": json.dumps(metadata),
                }],
            },
        }, self.server.api_secret)
        self.reply(200, {"url": URL, "token": token, "room": room})

    def handle_worker_session(self):
        length=self.headers.get("Content-Length","")
        if self.headers.get("Transfer-Encoding") or not re.fullmatch(r"[1-9][0-9]{0,3}",length) or int(length)>800:
            self.reply(400, {"error":"invalid_request"})
            return
        body=self.rfile.read(int(length))
        dates=self.headers.get_all("X-Personal-Time") or []
        signatures=self.headers.get_all("X-Personal-Signature") or []
        now=int(time.time())
        if (len(dates)!=1 or len(signatures)!=1 or not re.fullmatch(r"[0-9]{10}",dates[0])
            or not re.fullmatch(r"[a-f0-9]{64}",signatures[0]) or abs(now-int(dates[0]))>30
            or not hmac.compare_digest(worker_signature(self.server.worker_scope,dates[0],body),signatures[0])):
            self.reply(401, {"error":"invalid_worker"})
            return
        try:
            with closing(database()) as db:
                status, reply = worker_session(db,json.loads(body),now)
            self.reply(status,reply)
        except (ValueError,UnicodeError):
            self.reply(400, {"error":"invalid_request"})
        except sqlite3.Error:
            self.reply(503, {"error":"unavailable"})


def serve():
    key_file = Path(os.environ["CREDENTIALS_DIRECTORY"], "livekit.keys")
    api_key, api_secret = key_file.read_text().strip().split(": ", 1)
    if not api_key or len(api_secret) < 32:
        raise ValueError("invalid LiveKit key file")
    with closing(database()):
        pass
    with TicketServer(("127.0.0.1", 18781), TicketHandler) as server:
        server.api_key = api_key
        server.api_secret = api_secret.encode("ascii")
        if HANDOFF:
            server.worker_scope = Path(os.environ["CREDENTIALS_DIRECTORY"], "worker-session.scope").read_bytes()
            if len(server.worker_scope) != 32:
                raise ValueError("invalid worker session credential")
        server.serve_forever()


def provision(args):
    credential = "pv1_" + secrets.token_hex(32)
    args.output = args.output.absolute()
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    with closing(database()) as db:
        created = False
        try:
            with db:
                changed = db.execute(
                    """INSERT INTO devices(owner, device, digest) VALUES (?, ?, ?)
                    ON CONFLICT(owner, device) DO UPDATE SET
                        digest = excluded.digest, revoked_at = NULL, last_ticket = 0
                    WHERE devices.revoked_at IS NOT NULL""",
                    (args.owner, args.device, digest(credential)),
                )
                if changed.rowcount != 1:
                    raise SystemExit("this owner and device already have an active credential")
                with os.fdopen(os.open(args.output, flags, 0o600), "w") as stream:
                    created = True
                    stream.write(credential + "\n")
                    stream.flush()
                    os.fsync(stream.fileno())
        except BaseException:
            if created:
                args.output.unlink()
            raise
    print(f"Created {args.owner}/{args.device}")


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("serve")
    commands.add_parser("list")
    add = commands.add_parser("add")
    revoke = commands.add_parser("revoke")
    for command in (add, revoke):
        command.add_argument("owner")
        command.add_argument("device")
    add.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "serve":
        serve()
        return
    if args.command == "list":
        with closing(database()) as db:
            for owner, device, revoked_at in db.execute(
                "SELECT owner, device, revoked_at FROM devices ORDER BY owner, device"
            ):
                print(owner, device, "revoked" if revoked_at else "active")
        return
    if not ID.fullmatch(args.owner) or not ID.fullmatch(args.device):
        parser.error("owner and device must be lowercase identifiers of up to 32 characters")
    if args.command == "add":
        provision(args)
    else:
        with closing(database()) as db, db:
            changed = db.execute(
                "UPDATE devices SET revoked_at = ? WHERE owner = ? AND device = ? AND revoked_at IS NULL",
                (int(time.time()), args.owner, args.device),
            )
            if changed.rowcount != 1:
                parser.error("no active credential for this owner and device")
        print(f"Revoked {args.owner}/{args.device}")


if __name__ == "__main__":
    main()
