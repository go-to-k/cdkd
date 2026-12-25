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
. ../s3-versions.sh

STACK="CdkdRollbackObservedBaseline"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
QUEUE_NAME="${STACK}-failing"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"
KILLED_PID=""

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)" || {
  echo "FAIL: could not read the account id" >&2
  exit 1
}
BUCKET="cdkd-rb-baseline-${ACCOUNT}-${REGION}"
# Region-scoped: a public zone name is not unique, and a run in another region must not tear this
# zone down.
ZONE_NAME="cdkd-rb-baseline-${ACCOUNT}-${REGION}.internal"
RECORD_ID="CnameCA570E29"
LOG_GROUP="/cdkd/${STACK}"
ROLE_NAME="cdkd-rb-baseline-${REGION}"
FUNCTION_NAME="cdkd-rb-baseline-${REGION}"
TABLE_NAME="${STACK}-table"
# Harmless while attached: it denies everything.
GRANT_ARN="arn:aws:iam::aws:policy/AWSDenyAll"

expect_eq() { # expect_eq <description> <actual> <expected>
  if [ "$2" != "$3" ]; then echo "FAIL: $1: expected '$3', got '$2'" >&2; exit 1; fi
  echo "    OK: $1 = '$3'"
}
live_rule_id() { # the generated id of the bucket's one lifecycle rule
  aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET}" --region "${REGION}" \
    --query 'Rules[0].ID' --output text
}
state_field() { # state_field <js expression over r, the bucket's record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const st=JSON.parse(s);const r=st.resources["BktDACB3953"];const v=('"$1"');process.stdout.write(v===undefined||v===null?"":String(v))})'
}

