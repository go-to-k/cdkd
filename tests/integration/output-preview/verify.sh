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
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh
STACK="CdkdOutputPreviewExample"
CONSUMER="CdkdOutputPreviewConsumerExample"
REGION="${AWS_REGION:-us-east-1}"
PARAM="/${STACK}/published"
READER_PARAM="/${CONSUMER}/published"
# The index is shared by every stack under the same prefix. Only edit this fixture's copy.
STATE_PREFIX="cdkd/_output-preview/${REGION}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
READER_KEY="${STATE_PREFIX}/${CONSUMER}/${REGION}/state.json"
INDEX_KEY="${STATE_PREFIX}/_index/${REGION}/exports.json"
ALIAS="${CONSUMER}-shared"
CDKD_PREVIEW_RUN=$(node -p 'crypto.randomUUID()')
export CDKD_PREVIEW_RUN
TOGGLE="/${STACK}/${CDKD_PREVIEW_RUN}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?set STATE_BUCKET}"
[[ -f "${LOCAL_DIST}" ]] || { echo "FAIL: build cdkd first" >&2; exit 1; }
OUTPUT_FILE="$(mktemp preview.XXXXXX)"
INDEX_FILE="$(mktemp index.XXXXXX)"

teardown() { (
  set +eu
  for name in "${CONSUMER}" "${STACK}"; do
    node "${LOCAL_DIST}" state destroy "${name}" --state-bucket "${STATE_BUCKET:-}" --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes >/dev/null 2>&1
    aws ssm delete-parameter --name "/${name}/published" --region "${REGION}" >/dev/null 2>&1
    for key in state.json lock.json; do
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_PREFIX}/${name}/${REGION}/${key}" >/dev/null 2>&1
    done
  done
  aws s3 rm "s3://${STATE_BUCKET}/${INDEX_KEY}" >/dev/null 2>&1
  s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}/" noncurrent || true
  aws ssm delete-parameter --name "${TOGGLE}" --region "${REGION}" >/dev/null 2>&1
) }
cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  teardown || true
  rm -f "${OUTPUT_FILE}" "${INDEX_FILE}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
teardown || true

