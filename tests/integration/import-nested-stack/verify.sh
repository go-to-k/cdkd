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
TEST_DIR="${REPO_ROOT}/tests/integration/import-nested-stack"
CLI="node ${REPO_ROOT}/dist/cli.js"

PARENT_STACK="CdkdImportNestedStack"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"

PARENT_STATE_KEY="cdkd/${PARENT_STACK}/${REGION}/state.json"
CHILD_STATE_KEY="cdkd/${PARENT_STACK}~Child/${REGION}/state.json"

PARENT_PARAM_NAME=""
CHILD_PARAM_NAME=""
CHILD_NAME_PARAM=""
PARENT_ID_PARAM=""
CHILD_ID_PARAM=""

echo "[verify] region=${REGION} parent=${PARENT_STACK} state-bucket=${STATE_BUCKET}"

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
  fi
  if [ -f "${REPO_ROOT}/dist/cli.js" ] && aws s3api head-object \
      --bucket "${STATE_BUCKET}" \
      --key "${PARENT_STATE_KEY}" \
      --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: cdkd destroy ${PARENT_STACK}"
    ${CLI} destroy "${PARENT_STACK}" \
      --state-bucket "${STATE_BUCKET}" \
      --force 2>&1 || true
  fi
  if aws cloudformation describe-stacks \
      --stack-name "${PARENT_STACK}" \
      --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: aws cloudformation delete-stack ${PARENT_STACK}"
    aws cloudformation delete-stack --stack-name "${PARENT_STACK}" --region "${REGION}" || true
    aws cloudformation wait stack-delete-complete --stack-name "${PARENT_STACK}" --region "${REGION}" || true
  fi
  for n in "${PARENT_PARAM_NAME}" "${CHILD_PARAM_NAME}" "${CHILD_NAME_PARAM}" "${PARENT_ID_PARAM}" "${CHILD_ID_PARAM}"; do
    [ -n "${n}" ] || continue
    echo "[verify] cleanup: aws ssm delete-parameter ${n}"
    aws ssm delete-parameter --name "${n}" --region "${REGION}" 2>/dev/null || true
  done
  # CloudFormation names these `CFN-<logicalId>-<rand>` (no stack name), and SSM `Contains` takes
  # one value per filter.
  for token in ParentParam ChildParam ChildNameParam ParentIdParam ChildIdParam; do
    for p in $(aws ssm describe-parameters --region "${REGION}" \
      --parameter-filters "Key=Name,Option=Contains,Values=${token}" \
      --query 'Parameters[].Name' --output text 2>/dev/null || true); do
      echo "[verify] cleanup: aws ssm delete-parameter ${p}"
      aws ssm delete-parameter --name "${p}" --region "${REGION}" || true
    done
  done
  aws s3 rm "s3://${STATE_BUCKET}/${PARENT_STATE_KEY}" --region "${REGION}" 2>/dev/null || true
  aws s3 rm "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" --region "${REGION}" 2>/dev/null || true
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

echo "[verify] step 2: install fixture deps (aws-cdk-lib + pinned aws-cdk CLI)"
# The root pnpm workspace skips fixture package.json; use the fixture's pinned cdk, as a stale
# global one fails synth.
(cd "${TEST_DIR}" && { [ -x node_modules/.bin/cdk ] || npm install; })
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"
# Assign first: a failing command substitution inside an echo argument does not trip `set -e`.
CDK_RESOLVED="$(command -v cdk)"
CDK_VERSION="$(cdk --version)"
echo "[verify] step 2 ok: using ${CDK_RESOLVED} (${CDK_VERSION})"

echo "[verify] step 3: pre-flight orphan scan"
if aws cloudformation describe-stacks --stack-name "${PARENT_STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${PARENT_STACK} already exists — clean up first"
  exit 1
fi
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: cdkd state ${PARENT_STATE_KEY} already exists — clean up first"
  exit 1
fi

echo "[verify] step 4: cdk deploy parent + nested child (simulating existing CFn stack)"
(cd "${TEST_DIR}" && cdk deploy "${PARENT_STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}")
echo "[verify] step 4 ok: cdk deploy completed"

