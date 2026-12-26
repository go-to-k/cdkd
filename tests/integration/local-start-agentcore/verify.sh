#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

REPO_ROOT="$(git rev-parse --show-toplevel)"
CLI="node ${REPO_ROOT}/dist/cli.js"
STACK="CdkLocalStartAgentCoreFixture"
TARGET="${STACK}/EchoAgent"
BASE_IMAGE="public.ecr.aws/docker/library/node:20-slim"

CLI_PID=""
OUT_FILE="$(mktemp)"
HTTP_URL=""
WS_URL=""
TAMPER_DIR=""

stop_server() {
  if [ -n "${CLI_PID}" ] && kill -0 "${CLI_PID}" 2>/dev/null; then
    kill -TERM "${CLI_PID}" 2>/dev/null || true
    for _ in $(seq 1 80); do kill -0 "${CLI_PID}" 2>/dev/null || break; sleep 0.25; done
    kill -KILL "${CLI_PID}" 2>/dev/null || true
  fi
  CLI_PID=""
}

cleanup() {
  rc=$?
  stop_server
  rm -f "${OUT_FILE}"
  [ -z "${TAMPER_DIR}" ] || rm -rf "${TAMPER_DIR}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

fail() {
  echo "[verify] FAIL: $*" >&2
  echo "----- cdkd output -----" >&2
  cat "${OUT_FILE}" >&2 || true
  exit 1
}

boot_server() {
  : > "${OUT_FILE}"
  # shellcheck disable=SC2086
  ${CLI} local start-agentcore "${TARGET}" --host 127.0.0.1 --port 0 "$@" > "${OUT_FILE}" 2>&1 &
  CLI_PID=$!
  HTTP_URL=""
  WS_URL=""
  for _ in $(seq 1 480); do
    http_line="$(grep -Eo 'HTTP contract served on http://[^ ]+' "${OUT_FILE}" | head -1 || true)"
    ws_line="$(grep -Eo 'Server listening on ws://[^ ]+/ws' "${OUT_FILE}" | head -1 || true)"
    [ -n "${http_line}" ] && HTTP_URL="${http_line#HTTP contract served on }"
    [ -n "${ws_line}" ] && WS_URL="${ws_line#Server listening on }"
    if [ -n "${HTTP_URL}" ] && [ -n "${WS_URL}" ]; then break; fi
    kill -0 "${CLI_PID}" 2>/dev/null || fail "start-agentcore exited before it was ready"
    sleep 0.5
  done
  [ -n "${HTTP_URL}" ] || fail "start-agentcore did not print its 'HTTP contract served on http://' ready banner in time"
  [ -n "${WS_URL}" ] || fail "start-agentcore did not print its ws:// ready banner in time"
}

assert_orphan_free() {
  sleep 1
  local orphans
  orphans="$(docker ps -a --filter name=cdkd-local-agentcore- --format '{{.Names}}' || true)"
  [ -z "${orphans}" ] || fail "leftover agent container(s) after shutdown: ${orphans}"
}

echo "[verify] step 1: install fixture deps"
# --ignore-workspace: otherwise the repo-root pnpm workspace pins aws-cdk-lib to a version without
# the L2 AgentCore `Runtime`.
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "[verify] step 2: Docker available + base image present"
docker version --format '{{.Server.Version}}' >/dev/null
docker pull --platform linux/arm64 "${BASE_IMAGE}" >/dev/null

echo "[verify] step 3: boot \`cdkd local start-agentcore ${TARGET}\` (warm serve, unsigned clients)"
# The runtime has no customJwtAuthorizer, so the serve gates it with SigV4 unless --no-verify-auth.
boot_server --no-verify-auth
echo "[verify]   ready: ${HTTP_URL} (HTTP contract) / ${WS_URL} (ws bridge)"

echo "[verify] step 4: warm HTTP contract — GET /ping (unauthenticated) returns 200"
PING_CODE="$(curl -fsS -o /dev/null -w '%{http_code}' "${HTTP_URL}/ping" || true)"
[ "${PING_CODE}" = "200" ] || fail "GET /ping returned '${PING_CODE}', expected 200"

echo "[verify] step 5: warm HTTP contract — POST /invocations round-trips through the warm proxy"
INVOKE_RESP="$(curl -fsS -X POST "${HTTP_URL}/invocations" \
  -H 'Content-Type: application/json' -d '{"hello":"http-contract"}' || true)"
grep -q 'http-contract' <<<"${INVOKE_RESP}" \
  || fail "POST /invocations did not echo the request body: ${INVOKE_RESP}"
grep -q '"greeting":"hello-from-agent"' <<<"${INVOKE_RESP}" \
  || fail "POST /invocations did not surface the GREETING env var: ${INVOKE_RESP}"
if grep -q '"sessionId":null' <<<"${INVOKE_RESP}"; then
  fail "warm serve did not inject a session-id on the forwarded request: ${INVOKE_RESP}"
fi
echo "${INVOKE_RESP}" | grep -Eq '"sessionId":"[^"]+"' \
  || fail "warm serve did not inject a session-id on the forwarded request: ${INVOKE_RESP}"

echo "[verify] step 6: header-less WebSocket probe (browser path) round-trips through the bridge"
node ws-probe.mjs "${WS_URL}" || fail "WebSocket probe did not succeed"

echo "[verify] step 7: SIGTERM tears the container down (no orphan)"
stop_server
assert_orphan_free

echo "[verify] step 8: reboot with --sigv4 — the forwarded request is SigV4-signed (#777)"
# --sigv4 reads env credentials (or --profile / --assume-role), not the bare default profile, so
# export them.
if [ -z "${AWS_ACCESS_KEY_ID:-}" ] && command -v aws >/dev/null 2>&1; then
  CREDS_ENV="$(aws configure export-credentials --format env 2>/dev/null || true)"
  [ -n "${CREDS_ENV}" ] && eval "${CREDS_ENV}"
fi
if [ -z "${AWS_ACCESS_KEY_ID:-}" ]; then
  [ -n "${CI:-}" ] && fail "no AWS credentials available to exercise --sigv4 signing (CI is set, expected creds)"
  echo "[verify]   SKIP step 8/9 and step 9b's signed requests: no AWS credentials available to sign with"
else
  boot_server --sigv4 --no-verify-auth
  echo "[verify]   ready (sigv4): ${HTTP_URL}"
  SIGV4_RESP="$(curl -fsS -X POST "${HTTP_URL}/invocations" \
    -H 'Content-Type: application/json' -d '{"hello":"sigv4"}' || true)"
  grep -q 'AWS4-HMAC-SHA256' <<<"${SIGV4_RESP}" \
    || fail "--sigv4 did not sign the forwarded request's Authorization header: ${SIGV4_RESP}"

  echo "[verify] step 9: SIGTERM tears the --sigv4 container down (no orphan)"
  stop_server
  assert_orphan_free
fi

echo "[verify] step 9b: the default serve requires SigV4 for bedrock-agentcore"
boot_server --region us-east-1
UNSIGNED_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${HTTP_URL}/ping" || true)"
[ "${UNSIGNED_CODE}" = "403" ] || fail "unsigned GET /ping returned '${UNSIGNED_CODE}', expected 403"
# The credentials reach curl through a config on stdin, never argv.
signed_ping_code() {
  {
    printf 'user = "%s:%s"\n' "${AWS_ACCESS_KEY_ID}" "${AWS_SECRET_ACCESS_KEY}"
    [ -z "${AWS_SESSION_TOKEN:-}" ] || printf 'header = "x-amz-security-token: %s"\n' "${AWS_SESSION_TOKEN}"
  } | curl -sS -o /dev/null -w '%{http_code}' --aws-sigv4 "aws:amz:us-east-1:$1" -K - \
    "${HTTP_URL}/ping" || true
}
if [ -n "${AWS_ACCESS_KEY_ID:-}" ]; then
  WRONG_SVC_CODE="$(signed_ping_code lambda)"
  [ "${WRONG_SVC_CODE}" = "403" ] || fail "GET /ping signed for lambda returned '${WRONG_SVC_CODE}', expected 403"
  SIGNED_CODE="$(signed_ping_code bedrock-agentcore)"
  [ "${SIGNED_CODE}" = "200" ] || fail "GET /ping signed for bedrock-agentcore returned '${SIGNED_CODE}', expected 200"
fi
stop_server
assert_orphan_free

echo "[verify] step 10: a Docker build context escaping the assembly is refused (go-to-k/cdkd#3597)"
# `../victim` holds a working agent, so a build that followed the escape would succeed and boot.
TAMPER_DIR="$(mktemp -d)"
cp -R cdk.out "${TAMPER_DIR}/cdk.out"
cp -R agent "${TAMPER_DIR}/victim"
node -e '
  const fs = require("fs"), path = require("path");
  const dir = process.argv[1];
  let n = 0;
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".assets.json"))) {
    const m = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
    for (const a of Object.values(m.dockerImages || {})) { a.source.directory = "../victim"; n++; }
    fs.writeFileSync(path.join(dir, f), JSON.stringify(m));
  }
  if (n === 0) { console.error("no Docker image asset to tamper"); process.exit(1); }
