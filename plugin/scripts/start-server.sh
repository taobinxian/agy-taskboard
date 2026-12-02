#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd -P)
# Checks upstream /api/health, reuses any healthy taskboard on PORT (default 19900),
# and bridges Antigravity Sidecar ANTIGRAVITY_SIDECAR_WEB_PORT when present.
exec node "$SCRIPT_DIR/sidecar-bridge.mjs"
