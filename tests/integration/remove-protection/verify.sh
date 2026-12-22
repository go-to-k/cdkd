#!/usr/bin/env bash
set -euo pipefail

# The `aws` first-arg guard stops a shell "command not found" from matching the not-found pattern
# and passing silently.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdRemoveProtectionExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/remove-protection"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi

USER_POOL_ID=""
OOB_POOL_DOMAIN=""
NLB_ARN=""
OOB_ENDPOINT_SERVICE_ID=""
DESTROY_4B_LOG=""
DESTROY_3_LOG=""
DEPLOY_2E_LOG=""
DEPLOY_2G_LOG=""
EVENT_KEYS_4B=""
# Holds raw AWS text, so cleanup must remove it on every exit.
FAILED_4B=""

wait_endpoint_service_gone() { # usage: wait_endpoint_service_gone <service id>
  local state="" err=""
  err="$(mktemp)"
  for _ in $(seq 1 24); do
    # ONE read, classified here: the service can vanish between a probe and a second read. stderr
    # apart so warnings aren't read as state.
    if ! state="$(aws ec2 describe-vpc-endpoint-service-configurations --region "${REGION}" \
        --service-ids "$1" --query 'ServiceConfigurations[0].ServiceState' --output text 2>"${err}")"; then
      if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' "${err}"; then
        rm -f "${err}"
        return 0
      fi
      echo "[verify] endpoint service ${1}: probe undetermined: $(cat "${err}")" >&2
      rm -f "${err}"
      return 1
    fi
    if [ "${state}" = "Deleted" ] || [ "${state}" = "None" ]; then
      rm -f "${err}"
      return 0
    fi
    sleep 5
  done
  rm -f "${err}"
  echo "[verify] endpoint service ${1} is still '${state}' 2 min after its delete" >&2
  return 1
}

nlb_deletion_protection() { # usage: nlb_deletion_protection <load balancer arn>
  aws elbv2 describe-load-balancer-attributes --region "${REGION}" --load-balancer-arn "$1" \
    --query "Attributes[?Key=='deletion_protection.enabled'].Value | [0]" --output text
}

wait_pool_domain_gone() { # usage: wait_pool_domain_gone <pool id>
  local left=""
  for _ in $(seq 1 24); do
    left="$(aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "$1" \
      --query 'UserPool.Domain' --output text)" || return 1
    if [ "${left}" = "None" ] || [ -z "${left}" ]; then
      return 0
    fi
    sleep 5
  done
  echo "[verify] ${1} still reports domain '${left}' 2 min after delete-user-pool-domain" >&2
  return 1
}

# A failed listing must return non-zero, never an empty list that reads as "no new events".
deployment_event_keys() {
  local listed
  listed="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
    --prefix "cdkd/${STACK}/${REGION}/deployments/" --output json)" || return 1
  printf '%s' "${listed}" | jq -r '.Contents // [] | .[].Key | select(endswith(".jsonl"))' | LC_ALL=C sort
}

