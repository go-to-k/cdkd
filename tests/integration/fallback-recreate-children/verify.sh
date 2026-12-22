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

STACK="CdkdFallbackRecreateChildrenExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOG_GROUP="/cdkd-integ/${STACK}/parent"
STREAM_NAME="child-stream"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
GEN_PARAM="/cdkd-integ/${STACK}/generated-name"
GEN_IDS_FILE="$(mktemp)"

state_json() {
  local json
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${json}"
}

streams() {
  aws logs describe-log-streams --log-group-name "${LOG_GROUP}" --log-stream-name-prefix "${STREAM_NAME}" \
    --region "${REGION}" --query "length(logStreams[?logStreamName=='${STREAM_NAME}'])" --output text
}

created() {
  aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
    --query "logGroups[?logGroupName=='${LOG_GROUP}'].creationTime | [0]" --output text
}

record_key() {
  local json keys n
  json=$(state_json) || exit 1
  keys=$(jq -r --arg p "$1" '.resources | keys[] | select(startswith($p))' <<<"${json}")
  n=$(printf '%s' "${keys}" | grep -c . || true)
  [ "${n}" = "1" ] || { echo "FAIL: ${n} state records whose logical id starts with $1, expected 1" >&2; exit 1; }
  printf '%s\n' "${keys}"
}

record_field() {
  local key
  key=$(record_key "$1") || exit 1
  state_json | jq -r --arg k "${key}" ".resources[\$k]$2 // empty"
}

