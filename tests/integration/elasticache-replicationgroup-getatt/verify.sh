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
# The group's AuthToken comes from a secret, so teardown must sweep the state prefix's object
# versions.
. ../s3-versions.sh

STACK="CdkdElastiCacheRgExample"
REGION="${AWS_REGION:-us-east-1}"
ADDR_PARAM="/cdkd-integ/elasticache-rg/primary-endpoint-address"
PORT_PARAM="/cdkd-integ/elasticache-rg/primary-endpoint-port"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# Must match the names in lib/elasticache-rg-stack.ts.
RG_NAME="cdkd-integ-ecrg-getatt"
SECRET_NAME="cdkd-integ/elasticache-rg/auth-token"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t ecrg-deploy.XXXXXX)"

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${ADDR_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${PORT_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  rm -f "${DEPLOY_LOG}" "${DEPLOY_LOG}.accept" 2>/dev/null || true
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
aws ssm delete-parameter --name "${ADDR_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
aws ssm delete-parameter --name "${PORT_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
if ! gone_probe aws elasticache describe-replication-groups --replication-group-id "${RG_NAME}" --region "${REGION}"; then
  echo "FAIL: replication group ${RG_NAME} already exists — clean up first." >&2
  exit 1
fi
CLUSTER_LEFT=$(aws elasticache describe-replication-groups --region "${REGION}" \
  --query "ReplicationGroups[?Description=='cdkd ecrg-getatt cluster-mode group (#8739)'] | length(@)" --output text)
if [ "${CLUSTER_LEFT}" != "0" ]; then
  echo "FAIL: a cluster-mode group from an earlier run (#8739) still exists — clean up first." >&2
  exit 1
fi
aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
  --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true

echo "==> Step 1: deploy (ElastiCache ReplicationGroup via Cloud Control)"
set +e
env -u CDKD_TEST_RESHARD -u CDKD_TEST_DROP_AUTH_TOKEN -u CDKD_TEST_DROP_CLUSTER_REPLICAS -u CDKD_TEST_DROP_CLUSTER_MODE -u CDKD_TEST_DROP_CLUSTER_ENGINE_VERSION node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: deploy exited 0"

echo "==> Step 2 (LOAD-BEARING): assert GetAtt PrimaryEndPoint.Address resolved to the REAL Redis hostname"
ADDR=$(aws ssm get-parameter --name "${ADDR_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
PORT=$(aws ssm get-parameter --name "${PORT_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
echo "    PrimaryEndPoint.Address = '${ADDR}'  PrimaryEndPoint.Port = '${PORT}'"

case "${ADDR}" in
  *.cache.amazonaws.com)
    echo "    OK: PrimaryEndPoint.Address is a real ElastiCache endpoint hostname"
    ;;
  *)
    echo "FAIL: PrimaryEndPoint.Address is '${ADDR}', not a *.cache.amazonaws.com endpoint." >&2
    echo "      This is the CC-API physicalId-fallback bug (GetAtt returned the RG id)." >&2
    exit 1
    ;;
esac
case "${PORT}" in
  ''|*[!0-9]*)
    echo "FAIL: PrimaryEndPoint.Port is '${PORT}', expected a numeric port (e.g. 6379)." >&2
    exit 1
    ;;
  *)
    echo "    OK: PrimaryEndPoint.Port is numeric (${PORT})"
    ;;
esac

echo "==> Step 2a (#8739): removing ReplicasPerNodeGroup from the cluster-mode group updates it in place"
CLUSTER_RG_ID=$( (aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true) | jq -r '.resources.ClusterRedis.physicalId // "None"')
cluster_members() {
  aws elasticache describe-replication-groups --replication-group-id "${CLUSTER_RG_ID}" --region "${REGION}" \
    --query 'ReplicationGroups[0].[length(NodeGroups), length(MemberClusters)]' --output text
}
if [ -z "${CLUSTER_RG_ID}" ] || [ "${CLUSTER_RG_ID}" = "None" ]; then
  echo "FAIL: #8739 premise: no cluster-mode replication group after Step 1" >&2
  exit 1
