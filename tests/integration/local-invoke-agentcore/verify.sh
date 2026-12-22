#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
TARGET="CdkLocalInvokeAgentCoreFixture/EchoAgent"
PROTECTED="CdkLocalInvokeAgentCoreFixture/ProtectedAgent"
PROTECTED_CLAIMS="CdkLocalInvokeAgentCoreFixture/ProtectedAgentClaims"
MCP="CdkLocalInvokeAgentCoreFixture/McpAgent"
CODE="CdkLocalInvokeAgentCoreFixture/CodeAgent"
A2A="CdkLocalInvokeAgentCoreFixture/A2aAgent"
AGUI="CdkLocalInvokeAgentCoreFixture/AguiAgent"
BASE_IMAGE="public.ecr.aws/docker/library/node:20-slim"
CODE_BASE_IMAGE="public.ecr.aws/docker/library/python:3.12-slim"

# Under `set -eo pipefail`, `VAR=$(cmd | tail -1)` dies before the assertion; keep in sync with
# CANONICAL_CAPTURE_BLOCK in check-integ-capture-shape.ts.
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

echo "==> Pulling base images (one-time)"
docker pull --platform linux/arm64 "${BASE_IMAGE}" >/dev/null
docker pull --platform linux/arm64 "${CODE_BASE_IMAGE}" >/dev/null

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> [1/20] Invoking EchoAgent with default empty event"
RESULT_1=$(capture ${CDKD} local invoke-agentcore "${TARGET}")
echo "    response: ${RESULT_1}"
grep -q '"greeting":"hello-from-agent"' <<<"${RESULT_1}" || {
  echo "FAIL: expected greeting=hello-from-agent in response, got: ${RESULT_1}"
  exit 1
}
echo "${RESULT_1}" | grep -Eq '"sessionId":"[0-9a-fA-F-]{8,}' || {
  echo "FAIL: expected a non-null auto session id in response, got: ${RESULT_1}"
  exit 1
}

echo "==> [2/20] Invoking EchoAgent with --event payload"
EVENT_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}"' EXIT
echo '{"prompt":"hello agent","n":7}' > "${EVENT_FILE}"
RESULT_2=$(capture ${CDKD} local invoke-agentcore "${TARGET}" --event "${EVENT_FILE}")
echo "    response: ${RESULT_2}"
grep -q '"prompt":"hello agent"' <<<"${RESULT_2}" || {
  echo "FAIL: expected echoed prompt in response, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/20] Invoking EchoAgent with --env-vars override"
ENV_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}"' EXIT
echo '{"Parameters":{"GREETING":"overridden"}}' > "${ENV_FILE}"
RESULT_3=$(capture ${CDKD} local invoke-agentcore "${TARGET}" --env-vars "${ENV_FILE}")
echo "    response: ${RESULT_3}"
grep -q '"greeting":"overridden"' <<<"${RESULT_3}" || {
  echo "FAIL: expected greeting=overridden, got: ${RESULT_3}"
  exit 1
}

echo "==> [4/20] Invoking EchoAgent with explicit --session-id"
SESSION="cdkd-integ-session-1234567890abcdef"
RESULT_4=$(capture ${CDKD} local invoke-agentcore "${TARGET}" --session-id "${SESSION}")
echo "    response: ${RESULT_4}"
grep -q "\"sessionId\":\"${SESSION}\"" <<<"${RESULT_4}" || {
  echo "FAIL: expected sessionId=${SESSION} in response, got: ${RESULT_4}"
  exit 1
}

echo "==> [5/20] ProtectedAgent without --bearer-token must be rejected pre-container"
set +e
OUT_5=$(${CDKD} local invoke-agentcore "${PROTECTED}" 2>&1)
RC_5=$?
set -e
echo "    exit=${RC_5}"
[[ ${RC_5} -ne 0 ]] || {
  echo "FAIL: expected a non-zero exit for the protected runtime with no token, got 0. Output: ${OUT_5}"
  exit 1
}
grep -q "requires an inbound JWT" <<<"${OUT_5}" || {
  echo "FAIL: expected an 'requires an inbound JWT' error, got: ${OUT_5}"
  exit 1
}
RUNNING=$(docker ps -a --filter name=cdkd-local-agentcore- -q | wc -l | tr -d ' ')
[[ "${RUNNING}" == "0" ]] || {
  echo "FAIL: a container was created despite the pre-container auth rejection (${RUNNING} found)"
  exit 1
}

