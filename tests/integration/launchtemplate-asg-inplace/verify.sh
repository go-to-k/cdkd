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

. ../revert-identity.sh
REVERT_DIR=""

STACK="LaunchTemplateAsgInplaceStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LT_NAME="cdkd-lt-asg-inplace"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # A planted state record must be restored BEFORE anything else reads it.
  if [ "${STATE_PLANTED:-0}" = 1 ] && [ -s "${STATE_ORIG:-}" ]; then
    aws s3 cp "${STATE_ORIG}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1
  fi
  for tmp in "${STATE_ORIG:-}" "${STATE_LEGACY:-}" "${DRIFT_JSON:-}" "${DRIFT_ERR:-}"; do
    [ -n "${tmp}" ] && rm -f "${tmp}"
  done
  rm -rf "${REVERT_DIR:-}"
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

asg_max_size() {
  aws autoscaling describe-auto-scaling-groups \
    --auto-scaling-group-names "$1" --region "${REGION}" \
    --query 'AutoScalingGroups[0].MaxSize' --output text
}

asg_version() {
  local asg_name="$1"
  aws autoscaling describe-auto-scaling-groups \
    --auto-scaling-group-names "${asg_name}" --region "${REGION}" \
    --query 'AutoScalingGroups[0].LaunchTemplate.Version' --output text 2>/dev/null
}

lt_latest_version() {
  aws ec2 describe-launch-templates \
    --launch-template-names "${LT_NAME}" --region "${REGION}" \
    --query 'LaunchTemplates[0].LatestVersionNumber' --output text 2>/dev/null
}

asg_removal_props() {
  local asg_name="$1"
  aws autoscaling describe-auto-scaling-groups \
    --auto-scaling-group-names "${asg_name}" --region "${REGION}" \
    --query 'AutoScalingGroups[0].[HealthCheckGracePeriod, MaxInstanceLifetime, join(`,`, TerminationPolicies)]' \
    --output text
}

asg_impairment_policy() {
  aws autoscaling describe-auto-scaling-groups \
    --auto-scaling-group-names "$1" --region "${REGION}" \
    --query 'AutoScalingGroups[0].[AvailabilityZoneImpairmentPolicy.ZonalShiftEnabled, AvailabilityZoneImpairmentPolicy.ImpairedZoneHealthCheckBehavior]' \
    --output text
}

assert_nondefault_props() {
  local phase="$1" asg_name="$2" grace lifetime policies
  read -r grace lifetime policies < <(asg_removal_props "${asg_name}")
  if [ "${grace}" != "90" ] || [ "${lifetime}" != "604800" ] || [ "${policies}" != "OldestInstance" ]; then
    echo "FAIL: ${phase}: expected HealthCheckGracePeriod=90 / MaxInstanceLifetime=604800 / TerminationPolicies=OldestInstance, got '${grace}' / '${lifetime}' / '${policies}'" >&2
    exit 1
  fi
  echo "    OK: ${phase}: non-default ASG props live (grace=90, lifetime=604800, policies=OldestInstance)"
  local impairment
  impairment=$(asg_impairment_policy "${asg_name}")
  if [ "${impairment}" != "$(printf 'True\tReplaceUnhealthy')" ]; then
    echo "FAIL: ${phase}: expected AvailabilityZoneImpairmentPolicy 'True ReplaceUnhealthy', got '${impairment}' (issue #1160)" >&2
    exit 1
  fi
  echo "    OK: ${phase}: AvailabilityZoneImpairmentPolicy live (zonal shift on, ReplaceUnhealthy)"
}

