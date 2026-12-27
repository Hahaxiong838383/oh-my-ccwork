"""TV gateway selection. Only the idle picker performs bandwidth sweeps."""
import fcntl
import json
import os
from pathlib import Path
import re
from statistics import median
import subprocess
import sys
import time

RUN = Path(os.environ.get("RUNTIME_DIRECTORY", "/run"))
MAP = Path(os.environ.get("DSH_PROBE_MAP", "/var/lib/dsh/probe-map.json"))
STATE = Path(__file__).with_name("dsh-media-state.sh")
API = "http://127.0.0.1:9090/proxies/proxy"
GOOGLE = "https://dl.google.com/go/go1.23.0.linux-amd64.tar.gz"
PRIMARY = ("hk-hy2", "tv-hy2")
RESERVE = ("zgo-hy2", "rack-jp-hy2", "rack-jp", "zgo-reality", "hk-v6")
TARGET = 20   # Mbps, including connect time, same floor as the idle picker
RESCUE_CAP = 4 * 1024 * 1024  # 1 MiB cannot reach 20 Mbps with a 0.5s handshake
TV = "192.168.1.144:5555"
MIB = 1024 * 1024
PAIR = RUN / "dsh-pick-pair.stamp"
PENDING = RUN / "dsh-pick-pending"
FAILS = RUN / "dsh-watch.fails"
COOLDOWN = RUN / "dsh-watch-switched"
AVOID = RUN / "dsh-watch-avoid"
PLAYER_BAD = RUN / "dsh-player-timeout"


def log(tag, message):
    subprocess.run(["logger", "-t", "dsh-" + tag, message], check=False)


def read(path):
    return path.read_text().strip() if path.exists() else ""


def write(path, value):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(str(value) + "\n")
    temporary.replace(path)


def permitted(mode):
    return subprocess.run([STATE, mode], stdin=subprocess.DEVNULL).returncode == 0


def selector():
    raw = subprocess.check_output(["curl", "-q", "-fsS", "--noproxy", "*", "--max-time", "3", API])
    return json.loads(raw)["now"]


def change(tag, old, new, reason, safe):
    if not safe() or selector() != old:
        log(tag, f"cancel {old} -> {new}: state or selector changed")
        return False
    result = subprocess.run(["curl", "-q", "-fsS", "--noproxy", "*", "--max-time", "4",
                             "-X", "PUT", API, "-d", json.dumps({"name": new})])
    actual = selector()
    if result.returncode or actual != new:
        raise RuntimeError(f"selector update unconfirmed: {old} -> {new}, now={actual}")
    log(tag, f"switch {old} -> {new} ({reason})")
    return True


def online(port, youtube_only=False):
    for host in (("www.youtube.com",) if youtube_only else ("www.youtube.com", "www.google.com")):
        result = subprocess.run(["curl", "-q", "-s", "--noproxy", "", "--max-time", "4",
                                 "--socks5-hostname", f"127.0.0.1:{port}", "-o", "/dev/null",
                                 "-w", "%{http_code}", f"https://{host}/generate_204"],
                                stdout=subprocess.PIPE, text=True)
        if result.returncode == 0 and result.stdout.strip() == "204":
            return True
    return False


def player_probe(port):
    # A small GET and a separate HY2 instance both passed during the incident.
    # Match the HTTP/1.1 request size. No video, cookies or user identifiers.
    body = json.dumps({"context": {"client": {"clientName": "WEB",
                                              "clientVersion": "2.20261220.00.00"}},
                       "padding": "x" * 2800})
    result = subprocess.run(
        ["curl", "-q", "-s", "--http1.1", "--noproxy", "", "--max-time", "4",
         "--socks5-hostname", f"127.0.0.1:{port}", "--max-filesize", "65536",
         "-H", "Content-Type: application/json", "--data-binary", "@-",
         "-w", "\\n%{http_code} %{time_appconnect} %{time_starttransfer}",
         "https://www.youtube.com/youtubei/v1/player?prettyPrint=false"],
        input=body, stdout=subprocess.PIPE, text=True, errors="replace")
    payload, _, stats = result.stdout.rpartition("\n")
    try:
        code, tls, first = stats.split()
        if result.returncode == 28 and code == "000" and float(tls) > 0 and float(first) == 0:
            return "timeout"
        if not result.returncode and code == "200":
            response = json.loads(payload)
            status = response.get("playabilityStatus") if isinstance(response, dict) else None
            if isinstance(status, dict) and status.get("status"):
                return "reply"
    except ValueError:
        pass
    return "unknown"


