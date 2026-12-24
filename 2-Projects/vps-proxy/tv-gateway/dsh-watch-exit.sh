#!/bin/bash
# Manual invocations retain the existing one-shot health check.
exec python3 -B "$(dirname -- "$0")/dsh_media_exit.py" "${1:-watch}"
