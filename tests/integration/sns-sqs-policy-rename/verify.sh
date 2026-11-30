#!/usr/bin/env bash
# verify.sh — cdkd SNS subscription / topic policy / queue policy rename integ
# (go-to-k/cdkd#7371).
#
# A construct renamed gives its resource a new logical id, created before the
# old one is deleted. `Subscribe` hands back the existing subscription, and a
# queue / topic holds one policy, so both records name ONE AWS object: the
# old id's delete (or a rollback's delete of the new id) used to unsubscribe
# it and clear both policies while the deploy reported success.
#
# Phases:
#   1. Deploy ids SubA / QPolA / TPolA; record the subscription ARN; publish
#      and receive one message.
#   2. CDKD_TEST_UPDATE=rename: ids SubB / QPolB / TPolB. The deploy deletes
#      the A ids. Assert the same subscription ARN, both policies, and an end
#      to end delivery survive (a pre-fix run leaves none of them).
#   3. CDKD_TEST_UPDATE=back,fail: ids A again plus a queue whose create
#      fails after them. The deploy must fail and roll the A creates back;
#      assert the three objects (held by the B records) survive the rollback.
#   4. --recreate-via-cc-api SubB: the subscription moves to the Cloud Control
#      route (a new ARN). Assert SubB is recorded provisionedBy cc-api.
#   5. Back to the A ids (go-to-k/cdkd#7394): SubA is created on the SDK route
#      and `Subscribe` hands back SubB's ARN, so the Cloud Control delete of
#      SubB runs beside an SDK record of the same ARN. Assert the
#      subscription, both policies and delivery survive.
#   6. Destroy; assert the topic, queue and state file are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="CdkdSnsSqsPolicyRenameExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TOPIC_NAME="${STACK}-topic"
QUEUE_NAME="${STACK}-queue"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

topic_arn() {
  echo "arn:aws:sns:${REGION}:$(aws sts get-caller-identity --query Account --output text):${TOPIC_NAME}"
}
queue_url() {
  aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text
}
subscriptions() {
  aws sns list-subscriptions-by-topic --topic-arn "${TOPIC}" --region "${REGION}" \
    --query 'Subscriptions[].SubscriptionArn' --output text
}
queue_policy() {
  aws sqs get-queue-attributes --queue-url "${QURL}" --attribute-names Policy --region "${REGION}" \
    --query 'Attributes.Policy' --output text
}
topic_policy() {
  aws sns get-topic-attributes --topic-arn "${TOPIC}" --region "${REGION}" \
    --query 'Attributes.Policy' --output text
}

# The provisioning route recorded for a logical id (sdk / cc-api).
record_route() { # usage: record_route <logicalId>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e '
const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
console.log(s.resources[process.argv[1]]?.provisionedBy ?? "MISSING");' "$1"
}

# The logical ids of the subscription / policy records in cdkd state, sorted.
state_ids() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e '
const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
const types = new Set(["AWS::SNS::Subscription", "AWS::SQS::QueuePolicy", "AWS::SNS::TopicPolicy"]);
console.log(Object.entries(s.resources).filter(([, r]) => types.has(r.resourceType)).map(([id]) => id).sort().join(" "));'
}

assert_state_ids() { # usage: assert_state_ids <phase> <expected sorted ids>
  local got
  got="$(state_ids)"
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1: state records '${got}', expected '$2'" >&2; exit 1
  fi
  echo "    $1: state records ${got}"
}

# The three objects the B records hold, unchanged since phase 1.
assert_shared_objects() { # usage: assert_shared_objects <phase>
  local subs
  subs="$(subscriptions)"
  if [ "${subs}" != "${SUB_ARN}" ]; then
    echo "FAIL: $1: subscriptions on the topic are '${subs}', expected exactly ${SUB_ARN}" >&2; exit 1
  fi
  if ! grep -q 'sqs:SendMessage' <<<"$(queue_policy)"; then
    echo "FAIL: $1: the queue policy is gone (got '$(queue_policy)')" >&2; exit 1
  fi
  if ! grep -q 'DenyInsecureTransport' <<<"$(topic_policy)"; then
    echo "FAIL: $1: the topic policy's DenyInsecureTransport statement is gone" >&2; exit 1
  fi
  echo "    $1: subscription ${SUB_ARN}, queue policy and topic policy all present"
}

