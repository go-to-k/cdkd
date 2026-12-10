#!/usr/bin/env bash
# verify.sh — standalone `AWS::SNS::Subscription` UPDATE integ (issues #1967,
# #4853).
#
# `SNSSubscriptionProvider.update` applies a mutable attribute edit IN PLACE
# with `SetSubscriptionAttributes` (#4853), as CloudFormation does.
#
#   Phase 1 (create): RawMessageDelivery=false, FilterPolicy {kind:[a]}.
#   Phase 2 (CDKD_TEST_UPDATE=raw-delivery,filter-b): the REGRESSION arm for
#     #4853 — RawMessageDelivery true and FilterPolicy {kind:[b]} reach AWS on
#     the SAME subscription: its ARN, cdkd's record and the Output are
#     unchanged, and the topic holds exactly one subscription. A binary
#     without #4853 is RED here (the ARN changes: it unsubscribed and
#     subscribed again).
#   Phase 2a (+body-scope): FilterPolicyScope MessageBody alone, in place.
#   Phase 2d (+dlq,delivery): a RedrivePolicy to the always-present DLQ and a
#     DeliveryPolicy, in place.
#   Phase 2b (+drop-filter, dlq and delivery gone): FilterPolicy, its scope,
#     the RedrivePolicy and the DeliveryPolicy removed from the template (the
#     synthesized template is checked to lack the DeliveryPolicy key): the
#     policy is cleared on the
#     live subscription and its scope reset (SNS keeps a scope it no longer
#     lists, #7677), and so
#     is the RedrivePolicy, which SNS clears only with the value omitted
#     (#6835), and the DeliveryPolicy, cleared the same way instead of
#     re-creating the subscription (#7538), same ARN.
#   Phase 2c (filter-c, drop-filter gone): a FilterPolicy on the message
#     body added to the subscription 2b left with no policy and the default
#     scope. `cdkd diff` must report the
#     replacement the provider makes (#6509); `--fail-on=destructive` must
#     fail; the deploy re-creates the subscription (new ARN) with kind=c and
#     the MessageBody scope.
#   Phase 2s (filter-c + fail-after, after 2): the policy-and-scope re-create
#     in a deploy a later resource fails (go-to-k/cdkd#8001). The provider
#     unsubscribed first, so the rollback deletes the new subscription first and
#     re-creates phase 2's (policy b on the attributes); re-creating first
#     collided and the rollback failed.
#   Phase 2r (filter-c + fail-after, before 2c): the same from 2b's state. The
#     rollback restores 2b's subscription (no policy), state records none, and
#     drift is clean. Before #8001 the rollback adopted the new subscription
#     with policy c (#6731).
#   Phase 2e (go-to-k/cdkd#7677): 2c's MessageBody filter dropped again, then
#     a policy with NO scope (filter-d) added: both in place, and the policy
#     must filter the message ATTRIBUTES (before the fix SNS applied it under
#     the hidden MessageBody scope the drop left behind).
#   Phase 3 (unreadable record): the state physicalId is rewritten to a
#     malformed subscription ARN; the in-place path's readback is refused, so
#     cdkd fails the deploy WITHOUT unsubscribing or subscribing anything.
#     (The #1967 thrown-delete abort sits on the replacement path, which an
#     attribute edit no longer takes; unit tests pin it.)
#   Phase 4 (repair + destroy): restore the real ARN, `cdkd destroy`, leak check.
#
# ## Why the mutated property is `RawMessageDelivery` and not `Endpoint`
#
# MEASURED. `Endpoint` / `Protocol` / `TopicArn` are `createOnlyProperties` in
# the live CloudFormation registry (`aws cloudformation describe-type
# --type-name AWS::SNS::Subscription` returns exactly those three), and
# `diff-calculator.ts` applies that schema wherever `ReplacementRulesRegistry`
# has no opinion — it has none for this type. A createOnly change therefore sets
# `requiresReplacement`, which routes to `deploy-engine.ts`'s own replacement
# branch (`if (needsReplacement)`, line ~3501); the engine's ONLY
# `provider.update()` call site (line ~4047) sits in the `else` of that same
# `if`. An endpoint-change fixture would execute not one line of the method
# under test while looking exactly like a test of it.
#
# ## Why phase 3 asserts the failure REASON and not the AWS end state
#
# Also measured, against real SNS:
#
#   - `Subscribe` is idempotent for an identical (topic, protocol, endpoint)
#     with identical attributes: it returns the SAME SubscriptionArn and the
#     topic still holds ONE subscription.
#   - `Subscribe` for an identical (topic, protocol, endpoint) with DIFFERENT
#     attributes is REFUSED: `InvalidParameter ... Subscription already exists
#     with different attributes`.
#
# Since topic / protocol / endpoint are exactly the three createOnly properties,
# any change that reaches `update()` leaves all three identical — so the
# "two live subscriptions" outcome #1967 describes CANNOT occur on this path;
# SNS itself enforces uniqueness. Pre-fix, this phase failed too, but with SNS's
# confusing `already exists with different attributes` from the create. The
# discriminator is therefore that cdkd's own refusal is reported AND that SNS's
# message is ABSENT — i.e. the `Subscribe` was never issued. Asserting only the
# AWS end state would pass against the defect.
#
# LEAK SAFETY. Phase 3 deliberately leaves a malformed physicalId in state, and
# `cdkd state destroy` cannot clear it (a malformed subscription ARN answers
# `InvalidParameter`, not `NotFound`, so the delete throws every time). `cleanup`
# therefore deletes the topic and queue DIRECTLY by their real, deterministic
# names and drops the record with `state orphan --force`, and is armed on
# EXIT / INT / TERM in the exiting form with the rc seeded before arming. The
# happy path repairs state and runs a real `cdkd destroy` instead, so the
# `integ-destroy` gate still sees a clean cdkd teardown.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1
#
# BSD-portable (macOS): no `grep -P`, no `date -d`, no GNU-only flags.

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

STACK="CdkdSnsSubscriptionUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SUB_TYPE="AWS::SNS::Subscription"

# Must match lib/sns-subscription-update-stack.ts. Explicit physical names, so
# every assertion below reads AWS by real name rather than by logical id.
TOPIC_NAME="cdkd-sub-update-topic"
QUEUE_NAME="cdkd-sub-update-queue"
DLQ_NAME="cdkd-sub-update-dlq"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Per-run scratch for the state documents this fixture rewrites and pushes back
# to S3. A fixed /tmp path cross-wires two overlapping runs, which for THESE
# documents is the worst possible thing to share. Removed by `cleanup`.
#
# **Created AFTER the pre-run `cleanup` call, deliberately — see the rule on
# `cleanup` below.** Left at the top of the file (where a reader looks for the
# constants) it was created, then destroyed by the pre-run sweep seconds later,
# and phase 3's first write died on a directory that no longer existed.
WORKDIR=""

# Populated after the account lookup; cleanup tolerates them being empty.
TOPIC_ARN=""
QUEUE_ARN=""

# **A `cleanup` that ALSO runs pre-run must not destroy anything the run then
# needs.** This one is called three ways — once explicitly before phase 1 to
# sweep a previous run's leftovers, once by the EXIT trap, and once by the
# INT / TERM traps — so every line in it runs at least twice, and the pre-run
# call happens BEFORE the phases have built anything. AWS resources are safe
# because creating them IS a phase; a local scratch directory computed at
# variable-definition time is NOT, which is exactly how `WORKDIR` broke. The
# rule generalises: anything `cleanup` removes must either be re-created by a
# phase, or be created after the pre-run call.
cleanup() {
  echo "==> Cleanup: deleting topic + queue directly, then dropping the record"
  set +eu
  # AWS FIRST, by deterministic name. Deleting the topic removes its
  # subscriptions, including one this fixture can no longer address.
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
    # `state destroy` cannot clear a record whose subscription physicalId is
    # malformed (phase 3 writes one on purpose); `state orphan` is the drop that
    # always works, and is the remedy cdkd's own abort message names.
    node "${LOCAL_DIST}" state orphan "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --force
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  # Guarded on the mktemp prefix so a mis-set variable cannot widen this.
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

# Only now — the sweep above would have deleted it (see the rule on `cleanup`).
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-sub-update.XXXXXX")"

# --- shared readers ---------------------------------------------------------
# Read AWS by the topic's REAL ARN, never through cdkd state, so a cdkd bug
# cannot make its own assertion pass.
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
  # The `Arn` ATTRIBUTE the provider records (issue 3329) — NOT the physicalId.
  # They hold the same value on a healthy record, which is exactly why this reads
  # the attribute explicitly: asserting the physicalId would pass whether or not
  # the attribute was ever written, and that is the state this fixture missed
  # before go-to-k/cdkd#3355's review.
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
    | jq -r --arg t "${SUB_TYPE}" \
      '[.resources | to_entries[] | select(.value.resourceType == $t) | .value.attributes.Arn] | first // ""'
}
state_output() { # usage: state_output <OutputKey>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
    | jq -r --arg k "$1" '.outputs[$k] // ""'
}
# `ListSubscriptionsByTopic` LAGS an `Unsubscribe`, so a bare read straight after
# a replacement can still show the old subscription beside the new one. Read once
# and you report a DUPLICATE — i.e. you accuse the fix of the exact defect it
# removed — for what is only eventual consistency. Poll instead, and say which of
# the two the run actually saw.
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

