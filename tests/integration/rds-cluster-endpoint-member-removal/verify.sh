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

STACK="CdkdRdsClusterEndpointMemberRemoval"
LOGICAL_ID="Endpoint"
FIXTURE_TAG="rds-cluster-endpoint-member-removal"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_STARTED=""
DEPLOY_LOG="$(mktemp -t rdsep-deploy.XXXXXX)"
CLUSTER=""
MEMBER=""

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -n "${CLUSTER}" ]; then
    aws rds modify-db-cluster --db-cluster-identifier "${CLUSTER}" --no-deletion-protection \
      --apply-immediately --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${DEPLOY_STARTED}" ] && [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  rm -f "${DEPLOY_LOG}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state exists at ${STATE_KEY}, or its absence could not be proven — check it first." >&2
  exit 1
fi

record_field() { # usage: record_field <jq path under the endpoint record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg id "${LOGICAL_ID}" ".resources[\$id]$1 // \"\""
}
run_deploy() { # usage: run_deploy <CDKD_TEST_UPDATE value> [extra flags...]; sets RC
  local phase="$1"
  shift
  set +e
  CDKD_TEST_UPDATE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose "$@" > "${DEPLOY_LOG}" 2>&1
  RC=$?
  set -e
}
members() { # usage: members <endpoint id> <StaticMembers|ExcludedMembers>; prints the count
  aws rds describe-db-cluster-endpoints --db-cluster-endpoint-identifier "$1" --region "${REGION}" \
    --query "length(DBClusterEndpoints[0].$2 || \`[]\`)" --output text
}
endpoint_count() { # usage: endpoint_count <endpoint id>
  aws rds describe-db-cluster-endpoints --region "${REGION}" \
    --filters "Name=db-cluster-endpoint-custom-type,Values=any" \
    --query "length(DBClusterEndpoints[?DBClusterEndpointIdentifier=='$1' && Status!='deleting'])" --output text
}
wait_cluster_gone() { # usage: wait_cluster_gone <cluster id>
  local i
  for i in $(seq 1 60); do
    if gone_probe aws rds describe-db-clusters --db-cluster-identifier "$1" --region "${REGION}"; then
      return 0
    fi
    sleep 20
  done
  echo "FAIL: DB cluster $1 still exists 20 min after its delete" >&2
  exit 1
}
must_deploy() { # usage: must_deploy <what> <CDKD_TEST_UPDATE value> [extra flags...]
  local what="$1"
  shift
  run_deploy "$@"
  if [ "${RC}" -ne 0 ]; then
    echo "FAIL: ${what} exited ${RC}" >&2
    tail -60 "${DEPLOY_LOG}" >&2
    exit 1
  fi
}

must_refuse_removal() { # usage: must_refuse_removal <the list the endpoint holds now>
  run_deploy none
  if [ "${RC}" -eq 0 ]; then
    echo "FAIL: the $1 removal deployed under the same identifier" >&2
    exit 1
  fi
  if ! grep -qF "requires replacement, but the create-first attempt collided with the existing resource" "${DEPLOY_LOG}" ||
    ! grep -qF "DBClusterEndpointIdentifier" "${DEPLOY_LOG}"; then
    echo "FAIL: the failure is not the name collision naming DBClusterEndpointIdentifier (pre-fix: NotUpdatable in place)" >&2
    tail -30 "${DEPLOY_LOG}" >&2
    exit 1
  fi
  [ "$(members cdkd-integ-8875-a "$1")" = "1" ] || { echo "FAIL: the refused deploy changed the endpoint" >&2; exit 1; }
  echo "    OK: the kept identifier collides, endpoint untouched"
}

