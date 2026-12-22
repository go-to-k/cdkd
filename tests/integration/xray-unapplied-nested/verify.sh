#!/usr/bin/env bash

set -euo pipefail

# The aws-prefix guard stops a shell "command not found" from matching the not-found signature and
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

live_rules() {
  aws xray get-sampling-rules --region "${REGION}" \
    --query "SamplingRuleRecords[?SamplingRule.RuleName=='${RULE_A}' || SamplingRule.RuleName=='${RULE_B}'].[SamplingRule.RuleName,SamplingRule.ReservoirSize]" \
    --output text
}

fetch_state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_JSON}" --region "${REGION}" >/dev/null
}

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

echo "==> Phase 2: rename to ${RULE_B} with ReservoirSize 1 (go-to-k/cdkd#7504)"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --require-approval never >"${DEPLOY_LOG}" 2>&1; then
  cat "${DEPLOY_LOG}" >&2
  echo "FAIL: Phase 2 deploy failed (a nested unapplied member is a warning outside drift --revert)" >&2
  exit 1
fi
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
# Search only the SamplingRule row's lines: other diff output, such as synth warnings, is not
# cdkd's verdict.
if grep -qF 'ReservoirSize' <<<"$(sed -n '/Rule (AWS::XRay::SamplingRule)/,/to create,/p' "${DIFF_LOG}")"; then
  cat "${DIFF_LOG}" >&2
  echo "FAIL: Phase 3 diff re-plans ReservoirSize, which applied (issue #7504)" >&2
  exit 1
fi
echo "    OK: the rename is planned again, the applied ReservoirSize is not"

echo "==> Phase 4: destroy"
if ! node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${DEPLOY_LOG}" 2>&1; then
  cat "${DEPLOY_LOG}" >&2
  echo "FAIL: destroy failed" >&2
  exit 1
fi
# X-Ray has no get-one-rule call; delete errors "Sampling rule does not exist" for an absent rule,
# and also removes a leak.
assert_gone "sampling rule ${RULE_A} still exists after destroy" \
  aws xray delete-sampling-rule --region "${REGION}" --rule-name "${RULE_A}"
assert_gone "sampling rule ${RULE_B} exists after destroy" \
  aws xray delete-sampling-rule --region "${REGION}" --rule-name "${RULE_B}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
cleanup
echo "[verify] PASS — xray-unapplied-nested: a nested member Cloud Control left unapplied beside an applied sibling is warned, recorded as AWS holds it, and re-planned (issue #7504); clean destroy"
