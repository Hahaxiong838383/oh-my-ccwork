#!/usr/bin/python3 -B
"""Reconcile the Tokyo NAS HY2 source using the peer of a pinned direct SSH session."""

import argparse
import fcntl
import ipaddress
import json
import os
import shlex
import subprocess as sp
import sys
import time
import uuid
from pathlib import Path

HOME = Path.home()
# Use a private, local environment file. Never put credentials in these settings.
HOST = os.environ.get("NAS_RELAY_IP", "")
INSTANCE = os.environ.get("NAS_INSTANCE", "")
REGION = os.environ.get("NAS_REGION", "")
PROFILE = os.environ.get("NAS_PROFILE", "")
OWNER = os.environ.get("NAS_ACCOUNT", "")
PORT = os.environ.get("NAS_UDP_PORT", "")
LABEL = os.environ.get("NAS_RULE_LABEL", "")
SSH_TARGET = os.environ.get("NAS_SSH_USER", "") + "@" + HOST
SSH_PORT = os.environ.get("NAS_SSH_PORT", "")
SSH_IDENTITY = os.environ.get("NAS_SSH_IDENTITY", "")
ORIGIN = os.environ.get("NAS_MEDIA_HOST", "")
MEDIA_PORT = os.environ.get("NAS_MEDIA_PORT", "")
BACKEND_PORT = os.environ.get("NAS_HY2_LOOPBACK", "")
STATS = os.environ.get("NAS_STATS_SOCKET", "")


def log(message):
    print(message, flush=True)


def check(cond, message):
    if not cond:
        raise RuntimeError(message)


def public_ip(addr):
    ip = ipaddress.IPv4Address(addr)
    check(
        ip.is_global
        and not ip.is_multicast
        and not ip.is_reserved
        and not ip.is_loopback
        and str(ip) != HOST,
        "invalid home address",
    )
    return str(ip)


def tokyo(command):
    cmd = [
        "/usr/bin/ssh",
        "-F",
        "/dev/null",
        "-4",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ConnectTimeout=7",
        "-i",
        SSH_IDENTITY,
        "-p",
        SSH_PORT,
        SSH_TARGET,
        command,
    ]
    ret = sp.run(cmd, check=False, stdin=sp.DEVNULL, capture_output=True, timeout=19)
    check(ret.returncode == 0, "cannot verify Japanese SSH peer or HY2 origin")
    return ret.stdout.strip()


def peer():
    return public_ip(tokyo('printf "%s" "${SSH_CONNECTION%% *}"').decode("ascii"))


# Probe only the dedicated backend; the public front end could serve the SSH backup.
verify_script = r"""
import os, socket, subprocess, sys
with socket.socket(socket.AF_UNIX) as s:
    s.settimeout(3)
    s.connect(sys.argv[1])
    s.sendall(b'show stat\n')
    s.shutdown(socket.SHUT_WR)
    rows = [line.split(',') for line in s.makefile()]
if not any(len(a)>36 and a[:2]==['lucky_media','hy2'] and a[17]=='UP' and
           a[36].endswith('L6OK') for a in rows):
    sys.exit(2)
r = subprocess.run(['/usr/bin/curl','-q','--noproxy','*','-4fsS','--max-time','7',
    '--connect-to',sys.argv[2],sys.argv[3]],
    capture_output=True,timeout=9)
if r.returncode or len(r.stdout)<500 or '飞牛影视'.encode() not in r.stdout:
    sys.exit(3)
print(os.environ['SSH_CONNECTION'].split()[0])
"""


def verify(ip):
    server = ORIGIN + ":" + MEDIA_PORT
    proof = tokyo(
        shlex.join(
            [
                "python3",
                "-Bu",
                "-c",
                verify_script,
                STATS,
                server + ":127.0.0.1:" + BACKEND_PORT,
                "https://" + server + "/v",
            ]
        )
    )
    check(public_ip(proof.decode("ascii")) == ip, "source changed during validation")


def api(*args):
    proc = sp.run(
        [str(HOME / ".local/bin/aliyun"), *args, "--profile", PROFILE],
        check=False,
        stdin=sp.DEVNULL,
        capture_output=True,
        timeout=22,
    )
    check(
        proc.returncode == 0,
        "cloud call failed: " + args[1] + " (check profile authorization)",
    )
    return json.loads(proc.stdout)


