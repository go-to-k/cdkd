#!/usr/bin/env bash

set -euo pipefail

# Rejects a non-aws first arg: after a forgotten description, the shell's "command not found"
# would pass as "gone".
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

# Re-creating a just-deleted name answers OperationAborted (seconds same-region, >10 min
# cross-region). us-east-1 rejects --create-bucket-configuration.
plant_bucket() { # usage: plant_bucket <bucket> <region>
  local bucket="$1" region="$2" attempt out
  local cbc=""
  [ "${region}" = "us-east-1" ] || cbc="--create-bucket-configuration LocationConstraint=${region}"
  for attempt in 1 2 3 4 5 6; do
    if out="$(aws s3api create-bucket --bucket "${bucket}" --region "${region}" ${cbc} 2>&1)"; then
      return 0
    fi
    if ! grep -qF 'OperationAborted' <<<"${out}"; then
      echo "FAIL: plant_bucket ${bucket} in ${region}: ${out}" >&2
      return 1
    fi
    echo "    (S3 namespace still settling, attempt ${attempt}/6)"
    sleep 15
  done
  echo "FAIL: plant_bucket ${bucket} in ${region}: still OperationAborted after 6 attempts" >&2
  return 1
}

assert_gone_eventually() { # usage: assert_gone_eventually "<desc>" aws s3api head-bucket ...
  local desc="$1"; shift
  local attempt
  for attempt in $(seq 1 10); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 3
  done
  echo "FAIL: ${desc} (still present after 10 probes over ~30s)" >&2
  exit 1
}

cd "$(dirname "$0")"
. ../revert-identity.sh
REVERT_DIR=""

STACK="CdkdS3LifecycleExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
BUCKET_NAME="cdkd-lifecycle-test-${ACCOUNT_ID}"
LEGACY_BUCKET="cdkd-lifecycle-legacy-${ACCOUNT_ID}"
EB_TRUE_BUCKET="cdkd-lifecycle-ebtrue-${ACCOUNT_ID}"
ALIAS_BUCKET="cdkd-lifecycle-alias-${ACCOUNT_ID}"
EB_MALFORMED_BUCKET="cdkd-lifecycle-ebmalformed-${ACCOUNT_ID}"
NOTIFY_TOPIC_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:cdkd-lifecycle-notify-${ACCOUNT_ID}"

XR_REGION="us-west-2"
if [ "${REGION}" = "${XR_REGION}" ]; then
  XR_REGION="us-east-2"
fi

CC_ARM_STACK_XR="CdkdS3LifecycleCcArmXr"
CC_ARM_STACK_OK="CdkdS3LifecycleCcArmOk"
CC_ARM_STACK_ID="CdkdS3LifecycleCcArmId"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${P2F_DIR:-}" ]; then
    rm -rf "${P2F_DIR}"
  fi
  if [ -n "${REVERT_DIR:-}" ]; then
    rm -f "${REVERT_DIR}"/revert-ids-2r-before "${REVERT_DIR}"/revert-ids-2r-after "${REVERT_DIR}"/revert-2r.log
    rmdir "${REVERT_DIR}" 2>/dev/null
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${IDENTITY_MARKER_VERSION:-}" ]; then
    aws s3api delete-object --bucket "${BUCKET_NAME}" --region "${REGION}" \
      --key "${IDENTITY_MARKER_KEY:-}" --version-id "${IDENTITY_MARKER_VERSION}" >/dev/null 2>&1 || true
  fi
  aws s3api delete-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${LEGACY_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${EB_TRUE_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${ALIAS_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${EB_MALFORMED_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws sns delete-topic --topic-arn "${NOTIFY_TOPIC_ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1 || true
  fi
  # Keep all cleanup in this one handler: a second EXIT trap would replace it. Guard per-run vars,
  # since cleanup also runs before they are set.
  if [ -n "${XR_ARM_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${XR_ARM_BUCKET}" --region "${XR_REGION:-}" >/dev/null 2>&1 || true
  fi
  if [ -n "${SR_ARM_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${SR_ARM_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${CC_ARM_XR_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${CC_ARM_XR_BUCKET}" --region "${XR_REGION:-}" >/dev/null 2>&1 || true
  fi
  if [ -n "${CC_ARM_OK_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${CC_ARM_OK_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${CC_ARM_ID_BUCKET:-}" ]; then
    aws s3api delete-bucket-policy --bucket "${CC_ARM_ID_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
    aws s3api delete-bucket --bucket "${CC_ARM_ID_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${CC_ARM_ID_CLEAN_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${CC_ARM_ID_CLEAN_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  # Assign this scratch dir inside the arm only: cleanup also runs pre-run and would remove one
  # made at load time.
  if [ -n "${CC_ARM_ID_WORKDIR:-}" ]; then
    rm -rf "${CC_ARM_ID_WORKDIR}" >/dev/null 2>&1 || true
  fi
  if [ -n "${DEP_ARM_ID_BUCKET:-}" ]; then
    aws s3api delete-bucket-policy --bucket "${DEP_ARM_ID_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
    aws s3api delete-bucket --bucket "${DEP_ARM_ID_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${DEP_ARM_ID_CLEAN_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${DEP_ARM_ID_CLEAN_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${DEP_ARM_OLD_BUCKET:-}" ]; then
    aws s3api delete-bucket-policy --bucket "${DEP_ARM_OLD_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
    aws s3api delete-bucket --bucket "${DEP_ARM_OLD_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${DEP_ARM_NEW_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${DEP_ARM_NEW_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${DEP_ARM_RB_BUCKET:-}" ]; then
    aws s3api delete-bucket-policy --bucket "${DEP_ARM_RB_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
    aws s3api delete-bucket --bucket "${DEP_ARM_RB_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${DEP_ARM_ID_WORKDIR:-}" ]; then
    rm -rf "${DEP_ARM_ID_WORKDIR}" >/dev/null 2>&1 || true
  fi
  if [ -n "${RN_OLD_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${RN_OLD_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${RN_NEW_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${RN_NEW_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${RL_OLD_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${RL_OLD_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${RL_NEW_BUCKET:-}" ]; then
    aws s3api delete-bucket --bucket "${RL_NEW_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # Unconditional: the pre-run cleanup must also sweep records left by an interrupted run.
    for cc_arm_stack in "${CC_ARM_STACK_XR}" "${CC_ARM_STACK_OK}" "${CC_ARM_STACK_ID}"; do
      # Recursive: state destroy also writes deployments/ event objects, which the orphan scan
      # reports as leaks.
      aws s3 rm --recursive "s3://${STATE_BUCKET}/cdkd/${cc_arm_stack}/" >/dev/null 2>&1 || true
    done
  fi
  set -eu
}

P2F_DIR=""   # phases 2f-2i's scratch dir; empty until a phase makes it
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

# Per-run bucket names: a name that existed in one region cannot be re-created in another for >10
# minutes.
SR_ARM_BUCKET="cdkd-lifecycle-sr-${ACCOUNT_ID}-$(date -u +%s)"
echo "==> Phase 0b: cdkd must REFUSE to create over ${SR_ARM_BUCKET}, already owned in ${REGION}"
plant_bucket "${SR_ARM_BUCKET}" "${REGION}"

# get-bucket-location reports an empty constraint (text output: None) for us-east-1.
SR_LOC="$(aws s3api get-bucket-location --bucket "${SR_ARM_BUCKET}" \
  --query 'LocationConstraint' --output text)"
[ "${SR_LOC}" = "None" ] && SR_LOC="us-east-1"
if [ "${SR_LOC}" != "${REGION}" ]; then
  echo "FAIL phase 0b premise: arm bucket should be in ${REGION}, got '${SR_LOC}'" >&2
  exit 1
fi
SR_MARKER="phase0b-$(date -u +%s)"
aws s3api put-bucket-tagging --bucket "${SR_ARM_BUCKET}" --region "${REGION}" \
  --tagging "TagSet=[{Key=cdkd-integ-marker,Value=${SR_MARKER}}]" || {
  echo "FAIL phase 0b premise: could not tag ${SR_ARM_BUCKET}" >&2
  exit 1
}

set +e
SR_OUT="$(CDKD_XR_ARM_BUCKET="${SR_ARM_BUCKET}" env -u CDKD_TEST_UPDATE \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
SR_RC=$?
set -e
printf '%s\n' "${SR_OUT}"

if [ "${SR_RC}" -eq 0 ]; then
  echo "FAIL phase 0b: deploy SUCCEEDED over ${SR_ARM_BUCKET}, which already held the name -- cdkd took an existing bucket over" >&2
  exit 1
fi
# Short -F needles on flattened output: grep is line-based and a long phrase can straddle a logger
# line wrap.
SR_FLAT="$(printf '%s' "${SR_OUT}" | tr '\n' ' ' | tr -s ' ')"
for needle in 'XrArmBucket (AWS::S3::Bucket) is created with BucketName' \
  "(${SR_ARM_BUCKET}) already holds that name" \
  'Nothing was created.' 'Choose a name no other resource holds'; do
  if ! grep -qF -- "${needle}" <<<"${SR_FLAT}"; then
    echo "FAIL phase 0b: refusal output lacks message fragment: ${needle}" >&2
    exit 1
  fi
done
for needle in 'S3 answered 301' 'S3 answered 403'; do
  if grep -qF -- "${needle}" <<<"${SR_FLAT}"; then
    echo "FAIL phase 0b: the refusal took the '${needle}' arm for a bucket in this region" >&2
    exit 1
  fi
done

SR_TAG="$(aws s3api get-bucket-tagging --bucket "${SR_ARM_BUCKET}" --region "${REGION}" \
  --query "TagSet[?Key=='cdkd-integ-marker'].Value | [0]" --output text 2>&1)" || SR_TAG="<get-bucket-tagging failed: ${SR_TAG}>"
if [ "${SR_TAG}" != "${SR_MARKER}" ]; then
  echo "FAIL phase 0b: ${SR_ARM_BUCKET} was not left untouched by the refused deploy (marker tag '${SR_TAG}', expected '${SR_MARKER}')" >&2
  exit 1
fi

SR_STATE_ERR="$(mktemp)"
set +e
SR_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>"${SR_STATE_ERR}")"
SR_STATE_RC=$?
set -e
SR_STATE_STDERR="$(cat "${SR_STATE_ERR}")"
rm -f "${SR_STATE_ERR}"
if [ "${SR_STATE_RC}" -eq 0 ]; then
  SR_STATE_ARM="$(printf '%s' "${SR_STATE}" | jq -r '(.resources // {}) | has("XrArmBucket")')" || {
    echo "FAIL phase 0b: could not parse s3://${STATE_BUCKET}/${STATE_KEY} as JSON" >&2
    exit 1
  }
  if [ "${SR_STATE_ARM}" != "false" ]; then
    echo "FAIL phase 0b: the state record holds XrArmBucket after a refused create (has=${SR_STATE_ARM})" >&2
    exit 1
  fi
# Match the literal (404) so a stray 404 in a request id cannot pass.
elif ! grep -qF '(404)' <<<"${SR_STATE_STDERR}" && ! grep -qF 'NoSuchKey' <<<"${SR_STATE_STDERR}"; then
  echo "FAIL phase 0b: could not read s3://${STATE_BUCKET}/${STATE_KEY} to check it: ${SR_STATE_STDERR}" >&2
  exit 1
fi

SR_JOURNAL_ERR="$(mktemp)"
set +e
SR_JOURNAL="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - 2>"${SR_JOURNAL_ERR}")"
SR_JOURNAL_RC=$?
set -e
SR_JOURNAL_STDERR="$(cat "${SR_JOURNAL_ERR}")"
rm -f "${SR_JOURNAL_ERR}"
if [ "${SR_JOURNAL_RC}" -eq 0 ]; then
  SR_JOURNAL_ARM="$(printf '%s' "${SR_JOURNAL}" | jq -r '[.segments[]? | (.failedOperations // [])[] | select(.logicalId == "XrArmBucket")] | length')" || {
    echo "FAIL phase 0b: could not parse s3://${STATE_BUCKET}/${JOURNAL_KEY} as JSON" >&2
    exit 1
  }
  if [ "${SR_JOURNAL_ARM}" != "0" ]; then
    echo "FAIL phase 0b: the rollback journal records the refused XrArmBucket create as a failed op (${SR_JOURNAL_ARM}x)" >&2
    exit 1
  fi
elif ! grep -qF '(404)' <<<"${SR_JOURNAL_STDERR}" && ! grep -qF 'NoSuchKey' <<<"${SR_JOURNAL_STDERR}"; then
  echo "FAIL phase 0b: could not read s3://${STATE_BUCKET}/${JOURNAL_KEY} to check it: ${SR_JOURNAL_STDERR}" >&2
  exit 1
fi
echo "    OK: refused (rc=${SR_RC}), ${SR_ARM_BUCKET} untouched, no state record holds XrArmBucket, no journal record of it"

echo "==> Phase 0b teardown"
cleanup
assert_gone_eventually "phase 0b teardown: ${SR_ARM_BUCKET} survived cleanup" \
  aws s3api head-bucket --bucket "${SR_ARM_BUCKET}" --region "${REGION}"

XR_ARM_BUCKET="cdkd-lifecycle-xr-${ACCOUNT_ID}-$(date -u +%s)"
echo "==> Phase 0: cdkd must REFUSE to create ${XR_ARM_BUCKET}, owned in ${XR_REGION}"
plant_bucket "${XR_ARM_BUCKET}" "${XR_REGION}"

XR_LOC="$(aws s3api get-bucket-location --bucket "${XR_ARM_BUCKET}" \
  --query 'LocationConstraint' --output text)"
if [ "${XR_LOC}" != "${XR_REGION}" ]; then
  echo "FAIL phase 0 premise: colliding bucket should be in ${XR_REGION}, got '${XR_LOC}'" >&2
  exit 1
fi

set +e
XR_OUT="$(CDKD_XR_ARM_BUCKET="${XR_ARM_BUCKET}" env -u CDKD_TEST_UPDATE \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
XR_RC=$?
set -e
printf '%s\n' "${XR_OUT}"

if [ "${XR_RC}" -eq 0 ]; then
  echo "FAIL phase 0: deploy SUCCEEDED while ${XR_ARM_BUCKET} lives in ${XR_REGION} -- cdkd adopted a foreign-region bucket" >&2
  exit 1
fi
XR_FLAT="$(printf '%s' "${XR_OUT}" | tr '\n' ' ' | tr -s ' ')"
for needle in 'XrArmBucket (AWS::S3::Bucket) is created with BucketName' \
  "BucketName ${XR_ARM_BUCKET}, and S3 answered 301 for that bucket" \
  'already exists in another region' 'Nothing was created.'; do
  if ! grep -qF -- "${needle}" <<<"${XR_FLAT}"; then
    echo "FAIL phase 0: refusal output lacks message fragment: ${needle}" >&2
    exit 1
  fi
done
if grep -qF -- 'Refusing to adopt existing S3 bucket' <<<"${XR_FLAT}"; then
  echo "FAIL phase 0: the issue #2227 CreateBucket-side guard fired, so the pre-create lookup let the name through as free" >&2
  exit 1
fi
echo "    OK: refused (rc=${XR_RC}) before CreateBucket: S3 answered 301 for ${XR_ARM_BUCKET}"

echo "==> Phase 0 teardown"
cleanup
# This XR_REGION bucket is outside the region-scoped sweeps and orphan scan, so a failed delete
# would leak silently.
assert_gone_eventually "phase 0 teardown: ${XR_ARM_BUCKET} survived cleanup in ${XR_REGION}" \
  aws s3api head-bucket --bucket "${XR_ARM_BUCKET}" --region "${XR_REGION}"

# State is hand-planted to mimic pre-guard records; arm OK is the control proving this shape
# really deletes via Cloud Control.
CC_ARM_STAMP="$(date -u +%s)"
CC_ARM_OK_BUCKET="cdkd-lifecycle-ccok-${ACCOUNT_ID}-${CC_ARM_STAMP}"
CC_ARM_XR_BUCKET="cdkd-lifecycle-ccxr-${ACCOUNT_ID}-${CC_ARM_STAMP}"

write_cc_arm_state() { # usage: write_cc_arm_state <stackName> <bucketName>
  local stack_name="$1" bucket_name="$2"
  printf '%s' "{
  \"version\": 9,
  \"stackName\": \"${stack_name}\",
  \"region\": \"${REGION}\",
  \"resources\": {
    \"CcArmBucket\": {
      \"physicalId\": \"${bucket_name}\",
      \"resourceType\": \"AWS::S3::Bucket\",
      \"properties\": { \"BucketName\": \"${bucket_name}\" },
      \"dependencies\": [],
      \"provisionedBy\": \"cc-api\"
    }
  },
  \"outputs\": {},
  \"lastModified\": $(( CC_ARM_STAMP * 1000 ))
}" | aws s3 cp - "s3://${STATE_BUCKET}/cdkd/${stack_name}/${REGION}/state.json"
}

