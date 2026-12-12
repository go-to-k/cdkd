#!/usr/bin/env bash
# verify.sh — cdkd Elastic Beanstalk environment whose own stack fails (issue #8173).
#
# Cloud Control reports an AWS::ElasticBeanstalk::Environment create successful
# once Elastic Beanstalk calls the environment Ready, even when Elastic
# Beanstalk's stack behind it (awseb-<EnvironmentId>-stack) ended CREATE_FAILED.
# CloudFormation fails that create and terminates the environment.
#
# Phases:
#   1. Deploy with an operations role lacking ec2:CreateTags: the deploy must
#      FAIL naming the awseb stack and CREATE_FAILED, and the environment must
#      be terminated (no live environment of that name).
#   2. Deploy with CDKD_TEST_HEALTHY=true (the role gains
#      AdministratorAccess-AWSElasticBeanstalk): the deploy succeeds, the
#      environment is Ready on a CREATE_COMPLETE stack and serves "ok".
#   3. Destroy, and assert the environment, roles, application and state are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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
cd "$(dirname "$0")"

STACK="CdkdEbEnvStackFailureExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
APP="cdkd-eb8173-app"
ENV="cdkd-eb8173-env"
OPS_ROLE="cdkd-eb8173-ops"
INST_ROLE="cdkd-eb8173-inst"
PROFILE="cdkd-eb8173-prof"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
P1_LOG="${TMPDIR:-/tmp}/cdkd-8173-p1.$$.log"
P2_LOG="${TMPDIR:-/tmp}/cdkd-8173-p2.$$.log"
# Elastic Beanstalk's own stacks this run saw (awseb-<EnvironmentId>-stack).
EB_STACKS=""

# Wait (up to 10 min) until Elastic Beanstalk's stack $1 is gone.
wait_eb_stack_gone() {
  for _ in $(seq 1 60); do
    if gone_probe aws cloudformation describe-stacks --stack-name "$1" --region "${REGION}"; then return 0; fi
    sleep 10
  done
  return 1
}

# The environment's status, or "none" when Elastic Beanstalk lists no live one.
env_status() {
  local s
  s=$(aws elasticbeanstalk describe-environments --environment-names "${ENV}" --region "${REGION}" --no-include-deleted \
    --query 'Environments[0].Status' --output text) || return 1
  [ "${s}" = "None" ] && s="none"
  echo "${s}"
}

# Wait (up to 15 min) until no live environment of that name is left.
wait_env_terminated() {
  local s
  for _ in $(seq 1 90); do
    s=$(env_status) || return 1
    case "${s}" in none | Terminated) return 0 ;; esac
    sleep 10
  done
  return 1
}

drop_role() {
  local role="$1" arn
  for arn in $(aws iam list-attached-role-policies --role-name "${role}" \
    --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
    aws iam detach-role-policy --role-name "${role}" --policy-arn "${arn}" >/dev/null 2>&1 || true
  done
  aws iam delete-role --role-name "${role}" >/dev/null 2>&1 || true
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws elasticbeanstalk terminate-environment --environment-name "${ENV}" --force-terminate --region "${REGION}" >/dev/null 2>&1
  wait_env_terminated
  # Only names this run read off cdkd's output or the environment, and only
  # in Elastic Beanstalk's own awseb-e-<id>-stack shape.
  for eb_stack in ${EB_STACKS}; do
    case "${eb_stack}" in
      awseb-e-?*-stack) aws cloudformation delete-stack --stack-name "${eb_stack}" --region "${REGION}" >/dev/null 2>&1 ;;
      *) echo "WARN: teardown sweep refused ${eb_stack}" >&2 ;;
    esac
  done
  aws elasticbeanstalk delete-application --application-name "${APP}" --terminate-env-by-force --region "${REGION}" >/dev/null 2>&1
  aws iam remove-role-from-instance-profile --instance-profile-name "${PROFILE}" --role-name "${INST_ROLE}" >/dev/null 2>&1
  aws iam delete-instance-profile --instance-profile-name "${PROFILE}" >/dev/null 2>&1
  drop_role "${OPS_ROLE}"
  drop_role "${INST_ROLE}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  rm -f "${P1_LOG}" "${P2_LOG}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

# The newest Node.js 22 platform on Amazon Linux 2023: AWS retires old platform
# versions, so a pinned name would stop deploying.
CDKD_EB_SOLUTION_STACK=$(aws elasticbeanstalk list-available-solution-stacks --region "${REGION}" \
  --query "SolutionStacks[?contains(@, 'Amazon Linux 2023') && ends_with(@, 'running Node.js 22')] | [0]" --output text)
case "${CDKD_EB_SOLUTION_STACK}" in
  64bit*) export CDKD_EB_SOLUTION_STACK ;;
  *) echo "FAIL: no Node.js 22 / Amazon Linux 2023 platform listed (${CDKD_EB_SOLUTION_STACK})" >&2; exit 1 ;;
