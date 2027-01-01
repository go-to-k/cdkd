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

STACK="CdkdGetattRdsDocdbAttributesExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
NAME="cdkdgetattrdsdocdbattributesexample"
DB_ID="${NAME}-db"
CL_ID="${NAME}-cl"
DOC_ID="${NAME}-doc"
DOC_INSTANCE_ID="${NAME}-doc-1"
DB_SUBNETS="${NAME}-db"
DOC_SUBNETS="${NAME}-doc"
FUNCTION_NAME="${STACK}-echo"
ROLE_NAME="${STACK}-echo"
LOG_GROUP="/aws/lambda/${FUNCTION_NAME}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# The stack sets this Name tag on the VPC; cleanup finds an earlier run's leftovers by it.
VPC_NAME="${STACK}-vpc"

wait_gone() { # usage: wait_gone <max seconds> aws <service> <read-verb> [args...]
  local deadline=$((SECONDS + $1))
  shift
  while [ "${SECONDS}" -lt "${deadline}" ]; do
    if ! "$@" >/dev/null 2>&1; then return 0; fi
    sleep 15
  done
}

retry_dependency() { # usage: retry_dependency <max seconds> aws <service> <verb> [args...]
  local deadline=$((SECONDS + $1)) out
  shift
  while :; do
    if out="$("$@" 2>&1)"; then return 0; fi
    grep -q 'DependencyViolation' <<<"${out}" || return 0
    [ "${SECONDS}" -lt "${deadline}" ] || { echo "WARN: still DependencyViolation: $*" >&2; return 0; }
    sleep 20
  done
}

