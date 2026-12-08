#!/bin/bash
# cdkd integration test: AWS::CloudTrail::Trail removal semantics (issue #1160
# cloudtrail batch).
#
# Deploys a trail with every optional UpdateTrail field set, then re-deploys
# with CDKD_TEST_REMOVAL=true (every one of them dropped from the template) and
# asserts the split the live CFn A/Bs measured:
#
#   RESET by CloudFormation -> cdkd must send the clear sentinel:
#     S3KeyPrefix -> '', SnsTopicName -> '', KMSKeyId -> '',
#     IsMultiRegionTrail -> false, EnableLogFileValidation -> false,
#     IncludeGlobalServiceEvents -> false
#   RETAINED by CloudFormation -> cdkd must pass through (parity):
#     CloudWatchLogsLogGroupArn / CloudWatchLogsRoleArn
#
# KMSKeyId joined the RESET set in issue #1533 (live CFn A/B 2026-08-11). Its
# customer-managed key lands in PendingDeletion after the destroy, which is the
# AWS-mandated terminal state of a deleted key rather than an orphan -- the same
# outcome loggroup-kms-associate / propagation-races-2 / s3-vectors assert.
#
# Asserting the retentions is deliberate: a fixture that only checked the
# resets would pass just as happily against an over-eager provider that
# cleared the CloudWatch Logs pair too, which would be a NEW divergence from
# CloudFormation rather than a fix.
#
# RecursiveLogging (issue #6166) is deployed as its non-default `false` and
# asserted on the SDK route (pre-fix it was SDK-unwired, which routed the trail
# through Cloud Control). Its phase-2 removal is KEPT -- CloudFormation's
# behaviour is unmeasured -- and named in update()'s kept-removal warning.
#
# Phase 1b (issue #7867, CDKD_TEST_DROP_VALUES=true) removes only the basic
# selector's DataResources[0].Values and asserts it reads back as [].
#
# Phases 2c-2e (issue #2762) deploy AdvancedEventSelectors + AggregationConfigurations
# (CDKD_TEST_ADVANCED=true), assert they landed on the SDK route and read back
# drift-clean, revert an out-of-band switch to basic selectors with
# `drift --revert`, then remove them and assert the reset / clear.
#
# Then destroys and confirms a clean teardown.
#
# Required env vars:
#   STATE_BUCKET - cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   - defaults to us-east-1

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
. ../revert-identity.sh

STACK="CdkdCloudTrailTrailExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
P2_LOG=""
REVERT_WORK=""

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
TRAIL_NAME="cdkd-integ-ct-${ACCOUNT_ID}"
BUCKET_NAME="cdkd-integ-ct-${ACCOUNT_ID}"
TOPIC_NAME="cdkd-integ-ct-${ACCOUNT_ID}"
LOG_GROUP="/aws/cloudtrail/cdkd-integ-${ACCOUNT_ID}"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Lambda creates `/aws/lambda/<stack>-CustomS3AutoDeleteObjects...` when the S3
# auto-delete custom resource runs, and nothing in the stack owns it, so destroy
# leaves it behind (#3885).
. ../cr-log-groups.sh

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  # `set +eu` so an early-exit (e.g. STATE_BUCKET unset) does not abort
  # cleanup on the first `"${STATE_BUCKET}"` expansion -- best-effort cleanup
  # should run as much as it can with the env it has.
  set +eu
  if [ -n "${REVERT_WORK:-}" ]; then
    rm -f "${REVERT_WORK}/revert-ids-2b-before" "${REVERT_WORK}/revert-ids-2b-after" "${REVERT_WORK}/revert-2b.log" \
      "${REVERT_WORK}/revert-ids-2d-before" "${REVERT_WORK}/revert-ids-2d-after" "${REVERT_WORK}/revert-2d.log"
    rmdir "${REVERT_WORK}" 2>/dev/null
  fi
  state_destroy_rc=1
  if [ -x "${LOCAL_DIST}" ]; then
    # `--state-bucket` is REQUIRED here: without it the command resolves
    # cdk.json's placeholder `cdkd-state-test` (the harness exports
    # STATE_BUCKET, not CDKD_STATE_BUCKET), silently targets a nonexistent
    # bucket, and a torn run leaks every resource the raw sweep below does
    # not name.
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" \
      --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    state_destroy_rc=$?
  fi
  # Belt-and-braces for a torn run: each of these is a billing / name-collision
  # hazard the next run would trip over.
  aws cloudtrail delete-trail --name "${TRAIL_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws s3 rm "s3://${BUCKET_NAME}" --recursive >/dev/null 2>&1
  aws s3api delete-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws sns delete-topic --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${TOPIC_NAME}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    # state.json is gated on the destroy SUCCEEDING: it is the only pointer to
    # resources a failed destroy left behind, so removing it on failure turns a
    # recoverable partial teardown into untracked orphans.
    if [ "${state_destroy_rc:-1}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    # lock.json is swept UNCONDITIONALLY. It points at nothing, and a lock
    # stranded by a force-quit makes `state destroy` itself exit non-zero --
    # so gating the lock sweep on that rc would suppress the very cleanup that
    # unsticks the fixture, wedging the next run's deploy until the lock TTL
    # expires.
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  [ -n "${P2_LOG}" ] && rm -f "${P2_LOG}"
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} -- run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