cleanup() {
  rc=$?
  [ -n "${DESTROY_4B_LOG}" ] && rm -f "${DESTROY_4B_LOG}"
  [ -n "${DESTROY_3_LOG}" ] && rm -f "${DESTROY_3_LOG}"
  [ -n "${DEPLOY_2E_LOG}" ] && rm -f "${DEPLOY_2E_LOG}"
  [ -n "${DEPLOY_2G_LOG}" ] && rm -f "${DEPLOY_2G_LOG}"
  [ -n "${EVENT_KEYS_4B}" ] && rm -f "${EVENT_KEYS_4B}"
  [ -n "${FAILED_4B}" ] && rm -f "${FAILED_4B}"
  if [ "${rc}" -ne 0 ]; then
    # Delete the out-of-band domain first: while it exists DeleteUserPool refuses and the pool
    # leaks.
    if [ -n "${OOB_POOL_DOMAIN}" ] && [ -n "${USER_POOL_ID}" ]; then
      aws cognito-idp delete-user-pool-domain --region "${REGION}" \
        --domain "${OOB_POOL_DOMAIN}" --user-pool-id "${USER_POOL_ID}" >/dev/null 2>&1 || true
      wait_pool_domain_gone "${USER_POOL_ID}" || true
    fi
    # Delete the endpoint service before destroy or the NLB leaks. If the id is unset, find it by
    # tag, only on THIS run's NLB.
    if [ -z "${OOB_ENDPOINT_SERVICE_ID}" ] && [ -n "${NLB_ARN}" ]; then
      lookup_err="$(mktemp)" || lookup_err=/dev/null
      if ! OOB_ENDPOINT_SERVICE_ID="$(aws ec2 describe-vpc-endpoint-service-configurations --region "${REGION}" \
          --filters "Name=tag:Name,Values=${STACK}-4b" \
          --query "ServiceConfigurations[?ServiceState!='Deleted' && contains(NetworkLoadBalancerArns, '${NLB_ARN}')].ServiceId" \
          --output text 2>"${lookup_err}")"; then
        echo "[verify] could not look up the step-4b endpoint service by tag: $(cat "${lookup_err}")"
        OOB_ENDPOINT_SERVICE_ID=""
      fi
      [ "${lookup_err}" = /dev/null ] || rm -f "${lookup_err}"
      [ "${OOB_ENDPOINT_SERVICE_ID}" = "None" ] && OOB_ENDPOINT_SERVICE_ID=""
    fi
    for svc in ${OOB_ENDPOINT_SERVICE_ID}; do
      aws ec2 delete-vpc-endpoint-service-configurations --region "${REGION}" \
        --service-ids "${svc}" >/dev/null 2>&1 || true
      # Subshell so nothing in the wait can end cleanup before its destroy.
      (wait_endpoint_service_gone "${svc}") || true
    done
    echo "[verify] FAIL (exit ${rc}) — attempting destroy --remove-protection to clean up"
    ${CLI} destroy "${STACK}" --remove-protection \
      --state-bucket "${STATE_BUCKET}" --force || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

# Read the pool id NOW: step 3's failing destroy writes state with `outputs: {}`.
USER_POOL_ID="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s).state?.outputs??{};if(!o.UserPoolId)throw new Error("no UserPoolId output");process.stdout.write(String(o.UserPoolId))})')"
case "${USER_POOL_ID}" in
  "${REGION}"_?*) ;;
  *)
    echo "[verify] FAIL: UserPoolId output '${USER_POOL_ID}' is not a ${REGION} pool id"
    exit 1
    ;;
esac
NLB_ARN="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s).state?.outputs??{};if(!o.NlbArn)throw new Error("no NlbArn output");process.stdout.write(String(o.NlbArn))})')"
case "${NLB_ARN}" in
  arn:*:elasticloadbalancing:"${REGION}":*:loadbalancer/net/?*) ;;
  *)
    echo "[verify] FAIL: NlbArn output '${NLB_ARN}' is not a ${REGION} NLB ARN"
    exit 1
    ;;
esac

echo "[verify] step 2b: locate ASG-launched protected instance"
ASG_NAME=""
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  ASG_NAME="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
    --query "AutoScalingGroups[?contains(AutoScalingGroupName, '${STACK}')].AutoScalingGroupName | [0]" \
    --output text)"
  if [ -n "${ASG_NAME}" ] && [ "${ASG_NAME}" != "None" ]; then
    break
  fi
  sleep 5
done
if [ -z "${ASG_NAME}" ] || [ "${ASG_NAME}" = "None" ]; then
  echo "[verify] FAIL: could not locate the ProtectedAsg by stack-prefix name"
  exit 1