asg_2762_props() {
  aws autoscaling describe-auto-scaling-groups \
    --auto-scaling-group-names "$1" --region "${REGION}" \
    --query 'AutoScalingGroups[0].[PlacementGroup, InstanceLifecyclePolicy.RetentionTriggers.TerminateHookAbandon]' \
    --output text
}
asg_zone_ids() {
  aws autoscaling describe-auto-scaling-groups \
    --auto-scaling-group-names "$1" --region "${REGION}" \
    --query "join(',', sort(AutoScalingGroups[0].AvailabilityZoneIds || \`[]\`))" --output text
}
assert_asg_sdk_route() { # $1 = label
  local state route
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}") || return 1
  route=$(echo "${state}" | jq -r '.resources.Asg.provisionedBy // "absent"')
  if [ "${route}" != "sdk" ]; then
    echo "FAIL: $1: the Asg record's provisionedBy is '${route}', expected 'sdk' (issue #2762: PlacementGroup / InstanceLifecyclePolicy / AvailabilityZoneIds must not route the group through Cloud Control)" >&2
    exit 1
  fi
  echo "    OK: $1: the Asg record is provisionedBy=sdk (issue #2762)"
}
assert_2762_props_live() { # $1 = label
  local props pg trigger
  props=$(asg_2762_props "${ASG_NAME}") || { echo "FAIL: $1: could not read the ASG's PlacementGroup / InstanceLifecyclePolicy" >&2; exit 1; }
  read -r pg trigger <<<"${props}"
  if [ "${pg}" != "${PG_NAME}" ] || [ "${trigger}" != "retain" ]; then
    echo "FAIL: $1: expected PlacementGroup '${PG_NAME}' and InstanceLifecyclePolicy TerminateHookAbandon 'retain', got '${pg}' / '${trigger}' (issue #2762)" >&2
    exit 1
  fi
  echo "    OK: $1: PlacementGroup ${PG_NAME} and TerminateHookAbandon=retain live (issue #2762)"
}

enabled_metrics() {
  aws autoscaling describe-auto-scaling-groups \
    --auto-scaling-group-names "$1" --region "${REGION}" \
    --query "join(' ', sort(AutoScalingGroups[0].EnabledMetrics[].Metric || \`[]\`))" --output text
}

# drift exits 1 on any drift and 2 on "drift unknown", so its exit status is ignored.
run_drift_json() { # $1 = label
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json >"${DRIFT_JSON}" 2>"${DRIFT_ERR}" || true
  if ! jq empty "${DRIFT_JSON}" >/dev/null 2>&1; then
    echo "FAIL: cdkd drift --json ($1) produced no parseable JSON report:" >&2
    cat "${DRIFT_JSON}" >&2
    tail -20 "${DRIFT_ERR}" >&2
    exit 1
  fi
  if [ "$(jq -r 'if type == "array" and length > 0 then "yes" else "no" end' "${DRIFT_JSON}")" != "yes" ]; then
    echo "FAIL: cdkd drift --json ($1) reported no stacks — the assertions below would be vacuous:" >&2
    cat "${DRIFT_JSON}" >&2
    tail -20 "${DRIFT_ERR}" >&2
    exit 1
  fi
}
asg_drift_count() { # $1 = bucket (clean|drifted|notSupported)
  jq --arg b "$1" '[.[][$b][] | select(.type == "AWS::AutoScaling::AutoScalingGroup")] | length' "${DRIFT_JSON}"
}
assert_asg_drift_clean() { # $1 = label
  run_drift_json "$1"
  if [ "$(asg_drift_count drifted)" != "0" ] || [ "$(asg_drift_count notSupported)" != "0" ]; then
    echo "FAIL: $1: cdkd drift did not report the ASG clean:" >&2
    jq '[.[].drifted[], .[].notSupported[] | select(.type == "AWS::AutoScaling::AutoScalingGroup")]' "${DRIFT_JSON}" >&2
    exit 1
  fi
  if [ "$(asg_drift_count clean)" != "1" ]; then
    echo "FAIL: $1: the ASG appears in no drift outcome bucket — the assertion checked nothing" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
  fi
  echo "    OK: $1: cdkd drift reports the ASG clean"
}

