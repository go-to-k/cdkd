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
. ../revert-identity.sh
. ../cr-log-groups.sh

unset CDKD_TEST_OBSERVER CDKD_TEST_REFRESH
# S3 Tables can reserve a deleted name beyond the end of the preceding run.
export CDKD_TEST_TABLE_SUFFIX="-$(openssl rand -hex 4)"

STACK="CdkdUpdateDeletedOutsideExample"
OBSERVER_STACK="CdkdDeletedObserverExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
OBSERVER_PREFIX="cdkd/${OBSERVER_STACK}/${REGION}"
CHILD_KEY="cdkd/${OBSERVER_STACK}~Source/${REGION}/state.json"
CHILD_GROUP="/apps/${OBSERVER_STACK}"
FROM_CHILD="/cdkd-integ/${OBSERVER_STACK}/from-child"
SHARED_ZONE="/cdkd-integ/${OBSERVER_STACK}/shared-zone"
ADDRESS_READER="/cdkd-integ/${OBSERVER_STACK}/address"
GUARDRAIL_READER="/cdkd-integ/${OBSERVER_STACK}/guardrail"
RELEASE_READER="/cdkd-integ/${OBSERVER_STACK}/release"
OBSERVER_STARTED=false
GROUP_NAME="/apps/${STACK}"
ARN_REFERENCE_NAME="/cdkd-integ/${STACK}/arn"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local state url
  if [ -n "${STATE_BUCKET:-}" ]; then
    state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)"
    if [ -n "${state}" ]; then
      for url in $(printf '%s' "${state}" | jq -r '.resources[]? | select(.resourceType == "AWS::SQS::Queue") | .physicalId // empty' 2>/dev/null); do
        aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      for name in $(printf '%s' "${state}" | jq -r '.resources[]? | select(.resourceType == "AWS::SSM::Parameter") | .physicalId // empty' 2>/dev/null); do
        aws ssm delete-parameter --name "${name}" --region "${REGION}" >/dev/null 2>&1 || true
      done
    fi
  fi
  if [ -x "${LOCAL_DIST}" ] || [ -f "${LOCAL_DIST}" ]; then
    if [ "${OBSERVER_STARTED}" = true ]; then
      CDKD_TEST_OBSERVER=true node "${LOCAL_DIST}" destroy "${OBSERVER_STACK}" \
        --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >/dev/null 2>&1
      sweep_stack_lambda_log_groups "${OBSERVER_STACK}" "${REGION}"
    fi
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws kinesis delete-stream --stream-name "${STACK}-stream" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3tables delete-table-bucket --region "${REGION}" --table-bucket-arn \
    "arn:aws:s3tables:${REGION}:$(aws sts get-caller-identity --query Account --output text):bucket/cdkdupdatedeletedoutsideexample-$(aws sts get-caller-identity --query Account --output text)${CDKD_TEST_TABLE_SUFFIX}" \
    >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "/cdkd-integ/${STACK}/pointer" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${ARN_REFERENCE_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-log-group --log-group-name "${GROUP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  case "${STACK}" in
    CdkdUpdateDeletedOutside?*)
      for url in $(aws sqs list-queues --queue-name-prefix "${STACK}-" --region "${REGION}" \
        --query 'QueueUrls[]' --output text 2>/dev/null); do
        [ "${url}" = "None" ] && continue
        aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' is outside CdkdUpdateDeletedOutside?*" >&2
      ;;
  esac
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1 || true
  fi
  (cd "$(dirname "${LOG_DIR}")" && rm -rf "${LOG_DIR##*/}")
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
LOG_DIR="$(mktemp -d)"

state_field() { # usage: state_field <logicalId> <jq path under the record>
  local state
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  printf '%s' "${state}" | jq -r --arg l "$1" ".resources[\$l]${2} // empty"
}

queue_attr() { # usage: queue_attr <url> <attribute>
  aws sqs get-queue-attributes --queue-url "$1" --attribute-names "$2" --region "${REGION}" \
    --query "Attributes.$2" --output text
}

group_field() {
  local groups
  groups="$(aws logs describe-log-groups --log-group-name-prefix "${GROUP_NAME}" \
    --region "${REGION}" --output json)" || return 1
  jq -r --arg name "${GROUP_NAME}" --arg field "$1" \
    '.logGroups[] | select(.logGroupName == $name) | .[$field]' <<<"${groups}"
}

