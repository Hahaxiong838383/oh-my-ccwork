#!/bin/bash
SSH_BASE=(ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=5 -o IdentitiesOnly=yes -i "$HOME/.ssh/id_ed25519_air")
REMOTE='ADB=/opt/homebrew/bin/adb; S=2d13719e; $ADB -s $S devices -l | head -5; for p in com.xingin.xhs com.ss.android.ugc.aweme tv.danmaku.bili com.jingdong.app.mall com.taobao.taobao com.taobao.idlefish; do if $ADB -s $S shell pm path "$p" >/dev/null 2>&1; then v=$($ADB -s $S shell dumpsys package "$p" 2>/dev/null | grep versionName | head -1 | tr -d "\r" | awk -F= "{print \$2}"); echo "OK $p $v"; else echo "MISSING $p"; fi; done'
if ! "${SSH_BASE[@]}" -o HostKeyAlias=10.10.10.12 -J dev198 fu-121@192.168.61.177 "$REMOTE"; then
  echo FALLBACK_DIRECT
  "${SSH_BASE[@]}" fu-121@10.10.10.12 "$REMOTE"
fi
