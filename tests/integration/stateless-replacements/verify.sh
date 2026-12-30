#!/usr/bin/env bash
# go-to-k/cdkd#9802: a type whose delete loses nothing is replaced without a flag, as CloudFormation
# replaces it; a type whose delete can lose something is refused before anything changes.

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
fail() { echo "FAIL: $*" >&2; exit 1; }

cd "$(dirname "$0")"

STACK="CdkdStatelessReplacementsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

ARGS=(--state-bucket "${STATE_BUCKET}" --region "${REGION}")
STATE_ARGS=(--state-bucket "${STATE_BUCKET}" --stack-region "${REGION}")
state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - ; }
physical() { state | jq -er --arg id "$1" '.resources[$id].physicalId'; }
topics() { aws sns list-topics --region "${REGION}" --query "Topics[?contains(TopicArn, 'cdkd-integ-stateless-')].TopicArn" --output text; }

echo "==> Phase 1: deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" "${ARGS[@]}" --yes
USER_ONE="$(physical User)"
SERVICE_ONE="$(physical Service)"
BROKER_ONE="$(physical Broker)"
TOPIC="$(physical Topic)"
SERVER="$(aws transfer list-servers --region "${REGION}" --output json | jq -r --arg id "${USER_ONE}" '.Servers[].ServerId | select(. as $s | $id | contains($s))')"
[ -n "${SERVER}" ] || fail "premise: no server for ${USER_ONE}"

echo "==> Phase 2: renaming the topic is refused before anything changes"
rc=0
OUT="$(CDKD_TEST_UPDATE=guarded node "${LOCAL_DIST}" deploy "${STACK}" "${ARGS[@]}" --yes 2>&1)" || rc=$?
printf '%s\n' "${OUT}"
[ "${rc}" -ne 0 ] || fail "the topic was replaced without consent"
grep -qF 'Topic (AWS::SNS::Topic) requires replacement' <<<"${OUT}" || fail "the refusal does not name the topic"
grep -qF 'may lose data that the template does not hold' <<<"${OUT}" || fail "the refusal does not say what is at stake"
[ "$(physical User)|$(physical Service)|$(physical Broker)|$(physical Topic)" = "${USER_ONE}|${SERVICE_ONE}|${BROKER_ONE}|${TOPIC}" ] || fail "the refused deploy changed the stack"
[ "$(aws transfer list-users --region "${REGION}" --server-id "${SERVER}" --query 'Users[].UserName' --output text)" = "partner-one" ] || fail "the refused deploy changed the users"

echo "==> Phase 3: three replacements that lose nothing need no flag"
DIFF="$(CDKD_TEST_UPDATE=free node "${LOCAL_DIST}" diff "${STACK}" "${ARGS[@]}")"
printf '%s\n' "${DIFF}"
[ "$(grep -c 'requires replacement' <<<"${DIFF}")" -ge 3 ] || fail "the diff does not list the three replacements"
CDKD_TEST_UPDATE=free node "${LOCAL_DIST}" deploy "${STACK}" "${ARGS[@]}" --yes
SERVICE_TWO="$(physical Service)"
BROKER_TWO="$(physical Broker)"
[ "$(aws transfer list-users --region "${REGION}" --server-id "${SERVER}" --query 'Users[].UserName' --output text)" = "partner-two" ] || fail "the server does not hold exactly the renamed user"
[ "${SERVICE_TWO}" != "${SERVICE_ONE}" ] && [ "${BROKER_TWO}" != "${BROKER_ONE}" ] || fail "a resource was not replaced"
[ "$(aws vpc-lattice get-service --region "${REGION}" --service-identifier "${SERVICE_TWO}" --query name --output text)" = "cdkd-integ-stateless-two" ] || fail "the new service has the wrong name"
[ "$(aws kafka describe-configuration --region "${REGION}" --arn "${BROKER_TWO}" --query Name --output text)" = "cdkd-integ-stateless-two" ] || fail "the new broker configuration has the wrong name"
assert_gone "the old service still exists" aws vpc-lattice get-service --region "${REGION}" --service-identifier "${SERVICE_ONE}"
assert_gone "the old broker configuration still exists" aws kafka describe-configuration --region "${REGION}" --arn "${BROKER_ONE}"
[ "$(physical Topic)" = "${TOPIC}" ] || fail "the topic changed"
node "${LOCAL_DIST}" drift "${STACK}" "${STATE_ARGS[@]}"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" "${ARGS[@]}" --force
assert_gone "server ${SERVER} still exists" aws transfer describe-server --region "${REGION}" --server-id "${SERVER}"
assert_gone "service ${SERVICE_TWO} still exists" aws vpc-lattice get-service --region "${REGION}" --service-identifier "${SERVICE_TWO}"
assert_gone "broker configuration ${BROKER_TWO} still exists" aws kafka describe-configuration --region "${REGION}" --arn "${BROKER_TWO}"
LEFT="$(topics)"
[ -z "${LEFT}" ] || fail "a topic remains: ${LEFT}"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "[verify] PASS — stateless-replacements"