echo "==> [6/20] ProtectedAgent with --no-verify-auth proceeds (auth skipped)"
RESULT_6=$(capture ${CDKD} local invoke-agentcore "${PROTECTED}" --no-verify-auth)
echo "    response: ${RESULT_6}"
grep -q '"greeting":"hello-from-agent"' <<<"${RESULT_6}" || {
  echo "FAIL: expected the agent to respond under --no-verify-auth, got: ${RESULT_6}"
  exit 1
}

echo "==> [7/20] ProtectedAgent with --bearer-token forwards the Authorization header"
TOKEN="header.payload.sig"
RESULT_7=$(capture ${CDKD} local invoke-agentcore "${PROTECTED}" --bearer-token "${TOKEN}")
echo "    response: ${RESULT_7}"
grep -q "\"authorization\":\"Bearer ${TOKEN}\"" <<<"${RESULT_7}" || {
  echo "FAIL: expected the bearer token forwarded as Authorization: Bearer ${TOKEN}, got: ${RESULT_7}"
  exit 1
}

echo "==> [8/20] EchoAgent streams a text/event-stream response to stdout"
STREAM_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}"' EXIT
echo '{"stream":true}' > "${STREAM_EVENT}"
RESULT_8=$(${CDKD} local invoke-agentcore "${TARGET}" --event "${STREAM_EVENT}" 2>/dev/null)
echo "    response: ${RESULT_8}"
for tok in hello from sse; do
  grep -q "\"token\":\"${tok}\"" <<<"${RESULT_8}" || {
    echo "FAIL: expected streamed SSE frame token=${tok}, got: ${RESULT_8}"
    exit 1
  }
done
grep -q '\[DONE\]' <<<"${RESULT_8}" || {
  echo "FAIL: expected the streamed [DONE] sentinel, got: ${RESULT_8}"
  exit 1
}

echo "==> [9/20] McpAgent (no --event) runs the handshake + tools/list"
RESULT_9=$(${CDKD} local invoke-agentcore "${MCP}" 2>/dev/null)
echo "    response: ${RESULT_9}"
grep -q '"name": "add_numbers"' <<<"${RESULT_9}" || {
  echo "FAIL: expected tools/list to return the add_numbers tool, got: ${RESULT_9}"
  exit 1
}

echo "==> [10/20] McpAgent with --event runs tools/call"
CALL_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}"' EXIT
echo '{"method":"tools/call","params":{"name":"add_numbers","arguments":{"a":2,"b":3}}}' > "${CALL_EVENT}"
RESULT_10=$(${CDKD} local invoke-agentcore "${MCP}" --event "${CALL_EVENT}" 2>/dev/null)
echo "    response: ${RESULT_10}"
grep -q '"text": "5"' <<<"${RESULT_10}" || {
  echo "FAIL: expected tools/call add_numbers(2,3) to return text \"5\", got: ${RESULT_10}"
  exit 1
}

echo "==> [11/20] CodeAgent (fromCodeAsset) builds from source + responds"
RESULT_11=$(capture ${CDKD} local invoke-agentcore "${CODE}")
echo "    response: ${RESULT_11}"
grep -q '"runtime":"python-code"' <<<"${RESULT_11}" || {
  echo "FAIL: expected the from-source python agent to respond, got: ${RESULT_11}"
  exit 1
}
grep -q '"greeting":"hello-from-code"' <<<"${RESULT_11}" || {
  echo "FAIL: expected greeting=hello-from-code (env injected), got: ${RESULT_11}"
  exit 1
}

echo "==> [12/20] CodeAgent with --event echoes the payload"
CODE_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}"' EXIT
echo '{"prompt":"hello code"}' > "${CODE_EVENT}"
RESULT_12=$(capture ${CDKD} local invoke-agentcore "${CODE}" --event "${CODE_EVENT}")
echo "    response: ${RESULT_12}"
grep -q '"prompt":"hello code"' <<<"${RESULT_12}" || {
  echo "FAIL: expected echoed prompt from the from-source agent, got: ${RESULT_12}"
  exit 1
}

