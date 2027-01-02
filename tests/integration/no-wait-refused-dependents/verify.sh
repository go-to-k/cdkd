#!/usr/bin/env bash
# Under --no-wait: every call AWS refuses until its upstream is ready succeeds (#10034), and a cache
# cluster that is still creating can be updated and destroyed (#10035).

set -euo pipefail

export AWS_PAGER=""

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
fail() { echo "FAIL: $*" >&2; exit 1; }

cd "$(dirname "$0")"

STACK="CdkdNoWaitRefusedDependentsExample"
CACHE_STACK="CdkdNoWaitBusyCacheExample"
REGION="${AWS_REGION:-us-east-1}"
export CDK_DEFAULT_REGION="${REGION}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR=""

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # Twice: a create still running when the first one starts can hold its delete.
    for _ in 1 2; do
      for s in "${STACK}" "${CACHE_STACK}"; do
        if aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${s}/${REGION}/state.json" >/dev/null 2>&1; then
          node "${LOCAL_DIST}" state destroy "${s}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
        fi
      done
    done
    for s in "${STACK}" "${CACHE_STACK}"; do
      if aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${s}/${REGION}/state.json" >/dev/null 2>&1; then
        echo "WARNING: ${s} is not destroyed; its state is kept so that it can be destroyed again" >&2
      fi
    done
  fi
  for s in "${STACK}" "${CACHE_STACK}"; do
    vpcs="$(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${s}/Vpc" \
      --query 'Vpcs[].VpcId' --output text 2>/dev/null)"
    [ -n "${vpcs}" ] && echo "WARNING: VPC left behind for ${s}: ${vpcs}" >&2
  done
  [ -n "${LOG_DIR}" ] && rm -rf "${LOG_DIR}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && fail "STATE_BUCKET required"
[ ! -f "${LOCAL_DIST}" ] && fail "build dist first (vp run build)"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup
LOG_DIR="$(mktemp -d)"

state_json() { aws s3 cp "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/state.json" - --region "${REGION}"; }
output_of() { # usage: output_of <state json> <output name>
  local value
  value="$(jq -r --arg n "$2" '.outputs[$n] // empty' <<<"$1")"
  [ -n "${value}" ] || fail "no ${2} output"
  printf '%s' "${value}"
}
cdkd_deploy() { # usage: cdkd_deploy <log name> <stack> [flags...]
  local log="${LOG_DIR}/$1.log" stack="$2"
  shift 2
  node "${LOCAL_DIST}" deploy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" \
    --yes --no-wait "$@" 2>&1 | tee "${log}"
}

echo "==> Phase 1: deploy the cache cluster with --no-wait"
CDKD_TEST_UPDATE=false cdkd_deploy cache-1 "${CACHE_STACK}" \
  || fail "the first cache deploy failed"
FIRST_ID="$(output_of "$(state_json "${CACHE_STACK}")" FirstId)"
cache_status() {
  aws elasticache describe-cache-clusters --region "${REGION}" --cache-cluster-id "$1" \
    --query 'CacheClusters[0].CacheClusterStatus' --output text
}
[ "$(cache_status "${FIRST_ID}")" = "creating" ] || fail "${FIRST_ID} is not creating, so the update below tests nothing"

echo "==> Phase 2: update it while it is creating, and add a second cluster"
CDKD_TEST_UPDATE=true cdkd_deploy cache-2 "${CACHE_STACK}" --verbose >/dev/null \
  || { tail -30 "${LOG_DIR}/cache-2.log" >&2; fail "the update of a creating cache cluster failed (#10035)"; }
grep -q "update refused as not 'available'" "${LOG_DIR}/cache-2.log" \
  || fail "AWS did not refuse the update, so the run tests nothing"
