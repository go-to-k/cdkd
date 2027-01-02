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

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdDatabaseNameCaseExample"
REGION="${AWS_REGION:-us-east-1}"
export CDK_DEFAULT_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_JSON=""
PROXY_LOG_GROUP="/aws/rds/proxy/cdkdnamecase-proxy"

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
delete_proxy_log_group() { # RDS makes it for the proxy and leaves it behind
  local out
  if out="$(aws logs delete-log-group --log-group-name "${PROXY_LOG_GROUP}" --region "${REGION}" 2>&1)"; then return 0; fi
  grep -q 'ResourceNotFoundException' <<<"${out}" ||
    echo "WARN: could not delete log group ${PROXY_LOG_GROUP}; delete it by hand: ${out}" >&2
}
CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP}" = "1" ]; then return 0; fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local out
  if out="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" 2>&1)"; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes ||
      echo "WARN: state destroy failed: s3://${STATE_BUCKET}/${STATE_KEY} is kept, and resources of ${STACK} may remain" >&2
  elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    echo "WARN: could not read s3://${STATE_BUCKET}/${STATE_KEY}, so resources of ${STACK} may remain: ${out}" >&2
  fi
  delete_proxy_log_group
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
# Logical id, its alarm (or -), the list command, and the answer's list, name and identity (or -).
NAMED="
Db|DbAlarm|rds describe-db-instances|DBInstances|DBInstanceIdentifier|DbiResourceId
Aurora|AuroraAlarm|rds describe-db-clusters|DBClusters|DBClusterIdentifier|DbClusterResourceId
Docdb|DocdbAlarm|docdb describe-db-clusters|DBClusters|DBClusterIdentifier|DbClusterResourceId
DocdbInstance|DocdbInstanceAlarm|docdb describe-db-instances|DBInstances|DBInstanceIdentifier|DbiResourceId
Neptune|NeptuneAlarm|neptune describe-db-clusters|DBClusters|DBClusterIdentifier|DbClusterResourceId
NeptuneInstance|NeptuneInstanceAlarm|neptune describe-db-instances|DBInstances|DBInstanceIdentifier|DbiResourceId
Cache|CacheAlarm|elasticache describe-cache-clusters|CacheClusters|CacheClusterId|CacheClusterCreateTime
Proxy|ProxyAlarm|rds describe-db-proxies|DBProxies|DBProxyName|CreatedDate
ProxyEndpoint|EndpointAlarm|rds describe-db-proxy-endpoints|DBProxyEndpoints|DBProxyEndpointName|CreatedDate
RdsGroup|-|rds describe-db-subnet-groups|DBSubnetGroups|DBSubnetGroupName|-
DocdbGroup|-|docdb describe-db-subnet-groups|DBSubnetGroups|DBSubnetGroupName|-
NeptuneGroup|-|neptune describe-db-subnet-groups|DBSubnetGroups|DBSubnetGroupName|-
CacheGroup|-|elasticache describe-cache-subnet-groups|CacheSubnetGroups|CacheSubnetGroupName|-
RdsParams|-|rds describe-db-parameter-groups|DBParameterGroups|DBParameterGroupName|-
AuroraParams|-|rds describe-db-cluster-parameter-groups|DBClusterParameterGroups|DBClusterParameterGroupName|-
RdsOptions|-|rds describe-option-groups|OptionGroupsList|OptionGroupName|-
DocdbParams|-|docdb describe-db-cluster-parameter-groups|DBClusterParameterGroups|DBClusterParameterGroupName|-
NeptuneParams|-|neptune describe-db-cluster-parameter-groups|DBClusterParameterGroups|DBClusterParameterGroupName|-
NeptuneInstanceParams|-|neptune describe-db-parameter-groups|DBParameterGroups|DBParameterGroupName|-
DaxParams|-|dax describe-parameter-groups|ParameterGroups|ParameterGroupName|-
DaxGroup|-|dax describe-subnet-groups|SubnetGroups|SubnetGroupName|-
RedshiftParams|-|redshift describe-cluster-parameter-groups|ParameterGroups|ParameterGroupName|-
"
lower() { tr '[:upper:]' '[:lower:]' <<<"$1"; }
stored_names() { # usage: stored_names "<list command>" <list> <name>
  # shellcheck disable=SC2086
  aws $1 --region "${REGION}" --query "$2[].$3" --output text | tr '\t' '\n'
}
assert_names() {
  local logical alarm list items field identity name names rows=0
  while IFS='|' read -r logical alarm list items field identity; do
    [ -n "${logical}" ] || continue
    rows=$((rows + 1))
    name="$(pid "${logical}")"
    expect "the lower-case form of ${logical}'s declared name" "${name}" "$(lower "CdkdNameCase-${logical}")"
    names="$(stored_names "${list}" "${items}" "${field}")"
    grep -qxF -- "${name}" <<<"${names}" || { echo "FAIL: AWS stores no ${logical} named '${name}'" >&2; exit 1; }
    [ "${alarm}" = "-" ] || expect "the dimension of ${alarm}" \
      "$(aws cloudwatch describe-alarms --alarm-names "$(pid "${alarm}")" --region "${REGION}" --query 'MetricAlarms[0].Dimensions[0].Value' --output text)" "${name}"
  done <<<"${NAMED}"
  expect "the number of names checked" "${rows}" "22"
}
identities() { # what AWS assigned to each database, cache and proxy when it made it
  local logical alarm list items field identity name found
  while IFS='|' read -r logical alarm list items field identity; do
    [ -n "${logical}" ] && [ "${identity}" != "-" ] || continue
    name="$(lower "CdkdNameCase-${logical}")"
    # shellcheck disable=SC2086
    found="$(aws ${list} --region "${REGION}" --query "${items}[?${field}=='${name}'].${identity} | [0]" --output text)"
    [ -n "${found}" ] && [ "${found}" != "None" ] || { echo "FAIL: AWS gives no ${identity} for ${name}" >&2; exit 1; }
    echo "${logical} ${found}"
  done <<<"${NAMED}"
}
phase_tag() {
  aws rds describe-db-instances --db-instance-identifier "$(pid Db)" --region "${REGION}" --query 'DBInstances[0].TagList[?Key==`phase`].Value | [0]' --output text
}
# The cluster parameter group must match the version a cluster without one gets.
CDKD_TEST_AURORA_FAMILY="$(aws rds describe-db-engine-versions --engine aurora-postgresql --default-only --region "${REGION}" --query 'DBEngineVersions[0].DBParameterGroupFamily' --output text)"
export CDKD_TEST_AURORA_FAMILY

