#!/usr/bin/env bash

set -euo pipefail

# The `aws` prefix guard matters: a shell "command not found" would match the not-found signature
# and pass.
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

STACK="CdkdCcToSdkRerouteExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TOPIC_NAME="${STACK}-topic"
LOGICAL_ID=""
LOCAL_DIST="${PWD}/../../../dist/cli.js"

record() { # usage: record <jq-expression-over-the-resource-object>
  local json key
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  key=$(printf '%s' "${json}" | jq -r --arg p "${LOGICAL_ID}" \
    '.resources | keys[] | select(startswith($p))' | head -1)
  [ -n "${key}" ] || { echo "FAIL: no state resource whose logical id starts with ${LOGICAL_ID}" >&2; exit 1; }
  printf '%s' "${json}" | jq -r --arg k "${key}" ".resources[\$k] | $1"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  ACCT=$(aws sts get-caller-identity --query Account --output text 2>/dev/null || true)
  if [ -n "${ACCT}" ]; then
    aws sns delete-topic --topic-arn "arn:aws:sns:${REGION}:${ACCT}:${TOPIC_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    # `deployments/` is append-only run history and is deliberately kept.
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
echo "==> Pre-run cleanup"; cleanup

node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null 2>&1
TEMPLATE="cdk.out/${STACK}.template.json"
[ -f "${TEMPLATE}" ] || { echo "FAIL: no synth template at ${TEMPLATE}" >&2; exit 1; }
LOGICAL_ID=$(jq -r '.Resources | to_entries[] | select(.value.Type == "AWS::SNS::Topic") | .key' "${TEMPLATE}" | head -1)
[ -n "${LOGICAL_ID}" ] || { echo "FAIL: no AWS::SNS::Topic in ${TEMPLATE}" >&2; exit 1; }
echo "==> Resource under test: ${LOGICAL_ID}"

echo "==> Phase 1: Deploy (SDK route by default -- SNS::Topic has no SDK-unwired properties)"
env CDKD_TEST_PHASE=base \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

P0=$(record '.physicalId')
LAYER0=$(record '.provisionedBy')
[ "${LAYER0}" = "sdk" ] || { echo "FAIL: fresh deploy recorded provisionedBy=${LAYER0}, expected sdk" >&2; exit 1; }
echo "    OK: created on the SDK route (${P0})"

max_size() { # usage: max_size <topic-arn> -> the live MaximumMessageSize, or "None"
  aws sns get-topic-attributes --topic-arn "$1" --region "${REGION}" \
    --query 'Attributes.MaximumMessageSize' --output text
}
assert_max_size() { # usage: assert_max_size <phase> <topic-arn> <expected>
  local got
  got="$(max_size "$2")"
  [ "${got}" = "$3" ] || { echo "FAIL: ${1}: MaximumMessageSize on AWS is ${got}, expected $3 (the SDK provider's wire for issue #3413 did not land)" >&2; exit 1; }
}
assert_max_size "phase 1 (SDK create)" "${P0}" 131072
echo "    OK: MaximumMessageSize=131072 reached AWS through CreateTopic"

echo "==> Phase 2: force the resource onto Cloud Control (--recreate-via-cc-api)"
env CDKD_TEST_PHASE=seed \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --recreate-via-cc-api "${LOGICAL_ID}" --force-stateful-recreation --yes

P1=$(record '.physicalId')
LAYER1=$(record '.provisionedBy')
[ "${LAYER1}" = "cc-api" ] || { echo "FAIL: after --recreate-via-cc-api the record says provisionedBy=${LAYER1}, expected cc-api. The seeding step did not seed, so every assertion below would be vacuous." >&2; exit 1; }
[ "${P1}" = "${P0}" ] || { echo "FAIL: the recreate changed the ARN (${P0} -> ${P1}); the topic name is fixed, so this should be impossible and something else moved" >&2; exit 1; }
D_SEED=$(aws sns get-topic-attributes --topic-arn "${P1}" --region "${REGION}" \
  --query 'Attributes.DisplayName' --output text)
[ "${D_SEED}" = "seeded-on-cc" ] || { echo "FAIL: the CC recreate did not reach AWS (DisplayName=${D_SEED}); the record says cc-api but nothing was provisioned" >&2; exit 1; }
assert_max_size "phase 2 (CC recreate)" "${P1}" 131072
echo "    OK: pinned to Cloud Control, id ${P1}, CC write confirmed live"

# Identity witness: the fixed-name ARN survives a replacement, but an unmanaged subscription does
# not.
aws sns subscribe --topic-arn "${P1}" --protocol email \
  --notification-endpoint "cdkd-integ-witness@example.com" --region "${REGION}" >/dev/null
SUBS_BEFORE=$(aws sns list-subscriptions-by-topic --topic-arn "${P1}" --region "${REGION}" \
  --query 'length(Subscriptions)' --output text)
[ "${SUBS_BEFORE}" = "1" ] || { echo "FAIL: identity witness not established (subscriptions=${SUBS_BEFORE}, expected 1)" >&2; exit 1; }
echo "    OK: identity witness attached (1 unmanaged subscription)"

echo "==> Phase 3: the plan ANNOUNCES the return (issue 2719 sub-question 4)"
DIFF_OUT=$(env CDKD_TEST_PHASE=flip \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 || true)
grep -q 'returning to SDK provider' <<<"${DIFF_OUT}" || {
  echo "FAIL: cdkd diff did not announce the routing change. A flip that moves a live resource between provisioning layers must be visible at plan time, not only in a debug log." >&2
  printf '%s\n' "${DIFF_OUT}" >&2
  exit 1
}
grep -q 'via CC API: sticky' <<<"${DIFF_OUT}" && {
  echo "FAIL: cdkd diff still renders the sticky tag for a resource that is about to leave Cloud Control" >&2
  exit 1
}
echo "    OK: plan says 'returning to SDK provider'"

echo "==> Phase 4: --pin-cc-api DECLINES the flip (the escape hatch is real)"
env CDKD_TEST_PHASE=pinned \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --pin-cc-api "${LOGICAL_ID}" --yes
LAYER_PINNED=$(record '.provisionedBy')
[ "${LAYER_PINNED}" = "cc-api" ] || { echo "FAIL: --pin-cc-api did not hold the resource on Cloud Control (provisionedBy=${LAYER_PINNED})" >&2; exit 1; }
P_PINNED=$(record '.physicalId')
[ "${P_PINNED}" = "${P1}" ] || { echo "FAIL: the pinned deploy changed the physical id (${P1} -> ${P_PINNED})" >&2; exit 1; }
D_PINNED=$(aws sns get-topic-attributes --topic-arn "${P_PINNED}" --region "${REGION}" \
  --query 'Attributes.DisplayName' --output text)
[ "${D_PINNED}" = "pinned-on-cc" ] || { echo "FAIL: the pinned deploy did not reach AWS (DisplayName=${D_PINNED}); the pin assertion above proved nothing" >&2; exit 1; }
echo "    OK: still on Cloud Control, id unchanged, update applied via CC"

echo "==> Phase 5: THE ARM -- redeploy unpinned; the flip must be churn-free"
env CDKD_TEST_PHASE=flip \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

P2=$(record '.physicalId')
LAYER2=$(record '.provisionedBy')
[ "${LAYER2}" = "sdk" ] || { echo "FAIL: the record did not flip back (provisionedBy=${LAYER2}, expected sdk)" >&2; exit 1; }
[ "${P2}" = "${P1}" ] || { echo "FAIL: PHYSICAL ID CHURN across the flip: ${P1} -> ${P2}. Condition 2 does not hold for this type; it must not carry an 'sdk-coverage' exemption." >&2; exit 1; }
SUBS_AFTER=$(aws sns list-subscriptions-by-topic --topic-arn "${P2}" --region "${REGION}" \
  --query 'length(Subscriptions)' --output text)
[ "${SUBS_AFTER}" = "1" ] || { echo "FAIL: the unmanaged subscription is gone (subscriptions=${SUBS_AFTER}, expected 1). The ARN survived but the RESOURCE was replaced, so the flip is NOT churn-free." >&2; exit 1; }
DISPLAY=$(aws sns get-topic-attributes --topic-arn "${P2}" --region "${REGION}" \
  --query 'Attributes.DisplayName' --output text)
[ "${DISPLAY}" = "after-reroute" ] || { echo "FAIL: the update did not reach AWS (DisplayName=${DISPLAY})" >&2; exit 1; }
assert_max_size "phase 5 (SDK update)" "${P2}" 65536
echo "    OK: same id ${P2}, record flipped to sdk, unmanaged subscription intact, update applied in place"

echo "==> Phase 5b: REMOVE MaximumMessageSize from the template (issue #3413 reset arm)"
# SNS keeps reporting the attribute once set, so a reset reads as the 262144 default, never as
# absent.
env CDKD_TEST_PHASE=removed \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
P3=$(record '.physicalId')
LAYER3=$(record '.provisionedBy')
[ "${LAYER3}" = "sdk" ] || { echo "FAIL: the removal deploy left provisionedBy=${LAYER3}, expected sdk" >&2; exit 1; }
[ "${P3}" = "${P2}" ] || { echo "FAIL: the removal deploy changed the physical id (${P2} -> ${P3})" >&2; exit 1; }
assert_max_size "phase 5b (SDK removal)" "${P3}" 262144
D_REMOVED=$(aws sns get-topic-attributes --topic-arn "${P3}" --region "${REGION}" \
  --query 'Attributes.DisplayName' --output text)
[ "${D_REMOVED}" = "after-reroute" ] || { echo "FAIL: the removal deploy touched DisplayName (${D_REMOVED}); the arm under test was not isolated" >&2; exit 1; }
# Check the exit code before the negative grep: a failed drift run also prints no property line.
set +e
DRIFT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --stack-region "${REGION}" 2>&1)
DRIFT_RC=$?
set -e
[ "${DRIFT_RC}" -eq 0 ] || {
  echo "FAIL: cdkd drift exited ${DRIFT_RC} after the removal deploy (a failed run cannot vouch for 'no drift'):" >&2
  printf '%s\n' "${DRIFT_OUT}" | tail -20 | sed 's/^/  /' >&2
  exit 1
}
grep -q 'MaximumMessageSize' <<<"${DRIFT_OUT}" && {
  echo "FAIL: cdkd drift reports MaximumMessageSize after the template removal — the reset-to-default is being read as drift:" >&2
  printf '%s\n' "${DRIFT_OUT}" | grep 'MaximumMessageSize' | sed 's/^/  /' >&2
  exit 1
}
echo "    OK: member removed, live value reset to 262144, no drift reported (drift rc=0)"

