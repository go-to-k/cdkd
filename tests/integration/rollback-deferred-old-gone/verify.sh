#!/usr/bin/env bash
# verify.sh — `cdkd rollback` re-creates a replaced role whose deferred old
# copy was deleted out of band, before the resources naming it (issue #8632).
#
# Phases: deploy -> THE FAILURE: rename the role (a create-first replacement,
# its old copy's delete deferred) while Breaker is refused by SSM, under
# --no-rollback -> delete the old role out of band -> THE ARM: one
# `cdkd rollback` re-creates the old role first, reverts the policy, the
# instance profile and the function onto it, deletes the new role, and exits
# 0 -> drift is clean -> destroy + gone-probes.
#
# Before the fix the rollback reverted the role's readers first, against a
# role that did not exist yet: three failed operations and exit 2.

set -euo pipefail


# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------
cd "$(dirname "$0")"

STACK="CdkdRollbackDeferredOldGoneExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
BREAKER_NAME="${STACK}-breaker"
ROLE_A="${STACK}-role-a"
ROLE_B="${STACK}-role-b"
BASIC_POLICY="arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
FN_NAME=""
PROFILE_NAME=""

state_json() {
  local json
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${json}"
}

# Delete a role and what is attached to it (inline policies, managed policy
# attachments, instance profile memberships). Best effort, for cleanup.
delete_role_whole() {
  local role="$1" p
  for p in $(aws iam list-role-policies --role-name "${role}" --query 'PolicyNames' --output text 2>/dev/null); do
    aws iam delete-role-policy --role-name "${role}" --policy-name "${p}" >/dev/null 2>&1 || true
  done
  for p in $(aws iam list-attached-role-policies --role-name "${role}" --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
    aws iam detach-role-policy --role-name "${role}" --policy-arn "${p}" >/dev/null 2>&1 || true
  done
  for p in $(aws iam list-instance-profiles-for-role --role-name "${role}" --query 'InstanceProfiles[].InstanceProfileName' --output text 2>/dev/null); do
    aws iam remove-role-from-instance-profile --instance-profile-name "${p}" --role-name "${role}" >/dev/null 2>&1 || true
  done
  aws iam delete-role --role-name "${role}" >/dev/null 2>&1 || true
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws ssm delete-parameter --name "${BREAKER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  [ -n "${FN_NAME}" ] && aws lambda delete-function --function-name "${FN_NAME}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${PROFILE_NAME}" ] && aws iam delete-instance-profile --instance-profile-name "${PROFILE_NAME}" >/dev/null 2>&1
  delete_role_whole "${ROLE_A}"
  delete_role_whole "${ROLE_B}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Phase 1: Deploy"
env -u CDKD_TEST_PHASE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
ROLE_KEY=$(state_json | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role") | .key')
FN_KEY=$(state_json | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .key')
POLICY_KEY=$(state_json | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Policy") | .key')
FN_NAME=$(state_json | jq -r --arg k "${FN_KEY}" '.resources[$k].physicalId')
PROFILE_NAME=$(state_json | jq -r '.resources.Profile.physicalId')
POLICY_NAME=$(state_json | jq -r --arg k "${POLICY_KEY}" '.resources[$k].physicalId')
[ "$(state_json | jq -r --arg k "${ROLE_KEY}" '.resources[$k].physicalId')" = "${ROLE_A}" ] ||
  { echo "FAIL: premise: the role is not recorded as ${ROLE_A}" >&2; exit 1; }
echo "    OK: role ${ROLE_A}, function ${FN_NAME}, instance profile ${PROFILE_NAME}, policy ${POLICY_NAME}"

echo "==> Phase 2: rename the role while Breaker fails, under --no-rollback (the deploy must fail)"
set +e
FAIL_OUT=$(env CDKD_TEST_PHASE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes 2>&1)
FAIL_RC=$?
set -e
printf '%s\n' "${FAIL_OUT}"
[ "${FAIL_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 2 deploy succeeded; Breaker was meant to fail it" >&2; exit 1; }
grep -q 'Breaker: ParameterPatternMismatchException\|Failed to create SSM parameter Breaker' <<<"${FAIL_OUT}" || {
  echo "FAIL: premise: the phase 2 deploy failed for another reason than Breaker's refused value" >&2
  exit 1
}
# PREMISE: the role was replaced and its old copy's delete deferred.
grep -qF "Old ${ROLE_KEY} (${ROLE_A}) was not deleted: the deploy failed first" <<<"${FAIL_OUT}" || {
  grep -qF "Replacing ${ROLE_KEY} " <<<"${FAIL_OUT}" && { echo "FAIL: premise: ${ROLE_KEY} was replaced but its old copy's delete was not deferred" >&2; exit 1; }
  echo "FAIL: premise: ${ROLE_KEY} was not replaced before the failure (wording drift?)" >&2
  exit 1
}
[ "$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" --query Role --output text)" = "$(aws iam get-role --role-name "${ROLE_B}" --query Role.Arn --output text)" ] ||
  { echo "FAIL: premise: the function did not move to ${ROLE_B} before the failure" >&2; exit 1; }

echo "==> Phase 3: delete the old role out of band"
aws iam detach-role-policy --role-name "${ROLE_A}" --policy-arn "${BASIC_POLICY}"
aws iam delete-role --role-name "${ROLE_A}"
assert_gone "premise: the old role ${ROLE_A} is still there" aws iam get-role --role-name "${ROLE_A}"

echo "==> Phase 4: THE ARM -- one cdkd rollback re-creates the old role before its readers"
set +e
RB_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
RB_RC=$?
set -e
printf '%s\n' "${RB_OUT}"
# Sentinel: the replay took the re-create arm, so this run reaches the bug.
grep -qF "the old resource of ${ROLE_KEY} (${ROLE_A}) is gone" <<<"${RB_OUT}" ||
  { echo "FAIL: premise: the rollback did not find the old role gone (wording drift?)" >&2; exit 1; }
[ "${RB_RC}" -eq 0 ] || { echo "FAIL: cdkd rollback exited ${RB_RC}; the role's readers were reverted before the old role was re-created (issue #8632)" >&2; exit 1; }
ROLE_A_ARN=$(aws iam get-role --role-name "${ROLE_A}" --query Role.Arn --output text)
[ "$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" --query Role --output text)" = "${ROLE_A_ARN}" ] ||
  { echo "FAIL: the function is not back on ${ROLE_A} (issue #8632)" >&2; exit 1; }
[ "$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" --query MemorySize --output text)" = "128" ] ||
  { echo "FAIL: the function's memory was not reverted (issue #8632)" >&2; exit 1; }
aws iam get-role-policy --role-name "${ROLE_A}" --policy-name "${POLICY_NAME}" >/dev/null ||
  { echo "FAIL: the inline policy ${POLICY_NAME} is not back on ${ROLE_A} (issue #8632)" >&2; exit 1; }
[ "$(aws iam get-instance-profile --instance-profile-name "${PROFILE_NAME}" --query 'InstanceProfile.Roles[0].RoleName' --output text)" = "${ROLE_A}" ] ||
  { echo "FAIL: the instance profile is not back on ${ROLE_A} (issue #8632)" >&2; exit 1; }
assert_gone "the new role ${ROLE_B} survived the rollback" aws iam get-role --role-name "${ROLE_B}"
[ "$(state_json | jq -r --arg k "${ROLE_KEY}" '.resources[$k].physicalId')" = "${ROLE_A}" ] ||
  { echo "FAIL: state does not record the role as ${ROLE_A}" >&2; exit 1; }
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" ||
  { echo "FAIL: drift reports a difference after the rollback" >&2; exit 1; }
echo "    OK: old role re-created, readers back on it, new role gone, drift clean"

echo "==> Phase 5: Destroy + gone-probes"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "function ${FN_NAME} survived destroy" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
assert_gone "role ${ROLE_A} survived destroy" aws iam get-role --role-name "${ROLE_A}"
assert_gone "instance profile ${PROFILE_NAME} survived destroy" aws iam get-instance-profile --instance-profile-name "${PROFILE_NAME}"
assert_gone "SSM parameter ${BREAKER_NAME} exists" aws ssm get-parameter --name "${BREAKER_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

echo "[verify] PASS — rollback-deferred-old-gone (cdkd rollback re-creates a deleted old role before its readers)"
