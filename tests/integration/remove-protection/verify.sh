#!/usr/bin/env bash
#
# End-to-end real-AWS validation for `cdkd destroy --remove-protection`.
#
# Steps:
#   1. install + build cdkd (root) + install fixture deps
#   2. cdkd deploy CdkdRemoveProtectionExample
#      (every resource created with deletion-protection ENABLED)
#   2c/2d. (issue #5354) re-deploy with the DynamoDB table's
#      DeletionProtectionEnabled removed -> expect it false, then with it set
#      again -> expect it true, on the same table
#   2e/2f. (issue #7635) re-deploy with a protected log group removed ->
#      expect exit 2 and a warning naming the deletion protection; turn it off
#      out of band and re-deploy -> expect the log group deleted
#   2g. (issue #8636) replace the protected table -> its old copy is kept,
#      and the kept remedy names --remove-protection; 3a checks the
#      destroy's superseded line, and 6 that step 5 deleted the old copy
#   3. NEGATIVE: cdkd destroy --force (no --remove-protection)
#      -> expect non-zero exit; stack state must remain
#   4. cdkd state list  -> stack still listed (not stripped from state)
#   4b. COMPENSATION (issue #2204): add an out-of-band hosted-UI domain to
#      the user pool (DeleteUserPool then refuses TERMINALLY), run
#      cdkd destroy --remove-protection --force -> expect non-zero, and
#      assert the pool's DeletionProtection is back to ACTIVE: cdkd turned
#      it off, the delete failed, so cdkd must put it back. Also assert
#      AllowAdminCreateUserOnly is still true: the flip and re-enable echo
#      the pool back instead of resetting what they omit (issue #4066). In
#      the SAME destroy, an out-of-band VPC endpoint service on the NLB makes
#      DeleteLoadBalancer refuse terminally; assert the NLB's
#      deletion_protection.enabled is back to true. Then delete the domain
#      and the endpoint service.
#   5. POSITIVE: cdkd destroy --remove-protection --force
#      -> expect exit 0
#   6. cdkd state list -> stack must be GONE
#
# Auto-resolves AWS account ID + state bucket. Run from anywhere.
#
# This integ leaks expensive resources (ALB / EC2 / ASG) on a botched
# run — the cleanup trap re-attempts destroy WITH --remove-protection
# on any failure exit so a failing assertion does not orphan AWS
# resources.
set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------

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

# Step 4b's out-of-band user pool domain (issue #2204). Not in cdkd state, so
# cdkd's destroy cannot remove it: cleanup deletes it FIRST. Set just before
# the create; the pool id is read from state right after the step-2 deploy.
USER_POOL_ID=""
OOB_POOL_DOMAIN=""
# Step 4b's out-of-band VPC endpoint service on the NLB (issue #2204): not in
# cdkd state either, and while it stands DeleteLoadBalancer refuses, so cleanup
# deletes it FIRST too. The NLB ARN is read from state after the deploy.
NLB_ARN=""
OOB_ENDPOINT_SERVICE_ID=""
# Step 4b's captured destroy output; removed by cleanup too, since a signal
# landing mid-destroy never reaches the step's own `rm`.
DESTROY_4B_LOG=""
# Step 3's captured destroy output (issue #6855), removed by cleanup the same way.
DESTROY_3_LOG=""
# Step 2e's captured deploy output (issue #7635), removed by cleanup the same way.
DEPLOY_2E_LOG=""
# Step 2g's (issue #8636), the same way.
DEPLOY_2G_LOG=""
# Step 4b's go-to-k/cdkd#2319 check: the deployments/*.jsonl keys before the
# destroy, and the RESOURCE_FAILED events read after it (AWS text: removed by
# cleanup on every exit).
EVENT_KEYS_4B=""
FAILED_4B=""