echo "==> Phase 1: deploy with the local binary (LT v1)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

ASG_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::AutoScaling::AutoScalingGroup") | .value.physicalId] | first')
if [ -z "${ASG_NAME}" ] || [ "${ASG_NAME}" = "null" ]; then
  echo "FAIL: could not resolve AutoScalingGroup physical id from state" >&2
  echo "${STATE}" | jq .
  exit 1
fi
echo "    resolved ASG name: ${ASG_NAME}"
TOPIC_ARN=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::SNS::Topic") | .value.physicalId] | first')
if [ -z "${TOPIC_ARN}" ] || [ "${TOPIC_ARN}" = "null" ]; then
  echo "FAIL: could not resolve the notification SNS topic ARN from state" >&2
  exit 1
fi

LT_V1=$(lt_latest_version)
if [ "${LT_V1}" != "1" ]; then
  echo "FAIL: LaunchTemplate LatestVersionNumber is '${LT_V1}', expected '1' after Phase 1" >&2
  exit 1
fi
echo "    OK: LaunchTemplate LatestVersionNumber == 1"

ASG_V1=$(asg_version "${ASG_NAME}")
if [ "${ASG_V1}" != "1" ]; then
  echo "FAIL: ASG LaunchTemplate.Version is '${ASG_V1}', expected '1' after Phase 1" >&2
  exit 1
fi
echo "    OK: ASG LaunchTemplate.Version == 1"

assert_nondefault_props "Phase 1" "${ASG_NAME}"

ENABLED_METRICS=$(enabled_metrics "${ASG_NAME}")
if [ "${ENABLED_METRICS}" != "GroupDesiredCapacity GroupMaxSize GroupMinSize" ]; then
  echo "FAIL: Phase 1: expected EnabledMetrics 'GroupDesiredCapacity GroupMaxSize GroupMinSize' (both GroupMetrics entries) after the first deploy, got '${ENABLED_METRICS}' (issue #3995)" >&2
  exit 1
fi
echo "    OK: Phase 1: EnabledMetrics == GroupDesiredCapacity GroupMaxSize GroupMinSize (issue #3995)"
NOTIFICATION_TYPES=$(aws autoscaling describe-notification-configurations \
  --auto-scaling-group-names "${ASG_NAME}" --region "${REGION}" \
  --query "join(' ', sort(NotificationConfigurations[].NotificationType || \`[]\`))" --output text)
if [ "${NOTIFICATION_TYPES}" != "autoscaling:EC2_INSTANCE_LAUNCH autoscaling:EC2_INSTANCE_TERMINATE" ]; then
  echo "FAIL: Phase 1: expected notification types 'autoscaling:EC2_INSTANCE_LAUNCH autoscaling:EC2_INSTANCE_TERMINATE' after the first deploy, got '${NOTIFICATION_TYPES}' (issue #3995)" >&2
  exit 1
fi
echo "    OK: Phase 1: notifications live for EC2_INSTANCE_LAUNCH / EC2_INSTANCE_TERMINATE (issue #3995)"

PG_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::PlacementGroup") | .value.physicalId] | first')
if [ -z "${PG_NAME}" ] || [ "${PG_NAME}" = "null" ]; then
  echo "FAIL: could not resolve the placement group name from state" >&2
  exit 1
fi
assert_asg_sdk_route "Phase 1"
assert_2762_props_live "Phase 1"
ASG_AZ_IDS=$(asg_zone_ids "${ASG_NAME}")
if [ "$(printf '%s' "${ASG_AZ_IDS}" | tr ',' '\n' | grep -c .)" != "2" ]; then
  echo "FAIL: Phase 1: expected the group's two subnet zone ids, got '${ASG_AZ_IDS}' (issue #2762)" >&2
  exit 1
fi
echo "    resolved ASG zone ids: ${ASG_AZ_IDS}"

