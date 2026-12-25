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

STACK="CdkdCodedeployLambdaDeploymentGroupExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FN_NAME="cdkd-codedeploy-canary-fn"
HOOK_NAME="cdkd-codedeploy-canary-hook"
ALIAS_ID="Alias325C5727"
APP_NAME="cdkd-codedeploy-integ-app"
DG_NAME="cdkd-codedeploy-integ-dg"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

sweep_log_groups() {
  for prefix in "/aws/lambda/${FN_NAME}" "/aws/lambda/${HOOK_NAME}"; do
    for lg in $(aws logs describe-log-groups \
      --log-group-name-prefix "${prefix}" --region "${REGION}" \
      --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
      aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
    done
  done
}

# `--query 'deployments[]'` prints one line per page, so split on tabs and count lines, never
# length().
deployment_ids() {
  local out
  out="$(aws deploy list-deployments --application-name "${APP_NAME}" \
    --deployment-group-name "${DG_NAME}" --region "${REGION}" \
    --query 'deployments[]' --output text)" || return 1
  printf '%s\n' "${out}" | tr '\t' '\n' | grep -v -e '^$' -e '^None$' || true
}

active_deployment_ids() {
  local out
  out="$(aws deploy list-deployments --application-name "${APP_NAME}" \
    --deployment-group-name "${DG_NAME}" --region "${REGION}" \
    --include-only-statuses Created Queued InProgress Baking Ready \
    --query 'deployments[]' --output text)" || return 1
  printf '%s\n' "${out}" | tr '\t' '\n' | grep -v -e '^$' -e '^None$' || true
}

count_lines() { grep -c . <<<"$1" || true; }

alias_weights() {
  aws lambda get-alias --function-name "${FN_NAME}" --name live --region "${REGION}" \
    --query 'length(keys(RoutingConfig.AdditionalVersionWeights || `{}`))' --output text
}

# IAM is global: take roles from this run's state, not a name listing, which would match a
# concurrent run elsewhere.
state_roles() {
  local json
  json="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json)" || return 1
  printf '%s' "${json}" | STACK="${STACK}" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).state.resources;for(const k of Object.keys(r)){const x=r[k];if(x.resourceType==="AWS::IAM::Role"&&typeof x.physicalId==="string"&&x.physicalId.startsWith(process.env.STACK+"-"))console.log(x.physicalId)}})'
}
delete_role() { # <role name> -- best effort: its managed and inline policies, then the role
  ( set +eu
    local p
    for p in $(aws iam list-attached-role-policies --role-name "$1" \
      --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
      aws iam detach-role-policy --role-name "$1" --policy-arn "${p}" >/dev/null 2>&1
    done
    for p in $(aws iam list-role-policies --role-name "$1" --query 'PolicyNames[]' --output text 2>/dev/null); do
      aws iam delete-role-policy --role-name "$1" --policy-name "${p}" >/dev/null 2>&1
    done
    aws iam delete-role --role-name "$1" >/dev/null 2>&1
    true )
}

fixture_log_groups() {
  local prefix out
  for prefix in "/aws/lambda/${FN_NAME}" "/aws/lambda/${HOOK_NAME}"; do
    out="$(aws logs describe-log-groups --log-group-name-prefix "${prefix}" --region "${REGION}" \
      --query 'logGroups[].logGroupName' --output text)" || return 1
    printf '%s\n' "${out}" | tr '\t' '\n' | awk 'NF' | grep -v '^None$' || true
  done
}

# CodeSha256 differs on every update of the same code (fresh zip timestamp), so read the
# deployment package.
hook_code_status() {
  local url dir
  url="$(aws lambda get-function --function-name "${HOOK_NAME}" --region "${REGION}" \
    --query 'Code.Location' --output text)" || return 1
  dir="$(mktemp -d)"
  if ! curl -sSf -o "${dir}/code.zip" "${url}"; then
    rm -rf "${dir}"
    return 1
  fi
  unzip -p "${dir}/code.zip" index.js | grep -oE "status: '(Succeeded|Failed)'" | head -1 \
    | sed -E "s/status: '([A-Za-z]+)'/\1/" || true
  rm -rf "${dir}"
}

state_alias_version() {
  local json
  json="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json 2>/dev/null)" || return 1
  printf '%s' "${json}" | ALIAS_ID="${ALIAS_ID}" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).state.resources[process.env.ALIAS_ID];process.stdout.write(String((r&&r.properties&&r.properties.FunctionVersion)||""))})'
}

