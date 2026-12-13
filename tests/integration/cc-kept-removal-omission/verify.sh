#!/usr/bin/env bash
# verify.sh — cdkd keeps a removed property CloudFormation keeps but Cloud
# Control cannot remove (go-to-k/cdkd#8169).
# Deploys an SSM association, then removes its schema-required Name beside a
# MaxErrors change: the deploy must succeed, SSM must keep the document and
# apply MaxErrors in place, and the next deploy and diff must be clean.
# Before the fix Cloud Control rejected `remove /Name` ("required key [Name]
# not found") and the deploy rolled back.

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
. ../s3-versions.sh

STACK="CdkdCcKeptRemovalOmissionExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
KRM_SUFFIX="k$(date +%s | tail -c 9)"
export KRM_SUFFIX
ASSOC_NAME="cdkd-krm-assoc-${KRM_SUFFIX}"

cleanup() {
  echo "==> Cleanup"
  if [ -z "${STATE_BUCKET:-}" ] || [ ! -f "${LOCAL_DIST}" ]; then return 1; fi
  set +eu
  if ! node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
      echo "FAIL: state destroy failed, preserving state for recovery" >&2
      exit 1
    fi
  fi
  # Recover an unrecorded association from this run only.
  for id in $(aws ssm list-associations --region "${REGION}" \
    --query "Associations[?AssociationName=='${ASSOC_NAME}'].AssociationId" --output text 2>/dev/null); do
    aws ssm delete-association --region "${REGION}" --association-id "${id}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

assoc_id() {
  aws ssm list-associations --region "${REGION}" \
    --association-filter-list "key=AssociationName,value=${ASSOC_NAME}" \
    --query "Associations[?AssociationName=='${ASSOC_NAME}'].AssociationId" --output text
}
assoc_field() { # usage: assoc_field <id> <AssociationDescription field>
  aws ssm describe-association --region "${REGION}" --association-id "$1" \
    --query "AssociationDescription.$2" --output text
}

echo "==> Deploy (phase 1: Name declared)"
KRM_PHASE=1 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
ID=$(assoc_id)
[ -n "${ID}" ] && [ "${ID}" != "None" ] || { echo "FAIL: phase 1: ${ASSOC_NAME} not found" >&2; exit 1; }
[ "$(assoc_field "${ID}" Name)" = "AWS-UpdateSSMAgent" ] || { echo "FAIL: phase 1: unexpected document" >&2; exit 1; }
echo "    OK: ${ASSOC_NAME} (${ID}) deployed"

echo "==> Deploy (phase 2: Name removed, MaxErrors changed) — must succeed, SSM keeps the document"
set +e
OUT=$(KRM_PHASE=2 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
RC=$?
set -e
echo "${OUT}"
[ "${RC}" = "0" ] || { echo "FAIL: #8169: removing Name failed (rc=${RC}); CloudFormation completes this update" >&2; exit 1; }
if grep -qF 'required key [Name] not found' <<<"${OUT}"; then
  echo "FAIL: #8169: the remove /Name patch reached Cloud Control" >&2; exit 1
fi
[ "$(assoc_id)" = "${ID}" ] || { echo "FAIL: phase 2: the association was replaced" >&2; exit 1; }
[ "$(assoc_field "${ID}" Name)" = "AWS-UpdateSSMAgent" ] || { echo "FAIL: phase 2: the document changed" >&2; exit 1; }
[ "$(assoc_field "${ID}" MaxErrors)" = "2" ] || { echo "FAIL: phase 2: MaxErrors did not reach AWS" >&2; exit 1; }
echo "    OK: updated in place, Name kept, MaxErrors 2"

echo "==> Deploy + diff (phase 2 again) — no changes"
OUT=$(KRM_PHASE=2 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
grep -qF 'No changes detected' <<<"${OUT}" || { echo "${OUT}"; echo "FAIL: #8169: the redeploy was not a no-op" >&2; exit 1; }
OUT=$(KRM_PHASE=2 node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
grep -qF 'No changes detected' <<<"${OUT}" || { echo "${OUT}"; echo "FAIL: #8169: cdkd diff is not clean" >&2; exit 1; }
echo "    OK: next deploy and diff clean"

echo "==> Drift (phase 2) — AWS keeps Name, the record follows the template: no drift"
set +e
OUT=$(KRM_PHASE=2 node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
RC=$?
set -e
# rc 0 and the clean row, never the "no drift detected, but NOTHING was compared" variant.
if [ "${RC}" != "0" ] || ! grep -qF 'no drift detected (1 resource checked' <<<"${OUT}" || grep -qF 'no drift detected, but' <<<"${OUT}"; then
  echo "${OUT}"; echo "FAIL: #8169: cdkd drift is not clean (rc=${RC})" >&2; exit 1
fi
echo "    OK: no drift"

echo "==> Conditional removals (#8040): create with the properties set"
KRM_PHASE=audit node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
audit_state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ec '.resources | {Room, TagsOnly, Group, Alarm}'
}
BEFORE=$(audit_state)
ROOM=$(jq -er '.Room.physicalId' <<<"${BEFORE}")
TAG_ROOM=$(jq -er '.TagsOnly.physicalId' <<<"${BEFORE}")
GROUP=$(jq -er '.Group.physicalId' <<<"${BEFORE}")
ALARM=$(jq -er '.Alarm.physicalId' <<<"${BEFORE}")
assert_live() {
  local room tag_room alarm
  tag_room=$(aws ivschat get-room --region "${REGION}" --identifier "${TAG_ROOM}") || return 1
  jq -e --arg expected "$3" '
    if $expected == "" then (.tags // {} | has("audit") | not)
    else .tags.audit == $expected end
  ' <<<"${tag_room}" >/dev/null ||
    { echo "FAIL: unexpected audit tag on TagsOnly" >&2; exit 1; }
  room=$(aws ivschat get-room --region "${REGION}" --identifier "${ROOM}") || return 1
  alarm=$(aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::MediaLive::CloudWatchAlarmTemplate \
    --identifier "${ALARM}" --query ResourceDescription.Properties --output text) || return 1
  jq -e --arg name "room-${KRM_SUFFIX}" --argjson length "$1" \
    '.name == $name and .maximumMessageLength == $length' <<<"${room}" >/dev/null ||
    { echo "FAIL: unexpected room name or message length" >&2; exit 1; }
  jq -e --argjson points "$2" '.Description == "audit-six" and .DatapointsToAlarm == $points' <<<"${alarm}" >/dev/null ||
    { echo "FAIL: unexpected alarm description or datapoints" >&2; exit 1; }
}
assert_live 320 3 "${KRM_SUFFIX}"

assert_blocked() {
  local phase=$1 cmd rc out removal
  shift
  for cmd in diff deploy; do
    rc=0
    out=$(KRM_PHASE="${phase}" node "${LOCAL_DIST}" "${cmd}" "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || rc=$?
    if [ "${rc}" = 0 ] || { [ "${cmd}" = diff ] && [ "${rc}" != 3 ]; }; then
      echo "${out}"; echo "FAIL: expected a refusal from ${cmd} in phase ${phase} (#8040)" >&2; exit 1
    fi
    for removal in "$@"; do
      grep -qF "${removal} is removed from the template" <<<"${out}" ||
        { echo "${out}"; echo "FAIL: ${cmd} missed ${removal} (#8040)" >&2; exit 1; }
    done
  done
}
# The alarm reads back a default even when the template supplied none.
# The room loses both settings together, leaving only tags.
assert_blocked blocked 'Room (AWS::IVSChat::Room): Name' 'Room (AWS::IVSChat::Room): MaximumMessageLength' \
  'Alarm (AWS::MediaLive::CloudWatchAlarmTemplate): Description'
[ "$(audit_state)" = "${BEFORE}" ] || { echo "FAIL: refusal changed the state" >&2; exit 1; }
assert_live 320 3 "${KRM_SUFFIX}"

echo "==> Remove Name and Description beside explicit settings, in place"
KRM_PHASE=allowed node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
AFTER=$(audit_state)
jq -e --arg room "${ROOM}" --arg alarm "${ALARM}" --arg tags "${TAG_ROOM}" '
  .TagsOnly.physicalId == $tags and (.TagsOnly.properties | has("Tags") | not) and
  .Room.physicalId == $room and .Alarm.physicalId == $alarm and
  (.Room.properties | has("Name") | not) and (.Alarm.properties | has("Description") | not)
' <<<"${AFTER}" >/dev/null || { echo "FAIL: expected in-place removals" >&2; exit 1; }
assert_live 321 2 ""
assert_blocked no-points 'Alarm (AWS::MediaLive::CloudWatchAlarmTemplate): DatapointsToAlarm'
[ "$(audit_state)" = "${AFTER}" ] || { echo "FAIL: alarm refusal changed the state" >&2; exit 1; }
assert_live 321 2 ""

echo "==> Destroy"
KRM_PHASE=allowed node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "Room still exists" aws ivschat get-room --region "${REGION}" --identifier "${ROOM}"
assert_gone "TagsOnly still exists" aws ivschat get-room --region "${REGION}" --identifier "${TAG_ROOM}"
assert_gone "Alarm still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::MediaLive::CloudWatchAlarmTemplate --identifier "${ALARM}"
assert_gone "Group still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::MediaLive::CloudWatchAlarmTemplateGroup --identifier "${GROUP}"
assert_gone "${ASSOC_NAME} still exists after destroy" aws ssm describe-association --region "${REGION}" --association-id "${ID}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state remains after destroy" >&2
  exit 1
fi
echo "    OK: association and state gone"
trap - EXIT INT TERM
cleanup
# AFTER cleanup: its `aws s3 rm` of each key writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-kept-removal-omission state teardown"
echo ""
echo "[verify] PASS — cc-kept-removal-omission: Name removal kept by omission, next deploy clean"
