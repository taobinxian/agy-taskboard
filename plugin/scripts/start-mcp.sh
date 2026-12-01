#!/bin/sh
set -eu
TASKBOARD_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
exec node "$TASKBOARD_ROOT/packages/mcp/dist/index.js"
