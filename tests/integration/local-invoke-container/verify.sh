#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
BASE_IMAGE="public.ecr.aws/lambda/nodejs:20"

# Keep byte-identical to CANONICAL_CAPTURE_BLOCK (scripts/check-integ-capture-shape.ts); a bare
# $(... | tail -1) loses errors.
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
invoke_split() {
  local out_file="$1" err_file="$2" rc=0
  shift 2
  "$@" >"${out_file}" 2>"${err_file}" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: command exited ${rc}: $*"
    echo "stdout was:"; cat "${out_file}"
    echo "stderr was:"; cat "${err_file}"
    exit 1
  fi
}
assert_one_json() {
  node -e '
    const text = require("fs").readFileSync(process.argv[1], "utf8").trim();
    const lines = text.split("\n");
    if (lines.length !== 1) { console.error(`stdout has ${lines.length} lines, expected 1`); process.exit(1); }
    JSON.parse(text);
  ' "$1" || {
    echo "FAIL: stdout is not exactly one JSON document (go-to-k/cdkd#2429). stdout was:"
    cat "$1"
    echo "stderr was:"
    cat "$2"
    exit 1
  }
}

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

echo "==> [1/6] Invoking EchoHandler (container) with default empty event"
RESULT_1=$(capture ${CDKD} local invoke CdkdLocalInvokeContainerFixture/EchoHandler --no-pull)
echo "    response: ${RESULT_1}"
grep -q '"greeting":"hello"' <<<"${RESULT_1}" || {
  echo "FAIL: expected greeting=hello in response, got: ${RESULT_1}"
  exit 1
}
grep -q '"fromContainer":true' <<<"${RESULT_1}" || {
  echo "FAIL: expected fromContainer=true in response, got: ${RESULT_1}"
  exit 1
}

echo "==> [1b/6] Invoking EchoHandler (container build) with stdout and stderr split"
STDOUT_1B=$(mktemp)
STDERR_1B=$(mktemp)
trap 'rm -f "${STDOUT_1B}" "${STDERR_1B}"' EXIT
invoke_split "${STDOUT_1B}" "${STDERR_1B}" ${CDKD} local invoke CdkdLocalInvokeContainerFixture/EchoHandler --no-pull
assert_one_json "${STDOUT_1B}" "${STDERR_1B}"
grep -q "Building container image" "${STDERR_1B}" || {
  echo "FAIL: the build did not log 'Building container image' on stderr. stdout / stderr were:"
  cat "${STDOUT_1B}" "${STDERR_1B}"
  exit 1
}

echo "==> [2/6] Invoking EchoHandler with --event payload"
EVENT_FILE=$(mktemp)
trap 'rm -f "${STDOUT_1B}" "${STDERR_1B}" "${EVENT_FILE}"' EXIT
echo '{"key":"value","n":42}' > "${EVENT_FILE}"
RESULT_2=$(capture ${CDKD} local invoke CdkdLocalInvokeContainerFixture/EchoHandler --event "${EVENT_FILE}" --no-pull)
echo "    response: ${RESULT_2}"
grep -q '"key":"value"' <<<"${RESULT_2}" || {
  echo "FAIL: expected echoed key=value, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/6] Invoking EchoHandler with --env-vars override"
ENV_FILE=$(mktemp)
trap 'rm -f "${STDOUT_1B}" "${STDERR_1B}" "${EVENT_FILE}" "${ENV_FILE}"' EXIT
echo '{"Parameters":{"GREETING":"overridden"}}' > "${ENV_FILE}"
RESULT_3=$(capture ${CDKD} local invoke CdkdLocalInvokeContainerFixture/EchoHandler --env-vars "${ENV_FILE}" --no-pull)
echo "    response: ${RESULT_3}"
grep -q '"greeting":"overridden"' <<<"${RESULT_3}" || {
  echo "FAIL: expected greeting=overridden, got: ${RESULT_3}"
  exit 1
}

echo "==> [4/6] Invoking EchoHandler with --no-build (image must already be cached from steps 1-3)"
STDOUT_4=$(mktemp)
STDERR_4=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STDOUT_1B}" "${STDERR_1B}" "${STDOUT_4}" "${STDERR_4}"' EXIT
invoke_split "${STDOUT_4}" "${STDERR_4}" ${CDKD} local invoke CdkdLocalInvokeContainerFixture/EchoHandler --no-pull --no-build
RESULT_4=$(cat "${STDOUT_4}")
echo "    response: ${RESULT_4}"
assert_one_json "${STDOUT_4}" "${STDERR_4}"
grep -q '"greeting":"hello"' <<<"${RESULT_4}" || {
  echo "FAIL: expected greeting=hello (--no-build response), got: ${RESULT_4}"
  cat "${STDERR_4}"
  exit 1
}
grep -q "Skipping docker build" "${STDERR_4}" || {
  echo "FAIL: --no-build did not log 'Skipping docker build' on stderr. stdout / stderr were:"
  cat "${STDOUT_4}" "${STDERR_4}"
  exit 1
}
if grep -q "Building container image" "${STDOUT_4}" "${STDERR_4}"; then
  echo "FAIL: --no-build still logged 'Building container image' (rebuild happened despite --no-build). stdout / stderr were:"
  cat "${STDOUT_4}" "${STDERR_4}"
  exit 1
