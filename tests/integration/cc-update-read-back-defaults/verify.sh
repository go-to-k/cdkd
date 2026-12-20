#!/usr/bin/env bash
# #8333, #8334, #8335, #8337 and #8380. Each stack gets its own full lifecycle.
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
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
REGION="${AWS_REGION:-us-east-1}"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET is required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
[ "${REGION}" = us-east-1 ] || fail "run in us-east-1 (EBS standby zones and the GlobalTable replica pair)"
[ -d node_modules ] || npm install
TEMP_DIR=$(mktemp -d)
STACK=""
cleanup() {
  set +eu
  if [ -n "${STACK}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes
  fi
  rm -f "${TEMP_DIR}/config.json" "${TEMP_DIR}/comment.json"
  rmdir "${TEMP_DIR}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
cc_id() {
  state | jq -er --arg id "$1" '.resources[$id] | select(.provisionedBy == "cc-api") | .physicalId | select(length > 0)'
}
check_id() {
  local got
  got=$(cc_id "$1") || fail "$1 is no longer on Cloud Control"
  [ "${got}" = "$2" ] || fail "$1 changed physical id"
}
drift() {
  local want=$1 rc=0
  shift
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" || rc=$?
  [ "${rc}" = "${want}" ] || fail "${STACK} drift $* returned ${rc}, expected ${want}"
}

table_id() {
  aws dynamodb describe-table --region "$1" --table-name "${id}" --output json | jq -er '.Table.TableId'
}
check_table() {
  local region=$1 expected=$2 limit=$3 table attempt
  for attempt in {1..60}; do
    table=$(aws dynamodb describe-table --region "${region}" --table-name "${id}" --output json) || return 1
    if jq -e --arg expected "${expected}" --argjson limit "${limit}" '
      .Table | .TableId == $expected and .TableStatus == "ACTIVE" and .OnDemandThroughput.MaxWriteRequestUnits == $limit
        and .StreamSpecification.StreamViewType == "NEW_AND_OLD_IMAGES" and (.Replicas | length) == 1
        and .Replicas[0].ReplicaStatus == "ACTIVE"
    ' <<<"${table}" >/dev/null; then return 0; fi
    sleep 5
  done
  fail "GlobalTable identity, stream, replica or write limit ${limit} in ${region}"
}
# Service reads compare identities as well as the property under test.
check_values() {
  local phase=$1 value fields v
  check_id "${subject}" "${id}"
  case "${subject}" in
    Delivery)
      fields='["resource_arn"]'
      if [ "${phase}" = updated ]; then fields='["resource_arn","event_bus_name"]'; fi
      aws logs get-delivery --id "${id}" --region "${REGION}" --output json |
        jq -e --arg id "${id}" --argjson expected "${fields}" \
          '.delivery | .id == $id and .deliveryDestinationType == "CWL" and .recordFields == $expected' ||
          fail "Delivery ${phase} fields" ;;
    Asg)
      value=1
      if [ "${phase}" = updated ]; then value=2; fi
      aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${id}" --region "${REGION}" --output json |
        jq -e --arg arn "${asg_arn}" --argjson size "${value}" \
          '.AutoScalingGroups[0] | .AutoScalingGroupARN == $arn and .MaxSize == $size and .DesiredCapacity == 0 and .Instances == [] and .SuspendedProcesses == [] and .AvailabilityZoneImpairmentPolicy == null' ||
          fail "Asg ${phase} capacity or identity" ;;
    Distribution)
      value="probe A"
      if [ "${phase}" = updated ]; then value="probe B"; fi
      aws cloudfront get-distribution --id "${id}" --output json |
        jq -e --arg id "${id}" --arg comment "${value}" '
          .Distribution | .Id == $id and (.DistributionConfig |
            .Comment == $comment and .Enabled == false and .ViewerCertificate.CloudFrontDefaultCertificate == true)
        ' || fail "Distribution ${phase} comment or default certificate" ;;
    GlobalTable)
      value=400
      if [ "${phase}" = updated ]; then value=500; fi
      check_table us-east-1 "${primary_id}" "${value}"
      check_table us-east-2 "${replica_id}" "${value}" ;;
    Volume)
      value=seed
      if [ "${phase}" = updated ]; then value=volume; fi
      check_id Standby "${standby}"
      check_id StandbyOmit "${standby_omit}"
      for v in "${standby}" "${standby_omit}"; do
        aws cloudcontrol get-resource --output json --region "${REGION}" --type-name AWS::EC2::Volume \
          --identifier "${v}" | jq -e --arg zone "${CDKD_STANDBY_ZONE}" '
            .ResourceDescription.Properties | fromjson | .MultiAvailabilityZoneConfiguration |
            .ConfigurationType == "multi-az-1" and [.StandbyAvailabilityZones[].AvailabilityZone] == [$zone]' ||
            fail "Standby ${v} ${phase} configuration or zone"
      done
      for v in "${id}" "${standby}" "${standby_omit}"; do
        aws ec2 describe-volumes --volume-ids "${v}" --region "${REGION}" --output json |
          jq -e --arg id "${v}" --arg phase "${value}" \
            '.Volumes[0] | .VolumeId == $id and .VolumeType == "gp3" and .Iops == 3000 and .Throughput == 125 and .Size == 2 and any(.Tags[]; .Key == "Phase" and .Value == $phase)' ||
            fail "Volume ${v} ${phase} tag or performance"
      done ;;
  esac
}
inject_drift() {
  case "${subject}" in
    Delivery)
      aws logs update-delivery-configuration --region "${REGION}" --id "${id}" --record-fields resource_arn ;;
    Asg)
      aws autoscaling update-auto-scaling-group --region "${REGION}" --auto-scaling-group-name "${id}" --max-size 1 ;;
    GlobalTable)
      aws dynamodb update-table --region "${REGION}" --table-name "${id}" \
        --on-demand-throughput MaxWriteRequestUnits=400 >/dev/null ;;
    Distribution)
      aws cloudfront get-distribution-config --id "${id}" --output json >"${TEMP_DIR}/config.json"
      etag=$(jq -er '.ETag' "${TEMP_DIR}/config.json")
      jq '.DistributionConfig | .Comment = "probe A"' "${TEMP_DIR}/config.json" >"${TEMP_DIR}/comment.json"
      aws cloudfront update-distribution --id "${id}" --if-match "${etag}" \
        --distribution-config "file://${TEMP_DIR}/comment.json" >/dev/null ;;
    Volume)
      aws ec2 create-tags --region "${REGION}" --resources "${id}" "${standby}" "${standby_omit}" --tags Key=Phase,Value=seed ;;
  esac
}
check_gone() {
  case "${subject}" in
    Delivery)
      assert_gone "delivery survived" aws logs get-delivery --id "${id}" --region "${REGION}" ;;
    Asg)
      aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${id}" --region "${REGION}" --output json |
        jq -e '.AutoScalingGroups == []' || fail "ASG survived" ;;
    Distribution)
      assert_gone "distribution survived" aws cloudfront get-distribution --id "${id}" ;;
    GlobalTable)
      for r in us-east-1 us-east-2; do
        aws dynamodb wait table-not-exists --region "${r}" --table-name "${id}"
        assert_gone "table survived in ${r}" aws dynamodb describe-table --region "${r}" --table-name "${id}"
      done ;;
    Volume)
      for v in "${id}" "${standby}" "${standby_omit}"; do
        assert_gone "volume ${v} survived" aws ec2 describe-volumes --volume-ids "${v}" --region "${REGION}"
      done ;;
  esac
  assert_gone "state survived" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
}