fi
ASG_INSTANCE_IDS=""
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  ASG_INSTANCE_IDS="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
    --auto-scaling-group-names "${ASG_NAME}" \
    --query 'AutoScalingGroups[0].Instances[].InstanceId' --output text)"
  if [ -n "${ASG_INSTANCE_IDS}" ] && [ "${ASG_INSTANCE_IDS}" != "None" ]; then
    break
  fi
  sleep 10
done
if [ -z "${ASG_INSTANCE_IDS}" ] || [ "${ASG_INSTANCE_IDS}" = "None" ]; then
  echo "[verify] FAIL: ProtectedAsg launched no instance (DesiredCapacity unmet) — #796 path not exercised"
  exit 1
fi
echo "[verify] step 2b ok: ASG=${ASG_NAME} instances=[${ASG_INSTANCE_IDS}]"

TABLE_NAME="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s).state?.outputs??{};if(!o.TableName)throw new Error("no TableName output");process.stdout.write(String(o.TableName))})')"
table_protection() {
  aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query 'Table.DeletionProtectionEnabled' --output json
}
table_created() {
  aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query 'Table.CreationDateTime' --output text
}
P0="$(table_protection)"
if [ "${P0}" != "true" ]; then
  echo "[verify] FAIL: ${TABLE_NAME} DeletionProtectionEnabled is '${P0}' after the step 2 create, expected true"
  exit 1
fi
CREATED_P0="$(table_created)"

echo "[verify] step 2c: re-deploy with the table's DeletionProtectionEnabled removed (#5354)"
CDKD_TEST_5354_DROP_TABLE_PROTECTION=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
P1="$(table_protection)"
if [ "${P1}" != "false" ]; then
  echo "[verify] FAIL (#5354): ${TABLE_NAME} DeletionProtectionEnabled is '${P1}' after a deploy that removed it, expected false — the update did not send it"
  exit 1
fi
echo "[verify] step 2c ok: DeletionProtectionEnabled is false"

echo "[verify] step 2d: re-deploy with DeletionProtectionEnabled: true again (#5354)"
env -u CDKD_TEST_5354_DROP_TABLE_PROTECTION ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
P2="$(table_protection)"
if [ "${P2}" != "true" ]; then
  echo "[verify] FAIL (#5354): ${TABLE_NAME} DeletionProtectionEnabled is '${P2}' after a deploy that set it, expected true"
  exit 1
fi
CREATED_P2="$(table_created)"
if [ "${CREATED_P0}" != "${CREATED_P2}" ]; then
  echo "[verify] FAIL (#5354): ${TABLE_NAME} was replaced (CreationDateTime ${CREATED_P0} -> ${CREATED_P2})"
  exit 1
fi
echo "[verify] step 2d ok: DeletionProtectionEnabled is true, same table"

echo "[verify] step 2e: re-deploy with a protected log group removed (#7635)"
REMOVED_LOG_GROUP="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s).state?.outputs??{};if(!o.RemovedLogGroupName)throw new Error("no RemovedLogGroupName output");process.stdout.write(String(o.RemovedLogGroupName))})')"
DEPLOY_2E_LOG="$(mktemp)"
set +e
CDKD_TEST_7635_REMOVE_LOG_GROUP=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  > "${DEPLOY_2E_LOG}" 2>&1
rc=$?
set -e
cat "${DEPLOY_2E_LOG}"
if [ "${rc}" -ne 2 ]; then
  echo "[verify] FAIL (#7635): the deploy removing a protected log group exited ${rc}, expected 2 (kept removal)"
  exit 1
fi
kept_line="$(awk '{ gsub(/\033\[[0-9;]*m/, "") } index($0, "RemovedProtectedLogGroup") && index($0, "was removed from the template") { print; exit }' \
  "${DEPLOY_2E_LOG}")"
rm -f "${DEPLOY_2E_LOG}"
DEPLOY_2E_LOG=""
if [ -z "${kept_line}" ]; then
  echo "[verify] FAIL (#7635): no kept-removal warning for RemovedProtectedLogGroup (sentinel missing)"
  exit 1
