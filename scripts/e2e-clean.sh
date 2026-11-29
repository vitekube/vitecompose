#!/bin/sh
# Deletes the Docker Compose stacks this repository's tests create, and their private directories.
# Names are listed exactly, so no other Compose project on the machine can be affected.
set -u

temp="${TMPDIR:-/tmp}"
for name in \
  vitecompose-e2e \
  vitecompose-e2e-foreign \
  vitecompose-e2e-lock \
  vitecompose-e2e-keep \
  vitecompose-e2e-rebuild \
  vitecompose-e2e-evidence \
  vitecompose-e2e-filter \
  vitecompose-e2e-pool-w1 \
  vitecompose-e2e-pool-w2 \
  vitecompose-e2e-pool-unusable-w1 \
  vitecompose-e2e-pool-unusable-w2 \
  vitecompose-e2e-pool-keep-w1 \
  vitecompose-e2e-pool-keep-w2 \
  vitecompose-e2e-pool-signal-w1 \
  vitecompose-e2e-pool-signal-w2 \
  vitecompose-quick-start \
  vitecompose-environment \
  vitecompose-tarball; do
  containers="$(docker ps -aq --filter "label=com.docker.compose.project=$name")"
  if [ -n "$containers" ]; then
    docker compose -p "$name" down --volumes --remove-orphans >/dev/null 2>&1 || \
      docker rm -f $containers >/dev/null 2>&1 || true
  fi
  networks="$(docker network ls -q --filter "label=com.docker.compose.project=$name")"
  if [ -n "$networks" ]; then
    docker network rm $networks >/dev/null 2>&1 || true
  fi
  volumes="$(docker volume ls -q --filter "label=com.docker.compose.project=$name")"
  if [ -n "$volumes" ]; then
    docker volume rm $volumes >/dev/null 2>&1 || true
  fi
  rm -rf "${temp%/}/vitecompose/$name"
done
