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

. ../revert-identity.sh
REVERT_DIR=""

STACK="CdkdSnsSubscriptionFilterExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TOPIC_NAME="cdkd-sns-filter-topic"
QUEUE_NAME="cdkd-sns-filter-queue"
POLICY_QUEUE_A="cdkd-sns-filter-policy-a"
POLICY_QUEUE_B="cdkd-sns-filter-policy-b"
OVERLAP_QUEUE_C="cdkd-sns-filter-overlap-c"
OVERLAP_QUEUE_D="cdkd-sns-filter-overlap-d"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

REVERT_LOG=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${REVERT_LOG:-}"
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  ARN="$(aws sns list-topics --region "${REGION}" \
    --query "Topics[?ends_with(TopicArn, ':${TOPIC_NAME}')].TopicArn | [0]" --output text 2>/dev/null)"
  if [ -n "${ARN}" ] && [ "${ARN}" != "None" ]; then
    aws sns delete-topic --topic-arn "${ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  # The stack RETAINS the policy queues, so this is their only teardown, on the success path too.
  for QNAME in "${QUEUE_NAME}" "${POLICY_QUEUE_A}" "${POLICY_QUEUE_B}" "${OVERLAP_QUEUE_C}" "${OVERLAP_QUEUE_D}"; do
    QURL="$(aws sqs get-queue-url --queue-name "${QNAME}" --region "${REGION}" \
      --query QueueUrl --output text 2>/dev/null)"
    if [ -n "${QURL}" ] && [ "${QURL}" != "None" ]; then
      aws sqs delete-queue --queue-url "${QURL}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  rm -rf "${REVERT_DIR:-}"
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

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

TOPIC_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -r '.outputs.TopicArn')"
if [ -z "${TOPIC_ARN}" ] || [ "${TOPIC_ARN}" = "null" ]; then
  echo "FAIL: could not resolve TopicArn output after deploy" >&2
  exit 1
fi

SUB_ARN="$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
  --query "Subscriptions[?Protocol=='sqs'].SubscriptionArn | [0]" --output text)"
if [ -z "${SUB_ARN}" ] || [ "${SUB_ARN}" = "None" ]; then
  echo "FAIL: topic ${TOPIC_ARN} has no sqs subscription after deploy" >&2
  exit 1
fi
echo "    Resolved subscription: ${SUB_ARN}"

FP_RAW="$(aws sns get-subscription-attributes --subscription-arn "${SUB_ARN}" --region "${REGION}" \
  --query 'Attributes.FilterPolicy' --output text)"
if [ -z "${FP_RAW}" ] || [ "${FP_RAW}" = "None" ]; then
  echo "FAIL: subscription has no FilterPolicy attribute on AWS" >&2
  exit 1
fi
COLOR="$(echo "${FP_RAW}" | jq -c '.color')"
WEIGHT="$(echo "${FP_RAW}" | jq -c '.weight')"
if [ "${COLOR}" != '["red","green"]' ]; then
  echo "FAIL: FilterPolicy.color is '${COLOR}', expected '[\"red\",\"green\"]'" >&2
  echo "      raw FilterPolicy: ${FP_RAW}" >&2
  exit 1
fi
if [ "${WEIGHT}" != '[{"numeric":[">",10]}]' ]; then
  echo "FAIL: FilterPolicy.weight is '${WEIGHT}', expected '[{\"numeric\":[\">\",10]}]'" >&2
  echo "      raw FilterPolicy: ${FP_RAW}" >&2
  exit 1
fi
echo "    OK: FilterPolicy {color allowlist, weight numeric>10} reached AWS intact"

POLICY_QUEUE_A_URL="$(aws sqs get-queue-url --queue-name "${POLICY_QUEUE_A}" --region "${REGION}" \
  --query QueueUrl --output text)"
POLICY_QUEUE_B_URL="$(aws sqs get-queue-url --queue-name "${POLICY_QUEUE_B}" --region "${REGION}" \
  --query QueueUrl --output text)"