aws autoscaling update-auto-scaling-group --auto-scaling-group-name "${ASG_NAME}" \
  --max-size 1 --region "${REGION}"
if [ "$(asg_max_size "${ASG_NAME}")" != "1" ]; then
  echo "FAIL: could not raise the ASG's MaxSize to 1 out of band (issue #6437 leg)" >&2
  exit 1
fi

echo "==> Phase 2: UPDATE (instanceType t3.micro -> t3.small; LT v1 -> v2) with --update-policy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --update-policy \
  --yes

LT_V2=$(lt_latest_version)
if [ "${LT_V2}" != "2" ]; then
  echo "FAIL: LaunchTemplate LatestVersionNumber is '${LT_V2}', expected '2' after the instanceType edit" >&2
  exit 1
fi
echo "    OK: LaunchTemplate LatestVersionNumber == 2"

ASG_V2=$(asg_version "${ASG_NAME}")
if [ "${ASG_V2}" != "2" ]; then
  echo "FAIL: ASG LaunchTemplate.Version is '${ASG_V2}', expected '2' after the in-place LT update." >&2
  echo "      This is the issue #985 symptom -- the ASG is pinned one deploy behind:" >&2
  echo "      the in-place LaunchTemplate update bumped LatestVersionNumber to 2 but the" >&2
  echo "      Fn::GetAtt-consuming ASG was classified NO_CHANGE and never re-pointed." >&2
  exit 1
fi
echo "    OK: ASG LaunchTemplate.Version == 2 in the SAME deploy (issue #985 fixed)"

assert_nondefault_props "Phase 2 (props kept)" "${ASG_NAME}"
MAX_2=$(asg_max_size "${ASG_NAME}")
if [ "${MAX_2}" != "1" ]; then
  echo "FAIL: Phase 2: MaxSize is '${MAX_2}', expected the out-of-band 1 kept (--update-policy, IgnoreUnmodifiedGroupSizeProperties, issue #6437)" >&2
  exit 1
fi
echo "    OK: Phase 2: MaxSize 1 kept under --update-policy (issue #6437)"
assert_2762_props_live "Phase 2 (props kept)"

echo "==> Phase 3: REMOVAL (drop HealthCheckGracePeriod / MaxInstanceLifetime / TerminationPolicies / AvailabilityZoneImpairmentPolicy / PlacementGroup / InstanceLifecyclePolicy; add AvailabilityZoneIds)"
CDKD_TEST_REMOVAL=true CDKD_ASG_AZ_IDS="${ASG_AZ_IDS}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

read -r GRACE_R LIFETIME_R POLICIES_R < <(asg_removal_props "${ASG_NAME}")
if [ "${GRACE_R}" != "90" ]; then
  echo "FAIL: HealthCheckGracePeriod is '${GRACE_R}' after removal, expected the live value '90' RETAINED (CloudFormation keeps it, issue #5004)." >&2
  exit 1
fi
echo "    OK: HealthCheckGracePeriod retained at 90 (issue #5004)"
# AWS reports a cleared MaxInstanceLifetime as 0 or omits it ("None").
if [ "${LIFETIME_R}" != "None" ] && [ "${LIFETIME_R}" != "0" ]; then
  echo "FAIL: MaxInstanceLifetime is '${LIFETIME_R}' after removal, expected cleared (None or 0)." >&2
  echo "      This is the issue #1160 symptom -- UpdateAutoScalingGroup merge semantics kept the old live value." >&2
  exit 1
fi
echo "    OK: MaxInstanceLifetime cleared (${LIFETIME_R})"
if [ "${POLICIES_R}" != "OldestInstance" ]; then
  echo "FAIL: TerminationPolicies is '${POLICIES_R}' after removal, expected the live value 'OldestInstance' RETAINED (CloudFormation keeps it, issue #5004)." >&2
  exit 1
