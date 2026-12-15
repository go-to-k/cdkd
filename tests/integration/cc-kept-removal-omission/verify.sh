#!/usr/bin/env bash
# verify.sh — cdkd keeps a removed property CloudFormation keeps but Cloud
# Control cannot remove (go-to-k/cdkd#8169).
# Deploys an SSM association, then removes its schema-required Name beside a
# MaxErrors change: the deploy must succeed, SSM must keep the document and
# apply MaxErrors in place, and the next deploy and diff must be clean.
# Before the fix Cloud Control rejected `remove /Name` ("required key [Name]
# not found") and the deploy rolled back.
# The audit phases also compare blocked and allowed removals, check
# service-owned endpoints and retained settings, and verify that only the
# two measured SageMaker removals create new versions (#8040).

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
unset KRM_MOVE KRM_BREAK KRM_DROP_SEGMENT_TAGS KRM_ROLLBACK_SEGMENT KRM_MIXED_SEGMENT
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
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ec '
    .resources | {Assoc, Room, TagsOnly, Group, Alarm, Playback, Domain, Segment, Library, Project, IpSet, Rules,
      ResApp, ResPolicy, MoveApp, MovePolicy, PendingApp, PendingPolicy, Network, Site, Device, Detector, AuditLogGroup,
      SourceGroup, CardGroup, StatusGroup, SourcePackage, CardPackage, StatusPackage}
    | select(all(.[]; (.physicalId | type == "string" and length > 0) and (.properties | type == "object")))
  '
}
BEFORE=$(audit_state)
RES_APP=$(jq -er '.ResApp.physicalId' <<<"${BEFORE}")
RES_POLICY=$(jq -er '.ResPolicy.physicalId' <<<"${BEFORE}")
OLD_APP=$(jq -er '.MoveApp.physicalId' <<<"${BEFORE}")
OLD_POLICY=$(jq -er '.MovePolicy.physicalId' <<<"${BEFORE}")
PENDING_APP=$(jq -er '.PendingApp.physicalId' <<<"${BEFORE}")
PENDING_POLICY=$(jq -er '.PendingPolicy.physicalId' <<<"${BEFORE}")
NETWORK=$(jq -er '.Network.physicalId' <<<"${BEFORE}")
SITE=$(jq -er '.Site.physicalId' <<<"${BEFORE}")
DEVICE=$(jq -er '.Device.physicalId' <<<"${BEFORE}")
DETECTOR=$(jq -er '.Detector.physicalId' <<<"${BEFORE}")
LOG_GROUP=$(jq -er '.AuditLogGroup.physicalId' <<<"${BEFORE}")
assert_policy_held() {
  local policy app
  for app in "${RES_APP}" "${OLD_APP}"; do
    policy=$(aws resiliencehub describe-app --region "${REGION}" --app-arn "${app}" --query app.policyArn --output text) || return 1
    if [ "${app}" = "${RES_APP}" ]; then
      [ "${policy}" = "${RES_POLICY}" ] || { echo "FAIL: app lost its policy" >&2; exit 1; }
    else
      [ "${policy}" = "${OLD_POLICY}" ] || { echo "FAIL: second app lost its policy" >&2; exit 1; }
    fi
  done
}
assert_policy_held
IP_SET=$(jq -er '.IpSet.physicalId' <<<"${BEFORE}")
RULES=$(jq -er '.Rules.physicalId' <<<"${BEFORE}")
assert_waf() {
  local ips rules
  ips=$(aws wafv2 get-ip-set --region "${REGION}" --scope REGIONAL --name "${IP_SET%%|*}" --id "$(cut -d'|' -f2 <<<"${IP_SET}")") || return 1
  rules=$(aws wafv2 get-rule-group --region "${REGION}" --scope REGIONAL --name "${RULES%%|*}" --id "$(cut -d'|' -f2 <<<"${RULES}")") || return 1
  jq -e --arg d "$1" '.IPSet | .IPAddressVersion == "IPV6" and .Description == $d' <<<"${ips}" >/dev/null ||
    { echo "FAIL: IP set lost its IP version or missed its description change" >&2; exit 1; }
  jq -e --arg d "$1" '.RuleGroup | .Capacity == 17 and .Description == $d' <<<"${rules}" >/dev/null ||
    { echo "FAIL: rule group lost its capacity or missed its description change" >&2; exit 1; }
}
assert_waf before
ROOM=$(jq -er '.Room.physicalId' <<<"${BEFORE}")
TAG_ROOM=$(jq -er '.TagsOnly.physicalId' <<<"${BEFORE}")
GROUP=$(jq -er '.Group.physicalId' <<<"${BEFORE}")
ALARM=$(jq -er '.Alarm.physicalId' <<<"${BEFORE}")
PLAYBACK=$(jq -er '.Playback.physicalId' <<<"${BEFORE}")
DOMAIN=$(jq -er '.Domain.physicalId' <<<"${BEFORE}")
SEGMENT="segment${KRM_SUFFIX}"
LIBRARY=$(jq -er '.Library.physicalId' <<<"${BEFORE}")
PROJECT=$(jq -er '.Project.physicalId' <<<"${BEFORE}")
GROUP_PREFIX="cdkd-krm-${KRM_SUFFIX}"
jq -e --arg group "${GROUP_PREFIX}-Source" '
  .SourcePackage.properties.SourceUri == ("urn:audit:" + $group) and
  .CardPackage.properties.ModelCard.ModelCardStatus == "Draft" and
  .IpSet.properties.IPAddressVersion == "IPV6" and .Rules.properties.Capacity == 17 and
  .StatusPackage.properties.ModelApprovalStatus == "Rejected" and
  .StatusPackage.properties.CustomerMetadataProperties.audit == "seven" and
  .Playback.properties.HlsConfiguration == {} and
  .Playback.properties.DashConfiguration == {OriginManifestType:"SINGLE_PERIOD", MpdLocation:"DISABLED"} and
  .Segment.properties.Description == "audit-seven" and .Segment.properties.SegmentSort != null and
  .Library.properties.LibraryDescription == "audit-seven" and .Library.properties.Tags != null and
  .Project.properties.StandardOutputConfiguration.Document.GenerativeField.State == "ENABLED"