# `get-trail` ERRORS (TrailNotFoundException) on a missing trail, so an
# unsilenced call outside condition position aborts under `set -e` rather than
# reading as a field value -- the read cannot silently report "absent" for a
# trail that is simply unreachable.
trail_field() { # usage: trail_field <jq-path>
  aws cloudtrail get-trail --name "${TRAIL_NAME}" --region "${REGION}" --output json \
    | jq -r "(.Trail | $1) | tostring"
}

assert_field() { # usage: assert_field <description> <jq-path> <expected>
  local desc="$1" path="$2" want="$3" got
  got="$(trail_field "${path}")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${desc}: expected '${want}', got '${got}'" >&2
    exit 1
  fi
  echo "    ok: ${desc} = ${got}"
}

# --- Phase 1: deploy --------------------------------------------------
echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

echo "==> Phase 1: assert every optional field landed"
assert_field "S3KeyPrefix"                '.S3KeyPrefix'                'integprefix'
assert_field "SnsTopicName"               '.SnsTopicName'               "${TOPIC_NAME}"
assert_field "IsMultiRegionTrail"         '.IsMultiRegionTrail'         'true'
assert_field "LogFileValidationEnabled"   '.LogFileValidationEnabled'   'true'
assert_field "IncludeGlobalServiceEvents" '.IncludeGlobalServiceEvents' 'true'

# EventSelectors lives behind its own API (issue #1549), so it needs its own
# reader. The baseline assertion is what stops the phase-2 reset check from
# passing vacuously: without it, "the selector is `All` afterwards" is also
# true of a trail that never received the custom `WriteOnly` selector at all.
event_selector_field() { # usage: event_selector_field <jq-path>
  aws cloudtrail get-event-selectors --trail-name "${TRAIL_NAME}" --region "${REGION}" \
    --output json | jq -r "$1 | tostring"
}
assert_event_selector() { # usage: assert_event_selector <description> <jq-path> <expected>
  local desc="$1" path="$2" want="$3" got
  got="$(event_selector_field "${path}")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${desc}: expected '${want}', got '${got}'" >&2
    exit 1
  fi
  echo "    ok: ${desc} = ${got}"
}
assert_event_selector "EventSelectors count" '(.EventSelectors | length)' '1'
assert_event_selector "EventSelectors ReadWriteType" '.EventSelectors[0].ReadWriteType' 'WriteOnly'
# Issue #7867 baseline: without it, phase 1b's `Values: []` is also true of a
# trail that never received the data resource's Values.
assert_event_selector "DataResources[0] Values" '.EventSelectors[0].DataResources[0].Values' '["arn:aws:lambda"]'