invoke_returns() { # usage: invoke_returns <version string>
  local out
  out="$(mktemp)"
  aws lambda invoke --function-name "${FN_NAME}:live" --region "${REGION}" \
    "${out}" >/dev/null
  if ! grep -q "\"version\":\"$1\"" "${out}"; then
    echo "FAIL: invoke through alias did not return $1: $(cat "${out}")" >&2
    rm -f "${out}"
    exit 1
  fi
  rm -f "${out}"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Read this run's roles before the state record goes.
  local cleanup_roles=""
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    cleanup_roles="$(state_roles 2>/dev/null)"
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Stop in-flight deployments before deleting the application, so CodeDeploy does not keep
  # shifting a deleted alias.
  for d in $(active_deployment_ids 2>/dev/null); do
    aws deploy stop-deployment --deployment-id "${d}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws deploy delete-application --application-name "${APP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws lambda delete-function --function-name "${FN_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws lambda delete-function --function-name "${HOOK_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  case "${STACK}" in
    CdkdCodedeployLambdaDeploymentGroupExample)
      for r in ${cleanup_roles}; do
        case "${r}" in "${STACK}"-?*) delete_role "${r}" ;; esac
      done
      for a in $(aws cloudwatch describe-alarms --alarm-name-prefix "${STACK}-" \
          --region "${REGION}" --query 'MetricAlarms[].AlarmName' --output text 2>/dev/null); do
        case "${a}" in "${STACK}"-?*) aws cloudwatch delete-alarms --alarm-names "${a}" --region "${REGION}" >/dev/null 2>&1 ;; esac
      done ;;
    *) echo "WARN: teardown sweep refused: unexpected STACK '${STACK}' for the IAM role sweep" >&2 ;;
  esac
  sweep_log_groups
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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

echo "==> Phase 1: deploy baseline (code v1, --update-policy)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_HOOK node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --update-policy

PLATFORM="$(aws deploy get-application --application-name "${APP_NAME}" \
  --region "${REGION}" --query 'application.computePlatform' --output text)"
if [ "${PLATFORM}" != "Lambda" ]; then
  echo "FAIL: expected application computePlatform=Lambda, got '${PLATFORM}'" >&2
  exit 1
fi

DG_JSON="$(aws deploy get-deployment-group --application-name "${APP_NAME}" \
  --deployment-group-name "${DG_NAME}" --region "${REGION}" \
  --query 'deploymentGroupInfo.[deploymentConfigName,deploymentStyle.deploymentType]' \
  --output text)"
if [ "${DG_JSON}" != "CodeDeployDefault.LambdaCanary10Percent5Minutes	BLUE_GREEN" ]; then
  echo "FAIL: unexpected deployment group config/style: '${DG_JSON}'" >&2
  exit 1
fi
echo "    Application (Lambda) + DeploymentGroup (Canary10Percent5Minutes, BLUE_GREEN) reached AWS"

# Lambda never reuses a function name's version numbers, even after delete and re-create, so
# assert relatively.
ALIAS_V1="$(aws lambda get-alias --function-name "${FN_NAME}" --name live \
  --region "${REGION}" --query 'FunctionVersion' --output text)"
case "${ALIAS_V1}" in
  ''|*[!0-9]*)
    echo "FAIL: expected alias at a numeric version after Phase 1, got '${ALIAS_V1}'" >&2
    exit 1 ;;
esac
echo "    Alias 'live' -> version ${ALIAS_V1}"

PROVISIONED_BY="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=j.state.resources;const k=Object.keys(r).find(x=>r[x].resourceType==="AWS::CodeDeploy::DeploymentGroup");process.stdout.write((r[k]&&r[k].provisionedBy)||"")})')"
if [ "${PROVISIONED_BY}" != "cc-api" ]; then
  echo "FAIL: expected DeploymentGroup provisionedBy=cc-api, got '${PROVISIONED_BY}'" >&2
  exit 1
fi
echo "    DeploymentGroup routed via Cloud Control (provisionedBy=cc-api)"

