#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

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

STACK="CdkdCrNoEchoAnswer"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
CDKD_TEST_NOECHO_VALUE="answer-$(od -An -N9 -tx1 /dev/urandom | tr -d ' \n')"
export CDKD_TEST_NOECHO_VALUE
ENCODED="$(printf '%s' "${CDKD_TEST_NOECHO_VALUE}" | base64)"

# Lambda creates `/aws/lambda/<function>` on first invoke and no stack resource owns it.
. ../cr-log-groups.sh
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install

# Before the trap: a cleanup must not destroy a stack another run left.
assert_gone "state exists at ${STATE_KEY} before the run, check it first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if ! node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1; then
    echo "WARN: destroy of ${STACK} failed in the cleanup; check ${REGION} for leftovers" >&2
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# The output is never printed: a failure here means it holds the value.
assert_masked() { # usage: assert_masked <what> <output> <answered id, masked>
  local what="$1" out
  out="$(sed $'s/\033\[[0-9;]*m//g' <<<"$2")"
  if ! grep -F 'Got S3 response for Answer: ' <<<"${out}" | grep -qF "PhysicalResourceId=\"$3\" Data keys [\"key-***\"]"; then
    echo "FAIL: sentinel: the ${what} prints no masked answer of the handler -- its wording drifted, or the answer is not masked" >&2
    exit 1
  fi
  if grep -qF -e "${ENCODED}" -e "${CDKD_TEST_NOECHO_VALUE}" <<<"${out}"; then
    echo "FAIL (#9427): the ${what} prints the NoEcho value or its Base64 form" >&2
    exit 1
  fi
  echo "    OK: the ${what} masks the answer"
}

echo "==> Phase 1: deploy --verbose"
if ! OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose 2>&1)"; then
  echo "FAIL: the deploy exited non-zero" >&2
  exit 1
fi
assert_masked "deploy" "${OUT}" "cdkd-integ-answer"

echo "==> Phase 2: update --verbose"
if ! OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose 2>&1)"; then
  echo "FAIL: the update exited non-zero" >&2
  exit 1
fi
assert_masked "update" "${OUT}" "cdkd-integ-answer"

echo "==> Phase 3 (#9427): destroy --verbose, whose answer repeats the encoded value in the id"
if ! OUT="$(node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose 2>&1)"; then
  echo "FAIL: the destroy exited non-zero" >&2
  exit 1
fi
assert_masked "destroy" "${OUT}" "gone-***"

assert_gone "the handler ${STACK}-handler still exists after destroy" \
  aws lambda get-function --function-name "${STACK}-handler" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
assert_gone "log group /aws/lambda/${STACK}-handler survived the sweep" \
  aws logs describe-log-streams --log-group-name "/aws/lambda/${STACK}-handler" --region "${REGION}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"

echo "[verify] PASS - custom-resource-noecho-answer: a NoEcho value a handler repeats in its answer is masked on create, update and destroy (#9427)"