# Issue #6166. The readback alone does not tell the fix from the Cloud Control
# fallback, which applies the same value: the routing assertion does.
assert_field "RecursiveLogging" '.RecursiveLogging' 'false'
STATE_P1="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
TRAIL_PROVISIONED_BY_P1="$(printf '%s' "${STATE_P1}" | jq -r '.resources.Trail.provisionedBy // "<absent>"')"
if [ "${TRAIL_PROVISIONED_BY_P1}" != "sdk" ]; then
  echo "FAIL: AWS::CloudTrail::Trail routing layer is '${TRAIL_PROVISIONED_BY_P1}', expected 'sdk' (RecursiveLogging still routes it to Cloud Control, #6166)" >&2
  exit 1
fi
echo "    ok: trail with RecursiveLogging stayed on the SDK route"

# Issue #1533. Captured rather than asserted against a literal: the key ARN is
# account- and run-specific. The emptiness guard below is what makes the
# phase-2 reset assertion non-vacuous -- "KmsKeyId is null afterwards" is also
# true of a trail that never got a key at all.
KMS_KEY_P1="$(trail_field '.KmsKeyId')"
if [ -z "${KMS_KEY_P1}" ] || [ "${KMS_KEY_P1}" = "null" ]; then
  echo "FAIL: phase 1 did not configure KMSKeyId (got '${KMS_KEY_P1}')" >&2
  exit 1
fi
echo "    ok: KMSKeyId configured = ${KMS_KEY_P1}"

CW_GROUP_P1="$(trail_field '.CloudWatchLogsLogGroupArn')"
CW_ROLE_P1="$(trail_field '.CloudWatchLogsRoleArn')"
# Reject EMPTY as well as "null": an empty capture would sail through the
# guard and then compare "" == "" in phase 2, making the CFn-parity retention
# pin pass vacuously.
if [ -z "${CW_GROUP_P1}" ] || [ -z "${CW_ROLE_P1}" ] ||
   [ "${CW_GROUP_P1}" = "null" ] || [ "${CW_ROLE_P1}" = "null" ]; then
  echo "FAIL: phase 1 did not configure the CloudWatch Logs pair (group=${CW_GROUP_P1} role=${CW_ROLE_P1})" >&2
  exit 1
fi
echo "    ok: CloudWatch Logs pair configured"

# --- Phase 1b: remove only DataResources[0].Values (issue #7867) -------
# PutEventSelectors refuses an omitted Values ("Value null for
# DataResources.Values is invalid"); CloudFormation accepts the edit and the
# live selector ends at `Values: []`. Pre-fix cdkd forwarded the omission, so
# this deploy failed.
echo "==> Phase 1b: redeploy with CDKD_TEST_DROP_VALUES=true (Values removed)"
P1B_LOG="$(mktemp)"
if ! CDKD_TEST_DROP_VALUES=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${P1B_LOG}" 2>&1; then
  cat "${P1B_LOG}"
  rm -f "${P1B_LOG}"
  echo "FAIL [phase 1b]: removing DataResources[0].Values failed the deploy (issue #7867)" >&2
  exit 1
fi
rm -f "${P1B_LOG}"
echo "==> Phase 1b: the data resource must read back Values: []"
# `has` + the exact array, not a --query: an empty list prints nothing there.
assert_event_selector "DataResources[0] has Values" '.EventSelectors[0].DataResources[0] | has("Values")' 'true'
assert_event_selector "DataResources[0] Values emptied" '.EventSelectors[0].DataResources[0].Values' '[]'
assert_event_selector "DataResources[0] Type kept" '.EventSelectors[0].DataResources[0].Type' 'AWS::Lambda::Function'
assert_event_selector "EventSelectors ReadWriteType kept" '.EventSelectors[0].ReadWriteType' 'WriteOnly'
echo "==> Phase 1b: drift must be clean"
CDKD_TEST_DROP_VALUES=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: phase 1b drift is clean"

# --- Phase 2: removal redeploy ---------------------------------------
echo "==> Phase 2: redeploy with CDKD_TEST_REMOVAL=true (drops every optional field)"
P2_LOG="$(mktemp)"
if ! CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${P2_LOG}" 2>&1; then
  cat "${P2_LOG}"
  rm -f "${P2_LOG}"
  echo "FAIL: Phase 2 removal redeploy failed" >&2
  exit 1