def player_path(tag, safe):
    # Only two confirmed post-TLS timeouts on production authorize bypassing
    # a good sidecar score. HTTP errors and invalid responses are inconclusive.
    for _ in range(2):
        if not safe():
            raise PlaybackStarted
        result = player_probe(1080)
        if not safe():
            raise PlaybackStarted
        if result != "timeout":
            return result
    log("watch", f"player POST: two response timeouts via production {tag}")
    write(PLAYER_BAD, f"{int(time.time())} {tag}")
    return "timeout"


def player_excluded():
    row = read(PLAYER_BAD).split()
    if len(row) == 2 and row[0].isdigit() and 0 <= time.time() - int(row[0]) < 900:
        return row[1]
    return None


class PlaybackStarted(Exception):
    """Discard a partial comparison if the TV becomes busy or its state is lost."""


def check_idle():
    if not permitted("still-idle"):
        raise PlaybackStarted


def measure(port, cap, seconds, idle_only=True, still_frozen=None):
    if idle_only:
        check_idle()
    cmd = ["curl", "-q", "-s", "--noproxy", "", "--max-time", str(seconds),
           "--max-filesize", str(cap), "--socks5-hostname", f"127.0.0.1:{port}",
           "-o", "/dev/null", "-H", "Accept-Encoding: identity", "--range", f"0-{cap - 1}",
           "-w", "%{http_code} %{size_download} %{time_total}", GOOGLE]
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True) as proc:
        try:
            while True:
                try:
                    out, _ = proc.communicate(timeout=0.75)
                    break
                except subprocess.TimeoutExpired:
                    if idle_only:
                        check_idle()
                    elif still_frozen and not still_frozen():
                        raise PlaybackStarted
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    # A timed sample may end mid-body. Reject redirects, errors and empty replies.
    fields = out.split()
    if proc.returncode not in (0, 28) or len(fields) != 3 or fields[0] != "206":
        return 0.0
    size, elapsed = int(fields[1]), float(fields[2])
    if not 0 < size <= cap or elapsed <= 0:
        return 0.0
    return size * 8 / elapsed / 1_000_000


def scores(ports, names, cap):
    # Rotate the order so a single transient burst cannot win the comparison.
    samples = {name: [] for name in names}
    for order in (names, reversed(names), names):
        for name in order:
            samples[name].append(measure(ports[name], cap, 5))
    return {name: median(values) for name, values in samples.items()}


