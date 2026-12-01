#!/bin/sh
set -eu
TASKBOARD_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$TASKBOARD_ROOT"
exec node packages/server/dist/index.js
