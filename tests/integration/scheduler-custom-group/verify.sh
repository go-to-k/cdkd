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

STACK="CdkdSchedulerCustomGroupExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
GROUP="${STACK}-grp"
SCHED="${STACK}-sched"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws scheduler delete-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}" >/dev/null 2>&1 || true
  aws scheduler delete-schedule-group --name "${GROUP}2" --region "${REGION}" >/dev/null 2>&1 || true
  aws scheduler delete-schedule-group --name "${GROUP}" --region "${REGION}" >/dev/null 2>&1 || true
  ACCT=$(aws sts get-caller-identity --query Account --output text 2>/dev/null || true)
  if [ -n "${ACCT}" ]; then
    aws sqs delete-queue --queue-url "https://sqs.${REGION}.amazonaws.com/${ACCT}/${STACK}-tgt" >/dev/null 2>&1 || true
    aws sqs delete-queue --queue-url "https://sqs.${REGION}.amazonaws.com/${ACCT}/${STACK}-dlq" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Phase 1: Deploy (schedule in custom group, rate(1 hour))"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVE_SCHED \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

EXPR=$(aws scheduler get-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}" \
  --query 'ScheduleExpression' --output text)
[ "${EXPR}" = "rate(1 hour)" ] || { echo "FAIL: base schedule is '${EXPR}'" >&2; exit 1; }
echo "    OK: schedule created in custom group (${EXPR})"

echo "==> Phase 2: UPDATE (rate(1 hour) -> rate(2 hours)) — the #961 NotFound path"
env -u CDKD_TEST_REMOVE_SCHED CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

EXPR=$(aws scheduler get-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}" \
  --query 'ScheduleExpression' --output text)
[ "${EXPR}" = "rate(2 hours)" ] || { echo "FAIL: updated schedule is '${EXPR}'" >&2; exit 1; }
echo "    OK: in-place UPDATE reached the custom-group schedule (${EXPR})"

echo "==> Phase 3: schedule-only removal (group kept) — the #961 silent-orphan path"
env -u CDKD_TEST_UPDATE CDKD_TEST_REMOVE_SCHED=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_gone "schedule still LIVE in AWS after removal deploy (silent orphan — the #961 delete bug)" aws scheduler get-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}"
echo "    OK: schedule actually left AWS"
aws scheduler get-schedule-group --name "${GROUP}" --region "${REGION}" >/dev/null 2>&1 \
  || { echo "FAIL: schedule group disappeared during schedule-only removal" >&2; exit 1; }
echo "    OK: schedule group survived"

echo "==> Phase 3b: --recreate-via-cc-api on the cc-broken schedule is refused, touching nothing (issue #4119)"
# Re-add the removed schedule so the refused recreate has a live resource it could have deleted.
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVE_SCHED \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SCHED_LOGICAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Scheduler::Schedule") | .key] | first // ""')
[ -n "${SCHED_LOGICAL}" ] || { echo "FAIL: #4119 premise: no AWS::Scheduler::Schedule in state" >&2; exit 1; }
BEFORE_ARN=$(aws scheduler get-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}" --query 'Arn' --output text)
BEFORE_MOD=$(aws scheduler get-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}" --query 'LastModificationDate' --output text)
RECREATE_OUT="$(env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVE_SCHED CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --recreate-via-cc-api "${SCHED_LOGICAL}" --yes 2>&1)" && {
  printf '%s\n' "${RECREATE_OUT}" >&2
  echo "FAIL: #4119: --recreate-via-cc-api on a cc-broken type exited 0; it must be refused" >&2
  exit 1
}
RECREATE_PLAIN="$(printf '%s' "${RECREATE_OUT}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if ! grep -qF "resource(s) of types cdkd never runs on Cloud Control" <<<"${RECREATE_PLAIN}"; then
  printf '%s\n' "${RECREATE_PLAIN}" >&2
  echo "FAIL: #4119: the deploy failed, but not with the cc-broken recreate refusal" >&2
  exit 1
fi
AFTER_ARN=$(aws scheduler get-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}" --query 'Arn' --output text)
AFTER_MOD=$(aws scheduler get-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}" --query 'LastModificationDate' --output text)
EXPR=$(aws scheduler get-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}" --query 'ScheduleExpression' --output text)
[ "${AFTER_ARN}" = "${BEFORE_ARN}" ] && [ "${AFTER_MOD}" = "${BEFORE_MOD}" ] && [ "${EXPR}" = "rate(1 hour)" ] || {
  echo "FAIL: #4119: the refused recreate touched the schedule (arn ${BEFORE_ARN} -> ${AFTER_ARN}, modified ${BEFORE_MOD} -> ${AFTER_MOD}, expression ${EXPR})" >&2
  exit 1
}
echo "    OK: refused before anything was touched; the schedule is unchanged"

echo "==> Phase 3c: --revert-failed after a refused group move completes (issue #9195)"
RC=0
OUT="$(env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVE_SCHED CDKD_TEST_MOVE_GROUP=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback \
  --force-stateful-recreation --yes 2>&1)" || RC=$?
printf '%s\n' "${OUT}"
[ "${RC}" -ne 0 ] && grep -q "GroupName addresses the schedule" <<<"${OUT}" \
  || { echo "FAIL: #9195 premise: the provider did not refuse the group move" >&2; exit 1; }
node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  || { echo "FAIL: #9195: --revert-failed could not revert an update that was never sent" >&2; exit 1; }
REC_GROUP=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "${SCHED_LOGICAL}" '.resources[$id].properties.GroupName')
[ "${REC_GROUP}" = "${GROUP}" ] || { echo "FAIL: #9195: the record names group ${REC_GROUP}" >&2; exit 1; }
EXPR=$(aws scheduler get-schedule --name "${SCHED}" --group-name "${GROUP}" --region "${REGION}" --query 'ScheduleExpression' --output text)
[ "${EXPR}" = "rate(1 hour)" ] || { echo "FAIL: #9195: the live schedule is '${EXPR}'" >&2; exit 1; }
assert_gone "#9195: the new schedule group survived the rollback" aws scheduler get-schedule-group --name "${GROUP}2" --region "${REGION}"
echo "    OK: the schedule and its record are as before the deploy"

echo "==> Phase 4: Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "group still exists after destroy" aws scheduler get-schedule-group --name "${GROUP}" --region "${REGION}"
echo "    OK: group gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> scheduler-custom-group test passed"
