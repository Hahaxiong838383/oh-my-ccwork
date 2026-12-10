#!/bin/sh
# T5 v2 isolated systemd-run launcher (POSIX sh).
# Separates SUT (p003-t5-sut-<run>.slice with CPUQuota/MemoryMax) from LOADGEN
# (p003-t5-load-<run>.slice with NO quota). Never touches production units or paths.
set -eu

DRY_RUN=0
ROOT=""
RUN_ID="${T5_RUN_ID:-}"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
WORKDIR=$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)
NODE_BIN="${NODE_BIN:-$(command -v node 2>/dev/null || echo /usr/bin/node)}"

CPU_QUOTA="${T5_SUT_CPU_QUOTA:-50%}"
MEMORY_MAX="${T5_SUT_MEMORY_MAX:-768M}"
CPU_PERIOD="${T5_SUT_CPU_PERIOD:-}"
SAMPLER_INTERVAL_MS="${T5_SAMPLER_INTERVAL_MS:-1000}"
BASE_COPY_TIMEOUT_SEC="${T5_BASE_COPY_TIMEOUT_SEC:-1800}"

usage() {
  cat <<'EOF'
Usage: storage-t5-launch.sh [--dry-run] [--run-id <id>] [--workdir <apps/server>] [--root <dir> | <dir>]

Options:
  --dry-run        Print exact systemctl / systemd-run commands without executing them.
  --root <dir>     Synthetic run directory (must contain 'p003-t5-' and must not contain '/server/data').
  --run-id <id>    Alphanumeric run identifier used in slice/unit names (default: UTC timestamp, or 'dryrun' under --dry-run).
  --workdir <dir>  Working directory for apps/server (default: parent of scripts/).
  -h, --help       Show this help.

Environment overrides:
  T5_SUT_CPU_QUOTA       SUT slice CPUQuota (default: 50%)
  T5_SUT_MEMORY_MAX      SUT slice MemoryMax (default: 768M)
  T5_SUT_CPU_PERIOD      Optional SUT slice CPUQuotaPeriodSec (e.g. 100ms)
  T5_SAMPLER_INTERVAL_MS Resource sampler interval in ms (default: 1000)
  T5_* / ANALYTICS_WAL_MAX_BYTES  Forwarded to SUT receiver if set.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --root)
      [ "$#" -ge 2 ] || { echo "error: --root requires a path" >&2; exit 2; }
      ROOT="$2"
      shift 2
      ;;
    --run-id)
      [ "$#" -ge 2 ] || { echo "error: --run-id requires a value" >&2; exit 2; }
      RUN_ID="$2"
      shift 2
      ;;
    --workdir)
      [ "$#" -ge 2 ] || { echo "error: --workdir requires a path" >&2; exit 2; }
      WORKDIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [ -z "$ROOT" ]; then
        ROOT="$1"
        shift
      else
        echo "error: unexpected positional argument: $1" >&2
        exit 2
      fi
      ;;
  esac
done

if [ -z "$RUN_ID" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    RUN_ID="dryrun"
  else
    RUN_ID=$(date -u +%Y%m%d%H%M%S)
  fi
fi

if [ -z "$ROOT" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    ROOT="/tmp/p003-t5-${RUN_ID}"
  else
    echo "error: --root <dir> (containing 'p003-t5-') is required" >&2
    exit 2
  fi
fi

# Validate RUN_ID (alphanumeric, dash, underscore only)
case "$RUN_ID" in
  ""|*[!A-Za-z0-9_-]*)
    echo "error: invalid --run-id '$RUN_ID' (allowed: [A-Za-z0-9_-]+)" >&2
    exit 2
    ;;
esac

# Safety guards: synthetic directory only, never touch production data or unit paths
case "$ROOT" in
  *p003-t5-*) ;;
  *)
    echo "error: root path must contain 'p003-t5-': $ROOT" >&2
    exit 2
    ;;
esac
case "$ROOT" in
  */server/data*|*/etc/systemd*|*../*|*/..)
    echo "error: forbidden root path: $ROOT" >&2
    exit 2
    ;;
esac

# Validate numeric sampler interval
case "$SAMPLER_INTERVAL_MS" in
  ""|*[!0-9]*)
    echo "error: T5_SAMPLER_INTERVAL_MS must be a positive integer: $SAMPLER_INTERVAL_MS" >&2
    exit 2
    ;;
esac
case "$BASE_COPY_TIMEOUT_SEC" in
  ""|*[!0-9]*)
    echo "error: T5_BASE_COPY_TIMEOUT_SEC must be a positive integer: $BASE_COPY_TIMEOUT_SEC" >&2
    exit 2
    ;;
esac

