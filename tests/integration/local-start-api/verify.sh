#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
IMAGE="public.ecr.aws/lambda/nodejs:20"
PORT=3737

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${IMAGE} (one-time, ~600MB)"
docker pull "${IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

# 127.0.0.1 because `host.docker.internal` only resolves automatically on Docker Desktop, not on
# Linux CI hosts.
CONTAINER_HOST="127.0.0.1"

LOG_FILE="$(mktemp)"
SERVER_PID=""
WATCH_SRC=""
SHIM_DIR=""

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
  if [[ -n "${WATCH_SRC:-}" ]]; then
    git checkout -- "${WATCH_SRC}" 2>/dev/null || true
  fi
  rm -f "${LOG_FILE}"
  [[ -n "${SHIM_DIR:-}" ]] && rm -rf "${SHIM_DIR}" || true
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

CANONICAL_REGION="$(printf '%s' "${AWS_REGION:-us-east-1}" | tr '[:upper:]' '[:lower:]')"
UPPER_REGION="$(printf '%s' "${CANONICAL_REGION}" | tr '[:lower:]' '[:upper:]')"
if [[ "${UPPER_REGION}" == "${CANONICAL_REGION}" ]]; then
  echo "FAIL: region-case arm is vacuous: '${UPPER_REGION}' has no letters to fold."
  exit 1
fi

echo "==> Starting cdkd local start-api on port ${PORT} (with --watch: watch-source model; AWS_REGION=${UPPER_REGION})"
AWS_REGION="${UPPER_REGION}" AWS_DEFAULT_REGION="${UPPER_REGION}" ${CDKD} local start-api \
  --port "${PORT}" \
  --container-host "${CONTAINER_HOST}" \
  --no-pull \
  --watch \
  >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!

echo "==> Waiting for all servers (3 expected) to come up"
EXPECTED_SERVERS=3
READY=0
for i in $(seq 1 60); do
  # `grep -c` prints "0" and exits non-zero on no match, so `|| echo 0` would yield "0\n0".
  count=$(grep -c "Server listening" "${LOG_FILE}" 2>/dev/null) || count=0
  if [[ "${count}" -ge "${EXPECTED_SERVERS}" ]]; then
    READY=1
    break
  fi
  sleep 0.5
done
if [[ "${READY}" -eq 0 ]]; then
  echo "FAIL: only ${count}/${EXPECTED_SERVERS} servers came up within 30s. Log:"
  cat "${LOG_FILE}"
  exit 1
fi

echo "==> Server log preview:"
head -60 "${LOG_FILE}" | sed 's/^/    /'