echo "==> [13/20] EchoAgent over the /ws WebSocket (--ws)"
WS_EVENT=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}" "${WS_EVENT}"' EXIT
echo '{"prompt":"hello ws"}' > "${WS_EVENT}"
RESULT_13=$(${CDKD} local invoke-agentcore "${TARGET}" --ws --event "${WS_EVENT}" 2>/dev/null)
echo "    response: ${RESULT_13}"
grep -q '"ws":true' <<<"${RESULT_13}" || {
  echo "FAIL: expected the /ws frame marker \"ws\":true, got: ${RESULT_13}"
  exit 1
}
grep -q '"prompt":"hello ws"' <<<"${RESULT_13}" || {
  echo "FAIL: expected the echoed event over /ws, got: ${RESULT_13}"
  exit 1
}
grep -q '"greeting":"hello-from-agent"' <<<"${RESULT_13}" || {
  echo "FAIL: expected GREETING injected over /ws, got: ${RESULT_13}"
  exit 1
}
grep -q 'ws-frame-2' <<<"${RESULT_13}" || {
  echo "FAIL: expected the second streamed /ws frame, got: ${RESULT_13}"
  exit 1
}

echo "==> [14/20] McpAgent with --ws warns + still runs the MCP path"
set +e
OUT_14=$(${CDKD} local invoke-agentcore "${MCP}" --ws 2>/tmp/cdkd-ws-mcp-stderr; cat /tmp/cdkd-ws-mcp-stderr >&2)
RC_14=$?
ERR_14=$(cat /tmp/cdkd-ws-mcp-stderr)
rm -f /tmp/cdkd-ws-mcp-stderr
set -e
echo "    response: ${OUT_14}"
[[ ${RC_14} -eq 0 ]] || {
  echo "FAIL: expected MCP --ws to still succeed (exit 0), got ${RC_14}. Output: ${OUT_14}"
  exit 1
}
grep -q '"name": "add_numbers"' <<<"${OUT_14}" || {
  echo "FAIL: expected MCP --ws to fall through to tools/list, got: ${OUT_14}"
  exit 1
}
grep -q -- '--ws applies only to the HTTP / AGUI protocols' <<<"${ERR_14}" || {
  echo "FAIL: expected an MCP --ws ignored warning on stderr, got: ${ERR_14}"
  exit 1
}

echo "==> [15/20] ProtectedAgentClaims (allowedScopes + customClaims) invokes successfully"
RESULT_15=$(capture ${CDKD} local invoke-agentcore "${PROTECTED_CLAIMS}" --bearer-token "h.p.s")
echo "    response: ${RESULT_15}"
grep -q '"greeting":"hello-from-agent"' <<<"${RESULT_15}" || {
  echo "FAIL: expected ProtectedAgentClaims to invoke under pass-through, got: ${RESULT_15}"
  exit 1
}
grep -q '"authorization":"Bearer h.p.s"' <<<"${RESULT_15}" || {
  echo "FAIL: expected the bearer token forwarded as Authorization: Bearer h.p.s, got: ${RESULT_15}"
  exit 1
}

echo "==> [16/20] EchoAgent --sigv4 forwards an AWS4-HMAC-SHA256 Authorization header"
RESULT_16=$(AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE \
  AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY \
  AWS_REGION=us-east-1 \
  capture ${CDKD} local invoke-agentcore "${TARGET}" --sigv4)
echo "    response: ${RESULT_16}"
grep -q '"authorization":"AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/' <<<"${RESULT_16}" || {
  echo "FAIL: expected an AWS4-HMAC-SHA256 Authorization header carrying the access key id, got: ${RESULT_16}"
  exit 1
}
grep -q '/us-east-1/bedrock-agentcore/aws4_request' <<<"${RESULT_16}" || {
  echo "FAIL: expected the signed credential scope to include bedrock-agentcore + us-east-1, got: ${RESULT_16}"
  exit 1
}

echo "==> [16/20] --sigv4 + --bearer-token together rejected (mutually exclusive)"
set +e
OUT_16B=$(${CDKD} local invoke-agentcore "${TARGET}" --sigv4 --bearer-token "h.p.s" 2>&1)
RC_16B=$?
set -e
[[ ${RC_16B} -ne 0 ]] || {
  echo "FAIL: expected a non-zero exit for --sigv4 + --bearer-token, got 0. Output: ${OUT_16B}"
  exit 1
}
grep -q 'mutually exclusive' <<<"${OUT_16B}" || {
  echo "FAIL: expected a 'mutually exclusive' error, got: ${OUT_16B}"
  exit 1
}