record_field() { # record_field <js expression over r, the CNAME's record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const st=JSON.parse(s);const r=st.resources["'"${RECORD_ID}"'"];const v=('"$1"');process.stdout.write(v===undefined||v===null?"":String(v))})'
}
live_retention() { # the log group's retention in days
  aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
    --query "logGroups[?logGroupName=='${LOG_GROUP}'].retentionInDays | [0]" --output text
}
live_group_tag() { # the log group's `phase` tag
  aws logs list-tags-for-resource --region "${REGION}" \
    --resource-arn "arn:aws:logs:${REGION}:${ACCOUNT}:log-group:${LOG_GROUP}" \
    --query 'tags.phase' --output text
}
group_field() { # group_field <js expression over r, the log group's record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const st=JSON.parse(s);const r=st.resources["Group"];const v=('"$1"');process.stdout.write(v===undefined||v===null?"":String(v))})'
}
function_field() { # function_field <js expression over r, the function's record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const st=JSON.parse(s);const r=st.resources["Fn"];const v=('"$1"');process.stdout.write(v===undefined||v===null?"":String(v))})'
}
live_grants() { # the managed policies attached to the role
  aws iam list-attached-role-policies --role-name "${ROLE_NAME}" \
    --query 'AttachedPolicies[].PolicyArn' --output text
}
live_table() { # live_table <path under Table>
  aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" --query "Table.$1" --output text
}
zone_ids() { # every hosted zone named ZONE_NAME (a leftover may repeat it)
  aws route53 list-hosted-zones-by-name --dns-name "${ZONE_NAME}." --max-items 100 \
    --query "HostedZones[?Name=='${ZONE_NAME}.'].Id" --output text | tr '\t' '\n' | sed 's|^/hostedzone/||' | { grep -v '^None$' || [ $? -eq 1 ]; }
}
live_cnames() { # the zone's CNAME names, sorted, space-separated
  local zid
  zid="$(zone_ids | head -n1)"
  [ -n "${zid}" ] || { echo "FAIL: hosted zone ${ZONE_NAME} not found" >&2; exit 1; }
  aws route53 list-resource-record-sets --hosted-zone-id "${zid}" \
    --query "ResourceRecordSets[?Type=='CNAME'].Name" --output text | tr '\t' '\n' | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//'
}
delete_zone_leftovers() { # direct-API teardown of the zone and its non-apex records
  local zid zids batch
  if ! zids="$(zone_ids)"; then
    echo "WARNING: could not list hosted zones named ${ZONE_NAME}; a leftover zone may remain" >&2
    return 1
  fi
  for zid in ${zids}; do
    if ! batch="$(aws route53 list-resource-record-sets --hosted-zone-id "${zid}" --output json \
      | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).ResourceRecordSets.filter(x=>x.Type!=="NS"&&x.Type!=="SOA");process.stdout.write(r.length?JSON.stringify({Changes:r.map(x=>({Action:"DELETE",ResourceRecordSet:x}))}):"")})')"; then
      echo "WARNING: could not list the records of hosted zone ${zid} (${ZONE_NAME}); it may remain" >&2
      continue
    fi
    if [ -n "${batch}" ] && ! aws route53 change-resource-record-sets --hosted-zone-id "${zid}" --change-batch "${batch}" >/dev/null 2>&1; then
      echo "WARNING: could not delete the records of hosted zone ${zid} (${ZONE_NAME}); it may remain" >&2
      continue
    fi
    if ! aws route53 delete-hosted-zone --id "${zid}" >/dev/null 2>&1; then
      echo "WARNING: could not delete hosted zone ${zid} (${ZONE_NAME}); it may remain" >&2
    fi
  done
}
assert_record_restored() { # assert_record_restored <phase label>
  expect_eq "$1: live CNAMEs are v1's (www re-created, www2 gone)" "$(live_cnames)" "www.${ZONE_NAME}."
  expect_eq "$1: restored record is v1's template (TTL as CDK spells it)" \
    "$(record_field 'typeof r.properties.TTL + ":" + r.properties.TTL')" "string:300"
  expect_eq "$1: re-created record has a fresh baseline (TTL as AWS answers it)" \
    "$(record_field 'typeof r.observedProperties?.TTL + ":" + (r.observedProperties?.TTL ?? "")')" "number:300"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -n "${KILLED_PID}" ]; then
    kill -KILL "${KILLED_PID}" 2>/dev/null
    wait "${KILLED_PID}" 2>/dev/null
    KILLED_PID=""
    node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  fi
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws s3 rb "s3://${BUCKET}" --force --region "${REGION}" >/dev/null 2>&1
  local url
  url="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
  [ -n "${url}" ] && aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1
  aws iam detach-role-policy --role-name "${ROLE_NAME}" --policy-arn "${GRANT_ARN}" >/dev/null 2>&1
  aws lambda delete-function --function-name "${FUNCTION_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws iam delete-role --role-name "${ROLE_NAME}" >/dev/null 2>&1
  # `wait table-exists` retries a missing table for minutes.
  if aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" >/dev/null 2>&1; then
    aws dynamodb wait table-exists --table-name "${TABLE_NAME}" --region "${REGION}" >/dev/null 2>&1
    aws dynamodb update-table --table-name "${TABLE_NAME}" --region "${REGION}" --no-deletion-protection-enabled >/dev/null 2>&1
    aws dynamodb wait table-exists --table-name "${TABLE_NAME}" --region "${REGION}" >/dev/null 2>&1
    aws dynamodb delete-table --table-name "${TABLE_NAME}" --region "${REGION}" >/dev/null 2>&1
    aws dynamodb wait table-not-exists --table-name "${TABLE_NAME}" --region "${REGION}" >/dev/null 2>&1
  fi
  delete_zone_leftovers
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  rm -rf "${LOG_DIR}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
LOG_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy v1 (bucket with an id-less lifecycle rule, CNAME www)"
env -u ROLLBACK_BASELINE_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

