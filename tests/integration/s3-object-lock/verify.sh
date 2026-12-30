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

REPO_ROOT="${PWD}/../../.."

# aws-cli's S3 model may lack DefaultEventHold and report None, so read it through the SDK from
# the repo root.
event_hold_days() { # $1 = bucket -> the DefaultEventHold.Days AWS holds, or empty
  ( cd "${REPO_ROOT}" && REGION="${REGION}" node --input-type=module -e "
import { S3Client, GetObjectLockConfigurationCommand } from '@aws-sdk/client-s3';
const client = new S3Client({ region: process.env.REGION });
const res = await client.send(new GetObjectLockConfigurationCommand({ Bucket: process.argv[1] }));
const hold = res.ObjectLockConfiguration?.Rule?.DefaultRetention?.DefaultEventHold;
process.stdout.write(String(hold?.Days ?? ''));
" "$1" ) || return 1
}

STACK="CdkdS3ObjectLockExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
BUCKET_NAME="cdkd-objectlock-test-${ACCOUNT_ID}"
LATE_BUCKET_NAME="cdkd-objectlock-late-${ACCOUNT_ID}"
PHASE2_LOG="$(mktemp -t cdkd-s3-object-lock-p2.XXXXXX)"
PHASE2C_LOG="$(mktemp -t cdkd-s3-object-lock-p2c.XXXXXX)"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws s3api delete-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${LATE_BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  rm -f "${PHASE2_LOG}" "${PHASE2C_LOG}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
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

echo "==> Phase 1: deploy bucket with Object Lock + default retention 1 day"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REFUSED node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-capture-observed-state

MODE_P1="$(aws s3api get-object-lock-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'ObjectLockConfiguration.Rule.DefaultRetention.Mode' --output text)"
DAYS_P1="$(aws s3api get-object-lock-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'ObjectLockConfiguration.Rule.DefaultRetention.Days' --output text)"
if [ "${MODE_P1}" != "GOVERNANCE" ] || [ "${DAYS_P1}" != "1" ]; then
  echo "FAIL: expected GOVERNANCE/1 after Phase 1, got ${MODE_P1}/${DAYS_P1}" >&2
  exit 1
fi
echo "    Object Lock active: GOVERNANCE, ${DAYS_P1} day"

HOLD_P1="$(event_hold_days "${BUCKET_NAME}")"
if [ "${HOLD_P1}" != "1" ]; then
  echo "FAIL: expected DefaultEventHold.Days=1 after Phase 1, got '${HOLD_P1}' — the template's" >&2
  echo "      DefaultEventHold never reached AWS (PR #3002 silent-drop regression)" >&2
  exit 1
fi
echo "    DefaultEventHold reached AWS: ${HOLD_P1} days"

CREATION_P1="$(aws s3api list-buckets \
  --query "Buckets[?Name=='${BUCKET_NAME}'].CreationDate | [0]" --output text)"
echo "    baseline bucket CreationDate=${CREATION_P1}"

LATE_CREATION_P1="$(aws s3api list-buckets \
  --query "Buckets[?Name=='${LATE_BUCKET_NAME}'].CreationDate | [0]" --output text)"
if [ -z "${LATE_CREATION_P1}" ] || [ "${LATE_CREATION_P1}" = "None" ]; then
  echo "FAIL: ${LATE_BUCKET_NAME} was not created in Phase 1" >&2
  exit 1
fi
if ! gone_probe aws s3api get-object-lock-configuration --bucket "${LATE_BUCKET_NAME}" --region "${REGION}"; then
  echo "FAIL: ${LATE_BUCKET_NAME} has Object Lock after Phase 1; the #5395 arm needs a bucket without it" >&2
  exit 1
fi
echo "    ${LATE_BUCKET_NAME}: no Object Lock (CreationDate=${LATE_CREATION_P1})"

echo "==> Phase 1b: drift on a bucket with no observed baseline must not report ObjectLockEnabled"
DRIFT_P1B="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || {
  echo "FAIL: cdkd drift exited non-zero on an untouched stack with no observed baseline (#6664):" >&2
  echo "${DRIFT_P1B}" >&2
  exit 1
}
if grep -q 'ObjectLockEnabled' <<<"${DRIFT_P1B}"; then
  echo "FAIL: cdkd drift reported ObjectLockEnabled as drift with no observed baseline (#6664):" >&2
  echo "${DRIFT_P1B}" >&2
  exit 1
fi
echo "    drift clean: no ObjectLockEnabled drift without a baseline"

echo "==> Phase 1c: revert a refused update that would add Object Lock to ${LATE_BUCKET_NAME}"
# Made by hand, so the revert must leave it.
aws s3api put-bucket-notification-configuration --bucket "${LATE_BUCKET_NAME}" --region "${REGION}" \
  --notification-configuration '{"EventBridgeConfiguration":{}}'
set +e
env -u CDKD_TEST_UPDATE CDKD_TEST_REFUSED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback
P1C_RC=$?
set -e
if [ "${P1C_RC}" -eq 0 ]; then
  echo "FAIL: Phase 1c deploy succeeded, but S3 should have refused the notification" >&2
  exit 1
fi
if ! gone_probe aws s3api get-object-lock-configuration --bucket "${LATE_BUCKET_NAME}" --region "${REGION}"; then
  echo "FAIL: Phase 1c premise broken: the refused update already turned Object Lock on" >&2
  exit 1
fi
P1C_REVERT="$(node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
  echo "FAIL: Phase 1c revert failed:" >&2
  echo "${P1C_REVERT}" >&2
  exit 1
}
echo "${P1C_REVERT}"
if ! grep -q 'LateFlagBucket reverted successfully' <<<"${P1C_REVERT}"; then
  echo "FAIL: Phase 1c did not revert LateFlagBucket, so it proves nothing" >&2
  exit 1
