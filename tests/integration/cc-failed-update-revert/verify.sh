#!/usr/bin/env bash
# verify.sh — cdkd automatic rollback of a Cloud Control update whose handler
# fails part-way (issue #8642).
#
# A Cloud Control handler can make several service calls for one patch. When
# a later one failed, cdkd kept no trace of the earlier ones: the SNS
# subscription's filter stayed removed while state recorded it, and the API
# Gateway method its own handler deleted was called "deleted outside cdkd" and
# lost. CloudFormation rolls both back (UPDATE_ROLLBACK_COMPLETE).
#
# Phases:
#   1. Deploy v1 (S with FilterPolicy + FilterPolicyScope, M Cognito-authorized).
#   2. Move S and M to Cloud Control (--recreate-via-cc-api) and read the baseline.
#   3. CDKD_TEST_PHASE=sub-v2 (S's filter nested, scope MessageAttributes):
#      the deploy FAILS (premise: the handler applied the policy and SNS
#      refused the scope); after the automatic rollback
#      AWS holds the v1 filter again, the record names nothing unsettled, and
#      the output never says "restored the pre-deploy state".
#   4. CDKD_TEST_PHASE=meth-v2 (M's AuthorizationType CUSTOM beside the
#      Cognito authorizer): the deploy FAILS (premise: the handler deleted M,
#      then API Gateway refused the put); the rollback re-creates M,
#      `get-method` reads the v1 authorizer, and nothing says "deleted outside
#      cdkd".
#   4b. (#8662) Seed M's record with an earlier deploy's unsettled
#      AuthorizationType, then fail meth-v2 under --no-rollback: the update marks
#      only that name again and its handler deletes M. `cdkd rollback
#      --revert-failed` re-creates M from the journaled own-marks flag instead
#      of calling it "deleted outside cdkd" (the record alone cannot tell).
#   5. Redeploy v1: exits 0.
#   6. Destroy; assert the topic, the API and the state file are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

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

STACK="CdkdCcFailedUpdateRevertExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null
}

# Delete what a crashed run left, by the ids the record holds.
cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local state id
  if [ -n "${STATE_BUCKET:-}" ]; then
    state="$(state_json)"
    if [ -n "${state}" ]; then
      id="$(printf '%s' "${state}" | jq -r '.resources.Api.physicalId // empty')"
      [ -n "${id}" ] && aws apigateway delete-rest-api --rest-api-id "${id}" --region "${REGION}" >/dev/null 2>&1
      id="$(printf '%s' "${state}" | jq -r '.resources.Pool.physicalId // empty')"
      [ -n "${id}" ] && aws cognito-idp delete-user-pool --user-pool-id "${id}" --region "${REGION}" >/dev/null 2>&1
      id="$(printf '%s' "${state}" | jq -r '.resources.Topic.physicalId // empty')"
      [ -n "${id}" ] && aws sns delete-topic --topic-arn "${id}" --region "${REGION}" >/dev/null 2>&1
      id="$(printf '%s' "${state}" | jq -r '.resources.Queue.physicalId // empty')"
      [ -n "${id}" ] && aws sqs delete-queue --queue-url "${id}" --region "${REGION}" >/dev/null 2>&1
    fi
  fi
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1
  fi
  rm -rf "${LOG_DIR}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET env var is required"
[ -f "${LOCAL_DIST}" ] || fail "local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first"

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install

echo "==> Pre-run cleanup"
cleanup
LOG_DIR="$(mktemp -d)"

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
PIN=(--pin-cc-api S --pin-cc-api M)

# A deploy that must fail; its output goes to $1 and is echoed.
deploy_failing() { # usage: deploy_failing <log> <phase> [deploy flags...]
  local rc log="$1" phase="$2"
  shift 2
  set +e
  CDKD_TEST_PHASE="${phase}" deploy "${PIN[@]}" "$@" >"${log}" 2>&1
  rc=$?
  set -e
  sed -i.bak 's/\x1b\[[0-9;]*m//g' "${log}"
  cat "${log}"
  [ "${rc}" -ne 0 ] || fail "premise: the ${phase} deploy exited 0 (the handler no longer fails part-way; re-measure #8642)"
  # A pre-send refusal (a removal ledger row, a plan-time check) changes nothing in AWS.
  if grep -qF -- "No resource was changed" "${log}"; then
    fail "premise: trigger refused pre-send (the ${phase} change never reached Cloud Control; pick a trigger no check refuses)"
  fi
}

sub_attr() { # usage: sub_attr <subscription arn> <attribute>
  aws sns get-subscription-attributes --subscription-arn "$1" --region "${REGION}" \
    --query "Attributes.$2" --output text
}