CACHE_STATE="$(state_json "${CACHE_STACK}")"
[ "$(output_of "${CACHE_STATE}" FirstId)" = "${FIRST_ID}" ] || fail "the update replaced the cache cluster"
RETENTION="$(aws elasticache describe-cache-clusters --region "${REGION}" --cache-cluster-id "${FIRST_ID}" \
  --query 'CacheClusters[0].SnapshotRetentionLimit' --output text)"
[ "${RETENTION}" = "1" ] || fail "SnapshotRetentionLimit is '${RETENTION}', expected 1"
echo "    OK: the update waited for the cluster and applied"

echo "==> Phase 3: a second cluster that is creating, then destroy"
SECOND_ID="$(output_of "${CACHE_STATE}" SecondId)"
CACHE_VPC="$(output_of "${CACHE_STATE}" VpcId)"
if [ "$(cache_status "${SECOND_ID}")" != "creating" ]; then
  # The two clusters are made side by side, so the second can be ready with the first's update.
  echo "    the second cluster is ready already: destroying and deploying again"
  node "${LOCAL_DIST}" destroy "${CACHE_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force || fail "the cache destroy failed"
  CDKD_TEST_UPDATE=false cdkd_deploy cache-3b "${CACHE_STACK}" || fail "the cache redeploy failed"
  CACHE_STATE="$(state_json "${CACHE_STACK}")"
  OLD_IDS=("${FIRST_ID}" "${SECOND_ID}")
  FIRST_ID="$(output_of "${CACHE_STATE}" FirstId)"
  SECOND_ID="${FIRST_ID}"
  for id in "${OLD_IDS[@]}"; do
    assert_gone "cache cluster ${id} still exists after the first destroy" \
      aws elasticache describe-cache-clusters --region "${REGION}" --cache-cluster-id "${id}"
  done
  CACHE_VPC="$(output_of "${CACHE_STATE}" VpcId)"
  [ "$(cache_status "${FIRST_ID}")" = "creating" ] || fail "${FIRST_ID} is not creating, so the destroy below tests nothing"
fi
node "${LOCAL_DIST}" destroy "${CACHE_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force \
  --verbose >"${LOG_DIR}/cache-destroy.log" 2>&1 \
  || { tail -30 "${LOG_DIR}/cache-destroy.log" >&2; fail "the destroy of a creating cache cluster failed (#10035)"; }
grep -q "delete refused as not 'available'" "${LOG_DIR}/cache-destroy.log" \
  || fail "AWS did not refuse the delete, so the run tests nothing"
for id in "${FIRST_ID}" "${SECOND_ID}"; do
  assert_gone "cache cluster ${id} still exists after destroy" \
    aws elasticache describe-cache-clusters --region "${REGION}" --cache-cluster-id "${id}"
done
assert_gone "VPC ${CACHE_VPC} still exists after destroy" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${CACHE_VPC}"
echo "    OK: a creating cache cluster was destroyed"

echo "==> Phase 4: deploy the refused dependents with --no-wait"
cdkd_deploy refused "${STACK}" \
  || fail "the --no-wait deploy failed: AWS refused a dependent (#10034)"
OUT="$(cat "${LOG_DIR}/refused.log")"
for upstream in Box Hop Nlb Db; do
  grep -qE "Waiting for ${upstream}[A-F0-9]{8} .*AWS refused .*, which depends on it" <<<"${OUT}" \
    || fail "nothing was refused for ${upstream}, so the run tests nothing"
done
grep -qE "Waiting for LinkNlb[A-F0-9]{8} .*a VPC link fails unless" <<<"${OUT}" \
  || fail "the VPC link did not wait for its load balancer"

STATE="$(state_json "${STACK}")"
BOX_ID="$(output_of "${STATE}" BoxId)"
GROUP_ARN="$(output_of "${STATE}" GroupArn)"
ROUTE_TABLE="$(output_of "${STATE}" RouteTableId)"
SERVICE_ID="$(output_of "${STATE}" ServiceId)"
LINK_ID="$(output_of "${STATE}" LinkId)"
NLB_ARN="$(output_of "${STATE}" NlbArn)"
DB_ID="$(output_of "${STATE}" DbId)"
SECRET_ARN="$(output_of "${STATE}" SecretArn)"
VPC_ID="$(output_of "${STATE}" VpcId)"

TARGET="$(aws elbv2 describe-target-health --region "${REGION}" --target-group-arn "${GROUP_ARN}" \
  --query 'TargetHealthDescriptions[].Target.Id' --output text)"
[ "${TARGET}" = "${BOX_ID}" ] || fail "the target group holds '${TARGET}', expected ${BOX_ID}"
ROUTE="$(aws ec2 describe-route-tables --region "${REGION}" --route-table-ids "${ROUTE_TABLE}" \
  --query "RouteTables[0].Routes[?DestinationCidrBlock=='192.0.2.0/24'].InstanceId" --output text)"
HOP_ID="$(output_of "${STATE}" HopId)"
[ "${ROUTE}" = "${HOP_ID}" ] || fail "the route points at '${ROUTE}', expected ${HOP_ID}"
SERVICE_LB="$(aws ec2 describe-vpc-endpoint-service-configurations --region "${REGION}" \
  --service-ids "${SERVICE_ID}" --query 'ServiceConfigurations[0].NetworkLoadBalancerArns[0]' --output text)"
[ "${SERVICE_LB}" = "${NLB_ARN}" ] || fail "the endpoint service serves '${SERVICE_LB}'"
LINK_STATUS="$(aws apigateway get-vpc-link --region "${REGION}" --vpc-link-id "${LINK_ID}" --query status --output text)"
[ "${LINK_STATUS}" = "AVAILABLE" ] || fail "the VPC link is ${LINK_STATUS}"
DB_HOST="$(aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${DB_ID}" \
  --query 'DBInstances[0].Endpoint.Address' --output text)"