gen_group() {
  record_field GeneratedLogGroup .physicalId
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${STATE_BUCKET:-}" ] && (gen_group) >>"${GEN_IDS_FILE}" 2>/dev/null
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1 || true
  while read -r g; do
    [ -n "${g}" ] && aws logs delete-log-group --log-group-name "${g}" --region "${REGION}" >/dev/null 2>&1
  done <"${GEN_IDS_FILE}"
  aws ssm delete-parameter --name "${GEN_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  rm -f "${GEN_IDS_FILE}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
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

echo "==> Phase 1: Deploy (STANDARD class)"
env -u CDKD_TEST_PHASE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
F0=$(streams)
[ "${F0}" = "1" ] || { echo "FAIL: phase 1: ${F0} log stream(s) named ${STREAM_NAME} in ${LOG_GROUP}, expected 1" >&2; exit 1; }
C0=$(created)
[ -n "${C0}" ] && [ "${C0}" != "None" ] || { echo "FAIL: no creationTime for ${LOG_GROUP}" >&2; exit 1; }
STREAM_KEY=$(record_key ChildStream)
GEN_STREAM_KEY=$(record_key GeneratedChildStream)
GEN_PARAM_KEY=$(record_key GeneratedNameParam)
[ -n "${STREAM_KEY}" ] || { echo "FAIL: no AWS::Logs::LogStream record after phase 1" >&2; exit 1; }
echo "    OK: log group ${LOG_GROUP} with its log stream"
G0=$(gen_group)
[ -n "${G0}" ] || { echo "FAIL: no GeneratedLogGroup record after phase 1" >&2; exit 1; }
printf '%s\n' "${G0}" >>"${GEN_IDS_FILE}"
V0=$(aws ssm get-parameter --name "${GEN_PARAM}" --region "${REGION}" --query Parameter.Value --output text)
PV0=$(aws ssm get-parameter --name "${GEN_PARAM}" --region "${REGION}" --query Parameter.Version --output text)
[ "${V0}" = "${G0}" ] || { echo "FAIL: phase 1: ${GEN_PARAM} holds ${V0}, expected ${G0}" >&2; exit 1; }
echo "    OK: generated-name log group ${G0}, named by ${GEN_PARAM}"

echo "==> Phase 2: THE ARM -- change the class; the planned replacement re-creates the log groups"
PLAN=$(env CDKD_TEST_PHASE=reclass node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 \
  | sed $'s/\x1b\\[[0-9;]*m//g') || {
  printf '%s\n' "${PLAN}" >&2
  echo "FAIL: premise: cdkd diff failed" >&2
  exit 1
}
# The row cdkd's diff prints for property $2 of resource $1: the indented
# `- <prop>:` line under that resource's `[~] <id> (` header. The header and
# the property name are the sentinels: each must be present before the row's
# markers are read, so a reworded plan fails loudly instead of reading as
# "not planned".
plan_row() {
  local block row
  block=$(awk -v id="$1" '/^ *\[[-+~]\] / { inblk = ($2 == id); if (inblk) print; next } inblk { print }' <<<"${PLAN}")
  [ -n "${block}" ] || {
    printf '%s\n' "${PLAN}" >&2
    echo "FAIL: premise: the diff prints no [~] row for $1 (plan above)" >&2
    return 1
  }
  row=$(grep -E "^ +- $2:" <<<"${block}" || true)
  [ -n "${row}" ] || {
    printf '%s\n' "${block}" >&2
    echo "FAIL: premise: the diff lists $1 but no $2 row under it (block above)" >&2
    return 1
  }
  printf '%s\n' "${row}"
}
# plan_marks <logical id> <property> <marker>...: every marker is on the row.
plan_marks() {
  local id="$1" prop="$2" row m
  shift 2
  row=$(plan_row "${id}" "${prop}") || exit 1
  for m in "$@"; do
    grep -qF "${m}" <<<"${row}" || {
      echo "FAIL: premise: the diff's ${prop} row for ${id} lacks ${m}: ${row}" >&2
      exit 1
    }
  done
}
plan_marks ParentLogGroup LogGroupClass '[requires replacement]'
plan_marks "${STREAM_KEY}" LogGroupName '[may require replacement]' '[replacement propagated]'
plan_marks GeneratedLogGroup LogGroupClass '[requires replacement]'
plan_marks "${GEN_STREAM_KEY}" LogGroupName '[may require replacement]' '[replacement propagated]'
plan_marks "${GEN_PARAM_KEY}" Value '[replacement propagated]'
# --replace: the fixed-name log group cannot be created before the old one is
# deleted, and without it cdkd refuses that delete-first order.
# --force-stateful-recreation: a log group with a stream is stateful.
OUT=$(env CDKD_TEST_PHASE=reclass node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --replace --force-stateful-recreation --yes 2>&1 | sed $'s/\x1b\\[[0-9;]*m//g') || {
  printf '%s\n' "${OUT}" >&2
  echo "FAIL: the reclass deploy failed" >&2
  exit 1
}
printf '%s\n' "${OUT}"
for g in ParentLogGroup GeneratedLogGroup; do
  grep -qF "Replacing ${g} (AWS::Logs::LogGroup) - immutable properties changed: LogGroupClass" <<<"${OUT}" || {
    echo "FAIL: premise: the deploy did not replace ${g} through LogGroupClass (output above)" >&2
    exit 1
  }
done
grep -qF "Replacing ${STREAM_KEY} (AWS::Logs::LogStream) - stored in ParentLogGroup, which was re-created under the same id" <<<"${OUT}" || {
  echo "FAIL: the deploy did not name ParentLogGroup as the reason ${STREAM_KEY} was replaced (output above)" >&2
  exit 1
}
C1=$(created)
[ -n "${C1}" ] && [ "${C1}" != "None" ] && [ "${C1}" != "${C0}" ] || { echo "FAIL: premise: the log group was not re-created (creationTime ${C0} -> ${C1:-<none>})" >&2; exit 1; }
CLASS=$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
  --query "logGroups[?logGroupName=='${LOG_GROUP}'].logGroupClass | [0]" --output text)
[ "${CLASS}" = "INFREQUENT_ACCESS" ] || { echo "FAIL: premise: the re-created log group has class ${CLASS}" >&2; exit 1; }
F1=$(streams)
[ "${F1}" = "1" ] || { echo "FAIL: the re-created log group holds ${F1} log stream(s) named ${STREAM_NAME}, expected 1 -- the stream that went with the old log group was not re-created (issue #4444)" >&2; exit 1; }
HELD=$(state_json | jq -r --arg k "${STREAM_KEY}" '.resources | has($k)')
[ "${HELD}" = "true" ] || { echo "FAIL: state no longer records ${STREAM_KEY}" >&2; exit 1; }
echo "    OK: log group re-created under the new class; its log stream is back"

