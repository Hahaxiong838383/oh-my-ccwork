#!/bin/bash
# Offline tests. All gateway, network and TV operations go to command stubs.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export RUNTIME_DIRECTORY="$work" DSH_PROBE_MAP="$work/map" LOG="$work/commands"
export PATH="$work:$PATH"
echo '["current","steady","burst","unconfirmed"]' > "$DSH_PROBE_MAP"
echo current > "$work/selector"
touch "$LOG"

cat > "$work/adb" <<'STUB'
#!/bin/bash
echo "adb $*" >> "$LOG"
case "$*" in
    *get-state*) [ -f "$RUNTIME_DIRECTORY/disconnected" ] && exit 1; echo device ;;
    *mResumedActivity*)
        if [ -f "$RUNTIME_DIRECTORY/view" ]; then cat "$RUNTIME_DIRECTORY/view"; exit 0; fi
        mode=$(cat "$RUNTIME_DIRECTORY/mode")
        [ "$mode" = unknown ] && exit 1
        [ "$mode" = off ] && exit 1
        pkg=com.dangbei.tvlauncher
        [ "$mode" = foreground ] && pkg=com.player.diyp2020
        [ "$mode" = buffering ] && pkg=org.smarttube.beta
        echo "mResumedActivity: ActivityRecord{abcdef u0 $pkg/.Player t1}"
        if [ "$mode" = buffering ]; then echo 'Sessions Stack - have 2 sessions:'
        else echo 'Sessions Stack - have 1 sessions:'; fi
        echo 'package=com.example.audio'
        echo 'active=true'
        echo "state=PlaybackState {state=2, position=0}"
        if [ "$mode" = buffering ]; then echo 'package=org.smarttube.beta'; echo 'active=true'; fi
        [[ "$mode" = background || "$mode" = buffering ]] && echo "state=PlaybackState {state=6, position=0}"
        echo 'No vdec.'
        ;;
    *vdec_status*)
        if [ -f "$RUNTIME_DIRECTORY/decoder" ]; then cat "$RUNTIME_DIRECTORY/decoder"; exit 0; fi
        echo 'frame count : 20'
        [ ! -f "$RUNTIME_DIRECTORY/advancing" ] || date +%s%N | sed 's/^/frame count : /'
        ;;
    *pidof*) echo 123 ;;
    *logcat*) echo 'SabrPoTokenError' ;;
    *) exit 7 ;;
esac
exit 0
STUB
cat > "$work/curl" <<'STUB'
#!/bin/bash
echo "curl $*" >> "$LOG"
case "$*" in
    *' -X PUT '*)
        name=$(echo "${!#}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])')
        echo "$name" > "$RUNTIME_DIRECTORY/selector"
        ;;
    *'/connections'*) cat "$RUNTIME_DIRECTORY/flows";;
    *'/proxies/proxy'*) printf '{"now":"%s"}\n' "$(cat "$RUNTIME_DIRECTORY/selector")" ;;
    *'/youtubei/v1/player?'*)
        [[ "$*" == *"--http1.1"* && "$*" == *"--data-binary @-"* ]] || exit 8
        read -r body || true
        [[ ${#body} -ge 2700 && "${body}" != *"videoId"* ]] || exit 9
        printf '{"playabilityStatus":{"status":"ERROR"}}\n200 0.3 0.6'
        ;;
    *'/generate_204'*)
        case "$*" in
            *'127.0.0.1:1080'*) [ -f "$RUNTIME_DIRECTORY/reachable" ] && echo 204 || echo 000 ;;
            *'127.0.0.1:19202'*) echo 204 ;;
            *'127.0.0.1:19201'*) [ -f "$RUNTIME_DIRECTORY/pair" ] && echo 204 || echo 000 ;;
            *) echo 000 ;;
        esac ;;
    *'--range'*)
        case "$*" in
            *':19201 '*) size=300000 ;;
            *':19202 '*'0-26214399'*) size=3100000 ;;
            *':19202 '*) size=4200000 ;;
            *':19203 '*'0-26214399'*) size=200000 ;;
            *':19203 '*) size=7000000 ;;
            *':19204 '*) size=3500000 ;;
        esac
        if [ -f "$RUNTIME_DIRECTORY/pair" ]; then
            read -r hk tv < "$RUNTIME_DIRECTORY/pair"
            case "$*" in
                *':19201 '*) size=$hk ;;
                *':19202 '*) size=$tv ;;
                *':1080 '*) size=1000000 ;; # Production download bypasses the selector.
            esac
        fi
        if [[ -f "$RUNTIME_DIRECTORY/become-busy" && "$*" == *':19202 '* && "$*" == *'0-12582911'* ]]; then
            echo foreground > "$RUNTIME_DIRECTORY/mode"
        fi
        echo "206 $size 1.0" ;;
    *) exit 8 ;;
