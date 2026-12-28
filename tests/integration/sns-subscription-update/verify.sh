#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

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

STACK="CdkdSnsSubscriptionUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SUB_TYPE="AWS::SNS::Subscription"

TOPIC_NAME="cdkd-sub-update-topic"
QUEUE_NAME="cdkd-sub-update-queue"
DLQ_NAME="cdkd-sub-update-dlq"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

WORKDIR=""

TOPIC_ARN=""
QUEUE_ARN=""

# cleanup also runs before phase 1: anything it removes must be created by a phase or after that
# call.
cleanup() {
  echo "==> Cleanup: deleting topic + queue directly, then dropping the record"
  set +eu
  if [ -n "${TOPIC_ARN}" ]; then
    aws sns delete-topic --region "${REGION}" --topic-arn "${TOPIC_ARN}" >/dev/null 2>&1
  fi
  local qurl qname
  for qname in "${QUEUE_NAME}" "${DLQ_NAME}"; do
    qurl=$(aws sqs get-queue-url --region "${REGION}" --queue-name "${qname}" \
      --query 'QueueUrl' --output text 2>/dev/null)
    if [ -n "${qurl}" ] && [ "${qurl}" != "None" ]; then
      aws sqs delete-queue --region "${REGION}" --queue-url "${qurl}" >/dev/null 2>&1
    fi
  done
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    # `state destroy` cannot clear a malformed subscription physicalId (phase 3 writes one);
    # `state orphan` can.
    node "${LOCAL_DIST}" state orphan "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --force
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  case "${WORKDIR:-}" in
    */cdkd-sub-update.*) rm -rf "${WORKDIR}" ;;
  esac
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

ACCOUNT_ID="$(aws sts get-caller-identity --query 'Account' --output text)"
case "${ACCOUNT_ID}" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;;
  *)
    echo "FAIL: could not resolve a 12-digit account id (got '${ACCOUNT_ID}')" >&2
    exit 1
    ;;
esac
TOPIC_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:${TOPIC_NAME}"
QUEUE_ARN="arn:aws:sqs:${REGION}:${ACCOUNT_ID}:${QUEUE_NAME}"

echo "==> Pre-run cleanup"
cleanup

# Must come after the pre-run `cleanup`, which would delete it.
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-sub-update.XXXXXX")"

sub_count() {
  aws sns list-subscriptions-by-topic --region "${REGION}" --topic-arn "${TOPIC_ARN}" \
    --query 'length(Subscriptions)' --output text
}
sub_arn() {
  aws sns list-subscriptions-by-topic --region "${REGION}" --topic-arn "${TOPIC_ARN}" \
    --query 'Subscriptions[0].SubscriptionArn' --output text
}
sub_endpoint() {
  aws sns list-subscriptions-by-topic --region "${REGION}" --topic-arn "${TOPIC_ARN}" \
    --query 'Subscriptions[0].Endpoint' --output text
}
raw_delivery_of() { # usage: raw_delivery_of <subscriptionArn>
  aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "$1" \
    --query 'Attributes.RawMessageDelivery' --output text
}
filter_policy_of() { # usage: filter_policy_of <subscriptionArn>; compact JSON, or None
  local raw
  raw=$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "$1" \
    --query 'Attributes.FilterPolicy' --output text) || return 1
  if [ "${raw}" = "None" ] || [ -z "${raw}" ]; then
    printf 'None\n'
  else
    printf '%s' "${raw}" | jq -c . || return 1
  fi
}
delivery_retries_of() { # usage: delivery_retries_of <subscriptionArn>; healthyRetryPolicy.numRetries, or None
  local raw
  raw=$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "$1" \
    --query 'Attributes.DeliveryPolicy' --output text) || return 1
  if [ "${raw}" = "None" ] || [ -z "${raw}" ]; then
    printf 'None\n'
  else
    printf '%s' "${raw}" | jq -r '.healthyRetryPolicy.numRetries' || return 1
  fi
}
redrive_target_of() { # usage: redrive_target_of <subscriptionArn>; the DLQ ARN, or None
  local raw
  raw=$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "$1" \
    --query 'Attributes.RedrivePolicy' --output text) || return 1
  if [ "${raw}" = "None" ] || [ -z "${raw}" ]; then
    printf 'None\n'
  else
    printf '%s' "${raw}" | jq -r '.deadLetterTargetArn' || return 1
  fi
}
state_sub_physical_id() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
    | jq -r --arg t "${SUB_TYPE}" \
      '[.resources | to_entries[] | select(.value.resourceType == $t) | .value.physicalId] | first // ""'
}
state_sub_arn_attribute() {
  # Read the `Arn` attribute, not the physicalId: they match, so the physicalId would pass with no
  # attribute recorded.
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
    | jq -r --arg t "${SUB_TYPE}" \
      '[.resources | to_entries[] | select(.value.resourceType == $t) | .value.attributes.Arn] | first // ""'
}
state_output() { # usage: state_output <OutputKey>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
    | jq -r --arg k "$1" '.outputs[$k] // ""'
}
# ListSubscriptionsByTopic lags an Unsubscribe, so poll before calling it a duplicate.
SETTLE_ATTEMPTS=12
SETTLE_SLEEP=5
assert_exactly_one_subscription() { # usage: assert_exactly_one_subscription "<phase>"
  local phase="$1" count attempt=1
  while :; do
    count=$(sub_count)
    [ "${count}" = "1" ] && return 0
    [ "${attempt}" -ge "${SETTLE_ATTEMPTS}" ] && break
    echo "    (${phase}: ${count} subscription(s), still converging — attempt ${attempt}/${SETTLE_ATTEMPTS})"
    attempt=$((attempt + 1))
    sleep "${SETTLE_SLEEP}"
  done

  echo "FAIL: ${phase}: topic ${TOPIC_NAME} settled at ${count} subscription(s), expected exactly 1" >&2
  if [ "${count}" -gt 1 ] 2>/dev/null; then
    echo "    => Still ${count} after $((SETTLE_ATTEMPTS * SETTLE_SLEEP))s of polling, so this is" >&2
    echo "       NOT list-lag: it is a genuine DUPLICATE, and every message published to the" >&2
    echo "       topic is delivered more than once." >&2
  else
    echo "    => Fewer than one: the replacement deleted the old subscription and never" >&2
    echo "       created the new one." >&2
  fi
  aws sns list-subscriptions-by-topic --region "${REGION}" --topic-arn "${TOPIC_ARN}" >&2
  exit 1
}