cluster_settings() { # prints "<security group ids> <retention> <deletion protection>"
  aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER}" --region "${REGION}" --output json \
    | jq -r '.DBClusters[0] | "\([.VpcSecurityGroups[].VpcSecurityGroupId] | sort | join(",")) \(.BackupRetentionPeriod) \(.DeletionProtection)"'
}
member_settings() { # the first two as the member instance repeats them, then its own promotion tier
  aws rds describe-db-instances --db-instance-identifier "${MEMBER}" --region "${REGION}" --output json \
    | jq -r '.DBInstances[0] | "\([.VpcSecurityGroups[].VpcSecurityGroupId] | sort | join(",")) \(.BackupRetentionPeriod) \(.PromotionTier)"'
}
wait_settings() { # usage: wait_settings <cluster_settings|member_settings> <expected line>
  local i got=""
  for i in $(seq 1 60); do
    got="$("$1")" || return 1
    if [ "${got}" = "$2" ]; then return 0; fi
    sleep 10
  done
  echo "FAIL: $1 reads '${got}' after 10 min, want '$2'" >&2
  return 1
}
wait_available() { # both the cluster and its member instance
  aws rds wait db-cluster-available --db-cluster-identifier "${CLUSTER}" --region "${REGION}"
  aws rds wait db-instance-available --db-instance-identifier "${MEMBER}" --region "${REGION}"
}
drift_rows() { # prints "<logical id>.<top-level key>" of every reported change, one space apart
  local out rc=0
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json 2>"${DEPLOY_LOG}")" || rc=$?
  case "${rc}" in
    0|1) ;;
    *) echo "FAIL: cdkd drift --json exited ${rc}" >&2; tail -30 "${DEPLOY_LOG}" >&2; return 1 ;;
  esac
  jq -r '[.[] | .drifted[] | .logicalId as $id | .changes[] | "\($id).\(.path | split(".")[0])"] | unique | join(" ")' <<<"${out}"
}

DEPLOY_STARTED=1
echo "==> Step 1: deploy the endpoint with StaticMembers (~10 min)"
must_deploy "step 1 deploy" ""
OLD_ARN="$(record_field '.physicalId')"
[ -n "${OLD_ARN}" ] || { echo "FAIL: no endpoint recorded" >&2; exit 1; }
CLUSTER="$(LOGICAL_ID=Cluster; record_field '.physicalId')"
[ -n "${CLUSTER}" ] || { echo "FAIL: no cluster recorded" >&2; exit 1; }
[ "$(members cdkd-integ-8875-a StaticMembers)" = "1" ] || { echo "FAIL: the endpoint lacks its static member" >&2; exit 1; }
echo "    OK: endpoint created with one static member"

echo "==> Step 1a (#9605): a hand edit of the cluster is the cluster's drift alone, and --revert restores it"
MEMBER="$(LOGICAL_ID=Instance; record_field '.physicalId')"
[ -n "${MEMBER}" ] || { echo "FAIL: no member instance recorded" >&2; exit 1; }
GROUP="$(aws ec2 describe-security-groups --region "${REGION}" \
  --filters "Name=tag:cdkd-integ-fixture,Values=${FIXTURE_TAG}" --output json \
  | jq -r '[.SecurityGroups[] | select(.Description | endswith("/HandEditGroup")) | .GroupId] | join(" ")')"
grep -qE '^sg-[0-9a-f]+$' <<<"${GROUP}" || { echo "FAIL: want one HandEditGroup, got '${GROUP}'" >&2; exit 1; }
CLUSTER_BEFORE="$(cluster_settings)"
MEMBER_BEFORE="$(member_settings)"
[ "${MEMBER_BEFORE}" = "${CLUSTER_BEFORE% *} 1" ] || { echo "FAIL: premise: the member reads '${MEMBER_BEFORE}', want the cluster's '${CLUSTER_BEFORE}' and tier 1" >&2; exit 1; }
ROWS="$(drift_rows)"
[ -z "${ROWS}" ] || { echo "FAIL: premise: the fresh stack drifts: ${ROWS}" >&2; exit 1; }
aws rds modify-db-cluster --db-cluster-identifier "${CLUSTER}" --vpc-security-group-ids "${GROUP}" \
  --backup-retention-period 5 --deletion-protection --apply-immediately --region "${REGION}" >/dev/null
wait_settings cluster_settings "${GROUP} 5 true"
wait_settings member_settings "${GROUP} 5 1"
wait_available
aws rds modify-db-instance --db-instance-identifier "${MEMBER}" --promotion-tier 5 \
  --apply-immediately --region "${REGION}" >/dev/null
