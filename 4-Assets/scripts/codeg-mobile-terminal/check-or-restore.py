#!/usr/bin/env python3
"""巡检 home-studio 与公司 Mac Studio 的 Codeg Web /mobile 终端入口补丁，若升级覆盖则按对应版本自动重放热恢复。"""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import urllib.request

HOME = Path.home()
APP = HOME / ".local/share/codeg"
BASE = "http://127.0.0.1:3080"
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))
REPLAY = Path(__file__).with_name("replay-mobile-terminal.sh")
MAC_HOST = "fu-121@100.111.199.5"


def get_text(path: str) -> str:
    with HTTP.open(BASE + path, timeout=12) as resp:
        return resp.read().decode("utf-8", "ignore")


def has_mobile_terminal() -> list[str]:
    html = get_text("/mobile")
    chunks = list(dict.fromkeys(re.findall(r"/_next/static/chunks/[^\"'\\\s<>)]+\.js", html)))
    hits = []
    for chunk in chunks:
        body = get_text(chunk)
        if "data-mobile-terminal-drawer" in body and "data-mobile-terminal-trigger" in body:
            hits.append(chunk)
    return hits


def running_version() -> str:
    pid = subprocess.check_output(
        ["systemctl", "--user", "show", "codeg-server", "-p", "MainPID", "--value"],
        text=True,
    ).strip()
    if not pid or pid == "0":
        raise RuntimeError("codeg-server is not running")
    if not (Path("/proc") / pid / "exe").samefile(HOME / ".local/bin/codeg-server"):
        raise RuntimeError("Codeg update is staged; waiting for new server process")
    endpoint = APP / "cli" / f"endpoint-{pid}.json"
    return json.loads(endpoint.read_text())["version"]


def check_mac_studio() -> None:
    env = {**os.environ, "SSH_AUTH_SOCK": ""}
    probe_code = (
        "import re, urllib.request; "
        "o=urllib.request.build_opener(urllib.request.ProxyHandler({})); "
        "h=o.open('http://127.0.0.1:3080/mobile',timeout=8).read().decode('utf-8','ignore'); "
        "cs=list(dict.fromkeys(re.findall(r\"/_next/static/chunks/[^\\\"'\\\\\\s<>)]+\\.js\",h))); "
        "hits=[c for c in cs if 'data-mobile-terminal-drawer' in o.open('http://127.0.0.1:3080'+c,timeout=8).read().decode('utf-8','ignore')]; "
        "print('HIT:'+hits[0] if hits else 'MISS')"
    )
    res = subprocess.run(
        [
            "ssh",
            "-i",
            str(HOME / ".ssh/id_ed25519"),
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=5",
            MAC_HOST,
            f"python3 -c {json.dumps(probe_code)}",
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=25,
        check=False,
    )
    if res.returncode != 0:
        print("SKIP Mac Studio unreachable right now:", res.stderr.strip(), flush=True)
        return
    out = res.stdout.strip()
    if out.startswith("HIT:"):
        print(f"PASS Mac Studio mobile terminal entry active in {out[4:]}", flush=True)
        return
    print("MISSING mobile terminal entry on Mac Studio; invoking --mac-studio replay...", flush=True)
    subprocess.run(["/usr/bin/bash", str(REPLAY), "--mac-studio"], check=True)


def main() -> None:
    version = running_version()
    hits = has_mobile_terminal()
    if hits:
        print(f"PASS home-studio Codeg {version} mobile terminal entry active in {hits[0]}", flush=True)
    else:
        print(f"MISSING mobile terminal entry on home-studio Codeg {version}; invoking replay...", flush=True)
        subprocess.run(["/usr/bin/bash", str(REPLAY), version], check=True)
        hits = has_mobile_terminal()
        if not hits:
            raise RuntimeError(f"Replay finished for Codeg {version} but /mobile still lacks terminal markers")
        print(f"RESTORED home-studio Codeg {version} mobile terminal entry in {hits[0]}", flush=True)

    check_mac_studio()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        msg = str(exc)
        print("FAILED:", msg, file=sys.stderr, flush=True)
        if shutil.which("notify-send"):
            subprocess.run(
                ["notify-send", "-u", "critical", "Codeg 手机端终端补丁待处理", msg],
                timeout=8,
                check=False,
            )
        sys.exit(1)