# A failing command returns 1, so an unreadable listing never reads as zero.
wait_zero() { # usage: wait_zero <max seconds> <command printing a count...>
  local deadline=$((SECONDS + $1)) n
  shift
  while :; do
    n="$("$@")" || return 1
    [ "${n}" = "0" ] && return 0
    [ "${SECONDS}" -lt "${deadline}" ] || return 1
    sleep 20
  done
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Delete order: instances, clusters (refused while they have a member), subnet groups, subnets.
  aws rds delete-db-instance --region "${REGION}" --db-instance-identifier "${DB_ID}" \
    --skip-final-snapshot --delete-automated-backups >/dev/null 2>&1 || true
  aws docdb delete-db-instance --region "${REGION}" --db-instance-identifier "${DOC_INSTANCE_ID}" >/dev/null 2>&1 || true
  wait_gone 1500 aws docdb describe-db-instances --region "${REGION}" --db-instance-identifier "${DOC_INSTANCE_ID}"
  aws docdb delete-db-cluster --region "${REGION}" --db-cluster-identifier "${DOC_ID}" \
    --skip-final-snapshot >/dev/null 2>&1 || true
  aws rds delete-db-cluster --region "${REGION}" --db-cluster-identifier "${CL_ID}" \
    --skip-final-snapshot >/dev/null 2>&1 || true
  wait_gone 1500 aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${DB_ID}"
  wait_gone 1500 aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "${CL_ID}"
  wait_gone 1500 aws docdb describe-db-clusters --region "${REGION}" --db-cluster-identifier "${DOC_ID}"
  aws rds delete-db-subnet-group --region "${REGION}" --db-subnet-group-name "${DB_SUBNETS}" >/dev/null 2>&1 || true
  aws docdb delete-db-subnet-group --region "${REGION}" --db-subnet-group-name "${DOC_SUBNETS}" >/dev/null 2>&1 || true
  local id arn
  for arn in $(aws rds describe-db-instance-automated-backups --region "${REGION}" --db-instance-identifier "${DB_ID}" \
    --query 'DBInstanceAutomatedBackups[].DBInstanceAutomatedBackupsArn' --output text 2>/dev/null); do
    aws rds delete-db-instance-automated-backup --region "${REGION}" --db-instance-automated-backups-arn "${arn}" >/dev/null 2>&1 || true
  done
  for id in $(aws rds describe-db-snapshots --region "${REGION}" --db-instance-identifier "${DB_ID}" --snapshot-type manual \
    --query 'DBSnapshots[].DBSnapshotIdentifier' --output text 2>/dev/null); do
    aws rds delete-db-snapshot --region "${REGION}" --db-snapshot-identifier "${id}" >/dev/null 2>&1 || true
  done
  for id in $(aws rds describe-db-cluster-snapshots --region "${REGION}" --db-cluster-identifier "${CL_ID}" --snapshot-type manual \
    --query 'DBClusterSnapshots[].DBClusterSnapshotIdentifier' --output text 2>/dev/null); do
    aws rds delete-db-cluster-snapshot --region "${REGION}" --db-cluster-snapshot-identifier "${id}" >/dev/null 2>&1 || true
  done
  for id in $(aws docdb describe-db-cluster-snapshots --region "${REGION}" --db-cluster-identifier "${DOC_ID}" --snapshot-type manual \
    --query 'DBClusterSnapshots[].DBClusterSnapshotIdentifier' --output text 2>/dev/null); do
    aws docdb delete-db-cluster-snapshot --region "${REGION}" --db-cluster-snapshot-identifier "${id}" >/dev/null 2>&1 || true
  done
  # RDS releases a deleted instance's ENIs minutes later; until then subnet/VPC deletes answer
  # DependencyViolation.
  local vpc subnet
  for vpc in $(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${VPC_NAME}" \
    --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
    for subnet in $(aws ec2 describe-subnets --region "${REGION}" --filters "Name=vpc-id,Values=${vpc}" \
      --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
      retry_dependency 1200 aws ec2 delete-subnet --region "${REGION}" --subnet-id "${subnet}"
    done
    retry_dependency 600 aws ec2 delete-vpc --region "${REGION}" --vpc-id "${vpc}"
  done
  aws lambda delete-function --region "${REGION}" --function-name "${FUNCTION_NAME}" >/dev/null 2>&1 || true
  aws iam detach-role-policy --role-name "${ROLE_NAME}" \
    --policy-arn "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole" >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${ROLE_NAME}" >/dev/null 2>&1 || true
  aws logs delete-log-group --region "${REGION}" --log-group-name "${LOG_GROUP}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }

output_of() { # usage: output_of <output key>
  local state
  state="$(state_json)" || return 1
  jq -r --arg k "$1" '.outputs[$k] // empty' <<<"${state}"
}

expect_json() { # usage: expect_json <label> <actual JSON> <expected JSON>
  local actual expected
  actual="$(jq -cS . <<<"$2")" || { echo "FAIL: $1 is not JSON: '$2'" >&2; exit 1; }
  expected="$(jq -cS . <<<"$3")"
  if [ "${actual}" != "${expected}" ]; then
    echo "FAIL: $1 is ${actual}, expected ${expected}" >&2
    exit 1
  fi
  echo "    OK: $1 == ${expected}"
}

# CloudFormation renders timestamps as Java Instant.toString(): UTC `Z`, fraction only when
# non-zero.
java_instant() { # usage: java_instant <timestamp the CLI printed>
  node -e 'process.stdout.write(JSON.stringify(new Date(process.argv[1]).toISOString().replace(".000Z", "Z")))' "$1"
}

# Use the JS SDK: an older AWS CLI drops newer members (ServerlessV2PlatformVersion,
# StorageEncryptionType), which then read as absent.
sdk_describe() { # usage: sdk_describe rds-instance|rds-cluster|docdb-cluster <identifier>
  node --input-type=module -e '
    const [kind, id, region] = process.argv.slice(1);
    const rds = kind.startsWith("rds");
    const sdk = await import(rds ? "@aws-sdk/client-rds" : "@aws-sdk/client-docdb");
    const client = new (rds ? sdk.RDSClient : sdk.DocDBClient)({ region });
    const out = kind === "rds-instance"
      ? (await client.send(new sdk.DescribeDBInstancesCommand({ DBInstanceIdentifier: id }))).DBInstances[0]
      : (await client.send(new sdk.DescribeDBClustersCommand({ DBClusterIdentifier: id }))).DBClusters[0];
    process.stdout.write(JSON.stringify(out));
  ' "$1" "$2" "${REGION}"
}

deploy() { # usage: deploy <phase label>
  local log
  log="$(mktemp)"
  echo "==> Deploy ($1)"
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${log}"
  if ! grep -F 'Failed to resolve output UnsupportedClusterId' "${log}" |
    grep -F 'CloudFormation does not support this attribute'; then
    echo "FAIL: $1 did not refuse DocDB DBCluster.Id" >&2
    rm -f "${log}"
    exit 1
  fi
  if grep -E 'Unknown attribute' "${log}"; then
    echo "FAIL: a physical-id fallback warning was printed (see above)" >&2
    rm -f "${log}"
    exit 1
  fi
  rm -f "${log}"
  state_json | jq -e '(.outputs | has("UnsupportedClusterId") | not) and
    (.skippedOutputs | has("UnsupportedClusterId"))' >/dev/null || {
    echo "FAIL: $1 did not record DocDB DBCluster.Id as skipped" >&2
    exit 1
  }
}

deploy "create"

VPC_ID="$(output_of VpcId)"
SUBNET_IDS="$(output_of SubnetIds)"
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: VpcId output '${VPC_ID}'" >&2; exit 1 ;; esac

# Records must be on the SDK provider route; a Cloud Control record would pass without exercising
# it.
STATE="$(state_json)"
for type in AWS::RDS::DBInstance AWS::RDS::DBCluster AWS::DocDB::DBCluster; do
  route="$(jq -r --arg t "${type}" '[.resources[] | select(.resourceType == $t) | .provisionedBy // "<absent>"] | first // "<no record>"' <<<"${STATE}")"
  if [ "${route}" != "sdk" ]; then
    echo "FAIL: ${type} was provisioned by '${route:-<none>}', not the SDK provider" >&2
    exit 1
  fi
  echo "    OK: ${type} provisioned by the SDK provider (${route})"
done

DB="$(sdk_describe rds-instance "${DB_ID}")"
CL="$(sdk_describe rds-cluster "${CL_ID}")"
ECHO="$(output_of Echo)"
[ -n "${ECHO}" ] || { echo "FAIL: no Echo output" >&2; exit 1; }
echoed() { jq -c --arg k "$1" '.[$k]' <<<"${ECHO}"; }

expect_json "Db Endpoint" "$(echoed DbEndpoint)" \
  "$(jq -c '.Endpoint | {Address, HostedZoneId, Port: (.Port | tostring)}' <<<"${DB}")"
expect_json "Db CertificateDetails" "$(echoed DbCertificateDetails)" \
  "$(jq -c --argjson v "$(java_instant "$(jq -r '.CertificateDetails.ValidTill' <<<"${DB}")")" \
    '{CAIdentifier: .CertificateDetails.CAIdentifier, ValidTill: $v}' <<<"${DB}")"
expect_json "Db StatusInfos" "$(echoed DbStatusInfos)" "$(jq -c '.StatusInfos // []' <<<"${DB}")"
expect_json "Db ReadReplicaDBInstanceIdentifiers" "$(echoed DbReadReplicaDBInstanceIdentifiers)" \
  "$(jq -c '.ReadReplicaDBInstanceIdentifiers // []' <<<"${DB}")"
expect_json "Db ReadReplicaDBClusterIdentifiers" "$(echoed DbReadReplicaDBClusterIdentifiers)" \
  "$(jq -c '.ReadReplicaDBClusterIdentifiers // []' <<<"${DB}")"
expect_json "Db DBInstanceStatus" "$(echoed DbDBInstanceStatus)" '"available"'
expect_json "Db InstanceCreateTime" "$(echoed DbInstanceCreateTime)" \
  "$(java_instant "$(jq -r '.InstanceCreateTime' <<<"${DB}")")"
# cdkd's custom-resource serializer stringifies booleans and numbers, so compare by value here;
# the type is checked on the record.
expect_json "Db IsStorageConfigUpgradeAvailable" "$(echoed DbIsStorageConfigUpgradeAvailable | jq -c 'tostring')" \
  "$(jq -c '.IsStorageConfigUpgradeAvailable | tostring' <<<"${DB}")"
# RDS advances LatestRestorableTime every few minutes, so the recorded value cannot be compared
# for equality.
RESTORABLE="$(echoed DbLatestRestorableTime)"
node -e '
  const v = JSON.parse(process.argv[1]), live = new Date(process.argv[2]);
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(v) || new Date(v) > live) {
    console.error(`FAIL: Db LatestRestorableTime ${process.argv[1]} (live ${process.argv[2]})`); process.exit(1);
  }' "${RESTORABLE}" "$(jq -r '.LatestRestorableTime' <<<"${DB}")"
echo "    OK: Db LatestRestorableTime ${RESTORABLE}"

expect_json "Cluster Endpoint" "$(echoed ClEndpoint)" "$(jq -c '{Address: .Endpoint, Port: (.Port | tostring)}' <<<"${CL}")"
expect_json "Cluster ReadEndpoint" "$(echoed ClReadEndpoint)" "$(jq -c '{Address: .ReaderEndpoint}' <<<"${CL}")"
expect_json "Cluster StorageEncryptionType" "$(echoed ClStorageEncryptionType)" "$(jq -c '.StorageEncryptionType' <<<"${CL}")"
expect_json "Cluster StorageEncryptionType value" "$(echoed ClStorageEncryptionType)" '"sse-kms"'

for pair in "Db:${DB}" "Cl:${CL}"; do
  label="${pair%%:*}"
  live="$(jq -c '.MasterUserSecret.SecretArn' <<<"${pair#*:}")"
  case "${live}" in '"arn:'*':secretsmanager:'*) ;; *) echo "FAIL: ${label} describe reports no MasterUserSecret.SecretArn: ${live}" >&2; exit 1 ;; esac
  expect_json "${label} MasterUserSecret.SecretArn" "$(echoed "${label}MasterUserSecretArn")" "${live}"
