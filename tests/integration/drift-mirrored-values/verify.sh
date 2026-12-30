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
STACK="CdkdDriftMirroredValuesExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(6).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="cdkd-mirrored-${CDKD_TEST_RUN_ID}"
STATE_PREFIX="cdkd-9684-${CDKD_TEST_RUN_ID}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
echo "==> Run ${NAME}"

cdkd() {
  local verb="$1"
  shift
  node "${LOCAL_DIST}" "${verb}" "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" "$@"
}
state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
plant() { # usage: plant <jq program over the state>
  local body
  body="$(state | jq "$1")" || fail "the state could not be read or edited"
  [ -n "${body}" ] || fail "the edited state is empty"
  printf '%s' "${body}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --content-type application/json
}
cleanup() { (
  set +eu
  # The prefix is this run's own, so its state names only this run's resources.
  local probe
  if probe="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" 2>&1)"; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes || echo "WARN: state destroy failed for ${NAME}" >&2
  elif ! grep -qF '404' <<<"${probe}"; then
    echo "WARN: the state could not be read, so resources named ${NAME}* may remain: ${probe}" >&2
  fi
) }
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

pool_text() { # usage: pool_text <pool id>
  aws cognito-idp describe-user-pool --user-pool-id "$1" --region "${REGION}" --output json |
    jq -c '.UserPool | [.EmailVerificationSubject, .EmailVerificationMessage, .SmsVerificationMessage,
      (.VerificationMessageTemplate | .EmailSubject, .EmailMessage, .SmsMessage)]'
}
nested_connection() { # usage: nested_connection <engine>
  aws dms describe-endpoints --region "${REGION}" --filters "Name=endpoint-id,Values=${NAME}-nested-$1" --output json |
    jq -c '.Endpoints[0] | [., (.MongoDbSettings // .MicrosoftSQLServerSettings)] | map(.ServerName, .Port, .DatabaseName, .Username)'
}
connection() { # usage: connection <engine>
  aws dms describe-endpoints --region "${REGION}" --filters "Name=endpoint-id,Values=${NAME}-$1" --output json |
    jq -c '.Endpoints[0] | [.ServerName, .Port, .DatabaseName, .Username]'
}
assert_routes() {
  state | jq -e '.resources | .CcPool.provisionedBy == "cc-api" and .Pool.provisionedBy != "cc-api"' >/dev/null || fail "the pools are not on one route each"
}
assert_live() { # usage: assert_live <version> <port>
  local got engine pool want
  for pool in "${POOL}" "${CC_POOL}"; do
    got="$(pool_text "${pool}")"
    [ "${got}" = "[\"$1\",\"$1 {####}\",\"$1 {####}\",\"$1\",\"$1 {####}\",\"$1 {####}\"]" ] || fail "expected the $1 texts of ${pool}, got ${got}"
  done
  for engine in sqlserver mongodb; do
    got="$(connection "${engine}")"
    [ "${got}" = "[\"$1.example.com\",$2,\"db$1\",\"user$1\"]" ] || fail "expected the $1 connection of ${engine}, got ${got}"
  done
  want="\"$1.example.com\",$2,\"db$1\",\"user$1\""
  for engine in sqlserver mongodb; do
    got="$(nested_connection "${engine}")"
    [ "${got}" = "[${want},${want}]" ] || fail "expected the $1 connection inside the block of ${engine}, got ${got}"
  done
}
assert_clean() {
  local out
  out="$(cdkd drift 2>&1)" || fail "$1: expected no drift: ${out}"
  grep -qF 'no drift detected (6 resources checked, 0 unsupported)' <<<"${out}" || fail "$1: expected no drift: ${out}"
}

echo "==> Phase 1: deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes
cdkd deploy --yes --recreate-via-cc-api CcPool --force-stateful-recreation
assert_routes
CC_POOL="$(state | jq -er '.resources.CcPool.physicalId')"
POOL="$(state | jq -er '.resources.Pool.physicalId')"
SQL_SERVER="$(state | jq -er '.resources.SqlServer.physicalId')"
assert_live v1 1001
assert_clean "after the first deploy"

echo "==> Phase 2: a changed value is not drift at its copy"
CDKD_TEST_UPDATE=v2 cdkd deploy --yes --pin-cc-api CcPool
assert_routes
assert_live v2 1002
assert_clean "after the update"
state | jq -e '.resources | ([.Pool, .CcPool] | all(.observedProperties.VerificationMessageTemplate.EmailSubject == "v2")) and
  .Mongo.observedProperties.MongoDbSettings.ServerName == "v2.example.com"' >/dev/null ||
  fail "the baseline does not hold the new value at its copy"