# Poll until the endpoint service is gone (not found, or Deleted): the NLB
# stays associated until it is. Returns non-zero when it is still there after
# 2 min.
wait_endpoint_service_gone() { # usage: wait_endpoint_service_gone <service id>
  local state="" err=""
  err="$(mktemp)"
  for _ in $(seq 1 24); do
    # ONE read, classified here: a probe followed by a second read would fail
    # the wait when the service went away between the two. stderr apart, so a
    # CLI warning on a successful read does not read as a state.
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

# The NLB's deletion_protection.enabled attribute, as ELBv2 reports it.
nlb_deletion_protection() { # usage: nlb_deletion_protection <load balancer arn>
  aws elbv2 describe-load-balancer-attributes --region "${REGION}" --load-balancer-arn "$1" \
    --query "Attributes[?Key=='deletion_protection.enabled'].Value | [0]" --output text
}

# Poll until the pool no longer reports a domain: DeleteUserPool keeps
# refusing until it does. Returns non-zero when it is still there after 2 min.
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

# This stack's deployments/*.jsonl keys, sorted, one per line (go-to-k/cdkd#2319).
# A failed listing returns non-zero, so a caller never reads an empty list as
# "no new events".
deployment_event_keys() {
  local listed
  listed="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
    --prefix "cdkd/${STACK}/${REGION}/deployments/" --output json)" || return 1
  printf '%s' "${listed}" | jq -r '.Contents // [] | .[].Key | select(endswith(".jsonl"))' | LC_ALL=C sort
}

# On failure, retry destroy with --remove-protection so we never leak
# expensive AWS resources. The trap is intentionally aggressive — the
# whole point of this integ is verifying the bypass path, so using it
# in cleanup is correct.
cleanup() {
  rc=$?
  [ -n "${DESTROY_4B_LOG}" ] && rm -f "${DESTROY_4B_LOG}"
  [ -n "${DESTROY_3_LOG}" ] && rm -f "${DESTROY_3_LOG}"
  [ -n "${DEPLOY_2E_LOG}" ] && rm -f "${DEPLOY_2E_LOG}"
  [ -n "${DEPLOY_2G_LOG}" ] && rm -f "${DEPLOY_2G_LOG}"
  [ -n "${EVENT_KEYS_4B}" ] && rm -f "${EVENT_KEYS_4B}"
  [ -n "${FAILED_4B}" ] && rm -f "${FAILED_4B}"
  if [ "${rc}" -ne 0 ]; then
    # Step 4b's out-of-band domain first: while it stands, DeleteUserPool
    # refuses and the destroy below leaks the pool.
    if [ -n "${OOB_POOL_DOMAIN}" ] && [ -n "${USER_POOL_ID}" ]; then
      aws cognito-idp delete-user-pool-domain --region "${REGION}" \
        --domain "${OOB_POOL_DOMAIN}" --user-pool-id "${USER_POOL_ID}" >/dev/null 2>&1 || true
      wait_pool_domain_gone "${USER_POOL_ID}" || true
    fi
    # Likewise the endpoint service: while it stands, DeleteLoadBalancer
    # refuses and the destroy below leaks the NLB (and the VPC behind it).
    # A create that landed while the CLI still failed leaves the id unset:
    # find it by the tag step 4b gives it.
    # Only one backed by THIS run's NLB. A failed lookup is reported and
    # skipped (stderr apart, so a CLI warning is not read as an id): the
    # destroy below still runs.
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
    # Every live one the lookup found (an earlier run may have left another),
    # or the one step 4b captured.
    for svc in ${OOB_ENDPOINT_SERVICE_ID}; do
      aws ec2 delete-vpc-endpoint-service-configurations --region "${REGION}" \
        --service-ids "${svc}" >/dev/null 2>&1 || true
      # A subshell, so nothing in the wait can end the cleanup before its destroy.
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

# Step 4b's user pool id, read NOW: step 3's failing destroy writes back a
# state snapshot with `outputs: {}`, so the output is gone by step 4b.
USER_POOL_ID="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s).state?.outputs??{};if(!o.UserPoolId)throw new Error("no UserPoolId output");process.stdout.write(String(o.UserPoolId))})')"
case "${USER_POOL_ID}" in
  "${REGION}"_?*) ;;
  *)
    echo "[verify] FAIL: UserPoolId output '${USER_POOL_ID}' is not a ${REGION} pool id"
    exit 1
    ;;