echo "[verify] step 5: verify nested child is present on AWS"
CHILD_PHYSICAL=$(aws cloudformation describe-stack-resources \
  --stack-name "${PARENT_STACK}" \
  --region "${REGION}" \
  --query 'StackResources[?LogicalResourceId==`Child`].PhysicalResourceId' \
  --output text)
if [ -z "${CHILD_PHYSICAL}" ]; then
  echo "[verify] FAIL: 'Child' nested-stack row not found on parent"
  exit 1
fi
echo "[verify] step 5 ok: child physical-id=${CHILD_PHYSICAL}"

echo "[verify] step 6: capture pre-import SSM parameter names (for Retain assertion later)"
PARENT_PARAM_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name "${PARENT_STACK}" \
  --region "${REGION}" \
  --query 'StackResources[?LogicalResourceId==`ParentParam`].PhysicalResourceId' \
  --output text)
CHILD_PARAM_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name "${CHILD_PHYSICAL}" \
  --region "${REGION}" \
  --query 'StackResources[?LogicalResourceId==`ChildParam`].PhysicalResourceId' \
  --output text)
CHILD_NAME_PARAM=$(aws cloudformation describe-stack-resources \
  --stack-name "${CHILD_PHYSICAL}" \
  --region "${REGION}" \
  --query 'StackResources[?LogicalResourceId==`ChildNameParam`].PhysicalResourceId' \
  --output text)
# The CloudFormation child's name, from its StackId `arn:...:stack/<name>/<id>`.
CFN_CHILD_NAME="${CHILD_PHYSICAL#*:stack/}"
CFN_CHILD_NAME="${CFN_CHILD_NAME%%/*}"
case "${CFN_CHILD_NAME}" in
  "${PARENT_STACK}-Child-"?*) ;;
  *)
    echo "[verify] FAIL: could not read the CloudFormation child name from '${CHILD_PHYSICAL}'"
    exit 1
    ;;
esac
CFN_NAME_VALUE=$(aws ssm get-parameter --name "${CHILD_NAME_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${CFN_NAME_VALUE}" != "${CFN_CHILD_NAME}" ]; then
  echo "[verify] FAIL: ChildNameParam is '${CFN_NAME_VALUE}' under CloudFormation, expected '${CFN_CHILD_NAME}'"
  exit 1
fi
# go-to-k/cdkd#9363: each stack's AWS::StackId under CloudFormation; the child's is its row's physical id.
PARENT_ID_PARAM=$(aws cloudformation describe-stack-resources \
  --stack-name "${PARENT_STACK}" \
  --region "${REGION}" \
  --query 'StackResources[?LogicalResourceId==`ParentIdParam`].PhysicalResourceId' \
  --output text)
CHILD_ID_PARAM=$(aws cloudformation describe-stack-resources \
  --stack-name "${CHILD_PHYSICAL}" \
  --region "${REGION}" \
  --query 'StackResources[?LogicalResourceId==`ChildIdParam`].PhysicalResourceId' \
  --output text)
CFN_PARENT_ID=$(aws cloudformation describe-stacks --stack-name "${PARENT_STACK}" --region "${REGION}" \
  --query 'Stacks[0].StackId' --output text)
