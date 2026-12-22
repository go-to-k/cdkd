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
TEST_DIR="${REPO_ROOT}/tests/integration/import-migrate-custom-resource-stackid"
CLI="node ${REPO_ROOT}/dist/cli.js"
. "${REPO_ROOT}/tests/integration/cr-log-groups.sh"

STACK="CdkdImportMigrateCrStackIdExample"
# CloudFormation cuts the stack name to 25 characters in generated names, so these log groups fall
# outside the `${STACK}-` sweep.
CFN_NAME_PREFIX="${STACK:0:25}"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
QUEUE_NAME="cdkd-integ-crsid-${REGION}"
BUCKET_U="cdkd-integ-crsid-u-${ACCOUNT_ID}-${REGION}"
BUCKET_D="cdkd-integ-crsid-d-${ACCOUNT_ID}-${REGION}"
export CDKD_INTEG_CRSID_BUCKET_U="${BUCKET_U}"
export CDKD_INTEG_CRSID_BUCKET_D="${BUCKET_D}"
CR_U="UpdatedBucketNotifications96C54029"
CR_D="DestroyedBucketNotifications740993BA"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-import-migrate-crsid.XXXXXX")"
FAILS=()
PLAIN_IMPORT_LIVE=0

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
  fi
  if [ "${PLAIN_IMPORT_LIVE}" = "1" ] && [ -f "${REPO_ROOT}/dist/cli.js" ]; then
    echo "[verify] cleanup: cdkd state orphan ${STACK} (CloudFormation still owns its resources)"
    ${CLI} state orphan "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --force 2>&1 || true
  fi
  # Never cdkd destroy while CloudFormation also owns the resources: it deletes the handler
  # CloudFormation's custom-resource Delete needs.
  if [ "${PLAIN_IMPORT_LIVE}" != "1" ] && [ -f "${REPO_ROOT}/dist/cli.js" ] && aws s3api head-object \
      --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: cdkd destroy ${STACK}"
    (cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1) || true
  fi
  if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: aws cloudformation delete-stack ${STACK}"
    aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}" || true
    aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}" || true
  fi
  if [ "${PLAIN_IMPORT_LIVE}" = "1" ] && aws s3api head-object \
      --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: removing the plain-import record state orphan left (its resources went with the CloudFormation stack)"
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -f "${WORK}/handler-names" ]; then
    while read -r kind name; do
      [ -n "${name}" ] || continue
      case "${kind}" in
        function)
          aws lambda delete-function --function-name "${name}" --region "${REGION}" >/dev/null 2>&1 || true
          ;;
        role)
          for arn in $(aws iam list-attached-role-policies --role-name "${name}" --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
            aws iam detach-role-policy --role-name "${name}" --policy-arn "${arn}" || true
          done
          for policy in $(aws iam list-role-policies --role-name "${name}" --query 'PolicyNames' --output text 2>/dev/null); do
            aws iam delete-role-policy --role-name "${name}" --policy-name "${policy}" || true
          done
          aws iam delete-role --role-name "${name}" >/dev/null 2>&1 || true
          ;;
      esac
    done < "${WORK}/handler-names"
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  sweep_stack_lambda_log_groups "${CFN_NAME_PREFIX}" "${REGION}"
  QUEUE_URL_LEFT="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
  if [ -n "${QUEUE_URL_LEFT}" ]; then
    echo "[verify] cleanup: deleting leftover queue ${QUEUE_NAME}"
    aws sqs delete-queue --queue-url "${QUEUE_URL_LEFT}" --region "${REGION}" || true
  fi
  for bucket in "${BUCKET_U}" "${BUCKET_D}"; do
    if aws s3api head-bucket --bucket "${bucket}" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: deleting external bucket ${bucket}"
      aws s3 rb "s3://${bucket}" --force --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  rm -rf "${WORK}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

queue_configs() {
  local out
  out="$(aws s3api get-bucket-notification-configuration --bucket "$1" --region "${REGION}" --output json)" || return 1
  python3 -c '
import json, sys
raw = sys.argv[1].strip()
configs = json.loads(raw).get("QueueConfigurations", []) if raw else []
rows = []
for c in configs:
    rules = c.get("Filter", {}).get("Key", {}).get("FilterRules", [])
    prefix = ",".join(r.get("Value", "") for r in rules if r.get("Name", "").lower() == "prefix")
    rows.append("%s|%s|%s" % (c.get("Id", ""), prefix, ",".join(sorted(c.get("Events", [])))))
print(" ".join([str(len(rows))] + sorted(rows)))
' "${out}"
}

expect_one_config() { # usage: expect_one_config <label> <bucket> <want_stack_id> <want_prefix>
  local label="$1" bucket="$2" want_id="$3" want_prefix="$4" got
  got="$(queue_configs "${bucket}")" || { FAILS+=("${label}: could not read ${bucket}'s notification configuration"); return 0; }
  python3 -c '
import sys
got, want_id, want_prefix = sys.argv[1], sys.argv[2], sys.argv[3]
parts = got.split(" ")
if parts[0] != "1":
    print("expected exactly one queue configuration, got: %s" % got); sys.exit(0)
cid, prefix, _ = parts[1].split("|", 2)
if not cid.startswith(want_id + "-"):
    print("configuration Id %r is not under the CloudFormation StackId prefix %r" % (cid, want_id + "-")); sys.exit(0)
if prefix != want_prefix:
    print("configuration prefix filter is %r, expected %r" % (prefix, want_prefix)); sys.exit(0)
print("ok")
' "${got}" "${want_id}" "${want_prefix}" > "${WORK}/verdict"
  if [ "$(cat "${WORK}/verdict")" != "ok" ]; then
    FAILS+=("${label}: ${bucket}: $(cat "${WORK}/verdict")")
  else
    echo "[verify] ${label} ok: ${got}"
  fi
}

echo "[verify] step 1: install + build cdkd, install fixture deps"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
(cd "${TEST_DIR}" && { [ -x node_modules/.bin/cdk ] || npm install; })
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"
CDK_RESOLVED="$(command -v cdk)"
CDK_VERSION="$(cdk --version)"
echo "[verify] step 1 ok: using ${CDK_RESOLVED} (${CDK_VERSION})"

echo "[verify] step 2: pre-flight orphan scan"
if ! gone_probe aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"; then
  echo "[verify] FAIL: ${STACK} already exists — clean up first"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"; then
  echo "[verify] FAIL: cdkd state ${STATE_KEY} already exists — clean up first"
  exit 1
fi
for bucket in "${BUCKET_U}" "${BUCKET_D}"; do
  if ! gone_probe aws s3api head-bucket --bucket "${bucket}" --region "${REGION}"; then
    echo "[verify] FAIL: bucket ${bucket} already exists — clean up first"
    exit 1
  fi
done
if ! gone_probe aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"; then
  echo "[verify] FAIL: queue ${QUEUE_NAME} already exists — clean up first"
  exit 1
fi

echo "[verify] step 3: create the external buckets"
for bucket in "${BUCKET_U}" "${BUCKET_D}"; do
  if [ "${REGION}" = "us-east-1" ]; then
    aws s3api create-bucket --bucket "${bucket}" --region "${REGION}" >/dev/null
  else
    aws s3api create-bucket --bucket "${bucket}" --region "${REGION}" \
      --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
  fi
done
echo "[verify] step 3 ok: ${BUCKET_U}, ${BUCKET_D}"

echo "[verify] step 4: cdk deploy (bucket U prefix v1/)"
(cd "${TEST_DIR}" && env -u CDKD_TEST_UPDATE cdk deploy "${STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}")
CFN_STACK_ID="$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" \
  --query 'Stacks[0].StackId' --output text)"