fi
MEMBERS_BEFORE="$(cluster_members)"
set +e
env -u CDKD_TEST_RESHARD -u CDKD_TEST_DROP_AUTH_TOKEN CDKD_TEST_DROP_CLUSTER_REPLICAS=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DROP_RC=$?
set -e
if [ "${DROP_RC}" -ne 0 ]; then
  echo "FAIL: #8739: the ReplicasPerNodeGroup removal exited ${DROP_RC} (pre-fix: UPDATE failed ... Immutable, from the re-sent NumNodeGroups)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -qE 'ClusterRedis.*updated' "${DEPLOY_LOG}"; then
  echo "FAIL: #8739: the deploy did not update ClusterRedis (premise: the removal reaches the group)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
CLUSTER_RG_AFTER=$( (aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true) | jq -r '.resources.ClusterRedis.physicalId // "None"')
MEMBERS_AFTER="$(cluster_members)"
if [ "${CLUSTER_RG_AFTER}" != "${CLUSTER_RG_ID}" ] || [ "${MEMBERS_AFTER}" != "${MEMBERS_BEFORE}" ]; then
  echo "FAIL: #8739: expected the same group (${CLUSTER_RG_ID}) with its shards and members kept (${MEMBERS_BEFORE}), got ${CLUSTER_RG_AFTER} (${MEMBERS_AFTER})" >&2
  exit 1
fi
# Exported so every later deploy keeps the removal.
export CDKD_TEST_DROP_CLUSTER_REPLICAS=true
echo "    OK: ReplicasPerNodeGroup removed in place (${CLUSTER_RG_ID}: ${MEMBERS_AFTER})"

echo "==> Step 2a2 (#8739): removing ClusterMode alone updates the cluster-mode group in place"
set +e
env -u CDKD_TEST_RESHARD -u CDKD_TEST_DROP_AUTH_TOKEN CDKD_TEST_DROP_CLUSTER_MODE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
MODE_RC=$?
set -e
if [ "${MODE_RC}" -ne 0 ]; then
  echo "FAIL: #8739: the ClusterMode removal exited ${MODE_RC}; if the patch below holds only 'remove /ClusterMode', Cloud Control refuses that removal itself and the type needs a kept-cfn-parity omitRemoval row" >&2
  grep -F 'patch operations for ClusterRedis' "${DEPLOY_LOG}" >&2 || true
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
MODE_PATCH="$(grep -F 'patch operations for ClusterRedis' "${DEPLOY_LOG}" || true)"
case "${MODE_PATCH}" in
  *'"op":"remove","path":"/ClusterMode"'*) ;;
  *) echo "FAIL: #8739 premise: no ClusterRedis patch removing /ClusterMode in the --verbose log ('${MODE_PATCH}')" >&2; exit 1 ;;
esac
case "${MODE_PATCH}" in
  *'"/NumNodeGroups"'*|*'"/NodeGroupConfiguration"'*)
    echo "FAIL: #8739: the patch re-sent an unchanged shard key: ${MODE_PATCH}" >&2; exit 1 ;;
esac
MODE_ID=$( (aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true) | jq -r '.resources.ClusterRedis.physicalId // "None"')
read -r MODE_LIVE MODE_STATUS <<<"$(aws elasticache describe-replication-groups --replication-group-id "${CLUSTER_RG_ID}" --region "${REGION}" \
  --query 'ReplicationGroups[0].[ClusterMode,Status]' --output text)"
if [ "${MODE_ID}" != "${CLUSTER_RG_ID}" ] || [ "${MODE_LIVE}" != "enabled" ]; then
  echo "FAIL: #8739: expected ${CLUSTER_RG_ID} kept with ClusterMode enabled (as CloudFormation keeps it), got ${MODE_ID} '${MODE_LIVE}' (${MODE_STATUS})" >&2
  exit 1
fi
export CDKD_TEST_DROP_CLUSTER_MODE=true
echo "    OK: ClusterMode removed from the template; ${CLUSTER_RG_ID} kept, ClusterMode still enabled"

echo "==> Step 2a3 (#8743): removing the cluster-mode group's EngineVersion deploys; AWS keeps 7.0"
set +e
env -u CDKD_TEST_RESHARD -u CDKD_TEST_DROP_AUTH_TOKEN CDKD_TEST_DROP_CLUSTER_ENGINE_VERSION=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
ENGINE_RC=$?
set -e
if [ "${ENGINE_RC}" -ne 0 ]; then
  echo "FAIL: #8743: the EngineVersion removal exited ${ENGINE_RC} (pre-fix: refused as a write-only property removal)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
