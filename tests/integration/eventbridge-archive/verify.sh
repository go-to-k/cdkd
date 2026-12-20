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
#      SDK update succeeds, both values stay live and the archive was not recreated.
#   4. Recreate the empty test archive on Cloud Control. Check rollback,
#      one remaining setting and the refusal when none remain.
#   4b. go-to-k/cdkd#8667: a second bus (CcBus) is moved onto Cloud Control
#      while nothing holds it, then given an archive, which keeps a rule
#      EventBridge manages on it.
#   4c. go-to-k/cdkd#8687: rename the bus. Both named archives read its ARN
#      in their create-only SourceArn, so `cdkd diff` warns and `cdkd deploy`
#      refuses at its plan, before the bus or anything else is replaced.
#   5. Destroy + assert archives + bus are gone and the cdkd state is removed.
#      CcBus's Cloud Control delete must wait out its archive's managed
#      rule, which AWS removes after the archive (#6479 on the SDK route);
#      before #8667 its handler failed on the first refusal.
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
unset CDKD_ARCHIVE_CC CDKD_CC_BUS_8667 CDKD_ARCHIVE_BUS_8687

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
  aws events delete-archive --archive-name cdkd-integ-archive-cc-bus --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-event-bus --name cdkd-integ-archive-cc-bus --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-event-bus --name cdkd-integ-archive-bus-renamed --region "${REGION}" >/dev/null 2>&1 || true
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
  echo "FAIL: SDK lost Description: '${REMOVAL_DESC_P1}' -> '${REMOVAL_DESC_P3}'" >&2
  exit 1
fi
if [ "${REMOVAL_PATTERN_P3}" != "${REMOVAL_PATTERN_P1}" ]; then
  echo "FAIL: SDK lost EventPattern: '${REMOVAL_PATTERN_P1}' -> '${REMOVAL_PATTERN_P3}'" >&2
  exit 1
fi
if [ "${REMOVAL_CREATED_P1}" != "${REMOVAL_CREATED_P3}" ]; then
  echo "FAIL: removal archive was RECREATED (CreationTime ${REMOVAL_CREATED_P1} -> ${REMOVAL_CREATED_P3})" >&2
  exit 1
fi
echo "    removal-only update succeeded; Description + EventPattern still live"

echo "==> Phase 4: Cloud Control archive rollback and last-setting refusal"
export CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true
archive_state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
    jq -ec '.resources.RemovalArchive'
}
archive_deploy() {
  local phase="$1"
  shift
  CDKD_ARCHIVE_CC="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
archive_state | jq -e '.provisionedBy == "sdk"' >/dev/null
archive_deploy empty --recreate-via-cc-api RemovalArchive --force-stateful-recreation
archive_state | jq -e '.provisionedBy == "cc-api" and (.properties | has("Description") | not)' >/dev/null
if OUT=$(archive_deploy fail --pin-cc-api RemovalArchive --no-rollback 2>&1); then
  echo "FAIL: invalid queue was accepted" >&2; exit 1
fi
grep -q 'Bad' <<<"${OUT}" || { echo "${OUT}"; exit 1; }
archive_state | jq -e '.properties.Description == "cc retained"' >/dev/null
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
archive_state | jq -e '.properties.Description == "cc retained"' >/dev/null ||
  { echo "FAIL: rollback lost the retained description" >&2; exit 1; }
archive_deploy both --pin-cc-api RemovalArchive
archive_deploy one --pin-cc-api RemovalArchive
BEFORE=$(archive_state)
jq -e '.provisionedBy == "cc-api" and (.properties | has("EventPattern") | not)' <<<"${BEFORE}" >/dev/null
aws events describe-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}" |
  jq -e '.Description == "cc retained" and (.EventPattern | fromjson | .source == ["integ.removal"])' >/dev/null
for phase in empty null; do
  if OUT=$(archive_deploy "${phase}" --pin-cc-api RemovalArchive 2>&1); then
    echo "FAIL: Cloud Control removed the last archive setting (${phase})" >&2; exit 1
  fi
  grep -q 'Description is removed from the template' <<<"${OUT}" || { echo "${OUT}"; exit 1; }
done
[ "$(archive_state)" = "${BEFORE}" ] || { echo "FAIL: refusal changed the archive record"; exit 1; }

