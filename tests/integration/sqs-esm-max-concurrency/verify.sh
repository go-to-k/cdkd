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

STACK="CdkdSqsEsmMaxConcurrencyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FN="${STACK}-fn"
QUEUE="${STACK}-queue"
EXPECTED_MAXCONC=5
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for uuid in $(aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" --query 'EventSourceMappings[].UUID' --output text 2>/dev/null); do
    aws lambda delete-event-source-mapping --uuid "${uuid}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws lambda delete-function --function-name "${FN}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1 || true
  for name in A B; do
    KID=$(aws kms describe-key --key-id "alias/cdkd-sqs-esm-max-concurrency-${name}" --region "${REGION}" --query KeyMetadata.KeyId --output text 2>/dev/null)
    if [ -n "${KID}" ] && [ "${KID}" != "None" ]; then
      aws kms delete-alias --alias-name "alias/cdkd-sqs-esm-max-concurrency-${name}" --region "${REGION}" >/dev/null 2>&1 || true
      aws kms schedule-key-deletion --key-id "${KID}" --pending-window-in-days 7 --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  [ -n "${DEPLOY_KR_LOG:-}" ] && rm -f "${DEPLOY_KR_LOG}"
  Q=$(aws sqs get-queue-url --queue-name "${QUEUE}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)
  [ -n "${Q}" ] && [ "${Q}" != "None" ] && aws sqs delete-queue --queue-url "${Q}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

esm_maxconc() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query 'EventSourceMappings[0].ScalingConfig.MaximumConcurrency' --output text 2>/dev/null
}
# Coalesce null Filters to `[]` inside JMESPath: `length(null)` errors and `set -e` would abort.
esm_filter_count() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query 'length(EventSourceMappings[0].FilterCriteria.Filters || `[]`)' --output text 2>/dev/null
}

esm_batch_size() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query 'EventSourceMappings[0].BatchSize' --output text
}

esm_state() {
  local st=""
  for _ in $(seq 1 30); do
    st=$(aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
      --query 'EventSourceMappings[0].State' --output text) || return 1
    case "${st}" in
      Creating|Updating|Enabling|Disabling) sleep 2 ;;
      *) break ;;
    esac
  done
  printf '%s\n' "${st}"
}

echo "==> Deploy (base: FilterCriteria + ScalingConfig set, mapping disabled)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

MAXCONC=$(esm_maxconc)
if [ "${MAXCONC}" != "${EXPECTED_MAXCONC}" ]; then
  echo "FAIL: base ScalingConfig.MaximumConcurrency is '${MAXCONC}', expected '${EXPECTED_MAXCONC}' (silent-drop?)" >&2
  exit 1
fi
echo "    OK: base ScalingConfig.MaximumConcurrency == ${EXPECTED_MAXCONC} on AWS"

FILTERS=$(esm_filter_count)
if [ "${FILTERS}" == "None" ] || [ "${FILTERS}" == "0" ] || [ -z "${FILTERS}" ]; then
  echo "FAIL: base FilterCriteria has no filters ('${FILTERS}'), expected >= 1 (silent-drop?)" >&2
  exit 1
fi
echo "    OK: base FilterCriteria has ${FILTERS} filter(s) on AWS"

BATCH=$(esm_batch_size)
if [ "${BATCH}" != "5" ]; then
  echo "FAIL: base BatchSize is '${BATCH}', expected '5'" >&2
  exit 1
fi
echo "    OK: base BatchSize == 5 on AWS"

STATE=$(esm_state)
if [ "${STATE}" != "Disabled" ]; then
  echo "FAIL: base mapping State is '${STATE}', expected Disabled (enabled: false silently dropped?)" >&2
  exit 1
fi
echo "    OK: base mapping State == ${STATE} on AWS"

echo "==> Deploy (UPDATE: FilterCriteria + ScalingConfig + BatchSize + Enabled removed from template)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

MAXCONC_AFTER=$(esm_maxconc)
if [ "${MAXCONC_AFTER}" != "None" ] && [ -n "${MAXCONC_AFTER}" ]; then
  echo "FAIL: after removal, ScalingConfig.MaximumConcurrency is still '${MAXCONC_AFTER}', expected cleared (None) — removal silently dropped (issue #976)" >&2
  exit 1
fi
echo "    OK: ScalingConfig.MaximumConcurrency CLEARED on AWS after removal"

FILTERS_AFTER=$(esm_filter_count)
if [ "${FILTERS_AFTER}" != "None" ] && [ "${FILTERS_AFTER}" != "0" ] && [ -n "${FILTERS_AFTER}" ]; then
  echo "FAIL: after removal, FilterCriteria still has '${FILTERS_AFTER}' filter(s), expected cleared — removal silently dropped (issue #976)" >&2
  exit 1
fi
echo "    OK: FilterCriteria CLEARED on AWS after removal"

BATCH_AFTER=$(esm_batch_size)
if [ "${BATCH_AFTER}" != "10" ]; then
  echo "FAIL: after removal, BatchSize is '${BATCH_AFTER}', expected the SQS default '10' — removal silently dropped (issue #1160)" >&2
  exit 1