fi
echo "    OK: TerminationPolicies retained as ['OldestInstance'] (issue #5004)"
IMPAIRMENT_R=$(asg_impairment_policy "${ASG_NAME}")
if [ "${IMPAIRMENT_R}" != "$(printf 'None\tNone')" ]; then
  echo "FAIL: AvailabilityZoneImpairmentPolicy is '${IMPAIRMENT_R}' after removal, expected none reported (CloudFormation resets it, issue #1160)." >&2
  echo "      This is the issue #1160 symptom -- UpdateAutoScalingGroup merge semantics kept the old live policy." >&2
  exit 1
fi
echo "    OK: AvailabilityZoneImpairmentPolicy cleared (issue #1160)"

ENABLED_METRICS_R=$(enabled_metrics "${ASG_NAME}")
if [ "${ENABLED_METRICS_R}" != "GroupDesiredCapacity GroupMinSize" ]; then
  echo "FAIL: Phase 3: expected EnabledMetrics 'GroupDesiredCapacity GroupMinSize' after dropping GroupMaxSize from the first GroupMetrics entry, got '${ENABLED_METRICS_R}' (issue #4013)" >&2
  exit 1
fi
echo "    OK: Phase 3: EnabledMetrics == GroupDesiredCapacity GroupMinSize (issue #4013)"
MAX_3=$(asg_max_size "${ASG_NAME}")
if [ "${MAX_3}" != "0" ]; then
  echo "FAIL: Phase 3: MaxSize is '${MAX_3}', expected the template's 0 re-sent (UpdatePolicy skipped by default, issue #6437)" >&2
  exit 1
fi
echo "    OK: Phase 3: MaxSize reset to 0 without --update-policy (issue #6437)"

PROPS_R=$(asg_2762_props "${ASG_NAME}") || { echo "FAIL: Phase 3: could not read the ASG's PlacementGroup / InstanceLifecyclePolicy" >&2; exit 1; }
read -r PG_R TRIGGER_R <<<"${PROPS_R}"
if [ "${PG_R}" != "None" ]; then
  echo "FAIL: Phase 3: PlacementGroup is '${PG_R}' after removal, expected cleared (CloudFormation resets it, issue #2762)" >&2
  exit 1
fi
echo "    OK: Phase 3: PlacementGroup cleared (issue #2762)"
if [ "${TRIGGER_R}" != "retain" ]; then
  echo "FAIL: Phase 3: InstanceLifecyclePolicy TerminateHookAbandon is '${TRIGGER_R}' after removal, expected the live 'retain' RETAINED (CloudFormation keeps it, issue #2762)" >&2
  exit 1
fi
echo "    OK: Phase 3: InstanceLifecyclePolicy retained (issue #2762)"
AZ_IDS_R=$(asg_zone_ids "${ASG_NAME}")
if [ "${AZ_IDS_R}" != "${ASG_AZ_IDS}" ]; then
  echo "FAIL: Phase 3: AvailabilityZoneIds is '${AZ_IDS_R}', expected '${ASG_AZ_IDS}' (issue #2762)" >&2
  exit 1
fi
STATE_R=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
RECORDED_AZ_IDS=$(echo "${STATE_R}" | jq -r '(.resources.Asg.properties.AvailabilityZoneIds // []) | sort | join(",")')
if [ "${RECORDED_AZ_IDS}" != "${ASG_AZ_IDS}" ]; then
  echo "FAIL: Phase 3: the Asg record holds AvailabilityZoneIds '${RECORDED_AZ_IDS}', expected '${ASG_AZ_IDS}' (issue #2762)" >&2
  exit 1
fi
echo "    OK: Phase 3: AvailabilityZoneIds ${AZ_IDS_R} live and recorded (issue #2762)"
assert_asg_sdk_route "Phase 3"

DRIFT_JSON="$(mktemp)"
DRIFT_ERR="$(mktemp)"
assert_asg_drift_clean "Phase 3 (observed baseline)"

