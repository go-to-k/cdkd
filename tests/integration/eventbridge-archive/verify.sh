#!/usr/bin/env bash
# verify.sh — cdkd EventBridge custom bus + Archive integ.
#
# First AWS::Events::Archive coverage in the integ suite. Asserts the archive
# config reaches AWS, the retention/pattern UPDATE is applied in place
# (CreationTime unchanged), and destroy removes archive-then-bus cleanly.
# Confirmed-clean /hunt-bugs pattern; regression guard.
#
# Phases:
#   1. Deploy; assert retention=3 and single-source pattern; capture
#      CreationTime.
#   2. Re-deploy with CDKD_TEST_UPDATE=true; assert retention=7, two-source
#      pattern, and CreationTime unchanged (in-place update).
#   3. Re-deploy with CDKD_TEST_REMOVAL=true too: the L1 removal archive
#      drops Description + EventPattern, leaving none of EventPattern /
#      RetentionDays / Description declared (go-to-k/cdkd#7538). Assert the
#      deploy succeeds, both values are still live (CloudFormation keeps a
#      removed archive property), and the archive was not recreated.
#   4. Destroy + assert archives + bus are gone and the cdkd state is removed.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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
cd "$(dirname "$0")"

STACK="CdkdEventbridgeArchiveExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
BUS_NAME="cdkd-integ-archive-bus"
ARCHIVE_NAME="cdkd-integ-archive"
REMOVAL_ARCHIVE_NAME="cdkd-integ-archive-removal"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws events delete-archive --archive-name "${ARCHIVE_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-event-bus --name "${BUS_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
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

# --- Phase 1: deploy baseline (retention 3, single source) ---------------
echo "==> Phase 1: deploy custom bus + archive"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RETENTION_P1="$(aws events describe-archive --archive-name "${ARCHIVE_NAME}" --region "${REGION}" \
  --query 'RetentionDays' --output text)"
if [ "${RETENTION_P1}" != "3" ]; then
  echo "FAIL: expected RetentionDays=3 after Phase 1, got '${RETENTION_P1}'" >&2
  exit 1
fi
PATTERN_P1="$(aws events describe-archive --archive-name "${ARCHIVE_NAME}" --region "${REGION}" \
  --query 'EventPattern' --output text)"
if ! grep -q 'integ.app' <<<"${PATTERN_P1}"; then
  echo "FAIL: archive event pattern missing integ.app: ${PATTERN_P1}" >&2
  exit 1
fi
CREATED_P1="$(aws events describe-archive --archive-name "${ARCHIVE_NAME}" --region "${REGION}" \
  --query 'CreationTime' --output text)"
echo "    archive created (retention=3, CreationTime=${CREATED_P1})"

REMOVAL_DESC_P1="$(aws events describe-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}" \
  --query 'Description' --output text)"
REMOVAL_PATTERN_P1="$(aws events describe-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}" \
  --query 'EventPattern' --output text)"
REMOVAL_CREATED_P1="$(aws events describe-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}" \
  --query 'CreationTime' --output text)"
if [ "${REMOVAL_DESC_P1}" != "cdkd integ removal arm" ]; then
  echo "FAIL: removal archive Description not set after Phase 1, got '${REMOVAL_DESC_P1}'" >&2
  exit 1
fi
if ! grep -q 'integ.removal' <<<"${REMOVAL_PATTERN_P1}"; then
  echo "FAIL: removal archive event pattern missing integ.removal: ${REMOVAL_PATTERN_P1}" >&2
  exit 1
fi
echo "    removal archive created (Description + EventPattern set)"

# --- Phase 2: grow retention + pattern (in-place UPDATE) ------------------
echo "==> Phase 2: re-deploy with retention 7 + second source"
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RETENTION_P2="$(aws events describe-archive --archive-name "${ARCHIVE_NAME}" --region "${REGION}" \
  --query 'RetentionDays' --output text)"
if [ "${RETENTION_P2}" != "7" ]; then
  echo "FAIL: expected RetentionDays=7 after update, got '${RETENTION_P2}'" >&2
  exit 1
fi
PATTERN_P2="$(aws events describe-archive --archive-name "${ARCHIVE_NAME}" --region "${REGION}" \
  --query 'EventPattern' --output text)"
if ! grep -q 'integ.worker' <<<"${PATTERN_P2}"; then
  echo "FAIL: archive event pattern missing added integ.worker: ${PATTERN_P2}" >&2
  exit 1
fi
CREATED_P2="$(aws events describe-archive --archive-name "${ARCHIVE_NAME}" --region "${REGION}" \
  --query 'CreationTime' --output text)"
if [ "${CREATED_P1}" != "${CREATED_P2}" ]; then
  echo "FAIL: archive was RECREATED (CreationTime ${CREATED_P1} -> ${CREATED_P2})" >&2
  exit 1
fi
echo "    retention + pattern updated in place (CreationTime unchanged)"

# --- Phase 3: removal leaving none of the three declared (#7538) ----------
echo "==> Phase 3: re-deploy with the removal archive's Description + EventPattern removed"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

REMOVAL_DESC_P3="$(aws events describe-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}" \
  --query 'Description' --output text)"
REMOVAL_PATTERN_P3="$(aws events describe-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}" \
  --query 'EventPattern' --output text)"
REMOVAL_CREATED_P3="$(aws events describe-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}" \
  --query 'CreationTime' --output text)"
if [ "${REMOVAL_DESC_P3}" != "${REMOVAL_DESC_P1}" ]; then
  echo "FAIL: removed Description not kept live (CloudFormation keeps it): '${REMOVAL_DESC_P1}' -> '${REMOVAL_DESC_P3}'" >&2
  exit 1
fi
if [ "${REMOVAL_PATTERN_P3}" != "${REMOVAL_PATTERN_P1}" ]; then
  echo "FAIL: removed EventPattern not kept live (CloudFormation keeps it): '${REMOVAL_PATTERN_P1}' -> '${REMOVAL_PATTERN_P3}'" >&2
  exit 1
fi
if [ "${REMOVAL_CREATED_P1}" != "${REMOVAL_CREATED_P3}" ]; then
  echo "FAIL: removal archive was RECREATED (CreationTime ${REMOVAL_CREATED_P1} -> ${REMOVAL_CREATED_P3})" >&2
  exit 1
fi
echo "    removal-only update succeeded; Description + EventPattern still live"

# --- Phase 4: destroy -----------------------------------------------------
echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "archive ${ARCHIVE_NAME} still exists after destroy" aws events describe-archive --archive-name "${ARCHIVE_NAME}" --region "${REGION}"
assert_gone "archive ${REMOVAL_ARCHIVE_NAME} still exists after destroy" aws events describe-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}"
assert_gone "event bus ${BUS_NAME} still exists after destroy" aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"
echo "    archive + bus deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — EventBridge Archive deploy/update/destroy, all 4 phases passed"