echo "==> [17/20] EchoAgent --timeout 60000 succeeds (flag is parsed + applied)"
RESULT_17=$(capture ${CDKD} local invoke-agentcore "${TARGET}" --timeout 60000)
echo "    response: ${RESULT_17}"
grep -q '"greeting":"hello-from-agent"' <<<"${RESULT_17}" || {
  echo "FAIL: expected EchoAgent to invoke under --timeout 60000, got: ${RESULT_17}"
  exit 1
}

echo "==> [17/20] --timeout 0 rejected by the parser (positive integer required)"
set +e
OUT_17B=$(${CDKD} local invoke-agentcore "${TARGET}" --timeout 0 2>&1)
RC_17B=$?
set -e
[[ ${RC_17B} -ne 0 ]] || {
  echo "FAIL: expected a non-zero exit for --timeout 0, got 0. Output: ${OUT_17B}"
  exit 1
}
grep -q 'positive integer' <<<"${OUT_17B}" || {
  echo "FAIL: expected a 'positive integer' error message, got: ${OUT_17B}"
  exit 1
}

echo "==> [19/20] A2aAgent (no --event) runs the JSON-RPC agent/getCard request"
RESULT_19=$(${CDKD} local invoke-agentcore "${A2A}" 2>/dev/null)
echo "    response: ${RESULT_19}"
grep -q '"name": "fixture-a2a-agent"' <<<"${RESULT_19}" || {
  echo "FAIL: expected the A2A agent card with name fixture-a2a-agent, got: ${RESULT_19}"
  exit 1
}

echo "==> [19/20] A2aAgent with --event runs tasks/send"
A2A_EVENT=$(mktemp -t cdkd-a2a-event-XXXX.json)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}" "${WS_EVENT}" "${A2A_EVENT}"' EXIT
echo '{"method":"tasks/send","params":{"id":"task-1","message":{"text":"hello a2a"}}}' > "${A2A_EVENT}"
RESULT_19B=$(${CDKD} local invoke-agentcore "${A2A}" --event "${A2A_EVENT}" 2>/dev/null)
echo "    response: ${RESULT_19B}"
grep -q '"id": "task-1"' <<<"${RESULT_19B}" || {
  echo "FAIL: expected tasks/send result echoing id=task-1, got: ${RESULT_19B}"
  exit 1
}
grep -q '"state": "completed"' <<<"${RESULT_19B}" || {
  echo "FAIL: expected tasks/send to report completed state, got: ${RESULT_19B}"
  exit 1
}

echo "==> [20/20] AguiAgent SSE event stream surfaces RUN_STARTED + MESSAGE_CONTENT + RUN_FINISHED"
RESULT_20=$(${CDKD} local invoke-agentcore "${AGUI}" 2>/dev/null)
echo "    response (head): $(echo "${RESULT_20}" | head -c 300)..."
grep -q '"type":"RUN_STARTED"' <<<"${RESULT_20}" || {
  echo "FAIL: expected RUN_STARTED event in AGUI SSE stream, got: ${RESULT_20}"
  exit 1
}
grep -q '"content":"hello-from-agui"' <<<"${RESULT_20}" || {
  echo "FAIL: expected MESSAGE_CONTENT event with hello-from-agui in AGUI SSE stream, got: ${RESULT_20}"
  exit 1
}
grep -q '"type":"RUN_FINISHED"' <<<"${RESULT_20}" || {
  echo "FAIL: expected RUN_FINISHED event in AGUI SSE stream, got: ${RESULT_20}"
  exit 1
}

echo "==> [18/20] EchoAgent --ws with piped stdin stays one-shot (no REPL on non-TTY)"
LOOP_EVENT_FILE=$(mktemp -t cdkd-ws-loop-event-XXXX.json)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}" "${WS_EVENT}" "${LOOP_EVENT_FILE}"' EXIT
echo '{"loop":true}' > "${LOOP_EVENT_FILE}"
# A loop-mode agent never closes /ws, so this one-shot run ends only at --timeout; `|| true` is
# intentional.
RESULT_18=$(printf 'line-A\nline-B\n' | \
  ${CDKD} local invoke-agentcore "${TARGET}" --ws --event "${LOOP_EVENT_FILE}" --timeout 8000 2>/dev/null || true)
