#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
LAMBDA_IMAGE="public.ecr.aws/lambda/dotnet:8"
SDK_IMAGE="mcr.microsoft.com/dotnet/sdk:8.0"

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
echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling .NET SDK image for compilation (~1.2GB, one-time)"
docker pull "${SDK_IMAGE}"

echo "==> Pulling ${LAMBDA_IMAGE} (~600MB, one-time)"
docker pull "${LAMBDA_IMAGE}"

echo "==> Building Lambda assembly via dotnet publish (inside Docker)"
rm -rf lambda/publish lambda/bin lambda/obj
docker run --rm \
  -v "$(pwd)/lambda:/work" \
  -w /work \
  "${SDK_IMAGE}" \
  dotnet publish -c Release -o publish --nologo
test -f lambda/publish/Function.dll || {
  echo "FAIL: dotnet publish did not produce Function.dll"
  exit 1
}

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

echo "==> [1/3] Invoking EchoHandler with default empty event"
RESULT_1=$(capture ${CDKD} local invoke CdkdLocalInvokeDotnetFixture/EchoHandler --no-pull)
echo "    response: ${RESULT_1}"
echo "${RESULT_1}" | grep -Eq '"greeting": *"hello"' || {
  echo "FAIL: expected greeting=hello in response, got: ${RESULT_1}"
  exit 1
}

echo "==> [2/3] Invoking EchoHandler with --event payload"
EVENT_FILE=$(mktemp)
trap 'rm -f "${EVENT_FILE}"' EXIT
echo '{"key":"value","n":42}' > "${EVENT_FILE}"
RESULT_2=$(capture ${CDKD} local invoke CdkdLocalInvokeDotnetFixture/EchoHandler --event "${EVENT_FILE}" --no-pull)
echo "    response: ${RESULT_2}"
echo "${RESULT_2}" | grep -Eq '"key": *"value"' || {
  echo "FAIL: expected echoed key=value, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/3] Invoking InlineHandler — expecting Inline Code.ZipFile rejection"
RESULT_3=""
if RESULT_3=$(${CDKD} local invoke CdkdLocalInvokeDotnetFixture/InlineHandler --no-pull 2>&1); then
  echo "FAIL: expected non-zero exit on inline .NET, got success: ${RESULT_3}"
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

echo ""
echo "==> All 3 local-invoke .NET tests passed"
