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

STACK="CdkdCcRefusedUpdateShapesExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CDKD_TEST_RUN_ID="$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
export CDKD_TEST_RUN_ID
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="$(mktemp -t cc-refused.XXXXXX)"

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
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --region "${REGION}" --yes >/dev/null 2>&1 \
    || echo "WARN: state destroy of ${STACK} failed in the cleanup; check ${REGION} for leftovers" >&2
  rm -f "${LOG}"
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

physical_id() { # usage: physical_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg id "$1" '.resources[$id].physicalId // ""'
}
fail_with_log() {
  echo "FAIL: $1" >&2
  tail -60 "${LOG}" >&2
  exit 1
}
run_deploy() { # usage: run_deploy <phase> [deploy flags...]; sets RC
  local phase="$1"
  shift
  set +e
  CDKD_TEST_PHASE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose "$@" > "${LOG}" 2>&1
  RC=$?
  set -e
}
assert_policy() { # usage: assert_policy <what> <expected "type adjustment steps">
  local held
  held="$(aws autoscaling describe-policies --policy-names "${POLICY}" --region "${REGION}" --output json \
    | jq -r '.ScalingPolicies[0] | "\(.PolicyType) \(.ScalingAdjustment // "-") \(.StepAdjustments | length)"')" || return 1
  [ "${held}" = "$2" ] || fail_with_log "$1: the policy is '${held}', expected '$2'"
}
assert_catalog() { # usage: assert_catalog <what>
  local held
  held="$(aws athena get-data-catalog --name "${CATALOG}" --region "${REGION}" --output json \
    | jq -r '.DataCatalog.Parameters | "\(.function // "-") \(."metadata-function" // "-" | split(":") | last) \(."record-function" // "-" | split(":") | last)"')" || return 1
  [ "${held}" = "- cdkd-integ-none cdkd-integ-none" ] || fail_with_log "$1: the catalog holds '${held}'"
}
UNSETTLED='is unsettled after a failed update'
WHOLE_RESEND='re-sending Parameters whole (go-to-k/cdkd#9131)'

echo "==> Step 1: deploy a step policy"
run_deploy base
[ "${RC}" -eq 0 ] || fail_with_log "the base deploy exited ${RC}"
POLICY="$(physical_id Policy)"
THINGS="$(physical_id Things)"
SYSTEM="$(physical_id System)"
GROUP="$(physical_id Group)"
CATALOG="$(physical_id Catalog)"
assert_catalog "step 1"
assert_policy "step 1" "StepScaling - 1"
AGGREGATION="$(aws autoscaling describe-policies --policy-names "${POLICY}" --region "${REGION}" \
  --query 'ScalingPolicies[0].MetricAggregationType' --output text)"
[ "${AGGREGATION}" = Average ] || fail_with_log "AWS filled no aggregation type (${AGGREGATION}): the switch below proves nothing"

echo "==> Step 2 (#9101): a query added to a static thing group previews a replacement"
DIFF="$(CDKD_TEST_PHASE=query node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" 2>&1)" \
  || { echo "FAIL: cdkd diff failed: ${DIFF}" >&2; exit 1; }
LINE="$(grep -E '^ +- QueryString:' <<<"${DIFF}" || true)"
grep -qF '[requires replacement]' <<<"${LINE}" || { echo "FAIL: the diff shows no replacement for QueryString: ${DIFF}" >&2; exit 1; }

echo "==> Step 3 (#9105): the switch to a simple policy, in a deploy that fails, is rolled back"
run_deploy simple-fail
[ "${RC}" -ne 0 ] || fail_with_log "the deploy with the refused parameter succeeded"
grep -qF 'Failed to create Refused' "${LOG}" || fail_with_log "the deploy did not fail on the refused parameter"
[ "$(physical_id Policy)" = "${POLICY}" ] || fail_with_log "the policy was replaced"
assert_policy "step 3" "StepScaling - 1"

echo "==> Step 4 (#9105): the switch to a simple policy is in place"
run_deploy simple
[ "${RC}" -eq 0 ] || fail_with_log "the switch exited ${RC}"
[ "$(physical_id Policy)" = "${POLICY}" ] || fail_with_log "the policy was replaced"
assert_policy "step 4" "SimpleScaling 1 0"

echo "==> Step 5 (#9131): a refused catalog function is rolled back"
run_deploy simple-bad-catalog
[ "${RC}" -ne 0 ] || fail_with_log "the deploy with the malformed function ARN succeeded"
grep -qF 'Failed to update Catalog: UPDATE failed for Catalog: Invalid Lambda ARN' "${LOG}" || fail_with_log "the deploy did not fail on the malformed ARN"
grep -qF "${WHOLE_RESEND}" "${LOG}" || fail_with_log "the rollback was not refused member by member: this step proves nothing"
if grep -qF 'Rollback failed for' "${LOG}"; then fail_with_log "the rollback of the catalog failed"; fi
assert_catalog "step 5"

echo "==> Step 6 (#9131): the unchanged template deploys over an update that stays failed"
run_deploy simple-bad-catalog --no-rollback
[ "${RC}" -ne 0 ] || fail_with_log "the second deploy with the malformed function ARN succeeded"
# Only an unsettled catalog is sent member by member first.
if grep -qF "${WHOLE_RESEND}" "${LOG}"; then fail_with_log "the catalog stayed unsettled after the rollback of step 5"; fi
run_deploy simple
[ "${RC}" -eq 0 ] || fail_with_log "the deploy after the refused update exited ${RC}"
grep -qF "${UNSETTLED}" "${LOG}" || fail_with_log "the deploy did not see the catalog as unsettled: this step proves nothing"
grep -qF "${WHOLE_RESEND}" "${LOG}" || fail_with_log "the deploy was not refused member by member: this step proves nothing"
assert_catalog "step 6"
run_deploy simple
[ "${RC}" -eq 0 ] || fail_with_log "the unchanged deploy exited ${RC}"
if grep -qF "${UNSETTLED}" "${LOG}"; then fail_with_log "the catalog stayed unsettled after AWS accepted it"; fi

echo "==> Step 7 (#9106): one destroy removes the service and its system"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force --verbose > "${LOG}" 2>&1 \
  || fail_with_log "destroy failed"
if grep -qF 'Cannot delete system with associated services' "${LOG}"; then
  echo "    the system was refused once and deleted on the retry"
else
  echo "    note: Resilience Hub released the system before its delete; the retry was not reached"
fi
assert_gone "system ${SYSTEM} still exists after destroy" \
  aws cloudcontrol get-resource --type-name AWS::ResilienceHubV2::System --identifier "${SYSTEM}" --region "${REGION}"
assert_gone "thing group ${THINGS} still exists after destroy" \
  aws iot describe-thing-group --thing-group-name "${THINGS}" --region "${REGION}"
assert_gone "data catalog ${CATALOG} still exists after destroy" \
  aws athena get-data-catalog --name "${CATALOG}" --region "${REGION}"
GROUPS_LEFT="$(aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${GROUP}" --region "${REGION}" \
  --query 'length(AutoScalingGroups)' --output text)"
[ "${GROUPS_LEFT}" = 0 ] || { echo "FAIL: Auto Scaling group ${GROUP} still exists after destroy" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS - a step policy switched to simple, a query previewed as a replacement, a refused catalog function recovered from, one destroy (#9101, #9105, #9106, #9131)"
trap - EXIT INT TERM
rm -f "${LOG}"
