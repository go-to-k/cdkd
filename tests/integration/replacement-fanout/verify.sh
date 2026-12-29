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

STACK="CdkdReplacementFanoutExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
    rc=$?
  else
    rc=0
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${rc}" = "0" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/deployments/" --recursive >/dev/null 2>&1 || true
  fi
  # A deploy that died mid-replacement may leave a topic state does not record, so delete both
  # names directly.
  cleanup_acct="$(aws sts get-caller-identity --query Account --output text 2>/dev/null || true)"
  if [ -n "${cleanup_acct}" ] && [ "${cleanup_acct}" != "None" ]; then
    for sfx in a b; do
      topic_arn="arn:aws:sns:${REGION}:${cleanup_acct}:cdkd-replacement-fanout-${REGION}-${sfx}"
      aws sns delete-topic --topic-arn "${topic_arn}" --region "${REGION}" >/dev/null 2>&1 || true
    done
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

echo "==> Phase a: deploy with the local binary (-c phase=a)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  -c phase=a \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after phase-a deploy" >&2
  exit 1
fi

TOPIC_ARN_A=$(echo "${STATE}" | jq -r '.outputs.BaseTopicArn // empty')
DEP_COUNT=$(echo "${STATE}" | jq -r '.outputs.DependentCount // empty')
if [ -z "${TOPIC_ARN_A}" ] || [ -z "${DEP_COUNT}" ]; then
  echo "FAIL: BaseTopicArn / DependentCount missing from state after phase-a deploy" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
echo "    captured: baseTopicArn(phase a)=${TOPIC_ARN_A} dependents=${DEP_COUNT}"

case "${TOPIC_ARN_A}" in
  *cdkd-replacement-fanout-${REGION}-a) ;;
  *) echo "FAIL: phase-a topic ARN '${TOPIC_ARN_A}' does not end with the expected '-a' suffix" >&2; exit 1 ;;
esac
if ! aws sns get-topic-attributes --topic-arn "${TOPIC_ARN_A}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: phase-a base topic '${TOPIC_ARN_A}' does not exist on AWS after deploy" >&2
  exit 1
fi
echo "    OK (baseline): base topic exists (phase a)"

DEP_NAMES=()
for i in $(seq 0 $((DEP_COUNT - 1))); do
  pname=$(echo "${STATE}" | jq -r ".outputs.Dependent${i}Name // empty")
  if [ -z "${pname}" ]; then
    echo "FAIL: state output Dependent${i}Name is missing after phase-a deploy" >&2
    exit 1
  fi
  DEP_NAMES+=("${pname}")
  val=$(aws ssm get-parameter --name "${pname}" --region "${REGION}" --output json 2>/dev/null | jq -r '.Parameter.Value // empty')
  if [ -z "${val}" ]; then
    echo "FAIL: dependent ${i} parameter '${pname}' has no Value on AWS after phase-a deploy" >&2
    exit 1
  fi
  case "${val}" in
    "arn=${TOPIC_ARN_A}|idx=${i}") ;;
    *) echo "FAIL: dependent ${i} ('${pname}') phase-a Value '${val}' does not match the expected 'arn=${TOPIC_ARN_A}|idx=${i}'" >&2; exit 1 ;;
  esac
done
echo "    OK (baseline): all ${DEP_COUNT} dependents embed the phase-a topic ARN"

POLICY_A=$(aws sns get-topic-attributes --topic-arn "${TOPIC_ARN_A}" --region "${REGION}" --output json 2>/dev/null \
  | jq -r '.Attributes.Policy // empty')
if [ -z "${POLICY_A}" ]; then
  echo "FAIL: phase-a base topic has no Policy attribute after deploy (TopicPolicy did not attach)" >&2
  exit 1
fi
HAS_A_IN_POLICY=$(echo "${POLICY_A}" | jq -r --arg arn "${TOPIC_ARN_A}" '[.. | strings] | any(. == $arn or (. | contains($arn)))')
if [ "${HAS_A_IN_POLICY}" != "true" ]; then
  echo "FAIL: phase-a TopicPolicy does not reference the phase-a topic ARN '${TOPIC_ARN_A}'" >&2
  echo "${POLICY_A}" | jq '.'
  exit 1
