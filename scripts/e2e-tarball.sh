#!/bin/sh
# Installs the packed package in a new project outside this workspace, type-checks the quick-start
# tests against it, and runs them on a real Docker Compose stack.
set -eu

root="$(pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

npm pack --silent --pack-destination "$work" >/dev/null
cp examples/quick-start/*.ts examples/quick-start/*.yaml examples/quick-start/tsconfig.json "$work"
cd "$work"
sed -i.bak 's/name: "vitecompose-quick-start"/name: "vitecompose-tarball"/; s/reuse: process.env.EXAMPLE_FRESH !== "1"/reuse: false/' compose.setup.ts
rm compose.setup.ts.bak
cat > package.json <<'JSON'
{ "name": "vitecompose-tarball-test", "private": true, "type": "module" }
JSON
npm install --silent --save-dev ./vitecompose-*.tgz "vitest@$(node -p "require('$root/package.json').devDependencies.vitest")" "typescript@$(node -p "require('$root/package.json').devDependencies.typescript")" @types/node@24
npx tsc --noEmit
npx vitest run --testTimeout 180000