unset CDKD_TEST_UPDATE
for subject in Delivery Asg Volume GlobalTable Distribution; do
  STACK="CdkdCcDefaults${subject}Example"
  STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
  echo "==> ${subject}: seed"
  if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
  fi
  if [ "${subject}" = Volume ]; then
    zones=$(aws ec2 describe-availability-zones --region "${REGION}" --output json)
    CDKD_PRIMARY_ZONE=$(jq -er '.AvailabilityZones[] | select(.ZoneId=="use1-az1") | .ZoneName' <<<"${zones}")
    CDKD_STANDBY_ZONE=$(jq -er '.AvailabilityZones[] | select(.ZoneId=="use1-az2") | .ZoneName' <<<"${zones}")
    export CDKD_PRIMARY_ZONE CDKD_STANDBY_ZONE
  fi
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  pin=()
  case "${subject}" in
    Delivery|Asg|Distribution)
      node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
        --recreate-via-cc-api "${subject}" --force-stateful-recreation
      pin=(--pin-cc-api "${subject}") ;;
  esac
  id=$(cc_id "${subject}") || fail "${subject} is not on Cloud Control"
  case "${subject}" in
    Asg)
      asg_arn=$(aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${id}" --region "${REGION}" \
        --query 'AutoScalingGroups[0].AutoScalingGroupARN' --output text) ;;
    GlobalTable)
      primary_id=$(table_id us-east-1)
      replica_id=$(table_id us-east-2) ;;
    Volume)
      standby=$(cc_id Standby)
      standby_omit=$(cc_id StandbyOmit) ;;
  esac
  check_values seed
  if [ "${subject}" = Asg ]; then
    state | jq -e '.resources.Asg.properties.SkipZonalShiftValidation == false' ||
      fail 'Asg seed did not declare SkipZonalShiftValidation=false'
  fi
  drift 0
  echo "==> ${subject}: preview and update in place"
  CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail-on destructive
  CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes ${pin[@]+"${pin[@]}"}
  check_values updated
  if [ "${subject}" = Asg ]; then
    state | jq -e '.resources.Asg.properties | has("SkipZonalShiftValidation") | not' ||
      fail 'Asg update did not omit SkipZonalShiftValidation'
  fi
  drift 0
  echo "==> ${subject}: disturb and restore"
  inject_drift
  check_values seed
  drift 1
  drift 0 --revert --dry-run
  check_values seed
  drift 0 --revert --yes
  check_values updated
  drift 0
  if [ "${subject}" = Asg ]; then
    # #8696: Cloud Control reads the singular back under the plural key. A
    # changed singular used to stay beside the old one, a plural added beside
    # it dropped it, and a removal was refused. `<singular>:<plural>`.
    for notify in LAUNCH TERMINATE TERMINATE:LAUNCH_ERROR ''; do
      echo "==> Asg: singular NotificationConfiguration '${notify}'"
      CDKD_TEST_UPDATE=true CDKD_TEST_NOTIFY="${notify}" node "${LOCAL_DIST}" deploy "${STACK}" \
        --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes ${pin[@]+"${pin[@]}"}
      check_values updated
      case "${notify}" in
        *:*) want="autoscaling:EC2_INSTANCE_LAUNCH_ERROR autoscaling:EC2_INSTANCE_${notify%%:*}" ;;
        *) want=${notify:+autoscaling:EC2_INSTANCE_${notify}} ;;
      esac
      got=$(aws autoscaling describe-notification-configurations --auto-scaling-group-names "${id}" --region "${REGION}" \
        --query "join(' ', sort(NotificationConfigurations[].NotificationType || \`[]\`))" --output text)
      [ "${got}" = "${want}" ] || fail "Asg notifications '${got}', expected '${want}'"
      drift 0
    done
  fi
  if [ "${subject}" = Volume ]; then
    echo "==> Volume: restore the omitted standby declaration with the original tag"
    node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
    check_values seed
    drift 0
  fi
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
  check_gone
  STACK=""
done
trap - EXIT INT TERM
cleanup
echo "[verify] PASS — Cloud Control updated and restored the original resources"