STATE_ORIG="$(mktemp)"
STATE_LEGACY="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_ORIG}" --region "${REGION}" >/dev/null
jq '(.resources[] | select(.resourceType == "AWS::AutoScaling::AutoScalingGroup") | .observedProperties.MetricsCollection) =
      [{"Granularity":"1Minute","Metrics":["GroupMinSize"]},{"Granularity":"1Minute","Metrics":["GroupDesiredCapacity"]}]' \
  "${STATE_ORIG}" > "${STATE_LEGACY}"
# Compare parsed values, not bytes: cdkd writes state.json without a trailing newline and jq adds
# one.
ASG_RECORDS=$(jq '[.resources[] | select(.resourceType == "AWS::AutoScaling::AutoScalingGroup")] | length' "${STATE_LEGACY}")
PLANTED=$(jq -c '[.resources[] | select(.resourceType == "AWS::AutoScaling::AutoScalingGroup") | .observedProperties.MetricsCollection] | first' "${STATE_LEGACY}")
ORIGINAL=$(jq -c '[.resources[] | select(.resourceType == "AWS::AutoScaling::AutoScalingGroup") | .observedProperties.MetricsCollection] | first' "${STATE_ORIG}")
if [ "${ASG_RECORDS}" != "1" ] || [ "${PLANTED}" = "${ORIGINAL}" ]; then
  echo "FAIL: Phase 3: the template-shaped MetricsCollection plant did not land (ASG records: ${ASG_RECORDS}; observed before '${ORIGINAL}', after '${PLANTED}')" >&2
  exit 1
fi
# Set BEFORE the upload so the trap restores the original on every exit path.
STATE_PLANTED=1
aws s3 cp "${STATE_LEGACY}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
assert_asg_drift_clean "Phase 3 (template-shaped observed MetricsCollection baseline)"

wait_enabled_metrics() { # $1 = expected sorted list, $2 = label
  local got="" i
  for i in $(seq 1 24); do
    got="$(enabled_metrics "${ASG_NAME}")" || return 1
    [ "${got}" = "$1" ] && return 0
    sleep 5
  done
  echo "FAIL: $2: EnabledMetrics never became '$1' (last '${got}')" >&2
  return 1
}
aws autoscaling disable-metrics-collection --auto-scaling-group-name "${ASG_NAME}" \
  --metrics GroupMinSize --region "${REGION}"
wait_enabled_metrics "GroupDesiredCapacity" "Phase 3 (out-of-band disable)"
run_drift_json "Phase 3 (after out-of-band disable)"
OOB_CHANGES=$(jq '[.[].drifted[] | select(.type == "AWS::AutoScaling::AutoScalingGroup") | .changes[] | select(.path | startswith("MetricsCollection"))] | length' "${DRIFT_JSON}")
if [ "${OOB_CHANGES}" = "0" ]; then
  echo "FAIL: Phase 3: cdkd drift did not report the out-of-band GroupMinSize disable — the revert below would prove nothing" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    OK: Phase 3: cdkd drift reports the out-of-band MetricsCollection change"
REVERT_DIR="$(mktemp -d)"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-1-before" "${STACK}" Asg || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --revert -y --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" >"${REVERT_DIR}/revert-1.log" 2>"${DRIFT_ERR}" || REVERT_RC=$?
cat "${DRIFT_ERR}" >>"${REVERT_DIR}/revert-1.log"
cat "${REVERT_DIR}/revert-1.log"
revert_identity_verify "${REVERT_DIR}/revert-ids-1-before" "${REVERT_DIR}/revert-ids-1-after" 1 "${REVERT_DIR}/revert-1.log" ignore=ReplaceUnhealthy || exit 1
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "FAIL: Phase 3: cdkd drift --revert failed:" >&2
  tail -30 "${DRIFT_ERR}" >&2
  exit 1