fi
echo "    OK (baseline): TopicPolicy references the phase-a topic ARN"

echo "==> Phase b preview: cdkd diff -c phase=b"
DIFF_OUT=$(node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  -c phase=b 2>&1 | sed 's/\x1b\[[0-9;]*m//g')
OWN_BLOCK=$(printf '%s\n' "${DIFF_OUT}" | awk '/\[~\] OwnChangeDependent/{f=1; print; next} f && /\[[-+~]\]/{f=0} f')
if ! grep -qF -- '- Value:' <<<"${OWN_BLOCK}"; then
  echo "FAIL: cdkd diff printed no OwnChangeDependent Value row; got:" >&2
  printf '%s\n' "${DIFF_OUT}" >&2
  exit 1
fi
if ! grep -qF '[reads a resource this deploy changes]' <<<"${OWN_BLOCK}"; then
  echo "FAIL: OwnChangeDependent's Value row lacks '[reads a resource this deploy changes]':" >&2
  printf '%s\n' "${OWN_BLOCK}" >&2
  exit 1
fi
OWN_NEW=$(grep -F 'new:' <<<"${OWN_BLOCK}" || true)
if [ -z "${OWN_NEW}" ] || grep -qF "${TOPIC_ARN_A}" <<<"${OWN_NEW}" || ! grep -qF '(known after deploy)' <<<"${OWN_NEW}"; then
  echo "FAIL: OwnChangeDependent's new side must be the template value (known after deploy), not the phase-a ARN; got: ${OWN_NEW}" >&2
  exit 1
fi
echo "    OwnChangeDependent preview: template value, known after deploy (no stale phase-a ARN)"
OBJ_BLOCK=$(printf '%s\n' "${DIFF_OUT}" | awk '/\[~\] OwnChangeObjectDependent/{f=1; print; next} f && /\[[-+~]\]/{f=0} f')
if ! grep -qF -- '- EventPattern: [reads a resource this deploy changes]' <<<"${OBJ_BLOCK}"; then
  echo "FAIL: cdkd diff printed no OwnChangeObjectDependent EventPattern row with '[reads a resource this deploy changes]'; got:" >&2
  printf '%s\n' "${DIFF_OUT}" >&2
  exit 1
fi
OBJ_OLD=$(printf '%s\n' "${OBJ_BLOCK}" | awk '/ old: /{f=1} / new: /{f=0} f')
if ! grep -qF "${TOPIC_ARN_A}" <<<"${OBJ_OLD}" || ! grep -qF '"phase"' <<<"${OBJ_OLD}"; then
  echo "FAIL: OwnChangeObjectDependent's old side must keep the recorded arn (${TOPIC_ARN_A}) beside phase; got:" >&2
  printf '%s\n' "${OBJ_BLOCK}" >&2
  exit 1
fi
echo "    OwnChangeObjectDependent preview: old side keeps the recorded topic ARN"
OUT_BLOCK=$(printf '%s\n' "${DIFF_OUT}" | awk '/\[~\] BaseTopicArn/{f=1; print; next} f && /\[[-+~]\]/{f=0} f')
if ! grep -qF "${TOPIC_ARN_A}" <<<"$(grep -F 'old:' <<<"${OUT_BLOCK}")" ||
  ! grep -qF 'new: (known after deploy)' <<<"${OUT_BLOCK}"; then
  echo "FAIL: the BaseTopicArn output reads the replaced topic, so its row must go from ${TOPIC_ARN_A} to (known after deploy); got:" >&2
  printf '%s\n' "${DIFF_OUT}" >&2
  exit 1
