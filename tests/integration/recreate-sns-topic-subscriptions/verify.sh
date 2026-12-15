#!/usr/bin/env bash
# verify.sh — a same-name SNS topic recreate leaves no old subscription live
# (go-to-k/cdkd#8229).
#
# The topic has a FIXED name, so `--recreate-via-cc-api` deletes it first and
# creates it again under the same ARN, and the engine re-creates the stack's
# `AWS::SNS::Subscription` without unsubscribing the old one. SNS keeps a
# deleted topic's subscriptions in the account-wide `ListSubscriptions`, live
# and delivering, for minutes; `ListSubscriptionsByTopic` does not show them.
# Phases: deploy on the SDK route -> the account-wide listing holds exactly the
# recorded subscription -> recreate the topic on Cloud Control (the old topic
# deleted through the SDK provider) -> THE ARM: the account-wide listing holds
# exactly the NEW recorded subscription -> recreate it back on the SDK provider
# (the old topic deleted through Cloud Control) -> THE ARM again -> destroy:
# no subscription of the topic is listed at all.
#
# Before the fix the old subscription stayed listed beside the new one after
# each recreate, and after the destroy.

set -euo pipefail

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

STACK="CdkdRecreateSnsTopicSubscriptionsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TOPIC_NAME="${STACK}-topic"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
TOPIC_ARN=""

# The state record of one resource, by its exact synthesized logical id.
# Hard-fails on no match: a guessed key would make every assertion read `null`.
record() { # usage: record <logical-id> <jq-expression-over-the-resource-object>
  local json
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${json}" | jq -e --arg k "$1" '.resources | has($k)' >/dev/null \
    || { echo "FAIL: no state resource with logical id $1" >&2; exit 1; }
  printf '%s' "${json}" | jq -r --arg k "$1" ".resources[\$k] | $2"
}

# Every subscription ARN the ACCOUNT-WIDE listing holds for the topic, one per
# line, sorted: the listing a deleted topic's subscriptions stay in.
# `--output json` over a projection aggregates every page before the filter.
account_wide_subscriptions() {
  local out
  out=$(aws sns list-subscriptions --region "${REGION}" --output json \
    --query "Subscriptions[?TopicArn=='${TOPIC_ARN}'].SubscriptionArn") || return 1
  printf '%s' "${out:-[]}" | jq -r '.[]' | sort
}

# THE ARM: the account-wide listing for the topic is exactly the recorded
# subscription.
assert_only_recorded() { # usage: assert_only_recorded <phase>
  local recorded listed
  recorded=$(record "QueueSubscription" '.physicalId')
  [ -n "${recorded}" ] && [ "${recorded}" != "null" ] || { echo "FAIL: $1: no state record for the subscription" >&2; exit 1; }
  listed=$(account_wide_subscriptions) || { echo "FAIL: $1: list-subscriptions failed" >&2; exit 1; }
  [ "${listed}" = "${recorded}" ] || {
    echo "FAIL: $1: the account-wide listing for ${TOPIC_ARN} holds:" >&2
    printf '%s\n' "${listed:-<none>}" | sed 's/^/    /' >&2
    echo "  expected only the recorded subscription ${recorded} -- the old one outlived the topic's delete (go-to-k/cdkd#8229)" >&2
    exit 1
  }
  echo "    OK: $1: only the recorded subscription ${recorded} is listed"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  if [ -n "${TOPIC_ARN}" ]; then
    for sub in $(aws sns list-subscriptions --region "${REGION}" \
        --query "Subscriptions[?TopicArn=='${TOPIC_ARN}'].SubscriptionArn" --output text 2>/dev/null); do
      aws sns unsubscribe --subscription-arn "${sub}" --region "${REGION}" >/dev/null 2>&1 || true
    done
    aws sns delete-topic --topic-arn "${TOPIC_ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  # The queue's name is generated from the stack name. An empty STACK would
  # widen the prefix to every queue, so the guard refuses it.
  case "${STACK}" in
    CdkdRecreateSnsTopicSubscriptions?*)
      for q in $(aws sqs list-queues --queue-name-prefix "${STACK}" --region "${REGION}" \
          --query 'QueueUrls[]' --output text 2>/dev/null); do
        [ "${q}" = "None" ] && continue
        aws sqs delete-queue --queue-url "${q}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *) echo "    WARN: teardown sweep refused a stack scope outside CdkdRecreateSnsTopicSubscriptions*: '${STACK:-<empty>}'" >&2 ;;
  esac
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }
[ -d node_modules ] || npm install
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
TOPIC_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:${TOPIC_NAME}"
echo "==> Pre-run cleanup"; cleanup

node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null 2>&1
TEMPLATE="cdk.out/${STACK}.template.json"
[ -f "${TEMPLATE}" ] || { echo "FAIL: no synth template at ${TEMPLATE}" >&2; exit 1; }
TOPIC_LOGICAL_ID="NamedTopic"
[ "$(jq -r --arg k "${TOPIC_LOGICAL_ID}" '.Resources[$k].Type // empty' "${TEMPLATE}")" = "AWS::SNS::Topic" ] \
  || { echo "FAIL: ${TEMPLATE} has no AWS::SNS::Topic named ${TOPIC_LOGICAL_ID}" >&2; exit 1; }