queue_policy() { # usage: queue_policy <queue-url>
  aws sqs get-queue-attributes --queue-url "$1" --region "${REGION}" \
    --attribute-names Policy --query 'Attributes.Policy' --output text
}
policy_has_sid() { # usage: policy_has_sid <policy-json> <sid>
  [ "$(printf '%s' "$1" | jq -r --arg sid "$2" '[.Statement[]?.Sid] | index($sid) != null' 2>/dev/null)" = "true" ]
}
# SQS attribute changes take up to 60s to propagate, so assertions poll; a probe error fails at
# once.
assert_policy_held() { # usage: assert_policy_held <label> <queue-url> <phase> [sid]
  local policy i
  for i in $(seq 1 18); do
    policy="$(queue_policy "$2")"
    if policy_has_sid "${policy}" "${4:-TopicSend}"; then return 0; fi
    sleep 5
  done
  echo "FAIL: ${3}: queue ${1} does not carry the ${4:-TopicSend} policy (Policy: ${policy})" >&2
  exit 1
}
assert_policy_held_steadily() { # usage: assert_policy_held_steadily <label> <queue-url> <phase> [sid]
  local policy i
  for i in 1 2 3; do
    policy="$(queue_policy "$2")"
    if ! policy_has_sid "${policy}" "${4:-TopicSend}"; then
      echo "FAIL: ${3}: queue ${1} does not carry the ${4:-TopicSend} policy on read ${i} (Policy: ${policy})" >&2
      exit 1
    fi
    sleep 5
  done
}
assert_policy_cleared() { # usage: assert_policy_cleared <label> <queue-url> <phase>
  local policy i
  for i in $(seq 1 18); do
    policy="$(queue_policy "$2")"
    if [ "${policy}" = "None" ] || [ -z "${policy}" ]; then return 0; fi
    sleep 5
  done
  echo "FAIL: ${3}: queue ${1} still carries a policy (Policy: ${policy})" >&2
  exit 1
}

assert_policy_held A "${POLICY_QUEUE_A_URL}" "after deploy"
assert_policy_held B "${POLICY_QUEUE_B_URL}" "after deploy"
echo "    OK: the two-queue QueuePolicy reached both queues"

RECORDED_POLICY="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -S '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::SQS::QueuePolicy" and (.key | startswith("MultiQueuePolicy")))
  | .value.properties.PolicyDocument][0]')"
LIVE_POLICY="$(queue_policy "${POLICY_QUEUE_A_URL}" | jq -S .)"
if [ -z "${RECORDED_POLICY}" ] || [ "${RECORDED_POLICY}" = "null" ]; then
  echo "FAIL: no MultiQueuePolicy PolicyDocument recorded in ${STATE_KEY}" >&2
  exit 1
fi
if [ "${LIVE_POLICY}" != "${RECORDED_POLICY}" ]; then
  echo "FAIL: queue A's live Policy differs from the recorded PolicyDocument" >&2
  echo "      live:     ${LIVE_POLICY}" >&2
  echo "      recorded: ${RECORDED_POLICY}" >&2
  exit 1
fi
echo "    OK: queue A's live Policy equals the recorded PolicyDocument (jq -S)"

echo "==> Phase 1b: shrink the QueuePolicy to queue A (CDKD_TEST_UPDATE=shrink)"
CDKD_TEST_UPDATE=shrink node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_policy_cleared B "${POLICY_QUEUE_B_URL}" "after shrink (the update must clear a dropped queue)"
# Read A only after B's clear has propagated, so a stale read cannot hide A being wrongly cleared.
assert_policy_held_steadily A "${POLICY_QUEUE_A_URL}" "after shrink"
echo "    OK: shrink cleared the dropped queue B and kept queue A"

echo "==> Phase 1c: grow the QueuePolicy back to both queues"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_policy_held A "${POLICY_QUEUE_A_URL}" "after grow"
assert_policy_held B "${POLICY_QUEUE_B_URL}" "after grow (the update must apply to an added queue)"
echo "    OK: grow re-applied the policy to queue B"

OVERLAP_QUEUE_C_URL="$(aws sqs get-queue-url --queue-name "${OVERLAP_QUEUE_C}" --region "${REGION}" \
  --query QueueUrl --output text)"
OVERLAP_QUEUE_D_URL="$(aws sqs get-queue-url --queue-name "${OVERLAP_QUEUE_D}" --region "${REGION}" \
  --query QueueUrl --output text)"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"