arn_reference_value() {
  aws ssm get-parameter --name "${ARN_REFERENCE_NAME}" --region "${REGION}" \
    --query Parameter.Value --output text
}

check_log_group_reference() {
  local arn live_arn retention value
  arn="$(state_field Group '.attributes.Arn')"
  live_arn="$(group_field arn)"
  retention="$(group_field retentionInDays)"
  value="$(arn_reference_value)"
  if [ -z "${arn}" ] || [ "${live_arn}" != "${arn}" ] || [ "${retention}" != 3 ]; then
    echo "FAIL: Group does not match the recorded ARN and three-day retention" >&2
    exit 1
  fi
  if [ "$(state_field ArnReference '.attributes.Value')" != "${arn}" ] || [ "${value}" != "${arn}" ]; then
    echo "FAIL: ArnReference does not hold Group's ARN in both state and AWS" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy Target and Survivor"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

TARGET_URL="$(state_field Target '.physicalId')"
SURVIVOR_URL="$(state_field Survivor '.physicalId')"
READER_URL="$(state_field Reader '.physicalId')"
POINTER_NAME="$(state_field Pointer '.physicalId')"
if [ -z "${TARGET_URL}" ] || [ -z "${SURVIVOR_URL}" ] || [ -z "${READER_URL}" ] || [ -z "${POINTER_NAME}" ]; then
  echo "FAIL: no recorded physicalId for Target ('${TARGET_URL}'), Survivor ('${SURVIVOR_URL}'), Reader ('${READER_URL}') or Pointer ('${POINTER_NAME}')" >&2
  exit 1
fi
pointer_value() {
  aws ssm get-parameter --name "${POINTER_NAME}" --region "${REGION}" --query Parameter.Value --output text
}
if [ "$(pointer_value)" != "${TARGET_URL}" ]; then
  echo "FAIL: Pointer does not hold Target's queue URL" >&2
  exit 1
fi
if [ "$(state_field Pointer '.dependencies | index("Target") // empty')" = "" ]; then
  echo "FAIL (#8655): Pointer's record lists no dependency on Target" >&2
  exit 1
fi
TARGET_ARN="$(queue_attr "${TARGET_URL}" QueueArn)"
READER_REDRIVE="$(queue_attr "${READER_URL}" RedrivePolicy)"
if [[ "${READER_REDRIVE}" != *"\"${TARGET_ARN}\""* ]]; then
  echo "FAIL: Reader's dead-letter queue is not Target (${TARGET_ARN})" >&2
  exit 1
fi
if [ "$(queue_attr "${TARGET_URL}" VisibilityTimeout)" != "30" ]; then
  echo "FAIL: Target's baseline VisibilityTimeout is not 30" >&2
  exit 1
fi
check_log_group_reference
GROUP_CREATED="$(group_field creationTime)"
if ! [[ "${GROUP_CREATED}" =~ ^[0-9]+$ ]]; then
  echo "FAIL: Group has no creation timestamp" >&2
  exit 1
fi
echo "    OK: Target ${TARGET_URL##*/} and Survivor ${SURVIVOR_URL##*/} deployed"

echo "==> Phase 2: clear Reader's RedrivePolicy, then delete Target out of band"
aws sqs set-queue-attributes --queue-url "${READER_URL}" --attributes '{"RedrivePolicy":""}' \
  --region "${REGION}"
aws ssm put-parameter --name "${POINTER_NAME}" --value "changed-out-of-band" --overwrite \
  --region "${REGION}" >/dev/null
aws sqs delete-queue --queue-url "${TARGET_URL}" --region "${REGION}"
aws logs delete-log-group --log-group-name "${GROUP_NAME}" --region "${REGION}"
aws ssm put-parameter --name "${ARN_REFERENCE_NAME}" --value manual --overwrite \
  --region "${REGION}" >/dev/null
# A deleted SQS queue can keep answering for up to 60s.
GONE=""
for i in $(seq 1 12); do
  if gone_probe aws sqs get-queue-attributes --queue-url "${TARGET_URL}" \
    --attribute-names QueueArn --region "${REGION}"; then
    GONE=yes
    break
  fi
  echo "    poll ${i}: Target still answers"
  sleep 10
done
if [ -z "${GONE}" ]; then
  echo "FAIL: Target still answers 120s after delete-queue" >&2
  exit 1
fi
echo "    OK: SQS reports Target gone"
LIVE_GROUP_ARN="$(group_field arn)"
if [ -n "${LIVE_GROUP_ARN}" ]; then
  echo "FAIL: Group still exists after delete-log-group" >&2
  exit 1
fi

check_refused_revert() {
  local log="$1" rc=0
  shift
  revert_identity_snapshot "${log}.before" "${STACK}" Reader Pointer ArnReference
  node "${LOCAL_DIST}" drift "$@" --revert --yes \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${log}" 2>&1 || rc=$?
  revert_identity_verify "${log}.before" "${log}.after" 3 "${log}" expect-refusal
  cat "${log}"
  if [ "${rc}" -ne 2 ]; then
    echo "FAIL (#8655): drift --revert exited ${rc}, expected 2" >&2
    exit 1
  fi
  if ! grep -qF 'Target (AWS::SQS::Queue): NOT reverted' "${log}"; then
    echo "FAIL: drift --revert did not refuse Target as deleted" >&2
    exit 1
  fi
  if ! grep -qF 'Reader (AWS::SQS::Queue): refused to revert — its revert would send the id of Target (AWS::SQS::Queue)' "${log}"; then
    echo "FAIL (#8655): Reader's revert naming the deleted Target was not refused by name" >&2
    exit 1
  fi
  if grep -qF 'Dead letter target does not exist' "${log}"; then
    echo "FAIL (#8655): Reader's revert reached SQS with the deleted Target's ARN" >&2
    exit 1
  fi
  if grep -qF 'to retry' "${log}"; then
    echo "FAIL (#8655): drift --revert still advises a retry that cannot succeed while Target is gone" >&2
    exit 1
  fi
  READER_REDRIVE="$(queue_attr "${READER_URL}" RedrivePolicy)"
  if [ "${READER_REDRIVE}" != "None" ] && [ -n "${READER_REDRIVE}" ]; then
    echo "FAIL (#8655): Reader's RedrivePolicy changed in AWS: '${READER_REDRIVE}'" >&2
    exit 1
  fi
  if ! grep -qF 'Pointer (AWS::SSM::Parameter): refused to revert — its revert would send the id of Target (AWS::SQS::Queue)' "${log}"; then
    echo "FAIL (#8655): Pointer's revert, which would send the deleted Target's queue URL, was not refused by name" >&2
    exit 1
  fi
  if [ "$(pointer_value)" != "changed-out-of-band" ]; then
    echo "FAIL (#8655): Pointer's value changed in AWS" >&2
    exit 1
  fi
  if ! grep -qF 'Group (AWS::Logs::LogGroup): NOT reverted' "${log}"; then
    echo "FAIL: drift --revert did not refuse Group as deleted" >&2
    exit 1
  fi
  if ! grep -qF 'ArnReference (AWS::SSM::Parameter): refused to revert — its revert would send the id of Group (AWS::Logs::LogGroup)' "${log}"; then
    echo "FAIL: ArnReference's revert was not refused naming the deleted Group" >&2
    exit 1
  fi
  if [ "$(arn_reference_value)" != manual ]; then
    echo "FAIL: ArnReference's manual value changed in AWS" >&2
    exit 1
  fi
  echo "    OK: reverts refused by name and drifted values unchanged"
}

echo "==> Phase 2b: drift --revert with Target and Group deleted"
check_refused_revert "${LOG_DIR}/phase2b.log" "${STACK}"

echo "==> Phase 2c: repeat drift --revert with a second stack"
for key in state.json lock.json rollback-journal.json; do
  assert_gone "observer already has ${key}" aws s3api head-object \
    --bucket "${STATE_BUCKET}" --key "${OBSERVER_PREFIX}/${key}"
done
assert_gone "child state already exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}"
OBSERVER_STARTED=true
CDKD_TEST_OBSERVER=true env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${OBSERVER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
# Refresh the instance after the association so it records the address too.
CDKD_TEST_OBSERVER=true CDKD_TEST_REFRESH=true node "${LOCAL_DIST}" deploy "${OBSERVER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
OBSERVER_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${OBSERVER_PREFIX}/state.json" -)"
OBSERVER_BUCKET="$(jq -er '.resources.ObserverBucket.physicalId | select(type == "string" and length > 0)' <<<"${OBSERVER_STATE}")"
aws s3api head-bucket --bucket "${OBSERVER_BUCKET}" --region "${REGION}" >/dev/null
address_value() {
  aws ssm get-parameter --name "${ADDRESS_READER}" --region "${REGION}" --query Parameter.Value --output text
}
ALLOCATION="$(jq -er '.resources.Address.attributes.AllocationId | select(test("^eipalloc-[0-9a-f]+$"))' <<<"${OBSERVER_STATE}")"
PUBLIC_IP="$(jq -er '.resources.Address.attributes.PublicIp | select(length > 0)' <<<"${OBSERVER_STATE}")"
if [ "$(address_value)" != "${PUBLIC_IP}" ] ||
  [ "$(jq -er '.resources.Instance.attributes.PublicIp' <<<"${OBSERVER_STATE}")" != "${PUBLIC_IP}" ]; then
  echo "FAIL: the instance and parameter did not record the assigned Elastic IP" >&2
  exit 1
fi
ASSOCIATION="$(aws ec2 describe-addresses --allocation-ids "${ALLOCATION}" --region "${REGION}" --output json |
  jq -er --arg instance "$(jq -er '.resources.Instance.physicalId' <<<"${OBSERVER_STATE}")" \
    '.Addresses[] | select(.InstanceId == $instance) | .AssociationId | select(startswith("eipassoc-"))')"
aws ec2 disassociate-address --association-id "${ASSOCIATION}" --region "${REGION}"
aws ec2 release-address --allocation-id "${ALLOCATION}" --region "${REGION}"
aws ssm put-parameter --name "${ADDRESS_READER}" --value manual --overwrite --region "${REGION}" >/dev/null
revert_identity_snapshot "${LOG_DIR}/address.before" "${OBSERVER_STACK}" AddressReader
CDKD_TEST_OBSERVER=true check_refused_revert "${LOG_DIR}/phase2c.log" "${STACK}" "${OBSERVER_STACK}"
revert_identity_verify "${LOG_DIR}/address.before" "${LOG_DIR}/address.after" 1 "${LOG_DIR}/phase2c.log" expect-refusal
if ! grep -qF 'AddressReader (AWS::SSM::Parameter): refused to revert — its revert would send the id of Address (AWS::EC2::EIP)' "${LOG_DIR}/phase2c.log" ||
  [ "$(address_value)" != manual ]; then
  echo "FAIL: a saved PublicIp allowed a revert to a released Elastic IP" >&2
  exit 1
fi
if ! grep -qF "${OBSERVER_STACK} (${REGION}): " "${LOG_DIR}/phase2c.log"; then
  echo "FAIL: drift did not report on the observer stack" >&2
  exit 1
fi

echo "==> Phase 2d: drift --revert with a deleted nested output source"
child_value() {
  aws ssm get-parameter --name "${FROM_CHILD}" --region "${REGION}" --query Parameter.Value --output text
}
child_arn() {
  aws logs describe-log-groups --log-group-name-prefix "${CHILD_GROUP}" --region "${REGION}" --output json |
    jq -r --arg name "${CHILD_GROUP}" '.logGroups[] | select(.logGroupName == $name) | .arn'
}
CHILD_ARN="$(child_arn)"
if ! jq -e --arg arn "${CHILD_ARN}" '.resources.Lookup | .attributes.Arn == $arn and .physicalId == $arn' <<<"${OBSERVER_STATE}" >/dev/null; then
  echo "FAIL: the custom resource did not return the group ARN in its response" >&2
  exit 1
fi
if [ -z "${CHILD_ARN}" ] || [ "$(child_value)" != "log=${CHILD_ARN}" ] ||
  ! jq -e --arg arn "${CHILD_ARN}" 'any(.resources.Source.attributes | to_entries[];
    (.key | startswith("Outputs.")) and .value == $arn)' <<<"${OBSERVER_STATE}" >/dev/null; then
  echo "FAIL: the child output did not carry the log group ARN to the parent" >&2
  exit 1