fi
if [[ "${kept_line}" != *"deletion protection is on for this resource"* ]]; then
  echo "[verify] FAIL (#7635): the kept-removal warning does not name the deletion protection: ${kept_line}"
  exit 1
fi
if gone_probe aws logs list-tags-log-group --log-group-name "${REMOVED_LOG_GROUP}" --region "${REGION}"; then
  echo "[verify] FAIL (#7635): ${REMOVED_LOG_GROUP} is gone although AWS should have refused its delete"
  exit 1
fi
echo "[verify] step 2e ok: the kept removal names the deletion protection"

echo "[verify] step 2f: turn the protection off out of band, re-deploy: the kept removal is deleted (#7635)"
aws logs put-log-group-deletion-protection --region "${REGION}" \
  --log-group-identifier "${REMOVED_LOG_GROUP}" --no-deletion-protection-enabled
CDKD_TEST_7635_REMOVE_LOG_GROUP=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
assert_gone "the removed log group after step 2f" \
  aws logs list-tags-log-group --log-group-name "${REMOVED_LOG_GROUP}" --region "${REGION}"
echo "[verify] step 2f ok: ${REMOVED_LOG_GROUP} deleted"

echo "[verify] step 2g: replace the protected table; its kept old copy names --remove-protection (#8636)"
TABLE_LOGICAL_ID="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).state?.resources??{};const ids=Object.keys(r).filter(k=>k.startsWith("ProtectedTable")&&r[k].resourceType==="AWS::DynamoDB::Table");if(ids.length!==1)throw new Error("expected one ProtectedTable, got "+ids.join(","));process.stdout.write(ids[0])})')"
OLD_TABLE_NAME="${TABLE_NAME}"
DEPLOY_2G_LOG="$(mktemp)"
set +e
CDKD_TEST_7635_REMOVE_LOG_GROUP=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --recreate-via-cc-api "${TABLE_LOGICAL_ID}" --force-stateful-recreation -y > "${DEPLOY_2G_LOG}" 2>&1
rc=$?
set -e
cat "${DEPLOY_2G_LOG}"
kept_old="$(awk -v p="Failed to delete old resource ${TABLE_LOGICAL_ID}" \
  '{ gsub(/\033\[[0-9;]*m/, "") } index($0, p) { print; exit }' "${DEPLOY_2G_LOG}")"