assert_overlap_failed() { # usage: assert_overlap_failed <deploy-rc> <label>
  local journal journaled
  if [ "${1}" -eq 0 ]; then
    echo "FAIL: ${2}: the deploy succeeded; OverlapFailPolicy names a queue that does not exist" >&2
    exit 1
  fi
  assert_policy_held C "${OVERLAP_QUEUE_C_URL}" "${2}" OverlapFail
  assert_policy_held D "${OVERLAP_QUEUE_D_URL}" "${2}" OverlapFail
  if ! journal="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - 2>&1)"; then
    echo "FAIL: ${2}: no rollback journal to read at ${JOURNAL_KEY}: ${journal}" >&2
    exit 1
  fi
  journaled="$(printf '%s' "${journal}" | jq -r '[.segments[].failedOperations[]?
    | select(.logicalId | startswith("OverlapFailPolicy"))
    | select(.physicalIdRecoveredFromError == true) | .physicalId][0]')"
  if [ "${journaled}" != "${OVERLAP_QUEUE_C_URL},${OVERLAP_QUEUE_D_URL}" ]; then
    echo "FAIL: ${2}: the journal does not hold OverlapFailPolicy, proven, under C,D (got: ${journaled})" >&2
    exit 1
  fi
  echo "    OK: ${2}: OverlapFailPolicy wrote C and D and is journaled under C,D"
}

note_raw_principal() { # usage: note_raw_principal <label>
  local live stored
  live="$(queue_policy "${OVERLAP_QUEUE_C_URL}")" || {
    echo "FAIL: ${1}: could not read queue C's policy" >&2
    exit 1
  }
  stored="$(printf '%s' "${live}" | jq -c '[.Statement[]? | select(.Sid == "RawAccount") | .Principal.AWS][0]')"
  echo "    NOTE: ${1}: SQS stored the RawAccount principal (written as \"${ACCOUNT_ID}\") as ${stored}"
}

echo "==> Phase 1d (a): the failed create, then a QueuePolicy over C (the success settle)"
set +e
CDKD_TEST_UPDATE=overlapfail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback
RC=$?
set -e
assert_overlap_failed "${RC}" "(a) after the failed deploy"
note_raw_principal "(a) after the failed deploy"
set +e
CDKD_TEST_UPDATE=overlapown node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
RC=$?
set -e
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: (a) the overlapown deploy exited ${RC}; expected 0 (D cleared, the record's policy on C kept)" >&2
  exit 1
fi
assert_policy_cleared D "${OVERLAP_QUEUE_D_URL}" "(a) after the overlapown deploy (the failed create's queue)"
assert_policy_held C "${OVERLAP_QUEUE_C_URL}" "(a) after the overlapown deploy (the record's policy)" OverlapOwn
assert_policy_held_steadily C "${OVERLAP_QUEUE_C_URL}" "(a) after the overlapown deploy (the record's policy)" OverlapOwn
assert_gone "(a) the journal ${JOURNAL_KEY} still exists after the successful overlapown deploy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "    OK: (a) the settle cleared D and left the record's policy on C"

echo "==> Phase 1d (b): the failed create over the record's C, D rewritten outside cdkd, then cdkd rollback --revert-failed"
set +e
CDKD_TEST_UPDATE=overlapown,overlapfail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback
RC=$?
set -e
assert_overlap_failed "${RC}" "(b) after the failed deploy"
OUTSIDE_POLICY="$(jq -cn --arg q "$(aws sqs get-queue-attributes --queue-url "${OVERLAP_QUEUE_D_URL}" \
  --region "${REGION}" --attribute-names QueueArn --query Attributes.QueueArn --output text)" \
  '{Version: "2012-10-17", Statement: [{Sid: "OutsideWriter", Effect: "Deny", Principal: "*", Action: "sqs:SendMessage", Resource: $q}]}')"
aws sqs set-queue-attributes --queue-url "${OVERLAP_QUEUE_D_URL}" --region "${REGION}" \
  --attributes "$(jq -cn --arg p "${OUTSIDE_POLICY}" '{Policy: $p}')"
assert_policy_held D "${OVERLAP_QUEUE_D_URL}" "(b) after the outside write" OutsideWriter
set +e
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force --revert-failed
RC=$?
set -e
if [ "${RC}" -ne 2 ]; then
  echo "FAIL: (b) cdkd rollback exited ${RC}; expected 2 (D left in place, warned)" >&2
  exit 1
fi
assert_policy_held C "${OVERLAP_QUEUE_C_URL}" "(b) after cdkd rollback (put back to the record's policy)" OverlapOwn
assert_policy_held_steadily C "${OVERLAP_QUEUE_C_URL}" "(b) after cdkd rollback (put back to the record's policy)" OverlapOwn
assert_policy_held_steadily D "${OVERLAP_QUEUE_D_URL}" "(b) after cdkd rollback (the outside write)" OutsideWriter
assert_gone "(b) the journal ${JOURNAL_KEY} still exists after cdkd rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "    OK: (b) the rollback put the record's policy back on C and left the outside write on D"

echo "==> Phase 1d: rewrite C through the OverlapOwn record (overlapownv2)"
CDKD_TEST_UPDATE=overlapown,overlapownv2 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_policy_held C "${OVERLAP_QUEUE_C_URL}" "after the overlapownv2 deploy" OverlapOwnV2
echo "    OK: the OverlapOwn record wrote C again"

echo "==> Phase 1e: drift --revert refuses to replace the subscription"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
SUB_LID="$(jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::SNS::Subscription") | .key] | if length == 1 then .[0] else empty end' <<<"${STATE_JSON}")"
[ -n "${SUB_LID}" ] || { echo "FAIL: premise: expected exactly one AWS::SNS::Subscription record" >&2; exit 1; }
REC_SUB_ARN="$(jq -r --arg l "${SUB_LID}" '.resources[$l].physicalId' <<<"${STATE_JSON}")"
[ "${REC_SUB_ARN}" = "${SUB_ARN}" ] || { echo "FAIL: premise: the record names ${REC_SUB_ARN}, AWS has ${SUB_ARN}" >&2; exit 1; }
REC_SCOPE="$(jq -r --arg l "${SUB_LID}" '.resources[$l].observedProperties.FilterPolicyScope // empty' <<<"${STATE_JSON}")"
[ "${REC_SCOPE}" = "MessageAttributes" ] || { echo "FAIL: premise: the baseline's FilterPolicyScope is '${REC_SCOPE}', expected MessageAttributes; the arm would not reach the replace branch" >&2; exit 1; }
aws sns set-subscription-attributes --subscription-arn "${SUB_ARN}" --region "${REGION}" \
  --attribute-name FilterPolicyScope --attribute-value MessageBody