' <<<"${BEFORE}" >/dev/null || { echo "FAIL: audit state missing initial properties" >&2; exit 1; }

ENDPOINTS=""
assert_playback() {
  local live endpoints
  live=$(aws mediatailor get-playback-configuration --region "${REGION}" --name "${PLAYBACK}") || return 1
  jq -e --arg name "${PLAYBACK}" --arg origin "$1" --arg location "$2" '
    .Name == $name and .DashConfiguration.OriginManifestType == $origin and .DashConfiguration.MpdLocation == $location
  ' <<<"${live}" >/dev/null || { echo "FAIL: unexpected DASH settings" >&2; exit 1; }
  endpoints=$(jq -ec '
    [(.DashConfiguration, .HlsConfiguration) | .ManifestEndpointPrefix, .DualStackManifestEndpointPrefix]
    | select(all(.[]; type == "string" and length > 0))
  ' <<<"${live}") || { echo "FAIL: missing playback endpoints" >&2; exit 1; }
  if [ -z "${ENDPOINTS}" ]; then ENDPOINTS="${endpoints}"; fi
  [ "${endpoints}" = "${ENDPOINTS}" ] || { echo "FAIL: playback endpoints changed" >&2; exit 1; }
}

read_segment() {
  aws customer-profiles get-segment-definition --region "${REGION}" --domain-name "${DOMAIN}" \
    --segment-definition-name "${SEGMENT}" --output json
}

assert_segment() {
  local live
  live=$(read_segment) || return 1
  jq -e '
    .Description == "audit-seven" and
    .SegmentSort.Attributes == [{Name:"AccountNumber", Type:"PROFILE", DataType:"STRING", Order:"DESC"}]
  ' <<<"${live}" >/dev/null || { echo "FAIL: segment description or sort changed" >&2; exit 1; }
}

assert_segment_tags() {
  local live
  live=$(read_segment) || return 1
  jq -e --argjson before "${SEGMENT_BEFORE}" --argjson tags "$1" '
    .SegmentDefinitionArn == $before.SegmentDefinitionArn and
    .CreatedAt != null and .CreatedAt == $before.CreatedAt and
    ((.Tags // {}) | with_entries(select(
      .key == "Probe8242" or .key == "Drop8242" or .key == "Add8242" or .key == "External8242"
    ))) == $tags
  ' <<<"${live}" >/dev/null ||
    { echo "FAIL: #8242: segment identity or live tags differ from expected tags $1" >&2; exit 1; }
}