# --- Phase 1: create --------------------------------------------------------
echo "==> Phase 1: deploy (standalone subscription, RawMessageDelivery=false)"
# `--strict-getatt` is what makes the Output assertion below DISCRIMINATING
# rather than confirmatory (issue 3329). Without it the Output resolves through
# `guardedPhysicalIdFallback` too — this type's physical id IS the subscription
# ARN — so it would pass with the attribute never recorded. The flag fails the
# deploy on ANY fallback regardless of shape, so a pre-change binary hard-fails
# here. Safe for this stack: the only other `Fn::GetAtt` is `Queue.Arn`, which
# `docs/_generated/sdk-attr-coverage.md` records as cached.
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
# The Arn ATTRIBUTE + the Fn::GetAtt Output that reads it (issue 3329). Before
# that change the provider recorded `attributes: {}` and the Output resolved
# through `guardedPhysicalIdFallback`; both are asserted because the Output alone
# would pass under the fallback too.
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

# --- Phase 2: the REGRESSION arm (#4853) -----------------------------------
# `RawMessageDelivery` and `FilterPolicy` are mutable, so the engine hands this
# to `SNSSubscriptionProvider.update()`, which must apply both IN PLACE.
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

# --- Phase 2s: a policy-and-scope replacement rolled back (go-to-k/cdkd#8001) --
# From phase 2 (policy b on the message attributes), policy c on the message
# body needs both attributes at once, which the provider does by unsubscribing
# and subscribing again (DELETE first). The deploy then fails on Breaker. The
# rollback must delete the NEW subscription first and re-create the old one:
# re-creating it first is refused ("Subscription already exists with different
# attributes"), which left the new filter live and the rollback failed.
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
# Sentinel: the subscription was replaced at all, whatever the rollback did.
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
# Phase 2 declared no dead-letter queue and no delivery policy; the re-create
# must not carry the failed deploy's view of either.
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
# The re-create minted a new ARN; the later phases read this one.
SUB_ARN_1="${SUB_ARN_2S}"

# --- Phase 2a: a scope-only edit ---------------------------------------------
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

# --- Phase 2d: a dead-letter queue added (#6835) -----------------------------
# 2b then drops it with the filter; SNS clears a RedrivePolicy only with the
# value omitted, and refused the empty string cdkd used to send there.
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
# The baseline the 2b removal arm reads (#7538): the policy is live.
DELIVERY_2D=$(delivery_retries_of "${SUB_ARN_1}")
if [ "${DELIVERY_2D}" != "3" ]; then
  echo "FAIL: phase 2d: DeliveryPolicy healthyRetryPolicy.numRetries is '${DELIVERY_2D}', expected 3" >&2
  exit 1
fi
echo "    OK: RedrivePolicy -> ${DLQ_ARN} and DeliveryPolicy (numRetries 3) on ${SUB_ARN_1}"

# --- Phase 2b: attributes dropped from the template --------------------------
echo "==> Phase 2b: remove FilterPolicy, its scope, RedrivePolicy and DeliveryPolicy from the template (reset in place)"
# The removal arm's premise (#7538): the 2b template genuinely LACKS the key.
# Under WORKDIR, so `cleanup` removes it on any exit.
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

# --- Phase 2r: the same re-create in a deploy that then fails (#6731, #8001) --
# The provider re-creates the subscription (delete, then Subscribe with policy
# c on the message body), then Breaker fails the deploy. The rollback deletes
# the new subscription first and re-creates 2b's, so AWS and state both hold no
# policy afterwards.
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
# Sentinel: the subscription's replacement line, present whatever the rollback did.
grep -qF 'Resource StandaloneSubscription was replaced' <<<"${FAIL_TEXT_2R}" \
  || { echo "FAIL: phase 2r premise: no replacement line for StandaloneSubscription (wording drift?)" >&2; printf '%s\n' "${FAIL_TEXT_2R}" >&2; exit 1; }
