"""Private ticket HTTP tests with disposable credentials and a real SQLite file."""
import base64
import concurrent.futures
from contextlib import closing
import hashlib
import hmac
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import secrets
import tempfile
from threading import Event, Thread
import unittest
from unittest.mock import patch

import ticket


class TicketFloorTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.clock = 1800000000
        for target, value in (( "HANDOFF", True), ("STATE", Path(directory.name) / "devices.sqlite3")):
            change = patch.object(ticket, target, value)
            change.start()
            self.addCleanup(change.stop)
        t = patch.object(ticket, "time")
        t.start().time.side_effect = lambda: self.clock
        self.addCleanup(t.stop)
        self.keys = {}
        with closing(ticket.database()) as db, db:
            for owner, device in (("owner","phone"),("owner","web"),("owner","tablet"),("another","phone")):
                key = "pv1_" + secrets.token_hex(32)
                self.keys[(owner,device)] = key
                db.execute("INSERT INTO devices(owner,device,digest) VALUES(?,?,?)",(owner,device,ticket.digest(key)))
        self.server = ThreadingHTTPServer(("127.0.0.1",0), ticket.TicketHandler)
        self.server.api_key = "fixture"
        self.server.api_secret = secrets.token_bytes(32)
        self.worker_secret = secrets.token_bytes(32)
        self.server.worker_scope = hmac.digest(self.worker_secret, b"personal-voice/worker-session/v1", "sha256")
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def post(self, path, body, headers):
        with closing(HTTPConnection(*self.server.server_address, timeout=4)) as client:
            client.request("POST", path, body=body, headers=headers)
            response = client.getresponse()
            return response.status, json.loads(response.read())

    def request(self, device, expected=None, claim=None, owner="owner"):
        headers={"Authorization":"Bearer "+self.keys[(owner,device)]}
        if expected is not None:
            headers.update({"X-Personal-Handoff-Generation":str(expected), "X-Personal-Handoff-Id":claim})
        return self.post("/api/voice/ticket", b"", headers)

    def worker(self, op, session, identity, valid=True):
        room, metadata = session
        message={"op":op,"room":room,"room_sid":"RM_"+room[3:],"owner":metadata["owner_id"],"device":metadata["device_id"],
                 "instance":identity,"generation":metadata["generation"]}
        raw=json.dumps(message).encode()
        # Compute independently of the handler's helper.
        key=hmac.digest(self.worker_secret,b"personal-voice/worker-session/v1","sha256")
        sig=hmac.new(key,str(self.clock).encode()+b"\n"+raw,hashlib.sha256).hexdigest()
        return self.post("/api/voice/worker-session",raw,{"X-Personal-Time":str(self.clock),"X-Personal-Signature":sig if valid else "0"*64})

    def claims(self, reply):
        self.assertEqual(reply[0],200,reply)
        header, body, signature = reply[1]["token"].split(".")
        self.assertTrue(hmac.compare_digest(base64.urlsafe_b64decode(signature+"=="),
            hmac.digest(self.server.api_secret,(header+"."+body).encode(),"sha256")))
        claims = json.loads(base64.urlsafe_b64decode(body+"=="))
        room = reply[1]["room"]
        self.assertEqual(room,claims["video"]["room"])
        return room,json.loads(claims["roomConfig"]["agents"][0]["metadata"])

    def test_racing_claims_wait_for_release_and_old_room_cannot_resume(self):
        initial=self.claims(self.request("phone"))
        epoch=initial[1]["generation"]
        original=secrets.token_hex(16)
        self.assertEqual(self.worker("begin",initial,original,False)[0],401)
        self.assertEqual(self.worker("begin",initial,original),(200,{"state":"active"}))
        self.assertEqual(self.worker("begin",initial,secrets.token_hex(16))[0],410)
        for device in ("web","tablet"):
            self.assertEqual(self.request(device),(409,{"error":"call_active","generation":epoch}))
        claims={device:secrets.token_hex(16) for device in ("web","tablet")}
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            futures={device:pool.submit(self.request,device,epoch,claim) for device,claim in claims.items()}
            replies={k:f.result() for k,f in futures.items()}
        self.assertEqual(sorted(v[0] for v in replies.values()),[202,409])
        winner=next(k for k,v in replies.items() if v[0]==202)
        loser=next(k for k in claims if k!=winner)
        self.assertEqual(self.worker("poll",initial,original),(200,{"state":"drain"}))
        self.assertEqual(self.worker("release",initial,secrets.token_hex(16))[0],410)
        self.assertEqual(self.request(winner,epoch,claims[winner]),(202,{"state":"releasing"}))
        self.assertEqual(self.request(winner),(409,{"error":"call_active","generation":epoch,"retry_id":claims[winner]}))
        other=self.claims(self.request("phone",owner="another"))
        self.assertEqual(other[1]["generation"],1)
        self.assertEqual(self.worker("release",initial,original),(200,{"state":"released"}))
        self.assertEqual(self.request(loser,epoch+1,claims[loser])[0],409)
        self.assertEqual(self.request(winner),(409,{"error":"call_active","generation":epoch,"retry_id":claims[winner]}))
        next_session=self.claims(self.request(winner,epoch,claims[winner]))
        active=secrets.token_hex(16)
        self.assertNotEqual(next_session[0],initial[0])
        self.assertEqual(next_session[1]["generation"],epoch+1)
        self.assertEqual(self.worker("begin",next_session,active),(200,{"state":"active","previous_room":initial[0]}))
        for op in ("begin","poll","release"):
            self.assertEqual(self.worker(op,initial,original),(410,{"state":"retired"}))
        self.assertEqual(self.request("phone",epoch,secrets.token_hex(16)),(409,{"error":"call_changed"}))
        self.assertEqual(self.worker("poll",next_session,active),(200,{"state":"active"}))
        self.assertEqual(self.worker("release",next_session,active)[0],200)
        self.clock+=4
        fresh=self.claims(self.request("phone"))
        self.assertEqual(fresh[1]["generation"],epoch+2)
        self.assertEqual(self.worker("begin",fresh,secrets.token_hex(16)),(200,{"state":"active"}))

    def test_unused_tickets_expire_and_unstarted_room_is_fenced(self):
        a=self.claims(self.request("phone")); epoch=a[1]["generation"]
        b=self.claims(self.request("web",epoch,secrets.token_hex(16)))
        self.assertEqual(self.worker("begin",a,secrets.token_hex(16))[0],410)
        self.clock+=ticket.LIFETIME+61
        c=self.claims(self.request("tablet"))
        self.assertEqual(c[1]["generation"],epoch+2)
        self.assertEqual(self.worker("begin",b,secrets.token_hex(16))[0],410)
        self.assertEqual(self.request("tablet")[0],429)
        self.clock+=4
        self.assertEqual(self.claims(self.request("tablet")),c)

    def test_failed_or_inconclusive_room_readback_never_promotes(self):
        initial=self.claims(self.request("phone"))
        worker=secrets.token_hex(16)
        self.assertEqual(self.worker("begin",initial,worker)[0],200)
        epoch=initial[1]["generation"]
        claim=secrets.token_hex(16)
        self.assertEqual(self.request("web",epoch,claim)[0],202)
        self.clock+=15
        with patch.object(ticket,"close_original_room",return_value=False) as read:
            self.assertEqual(self.request("web",epoch,claim)[0],202)
            self.assertEqual(read.call_args.args[2:4],(initial[0],"RM_"+initial[0][3:]))
        self.assertEqual(self.worker("poll",initial,worker),(200,{"state":"drain"}))
        self.clock+=5
        with patch.object(ticket,"close_original_room",return_value=True) as read:
            self.assertEqual(self.request("tablet",epoch,claim)[0],409)
            read.assert_not_called()
            successor=self.claims(self.request("web",epoch,claim))
            read.assert_called_once()
        self.assertEqual(self.worker("begin",initial,worker)[0],410)
        self.assertEqual(self.worker("begin",successor,secrets.token_hex(16))[1]["previous_room"],initial[0])

    def test_legacy_mode_keeps_existing_ticket_contract(self):
        with patch.object(ticket,"HANDOFF",False):
            old=self.claims(self.request("phone"));self.assertNotIn("generation",old[1])
            self.clock+=4
            self.assertNotEqual(old[0],self.claims(self.request("phone"))[0])
            self.assertEqual(self.request("web",1,secrets.token_hex(16))[0],400)

    def test_ticket_predispatches_room_and_fails_open_when_sfu_unreachable(self):
        captured = []
        dispatched = Event()

        class MockSfuHandler(ticket.BaseHTTPRequestHandler):
            def log_message(self, _fmt, *_args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                captured.append((self.path, self.headers.get("Authorization"), json.loads(raw)))
                body = b"{}"
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                dispatched.set()

        mock_sfu = ThreadingHTTPServer(("127.0.0.1", 0), MockSfuHandler)
        sfu_thread = Thread(target=mock_sfu.serve_forever, daemon=True)
        sfu_thread.start()
        closed = False
        def cleanup_sfu():
            nonlocal closed
            if not closed:
                mock_sfu.shutdown()
                mock_sfu.server_close()
                closed = True
        self.addCleanup(cleanup_sfu)

        self.server.sfu_port = mock_sfu.server_address[1]
        room, meta = self.claims(self.request("phone"))
        self.assertTrue(dispatched.wait(1.5))
        self.assertEqual(len(captured), 1)
        path, auth, payload = captured[0]
        self.assertEqual(path, "/twirp/livekit.RoomService/CreateRoom")
        self.assertTrue(auth and auth.startswith("Bearer "))
        self.assertEqual(payload["name"], room)
        self.assertEqual(payload["empty_timeout"], 20)
        self.assertEqual(len(payload["agents"]), 1)
        self.assertEqual(payload["agents"][0]["agent_name"], ticket.AGENT)
        self.assertEqual(json.loads(payload["agents"][0]["metadata"]), meta)

        # Fail-open when SFU port is unreachable: ticket issuance must still return 200 immediately
        self.clock += 4
        cleanup_sfu()
        self.assertEqual(self.request("phone")[0], 200)

if __name__ == "__main__":
    unittest.main()
