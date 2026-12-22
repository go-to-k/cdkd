#!/usr/bin/env bash
# cdkd has no deploy-time --parameter flag: the `-c phase=a|b` context flips the CfnParameter
# Default at synth.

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

STACK="CdkdConditionsUpdate2Example"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

MOVER_PARAM="/cdkd-conditions-update-2/${ACCOUNT_ID}/mover"
APPEAR_PARAM="/cdkd-conditions-update-2/${ACCOUNT_ID}/appear"
KEEPER_PARAM="/cdkd-conditions-update-2/${ACCOUNT_ID}/keeper"
REF_HOLDER_PARAM="/cdkd-conditions-update-2/${ACCOUNT_ID}/ref-holder"
DLQ_NAME="cdkd-conditions-update-2-dlq-${ACCOUNT_ID}"
WORK_QUEUE_NAME="cdkd-conditions-update-2-work-${ACCOUNT_ID}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

WORK_QUEUE_URL=""

queue_url() {
  local name="$1" out
  if gone_probe aws sqs get-queue-url --queue-name "${name}" --region "${REGION}"; then
    echo ""
    return 0
  fi
  if ! out="$(aws sqs get-queue-url --queue-name "${name}" --region "${REGION}" \
      --query 'QueueUrl' --output text 2>&1)"; then
    # TOCTOU: the queue can vanish between gone_probe and this requery.
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" \
      && { echo ""; return 0; } \
      || { echo "FAIL: get-queue-url requery undetermined (${name}): ${out}" >&2; exit 1; }
  fi
  printf '%s\n' "${out}"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  aws ssm delete-parameter --name "${MOVER_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${APPEAR_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${KEEPER_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${REF_HOLDER_PARAM}" --region "${REGION}" >/dev/null 2>&1
  local du
  du=$(queue_url "${WORK_QUEUE_NAME}")
  [ -n "${du}" ] && aws sqs delete-queue --queue-url "${du}" --region "${REGION}" >/dev/null 2>&1
  du=$(queue_url "${DLQ_NAME}")
  [ -n "${du}" ] && aws sqs delete-queue --queue-url "${du}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

ssm_exists() {
  ! gone_probe aws ssm get-parameter --name "$1" --region "${REGION}"
}

ssm_value() {
  local out
  if gone_probe aws ssm get-parameter --name "$1" --region "${REGION}"; then
    echo ""
    return 0
  fi
  if ! out="$(aws ssm get-parameter --name "$1" --region "${REGION}" \
      --query 'Parameter.Value' --output text 2>&1)"; then
    # TOCTOU: the parameter can vanish between gone_probe and this requery.
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" \
      && { echo ""; return 0; } \
      || { echo "FAIL: get-parameter requery undetermined ($1): ${out}" >&2; exit 1; }
  fi
  printf '%s\n' "${out}"
}

# SQS omits the RedrivePolicy attribute key entirely when no redrive policy is configured.
work_queue_redrive_policy() {
  aws sqs get-queue-attributes --queue-url "${WORK_QUEUE_URL}" \
    --attribute-names RedrivePolicy --region "${REGION}" \
    --query 'Attributes.RedrivePolicy' --output text
}

state_output_keys() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
    | jq -r '.outputs | keys[]' 2>/dev/null || echo ""
}

echo ""
echo "==> Phase A: deploy with -c phase=a"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  -c phase=a \
  --yes

if ! ssm_exists "${MOVER_PARAM}"; then
  echo "FAIL: MoverParam '${MOVER_PARAM}' is ABSENT but should exist in phase a" >&2
  exit 1
fi
echo "    OK: MoverParam (IsPhaseA-gated) PRESENT in phase a"

if ssm_exists "${APPEAR_PARAM}"; then
  echo "FAIL: AppearParam '${APPEAR_PARAM}' EXISTS but should be absent in phase a" >&2
  exit 1
fi
echo "    OK: AppearParam (IsPhaseB-gated) ABSENT in phase a"

if ! ssm_exists "${REF_HOLDER_PARAM}"; then
  echo "FAIL: RefHolderParam '${REF_HOLDER_PARAM}' is ABSENT but should exist in phase a" >&2
  exit 1
fi
REF_VALUE=$(ssm_value "${REF_HOLDER_PARAM}")
if [ "${REF_VALUE}" != "${MOVER_PARAM}" ]; then
  echo "FAIL: RefHolderParam Value is '${REF_VALUE}', expected MoverParam name '${MOVER_PARAM}' (Ref resolution)" >&2
  exit 1
fi
echo "    OK: RefHolderParam PRESENT and Ref to MoverParam resolved correctly"

if ! ssm_exists "${KEEPER_PARAM}"; then
  echo "FAIL: KeeperParam '${KEEPER_PARAM}' is ABSENT but should always exist" >&2
  exit 1
fi
KEEPER_VALUE=$(ssm_value "${KEEPER_PARAM}")
if [ "${KEEPER_VALUE}" != "keeper-phase-a" ]; then
  echo "FAIL: KeeperParam Value is '${KEEPER_VALUE}', expected 'keeper-phase-a' (Fn::If a branch)" >&2
  exit 1
fi
echo "    OK: KeeperParam PRESENT with phase-a Fn::If value"

