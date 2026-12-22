#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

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

REGION="${AWS_REGION:-us-east-1}"
STACK="CdkdRecreateNestedCollision"
CHILD_STACK="${STACK}~Child"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_STATE_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
FN_NAME="cdkd-recreate-nested-collision-fn"
CHILD_PARAM_NAME="/cdkd/recreate-nested-collision/child-only"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
BUCKET_NAME="cdkd-recreate-nested-collision-${ACCOUNT_ID}"
PROBE_KEY="child-data.txt"
UPDATE_MODE="updated"
NESTED_LOG=""
NESTED_ROW_LOG=""
TAG_ERR=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Empty the child bucket first: cdkd refuses to delete a bucket holding objects, so state
  # destroy would leave it behind.
  if aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1; then
    aws s3 rm "s3://${BUCKET_NAME}/" --recursive --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -x "${LOCAL_DIST}" ] || [ -f "${LOCAL_DIST}" ]; then
    # Child first: the parent's nested-stack row points at it.
    node "${LOCAL_DIST}" state destroy "${CHILD_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws lambda delete-function --function-name "${FN_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  if aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1; then
    aws s3 rm "s3://${BUCKET_NAME}/" --recursive --region "${REGION}" >/dev/null 2>&1 || true
    aws s3 rb "s3://${BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CHILD_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # Safety guard: an empty STACK would match every IAM role in the account. Skip with `case`,
  # never `exit`, so cleanup continues.
  case "${STACK}" in
    Cdkd?*)
      for role in $(aws iam list-roles --query "Roles[?starts_with(RoleName, \`${STACK}\`)].RoleName" --output text 2>/dev/null); do
        aws iam detach-role-policy --role-name "${role}" \
          --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole >/dev/null 2>&1 || true
        aws iam delete-role --role-name "${role}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "    WARN: teardown sweep refused a stack scope outside Cdkd*: '${STACK:-<empty>}'" >&2
      ;;
  esac
  rm -f "${NESTED_LOG:-}" "${NESTED_ROW_LOG:-}" "${TAG_ERR:-}"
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
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: baseline deploy of ${STACK} (parent Lambda + child bucket, both 'SharedTarget')"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

PARENT_STATE_1=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
CHILD_STATE_1=$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" - --region "${REGION}")

PARENT_TYPE_1=$(echo "${PARENT_STATE_1}" | jq -r '.resources.SharedTarget.resourceType // ""')
CHILD_TYPE_1=$(echo "${CHILD_STATE_1}" | jq -r '.resources.SharedTarget.resourceType // ""')
if [ "${PARENT_TYPE_1}" != "AWS::Lambda::Function" ]; then
  echo "FAIL: parent SharedTarget has resourceType='${PARENT_TYPE_1}', expected 'AWS::Lambda::Function' — the collision premise is broken" >&2
  echo "${PARENT_STATE_1}" | jq .
  exit 1
fi
if [ "${CHILD_TYPE_1}" != "AWS::S3::Bucket" ]; then
  echo "FAIL: child SharedTarget has resourceType='${CHILD_TYPE_1}', expected 'AWS::S3::Bucket' — the collision premise is broken" >&2
  echo "${CHILD_STATE_1}" | jq .
  exit 1
fi
echo "    OK: both stacks declare 'SharedTarget' (parent Lambda / child bucket)"

PARENT_PROVISIONED_1=$(echo "${PARENT_STATE_1}" | jq -r '.resources.SharedTarget.provisionedBy // ""')
CHILD_PROVISIONED_1=$(echo "${CHILD_STATE_1}" | jq -r '.resources.SharedTarget.provisionedBy // ""')
if [ "${PARENT_PROVISIONED_1}" != "sdk" ] || [ "${CHILD_PROVISIONED_1}" != "sdk" ]; then
  echo "FAIL: baseline provisionedBy is parent='${PARENT_PROVISIONED_1}' child='${CHILD_PROVISIONED_1}', expected 'sdk' for both" >&2
  exit 1
fi
echo "    OK: both SharedTargets baseline at provisionedBy == 'sdk'"

CHILD_BUCKET_1=$(echo "${CHILD_STATE_1}" | jq -r '.resources.SharedTarget.physicalId')
if [ "${CHILD_BUCKET_1}" != "${BUCKET_NAME}" ]; then
  echo "FAIL: child bucket physicalId is '${CHILD_BUCKET_1}', expected '${BUCKET_NAME}'" >&2
  exit 1
fi
CREATED_1=$(aws s3api list-buckets --query "Buckets[?Name=='${BUCKET_NAME}'].CreationDate" --output text)
if [ -z "${CREATED_1}" ] || [ "${CREATED_1}" = "None" ]; then
  echo "FAIL: could not read CreationDate for ${BUCKET_NAME}" >&2
  exit 1
