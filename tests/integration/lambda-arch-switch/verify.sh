#!/usr/bin/env bash

set -euo pipefail

gone_probe() { # usage: gone_probe aws <service> <read-verb> [args...]
  [ "${1:-}" = "aws" ] || { echo "FAIL: gone_probe: probe must start with aws (got: ${1:-<empty>})" >&2; exit 1; }
  local out
  if out="$("$@" 2>&1)"; then
    return 1
  fi
  if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    echo "FAIL: gone-probe undetermined ($*): ${out}" >&2
    exit 1
  fi
  return 0
}
assert_gone() { # usage: assert_gone "<leak description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  if ! gone_probe "$@"; then
    echo "FAIL: ${desc}" >&2
    exit 1
  fi
}

cd "$(dirname "$0")"

STACK="CdkdLambdaArchSwitchExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Remove state/lock objects only after a successful state destroy, or live resources are
  # stranded.
  local destroy_rc=1
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  for lg in $(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}" \
      --region "${REGION}" --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

fn_name() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c 'import json,sys; s=json.load(sys.stdin); print(s["outputs"]["FnName"])'
}

fn_arch() {
  aws lambda get-function-configuration --function-name "$1" --region "${REGION}" \
    --query 'Architectures[0]' --output text
}

invoke_arch() {
  local out
  out="$(mktemp)"
  if ! aws lambda invoke --function-name "$1" --region "${REGION}" "${out}" >/dev/null; then
    rm -f "${out}"
    return 1
  fi
  tr -d '"' < "${out}"
  rm -f "${out}"
}

echo "==> Phase 1: deploy x86_64 function"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FN="$(fn_name)"
echo "    function: ${FN}"

ARCH_P1="$(fn_arch "${FN}")"
RUNTIME_ARCH_P1="$(invoke_arch "${FN}")"
echo "    AWS architecture (Phase 1): config=${ARCH_P1} runtime=${RUNTIME_ARCH_P1}"
if [ "${ARCH_P1}" != "x86_64" ] || [ "${RUNTIME_ARCH_P1}" != "x64" ]; then
  echo "FAIL: expected x86_64/x64 after Phase 1, got config='${ARCH_P1}' runtime='${RUNTIME_ARCH_P1}'" >&2
  exit 1
fi

echo "==> Phase 2: re-deploy as arm64 (Architectures via UpdateFunctionCode, code unchanged)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

ARCH_P2="$(fn_arch "${FN}")"
RUNTIME_ARCH_P2="$(invoke_arch "${FN}")"
echo "    AWS architecture (Phase 2): config=${ARCH_P2} runtime=${RUNTIME_ARCH_P2}"
if [ "${ARCH_P2}" != "arm64" ] || [ "${RUNTIME_ARCH_P2}" != "arm64" ]; then
  echo "FAIL: expected arm64/arm64 after Phase 2 (architecture switch silently dropped?), got config='${ARCH_P2}' runtime='${RUNTIME_ARCH_P2}'" >&2
  exit 1
fi
echo "    architecture switched (reached AWS config AND runtime, not just cdkd state)"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "function ${FN} still exists after destroy" aws lambda get-function-configuration --function-name "${FN}" --region "${REGION}"
echo "    function deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — Lambda architecture switch (x86_64 -> arm64) reaches AWS, all 3 phases passed"