V1_ID="$(live_rule_id)"
if [ -z "${V1_ID}" ] || [ "${V1_ID}" = "None" ]; then
  echo "FAIL: v1 bucket has no lifecycle rule id" >&2; exit 1
fi
echo "    OK: v1 rule id generated by S3: ${V1_ID}"
expect_eq "v1 template declares no rule Id" \
  "$(state_field 'String(r.properties.LifecycleConfiguration.Rules[0].Id ?? "")')" ""
expect_eq "v1 baseline records the generated id" \
  "$(state_field 'r.observedProperties.LifecycleConfiguration.Rules[0].Id')" "${V1_ID}"

expect_eq "v1 live CNAME" "$(live_cnames)" "www.${ZONE_NAME}."
expect_eq "v1 record TTL as CDK spells it" \
  "$(record_field 'typeof r.properties.TTL + ":" + r.properties.TTL')" "string:300"
expect_eq "v1 record baseline TTL as AWS answers it" \
  "$(record_field 'typeof r.observedProperties?.TTL + ":" + (r.observedProperties?.TTL ?? "")')" "number:300"

echo "==> Phase 1: drift (expect none)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

echo "==> Phase 2: deploy v2 (rule removed, www renamed to www2, failing queue after both) -- expect FAILURE"
set +e
ROLLBACK_BASELINE_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v2.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v2.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the v2 deploy unexpectedly SUCCEEDED (the failing queue did not fail)" >&2
  exit 1
fi
echo "    OK: v2 deploy failed (rc=${DEPLOY_RC})"

RESTORED_ID="$(live_rule_id)"
if [ -z "${RESTORED_ID}" ] || [ "${RESTORED_ID}" = "None" ]; then
  echo "FAIL: the rollback did not restore the lifecycle rule" >&2; exit 1
fi
if [ "${RESTORED_ID}" = "${V1_ID}" ]; then
  echo "FAIL: premise not reproduced: the restored rule kept v1's id ${V1_ID}" >&2; exit 1
fi
echo "    OK: restored rule has a NEW generated id: ${RESTORED_ID}"
expect_eq "the failing queue left no state record" \
  "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String("FailingQueue" in JSON.parse(s).resources)))')" "false"
expect_eq "restored record is v1's template" \
  "$(state_field 'r.properties.LifecycleConfiguration.Rules[0].Prefix')" "tmp/"
RECORDED_ID="$(state_field 'r.observedProperties.LifecycleConfiguration.Rules[0].Id')"
if [ "${RECORDED_ID}" = "${V1_ID}" ]; then
  echo "FAIL: the restored baseline still holds v1's rule id ${V1_ID} (never refreshed; live is ${RESTORED_ID})" >&2
  exit 1
fi
expect_eq "restored baseline holds the id S3 generated on the restore" "${RECORDED_ID}" "${RESTORED_ID}"
if ! gone_probe aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"; then
  echo "FAIL: failing queue ${QUEUE_NAME} exists -- the invalid CreateQueue should have been rejected" >&2
  exit 1
fi
echo "    OK: no failing queue left behind"
if ! grep -Eq "Reversing replacement of ${RECORD_ID} .*re-creating the old" "${LOG_DIR}/deploy-v2.log"; then
  echo "FAIL: premise not reproduced: the rollback did not reverse the record's replacement" >&2; exit 1
fi
echo "    OK: the rollback reversed the record's replacement"
assert_record_restored "Phase 2"