ENGINE_ID=$( (aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true) | jq -r '.resources.ClusterRedis.physicalId // "None"')
ENGINE_LIVE="$(aws elasticache describe-replication-groups --replication-group-id "${CLUSTER_RG_ID}" --region "${REGION}" \
  --query 'ReplicationGroups[0].MemberClusters[0]' --output text | xargs -I{} aws elasticache describe-cache-clusters --cache-cluster-id {} --region "${REGION}" --query 'CacheClusters[0].EngineVersion' --output text)" \
  || { echo "FAIL: #8743: could not read ${CLUSTER_RG_ID}'s engine version" >&2; exit 1; }
case "${ENGINE_ID}:${ENGINE_LIVE}" in
  "${CLUSTER_RG_ID}":7.0*) ;;
  *) echo "FAIL: #8743: expected ${CLUSTER_RG_ID} kept at 7.0.x (as CloudFormation keeps it), got ${ENGINE_ID} '${ENGINE_LIVE}'" >&2; exit 1 ;;
esac
export CDKD_TEST_DROP_CLUSTER_ENGINE_VERSION=true
echo "    OK: EngineVersion removed from the template; ${CLUSTER_RG_ID} keeps ${ENGINE_LIVE}"

echo "==> Step 2a4 (#8750): a record a pre-#8745 failure left with NumNodeGroups unsettled deploys, and heals"
SEEDED="$( (aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true) | jq '.resources.ClusterRedis.unsettledProperties = ["NumNodeGroups"]')" \
  || { echo "FAIL: #8750 premise: the state is not JSON" >&2; exit 1; }
[ -n "${SEEDED}" ] || { echo "FAIL: #8750 premise: could not read the state to seed" >&2; exit 1; }
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
set +e
env -u CDKD_TEST_RESHARD -u CDKD_TEST_DROP_AUTH_TOKEN node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
SEED_RC=$?
set -e
if [ "${SEED_RC}" -ne 0 ]; then
  echo "FAIL: #8750: the deploy over the seeded record exited ${SEED_RC} (pre-fix: the unsettled re-send added NumNodeGroups, refused Immutable)" >&2
  grep -F 'patch operations for ClusterRedis' "${DEPLOY_LOG}" >&2 || true
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if grep -F 'patch operations for ClusterRedis' "${DEPLOY_LOG}" | grep -qF '"/NumNodeGroups"'; then
  echo "FAIL: #8750: the deploy re-sent the unchanged NumNodeGroups" >&2
  exit 1
fi
SEED_LEFT="$( (aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true) | jq -c '[.resources.ClusterRedis.physicalId, (.resources.ClusterRedis.unsettledProperties // [])]')" \
  || { echo "FAIL: #8750: could not read the state after the deploy" >&2; exit 1; }
case "${SEED_LEFT}" in
  "[\"${CLUSTER_RG_ID}\","*) ;;
  *) echo "FAIL: #8750: ClusterRedis is no longer ${CLUSTER_RG_ID} (${SEED_LEFT}): replaced, not updated" >&2; exit 1 ;;
esac
case "${SEED_LEFT}" in
  *NumNodeGroups*) echo "FAIL: #8750: the record still names NumNodeGroups unsettled (${SEED_LEFT})" >&2; exit 1 ;;
esac
echo "    OK: deployed over the seeded record without re-sending NumNodeGroups; the record no longer names it"

echo "==> Step 2a5 (#9606): a group AWS is modifying is not compared, and --accept keeps its record"
cluster_status() {
  aws elasticache describe-replication-groups --replication-group-id "${CLUSTER_RG_ID}" --region "${REGION}" \
    --query 'ReplicationGroups[0].Status' --output text
}
cluster_record() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -cS '.resources.ClusterRedis'
}
cluster_row() { # usage: cluster_row <notCompared|drifted> <drift json file>: what the report says of ClusterRedis
  jq -r --arg list "$1" '[.. | objects | select(has($list)) | .[$list][] | select(.logicalId == "ClusterRedis") | .cause // "drifted"] | first // "none"' "$2"
}
RECORD_BEFORE="$(cluster_record)"
if ! jq -e '.observedProperties.ReplicationGroupDescription | type == "string"' <<<"${RECORD_BEFORE}" >/dev/null; then
  echo "FAIL: #9606 premise: the baseline of ClusterRedis does not hold ReplicationGroupDescription" >&2
  exit 1
