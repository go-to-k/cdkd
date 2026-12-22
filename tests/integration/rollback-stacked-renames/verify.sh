#!/usr/bin/env bash
# verify.sh — `cdkd rollback` over two kept `--no-rollback` renames leaves no
# old copy to delete in state (issue #8842).
#
#   1. baseline deploy: a queue, a topic, a rule and a subscription, suffix `a`;
#   2. suffix `b`, then suffix `c`, each deployed `--no-rollback` with a queue
#      AWS refuses: both old copies stay, listed in `supersededResources`;
#   3. the first subscription is deleted by hand, then one `cdkd rollback`:
#      the `a` copies are back, `b` and `c` are gone, the subscription is
#      re-created under a new id, and `supersededResources` is empty;
#   4. another owner (this script, through the AWS CLI) takes the `b` names and
#      queues a message; `cdkd diff` lists nothing to delete, and a deploy with
#      no change leaves the other owner's resources alone;
#   5. destroy.
#
# Before the fix the `b` entries came back in the rollback's last save, and the
# deploy of phase 4 deleted the other owner's queue, topic and rule.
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

STACK="CdkdRollbackStackedRenamesExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PREFIX="cdkd-integ-8842"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-8842-stacked-renames.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi
ACCT="$(aws sts get-caller-identity --query Account --output text)"

queue_url() { echo "https://sqs.${REGION}.amazonaws.com/${ACCT}/${PREFIX}-q-$1"; }
topic_arn() { echo "arn:aws:sns:${REGION}:${ACCT}:${PREFIX}-t-$1"; }
rule_name() { echo "${PREFIX}-r-$1"; }

# By name: a copy a failed phase left may be in no state record.
delete_named_copies() {
  local s
  for s in a b c; do
    aws sqs delete-queue --region "${REGION}" --queue-url "$(queue_url "${s}")" >/dev/null 2>&1 || true
    aws sns delete-topic --region "${REGION}" --topic-arn "$(topic_arn "${s}")" >/dev/null 2>&1 || true
    aws events delete-rule --region "${REGION}" --name "$(rule_name "${s}")" >/dev/null 2>&1 || true
  done
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local arn
  rm -f "${LOG}"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for arn in $(aws sns list-subscriptions-by-topic --region "${REGION}" \
    --topic-arn "arn:aws:sns:${REGION}:${ACCT}:${PREFIX}-hub" \
    --query 'Subscriptions[].SubscriptionArn' --output text 2>/dev/null); do
    aws sns unsubscribe --region "${REGION}" --subscription-arn "${arn}" >/dev/null 2>&1 || true
  done
  aws sns delete-topic --region "${REGION}" --topic-arn "arn:aws:sns:${REGION}:${ACCT}:${PREFIX}-hub" >/dev/null 2>&1 || true
  delete_named_copies
  for k in state.json lock.json rollback-journal.json; do
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/${k}" >/dev/null 2>&1 || true
  done
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

# Runs a cdkd command with stdin closed (no terminal), capturing its exit code
# into RC and its combined output into ${LOG}.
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

expect_rc() { # usage: expect_rc <code> <what>
  [ "${RC}" = "$1" ] || fail_log "$2: expected exit $1, got ${RC}"
}

expect_no_log() { # usage: expect_no_log <fixed string>
  if grep -qF -- "$1" "${LOG}"; then fail_log "output unexpectedly contains: $1"; fi
}

# The superseded entries' logical ids, sorted.
superseded_logical_ids() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const rows = JSON.parse(s).supersededResources ?? [];
      console.log(rows.map((r) => r.logicalId).sort().join(","));
    });'
}

recorded_id() { # usage: recorded_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      console.log(JSON.parse(s).resources[process.argv[1]].physicalId);
    });' "$1"
}

assert_copies_live() { # usage: assert_copies_live <suffix> <what>
  aws sqs get-queue-attributes --region "${REGION}" --queue-url "$(queue_url "$1")" --attribute-names QueueArn >/dev/null \
    || { echo "FAIL: $2: queue $1 is not in AWS" >&2; exit 1; }
  aws sns get-topic-attributes --region "${REGION}" --topic-arn "$(topic_arn "$1")" >/dev/null \
    || { echo "FAIL: $2: topic $1 is not in AWS" >&2; exit 1; }
  aws events describe-rule --region "${REGION}" --name "$(rule_name "$1")" >/dev/null \
    || { echo "FAIL: $2: rule $1 is not in AWS" >&2; exit 1; }
}