assert_segment_state() {
  jq -e --arg id "${SEGMENT_ID}" --argjson tags "$2" '
    .Segment.provisionedBy == "cc-api" and .Segment.physicalId == $id and
    (if $tags == {} then (.Segment.properties | has("Tags") | not)
     else (.Segment.properties.Tags | map({key: .Key, value: .Value}) | from_entries) == $tags end)
  ' <<<"$1" >/dev/null ||
    { echo "FAIL: #8242: segment Cloud Control state differs from expected identity or tags $2" >&2; exit 1; }
}

assert_bedrock() {
  local library project tags
  library=$(aws bedrock-data-automation get-data-automation-library --region "${REGION}" --library-arn "${LIBRARY}") || return 1
  project=$(aws bedrock-data-automation get-data-automation-project --region "${REGION}" --project-arn "${PROJECT}") || return 1
  tags=$(aws bedrock-data-automation list-tags-for-resource --region "${REGION}" --resource-arn "${LIBRARY}" \
    --query 'tags || `[]`' --output json) || return 1
  jq -e '.library.libraryDescription == "audit-seven"' <<<"${library}" >/dev/null ||
    { echo "FAIL: library description changed" >&2; exit 1; }
  jq -e '.project.standardOutputConfiguration.document.generativeField.state == "ENABLED"' <<<"${project}" >/dev/null ||
    { echo "FAIL: project standard output changed" >&2; exit 1; }
  jq -e --arg expected "$1" '
    [.[] | select(.key == "audit") | .value] == (if $expected == "" then [] else [$expected] end)
  ' <<<"${tags}" >/dev/null || { echo "FAIL: unexpected library audit tag" >&2; exit 1; }
}

assert_packages() {
  local logical arn live
  for logical in SourcePackage CardPackage StatusPackage; do
    arn=$(jq -er --arg id "${logical}" '.[$id].physicalId' <<<"$1") || return 1
    live=$(aws sagemaker describe-model-package --region "${REGION}" --model-package-name "${arn}") || return 1
    jq -e --arg arn "${arn}" --arg group "${GROUP_PREFIX}-${logical%Package}" --arg id "${logical}" --argjson initial "$2" '
      .ModelPackageArn == $arn and .ModelPackageGroupName == $group and
      (if $id == "StatusPackage" then
         .ModelApprovalStatus == "Rejected" and .CustomerMetadataProperties.audit == "seven"
       elif $initial | not then (has("SourceUri") or has("ModelCard")) | not
       elif $id == "SourcePackage" then .SourceUri == ("urn:audit:" + $group)
       else .ModelCard.ModelCardStatus == "Draft" and
         (.ModelCard.ModelCardContent | fromjson | .model_overview.model_description == "Metadata only")
       end)
    ' <<<"${live}" >/dev/null || { echo "FAIL: unexpected ${logical} version or metadata" >&2; exit 1; }
  done
}

assert_packages_gone() {
  local state=$1 logical arn
  shift
  for logical in "$@"; do
    arn=$(jq -er --arg id "${logical}" '.[$id].physicalId' <<<"${state}") || return 1
    # SageMaker returns ValidationException here. Only "does not exist" proves deletion.
    assert_gone "${logical} version still exists" aws sagemaker describe-model-package --region "${REGION}" --model-package-name "${arn}"
  done
}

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
  assert_playback "$4" "$5"
  assert_segment
  assert_bedrock "$3"
}
assert_live 320 3 "${KRM_SUFFIX}" SINGLE_PERIOD DISABLED
assert_packages "${BEFORE}" true
SEGMENT_ID=$(jq -er '.Segment.physicalId' <<<"${BEFORE}")
SEGMENT_BEFORE=$(read_segment)
SEGMENT_ARN=$(jq -er '.SegmentDefinitionArn | strings | select(length > 0)' <<<"${SEGMENT_BEFORE}")
assert_segment_state "${BEFORE}" '{"Probe8242":"old","Drop8242":"gone"}'
assert_segment_tags '{"Probe8242":"old","Drop8242":"gone"}'
aws customer-profiles tag-resource --region "${REGION}" --resource-arn "${SEGMENT_ARN}" \
  --cli-input-json '{"tags":{"External8242":"keep"}}'