def pick(ports):
    now = int(time.time())
    last = read(PAIR).split()
    if len(last) == 2 and last[0].isdigit() and not PENDING.exists() and 0 <= now - int(last[0]) < 1800:
        if selector() == last[1]:
            return
    if not permitted("idle"):
        log("pick", "defer: TV active or idle not confirmed")
        return
    cur = selector()
    excluded = player_excluded()
    primaries = [name for name in PRIMARY if name in ports and name != excluded]
    rates = scores(ports, primaries, 12 * MIB)
    log("pick", f"current={cur} median Mbps " + " ".join(f"{k}={v:.2f}" for k, v in rates.items()))
    best = max(primaries, key=lambda name: (rates[name], name == cur), default=None)
    if not best or rates[best] < TARGET:
        # Test reserves only when both primaries fall short. Confirm the two
        # strongest reserves serially, retaining the primary if neither qualifies.
        reserves = [name for name in ports if name not in PRIMARY and name != excluded]
        short = scores(ports, reserves, 8 * MIB)
        finalists = sorted(short, key=short.get, reverse=True)[:2]
        confirmed = scores(ports, finalists, 25 * MIB)
        rates.update(confirmed)
        if cur not in rates and cur in ports and cur != excluded:
            rates.update(scores(ports, [cur], 12 * MIB))
        log("pick", "reserve Mbps " + " ".join(f"{k}={v:.2f}" for k, v in confirmed.items()))
        backup = max(confirmed, key=confirmed.get, default=None)
        if backup and (not best or rates[backup] >= TARGET or rates[best] == 0):
            best = backup
        if rates.get(cur, 0) > rates.get(best, 0):
            best = cur
    check_idle()
    if not best or rates[best] <= 0:
        log("pick", "no usable download, retry next idle check")
        return
    previous_ok = False
    if best != cur:
        verified = measure(ports[best], 12 * MIB, 5)
        floor = min(TARGET, rates[best] * 0.75)
        if (verified <= 0 or verified < floor or not online(ports[best])
                or player_probe(ports[best]) != "reply"):
            log("pick", f"{best} verification failed ({verified:.2f} Mbps), retry")
            return
        previous_ok = player_path(cur, lambda: selector() == cur and permitted("still-idle")) == "reply"
        if not change("pick", cur, best, f"median {rates[best]:.2f}, verify {verified:.2f} Mbps",
                      lambda: permitted("idle")):
            return
    elif selector() != cur:
        return
    else:
        log("pick", f"keep {best} ({rates[best]:.2f} Mbps)")
    result = player_path(best, lambda: selector() == best and permitted("still-idle"))
    if result != "reply":
        log("pick", f"production player transport unconfirmed on {best}, retry when idle")
        write(PENDING, "player")
        if result == "timeout" and previous_ok:
            change("pick", best, cur, "new production player POST timed out twice",
                   lambda: permitted("idle"))
        return
    write(PAIR, f"{int(time.time())} {best}")
    PENDING.unlink(missing_ok=True)


# Read only the foreground app, session ownership and progress. A paused,
# replaced, ambiguous or unavailable session must never authorize a rescue.
SNAPSHOT = """dumpsys activity activities | grep mResumedActivity
pidof org.smarttube.beta
cat /proc/sys/kernel/random/boot_id
dumpsys media_session | grep -E 'Sessions Stack|package=|active=|state=PlaybackState'
cat /sys/class/vdec/vdec_status"""


def playback():
    try:
        result = subprocess.run(["adb", "-s", TV, "shell", SNAPSHOT], stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=3, text=True)
    except subprocess.TimeoutExpired:
        return None
    if result.returncode:
        return None
    data = result.stdout
    owner = re.search(r"mResumedActivity:.* org\.smarttube\.beta/[^ ]*PlaybackActivity [^\n]+\n(\d+)\n([0-9a-f-]{36})\n", data)
    sessions = re.findall(r"package=(\S+)", data)
    if not owner or data.count("mResumedActivity:") != 1 or data.count("Sessions Stack - have") != 1:
        return None
    frames = re.findall(r"frame count\s*:\s*(\d+)", data)
    # Format discovery may block before the player publishes a MediaSession.
    # A positive no-decoder reading is required. Never grant switching rights.
    if (not sessions and "Sessions Stack - have 0 sessions:" in data and
            "state=PlaybackState" not in data and "active=" not in data and
            data.rstrip().endswith("No vdec.") and "vdec channel" not in data and "frame count" not in data):
        return (owner[0], None, None, None, None)
    if (sessions != ["org.smarttube.beta"] or "Sessions Stack - have 1 sessions:" not in data
            or "active=true" not in data or data.count("state=PlaybackState") != 1):
        return None
    state = re.search(r"PlaybackState \{state=([0367]), position=(-?\d+), buffered position=(-?\d+)", data)
    if not state or len(frames) > 1 or bool(frames) == ("No vdec." in data):
        return None
    return (owner[0], int(state[1]), int(state[2]), int(state[3]), frames[0] if frames else None)


def avoided(cur):
    # A different, still-frozen exit may need help before the old 120s lockout
    # expires. Quarantine the failing path instead of disabling all rescues.
    row = read(AVOID).split()
    if len(row) == 3 and row[0].isdigit() and row[2] == cur and 0 <= time.time() - int(row[0]) < 120:
        return row[1]
    return None