fi
if [ "$(cluster_status)" != "available" ]; then
  echo "FAIL: #9606 premise: ${CLUSTER_RG_ID} is not available before the modification" >&2
  exit 1
fi
aws elasticache increase-replica-count --replication-group-id "${CLUSTER_RG_ID}" --new-replica-count 2 \
  --apply-immediately --region "${REGION}" >/dev/null
# Cloud Control can lag the status.
lacks_description() { jq -e 'type == "array" and (index("ReplicationGroupDescription") | not)' <<<"${MODIFYING_MODEL}" >/dev/null; }
MODIFYING_MODEL=""
for _ in $(seq 1 60); do
  if [ "$(cluster_status)" = "modifying" ]; then
    if ! MODIFYING_MODEL="$(aws cloudcontrol get-resource --type-name AWS::ElastiCache::ReplicationGroup --identifier "${CLUSTER_RG_ID}" \
      --region "${REGION}" --query 'ResourceDescription.Properties' --output text | jq -c 'keys')"; then
      echo "FAIL: #9606 premise: Cloud Control could not read ${CLUSTER_RG_ID} while it is modifying" >&2
      exit 1
    fi
    lacks_description && break
  fi
  sleep 2
done
echo "    Cloud Control returns ${MODIFYING_MODEL} while modifying"
if ! lacks_description; then
  echo "FAIL: #9606 premise: no read of ${CLUSTER_RG_ID} while modifying lacked ReplicationGroupDescription" >&2
  exit 1
fi
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json > "${DEPLOY_LOG}"
DRIFT_RC=$?
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --accept --yes > "${DEPLOY_LOG}.accept" 2>&1
ACCEPT_RC=$?
set -e
MODIFYING_AFTER="$(cluster_status)"
if [ "${MODIFYING_AFTER}" != "modifying" ]; then
  echo "FAIL: #9606 premise: ${CLUSTER_RG_ID} is '${MODIFYING_AFTER}' after the two drift runs, so they may not have read it while modifying" >&2
  exit 1
fi
if [ "$(cluster_row notCompared "${DEPLOY_LOG}")" != "incompleteRead" ] || [ "$(cluster_row drifted "${DEPLOY_LOG}")" != "none" ]; then
  echo "FAIL: #9606: drift (exit ${DRIFT_RC}) did not report ClusterRedis as an incomplete read (pre-fix: every property removed)" >&2
  cat "${DEPLOY_LOG}" >&2
  exit 1
fi
if [ "${ACCEPT_RC}" -ne 0 ] || [ "$(cluster_record)" != "${RECORD_BEFORE}" ]; then
  echo "FAIL: #9606: drift --accept during the modification exited ${ACCEPT_RC}, or changed the record of ClusterRedis" >&2
  cat "${DEPLOY_LOG}.accept" >&2
  exit 1
fi
CLUSTER_SETTLED=""
for _ in $(seq 1 120); do
  CLUSTER_SETTLED="$(cluster_status)"
  [ "${CLUSTER_SETTLED}" = "available" ] && break
  sleep 15
done
if [ "${CLUSTER_SETTLED}" != "available" ]; then
  echo "FAIL: #9606: ${CLUSTER_RG_ID} is still '${CLUSTER_SETTLED}' 30 minutes after the replica was added" >&2
  exit 1
fi
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json > "${DEPLOY_LOG}"
DRIFT_RC=$?
set -e
# The added replica may be drift (1); any other resource may leave the report partial (2).
CLUSTER_COMPARED="$(jq -r '[.. | objects | (.clean, .drifted) | arrays | .[] | select(.logicalId == "ClusterRedis")] | length' "${DEPLOY_LOG}")"
case "${DRIFT_RC}" in 0 | 1 | 2) ;; *) CLUSTER_COMPARED="exit ${DRIFT_RC}" ;; esac
if [ "${CLUSTER_COMPARED}" != "1" ] || [ "$(cluster_row notCompared "${DEPLOY_LOG}")" = "incompleteRead" ]; then
  echo "FAIL: #9606: ${CLUSTER_RG_ID} is available, but drift (exit ${DRIFT_RC}) did not compare it (${CLUSTER_COMPARED})" >&2
  cat "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: not compared while modifying, record kept by --accept, compared again once available"