fi
wait_enabled_metrics "GroupDesiredCapacity GroupMinSize" "Phase 3 (after drift --revert, issue #4013)"
echo "    OK: Phase 3: drift --revert restored EnabledMetrics == GroupDesiredCapacity GroupMinSize (issue #4013)"
aws s3 cp "${STATE_ORIG}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
STATE_PLANTED=0
assert_asg_drift_clean "Phase 3 (after drift --revert, original record)"

# Without observedProperties, drift compares against template `properties`, where other keys (e.g.
# Tags) may differ: assert only on MetricsCollection.
jq '(.resources[] | select(.resourceType == "AWS::AutoScaling::AutoScalingGroup")) |=
      (del(.observedProperties)
       | .properties.MetricsCollection =
           [{"Granularity":"1Minute","Metrics":["GroupMinSize"]},{"Granularity":"1Minute","Metrics":["GroupDesiredCapacity"]}])' \
  "${STATE_ORIG}" > "${STATE_LEGACY}"
LEGACY_OBSERVED=$(jq '[.resources[] | select(.resourceType == "AWS::AutoScaling::AutoScalingGroup") | has("observedProperties")] | first' "${STATE_LEGACY}")
LEGACY_METRICS=$(jq -c '[.resources[] | select(.resourceType == "AWS::AutoScaling::AutoScalingGroup") | .properties.MetricsCollection] | first' "${STATE_LEGACY}")
if [ "${LEGACY_OBSERVED}" != "false" ] || [ "$(echo "${LEGACY_METRICS}" | jq 'length')" != "2" ]; then
  echo "FAIL: Phase 3: the legacy-record plant did not land (observedProperties still present: ${LEGACY_OBSERVED}; properties.MetricsCollection: ${LEGACY_METRICS})" >&2
  exit 1
fi
STATE_PLANTED=1
aws s3 cp "${STATE_LEGACY}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
run_drift_json "Phase 3 (legacy record, properties baseline)"
COMPARED=$(( $(asg_drift_count clean) + $(asg_drift_count drifted) ))
if [ "${COMPARED}" != "1" ] || [ "$(asg_drift_count notSupported)" != "0" ]; then
  echo "FAIL: Phase 3 (legacy record): the ASG was not compared — the MetricsCollection assertion would check nothing" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
METRICS_CHANGES=$(jq '[.[].drifted[] | select(.type == "AWS::AutoScaling::AutoScalingGroup") | .changes[] | select(.path | startswith("MetricsCollection"))] | length' "${DRIFT_JSON}")
if [ "${METRICS_CHANGES}" != "0" ]; then
  echo "FAIL: Phase 3 (legacy record): cdkd drift reported MetricsCollection drift for the same enabled set split two ways (issue #4013):" >&2
  jq '[.[].drifted[] | select(.type == "AWS::AutoScaling::AutoScalingGroup") | .changes[] | select(.path | startswith("MetricsCollection"))]' "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    OK: Phase 3 (legacy record, properties baseline): no MetricsCollection drift"
aws s3 cp "${STATE_ORIG}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
STATE_PLANTED=0

rm -f "${STATE_ORIG}" "${STATE_LEGACY}" "${DRIFT_JSON}" "${DRIFT_ERR}"

asg_lt_id() {
  aws autoscaling describe-auto-scaling-groups \
    --auto-scaling-group-names "$1" --region "${REGION}" \
    --query 'AutoScalingGroups[0].LaunchTemplate.LaunchTemplateId' --output text
}
recorded_lt_id() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r '.resources.Asg.properties.LaunchTemplate.LaunchTemplateId // "ABSENT"'
}
LT_ID_BEFORE=$(asg_lt_id "${ASG_NAME}")
LT_VERSION_BEFORE=$(asg_version "${ASG_NAME}")
RECORDED_BEFORE=$(recorded_lt_id)
if [ -z "${LT_ID_BEFORE}" ] || [ "${LT_ID_BEFORE}" = "None" ] || [ "${RECORDED_BEFORE}" != "${LT_ID_BEFORE}" ]; then
  echo "FAIL: Phase 3b baseline: live LaunchTemplateId '${LT_ID_BEFORE}', recorded '${RECORDED_BEFORE}' — the arm would check nothing" >&2
  exit 1