# Anchor the port on `http://host:` so a DisplayName containing `:NNN` cannot shadow it.
PORT_HTTP=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(.*HTTP API v2\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
PORT_REST=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(.*REST API v1\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
# The leading `\(` keeps `UrlHandler` from also matching `StreamUrlHandler`; CDK appends an 8-hex
# hash.
PORT_FNURL=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(UrlHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
PORT_FNURL_STREAM=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(StreamUrlHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
PORT_FNURL_STREAM_SCT=$(grep -E 'Server listening on http://[^[:space:]]+\s+\(StreamUrlSetContentTypeHandler[A-F0-9]{8}\s+\(Function URL\)\)' "${LOG_FILE}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
if [[ -z "${PORT_HTTP}" || -z "${PORT_REST}" || -z "${PORT_FNURL}" || -z "${PORT_FNURL_STREAM}" || -z "${PORT_FNURL_STREAM_SCT}" ]]; then
  echo "FAIL: could not extract per-API port mappings. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    HTTP API v2:                  ${PORT_HTTP}"
echo "    REST API v1:                  ${PORT_REST}"
echo "    Function URL:                 ${PORT_FNURL}"
echo "    Function URL (stream):        ${PORT_FNURL_STREAM}"
echo "    Function URL (stream/SCT):    ${PORT_FNURL_STREAM_SCT}"

echo "==> Asserting discovered routes"
EXPECTED_ROUTES=(
  "GET     /items"
  "POST    /items"
  "GET     /items/\\{id\\}"
  "GET     /protected"
  "POST    /sqs"
  "POST    /events"
  "POST    /unknown-subtype"
  "POST    /protected-sqs"
  "ANY     /v1/\\{proxy\\+\\}"
  "GET     /v1/unsupported"
  "GET     /v1/cross-stack-auth"
  "OPTIONS /v1/\\{proxy\\+\\}"
  "ANY     /\\{proxy\\+\\}"
)
for line in "${EXPECTED_ROUTES[@]}"; do
  pattern=$(echo "${line}" | sed -E 's/[[:space:]]+/[[:space:]]+/g')
  if ! grep -E "${pattern}" "${LOG_FILE}" >/dev/null; then
    echo "FAIL: missing route in route table: ${line} (pattern: ${pattern})"
    cat "${LOG_FILE}"
    exit 1
  fi
done

echo "==> Asserting deferred-route table labels"
if ! grep -F "[MOCK CORS preflight]" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: route table did not include [MOCK CORS preflight] label."
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -F "[501 Not Implemented]" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: route table did not include [501 Not Implemented] label."
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -i "HTTP 501 Not Implemented when hit" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: missing startup warn summary for unsupported routes."
  cat "${LOG_FILE}"
  exit 1
fi

curl_assert() {
  local label="$1"
  local url="$2"
  local needle="$3"
  shift 3
  local response=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if response=$(curl -sf "$@" "${url}" 2>&1); then
      if grep -q "${needle}" <<<"${response}"; then
        echo "    [${label}] OK"
        return 0
      fi
    fi
    sleep 1
  done
  echo "FAIL: ${label} did not match ${needle}. Last response: ${response}"
  cat "${LOG_FILE}"
  return 1
}

echo "==> Smoke-testing routes via curl"
curl_assert "GET /items/42" "http://127.0.0.1:${PORT_HTTP}/items/42" '"id":"42"'
curl_assert "POST /items" "http://127.0.0.1:${PORT_HTTP}/items" '"body"' \
  -X POST -H 'Content-Type: application/json' -d '{"x":1}'

echo "==> Asserting the Lambda container's AWS_REGION is canonical (#2103 / #1843)"
curl_assert "container AWS_REGION canonical" "http://127.0.0.1:${PORT_HTTP}/items/region" \
  "\"awsRegion\":\"${CANONICAL_REGION}\""
curl_assert "container AWS_DEFAULT_REGION canonical" "http://127.0.0.1:${PORT_HTTP}/items/region" \
  "\"awsDefaultRegion\":\"${CANONICAL_REGION}\""
REGION_RESPONSE=$(curl -sf "http://127.0.0.1:${PORT_HTTP}/items/region" 2>&1) || REGION_RESPONSE=""
# An empty response would pass the negative grep below without testing anything.
if [[ -z "${REGION_RESPONSE}" ]]; then
  echo "FAIL: GET /items/region returned nothing, so the raw-spelling check cannot run."
  cat "${LOG_FILE}"
  exit 1
fi
if grep -qF "${UPPER_REGION}" <<<"${REGION_RESPONSE}"; then
  echo "FAIL: the container still carries the raw '${UPPER_REGION}' spelling. Response: ${REGION_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [container region env canonical] OK"
curl_assert "ANY /v1/anything (stage variables)" \
  "http://127.0.0.1:${PORT_REST}/v1/anything" '"STAGE":"prod"'
curl_assert "Function URL fallback" "http://127.0.0.1:${PORT_FNURL}/url-only/ping" '"functionUrl":true'

# The image's RIE buffers streamed writes into one response, so assert the protocol shape, never
# inter-chunk timing.
echo "==> Asserting streaming Function URL (#467)"
STREAM_URL="http://127.0.0.1:${PORT_FNURL_STREAM}/anything"
STREAM_RESPONSE=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if STREAM_RESPONSE=$(curl -sf -i --no-buffer "${STREAM_URL}" 2>&1); then
    if grep -q 'hello-0' <<<"${STREAM_RESPONSE}"; then break; fi
  fi
  sleep 1
done
if ! grep -qi '^HTTP/1.1 200' <<<"${STREAM_RESPONSE}"; then
  echo "FAIL: streaming Function URL did not return 200. Response:"
  echo "${STREAM_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -qi '^transfer-encoding: chunked' <<<"${STREAM_RESPONSE}"; then
  echo "FAIL: streaming response missing Transfer-Encoding: chunked. Response:"
  echo "${STREAM_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -qi '^x-stream-test: on' <<<"${STREAM_RESPONSE}"; then
  echo "FAIL: streaming response missing X-Stream-Test header from the prelude. Response:"
  echo "${STREAM_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
for i in 0 1 2 3 4; do
  if ! grep -q "hello-${i}" <<<"${STREAM_RESPONSE}"; then
    echo "FAIL: streaming response missing chunk 'hello-${i}'. Response:"
    echo "${STREAM_RESPONSE}"
    cat "${LOG_FILE}"
    exit 1
  fi
done
if grep -q '"statusCode":200,"headers"' <<<"${STREAM_RESPONSE}"; then
  echo "FAIL: streaming response body leaked the JSON prelude (parser bug). Response:"
  echo "${STREAM_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [streaming Function URL] OK"

echo "==> Asserting streaming Function URL (#664 — setContentType-only handler)"
STREAM_URL_SCT="http://127.0.0.1:${PORT_FNURL_STREAM_SCT}/anything"
STREAM_SCT_RESPONSE=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if STREAM_SCT_RESPONSE=$(curl -sf -i --no-buffer "${STREAM_URL_SCT}" 2>&1); then
    if grep -q '"hello":"world"' <<<"${STREAM_SCT_RESPONSE}"; then break; fi
  fi
  sleep 1
done
if ! grep -qi '^HTTP/1.1 200' <<<"${STREAM_SCT_RESPONSE}"; then
  echo "FAIL: setContentType-only streaming Function URL did not return 200. Response:"
  echo "${STREAM_SCT_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -q '"hello":"world"' <<<"${STREAM_SCT_RESPONSE}"; then
  echo "FAIL: setContentType-only streaming response missing first chunk body. Response:"
  echo "${STREAM_SCT_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -q '"count":2' <<<"${STREAM_SCT_RESPONSE}"; then
  echo "FAIL: setContentType-only streaming response missing second chunk body. Response:"
  echo "${STREAM_SCT_RESPONSE}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [streaming Function URL — setContentType-only (#664)] OK"

echo "==> Asserting CORS preflight (OPTIONS /items)"
PREFLIGHT_HEADERS=$(curl -s -i -o - -X OPTIONS \
  -H 'Origin: https://example.com' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: Content-Type' \
  "http://127.0.0.1:${PORT_HTTP}/items" 2>&1)
if ! grep -qi '^HTTP/1.1 204' <<<"${PREFLIGHT_HEADERS}"; then
  echo "FAIL: CORS preflight did not return 204. Response:"
  echo "${PREFLIGHT_HEADERS}"
  exit 1
fi
if ! grep -qi '^access-control-allow-origin: \*' <<<"${PREFLIGHT_HEADERS}"; then
  echo "FAIL: CORS preflight missing access-control-allow-origin header. Response:"
  echo "${PREFLIGHT_HEADERS}"
  exit 1
fi
if ! grep -qi '^access-control-allow-methods: POST' <<<"${PREFLIGHT_HEADERS}"; then
  echo "FAIL: CORS preflight missing access-control-allow-methods header. Response:"
  echo "${PREFLIGHT_HEADERS}"
  exit 1
fi
if ! grep -qi '^vary: Origin' <<<"${PREFLIGHT_HEADERS}"; then
  echo "FAIL: CORS preflight missing 'Vary: Origin' header. Response:"
  echo "${PREFLIGHT_HEADERS}"
  exit 1
fi
echo "    [CORS preflight] OK"

echo "==> Authorizer pass: GET /protected without token -> 401 (HTTP v2 deny)"
auth_status=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT_HTTP}/protected")
if [[ "${auth_status}" != "401" ]]; then
  echo "FAIL: expected 401 from authorizer deny, got ${auth_status}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [GET /protected (deny)] OK (status=401)"

curl_assert "GET /protected (allow)" \
  "http://127.0.0.1:${PORT_HTTP}/protected" \
  '"protected":true' \
  -H 'Authorization: Bearer let-me-in'

echo "==> Asserting REST v1 MOCK CORS preflight (OPTIONS /v1/anything)"
REST_PREFLIGHT_HEADERS=$(curl -s -i -o - -X OPTIONS \
  -H 'Origin: https://example.com' \
  -H 'Access-Control-Request-Method: GET' \
  "http://127.0.0.1:${PORT_REST}/v1/anything" 2>&1)
if ! grep -qiE '^HTTP/1.1 (200|204)' <<<"${REST_PREFLIGHT_HEADERS}"; then
  echo "FAIL: REST v1 MOCK CORS preflight did not return a 2xx. Response:"
  echo "${REST_PREFLIGHT_HEADERS}"
  exit 1
fi
if ! grep -qi '^access-control-allow-origin: \*' <<<"${REST_PREFLIGHT_HEADERS}"; then
  echo "FAIL: REST v1 MOCK CORS preflight missing access-control-allow-origin header. Response:"
  echo "${REST_PREFLIGHT_HEADERS}"
  exit 1
fi
echo "    [REST v1 MOCK CORS preflight] OK"

echo "==> Asserting GET /v1/unsupported -> 501 Not Implemented"
UNSUPPORTED_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' "http://127.0.0.1:${PORT_REST}/v1/unsupported")
UNSUPPORTED_STATUS=$(echo "${UNSUPPORTED_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
UNSUPPORTED_BODY=$(echo "${UNSUPPORTED_RESPONSE}" | sed '$ d')
if [[ "${UNSUPPORTED_STATUS}" != "501" ]]; then
  echo "FAIL: expected 501 from unsupported route, got ${UNSUPPORTED_STATUS}. Body: ${UNSUPPORTED_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -q '"message":"Not Implemented"' <<<"${UNSUPPORTED_BODY}"; then
  echo "FAIL: expected 501 body to include {\"message\":\"Not Implemented\"}. Body: ${UNSUPPORTED_BODY}"
  exit 1
fi
if ! grep -q '"reason"' <<<"${UNSUPPORTED_BODY}"; then
  echo "FAIL: expected 501 body to include a 'reason' field. Body: ${UNSUPPORTED_BODY}"
  exit 1
fi
echo "    [GET /v1/unsupported (501)] OK"

echo "==> Asserting GET /v1/cross-stack-auth -> 501 Not Implemented (authorizer Arn unresolvable)"
AUTH_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' \
  -H 'Authorization: Bearer any-token' \
  "http://127.0.0.1:${PORT_REST}/v1/cross-stack-auth")
AUTH_STATUS=$(echo "${AUTH_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
AUTH_BODY=$(echo "${AUTH_RESPONSE}" | sed '$ d')
if [[ "${AUTH_STATUS}" != "501" ]]; then
  echo "FAIL: expected 501 from cross-stack authorizer route, got ${AUTH_STATUS}. Body: ${AUTH_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -q '"message":"Not Implemented"' <<<"${AUTH_BODY}"; then
  echo "FAIL: expected 501 body to include {\"message\":\"Not Implemented\"}. Body: ${AUTH_BODY}"
  exit 1
fi
if ! grep -q 'authorizer Lambda Arn unresolvable' <<<"${AUTH_BODY}"; then
  echo "FAIL: expected 501 reason to mention 'authorizer Lambda Arn unresolvable'. Body: ${AUTH_BODY}"
  exit 1
fi
echo "    [GET /v1/cross-stack-auth (501)] OK"

# Nothing is deployed: SDK calls use the developer's AWS creds and are expected to be rejected; an
# AWS rejection (4xx) proves dispatch fired.
echo "==> Asserting service-integration route table labels (#458)"
if ! grep -F "[SQS-SendMessage]" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: route table did not include [SQS-SendMessage] label."
  cat "${LOG_FILE}"
  exit 1
fi
if ! grep -F "[EventBridge-PutEvents]" "${LOG_FILE}" >/dev/null; then
  echo "FAIL: route table did not include [EventBridge-PutEvents] label."
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [route labels] OK"

echo "==> Asserting POST /sqs goes through the dispatcher (not 501)"
SQS_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -d '{"message":"hello"}' \
  "http://127.0.0.1:${PORT_HTTP}/sqs?url=https://sqs.invalid.example/q")
SQS_STATUS=$(echo "${SQS_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
SQS_BODY=$(echo "${SQS_RESPONSE}" | sed '$ d')
if [[ "${SQS_STATUS}" == "501" ]]; then
  echo "FAIL: POST /sqs returned 501 — service-integration dispatch did not fire. Body: ${SQS_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if grep -q '"message":"Not Implemented"' <<<"${SQS_BODY}"; then
  echo "FAIL: POST /sqs body looks like the deferred-501 envelope. Body: ${SQS_BODY}"
  exit 1
fi
echo "    [POST /sqs dispatched] OK (status=${SQS_STATUS})"

echo "==> Asserting POST /events goes through the dispatcher (not 501)"
EVENTS_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -d '{"k":"v"}' \
  "http://127.0.0.1:${PORT_HTTP}/events?type=order.created")
EVENTS_STATUS=$(echo "${EVENTS_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
EVENTS_BODY=$(echo "${EVENTS_RESPONSE}" | sed '$ d')
if [[ "${EVENTS_STATUS}" == "501" ]]; then
  echo "FAIL: POST /events returned 501 — dispatch did not fire. Body: ${EVENTS_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if grep -q '"message":"Not Implemented"' <<<"${EVENTS_BODY}"; then
  echo "FAIL: POST /events body looks like the deferred-501 envelope. Body: ${EVENTS_BODY}"
  exit 1
fi
echo "    [POST /events dispatched] OK (status=${EVENTS_STATUS})"

echo "==> Asserting POST /unknown-subtype -> 501 (classifier rejected typo)"
UNK_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -d '{}' \
  "http://127.0.0.1:${PORT_HTTP}/unknown-subtype")
UNK_STATUS=$(echo "${UNK_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
UNK_BODY=$(echo "${UNK_RESPONSE}" | sed '$ d')
if [[ "${UNK_STATUS}" != "501" ]]; then
  echo "FAIL: POST /unknown-subtype should 501 (unrecognized subtype). Got ${UNK_STATUS}. Body: ${UNK_BODY}"
  exit 1
fi
if ! grep -q 'BogusService-NotASubtype' <<<"${UNK_BODY}"; then
  echo "FAIL: 501 reason should name the offending subtype. Body: ${UNK_BODY}"
  exit 1
fi
echo "    [POST /unknown-subtype (501)] OK"

echo "==> Asserting POST /protected-sqs without token -> 401 (auth pass runs BEFORE SDK)"
PROTECTED_SQS_NOAUTH_STATUS=$(curl -s -o /dev/null -w '%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -d '{"message":"hello"}' \
  "http://127.0.0.1:${PORT_HTTP}/protected-sqs?url=https://sqs.invalid.example/q")
if [[ "${PROTECTED_SQS_NOAUTH_STATUS}" != "401" ]]; then
  echo "FAIL: expected 401 from auth-deny on /protected-sqs, got ${PROTECTED_SQS_NOAUTH_STATUS}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [POST /protected-sqs (deny)] OK (status=401)"

echo "==> Asserting POST /protected-sqs with valid Bearer -> SDK dispatches (NOT 401)"
PROTECTED_SQS_AUTH_RESPONSE=$(curl -s -w '\nHTTP_STATUS=%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer let-me-in' \
  -d '{"message":"hello"}' \
  "http://127.0.0.1:${PORT_HTTP}/protected-sqs?url=https://sqs.invalid.example/q")
PROTECTED_SQS_AUTH_STATUS=$(echo "${PROTECTED_SQS_AUTH_RESPONSE}" | grep -oE 'HTTP_STATUS=[0-9]+' | cut -d= -f2)
PROTECTED_SQS_AUTH_BODY=$(echo "${PROTECTED_SQS_AUTH_RESPONSE}" | sed '$ d')
if [[ "${PROTECTED_SQS_AUTH_STATUS}" == "401" ]]; then
  echo "FAIL: POST /protected-sqs with valid Bearer returned 401 — authorizer rejected valid token. Body: ${PROTECTED_SQS_AUTH_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
if [[ "${PROTECTED_SQS_AUTH_STATUS}" == "501" ]]; then
  echo "FAIL: POST /protected-sqs returned 501 — SDK dispatch did not fire. Body: ${PROTECTED_SQS_AUTH_BODY}"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [POST /protected-sqs (allow + SDK)] OK (status=${PROTECTED_SQS_AUTH_STATUS})"

echo "==> Asserting --watch reloads on a SOURCE edit (watch-source model, slice 14)"
WATCH_SRC="lambda-items/index.js"
printf '\n// watch-source live-test touch %s\n' "$(date +%s)" >> "${WATCH_SRC}"
echo "    edited ${WATCH_SRC}; waiting up to 90s for the source-change reload"
RELOADED=0
for _ in $(seq 1 180); do
  if grep -q "Detected source change; reloading" "${LOG_FILE}" 2>/dev/null; then
    RELOADED=1
    break
  fi
  sleep 0.5
done
git checkout -- "${WATCH_SRC}" 2>/dev/null || true
if [[ "${RELOADED}" -eq 0 ]]; then
  echo "FAIL: --watch did not detect the source edit within 90s (watch-source model broken). Log:"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [--watch source-edit reload] OK (watcher fired on a source-tree change)"

# Only cdkd's node process is signalled, so the held `docker run` completes and the check sees
# what cdkd left behind.
echo "==> Asserting ^C after a --watch reload, during the old pool's in-flight start, leaves no container (#4495)"
kill -TERM "${SERVER_PID}" 2>/dev/null || true
for _ in $(seq 1 120); do
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  sleep 1
done
if kill -0 "${SERVER_PID}" 2>/dev/null; then
  echo "FAIL: the first server did not exit within 120s of SIGTERM."
  exit 1
fi
SERVER_RC=0
wait "${SERVER_PID}" 2>/dev/null || SERVER_RC=$?
if [[ "${SERVER_RC}" -ne 143 ]]; then
  echo "FAIL: start-api exited ${SERVER_RC} on SIGTERM, expected 143 (#6291)."
  exit 1
fi
SERVER_PID=""
docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | xargs -r docker rm -f >/dev/null 2>&1 || true

SHIM_DIR=$(mktemp -d -t cdkd-docker-shim-XXXX)
: > "${LOG_FILE}"
cat > "${SHIM_DIR}/docker-shim" <<'SHIM'
#!/usr/bin/env bash
d="${CDKD_VERIFY_SHIM_DIR}"
if [[ "${1:-}" == "run" && "$*" == *cdkd-local-ItemsHandler* && -f "${d}/armed" ]]; then
  rm -f "${d}/armed"
  touch "${d}/in-run"
  for _ in $(seq 1 240); do [[ -f "${d}/release" ]] && break; sleep 0.5; done
  rc=0
  docker "$@" > "${d}/run-id" 2>"${d}/run-err" || rc=$?
  cat "${d}/run-id"
  echo "${rc}" > "${d}/run-done"
  exit "${rc}"
fi
exec docker "$@"
SHIM
chmod +x "${SHIM_DIR}/docker-shim"

CDK_DOCKER="${SHIM_DIR}/docker-shim" CDKD_VERIFY_SHIM_DIR="${SHIM_DIR}" ${CDKD} local start-api \
  --port "${PORT}" \
  --container-host "${CONTAINER_HOST}" \
  --no-pull \
  --watch \
  </dev/null >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!
READY=0
for _ in $(seq 1 60); do
  count=$(grep -c "Server listening" "${LOG_FILE}" 2>/dev/null) || count=0
  if [[ "${count}" -ge "${EXPECTED_SERVERS}" ]]; then
    READY=1
    break
  fi
  sleep 0.5
done
if [[ "${READY}" -eq 0 ]]; then
  echo "FAIL: the shimmed server did not come up within 30s. Log:"
  cat "${LOG_FILE}"
  exit 1
fi

touch "${SHIM_DIR}/armed"
curl -s -m 60 -o /dev/null "http://127.0.0.1:${PORT_HTTP}/items/42" >/dev/null 2>&1 &
for _ in $(seq 1 60); do
  [[ -f "${SHIM_DIR}/in-run" ]] && break
  sleep 0.5
done
[[ -f "${SHIM_DIR}/in-run" ]] || {
  echo "FAIL: the request never reached its container's docker run. Log:"
  cat "${LOG_FILE}"
  exit 1
}
TABLES_BEFORE=$(grep -c 'HTTP API v2)  (http://' "${LOG_FILE}") || TABLES_BEFORE=0
WATCH_SRC="lambda-items/index.js"
printf '\n// #4495 live-test touch %s\n' "$(date +%s)" >> "${WATCH_SRC}"
SWAPPED=0
for _ in $(seq 1 240); do
  tables=$(grep -c 'HTTP API v2)  (http://' "${LOG_FILE}") || tables=0
  if [[ "${tables}" -gt "${TABLES_BEFORE}" ]]; then
    SWAPPED=1
    break
  fi
  sleep 0.25
done
if [[ "${SWAPPED}" -eq 0 ]]; then
  echo "FAIL: the reload never swapped the pool within 60s. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
[[ ! -f "${SHIM_DIR}/run-done" ]] || {
  echo "FAIL: the held docker run finished before the ^C. Log:"
  cat "${LOG_FILE}"
  exit 1
}

kill -INT "${SERVER_PID}"
# Release only after the ^C, and well inside the pool's 20s start bound.
sleep 1
touch "${SHIM_DIR}/release"
# Restore after the ^C so the restore cannot start a second reload first.
git checkout -- "${WATCH_SRC}" 2>/dev/null || true
for _ in $(seq 1 90); do
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  sleep 1
done
if kill -0 "${SERVER_PID}" 2>/dev/null; then
  echo "FAIL: cdkd did not exit within 90s of the ^C. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
SERVER_RC=0
wait "${SERVER_PID}" || SERVER_RC=$?
SERVER_PID=""
for _ in $(seq 1 30); do
  [[ -f "${SHIM_DIR}/run-done" ]] && break
  sleep 1
done
[[ "$(cat "${SHIM_DIR}/run-done" 2>/dev/null)" == "0" ]] || {
  echo "FAIL: the held docker run did not start a container (rc $(cat "${SHIM_DIR}/run-done" 2>/dev/null || echo missing); stderr: $(cat "${SHIM_DIR}/run-err" 2>/dev/null)). Log:"
  cat "${LOG_FILE}"
  exit 1
}
RUN_ID=$(cat "${SHIM_DIR}/run-id")
LEFT=$(docker ps -a --filter "id=${RUN_ID}" --format ' {{.Names}}')
LEFT="${LEFT}$(docker ps -a --filter "name=cdkd-local-" --format ' {{.Names}} ({{.Status}})')"
[[ -z "${LEFT}" ]] || {
  echo "FAIL: ^C during the old pool's in-flight start left a container behind:${LEFT}. Log:"
  cat "${LOG_FILE}"
  exit 1
}
[[ "${SERVER_RC}" == "130" ]] || {
  echo "FAIL: expected cdkd to exit 130 on ^C, got ${SERVER_RC}. Log:"
  cat "${LOG_FILE}"
  exit 1
}
echo "    [^C after reload, old pool mid-start] OK (container removed, exit 130)"

echo "==> --assume-role naming a role that cannot be assumed fails at boot, rendered (#4857)"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
NOT_ASSUMABLE_ROLE="cdkd-4857-not-assumable"
NOT_ASSUMABLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${NOT_ASSUMABLE_ROLE}"
# Require NoSuchEntity: a missing iam:GetRole grant also fails the probe but says nothing about
# the role.
GET_ROLE_ERR="$(aws iam get-role --role-name "${NOT_ASSUMABLE_ROLE}" 2>&1 >/dev/null || true)"
if ! grep -qF "NoSuchEntity" <<<"${GET_ROLE_ERR}"; then
  echo "FAIL: premise broken - role ${NOT_ASSUMABLE_ROLE} is not known to be absent: ${GET_ROLE_ERR:-it exists}"
  exit 1
fi
: >"${LOG_FILE}"
${CDKD} local start-api \
  --port "${PORT}" \
  --container-host "${CONTAINER_HOST}" \
  --no-pull \
  --assume-role "${NOT_ASSUMABLE_ARN}" \
  </dev/null >"${LOG_FILE}" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 240); do
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  sleep 0.5
done
if kill -0 "${SERVER_PID}" 2>/dev/null; then
  echo "FAIL: start-api with a non-assumable --assume-role is still running after 120s. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
BOOT_RC=0
wait "${SERVER_PID}" || BOOT_RC=$?
SERVER_PID=""
[[ "${BOOT_RC}" -ne 0 ]] || {
  echo "FAIL: start-api with a non-assumable --assume-role exited 0. Log:"
  cat "${LOG_FILE}"
  exit 1
}
for needle in "--assume-role: STS AssumeRole(${NOT_ASSUMABLE_ARN}) failed: AccessDenied: " \
  "Caused by: STS AssumeRole failed"; do
  grep -qF -- "${needle}" "${LOG_FILE}" || {
    echo "FAIL: the boot refusal did not carry '${needle}'. Log:"
    cat "${LOG_FILE}"
    exit 1
  }
done
DIAGNOSIS_COUNT=$(grep -cF "is not authorized to perform" "${LOG_FILE}" || true)
[[ "${DIAGNOSIS_COUNT}" -eq 1 ]] || {
  echo "FAIL: AWS's diagnosis printed ${DIAGNOSIS_COUNT} times, expected exactly once. Log:"
  cat "${LOG_FILE}"
  exit 1
}
if grep -qF "message withheld" "${LOG_FILE}"; then
  echo "FAIL: a modeled AccessDenied was withheld - it is the diagnosis and must print. Log:"
  cat "${LOG_FILE}"
  exit 1
fi
echo "    [--assume-role not assumable] OK (rendered once with its operation, operation-only Caused by)"

echo ""
echo "==> All local-start-api smoke tests passed"
