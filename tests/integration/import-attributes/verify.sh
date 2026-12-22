#!/usr/bin/env bash
# Never assign AWS_PROFILE here: under `env -i` it would become empty, which the AWS CLI rejects.

set -euo pipefail
cd "$(dirname "$0")"

STACK="CdkdImportAttributesExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
POLICY_NAME="cdkd-import-attributes-example-policy"
# Must match LOG_GROUP_NAME in the stack.
LOG_GROUP_NAME="cdkd-import-attributes-example-8468"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
CLI="node ${LOCAL_DIST}"

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi

# head-object also returns 404 for a missing bucket, so check the bucket first or "state gone"
# always passes.
if ! bucket_err="$(aws s3api head-bucket --bucket "${STATE_BUCKET}" 2>&1 >/dev/null)"; then
  echo "FAIL: state bucket '${STATE_BUCKET}' is not reachable: ${bucket_err}" >&2
  echo "      (run \`cdkd bootstrap\` first, or check STATE_BUCKET / credentials)" >&2
  exit 1
fi

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
POLICY_ARN="arn:aws:iam::${ACCOUNT_ID}:policy/${POLICY_NAME}"

echo "==> region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"
echo "==> policy-arn=${POLICY_ARN}"

policy_state() {
  local err
  if err="$(aws iam get-policy --policy-arn "${POLICY_ARN}" 2>&1 >/dev/null)"; then
    echo present
    return 0
  fi
  case "${err}" in
    *NoSuchEntity*|*NotFound*|*"does not exist"*|*404*)
      echo absent
      return 0
      ;;
  esac
  echo "UNDETERMINED: aws iam get-policy failed without a not-found signal: ${err}" >&2
  return 2
}

log_group_state() {
  local out
  if ! out="$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP_NAME}" \
    --query 'logGroups[].logGroupName' --output text 2>&1)"; then
    echo "UNDETERMINED: aws logs describe-log-groups failed: ${out}" >&2
    return 2
  fi
  if printf '%s\n' ${out} | grep -qxF "${LOG_GROUP_NAME}"; then echo present; else echo absent; fi
  return 0
}

state_object_state() {
  local key="$1" err
  if err="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" 2>&1 >/dev/null)"; then
    echo present
    return 0
  fi
  case "${err}" in
    *404*|*"Not Found"*|*NoSuchKey*)
      echo absent
      return 0
      ;;
  esac
  echo "UNDETERMINED: aws s3api head-object ${key} failed without a not-found signal: ${err}" >&2
  return 2
}

CLEANED=0
cleanup() {
  if [ "${CLEANED}" -eq 1 ]; then return 0; fi
  CLEANED=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    ${CLI} state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  # Must stay unconditional: after `state orphan`, no cdkd state can reach these resources.
  aws iam delete-policy --policy-arn "${POLICY_ARN}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "${LOG_GROUP_NAME}" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" >/dev/null 2>&1
  set -eu
  return 0
}

echo "==> Pre-flight: assert no leftovers from an earlier run"
# Must run before the cleanup traps, which would delete a leftover this run never created.
PRE_POLICY="$(policy_state)"
if [ "${PRE_POLICY}" != "absent" ]; then
  echo "FAIL: ${POLICY_ARN} already exists on AWS — clean up before running" >&2
  exit 1
fi
PRE_LOG_GROUP="$(log_group_state)"
if [ "${PRE_LOG_GROUP}" != "absent" ]; then
  echo "FAIL: log group ${LOG_GROUP_NAME} already exists on AWS — clean up before running" >&2
  exit 1
fi
PRE_STATE="$(state_object_state "${STATE_KEY}")"
if [ "${PRE_STATE}" != "absent" ]; then
  echo "FAIL: cdkd state ${STATE_KEY} already exists — clean up before running" >&2
  exit 1
fi
echo "==> Pre-flight ok"

# A bash signal handler returns to the interrupted point, so each one must exit explicitly.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Phase 1: cdkd deploy ${STACK}"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose
echo "==> Phase 1 ok: deploy exited 0"

echo "==> Phase 2: capture + confirm the policy on AWS"
POST_DEPLOY="$(policy_state)"
if [ "${POST_DEPLOY}" != "present" ]; then
  echo "FAIL: ${POLICY_ARN} not found on AWS after deploy (probe said ${POST_DEPLOY})" >&2
  exit 1
fi
DEPLOYED_ARN="$(aws iam get-policy --policy-arn "${POLICY_ARN}" --query 'Policy.Arn' --output text)"
if [ "${DEPLOYED_ARN}" != "${POLICY_ARN}" ]; then
  echo "FAIL: AWS reports policy ARN '${DEPLOYED_ARN}', expected '${POLICY_ARN}'" >&2
  exit 1
fi
echo "==> Phase 2 ok: policy present at ${POLICY_ARN}"