esac
STUB
cat > "$work/ip" <<'STUB'
#!/bin/bash
case "$*" in
    *'route get'*) echo '192.168.1.144 dev eth1 src 192.168.1.19' ;;
    *'route show'*) echo 'default via 192.168.1.1 dev eth1' ;;
    *'neigh show'*)
        if [ -f "$RUNTIME_DIRECTORY/expired" ]; then
            rm "$RUNTIME_DIRECTORY/expired"
        elif [ -f "$RUNTIME_DIRECTORY/reconnecting" ]; then
            echo '192.168.1.144 dev eth1 INCOMPLETE '
            rm "$RUNTIME_DIRECTORY/reconnecting"
        else
            cat "$RUNTIME_DIRECTORY/neigh"
        fi ;;
esac
STUB
cat > "$work/ping" <<'STUB'
#!/bin/bash
if [ "${!#}" = '192.168.1.1' ]; then [ ! -f "$RUNTIME_DIRECTORY/lan-down" ]; else exit 1; fi
STUB
cat > "$work/logger" <<'STUB'
#!/bin/sh
echo "log $*" >> "$LOG"
STUB
printf '#!/bin/sh\nexit 0\n' > "$work/sleep"
chmod +x "$work/ip" "$work/ping" "$work/adb" "$work/curl" "$work/logger" "$work/sleep"

for mode in foreground background unknown; do
    echo "$mode" > "$work/mode"
    if "$here/dsh-media-state.sh" idle; then exit 1; fi
    "$here/dsh-media-pick-exit.sh"
done
! grep -q '^curl ' "$LOG" || exit 1
grep -qx 'ExecCondition=/usr/local/sbin/dsh-media-state.sh idle' "$here/dsh-media-v6ab.conf"
echo idle > "$work/mode"
"$here/dsh-media-state.sh" idle
touch "$work/become-busy"
"$here/dsh-media-pick-exit.sh"
grep -q '0-26214399' "$LOG"
[ "$(cat "$work/mode")" = foreground ]
[ "$(cat "$work/selector")" = current ]
! grep -q ' -X PUT ' "$LOG" || exit 1

rm "$work/become-busy"
echo idle > "$work/mode"
"$here/dsh-media-pick-exit.sh"
[ "$(cat "$work/selector")" = steady ]
echo current > "$work/selector"
: > "$LOG"
echo foreground > "$work/mode"
touch "$work/reachable"
"$here/dsh-watch-exit.sh"
[ "$(cat "$work/dsh-watch.fails")" = 0 ]
rm "$work/reachable"
"$here/dsh-watch-exit.sh"
[ "$(cat "$work/dsh-watch.fails")" = 'current 1' ]
touch "$work/advancing"
"$here/dsh-watch-exit.sh"
[ "$(cat "$work/selector")" = current ]
rm "$work/advancing"
"$here/dsh-watch-exit.sh"
[ "$(cat "$work/selector")" = current ]
echo buffering > "$work/mode"
"$here/dsh-watch-exit.sh"
[ "$(cat "$work/selector")" = steady ]
[ "$(cat "$work/dsh-watch.fails")" = 0 ]
! grep -q -- '--range' "$LOG" || exit 1