echo "==> Phase 1: deploy (standalone subscription, RawMessageDelivery=false)"
# `--strict-getatt` is required: without it the Output falls back to the physicalId and passes
# with no attribute.
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --strict-getatt \
  --yes

assert_exactly_one_subscription "phase 1"
SUB_ARN_1=$(sub_arn)
if [ "${SUB_ARN_1}" = "None" ] || [ -z "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 1: no SubscriptionArn on topic ${TOPIC_NAME}" >&2
  exit 1
fi
ENDPOINT_1=$(sub_endpoint)
if [ "${ENDPOINT_1}" != "${QUEUE_ARN}" ]; then
  echo "FAIL: phase 1: subscription endpoint is '${ENDPOINT_1}', expected '${QUEUE_ARN}'" >&2
  exit 1
fi
RAW_1=$(raw_delivery_of "${SUB_ARN_1}")
if [ "${RAW_1}" != "false" ]; then
  echo "FAIL: phase 1: RawMessageDelivery is '${RAW_1}', expected 'false'" >&2
  echo "    => the explicit false was dropped rather than forwarded." >&2
  exit 1
fi
STATE_ARN_1=$(state_sub_arn_attribute)
if [ "${STATE_ARN_1}" != "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 1: state attributes.Arn is '${STATE_ARN_1}', expected '${SUB_ARN_1}'" >&2
  echo "    => the provider did not record the Arn attribute (issue 3329)." >&2
  exit 1
fi
OUT_ARN_1=$(state_output SubscriptionArn)
if [ "${OUT_ARN_1}" != "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 1: Output SubscriptionArn is '${OUT_ARN_1}', expected '${SUB_ARN_1}'" >&2
  echo "    => Fn::GetAtt on the subscription Arn did not resolve to the live ARN." >&2
  exit 1
fi
echo "    OK: one subscription ${SUB_ARN_1} -> ${QUEUE_ARN}, RawMessageDelivery=false"
echo "    OK: state attributes.Arn and Output SubscriptionArn both ${SUB_ARN_1}"

echo "==> Phase 2: RawMessageDelivery false -> true, FilterPolicy a -> b (in place)"
CDKD_TEST_UPDATE=raw-delivery,filter-b node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_exactly_one_subscription "phase 2"
SUB_ARN_2=$(sub_arn)
if [ "${SUB_ARN_2}" != "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 2: SubscriptionArn changed (${SUB_ARN_1} -> ${SUB_ARN_2})" >&2
  echo "    => update() unsubscribed and subscribed again for an attribute edit" >&2
  echo "       CloudFormation applies in place: messages published in between were" >&2
  echo "       lost, and an email / http(s) endpoint would need re-confirming (#4853)." >&2
  exit 1
fi
ENDPOINT_2=$(sub_endpoint)
if [ "${ENDPOINT_2}" != "${QUEUE_ARN}" ]; then
  echo "FAIL: phase 2: subscription endpoint is '${ENDPOINT_2}', expected '${QUEUE_ARN}'" >&2
  exit 1
fi
RAW_2=$(raw_delivery_of "${SUB_ARN_2}")
if [ "${RAW_2}" != "true" ]; then
  echo "FAIL: phase 2: RawMessageDelivery is '${RAW_2}', expected 'true' after the update" >&2
  exit 1
fi
FILTER_2=$(filter_policy_of "${SUB_ARN_2}")
if [ "${FILTER_2}" != '{"kind":["b"]}' ]; then
  echo "FAIL: phase 2: FilterPolicy is '${FILTER_2}', expected {\"kind\":[\"b\"]}" >&2
  exit 1
fi
if [ "$(state_sub_physical_id)" != "${SUB_ARN_1}" ] \
  || [ "$(state_sub_arn_attribute)" != "${SUB_ARN_1}" ] \
  || [ "$(state_output SubscriptionArn)" != "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 2: state physicalId / attributes.Arn / Output SubscriptionArn no longer all ${SUB_ARN_1}" >&2
  exit 1
fi
echo "    OK: ${SUB_ARN_1} kept; RawMessageDelivery=true, FilterPolicy kind=b; state in sync"

echo "==> Phase 2s: policy b -> c with the scope moved to the body, in a deploy that fails (rollback restores b)"
FAIL_LOG_2S="$(mktemp)"
FAIL_RC_2S=0
CDKD_TEST_UPDATE=raw-delivery,filter-b,filter-c,fail-after node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes </dev/null >"${FAIL_LOG_2S}" 2>&1 || FAIL_RC_2S=$?
FAIL_TEXT_2S=$(sed -E $'s/\x1b\\[[0-9;]*m//g' "${FAIL_LOG_2S}")
rm -f "${FAIL_LOG_2S}"
if [ "${FAIL_RC_2S}" -eq 0 ] || ! grep -qF 'Failed to create SSM parameter Breaker' <<<"${FAIL_TEXT_2S}"; then
  echo "FAIL: phase 2s premise: the deploy did not fail on Breaker (rc ${FAIL_RC_2S})" >&2
  printf '%s\n' "${FAIL_TEXT_2S}" >&2
  exit 1
fi
if ! grep -qF 'Resource StandaloneSubscription was replaced' <<<"${FAIL_TEXT_2S}"; then
  echo "FAIL: phase 2s premise: no replacement line for StandaloneSubscription (wording drift?)" >&2
  printf '%s\n' "${FAIL_TEXT_2S}" >&2
  exit 1
fi
if grep -qF 'Rollback failed for StandaloneSubscription' <<<"${FAIL_TEXT_2S}" \
  || ! grep -qE 'Reversing replacement of StandaloneSubscription .*deleting the new resource and re-creating the old one' <<<"${FAIL_TEXT_2S}"; then
  echo "FAIL: phase 2s: the rollback did not reverse the replacement delete-new-first (#8001)" >&2
  printf '%s\n' "${FAIL_TEXT_2S}" | grep -E 'StandaloneSubscription' >&2 || true
  exit 1
fi
assert_exactly_one_subscription "phase 2s"
SUB_ARN_2S=$(sub_arn)
SCOPE_2S=$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "${SUB_ARN_2S}" \
  --query 'Attributes.FilterPolicyScope' --output text)
if [ "$(filter_policy_of "${SUB_ARN_2S}")" != '{"kind":["b"]}' ] \
  || { [ "${SCOPE_2S}" != "MessageAttributes" ] && [ "${SCOPE_2S}" != "None" ]; } \
  || [ "$(raw_delivery_of "${SUB_ARN_2S}")" != "true" ]; then
  echo "FAIL: phase 2s: the rollback left policy '$(filter_policy_of "${SUB_ARN_2S}")' / scope '${SCOPE_2S}', expected phase 2's kind=b on the message attributes" >&2
  exit 1
fi
if [ "$(redrive_target_of "${SUB_ARN_2S}")" != "None" ] || [ "$(delivery_retries_of "${SUB_ARN_2S}")" != "None" ]; then
  echo "FAIL: phase 2s: the restored subscription carries a RedrivePolicy or DeliveryPolicy phase 2 never declared" >&2
  exit 1
fi
if [ "$(state_sub_physical_id)" != "${SUB_ARN_2S}" ]; then
  echo "FAIL: phase 2s: state physicalId does not name the live ${SUB_ARN_2S}" >&2
  exit 1
fi
DRIFT_RC_2S=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null >/dev/null 2>&1 || DRIFT_RC_2S=$?
if [ "${DRIFT_RC_2S}" -ne 0 ]; then
  echo "FAIL: phase 2s: cdkd drift exited ${DRIFT_RC_2S} after the rollback (expected 0)" >&2
  exit 1
fi
echo "    OK: the rollback deleted the new subscription first and re-created ${SUB_ARN_2S} with policy b; drift clean"
SUB_ARN_1="${SUB_ARN_2S}"

echo "==> Phase 2a: FilterPolicyScope MessageAttributes -> MessageBody (in place)"
CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_exactly_one_subscription "phase 2a"
if [ "$(sub_arn)" != "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 2a: SubscriptionArn changed, expected ${SUB_ARN_1} kept" >&2
  exit 1
fi
SCOPE_2A=$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "${SUB_ARN_1}" \
  --query 'Attributes.FilterPolicyScope' --output text)
if [ "${SCOPE_2A}" != "MessageBody" ] || [ "$(filter_policy_of "${SUB_ARN_1}")" != '{"kind":["b"]}' ]; then
  echo "FAIL: phase 2a: FilterPolicyScope is '${SCOPE_2A}' (expected MessageBody) or the policy moved" >&2
  exit 1
fi
echo "    OK: FilterPolicyScope MessageBody on ${SUB_ARN_1}, policy kept"

echo "==> Phase 2d: RedrivePolicy -> ${DLQ_NAME} and a DeliveryPolicy (in place)"
CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,dlq,delivery node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_exactly_one_subscription "phase 2d"
if [ "$(sub_arn)" != "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 2d: SubscriptionArn changed, expected ${SUB_ARN_1} kept" >&2
  exit 1
fi
DLQ_ARN="arn:aws:sqs:${REGION}:${ACCOUNT_ID}:${DLQ_NAME}"
REDRIVE_2D=$(redrive_target_of "${SUB_ARN_1}")
if [ "${REDRIVE_2D}" != "${DLQ_ARN}" ]; then
  echo "FAIL: phase 2d: RedrivePolicy targets '${REDRIVE_2D}', expected ${DLQ_ARN}" >&2
  exit 1
fi
DELIVERY_2D=$(delivery_retries_of "${SUB_ARN_1}")
if [ "${DELIVERY_2D}" != "3" ]; then
  echo "FAIL: phase 2d: DeliveryPolicy healthyRetryPolicy.numRetries is '${DELIVERY_2D}', expected 3" >&2
  exit 1
fi
echo "    OK: RedrivePolicy -> ${DLQ_ARN} and DeliveryPolicy (numRetries 3) on ${SUB_ARN_1}"

echo "==> Phase 2b: remove FilterPolicy, its scope, RedrivePolicy and DeliveryPolicy from the template (reset in place)"
SYNTH_2B="${WORKDIR}/synth-2b"
CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,drop-filter node "${LOCAL_DIST}" synth \
  --region "${REGION}" --output "${SYNTH_2B}" >/dev/null
SYNTH_SUBS_2B=$(jq '[.Resources[] | select(.Type == "AWS::SNS::Subscription")] | length' \
  "${SYNTH_2B}/${STACK}.template.json")
SYNTH_DELIVERY_2B=$(jq '[.Resources[] | select(.Type == "AWS::SNS::Subscription") | .Properties | has("DeliveryPolicy")] | any' \
  "${SYNTH_2B}/${STACK}.template.json")
if [ "${SYNTH_SUBS_2B}" != "1" ] || [ "${SYNTH_DELIVERY_2B}" != "false" ]; then
  echo "FAIL: phase 2b premise: the synthesized template has ${SYNTH_SUBS_2B} subscription(s), DeliveryPolicy present: ${SYNTH_DELIVERY_2B}" >&2
  exit 1
fi
CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,drop-filter node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_exactly_one_subscription "phase 2b"
if [ "$(sub_arn)" != "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 2b: SubscriptionArn changed, expected ${SUB_ARN_1} kept" >&2
  echo "    => a removed DeliveryPolicy re-created the subscription instead of clearing it (#7538)." >&2
  exit 1
fi
FILTER_2B=$(filter_policy_of "${SUB_ARN_1}")
if [ "${FILTER_2B}" != "None" ] && [ -n "${FILTER_2B}" ]; then
  echo "FAIL: phase 2b: FilterPolicy is still '${FILTER_2B}' after it left the template" >&2
  exit 1
fi
REDRIVE_2B=$(redrive_target_of "${SUB_ARN_1}")
if [ "${REDRIVE_2B}" != "None" ]; then
  echo "FAIL: phase 2b: RedrivePolicy still targets '${REDRIVE_2B}' after it left the template (#6835)" >&2
  exit 1
fi
if [ "$(raw_delivery_of "${SUB_ARN_1}")" != "true" ]; then
  echo "FAIL: phase 2b: RawMessageDelivery changed, expected the untouched 'true'" >&2
  exit 1
fi
DELIVERY_2B=$(delivery_retries_of "${SUB_ARN_1}")
if [ "${DELIVERY_2B}" != "None" ]; then
  echo "FAIL: phase 2b: DeliveryPolicy is still on ${SUB_ARN_1} (numRetries '${DELIVERY_2B}') after it left the template (#7538)" >&2
  exit 1
fi
echo "    OK: FilterPolicy, RedrivePolicy and DeliveryPolicy cleared on ${SUB_ARN_1}; RawMessageDelivery still true"
SUB_ARN_2="${SUB_ARN_1}"

echo "==> Phase 2r: the 2c change in a deploy that fails after the re-create (rollback restores the 2b subscription)"
FAIL_LOG_2R="$(mktemp)"
FAIL_RC_2R=0
CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,filter-c,fail-after node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes </dev/null >"${FAIL_LOG_2R}" 2>&1 || FAIL_RC_2R=$?
FAIL_TEXT_2R=$(sed -E $'s/\x1b\\[[0-9;]*m//g' "${FAIL_LOG_2R}")
rm -f "${FAIL_LOG_2R}"
if [ "${FAIL_RC_2R}" -eq 0 ] || ! grep -qF 'Failed to create SSM parameter Breaker' <<<"${FAIL_TEXT_2R}"; then
  echo "FAIL: phase 2r premise: the deploy did not fail on Breaker (rc ${FAIL_RC_2R})" >&2
  printf '%s\n' "${FAIL_TEXT_2R}" >&2
  exit 1
fi
grep -qF 'Resource StandaloneSubscription was replaced' <<<"${FAIL_TEXT_2R}" \
  || { echo "FAIL: phase 2r premise: no replacement line for StandaloneSubscription (wording drift?)" >&2; printf '%s\n' "${FAIL_TEXT_2R}" >&2; exit 1; }
if grep -qF 'Rollback failed for StandaloneSubscription' <<<"${FAIL_TEXT_2R}" \
  || ! grep -qE 'Reversing replacement of StandaloneSubscription .*deleting the new resource and re-creating the old one' <<<"${FAIL_TEXT_2R}"; then
  echo "FAIL: phase 2r: the rollback did not reverse the replacement delete-new-first (#8001)" >&2
  printf '%s\n' "${FAIL_TEXT_2R}" | grep -E 'StandaloneSubscription' >&2 || true
  exit 1
fi
assert_exactly_one_subscription "phase 2r"
SUB_ARN_2R=$(sub_arn)
FILTER_2R=$(filter_policy_of "${SUB_ARN_2R}")
if [ "${FILTER_2R}" != "None" ] && [ -n "${FILTER_2R}" ]; then
  echo "FAIL: phase 2r: the rollback left FilterPolicy '${FILTER_2R}', expected 2b's none" >&2
  exit 1
fi
if [ "$(raw_delivery_of "${SUB_ARN_2R}")" != "true" ]; then
  echo "FAIL: phase 2r: RawMessageDelivery changed, expected the untouched 'true'" >&2
  exit 1
fi
STATE_FILTER_2R=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c --arg t "${SUB_TYPE}" \
  '[.resources | to_entries[] | select(.value.resourceType == $t) | .value.properties.FilterPolicy] | first // null') || {
  echo "FAIL: phase 2r: state.json unreadable" >&2
  exit 1
}
if [ "${STATE_FILTER_2R}" != 'null' ]; then
  echo "FAIL: phase 2r: state records FilterPolicy ${STATE_FILTER_2R}, expected none after the rollback" >&2
  exit 1
fi
if [ "$(state_sub_physical_id)" != "${SUB_ARN_2R}" ]; then
  echo "FAIL: phase 2r: state physicalId does not name the live ${SUB_ARN_2R}" >&2
  exit 1
fi
DRIFT_RC_2R=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null >/dev/null 2>&1 || DRIFT_RC_2R=$?
if [ "${DRIFT_RC_2R}" -ne 0 ]; then
  echo "FAIL: phase 2r: cdkd drift exited ${DRIFT_RC_2R} after the rollback (expected 0, no drift)" >&2
  exit 1
fi
echo "    OK: the rollback deleted the new subscription first and restored ${SUB_ARN_2R} with no policy; drift clean"
SUB_ARN_1=$(sub_arn)

# UpdateReplacePolicy: Retain on the 2r change (#9425): CloudFormation updates a filter change in
# place, so its rollback reverts the attributes; the record's Retain must not pin the new copy.
assert_in_place_reversed() { # usage: assert_in_place_reversed "<phase>" "<cdkd output>"
  local phase="$1" text="$2" arn filter
  if grep -qF 'Rollback failed for StandaloneSubscription' <<<"${text}" \
    || ! grep -qE 'Reversing replacement of StandaloneSubscription .*deleting the new resource and re-creating the old one' <<<"${text}"; then
    echo "FAIL: ${phase}: the rollback did not delete the new subscription first under Retain (#9425)" >&2
    printf '%s\n' "${text}" | grep -E 'StandaloneSubscription' >&2 || true
    exit 1
  fi
  if grep -qF 'is RETAINED by this rollback' <<<"${text}"; then
    echo "FAIL: ${phase}: the rollback kept the new subscription under Retain, untracked (#9425)" >&2
    exit 1
  fi
  assert_exactly_one_subscription "${phase}"
  arn=$(sub_arn)
  filter=$(filter_policy_of "${arn}") || { echo "FAIL: ${phase}: FilterPolicy unreadable" >&2; exit 1; }
  if [ "${filter}" != "None" ] && [ -n "${filter}" ]; then
    echo "FAIL: ${phase}: the rollback left FilterPolicy '${filter}', expected 2b's none (#9425)" >&2
    exit 1
  fi
  if [ "$(raw_delivery_of "${arn}")" != "true" ]; then
    echo "FAIL: ${phase}: RawMessageDelivery changed, expected the untouched 'true'" >&2
    exit 1
  fi
  if [ "$(state_sub_physical_id)" != "${arn}" ]; then
    echo "FAIL: ${phase}: state physicalId does not name the live ${arn}" >&2
    exit 1
  fi
  local drift_rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null >/dev/null 2>&1 || drift_rc=$?
  if [ "${drift_rc}" -ne 0 ]; then
    echo "FAIL: ${phase}: cdkd drift exited ${drift_rc} after the rollback (expected 0)" >&2
    exit 1
  fi
  echo "    OK: ${phase}: the new subscription was deleted first and ${arn} restored with no policy; drift clean"
}
fail_retained_in_place() { # usage: fail_retained_in_place "<phase>" [deploy flags...]; prints the output
  local phase="$1" log rc=0 text
  shift
  log="$(mktemp)"
  CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,filter-c,retain-replace,fail-after node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes ${1+"$@"} </dev/null >"${log}" 2>&1 || rc=$?
  text=$(sed -E $'s/\x1b\\[[0-9;]*m//g' "${log}")
  rm -f "${log}"
  if [ "${rc}" -eq 0 ] || ! grep -qF 'Failed to create SSM parameter Breaker' <<<"${text}"; then
    echo "FAIL: ${phase} premise: the deploy did not fail on Breaker (rc ${rc})" >&2
    printf '%s\n' "${text}" >&2
    exit 1
  fi
  if ! grep -qF 'Resource StandaloneSubscription was replaced' <<<"${text}"; then
    echo "FAIL: ${phase} premise: no replacement line for StandaloneSubscription (wording drift?)" >&2
    printf '%s\n' "${text}" >&2
    exit 1
  fi
  printf '%s\n' "${text}"
}

echo "==> Phase 2rr: the 2r change under UpdateReplacePolicy: Retain, failing after the re-create (#9425)"
TEXT_2RR=$(fail_retained_in_place "phase 2rr") || exit 1
assert_in_place_reversed "phase 2rr" "${TEXT_2RR}"

echo "==> Phase 2rq: the same under --no-rollback, then cdkd rollback (#9425)"
TEXT_2RQ=$(fail_retained_in_place "phase 2rq" --no-rollback) || exit 1
assert_exactly_one_subscription "phase 2rq (before cdkd rollback)"
if [ "$(filter_policy_of "$(sub_arn)")" != '{"kind":["c"]}' ]; then
  echo "FAIL: phase 2rq premise: --no-rollback did not leave the re-created kind=c subscription alone" >&2
  printf '%s\n' "${TEXT_2RQ}" | grep -E 'StandaloneSubscription' >&2 || true
  exit 1
fi
JOURNAL_OP_2RQ=$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" - \
  | jq -c '[.segments[].operations[] | select(.logicalId == "StandaloneSubscription") | .cfnUpdatesInPlace] | last // null') || {
  echo "FAIL: phase 2rq premise: rollback-journal.json unreadable" >&2
  exit 1
}
STATE_POLICY_2RQ=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '.resources.StandaloneSubscription.updateReplacePolicy // ""') || {
  echo "FAIL: phase 2rq premise: state.json unreadable" >&2
  exit 1
}
if [ "${JOURNAL_OP_2RQ}" != "true" ] || [ "${STATE_POLICY_2RQ}" != "Retain" ]; then
  echo "FAIL: phase 2rq premise: journal cfnUpdatesInPlace '${JOURNAL_OP_2RQ}', state UpdateReplacePolicy '${STATE_POLICY_2RQ}' (expected true / Retain)" >&2
  exit 1
fi
ROLLBACK_RC_2RQ=0
ROLLBACK_LOG_2RQ="$(mktemp)"
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force </dev/null >"${ROLLBACK_LOG_2RQ}" 2>&1 || ROLLBACK_RC_2RQ=$?
ROLLBACK_TEXT_2RQ=$(sed -E $'s/\x1b\\[[0-9;]*m//g' "${ROLLBACK_LOG_2RQ}")
rm -f "${ROLLBACK_LOG_2RQ}"
if [ "${ROLLBACK_RC_2RQ}" -ne 0 ]; then
  echo "FAIL: phase 2rq: cdkd rollback exited ${ROLLBACK_RC_2RQ}" >&2
  printf '%s\n' "${ROLLBACK_TEXT_2RQ}" | tail -40 >&2
  exit 1
fi
assert_in_place_reversed "phase 2rq" "${ROLLBACK_TEXT_2RQ}"
SUB_ARN_1=$(sub_arn)

# A re-create SNS refuses after the Unsubscribe (#9437): the rollback re-subscribes the 2b
# configuration, and nothing calls the old subscription deleted outside cdkd.
fail_refused_recreate() { # usage: fail_refused_recreate "<phase>" [deploy flags...]; prints the output
  local phase="$1" log rc=0 text
  shift
  log="$(mktemp)"
  CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,filter-refused node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes ${1+"$@"} </dev/null >"${log}" 2>&1 || rc=$?
  text=$(sed -E $'s/\x1b\\[[0-9;]*m//g' "${log}")
  rm -f "${log}"
  if [ "${rc}" -eq 0 ] || ! grep -qF 'Failed to create SNS subscription StandaloneSubscription' <<<"${text}"; then
    echo "FAIL: ${phase} premise: SNS did not refuse the re-created subscription (rc ${rc})" >&2
    printf '%s\n' "${text}" >&2
    exit 1
  fi
  printf '%s\n' "${text}"
}
assert_refused_recreate_restored() { # usage: assert_refused_recreate_restored "<phase>" "<cdkd output>"
  local phase="$1" text="$2" arn filter
  if grep -qF 'deleted outside cdkd' <<<"${text}"; then
    echo "FAIL: ${phase}: the rollback called the unsubscribed subscription deleted outside cdkd (#9437)" >&2
    printf '%s\n' "${text}" | grep -E 'StandaloneSubscription' >&2 || true
    exit 1
  fi
  if ! grep -qF "re-creating StandaloneSubscription (AWS::SNS::Subscription): its replacement deleted the old resource before the new one's create failed" <<<"${text}"; then
    echo "FAIL: ${phase}: the rollback did not re-create the unsubscribed subscription (#9437)" >&2
    printf '%s\n' "${text}" | grep -E 'StandaloneSubscription' >&2 || true
    exit 1
  fi
  # The listing lags the Unsubscribe and the Subscribe: wait for one subscription, the new one.
  local attempt=1 count listing
  while :; do
    # One listing for both, so the count and the ARN describe the same response.
    listing=$(aws sns list-subscriptions-by-topic --region "${REGION}" --topic-arn "${TOPIC_ARN}" \
      --query '[length(Subscriptions), Subscriptions[0].SubscriptionArn]' --output text) || return 1
    read -r count arn <<<"${listing}"
    [ "${count}" = "1" ] && [ -n "${arn}" ] && [ "${arn}" != "None" ] && [ "${arn}" != "${SUB_ARN_1}" ] && break
    if [ "${attempt}" -ge "${SETTLE_ATTEMPTS}" ]; then
      echo "FAIL: ${phase}: ${count} subscription(s), first ${arn}; expected one, not the unsubscribed ${SUB_ARN_1} (#9437)" >&2
      exit 1
    fi
    attempt=$((attempt + 1))
    sleep "${SETTLE_SLEEP}"
  done
  filter=$(filter_policy_of "${arn}") || { echo "FAIL: ${phase}: FilterPolicy unreadable" >&2; exit 1; }
  if [ "${filter}" != "None" ] && [ -n "${filter}" ]; then
    echo "FAIL: ${phase}: the re-created subscription holds FilterPolicy '${filter}', expected 2b's none" >&2
    exit 1
  fi
  if [ "$(raw_delivery_of "${arn}")" != "true" ]; then
    echo "FAIL: ${phase}: RawMessageDelivery is not 2b's 'true' on ${arn}" >&2
    exit 1
  fi
  if [ "$(state_sub_physical_id)" != "${arn}" ]; then
    echo "FAIL: ${phase}: state physicalId '$(state_sub_physical_id)' does not name the live ${arn} (#9437)" >&2
    exit 1
  fi
  local drift_rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null >/dev/null 2>&1 || drift_rc=$?
  if [ "${drift_rc}" -ne 0 ]; then
    echo "FAIL: ${phase}: cdkd drift exited ${drift_rc} after the rollback (expected 0)" >&2
    exit 1
  fi
  echo "    OK: ${phase}: the unsubscribed subscription was re-created as ${arn}, recorded; drift clean"
}

echo "==> Phase 2x: a policy SNS refuses with its scope, re-created after the Unsubscribe; the automatic rollback re-subscribes (#9437)"
TEXT_2X=$(fail_refused_recreate "phase 2x") || exit 1
assert_refused_recreate_restored "phase 2x" "${TEXT_2X}"
SUB_ARN_1=$(sub_arn)

echo "==> Phase 2xq: the same under --no-rollback, then cdkd rollback --revert-failed (#9437)"
TEXT_2XQ=$(fail_refused_recreate "phase 2xq" --no-rollback) || exit 1
# An Unsubscribe lags its reads, as ListSubscriptionsByTopic does.
GONE_ATTEMPT_2XQ=1
until gone_probe aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "${SUB_ARN_1}"; do
  if [ "${GONE_ATTEMPT_2XQ}" -ge "${SETTLE_ATTEMPTS}" ]; then
    echo "FAIL: phase 2xq premise: ${SUB_ARN_1} is still subscribed after the refused re-create" >&2
    printf '%s\n' "${TEXT_2XQ}" | grep -E 'StandaloneSubscription' >&2 || true
    exit 1
  fi
  GONE_ATTEMPT_2XQ=$((GONE_ATTEMPT_2XQ + 1))
  sleep "${SETTLE_SLEEP}"
done
JOURNAL_OP_2XQ=$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" - \
  | jq -c '[.segments[].failedOperations[]? | select(.logicalId == "StandaloneSubscription") | {gone: (.oldDeletedBeforeCreate // false), sdk: (.updatedViaSdk // false)}] | last // null') || {
  echo "FAIL: phase 2xq premise: rollback-journal.json unreadable" >&2
  exit 1
}
if [ "${JOURNAL_OP_2XQ}" != '{"gone":true,"sdk":false}' ]; then
  echo "FAIL: phase 2xq: the failed update is journaled ${JOURNAL_OP_2XQ}, expected the old subscription gone (#9437)" >&2
  exit 1
fi
# The deploy's destroyUnsettled marker names the record of the subscription it deleted (#9227).
unsettled_names_sub() { # prints true / false; fails on an unreadable state
  local body
  body=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  jq -r '(.destroyUnsettled.inFlight // []) | index("StandaloneSubscription") != null' <<<"${body}" || return 1
}
MARK_2XQ=$(unsettled_names_sub) || { echo "FAIL: phase 2xq premise: state.json unreadable" >&2; exit 1; }
if [ "${MARK_2XQ}" != "true" ]; then
  echo "FAIL: phase 2xq premise: destroyUnsettled does not name StandaloneSubscription before the rollback (#9227)" >&2
  exit 1
fi
ROLLBACK_RC_2XQ=0
ROLLBACK_LOG_2XQ="$(mktemp)"
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert-failed --force </dev/null >"${ROLLBACK_LOG_2XQ}" 2>&1 || ROLLBACK_RC_2XQ=$?
ROLLBACK_TEXT_2XQ=$(sed -E $'s/\x1b\\[[0-9;]*m//g' "${ROLLBACK_LOG_2XQ}")
rm -f "${ROLLBACK_LOG_2XQ}"
if [ "${ROLLBACK_RC_2XQ}" -ne 0 ]; then
  echo "FAIL: phase 2xq: cdkd rollback --revert-failed exited ${ROLLBACK_RC_2XQ}" >&2
  printf '%s\n' "${ROLLBACK_TEXT_2XQ}" | tail -40 >&2
  exit 1
fi
assert_refused_recreate_restored "phase 2xq" "${ROLLBACK_TEXT_2XQ}"
MARK_2XQ=$(unsettled_names_sub) || { echo "FAIL: phase 2xq: state.json unreadable" >&2; exit 1; }
if [ "${MARK_2XQ}" != "false" ]; then
  echo "FAIL: phase 2xq: destroyUnsettled still names the re-created StandaloneSubscription after cdkd rollback (#9464)" >&2
  exit 1
fi
echo "    OK: phase 2xq: cdkd rollback settled the re-created subscription's destroyUnsettled mark (#9464)"
SUB_ARN_1=$(sub_arn)

echo "==> Phase 2c: FilterPolicy c on the message body added after 2b (diff reports the replacement)"
SCOPE_PRE_2C=$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "${SUB_ARN_1}" \
  --query 'Attributes.FilterPolicyScope' --output text)
if [ "${SCOPE_PRE_2C}" = "MessageBody" ]; then
  echo "FAIL: phase 2c premise: live FilterPolicyScope after 2b is already MessageBody, so 2c would change only the policy" >&2
  exit 1
fi
DIFF_LOG_2C="$(mktemp)"
DIFF_RC_2C=0
CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,filter-c node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --fail-on=destructive </dev/null >"${DIFF_LOG_2C}" 2>&1 || DIFF_RC_2C=$?
if ! grep -qF '[~] StandaloneSubscription (AWS::SNS::Subscription)' "${DIFF_LOG_2C}"; then
  echo "FAIL: phase 2c: cdkd diff printed no update row for StandaloneSubscription" >&2
  cat "${DIFF_LOG_2C}" >&2
  exit 1
fi
if ! grep -qF '[requires replacement: FilterPolicy and FilterPolicyScope change together; deleted, then created again]' "${DIFF_LOG_2C}"; then
  echo "FAIL: phase 2c: cdkd diff did not report that the deploy re-creates the subscription (#6509)" >&2
  cat "${DIFF_LOG_2C}" >&2
  exit 1
fi
if [ "${DIFF_RC_2C}" -ne 1 ] || ! grep -qF 'StandaloneSubscription will be replaced' "${DIFF_LOG_2C}"; then
  echo "FAIL: phase 2c: diff --fail-on=destructive exited ${DIFF_RC_2C} (expected 1 naming the replacement)" >&2
  cat "${DIFF_LOG_2C}" >&2
  exit 1
fi
rm -f "${DIFF_LOG_2C}"
echo "    OK: cdkd diff reports the replacement and --fail-on=destructive fails"


# UpdateReplacePolicy: Retain on this deploy (#9407): CloudFormation updates a filter change in
# place, so Retain keeps nothing and the re-create below still leaves one subscription.
CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,filter-c,retain-replace node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_exactly_one_subscription "phase 2c"
SUB_ARN_2C=$(sub_arn)
if [ "${SUB_ARN_2C}" = "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 2c: SubscriptionArn unchanged (${SUB_ARN_1}); the diff predicted a replacement" >&2
  echo "    => either the provider now applies this change in place (then update the diff marker" >&2
  echo "       in src/analyzer/diff-calculator/provider-replacement.ts) or the replacement was skipped." >&2
  exit 1
fi
SCOPE_2C=$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "${SUB_ARN_2C}" \
  --query 'Attributes.FilterPolicyScope' --output text)
if [ "$(filter_policy_of "${SUB_ARN_2C}")" != '{"kind":["c"]}' ] || [ "${SCOPE_2C}" != "MessageBody" ]; then
  echo "FAIL: phase 2c: FilterPolicy / scope on ${SUB_ARN_2C} are not kind=c / MessageBody (scope '${SCOPE_2C}')" >&2
  exit 1
fi
if [ "$(state_sub_physical_id)" != "${SUB_ARN_2C}" ] || [ "$(state_output SubscriptionArn)" != "${SUB_ARN_2C}" ]; then
  echo "FAIL: phase 2c: state physicalId / Output SubscriptionArn do not name the new ${SUB_ARN_2C}" >&2
  exit 1
fi
echo "    OK: re-created as ${SUB_ARN_2C} with FilterPolicy kind=c, scope MessageBody; state in sync"
SUB_ARN_1="${SUB_ARN_2C}"
SUB_ARN_2="${SUB_ARN_2C}"

echo "==> Phase 2e: drop 2c's MessageBody filter, then add FilterPolicy d with no scope"
CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,drop-filter node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
assert_exactly_one_subscription "phase 2e (drop)"
if [ "$(sub_arn)" != "${SUB_ARN_2C}" ]; then
  echo "FAIL: phase 2e: dropping the filter re-created the subscription (expected ${SUB_ARN_2C} kept)" >&2
  exit 1
fi
FILTER_2E_DROP=$(filter_policy_of "${SUB_ARN_2C}")
if [ "${FILTER_2E_DROP}" != "None" ] && [ -n "${FILTER_2E_DROP}" ]; then
  echo "FAIL: phase 2e premise: FilterPolicy '${FILTER_2E_DROP}' is still on after it left the template" >&2
  exit 1
fi
CDKD_TEST_UPDATE=raw-delivery,filter-d node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
assert_exactly_one_subscription "phase 2e"
if [ "$(sub_arn)" != "${SUB_ARN_2C}" ]; then
  echo "FAIL: phase 2e: adding a policy re-created the subscription (expected ${SUB_ARN_2C} kept, in place)" >&2
  exit 1
fi
SCOPE_2E=$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "${SUB_ARN_2C}" \
  --query 'Attributes.FilterPolicyScope' --output text)