# Expand hierarchical systemd slice name (dash-delimited per systemd.slice(5)) to its cgroup v2 relative path.
slice_to_cgroup_rel() {
  base="${1%.slice}"
  rel=""
  prefix=""
  old_ifs="$IFS"
  set -f
  IFS='-'
  for seg in $base; do
    if [ -z "$prefix" ]; then
      prefix="$seg"
    else
      prefix="${prefix}-${seg}"
    fi
    rel="${rel}/${prefix}.slice"
  done
  IFS="$old_ifs"
  set +f
  printf '%s' "$rel"
}

SUT_SLICE="p003-t5-sut-${RUN_ID}.slice"
LOAD_SLICE="p003-t5-load-${RUN_ID}.slice"
SUT_UNIT="p003-t5-sut-${RUN_ID}-receiver"
LOAD_SAMPLER_UNIT="p003-t5-load-${RUN_ID}-sampler"
LOAD_ARK_UNIT="p003-t5-load-${RUN_ID}-ark"
LOAD_CLIENT_UNIT="p003-t5-load-${RUN_ID}-client"
SUT_CGROUP_REL=$(slice_to_cgroup_rel "${SUT_SLICE}")
SUT_CGROUP_PATH="/sys/fs/cgroup${SUT_CGROUP_REL}"

# Shell-quote helper for unambiguous dry-run printing
print_cmd() {
  first=1
  for arg in "$@"; do
    if [ "$first" -eq 1 ]; then
      first=0
    else
      printf ' '
    fi
    case "$arg" in
      *[!A-Za-z0-9_./:=,%+-]*)
        printf "'%s'" "$(printf '%s' "$arg" | sed "s/'/'\\\\''/g")"
        ;;
      *)
        printf '%s' "$arg"
        ;;
    esac
  done
  printf '\n'
}

run_cmd() {
  if [ "$DRY_RUN" -eq 1 ]; then
    print_cmd "$@"
  else
    "$@"
  fi
}

# Build forwarded --setenv arguments for SUT receiver
SUT_SETENV=""
append_env_if_set() {
  var_name="$1"
  eval "var_is_set=\${${var_name}+1}"
  if [ -n "${var_is_set:-}" ]; then
    eval "var_val=\${${var_name}}"
    SUT_SETENV="${SUT_SETENV}${var_name}=${var_val}
"
  fi
}

for v in \
  T5_SOAK T5_SOAK_PREFLIGHT T5_SOAK_SMOKE \
  T5_DEVICES T5_EVENTS T5_BATCH T5_SEED T5_DEADLINE_MS \
  T5_MAINTENANCE T5_BACKUP T5_COVERING_INDEX T5_ARK_HISTORY_INDEXES T5_ROLLUP_PREFIX_INDEX \
  T5_ARK_SINGLE_WRITER T5_MIN_BATCH_INTERVAL_MS T5_MAX_REJECT_RATIO \
  T5_QUERY_MODE T5_QUERY_RATE_PER_SEC T5_QUERY_MAX_CONCURRENCY T5_QUERY_BOOTSTRAP_ITERATIONS \
  T5_BASE_DB T5_BASE_DB_MIN_ROWS \
  T5_PROFILE_SQL T5_DIAGNOSTIC_SCHEDULING T5_DIAGNOSTIC_GENERIC_READER T5_DIAGNOSTIC_WAL_RECLAIM \
  T5_ARK_EXPORT_SQL_PROFILE T5_EXTERNAL_READY_TIMEOUT_MS \
  ANALYTICS_WAL_MAX_BYTES; do
  append_env_if_set "$v"
done

if [ "$DRY_RUN" -eq 0 ]; then
  if [ "$(uname -s)" != "Linux" ]; then
    echo "error: storage-t5-launch.sh requires Linux systemd-run (use --dry-run to inspect commands)" >&2
    exit 1
  fi
  command -v systemd-run >/dev/null 2>&1 || { echo "error: systemd-run not found" >&2; exit 1; }
  command -v systemctl >/dev/null 2>&1 || { echo "error: systemctl not found" >&2; exit 1; }
  if [ -e "$ROOT" ]; then
    echo "error: root directory already exists (never reuse a run): $ROOT" >&2
    exit 1
  fi
  if [ ! -f /sys/fs/cgroup/cgroup.controllers ]; then
    echo "error: cgroup v2 unified hierarchy (/sys/fs/cgroup/cgroup.controllers) required" >&2
    exit 1
  fi
else
  echo "# T5 v2 isolated launch plan (DRY RUN — no commands executed)"
  echo "# run_id=${RUN_ID}"
  echo "# root=${ROOT}"
  echo "# workdir=${WORKDIR}"
  echo "# sut_slice=${SUT_SLICE} (CPUQuota=${CPU_QUOTA}, MemoryMax=${MEMORY_MAX}${CPU_PERIOD:+, CPUQuotaPeriodSec=${CPU_PERIOD}})"
  echo "# load_slice=${LOAD_SLICE} (unconstrained)"
  echo "# sut_cgroup=${SUT_CGROUP_PATH}"