"$here/dsh-st-guard.sh"
grep -q 'PoToken errors in the last 5 minutes: 1' "$LOG"
! grep -Eq 'force-stop|logcat -c|rm -rf|rm -f' "$LOG" || exit 1
touch "$work/disconnected"
echo off > "$work/mode"
printf '192.168.1.144 FAILED \n' > "$work/neigh"
echo '{"connections":[]}' > "$work/flows"
"$here/dsh-media-state.sh" idle
: > "$work/decoder"
"$here/dsh-media-state.sh" can-recover
echo current > "$work/selector"
echo 0 > "$work/dsh-pick-sweep.stamp"
"$here/dsh-media-pick-exit.sh"
[ "$(cat "$work/selector")" = steady ]
echo current > "$work/selector"
"$here/dsh-watch-exit.sh"
[ "$(cat "$work/selector")" = current ]
"$here/dsh-watch-exit.sh"
[ "$(cat "$work/selector")" = steady ]
echo '192.168.1.144 dev eth1 STALE' > "$work/neigh"
if "$here/dsh-media-state.sh" idle; then exit 1; fi
echo '192.168.1.144 dev eth1 FAILED' > "$work/neigh"
echo '{"connections":[{"metadata":{"sourceIP":"192.168.1.144"}}]}' > "$work/flows"
if "$here/dsh-media-state.sh" idle; then exit 1; fi
echo '{"connections":[]}' > "$work/flows"
touch "$work/lan-down"
if "$here/dsh-media-state.sh" idle; then exit 1; fi
rm "$work/disconnected" "$work/lan-down"
echo foreground > "$work/mode"
if "$here/dsh-media-state.sh" can-recover; then exit 1; fi
echo malformed > "$work/decoder"
if "$here/dsh-media-state.sh" can-recover; then exit 1; fi
echo 'No vdec.' > "$work/decoder"
if "$here/dsh-media-state.sh" can-recover; then exit 1; fi
echo buffering > "$work/mode"
"$here/dsh-media-state.sh" can-recover
cat > "$work/smart-error" <<'VIEW'
    mResumedActivity: ActivityRecord{62b597f u0 org.smarttube.beta/com.liskovsoft.smartyoutubetv2.tv.ui.playback.PlaybackActivity t5856}
  Sessions Stack - have 1 sessions:
      package=org.smarttube.beta
      active=true
      state=PlaybackState {state=7, position=569914, buffered position=569914, speed=0.0, updated=594991, actions=2360191}
VIEW
cp "$work/smart-error" "$work/view"
"$here/dsh-media-state.sh" can-recover
echo current > "$work/selector"
echo 'current 1' > "$work/dsh-watch.fails"
"$here/dsh-watch-exit.sh"
[ "$(cat "$work/selector")" = steady ]
for edit in 's/active=true/active=false/' 's/package=org.smarttube.beta/package=com.player.diyp2020/' \
            's@ u0 org.smarttube.beta/@ u0 com.player.diyp2020/@' 's/{state=7,/{state=3,/' \
            's/{state=7,/{state=2,/' '/state=PlaybackState/d' 's/have 1 sessions/have 2 sessions/'; do
    sed "$edit" "$work/smart-error" > "$work/view"
    if "$here/dsh-media-state.sh" can-recover; then exit 1; fi
done
sed 's/have 1 sessions/have 2 sessions/' "$work/smart-error" > "$work/view"
printf '      package=com.example.audio\n      active=true\n      state=PlaybackState {state=3, position=10}\n' >> "$work/view"
if "$here/dsh-media-state.sh" can-recover; then exit 1; fi
cp "$work/smart-error" "$work/view"
printf 'No vdec.\nframe count : 30\n' > "$work/decoder"
if "$here/dsh-media-state.sh" can-recover; then exit 1; fi
echo 'PASS foreground SmartTube state 7 with no decoder, confirmed outage recovery, wrong owner, background playback, inactive session and ambiguous samples'
echo 'PASS offline: failed L2 + live router + empty flows, ambiguous neighbour, existing flows, broken LAN, empty/malformed decoder, software player, declared no-decoder with SmartTube buffering'
echo 'PASS idle, foreground, background, unknown, mid-scan start, serial ranking, healthy path, advancing frames, lightweight failover, diagnostic guard'

