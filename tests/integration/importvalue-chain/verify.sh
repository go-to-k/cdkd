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

CDKD="node ../../../dist/cli.js"
AWS_REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"

STACK_A="CdkdImportChainA"
STACK_B="CdkdImportChainB"
STACK_C="CdkdImportChainC"
STACK_C_FRESH="CdkdImportChainCFresh"

MAIN_PREFIX="cdkd"
FRESH_PREFIX="cdkd-importchain-fresh-$$"

A_STATE_KEY="${MAIN_PREFIX}/${STACK_A}/${AWS_REGION}/state.json"
B_STATE_KEY="${MAIN_PREFIX}/${STACK_B}/${AWS_REGION}/state.json"
C_STATE_KEY="${MAIN_PREFIX}/${STACK_C}/${AWS_REGION}/state.json"
INDEX_KEY="${MAIN_PREFIX}/_index/${AWS_REGION}/exports.json"

B_PARAM_NAME="/cdkd-integ/importvalue-chain/b-imported-topic-arn"
C_PARAM_NAME="/cdkd-integ/importvalue-chain/c-imported-derived"

cleanup() {
  local rc=$?
  echo ""
  echo "==> Cleanup (errors during this block are tolerated)"
  ${CDKD} destroy ${STACK_C} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  ${CDKD} destroy ${STACK_B} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  ${CDKD} destroy ${STACK_A} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  CDKD_IMPORTCHAIN_FRESH_CONSUMER=1 ${CDKD} destroy ${STACK_C_FRESH} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --state-prefix "${FRESH_PREFIX}" --force >/dev/null 2>&1 || true
  ${CDKD} destroy ${STACK_B} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --state-prefix "${FRESH_PREFIX}" --force >/dev/null 2>&1 || true
  ${CDKD} destroy ${STACK_A} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --state-prefix "${FRESH_PREFIX}" --force >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${FRESH_PREFIX}/" --recursive >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${B_PARAM_NAME}" --region "${AWS_REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${C_PARAM_NAME}" --region "${AWS_REGION}" >/dev/null 2>&1 || true
  exit ${rc}
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

index_export_value() {
  python3 -c '
import sys, json
name = sys.argv[1]
try:
    e = json.load(sys.stdin).get("exports", {})
except Exception:
    print(""); sys.exit(0)
entry = e.get(name)
print(entry.get("value", "") if isinstance(entry, dict) else "")
' "$1"
}

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline || pnpm install --ignore-workspace
fi

echo ""
echo "==> Pre-flight orphan scan (main + fresh prefixes)"
for KEY in "${A_STATE_KEY}" "${B_STATE_KEY}" "${C_STATE_KEY}"; do
  if aws s3 ls "s3://${STATE_BUCKET}/${KEY}" >/dev/null 2>&1; then
    echo "FAIL: state already exists at ${KEY} — clean up first."
    exit 1
  fi
done
# The SSM parameter names are account-global: sweep leftovers from a crashed run or CREATE
# collides.
aws ssm delete-parameter --name "${B_PARAM_NAME}" --region "${AWS_REGION}" >/dev/null 2>&1 || true
aws ssm delete-parameter --name "${C_PARAM_NAME}" --region "${AWS_REGION}" >/dev/null 2>&1 || true
aws s3 rm "s3://${STATE_BUCKET}/${FRESH_PREFIX}/" --recursive >/dev/null 2>&1 || true

echo ""
echo "==> Step 1: Deploy A + B + C via deploy --all (DAG must order A->B->C)"
${CDKD} deploy --all --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"

echo ""
echo "==> Step 1a: Assert B's import resolved to A's REAL topic ARN on AWS"
TOPIC_ARN=$(aws sns list-topics --region "${AWS_REGION}" \
  --query "Topics[?contains(TopicArn, ':${STACK_A}-') == \`true\`].TopicArn | [0]" \
  --output text)
B_PARAM_VALUE=$(aws ssm get-parameter --name "${B_PARAM_NAME}" --region "${AWS_REGION}" \
  --query 'Parameter.Value' --output text)
if [[ -z "${B_PARAM_VALUE}" || "${B_PARAM_VALUE}" == "None" ]]; then
  echo "FAIL: Stack B's SSM Parameter ${B_PARAM_NAME} is missing/empty — import did not resolve"
  exit 1
fi
case "${B_PARAM_VALUE}" in
  arn:aws:sns:*) : ;;
  *)
    echo "FAIL: Stack B imported value is not an SNS topic ARN: '${B_PARAM_VALUE}'"
    exit 1 ;;
