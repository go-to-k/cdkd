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
STACK="CdkdCcCognitoRemovalsExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="${STACK}-${CDKD_TEST_RUN_ID}"
STATE_PREFIX="cdkd-8325-${CDKD_TEST_RUN_ID}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
LOCK_KEY="${STATE_PREFIX}/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="${STATE_PREFIX}/${STACK}/${REGION}/rollback-journal.json"
echo "==> Run ${NAME}"

state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce '.resources.Pool'
}
assert_no_state() {
  local key
  for key in "${STATE_KEY}" "${LOCK_KEY}" "${JOURNAL_KEY}"; do
    assert_gone "${key} exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  done
}
STARTED=false
cleanup() { (
  set +eu
  if [ "${STARTED}" = true ]; then
    case "${NAME}" in
      CdkdCcCognitoRemovalsExample-?*) ;;
      *) echo "WARN: teardown sweep refused for '${NAME}'" >&2; return 1 ;;
    esac
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
        --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
    fi
    # A failed creation can leave an unrecorded pool: match the exact per-run name in the listing
    # and on the pool itself.
    local page token="" id
    local -a args=()
    while :; do
      page="$(aws cognito-idp list-user-pools --region "${REGION}" --max-results 60 \
        --no-paginate "${args[@]}" --output json)" || break
      jq -r --arg name "${NAME}" '.UserPools[] | select(.Name == $name or .Name == $name + "-sdk") | .Id' <<<"${page}" |
        while read -r id; do
          if aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${id}" --output json |
            jq -e --arg name "${NAME}" --arg id "${id}" '.UserPool | .Id == $id and (.Name == $name or .Name == $name + "-sdk")' >/dev/null; then
            aws cognito-idp delete-user-pool --region "${REGION}" --user-pool-id "${id}"
          fi
        done
      token="$(jq -r '.NextToken // empty' <<<"${page}")"
      [ -n "${token}" ] || break
      args=(--next-token "${token}")
    done
  fi
) }
# EXIT owns teardown, even on interruption; the signal handler only reports it.
interrupted() { echo "Interrupted, cleaning up ${NAME}" >&2; }
trap cleanup EXIT
trap '(exit 130); interrupted; exit 130' INT
trap '(exit 143); interrupted; exit 143' TERM
assert_no_state
STARTED=true

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes "$@"
}
update_pool() {
  local phase="$1"
  shift
  CDKD_TEST_UPDATE="${phase}" deploy --pin-cc-api Pool "$@"
}
fail_after_update() {
  local out
  if out="$(update_pool "$1" --no-rollback 2>&1)"; then
    fail "invalid group unexpectedly succeeded: ${out}"
  fi
  grep -qF 'InvalidGroup' <<<"${out}" || fail "expected the dependent group to fail: ${out}"
}
rollback_pool() {
  node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force
}
assert_pool() {
  local record
  record="$(state)" || return 1
  jq -e --arg id "${POOL}" --arg name "${NAME}" '
    .physicalId == $id and .properties.UserPoolName == $name and .provisionedBy == "cc-api"
  ' <<<"${record}" >/dev/null || fail "pool was replaced or left Cloud Control"
}
# Cognito mirrors the legacy keys inside VerificationMessageTemplate; both must match, including
# nulls.
assert_text() { # tag, [email subject, email body, SMS body]
  local live
  assert_pool
  live="$(aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}" --output json |
    jq -ce --arg name "${NAME}" '.UserPool | select(.Name == $name and .AdminCreateUserConfig.AllowAdminCreateUserOnly) |
      {tag: .UserPoolTags.Probe, legacy: [.EmailVerificationSubject, .EmailVerificationMessage, .SmsVerificationMessage],
       nested: (.VerificationMessageTemplate | [.EmailSubject, .EmailMessage, .SmsMessage])}')" || fail "unexpected pool or admin settings"
  jq -e --arg tag "$1" --argjson want "$2" '.tag == $tag and .legacy == $want and .nested == $want' \
    <<<"${live}" >/dev/null || fail "expected $1 and $2, got ${live}"
}
assert_webauthn() {
  local live
  live="$(aws cognito-idp get-user-pool-mfa-config --user-pool-id "${POOL}" --region "${REGION}" --output json |
    jq -ce '.WebAuthnConfiguration | [.UserVerification, .FactorConfiguration]')" || return 1
  jq -e --argjson expected "$1" '. == $expected' <<<"${live}" >/dev/null || fail "expected WebAuthn $1, got ${live}"
}
assert_factor_only() {
  assert_text after "${EMPTY}"
  assert_webauthn '[null,"SINGLE_FACTOR"]'
  state | jq -e '.properties | .WebAuthnFactorConfiguration == "SINGLE_FACTOR" and (has("WebAuthnUserVerification") | not)' \
    >/dev/null || fail "unexpected WebAuthn state"
}
EMPTY='[null,null,null]'
unset CDKD_TEST_UPDATE CDKD_TEST_REMOVAL
echo "==> Create an empty pool and move it to Cloud Control"
deploy
SDK_POOL="$(state | jq -er --arg name "${NAME}" 'select(.properties.UserPoolName == $name) | .physicalId')"
deploy --recreate-via-cc-api Pool --force-stateful-recreation
POOL="$(state | jq -er '.physicalId')"
assert_gone "SDK pool still exists" aws cognito-idp describe-user-pool --user-pool-id "${SDK_POOL}" --region "${REGION}"
assert_text before '["Nested subject","Nested code {####}",null]'
assert_webauthn '["required","SINGLE_FACTOR"]'

