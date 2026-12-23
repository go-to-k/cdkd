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

APP_STACK="CdkdValidateCommandExample"
NESTED_STACK="CdkdValidateStage-Nested"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
export CDKD_TEST_BROKEN=false

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    for stack in "${APP_STACK}" "${NESTED_STACK}"; do
      node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    done
  fi
  [ -n "${LOG:-}" ] && rm -f "${LOG}"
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

LOG="$(mktemp -t cdkd-validate.XXXXXX)"

plain_log() { sed 's/\x1b\[[0-9;]*m//g' "${LOG}"; }
expect_line() { # usage: expect_line <text> <what>
  if ! grep -qF -- "$1" <<<"$(plain_log)"; then
    echo "FAIL: $2: no '$1' in the output" >&2
    exit 1
  fi
}
validate() { # usage: validate <expected exit code> [args...]
  local expected="$1" rc=0
  shift
  node "${LOCAL_DIST}" validate "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG}" 2>&1 || rc=$?
  cat "${LOG}"
  if [ "${rc}" -ne "${expected}" ]; then
    echo "FAIL: cdkd validate $* exited ${rc}, expected ${expected}" >&2
    exit 1
  fi
}
assert_nothing_created() {
  local stack
  for stack in "${APP_STACK}" "${NESTED_STACK}"; do
    assert_gone "cdkd validate wrote a state record for ${stack}" \
      aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${stack}/${REGION}/state.json"
    assert_gone "cdkd validate left a lock for ${stack}" \
      aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${stack}/${REGION}/lock.json"
    assert_gone "cdkd validate created a CloudFormation stack ${stack}" \
      aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}"
  done
}

echo "==> Phase 1: a broken app reports every problem at once"
CDKD_TEST_BROKEN=true validate 1
expect_line "CDKD_PLUGIN_MARKER" "the validation plugin's finding"
expect_line "CDKD_ERROR_MARKER" "the error annotation"
expect_line "CDKD_WARNING_MARKER" "the warning annotation"
expect_line "property NoSuchProperty" "cdkd's own check of the top-level stack"
expect_line "property NoSuchNestedProperty" "cdkd's own check of the nested stack in a Stage"
expect_line "Validation failed: 4 error(s)" "the summary"
assert_nothing_created

echo "==> Phase 2: a selection reports only its stacks"
CDKD_TEST_BROKEN=true validate 1 'CdkdValidateStage/*'
expect_line "property NoSuchNestedProperty" "the selected stack's check"
if grep -qF "CDKD_ERROR_MARKER" <<<"$(plain_log)"; then
  echo "FAIL: an unselected stack's annotation was reported" >&2
  exit 1
fi

echo "==> Phase 3: a valid app passes, and only --strict fails on its warning"
validate 0
expect_line "Validation passed: 0 error(s) and 1 warning(s) in 2 stack(s)." "the summary"
validate 1 --strict
expect_line "--strict is set." "the strict summary"
assert_nothing_created

echo "==> Phase 4: what validate passes, deploy accepts"
node "${LOCAL_DIST}" deploy "${APP_STACK}" "${NESTED_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

echo "==> Phase 5: the deployed app: valid, then broken, and its state is left alone"
state_etag() {
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${APP_STACK}/${REGION}/state.json" \
    --query ETag --output text
}
ETAG_BEFORE="$(state_etag)"
validate 0
CDKD_TEST_BROKEN=true validate 1
expect_line "property NoSuchProperty" "cdkd's own check of a deployed stack"
ETAG_AFTER="$(state_etag)"
if [ -z "${ETAG_BEFORE}" ] || [ "${ETAG_BEFORE}" != "${ETAG_AFTER}" ]; then
  echo "FAIL: cdkd validate changed the state record (${ETAG_BEFORE} -> ${ETAG_AFTER})" >&2
  exit 1
fi

echo "==> Phase 6: destroy"
QUEUE_URL="$(node "${LOCAL_DIST}" state show "${APP_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json \
  | grep -oE 'https://sqs\.[^"]+' | sed -n 1p)"
if [ -z "${QUEUE_URL}" ]; then
  echo "FAIL: the state record names no queue URL" >&2
  exit 1
fi
node "${LOCAL_DIST}" destroy "${APP_STACK}" "${NESTED_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_nothing_created
assert_gone "queue ${QUEUE_URL} still exists after destroy" \
  aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}"

echo "[verify] PASS — cdkd validate reports every problem at once and creates nothing"