esac
# The NLB's ARN, read now for the same reason.
NLB_ARN="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s).state?.outputs??{};if(!o.NlbArn)throw new Error("no NlbArn output");process.stdout.write(String(o.NlbArn))})')"
case "${NLB_ARN}" in
  arn:*:elasticloadbalancing:"${REGION}":*:loadbalancer/net/?*) ;;
  *)
    echo "[verify] FAIL: NlbArn output '${NLB_ARN}' is not a ${REGION} NLB ARN"
    exit 1
    ;;
esac

# ── Capture the ASG-launched, termination-protected instance (issue #796) ──
# The ProtectedAsg launches one t3.nano whose launch template sets
# DisableApiTermination: true. ASG-level DeletionProtection + ForceDelete
# does NOT clear that EC2-level flag, so without the #796 fix the instance
# survives the group delete and ORPHANS. We capture its id now (the ASG is
# named with the stack prefix) and assert after the protected destroy that
# it is terminating/terminated — the direct proof the bypass enumerated the
# group's instances and flipped their termination protection off.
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

# ── Steps 2c / 2d: DeletionProtectionEnabled on the UPDATE path (#5354) ──
# `update()` never sent DeletionProtectionEnabled, so a re-deploy that turned
# it off (2c: the property REMOVED, which CloudFormation treats as off) or on
# (2d) went green while the table kept its old setting. Pre-fix, 2c's
# assertion is the red one: the table stays protected. 2d also puts the
# protection back, which step 3 below needs.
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
# Precondition, so 2c's "false" cannot pass on a table that was never on.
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
# Same table throughout: both toggles were in-place updates, not replacements.
CREATED_P2="$(table_created)"
if [ "${CREATED_P0}" != "${CREATED_P2}" ]; then
  echo "[verify] FAIL (#5354): ${TABLE_NAME} was replaced (CreationDateTime ${CREATED_P0} -> ${CREATED_P2})"
  exit 1
fi
echo "[verify] step 2d ok: DeletionProtectionEnabled is true, same table"

# Issue #7635: a protected log group REMOVED from the template. AWS refuses
# its delete, the deploy keeps it (exit 2), and the warning must name the
# deletion protection instead of only promising a retry. The "was removed
# from the template" phrase on the same line is the sentinel. 2f turns the
# protection off out of band, as the warning says, and the next deploy
# deletes it. Every later step destroys from state, so the token stays set.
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

# Issue #8636: replace the protected table. AWS refuses the old copy's delete,
# the deploy keeps it as a superseded entry, and the kept remedy must name
# --remove-protection, not a plain `cdkd destroy`, which fails the same way.
# Step 3a then checks the destroy's superseded line; step 5 deletes it.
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
# The command carries the run's flags (--state-bucket), so match its head only.
if [[ "${kept_old}" != *'cdkd destroy --remove-protection'* || "${kept_old}" == *'`cdkd destroy` deletes it'* ]]; then
  echo "[verify] FAIL (#8636): the kept old copy's remedy does not name --remove-protection: ${kept_old}"
  exit 1
fi
echo "[verify] step 2g ok: the kept old copy names --remove-protection"

# ── NEGATIVE TEST ─────────────────────────────────────────────────
# Without --remove-protection cdkd must NOT silently strip protected
# resources. Every resource in the stack carries delete-protection in
# some form, so AWS will reject every per-resource delete and cdkd
# should surface that as PartialFailureError (exit 2 — see
# src/utils/error-handler.ts).
# `--resource-timeout 6m` caps each per-resource wait at 6 min so the
# step finishes in ~6-7 min instead of the default 30 min global
# deadline. The negative test only needs to confirm that AWS rejects
# the protected-resource deletes — once the rejections fire, cdkd
# surfaces PartialFailureError. The remaining un-protected resources
# (Subnets / IGW / VPC etc.) cannot complete because the protected
# resources block the dependency chain (EC2 instance keeps the
# subnet ENI alive, ALB keeps the IGW IP attached, etc.); without
# the per-resource cap, the Subnet waits the full 30 min before
# yielding. 6m is the minimum that exceeds the default 5m
# `--resource-warn-after` (cdkd validates `warn < timeout`).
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

