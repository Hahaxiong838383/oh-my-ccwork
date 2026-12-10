"""Device snapshots and owner controls, with a private Unix-socket listener."""
from http.server import BaseHTTPRequestHandler
import json
import os
import re
import socketserver
import stat
import threading
import time
import uuid

PHASES = {'idle','listening','speaking','thinking','searching','muted','connecting','error'}
ACTIONS = {'sync_logs','check_update'}
COLOR = re.compile(r'#[a-fA-F0-9]{6}')
ID = re.compile(r'[a-f0-9]{32}')
SCHEMA = """
CREATE TABLE IF NOT EXISTS mobile_devices (
 device TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL DEFAULT 'idle',
 muted INTEGER NOT NULL DEFAULT 0, accent TEXT, revision INTEGER NOT NULL DEFAULT 0,
 applied INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0,
 cmd TEXT NOT NULL DEFAULT '', action TEXT NOT NULL DEFAULT '',
 created INTEGER NOT NULL DEFAULT 0, acked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS mobile_reminders (
 device TEXT NOT NULL, id TEXT NOT NULL, updated INTEGER NOT NULL, title TEXT NOT NULL,
 status TEXT NOT NULL, trigger_ms INTEGER NOT NULL, PRIMARY KEY(device,id)
);
CREATE INDEX IF NOT EXISTS idx_events_device_time ON events(device,ts DESC);
"""


