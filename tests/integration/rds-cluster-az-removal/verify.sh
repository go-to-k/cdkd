#!/usr/bin/env bash
# verify.sh — removing AvailabilityZones replaces an Aurora DB cluster, as
# CloudFormation does (go-to-k/cdkd#8709 sibling, measured in the #8040 batch
# 11 run: CloudFormation replaced the cluster on two pairs; Cloud Control
# refused the in-place update as "Resource is immutable").
#
# Pre-fix cdkd planned the removal in place on the Cloud Control route and the
# deploy failed. Step 2 asserts the removal is planned as a replacement
# (refused without --force-stateful-recreation, the cluster untouched); step 3
# replaces it with the flag: a new cluster id, the old cluster deleted, no
# snapshot taken (DeletionPolicy / UpdateReplacePolicy: Delete).
#
# BSD/macOS-portable. A cluster with no instances is created in about a
# minute; deleting one takes several.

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

STACK="CdkdRdsClusterAzRemoval"
LOGICAL_ID="Cluster"
FIXTURE_TAG="rds-cluster-az-removal"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t rdsaz-deploy.XXXXXX)"
CLUSTERS_SEEN=""

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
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
if aws s3 ls "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} — clean up first." >&2
  exit 1
fi

record_field() { # usage: record_field <jq path under the cluster record>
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
cluster_azs() { # usage: cluster_azs <cluster id>
  aws rds describe-db-clusters --db-cluster-identifier "$1" --region "${REGION}" \
    --query 'DBClusters[0].AvailabilityZones' --output text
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
manual_snapshots() { # usage: manual_snapshots <cluster id>
  aws rds describe-db-cluster-snapshots --db-cluster-identifier "$1" --snapshot-type manual \
    --region "${REGION}" --query 'length(DBClusterSnapshots)' --output text
}

echo "==> Step 1: deploy the cluster with AvailabilityZones declared"
run_deploy ""
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: step 1 deploy exited ${RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
OLD_CLUSTER="$(record_field '.physicalId')"
[ -n "${OLD_CLUSTER}" ] || { echo "FAIL: no cluster recorded for ${LOGICAL_ID}" >&2; exit 1; }
CLUSTERS_SEEN="${OLD_CLUSTER}"
# Premise: the record is on the Cloud Control route, where the update failed.
[ "$(record_field '.provisionedBy')" = "cc-api" ] || {
  echo "FAIL: the cluster record is provisionedBy='$(record_field '.provisionedBy')', expected cc-api" >&2
  exit 1
}
echo "    OK: ${OLD_CLUSTER} (cc-api) in zones $(cluster_azs "${OLD_CLUSTER}")"

echo "==> Step 2 (#8709): removing AvailabilityZones is planned as a replacement"
run_deploy no-azs
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: the removal deployed without --force-stateful-recreation (planned in place?)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -qF "but it is a stateful resource" "${DEPLOY_LOG}"; then
  echo "FAIL: the removal was not refused as a stateful replacement (pre-fix: 'Resource is immutable' in place)" >&2
  grep -iE "immutable|failed for|replacement" "${DEPLOY_LOG}" >&2 || true
  exit 1
fi
[ "$(record_field '.physicalId')" = "${OLD_CLUSTER}" ] || { echo "FAIL: the refused deploy changed the recorded cluster" >&2; exit 1; }
echo "    OK: refused as a stateful replacement; ${OLD_CLUSTER} untouched"

echo "==> Step 3 (#8709): the replacement with --force-stateful-recreation"
run_deploy no-azs --force-stateful-recreation
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: the replacement deploy exited ${RC}" >&2
  grep -iE "immutable|failed for|Invalid" "${DEPLOY_LOG}" >&2 || true
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
NEW_CLUSTER="$(record_field '.physicalId')"
CLUSTERS_SEEN="${CLUSTERS_SEEN} ${NEW_CLUSTER}"
if [ -z "${NEW_CLUSTER}" ] || [ "${NEW_CLUSTER}" = "${OLD_CLUSTER}" ]; then
  echo "FAIL: the cluster was not replaced (recorded: '${NEW_CLUSTER}', before: ${OLD_CLUSTER})" >&2
  exit 1
fi
echo "    new cluster ${NEW_CLUSTER} in zones $(cluster_azs "${NEW_CLUSTER}")"
wait_cluster_gone "${OLD_CLUSTER}"
[ "$(manual_snapshots "${OLD_CLUSTER}")" = "0" ] || { echo "FAIL: the replacement left a snapshot of ${OLD_CLUSTER}" >&2; exit 1; }
echo "    OK: replaced by ${NEW_CLUSTER}; ${OLD_CLUSTER} deleted with no snapshot"

echo "==> Step 4: destroy"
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
echo "    OK: destroy exited 0"

echo "==> Step 5: assert 0 orphans"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
for id in ${CLUSTERS_SEEN}; do
  wait_cluster_gone "${id}"
  [ "$(manual_snapshots "${id}")" = "0" ] || { echo "FAIL: a snapshot of ${id} was left behind" >&2; exit 1; }
done
VPC_LEFT="$(aws ec2 describe-vpcs --region "${REGION}" \
  --filters "Name=tag:cdkd-integ-fixture,Values=${FIXTURE_TAG}" --query 'length(Vpcs)' --output text)"
[ "${VPC_LEFT}" = "0" ] || { echo "FAIL: ${VPC_LEFT} fixture VPC(s) left after destroy" >&2; exit 1; }
SG_LEFT="$(aws rds describe-db-subnet-groups --region "${REGION}" \
  --query "DBSubnetGroups[?DBSubnetGroupDescription=='cdkd integ rds-cluster-az-removal'] | length(@)" --output text)"
[ "${SG_LEFT}" = "0" ] || { echo "FAIL: ${SG_LEFT} fixture DB subnet group(s) left after destroy" >&2; exit 1; }
echo "    OK: 0 orphans (state, both clusters, snapshots, DB subnet group, VPC)"

echo ""
echo "==> rds-cluster-az-removal test passed: the AvailabilityZones removal replaced the cluster, clean destroy 0 orphans"
trap - EXIT INT TERM