echo "==> Step 2b (#7100): a NumNodeGroups change must be refused before any call (stateful replacement)"
rg_ids() {
  aws elasticache describe-replication-groups --region "${REGION}" \
    --query "ReplicationGroups[?contains(Description, 'cdkd elasticache-rg getatt fixture')].[ReplicationGroupId,Status] | [0]" \
    --output text
}
read -r RG_ID RG_STATUS <<<"$(rg_ids)"
if [ -z "${RG_ID}" ] || [ "${RG_ID}" = "None" ] || [ "${RG_STATUS}" != "available" ]; then
  echo "FAIL: #7100 premise: no available replication group before the NumNodeGroups change (got '${RG_ID}' '${RG_STATUS}')" >&2
  exit 1
fi
set +e
env -u CDKD_TEST_DROP_AUTH_TOKEN CDKD_TEST_RESHARD=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${DEPLOY_LOG}" 2>&1
RESHARD_RC=$?
set -e
if [ "${RESHARD_RC}" -eq 0 ]; then
  echo "FAIL: #7100: the NumNodeGroups change deployed without --force-stateful-recreation (the stateful replacement gate did not refuse)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -qF 'requires replacement (immutable property changed: NumNodeGroups)' "${DEPLOY_LOG}"; then
  echo "FAIL: #7100: the deploy exited ${RESHARD_RC} without planning NumNodeGroups as a replacement (pre-fix: an in-place update)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -qF 'stateful resource' "${DEPLOY_LOG}" \
  || ! grep -qF -- '--force-stateful-recreation' "${DEPLOY_LOG}"; then
  echo "FAIL: #7100: the refusal is not the stateful replacement gate naming --force-stateful-recreation" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
read -r RG_ID2 RG_STATUS2 <<<"$(rg_ids)"
if [ "${RG_ID2}" != "${RG_ID}" ] || [ "${RG_STATUS2}" != "available" ]; then
  echo "FAIL: #7100: the refused deploy touched the replication group (now '${RG_ID2}' '${RG_STATUS2}', was '${RG_ID}' available)" >&2
  exit 1
fi
echo "    OK: refused before any call; ${RG_ID} untouched"

auth_token_enabled() {
  aws elasticache describe-replication-groups --replication-group-id "${RG_NAME}" \
    --region "${REGION}" --query 'ReplicationGroups[0].[Status,AuthTokenEnabled]' --output text
}
assert_group_kept() { # usage: assert_group_kept <step label>
  local status enabled
  read -r status enabled <<<"$(auth_token_enabled)"
  if [ "${status}" != "available" ] || [ "${enabled}" != "True" ]; then
    echo "FAIL: #8116 $1: ${RG_NAME} is '${status}' with AuthTokenEnabled '${enabled}' (want available, True)" >&2
    exit 1
  fi
  read -r RG_ID3 _ <<<"$(rg_ids)"
  if [ "${RG_ID3}" != "${RG_NAME}" ]; then
    echo "FAIL: #8116 $1: the fixture's replication group is now '${RG_ID3}', not ${RG_NAME}" >&2
    exit 1
  fi
}
assert_group_kept "premise"

echo "==> Step 2c (#8116): an AuthToken removal plans a stateful replacement, refused before any call"
set +e
env -u CDKD_TEST_RESHARD CDKD_TEST_DROP_AUTH_TOKEN=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${DEPLOY_LOG}" 2>&1
DROP_RC=$?
set -e
if [ "${DROP_RC}" -eq 0 ]; then
  echo "FAIL: #8116: the AuthToken removal deployed (pre-fix: planned in place, AWS keeps the token)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -qF 'requires replacement (immutable property changed: AuthToken)' "${DEPLOY_LOG}" \
  || ! grep -qF -- '--force-stateful-recreation' "${DEPLOY_LOG}"; then
  echo "FAIL: #8116: the deploy exited ${DROP_RC} without the stateful replacement refusal naming AuthToken" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
assert_group_kept "Step 2c"
echo "    OK: refused before any call; ${RG_NAME} keeps its token"