# Issue #6855: each protection refusal's failure line is followed by cdkd's
# line naming the protection and --remove-protection. The failure line is the
# sentinel: its absence means the resource did not fail the way this reads.
echo "[verify] step 3a: each protected resource's failure names --remove-protection (#6855)"
PROTECTION_HINT='AWS refused the delete because deletion protection is on for this resource.'
for prefix in ProtectedLogGroup ProtectedTable ProtectedUserPool ProtectedInstance ProtectedAlb ProtectedNlb ProtectedAsg; do
  # The line after this resource's failure line, ANSI colour stripped. One awk
  # reading the file: a pipe into an early-exiting awk can SIGPIPE the writer.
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
# Issue #8636: the superseded old table's line names it too, never a plain re-run.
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

# State must still exist — destroy was rejected, not partially applied.
echo "[verify] step 4: cdkd state list (stack should still be listed)"
if ! ${CLI} state list --state-bucket "${STATE_BUCKET}" | grep -q "${STACK}"; then
  echo "[verify] FAIL: state was stripped despite destroy failing"
  exit 1
fi
echo "[verify] step 4 ok: state preserved"

# ── COMPENSATION ARM (issue #2204) ────────────────────────────────
# `--remove-protection` turns the user pool's DeletionProtection OFF, then
# deletes it. When that delete fails TERMINALLY, cdkd must turn the guard back
# ON before reporting the failure: a destroy that did not happen must not leave
# a live pool with its guard stripped. An out-of-band hosted-UI domain makes
# DeleteUserPool refuse ("has a domain configured that should be deleted
# first"), which matches no retryable pattern. The NLB is the same arm for
# ELBv2's deletion_protection.enabled: an out-of-band VPC endpoint service
# backed by it makes DeleteLoadBalancer refuse ("currently associated with
# another service"), terminal too. This destroy deletes the rest of the stack
# except what the two refused resources depend on: since go-to-k/cdkd#5670
# those (the NLB's subnets and the VPC behind them among them) are kept and
# counted as blocked, as CloudFormation's DELETE_FAILED keeps them. Step 5
# then deletes what is left.
#
# The log group has no counterpart arm: no DeleteLogGroup refusal that is both
# TERMINAL and constructible from outside exists (an IAM deny reads "not
# authorized to perform", which is retryable, and exhausting the retry cap is
# a documented non-compensated case), so its compensation is unit-tested only.
# The Auto Scaling group has none for the same reason: `ForceDelete` deletes
# the instances and outstanding lifecycle actions that make
# DeleteAutoScalingGroup refuse otherwise, and no other terminal refusal is
# known to be constructible from outside.
echo "[verify] step 4b: --remove-protection compensation on terminally failing user pool + NLB deletes (#2204)"
# Precondition: the guard is ON going in, or the assertion below is vacuous
# (step 3's bare destroy must not have touched it).
PRE_DP="$(aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${USER_POOL_ID}" \
  --query 'UserPool.DeletionProtection' --output text)"
if [ "${PRE_DP}" != "ACTIVE" ]; then
  echo "[verify] FAIL: precondition — ${USER_POOL_ID} DeletionProtection is '${PRE_DP}', not ACTIVE"
  exit 1
fi
# Issue #4066: a member UpdateUserPool RESETS when a call omits it. The CDK
# default (self sign-up off) is AllowAdminCreateUserOnly: true, measured to
# reset to false -- self sign-up switched ON -- under a DeletionProtection-only
# write. Precondition first, so the assertion after the destroy is not vacuous.
PRE_ADMIN_ONLY="$(aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${USER_POOL_ID}" \
  --query 'UserPool.AdminCreateUserConfig.AllowAdminCreateUserOnly' --output text)"