done
# An Aurora standard-storage cluster may report no StorageThroughput.
CL_RECORDS="$(state_json | jq -c '[.resources[] | select(.resourceType == "AWS::RDS::DBCluster") | .attributes]')"
[ "$(jq 'length' <<<"${CL_RECORDS}")" -eq 1 ] || { echo "FAIL: expected one AWS::RDS::DBCluster record: ${CL_RECORDS}" >&2; exit 1; }
LIVE_THROUGHPUT="$(jq -c '.StorageThroughput' <<<"${CL}")"
if [ "${LIVE_THROUGHPUT}" = "null" ]; then
  if jq -e '.[0] | has("StorageThroughput")' <<<"${CL_RECORDS}" >/dev/null; then
    echo "FAIL: RDS reports no StorageThroughput, yet the record holds one: ${CL_RECORDS}" >&2
    exit 1
  fi
  echo "    NOTE: RDS reports no StorageThroughput for this cluster; not compared"
else
  expect_json "Cluster record StorageThroughput" "$(jq -c '.[0].StorageThroughput' <<<"${CL_RECORDS}")" "${LIVE_THROUGHPUT}"
fi

expect_json "Db Endpoint.Address == Endpoint.Address" "\"$(output_of DbEndpointAddress)\"" "$(jq -c '.DbEndpoint.Address' <<<"${ECHO}")"
expect_json "Db Endpoint.Port == Endpoint.Port" "\"$(output_of DbEndpointPort)\"" "$(jq -c '.DbEndpoint.Port' <<<"${ECHO}")"
expect_json "Cluster Endpoint.Address == Endpoint.Address" "\"$(output_of ClEndpointAddress)\"" "$(jq -c '.ClEndpoint.Address' <<<"${ECHO}")"

