#!/usr/bin/env bash
# verify.sh -- cdkd write-only delete options integ (issue #7547). Cloud
# Control DeleteResource sends only the identifier, so a Bedrock automated
# reasoning policy with versions failed every destroy (ForceDelete dropped), a
# WorkSpaces volume association was disassociated without its declared FORCE,
# and an Aurora global-cluster member whose record held an unresolved
# GlobalClusterIdentifier lost its automated backups (DeleteAutomatedBackups
# false dropped) and left a handler snapshot.
# Phases: deploy -> publish a policy version + guardrail, seed the cluster
# record -> destroy -> policy gone, backups retained, no snapshot, the
# disassociate call carried FORCE.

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
export AWS_PAGER=""

# Shared S3 VERSION-sweep helpers (issue #2096): the cluster reads a generated
# master password through a secretsmanager dynamic reference.
. ../s3-versions.sh

STACK="CdkdGlobalClusterAndForceOptionsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
P="cdkd-gcfo"
CLUSTER="${P}-cluster"
GLOBAL="${P}-global"
GUARDRAIL="${P}-guardrail"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  for g in $(aws bedrock list-guardrails --region "${REGION}" --query "guardrails[?name=='${GUARDRAIL}'].id" --output text 2>/dev/null); do
    aws bedrock delete-guardrail --guardrail-identifier "${g}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for arn in $(aws bedrock list-automated-reasoning-policies --region "${REGION}" \
    --query "automatedReasoningPolicySummaries[?name=='${P}-policy'].policyArn" --output text 2>/dev/null); do
    aws bedrock delete-automated-reasoning-policy --policy-arn "${arn}" --force --region "${REGION}" >/dev/null 2>&1
  done
  for id in $(aws rds describe-db-cluster-automated-backups --db-cluster-identifier "${CLUSTER}" --region "${REGION}" \
    --query 'DBClusterAutomatedBackups[].DbClusterResourceId' --output text 2>/dev/null); do
    aws rds delete-db-cluster-automated-backup --db-cluster-resource-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  for snap in $(aws rds describe-db-cluster-snapshots --db-cluster-identifier "${CLUSTER}" --snapshot-type manual \
    --region "${REGION}" --query 'DBClusterSnapshots[].DBClusterSnapshotIdentifier' --output text 2>/dev/null); do
    aws rds delete-db-cluster-snapshot --db-cluster-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null 2>&1
  done
  # A failed destroy can leave the member: delete it (no snapshot) and wait,
  # or the global cluster cannot go.
  for inst in $(aws rds describe-db-instances --filters "Name=db-cluster-id,Values=${CLUSTER}" --region "${REGION}" \
    --query 'DBInstances[].DBInstanceIdentifier' --output text 2>/dev/null); do
    aws rds delete-db-instance --db-instance-identifier "${inst}" --skip-final-snapshot --region "${REGION}" >/dev/null 2>&1
    aws rds wait db-instance-deleted --db-instance-identifier "${inst}" --region "${REGION}" >/dev/null 2>&1
  done
  if aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER}" --region "${REGION}" >/dev/null 2>&1; then
    aws rds remove-from-global-cluster --global-cluster-identifier "${GLOBAL}" \
      --db-cluster-identifier "$(aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER}" --region "${REGION}" --query 'DBClusters[0].DBClusterArn' --output text 2>/dev/null)" \
      --region "${REGION}" >/dev/null 2>&1
    aws rds wait db-cluster-available --db-cluster-identifier "${CLUSTER}" --region "${REGION}" >/dev/null 2>&1
    aws rds delete-db-cluster --db-cluster-identifier "${CLUSTER}" --skip-final-snapshot --region "${REGION}" >/dev/null 2>&1
    aws rds wait db-cluster-deleted --db-cluster-identifier "${CLUSTER}" --region "${REGION}" >/dev/null 2>&1
  fi
  aws rds delete-global-cluster --global-cluster-identifier "${GLOBAL}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # NONCURRENT only, per ../s3-versions.sh; the success path sweeps all.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

record_field() { # usage: record_field <logicalId> <jq path under the record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "$1" ".resources[\$id]$2 | tostring"
}

echo "==> Phase 1: Deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)

for id in Policy Cluster Assoc; do
  BY=$(record_field "${id}" '.provisionedBy')
  [ "${BY}" = "cc-api" ] || { echo "FAIL: premise: ${id} is provisioned by '${BY}', not Cloud Control" >&2; exit 1; }
done
[ "$(record_field Policy '.properties.ForceDelete')" = "true" ] || { echo "FAIL: premise: ForceDelete not recorded" >&2; exit 1; }
[ "$(record_field Cluster '.properties.DeleteAutomatedBackups')" = "false" ] || { echo "FAIL: premise: DeleteAutomatedBackups false not recorded" >&2; exit 1; }
[ "$(record_field Assoc '.properties.DisassociateMode')" = "FORCE" ] || { echo "FAIL: premise: DisassociateMode not recorded" >&2; exit 1; }
echo "    OK: Cloud Control records carry ForceDelete, DeleteAutomatedBackups false and DisassociateMode FORCE"