esac
if [[ -n "${TOPIC_ARN}" && "${TOPIC_ARN}" != "None" && "${B_PARAM_VALUE}" != "${TOPIC_ARN}" ]]; then
  echo "FAIL: B's imported ARN '${B_PARAM_VALUE}' != A's real topic ARN '${TOPIC_ARN}'"
  exit 1
fi
echo "    B imported A's ChainTopicArn = ${B_PARAM_VALUE} (✓)"

echo ""
echo "==> Step 1b: Assert C's import resolved to B's DERIVED value (transitive)"
C_PARAM_VALUE=$(aws ssm get-parameter --name "${C_PARAM_NAME}" --region "${AWS_REGION}" \
  --query 'Parameter.Value' --output text)
if [[ -z "${C_PARAM_VALUE}" || "${C_PARAM_VALUE}" == "None" ]]; then
  echo "FAIL: Stack C's SSM Parameter ${C_PARAM_NAME} is missing/empty — import did not resolve"
  exit 1
fi
EXPECTED_DERIVED="derived::${B_PARAM_VALUE}::from-b"
if [[ "${C_PARAM_VALUE}" != "${EXPECTED_DERIVED}" ]]; then
  echo "FAIL: C's imported derived value mismatch."
  echo "      got:      '${C_PARAM_VALUE}'"
  echo "      expected: '${EXPECTED_DERIVED}'"
  exit 1
fi
echo "    C imported B's ChainDerivedValue = ${C_PARAM_VALUE} (✓)"
echo "    transitive A->B->C chain resolved correctly (✓)"

echo ""
echo "==> Step 1c: Assert exports index carries BOTH exports with right producers"
INDEX_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - 2>/dev/null || true)
if [[ -z "${INDEX_BODY}" ]]; then
  echo "FAIL: exports index ${INDEX_KEY} not found"
  exit 1
fi
IDX_TOPIC=$(echo "${INDEX_BODY}" | index_export_value "ChainTopicArn")
IDX_DERIVED=$(echo "${INDEX_BODY}" | index_export_value "ChainDerivedValue")
if [[ -z "${IDX_TOPIC}" ]]; then
  echo "FAIL: exports index has no ChainTopicArn entry"
  echo "${INDEX_BODY}" | python3 -m json.tool
  exit 1
fi
if [[ -z "${IDX_DERIVED}" ]]; then
  echo "FAIL: exports index has no ChainDerivedValue entry"
  echo "${INDEX_BODY}" | python3 -m json.tool
  exit 1
fi
if [[ "${IDX_TOPIC}" != "${B_PARAM_VALUE}" ]]; then
  echo "FAIL: exports index ChainTopicArn '${IDX_TOPIC}' != B's imported ARN '${B_PARAM_VALUE}'"
  exit 1
fi
echo "    exports index has ChainTopicArn + ChainDerivedValue (✓)"

echo ""
echo "==> Step 1d: diff --all lists the state bucket once, not once per import (#9918)"
DIFF_OUT=$(${CDKD} diff --all --verbose --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1) || {
  echo "FAIL: diff --all exited non-zero"
  echo "${DIFF_OUT}"
  exit 1
}
for EXPORT in ChainTopicArn ChainDerivedValue; do
  if ! grep -q "Resolving Fn::ImportValue: .*${EXPORT}" <<<"${DIFF_OUT}"; then
    echo "FAIL: premise: diff --all did not resolve the import of ${EXPORT}"
    echo "${DIFF_OUT}"
    exit 1
  fi
done
IMPORT_COUNT=$(grep -c "Resolving Fn::ImportValue" <<<"${DIFF_OUT}" || true)
LIST_COUNT=$(grep -c "Listing all stacks" <<<"${DIFF_OUT}" || true)
if [[ "${LIST_COUNT}" -ne 1 ]]; then
  echo "FAIL: diff --all listed the state bucket ${LIST_COUNT} times for ${IMPORT_COUNT} imports, expected 1"
  echo "${DIFF_OUT}"
  exit 1
fi
UNCHANGED_COUNT=$(grep -c "No changes detected for stack" <<<"${DIFF_OUT}" || true)
if [[ "${UNCHANGED_COUNT}" -ne 3 ]]; then
  echo "FAIL: diff --all right after the deploy reported ${UNCHANGED_COUNT} of 3 stacks unchanged"
  echo "${DIFF_OUT}"
  exit 1