echo "==> Drop the template and user verification while updating the tag"
CDKD_TEST_REMOVAL=true update_pool nested
assert_text after "${EMPTY}"
assert_webauthn '["required","SINGLE_FACTOR"]'
state | jq -e '.properties | (has("VerificationMessageTemplate") or has("WebAuthnUserVerification")) | not' \
  >/dev/null || fail "removed settings still declared"

echo "==> Restore the retained required setting on rollback without declaring it"
fail_after_update rollback-preferred
assert_pool
assert_webauthn '["preferred","SINGLE_FACTOR"]'
rollback_pool
assert_pool
assert_webauthn '["required","SINGLE_FACTOR"]'
state | jq -e '.properties | (has("WebAuthnUserVerification") or has("WebAuthnFactorConfiguration")) | not' \
  >/dev/null || fail "rollback declared a retained WebAuthn setting"

echo "==> Restore retained verification after rolling back a factor-only update"
fail_after_update rollback-factor
assert_factor_only
rollback_pool
assert_pool
assert_webauthn '["required","SINGLE_FACTOR"]'
state | jq -e '.properties | (has("WebAuthnUserVerification") or has("WebAuthnFactorConfiguration")) | not' \
  >/dev/null || fail "factor rollback changed the prior template"

echo "==> Add only the factor setting and clear the previously retained user verification"
update_pool factor
assert_factor_only

echo "==> Add all legacy aliases, remove only the subject, then clear the rest"
update_pool legacy
assert_text after '["Legacy subject","Legacy code {####}","SMS code {####}"]'
update_pool siblings
assert_text after '[null,"Legacy code {####}","SMS code {####}"]'
update_pool clear
assert_text after "${EMPTY}"

echo "==> Explicit preferred, then removal with a companion WebAuthn setting"
update_pool preferred
assert_pool
assert_webauthn '["preferred","SINGLE_FACTOR"]'
update_pool factor
assert_factor_only

echo "==> #8672: turn MFA on with a software-token factor, then remove both"
update_pool mfa
assert_pool
aws cognito-idp get-user-pool-mfa-config --user-pool-id "${POOL}" --region "${REGION}" --output json |
  jq -e '.MfaConfiguration == "OPTIONAL" and .SoftwareTokenMfaConfiguration.Enabled == true' >/dev/null ||
  fail "MFA was not turned on"
if out="$(update_pool mfa-kept 2>&1)"; then fail "EnabledMfas removal beside MfaConfiguration deployed: ${out}"; fi
grep -qF 'EnabledMfas is removed' <<<"${out}" || fail "expected the EnabledMfas refusal: ${out}"
update_pool factor
assert_pool
aws cognito-idp get-user-pool-mfa-config --user-pool-id "${POOL}" --region "${REGION}" --output json |
  jq -e '.MfaConfiguration == "OFF" and (has("SoftwareTokenMfaConfiguration") | not)' >/dev/null ||
  fail "#8672: MFA is still on, or the software-token factor stayed, after removing both"
assert_factor_only
state | jq -e '.properties | (has("MfaConfiguration") or has("EnabledMfas")) | not' >/dev/null ||
  fail "removed MFA settings still declared"

pool_mfa() {
  aws cognito-idp get-user-pool-mfa-config --user-pool-id "${POOL}" --region "${REGION}" \
    --query MfaConfiguration --output text
}
fail_mfa_update() {
  local out
  if out="$(update_pool mfa-invalid --no-rollback 2>&1)"; then fail "SMS MFA without an SMS role deployed: ${out}"; fi
  state | jq -e '(.unsettledProperties // []) | contains(["EnabledMfas", "MfaConfiguration"])' >/dev/null ||
    fail "the failed update did not mark the MFA settings: ${out}"
}
assert_mfa_left_on() { # usage: assert_mfa_left_on <output>
  [ "$(pool_mfa)" = OPTIONAL ] || fail "#9041: MFA that cdkd never turned on is $(pool_mfa): $1"
  [ "$(grep -cF 'AWS still holds MfaConfiguration OPTIONAL' <<<"$1")" = 1 ] || fail "#9041: expected one warning: $1"
  state | jq -e '(.unsettledProperties // []) | length == 0' >/dev/null || fail "#9041: the pool stayed unsettled"
}
echo "==> #9041: MFA turned on by hand after a failed update stays on"
[ "$(pool_mfa)" = OFF ] || fail "MFA is on before the failed update"
fail_mfa_update
# The call replaces the whole MFA configuration, so it repeats the WebAuthn factor.
aws cognito-idp set-user-pool-mfa-config --user-pool-id "${POOL}" --region "${REGION}" --mfa-configuration OPTIONAL \
  --software-token-mfa-configuration Enabled=true --web-authn-configuration FactorConfiguration=SINGLE_FACTOR >/dev/null
