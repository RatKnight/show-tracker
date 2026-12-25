#!/usr/bin/env bash
# Builds the image the way the server does and checks that it really runs:
# starts, becomes healthy, serves the app, keeps its data (encrypted) across a
# restart, and stops cleanly. Run from the repository root; needs Docker.
set -euo pipefail

NAME=show-tracker-image-test
KEY=image-test-key-that-protects-nothing-real
say() { echo "== $*"; }
fail() { echo "FAILED: $*"; docker logs "$NAME" 2>&1 | tail -40 || true; exit 1; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; docker volume rm "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

say "build"
docker build --pull -t "$NAME" .

start() {
  docker run -d --name "$NAME" -p 127.0.0.1::3000 -v "$NAME:/data" -e DATA_KEY="$KEY" "$NAME" >/dev/null
  URL="http://$(docker port "$NAME" 3000/tcp | head -1)"
  for _ in $(seq 1 60); do
    [ "$(curl -s -m 2 "$URL/healthz" || true)" = ok ] && return
    [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = true ] || fail "the container stopped"
    sleep 0.5
  done
  fail "no answer within 30 seconds"
}

say "start"
start
[ "$(docker exec "$NAME" id -un)" = node ] || fail "not running as the node user"
docker exec "$NAME" sh -c '! command -v npm && ! command -v yarn' >/dev/null || fail "a package manager is still in the image"

say "every page file the browser needs"
for path in / /styles.css /sw.js /manifest.webmanifest /icon.svg $(cd app && ls js/*.js js/lang/*.js | sed 's|^|/|'); do
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$URL$path")
  [ "$code" = 200 ] || fail "$path answered $code"
done

say "create an account"
CODE=$(docker logs "$NAME" 2>&1 | sed -n 's/.*Setup code for the first visit: //p')
curl -sf -m 5 -H "Origin: $URL" -H 'Content-Type: application/json' -d "{\"username\":\"tester\",\"password\":\"image-test\",\"code\":\"$CODE\"}" "$URL/api/setup" >/dev/null || fail "setup was refused"
docker exec "$NAME" grep -q '"encrypted":true' /data/state.json || fail "the data file is not encrypted"
docker exec "$NAME" grep -q tester /data/state.json && fail "the data file is readable"

say "the image's own health check"
for _ in $(seq 1 45); do
  health=$(docker inspect -f '{{.State.Health.Status}}' "$NAME")
  [ "$health" = healthy ] && break
  sleep 1
done
[ "$health" = healthy ] || fail "health check says $health"

say "stop cleanly, then start again with the same data"
docker stop -t 10 "$NAME" >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$NAME")" = 0 ] || fail "did not stop cleanly"
docker rm "$NAME" >/dev/null
start
curl -sf -m 5 "$URL/api/session" | grep -q '"setup":true' || fail "the account was lost"

docker exec "$NAME" sh -c 'echo "node $(node -v), alpine $(cat /etc/alpine-release), built $(cat /etc/show-tracker-built), patched $(cat /etc/show-tracker-patched)"; apk info -v 2>/dev/null | grep -E "^(busybox|libssl3|libcrypto3|musl|zlib)-[0-9]"'
say "all good"