def swas(action, *args):
    return api(
        "swas-open", action, "--instance-id", INSTANCE, "--biz-region-id", REGION, *args
    )


def rules():
    doc = swas("list-firewall-rules", "--page-size", "100")
    rows = doc["FirewallRules"]
    check(len(rows) == int(doc["TotalCount"]), "incomplete firewall response")
    owned = {}
    for row in rows:
        if row.get("Remark") != LABEL:
            continue
        check(
            row["InstanceId"] == INSTANCE
            and row["RuleProtocol"] == "UDP"
            and str(row["Port"]) == PORT
            and row["Policy"] == "accept"
            and row["RuleId"],
            "managed rule differs from expected scope",
        )
        cidr = row["SourceCidrIp"]
        ip = public_ip(cidr.split("/")[0])
        check(cidr == ip + "/32" and ip not in owned, "unexpected prefix or duplicate")
        owned[ip] = row["RuleId"]
    return owned


def authorize():
    check(
        api("sts", "GetCallerIdentity")["AccountId"] == OWNER,
        "unexpected cloud account",
    )


def add(ip):
    swas(
        "create-firewall-rules",
        "--client-token",
        uuid.uuid4().hex,
        "--firewall-rules",
        "Port=" + PORT,
        "RuleProtocol=UDP",
        "SourceCidrIp=" + ip + "/32",
        "Remark=" + LABEL,
    )


def remove(rule_id):
    swas(
        "delete-firewall-rule", "--rule-id", rule_id, "--client-token", uuid.uuid4().hex
    )


def reconcile(apply=False):
    ip = peer()
    before = rules()
    if not apply:
        authorize()
        log(
            "read-only: current /32 listed="
            + str(ip in before)
            + ", previous rules="
            + str(len(set(before) - {ip}))
        )
        verify(ip)
        log("dedicated HY2 probe passed")
        return
    if set(before) == {ip}:
        log("unchanged " + ip + "/32")
        return
    authorize()
    check(peer() == ip, "unstable source before change")
    if ip not in before:
        add(ip)
        log("added " + ip + "/32; awaiting proof")
    active = rules()
    expected = dict(before)
    if ip not in expected and ip in active:
        expected[ip] = active[ip]
    check(ip in active and active == expected, "concurrent firewall change; no cleanup")
    for attempt in range(8):
        try:
            verify(ip)
            break
        except (RuntimeError, sp.TimeoutExpired):
            if attempt == 7:
                raise
            time.sleep(5)
    log("verified HY2 via Tokyo " + ip + "/32")
    for old, rule_id in list(active.items()):
        if old == ip:
            continue
        check(rules() == active and peer() == ip, "source or rule changed; no cleanup")
        remove(rule_id)
        del active[old]
        log("removed previous " + old + "/32")
    check(rules() == {ip: active[ip]}, "firewall convergence not confirmed")
    log("converged " + ip + "/32")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Update only the managed single-IP UDP rules",
    )
    args = parser.parse_args()
    check(bool(HOST), "missing NAS_RELAY_IP")
    ipaddress.IPv4Address(HOST)
    check(
        all(
            v.strip()
            for v in (
                INSTANCE,
                REGION,
                PROFILE,
                OWNER,
                LABEL,
                ORIGIN,
                SSH_IDENTITY,
                STATS,
                os.environ.get("NAS_SSH_USER", ""),
            )
        ),
        "missing scope",
    )
    check(
        all(
            v.isdigit() and 1 <= int(v) <= 65535
            for v in (PORT, SSH_PORT, MEDIA_PORT, BACKEND_PORT)
        ),
        "invalid port",
    )
    check(
        SSH_TARGET[0] != "-"
        and "/" not in ORIGIN
        and ":" not in ORIGIN
        and "@" not in ORIGIN,
        "invalid destination",
    )
    check(int(MEDIA_PORT) != int(BACKEND_PORT), "dedicated HY2 listener required")
    with open(Path(os.environ["XDG_RUNTIME_DIR"]) / "nas-hy2-allow.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        reconcile(apply=args.apply)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001 - Do not expose cloud or SSH error details.
        log(
            "sync deferred. "
            + (str(e) if isinstance(e, RuntimeError) else type(e).__name__)
        )
        sys.exit(1)
