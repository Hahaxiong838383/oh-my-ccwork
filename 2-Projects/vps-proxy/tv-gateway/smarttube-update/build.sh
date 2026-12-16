#!/usr/bin/env bash
# build.sh BUILD_DIR OUTPUT.apk [KEYSTORE KEY_ALIAS]
# Optional signing reads KS_PASS and KEY_PASS (defaults to KS_PASS) from the environment.
set -euo pipefail
if [[ $# != 2 && $# != 4 ]]; then
    echo 'usage: build.sh BUILD_DIR OUTPUT.apk [KEYSTORE KEY_ALIAS]' >&2
    exit 2
fi
source_dir=$(cd -- "$(dirname -- "$0")" && pwd)
build_dir=$1
output=$2
toolchain=$HOME/.local/share/codeg-android-toolchain
export JAVA_HOME=${JAVA_HOME:-$toolchain/jdk-21}
sdk=${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$toolchain/android-sdk}}
tools=$sdk/build-tools/35.0.0
platform=$sdk/platforms/android-34/android.jar
export PATH="$JAVA_HOME/bin:$PATH"
if [[ $# == 4 ]]; then
    : "${KS_PASS:?set KS_PASS for the supplied keystore}"
    export KEY_PASS=${KEY_PASS:-$KS_PASS}
fi
mkdir -p -- "$build_dir" "$(dirname -- "$output")"
work=$(mktemp -d -- "$build_dir/tvupdate.XXXXXXXX")
work=$(cd -- "$work" && pwd)
staged=
trap 'rm -rf -- "$work"; if [[ -n "$staged" ]]; then rm -f -- "$staged"; fi' EXIT
export ANDROID_USER_HOME=$work/android-user
export TZ=UTC
mkdir -p -- "$work/classes" "$work/dex" "$ANDROID_USER_HOME"

"$JAVA_HOME/bin/javac" -encoding UTF-8 -g:none -source 8 -target 8 -Xlint:-options \
    -bootclasspath "$tools/core-lambda-stubs.jar:$platform" -d "$work/classes" \
    "$source_dir/UpdatePrompt.java" "$source_dir/CheckBeta.java"
"$JAVA_HOME/bin/jar" --create --file "$work/classes.jar" --no-manifest \
    --date=1980-01-02T00:00:00Z -C "$work/classes" .
"$tools/d8" --release --min-api 21 --lib "$platform" --output "$work/dex" "$work/classes.jar"
"$tools/aapt2" link -I "$platform" --manifest "$source_dir/AndroidManifest.xml" -o "$work/base.apk"
touch -t 198001020000 "$work/dex/classes.dex"
(cd -- "$work/dex" && zip -q -X "$work/base.apk" classes.dex)
"$tools/zipalign" -f 4 "$work/base.apk" "$work/aligned.apk"
result=$work/aligned.apk
if [[ $# == 4 ]]; then
    result=$work/signed.apk
    "$tools/apksigner" sign --ks "$3" --ks-key-alias "$4" --ks-pass env:KS_PASS --key-pass env:KEY_PASS \
        --v4-signing-enabled false --out "$result" "$work/aligned.apk"
    "$tools/apksigner" verify --verbose "$result"
fi
"$tools/zipalign" -c 4 "$result"
staged=$(mktemp -- "$output.tmp.XXXXXXXX")
cp -- "$result" "$staged"
mv -fT -- "$staged" "$output"
staged=
sha256sum -- "$output"