deploy() {
  local step="$1" target="${STACK}"
  shift
  if [[ "${step}" == reader-* ]]; then target=--all; fi
  if [[ "${step}" != retry ]]; then set -- --strict-getatt "$@"; fi
  CDKD_TEST_UPDATE="${step}" node "${LOCAL_DIST}" deploy "${target}" --state-bucket "${STATE_BUCKET}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" --outputs-file "${OUTPUT_FILE}" --yes "$@"
}
read_state() {
  aws s3 cp "s3://${STATE_BUCKET}/${1:-${STATE_KEY}}" -
}
check_parameter() {
  local current
  current=$(aws ssm get-parameter --name "${1:-${PARAM}}" --region "${REGION}" --query Parameter --output json) || return 1
  jq -e --arg value "${2:-10.122.0.0/16}" '.Value == $value and .Version == 1' <<<"${current}" >/dev/null || {
    echo "FAIL: the parameter changed: ${current}" >&2; exit 1;
  }
}
check_reader() {
  local actual
  actual=$(read_state "${READER_KEY}") || return 1
  if ! jq -e --arg value "$1" --arg alias "${ALIAS}" \
      '.outputs == {ConsumedSegment:$value, ($alias):$value, Local:"original-local"} and .exportNames == [$alias]' <<<"${actual}" >/dev/null ||
      ! jq -e --arg stack "${CONSUMER}" --arg value "$1" \
      '.[$stack] == {ConsumedSegment:$value, Local:"original-local"}' "${OUTPUT_FILE}" >/dev/null; then
    echo "FAIL: unexpected consumer state or outputs file" >&2; exit 1
  fi
  read_state "${INDEX_KEY}" | jq -e --arg value "$1" --arg alias "${ALIAS}" --arg producer "${STACK}" --arg consumer "${CONSUMER}" \
    '(.exports.CdkdOutputPreviewSegment | .producerStack == $producer and .value == $value) and
     (.exports[$alias] | .producerStack == $consumer and .value == $value)' >/dev/null || {
    echo "FAIL: unexpected producer or consumer export index entry" >&2; exit 1;
  }
  check_parameter "${READER_PARAM}" unchanged
}
remove_index_entry() {
  local etag patched
  etag=$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${INDEX_KEY}" \
    --query ETag --output text "${INDEX_FILE}") || return 1
  patched=$(jq -ce --arg stack "${STACK}" --arg region "${REGION}" \
    'select(.exports.CdkdOutputPreviewSegment | .producerStack == $stack and .producerRegion == $region and .value == "10.122.1.0/24")
     | del(.exports.CdkdOutputPreviewSegment)' "${INDEX_FILE}") || return 1
  printf '%s\n' "${patched}" >"${INDEX_FILE}" || return 1
  aws s3api put-object --bucket "${STATE_BUCKET}" --key "${INDEX_KEY}" --body "${INDEX_FILE}" \
    --content-type application/json --if-match "${etag}" >/dev/null
}
index_version() {
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INDEX_KEY}" --query '[VersionId,ETag]' --output text
}
check_values() {
  local actual
  actual=$(read_state) || return 1
  jq -e --argjson expected "$1" --argjson exports "$2" \
    '.outputs == $expected and (.exportNames // []) == $exports' <<<"${actual}" >/dev/null || {
    echo "FAIL: unexpected state: ${actual}" >&2; exit 1;
  }
  jq -e --arg stack "${STACK}" --argjson expected "${3:-$1}" '(.[$stack] // {}) == $expected' "${OUTPUT_FILE}" >/dev/null || {
    echo "FAIL: wrong outputs file" >&2; cat "${OUTPUT_FILE}" >&2; exit 1;
  }
  check_parameter
}
UNRESOLVED='No resource changes. Some outputs could not be resolved.'
PARTIAL='Partial counts, without the unresolved outputs. Output keys (including export aliases): '
preview() {
  local step="$1" expected="$2" exports="$3" consumer="${4:-}" previous reader file output after
  previous=$(read_state) || return 1
  if [[ "${step}" == reader-* ]]; then reader=$(read_state "${READER_KEY}") || return 1; fi
  file=$(cat "${OUTPUT_FILE}") || return 1
  output=$(deploy "${step}" --dry-run 2>&1) || { echo "${output}" >&2; exit 1; }
  if ! grep -qF 'Dry run completed' <<<"${output}" || ! grep -qF "${expected}" <<<"${output}" ||
      ! grep -qF "${exports}" <<<"${output}" ||
      grep -qE "(${STACK}|${CONSUMER})\.[^ ]+ = |10\.122\.[13]\.0/24|(original|edited)-local" <<<"${output}"; then
    echo "FAIL: dry run for ${step}: ${output}" >&2; exit 1
  fi
  if [[ "${step}" == baseline ]] && grep -qF 'No resource changes.' <<<"${output}"; then
    echo "FAIL: dry run reported a change to the baseline: ${output}" >&2; exit 1
  fi
  if [[ "${step}" != baseline ]] && grep -qF 'Stack is up to date.' <<<"${output}"; then
    echo "FAIL: dry run missed a change for ${step}: ${output}" >&2; exit 1
  fi
  if [[ "${expected}" == "${UNRESOLVED}" ]] && grep -qE 'Output keys|Exports:' <<<"${output}"; then
    echo "FAIL: dry run counted a failed lookup: ${output}" >&2; exit 1
  fi
  if [[ "${expected}" != "${UNRESOLVED}" && "${exports}" != "${UNRESOLVED}" ]] && grep -qF "${UNRESOLVED}" <<<"${output}"; then
    echo "FAIL: dry run missed a resolved output for ${step}: ${output}" >&2; exit 1
  fi
  if [[ "${expected}" != "${PARTIAL}"* && -z "${consumer}" ]] && grep -qF 'Partial counts' <<<"${output}"; then
    echo "FAIL: dry run labeled complete counts as partial for ${step}: ${output}" >&2; exit 1
  fi
  if [[ "${step}" == reader-* ]]; then
    local lines=1
    if [[ -n "${consumer}" ]]; then lines=2; fi
    # The consumer depends on the producer, so its verdict follows the first completion.
    [[ "$(grep -cF 'Dry run completed' <<<"${output}")" == 2 &&
       "$(grep -cF 'Output keys' <<<"${output}")" == "${lines}" &&
       "$(grep -cF 'Exports:' <<<"${output}")" == "${lines}" &&
       "$(grep -cF "${UNRESOLVED}" <<<"${output}")" == 1 &&
       "${output%%Dry run completed*}" == *"${expected}"* &&
       "${output%%Dry run completed*}" != *'Partial counts'* &&
       "${output#*Dry run completed}" == *"${consumer}"*"${UNRESOLVED}"* ]] || {
      echo "FAIL: wrong producer or consumer verdict for ${step}: ${output}" >&2; exit 1
    }
    after=$(read_state "${READER_KEY}") || return 1
    [[ "${after}" == "${reader}" ]] || { echo "FAIL: preview wrote consumer state" >&2; exit 1; }
  fi
  after=$(read_state) || return 1
  [[ "${after}" == "${previous}" && "$(cat "${OUTPUT_FILE}")" == "${file}" ]] || {
    echo "FAIL: preview wrote state or the outputs file" >&2; exit 1;
  }
}
preview_and_apply() {
  local output
  preview "$1" "$4" "$5"
  output=$(deploy "$1" 2>&1) || { echo "${output}" >&2; exit 1; }
  if ! grep -qF "$4" <<<"${output}" || ! grep -qF "$5" <<<"${output}" || grep -qF 'Stack is up to date.' <<<"${output}"; then
    echo "FAIL: wrong deploy summary for $1: ${output}" >&2; exit 1
  fi
  check_values "$2" "$3" "${6:-$2}"
}
set_toggle() {
  aws ssm put-parameter --name "${TOGGLE}" --region "${REGION}" --type String --value "$1" --overwrite >/dev/null
}
check_skipped() {
  read_state | jq -e --argjson expected "$1" \
    'if $expected == [] then .skippedOutputs == null else (.skippedOutputs | keys) == $expected end' >/dev/null || {
    echo "FAIL: expected skipped outputs $1" >&2; exit 1;
  }
}

