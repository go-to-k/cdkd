#!/usr/bin/env bash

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

cd "$(dirname "$0")"
# shellcheck source=/dev/null
. ../s3-versions.sh

STACK="CdkdRdsLateAppliedUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
NAME="cdkdrdslateappliedupdateexample"
DB_ID="${NAME}-db"
DB_SUBNETS="${NAME}-db"
SECRET_NAME="${STACK}-db"
VPC_NAME="${STACK}-vpc"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

cleanup() {
  echo "==> Cleanup"
  set +eu
  destroy_rc=0
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  # Delete the instance first, then its subnet group, then the VPC: RDS releases the instance's
  # network interfaces some minutes after the delete.
  aws rds delete-db-instance --region "${REGION}" --db-instance-identifier "${DB_ID}" \
    --skip-final-snapshot --delete-automated-backups >/dev/null 2>&1
  aws rds wait db-instance-deleted --region "${REGION}" --db-instance-identifier "${DB_ID}" >/dev/null 2>&1
  aws rds delete-db-subnet-group --region "${REGION}" --db-subnet-group-name "${DB_SUBNETS}" >/dev/null 2>&1
  for vpc in $(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${VPC_NAME}" \
    --query 'Vpcs[].VpcId' --output text); do
    for subnet in $(aws ec2 describe-subnets --region "${REGION}" --filters "Name=vpc-id,Values=${vpc}" \
      --query 'Subnets[].SubnetId' --output text); do
      for _ in $(seq 1 40); do
        aws ec2 delete-subnet --region "${REGION}" --subnet-id "${subnet}" >/dev/null 2>&1 && break
        sleep 30
      done
    done
    aws ec2 delete-vpc --region "${REGION}" --vpc-id "${vpc}" >/dev/null 2>&1
  done
  aws secretsmanager delete-secret --region "${REGION}" --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
db_json() {
  aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${DB_ID}" \
    --query 'DBInstances[0]' --output json
}
cdkd() { # usage: cdkd <command> [flags...]
  local command="$1"
  shift
  node "${LOCAL_DIST}" "${command}" "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" 2>&1
}

# Until RDS holds `class` and `storage` with nothing pending. `storage-optimization` counts: the
# values are applied, and it lasts for hours.
wait_applied() { # usage: wait_applied <class> <storage>
  local db
  for _ in $(seq 1 120); do
    db="$(db_json)"
    if jq -e --arg c "$1" --arg s "$2" '.DBInstanceClass == $c and .StorageType == $s
        and (.DBInstanceStatus | IN("available", "storage-optimization"))
        and ((.PendingModifiedValues // {}) == {})' <<<"${db}" >/dev/null; then
      echo "    OK: RDS holds $1 and $2"
      return 0
    fi
    sleep 10
  done
  echo "FAIL: RDS never held $1 and $2: ${db}" >&2
  exit 1
}

assert_no_drift() { # usage: assert_no_drift <when>
  local out
  if ! out="$(cdkd drift)"; then
    echo "FAIL: drift after $1 reports the deploy itself:" >&2
    echo "${out}" >&2
    exit 1
  fi
  if ! grep -q 'no drift detected' <<<"${out}"; then
    echo "FAIL: drift after $1 is not clean: ${out}" >&2
    exit 1
  fi
  echo "    OK: no drift after $1"
}

aws secretsmanager create-secret --region "${REGION}" --name "${SECRET_NAME}" \
  --secret-string "{\"password\":\"Integ$(openssl rand -hex 12)\"}" >/dev/null

echo "==> Phase 1: deploy db.t4g.micro on gp2"
PHASE=base cdkd deploy --yes
ROUTE="$(state_json | jq -r '.resources.Db.provisionedBy // "<absent>"')"
[ "${ROUTE}" = "sdk" ] || { echo "FAIL: the RDS instance was provisioned by '${ROUTE}', not the SDK provider" >&2; exit 1; }
VPC_ID="$(state_json | jq -r '.outputs.VpcId // empty')"
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: VpcId output '${VPC_ID}'" >&2; exit 1 ;; esac
CREATED="$(db_json | jq -r '.DbiResourceId')"

echo "==> Phase 2: deploy db.t4g.small on gp3; RDS applies it after the deploy"
OUT="$(PHASE=class-storage cdkd deploy --yes)" || { echo "FAIL: deploy: ${OUT}" >&2; exit 1; }
echo "${OUT}"
if [ "$(db_json | jq -r '.DBInstanceClass')" != "db.t4g.micro" ]; then
  echo "FAIL: fixture premise: RDS applied the class before the deploy returned, so nothing here was late" >&2
  exit 1
fi
if grep -q 'still shows the previous' <<<"${OUT}"; then
  echo "FAIL: the deploy warns about a value RDS is still applying" >&2
  exit 1
fi
if ! state_json | jq -e '.resources.Db | (.unsettledProperties // []) == []
    and .observedProperties.DBInstanceClass == "db.t4g.small"
    and .observedProperties.StorageType == "gp3"' >/dev/null; then
  echo "FAIL: the record: $(state_json | jq -c '.resources.Db | {unsettledProperties, class: .observedProperties.DBInstanceClass, storage: .observedProperties.StorageType}')" >&2
  exit 1
fi
echo "    OK: the baseline holds the sent values"
wait_applied db.t4g.small gp3
assert_no_drift "a late applied class and storage type"

echo "==> Phase 3: deploy db.t4g.micro with --no-wait"
PHASE=class-back cdkd deploy --yes --no-wait
[ "$(db_json | jq -r '.DBInstanceClass')" = "db.t4g.small" ] || { echo "FAIL: fixture premise: RDS applied the class before the --no-wait deploy returned" >&2; exit 1; }
wait_applied db.t4g.micro gp3
assert_no_drift "a late applied class under --no-wait"
OUT="$(cdkd drift --revert --yes)" || { echo "FAIL: drift --revert: ${OUT}" >&2; exit 1; }
sleep 10
if ! db_json | jq -e '.DBInstanceClass == "db.t4g.micro" and ((.PendingModifiedValues // {}) == {})' >/dev/null; then
  echo "FAIL: drift --revert undid the deploy: $(db_json | jq -c '{DBInstanceStatus, DBInstanceClass, PendingModifiedValues}')" >&2
  exit 1
fi
echo "    OK: drift --revert sends nothing"

echo "==> Phase 4: a failed switch to a managed password rolls back"
if OUT="$(PHASE=managed-fail cdkd deploy --yes --verbose)"; then
  echo "FAIL: the deploy with a refused queue succeeded: ${OUT}" >&2
  exit 1
fi
# A verbose line has colour codes between its words.
OUT="$(perl -pe 's/\e\[[0-9;]*m//g' <<<"${OUT}")"
grep -v DEBUG <<<"${OUT}" || true
if ! grep -qF 'Db (AWS::RDS::DBInstance) updated' <<<"${OUT}"; then
  echo "FAIL: fixture premise: the switch to a managed password did not succeed, so nothing was rolled back" >&2
  exit 1
fi
if ! grep -qF 'Rollback: Db restored successfully' <<<"${OUT}"; then
  echo "FAIL: the rollback did not restore the instance while RDS was changing the master password (go-to-k/cdkd#9093)" >&2
  exit 1
fi
if ! grep -qF "refused as not 'available'" <<<"${OUT}"; then
  echo "FAIL: fixture premise: RDS refused no modify of the rollback, so cdkd had nothing to wait for" >&2
  exit 1
fi
MANAGED=""
for _ in $(seq 1 60); do
  MANAGED="$(db_json | jq -r '.MasterUserSecret.SecretArn // empty')"
  [ -z "${MANAGED}" ] && break
  sleep 10
done
[ -z "${MANAGED}" ] || { echo "FAIL: RDS still manages the master password after the rollback" >&2; exit 1; }
state_json | jq -e '.resources.Db.properties | has("ManageMasterUserPassword") | not' >/dev/null ||
  { echo "FAIL: the record still holds ManageMasterUserPassword" >&2; exit 1; }
wait_applied db.t4g.micro gp3
assert_no_drift "the rollback of a password mode switch"
[ "$(db_json | jq -r '.DbiResourceId')" = "${CREATED}" ] || { echo "FAIL: the instance was replaced" >&2; exit 1; }

echo "==> Phase 5: destroy"
cdkd destroy --force
assert_gone "DB instance ${DB_ID} still exists after destroy" aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${DB_ID}"
assert_gone "RDS subnet group ${DB_SUBNETS} still exists after destroy" aws rds describe-db-subnet-groups --region "${REGION}" --db-subnet-group-name "${DB_SUBNETS}"
assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC_ID}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rds-late-applied-update state teardown"
echo "    OK: instance, subnet group, VPC and state gone"

echo ""
echo "[verify] PASS — rds-late-applied-update: an RDS update applied after the deploy is not drift, and a rollback waits for the master password change"