expect_record_types() { # usage: expect_record_types <phase label>
  local state
  state="$(state_json)"
  if ! jq -e '
      ([.resources[] | select(.resourceType == "AWS::RDS::DBInstance") | .attributes] | first) as $db
      | ([.resources[] | select(.resourceType == "AWS::RDS::DBCluster") | .attributes] | first) as $cl
      | ($db.IsStorageConfigUpgradeAvailable | type) == "boolean"
      and ($db.StatusInfos | type) == "array"
      and ($db.ReadReplicaDBInstanceIdentifiers | type) == "array"
      and ($db.ReadReplicaDBClusterIdentifiers | type) == "array"
      and ([$db["Endpoint.Address"], $db["Endpoint.Port"], $db["Endpoint.HostedZoneId"],
            $db["CertificateDetails.CAIdentifier"], $db["CertificateDetails.ValidTill"],
            $cl["Endpoint.Address"], $cl["Endpoint.Port"], $cl["ReadEndpoint.Address"]]
           | all(type == "string"))' <<<"${state}" >/dev/null; then
    echo "FAIL: ($1) a recorded attribute has the wrong JSON type" >&2
    exit 1
  fi
  echo "    OK: ($1) recorded types: boolean, arrays, string members"
}
expect_record_types "create"

CDKD_TEST_UPDATE=true deploy "update: reference ServerlessV2PlatformVersion"
expect_record_types "update"
DOC_VERSION="$(sdk_describe docdb-cluster "${DOC_ID}" | jq -c '.ServerlessV2PlatformVersion')"
[ "${DOC_VERSION}" != "null" ] || { echo "FAIL: DocumentDB reports no ServerlessV2PlatformVersion" >&2; exit 1; }
ECHO="$(output_of Echo)"
expect_json "DocDB ServerlessV2PlatformVersion" "$(echoed DocServerlessV2PlatformVersion)" "${DOC_VERSION}"
expect_json "DocDB record ServerlessV2PlatformVersion" \
  "$(state_json | jq -c '[.resources[] | select(.resourceType == "AWS::DocDB::DBCluster") | .attributes.ServerlessV2PlatformVersion] | first')" \
  "${DOC_VERSION}"

