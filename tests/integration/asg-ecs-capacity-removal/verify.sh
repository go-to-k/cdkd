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

STACK="CdkdAsgEcsCapacityRemoval"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-9123.$$.log"

CLEANED_UP=0
TASK_ARN=""
CLUSTER=""
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${LOG}"
  if [ -n "${TASK_ARN}" ]; then
    aws ecs stop-task --cluster "${CLUSTER}" --task "${TASK_ARN}" --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    # `state destroy` fails when there is no state; treat anything but a clean not-found as state
    # existing.
    STATE_LEFT=0
    if STATE_HEAD="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
      STATE_LEFT=1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${STATE_HEAD}"; then
      STATE_LEFT=1
    fi
    if [ "${STATE_LEFT}" = "1" ] && [ -f "${LOCAL_DIST}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" \
        --yes --remove-protection >/dev/null 2>&1 ||
        echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and resources of ${STACK} (instances, VPC, roles) may remain" >&2
    fi
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
# Checked before the trap: a run that never started has nothing to clean up.
if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

read_state() { # $1 = python expression over `s`
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
    python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
id_of_type() { read_state "[r['physicalId'] for r in s['resources'].values() if r['resourceType'] == '$1'][0]"; }
count_of_type() { read_state "len([r for r in s['resources'].values() if r['resourceType'] == '$1'])"; }
group_field() {
  aws autoscaling describe-auto-scaling-groups --region "${REGION}" --auto-scaling-group-names "${GROUP}" \
    --query "AutoScalingGroups[0].$1" --output text
}

deploy_capacity() {
  env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  GROUP="$(id_of_type AWS::AutoScaling::AutoScalingGroup)"
  CLUSTER="$(read_state "s['outputs']['ClusterName']")"
  TASK_DEFINITION="$(read_state "s['outputs']['TaskDefinitionArn']")"
  INSTANCES="$(group_field 'Instances[].InstanceId')"
  [ -n "${INSTANCES}" ] && [ "${INSTANCES}" != "None" ] || { echo "FAIL: the group has no instance: the arm proves nothing" >&2; exit 1; }
  PROTECTED="$(group_field 'Instances[].ProtectedFromScaleIn')"
  if ! grep -q True <<<"${PROTECTED}" || grep -q False <<<"${PROTECTED}"; then
    echo "FAIL: an instance is not protected from scale in: the arm proves nothing" >&2
    exit 1
  fi
  echo "    ${GROUP} runs protected instance(s) ${INSTANCES}"
}
assert_capacity_gone() {
  LEFT="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" --auto-scaling-group-names "${GROUP}" --query 'length(AutoScalingGroups)' --output text)" || return 1
  [ "${LEFT}" = "0" ] || { echo "FAIL: group ${GROUP} still exists" >&2; exit 1; }
  for id in ${INSTANCES}; do
    STATE=""
    for _ in $(seq 1 36); do
      STATE="$(aws ec2 describe-instances --region "${REGION}" --instance-ids "${id}" --query 'Reservations[0].Instances[0].State.Name' --output text)" || return 1
      [ "${STATE}" = "terminated" ] && break
      sleep 5
    done
    [ "${STATE}" = "terminated" ] || { echo "FAIL: instance ${id} is '${STATE}', not terminated" >&2; exit 1; }
  done
  echo "    group and instance(s) are gone"
}

echo "==> Phase 1: deploy a service on an EC2 capacity provider"
deploy_capacity

echo "==> Phase 2: remove the service, the provider and the group in one deploy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${LOG}"
grep -q "Turning off the scale-in protection ECS left on" "${LOG}" || { echo "FAIL: the deploy log has no line for the released protection" >&2; exit 1; }
assert_capacity_gone

echo "==> Phase 3: deploy the capacity again"
deploy_capacity

echo "==> Phase 4: remove the capacity while a task outside the stack runs on it (expect a refusal)"
TASK_ARN="$(aws ecs run-task --region "${REGION}" --cluster "${CLUSTER}" --task-definition "${TASK_DEFINITION}" \
  --launch-type EC2 --query 'tasks[0].taskArn' --output text)"
case "${TASK_ARN}" in arn:*) ;; *) echo "FAIL: run-task placed no task (${TASK_ARN})" >&2; exit 1 ;; esac
aws ecs wait tasks-running --region "${REGION}" --cluster "${CLUSTER}" --tasks "${TASK_ARN}"
BUSY="$(aws ecs describe-container-instances --region "${REGION}" --cluster "${CLUSTER}" --container-instances \
  "$(aws ecs describe-tasks --region "${REGION}" --cluster "${CLUSTER}" --tasks "${TASK_ARN}" --query 'tasks[0].containerInstanceArn' --output text)" \
  --query 'containerInstances[0].ec2InstanceId' --output text)"
RC=0
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG}" 2>&1 || RC=$?
cat "${LOG}"
[ "${RC}" -ne 0 ] || { echo "FAIL: the deploy deleted a group whose instance still ran a task" >&2; exit 1; }
grep -qF "ECS still runs tasks on ${BUSY}" "${LOG}" || { echo "FAIL: the refusal does not name ${BUSY} as running tasks" >&2; exit 1; }
[ "$(count_of_type AWS::ECS::CapacityProvider)" = "0" ] || { echo "FAIL: the capacity provider is still recorded: the next phase would not start without it" >&2; exit 1; }
[ "$(group_field 'Instances[?InstanceId==`'"${BUSY}"'`].ProtectedFromScaleIn | [0]')" = "True" ] ||
  { echo "FAIL: ${BUSY} lost its protection or left the group while it ran a task" >&2; exit 1; }
[ "$(aws ecs describe-tasks --region "${REGION}" --cluster "${CLUSTER}" --tasks "${TASK_ARN}" --query 'tasks[0].lastStatus' --output text)" = "RUNNING" ] ||
  { echo "FAIL: the outside task was stopped" >&2; exit 1; }

echo "==> Phase 5: stop the task and deploy again (the group is deleted)"
aws ecs stop-task --region "${REGION}" --cluster "${CLUSTER}" --task "${TASK_ARN}" >/dev/null
aws ecs wait tasks-stopped --region "${REGION}" --cluster "${CLUSTER}" --tasks "${TASK_ARN}"
TASK_ARN=""
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${LOG}"
grep -q "Turning off the scale-in protection ECS left on" "${LOG}" || { echo "FAIL: the deploy log has no line for the released protection" >&2; exit 1; }
[ "$(count_of_type AWS::AutoScaling::AutoScalingGroup)" = "0" ] || { echo "FAIL: the group is still recorded" >&2; exit 1; }
assert_capacity_gone

echo "==> Phase 6: deploy the capacity once more and destroy the whole stack while the service runs"
deploy_capacity
VPC="$(id_of_type AWS::EC2::VPC)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_capacity_gone
assert_gone "VPC ${VPC} still exists after destroy" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — a group whose instances ECS protected is refused while a task runs and deleted once idle; a destroy with the service running left nothing"