fi

CLEANED_UP=0
cleanup() {
  if [ "$DRY_RUN" -eq 0 ] && [ "$CLEANED_UP" -eq 0 ]; then
    CLEANED_UP=1
    systemctl stop "${LOAD_CLIENT_UNIT}.service" "${LOAD_ARK_UNIT}.service" "${LOAD_SAMPLER_UNIT}.service" >/dev/null 2>&1 || true
    systemctl stop "${SUT_UNIT}.service" >/dev/null 2>&1 || true
    systemctl stop "${LOAD_SLICE}" "${SUT_SLICE}" >/dev/null 2>&1 || true
    systemctl revert "${SUT_SLICE}" >/dev/null 2>&1 || true
    systemctl reset-failed "${SUT_UNIT}.service" "${LOAD_CLIENT_UNIT}.service" "${LOAD_ARK_UNIT}.service" "${LOAD_SAMPLER_UNIT}.service" "${SUT_SLICE}" "${LOAD_SLICE}" >/dev/null 2>&1 || true
  fi
}

if [ "$DRY_RUN" -eq 0 ]; then
  trap 'cleanup' EXIT
  trap 'cleanup; exit 130' INT
  trap 'cleanup; exit 143' TERM
fi

# 1. Configure SUT slice limits (--runtime only; never touches /etc/systemd/system)
set -- systemctl set-property --runtime "${SUT_SLICE}" \
  CPUAccounting=yes MemoryAccounting=yes IOAccounting=yes \
  "CPUQuota=${CPU_QUOTA}" "MemoryMax=${MEMORY_MAX}"
if [ -n "$CPU_PERIOD" ]; then
  set -- "$@" "CPUQuotaPeriodSec=${CPU_PERIOD}"
fi
run_cmd "$@"

# 2. Launch SUT receiver unit inside SUT slice (includes Brain child + rollup/backup/export children)
set -- systemd-run \
  "--unit=${SUT_UNIT}" \
  "--slice=${SUT_SLICE}" \
  "--description=P003 T5 SUT receiver (${RUN_ID})" \
  "--working-directory=${WORKDIR}" \
  --property=CPUAccounting=yes \
  --property=MemoryAccounting=yes \
  --property=IOAccounting=yes \
  --setenv="T5_LOADGEN=external" \
  --setenv="T5_SUT_SLICE=${SUT_SLICE}" \
  --setenv="T5_SUT_CGROUP=${SUT_CGROUP_REL}" \
  --setenv="T5_SUT_CPU_QUOTA=${CPU_QUOTA}" \
  --setenv="T5_SUT_MEMORY_MAX=${MEMORY_MAX}"
if [ -n "$CPU_PERIOD" ]; then
  set -- "$@" --setenv="T5_SUT_CPU_PERIOD=${CPU_PERIOD}"
fi
OLD_IFS="$IFS"
set -f
IFS='
'
for kv in $SUT_SETENV; do
  [ -n "$kv" ] && set -- "$@" --setenv="$kv"
done
IFS="$OLD_IFS"
set +f
set -- "$@" "${NODE_BIN}" --experimental-sqlite --import tsx scripts/storage-capacity-load.ts run "${ROOT}"
run_cmd "$@"

# Wait for SUT to finish base DB preparation and emit loadgen-request.json before launching LOADGEN,
# so multi-GB T5_BASE_DB copying never times out LOADGEN or pollutes resource sampling.
if [ "$DRY_RUN" -eq 0 ]; then
  wait_req=0
  while [ ! -f "${ROOT}/loadgen-request.json" ]; do
    if [ -f "${ROOT}/FAILURE.json" ]; then
      echo "error: SUT wrote FAILURE.json before loadgen-request.json" >&2
      exit 1
    fi
    st=$(systemctl show -p ActiveState --value "${SUT_UNIT}.service" 2>/dev/null || echo "inactive")
    case "$st" in
      active|activating|reloading) ;;
      *)
        echo "error: SUT unit exited (${st}) before writing loadgen-request.json" >&2
        exit 1
        ;;
    esac
    if [ "$wait_req" -ge "$BASE_COPY_TIMEOUT_SEC" ]; then
      echo "error: timed out (${BASE_COPY_TIMEOUT_SEC}s) waiting for ${ROOT}/loadgen-request.json" >&2
      exit 1
    fi
    sleep 1
    wait_req=$((wait_req + 1))
  done
  actual_cg=$(systemctl show -p ControlGroup --value "${SUT_SLICE}" 2>/dev/null || true)
  if [ -n "$actual_cg" ]; then
    SUT_CGROUP_REL="$actual_cg"
    SUT_CGROUP_PATH="/sys/fs/cgroup${actual_cg}"
  fi