SECRET_ARNS="$(
  for spec in "rds-instance ${DB_ID}" "rds-cluster ${CL_ID}" "docdb-cluster ${DOC_ID}"; do
    # shellcheck disable=SC2086
    sdk_describe ${spec} | jq -r '.MasterUserSecret.SecretArn // empty'
  done
)"
[ "$(wc -w <<<"${SECRET_ARNS}" | tr -d ' ')" -eq 3 ] || { echo "FAIL: expected 3 managed master-user secrets, read: ${SECRET_ARNS}" >&2; exit 1; }

echo "==> Delete the DocumentDB instance and the Aurora cluster outside cdkd (go-to-k/cdkd#9955)"
aws docdb delete-db-instance --region "${REGION}" --db-instance-identifier "${DOC_INSTANCE_ID}" >/dev/null
aws rds delete-db-cluster --region "${REGION}" --db-cluster-identifier "${CL_ID}" --skip-final-snapshot >/dev/null
wait_gone 1500 aws docdb describe-db-instances --region "${REGION}" --db-instance-identifier "${DOC_INSTANCE_ID}"
wait_gone 1500 aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "${CL_ID}"
assert_gone "premise: DocumentDB instance ${DOC_INSTANCE_ID} still exists before the destroy" aws docdb describe-db-instances --region "${REGION}" --db-instance-identifier "${DOC_INSTANCE_ID}"
assert_gone "premise: DB cluster ${CL_ID} still exists before the destroy" aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "${CL_ID}"

echo "==> Destroy"
DESTROY_LOG="$(mktemp)"
if ! node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose >"${DESTROY_LOG}" 2>&1; then
  tail -60 "${DESTROY_LOG}" >&2
  rm -f "${DESTROY_LOG}"
  echo "FAIL: destroy failed" >&2
  exit 1
fi
# The Aurora cluster's recorded identity is read before its delete, so that read already finds it gone.
if ! grep -qF "DescribeDBInstances confirmed DocDB DBInstance DocInstance is absent" "${DESTROY_LOG}"; then
  rm -f "${DESTROY_LOG}"
  echo "FAIL: cdkd took DeleteDBInstance's not-found for DocInstance without reading it (go-to-k/cdkd#9955)" >&2
  exit 1
fi
if grep -qF "confirmed RDS DBInstance Db is absent" "${DESTROY_LOG}"; then
  rm -f "${DESTROY_LOG}"
  echo "FAIL: cdkd read the live Db as already absent" >&2
  exit 1
fi
rm -f "${DESTROY_LOG}"
echo "    OK: cdkd confirmed the DocumentDB instance absent by a read"

