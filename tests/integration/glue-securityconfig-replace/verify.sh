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

STACK="CdkdGlueSecurityConfigReplaceExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SEC_CONFIG="cdkd-replace-test-secconfig"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws glue delete-security-configuration --name "${SEC_CONFIG}" --region "${REGION}" >/dev/null 2>&1 || true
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

sec_config_mode() {
  aws glue get-security-configuration --name "${SEC_CONFIG}" --region "${REGION}" \
    --query 'SecurityConfiguration.EncryptionConfiguration.S3Encryption[0].S3EncryptionMode' \
    --output text
}

echo "==> Phase 1: deploy SecurityConfiguration (S3EncryptionMode=SSE-S3)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

MODE_P1="$(sec_config_mode)"
if [ "${MODE_P1}" != "SSE-S3" ]; then
  echo "FAIL: expected S3EncryptionMode=SSE-S3 after Phase 1, got '${MODE_P1}'" >&2
  exit 1
fi
echo "    live config S3EncryptionMode=SSE-S3"

echo "==> Phase 2: re-deploy (mode=DISABLED) WITHOUT --replace (must fail)"
if CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes; then
  echo "FAIL: deploy WITHOUT --replace unexpectedly SUCCEEDED on an immutable change" >&2
  exit 1
fi
echo "    deploy without --replace failed as expected"

MODE_AFTER_FAIL="$(sec_config_mode)"
if [ "${MODE_AFTER_FAIL}" != "SSE-S3" ]; then
  echo "FAIL: live config changed after a FAILED no-replace deploy (got '${MODE_AFTER_FAIL}')" >&2
  exit 1
fi
echo "    live config unchanged after the failed deploy (still SSE-S3)"

echo "==> Phase 2b: --replace under --require-approval destructive, with nobody to answer (must fail)"
APPROVAL_RC=0
APPROVAL_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --replace \
  --require-approval destructive </dev/null 2>&1)" || APPROVAL_RC=$?
if [ "${APPROVAL_RC}" -eq 0 ]; then
  echo "FAIL: the replacement ran without the approval --require-approval=destructive asks for" >&2
  printf '%s\n' "${APPROVAL_OUT}" >&2; exit 1
fi
if ! grep -F 'was not replaced. Deploy again and approve the replacement' <<<"${APPROVAL_OUT}" >/dev/null; then
  echo "FAIL: Phase 2b failed, but not because the replacement was not approved" >&2
  printf '%s\n' "${APPROVAL_OUT}" >&2; exit 1
fi
MODE_P2B="$(sec_config_mode)"
if [ "${MODE_P2B}" != "SSE-S3" ]; then
  echo "FAIL: S3EncryptionMode is '${MODE_P2B}' after the refused deploy, expected SSE-S3" >&2; exit 1
fi
echo "    refused without an answer; the configuration is unchanged"

echo "==> Phase 3: re-deploy (mode=DISABLED) WITH --replace, approved by an --allow-change rule"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --replace \
  --require-approval destructive --allow-change 'destructive=AWS::Glue::SecurityConfiguration' </dev/null

MODE_P3="$(sec_config_mode)"
if [ "${MODE_P3}" != "DISABLED" ]; then
  echo "FAIL: expected S3EncryptionMode=DISABLED after --replace, got '${MODE_P3}'" >&2
  exit 1
fi
echo "    live config S3EncryptionMode=DISABLED — replacement (DELETE + CREATE) applied"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "SecurityConfiguration ${SEC_CONFIG} still exists after destroy" aws glue get-security-configuration --name "${SEC_CONFIG}" --region "${REGION}"
echo "    SecurityConfiguration deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — --replace turns an immutable Glue SecurityConfiguration change into a clean DELETE + CREATE (and is required: the no-flag deploy fails), all 4 phases passed"