aws sns set-subscription-attributes --subscription-arn "${SUB_ARN}" --region "${REGION}" \
  --attribute-name FilterPolicy --attribute-value '{"color":["blue"]}'
REVERT_DIR="$(mktemp -d)"
REVERT_LOG="$(mktemp)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${REVERT_LOG}" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/    | /' "${REVERT_LOG}"
[ "${DRIFT_RC}" = "1" ] || { rm -f "${REVERT_LOG}"; echo "FAIL: premise: cdkd drift exited ${DRIFT_RC} after the out-of-band change, want 1" >&2; exit 1; }
# Match `FilterPolicy` as a whole key: it is a prefix of `FilterPolicyScope`.
for needle in "${SUB_LID}" 'FilterPolicyScope' 'FilterPolicy([^S]|$)'; do
  grep -qE -- "${needle}" "${REVERT_LOG}" || { rm -f "${REVERT_LOG}"; echo "FAIL: premise: the drift report does not name ${needle}" >&2; exit 1; }
done
revert_identity_snapshot "${REVERT_DIR}/revert-ids-1-before" "${STACK}" "${SUB_LID}" || { rm -f "${REVERT_LOG}"; exit 1; }
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert -y >"${REVERT_LOG}" 2>&1
REVERT_RC=$?
set -e
sed 's/^/    | /' "${REVERT_LOG}"
revert_identity_verify "${REVERT_DIR}/revert-ids-1-before" "${REVERT_DIR}/revert-ids-1-after" 1 "${REVERT_LOG}" expect-refusal || { rm -f "${REVERT_LOG}"; exit 1; }
[ "${REVERT_RC}" = "2" ] || { rm -f "${REVERT_LOG}"; echo "FAIL: cdkd drift --revert exited ${REVERT_RC}, want 2 (the subscription refused)" >&2; exit 1; }
REFUSAL="$(sed 's/\x1b\[[0-9;]*m//g' "${REVERT_LOG}" | grep -F "${SUB_LID} (AWS::SNS::Subscription): could not revert" || true)"
REMEDY_SUMMARY="$(sed 's/\x1b\[[0-9;]*m//g' "${REVERT_LOG}" | grep -F 'resource(s) cannot be reverted in place' || true)"
rm -f "${REVERT_LOG}"
[ -n "${REFUSAL}" ] || { echo "FAIL: the revert printed no 'could not revert' line for ${SUB_LID}" >&2; exit 1; }
grep -q 'a drift revert never replaces a resource' <<<"${REFUSAL}" || { echo "FAIL: the refusal does not say a revert never replaces: ${REFUSAL}" >&2; exit 1; }
REMEDY='re-create it by deploying the stack without it and then with it again (anything that references it has to come out with it), or by destroying and re-deploying the stack (which deletes every resource in the stack, with its data)'
grep -qF "${REMEDY}" <<<"${REFUSAL}" || { echo "FAIL: the refusal does not name the re-create remedy: ${REFUSAL}" >&2; exit 1; }
[ -n "${REMEDY_SUMMARY}" ] || { echo "FAIL: the revert printed no 'cannot be reverted in place' summary line" >&2; exit 1; }
grep -qF "${REMEDY}" <<<"${REMEDY_SUMMARY}" || { echo "FAIL: the summary does not name the re-create remedy: ${REMEDY_SUMMARY}" >&2; exit 1; }
if grep -qF 'cdkd deploy --replace' <<<"${REFUSAL}${REMEDY_SUMMARY}"; then
  echo "FAIL: the revert still names cdkd deploy --replace as the remedy: ${REFUSAL} / ${REMEDY_SUMMARY}" >&2; exit 1