assert_delivery() { # usage: assert_delivery <phase>
  local marker="cdkd-7371-$1-${RANDOM}" body
  aws sns publish --topic-arn "${TOPIC}" --message "${marker}" --region "${REGION}" >/dev/null
  for _ in 1 2 3 4; do
    body="$(aws sqs receive-message --queue-url "${QURL}" --wait-time-seconds 10 --region "${REGION}" \
      --query 'Messages[].Body' --output text)"
    if grep -q "${marker}" <<<"${body}"; then
      echo "    $1: a published message reached the queue"
      return 0
    fi
  done
  echo "FAIL: $1: the message published to the topic never reached the queue" >&2; exit 1
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  local t q
  t="$(topic_arn 2>/dev/null)"
  [ -n "${t}" ] && aws sns delete-topic --topic-arn "${t}" --region "${REGION}" >/dev/null 2>&1
  q="$(queue_url 2>/dev/null)"
  [ -n "${q}" ] && aws sqs delete-queue --queue-url "${q}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

# --- Phase 1: ids A ----------------------------------------------------
echo "==> Phase 1: deploy SubA / QPolA / TPolA"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

TOPIC="$(topic_arn)"
QURL="$(queue_url)"
SUB_ARN="$(subscriptions)"
case "${SUB_ARN}" in
  "${TOPIC}":*) ;;
  *) echo "FAIL: phase 1: expected one subscription on ${TOPIC}, got '${SUB_ARN}'" >&2; exit 1 ;;
esac
assert_state_ids "phase 1" "QPolA SubA TPolA"
assert_shared_objects "phase 1"
assert_delivery "phase 1"

# --- Phase 2: rename to ids B -------------------------------------------
echo "==> Phase 2: rename to SubB / QPolB / TPolB (the A ids are deleted)"
CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_state_ids "phase 2" "QPolB SubB TPolB"
assert_shared_objects "phase 2"
assert_delivery "phase 2"

# --- Phase 3: rename back + a failing create -> rollback -----------------
echo "==> Phase 3: rename back to the A ids beside a failing queue (expect failure + rollback)"
PHASE3_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=back,fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE3_LOG}"
rc=${PIPESTATUS[0]}
set -e
if [ "${rc}" -eq 0 ]; then
  echo "FAIL: phase 3: the deploy with the failing queue succeeded" >&2; exit 1
fi
# The rollback must have deleted the A creates: a refusal before any create
# would also fail the deploy and leave the objects alone.
for id in SubA QPolA TPolA; do
  if ! grep -qE "Rollback: ${id} deleted successfully" "${PHASE3_LOG}"; then
    echo "FAIL: phase 3: the rollback did not delete the created ${id}" >&2; exit 1
  fi
done
rm -f "${PHASE3_LOG}"
echo "    phase 3: deploy failed as expected (rc=${rc}) and rolled back SubA / QPolA / TPolA"
assert_state_ids "phase 3" "QPolB SubB TPolB"
assert_shared_objects "phase 3"
assert_delivery "phase 3"

# --- Phase 4: the B subscription onto Cloud Control ----------------------
echo "==> Phase 4: recreate SubB through Cloud Control"
CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --recreate-via-cc-api SubB --yes
route="$(record_route SubB)"
if [ "${route}" != "cc-api" ]; then
  echo "FAIL: phase 4: SubB recorded provisionedBy '${route}', expected cc-api" >&2; exit 1
fi
SUB_ARN="$(subscriptions)"
if [ "$(wc -w <<<"${SUB_ARN}" | tr -d ' ')" != "1" ]; then
  echo "FAIL: phase 4: expected exactly one subscription on ${TOPIC}, got '${SUB_ARN}'" >&2; exit 1
fi
case "${SUB_ARN}" in
  "${TOPIC}":*) ;;
  *) echo "FAIL: phase 4: expected one subscription on ${TOPIC}, got '${SUB_ARN}'" >&2; exit 1 ;;
esac
recorded_sub="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).resources.SubB?.physicalId ?? "MISSING")')"
if [ "${recorded_sub}" != "${SUB_ARN}" ]; then
  echo "FAIL: phase 4: SubB records '${recorded_sub}', but the live subscription is ${SUB_ARN}" >&2; exit 1
fi
assert_state_ids "phase 4" "QPolB SubB TPolB"
assert_shared_objects "phase 4"

# --- Phase 5: rename back, deleting the Cloud Control SubB ---------------
echo "==> Phase 5: rename back to the A ids (the Cloud Control SubB is deleted beside SDK SubA)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
route="$(record_route SubA)"
if [ "${route}" != "sdk" ]; then
  echo "FAIL: phase 5: SubA recorded provisionedBy '${route}', expected sdk" >&2; exit 1
fi
assert_state_ids "phase 5" "QPolA SubA TPolA"
assert_shared_objects "phase 5"
assert_delivery "phase 5"

# --- Phase 6: destroy ---------------------------------------------------
echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "topic ${TOPIC} still exists after destroy" aws sns get-topic-attributes --topic-arn "${TOPIC}" --region "${REGION}"
assert_gone "queue ${QUEUE_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    topic, queue and cdkd state removed"

echo "[verify] PASS — SNS subscription / topic policy / queue policy rename (#7371, #7394), all 6 phases passed"