if [ "${PRE_ADMIN_ONLY}" != "True" ]; then
  echo "[verify] FAIL: precondition — ${USER_POOL_ID} AllowAdminCreateUserOnly is '${PRE_ADMIN_ONLY}', not True"
  exit 1
fi
# A hosted-UI prefix: lowercase letters, digits and hyphens, no "aws" /
# "amazon" / "cognito", globally unique. Random rather than account-derived:
# the prefix is a publicly resolvable name while it exists.
OOB_POOL_DOMAIN="cdkd-rp-$(date +%s)-$(openssl rand -hex 4)"
aws cognito-idp create-user-pool-domain --region "${REGION}" \
  --domain "${OOB_POOL_DOMAIN}" --user-pool-id "${USER_POOL_ID}" >/dev/null
# The NLB's precondition, for the same reason as the pool's.
PRE_NLB_DP="$(nlb_deletion_protection "${NLB_ARN}")"
if [ "${PRE_NLB_DP}" != "true" ]; then
  echo "[verify] FAIL: precondition — ${NLB_ARN} deletion_protection.enabled is '${PRE_NLB_DP}', not true"
  exit 1
fi
# Assigned straight from the create's output: the cleanup deletes it by this id
# from here on.
OOB_ENDPOINT_SERVICE_ID="$(aws ec2 create-vpc-endpoint-service-configuration --region "${REGION}" \
  --network-load-balancer-arns "${NLB_ARN}" --no-acceptance-required \
  --tag-specifications "ResourceType=vpc-endpoint-service,Tags=[{Key=Name,Value=${STACK}-4b}]" \
  --query 'ServiceConfiguration.ServiceId' --output text)"
case "${OOB_ENDPOINT_SERVICE_ID}" in
  vpce-svc-?*) ;;
  *)
    echo "[verify] FAIL: create-vpc-endpoint-service-configuration returned '${OOB_ENDPOINT_SERVICE_ID}'"
    # Cleared, so the cleanup finds a service that may still have been created
    # by its tag instead of trying to delete this non-id.
    OOB_ENDPOINT_SERVICE_ID=""
    exit 1
    ;;
esac
# Wait for it to be Available, so the association the refusal needs is in place
# before the destroy reaches the NLB.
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
# The destroy's RESOURCE_FAILED events carry no physicalId, so the NLB's is
# found by the logical id its state record holds.
NLB_LOGICAL_ID="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | NLB_ARN="${NLB_ARN}" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).state?.resources??{};const ids=Object.keys(r).filter(k=>r[k]?.physicalId===process.env.NLB_ARN);if(ids.length!==1)throw new Error("expected one state record for the NLB, found "+ids.length);process.stdout.write(ids[0])})')"
EVENT_KEYS_4B="$(mktemp)"
if ! deployment_event_keys > "${EVENT_KEYS_4B}"; then
  echo "[verify] FAIL: could not list s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/deployments/ before step 4b's destroy"
  exit 1
fi
DESTROY_4B_LOG="$(mktemp)"
# `--resource-timeout 6m`: as in step 3, caps the waits of the resources this
# destroy cannot finish (the IGW public-IP lag, and the subnets and VPC the
# surviving NLB holds) so the step does not sit out
# the 30 min default before its expected failure.
set +e
${CLI} destroy "${STACK}" --remove-protection --state-bucket "${STATE_BUCKET}" --force \
  --resource-timeout 6m > "${DESTROY_4B_LOG}" 2>&1
rc=$?
set -e
cat "${DESTROY_4B_LOG}"
# The NLB's own delete failure, pulled out: if this arm goes red, it tells an
# AWS refusal worded as retryable (the re-enable never runs) apart from a
# regression in the fix.
echo "[verify] step 4b NLB delete failure line(s):"
grep -F "Failed to delete LoadBalancer" "${DESTROY_4B_LOG}" || echo "[verify]   (none found)"
if [ "${rc}" -eq 0 ]; then
  echo "[verify] FAIL: destroy succeeded although the user pool carries an out-of-band domain and the NLB an endpoint service"
  exit 1