fi
OUT_JSON=$(node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  -c phase=b --json 2>/dev/null) || { echo "FAIL: cdkd diff --json exited non-zero" >&2; exit 1; }
if ! jq -e '[.[].outputChanges[] | select(.name == "BaseTopicArn" and .changeType == "MODIFY" and .newValueKnownAfterDeploy == true and (has("newValue") | not))] | length == 1' <<<"${OUT_JSON}" >/dev/null; then
  echo "FAIL: diff --json must carry BaseTopicArn with newValueKnownAfterDeploy and no newValue; got:" >&2
  jq '[.[].outputChanges]' <<<"${OUT_JSON}" >&2
  exit 1
fi
echo "    BaseTopicArn output preview: known after deploy, in text and --json"

echo "==> Phase b: redeploy with -c phase=b (forces base topic replacement)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  -c phase=b --force-stateful-recreation \
  --yes

STATE_B=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE_B}" ]; then
  echo "FAIL: no state file after the phase-b deploy" >&2
  exit 1
fi

TOPIC_ARN_B=$(echo "${STATE_B}" | jq -r '.outputs.BaseTopicArn // empty')
if [ -z "${TOPIC_ARN_B}" ]; then
  echo "FAIL: BaseTopicArn missing from state after phase-b deploy" >&2
  exit 1
fi

if [ "${TOPIC_ARN_B}" = "${TOPIC_ARN_A}" ]; then
  echo "FAIL: base topic ARN is still '${TOPIC_ARN_A}' after a TopicName change — expected a REPLACEMENT (new ARN)" >&2
  exit 1
fi
case "${TOPIC_ARN_B}" in
  *cdkd-replacement-fanout-${REGION}-b) ;;
  *) echo "FAIL: new base topic ARN '${TOPIC_ARN_B}' does not end with the expected '-b' suffix" >&2; exit 1 ;;
esac
if ! aws sns get-topic-attributes --topic-arn "${TOPIC_ARN_B}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: new base topic '${TOPIC_ARN_B}' does not exist on AWS after replacement" >&2
  exit 1
fi
assert_gone "old base topic '${TOPIC_ARN_A}' still exists after replacement — old physical resource was not cleaned up" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN_A}" --region "${REGION}"
echo "    OK (replacement): base topic ARN CHANGED ${TOPIC_ARN_A} -> ${TOPIC_ARN_B}, old gone, new present"

STALE_DEPENDENTS=()
for i in $(seq 0 $((DEP_COUNT - 1))); do
  pname="${DEP_NAMES[$i]}"
  pname_after=$(echo "${STATE_B}" | jq -r ".outputs.Dependent${i}Name // empty")
  if [ "${pname_after}" != "${pname}" ]; then
    echo "FAIL: dependent ${i} physical id changed ('${pname}' -> '${pname_after}') — expected an in-place Value update, not a replacement" >&2
    exit 1
  fi
  val=$(aws ssm get-parameter --name "${pname}" --region "${REGION}" --output json 2>/dev/null | jq -r '.Parameter.Value // empty')
  if [ -z "${val}" ]; then
    echo "FAIL: dependent ${i} parameter '${pname}' has no Value on AWS after phase-b deploy" >&2
    exit 1
  fi
  expected="arn=${TOPIC_ARN_B}|idx=${i}"
  if [ "${val}" != "${expected}" ]; then
    case "${val}" in
      "arn=${TOPIC_ARN_A}|idx=${i}")
        echo "FAIL (#807 fan-out gap): dependent ${i} ('${pname}') STILL points at the STALE phase-a ARN '${TOPIC_ARN_A}' — replacement was NOT propagated to this dependent" >&2
        STALE_DEPENDENTS+=("${i}")
        ;;
      *)
        echo "FAIL: dependent ${i} ('${pname}') Value '${val}' does not match the expected '${expected}'" >&2
        STALE_DEPENDENTS+=("${i}")
        ;;
    esac
  fi
done
if [ "${#STALE_DEPENDENTS[@]}" -ne 0 ]; then
  echo "FAIL: ${#STALE_DEPENDENTS[@]} of ${DEP_COUNT} dependents did NOT pick up the new base ARN (indices: ${STALE_DEPENDENTS[*]}) — #807 replacement propagation does not fully fan out" >&2
  exit 1
