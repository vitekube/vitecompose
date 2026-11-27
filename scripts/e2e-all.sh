#!/bin/sh
# Contract tests and every example, each on a real Docker Compose stack.
set -eu

# Also on failure, so a failed run leaves no stack behind.
trap 'sh scripts/e2e-clean.sh' EXIT

pnpm run e2e
pnpm --dir examples/quick-start run e2e
docker compose -p vitecompose-quick-start -f examples/quick-start/docker-compose.yaml down --volumes --remove-orphans
EXAMPLE_FRESH=1 pnpm --dir examples/environment run e2e
