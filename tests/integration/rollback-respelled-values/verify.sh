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
. ../s3-versions.sh

STACK="CdkdRollbackRespelledValuesExample"
REGION="${AWS_REGION:-us-east-1}"
NAME="cdkd-integ-9672"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-9672-respelled.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi
ACCT="$(aws sts get-caller-identity --query Account --output text)"
QUEUE_URL="https://sqs.${REGION}.amazonaws.com/${ACCT}/${NAME}"
STATE_PREFIX="cdkd/${STACK}/${REGION}"
SWEEP_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

service_id() {
  aws vpc-lattice list-services --region "${REGION}" --query "items[?starts_with(name, '${NAME}')].id" --output text
}
new_pin() { printf '{"pin":"%s"}' "$(LC_ALL=C tr -dc 'a-z0-9' </dev/urandom | head -c 24 || true)"; }
definition_ids() {
  aws ecs list-task-definitions --region "${REGION}" --family-prefix "${NAME}" --query taskDefinitionArns --output text
}
group_ids() {
  aws vpc-lattice list-target-groups --region "${REGION}" \
    --query "items[?starts_with(name, '${NAME}-')].id" --output text
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local id listener key
  rm -f "${LOG}"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for id in $(service_id 2>/dev/null); do
    for listener in $(aws vpc-lattice list-listeners --region "${REGION}" --service-identifier "${id}" --query 'items[].id' --output text 2>/dev/null); do
      aws vpc-lattice delete-listener --region "${REGION}" --service-identifier "${id}" --listener-identifier "${listener}" >/dev/null 2>&1 || true
    done
    aws vpc-lattice delete-service --region "${REGION}" --service-identifier "${id}" >/dev/null 2>&1 || true
  done
  for id in $(group_ids 2>/dev/null); do
    aws vpc-lattice delete-target-group --region "${REGION}" --target-group-identifier "${id}" >/dev/null 2>&1 || true
  done
  for id in $(definition_ids 2>/dev/null); do
    aws ecs deregister-task-definition --region "${REGION}" --task-definition "${id}" >/dev/null 2>&1 || true
  done
  aws secretsmanager delete-secret --region "${REGION}" --secret-id "${NAME}" --force-delete-without-recovery >/dev/null 2>&1 || true
  aws events remove-targets --region "${REGION}" --rule "${NAME}" --ids a b >/dev/null 2>&1 || true
  aws events delete-rule --region "${REGION}" --name "${NAME}" >/dev/null 2>&1 || true
  aws sqs delete-queue --region "${REGION}" --queue-url "${QUEUE_URL}" >/dev/null 2>&1 || true
  for key in state lock rollback-journal; do
    aws s3 rm "s3://${STATE_BUCKET:-}/${STATE_PREFIX}/${key}.json" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${SWEEP_PREFIX}" noncurrent || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

run_cdkd() {
  RC=0
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    </dev/null >"${LOG}" 2>&1 || RC=$?
}
fail_log() { # usage: fail_log <message>
  echo "FAIL: $1" >&2
  cat "${LOG}" >&2
  exit 1
}
state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}/state.json" -; }
rule_live() { # the moved rule as <priority>|<target group id>
  local rule
  rule="$(state_json | jq -r '.resources.RuleMoved.physicalId')"
  aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::VpcLattice::Rule --identifier "${rule}" \
    --query ResourceDescription.Properties --output text |
    jq -r '"\(.Priority)|\(.Action.Forward.TargetGroups[0].TargetGroupIdentifier)"'
}
targets_live() {
  aws events list-targets-by-rule --region "${REGION}" --rule "${NAME}" --query 'sort(Targets[].Id)' --output text | tr '\t' ','
}
expect() { # usage: expect <what> <expected> <actual>
  [ "$2" = "$3" ] || fail_log "$1: expected '$2', got '$3'"
}
expect_settled() { # usage: expect_settled <what>
  if grep -qE 'cc-silent-noop|sending the update again|did not hold the sent|Rollback failed' "${LOG}"; then
    fail_log "$1: cdkd did not recognise the target group AWS shows by its id (issue #9672)"
  fi
  expect "$1: unsettled properties" "" "$(state_json | jq -r '[.resources[].unsettledProperties // [] | .[]] | join(",")')"
}