# Exercise both directions and the return from a healthy, non-primary exit.
rm -f "$work/view" "$work/decoder"
echo idle > "$work/mode"
echo '["hk-hy2","tv-hy2","zgo-reality"]' > "$DSH_PROBE_MAP"
echo zgo-reality > "$work/selector"
echo '3500000 3100000' > "$work/pair"
: > "$LOG"
"$here/dsh-media-pick-exit.sh"
[ "$(cat "$work/selector")" = hk-hy2 ]
[ "$(grep -c -- '--range' "$LOG")" = 7 ]
! grep -q ':19203 ' "$LOG" || exit 1
echo '3100000 3300000' > "$work/pair"
"$here/dsh-media-pick-exit.sh"
[ "$(cat "$work/selector")" = hk-hy2 ]
touch "$work/dsh-pick-pending"
"$here/dsh-media-pick-exit.sh"
[ "$(cat "$work/selector")" = tv-hy2 ]
echo '4000000 3000000' > "$work/pair"
touch "$work/dsh-pick-pending" "$work/become-busy"
"$here/dsh-media-pick-exit.sh"
[ "$(cat "$work/selector")" = tv-hy2 ]
[ -f "$work/dsh-pick-pending" ]
rm "$work/become-busy"
echo off > "$work/mode"
touch "$work/disconnected"
printf '192.168.1.144 dev eth1 FAILED \n' > "$work/neigh"
touch "$work/expired" "$work/lan-down"
if "$here/dsh-media-state.sh" still-idle; then exit 1; fi
rm "$work/lan-down"
touch "$work/expired"
"$here/dsh-media-state.sh" still-idle
echo '192.168.1.144 dev eth1 REACHABLE' > "$work/neigh"
touch "$work/expired"
if "$here/dsh-media-state.sh" still-idle; then exit 1; fi
for state in INCOMPLETE REACHABLE STALE; do
    touch "$work/reconnecting"
    echo "192.168.1.144 dev eth1 $state" > "$work/neigh"
    if "$here/dsh-media-state.sh" still-idle; then exit 1; fi
done
printf '192.168.1.144 dev eth1 FAILED \n' > "$work/neigh"
touch "$work/reconnecting"
"$here/dsh-media-state.sh" still-idle
touch "$work/reconnecting"
echo '{"connections":[{"metadata":{"sourceIP":"192.168.1.144"}}]}' > "$work/flows"
if "$here/dsh-media-state.sh" still-idle; then exit 1; fi
echo '{"connections":[]}' > "$work/flows"
touch "$work/reconnecting"
printf '192.168.1.144 FAILED \n' > "$work/neigh"
"$here/dsh-media-pick-exit.sh"
[ "$(cat "$work/selector")" = hk-hy2 ]
[ ! -f "$work/dsh-pick-pending" ]
echo 'PASS dual-primary return, faster peer in both directions, cooldown, foreground cancellation, padded FAILED'

# Replay an actual X96-style stale MediaSession and a confirmed rebuffer.
rm "$work/disconnected" "$work/dsh-watch-switched"
sed -e '/mResumedActivity/a 12338\n082ee4a7-cb2d-4109-9507-dd1fc408f990' \
    -e 's/{state=7,/{state=6,/' "$work/smart-error" > "$work/view"
echo 'frame count : 27102' >> "$work/view"
echo '100000 3000000' > "$work/pair"
PYTHONPATH="$here" python3 -B - <<'PY'
import dsh_media_exit as policy
from unittest.mock import patch
ports = {"hk-hy2":19201, "tv-hy2":19202}
sample = policy.playback()
assert sample and sample[1] == 6 and sample[4] == "27102"
monitor = policy.Monitor()
for t in range(0, 15, 3):
    monitor.observe(ports, (sample[0], 3, 29602, 32533, str(2000 + 30*t)), t)
assert not policy.PENDING.exists()
for t in (15, 18, 21):
    monitor.observe(ports, (sample[0], 3, 29602, 32533, "2701"), t)
assert policy.PENDING.exists() and policy.selector() == "hk-hy2"
monitor = policy.Monitor()
for t in (30, 33):
    monitor.observe(ports, sample, t)
monitor.observe(ports, None, 36)
monitor.observe(ports, sample, 39)
assert policy.selector() == "hk-hy2"
with patch.object(policy, "playback", side_effect=[sample, sample, None]):
    policy.rescue(ports, sample)
assert policy.selector() == "hk-hy2"
for t in (42, 45):
    monitor.observe(ports, sample, t)
assert policy.selector() == "tv-hy2"
assert policy.COOLDOWN.exists()
assert policy.avoided("tv-hy2") == "hk-hy2"
started = monitor.followup[2]
monitor.observe(ports, (sample[0], 3, 1, 10, "100"), started+3)
assert monitor.followup
monitor.observe(ports, (sample[0], 3, 1, 10, "110"), started+6)
assert not monitor.followup
with patch.object(policy, "measure") as probe:
    policy.rescue({"hk-hy2": 19201}, sample)
    probe.assert_not_called()

