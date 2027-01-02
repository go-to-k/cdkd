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

assert_gone_eventually() { # usage: as assert_gone; a read can answer for a while after the delete
  local desc="$1"
  shift
  for _ in $(seq 1 24); do
    if gone_probe "$@"; then return 0; fi
    sleep 5
  done
  assert_gone "${desc}" "$@"
}

cd "$(dirname "$0")"
. ../s3-versions.sh

STACK="CdkdRollbackLeftoverSettings"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"
# Cleanup reads these: an inherited value would name a resource this fixture does not own.
CHECK_ID=""
POOL_ID=""
CLIENT_ID=""
GROUP_ARN=""
VPC_ID=""
WORK_GROUP=""
INTERFACE_ID=""
TOPIC_ARN=""
SECRET_ARN=""
BUCKET_NAME=""
NAME_SUFFIX=""
CHECK_DOMAIN=""

expect_eq() { # expect_eq <description> <actual> <expected>
  if [ "$2" != "$3" ]; then echo "FAIL: $1: expected '$3', got '$2'" >&2; exit 1; fi
  echo "    OK: $1 = '$3'"
}
state_js() { # state_js <js expression over st, the stack's state>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const st=JSON.parse(s);const v=('"$1"');process.stdout.write(v===undefined||v===null?"":String(v))})'
}
live_check() { # Inverted, FailureThreshold, ResourcePath
  aws route53 get-health-check --health-check-id "${CHECK_ID}" \
    --query 'HealthCheck.HealthCheckConfig.[Inverted,FailureThreshold,ResourcePath]' --output text | tr '\t' ' '
}
live_client() { # EnableTokenRevocation, RefreshTokenValidity
  aws cognito-idp describe-user-pool-client --user-pool-id "${POOL_ID}" --client-id "${CLIENT_ID}" --region "${REGION}" \
    --query 'UserPoolClient.[EnableTokenRevocation,RefreshTokenValidity]' --output text | tr '\t' ' '
}
live_delay() {
  aws elbv2 describe-target-group-attributes --target-group-arn "${GROUP_ARN}" --region "${REGION}" \
    --query "Attributes[?Key=='deregistration_delay.timeout_seconds'].Value | [0]" --output text
}
left_lines() { # the lines naming a setting the rollback left at another value
  sed $'s/\x1b\\[[0-9;]*m//g' "$1" \
    | grep -E 'still holds what the failed deploy left at|left AWS at another value than before the failed deploy at' || true
}
assert_named() { # assert_named <phase label> <logical id> <log>
  if ! left_lines "$3" | grep -q "Rollback: $2 "; then
    echo "FAIL: $1: AWS holds another value at $2 than before, and the rollback did not name it" >&2; exit 1
  fi
}
drifted_settings() { # sorted "<logical id>:<path>", the bucket's by its property
  local out rc=0
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || rc=$?
  if [ "${rc}" -gt 1 ]; then printf 'drift exited %s' "${rc}"; return 0; fi
  jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)][0].drifted
    | [.[] | .logicalId as $id | .changes[].path | "\($id):\(if $id == "Bucket" then split(".")[0] else . end)"] | unique | join(" ")
  ' <<<"${out}" || printf 'unparsable drift --json: %s' "${out}"
}
live_ownership() { # the rule, or "none"
  local out
  if out="$(aws s3api get-bucket-ownership-controls --bucket "${BUCKET_NAME}" --region "${REGION}" \
    --query 'OwnershipControls.Rules[0].ObjectOwnership' --output text 2>&1)"; then
    printf '%s' "${out}"
  elif grep -q 'OwnershipControlsNotFoundError' <<<"${out}"; then
    printf 'none'
  else
    printf 'unreadable: %s' "${out}"
  fi
}
live_metrics() {
  aws athena get-work-group --work-group "${WORK_GROUP}" --region "${REGION}" \
    --query 'WorkGroup.Configuration.PublishCloudWatchMetricsEnabled' --output text
}
live_source_dest_check() {
  aws ec2 describe-network-interfaces --network-interface-ids "${INTERFACE_ID}" --region "${REGION}" \
    --query 'NetworkInterfaces[0].SourceDestCheck' --output text
}
live_groups() {
  aws ec2 describe-network-interfaces --network-interface-ids "${INTERFACE_ID}" --region "${REGION}" \
    --query "join(' ', sort(NetworkInterfaces[0].Groups[].GroupId))" --output text
}
live_tracing() { # unset reads back as nothing or as the default
  local out
  out="$(aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
    --query 'Attributes.TracingConfig' --output text)" || return 1
  [ "${out}" = "None" ] && out="PassThrough"
  printf '%s' "${out}"
}
live_description() { # an empty one reads back as nothing
  local out
  out="$(aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" --region "${REGION}" \
    --query 'Description' --output text)" || return 1
  [ "${out}" = "None" ] && out=""
  printf '%s' "${out}"
}
assert_rolled_back() { # assert_rolled_back <phase label> <log of the run that rolled back>
  expect_eq "$1: health check (nested, Cloud Control)" "$(live_check)" "False 3 /h"
  expect_eq "$1: user pool client (top level, Cloud Control)" "$(live_client)" "True 30"
  expect_eq "$1: target group (attribute list, SDK provider)" "$(live_delay)" "300"
  expect_eq "$1: the template's own properties are recorded, nothing more" \
    "$(state_js 'JSON.stringify([Object.hasOwn(st.resources.Check.properties.HealthCheckConfig,"Inverted"),Object.hasOwn(st.resources.Client.properties,"RefreshTokenValidity"),Object.hasOwn(st.resources.Group.properties,"TargetGroupAttributes")])')" \
    "[false,false,false]"
  expect_eq "$1: network interface (a removal AWS refuses)" "$(live_source_dest_check)" "True"
  expect_eq "$1: topic tracing" "$(live_tracing)" "PassThrough"
  expect_eq "$1: secret description" "$(live_description)" ""
  expect_eq "$1: no added property is recorded" \
    "$(state_js 'JSON.stringify([Object.hasOwn(st.resources.Interface.properties,"SourceDestCheck"),Object.hasOwn(st.resources.Bucket.properties,"OwnershipControls"),Object.hasOwn(st.resources.WorkGroup.properties.WorkGroupConfiguration,"PublishCloudWatchMetricsEnabled")])')" \
    "[false,false,false]"
  # AWS had no path before, and an update cannot unset one: the run says so.
  if ! grep -q 'still holds what the failed deploy left at HealthCheckConfig.ResourcePath' "$2"; then
    echo "FAIL: $1: the rollback did not name the setting it could not put back" >&2; exit 1
  fi
  # Where AWS holds another value than before the failed deploy, the run says so as well.
  local expected="Check:HealthCheckConfig.ResourcePath" id
  if [ "$(live_metrics)" != "False" ]; then
    expected="${expected} WorkGroup:WorkGroupConfiguration.PublishCloudWatchMetricsEnabled"
    assert_named "$1" WorkGroup "$2"
  fi
  local ownership
  ownership="$(live_ownership)"
  echo "    $1: bucket ownership: ${ownership}"
  case "${ownership}" in unreadable*) echo "FAIL: $1: bucket ownership is ${ownership}" >&2; exit 1 ;; esac
  if [ "${ownership}" != "BucketOwnerEnforced" ]; then
    expected="Bucket:OwnershipControls ${expected}"
    assert_named "$1" Bucket "$2"
  fi
  for id in Interface Topic Secret; do
    if left_lines "$2" | grep -q "Rollback: ${id} "; then
      echo "FAIL: $1: the rollback names ${id}, which AWS holds as before" >&2; exit 1
    fi
  done
  local rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG_DIR}/drift.log" 2>&1 || rc=$?
  sed 's/^/  /' "${LOG_DIR}/drift.log"
  expect_eq "$1: drift exit code" "${rc}" "1"
  expect_eq "$1: drift reports what AWS holds differently and nothing else" "$(drifted_settings)" "${expected}"
  # The original template deploys as before: nothing refuses it and nothing is left to change.
  rc=0
  env -u ROLLBACK_LEFTOVER_FAIL node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG_DIR}/diff.log" 2>&1 || rc=$?
  sed 's/^/  /' "${LOG_DIR}/diff.log"
  expect_eq "$1: diff of the original template, exit code" "${rc}" "0"
  if ! grep -q "No changes detected for stack ${STACK}" "${LOG_DIR}/diff.log"; then
    echo "FAIL: $1: the original template no longer diffs clean" >&2; exit 1
  fi
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  local kept="" head
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # Anything but a clear "not there" keeps the state: it names what is left.
  if head="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY:-}" 2>&1)"; then
    kept="the state record is still there after the cleanup"
  elif ! grep -q '(404)' <<<"${head}"; then
    kept="the state record could not be checked (${head})"
  fi
  local id
  # Found by its domain name, which only this fixture uses: a create cut short leaves no id here.
  for id in $(aws route53 list-health-checks --query "HealthChecks[?HealthCheckConfig.FullyQualifiedDomainName=='${CHECK_DOMAIN}'].Id" --output text 2>/dev/null); do
    aws route53 delete-health-check --health-check-id "${id}" >/dev/null 2>&1
  done
  for id in $(aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" --query "UserPools[?Name=='${STACK}-pool-${NAME_SUFFIX}'].Id" --output text 2>/dev/null); do
    aws cognito-idp delete-user-pool --user-pool-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  id="$(aws elbv2 describe-target-groups --names "cdkd-rb-leftover-${NAME_SUFFIX}" --region "${REGION}" --query 'TargetGroups[0].TargetGroupArn' --output text 2>/dev/null)"
  [ -n "${id}" ] && [ "${id}" != "None" ] && aws elbv2 delete-target-group --target-group-arn "${id}" --region "${REGION}" >/dev/null 2>&1
  aws athena delete-work-group --work-group "cdkd-rb-leftover-${NAME_SUFFIX}" --recursive-delete-option --region "${REGION}" >/dev/null 2>&1
  aws secretsmanager delete-secret --secret-id "cdkd-rb-leftover-${NAME_SUFFIX}" --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  for id in $(aws sns list-topics --region "${REGION}" --query "Topics[?ends_with(TopicArn, ':cdkd-rb-leftover-${NAME_SUFFIX}')].TopicArn" --output text 2>/dev/null); do
    aws sns delete-topic --topic-arn "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  for id in $(aws resourcegroupstaggingapi get-resources --region "${REGION}" --resource-type-filters s3 --tag-filters "Key=cdkd-integ,Values=rb-leftover-${NAME_SUFFIX}" --query 'ResourceTagMappingList[].ResourceARN' --output text 2>/dev/null) ${BUCKET_NAME:-}; do
    aws s3api delete-bucket --bucket "${id##*:}" --region "${REGION}" >/dev/null 2>&1
  done
  for id in $(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${STACK}-vpc-${NAME_SUFFIX}" --query 'Vpcs[].VpcId' --output text 2>/dev/null) ${VPC_ID:-}; do
    local child
    for child in $(aws ec2 describe-network-interfaces --region "${REGION}" --filters "Name=vpc-id,Values=${id}" --query 'NetworkInterfaces[].NetworkInterfaceId' --output text 2>/dev/null); do
      aws ec2 delete-network-interface --network-interface-id "${child}" --region "${REGION}" >/dev/null 2>&1
    done
    for child in $(aws ec2 describe-subnets --region "${REGION}" --filters "Name=vpc-id,Values=${id}" --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
      aws ec2 delete-subnet --subnet-id "${child}" --region "${REGION}" >/dev/null 2>&1
    done
    aws ec2 delete-vpc --vpc-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${kept}" ]; then
    echo "WARN: ${kept}; ${STATE_KEY} is not swept, as it names what is left" >&2
  elif [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/" --recursive >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  rm -rf "${LOG_DIR}"
  set -eu
}
[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
# Cleanup finds the resources by name, so each state bucket and region has its own names.
export NAME_SUFFIX="$(printf '%s' "${STATE_BUCKET}/${REGION}" | { shasum 2>/dev/null || sha1sum; } | cut -c1-8)"
CHECK_DOMAIN="cdkd-rb-leftover-${NAME_SUFFIX}.example.com"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
LOG_DIR="$(mktemp -d)"

deploy_v1() {
  env -u ROLLBACK_LEFTOVER_FAIL node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  CHECK_ID="$(state_js 'st.outputs.CheckId')"
  POOL_ID="$(state_js 'st.outputs.PoolId')"
  CLIENT_ID="$(state_js 'st.outputs.ClientId')"
  GROUP_ARN="$(state_js 'st.outputs.GroupArn')"
  VPC_ID="$(state_js 'st.resources.Vpc.physicalId')"
  WORK_GROUP="$(state_js 'st.outputs.WorkGroupName')"
  INTERFACE_ID="$(state_js 'st.outputs.InterfaceId')"
  TOPIC_ARN="$(state_js 'st.outputs.TopicArn')"
  SECRET_ARN="$(state_js 'st.outputs.SecretArn')"
  BUCKET_NAME="$(state_js 'st.outputs.BucketName')"
  expect_eq "v1 health check" "$(live_check)" "False 3 None"
  expect_eq "v1 user pool client" "$(live_client)" "True 30"
  expect_eq "v1 target group" "$(live_delay)" "300"
  expect_eq "v1 workgroup metrics" "$(live_metrics)" "False"
  expect_eq "v1 network interface" "$(live_source_dest_check)" "True"
  expect_eq "v1 topic tracing" "$(live_tracing)" "PassThrough"
  expect_eq "v1 secret description" "$(live_description)" ""
  expect_eq "v1 bucket ownership" "$(live_ownership)" "BucketOwnerEnforced"
}
failing_deploy() { # failing_deploy <own|first|second> <log> [flags...]
  local step="$1" log="$2" rc=0
  shift 2
  ROLLBACK_LEFTOVER_FAIL="${step}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@" >"${log}" 2>&1 || rc=$?
  sed 's/^/  /' "${log}"
  if [ "${rc}" -eq 0 ]; then echo "FAIL: the failing deploy SUCCEEDED" >&2; exit 1; fi
  echo "    OK: the deploy failed (rc=${rc})"
}
remove_stack() {
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
  assert_gone_eventually "health check ${CHECK_ID} remains" aws route53 get-health-check --health-check-id "${CHECK_ID}"
  assert_gone_eventually "user pool ${POOL_ID} remains" aws cognito-idp describe-user-pool --user-pool-id "${POOL_ID}" --region "${REGION}"
  assert_gone_eventually "target group remains" aws elbv2 describe-target-groups --target-group-arns "${GROUP_ARN}" --region "${REGION}"
  assert_gone_eventually "network interface ${INTERFACE_ID} remains" aws ec2 describe-network-interfaces --network-interface-ids "${INTERFACE_ID}" --region "${REGION}"
  assert_gone_eventually "topic remains" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
  assert_gone_eventually "secret remains" aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" --region "${REGION}"
  assert_gone_eventually "bucket ${BUCKET_NAME} remains" aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}"
  expect_eq "workgroups left" "$(aws athena list-work-groups --region "${REGION}" --query "WorkGroups[?Name=='${WORK_GROUP}'].Name" --output text)" ""
  assert_gone_eventually "vpc ${VPC_ID} remains" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
  assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
}

echo "==> Phase 1: deploy v1"
deploy_v1

echo "==> Phase 2: a deploy that adds settings and fails, rolled back automatically"
failing_deploy second "${LOG_DIR}/auto.log"
assert_rolled_back "automatic rollback" "${LOG_DIR}/auto.log"

echo "==> Phase 3: destroy, then deploy v1 again"
remove_stack
deploy_v1

echo "==> Phase 3b: the interface's own update fails, then cdkd rollback --revert-failed"
GROUPS_BEFORE="$(live_groups)"
failing_deploy own "${LOG_DIR}/own.log" --no-rollback
expect_eq "own failure: Cloud Control accepted the update, so its settings are unsettled" \
  "$(state_js '(st.resources.Interface.unsettledProperties??[]).filter((p)=>p==="GroupSet"||p==="SourceDestCheck").sort().join(" ")')" \
  "GroupSet SourceDestCheck"
echo "    SourceDestCheck after the failed update: $(live_source_dest_check)"
RC=0
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert-failed --force >"${LOG_DIR}/own-rollback.log" 2>&1 || RC=$?
sed 's/^/  /' "${LOG_DIR}/own-rollback.log"
expect_eq "own failure: cdkd rollback exit code" "${RC}" "0"
if ! grep 'sent what AWS held there before the failed deploy' "${LOG_DIR}/own-rollback.log" | grep -c 'SourceDestCheck' >/dev/null; then
  echo "FAIL: own failure: the rollback did not send the earlier SourceDestCheck" >&2; exit 1
fi
expect_eq "own failure: network interface" "$(live_source_dest_check)" "True"
expect_eq "own failure: its groups" "$(live_groups)" "${GROUPS_BEFORE}"
expect_eq "own failure: no added property is recorded" \
  "$(state_js 'JSON.stringify(["SourceDestCheck","GroupSet"].map((p)=>Object.hasOwn(st.resources.Interface.properties,p)))')" "[false,false]"
expect_eq "own failure: drift reports nothing" "$(drifted_settings)" ""

echo "==> Phase 4: two failures under --no-rollback, the second adding the settings, then cdkd rollback --revert-failed"
failing_deploy first "${LOG_DIR}/first.log" --no-rollback
expect_eq "first failure: no snapshot of the updated target group" \
  "$(state_js 'String(Object.hasOwn(st.resources.Group,"observedProperties"))')" "false"
failing_deploy second "${LOG_DIR}/kept.log" --no-rollback
expect_eq "kept failure: target group holds the new value" "$(live_delay)" "17"
expect_eq "kept failure: the interface holds the new value" "$(live_source_dest_check)" "False"
# S3 refuses the bucket's ACL with or without having applied the ownership, so this is not asserted.
echo "    bucket ownership after the failed update: $(live_ownership)"
RC=0
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert-failed --force >"${LOG_DIR}/rollback.log" 2>&1 || RC=$?
sed 's/^/  /' "${LOG_DIR}/rollback.log"
# --revert-failed also reaches the first failure's create, which has no id to delete: one skip, exit 2.
expect_eq "cdkd rollback exit code" "${RC}" "2"
for line in 'failed CREATE of Bad (AWS::SSM::Parameter) recorded no physical id' 'completed with 1 skipped/unrecoverable operation(s)'; do
  if ! grep -c "${line}" "${LOG_DIR}/rollback.log" >/dev/null; then
    echo "FAIL: cdkd rollback: exit 2 without '${line}'" >&2; exit 1
  fi
done
assert_rolled_back "cdkd rollback" "${LOG_DIR}/rollback.log"

echo "==> Phase 5: destroy"
remove_stack

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rollback-leftover-settings state teardown"

echo ""
echo "==> rollback-leftover-settings test passed"