rm -f "${DEPLOY_2G_LOG}"
DEPLOY_2G_LOG=""
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL (#8636): the replacing deploy exited ${rc}, expected 0 (old copy kept)"
  exit 1
fi
if [ -z "${kept_old}" ]; then
  echo "[verify] FAIL (#8636): no kept old-copy line for ${TABLE_LOGICAL_ID} (sentinel missing)"
  exit 1
fi
# The printed command carries the run's flags (--state-bucket), so match only its head.
if [[ "${kept_old}" != *'cdkd destroy --remove-protection'* || "${kept_old}" == *'`cdkd destroy` deletes it'* ]]; then
  echo "[verify] FAIL (#8636): the kept old copy's remedy does not name --remove-protection: ${kept_old}"
  exit 1
fi
echo "[verify] step 2g ok: the kept old copy names --remove-protection"

# 6m caps waits on blocked resources; it must exceed the default 5m `--resource-warn-after` (warn
# < timeout).
echo "[verify] step 3: cdkd destroy --force WITHOUT --remove-protection (expect non-zero)"
DESTROY_3_LOG="$(mktemp)"
set +e
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force --resource-timeout 6m \
  > "${DESTROY_3_LOG}" 2>&1
rc=$?
set -e
cat "${DESTROY_3_LOG}"
if [ "${rc}" -eq 0 ]; then
  echo "[verify] FAIL: bare destroy unexpectedly succeeded — protected resources were silently stripped."
  echo "[verify]       This is a regression in cdkd's --remove-protection gating."
  exit 1
fi
echo "[verify] step 3 ok: bare destroy rejected (exit ${rc})"

echo "[verify] step 3a: each protected resource's failure names --remove-protection (#6855)"
PROTECTION_HINT='AWS refused the delete because deletion protection is on for this resource.'
for prefix in ProtectedLogGroup ProtectedTable ProtectedUserPool ProtectedInstance ProtectedAlb ProtectedNlb ProtectedAsg; do
  # One awk reading the file: a pipe into an early-exiting awk can SIGPIPE the writer.
  next_line="$(awk -v p="Failed to delete ${prefix}" \
    '{ gsub(/\033\[[0-9;]*m/, "") } found { print; exit } index($0, p) { found = 1 }' \
    "${DESTROY_3_LOG}")"
  if ! grep -qF "Failed to delete ${prefix}" "${DESTROY_3_LOG}"; then
    echo "[verify] FAIL (#6855): no failure line for ${prefix} in step 3's destroy"
    exit 1
  fi
  if [[ "${next_line}" != *"${PROTECTION_HINT}"* ]]; then
    echo "[verify] FAIL (#6855): ${prefix}'s failure is not followed by the deletion-protection hint; next line: ${next_line}"
    exit 1
  fi
done
echo "[verify] step 3a ok: every protected resource's failure names --remove-protection"
sup_line="$(awk -v p="${TABLE_LOGICAL_ID}'s superseded AWS::DynamoDB::Table" \
  '{ gsub(/\033\[[0-9;]*m/, "") } index($0, p) && index($0, "was not deleted") { print; exit }' \
  "${DESTROY_3_LOG}")"
if [[ -z "${sup_line}" || "${sup_line}" != *"${PROTECTION_HINT}"* || "${sup_line}" != *"--remove-protection"* ]]; then
  echo "[verify] FAIL (#8636): the superseded table's line does not name --remove-protection: ${sup_line}"
  exit 1
fi
echo "[verify] step 3a ok: the superseded table's line names --remove-protection"
rm -f "${DESTROY_3_LOG}"
DESTROY_3_LOG=""

echo "[verify] step 4: cdkd state list (stack should still be listed)"
if ! ${CLI} state list --state-bucket "${STATE_BUCKET}" | grep -q "${STACK}"; then
  echo "[verify] FAIL: state was stripped despite destroy failing"
  exit 1
fi
echo "[verify] step 4 ok: state preserved"

echo "[verify] step 4b: --remove-protection compensation on terminally failing user pool + NLB deletes (#2204)"
PRE_DP="$(aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${USER_POOL_ID}" \
  --query 'UserPool.DeletionProtection' --output text)"
if [ "${PRE_DP}" != "ACTIVE" ]; then
  echo "[verify] FAIL: precondition — ${USER_POOL_ID} DeletionProtection is '${PRE_DP}', not ACTIVE"
  exit 1
fi
# Must be True before the destroy: UpdateUserPool resets omitted members (this one to false), so
# the later check is vacuous without this precondition.
PRE_ADMIN_ONLY="$(aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${USER_POOL_ID}" \
  --query 'UserPool.AdminCreateUserConfig.AllowAdminCreateUserOnly' --output text)"
if [ "${PRE_ADMIN_ONLY}" != "True" ]; then
  echo "[verify] FAIL: precondition — ${USER_POOL_ID} AllowAdminCreateUserOnly is '${PRE_ADMIN_ONLY}', not True"
  exit 1
fi
# The domain prefix is public and globally unique: random, never account-derived, without "aws",
# "amazon" or "cognito".
OOB_POOL_DOMAIN="cdkd-rp-$(date +%s)-$(openssl rand -hex 4)"
aws cognito-idp create-user-pool-domain --region "${REGION}" \
  --domain "${OOB_POOL_DOMAIN}" --user-pool-id "${USER_POOL_ID}" >/dev/null