fi
LIVE_SUBS="$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
  --query "Subscriptions[?Protocol=='sqs'].SubscriptionArn" --output text)"
[ "${LIVE_SUBS}" = "${SUB_ARN}" ] || { echo "FAIL: the topic's sqs subscriptions are '${LIVE_SUBS}', expected only ${SUB_ARN} — the revert replaced it" >&2; exit 1; }
LIVE_SCOPE="$(aws sns get-subscription-attributes --subscription-arn "${SUB_ARN}" --region "${REGION}" \
  --query 'Attributes.FilterPolicyScope' --output text)"
[ "${LIVE_SCOPE}" = "MessageBody" ] || { echo "FAIL: FilterPolicyScope is '${LIVE_SCOPE}' after the refused revert, expected the untouched MessageBody" >&2; exit 1; }
REC_AFTER="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "${SUB_LID}" '.resources[$l].physicalId')"
[ "${REC_AFTER}" = "${SUB_ARN}" ] || { echo "FAIL: the record's physical id moved to ${REC_AFTER}" >&2; exit 1; }
echo "    OK: the revert refused, and ${SUB_ARN} is the topic's only subscription, untouched"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

MATCHED_TOPIC="$(aws sns list-topics --region "${REGION}" \
  --query "Topics[?ends_with(TopicArn, ':${TOPIC_NAME}')].TopicArn | [0]" --output text)" || {
  echo "FAIL: could not list SNS topics to verify ${TOPIC_NAME} deletion" >&2
  exit 1
}
if [ "${MATCHED_TOPIC}" != "None" ]; then
  echo "FAIL: topic ${TOPIC_NAME} still exists after destroy" >&2
  exit 1
fi
echo "    OK: topic is gone"

assert_gone "queue ${QUEUE_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
echo "    OK: queue is gone"

assert_policy_cleared A "${POLICY_QUEUE_A_URL}" "after destroy"
assert_policy_cleared B "${POLICY_QUEUE_B_URL}" "after destroy"
echo "    OK: destroy cleared the QueuePolicy from both retained queues"
assert_policy_cleared C "${OVERLAP_QUEUE_C_URL}" "after destroy (the OverlapOwn record)"
echo "    OK: destroy cleared the OverlapOwn policy from queue C"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: cdkd state removed"

echo "[verify] PASS — SNS subscription filterPolicy reached AWS intact, a two-queue QueuePolicy shrank, grew and was cleared from both queues, a failed QueuePolicy was cleared only from the queues still carrying its policy, clean destroy"
