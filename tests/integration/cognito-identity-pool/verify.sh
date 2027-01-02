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

STACK="CdkdCognitoIdentityPoolExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
IDP_NAME="${STACK}_idp"
UP_NAME="${STACK}-up"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

idp_id() {
  aws cognito-identity list-identity-pools --max-results 60 --region "${REGION}" \
    --query "IdentityPools[?IdentityPoolName=='${IDP_NAME}'].IdentityPoolId | [0]" --output text 2>/dev/null
}
up_id() {
  aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" \
    --query "UserPools[?Name=='${UP_NAME}'].Id | [0]" --output text 2>/dev/null
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local id; id=$(idp_id)
  [ -n "${id}" ] && [ "${id}" != "None" ] && aws cognito-identity delete-identity-pool --identity-pool-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
  local up; up=$(up_id)
  [ -n "${up}" ] && [ "${up}" != "None" ] && aws cognito-idp delete-user-pool --user-pool-id "${up}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

ID=$(idp_id)
if [ -z "${ID}" ] || [ "${ID}" = "None" ]; then
  echo "FAIL: identity pool '${IDP_NAME}' not found on AWS after deploy" >&2
  exit 1
fi
echo "    OK: identity pool reached AWS (id: ${ID})"

UP=$(up_id)
PROVIDER="cognito-idp.${REGION}.amazonaws.com/${UP}"
principal_tags() {
  aws cognito-identity get-principal-tag-attribute-map --identity-pool-id "${ID}" \
    --identity-provider-name "${PROVIDER}" --region "${REGION}" --output json | jq -cS "$1"
}
assert_mapping() { # usage: assert_mapping <step> <jq filter> <expected>
  local held; held=$(principal_tags "$2")
  [ "${held}" = "$3" ] || { echo "FAIL: $1: the mapping is ${held}, expected $3" >&2; exit 1; }
  echo "    OK: $1: the mapping is ${held}"
}
assert_drift() { # usage: assert_drift <step> <expected exit code> [text the report holds]
  local rc=0 out
  out=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || rc=$?
  echo "${out}"
  [ -z "${3:-}" ] || grep -qF "$3" <<<"${out}" || { echo "FAIL: $1: drift does not report $3" >&2; exit 1; }
  [ "${rc}" -eq "$2" ] || { echo "FAIL: $1: drift exited ${rc}, expected $2" >&2; exit 1; }
  echo "    OK: $1: drift exited ${rc}"
}
assert_mapping "custom mapping" '[.UseDefaults, .PrincipalTags]' '[false,{"dept":"custom:dept","n":"sub"}]'
assert_drift "custom mapping" 0

echo "==> Update: to the mapping Cognito fills in itself"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_mapping "default mapping" '[.UseDefaults, .PrincipalTags]' '[true,{"client":"aud","username":"sub"}]'
CDKD_TEST_UPDATE=true assert_drift "default mapping" 0

echo "==> A tag added to the mapping outside cdkd is drift"
aws cognito-identity set-principal-tag-attribute-map --identity-pool-id "${ID}" \
  --identity-provider-name "${PROVIDER}" --no-use-defaults \
  --principal-tags client=aud,username=sub,hand=email --region "${REGION}" >/dev/null
CDKD_TEST_UPDATE=true assert_drift "tag added outside cdkd" 1 "PrincipalTags.hand"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

REMAIN=$(idp_id)
if [ -n "${REMAIN}" ] && [ "${REMAIN}" != "None" ]; then
  echo "FAIL: identity pool '${IDP_NAME}' still exists after destroy (id: ${REMAIN})" >&2
  exit 1
fi
echo "    OK: identity pool gone"
UPREMAIN=$(up_id)
if [ -n "${UPREMAIN}" ] && [ "${UPREMAIN}" != "None" ]; then
  echo "FAIL: user pool '${UP_NAME}' still exists after destroy (id: ${UPREMAIN})" >&2
  exit 1
fi
echo "    OK: user pool gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> cognito-identity-pool test passed"
