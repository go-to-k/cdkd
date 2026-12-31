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
STACK="CdkdDriftDependentReadersExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
RUN_ID="$(node -p "require('node:crypto').randomBytes(6).toString('hex')")"
STATE_PREFIX="cdkd-9846-${RUN_ID}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
LOGS=""
echo "==> Run ${RUN_ID}"

cdkd() {
  local verb="$1"
  shift
  node "${LOCAL_DIST}" "${verb}" "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" "$@"
}
state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
id_of() { state | jq -er --arg id "$1" '.resources[$id].physicalId'; }
# The trail writes nothing (isLogging false), but CloudTrail leaves an empty object at its create.
empty_logs() { [ -z "${LOGS}" ] || aws s3 rm "s3://${LOGS}" --recursive --region "${REGION}" >/dev/null; }
cleanup() { (
  set +eu
  # The prefix is this run's own, so its state names only this run's resources.
  local probe
  if probe="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" 2>&1)"; then
    empty_logs
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes || echo "WARN: state destroy failed for run ${RUN_ID}" >&2
  elif ! grep -qF '404' <<<"${probe}"; then
    echo "WARN: the state could not be read, so resources of ${STACK} may remain: ${probe}" >&2
  fi
) }
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

expect_drift() { # usage: expect_drift <rc> <what>
  local rc=0 out
  out="$(cdkd drift 2>&1)" || rc=$?
  [ "${rc}" = "$1" ] || fail "$2: drift exited ${rc}, expected $1: ${out}"
}
value_of() { aws ssm get-parameter --name "$1" --region "${REGION}" --query Parameter.Value --output text; }

echo "==> Phase 1: deploy"
cdkd deploy --yes
SOURCE="$(id_of Source)"
NAMING="$(id_of Naming)"
NAMED="$(id_of Named)"
READER="$(id_of Reader)"
STAGE="$(id_of Stage)"
STAGE="${STAGE##*|}"
API="$(state | jq -er '.resources.Stage.properties.RestApiId')"
TRAIL="$(id_of ATrail)"
LOGS="$(id_of Logs)"
DEPLOYMENT="$(state | jq -er '.resources.Stage.properties.DeploymentId')"
[ "$(value_of "${READER}")" = "one" ] || fail "the reader does not hold the source's value"
expect_drift 0 "after the deploy"

echo "==> Phase 2: revert a stage redeployed by hand (#9845)"
HAND="$(aws apigateway create-deployment --rest-api-id "${API}" --stage-name "${STAGE}" --region "${REGION}" --query id --output text)"
live_deployment() { aws apigateway get-stage --rest-api-id "${API}" --stage-name "${STAGE}" --region "${REGION}" --query deploymentId --output text; }
[ "$(live_deployment)" = "${HAND}" ] || fail "the stage did not move to the deployment made by hand"
expect_drift 1 "with the stage redeployed by hand"
cdkd drift --revert --yes
[ "$(live_deployment)" = "${DEPLOYMENT}" ] || fail "the stage is on $(live_deployment), expected ${DEPLOYMENT}"
expect_drift 0 "after the stage's revert"

echo "==> Phase 3: revert a trail together with the bucket policy it needs (#9847)"
aws cloudtrail update-trail --name "${TRAIL}" --no-enable-log-file-validation --region "${REGION}" >/dev/null
POLICY="$(jq -nc --arg r "arn:aws:s3:::${LOGS}/unused/*" '{Version:"2012-10-17",Statement:[{Effect:"Deny",Principal:"*",Action:"s3:PutObject",Resource:$r}]}')"
aws s3api put-bucket-policy --bucket "${LOGS}" --policy "${POLICY}" --region "${REGION}"
expect_drift 1 "with the trail and the policy changed by hand"
# One at a time, and ATrail sorts first: only the recorded dependency puts the policy before it.
OUT="$(cdkd drift --revert --yes --concurrency 1 2>&1)" || fail "one revert did not put both back: ${OUT}"
[ "$(aws cloudtrail get-trail --name "${TRAIL}" --region "${REGION}" --query Trail.LogFileValidationEnabled --output text)" = "True" ] ||
  fail "the trail's log file validation is still off: ${OUT}"
expect_drift 0 "after the trail's revert"

echo "==> Phase 4: accept a value another resource reads (#9846)"
aws ssm put-parameter --name "${SOURCE}" --value hand --overwrite --region "${REGION}" >/dev/null
aws ssm put-parameter --name "${NAMING}" --value moved --overwrite --region "${REGION}" >/dev/null
expect_drift 1 "with the sources changed by hand"
OUT="$(cdkd drift --accept --yes 2>&1)" || fail "accept failed: ${OUT}"
grep -qF 'what reads Value keeps getting the old value' <<<"${OUT}" || fail "accept did not say that Named keeps its name: ${OUT}"
[ "$(state | jq -r '.resources.Source.properties.Value')" = "one" ] || fail "accept rewrote the template's value in state"
CDKD_TEST_UPDATE=true cdkd deploy --yes
[ "$(value_of "${SOURCE}")" = "hand" ] || fail "the deploy put the accepted value back: $(value_of "${SOURCE}")"
[ "$(id_of Named)" = "${NAMED}" ] || fail "the accepted value replaced ${NAMED} with $(id_of Named)"
[ "$(value_of "${NAMED}")" = "kept" ] || fail "${NAMED} is gone"
[ "$(value_of "${READER}")" = "hand" ] || fail "the reader got $(value_of "${READER}"), expected the accepted value"
[ "$(state | jq -r '.outputs.SourceValue')" = "hand" ] || fail "the output is $(state | jq -r '.outputs.SourceValue'), expected the accepted value"
expect_drift 0 "after the deploy over the accepted value"

echo "==> Phase 5: destroy"
empty_logs
cdkd destroy --force
assert_gone "parameter ${SOURCE} still exists" aws ssm get-parameter --name "${SOURCE}" --region "${REGION}"
assert_gone "parameter ${READER} still exists" aws ssm get-parameter --name "${READER}" --region "${REGION}"
assert_gone "parameter ${NAMING} still exists" aws ssm get-parameter --name "${NAMING}" --region "${REGION}"
assert_gone "parameter ${NAMED} still exists" aws ssm get-parameter --name "${NAMED}" --region "${REGION}"
assert_gone "API ${API} still exists" aws apigateway get-rest-api --rest-api-id "${API}" --region "${REGION}"
assert_gone "trail ${TRAIL} still exists" aws cloudtrail get-trail --name "${TRAIL}" --region "${REGION}"
assert_gone "bucket ${LOGS} still exists" aws s3api head-bucket --bucket "${LOGS}" --region "${REGION}"
assert_gone "state ${STATE_KEY} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
trap - EXIT INT TERM
echo "[verify] PASS — a stage, a trail with its policy and an accepted value others read: revert, accept, deploy and destroy"
