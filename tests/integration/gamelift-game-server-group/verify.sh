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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdGameLiftGsgExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
GSG_NAME="${STACK}-gsg"
# GameLift derives the Auto Scaling group's name from the game server group's name.
ASG_NAME="gamelift-gameservergroup-${GSG_NAME}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

delete_leftovers() { (
  set +eu
  aws gamelift delete-game-server-group --game-server-group-name "${GSG_NAME}" \
    --delete-option FORCE_DELETE --region "${REGION}" >/dev/null 2>&1
  for _ in $(seq 1 60); do
    status="$(aws gamelift describe-game-server-group --game-server-group-name "${GSG_NAME}" \
      --region "${REGION}" --query GameServerGroup.Status --output text 2>&1)" || break
    [ "${status}" = "DELETED" ] && break
    sleep 5
  done
  aws autoscaling delete-auto-scaling-group --auto-scaling-group-name "${ASG_NAME}" \
    --force-delete --region "${REGION}" >/dev/null 2>&1
) }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  delete_leftovers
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

SUBNETS="$(aws ec2 describe-subnets --region "${REGION}" --filters Name=default-for-az,Values=true \
  --query 'Subnets[0:2].SubnetId' --output text)"
CDKD_GSG_SUBNETS="$(printf '%s' "${SUBNETS}" | tr '\t' ',')"
case "${CDKD_GSG_SUBNETS}" in
  subnet-*,subnet-*) ;;
  *) echo "FAIL: need two default-VPC subnets, got '${CDKD_GSG_SUBNETS}'" >&2; exit 1 ;;
esac
export CDKD_GSG_SUBNETS

echo "==> Pre-run cleanup"
cleanup

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
describe() { # usage: describe <JMESPath under GameServerGroup>
  aws gamelift describe-game-server-group --game-server-group-name "${GSG_NAME}" \
    --region "${REGION}" --query "GameServerGroup.$1" --output text
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

GSG_STATUS="$(describe Status)"
[ "${GSG_STATUS}" = "ACTIVE" ] || { echo "FAIL: group status is '${GSG_STATUS}', expected ACTIVE" >&2; exit 1; }
GSG_ARN="$(describe GameServerGroupArn)"
ASG_ARN="$(describe AutoScalingGroupArn)"
case "${ASG_ARN}" in
  arn:aws:autoscaling:*"autoScalingGroupName/${ASG_NAME}") ;;
  *) echo "FAIL: AutoScalingGroupArn is '${ASG_ARN}'" >&2; exit 1 ;;
esac
STATE="$(state_json)"
GSG_LOGICAL="Gsg"
GSG_TYPE="$(printf '%s' "${STATE}" | jq -r --arg id "${GSG_LOGICAL}" '.resources[$id].resourceType // ""')"
[ "${GSG_TYPE}" = "AWS::GameLift::GameServerGroup" ] || { echo "FAIL: state has no ${GSG_LOGICAL} game server group (got '${GSG_TYPE}')" >&2; exit 1; }
REC_ID="$(printf '%s' "${STATE}" | jq -r --arg id "${GSG_LOGICAL}" '.resources[$id].physicalId')"
REC_ASG="$(printf '%s' "${STATE}" | jq -r --arg id "${GSG_LOGICAL}" '.resources[$id].attributes.AutoScalingGroupArn // ""')"
REC_LAYER="$(printf '%s' "${STATE}" | jq -r --arg id "${GSG_LOGICAL}" '.resources[$id].provisionedBy')"
[ "${REC_ID}" = "${GSG_ARN}" ] || { echo "FAIL: recorded physicalId '${REC_ID}' != group ARN '${GSG_ARN}'" >&2; exit 1; }
[ "${REC_ASG}" = "${ASG_ARN}" ] || { echo "FAIL: recorded AutoScalingGroupArn '${REC_ASG}' != live '${ASG_ARN}'" >&2; exit 1; }
[ "${REC_LAYER}" = "sdk" ] || { echo "FAIL: the group was provisioned by '${REC_LAYER}', expected sdk" >&2; exit 1; }
OUT_ASG="$(printf '%s' "${STATE}" | jq -r '.outputs.AutoScalingGroupArn // ""')"
[ "${OUT_ASG}" = "${ASG_ARN}" ] || { echo "FAIL: output AutoScalingGroupArn '${OUT_ASG}' != live '${ASG_ARN}'" >&2; exit 1; }
[ "$(describe BalancingStrategy)" = "SPOT_PREFERRED" ] || { echo "FAIL: BalancingStrategy is not SPOT_PREFERRED" >&2; exit 1; }
[ "$(describe GameServerProtectionPolicy)" = "NO_PROTECTION" ] || { echo "FAIL: protection policy is not NO_PROTECTION" >&2; exit 1; }
TAG="$(aws gamelift list-tags-for-resource --resource-arn "${GSG_ARN}" --region "${REGION}" --query "Tags[?Key=='cdkd-integ'].Value | [0]" --output text)"
[ "${TAG}" = "initial" ] || { echo "FAIL: tag cdkd-integ is '${TAG}', expected initial" >&2; exit 1; }
echo "    ${GSG_ARN} ACTIVE, Auto Scaling group recorded and output"

DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || DRIFT_RC=$?
[ "${DRIFT_RC}" = "0" ] || { echo "FAIL: cdkd drift exited ${DRIFT_RC} right after the deploy" >&2; exit 1; }
echo "    cdkd drift reports no drift right after the deploy"

echo "==> Phase 1b: seed the group record to provisionedBy=cc-api"
CC_ARN="$(aws cloudcontrol get-resource --type-name AWS::GameLift::GameServerGroup \
  --identifier "${REC_ID}" --region "${REGION}" --query ResourceDescription.Properties --output text | jq -r '.GameServerGroupArn')"
[ "${CC_ARN}" = "${REC_ID}" ] || { echo "FAIL: Cloud Control reads the recorded id as '${CC_ARN}', not '${REC_ID}'" >&2; exit 1; }
SEEDED="$(printf '%s' "${STATE}" | jq --arg id "${GSG_LOGICAL}" '.resources[$id].provisionedBy = "cc-api"')"
[ -n "${SEEDED}" ] || { echo "FAIL: the seeded state is empty -- not uploading it" >&2; exit 1; }
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
SEEDED_LAYER="$(state_json | jq -r --arg id "${GSG_LOGICAL}" '.resources[$id].provisionedBy')"
[ "${SEEDED_LAYER}" = "cc-api" ] || { echo "FAIL: seeding the record to cc-api did not stick (got '${SEEDED_LAYER}')" >&2; exit 1; }
echo "    ${GSG_LOGICAL} recorded as cc-api; Cloud Control reads it by the same id"

echo "==> Phase 2: update (BalancingStrategy, protection, tag, DeleteOption RETAIN)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

[ "$(describe BalancingStrategy)" = "ON_DEMAND_ONLY" ] || { echo "FAIL: BalancingStrategy was not updated to ON_DEMAND_ONLY" >&2; exit 1; }
[ "$(describe GameServerProtectionPolicy)" = "FULL_PROTECTION" ] || { echo "FAIL: protection policy was not updated to FULL_PROTECTION" >&2; exit 1; }
TAG="$(aws gamelift list-tags-for-resource --resource-arn "${GSG_ARN}" --region "${REGION}" --query "Tags[?Key=='cdkd-integ'].Value | [0]" --output text)"
[ "${TAG}" = "updated" ] || { echo "FAIL: tag cdkd-integ is '${TAG}', expected updated" >&2; exit 1; }
[ "$(describe AutoScalingGroupArn)" = "${ASG_ARN}" ] || { echo "FAIL: the Auto Scaling group changed: the group was replaced, not updated" >&2; exit 1; }
STATE="$(state_json)"
REC_LAYER="$(printf '%s' "${STATE}" | jq -r --arg id "${GSG_LOGICAL}" '.resources[$id].provisionedBy')"
[ "${REC_LAYER}" = "sdk" ] || { echo "FAIL: the cc-api record stayed on '${REC_LAYER}' after the update" >&2; exit 1; }
REC_OPTION="$(printf '%s' "${STATE}" | jq -r --arg id "${GSG_LOGICAL}" '.resources[$id].properties.DeleteOption // ""')"
[ "${REC_OPTION}" = "RETAIN" ] || { echo "FAIL: DeleteOption is not recorded (got '${REC_OPTION}')" >&2; exit 1; }
echo "    updated in place through the SDK provider; DeleteOption RETAIN recorded"