echo "    response: ${RESULT_18}"
grep -q '"echoed":{"loop":true}' <<<"${RESULT_18}" || {
  echo "FAIL: expected initial ack of the loop event in the WS response, got: ${RESULT_18}"
  exit 1
}
grep -q 'loop-echo:line-A' <<<"${RESULT_18}" && {
  echo "FAIL: piped (non-TTY) --ws must not send stdin lines as follow-up frames, got: ${RESULT_18}"
  exit 1
}
echo "==> [21/21] EchoAgent --ws --watch reloads on a source edit + reconnects"
AGENT_SRC="agent/server.js"
AGENT_SRC_BAK=$(mktemp -t cdkd-agent-src-XXXX.js)
WATCH_LOG=$(mktemp -t cdkd-watch-log-XXXX.txt)
WATCH_EVENT=$(mktemp -t cdkd-watch-event-XXXX.json)
MARKER="reloaded-$(date +%s)"
cp "${AGENT_SRC}" "${AGENT_SRC_BAK}"
cleanup_watch() {
  [[ -n "${WATCH_PID:-}" ]] && kill "${WATCH_PID}" 2>/dev/null || true
  [[ -n "${WATCH_PID:-}" ]] && wait "${WATCH_PID}" 2>/dev/null || true
  cp "${AGENT_SRC_BAK}" "${AGENT_SRC}" 2>/dev/null || true
  docker ps -a --filter name=cdkd-local-agentcore- -q | xargs -r docker rm -f >/dev/null 2>&1 || true
  rm -f "${AGENT_SRC_BAK}" "${WATCH_LOG}" "${WATCH_EVENT}"
  [[ -n "${SHIM_DIR:-}" ]] && rm -rf "${SHIM_DIR}" || true
}
trap 'cleanup_watch; rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}" "${WS_EVENT}" "${LOOP_EVENT_FILE}" "${A2A_EVENT}"' EXIT
trap '(exit 130); cleanup_watch; rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}" "${WS_EVENT}" "${LOOP_EVENT_FILE}" "${A2A_EVENT}"; exit 130' INT
trap '(exit 143); cleanup_watch; rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STREAM_EVENT}" "${CALL_EVENT}" "${CODE_EVENT}" "${WS_EVENT}" "${LOOP_EVENT_FILE}" "${A2A_EVENT}"; exit 143' TERM

echo '{"loop":true}' > "${WATCH_EVENT}"
${CDKD} local invoke-agentcore "${TARGET}" --ws --watch --event "${WATCH_EVENT}" \
  </dev/null >"${WATCH_LOG}" 2>&1 &
WATCH_PID=$!

for _ in $(seq 1 60); do
  grep -q 'Watching .* for source changes' "${WATCH_LOG}" && break
  sleep 1
done
grep -q 'Watching .* for source changes' "${WATCH_LOG}" || {
  echo "FAIL: --watch never armed the file watcher. Log:"
  cat "${WATCH_LOG}"
  exit 1
}

sed -i.sedbak "s/ws: true,/ws: true, reloaded: '${MARKER}',/" "${AGENT_SRC}"
rm -f "${AGENT_SRC}.sedbak"

for _ in $(seq 1 90); do
  grep -q "${MARKER}" "${WATCH_LOG}" && break
  sleep 1
done

grep -Eq 'verdict=(soft-reload|rebuild)' "${WATCH_LOG}" || {
  echo "FAIL: expected a 'verdict=soft-reload|rebuild' line after the source edit. Log:"
  cat "${WATCH_LOG}"
  exit 1
}
grep -q "${MARKER}" "${WATCH_LOG}" || {
  echo "FAIL: expected the reloaded agent to surface the new marker '${MARKER}'. Log:"
  cat "${WATCH_LOG}"
  exit 1
}

cleanup_watch
WATCH_PID=""

