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
# Must match lib/rollback-deferred-old-gone-stack.ts's listedArm.
READER_NAME="${STACK}-reader"
LISTED_BREAKER_NAME="${STACK}-listed-breaker"
READ_ROLE="${STACK}-read-role"
LISTED_A=""
LISTED_B=""
# Must match lib/rollback-deferred-old-gone-stack.ts's holdArm.
HOLD_ROLE="${STACK}-hold-role"
HOLD_READER="${STACK}-hold-reader"
HOLD_BREAKER="${STACK}-hold-breaker"
HOLD_BUCKET=""
# Must match lib/rollback-deferred-old-gone-stack.ts's staleArm.
STALE_NAME="${STACK}-stale"
STALE_READER="${STACK}-stale-reader"
STALE_BREAKER="${STACK}-stale-breaker"
STALE_A=""
STALE_B=""
HELD_TABLE="${STACK}-held"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
# The S3 write faults of #9741 (shared with that fixture).
FAULT="${PWD}/../schema-v19-to-v20-migration/s3-write-fault.mjs"

delete_bucket_whole() {
  local bucket="$1"
  [ -n "${bucket}" ] || return 0
  aws s3 rm "s3://${bucket}" --recursive --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${bucket}" --region "${REGION}" >/dev/null 2>&1 || true
}

