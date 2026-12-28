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

STACK="CdkdCognitoRemoveProtectionTempPasswordExample"
ROLLBACK_STACK="${STACK}Rollback"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
POOL_NAME="${STACK}-pool"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
OOB_DOMAIN=""
DESTROY_LOG=""
ROLLBACK_LOG=""

pool_id() {
  aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" \
    --query "UserPools[?Name=='${POOL_NAME}'].Id | [0]" --output text
}

pool_field() { # usage: pool_field <pool id> <JMESPath under UserPool>
  aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "$1" \
    --query "UserPool.$2" --output text
}

# DeleteUserPool keeps refusing until the pool no longer reports the domain.
wait_pool_domain_gone() { # usage: wait_pool_domain_gone <pool id>
  local left=""
  for _ in $(seq 1 24); do
    left="$(pool_field "$1" Domain)" || return 1
    if [ "${left}" = "None" ] || [ -z "${left}" ]; then
      return 0
    fi
    sleep 5
  done
  echo "[verify] ${1} still reports domain '${left}' 2 min after delete-user-pool-domain" >&2
  return 1
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${DESTROY_LOG}" ] && rm -f "${DESTROY_LOG}"
  [ -n "${ROLLBACK_LOG}" ] && rm -f "${ROLLBACK_LOG}"
  local pid
  pid="$(pool_id 2>/dev/null)"
  if [ -n "${pid}" ] && [ "${pid}" != "None" ]; then
    # Ask the pool for its domain, so one left by a killed earlier run is found too.
    local domain
    domain="$(pool_field "${pid}" Domain 2>/dev/null)"
    [ "${domain}" = "None" ] && domain=""
    [ -n "${domain:-${OOB_DOMAIN}}" ] && aws cognito-idp delete-user-pool-domain --region "${REGION}" \
      --domain "${domain:-${OOB_DOMAIN}}" --user-pool-id "${pid}" >/dev/null 2>&1 && wait_pool_domain_gone "${pid}"
    # A write omitting AutoVerifiedAttributes is refused on this pool.
    aws cognito-idp update-user-pool --region "${REGION}" --user-pool-id "${pid}" \
      --deletion-protection INACTIVE --auto-verified-attributes email \
      --user-attribute-update-settings AttributesRequireVerificationBeforeUpdate=email >/dev/null 2>&1
    aws cognito-idp delete-user-pool --region "${REGION}" --user-pool-id "${pid}" >/dev/null 2>&1
  fi
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --region "${REGION}" --yes >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  local rid
  rid="$(aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" \
    --query "UserPools[?Name=='${ROLLBACK_STACK}-pool'].Id | [0]" --output text 2>/dev/null)"
  [ -n "${rid}" ] && [ "${rid}" != "None" ] \
    && aws cognito-idp delete-user-pool --region "${REGION}" --user-pool-id "${rid}" >/dev/null 2>&1
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${ROLLBACK_STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --region "${REGION}" --yes >/dev/null 2>&1
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

PID="$(pool_id)"
if [ -z "${PID}" ] || [ "${PID}" = "None" ]; then
  echo "FAIL: user pool '${POOL_NAME}' not found after deploy" >&2
  exit 1
fi

expect_field() { # usage: expect_field <label> <JMESPath> <expected>
  local got
  got="$(pool_field "${PID}" "$2")" || { echo "FAIL: could not read $2 of ${PID}" >&2; exit 1; }
  if [ "${got}" != "$3" ]; then
    echo "FAIL: $1 -- ${2} is '${got}', expected '$3'" >&2
    exit 1
  fi
}
check_settings() { # usage: check_settings <label>
  expect_field "$1" 'DeletionProtection' 'ACTIVE'
  expect_field "$1" 'Policies.PasswordPolicy.TemporaryPasswordValidityDays' '3'
  expect_field "$1" 'AdminCreateUserConfig.AllowAdminCreateUserOnly' 'True'
  expect_field "$1" 'join(`,`, AutoVerifiedAttributes)' 'email'
  expect_field "$1" 'join(`,`, UserAttributeUpdateSettings.AttributesRequireVerificationBeforeUpdate)' 'email'
  expect_field "$1" 'DeviceConfiguration.ChallengeRequiredOnNewDevice' 'True'
}
check_settings "precondition"
expect_field "precondition" 'AdminCreateUserConfig.UnusedAccountValidityDays' '3'
echo "    OK: pool ${PID} is protected and reads back UnusedAccountValidityDays"

echo "==> Phase 1b: drift --revert of a temporary-password validity changed out of band (#9568)"
aws cognito-idp update-user-pool --region "${REGION}" --user-pool-id "${PID}" \
  --policies 'PasswordPolicy={MinimumLength=8,RequireUppercase=true,RequireLowercase=true,RequireNumbers=true,RequireSymbols=true,TemporaryPasswordValidityDays=10}' \
  --admin-create-user-config AllowAdminCreateUserOnly=true --auto-verified-attributes email \
  --user-attribute-update-settings AttributesRequireVerificationBeforeUpdate=email \
  --device-configuration ChallengeRequiredOnNewDevice=true,DeviceOnlyRememberedOnUserPrompt=true \
  --deletion-protection ACTIVE
expect_field "out-of-band change" 'AdminCreateUserConfig.UnusedAccountValidityDays' '10'
if ! node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
  echo "FAIL: drift --revert could not put the user pool back (issue #9568)" >&2
  exit 1
fi
check_settings "after drift --revert"
expect_field "after drift --revert" 'Policies.PasswordPolicy.MinimumLength' '12'
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: --revert restored the validity and the password length, and drift reads clean"

echo "==> Phase 1c: a failed deploy rolls a pool back to a template with only UnusedAccountValidityDays (#9568)"
node "${LOCAL_DIST}" deploy "${ROLLBACK_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
RID="$(aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" \
  --query "UserPools[?Name=='${ROLLBACK_STACK}-pool'].Id | [0]" --output text)"
