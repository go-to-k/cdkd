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

STACK="CdkdDeclaredEmptyListsExample"
REGION="${AWS_REGION:-us-east-1}"
export CDK_DEFAULT_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_JSON=""
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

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
empty_trail_bucket() { # CloudTrail writes a marker object when a trail is created
  local bucket
  bucket="$(printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; print(json.load(sys.stdin)['resources'].get('TrailBucket', {}).get('physicalId', ''))")"
  case "${bucket}" in
    cdkddeclaredemptylists?*) aws s3 rm "s3://${bucket}" --recursive --region "${REGION}" >/dev/null ;;
    *) echo "WARN: teardown sweep refused: trail bucket '${bucket}' is not this stack's" >&2 ;;
  esac
}

CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP}" = "1" ]; then return 0; fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" 2>/dev/null)"; then
    empty_trail_bucket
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
assert_applied() { # usage: assert_applied <phase>
  local id
  for id in Budget Trail; do
    expect "what AWS does not show of ${id} after $1" "$(read_state "(s['resources']['${id}'].get('sentUnshownKeys') or []) + (s['resources']['${id}'].get('unsettledProperties') or [])")" "[]"
  done
}
assert_settled() { # usage: assert_settled <phase> <CDKD_TEST_UPDATE value>
  local out
  out="$(CDKD_TEST_UPDATE="$2" node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --fail 2>&1)" ||
    { echo "${out}"; echo "FAIL: diff after $1 reports a change" >&2; exit 1; }
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" 2>&1)" ||
    { echo "${out}"; echo "FAIL: drift after $1 is not clean" >&2; exit 1; }
}
table() { # usage: table <logical id> <query under Table>
  aws dynamodb describe-table --table-name "$(pid "$1")" --region "${REGION}" --query "Table.$2" --output text
}
website() {
  aws s3api get-bucket-website --bucket "$(pid WebsiteBucket)" --region "${REGION}" --query '[IndexDocument.Suffix, RoutingRules]' --output text
}
group() {
  aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "$(pid Group)" --region "${REGION}" --query 'AutoScalingGroups[0].DefaultCooldown' --output text
}
retained() {
  aws dlm get-lifecycle-policy --policy-id "$(pid Policy)" --region "${REGION}" --query 'Policy.PolicyDetails.Schedules[0].RetainRule.Count' --output text
}

vector_indexes() {
  aws dynamodb describe-table --table-name "$(pid IndexedTable)" --region "${REGION}" --query 'sort(Table.VectorIndexes[].IndexName) | join(`,`, @)' --output text
}
insights() {
  aws cloudtrail get-insight-selectors --trail-name "$(pid Trail)" --region "${REGION}" --query 'sort(InsightSelectors[].InsightType) | join(`,`, @)' --output text
}
budget() { # usage: budget <query under Budget>
  aws budgets describe-budget --account-id "${ACCOUNT}" --budget-name "$(pid Budget)" --show-filter-expression --region us-east-1 --query "Budget.$1" --output text
}

cache_created() {
  aws elasticache describe-cache-clusters --cache-cluster-id "$(pid Cache)" --region "${REGION}" --query 'CacheClusters[0].CacheClusterCreateTime' --output text
}
gateway() {
  aws ec2 describe-nat-gateways --nat-gateway-ids "$(pid Nat)" --region "${REGION}" --query "NatGateways[0].[State, Tags[?Key=='phase'].Value | [0]]" --output text
}
service() {
  aws servicediscovery get-service --id "$(pid Service)" --region "${REGION}" --query 'Service.Type' --output text
}

echo "==> Phase 1: deploy every list empty"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
TABLE_CREATED="$(table Table CreationDateTime)"
GLOBAL_CREATED="$(table GlobalTable CreationDateTime)"
expect "the table's index list" "$(table Table GlobalSecondaryIndexes)" "None"
expect "the indexed table's indexes" \
  "$(table IndexedTable '[GlobalSecondaryIndexes[0].IndexName, LocalSecondaryIndexes[0].IndexName]')" "$(printf 'by-owner\tby-date')"
expect "the secret's replicas" \
  "$(aws secretsmanager describe-secret --secret-id "$(pid Secret)" --region "${REGION}" --query 'ReplicationStatus' --output text)" "None"
expect "the website" "$(website)" "$(printf 'index.html\tNone')"
expect "the group's cooldown" "$(group)" "60"
expect "the policy's retention" "$(retained)" "1"
expect "the cache cluster" \
  "$(aws elasticache describe-cache-clusters --cache-cluster-id "$(pid Cache)" --region "${REGION}" --query 'CacheClusters[0].CacheClusterStatus' --output text)" "available"
expect "the vector indexes" "$(vector_indexes)" "by-vector"
expect "the trail's insights" "$(insights)" "ApiCallRateInsight"
expect "the budget's filter" "$(budget 'FilterExpression.Not.Dimensions.Values[0]')" "us-east-1"
expect "the budget's limit" "$(budget 'to_number(BudgetLimit.Amount)')" "1000.0"
CACHE_CREATED="$(cache_created)"; NAT="$(pid Nat)"; SERVICE="$(pid Service)"
expect "the NAT gateway" "$(gateway)" "$(printf 'available\tone')"
expect "the Cloud Map service" "$(service)" "HTTP"
expect "the group's members" "$(aws iam get-group --group-name "$(pid Members)" --query 'length(Users)' --output text)" "0"
# What the template declares stays in state, or the next diff would report the list.
expect "the recorded index list" "$(read_state "s['resources']['Table']['properties']['GlobalSecondaryIndexes']")" "[]"
expect "the recorded routing rules" "$(read_state "s['resources']['WebsiteBucket']['properties']['WebsiteConfiguration']['RoutingRules']")" "[]"
expect "the recorded trail tags" "$(read_state "s['resources']['Trail']['properties']['Tags']")" "[]"
assert_settled "the create" false