deploy baseline
BASE='{"CdkdOutputPreviewSegment":"10.122.1.0/24"}'
check_values "${BASE}" '[]'
preview baseline 'No changes detected. Stack is up to date.' 'Dry run completed'
NONE='Exports: 0 added, 0 removed'
preview_and_apply hide '{}' '[]' '0 added, 0 changed, 1 removed' "${NONE}"
preview_and_apply show "${BASE}" '[]' '1 added, 0 changed, 0 removed' "${NONE}"
preview_and_apply export "${BASE}" '["CdkdOutputPreviewSegment"]' '0 added, 0 changed, 0 removed' 'Exports: 1 added, 0 removed'
CHANGED='{"CdkdOutputPreviewSegment":"10.122.3.0/24"}'
preview_and_apply change "${CHANGED}" '[]' '0 added, 1 changed, 0 removed' 'Exports: 0 added, 1 removed'

deploy reader-base
check_values "${BASE}" '["CdkdOutputPreviewSegment"]'
check_reader '10.122.1.0/24'
preview reader-get "0 added, 1 changed, 0 removed. ${NONE}" "${UNRESOLVED}"
# The renamed output keeps its export alias, so only its old key is certain to go.
preview reader-rename "0 added, 1 changed, 0 removed. ${NONE}" "${UNRESOLVED}" "${PARTIAL}0 added, 0 changed, 1 removed. ${NONE}"
preview reader-local "0 added, 1 changed, 0 removed. ${NONE}" "${UNRESOLVED}" "${PARTIAL}0 added, 1 changed, 0 removed. ${NONE}"
remove_index_entry
read_state "${INDEX_KEY}" | jq -e --arg alias "${ALIAS}" '(.exports | keys) == [$alias]' >/dev/null
BEFORE=$(index_version)
preview reader-import "0 added, 1 changed, 0 removed. ${NONE}" "${UNRESOLVED}"
AFTER=$(index_version)
[[ "${AFTER}" == "${BEFORE}" ]] || { echo "FAIL: dry run repaired the exports index" >&2; exit 1; }
deploy reader-import
check_values "${CHANGED}" '["CdkdOutputPreviewSegment"]'
check_reader '10.122.3.0/24'
CDKD_TEST_UPDATE=reader-import node "${LOCAL_DIST}" destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force
assert_gone "consumer parameter still exists" aws ssm get-parameter --name "${READER_PARAM}" --region "${REGION}"
assert_gone "consumer state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${READER_KEY}"
deploy change
check_values "${CHANGED}" '[]'

