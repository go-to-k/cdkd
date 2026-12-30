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

STACK="CdkdCcGetattReadbackExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
AP_NAME="cdkd-ccgar-ap"
AP_NAME_RENAMED="cdkd-ccgar-ap2"
PIPE_NAME="cdkd-ccgar-pipe"
RG_NAME="cdkd-ccgar-rg"
INPUT_NAME="cdkd-ccgar-input"
BUS_NAME="cdkd-ccgar-bus"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
LOCAL_DIST="${PWD}/../../../dist/cli.js"
UNREAD_STACK="CdkdCcGetattUnreadExample"
UNREAD_STATE_KEY="cdkd/${UNREAD_STACK}/${REGION}/state.json"
REG_NAME="cdkd-ccgar-reg"
READER_PARAM="/cdkd-ccgar/registry-name"
NOREAD_ROLE="cdkd-ccgar-no-read"

# A deleted input or group stays listed as DELETED for a while.
input_ids() {
  aws medialive list-inputs --region "${REGION}" --output json |
    jq -r --arg n "${INPUT_NAME}" '.Inputs[] | select(.Name == $n and .State != "DELETED" and .State != "DELETING") | .Id'
}
input_group_ids() {
  aws medialive list-input-security-groups --region "${REGION}" --output json |
    jq -r '.InputSecurityGroups[] | select(.Tags["cdkd-integ"] == "cc-getatt-readback" and .State != "DELETED") | .Id'
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${UNREAD_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${READER_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws schemas delete-registry --registry-name "${REG_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws iam delete-role-policy --role-name "${NOREAD_ROLE}" --policy-name no-read >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${NOREAD_ROLE}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${UNREAD_STACK}/${REGION}/" --recursive >/dev/null 2>&1 || true
  fi
  aws events remove-permission --event-bus-name "${BUS_NAME}" --remove-all-permissions --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-event-bus --name "${BUS_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  local id
  for id in $(input_ids); do
    aws medialive delete-input --input-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for id in $(input_group_ids); do
    aws medialive delete-input-security-group --input-security-group-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws pipes delete-pipe --name "${PIPE_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3control delete-access-point --account-id "${ACCOUNT_ID}" \
    --name "${AP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3control delete-access-point --account-id "${ACCOUNT_ID}" \
    --name "${AP_NAME_RENAMED}" --region "${REGION}" >/dev/null 2>&1 || true
  aws resource-groups delete-group --group-name "${RG_NAME}" \
    --region "${REGION}" >/dev/null 2>&1 || true
  for BUCKET in $(aws s3api list-buckets \
      --query "Buckets[?starts_with(Name, 'cdkdccgetattreadbackexample-bucket')].Name" \
      --output text 2>/dev/null); do
    aws s3 rb "s3://${BUCKET}" --force >/dev/null 2>&1 || true
  done
  # Safety: under `set +eu` an empty STACK would delete every queue in the account. Skip the
  # sweep, do not exit.
  case "${STACK}" in
    Cdkd?*)
      for QURL in $(aws sqs list-queues --queue-name-prefix "${STACK}" --region "${REGION}" \
          --query 'QueueUrls[]' --output text 2>/dev/null); do
        aws sqs delete-queue --queue-url "${QURL}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "    WARN: teardown sweep refused a stack scope outside Cdkd*: '${STACK:-<empty>}'" >&2
      ;;
  esac
  for ROLE in $(aws iam list-roles \
      --query "Roles[?starts_with(RoleName, '${STACK}-PipeRole')].RoleName" \
      --output text 2>/dev/null); do
    for INLINE in $(aws iam list-role-policies --role-name "${ROLE}" \
        --query 'PolicyNames[]' --output text 2>/dev/null); do
      aws iam delete-role-policy --role-name "${ROLE}" --policy-name "${INLINE}" >/dev/null 2>&1 || true
    done
    aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy access point + pipe + resource group"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

output_value() {
  echo "${STATE}" | jq -r --arg k "$1" \
    '[.outputs // {} | to_entries[] | select(.key | startswith($k)) | .value] | first // ""'
}

PIPE_ARN_OUT=$(output_value PipeArn)
PIPE_ARN_REAL=$(aws pipes describe-pipe --name "${PIPE_NAME}" --region "${REGION}" \
  --query 'Arn' --output text)
echo "    PipeArn output: ${PIPE_ARN_OUT} (real: ${PIPE_ARN_REAL})"
if [ -z "${PIPE_ARN_REAL}" ] || [ "${PIPE_ARN_REAL}" = "None" ]; then
  echo "FAIL: could not read the real pipe ARN from AWS" >&2; exit 1
fi
if [ "${PIPE_ARN_OUT}" != "${PIPE_ARN_REAL}" ]; then
  echo "FAIL: Fn::GetAtt(Pipe, 'Arn') resolved to '${PIPE_ARN_OUT}', expected '${PIPE_ARN_REAL}' (issue #1103 physicalId fallback)" >&2
  exit 1
fi

AP_ARN_OUT=$(output_value ApArn)
AP_ALIAS_OUT=$(output_value ApAlias)
AP_ARN_REAL=$(aws s3control get-access-point --account-id "${ACCOUNT_ID}" \
  --name "${AP_NAME}" --region "${REGION}" --query 'AccessPointArn' --output text)
AP_ALIAS_REAL=$(aws s3control get-access-point --account-id "${ACCOUNT_ID}" \
  --name "${AP_NAME}" --region "${REGION}" --query 'Alias' --output text)
echo "    ApArn output: ${AP_ARN_OUT} (real: ${AP_ARN_REAL})"
echo "    ApAlias output: ${AP_ALIAS_OUT} (real: ${AP_ALIAS_REAL})"
if [ "${AP_ARN_OUT}" != "${AP_ARN_REAL}" ]; then
  echo "FAIL: Fn::GetAtt(Ap, 'Arn') resolved to '${AP_ARN_OUT}', expected '${AP_ARN_REAL}' (issue #1103 physicalId fallback)" >&2
  exit 1
fi
if [ "${AP_ALIAS_OUT}" != "${AP_ALIAS_REAL}" ]; then
  echo "FAIL: Fn::GetAtt(Ap, 'Alias') resolved to '${AP_ALIAS_OUT}', expected '${AP_ALIAS_REAL}' (issue #1103 physicalId fallback)" >&2
  exit 1
fi

RG_ARN_OUT=$(output_value RgArn)
RG_ARN_REAL=$(aws resource-groups get-group --group-name "${RG_NAME}" \
  --region "${REGION}" --query 'Group.GroupArn' --output text)
echo "    RgArn output: ${RG_ARN_OUT} (real: ${RG_ARN_REAL})"
if [ "${RG_ARN_OUT}" != "${RG_ARN_REAL}" ]; then
  echo "FAIL: Fn::GetAtt(Rg, 'Arn') resolved to '${RG_ARN_OUT}', expected '${RG_ARN_REAL}' (issue #1103 physicalId fallback)" >&2
  exit 1
fi

INPUT_ID="$(input_ids)"
INPUT_URLS="$(aws medialive describe-input --input-id "${INPUT_ID}" --region "${REGION}" --output json |
  jq -er '[.Destinations[].Url] | if length > 0 then join("|") else error("no destination") end')"
echo "    InputUrls output: $(output_value InputUrls) (real: ${INPUT_URLS})"
if [ "$(output_value InputUrls)" != "${INPUT_URLS}" ]; then
  echo "FAIL: Fn::GetAtt(Input, 'Destinations') joined to '$(output_value InputUrls)', expected '${INPUT_URLS}'" >&2
  exit 1
fi
BUS_POLICY="$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}" --output json | jq -ceS '.Policy | fromjson')"
BUS_POLICY_OUT="$(output_value BusPolicy)"
if [ "${BUS_POLICY_OUT#p=}" = "${BUS_POLICY_OUT}" ] ||
  [ "$(jq -cS . <<<"${BUS_POLICY_OUT#p=}" 2>/dev/null)" != "${BUS_POLICY}" ]; then
  echo "FAIL: Fn::GetAtt(Bus, 'Policy') resolved to '${BUS_POLICY_OUT}', expected 'p=' and ${BUS_POLICY}" >&2
  exit 1
fi
echo "    All GetAtt outputs equal the real service-API values (read-back enrichment works)"

STATE_PIPE_ARN=$(echo "${STATE}" | jq -r \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::Pipes::Pipe") | .value.attributes.Arn] | first // ""')
if [ "${STATE_PIPE_ARN}" != "${PIPE_ARN_REAL}" ]; then
  echo "FAIL: state pipe attribute Arn is '${STATE_PIPE_ARN}', expected '${PIPE_ARN_REAL}'" >&2
  exit 1
fi
echo "    state pipe attribute Arn carries the real ARN"

echo "==> Phase 2: rename the access point on a plain deploy (issue #9334)"
DIFF_OUT=$(CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || {
  echo "FAIL: cdkd diff of the rename exited non-zero:" >&2; echo "${DIFF_OUT}" >&2; exit 1; }
if ! grep -qF '[requires replacement]' <<<"${DIFF_OUT}"; then
  echo "FAIL: cdkd diff did not plan the access point rename as a replacement:" >&2
  echo "${DIFF_OUT}" >&2; exit 1
fi
if grep -qF 'refuses this stateful replacement' <<<"${DIFF_OUT}"; then
  echo "FAIL: cdkd diff warns that deploy refuses the access point rename (issue #9334):" >&2
  echo "${DIFF_OUT}" >&2; exit 1
fi
CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

AP2_ARN_REAL=$(aws s3control get-access-point --account-id "${ACCOUNT_ID}" \
  --name "${AP_NAME_RENAMED}" --region "${REGION}" --query 'AccessPointArn' --output text)
assert_gone "old access point ${AP_NAME} survived its replacement" aws s3control get-access-point --account-id "${ACCOUNT_ID}" --name "${AP_NAME}" --region "${REGION}"
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
AP2_ARN_OUT=$(output_value ApArn)
if [ "${AP2_ARN_OUT}" != "${AP2_ARN_REAL}" ]; then
  echo "FAIL: ApArn output after the rename is '${AP2_ARN_OUT}', expected '${AP2_ARN_REAL}'" >&2
  exit 1
fi
STATE_AP_ID=$(echo "${STATE}" | jq -r '.resources.Ap.physicalId // ""')
if [ "${STATE_AP_ID}" != "${AP_NAME_RENAMED}" ]; then
  echo "FAIL: state records access point '${STATE_AP_ID}', expected '${AP_NAME_RENAMED}'" >&2
  exit 1
fi
echo "    access point replaced without --force-stateful-recreation: ${AP_NAME} -> ${AP_NAME_RENAMED}"

echo "==> Phase 3: a registry whose read is refused is never answered with its physical id (issue #9527)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
TRUST="$(jq -nc --arg a "arn:aws:iam::${ACCOUNT_ID}:root" --arg u "${CALLER_USERID}" \
  '{Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:$a},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":$u}}}]}')"
