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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/export-nested-stack"
CLI="node ${REPO_ROOT}/dist/cli.js"

PARENT_STACK="CdkdExportNestedStack"
CHILD_CDKD_STACK="${PARENT_STACK}~Child"
# The child CFn stack takes the AWS::StackName cdkd resolved (#9320), read after the deploy.
CHILD_CFN_STACK=""

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"

PARENT_STATE_KEY="cdkd/${PARENT_STACK}/${REGION}/state.json"
CHILD_STATE_KEY="cdkd/${CHILD_CDKD_STACK}/${REGION}/state.json"

PARENT_PARAM_NAME=""
CHILD_PARAM_NAME=""

# Created without --overwrite, and cleanup deletes it only if this run created it.
SSM_STAGE_NAME="/cdkd-export-nested-stack/stage-3915-$(date +%s)-$$"
SSM_STAGE_VALUE="ssm-resolved-3915"
SSM_STAGE_CREATED=""
export CDKD_TEST_SSM_STAGE_NAME="${SSM_STAGE_NAME}"
PLANT_TMP=""

echo "[verify] region=${REGION} parent=${PARENT_STACK} state-bucket=${STATE_BUCKET}"

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
  fi
  if aws cloudformation describe-stacks \
      --stack-name "${PARENT_STACK}" \
      --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: aws cloudformation delete-stack ${PARENT_STACK}"
    aws cloudformation delete-stack --stack-name "${PARENT_STACK}" --region "${REGION}" || true
    aws cloudformation wait stack-delete-complete --stack-name "${PARENT_STACK}" --region "${REGION}" || true
  fi
  if [ -n "${CHILD_CFN_STACK}" ] && aws cloudformation describe-stacks \
      --stack-name "${CHILD_CFN_STACK}" \
      --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: aws cloudformation delete-stack ${CHILD_CFN_STACK}"
    aws cloudformation delete-stack --stack-name "${CHILD_CFN_STACK}" --region "${REGION}" || true
    aws cloudformation wait stack-delete-complete --stack-name "${CHILD_CFN_STACK}" --region "${REGION}" || true
  fi
  # Check both keys: an interrupted deploy can leave only the child state written.
  if [ -f "${REPO_ROOT}/dist/cli.js" ] && { \
      aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE_KEY}" --region "${REGION}" >/dev/null 2>&1 || \
      aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; }; then
    echo "[verify] cleanup: cdkd destroy ${PARENT_STACK}"
    ${CLI} destroy "${PARENT_STACK}" \
      --state-bucket "${STATE_BUCKET}" \
      --force 2>&1 || true
  fi
  for n in "${PARENT_PARAM_NAME}" "${CHILD_PARAM_NAME}"; do
    [ -n "${n}" ] || continue
    echo "[verify] cleanup: aws ssm delete-parameter ${n}"
    aws ssm delete-parameter --name "${n}" --region "${REGION}" 2>/dev/null || true
  done
  # SSM `Contains` is case-sensitive; cdkd prefixes generated parameter names with the stack name.
  for p in $(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Option=Contains,Values=CdkdExportNestedStack" \
    --query 'Parameters[].Name' --output text 2>/dev/null || true); do
    echo "[verify] cleanup: aws ssm delete-parameter ${p}"
    aws ssm delete-parameter --name "${p}" --region "${REGION}" || true
  done
  aws s3 rm "s3://${STATE_BUCKET}/${PARENT_STATE_KEY}" --region "${REGION}" 2>/dev/null || true
  aws s3 rm "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" --region "${REGION}" 2>/dev/null || true
  [ -n "${PLANT_TMP}" ] && rm -rf "${PLANT_TMP}"
  if [ -n "${SSM_STAGE_CREATED}" ]; then
    aws ssm delete-parameter --name "${SSM_STAGE_NAME}" --region "${REGION}" 2>/dev/null || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
PLANT_TMP="$(mktemp -d)"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

echo "[verify] step 2: pre-flight orphan scan"
if aws cloudformation describe-stacks --stack-name "${PARENT_STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${PARENT_STACK} already exists in CFn — clean up first"
  exit 1
fi
if ! LEFTOVER_CHILDREN="$(aws cloudformation list-stacks --region "${REGION}" \
  --query "StackSummaries[?StackStatus!='DELETE_COMPLETE' && starts_with(StackName, '${PARENT_STACK}-Child')].StackName" \
  --output text)"; then
  echo "[verify] FAIL: could not list CFn stacks for the pre-flight scan"
  exit 1
fi
if [ -n "${LEFTOVER_CHILDREN}" ] && [ "${LEFTOVER_CHILDREN}" != "None" ]; then
  echo "[verify] FAIL: ${LEFTOVER_CHILDREN} already exists in CFn — clean up first"
  exit 1
fi
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: cdkd state ${PARENT_STATE_KEY} already exists — clean up first"
  echo "[verify]       run: aws s3 rm s3://${STATE_BUCKET}/${PARENT_STATE_KEY}"
  exit 1
fi
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: cdkd state ${CHILD_STATE_KEY} already exists — clean up first"
  echo "[verify]       run: aws s3 rm s3://${STATE_BUCKET}/${CHILD_STATE_KEY}"
  exit 1
fi

echo "[verify] step 2b: create the SSM parameter the parent's SSM-typed Parameter names (go-to-k/cdkd#3915)"
aws ssm put-parameter --name "${SSM_STAGE_NAME}" --value "${SSM_STAGE_VALUE}" --type String \
  --region "${REGION}" >/dev/null
SSM_STAGE_CREATED=1
echo "[verify] step 2b ok: ${SSM_STAGE_NAME}"

echo "[verify] step 3: cdkd deploy ${PARENT_STACK} (parent + nested child via cdkd)"
(cd "${TEST_DIR}" && ${CLI} deploy "${PARENT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --verbose)
echo "[verify] step 3 ok: cdkd deploy completed"

echo "[verify] step 4: assert parent state v6 + child state with parent-link fields"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE_KEY}" --region "${REGION}" >/dev/null
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" --region "${REGION}" >/dev/null
CHILD_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" - --region "${REGION}")
PARENT_LINK=$(echo "${CHILD_STATE}" | python3 -c \
  'import sys, json; s = json.load(sys.stdin); print(s.get("parentStack","")+"/"+s.get("parentLogicalId","")+"/"+s.get("parentRegion",""))')
EXPECTED_LINK="${PARENT_STACK}/Child/${REGION}"
if [ "${PARENT_LINK}" != "${EXPECTED_LINK}" ]; then
  echo "[verify] FAIL: child state parent-link is '${PARENT_LINK}', expected '${EXPECTED_LINK}'"
  exit 1
fi
echo "[verify] step 4 ok: parent-link=${PARENT_LINK}"

echo "[verify] step 5: capture pre-export SSM parameter names (for survival assertion)"
PARENT_PARAM_NAME=$(aws s3 cp "s3://${STATE_BUCKET}/${PARENT_STATE_KEY}" - --region "${REGION}" | \
  python3 -c 'import sys, json; s = json.load(sys.stdin); print(s["resources"]["ParentParam"]["physicalId"])')
CHILD_PARAM_NAME=$(echo "${CHILD_STATE}" | python3 -c \
  'import sys, json; s = json.load(sys.stdin); print(s["resources"]["ChildParam"]["physicalId"])')
OWN_NAME_PARAM=$(echo "${CHILD_STATE}" | python3 -c \
  'import sys, json; s = json.load(sys.stdin); print(s["resources"]["OwnStackNameParam"]["physicalId"])')
CHILD_CFN_STACK=$(aws ssm get-parameter --name "${OWN_NAME_PARAM}" --region "${REGION}" \
  --query Parameter.Value --output text)
if ! grep -qE "^${PARENT_STACK}-Child-[A-Z0-9]{12}$" <<<"${CHILD_CFN_STACK}"; then
  echo "[verify] FAIL: #9320: the child's AWS::StackName resolved to '${CHILD_CFN_STACK}', expected '${PARENT_STACK}-Child-<12 uppercase alphanumerics>'"
  exit 1
fi
echo "[verify] step 5 ok: parent-param=${PARENT_PARAM_NAME} child-param=${CHILD_PARAM_NAME} child-name=${CHILD_CFN_STACK}"

PLANTED_ID="${PARENT_STACK}-planted-3916"
child_param_value() {
  aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}" \
    --query Parameter.Value --output text
}
parent_has_stage_record() {
  aws s3 cp "s3://${STATE_BUCKET}/${PARENT_STATE_KEY}" - --region "${REGION}" |
    python3 -c 'import sys, json; print("yes" if "Stage" in json.load(sys.stdin)["resources"] else "no")'
}
plant_stage_record() {
  # Go through files, never pipe into `aws s3 cp -`: a failed python would upload an EMPTY object
  # over parent state.
  local state_in="${PLANT_TMP}/state-in.json" state_out="${PLANT_TMP}/state-out.json"
  aws s3 cp "s3://${STATE_BUCKET}/${PARENT_STATE_KEY}" "${state_in}" --region "${REGION}" >/dev/null
  python3 -c '
import sys, json
with open(sys.argv[1]) as f:
    s = json.load(f)
rec = dict(s["resources"]["ParentParam"])
rec["physicalId"] = sys.argv[2]
rec["dependencies"] = []
s["resources"]["Stage"] = rec
with open(sys.argv[3], "w") as f:
    json.dump(s, f)' "${state_in}" "${PLANTED_ID}" "${state_out}"
  python3 -c 'import sys, json; json.load(open(sys.argv[1]))["resources"]["Stage"]' "${state_out}" ||
    { echo "[verify] FAIL: the planted state document is not valid JSON with a Stage record"; exit 1; }
  aws s3 cp "${state_out}" "s3://${STATE_BUCKET}/${PARENT_STATE_KEY}" --region "${REGION}" >/dev/null
  rm -f "${state_in}" "${state_out}"
  [ "$(parent_has_stage_record)" = "yes" ] || { echo "[verify] FAIL: planted Stage record did not land"; exit 1; }
}