fi
if ! gone_probe aws s3api get-object-lock-configuration --bucket "${LATE_BUCKET_NAME}" --region "${REGION}"; then
  echo "FAIL: the revert turned Object Lock on for ${LATE_BUCKET_NAME} (go-to-k/cdkd#9806)" >&2
  exit 1
fi
P1C_EVENTBRIDGE="$(aws s3api get-bucket-notification-configuration --bucket "${LATE_BUCKET_NAME}" \
  --region "${REGION}" --output json)"
if ! grep -q 'EventBridgeConfiguration' <<<"${P1C_EVENTBRIDGE}"; then
  echo "FAIL: the revert removed the hand-made EventBridge setting of ${LATE_BUCKET_NAME}" >&2
  exit 1
fi
echo "    ${LATE_BUCKET_NAME}: still no Object Lock after the revert, EventBridge setting kept"

echo "==> Phase 2: re-deploy raising default retention 1 -> 5 days"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2_LOG}"

DAYS_P2="$(aws s3api get-object-lock-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'ObjectLockConfiguration.Rule.DefaultRetention.Days' --output text)"
if [ "${DAYS_P2}" != "5" ]; then
  echo "FAIL: expected retention Days=5 after Phase 2, got ${DAYS_P2}" >&2
  exit 1
fi
echo "    retention raised to ${DAYS_P2} days"

HOLD_P2="$(event_hold_days "${BUCKET_NAME}")"
if [ "${HOLD_P2}" != "3" ]; then
  echo "FAIL: expected DefaultEventHold.Days=3 after Phase 2, got '${HOLD_P2}'" >&2
  exit 1
fi
echo "    DefaultEventHold raised in place to ${HOLD_P2} days"

CREATION_P2="$(aws s3api list-buckets \
  --query "Buckets[?Name=='${BUCKET_NAME}'].CreationDate | [0]" --output text)"
if [ "${CREATION_P1}" != "${CREATION_P2}" ]; then
  echo "FAIL: bucket was REPLACED (CreationDate ${CREATION_P1} -> ${CREATION_P2})" >&2
  exit 1
fi
echo "    bucket identity preserved (CreationDate unchanged) — no replacement"

DRIFT_P2="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || {
  echo "FAIL: cdkd drift exited non-zero after the Phase 2 update:" >&2
  echo "${DRIFT_P2}" >&2
  exit 1
}
echo "    drift clean after the Phase 2 update"

if ! sed $'s/\x1b\\[[0-9;]*m//g' "${PHASE2_LOG}" | grep -qF "Object Lock was NOT enabled on the existing bucket ${LATE_BUCKET_NAME}"; then
  echo "FAIL: Phase 2 did not warn that the top-level ObjectLockEnabled was not applied to ${LATE_BUCKET_NAME} (#5395)" >&2
  exit 1