echo "==> Phase 4b: a second bus onto Cloud Control, then given an archive (#8667)"
# The fixture's own bus cannot be re-created: its archives hold it, and a
# named bus is deleted first (AWS refuses while their managed rules remain).
CC_BUS_NAME="cdkd-integ-archive-cc-bus"
CDKD_CC_BUS_8667=bus archive_deploy one --pin-cc-api RemovalArchive
CDKD_CC_BUS_8667=bus archive_deploy one --pin-cc-api RemovalArchive --recreate-via-cc-api CcBus --force-stateful-recreation
CDKD_CC_BUS_8667=archive archive_deploy one --pin-cc-api RemovalArchive --pin-cc-api CcBus
CC_BUS_BY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -r '.resources.CcBus.provisionedBy // "sdk"')
[ "${CC_BUS_BY}" = "cc-api" ] || { echo "FAIL: premise: CcBus is provisioned by '${CC_BUS_BY}', not Cloud Control (the #8667 route)" >&2; exit 1; }
MANAGED=$(aws events list-rules --event-bus-name "${CC_BUS_NAME}" --region "${REGION}" --query 'length(Rules[?ManagedBy])' --output text)
[ "${MANAGED}" -ge 1 ] || { echo "FAIL: premise: no rule EventBridge manages on ${CC_BUS_NAME} (read '${MANAGED}')" >&2; exit 1; }
echo "    CcBus recorded cc-api, ${MANAGED} managed rule(s) on it"
export CDKD_CC_BUS_8667=archive

echo "==> Phase 4c: rename the bus both named archives read (#8687)"
REFUSAL='(AWS::Events::Archive) requires replacement (immutable property changed: SourceArn)'
STATE_BEFORE_4C=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -S '.resources')
DIFF_OUT=$(CDKD_ARCHIVE_BUS_8687=renamed CDKD_ARCHIVE_CC=one node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || true
if ! grep -qF 'cdkd deploy refuses this stateful replacement at its plan' <<<"${DIFF_OUT}" ||
  ! grep -qF "${REFUSAL}" <<<"${DIFF_OUT}"; then
  echo "${DIFF_OUT}"
  echo "FAIL: cdkd diff did not warn that the deploy refuses the archives' replacement (#8687)" >&2
  exit 1
fi
if DEPLOY_OUT=$(CDKD_ARCHIVE_BUS_8687=renamed archive_deploy one --pin-cc-api RemovalArchive --pin-cc-api CcBus 2>&1); then
  echo "${DEPLOY_OUT}"
  echo "FAIL: the bus rename deployed although named archives read its ARN (#8687)" >&2
  exit 1
fi
grep -qF "${REFUSAL}" <<<"${DEPLOY_OUT}" || { echo "${DEPLOY_OUT}"; echo "FAIL: deploy failed without the plan's stateful refusal (#8687)" >&2; exit 1; }
# The progress line colors its parts: strip ANSI before matching.
if sed $'s/\x1b\\[[0-9;]*m//g' <<<"${DEPLOY_OUT}" | grep -qF '(AWS::Events::EventBus) replaced'; then
  echo "${DEPLOY_OUT}"
  echo "FAIL: the bus was replaced before the refusal; the plan must refuse first (#8687)" >&2
  exit 1
fi
STATE_AFTER_4C=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -S '.resources')
[ "${STATE_AFTER_4C}" = "${STATE_BEFORE_4C}" ] || { echo "FAIL: the refused deploy changed the state's resources (#8687)" >&2; exit 1; }
assert_gone "renamed bus was created by a refused deploy (#8687)" aws events describe-event-bus --name cdkd-integ-archive-bus-renamed --region "${REGION}"
echo "    diff warned, deploy refused at its plan, nothing replaced"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "archive ${ARCHIVE_NAME} still exists after destroy" aws events describe-archive --archive-name "${ARCHIVE_NAME}" --region "${REGION}"
assert_gone "archive ${REMOVAL_ARCHIVE_NAME} still exists after destroy" aws events describe-archive --archive-name "${REMOVAL_ARCHIVE_NAME}" --region "${REGION}"
assert_gone "event bus ${BUS_NAME} still exists after destroy" aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"
assert_gone "event bus cdkd-integ-archive-cc-bus still exists after destroy (#8667)" aws events describe-event-bus --name cdkd-integ-archive-cc-bus --region "${REGION}"
echo "    archive + bus deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — EventBridge Archive deploy/update/rollback/destroy, all 5 phases passed (#8667: Cloud Control bus waited out its managed rules; #8687: bus rename refused at the plan)"