fi
echo "    OK: BatchSize RESET to 10 on AWS after removal"

STATE_AFTER=$(esm_state)
if [ "${STATE_AFTER}" != "Enabled" ]; then
  echo "FAIL: after removal, mapping State is '${STATE_AFTER}', expected Enabled — the mapping stayed disabled (issue #1160)" >&2
  exit 1
fi
echo "    OK: mapping State == ${STATE_AFTER} on AWS after Enabled removal"

esm_kms() { # the mapping's KMSKeyArn, "None" when the AWS-owned key
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query 'EventSourceMappings[0].KMSKeyArn' --output text
}
key_arn() { # usage: key_arn A|B
  aws kms describe-key --key-id "alias/cdkd-sqs-esm-max-concurrency-$1" --region "${REGION}" \
    --query KeyMetadata.Arn --output text
}
kms_deploy() { # usage: kms_deploy <phase> [extra deploy args...]
  local phase="$1"
  shift
  CDKD_TEST_UPDATE=true CDKD_TEST_KMS="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

echo "==> Deploy (KMS set: FilterCriteria back, encrypted with key A)"
kms_deploy set
KEY_A=$(key_arn A)
KMS_SET=$(esm_kms)
[ "${KMS_SET}" = "${KEY_A}" ] || { echo "FAIL: #7538 premise: the mapping's KMSKeyArn is '${KMS_SET}', expected key A ${KEY_A}" >&2; exit 1; }
echo "    OK: the filter is encrypted with key A"

echo "==> Deploy (KMS removed: KmsKeyArn deleted, BatchSize 7)"
CDKD_TEST_UPDATE=true CDKD_TEST_KMS=removed node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
SYNTH_KMS=$(jq -r '[.Resources[] | select(.Type == "AWS::Lambda::EventSourceMapping") | .Properties | has("KmsKeyArn")] | tostring' \
  "cdk.out/${STACK}.template.json")
[ "${SYNTH_KMS}" = "[false]" ] || { echo "FAIL: #7538 premise: the synthesized mapping still declares KmsKeyArn (${SYNTH_KMS})" >&2; exit 1; }
kms_deploy removed
BATCH_KR=$(esm_batch_size)
[ "${BATCH_KR}" = "7" ] || { echo "FAIL: #7538 premise: BatchSize is '${BATCH_KR}', expected 7 (the update did not run)" >&2; exit 1; }
KMS_REMOVED=$(esm_kms)
[ "${KMS_REMOVED}" = "${KEY_A}" ] || { echo "FAIL: #7538: the mapping's KMSKeyArn is '${KMS_REMOVED}' after its removal, expected key A kept (CloudFormation keeps it)" >&2; exit 1; }
echo "    OK: the removed KmsKeyArn stayed key A"

echo "==> Deploy (KMS rollback: key B beside a queue SQS refuses)"
DEPLOY_KR_LOG="$(mktemp)"
if kms_deploy rollback --verbose >"${DEPLOY_KR_LOG}" 2>&1; then
  tail -30 "${DEPLOY_KR_LOG}" >&2
  echo "FAIL: #7538 rollback: the deploy with the refused queue succeeded" >&2
  exit 1
fi
KR_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_KR_LOG}")"
rm -f "${DEPLOY_KR_LOG}"
DEPLOY_KR_LOG=""
N_KR="$(grep -cF "Updating event source mapping" <<<"${KR_PLAIN}" || true)"
[ "${N_KR}" -ge 2 ] ||
  { printf '%s\n' "${KR_PLAIN}" | tail -30 >&2; echo "FAIL: #7538 rollback: expected the forward and the rollback update of the mapping, saw ${N_KR}" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" <<<"${KR_PLAIN}" >/dev/null ||
  { printf '%s\n' "${KR_PLAIN}" | tail -30 >&2; echo "FAIL: #7538 rollback: no failure line names DoomedQueue" >&2; exit 1; }
grep -qiF "rollback completed" <<<"${KR_PLAIN}" ||
  { printf '%s\n' "${KR_PLAIN}" | tail -30 >&2; echo "FAIL: #7538 rollback: the failed deploy did not report a completed rollback" >&2; exit 1; }
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed|recorded no usable pre-deploy reading" <<<"${KR_PLAIN}"; then
  printf '%s\n' "${KR_PLAIN}" | tail -30 >&2
  echo "FAIL: #7538 rollback: the rollback failed or did not restore from the observed snapshot" >&2
  exit 1
fi
KMS_ROLLED=$(esm_kms)
[ "${KMS_ROLLED}" = "${KEY_A}" ] || { echo "FAIL: #7538 rollback: the mapping's KMSKeyArn is '${KMS_ROLLED}' after the rollback, expected key A put back" >&2; exit 1; }
echo "    OK: the rollback put key A back from the observed snapshot"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

GONE=""
for _ in $(seq 1 18); do
  if gone_probe aws lambda get-function --function-name "${FN}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: function ${FN} still exists after destroy" >&2; exit 1; }
echo "    OK: function gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> sqs-esm-max-concurrency test passed"