echo "==> Phase 3: a baseline an older cdkd stored"
plant '(.resources | .Pool, .CcPool).observedProperties.VerificationMessageTemplate += {EmailSubject: "v1", EmailMessage: "v1 {####}", SmsMessage: "v1 {####}"} |
  .resources.SqlServer.observedProperties.MicrosoftSqlServerSettings += {ServerName: "v1.example.com", Port: 1001} |
  .resources.Mongo.observedProperties.MongoDbSettings += {ServerName: "v1.example.com", Port: 1001}'
assert_clean "with the earlier value in the baseline"

echo "==> Phase 4: reverting another setting keeps the new values"
for pool in "${POOL}" "${CC_POOL}"; do
  arn="$(aws cognito-idp describe-user-pool --user-pool-id "${pool}" --region "${REGION}" --query UserPool.Arn --output text)"
  aws cognito-idp tag-resource --resource-arn "${arn}" --tags Probe=by-hand --region "${REGION}"
done
aws dms modify-endpoint --endpoint-arn "${SQL_SERVER}" --microsoft-sql-server-settings BcpPacketSize=4096 --region "${REGION}" >/dev/null
aws dms modify-endpoint --endpoint-arn "$(state | jq -er '.resources.Mongo.physicalId')" --server-name by-hand.example.com --region "${REGION}" >/dev/null
rc=0
out="$(cdkd drift 2>&1)" || rc=$?
[ "${rc}" = 1 ] || fail "expected the changes by hand as drift (rc ${rc}): ${out}"
for path in UserPoolTags MicrosoftSqlServerSettings.BcpPacketSize ServerName; do
  grep -qF -- "- ${path}" <<<"${out}" || fail "expected drift at ${path}: ${out}"
done
[ "$(grep -cF -- '- UserPoolTags' <<<"${out}")" = 2 ] || fail "expected the tags of both pools as drift: ${out}"
if grep -qE 'VerificationMessageTemplate|Settings\.(ServerName|Port)' <<<"${out}"; then fail "a copy is reported: ${out}"; fi
cdkd drift --revert --yes
assert_live v2 1002
for pool in "${POOL}" "${CC_POOL}"; do
  got="$(aws cognito-idp describe-user-pool --user-pool-id "${pool}" --region "${REGION}" --output json | jq -c '.UserPool.UserPoolTags.Probe')"
  [ "${got}" != '"by-hand"' ] || fail "the revert left the tag set by hand on ${pool}"
done
assert_clean "after the revert"
plant 'del(.resources.MongoNested.observedProperties)'
aws dms modify-endpoint --endpoint-arn "$(state | jq -er '.resources.MongoNested.physicalId')" --server-name by-hand.example.com --region "${REGION}" >/dev/null
rc=0
out="$(cdkd drift 2>&1)" || rc=$?
[ "${rc}" = 1 ] || fail "expected the block changed by hand as drift (rc ${rc}): ${out}"
cdkd drift --revert --yes
assert_live v2 1002
assert_clean "after a revert with no recorded read"

echo "==> Phase 5: a rollback over that baseline"
rc=0
out="$(CDKD_TEST_UPDATE=fail cdkd deploy --yes --pin-cc-api CcPool 2>&1)" || rc=$?
[ "${rc}" != 0 ] || fail "the invalid group deployed: ${out}"
grep -qF 'InvalidGroup' <<<"${out}" || fail "expected the group to fail: ${out}"
if grep -qE 'the rollback left AWS at|AWS still holds what the failed deploy' <<<"${out}"; then fail "a leftover is named: ${out}"; fi
assert_live v2 1002
assert_clean "after the rollback"

echo "==> Phase 6: a removed value is not drift at its copy"
CDKD_TEST_UPDATE=removed cdkd deploy --yes --pin-cc-api CcPool
for pool in "${POOL}" "${CC_POOL}"; do
  got="$(pool_text "${pool}")"
  [ "${got}" = "[null,null,null,null,null,null]" ] || fail "expected no texts on ${pool}, got ${got}"
done
assert_clean "after the removal"

plant '.resources.CcPool.observedProperties |= (del(.EmailVerificationSubject) | .VerificationMessageTemplate += {EmailSubject: "v2"})'
assert_clean "with the removed value in an older baseline"

echo "==> Phase 7: destroy"
cdkd destroy --force
assert_gone "user pool ${CC_POOL} still exists" aws cognito-idp describe-user-pool --user-pool-id "${CC_POOL}" --region "${REGION}"
assert_gone "user pool ${POOL} still exists" aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}"
for engine in sqlserver mongodb nested-sqlserver nested-mongodb; do
  assert_gone "endpoint ${NAME}-${engine} still exists" \
    aws dms describe-endpoints --region "${REGION}" --filters "Name=endpoint-id,Values=${NAME}-${engine}"
done
assert_gone "state ${STATE_KEY} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
trap - EXIT INT TERM
echo "[verify] PASS — values AWS reads back twice: update, stale baseline, revert, rollback, removal and destroy"
