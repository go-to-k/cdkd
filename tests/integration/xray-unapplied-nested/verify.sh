#!/usr/bin/env bash
# verify.sh — a Cloud Control update that leaves a NESTED member unapplied while
# a sibling member of the same property applies (go-to-k/cdkd#7504).
#
# The X-Ray handler applies a SamplingRule's ReservoirSize but cannot rename
# it, so renaming the rule in the same update as a ReservoirSize change ends
# SUCCESS with `SamplingRule.RuleName` still the old name (CloudFormation leaves
# it too). Before the fix, the #7099 detector judged the whole `SamplingRule`
# object, which matched neither side, so cdkd warned nothing and recorded the
# new name: the record disagreed with AWS and no later deploy re-sent it.
#
# Phases:
#   1. Deploy rule `cdkd-integ-unapplied-a`, ReservoirSize 2; read it back.
#   2. CDKD_TEST_UPDATE=true: rename to `cdkd-integ-unapplied-b`, ReservoirSize
#      1. Assert the deploy warns `[cc-silent-noop]` naming
#      `SamplingRule.RuleName`, AWS holds the old name with ReservoirSize 1, and
#      the state record says the same (old name, new size).
#   3. `cdkd diff` in update mode still plans the rename (the record holds what
#      AWS holds), and nothing else.
#   4. Destroy; the rule and the state file are gone.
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
# shellcheck source=../state-schema-version.sh
. ../state-schema-version.sh

STACK="CdkdXrayUnappliedNestedExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
RULE_A="cdkd-integ-unapplied-a"
RULE_B="cdkd-integ-unapplied-b"

export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off

DEPLOY_LOG="$(mktemp)"
DIFF_LOG="$(mktemp)"
STATE_JSON="$(mktemp)"

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DEPLOY_LOG}" "${DIFF_LOG}" "${STATE_JSON}"
  # The rules are swept BY NAME first, so a `state destroy` that dies half way
  # is never the only thing standing between a rule and a leak.
  aws xray delete-sampling-rule --region "${REGION}" --rule-name "${RULE_A}" >/dev/null 2>&1
  aws xray delete-sampling-rule --region "${REGION}" --rule-name "${RULE_B}" >/dev/null 2>&1
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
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

cleanup
CLEANED_UP=0

# `<RuleName> <ReservoirSize>` of every rule this fixture names, one per line.
live_rules() {
  aws xray get-sampling-rules --region "${REGION}" \
    --query "SamplingRuleRecords[?SamplingRule.RuleName=='${RULE_A}' || SamplingRule.RuleName=='${RULE_B}'].[SamplingRule.RuleName,SamplingRule.ReservoirSize]" \
    --output text
}

fetch_state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_JSON}" --region "${REGION}" >/dev/null
}

# ---- Phase 1: deploy the baseline rule ----
echo "==> Phase 1: deploy ${RULE_A} (ReservoirSize 2)"
if ! env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --require-approval never >"${DEPLOY_LOG}" 2>&1; then
  cat "${DEPLOY_LOG}" >&2
  echo "FAIL: Phase 1 deploy failed" >&2
  exit 1
fi
P1_RULES="$(live_rules)"
if [ "${P1_RULES}" != "${RULE_A}	2" ]; then
  echo "FAIL: after Phase 1 expected '${RULE_A} 2', AWS holds: '${P1_RULES}'" >&2
  exit 1
fi
fetch_state
P1_TYPE="$(jq -r '.resources.Rule.resourceType // empty' "${STATE_JSON}")"
if [ "${P1_TYPE}" != "AWS::XRay::SamplingRule" ]; then
  echo "FAIL: state has no Rule record of type AWS::XRay::SamplingRule (got '${P1_TYPE}')" >&2
  exit 1
fi
P1_VERSION="$(jq -r '.version' "${STATE_JSON}")"
P1_EXPECTED_VERSION="$(expected_state_schema_version "${STATE_JSON}")"
if [ "${P1_VERSION}" != "${P1_EXPECTED_VERSION}" ]; then
  echo "FAIL: state.json version ${P1_VERSION}, expected ${P1_EXPECTED_VERSION}" >&2
  exit 1
fi
echo "    OK: ${RULE_A} live with ReservoirSize 2"