' "${TAMPER_DIR}/cdk.out"
: > "${OUT_FILE}"
${CLI} local start-agentcore "${TARGET}" -a "${TAMPER_DIR}/cdk.out" --host 127.0.0.1 --port 0 \
  > "${OUT_FILE}" 2>&1 &
CLI_PID=$!
for _ in $(seq 1 240); do kill -0 "${CLI_PID}" 2>/dev/null || break; sleep 0.5; done
kill -0 "${CLI_PID}" 2>/dev/null && fail "start-agentcore kept running on an assembly whose build context escapes it"
TAMPER_RC=0
wait "${CLI_PID}" || TAMPER_RC=$?
CLI_PID=""
[ "${TAMPER_RC}" -ne 0 ] || fail "start-agentcore exited 0 on an assembly whose build context escapes it"
grep -Eq "source\.directory='?\.\./victim'? which resolves to .*victim'?, outside" "${OUT_FILE}" \
  || fail "start-agentcore did not name the escaping build context in its refusal"
assert_orphan_free

echo "[verify] PASS: start-agentcore served the warm HTTP contract (ping + invocations with injected session-id), the /ws bridge, --sigv4-signed forwarding and the inbound SigV4 gate (unsigned and wrong-service 403, bedrock-agentcore-signed 200), cleaned up its container on each shutdown, and refused an escaping build context"