# Reproduce the 12:21 failure. 7.35 was formerly enough to win without a
# second sample. A reserve must beat the same threshold twice via its own port.
from contextlib import ExitStack
ports.update({"zgo-hy2": 19203, "rack-jp-hy2": 19204, "rack-jp": 19205})
def trial(scores, expected, rotating=0, reachable=True):
    with ExitStack() as ctx:
        def mock(name, **kwargs):
            return ctx.enter_context(patch.object(policy, name, **kwargs))
        mock("playback", return_value=sample)
        mock("selector", return_value="hk-hy2")
        mock("write")
        mock("online", return_value=reachable)
        probe=mock("measure", side_effect=scores)
        put=mock("change", return_value=True)
        assert policy.rescue(ports, sample, rotating) == expected
        assert put.call_count == int(expected is not None)
        if expected:
            assert put.call_args.args[2] == expected
            assert put.call_args.args[-1]()
        return [p.args[0] for p in probe.call_args_list]
assert trial([0.23, 7.35, 28, 16, 24], "zgo-hy2") == [19201,19202,19203,19204,19203]
trial([0.23, 7.35, 14, 19], None)
trial([0.23, 27, 3, 24, 21, 2, 23], "rack-jp-hy2")
trial([8, 21, 20], "tv-hy2")
trial([22, 24], None)
trial([0.23, 21, 20, 0, 0], None, reachable=False)
assert 19205 in trial([8, 7, 24, 2, 25], "rack-jp", 1)
with patch.object(policy, "playback", side_effect=[sample, sample, sample, None]), \
        patch.object(policy, "measure", side_effect=[1, 30]), patch.object(policy, "change") as put:
    policy.rescue(ports, sample)
    put.assert_not_called()
print('PASS 0.23 -> 7.35 rejection, repeat qualification, reserves, rotation, cancellation and post-switch frames')

# A failed connectivity check must not bypass bandwidth checks during buffering.
with patch.object(policy, "online", side_effect=[False, True]) as reach, \
        patch.object(policy, "read", return_value="tv-hy2 1"), \
        patch.object(policy, "permitted", return_value=True), \
        patch.object(policy, "change") as put:
    policy.outage(ports)
    assert reach.call_count == 1
    put.assert_not_called()

# A second freeze on the new path is actionable after 30 s, even while the
# previous exit is still excluded. A lack of advancing frames is not success.
switched = int(policy.read(policy.COOLDOWN))
for age in (29, 30, 97, 120):
    with patch.object(policy.time, "time", return_value=switched+age), \
            patch.object(policy, "rescue", return_value=None) as attempt:
        monitor = policy.Monitor()
        for t in (0, 3, 6):
            monitor.observe(ports, sample, t)
        assert attempt.call_count == int(age >= 30)
        assert policy.avoided("tv-hy2") == ("hk-hy2" if age < 120 else None)
monitor.followup = sample[0], "tv-hy2", 0, 100
with patch.object(policy, "log") as event:
    monitor.check_recovery((sample[0], 3, 1, 10, "100"), 31)
    assert monitor.followup is None and "no confirmed frame progress" in event.call_args.args[1]
print("PASS outage guard, second freeze at 97s, per-path exclusion and no false recovery")

# The December 27 startup failure happened before the first frame. A healthy
# download on the independent instance cannot rule out a hung production POST.
import subprocess
for code, body, want in [
    (28, "\n000 0.32 0", "timeout"), (28, "\n000 0 0", "unknown"),
    (28, "\n200 0.4 0.64", "unknown"), (0, "{}\n200 0.34 0.64", "unknown"),
    (0, "<html>\n200 0.34 0.64", "unknown"), (0, "{}\n403 0.34 0.64", "unknown"),
    (0, '{"playabilityStatus":{"status":"ERROR"}}\n200 0.34 0.6', "reply"),
]:
    with patch.object(policy.subprocess, "run", return_value=subprocess.CompletedProcess([], code, body)):
        assert policy.player_probe(1080) == want