BASE_IDS="$(deployment_ids)"
BASE_DEPLOYMENTS="$(count_lines "${BASE_IDS}")"
if [ "${BASE_DEPLOYMENTS}" != "0" ]; then
  echo "FAIL: expected no CodeDeploy deployment after the create, got ${BASE_DEPLOYMENTS}" >&2
  exit 1
fi
echo "    No CodeDeploy deployment after the create"

echo "==> Phase 1b: cdkd drift on the untouched group, five times"
EVENTS_N="$(aws deploy get-deployment-group --application-name "${APP_NAME}" \
  --deployment-group-name "${DG_NAME}" --region "${REGION}" \
  --query 'length(deploymentGroupInfo.autoRollbackConfiguration.events)' --output text)"
ALARMS="$(aws deploy get-deployment-group --application-name "${APP_NAME}" \
  --deployment-group-name "${DG_NAME}" --region "${REGION}" \
  --query 'deploymentGroupInfo.alarmConfiguration.alarms[].name' --output text)"
if [ "${EVENTS_N}" != "2" ] || [ "$(wc -w <<<"${ALARMS}" | tr -d ' ')" != "2" ]; then
  echo "FAIL: premise: expected 2 rollback events and 2 alarms, got ${EVENTS_N} / '${ALARMS}'" >&2
  exit 1
fi
for i in 1 2 3 4 5; do
  set +e
  DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
  DRIFT_RC=$?
  set -e
  if [ "${DRIFT_RC}" != "0" ]; then
    echo "FAIL: drift run ${i} on the untouched group exited ${DRIFT_RC}:" >&2
    printf '%s\n' "${DRIFT_OUT}" >&2
    exit 1
  fi
done
echo "    Five drift runs clean"

FIRST_ALARM="$(awk '{print $1}' <<<"${ALARMS}")"
aws deploy update-deployment-group --application-name "${APP_NAME}" \
  --current-deployment-group-name "${DG_NAME}" --region "${REGION}" \
  --alarm-configuration "enabled=true,ignorePollAlarmFailure=false,alarms=[{name=${FIRST_ALARM}}]" >/dev/null
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_RC=$?
set -e
if [ "${DRIFT_RC}" != "1" ] || ! grep -q 'AlarmConfiguration.Alarms' <<<"${DRIFT_OUT}"; then
  echo "FAIL: expected drift (exit 1) on AlarmConfiguration.Alarms after removing an alarm, got ${DRIFT_RC}:" >&2
  printf '%s\n' "${DRIFT_OUT}" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