SECRET_HOST="$(aws secretsmanager get-secret-value --region "${REGION}" --secret-id "${SECRET_ARN}" \
  --query SecretString --output text | jq -r '.host // empty')"
[ -n "${SECRET_HOST}" ] && [ "${SECRET_HOST}" = "${DB_HOST}" ] || fail "the secret's host is '${SECRET_HOST}', RDS reports '${DB_HOST}'"
echo "    OK: target, route, endpoint service, VPC link and secret attachment are in place"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force || fail "the destroy failed"
assert_gone "DB instance ${DB_ID} still exists after destroy" aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${DB_ID}"
assert_gone "load balancer still exists after destroy" aws elbv2 describe-load-balancers --region "${REGION}" --load-balancer-arns "${NLB_ARN}"
assert_gone "target group still exists after destroy" aws elbv2 describe-target-groups --region "${REGION}" --target-group-arns "${GROUP_ARN}"
assert_gone "VPC link ${LINK_ID} still exists after destroy" aws apigateway get-vpc-link --region "${REGION}" --vpc-link-id "${LINK_ID}"
assert_gone "endpoint service ${SERVICE_ID} still exists after destroy" aws ec2 describe-vpc-endpoint-service-configurations --region "${REGION}" --service-ids "${SERVICE_ID}"
# A force delete completes asynchronously.
for _ in 1 2 3 4 5 6; do
  gone_probe aws secretsmanager describe-secret --region "${REGION}" --secret-id "${SECRET_ARN}" && break
  sleep 5
done
assert_gone "secret still exists after destroy" aws secretsmanager describe-secret --region "${REGION}" --secret-id "${SECRET_ARN}"
assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC_ID}"
for s in "${STACK}" "${CACHE_STACK}"; do
  assert_gone "state of ${s} still exists after destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${s}/${REGION}/state.json"
done
echo "    OK: everything is gone"

echo ""
echo "[verify] PASS — no-wait-refused-dependents: under --no-wait refused dependents were sent again once ready, and a creating cache cluster was updated and destroyed"