esac
echo "    platform: ${CDKD_EB_SOLUTION_STACK}"

echo "==> Phase 1: the operations role lacks ec2:CreateTags; the create must fail"
set +e
env -u CDKD_TEST_HEALTHY node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P1_LOG}" 2>&1
P1_RC=$?
set -e
if [ "${P1_RC}" -eq 0 ]; then
  cat "${P1_LOG}"
  echo "FAIL: the deploy succeeded although Elastic Beanstalk's stack failed (#8173)" >&2
  exit 1
fi
P1_OUT=$(cat "${P1_LOG}")
if ! grep -q 'Cloud Control reported success, but the stack awseb-e-[a-z0-9]*-stack' <<<"${P1_OUT}" || ! grep -q 'CREATE_FAILED' <<<"${P1_OUT}"; then
  cat "${P1_LOG}"
  echo "FAIL: the failure is not cdkd's stack check naming the awseb stack and CREATE_FAILED (a handler FAILED would skip the #8173 path)" >&2
  exit 1
fi
echo "    OK: deploy failed (rc ${P1_RC}) naming the awseb stack and CREATE_FAILED"
if ! wait_env_terminated; then
  echo "FAIL: environment ${ENV} still $(env_status) after the failed create" >&2
  exit 1
fi
echo "    OK: no live environment ${ENV} left (CloudFormation's rollback terminates it too)"
P1_STACK=$(grep -oE 'awseb-e-[a-z0-9]+-stack' <<<"${P1_OUT}" | head -n 1)
EB_STACKS="${EB_STACKS} ${P1_STACK}"
wait_eb_stack_gone "${P1_STACK}" || { echo "FAIL: Elastic Beanstalk's stack ${P1_STACK} still exists after the failed create" >&2; exit 1; }
echo "    OK: Elastic Beanstalk's stack ${P1_STACK} is gone"

echo "==> Phase 2: a healthy operations role; the create succeeds"
CDKD_TEST_HEALTHY=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P2_LOG}" 2>&1 \
  || { cat "${P2_LOG}"; echo "FAIL: the healthy create failed" >&2; exit 1; }
P2_OUT=$(cat "${P2_LOG}")
if grep -q 'could not read the CloudFormation stack' <<<"${P2_OUT}"; then
  cat "${P2_LOG}"
  echo "FAIL: cdkd could not read Elastic Beanstalk's stack, so the check never ran" >&2
  exit 1
fi
read -r ENV_ID ENV_STATUS CNAME <<<"$(aws elasticbeanstalk describe-environments --environment-names "${ENV}" --region "${REGION}" --no-include-deleted \
  --query 'Environments[0].[EnvironmentId,Status,CNAME]' --output text)"
[ "${ENV_STATUS}" = "Ready" ] || { echo "FAIL: environment status ${ENV_STATUS}, expected Ready" >&2; exit 1; }
EB_STACKS="${EB_STACKS} awseb-${ENV_ID}-stack"
STACK_STATUS=$(aws cloudformation describe-stacks --stack-name "awseb-${ENV_ID}-stack" --region "${REGION}" \
  --query 'Stacks[0].StackStatus' --output text)
[ "${STACK_STATUS}" = "CREATE_COMPLETE" ] || { echo "FAIL: awseb-${ENV_ID}-stack is ${STACK_STATUS}" >&2; exit 1; }
BODY=""
for _ in $(seq 1 12); do
  BODY=$(curl -s --max-time 10 "http://${CNAME}/" || true)
  [ "${BODY}" = "ok" ] && break
  sleep 10
done
[ "${BODY}" = "ok" ] || { echo "FAIL: http://${CNAME}/ answered '${BODY}', expected ok" >&2; exit 1; }
echo "    OK: Ready on a CREATE_COMPLETE stack, serving ok"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
wait_env_terminated || { echo "FAIL: environment ${ENV} still $(env_status) after destroy" >&2; exit 1; }
wait_eb_stack_gone "awseb-${ENV_ID}-stack" || { echo "FAIL: Elastic Beanstalk's stack awseb-${ENV_ID}-stack still exists after destroy" >&2; exit 1; }
APPS=$(aws elasticbeanstalk describe-applications --application-names "${APP}" --region "${REGION}" \
  --query 'length(Applications)' --output text)
[ "${APPS}" = "0" ] || { echo "FAIL: application ${APP} still exists after destroy" >&2; exit 1; }
assert_gone "role ${OPS_ROLE} still exists after destroy" aws iam get-role --role-name "${OPS_ROLE}"
assert_gone "role ${INST_ROLE} still exists after destroy" aws iam get-role --role-name "${INST_ROLE}"
assert_gone "instance profile ${PROFILE} still exists after destroy" aws iam get-instance-profile --instance-profile-name "${PROFILE}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: everything gone"
echo ""
echo "[verify] PASS — elastic-beanstalk-environment-stack-failure (#8173)"
