#!/usr/bin/env bash

set -euo pipefail

# The aws first-arg guard matters: a "command not found" error would match the not-found signature
# and pass silently.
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

STACK="CdkdCognitoLambdaTriggersExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
POOL_NAME="cdkd-cognito-triggers-pool"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

sweep_log_groups() {
  for lg in $(aws logs describe-log-groups \
    --log-group-name-prefix "/aws/lambda/${STACK}" --region "${REGION}" \
    --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done
}

delete_pool_by_name() {
  (
    set +eu
    local pid
    pid="$(aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" \
      --query "UserPools[?Name=='${POOL_NAME}'].Id | [0]" --output text 2>/dev/null)"
    if [ -n "${pid}" ] && [ "${pid}" != "None" ]; then
      aws cognito-idp delete-user-pool --user-pool-id "${pid}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  delete_pool_by_name
  sweep_log_groups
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

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)"
POOL_ID="$(echo "${STATE}" | jq -r '.outputs.UserPoolId')"
CLIENT_ID="$(echo "${STATE}" | jq -r '.outputs.UserPoolClientId')"
if [ -z "${POOL_ID}" ] || [ "${POOL_ID}" = "null" ]; then
  echo "FAIL: could not resolve UserPoolId output after deploy" >&2
  exit 1
fi
echo "    Resolved UserPoolId=${POOL_ID} ClientId=${CLIENT_ID}"

LC="$(aws cognito-idp describe-user-pool --user-pool-id "${POOL_ID}" --region "${REGION}" \
  --query 'UserPool.LambdaConfig' --output json)"
PRE="$(echo "${LC}" | jq -r '.PreSignUp // empty')"
POST="$(echo "${LC}" | jq -r '.PostConfirmation // empty')"
if [ -z "${PRE}" ] || [ -z "${POST}" ]; then
  echo "FAIL: UserPool LambdaConfig missing a trigger ARN (PreSignUp='${PRE}' PostConfirmation='${POST}')" >&2
  echo "      raw LambdaConfig: ${LC}" >&2
  exit 1
fi
echo "    OK: LambdaConfig has both PreSignUp + PostConfirmation ARNs"

USERNAME="cdkd-probe-user"
PASSWORD="Cdkd-Test-1234!"
echo "==> Phase 2: sign up '${USERNAME}' (preSignUp must auto-confirm)"
aws cognito-idp sign-up --client-id "${CLIENT_ID}" --region "${REGION}" \
  --username "${USERNAME}" --password "${PASSWORD}" >/dev/null
STATUS="$(aws cognito-idp admin-get-user --user-pool-id "${POOL_ID}" --region "${REGION}" \
  --username "${USERNAME}" --query 'UserStatus' --output text 2>/dev/null || echo "MISSING")"
if [ "${STATUS}" != "CONFIRMED" ]; then
  echo "FAIL: signed-up user status is '${STATUS}', expected CONFIRMED (preSignUp trigger did not run)" >&2
  exit 1
fi
echo "    OK: user auto-confirmed (preSignUp trigger fired inline during SignUp)"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# Check by id: list-user-pools is eventually consistent and can still show a just-deleted pool.
assert_gone "UserPool ${POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${POOL_ID}" --region "${REGION}"
echo "    OK: UserPool is gone"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: cdkd state removed"

sweep_log_groups
echo "    OK: lambda log groups swept"

echo "[verify] PASS — Cognito Lambda triggers wired + fired end-to-end, all 3 phases passed"