if [ "$(filter_policy_of "${SUB_ARN_2C}")" != '{"kind":["d"]}' ]; then
  echo "FAIL: phase 2e: FilterPolicy on ${SUB_ARN_2C} is not kind=d" >&2
  exit 1
fi
if [ "${SCOPE_2E}" != "MessageAttributes" ]; then
  echo "FAIL: phase 2e: FilterPolicyScope is '${SCOPE_2E}', expected MessageAttributes: the policy filters the message body the template never named (#7677)" >&2
  exit 1
fi
echo "    OK: in place on ${SUB_ARN_2C}; FilterPolicy kind=d filters the message attributes"

echo "==> Phase 3: corrupt the recorded physicalId so the readback is refused"
if [ ! -d "${WORKDIR:-/nonexistent}" ]; then
  echo "FAIL: WORKDIR '${WORKDIR:-<unset>}' does not exist at first use." >&2
  echo "    It is created after the pre-run 'cleanup' call because cleanup removes it;" >&2
  echo "    something has re-ordered the two. See the rule on the cleanup function." >&2
  exit 1
fi
MALFORMED="${TOPIC_ARN}:not-a-uuid"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "
import json, sys
state = json.load(sys.stdin)
for resource in state['resources'].values():
    if resource['resourceType'] == '${SUB_TYPE}':
        resource['physicalId'] = sys.argv[1]