[ "$(pool_field "${RID}" AdminCreateUserConfig.UnusedAccountValidityDays)" = "3" ] \
  || { echo "FAIL: precondition -- the rollback pool does not start at 3 days" >&2; exit 1; }
ROLLBACK_LOG="$(mktemp)"
if CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${ROLLBACK_STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes --verbose >"${ROLLBACK_LOG}" 2>&1; then
  echo "FAIL: the deploy meant to fail succeeded" >&2
  exit 1
fi
RDAYS="$(pool_field "${RID}" Policies.PasswordPolicy.TemporaryPasswordValidityDays)"
RLEN="$(pool_field "${RID}" Policies.PasswordPolicy.MinimumLength)"
RSYM="$(pool_field "${RID}" Policies.PasswordPolicy.RequireSymbols)"
if [ "${RDAYS}" != "3" ] || [ "${RLEN}" != "12" ] || [ "${RSYM}" != "True" ]; then
  echo "FAIL: after the rollback the pool has validity ${RDAYS} (expected 3) and length ${RLEN} (expected 12, kept), symbols ${RSYM} (expected True, kept)" >&2
  tail -40 "${ROLLBACK_LOG}" >&2
  exit 1
fi
rm -f "${ROLLBACK_LOG}"
node "${LOCAL_DIST}" destroy "${ROLLBACK_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "user pool ${RID} still exists after destroy" \
  aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${RID}"
assert_gone "rollback stack state remains" aws s3api head-object --bucket "${STATE_BUCKET}" \
  --key "cdkd/${ROLLBACK_STACK}/${REGION}/state.json"
echo "    OK: the rollback put the validity back and kept the password policy"

echo "==> Phase 2: destroy --remove-protection with an out-of-band domain (delete refused terminally)"
# Random rather than account-derived: the domain is publicly resolvable while it exists.
OOB_DOMAIN="cdkd-rptp-$(date +%s)-$(openssl rand -hex 4)"
aws cognito-idp create-user-pool-domain --region "${REGION}" \
  --domain "${OOB_DOMAIN}" --user-pool-id "${PID}" >/dev/null
DESTROY_LOG="$(mktemp)"
if node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --force --remove-protection --verbose >"${DESTROY_LOG}" 2>&1; then
  echo "FAIL: destroy succeeded although the pool has a domain" >&2
  exit 1
fi
if ! grep -q 'Failed to delete Cognito User Pool' "${DESTROY_LOG}"; then
  echo "FAIL: no 'Failed to delete Cognito User Pool' line in the destroy output" >&2
  tail -40 "${DESTROY_LOG}" >&2
  exit 1
fi
if grep -q 'DeletionProtection was left on' "${DESTROY_LOG}"; then
  echo "FAIL: cdkd could not turn DeletionProtection off (issue #6548)" >&2
  grep -E 'UpdateUserPool|DeletionProtection' "${DESTROY_LOG}" >&2 || true
  exit 1
fi
if grep -q 'deletion protection is activated' "${DESTROY_LOG}"; then
  echo "FAIL: DeleteUserPool was refused for deletion protection: the flip-off did not land (issue #6548)" >&2
  grep -E 'UpdateUserPool|DeletionProtection' "${DESTROY_LOG}" >&2 || true
  exit 1
fi
if ! grep -q 'has a domain configured' "${DESTROY_LOG}"; then
  echo "FAIL: DeleteUserPool was not refused for the out-of-band domain" >&2
  tail -40 "${DESTROY_LOG}" >&2
  exit 1
fi
check_settings "after the compensated failure"
echo "    OK: the flip-off landed, the delete failed on the domain, and the guard is back on with every setting kept"

echo "==> Phase 3: remove the domain, destroy --remove-protection"
aws cognito-idp delete-user-pool-domain --region "${REGION}" --domain "${OOB_DOMAIN}" --user-pool-id "${PID}" >/dev/null
wait_pool_domain_gone "${PID}"
OOB_DOMAIN=""
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --remove-protection

assert_gone "user pool ${PID} still exists after destroy" \
  aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${PID}"
echo "    OK: user pool gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> cognito-remove-protection-temp-password test passed (--remove-protection flips and restores the guard on a pool with a temporary-password validity, and drift --revert restores that validity)"