fi
echo "    OK (fan-out): all ${DEP_COUNT} dependents re-resolved to the NEW base ARN ${TOPIC_ARN_B}"

OWN_NAME=$(echo "${STATE_B}" | jq -r '.outputs.OwnChangeDependentName // empty')
if [ -z "${OWN_NAME}" ]; then
  echo "FAIL: no OwnChangeDependentName output in the phase-b state" >&2
  exit 1
fi
OWN_VAL=$(aws ssm get-parameter --name "${OWN_NAME}" --region "${REGION}" --output json | jq -r '.Parameter.Value // empty')
if [ "${OWN_VAL}" != "arn=${TOPIC_ARN_B}|phase=b" ]; then
  echo "FAIL: OwnChangeDependent ('${OWN_NAME}') Value '${OWN_VAL}' != 'arn=${TOPIC_ARN_B}|phase=b'" >&2
  exit 1
fi
echo "    OwnChangeDependent deployed with the phase-b topic ARN"

POLICY_B=$(aws sns get-topic-attributes --topic-arn "${TOPIC_ARN_B}" --region "${REGION}" --output json 2>/dev/null \
  | jq -r '.Attributes.Policy // empty')
if [ -z "${POLICY_B}" ]; then
  echo "FAIL: new base topic has no Policy attribute after phase-b deploy (TopicPolicy did not re-attach)" >&2
  exit 1
fi
HAS_B_IN_POLICY=$(echo "${POLICY_B}" | jq -r --arg arn "${TOPIC_ARN_B}" '[.. | strings] | any(. == $arn or (. | contains($arn)))')
if [ "${HAS_B_IN_POLICY}" != "true" ]; then
  echo "FAIL: phase-b TopicPolicy does not reference the new topic ARN '${TOPIC_ARN_B}'" >&2
  echo "${POLICY_B}" | jq '.'
  exit 1
fi
HAS_STALE_IN_POLICY=$(echo "${POLICY_B}" | jq -r --arg arn "${TOPIC_ARN_A}" '[.. | strings] | any(. == $arn or (. | contains($arn)))')
if [ "${HAS_STALE_IN_POLICY}" = "true" ]; then
  echo "FAIL (#807 fan-out gap): phase-b TopicPolicy STILL references the stale phase-a ARN '${TOPIC_ARN_A}'" >&2
  echo "${POLICY_B}" | jq '.'
  exit 1
fi
echo "    OK (extra dependent): TopicPolicy re-points at the new topic ARN, stale ARN gone"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

assert_gone "base topic '${TOPIC_ARN_B}' still exists after destroy (orphan)" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN_B}" --region "${REGION}"
echo "    OK: base topic is gone after destroy"

ORPHAN_PARAMS=()
for i in $(seq 0 $((DEP_COUNT - 1))); do
  pname="${DEP_NAMES[$i]}"
  if ! gone_probe aws ssm get-parameter --name "${pname}" --region "${REGION}"; then
    echo "FAIL: dependent ${i} parameter '${pname}' still exists after destroy (orphan)" >&2
    ORPHAN_PARAMS+=("${i}")
  fi
done
if [ "${#ORPHAN_PARAMS[@]}" -ne 0 ]; then
  echo "FAIL: ${#ORPHAN_PARAMS[@]} dependent parameter(s) orphaned after destroy (indices: ${ORPHAN_PARAMS[*]})" >&2
  exit 1
fi
echo "    OK: all ${DEP_COUNT} dependent parameters are gone after destroy"
assert_gone "OwnChangeDependent parameter '${OWN_NAME}' still exists after destroy (orphan)" aws ssm get-parameter --name "${OWN_NAME}" --region "${REGION}"
echo "    OK: OwnChangeDependent is gone after destroy"

echo ""
echo "==> replacement-fanout test passed (base SNS topic replacement propagated to all ${DEP_COUNT} SSM-parameter dependents + the TopicPolicy + clean destroy)"
echo "[verify] PASS"
