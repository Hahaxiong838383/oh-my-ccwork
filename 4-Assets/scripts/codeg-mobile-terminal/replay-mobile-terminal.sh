#!/usr/bin/env bash
# 按运行中的 Codeg 版本自动重放移动端全局终端抽屉补丁、构建对应 tag 静态包并免重启热替换（支持本机与 --mac-studio，内置代理自探测与并发文件锁）。
set -euo pipefail

export PATH="$HOME/local/node/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
export NODE_OPTIONS="--max-old-space-size=4096"

# systemd --user 不加载 ~/.bashrc；自动探测本机 127.0.0.1:10808 代理以访问 GitHub / npm
if [ -z "${HTTPS_PROXY:-}${https_proxy:-}" ]; then
  if python3 -c 'import socket; s=socket.create_connection(("127.0.0.1", 10808), 1); s.close()' 2>/dev/null; then
    export HTTP_PROXY="http://127.0.0.1:10808"
    export HTTPS_PROXY="http://127.0.0.1:10808"
    export ALL_PROXY="http://127.0.0.1:10808"
    export http_proxy="$HTTP_PROXY"
    export https_proxy="$HTTPS_PROXY"
    export all_proxy="$ALL_PROXY"
    export NO_PROXY="localhost,127.0.0.1,::1,[::1],10.0.0.0/8,100.64.0.0/10,192.168.0.0/16"
    export no_proxy="$NO_PROXY"
  fi
fi

LOCK_FILE="/tmp/codeg-mobile-terminal-replay-${UID:-1000}.lock"
exec 9>"$LOCK_FILE"
flock -w 900 9

REPO_DIR="$HOME/.local/share/codeg/codeg-upstream"
ART_ROOT="/data/home-studio/artifacts/codeg"
ARCH_ROOT="/data/home-studio/archives/codeg"
LOCAL_WEB="$HOME/.local/share/codeg/web"
MAC_HOST="fu-121@100.111.199.5"
MAC_REL="/Users/fu-121/mycc/2-Projects/multi-runtime-orchestration/codeg-company-macstudio/releases/current"

usage() {
  cat <<'EOF'
Usage:
  replay-mobile-terminal.sh [version]            # 构建并热替换本机 home-studio (默认自动检测运行中版本)
  replay-mobile-terminal.sh --build-only <ver>   # 仅构建指定版本静态包至 /data/home-studio/artifacts/codeg/
  replay-mobile-terminal.sh --mac-studio         # 自动检测公司 Mac Studio 运行版本、构建并免重启热替换
EOF
}

git_fetch_tags() {
  git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=25 fetch --tags origin || \
    HTTPS_PROXY="" HTTP_PROXY="" ALL_PROXY="" https_proxy="" http_proxy="" all_proxy="" \
    git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=25 fetch --tags origin
}

build_for_version() {
  local ver="$1"
  local tag="v${ver#v}"
  local clean_ver="${ver#v}"
  local out_art="${ART_ROOT}/web-mobile-terminal-${clean_ver}"

  findmnt -M /data >/dev/null
  mkdir -p "$ART_ROOT" "$ART_ROOT/patches"

  if [ ! -d "$REPO_DIR/.git" ]; then
    git clone --filter=blob:none https://github.com/spacering-net/codeg.git "$REPO_DIR"
  fi

  cd "$REPO_DIR"
  if ! git rev-parse "${tag}^{commit}" >/dev/null 2>&1; then
    git_fetch_tags
  fi

  if ! git rev-parse "${tag}^{commit}" >/dev/null 2>&1; then
    echo "ERROR: Upstream tag ${tag} not found in ${REPO_DIR}" >&2
    return 1
  fi

  local branch="patch/mobile-terminal-${tag}"
  local ref_patch_branch="patch/mobile-terminal-v0.62.0"
  if git show-ref --verify --quiet "refs/heads/${branch}"; then
    git checkout -f "$branch"
  else
    git checkout -f -B "$branch" "$tag"
    if ! git cherry-pick "$ref_patch_branch"; then
      git cherry-pick --abort || true
      echo "ERROR: Cherry-pick onto ${tag} had conflicts; aborting to avoid broken build." >&2
      return 2
    fi
  fi

  git format-patch -1 "$branch" --stdout > "${ART_ROOT}/patches/mobile-terminal-${tag}.patch"
  pnpm install --frozen-lockfile
  rm -rf out
  pnpm build

  rm -rf "${out_art}.tmp"
  cp -a out "${out_art}.tmp"
  rm -rf "$out_art"
  mv "${out_art}.tmp" "$out_art"
  echo "Built artifact ready: $out_art"
}

verify_http_mobile() {
  local base_url="$1"
  python3 - "$base_url" <<'PY'
import re, sys, urllib.request
base = sys.argv[1].rstrip("/")
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
html = opener.open(base + "/mobile", timeout=12).read().decode()
chunks = list(dict.fromkeys(re.findall(r"/_next/static/chunks/[^\"'\\\s<>)]+\.js", html)))
hits = []
for c in chunks:
    body = opener.open(base + c, timeout=12).read().decode("utf-8", "ignore")
    if "data-mobile-terminal-drawer" in body and "data-mobile-terminal-trigger" in body:
        hits.append(c)
if not hits:
    raise SystemExit("ERROR: Live /mobile chunks missing mobile terminal markers")
print("HTTP verified /mobile terminal chunks:", hits)
PY
}