def rescue(ports, sample, rotation=0):
    if not sample or (sample[1] != 6 and sample[1:] != (0, 0, 0, None)):
        return None
    cur = selector()
    if cur not in ports:
        log("watch", f"no dedicated probe for {cur}, deferring to idle comparison")
        return None

    def unchanged():
        return playback() == sample and selector() == cur

    def probe(name):
        if not unchanged():
            raise PlaybackStarted
        speed = measure(ports[name], RESCUE_CAP, 2.5, idle_only=False, still_frozen=unchanged)
        if not unchanged():
            raise PlaybackStarted
        readings.append(f"{name}={speed:.2f}")
        return speed

    readings = []
    try:
        startup = sample[1:] in ((0, 0, 0, None), (6, 0, 0, None))
        stalled_api = startup and player_path(cur, unchanged) == "timeout"
        if sample[1] == 0 and not stalled_api:
            return None
        if not stalled_api:
            speed = probe(cur)
            if speed >= TARGET:
                speed = min(speed, probe(cur))
                if speed >= TARGET:
                    return None
        excluded = {cur, avoided(cur), player_excluded()}
        peers = [n for n in PRIMARY if n in ports and n not in excluded]
        backups = [n for n in RESERVE if n in ports and n not in excluded]
        # Bound live traffic. Rotate across reserves if a freeze persists.
        if backups:
            offset = (2 * rotation) % len(backups)
            backups = (backups[offset:] + backups[:offset])[:2]
        for group in (peers, backups):
            rates = {name: probe(name) for name in group}
            for name in sorted(rates, key=rates.get, reverse=True):
                if rates[name] < TARGET:
                    break
                verified = probe(name)
                if verified < TARGET or not online(ports[name], youtube_only=True):
                    continue
                if not unchanged():
                    raise PlaybackStarted
                if player_probe(ports[name]) != "reply":
                    continue
                cause = "player POST timeout" if stalled_api else f"frozen buffer, {speed:.2f}"
                reason = f"{cause} -> {rates[name]:.2f}, verify {verified:.2f} Mbps"
                if change("watch", cur, name, reason, unchanged):
                    now = int(time.time())
                    write(AVOID, f"{now} {cur} {name}")
                    write(COOLDOWN, now)
                    write(FAILS, 0)
                    result = player_probe(1080)
                    log("watch", f"post-switch {name}: production player transport={result}")
                    return name
                return None
        log("watch", f"no confirmed {TARGET} Mbps exit, keep {cur}")
    except PlaybackStarted:
        log("watch", "cancelled rescue: session, progress or selector changed")
    finally:
        if readings:
            log("watch", "rescue Mbps " + " ".join(readings))
    return None