# A queue deleted moments ago can still answer for about a minute.
assert_copies_gone() { # usage: assert_copies_gone <suffix> <what>
  local i
  for i in $(seq 1 18); do
    gone_probe aws sqs get-queue-url --region "${REGION}" --queue-name "${PREFIX}-q-$1" && break
    sleep 5
  done
  for i in $(seq 1 6); do
    gone_probe aws sns get-topic-attributes --region "${REGION}" --topic-arn "$(topic_arn "$1")" \
      && gone_probe aws events describe-rule --region "${REGION}" --name "$(rule_name "$1")" && break
    sleep 5
  done
  assert_gone "$2: queue $1 is still in AWS" \
    aws sqs get-queue-url --region "${REGION}" --queue-name "${PREFIX}-q-$1"
  assert_gone "$2: topic $1 is still in AWS" \
    aws sns get-topic-attributes --region "${REGION}" --topic-arn "$(topic_arn "$1")"
  assert_gone "$2: rule $1 is still in AWS" \
    aws events describe-rule --region "${REGION}" --name "$(rule_name "$1")"
}

echo "==> Phase 1: baseline deploy (suffix a)"
CDKD_TEST_SUFFIX=a run_cdkd deploy "${STACK}" --yes
expect_rc 0 "baseline deploy"
assert_copies_live a "after the baseline deploy"
FIRST_SUBSCRIPTION="$(recorded_id Subscription)"

echo "==> Phase 2: two renames that fail under --no-rollback (a -> b -> c)"
for suffix in b c; do
  CDKD_TEST_SUFFIX="${suffix}" CDKD_TEST_FAIL=1 run_cdkd deploy "${STACK}" \
    --no-rollback --force-stateful-recreation --yes
  [ "${RC}" != "0" ] || fail_log "the deploy with the refused queue succeeded (suffix ${suffix})"
  assert_copies_live "${suffix}" "after the failed rename to ${suffix}"
done
for suffix in a b; do assert_copies_live "${suffix}" "kept old copies"; done
[ "$(superseded_logical_ids)" = "Queue,Queue,Rule,Rule,Subscription,Subscription,Topic,Topic" ] \
  || { echo "FAIL: state does not keep both old copies: $(superseded_logical_ids)" >&2; exit 1; }

echo "==> Phase 3: one rollback over both"
aws sns unsubscribe --region "${REGION}" --subscription-arn "${FIRST_SUBSCRIPTION}"
for i in $(seq 1 12); do
  gone_probe aws sns get-subscription-attributes --region "${REGION}" \
    --subscription-arn "${FIRST_SUBSCRIPTION}" && break
  [ "${i}" != "12" ] || { echo "FAIL: premise: the unsubscribed subscription still answers" >&2; exit 1; }
  sleep 5
done
CDKD_TEST_SUFFIX=a run_cdkd rollback "${STACK}" --yes
expect_rc 0 "cdkd rollback"
assert_copies_live a "after the rollback"
assert_copies_gone b "after the rollback"
assert_copies_gone c "after the rollback"
RESTORED_SUBSCRIPTION="$(recorded_id Subscription)"
[ "${RESTORED_SUBSCRIPTION}" != "${FIRST_SUBSCRIPTION}" ] \
  || { echo "FAIL: premise: the subscription deleted by hand was not re-created" >&2; exit 1; }
aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "${RESTORED_SUBSCRIPTION}" >/dev/null
LEFT="$(superseded_logical_ids)"
[ -z "${LEFT}" ] || { echo "FAIL: state still lists old copies to delete: ${LEFT}" >&2; exit 1; }

echo "==> Phase 4: another owner takes the b names"
# SQS refuses a deleted queue's name for 60 seconds.
for i in $(seq 1 18); do
  aws sqs create-queue --region "${REGION}" --queue-name "${PREFIX}-q-b" >/dev/null 2>"${LOG}" && break
  [ "${i}" != "18" ] || fail_log "could not create the other owner's queue"
  sleep 5
done
aws sns create-topic --region "${REGION}" --name "${PREFIX}-t-b" >/dev/null
aws events put-rule --region "${REGION}" --name "$(rule_name b)" --state DISABLED \
  --event-pattern '{"source":["cdkd.integ.8842.other"]}' >/dev/null
aws sqs send-message --region "${REGION}" --queue-url "$(queue_url b)" --message-body kept >/dev/null
CDKD_TEST_SUFFIX=a run_cdkd diff "${STACK}" --fail
expect_rc 0 "diff --fail after the rollback"
expect_no_log "an earlier deploy replaced, to delete"
CDKD_TEST_SUFFIX=a run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy with no change"
expect_no_log "superseded by an earlier deploy..."
assert_copies_live b "the other owner's resources after a deploy with no change"
BODY="$(aws sqs receive-message --region "${REGION}" --queue-url "$(queue_url b)" \
  --wait-time-seconds 20 --query 'Messages[0].Body' --output text)"
[ "${BODY}" = "kept" ] || { echo "FAIL: the other owner's message is gone (got: ${BODY})" >&2; exit 1; }

echo "==> Phase 5: destroy"
CDKD_TEST_SUFFIX=a node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_copies_live b "the other owner's resources after the destroy"
assert_copies_gone a "after the destroy"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
delete_named_copies
assert_copies_gone b "after deleting the other owner's resources"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — a rollback over stacked renames leaves no old copy to delete"
