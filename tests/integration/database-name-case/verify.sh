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
assert_gone_eventually() { # usage: as assert_gone; a deleted secret can answer for a while
  local desc="$1"
  shift
  for _ in $(seq 1 24); do
    if gone_probe "$@"; then return 0; fi
    sleep 5
  done
  assert_gone "${desc}" "$@"
}
cd "$(dirname "$0")"

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdDatabaseNameCaseExample"
REGION="${AWS_REGION:-us-east-1}"
export CDK_DEFAULT_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_JSON=""

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

read_state() { # $1 = python expression over `s`, the state in STATE_JSON
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
load_state() {
  STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
}
pid() { # $1 = logical id
  read_state "s['resources']['$1']['physicalId']"
}
CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP}" = "1" ]; then return 0; fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" 2>/dev/null)"; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes ||
      echo "WARN: state destroy failed: s3://${STATE_BUCKET}/${STATE_KEY} is kept, and resources of ${STACK} may remain" >&2
  fi
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

expect() { # usage: expect "<what>" "<actual>" "<expected>"
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
}
assert_settled() { # usage: assert_settled <phase> <CDKD_TEST_UPDATE value>
  local out
  out="$(CDKD_TEST_UPDATE="$2" node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --fail 2>&1)" ||
    { echo "${out}"; echo "FAIL: diff after $1 reports a change" >&2; exit 1; }
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" 2>&1)" ||
    { echo "${out}"; echo "FAIL: drift after $1 is not clean" >&2; exit 1; }
}
# Logical id, its alarm (or -), and the command that lists the names AWS stores.
NAMED="
Db|DbAlarm|rds describe-db-instances --query DBInstances[].DBInstanceIdentifier
Aurora|AuroraAlarm|rds describe-db-clusters --query DBClusters[].DBClusterIdentifier
Docdb|DocdbAlarm|docdb describe-db-clusters --query DBClusters[].DBClusterIdentifier
DocdbInstance|DocdbInstanceAlarm|docdb describe-db-instances --query DBInstances[].DBInstanceIdentifier
Neptune|NeptuneAlarm|neptune describe-db-clusters --query DBClusters[].DBClusterIdentifier
NeptuneInstance|NeptuneInstanceAlarm|neptune describe-db-instances --query DBInstances[].DBInstanceIdentifier
Cache|CacheAlarm|elasticache describe-cache-clusters --query CacheClusters[].CacheClusterId
Proxy|ProxyAlarm|rds describe-db-proxies --query DBProxies[].DBProxyName
ProxyEndpoint|EndpointAlarm|rds describe-db-proxy-endpoints --query DBProxyEndpoints[].DBProxyEndpointName
RdsGroup|-|rds describe-db-subnet-groups --query DBSubnetGroups[].DBSubnetGroupName
DocdbGroup|-|docdb describe-db-subnet-groups --query DBSubnetGroups[].DBSubnetGroupName
NeptuneGroup|-|neptune describe-db-subnet-groups --query DBSubnetGroups[].DBSubnetGroupName
CacheGroup|-|elasticache describe-cache-subnet-groups --query CacheSubnetGroups[].CacheSubnetGroupName
"
stored_names() { # $1 = the list command of a NAMED row
  # shellcheck disable=SC2086
  aws $1 --region "${REGION}" --output text | tr '\t' '\n'
}
assert_names() {
  local logical alarm list name names rows=0
  while IFS='|' read -r logical alarm list; do
    [ -n "${logical}" ] || continue
    rows=$((rows + 1))
    name="$(pid "${logical}")"
    expect "the lower-case form of ${logical}'s declared name" "${name}" \
      "$(printf 'CdkdNameCase-%s' "${logical}" | tr '[:upper:]' '[:lower:]')"
    names="$(stored_names "${list}")"
    grep -qxF -- "${name}" <<<"${names}" || { echo "FAIL: AWS stores no ${logical} named '${name}'" >&2; exit 1; }
    [ "${alarm}" = "-" ] || expect "the dimension of ${alarm}" \
      "$(aws cloudwatch describe-alarms --alarm-names "$(pid "${alarm}")" --region "${REGION}" --query 'MetricAlarms[0].Dimensions[0].Value' --output text)" "${name}"
  done <<<"${NAMED}"
  expect "the number of names checked" "${rows}" "13"
}
created() {
  aws rds describe-db-instances --db-instance-identifier "$(pid Db)" --region "${REGION}" --query 'DBInstances[0].[DbiResourceId, TagList[?Key==`phase`].Value | [0]]' --output text
  aws rds describe-db-proxies --db-proxy-name "$(pid Proxy)" --region "${REGION}" --query 'DBProxies[0].CreatedDate' --output text
}

echo "==> Phase 1: deploy names with upper-case letters"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
assert_names
assert_settled "the create" false
CREATED="$(created)"

echo "==> Phase 2: update in place under the same names"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
assert_names
expect "what the update left in place" "$(created)" "$(sed 's/one$/two/' <<<"${CREATED}")"
expect "the threshold of DbAlarm" \
  "$(aws cloudwatch describe-alarms --alarm-names "$(pid DbAlarm)" --region "${REGION}" --query 'MetricAlarms[0].Threshold' --output text)" "90.0"
assert_settled "the update" true

echo "==> Phase 3: destroy"
VPC="$(pid Vpc8378EB38)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
while IFS='|' read -r logical alarm list; do
  [ -n "${logical}" ] || continue
  names="$(stored_names "${list}")"
  ! grep -qi -- '^cdkdnamecase-' <<<"${names}" || { echo "FAIL: ${logical} still exists after destroy: ${names}" >&2; exit 1; }
done <<<"${NAMED}"
assert_gone "VPC ${VPC} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "[verify] PASS — names with upper-case letters recorded, read by alarms, updated and destroyed as AWS stores them"