print(json.dumps(state))
" "${MALFORMED}" > "${WORKDIR}/state.json"
aws s3 cp "${WORKDIR}/state.json" "s3://${STATE_BUCKET}/${STATE_KEY}" \
  --region "${REGION}" >/dev/null
if [ "$(state_sub_physical_id)" != "${MALFORMED}" ]; then
  echo "FAIL: phase 3: the state rewrite did not take" >&2
  exit 1
fi
echo "    state physicalId rewritten to ${MALFORMED}"

set +e
DEPLOY_OUT=$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)
DEPLOY_RC=$?
set -e
printf '%s\n' "${DEPLOY_OUT}"
DEPLOY_TXT=$(printf '%s' "${DEPLOY_OUT}" | sed $'s/\033\[[0-9;]*m//g')

if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: phase 3: deploy exited 0 with an unreadable recorded subscription" >&2
  exit 1
fi
echo "    OK: deploy exited ${DEPLOY_RC}"

# Two independent markers, cdkd's refusal and SNS's `Invalid parameter`, so changed wording is not
# mistaken for the condition not occurring.
READ_REFUSED=0
if grep -q 'could not read its attributes' <<<"${DEPLOY_TXT}"; then
  READ_REFUSED=1
fi
SNS_INVALID=0
if grep -qiE 'invalid ?parameter' <<<"${DEPLOY_TXT}"; then
  SNS_INVALID=1