echo "==> Phase 2: update beside the empty lists, and add an index with an empty NonKeyAttributes"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
expect "the table's index" "$(table Table 'GlobalSecondaryIndexes[0].IndexName')" "by-owner"
expect "the global table's index" "$(table GlobalTable 'GlobalSecondaryIndexes[0].IndexName')" "by-owner"
expect "the website" "$(website)" "$(printf 'home.html\tNone')"
expect "the group's cooldown" "$(group)" "120"
expect "the policy's retention" "$(retained)" "2"
expect "the NAT gateway" "$(gateway)" "$(printf 'available\ttwo')"
expect "the vector indexes" "$(vector_indexes)" "by-vector,by-vector-two"
expect "the trail's insights" "$(insights)" "ApiCallRateInsight,ApiErrorRateInsight"
expect "the budget's limit" "$(budget 'to_number(BudgetLimit.Amount)')" "2000.0"
expect "the budget's filter" "$(budget 'FilterExpression.Not.Dimensions.Values[0]')" "us-east-1"
expect "the NAT gateway's id" "$(pid Nat)" "${NAT}"
expect "the Cloud Map service's id" "$(pid Service)" "${SERVICE}"
# The update removes the cache's empty SnapshotArns, which must not replace it.
expect "the cache's creation time" "$(cache_created)" "${CACHE_CREATED}"
assert_applied "the update"
assert_settled "the update" true

echo "==> Phase 3: empty the index list again, and declare omitted lists empty"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
expect "the table's index list" "$(table Table GlobalSecondaryIndexes)" "None"
expect "the global table's index list" "$(table GlobalTable GlobalSecondaryIndexes)" "None"
expect "the table's creation time" "$(table Table CreationDateTime)" "${TABLE_CREATED}"
expect "the global table's creation time" "$(table GlobalTable CreationDateTime)" "${GLOBAL_CREATED}"
expect "the cache's creation time" "$(cache_created)" "${CACHE_CREATED}"
assert_applied "emptying the list"
assert_settled "emptying the list" false

echo "==> Phase 4: destroy"
TABLE_NAME="$(pid Table)"; GLOBAL_NAME="$(pid GlobalTable)"; WEBSITE="$(pid WebsiteBucket)"; POLICY="$(pid Policy)"; CACHE="$(pid Cache)"
INDEXED="$(pid IndexedTable)"; TRAIL="$(pid Trail)"; TRAIL_BUCKET="$(pid TrailBucket)"; VPC="$(pid Vpc)"
MEMBERS="$(pid Members)"; BUDGET="$(pid Budget)"
SECRET="$(pid Secret)"; GROUP="$(pid Group)"; NAMESPACE="$(pid Namespace)"; TEMPLATE="$(pid LaunchTemplate)"
empty_trail_bucket
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
assert_gone "table ${TABLE_NAME} still exists after destroy" aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}"
assert_gone "global table ${GLOBAL_NAME} still exists after destroy" aws dynamodb describe-table --table-name "${GLOBAL_NAME}" --region "${REGION}"
assert_gone "bucket ${WEBSITE} still exists after destroy" aws s3api head-bucket --bucket "${WEBSITE}" --region "${REGION}"
assert_gone "lifecycle policy ${POLICY} still exists after destroy" aws dlm get-lifecycle-policy --policy-id "${POLICY}" --region "${REGION}"
assert_gone "table ${INDEXED} still exists after destroy" aws dynamodb describe-table --table-name "${INDEXED}" --region "${REGION}"
assert_gone "budget ${BUDGET} still exists after destroy" aws budgets describe-budget --account-id "${ACCOUNT}" --budget-name "${BUDGET}" --region us-east-1
assert_gone "trail ${TRAIL} still exists after destroy" aws cloudtrail get-trail --name "${TRAIL}" --region "${REGION}"
assert_gone "bucket ${TRAIL_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${TRAIL_BUCKET}" --region "${REGION}"
assert_gone "VPC ${VPC} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
assert_gone "Cloud Map service ${SERVICE} still exists after destroy" aws servicediscovery get-service --id "${SERVICE}" --region "${REGION}"
assert_gone "group ${MEMBERS} still exists after destroy" aws iam get-group --group-name "${MEMBERS}"
assert_gone "Cloud Map namespace ${NAMESPACE} still exists after destroy" aws servicediscovery get-namespace --id "${NAMESPACE}" --region "${REGION}"
assert_gone "launch template ${TEMPLATE} still exists after destroy" aws ec2 describe-launch-templates --launch-template-ids "${TEMPLATE}" --region "${REGION}"
assert_gone_eventually "secret ${SECRET} still exists after destroy" aws secretsmanager describe-secret --secret-id "${SECRET}" --region "${REGION}"
expect "the number of Auto Scaling groups left" \
  "$(aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${GROUP}" --region "${REGION}" --query 'length(AutoScalingGroups)' --output text)" "0"
assert_gone "cache cluster ${CACHE} still exists after destroy" aws elasticache describe-cache-clusters --cache-cluster-id "${CACHE}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "[verify] PASS — lists declared empty created, updated, emptied again and destroyed, with diff and drift clean"