deploy_local() {
  local ver="$1"
  local clean_ver="${ver#v}"
  local out_art="${ART_ROOT}/web-mobile-terminal-${clean_ver}"

  if [ ! -f "$out_art/mobile.html" ]; then
    build_for_version "$clean_ver"
  fi

  findmnt -M /data >/dev/null
  findmnt -M /data2 >/dev/null
  mkdir -p "$ARCH_ROOT"

  local ts
  ts="$(date +%Y%m%d-%H%M%S)"
  local bak="${ARCH_ROOT}/web.bak-${clean_ver}-${ts}"
  cp -a "$LOCAL_WEB" "$bak"
  echo "Backed up local web/ to: $bak"

  local stage="${LOCAL_WEB}.stage-${ts}"
  local oldtmp="${LOCAL_WEB}.old-${ts}"
  rm -rf "$stage" "$oldtmp"
  cp -a "$out_art" "$stage"
  if [ -d "$LOCAL_WEB/_next/static" ]; then
    cp -rn "$LOCAL_WEB/_next/static/"* "$stage/_next/static/" 2>/dev/null || true
  fi
  # Ensure Last-Modified strictly advances so HTTP If-Modified-Since revalidation always receives 200 OK
  find "$stage" \( -name "*.html" -o -name "*.txt" -o -name "sw.js" \) -exec touch {} +
  mv "$LOCAL_WEB" "$oldtmp"
  mv "$stage" "$LOCAL_WEB"
  rm -rf "$oldtmp"

  verify_http_mobile "http://127.0.0.1:3080"
}

deploy_mac_studio() {
  local mac_ver
  mac_ver="$(SSH_AUTH_SOCK="" ssh -i "$HOME/.ssh/id_ed25519" -o BatchMode=yes -o ConnectTimeout=8 "$MAC_HOST" "\"${MAC_REL}/codeg-server\" --version" | tr -d '[:space:]')"
  if [ -z "$mac_ver" ]; then
    echo "ERROR: Could not detect running codeg-server version on Mac Studio" >&2
    return 1
  fi
  echo "Detected Mac Studio codeg-server version: $mac_ver"
  local out_art="${ART_ROOT}/web-mobile-terminal-${mac_ver}"
  if [ ! -f "$out_art/mobile.html" ]; then
    build_for_version "$mac_ver"
  fi

  local ts
  ts="$(date +%Y%m%d-%H%M%S)"
  tar -C "$out_art" -czf - . | SSH_AUTH_SOCK="" ssh -i "$HOME/.ssh/id_ed25519" -o BatchMode=yes -o ConnectTimeout=10 "$MAC_HOST" "
    set -euo pipefail
    REAL_REL=\"\$(cd '${MAC_REL}' && pwd -P)\"
    BAK=\"\${REAL_REL}/web.bak-${mac_ver}-${ts}\"
    cp -a \"\${REAL_REL}/web\" \"\$BAK\"
    echo \"Backed up Mac Studio web/ to: \$BAK\"
    STAGE=\"\${REAL_REL}/web.stage-${ts}\"
    OLDTMP=\"\${REAL_REL}/web.old-${ts}\"
    rm -rf \"\$STAGE\" \"\$OLDTMP\"
    mkdir -m 700 \"\$STAGE\"
    tar -C \"\$STAGE\" -xzf -
    if [ -d \"\${REAL_REL}/web/_next/static\" ]; then
      cp -rn \"\${REAL_REL}/web/_next/static/\"* \"\$STAGE/_next/static/\" 2>/dev/null || true
    fi
    find \"\$STAGE\" \\( -name '*.html' -o -name '*.txt' -o -name 'sw.js' \\) -exec touch {} +
    mv \"\${REAL_REL}/web\" \"\$OLDTMP\"
    mv \"\$STAGE\" \"\${REAL_REL}/web\"
    rm -rf \"\$OLDTMP\"
  "
  SSH_AUTH_SOCK="" ssh -i "$HOME/.ssh/id_ed25519" -o BatchMode=yes -o ConnectTimeout=10 "$MAC_HOST" 'python3 - << "PY"
import re, urllib.request
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
html = opener.open("http://127.0.0.1:3080/mobile", timeout=12).read().decode()
chunks = list(dict.fromkeys(re.findall(r"/_next/static/chunks/[^\"'\''\\\s<>)]+\.js", html)))
hits = [c for c in chunks if "data-mobile-terminal-drawer" in opener.open("http://127.0.0.1:3080" + c, timeout=12).read().decode("utf-8", "ignore")]
assert hits, "Mac Studio /mobile missing mobile terminal markers"
print("Mac Studio HTTP verified /mobile terminal chunks:", hits)
PY'
}

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  usage
  exit 0
elif [ "${1:-}" = "--build-only" ]; then
  build_for_version "${2:?version required}"
elif [ "${1:-}" = "--mac-studio" ]; then
  deploy_mac_studio
else
  VER="${1:-}"
  if [ -z "$VER" ]; then
    PID="$(systemctl --user show codeg-server -p MainPID --value)"
    VER="$(python3 -c "import json, pathlib; print(json.loads(pathlib.Path('$HOME/.local/share/codeg/cli/endpoint-${PID}.json').read_text())['version'])")"
  fi
  deploy_local "$VER"
fi
