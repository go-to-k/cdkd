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
. ../cr-log-groups.sh

STACK="CdkdEcsBluegreenExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLUSTER_NAME="cdkd-ecs-bluegreen-test"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  ( set +eu
    if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" \
        --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    fi
    # Keep state.json: if state destroy fails, it is the only record of leaks and the next pre-run
    # cleanup retries it.
    for SVC_ARN in $(aws ecs list-services --cluster "${CLUSTER_NAME}" --region "${REGION}" \
        --query 'serviceArns[]' --output text 2>/dev/null); do
      aws ecs delete-service --cluster "${CLUSTER_NAME}" --service "${SVC_ARN}" \
        --force --region "${REGION}" >/dev/null 2>&1
    done
    aws ecs delete-cluster --cluster "${CLUSTER_NAME}" --region "${REGION}" >/dev/null 2>&1
    if [ -n "${STATE_BUCKET:-}" ]; then
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    fi
    sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  )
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

echo "==> Phase 1: deploy ECS blue/green service (ALB + 2 TGs + rules + infra role)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

state_output() { # $1 = output key -> value
  local out
  out="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | node -e "
    let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
      const s=JSON.parse(d);process.stdout.write(String(s.outputs[process.argv[1]] ?? ''));
    });" "$1")" || return 1
  [ -n "${out}" ] || return 1
  printf '%s' "${out}"
}
SERVICE_NAME="$(state_output ServiceName)"
DEPLOYED_CLUSTER_NAME="$(state_output ClusterName)"
BLUE_TG_ARN="$(state_output BlueTgArn)"
GREEN_TG_ARN="$(state_output GreenTgArn)"
PROD_RULE_ARN="$(state_output ProdRuleArn)"
TEST_RULE_ARN="$(state_output TestRuleArn)"
INFRA_ROLE_ARN="$(state_output InfraRoleArn)"
TASK_ROLE_ARN="$(state_output TaskRoleArn)"
VPC_ID="$(state_output VpcId)"
if [ "${DEPLOYED_CLUSTER_NAME}" != "${CLUSTER_NAME}" ]; then
  echo "FAIL: deployed cluster name '${DEPLOYED_CLUSTER_NAME}' != expected '${CLUSTER_NAME}' (fixture drifted from its cleanup sweep)" >&2
  exit 1
fi
echo "    service: ${SERVICE_NAME}"

SVC_JSON="$(aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" \
  --region "${REGION}" --query 'services[0]' --output json)"
read_svc() { # $1 = node -e JSON path expression over the service object
  printf '%s' "${SVC_JSON}" | node -e "
    let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
      const s=JSON.parse(d);
      const v=process.argv[1].split('.').reduce((a,k)=>a?.[k], s);
      process.stdout.write(String(v ?? ''));
    });" "$1" || return 1
}
STRATEGY="$(read_svc 'deploymentConfiguration.strategy')"
if [ "${STRATEGY}" != "BLUE_GREEN" ]; then
  echo "FAIL: deploymentConfiguration.strategy is '${STRATEGY}', expected BLUE_GREEN" >&2
  exit 1
fi
ADV_ALT="$(read_svc 'loadBalancers.0.advancedConfiguration.alternateTargetGroupArn')"
ADV_PROD="$(read_svc 'loadBalancers.0.advancedConfiguration.productionListenerRule')"
ADV_TEST="$(read_svc 'loadBalancers.0.advancedConfiguration.testListenerRule')"
ADV_ROLE="$(read_svc 'loadBalancers.0.advancedConfiguration.roleArn')"
if [ "${ADV_ALT}" != "${GREEN_TG_ARN}" ]; then
  echo "FAIL: advancedConfiguration.alternateTargetGroupArn is '${ADV_ALT}', expected '${GREEN_TG_ARN}' (the #1473 forward did not reach AWS)" >&2
  exit 1
fi
if [ "${ADV_PROD}" != "${PROD_RULE_ARN}" ]; then
  echo "FAIL: advancedConfiguration.productionListenerRule is '${ADV_PROD}', expected '${PROD_RULE_ARN}'" >&2
  exit 1
fi
if [ "${ADV_TEST}" != "${TEST_RULE_ARN}" ]; then
  echo "FAIL: advancedConfiguration.testListenerRule is '${ADV_TEST}', expected '${TEST_RULE_ARN}'" >&2
  exit 1
fi
if [ "${ADV_ROLE}" != "${INFRA_ROLE_ARN}" ]; then
  echo "FAIL: advancedConfiguration.roleArn is '${ADV_ROLE}', expected '${INFRA_ROLE_ARN}'" >&2
  exit 1
fi
echo "    OK: all four AdvancedConfiguration members reached AWS (alternate TG + prod/test rules + role)"

