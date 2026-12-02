"""Write the private allowlist using identities from the local tailscaled."""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument("devices", nargs="+", type=ipaddress.IPv4Address, help="Allowed tailnet device IPs")
parser.add_argument("--port", type=int, default=17865)
args = parser.parse_args()
if not 1024 <= args.port <= 65535:
    parser.error("please choose an unprivileged TCP port")
status = json.loads(subprocess.check_output(["tailscale","status","--json"]))
this = status["Self"]
owner = str(this["UserID"])
requested = set(map(str, args.devices))
peers = {p["TailscaleIPs"][0]: p["ID"] for p in status["Peer"].values()
         if str(p["UserID"]) == owner and p.get("TailscaleIPs") and p["TailscaleIPs"][0] in requested}
if set(peers) != requested:
    parser.error("every allowed IP must belong to an existing device owned by the same tailnet user")
config = dict(port=args.port, address=this["TailscaleIPs"][0], dns=this["DNSName"].rstrip("."),
              owner=owner, peers=peers)
directory = Path.home() / ".config/hostinger-claude-web"
directory.mkdir(mode=0o700, parents=True, exist_ok=True)
with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as out:
    json.dump(config, out)
os.replace(out.name, directory/"access.json")