# --- Phase 1 + 2: deploy, then move S and M to Cloud Control ------------------
echo "==> Phase 1: deploy v1"
( unset CDKD_TEST_PHASE; deploy )
echo "==> Phase 2: move S and M to Cloud Control"
( unset CDKD_TEST_PHASE; deploy --recreate-via-cc-api S --recreate-via-cc-api M --force-stateful-recreation )
STATE="$(state_json)"
jq -e '.resources.S.provisionedBy == "cc-api" and .resources.M.provisionedBy == "cc-api"' \
  <<<"${STATE}" >/dev/null || fail "S and M did not move to Cloud Control"
SUB_ARN="$(jq -er '.resources.S.physicalId' <<<"${STATE}")"
M_ID="$(jq -er '.resources.M.physicalId' <<<"${STATE}")"
AUTH_ID="$(jq -er '.resources.Auth.physicalId' <<<"${STATE}")"
TOPIC_ARN="$(jq -er '.resources.Topic.physicalId' <<<"${STATE}")"
QUEUE_URL="$(jq -er '.resources.Queue.physicalId' <<<"${STATE}")"
POOL_ID="$(jq -er '.resources.Pool.physicalId' <<<"${STATE}")"
IFS='|' read -r REST_ID RES_ID _ <<<"${M_ID}"
[ "$(sub_attr "${SUB_ARN}" FilterPolicyScope)" = "MessageBody" ] || fail "baseline: S has no MessageBody scope"
[ "$(aws apigateway get-method --rest-api-id "${REST_ID}" --resource-id "${RES_ID}" --http-method GET \
  --region "${REGION}" --query authorizerId --output text)" = "${AUTH_ID}" ] || fail "baseline: M has no authorizer ${AUTH_ID}"
echo "    OK: S (${SUB_ARN##*:}) and M (${M_ID}) on Cloud Control"

# --- Phase 3: the subscription's partial apply --------------------------------
echo "==> Phase 3: S's filter nested, scope MessageAttributes (CDKD_TEST_PHASE=sub-v2)"
LOG="${LOG_DIR}/phase3.log"
deploy_failing "${LOG}" sub-v2
grep -qF -- "UPDATE failed for S" "${LOG}" || fail "premise: no 'UPDATE failed for S' line (the deploy failed elsewhere)"
# Premise: the handler failed on the SECOND attribute (it had applied the
# nested policy), and the automatic rollback reverted what the update left
# unsettled. Without both the filter checks below could pass over an atomic
# refusal.
grep -F -- "UPDATE failed for S" "${LOG}" | grep -qF -- "does not support nested filter policy" \
  || fail "premise: S's failure is not SNS's scope refusal (the handler no longer fails part-way; re-measure #8642)"
grep -qF -- "Rollback: reverting what the failed UPDATE of S (AWS::SNS::Subscription) left unsettled" "${LOG}" \
  || fail "the automatic rollback did not revert what S's failed update left unsettled (#8642)"
POLICY="$(sub_attr "${SUB_ARN}" FilterPolicy)"
jq -e '. == {"a":["b"]}' <<<"${POLICY}" >/dev/null 2>&1 \
  || fail "after the automatic rollback S's FilterPolicy is '${POLICY}', not the v1 filter (#8642)"
[ "$(sub_attr "${SUB_ARN}" FilterPolicyScope)" = "MessageBody" ] \
  || fail "after the automatic rollback S's FilterPolicyScope is not MessageBody (#8642)"
if grep -qF -- "restored the pre-deploy state" "${LOG}"; then
  fail "the rollback still claims it 'restored the pre-deploy state' (#8642)"
fi
jq -e '.resources.S | has("unsettledProperties") | not' <<<"$(state_json)" >/dev/null \
  || fail "S's record still names unsettled properties after the revert"
echo "    OK: the automatic rollback put S's filter back"

# --- Phase 4: the method its own handler deleted -----------------------------
echo "==> Phase 4: M's AuthorizationType CUSTOM (CDKD_TEST_PHASE=meth-v2)"
LOG="${LOG_DIR}/phase4.log"
deploy_failing "${LOG}" meth-v2
grep -qF -- "UPDATE failed for M" "${LOG}" || fail "premise: no 'UPDATE failed for M' line (the deploy failed elsewhere)"
grep -qF -- "Rollback: re-creating M (AWS::ApiGateway::Method): the failed update removed it" "${LOG}" \
  || fail "the rollback did not re-create M (#8642)"
if grep -qF -- "deleted outside cdkd" "${LOG}"; then
  fail "M is still called deleted outside cdkd (#8642)"
fi
[ "$(aws apigateway get-method --rest-api-id "${REST_ID}" --resource-id "${RES_ID}" --http-method GET \
  --region "${REGION}" --query authorizerId --output text)" = "${AUTH_ID}" ] \
  || fail "after the automatic rollback M is missing or lost authorizer ${AUTH_ID} (#8642)"
