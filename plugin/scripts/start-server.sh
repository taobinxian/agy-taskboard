#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd -P)
TASKBOARD_ROOT=$(CDPATH= cd -P -- "$SCRIPT_DIR/../.." && pwd -P)
cd "$TASKBOARD_ROOT"
TASKBOARD_SLEEP_PID=""
trap 'if [ -n "${TASKBOARD_SLEEP_PID:-}" ]; then kill "$TASKBOARD_SLEEP_PID" 2>/dev/null || true; fi; exit 0' INT TERM
# A healthy taskboard instance owns its database and process. Reuse it without killing it.
# Polling keeps the Sidecar command alive; if that instance exits, take over normally.
while node --input-type=module -e '
try {
 const response=await fetch(`http://127.0.0.1:${process.env.PORT || 19900}/api/health`,{signal:AbortSignal.timeout(1500)});
 const health=await response.json();
 process.exit(response.ok && health.ok === true && health.service === "agy-taskboard" ? 0 : 1);
} catch {process.exit(1);}
' >/dev/null 2>&1; do
  # Sidecar hosts discover the web port from stdout, including when reusing an instance.
  if [ "${TASKBOARD_REUSE_ANNOUNCED:-}" != "1" ]; then
    echo "AGY Taskboard reusing http://127.0.0.1:${PORT:-19900}"
    TASKBOARD_REUSE_ANNOUNCED=1
  fi
  sleep 5 &
  TASKBOARD_SLEEP_PID=$!
  wait "$TASKBOARD_SLEEP_PID" || true
  TASKBOARD_SLEEP_PID=""
done
exec node packages/server/dist/index.js
