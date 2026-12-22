#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
LAMBDA_IMAGE="public.ecr.aws/lambda/provided:al2023"
GO_IMAGE="golang:1.21-alpine"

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

echo "==> Pulling Go toolchain image for compilation (~360MB, one-time)"
docker pull "${GO_IMAGE}"

echo "==> Pulling ${LAMBDA_IMAGE} (~50MB, one-time)"
docker pull "${LAMBDA_IMAGE}"

echo "==> Cross-compiling bootstrap binary (linux/amd64) via Docker Go toolchain"
rm -rf lambda/build
mkdir -p lambda/build
docker run --rm \
  -v "$(pwd)/lambda:/work" \
  -w /work \
  -e GOOS=linux \
  -e GOARCH=amd64 \
  -e CGO_ENABLED=0 \
  "${GO_IMAGE}" \
  sh -c "go mod tidy && go build -trimpath -ldflags='-s -w' -o build/bootstrap main.go"
test -f lambda/build/bootstrap || {
  echo "FAIL: go build did not produce lambda/build/bootstrap"
  exit 1
}
test -x lambda/build/bootstrap || {
  echo "FAIL: lambda/build/bootstrap is not executable"
  exit 1
}

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

echo "==> [1/4] Invoking BootstrapHandler with default empty event"
RESULT_1=$(capture ${CDKD} local invoke CdkdLocalInvokeProvidedFixture/BootstrapHandler --no-pull)
echo "    response: ${RESULT_1}"
echo "${RESULT_1}" | grep -Eq '"Greeting": *"hello"|"greeting": *"hello"' || {
  echo "FAIL: expected greeting=hello in response, got: ${RESULT_1}"
  exit 1
}

echo "==> [2/4] Invoking BootstrapHandler with --event payload"
EVENT_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}"' EXIT
echo '{"key":"value","n":42}' > "${EVENT_FILE}"
RESULT_2=$(capture ${CDKD} local invoke CdkdLocalInvokeProvidedFixture/BootstrapHandler --event "${EVENT_FILE}" --no-pull)
echo "    response: ${RESULT_2}"
echo "${RESULT_2}" | grep -Eq '"key": *"value"' || {
  echo "FAIL: expected echoed key=value, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/4] Invoking ProvidedAl2023InlineHandler — expecting inline Code.ZipFile rejection"
RESULT_3=""
if RESULT_3=$(${CDKD} local invoke CdkdLocalInvokeProvidedFixture/ProvidedAl2023InlineHandler --no-pull 2>&1); then
  echo "FAIL: expected non-zero exit on inline provided.al2023, got success: ${RESULT_3}"
  exit 1
fi
grep -q "Inline 'Code.ZipFile' is not supported" <<<"${RESULT_3}" || {
  echo "FAIL: expected 'Inline Code.ZipFile is not supported' message, got:"
  echo "${RESULT_3}"
  exit 1
}
grep -q "Code.fromAsset" <<<"${RESULT_3}" || {
  echo "FAIL: expected 'Code.fromAsset' routing in message, got:"
  echo "${RESULT_3}"
  exit 1
}
echo "    rejection ✓"

echo "==> [4/4] Invoking Go1xHandler — expecting go1.x deprecation message"
RESULT_4=""
if RESULT_4=$(${CDKD} local invoke CdkdLocalInvokeProvidedFixture/Go1xHandler --no-pull 2>&1); then
  echo "FAIL: expected non-zero exit on go1.x, got success: ${RESULT_4}"
  exit 1
fi
grep -q "go1.x" <<<"${RESULT_4}" || {
  echo "FAIL: expected message naming go1.x, got:"
  echo "${RESULT_4}"
  exit 1
}
grep -q "PROVIDED_AL2023" <<<"${RESULT_4}" || {
  echo "FAIL: expected migration pointer to PROVIDED_AL2023, got:"
  echo "${RESULT_4}"
  exit 1
}
echo "    deprecation ✓"

echo ""
echo "==> All 4 local-invoke provided.* + go1.x tests passed"