fi
P2_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${P2_LOG}")"
rm -f "${P2_LOG}"
printf '%s\n' "${P2_PLAIN}" | sed 's/^/  /'

# Issue #5541: the Trail now declares removalHandledInUpdate. Every removal in
# this phase is either reset or a keep CloudFormation was measured to make,
# except RecursiveLogging (#6166), whose CloudFormation behaviour is unmeasured:
# update()'s kept-removal line must name it, and it alone. Any other name means
# a property fell out of the audit; no line at all means the wording drifted.
# Here-strings, not `printf | grep -q`: under pipefail the early exit of
# `grep -q` can fail the writer with SIGPIPE and hide a hit.
P2_TRAIL_LINES="$(grep -F "(AWS::CloudTrail::Trail)" <<<"${P2_PLAIN}" || true)"
P2_REMOVED_LINES="$(grep -E "(was|were) removed from the template" <<<"${P2_TRAIL_LINES}" || true)"
P2_KEPT_LINE="): property RecursiveLogging was removed from the template"
if [ -z "${P2_REMOVED_LINES}" ] || [ "$(wc -l <<<"${P2_REMOVED_LINES}" | tr -d ' ')" != "1" ] ||
   ! grep -qF "${P2_KEPT_LINE}" <<<"${P2_REMOVED_LINES}"; then
  echo "FAIL [phase 2]: expected exactly one kept-removal warning naming only RecursiveLogging (issues #5541, #6166), got:" >&2
  printf '%s\n' "${P2_TRAIL_LINES:-<no trail lines>}" >&2
  exit 1
fi
echo "    ok: the kept-removal warning names RecursiveLogging alone"

echo "==> Phase 2: the six UpdateTrail fields CFn RESETS must be cleared"
# Pre-fix these were absent -> undefined -> UpdateTrail merge no-op, so the
# live trail silently kept every value while cdkd reported success and the
# next `cdkd diff` said "No changes". Post-fix each carries its measured
# clear sentinel ('' for the two strings, false for the three booleans).
assert_field "S3KeyPrefix reset"                '.S3KeyPrefix'                'null'
assert_field "SnsTopicName reset"               '.SnsTopicName'               'null'
# Issue #1533. Two separate live measurements sit behind this one line: CFn's
# removal UPDATE read back `KmsKeyId: null`, and `UpdateTrail` with the field
# ABSENT left the live key attached -- so the pre-fix pass-through is the
# divergence, and `''` is the payload that clears it.
assert_field "KMSKeyId reset"                   '.KmsKeyId'                   'null'
assert_field "IsMultiRegionTrail reset"         '.IsMultiRegionTrail'         'false'
assert_field "LogFileValidationEnabled reset"   '.LogFileValidationEnabled'   'false'
assert_field "IncludeGlobalServiceEvents reset" '.IncludeGlobalServiceEvents' 'false'
# Issue #6166: UpdateTrail keeps a field it is not sent, and cdkd sends none
# for a removed RecursiveLogging, so the phase-1 `false` survives.
assert_field "RecursiveLogging kept" '.RecursiveLogging' 'false'

# Issue #1533. The KEY itself must still be alive here — only the trail's
# REFERENCE to it was dropped from the template. Without this, a fixture that
# accidentally mode-gated the key resource (rather than just the reference)
# would delete the key at phase 2, and every assertion would still pass: the
# `KmsKeyId reset` check above reads `null` either way, and the phase-3 probe
# accepts `PendingDeletion`. That is the vacuous shape
# `.claude/rules/testing.md` warns about — assert presence at the point the
# resource must still exist, not only after the destroy.
KEY_STATE_P2="$(aws kms describe-key --key-id "${KMS_KEY_P1}" --region "${REGION}" \
  --query 'KeyMetadata.KeyState' --output text)"
if [ "${KEY_STATE_P2}" != "Enabled" ]; then
  echo "FAIL: the trail KMS key must still be Enabled after the removal redeploy (only the trail's reference is dropped), got '${KEY_STATE_P2}'" >&2
  exit 1
fi
echo "    ok: trail KMS key still Enabled — phase 2 removed the reference, not the key"

