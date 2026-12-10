"""Run the production watcher against a private Android command/filesystem fixture."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


WATCH = Path(__file__).with_name("96-smarttube-update.sh")
MOCK = r"""#!/bin/sh
mode=$(cat "$BOX/mode")
case ${0##*/} in
  getprop) echo 1 ;;
  pm)
    case "$1" in
      path) echo "package:$BOX/data/app/helper/base.apk" ;;
      list) echo "package:cn.hahaxiong.tvupdate uid:10101" ;;
    esac ;;
  su) [ "$1" = "10101,10101,3003" ] || exit 1; shift; exec "$@" ;;
  app_process)
    [ "$2" = cn.hahaxiong.tvupdate.CheckBeta ] || exit 1
    echo fetch >> "$BOX/fetches"
    first=$(head -1 "$BOX/answers")
    sed -i '1d' "$BOX/answers"
    [ "$first" != offline ] && [ -n "$first" ] || exit 1
    echo "$first" ;;
  cmd) echo 'tv.home/.Home' ;;
  dumpsys)
    case "$1" in
      package) printf ' versionCode=2475 minSdk=17\n versionName=32.85\n' ;;
      power) echo mWakefulness=Awake ;;
      activity)
        case "$mode" in
          player) echo 'mResumedActivity: ActivityRecord{12 u0 org.smarttube.beta/.Main t2}' ;;
          *) echo 'mResumedActivity: ActivityRecord{12 u0 tv.home/.Home t3}' ;;
        esac ;;
      media_session)
        [ "$mode" = unknown ] && exit 0
        echo 'Sessions Stack - have 1 sessions:'
        [ "$mode" != session ] || echo 'state=PlaybackState {state=3, position=12}' ;;
      audio)
        echo PlaybackActivityMonitor
        [ "$mode" != audio ] || echo 'AudioPlaybackConfiguration piid:5 state:started USAGE_MEDIA' ;;
    esac ;;
  am)
    printf '%s\n' "$mode $*" >> "$BOX/prompts"
    echo 'Status: ok'
    echo 'Activity: cn.hahaxiong.tvupdate/.UpdatePrompt' ;;
  log) : ;;
  sleep)
    read -r expect next < "$BOX/sleeps"
    if [ "$expect" != "$1" ] || [ -z "$next" ]; then
      echo "unexpected sleep $1 in $mode, expected $expect" >&2
      kill -TERM "$PPID"
      exit 1
    fi
    cat "$BOX/data/misc/x96-boot-status/smarttube-update" >> "$BOX/receipts-at-sleep"
    sed -i '1d' "$BOX/sleeps"
    echo "$next" > "$BOX/mode"
    if [ "$next" = decoder ]; then echo 'frame count: 987'; else echo 'No vdec.'; fi > "$BOX/sys/class/vdec/vdec_status" ;;
esac
"""


class WatchTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.box = Path(temp.name)
        self.receipt = self.box / "data/misc/x96-boot-status/smarttube-update"
        self.boot = self.box / "proc/sys/kernel/random/boot_id"
        for path in ("system/bin", "system/xbin", "data/app/helper", "data/adb/dsh-gateway",
                     "sys/class/vdec", "proc/sys/kernel/random", "data/misc/x96-boot-status"):
            (self.box / path).mkdir(parents=True)
        self.boot.write_text("boot-A\n")
        self.write("mode", "home")
        self.write("sys/class/vdec/vdec_status", "No vdec.")
        for name in ("answers", "sleeps", "fetches", "prompts", "receipts-at-sleep", "data/app/helper/base.apk"):
            self.write(name, "")

        mock = self.box / "mock"
        mock.write_text(MOCK)
        mock.chmod(0o700)
        bin_dir = self.box / "system/bin"
        for name in "sh env cat sed head tail grep date awk chmod mv timeout flock wc".split():
            (bin_dir / name).symlink_to(shutil.which(name))
        for name in "getprop pm dumpsys cmd app_process am log sleep".split():
            (bin_dir / name).symlink_to(mock)
        (self.box / "system/xbin/su").symlink_to(mock)

        # Preserve the shell conditionals and argument lists. Rebase device paths,
        # including the escaped /data/app/ path in the APK-path sed expression.
        script = WATCH.read_text()
        for prefix in ("/system/", "/data/", "/proc/sys/kernel/", "/sys/class/"):
            script = script.replace(prefix, str(self.box) + prefix)
        escaped_root = str(self.box).replace("/", r"\/")
        script = script.replace(r"\/data\/app\/", escaped_root + r"\/data\/app\/")
        self.script = self.box / "watch.sh"
        self.script.write_text(script)

    def write(self, name, text):
        (self.box / name).write_text(text + "\n" if text else "")

    def lines(self, name):
        return (self.box / name).read_text().splitlines()

    def watch(self):
        p = subprocess.run(["/bin/sh", self.script, "--watch"], env={**os.environ, "BOX": str(self.box)},
                           capture_output=True, text=True, timeout=8)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.lines("sleeps"), [], "watcher exited before the planned state transitions")
        return self.receipt.read_text().split()

    def test_current_ahead_and_boot_scope(self):
        self.write("answers", "2475 32.85\n2474 32.84")
        self.assertEqual(self.watch()[:6], ["boot-A", "current", "2475", "32.85", "2475", "32.85"])
        self.watch()
        self.assertEqual(self.lines("fetches"), ["fetch"])
        self.boot.write_text("boot-B\n")
        self.assertEqual(self.watch()[:6], ["boot-B", "installed_ahead", "2475", "32.85", "2474", "32.84"])
        self.assertEqual(self.lines("fetches"), ["fetch", "fetch"])
        self.assertEqual(self.lines("prompts"), [])

    def test_resume_pending_receipt(self):
        self.receipt.write_text("boot-A available 2475 32.85 2476 32.86 1712345678\n")
        self.write("sleeps", "2 home")
        self.assertEqual(self.watch()[1], "prompted")
        self.assertEqual(self.lines("fetches"), [])
        self.assertEqual(len(self.lines("prompts")), 1)

    def test_retry_and_prompt_only_on_idle_home(self):
        self.write("answers", "offline\n2476 32.86")
        self.write("mode", "player")
        # A player, a live decoder, active media/audio and unknown state each veto
        # the prompt. Playback resuming during the two-second recheck vetoes it too.
        self.write("sleeps", "30 player\n12 decoder\n12 session\n12 audio\n12 unknown\n12 home\n2 player\n12 home\n2 home")
        self.assertEqual(self.watch()[:6], ["boot-A", "prompted", "2475", "32.85", "2476", "32.86"])
        history = [line.split()[1] for line in self.lines("receipts-at-sleep")]
        self.assertEqual(history, ["retry"] + ["available"] * 8)
        self.assertEqual(self.lines("fetches"), ["fetch", "fetch"])
        prompts = self.lines("prompts")
        self.assertEqual(len(prompts), 1)
        args = prompts[0].split()
        self.assertEqual(args[:2], ["home", "start"])
        self.assertEqual(args[args.index("-n") + 1], "cn.hahaxiong.tvupdate/.UpdatePrompt")
        for flag, key, value in (("--es", "installed", "32.85"), ("--es", "latest", "32.86"),
                                 ("--ei", "installedCode", "2475"), ("--ei", "latestCode", "2476")):
            at = args.index(key)
            self.assertEqual(args[at - 1:at + 2], [flag, key, value])
        self.watch()
        self.assertEqual(self.lines("prompts"), prompts)
        self.assertEqual(len(self.lines("fetches")), 2)


if __name__ == "__main__":
    unittest.main()