class Monitor:
    def __init__(self):
        self.previous = None
        self.last = self.since = self.next_probe = 0
        self.rotation = 0
        self.followup = None

    def check_recovery(self, sample, now):
        if not self.followup:
            return
        owner, tag, started, first = self.followup
        if not sample or sample[0] != owner or selector() != tag:
            log("watch", f"post-switch {tag}: playback verification unavailable")
        elif now - started > 30 or sample[1] == 7:
            log("watch", f"post-switch {tag}: no confirmed frame progress")
        elif sample[1] == 3 and sample[4] is not None and first is not None and int(sample[4]) > first:
            log("watch", f"post-switch {tag}: decoder advancing {first} -> {sample[4]}")
        else:
            frames = int(sample[4]) if sample[1] == 3 and sample[4] is not None else None
            self.followup = owner, tag, started, frames
            return
        self.followup = None

    def observe(self, ports, sample, now):
        self.check_recovery(sample, now)
        if not sample or not self.previous or sample[0] != self.previous[0]:
            self.rotation = 0
            self.next_probe = 0
        elif sample[1] != self.previous[1]:
            # An earlier "waiting for player" message cannot suppress state 6.
            self.next_probe = 0
        # MediaSession positions can stay unchanged for an entire video.
        # Check actual hardware progress, and start over on seeks or new sessions.
        if not sample or sample != self.previous or now - self.last > 6:
            self.since = now
            self.previous = sample
        self.last = now
        status = {"time": int(time.time()), "smarttube": sample is not None}
        if sample:
            status.update(state=sample[1], position=sample[2], buffered=sample[3],
                          frames=sample[4], frozen_seconds=round(now - self.since, 1))
        write(RUN / "dsh-watch-state.json", json.dumps(status))
        if not sample or now - self.since < 6 or now < self.next_probe:
            return
        _, state, position, buffered, frames = sample
        if state in (None, 0):
            if frames is None and now - self.since >= 15:
                log("watch", f"SmartTube waiting for player {now-self.since:.1f}s "
                    f"state={state} no decoder, queued idle comparison")
                write(PENDING, "startup")
                self.next_probe = now + 30
            if now - self.since < 15 or sample[1:] != (0, 0, 0, None):
                return
        else:
            if state == 3 and frames is None:
                return
            log("watch", f"SmartTube frozen {now-self.since:.1f}s state={state} frame={frames} "
                         f"position={position} buffered={buffered}, queued idle comparison")
            write(PENDING, "stall")
            self.next_probe = now + 15
        # Stale PLAYING metadata or an application error is insufficient
        # for an IP change. A real outage is checked independently below.
        if state in (0, 6) and time.time() - int(read(COOLDOWN) or 0) >= 30:
            switched = rescue(ports, sample, self.rotation)
            self.rotation = 0 if switched else self.rotation + 1
            if switched:
                self.followup = sample[0], switched, time.monotonic(), None


def outage(ports):
    cur = selector()
    if online(1080):
        write(FAILS, 0)
        return
    previous = read(FAILS).split()
    if not previous or previous[0] != cur:
        write(FAILS, f"{cur} 1")
        return
    if not permitted("can-recover"):
        return
    # Let the sustained buffering branch confirm actual throughput. A single
    # successful 204 on another route must not bypass its acceptance checks.
    sample = playback()
    if sample and sample[1] == 6:
        return
    for name in dict.fromkeys((*PRIMARY, *ports)):
        if name in (cur, player_excluded()) or name not in ports or not online(ports[name]):
            continue
        if online(1080):
            write(FAILS, 0)
            return
        if change("watch", cur, name, "repeated outage", lambda: permitted("can-recover")):
            write(FAILS, 0)
            write(PENDING, "outage")
            write(COOLDOWN, int(time.time()))
        return
    log("watch", f"no reachable backup during outage on {cur}")


def tick(mode, monitor, health_due):
    with (RUN / "dsh-media-exit.lock").open("a") as lock:
        try:
            # Do not lose the idle window to the frequent, short decoder poll.
            flags = fcntl.LOCK_EX if mode == "pick" else fcntl.LOCK_EX | fcntl.LOCK_NB
            fcntl.flock(lock, flags)
        except BlockingIOError:
            return False
        exits = json.loads(MAP.read_text())
        if not exits or len(set(exits)) != len(exits):
            raise ValueError("invalid probe map")
        ports = {name: 19201 + i for i, name in enumerate(exits)}
        if mode == "pick":
            try:
                pick(ports)
            except PlaybackStarted:
                log("pick", "cancelled comparison: TV left confirmed idle")
        else:
            if mode == "monitor":
                monitor.observe(ports, playback(), time.monotonic())
            if health_due:
                outage(ports)
        return True


def main(mode):
    monitor = Monitor()
    if mode != "monitor":
        tick(mode, monitor, True)
        return
    next_health = 0
    while True:
        start = time.monotonic()
        due = start >= next_health
        try:
            if tick(mode, monitor, due) and due:
                next_health = start + 60
        except (OSError, ValueError, KeyError, subprocess.SubprocessError, RuntimeError) as exc:
            log("watch", f"observation unavailable: {exc}")
            monitor = Monitor()
            next_health = start + 15
        time.sleep(max(0.5, start + 3 - time.monotonic()))


if __name__ == "__main__":
    main(sys.argv[1])