echo "==> Phase 2: EventSelectors must be RESET to the AWS default"
# Live CFn A/B (2026-08-11, issue #1549): a real CloudFormation removal of
# EventSelectors leaves `ReadWriteType: All` — the default a selector-less
# trail has — NOT the custom `WriteOnly` from phase 1. Pre-fix the provider
# skipped `PutEventSelectors` entirely on removal, so the live trail kept
# `WriteOnly` and this assertion fails against the pre-fix binary.
assert_event_selector "EventSelectors count after removal" '(.EventSelectors | length)' '1'
assert_event_selector "EventSelectors ReadWriteType reset" '.EventSelectors[0].ReadWriteType' 'All'

echo "==> Phase 2: the CloudWatch Logs pair CFn RETAINS must be unchanged"
# The CFn-parity pin. If a future change "fixes" these into resets, this block
# fails and forces a fresh live CFn A/B rather than a guess.
assert_field "CloudWatchLogsLogGroupArn retained" '.CloudWatchLogsLogGroupArn' "${CW_GROUP_P1}"
assert_field "CloudWatchLogsRoleArn retained"     '.CloudWatchLogsRoleArn'     "${CW_ROLE_P1}"

echo "==> Phase 2: the post-removal state must not report DRIFT"
# The phantom-drift guard the #1549 review asked for -- as a DRIFT check, not a
# diff one. `cdkd diff` compares the synth template against
# `state.resources[].properties`, and the deploy wrote that side FROM the same
# template, so no reset payload appears on either side and the assertion could
# not fail (it passed against the pre-fix binary too -- caught by a review of
# this fixture). `cdkd drift` is the check that actually exercises the class:
# it compares the deploy-time snapshot against what AWS reports NOW, which is
# where a reset that cannot converge shows up. Exit 0 = no drift.
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: post-removal drift is clean"

# --- Phase 2b: a console-side CloudWatch Logs ENABLE must be VISIBLE ---
# Issue #1565. `readCurrentState` used to emit the CloudWatchLogs pair only
# when AWS reported BOTH fields, so on a trail with no CW wiring the keys were
# absent from the captured snapshot -- and the drift comparator's top-level
# walk is baseline-keys-only, which made a console-side enable invisible
# FOREVER. The pair is now always-emitted (`''` when unwired), so the enable
# has something to compare against.
#
# The sequence matters: phase 1 configured the pair and phase 2's removal
# RETAINED it (CFn parity), so the live trail still has it. Clear it
# out-of-band first, re-baseline from AWS, then re-enable out-of-band -- that
# is the only shape where the pre-fix binary records a snapshot WITHOUT the
# keys, which is what makes this assertion fail before the fix.
echo "==> Phase 2b: clearing the CloudWatch Logs pair out-of-band"
aws cloudtrail update-trail --name "${TRAIL_NAME}" --region "${REGION}" \
  --cloud-watch-logs-log-group-arn '' --cloud-watch-logs-role-arn '' >/dev/null
assert_field "CloudWatchLogsLogGroupArn cleared" '.CloudWatchLogsLogGroupArn' 'null'

echo "==> Phase 2b: re-baselining state from AWS (drift --accept)"
# --accept exits 0 whether or not it found something to accept, so it cannot
# stand in for the assertion below; it is only how the baseline is captured
# with the pair UNWIRED.
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --accept --yes

echo "==> Phase 2b: re-enabling the pair out-of-band (the console-side enable)"
aws cloudtrail update-trail --name "${TRAIL_NAME}" --region "${REGION}" \
  --cloud-watch-logs-log-group-arn "${CW_GROUP_P1}" \
  --cloud-watch-logs-role-arn "${CW_ROLE_P1}" >/dev/null
assert_field "CloudWatchLogsLogGroupArn re-enabled" '.CloudWatchLogsLogGroupArn' "${CW_GROUP_P1}"

