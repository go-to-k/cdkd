#!/usr/bin/env bash
# verify.sh — stack tags on types whose schema makes `Tags` create-only (go-to-k/cdkd#9081).
#
# CloudFormation tags these resources at create and applies a later stack-tag change in place. Cloud
# Control refuses the tag patch, so cdkd calls the tag API. Every phase asserts the tags AWS holds and
# that no physical id moved.
#
# S3 Access Grants allows one instance per account and Region: do not run this beside another user of
# it. CDKD_TEST_CLUSTER_ARN adds a Route 53 Recovery Control panel on a cluster you bring (the
# cluster is billed by the hour).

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

STACK="CdkdCreateOnlyTagsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK="$(mktemp -d -t create-only-tags.XXXXXX)"
LOG="${WORK}/log"
CDKD_TEST_RUN_ID="$(date +%s)"
export AWS_REGION="${REGION}" CDK_DEFAULT_REGION="${REGION}" CDKD_TEST_RUN_ID

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first (vp run build)"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

cleanup() {
  local rc=$?
  set +e
  echo "==> Cleanup (errors tolerated)"
  node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >"${WORK}/cleanup" 2>&1 \
    || { echo "WARNING: the cleanup failed; resources may be left in ${REGION}" >&2; tail -20 "${WORK}/cleanup" >&2; }
  rm -rf "${WORK}"
  exit "${rc}"
}