echo "==> Phase 2b: remove BalancingStrategy, GameServerProtectionPolicy and Tags"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

[ "$(describe BalancingStrategy)" = "ON_DEMAND_ONLY" ] || { echo "FAIL: a removed BalancingStrategy did not keep its live value" >&2; exit 1; }
[ "$(describe GameServerProtectionPolicy)" = "FULL_PROTECTION" ] || { echo "FAIL: a removed GameServerProtectionPolicy did not keep its live value" >&2; exit 1; }
TAG="$(aws gamelift list-tags-for-resource --resource-arn "${GSG_ARN}" --region "${REGION}" --query "Tags[?Key=='cdkd-integ'].Value | [0]" --output text)"
[ "${TAG}" = "None" ] || { echo "FAIL: tag cdkd-integ is still '${TAG}' after its removal" >&2; exit 1; }
echo "    enums kept their live values, the removed tag is gone"

echo "==> Phase 2c: remove the required RoleArn (go-to-k/cdkd#8954): refused before any change"
REFUSAL_LOG="$(mktemp)"
RC=0
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_NO_ROLE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${REFUSAL_LOG}" 2>&1 || RC=$?
REFUSAL="$(cat "${REFUSAL_LOG}")"
rm -f "${REFUSAL_LOG}"
[ "${RC}" != "0" ] || { echo "FAIL: a deploy without RoleArn succeeded; CloudFormation refuses it" >&2; exit 1; }
grep -qF "${GSG_LOGICAL} (AWS::GameLift::GameServerGroup): missing required property RoleArn" <<<"${REFUSAL}" ||
  { printf '%s\n' "${REFUSAL}" | tail -30 >&2; echo "FAIL: the refusal does not name RoleArn" >&2; exit 1; }
[ "$(describe Status)" = "ACTIVE" ] || { echo "FAIL: the refused deploy left the group $(describe Status)" >&2; exit 1; }
echo "    refused at plan time, the group is unchanged"

echo "==> Phase 3: destroy"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# GameLift may still list a deleted group with status DELETED for a while.
if ! gone_probe aws gamelift describe-game-server-group --game-server-group-name "${GSG_NAME}" --region "${REGION}"; then
  GSG_LEFT="$(describe Status)"
  [ "${GSG_LEFT}" = "DELETED" ] || { echo "FAIL: the group still exists after destroy (status ${GSG_LEFT})" >&2; exit 1; }
fi
echo "    game server group deleted"
ASG_LEFT="$(aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${ASG_NAME}" \
  --region "${REGION}" --query 'AutoScalingGroups[].AutoScalingGroupName' --output text)"
[ "${ASG_LEFT}" = "${ASG_NAME}" ] || { echo "FAIL: the Auto Scaling group is gone: DeleteOption RETAIN was not forwarded" >&2; exit 1; }
echo "    Auto Scaling group ${ASG_NAME} retained (DeleteOption RETAIN forwarded)"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "==> Deleting the retained Auto Scaling group"
aws autoscaling delete-auto-scaling-group --auto-scaling-group-name "${ASG_NAME}" \
  --force-delete --region "${REGION}"
for _ in $(seq 1 60); do
  ASG_LEFT="$(aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${ASG_NAME}" \
    --region "${REGION}" --query 'AutoScalingGroups[].AutoScalingGroupName' --output text)"
  [ -z "${ASG_LEFT}" ] && break
  sleep 5
done
[ -z "${ASG_LEFT}" ] || { echo "FAIL: the retained Auto Scaling group ${ASG_NAME} was not deleted" >&2; exit 1; }

echo "[verify] PASS — GameLift game server group created (ACTIVE), updated in place from a cc-api record, and destroyed with DeleteOption RETAIN forwarded"