startup = (sample[0], 0, 0, 0, None)
policy.COOLDOWN.unlink()
policy.AVOID.unlink()
for state in (startup, (sample[0], 6, 0, 0, None)):
    monitor = policy.Monitor()
    with patch.object(policy, "selector", return_value="tv-hy2"), \
            patch.object(policy, "playback", return_value=state), \
            patch.object(policy, "online", return_value=True), \
            patch.object(policy, "measure", side_effect=[0.43, 21.63, 15.15, 23.10]) as size, \
            patch.object(policy, "change", return_value=True) as put, \
            patch.object(policy, "player_probe", side_effect=["timeout","timeout","reply","reply"]) as request:
        delay = 15 if state[1] == 0 else 6
        for t in range(0, delay, 3):
            monitor.observe(ports, state, t)
        request.assert_not_called()
        monitor.observe(ports, state, delay)
        assert [c.args[0] for c in request.call_args_list] == [1080,1080,19203,1080]
        assert [c.args[0] for c in size.call_args_list] == [19201,19203,19204,19203]
        assert put.call_count == 1 and put.call_args.args[2] == "zgo-hy2"
        assert policy.player_excluded() == "tv-hy2" and monitor.followup
        policy.COOLDOWN.unlink()
        policy.AVOID.unlink()
        policy.PLAYER_BAD.unlink()

for replies in (["reply"], ["unknown"], ["timeout","reply"], ["timeout","unknown"]):
    with patch.object(policy, "playback", return_value=startup), \
            patch.object(policy, "player_probe", side_effect=replies), \
            patch.object(policy, "measure") as size, patch.object(policy, "change") as put:
        policy.rescue(ports, startup)
        size.assert_not_called()
        put.assert_not_called()
        assert not policy.PLAYER_BAD.exists()
with patch.object(policy, "playback", side_effect=[startup, startup, startup, None]), \
        patch.object(policy, "player_probe", return_value="timeout"), patch.object(policy, "change") as put:
    policy.rescue(ports, startup)
    put.assert_not_called()
    assert not policy.PLAYER_BAD.exists()
print("PASS production POST vs independent bandwidth, zero-frame startup, cancelled and ambiguous replies")

# A fast independent candidate can still be unusable after the idle switch.
# Roll back only if the previous production path answered and TV remains idle.
for still_idle in (True, False):
    policy.write(policy.RUN / "selector", "tv-hy2")
    policy.write(policy.PENDING, "startup")
    policy.PLAYER_BAD.unlink(missing_ok=True)
    idle_checks = iter([True, True, still_idle])
    def allowed(mode):
        return next(idle_checks) if mode == "idle" else True
    with patch.object(policy, "permitted", side_effect=allowed), \
            patch.object(policy, "scores", return_value={"hk-hy2":30,"tv-hy2":22}), \
            patch.object(policy, "measure", return_value=31), \
            patch.object(policy, "player_probe", side_effect=["reply","reply","timeout","timeout"]):
        policy.pick(ports)
    assert policy.selector() == ("tv-hy2" if still_idle else "hk-hy2")
    assert policy.player_excluded() == "hk-hy2"
    assert policy.read(policy.PENDING) == "player"
print("PASS failed production candidate rollback while idle only")
PY
! grep -q ':1080 .*--range' "$LOG" || exit 1
echo 'PASS stale position, frame freeze, unknown state reset, recovery during probe, confirmed buffering and rescue'

# A blocked extractor has a foreground activity but may have no player yet.
rm -f "$work/dsh-pick-pending"
sed -i '/Sessions Stack/,$d' "$work/view"
printf 'Sessions Stack - have 0 sessions:\nNo vdec.\n' >> "$work/view"
PYTHONPATH="$here" python3 -B - <<'PY'
import dsh_media_exit as policy
from unittest.mock import patch
sample = policy.playback()
assert sample and sample[1:] == (None, None, None, None)
monitor = policy.Monitor()
with patch.object(policy, "rescue") as rescue:
    for t in range(0, 15, 3):
        monitor.observe({}, sample, t)
    assert not policy.PENDING.exists()
    monitor.observe({}, sample, 15)
    assert policy.read(policy.PENDING) == "startup"
    rescue.assert_not_called()
PY
sed -i '/No vdec/d' "$work/view"
PYTHONPATH="$here" python3 -B -c 'import dsh_media_exit as policy; assert policy.playback() is None'
echo 'PASS transient ARP recheck, wake cancellation, startup-only detection and missing decoder data'