fi
zone_value() {
  aws ssm get-parameter --name "${SHARED_ZONE}" --region "${REGION}" --query Parameter.Value --output text
}
FIRST_SUBNET="$(jq -er '.resources.First.physicalId | select(startswith("subnet-"))' <<<"${OBSERVER_STATE}")"
VPC_ID="$(jq -er '.resources.Network.physicalId | select(startswith("vpc-"))' <<<"${OBSERVER_STATE}")"
ZONE_ID="$(jq -er '.resources.First.attributes.AvailabilityZoneId | select(length > 0)' <<<"${OBSERVER_STATE}")"
INSTANCE_ID="$(jq -er '.resources.Instance.physicalId | select(test("^i-[0-9a-f]+$"))' <<<"${OBSERVER_STATE}")"
ZONE="$(jq -er '.resources.Second.attributes.AvailabilityZone | select(length > 0)' <<<"${OBSERVER_STATE}")"
SHARED_VALUE="${ZONE_ID}/${ZONE}/${VPC_ID}"
if [ "$(zone_value)" != "${SHARED_VALUE}" ] ||
  [ "$(jq -er '.resources.Second.attributes.AvailabilityZoneId' <<<"${OBSERVER_STATE}")" != "${ZONE_ID}" ]; then
  echo "FAIL: the instance, subnets and parameter disagree on the shared zone or VPC" >&2
  exit 1
