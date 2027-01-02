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

STACK="CdkdDriftDeclaredEmpty"
REGION="${AWS_REGION:-us-east-1}"
export CDK_DEFAULT_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK_DIR=""
CLEANED_UP=0

cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    if [ -n "${WORK_DIR}" ]; then rm -rf "${WORK_DIR}"; fi
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
put_state() { # usage: put_state <file>
  aws s3 cp "$1" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --only-show-errors
}
physical_id() { # usage: physical_id <logical id>
  jq -er --arg id "$1" '.resources[$id].physicalId' "${WORK_DIR}/state.json"
}
assert_drift() { # usage: assert_drift "<phase>" <exit code> "<Id.Path ...>"
  local rc=0 out found
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || rc=$?
  found="$(jq -r '[.[].drifted[]? | .logicalId as $id | .changes[]? | "\($id).\(.path)"] | sort | join(" ")' <<<"${out}")" ||
    { echo "FAIL: $1: unreadable drift report (rc ${rc}): ${out}" >&2; exit 1; }
  if [ "${rc}" != "$2" ] || [ "${found}" != "$3" ]; then
    echo "FAIL: $1: drift exited ${rc} naming [${found}] (want $2 and [$3])" >&2
    jq -c '.[] | .drifted[]?, .notCompared[]?' <<<"${out}" >&2
    exit 1
  fi
  echo "    OK: $1: drift exit ${rc} naming [${found}]"
}

cleanup
CLEANED_UP=0
WORK_DIR="$(mktemp -d)"

echo "==> Phase 1: a --no-rollback deploy fails once the other resources exist"
RC=0
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --no-rollback --yes >"${WORK_DIR}/deploy1.txt" 2>&1 || RC=$?
state_json >"${WORK_DIR}/state.json"
HELD="$(jq '.resources | length' "${WORK_DIR}/state.json")"
WITHOUT="$(jq '[.resources[] | select(.observedProperties == null)] | length' "${WORK_DIR}/state.json")"
if [ "${RC}" = 0 ] || [ "${HELD}" -lt 23 ] || [ "${WITHOUT}" = 0 ]; then
  echo "FAIL: Phase 1 premise: deploy exited ${RC} with ${HELD} records, ${WITHOUT} without a snapshot (want non-zero, at least 23 and some)" >&2
  tail -40 "${WORK_DIR}/deploy1.txt" >&2
  exit 1
fi

echo "==> Phase 2: the corrected deploy"
export CDKD_TEST_FIXED=true
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
state_json >"${WORK_DIR}/state.json"
jq -e '[.resources[] | select(.observedProperties == null)] == []' "${WORK_DIR}/state.json" >/dev/null ||
  { echo "FAIL: Phase 2 premise: some record still holds no snapshot" >&2; exit 1; }

echo "==> Phase 3: nothing was touched, so nothing drifts"
assert_drift "the snapshots of the corrected deploy" 0 ""
# An older cdkd wrote every declared value the read spelled differently into the snapshot.
jq '.resources |= map_values(
  if .resourceType == "AWS::IAM::Role" or .resourceType == "AWS::SQS::Queue" then .
  else .properties as $p
    | reduce ("Name LifecyclePolicy EncryptionConfiguration ClusterSettings Configuration RuntimePlatform SSESpecification TimeToLiveSpecification OnDemandThroughput KmsKeyArn FileSystemConfigs Policies EncryptionKey EnvironmentVariables LambdaAuthorizerConfig FilterPolicy RuleAction Integration AccessLogSetting CanarySetting MethodSettings Description RequestParameters ResponseParameters Tags" | split(" ")[]) as $k
      (.; if $p | has($k) then
        .observedProperties[$k] |= (if type == "object" and ($p[$k] | type) == "object" then . * $p[$k] else $p[$k] end)
      else . end)
  end)' "${WORK_DIR}/state.json" >"${WORK_DIR}/older.json"
jq -e '.resources.Fn.observedProperties.KmsKeyArn == "" and .resources.Repo.observedProperties.LifecyclePolicy == {}' \
  "${WORK_DIR}/older.json" >/dev/null || { echo "FAIL: Phase 3 premise: the older snapshot was not built" >&2; exit 1; }
put_state "${WORK_DIR}/older.json"
assert_drift "the snapshots an older cdkd wrote" 0 ""
jq '.resources |= map_values(del(.observedProperties))' "${WORK_DIR}/state.json" >"${WORK_DIR}/none.json"
put_state "${WORK_DIR}/none.json"
assert_drift "no snapshot" 0 ""
put_state "${WORK_DIR}/state.json"

echo "==> Phase 4: three values are changed by hand: drift names them, --revert restores them"
FN="$(physical_id Fn)"
USER_NAME="$(physical_id User)"
SUBSCRIPTION="$(physical_id Subscription)"
aws lambda update-function-configuration --region "${REGION}" --function-name "${FN}" \
  --environment '{"Variables":{"KEPT":"x"}}' >/dev/null
aws lambda wait function-updated-v2 --region "${REGION}" --function-name "${FN}"
aws iam tag-user --user-name "${USER_NAME}" --tags Key=by-hand,Value=x
aws sns set-subscription-attributes --region "${REGION}" --subscription-arn "${SUBSCRIPTION}" \
  --attribute-name FilterPolicy --attribute-value '{"kind":["by-hand"]}'
assert_drift "changed by hand" 1 "Fn.Environment.Variables.BLANK Subscription.FilterPolicy.kind User.Tags"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
BLANK="$(aws lambda get-function-configuration --region "${REGION}" --function-name "${FN}" --output json |
  jq -c '.Environment.Variables')"
[ "$(jq -c 'to_entries | sort_by(.key) | from_entries' <<<"${BLANK}")" = '{"BLANK":"","KEPT":"x"}' ] ||
  { echo "FAIL: --revert left the variables at ${BLANK}" >&2; exit 1; }
FILTER="$(aws sns get-subscription-attributes --region "${REGION}" --subscription-arn "${SUBSCRIPTION}" \
  --output json | jq -r '.Attributes.FilterPolicy // "none"')"
[ "${FILTER}" = "none" ] || [ "${FILTER}" = "{}" ] ||
  { echo "FAIL: --revert left the filter policy at ${FILTER}" >&2; exit 1; }
assert_drift "after --revert" 0 ""

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "function ${FN} still exists" aws lambda get-function --region "${REGION}" --function-name "${FN}"
assert_gone "user ${USER_NAME} still exists" aws iam get-user --user-name "${USER_NAME}"
assert_gone "hosted zone still exists" aws route53 get-hosted-zone --id "$(physical_id Zone)"
assert_gone "repository still exists" aws ecr describe-repositories --region "${REGION}" --repository-names "$(physical_id Repo)"
assert_gone "table still exists" aws dynamodb describe-table --region "${REGION}" --table-name "$(physical_id Table)"
assert_gone "VPC still exists" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "$(physical_id Vpc)"
assert_gone "REST API still exists" aws apigateway get-rest-api --region "${REGION}" --rest-api-id "$(physical_id Api)"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
rm -rf "${WORK_DIR}"
trap - EXIT INT TERM
echo "[verify] PASS: after a fix-forward, against an older cdkd's snapshots and without any, declared values AWS leaves out or respells are no drift; changes made by hand are named and reverted (#10023); clean destroy"