# go-to-k/cdkd#8001: the provider unsubscribed first, so the rollback deletes the
# new subscription first and re-creates 2b's (no policy). Before #8001 it
# re-created first, and SNS answered with the LIVE new subscription, which the
# rollback adopted with the failed deploy's policy c (#6731).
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
# 2c reads the subscription the arm left.
SUB_ARN_1=$(sub_arn)

# --- Phase 2c: a policy and scope change in one deploy (#6509) ---------------
# After 2b the subscription has no policy and the default scope (#7677 resets
# it). A policy on the message body then needs both attributes
# set, which the provider does by re-creating the subscription (Subscribe sets
# the pair together). The diff must say "replacement", not "update".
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
# Sentinel: the resource row itself, independent of the note under it.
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

CDKD_TEST_UPDATE=raw-delivery,filter-b,body-scope,filter-c node "${LOCAL_DIST}" deploy "${STACK}" \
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
# Later phases follow the subscription the replacement created.
SUB_ARN_1="${SUB_ARN_2C}"
SUB_ARN_2="${SUB_ARN_2C}"

# --- Phase 2e: a scope-less policy after a dropped MessageBody filter (#7677) -
# SNS keeps a subscription's scope while it holds no policy but stops listing
# it, and applies the next policy under it. Dropping 2c's MessageBody filter
# must reset the scope, so a later policy with no declared scope filters the
# message attributes, as the template (and CloudFormation's default) says.
# The fix has two halves (reset on removal, default scope sent before a policy
# added to a subscription holding none); either alone turns this phase green,
# and the API cannot show a hidden scope, so each half is pinned by unit tests
# (sns-subscription-hidden-scope-7677, sns-subscription-in-place-update-4853).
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

# --- Phase 3: an unreadable record ---------------------------------------
# A malformed subscription ARN makes SNS answer `InvalidParameter` (measured
# for `Unsubscribe`; `GetSubscriptionAttributes` validates the same ARN) —
# not `NotFoundException`, so the in-place path's readback refuses, and cdkd
# must fail the deploy without unsubscribing or subscribing anything.
echo "==> Phase 3: corrupt the recorded physicalId so the readback is refused"
# Checked at a USE (phase 2b's synth is the first) rather than only at creation: that is where a
# re-ordering of the pre-run cleanup bites, and without it the failure is a bare
# `No such file or directory` from a redirect 200 lines from the cause.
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
# Assert against a COLOR-STRIPPED copy: cdkd always emits ANSI (colors.ts has no
# TTY check), and a warn line is wrapped whole, but the summary numbers are
# wrapped individually — a literal grep across one would silently never match.
DEPLOY_TXT=$(printf '%s' "${DEPLOY_OUT}" | sed $'s/\033\[[0-9;]*m//g')

if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: phase 3: deploy exited 0 with an unreadable recorded subscription" >&2
  exit 1
fi
echo "    OK: deploy exited ${DEPLOY_RC}"

# Two INDEPENDENT markers from different producers, so "the condition did not
# occur" stays distinguishable from "the wording moved and the grep went blind":
# cdkd's own refusal, and SNS's `Invalid parameter` it wraps.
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

# No replacement was attempted: `Failed to delete old subscription` is logged
# only by the replacement path's Unsubscribe.
if grep -q 'Failed to delete old subscription' <<<"${DEPLOY_TXT}"; then
  echo "FAIL: phase 3: cdkd attempted the replacement's Unsubscribe after the refused readback" >&2
  exit 1
fi

# THE discriminator. Pre-fix, cdkd went on to `Subscribe` while the old
# subscription was still live; SNS answers that with `InvalidParameter ...
# Subscription already exists with different attributes` (measured), so the
# deploy failed either way and the AWS end state is identical. Only the ABSENCE
# of SNS's message proves the create was never issued. SNS's text reaches only
# the debug log since go-to-k/cdkd#2319 (this deploy is not --verbose), so the
# create wrap's own prefix is the marker that is printed.
if grep -qE 'already exists with different attributes|Failed to create SNS subscription' <<<"${DEPLOY_TXT}"; then
  echo "FAIL: phase 3: cdkd issued a Subscribe after the refused readback." >&2
  echo "    SNS refused it ('already exists with different attributes'): the create" >&2
  echo "    must not be attempted at all." >&2
  exit 1
fi
echo "    OK: no Subscribe was issued"

# ...and the live subscription is untouched.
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

# --- Phase 4: repair + destroy ---------------------------------------------
# The record still carries the malformed ARN, which `cdkd destroy` cannot
# address. Repair it from AWS so the destroy under test is a REAL cdkd destroy
# (the `integ-destroy` gate needs one) rather than the trap's direct deletes.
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
