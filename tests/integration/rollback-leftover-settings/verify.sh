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
. ../s3-versions.sh

STACK="CdkdRollbackLeftoverSettings"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"
CHECK_ID=""
POOL_ID=""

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
assert_rolled_back() { # assert_rolled_back <phase label> <log of the run that rolled back>
  expect_eq "$1: health check (nested, Cloud Control)" "$(live_check)" "False 3 /h"
  expect_eq "$1: user pool client (top level, Cloud Control)" "$(live_client)" "True 30"
  expect_eq "$1: target group (attribute list, SDK provider)" "$(live_delay)" "300"
  expect_eq "$1: the template's own properties are recorded, nothing more" \
    "$(state_js 'JSON.stringify([Object.hasOwn(st.resources.Check.properties.HealthCheckConfig,"Inverted"),Object.hasOwn(st.resources.Client.properties,"RefreshTokenValidity"),Object.hasOwn(st.resources.Group.properties,"TargetGroupAttributes")])')" \
    "[false,false,false]"
  # AWS had no path before, and an update cannot unset one: the run says so.
  if ! grep -q 'still holds what the failed deploy left at HealthCheckConfig.ResourcePath' "$2"; then
    echo "FAIL: $1: the rollback did not name the setting it could not put back" >&2; exit 1
  fi
  local rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG_DIR}/drift.log" 2>&1 || rc=$?
  sed 's/^/  /' "${LOG_DIR}/drift.log"
  expect_eq "$1: drift exit code" "${rc}" "1"
  expect_eq "$1: drift reports that setting and nothing else" \
    "$(sed -nE 's/^ +\+ ([A-Za-z.]+):.*/\1/p' "${LOG_DIR}/drift.log" | tr '\n' ' ' | sed 's/ $//')" "HealthCheckConfig.ResourcePath"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  local kept=0
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # Anything but a clear "not there" keeps the state: it names what is left.
  aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY:-}" 2>&1 | grep -q '(404)' || kept=1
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
  for id in $(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${STACK}-vpc-${NAME_SUFFIX}" --query 'Vpcs[].VpcId' --output text 2>/dev/null) ${VPC_ID:-}; do
    aws ec2 delete-vpc --vpc-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ "${kept}" = 1 ]; then
    echo "WARN: the state destroy failed; ${STATE_KEY} is kept, as it names what is left" >&2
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
export NAME_SUFFIX="$(printf '%s' "${STATE_BUCKET}/${REGION}" | shasum | cut -c1-8)"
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
  expect_eq "v1 health check" "$(live_check)" "False 3 None"
  expect_eq "v1 user pool client" "$(live_client)" "True 30"
  expect_eq "v1 target group" "$(live_delay)" "300"
}
failing_deploy() { # failing_deploy <first|second> <log> [flags...]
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
  assert_gone "health check ${CHECK_ID} remains" aws route53 get-health-check --health-check-id "${CHECK_ID}"
  assert_gone "user pool ${POOL_ID} remains" aws cognito-idp describe-user-pool --user-pool-id "${POOL_ID}" --region "${REGION}"
  assert_gone "target group remains" aws elbv2 describe-target-groups --target-group-arns "${GROUP_ARN}" --region "${REGION}"
  assert_gone "vpc ${VPC_ID} remains" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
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

echo "==> Phase 4: two failures under --no-rollback, the second adding the settings, then cdkd rollback"
failing_deploy first "${LOG_DIR}/first.log" --no-rollback
expect_eq "first failure: no snapshot of the updated target group" \
  "$(state_js 'String(Object.hasOwn(st.resources.Group,"observedProperties"))')" "false"
failing_deploy second "${LOG_DIR}/kept.log" --no-rollback
expect_eq "kept failure: target group holds the new value" "$(live_delay)" "17"
RC=0
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${LOG_DIR}/rollback.log" 2>&1 || RC=$?
sed 's/^/  /' "${LOG_DIR}/rollback.log"
expect_eq "cdkd rollback exit code" "${RC}" "0"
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
