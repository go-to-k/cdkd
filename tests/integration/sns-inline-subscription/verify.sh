#!/usr/bin/env bash

set -euo pipefail

# gone_probe must hard-fail on errors other than not-found; its `aws` guard stops "command not
# found" from reading as gone.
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

STACK="CdkdSnsInlineSubscriptionExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

TOPIC_NAME="cdkd-sns-inline-sub-topic"
QUEUE_A_NAME="cdkd-sns-inline-sub-queue-a"
QUEUE_B_NAME="cdkd-sns-inline-sub-queue-b"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

resolve_topic_arn() {
  aws sns list-topics --region "${REGION}" \
    --query "Topics[?ends_with(TopicArn, ':${TOPIC_NAME}')].TopicArn | [0]" \
    --output text
}

queue_arn() {
  local name="$1"
  local url
  # `|| return 1`: errexit is cleared inside `$( )`.
  url=$(aws sqs get-queue-url --queue-name "${name}" --region "${REGION}" \
    --query 'QueueUrl' --output text) || return 1
  aws sqs get-queue-attributes --queue-url "${url}" --attribute-names QueueArn \
    --region "${REGION}" --query 'Attributes.QueueArn' --output text
}

echo "==> Phase 1: deploy (inline subscription -> queue A)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

TOPIC_ARN=$(resolve_topic_arn)
if [ -z "${TOPIC_ARN}" ] || [ "${TOPIC_ARN}" = "None" ]; then
  echo "FAIL: could not resolve topic ARN for ${TOPIC_NAME}" >&2
  exit 1
fi

QUEUE_A_ARN=$(queue_arn "${QUEUE_A_NAME}")
QUEUE_B_ARN=$(queue_arn "${QUEUE_B_NAME}")

SUB_COUNT=$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" \
  --region "${REGION}" \
  --query 'length(Subscriptions || `[]`)' --output text)
if [ "${SUB_COUNT}" -lt 1 ]; then
  echo "FAIL: topic ${TOPIC_NAME} has ${SUB_COUNT} subscriptions after create, expected >= 1" >&2
  echo "      (inline Subscription property was silently dropped — issue #980)" >&2
  exit 1
fi
echo "    OK: inline subscription reached AWS on create (${SUB_COUNT} subscription(s))"

A_SUBBED=$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" \
  --region "${REGION}" \
  --query "length(Subscriptions[?Endpoint=='${QUEUE_A_ARN}'] || \`[]\`)" --output text)
if [ "${A_SUBBED}" -lt 1 ]; then
  echo "FAIL: queue A (${QUEUE_A_ARN}) is not subscribed after create" >&2
  exit 1
fi
echo "    OK: queue A is the subscribed endpoint after create"

echo "==> Phase 2: update (inline subscription -> queue B)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

B_SUBBED=$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" \
  --region "${REGION}" \
  --query "length(Subscriptions[?Endpoint=='${QUEUE_B_ARN}'] || \`[]\`)" --output text)
if [ "${B_SUBBED}" -lt 1 ]; then
  echo "FAIL: queue B (${QUEUE_B_ARN}) is not subscribed after update" >&2
  echo "      (inline Subscription add on UPDATE was dropped — issue #980)" >&2
  exit 1
fi
echo "    OK: queue B was subscribed on update"

A_STILL=$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" \
  --region "${REGION}" \
  --query "length(Subscriptions[?Endpoint=='${QUEUE_A_ARN}' && SubscriptionArn!='PendingConfirmation'] || \`[]\`)" \
  --output text)
if [ "${A_STILL}" -ne 0 ]; then
  echo "FAIL: queue A is still subscribed after update, expected it to be unsubscribed" >&2
  exit 1
fi
echo "    OK: queue A was unsubscribed on update"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

if ! gone_probe aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" --region "${REGION}"; then
  REMAINING=$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" \
    --region "${REGION}" --query 'length(Subscriptions || `[]`)' --output text) || {
    echo "FAIL: could not count remaining subscriptions on ${TOPIC_ARN}" >&2
    exit 1
  }
  if [ "${REMAINING}" != "0" ]; then
    echo "FAIL: topic still has ${REMAINING} subscriptions after destroy" >&2
    exit 1
  fi
fi
echo "    OK: topic + subscriptions are gone"

assert_gone "queue A ${QUEUE_A_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${QUEUE_A_NAME}" --region "${REGION}"
echo "    OK: queues are gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> sns-inline-subscription test passed (inline subscription create + update + clean destroy)"