fi
aws ec2 terminate-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" >/dev/null
aws ec2 delete-subnet --subnet-id "${FIRST_SUBNET}" --region "${REGION}"
aws ec2 wait instance-terminated --instance-ids "${INSTANCE_ID}" --region "${REGION}"
release_value() {
  aws ssm get-parameter --name "${RELEASE_READER}" --region "${REGION}" --query Parameter.Value --output text
}
RELEASE="$(jq -er '.resources.Release.attributes.Version | select(test("^[1-9][0-9]*$"))' <<<"${OBSERVER_STATE}")"
HANDLER="$(jq -er '.resources.LookupHandler.physicalId | select(length > 0)' <<<"${OBSERVER_STATE}")"
if [ "$(release_value)" != "${RELEASE}" ] ||
  ! jq -e --arg v "${RELEASE}" '.resources | .PeerRelease.attributes.Version == $v and
    .PeerRelease.physicalId != .Release.physicalId and .Release.physicalId == (.LookupHandler.attributes.Arn + ":" + $v)' \
    <<<"${OBSERVER_STATE}" >/dev/null; then
  echo "FAIL: expected matching version numbers on two distinct functions" >&2
  exit 1
fi
aws lambda delete-function --function-name "${HANDLER}" --qualifier "${RELEASE}" --region "${REGION}"
aws ssm put-parameter --name "${RELEASE_READER}" --value manual --overwrite --region "${REGION}" >/dev/null
guardrail_value() {
  aws ssm get-parameter --name "${GUARDRAIL_READER}" --region "${REGION}" --query Parameter.Value --output text
}
GUARDRAIL_ID="$(jq -er '.resources.Guardrail.attributes.GuardrailId | select(test("^[a-z0-9]+$"))' <<<"${OBSERVER_STATE}")"
VERSION="$(jq -er '.resources.GuardrailVersion.attributes.Version | select(test("^[1-9][0-9]*$"))' <<<"${OBSERVER_STATE}")"
if [ "$(guardrail_value)" != "${GUARDRAIL_ID}" ] ||
  [ "$(jq -er '.resources.GuardrailVersion.physicalId' <<<"${OBSERVER_STATE}")" != "${GUARDRAIL_ID}|${VERSION}" ]; then
  echo "FAIL: expected the guardrail ID in both the parameter and the version key" >&2
  exit 1
