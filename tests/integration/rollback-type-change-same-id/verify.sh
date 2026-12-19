#!/usr/bin/env bash
# verify.sh — `cdkd rollback` orders a replacement that changed type and kept
# its physical id as two resources (issue #8674).
#
# Phases: deploy (an IAM role and a managed policy attached to it) -> THE
# FAILURE: swap the role for a user of the same name under the same construct
# id (a type change, created first, the role's delete deferred) and move the
# policy to the user while Breaker is refused by SSM, under --no-rollback ->
# delete the old role out of band -> THE ARM: one `cdkd rollback` re-creates
# the role, moves the policy back to it, deletes the user, and exits 0 ->
# drift is clean -> destroy + gone-probes.
#
# Before the fix the rollback reverted the policy onto a role that did not
# exist yet (exit 2), or kept the user because the restored role "held" its
# name.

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

STACK="CdkdRollbackTypeChangeSameIdExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
BREAKER_NAME="${STACK}-breaker"
NAME="${STACK}-principal"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
POLICY_ARN=""

state_json() {
  local json
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${json}"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws ssm delete-parameter --name "${BREAKER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${POLICY_ARN}" ]; then
    aws iam detach-role-policy --role-name "${NAME}" --policy-arn "${POLICY_ARN}" >/dev/null 2>&1
    aws iam detach-user-policy --user-name "${NAME}" --policy-arn "${POLICY_ARN}" >/dev/null 2>&1
    for v in $(aws iam list-policy-versions --policy-arn "${POLICY_ARN}" --query 'Versions[?!IsDefaultVersion].VersionId' --output text 2>/dev/null); do
      aws iam delete-policy-version --policy-arn "${POLICY_ARN}" --version-id "${v}" >/dev/null 2>&1
    done
    aws iam delete-policy --policy-arn "${POLICY_ARN}" >/dev/null 2>&1
  fi
  aws iam delete-role --role-name "${NAME}" >/dev/null 2>&1 || true
  aws iam delete-user --user-name "${NAME}" >/dev/null 2>&1 || true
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
KEY=$(state_json | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role") | .key')
POLICY_KEY=$(state_json | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::ManagedPolicy") | .key')
POLICY_ARN=$(state_json | jq -r --arg k "${POLICY_KEY}" '.resources[$k].physicalId')
[ "$(state_json | jq -r --arg k "${KEY}" '.resources[$k].physicalId')" = "${NAME}" ] ||
  { echo "FAIL: premise: the role is not recorded as ${NAME}" >&2; exit 1; }
echo "    OK: role ${NAME} (${KEY}), policy attached to it"

echo "==> Phase 2: swap the role for a same-named user while Breaker fails, under --no-rollback (the deploy must fail)"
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
# PREMISE: the same logical id is now a user, under the same physical id, and
# the old role's delete was deferred.
[ "$(state_json | jq -r --arg k "${KEY}" '.resources[$k].resourceType + " " + .resources[$k].physicalId')" = "AWS::IAM::User ${NAME}" ] ||
  { echo "FAIL: premise: ${KEY} is not recorded as the user ${NAME} after the swap" >&2; exit 1; }
grep -qF "Old ${KEY} (${NAME}) was not deleted: the deploy failed first" <<<"${FAIL_OUT}" ||
  { echo "FAIL: premise: the old role's delete was not deferred (wording drift?)" >&2; exit 1; }
aws iam list-attached-user-policies --user-name "${NAME}" --query 'AttachedPolicies[].PolicyArn' --output text | grep -qF "${POLICY_ARN}" ||
  { echo "FAIL: premise: the policy did not move to the user before the failure" >&2; exit 1; }

echo "==> Phase 3: delete the old role out of band"
aws iam delete-role --role-name "${NAME}"
assert_gone "premise: the old role ${NAME} is still there" aws iam get-role --role-name "${NAME}"

echo "==> Phase 4: THE ARM -- one cdkd rollback re-creates the role before its reader, then deletes the user"
set +e
RB_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
RB_RC=$?
set -e
printf '%s\n' "${RB_OUT}"
# Sentinel: the replay took the re-create arm, so this run reaches the bug.
grep -qF "the old resource of ${KEY} (${NAME}) is gone" <<<"${RB_OUT}" ||
  { echo "FAIL: premise: the rollback did not find the old role gone (wording drift?)" >&2; exit 1; }
[ "${RB_RC}" -eq 0 ] || { echo "FAIL: cdkd rollback exited ${RB_RC}; the policy was reverted before the role was re-created (issue #8674)" >&2; exit 1; }
aws iam get-role --role-name "${NAME}" >/dev/null || { echo "FAIL: the role ${NAME} was not re-created (issue #8674)" >&2; exit 1; }
aws iam list-attached-role-policies --role-name "${NAME}" --query 'AttachedPolicies[].PolicyArn' --output text | grep -qF "${POLICY_ARN}" ||
  { echo "FAIL: the policy is not back on the role (issue #8674)" >&2; exit 1; }
assert_gone "the user ${NAME} survived the rollback (issue #8674)" aws iam get-user --user-name "${NAME}"
[ "$(state_json | jq -r --arg k "${KEY}" '.resources[$k].resourceType')" = "AWS::IAM::Role" ] ||
  { echo "FAIL: state does not record ${KEY} as the role" >&2; exit 1; }
[ "$(state_json | jq -r '.supersededResources // [] | length')" = "0" ] ||
  { echo "FAIL: the user is still recorded as superseded (issue #8674)" >&2; exit 1; }
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" ||
  { echo "FAIL: drift reports a difference after the rollback" >&2; exit 1; }
echo "    OK: role re-created, policy back on it, user gone, drift clean"

echo "==> Phase 5: Destroy + gone-probes"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "role ${NAME} survived destroy" aws iam get-role --role-name "${NAME}"
assert_gone "user ${NAME} exists" aws iam get-user --user-name "${NAME}"
assert_gone "managed policy ${POLICY_ARN} survived destroy" aws iam get-policy --policy-arn "${POLICY_ARN}"
assert_gone "SSM parameter ${BREAKER_NAME} exists" aws ssm get-parameter --name "${BREAKER_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

echo "[verify] PASS — rollback-type-change-same-id (cdkd rollback orders a type swap that kept its name as two resources)"