# The explicit deny of GetResource stands in for a throttle that outlasts cdkd's retries.
NOREAD_POLICY="$(jq -nc --arg b "${STATE_BUCKET}" --arg s "${UNREAD_STACK}" --arg a "${ACCOUNT_ID}" --arg reg "${REG_NAME}" --arg p "${READER_PARAM}" '
  {Version:"2012-10-17",Statement:[
    {Effect:"Allow",Action:["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],Resource:"arn:aws:s3:::\($b)"},
    {Effect:"Allow",Action:["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],Resource:"arn:aws:s3:::\($b)/cdkd/\($s)/*"},
    {Effect:"Allow",Action:["s3:GetObject"],Resource:"arn:aws:s3:::\($b)/_cdkd-registry/*/\($s).json"},
    {Effect:"Allow",Action:["ssm:GetParameter","ssm:GetParameters"],Resource:"arn:aws:ssm:*:\($a):parameter/cdk-bootstrap/*"},
    {Effect:"Allow",Action:["ssm:GetParameter","ssm:PutParameter","ssm:AddTagsToResource","ssm:ListTagsForResource"],Resource:"arn:aws:ssm:*:\($a):parameter\($p)"},
    {Effect:"Allow",Action:["ssm:DescribeParameters","sts:GetCallerIdentity","cloudformation:Describe*","cloudformation:List*","cloudformation:CreateResource","cloudformation:GetResourceRequestStatus"],Resource:"*"},
    {Effect:"Allow",Action:["schemas:CreateRegistry","schemas:DescribeRegistry","schemas:TagResource","schemas:ListTagsForResource"],Resource:"arn:aws:schemas:*:\($a):registry/\($reg)"},
    {Effect:"Allow",Action:["kms:Decrypt","kms:GenerateDataKey"],Resource:"arn:aws:kms:*:\($a):key/*",Condition:{StringLike:{"kms:ViaService":"s3.*.amazonaws.com"}}},
    {Effect:"Deny",Action:["cloudformation:GetResource"],Resource:"*"}]}')"
aws iam create-role --role-name "${NOREAD_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=cc-getatt-readback >/dev/null
aws iam put-role-policy --role-name "${NOREAD_ROLE}" --policy-name no-read --policy-document "${NOREAD_POLICY}"
as_noread_role() {
  (
    unset AWS_PROFILE AWS_DEFAULT_PROFILE
    export AWS_ACCESS_KEY_ID="${NR_AK}" AWS_SECRET_ACCESS_KEY="${NR_SK}" AWS_SESSION_TOKEN="${NR_ST}"
    exec "$@"
  )
}
NOREAD_PROBE=""
for _ in $(seq 1 24); do
  # Process substitution: a here-string would put live credentials in a temp file.
  if read -r NR_AK NR_SK NR_ST < <(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${NOREAD_ROLE}" \
      --role-session-name cdkd-ccgar --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null); then
    NOREAD_PROBE="$(as_noread_role aws cloudcontrol get-resource --type-name AWS::EventSchemas::Registry \
      --identifier "arn:aws:schemas:${REGION}:${ACCOUNT_ID}:registry/${REG_NAME}" --region "${REGION}" 2>&1 || true)"
    if grep -qi 'explicit deny' <<<"${NOREAD_PROBE}"; then break; fi
  fi
  sleep 5
done
if ! grep -qi 'explicit deny' <<<"${NOREAD_PROBE}"; then
  echo "FAIL: precondition: ${NOREAD_ROLE}'s deny of GetResource never bound within 2 minutes" >&2; exit 1
fi
UNREAD_RC=0
UNREAD_OUT="$(as_noread_role node "${LOCAL_DIST}" deploy "${UNREAD_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback 2>&1)" || UNREAD_RC=$?
echo "${UNREAD_OUT}"
aws schemas describe-registry --registry-name "${REG_NAME}" --region "${REGION}" >/dev/null \
  || { echo "FAIL: the registry was not created, so the read after it was never tested" >&2; exit 1; }
assert_gone "a reader was created from a registry cdkd could not read" aws ssm get-parameter --name "${READER_PARAM}" --region "${REGION}"
if [ "${UNREAD_RC}" -eq 0 ]; then
  echo "FAIL: the deploy succeeded although the registry's attributes could not be read" >&2; exit 1
fi
if ! tr '\n' ' ' <<<"${UNREAD_OUT}" | grep -qF 'is not the value CloudFormation returns'; then
  echo "FAIL: the deploy did not fail on the refused Fn::GetAtt (output above)" >&2; exit 1
fi
echo "    refused, and nothing was created from the physical id"

node "${LOCAL_DIST}" deploy "${UNREAD_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
READER_VALUE="$(aws ssm get-parameter --name "${READER_PARAM}" --region "${REGION}" --query Parameter.Value --output text)"
if [ "${READER_VALUE}" != "${REG_NAME}" ]; then
  echo "FAIL: the reader holds '${READER_VALUE}', expected '${REG_NAME}'" >&2; exit 1
fi
echo "    the next deploy reads the registry and hands over its name"
aws iam delete-role-policy --role-name "${NOREAD_ROLE}" --policy-name no-read
aws iam delete-role --role-name "${NOREAD_ROLE}"
assert_gone "role ${NOREAD_ROLE} still exists" aws iam get-role --role-name "${NOREAD_ROLE}"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${UNREAD_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "registry ${REG_NAME} still exists after destroy" aws schemas describe-registry --registry-name "${REG_NAME}" --region "${REGION}"
assert_gone "parameter ${READER_PARAM} still exists after destroy" aws ssm get-parameter --name "${READER_PARAM}" --region "${REGION}"
assert_gone "${UNREAD_STACK}'s state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${UNREAD_STATE_KEY}"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "pipe ${PIPE_NAME} still exists after destroy" aws pipes describe-pipe --name "${PIPE_NAME}" --region "${REGION}"
assert_gone "access point ${AP_NAME_RENAMED} still exists after destroy" aws s3control get-access-point --account-id "${ACCOUNT_ID}" --name "${AP_NAME_RENAMED}" --region "${REGION}"
assert_gone "resource group ${RG_NAME} still exists after destroy" aws resource-groups get-group --group-name "${RG_NAME}" --region "${REGION}"
assert_gone "event bus ${BUS_NAME} still exists after destroy" aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"
INPUTS_LEFT="$(input_ids)"
GROUPS_LEFT="$(input_group_ids)"
if [ -n "${INPUTS_LEFT}${GROUPS_LEFT}" ]; then
  echo "FAIL: MediaLive input or security group still exists after destroy: ${INPUTS_LEFT} ${GROUPS_LEFT}" >&2
  exit 1
fi
echo "    Pipe / AccessPoint / ResourceGroup / MediaLive input / event bus deleted"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — CC-routed Fn::GetAtt read-back enrichment works end-to-end and an access point rename replaces it, a failed read is refused, 4 phases passed"