assert_segment_tags '{"Probe8242":"old","Drop8242":"gone","External8242":"keep"}'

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
  'Alarm (AWS::MediaLive::CloudWatchAlarmTemplate): Description' \
  'Library (AWS::Bedrock::DataAutomationLibrary): LibraryDescription' \
  'Project (AWS::Bedrock::DataAutomationProject): StandardOutputConfiguration'
[ "$(audit_state)" = "${BEFORE}" ] || { echo "FAIL: refusal changed the state" >&2; exit 1; }
assert_live 320 3 "${KRM_SUFFIX}" SINGLE_PERIOD DISABLED
assert_packages "${BEFORE}" true

echo "==> Roll back the segment update after a dependent failure (#8242)"
if OUT=$(KRM_PHASE=audit KRM_ROLLBACK_SEGMENT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1); then
  echo "FAIL: invalid dependent queue was accepted" >&2; exit 1
fi
# The final state also matches a failed forward update. Prove the dependent
# failed and the rollback restored Segment, even with colored CLI output.
PLAIN=$(sed $'s/\033\\[[0-9;]*m//g' <<<"${OUT}")
grep -qF 'Failed to create SQS queue BadSegmentQueue' <<<"${PLAIN}" &&
  grep -qF 'Rollback: Segment restored successfully' <<<"${PLAIN}" || { echo "${OUT}"; exit 1; }
assert_segment_state "$(audit_state)" '{"Probe8242":"old","Drop8242":"gone"}'
assert_segment_tags '{"Probe8242":"old","Drop8242":"gone","External8242":"keep"}'
assert_segment

echo "==> Apply the tag beside settings CloudFormation keeps (#8242)"
KRM_PHASE=audit KRM_MIXED_SEGMENT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
MIXED=$(audit_state)
assert_segment_state "${MIXED}" '{"Probe8242":"mixed","Drop8242":"gone"}'
assert_segment_tags '{"Probe8242":"mixed","Drop8242":"gone","External8242":"keep"}'
assert_segment
jq -e --argjson before "${BEFORE}" '
  (.Segment.properties | del(.Tags)) == ($before.Segment.properties | del(.Tags))
' <<<"${MIXED}" >/dev/null || { echo "FAIL: recorded unapplied segment settings" >&2; exit 1; }

echo "==> Only the source and card removals replace model package versions"
PLAN=$(KRM_PHASE=allowed node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)
jq -e '
  [.[].destructiveChanges[] | [.logicalId, .impact]] | sort ==
    [["CardPackage", "WILL_REPLACE"], ["SourcePackage", "WILL_REPLACE"]]