fi
# go-to-k/cdkd#2319: the NLB's persisted RESOURCE_FAILED event names AWS's
# refusal by its class. AWS words it with the NLB's ARN (this account's id),
# and deployments/*.jsonl outlives the run. Only this destroy's new event files
# are read, so an earlier run's events cannot answer.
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
# The LAST event's whole message (`-s` slurps the events), never the last
# LINE of all of them: a multi-line message would be judged by its tail.
NLB_FAILED_MSG="$(jq -rs 'map(select(.error.message != null)) | last | .error.message // empty' "${FAILED_4B}")"
# A FAIL prints only the cdkd-authored prefix and the length: the rest may be
# AWS's text, naming accounts, roles or sessions.
if [ -z "${NLB_FAILED_MSG}" ]; then
  echo "[verify] FAIL: step 4b's destroy persisted no RESOURCE_FAILED event with an error message for ${NLB_LOGICAL_ID} (the #2319 checks below would pass for free)"
  exit 1
fi
if ! printf '%s' "${NLB_FAILED_MSG}" \
    | grep -qE "Failed to delete LoadBalancer ${NLB_LOGICAL_ID}: [A-Za-z0-9]+\. Re-run with --verbose for AWS's own message\."; then
  echo "[verify] FAIL: the NLB's RESOURCE_FAILED message is not 'Failed to delete LoadBalancer <id>: <ErrorClass>. Re-run with --verbose for AWS's own message.' (#2319); observed prefix: '${NLB_FAILED_MSG%%:*}', ${#NLB_FAILED_MSG} chars"
  exit 1
fi
# Every FAILED event this destroy wrote for the NLB, not only the last.
if grep -qF "${ACCOUNT_ID}" "${FAILED_4B}"; then
  echo "[verify] FAIL: the NLB's RESOURCE_FAILED message quotes AWS's text, with this account's id (#2319); observed prefix: '${NLB_FAILED_MSG%%:*}', ${#NLB_FAILED_MSG} chars"
  exit 1
fi
rm -f "${FAILED_4B}" "${EVENT_KEYS_4B}"
FAILED_4B=""
EVENT_KEYS_4B=""
echo "[verify] step 4b ok: the NLB's RESOURCE_FAILED event names the AWS failure by its class, with no account id"
# The NLB must still be there (its delete really failed) ...
if ! POST_NLB_DP="$(nlb_deletion_protection "${NLB_ARN}" 2>&1)"; then
  echo "[verify] FAIL: could not read ${NLB_ARN} after the failed destroy: ${POST_NLB_DP}"
  exit 1
fi
# ... with its guard back ON: before the fix this read false.
if [ "${POST_NLB_DP}" != "true" ]; then
  echo "[verify] FAIL: ${NLB_ARN} was left with deletion_protection.enabled '${POST_NLB_DP}' after the failed destroy (#2204)"
  exit 1
fi
# ... and it was cdkd that turned it off and back on in this run.
if ! grep -qF "re-enabled on ${NLB_ARN}" "${DESTROY_4B_LOG}"; then
  echo "[verify] FAIL: deletion_protection.enabled is true but the destroy output carries no re-enable line for ${NLB_ARN}"
  exit 1
fi
# The pool must still be there (the delete really failed) ...
if ! POST_DP="$(aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${USER_POOL_ID}" \
    --query 'UserPool.DeletionProtection' --output text 2>&1)"; then
  echo "[verify] FAIL: could not read ${USER_POOL_ID} after the failed destroy: ${POST_DP}"
  exit 1
fi
# ... and its guard back ON. This is the assertion the fix exists for: before
# it, the flip-off was never undone and this read INACTIVE.
if [ "${POST_DP}" != "ACTIVE" ]; then
  echo "[verify] FAIL: ${USER_POOL_ID} was left with DeletionProtection '${POST_DP}' after the failed destroy (#2204)"
  exit 1
