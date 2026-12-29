#!/usr/bin/env bash
# Two constructs of one stack naming one Route 53 record (#9723).

set -euo pipefail

export AWS_PAGER=""
cd "$(dirname "$0")"

STACK="CdkdRoute53RecordTakeoverExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >/dev/null 2>&1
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

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
ZONE_NAME="cdkd-integ-takeover-${ACCOUNT_ID}.com."

zone_id() {
  aws route53 list-hosted-zones-by-name --dns-name "${ZONE_NAME}" --max-items 1 \
    --query "HostedZones[?Name=='${ZONE_NAME}'].Id" --output text
}
# usage: assert_records <label> <name=value>... -- the zone's TXT records are exactly these
assert_records() {
  local label="$1" want got
  shift
  want="$(printf '%s\n' "$@" | sort)"
  got="$(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" --output json \
    | jq -r '.ResourceRecordSets[] | select(.Type == "TXT")
        | "\(.Name | split(".")[0])=\(.ResourceRecords[0].Value | fromjson)"' | sort)"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: TXT records after ${label} (#9723)" >&2
    printf 'want:\n%s\ngot:\n%s\n' "${want}" "${got}" >&2
    exit 1
  fi
  echo "    OK: the zone holds the declared TXT records after ${label}"
}
assert_drift_clean() { # usage: assert_drift_clean <label>
  local rc=0 out
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    printf '%s\n' "${out}" >&2
    echo "FAIL: cdkd drift exited ${rc} after $1, want 0 (#9723)" >&2
    exit 1
  fi
  echo "    OK: cdkd drift is clean after $1"
}

BEFORE=(same=one changed=one kept=one handed=one whole=one)
AFTER=(same=one changed=two kept=one handed=two whole=two)

echo "==> Phase 1: deploy"
env -u CDKD_TEST_TAKEN -u CDKD_TEST_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
ZONE_ID="$(zone_id)"
[ -n "${ZONE_ID}" ] || { echo "FAIL: hosted zone ${ZONE_NAME} not found after the deploy" >&2; exit 1; }
assert_records "the first deploy" "${BEFORE[@]}"

echo "==> Phase 2: hand the records over in a deploy that fails, and roll back"
RC=0
CDKD_TEST_TAKEN=true CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes || RC=$?
[ "${RC}" -ne 0 ] || { echo "FAIL: the deploy with the failing queue succeeded" >&2; exit 1; }
assert_records "the rollback" "${BEFORE[@]}"
assert_drift_clean "the rollback"

echo "==> Phase 3: hand the records over"
CDKD_TEST_TAKEN=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_records "the takeover" "${AFTER[@]}"
assert_drift_clean "the takeover"

echo "==> Phase 4: destroy"
CDKD_TEST_TAKEN=true node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
LEFT="$(zone_id)"
[ -z "${LEFT}" ] || { echo "FAIL: hosted zone ${LEFT} still exists after destroy" >&2; exit 1; }
STATE_LEFT="$(aws s3 ls "s3://${STATE_BUCKET}/${STATE_KEY}" || true)"
[ -z "${STATE_LEFT}" ] || { echo "FAIL: state file ${STATE_KEY} still exists after destroy" >&2; exit 1; }

echo "[verify] PASS — records handed to another construct survive deploy, rollback and destroy"
