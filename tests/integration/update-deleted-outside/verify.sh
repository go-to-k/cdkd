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

STACK="CdkdUpdateDeletedOutsideExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"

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
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws kinesis delete-stream --stream-name "${STACK}-stream" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3tables delete-table-bucket --region "${REGION}" --table-bucket-arn \
    "arn:aws:s3tables:${REGION}:$(aws sts get-caller-identity --query Account --output text):bucket/cdkdupdatedeletedoutsideexample-$(aws sts get-caller-identity --query Account --output text)" \
    >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "/cdkd-integ/${STACK}/pointer" --region "${REGION}" >/dev/null 2>&1 || true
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
  rm -rf "${LOG_DIR}"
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
echo "    OK: Target ${TARGET_URL##*/} and Survivor ${SURVIVOR_URL##*/} deployed"

echo "==> Phase 2: clear Reader's RedrivePolicy, then delete Target out of band"
aws sqs set-queue-attributes --queue-url "${READER_URL}" --attributes '{"RedrivePolicy":""}' \
  --region "${REGION}"
aws ssm put-parameter --name "${POINTER_NAME}" --value "changed-out-of-band" --overwrite \
  --region "${REGION}" >/dev/null
aws sqs delete-queue --queue-url "${TARGET_URL}" --region "${REGION}"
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

echo "==> Phase 2b: cdkd drift --revert with Target deleted and Reader drifted"
REVERT_LOG="${LOG_DIR}/phase2b.log"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${REVERT_LOG}" 2>&1
RC=$?
set -e
cat "${REVERT_LOG}"
if [ "${RC}" -ne 2 ]; then
  echo "FAIL (#8655): drift --revert exited ${RC}, expected 2" >&2
  exit 1
fi
if ! grep -qF 'Target (AWS::SQS::Queue): NOT reverted' "${REVERT_LOG}"; then
  echo "FAIL: drift --revert did not refuse Target as deleted" >&2
  exit 1
fi
if ! grep -qF 'Reader (AWS::SQS::Queue): refused to revert — its revert would send the id of Target (AWS::SQS::Queue)' "${REVERT_LOG}"; then
  echo "FAIL (#8655): Reader's revert naming the deleted Target was not refused by name" >&2
  exit 1
fi
if grep -qF 'Dead letter target does not exist' "${REVERT_LOG}"; then
  echo "FAIL (#8655): Reader's revert reached SQS with the deleted Target's ARN" >&2
  exit 1
fi
if grep -qF 'to retry' "${REVERT_LOG}"; then
  echo "FAIL (#8655): drift --revert still advises a retry that cannot succeed while Target is gone" >&2
  exit 1
fi
READER_REDRIVE="$(queue_attr "${READER_URL}" RedrivePolicy)"
if [ "${READER_REDRIVE}" != "None" ] && [ -n "${READER_REDRIVE}" ]; then
  echo "FAIL (#8655): Reader's RedrivePolicy changed in AWS: '${READER_REDRIVE}'" >&2
  exit 1
fi
if ! grep -qF 'Pointer (AWS::SSM::Parameter): refused to revert — its revert would send the id of Target (AWS::SQS::Queue)' "${REVERT_LOG}"; then
  echo "FAIL (#8655): Pointer's revert, which would send the deleted Target's queue URL, was not refused by name" >&2
  exit 1
fi
if [ "$(pointer_value)" != "changed-out-of-band" ]; then
  echo "FAIL (#8655): Pointer's value changed in AWS" >&2
  exit 1
fi
echo "    OK: Reader's and Pointer's reverts refused naming the deleted Target, no retry advice, both unchanged"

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
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"

echo "[verify] PASS — a failed update of a resource deleted outside cdkd names it with the remedy, keeps no --revert-failed record, and the remedy converges"
