#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
BASE_IMAGE="public.ecr.aws/lambda/nodejs:20"
PORT=3741
CONTAINER_HOST="127.0.0.1"

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${BASE_IMAGE} (one-time, ~600MB)"
docker pull "${BASE_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

LOG_FILE="$(mktemp)"
RIE_CACHE_HOME="$(mktemp -d)"
SERVER_PID=""

cleanup() {
  if [[ -n "${SERVER_PID:-}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    echo "==> Sending SIGTERM to server (pid ${SERVER_PID})"
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
    for i in $(seq 1 120); do
      kill -0 "${SERVER_PID}" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "${SERVER_PID}" 2>/dev/null; then
      echo "==> Server did not exit within 120s; SIGKILL"
      kill -KILL "${SERVER_PID}" 2>/dev/null || true
    fi
  fi
  ORPHANS=$(docker ps --filter "name=cdkd-local-" --format "{{.ID}}" 2>/dev/null || true)
  if [[ -n "${ORPHANS}" ]]; then
    echo "==> Cleaning up orphan containers"
    echo "${ORPHANS}" | xargs -r docker rm -f >/dev/null 2>&1 || true
  fi
  rm -f "${LOG_FILE}"
  rm -rf "${RIE_CACHE_HOME}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Starting cdkd local start-api on port ${PORT}"
# No --no-pull: cdkd pulls the AWS base image to copy the RIE from; the fresh XDG_CACHE_HOME
# forces a real extraction.
XDG_CACHE_HOME="${RIE_CACHE_HOME}" ${CDKD} local start-api \
  --port "${PORT}" \
  --container-host "${CONTAINER_HOST}" \
  >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!

echo "==> Waiting for HTTP API v2 server to come up (up to 120s — includes docker build)"
READY=0
for i in $(seq 1 240); do
  count=$(grep -c "Server listening" "${LOG_FILE}" 2>/dev/null) || count=0
  if [[ "${count}" -ge 1 ]]; then
    READY=1
    break
  fi
  sleep 0.5
done
if [[ "${READY}" -eq 0 ]]; then
  echo "FAIL: server did not come up within 120s. Log:"
  cat "${LOG_FILE}"
  exit 1
fi

echo "==> Server log preview:"
head -80 "${LOG_FILE}" | sed 's/^/    /'

PORT_HTTP=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(.*HTTP API v2\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
if [[ -z "${PORT_HTTP}" ]]; then
  echo "FAIL: could not extract HTTP API v2 port. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    HTTP API v2: ${PORT_HTTP}"

echo "==> Asserting discovered route"
if ! grep -E 'GET[[:space:]]+/[[:space:]]+to[[:space:]]' "${LOG_FILE}" >/dev/null; then
  echo "FAIL: route table did not include GET /. Log:"
  cat "${LOG_FILE}"
  exit 1
fi

curl_assert() {
  local label="$1"
  local url="$2"
  local needle="$3"
  shift 3
  local response=""
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if response=$(curl -sf "$@" "${url}" 2>&1); then
      if grep -q "${needle}" <<<"${response}"; then
        echo "    [${label}] OK  (${response})"
        return 0
      fi
    fi
    sleep 1
  done
  echo "FAIL: ${label} did not match ${needle}. Last response: ${response}"
  cat "${LOG_FILE}"
  return 1
}

echo "==> Smoke-testing route via curl"
curl_assert "GET / (container Lambda)" "http://127.0.0.1:${PORT_HTTP}/" '"fromContainer":true'
curl_assert "GET / env var" "http://127.0.0.1:${PORT_HTTP}/" '"greeting":"hello"'

curl_assert "GET /non-aws (non-AWS base image)" "http://127.0.0.1:${PORT_HTTP}/non-aws" '"fromNonAwsBase": true'
curl_assert "GET /non-aws image CMD" "http://127.0.0.1:${PORT_HTTP}/non-aws" '"args": \["from-image-cmd"\]'
curl_assert "GET /non-aws env var" "http://127.0.0.1:${PORT_HTTP}/non-aws" '"greeting": "from-non-aws-base"'
# A failed RIE mount only warns and runs the image as built, which GET / would survive.
if grep -qE "Could not (mount the Lambda Runtime Interface Emulator|read the ENTRYPOINT)" "${LOG_FILE}"; then
  echo "FAIL: cdkd ran a container-image Lambda without the mounted RIE. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -q "Fetching the Lambda Runtime Interface Emulator" "${LOG_FILE}"; then
  echo "FAIL: the server log does not show the RIE extraction (sentinel for the check above). Log:"
  cat "${LOG_FILE}"
  exit 1
fi

echo "==> All assertions passed"