# Two buckets, one denied: a one-resource stack cannot tell a conditional guard row from an
# unconditional one.
write_cc_arm_state_pair() { # usage: write_cc_arm_state_pair <stackName> <deniedBucket> <cleanBucket>
  local stack_name="$1" denied_bucket="$2" clean_bucket="$3"
  printf '%s' "{
  \"version\": 9,
  \"stackName\": \"${stack_name}\",
  \"region\": \"${REGION}\",
  \"resources\": {
    \"CcArmBucket\": {
      \"physicalId\": \"${denied_bucket}\",
      \"resourceType\": \"AWS::S3::Bucket\",
      \"properties\": { \"BucketName\": \"${denied_bucket}\" },
      \"dependencies\": [],
      \"provisionedBy\": \"cc-api\"
    },
    \"CcArmBucketClean\": {
      \"physicalId\": \"${clean_bucket}\",
      \"resourceType\": \"AWS::S3::Bucket\",
      \"properties\": { \"BucketName\": \"${clean_bucket}\" },
      \"dependencies\": [],
      \"provisionedBy\": \"cc-api\"
    }
  },
  \"outputs\": {},
  \"lastModified\": $(( CC_ARM_STAMP * 1000 ))
}" | aws s3 cp - "s3://${STATE_BUCKET}/cdkd/${stack_name}/${REGION}/state.json"
}

echo "==> Phase 0c-OK (control): a cc-api-routed bucket IN ${REGION} must still delete"
plant_bucket "${CC_ARM_OK_BUCKET}" "${REGION}"
write_cc_arm_state "${CC_ARM_STACK_OK}" "${CC_ARM_OK_BUCKET}"

set +e
CC_OK_OUT="$(node "${LOCAL_DIST}" state destroy "${CC_ARM_STACK_OK}" \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes 2>&1)"
CC_OK_RC=$?
set -e
printf '%s\n' "${CC_OK_OUT}"
if [ "${CC_OK_RC}" -ne 0 ]; then
  echo "FAIL phase 0c-OK: the identity guard refused (or the destroy broke) on a bucket that IS in ${REGION} (rc=${CC_OK_RC})" >&2
  exit 1
fi
assert_gone_eventually "phase 0c-OK: ${CC_ARM_OK_BUCKET} survived a destroy that reported success" \
  aws s3api head-bucket --bucket "${CC_ARM_OK_BUCKET}" --region "${REGION}"
echo "    OK: control arm deleted through the Cloud Control route"

CC_OK_EVENTS_PREFIX="cdkd/${CC_ARM_STACK_OK}/${REGION}/deployments/"
CC_OK_EVENT_KEYS="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${CC_OK_EVENTS_PREFIX}" --query 'Contents[].Key' --output text)" || {
  echo "FAIL phase 0c-OK: could not list s3://${STATE_BUCKET}/${CC_OK_EVENTS_PREFIX}" >&2
  exit 1
}
CC_OK_JSONL_KEY=""
CC_OK_JSONL_COUNT=0
for cc_ok_key in ${CC_OK_EVENT_KEYS}; do
  case "${cc_ok_key}" in
    *.jsonl)
      CC_OK_JSONL_KEY="${cc_ok_key}"
      CC_OK_JSONL_COUNT=$((CC_OK_JSONL_COUNT + 1))
      ;;
  esac
done
if [ "${CC_OK_JSONL_COUNT}" -ne 1 ]; then
  echo "FAIL phase 0c-OK: expected exactly 1 {runId}.jsonl from 'cdkd state destroy' under s3://${STATE_BUCKET}/${CC_OK_EVENTS_PREFIX}, got ${CC_OK_JSONL_COUNT} (keys: ${CC_OK_EVENT_KEYS})" >&2
  exit 1
fi
CC_OK_EVENTS="$(aws s3 cp "s3://${STATE_BUCKET}/${CC_OK_JSONL_KEY}" - )" || {
  echo "FAIL phase 0c-OK: could not read s3://${STATE_BUCKET}/${CC_OK_JSONL_KEY}" >&2
  exit 1
}
cc_ok_jq() { # usage: cc_ok_jq <filter>  -> raw value over the slurped NDJSON
  printf '%s\n' "${CC_OK_EVENTS}" | jq -r -s "$1" || {
    echo "FAIL phase 0c-OK: jq could not parse s3://${STATE_BUCKET}/${CC_OK_JSONL_KEY} as NDJSON" >&2
    exit 1
  }
}
CC_OK_STARTED_CMD="$(cc_ok_jq '[.[] | select(.eventType == "RUN_STARTED")] | if length == 1 then .[0].command // "MISSING" else "RUN_STARTED x\(length)" end')" || exit 1
CC_OK_FINISHED="$(cc_ok_jq '[.[] | select(.eventType == "RUN_FINISHED")] | if length == 1 then .[0] | "\(.result // "MISSING") \(.counts.deleted // -1)" else "RUN_FINISHED x\(length)" end')" || exit 1
CC_OK_SUCCESS_ROWS="$(printf '%s\n' "${CC_OK_EVENTS}" | jq -r -s --arg pid "${CC_ARM_OK_BUCKET}" \
  '[.[] | select(.eventType == "RESOURCE_SUCCEEDED" and .logicalId == "CcArmBucket" and .physicalId == $pid and .operation == "DELETE")] | length')" || {
  echo "FAIL phase 0c-OK: jq could not count RESOURCE_SUCCEEDED rows in s3://${STATE_BUCKET}/${CC_OK_JSONL_KEY}" >&2
  exit 1
}
if [ "${CC_OK_STARTED_CMD}" != "destroy" ] || [ "${CC_OK_FINISHED}" != "SUCCEEDED 1" ] \
  || [ "${CC_OK_SUCCESS_ROWS}" != "1" ]; then
  echo "FAIL phase 0c-OK: the 'cdkd state destroy' run record is wrong: RUN_STARTED.command=${CC_OK_STARTED_CMD} (expected destroy), RUN_FINISHED='${CC_OK_FINISHED}' (expected 'SUCCEEDED 1'), RESOURCE_SUCCEEDED DELETE rows for CcArmBucket=${CC_OK_SUCCESS_ROWS} (expected 1)" >&2
  printf '%s\n' "${CC_OK_EVENTS}" >&2
  exit 1
fi
CC_OK_GUARD_ROWS="$(cc_ok_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE")] | length')" || exit 1
if [ "${CC_OK_GUARD_ROWS}" != "0" ]; then
  echo "FAIL phase 0c-OK: ${CC_OK_GUARD_ROWS} RESOURCE_GUARD_INDETERMINATE row(s) on a destroy whose identity probe answered" >&2
  printf '%s\n' "${CC_OK_EVENTS}" >&2
  exit 1
fi
echo "    OK: 'cdkd state destroy' recorded one destroy run (${CC_OK_JSONL_KEY}): SUCCEEDED, 1 deleted, no guard row"

echo "==> Phase 0c-XR: cdkd must REFUSE to delete ${CC_ARM_XR_BUCKET}, which lives in ${XR_REGION}"
plant_bucket "${CC_ARM_XR_BUCKET}" "${XR_REGION}"

# stderr is not folded in because the value is compared for equality; set +e lets the FAIL line
# print.
set +e
CC_XR_LOC="$(aws s3api get-bucket-location --bucket "${CC_ARM_XR_BUCKET}" \
  --query 'LocationConstraint' --output text)"
CC_XR_LOC_RC=$?
set -e
if [ "${CC_XR_LOC_RC}" -ne 0 ] || [ "${CC_XR_LOC}" != "${XR_REGION}" ]; then
  echo "FAIL phase 0c-XR premise: arm bucket should be in ${XR_REGION}, got '${CC_XR_LOC}' (rc=${CC_XR_LOC_RC})" >&2
  exit 1
fi

write_cc_arm_state "${CC_ARM_STACK_XR}" "${CC_ARM_XR_BUCKET}"

set +e
CC_XR_OUT="$(node "${LOCAL_DIST}" state destroy "${CC_ARM_STACK_XR}" \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes 2>&1)"
CC_XR_RC=$?
set -e
printf '%s\n' "${CC_XR_OUT}"

if [ "${CC_XR_RC}" -eq 0 ]; then
  echo "FAIL phase 0c-XR: destroy SUCCEEDED while ${CC_ARM_XR_BUCKET} lives in ${XR_REGION} -- cdkd deleted a foreign-region bucket" >&2
  exit 1
fi
CC_XR_FLAT="$(printf '%s' "${CC_XR_OUT}" | tr '\n' ' ' | tr -s ' ')"
for needle in 'Refusing to delete S3 bucket' "lives in ${XR_REGION}" "destroy targets ${REGION}"; do
  if ! grep -qF -- "${needle}" <<<"${CC_XR_FLAT}"; then
    echo "FAIL phase 0c-XR: refusal output lacks message fragment: ${needle}" >&2
    exit 1
  fi
done

set +e
CC_XR_HEAD_OUT="$(aws s3api head-bucket --bucket "${CC_ARM_XR_BUCKET}" --region "${XR_REGION}" 2>&1)"
CC_XR_HEAD_RC=$?
set -e
if [ "${CC_XR_HEAD_RC}" -ne 0 ]; then
  echo "FAIL phase 0c-XR: ${CC_ARM_XR_BUCKET} is GONE from ${XR_REGION} after a destroy that was supposed to refuse it: ${CC_XR_HEAD_OUT}" >&2
  exit 1
fi
echo "    OK: refused (rc=${CC_XR_RC}) and ${CC_ARM_XR_BUCKET} survives in ${XR_REGION}"


# Denying s3:GetBucketLocation blocks only cdkd's probe: no AWS::S3::Bucket Cloud Control handler
# needs it.
CC_ARM_ID_BUCKET="cdkd-lifecycle-ccid-${ACCOUNT_ID}-${CC_ARM_STAMP}"
CC_ARM_ID_CLEAN_BUCKET="cdkd-lifecycle-ccidok-${ACCOUNT_ID}-${CC_ARM_STAMP}"
CC_ARM_ID_WORKDIR="$(mktemp -d)"

echo "==> Phase 0c-ID: a DENIED s3:GetBucketLocation must still delete, must leave a durable record, and must not tar the bucket beside it"
plant_bucket "${CC_ARM_ID_BUCKET}" "${REGION}"
plant_bucket "${CC_ARM_ID_CLEAN_BUCKET}" "${REGION}"

cat > "${CC_ARM_ID_WORKDIR}/deny-getbucketlocation.json" <<POLICY
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyGetBucketLocationToEveryone",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:GetBucketLocation",
      "Resource": "arn:aws:s3:::${CC_ARM_ID_BUCKET}"
    }
  ]
}
POLICY
aws s3api put-bucket-policy --bucket "${CC_ARM_ID_BUCKET}" --region "${REGION}" \
  --policy "file://${CC_ARM_ID_WORKDIR}/deny-getbucketlocation.json"

# Polled: a bucket policy is not read-after-write consistent, and an ineffective deny would test
# nothing.
CC_ID_DENIED=0
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  set +e
  CC_ID_LOC_OUT="$(aws s3api get-bucket-location --bucket "${CC_ARM_ID_BUCKET}" --region "${REGION}" 2>&1)"
  CC_ID_LOC_RC=$?
  set -e
  if [ "${CC_ID_LOC_RC}" -ne 0 ] && grep -qF 'AccessDenied' <<<"${CC_ID_LOC_OUT}"; then
    CC_ID_DENIED=1
    break
  fi
  echo "    (waiting for the deny policy to take effect, attempt ${attempt}/10)"
  sleep 3
done
if [ "${CC_ID_DENIED}" -ne 1 ]; then
  echo "FAIL phase 0c-ID premise: s3:GetBucketLocation on ${CC_ARM_ID_BUCKET} is still ANSWERING, so the guard was never suppressed (rc=${CC_ID_LOC_RC}, out=${CC_ID_LOC_OUT})" >&2
  exit 1
fi
echo "    premise: s3:GetBucketLocation on ${CC_ARM_ID_BUCKET} is DENIED"