[ "$(aws apigateway get-method --rest-api-id "${REST_ID}" --resource-id "${RES_ID}" --http-method GET \
  --region "${REGION}" --query authorizationType --output text)" = "COGNITO_USER_POOLS" ] \
  || fail "after the automatic rollback M's authorizationType is not COGNITO_USER_POOLS (#8642)"
jq -e --arg id "${M_ID}" '.resources.M.physicalId == $id and (.resources.M | has("unsettledProperties") | not)' \
  <<<"$(state_json)" >/dev/null || fail "M's record after the re-create is not ${M_ID} with nothing unsettled"
echo "    OK: the automatic rollback re-created M with its authorizer"

# --- Phase 4b: --revert-failed over a re-marked earlier name (#8662) ----------
echo "==> Phase 4b: M's record names an earlier unsettled AuthorizationType; meth-v2 fails under --no-rollback"
SEEDED="$(state_json | jq '.resources.M.unsettledProperties = ["AuthorizationType"]')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
jq -e '.resources.M.unsettledProperties == ["AuthorizationType"]' <<<"$(state_json)" >/dev/null \
  || fail "seed: M's record does not name AuthorizationType unsettled"
LOG="${LOG_DIR}/phase4b.log"
deploy_failing "${LOG}" meth-v2 --no-rollback
grep -qF -- "UPDATE failed for M" "${LOG}" || fail "premise: no 'UPDATE failed for M' line (the deploy failed elsewhere)"
# Premise: the handler deleted M, and the record names only the earlier name
# (this run marked it again): the case the record alone cannot tell apart.
assert_gone "premise: M still exists after its failed update (the handler no longer deletes it; re-measure #8642)" \
  aws apigateway get-method --rest-api-id "${REST_ID}" --resource-id "${RES_ID}" --http-method GET --region "${REGION}"
jq -e '.resources.M.unsettledProperties == ["AuthorizationType"]' <<<"$(state_json)" >/dev/null \
  || fail "premise: M's record names more than the earlier AuthorizationType"
aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - 2>/dev/null \
  | jq -e '[.segments[].failedOperations[]? | select(.logicalId == "M" and .changeType == "UPDATE")]
      | length > 0 and all(.ownUpdateMarked == true)' >/dev/null \
  || fail "the journal does not record that M's failed update reached AWS (ownUpdateMarked, #8662)"
LOG="${LOG_DIR}/phase4b-revert.log"
set +e
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force --revert-failed >"${LOG}" 2>&1
RC=$?
set -e
sed -i.bak 's/\x1b\[[0-9;]*m//g' "${LOG}"
cat "${LOG}"
[ "${RC}" -eq 0 ] || fail "cdkd rollback --revert-failed exited ${RC} over M's own removal (#8662)"
grep -qF -- "Rollback: re-creating M (AWS::ApiGateway::Method): the failed update removed it" "${LOG}" \
  || fail "--revert-failed did not re-create M (#8662)"
if grep -qF -- "deleted outside cdkd" "${LOG}"; then
  fail "--revert-failed called M deleted outside cdkd (#8662)"
fi
[ "$(aws apigateway get-method --rest-api-id "${REST_ID}" --resource-id "${RES_ID}" --http-method GET \
  --region "${REGION}" --query authorizerId --output text)" = "${AUTH_ID}" ] \
  || fail "after --revert-failed M is missing or lost authorizer ${AUTH_ID} (#8662)"
jq -e --arg id "${M_ID}" '.resources.M.physicalId == $id and (.resources.M | has("unsettledProperties") | not)' \
  <<<"$(state_json)" >/dev/null || fail "M's record after --revert-failed is not ${M_ID} with nothing unsettled"
echo "    OK: --revert-failed re-created M from the journaled own marks"

# --- Phase 5: redeploy v1 ------------------------------------------------------
echo "==> Phase 5: redeploy v1"
( unset CDKD_TEST_PHASE; deploy "${PIN[@]}" )

# --- Phase 6: destroy --------------------------------------------------------
echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "the RestApi ${REST_ID} survived the destroy" \
  aws apigateway get-rest-api --rest-api-id "${REST_ID}" --region "${REGION}"
assert_gone "the subscription ${SUB_ARN##*:} survived the destroy" \
  aws sns get-subscription-attributes --subscription-arn "${SUB_ARN}" --region "${REGION}"
assert_gone "the topic ${TOPIC_ARN##*:} survived the destroy" \
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "the queue ${QUEUE_URL##*/} survived the destroy" \
  aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --attribute-names QueueArn --region "${REGION}"
assert_gone "the user pool ${POOL_ID} survived the destroy" \
  aws cognito-idp describe-user-pool --user-pool-id "${POOL_ID}" --region "${REGION}"
assert_gone "the state file ${STATE_KEY} survived the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "==> PASS"