' <<<"${PLAN}" >/dev/null || { echo "${PLAN}"; echo "FAIL: unexpected replacement plan" >&2; exit 1; }
KRM_PHASE=allowed node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes
AFTER=$(audit_state)
assert_segment_tags '{"Probe8242":"updated","Add8242":"new","External8242":"keep"}'
assert_segment_state "${AFTER}" '{"Probe8242":"updated","Add8242":"new"}'
assert_policy_held
assert_waf after
jq -e --argjson before "${BEFORE}" '
  def stable_ids: del(.SourcePackage, .CardPackage) | map_values(.physicalId);
  (stable_ids == ($before | stable_ids)) and
  ($before.ResApp.properties.ResiliencyPolicyArn == .ResPolicy.physicalId) and
  (.ResApp.properties | has("ResiliencyPolicyArn") | not) and
  (.ResApp.observedProperties.ResiliencyPolicyArn == .ResPolicy.physicalId) and
  (.PendingApp.properties.ResiliencyPolicyArn == null) and
  (.PendingApp.observedProperties.ResiliencyPolicyArn == .PendingPolicy.physicalId) and
  (.Device.properties | has("SiteId") | not) and
  (.Device.observedProperties.SiteId == $before.Device.properties.SiteId) and
  (.Site.physicalId == (.Network.physicalId + "|" + .Device.observedProperties.SiteId)) and
  (.Detector.properties | has("LogGroupArnList") | not) and
  (.Detector.observedProperties.LogGroupArnList == [(.AuditLogGroup.attributes.Arn | rtrimstr(":*"))]) and
  (.AuditLogGroup.attributes.Arn | endswith(":log-group:" + $before.AuditLogGroup.physicalId + ":*")) and
  ((.Detector.dependencies // []) | index("AuditLogGroup") == null) and
  (.AuditLogGroup.dependencies | index("Assoc") != null) and
  (.IpSet.properties | has("IPAddressVersion") | not) and (.Rules.properties | has("Capacity") | not) and
  ([$before.SourcePackage, $before.CardPackage, .SourcePackage, .CardPackage, .StatusPackage]
    | map(.physicalId) | unique | length == 5) and
  .SourcePackage.properties == ($before.SourcePackage.properties | del(.SourceUri)) and
  .CardPackage.properties == ($before.CardPackage.properties | del(.ModelCard)) and
  .StatusPackage.properties == ($before.StatusPackage.properties | del(.ModelApprovalStatus)) and
  (.Playback.properties | (has("DashConfiguration") or has("HlsConfiguration")) | not) and
  (.Segment.properties | (has("Description") or has("SegmentSort")) | not) and
  .Segment.properties.SegmentGroups == $before.Segment.properties.SegmentGroups and
  .Library.properties == ($before.Library.properties | del(.Tags)) and
  .Project.properties == $before.Project.properties and
  (.TagsOnly.properties | has("Tags") | not) and
  (.Room.properties | has("Name") | not) and (.Alarm.properties | has("Description") | not)
' <<<"${AFTER}" >/dev/null || { echo "FAIL: unexpected identities or removal state" >&2; exit 1; }
assert_live 321 2 "" MULTI_PERIOD EMT_DEFAULT
assert_packages "${AFTER}" false
assert_packages_gone "${BEFORE}" SourcePackage CardPackage
assert_blocked no-points 'Alarm (AWS::MediaLive::CloudWatchAlarmTemplate): DatapointsToAlarm'
[ "$(audit_state)" = "${AFTER}" ] || { echo "FAIL: alarm refusal changed the state" >&2; exit 1; }
assert_live 321 2 "" MULTI_PERIOD EMT_DEFAULT
assert_packages "${AFTER}" false

echo "==> Replace the second app and remove its still-associated policy (#8260)"
KRM_PHASE=allowed KRM_MOVE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes
NEW_APP=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -er '.resources.MoveApp.physicalId')
[ "${NEW_APP}" != "${OLD_APP}" ] || { echo "FAIL: app not replaced" >&2; exit 1; }
assert_gone "Old app still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::ResilienceHub::App --identifier "${OLD_APP}"
assert_gone "Old policy still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::ResilienceHub::ResiliencyPolicy --identifier "${OLD_POLICY}"

aws networkmanager get-devices --region "${REGION}" --global-network-id "${NETWORK}" --device-ids "${DEVICE##*|}" |
  jq -e --arg site "${SITE##*|}" '.Devices[0].SiteId == $site' >/dev/null
echo "==> Remove only the remaining managed segment tags (#8242)"
export KRM_DROP_SEGMENT_TAGS=true
KRM_PHASE=allowed KRM_MOVE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SEGMENT_TAG_REMOVAL_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ec '.resources | {Segment}')
assert_segment_tags '{"External8242":"keep"}'
assert_segment_state "${SEGMENT_TAG_REMOVAL_STATE}" '{}'
assert_segment

echo "==> Leave a replaced app attached to a current policy across levels (#8260)"
if OUT=$(KRM_PHASE=allowed KRM_MOVE=true KRM_BREAK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes --no-rollback 2>&1); then
  echo "FAIL: invalid queue was accepted" >&2; exit 1