fi
for SPEC in no-id:"LaunchTemplate declares none of the alternatives" \
            if-novalue:"LaunchTemplate declares neither LaunchTemplateId nor LaunchTemplateName"; do
  MODE="${SPEC%%:*}"
  NEEDLE="${SPEC#*:}"
  echo "==> Phase 3b (${MODE}): deploy a LaunchTemplate with no id or name — must be refused (issue #7942)"
  if LT_OUT=$(CDKD_TEST_REMOVAL=true CDKD_ASG_AZ_IDS="${ASG_AZ_IDS}" CDKD_TEST_LT_SPEC="${MODE}" \
      node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1); then
    echo "${LT_OUT}" >&2
    echo "FAIL: Phase 3b (${MODE}): the deploy exited 0 for a LaunchTemplate CloudFormation refuses (issue #7942: the block was dropped)" >&2
    exit 1
  fi
  if ! grep -qF "${NEEDLE}" <<<"${LT_OUT}"; then
    echo "${LT_OUT}" >&2
    echo "FAIL: Phase 3b (${MODE}): the deploy failed without the expected refusal '${NEEDLE}'" >&2
    exit 1
  fi
  if [ "$(asg_lt_id "${ASG_NAME}")" != "${LT_ID_BEFORE}" ] || [ "$(asg_version "${ASG_NAME}")" != "${LT_VERSION_BEFORE}" ]; then
    echo "FAIL: Phase 3b (${MODE}): the live launch template changed although the deploy was refused" >&2
    exit 1
  fi
  if [ "$(recorded_lt_id)" != "${LT_ID_BEFORE}" ]; then
    echo "FAIL: Phase 3b (${MODE}): state no longer records LaunchTemplateId ${LT_ID_BEFORE} (got '$(recorded_lt_id)') — an unsent block was recorded" >&2
    exit 1
  fi
  echo "    OK: Phase 3b (${MODE}): refused ('${NEEDLE}'), live and recorded launch template unchanged"
done

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

REMAINING=$(aws autoscaling describe-auto-scaling-groups \
  --auto-scaling-group-names "${ASG_NAME}" --region "${REGION}" \
  --query 'length(AutoScalingGroups || `[]`)' --output text 2>/dev/null)
if [ "${REMAINING}" != "0" ]; then
  echo "FAIL: AutoScalingGroup ${ASG_NAME} still exists after destroy" >&2
  exit 1
fi
echo "    OK: AutoScalingGroup is gone"

assert_gone "LaunchTemplate ${LT_NAME} still exists after destroy" aws ec2 describe-launch-templates --launch-template-names "${LT_NAME}" --region "${REGION}"
echo "    OK: LaunchTemplate is gone"

PG_LEFT=$(aws ec2 describe-placement-groups --filters "Name=group-name,Values=${PG_NAME}" \
  --region "${REGION}" --query 'length(PlacementGroups[?State != `deleted`])' --output text)
if [ "${PG_LEFT}" != "0" ]; then
  echo "FAIL: placement group ${PG_NAME} still exists after destroy" >&2
  exit 1
fi
echo "    OK: placement group is gone"

assert_gone "notification SNS topic ${TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
echo "    OK: notification SNS topic is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> launchtemplate-asg-inplace test passed (issue #985: in-place GetAtt value change propagated to the ASG in the same deploy; issue #1160: removed ASG properties reset to CFn defaults; issue #3995: group metrics and notifications live after the first deploy; issue #4013: two GroupMetrics entries applied as one set on update; issue #2762: PlacementGroup / InstanceLifecyclePolicy / AvailabilityZoneIds on the SDK route, drift clean + clean destroy)"