echo "==> Phase 1: deploy names with upper-case letters"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
assert_names
assert_settled "the create" false
CREATED="$(identities)"
expect "the tag of Db" "$(phase_tag)" "one"

echo "==> Phase 2: update in place under the same names"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
assert_names
expect "what the update left in place" "$(identities)" "${CREATED}"
expect "the tag of Db" "$(phase_tag)" "two"
expect "the threshold of DbAlarm" \
  "$(aws cloudwatch describe-alarms --alarm-names "$(pid DbAlarm)" --region "${REGION}" --query 'MetricAlarms[0].Threshold' --output text)" "90.0"
assert_settled "the update" true

echo "==> Phase 3: groups an older version recorded in the declared case, two under renamed constructs"
# An older record and its readers spell the name as the template does.
printf '%s' "${STATE_JSON}" | python3 -c "
import json, sys
s = json.load(sys.stdin)
names = {n.lower(): n for n in ('CdkdNameCase-CacheGroup', 'CdkdNameCase-DaxGroup', 'CdkdNameCase-DocdbGroup')}
def old(v):
    if isinstance(v, dict): return {k: old(x) for k, x in v.items()}
    if isinstance(v, list): return [old(x) for x in v]
    return names.get(v, v) if isinstance(v, str) else v
for r in s['resources'].values():
    for k in ('physicalId', 'properties', 'attributes'):
        if k in r: r[k] = old(r[k])