echo "==> Step 2d (#8116): with --force-stateful-recreation, the named group's replacement is refused as CloudFormation fails it"
set +e
env -u CDKD_TEST_RESHARD CDKD_TEST_DROP_AUTH_TOKEN=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes > "${DEPLOY_LOG}" 2>&1
NAMED_RC=$?
set -e
if [ "${NAMED_RC}" -eq 0 ]; then
  echo "FAIL: #8116: the named group's AuthToken removal deployed (CloudFormation fails it)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -qF 'requires replacement, but the create-first attempt collided with the existing resource' "${DEPLOY_LOG}" \
  || ! grep -qF -- '--replace' "${DEPLOY_LOG}"; then
  echo "FAIL: #8116/#8124: the deploy exited ${NAMED_RC} without the proven-holder collision refusal naming --replace" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if grep -qF 'cdkd has no name property to compare' "${DEPLOY_LOG}" \
  || grep -qF 'would refuse the same way' "${DEPLOY_LOG}"; then
  echo "FAIL: #8124: the replication group's holder is still unproven (pre-fix: no name key for ReplicationGroupId)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
assert_group_kept "Step 2d"
echo "    OK: named replacement refused, nothing deleted; ${RG_NAME} keeps its token"

echo "==> Step 2e (#8124): with --replace, the named group is deleted first and re-created under its own id"
set +e
env -u CDKD_TEST_RESHARD CDKD_TEST_DROP_AUTH_TOKEN=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --replace \
  --yes > "${DEPLOY_LOG}" 2>&1
REPLACE_RC=$?
set -e
if [ "${REPLACE_RC}" -ne 0 ]; then
  echo "FAIL: #8124: --replace exited ${REPLACE_RC} on the named group's replacement (pre-fix: its holder was unproven)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
read -r status enabled <<<"$(auth_token_enabled)"
if [ "${status}" != "available" ] || [ "${enabled}" != "False" ]; then
  echo "FAIL: #8124: after --replace ${RG_NAME} is '${status}' with AuthTokenEnabled '${enabled}' (want available, False: the re-created group has no token)" >&2
  exit 1
fi
read -r RG_ID4 _ <<<"$(rg_ids)"
if [ "${RG_ID4}" != "${RG_NAME}" ]; then
  echo "FAIL: #8124: the re-created group is '${RG_ID4}', not ${RG_NAME}" >&2
  exit 1
fi
echo "    OK: ${RG_NAME} replaced under its own id with --replace, now without a token"

echo "==> Step 3: destroy"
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

echo "==> Step 4: assert 0 orphans"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "SSM parameter ${ADDR_PARAM} still exists after destroy" aws ssm get-parameter --name "${ADDR_PARAM}" --region "${REGION}"
# A deleted secret still describes, with a DeletedDate; only one without it is a leak.
if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
  SECRET_DELETED_DATE="GONE"
elif ! SECRET_DELETED_DATE="$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
    --region "${REGION}" --query 'DeletedDate' --output text 2>&1)"; then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${SECRET_DELETED_DATE}" \
    && SECRET_DELETED_DATE="GONE" \
    || { echo "FAIL: describe-secret requery undetermined: ${SECRET_DELETED_DATE}" >&2; exit 1; }
fi
if [ -z "${SECRET_DELETED_DATE}" ] || [ "${SECRET_DELETED_DATE}" = "None" ]; then
  echo "FAIL: secret ${SECRET_NAME} still live (no DeletedDate) after destroy" >&2
  exit 1
fi
echo "    OK: secret deleted (state: ${SECRET_DELETED_DATE})"
if [ "${SECRET_DELETED_DATE}" != "GONE" ]; then
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 \
    || echo "    NOTE: force-delete of ${SECRET_NAME} refused (a deletion already in progress); the next run's pre-flight retries it"
fi
RG_LEFT=$(aws elasticache describe-replication-groups --region "${REGION}" \
  --query "ReplicationGroups[?contains(Description, 'cdkd elasticache-rg getatt fixture') || contains(Description, 'cdkd ecrg-getatt cluster-mode group')] | length(@)" \
  --output text)
if [ "${RG_LEFT}" != "0" ]; then
  echo "FAIL: ${RG_LEFT} ElastiCache ReplicationGroup(s) still exist after destroy (orphan)" >&2
  exit 1
fi
echo "    OK: 0 orphans (state + SSM params + ReplicationGroup all gone)"

trap - EXIT INT TERM
rm -f "${DEPLOY_LOG}" 2>/dev/null || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "elasticache-replicationgroup-getatt state teardown"

echo ""
echo "==> elasticache-replicationgroup-getatt test passed: GetAtt PrimaryEndPoint resolved to the real endpoint, AuthToken removal refused as CloudFormation does (#8116), clean destroy 0 orphans"