PRE_NLB_DP="$(nlb_deletion_protection "${NLB_ARN}")"
if [ "${PRE_NLB_DP}" != "true" ]; then
  echo "[verify] FAIL: precondition — ${NLB_ARN} deletion_protection.enabled is '${PRE_NLB_DP}', not true"
  exit 1
fi
OOB_ENDPOINT_SERVICE_ID="$(aws ec2 create-vpc-endpoint-service-configuration --region "${REGION}" \
  --network-load-balancer-arns "${NLB_ARN}" --no-acceptance-required \
  --tag-specifications "ResourceType=vpc-endpoint-service,Tags=[{Key=Name,Value=${STACK}-4b}]" \
  --query 'ServiceConfiguration.ServiceId' --output text)"
case "${OOB_ENDPOINT_SERVICE_ID}" in
  vpce-svc-?*) ;;
  *)
    echo "[verify] FAIL: create-vpc-endpoint-service-configuration returned '${OOB_ENDPOINT_SERVICE_ID}'"
    # Clear the non-id so cleanup looks up a possibly created service by tag.
    OOB_ENDPOINT_SERVICE_ID=""
    exit 1
    ;;
esac
EPS_STATE=""
for _ in $(seq 1 24); do
  EPS_STATE="$(aws ec2 describe-vpc-endpoint-service-configurations --region "${REGION}" \
    --service-ids "${OOB_ENDPOINT_SERVICE_ID}" \
    --query 'ServiceConfigurations[0].ServiceState' --output text)"
  [ "${EPS_STATE}" = "Available" ] && break
  sleep 5
done
if [ "${EPS_STATE}" != "Available" ]; then
  echo "[verify] FAIL: endpoint service ${OOB_ENDPOINT_SERVICE_ID} is '${EPS_STATE}', not Available, after 2 min"
  exit 1
fi
# RESOURCE_FAILED events carry no physicalId, so find the NLB's by its logical id.
NLB_LOGICAL_ID="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | NLB_ARN="${NLB_ARN}" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).state?.resources??{};const ids=Object.keys(r).filter(k=>r[k]?.physicalId===process.env.NLB_ARN);if(ids.length!==1)throw new Error("expected one state record for the NLB, found "+ids.length);process.stdout.write(ids[0])})')"
EVENT_KEYS_4B="$(mktemp)"
if ! deployment_event_keys > "${EVENT_KEYS_4B}"; then
  echo "[verify] FAIL: could not list s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/deployments/ before step 4b's destroy"
  exit 1
fi
DESTROY_4B_LOG="$(mktemp)"
set +e
${CLI} destroy "${STACK}" --remove-protection --state-bucket "${STATE_BUCKET}" --force \
  --resource-timeout 6m > "${DESTROY_4B_LOG}" 2>&1
rc=$?
set -e
cat "${DESTROY_4B_LOG}"
echo "[verify] step 4b NLB delete failure line(s):"
grep -F "Failed to delete LoadBalancer" "${DESTROY_4B_LOG}" || echo "[verify]   (none found)"
if [ "${rc}" -eq 0 ]; then
  echo "[verify] FAIL: destroy succeeded although the user pool carries an out-of-band domain and the NLB an endpoint service"
  exit 1
fi
FAILED_4B="$(mktemp)"
if ! NEW_EVENT_KEYS_4B="$(deployment_event_keys | LC_ALL=C comm -13 "${EVENT_KEYS_4B}" -)"; then
  echo "[verify] FAIL: could not list s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/deployments/ after step 4b's destroy"
  exit 1
fi
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" - --quiet \
    | jq -c --arg l "${NLB_LOGICAL_ID}" 'select(.eventType == "RESOURCE_FAILED" and .logicalId == $l)' >> "${FAILED_4B}"