echo "==> Recreate target: ${TOPIC_LOGICAL_ID}"

echo "==> Phase 1: Deploy (SDK route)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(record "${TOPIC_LOGICAL_ID}" '.provisionedBy')" = "sdk" ] || { echo "FAIL: phase 1: the topic is not on the SDK route" >&2; exit 1; }
[ "$(record "${TOPIC_LOGICAL_ID}" '.physicalId')" = "${TOPIC_ARN}" ] || { echo "FAIL: phase 1: the topic's physical id is not ${TOPIC_ARN}" >&2; exit 1; }
SUB0=$(record "QueueSubscription" '.physicalId')
assert_only_recorded "phase 1"

# Marks the topic in place, so a re-created topic shows (DisplayName is not
# carried over by a same-name CreateTopic: measured, go-to-k/cdkd#8229).
mark_topic() {
  aws sns set-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
    --attribute-name DisplayName --attribute-value "${MARKER}"
}
# The topic's DisplayName; a failed read returns 1, never an empty value
# that would read as "re-created".
topic_display_name() {
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
    --query Attributes.DisplayName --output text || return 1
}
MARKER="cdkd-integ-8229-marker"

recreate() { # usage: recreate <phase> <flag> <expected provisionedBy> <previous subscription>
  mark_topic
  local shown
  shown=$(topic_display_name) || { echo "FAIL: $1: get-topic-attributes failed" >&2; exit 1; }
  [ "${shown}" = "${MARKER}" ] || { echo "FAIL: $1 premise: the marker did not land on the topic" >&2; exit 1; }
  local out
  # A rejected recreate must leave both the topic and its subscription intact.
  if out=$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    "$2" "${TOPIC_LOGICAL_ID}" --yes 2>&1); then
    echo "FAIL: $1: recreated an unreviewed topic without consent" >&2
    exit 1
  fi
  if ! grep -Fq -- '--force-stateful-recreation' <<<"${out}" || ! grep -Fq 'NamedTopic (AWS::SNS::Topic) — replacing this type may lose data' <<<"${out}"; then
    printf 'FAIL: %s: expected the unreviewed topic refusal, got %s\n' "$1" "${out}" >&2
    exit 1
  fi
  shown=$(topic_display_name) || { echo "FAIL: $1: cannot read refused topic" >&2; exit 1; }
  [ "${shown}" = "${MARKER}" ] || { echo "FAIL: $1: refusal changed the topic" >&2; exit 1; }
  assert_only_recorded "$1 refusal"
  out=$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    "$2" "${TOPIC_LOGICAL_ID}" --force-stateful-recreation --yes 2>&1) || {
    printf '%s\n' "${out}" >&2
    echo "FAIL: $1: the $2 deploy failed" >&2
    exit 1
  }
  printf '%s\n' "${out}"
  [ "$(record "${TOPIC_LOGICAL_ID}" '.provisionedBy')" = "$3" ] || { echo "FAIL: $1: the topic record is not provisionedBy=$3" >&2; exit 1; }
  [ "$(record "${TOPIC_LOGICAL_ID}" '.physicalId')" = "${TOPIC_ARN}" ] || { echo "FAIL: $1 premise: the recreate changed the topic's ARN; a fixed name must keep it" >&2; exit 1; }
  # PREMISE: the topic really was deleted and created again.
  shown=$(topic_display_name) || { echo "FAIL: $1: get-topic-attributes failed after the recreate" >&2; exit 1; }
  [ "${shown}" != "${MARKER}" ] || { echo "FAIL: $1 premise: the topic still carries the marker; it was not re-created" >&2; exit 1; }
  local now
  now=$(record "QueueSubscription" '.physicalId')
  [ "${now}" != "$4" ] || { echo "FAIL: $1 premise: the subscription was not re-created (still $4)" >&2; exit 1; }
  assert_only_recorded "$1"
  assert_gone "$1: the old subscription $4 is still readable" \
    aws sns get-subscription-attributes --subscription-arn "$4" --region "${REGION}"
}

echo "==> Phase 2: THE ARM -- recreate the named topic on Cloud Control (old topic deleted by the SDK provider)"
recreate "phase 2" --recreate-via-cc-api cc-api "${SUB0}"
SUB1=$(record "QueueSubscription" '.physicalId')

echo "==> Phase 3: THE ARM -- recreate it back on the SDK provider (old topic deleted through Cloud Control)"
recreate "phase 3" --recreate-via-sdk-provider sdk "${SUB1}"
SUB2=$(record "QueueSubscription" '.physicalId')

echo "==> Phase 4: Destroy -- no subscription of the topic is left"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "SNS topic ${TOPIC_ARN} survived destroy" \
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
for sub in "${SUB0}" "${SUB1}" "${SUB2}"; do
  assert_gone "subscription ${sub} survived destroy" \
    aws sns get-subscription-attributes --subscription-arn "${sub}" --region "${REGION}"
done
LEFT=$(account_wide_subscriptions) || { echo "FAIL: phase 4: list-subscriptions failed" >&2; exit 1; }
[ -z "${LEFT}" ] || { echo "FAIL: phase 4: subscriptions of ${TOPIC_ARN} still listed after destroy: ${LEFT}" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

echo "[verify] PASS — recreate-sns-topic-subscriptions (a named topic's recreate leaves no old subscription live)"