class DeviceLink:
    def __init__(self, store, allowlist):
        self.store = store
        self.allowlist = allowlist
        with store._lock, store.conn:
            store.conn.executescript(SCHEMA)

    def sync(self, device, body, publication=None):
        fields = {'versionCode','phase','muted','accent','appliedRevision','ack'}
        if not isinstance(body,dict) or body.keys() not in (fields, fields | {'reminderSync'}):
            raise ValueError('invalid_snapshot')
        version, applied, accent, ack = (body[k] for k in ('versionCode','appliedRevision','accent','ack'))
        if (type(version) is not int or not 1 <= version <= 2100000000
                or type(applied) is not int or not 0 <= applied <= 2147483647
                or not isinstance(body['phase'],str) or body['phase'] not in PHASES or type(body['muted']) is not bool
                or not isinstance(accent,str) or not COLOR.fullmatch(accent)
                or not isinstance(ack,str) or (ack and not ID.fullmatch(ack))):
            raise ValueError('invalid_snapshot')
        extra = body.get('reminderSync')
        reminders = []
        if 'reminderSync' in body:
            if (not isinstance(extra,dict) or extra.keys() != {'watchRelease','items'}
                    or type(extra['watchRelease']) is not bool or not isinstance(extra['items'],list)
                    or len(extra['items']) > 4):
                raise ValueError('invalid_reminder_sync')
            for item in extra['items']:
                if (not isinstance(item,dict) or item.keys() != {'id','updatedAt','title','status','triggerAtMs'}
                        or not isinstance(item['id'],str) or not re.fullmatch(r'[a-zA-Z0-9_-]{1,96}',item['id'])
                        or not isinstance(item['title'],str) or not 1 <= len(item['title']) <= 80
                        or not isinstance(item['status'],str) or item['status'] not in
                        {'saved','scheduled_local','permission_denied','delivered','snoozed','cancelled','acknowledged','deferred_dnd'}
                        or any(type(item[t]) is not int or not 0 <= item[t] < 2**53 for t in ('updatedAt','triggerAtMs'))):
                    raise ValueError('invalid_reminder_item')
                reminders.append(item)
        accent = accent.upper()
        db = self.store.conn
        now = int(time.time())
        with self.store._lock, db:
            db.execute('INSERT OR IGNORE INTO mobile_devices(device) VALUES(?)',(device,))
            color, rev, confirmed, cmd, action, acked = db.execute(
                'SELECT accent,revision,applied,cmd,action,acked FROM mobile_devices WHERE device=?',(device,)).fetchone()
            if color is None or (applied == rev and color != accent):
                color, rev = accent, rev + 1
                confirmed = rev  # The submitted phone already displays this color.
            elif applied == rev and color == accent:
                confirmed = rev
            if cmd and ack == cmd and not acked:
                acked = now
            db.execute('UPDATE mobile_devices SET version=?,phase=?,muted=?,accent=?,revision=?,applied=?,seen=?,acked=? WHERE device=?',
                       (version,body['phase'],body['muted'],color,rev,confirmed,now,acked,device))
            for item in reminders:
                db.execute('INSERT INTO mobile_reminders VALUES(?,?,?,?,?,?) ON CONFLICT(device,id) DO UPDATE SET '
                           'updated=excluded.updated,title=excluded.title,status=excluded.status,trigger_ms=excluded.trigger_ms '
                           'WHERE excluded.updated>=mobile_reminders.updated',
                           (device,item['id'],item['updatedAt'],item['title'],item['status'],item['triggerAtMs']))
        release = publication.manifest() if publication and extra and extra['watchRelease'] else None
        return {'device':device,'revision':rev,'accent':color,'reminderSyncVersion':1,
                **({'releaseObservation':{'versionCode':release['versionCode'],'sha256':release['sha256']}}
                   if release else {}),
                'command':{'id':cmd,'action':action} if cmd and not acked else None}

    def devices(self):
        devices = []
        db = self.store.conn
        names = self.allowlist.devices()
        with self.store._lock:
            for name in names:
                row = db.execute('SELECT version,phase,muted,accent,revision,applied,seen,cmd,action,created,acked '
                                 'FROM mobile_devices WHERE device=?',(name,)).fetchone()
                events = db.execute('SELECT kind,ts,version_code FROM events WHERE device=? ORDER BY ts DESC LIMIT 16',(name,)).fetchall()
                version, phase, muted, color, rev, applied, seen, cmd, action, created, acked = (
                    row or (0,'idle',0,None,0,0,0,'','',0,0))
                reminders = db.execute('SELECT id,title,status,trigger_ms,updated FROM mobile_reminders '
                                       'WHERE device=? ORDER BY updated DESC,id LIMIT 32',(name,)).fetchall()
                devices.append(dict(reminders=[dict(id=i,title=t,status=s,triggerAtMs=due,updatedAt=u)
                                                for i,t,s,due,u in reminders],device=name,versionCode=version or (events[0][2] if events else 0),
                                    phase=phase,muted=bool(muted),accent=color,revision=rev,appliedRevision=applied,
                                    lastSeen=seen,events=[dict(kind=k,ts=t) for k,t,v in events],
                                    command=dict(id=cmd,action=action,createdAt=created,ackedAt=acked,
                                    status='acked' if acked else 'pending') if cmd else None))
        return {'devices':devices}

    def change(self, device, kind, body):
        if device not in self.allowlist.devices():
            return 404, {'error':'unknown_device'}
        db = self.store.conn
        with self.store._lock, db:
            if kind == 'color':
                if not isinstance(body,dict) or body.keys() != {'accent'} or not isinstance(body['accent'],str) or not COLOR.fullmatch(body['accent']):
                    return 400, {'error':'bad_color'}
                color = body['accent'].upper()
                db.execute('INSERT INTO mobile_devices(device,accent,revision) VALUES(?,?,1) ON CONFLICT(device) DO UPDATE '
                           'SET accent=excluded.accent,revision=revision+1 WHERE accent IS NOT excluded.accent',(device,color))
            elif kind == 'command':
                if not isinstance(body,dict) or body.keys() != {'action'} or not isinstance(body['action'],str) or body['action'] not in ACTIONS:
                    return 400, {'error':'bad_action'}
                db.execute('INSERT OR IGNORE INTO mobile_devices(device) VALUES(?)',(device,))
                changed = db.execute("UPDATE mobile_devices SET cmd=?,action=?,created=?,acked=0 WHERE device=? AND (cmd='' OR acked>0)",
                                     (uuid.uuid4().hex,body['action'],int(time.time()),device))
                if changed.rowcount != 1:
                    return 409, {'error':'command_pending'}
            else:
                return 404, {'error':'not_found'}
        return 200, {'ok':True}


def owner_socket(path, link):
    class OwnerHandler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, status, data):
            body = json.dumps(data, separators=(',',':')).encode()
            self.send_response(status)
            self.send_header('Content-Type','application/json')
            self.send_header('Content-Length',str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == '/devices':
                self.respond(200,link.devices())
            else:
                self.respond(404,{'error':'not_found'})

        def do_POST(self):
            target = re.fullmatch(r'/devices/([A-Za-z0-9][A-Za-z0-9._-]{0,31})/(color|command)', self.path)
            if not target:
                return self.respond(404,{'error':'not_found'})
            try:
                size = int(self.headers.get('Content-Length','0'))
                if not 1 <= size <= 1024:
                    raise ValueError()
                data = json.loads(self.rfile.read(size))
            except (ValueError,UnicodeError):
                return self.respond(400,{'error':'invalid_body'})
            self.respond(*link.change(*target.groups(),data))

    if os.path.lexists(path):
        if not stat.S_ISSOCK(os.lstat(path).st_mode):
            raise OSError('unexpected file at device bridge socket')
        os.unlink(path)
    server = socketserver.ThreadingUnixStreamServer(path,OwnerHandler)
    os.chmod(path,0o660)
    threading.Thread(target=server.serve_forever,name='owner-device-link',daemon=True).start()
    return server