HOOK_DETAILS="$(printf '%s' "${SVC_JSON}" | node -e "
  let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
    const h=JSON.parse(d).deploymentConfiguration?.lifecycleHooks?.[0]?.hookDetails;
    process.stdout.write(typeof h + ' ' + JSON.stringify(h));
  });")"
if [ "${HOOK_DETAILS}" != 'object {"mode":"strict","n":1}' ]; then
  echo "FAIL: #7878 lifecycleHooks[0].hookDetails read back as '${HOOK_DETAILS}', expected the object {\"mode\":\"strict\",\"n\":1} (a JSON-string HookDetails was sent as a string)" >&2
  exit 1
fi
echo "    OK: #7878 the JSON-string HookDetails reached AWS as an object"
DRIFT_REPORT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || true
HOOK_DRIFT="$(printf '%s' "${DRIFT_REPORT}" | jq -r --arg stack "${STACK}" '
  [.[] | select(.stack == $stack)] as $r |
  if ($r | length) != 1 then error("no single drift report for the stack") else
  [$r[0].drifted[] | tostring | select(test("HookDetails"))] | length end')" || {
  echo "FAIL: #7878 could not read cdkd drift --json for ${STACK}: ${DRIFT_REPORT}" >&2
  exit 1
}
if [ "${HOOK_DRIFT}" != "0" ]; then
  echo "FAIL: #7878 cdkd drift reports HookDetails (template string vs AWS object) as drift" >&2
  exit 1
fi
echo "    OK: #7878 cdkd drift does not report the HookDetails spelling as drift"

KEEP_SVC="$(state_output KeepSvcName7538)"
KEEP_TG="$(state_output KeepTgArn7538)"
KEEP_SD="$(state_output KeepSdId7538)"
DETACH_SVC="$(state_output DetachSvcName7538)"
DETACH_TG="$(state_output DetachTgArn7538)"
DETACH_SD="$(state_output DetachSdId7538)"
svc_refs() { # $1 = service name -> "<target group arns> <registry ids>", '-' for none
  local tgs sds
  tgs="$(aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "$1" --region "${REGION}" \
    --query 'services[0].loadBalancers[].targetGroupArn' --output text)" || return 1
  sds="$(aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "$1" --region "${REGION}" \
    --query 'services[0].serviceRegistries[].registryArn' --output text)" || return 1
  printf '%s %s' "${tgs:--}" "$(printf '%s' "${sds:--}" | sed 's|.*/||')"
}
expect_refs() { # $1 = service name, $2 = expected svc_refs, $3 = failure text
  local got
  got="$(svc_refs "$1")" || { echo "FAIL: could not read service $1" >&2; exit 1; }
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $3 (service $1 holds '${got}', expected '$2')" >&2
    exit 1
  fi
}
expect_refs "${KEEP_SVC}" "${KEEP_TG} ${KEEP_SD}" "phase 1 KeepSvc7538 is not attached"
expect_refs "${DETACH_SVC}" "${DETACH_TG} ${DETACH_SD}" "phase 1 DetachSvc7538 is not attached"

echo "==> Phase 1b (#7538): drop KeepSvc's references (referents stay) and DetachSvc's with its referents"
LOG_7538="$(mktemp)"
CDKD_TEST_7538=keep node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${LOG_7538}"
if grep -qE 'DetachSvc7538[A-Za-z0-9]* \(AWS::ECS::Service\): detached' "${LOG_7538}"; then
  echo "FAIL: #7538 DetachSvc7538 was detached by the referent's delete, not by its own update in the same deploy" >&2
  exit 1
fi
rm -f "${LOG_7538}"
expect_refs "${KEEP_SVC}" "${KEEP_TG} ${KEEP_SD}" \
  "#7538 KeepSvc7538 lost a reference its template dropped while the referents stay (CloudFormation keeps both attached)"
expect_refs "${DETACH_SVC}" "- -" \
  "#7538 DetachSvc7538 still holds a reference after the same deploy removed its target group and Cloud Map service"
assert_gone "#7538 DetachSvc's target group still exists" aws elbv2 describe-target-groups --target-group-arns "${DETACH_TG}" --region "${REGION}"
assert_gone "#7538 DetachSvc's Cloud Map service still exists" aws servicediscovery get-service --id "${DETACH_SD}" --region "${REGION}"
echo "    OK: removed references kept; references to referents leaving the stack detached"

echo "==> Phase 1c (#7538): a later deploy removes KeepSvc's target group and Cloud Map service"
LOG_7538="$(mktemp)"
CDKD_TEST_7538=later node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${LOG_7538}"
# Positive control: must use the same pattern as phase 1b's negative grep.
if ! grep -qE 'KeepSvc7538[A-Za-z0-9]* \(AWS::ECS::Service\): detached' "${LOG_7538}"; then
  echo "FAIL: #7538 phase 1c printed no delete-time detach line for KeepSvc7538 (the phase 1b grep would be vacuous)" >&2
  exit 1
