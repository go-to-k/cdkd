#!/usr/bin/env bash
#
# End-to-end real-AWS validation that a custom resource adopted by
# `cdkd import --migrate-from-cloudformation` keeps the request StackId its
# handler wrote under (issue #7411), and so does one adopted by a PLAIN
# `cdkd import` from the same-named, still-live CloudFormation stack (#7478).
#
# CDK's `Custom::S3BucketNotifications` on an IMPORTED bucket tags each
# configuration it writes `<StackId>-<hash>` and, on Delete, removes only the
# configurations under its own `<StackId>-` prefix. A migrated record without
# `customResourceStackId` sent cdkd's legacy `stack/cdkd-<logicalId>/cdkd`
# value instead, so `cdkd destroy` left the CloudFormation-era configuration on
# the bucket.
#
# Flow:
#   1. Build cdkd; install the fixture's pinned aws-cdk.
#   2. Pre-flight: no CloudFormation stack, no cdkd state, no fixture buckets
#      or queue.
#   3. Create the two external buckets (U and D).
#   4. `cdk deploy`: each bucket holds ONE queue configuration whose Id starts
#      with the CloudFormation StackId (the premise).
#   4b. Plain `cdkd import --yes` (no flags) while the CloudFormation stack is
#      still live: both custom resources record `customResourceStackId` = the
#      CloudFormation StackId (#7478). Then `cdkd state orphan` hands sole
#      ownership back to CloudFormation (AWS untouched) for step 5. The
#      update/destroy effect of the recorded value is steps 6-7's, which read
#      the same field.
#   5. `cdkd import --migrate-from-cloudformation --yes`: both custom resources
#      record `customResourceStackId` = that StackId; the buckets are untouched.
#   6. `cdkd deploy` with CDKD_TEST_UPDATE=true (bucket U's prefix v1/ -> v2/):
#      bucket U holds exactly ONE configuration, the v2/ one, under the
#      CloudFormation StackId prefix; bucket D is unchanged.
#   7. `cdkd destroy --force`: NEITHER bucket holds a queue configuration
#      (bucket D's is the one CloudFormation wrote, removed only when the
#      Delete carries the CloudFormation StackId); gone-probes for the stack's
#      own resources and the state file.
#   8. Delete the external buckets.
#
# Steps 4b-7 collect their #7411 / #7478 assertions and fail after step 7, so a
# run on pre-fix code still reaches (and reports) the destroy arm.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/import-migrate-custom-resource-stackid"
CLI="node ${REPO_ROOT}/dist/cli.js"
# The notifications handler's Lambda log group (`sweep_stack_lambda_log_groups`):
# Lambda creates it on first invoke and no stack owns it.
. "${REPO_ROOT}/tests/integration/cr-log-groups.sh"

STACK="CdkdImportMigrateCrStackIdExample"
# CloudFormation cuts the stack name to 25 characters in the physical names it
# generates, so the CFn-era handler's log group is
# `/aws/lambda/CdkdImportMigrateCrStackI-<logicalId>-<hash>`, outside the
# `${STACK}-` sweep.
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
# 1 while step 4b's plain-import record and the live CloudFormation stack BOTH
# own the stack's resources: cleanup must then drop the cdkd record WITHOUT
# deleting anything, and let CloudFormation delete them (its custom-resource
# Delete needs the handler cdkd destroy would remove first).
PLAIN_IMPORT_LIVE=0

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# The import writes cdkd state BEFORE it retires the CloudFormation stack, so
# one of the two owns the stack's resources at every point: destroy through
# whichever holds them. The handler function and role carry CloudFormation-
# generated names, recorded in ${WORK}/handler-names after step 4 so a run that
# lost both records still sweeps them; the queue and buckets have fixed names.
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
  # Never cdkd destroy while CloudFormation still owns the resources too: it
  # would delete the handler CloudFormation's own custom-resource Delete needs.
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

# Prints `<count> <id>|<filter prefix>|<events> ...` for the bucket's queue
# configurations, sorted; `0` when it holds none. A failed read fails the run.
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

# Asserts the bucket holds exactly ONE queue configuration whose Id starts with
# "<want_stack_id>-" and whose prefix filter is <want_prefix> (empty: none).
# Collects a failure in FAILS rather than exiting.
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
# The premise: CloudFormation tagged each configuration with its own StackId.
expect_one_config "step 4 premise (U)" "${BUCKET_U}" "${CFN_STACK_ID}" "v1/"
expect_one_config "step 4 premise (D)" "${BUCKET_D}" "${CFN_STACK_ID}" ""
if [ "${#FAILS[@]}" -gt 0 ]; then
  printf '[verify] FAIL: %s\n' "${FAILS[@]}"
  exit 1
fi
echo "[verify] step 4 ok: StackId=${CFN_STACK_ID}"

# Appends a FAILS entry per custom resource whose record (read from the state
# file $1) does not carry customResourceStackId = the CloudFormation StackId.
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

# Prints the import log's `Summary:` line, failing the run when it is missing
# or the import did not adopt every resource.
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
# Hand the resources back to CloudFormation alone; AWS is not touched.
(cd "${TEST_DIR}" && ${CLI} state orphan "${STACK}" --stack-region "${REGION}" \
  --state-bucket "${STATE_BUCKET}" --force)
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY} after state orphan" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
PLAIN_IMPORT_LIVE=0
# The plain import must not have touched the buckets.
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
# The migration must not touch the buckets (Retain, then DeleteStack).
expect_one_config "step 5 untouched (U)" "${BUCKET_U}" "${CFN_STACK_ID}" "v1/"
expect_one_config "step 5 untouched (D)" "${BUCKET_D}" "${CFN_STACK_ID}" ""

echo "[verify] step 6: cdkd deploy with CDKD_TEST_UPDATE=true (bucket U prefix v2/)"
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}") 2>&1 | tee "${WORK}/deploy.log"
# The Update sends the recorded StackId, so the new configuration is tagged
# with the CloudFormation one and replaces the v1/ one (no stale v1/ beside it).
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