echo "==> Phase 5c: --recreate-via-cc-api on an UNCHANGED template recreates (issue #2651)"
set +e
PREMISE_OUT=$(env CDKD_TEST_PHASE=removed \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --fail 2>&1)
PREMISE_RC=$?
set -e
[ "${PREMISE_RC}" -eq 0 ] || {
  printf '%s\n' "${PREMISE_OUT}" >&2
  echo "FAIL: premise: cdkd diff --fail exited ${PREMISE_RC} on the phase 5c template (expected 0, no changes). 1 means the topic diffs to a change, so this phase would not witness go-to-k/cdkd#2651; anything else is a failed diff run." >&2
  exit 1
}
echo "    OK: premise: the phase 5c template diffs to no changes"
RECREATE_OUT=$(env CDKD_TEST_PHASE=removed \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --recreate-via-cc-api "${LOGICAL_ID}" --force-stateful-recreation --yes 2>&1) || {
  printf '%s\n' "${RECREATE_OUT}" >&2
  echo "FAIL: the unchanged-template --recreate-via-cc-api deploy failed" >&2
  exit 1
}
printf '%s\n' "${RECREATE_OUT}"
P4=$(record '.physicalId')
LAYER4=$(record '.provisionedBy')
[ "${LAYER4}" = "cc-api" ] || { echo "FAIL: --recreate-via-cc-api on an unchanged template left provisionedBy=${LAYER4}, expected cc-api: the named target was ignored because its diff was NO_CHANGE (go-to-k/cdkd#2651)" >&2; exit 1; }
[ "${P4}" = "${P3}" ] || { echo "FAIL: the recreate changed the ARN (${P3} -> ${P4}); the topic name is fixed, so something else moved" >&2; exit 1; }
# Polled: SNS subscription listing is eventually consistent for a topic recreated under the same
# ARN.
for _ in $(seq 1 18); do
  SUBS_RECREATED=$(aws sns list-subscriptions-by-topic --topic-arn "${P4}" --region "${REGION}" \
    --query 'length(Subscriptions)' --output text 2>&1) || SUBS_RECREATED="probe failed: ${SUBS_RECREATED}"
  [ "${SUBS_RECREATED}" = "0" ] && break
  sleep 5
done
[ "${SUBS_RECREATED}" = "0" ] || { echo "FAIL: the unmanaged subscription survived (subscriptions=${SUBS_RECREATED}, expected 0), so the topic was not destroyed and recreated although the record says cc-api" >&2; exit 1; }
grep -q 'No changes detected' <<<"${RECREATE_OUT}" && {
  echo "FAIL: the deploy recreated the topic but still reported 'No changes detected'" >&2
  exit 1
}
echo "    OK: recreated on Cloud Control from an unchanged template (subscription gone, record cc-api)"

echo "==> Phase 6: Destroy (now Cloud Control-routed) + gone-probe"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "SNS topic ${P4} survived destroy" \
  aws sns get-topic-attributes --topic-arn "${P4}" --region "${REGION}"
echo "    OK: destroyed clean"

echo "PASS: cc-to-sdk-reroute (physicalId parity observed on a live resource)"