write_cc_arm_state_pair "${CC_ARM_STACK_ID}" "${CC_ARM_ID_BUCKET}" "${CC_ARM_ID_CLEAN_BUCKET}"

set +e
# -u CDKD_APP: an ambient app would filter out this hand-planted stack. --verbose: the guard's
# confirmed arm logs only at debug.
CC_ID_OUT="$(cd "${CC_ARM_ID_WORKDIR}" && env -u CDKD_APP node "${LOCAL_DIST}" destroy "${CC_ARM_STACK_ID}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose 2>&1)"
CC_ID_RC=$?
set -e
# Mask the caller ARN in the echo only (transcripts get pasted publicly); assertions must read the
# raw output.
printf '%s\n' "${CC_ID_OUT}" | sed -E 's#arn:aws:sts::[0-9]+:assumed-role/[^ ]*#arn:aws:sts::<account>:assumed-role/<masked>#g'

if [ "${CC_ID_RC}" -ne 0 ]; then
  echo "FAIL phase 0c-ID: the destroy did NOT proceed (rc=${CC_ID_RC}). A guard that cannot answer must warn and continue -- refusing here strands every least-privilege destroy. If the error names s3:GetBucketLocation as an AWS-side denial rather than a cdkd warning, the Cloud Control delete handler now needs that permission and this arm's suppression has to be redesigned." >&2
  exit 1
fi

assert_gone_eventually "phase 0c-ID: ${CC_ARM_ID_BUCKET} survived a destroy that reported success" \
  aws s3api head-bucket --bucket "${CC_ARM_ID_BUCKET}" --region "${REGION}"
assert_gone_eventually "phase 0c-ID: ${CC_ARM_ID_CLEAN_BUCKET} (the in-run control) survived a destroy that reported success" \
  aws s3api head-bucket --bucket "${CC_ARM_ID_CLEAN_BUCKET}" --region "${REGION}"

# Needles must not span a colorized token (ANSI is always emitted), e.g. the count before
# "unverified".
CC_ID_FLAT="$(printf '%s' "${CC_ID_OUT}" | tr '\n' ' ' | tr -s ' ')"
for needle in 'Could not confirm which region S3 bucket' 'Grant s3:GetBucketLocation' \
  'unverified, 0 errors)' '1 pre-flight safety check(s) could NOT be completed'; do
  if ! grep -qF -- "${needle}" <<<"${CC_ID_FLAT}"; then
    echo "FAIL phase 0c-ID: destroy output lacks fragment: ${needle}" >&2
    exit 1
  fi
done

CC_ID_EVENTS_PREFIX="cdkd/${CC_ARM_STACK_ID}/${REGION}/deployments/"
CC_ID_KEYS="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${CC_ID_EVENTS_PREFIX}" --query 'Contents[].Key' --output text)"
CC_ID_JSONL_KEY=""
for cc_id_key in ${CC_ID_KEYS}; do
  case "${cc_id_key}" in
    *.jsonl) CC_ID_JSONL_KEY="${cc_id_key}" ;;
  esac
done
if [ -z "${CC_ID_JSONL_KEY}" ]; then
  echo "FAIL phase 0c-ID: no {runId}.jsonl under s3://${STATE_BUCKET}/${CC_ID_EVENTS_PREFIX} (keys: ${CC_ID_KEYS})" >&2
  exit 1
fi

CC_ID_EVENTS="$(aws s3 cp "s3://${STATE_BUCKET}/${CC_ID_JSONL_KEY}" - )"

cc_id_jq() { # usage: cc_id_jq <filter>  -> raw value over the slurped NDJSON
  printf '%s\n' "${CC_ID_EVENTS}" | jq -r -s "$1"
}

CC_ID_GUARD_ROWS="$(cc_id_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE")] | length')"
if [ "${CC_ID_GUARD_ROWS}" != "1" ]; then
  echo "FAIL phase 0c-ID: expected exactly 1 RESOURCE_GUARD_INDETERMINATE event in ${CC_ID_JSONL_KEY}, got ${CC_ID_GUARD_ROWS}" >&2
  printf '%s\n' "${CC_ID_EVENTS}" >&2
  exit 1
fi

CC_ID_GUARD_NAME="$(cc_id_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE")] | .[0].guard // "MISSING"')"
CC_ID_GUARD_LOGICAL="$(cc_id_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE")] | .[0].logicalId // "MISSING"')"
CC_ID_GUARD_PHYSICAL="$(cc_id_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE")] | .[0].physicalId // "MISSING"')"
CC_ID_GUARD_REASON="$(cc_id_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE")] | .[0].reason // "MISSING"')"
if [ "${CC_ID_GUARD_NAME}" != "cc-delete-region-identity" ] \
  || [ "${CC_ID_GUARD_LOGICAL}" != "CcArmBucket" ] \
  || [ "${CC_ID_GUARD_PHYSICAL}" != "${CC_ARM_ID_BUCKET}" ]; then
  echo "FAIL phase 0c-ID: guard event identifies the wrong thing: guard=${CC_ID_GUARD_NAME} logicalId=${CC_ID_GUARD_LOGICAL} physicalId=${CC_ID_GUARD_PHYSICAL}" >&2
  exit 1
fi
case "${CC_ID_GUARD_REASON}" in
  *"s3:GetBucketLocation"*) : ;;
  *)
    echo "FAIL phase 0c-ID: guard event's reason does not name the denied probe: ${CC_ID_GUARD_REASON}" >&2
    exit 1
    ;;
esac

case "${CC_ID_GUARD_REASON}" in
  *"assumed-role"*|*"arn:aws:sts::"*|*"is not authorized to perform"*)
    echo "FAIL phase 0c-ID: the PERSISTED reason carries caller identity -- the issue #2302 redaction regressed: ${CC_ID_GUARD_REASON}" >&2
    exit 1
    ;;
esac
case "${CC_ID_GUARD_REASON}" in
  *"AccessDenied"*) : ;;
  *)
    echo "FAIL phase 0c-ID: reason names neither the caller (good) nor the error class (bad) -- redaction dropped the actionable half: ${CC_ID_GUARD_REASON}" >&2
    exit 1
    ;;
esac

if ! grep -qF -- "Confirmed S3 bucket ${CC_ARM_ID_CLEAN_BUCKET}" <<<"${CC_ID_FLAT}"; then
  echo "FAIL phase 0c-ID control: no 'Confirmed S3 bucket ${CC_ARM_ID_CLEAN_BUCKET}' line -- the control bucket's identity probe never ran, so its lack of a guard row proves nothing." >&2
  exit 1
fi

CC_ID_GUARD_LOGICALS="$(cc_id_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE") | .logicalId] | sort | join(",")')"
if [ "${CC_ID_GUARD_LOGICALS}" != "CcArmBucket" ]; then
  echo "FAIL phase 0c-ID control: guard rows name [${CC_ID_GUARD_LOGICALS}], expected exactly [CcArmBucket]. A row for CcArmBucketClean means the event fires regardless of the guard's verdict, not because the probe was denied." >&2
  printf '%s\n' "${CC_ID_EVENTS}" >&2
  exit 1
fi

CC_ID_SUCCESS_ROWS="$(cc_id_jq '[.[] | select(.eventType == "RESOURCE_SUCCEEDED" and (.logicalId == "CcArmBucket" or .logicalId == "CcArmBucketClean"))] | length')"
CC_ID_DELETED_COUNT="$(cc_id_jq '[.[] | select(.eventType == "RUN_FINISHED")] | .[0].counts.deleted // -1')"
if [ "${CC_ID_SUCCESS_ROWS}" != "2" ] || [ "${CC_ID_DELETED_COUNT}" != "2" ]; then
  echo "FAIL phase 0c-ID: the guard row replaced a success row instead of accompanying it (RESOURCE_SUCCEEDED=${CC_ID_SUCCESS_ROWS}, expected 2; counts.deleted=${CC_ID_DELETED_COUNT}, expected 2)" >&2
  printf '%s\n' "${CC_ID_EVENTS}" >&2
  exit 1
fi

echo "    OK: delete proceeded (rc=0), both buckets gone, and exactly one RESOURCE_GUARD_INDETERMINATE -- naming the denied bucket only -- persisted in ${CC_ID_JSONL_KEY}"

echo "==> Phase 0c teardown"
cleanup
assert_gone_eventually "phase 0c teardown: ${CC_ARM_XR_BUCKET} survived cleanup in ${XR_REGION}" \
  aws s3api head-bucket --bucket "${CC_ARM_XR_BUCKET}" --region "${XR_REGION}"

echo "==> Phase 1: deploy bucket with a V1 prefix rule + a scope-less abort rule"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RULE_COUNT_P1="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'length(Rules)' --output text)"
if [ "${RULE_COUNT_P1}" != "3" ]; then
  echo "FAIL: expected 3 lifecycle rules after Phase 1, got ${RULE_COUNT_P1}" >&2
  exit 1
fi

TOPLEVEL_PREFIXES="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'Rules[?Prefix!=null] | length(@)' --output text)"
if [ "${TOPLEVEL_PREFIXES}" != "0" ]; then
  echo "FAIL: ${TOPLEVEL_PREFIXES} rule(s) carry a top-level Prefix (V1/V2 mix)" >&2
  exit 1
fi

ARCHIVE_PREFIX_P1="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query "Rules[?ID=='archive'].Filter.Prefix | [0]" --output text)"
EXP_P1="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query "Rules[?ID=='archive'].Expiration.Days | [0]" --output text)"
if [ "${ARCHIVE_PREFIX_P1}" != "logs/" ] || [ "${EXP_P1}" != "730" ]; then
  echo "FAIL: expected archive Filter.Prefix=logs/ + Expiration.Days=730, got ${ARCHIVE_PREFIX_P1}/${EXP_P1}" >&2
  exit 1
fi
echo "    3 rules applied, all V2 Filter form (no top-level Prefix), archive expiration=730"

LC() { # $1 = bucket, $2 = jmespath
  aws s3api get-bucket-lifecycle-configuration --bucket "$1" --region "${REGION}" \
    --query "$2" --output text
}

# Sorted: AWS does not preserve list order on readback.
TAGS="$(LC "${BUCKET_NAME}" "join(' ', sort(Rules[?ID=='tag-scoped'].Filter.And.Tags[].join('=', [Key, Value])))")"
if [ "${TAGS}" != "env=prod team=core" ]; then
  echo "FAIL: tag-scoped rule tags = '${TAGS}', expected 'env=prod team=core'" >&2
  exit 1
fi
TAG_PREFIX="$(LC "${BUCKET_NAME}" "Rules[?ID=='tag-scoped'].Filter.Prefix | [0]")"
if [ "${TAG_PREFIX}" != "None" ]; then
  echo "FAIL: tag-scoped rule carries Filter.Prefix='${TAG_PREFIX}' (whole-bucket scope leak)" >&2
  exit 1
fi
echo "    tag-scoped rule: both tags applied via Filter.And.Tags, no whole-bucket fallback"

NVT_DAYS="$(LC "${BUCKET_NAME}" "Rules[?ID=='archive'].NoncurrentVersionTransitions[0].NoncurrentDays | [0]")"
if [ "${NVT_DAYS}" != "15" ]; then
  echo "FAIL: archive NoncurrentVersionTransitions[0].NoncurrentDays = ${NVT_DAYS}, expected 15" >&2
  exit 1
fi
echo "    noncurrent-version transition schedule reached AWS (NoncurrentDays=15)"

LEG_RULES="$(LC "${LEGACY_BUCKET}" 'length(Rules)')"
LEG_T="$(LC "${LEGACY_BUCKET}" "Rules[?ID=='legacy-singular'].Transitions[0].Days | [0]")"
LEG_NVT="$(LC "${LEGACY_BUCKET}" "Rules[?ID=='legacy-singular'].NoncurrentVersionTransitions[0].NoncurrentDays | [0]")"
LEG_NVE="$(LC "${LEGACY_BUCKET}" "Rules[?ID=='legacy-singular'].NoncurrentVersionExpiration.NoncurrentDays | [0]")"
LEG_MARKER="$(LC "${LEGACY_BUCKET}" "Rules[?ID=='legacy-delete-marker'].Expiration.ExpiredObjectDeleteMarker | [0]")"
if [ "${LEG_RULES}" != "2" ] || [ "${LEG_T}" != "90" ] || [ "${LEG_NVT}" != "30" ] \
   || [ "${LEG_NVE}" != "365" ] || [ "${LEG_MARKER}" != "True" ]; then
  echo "FAIL: legacy bucket rules=${LEG_RULES} transition=${LEG_T} nvt=${LEG_NVT} nve=${LEG_NVE} marker=${LEG_MARKER}" >&2
  echo "      expected 2 / 90 / 30 / 365 / True" >&2
  exit 1
fi
echo "    legacy singular Transition + NoncurrentVersionTransition + NoncurrentVersionExpirationInDays + rule-level ExpiredObjectDeleteMarker all applied"

assert_eventbridge_pair() { # $1 = phase label, $2 = expected-true bucket, $3 = expected-false bucket
  local phase="$1" expect_true="$2" expect_false="$3"
  # An unconfigured bucket returns an empty body, not {}. `|| return 1` is needed because errexit
  # is cleared inside $( ).
  local eb_true_json eb_false_json eb_true_has eb_false_has
  eb_true_json="$(aws s3api get-bucket-notification-configuration \
    --bucket "${expect_true}" --region "${REGION}" --output json)" || return 1
  eb_false_json="$(aws s3api get-bucket-notification-configuration \
    --bucket "${expect_false}" --region "${REGION}" --output json)" || return 1
  [ -n "${eb_true_json//[[:space:]]/}" ] || eb_true_json='{}'
  [ -n "${eb_false_json//[[:space:]]/}" ] || eb_false_json='{}'

  eb_true_has="$(printf '%s' "${eb_true_json}" | jq -r 'has("EventBridgeConfiguration")')" || return 1
  eb_false_has="$(printf '%s' "${eb_false_json}" | jq -r 'has("EventBridgeConfiguration")')" || return 1

  if [ "${eb_true_has}" != "true" ]; then
    echo "FAIL [${phase}]: ${expect_true} (EventBridgeEnabled: true) has NO EventBridgeConfiguration" >&2
    echo "      response: ${eb_true_json}" >&2
    exit 1
  fi
  if [ "${eb_false_has}" != "false" ]; then
    echo "FAIL [${phase}]: ${expect_false} (EventBridgeEnabled: false) HAS an EventBridgeConfiguration" >&2
    echo "      this is the issue #1430 inversion: an explicit false enabled delivery" >&2
    echo "      response: ${eb_false_json}" >&2
    exit 1
  fi
  echo "    [${phase}] EventBridgeEnabled true -> block present, false -> block absent (matches CloudFormation)"
}