echo "==> Phase 3: cdkd state orphan ${STACK} (drop state, keep the AWS resource)"
${CLI} state orphan "${STACK}" --state-bucket "${STATE_BUCKET}" --yes
ORPHANED_STATE="$(state_object_state "${STATE_KEY}")"
if [ "${ORPHANED_STATE}" != "absent" ]; then
  echo "FAIL: state ${STATE_KEY} still present after orphan (probe said ${ORPHANED_STATE})" >&2
  exit 1
fi
ORPHANED="$(policy_state)"
if [ "${ORPHANED}" != "present" ]; then
  echo "FAIL: orphan deleted the AWS policy (probe said ${ORPHANED}) — it must only drop state" >&2
  exit 1
fi
echo "==> Phase 3 ok: state gone, policy still live on AWS"

echo "==> Phase 4: cdkd import ${STACK} --resource Policy=${POLICY_ARN} --auto"
# Give the log group no `--resource` id: `--auto` resolving it is under test.
${CLI} import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --resource "Policy=${POLICY_ARN}" \
  --auto \
  --yes \
  --verbose
echo "==> Phase 4 ok: import exited 0"

echo "==> Phase 5: assert the imported state row"
STATE_JSON="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json)"
IMPORTED_PHYSICAL="$(printf '%s' "${STATE_JSON}" | python3 -c \
  'import sys, json; print(json.load(sys.stdin)["state"]["resources"]["Policy"]["physicalId"])')"
if [ "${IMPORTED_PHYSICAL}" != "${POLICY_ARN}" ]; then
  echo "FAIL: imported Policy.physicalId is '${IMPORTED_PHYSICAL}', expected '${POLICY_ARN}'" >&2
  exit 1
fi
echo "==> Phase 5 ok: Policy.physicalId=${IMPORTED_PHYSICAL}"

echo "==> Phase 6: KEY ASSERTION — imported attributes are persisted"
ATTR_COUNT="$(printf '%s' "${STATE_JSON}" | python3 -c \
  'import sys, json; print(len(json.load(sys.stdin)["state"]["resources"]["Policy"].get("attributes") or {}))')"
if [ "${ATTR_COUNT}" -eq 0 ]; then
  echo "FAIL: imported Policy.attributes is EMPTY — provider-returned attributes were dropped (issue #1098 regression)" >&2
  exit 1
fi
ATTR_POLICY_ARN="$(printf '%s' "${STATE_JSON}" | python3 -c \
  'import sys, json; print((json.load(sys.stdin)["state"]["resources"]["Policy"].get("attributes") or {}).get("PolicyArn", ""))')"
if [ "${ATTR_POLICY_ARN}" != "${POLICY_ARN}" ]; then
  echo "FAIL: imported Policy.attributes.PolicyArn is '${ATTR_POLICY_ARN}', expected '${POLICY_ARN}'" >&2
  exit 1
fi
echo "==> Phase 6 ok: attributes has ${ATTR_COUNT} key(s), PolicyArn=${ATTR_POLICY_ARN}"

echo "==> Phase 6b: go-to-k/cdkd#8468 — the log group is recorded on the deploy's route"
LOGS_ROW="$(printf '%s' "${STATE_JSON}" | python3 -c '
import sys, json
r = json.load(sys.stdin)["state"]["resources"].get("Logs") or {}
print(r.get("physicalId", ""), r.get("provisionedBy", ""))')"
if [ "${LOGS_ROW}" != "${LOG_GROUP_NAME} cc-api" ]; then
  echo "FAIL: imported Logs row is '${LOGS_ROW}', expected '${LOG_GROUP_NAME} cc-api' (go-to-k/cdkd#8468)" >&2
  exit 1
fi
echo "==> Phase 6b ok: Logs recorded cc-api by ${LOG_GROUP_NAME}"

echo "==> Phase 7: cdkd destroy ${STACK} --force"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
echo "==> Phase 7 ok: destroy exited 0"

POST_DESTROY="$(policy_state)"
if [ "${POST_DESTROY}" != "absent" ]; then
  echo "FAIL: ${POLICY_ARN} still exists after destroy (probe said ${POST_DESTROY})" >&2
  exit 1
fi
POST_DESTROY_LOG_GROUP="$(log_group_state)"
if [ "${POST_DESTROY_LOG_GROUP}" != "absent" ]; then
  echo "FAIL: log group ${LOG_GROUP_NAME} still exists after destroy (probe said ${POST_DESTROY_LOG_GROUP})" >&2
  exit 1
fi
FINAL_STATE="$(state_object_state "${STATE_KEY}")"
if [ "${FINAL_STATE}" != "absent" ]; then
  echo "FAIL: cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY} (probe said ${FINAL_STATE})" >&2
  exit 1
fi
echo "==> Phase 7 ok: policy gone from AWS, state file cleared"

trap - EXIT INT TERM
echo "==> PASS"