fi
LAST_MOD_1=$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" --query 'LastModified' --output text)
echo "    Baseline child bucket CreationDate: ${CREATED_1}"
echo "    Baseline parent Lambda LastModified: ${LAST_MOD_1}"

echo "==> Phase 2: seed an object into the CHILD bucket (the data nobody named)"
echo "cdkd #2567 child payload" | aws s3 cp - "s3://${BUCKET_NAME}/${PROBE_KEY}" --region "${REGION}" >/dev/null
aws s3api head-object --bucket "${BUCKET_NAME}" --key "${PROBE_KEY}" --region "${REGION}" >/dev/null
echo "    OK: s3://${BUCKET_NAME}/${PROBE_KEY} in place"

echo "==> Phase 3: deploy with --recreate-via-cc-api SharedTarget (parent target only)"
CDKD_TEST_UPDATE="${UPDATE_MODE}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --recreate-via-cc-api SharedTarget \
  --yes

PARENT_STATE_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
CHILD_STATE_2=$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" - --region "${REGION}")

PARENT_PROVISIONED_2=$(echo "${PARENT_STATE_2}" | jq -r '.resources.SharedTarget.provisionedBy // ""')
if [ "${PARENT_PROVISIONED_2}" != "cc-api" ]; then
  echo "FAIL: parent SharedTarget has provisionedBy='${PARENT_PROVISIONED_2}', expected 'cc-api' — the flag did not recreate the resource the user NAMED" >&2
  echo "${PARENT_STATE_2}" | jq .
  exit 1
fi
echo "    OK: parent SharedTarget provisionedBy flipped 'sdk' -> 'cc-api' (the flag still works)"

LAST_MOD_2=$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" --query 'LastModified' --output text)
if [ "${LAST_MOD_2}" = "${LAST_MOD_1}" ]; then
  echo "FAIL: parent Lambda LastModified unchanged (${LAST_MOD_1}) — expected a destroy + recreate" >&2
  exit 1
fi
echo "    OK: parent Lambda was destroyed and recreated (LastModified ${LAST_MOD_1} -> ${LAST_MOD_2})"

# Check existence before the tag read: NoSuchBucket matches the not-found pattern and would be
# misread as "no tags".
if ! HEAD_ERR="$(aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" 2>&1 >/dev/null)"; then
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${HEAD_ERR}"; then
    echo "FAIL: the child bucket ${BUCKET_NAME} is GONE after the flagged deploy — the parent's recreate target was honoured in the CHILD stack (issue #2567)" >&2
  else
    echo "FAIL: could not establish whether the child bucket ${BUCKET_NAME} still exists: ${HEAD_ERR}" >&2
  fi
  exit 1
fi

TAG_ERR="$(mktemp)"
CHILD_TAG_OUT="$(aws s3api get-bucket-tagging --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query "TagSet[?Key=='Phase'].Value" --output text 2>"${TAG_ERR}")" && TAG_RC=0 || TAG_RC=$?
if [ "${TAG_RC}" -ne 0 ]; then
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' "${TAG_ERR}"; then
    CHILD_TAG=""
  else
    echo "FAIL: could not read the child bucket's tags: $(cat "${TAG_ERR}")" >&2
    rm -f "${TAG_ERR}"
    exit 1
  fi
else
  CHILD_TAG="${CHILD_TAG_OUT}"
fi
rm -f "${TAG_ERR}"
if [ "${CHILD_TAG}" != "two" ]; then
  echo "FAIL: child bucket tag Phase='${CHILD_TAG}', expected 'two' — the child's SharedTarget was not updated in this deploy, so the scope assertions below would be vacuous" >&2
  exit 1
fi
echo "    OK: child SharedTarget was updated in this deploy (tag Phase=two applied)"

CHILD_PROVISIONED_2=$(echo "${CHILD_STATE_2}" | jq -r '.resources.SharedTarget.provisionedBy // ""')
if [ "${CHILD_PROVISIONED_2}" != "sdk" ]; then
  echo "FAIL: child SharedTarget has provisionedBy='${CHILD_PROVISIONED_2}', expected 'sdk' — the parent's recreate flag was honoured in the CHILD stack (issue #2567)" >&2
  echo "${CHILD_STATE_2}" | jq .
  exit 1
fi
echo "    OK: child SharedTarget stayed on the SDK route (the inherited flag did not match)"

CHILD_BUCKET_2=$(echo "${CHILD_STATE_2}" | jq -r '.resources.SharedTarget.physicalId')
if [ "${CHILD_BUCKET_2}" != "${CHILD_BUCKET_1}" ]; then
  echo "FAIL: child bucket physicalId changed '${CHILD_BUCKET_1}' -> '${CHILD_BUCKET_2}'" >&2
  exit 1
