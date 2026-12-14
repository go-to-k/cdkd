#!/usr/bin/env bash
# #8313: remove literal-ID campaign children and their onboarding together.
# One instance per run. Connect limits creates/deletes in a rolling 30 days.
# Never start the campaign or claim a phone number.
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

STACK=CdkdConnectCampaignsExample
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET}"
unset CDKD_TEST_REMOVAL CDKD_TEST_INSTANCE_ID
CDKD_TEST_ALIAS="cdkd-8313-$(node -p 'crypto.randomUUID().slice(0,12)')"
export CDKD_TEST_ALIAS
assert_gone "refusing to reuse existing state" aws s3api head-object --bucket "$STATE_BUCKET" --key "$STATE_KEY"

assert_gone "stack is locked" aws s3api head-object --bucket "$STATE_BUCKET" --key "cdkd/$STACK/$REGION/lock.json"
sweep_logs() {
  # This function has no logging permissions and is never invoked.
  # Restrict any cleanup to the exact function in this run.
  local name group
  name="${fn##*:}"
  case "$name" in
    CdkdConnectCampaignsExample-Target-?*) ;;
    *) echo "WARN: teardown sweep refused for unexpected function name" >&2; return 1 ;;
  esac
  group="/aws/lambda/$name"
  if ! gone_probe aws logs describe-log-streams --log-group-name "$group"; then
    aws logs delete-log-group --log-group-name "$group"
  fi
}
fn=""
cleanup() {
  if [ "${CLEANED_UP:-0}" = 1 ]; then return 0; fi
  CLEANED_UP=1
  echo "==> Cleaning up test stack"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes || echo "WARN: check remaining stack resources" >&2
  if [ -n "$fn" ]; then sweep_logs; fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}

echo "==> Create the instance, Lambda and onboarding"
deploy
outputs="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e '.outputs')"
CDKD_TEST_INSTANCE_ID="$(jq -er '.InstanceId' <<<"$outputs")"
fn="$(jq -er '.FunctionArn' <<<"$outputs")"
export CDKD_TEST_INSTANCE_ID
aws connectcampaignsv2 get-connect-instance-config --connect-instance-id "$CDKD_TEST_INSTANCE_ID" >/dev/null
campaigns() {
  aws connectcampaignsv2 list-campaigns --output json | jq -er --arg id "$CDKD_TEST_INSTANCE_ID" '[.campaignSummaryList[] | select(.connectInstanceId == $id)] | length'
}
integrations() {
  aws connectcampaignsv2 list-connect-instance-integrations --connect-instance-id "$CDKD_TEST_INSTANCE_ID" --output json | jq -er --arg fn "$fn" '[.integrationSummaryList[] | select(.lambda.functionArn == $fn)] | length'
}

echo "==> Add children with a literal ConnectInstanceId"
deploy
[ "$(campaigns)" = 1 ]
[ "$(integrations)" = 1 ]
aws lambda get-policy --function-name "$fn" --query Policy --output text | jq -e 'any(.Statement[]; .Principal.Service == "connect-campaigns.amazonaws.com")' >/dev/null

echo "==> Remove both children and onboarding in the same deploy"
export CDKD_TEST_REMOVAL=true
deploy
[ "$(campaigns)" = 0 ]
assert_gone "onboarding remains" aws connectcampaignsv2 get-connect-instance-config --connect-instance-id "$CDKD_TEST_INSTANCE_ID"
assert_gone "Lambda permission remains" aws lambda get-policy --function-name "$fn"

echo "==> Destroy the instance and Lambda"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "instance remains" aws connect describe-instance --instance-id "$CDKD_TEST_INSTANCE_ID"
assert_gone "Lambda remains" aws lambda get-function --function-name "$fn"
assert_gone "state remains" aws s3api head-object --bucket "$STATE_BUCKET" --key "$STATE_KEY"
assert_gone "lock remains" aws s3api head-object --bucket "$STATE_BUCKET" --key "cdkd/$STACK/$REGION/lock.json"
sweep_logs
trap - EXIT INT TERM
echo "[verify] PASS — campaign, integration, onboarding, instance, Lambda and state gone"