fi
echo "    ${IMPORT_COUNT} imports resolved from one listing, all 3 stacks unchanged (✓)"

echo ""
echo "==> Step 2: ERROR PATH — deploy C EXCLUSIVELY on a fresh prefix (no producers)"
# `--exclusively` keeps producers out: if this stack ever depends on A and B, they would deploy
# too and collide with the live SSM parameter names.
set +e
ERR_OUTPUT=$(CDKD_IMPORTCHAIN_FRESH_CONSUMER=1 ${CDKD} deploy ${STACK_C_FRESH} --exclusively --region "${AWS_REGION}" \
  --state-bucket "${STATE_BUCKET}" --state-prefix "${FRESH_PREFIX}" 2>&1)
ERR_RC=$?
set -e
if [[ "${ERR_RC}" -eq 0 ]]; then
  echo "FAIL: deploying C with no upstream producer unexpectedly succeeded"
  echo "${ERR_OUTPUT}"
  exit 1
fi
if ! echo "${ERR_OUTPUT}" | grep -Eq "Fn::ImportValue.*not found|not found in any stack"; then
  echo "FAIL: error output does not report a missing Fn::ImportValue export"
  echo "${ERR_OUTPUT}"
  exit 1
fi
if grep -q "ChainTopicArn" <<<"${ERR_OUTPUT}" && ! grep -q "ChainDerivedValue" <<<"${ERR_OUTPUT}"; then
  echo "FAIL: error names the wrong export (ChainTopicArn, not ChainDerivedValue)"
  echo "${ERR_OUTPUT}"
  exit 1
fi
echo "    C alone failed with a clear missing-export error (exit ${ERR_RC}) (✓)"

# Do not redeploy the whole chain on the fresh prefix: its global SSM names and SNS topic overlap
# the live chain.

echo ""
echo "==> Step 3: STRONG-REF CHAIN — destroy a producer that a consumer imports"
echo "==> Step 3a: Destroy B (C still imports ChainDerivedValue) -> expect refusal"
set +e
DESTROY_B=$(${CDKD} destroy ${STACK_B} --exclusively --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force 2>&1)
DESTROY_B_RC=$?
set -e
if [[ "${DESTROY_B_RC}" -eq 0 ]]; then
  echo "FAIL: destroying B (mid-chain producer) unexpectedly succeeded — strong-ref did not fire"
  echo "${DESTROY_B}"
  exit 1
fi
if ! grep -q "Cannot destroy stack" <<<"${DESTROY_B}"; then
  echo "FAIL: B destroy refusal does not match StackHasActiveImportsError shape"
  echo "${DESTROY_B}"
  exit 1
fi
if ! grep -q "${STACK_C}" <<<"${DESTROY_B}"; then
  echo "FAIL: B destroy refusal does not name consumer ${STACK_C}"
  echo "${DESTROY_B}"
  exit 1
fi
if ! grep -q "ChainDerivedValue" <<<"${DESTROY_B}"; then
  echo "FAIL: B destroy refusal does not name export ChainDerivedValue"
  echo "${DESTROY_B}"
  exit 1
fi
echo "    B destroy refused, names ${STACK_C} + ChainDerivedValue (exit ${DESTROY_B_RC}) (✓)"

echo ""
echo "==> Step 3b: Destroy A (B still imports ChainTopicArn) -> expect refusal"
set +e
DESTROY_A=$(${CDKD} destroy ${STACK_A} --exclusively --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force 2>&1)
DESTROY_A_RC=$?
set -e
if [[ "${DESTROY_A_RC}" -eq 0 ]]; then
  echo "FAIL: destroying A (head producer) unexpectedly succeeded — strong-ref did not fire"
  echo "${DESTROY_A}"
  exit 1
fi
if ! grep -q "Cannot destroy stack" <<<"${DESTROY_A}"; then
  echo "FAIL: A destroy refusal does not match StackHasActiveImportsError shape"
  echo "${DESTROY_A}"
  exit 1
fi
if ! grep -q "${STACK_B}" <<<"${DESTROY_A}"; then
  echo "FAIL: A destroy refusal does not name consumer ${STACK_B}"
  echo "${DESTROY_A}"
  exit 1
fi
if ! grep -q "ChainTopicArn" <<<"${DESTROY_A}"; then
  echo "FAIL: A destroy refusal does not name export ChainTopicArn"
  echo "${DESTROY_A}"
  exit 1