CFN_CHILD_ID="${CHILD_PHYSICAL}"
for pair in "${PARENT_ID_PARAM}|${CFN_PARENT_ID}" "${CHILD_ID_PARAM}|${CFN_CHILD_ID}"; do
  param="${pair%%|*}"; want="${pair#*|}"
  case "${want}" in
    arn:*:cloudformation:*:stack/*/?*) ;;
    *)
      echo "[verify] FAIL: '${want}' is not a CloudFormation StackId"
      exit 1
      ;;
  esac
  got=$(aws ssm get-parameter --name "${param}" --region "${REGION}" --query 'Parameter.Value' --output text)
  if [ "${got}" != "${want}" ]; then
    echo "[verify] FAIL: ${param} is '${got}' under CloudFormation, expected '${want}'"
    exit 1
  fi
done
echo "[verify] step 6 ok: parent-param=${PARENT_PARAM_NAME} child-param=${CHILD_PARAM_NAME} child-name=${CFN_CHILD_NAME}"

echo "[verify] step 6b: cdkd import refuses a nested child CloudFormation would refuse, writing nothing (go-to-k/cdkd#7592)"
for violation in undeclared required; do
  case "${violation}" in
    undeclared) NEEDLE="${PARENT_STACK}~Child/ChildViolation (AWS::SSM::Parameter): property CdkdBogus7592" ;;
    required) NEEDLE="${PARENT_STACK}~Child/ChildViolation (AWS::SSM::Parameter): missing required property Value" ;;
  esac
  REFUSE_LOG="$(mktemp)"
  set +e
  (cd "${TEST_DIR}" && ${CLI} import "${PARENT_STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --migrate-from-cloudformation \
    -c "cdkdImportNestedViolation=${violation}" \
    --yes) >"${REFUSE_LOG}" 2>&1
  REFUSE_RC=$?
  set -e
  if [ "${REFUSE_RC}" -eq 0 ]; then
    echo "[verify] FAIL: cdkd import accepted a nested child with the ${violation} violation"
    cat "${REFUSE_LOG}"
    rm -f "${REFUSE_LOG}"
    exit 1
  fi
  if ! grep -qF "${NEEDLE}" "${REFUSE_LOG}" ||
    ! grep -qF "so nothing was imported and cdkd state was not written" "${REFUSE_LOG}"; then
    echo "[verify] FAIL: cdkd import failed, but not with the nested ${violation} refusal"
    cat "${REFUSE_LOG}"
    rm -f "${REFUSE_LOG}"
    exit 1
  fi
  rm -f "${REFUSE_LOG}"
  assert_gone "parent state written although the import refused (${violation})" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE_KEY}" --region "${REGION}"
  assert_gone "child state written although the import refused (${violation})" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" --region "${REGION}"
  STATUS=$(aws cloudformation describe-stacks --stack-name "${PARENT_STACK}" --region "${REGION}" \
    --query 'Stacks[0].StackStatus' --output text)
  if [ "${STATUS}" != "CREATE_COMPLETE" ]; then
    echo "[verify] FAIL: parent CFn stack is ${STATUS} after the refused import, expected CREATE_COMPLETE (untouched)"
    exit 1
  fi
done
echo "[verify] step 6b ok: both nested violations refused, no state written, CFn stack untouched"

echo "[verify] step 7: cdkd import --migrate-from-cloudformation ${PARENT_STACK} --yes"
(cd "${TEST_DIR}" && ${CLI} import "${PARENT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation \
  --yes \
  --verbose)
echo "[verify] step 7 ok: import command exited 0"

echo "[verify] step 8: assert parent state file exists at v6 key"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE_KEY}" --region "${REGION}" >/dev/null
PARENT_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${PARENT_STATE_KEY}" - --region "${REGION}")
SCHEMA_V=$(echo "${PARENT_STATE}" | python3 -c 'import sys, json; print(json.load(sys.stdin)["version"])')
if [ "${SCHEMA_V}" -lt 6 ]; then
  echo "[verify] FAIL: parent state schema version is ${SCHEMA_V}, expected >=6"
  exit 1
fi
CHILD_PHYS_IN_STATE=$(echo "${PARENT_STATE}" | python3 -c \
  'import sys, json; s = json.load(sys.stdin); print(s["resources"]["Child"]["physicalId"])')
case "${CHILD_PHYS_IN_STATE}" in
  arn:cdkd-local:*) ;;
  *)
    echo "[verify] FAIL: parent state Child.physicalId is '${CHILD_PHYS_IN_STATE}', expected cdkd-local ARN"
    exit 1
    ;;
esac
echo "[verify] step 8 ok: parent state v${SCHEMA_V}, Child.physicalId=${CHILD_PHYS_IN_STATE}"

echo "[verify] step 9: assert child state file exists at v6 key with parent-link fields"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" --region "${REGION}" >/dev/null
CHILD_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" - --region "${REGION}")
PARENT_LINK=$(echo "${CHILD_STATE}" | python3 -c \
  'import sys, json; s = json.load(sys.stdin); print(s.get("parentStack","")+"/"+s.get("parentLogicalId","")+"/"+s.get("parentRegion",""))')
EXPECTED_LINK="${PARENT_STACK}/Child/${REGION}"
if [ "${PARENT_LINK}" != "${EXPECTED_LINK}" ]; then
  echo "[verify] FAIL: child state parent-link is '${PARENT_LINK}', expected '${EXPECTED_LINK}'"
  exit 1
fi
echo "[verify] step 9 ok: child state parent-link=${PARENT_LINK}"

echo "[verify] step 9a: the child records its CloudFormation name, and resolves AWS::StackName to it (go-to-k/cdkd#9357)"
RECORDED_NAME=$(echo "${CHILD_STATE}" | python3 -c \
  'import sys, json; print(json.load(sys.stdin).get("migratedStackName", ""))')
RECORDED_VALUE=$(echo "${CHILD_STATE}" | python3 -c \
  'import sys, json; print(json.load(sys.stdin)["resources"]["ChildNameParam"]["properties"].get("Value", ""))')
if [ "${RECORDED_NAME}" != "${CFN_CHILD_NAME}" ] || [ "${RECORDED_VALUE}" != "${CFN_CHILD_NAME}" ]; then
  echo "[verify] FAIL: child state migratedStackName='${RECORDED_NAME}', ChildNameParam.Value='${RECORDED_VALUE}', expected both '${CFN_CHILD_NAME}'"
  exit 1
fi
echo "[verify] step 9a ok"

echo "[verify] step 9a2: both stacks record their CloudFormation StackId, and resolve AWS::StackId to it (go-to-k/cdkd#9363)"
for triple in "PARENT|ParentIdParam|${CFN_PARENT_ID}" "CHILD|ChildIdParam|${CFN_CHILD_ID}"; do
  which="${triple%%|*}"; rest="${triple#*|}"; logical="${rest%%|*}"; want="${rest#*|}"
  if [ "${which}" = PARENT ]; then state="${PARENT_STATE}"; else state="${CHILD_STATE}"; fi
  recorded_id=$(echo "${state}" | python3 -c \
    'import sys, json; print(json.load(sys.stdin).get("migratedStackId", ""))')
  recorded_value=$(echo "${state}" | python3 -c \
    'import sys, json; print(json.load(sys.stdin)["resources"][sys.argv[1]]["properties"].get("Value", ""))' "${logical}")
  if [ "${recorded_id}" != "${want}" ] || [ "${recorded_value}" != "${want}" ]; then
    echo "[verify] FAIL: ${which} state migratedStackId='${recorded_id}', ${logical}.Value='${recorded_value}', expected both '${want}'"
    exit 1
  fi
done
echo "[verify] step 9a2 ok"

echo "[verify] step 9b: both stacks' parameters record the stack tag CloudFormation applied (go-to-k/cdkd#6887)"
record_tag() {
  python3 -c '
import sys, json
tags = json.load(sys.stdin)["resources"][sys.argv[1]]["properties"].get("Tags")
if isinstance(tags, dict):
    print(tags.get("cdkd-integ-stack-tag", ""))
else:
    print(next((t.get("Value") for t in tags or [] if t.get("Key") == "cdkd-integ-stack-tag"), ""))
' "$1"
}
for pair in "PARENT:ParentParam" "CHILD:ChildParam"; do
  which="${pair%%:*}"; logical="${pair#*:}"
  if [ "${which}" = PARENT ]; then state="${PARENT_STATE}"; else state="${CHILD_STATE}"; fi
  got="$(echo "${state}" | record_tag "${logical}")"
  if [ "${got}" != "import-nested-6887" ]; then
    echo "[verify] FAIL: ${logical} records cdkd-integ-stack-tag='${got}', expected 'import-nested-6887'"
    exit 1
  fi
done
echo "[verify] step 9b ok: ParentParam and ChildParam record the stack tag"

echo "[verify] step 9c: the parent records the child's migrated stack tags (go-to-k/cdkd#6900)"
ROW_TAG="$(echo "${PARENT_STATE}" | python3 -c \
  'import sys, json; print(json.load(sys.stdin).get("nestedStackTags", {}).get("Child", {}).get("cdkd-integ-stack-tag", ""))')"
if [ "${ROW_TAG}" != "import-nested-6887" ]; then
  echo "[verify] FAIL: parent nestedStackTags.Child.cdkd-integ-stack-tag is '${ROW_TAG}', expected 'import-nested-6887'"
  exit 1
fi
echo "[verify] step 9c ok"

echo "[verify] step 10: assert source CFn stacks are retired (parent + child both gone)"
if ! gone_probe aws cloudformation describe-stacks --stack-name "${PARENT_STACK}" --region "${REGION}"; then
  # The stack can finish deleting between the two probes, so capture the describe instead of
  # letting not-found abort under errexit.
  if STATUS=$(aws cloudformation describe-stacks --stack-name "${PARENT_STACK}" --region "${REGION}" \
    --query 'Stacks[0].StackStatus' --output text 2>&1); then
    if [ "${STATUS}" != "DELETE_COMPLETE" ]; then
      echo "[verify] FAIL: parent CFn stack still alive with status ${STATUS}"
      exit 1
    fi
  elif ! gone_probe aws cloudformation describe-stacks --stack-name "${PARENT_STACK}" --region "${REGION}"; then
    echo "[verify] FAIL: parent CFn stack describe failed (${STATUS}) but the stack still exists"
    exit 1
  fi
fi
echo "[verify] step 10 ok: source CFn stacks retired"

echo "[verify] step 11: assert AWS resources survived retirement (Retain worked recursively)"
aws ssm get-parameter --name "${PARENT_PARAM_NAME}" --region "${REGION}" >/dev/null
aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}" >/dev/null
echo "[verify] step 11 ok: both SSM parameters still alive"

echo "[verify] step 11b: the first cdkd deploy leaves the child's name-derived value as CloudFormation set it (go-to-k/cdkd#9357)"
(cd "${TEST_DIR}" && ${CLI} deploy "${PARENT_STACK}" --state-bucket "${STATE_BUCKET}")
DEPLOYED_VALUE=$(aws ssm get-parameter --name "${CHILD_NAME_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${DEPLOYED_VALUE}" != "${CFN_CHILD_NAME}" ]; then
  echo "[verify] FAIL: ChildNameParam is '${DEPLOYED_VALUE}' after cdkd deploy, expected '${CFN_CHILD_NAME}' (unchanged)"
  exit 1
fi
for pair in "${PARENT_ID_PARAM}|${CFN_PARENT_ID}" "${CHILD_ID_PARAM}|${CFN_CHILD_ID}"; do
  param="${pair%%|*}"; want="${pair#*|}"
  got=$(aws ssm get-parameter --name "${param}" --region "${REGION}" --query 'Parameter.Value' --output text)
  if [ "${got}" != "${want}" ]; then
    echo "[verify] FAIL: ${param} is '${got}' after cdkd deploy, expected '${want}' (unchanged, go-to-k/cdkd#9363)"
    exit 1
  fi
done
echo "[verify] step 11b ok"

echo "[verify] step 12: cdkd destroy ${PARENT_STACK} --force"
(cd "${TEST_DIR}" && ${CLI} destroy "${PARENT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --force \
  --verbose)
echo "[verify] step 12 ok: cdkd destroy exited 0"

echo "[verify] step 13: assert AWS resources are GONE"
assert_gone "parent SSM parameter ${PARENT_PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${PARENT_PARAM_NAME}" --region "${REGION}"
assert_gone "child SSM parameter ${CHILD_PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}"
assert_gone "child SSM parameter ${CHILD_NAME_PARAM} still exists after destroy" aws ssm get-parameter --name "${CHILD_NAME_PARAM}" --region "${REGION}"
assert_gone "parent SSM parameter ${PARENT_ID_PARAM} still exists after destroy" aws ssm get-parameter --name "${PARENT_ID_PARAM}" --region "${REGION}"
assert_gone "child SSM parameter ${CHILD_ID_PARAM} still exists after destroy" aws ssm get-parameter --name "${CHILD_ID_PARAM}" --region "${REGION}"
echo "[verify] step 13 ok: both SSM parameters gone"

echo "[verify] step 14: assert cdkd state files GONE (both parent and child)"
assert_gone "parent cdkd state still present at s3://${STATE_BUCKET}/${PARENT_STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE_KEY}" --region "${REGION}"
assert_gone "child cdkd state still present at s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" --region "${REGION}"
echo "[verify] step 14 ok: both cdkd state files cleared"

trap - EXIT INT TERM
echo "[verify] PASS"