# Use jq -r, never jq -e: -e exits non-zero on a `false` result.
assert_eventbridge_absent() { # $1 = phase label
  local phase="$1" body has
  body="$(aws s3api get-bucket-notification-configuration \
    --bucket "${EB_MALFORMED_BUCKET}" --region "${REGION}" --output json)" || return 1
  [ -n "${body//[[:space:]]/}" ] || body='{}'
  has="$(printf '%s' "${body}" | jq -r 'has("EventBridgeConfiguration")')" || return 1
  if [ "${has}" != "false" ]; then
    echo "FAIL [${phase}]: ${EB_MALFORMED_BUCKET} HAS an EventBridgeConfiguration" >&2
    echo "      issue #1759: a value cdkd cannot read must never ENABLE delivery" >&2
    echo "      response: ${body}" >&2
    exit 1
  fi
  echo "    [${phase}] a malformed EventBridgeEnabled leaves delivery OFF (#1759)"
}

assert_no_drift() { # $1 = phase label
  local phase="$1"
  if ! node "${LOCAL_DIST}" drift "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
    echo "FAIL [${phase}]: cdkd drift reported drift on an unmodified stack" >&2
    echo "      (pre-#1430 the EventBridge boolean read back as permanently missing)" >&2
    exit 1
  fi
  echo "    [${phase}] no drift on a clean stack (#1430 read side)"
}

assert_lifecycle_baseline() { # $1 = phase label, $2 = rule count, $3 = archive expiration, $4 = GLACIER days
  local phase="$1" want_count="$2" want_exp="$3" want_glacier="$4" state recorded got logical report
  state="$(state_json)" || { echo "FAIL [${phase}]: could not read s3://${STATE_BUCKET}/${STATE_KEY}" >&2; exit 1; }
  recorded="$(printf '%s' "${state}" | jq -c --arg b "${BUCKET_NAME}" \
    '[.resources[] | select(.physicalId == $b)][0].observedProperties.LifecycleConfiguration')" || exit 1
  got="$(printf '%s' "${recorded}" | jq -r '[
      (.Rules | length),
      (.Rules[] | select(.Id == "archive") | .ExpirationInDays),
      (.Rules[] | select(.Id == "archive") | .Transitions[] | select(.StorageClass == "GLACIER") | .TransitionInDays),
      ([.Rules[] | select(.Id == "big-objects")] | length)
    ] | map(tostring) | join("/")')" || {
    echo "FAIL [${phase}]: the observed baseline holds no readable LifecycleConfiguration: ${recorded}" >&2
    exit 1
  }
  local want_big=0
  [ "${want_count}" = 4 ] && want_big=1
  if [ "${got}" != "${want_count}/${want_exp}/${want_glacier}/${want_big}" ]; then
    echo "FAIL [${phase}]: the observed LifecycleConfiguration baseline is not the declared one (#6609)" >&2
    echo "      rules/archive-expiration/glacier-days/big-objects: got ${got}, want ${want_count}/${want_exp}/${want_glacier}/${want_big}" >&2
    echo "      recorded: ${recorded}" >&2
    exit 1
  fi
  logical="$(printf '%s' "${state}" | jq -r --arg b "${BUCKET_NAME}" \
    '[.resources | to_entries[] | select(.value.physicalId == $b) | .key][0]')" || exit 1
  report="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || {
    echo "FAIL [${phase}]: cdkd drift failed or reported drift (#6609)" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  }
  if ! jq -e --arg stack "${STACK}" --arg id "${logical}" '
    [.[] | select(.stack == $stack)] as $reports |
    ($reports | length) == 1 and
    ([$reports[0].clean[] | select(.logicalId == $id)] | length) == 1 and
    ([$reports[0].drifted[] | select(.logicalId == $id)] | length) == 0 and
    ([$reports[0].notCompared[] | select(.logicalId == $id)] | length) == 0
  ' <<<"${report}" >/dev/null; then
    echo "FAIL [${phase}]: ${logical} was not compared and drift-clean (#6609)" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  fi
  echo "    [${phase}] the lifecycle baseline is the declared rules (${got}), and ${logical} is compared and clean (#6609)"
}

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" 2>/dev/null
}
# jq -r, not -e: a `false`/`null` result would look like a failed read; callers check for empty
# output instead.
alias_state() { # $1 = jq filter applied to the resource entry
  state_json | jq -r --arg b "${ALIAS_BUCKET}" \
    '(.resources | to_entries[] | select(.value.physicalId == $b) | .value) | '"$1"
}
assert_alias_spellings() { # $1 = phase label, $2 = expected transition Days
  local phase="$1" expect_days="$2"

  local wire_days wire_topic wire_events
  wire_days="$(LC "${ALIAS_BUCKET}" "Rules[?ID=='alias-transitions'].Transitions[0].Days | [0]")"
  if [ "${wire_days}" != "${expect_days}" ]; then
    echo "FAIL [${phase}]: alias bucket wire Days=${wire_days} (want ${expect_days})" >&2
    exit 1
  fi
  wire_topic="$(aws s3api get-bucket-notification-configuration --bucket "${ALIAS_BUCKET}" --region "${REGION}" \
    --query 'TopicConfigurations[0].TopicArn' --output text)" || return 1
  wire_events="$(aws s3api get-bucket-notification-configuration --bucket "${ALIAS_BUCKET}" --region "${REGION}" \
    --query "join(',', TopicConfigurations[0].Events)" --output text)" || return 1
  if [ "${wire_topic}" != "${NOTIFY_TOPIC_ARN}" ] || [ "${wire_events}" != "s3:ObjectCreated:*" ]; then
    echo "FAIL [${phase}]: alias bucket notification wire topic=${wire_topic} events=${wire_events}" >&2
    exit 1
  fi

  # has() rather than a value compare: a tolerated key left present-but-null still causes drift.
  local rec
  rec="$(alias_state '{
    topic: (.properties.NotificationConfiguration.TopicConfigurations[0] | has("Topic")),
    event: (.properties.NotificationConfiguration.TopicConfigurations[0] | has("Event")),
    events: (.properties.NotificationConfiguration.TopicConfigurations[0] | has("Events")),
    tid: (.properties.LifecycleConfiguration.Rules[0].Transitions[0] | has("TransitionInDays")),
    tidValue: .properties.LifecycleConfiguration.Rules[0].Transitions[0].TransitionInDays
  } | tojson')"
  [ -n "${rec}" ] || { echo "FAIL [${phase}]: could not read the alias bucket state entry" >&2; exit 1; }
  local want="{\"topic\":true,\"event\":true,\"events\":false,\"tid\":true,\"tidValue\":${expect_days}}"
  if [ "${rec}" != "${want}" ]; then
    echo "FAIL [${phase}]: recorded spellings ${rec}" >&2
    echo "      expected                  ${want}" >&2
    echo "      (issue #1748: the record must carry the spelling readCurrentState emits, with the tolerated key REMOVED)" >&2
    exit 1
  fi

  local obs_event obs_events
  obs_event="$(alias_state '.observedProperties.NotificationConfiguration.TopicConfigurations[0] | has("Event") | tojson')"
  obs_events="$(alias_state '.observedProperties.NotificationConfiguration.TopicConfigurations[0] | has("Events") | tojson')"
  if [ "${obs_event}" != "true" ] || [ "${obs_events}" != "false" ]; then
    echo "FAIL [${phase}]: readback emitted Event=${obs_event} Events=${obs_events}, expected true/false" >&2
    exit 1
  fi
  local wire_enabled rec_enabled
  wire_enabled="$(aws s3api get-bucket-inventory-configuration --bucket "${ALIAS_BUCKET}" \
    --id alias-inventory --region "${REGION}" --query 'InventoryConfiguration.IsEnabled' --output text)" || return 1
  if [ "${wire_enabled}" != "False" ]; then
    echo "FAIL [${phase}]: inventory IsEnabled=${wire_enabled} on the wire, expected False" >&2
    echo "      (issue #1751: a declared 'false' must not be defaulted or forwarded as a string)" >&2
    exit 1
  fi
  rec_enabled="$(alias_state '.properties.InventoryConfigurations[0].Enabled | tojson')"
  [ -n "${rec_enabled}" ] || { echo "FAIL [${phase}]: could not read the recorded inventory Enabled" >&2; exit 1; }
  if [ "${rec_enabled}" != "false" ]; then
    echo "FAIL [${phase}]: recorded inventory Enabled=${rec_enabled}, expected the coerced boolean false" >&2
    exit 1
  fi

  echo "    [${phase}] #1748: the scalar Event reaches the wire, the record + readback carry the emitted spellings"
  echo "    [${phase}] #1751: a CFn string 'false' is sent coerced and recorded coerced"
}

assert_eventbridge_pair "phase 1" "${EB_TRUE_BUCKET}" "${LEGACY_BUCKET}"
assert_eventbridge_absent "phase 1"
assert_alias_spellings "phase 1" "90"
assert_lifecycle_baseline "phase 1" 3 730 90
assert_no_drift "phase 1"

echo "==> Phase 1b: re-deploy the IDENTICAL template — must be a no-op (issue #1748 twin)"
REDEPLOY_OUT="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
# Strip ANSI: deploy colorizes the no-op line.
if ! printf '%s' "${REDEPLOY_OUT}" | sed 's/\x1b\[[0-9;]*m//g' | grep -q 'No changes detected'; then
  echo "FAIL: re-deploying the identical template was NOT a no-op" >&2
  printf '%s\n' "${REDEPLOY_OUT}" | tail -30 >&2
  exit 1
fi
echo "    identical re-deploy is a no-op — the fold and its twin agree"

# CreationDate moves only on re-create in us-east-1; elsewhere config writes move it, so use a
# marker object (a tag would drift).
if [ "${REGION}" = "us-east-1" ]; then
CREATION_P1="$(aws s3api list-buckets \
  --query "Buckets[?Name=='${BUCKET_NAME}'].CreationDate | [0]" --output text)"
echo "    baseline bucket CreationDate=${CREATION_P1}"
else
  IDENTITY_MARKER_KEY="cdkd-integ-identity-marker"
  IDENTITY_MARKER_VERSION="$(aws s3api put-object --bucket "${BUCKET_NAME}" --region "${REGION}" \
    --key "${IDENTITY_MARKER_KEY}" --query VersionId --output text)"
  if [ -z "${IDENTITY_MARKER_VERSION}" ] || [ "${IDENTITY_MARKER_VERSION}" = "None" ]; then
    echo "FAIL: could not put the identity marker object into ${BUCKET_NAME} (VersionId '${IDENTITY_MARKER_VERSION}')" >&2
    exit 1
  fi
  identity_record_of() {
    aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg n "${BUCKET_NAME}" \
      '[.resources | to_entries[] | select(.value.physicalId == $n and .value.resourceType == "AWS::S3::Bucket") | .key] | join(",")'
  }
  IDENTITY_RECORD_P1="$(identity_record_of)"
  if [ -z "${IDENTITY_RECORD_P1}" ] || [[ "${IDENTITY_RECORD_P1}" == *,* ]]; then
    echo "FAIL: expected exactly one AWS::S3::Bucket state record holding ${BUCKET_NAME}, got '${IDENTITY_RECORD_P1}'" >&2
    exit 1
  fi
  echo "    baseline identity marker ${IDENTITY_MARKER_KEY} (version ${IDENTITY_MARKER_VERSION}), record ${IDENTITY_RECORD_P1}"
fi

DEP_ARM_ID_BUCKET="cdkd-lifecycle-depid-${ACCOUNT_ID}-${CC_ARM_STAMP}"
DEP_ARM_ID_CLEAN_BUCKET="cdkd-lifecycle-depidok-${ACCOUNT_ID}-${CC_ARM_STAMP}"
DEP_ARM_OLD_BUCKET="cdkd-lifecycle-depold-${ACCOUNT_ID}-${CC_ARM_STAMP}"
DEP_ARM_NEW_BUCKET="cdkd-lifecycle-depnew-${ACCOUNT_ID}-${CC_ARM_STAMP}"
DEP_ARM_ID_WORKDIR="$(mktemp -d)"

echo "==> Phase 1c: a DENIED s3:GetBucketLocation on a deploy-path DELETE (removal and replacement) must leave a durable record"
plant_bucket "${DEP_ARM_ID_BUCKET}" "${REGION}"
plant_bucket "${DEP_ARM_ID_CLEAN_BUCKET}" "${REGION}"
plant_bucket "${DEP_ARM_OLD_BUCKET}" "${REGION}"

deny_get_bucket_location() { # usage: deny_get_bucket_location <bucket>
  local bucket="$1"
  cat > "${DEP_ARM_ID_WORKDIR}/deny-${bucket}.json" <<POLICY
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyGetBucketLocationToEveryone",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:GetBucketLocation",
      "Resource": "arn:aws:s3:::${bucket}"
    }
  ]
}
POLICY
  aws s3api put-bucket-policy --bucket "${bucket}" --region "${REGION}" \
    --policy "file://${DEP_ARM_ID_WORKDIR}/deny-${bucket}.json"
  local attempt out rc
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    set +e
    out="$(aws s3api get-bucket-location --bucket "${bucket}" --region "${REGION}" 2>&1)"
    rc=$?
    set -e
    if [ "${rc}" -ne 0 ] && grep -qF 'AccessDenied' <<<"${out}"; then
      echo "    premise: s3:GetBucketLocation on ${bucket} is DENIED"
      return 0
    fi
    echo "    (waiting for the deny policy on ${bucket} to take effect, attempt ${attempt}/10)"
    sleep 3
  done
  echo "FAIL phase 1c premise: s3:GetBucketLocation on ${bucket} is still ANSWERING, so the guard was never suppressed (rc=${rc}, out=${out})" >&2
  return 1
}
deny_get_bucket_location "${DEP_ARM_ID_BUCKET}"
deny_get_bucket_location "${DEP_ARM_OLD_BUCKET}"

aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${DEP_ARM_ID_WORKDIR}/state.json" >/dev/null
jq --arg denied "${DEP_ARM_ID_BUCKET}" --arg clean "${DEP_ARM_ID_CLEAN_BUCKET}" \
  --arg old "${DEP_ARM_OLD_BUCKET}" '
  .resources.DepArmBucket = {
    physicalId: $denied, resourceType: "AWS::S3::Bucket",
    properties: { BucketName: $denied }, attributes: {}, dependencies: [],
    provisionedBy: "cc-api" }
  | .resources.DepArmBucketClean = {
    physicalId: $clean, resourceType: "AWS::S3::Bucket",
    properties: { BucketName: $clean }, attributes: {}, dependencies: [],
    provisionedBy: "cc-api" }
  | .resources.DepArmReplaceBucket = {
    physicalId: $old, resourceType: "AWS::S3::Bucket",
    properties: { BucketName: $old }, attributes: {}, dependencies: [],
    provisionedBy: "cc-api" }' \
  "${DEP_ARM_ID_WORKDIR}/state.json" > "${DEP_ARM_ID_WORKDIR}/state-planted.json"
aws s3 cp "${DEP_ARM_ID_WORKDIR}/state-planted.json" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null

# --output text separates keys with TABs; the `case` match below needs spaces.
DEP_ID_EVENTS_PREFIX="cdkd/${STACK}/${REGION}/deployments/"
DEP_ID_KEYS_BEFORE="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${DEP_ID_EVENTS_PREFIX}" --query 'Contents[].Key' --output text | tr '\t' ' ')"

set +e
# --force-stateful-recreation: an S3 bucket replacement is refused mid-deploy without it.
DEP_ID_OUT="$(env -u CDKD_TEST_UPDATE CDKD_DEP_ARM_REPLACE_BUCKET="${DEP_ARM_NEW_BUCKET}" \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose --force-stateful-recreation 2>&1)"
DEP_ID_RC=$?
set -e
printf '%s\n' "${DEP_ID_OUT}" | sed -E 's#arn:aws:sts::[0-9]+:assumed-role/[^ ]*#arn:aws:sts::<account>:assumed-role/<masked>#g' | tail -40
if [ "${DEP_ID_RC}" -ne 0 ]; then
  echo "FAIL phase 1c: the deploy did NOT proceed (rc=${DEP_ID_RC}); a guard that cannot answer must warn and continue" >&2
  exit 1
fi

assert_gone_eventually "phase 1c: ${DEP_ARM_ID_BUCKET} survived a deploy that removed it" \
  aws s3api head-bucket --bucket "${DEP_ARM_ID_BUCKET}" --region "${REGION}"
assert_gone_eventually "phase 1c: ${DEP_ARM_ID_CLEAN_BUCKET} (the in-run control) survived a deploy that removed it" \
  aws s3api head-bucket --bucket "${DEP_ARM_ID_CLEAN_BUCKET}" --region "${REGION}"
assert_gone_eventually "phase 1c: ${DEP_ARM_OLD_BUCKET} survived the replacement that retired it" \
  aws s3api head-bucket --bucket "${DEP_ARM_OLD_BUCKET}" --region "${REGION}"
DEP_ID_STATE_LEFT="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '[.resources | to_entries[] | select(.key | startswith("DepArm")) | "\(.key)=\(.value.physicalId)"] | join(",")')"
if [ "${DEP_ID_STATE_LEFT}" != "DepArmReplaceBucket=${DEP_ARM_NEW_BUCKET}" ]; then
  echo "FAIL phase 1c: state holds [${DEP_ID_STATE_LEFT}] after the deploy, expected exactly [DepArmReplaceBucket=${DEP_ARM_NEW_BUCKET}]" >&2
  exit 1
fi

DEP_ID_FLAT="$(printf '%s' "${DEP_ID_OUT}" | sed 's/\x1b\[[0-9;]*m//g' | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF -- "Confirmed S3 bucket ${DEP_ARM_ID_CLEAN_BUCKET}" <<<"${DEP_ID_FLAT}"; then
  echo "FAIL phase 1c control: no 'Confirmed S3 bucket ${DEP_ARM_ID_CLEAN_BUCKET}' line -- the control's identity probe never ran, so its lack of a guard row proves nothing" >&2
  exit 1
fi

DEP_ID_KEYS_AFTER="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${DEP_ID_EVENTS_PREFIX}" --query 'Contents[].Key' --output text)"
DEP_ID_JSONL_KEY=""
DEP_ID_JSONL_COUNT=0
for dep_id_key in ${DEP_ID_KEYS_AFTER}; do
  case "${dep_id_key}" in
    *.jsonl)
      case " ${DEP_ID_KEYS_BEFORE} " in
        *" ${dep_id_key} "*) : ;;
        *)
          DEP_ID_JSONL_KEY="${dep_id_key}"
          DEP_ID_JSONL_COUNT=$((DEP_ID_JSONL_COUNT + 1))
          ;;
      esac
      ;;
  esac
done
if [ "${DEP_ID_JSONL_COUNT}" -ne 1 ]; then
  echo "FAIL phase 1c: expected exactly 1 new {runId}.jsonl under s3://${STATE_BUCKET}/${DEP_ID_EVENTS_PREFIX}, got ${DEP_ID_JSONL_COUNT} (before: ${DEP_ID_KEYS_BEFORE}; after: ${DEP_ID_KEYS_AFTER})" >&2
  exit 1
fi
DEP_ID_EVENTS="$(aws s3 cp "s3://${STATE_BUCKET}/${DEP_ID_JSONL_KEY}" - )"
dep_id_jq() { # usage: dep_id_jq <filter>  -> raw value over the slurped NDJSON
  printf '%s\n' "${DEP_ID_EVENTS}" | jq -r -s "$1" || {
    echo "FAIL phase 1c: jq could not parse s3://${STATE_BUCKET}/${DEP_ID_JSONL_KEY} as NDJSON" >&2
    exit 1
  }
}

DEP_ID_COMMAND="$(dep_id_jq '[.[] | select(.eventType == "RUN_STARTED")] | if length == 1 then .[0].command // "MISSING" else "RUN_STARTED x\(length)" end')" || exit 1
if [ "${DEP_ID_COMMAND}" != "deploy" ]; then
  echo "FAIL phase 1c: the new run is not a deploy run (RUN_STARTED.command=${DEP_ID_COMMAND})" >&2
  exit 1
fi

DEP_ID_GUARD="$(dep_id_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE")] | sort_by(.logicalId) | map("\(.logicalId)|\(.operation)|\(.guard)|\(.physicalId)|\(.provisionedBy)|\(.resourceType)") | join(",")')" || exit 1
DEP_ID_GUARD_WANT="DepArmBucket|DELETE|cc-delete-region-identity|${DEP_ARM_ID_BUCKET}|cc-api|AWS::S3::Bucket,DepArmReplaceBucket|DELETE|cc-delete-region-identity|${DEP_ARM_OLD_BUCKET}|cc-api|AWS::S3::Bucket"
if [ "${DEP_ID_GUARD}" != "${DEP_ID_GUARD_WANT}" ]; then
  echo "FAIL phase 1c: guard rows are [${DEP_ID_GUARD}], expected exactly [${DEP_ID_GUARD_WANT}]. A row for DepArmBucketClean means the event fires regardless of the verdict; a missing row means that deploy-path delete site still discards the guard." >&2
  printf '%s\n' "${DEP_ID_EVENTS}" >&2
  exit 1
fi
DEP_ID_REASONS="$(dep_id_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE") | .reason // "MISSING"] | join(" || ")')" || exit 1
for dep_id_bucket in "${DEP_ARM_ID_BUCKET}" "${DEP_ARM_OLD_BUCKET}"; do
  case "${DEP_ID_REASONS}" in
    *"s3:GetBucketLocation on ${dep_id_bucket} could not be answered"*) : ;;
    *)
      echo "FAIL phase 1c: no guard reason names the denied probe on ${dep_id_bucket}: ${DEP_ID_REASONS}" >&2
      exit 1
      ;;
  esac
done
case "${DEP_ID_REASONS}" in
  *"AccessDenied"*) : ;;
  *)
    echo "FAIL phase 1c: the guard reasons do not carry the error class: ${DEP_ID_REASONS}" >&2
    exit 1
    ;;
esac
case "${DEP_ID_REASONS}" in
  *"assumed-role"*|*"arn:aws:sts::"*|*"is not authorized to perform"*)
    echo "FAIL phase 1c: a PERSISTED reason carries caller identity: ${DEP_ID_REASONS}" >&2
    exit 1
    ;;
esac

DEP_ID_SUCCESS_ROWS="$(dep_id_jq '[.[] | select(.eventType == "RESOURCE_SUCCEEDED" and .operation == "DELETE" and (.logicalId == "DepArmBucket" or .logicalId == "DepArmBucketClean"))] | length')" || exit 1
DEP_ID_REPLACE_ROW="$(dep_id_jq '[.[] | select(.eventType == "RESOURCE_SUCCEEDED" and .logicalId == "DepArmReplaceBucket")] | map("\(.operation)|\(.physicalId)") | join(",")')" || exit 1
DEP_ID_FINISHED="$(dep_id_jq '[.[] | select(.eventType == "RUN_FINISHED")] | if length == 1 then .[0].result // "MISSING" else "RUN_FINISHED x\(length)" end')" || exit 1
if [ "${DEP_ID_SUCCESS_ROWS}" != "2" ] || [ "${DEP_ID_REPLACE_ROW}" != "UPDATE|${DEP_ARM_NEW_BUCKET}" ] \
  || [ "${DEP_ID_FINISHED}" != "SUCCEEDED" ]; then
  echo "FAIL phase 1c: RESOURCE_SUCCEEDED DELETE rows=${DEP_ID_SUCCESS_ROWS} (expected 2), DepArmReplaceBucket outcome=[${DEP_ID_REPLACE_ROW}] (expected [UPDATE|${DEP_ARM_NEW_BUCKET}]), RUN_FINISHED.result=${DEP_ID_FINISHED} (expected SUCCEEDED)" >&2
  printf '%s\n' "${DEP_ID_EVENTS}" >&2
  exit 1
fi
echo "    OK: exactly two RESOURCE_GUARD_INDETERMINATE rows (removal + in-UPDATE replacement delete, both operation DELETE), none for the control, persisted in ${DEP_ID_JSONL_KEY}"

env -u CDKD_TEST_UPDATE -u CDKD_DEP_ARM_REPLACE_BUCKET node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone_eventually "phase 1c: ${DEP_ARM_NEW_BUCKET} survived the deploy that removed it from the template" \
  aws s3api head-bucket --bucket "${DEP_ARM_NEW_BUCKET}" --region "${REGION}"
rm -rf "${DEP_ARM_ID_WORKDIR}"

echo "==> Phase 2: re-deploy (expiration 730 -> 365, GLACIER 90 -> 60, + big-objects rule)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RULE_COUNT_P2="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'length(Rules)' --output text)"
EXP_P2="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query "Rules[?ID=='archive'].Expiration.Days | [0]" --output text)"
BIG_SIZE_P2="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query "Rules[?ID=='big-objects'].Filter.ObjectSizeGreaterThan | [0]" --output text)"
if [ "${RULE_COUNT_P2}" != "4" ] || [ "${EXP_P2}" != "365" ] || [ "${BIG_SIZE_P2}" != "1048576" ]; then
  echo "FAIL: expected 4 rules / archive exp=365 / big-objects size=1048576, got ${RULE_COUNT_P2}/${EXP_P2}/${BIG_SIZE_P2}" >&2
  exit 1
fi
echo "    4 rules, archive expiration=365, big-objects ObjectSizeGreaterThan=1048576"

if [ "${REGION}" = "us-east-1" ]; then
CREATION_P2="$(aws s3api list-buckets \
  --query "Buckets[?Name=='${BUCKET_NAME}'].CreationDate | [0]" --output text)"
if [ "${CREATION_P1}" != "${CREATION_P2}" ]; then
  echo "FAIL: bucket was REPLACED (CreationDate ${CREATION_P1} -> ${CREATION_P2})" >&2
  exit 1
fi
echo "    bucket identity preserved (CreationDate unchanged) — no replacement"
else
  aws s3api head-object --bucket "${BUCKET_NAME}" --region "${REGION}" \
    --key "${IDENTITY_MARKER_KEY}" --version-id "${IDENTITY_MARKER_VERSION}" >/dev/null || {
    echo "FAIL: bucket was REPLACED (identity marker ${IDENTITY_MARKER_KEY} version ${IDENTITY_MARKER_VERSION} is gone from ${BUCKET_NAME})" >&2
    exit 1
  }
  IDENTITY_RECORD_P2="$(identity_record_of)"
  if [ "${IDENTITY_RECORD_P2}" != "${IDENTITY_RECORD_P1}" ]; then
    echo "FAIL: the state record holding ${BUCKET_NAME} is '${IDENTITY_RECORD_P2}' after the update, was '${IDENTITY_RECORD_P1}'" >&2
    exit 1
  fi
  # Delete by version so no delete marker remains: the bucket must be empty for later phases and
  # destroy.
  aws s3api delete-object --bucket "${BUCKET_NAME}" --region "${REGION}" \
    --key "${IDENTITY_MARKER_KEY}" --version-id "${IDENTITY_MARKER_VERSION}" >/dev/null
  IDENTITY_MARKER_VERSION=""
  echo "    bucket identity preserved (marker object kept, record unchanged) — no replacement"
fi

assert_eventbridge_pair "phase 2" "${LEGACY_BUCKET}" "${EB_TRUE_BUCKET}"
assert_eventbridge_absent "phase 2"
assert_alias_spellings "phase 2" "60"
assert_lifecycle_baseline "phase 2" 4 365 60
assert_no_drift "phase 2"

echo "==> Phase 2r: an out-of-band lifecycle change is reported and drift --revert restores it in place (#6609)"
p2r_fail() { # $@ = message lines
  local line
  for line in "$@"; do echo "${line}" >&2; done
  exit 1
}
# Needs 3 matching reads in a row: lifecycle reads flap for seconds after a write.
p2r_await_live() { # $1 = rules|oob, $2 = label
  local want="$1" label="$2" seen=0 i got
  for i in $(seq 1 30); do
    if ! got="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
      --query "join(',', sort(Rules[].ID))" --output text 2>/dev/null)"; then
      got="read-failed"
    fi
    case "${want}:${got}" in
      'rules:abort-mpu,archive,big-objects,tag-scoped' | 'oob:oob-6609') seen=$((seen + 1)) ;;
      *) seen=0 ;;
    esac
    [ "${seen}" -ge 3 ] && return 0
    sleep 2
  done
  p2r_fail "FAIL phase 2r: ${label}: the live rules never settled on ${want} (last: ${got})"
}
p2r_record_of() {
  state_json | jq -r --arg n "${BUCKET_NAME}" \
    '[.resources | to_entries[] | select(.value.physicalId == $n and .value.resourceType == "AWS::S3::Bucket") | .key] | join(",")'
}
P2R_LOGICAL="$(p2r_record_of)" || p2r_fail "FAIL phase 2r premise: could not read state"
if [ -z "${P2R_LOGICAL}" ] || [[ "${P2R_LOGICAL}" == *,* ]]; then
  p2r_fail "FAIL phase 2r premise: expected exactly one AWS::S3::Bucket record holding ${BUCKET_NAME}, got '${P2R_LOGICAL}'"
