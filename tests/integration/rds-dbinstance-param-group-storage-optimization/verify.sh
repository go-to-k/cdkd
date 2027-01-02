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

STACK="CdkdRdsParamGroupStorageOptExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
DRIFT_LOG=""
DEPLOY_LOG=""
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}" "${DEPLOY_LOG:-}"
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ] && ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
    echo "WARN: cleanup: ${STACK} is not fully destroyed; its state is kept, so re-run 'cdkd destroy ${STACK}'" >&2
  elif [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

physical_id_at() { # usage: physical_id_at <constructPath>
  jq -r --arg p "$1" '[.resources[] | select(.constructPath == $p) | .physicalId] | if length == 1 then .[0] else empty end' \
    <<<"${STATE_JSON}"
}
db_field() { # usage: db_field <DescribeDBInstances member> -> its value as text
  aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${DB}" \
    --query "DBInstances[0].$1" --output text
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
DB="$(physical_id_at "${STACK}/Db/Resource")"
# An L2 ParameterGroup is synthesized only while an instance uses it, so each phase has only one
# of the two.
PG_A="$(physical_id_at "${STACK}/ParamsA/Resource" | tr '[:upper:]' '[:lower:]')"
PG_B=""
if [ -z "${DB}" ] || [ -z "${PG_A}" ]; then
  echo "FAIL: Phase 1: the state lacks the DB instance or the ParamsA record" >&2
  exit 1
fi
DBI="$(db_field DbiResourceId)"
STORAGE="$(db_field AllocatedStorage)"
GROUP="$(db_field 'DBParameterGroups[0].DBParameterGroupName' | tr '[:upper:]' '[:lower:]')"
if [ "${STORAGE}" != "20" ] || [ "${GROUP}" != "${PG_A}" ]; then
  echo "FAIL: Phase 1: live storage / group are '${STORAGE}' / '${GROUP}', want '20' / '${PG_A}'" >&2
  exit 1
fi
echo "    ok: Phase 1: ${DBI}, 20 GiB, ${PG_A}"

echo "==> Phase 2: parameter group swap + storage growth in one deploy returns during storage-optimization"
DEPLOY_LOG="$(mktemp)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --resource-timeout 'AWS::RDS::DBInstance=20m' 2>&1 | tee "${DEPLOY_LOG}"
STATUS="$(db_field DBInstanceStatus)"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
PG_B="$(physical_id_at "${STACK}/ParamsB/Resource" | tr '[:upper:]' '[:lower:]')"
if [ -z "${PG_B}" ]; then
  echo "FAIL: Phase 2: the state lacks the ParamsB record" >&2
  exit 1
fi
if [ "${STATUS}" != "storage-optimization" ]; then
  echo "FAIL: premise: the deploy returned with the instance '${STATUS}', not 'storage-optimization'; the run does not reach the wait under test" >&2
  exit 1
fi
if [ "$(db_field DbiResourceId)" != "${DBI}" ]; then
  echo "FAIL: Phase 2: the DB instance was replaced" >&2
  exit 1
fi
STORAGE="$(db_field AllocatedStorage)"
GROUP="$(db_field 'DBParameterGroups[0].DBParameterGroupName' | tr '[:upper:]' '[:lower:]')"
APPLY="$(db_field 'DBParameterGroups[0].ParameterApplyStatus')"
if [ "${STORAGE}" != "25" ] || [ "${GROUP}" != "${PG_B}" ] || [ "${APPLY}" != "in-sync" ]; then
  echo "FAIL: Phase 2: live storage / group / apply status are '${STORAGE}' / '${GROUP}' / '${APPLY}', want '25' / '${PG_B}' / 'in-sync'" >&2
  exit 1
fi
if ! grep -q "Rebooting DBInstance .* to apply its parameter group (pending-reboot)" "${DEPLOY_LOG}"; then
  if grep -q "as CloudFormation does after an update" "${DEPLOY_LOG}"; then
    echo "FAIL: Phase 2: the reboot line's wording drifted" >&2
  else
    echo "FAIL: Phase 2: cdkd did not reboot the instance for the swapped group" >&2
  fi
  exit 1
fi
assert_gone "Phase 2: the swapped-out parameter group ${PG_A} was not deleted" \
  aws rds describe-db-parameter-groups --region "${REGION}" --db-parameter-group-name "${PG_A}"
rm -f "${DEPLOY_LOG}"
echo "    ok: Phase 2: rebooted, returned in storage-optimization, same ${DBI}, 25 GiB, ${PG_B} in-sync"

echo "==> Phase 3: cdkd drift reports no drift"
DRIFT_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${DRIFT_LOG}" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/    | /' "${DRIFT_LOG}"
if [ "${DRIFT_RC}" != "0" ]; then
  echo "FAIL: Phase 3: cdkd drift exited ${DRIFT_RC}, want 0" >&2
  exit 1
fi

echo "==> Phase 3b: an update beside a pending parameter reboots although RDS refuses at first (go-to-k/cdkd#9866)"
CDKD_TEST_UPDATE=true CDKD_TEST_STATIC=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
APPLY=""
for _ in $(seq 1 30); do
  APPLY="$(db_field 'DBParameterGroups[0].ParameterApplyStatus')"
  if [ "${APPLY}" = "pending-reboot" ]; then break; fi
  sleep 10
done
if [ "${APPLY}" != "pending-reboot" ]; then
  echo "FAIL: premise: Phase 3b: the static parameter left the group '${APPLY}', want 'pending-reboot'" >&2
  exit 1
fi
DEPLOY_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_STATIC=true CDKD_TEST_INSIGHTS=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${DEPLOY_LOG}" 2>&1
INSIGHTS_RC=$?
set -e
grep -E "Rebooting DBInstance|reboot refused|InvalidDBInstanceState|Failed" "${DEPLOY_LOG}" | sed 's/^/    | /' || true
GROUP="$(db_field 'DBParameterGroups[0].DBParameterGroupName' | tr '[:upper:]' '[:lower:]')"
APPLY="$(db_field 'DBParameterGroups[0].ParameterApplyStatus')"
INSIGHTS="$(db_field PerformanceInsightsEnabled)"
if [ "${INSIGHTS_RC}" != "0" ] || [ "${GROUP}" != "${PG_B}" ] || [ "${APPLY}" != "in-sync" ] || [ "${INSIGHTS}" != "True" ]; then
  echo "FAIL: Phase 3b: exit / live group / apply status / Performance Insights are '${INSIGHTS_RC}' / '${GROUP}' / '${APPLY}' / '${INSIGHTS}', want '0' / '${PG_B}' / 'in-sync' / 'True'" >&2
  exit 1
fi
REFUSED="$(grep -c "reboot refused as not 'available'" "${DEPLOY_LOG}" || true)"
rm -f "${DEPLOY_LOG}"
echo "    ok: Phase 3b: in-sync, Performance Insights on, ${REFUSED} refused reboot(s) waited out"

echo "==> Phase 4: remove the parameter group, which RDS keeps attached (go-to-k/cdkd#9325)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_STATIC=true CDKD_TEST_INSIGHTS=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
REMOVAL_RC=$?
set -e
GROUP="$(db_field 'DBParameterGroups[0].DBParameterGroupName' | tr '[:upper:]' '[:lower:]')"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
KEPT="$(physical_id_at "${STACK}/ParamsB/Resource" | tr '[:upper:]' '[:lower:]')"
if [ "${REMOVAL_RC}" != "2" ] || [ "${GROUP}" != "${PG_B}" ] || [ "${KEPT}" != "${PG_B}" ]; then
  echo "FAIL: premise: Phase 4: exit / live group / recorded group are '${REMOVAL_RC}' / '${GROUP}' / '${KEPT}', want '2' / '${PG_B}' / '${PG_B}'" >&2
  exit 1
fi
echo "    ok: Phase 4: ${PG_B} is still attached and its record is kept"

echo "==> Phase 5: one destroy deletes the instance first, then the kept group"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "DB instance ${DB} leaked" aws rds describe-db-instances --region "${REGION}" --db-instance-identifier "${DB}"
for g in "${PG_A}" "${PG_B}"; do
  assert_gone "parameter group ${g} leaked" aws rds describe-db-parameter-groups --region "${REGION}" --db-parameter-group-name "${g}"
done
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
if [ "${REFUSED}" = "0" ]; then
  echo "FAIL: premise: Phase 3b: RDS took the first reboot, so the run did not reach the wait under test; every other phase passed" >&2
  exit 1
fi
echo "PASS: rds-dbinstance-param-group-storage-optimization"