echo "==> Phase 2b: drift MUST report the enable"
# Exit codes: 0 = no drift, 1 = drift detected, 2 = error. Require exactly 1 --
# a 2 would otherwise read as "detected" and pass this assertion on a broken
# command.
set +e
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
DRIFT_RC=$?
set -e
if [ "${DRIFT_RC}" -ne 1 ]; then
  echo "FAIL: a console-side CloudWatch Logs enable was not reported as drift (cdkd drift rc=${DRIFT_RC}, expected 1)" >&2
  exit 1
fi
echo "    ok: console-side CloudWatch Logs enable reported as drift"

echo "==> Phase 2b: drift --revert MUST actually undo the enable"
# Detection alone is half the feature: the update path used to drop the
# baseline's `''` pair as "absent", so --revert issued an UpdateTrail without
# the fields, AWS's merge semantics kept the console wiring, and cdkd still
# printed the resource as reverted -- a silent no-op with a success message.
REVERT_WORK="$(mktemp -d)"
revert_identity_snapshot "${REVERT_WORK}/revert-ids-2b-before" "${STACK}" Trail || exit 1
set +e
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert --yes > "${REVERT_WORK}/revert-2b.log" 2>&1
REVERT_RC=$?
set -e
cat "${REVERT_WORK}/revert-2b.log"
revert_identity_verify "${REVERT_WORK}/revert-ids-2b-before" "${REVERT_WORK}/revert-ids-2b-after" 1 "${REVERT_WORK}/revert-2b.log" || exit 1
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "FAIL: drift --revert exited ${REVERT_RC}, expected 0" >&2
  exit 1
fi
assert_field "CloudWatchLogsLogGroupArn re-cleared by --revert" '.CloudWatchLogsLogGroupArn' 'null'
assert_field "CloudWatchLogsRoleArn re-cleared by --revert" '.CloudWatchLogsRoleArn' 'null'

echo "==> Phase 2b: drift must be clean after the revert"
# The convergence half: a revert that leaves the same difference behind would
# report drift again forever.
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: drift clean after --revert"

# --- Phase 2c: AdvancedEventSelectors + AggregationConfigurations ------
# Issue #2762. Both used to be SDK-unwired on the SDK provider, which routed
# the whole trail through Cloud Control; the routing assertion is what tells
# the fix from that fallback, which configures the same live trail.
echo "==> Phase 2c: redeploy with CDKD_TEST_ADVANCED=true (advanced selectors + aggregation)"
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

event_config_field() { # usage: event_config_field <jq-path>
  aws cloudtrail get-event-configuration --trail-name "${TRAIL_NAME}" --region "${REGION}" \
    --output json | jq -r "$1 | tostring"
}
assert_event_config() { # usage: assert_event_config <description> <jq-path> <expected>
  local desc="$1" path="$2" want="$3" got
  got="$(event_config_field "${path}")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${desc}: expected '${want}', got '${got}'" >&2
    exit 1
  fi
  echo "    ok: ${desc} = ${got}"
}

STATE_P2C="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
TRAIL_PROVISIONED_BY="$(printf '%s' "${STATE_P2C}" | jq -r '.resources.Trail.provisionedBy // "<absent>"')"
if [ "${TRAIL_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: AWS::CloudTrail::Trail routing layer is '${TRAIL_PROVISIONED_BY}', expected 'sdk' (AdvancedEventSelectors / AggregationConfigurations still route it to Cloud Control, #2762)" >&2
  exit 1
fi
echo "    ok: trail stayed on the SDK route"

assert_event_selector "AdvancedEventSelectors count" '(.AdvancedEventSelectors | length)' '1'
assert_event_selector "AdvancedEventSelectors name" '.AdvancedEventSelectors[0].Name' 'cdkd-integ-s3-data'
assert_event_selector "AdvancedEventSelectors field count" '(.AdvancedEventSelectors[0].FieldSelectors | length)' '3'
assert_event_selector "basic EventSelectors replaced" '(.EventSelectors | length)' '0'
assert_event_config "AggregationConfigurations count" '(.AggregationConfigurations | length)' '1'
assert_event_config "AggregationConfigurations category" '.AggregationConfigurations[0].EventCategory' 'Data'
assert_event_config "AggregationConfigurations templates" '(.AggregationConfigurations[0].Templates | sort | join(" "))' 'API_ACTIVITY'

echo "==> Phase 2c: drift against the TEMPLATE baseline must be clean"
# The trail's `observedProperties` is dropped first, so drift compares the
# templated `properties` with the read-back. With it present both sides come
# from the same `readCurrentState` and the check could not fail; this way a
# read-back whose shape differs from what the template declares shows up.
STATE_TMP_IN="${TMPDIR:-/tmp}/cdkd-2762-ct-state-in.$$.json"
STATE_TMP_OUT="${TMPDIR:-/tmp}/cdkd-2762-ct-state-out.$$.json"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_TMP_IN}" --region "${REGION}" >/dev/null
if [ "$(jq -r '.resources.Trail.observedProperties | type' "${STATE_TMP_IN}")" != "object" ]; then
  echo "FAIL: the Trail record has no observedProperties to drop -- the drift assertion would be vacuous" >&2
  rm -f "${STATE_TMP_IN}" "${STATE_TMP_OUT}"
  exit 1
