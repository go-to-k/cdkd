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

STACK="CdkdLoggroupKmsAssociateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Remove the state file only after a successful destroy; otherwise live resources are stranded
  # with no state to destroy them.
  local destroy_rc=1
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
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

state_output() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c "import json,sys; s=json.load(sys.stdin); print(s['outputs']['$1'])"
}

lg_kms() {
  # kmsKeyId is omitted when no key is associated. `|| return 1`: errexit is off inside $( ), so a
  # probe error would read as an empty id.
  local kid
  kid="$(aws logs describe-log-groups --log-group-name-prefix "$1" --region "${REGION}" \
    --query "logGroups[?logGroupName=='$1'] | [0].kmsKeyId" --output text)" || return 1
  if [ "${kid}" = "None" ]; then
    echo "NONE"
  else
    echo "${kid}"
  fi
}

echo "==> Phase 1: deploy log group WITHOUT a KMS key"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

LG="$(state_output LgName)"
KEY_ARN="$(state_output KeyArn)"
echo "    log group: ${LG}"
echo "    key: ${KEY_ARN}"

KMS_P1="$(lg_kms "${LG}")"
echo "    AWS kmsKeyId (Phase 1): ${KMS_P1}"
if [ "${KMS_P1}" != "NONE" ]; then
  echo "FAIL: expected no kmsKeyId after Phase 1, got '${KMS_P1}'" >&2
  exit 1
fi

echo "==> Phase 2: re-deploy associating the key (AssociateKmsKey)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

KMS_P2="$(lg_kms "${LG}")"
echo "    AWS kmsKeyId (Phase 2): ${KMS_P2}"
if [ "${KMS_P2}" != "${KEY_ARN}" ]; then
  echo "FAIL: expected kmsKeyId '${KEY_ARN}' after Phase 2 (association silently dropped?), got '${KMS_P2}'" >&2
  exit 1
fi
echo "    key associated (reached AWS, not just cdkd state)"

echo "==> Phase 3: re-deploy removing the key reference (DisassociateKmsKey)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

KMS_P3="$(lg_kms "${LG}")"
echo "    AWS kmsKeyId (Phase 3): ${KMS_P3}"
if [ "${KMS_P3}" != "NONE" ]; then
  echo "FAIL: expected no kmsKeyId after Phase 3 (disassociation silently dropped?), got '${KMS_P3}'" >&2
  exit 1
fi
echo "    key disassociated (reached AWS)"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

FOUND="$(aws logs describe-log-groups --log-group-name-prefix "${LG}" --region "${REGION}" \
  --query 'length(logGroups)' --output text)"
if [ "${FOUND}" != "0" ]; then
  echo "FAIL: log group ${LG} still exists after destroy" >&2
  exit 1
fi
echo "    log group deleted"

KEY_STATE="$(aws kms describe-key --key-id "${KEY_ARN}" --region "${REGION}" \
  --query 'KeyMetadata.KeyState' --output text 2>&1)" || {
  if grep -q "NotFoundException" <<<"${KEY_STATE}"; then
    KEY_STATE="GONE"
  else
    echo "FAIL: describe-key failed unexpectedly: ${KEY_STATE}" >&2
    exit 1
  fi
}
if [ "${KEY_STATE}" != "PendingDeletion" ] && [ "${KEY_STATE}" != "GONE" ]; then
  echo "FAIL: expected the KMS key to be PendingDeletion after destroy, got '${KEY_STATE}'" >&2
  exit 1
fi
echo "    KMS key state: ${KEY_STATE} (7-day pending window is AWS-mandated, not an orphan)"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — LogGroup KmsKeyId associate + disassociate both reach AWS, all 4 phases passed"
