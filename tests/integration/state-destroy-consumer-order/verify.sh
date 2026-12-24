#!/usr/bin/env bash
# cdkd state destroy, given a producer before its Fn::ImportValue consumer, destroys the consumer
# first and then the producer (go-to-k/cdkd#9137). A consumer left out still blocks the producer.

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

PROD="CdkdStateDestroyOrderProd"
CONS="CdkdStateDestroyOrderCons"
TOPIC_ARN="arn:aws:sns:${AWS_REGION}:${ACCOUNT_ID}:cdkd-integ-state-destroy-order-topic"
QUEUE_NAME="cdkd-integ-state-destroy-order-queue"

cleanup() {
  local rc=$?
  set +eu
  echo ""
  echo "==> Cleanup (errors during this block are tolerated)"
  for s in "${CONS}" "${PROD}"; do
    ${CDKD} state destroy "${s}" --region "${AWS_REGION}" --stack-region "${AWS_REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  done
  url=$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${AWS_REGION}" --query QueueUrl --output text 2>/dev/null)
  [ -n "${url}" ] && aws sqs delete-queue --queue-url "${url}" --region "${AWS_REGION}" >/dev/null 2>&1
  aws sns delete-topic --topic-arn "${TOPIC_ARN}" --region "${AWS_REGION}" >/dev/null 2>&1
  exit ${rc}
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Deploy the producer, then the consumer"
${CDKD} deploy "${PROD}" --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
${CDKD} deploy "${CONS}" --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${AWS_REGION}" >/dev/null

echo "==> A consumer left out still blocks the producer"
rc=0
out=$(${CDKD} state destroy "${PROD}" --region "${AWS_REGION}" --stack-region "${AWS_REGION}" --state-bucket "${STATE_BUCKET:-}" --yes 2>&1) || rc=$?
if [ "${rc}" -ne 2 ] || ! grep -q "still import its outputs via Fn::ImportValue" <<<"${out}"; then
  echo "FAIL: state destroy of the producer alone exited ${rc} without the active-import refusal:" >&2
  echo "${out}" >&2
  exit 1
fi
aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${AWS_REGION}" >/dev/null

echo "==> Naming the producer first destroys the consumer, then the producer"
rc=0
out=$(${CDKD} state destroy "${PROD}" "${CONS}" --region "${AWS_REGION}" --stack-region "${AWS_REGION}" --state-bucket "${STATE_BUCKET:-}" --yes 2>&1) || rc=$?
echo "${out}"
if [ "${rc}" -ne 0 ]; then
  echo "FAIL: state destroy ${PROD} ${CONS} exited ${rc}" >&2
  exit 1
fi
order=$(grep -oE "Preparing to destroy stack: CdkdStateDestroyOrder(Prod|Cons)" <<<"${out}" | sed 's/.*: //' | tr '\n' ' ')
if [ "${order}" != "${CONS} ${PROD} " ]; then
  echo "FAIL: destroy order was '${order}', expected '${CONS} ${PROD} '" >&2
  exit 1
fi

echo "==> Both stacks are gone"
assert_gone "producer topic survived" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${AWS_REGION}"
assert_gone "consumer queue survived" aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${AWS_REGION}"
for s in "${PROD}" "${CONS}"; do
  assert_gone "${s} state record survived" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${s}/${AWS_REGION}/state.json"
done

trap - EXIT INT TERM
echo "PASS: state-destroy-consumer-order"