LEGACY=$(read_state | jq -ce 'select(.exportNames == []) | del(.exportNames)')
printf '%s\n' "${LEGACY}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}"
read_state | jq -e 'has("exportNames") | not' >/dev/null
preview_and_apply legacy '{"CdkdOutputPreviewSegment":"10.122.3.0/24","CdkdOutputPreviewAlias":"10.122.3.0/24"}' \
  '["CdkdOutputPreviewAlias"]' '1 added, 0 changed, 0 removed' 'Exports: 1 added, 0 removed' "${CHANGED}"
deploy change
check_values "${CHANGED}" '[]'

# The name may hold the secret, so the alias stays out of the counts.
preview literal "${PARTIAL}1 added, 0 changed, 0 removed. ${NONE}" "${UNRESOLVED}"

# Keep the template and skipped-output digests identical across both branches of Fn::If.
aws ssm put-parameter --name "${TOGGLE}" --region "${REGION}" --type String --value lookup >/dev/null
deploy retry
check_values "${CHANGED}" '[]'
check_skipped '["CdkdOutputPreviewSegment","FailedName","FirstPublication"]'
preview retry "${UNRESOLVED}" 'Dry run completed'
set_toggle name
preview retry "${PARTIAL}1 added, 1 changed, 0 removed. ${NONE}" "${UNRESOLVED}"
set_toggle recover
RECOVERED='{"CdkdOutputPreviewSegment":"10.122.1.0/24","FirstPublication":"10.122.1.0/24"}'
preview_and_apply retry "${RECOVERED}" '[]' '1 added, 1 changed, 0 removed' "${NONE}"
check_skipped '[]'

set_toggle name
deploy retry
check_values "${RECOVERED}" '[]'
check_skipped '["FailedName"]'
preview retry "${UNRESOLVED}" 'Dry run completed'
set_toggle recover
deploy retry
check_values "${RECOVERED}" '[]'
check_skipped '[]'
aws ssm delete-parameter --name "${TOGGLE}" --region "${REGION}"
assert_gone "toggle still exists" aws ssm get-parameter --name "${TOGGLE}" --region "${REGION}"

CDKD_TEST_UPDATE=change node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force
assert_gone "parameter still exists" aws ssm get-parameter --name "${PARAM}" --region "${REGION}"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}/" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}/" "output-preview state teardown"
trap - EXIT INT TERM
rm -f "${OUTPUT_FILE}" "${INDEX_FILE}"
echo "[verify] PASS — output and export previews match deploy with an unchanged parameter"