case "${CFN_STACK_ID}" in
  arn:*:cloudformation:"${REGION}":"${ACCOUNT_ID}":stack/"${STACK}"/?*) ;;
  *) echo "[verify] FAIL: unexpected CloudFormation StackId '${CFN_STACK_ID}'"; exit 1 ;;
esac
aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::Lambda::Function` || ResourceType==`AWS::IAM::Role`].[ResourceType,PhysicalResourceId]' \
  --output text \
  | sed -e 's/^AWS::Lambda::Function/function/' -e 's/^AWS::IAM::Role/role/' > "${WORK}/handler-names"
if [ "$(wc -l < "${WORK}/handler-names" | tr -d ' ')" != "2" ]; then
  cat "${WORK}/handler-names" >&2
  echo "[verify] FAIL: expected one handler function and one role in ${STACK}"
  exit 1
fi
expect_one_config "step 4 premise (U)" "${BUCKET_U}" "${CFN_STACK_ID}" "v1/"
expect_one_config "step 4 premise (D)" "${BUCKET_D}" "${CFN_STACK_ID}" ""
if [ "${#FAILS[@]}" -gt 0 ]; then
  printf '[verify] FAIL: %s\n' "${FAILS[@]}"
  exit 1
fi
echo "[verify] step 4 ok: StackId=${CFN_STACK_ID}"

expect_recorded_stack_id() { # usage: expect_recorded_stack_id <state-file> <label>
  local file="$1" label="$2" cr recorded
  for cr in "${CR_U}" "${CR_D}"; do
    recorded="$(python3 -c '
import json, sys
row = json.load(open(sys.argv[1]))["resources"].get(sys.argv[2])
if row is None:
    print("<no record>")
elif row.get("resourceType") != "Custom::S3BucketNotifications":
    print("<type %s>" % row.get("resourceType"))
else:
    print(row.get("customResourceStackId", "<absent>"))
' "${file}" "${cr}")" || recorded="<unreadable state>"
    if [ "${recorded}" != "${CFN_STACK_ID}" ]; then
      FAILS+=("${label}: ${cr} records customResourceStackId '${recorded}', expected the CloudFormation StackId '${CFN_STACK_ID}'")
    else
      echo "[verify] ${label}: ${cr} records the CloudFormation StackId"
    fi
  done
}

expect_full_import() { # usage: expect_full_import <log>
  local plain summary
  plain="$(sed 's/\x1b\[[0-9;]*m//g' "$1")"
  summary="$(printf '%s\n' "${plain}" | grep -E '^Summary: ' | tail -1 || true)"
  if [ -z "${summary}" ]; then
    echo "[verify] FAIL: the import printed no 'Summary:' line (its wording changed?)"
    exit 1
  fi
  echo "[verify] import ${summary}"
  if ! grep -q ' 0 not found' <<<"${summary}" || ! grep -q ' 0 failed' <<<"${summary}"; then
    echo "[verify] FAIL: the import did not adopt every resource"
    exit 1
  fi
}

echo "[verify] step 4b: plain cdkd import while the CloudFormation stack is live (#7478)"
PLAIN_IMPORT_LIVE=1
(cd "${TEST_DIR}" && env -u CDKD_TEST_UPDATE ${CLI} import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --yes) 2>&1 | tee "${WORK}/plain-import.log"
expect_full_import "${WORK}/plain-import.log"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/plain-state.json" --region "${REGION}" >/dev/null
expect_recorded_stack_id "${WORK}/plain-state.json" "step 4b: #7478"
(cd "${TEST_DIR}" && ${CLI} state orphan "${STACK}" --stack-region "${REGION}" \
  --state-bucket "${STATE_BUCKET}" --force)
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY} after state orphan" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
PLAIN_IMPORT_LIVE=0
expect_one_config "step 4b untouched (U)" "${BUCKET_U}" "${CFN_STACK_ID}" "v1/"
expect_one_config "step 4b untouched (D)" "${BUCKET_D}" "${CFN_STACK_ID}" ""

echo "[verify] step 5: cdkd import --migrate-from-cloudformation"
(cd "${TEST_DIR}" && env -u CDKD_TEST_UPDATE ${CLI} import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation \
  --yes) 2>&1 | tee "${WORK}/import.log"
expect_full_import "${WORK}/import.log"
assert_gone "CloudFormation stack ${STACK} still exists after the migration" \
  aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/state.json" --region "${REGION}" >/dev/null
expect_recorded_stack_id "${WORK}/state.json" "step 5: #7411"
expect_one_config "step 5 untouched (U)" "${BUCKET_U}" "${CFN_STACK_ID}" "v1/"
expect_one_config "step 5 untouched (D)" "${BUCKET_D}" "${CFN_STACK_ID}" ""

echo "[verify] step 6: cdkd deploy with CDKD_TEST_UPDATE=true (bucket U prefix v2/)"
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}") 2>&1 | tee "${WORK}/deploy.log"
expect_one_config "step 6 update (U)" "${BUCKET_U}" "${CFN_STACK_ID}" "v2/"
expect_one_config "step 6 unchanged (D)" "${BUCKET_D}" "${CFN_STACK_ID}" ""

echo "[verify] step 7: cdkd destroy --force"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/state-before-destroy.json" --region "${REGION}" >/dev/null
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
for bucket in "${BUCKET_U}" "${BUCKET_D}"; do
  LEFT="$(queue_configs "${bucket}")" || { FAILS+=("step 7: could not read ${bucket}'s notification configuration"); continue; }
  if [ "${LEFT}" != "0" ]; then
    FAILS+=("step 7: #7411: ${bucket} still holds queue configuration(s) after cdkd destroy: ${LEFT}")
  else
    echo "[verify] step 7: ${bucket} holds no queue configuration"
  fi
done
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
assert_gone "queue ${QUEUE_NAME} still exists after destroy" \
  aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
while read -r kind name; do
  case "${kind}" in
    function) assert_gone "handler function ${name} still exists after destroy" \
      aws lambda get-function --function-name "${name}" --region "${REGION}" ;;
    role) assert_gone "handler role ${name} still exists after destroy" \
      aws iam get-role --role-name "${name}" ;;
  esac
done < "${WORK}/handler-names"
echo "[verify] step 7 ok: state, queue, handler function and role gone"

if [ "${#FAILS[@]}" -gt 0 ]; then
  printf '[verify] FAIL: %s\n' "${FAILS[@]}"
  exit 1
fi

echo "[verify] step 8: delete the external buckets and the handler's log group"
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
sweep_stack_lambda_log_groups "${CFN_NAME_PREFIX}" "${REGION}"
LOG_GROUPS_LEFT="$(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "/aws/lambda/${CFN_NAME_PREFIX}-" \
  --query 'logGroups[].logGroupName' --output text)"
if [ -n "${LOG_GROUPS_LEFT}" ] && [ "${LOG_GROUPS_LEFT}" != "None" ]; then
  echo "[verify] FAIL: handler log group(s) left behind: ${LOG_GROUPS_LEFT}" >&2
  exit 1
fi
for bucket in "${BUCKET_U}" "${BUCKET_D}"; do
  aws s3 rb "s3://${bucket}" --force --region "${REGION}" >/dev/null
  assert_gone "external bucket ${bucket} still exists" aws s3api head-bucket --bucket "${bucket}" --region "${REGION}"
done

trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS — a custom resource adopted from CloudFormation (plain import or migration) keeps its CloudFormation StackId through update and destroy"
