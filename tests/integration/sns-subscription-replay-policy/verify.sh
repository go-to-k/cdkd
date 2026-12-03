#!/usr/bin/env bash
# verify.sh — SNS subscription ReplayPolicy REMOVAL (issue #7538)
#
# Removing `ReplayPolicy` from an AWS::SNS::Subscription used to unsubscribe
# and subscribe again (a new subscription ARN). CloudFormation clears it in
# place (real A/B, us-east-1: `SetSubscriptionAttributes ReplayPolicy "{}"`,
# same subscription ARN, no ReplayPolicy read back), and so must cdkd.
#
# Phase 1 deploys a FIFO topic with an archive, a FIFO queue and the L1
# subscription with no ReplayPolicy. Phase 4 drops the archive so the destroy
# can delete the topic. Phase 2 adds a ReplayPolicy starting
# inside the archive (the archive begins at topic creation, so the timestamp
# is taken after phase 1). Phase 3 removes it again: the subscription ARN must
# be unchanged and AWS must report no ReplayPolicy.
#
# Run via: /run-integ sns-subscription-replay-policy
#         or: bash tests/integration/sns-subscription-replay-policy/verify.sh

set -euo pipefail

export AWS_PAGER=""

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

CDKD="node ../../../dist/cli.js"
AWS_REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STACK="SnsSubscriptionReplayPolicyStack"
STATE_KEY="cdkd/${STACK}/${AWS_REGION}/state.json"