WORK_QUEUE_URL=$(queue_url "${WORK_QUEUE_NAME}")
if [ -z "${WORK_QUEUE_URL}" ]; then
  echo "FAIL: WorkQueue '${WORK_QUEUE_NAME}' not found after phase-a deploy" >&2
  exit 1
fi
RP=$(work_queue_redrive_policy)
if [ -z "${RP}" ] || [ "${RP}" = "None" ]; then
  echo "FAIL: WorkQueue RedrivePolicy is empty in phase a, expected the Fn::If block to be SET" >&2
  exit 1
fi
RP_MAX=$(echo "${RP}" | jq -r '.maxReceiveCount // empty' 2>/dev/null)
if [ "${RP_MAX}" != "3" ]; then
  echo "FAIL: WorkQueue RedrivePolicy.maxReceiveCount is '${RP_MAX}', expected '3'" >&2
  exit 1
fi
echo "    OK: WorkQueue RedrivePolicy SET in phase a (maxReceiveCount=3)"

KEYS=$(state_output_keys)
if ! grep -qx "MoverParamName" <<<"${KEYS}"; then
  echo "FAIL: MoverParamName output is ABSENT from cdkd state outputs but should exist in phase a" >&2
  echo "      state output keys were: ${KEYS}" >&2
  exit 1
fi
echo "    OK: condition-gated output MoverParamName PRESENT in cdkd state (phase a)"

echo ""
echo "==> Phase B: redeploy with -c phase=b (conditions flip)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  -c phase=b \
  --yes

if ssm_exists "${MOVER_PARAM}"; then
  echo "FAIL: MoverParam '${MOVER_PARAM}' STILL EXISTS but should be DELETED in phase b (#840-class)" >&2
  exit 1
fi
echo "    OK: MoverParam DELETED in phase b (Condition flipped true -> false)"

if ssm_exists "${REF_HOLDER_PARAM}"; then
  echo "FAIL: RefHolderParam '${REF_HOLDER_PARAM}' STILL EXISTS but should be DELETED in phase b" >&2
  exit 1
fi
echo "    OK: RefHolderParam DELETED in phase b; no dangling-Ref crash on the deploy"

if ! ssm_exists "${APPEAR_PARAM}"; then
  echo "FAIL: AppearParam '${APPEAR_PARAM}' is ABSENT but should be CREATED in phase b (absent -> present)" >&2
  exit 1
fi
APPEAR_VALUE=$(ssm_value "${APPEAR_PARAM}")
if [ "${APPEAR_VALUE}" != "appears-in-phase-b" ]; then
  echo "FAIL: AppearParam Value is '${APPEAR_VALUE}', expected 'appears-in-phase-b'" >&2
  exit 1
fi
echo "    OK: AppearParam CREATED in phase b (absent -> present)"

if ! ssm_exists "${KEEPER_PARAM}"; then
  echo "FAIL: KeeperParam '${KEEPER_PARAM}' is ABSENT in phase b but DependsOn-target pruning must not remove it" >&2
  exit 1
fi
KEEPER_VALUE=$(ssm_value "${KEEPER_PARAM}")
if [ "${KEEPER_VALUE}" != "keeper-phase-b" ]; then
  echo "FAIL: KeeperParam Value is '${KEEPER_VALUE}', expected 'keeper-phase-b' (Fn::If b branch; in-place update)" >&2
  exit 1
fi
echo "    OK: KeeperParam still up + UPDATED to phase-b value (dangling DependsOn dropped)"

WORK_QUEUE_URL=$(queue_url "${WORK_QUEUE_NAME}")
if [ -z "${WORK_QUEUE_URL}" ]; then
  echo "FAIL: WorkQueue '${WORK_QUEUE_NAME}' not found after phase-b deploy (it must NOT be replaced/removed)" >&2
  exit 1
fi
RP=$(work_queue_redrive_policy)
if [ -n "${RP}" ] && [ "${RP}" != "None" ]; then
  echo "FAIL: WorkQueue RedrivePolicy is '${RP}', expected GONE in phase b (Fn::If -> AWS::NoValue on UPDATE)" >&2
  exit 1
fi
echo "    OK: WorkQueue RedrivePolicy nested block REMOVED in place in phase b"

KEYS=$(state_output_keys)
if grep -qx "MoverParamName" <<<"${KEYS}"; then
  echo "FAIL: MoverParamName output STILL in cdkd state outputs but should be absent in phase b" >&2
  echo "      state output keys were: ${KEYS}" >&2
  exit 1
fi
echo "    OK: condition-gated output MoverParamName ABSENT in cdkd state (phase b)"

echo ""
echo "==> Phase C: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if ssm_exists "${KEEPER_PARAM}"; then
  echo "FAIL: KeeperParam still exists after destroy" >&2
  exit 1
fi
if ssm_exists "${APPEAR_PARAM}"; then
  echo "FAIL: AppearParam still exists after destroy" >&2
  exit 1
fi
assert_gone "WorkQueue '${WORK_QUEUE_NAME}' still exists after destroy" aws sqs get-queue-url --queue-name "${WORK_QUEUE_NAME}" --region "${REGION}"
assert_gone "DeadLetterQueue '${DLQ_NAME}' still exists after destroy" aws sqs get-queue-url --queue-name "${DLQ_NAME}" --region "${REGION}"
echo "    OK: all AWS resources gone after destroy"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> conditions-update-2 test passed (All 14 assertions passed)"