# The shim delays `docker run` 3s so ^C lands inside it; signal only cdkd's node process, so the
# run still completes.
echo "==> [22/22] EchoAgent --ws --watch: ^C during a rebuild's docker run leaves no container"
AGENT_SRC_BAK=$(mktemp -t cdkd-agent-src-XXXX.js)
WATCH_LOG=$(mktemp -t cdkd-watch-log-XXXX.txt)
WATCH_EVENT=$(mktemp -t cdkd-watch-event-XXXX.json)
SHIM_DIR=$(mktemp -d -t cdkd-docker-shim-XXXX)
cp "${AGENT_SRC}" "${AGENT_SRC_BAK}"
echo '{"loop":true}' > "${WATCH_EVENT}"
cat > "${SHIM_DIR}/docker-shim" <<'SHIM'
#!/usr/bin/env bash
d="${CDKD_VERIFY_SHIM_DIR}"
if [[ "${1:-}" == "run" && -f "${d}/armed" ]]; then
  rm -f "${d}/armed"
  touch "${d}/in-run"
  sleep 3
  rc=0
  docker "$@" > "${d}/run-id" || rc=$?
  cat "${d}/run-id"
  echo "${rc}" > "${d}/run-done"
  exit "${rc}"
fi
exec docker "$@"
SHIM
chmod +x "${SHIM_DIR}/docker-shim"

CDK_DOCKER="${SHIM_DIR}/docker-shim" CDKD_VERIFY_SHIM_DIR="${SHIM_DIR}" \
  ${CDKD} local invoke-agentcore "${TARGET}" --ws --watch --event "${WATCH_EVENT}" \
  </dev/null >"${WATCH_LOG}" 2>&1 &
WATCH_PID=$!
for _ in $(seq 1 60); do
  grep -q 'Watching .* for source changes' "${WATCH_LOG}" && break
  sleep 1
done
grep -q 'Watching .* for source changes' "${WATCH_LOG}" || {
  echo "FAIL: --watch never armed the file watcher. Log:"
  cat "${WATCH_LOG}"
  exit 1
}

touch "${SHIM_DIR}/armed"
sed -i.sedbak "s/ws: true,/ws: true, interrupted: 'cdkd-4488',/" "${AGENT_SRC}"
rm -f "${AGENT_SRC}.sedbak"
for _ in $(seq 1 120); do
  [[ -f "${SHIM_DIR}/in-run" ]] && break
  sleep 1
done
[[ -f "${SHIM_DIR}/in-run" ]] || {
  echo "FAIL: the rebuild never reached its docker run. Log:"
  cat "${WATCH_LOG}"
  exit 1
}

kill -INT "${WATCH_PID}"
for _ in $(seq 1 60); do
  kill -0 "${WATCH_PID}" 2>/dev/null || break
  sleep 1
done
kill -0 "${WATCH_PID}" 2>/dev/null && {
  echo "FAIL: cdkd did not exit within 60s of the ^C. Log:"
  cat "${WATCH_LOG}"
  exit 1
}
WATCH_RC=0
wait "${WATCH_PID}" || WATCH_RC=$?
for _ in $(seq 1 30); do
  [[ -f "${SHIM_DIR}/run-done" ]] && break
  sleep 1
done
# Proves the held run started a container; otherwise the empty-listing check below is vacuous.
[[ "$(cat "${SHIM_DIR}/run-done" 2>/dev/null)" == "0" ]] || {
  echo "FAIL: the held docker run did not start a container (run-done: $(cat "${SHIM_DIR}/run-done" 2>/dev/null || echo missing)). Log:"
  cat "${WATCH_LOG}"
  exit 1
}
[[ "${WATCH_RC}" == "130" ]] || {
  echo "FAIL: expected cdkd to exit 130 on ^C, got ${WATCH_RC}. Log:"
  cat "${WATCH_LOG}"
  exit 1
}
RUN_ID=$(cat "${SHIM_DIR}/run-id")
[[ -n "${RUN_ID}" ]] || {
  echo "FAIL: the held docker run printed no container id."
  exit 1
}
LEFT=$(docker ps -a --filter "id=${RUN_ID}" --format '{{.Names}}')
LEFT="${LEFT}$(docker ps -a --filter "name=cdkd-local-agentcore-${WATCH_PID}-" --format '{{.Names}}')"
[[ -z "${LEFT}" ]] || {
  echo "FAIL: ^C during the rebuild's docker run left a container behind: ${LEFT}. Log:"
  cat "${WATCH_LOG}"
  exit 1
}

cleanup_watch
WATCH_PID=""
SHIM_DIR=""

echo ""
echo "==> All 22 local-invoke-agentcore tests passed"
