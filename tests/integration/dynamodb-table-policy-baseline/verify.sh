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
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh
STACK="CdkdDynamoDBTablePolicyBaselineExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
TABLE_NAME=""
TABLE_ARN=""
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      env -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
deploy_phase() { # CDKD_TEST_REMOVAL [CDKD_TEST_TAG]
  CDKD_TEST_REMOVAL="$1" CDKD_TEST_TAG="${2:-v1}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
table_id() {
  local ids
  ids=$(state_json | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::DynamoDB::Table") | .key]') || return 1
  [ "$(jq 'length' <<<"${ids}")" = 1 ] || { echo "FAIL: expected one table record, got ${ids}" >&2; exit 1; }
  jq -r '.[0]' <<<"${ids}"
}
check_failed_update_gone() { # label
  local index
  index=$(aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" \
    --query 'Table.GlobalSecondaryIndexes[0].OnDemandThroughput.MaxReadRequestUnits' --output text) || return 1
  case "${index}" in None | -1) ;; *) echo "FAIL: $1 left the index limit at ${index}" >&2; exit 1 ;; esac
  check_live_policy present dynamodb:Scan
  STREAM_ARN=$(aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" \
    --query 'Table.LatestStreamArn' --output text) || return 1
  TABLE_ARN="${STREAM_ARN}" check_live_policy absent
  await_stream_tag 0 "$1"
}
stream_tag_count() {
  aws dynamodb list-tags-of-resource --region "${REGION}" --resource-arn "${STREAM_ARN}" \
    --query 'length(Tags[?Key==`cdkd-9327`])' --output text
}
await_stream_tag() { # count label
  local got
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    got=$(stream_tag_count) || { echo "FAIL: could not read the stream tags" >&2; exit 1; }
    if [ "${got}" = "$1" ]; then echo "    OK: $2: the stream has $1 tag(s) of the failed update"; return 0; fi
    sleep 5
  done
  echo "FAIL: $2: the stream has ${got} tag(s) of the failed update, want $1" >&2
  exit 1
}
# GetResourcePolicy lags each write by seconds, so poll.
check_live_policy() { # present|absent [action]
  local out action="${2:-dynamodb:GetItem}"
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if out=$(aws dynamodb get-resource-policy --region "${REGION}" --resource-arn "${TABLE_ARN}" \
      --query Policy --output text 2>&1); then
      if [ "$1" = present ] && grep -q "${action}" <<<"${out}"; then
        echo "    OK: the live table holds the declared policy"
        return 0
      fi
    elif grep -qi 'PolicyNotFound' <<<"${out}"; then
      if [ "$1" = absent ]; then
        echo "    OK: the live table holds no policy"
        return 0
      fi
    else
      echo "FAIL: get-resource-policy failed: ${out}" >&2
      exit 1
    fi
    sleep 5
  done
  echo "FAIL: the live policy never became $1 (last answer: ${out})" >&2
  exit 1
}
check_baseline() { # present|absent
  local id recorded
  id=$(table_id) || exit 1
  recorded=$(state_json | jq -c --arg id "${id}" '.resources[$id].observedProperties.ResourcePolicy') || exit 1
  if [ "$1" = present ]; then
    grep -q 'dynamodb:GetItem' <<<"${recorded}" || { echo "FAIL: the baseline lacks the declared policy: ${recorded}" >&2; exit 1; }
  else
    [ "${recorded}" = null ] || { echo "FAIL: the baseline still holds a removed policy: ${recorded}" >&2; exit 1; }
  fi
  echo "    OK: the observed baseline policy is $1"
}
check_drift() { # phase label
  local report id
  id=$(table_id) || exit 1
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || {
    echo "FAIL: cdkd drift failed or reported drift after $1" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  }
  if ! jq -e --arg stack "${STACK}" --arg id "${id}" '
    [.[] | select(.stack == $stack)] as $reports |
    ($reports | length) == 1 and
    ([$reports[0].clean[] | select(.logicalId == $id)] | length) == 1 and
    ([$reports[0].drifted[] | select(.logicalId == $id)] | length) == 0 and
    ([$reports[0].notCompared[] | select(.logicalId == $id)] | length) == 0
  ' <<<"${report}" >/dev/null; then
    echo "FAIL: ${id} was not fully compared and drift-clean after $1" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  fi
  echo "    OK: the table is fully compared and drift-clean after $1"
}

cleanup
CLEANED_UP=0

echo "==> Create the table with a resource policy"
deploy_phase false
STATE=$(state_json)
TABLE_NAME=$(printf '%s' "${STATE}" | jq -r '.outputs.TableName')
TABLE_ARN=$(printf '%s' "${STATE}" | jq -r '.outputs.TableArn')
case "${TABLE_ARN}" in arn:aws*:dynamodb:*:table/?*) ;; *) echo "FAIL: no table ARN" >&2; exit 1 ;; esac
check_live_policy present
check_baseline present
check_drift "the create"

