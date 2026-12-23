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

STACK="CdkdInplaceAttrPropagationExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
BASE="/${STACK}/base"
DERIVED="/${STACK}/derived"
BYNAME="/${STACK}/derived-by-name"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

param() {
  aws ssm get-parameter --name "$1" --region "${REGION}" --query 'Parameter.Value' --output text 2>/dev/null
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${BASE}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${DERIVED}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${BYNAME}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy Base=world"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

D1="$(param "${DERIVED}")"
if [ "${D1}" != "hello-world" ]; then
  echo "FAIL: expected Derived=hello-world after Phase 1, got '${D1}'" >&2; exit 1
fi
echo "    Derived = ${D1}"
N1="$(param "${BYNAME}")"
if [ "${N1}" != "world" ]; then
  echo "FAIL: expected DerivedByName=world after Phase 1, got '${N1}'" >&2; exit 1
fi

echo "==> Phase 2: re-deploy Base=world2 (Derived must propagate to hello-world2)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

B2="$(param "${BASE}")"
D2="$(param "${DERIVED}")"
if [ "${B2}" != "world2" ]; then
  echo "FAIL: expected Base=world2 after Phase 2, got '${B2}'" >&2; exit 1
fi
if [ "${D2}" != "hello-world2" ]; then
  echo "FAIL: expected Derived=hello-world2 after Phase 2, got '${D2}' (in-place upstream change not propagated)" >&2
  exit 1
fi
N2="$(param "${BYNAME}")"
if [ "${N2}" != "world2" ]; then
  echo "FAIL: expected DerivedByName=world2 after Phase 2, got '${N2}' (go-to-k/cdkd#8950)" >&2
  exit 1
fi
echo "    Base = ${B2}, Derived = ${D2}, DerivedByName = ${N2} (propagation confirmed)"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "${BASE} still exists after destroy" aws ssm get-parameter --name "${BASE}" --region "${REGION}"
assert_gone "${BYNAME} still exists after destroy" aws ssm get-parameter --name "${BYNAME}" --region "${REGION}"
assert_gone "${DERIVED} still exists after destroy" aws ssm get-parameter --name "${DERIVED}" --region "${REGION}"
echo "    all parameters deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — in-place upstream-attribute propagation, all 3 phases passed"