fi
rm -f "${LOG_7538}"
expect_refs "${KEEP_SVC}" "- -" \
  "#7538 KeepSvc7538 still points at the target group / Cloud Map service a later deploy removed"
assert_gone "#7538 KeepSvc's target group still exists" aws elbv2 describe-target-groups --target-group-arns "${KEEP_TG}" --region "${REGION}"
assert_gone "#7538 KeepSvc's Cloud Map service still exists" aws servicediscovery get-service --id "${KEEP_SD}" --region "${REGION}"
echo "    OK: the later deploy detached the kept references before deleting their referents"

echo "==> Phase 1d (#9756): back to rolling: the strategy, bake time, hook and blue side leave the template"
# As left by the earlier phases, so only the main service changes.
CDKD_TEST_7538=later CDKD_TEST_9756=rolling node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SVC_JSON="$(aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" \
  --region "${REGION}" --query 'services[0]' --output json)"
ROLLED_BACK="$(printf '%s' "${SVC_JSON}" | jq -c '[.deploymentConfiguration.strategy,
  .deploymentConfiguration.bakeTimeInMinutes, (.deploymentConfiguration.lifecycleHooks // []),
  [.loadBalancers[] | [.targetGroupArn, .advancedConfiguration]]]')"
WANT_ROLLING="$(jq -nc --arg tg "${GREEN_TG_ARN}" '["ROLLING",0,[],[[$tg,null]]]')"
if [ "${ROLLED_BACK}" != "${WANT_ROLLING}" ]; then
  echo "FAIL: #9756 the service reads '${ROLLED_BACK}' after its template dropped blue/green, expected '${WANT_ROLLING}' (what CloudFormation leaves)" >&2
  exit 1
fi
assert_gone "#9756 the blue target group still exists" aws elbv2 describe-target-groups --target-group-arns "${BLUE_TG_ARN}" --region "${REGION}"
echo "    OK: #9756 the service is rolling again, with no bake time, hook or blue target group"

echo "==> Phase 1e (#9756): drift --revert clears a hook added outside cdkd"
aws ecs update-service --cluster "${CLUSTER_NAME}" --service "${SERVICE_NAME}" --region "${REGION}" \
  --deployment-configuration 'lifecycleHooks=[{targetType=PAUSE,lifecycleStages=[POST_SCALE_UP]}]' >/dev/null
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
HOOKS_LEFT="$(aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" \
  --region "${REGION}" --query 'length(services[0].deploymentConfiguration.lifecycleHooks || `[]`)' --output text)"
if [ "${HOOKS_LEFT}" != "0" ]; then
  echo "FAIL: #9756 drift --revert left ${HOOKS_LEFT} lifecycle hook(s) the state does not record" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: #9756 the hook is gone and no drift is left"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# describe-clusters does not error on a missing cluster: it reads None (empty clusters[]) or
# INACTIVE.
CLUSTER_STATUS="$(aws ecs describe-clusters --clusters "${CLUSTER_NAME}" --region "${REGION}" --query 'clusters[0].status' --output text)"
if [ "${CLUSTER_STATUS}" != "None" ] && [ "${CLUSTER_STATUS}" != "INACTIVE" ]; then
  echo "FAIL: cluster status after destroy is '${CLUSTER_STATUS}', expected gone/INACTIVE" >&2
  exit 1
fi
assert_gone "blue target group still exists after destroy" aws elbv2 describe-target-groups --target-group-arns "${BLUE_TG_ARN}" --region "${REGION}"
assert_gone "green target group still exists after destroy" aws elbv2 describe-target-groups --target-group-arns "${GREEN_TG_ARN}" --region "${REGION}"
assert_gone "production listener rule still exists after destroy" aws elbv2 describe-rules --rule-arns "${PROD_RULE_ARN}" --region "${REGION}"
assert_gone "test listener rule still exists after destroy" aws elbv2 describe-rules --rule-arns "${TEST_RULE_ARN}" --region "${REGION}"
ALB_COUNT="$(aws elbv2 describe-load-balancers --region "${REGION}" \
  --query "length(LoadBalancers[?VpcId=='${VPC_ID}'])" --output text)"
if [ "${ALB_COUNT}" != "0" ]; then
  echo "FAIL: ${ALB_COUNT} load balancer(s) still exist in ${VPC_ID} after destroy" >&2
  exit 1
fi
ROLE_NAME="${INFRA_ROLE_ARN##*/}"
assert_gone "ECS infrastructure role still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
TASK_ROLE_NAME="${TASK_ROLE_ARN##*/}"
assert_gone "task role still exists after destroy" aws iam get-role --role-name "${TASK_ROLE_NAME}"
assert_gone "VPC still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
echo "    ECS + ELB + IAM + VPC resources deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — ECS blue/green AdvancedConfiguration reached AWS; clean destroy, 0 orphans"