fi
CREATED_2=$(aws s3api list-buckets --query "Buckets[?Name=='${BUCKET_NAME}'].CreationDate" --output text)
if [ "${CREATED_2}" != "${CREATED_1}" ]; then
  echo "FAIL: child bucket CreationDate changed '${CREATED_1}' -> '${CREATED_2}' — the bucket was DELETE + CREATEd (issue #2567)" >&2
  exit 1
fi
echo "    OK: child bucket is the same physical bucket (CreationDate ${CREATED_2})"

aws s3api head-object --bucket "${BUCKET_NAME}" --key "${PROBE_KEY}" --region "${REGION}" >/dev/null
echo "    OK: the seeded object survived the deploy"

echo "==> Phase 4: --recreate-via-cc-api ChildOnlyParam (declared only in the child) must be refused"
NESTED_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UPDATE_MODE}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --recreate-via-cc-api ChildOnlyParam \
  --dry-run \
  --yes > "${NESTED_LOG}" 2>&1
RC=$?
set -e
if [ ${RC} -eq 0 ]; then
  echo "FAIL: naming a child-only logical id was accepted (expected a pre-flight refusal)" >&2
  cat "${NESTED_LOG}" >&2
  exit 1
fi
if ! grep -qF 'not present in the synth template' "${NESTED_LOG}"; then
  echo "FAIL: the refusal did not report the id as absent from the template" >&2
  cat "${NESTED_LOG}" >&2
  exit 1
fi
if ! grep -qF 'resources inside a nested stack are NOT addressable' "${NESTED_LOG}"; then
  echo "FAIL: the refusal did not explain the nested-stack scope — a user reads it as a typo" >&2
  cat "${NESTED_LOG}" >&2
  exit 1
fi
# Match the rendered list: the bare word "Child" also matches `ChildOnlyParam`.
if ! grep -qF 'nested stack(s) (Child)' "${NESTED_LOG}"; then
  echo "FAIL: the refusal did not name the template's nested stack as '(Child)'" >&2
  cat "${NESTED_LOG}" >&2
  exit 1
fi
echo "    OK: a child-only target is refused, and the refusal names the nesting"

echo "==> Phase 4b: --recreate-via-cc-api Child (the nested stack row) must be refused"
NESTED_ROW_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UPDATE_MODE}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --recreate-via-cc-api Child \
  --force-stateful-recreation \
  --dry-run \
  --yes > "${NESTED_ROW_LOG}" 2>&1
ROW_RC=$?
set -e
if [ ${ROW_RC} -eq 0 ]; then
  echo "FAIL: naming the nested stack row 'Child' was accepted (expected a pre-flight refusal)" >&2
  cat "${NESTED_ROW_LOG}" >&2
  rm -f "${NESTED_ROW_LOG}"
  exit 1
fi
# `--force-stateful-recreation` is deliberate: the nested-stack refusal must survive it.
if ! grep -qF 'refuses to operate on 1 nested-stack resource' "${NESTED_ROW_LOG}"; then
  echo "FAIL: the refusal did not name the nested-stack category" >&2
  cat "${NESTED_ROW_LOG}" >&2
  rm -f "${NESTED_ROW_LOG}"
  exit 1
fi
if ! grep -qF 'DELETE the whole child stack' "${NESTED_ROW_LOG}"; then
  echo "FAIL: the refusal did not state the consequence it prevents" >&2
  cat "${NESTED_ROW_LOG}" >&2
  rm -f "${NESTED_ROW_LOG}"
  exit 1
fi
rm -f "${NESTED_ROW_LOG}"
echo "    OK: the nested stack row is refused, and --force-stateful-recreation does not clear it"

echo "==> Phase 5: empty the child bucket, then destroy"
aws s3 rm "s3://${BUCKET_NAME}/" --recursive --region "${REGION}" >/dev/null
CDKD_TEST_UPDATE="${UPDATE_MODE}" node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "Lambda function ${FN_NAME} still exists after destroy" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
echo "    OK: parent Lambda is gone"

assert_gone "child bucket ${BUCKET_NAME} still exists after destroy" aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}"
echo "    OK: child bucket is gone"

assert_gone "child SSM parameter ${CHILD_PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}"
echo "    OK: child SSM parameter is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: parent state file is gone"

assert_gone "child state file s3://${STATE_BUCKET}/${CHILD_STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}"
echo "    OK: child state file is gone"

LEFTOVER_ROLES=$(aws iam list-roles \
  --query "Roles[?starts_with(RoleName, \`${STACK}\`)].RoleName" \
  --output text)
if [ -n "${LEFTOVER_ROLES}" ]; then
  echo "FAIL: IAM role(s) still exist after destroy: ${LEFTOVER_ROLES}" >&2
  exit 1
fi
echo "    OK: IAM role is gone"

echo ""
echo "==> recreate-nested-logical-id-collision passed (#2567: the recreate flags stop at the stack they were validated against)"