fi
aws bedrock delete-guardrail --guardrail-identifier "${GUARDRAIL_ID}" --guardrail-version "${VERSION}" --region "${REGION}"
aws ssm put-parameter --name "${GUARDRAIL_READER}" --value manual --overwrite --region "${REGION}" >/dev/null
test "$(guardrail_value)" = manual
aws ssm put-parameter --name "${SHARED_ZONE}" --value manual --overwrite --region "${REGION}" >/dev/null
test "$(zone_value)" = manual
aws logs delete-log-group --log-group-name "${CHILD_GROUP}" --region "${REGION}"
aws ssm put-parameter --name "${FROM_CHILD}" --value manual --overwrite --region "${REGION}" >/dev/null
CHILD_LOG="${LOG_DIR}/phase2d.log"
revert_identity_snapshot "${CHILD_LOG}.before" "${OBSERVER_STACK}" FromChild SharedZone GuardrailReader AddressReader ReleaseReader
RC=0
CDKD_TEST_OBSERVER=true node "${LOCAL_DIST}" drift "${OBSERVER_STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${CHILD_LOG}" 2>&1 || RC=$?
cat "${CHILD_LOG}"
revert_identity_verify "${CHILD_LOG}.before" "${CHILD_LOG}.after" 5 "${CHILD_LOG}" expect-refusal
if ! grep -qF 'ReleaseReader (AWS::SSM::Parameter): refused to revert — its revert would send the id of Release (AWS::Lambda::Version)' "${CHILD_LOG}" ||
  [ "$(release_value)" != manual ]; then
  echo "FAIL: another function's version allowed a revert to the deleted version" >&2
  exit 1