fi
if [ "${REGION}" != "us-east-1" ]; then
  IDENTITY_MARKER_KEY="cdkd-integ-identity-marker"
  IDENTITY_MARKER_VERSION="$(aws s3api put-object --bucket "${BUCKET_NAME}" --region "${REGION}" \
    --key "${IDENTITY_MARKER_KEY}" --query VersionId --output text)"
  if [ -z "${IDENTITY_MARKER_VERSION}" ] || [ "${IDENTITY_MARKER_VERSION}" = "None" ]; then
    p2r_fail "FAIL phase 2r premise: could not put the identity marker into ${BUCKET_NAME} (VersionId '${IDENTITY_MARKER_VERSION}')"
  fi
fi

aws s3api put-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --lifecycle-configuration '{"Rules":[{"ID":"oob-6609","Status":"Enabled","Filter":{"Prefix":"oob/"},"Expiration":{"Days":1}}]}' \
  >/dev/null || p2r_fail "FAIL phase 2r: the out-of-band put-bucket-lifecycle-configuration failed"
p2r_await_live oob "after the out-of-band put"

set +e
P2R_DRIFT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)"
set -e
P2R_PATHS="$(jq -c --arg id "${P2R_LOGICAL}" \
  '[.[].drifted[] | select(.logicalId == $id) | .changes[].path]' <<<"${P2R_DRIFT}")" \
  || p2r_fail "FAIL phase 2r: could not parse cdkd drift --json" "${P2R_DRIFT}"
case "${P2R_PATHS}" in
  *LifecycleConfiguration*) ;;
  *) p2r_fail "FAIL phase 2r: drift did not report LifecycleConfiguration on ${P2R_LOGICAL} (paths: ${P2R_PATHS})" "${P2R_DRIFT}" ;;
esac
echo "    drift reports the out-of-band lifecycle (${P2R_PATHS})"

REVERT_DIR="$(mktemp -d)"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-2r-before" "${STACK}" "${P2R_LOGICAL}" || exit 1
P2R_REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes >"${REVERT_DIR}/revert-2r.log" 2>&1 || P2R_REVERT_RC=$?
cat "${REVERT_DIR}/revert-2r.log"
# ignore=: DepArmReplaceBucket is a logical id of this stack that carries the needle.
revert_identity_verify "${REVERT_DIR}/revert-ids-2r-before" "${REVERT_DIR}/revert-ids-2r-after" 1 "${REVERT_DIR}/revert-2r.log" ignore=DepArmReplaceBucket || exit 1
[ "${P2R_REVERT_RC}" -eq 0 ] || p2r_fail "FAIL phase 2r: cdkd drift --revert failed (rc=${P2R_REVERT_RC})"
p2r_await_live rules "after drift --revert"
P2R_EXP="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query "Rules[?ID=='archive'].Expiration.Days | [0]" --output text)"
[ "${P2R_EXP}" = 365 ] || p2r_fail "FAIL phase 2r: after --revert the archive expiration is ${P2R_EXP}, want 365"

P2R_LOGICAL_AFTER="$(p2r_record_of)" || p2r_fail "FAIL phase 2r: could not read state"
[ "${P2R_LOGICAL_AFTER}" = "${P2R_LOGICAL}" ] \
  || p2r_fail "FAIL phase 2r: the record holding ${BUCKET_NAME} is '${P2R_LOGICAL_AFTER}' after --revert, was '${P2R_LOGICAL}'"
if [ "${REGION}" = "us-east-1" ]; then
  P2R_CREATION="$(aws s3api list-buckets --query "Buckets[?Name=='${BUCKET_NAME}'].CreationDate | [0]" --output text)"
  [ "${P2R_CREATION}" = "${CREATION_P1}" ] \
    || p2r_fail "FAIL phase 2r: CreationDate ${CREATION_P1} -> ${P2R_CREATION}: --revert replaced the bucket"
else
  aws s3api head-object --bucket "${BUCKET_NAME}" --region "${REGION}" \
    --key "${IDENTITY_MARKER_KEY}" --version-id "${IDENTITY_MARKER_VERSION}" >/dev/null \
    || p2r_fail "FAIL phase 2r: the identity marker version is gone from ${BUCKET_NAME}: --revert replaced the bucket"
  aws s3api delete-object --bucket "${BUCKET_NAME}" --region "${REGION}" \
    --key "${IDENTITY_MARKER_KEY}" --version-id "${IDENTITY_MARKER_VERSION}" >/dev/null
  IDENTITY_MARKER_VERSION=""
fi
echo "    --revert restored the template's rules on the same bucket (record ${P2R_LOGICAL}, identity kept)"
assert_lifecycle_baseline "phase 2r" 4 365 60

echo "==> Phase 2b: re-deploy with a MALFORMED EventBridgeEnabled — must be REFUSED before any write"
set +e
PHASE2B_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_EB_MALFORMED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
PHASE2B_RC=$?
set -e
printf '%s\n' "${PHASE2B_OUT}"
PHASE2B_PLAIN="$(printf '%s' "${PHASE2B_OUT}" | sed 's/\x1b\[[0-9;]*m//g')"
if [ "${PHASE2B_RC}" -eq 0 ]; then
  echo "FAIL [phase 2b]: the malformed EventBridgeEnabled deployed (exit 0); issue #3740 refuses it on the template path" >&2
  exit 1
fi
if ! grep -qF 'EbMalformedBucket (AWS::S3::Bucket): #/NotificationConfiguration.EventBridgeConfiguration.EventBridgeEnabled: expected type: Boolean, found: String' <<<"${PHASE2B_PLAIN}" ||
   ! grep -qF 'CloudFormation refuses it too' <<<"${PHASE2B_PLAIN}"; then
  echo "FAIL [phase 2b]: the deploy failed, but not with the #7896 scalar refusal of EventBridgeEnabled" >&2
  exit 1
fi
echo "    [phase 2b] the malformed EventBridgeEnabled was REFUSED (exit ${PHASE2B_RC})"
assert_eventbridge_absent "phase 2b"
RULE_COUNT_P2B="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET_NAME}" --region "${REGION}" \
  --query 'length(Rules)' --output text)"
if [ "${RULE_COUNT_P2B}" != "4" ]; then
  echo "FAIL [phase 2b]: the refused deploy changed the lifecycle rules (count ${RULE_COUNT_P2B}, expected 4)" >&2
  exit 1
fi
assert_no_drift "phase 2b"

echo "==> Phase 2c: a REVERT replaying a MALFORMED EventBridgeEnabled must warn and skip, never enable"
DEP_ARM_RB_BUCKET="cdkd-lifecycle-deprb-${ACCOUNT_ID}-${CC_ARM_STAMP}"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_EB_REVERT=true CDKD_DEP_ARM_ROLLBACK_BUCKET="${DEP_ARM_RB_BUCKET}" \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback
PHASE2C_RC=$?
set -e
if [ "${PHASE2C_RC}" -eq 0 ]; then
  echo "FAIL [phase 2c]: the inject-fail deploy SUCCEEDED, so there is no journal to roll back" >&2
  exit 1
fi
JOURNAL_FILE="$(mktemp)"
DOCTORED_FILE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" "${JOURNAL_FILE}" >/dev/null
jq '(.segments[].operations[] | select(.logicalId == "EbMalformedBucket" and .changeType == "UPDATE")
  | .previousState.properties.NotificationConfiguration.EventBridgeConfiguration.EventBridgeEnabled) = "yes"' \
  "${JOURNAL_FILE}" > "${DOCTORED_FILE}"
DOCTORED_COUNT="$(jq '[.segments[].operations[] | select(.logicalId == "EbMalformedBucket" and .changeType == "UPDATE")
  | .previousState.properties.NotificationConfiguration.EventBridgeConfiguration.EventBridgeEnabled
  | select(. == "yes")] | length' "${DOCTORED_FILE}")"
if [ "${DOCTORED_COUNT}" != "1" ]; then
  echo "FAIL [phase 2c]: expected exactly one EbMalformedBucket UPDATE op to doctor, got ${DOCTORED_COUNT}" >&2
  jq -c '[.segments[].operations[] | {logicalId, changeType}]' "${JOURNAL_FILE}" >&2
  exit 1
fi
aws s3 cp "${DOCTORED_FILE}" "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null
rm -f "${JOURNAL_FILE}" "${DOCTORED_FILE}"

# Re-point record and journal op to cc-api: an SDK-provider delete reports no guard, and Cloud
# Control can delete the same bucket.
if ! aws s3api head-bucket --bucket "${DEP_ARM_RB_BUCKET}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL [phase 2c] premise: the failing deploy did not create ${DEP_ARM_RB_BUCKET}, so the rollback has no CREATE to revert" >&2
  exit 1
fi
DEP_ARM_ID_WORKDIR="$(mktemp -d)"
aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" "${DEP_ARM_ID_WORKDIR}/journal.json" >/dev/null
jq '(.segments[].operations[] | select(.logicalId == "DepArmRollbackBucket" and .changeType == "CREATE")
  | .provisionedBy) = "cc-api"' "${DEP_ARM_ID_WORKDIR}/journal.json" > "${DEP_ARM_ID_WORKDIR}/journal-cc.json"
DEP_RB_OPS="$(jq --arg b "${DEP_ARM_RB_BUCKET}" '[.segments[].operations[] | select(.logicalId == "DepArmRollbackBucket" and .changeType == "CREATE" and .physicalId == $b)] | length' "${DEP_ARM_ID_WORKDIR}/journal-cc.json")"
if [ "${DEP_RB_OPS}" != "1" ]; then
  echo "FAIL [phase 2c] premise: expected exactly one journaled CREATE of DepArmRollbackBucket naming ${DEP_ARM_RB_BUCKET}, got ${DEP_RB_OPS}" >&2
  jq -c '[.segments[].operations[] | {logicalId, changeType, physicalId}]' "${DEP_ARM_ID_WORKDIR}/journal.json" >&2
  exit 1
fi
aws s3 cp "${DEP_ARM_ID_WORKDIR}/journal-cc.json" "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${DEP_ARM_ID_WORKDIR}/state.json" >/dev/null
DEP_RB_RECORD="$(jq -r '.resources.DepArmRollbackBucket.physicalId // "MISSING"' "${DEP_ARM_ID_WORKDIR}/state.json")"
if [ "${DEP_RB_RECORD}" != "${DEP_ARM_RB_BUCKET}" ]; then
  echo "FAIL [phase 2c] premise: state records DepArmRollbackBucket as ${DEP_RB_RECORD}, expected ${DEP_ARM_RB_BUCKET}" >&2
  exit 1
fi
jq '.resources.DepArmRollbackBucket.provisionedBy = "cc-api"' "${DEP_ARM_ID_WORKDIR}/state.json" \
  > "${DEP_ARM_ID_WORKDIR}/state-cc.json"
aws s3 cp "${DEP_ARM_ID_WORKDIR}/state-cc.json" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
deny_get_bucket_location "${DEP_ARM_RB_BUCKET}"
DEP_RB_EVENTS_PREFIX="cdkd/${STACK}/${REGION}/deployments/"
DEP_RB_KEYS_BEFORE="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${DEP_RB_EVENTS_PREFIX}" --query 'Contents[].Key' --output text | tr '\t' ' ')"

set +e
PHASE2C_OUT="$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)"
PHASE2C_ROLLBACK_RC=$?
set -e
printf '%s\n' "${PHASE2C_OUT}"
if [ "${PHASE2C_ROLLBACK_RC}" -ne 0 ]; then
  echo "FAIL [phase 2c]: cdkd rollback exited ${PHASE2C_ROLLBACK_RC}" >&2
  exit 1
fi
PHASE2C_PLAIN="$(printf '%s' "${PHASE2C_OUT}" | sed 's/\x1b\[[0-9;]*m//g')"
if ! grep -q 'EventBridgeEnabled must be a boolean' <<<"${PHASE2C_PLAIN}" ||
   ! grep -q 'Leaving the whole notification configuration unapplied' <<<"${PHASE2C_PLAIN}"; then
  echo "FAIL [phase 2c]: the revert did not warn-and-skip the malformed EventBridgeEnabled (#1759)" >&2
  exit 1
fi
echo "    [phase 2c] the revert WARNED and skipped the malformed EventBridgeEnabled (#1759)"
assert_eventbridge_absent "phase 2c"
assert_gone "rollback journal ${JOURNAL_KEY} still exists after the phase 2c rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"

assert_gone_eventually "[phase 2c] ${DEP_ARM_RB_BUCKET} survived the rollback of its CREATE" \
  aws s3api head-bucket --bucket "${DEP_ARM_RB_BUCKET}" --region "${REGION}"
DEP_RB_KEYS_AFTER="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${DEP_RB_EVENTS_PREFIX}" --query 'Contents[].Key' --output text)"
DEP_RB_JSONL_KEY=""
DEP_RB_JSONL_COUNT=0
for dep_rb_key in ${DEP_RB_KEYS_AFTER}; do
  case "${dep_rb_key}" in
    *.jsonl)
      case " ${DEP_RB_KEYS_BEFORE} " in
        *" ${dep_rb_key} "*) : ;;
        *)
          DEP_RB_JSONL_KEY="${dep_rb_key}"
          DEP_RB_JSONL_COUNT=$((DEP_RB_JSONL_COUNT + 1))
          ;;
      esac
      ;;
  esac
done
if [ "${DEP_RB_JSONL_COUNT}" -ne 1 ]; then
  echo "FAIL [phase 2c]: expected exactly 1 new {runId}.jsonl from 'cdkd rollback', got ${DEP_RB_JSONL_COUNT} (before: ${DEP_RB_KEYS_BEFORE}; after: ${DEP_RB_KEYS_AFTER})" >&2
  exit 1