echo "==> Phase 2: drift after the rollback (expect none)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${LOG_DIR}/drift.log" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/drift.log" || true
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: cdkd drift after the rollback exited ${DRIFT_RC} (go-to-k/cdkd#6526 / #7129: stale or missing restored baseline)" >&2
  exit 1
fi
echo "    OK: no drift after the rollback"

echo "==> Phase 3: deploy v2 under --no-rollback -- expect FAILURE, then cdkd rollback"
set +e
ROLLBACK_BASELINE_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback >"${LOG_DIR}/deploy-v2-norb.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v2-norb.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the --no-rollback v2 deploy unexpectedly SUCCEEDED" >&2
  exit 1
fi
expect_eq "Phase 3: --no-rollback left the rename in place" "$(live_cnames)" "www2.${ZONE_NAME}."
# Accepted between the failed deploy and the rollback, which must keep it.
aws logs put-retention-policy --log-group-name "${LOG_GROUP}" --retention-in-days 30 --region "${REGION}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --accept --yes
expect_eq "Phase 3: drift --accept recorded the retention" \
  "$(group_field 'r.observedProperties?.RetentionInDays')" "30"
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  >"${LOG_DIR}/rollback.log" 2>&1 || { sed 's/^/  /' "${LOG_DIR}/rollback.log"; echo "FAIL: cdkd rollback failed" >&2; exit 1; }
sed 's/^/  /' "${LOG_DIR}/rollback.log" || true
if ! grep -Eq "Reversing replacement of ${RECORD_ID} .*re-creating the old" "${LOG_DIR}/rollback.log"; then
  echo "FAIL: premise not reproduced: cdkd rollback did not reverse the record's replacement" >&2; exit 1
fi
assert_record_restored "Phase 3"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${LOG_DIR}/drift-rb.log" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/drift-rb.log" || true
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: cdkd drift after cdkd rollback exited ${DRIFT_RC} (go-to-k/cdkd#6526 / #7129)" >&2
  exit 1
fi
echo "    OK: no drift after cdkd rollback"
expect_eq "Phase 3: the rollback left the accepted retention" "$(live_retention)" "30"
expect_eq "Phase 3: the baseline keeps the accepted retention (go-to-k/cdkd#8963)" \
  "$(group_field 'r.observedProperties?.RetentionInDays')" "30"
aws logs put-retention-policy --log-group-name "${LOG_GROUP}" --retention-in-days 7 --region "${REGION}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --accept --yes

echo "==> Phase 4: retention changed outside cdkd, then a failed deploy that updates only the group's tag"
expect_eq "Phase 4: retention before the change" "$(live_retention)" "7"
aws logs put-retention-policy --log-group-name "${LOG_GROUP}" --retention-in-days 30 --region "${REGION}"
expect_eq "Phase 4: retention changed outside cdkd" "$(live_retention)" "30"
set +e
ROLLBACK_BASELINE_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v2-outside.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v2-outside.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: Phase 4: the v2 deploy unexpectedly SUCCEEDED" >&2
  exit 1
fi
if ! grep -q "Rollback: Group restored successfully" "${LOG_DIR}/deploy-v2-outside.log"; then
  echo "FAIL: premise not reproduced: the rollback did not restore the log group" >&2; exit 1
fi
expect_eq "Phase 4: the rollback restored the tag" "$(live_group_tag)" "v1"
expect_eq "Phase 4: the rollback did not send the retention" "$(live_retention)" "30"
expect_eq "Phase 4: the baseline keeps the retention cdkd set" \
  "$(group_field 'r.observedProperties?.RetentionInDays')" "7"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${LOG_DIR}/drift-outside.log" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/drift-outside.log" || true
expect_eq "Phase 4: exit code of drift after the rollback (go-to-k/cdkd#8963)" "${DRIFT_RC}" "1"
if ! grep -q "RetentionInDays" "${LOG_DIR}/drift-outside.log"; then
  echo "FAIL: Phase 4: drift does not name RetentionInDays" >&2; exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
expect_eq "Phase 4: drift --revert restored the retention" "$(live_retention)" "7"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: no drift after drift --revert"

echo "==> Phase 5: a policy attached to the role and deletion protection turned on for the table outside cdkd, then a successful deploy of other properties of both"
expect_eq "Phase 5: the role has no managed policy" "$(live_grants)" ""
aws iam attach-role-policy --role-name "${ROLE_NAME}" --policy-arn "${GRANT_ARN}"
expect_eq "Phase 5: the policy is attached" "$(live_grants)" "${GRANT_ARN}"
aws dynamodb update-table --table-name "${TABLE_NAME}" --region "${REGION}" --deletion-protection-enabled >/dev/null
aws dynamodb wait table-exists --table-name "${TABLE_NAME}" --region "${REGION}"
expect_eq "Phase 5: the table is protected" "$(live_table DeletionProtectionEnabled)" "True"
ROLLBACK_BASELINE_ROLE_V2=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_eq "Phase 5: the deploy updated the description" \
  "$(aws iam get-role --role-name "${ROLE_NAME}" --query Role.Description --output text)" "v2"
expect_eq "Phase 5: the deploy left the policy attached" "$(live_grants)" "${GRANT_ARN}"
expect_eq "Phase 5: the deploy raised the table's write limit" "$(live_table OnDemandThroughput.MaxWriteRequestUnits)" "20"
expect_eq "Phase 5: the deploy left the table protected" "$(live_table DeletionProtectionEnabled)" "True"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${LOG_DIR}/drift-grant.log" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/drift-grant.log" || true
expect_eq "Phase 5: exit code of drift after the deploy (go-to-k/cdkd#8969)" "${DRIFT_RC}" "1"
if ! grep -q "ManagedPolicyArns" "${LOG_DIR}/drift-grant.log" || ! grep -q "AWSDenyAll" "${LOG_DIR}/drift-grant.log"; then
  echo "FAIL: Phase 5: drift does not name the attached policy" >&2; exit 1
fi
if ! grep -q '"DeletionProtectionEnabled":true' "${LOG_DIR}/drift-grant.log"; then
  echo "FAIL: Phase 5: drift does not name the table's deletion protection (go-to-k/cdkd#9063)" >&2; exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
expect_eq "Phase 5: drift --revert detached the policy" "$(live_grants)" ""
expect_eq "Phase 5: drift --revert turned the table's protection off" "$(live_table DeletionProtectionEnabled)" "False"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: no drift after drift --revert"

echo "==> Phase 6: a policy attached and the public access block deleted outside cdkd, then a failed --no-rollback deploy and a successful one"
live_public_block() { # the bucket's BlockPublicAcls, or "none" with no block
  local out
  if out="$(aws s3api get-public-access-block --bucket "${BUCKET}" --region "${REGION}" \
    --query PublicAccessBlockConfiguration.BlockPublicAcls --output text 2>&1)"; then
    echo "${out}"
  elif grep -q NoSuchPublicAccessBlockConfiguration <<<"${out}"; then
    echo none
  else
    echo "FAIL: could not read the public access block: ${out}" >&2; return 1
  fi
}
baselines() { # whether the bucket's and the role's records hold a baseline
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).resources;process.stdout.write(["BktDACB3953","Role"].map(i=>r[i].observedProperties?"held":r[i].observedCaptureMissed?"missed":"none").join(" "))})'
}
expect_eq "Phase 6: the bucket blocks public ACLs" "$(live_public_block)" "True"
expect_eq "Phase 6: both records hold a baseline" "$(baselines)" "held held"
aws s3api delete-public-access-block --bucket "${BUCKET}" --region "${REGION}"
aws iam attach-role-policy --role-name "${ROLE_NAME}" --policy-arn "${GRANT_ARN}"
set +e
ROLLBACK_BASELINE_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" --no-rollback \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-unfinished.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-unfinished.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: Phase 6: the v2 deploy unexpectedly SUCCEEDED" >&2; exit 1
fi
expect_eq "Phase 6: the failed deploy updated the role" \
  "$(aws iam get-role --role-name "${ROLE_NAME}" --query Role.Description --output text)" "v1"
