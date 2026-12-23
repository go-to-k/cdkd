#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-$(docker version --format '{{.Server.Arch}}')"
BUSYBOX_IMAGE="public.ecr.aws/docker/library/busybox:1.36"
TARGET="CdkdLocalStartAlbFixture:Alb"
HOST_PORT=8080
EXPECTED_BANNER="OK from cdkd-local-start-alb-fixture"

cleanup() {
  echo "==> Cleanup: stopping any leftover containers + networks"
  if [[ -n "${CDKD_PID:-}" ]] && kill -0 "${CDKD_PID}" 2>/dev/null; then
    kill -TERM "${CDKD_PID}" 2>/dev/null || true
    for _ in $(seq 1 60); do
      if ! kill -0 "${CDKD_PID}" 2>/dev/null; then break; fi
      sleep 0.5
    done
    kill -KILL "${CDKD_PID}" 2>/dev/null || true
  fi
  docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' \
    | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --filter "name=cdkd-local-" --format '{{.ID}}' \
    | xargs -r docker network rm >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Pre-test orphan sweep"
cleanup

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${BUSYBOX_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

OUT_FILE=$(mktemp)
trap 'rm -f "${OUT_FILE}"; cleanup' EXIT
trap 'rm -f "${OUT_FILE}"; (exit 130); cleanup; exit 130' INT
trap 'rm -f "${OUT_FILE}"; (exit 143); cleanup; exit 143' TERM

echo "==> Booting cdkd local start-alb (listener 80 -> host ${HOST_PORT})"
${CDKD} local start-alb "${TARGET}" \
  --lb-port "80=${HOST_PORT}" \
  --no-pull --container-host 127.0.0.1 \
  > "${OUT_FILE}" 2>&1 &
CDKD_PID=$!

echo "==> Waiting for boot banner (up to 90s)"
BOOTED=0
for _ in $(seq 1 90); do
  if grep -q "Service(s) running:" "${OUT_FILE}" 2>/dev/null; then
    BOOTED=1
    break
  fi
  if ! kill -0 "${CDKD_PID}" 2>/dev/null; then
    echo "FAIL: cdkd exited before reaching the boot banner"
    echo "----- service output -----"
    cat "${OUT_FILE}"
    echo "--------------------------"
    exit 1
  fi
  sleep 1
done

if [[ "${BOOTED}" -ne 1 ]]; then
  echo "FAIL: service did not reach the boot banner within 90s"
  echo "----- service output -----"
  cat "${OUT_FILE}"
  echo "--------------------------"
  exit 1
fi

if ! grep -qE "ALB front-door: https?://[^[:space:]]+:${HOST_PORT} " "${OUT_FILE}"; then
  echo "FAIL: expected an 'ALB front-door' banner on host port ${HOST_PORT}"
  echo "----- service output -----"
  cat "${OUT_FILE}"
  echo "--------------------------"
  exit 1
fi

echo "==> Sending HTTP request to local front-door at http://127.0.0.1:${HOST_PORT}/"
# Retry: the front-door can be ready before busybox httpd binds port 80.
RESPONSE=""
HTTP_OK=0
for attempt in $(seq 1 30); do
  if RESPONSE=$(curl --silent --show-error --max-time 5 \
        "http://127.0.0.1:${HOST_PORT}/" 2>&1); then
    if grep -qF "${EXPECTED_BANNER}" <<<"${RESPONSE}"; then
      HTTP_OK=1
      break
    fi
  fi
  sleep 1
done

if [[ "${HTTP_OK}" -ne 1 ]]; then
  echo "FAIL: front-door did not return the expected banner '${EXPECTED_BANNER}' within 30s"
  echo "    last response: ${RESPONSE}"
  echo "----- service output -----"
  cat "${OUT_FILE}"
  echo "--------------------------"
  exit 1
fi
echo "    OK: front-door returned the backing service's banner"

echo "==> Asserting the running metadata sidecar matches the engine's architecture"
SIDECAR_RUNNING=$(docker ps --filter "name=cdkd-local-svc-" --format '{{.Names}} {{.Image}}' | awk '$1 ~ /-metadata$/ {print $2}')
if [[ "${SIDECAR_RUNNING}" != "${SIDECAR_IMAGE}" ]]; then
  echo "FAIL: expected one metadata sidecar running ${SIDECAR_IMAGE}, found: ${SIDECAR_RUNNING:-<none>}"
  exit 1
fi
echo "    OK: sidecar runs ${SIDECAR_RUNNING}"

echo "==> Sending SIGTERM to cdkd (${CDKD_PID})"
kill -TERM "${CDKD_PID}"

echo "==> Waiting for cdkd to exit (up to 60s)"
EXITED=0
for _ in $(seq 1 60); do
  if ! kill -0 "${CDKD_PID}" 2>/dev/null; then
    EXITED=1
    break
  fi
  sleep 1
done
if [[ "${EXITED}" -ne 1 ]]; then
  echo "FAIL: cdkd did not exit within 60s after SIGTERM"
  echo "----- service output -----"
  cat "${OUT_FILE}"
  echo "--------------------------"
  kill -KILL "${CDKD_PID}" 2>/dev/null || true
  exit 1
fi
wait "${CDKD_PID}" 2>/dev/null || true
CDKD_PID=""

echo "==> Asserting clean teardown — no leftover containers"
LEFTOVER_CONTAINERS=$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${LEFTOVER_CONTAINERS}" -ne 0 ]]; then
  echo "FAIL: ${LEFTOVER_CONTAINERS} containers still present after SIGTERM"
  docker ps -a --filter "name=cdkd-local-" --format 'table {{.ID}}\t{{.Names}}\t{{.Status}}'
  exit 1
fi

echo "==> Asserting clean teardown — no leftover networks"
LEFTOVER_NETS=$(docker network ls --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${LEFTOVER_NETS}" -ne 0 ]]; then
  echo "FAIL: ${LEFTOVER_NETS} docker networks still present after SIGTERM"
  docker network ls --filter "name=cdkd-local-"
  exit 1
fi

echo ""
echo "==> local-start-alb test passed (front-door routed inbound request to backing service; clean teardown on SIGTERM)"