fi

# 3. Launch independent resource sampler inside LOADGEN slice (no quota), targeting SUT slice cgroup
set -- systemd-run \
  "--unit=${LOAD_SAMPLER_UNIT}" \
  "--slice=${LOAD_SLICE}" \
  "--description=P003 T5 resource sampler (${RUN_ID})" \
  "--working-directory=${WORKDIR}"
if [ -n "${T5_EXTERNAL_READY_TIMEOUT_MS:-}" ]; then
  set -- "$@" --setenv="T5_EXTERNAL_READY_TIMEOUT_MS=${T5_EXTERNAL_READY_TIMEOUT_MS}"
fi
set -- "$@" "${NODE_BIN}" --experimental-sqlite --import tsx scripts/storage-resource-sampler.ts \
  --cgroup "${SUT_CGROUP_PATH}" \
  --out "${ROOT}/resources.jsonl" \
  --root "${ROOT}" \
  --ready-file "${ROOT}/sampler-ready.json" \
  --stop-file "${ROOT}/sampler-stop.json" \
  --done-file "${ROOT}/sampler-done.json" \
  --interval-ms "${SAMPLER_INTERVAL_MS}"
run_cmd "$@"

# 4. Launch external Ark snapshot producer CLI inside LOADGEN slice (no quota)
set -- systemd-run \
  "--unit=${LOAD_ARK_UNIT}" \
  "--slice=${LOAD_SLICE}" \
  "--description=P003 T5 external Ark producer (${RUN_ID})" \
  "--working-directory=${WORKDIR}"
if [ -n "${T5_EXTERNAL_READY_TIMEOUT_MS:-}" ]; then
  set -- "$@" --setenv="T5_EXTERNAL_READY_TIMEOUT_MS=${T5_EXTERNAL_READY_TIMEOUT_MS}"
fi
set -- "$@" "${NODE_BIN}" --experimental-sqlite --import tsx scripts/storage-ark-producer-cli.ts "${ROOT}"
run_cmd "$@"

# 5. Launch external capacity HTTP load client inside LOADGEN slice (no quota)
set -- systemd-run \
  "--unit=${LOAD_CLIENT_UNIT}" \
  "--slice=${LOAD_SLICE}" \
  "--description=P003 T5 external capacity client (${RUN_ID})" \
  "--working-directory=${WORKDIR}"
if [ -n "${T5_EXTERNAL_READY_TIMEOUT_MS:-}" ]; then
  set -- "$@" --setenv="T5_EXTERNAL_READY_TIMEOUT_MS=${T5_EXTERNAL_READY_TIMEOUT_MS}"
fi
set -- "$@" "${NODE_BIN}" --experimental-sqlite --import tsx scripts/storage-capacity-client.ts "${ROOT}"
run_cmd "$@"

if [ "$DRY_RUN" -eq 1 ]; then
  exit 0
fi

# 6. Wait for SUT receiver unit to complete, then wait briefly for loadgen units to drain and propagate exit code
while true; do
  state=$(systemctl show -p ActiveState --value "${SUT_UNIT}.service" 2>/dev/null || echo "inactive")
  case "$state" in
    active|activating|reloading|deactivating)
      sleep 1
      ;;
    *)
      break
      ;;
  esac
done

sut_result=$(systemctl show -p Result --value "${SUT_UNIT}.service" 2>/dev/null || echo "unknown")
sut_status=$(systemctl show -p ExecMainStatus --value "${SUT_UNIT}.service" 2>/dev/null || echo "1")

# Allow loadgen units up to 15s to exit cleanly after SUT signals stop
wait_i=0
while [ "$wait_i" -lt 15 ]; do
  still_up=0
  for u in "${LOAD_CLIENT_UNIT}.service" "${LOAD_ARK_UNIT}.service" "${LOAD_SAMPLER_UNIT}.service"; do
    st=$(systemctl show -p ActiveState --value "$u" 2>/dev/null || echo "inactive")
    case "$st" in
      active|activating|deactivating) still_up=1 ;;
    esac
  done
  [ "$still_up" -eq 0 ] && break
  sleep 1
  wait_i=$((wait_i + 1))
done

cleanup
echo "SUT unit ${SUT_UNIT}.service finished: Result=${sut_result} ExecMainStatus=${sut_status} Root=${ROOT}"
if [ "$sut_result" = "success" ] && [ "$sut_status" = "0" ]; then
  exit 0
fi
if [ -n "$sut_status" ] && [ "$sut_status" != "0" ]; then
  exit "$sut_status"
fi
exit 1