fi
DEP_RB_EVENTS="$(aws s3 cp "s3://${STATE_BUCKET}/${DEP_RB_JSONL_KEY}" - )"
dep_rb_jq() { # usage: dep_rb_jq <filter>  -> raw value over the slurped NDJSON
  printf '%s\n' "${DEP_RB_EVENTS}" | jq -r -s "$1" || {
    echo "FAIL [phase 2c]: jq could not parse s3://${STATE_BUCKET}/${DEP_RB_JSONL_KEY} as NDJSON" >&2
    exit 1
  }
}
DEP_RB_COMMAND="$(dep_rb_jq '[.[] | select(.eventType == "RUN_STARTED")] | if length == 1 then .[0].command // "MISSING" else "RUN_STARTED x\(length)" end')" || exit 1
DEP_RB_GUARD="$(dep_rb_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE")] | map("\(.logicalId)|\(.operation)|\(.guard)|\(.physicalId)|\(.provisionedBy)|\(.resourceType)") | join(",")')" || exit 1
DEP_RB_GUARD_WANT="DepArmRollbackBucket|DELETE|cc-delete-region-identity|${DEP_ARM_RB_BUCKET}|cc-api|AWS::S3::Bucket"
DEP_RB_REASON="$(dep_rb_jq '[.[] | select(.eventType == "RESOURCE_GUARD_INDETERMINATE")] | .[0].reason // "MISSING"')" || exit 1
DEP_RB_REVERTED="$(dep_rb_jq '[.[] | select(.eventType == "ROLLBACK_RESOURCE_SUCCEEDED" and .logicalId == "DepArmRollbackBucket")] | map("\(.operation)|\(.provisionedBy)") | join(",")')" || exit 1
if [ "${DEP_RB_COMMAND}" != "rollback" ] || [ "${DEP_RB_GUARD}" != "${DEP_RB_GUARD_WANT}" ] \
  || [ "${DEP_RB_REVERTED}" != "CREATE|cc-api" ]; then
  echo "FAIL [phase 2c]: rollback run record is wrong: RUN_STARTED.command=${DEP_RB_COMMAND} (expected rollback), guard rows=[${DEP_RB_GUARD}] (expected [${DEP_RB_GUARD_WANT}]), ROLLBACK_RESOURCE_SUCCEEDED=[${DEP_RB_REVERTED}] (expected [CREATE|cc-api])" >&2
  printf '%s\n' "${DEP_RB_EVENTS}" >&2
  exit 1
fi
case "${DEP_RB_REASON}" in
  *"s3:GetBucketLocation on ${DEP_ARM_RB_BUCKET} could not be answered"*"AccessDenied"*) : ;;
  *)
    echo "FAIL [phase 2c]: the guard row's reason does not name the denied probe and its error class: ${DEP_RB_REASON}" >&2
    exit 1
    ;;
esac
case "${DEP_RB_REASON}" in
  *"assumed-role"*|*"arn:aws:sts::"*|*"is not authorized to perform"*)
    echo "FAIL [phase 2c]: the PERSISTED reason carries caller identity: ${DEP_RB_REASON}" >&2
    exit 1
    ;;
esac
rm -rf "${DEP_ARM_ID_WORKDIR}"
echo "    [phase 2c] the rollback's delete of ${DEP_ARM_RB_BUCKET} persisted one RESOURCE_GUARD_INDETERMINATE (operation DELETE) in ${DEP_RB_JSONL_KEY}"

RN_OLD_BUCKET="cdkd-lifecycle-rnold-${ACCOUNT_ID}-${CC_ARM_STAMP}"
RN_NEW_BUCKET="cdkd-lifecycle-rnnew-${ACCOUNT_ID}-${CC_ARM_STAMP}"
echo "==> Phase 2d: a rollback re-adopting a replaced bucket must REFUSE ${RN_OLD_BUCKET}, made outside the stack"
CDKD_TEST_UPDATE=true CDKD_RENAME_ARM_BUCKET="${RN_OLD_BUCKET}" \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
set +e
CDKD_TEST_UPDATE=true CDKD_RENAME_ARM_BUCKET="${RN_NEW_BUCKET}" CDKD_RENAME_ARM_FAIL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback --force-stateful-recreation
RN_FAIL_RC=$?
set -e
if [ "${RN_FAIL_RC}" -eq 0 ]; then
  echo "FAIL [phase 2d]: the inject-fail deploy SUCCEEDED, so there is no replacement to roll back" >&2
  exit 1
fi
aws s3api head-bucket --bucket "${RN_OLD_BUCKET}" --region "${REGION}" >/dev/null || {
  echo "FAIL [phase 2d] premise: ${RN_OLD_BUCKET} did not survive the failed deploy (its delete should wait for a success)" >&2
  exit 1
}
aws s3api head-bucket --bucket "${RN_NEW_BUCKET}" --region "${REGION}" >/dev/null || {
  echo "FAIL [phase 2d] premise: the replacement did not create ${RN_NEW_BUCKET}" >&2
  exit 1
}
RN_RECORD="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.RenameArmBucket.physicalId // "MISSING"')"
if [ "${RN_RECORD}" != "${RN_NEW_BUCKET}" ]; then
  echo "FAIL [phase 2d] premise: state records RenameArmBucket as ${RN_RECORD}, expected ${RN_NEW_BUCKET}" >&2
  exit 1
