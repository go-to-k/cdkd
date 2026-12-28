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

STACK="CdkdRollbackStackedUpdatesExample"
REGION="${AWS_REGION:-us-east-1}"
PREFIX="cdkd-integ-9601"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-9601-stacked-updates.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi
ACCT="$(aws sts get-caller-identity --query Account --output text)"
PAIRS="top child"

topic_arn() { echo "arn:aws:sns:${REGION}:${ACCT}:${PREFIX}-$1"; }
queue_url() { echo "https://sqs.${REGION}.amazonaws.com/${ACCT}/${PREFIX}-$1"; }
subscription_arn() {
  aws sns list-subscriptions-by-topic --region "${REGION}" --topic-arn "$(topic_arn "$1")" \
    --query 'Subscriptions[].SubscriptionArn' --output text
}
state_keys() {
  aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}" \
    --query 'Contents[].Key' --output text | tr '\t' '\n' |
    grep -E "^cdkd/${STACK}(~[^/]+)?/${REGION}/(state|lock|rollback-journal)\.json$" || true
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local pair arn key
  rm -f "${LOG}"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for pair in ${PAIRS}; do
    for arn in $(subscription_arn "${pair}" 2>/dev/null); do
      aws sns unsubscribe --region "${REGION}" --subscription-arn "${arn}" >/dev/null 2>&1 || true
    done
    aws sns delete-topic --region "${REGION}" --topic-arn "$(topic_arn "${pair}")" >/dev/null 2>&1 || true
    aws sqs delete-queue --region "${REGION}" --queue-url "$(queue_url "${pair}")" >/dev/null 2>&1 || true
  done
  for key in $(state_keys 2>/dev/null); do
    aws s3 rm "s3://${STATE_BUCKET:-}/${key}" >/dev/null 2>&1 || true
  done
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

run_cdkd() {
  RC=0
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    </dev/null >"${LOG}" 2>&1 || RC=$?
}
fail_log() { # usage: fail_log <message>
  echo "FAIL: $1" >&2
  cat "${LOG}" >&2
  exit 1
}
display_name() {
  aws sns get-topic-attributes --region "${REGION}" --topic-arn "$(topic_arn "$1")" \
    --query Attributes.DisplayName --output text
}
raw_delivery() {
  local arn
  arn="$(subscription_arn "$1")"
  aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "${arn}" \
    --query Attributes.RawMessageDelivery --output text
}
expect_pairs() { # usage: expect_pairs <display name> <raw delivery> <what>
  local pair name raw
  for pair in ${PAIRS}; do
    name="$(display_name "${pair}")"
    raw="$(raw_delivery "${pair}")"
    [ "${name}" = "$1" ] || fail_log "$3: topic ${pair} is named '${name}', not '$1'"
    [ "${raw}" = "$2" ] || fail_log "$3: subscription ${pair} has raw delivery '${raw}', not '$2'"
  done
}

stacked_updates() { # usage: stacked_updates <label> <raw delivery after the second deploy> [deploy flag...]
  local label="$1" raw="$2" journal
  shift 2
  echo "==> ${label}"
  CDKD_TEST_DISPLAY=second CDKD_TEST_FAIL=1 run_cdkd deploy "${STACK}" --no-rollback --yes
  [ "${RC}" != "0" ] || fail_log "${label}: the first deploy with the refused queue succeeded"
  expect_pairs second false "${label}: premise, after the first deploy"
  CDKD_TEST_DISPLAY=second CDKD_TEST_RAW=1 CDKD_TEST_FAIL=1 run_cdkd deploy "${STACK}" "$@" --yes
  [ "${RC}" != "0" ] || fail_log "${label}: the second deploy with the refused queue succeeded"
  expect_pairs second "${raw}" "${label}: premise, after the second deploy"
  journal="$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" - |
    jq -c '[.segments[] | [([.operations[].logicalId] | sort), (.supersededLogicalIds // [])]]')"
  echo "    journal: ${journal}"
  grep -q '"Subscription"' <<<"${journal}" ||
    fail_log "${label}: premise: the journal does not name the subscription the second deploy wrote"

  run_cdkd rollback "${STACK}" --yes
  if grep -qF "Not rolling back this journal segment" "${LOG}"; then
    fail_log "${label}: a resource the newer rollback put back stopped the older one (issue #9601)"
  fi
  [ "${RC}" = "0" ] || fail_log "${label}: cdkd rollback exited ${RC}"
  expect_pairs first false "${label}: after cdkd rollback"
  run_cdkd diff "${STACK}" --fail
  [ "${RC}" = "0" ] || fail_log "${label}: diff --fail exited ${RC} after the rollback"
}

echo "==> Phase 1: baseline deploy"
run_cdkd deploy "${STACK}" --yes
[ "${RC}" = "0" ] || fail_log "baseline deploy exited ${RC}"
expect_pairs first false "after the baseline deploy"

stacked_updates "Phase 2: the second failed deploy rolls back by itself, then cdkd rollback" false
stacked_updates "Phase 3: one cdkd rollback over both failed deploys" true --no-rollback

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for pair in ${PAIRS}; do
  # A queue deleted moments ago can still answer for about a minute.
  for _ in $(seq 1 18); do
    gone_probe aws sqs get-queue-url --region "${REGION}" --queue-name "${PREFIX}-${pair}" && break
    sleep 5
  done
  assert_gone "queue ${pair} is still in AWS" \
    aws sqs get-queue-url --region "${REGION}" --queue-name "${PREFIX}-${pair}"
  assert_gone "topic ${pair} is still in AWS" \
    aws sns get-topic-attributes --region "${REGION}" --topic-arn "$(topic_arn "${pair}")"
done
LEFT="$(state_keys)"
[ -z "${LEFT}" ] || { echo "FAIL: state is left after the destroy: ${LEFT}" >&2; exit 1; }

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — cdkd rollback finishes over two failed updates in a row, in a stack and its nested stack"