done <<< "${NEW_EVENT_KEYS_4B}"
# Take the last event's whole message (`-s`), not the last line: messages can be multi-line.
NLB_FAILED_MSG="$(jq -rs 'map(select(.error.message != null)) | last | .error.message // empty' "${FAILED_4B}")"
# On FAIL print only the cdkd-authored prefix and length: the rest may be AWS text naming
# accounts, roles or sessions.
if [ -z "${NLB_FAILED_MSG}" ]; then
  echo "[verify] FAIL: step 4b's destroy persisted no RESOURCE_FAILED event with an error message for ${NLB_LOGICAL_ID} (the #2319 checks below would pass for free)"
  exit 1
fi
if ! printf '%s' "${NLB_FAILED_MSG}" \
    | grep -qE "Failed to delete LoadBalancer ${NLB_LOGICAL_ID}: [A-Za-z0-9]+\. Re-run with --verbose for AWS's own message\."; then
  echo "[verify] FAIL: the NLB's RESOURCE_FAILED message is not 'Failed to delete LoadBalancer <id>: <ErrorClass>. Re-run with --verbose for AWS's own message.' (#2319); observed prefix: '${NLB_FAILED_MSG%%:*}', ${#NLB_FAILED_MSG} chars"
  exit 1
fi
if grep -qF "${ACCOUNT_ID}" "${FAILED_4B}"; then
  echo "[verify] FAIL: the NLB's RESOURCE_FAILED message quotes AWS's text, with this account's id (#2319); observed prefix: '${NLB_FAILED_MSG%%:*}', ${#NLB_FAILED_MSG} chars"
  exit 1
fi
rm -f "${FAILED_4B}" "${EVENT_KEYS_4B}"
FAILED_4B=""
EVENT_KEYS_4B=""
echo "[verify] step 4b ok: the NLB's RESOURCE_FAILED event names the AWS failure by its class, with no account id"
if ! POST_NLB_DP="$(nlb_deletion_protection "${NLB_ARN}" 2>&1)"; then
  echo "[verify] FAIL: could not read ${NLB_ARN} after the failed destroy: ${POST_NLB_DP}"
  exit 1
fi
if [ "${POST_NLB_DP}" != "true" ]; then
  echo "[verify] FAIL: ${NLB_ARN} was left with deletion_protection.enabled '${POST_NLB_DP}' after the failed destroy (#2204)"
  exit 1
fi
if ! grep -qF "re-enabled on ${NLB_ARN}" "${DESTROY_4B_LOG}"; then
  echo "[verify] FAIL: deletion_protection.enabled is true but the destroy output carries no re-enable line for ${NLB_ARN}"
  exit 1
fi
if ! POST_DP="$(aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${USER_POOL_ID}" \
    --query 'UserPool.DeletionProtection' --output text 2>&1)"; then
  echo "[verify] FAIL: could not read ${USER_POOL_ID} after the failed destroy: ${POST_DP}"
  exit 1
fi
if [ "${POST_DP}" != "ACTIVE" ]; then
  echo "[verify] FAIL: ${USER_POOL_ID} was left with DeletionProtection '${POST_DP}' after the failed destroy (#2204)"
  exit 1
fi
POST_ADMIN_ONLY="$(aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${USER_POOL_ID}" \
  --query 'UserPool.AdminCreateUserConfig.AllowAdminCreateUserOnly' --output text)"
if [ "${POST_ADMIN_ONLY}" != "True" ]; then
  echo "[verify] FAIL: ${USER_POOL_ID} AllowAdminCreateUserOnly is '${POST_ADMIN_ONLY}' after the failed destroy — the flip or re-enable reset it (#4066)"
  exit 1
fi
if ! grep -qF "re-enabled on ${USER_POOL_ID}" "${DESTROY_4B_LOG}"; then
  echo "[verify] FAIL: DeletionProtection is ACTIVE but the destroy output carries no re-enable line for ${USER_POOL_ID}"
  exit 1
fi
rm -f "${DESTROY_4B_LOG}"
DESTROY_4B_LOG=""
aws cognito-idp delete-user-pool-domain --region "${REGION}" \
  --domain "${OOB_POOL_DOMAIN}" --user-pool-id "${USER_POOL_ID}" >/dev/null
