#!/usr/bin/env bash
# Verify the two list-backed removal cases on a disabled notification rule (#8310).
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

STACK="CdkdCcNotificationRuleRemovalsExample"
REGION="${AWS_REGION:-us-east-1}"
# Independent invocations must never clean up one another after a failed deploy.
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="${STACK}-${CDKD_TEST_RUN_ID}"
STATE_PREFIX="cdkd-8310-${CDKD_TEST_RUN_ID}"
echo "==> Testing ${NAME} with state prefix ${STATE_PREFIX}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
LOCK_KEY="${STATE_PREFIX}/${STACK}/${REGION}/lock.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET to the integration state bucket}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
PROJECT="arn:aws:codebuild:${REGION}:${ACCOUNT}:project/${NAME}"
TOPIC="arn:aws:sns:${REGION}:${ACCOUNT}:${NAME}"
ROLE="${NAME}"

rules() {
  aws codestar-notifications list-notification-rules --region "${REGION}" \
    --filters "Name=RESOURCE,Value=${PROJECT}" --output json
}

assert_empty() {
  assert_gone "state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "lock still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
  assert_gone "build role still present" aws iam get-role --role-name "${ROLE}"
  for suffix in listed other; do
    assert_gone "topic ${suffix} still present" aws sns get-topic-attributes \
      --topic-arn "${TOPIC}-${suffix}" --region "${REGION}"
  done
  aws codebuild batch-get-projects --region "${REGION}" --names "${NAME}" --output json |
    jq -e --arg name "${NAME}" '.projects == [] and .projectsNotFound == [$name]'
  rules | jq -e '.NotificationRules == []'
}

cleanup() {
  trap - EXIT INT TERM
  set +eu
  case "${NAME}" in
    CdkdCcNotificationRuleRemovalsExample-?*) ;;
    *) echo "WARN: teardown sweep refused for ${NAME}" >&2; return ;;
  esac
  if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
    echo "WARN: lock present or unreadable, preserving ${NAME} for inspection under state prefix ${STATE_PREFIX}" >&2
    return
  fi
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-prefix "${STATE_PREFIX}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
  # A failed create may not have recorded the generated ARN. Check the name
  # and the exact source ARN before deleting a rule from the filtered list.
  for arn in $(rules | jq -r '.NotificationRules[].Arn'); do
    if aws codestar-notifications describe-notification-rule --arn "${arn}" --region "${REGION}" --output json |
      jq -e --arg name "${NAME}" --arg src "${PROJECT}" '.Name == $name and .Resource == $src'; then
      aws codestar-notifications delete-notification-rule --arn "${arn}" --region "${REGION}"
    fi
  done
  aws codebuild delete-project --name "${NAME}" --region "${REGION}"
  for suffix in listed other; do
    aws sns delete-topic --topic-arn "${TOPIC}-${suffix}" --region "${REGION}"
  done
  aws iam delete-role --role-name "${ROLE}"
  aws s3api delete-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
}

state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e '.resources.Rule | select(.provisionedBy == "cc-api")'
}

check_rule() {
  aws codestar-notifications describe-notification-rule --arn "${RULE}" --region "${REGION}" --output json |
    jq -e --arg src "${PROJECT}" --arg topic "${TOPIC}-listed" '
      .Resource == $src and .Status == "DISABLED" and
      [.EventTypes[].EventTypeId] == ["codebuild-project-build-state-failed"] and
      [.Targets[].TargetAddress] == [$topic]'
}

# Never sweep pre-existing resources when the initial check fails.
assert_empty
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Deploy conflicting singular and list values"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-prefix "${STATE_PREFIX}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
BEFORE="$(state)"
RULE="$(jq -er '.physicalId' <<<"${BEFORE}")"
jq -e '.properties | has("EventTypeId") and has("TargetAddress")' <<<"${BEFORE}"
check_rule

echo "==> Omit both singular values, retaining the lists"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-prefix "${STATE_PREFIX}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
state | jq -e --arg arn "${RULE}" '
  .physicalId == $arn and (.properties |
    (has("EventTypeId") or has("TargetAddress") | not) and has("EventTypeIds") and has("Targets"))'
check_rule

echo "==> Destroy and verify all resources are gone"
node "${LOCAL_DIST}" destroy "${STACK}" --state-prefix "${STATE_PREFIX}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --purge-events
assert_gone "notification rule still present" aws codestar-notifications describe-notification-rule \
  --arn "${RULE}" --region "${REGION}"
assert_empty
trap - EXIT INT TERM
echo "[verify] PASS — retained both lists on the original notification rule and removed the stack"