fi
echo "    Phase 2 warned that ObjectLockEnabled was not applied to ${LATE_BUCKET_NAME}"
LATE_CREATION_P2="$(aws s3api list-buckets \
  --query "Buckets[?Name=='${LATE_BUCKET_NAME}'].CreationDate | [0]" --output text)"
if [ "${LATE_CREATION_P1}" != "${LATE_CREATION_P2}" ]; then
  echo "FAIL: ${LATE_BUCKET_NAME} was REPLACED (CreationDate ${LATE_CREATION_P1} -> ${LATE_CREATION_P2})" >&2
  exit 1
fi
if ! gone_probe aws s3api get-object-lock-configuration --bucket "${LATE_BUCKET_NAME}" --region "${REGION}"; then
  echo "FAIL: ${LATE_BUCKET_NAME} gained Object Lock in Phase 2; CloudFormation leaves it off (#5395)" >&2
  exit 1
fi
echo "    ${LATE_BUCKET_NAME}: same bucket, still no Object Lock"

echo "==> Phase 2b: suspend ${LATE_BUCKET_NAME} versioning with ObjectLockEnabled still declared"
CDKD_TEST_UPDATE=true CDKD_TEST_SUSPEND=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

LATE_VERSIONING="$(aws s3api get-bucket-versioning --bucket "${LATE_BUCKET_NAME}" --region "${REGION}" \
  --query 'Status' --output text)"
if [ "${LATE_VERSIONING}" != "Suspended" ]; then
  echo "FAIL: ${LATE_BUCKET_NAME} versioning is '${LATE_VERSIONING}', expected Suspended: the top-level" >&2
  echo "      ObjectLockEnabled was never applied, so it must not block the suspend (#5395)" >&2
  exit 1
fi
echo "    ${LATE_BUCKET_NAME}: versioning Suspended (no Object Lock blocked it)"

echo "==> Phase 2c: deploy ObjectLockConfiguration.Rule: {} -- must be refused, retention kept"
if CDKD_TEST_UPDATE=true CDKD_TEST_SUSPEND=true CDKD_TEST_EMPTY_RULE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${PHASE2C_LOG}" 2>&1; then
  echo "FAIL: the Rule: {} deploy exited 0; CloudFormation refuses this template (#7868):" >&2
  cat "${PHASE2C_LOG}" >&2
  exit 1
fi
if ! sed $'s/\x1b\\[[0-9;]*m//g' "${PHASE2C_LOG}" | grep -qF "ObjectLockConfiguration.Rule is empty: it declares none of DefaultRetention"; then
  echo "FAIL: the Rule: {} deploy failed without cdkd's empty-struct refusal (#7868):" >&2
  cat "${PHASE2C_LOG}" >&2
  exit 1
fi
MODE_P2C="$(aws s3api get-object-lock-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'ObjectLockConfiguration.Rule.DefaultRetention.Mode' --output text)"
DAYS_P2C="$(aws s3api get-object-lock-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'ObjectLockConfiguration.Rule.DefaultRetention.Days' --output text)"
if [ "${MODE_P2C}" != "GOVERNANCE" ] || [ "${DAYS_P2C}" != "5" ]; then
  echo "FAIL: expected GOVERNANCE/5 kept after the refused Rule: {} deploy, got ${MODE_P2C}/${DAYS_P2C} (#7868)" >&2
  exit 1
fi
HOLD_P2C="$(event_hold_days "${BUCKET_NAME}")"
if [ "${HOLD_P2C}" != "3" ]; then
  echo "FAIL: expected DefaultEventHold.Days=3 kept after the refused Rule: {} deploy, got '${HOLD_P2C}' (#7868)" >&2
  exit 1
fi
echo "    Rule: {} refused; retention kept at ${MODE_P2C}/${DAYS_P2C} days, hold ${HOLD_P2C} days"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "bucket ${BUCKET_NAME} still exists after destroy" aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}"
echo "    bucket deleted"
assert_gone "bucket ${LATE_BUCKET_NAME} still exists after destroy" aws s3api head-bucket --bucket "${LATE_BUCKET_NAME}" --region "${REGION}"
echo "    ${LATE_BUCKET_NAME} deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — S3 Object Lock CREATE + in-place retention UPDATE + empty-Rule refusal + destroy, all phases passed"