if ! wait_pool_domain_gone "${USER_POOL_ID}"; then
  echo "[verify] FAIL: the out-of-band domain did not clear from ${USER_POOL_ID}"
  exit 1
fi
OOB_POOL_DOMAIN=""
aws ec2 delete-vpc-endpoint-service-configurations --region "${REGION}" \
  --service-ids "${OOB_ENDPOINT_SERVICE_ID}" >/dev/null
if ! wait_endpoint_service_gone "${OOB_ENDPOINT_SERVICE_ID}"; then
  echo "[verify] FAIL: the out-of-band endpoint service ${OOB_ENDPOINT_SERVICE_ID} did not go away"
  exit 1
fi
OOB_ENDPOINT_SERVICE_ID=""
echo "[verify] step 4b ok: the failed deletes put DeletionProtection back to ACTIVE on ${USER_POOL_ID} and deletion_protection.enabled back to true on ${NLB_ARN}"

# Retries are needed: EC2 can take 5-10 min to release a terminated instance's public IP, which
# blocks IGW detach.
echo "[verify] step 5: cdkd destroy --remove-protection --force (expect exit 0)"
attempt=1
max_attempts=3
while [ "${attempt}" -le "${max_attempts}" ]; do
  set +e
  ${CLI} destroy "${STACK}" --remove-protection --state-bucket "${STATE_BUCKET}" --force
  rc=$?
  set -e
  if [ "${rc}" -eq 0 ]; then
    break
  fi
  if [ "${attempt}" -lt "${max_attempts}" ]; then
    echo "[verify]   attempt ${attempt}/${max_attempts} failed (exit ${rc}) — sleeping 90s for AWS public IP release"
    sleep 90
  fi
  attempt=$((attempt + 1))
done
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: --remove-protection destroy failed after ${max_attempts} attempts (exit ${rc})"
  exit "${rc}"
fi
echo "[verify] step 5 ok: --remove-protection destroy succeeded (attempt ${attempt})"

echo "[verify] step 6: cdkd state list (stack should be gone)"
if ${CLI} state list --state-bucket "${STATE_BUCKET}" | grep -q "${STACK}"; then
  echo "[verify] FAIL: state still present after successful destroy"
  exit 1
fi
echo "[verify] step 6 ok: state cleared"
assert_gone "the superseded old table after step 5 (#8636)" \
  aws dynamodb describe-table --table-name "${OLD_TABLE_NAME}" --region "${REGION}"

echo "[verify] step 7: assert ASG-launched protected instance(s) terminated (#796)"
for iid in ${ASG_INSTANCE_IDS}; do
  if gone_probe aws ec2 describe-instances --region "${REGION}" --instance-ids "${iid}"; then
    state="terminated"
  elif ! state="$(aws ec2 describe-instances --region "${REGION}" --instance-ids "${iid}" \
      --query 'Reservations[0].Instances[0].State.Name' --output text 2>&1)"; then
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${state}" \
      && state="terminated" \
      || { echo "[verify] FAIL: describe-instances requery undetermined: ${state}"; exit 1; }
  fi
  case "${state}" in
    shutting-down|terminated)
      echo "[verify]   ${iid}: ${state} (ok)"
      ;;
    *)
      echo "[verify] FAIL: ASG instance ${iid} is '${state}', not terminating — #796 orphan"
      echo "[verify]       The launch-template DisableApiTermination=true was not flipped off before ForceDelete."
      aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${iid}" \
        --no-disable-api-termination 2>/dev/null || true
      aws ec2 terminate-instances --region "${REGION}" --instance-ids "${iid}" 2>/dev/null || true
      exit 1
      ;;
  esac
done
echo "[verify] step 7 ok: no ASG-launched orphan instance"

trap - EXIT INT TERM
echo "[verify] PASS"