wait_settings member_settings "${GROUP} 5 5"
wait_available
WANT_ROWS="Cluster.BackupRetentionPeriod Cluster.DeletionProtection Cluster.VpcSecurityGroupIds Instance.PromotionTier"
ROWS="$(drift_rows)"
[ "${ROWS}" = "${WANT_ROWS}" ] || { echo "FAIL: drift reports '${ROWS}', want '${WANT_ROWS}'" >&2; exit 1; }
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes > "${DEPLOY_LOG}" 2>&1
REVERT_RC=$?
set -e
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "FAIL: drift --revert exited ${REVERT_RC}; its output is below" >&2
  echo "  now: cluster '$(cluster_settings)', want '${CLUSTER_BEFORE}'; member '$(member_settings)', want '${MEMBER_BEFORE}'" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
wait_settings cluster_settings "${CLUSTER_BEFORE}"
wait_settings member_settings "${MEMBER_BEFORE}"
wait_available
ROWS="$(drift_rows)"
[ -z "${ROWS}" ] || { echo "FAIL: drift after the revert: ${ROWS}" >&2; exit 1; }
echo "    OK: reported on the cluster, the member's own tier on the member, both reverted, then clean"

echo "==> Step 1b (#8875): removing StaticMembers is a replacement the kept identifier blocks"
must_refuse_removal StaticMembers

echo "==> Step 2 (#8875): ExcludedMembers in place of StaticMembers updates the endpoint in place"
must_deploy "the member list swap" swap
[ "$(record_field '.physicalId')" = "${OLD_ARN}" ] || { echo "FAIL: the swap replaced the endpoint" >&2; exit 1; }
[ "$(members cdkd-integ-8875-a ExcludedMembers)" = "1" ] || { echo "FAIL: the endpoint lacks its excluded member" >&2; exit 1; }
[ "$(members cdkd-integ-8875-a StaticMembers)" = "0" ] || { echo "FAIL: the endpoint kept its static member" >&2; exit 1; }
echo "    OK: swapped in place"

echo "==> Step 3 (#8875): the kept identifier blocks removing ExcludedMembers as well"
must_refuse_removal ExcludedMembers

echo "==> Step 4 (#8875): a new identifier lets the replacement through"
must_deploy "the renamed replacement" none-renamed
NEW_ARN="$(record_field '.physicalId')"
if [ -z "${NEW_ARN}" ] || [ "${NEW_ARN}" = "${OLD_ARN}" ]; then
  echo "FAIL: the endpoint was not replaced" >&2
  exit 1
fi
[ "$(endpoint_count cdkd-integ-8875-b)" = "1" ] || { echo "FAIL: the new endpoint does not exist" >&2; exit 1; }
[ "$(endpoint_count cdkd-integ-8875-a)" = "0" ] || { echo "FAIL: the old endpoint was not deleted" >&2; exit 1; }
echo "    OK: replaced"

echo "==> Step 5: destroy"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi

echo "==> Step 6: assert 0 orphans"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
wait_cluster_gone "${CLUSTER}"
for name in cdkd-integ-8875-a cdkd-integ-8875-b; do
  [ "$(endpoint_count "${name}")" = "0" ] || { echo "FAIL: endpoint ${name} left after destroy" >&2; exit 1; }
done
VPC_LEFT="$(aws ec2 describe-vpcs --region "${REGION}" \
  --filters "Name=tag:cdkd-integ-fixture,Values=${FIXTURE_TAG}" --query 'length(Vpcs)' --output text)"
[ "${VPC_LEFT}" = "0" ] || { echo "FAIL: ${VPC_LEFT} fixture VPC(s) left after destroy" >&2; exit 1; }
SG_LEFT="$(aws rds describe-db-subnet-groups --region "${REGION}" \
  --query "DBSubnetGroups[?DBSubnetGroupDescription=='cdkd integ ${FIXTURE_TAG}'] | length(@)" --output text)"
[ "${SG_LEFT}" = "0" ] || { echo "FAIL: ${SG_LEFT} fixture DB subnet group(s) left after destroy" >&2; exit 1; }
echo "    OK: 0 orphans (state, cluster, endpoints, DB subnet group, VPC)"

echo ""
echo "==> rds-cluster-endpoint-member-removal test passed: swap in place, removal refused, renamed replacement, clean destroy"
trap - EXIT INT TERM