expect_eq "Phase 6: the failed deploy left both records without a baseline" "$(baselines)" "missed missed"
# Updates the bucket again (its lifecycle rule); the role has nothing to update.
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 \
  | tee "${LOG_DIR}/deploy-after-unfinished.log"
if grep -q "schema upgrade" "${LOG_DIR}/deploy-after-unfinished.log"; then
  echo "FAIL: Phase 6: the deploy reports a schema upgrade" >&2; exit 1
fi
expect_eq "Phase 6: both records hold a baseline again" "$(baselines)" "held held"
expect_eq "Phase 6: the public access block is still gone" "$(live_public_block)" "none"
expect_eq "Phase 6: the policy is still attached" "$(live_grants)" "${GRANT_ARN}"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${LOG_DIR}/drift-unfinished.log" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/drift-unfinished.log" || true
expect_eq "Phase 6: exit code of drift after the deploys (go-to-k/cdkd#8986)" "${DRIFT_RC}" "1"
for NAMED in ManagedPolicyArns AWSDenyAll PublicAccessBlockConfiguration; do
  if ! grep -q "${NAMED}" "${LOG_DIR}/drift-unfinished.log"; then
    echo "FAIL: Phase 6: drift does not name ${NAMED}" >&2; exit 1
  fi
done
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
expect_eq "Phase 6: drift --revert detached the policy" "$(live_grants)" ""
expect_eq "Phase 6: drift --revert restored the public access block" "$(live_public_block)" "True"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: no drift after drift --revert"