echo "==> Phase 1: baseline deploy"
# A secret deleted moments ago keeps its name for a while.
for _ in $(seq 1 12); do
  if new_pin | aws secretsmanager create-secret --region "${REGION}" --name "${NAME}" \
    --secret-string file:///dev/stdin --query Name --output text >"${LOG}" 2>&1; then
    CREATED=1
    break
  fi
  sleep 5
done
[ "${CREATED:-0}" = "1" ] || fail_log "could not create the secret"
run_cdkd deploy "${STACK}" --yes
[ "${RC}" = "0" ] || fail_log "baseline deploy exited ${RC}"
GROUP_A="$(state_json | jq -r '.resources.GroupA.physicalId | split("/")[1]')"
GROUP_B="$(state_json | jq -r '.resources.GroupB.physicalId | split("/")[1]')"
expect "premise: AWS shows the target group by its id" "10|${GROUP_A}" "$(rule_live)"
expect "after the baseline deploy" "a,b" "$(targets_live)"

echo "==> Phase 2: AWS refuses the rule update, and the automatic rollback settles"
CDKD_TEST_PRIORITY=20 CDKD_TEST_GROUP=B run_cdkd deploy "${STACK}" --yes --verbose
[ "${RC}" != "0" ] || fail_log "the deploy with a priority in use succeeded"
grep -q 'Rollback: reverting what the failed UPDATE of RuleMoved' "${LOG}" ||
  fail_log "premise: the rollback did not revert the refused rule update"
expect "after the rollback" "10|${GROUP_A}" "$(rule_live)"
expect_settled "after the rollback"
run_cdkd drift "${STACK}"
[ "${RC}" = "0" ] || fail_log "cdkd drift exited ${RC} after the rollback"

echo "==> Phase 3: the same refusal with --no-rollback, after a schedule target is removed"
CDKD_TEST_TARGETS=a CDKD_TEST_PRIORITY=20 CDKD_TEST_GROUP=B run_cdkd deploy "${STACK}" --yes --no-rollback
[ "${RC}" != "0" ] || fail_log "the deploy with a priority in use succeeded"
expect "after the kept deploy" "a" "$(targets_live)"
expect "premise: the kept deploy recorded no drift baseline of the schedule" "null" \
  "$(state_json | jq -r '.resources.Schedule.observedProperties')"

echo "==> Phase 4: a deploy that adds the target back fails, and its rollback expects nothing of it"
CDKD_TEST_TARGETS=a,b CDKD_TEST_PRIORITY=20 CDKD_TEST_GROUP=B run_cdkd deploy "${STACK}" --yes --verbose
[ "${RC}" != "0" ] || fail_log "the deploy with a priority in use succeeded"
grep -q 'Rollback.* Schedule' "${LOG}" || fail_log "premise: the rollback did not revert the schedule"
expect "after the second rollback" "a" "$(targets_live)"
if grep -q 'left AWS at another value' "${LOG}"; then
  fail_log "the rollback reports a target the earlier deploy removed (issue #9673)"
fi
run_cdkd drift "${STACK}"
if grep -qE '~ (Schedule|Rule[A-Za-z]+) ' "${LOG}"; then
  fail_log "cdkd drift reports a change nobody made"
fi

echo "==> Phase 5: the next deploy settles the rule"
CDKD_TEST_TARGETS=a CDKD_TEST_PRIORITY=30 CDKD_TEST_GROUP=B run_cdkd deploy "${STACK}" --yes --verbose
[ "${RC}" = "0" ] || fail_log "the corrected deploy exited ${RC}"
expect "after the corrected deploy" "30|${GROUP_B}" "$(rule_live)"
expect_settled "after the corrected deploy"
run_cdkd drift "${STACK}"
[ "${RC}" = "0" ] || fail_log "cdkd drift exited ${RC} after the corrected deploy"

