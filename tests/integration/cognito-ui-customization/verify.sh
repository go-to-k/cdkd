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

STACK="CdkdCognitoUiCustomizationExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - ; }

cleanup() {
  echo "==> Cleanup"
  set +eu
  local pool domain
  # Only the pool this stack's state recorded: the domain name alone can be another run's.
  pool="$(state 2>/dev/null | jq -r '[.resources[] | select(.resourceType == "AWS::Cognito::UserPool")][0].physicalId // ""' 2>/dev/null)"
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  if [ -n "${pool}" ]; then
    domain="$(aws cognito-idp describe-user-pool --user-pool-id "${pool}" --region "${REGION}" --query 'UserPool.Domain' --output text 2>/dev/null)"
    if [ -n "${domain}" ] && [ "${domain}" != "None" ]; then
      aws cognito-idp delete-user-pool-domain --domain "${domain}" --user-pool-id "${pool}" --region "${REGION}" >/dev/null 2>&1
    fi
    aws cognito-idp delete-user-pool --user-pool-id "${pool}" --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  set -eu
}

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

# A client's physical ID can be "<pool id>|<client id>".
client_id() { state | jq -r --arg p "$1" '[.resources | to_entries[] | select(.key | startswith($p))][0].value.physicalId // "" | split("|") | last // ""'; }
css_of() { aws cognito-idp get-ui-customization --user-pool-id "${POOL}" --client-id "$1" --region "${REGION}" --query 'UICustomization.[ClientId,CSS]' --output text; }
assert_css() { # usage: assert_css <client id> <text>
  local got
  got="$(css_of "$1")"
  [[ "${got}" == "$1"* && "${got}" == *"$2"* ]] || { echo "FAIL: client $1 holds '${got}', expected its own CSS with '$2'" >&2; exit 1; }
}

echo "==> Phase 1: create a pool-wide customization beside two per-client ones (#9979)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
POOL="$(state | jq -r '[.resources[] | select(.resourceType == "AWS::Cognito::UserPool")][0].physicalId')"
WEB="$(client_id PoolWeb)"
MOBILE="$(client_id PoolMobile)"
for v in "${POOL}" "${WEB}" "${MOBILE}"; do
  [ -n "${v}" ] && [ "${v}" != "null" ] || { echo "FAIL: premise: the pool or a client is missing in state" >&2; exit 1; }
done
assert_css ALL "font-weight: 400"
assert_css "${WEB}" "background-color: gray"
assert_css "${MOBILE}" "background-color: gray"
echo "    OK: all three customizations hold their own CSS"

echo "==> Phase 2: update the per-client ones in place"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_css ALL "font-weight: 400"
assert_css "${WEB}" "background-color: navy"
assert_css "${MOBILE}" "background-color: navy"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: updated, and no drift"

echo "==> Phase 3: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "user pool ${POOL} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "[verify] PASS — cognito-ui-customization"