fi
if ! grep -qF 'GuardrailVersion (AWS::Bedrock::GuardrailVersion): NOT reverted' "${CHILD_LOG}" ||
  [ "$(guardrail_value)" != "${GUARDRAIL_ID}" ]; then
  echo "FAIL: deleting a version prevented restoration of the surviving guardrail ID" >&2
  exit 1
fi
if [ "${RC}" -ne 2 ] || ! grep -qF 'FromChild (AWS::SSM::Parameter): refused to revert — its revert would send the id of ChildGroup (AWS::Logs::LogGroup)' "${CHILD_LOG}" ||
  [ "$(child_value)" != manual ]; then
  echo "FAIL: a forwarded ARN allowed a revert to the deleted ChildGroup" >&2
  exit 1
fi
if ! grep -qF 'First (AWS::EC2::Subnet): NOT reverted' "${CHILD_LOG}" ||
  ! grep -qF 'Instance (AWS::EC2::Instance): NOT reverted' "${CHILD_LOG}" ||
  [ "$(zone_value)" != "${SHARED_VALUE}" ]; then
  echo "FAIL: the independent revert did not restore the surviving subnet's shared zone and VPC" >&2
  exit 1
fi
CDKD_TEST_OBSERVER=true node "${LOCAL_DIST}" destroy "${OBSERVER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
sweep_stack_lambda_log_groups "${OBSERVER_STACK}" "${REGION}"
assert_gone "observer VPC survived destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "zone parameter survived destroy" aws ssm get-parameter --name "${SHARED_ZONE}" --region "${REGION}"
assert_gone "address parameter survived destroy" aws ssm get-parameter --name "${ADDRESS_READER}" --region "${REGION}"
assert_gone "guardrail parameter survived destroy" aws ssm get-parameter --name "${GUARDRAIL_READER}" --region "${REGION}"
assert_gone "release parameter survived destroy" aws ssm get-parameter --name "${RELEASE_READER}" --region "${REGION}"
assert_gone "guardrail survived destroy" aws bedrock get-guardrail --guardrail-identifier "${GUARDRAIL_ID}" --region "${REGION}"
assert_gone "observer state survived destroy" aws s3api head-object \
  --bucket "${STATE_BUCKET}" --key "${OBSERVER_PREFIX}/state.json"
assert_gone "observer bucket survived destroy" aws s3api head-bucket \
  --bucket "${OBSERVER_BUCKET}" --region "${REGION}"
assert_gone "child state survived destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}"
assert_gone "parent parameter survived destroy" aws ssm get-parameter --name "${FROM_CHILD}" --region "${REGION}"
REMAINING_CHILD_ARN="$(child_arn)"
if [ -n "${REMAINING_CHILD_ARN}" ]; then
  echo "FAIL: ChildGroup survived destroy" >&2
  exit 1
fi
OBSERVER_STARTED=false

echo "==> Phase 3: redeploy with Target's VisibilityTimeout 30 -> 60 (CDKD_TEST_UPDATE=update)"
DEPLOY_LOG="${LOG_DIR}/phase3.log"
set +e
CDKD_TEST_UPDATE=update node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_LOG}" 2>&1
RC=$?
set -e
cat "${DEPLOY_LOG}"
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: the update of the deleted Target exited 0" >&2
  exit 1
fi
if ! grep -qE 'Failed to update Target' "${DEPLOY_LOG}"; then
  echo "FAIL: the deploy did not fail on Target's update (rc=${RC}); see the log above" >&2
  exit 1
fi
if ! grep -qF 'Target (AWS::SQS::Queue): AWS reports this resource no longer exists (deleted outside cdkd)' "${DEPLOY_LOG}"; then
  echo "FAIL (#6106): Target's update failed but the deploy did not name it as deleted outside cdkd" >&2
  exit 1