G1=$(gen_group)
printf '%s\n' "${G1}" >>"${GEN_IDS_FILE}"
[ -n "${G1}" ] && [ "${G1}" != "${G0}" ] || { echo "FAIL: premise: the generated-name log group kept its name ${G0} across its replacement; the arm needs a new id (issue #7081)" >&2; exit 1; }
GEN_CLASS=$(aws logs describe-log-groups --log-group-name-prefix "${G1}" --region "${REGION}" \
  --query "logGroups[?logGroupName=='${G1}'].logGroupClass | [0]" --output text)
[ "${GEN_CLASS}" = "INFREQUENT_ACCESS" ] || { echo "FAIL: premise: the replacement log group ${G1} has class ${GEN_CLASS}" >&2; exit 1; }
OLD_LEFT=$(aws logs describe-log-groups --log-group-name-prefix "${G0}" --region "${REGION}" \
  --query "length(logGroups[?logGroupName=='${G0}'])" --output text)
[ "${OLD_LEFT}" = "0" ] || { echo "FAIL: premise: the replaced log group ${G0} still exists" >&2; exit 1; }
V1=$(aws ssm get-parameter --name "${GEN_PARAM}" --region "${REGION}" --query Parameter.Value --output text)
PV1=$(aws ssm get-parameter --name "${GEN_PARAM}" --region "${REGION}" --query Parameter.Version --output text)
# Updated in place, not deleted and re-created: a re-created parameter starts
# again at version 1.
[ "${PV1}" -gt "${PV0}" ] || { echo "FAIL: ${GEN_PARAM} is at version ${PV1} after the replacement (was ${PV0}); expected an in-place update to raise it" >&2; exit 1; }
[ "${V1}" = "${G1}" ] || { echo "FAIL: SSM parameter ${GEN_PARAM} holds ${V1} after the replacement of the generated-name log group ${G0} -> ${G1}; expected the new name (issue #7081)" >&2; exit 1; }
V1_STATE=$(record_field GeneratedNameParam .properties.Value)
[ "${V1_STATE}" = "${G1}" ] || { echo "FAIL: state records ${GEN_PARAM}'s value as ${V1_STATE}, expected ${G1} (issue #7081)" >&2; exit 1; }
GEN_STREAMS=$(aws logs describe-log-streams --log-group-name "${G1}" --log-stream-name-prefix "${STREAM_NAME}" \
  --region "${REGION}" --query "length(logStreams[?logStreamName=='${STREAM_NAME}'])" --output text)
[ "${GEN_STREAMS}" = "1" ] || { echo "FAIL: the replacement log group ${G1} holds ${GEN_STREAMS} log stream(s) named ${STREAM_NAME}, expected 1 -- the reader whose create-only LogGroupName names it was not replaced (issue #7081)" >&2; exit 1; }
GEN_STREAM_GROUP=$(record_field GeneratedChildStream .properties.LogGroupName)
[ "${GEN_STREAM_GROUP}" = "${G1}" ] || { echo "FAIL: state records GeneratedChildStream in log group ${GEN_STREAM_GROUP}, expected ${G1} (issue #7081)" >&2; exit 1; }
echo "    OK: the generated-name log group moved ${G0} -> ${G1}; its parameter and log stream followed it"

echo "==> Phase 3: Destroy + gone-probes"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
LEFT=$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
  --query "length(logGroups[?logGroupName=='${LOG_GROUP}'])" --output text)
[ "${LEFT}" = "0" ] || { echo "FAIL: log group ${LOG_GROUP} survived destroy" >&2; exit 1; }
GEN_LEFT=$(aws logs describe-log-groups --log-group-name-prefix "${G1}" --region "${REGION}" \
  --query "length(logGroups[?logGroupName=='${G1}'])" --output text)
[ "${GEN_LEFT}" = "0" ] || { echo "FAIL: log group ${G1} survived destroy" >&2; exit 1; }
assert_gone "SSM parameter ${GEN_PARAM} survived destroy" \
  aws ssm get-parameter --name "${GEN_PARAM}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

echo "[verify] PASS — fallback-recreate-children (a re-created log group's stream comes back; a new-id replacement's readers follow it)"
