#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
IMAGE="public.ecr.aws/lambda/nodejs:20"
PORT=3761

LOG_FILE="$(mktemp)"
SERVER_PID=""

cleanup() {
  if [[ -n "${SERVER_PID:-}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
    for i in $(seq 1 120); do
      kill -0 "${SERVER_PID}" 2>/dev/null || break
      sleep 1
    done
    kill -0 "${SERVER_PID}" 2>/dev/null && kill -KILL "${SERVER_PID}" 2>/dev/null || true
  fi
  ORPHANS=$(docker ps --filter "name=cdkd-local-" --format "{{.ID}}" 2>/dev/null || true)
  if [[ -n "${ORPHANS}" ]]; then
    echo "${ORPHANS}" | xargs docker rm -f >/dev/null 2>&1 || true
  fi
  rm -f "${LOG_FILE}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# `capture` keeps stderr and lets the assertion run on failure; this block must match
# CANONICAL_CAPTURE_BLOCK in scripts/check-integ-capture-shape.ts.
capture() {
  local out err rc=0
  err="$(mktemp)"
  out="$("$@" 2>"${err}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] command exited ${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\n' "${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "${err}" >&2
    rm -f "${err}"
    return 0
  fi
  rm -f "${err}"
  printf '%s\n' "${out}" | tail -1
}

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${IMAGE}"
docker pull "${IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

assert_marker() { # usage: assert_marker <step> <target> <expected marker>
  local result
  echo "==> [$1] Invoking $2"
  result=$(capture ${CDKD} local invoke "$2" --no-pull)
  echo "    response: ${result}"
  grep -qF "\"marker\":\"$3\"" <<<"${result}" || {
    echo "FAIL: $2 did not resolve to the '$3' stack (response: ${result})"
    exit 1
  }
}

assert_marker 1/8 CdkdLocalInvokeStage/Inner/Api/Handler api
assert_marker 2/8 CdkdLocalInvokeStage/Inner/ApiV2/Handler api-v2
assert_marker 3/8 CdkdLocalInvokeStageTop/Handler top

echo "==> [4/8] start-api CdkdLocalInvokeStage/Inner/Api/Handler (no --stack)"
${CDKD} local start-api CdkdLocalInvokeStage/Inner/Api/Handler \
  --port "${PORT}" --container-host 127.0.0.1 --no-pull >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!
READY=0
for i in $(seq 1 60); do
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  if grep -q "Server listening" "${LOG_FILE}" 2>/dev/null; then
    READY=1
    break
  fi
  sleep 0.5
done
if [[ "${READY}" -eq 0 ]]; then
  echo "FAIL: start-api did not come up for the Stage target. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
URL_PORT=$(grep -E 'Server listening on http://[^[:space:]]+' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
[[ -n "${URL_PORT}" ]] || {
  echo "FAIL: could not read the server port from the log"
  cat "${LOG_FILE}"
  exit 1
}
# Retried: the first request can land while the container is still cold-booting.
BODY=""
for i in $(seq 1 10); do
  BODY=$(curl -sf --max-time 60 "http://127.0.0.1:${URL_PORT}/") || BODY=""
  grep -qF '"marker":"api"' <<<"${BODY}" && break
  sleep 1
done
echo "    response: ${BODY}"
grep -qF '"marker":"api"' <<<"${BODY}" || {
  echo "FAIL: start-api did not serve the Api stack's handler (response: ${BODY}). Log:"
  cat "${LOG_FILE}"
  exit 1
}
# Count after the request, once every server has bound.
SERVERS=$(grep -c "Server listening" "${LOG_FILE}") || SERVERS=0
if [[ "${SERVERS}" -ne 1 ]]; then
  echo "FAIL: expected exactly one server (the Api stack's Function URL), got ${SERVERS}. Log:"
  cat "${LOG_FILE}"
  exit 1
fi

kill -TERM "${SERVER_PID}" 2>/dev/null || true
for i in $(seq 1 120); do
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  sleep 1
done
kill -0 "${SERVER_PID}" 2>/dev/null && kill -KILL "${SERVER_PID}" 2>/dev/null || true
# Clear SERVER_PID only once the server is gone, so the EXIT trap still owns a survivor.
for i in $(seq 1 10); do
  kill -0 "${SERVER_PID}" 2>/dev/null || { SERVER_PID=""; break; }
  sleep 1
done

SHARED=CdkdLocalInvokeStageShared
names_both() { # usage: names_both <file>
  grep -qF "${SHARED} (CdkdLocalInvokeStageBeta/Api)" "$1" \
    && grep -qF "${SHARED} (CdkdLocalInvokeStageProd/Api)" "$1"
}

echo "==> [5/8] local invoke ${SHARED}/Handler is refused as ambiguous"
RC=0
${CDKD} local invoke "${SHARED}/Handler" --no-pull >"${LOG_FILE}" 2>&1 || RC=$?
if [[ "${RC}" -eq 0 ]] || ! grep -qF "matched 2 stacks:" "${LOG_FILE}" \
  || ! names_both "${LOG_FILE}"; then
  echo "FAIL: ${SHARED}/Handler was not refused as ambiguous (rc=${RC}). Log:"
  cat "${LOG_FILE}"
  exit 1
fi

assert_marker 6/8 CdkdLocalInvokeStageProd/Api/Handler prod

echo "==> [7/8] start-api --stack ${SHARED} is refused"
${CDKD} local start-api --stack "${SHARED}" \
  --port "${PORT}" --container-host 127.0.0.1 --no-pull >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!
for i in $(seq 1 120); do
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  grep -q "Server listening" "${LOG_FILE}" 2>/dev/null && break
  sleep 0.5
done
if grep -q "Server listening" "${LOG_FILE}" 2>/dev/null \
  || ! grep -qF "share the physical stack name ${SHARED}" "${LOG_FILE}" \
  || ! names_both "${LOG_FILE}"; then
  echo "FAIL: start-api --stack ${SHARED} was not refused for its shared stack name. Log:"
  cat "${LOG_FILE}"
  exit 1
fi

if [[ -n "${SERVER_PID:-}" ]]; then
  kill -TERM "${SERVER_PID}" 2>/dev/null || true
  for i in $(seq 1 120); do
    kill -0 "${SERVER_PID}" 2>/dev/null || break
    sleep 1
  done
  kill -0 "${SERVER_PID}" 2>/dev/null && kill -KILL "${SERVER_PID}" 2>/dev/null || true
  for i in $(seq 1 10); do
    kill -0 "${SERVER_PID}" 2>/dev/null || { SERVER_PID=""; break; }
    sleep 1
  done
fi

echo "==> [8/8] start-api --stack 'CdkdLocalInvokeStageSvc*' serves each stack's own API"
${CDKD} local start-api --stack 'CdkdLocalInvokeStageSvc*' \
  --port "${PORT}" --container-host 127.0.0.1 --no-pull >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!
READY=0
for i in $(seq 1 120); do
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  if [[ "$(grep -c "Server listening" "${LOG_FILE}" 2>/dev/null || true)" -ge 4 ]]; then
    READY=1
    break
  fi
  sleep 0.5
done
if [[ "${READY}" -eq 0 ]]; then
  echo "FAIL: start-api did not bring up the four servers of the two Svc stacks. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
# `|| true`: no match must reach the FAIL below, not exit silently under `set -e`.
API_PORTS=$(grep -F '(HTTP API v2))' "${LOG_FILE}" | grep -E 'Server listening on http://' \
  | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' || true)
if [[ "$(printf '%s\n' "${API_PORTS}" | grep -c '[0-9]')" -ne 2 ]]; then
  echo "FAIL: expected two HTTP API servers, got: ${API_PORTS}. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
SEEN=""
for P in ${API_PORTS}; do
  # svc-a must go first on both ports, to prove a verdict cached by one API is not reused by the
  # other.
  MARKER=""
  BODY=""
  for TOKEN in svc-a svc-b; do
    BODY=""
    for i in $(seq 1 10); do
      CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 \
        -H "Authorization: Bearer ${TOKEN}" "http://127.0.0.1:${P}/" || true)
      [[ "${CODE}" == 200 || "${CODE}" == 401 || "${CODE}" == 403 ]] && break
      sleep 1
    done
    [[ "${CODE}" == 200 ]] || continue
    BODY=$(curl -sf --max-time 60 -H "Authorization: Bearer ${TOKEN}" "http://127.0.0.1:${P}/" || true)
    echo "    port ${P} (token ${TOKEN}): ${BODY}"
    grep -qF "\"marker\":\"${TOKEN}\"" <<<"${BODY}" || {
      echo "FAIL: the HTTP API on port ${P} let token ${TOKEN} through but answered ${BODY} --"
      echo "  another stack's cached authorizer verdict was reused. Log:"
      cat "${LOG_FILE}"
      exit 1
    }
    MARKER="${TOKEN}"
    break
  done
  if [[ -z "${MARKER}" ]]; then
    echo "FAIL: the HTTP API on port ${P} allowed neither Svc token (last status ${CODE}). Log:"
    cat "${LOG_FILE}"
    exit 1
  fi
  grep -qF "\"stageVar\":\"${MARKER}\"" <<<"${BODY}" || {
    echo "FAIL: the ${MARKER} API on port ${P} was served another stack's Stage (response: ${BODY})"
    exit 1
  }
  OTHER=svc-a
  [[ "${MARKER}" == svc-a ]] && OTHER=svc-b
  CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 \
    -H "Authorization: Bearer ${OTHER}" "http://127.0.0.1:${P}/" || true)
  if [[ "${CODE}" != 401 && "${CODE}" != 403 ]]; then
    echo "FAIL: the ${MARKER} API on port ${P} answered token ${OTHER} with ${CODE}, not 401/403 --"
    echo "  another stack's cached authorizer verdict was reused. Log:"
    cat "${LOG_FILE}"
    exit 1
  fi
  # `-f` and the status line matter: a failed request has no headers and would read as the other
  # origin being refused.
  OWN_HDRS=$(curl -sf -o /dev/null -D - --max-time 60 -H "Origin: https://${MARKER}.example" \
    -H "Authorization: Bearer ${MARKER}" "http://127.0.0.1:${P}/" || true)
  OTHER_HDRS=$(curl -sf -o /dev/null -D - --max-time 60 -H "Origin: https://${OTHER}.example" \
    -H "Authorization: Bearer ${MARKER}" "http://127.0.0.1:${P}/" || true)
  if ! grep -qE '^HTTP/[0-9.]+ 200' <<<"${OWN_HDRS}" \
    || ! grep -qE '^HTTP/[0-9.]+ 200' <<<"${OTHER_HDRS}" \
    || ! grep -qiF "access-control-allow-origin: https://${MARKER}.example" <<<"${OWN_HDRS}" \
    || grep -qiF "access-control-allow-origin: https://${OTHER}.example" <<<"${OTHER_HDRS}"; then
    echo "FAIL: the ${MARKER} API on port ${P} was not served its own stack's CORS."
    echo "  own-origin headers: ${OWN_HDRS}"
    echo "  other-origin headers: ${OTHER_HDRS}"
    exit 1
  fi
  SEEN="${SEEN} ${MARKER}"
done
if [[ "$(echo "${SEEN}" | tr ' ' '\n' | sort | tr -d '\n')" != "svc-asvc-b" ]]; then
  echo "FAIL: the two HTTP APIs answered from${SEEN}, not one from each Svc stack. Log:"
  cat "${LOG_FILE}"
  exit 1
fi

echo ""
echo "==> All 8 local-invoke-stage tests passed"