json.dump(s, sys.stdout)
" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --content-type application/json --only-show-errors
load_state
expect "the older record of DaxGroup" "$(pid DaxGroup)" "CdkdNameCase-DaxGroup"
# Only the group phase 2 left carries this tag; a re-created one would not.
CACHE_GROUP_ARN="$(aws elasticache describe-cache-subnet-groups --cache-subnet-group-name cdkdnamecase-cachegroup --region "${REGION}" --query 'CacheSubnetGroups[0].ARN' --output text)"
aws elasticache add-tags-to-resource --resource-name "${CACHE_GROUP_ARN}" --tags Key=kept,Value=yes --region "${REGION}" >/dev/null
export CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true
if ! IMPORT_OUT="$(node "${LOCAL_DIST}" import "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes \
  --resource CacheGroupRenamed=cdkdnamecase-cachegroup --resource DaxGroupRenamed=cdkdnamecase-daxgroup 2>&1)"; then
  echo "${IMPORT_OUT}" >&2
  echo "FAIL: the import of the renamed groups failed" >&2
  exit 1
fi
echo "${IMPORT_OUT}"
! grep -qE 'differs? from the template in AWS.*SubnetGroupName' <<<"${IMPORT_OUT}" || { echo "FAIL: the import reports a name that differs only in case" >&2; exit 1; }
load_state
for group in CacheGroup DaxGroup; do
  expect "the imported record of ${group}Renamed" "$(pid "${group}Renamed")" "CdkdNameCase-${group}"
done
# The old DaxGroup row stays in the declared case, so only a match that ignores case keeps the group.
printf '%s' "${STATE_JSON}" | python3 -c "
import json, sys
s = json.load(sys.stdin)
row = s['resources']['DaxGroupRenamed']
row['physicalId'] = row['physicalId'].lower()
row['attributes'] = {k: v.lower() if v == 'CdkdNameCase-DaxGroup' else v for k, v in (row.get('attributes') or {}).items()}
json.dump(s, sys.stdout)
" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --content-type application/json --only-show-errors
load_state
expect "the two records of one DAX subnet group" "$(pid DaxGroup) $(pid DaxGroupRenamed)" "CdkdNameCase-DaxGroup cdkdnamecase-daxgroup"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
expect "the record of CacheGroupRenamed" "$(pid CacheGroupRenamed)" "CdkdNameCase-CacheGroup"
expect "the record of DaxGroupRenamed" "$(pid DaxGroupRenamed)" "cdkdnamecase-daxgroup"
for group in CacheGroup DaxGroup; do
  expect "whether state still has ${group}" "$(read_state "'${group}' in s['resources']")" "False"
done
expect "the tag of the cache subnet group" \
  "$(aws elasticache list-tags-for-resource --resource-name "${CACHE_GROUP_ARN}" --region "${REGION}" --query 'TagList[?Key==`kept`].Value | [0]' --output text)" "yes"
expect "the DAX subnet group in AWS" \
  "$(aws dax describe-subnet-groups --subnet-group-names cdkdnamecase-daxgroup --region "${REGION}" --query 'SubnetGroups[0].SubnetGroupName' --output text)" "cdkdnamecase-daxgroup"
expect "what the rename left in place" "$(identities)" "${CREATED}"
# A cluster create finds its subnet group by the stored name only.
expect "the subnet group of a cluster added later" \
  "$(aws docdb describe-db-clusters --db-cluster-identifier "$(pid DocdbLater)" --region "${REGION}" --query 'DBClusters[0].DBSubnetGroup' --output text)" "cdkdnamecase-docdbgroup"
assert_settled "the rename" true

echo "==> Phase 4: destroy"
VPC="$(pid Vpc8378EB38)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
while IFS='|' read -r logical alarm list items field identity; do
  [ -n "${logical}" ] || continue
  names="$(stored_names "${list}" "${items}" "${field}")"
  ! grep -qi -- '^cdkdnamecase-' <<<"${names}" || { echo "FAIL: ${logical} still exists after destroy: ${names}" >&2; exit 1; }
done <<<"${NAMED}"
delete_proxy_log_group
assert_gone "log group ${PROXY_LOG_GROUP} still exists after destroy" aws logs list-tags-log-group --log-group-name "${PROXY_LOG_GROUP}" --region "${REGION}"
assert_gone "VPC ${VPC} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "[verify] PASS — names with upper-case letters recorded, read by alarms, updated and destroyed as AWS stores them"
