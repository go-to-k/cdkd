#!/usr/bin/env bash

set -euo pipefail

# gone_probe FAILs on errors other than not-found; the `aws` guard stops "command not found"
# passing as gone.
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

STACK="CdkdDynamodbSseExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TABLE_NAME="cdkd-dynamodb-sse-table"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws dynamodb delete-table --table-name "${TABLE_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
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

echo "==> Phase 1: deploy table with AWS_MANAGED encryption"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

SSE_STATUS="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table.SSEDescription.Status' --output text)"
SSE_TYPE="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table.SSEDescription.SSEType' --output text)"
if [ "${SSE_STATUS}" != "ENABLED" ]; then
  echo "FAIL: expected SSEDescription.Status=ENABLED, got '${SSE_STATUS}' (the SSEEnabled->Enabled mapping was dropped -> table got AWS-owned encryption)" >&2
  exit 1
fi
if [ "${SSE_TYPE}" != "KMS" ]; then
  echo "FAIL: expected SSEDescription.SSEType=KMS, got '${SSE_TYPE}'" >&2
  exit 1
fi
echo "    SSE ENABLED with SSEType=KMS (AWS-managed encryption reached AWS)"

echo "==> Phase 1b: SSESpecification names a KMSMasterKeyId without SSEType"
SYNTH_DIR="$(mktemp -d)"
CDKD_TEST_UPDATE=untyped-key CDK_OUTDIR="${SYNTH_DIR}" node bin/app.ts >/dev/null
SYNTH_SSE="$(find "${SYNTH_DIR}" -name '*.template.json' -print0 | xargs -0 jq -cS '[.Resources[] | select(.Type == "AWS::DynamoDB::Table") | .Properties.SSESpecification][0]')"
rm -rf "${SYNTH_DIR}"
if [ "${SYNTH_SSE}" != '{"KMSMasterKeyId":"alias/aws/dynamodb","SSEEnabled":true}' ]; then
  echo "FAIL: #7753 — the untyped-key mode did not synth an untyped key (got ${SYNTH_SSE})" >&2
  exit 1
fi
UNTYPED_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=untyped-key node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${UNTYPED_LOG}" 2>&1
UNTYPED_RC=$?
set -e
if [ "${UNTYPED_RC}" -eq 0 ] \
  || ! grep -q "names a new KMSMasterKeyId without SSEType" "${UNTYPED_LOG}" \
  || ! grep -q "Nothing was applied to the table" "${UNTYPED_LOG}"; then
  tail -30 "${UNTYPED_LOG}" | sed 's/^/  /'
  rm -f "${UNTYPED_LOG}"
  echo "FAIL: #7753 — the untyped key change was not refused on the template path (rc=${UNTYPED_RC})" >&2
  exit 1
fi
rm -f "${UNTYPED_LOG}"
echo "    untyped KMSMasterKeyId refused before any call"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# One describe, no retry: the table must already be gone when destroy returns.
assert_gone "table ${TABLE_NAME} still exists (e.g. DELETING) straight after destroy returned" \
  aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}"
echo "    table gone straight after destroy"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — DynamoDB AWS_MANAGED encryption (SSEEnabled->Enabled mapping) reaches AWS as SSEType=KMS, destroy clean"