fi
grep -q 'Bad' <<<"${OUT}" || { echo "${OUT}"; exit 1; }
PENDING_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
CURRENT_APP=$(jq -er '.resources.PendingApp.physicalId' <<<"${PENDING_STATE}")
jq -e --arg old "${PENDING_APP}" --arg policy "${PENDING_POLICY}" '
  .resources.PendingApp.physicalId != $old and
  (.resources.PendingPolicy.dependencies | index("Assoc") != null) and
  any(.supersededResources[]; .state.physicalId == $old and .state.observedProperties.ResiliencyPolicyArn == $policy)
' <<<"${PENDING_STATE}" >/dev/null || { echo "FAIL: missing pending old app" >&2; exit 1; }
echo "==> Destroy"
OUT=$(KRM_PHASE=allowed KRM_MOVE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1) ||
  { echo "${OUT}"; exit 1; }
echo "${OUT}"
awk '/Detector.*AWS::Logs::LogAnomalyDetector.*deleted/ { detector = NR }
     /AuditLogGroup.*AWS::Logs::LogGroup.*deleted/ { group = NR }
     END { exit !(detector && detector < group) }' <<<"${OUT}" ||
  { echo "FAIL: detector must go before the retained log group"; exit 1; }
assert_gone "Detector still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::Logs::LogAnomalyDetector --identifier "${DETECTOR}"
aws logs describe-log-groups --region "${REGION}" --log-group-name-prefix "${LOG_GROUP}" |
  jq -e --arg group "${LOG_GROUP}" 'all(.logGroups[]; .logGroupName != $group)' >/dev/null
assert_gone "Room still exists" aws ivschat get-room --region "${REGION}" --identifier "${ROOM}"
assert_gone "App still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::ResilienceHub::App --identifier "${RES_APP}"
assert_gone "Replacement app still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::ResilienceHub::App --identifier "${NEW_APP}"
assert_gone "Policy still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::ResilienceHub::ResiliencyPolicy --identifier "${RES_POLICY}"
for app in "${PENDING_APP}" "${CURRENT_APP}"; do
  assert_gone "Pending app still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::ResilienceHub::App --identifier "${app}"
done
assert_gone "Pending policy still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::ResilienceHub::ResiliencyPolicy --identifier "${PENDING_POLICY}"
assert_gone "Network still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::NetworkManager::GlobalNetwork --identifier "${NETWORK}"
assert_gone "IP set still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::WAFv2::IPSet --identifier "${IP_SET}"
assert_gone "Rule group still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::WAFv2::RuleGroup --identifier "${RULES}"
assert_gone "TagsOnly still exists" aws ivschat get-room --region "${REGION}" --identifier "${TAG_ROOM}"
assert_gone "Alarm still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::MediaLive::CloudWatchAlarmTemplate --identifier "${ALARM}"
assert_gone "Group still exists" aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::MediaLive::CloudWatchAlarmTemplateGroup --identifier "${GROUP}"
assert_gone "Playback still exists" aws mediatailor get-playback-configuration --region "${REGION}" --name "${PLAYBACK}"
assert_gone "Segment still exists" aws customer-profiles get-segment-definition --region "${REGION}" --domain-name "${DOMAIN}" --segment-definition-name "${SEGMENT}"
assert_gone "Domain still exists" aws customer-profiles get-domain --region "${REGION}" --domain-name "${DOMAIN}"
assert_gone "Library still exists" aws bedrock-data-automation get-data-automation-library --region "${REGION}" --library-arn "${LIBRARY}"
assert_gone "Project still exists" aws bedrock-data-automation get-data-automation-project --region "${REGION}" --project-arn "${PROJECT}"
assert_packages_gone "${AFTER}" SourcePackage CardPackage StatusPackage
for group in Source Card Status; do
  assert_gone "${group}Group still exists" aws sagemaker describe-model-package-group --region "${REGION}" --model-package-group-name "${GROUP_PREFIX}-${group}"
done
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
echo "[verify] PASS — verified omissions, refusals, resets and package replacements"