echo "[verify] step 5b: a planted parent record named like the parameter does not reach the child on deploy"
V=$(child_param_value)
[ "${V}" = "prod" ] || { echo "[verify] FAIL: child SSM value before the plant is '${V}', expected 'prod'"; exit 1; }
plant_stage_record
(cd "${TEST_DIR}" && ${CLI} deploy "${PARENT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --verbose)
V=$(child_param_value)
if [ "${V}" != "prod" ]; then
  echo "[verify] FAIL: child SSM value is '${V}' after the redeploy, expected the parameter value 'prod'"
  exit 1
fi
if [ "$(parent_has_stage_record)" != "no" ]; then
  echo "[verify] FAIL: the redeploy left the planted Stage record in parent state"
  exit 1
fi
echo "[verify] step 5b ok: child value stayed 'prod'"

echo "[verify] step 5c: plant the record again for the export (step 9b asserts the imported child parameter)"
plant_stage_record
echo "[verify] step 5c ok"

echo "[verify] step 6: cdkd export ${PARENT_STACK} --yes (per-stack IMPORT loop)"
(cd "${TEST_DIR}" && ${CLI} export "${PARENT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --yes \
  --verbose)
echo "[verify] step 6 ok: cdkd export exited 0"

echo "[verify] step 7: assert root parent CFn stack exists"
PARENT_STATUS=$(aws cloudformation describe-stacks --stack-name "${PARENT_STACK}" --region "${REGION}" \
  --query 'Stacks[0].StackStatus' --output text)
case "${PARENT_STATUS}" in
  IMPORT_COMPLETE|UPDATE_COMPLETE|CREATE_COMPLETE) ;;
  *)
    echo "[verify] FAIL: parent CFn stack status is '${PARENT_STATUS}', expected IMPORT/UPDATE/CREATE_COMPLETE"
    exit 1
    ;;