echo "==> Phase 2: Put the policy in use; seed the cluster record"
POLICY=$(record_field Policy '.physicalId')
HASH=$(aws bedrock get-automated-reasoning-policy --policy-arn "${POLICY}" --region "${REGION}" --query definitionHash --output text)
VERSION=$(aws bedrock create-automated-reasoning-policy-version --policy-arn "${POLICY}" \
  --last-updated-definition-hash "${HASH}" --region "${REGION}" --query policyArn --output text)
aws bedrock create-guardrail --name "${GUARDRAIL}" --blocked-input-messaging no --blocked-outputs-messaging no \
  --automated-reasoning-policy-config "policies=${VERSION}" \
  --cross-region-config guardrailProfileIdentifier=us.guardrail.v1:0 --region "${REGION}" >/dev/null
echo "    OK: policy version ${VERSION} published and referenced by a guardrail"
VOLUME=$(record_field Volume '.physicalId')
RESOURCE_ID=$(aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER}" --region "${REGION}" \
  --query 'DBClusters[0].DbClusterResourceId' --output text)
ACTIVE=$(aws rds describe-db-cluster-automated-backups --db-cluster-resource-id "${RESOURCE_ID}" --region "${REGION}" \
  --query 'DBClusterAutomatedBackups[].Status' --output text)
[ "${ACTIVE}" = "active" ] || { echo "FAIL: premise: the cluster has no active automated backups ('${ACTIVE}')" >&2; exit 1; }
SEED_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
SEEDED="$(printf '%s' "${SEED_STATE}" | jq '.resources.Cluster.properties.GlobalClusterIdentifier = {"Ref": "Global"}')"
# An empty read exits 0 and jq prints nothing: never upload that over the state.
[ -n "${SEEDED}" ] || { echo "FAIL: the seeded state is empty -- not uploading it" >&2; exit 1; }
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
[ "$(record_field Cluster '.properties.GlobalClusterIdentifier.Ref')" = "Global" ] || { echo "FAIL: seeding did not stick" >&2; exit 1; }
echo "    OK: cluster ${RESOURCE_ID} has active backups; its record holds an unresolved GlobalClusterIdentifier"

echo "==> Phase 3: Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

LEFT=$(aws bedrock list-automated-reasoning-policies --region "${REGION}" \
  --query "automatedReasoningPolicySummaries[?name=='${P}-policy'].policyArn" --output text)
[ -z "${LEFT}" ] || { echo "FAIL: the policy in use survived destroy (ForceDelete dropped)" >&2; exit 1; }
assert_gone "cluster ${CLUSTER} still exists after destroy" aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER}" --region "${REGION}"
assert_gone "global cluster ${GLOBAL} still exists after destroy" aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL}" --region "${REGION}"
R=$(aws rds describe-db-cluster-automated-backups --db-cluster-resource-id "${RESOURCE_ID}" --region "${REGION}" \
  --query "DBClusterAutomatedBackups[?Status=='retained'].DbClusterResourceId" --output text)
[ "${R}" = "${RESOURCE_ID}" ] || { echo "FAIL: the cluster's automated backups were not retained: '${R}'" >&2; exit 1; }
SNAPS=$(aws rds describe-db-cluster-snapshots --db-cluster-identifier "${CLUSTER}" --snapshot-type manual \
  --region "${REGION}" --query 'DBClusterSnapshots[].DBClusterSnapshotIdentifier' --output text)
[ -z "${SNAPS}" ] || { echo "FAIL: a snapshot was taken under DeletionPolicy Delete: ${SNAPS}" >&2; exit 1; }
echo "    OK: policy gone; cluster gone with its automated backups retained and no snapshot"

# CloudTrail delivers within ~15 minutes: poll for this run's disassociate call.
MODE=""
for _ in $(seq 1 40); do
  MODE=$(aws cloudtrail lookup-events --region "${REGION}" --start-time "${START}" \
    --lookup-attributes AttributeKey=EventName,AttributeValue=DisassociateVolume \
    --query 'Events[].CloudTrailEvent' --output text |
    jq -r --arg v "${VOLUME}" 'select(.requestParameters.volumeId == $v) | .requestParameters.disassociateMode // "none"' 2>/dev/null | head -1 || true)
  [ -n "${MODE}" ] && break
  sleep 30
done
[ "${MODE}" = "FORCE" ] || { echo "FAIL: the disassociate call carried '${MODE}', not the declared FORCE" >&2; exit 1; }
echo "    OK: the volume was disassociated with FORCE"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
cleanup
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "global-cluster-and-force-options state teardown"

echo "[verify] PASS -- policy in use force-deleted; global member's backups kept; FORCE disassociation"
