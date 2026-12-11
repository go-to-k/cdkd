#!/usr/bin/env bash
# verify.sh — cdkd CloudFront KeyValueStore ImportSource replacement (go-to-k/cdkd#8047).
#
# CloudFormation plans a replacement when ImportSource is added, changed or
# removed (the registry schema leaves it mutable; the reference says "Updates
# are not supported"), and fails it because the store's required Name is kept.
# cdkd used to send the removal as an in-place Cloud Control update that AWS
# applied as a no-op: exit 0, the same store, the record saying the import was
# gone. It now plans the replacement, which the stateful-type guard refuses.
#
# Phases:
#   0. Create a throwaway S3 bucket + import object (outside the stack).
#   1. Deploy the store WITH ImportSource; record its Id.
#   2. Deploy WITHOUT ImportSource: must exit non-zero with the stateful
#      replacement refusal naming ImportSource and the kept Name, and the
#      store must keep its Id (nothing replaced, nothing applied).
#   3. Destroy; assert the store and the state file are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail

cd "$(dirname "$0")"

STACK="CdkdKvsImportSourceReplace"
KVS_NAME="${STACK}-kvs"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
SRC_BUCKET="cdkd-integ-kvs-src-${ACCOUNT}-${REGION}"
SRC_KEY="kvs.json"
export CDKD_KVS_SOURCE_ARN="arn:aws:s3:::${SRC_BUCKET}/${SRC_KEY}"

# rc 0 + the Id on stdout = exists; rc 1 = confirmed gone; any other probe
# failure (throttle, auth) hard-FAILs instead of reading as "gone".
kvs_id() {
  local out
  if out="$(aws cloudfront describe-key-value-store --name "${KVS_NAME}" \
    --query 'KeyValueStore.Id' --output text 2>&1)"; then
    echo "${out}"; return 0
  fi
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    return 1
  fi
  echo "FAIL: kvs probe undetermined: ${out}" >&2; exit 1
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local etag
  etag="$(aws cloudfront describe-key-value-store --name "${KVS_NAME}" --query ETag --output text 2>/dev/null)"
  if [ -n "${etag}" ] && [ "${etag}" != "None" ]; then
    # Loud on failure: a store still PROVISIONING its import refuses the
    # delete, and a silent miss would leave an orphan.
    local out
    out="$(aws cloudfront delete-key-value-store --name "${KVS_NAME}" --if-match "${etag}" 2>&1)" \
      || echo "WARN: cleanup could not delete ${KVS_NAME} (delete it by hand): ${out}" >&2
  fi
  aws s3 rm "s3://${SRC_BUCKET}" --recursive --region "${REGION}" >/dev/null 2>&1
  aws s3api delete-bucket --bucket "${SRC_BUCKET}" --region "${REGION}" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

# --- Phase 0: the import object ---------------------------------------
echo "==> Phase 0: create the import object"
if [ "${REGION}" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "${SRC_BUCKET}" --region "${REGION}" >/dev/null
else
  aws s3api create-bucket --bucket "${SRC_BUCKET}" --region "${REGION}" \
    --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
fi
printf '{"data":[{"key":"k1","value":"v1"}]}' \
  | aws s3 cp - "s3://${SRC_BUCKET}/${SRC_KEY}" --region "${REGION}" >/dev/null

# --- Phase 1: deploy with ImportSource ----------------------------------
echo "==> Phase 1: deploy the store with ImportSource"
env -u CDKD_TEST_PHASE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
ID1="$(kvs_id)" || { echo "FAIL: store missing after Phase 1" >&2; exit 1; }
echo "    store ${KVS_NAME} id ${ID1}"

# --- Phase 2: drop ImportSource (must be refused as a replacement) -------
echo "==> Phase 2: deploy without ImportSource (must refuse the replacement)"
REFUSE_LOG="$(mktemp)"
if CDKD_TEST_PHASE=drop node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${REFUSE_LOG}" 2>&1; then
  # The pre-#8047 symptom: the removal sent as an in-place update, exit 0.
  echo "FAIL: Phase 2 deploy without ImportSource succeeded (removal applied in place, #8047)" >&2
  cat "${REFUSE_LOG}" >&2; exit 1
fi
grep -qF 'requires replacement (immutable property changed: ImportSource)' "${REFUSE_LOG}" \
  || { echo "FAIL: Phase 2 deploy failed, but not as an ImportSource replacement" >&2; cat "${REFUSE_LOG}" >&2; exit 1; }
grep -qF 'but it is a stateful resource' "${REFUSE_LOG}" \
  || { echo "FAIL: Phase 2 refusal is not the stateful guard" >&2; cat "${REFUSE_LOG}" >&2; exit 1; }
grep -qF 'CloudFormation was measured replacing it on a ImportSource change, and failing that replacement on the Name it keeps' "${REFUSE_LOG}" \
  || { echo "FAIL: Phase 2 refusal does not cite the CloudFormation measurement" >&2; cat "${REFUSE_LOG}" >&2; exit 1; }
rm -f "${REFUSE_LOG}"
ID2="$(kvs_id)" || { echo "FAIL: store gone after the refused Phase 2" >&2; exit 1; }
[ "${ID2}" = "${ID1}" ] || { echo "FAIL: store Id changed in the refused Phase 2 (${ID1} -> ${ID2})" >&2; exit 1; }
echo "    refused at the plan; store ${ID1} untouched"

# --- Phase 3: destroy ----------------------------------------------------
echo "==> Phase 3: destroy"
env -u CDKD_TEST_PHASE node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
if kvs_id >/dev/null; then
  echo "FAIL: store ${KVS_NAME} still exists after destroy" >&2; exit 1
fi
if STATE_OUT="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" 2>&1)"; then
  echo "FAIL: state file ${STATE_KEY} still exists after destroy" >&2; exit 1
fi
grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${STATE_OUT}" \
  || { echo "FAIL: state probe undetermined: ${STATE_OUT}" >&2; exit 1; }
echo "    store and state removed"

echo "[verify] PASS — KeyValueStore ImportSource removal planned as a replacement and refused (#8047)"