echo "==> Phase 7: the same changes outside cdkd, then a deploy whose process is killed and a successful one"
live_role_description() {
  aws iam get-role --role-name "${ROLE_NAME}" --query Role.Description --output text
}
expect_eq "Phase 7: the bucket blocks public ACLs" "$(live_public_block)" "True"
expect_eq "Phase 7: the role has no managed policy" "$(live_grants)" ""
expect_eq "Phase 7: the role's description" "$(live_role_description)" "v1"
expect_eq "Phase 7: both records hold a baseline" "$(baselines)" "held held"
aws s3api delete-public-access-block --bucket "${BUCKET}" --region "${REGION}"
aws iam attach-role-policy --role-name "${ROLE_NAME}" --policy-arn "${GRANT_ARN}"
# Updates the bucket and the role, then waits for a signal nothing sends.
ROLLBACK_BASELINE_KILL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-killed.log" 2>&1 &
KILLED_PID=$!
SAVED=""
for _ in $(seq 1 90); do
  if ! kill -0 "${KILLED_PID}" 2>/dev/null; then
    sed 's/^/  /' "${LOG_DIR}/deploy-killed.log" >&2
    echo "FAIL: Phase 7: premise not reproduced: the deploy ended before it was killed" >&2; exit 1
  fi
  # The deploy can save between the two requests of one read, which then fails.
  SAVED="$(baselines 2>/dev/null)" || SAVED="unread"
  if [ "${SAVED}" = "missed missed" ] && [ "$(live_role_description)" = "v2" ] \
    && [ "$(state_field 'r.properties.LifecycleConfiguration === undefined')" = "true" ]; then
    break
  fi
  sleep 2
done
expect_eq "Phase 7: the deploy saved both records without a baseline" "${SAVED}" "missed missed"
kill -KILL "${KILLED_PID}"
wait "${KILLED_PID}" 2>/dev/null || true
sed 's/^/  /' "${LOG_DIR}/deploy-killed.log" || true
assert_gone "Phase 7: premise not reproduced: the killed deploy left a rollback journal" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/rollback-journal.json"
# The killed process still holds the lock.
node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --yes
KILLED_PID=""
expect_eq "Phase 7: the killed deploy updated the role" "$(live_role_description)" "v2"
# Updates the bucket again (its lifecycle rule); the role has nothing to update.
ROLLBACK_BASELINE_ROLE_V2=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_eq "Phase 7: both records hold a baseline again" "$(baselines)" "held held"
expect_eq "Phase 7: the public access block is still gone" "$(live_public_block)" "none"
expect_eq "Phase 7: the policy is still attached" "$(live_grants)" "${GRANT_ARN}"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${LOG_DIR}/drift-killed.log" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/drift-killed.log" || true
expect_eq "Phase 7: exit code of drift after the deploys (go-to-k/cdkd#9001)" "${DRIFT_RC}" "1"
for NAMED in ManagedPolicyArns AWSDenyAll PublicAccessBlockConfiguration; do
  if ! grep -q "${NAMED}" "${LOG_DIR}/drift-killed.log"; then
    echo "FAIL: Phase 7: drift does not name ${NAMED}" >&2; exit 1
  fi
