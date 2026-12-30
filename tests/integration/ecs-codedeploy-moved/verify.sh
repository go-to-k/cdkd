#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

STACK="CdkdEcsCodeDeployMovedExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
MOVED_TD=""

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
export AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}"

fail() { echo "FAIL: $*" >&2; exit 1; }
cdkd() { node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}"; }

# CodeDeploy points the production listener at the other target group, so a destroy can meet
# that group before the listener is gone, as a CloudFormation delete does. The second run deletes it.
destroy_all() {
  cdkd destroy "${STACK}" --force || cdkd destroy "${STACK}" --force
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  for _ in 1 2; do
    [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  done
  if [ -n "${MOVED_TD}" ]; then
    aws ecs deregister-task-definition --task-definition "${MOVED_TD}" >/dev/null 2>&1
    aws ecs delete-task-definitions --task-definitions "${MOVED_TD}" >/dev/null 2>&1
  fi
  aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Deploy"
cdkd deploy "${STACK}" --yes
OUT="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c .outputs)"
out() { jq -r --arg k "$1" '.[$k] | if type == "object" then .value else . end' <<<"${OUT}"; }
CLUSTER="$(out ClusterName)" SERVICE="$(out ServiceName)" TD="$(out TaskArn)"
live() {
  aws ecs describe-services --cluster "${CLUSTER}" --services "${SERVICE}" \
    --query "services[0].$1" --output text
}

echo "==> Move the service to a new revision with CodeDeploy"
WORK="$(mktemp -d)"
aws ecs describe-task-definition --task-definition "${TD}" --query taskDefinition --output json |
  jq '{family, executionRoleArn, taskRoleArn, networkMode, containerDefinitions, requiresCompatibilities, cpu, memory}
      | with_entries(select(.value != null)) | .containerDefinitions[0].environment = [{name: "V", value: "2"}]' >"${WORK}/td.json"
MOVED_TD="$(aws ecs register-task-definition --cli-input-json "file://${WORK}/td.json" --query taskDefinition.taskDefinitionArn --output text)"
jq -n --arg td "${MOVED_TD}" '{version: 1, Resources: [{TargetService: {Type: "AWS::ECS::Service", Properties: {TaskDefinition: $td, LoadBalancerInfo: {ContainerName: "web", ContainerPort: 80}}}}]}
  | tojson as $c | {revisionType: "AppSpecContent", appSpecContent: {content: $c}}' >"${WORK}/revision.json"
DEPLOYMENT="$(aws deploy create-deployment --application-name "$(out AppName)" --deployment-group-name "$(out GroupName)" --revision "file://${WORK}/revision.json" --query deploymentId --output text)"
aws deploy wait deployment-successful --deployment-id "${DEPLOYMENT}"
[ "$(live taskDefinition)" = "${MOVED_TD}" ] || fail "CodeDeploy did not move the service"

echo "==> Deploy a change that is not CodeDeploy's"
CDKD_TEST_UPDATE=true cdkd deploy "${STACK}" --yes
[ "$(live healthCheckGracePeriodSeconds)" = "90" ] || fail "the grace period is $(live healthCheckGracePeriodSeconds), expected 90"
[ "$(live taskDefinition)" = "${MOVED_TD}" ] || fail "the deploy moved the service off CodeDeploy's revision"
echo "    OK: updated in place, still on CodeDeploy's revision"

echo "==> Destroy"
destroy_all
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then fail "the state is left"; fi
STATUS="$(aws ecs describe-clusters --clusters "${CLUSTER}" --query 'clusters[0].status' --output text)"
[ "${STATUS}" = "ACTIVE" ] && fail "the cluster is left"
echo ""
echo "[verify] PASS — ecs-codedeploy-moved: a service CodeDeploy moved takes an unrelated update (#9765)"