cleanup() {
  local rc=$?
  echo ""
  echo "==> Cleanup (errors tolerated)"
  # SNS refuses to delete a topic that still has an archive. The fixture names
  # its topic, so the cleanup reaches it even when a phase-1 failure left an
  # archived topic before TOPIC_ARN was read.
  local topic
  for topic in ${TOPIC_ARN:-} "arn:aws:sns:${AWS_REGION}:${ACCOUNT_ID}:cdkd-integ-replay-policy.fifo"; do
    aws sns set-topic-attributes --region "${AWS_REGION}" --topic-arn "${topic}" \
      --attribute-name ArchivePolicy --attribute-value '{}' >/dev/null 2>&1 || true
  done
  ${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  exit ${rc}
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

output_of() { # usage: output_of <OutputKey>; read from cdkd state
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import sys, json
print(json.load(sys.stdin).get("outputs", {}).get(sys.argv[1], ""))
' "$1"
}
# The topic's subscription ARN, read from AWS by the topic's real ARN.
sub_arn() {
  aws sns list-subscriptions-by-topic --region "${AWS_REGION}" --topic-arn "${TOPIC_ARN}" \
    --query 'Subscriptions[0].SubscriptionArn' --output text
}
sub_count() {
  aws sns list-subscriptions-by-topic --region "${AWS_REGION}" --topic-arn "${TOPIC_ARN}" \
    --query 'length(Subscriptions)' --output text
}
replay_policy_of() { # usage: replay_policy_of <subscriptionArn>; prints None when absent
  aws sns get-subscription-attributes --region "${AWS_REGION}" --subscription-arn "$1" \
    --query 'Attributes.ReplayPolicy' --output text
}

echo "==> Installing fixture deps"
[ -d node_modules ] || vp install --prefer-offline

echo "==> Pre-flight orphan scan"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state ${STATE_KEY} already exists — clean up first."
  exit 1
fi

echo ""
echo "==> Phase 1: deploy ${STACK} (FIFO topic with an archive, no ReplayPolicy)"
${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
TOPIC_ARN="$(output_of TopicArn)"
QUEUE_URL="$(output_of QueueUrl)"
if [ -z "${TOPIC_ARN}" ] || [ -z "${QUEUE_URL}" ]; then
  echo "FAIL: phase 1: outputs TopicArn='${TOPIC_ARN}' QueueUrl='${QUEUE_URL}'"
  exit 1
fi
SUB_ARN_1="$(sub_arn)"
if [ "$(sub_count)" != "1" ] || [ -z "${SUB_ARN_1}" ] || [ "${SUB_ARN_1}" = "None" ]; then
  echo "FAIL: phase 1: expected exactly one subscription on ${TOPIC_ARN}, got $(sub_count) ('${SUB_ARN_1}')"
  exit 1
fi
echo "    subscription: ${SUB_ARN_1}"

# The archive starts when the topic is created: a StartingPoint taken now is
# inside it (SNS refuses one before the archive's start).
sleep 15
REPLAY_FROM="$(date -u -v-5S +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '-5 seconds' +%Y-%m-%dT%H:%M:%SZ)"

echo ""
echo "==> Phase 2: add a ReplayPolicy starting ${REPLAY_FROM}"
CDKD_TEST_REPLAY_FROM="${REPLAY_FROM}" ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
if [ "$(sub_arn)" != "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 2: the subscription ARN changed when the ReplayPolicy was added ('$(sub_arn)')"
  exit 1
fi
REPLAY_2="$(replay_policy_of "${SUB_ARN_1}")"
if ! grep -qF "${REPLAY_FROM}" <<<"${REPLAY_2}"; then
  echo "FAIL: phase 2: ReplayPolicy is '${REPLAY_2}', expected one starting ${REPLAY_FROM}"
  exit 1
fi
echo "    ReplayPolicy=${REPLAY_2} (✓)"

echo ""
echo "==> Phase 3: remove the ReplayPolicy (cleared in place, as CloudFormation clears it)"
# The removal arm's premise: the phase-3 template genuinely lacks the key.
SYNTH_DIR="$(mktemp -d)"
${CDKD} synth --region "${AWS_REGION}" --output "${SYNTH_DIR}" >/dev/null
SYNTH_REPLAY="$(jq '[.Resources[] | select(.Type == "AWS::SNS::Subscription") | .Properties | has("ReplayPolicy")] | any' \
  "${SYNTH_DIR}/${STACK}.template.json")"
rm -rf "${SYNTH_DIR}"
if [ "${SYNTH_REPLAY}" != "false" ]; then
  echo "FAIL: phase 3 premise: the synthesized subscription still declares ReplayPolicy"
  exit 1
fi
${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
SUB_ARN_3="$(sub_arn)"
if [ "$(sub_count)" != "1" ] || [ "${SUB_ARN_3}" != "${SUB_ARN_1}" ]; then
  echo "FAIL: phase 3: the subscription is '${SUB_ARN_3}' ($(sub_count) on the topic), expected ${SUB_ARN_1} kept"
  echo "    => a removed ReplayPolicy re-created the subscription instead of clearing it (#7538)."
  exit 1
fi
REPLAY_3="$(replay_policy_of "${SUB_ARN_1}")"
if [ "${REPLAY_3}" != "None" ] && [ -n "${REPLAY_3}" ]; then
  echo "FAIL: phase 3: ReplayPolicy is still '${REPLAY_3}' after it left the template (#7538)"
  exit 1
fi
echo "    ReplayPolicy cleared on ${SUB_ARN_1}, same ARN (✓)"

echo ""
echo "==> Phase 4: drop the archive (SNS refuses to delete an archived topic), then destroy"
CDKD_TEST_NO_ARCHIVE=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
ARCHIVE_4="$(aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${AWS_REGION}" --query 'Attributes.ArchivePolicy' --output text)"
if [ "${ARCHIVE_4}" != "None" ] && [ -n "${ARCHIVE_4}" ]; then
  echo "FAIL: phase 4: ArchivePolicy is still '${ARCHIVE_4}'"
  exit 1
fi

echo ""
echo "==> Destroy"
${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force

echo ""
echo "==> Verify clean"
assert_gone "FIFO topic ${TOPIC_ARN} still exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${AWS_REGION}"
assert_gone "FIFO queue ${QUEUE_URL} still exists after destroy" \
  aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --region "${AWS_REGION}"
assert_gone "state ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    topic, queue and state gone (✓)"

trap - EXIT INT TERM
echo ""
echo "PASS: sns-subscription-replay-policy (#7538: a removed ReplayPolicy is cleared in place)"
