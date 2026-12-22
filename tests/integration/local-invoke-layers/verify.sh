#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
IMAGE="public.ecr.aws/lambda/nodejs:20"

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

echo "==> Pulling ${IMAGE} (one-time, ~600MB)"
docker pull "${IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

echo "==> [1/4] Invoking EchoHandler (default empty event)"
EVENT_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}"' EXIT
echo '{"name":"alice","n":7}' > "${EVENT_FILE}"
RESULT_1=$(capture ${CDKD} local invoke CdkdLocalInvokeLayersFixture/EchoHandler --event "${EVENT_FILE}" --no-pull)
echo "    response: ${RESULT_1}"

grep -q '"counterSource":"counters"' <<<"${RESULT_1}" || {
  echo "FAIL: expected counterSource=counters (counters layer not mounted), got: ${RESULT_1}"
  exit 1
}
grep -q '"counter":"count=7"' <<<"${RESULT_1}" || {
  echo "FAIL: expected counter=count=7, got: ${RESULT_1}"
  exit 1
}
grep -q '"linkOutput":"real-via-link"' <<<"${RESULT_1}" || {
  echo "FAIL: expected linkOutput=real-via-link (relative layer symlink dangling in /opt, issue #3106), got: ${RESULT_1}"
  exit 1
}

grep -q '"greetingSource":"greetings-b"' <<<"${RESULT_1}" || {
  echo "FAIL: expected greetingSource=greetings-b (last-layer-wins), got: ${RESULT_1}"
  exit 1
}
grep -q '"greeting":"from-layer-B:hello-alice"' <<<"${RESULT_1}" || {
  echo "FAIL: expected greeting=from-layer-B:hello-alice, got: ${RESULT_1}"
  exit 1
}

echo "==> [2/4] Invoking with a different event payload"
EVENT2=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${EVENT2}"' EXIT
echo '{"name":"bob","n":42}' > "${EVENT2}"
RESULT_2=$(capture ${CDKD} local invoke CdkdLocalInvokeLayersFixture/EchoHandler --event "${EVENT2}" --no-pull)
echo "    response: ${RESULT_2}"
grep -q '"greeting":"from-layer-B:hello-bob"' <<<"${RESULT_2}" || {
  echo "FAIL: expected greeting=from-layer-B:hello-bob, got: ${RESULT_2}"
  exit 1
}
grep -q '"counter":"count=42"' <<<"${RESULT_2}" || {
  echo "FAIL: expected counter=count=42, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/4] Verifying cdkd logs the layer count"
# Not `capture`: this greps merged stdout+stderr, which `capture` splits. Keep the exit status
# handling so a failed run still reaches the FAIL branch.
LOG_RC=0
LOG_OUTPUT=$(${CDKD} local invoke CdkdLocalInvokeLayersFixture/EchoHandler --event "${EVENT_FILE}" --no-pull 2>&1) || LOG_RC=$?
if [ "${LOG_RC}" -ne 0 ]; then
  echo "[verify] cdkd local invoke exited ${LOG_RC}; its output is echoed by the assertion below" >&2
fi
grep -q 'Mounting 3 Lambda layers at /opt' <<<"${LOG_OUTPUT}" || {
  echo "FAIL: expected 'Mounting 3 Lambda layers' message in cdkd output, got:"
  echo "${LOG_OUTPUT}"
  exit 1
}

echo "==> [4/4] Verifying a partition/region-mismatched layer ARN is refused"
set +e
MISMATCH_OUTPUT=$(${CDKD} local invoke CdkdLocalInvokeLayersFixture/MismatchedArnLayerHandler --event "${EVENT_FILE}" --no-pull 2>&1)
MISMATCH_RC=$?
set -e
if [[ ${MISMATCH_RC} -eq 0 ]]; then
  echo "FAIL: expected a non-zero exit for the mismatched layer ARN, got 0. Output:"
  echo "${MISMATCH_OUTPUT}"
  exit 1
fi
grep -q 'cdkd cannot resolve locally' <<<"${MISMATCH_OUTPUT}" || {
  echo "FAIL: expected the layer-resolution refusal for the mismatched ARN, got:"
  echo "${MISMATCH_OUTPUT}"
  exit 1
}
grep -q 'arn:aws-cn:lambda:us-east-1:111122223333:layer:Mismatched:1' <<<"${MISMATCH_OUTPUT}" || {
  echo "FAIL: expected the refusal to name the offending ARN, got:"
  echo "${MISMATCH_OUTPUT}"
  exit 1
}
# Assert the derivation sentence too: a wholly broken layer parse would also refuse and pass the
# greps above.
grep -qF "The partition 'aws-cn' does not match region 'us-east-1': no partition prefix matches that region, so cdkd resolves it to the commercial partition 'aws'." <<<"${MISMATCH_OUTPUT}" || {
  echo "FAIL: expected the refusal to name the partition/region disagreement, got:"
  echo "${MISMATCH_OUTPUT}"
  exit 1
}
echo "    refused as expected (exit ${MISMATCH_RC})"

echo ""
echo "==> All 4 local-invoke-layers tests passed"
