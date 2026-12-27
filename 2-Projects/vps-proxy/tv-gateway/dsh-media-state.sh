#!/bin/bash
# Return success only on a positively observed safe condition.
set -u
TV_IP=192.168.1.144
TV="$TV_IP:5555"
tv() { timeout 5 adb -s "$TV" shell "$1"; }

# The ADB reconnect guard starts ARP every few seconds, even with the TV
# unplugged. Only wait out INCOMPLETE. Never accept it as an offline result.
failed_neighbour() {
    local iface=$1 row state attempt
    for ((attempt=0; attempt<=20; attempt++)); do
        row=$(ip -4 neigh show to "$TV_IP" dev "$iface") || return 1
        [[ -n "$row" ]] || return 2
        state=$(awk -v ip="$TV_IP" 'END {if (NR != 1 || $1 != ip) exit 1; print $NF}' <<< "$row") || return 1
        case "$state" in
            FAILED) return 0 ;;
            INCOMPLETE) sleep 0.2 ;;
            *) return 1 ;;
        esac
    done
    return 2
}

# ADB alone cannot distinguish boot, playback or power-off. Require a working
# on-link route and router, a failed ARP resolution for the TV, and zero live
# forwarded TV flows. The LAN check also protects an early boot before adbd.
offline() {
    local state route iface router reply flows
    state=$(timeout 3 adb -s "$TV" get-state 2>/dev/null) && [ "$state" = device ] && return 1
    route=$(ip -4 route get "$TV_IP") || return 1
    read -r dest dev iface _ <<< "$route"
    [[ "$dest" = "$TV_IP" && "$dev" = dev && -n "$iface" ]] || return 1
    if [[ "$1" != still-idle ]]; then
        router=$(ip -4 route show table main default dev "$iface" | awk '$1=="default" && $2=="via" {print $3; exit}')
        [ -n "$router" ] && ping -n -I "$iface" -c 1 -W 2 "$router" >/dev/null 2>&1 || return 1
        ping -n -I "$iface" -c 1 -W 4 "$TV_IP" >/dev/null 2>&1
        reply=$?
        [ "$reply" -eq 1 ] || return 1
    fi
    # A garbage-collected row or overlapping probes cannot authorize a scan.
    # Only a fresh full check (including both pings) can renew a prior idle
    # decision. Never retry positive, malformed, duplicate or reachable rows.
    local rc=0
    failed_neighbour "$iface" || rc=$?
    if [[ "$1" == still-idle && "$rc" == 2 ]]; then
        echo 'neighbour missing or still resolving, renewing full offline check' >&2
        offline idle
        return $?
    fi
    [[ "$rc" == 0 ]] || { echo "offline check rejected neighbour rc=$rc" >&2; return 1; }
    # ADB may have come online while the outstanding request completed.
    state=$(timeout 3 adb -s "$TV" get-state 2>/dev/null) && [ "$state" = device ] && return 1
    flows=$(curl -fsS --max-time 3 http://127.0.0.1:9090/connections) || return 1
    python3 -c 'import json,sys
connections=json.load(sys.stdin)["connections"]
if not isinstance(connections,list): sys.exit(1)
sys.exit(any(c["metadata"]["sourceIP"] == sys.argv[1] for c in connections))' "$TV_IP" <<< "$flows"
}

snapshot() {
    tv 'dumpsys activity activities | grep mResumedActivity; dumpsys media_session; cat /sys/class/vdec/vdec_status'
}
idle() {
    local view="$1"
    grep -q 'mResumedActivity:.* com\.dangbei\.tvlauncher/' <<< "$view" &&
    grep -Eiq '^[[:space:]]*No vdec\.[[:space:]]*$' <<< "$view" &&
    ! grep -Eq 'frame count|vdec channel' <<< "$view" &&
    grep -q 'Sessions Stack - have [0-9][0-9]* sessions:' <<< "$view" &&
    ! grep -Eq 'state=PlaybackState \{state=(3|4|5|6|8|9|10|11),' <<< "$view"
}
smarttube_stalled() {
    # The resumed Activity and the MediaSession can belong to different apps.
    # Check every session in the stack; a software player can have no vdec.
    awk '
        function finish_session() {
            if (!pkg || active == "active=false") return
            if (active != "active=true" || states != 1) { bad=1; return }
            if (pkg == "package=org.smarttube.beta") {
                if (state == 6 || state == 7) stalled++
                else bad=1
            } else if (state !~ /^[012]$/) bad=1
        }
        $1 == "mResumedActivity:" { resumed++; if (/ org\.smarttube\.beta\//) foreground++ }
        /Sessions Stack - have [0-9]+ sessions:/ { stacks++; expected=$5 }
        $1 ~ /^package=/ {
            finish_session()
            pkg=$1; sessions++; states=0; active=""; state=""
        }
        pkg && $1 ~ /^active=/ { active=$1 }
        pkg && $1 == "state=PlaybackState" && $2 ~ /^\{state=[0-9]+,$/ {
            state=$2; sub(/^\{state=/, "", state); sub(/,$/, "", state); states++
        }
        END {
            finish_session()
            exit !(resumed == 1 && foreground == 1 && stacks == 1 &&
                   sessions == expected && stalled == 1 && !bad)
        }' <<< "$1"
}
sample() {
    local raw
    raw=$(tv 'cat /sys/class/vdec/vdec_status') || return 1
    raw=${raw//$'\r'/}
    if grep -Eiq '^[[:space:]]*No vdec\.[[:space:]]*$' <<< "$raw"; then
        grep -Eivq '^[[:space:]]*(No vdec\.)?[[:space:]]*$' <<< "$raw" && return 1
        echo none
    else
        awk '$1=="frame" && $2=="count" && $3==":" && $4~/^[0-9]+$/ {print $4; found=1} END{exit !found}' <<< "$raw"
    fi
}

case "${1:-}" in
idle|still-idle)
    if view=$(snapshot 2>/dev/null) && [ -n "$view" ]; then
        idle "$view" || { [[ "$1" != still-idle ]] || echo 'active or ambiguous TV snapshot' >&2; exit 1; }
    else
        offline "$1" || { [[ "$1" != still-idle ]] || echo 'offline recheck failed' >&2; exit 1; }
    fi
    ;;
can-recover)
    before=$(sample 2>/dev/null) || { offline idle; exit $?; }
    sleep 2
    after=$(sample 2>/dev/null) || exit 1
    [[ "$before" == "$after" ]] || exit 1
    view=$(snapshot) || exit 1
    idle "$view" && exit 0
    smarttube_stalled "$view"
    ;;
*) exit 2 ;;
esac