[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline
assert_gone "state already exists at ${STATE_KEY}: clean up first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "an S3 Access Grants instance already exists in ${REGION}: use another Region" \
  aws s3control get-access-grants-instance --account-id "${ACCOUNT}" --region "${REGION}"

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

IDS=(AlarmGroup Alarm RuleGroup Rule Instance Location Grant Project)
[ -z "${CDKD_TEST_CLUSTER_ARN:-}" ] || IDS+=(Panel)

cdkd() { # usage: cdkd <stack tags JSON> <declared tag value> <description> <command> [args...]
  local tags="$1" declared="$2" description="$3"
  shift 3
  local rc=0
  CDKD_TEST_STACK_TAGS="${tags}" CDKD_TEST_DECLARED="${declared}" CDKD_TEST_DESCRIPTION="${description}" \
    node "${LOCAL_DIST}" "$1" "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" "${@:2}" \
    >"${LOG}" 2>&1 || rc=$?
  return "${rc}"
}
deploy() { # usage: deploy <label> <stack tags JSON> <declared tag value> <description>
  echo "==> $1"
  if ! cdkd "$2" "$3" "$4" deploy --yes --verbose; then
    tail -60 "${LOG}" >&2
    fail "$1: deploy failed"
  fi
  ! grep -q 'Stack tags were not applied' "${LOG}" || fail "$1: cdkd left the stack tags off"
}
assert_drift() { # usage: assert_drift <label> <stack tags JSON> <declared tag value> <description>
  local rc=0
  cdkd "$2" "$3" "$4" drift || rc=$?
  { [ "${rc}" -eq 1 ] && grep -q "drift detected on 2 resources" "${LOG}"; } \
    || { cat "${LOG}" >&2; fail "$1: drift exited ${rc}, want 1 with 2 drifted resources"; }
}
read_state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
physical_ids() {
  local id
  read_state >"${WORK}/state.json"
  for id in "${IDS[@]}"; do
    jq -er --arg id "${id}" '$id + " " + .resources[$id].resourceType + " " + .resources[$id].physicalId' "${WORK}/state.json"
  done
}
assert_tags() { # usage: assert_tags <label> <expected sorted JSON>
  local label="$1" want="$2" id type physical pids=() pid
  while read -r id type physical; do
    (
      got="$(aws cloudcontrol get-resource --type-name "${type}" --identifier "${physical}" --region "${REGION}" \
        --query ResourceDescription.Properties --output text \
        | jq -cS '(.Tags // {}) | if type == "array" then map({key: .Key, value: .Value}) | from_entries else . end')" || return 1
      [ "${got}" = "${want}" ] || { echo "FAIL: ${label}: ${id} holds ${got}, want ${want}" >&2; exit 1; }
    ) &
    pids+=($!)
  done <<<"${PHYSICAL}"
  for pid in "${pids[@]}"; do wait "${pid}" || exit 1; done
  [ "${#pids[@]}" -eq "${#IDS[@]}" ] || fail "${label}: checked ${#pids[@]} resources, want ${#IDS[@]}"
  [ "$(physical_ids)" = "${PHYSICAL}" ] || fail "${label}: a resource was replaced"
  echo "    OK: ${#pids[@]} resources hold ${want}, none replaced"
}

deploy "Phase 1: create without any tag" '{}' '' first
PHYSICAL="$(physical_ids)"
assert_tags "phase 1" '{}'

echo "==> Phase 1b: revert a tag added where the record holds none"
ALARM_ARN="$(jq -er '.resources.AlarmGroup.attributes.Arn' "${WORK}/state.json")"
INSTANCE_ARN="$(jq -er '.resources.Instance.physicalId' "${WORK}/state.json")"
# MediaLive answers an untagged resource with an empty map; S3 answers with no tags member.
UNRECORDED="$(jq -r '[.resources | to_entries[] | select((.value.observedProperties // {} | has("Tags") | not) and (.value.ccUnsetKeysAtCapture // [] | index("Tags") != null)) | .key] | sort | join(" ")' "${WORK}/state.json")"
echo "    No tags member recorded: ${UNRECORDED}"
[[ " ${UNRECORDED} " == *" Instance "* ]] || fail "phase 1b: the record of Instance holds tags"
aws medialive create-tags --resource-arn "${ALARM_ARN}" --tags stray=x --region "${REGION}"
aws s3control tag-resource --account-id "${ACCOUNT}" --resource-arn "${INSTANCE_ARN}" --tags Key=stray,Value=x --region "${REGION}"
assert_drift "phase 1b" '{}' '' first
cdkd '{}' '' first drift --revert --yes || { tail -40 "${LOG}" >&2; fail "phase 1b: revert failed"; }
assert_tags "phase 1b" '{}'

deploy "Phase 2: add the first stack tag" '{"team":"a"}' '' first
assert_tags "phase 2" '{"team":"a"}'

echo "==> Phase 3: diff a stack-tag change"
cdkd '{"team":"b","cost":"1"}' '' second diff || { tail -40 "${LOG}" >&2; fail "phase 3: diff failed"; }
for id in "${IDS[@]}"; do
  # The lines from this resource's own row to the next row.
  awk -v id="${id}" '/^ *\[[~+-]\]/ { own = ($2 == id); next } own && /Tags/ { found = 1 } END { exit !found }' \
    <(perl -pe 's/\e\[[0-9;]*m//g' "${LOG}") || { cat "${LOG}" >&2; fail "phase 3: diff shows no tag change of ${id}"; }
done
! grep -qE '(requires|require) replacement' "${LOG}" || { cat "${LOG}" >&2; fail "phase 3: diff plans a replacement"; }
echo "    OK: in place"

deploy "Phase 4: change and add stack tags, beside a description" '{"team":"b","cost":"1"}' '' second
assert_tags "phase 4" '{"cost":"1","team":"b"}'
RULE="$(awk '$1 == "Rule" { print $3 }' <<<"${PHYSICAL}")"
[ "$(aws medialive get-event-bridge-rule-template --identifier "${RULE}" --region "${REGION}" --query Description --output text)" = second ] \
  || fail "phase 4: the description did not reach AWS"

deploy "Phase 5: declare a tag, and remove a stack tag" '{"team":"b"}' x second
assert_tags "phase 5" '{"declared":"x","team":"b"}'

echo "==> Phase 6: revert a tag changed outside cdkd"
aws medialive create-tags --resource-arn "${ALARM_ARN}" --tags team=outside --region "${REGION}"
aws s3control tag-resource --account-id "${ACCOUNT}" --resource-arn "${INSTANCE_ARN}" --tags Key=team,Value=outside --region "${REGION}"
assert_drift "phase 6" '{"team":"b"}' x second
cdkd '{"team":"b"}' x second drift --revert --yes || { tail -40 "${LOG}" >&2; fail "phase 6: revert failed"; }
assert_tags "phase 6" '{"declared":"x","team":"b"}'
cdkd '{"team":"b"}' x second drift || { cat "${LOG}" >&2; fail "phase 6: drift left after the revert"; }

deploy "Phase 7: remove every tag" '{}' '' second
assert_tags "phase 7" '{}'

deploy "Phase 8: deploy the same template" '{}' '' second
grep -qi 'no changes' "${LOG}" || { tail -20 "${LOG}" >&2; fail "phase 8: the deploy found changes"; }

echo "==> Phase 9: destroy"
cdkd '{}' '' second destroy --force || { tail -60 "${LOG}" >&2; fail "destroy failed"; }
assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
while read -r id type physical; do
  # AWS keeps the description of a deleted project.
  if [ "${type}" = AWS::SageMaker::Project ]; then
    status="$(aws sagemaker describe-project --project-name "${physical##*/}" --region "${REGION}" --query ProjectStatus --output text)"
    [ "${status}" = DeleteCompleted ] || fail "the project is ${status} after destroy"
    continue
  fi
  assert_gone "${id} still exists after destroy" \
    aws cloudcontrol get-resource --type-name "${type}" --identifier "${physical}" --region "${REGION}"
done <<<"${PHYSICAL}"

trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS — stack tags reach types whose tags are create-only, and change in place"