fi
if ! grep -qF 'remove it from the CDK app and deploy, then restore it and deploy again' "${DEPLOY_LOG}"; then
  echo "FAIL (#6106): the deleted-outside note carries no recovery remedy" >&2
  exit 1
fi
if grep -qF -- '--revert-failed' "${DEPLOY_LOG}"; then
  echo "FAIL (#6106): the deploy still points at 'cdkd rollback --revert-failed', which cannot revert a deleted resource" >&2
  exit 1
fi
assert_gone "(#6106) ${JOURNAL_KEY} was kept for an op no rollback can revert" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
if [ "$(state_field Survivor '.physicalId')" != "${SURVIVOR_URL}" ]; then
  echo "FAIL: Survivor's record changed in the failed deploy" >&2
  exit 1
fi
queue_attr "${SURVIVOR_URL}" QueueArn >/dev/null
echo "    OK: Target named as deleted outside cdkd with the remedy, no --revert-failed, no journal, Survivor intact"

echo "==> Phase 4: deploy with Target removed (CDKD_TEST_UPDATE=removed)"
CDKD_TEST_UPDATE=removed node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ -n "$(state_field Target '.physicalId')" ]; then
  echo "FAIL: Target's record survived the deploy that removed it from the app" >&2
  exit 1
fi
REMOVED_GROUP_ID="$(state_field Group '.physicalId')"
REMOVED_REFERENCE_ID="$(state_field ArnReference '.physicalId')"
if [ -n "${REMOVED_GROUP_ID}${REMOVED_REFERENCE_ID}" ]; then
  echo "FAIL: the records of Group and ArnReference survived the deploy that removed them" >&2
  exit 1
fi
assert_gone "ArnReference survived the deploy that removed it" \
  aws ssm get-parameter --name "${ARN_REFERENCE_NAME}" --region "${REGION}"
echo "    OK: Target's record dropped"

echo "==> Phase 5: deploy with Target restored (CDKD_TEST_UPDATE=update)"
CDKD_TEST_UPDATE=update node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
NEW_TARGET_URL="$(state_field Target '.physicalId')"
if [ -z "${NEW_TARGET_URL}" ] || [ "${NEW_TARGET_URL}" = "${TARGET_URL}" ]; then
  echo "FAIL: Target was not re-created under a new URL (got '${NEW_TARGET_URL}')" >&2
  exit 1
fi
NEW_VT="$(queue_attr "${NEW_TARGET_URL}" VisibilityTimeout)"
if [ "${NEW_VT}" != "60" ]; then
  echo "FAIL: the re-created Target reads VisibilityTimeout '${NEW_VT}', expected 60" >&2
  exit 1
fi
echo "    OK: Target re-created as ${NEW_TARGET_URL##*/} with VisibilityTimeout 60"
NEW_TARGET_ARN="$(queue_attr "${NEW_TARGET_URL}" QueueArn)"
READER_REDRIVE="$(queue_attr "${READER_URL}" RedrivePolicy)"
if [[ "${READER_REDRIVE}" != *"\"${NEW_TARGET_ARN}\""* ]]; then
  echo "FAIL (#8655): after the remedy, Reader's dead-letter queue is not the new Target" >&2
  exit 1
fi
echo "    OK: Reader's dead-letter queue is the new Target"
if [ "$(pointer_value)" != "${NEW_TARGET_URL}" ]; then
  echo "FAIL (#8655): after the remedy, Pointer does not hold the new Target's queue URL" >&2
  exit 1
fi
echo "    OK: Pointer holds the new Target's queue URL"
check_log_group_reference
NEW_GROUP_CREATED="$(group_field creationTime)"
if ! [[ "${NEW_GROUP_CREATED}" =~ ^[0-9]+$ ]] || [ "${NEW_GROUP_CREATED}" -le "${GROUP_CREATED}" ]; then
  echo "FAIL: Group was not re-created after the remedy" >&2
  exit 1
fi