fi
rn_deferred_ops() {
  aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - | jq --arg b "${RN_NEW_BUCKET}" --arg o "${RN_OLD_BUCKET}" --arg r "${REGION}" \
    '[.segments[].operations[] | select(.logicalId == "RenameArmBucket" and .changeType == "UPDATE"
      and .physicalId == $b and .previousState.physicalId == $o
      and .oldResourceMaySurvive == "deferred"
      and ((.oldResourceIdentity // "") | startswith($r + "|")))] | length'
}
RN_OPS="$(rn_deferred_ops)"
if [ "${RN_OPS}" != "1" ]; then
  echo "FAIL [phase 2d] premise: expected exactly one journaled UPDATE of RenameArmBucket ${RN_OLD_BUCKET} -> ${RN_NEW_BUCKET} with oldResourceMaySurvive 'deferred' and an oldResourceIdentity in ${REGION}, got ${RN_OPS}" >&2
  exit 1
fi

aws s3api delete-bucket --bucket "${RN_OLD_BUCKET}" --region "${REGION}"
assert_gone_eventually "[phase 2d] premise: the out-of-band delete of ${RN_OLD_BUCKET} did not take" \
  aws s3api head-bucket --bucket "${RN_OLD_BUCKET}" --region "${REGION}"
plant_bucket "${RN_OLD_BUCKET}" "${REGION}"
RN_MARKER="phase2d-$(date -u +%s)"
aws s3api put-bucket-tagging --bucket "${RN_OLD_BUCKET}" --region "${REGION}" \
  --tagging "TagSet=[{Key=cdkd-integ-marker,Value=${RN_MARKER}}]" || {
  echo "FAIL [phase 2d] premise: could not tag ${RN_OLD_BUCKET}" >&2
  exit 1
}

set +e
RN_OUT="$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)"
RN_RC=$?
set -e
printf '%s\n' "${RN_OUT}"
RN_FLAT="$(printf '%s' "${RN_OUT}" | sed 's/\x1b\[[0-9;]*m//g' | tr '\n' ' ' | tr -s ' ')"
if grep -qF -- 'was not deleted yet' <<<"${RN_FLAT}"; then
  echo "FAIL [phase 2d]: the rollback RE-ADOPTED ${RN_OLD_BUCKET}, a bucket this stack never made" >&2
  exit 1
fi
if grep -qF -- 'was ADOPTED, not created' <<<"${RN_FLAT}"; then
  echo "FAIL [phase 2d]: the re-create ADOPTED ${RN_OLD_BUCKET}, a bucket this stack never made" >&2
  exit 1
fi
if [ "${RN_RC}" -eq 0 ]; then
  echo "FAIL [phase 2d]: cdkd rollback SUCCEEDED, so it reverted onto ${RN_OLD_BUCKET}, which it did not make" >&2
  exit 1
fi
if [ "${REGION}" = "us-east-1" ]; then
  RN_NEEDLES=('Cannot reverse the replacement of RenameArmBucket (AWS::S3::Bucket): AWS reports a resource under the old physical id'
    "its creation date differs from the one read when the deploy deferred the old bucket's delete, and in us-east-1 only a re-create changes it"
    "so another resource took that name after the stack's was deleted")
else
  RN_NEEDLES=('Cannot reverse the replacement of RenameArmBucket (AWS::S3::Bucket): the bucket under the old name'
    'may have been re-created or modified since the failed deploy')
fi
for needle in "${RN_NEEDLES[@]}" 'Nothing was sent and the journal is kept.'; do
  if ! grep -qF -- "${needle}" <<<"${RN_FLAT}"; then
    echo "FAIL [phase 2d]: rollback output lacks message fragment: ${needle}" >&2
    exit 1
  fi
done
RN_TAG="$(aws s3api get-bucket-tagging --bucket "${RN_OLD_BUCKET}" --region "${REGION}" \
  --query "TagSet[?Key=='cdkd-integ-marker'].Value | [0]" --output text 2>&1)" || RN_TAG="<get-bucket-tagging failed: ${RN_TAG}>"
if [ "${RN_TAG}" != "${RN_MARKER}" ]; then
  echo "FAIL [phase 2d]: ${RN_OLD_BUCKET} was reconfigured by the refused revert (marker tag '${RN_TAG}', expected '${RN_MARKER}')" >&2
  exit 1
fi
aws s3api head-bucket --bucket "${RN_NEW_BUCKET}" --region "${REGION}" >/dev/null || {
  echo "FAIL [phase 2d]: the refused revert deleted ${RN_NEW_BUCKET}" >&2
  exit 1
}
RN_RECORD="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.RenameArmBucket.physicalId // "MISSING"')"
if [ "${RN_RECORD}" != "${RN_NEW_BUCKET}" ]; then
  echo "FAIL [phase 2d]: state records RenameArmBucket as ${RN_RECORD} after the refused revert, expected ${RN_NEW_BUCKET}" >&2
  exit 1
fi
RN_OPS="$(rn_deferred_ops)"
if [ "${RN_OPS}" != "1" ]; then
  echo "FAIL [phase 2d]: the refused revert did not keep its journaled op (got ${RN_OPS} matching ops)" >&2
  exit 1
fi
echo "    [phase 2d] refused (rc=${RN_RC}): ${RN_OLD_BUCKET} untouched, ${RN_NEW_BUCKET} kept and still recorded, journal kept"

echo "==> Phase 2d teardown"
aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null
aws s3api delete-bucket --bucket "${RN_OLD_BUCKET}" --region "${REGION}"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone_eventually "[phase 2d] ${RN_NEW_BUCKET} survived the deploy that removed it" \
  aws s3api head-bucket --bucket "${RN_NEW_BUCKET}" --region "${REGION}"
assert_gone_eventually "[phase 2d] ${RN_OLD_BUCKET} survived its teardown" \
  aws s3api head-bucket --bucket "${RN_OLD_BUCKET}" --region "${REGION}"

# Tag before the failed deploy: outside us-east-1 tagging moves CreationDate, which the deferral
# journals.
RL_OLD_BUCKET="cdkd-lifecycle-rlold-${ACCOUNT_ID}-${CC_ARM_STAMP}"
RL_NEW_BUCKET="cdkd-lifecycle-rlnew-${ACCOUNT_ID}-${CC_ARM_STAMP}"
echo "==> Phase 2e: a rollback of a failed bucket rename must RE-ADOPT ${RL_OLD_BUCKET}"
CDKD_TEST_UPDATE=true CDKD_RENAME_ARM_BUCKET="${RL_OLD_BUCKET}" \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
RL_MARKER="phase2e-$(date -u +%s)"
# put-bucket-tagging replaces the whole tag set, so keep the template's tag.
aws s3api put-bucket-tagging --bucket "${RL_OLD_BUCKET}" --region "${REGION}" \
  --tagging "TagSet=[{Key=cdkd-integ-arm,Value=template},{Key=cdkd-integ-marker,Value=${RL_MARKER}}]" || {
  echo "FAIL [phase 2e] premise: could not tag ${RL_OLD_BUCKET}" >&2
  exit 1
}
set +e
CDKD_TEST_UPDATE=true CDKD_RENAME_ARM_BUCKET="${RL_NEW_BUCKET}" CDKD_RENAME_ARM_FAIL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback --force-stateful-recreation
RL_FAIL_RC=$?
set -e
if [ "${RL_FAIL_RC}" -eq 0 ]; then
  echo "FAIL [phase 2e]: the inject-fail deploy SUCCEEDED, so there is no replacement to roll back" >&2
  exit 1
fi
aws s3api head-bucket --bucket "${RL_OLD_BUCKET}" --region "${REGION}" >/dev/null || {
  echo "FAIL [phase 2e] premise: ${RL_OLD_BUCKET} did not survive the failed deploy" >&2
  exit 1
}
aws s3api head-bucket --bucket "${RL_NEW_BUCKET}" --region "${REGION}" >/dev/null || {
  echo "FAIL [phase 2e] premise: the replacement did not create ${RL_NEW_BUCKET}" >&2
  exit 1
}
RL_OPS="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - | jq --arg b "${RL_NEW_BUCKET}" --arg o "${RL_OLD_BUCKET}" --arg r "${REGION}" \
  '[.segments[].operations[] | select(.logicalId == "RenameArmBucket" and .changeType == "UPDATE"
    and .physicalId == $b and .previousState.physicalId == $o
    and .oldResourceMaySurvive == "deferred"
    and ((.oldResourceIdentity // "") | startswith($r + "|")))] | length')"
if [ "${RL_OPS}" != "1" ]; then
  echo "FAIL [phase 2e] premise: expected one journaled deferred UPDATE of RenameArmBucket ${RL_OLD_BUCKET} -> ${RL_NEW_BUCKET} with an oldResourceIdentity in ${REGION}, got ${RL_OPS}" >&2
  exit 1
fi

set +e
RL_OUT="$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)"
RL_RC=$?
set -e
printf '%s\n' "${RL_OUT}"
RL_FLAT="$(printf '%s' "${RL_OUT}" | sed 's/\x1b\[[0-9;]*m//g' | tr '\n' ' ' | tr -s ' ')"
if [ "${RL_RC}" -ne 0 ]; then
  echo "FAIL [phase 2e]: cdkd rollback exited ${RL_RC}, refusing the stack's own bucket" >&2
  exit 1
fi
if grep -qF -- 'could not verify that the old resource' <<<"${RL_FLAT}"; then
  echo "FAIL [phase 2e]: the re-adopt of ${RL_OLD_BUCKET} was unverified (its owner could not be read)" >&2
  exit 1
fi
if ! grep -qF -- 'was not deleted yet' <<<"${RL_FLAT}"; then
  echo "FAIL [phase 2e]: the rollback did not re-adopt ${RL_OLD_BUCKET} (no 'was not deleted yet' line)" >&2
  exit 1
fi
RL_RECORD="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.RenameArmBucket.physicalId // "MISSING"')"
if [ "${RL_RECORD}" != "${RL_OLD_BUCKET}" ]; then
  echo "FAIL [phase 2e]: state records RenameArmBucket as ${RL_RECORD} after the rollback, expected ${RL_OLD_BUCKET}" >&2
  exit 1
fi
assert_gone_eventually "[phase 2e] the rollback left the new bucket ${RL_NEW_BUCKET}" \
  aws s3api head-bucket --bucket "${RL_NEW_BUCKET}" --region "${REGION}"
RL_TAG="$(aws s3api get-bucket-tagging --bucket "${RL_OLD_BUCKET}" --region "${REGION}" \
  --query "TagSet[?Key=='cdkd-integ-marker'].Value | [0]" --output text 2>&1)" || RL_TAG="<get-bucket-tagging failed: ${RL_TAG}>"
if [ "${RL_TAG}" != "${RL_MARKER}" ]; then
  echo "FAIL [phase 2e]: ${RL_OLD_BUCKET} lost its marker tag (got '${RL_TAG}', expected '${RL_MARKER}')" >&2
  exit 1
fi
assert_gone "[phase 2e] the clean rollback left its journal ${JOURNAL_KEY}" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "    [phase 2e] re-adopted: state names ${RL_OLD_BUCKET} (marker kept), ${RL_NEW_BUCKET} deleted, journal gone"

echo "==> Phase 2e teardown"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone_eventually "[phase 2e] ${RL_OLD_BUCKET} survived the deploy that removed it" \
  aws s3api head-bucket --bucket "${RL_OLD_BUCKET}" --region "${REGION}"

echo "==> Phase 2f: converge an unsettled LifecycleConfiguration whose rules the writer folds (#8445)"
legacy_unsettled() { # the LegacyBucket record's unsettledProperties, comma-joined
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${LEGACY_BUCKET}" '[.resources[]
        | select(.resourceType == "AWS::S3::Bucket" and .physicalId == $name)
        | (.unsettledProperties // [])[]] | join(",")'
}
P2F_DIR="$(mktemp -d)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${P2F_DIR}/state.json" --region "${REGION}" >/dev/null
jq --arg name "${LEGACY_BUCKET}" '(.resources[] | select(.resourceType == "AWS::S3::Bucket" and .physicalId == $name)) |= (.unsettledProperties = ["LifecycleConfiguration"])' \
  "${P2F_DIR}/state.json" > "${P2F_DIR}/state.new.json"
aws s3 cp "${P2F_DIR}/state.new.json" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
[ "$(legacy_unsettled)" = "LifecycleConfiguration" ] || {
  echo "FAIL [phase 2f]: could not mark LifecycleConfiguration unsettled on the LegacyBucket record ('$(legacy_unsettled)')" >&2
  exit 1
}
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${P2F_DIR}/deploy.log" 2>&1
P2F_RC=$?
set -e
cat "${P2F_DIR}/deploy.log"
[ "${P2F_RC}" -eq 0 ] || { echo "FAIL [phase 2f]: the converging deploy failed (rc=${P2F_RC})" >&2; exit 1; }
if grep -q "AWS does not yet show" "${P2F_DIR}/deploy.log"; then
  echo "FAIL [phase 2f]: the converging deploy kept LegacyBucket's LifecycleConfiguration unsettled (go-to-k/cdkd#8445):" >&2
  grep -n "does not yet show" "${P2F_DIR}/deploy.log" >&2
  exit 1
fi
P2F_RECORD="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq -r --arg name "${LEGACY_BUCKET}" '[.resources | to_entries[]
      | select(.value.resourceType == "AWS::S3::Bucket" and .value.physicalId == $name)
      | "\(.key)/\(.value.provisionedBy // "sdk")"] | join(",")')"
[ "${P2F_RECORD}" = "LegacyBucket/sdk" ] || {
  echo "FAIL [phase 2f]: expected one SDK-routed LegacyBucket record for ${LEGACY_BUCKET}, found '${P2F_RECORD}'" >&2
  exit 1
}
P2F_LEFT="$(legacy_unsettled)"
[ -z "${P2F_LEFT}" ] || {
  echo "FAIL [phase 2f]: the LegacyBucket record still names '${P2F_LEFT}' unsettled after converging (go-to-k/cdkd#8445)" >&2
  exit 1
}
rm -rf "${P2F_DIR}"
P2F_DIR=""
echo "    [phase 2f] the unsettled LifecycleConfiguration converged and cleared (go-to-k/cdkd#8445)"

alias_unsettled() { # the AliasSpellingBucket record's unsettledProperties, sorted and comma-joined
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${ALIAS_BUCKET}" '[.resources[]
        | select(.resourceType == "AWS::S3::Bucket" and .physicalId == $name)
        | (.unsettledProperties // [])[]] | sort | join(",")'
}
alias_record() { # "<logicalId>/<route>" of every record naming ALIAS_BUCKET
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${ALIAS_BUCKET}" '[.resources | to_entries[]
        | select(.value.resourceType == "AWS::S3::Bucket" and .value.physicalId == $name)
        | "\(.key)/\(.value.provisionedBy // "sdk")"] | join(",")'
}
alias_rewrite() { # $1 = phase label, $2 = jq update applied to the AliasSpellingBucket record
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${P2F_DIR}/state.json" --region "${REGION}" >/dev/null
  jq --arg name "${ALIAS_BUCKET}" "(.resources[] | select(.resourceType == \"AWS::S3::Bucket\" and .physicalId == \$name)) |= ($2)" \
    "${P2F_DIR}/state.json" > "${P2F_DIR}/state.new.json"
  aws s3 cp "${P2F_DIR}/state.new.json" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
}
alias_deploy() { # $1 = phase label, then env assignments; the log lands in ${P2F_DIR}/deploy.log
  local label="$1"; shift
  set +e
  env CDKD_TEST_UPDATE=true ${@+"$@"} node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${P2F_DIR}/deploy.log" 2>&1
  local rc=$?
  set -e
  cat "${P2F_DIR}/deploy.log"
  [ "${rc}" -eq 0 ] || { echo "FAIL [${label}]: the deploy failed (rc=${rc})" >&2; exit 1; }
  [ "$(alias_record)" = "AliasSpellingBucket/sdk" ] || {
    echo "FAIL [${label}]: expected one SDK-routed AliasSpellingBucket record for ${ALIAS_BUCKET}, found '$(alias_record)'" >&2
    exit 1
  }
}
P2F_DIR="$(mktemp -d)"

echo "==> Phase 2g: converge an unsettled NotificationConfiguration whose topic S3 gave an Id (#8453)"
alias_rewrite "phase 2g" '.unsettledProperties = ["NotificationConfiguration"]'
[ "$(alias_unsettled)" = "NotificationConfiguration" ] || {
  echo "FAIL [phase 2g]: could not mark NotificationConfiguration unsettled ('$(alias_unsettled)')" >&2
  exit 1
}
P2G_IDS="$(aws s3api get-bucket-notification-configuration --bucket "${ALIAS_BUCKET}" --region "${REGION}" \
  --query 'length(TopicConfigurations[?Id != null])' --output text)"
[ "${P2G_IDS}" = "1" ] || {
  echo "FAIL [phase 2g]: premise: expected AliasSpellingBucket's one topic to carry an S3-generated Id, got '${P2G_IDS}'" >&2
  exit 1
}
alias_deploy "phase 2g"
if grep -q "AWS does not yet show" "${P2F_DIR}/deploy.log"; then
  echo "FAIL [phase 2g]: the converging deploy kept a property unsettled (go-to-k/cdkd#8453):" >&2
  grep -n "does not yet show" "${P2F_DIR}/deploy.log" >&2
  exit 1
fi
[ -z "$(alias_unsettled)" ] || {
  echo "FAIL [phase 2g]: AliasSpellingBucket still names '$(alias_unsettled)' unsettled (go-to-k/cdkd#8453)" >&2
  exit 1
}
echo "    [phase 2g] the unsettled NotificationConfiguration converged on the S3-generated Id"

echo "==> Phase 2h: drift against the template baseline accepts the S3-generated topic Id (#8451)"
alias_rewrite "phase 2h" 'del(.observedProperties)'
P2H_BASELINE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq -r --arg name "${ALIAS_BUCKET}" '[.resources[]
      | select(.resourceType == "AWS::S3::Bucket" and .physicalId == $name)
      | (has("observedProperties") | tostring) + ":" + ((.properties.NotificationConfiguration.TopicConfigurations // [])[0] | has("Id") | tostring)
        + ":" + ((.properties.LifecycleConfiguration.Rules // [])[1] | has("Id") | tostring)]
      | join(",")')"
[ "${P2H_BASELINE}" = "false:false:false" ] || {
  echo "FAIL [phase 2h]: premise: expected a template-baseline record whose topic and second lifecycle rule declare no Id, got '${P2H_BASELINE}'" >&2
  exit 1
}
P2H_GEN="$(aws s3api get-bucket-lifecycle-configuration --bucket "${ALIAS_BUCKET}" --region "${REGION}" \
  --query "length(Rules[?Prefix=='idless/' && ID != null])" --output text)"
[ "${P2H_GEN}" = "1" ] || {
  echo "FAIL [phase 2h]: premise: expected S3 to hold the Id-less rule under a generated Id, got '${P2H_GEN}'" >&2
  exit 1
}
set +e
P2H_REPORT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)"
P2H_RC=$?
set -e
P2H_SEEN="$(jq -r --arg stack "${STACK}" '
  [.[] | select(.stack == $stack) | (.clean[], .drifted[]) | select(.logicalId == "AliasSpellingBucket")] | length
' <<<"${P2H_REPORT}")" || { echo "FAIL [phase 2h]: unreadable drift report (rc=${P2H_RC}): ${P2H_REPORT}" >&2; exit 1; }
[ "${P2H_SEEN}" = "1" ] || {
  echo "FAIL [phase 2h]: drift did not compare AliasSpellingBucket (rc=${P2H_RC}): ${P2H_REPORT}" >&2
  exit 1
}
P2H_PATHS="$(jq -r --arg stack "${STACK}" '
  [.[] | select(.stack == $stack)] as $r |
  if ($r | length) != 1 then error("no single report for the stack") else
  [$r[0].drifted[] | select(.logicalId == "AliasSpellingBucket") | (.changes // [])[].path] | join(",") end
' <<<"${P2H_REPORT}")" || { echo "FAIL [phase 2h]: unreadable drift report (rc=${P2H_RC}): ${P2H_REPORT}" >&2; exit 1; }
if [[ "${P2H_PATHS}" == *NotificationConfiguration* || "${P2H_PATHS}" == *LifecycleConfiguration* ]]; then
  echo "FAIL [phase 2h]: drift reports AliasSpellingBucket's notification or lifecycle against its template (go-to-k/cdkd#8451): '${P2H_PATHS}'" >&2
  exit 1
fi
[ -z "${P2H_PATHS}" ] || echo "    NOTE [phase 2h]: drift reports other AliasSpellingBucket paths against its template: ${P2H_PATHS}"
echo "    [phase 2h] the template-baseline AliasSpellingBucket notification and lifecycle compare clean"

echo "==> Phase 2i: remove AliasSpellingBucket's unsettled notification and lifecycle configurations (#8453)"
alias_rewrite "phase 2i" '.unsettledProperties = ["LifecycleConfiguration", "NotificationConfiguration"]'
[ "$(alias_unsettled)" = "LifecycleConfiguration,NotificationConfiguration" ] || {
  echo "FAIL [phase 2i]: could not mark both configurations unsettled ('$(alias_unsettled)')" >&2
  exit 1
}
alias_deploy "phase 2i" CDKD_TEST_REMOVE_ALIAS_CONFIGS=true
P2I_LEFT="$(alias_unsettled)"
if [ -n "${P2I_LEFT}" ]; then
  echo "    [phase 2i] the first read still held '${P2I_LEFT}'; converging again"
  alias_deploy "phase 2i (again)" CDKD_TEST_REMOVE_ALIAS_CONFIGS=true
  [ -z "$(alias_unsettled)" ] || {
    echo "FAIL [phase 2i]: AliasSpellingBucket still names '$(alias_unsettled)' unsettled after the second deploy" >&2
    exit 1
  }
fi
P2I_TOPICS="$(aws s3api get-bucket-notification-configuration --bucket "${ALIAS_BUCKET}" --region "${REGION}" \
  --query 'length(TopicConfigurations || `[]`)' --output text)"
[ "${P2I_TOPICS}" = "0" ] || { echo "FAIL [phase 2i]: ${ALIAS_BUCKET} still holds ${P2I_TOPICS} topic target(s)" >&2; exit 1; }
if P2I_LC="$(aws s3api get-bucket-lifecycle-configuration --bucket "${ALIAS_BUCKET}" --region "${REGION}" 2>&1)"; then
  echo "FAIL [phase 2i]: ${ALIAS_BUCKET} still holds a lifecycle configuration" >&2
  exit 1
fi
[[ "${P2I_LC}" == *NoSuchLifecycleConfiguration* ]] || {
  echo "FAIL [phase 2i]: reading ${ALIAS_BUCKET}'s lifecycle failed: ${P2I_LC}" >&2
  exit 1
}
rm -rf "${P2F_DIR}"
P2F_DIR=""
echo "    [phase 2i] both removals reached AWS and the record names nothing unsettled"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone_eventually "bucket ${BUCKET_NAME} still exists after destroy" aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}"
echo "    bucket deleted"

assert_gone_eventually "legacy bucket ${LEGACY_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${LEGACY_BUCKET}" --region "${REGION}"
assert_gone_eventually "EventBridge bucket ${EB_TRUE_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${EB_TRUE_BUCKET}" --region "${REGION}"
assert_gone_eventually "alias-spelling bucket ${ALIAS_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${ALIAS_BUCKET}" --region "${REGION}"
assert_gone_eventually "malformed-EventBridge bucket ${EB_MALFORMED_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${EB_MALFORMED_BUCKET}" --region "${REGION}"
assert_gone "notification topic ${NOTIFY_TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --topic-arn "${NOTIFY_TOPIC_ARN}" --region "${REGION}"
echo "    legacy + EventBridge + alias buckets and the notification topic deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — S3 lifecycle V1/V2 normalization CREATE + in-place UPDATE + destroy, all 3 phases passed"