fi
if [ "${READ_REFUSED}" -eq 0 ] && [ "${SNS_INVALID}" -eq 1 ]; then
  echo "FAIL: phase 3: SNS refused the malformed ARN but cdkd's 'could not read its attributes'" >&2
  echo "    refusal is absent: its wording drifted (check sns-subscription-provider.ts) or" >&2
  echo "    another call met the ARN first." >&2
  exit 1
fi
if [ "${READ_REFUSED}" -eq 0 ]; then
  echo "FAIL: phase 3: the in-place readback was not refused — the arm under test never ran" >&2
  exit 1
fi
echo "    OK: the readback of the malformed ARN was refused"

if grep -q 'Failed to delete old subscription' <<<"${DEPLOY_TXT}"; then
  echo "FAIL: phase 3: cdkd attempted the replacement's Unsubscribe after the refused readback" >&2
  exit 1
fi

if grep -qE 'already exists with different attributes|Failed to create SNS subscription' <<<"${DEPLOY_TXT}"; then
  echo "FAIL: phase 3: cdkd issued a Subscribe after the refused readback." >&2
  echo "    SNS refused it ('already exists with different attributes'): the create" >&2
  echo "    must not be attempted at all." >&2
  exit 1
fi
echo "    OK: no Subscribe was issued"