echo "==> Phase 5b: delete Stream and Bucket out of band, then update each (#9318)"
STREAM_NAME="$(state_field Stream '.physicalId')"
BUCKET_ARN="$(state_field Bucket '.physicalId')"
if [ -z "${STREAM_NAME}" ] || [[ "${BUCKET_ARN}" != arn:*:bucket/* ]]; then
  echo "FAIL: no recorded physicalId for Stream ('${STREAM_NAME}') or Bucket ('${BUCKET_ARN}')" >&2
  exit 1
fi
aws kinesis delete-stream --stream-name "${STREAM_NAME}" --region "${REGION}"
aws s3tables delete-table-bucket --table-bucket-arn "${BUCKET_ARN}" --region "${REGION}"
aws kinesis wait stream-not-exists --stream-name "${STREAM_NAME}" --region "${REGION}"
assert_gone "Bucket still answers after delete-table-bucket" \
  aws s3tables get-table-bucket --table-bucket-arn "${BUCKET_ARN}" --region "${REGION}"
check_marked_update() { # usage: check_marked_update <log> <rc> <seconds> <logicalId> <type>
  cat "$1"
  if [ "$2" -eq 0 ] || ! grep -qF "Failed to update $4" "$1"; then
    echo "FAIL: the deploy did not fail on $4's update (rc=$2)" >&2
    exit 1
  fi
  if ! grep -qF "$4 ($5): AWS reports this resource no longer exists (deleted outside cdkd)" "$1"; then
    echo "FAIL (#9318): $4 was not named as deleted outside cdkd" >&2
    exit 1
  fi
  if grep -qE 'to settle before reverting|re-creating|--revert-failed' "$1"; then
    echo "FAIL (#9318): the rollback waited for, re-created or offered to revert the deleted $4" >&2
    exit 1
  fi
  if [ "$3" -gt 240 ]; then
    echo "FAIL (#9318): the failed deploy of $4 took $3s" >&2
    exit 1
  fi
}
START=$(date +%s)
set +e
CDKD_TEST_UPDATE=update,stream node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --resource-timeout AWS::Kinesis::Stream=5m >"${LOG_DIR}/phase5b-stream.log" 2>&1
RC=$?
set -e
check_marked_update "${LOG_DIR}/phase5b-stream.log" "${RC}" $(($(date +%s) - START)) Stream AWS::Kinesis::Stream
START=$(date +%s)
set +e
CDKD_TEST_UPDATE=update,bucket node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --resource-timeout AWS::S3Tables::TableBucket=5m >"${LOG_DIR}/phase5b-bucket.log" 2>&1
RC=$?
set -e
check_marked_update "${LOG_DIR}/phase5b-bucket.log" "${RC}" $(($(date +%s) - START)) Bucket AWS::S3Tables::TableBucket
assert_gone "(#9318) the rollback re-created the deleted Stream" \
  aws kinesis describe-stream-summary --stream-name "${STREAM_NAME}" --region "${REGION}"
assert_gone "(#9318) the rollback re-created the deleted Bucket" \
  aws s3tables get-table-bucket --table-bucket-arn "${BUCKET_ARN}" --region "${REGION}"
echo "    OK: both named as deleted outside cdkd, no wait, neither re-created"
CDKD_TEST_UPDATE=update,marked-removed node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ -n "$(state_field Stream '.physicalId')$(state_field Bucket '.physicalId')" ]; then
  echo "FAIL: the records of Stream and Bucket survived the deploy that removed them" >&2
  exit 1
fi
echo "    OK: removing both from the app drops their records"

echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

for url in "${NEW_TARGET_URL}" "${SURVIVOR_URL}" "${READER_URL}"; do
  assert_gone "queue ${url##*/} still exists after destroy" aws sqs get-queue-url --queue-name "${url##*/}" --region "${REGION}"
done
echo "    OK: every queue is gone"
assert_gone "parameter ${POINTER_NAME} still exists after destroy" aws ssm get-parameter --name "${POINTER_NAME}" --region "${REGION}"
assert_gone "ArnReference still exists after destroy" \
  aws ssm get-parameter --name "${ARN_REFERENCE_NAME}" --region "${REGION}"
LIVE_GROUP_ARN="$(group_field arn)"
if [ -n "${LIVE_GROUP_ARN}" ]; then
  echo "FAIL: Group still exists after destroy" >&2
  exit 1
fi
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

trap - EXIT INT TERM
(cd "$(dirname "${LOG_DIR}")" && rm -rf "${LOG_DIR##*/}")

echo "[verify] PASS — a failed update of a resource deleted outside cdkd names it with the remedy, keeps no --revert-failed record, and the remedy converges"