fi
jq 'del(.resources.Trail.observedProperties)' "${STATE_TMP_IN}" > "${STATE_TMP_OUT}"
aws s3 cp "${STATE_TMP_OUT}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
rm -f "${STATE_TMP_IN}" "${STATE_TMP_OUT}"
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: drift clean with advanced selectors + aggregation"

# --- Phase 2d: drift --revert of an out-of-band switch to basic selectors ---
# The revert bag is the live read-back (basic selectors) with the drifted
# AdvancedEventSelectors overlaid, so it carries BOTH lists; AWS refuses a
# PutEventSelectors carrying both, so the provider must send only the one being
# restored. This is the only real-AWS run of that branch.
echo "==> Phase 2d: switching the trail to basic selectors out of band"
aws cloudtrail put-event-selectors --trail-name "${TRAIL_NAME}" --region "${REGION}" \
  --event-selectors '[{"ReadWriteType":"All","IncludeManagementEvents":true}]' >/dev/null
assert_event_selector "AdvancedEventSelectors gone after the out-of-band switch" '(.AdvancedEventSelectors | length)' '0'
assert_event_selector "basic EventSelectors present after the out-of-band switch" '(.EventSelectors | length)' '1'

echo "==> Phase 2d: drift MUST report the switch"
# rc=1 is also what a crashed command exits with, so the report must also
# name the drifted property. `grep -q` on an empty file fails, so empty
# output cannot pass.
DRIFT_OUT="${TMPDIR:-/tmp}/cdkd-2762-ct-drift.$$.txt"
set +e
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" 2>&1 | tee "${DRIFT_OUT}"
DRIFT_RC=${PIPESTATUS[0]}
set -e
if [ "${DRIFT_RC}" -ne 1 ]; then
  echo "FAIL: an out-of-band switch to basic selectors was not reported as drift (cdkd drift rc=${DRIFT_RC}, expected 1)" >&2
  rm -f "${DRIFT_OUT}"
  exit 1
fi
if ! grep -q 'AdvancedEventSelectors' "${DRIFT_OUT}"; then
  echo "FAIL: cdkd drift exited 1 without naming AdvancedEventSelectors -- an error, not the expected drift report" >&2
  rm -f "${DRIFT_OUT}"
  exit 1
fi
rm -f "${DRIFT_OUT}"
echo "    ok: out-of-band selector switch reported as drift on AdvancedEventSelectors"

echo "==> Phase 2d: drift --revert MUST restore the advanced selectors"
revert_identity_snapshot "${REVERT_WORK}/revert-ids-2d-before" "${STACK}" Trail || exit 1
set +e
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert --yes > "${REVERT_WORK}/revert-2d.log" 2>&1
REVERT_RC=$?
set -e
cat "${REVERT_WORK}/revert-2d.log"
revert_identity_verify "${REVERT_WORK}/revert-ids-2d-before" "${REVERT_WORK}/revert-ids-2d-after" 1 "${REVERT_WORK}/revert-2d.log" || exit 1
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "FAIL: drift --revert exited ${REVERT_RC}, expected 0" >&2
  exit 1
