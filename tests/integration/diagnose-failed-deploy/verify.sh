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

STACK="CdkdDiagnoseFailedDeployExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLUSTER="cdkd-diagnose-test"

. ../cr-log-groups.sh

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    fi
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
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

LOG="$(mktemp -t cdkd-diagnose.XXXXXX)"

plain_log() { sed 's/\x1b\[[0-9;]*m//g' "${LOG}"; }
expect_line() { # usage: expect_line <text> <what>
  if ! grep -qF -- "$1" <<<"$(plain_log)"; then
    echo "FAIL: $2: no '$1' in the output" >&2
    exit 1
  fi
}
deploy_failing() { # usage: deploy_failing <custom-resource|ecs> [extra deploy flags...]
  local mode="$1"
  shift
  set +e
  CDKD_TEST_FAIL="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@" >"${LOG}" 2>&1
  local rc=$?
  set -e
  cat "${LOG}"
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: the ${mode} deploy succeeded, but it must fail" >&2
    exit 1
  fi
}
diagnose() {
  node "${LOCAL_DIST}" diagnose "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG}" 2>&1 || {
    cat "${LOG}"
    echo "FAIL: cdkd diagnose exited non-zero" >&2
    exit 1
  }
  cat "${LOG}"
}
expect_before_rollback() { # usage: expect_before_rollback <marker> <what>
  expect_line "Looking up why" "the lookup must announce itself"
  expect_line "$1" "the deploy must print $2"
  local marker rollback
  marker="$(line_of "$1")"
  rollback="$(line_of 'Rolling back')"
  if [ -z "${rollback}" ] || [ "${marker}" -ge "${rollback}" ]; then
    echo "FAIL: $2 must print before the rollback starts (line ${marker}, rollback '${rollback}')" >&2
    exit 1
  fi
}
line_of() { awk -v text="$1" 'index($0, text) { print NR; exit }' <<<"$(plain_log)"; }

echo "==> Phase 1: a deploy that succeeds looks nothing up"
env -u CDKD_TEST_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG}" 2>&1 || { cat "${LOG}"; exit 1; }
if grep -qF "Looking up why" <<<"$(plain_log)"; then
  echo "FAIL: a successful deploy ran the failure lookup" >&2
  exit 1
fi
diagnose
expect_line "has no failure to diagnose" "diagnose after a success"

echo "==> Phase 2: a failing custom resource handler, with the automatic rollback"
deploy_failing custom-resource
expect_before_rollback CDKD_HANDLER_CAUSE_MARKER "the user handler's log"
diagnose
expect_line "Failing" "diagnose must name the failed resource"
expect_line "CDKD_HANDLER_CAUSE_MARKER" "diagnose must print the handler's log after the rollback"
expect_line "The function no longer exists" "diagnose must say the function is gone"
if grep -qF "Could not read" <<<"$(plain_log)"; then
  echo "FAIL: a lookup right after the failure was refused" >&2
  exit 1
fi

echo "==> Phase 3: waiting for CloudTrail to deliver the handler's denied call"
DENIED='^ *OnEvent[0-9A-Za-z]* \(AWS::Lambda::Function\): AccessDenied[A-Za-z]* on ssm\.amazonaws\.com:DescribeParameters'
FOUND=""
for _ in $(seq 1 30); do
  diagnose >/dev/null
  if grep -qE "${DENIED}" <<<"$(plain_log)"; then
    FOUND=yes
    break
  fi
  sleep 30
done
cat "${LOG}"
if [ -z "${FOUND}" ]; then
  echo "FAIL: diagnose never attributed the denied ssm:DescribeParameters to the handler" >&2
  exit 1
fi

echo "==> Phase 4: an ECS service whose container exits, with the automatic rollback"
deploy_failing ecs
expect_before_rollback CDKD_ECS_CAUSE_MARKER "the container's log"
ECS_SERVICE="$(plain_log | sed -nE "s#.*:service/${CLUSTER}/([A-Za-z0-9_-]+)\\).*#\\1#p" | sed -n 1p)"
if [ -z "${ECS_SERVICE}" ]; then
  echo "FAIL: the deploy no longer names the service it deleted" >&2
  exit 1
fi
expect_line "Container Init: exit code 3" "the deploy must print the container's exit code"
diagnose
expect_line "CDKD_ECS_CAUSE_MARKER" "diagnose must print the container's log after the rollback"
expect_line "Container Init: exit code 3" "diagnose must print the exit code after the rollback"

echo "==> Phase 5: the failing handler, logging to a custom group, under --no-rollback"
CDKD_TEST_CUSTOM_LOG_GROUP=true deploy_failing custom-resource --no-rollback
expect_line "CDKD_HANDLER_CAUSE_MARKER" "the --no-rollback deploy must print the handler's log"
diagnose
expect_line "CDKD_HANDLER_CAUSE_MARKER" "diagnose must print the handler's log"
for command in diagnose events; do
  node "${LOCAL_DIST}" "${command}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG}" 2>&1 || {
    cat "${LOG}"
    echo "FAIL: cdkd ${command} without a stack name must find the app's only stack" >&2
    exit 1
  }
  cat "${LOG}"
  expect_line "${STACK}" "${command} without a stack name must name the app's only stack"
done

echo "==> Phase 6: the ECS service again, under --no-rollback"
# ECS refuses a service name while the deleted service of that name drains.
STATUS=DRAINING
for _ in $(seq 1 60); do
  STATUS="$(aws ecs describe-services --cluster "${CLUSTER}" --services "${ECS_SERVICE}" \
    --region "${REGION}" --query 'services[0].status' --output text)"
  [ "${STATUS}" = "DRAINING" ] || break
  sleep 5
done
if [ "${STATUS}" != "INACTIVE" ] && [ "${STATUS}" != "None" ]; then
  echo "FAIL: the deleted service is still ${STATUS}" >&2
  exit 1
fi
deploy_failing ecs --no-rollback
expect_line "CDKD_ECS_CAUSE_MARKER" "the --no-rollback deploy must print the container's log"
diagnose
expect_line "CDKD_ECS_CAUSE_MARKER" "diagnose must print the container's log"

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

STATUS="$(aws ecs describe-clusters --clusters "${CLUSTER}" --region "${REGION}" --query 'clusters[0].status' --output text)"
if [ "${STATUS}" != "INACTIVE" ] && [ "${STATUS}" != "None" ]; then
  echo "FAIL: cluster ${CLUSTER} is still '${STATUS}' after destroy" >&2
  exit 1
fi
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — a failed deploy prints the cause before its rollback, and cdkd diagnose finds it again with CloudTrail"