echo "==> Remove the resource policy: the baseline must not keep the deleted one (#6604)"
deploy_phase true
check_baseline absent
check_live_policy absent
check_drift "the removal"

echo "==> Declare the resource policy again: the baseline must hold it"
deploy_phase false
check_baseline present
check_live_policy present
check_drift "the re-add"

baseline_tags() {
  local id
  id=$(table_id) || exit 1
  state_json | jq -c --arg id "${id}" \
    '.resources[$id].observedProperties.Tags | map(select(.Key | startswith("aws:") | not)) | sort_by(.Key)'
}
live_tags() {
  aws dynamodb list-tags-of-resource --region "${REGION}" --resource-arn "${TABLE_ARN}" --output json \
    | jq -c '.Tags | map(select(.Key | startswith("aws:") | not)) | sort_by(.Key)'
}
# Require 3 matching reads in a row: a single match does not prove the live tags have settled.
await_live_tags() { # $1 = compact JSON, $2 = label
  local seen=0 got=""
  for _ in $(seq 1 30); do
    got=$(live_tags 2>/dev/null) || got="read-failed"
    if [ "${got}" = "$1" ]; then seen=$((seen + 1)); else seen=0; fi
    [ "${seen}" -ge 3 ] && return 0
    sleep 2
  done
  echo "FAIL: $2: the live tags never settled on $1 (last: ${got})" >&2
  exit 1
}
table_created() {
  aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}" \
    --query 'Table.CreationDateTime' --output text
}
TAGS_V2='[{"Key":"Lag6609e","Value":"v2"}]'

echo "==> Change the table tag: the baseline must hold the new value (#6609)"
CREATED_BEFORE=$(table_created)
[ -n "${CREATED_BEFORE}" ] && [ "${CREATED_BEFORE}" != None ] || { echo "FAIL: no CreationDateTime" >&2; exit 1; }
PHYS_BEFORE=$(state_json | jq -r --arg id "$(table_id)" '.resources[$id].physicalId')
deploy_phase false v2
# Later synths (drift, --revert) must see the template this deploy applied.
export CDKD_TEST_TAG=v2
GOT=$(baseline_tags)
[ "${GOT}" = "${TAGS_V2}" ] || { echo "FAIL: the baseline Tags are ${GOT}, want ${TAGS_V2} (the pre-write tag recorded?)" >&2; exit 1; }
echo "    OK: the observed baseline Tags equal the declared ${TAGS_V2}"
await_live_tags "${TAGS_V2}" "after the tag change"
check_drift "the tag change"

echo "==> Tag the table out of band: drift reports Tags, drift --revert restores them in place (#6609)"
aws dynamodb tag-resource --region "${REGION}" --resource-arn "${TABLE_ARN}" \
  --tags Key=Lag6609e,Value=oob >/dev/null
await_live_tags '[{"Key":"Lag6609e","Value":"oob"}]' "after the out-of-band tag"
set +e
REVERT_DRIFT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)
set -e
REVERT_PATHS=$(jq -c --arg id "$(table_id)" '[.[].drifted[] | select(.logicalId == $id) | .changes[].path]' <<<"${REVERT_DRIFT}") || {
  echo "FAIL: could not parse cdkd drift --json" >&2
  printf '%s\n' "${REVERT_DRIFT}" >&2
  exit 1
}
case "${REVERT_PATHS}" in
  *Tags*) echo "    OK: drift reports the out-of-band tag (${REVERT_PATHS})" ;;
  *) echo "FAIL: drift did not report Tags on the table (paths: ${REVERT_PATHS})" >&2; printf '%s\n' "${REVERT_DRIFT}" >&2; exit 1 ;;
esac
REVERT_DIR="$(mktemp -d)"
revert_identity_snapshot "${REVERT_DIR}/ids-before" "${STACK}" "$(table_id)" || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes >"${REVERT_DIR}/revert.log" 2>&1 || REVERT_RC=$?
revert_identity_verify "${REVERT_DIR}/ids-before" "${REVERT_DIR}/ids-after" 1 "${REVERT_DIR}/revert.log" || exit 1
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL: cdkd drift --revert exited ${REVERT_RC}" >&2; cat "${REVERT_DIR}/revert.log" >&2; exit 1; }
rm -rf "${REVERT_DIR}"
await_live_tags "${TAGS_V2}" "after drift --revert"
CREATED_AFTER=$(table_created)
[ "${CREATED_AFTER}" = "${CREATED_BEFORE}" ] || { echo "FAIL: CreationDateTime ${CREATED_BEFORE} -> ${CREATED_AFTER}: the tag change or --revert replaced the table" >&2; exit 1; }
PHYS_AFTER=$(state_json | jq -r --arg id "$(table_id)" '.resources[$id].physicalId')
[ "${PHYS_AFTER}" = "${PHYS_BEFORE}" ] || { echo "FAIL: state physicalId ${PHYS_BEFORE} -> ${PHYS_AFTER}" >&2; exit 1; }
echo "    OK: --revert restored the tag on the same table (identity proven, CreationDateTime and physicalId kept since before the tag change)"
check_drift "drift --revert"