fi
assert_event_selector "AdvancedEventSelectors restored by --revert" '(.AdvancedEventSelectors | length)' '1'
assert_event_selector "AdvancedEventSelectors name restored" '.AdvancedEventSelectors[0].Name' 'cdkd-integ-s3-data'
assert_event_selector "AdvancedEventSelectors fields restored" '(.AdvancedEventSelectors[0].FieldSelectors | map(.Field) | sort | join(" "))' 'eventCategory resources.ARN resources.type'
assert_event_selector "basic EventSelectors replaced by --revert" '(.EventSelectors | length)' '0'
assert_event_config "AggregationConfigurations after --revert" '(.AggregationConfigurations | length)' '1'

echo "==> Phase 2d: drift must be clean after the revert"
CDKD_TEST_REMOVAL=true CDKD_TEST_ADVANCED=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: drift clean after the selector --revert"

# --- Phase 2e: their removal ----------------------------------------------
# Removing AdvancedEventSelectors leaves a template with no selector at all,
# which resets the trail to the default selector set, as the measured
# EventSelectors removal (#1549) does; the aggregation is cleared to [].
echo "==> Phase 2e: redeploy without CDKD_TEST_ADVANCED (removal)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
assert_event_config "AggregationConfigurations cleared" '(.AggregationConfigurations | length)' '0'
assert_event_selector "AdvancedEventSelectors removed" '(.AdvancedEventSelectors | length)' '0'
assert_event_selector "EventSelectors count after advanced removal" '(.EventSelectors | length)' '1'
assert_event_selector "EventSelectors ReadWriteType after advanced removal" '.EventSelectors[0].ReadWriteType' 'All'

echo "==> Phase 2e: drift must be clean after the removal"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}"
echo "    ok: drift clean after the advanced removal"

# --- Phase 3: destroy -------------------------------------------------
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

echo "==> Phase 3: assert every resource is gone"
assert_gone "CloudTrail trail ${TRAIL_NAME} survived destroy" \
  aws cloudtrail get-trail --name "${TRAIL_NAME}" --region "${REGION}"
assert_gone "trail bucket ${BUCKET_NAME} survived destroy" \
  aws s3api head-bucket --bucket "${BUCKET_NAME}"
assert_gone "SNS topic ${TOPIC_NAME} survived destroy" \
  aws sns get-topic-attributes \
  --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${TOPIC_NAME}" --region "${REGION}"
LOG_GROUPS_LEFT="$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" \
  --region "${REGION}" --query 'length(logGroups)' --output text)"
if [ "${LOG_GROUPS_LEFT}" != "0" ]; then
  echo "FAIL: log group ${LOG_GROUP} survived destroy (count=${LOG_GROUPS_LEFT})" >&2
  exit 1
fi
echo "    ok: log group gone"

# Issue #1533. A customer-managed key cannot be deleted synchronously -- the
# minimum pending window is 7 days -- so PendingDeletion IS the terminal state
# of a deleted key, not an orphan. The stderr capture distinguishes a genuine
# NotFound (an already-elapsed window from an earlier run) from a probe failure
# that must abort rather than masquerade as a deleted key.
KEY_STATE="$(aws kms describe-key --key-id "${KMS_KEY_P1}" --region "${REGION}" \
  --query 'KeyMetadata.KeyState' --output text 2>&1)" || {
  if grep -q "NotFoundException" <<<"${KEY_STATE}"; then
    KEY_STATE="GONE"
  else
    echo "FAIL: describe-key failed unexpectedly: ${KEY_STATE}" >&2
    exit 1
  fi
}
if [ "${KEY_STATE}" != "PendingDeletion" ] && [ "${KEY_STATE}" != "GONE" ]; then
  echo "FAIL: expected the trail KMS key to be PendingDeletion after destroy, got '${KEY_STATE}'" >&2
  exit 1
fi
echo "    ok: trail KMS key state = ${KEY_STATE} (7-day pending window is AWS-mandated, not an orphan)"

echo "==> Phase 3: assert state was removed"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "PASS: CloudTrail removal resets, the CFn-retained CloudWatch Logs pair, and advanced selectors + aggregation verified end to end"