# ---- Phase 2: rename + ReservoirSize change in one update ----
echo "==> Phase 2: rename to ${RULE_B} with ReservoirSize 1 (go-to-k/cdkd#7504)"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --require-approval never >"${DEPLOY_LOG}" 2>&1; then
  cat "${DEPLOY_LOG}" >&2
  echo "FAIL: Phase 2 deploy failed (a nested unapplied member is a warning outside drift --revert)" >&2
  exit 1
fi
# The parsed marker is the member path; the sentinel is the #7099 tag on the
# same report, so a reworded report fails loudly instead of reading as "no
# warning".
if ! grep -qF 'SamplingRule.RuleName still holds its previous value' <<<"$(cat "${DEPLOY_LOG}")"; then
  if grep -qF '[cc-silent-noop] Rule (AWS::XRay::SamplingRule)' <<<"$(cat "${DEPLOY_LOG}")"; then
    cat "${DEPLOY_LOG}" >&2
    echo "FAIL: the [cc-silent-noop] report for Rule no longer names SamplingRule.RuleName in the wording this fixture parses (update the fixture)" >&2
    exit 1
  fi
  cat "${DEPLOY_LOG}" >&2
  echo "FAIL: Phase 2 did not warn that SamplingRule.RuleName stayed unapplied (issue #7504)" >&2
  exit 1
fi
P2_RULES="$(live_rules)"
if [ "${P2_RULES}" != "${RULE_A}	1" ]; then
  echo "FAIL: after Phase 2 expected AWS to keep '${RULE_A}' with ReservoirSize 1 (the rename is not applied, the size is), got: '${P2_RULES}'" >&2
  exit 1
fi
fetch_state
P2_RECORD="$(jq -r '.resources.Rule.properties.SamplingRule | "\(.RuleName) \(.ReservoirSize)"' "${STATE_JSON}")"
if [ "${P2_RECORD}" != "${RULE_A} 1" ]; then
  echo "FAIL: after Phase 2 the record must hold what AWS holds ('${RULE_A} 1'), got '${P2_RECORD}' (issue #7504)" >&2
  exit 1
fi
echo "    OK: warned, AWS kept ${RULE_A} with ReservoirSize 1, and the record says the same"

# ---- Phase 3: the next diff plans the rename again ----
echo "==> Phase 3: cdkd diff re-plans the rename"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1; then
  cat "${DIFF_LOG}" >&2
  echo "FAIL: Phase 3 diff failed" >&2
  exit 1
fi
if ! grep -qF "\"RuleName\": \"${RULE_B}\"" <<<"$(cat "${DIFF_LOG}")" \
  || ! grep -qF '0 to create, 1 to update, 0 to delete' <<<"$(cat "${DIFF_LOG}")"; then
  cat "${DIFF_LOG}" >&2
  echo "FAIL: Phase 3 diff does not plan the RuleName change to ${RULE_B} as the stack's only update (issue #7504)" >&2
  exit 1
fi
# Only the SamplingRule row's own lines: the diff's other output (synth
# warnings) is not cdkd's verdict.
if grep -qF 'ReservoirSize' <<<"$(sed -n '/Rule (AWS::XRay::SamplingRule)/,/to create,/p' "${DIFF_LOG}")"; then
  cat "${DIFF_LOG}" >&2
  echo "FAIL: Phase 3 diff re-plans ReservoirSize, which applied (issue #7504)" >&2
  exit 1
fi
echo "    OK: the rename is planned again, the applied ReservoirSize is not"

# ---- Phase 4: destroy ----
echo "==> Phase 4: destroy"
if ! node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${DEPLOY_LOG}" 2>&1; then
  cat "${DEPLOY_LOG}" >&2
  echo "FAIL: destroy failed" >&2
  exit 1
fi
# X-Ray has no read-one-rule-by-name call; a delete answers
# "Sampling rule does not exist" for an absent rule, and removes a leak.
assert_gone "sampling rule ${RULE_A} still exists after destroy" \
  aws xray delete-sampling-rule --region "${REGION}" --rule-name "${RULE_A}"
assert_gone "sampling rule ${RULE_B} exists after destroy" \
  aws xray delete-sampling-rule --region "${REGION}" --rule-name "${RULE_B}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
cleanup
echo "[verify] PASS — xray-unapplied-nested: a nested member Cloud Control left unapplied beside an applied sibling is warned, recorded as AWS holds it, and re-planned (issue #7504); clean destroy"
