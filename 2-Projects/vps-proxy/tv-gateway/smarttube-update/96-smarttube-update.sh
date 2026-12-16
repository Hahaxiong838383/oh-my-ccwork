#!/system/bin/sh
# Magisk late_start service. The firmware starts service.d entries as root.
# Only the local UI needs a foreground launch; fetching is done as its own UID.
PATH=/system/bin:/system/xbin
export PATH
dir=/data/misc/x96-boot-status
receipt=$dir/smarttube-update
pkg=cn.hahaxiong.tvupdate
component=$pkg/.UpdatePrompt
boot=$(cat /proc/sys/kernel/random/boot_id) || exit 1
case ${1:-} in
    '') /system/bin/sh "$0" --watch </dev/null >/dev/null 2>&1 & exit 0 ;;
    --watch) ;;
    *) exit 2 ;;
esac
umask 077
exec 9>/data/adb/dsh-gateway/smarttube-update.lock || exit 1
flock -n 9 9>&9 || exit 0
record() {
    # boot, state, installed code/name, upstream code/name, last successful query (epoch).
    printf '%s %s %s %s %s %s %s\n' "$boot" "$1" "$local_code" "$local_name" "$latest" "$name" "$checked" > "$receipt.$$" &&
        chmod 0644 "$receipt.$$" && mv -f "$receipt.$$" "$receipt"
}
version() {
    info=$(dumpsys package org.smarttube.beta) || return 1
    local_code=$(echo "$info" | sed -n 's/^[[:space:]]*versionCode=\([0-9]*\) .*/\1/p' | head -1)
    local_name=$(echo "$info" | sed -n 's/^[[:space:]]*versionName=\([0-9][0-9.]*\)$/\1/p' | head -1)
    [ -n "$local_code" ] && [ -n "$local_name" ]
}
fetch() {
    apk=$(pm path "$pkg" | sed -n 's/^package:\(\/data\/app\/.*\/base.apk\)$/\1/p')
    uid=$(pm list packages -U "$pkg" | awk -v p="package:$pkg" '$1==p && $2~/^uid:[0-9]+$/ {sub(/^uid:/,"",$2); print $2}')
    [ -n "$apk" ] && [ -r "$apk" ] && [ -n "$uid" ] && [ "$uid" -ge 10000 ] || return 1
    answer=$(timeout 65 /system/xbin/su "$uid,$uid,3003" /system/bin/env CLASSPATH="$apk" \
        /system/bin/app_process /system/bin cn.hahaxiong.tvupdate.CheckBeta) || return 1
    [ "$(echo "$answer" | wc -l)" -eq 1 ] && echo "$answer" | grep -Eq '^[1-9][0-9]{0,9} [0-9]+(\.[0-9]+)+$' || return 1
    latest=${answer%% *}; name=${answer#* }; checked=$(date +%s)
}
idle_home() {
    dumpsys power | grep -q 'mWakefulness=Awake' || return 1
    home=$(cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.HOME | tail -1)
    case "$home" in */*) ;; *) return 1 ;; esac
    home_pkg=${home%%/*}
    resumed=$(dumpsys activity activities | grep 'mResumedActivity:' | head -1)
    case "$resumed" in *" $home_pkg/"*) ;; *) return 1 ;; esac
    grep -Eq '^No vdec\.[[:space:]]*$' /sys/class/vdec/vdec_status || return 1
    sessions=$(dumpsys media_session) || return 1
    echo "$sessions" | grep -q 'Sessions Stack - have' || return 1
    echo "$sessions" | grep -Eq 'state=PlaybackState \{state=(3|4|5|6|8|9|10|11),' && return 1
    playback=$(dumpsys audio) || return 1
    echo "$playback" | grep -qi 'PlaybackActivityMonitor' || return 1
    ! echo "$playback" | grep -E 'AudioPlaybackConfiguration .*state:started' | grep -q 'USAGE_MEDIA'
}
while [ "$(getprop sys.boot_completed)" != 1 ] || [ ! -d "$dir" ]; do sleep 10; done
local_code=-; local_name=-; latest=-; name=-; checked=-
state=unchecked
if [ -r "$receipt" ] && read -r epoch prev c v upstream ver stamp extra < "$receipt" &&
   [ "$epoch" = "$boot" ] && [ -z "$extra" ]; then
    case "$prev" in
        current|installed_ahead|prompted) exit 0 ;;
        available) case "$upstream" in ''|*[!0-9]*) ;; *) state=available; latest=$upstream; name=$ver; checked=$stamp ;; esac ;;
    esac
fi
delay=30
while :; do
    if version && { [ "$state" = available ] || fetch; }; then
        if [ "$local_code" -ge "$latest" ]; then
            if [ "$local_code" = "$latest" ]; then state=current; else state=installed_ahead; fi
            record "$state" || exit 1
            log -t SmartTubeUpdate "$state installed=$local_name upstream=$name"
            exit 0
        fi
        if [ "$state" != available ]; then
            state=available
            record "$state" || exit 1
            log -t SmartTubeUpdate "update available $local_name -> $name"
        fi
        if idle_home; then
            sleep 2
            if version && [ "$local_code" -lt "$latest" ] && idle_home; then
                result=$(am start -W --user 0 -n "$component" --es installed "$local_name" --ei installedCode "$local_code" \
                    --es latest "$name" --ei latestCode "$latest" 2>&1)
                if echo "$result" | grep -q '^Status: ok' && echo "$result" | grep -Fq "Activity: $pkg/"; then
                    record prompted || exit 1
                    log -t SmartTubeUpdate "prompt displayed $local_name -> $name"
                    exit 0
                fi
            fi
        fi
        sleep 12
    else
        if [ "$state" != available ]; then record retry; fi
        sleep "$delay"
        [ "$delay" -ge 900 ] || delay=$((delay * 2))
        [ "$delay" -le 900 ] || delay=900
    fi
done