echo "==> AWS refuses the policy a deploy adds, over one put there by hand: the hand-made one stays (#9333)"
deploy_phase true v2
check_live_policy absent
sleep 20 # AWS takes one policy change per 15 seconds
aws dynamodb put-resource-policy --region "${REGION}" --resource-arn "${TABLE_ARN}" --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"AWS\":\"$(cut -d: -f5 <<<"${TABLE_ARN}")\"},\"Action\":\"dynamodb:BatchGetItem\",\"Resource\":\"*\"}]}" >/dev/null
check_live_policy present dynamodb:BatchGetItem
REFUSED_LOG="$(mktemp)"
REFUSED_RC=0
CDKD_TEST_REFUSED=true deploy_phase true v2 >"${REFUSED_LOG}" 2>&1 || REFUSED_RC=$?
cat "${REFUSED_LOG}"
[ "${REFUSED_RC}" -ne 0 ] || { echo "FAIL: AWS took the policy naming no real action" >&2; exit 1; }
grep -qiE 'polic[a-z]* .*(invalid|not valid)|(invalid|malformed)[a-z ]*polic|ValidationException' "${REFUSED_LOG}" || { echo "FAIL: the deploy did not fail on AWS refusing the policy" >&2; exit 1; }
sleep 15
check_live_policy present dynamodb:BatchGetItem
grep -q 'set ResourcePolicy, and AWS holds something other than what that update sent' "${REFUSED_LOG}" || { echo "FAIL: the rollback did not name the policy it left" >&2; exit 1; }
UNSETTLED=$(state_json | jq -c --arg id "$(table_id)" '.resources[$id].unsettledProperties // []')
[ "${UNSETTLED}" = '[]' ] || { echo "FAIL: ${UNSETTLED} stayed unsettled after the refused policy" >&2; exit 1; }
rm -f "${REFUSED_LOG}"
aws dynamodb delete-resource-policy --region "${REGION}" --resource-arn "${TABLE_ARN}" >/dev/null
check_live_policy absent

echo "==> A failed table update whose old values AWS spells its own way: the rollback settles them (#9327)"
CDKD_TEST_SPELLING=base deploy_phase false v2
SPELL_LOG="$(mktemp)"
SPELL_RC=0
CDKD_TEST_SPELLING=fail deploy_phase false v2 >"${SPELL_LOG}" 2>&1 || SPELL_RC=$?
cat "${SPELL_LOG}"
[ "${SPELL_RC}" -ne 0 ] || { echo "FAIL: the deploy naming a missing stream succeeded" >&2; exit 1; }
check_failed_update_gone "the rollback"
UNSETTLED=$(state_json | jq -c --arg id "$(table_id)" '.resources[$id].unsettledProperties // []')
[ "${UNSETTLED}" = '[]' ] || { echo "FAIL: ${UNSETTLED} stayed unsettled after the rollback restored them" >&2; exit 1; }
rm -f "${SPELL_LOG}"
export CDKD_TEST_SPELLING=base
check_drift "the rollback of a failed table update"

echo "==> The same failure under --no-rollback: the next deploy takes back what the read hides (#9327)"
NR_RC=0
CDKD_TEST_SPELLING=fail CDKD_TEST_REMOVAL=false CDKD_TEST_TAG=v2 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback || NR_RC=$?
[ "${NR_RC}" -ne 0 ] || { echo "FAIL: the --no-rollback deploy naming a missing stream succeeded" >&2; exit 1; }
await_stream_tag 1 "premise: the failed deploy"
TABLE_ARN="${STREAM_ARN}" check_live_policy present dynamodb:GetRecords
aws dynamodb tag-resource --region "${REGION}" --resource-arn "${STREAM_ARN}" --tags Key=by-hand,Value=1
deploy_phase false v2
check_failed_update_gone "the next deploy"
HAND=$(aws dynamodb list-tags-of-resource --region "${REGION}" --resource-arn "${STREAM_ARN}" \
  --query 'length(Tags[?Key==`by-hand`])' --output text)
[ "${HAND}" = 1 ] || { echo "FAIL: the next deploy removed the stream tag added by hand" >&2; exit 1; }
check_drift "the deploy after a failed table update"

echo "==> Destroy and verify resources and state are gone"
env -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "table still exists" aws dynamodb describe-table --region "${REGION}" --table-name "${TABLE_NAME}"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: a Table ResourcePolicy removal and re-add and a tag change left a settled baseline, drift --revert restored a tag in place, drift clean, clean destroy (#6604, #6609)"