fi
echo "    A destroy refused, names ${STACK_B} + ChainTopicArn (exit ${DESTROY_A_RC}) (✓)"

echo ""
echo "==> Step 4: Ordered teardown C -> B -> A (each succeeds once consumer gone)"
echo "==> Step 4a: Destroy C (tail consumer) -> clean"
${CDKD} destroy ${STACK_C} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
assert_gone "C state still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${C_STATE_KEY}"
assert_gone "C's SSM Parameter ${C_PARAM_NAME} still exists after destroy (orphan)" aws ssm get-parameter --name "${C_PARAM_NAME}" --region "${AWS_REGION}"
echo "    C destroyed, state + SSM Parameter gone (✓)"

echo ""
echo "==> Step 4b: Destroy B (now no consumer) -> clean"
${CDKD} destroy ${STACK_B} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
assert_gone "B state still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${B_STATE_KEY}"
assert_gone "B's SSM Parameter ${B_PARAM_NAME} still exists after destroy (orphan)" aws ssm get-parameter --name "${B_PARAM_NAME}" --region "${AWS_REGION}"
echo "    B destroyed, state + SSM Parameter gone (✓)"

echo ""
echo "==> Step 4c: Destroy A (head, now no consumer) -> clean"
${CDKD} destroy ${STACK_A} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
assert_gone "A state still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${A_STATE_KEY}"
LEFTOVER_TOPIC=$(aws sns list-topics --region "${AWS_REGION}" \
  --query "Topics[?contains(TopicArn, ':${STACK_A}-') == \`true\`].TopicArn | [0]" \
  --output text)
if [[ -n "${LEFTOVER_TOPIC}" && "${LEFTOVER_TOPIC}" != "None" ]]; then
  echo "FAIL: Stack A's SNS topic still exists after destroy (orphan): ${LEFTOVER_TOPIC}"
  exit 1
fi
echo "    A destroyed, state + SNS topic gone (✓)"

echo ""
echo "==> Step 5: Assert exports index purged of both chain exports"
INDEX_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - 2>/dev/null || true)
if [[ -n "${INDEX_BODY}" ]]; then
  IDX_TOPIC=$(echo "${INDEX_BODY}" | index_export_value "ChainTopicArn")
  IDX_DERIVED=$(echo "${INDEX_BODY}" | index_export_value "ChainDerivedValue")
  if [[ -n "${IDX_TOPIC}" ]]; then
    echo "FAIL: exports index still has a ChainTopicArn entry after teardown"
    echo "${INDEX_BODY}" | python3 -m json.tool
    exit 1
  fi
  if [[ -n "${IDX_DERIVED}" ]]; then
    echo "FAIL: exports index still has a ChainDerivedValue entry after teardown"
    echo "${INDEX_BODY}" | python3 -m json.tool
    exit 1
  fi
fi
echo "    exports index purged of ChainTopicArn + ChainDerivedValue (✓)"

echo ""
echo "==> Step 6: Destroy the rolled-back fresh-prefix record and sweep the prefix"
CDKD_IMPORTCHAIN_FRESH_CONSUMER=1 ${CDKD} destroy ${STACK_C_FRESH} --region "${AWS_REGION}" \
  --state-bucket "${STATE_BUCKET}" --state-prefix "${FRESH_PREFIX}" --force
assert_gone "fresh-prefix C state still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" \
  --key "${FRESH_PREFIX}/${STACK_C_FRESH}/${AWS_REGION}/state.json"
case "${FRESH_PREFIX}" in
  cdkd-importchain-fresh-?*) aws s3 rm "s3://${STATE_BUCKET}/${FRESH_PREFIX}/" --recursive >/dev/null ;;
  *) echo "FAIL: teardown sweep refused a prefix outside cdkd-importchain-fresh-*: '${FRESH_PREFIX:-<empty>}'" >&2; exit 1 ;;
esac
FRESH_LEFT=$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "${FRESH_PREFIX}/" --query 'Contents[].Key' --output text)
if [[ -n "${FRESH_LEFT}" && "${FRESH_LEFT}" != "None" ]]; then
  echo "FAIL: objects remain under s3://${STATE_BUCKET}/${FRESH_PREFIX}/:"
  echo "${FRESH_LEFT}"
  exit 1
fi
echo "    fresh prefix ${FRESH_PREFIX} destroyed and empty (✓)"

echo ""
echo "==> All importvalue-chain smoke tests passed"
trap - EXIT INT TERM