out="$(update_pool factor 2>&1)" || fail "removing the failed MFA settings failed: ${out}"
assert_mfa_left_on "${out}"

echo "==> #9041: rolling back a failed update keeps MFA that was on before it"
fail_mfa_update
out="$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force --revert-failed 2>&1)" || fail "rollback failed: ${out}"
assert_mfa_left_on "${out}"

echo "==> #9041: once the template declares it, removing it turns it off"
update_pool mfa
update_pool factor
[ "$(pool_mfa)" = OFF ] || fail "#9041: MFA the template had declared is still on"
assert_factor_only

echo "==> Revert an out-of-band subject to the captured unset baseline"
aws cognito-idp update-user-pool --user-pool-id "${POOL}" --region "${REGION}" --user-pool-tier ESSENTIALS \
  --admin-create-user-config AllowAdminCreateUserOnly=true --email-verification-subject 'Drift subject'
assert_text after '["Drift subject",null,null]'
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}" --revert --yes
assert_text after "${EMPTY}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}"

echo "==> Fail a dependent group, observe the forward write, then roll back"
fail_after_update rollback
assert_text after '["Rollback subject",null,null]'
rollback_pool
assert_text after "${EMPTY}"
assert_webauthn '[null,"SINGLE_FACTOR"]'
state | jq -e '.properties | (has("EmailVerificationSubject") or has("VerificationMessageTemplate")) | not' \
  >/dev/null || fail "rollback kept the verification subject in state"

mfa_levels() { # usage: mfa_levels <expected pool level> [expected SDK pool level]
  local id level i=0
  local -a want=("$@")
  for id in "${POOL}" ${SDK_MFA_POOL:+"${SDK_MFA_POOL}"}; do
    [ "${i}" -lt "${#want[@]}" ] || break
    level="$(aws cognito-idp get-user-pool-mfa-config --user-pool-id "${id}" --region "${REGION}" --output json |
      jq -r '.MfaConfiguration')"
    [ "${level}" = "${want[${i}]}" ] || fail "#8681: pool ${id} MFA is ${level}, expected ${want[${i}]}"
    i=$((i + 1))
  done
}
SDK_MFA_POOL=""
echo "==> #8681: SMS MFA with no factor, then MfaConfiguration removed: both routes keep MFA, as CloudFormation"
update_pool sms-mfa
assert_pool
SDK_MFA_POOL="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -er '.resources.SdkPool | select(.provisionedBy != "cc-api") | .physicalId')" || fail "SdkPool is not on the SDK route"
mfa_levels OPTIONAL OPTIONAL
out="$(update_pool sms 2>&1)" || fail "removing MfaConfiguration failed: ${out}"
grep -qF 'the pool keeps MFA OPTIONAL' <<<"${out}" || fail "expected the SDK kept-MFA warning: ${out}"
mfa_levels OPTIONAL OPTIONAL
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e '[.resources.Pool, .resources.SdkPool] | all(.properties | has("MfaConfiguration") | not)' >/dev/null ||
  fail "removed MfaConfiguration still recorded"

echo "==> #8681: SMS_MFA declared, then removed with MfaConfiguration: both routes turn MFA OFF"
update_pool sms-factor
mfa_levels OPTIONAL OPTIONAL
update_pool sms
mfa_levels OFF OFF

echo "==> #8681: fail a deploy turning SMS MFA on with no factor, then roll back to the observed OFF"
fail_after_update rollback-sms
mfa_levels OPTIONAL OPTIONAL
rollback_pool
mfa_levels OFF OFF
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e '[.resources.Pool, .resources.SdkPool] | all(.properties | has("MfaConfiguration") | not)' >/dev/null ||
  fail "rollback kept MfaConfiguration in state"

echo "==> Destroy the pool and verify cleanup"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force
assert_gone "Cloud Control pool still exists" aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}"
assert_gone "SDK pool still exists" aws cognito-idp describe-user-pool --user-pool-id "${SDK_MFA_POOL}" --region "${REGION}"
assert_no_state
trap - EXIT INT TERM
echo "[verify] PASS — Cognito verification removals, drift revert, rollback and clean destroy"