ALARMS_AFTER="$(aws deploy get-deployment-group --application-name "${APP_NAME}" \
  --deployment-group-name "${DG_NAME}" --region "${REGION}" \
  --query "join(' ', sort(deploymentGroupInfo.alarmConfiguration.alarms[].name || \`[]\`))" --output text)"
ALARMS_SORTED="$(tr '\t ' '\n\n' <<<"${ALARMS}" | grep . | LC_ALL=C sort | paste -sd' ' -)"
if [ "${ALARMS_AFTER}" != "${ALARMS_SORTED}" ]; then
  echo "FAIL: drift --revert did not restore both alarms: '${ALARMS_AFTER}' (want '${ALARMS_SORTED}')" >&2
  exit 1
fi
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_RC=$?
set -e
if [ "${DRIFT_RC}" != "0" ]; then
  echo "FAIL: drift after the revert exited ${DRIFT_RC}:" >&2
  printf '%s\n' "${DRIFT_OUT}" >&2
  exit 1
fi
echo "    An alarm removed out of band is drift; --revert restored both, then drift is clean"

LOG_DIR="$(mktemp -d)"

echo "==> Phase 2: UPDATE with --update-policy (code v1 -> v2 through a CodeDeploy deployment)"
CDKD_TEST_UPDATE=true env -u CDKD_TEST_HOOK node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --update-policy \
  2>&1 | tee "${LOG_DIR}/phase2.log"

EXPECTED_V2=$((ALIAS_V1 + 1))
ALIAS_V2="$(aws lambda get-alias --function-name "${FN_NAME}" --name live \
  --region "${REGION}" --query 'FunctionVersion' --output text)"
if [ "${ALIAS_V2}" != "${EXPECTED_V2}" ]; then
  echo "FAIL: expected alias at version ${EXPECTED_V2} after Phase 2, got '${ALIAS_V2}'" >&2
  exit 1
fi
if [ "$(alias_weights)" != "0" ]; then
  echo "FAIL: alias still splits traffic after Phase 2" >&2
  exit 1
fi
invoke_returns v2

P2_IDS="$(deployment_ids)"
P2_COUNT="$(count_lines "${P2_IDS}")"
if [ "${P2_COUNT}" != "1" ]; then
  echo "FAIL: expected exactly one CodeDeploy deployment after Phase 2, got ${P2_COUNT}" >&2
  exit 1
fi
P2_ID="$(head -1 <<<"${P2_IDS}")"
P2_INFO="$(aws deploy get-deployment --deployment-id "${P2_ID}" --region "${REGION}" \
  --query 'deploymentInfo.[status,deploymentConfigName]' --output text)"
if [ "${P2_INFO}" != "Succeeded	CodeDeployDefault.LambdaCanary10Percent5Minutes" ]; then
  echo "FAIL: unexpected Phase 2 deployment status/config: '${P2_INFO}'" >&2
  exit 1
fi
if ! grep -q "CodeDeploy deployment ${P2_ID} started" "${LOG_DIR}/phase2.log" \
  || ! grep -q "CodeDeploy deployment ${P2_ID} succeeded" "${LOG_DIR}/phase2.log"; then
  echo "FAIL: cdkd did not log the start and success of deployment ${P2_ID}" >&2
  exit 1
fi
echo "    Deployment ${P2_ID} Succeeded (canary); alias 'live' -> version ${ALIAS_V2}; invoke returns v2"

echo "==> Phase 2b: cdkd drift after the deployment (the group's read now reports it as Deployment)"
DG_CC_READ="$(aws cloudcontrol get-resource --type-name AWS::CodeDeploy::DeploymentGroup \
  --identifier "${APP_NAME}|${DG_NAME}" --region "${REGION}" \
  --query 'ResourceDescription.Properties' --output text)"
if ! grep -q '"AutoRollbackConfiguration"' <<<"${DG_CC_READ}" \
  || ! grep -q '"Deployment"' <<<"${DG_CC_READ}"; then
  echo "FAIL: premise: the group's Cloud Control read does not report Deployment: ${DG_CC_READ}" >&2
  exit 1
fi
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_RC=$?
set -e
if [ "${DRIFT_RC}" != "0" ]; then
  echo "FAIL: drift after the CodeDeploy deployment exited ${DRIFT_RC}:" >&2
  printf '%s\n' "${DRIFT_OUT}" >&2
  exit 1
fi
EVENTS_SORTED="$(aws deploy get-deployment-group --application-name "${APP_NAME}" \
  --deployment-group-name "${DG_NAME}" --region "${REGION}" \
  --query "join(',', sort(deploymentGroupInfo.autoRollbackConfiguration.events || \`[]\`))" --output text)"
aws deploy update-deployment-group --application-name "${APP_NAME}" \
  --current-deployment-group-name "${DG_NAME}" --region "${REGION}" \
  --auto-rollback-configuration "enabled=true,events=DEPLOYMENT_FAILURE" >/dev/null
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_RC=$?
set -e
if [ "${DRIFT_RC}" != "1" ] || ! grep -q 'AutoRollbackConfiguration.Events' <<<"${DRIFT_OUT}" \
  || grep -qE '^ *[-+]? *Deployment[.:]' <<<"${DRIFT_OUT}"; then
  echo "FAIL: expected drift (exit 1) on AutoRollbackConfiguration.Events alone, got ${DRIFT_RC}:" >&2
  printf '%s\n' "${DRIFT_OUT}" >&2
  exit 1
fi
P2B_IDS="$(deployment_ids)"
P2B_BEFORE="$(count_lines "${P2B_IDS}")"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
EVENTS_AFTER="$(aws deploy get-deployment-group --application-name "${APP_NAME}" \
  --deployment-group-name "${DG_NAME}" --region "${REGION}" \
  --query "join(',', sort(deploymentGroupInfo.autoRollbackConfiguration.events || \`[]\`))" --output text)"
if [ "${EVENTS_AFTER}" != "${EVENTS_SORTED}" ]; then
  echo "FAIL: drift --revert did not restore the rollback events: '${EVENTS_AFTER}' (want '${EVENTS_SORTED}')" >&2
  exit 1
fi
P2B_IDS_AFTER="$(deployment_ids)"
if [ "$(count_lines "${P2B_IDS_AFTER}")" != "${P2B_BEFORE}" ]; then
  echo "FAIL: drift --revert started a CodeDeploy deployment" >&2
  exit 1
fi
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_RC=$?
set -e
if [ "${DRIFT_RC}" != "0" ]; then
  echo "FAIL: drift after the revert exited ${DRIFT_RC}:" >&2
  printf '%s\n' "${DRIFT_OUT}" >&2
  exit 1
fi
echo "    No drift on Deployment; a rollback event removed out of band is reverted with no new deployment"

echo "==> Phase 3: UPDATE with --update-policy --no-rollback that fails after the alias shifted"
set +e
CDKD_TEST_UPDATE=v3 CDKD_TEST_FAIL=true env -u CDKD_TEST_HOOK node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --update-policy --no-rollback \
  > "${LOG_DIR}/phase3.log" 2>&1
P3_RC=$?
set -e
cat "${LOG_DIR}/phase3.log"
if [ "${P3_RC}" = "0" ]; then
  echo "FAIL: Phase 3 deploy succeeded although its queue is invalid" >&2
  exit 1
fi
P3_FWD_ID="$(grep -oE 'CodeDeploy deployment d-[A-Z0-9]+ started' "${LOG_DIR}/phase3.log" | head -1 | awk '{print $3}' || true)"
P3_FWD_LISTED="$(deployment_ids)"
if [ -z "${P3_FWD_ID}" ] || ! grep -q -x -e "${P3_FWD_ID}" <<<"${P3_FWD_LISTED}"; then
  echo "FAIL: Phase 3 started no CodeDeploy deployment that AWS lists (got '${P3_FWD_ID}')" >&2
  exit 1
fi
P3_FWD_STATUS="$(aws deploy get-deployment --deployment-id "${P3_FWD_ID}" --region "${REGION}" \
  --query 'deploymentInfo.status' --output text)"
if [ "${P3_FWD_STATUS}" != "Succeeded" ]; then
  echo "FAIL: expected the Phase 3 forward deployment ${P3_FWD_ID} Succeeded, got '${P3_FWD_STATUS}'" >&2
  exit 1
fi
EXPECTED_V3=$((ALIAS_V2 + 1))
ALIAS_V3F="$(aws lambda get-alias --function-name "${FN_NAME}" --name live \
  --region "${REGION}" --query 'FunctionVersion' --output text)"
if [ "${ALIAS_V3F}" != "${EXPECTED_V3}" ]; then
  echo "FAIL: expected the alias shifted to ${EXPECTED_V3} before the failure, got '${ALIAS_V3F}'" >&2
  exit 1
fi
echo "    Forward deployment ${P3_FWD_ID} Succeeded (alias at ${ALIAS_V3F}); the deploy then failed"

echo "==> Phase 3: cdkd rollback (shifts the alias back through CodeDeploy)"
node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  2>&1 | tee "${LOG_DIR}/phase3-rollback.log"
P3_REV_ID="$(grep -oE 'CodeDeploy deployment d-[A-Z0-9]+ started' "${LOG_DIR}/phase3-rollback.log" | head -1 | awk '{print $3}' || true)"
P3_REV_LISTED="$(deployment_ids)"
if [ -z "${P3_REV_ID}" ] || [ "${P3_REV_ID}" = "${P3_FWD_ID}" ] \
  || ! grep -q -x -e "${P3_REV_ID}" <<<"${P3_REV_LISTED}"; then
  echo "FAIL: the rollback started no second CodeDeploy deployment that AWS lists (got '${P3_REV_ID}')" >&2
  exit 1
fi
P3_REV_STATUS="$(aws deploy get-deployment --deployment-id "${P3_REV_ID}" --region "${REGION}" \
  --query 'deploymentInfo.status' --output text)"
if [ "${P3_REV_STATUS}" != "Succeeded" ]; then
  echo "FAIL: expected the rollback deployment ${P3_REV_ID} Succeeded, got '${P3_REV_STATUS}'" >&2
  exit 1
fi
P3_ACTIVE_AFTER="$(active_deployment_ids)"
if [ -n "${P3_ACTIVE_AFTER}" ]; then
  echo "FAIL: a CodeDeploy deployment is still running after the rollback: ${P3_ACTIVE_AFTER}" >&2
  exit 1
fi
ALIAS_V3R="$(aws lambda get-alias --function-name "${FN_NAME}" --name live \
  --region "${REGION}" --query 'FunctionVersion' --output text)"
if [ "${ALIAS_V3R}" != "${ALIAS_V2}" ] || [ "$(alias_weights)" != "0" ]; then
  echo "FAIL: the rollback did not return the alias to version ${ALIAS_V2} with no split (got '${ALIAS_V3R}')" >&2
  exit 1
fi
P3_STATE_VERSION="$(state_alias_version)"
if [ "${P3_STATE_VERSION}" != "${ALIAS_V2}" ]; then
  echo "FAIL: state records the alias at '${P3_STATE_VERSION}' after the rollback, expected ${ALIAS_V2}" >&2
  exit 1
fi
invoke_returns v2
echo "    Rollback deployment ${P3_REV_ID} Succeeded; alias back at ${ALIAS_V2}"

echo "==> Phase 4: UPDATE with --update-policy whose BeforeAllowTraffic hook fails"
HOOK_STATUS_BEFORE="$(hook_code_status)"
if [ "${HOOK_STATUS_BEFORE}" != "Succeeded" ]; then
  echo "FAIL: expected the hook's code to report Succeeded before Phase 4, got '${HOOK_STATUS_BEFORE}'" >&2
  exit 1
fi
set +e
CDKD_TEST_UPDATE=v4 CDKD_TEST_HOOK=fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --update-policy \
  > "${LOG_DIR}/phase4.log" 2>&1
P4_RC=$?
set -e
cat "${LOG_DIR}/phase4.log"
if [ "${P4_RC}" = "0" ]; then
  echo "FAIL: Phase 4 deploy succeeded although the hook reported Failed" >&2
  exit 1
fi
# CodeDeploy's rollback is a second deployment in the group, so take the id from cdkd's own log
# line.
P4_ID="$(grep -oE 'CodeDeploy deployment d-[A-Z0-9]+ started' "${LOG_DIR}/phase4.log" | head -1 | awk '{print $3}' || true)"
P4_LISTED="$(deployment_ids)"
if [ -z "${P4_ID}" ] || ! grep -q -x -e "${P4_ID}" <<<"${P4_LISTED}"; then
  echo "FAIL: Phase 4 started no CodeDeploy deployment that AWS lists (got '${P4_ID}')" >&2
  exit 1
fi
P4_STATUS="$(aws deploy get-deployment --deployment-id "${P4_ID}" --region "${REGION}" \
  --query 'deploymentInfo.status' --output text)"
if [ "${P4_STATUS}" != "Failed" ]; then
  echo "FAIL: expected the Phase 4 deployment ${P4_ID} Failed, got '${P4_STATUS}'" >&2
  exit 1
fi
if grep -q "Rollback failed" "${LOG_DIR}/phase4.log"; then
  echo "FAIL: the automatic rollback reported a failure" >&2
  exit 1
fi
ALIAS_V4F="$(aws lambda get-alias --function-name "${FN_NAME}" --name live \
  --region "${REGION}" --query 'FunctionVersion' --output text)"
if [ "${ALIAS_V4F}" != "${ALIAS_V2}" ] || [ "$(alias_weights)" != "0" ]; then
  echo "FAIL: alias not left at version ${ALIAS_V2} with no split after Phase 4" >&2
  exit 1
fi
P4_STATE_VERSION="$(state_alias_version)"
if [ "${P4_STATE_VERSION}" != "${ALIAS_V2}" ]; then
  echo "FAIL: state records the alias at '${P4_STATE_VERSION}', expected ${ALIAS_V2}" >&2
  exit 1
fi
P4_ACTIVE="$(active_deployment_ids)"
if [ -n "${P4_ACTIVE}" ]; then
  echo "FAIL: a CodeDeploy deployment is still running after Phase 4: ${P4_ACTIVE}" >&2
  exit 1
fi
HOOK_STATUS_AFTER="$(hook_code_status)"
if [ "${HOOK_STATUS_AFTER}" != "Succeeded" ]; then
  echo "FAIL: the hook function's code was not rolled back (it reports '${HOOK_STATUS_AFTER}')" >&2
  exit 1
fi
invoke_returns v2
echo "    Deployment ${P4_ID} Failed; the deploy failed and rolled back; alias still at ${ALIAS_V2}"

echo "==> Phase 5: UPDATE without --update-policy (alias switched directly)"
BEFORE_P5_IDS="$(deployment_ids)"
BEFORE_P5="$(count_lines "${BEFORE_P5_IDS}")"
CDKD_TEST_UPDATE=v5 env -u CDKD_TEST_HOOK node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  2>&1 | tee "${LOG_DIR}/phase5.log"
AFTER_P5_IDS="$(deployment_ids)"
AFTER_P5="$(count_lines "${AFTER_P5_IDS}")"
if [ "${AFTER_P5}" != "${BEFORE_P5}" ]; then
  echo "FAIL: Phase 5 created a CodeDeploy deployment without --update-policy (${BEFORE_P5} -> ${AFTER_P5})" >&2
  exit 1
fi
ALIAS_V5="$(aws lambda get-alias --function-name "${FN_NAME}" --name live \
  --region "${REGION}" --query 'FunctionVersion' --output text)"
case "${ALIAS_V5}" in
  ''|*[!0-9]*)
    echo "FAIL: expected a numeric alias version after Phase 5, got '${ALIAS_V5}'" >&2
    exit 1 ;;
esac
if [ "${ALIAS_V5}" -le "${ALIAS_V2}" ]; then
  echo "FAIL: expected the alias past version ${ALIAS_V2} after Phase 5, got '${ALIAS_V5}'" >&2
  exit 1
fi
if ! grep -q "UpdatePolicy CodeDeployLambdaAliasUpdate is skipped by default; pass --update-policy" "${LOG_DIR}/phase5.log"; then
  echo "FAIL: cdkd did not print the UpdatePolicy hint in Phase 5" >&2
  exit 1
fi
invoke_returns v5
rm -rf "${LOG_DIR}"
echo "    Alias 'live' -> version ${ALIAS_V5} directly; no new deployment; hint printed"

echo "==> Phase 6: destroy"
STACK_ROLES="$(state_roles)"
STACK_ROLE_COUNT="$(count_lines "${STACK_ROLES}")"
if [ "${STACK_ROLE_COUNT}" != "3" ]; then
  echo "FAIL: expected the stack's 3 IAM roles before destroy, found ${STACK_ROLE_COUNT}: ${STACK_ROLES}" >&2
  exit 1
fi
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "CodeDeploy application still exists after destroy" aws deploy get-application --application-name "${APP_NAME}" --region "${REGION}"
assert_gone "CodeDeploy deployment group still exists after destroy" aws deploy get-deployment-group --application-name "${APP_NAME}" --deployment-group-name "${DG_NAME}" --region "${REGION}"
assert_gone "Lambda function still exists after destroy" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
assert_gone "hook Lambda function still exists after destroy" aws lambda get-function --function-name "${HOOK_NAME}" --region "${REGION}"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
# DescribeAlarms answers an unknown name with an empty list, never not-found, so count.
LEFT_ALARMS="$(aws cloudwatch describe-alarms --alarm-names ${ALARMS} --region "${REGION}" \
  --query 'length(MetricAlarms)' --output text)"
if [ "${LEFT_ALARMS}" != "0" ]; then
  echo "FAIL: ${LEFT_ALARMS} of the deployment group's alarms still exist after destroy: ${ALARMS}" >&2
  exit 1
fi
for r in ${STACK_ROLES}; do
  assert_gone "IAM role ${r} still exists after destroy" aws iam get-role --role-name "${r}"
done
echo "    Application / functions / roles / state all gone"

sweep_log_groups
LEFT_LOG_GROUPS="$(fixture_log_groups)"
if [ -n "${LEFT_LOG_GROUPS}" ]; then
  echo "FAIL: log groups still exist after the sweep: ${LEFT_LOG_GROUPS}" >&2
  exit 1
fi

echo "[verify] PASS"