fi
# ... and the flip and re-enable changed NOTHING else (#4066): both echo the
# pool's configuration back, so self sign-up is still off.
POST_ADMIN_ONLY="$(aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${USER_POOL_ID}" \
  --query 'UserPool.AdminCreateUserConfig.AllowAdminCreateUserOnly' --output text)"
if [ "${POST_ADMIN_ONLY}" != "True" ]; then
  echo "[verify] FAIL: ${USER_POOL_ID} AllowAdminCreateUserOnly is '${POST_ADMIN_ONLY}' after the failed destroy — the flip or re-enable reset it (#4066)"
  exit 1
fi
# The flip really happened in THIS run and was undone by cdkd, not merely never
# issued: only the compensation's line says so. A reword fails here loudly.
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

# ── POSITIVE TEST ─────────────────────────────────────────────────
# `cdkd destroy --remove-protection` should succeed end-to-end on a
# protected stack. In practice the first attempt sometimes lands
# while AWS is still releasing the EC2 instance's public IP after
# `TerminateInstances`, blocking IGW detach with `Network has some
# mapped public address(es)`. The release lag is 5-10 min in
# practice; cdkd's per-call retry budget (~1 min, exponential
# backoff capped at 8s × 10 attempts) is shorter than that, so the
# first attempt occasionally fails and a second attempt 60-90s
# later succeeds against the now-released address.
#
# This is a real cdkd issue worth fixing in a follow-up — extend
# `EC2Provider.deleteInternetGateway` / `deleteVpcGatewayAttachment`
# with a 10-min retry budget on `DependencyViolation` so a fresh
# `--remove-protection` destroy stays self-healing without operator
# intervention. Until then, retry up to 3 times with a 90s sleep
# so the integ tolerates the AWS-side lag.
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

# State must be gone.
echo "[verify] step 6: cdkd state list (stack should be gone)"
if ${CLI} state list --state-bucket "${STATE_BUCKET}" | grep -q "${STACK}"; then
  echo "[verify] FAIL: state still present after successful destroy"
  exit 1
fi
echo "[verify] step 6 ok: state cleared"
assert_gone "the superseded old table after step 5 (#8636)" \
  aws dynamodb describe-table --table-name "${OLD_TABLE_NAME}" --region "${REGION}"

# ── ORPHAN ASSERTION (issue #796) ─────────────────────────────────
# The ASG-launched, termination-protected instance(s) captured in step
# 2b MUST be terminating/terminated after the protected destroy. If the
# bypass had failed to enumerate the group's instances and flip their
# DisableApiTermination off, the instance would survive the group delete
# in `running`/`stopped` state — a silent orphan a stack-prefix scan
# misses (ASG instances carry no stack-name in their own id). State-empty
# alone does NOT catch this, which is exactly how #796 shipped.
echo "[verify] step 7: assert ASG-launched protected instance(s) terminated (#796)"
for iid in ${ASG_INSTANCE_IDS}; do
  # `terminated` is also spelled by AWS as sweeping the record entirely
  # (InvalidInstanceID.NotFound) once the terminated instance ages out.
  if gone_probe aws ec2 describe-instances --region "${REGION}" --instance-ids "${iid}"; then
    state="terminated"
  elif ! state="$(aws ec2 describe-instances --region "${REGION}" --instance-ids "${iid}" \
      --query 'Reservations[0].Instances[0].State.Name' --output text 2>&1)"; then
    # TOCTOU: the record can be swept between gone_probe and this requery.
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

# Remaining AWS orphan verification (VPC / ALB / hyperplane ENI etc.) is
# delegated to the parent agent's `/run-integ` flow (which runs `/cleanup`
# afterward). The state-empty assertion above + the #796 instance check are
# the integ's own success signals; broad AWS-side orphan auditing belongs in
# `/cleanup`.

trap - EXIT INT TERM
echo "[verify] PASS"
