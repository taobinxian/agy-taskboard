#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd -P)
TASKBOARD_ROOT=$(CDPATH= cd -P -- "$SCRIPT_DIR/../.." && pwd -P)
exec node "$TASKBOARD_ROOT/packages/mcp/dist/index.js"