assert_gone "DB instance ${DB_ID} still exists after destroy" aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${DB_ID}"
assert_gone "DB cluster ${CL_ID} still exists after destroy" aws rds describe-db-clusters --region "${REGION}" --db-cluster-identifier "${CL_ID}"
assert_gone "DocumentDB instance ${DOC_INSTANCE_ID} still exists after destroy" aws docdb describe-db-instances --region "${REGION}" --db-instance-identifier "${DOC_INSTANCE_ID}"
assert_gone "DocumentDB cluster ${DOC_ID} still exists after destroy" aws docdb describe-db-clusters --region "${REGION}" --db-cluster-identifier "${DOC_ID}"
assert_gone "echo function ${FUNCTION_NAME} still exists after destroy" aws lambda get-function --region "${REGION}" --function-name "${FUNCTION_NAME}"
assert_gone "echo role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
assert_gone "RDS subnet group ${DB_SUBNETS} still exists after destroy" aws rds describe-db-subnet-groups --region "${REGION}" --db-subnet-group-name "${DB_SUBNETS}"
assert_gone "DocumentDB subnet group ${DOC_SUBNETS} still exists after destroy" aws docdb describe-db-subnet-groups --region "${REGION}" --db-subnet-group-name "${DOC_SUBNETS}"
assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC_ID}"
for subnet in ${SUBNET_IDS}; do
  assert_gone "subnet ${subnet} still exists after destroy" aws ec2 describe-subnets --region "${REGION}" --subnet-ids "${subnet}"
done
if [ "$(aws logs describe-log-groups --region "${REGION}" --log-group-name-prefix "${LOG_GROUP}" \
  --query "length(logGroups[?logGroupName=='${LOG_GROUP}'])" --output text)" != "0" ]; then
  echo "FAIL: log group ${LOG_GROUP} still exists after destroy" >&2
  exit 1
fi
for arn in ${SECRET_ARNS}; do
  if out="$(aws secretsmanager describe-secret --region "${REGION}" --secret-id "${arn}" 2>&1)"; then
    if [ "$(jq -r '.DeletedDate // empty' <<<"${out}")" = "" ]; then
      echo "FAIL: managed secret ${arn} still exists after destroy" >&2
      exit 1
    fi
  elif ! grep -q 'ResourceNotFoundException' <<<"${out}"; then
    echo "FAIL: secret probe undetermined (${arn}): ${out}" >&2
    exit 1
  fi
done
echo "    OK: managed master-user secrets gone or scheduled for deletion"

# Automated backups take a few minutes to vanish after the delete.
count_of() { # usage: count_of <jq length path> aws ...
  local path="$1" out
  shift
  out="$("$@" --output json 2>&1)" || {
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && { echo 0; return 0; }
    echo "FAIL: listing undetermined ($*): ${out}" >&2
    return 1
  }
  jq -r "${path} | length" <<<"${out}"
}
wait_zero 900 count_of '.DBInstanceAutomatedBackups' aws rds describe-db-instance-automated-backups --region "${REGION}" --db-instance-identifier "${DB_ID}" \
  || { echo "FAIL: automated backups of ${DB_ID} remain after destroy" >&2; exit 1; }
wait_zero 900 count_of '.DBSnapshots' aws rds describe-db-snapshots --region "${REGION}" --db-instance-identifier "${DB_ID}" \
  || { echo "FAIL: snapshots of ${DB_ID} remain after destroy" >&2; exit 1; }
wait_zero 900 count_of '.DBClusterSnapshots' aws rds describe-db-cluster-snapshots --region "${REGION}" --db-cluster-identifier "${CL_ID}" \
  || { echo "FAIL: snapshots of ${CL_ID} remain after destroy" >&2; exit 1; }
wait_zero 900 count_of '.DBClusterSnapshots' aws docdb describe-db-cluster-snapshots --region "${REGION}" --db-cluster-identifier "${DOC_ID}" \
  || { echo "FAIL: snapshots of ${DOC_ID} remain after destroy" >&2; exit 1; }
echo "    OK: no automated backups or snapshots remain"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: instances, clusters, subnet groups, VPC, subnets, function, role, log group and state gone"

echo ""
echo "[verify] PASS — getatt-rds-docdb-attributes: the RDS instance / cluster and DocumentDB cluster read-only attributes match DescribeDBInstances / DescribeDBClusters in CloudFormation's shape"