echo "==> Phase 6: after a rotation, the rollback of a tag-only change of the task definition succeeds"
export CDKD_TEST_TARGETS=a CDKD_TEST_PRIORITY=30 CDKD_TEST_GROUP=B
DEFINITION="$(state_json | jq -r '.resources.Definition.physicalId')"
definition_tag() {
  aws ecs list-tags-for-resource --region "${REGION}" --resource-arn "${DEFINITION}" \
    --query "tags[?key=='step'].value | [0]" --output text
}
new_pin | aws secretsmanager put-secret-value --region "${REGION}" --secret-id "${NAME}" \
  --secret-string file:///dev/stdin --query Name --output text >/dev/null
CDKD_TEST_TAG=two CDKD_TEST_BLOCK=1 run_cdkd deploy "${STACK}" --yes --verbose
[ "${RC}" != "0" ] || fail_log "the deploy with a refused queue succeeded"
grep -q 'Rollback: Restoring Definition' "${LOG}" || fail_log "premise: the rollback did not revert the task definition"
if grep -q 'Rollback failed for Definition' "${LOG}"; then
  fail_log "the rollback took a property it never sent for a changed one (issue #9674)"
fi
expect "the tag after the rollback" "one" "$(definition_tag)"
CDKD_TEST_TAG=three run_cdkd deploy "${STACK}" --yes
[ "${RC}" = "0" ] || fail_log "the deploy after the rollback exited ${RC} (issue #9674)"
expect "the tag after the next deploy" "three" "$(definition_tag)"
expect "the task definition" "${DEFINITION}" "$(state_json | jq -r '.resources.Definition.physicalId')"

echo "==> Phase 7: a replaced service whose auth policy still names the old one, kept by --no-rollback"
OLD_SERVICE="$(state_json | jq -r '.resources.Service.physicalId')"
CDKD_TEST_TAG=three CDKD_TEST_SERVICE="${NAME}-new" CDKD_TEST_BLOCK=1 run_cdkd deploy "${STACK}" --yes --no-rollback --force-stateful-recreation
[ "${RC}" != "0" ] || fail_log "the deploy with a refused queue succeeded"
expect "premise: the policy's record names the old service" "${OLD_SERVICE}" \
  "$(state_json | jq -r '.resources.Policy.physicalId')"
expect "premise: the old service is recorded as a copy to delete" "${OLD_SERVICE}" \
  "$(state_json | jq -r '.supersededResources[] | select(.logicalId == "Service") | .state.physicalId')"

echo "==> Phase 8: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
LEFT="$(service_id)" || { echo "FAIL: could not list what is left (service_id)" >&2; exit 1; }
[ -z "${LEFT}" ] || { echo "FAIL: a Lattice service is still in AWS (the replaced one: issue #9676)" >&2; exit 1; }
LEFT="$(group_ids)" || { echo "FAIL: could not list what is left (group_ids)" >&2; exit 1; }
[ -z "${LEFT}" ] || { echo "FAIL: a target group is still in AWS" >&2; exit 1; }
LEFT="$(definition_ids)" || { echo "FAIL: could not list what is left (definition_ids)" >&2; exit 1; }
[ -z "${LEFT}" ] || { echo "FAIL: the task definition is still active" >&2; exit 1; }
assert_gone "the schedule is still in AWS" aws events describe-rule --region "${REGION}" --name "${NAME}"
# A queue deleted moments ago can still answer for about a minute.
for _ in $(seq 1 18); do
  gone_probe aws sqs get-queue-url --region "${REGION}" --queue-name "${NAME}" && break
  sleep 5
done
assert_gone "the queue is still in AWS" aws sqs get-queue-url --region "${REGION}" --queue-name "${NAME}"
assert_gone "the state is left after the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}/state.json"

aws secretsmanager delete-secret --region "${REGION}" --secret-id "${NAME}" --force-delete-without-recovery >/dev/null
trap - EXIT INT TERM
rm -f "${LOG}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${SWEEP_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${SWEEP_PREFIX}" "rollback-respelled-values state teardown"
echo "[verify] PASS — a rollback settles on AWS's own spelling expects nothing an earlier deploy removed, reverts beside a rotated secret, and a destroy deletes a replaced service its policy named"