state_json() {
  local json
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${json}"
}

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
  unset NODE_OPTIONS CDKD_TEST_S3_FAULT CDKD_TEST_S3_FAULT_SEGMENTS_BELOW
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws ssm delete-parameter --name "${BREAKER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  [ -n "${FN_NAME}" ] && aws lambda delete-function --function-name "${FN_NAME}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${PROFILE_NAME}" ] && aws iam delete-instance-profile --instance-profile-name "${PROFILE_NAME}" >/dev/null 2>&1
  delete_role_whole "${ROLE_A}"
  delete_role_whole "${ROLE_B}"
  aws ssm delete-parameter --name "${READER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${LISTED_BREAKER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  delete_bucket_whole "${LISTED_A}"
  delete_bucket_whole "${LISTED_B}"
  delete_role_whole "${READ_ROLE}"
  aws ssm delete-parameter --name "${HOLD_READER}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${HOLD_BREAKER}" --region "${REGION}" >/dev/null 2>&1 || true
  delete_bucket_whole "${HOLD_BUCKET}"
  delete_role_whole "${HOLD_ROLE}"
  aws ssm delete-parameter --name "${STALE_READER}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${STALE_BREAKER}" --region "${REGION}" >/dev/null 2>&1 || true
  delete_bucket_whole "${STALE_A}"
  delete_bucket_whole "${STALE_B}"
  aws dynamodb delete-table --table-name "${HELD_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  # Deleting the topic deletes its subscriptions.
  [ -n "${ACCOUNT_ID:-}" ] && aws sns delete-topic --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${STALE_NAME}" --region "${REGION}" >/dev/null 2>&1
  local q
  q=$(aws sqs get-queue-url --queue-name "${STALE_NAME}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null) &&
    aws sqs delete-queue --queue-url "${q}" --region "${REGION}" >/dev/null 2>&1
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
[ -f "${FAULT}" ] || { echo "FAIL: ${FAULT} is missing" >&2; exit 1; }
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
LISTED_A="cdkd-rdog-listed-a-${ACCOUNT_ID}-${REGION}"
LISTED_B="cdkd-rdog-listed-b-${ACCOUNT_ID}-${REGION}"
HOLD_BUCKET="cdkd-rdog-hold-${ACCOUNT_ID}-${REGION}"
STALE_A="cdkd-rdog-stale-a-${ACCOUNT_ID}-${REGION}"
STALE_B="cdkd-rdog-stale-b-${ACCOUNT_ID}-${REGION}"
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

echo "==> Phase 6: #9390 -- deploy the Listed bucket"
env LISTED_PHASE=base node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(state_json | jq -r '.resources.Listed.physicalId')" = "${LISTED_A}" ] ||
  { echo "FAIL: premise: Listed is not recorded as ${LISTED_A}" >&2; exit 1; }
[ "$(aws iam get-role --role-name "${READ_ROLE}" --query Role.Path --output text)" = "/" ] ||
  { echo "FAIL: premise: ReadRole ${READ_ROLE} is not at path /" >&2; exit 1; }

echo "==> Phase 7: rename Listed, replace ReadRole deleting it first, and create Reader, which the new bucket names and which names the new role, while ListedBreaker fails, under --no-rollback"
set +e
LFAIL_OUT=$(env LISTED_PHASE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --force-stateful-recreation --replace --yes 2>&1)
LFAIL_RC=$?
set -e
printf '%s\n' "${LFAIL_OUT}"
[ "${LFAIL_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 7 deploy succeeded; ListedBreaker was meant to fail it" >&2; exit 1; }
grep -q 'ListedBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter ListedBreaker' <<<"${LFAIL_OUT}" || {
  echo "FAIL: premise: the phase 7 deploy failed for another reason than ListedBreaker's refused value" >&2
  exit 1
}
grep -qF "Old Listed (${LISTED_A}) was not deleted: the deploy failed first" <<<"${LFAIL_OUT}" || {
  echo "FAIL: premise: Listed was not replaced with its old copy's delete deferred (wording drift?)" >&2
  exit 1
}
[ "$(state_json | jq -c '.resources.Listed.dependencies')" = '["Reader"]' ] ||
  { echo "FAIL: premise: the new Listed's record does not name Reader: $(state_json | jq -c '.resources.Listed.dependencies')" >&2; exit 1; }
aws ssm get-parameter --name "${READER_NAME}" --region "${REGION}" >/dev/null ||
  { echo "FAIL: premise: Reader was not created" >&2; exit 1; }
LFAIL_FLAT=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${LFAIL_OUT}" | tr '\n' ' ' | tr -s ' ')
grep -qF -- "--replace is set — deleting old ReadRole (${READ_ROLE}) first..." <<<"${LFAIL_FLAT}" || {
  echo "FAIL: premise: ReadRole was not replaced deleting the old role first (wording drift?)" >&2
  exit 1
}
[ "$(aws iam get-role --role-name "${READ_ROLE}" --query Role.Path --output text)" = "/cdkd-9393/" ] ||
  { echo "FAIL: premise: the new ReadRole is not at path /cdkd-9393/" >&2; exit 1; }
[ "$(state_json | jq -c '.resources.Reader.dependencies')" = '["ReadRole"]' ] ||
  { echo "FAIL: premise: Reader's record does not name ReadRole: $(state_json | jq -c '.resources.Reader.dependencies')" >&2; exit 1; }

echo "==> Phase 8: delete the old bucket out of band, and fill the new one so the rollback cannot delete it"
aws s3api delete-bucket --bucket "${LISTED_A}" --region "${REGION}"
assert_gone "premise: the old bucket ${LISTED_A} is still there" aws s3api head-bucket --bucket "${LISTED_A}" --region "${REGION}"
printf 'keeps the bucket' | aws s3 cp - "s3://${LISTED_B}/keep.txt" --region "${REGION}" >/dev/null

echo "==> Phase 9: THE ARM -- cdkd rollback keeps Reader while the listed new bucket still names it"
set +e
LRB_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
LRB_RC=$?
set -e
printf '%s\n' "${LRB_OUT}"
LRB_FLAT=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${LRB_OUT}" | tr '\n' ' ' | tr -s ' ')
grep -qF "the old resource of Listed (${LISTED_A}) is gone" <<<"${LRB_FLAT}" ||
  { echo "FAIL: premise: the rollback did not find the old bucket gone (wording drift?)" >&2; exit 1; }
grep -qF "deleting the new resource (${LISTED_B}) failed" <<<"${LRB_FLAT}" ||
  { echo "FAIL: premise: the rollback did not fail to delete the filled new bucket ${LISTED_B} (rc=${LRB_RC})" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.Listed.physicalId')" = "${LISTED_A}" ] ||
  { echo "FAIL: premise: state does not record Listed as the re-created ${LISTED_A}" >&2; exit 1; }
[ "$(state_json | jq -c --arg b "${LISTED_B}" '[(.supersededResources // [])[] | select(.state.physicalId == $b) | .state.dependencies]')" = '[["Reader"]]' ] ||
  { echo "FAIL: premise: state does not list ${LISTED_B} naming Reader: $(state_json | jq -c '.supersededResources')" >&2; exit 1; }
aws ssm get-parameter --name "${READER_NAME}" --region "${REGION}" >/dev/null 2>&1 ||
  { echo "FAIL: the rollback deleted Reader, which the listed ${LISTED_B} still names (issue #9390)" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.Reader.physicalId // "<absent>"')" = "${READER_NAME}" ] ||
  { echo "FAIL: state does not record Reader after the rollback kept it (issue #9390)" >&2; exit 1; }
grep -qF "keeping created Reader (${READER_NAME}): Listed, whose other copy state keeps for the next deploy to delete, still uses it" <<<"${LRB_FLAT}" ||
  { echo "FAIL: the rollback did not say it keeps Reader for the listed copy (issue #9390)" >&2; exit 1; }
echo "    OK: Reader kept and recorded while ${LISTED_B} stays listed (rollback rc=${LRB_RC})"
grep -qF "not reversing the replacement of ReadRole: Reader, which this rollback keeps in state, still uses its new resource (${READ_ROLE}), which this reversal cannot keep, so it is left as the deploy made it" <<<"${LRB_FLAT}" ||
  { echo "FAIL: the rollback did not hold ReadRole while it keeps Reader (issue #9393)" >&2; exit 1; }
[ "$(aws iam get-role --role-name "${READ_ROLE}" --query Role.Path --output text 2>/dev/null)" = "/cdkd-9393/" ] ||
  { echo "FAIL: the rollback deleted the new ReadRole, which the kept Reader names (issue #9393)" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.ReadRole.properties.Path')" = "/cdkd-9393/" ] ||
  { echo "FAIL: state does not keep ReadRole on its new role (issue #9393)" >&2; exit 1; }
echo "    OK: ReadRole's new role kept in state while the kept Reader names it"

echo "==> Phase 10: empty the new bucket; the next deploy deletes it, then Reader, and puts ReadRole back"
aws s3 rm "s3://${LISTED_B}/keep.txt" --region "${REGION}" >/dev/null
env LISTED_PHASE=base node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --replace --yes
[ "$(aws iam get-role --role-name "${READ_ROLE}" --query Role.Path --output text)" = "/" ] ||
  { echo "FAIL: the next deploy did not put ReadRole back at path /" >&2; exit 1; }
assert_gone "the listed new bucket ${LISTED_B} survived the next deploy" aws s3api head-bucket --bucket "${LISTED_B}" --region "${REGION}"
assert_gone "Reader survived the next deploy" aws ssm get-parameter --name "${READER_NAME}" --region "${REGION}"
[ "$(state_json | jq '(.supersededResources // []) | length')" = "0" ] ||
  { echo "FAIL: state still lists a superseded copy after the next deploy" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.Reader // "<absent>"')" = "<absent>" ] ||
  { echo "FAIL: state still records Reader after the next deploy" >&2; exit 1; }

echo "==> Phase 11: Destroy + gone-probes"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "bucket ${LISTED_A} survived destroy" aws s3api head-bucket --bucket "${LISTED_A}" --region "${REGION}"
assert_gone "SSM parameter ${LISTED_BREAKER_NAME} exists" aws ssm get-parameter --name "${LISTED_BREAKER_NAME}" --region "${REGION}"
assert_gone "role ${READ_ROLE} survived destroy" aws iam get-role --role-name "${READ_ROLE}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

hold_reader_value() {
  aws ssm get-parameter --name "${HOLD_READER}" --region "${REGION}" --query Parameter.Value --output text
}

echo "==> Phase 12: #9401 -- deploy HoldRole at path / and HoldReader, which names its ARN"
env HOLD_PHASE=base node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
HOLD_OLD_ARN=$(aws iam get-role --role-name "${HOLD_ROLE}" --query Role.Arn --output text)
[ "$(aws iam get-role --role-name "${HOLD_ROLE}" --query Role.Path --output text)" = "/" ] ||
  { echo "FAIL: premise: HoldRole ${HOLD_ROLE} is not at path /" >&2; exit 1; }
[ "$(hold_reader_value)" = "${HOLD_OLD_ARN}" ] ||
  { echo "FAIL: premise: HoldReader does not name ${HOLD_OLD_ARN}" >&2; exit 1; }

echo "==> Phase 13: replace HoldRole deleting it first, move HoldReader onto it, and create HoldBucket, which names it, while HoldBreaker fails, under --no-rollback"
set +e
HFAIL_OUT=$(env HOLD_PHASE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --replace --yes 2>&1)
HFAIL_RC=$?
set -e
printf '%s\n' "${HFAIL_OUT}"
[ "${HFAIL_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 13 deploy succeeded; HoldBreaker was meant to fail it" >&2; exit 1; }
grep -q 'HoldBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter HoldBreaker' <<<"${HFAIL_OUT}" || {
  echo "FAIL: premise: the phase 13 deploy failed for another reason than HoldBreaker's refused value" >&2
  exit 1
}
HFAIL_FLAT=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${HFAIL_OUT}" | tr '\n' ' ' | tr -s ' ')
grep -qF -- "--replace is set — deleting old HoldRole (${HOLD_ROLE}) first..." <<<"${HFAIL_FLAT}" || {
  echo "FAIL: premise: HoldRole was not replaced deleting the old role first (wording drift?)" >&2
  exit 1
}
HOLD_NEW_ARN=$(aws iam get-role --role-name "${HOLD_ROLE}" --query Role.Arn --output text)
[ "$(aws iam get-role --role-name "${HOLD_ROLE}" --query Role.Path --output text)" = "/cdkd-9401/" ] ||
  { echo "FAIL: premise: the new HoldRole is not at path /cdkd-9401/" >&2; exit 1; }
[ "$(hold_reader_value)" = "${HOLD_NEW_ARN}" ] ||
  { echo "FAIL: premise: HoldReader was not moved onto ${HOLD_NEW_ARN} before the failure" >&2; exit 1; }
aws s3api head-bucket --bucket "${HOLD_BUCKET}" --region "${REGION}" >/dev/null ||
  { echo "FAIL: premise: HoldBucket ${HOLD_BUCKET} was not created" >&2; exit 1; }

echo "==> Phase 14: fill HoldBucket so the rollback cannot delete it"
printf 'keeps the bucket' | aws s3 cp - "s3://${HOLD_BUCKET}/keep.txt" --region "${REGION}" >/dev/null

echo "==> Phase 15: THE ARM -- cdkd rollback refuses HoldRole's reversal and holds HoldReader on the new role"
set +e
HRB_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
HRB_RC=$?
set -e
printf '%s\n' "${HRB_OUT}"
HRB_FLAT=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${HRB_OUT}" | tr '\n' ' ' | tr -s ' ')
[ "${HRB_RC}" -ne 0 ] || { echo "FAIL: premise: the rollback succeeded; HoldBucket's delete was meant to fail" >&2; exit 1; }
grep -qF "Not reversing the replacement of HoldRole: HoldBucket, whose copy stays after its rollback step failed" <<<"${HRB_FLAT}" ||
  { echo "FAIL: premise: the rollback did not refuse HoldRole's reversal for the kept HoldBucket (wording drift?)" >&2; exit 1; }
[ "$(aws iam get-role --role-name "${HOLD_ROLE}" --query Role.Path --output text)" = "/cdkd-9401/" ] ||
  { echo "FAIL: premise: the refused reversal changed HoldRole" >&2; exit 1; }
[ "$(hold_reader_value)" = "${HOLD_NEW_ARN}" ] ||
  { echo "FAIL: the rollback put HoldReader back onto ${HOLD_OLD_ARN}, the old HoldRole it never restored (issue #9401)" >&2; exit 1; }
grep -qF "Not reverting HoldReader: its configuration before the deploy names the copy of HoldRole from before it, and the reversal of HoldRole failed above" <<<"${HRB_FLAT}" ||
  { echo "FAIL: the rollback did not say it holds HoldReader (issue #9401)" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.HoldReader.properties.Value')" = "${HOLD_NEW_ARN}" ] ||
  { echo "FAIL: state does not keep HoldReader on the new role (issue #9401)" >&2; exit 1; }
echo "    OK: HoldReader held on the new role while HoldRole's reversal is refused (rollback rc=${HRB_RC})"

echo "==> Phase 15b: cdkd rollback --orphan HoldRole leaves HoldReader on the new role too (same role name, a new ARN)"
set +e
HOR_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --orphan HoldRole --force 2>&1)
HOR_RC=$?
set -e
printf '%s\n' "${HOR_OUT}"
HOR_FLAT=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${HOR_OUT}" | tr '\n' ' ' | tr -s ' ')
[ "${HOR_RC}" -ne 0 ] || { echo "FAIL: premise: the --orphan rollback succeeded; HoldBucket's delete was meant to fail again" >&2; exit 1; }
[ "$(hold_reader_value)" = "${HOLD_NEW_ARN}" ] ||
  { echo "FAIL: --orphan HoldRole put HoldReader back onto ${HOLD_OLD_ARN}, an ARN no role holds (issue #9401)" >&2; exit 1; }
grep -qF "Rollback: leaving HoldReader as the deploy left it: its configuration before the deploy names the copy of HoldRole from before it, and this rollback does not restore HoldRole" <<<"${HOR_FLAT}" ||
  { echo "FAIL: the --orphan rollback did not say it leaves HoldReader (issue #9401)" >&2; exit 1; }
echo "    OK: HoldReader left on the new role under --orphan HoldRole (rollback rc=${HOR_RC})"

echo "==> Phase 16: empty HoldBucket; re-running the rollback reverses HoldRole, then HoldReader"
aws s3 rm "s3://${HOLD_BUCKET}/keep.txt" --region "${REGION}" >/dev/null
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force ||
  { echo "FAIL: the re-run of the rollback did not converge once HoldBucket could be deleted (issue #9401)" >&2; exit 1; }
[ "$(aws iam get-role --role-name "${HOLD_ROLE}" --query Role.Path --output text)" = "/" ] ||
  { echo "FAIL: the re-run did not put HoldRole back at path /" >&2; exit 1; }
HOLD_BACK_ARN=$(aws iam get-role --role-name "${HOLD_ROLE}" --query Role.Arn --output text)
[ "$(hold_reader_value)" = "${HOLD_BACK_ARN}" ] ||
  { echo "FAIL: the re-run did not revert HoldReader onto the restored HoldRole (issue #9401)" >&2; exit 1; }
assert_gone "HoldBucket survived the re-run" aws s3api head-bucket --bucket "${HOLD_BUCKET}" --region "${REGION}"
echo "    OK: the re-run restored HoldRole and reverted HoldReader onto it"

echo "==> Phase 17: Destroy + gone-probes"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "role ${HOLD_ROLE} survived destroy" aws iam get-role --role-name "${HOLD_ROLE}"
assert_gone "SSM parameter ${HOLD_READER} survived destroy" aws ssm get-parameter --name "${HOLD_READER}" --region "${REGION}"
assert_gone "SSM parameter ${HOLD_BREAKER} exists" aws ssm get-parameter --name "${HOLD_BREAKER}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

journal_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - 2>/dev/null || true
}

echo "==> Phase 18: #9435 -- deploy StaleSub, which subscribes a queue to a topic"
env STALE_PHASE=base node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SUB_A=$(state_json | jq -r '.resources.StaleSub.physicalId')
[ "$(aws sns get-subscription-attributes --subscription-arn "${SUB_A}" --region "${REGION}" --query Attributes.RawMessageDelivery --output text)" = "false" ] ||
  { echo "FAIL: premise: StaleSub ${SUB_A} is not live with RawMessageDelivery false" >&2; exit 1; }

echo "==> Phase 19: set StaleSub's RawMessageDelivery in place while StaleBreaker fails, under --no-rollback"
set +e
SFAIL1_OUT=$(env STALE_PHASE=inplace node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes 2>&1)
SFAIL1_RC=$?
set -e
printf '%s\n' "${SFAIL1_OUT}"
[ "${SFAIL1_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 19 deploy succeeded; StaleBreaker was meant to fail it" >&2; exit 1; }
grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${SFAIL1_OUT}" ||
  { echo "FAIL: premise: the phase 19 deploy failed for another reason than StaleBreaker's refused value" >&2; exit 1; }
[ "$(journal_json | jq -r --arg a "${SUB_A}" '[.segments[-1].operations[]? | select(.logicalId == "StaleSub" and .changeType == "UPDATE" and .physicalId == $a and .previousState.physicalId == $a)] | length')" = "1" ] ||
  { echo "FAIL: premise: the journal does not hold StaleSub's in-place update of ${SUB_A}: $(journal_json | jq -c '[.segments[]?.operations[]? | select(.logicalId == "StaleSub")]')" >&2; exit 1; }

echo "==> Phase 20: add a FilterPolicy and its scope (re-created delete-first under a new ARN), create StaleReader naming it and rename StaleListed to name StaleReader, while StaleBreaker fails, under --no-rollback"
set +e
SFAIL2_OUT=$(env STALE_PHASE=replace node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --force-stateful-recreation --yes 2>&1)
SFAIL2_RC=$?
set -e
printf '%s\n' "${SFAIL2_OUT}"
[ "${SFAIL2_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 20 deploy succeeded; StaleBreaker was meant to fail it" >&2; exit 1; }
grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${SFAIL2_OUT}" ||
  { echo "FAIL: premise: the phase 20 deploy failed for another reason than StaleBreaker's refused value" >&2; exit 1; }
grep -qF "Old StaleListed (${STALE_A}) was not deleted: the deploy failed first" <<<"${SFAIL2_OUT}" ||
  { echo "FAIL: premise: StaleListed was not replaced with its old copy's delete deferred (wording drift?)" >&2; exit 1; }
SUB_B=$(state_json | jq -r '.resources.StaleSub.physicalId')
[ -n "${SUB_B}" ] && [ "${SUB_B}" != "${SUB_A}" ] ||
  { echo "FAIL: premise: StaleSub was not re-created under a new ARN (${SUB_B})" >&2; exit 1; }
assert_gone "premise: StaleSub's old subscription ${SUB_A} was not deleted first" \
  aws sns get-subscription-attributes --subscription-arn "${SUB_A}" --region "${REGION}"
[ "$(journal_json | jq '.segments | length')" = "2" ] ||
  { echo "FAIL: premise: the journal does not keep both failed deploys' segments" >&2; exit 1; }
[ "$(journal_json | jq -r --arg b "${SUB_B}" '[.segments[-1].operations[]? | select(.logicalId == "StaleSub" and .physicalId == $b and .oldDeletedBeforeCreate == true)] | length')" = "1" ] ||
  { echo "FAIL: premise: the newer segment does not journal StaleSub's delete-first re-create: $(journal_json | jq -c '[.segments[-1].operations[]? | select(.logicalId == "StaleSub")]')" >&2; exit 1; }
[ "$(aws ssm get-parameter --name "${STALE_READER}" --region "${REGION}" --query Parameter.Value --output text)" = "${SUB_B}" ] ||
  { echo "FAIL: premise: StaleReader does not name ${SUB_B}" >&2; exit 1; }

echo "==> Phase 21: delete the old bucket out of band, and fill the new one so the rollback cannot delete it"
aws s3api delete-bucket --bucket "${STALE_A}" --region "${REGION}"
assert_gone "premise: the old bucket ${STALE_A} is still there" aws s3api head-bucket --bucket "${STALE_A}" --region "${REGION}"
printf 'keeps the bucket' | aws s3 cp - "s3://${STALE_B}/keep.txt" --region "${REGION}" >/dev/null

echo "==> Phase 22: THE ARM -- cdkd rollback holds StaleSub's new copy; the older segment's in-place update skips it and the rollback finishes"
SUB_B_BEFORE=$(aws sns get-subscription-attributes --subscription-arn "${SUB_B}" --region "${REGION}" --query 'Attributes.[RawMessageDelivery, FilterPolicy, FilterPolicyScope]' --output json) ||
  { echo "FAIL: premise: the newer copy ${SUB_B} cannot be read before the rollback" >&2; exit 1; }
[ "$(jq -r '.[0]' <<<"${SUB_B_BEFORE}")" = "true" ] && [ "$(jq -r '.[1] // ""' <<<"${SUB_B_BEFORE}")" != "" ] ||
  { echo "FAIL: premise: the newer copy ${SUB_B} does not carry the failed deploy's settings: ${SUB_B_BEFORE}" >&2; exit 1; }
set +e
SRB_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
SRB_RC=$?
set -e
printf '%s\n' "${SRB_OUT}"
SRB_PLAIN=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${SRB_OUT}")
SRB_FLAT=$(tr '\n' ' ' <<<"${SRB_PLAIN}" | tr -s ' ')
grep -qF "not reversing the replacement of StaleSub: StaleReader," <<<"${SRB_FLAT}" ||
  { echo "FAIL: premise: the rollback did not hold StaleSub's new copy for the kept StaleReader (wording drift?)" >&2; exit 1; }
# One line carries both markers, so a reworded skip fails here rather than passing as absent.
grep -F "Rollback: Skipping StaleSub" <<<"${SRB_PLAIN}" | grep -qF "its record holds the copy a newer deploy made" ||
  { echo "FAIL: the older segment's in-place update of StaleSub did not skip the held newer copy (issue #9446)" >&2; exit 1; }
if grep -qF "Cannot revert the in-place update of StaleSub" <<<"${SRB_FLAT}"; then
  echo "FAIL: the older segment's in-place update refused the held copy and stopped the rollback (issue #9446)" >&2; exit 1
fi
[ "${SRB_RC}" -eq 2 ] && grep -qF "skipped/unrecoverable operation(s)" <<<"${SRB_FLAT}" &&
  ! grep -qF "failed operation(s)" <<<"${SRB_FLAT}" ||
  { echo "FAIL: cdkd rollback did not finish with its skips reported (rc=${SRB_RC})" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.StaleSub.physicalId')" = "${SUB_B}" ] ||
  { echo "FAIL: state does not record StaleSub as the newer copy ${SUB_B}: $(state_json | jq -r '.resources.StaleSub.physicalId') (issue #9435)" >&2; exit 1; }
SUB_B_AFTER=$(aws sns get-subscription-attributes --subscription-arn "${SUB_B}" --region "${REGION}" --query 'Attributes.[RawMessageDelivery, FilterPolicy, FilterPolicyScope]' --output json) ||
  { echo "FAIL: the newer copy ${SUB_B} is gone (issue #9435)" >&2; exit 1; }
[ "${SUB_B_AFTER}" = "${SUB_B_BEFORE}" ] ||
  { echo "FAIL: the newer copy ${SUB_B} was changed: ${SUB_B_BEFORE} -> ${SUB_B_AFTER} (issue #9446)" >&2; exit 1; }
assert_gone "the rollback journal ${JOURNAL_KEY} survived the finished rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "    OK: StaleSub stays recorded on its newer copy ${SUB_B}, live and unchanged; the rollback finished"

echo "==> Phase 23: empty the new bucket; the next deploy converges"
aws s3 rm "s3://${STALE_B}/keep.txt" --region "${REGION}" >/dev/null
env STALE_PHASE=base node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes
SUB_C=$(state_json | jq -r '.resources.StaleSub.physicalId')
[ "$(aws sns get-subscription-attributes --subscription-arn "${SUB_C}" --region "${REGION}" --query Attributes.RawMessageDelivery --output text)" = "false" ] ||
  { echo "FAIL: the next deploy did not converge StaleSub (${SUB_C})" >&2; exit 1; }
[ "${SUB_C}" = "${SUB_B}" ] || assert_gone "the newer copy ${SUB_B} survived the next deploy untracked" \
  aws sns get-subscription-attributes --subscription-arn "${SUB_B}" --region "${REGION}"
assert_gone "the listed new bucket ${STALE_B} survived the next deploy" aws s3api head-bucket --bucket "${STALE_B}" --region "${REGION}"
assert_gone "StaleReader survived the next deploy" aws ssm get-parameter --name "${STALE_READER}" --region "${REGION}"
[ "$(state_json | jq '(.supersededResources // []) | length')" = "0" ] ||
  { echo "FAIL: state still lists a superseded copy after the next deploy" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.StaleReader // "<absent>"')" = "<absent>" ] ||
  { echo "FAIL: state still records StaleReader after the next deploy" >&2; exit 1; }
assert_gone "the rollback journal ${JOURNAL_KEY} survived the successful deploy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"

echo "==> Phase 24: Destroy + gone-probes"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "subscription ${SUB_C} survived destroy" aws sns get-subscription-attributes --subscription-arn "${SUB_C}" --region "${REGION}"
assert_gone "topic ${STALE_NAME} survived destroy" aws sns get-topic-attributes --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${STALE_NAME}" --region "${REGION}"
assert_gone "queue ${STALE_NAME} survived destroy" aws sqs get-queue-url --queue-name "${STALE_NAME}" --region "${REGION}"
assert_gone "bucket ${STALE_A} survived destroy" aws s3api head-bucket --bucket "${STALE_A}" --region "${REGION}"
assert_gone "SSM parameter ${STALE_BREAKER} exists" aws ssm get-parameter --name "${STALE_BREAKER}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

echo "==> Phase 24a: #9446 -- deploy the topic, queue and StaleListed without StaleSub"
env STALE_PHASE=nosub node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(state_json | jq -r '.resources.StaleSub // "<absent>"')" = "<absent>" ] ||
  { echo "FAIL: premise: StaleSub is recorded before the arm creates it" >&2; exit 1; }

echo "==> Phase 24b: create StaleSub while StaleBreaker fails, under --no-rollback (the oldest segment: its CREATE)"
set +e
CFAIL1_OUT=$(env STALE_PHASE=create node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes 2>&1)
CFAIL1_RC=$?
set -e
printf '%s\n' "${CFAIL1_OUT}"
[ "${CFAIL1_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 24b deploy succeeded; StaleBreaker was meant to fail it" >&2; exit 1; }
grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${CFAIL1_OUT}" ||
  { echo "FAIL: premise: the phase 24b deploy failed for another reason than StaleBreaker's refused value" >&2; exit 1; }
CSUB_A=$(state_json | jq -r '.resources.StaleSub.physicalId')
[ "$(journal_json | jq -r --arg a "${CSUB_A}" '[.segments[-1].operations[]? | select(.logicalId == "StaleSub" and .changeType == "CREATE" and .physicalId == $a)] | length')" = "1" ] ||
  { echo "FAIL: premise: the journal does not hold StaleSub's CREATE of ${CSUB_A}: $(journal_json | jq -c '[.segments[]?.operations[]? | select(.logicalId == "StaleSub")]')" >&2; exit 1; }

echo "==> Phase 24c: change StaleSub's policy and scope (re-created delete-first) while StaleBreaker fails, under --no-rollback"
set +e
CFAIL2_OUT=$(env STALE_PHASE=filter node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes 2>&1)
CFAIL2_RC=$?
set -e
printf '%s\n' "${CFAIL2_OUT}"
[ "${CFAIL2_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 24c deploy succeeded; StaleBreaker was meant to fail it" >&2; exit 1; }
grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${CFAIL2_OUT}" ||
  { echo "FAIL: premise: the phase 24c deploy failed for another reason than StaleBreaker's refused value" >&2; exit 1; }
CSUB_C=$(state_json | jq -r '.resources.StaleSub.physicalId')
[ -n "${CSUB_C}" ] && [ "${CSUB_C}" != "${CSUB_A}" ] ||
  { echo "FAIL: premise: StaleSub was not re-created under a new ARN (${CSUB_C})" >&2; exit 1; }
[ "$(journal_json | jq -r --arg c "${CSUB_C}" '[.segments[-1].operations[]? | select(.logicalId == "StaleSub" and .physicalId == $c and .oldDeletedBeforeCreate == true)] | length')" = "1" ] ||
  { echo "FAIL: premise: the middle segment does not journal StaleSub's delete-first re-create: $(journal_json | jq -c '[.segments[-1].operations[]? | select(.logicalId == "StaleSub")]')" >&2; exit 1; }

echo "==> Phase 24d: put the first policy and scope back (re-created delete-first), create StaleReader naming it and rename StaleListed to name StaleReader, while StaleBreaker fails, under --no-rollback"
set +e
CFAIL3_OUT=$(env STALE_PHASE=back node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --force-stateful-recreation --yes 2>&1)
CFAIL3_RC=$?
set -e
printf '%s\n' "${CFAIL3_OUT}"
[ "${CFAIL3_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 24d deploy succeeded; StaleBreaker was meant to fail it" >&2; exit 1; }
grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${CFAIL3_OUT}" ||
  { echo "FAIL: premise: the phase 24d deploy failed for another reason than StaleBreaker's refused value" >&2; exit 1; }
grep -qF "Old StaleListed (${STALE_A}) was not deleted: the deploy failed first" <<<"${CFAIL3_OUT}" ||
  { echo "FAIL: premise: StaleListed was not replaced with its old copy's delete deferred (wording drift?)" >&2; exit 1; }
CSUB_B=$(state_json | jq -r '.resources.StaleSub.physicalId')
[ -n "${CSUB_B}" ] && [ "${CSUB_B}" != "${CSUB_C}" ] && [ "${CSUB_B}" != "${CSUB_A}" ] ||
  { echo "FAIL: premise: StaleSub was not re-created under a third ARN (${CSUB_B})" >&2; exit 1; }
[ "$(journal_json | jq '.segments | length')" = "3" ] ||
  { echo "FAIL: premise: the journal does not keep the three failed deploys' segments" >&2; exit 1; }
# The newest copy holds the very properties the oldest segment's CREATE recorded.
[ "$(journal_json | jq -c '.segments[0].operations[] | select(.logicalId == "StaleSub") | .properties')" = "$(state_json | jq -c '.resources.StaleSub.properties')" ] ||
  { echo "FAIL: premise: StaleSub's newest copy does not hold the CREATE's properties: $(state_json | jq -c '.resources.StaleSub.properties')" >&2; exit 1; }
[ "$(aws ssm get-parameter --name "${STALE_READER}" --region "${REGION}" --query Parameter.Value --output text)" = "${CSUB_B}" ] ||
  { echo "FAIL: premise: StaleReader does not name ${CSUB_B}" >&2; exit 1; }

echo "==> Phase 24e: delete the old bucket out of band, and fill the new one so the rollback cannot delete it"
aws s3api delete-bucket --bucket "${STALE_A}" --region "${REGION}"
assert_gone "premise: the old bucket ${STALE_A} is still there" aws s3api head-bucket --bucket "${STALE_A}" --region "${REGION}"
printf 'keeps the bucket' | aws s3 cp - "s3://${STALE_B}/keep.txt" --region "${REGION}" >/dev/null

echo "==> Phase 24f: THE ARM -- cdkd rollback holds StaleSub's newest copy; the older replacement and the oldest CREATE leave it live and recorded"
set +e
CRB_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
CRB_RC=$?
set -e
printf '%s\n' "${CRB_OUT}"
CRB_FLAT=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${CRB_OUT}" | tr '\n' ' ' | tr -s ' ')
grep -qF "not reversing the replacement of StaleSub: StaleReader," <<<"${CRB_FLAT}" ||
  { echo "FAIL: premise: the rollback did not hold StaleSub's newest copy for the kept StaleReader (wording drift?)" >&2; exit 1; }
CSUB_B_ATTRS=$(aws sns get-subscription-attributes --subscription-arn "${CSUB_B}" --region "${REGION}" --output json) ||
  { echo "FAIL: the oldest segment's CREATE deleted StaleSub's held newest copy ${CSUB_B} (issue #9446)" >&2; exit 1; }
[ "$(jq -r '.Attributes.FilterPolicyScope // ""' <<<"${CSUB_B_ATTRS}")" = "MessageAttributes" ] ||
  { echo "FAIL: the held newest copy ${CSUB_B} was changed: ${CSUB_B_ATTRS} (issue #9446)" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.StaleSub.physicalId // "<absent>"')" = "${CSUB_B}" ] ||
  { echo "FAIL: state does not record StaleSub as the held newest copy ${CSUB_B}: $(state_json | jq -r '.resources.StaleSub.physicalId // "<absent>"') (issue #9446)" >&2; exit 1; }
[ "$(grep -oF "Rollback: Skipping StaleSub — its record holds the copy a newer deploy made" <<<"${CRB_FLAT}" | wc -l | tr -d ' ')" = "2" ] ||
  { echo "FAIL: the older replacement and the oldest CREATE of StaleSub were not both skipped as a later attempt's copy (issue #9446)" >&2; exit 1; }
[ "${CRB_RC}" -eq 2 ] && grep -qF "skipped/unrecoverable operation(s)" <<<"${CRB_FLAT}" ||
  { echo "FAIL: cdkd rollback did not end with its skips reported (rc=${CRB_RC})" >&2; exit 1; }
echo "    OK: StaleSub's held newest copy ${CSUB_B} stays live and recorded through the older segments"

echo "==> Phase 24g: empty the new bucket; the next deploy converges and clears the journal"
aws s3 rm "s3://${STALE_B}/keep.txt" --region "${REGION}" >/dev/null
env STALE_PHASE=nosub node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes
assert_gone "StaleSub's newest copy ${CSUB_B} survived the deploy that removed it" \
  aws sns get-subscription-attributes --subscription-arn "${CSUB_B}" --region "${REGION}"
assert_gone "the listed new bucket ${STALE_B} survived the next deploy" aws s3api head-bucket --bucket "${STALE_B}" --region "${REGION}"
assert_gone "StaleReader survived the next deploy" aws ssm get-parameter --name "${STALE_READER}" --region "${REGION}"
assert_gone "the rollback journal ${JOURNAL_KEY} survived the successful deploy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"

echo "==> Phase 24h: Destroy + gone-probes"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
for sub in "${CSUB_A}" "${CSUB_C}" "${CSUB_B}"; do
  assert_gone "subscription ${sub} survived destroy" aws sns get-subscription-attributes --subscription-arn "${sub}" --region "${REGION}"
done
assert_gone "topic ${STALE_NAME} survived destroy" aws sns get-topic-attributes --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${STALE_NAME}" --region "${REGION}"
assert_gone "queue ${STALE_NAME} survived destroy" aws sqs get-queue-url --queue-name "${STALE_NAME}" --region "${REGION}"
assert_gone "bucket ${STALE_A} survived destroy" aws s3api head-bucket --bucket "${STALE_A}" --region "${REGION}"
assert_gone "SSM parameter ${STALE_BREAKER} exists" aws ssm get-parameter --name "${STALE_BREAKER}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

echo "==> Phase 24i: #9446 -- deploy without HeldTable, then create it under a fixed name while StaleBreaker fails, under --no-rollback (the older segment: its CREATE)"
env STALE_PHASE=nosub node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
set +e
TFAIL1_OUT=$(env STALE_PHASE=tcreate node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes 2>&1)
TFAIL1_RC=$?
set -e
printf '%s\n' "${TFAIL1_OUT}"
[ "${TFAIL1_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 24i deploy succeeded; StaleBreaker was meant to fail it" >&2; exit 1; }
grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${TFAIL1_OUT}" ||
  { echo "FAIL: premise: the phase 24i deploy failed for another reason than StaleBreaker's refused value" >&2; exit 1; }
[ "$(journal_json | jq -r --arg t "${HELD_TABLE}" '[.segments[-1].operations[]? | select(.logicalId == "HeldTable" and .changeType == "CREATE" and .physicalId == $t)] | length')" = "1" ] ||
  { echo "FAIL: premise: the journal does not hold HeldTable's CREATE of ${HELD_TABLE}" >&2; exit 1; }

echo "==> Phase 24i2: tag HeldTable (an in-place UPDATE) while StaleBreaker fails, under --no-rollback (a middle segment)"
set +e
TFAIL15_OUT=$(env STALE_PHASE=tupdate node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes 2>&1)
TFAIL15_RC=$?
set -e
printf '%s\n' "${TFAIL15_OUT}"
[ "${TFAIL15_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 24i2 deploy succeeded; StaleBreaker was meant to fail it" >&2; exit 1; }
grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${TFAIL15_OUT}" ||
  { echo "FAIL: premise: the phase 24i2 deploy failed for another reason than StaleBreaker's refused value" >&2; exit 1; }
[ "$(journal_json | jq -r --arg t "${HELD_TABLE}" '[.segments[-1].operations[]? | select(.logicalId == "HeldTable" and .changeType == "UPDATE" and .physicalId == $t and .previousState.physicalId == $t and (.wasReplaced // false) == false)] | length')" = "1" ] ||
  { echo "FAIL: premise: the middle segment does not journal HeldTable's in-place UPDATE: $(journal_json | jq -c '[.segments[-1].operations[]? | select(.logicalId == "HeldTable")]')" >&2; exit 1; }

echo "==> Phase 24j: change HeldTable's key (re-created delete-first under the same name), create StaleReader naming it and rename StaleListed to name StaleReader, while StaleBreaker fails, under --no-rollback"
set +e
TFAIL2_OUT=$(env STALE_PHASE=tsame node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --replace --force-stateful-recreation --yes 2>&1)
TFAIL2_RC=$?
set -e
printf '%s\n' "${TFAIL2_OUT}"
[ "${TFAIL2_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 24j deploy succeeded; StaleBreaker was meant to fail it" >&2; exit 1; }
grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${TFAIL2_OUT}" ||
  { echo "FAIL: premise: the phase 24j deploy failed for another reason than StaleBreaker's refused value" >&2; exit 1; }
grep -qF "Old StaleListed (${STALE_A}) was not deleted: the deploy failed first" <<<"${TFAIL2_OUT}" ||
  { echo "FAIL: premise: StaleListed was not replaced with its old copy's delete deferred (wording drift?)" >&2; exit 1; }
[ "$(journal_json | jq -r --arg t "${HELD_TABLE}" '[.segments[-1].operations[]? | select(.logicalId == "HeldTable" and .physicalId == $t and .previousState.physicalId == $t and .oldDeletedBeforeCreate == true)] | length')" = "1" ] ||
  { echo "FAIL: premise: the newer segment does not journal HeldTable's same-name delete-first re-create: $(journal_json | jq -c '[.segments[-1].operations[]? | select(.logicalId == "HeldTable")]')" >&2; exit 1; }
[ "$(aws dynamodb describe-table --table-name "${HELD_TABLE}" --region "${REGION}" --query 'Table.KeySchema[0].AttributeName' --output text)" = "b" ] ||
  { echo "FAIL: premise: HeldTable is not the newer copy keyed on b" >&2; exit 1; }
[ "$(aws ssm get-parameter --name "${STALE_READER}" --region "${REGION}" --query Parameter.Value --output text)" = "${HELD_TABLE}" ] ||
  { echo "FAIL: premise: StaleReader does not name ${HELD_TABLE}" >&2; exit 1; }

echo "==> Phase 24k: delete the old bucket out of band, and fill the new one so the rollback cannot delete it"
aws s3api delete-bucket --bucket "${STALE_A}" --region "${REGION}"
assert_gone "premise: the old bucket ${STALE_A} is still there" aws s3api head-bucket --bucket "${STALE_A}" --region "${REGION}"
printf 'keeps the bucket' | aws s3 cp - "s3://${STALE_B}/keep.txt" --region "${REGION}" >/dev/null

echo "==> Phase 24l: THE ARM -- cdkd rollback holds HeldTable's newer copy; the older CREATE of the same name leaves it live and recorded"
set +e
TRB_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
TRB_RC=$?
set -e
printf '%s\n' "${TRB_OUT}"
TRB_FLAT=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${TRB_OUT}" | tr '\n' ' ' | tr -s ' ')
grep -qF "not reversing the replacement of HeldTable: StaleReader," <<<"${TRB_FLAT}" ||
  { echo "FAIL: premise: the rollback did not hold HeldTable's newer copy for the kept StaleReader (wording drift?)" >&2; exit 1; }
HELD_SEEN=$(aws dynamodb describe-table --table-name "${HELD_TABLE}" --region "${REGION}" --query '[Table.TableStatus, Table.KeySchema[0].AttributeName]' --output text 2>&1 | tr -s '\t ' ' ' || true)
[ "${HELD_SEEN}" = "ACTIVE b" ] ||
  { echo "FAIL: the older segment's CREATE deleted or replaced HeldTable's held newer copy under the same name: ${HELD_SEEN} (issue #9446)" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.HeldTable.physicalId // "<absent>"')" = "${HELD_TABLE}" ] ||
  { echo "FAIL: state does not record HeldTable as the held newer copy (issue #9446)" >&2; exit 1; }
# The middle in-place UPDATE and the oldest CREATE each skip the held copy; neither stops the run.
[ "$(grep -oF "Rollback: Skipping HeldTable — its record holds the copy a newer deploy made" <<<"${TRB_FLAT}" | wc -l | tr -d ' ')" -ge 2 ] ||
  { echo "FAIL: the older in-place UPDATE and CREATE of HeldTable were not both skipped as a newer deploy's copy (issue #9446)" >&2; exit 1; }
if grep -qF "Cannot revert the in-place update of HeldTable" <<<"${TRB_FLAT}"; then
  echo "FAIL: the older in-place UPDATE of HeldTable refused the held copy and stopped the rollback (issue #9446)" >&2; exit 1
fi
[ "${TRB_RC}" -eq 2 ] && grep -qF "skipped/unrecoverable operation(s)" <<<"${TRB_FLAT}" ||
  { echo "FAIL: cdkd rollback did not end with its skips reported (rc=${TRB_RC})" >&2; exit 1; }
assert_gone "the rollback journal ${JOURNAL_KEY} survived the finished rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "    OK: HeldTable's held newer copy stays live and recorded; the rollback finished"

echo "==> Phase 24m: empty the new bucket; the next deploy removes HeldTable and StaleReader"
aws s3 rm "s3://${STALE_B}/keep.txt" --region "${REGION}" >/dev/null
env STALE_PHASE=nosub node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes
assert_gone "HeldTable survived the deploy that removed it" aws dynamodb describe-table --table-name "${HELD_TABLE}" --region "${REGION}"
assert_gone "the listed new bucket ${STALE_B} survived the next deploy" aws s3api head-bucket --bucket "${STALE_B}" --region "${REGION}"
assert_gone "StaleReader survived the next deploy" aws ssm get-parameter --name "${STALE_READER}" --region "${REGION}"

echo "==> Phase 24n: Destroy + gone-probes"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "topic ${STALE_NAME} survived destroy" aws sns get-topic-attributes --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${STALE_NAME}" --region "${REGION}"
assert_gone "queue ${STALE_NAME} survived destroy" aws sqs get-queue-url --queue-name "${STALE_NAME}" --region "${REGION}"
assert_gone "bucket ${STALE_A} survived destroy" aws s3api head-bucket --bucket "${STALE_A}" --region "${REGION}"
assert_gone "SSM parameter ${STALE_BREAKER} exists" aws ssm get-parameter --name "${STALE_BREAKER}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

echo "==> Phase 25: #9400 -- deploy the Listed bucket again"
env LISTED_PHASE=base node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(aws iam get-role --role-name "${READ_ROLE}" --query Role.Path --output text)" = "/" ] ||
  { echo "FAIL: premise: ReadRole ${READ_ROLE} is not at path /" >&2; exit 1; }

echo "==> Phase 26: the OLDER segment -- replace ReadRole deleting it first while ListedBreaker fails, under --no-rollback"
set +e
OLDER_OUT=$(env LISTED_PHASE=older node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --replace --yes 2>&1)
OLDER_RC=$?
set -e
printf '%s\n' "${OLDER_OUT}"
[ "${OLDER_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 26 deploy succeeded; ListedBreaker was meant to fail it" >&2; exit 1; }
grep -q 'ListedBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter ListedBreaker' <<<"${OLDER_OUT}" || {
  echo "FAIL: premise: the phase 26 deploy failed for another reason than ListedBreaker's refused value" >&2
  exit 1
}
OLDER_FLAT=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${OLDER_OUT}" | tr '\n' ' ' | tr -s ' ')
grep -qF -- "--replace is set — deleting old ReadRole (${READ_ROLE}) first..." <<<"${OLDER_FLAT}" || {
  echo "FAIL: premise: ReadRole was not replaced deleting the old role first (wording drift?)" >&2
  exit 1
}
[ "$(aws iam get-role --role-name "${READ_ROLE}" --query Role.Path --output text)" = "/cdkd-9393/" ] ||
  { echo "FAIL: premise: the new ReadRole is not at path /cdkd-9393/" >&2; exit 1; }
[ "$(journal_json | jq '.segments | length')" = "1" ] ||
  { echo "FAIL: premise: the journal does not hold one segment after phase 26: $(journal_json | jq -c '[.segments[].operations[].logicalId]')" >&2; exit 1; }

echo "==> Phase 27: the NEWER segment -- rename Listed and create Reader, which names the new ReadRole, while ListedBreaker fails"
set +e
NEWER_OUT=$(env LISTED_PHASE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --force-stateful-recreation --replace --yes 2>&1)
NEWER_RC=$?
set -e
printf '%s\n' "${NEWER_OUT}"
[ "${NEWER_RC}" -ne 0 ] || { echo "FAIL: premise: the phase 27 deploy succeeded; ListedBreaker was meant to fail it" >&2; exit 1; }
grep -qF "Old Listed (${LISTED_A}) was not deleted: the deploy failed first" <<<"${NEWER_OUT}" || {
  echo "FAIL: premise: Listed was not replaced with its old copy's delete deferred (wording drift?)" >&2
  exit 1
}
[ "$(state_json | jq -c '.resources.Reader.dependencies')" = '["ReadRole"]' ] ||
  { echo "FAIL: premise: Reader's record does not name ReadRole: $(state_json | jq -c '.resources.Reader.dependencies')" >&2; exit 1; }
[ "$(journal_json | jq -c '[.segments[] | [.operations[].logicalId] | sort]')" = '[["ReadRole"],["Listed","Reader"]]' ] ||
  { echo "FAIL: premise: ReadRole's reversal and Reader are not in two segments: $(journal_json | jq -c '[.segments[] | [.operations[].logicalId]]')" >&2; exit 1; }

echo "==> Phase 28: delete the old bucket out of band, and fill the new one so the rollback cannot delete it"
aws s3api delete-bucket --bucket "${LISTED_A}" --region "${REGION}"
assert_gone "premise: the old bucket ${LISTED_A} is still there" aws s3api head-bucket --bucket "${LISTED_A}" --region "${REGION}"
printf 'keeps the bucket' | aws s3 cp - "s3://${LISTED_B}/keep.txt" --region "${REGION}" >/dev/null

echo "==> Phase 29: THE ARM -- cdkd rollback replays the newer segment, keeps Reader, then refuses the older segment before it runs"
set +e
SRB_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
SRB_RC=$?
set -e
printf '%s\n' "${SRB_OUT}"
SRB_FLAT=$(sed 's/\x1b\[[0-9;]*m//g' <<<"${SRB_OUT}" | tr '\n' ' ' | tr -s ' ')
grep -qF "keeping created Reader (${READER_NAME}): Listed, whose other copy state keeps for the next deploy to delete, still uses it" <<<"${SRB_FLAT}" ||
  { echo "FAIL: premise: the newer segment's replay did not keep Reader for the listed copy (rc=${SRB_RC})" >&2; exit 1; }
grep -qF "Not rolling back this journal segment: Reader, which a newer deploy wrote and its rollback left in state, depends on ReadRole, which this segment's rollback would change" <<<"${SRB_FLAT}" ||
  { echo "FAIL: the older segment was not refused although the kept Reader names ReadRole (issue #9400)" >&2; exit 1; }
if grep -qF -- "deleting old ReadRole" <<<"${SRB_FLAT}" || grep -qF "Reversing replacement of ReadRole" <<<"${SRB_FLAT}"; then
  echo "FAIL: the refused segment still acted on ReadRole (issue #9400)" >&2
  exit 1
fi
[ "$(aws iam get-role --role-name "${READ_ROLE}" --query Role.Path --output text 2>/dev/null)" = "/cdkd-9393/" ] ||
  { echo "FAIL: the rollback deleted the new ReadRole, which the kept Reader names (issue #9400)" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.ReadRole.properties.Path')" = "/cdkd-9393/" ] ||
  { echo "FAIL: state does not keep ReadRole on its new role (issue #9400)" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.Reader.physicalId // "<absent>"')" = "${READER_NAME}" ] ||
  { echo "FAIL: state does not record Reader after the rollback kept it (issue #9400)" >&2; exit 1; }
AWS_CLI_AUTO_PROMPT=off AWS_PAGER= aws ssm get-parameter --name "${READER_NAME}" --region "${REGION}" >/dev/null 2>&1 ||
  { echo "FAIL: the rollback deleted Reader, which the listed ${LISTED_B} still names (issue #9400)" >&2; exit 1; }
# The refusal is a failure: exit 2, the newer segment popped, the refused older one kept.
[ "${SRB_RC}" -eq 2 ] || { echo "FAIL: cdkd rollback exited ${SRB_RC}, expected 2 (a failed operation)" >&2; exit 1; }
[ "$(journal_json | jq -c '[.segments[] | [.operations[].logicalId] | sort]')" = '[["ReadRole"]]' ] ||
  { echo "FAIL: the journal does not keep only the refused older segment: $(journal_json | jq -c '[.segments[]?.operations[]?.logicalId]')" >&2; exit 1; }
echo "    OK: the older segment refused before it ran; ReadRole and Reader kept, journal kept (rollback rc=${SRB_RC})"

echo "==> Phase 30: empty the new bucket; the next deploy deletes it, then Reader, puts ReadRole back and clears the journal"
aws s3 rm "s3://${LISTED_B}/keep.txt" --region "${REGION}" >/dev/null
env LISTED_PHASE=base node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --replace --yes
[ "$(aws iam get-role --role-name "${READ_ROLE}" --query Role.Path --output text)" = "/" ] ||
  { echo "FAIL: the next deploy did not put ReadRole back at path /" >&2; exit 1; }
assert_gone "the listed new bucket ${LISTED_B} survived the next deploy" aws s3api head-bucket --bucket "${LISTED_B}" --region "${REGION}"
assert_gone "Reader survived the next deploy" aws ssm get-parameter --name "${READER_NAME}" --region "${REGION}"
[ "$(state_json | jq '(.supersededResources // []) | length')" = "0" ] ||
  { echo "FAIL: state still lists a superseded copy after the next deploy" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.Reader // "<absent>"')" = "<absent>" ] ||
  { echo "FAIL: state still records Reader after the next deploy" >&2; exit 1; }
assert_gone "the rollback journal survived the deploy that converged the stack" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/rollback-journal.json"

echo "==> Phase 31: Destroy + gone-probes"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "bucket ${LISTED_A} survived destroy" aws s3api head-bucket --bucket "${LISTED_A}" --region "${REGION}"
assert_gone "SSM parameter ${LISTED_BREAKER_NAME} exists" aws ssm get-parameter --name "${LISTED_BREAKER_NAME}" --region "${REGION}"
assert_gone "role ${READ_ROLE} survived destroy" aws iam get-role --role-name "${READ_ROLE}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

flat() { sed 's/\x1b\[[0-9;]*m//g' <<<"$1" | tr '\n' ' ' | tr -s ' '; }

# #9741: StaleSub created in one failed deploy, then re-created delete-first under a new ARN in a
# second; the rollback's reversal re-creates the first copy under a third ARN and links it.
stale_create_then_filter() { # <label>; sets CSUB_A, CSUB_C
  env STALE_PHASE=nosub node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  set +e
  local out rc
  out=$(env STALE_PHASE=create node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes 2>&1)
  rc=$?
  set -e
  printf '%s\n' "${out}"
  [ "${rc}" -ne 0 ] && grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${out}" ||
    { echo "FAIL: $1: premise: the create deploy did not fail on StaleBreaker (rc=${rc})" >&2; exit 1; }
  CSUB_A=$(state_json | jq -r '.resources.StaleSub.physicalId')
  set +e
  out=$(env STALE_PHASE=filter node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes 2>&1)
  rc=$?
  set -e
  printf '%s\n' "${out}"
  [ "${rc}" -ne 0 ] && grep -q 'StaleBreaker: ParameterPatternMismatchException\|Failed to create SSM parameter StaleBreaker' <<<"${out}" ||
    { echo "FAIL: $1: premise: the filter deploy did not fail on StaleBreaker (rc=${rc})" >&2; exit 1; }
  CSUB_C=$(state_json | jq -r '.resources.StaleSub.physicalId')
  [ -n "${CSUB_C}" ] && [ "${CSUB_C}" != "${CSUB_A}" ] ||
    { echo "FAIL: $1: premise: StaleSub was not re-created under a new ARN (${CSUB_C})" >&2; exit 1; }
  [ "$(journal_json | jq -r --arg c "${CSUB_C}" '[.segments[-1].operations[]? | select(.logicalId == "StaleSub" and .physicalId == $c and .oldDeletedBeforeCreate == true)] | length')" = "1" ] ||
    { echo "FAIL: $1: premise: the newer segment does not journal StaleSub's delete-first re-create" >&2; exit 1; }
  [ "$(journal_json | jq '.journalVersion')" = "1" ] ||
    { echo "FAIL: $1: premise: the journal holds a token before any rollback ran" >&2; exit 1; }
}

link_to() { # <from>: the journal's proven link of StaleSub leaving <from>, as "to token"
  journal_json | jq -r --arg a "$1" '[.segments[] | .provenCopies.StaleSub[$a]? | select(. != null) | "\(.to) \(.token)"] | join(",")'
}

sub_or_gone() { # <arn>: the subscription's RawMessageDelivery, or GONE
  if gone_probe aws sns get-subscription-attributes --subscription-arn "$1" --region "${REGION}"; then
    echo GONE
  else
    aws sns get-subscription-attributes --subscription-arn "$1" --region "${REGION}" \
      --query Attributes.RawMessageDelivery --output text
  fi
}

stale_converge_and_destroy() { # <label> <arn>...
  local label="$1" arn
  shift
  env STALE_PHASE=nosub node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  assert_gone "${label}: the journal survived the converging deploy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  for arn in "$@"; do
    assert_gone "${label}: subscription ${arn} survived destroy" \
      aws sns get-subscription-attributes --subscription-arn "${arn}" --region "${REGION}"
  done
  assert_gone "${label}: topic ${STALE_NAME} survived destroy" aws sns get-topic-attributes --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${STALE_NAME}" --region "${REGION}"
  assert_gone "${label}: queue ${STALE_NAME} survived destroy" aws sqs get-queue-url --queue-name "${STALE_NAME}" --region "${REGION}"
  assert_gone "${label}: SSM parameter ${STALE_BREAKER} exists" aws ssm get-parameter --name "${STALE_BREAKER}" --region "${REGION}"
  assert_gone "${label}: state file ${STATE_KEY} still exists after destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  echo "    OK: ${label}: destroyed clean"
}

echo "==> Phase 32: #9741 -- a reused id: the reversal re-creates StaleSub, the pop lands unacknowledged"
stale_create_then_filter "phase 32"
set +e
RA_OUT=$(env NODE_OPTIONS="--import=${FAULT}" CDKD_TEST_S3_FAULT=pop-ack-lost CDKD_TEST_S3_FAULT_SEGMENTS_BELOW=2 \
  node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
RA_RC=$?
set -e
printf '%s\n' "${RA_OUT}"
[ "${RA_RC}" -ne 0 ] || { echo "FAIL: phase 32: the rollback exited 0 though its pop was answered 403" >&2; exit 1; }
grep -qF "[s3-write-fault] rollback-journal.json PUT with 1 segment(s) lands; answering 403" <<<"${RA_OUT}" ||
  { echo "FAIL: phase 32: premise: the fault never fired (the pop never ran?)" >&2; exit 1; }
[ "$(journal_json | jq '.segments | length')" = "1" ] && [ "$(journal_json | jq '.journalVersion')" = "2" ] ||
  { echo "FAIL: phase 32: the journal is not the popped one at version 2" >&2; exit 1; }
CSUB_R=$(state_json | jq -r '.resources.StaleSub.physicalId')
[ "${CSUB_R}" != "${CSUB_A}" ] && [ "${CSUB_R}" != "${CSUB_C}" ] ||
  { echo "FAIL: phase 32: premise: StaleSub's record is not a re-created copy (${CSUB_R})" >&2; exit 1; }
[ "$(state_json | jq -r '.version')" = "20" ] && [ "$(state_json | jq -r '.resources.StaleSub.incarnation.id // ""')" = "${CSUB_R}" ] ||
  { echo "FAIL: phase 32: state is not v20 with StaleSub's incarnation bound to ${CSUB_R}" >&2; exit 1; }
[ "$(link_to "${CSUB_A}")" = "${CSUB_R} $(state_json | jq -r '.resources.StaleSub.incarnation.token')" ] ||
  { echo "FAIL: phase 32: the journal does not link ${CSUB_A} to ${CSUB_R} with the record's token: $(link_to "${CSUB_A}")" >&2; exit 1; }
[ "$(sub_or_gone "${CSUB_R}")" = "false" ] || { echo "FAIL: phase 32: the re-created copy ${CSUB_R} is not live as before" >&2; exit 1; }
[ "$(sub_or_gone "${CSUB_C}")" = "GONE" ] || { echo "FAIL: phase 32: the failed deploy's copy ${CSUB_C} survived the reversal" >&2; exit 1; }
echo "    OK: StaleSub re-created as ${CSUB_R}, linked and recorded with its token; the pop landed"

echo "==> Phase 33: a later writer's record of the same id, without the token"
aws sns set-subscription-attributes --subscription-arn "${CSUB_R}" --attribute-name RawMessageDelivery \
  --attribute-value true --region "${REGION}"
# Stands in for a later writer: a forward deploy writes its record without a token.
state_json | jq '(del(.resources.StaleSub.incarnation)) | .version = .minReaderVersion | del(.minReaderVersion)' |
  aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json >/dev/null
[ "$(state_json | jq '[.. | objects | select(has("incarnation"))] | length')" = "0" ] ||
  { echo "FAIL: phase 33: the later writer's record still holds a token" >&2; exit 1; }

echo "==> Phase 34: THE ARM -- cdkd rollback leaves the reused id: the older CREATE skips it with a warning"
set +e
RB2_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
RB2_RC=$?
set -e
printf '%s\n' "${RB2_OUT}"
RB2_FLAT=$(flat "${RB2_OUT}")
if grep -qF "nothing proves the id still names that copy" <<<"${RB2_FLAT}" && ! grep -qF "Rollback: Skipping StaleSub — its record holds" <<<"${RB2_FLAT}"; then
  echo "FAIL: phase 34: the skip's wording drifted" >&2; exit 1
fi
grep -qF "Rollback: Skipping StaleSub — its record holds" <<<"${RB2_FLAT}" && grep -qF "nothing proves the id still names that copy" <<<"${RB2_FLAT}" ||
  { echo "FAIL: phase 34: the older CREATE did not skip the reused id with a warning (issue #9741)" >&2; exit 1; }
[ "$(sub_or_gone "${CSUB_R}")" = "true" ] ||
  { echo "FAIL: phase 34: the rollback deleted or changed the reused ${CSUB_R} (issue #9741)" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.StaleSub.physicalId // "<absent>"')" = "${CSUB_R}" ] ||
  { echo "FAIL: phase 34: state no longer records the reused ${CSUB_R}" >&2; exit 1; }
[ "${RB2_RC}" -eq 2 ] && grep -qF "skipped/unrecoverable operation(s)" <<<"${RB2_FLAT}" ||
  { echo "FAIL: phase 34: cdkd rollback did not end with its skip reported (rc=${RB2_RC})" >&2; exit 1; }
assert_gone "phase 34: the journal survived the finished rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
[ "$(state_json | jq -r '.version')" -lt 20 ] || { echo "FAIL: phase 34: state is still v20" >&2; exit 1; }
echo "    OK: the reused ${CSUB_R} is live, unchanged and recorded; the rollback skipped it"

echo "==> Phase 35: converge, destroy, gone-probes"
stale_converge_and_destroy "phase 35" "${CSUB_A}" "${CSUB_C}" "${CSUB_R}"

echo "==> Phase 36: #9741 -- the evidence PUT lands, the state save after it is refused"
stale_create_then_filter "phase 36"
set +e
EV_OUT=$(env NODE_OPTIONS="--import=${FAULT}" CDKD_TEST_S3_FAULT=state-after-evidence \
  node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
EV_RC=$?
set -e
printf '%s\n' "${EV_OUT}"
[ "${EV_RC}" -ne 0 ] || { echo "FAIL: phase 36: the rollback exited 0 though its state save was refused" >&2; exit 1; }
grep -qF "[s3-write-fault] refusing state.json PUT (state-after-evidence)" <<<"${EV_OUT}" ||
  { echo "FAIL: phase 36: premise: the fault never fired (no evidence PUT?)" >&2; exit 1; }
EV_LINK=$(link_to "${CSUB_A}")
CSUB_E="${EV_LINK%% *}"
[ -n "${CSUB_E}" ] && [ "${CSUB_E}" != "${CSUB_A}" ] && [ "${CSUB_E}" != "${CSUB_C}" ] ||
  { echo "FAIL: phase 36: the journal does not link ${CSUB_A} to a re-created copy: '${EV_LINK}'" >&2; exit 1; }
[ "$(state_json | jq -r '.resources.StaleSub.physicalId')" != "${CSUB_E}" ] &&
  [ "$(state_json | jq '[.. | objects | select(has("incarnation"))] | length')" = "0" ] &&
  [ "$(state_json | jq -r '.version')" -lt 20 ] ||
  { echo "FAIL: phase 36: premise: the state save holding ${CSUB_E} landed" >&2; exit 1; }
echo "    OK: the link to ${CSUB_E} is journaled; the record holds neither it nor a token"

echo "==> Phase 37: THE ARM -- the re-run leaves no copy it does not record"
set +e
EV2_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
EV2_RC=$?
set -e
printf '%s\n' "${EV2_OUT}"
EV2_SUB=$(state_json | jq -r '.resources.StaleSub.physicalId // ""')
for arn in "${CSUB_C}" "${CSUB_E}"; do
  if [ "${arn}" != "${EV2_SUB}" ] && [ "$(sub_or_gone "${arn}")" != "GONE" ]; then
    echo "FAIL: phase 37: ${arn} is live but StaleSub records '${EV2_SUB}' (rollback rc=${EV2_RC}; issue #9741)" >&2; exit 1
  fi
done
echo "    OK: every copy the runs made is gone or recorded (rollback rc=${EV2_RC}, StaleSub '${EV2_SUB}')"

echo "==> Phase 38: converge, destroy, gone-probes"
stale_converge_and_destroy "phase 38" "${CSUB_A}" "${CSUB_C}" "${CSUB_E}"

echo "[verify] PASS — rollback-deferred-old-gone (cdkd rollback re-creates a deleted old role before its readers; keeps what a listed copy reads, and what that reads; holds a reader of a replacement whose reversal is refused; an older in-place update on a held newer copy is refused and its journal kept; an older segment keeps what a record a newer one left reads; a reused id without its re-create token is skipped, and a lost state save after the evidence leaves no untracked copy)"