done
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
expect_eq "Phase 7: drift --revert detached the policy" "$(live_grants)" ""
expect_eq "Phase 7: drift --revert restored the public access block" "$(live_public_block)" "True"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: no drift after drift --revert"

echo "==> Phase 8: the memory of a function with a NoEcho value changed outside cdkd and accepted, then a failed deploy that updates only its timeout"
aws lambda update-function-configuration --function-name "${FUNCTION_NAME}" --memory-size 192 --region "${REGION}" >/dev/null
aws lambda wait function-updated-v2 --function-name "${FUNCTION_NAME}" --region "${REGION}"
node "${LOCAL_DIST}" state refresh-observed "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_eq "Phase 8: the accepted memory is the baseline" "$(function_field 'r.observedProperties?.MemorySize')" "192"
set +e
ROLLBACK_BASELINE_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v2-noecho.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v2-noecho.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: Phase 8: the v2 deploy unexpectedly SUCCEEDED" >&2
  exit 1
fi
if ! grep -q "Rollback: Fn restored successfully" "${LOG_DIR}/deploy-v2-noecho.log"; then
  echo "FAIL: premise not reproduced: the rollback did not restore the function" >&2; exit 1
fi
expect_eq "Phase 8: AWS is back at the template" "$(aws lambda get-function-configuration \
  --function-name "${FUNCTION_NAME}" --region "${REGION}" --query '[MemorySize,Timeout]' --output text | tr '\t' ' ')" "128 3"
expect_eq "Phase 8: the baseline holds what the rollback put back (go-to-k/cdkd#9184)" \
  "$(function_field 'r.observedProperties?.MemorySize')" "128"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${LOG_DIR}/state-noecho.json" >/dev/null
grep -q '"Fn"' "${LOG_DIR}/state-noecho.json"
if grep -q "cdkd-rb-9184-token" "${LOG_DIR}/state-noecho.json"; then
  echo "FAIL: Phase 8: the state holds the NoEcho value" >&2; exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: no drift after the rollback"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
# S3 can answer for a bucket for a few seconds after its deletion.
for _ in $(seq 1 10); do
  if gone_probe aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}"; then break; fi
  sleep 3
done
assert_gone "bucket ${BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}"
echo "    OK: bucket gone"
# An assignment, so a failed lookup stops the run instead of reading as "gone".
ZONES_LEFT="$(zone_ids)"
expect_eq "hosted zone ${ZONE_NAME} gone after destroy" "$(tr '\n' ' ' <<<"${ZONES_LEFT}" | sed 's/ $//')" ""
GROUPS_LEFT="$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
  --query "logGroups[?logGroupName=='${LOG_GROUP}'].logGroupName" --output text)"
expect_eq "log group ${LOG_GROUP} gone after destroy" "${GROUPS_LEFT}" ""
assert_gone "table ${TABLE_NAME} still exists after destroy" aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}"
assert_gone "function ${FUNCTION_NAME} still exists after destroy" aws lambda get-function --function-name "${FUNCTION_NAME}" --region "${REGION}"
assert_gone "role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rollback-observed-baseline-refresh state teardown"

echo ""
echo "==> rollback-observed-baseline-refresh test passed"
