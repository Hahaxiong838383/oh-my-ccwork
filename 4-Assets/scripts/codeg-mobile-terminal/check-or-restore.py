#!/usr/bin/env python3
"""巡检本机 Codeg Web /mobile 终端入口补丁，若升级后被官方静态包覆盖则按对应版本自动重放恢复或告警（零重启）。"""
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
WEB = APP / "web"
BASE = "http://127.0.0.1:3080"
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))
REPLAY = Path(__file__).with_name("replay-mobile-terminal.sh")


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


def main() -> None:
    version = running_version()
    hits = has_mobile_terminal()
    if hits:
        print(f"PASS Codeg {version} mobile terminal entry active in {hits[0]}", flush=True)
        return

    print(f"MISSING mobile terminal entry on Codeg {version}; invoking replay...", flush=True)
    subprocess.run(["/usr/bin/bash", str(REPLAY), version], check=True)
    hits = has_mobile_terminal()
    if not hits:
        raise RuntimeError(f"Replay finished for Codeg {version} but /mobile still lacks terminal markers")
    print(f"RESTORED Codeg {version} mobile terminal entry in {hits[0]}", flush=True)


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