assert_exactly_one_subscription "phase 3"
SUB_ARN_3=$(sub_arn)
if [ "${SUB_ARN_3}" != "${SUB_ARN_2}" ]; then
  echo "FAIL: phase 3: the live subscription changed from ${SUB_ARN_2} to ${SUB_ARN_3}" >&2
  exit 1
fi
RAW_3=$(raw_delivery_of "${SUB_ARN_3}")
if [ "${RAW_3}" != "true" ]; then
  echo "FAIL: phase 3: RawMessageDelivery is '${RAW_3}', expected the untouched 'true'" >&2
  exit 1
fi
echo "    OK: the old subscription ${SUB_ARN_3} is untouched"

echo "==> Phase 4: repair the recorded physicalId, then destroy"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "
import json, sys
state = json.load(sys.stdin)
for resource in state['resources'].values():
    if resource['resourceType'] == '${SUB_TYPE}':
        resource['physicalId'] = sys.argv[1]
print(json.dumps(state))
" "${SUB_ARN_3}" > "${WORKDIR}/state-repaired.json"
aws s3 cp "${WORKDIR}/state-repaired.json" "s3://${STATE_BUCKET}/${STATE_KEY}" \
  --region "${REGION}" >/dev/null
if [ "$(state_sub_physical_id)" != "${SUB_ARN_3}" ]; then
  echo "FAIL: phase 4: the state repair did not take" >&2
  exit 1
fi

node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "topic ${TOPIC_NAME} still exists after destroy (orphan)" \
  aws sns get-topic-attributes --region "${REGION}" --topic-arn "${TOPIC_ARN}"
echo "    OK: topic is gone (its subscriptions with it)"

assert_gone "queue ${QUEUE_NAME} still exists after destroy (orphan)" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${QUEUE_NAME}"
assert_gone "queue ${DLQ_NAME} still exists after destroy (orphan)" \
  aws sqs get-queue-url --region "${REGION}" --queue-name "${DLQ_NAME}"
echo "    OK: queues are gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "=== PASS: standalone SNS::Subscription attribute edits applied in place (#4853) + refused-readback arm ==="