fi

echo "==> [5/6] --verbose container build masks the sentinel build-arg value"
SENTINEL="FAKE-SENTINEL-NOT-A-SECRET-7f1e"
STDOUT_5=$(mktemp)
STDERR_5=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STDOUT_1B}" "${STDERR_1B}" "${STDOUT_4}" "${STDERR_4}" "${STDOUT_5}" "${STDERR_5}"' EXIT
invoke_split "${STDOUT_5}" "${STDERR_5}" ${CDKD} local invoke CdkdLocalInvokeContainerFixture/EchoHandler --no-pull --verbose
# cdk-local >= 0.154.0 quotes an argv element carrying `*` on this line.
grep -qF -- '--build-arg "CDKD_SENTINEL_ARG=***"' "${STDERR_5}" || {
  echo "FAIL: the --verbose build line with the masked build arg was not logged. stderr was:"
  cat "${STDERR_5}"
  exit 1
}
if grep -qF "${SENTINEL}" "${STDOUT_5}" "${STDERR_5}"; then
  echo "FAIL: the sentinel build-arg value reached the --verbose output (go-to-k/cdkd#4967)"
  grep -nF "${SENTINEL}" "${STDOUT_5}" "${STDERR_5}"
  exit 1
fi

# A fresh XDG_CACHE_HOME forces real RIE extraction; no --no-pull, so cdkd pulls the AWS base
# image.
echo "==> [6/6] Invoking NonAwsBaseHandler (non-AWS base image, RIE mounted by cdkd)"
RIE_CACHE_HOME=$(mktemp -d)
STDOUT_6=$(mktemp)
STDERR_6=$(mktemp)
trap 'rm -f "${EVENT_FILE}" "${ENV_FILE}" "${STDOUT_1B}" "${STDERR_1B}" "${STDOUT_4}" "${STDERR_4}" "${STDOUT_5}" "${STDERR_5}" "${STDOUT_6}" "${STDERR_6}"; rm -rf "${RIE_CACHE_HOME}"' EXIT
invoke_split "${STDOUT_6}" "${STDERR_6}" env XDG_CACHE_HOME="${RIE_CACHE_HOME}" ${CDKD} local invoke CdkdLocalInvokeContainerFixture/NonAwsBaseHandler --event "${EVENT_FILE}"
RESULT_6=$(cat "${STDOUT_6}")
echo "    response: ${RESULT_6}"
assert_one_json "${STDOUT_6}" "${STDERR_6}"
grep -q '"fromNonAwsBase": true' <<<"${RESULT_6}" || {
  echo "FAIL: the non-AWS-base function did not answer (go-to-k/cdkd#6018). stdout / stderr were:"
  cat "${STDOUT_6}" "${STDERR_6}"
  exit 1
}
# Docker drops the image CMD under --entrypoint, so this holds only if cdkd passes the inspected
# Entrypoint + Cmd.
grep -q '"args": \["from-image-cmd"\]' <<<"${RESULT_6}" || {
  echo "FAIL: the image CMD did not reach the function. response: ${RESULT_6}"
  exit 1
}
grep -q '"greeting": "from-non-aws-base"' <<<"${RESULT_6}" || {
  echo "FAIL: expected greeting=from-non-aws-base, got: ${RESULT_6}"
  exit 1
}
grep -q '"key": "value"' <<<"${RESULT_6}" || {
  echo "FAIL: expected the --event payload echoed, got: ${RESULT_6}"
  exit 1
}
[ -x "${RIE_CACHE_HOME}/cdkd/lambda-rie/" ] && ls "${RIE_CACHE_HOME}"/cdkd/lambda-rie/*/aws-lambda-rie >/dev/null || {
  echo "FAIL: the RIE was not extracted into the cache home. stderr was:"
  cat "${STDERR_6}"
  exit 1
}

echo ""
echo "==> All 6 local-invoke container-Lambda tests passed"
