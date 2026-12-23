#!/usr/bin/env bash
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdDocdbNeptuneExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/docdb-neptune"
CLI="node ${REPO_ROOT}/dist/cli.js"

. "${REPO_ROOT}/tests/integration/s3-versions.sh"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

TIMEOUT_OVERRIDES=(
  --resource-timeout AWS::DocDB::DBCluster=20m
  --resource-timeout AWS::DocDB::DBInstance=25m
  --resource-timeout AWS::Neptune::DBCluster=20m
  --resource-timeout AWS::Neptune::DBInstance=25m
)

DOCDB_CLUSTER_ID=""
NEPTUNE_CLUSTER_ID=""
OOB_DOCDB_INSTANCE_ID=""
STATE_8510_ORIG=""
STATE_8510_EDIT=""
OOB_NEPTUNE_INSTANCE_ID=""
DESTROY_3G_LOG=""
EVENT_KEYS_3G=""
EVENTS_3G=""
REMOVAL_3C_LOG=""
UPDATE_2762_LOG=""
RUN_START="$(date -u +%Y-%m-%dT%H:%M:%S)"

# Filtered on ClusterCreateTime, not SnapshotCreateTime, which a `creating` snapshot may lack.
this_run_cluster_snapshots() { # usage: this_run_cluster_snapshots <docdb|neptune> <cluster id>
  local out
  out=$(aws "$1" describe-db-cluster-snapshots --db-cluster-identifier "$2" \
    --snapshot-type manual --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r --arg start "${RUN_START}" '
    .DBClusterSnapshots
    | if all(.[]; (.ClusterCreateTime // "") | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(\\+00:00|Z)$"))
      then .[] | select(.ClusterCreateTime[0:19] >= $start) | .DBClusterSnapshotIdentifier
      else error("unreadable ClusterCreateTime") end'
}

delete_cluster_snapshot() { # usage: delete_cluster_snapshot <docdb|neptune> <snapshot id>
  local status err i
  # Keep stderr out of `status`: a CLI warning on a successful read would match no arm below.
  err="$(mktemp)" || return 1
  for i in $(seq 1 60); do
    if ! status=$(aws "$1" describe-db-cluster-snapshots --db-cluster-snapshot-identifier "$2" \
      --region "${REGION}" --query 'DBClusterSnapshots[0].Status' --output text 2>"${err}"); then
      if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' "${err}"; then
        rm -f "${err}"
        return 0
      fi
      echo "[verify] WARN: could not read snapshot ${2}: $(cat "${err}")" >&2
      rm -f "${err}"
      return 1
    fi
    case "${status}" in
      deleting)
        rm -f "${err}"
        return 0
        ;;
      available | failed) break ;;
    esac
    if [ "${i}" -lt 60 ]; then
      sleep 10
    fi
  done
  rm -f "${err}"
  aws "$1" delete-db-cluster-snapshot --db-cluster-snapshot-identifier "$2" \
    --region "${REGION}" >/dev/null
}

delete_this_run_snapshots() {
  local pair svc id snaps snap failed=0
  for pair in "docdb ${DOCDB_CLUSTER_ID}" "neptune ${NEPTUNE_CLUSTER_ID}"; do
    svc=${pair%% *}
    id=${pair#* }
    [ -n "${id}" ] || continue
    if ! snaps=$(this_run_cluster_snapshots "${svc}" "${id}"); then
      echo "[verify] WARN: could not list the manual snapshots of ${id}; check for a leftover by hand" >&2
      failed=1
      continue
    fi
    for snap in ${snaps}; do
      if delete_cluster_snapshot "${svc}" "${snap}"; then
        echo "[verify] deleted this run's snapshot ${snap}"
      else
        echo "[verify] WARN: could not delete snapshot ${snap}; delete it by hand" >&2
        failed=1
      fi
    done
  done
  return "${failed}"
}

delete_oob_instance() { # usage: delete_oob_instance <docdb|neptune> <instance id>
  aws "$1" wait db-instance-available --db-instance-identifier "$2" --region "${REGION}" || true
  aws "$1" delete-db-instance --db-instance-identifier "$2" --region "${REGION}" >/dev/null || return 1
  aws "$1" wait db-instance-deleted --db-instance-identifier "$2" --region "${REGION}"
}

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi

deployment_event_keys() {
  local listed
  listed="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
    --prefix "${STATE_PREFIX}deployments/" --output json)" || return 1
  printf '%s' "${listed}" | jq -r '.Contents // [] | .[].Key | select(endswith(".jsonl"))' | LC_ALL=C sort
}

restore_state_8510() {
  if [ -n "${STATE_8510_ORIG}" ] && [ -s "${STATE_8510_ORIG}" ]; then
    aws s3 cp "${STATE_8510_ORIG}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null || return 1
  fi
  [ -n "${STATE_8510_ORIG}" ] && rm -f "${STATE_8510_ORIG}"
  [ -n "${STATE_8510_EDIT}" ] && rm -f "${STATE_8510_EDIT}"
  STATE_8510_ORIG=""
  STATE_8510_EDIT=""
}

cleanup() {
  rc=$?
  restore_state_8510 || true
  [ -n "${DESTROY_3G_LOG}" ] && rm -f "${DESTROY_3G_LOG}"
  [ -n "${EVENT_KEYS_3G}" ] && rm -f "${EVENT_KEYS_3G}"
  [ -n "${EVENTS_3G}" ] && rm -f "${EVENTS_3G}"
  [ -n "${REMOVAL_3C_LOG}" ] && rm -f "${REMOVAL_3C_LOG}"
  [ -n "${UPDATE_2762_LOG}" ] && rm -f "${UPDATE_2762_LOG}"
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup destroy"
    # Delete out-of-band members first: their clusters refuse DeleteDBCluster while they exist.
    if [ -n "${OOB_DOCDB_INSTANCE_ID}" ]; then
      delete_oob_instance docdb "${OOB_DOCDB_INSTANCE_ID}" || true
    fi
    if [ -n "${OOB_NEPTUNE_INSTANCE_ID}" ]; then
      delete_oob_instance neptune "${OOB_NEPTUNE_INSTANCE_ID}" || true
    fi
    if [ -n "${DOCDB_CLUSTER_ID}" ]; then
      aws docdb modify-db-cluster \
        --db-cluster-identifier "${DOCDB_CLUSTER_ID}" \
        --region "${REGION}" \
        --no-deletion-protection \
        --apply-immediately >/dev/null 2>&1 || true
    fi
    if [ -n "${NEPTUNE_CLUSTER_ID}" ]; then
      aws neptune modify-db-cluster \
        --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" \
        --region "${REGION}" \
        --no-deletion-protection \
        --apply-immediately >/dev/null 2>&1 || true
    fi
    ${CLI} destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" \
      --force \
      --remove-protection \
      --skip-final-snapshot \
      "${TIMEOUT_OVERRIDES[@]}" || true
    aws kms delete-alias --alias-name "alias/${STACK}-docdb-secret-8510" \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
  delete_this_run_snapshots || true
  # NONCURRENT only: on a failure exit, a live state.json may be the only record of a standing
  # cluster.
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent || true
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy (baseline — #1160 removable fields set non-default)"
${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --verbose \
  "${TIMEOUT_OVERRIDES[@]}"

echo "[verify] step 3: cdkd state list (stack should be present)"
if ! ${CLI} state list --state-bucket "${STATE_BUCKET}" | grep -q "${STACK}"; then
  echo "[verify] FAIL: state was not written after deploy"
  exit 1
fi
echo "[verify] step 3 ok"

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
DOCDB_CLUSTER_ID=$(echo "${STATE}" | jq -r '.resources.DocdbCluster.physicalId // ""')
NEPTUNE_CLUSTER_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Neptune::DBCluster") | .value.physicalId] | first // ""')
if [ -z "${DOCDB_CLUSTER_ID}" ] || [ -z "${NEPTUNE_CLUSTER_ID}" ]; then
  echo "[verify] FAIL: could not resolve cluster identifiers from state (docdb='${DOCDB_CLUSTER_ID}', neptune='${NEPTUNE_CLUSTER_ID}')" >&2
  exit 1
fi
echo "[verify] resolved clusters: docdb=${DOCDB_CLUSTER_ID} neptune=${NEPTUNE_CLUSTER_ID}"
for logical in DocdbCluster NeptuneCluster; do
  policy=$(echo "${STATE}" | jq -r --arg l "${logical}" '.resources[$l].deletionPolicy // "absent"')
  if [ "${policy}" != "Snapshot" ]; then
    echo "[verify] FAIL: issue #5184 premise: ${logical} records DeletionPolicy '${policy}', expected Snapshot" >&2
    exit 1
  fi
done

echo "[verify] step 3b: baseline #1160 / #5004 fields reached AWS"
# jq's `//` treats false as missing: use has() for booleans.
DOCDB_BASE=$(aws docdb describe-db-clusters \
  --db-cluster-identifier "${DOCDB_CLUSTER_ID}" \
  --region "${REGION}" \
  --query 'DBClusters[0]' --output json)
DOCDB_BASE_PROT=$(echo "${DOCDB_BASE}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end')
DOCDB_BASE_RETENTION=$(echo "${DOCDB_BASE}" | jq -r '.BackupRetentionPeriod // "null"')
if [ "${DOCDB_BASE_PROT}" != "true" ] || [ "${DOCDB_BASE_RETENTION}" != "7" ]; then
  echo "[verify] FAIL: DocDB baseline fields not set (DeletionProtection='${DOCDB_BASE_PROT}' expected true, BackupRetentionPeriod='${DOCDB_BASE_RETENTION}' expected 7)" >&2
  exit 1
fi
NEPTUNE_BASE=$(aws neptune describe-db-clusters \
  --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" \
  --region "${REGION}" \
  --query 'DBClusters[0]' --output json)
NEPTUNE_BASE_PROT=$(echo "${NEPTUNE_BASE}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end')
NEPTUNE_BASE_RETENTION=$(echo "${NEPTUNE_BASE}" | jq -r '.BackupRetentionPeriod // "null"')
NEPTUNE_BASE_IAM=$(echo "${NEPTUNE_BASE}" | jq -r 'if has("IAMDatabaseAuthenticationEnabled") then .IAMDatabaseAuthenticationEnabled | tostring else "null" end')
if [ "${NEPTUNE_BASE_PROT}" != "true" ] || [ "${NEPTUNE_BASE_RETENTION}" != "7" ] || [ "${NEPTUNE_BASE_IAM}" != "true" ]; then
  echo "[verify] FAIL: Neptune baseline fields not set (DeletionProtection='${NEPTUNE_BASE_PROT}' expected true, BackupRetentionPeriod='${NEPTUNE_BASE_RETENTION}' expected 7, IAMDatabaseAuthenticationEnabled='${NEPTUNE_BASE_IAM}' expected true)" >&2
  exit 1
fi
NEPTUNE_INSTANCE_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Neptune::DBInstance") | .value.physicalId] | first // ""')
if [ -z "${NEPTUNE_INSTANCE_ID}" ]; then
  echo "[verify] FAIL: could not resolve the Neptune instance identifier from state" >&2
  exit 1
fi
NEPTUNE_BASE_AMVU=$(aws neptune describe-db-instances --db-instance-identifier "${NEPTUNE_INSTANCE_ID}" \
  --region "${REGION}" --query 'DBInstances[0]' --output json \
  | jq -r 'if has("AutoMinorVersionUpgrade") then .AutoMinorVersionUpgrade | tostring else "null" end')
if [ "${NEPTUNE_BASE_AMVU}" != "false" ]; then
  echo "[verify] FAIL: Neptune instance baseline AutoMinorVersionUpgrade='${NEPTUNE_BASE_AMVU}', expected false" >&2
  exit 1
fi
# Assert the route too: Cloud Control also applies these properties, so live values alone prove
# nothing.
assert_neptune_sdk_route() { # usage: assert_neptune_sdk_route <state json>
  local logical route
  for logical in NeptuneCluster NeptuneInstance; do
    route=$(echo "$1" | jq -r --arg l "${logical}" '.resources[$l].provisionedBy // "null"')
    if [ "${route}" != "sdk" ]; then
      echo "[verify] FAIL: #2762: ${logical} is provisionedBy '${route}', want 'sdk' (a property the provider does not handle moved it to Cloud Control)" >&2
      exit 1
    fi
  done
}
neptune_backfill_view() { # usage: neptune_backfill_view <cluster json> <instance json>
  local cluster instance
  cluster=$(echo "$1" | jq -r 'def listed: if length == 0 then "none" else join(",") end;
    [([.AssociatedRoles[]? | ((.RoleArn | split("/") | last) + ":" + .Status)] | listed),
    (.CopyTagsToSnapshot | tostring), ((.EnabledCloudwatchLogsExports // []) | listed), (.NetworkType // "null"),
    ((.ServerlessV2ScalingConfiguration.MinCapacity + 0) | tostring), ((.ServerlessV2ScalingConfiguration.MaxCapacity + 0) | tostring)] | join(" ")') || return 1
  instance=$(echo "$2" | jq -r '.PubliclyAccessible | tostring') || return 1
  echo "${cluster} ${instance}"
}
assert_neptune_sdk_route "${STATE}"
NEPTUNE_ROLE_A=$(echo "${STATE}" | jq -r '.resources.NeptuneRoleA.physicalId // ""')
NEPTUNE_ROLE_B=$(echo "${STATE}" | jq -r '.resources.NeptuneRoleB.physicalId // ""')
if [ -z "${NEPTUNE_ROLE_A}" ] || [ -z "${NEPTUNE_ROLE_B}" ]; then
  echo "[verify] FAIL: #2762: could not resolve the Neptune roles from state (a='${NEPTUNE_ROLE_A}', b='${NEPTUNE_ROLE_B}')" >&2
  exit 1
fi
NEPTUNE_BASE_INST=$(aws neptune describe-db-instances --db-instance-identifier "${NEPTUNE_INSTANCE_ID}" \
  --region "${REGION}" --query 'DBInstances[0]' --output json)
NEPTUNE_2762_BASE=$(neptune_backfill_view "${NEPTUNE_BASE}" "${NEPTUNE_BASE_INST}")
NEPTUNE_2762_WANT="${NEPTUNE_ROLE_A}:ACTIVE true audit IPV4 1 8 true"
if [ "${NEPTUNE_2762_BASE}" != "${NEPTUNE_2762_WANT}" ]; then
  echo "[verify] FAIL: #2762: the live Neptune values after the create read '${NEPTUNE_2762_BASE}', want '${NEPTUNE_2762_WANT}'" >&2
  exit 1
fi
# Subset check: AWS may report more zones than declared.
NEPTUNE_AZ_MISSING=$(jq -nr --argjson state "${STATE}" --argjson live "${NEPTUNE_BASE}" \
  '($state.resources.NeptuneCluster.properties.AvailabilityZones // ["<none recorded>"]) - $live.AvailabilityZones | join(",")')
if [ -n "${NEPTUNE_AZ_MISSING}" ]; then
  echo "[verify] FAIL: #2762: the live cluster does not report the recorded AvailabilityZones '${NEPTUNE_AZ_MISSING}'" >&2
  exit 1
fi
echo "[verify] step 3b ok: the backfilled Neptune properties read back, and both resources are on the SDK route (#2762)"
DOCDB_BASE_PORT=$(echo "${DOCDB_BASE}" | jq -r '.Port // "null"')
NEPTUNE_BASE_PORT=$(echo "${NEPTUNE_BASE}" | jq -r '.Port // "null"')
if [ "${DOCDB_BASE_PORT}" != "27018" ] || [ "${NEPTUNE_BASE_PORT}" != "8183" ]; then
  echo "[verify] FAIL: #1160 premise: baseline cluster ports are docdb='${DOCDB_BASE_PORT}' (expected 27018), neptune='${NEPTUNE_BASE_PORT}' (expected 8183)" >&2
  exit 1
fi
NEPTUNE_CLUSTER_PG=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Neptune::DBClusterParameterGroup") | .value.physicalId] | first // ""')
NEPTUNE_INSTANCE_PG=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Neptune::DBParameterGroup") | .value.physicalId] | first // ""')
if [ -z "${NEPTUNE_CLUSTER_PG}" ] || [ -z "${NEPTUNE_INSTANCE_PG}" ]; then
  echo "[verify] FAIL: #5544: could not resolve the Neptune parameter groups from state (cluster='${NEPTUNE_CLUSTER_PG}', instance='${NEPTUNE_INSTANCE_PG}')" >&2
  exit 1
fi
# Neptune stores and returns parameter group names lower-cased.
NEPTUNE_CLUSTER_PG=$(printf '%s' "${NEPTUNE_CLUSTER_PG}" | tr '[:upper:]' '[:lower:]')
NEPTUNE_INSTANCE_PG=$(printf '%s' "${NEPTUNE_INSTANCE_PG}" | tr '[:upper:]' '[:lower:]')
NEPTUNE_BASE_KEPT=$(echo "${NEPTUNE_BASE}" | jq -r '[.EngineVersion, .PreferredBackupWindow, .DBClusterParameterGroup] | map(. // "null") | join(" ")')
NEPTUNE_BASE_INST_PG=$(aws neptune describe-db-instances --db-instance-identifier "${NEPTUNE_INSTANCE_ID}" \
  --region "${REGION}" --query 'DBInstances[0]' --output json \
  | jq -r '[.DBParameterGroups[]?.DBParameterGroupName] | join(",")')
if [ "${NEPTUNE_BASE_KEPT}" != "1.4.7.0 03:00-03:30 ${NEPTUNE_CLUSTER_PG}" ] || [ "${NEPTUNE_BASE_INST_PG}" != "${NEPTUNE_INSTANCE_PG}" ]; then
  echo "[verify] FAIL: #5544 premise: Neptune baseline engine / backup window / cluster parameter group are '${NEPTUNE_BASE_KEPT}' (expected '1.4.7.0 03:00-03:30 ${NEPTUNE_CLUSTER_PG}'), instance parameter groups '${NEPTUNE_BASE_INST_PG}' (expected '${NEPTUNE_INSTANCE_PG}')" >&2
  exit 1
fi
echo "[verify] step 3b ok: baseline non-default fields live on both clusters and the Neptune instance"

cluster_sgs() {
  local out
  out=$(aws "$1" describe-db-clusters --db-cluster-identifier "$2" --region "${REGION}" \
    --query 'DBClusters[0].VpcSecurityGroups' --output json) || return 1
  echo "${out}" | jq -r '[(. // [])[] | "\(.VpcSecurityGroupId):\(.Status)"] | sort | join(" ")'
}
CUSTOM_SG_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup" and (.key | test("^Sg"))) | .value.physicalId] | first // ""')
VPC_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::VPC" and (.key | test("^Vpc"))) | .value.physicalId] | first // ""')
DEFAULT_SG_ID=""
if [ -n "${VPC_ID}" ]; then
  DEFAULT_SG_ID=$(aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=vpc-id,Values=${VPC_ID}" "Name=group-name,Values=default" \
    --query 'SecurityGroups[0].GroupId' --output text)
fi
case "${CUSTOM_SG_ID}" in sg-?*) ;; *) echo "[verify] FAIL: could not resolve the stack's Sg id from state (got '${CUSTOM_SG_ID}')" >&2; exit 1 ;; esac
# `--output text` prints `None` for an empty match, so match the id shape.
case "${DEFAULT_SG_ID}" in sg-?*) ;; *) echo "[verify] FAIL: could not resolve the default security group of VPC '${VPC_ID}' (got '${DEFAULT_SG_ID}')" >&2; exit 1 ;; esac
if [ "${CUSTOM_SG_ID}" = "${DEFAULT_SG_ID}" ]; then
  echo "[verify] FAIL: #1160 premise: the stack's Sg is the VPC default group, so the removal arm could not tell the two apart" >&2
  exit 1
fi
DOCDB_BASE_SGS=$(cluster_sgs docdb "${DOCDB_CLUSTER_ID}")
NEPTUNE_BASE_SGS=$(cluster_sgs neptune "${NEPTUNE_CLUSTER_ID}")
if [ "${DOCDB_BASE_SGS}" != "${CUSTOM_SG_ID}:active" ] || [ "${NEPTUNE_BASE_SGS}" != "${CUSTOM_SG_ID}:active" ]; then
  echo "[verify] FAIL: #1160 premise: both clusters must start on Sg only (want '${CUSTOM_SG_ID}:active'; docdb='${DOCDB_BASE_SGS}', neptune='${NEPTUNE_BASE_SGS}')" >&2
  exit 1
fi
echo "[verify] step 3b ok: both clusters on Sg ${CUSTOM_SG_ID}, not the VPC default ${DEFAULT_SG_ID} (#1160 premise)"

check_endpoints() { # usage: check_endpoints <step label>
  local state docdb_cluster neptune_cluster docdb_instance_id neptune_instance_id
  local docdb_instance_endpoint neptune_instance_endpoint
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  docdb_instance_id=$(echo "${state}" | jq -r '.resources.DocdbInstance.physicalId // ""') || return 1
  neptune_instance_id=$(echo "${state}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Neptune::DBInstance") | .value.physicalId] | first // ""') || return 1
  if [ -z "${docdb_instance_id}" ] || [ -z "${neptune_instance_id}" ]; then
    echo "[verify] FAIL: could not resolve instance identifiers from state (docdb='${docdb_instance_id}', neptune='${neptune_instance_id}')" >&2
    return 1
  fi
  docdb_cluster=$(aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_CLUSTER_ID}" \
    --region "${REGION}" --query 'DBClusters[0]' --output json) || return 1
  neptune_cluster=$(aws neptune describe-db-clusters --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" \
    --region "${REGION}" --query 'DBClusters[0]' --output json) || return 1
  docdb_instance_endpoint=$(aws docdb describe-db-instances --db-instance-identifier "${docdb_instance_id}" \
    --region "${REGION}" --query 'DBInstances[0].Endpoint.Address' --output text) || return 1
  neptune_instance_endpoint=$(aws neptune describe-db-instances --db-instance-identifier "${neptune_instance_id}" \
    --region "${REGION}" --query 'DBInstances[0].Endpoint.Address' --output text) || return 1
  ENDPOINT_FAILED=0
  check_param "${state}" DocdbClusterEndpointParam "$(echo "${docdb_cluster}" | jq -r '.Endpoint')" || return 1
  check_param "${state}" DocdbClusterPortParam "$(echo "${docdb_cluster}" | jq -r '.Port')" || return 1
  check_param "${state}" DocdbClusterReadEndpointParam "$(echo "${docdb_cluster}" | jq -r '.ReaderEndpoint')" || return 1
  check_param "${state}" DocdbInstanceEndpointParam "${docdb_instance_endpoint}" || return 1
  check_param "${state}" NeptuneClusterEndpointParam "$(echo "${neptune_cluster}" | jq -r '.Endpoint')" || return 1
  check_param "${state}" NeptuneClusterPortParam "$(echo "${neptune_cluster}" | jq -r '.Port')" || return 1
  check_param "${state}" NeptuneClusterReadEndpointParam "$(echo "${neptune_cluster}" | jq -r '.ReaderEndpoint')" || return 1
  check_param "${state}" NeptuneInstanceEndpointParam "${neptune_instance_endpoint}" || return 1
  [ "${ENDPOINT_FAILED}" = 0 ] || return 1
  echo "[verify] $1 ok: all eight endpoint attributes resolved to AWS's values"
}
check_param() { # usage: check_param <state json> <logical id> <expected value>
  local name got
  name=$(echo "$1" | jq -r --arg l "$2" '.resources[$l].physicalId // ""') || return 1
  if [ -z "${name}" ]; then
    echo "[verify] FAIL: $2 has no state record" >&2
    ENDPOINT_FAILED=1
    return 0
  fi
  got=$(aws ssm get-parameter --name "${name}" --region "${REGION}" --query Parameter.Value --output text) || return 1
  if [ "${got}" != "$3" ]; then
    echo "[verify] FAIL: $2 holds '${got}', want '$3'" >&2
    ENDPOINT_FAILED=1
  fi
}

echo "[verify] step 3e: endpoint Fn::GetAtt values reached their consumers (issue #3650)"
check_endpoints "step 3e"

DOCDB_SG_NAME=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.DocdbSubnetGroup.physicalId // ""')
if [ -z "${DOCDB_SG_NAME}" ]; then
  echo "[verify] FAIL: DocdbSubnetGroup has no physicalId in state before step 3c" >&2
  exit 1
fi
DOCDB_SG_DESC=$(aws docdb describe-db-subnet-groups --db-subnet-group-name "${DOCDB_SG_NAME}" \
  --region "${REGION}" --query 'DBSubnetGroups[0].DBSubnetGroupDescription' --output text)
if [ "${DOCDB_SG_DESC}" != "cdkd integ docdb subnet group" ]; then
  echo "[verify] FAIL: DocDB subnet group ${DOCDB_SG_NAME} description is '${DOCDB_SG_DESC}' after create, expected 'cdkd integ docdb subnet group'" >&2
  exit 1
fi

neptune_view_now() {
  local cluster instance
  cluster=$(aws neptune describe-db-clusters --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" \
    --region "${REGION}" --query 'DBClusters[0]' --output json) || return 1
  instance=$(aws neptune describe-db-instances --db-instance-identifier "${NEPTUNE_INSTANCE_ID}" \
    --region "${REGION}" --query 'DBInstances[0]' --output json) || return 1
  neptune_backfill_view "${cluster}" "${instance}"
}
assert_neptune_view() { # usage: assert_neptune_view <want> <step label>
  local now="" i
  for i in $(seq 1 8); do
    now=$(neptune_view_now) || return 1
    [ "${now}" = "$1" ] && return 0
    [ "${i}" -lt 8 ] && sleep 15
  done
  echo "[verify] FAIL: #2762: $2: the live Neptune values read '${now}', want '$1'" >&2
  exit 1
}
neptune_cluster_available() {
  local status i
  for i in $(seq 1 40); do
    status=$(aws neptune describe-db-clusters --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" \
      --region "${REGION}" --query 'DBClusters[0].Status' --output text) || return 1
    [ "${status}" = "available" ] && return 0
    [ "${i}" -lt 40 ] && sleep 15
  done
  echo "[verify] FAIL: #2762: the Neptune cluster is '${status}', want available" >&2
  exit 1
}
# A cluster that read `available` can start an earlier change and refuse the call, so retry.
modify_neptune_log_exports() { # usage: modify_neptune_log_exports <config json>
  local err i
  for i in $(seq 1 20); do
    neptune_cluster_available
    if err=$(aws neptune modify-db-cluster --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" --region "${REGION}" \
      --cloudwatch-logs-export-configuration "$1" --apply-immediately 2>&1 >/dev/null); then
      return 0
    fi
    case "${err}" in
      *InvalidDBClusterState*) ;;
      *)
        echo "[verify] FAIL: #2762: modify-db-cluster refused: ${err}" >&2
        exit 1
        ;;
    esac
    [ "${i}" -lt 20 ] && sleep 15
  done
  echo "[verify] FAIL: #2762: the Neptune cluster kept refusing the log-export change: ${err}" >&2
  exit 1
}
neptune_log_types() {
  aws neptune describe-db-clusters --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" --region "${REGION}" \
    --query 'DBClusters[0].EnabledCloudwatchLogsExports' --output json | jq -r '(. // []) | sort | join(",")'
}
wait_neptune_log_types() { # usage: wait_neptune_log_types <want>
  local now="" i
  for i in $(seq 1 40); do
    now=$(neptune_log_types) || return 1
    [ "${now}" = "$1" ] && return 0
    [ "${i}" -lt 40 ] && sleep 15
  done
  echo "[verify] FAIL: #2762: the Neptune log types read '${now}', want '$1'" >&2
  exit 1
}
DOCDB_INSTANCE_ID=$(echo "${STATE}" | jq -r '.resources.DocdbInstance.physicalId // ""')
DOCDB_MANAGED_ID=$(echo "${STATE}" | jq -r '.resources.DocdbManagedCluster.physicalId // ""')
DOCDB_MANAGED_INSTANCE_ID=$(echo "${STATE}" | jq -r '.resources.DocdbManagedInstance.physicalId // ""')
DOCDB_SECRET_KEY_ARN=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.key | startswith("DocdbSecretKey")) | .value.attributes.Arn] | first // ""')
if [ -z "${DOCDB_INSTANCE_ID}" ] || [ -z "${DOCDB_MANAGED_ID}" ] || [ -z "${DOCDB_MANAGED_INSTANCE_ID}" ] || [ -z "${DOCDB_SECRET_KEY_ARN}" ]; then
  echo "[verify] FAIL: #2762: could not resolve the DocDB resources from state (instance='${DOCDB_INSTANCE_ID}', managed='${DOCDB_MANAGED_ID}', managed instance='${DOCDB_MANAGED_INSTANCE_ID}', key='${DOCDB_SECRET_KEY_ARN}')" >&2
  exit 1
fi
# AWS reports no StorageType for `standard`.
docdb_view() {
  local cluster instance
  cluster=$(aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_CLUSTER_ID}" --region "${REGION}" \
    --query 'DBClusters[0]' --output json | jq -r '[(.CopyTagsToSnapshot // false | tostring),
    ((.EnabledCloudwatchLogsExports // []) | sort | join(",")), (.NetworkType // "null"), (.StorageType // "standard"),
    ((.ServerlessV2ScalingConfiguration.MinCapacity + 0) | tostring), ((.ServerlessV2ScalingConfiguration.MaxCapacity + 0) | tostring)] | join(" ")') || return 1
  instance=$(aws docdb describe-db-instances --db-instance-identifier "${DOCDB_INSTANCE_ID}" --region "${REGION}" \
    --query 'DBInstances[0]' --output json | jq -r '[.CACertificateIdentifier, (.PerformanceInsightsEnabled // false | tostring)] | join(" ")') || return 1
  echo "${cluster} ${instance}"
}
assert_docdb_view() { # usage: assert_docdb_view <want> <when>
  local now="" i
  for i in $(seq 1 40); do
    now=$(docdb_view) || return 1
    [ "${now}" = "$1" ] && return 0
    [ "${i}" -lt 40 ] && sleep 15
  done
  echo "[verify] FAIL: #2762: the live DocDB values $2 read '${now}', want '$1'" >&2
  exit 1
}
docdb_managed_view() {
  local cluster instance
  cluster=$(aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_MANAGED_ID}" --region "${REGION}" \
    --query 'DBClusters[0]' --output json | jq -r '[(.CopyTagsToSnapshot // false | tostring), (.StorageType // "standard"), (.NetworkType // "null")] | join(" ")') || return 1
  instance=$(aws docdb describe-db-instances --db-instance-identifier "${DOCDB_MANAGED_INSTANCE_ID}" --region "${REGION}" \
    --query 'DBInstances[0]' --output json | jq -r '.PerformanceInsightsEnabled // false | tostring') || return 1
  echo "${cluster} ${instance}"
}
assert_docdb_managed_view() { # usage: assert_docdb_managed_view <when>
  local now
  now=$(docdb_managed_view) || exit 1
  if [ "${now}" != "true iopt1 DUAL true" ]; then
    echo "[verify] FAIL: #2762: the managed DocDB pair $1 reads '${now}', want 'true iopt1 DUAL true'" >&2
    exit 1
  fi
}
docdb_settled() {
  local cluster managed instance managed_instance i
  for i in $(seq 1 60); do
    cluster=$(aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_CLUSTER_ID}" --region "${REGION}" --query 'DBClusters[0].Status' --output text) || return 1
    managed=$(aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_MANAGED_ID}" --region "${REGION}" --query 'DBClusters[0].Status' --output text) || return 1
    instance=$(aws docdb describe-db-instances --db-instance-identifier "${DOCDB_INSTANCE_ID}" --region "${REGION}" --query 'DBInstances[0].DBInstanceStatus' --output text) || return 1
    managed_instance=$(aws docdb describe-db-instances --db-instance-identifier "${DOCDB_MANAGED_INSTANCE_ID}" --region "${REGION}" --query 'DBInstances[0].DBInstanceStatus' --output text) || return 1
    [ "${cluster}/${managed}/${instance}/${managed_instance}" = "available/available/available/available" ] && return 0
    [ "${i}" -lt 60 ] && sleep 15
  done
  echo "[verify] FAIL: #2762: the DocDB resources read '${cluster}/${managed}/${instance}/${managed_instance}', want all available" >&2
  exit 1
}
docdb_secret_version_count() {
  local arn
  arn=$(aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_MANAGED_ID}" --region "${REGION}" \
    --query 'DBClusters[0].MasterUserSecret.SecretArn' --output text) || return 1
  aws secretsmanager list-secret-version-ids --secret-id "${arn}" --include-deprecated --region "${REGION}" \
    --output json | jq '.Versions | length'
}

# Read the managed secret's metadata only, never its value.
docdb_secret_view() {
  local cluster arn current
  cluster=$(aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_MANAGED_ID}" --region "${REGION}" \
    --query 'DBClusters[0].MasterUserSecret' --output json) || return 1
  arn=$(echo "${cluster}" | jq -r '.SecretArn // ""')
  [ -n "${arn}" ] || { echo "none none none"; return 0; }
  current=$(aws secretsmanager describe-secret --secret-id "${arn}" --region "${REGION}" --output json \
    | jq -r '[.VersionIdsToStages | to_entries[] | select(.value | index("AWSCURRENT")) | .key] | first // "none"') || return 1
  echo "${current} $(echo "${cluster}" | jq -r '.SecretStatus // "none"') $(echo "${cluster}" | jq -r '.KmsKeyId // "none"')"
}
assert_docdb_view "false audit IPV4 standard 0.5 2 rds-ca-rsa4096-g1 false" "after the create"
assert_docdb_managed_view "after the create"
# Subset, not equality: DocumentDB may report more zones than declared.
echo "[verify] DocDB live AvailabilityZones: $(echo "${DOCDB_BASE}" | jq -c '.AvailabilityZones')"
DOCDB_AZ_MISSING=$(jq -nr --argjson state "${STATE}" --argjson live "${DOCDB_BASE}" \
  '($state.resources.DocdbCluster.properties.AvailabilityZones // ["<none recorded>"]) - $live.AvailabilityZones | join(",")')
if [ -n "${DOCDB_AZ_MISSING}" ]; then
  echo "[verify] FAIL: #2762: the declared DocDB AvailabilityZones are not live: '${DOCDB_AZ_MISSING}'" >&2
  exit 1
fi
DOCDB_SECRET_BASE=$(docdb_secret_view) || exit 1
read -r DOCDB_SECRET_VERSION _ DOCDB_SECRET_KMS <<<"${DOCDB_SECRET_BASE}"
# AWS may spell the KMS key as an ARN or a bare id: compare the id.
if [ "${DOCDB_SECRET_VERSION}" = "none" ] || [ "${DOCDB_SECRET_KMS##*/}" != "${DOCDB_SECRET_KEY_ARN##*/}" ]; then
  echo "[verify] FAIL: #2762: the managed password's secret is not under the declared key (version '${DOCDB_SECRET_VERSION}', key '${DOCDB_SECRET_KMS}', want '${DOCDB_SECRET_KEY_ARN}')" >&2
  exit 1
fi
echo "[verify] step 3b: the DocDB #2762 properties reached AWS on the create"

echo "[verify] step 3b2: CDKD_TEST_BACKFILL_UPDATE=true redeploy (#2762)"
UPDATE_2762_LOG="$(mktemp)"
if ! CDKD_TEST_BACKFILL_UPDATE=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --verbose \
  "${TIMEOUT_OVERRIDES[@]}" 2>&1 | tee "${UPDATE_2762_LOG}"; then
  echo "[verify] FAIL: step 3b2 update redeploy failed" >&2
  exit 1
fi
UPDATE_2762_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${UPDATE_2762_LOG}")"
rm -f "${UPDATE_2762_LOG}"
UPDATE_2762_LOG=""
assert_neptune_sdk_route "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
assert_neptune_view "${NEPTUNE_ROLE_B}:ACTIVE true slowquery IPV4 1 16 true" "after the update redeploy"
drift_2762_paths() { # prints the backfilled paths cdkd drift reports, comma-joined
  local json logical seen
  json=$(${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json || true)
  # A failed read lands in `notCompared` and a crashed drift prints nothing; neither may pass as
  # "no drift".
  for logical in NeptuneCluster NeptuneInstance; do
    seen=$(echo "${json}" | jq -r --arg l "${logical}" '[.[] | ((.clean // []) + (.drifted // []))[] | select(.logicalId == $l)] | length > 0' || echo false)
    if [ "${seen}" != "true" ]; then
      echo "[verify] FAIL: #2762: cdkd drift did not compare ${logical}: ${json}" >&2
      return 1
    fi
  done
  echo "${json}" | jq -r '[.[].drifted[] | select(.logicalId == "NeptuneCluster" or .logicalId == "NeptuneInstance")
    | .changes[]?.path | select(test("^(AssociatedRoles|AvailabilityZones|CopyTagsToSnapshot|EnableCloudwatchLogsExports|NetworkType|ServerlessScalingConfiguration|PubliclyAccessible|AllowMajorVersionUpgrade)"))] | join(",")'
}
DRIFT_2762=$(drift_2762_paths) || exit 1
if [ -n "${DRIFT_2762}" ]; then
  echo "[verify] FAIL: #2762: cdkd drift reports the backfilled properties right after a deploy: '${DRIFT_2762}'" >&2
  exit 1
fi
modify_neptune_log_exports '{"EnableLogTypes":["audit"]}'
wait_neptune_log_types "audit,slowquery"
DRIFT_2762=$(drift_2762_paths) || exit 1
case "${DRIFT_2762}" in
  *EnableCloudwatchLogsExports*) ;;
  *)
    echo "[verify] FAIL: #2762: an out-of-band log type did not read as drifted (paths '${DRIFT_2762}')" >&2
    exit 1
    ;;
esac
modify_neptune_log_exports '{"DisableLogTypes":["audit"]}'
wait_neptune_log_types "slowquery"
neptune_cluster_available
assert_docdb_view "true audit,profiler IPV4 iopt1 1 4 rds-ca-rsa2048-g1 true" "after the update redeploy"
DOCDB_ROTATED=""
for i in $(seq 1 40); do
  DOCDB_SECRET_NOW=$(docdb_secret_view) || exit 1
  read -r DOCDB_ROTATED DOCDB_SECRET_STATUS _ <<<"${DOCDB_SECRET_NOW}"
  [ "${DOCDB_ROTATED}" != "${DOCDB_SECRET_VERSION}" ] && [ "${DOCDB_SECRET_STATUS}" = "active" ] && break
  DOCDB_ROTATED=""
  [ "${i}" -lt 40 ] && sleep 15
done
if [ -z "${DOCDB_ROTATED}" ]; then
  echo "[verify] FAIL: #2762: RotateMasterUserPassword: true did not rotate the managed secret" >&2
  exit 1
fi
docdb_settled
DOCDB_VERSION_COUNT=$(docdb_secret_version_count) || exit 1
DOCDB_DRIFT_JSON=$(${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json || true)
for logical in DocdbCluster DocdbInstance DocdbManagedCluster DocdbManagedInstance; do
  if [ "$(echo "${DOCDB_DRIFT_JSON}" | jq -r --arg l "${logical}" '[.[] | (.clean // [])[] | select(.logicalId == $l)] | length')" != "1" ]; then
    echo "[verify] FAIL: #2762: cdkd drift does not read ${logical} clean right after a deploy: ${DOCDB_DRIFT_JSON}" >&2
    exit 1
  fi
done
echo "[verify] step 3b2 ok: the DocDB properties changed in place, the secret rotated once, and drift reads them clean (#2762)"
echo "[verify] step 3b2 ok: the backfilled Neptune properties changed in place, and drift reads a stable baseline and an out-of-band log type (#2762)"

echo "[verify] step 3b3: drift against the template baseline (#8510)"
STATE_8510_ORIG="$(mktemp)"
STATE_8510_EDIT="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_8510_ORIG}" --region "${REGION}" >/dev/null
for logical in DocdbCluster NeptuneCluster DocdbManagedCluster; do
  if [ "$(jq -r --arg l "${logical}" '.resources[$l].observedProperties | type' "${STATE_8510_ORIG}")" != "object" ]; then
    echo "[verify] FAIL: #8510: ${logical} has no observedProperties to drop" >&2
    exit 1
  fi
done
for logical in DocdbCluster NeptuneCluster; do
  if [ "$(jq -r --arg l "${logical}" '.resources[$l].properties.AvailabilityZones | length' "${STATE_8510_ORIG}")" != "2" ]; then
    echo "[verify] FAIL: #8510: ${logical} does not record two declared zones" >&2
    exit 1
  fi
done
case "$(jq -r '.resources.DocdbManagedCluster.properties.MasterUserSecretKmsKeyId // ""' "${STATE_8510_ORIG}")" in
  arn:*:kms:*:alias/*) ;;
  *)
    echo "[verify] FAIL: #8510: DocdbManagedCluster does not record its key as an alias ARN" >&2
    exit 1
    ;;
esac
drift_8510_paths() {
  local json logical seen
  json=$(${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json || true)
  for logical in DocdbCluster NeptuneCluster DocdbManagedCluster; do
    seen=$(echo "${json}" | jq -r --arg l "${logical}" '[.[] | ((.clean // []) + (.drifted // []))[] | select(.logicalId == $l)] | length > 0' || echo false)
    if [ "${seen}" != "true" ]; then
      echo "[verify] FAIL: #8510: cdkd drift did not compare ${logical}: ${json}" >&2
      return 1
    fi
  done
  echo "${json}" | jq -r '[.[].drifted[] | select(.logicalId == "DocdbCluster" or .logicalId == "NeptuneCluster" or .logicalId == "DocdbManagedCluster")
    | .logicalId as $l | .changes[]?.path | select(test("^(AvailabilityZones|MasterUserSecretKmsKeyId)")) | "\($l):\(.)"] | sort | join(",")'
}
jq 'del(.resources.DocdbCluster.observedProperties, .resources.NeptuneCluster.observedProperties, .resources.DocdbManagedCluster.observedProperties)' \
  "${STATE_8510_ORIG}" > "${STATE_8510_EDIT}"
aws s3 cp "${STATE_8510_EDIT}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
DRIFT_8510=$(drift_8510_paths) || exit 1
if [ -n "${DRIFT_8510}" ]; then
  echo "[verify] FAIL: #8510: the declared zones / alias read as drift against the template baseline: '${DRIFT_8510}'" >&2
  exit 1
fi
jq 'del(.resources.DocdbCluster.observedProperties, .resources.NeptuneCluster.observedProperties, .resources.DocdbManagedCluster.observedProperties)
  | .resources.DocdbCluster.properties.AvailabilityZones = [.resources.DocdbCluster.properties.AvailabilityZones[0], "us-east-1-cdkd-8510-absent"]
  | .resources.NeptuneCluster.properties.AvailabilityZones = [.resources.NeptuneCluster.properties.AvailabilityZones[0], "us-east-1-cdkd-8510-absent"]
  | .resources.DocdbManagedCluster.properties.MasterUserSecretKmsKeyId = "alias/aws/secretsmanager"' \
  "${STATE_8510_ORIG}" > "${STATE_8510_EDIT}"
aws s3 cp "${STATE_8510_EDIT}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
DRIFT_8510=$(drift_8510_paths) || exit 1
WANT_8510="DocdbCluster:AvailabilityZones,DocdbManagedCluster:MasterUserSecretKmsKeyId,NeptuneCluster:AvailabilityZones"
if [ "${DRIFT_8510}" != "${WANT_8510}" ]; then
  echo "[verify] FAIL: #8510: a lost zone / another key read as '${DRIFT_8510}', want '${WANT_8510}'" >&2
  exit 1
fi
restore_state_8510
echo "[verify] step 3b3 ok: drift compares the declared zones and the secret key's alias against the template baseline (#8510)"

echo "[verify] step 3c: CDKD_TEST_REMOVAL=true redeploy (DROP the #1160 / #5004 fields)"
REMOVAL_3C_LOG="$(mktemp)"
if ! CDKD_TEST_REMOVAL=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --verbose \
  "${TIMEOUT_OVERRIDES[@]}" 2>&1 | tee "${REMOVAL_3C_LOG}"; then
  echo "[verify] FAIL: step 3c removal redeploy failed" >&2
  exit 1
fi
REMOVAL_3C_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${REMOVAL_3C_LOG}")"
rm -f "${REMOVAL_3C_LOG}"
REMOVAL_3C_LOG=""

echo "[verify] step 3d: wait for both clusters to be available, then assert the baseline values are RETAINED (#5004)"
# Read retention only after a settle pause, so a wrongly sent reset has time to land.
read_state() {
  DOCDB_AFTER=$(aws docdb describe-db-clusters \
    --db-cluster-identifier "${DOCDB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0]' --output json) || return 1
  DOCDB_STATUS=$(echo "${DOCDB_AFTER}" | jq -r '.Status // "null"') || return 1
  if [ "${DOCDB_STATUS}" = "resetting-master-credentials" ]; then
    DOCDB_RESET_SEEN="yes"
  fi
  DOCDB_PROT=$(echo "${DOCDB_AFTER}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end') || return 1
  DOCDB_RETENTION=$(echo "${DOCDB_AFTER}" | jq -r '.BackupRetentionPeriod // "null"') || return 1
  DOCDB_MW=$(echo "${DOCDB_AFTER}" | jq -r '.PreferredMaintenanceWindow // "null"') || return 1
  NEPTUNE_AFTER=$(aws neptune describe-db-clusters \
    --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0]' --output json) || return 1
  NEPTUNE_STATUS=$(echo "${NEPTUNE_AFTER}" | jq -r '.Status // "null"') || return 1
  NEPTUNE_PROT=$(echo "${NEPTUNE_AFTER}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end') || return 1
  NEPTUNE_RETENTION=$(echo "${NEPTUNE_AFTER}" | jq -r '.BackupRetentionPeriod // "null"') || return 1
  NEPTUNE_MW=$(echo "${NEPTUNE_AFTER}" | jq -r '.PreferredMaintenanceWindow // "null"') || return 1
  NEPTUNE_IAM=$(echo "${NEPTUNE_AFTER}" | jq -r 'if has("IAMDatabaseAuthenticationEnabled") then .IAMDatabaseAuthenticationEnabled | tostring else "null" end') || return 1
  NEPTUNE_INST_AFTER=$(aws neptune describe-db-instances --db-instance-identifier "${NEPTUNE_INSTANCE_ID}" \
    --region "${REGION}" --query 'DBInstances[0]' --output json) || return 1
  NEPTUNE_INST_MW=$(echo "${NEPTUNE_INST_AFTER}" | jq -r '.PreferredMaintenanceWindow // "null"') || return 1
  NEPTUNE_AMVU=$(echo "${NEPTUNE_INST_AFTER}" \
    | jq -r 'if has("AutoMinorVersionUpgrade") then .AutoMinorVersionUpgrade | tostring else "null" end') || return 1
}
DOCDB_STATUS="" DOCDB_PROT="" DOCDB_RETENTION="" DOCDB_MW=""
NEPTUNE_STATUS="" NEPTUNE_PROT="" NEPTUNE_RETENTION="" NEPTUNE_IAM="" NEPTUNE_AMVU="" NEPTUNE_MW="" NEPTUNE_INST_MW=""
# A resent MasterUserPassword shows as `resetting-master-credentials` only for a while, so sample
# from deploy return.
DOCDB_RESET_SEEN=""
for i in $(seq 1 12); do
  read_state || exit 1
  if [ "${i}" -lt 12 ]; then
    sleep 5
  fi
done
SETTLED=""
for i in $(seq 1 60); do
  read_state || exit 1
  if [ "${DOCDB_STATUS}" = "available" ] && [ "${NEPTUNE_STATUS}" = "available" ]; then
    SETTLED="yes"
    break
  fi
  if [ "${i}" -lt 60 ]; then
    sleep 10
  fi
done
if [ -z "${SETTLED}" ]; then
  echo "[verify] FAIL: clusters did not become available after the removal redeploy (docdb='${DOCDB_STATUS}', neptune='${NEPTUNE_STATUS}')" >&2
  exit 1
fi
sleep 30
# A cluster can leave `available` again after one read, so require two consecutive `available`
# polls.
STABLE=""
PREV_AVAILABLE=""
for i in $(seq 1 60); do
  read_state || exit 1
  if [ "${DOCDB_STATUS}" = "available" ] && [ "${NEPTUNE_STATUS}" = "available" ]; then
    if [ -n "${PREV_AVAILABLE}" ]; then
      STABLE="yes"
      break
    fi
    PREV_AVAILABLE="yes"
  else
    PREV_AVAILABLE=""
  fi
  if [ "${i}" -lt 60 ]; then
    sleep 10
  fi
done
if [ -z "${STABLE}" ]; then
  echo "[verify] FAIL: clusters did not stay available across two consecutive reads after the removal redeploy (docdb='${DOCDB_STATUS}', neptune='${NEPTUNE_STATUS}')" >&2
  exit 1
fi
if [ -n "${DOCDB_RESET_SEEN}" ]; then
  echo "[verify] FAIL: #5153: the DocDB cluster entered 'resetting-master-credentials' after the step-3c redeploy, which did not change MasterUserPassword: cdkd re-sent the unchanged password (CloudFormation sends only a changed one)" >&2
  exit 1
fi
echo "[verify] step 3d ok: the DocDB cluster never read 'resetting-master-credentials' after the step-3c redeploy — unchanged MasterUserPassword not re-sent (#5153)"
# The window change proves Modify* was sent; without it the retention checks could pass vacuously.
if [ "${DOCDB_MW}" != "wed:05:00-wed:05:30" ] || [ "${NEPTUNE_MW}" != "wed:05:00-wed:05:30" ] \
  || [ "${NEPTUNE_INST_MW}" != "wed:06:00-wed:06:30" ]; then
  echo "[verify] FAIL: the removal redeploy's companion change (PreferredMaintenanceWindow tue -> wed) is not live, so the Modify* calls did not fire and the KEEP assertions would be vacuous (#5004)" >&2
  echo "  docdb cluster='${DOCDB_MW}' (expected wed:05:00-wed:05:30) neptune cluster='${NEPTUNE_MW}' (expected wed:05:00-wed:05:30) neptune instance='${NEPTUNE_INST_MW}' (expected wed:06:00-wed:06:30)" >&2
  exit 1
fi
echo "[verify] step 3d: companion PreferredMaintenanceWindow change is live on DocDB cluster, Neptune cluster and Neptune instance — Modify* fired"
if [ "${DOCDB_STATUS}" != "available" ] || [ "${DOCDB_PROT}" != "true" ] || [ "${DOCDB_RETENTION}" != "7" ] \
  || [ "${NEPTUNE_STATUS}" != "available" ] || [ "${NEPTUNE_PROT}" != "true" ] || [ "${NEPTUNE_RETENTION}" != "7" ] || [ "${NEPTUNE_IAM}" != "true" ] \
  || [ "${NEPTUNE_AMVU}" != "false" ]; then
  echo "[verify] FAIL: a removed property was reset — CloudFormation KEEPS the live value (#5004)" >&2
  echo "  docdb:   status='${DOCDB_STATUS}' protection='${DOCDB_PROT}' retention='${DOCDB_RETENTION}' (expected available/true/7)" >&2
  echo "  neptune: status='${NEPTUNE_STATUS}' protection='${NEPTUNE_PROT}' retention='${NEPTUNE_RETENTION}' iamAuth='${NEPTUNE_IAM}' autoMinorVersionUpgrade='${NEPTUNE_AMVU}' (expected available/true/7/true/false)" >&2
  exit 1
fi
needle="DocdbCluster (AWS::DocDB::DBCluster): properties DeletionProtection, BackupRetentionPeriod, VpcSecurityGroupIds, CopyTagsToSnapshot, EnableCloudwatchLogsExports, StorageType, ServerlessV2ScalingConfiguration were removed from the template; cdkd leaves the current AWS values in place, as CloudFormation does. Declare them to change them."
if ! grep -qF "${needle}" <<<"${REMOVAL_3C_PLAIN}"; then
  echo "[verify] FAIL: #5543: the step-3c deploy output lacks the kept-removal warning '${needle}'" >&2
  exit 1
fi
echo "[verify] step 3d ok: DeletionProtection=true + BackupRetentionPeriod=7 (+ Neptune IAMDatabaseAuthenticationEnabled=true, instance AutoMinorVersionUpgrade=false) retained after removal — #5004"

DOCDB_PORT=$(echo "${DOCDB_AFTER}" | jq -r '.Port // "null"')
NEPTUNE_PORT=$(echo "${NEPTUNE_AFTER}" | jq -r '.Port // "null"')
if [ "${DOCDB_PORT}" != "27017" ]; then
  echo "[verify] FAIL: #1160: after Port was removed, the DocDB cluster's port is '${DOCDB_PORT}', want '27017' (CloudFormation resets it to the default; still 27018 means the removal sent nothing)" >&2
  exit 1
fi
if [ "${NEPTUNE_PORT}" != "8183" ]; then
  echo "[verify] FAIL: #1160: after DBPort was removed, the Neptune cluster's port is '${NEPTUNE_PORT}', want '8183' (CloudFormation keeps the live port)" >&2
  exit 1
fi
echo "[verify] step 3d ok: Port removal: DocDB reset to 27017, Neptune kept 8183 (#1160, matches CloudFormation)"

NEPTUNE_KEPT=$(echo "${NEPTUNE_AFTER}" | jq -r '[.EngineVersion, .PreferredBackupWindow, .DBClusterParameterGroup] | map(. // "null") | join(" ")')
NEPTUNE_INST_PG=$(echo "${NEPTUNE_INST_AFTER}" | jq -r '[.DBParameterGroups[]?.DBParameterGroupName] | join(",")')
if [ "${NEPTUNE_KEPT}" != "1.4.7.0 03:00-03:30 ${NEPTUNE_CLUSTER_PG}" ] || [ "${NEPTUNE_INST_PG}" != "${NEPTUNE_INSTANCE_PG}" ]; then
  echo "[verify] FAIL: #5544: after the removal, the Neptune engine / backup window / cluster parameter group are '${NEPTUNE_KEPT}' (want '1.4.7.0 03:00-03:30 ${NEPTUNE_CLUSTER_PG}') and the instance parameter groups '${NEPTUNE_INST_PG}' (want '${NEPTUNE_INSTANCE_PG}'): CloudFormation keeps all of them" >&2
  exit 1
fi
for needle in \
  "NeptuneCluster (AWS::Neptune::DBCluster): properties EngineVersion, PreferredBackupWindow, DBClusterParameterGroupName, DeletionProtection, IamAuthEnabled, BackupRetentionPeriod, DBPort, CopyTagsToSnapshot were removed from the template; cdkd leaves the current AWS values in place, as CloudFormation does. Declare them to change them." \
  "NeptuneCluster (AWS::Neptune::DBCluster): properties NetworkType, ServerlessScalingConfiguration were removed from the template; cdkd leaves the current AWS values in place. Declare them to change them." \
  "NeptuneInstance (AWS::Neptune::DBInstance): PubliclyAccessible was removed from the template; the instance stays publicly accessible, as CloudFormation leaves it. Set PubliclyAccessible: false to close it." \
  "NeptuneInstance (AWS::Neptune::DBInstance): properties DBParameterGroupName, AutoMinorVersionUpgrade were removed from the template; cdkd leaves the current AWS values in place, as CloudFormation does. Declare them to change them."; do
  if ! grep -qF "${needle}" <<<"${REMOVAL_3C_PLAIN}"; then
    echo "[verify] FAIL: #5544: the step-3c deploy output lacks the kept-removal warning '${needle}'" >&2
    exit 1
  fi
done
echo "[verify] step 3d ok: Neptune engine, backup window and both parameter groups kept after removal and named in cdkd's warning (#5544, matches CloudFormation)"

assert_neptune_sdk_route "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
assert_neptune_view "none true none IPV4 1 16 true" "after the removal redeploy"
for needle in "did not read back" "had not settled"; do
  if grep -qF "${needle}" <<<"${UPDATE_2762_PLAIN}${REMOVAL_3C_PLAIN}"; then
    echo "[verify] FAIL: #2762: a deploy gave up waiting: its output carries '${needle}'" >&2
    exit 1
  fi
done
assert_docdb_view "true audit,profiler IPV4 iopt1 1 4 rds-ca-rsa2048-g1 true" "after the removal redeploy"
for needle in \
  "DocdbCluster (AWS::DocDB::DBCluster): property NetworkType was removed from the template; cdkd leaves the current AWS value in place. Declare it to change it." \
  "DocdbInstance (AWS::DocDB::DBInstance): properties CACertificateIdentifier, EnablePerformanceInsights were removed from the template; cdkd leaves the current AWS values in place, as CloudFormation does. Declare them to change them." \
  "DocdbManagedCluster (AWS::DocDB::DBCluster): property MasterUserSecretKmsKeyId was removed from the template; cdkd leaves the current AWS value in place, as CloudFormation does. Declare it to change it."; do
  if ! grep -qF "${needle}" <<<"${REMOVAL_3C_PLAIN}"; then
    echo "[verify] FAIL: #2762: the step-3c deploy output lacks the kept-removal warning '${needle}'" >&2
    exit 1
  fi
done
docdb_settled
DOCDB_MANAGED_MW=$(aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_MANAGED_ID}" --region "${REGION}" \
  --query 'DBClusters[0].PreferredMaintenanceWindow' --output text)
if [ "${DOCDB_MANAGED_MW}" != "wed:05:00-wed:05:30" ]; then
  echo "[verify] FAIL: #2762: the managed cluster's companion change is not live ('${DOCDB_MANAGED_MW}')" >&2
  exit 1
fi
assert_docdb_managed_view "after the removal redeploy"
DOCDB_ROTATED_AGAIN=""
for i in $(seq 1 40); do
  DOCDB_SECRET_AFTER=$(docdb_secret_view) || exit 1
  read -r DOCDB_VERSION_AFTER DOCDB_STATUS_AFTER DOCDB_KMS_AFTER <<<"${DOCDB_SECRET_AFTER}"
  if [ "${DOCDB_VERSION_AFTER}" != "${DOCDB_ROTATED}" ] && [ "${DOCDB_STATUS_AFTER}" = "active" ]; then
    DOCDB_ROTATED_AGAIN="${DOCDB_VERSION_AFTER}"
    break
  fi
  [ "${i}" -lt 40 ] && sleep 15
done
if [ -z "${DOCDB_ROTATED_AGAIN}" ]; then
  echo "[verify] FAIL: #8775: a kept RotateMasterUserPassword: true did not rotate the secret on this update (CloudFormation rotates)" >&2
  exit 1
fi
# Wait before counting: a re-run update would re-send the rotation request and rotate twice.
DOCDB_SETTLE_WAIT=60
sleep "${DOCDB_SETTLE_WAIT}"
DOCDB_VERSION_COUNT_AFTER=$(docdb_secret_version_count) || exit 1
if [ "${DOCDB_VERSION_COUNT_AFTER}" != "$((DOCDB_VERSION_COUNT + 1))" ]; then
  echo "[verify] FAIL: #8775: the update rotated the secret $((DOCDB_VERSION_COUNT_AFTER - DOCDB_VERSION_COUNT)) times, expected once" >&2
  exit 1
fi
if [ "${DOCDB_KMS_AFTER##*/}" != "${DOCDB_SECRET_KEY_ARN##*/}" ]; then
  echo "[verify] FAIL: #2762: a removed MasterUserSecretKmsKeyId moved the secret to '${DOCDB_KMS_AFTER}'" >&2
  exit 1
fi
echo "[verify] step 3d ok: the DocDB values and the secret's key kept, the secret rotated again (#2762, #8775, matches CloudFormation)"
echo "[verify] step 3d ok: roles and log exports cleared, CopyTagsToSnapshot and PubliclyAccessible kept, no settle wait gave up (#2762, matches CloudFormation)"

# Polled: the group swap can stay in `adding` / `removing` for a while after `available`.
NEPTUNE_SGS=""
for i in $(seq 1 30); do
  NEPTUNE_SGS=$(cluster_sgs neptune "${NEPTUNE_CLUSTER_ID}")
  [ "${NEPTUNE_SGS}" = "${DEFAULT_SG_ID}:active" ] && break
  if [ "${i}" -lt 30 ]; then
    sleep 10
  fi
done
if [ "${NEPTUNE_SGS}" != "${DEFAULT_SG_ID}:active" ]; then
  echo "[verify] FAIL: #1160: after VpcSecurityGroupIds was removed, the Neptune cluster's groups are '${NEPTUNE_SGS}', want '${DEFAULT_SG_ID}:active' (the VPC default group, as CloudFormation does; still '${CUSTOM_SG_ID}' means the removal sent nothing)" >&2
  exit 1
fi
# Read after the Neptune poll, so a wrongly sent reset has had time to land.
DOCDB_SGS=$(cluster_sgs docdb "${DOCDB_CLUSTER_ID}")
if [ "${DOCDB_SGS}" != "${CUSTOM_SG_ID}:active" ]; then
  echo "[verify] FAIL: #1160: after VpcSecurityGroupIds was removed, the DocDB cluster's groups are '${DOCDB_SGS}', want '${CUSTOM_SG_ID}:active' (CloudFormation keeps a DocDB cluster's groups)" >&2
  exit 1
fi
echo "[verify] step 3d ok: VpcSecurityGroupIds removal: Neptune moved to the VPC default ${DEFAULT_SG_ID}, DocDB kept Sg ${CUSTOM_SG_ID} (#1160, matches CloudFormation)"

if ! DOCDB_SG_DESC=$(aws docdb describe-db-subnet-groups --db-subnet-group-name "${DOCDB_SG_NAME}" \
  --region "${REGION}" --query 'DBSubnetGroups[0].DBSubnetGroupDescription' --output text); then
  echo "[verify] FAIL: DocDB subnet group ${DOCDB_SG_NAME} is gone after step 3c (issue #2613: the description change must update the group in place)" >&2
  exit 1
fi
if [ "${DOCDB_SG_DESC}" != "cdkd integ docdb subnet group (updated)" ]; then
  echo "[verify] FAIL: DocDB subnet group ${DOCDB_SG_NAME} description is '${DOCDB_SG_DESC}' after step 3c, expected 'cdkd integ docdb subnet group (updated)' (issue #2613: the subnet group update() did not apply)" >&2
  exit 1
fi
echo "[verify] step 3c ok: DocDB subnet group description updated (issue #2613)"

echo "[verify] step 3f: endpoint Fn::GetAtt values after the UPDATE redeploy (issue #3650)"
check_endpoints "step 3f"

echo "[verify] step 3g: --remove-protection compensation after a terminal delete failure (issue #2204)"
aws docdb modify-db-cluster --db-cluster-identifier "${DOCDB_CLUSTER_ID}" \
  --region "${REGION}" --deletion-protection --apply-immediately >/dev/null
aws neptune modify-db-cluster --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" \
  --region "${REGION}" --deletion-protection --apply-immediately >/dev/null

cluster_protection() { # usage: cluster_protection <docdb|neptune> <cluster id>
  local out
  out=$(aws "$1" describe-db-clusters --db-cluster-identifier "$2" \
    --region "${REGION}" --query 'DBClusters[0]' --output json) || return 1
  echo "${out}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end'
}
DOCDB_PRE=$(cluster_protection docdb "${DOCDB_CLUSTER_ID}")
NEPTUNE_PRE=$(cluster_protection neptune "${NEPTUNE_CLUSTER_ID}")
if [ "${DOCDB_PRE}" != "true" ] || [ "${NEPTUNE_PRE}" != "true" ]; then
  echo "[verify] FAIL: step 3g premise: DeletionProtection not ON before the destroy (docdb='${DOCDB_PRE}', neptune='${NEPTUNE_PRE}')" >&2
  exit 1
fi

# Record each id before its create, so cleanup also deletes one AWS accepted but the CLI reported
# failed.
OOB_SUFFIX="$(date +%s)"
OOB_DOCDB_INSTANCE_ID="cdkd-dn-oob-docdb-${OOB_SUFFIX}"
aws docdb create-db-instance --db-instance-identifier "${OOB_DOCDB_INSTANCE_ID}" \
  --db-instance-class db.t3.medium --engine docdb \
  --db-cluster-identifier "${DOCDB_CLUSTER_ID}" --region "${REGION}" >/dev/null
OOB_NEPTUNE_INSTANCE_ID="cdkd-dn-oob-neptune-${OOB_SUFFIX}"
aws neptune create-db-instance --db-instance-identifier "${OOB_NEPTUNE_INSTANCE_ID}" \
  --db-instance-class db.t3.medium --engine neptune \
  --db-cluster-identifier "${NEPTUNE_CLUSTER_ID}" --region "${REGION}" >/dev/null
aws docdb wait db-instance-available --db-instance-identifier "${OOB_DOCDB_INSTANCE_ID}" --region "${REGION}"
aws neptune wait db-instance-available --db-instance-identifier "${OOB_NEPTUNE_INSTANCE_ID}" --region "${REGION}"

# Start both instance deletes out of band, so cdkd's own delete is the refused second one.
for pair in "docdb ${DOCDB_INSTANCE_ID}" "neptune ${NEPTUNE_INSTANCE_ID}"; do
  svc=${pair%% *}
  id=${pair#* }
  aws "${svc}" wait db-instance-available --db-instance-identifier "${id}" --region "${REGION}"
  aws "${svc}" delete-db-instance --db-instance-identifier "${id}" --region "${REGION}" >/dev/null
done
for pair in "docdb ${DOCDB_INSTANCE_ID}" "neptune ${NEPTUNE_INSTANCE_ID}"; do
  svc=${pair%% *}
  id=${pair#* }
  status=""
  for _ in $(seq 1 24); do
    status=$(aws "${svc}" describe-db-instances --db-instance-identifier "${id}" --region "${REGION}" \
      --query 'DBInstances[0].DBInstanceStatus' --output text) || status="unreadable"
    [ "${status}" = "deleting" ] && break
    sleep 5
  done
  if [ "${status}" != "deleting" ]; then
    echo "[verify] FAIL: step 3g premise: ${svc} instance ${id} reads '${status}' after its out-of-band delete, expected deleting" >&2
    exit 1
  fi
  if second=$(aws "${svc}" delete-db-instance --db-instance-identifier "${id}" --region "${REGION}" 2>&1 >/dev/null); then
    echo "[verify] FAIL: step 3g premise: AWS accepted a second delete of ${svc} instance ${id}; the arm proves nothing" >&2
    exit 1
  fi
  if ! grep -q 'InvalidDBInstanceState' <<<"${second}"; then
    echo "[verify] FAIL: step 3g premise: the second delete of ${svc} instance ${id} was refused with something other than InvalidDBInstanceState" >&2
    exit 1
  fi
done

EVENT_KEYS_3G="$(mktemp)"
if ! deployment_event_keys > "${EVENT_KEYS_3G}"; then
  echo "[verify] FAIL: step 3g: could not list the deployments/ prefix before the destroy" >&2
  exit 1
fi
for pair in "docdb ${DOCDB_INSTANCE_ID}" "neptune ${NEPTUNE_INSTANCE_ID}"; do
  status=$(aws "${pair%% *}" describe-db-instances --db-instance-identifier "${pair#* }" --region "${REGION}" \
    --query 'DBInstances[0].DBInstanceStatus' --output text) || status="unreadable"
  if [ "${status}" != "deleting" ]; then
    echo "[verify] FAIL: step 3g premise: ${pair#* } reads '${status}' right before the destroy, expected deleting" >&2
    exit 1
  fi
done
DESTROY_3G_LOG="$(mktemp)"
if ${CLI} destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --force \
  --remove-protection \
  "${TIMEOUT_OVERRIDES[@]}" >"${DESTROY_3G_LOG}" 2>&1; then
  cat "${DESTROY_3G_LOG}" >&2
  echo "[verify] FAIL: step 3g destroy exited 0; both clusters still hold an out-of-band member, so DeleteDBCluster must refuse" >&2
  exit 1
fi
DESTROY_3G_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DESTROY_3G_LOG}")"
rm -f "${DESTROY_3G_LOG}"
DESTROY_3G_LOG=""
printf '%s\n' "${DESTROY_3G_PLAIN}" >&2
for premise in "Failed to delete DocDB DBCluster DocdbCluster" "Failed to delete Neptune DBCluster NeptuneCluster"; do
  if ! grep -qF "${premise}: InvalidDBClusterStateFault. Re-run with --verbose" <<<"${DESTROY_3G_PLAIN}"; then
    echo "[verify] FAIL: step 3g destroy failed, but not with '${premise}: InvalidDBClusterStateFault' (DeleteDBCluster's member refusal) -- the arm did not reach the compensation" >&2
    exit 1
  fi
done
FAILED_3G="$(printf '%s\n' "${DESTROY_3G_PLAIN}" | sed -n 's/^.*✗ Failed to delete \([A-Za-z0-9]*\):.*$/\1/p' | sort -u)"
for cluster_lid in DocdbCluster NeptuneCluster; do
  if ! grep -qx "${cluster_lid}" <<<"${FAILED_3G}"; then
    echo "[verify] FAIL: step 3g: ${cluster_lid} is not among the failed deletes (got: $(printf '%s ' ${FAILED_3G}))" >&2
    exit 1
  fi
done
UNEXPECTED_3G="$(printf '%s\n' "${FAILED_3G}" | grep -vE '^(DocdbCluster|NeptuneCluster)$' || true)"
if [ -n "${UNEXPECTED_3G}" ]; then
  echo "[verify] FAIL: step 3g: deletes failed outside the engineered set: $(printf '%s ' ${UNEXPECTED_3G})" >&2
  exit 1
fi
if ! STATE_3G=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"); then
  echo "[verify] FAIL: step 3g: could not read the state after the failed destroy" >&2
  exit 1
fi
for instance_lid in DocdbInstance NeptuneInstance; do
  if [ "$(jq -r --arg l "${instance_lid}" '.resources | has($l)' <<<"${STATE_3G}")" != "false" ]; then
    echo "[verify] FAIL: step 3g: ${instance_lid}, already deleting when cdkd deleted it, is still in state (go-to-k/cdkd#8947)" >&2
    exit 1
  fi
done
for pair in "docdb ${DOCDB_INSTANCE_ID}" "neptune ${NEPTUNE_INSTANCE_ID}"; do
  if gone=$(aws "${pair%% *}" describe-db-instances --db-instance-identifier "${pair#* }" --region "${REGION}" 2>&1 >/dev/null); then
    echo "[verify] FAIL: step 3g: cdkd dropped ${pair#* } from state before AWS had deleted it (go-to-k/cdkd#8947)" >&2
    exit 1
  fi
  if ! grep -q 'DBInstanceNotFound' <<<"${gone}"; then
    echo "[verify] FAIL: step 3g: could not read whether ${pair#* } is gone (probe failed with something other than DBInstanceNotFound)" >&2
    exit 1
  fi
done
echo "[verify] step 3g ok: cdkd waited for both instance deletes already under way (go-to-k/cdkd#8947)"
for kept_lid in NeptuneClusterParams DocdbSubnetGroup NeptuneSubnetGroup; do
  if ! grep -qE "${kept_lid} \([A-Za-z0-9:]+\) not deleted \(" <<<"${DESTROY_3G_PLAIN}"; then
    echo "[verify] FAIL: step 3g: ${kept_lid} is not reported as kept behind a refused cluster (go-to-k/cdkd#5670)" >&2
    exit 1
  fi
done
EVENTS_3G="$(mktemp)"
if ! NEW_EVENT_KEYS_3G="$(deployment_event_keys | LC_ALL=C comm -13 "${EVENT_KEYS_3G}" -)"; then
  echo "[verify] FAIL: step 3g: could not list the deployments/ prefix after the destroy" >&2
  exit 1
fi
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" - --quiet \
    | jq -c 'select(.eventType == "RESOURCE_FAILED")' >> "${EVENTS_3G}"
done <<< "${NEW_EVENT_KEYS_3G}"
EVENT_ACCOUNT_3G="${ACCOUNT_ID}"
# A FAIL prints only cdkd's prefix and the length: AWS's text may name accounts, roles or
# sessions.
msg_prefix() { case "$1" in *:*) printf '%s' "${1%%:*}" ;; *) printf '<none>' ;; esac; }
assert_failed_event_class_only_3G() { # usage: <logicalId> <wrap prefix>
  local msg
  # Read one value, not one line: a message can span lines.
  msg="$(jq -rs --arg l "$1" '[.[] | select(.logicalId == $l) | .error.message // empty] | last // empty' "${EVENTS_3G}")"
  if [ -z "${msg}" ]; then
    echo "[verify] FAIL: step 3g: the destroy persisted no RESOURCE_FAILED event with an error message for $1 (the #2319 checks below would pass for free)" >&2
    exit 1
  fi
  if ! grep -qE "$2: [A-Za-z0-9]+\. Re-run with --verbose for AWS's own message\." <<<"${msg}"; then
    echo "[verify] FAIL: step 3g: $1's RESOURCE_FAILED message is not '$2: <ErrorClass>. Re-run with --verbose for AWS's own message.' (#2319); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
  if jq -r --arg l "$1" 'select(.logicalId == $l) | .error.message // empty' "${EVENTS_3G}" \
    | grep -F "${EVENT_ACCOUNT_3G}" >/dev/null; then
    echo "[verify] FAIL: step 3g: $1's RESOURCE_FAILED message quotes AWS's text, with this account's id (#2319); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
}
assert_failed_event_class_only_3G DocdbCluster "Failed to delete DocDB DBCluster DocdbCluster"
assert_failed_event_class_only_3G NeptuneCluster "Failed to delete Neptune DBCluster NeptuneCluster"
rm -f "${EVENTS_3G}" "${EVENT_KEYS_3G}"
EVENTS_3G=""
EVENT_KEYS_3G=""
echo "[verify] step 3g ok: the DocdbCluster and NeptuneCluster RESOURCE_FAILED events name the AWS failure by its class, with no account id"

DOCDB_POST="" NEPTUNE_POST=""
for i in $(seq 1 12); do
  DOCDB_POST=$(cluster_protection docdb "${DOCDB_CLUSTER_ID}")
  NEPTUNE_POST=$(cluster_protection neptune "${NEPTUNE_CLUSTER_ID}")
  if [ "${DOCDB_POST}" = "true" ] && [ "${NEPTUNE_POST}" = "true" ]; then
    break
  fi
  if [ "${i}" -lt 12 ]; then
    sleep 5
  fi
done
if [ "${DOCDB_POST}" != "true" ] || [ "${NEPTUNE_POST}" != "true" ]; then
  echo "[verify] FAIL: step 3g: a failed destroy left DeletionProtection stripped (docdb='${DOCDB_POST}', neptune='${NEPTUNE_POST}', expected true/true) -- the --remove-protection flip was not compensated (issue #2204)" >&2
  exit 1
fi
for cluster in "DocDB DBCluster" "Neptune DBCluster"; do
  if ! grep -qF -- "${cluster}" <<<"${DESTROY_3G_PLAIN}"; then
    echo "[verify] FAIL: step 3g: no line names ${cluster} in the destroy output" >&2
    exit 1
  fi
done
for id in "${DOCDB_CLUSTER_ID}" "${NEPTUNE_CLUSTER_ID}"; do
  if ! grep -qF -- "--remove-protection had turned DeletionProtection off, so it was re-enabled on ${id}." <<<"${DESTROY_3G_PLAIN}"; then
    echo "[verify] FAIL: step 3g: DeletionProtection is back ON, but no restore line names ${id} -- the compensation wording drifted" >&2
    exit 1
  fi
done
echo "[verify] step 3g ok: both clusters' DeletionProtection restored after the terminal delete failure"

delete_oob_instance docdb "${OOB_DOCDB_INSTANCE_ID}"
OOB_DOCDB_INSTANCE_ID=""
delete_oob_instance neptune "${OOB_NEPTUNE_INSTANCE_ID}"
OOB_NEPTUNE_INSTANCE_ID=""
echo "[verify] step 3g cleanup ok: out-of-band instances deleted"

echo "[verify] step 4: cdkd destroy --force --remove-protection (step 3g left both guards ON)"
${CLI} destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --force \
  --remove-protection \
  "${TIMEOUT_OVERRIDES[@]}"

echo "[verify] step 5: cdkd state list (stack should be gone)"
if ${CLI} state list --state-bucket "${STATE_BUCKET}" | grep -q "${STACK}"; then
  echo "[verify] FAIL: state still present after successful destroy"
  exit 1
fi
echo "[verify] step 5 ok: state cleared"

for pg in "${NEPTUNE_CLUSTER_PG}:describe-db-cluster-parameter-groups --db-cluster-parameter-group-name" "${NEPTUNE_INSTANCE_PG}:describe-db-parameter-groups --db-parameter-group-name"; do
  pg_name=${pg%%:*}
  pg_cmd=${pg#*:}
  # shellcheck disable=SC2086
  if pg_out=$(aws neptune ${pg_cmd} "${pg_name}" --output text 2>&1); then
    echo "[verify] FAIL: step 5: Neptune parameter group ${pg_name} still exists after the final destroy" >&2
    exit 1
  fi
  if ! grep -q 'NotFound' <<<"${pg_out}"; then
    echo "[verify] FAIL: step 5: could not confirm Neptune parameter group ${pg_name} is gone (probe failed with something other than NotFound)" >&2
    exit 1
  fi
done
echo "[verify] step 5 ok: both Neptune parameter groups are gone"

echo "[verify] step 5b: one cdkd final snapshot of each cluster (issue #5184)"
for pair in "docdb ${DOCDB_CLUSTER_ID}" "neptune ${NEPTUNE_CLUSTER_ID}"; do
  svc=${pair%% *}
  id=${pair#* }
  if ! snaps=$(this_run_cluster_snapshots "${svc}" "${id}"); then
    echo "[verify] FAIL: step 5b: could not list the manual snapshots of ${id}" >&2
    exit 1
  fi
  final_count=$(printf '%s\n' "${snaps}" | grep -cE -- '-final-[0-9]{8}-[0-9]{6}$' || true)
  other=$(printf '%s\n' "${snaps}" | grep -vE -- '-final-[0-9]{8}-[0-9]{6}$' | grep -v '^$' || true)
  if [ "${final_count}" != "1" ] || [ -n "${other}" ]; then
    echo "[verify] FAIL: step 5b: destroying ${svc} cluster ${id} (DeletionPolicy Snapshot) took ${final_count} cdkd final snapshot(s), expected 1; this run's snapshots: $(printf '%s ' ${snaps})" >&2
    exit 1
  fi
  echo "[verify] step 5b ok: ${svc} cluster destroy took the final snapshot ${snaps}"
done
delete_this_run_snapshots
echo "[verify] step 5b cleanup ok: final snapshots deleted"

# Sweep on success too: `cleanup` does nothing on rc=0, and old state versions hold the master
# password.
trap - EXIT INT TERM
echo "[verify] step 6: state-version sweep"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "docdb-neptune state teardown"
echo "[verify] PASS"