esac
echo "[verify] step 7 ok: parent CFn stack status=${PARENT_STATUS}"

echo "[verify] step 8: assert nested-stack child is adopted under the parent"
CHILD_ROW_PHYSICAL=$(aws cloudformation describe-stack-resources \
  --stack-name "${PARENT_STACK}" \
  --region "${REGION}" \
  --query 'StackResources[?LogicalResourceId==`Child`].PhysicalResourceId' \
  --output text)
case "${CHILD_ROW_PHYSICAL}" in
  arn:aws:cloudformation:*:stack/"${CHILD_CFN_STACK}"/*)
    echo "[verify] step 8 ok: child adopted with PhysicalResourceId=${CHILD_ROW_PHYSICAL}"
    ;;
  *)
    echo "[verify] FAIL: #9320: parent.Child row PhysicalResourceId is '${CHILD_ROW_PHYSICAL}', expected the CFn stack ARN of ${CHILD_CFN_STACK}, the name cdkd resolved"
    exit 1
    ;;
esac

echo "[verify] step 9: assert ParentId / RootId nesting relationship"
CHILD_DESC=$(aws cloudformation describe-stacks --stack-name "${CHILD_ROW_PHYSICAL}" --region "${REGION}")
CHILD_PARENT_ID=$(echo "${CHILD_DESC}" | python3 -c \
  'import sys, json; s = json.load(sys.stdin); print(s["Stacks"][0].get("ParentId", ""))')
CHILD_ROOT_ID=$(echo "${CHILD_DESC}" | python3 -c \
  'import sys, json; s = json.load(sys.stdin); print(s["Stacks"][0].get("RootId", ""))')
PARENT_ARN=$(aws cloudformation describe-stacks --stack-name "${PARENT_STACK}" --region "${REGION}" \
  --query 'Stacks[0].StackId' --output text)
if [ "${CHILD_PARENT_ID}" != "${PARENT_ARN}" ]; then
  echo "[verify] FAIL: child ParentId='${CHILD_PARENT_ID}' != parent ARN='${PARENT_ARN}'"
  exit 1
fi
if [ "${CHILD_ROOT_ID}" != "${PARENT_ARN}" ]; then
  echo "[verify] FAIL: child RootId='${CHILD_ROOT_ID}' != parent ARN='${PARENT_ARN}'"
  exit 1
fi
echo "[verify] step 9 ok: nested relationship confirmed (ParentId + RootId)"

echo "[verify] step 9b: the child was imported with the parent PARAMETER value, not the planted record (go-to-k/cdkd#3916)"
CHILD_STAGE=$(echo "${CHILD_DESC}" | python3 -c \
  'import sys, json; p = json.load(sys.stdin)["Stacks"][0].get("Parameters", []); print(",".join(x["ParameterValue"] for x in p if x["ParameterKey"] == "StageParam"))')
if [ "${CHILD_STAGE}" != "prod" ]; then
  echo "[verify] FAIL: child CFn stack StageParam='${CHILD_STAGE}', expected 'prod'"
  exit 1
fi
echo "[verify] step 9b ok: child StageParam=prod"

echo "[verify] step 9c: the child was imported with the parent SSM parameter's VALUE, not its name (go-to-k/cdkd#3915)"
CHILD_SSM_STAGE=$(echo "${CHILD_DESC}" | python3 -c \
  'import sys, json; p = json.load(sys.stdin)["Stacks"][0].get("Parameters", []); print(",".join(x["ParameterValue"] for x in p if x["ParameterKey"] == "SsmStageParam"))')
if [ "${CHILD_SSM_STAGE}" != "${SSM_STAGE_VALUE}" ]; then
  echo "[verify] FAIL: child CFn stack SsmStageParam='${CHILD_SSM_STAGE}', expected the stored value '${SSM_STAGE_VALUE}' (not the name '${SSM_STAGE_NAME}')"
  exit 1
fi
echo "[verify] step 9c ok: child SsmStageParam=${SSM_STAGE_VALUE}"

echo "[verify] step 9d: the child was imported with the Fn::If branch the deploy took (go-to-k/cdkd#9477)"
for pair in SizeParam=large-9477 SsmSizeParam=ssm-yes-9477; do
  key="${pair%%=*}"
  want="${pair#*=}"
  got=$(echo "${CHILD_DESC}" | KEY="${key}" python3 -c \
    'import os, sys, json; p = json.load(sys.stdin)["Stacks"][0].get("Parameters", []); print(",".join(x["ParameterValue"] for x in p if x["ParameterKey"] == os.environ["KEY"]))')
  if [ "${got}" != "${want}" ]; then
    echo "[verify] FAIL: child CFn stack ${key}='${got}', expected '${want}', the branch the deploy took"
    exit 1
  fi
done
echo "[verify] step 9d ok: child SizeParam=large-9477, SsmSizeParam=ssm-yes-9477"

echo "[verify] step 10: assert AWS resources survived the migration (export = no AWS change)"
aws ssm get-parameter --name "${PARENT_PARAM_NAME}" --region "${REGION}" >/dev/null
aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}" >/dev/null
echo "[verify] step 10 ok: both SSM parameters still alive"

echo "[verify] step 10b: each CFn stack holds its stack tags; the child's resource keeps them (go-to-k/cdkd#6887)"
stack_tag() {
  aws cloudformation describe-stacks --stack-name "$1" --region "${REGION}" \
    --query "Stacks[0].Tags[?Key=='$2'].Value | [0]" --output text
}
param_tag() {
  aws ssm list-tags-for-resource --resource-type Parameter --resource-id "$1" --region "${REGION}" \
    --query "TagList[?Key=='$2'].Value | [0]" --output text
}
expect_tag() {
  if [[ "$1" != "$2" ]]; then
    echo "[verify] FAIL: $3 is '$1', expected '$2'"
    exit 1
  fi
}
expect_tag "$(stack_tag "${PARENT_STACK}" cdkd-integ-stack-tag)" export-nested-6887 "root stack tag"
expect_tag "$(stack_tag "${CHILD_CFN_STACK}" cdkd-integ-stack-tag)" export-nested-6887 "child stack tag (inherited)"
expect_tag "$(stack_tag "${CHILD_CFN_STACK}" cdkd-integ-row-tag)" child-6887 "child stack tag (row)"
expect_tag "$(param_tag "${CHILD_PARAM_NAME}" cdkd-integ-stack-tag)" export-nested-6887 "child parameter's stack tag"
expect_tag "$(param_tag "${CHILD_PARAM_NAME}" cdkd-integ-row-tag)" child-6887 "child parameter's row tag"
echo "[verify] step 10b ok: root, child and the child's parameter hold their stack tags"

echo "[verify] step 10c: the child CFn stack holds its template's Outputs (go-to-k/cdkd#7436)"
# Read the template the parent's `Child` row names: a stale cdk.out may hold older nested
# templates.
if ! WANT_OUTPUTS="$(python3 -c '
import json, os, sys
out = sys.argv[1]
parent = json.load(open(os.path.join(out, sys.argv[2] + ".template.json")))
child = json.load(open(os.path.join(out, parent["Resources"]["Child"]["Metadata"]["aws:asset:path"])))
print(" ".join(sorted(child.get("Outputs", {}))))
' "${TEST_DIR}/cdk.out" "${PARENT_STACK}")"; then
  echo "[verify] FAIL: could not read the child template's Outputs from ${TEST_DIR}/cdk.out"
  exit 1
fi
if [ -z "${WANT_OUTPUTS}" ]; then
  echo "[verify] FAIL: the child template declares no Outputs (the assertion's premise)"
  exit 1
fi
if ! GOT_OUTPUTS="$(aws cloudformation describe-stacks --stack-name "${CHILD_ROW_PHYSICAL}" --region "${REGION}" \
  --query 'sort(Stacks[0].Outputs[].OutputKey || `[]`)' --output text)"; then
  echo "[verify] FAIL: could not read the child CFn stack's outputs (probe failed, result undetermined)"
  exit 1
fi
GOT_OUTPUTS="$(printf '%s' "${GOT_OUTPUTS}" | tr -s '\t ' '  ')"
if [ "${GOT_OUTPUTS}" != "${WANT_OUTPUTS}" ]; then
  echo "[verify] FAIL: child CFn stack outputs are '${GOT_OUTPUTS}', its template declares '${WANT_OUTPUTS}'"
  exit 1
fi
echo "[verify] step 10c ok: child outputs ${GOT_OUTPUTS}"

echo "[verify] step 11: assert cdkd state files GONE (per-stack leaf-first cleanup)"
assert_gone "parent cdkd state still present at s3://${STATE_BUCKET}/${PARENT_STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE_KEY}" --region "${REGION}"
assert_gone "child cdkd state still present at s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" --region "${REGION}"
echo "[verify] step 11 ok: both cdkd state files cleared"

echo "[verify] step 12: aws cloudformation delete-stack (leaf-first)"
# The Child row is DeletionPolicy: Retain, so the parent's delete skips the child: delete it
# explicitly.
aws cloudformation delete-stack --stack-name "${CHILD_CFN_STACK}" --region "${REGION}"
aws cloudformation wait stack-delete-complete --stack-name "${CHILD_CFN_STACK}" --region "${REGION}"
aws cloudformation delete-stack --stack-name "${PARENT_STACK}" --region "${REGION}"
aws cloudformation wait stack-delete-complete --stack-name "${PARENT_STACK}" --region "${REGION}"
echo "[verify] step 12 ok: CFn child + parent deleted (leaf-first)"

echo "[verify] step 13: assert AWS resources are GONE post-delete"
assert_gone "parent SSM parameter ${PARENT_PARAM_NAME} still exists after CFn delete-stack" aws ssm get-parameter --name "${PARENT_PARAM_NAME}" --region "${REGION}"
assert_gone "child SSM parameter ${CHILD_PARAM_NAME} still exists after CFn delete-stack" aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}"
echo "[verify] step 13 ok: both SSM parameters gone"

echo "[verify] step 14: delete the #3915 SSM parameter"
aws ssm delete-parameter --name "${SSM_STAGE_NAME}" --region "${REGION}" >/dev/null
SSM_STAGE_CREATED=""
assert_gone "SSM parameter ${SSM_STAGE_NAME} still exists" aws ssm get-parameter --name "${SSM_STAGE_NAME}" --region "${REGION}"
echo "[verify] step 14 ok"

trap - EXIT INT TERM
rm -rf "${PLANT_TMP}"
echo "[verify] PASS"
