#!/usr/bin/env bash

set -euo pipefail

# The `aws` first-arg guard stops a forgotten assert_gone description passing as "command not
# found" (reads as not-found).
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

STACK="CognitoStack"
PREFLIGHT_STACK="CognitoPreflightStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PREFLIGHT_STATE_KEY="cdkd/${PREFLIGHT_STACK}/${REGION}/state.json"

# Look pools up by AWS name, not cdkd state, so a provider that never reached AWS cannot pass.
pool_id_by_name() { # usage: pool_id_by_name <exact pool name>
  local want="$1" token="" out id rc
  if [ -z "${want}" ]; then
    echo "FAIL: pool_id_by_name called with an empty pool name" >&2
    return 1
  fi
  while :; do
    # errexit is cleared inside `$( )`: capture status explicitly, or an API failure reads as "no
    # such pool".
    if [ -z "${token}" ]; then
      out="$(aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" --output json 2>&1)"; rc=$?
    else
      out="$(aws cognito-idp list-user-pools --max-results 60 --next-token "${token}" --region "${REGION}" --output json 2>&1)"; rc=$?
    fi
    if [ "${rc}" -ne 0 ]; then
      echo "FAIL: list-user-pools failed while resolving '${want}': ${out}" >&2
      return 1
    fi
    id="$(printf '%s' "${out}" | jq -r --arg n "${want}" '[.UserPools[] | select(.Name == $n) | .Id][0] // empty')"
    if [ -n "${id}" ]; then
      printf '%s' "${id}"
      return 0
    fi
    token="$(printf '%s' "${out}" | jq -r '.NextToken // empty')"
    [ -n "${token}" ] || return 0
  done
}

# Stays empty until the guards pass, so an early signal cannot sweep pools by a suffix-less name.
ACCOUNT_ID=""
UPDATE_LOG=""
PREFLIGHT_LOG=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  local rc=$?
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${UPDATE_LOG}" ]; then
    rm -f "${UPDATE_LOG}"
    UPDATE_LOG=""
  fi
  if [ -n "${PREFLIGHT_LOG}" ]; then
    rm -f "${PREFLIGHT_LOG}"
    PREFLIGHT_LOG=""
  fi
  local destroy_rc=1
  if [ -x "${LOCAL_DIST}" ]; then
    # `state destroy` rejects `--force`; the skip-confirmation flag is `--yes`.
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # Keep a separate destroy rc per stack. Failed-deploy phases write a rollback journal, so sweep
  # it too.
  local preflight_destroy_rc=1
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${PREFLIGHT_STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    preflight_destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${preflight_destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${PREFLIGHT_STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${PREFLIGHT_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${PREFLIGHT_STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  # `state destroy` leaves AWS resources behind, so sweep the fixed-name pools directly or the
  # next run collides.
  if [ -n "${ACCOUNT_ID}" ]; then
    local stray
    for name in "cdkd-test-mfa-transition-${ACCOUNT_ID}" "cdkd-test-mfa-downgrade-${ACCOUNT_ID}" \
      "cdkd-test-policy-removal-${ACCOUNT_ID}" "cdkd-test-email-otp-message-${ACCOUNT_ID}" \
      "cdkd-test-key-issuer-${ACCOUNT_ID}" "cdkd-test-key-issuer-add-${ACCOUNT_ID}" \
      "cdkd-test-mfa-preflight-off-${ACCOUNT_ID}" "cdkd-test-mfa-preflight-signin-${ACCOUNT_ID}" \
      "cdkd-test-mfa-preflight-optional-${ACCOUNT_ID}" "cdkd-test-mfa-preflight-webauthn-${ACCOUNT_ID}" \
      "cdkd-test-mfa-preflight-webauthn-on-${ACCOUNT_ID}" \
      "cdkd-test-mfa-preflight-webauthn-single-${ACCOUNT_ID}" \
      "cdkd-test-mfa-preflight-live-${ACCOUNT_ID}"; do
      stray="$(pool_id_by_name "${name}")"
      if [ -n "${stray}" ] && [ "${stray}" != "None" ]; then
        aws cognito-idp delete-user-pool --user-pool-id "${stray}" --region "${REGION}" >/dev/null 2>&1 || true
      fi
    done
    # An enabled KMS key outlives `state destroy`; PendingDeletion is its normal end state.
    local k
    for k in $(aws resourcegroupstaggingapi get-resources --region "${REGION}" \
      --resource-type-filters kms --tag-filters "Key=cdkd-cognito-integ,Values=${STACK}" \
      --query 'ResourceTagMappingList[].ResourceARN' --output text 2>/dev/null); do
      [ "${k}" = "None" ] && continue
      if [ "$(aws kms describe-key --key-id "${k}" --region "${REGION}" \
        --query 'KeyMetadata.KeyState' --output text 2>/dev/null)" = "Enabled" ]; then
        aws kms schedule-key-deletion --key-id "${k}" --pending-window-in-days 7 \
          --region "${REGION}" >/dev/null 2>&1 ||
          echo "WARN: cleanup could not schedule deletion of KMS key ${k}" >&2
      fi
    done
  fi
  set -eu
  return "${rc}"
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

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
if [ -z "${ACCOUNT_ID}" ] || [ "${ACCOUNT_ID}" = "None" ]; then
  echo "FAIL: could not resolve the AWS account id (needed to build the pool names)" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy with the local binary"
# `env -u`: an inherited CDKD_TEST_UPDATE would make Phase 1 deploy the update arm.
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

POOL_ID=$(echo "${STATE}" | jq -r '.outputs.BackfillUserPoolId // empty')
if [ -z "${POOL_ID}" ]; then
  echo "FAIL: BackfillUserPoolId output missing from state" >&2
  exit 1
fi
echo "    Backfill UserPool id: ${POOL_ID}"

L2_POOL_ID=$(echo "${STATE}" | jq -r '.outputs.UserPoolId // empty')
if [ -z "${L2_POOL_ID}" ]; then
  echo "FAIL: UserPoolId output missing from state" >&2
  exit 1
fi
FACTORS=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${L2_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
if ! echo "${FACTORS}" | jq -e 'index("EMAIL_OTP") != null and index("PASSWORD") != null' >/dev/null; then
  echo "FAIL: SignInPolicy.AllowedFirstAuthFactors is ${FACTORS}, expected to contain PASSWORD and EMAIL_OTP (SignInPolicy dropped — issue #1380)" >&2
  exit 1
fi
echo "    OK: SignInPolicy.AllowedFirstAuthFactors == ${FACTORS}"

TIER=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${POOL_ID}" --region "${REGION}" \
  --query 'UserPool.UserPoolTier' --output text)
if [ "${TIER}" != "ESSENTIALS" ]; then
  echo "FAIL: UserPool.UserPoolTier is '${TIER}', expected 'ESSENTIALS'" >&2
  exit 1
fi
echo "    OK: UserPoolTier == ESSENTIALS"

MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${POOL_ID}" --region "${REGION}" --output json)

MFA_CONFIG=$(echo "${MFA}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if [ "${MFA_CONFIG}" != "ON" ]; then
  echo "FAIL: MfaConfiguration is '${MFA_CONFIG}', expected exactly 'ON' (the template's explicit value; OPTIONAL here would mean the explicit value was dropped and the default fired)" >&2
  echo "${MFA}" | jq . >&2 || true
  exit 1
fi
echo "    OK: MfaConfiguration == ${MFA_CONFIG}"

SOFTWARE_ENABLED=$(echo "${MFA}" \
  | jq -r 'if (.SoftwareTokenMfaConfiguration|has("Enabled")) then .SoftwareTokenMfaConfiguration.Enabled|tostring else "null" end')
if [ "${SOFTWARE_ENABLED}" != "true" ]; then
  echo "FAIL: SoftwareTokenMfaConfiguration.Enabled is '${SOFTWARE_ENABLED}', expected 'true' (SOFTWARE_TOKEN_MFA not enabled)" >&2
  echo "${MFA}" | jq . >&2 || true
  exit 1
fi
echo "    OK: SOFTWARE_TOKEN_MFA enabled"

WA_RP=$(echo "${MFA}" \
  | jq -r 'if (.WebAuthnConfiguration|has("RelyingPartyId")) then .WebAuthnConfiguration.RelyingPartyId else "null" end')
WA_UV=$(echo "${MFA}" \
  | jq -r 'if (.WebAuthnConfiguration|has("UserVerification")) then .WebAuthnConfiguration.UserVerification else "null" end')
if [ "${WA_RP}" != "auth.cdkd.example.com" ]; then
  echo "FAIL: WebAuthnConfiguration.RelyingPartyId is '${WA_RP}', expected 'auth.cdkd.example.com' (WebAuthnRelyingPartyID not wired)" >&2
  exit 1
fi
if [ "${WA_UV}" != "preferred" ]; then
  echo "FAIL: WebAuthnConfiguration.UserVerification is '${WA_UV}', expected 'preferred' (WebAuthnUserVerification not wired)" >&2
  exit 1
fi
echo "    OK: WebAuthnRelyingPartyID + WebAuthnUserVerification landed"

PASSKEY_POOL_ID=$(echo "${STATE}" | jq -r '.outputs.PasskeyOnlyUserPoolId // empty')
if [ -z "${PASSKEY_POOL_ID}" ]; then
  echo "FAIL: PasskeyOnlyUserPoolId output missing from state" >&2
  exit 1
fi
echo "    Passkey-only UserPool id: ${PASSKEY_POOL_ID}"

PASSKEY_MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${PASSKEY_POOL_ID}" --region "${REGION}" --output json)

PASSKEY_MFA_CONFIG=$(echo "${PASSKEY_MFA}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if [ "${PASSKEY_MFA_CONFIG}" != "OFF" ]; then
  echo "FAIL: passkey-only pool MfaConfiguration is '${PASSKEY_MFA_CONFIG}', expected 'OFF' (CloudFormation's default for an omitted MfaConfiguration — issue #1920)" >&2
  echo "${PASSKEY_MFA}" | jq . >&2 || true
  exit 1
fi
echo "    OK: passkey-only MfaConfiguration == OFF"

PASSKEY_WA_RP=$(echo "${PASSKEY_MFA}" \
  | jq -r 'if (.WebAuthnConfiguration|has("RelyingPartyId")) then .WebAuthnConfiguration.RelyingPartyId else "null" end')
PASSKEY_WA_UV=$(echo "${PASSKEY_MFA}" \
  | jq -r 'if (.WebAuthnConfiguration|has("UserVerification")) then .WebAuthnConfiguration.UserVerification else "null" end')
if [ "${PASSKEY_WA_RP}" != "passkey.cdkd.example.com" ]; then
  echo "FAIL: passkey-only WebAuthnConfiguration.RelyingPartyId is '${PASSKEY_WA_RP}', expected 'passkey.cdkd.example.com'" >&2
  exit 1
fi
if [ "${PASSKEY_WA_UV}" != "required" ]; then
  echo "FAIL: passkey-only WebAuthnConfiguration.UserVerification is '${PASSKEY_WA_UV}', expected 'required'" >&2
  exit 1
fi
echo "    OK: passkey-only WebAuthn config landed under MfaConfiguration OFF"

FACTOR_POOL_ID=$(echo "${STATE}" | jq -r '.outputs.FactorDefaultUserPoolId // empty')
if [ -z "${FACTOR_POOL_ID}" ]; then
  echo "FAIL: FactorDefaultUserPoolId output missing from state" >&2
  exit 1
fi
echo "    Factor-default UserPool id: ${FACTOR_POOL_ID}"

FACTOR_MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${FACTOR_POOL_ID}" --region "${REGION}" --output json)

FACTOR_MFA_CONFIG=$(echo "${FACTOR_MFA}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if [ "${FACTOR_MFA_CONFIG}" != "OPTIONAL" ]; then
  echo "FAIL: factor-default pool MfaConfiguration is '${FACTOR_MFA_CONFIG}', expected 'OPTIONAL' (a declared MFA factor must not deploy with MFA disabled — issue #1920)" >&2
  echo "${FACTOR_MFA}" | jq . >&2 || true
  exit 1
fi

FACTOR_SOFTWARE=$(echo "${FACTOR_MFA}" \
  | jq -r 'if (.SoftwareTokenMfaConfiguration|has("Enabled")) then .SoftwareTokenMfaConfiguration.Enabled|tostring else "null" end')
if [ "${FACTOR_SOFTWARE}" != "true" ]; then
  echo "FAIL: factor-default pool SoftwareTokenMfaConfiguration.Enabled is '${FACTOR_SOFTWARE}', expected 'true'" >&2
  echo "${FACTOR_MFA}" | jq . >&2 || true
  exit 1
fi
echo "    OK: factor-default MfaConfiguration == OPTIONAL with SOFTWARE_TOKEN_MFA enabled"

EMAIL_OTP_NAME="cdkd-test-email-otp-message-${ACCOUNT_ID}"
EMAIL_OTP_POOL_ID="$(pool_id_by_name "${EMAIL_OTP_NAME}")"
if [ -z "${EMAIL_OTP_POOL_ID}" ]; then
  echo "FAIL: no user pool named '${EMAIL_OTP_NAME}' after Phase 1 (#8646)" >&2
  exit 1
fi
EMAIL_OTP_MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${EMAIL_OTP_POOL_ID}" --region "${REGION}" --output json)
if [ "$(echo "${EMAIL_OTP_MFA}" | jq -r '.MfaConfiguration // "null"')" != "OFF" ] \
  || [ "$(echo "${EMAIL_OTP_MFA}" | jq -r 'has("EmailMfaConfiguration")')" != "false" ]; then
  echo "FAIL: email-OTP message pool expected MfaConfiguration OFF and no EmailMfaConfiguration, as CloudFormation (#8646)" >&2
  echo "${EMAIL_OTP_MFA}" | jq . >&2 || true
  exit 1
fi
echo "    OK: email-OTP message without EMAIL_OTP created with MFA OFF and no email block"

TRANSITION_NAME="cdkd-test-mfa-transition-${ACCOUNT_ID}"
DOWNGRADE_NAME="cdkd-test-mfa-downgrade-${ACCOUNT_ID}"

TRANSITION_POOL_ID="$(pool_id_by_name "${TRANSITION_NAME}")"
if [ -z "${TRANSITION_POOL_ID}" ]; then
  echo "FAIL: no user pool named '${TRANSITION_NAME}' after Phase 1" >&2
  exit 1
fi
echo "    MFA-transition UserPool id: ${TRANSITION_POOL_ID}"

DOWNGRADE_POOL_ID="$(pool_id_by_name "${DOWNGRADE_NAME}")"
if [ -z "${DOWNGRADE_POOL_ID}" ]; then
  echo "FAIL: no user pool named '${DOWNGRADE_NAME}' after Phase 1" >&2
  exit 1
fi
echo "    MFA-downgrade UserPool id: ${DOWNGRADE_POOL_ID}"

TRANSITION_MFA_BEFORE=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${TRANSITION_POOL_ID}" --region "${REGION}" --output json \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if [ "${TRANSITION_MFA_BEFORE}" != "OFF" ]; then
  echo "FAIL: MFA-transition pool starts at MfaConfiguration '${TRANSITION_MFA_BEFORE}', expected 'OFF' (the base arm declares neither MfaConfiguration nor EnabledMfas)" >&2
  exit 1
fi
echo "    OK: MFA-transition pool baseline MfaConfiguration == OFF"

DOWNGRADE_MFA_BEFORE=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${DOWNGRADE_POOL_ID}" --region "${REGION}" --output json)
DOWNGRADE_MFA_CONFIG_BEFORE=$(echo "${DOWNGRADE_MFA_BEFORE}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
DOWNGRADE_SOFTWARE_BEFORE=$(echo "${DOWNGRADE_MFA_BEFORE}" \
  | jq -r 'if (.SoftwareTokenMfaConfiguration|has("Enabled")) then .SoftwareTokenMfaConfiguration.Enabled|tostring else "null" end')
if [ "${DOWNGRADE_MFA_CONFIG_BEFORE}" != "OPTIONAL" ] || [ "${DOWNGRADE_SOFTWARE_BEFORE}" != "true" ]; then
  echo "FAIL: MFA-downgrade pool baseline is MfaConfiguration='${DOWNGRADE_MFA_CONFIG_BEFORE}' / SoftwareTokenMfaConfiguration.Enabled='${DOWNGRADE_SOFTWARE_BEFORE}', expected 'OPTIONAL' / 'true'" >&2
  echo "${DOWNGRADE_MFA_BEFORE}" | jq . >&2 || true
  exit 1
fi
echo "    OK: MFA-downgrade pool baseline MfaConfiguration == OPTIONAL with SOFTWARE_TOKEN_MFA enabled"

POLICY_REMOVAL_NAME="cdkd-test-policy-removal-${ACCOUNT_ID}"
POLICY_REMOVAL_POOL_ID="$(pool_id_by_name "${POLICY_REMOVAL_NAME}")"
if [ -z "${POLICY_REMOVAL_POOL_ID}" ]; then
  echo "FAIL: no user pool named '${POLICY_REMOVAL_NAME}' after Phase 1" >&2
  exit 1
fi
echo "    Policy-removal UserPool id: ${POLICY_REMOVAL_POOL_ID}"

key_issuer_of() { # usage: key_issuer_of <pool id>
  local out
  out="$(aws cognito-idp describe-user-pool --user-pool-id "$1" --region "${REGION}" --output json)" || return 1
  printf '%s' "${out}" | jq -r '[.UserPool.KeyConfiguration.KeyType // "null", .UserPool.IssuerConfiguration.Type // "null"] | join(" ")'
}
key_arn_of() { # usage: key_arn_of <pool id>
  local out
  out="$(aws cognito-idp describe-user-pool --user-pool-id "$1" --region "${REGION}" --output json)" || return 1
  printf '%s' "${out}" | jq -r '.UserPool.KeyConfiguration.KmsKeyArn // "null"'
}
KEY_ISSUER_POOL_ID="$(pool_id_by_name "cdkd-test-key-issuer-${ACCOUNT_ID}")"
KEY_ISSUER_ADD_POOL_ID="$(pool_id_by_name "cdkd-test-key-issuer-add-${ACCOUNT_ID}")"
if [ -z "${KEY_ISSUER_POOL_ID}" ] || [ -z "${KEY_ISSUER_ADD_POOL_ID}" ]; then
  echo "FAIL: the #2762 pools were not both created ('${KEY_ISSUER_POOL_ID}', '${KEY_ISSUER_ADD_POOL_ID}')" >&2
  exit 1
fi
KEY_ISSUER_BASE="$(key_issuer_of "${KEY_ISSUER_POOL_ID}")"
if [ "${KEY_ISSUER_BASE}" != "CUSTOMER_MANAGED_KEY UPDATED" ]; then
  echo "FAIL: key-issuer pool reads '${KEY_ISSUER_BASE}' after create, expected 'CUSTOMER_MANAGED_KEY UPDATED' (issue #2762)" >&2
  exit 1
fi
POOL_KEY_ARN="$(key_arn_of "${KEY_ISSUER_POOL_ID}")"
case "${POOL_KEY_ARN}" in
  arn:aws*:kms:*) ;;
  *)
    echo "FAIL: key-issuer pool KmsKeyArn is '${POOL_KEY_ARN}', expected the fixture key's ARN (issue #2762)" >&2
    exit 1
    ;;
esac
KEY_ISSUER_ADD_BASE="$(key_issuer_of "${KEY_ISSUER_ADD_POOL_ID}")"
if [ "${KEY_ISSUER_ADD_BASE}" != "AWS_OWNED_KEY ORIGINAL" ]; then
  echo "FAIL: key-issuer-add pool reads '${KEY_ISSUER_ADD_BASE}' after create, expected the defaults 'AWS_OWNED_KEY ORIGINAL' (issue #2762)" >&2
  exit 1
fi
echo "    OK: #2762 pools: ${KEY_ISSUER_POOL_ID} declared both, ${KEY_ISSUER_ADD_POOL_ID} holds the defaults"

POLICY_REMOVAL_BEFORE=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${POLICY_REMOVAL_POOL_ID}" --region "${REGION}" --output json)
PR_FACTORS_BEFORE=$(echo "${POLICY_REMOVAL_BEFORE}" \
  | jq -c '.UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors // []')
if ! echo "${PR_FACTORS_BEFORE}" | jq -e 'index("EMAIL_OTP") != null and index("PASSWORD") != null' >/dev/null; then
  echo "FAIL: policy-removal pool baseline SignInPolicy.AllowedFirstAuthFactors is ${PR_FACTORS_BEFORE}, expected to contain PASSWORD and EMAIL_OTP (the base arm declares both)" >&2
  exit 1
fi
PR_AUTOVERIFY_BEFORE=$(echo "${POLICY_REMOVAL_BEFORE}" \
  | jq -c '.UserPool.AutoVerifiedAttributes // []')
if [ "${PR_AUTOVERIFY_BEFORE}" != "[]" ]; then
  echo "FAIL: policy-removal pool baseline AutoVerifiedAttributes is ${PR_AUTOVERIFY_BEFORE}, expected none (the base arm declares none; the update arm's ['email'] is the fired-call companion)" >&2
  exit 1
fi
echo "    OK: policy-removal pool baseline has SignInPolicy live and no auto-verified attributes"

echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (MFA update transitions)"
UPDATE_LOG="$(mktemp -t cdkd-cognito-update.XXXXXX)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1 | tee "${UPDATE_LOG}"

TRANSITION_MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${TRANSITION_POOL_ID}" --region "${REGION}" --output json)
TRANSITION_MFA_CONFIG=$(echo "${TRANSITION_MFA}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if [ "${TRANSITION_MFA_CONFIG}" != "ON" ]; then
  echo "FAIL: after the update, MFA-transition pool MfaConfiguration is '${TRANSITION_MFA_CONFIG}', expected exactly 'ON' (the update arm's explicit value)" >&2
  echo "${TRANSITION_MFA}" | jq . >&2 || true
  exit 1
fi
TRANSITION_SOFTWARE=$(echo "${TRANSITION_MFA}" \
  | jq -r 'if (.SoftwareTokenMfaConfiguration|has("Enabled")) then .SoftwareTokenMfaConfiguration.Enabled|tostring else "null" end')
if [ "${TRANSITION_SOFTWARE}" != "true" ]; then
  echo "FAIL: after the update, MFA-transition pool SoftwareTokenMfaConfiguration.Enabled is '${TRANSITION_SOFTWARE}', expected 'true' (the factor must be enabled in the same call that sets MfaConfiguration)" >&2
  echo "${TRANSITION_MFA}" | jq . >&2 || true
  exit 1
fi
echo "    OK: MFA-transition pool went OFF -> ON with SOFTWARE_TOKEN_MFA enabled"

EMAIL_OTP_MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${EMAIL_OTP_POOL_ID}" --region "${REGION}" --output json)
if [ "$(echo "${EMAIL_OTP_MFA}" | jq -r '.MfaConfiguration // "null"')" != "OPTIONAL" ] \
  || [ "$(echo "${EMAIL_OTP_MFA}" | jq -r '.SoftwareTokenMfaConfiguration.Enabled // false')" != "true" ] \
  || [ "$(echo "${EMAIL_OTP_MFA}" | jq -r 'has("EmailMfaConfiguration")')" != "false" ]; then
  echo "FAIL: after the update, email-OTP message pool expected OPTIONAL + software token and no EmailMfaConfiguration (#8646)" >&2
  echo "${EMAIL_OTP_MFA}" | jq . >&2 || true
  exit 1
fi
if ! grep -q "${EMAIL_OTP_POOL_ID}: EmailAuthenticationMessage and EmailAuthenticationSubject are ignored because EnabledMfas does not list EMAIL_OTP" "${UPDATE_LOG}"; then
  echo "FAIL: the update did not announce the ignored email-OTP message (#8646)" >&2
  exit 1
fi
echo "    OK: email-OTP message pool went OFF -> OPTIONAL + software token, message ignored and announced"

if ! grep -q "UserPool ${DOWNGRADE_POOL_ID}: the template declares no MfaConfiguration" "${UPDATE_LOG}"; then
  echo "FAIL: the update turned MFA off on ${DOWNGRADE_POOL_ID} without announcing it (no 'UserPool ${DOWNGRADE_POOL_ID}: the template declares no MfaConfiguration' warning in the deploy output)" >&2
  exit 1
fi
if ! grep -q "UserPool ${DOWNGRADE_POOL_ID}: .*live value was OPTIONAL" "${UPDATE_LOG}"; then
  echo "FAIL: the downgrade warning for ${DOWNGRADE_POOL_ID} does not name the live value (expected 'UserPool ${DOWNGRADE_POOL_ID}: ... live value was OPTIONAL' in the deploy output)" >&2
  grep -i "MfaConfiguration" "${UPDATE_LOG}" >&2 || true
  exit 1
fi
echo "    OK: the undeclared downgrade to OFF was announced for ${DOWNGRADE_POOL_ID}, naming the live OPTIONAL"

DOWNGRADE_MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${DOWNGRADE_POOL_ID}" --region "${REGION}" --output json)
DOWNGRADE_MFA_CONFIG=$(echo "${DOWNGRADE_MFA}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if [ "${DOWNGRADE_MFA_CONFIG}" != "OFF" ]; then
  echo "FAIL: after the update, MFA-downgrade pool MfaConfiguration is '${DOWNGRADE_MFA_CONFIG}', expected 'OFF' (the template dropped MfaConfiguration, and SetUserPoolMfaConfig is a full replace)" >&2
  echo "${DOWNGRADE_MFA}" | jq . >&2 || true
  exit 1
fi
DOWNGRADE_WA_RP=$(echo "${DOWNGRADE_MFA}" \
  | jq -r 'if (.WebAuthnConfiguration|has("RelyingPartyId")) then .WebAuthnConfiguration.RelyingPartyId else "null" end')
if [ "${DOWNGRADE_WA_RP}" != "downgrade.cdkd.example.com" ]; then
  echo "FAIL: after the update, MFA-downgrade pool WebAuthnConfiguration.RelyingPartyId is '${DOWNGRADE_WA_RP}', expected 'downgrade.cdkd.example.com'" >&2
  exit 1
fi
echo "    OK: MFA-downgrade pool went OPTIONAL -> OFF with its WebAuthn config intact"

if ! grep -q "UserPool ${POLICY_REMOVAL_POOL_ID}: the desired configuration no longer declares Policies.SignInPolicy" "${UPDATE_LOG}"; then
  echo "FAIL: the SignInPolicy removal deployed without an announcement (no 'UserPool ${POLICY_REMOVAL_POOL_ID}: the desired configuration no longer declares Policies.SignInPolicy' in the deploy output — issue #1979)" >&2
  grep -i "SignInPolicy" "${UPDATE_LOG}" >&2 || true
  exit 1
fi
if grep -q "UserPool ${POLICY_REMOVAL_POOL_ID}: the desired configuration no longer declares Policies.PasswordPolicy" "${UPDATE_LOG}"; then
  echo "FAIL: the removal announcement fired for Policies.PasswordPolicy, which the update arm still declares (per-sub-key detection broken — issue #1979)" >&2
  exit 1
fi
echo "    OK: the inexpressible SignInPolicy removal was announced for ${POLICY_REMOVAL_POOL_ID}"

POLICY_REMOVAL_AFTER=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${POLICY_REMOVAL_POOL_ID}" --region "${REGION}" --output json)
PR_FACTORS_AFTER=$(echo "${POLICY_REMOVAL_AFTER}" \
  | jq -c '.UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors // []')
if ! echo "${PR_FACTORS_AFTER}" | jq -e 'index("EMAIL_OTP") != null and index("PASSWORD") != null' >/dev/null; then
  echo "FAIL: after the removal deploy, SignInPolicy.AllowedFirstAuthFactors is ${PR_FACTORS_AFTER}, expected PASSWORD and EMAIL_OTP retained (the wire cannot express the removal, and CFn is the same no-op — issue #1979)" >&2
  exit 1
fi
PR_MINLEN_AFTER=$(echo "${POLICY_REMOVAL_AFTER}" \
  | jq -r '.UserPool.Policies.PasswordPolicy.MinimumLength // "null"')
if [ "${PR_MINLEN_AFTER}" != "12" ]; then
  echo "FAIL: after the removal deploy, PasswordPolicy.MinimumLength is '${PR_MINLEN_AFTER}', expected 12 (the still-declared sub-key must keep forwarding)" >&2
  exit 1
fi
PR_AUTOVERIFY_AFTER=$(echo "${POLICY_REMOVAL_AFTER}" \
  | jq -c '.UserPool.AutoVerifiedAttributes // [] | sort')
if [ "${PR_AUTOVERIFY_AFTER}" != '["email"]' ]; then
  echo "FAIL: after the removal deploy, AutoVerifiedAttributes is ${PR_AUTOVERIFY_AFTER}, expected [\"email\"] (the companion change proving UpdateUserPool fired did not land)" >&2
  exit 1
fi
echo "    OK: sign-in policy retained (PASSWORD + EMAIL_OTP), PasswordPolicy still forwarded, companion change landed"

KEY_ISSUER_POOL_ID_AFTER="$(pool_id_by_name "cdkd-test-key-issuer-${ACCOUNT_ID}")"
KEY_ISSUER_ADD_POOL_ID_AFTER="$(pool_id_by_name "cdkd-test-key-issuer-add-${ACCOUNT_ID}")"
if [ "${KEY_ISSUER_POOL_ID_AFTER}" != "${KEY_ISSUER_POOL_ID}" ] || [ "${KEY_ISSUER_ADD_POOL_ID_AFTER}" != "${KEY_ISSUER_ADD_POOL_ID}" ]; then
  echo "FAIL: the update replaced a #2762 pool (${KEY_ISSUER_POOL_ID} -> ${KEY_ISSUER_POOL_ID_AFTER}, ${KEY_ISSUER_ADD_POOL_ID} -> ${KEY_ISSUER_ADD_POOL_ID_AFTER}); neither member is create-only" >&2
  exit 1
fi
KEY_ISSUER_AFTER="$(key_issuer_of "${KEY_ISSUER_POOL_ID}")"
if [ "${KEY_ISSUER_AFTER}" != "AWS_OWNED_KEY UPDATED" ]; then
  echo "FAIL: after the removal, key-issuer pool reads '${KEY_ISSUER_AFTER}', expected 'AWS_OWNED_KEY UPDATED' (the key resets and the issuer is kept, as on the same CloudFormation edit, issue #2762)" >&2
  exit 1
fi
if ! grep -q "(${KEY_ISSUER_POOL_ID}): the template no longer declares IssuerConfiguration," "${UPDATE_LOG}"; then
  echo "FAIL: the kept IssuerConfiguration was not announced for ${KEY_ISSUER_POOL_ID} (issue #2762)" >&2
  grep -i "IssuerConfiguration" "${UPDATE_LOG}" >&2 || true
  exit 1
fi
if grep -q "the template no longer declares KeyConfiguration" "${UPDATE_LOG}"; then
  echo "FAIL: a removed KeyConfiguration was announced as kept; it resets (issue #2762)" >&2
  exit 1
fi
KEY_ISSUER_ADD_AFTER="$(key_issuer_of "${KEY_ISSUER_ADD_POOL_ID}")"
if [ "${KEY_ISSUER_ADD_AFTER}" != "CUSTOMER_MANAGED_KEY UPDATED" ]; then
  echo "FAIL: after the update, key-issuer-add pool reads '${KEY_ISSUER_ADD_AFTER}', expected 'CUSTOMER_MANAGED_KEY UPDATED' (issue #2762)" >&2
  exit 1
fi
KEY_ISSUER_ADD_ARN="$(key_arn_of "${KEY_ISSUER_ADD_POOL_ID}")"
if [ "${KEY_ISSUER_ADD_ARN}" != "${POOL_KEY_ARN}" ]; then
  echo "FAIL: key-issuer-add pool KmsKeyArn is '${KEY_ISSUER_ADD_ARN}', expected '${POOL_KEY_ARN}' (issue #2762)" >&2
  exit 1
fi
KEY_ISSUER_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
for lid in KeyIssuerUserPool KeyIssuerAddUserPool; do
  KI_ROUTE="$(printf '%s' "${KEY_ISSUER_STATE}" | jq -r --arg l "${lid}" 'if .resources[$l] == null then "missing" else (.resources[$l].provisionedBy // "sdk") end')"
  if [ "${KI_ROUTE}" != "sdk" ]; then
    echo "FAIL: ${lid} provisionedBy is '${KI_ROUTE}', expected 'sdk' (issue #2762)" >&2
    exit 1
  fi
  KI_OBSERVED="$(printf '%s' "${KEY_ISSUER_STATE}" | jq -r --arg l "${lid}" '.resources[$l].observedProperties.IssuerConfiguration.Type // "null"')"
  if [ "${KI_OBSERVED}" != "UPDATED" ]; then
    echo "FAIL: ${lid} observedProperties.IssuerConfiguration.Type is '${KI_OBSERVED}', expected 'UPDATED' (issue #2762)" >&2
    exit 1
  fi
done
KI_OBSERVED_KEY="$(printf '%s' "${KEY_ISSUER_STATE}" | jq -r '.resources.KeyIssuerUserPool.observedProperties.KeyConfiguration.KeyType // "null"')"
if [ "${KI_OBSERVED_KEY}" != "AWS_OWNED_KEY" ]; then
  echo "FAIL: KeyIssuerUserPool observedProperties.KeyConfiguration.KeyType is '${KI_OBSERVED_KEY}', expected 'AWS_OWNED_KEY' (issue #2762)" >&2
  exit 1
fi
KI_OBSERVED_ARN="$(printf '%s' "${KEY_ISSUER_STATE}" | jq -r '.resources.KeyIssuerAddUserPool.observedProperties.KeyConfiguration.KmsKeyArn // "null"')"
if [ "${KI_OBSERVED_ARN}" != "${POOL_KEY_ARN}" ]; then
  echo "FAIL: KeyIssuerAddUserPool observedProperties.KeyConfiguration.KmsKeyArn is '${KI_OBSERVED_ARN}', expected '${POOL_KEY_ARN}' (issue #2762)" >&2
  exit 1
fi
echo "    OK: #2762 key reset + issuer kept and announced on removal, both added in place, SDK route, drift baseline carries them"

rm -f "${UPDATE_LOG}"
UPDATE_LOG=""

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "Backfill UserPool ${POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${POOL_ID}" --region "${REGION}"
echo "    OK: Backfill UserPool is gone"

assert_gone "Passkey-only UserPool ${PASSKEY_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${PASSKEY_POOL_ID}" --region "${REGION}"
echo "    OK: Passkey-only UserPool is gone"

assert_gone "Factor-default UserPool ${FACTOR_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${FACTOR_POOL_ID}" --region "${REGION}"
echo "    OK: Factor-default UserPool is gone"

assert_gone "MFA-transition UserPool ${TRANSITION_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${TRANSITION_POOL_ID}" --region "${REGION}"
echo "    OK: MFA-transition UserPool is gone"

assert_gone "MFA-downgrade UserPool ${DOWNGRADE_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${DOWNGRADE_POOL_ID}" --region "${REGION}"
echo "    OK: MFA-downgrade UserPool is gone"

assert_gone "Policy-removal UserPool ${POLICY_REMOVAL_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${POLICY_REMOVAL_POOL_ID}" --region "${REGION}"
echo "    OK: Policy-removal UserPool is gone"

assert_gone "Key-issuer UserPool ${KEY_ISSUER_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${KEY_ISSUER_POOL_ID}" --region "${REGION}"
assert_gone "Key-issuer-add UserPool ${KEY_ISSUER_ADD_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${KEY_ISSUER_ADD_POOL_ID}" --region "${REGION}"
POOL_KEY_STATE="$(aws kms describe-key --key-id "${POOL_KEY_ARN}" --region "${REGION}" --query KeyMetadata.KeyState --output text)"
if [ "${POOL_KEY_STATE}" != "PendingDeletion" ]; then
  echo "FAIL: the fixture key is '${POOL_KEY_STATE}' after destroy, expected 'PendingDeletion'" >&2
  exit 1
fi
echo "    OK: #2762 pools are gone and their key is pending deletion"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo "==> Phase 4: base deploy of ${PREFLIGHT_STACK} (pre-flight arms #1975 / #1977)"
# `env -u` both: an inherited CDKD_TEST_PREFLIGHT_ARM would deploy a refusing arm as the base.
env -u CDKD_TEST_UPDATE -u CDKD_TEST_PREFLIGHT_ARM node "${LOCAL_DIST}" deploy "${PREFLIGHT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

PREFLIGHT_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${PREFLIGHT_STATE_KEY}" - 2>/dev/null)
if [ -z "${PREFLIGHT_STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${PREFLIGHT_STATE_KEY} after the pre-flight base deploy" >&2
  exit 1
fi

OFF_POOL_NAME="cdkd-test-mfa-preflight-off-${ACCOUNT_ID}"
SIGNIN_POOL_NAME="cdkd-test-mfa-preflight-signin-${ACCOUNT_ID}"
OPTIONAL_POOL_NAME="cdkd-test-mfa-preflight-optional-${ACCOUNT_ID}"
WEBAUTHN_POOL_NAME="cdkd-test-mfa-preflight-webauthn-${ACCOUNT_ID}"
WEBAUTHN_ON_POOL_NAME="cdkd-test-mfa-preflight-webauthn-on-${ACCOUNT_ID}"
WEBAUTHN_SINGLE_POOL_NAME="cdkd-test-mfa-preflight-webauthn-single-${ACCOUNT_ID}"
LIVE_POOL_NAME="cdkd-test-mfa-preflight-live-${ACCOUNT_ID}"

OFF_POOL_ID="$(pool_id_by_name "${OFF_POOL_NAME}")"
SIGNIN_POOL_ID="$(pool_id_by_name "${SIGNIN_POOL_NAME}")"
OPTIONAL_POOL_ID="$(pool_id_by_name "${OPTIONAL_POOL_NAME}")"
WEBAUTHN_POOL_ID="$(pool_id_by_name "${WEBAUTHN_POOL_NAME}")"
WEBAUTHN_ON_POOL_ID="$(pool_id_by_name "${WEBAUTHN_ON_POOL_NAME}")"
WEBAUTHN_SINGLE_POOL_ID="$(pool_id_by_name "${WEBAUTHN_SINGLE_POOL_NAME}")"
LIVE_POOL_ID="$(pool_id_by_name "${LIVE_POOL_NAME}")"
for pair in "${OFF_POOL_NAME}=${OFF_POOL_ID}" "${SIGNIN_POOL_NAME}=${SIGNIN_POOL_ID}" \
  "${OPTIONAL_POOL_NAME}=${OPTIONAL_POOL_ID}" "${WEBAUTHN_POOL_NAME}=${WEBAUTHN_POOL_ID}" \
  "${WEBAUTHN_ON_POOL_NAME}=${WEBAUTHN_ON_POOL_ID}" \
  "${WEBAUTHN_SINGLE_POOL_NAME}=${WEBAUTHN_SINGLE_POOL_ID}" \
  "${LIVE_POOL_NAME}=${LIVE_POOL_ID}"; do
  if [ -z "${pair#*=}" ]; then
    echo "FAIL: no user pool named '${pair%%=*}' after the pre-flight base deploy" >&2
    exit 1
  fi
done
echo "    Arm A (#1977) pool: ${OFF_POOL_ID}"
echo "    Arm B (#1975) pool: ${SIGNIN_POOL_ID}"
echo "    Arm C2 (OPTIONAL + EMAIL_OTP) pool: ${OPTIONAL_POOL_ID}"
echo "    Arm C3 (WEB_AUTHN) pool: ${WEBAUTHN_POOL_ID}"
echo "    Arm C4 (WEB_AUTHN + ON + MULTI) pool: ${WEBAUTHN_ON_POOL_ID}"
echo "    Arms D / F (#2064) pool: ${WEBAUTHN_SINGLE_POOL_ID}"
echo "    Arm E (#2051) pool: ${LIVE_POOL_ID}"

ARM_A_MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${OFF_POOL_ID}" --region "${REGION}" --output json)
ARM_A_MFA_BEFORE=$(echo "${ARM_A_MFA}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
ARM_A_SOFTWARE_BEFORE=$(echo "${ARM_A_MFA}" \
  | jq -r 'if (.SoftwareTokenMfaConfiguration|has("Enabled")) then .SoftwareTokenMfaConfiguration.Enabled|tostring else "null" end')
if [ "${ARM_A_MFA_BEFORE}" != "OPTIONAL" ] || [ "${ARM_A_SOFTWARE_BEFORE}" != "true" ]; then
  echo "FAIL: arm A baseline is MfaConfiguration='${ARM_A_MFA_BEFORE}' / SoftwareTokenMfaConfiguration.Enabled='${ARM_A_SOFTWARE_BEFORE}', expected 'OPTIONAL' / 'true'" >&2
  echo "${ARM_A_MFA}" | jq . >&2 || true
  exit 1
fi
ARM_A_CANARY_BEFORE=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${OFF_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.AutoVerifiedAttributes' --output json)
if ! echo "${ARM_A_CANARY_BEFORE}" | jq -e '(. // []) | length == 0' >/dev/null; then
  echo "FAIL: arm A canary baseline AutoVerifiedAttributes is ${ARM_A_CANARY_BEFORE}, expected empty (the base template declares none)" >&2
  exit 1
fi
echo "    OK: arm A baseline == MfaConfiguration OPTIONAL + SOFTWARE_TOKEN_MFA, AutoVerifiedAttributes empty"

ARM_B_FACTORS_BEFORE=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${SIGNIN_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
if ! echo "${ARM_B_FACTORS_BEFORE}" | jq -e '. == ["PASSWORD"]' >/dev/null; then
  echo "FAIL: arm B baseline AllowedFirstAuthFactors is ${ARM_B_FACTORS_BEFORE}, expected exactly [\"PASSWORD\"]" >&2
  exit 1
fi
ARM_B_MFA_BEFORE=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${SIGNIN_POOL_ID}" --region "${REGION}" --output json \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if [ "${ARM_B_MFA_BEFORE}" != "ON" ]; then
  echo "FAIL: arm B baseline MfaConfiguration is '${ARM_B_MFA_BEFORE}', expected 'ON'" >&2
  exit 1
fi
echo "    OK: arm B baseline == AllowedFirstAuthFactors [PASSWORD] + MfaConfiguration ON (negative control C1: the #1975 rule evaluates here and does NOT fire)"

C2_FACTORS=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${OPTIONAL_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
if ! echo "${C2_FACTORS}" | jq -e 'index("EMAIL_OTP") != null and index("PASSWORD") != null' >/dev/null; then
  echo "FAIL: negative control C2 AllowedFirstAuthFactors is ${C2_FACTORS}, expected to contain PASSWORD and EMAIL_OTP" >&2
  exit 1
fi
C2_MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${OPTIONAL_POOL_ID}" --region "${REGION}" --output json \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if [ "${C2_MFA}" != "OPTIONAL" ]; then
  echo "FAIL: negative control C2 MfaConfiguration is '${C2_MFA}', expected 'OPTIONAL'" >&2
  exit 1
fi
echo "    OK: negative control C2 deployed clean (EMAIL_OTP allowed under MfaConfiguration OPTIONAL)"

C3_FACTORS=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${WEBAUTHN_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
if ! echo "${C3_FACTORS}" | jq -e 'index("WEB_AUTHN") != null and index("PASSWORD") != null' >/dev/null; then
  echo "FAIL: negative control C3 AllowedFirstAuthFactors is ${C3_FACTORS}, expected to contain PASSWORD and WEB_AUTHN" >&2
  exit 1
fi
C3_MFA_JSON=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${WEBAUTHN_POOL_ID}" --region "${REGION}" --output json)
C3_MFA=$(echo "${C3_MFA_JSON}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
C3_WA_RP=$(echo "${C3_MFA_JSON}" \
  | jq -r 'if (.WebAuthnConfiguration|has("RelyingPartyId")) then .WebAuthnConfiguration.RelyingPartyId else "null" end')
if [ "${C3_MFA}" != "OPTIONAL" ] || [ "${C3_WA_RP}" != "preflight.cdkd.example.com" ]; then
  echo "FAIL: negative control C3 is MfaConfiguration='${C3_MFA}' / WebAuthn RelyingPartyId='${C3_WA_RP}', expected 'OPTIONAL' / 'preflight.cdkd.example.com'" >&2
  echo "${C3_MFA_JSON}" | jq . >&2 || true
  exit 1
fi
echo "    OK: negative control C3 deployed clean (WEB_AUTHN allowed alongside a real MFA factor)"

C4_MFA_JSON=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${WEBAUTHN_ON_POOL_ID}" --region "${REGION}" --output json)
C4_MFA=$(echo "${C4_MFA_JSON}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
C4_FACTOR=$(echo "${C4_MFA_JSON}" \
  | jq -r 'if (.WebAuthnConfiguration|has("FactorConfiguration")) then .WebAuthnConfiguration.FactorConfiguration else "null" end')
if [ "${C4_MFA}" != "ON" ] || [ "${C4_FACTOR}" != "MULTI_FACTOR_WITH_USER_VERIFICATION" ]; then
  echo "FAIL: control C4 is MfaConfiguration='${C4_MFA}' / WebAuthn FactorConfiguration='${C4_FACTOR}', expected 'ON' / 'MULTI_FACTOR_WITH_USER_VERIFICATION'" >&2
  echo "${C4_MFA_JSON}" | jq . >&2 || true
  exit 1
fi
C4_FACTORS=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${WEBAUTHN_ON_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
if ! echo "${C4_FACTORS}" | jq -e 'index("WEB_AUTHN") != null' >/dev/null; then
  echo "FAIL: control C4 AllowedFirstAuthFactors is ${C4_FACTORS}, expected to contain WEB_AUTHN" >&2
  exit 1
fi
C4_PROVISIONED_BY=$(echo "${PREFLIGHT_STATE}" \
  | jq -r '.resources.PreflightWebAuthnOnPool.provisionedBy // "sdk"')
if [ "${C4_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: control C4 provisionedBy is '${C4_PROVISIONED_BY}', expected 'sdk' -- WebAuthnFactorConfiguration should be handled by the SDK provider (issue #2064)" >&2
  exit 1
fi
echo "    OK: control C4 deployed clean on the SDK route (WEB_AUTHN + ON + MULTI_FACTOR_WITH_USER_VERIFICATION)"

DF_FACTORS_BEFORE=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${WEBAUTHN_SINGLE_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
DF_MFA_BEFORE=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${WEBAUTHN_SINGLE_POOL_ID}" --region "${REGION}" --output json \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if ! echo "${DF_FACTORS_BEFORE}" | jq -e '. == ["PASSWORD"]' >/dev/null || [ "${DF_MFA_BEFORE}" != "OPTIONAL" ]; then
  echo "FAIL: arm D baseline is AllowedFirstAuthFactors ${DF_FACTORS_BEFORE} / MfaConfiguration '${DF_MFA_BEFORE}', expected [\"PASSWORD\"] / 'OPTIONAL'" >&2
  exit 1
fi
E_FACTORS_BEFORE=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${LIVE_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
E_CANARY_BEFORE=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${LIVE_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.AutoVerifiedAttributes' --output json)
if ! echo "${E_FACTORS_BEFORE}" | jq -e 'index("EMAIL_OTP") != null' >/dev/null \
  || ! echo "${E_CANARY_BEFORE}" | jq -e '(. // []) | length == 0' >/dev/null; then
  echo "FAIL: arm E baseline is AllowedFirstAuthFactors ${E_FACTORS_BEFORE} / AutoVerifiedAttributes ${E_CANARY_BEFORE}, expected EMAIL_OTP present / none" >&2
  exit 1
fi
echo "    OK: arms D/F and E baselines in place"

echo "==> Phase 5: arm A (#1977) -- MfaConfiguration OFF beside a declared factor must be REFUSED"
PREFLIGHT_LOG="$(mktemp -t cdkd-cognito-preflight.XXXXXX)"
set +e
CDKD_TEST_PREFLIGHT_ARM=A node "${LOCAL_DIST}" deploy "${PREFLIGHT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${PREFLIGHT_LOG}" 2>&1
ARM_A_RC=$?
set -e
cat "${PREFLIGHT_LOG}"

if [ "${ARM_A_RC}" -eq 0 ]; then
  echo "FAIL: arm A deploy exited 0 -- MfaConfiguration OFF beside EnabledMfas [SOFTWARE_TOKEN_MFA] must be REFUSED (issue #1977)" >&2
  exit 1
fi
echo "    OK: arm A deploy exited ${ARM_A_RC}"

if ! grep -q "Failed to update PreflightOffPool: AWS::Cognito::UserPool MfaConfiguration is OFF while an MFA factor is configured" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm A did not produce cdkd's own pre-flight refusal for PreflightOffPool" >&2
  exit 1
fi
if ! grep -q "PreflightOffPool: .*SoftwareTokenMfaConfiguration.*EnabledMfas" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm A refusal does not name the factor block / EnabledMfas alongside MfaConfiguration" >&2
  grep -i "PreflightOffPool" "${PREFLIGHT_LOG}" >&2 || true
  exit 1
fi
# Grep the exception name: AWS's sentence is quoted inside cdkd's own message, so it does not
# prove an API call.
if grep -q "InvalidParameterException" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm A log contains InvalidParameterException -- the request reached AWS instead of being refused before the first call" >&2
  grep -n "InvalidParameterException" "${PREFLIGHT_LOG}" >&2 || true
  exit 1
fi
echo "    OK: arm A refused by cdkd before any AWS call, naming both properties"

ARM_A_CANARY_AFTER=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${OFF_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.AutoVerifiedAttributes' --output json)
if ! echo "${ARM_A_CANARY_AFTER}" | jq -e '(. // []) | length == 0' >/dev/null; then
  echo "FAIL: arm A canary AutoVerifiedAttributes is ${ARM_A_CANARY_AFTER} after the refused update, expected still empty -- UpdateUserPool WENT OUT and the update partly applied (issue #1977)" >&2
  exit 1
fi
echo "    OK: arm A canary AutoVerifiedAttributes still empty -- UpdateUserPool never went out"

ARM_A_MFA_AFTER=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${OFF_POOL_ID}" --region "${REGION}" --output json)
ARM_A_MFA_CONFIG_AFTER=$(echo "${ARM_A_MFA_AFTER}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
ARM_A_SOFTWARE_AFTER=$(echo "${ARM_A_MFA_AFTER}" \
  | jq -r 'if (.SoftwareTokenMfaConfiguration|has("Enabled")) then .SoftwareTokenMfaConfiguration.Enabled|tostring else "null" end')
if [ "${ARM_A_MFA_CONFIG_AFTER}" != "OPTIONAL" ] || [ "${ARM_A_SOFTWARE_AFTER}" != "true" ]; then
  echo "FAIL: arm A MFA config after the refused update is '${ARM_A_MFA_CONFIG_AFTER}' / '${ARM_A_SOFTWARE_AFTER}', expected the untouched baseline 'OPTIONAL' / 'true'" >&2
  echo "${ARM_A_MFA_AFTER}" | jq . >&2 || true
  exit 1
fi
echo "    OK: arm A MFA config untouched (OPTIONAL + SOFTWARE_TOKEN_MFA)"

rm -f "${PREFLIGHT_LOG}"
PREFLIGHT_LOG=""

echo "==> Phase 6: arm B (#1975) -- EMAIL_OTP added to the sign-in policy under MfaConfiguration ON must be REFUSED"
PREFLIGHT_LOG="$(mktemp -t cdkd-cognito-preflight.XXXXXX)"
set +e
CDKD_TEST_PREFLIGHT_ARM=B node "${LOCAL_DIST}" deploy "${PREFLIGHT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${PREFLIGHT_LOG}" 2>&1
ARM_B_RC=$?
set -e
cat "${PREFLIGHT_LOG}"

if [ "${ARM_B_RC}" -eq 0 ]; then
  echo "FAIL: arm B deploy exited 0 -- EMAIL_OTP in AllowedFirstAuthFactors under MfaConfiguration ON must be REFUSED (issue #1975)" >&2
  exit 1
fi
echo "    OK: arm B deploy exited ${ARM_B_RC}"

if ! grep -q "Failed to update PreflightSignInPool: AWS::Cognito::UserPool MfaConfiguration is ON while Policies.SignInPolicy.AllowedFirstAuthFactors allows EMAIL_OTP" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm B did not produce cdkd's own pre-flight refusal for PreflightSignInPool" >&2
  exit 1
fi
if grep -q "InvalidParameterException" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm B log contains InvalidParameterException -- the request reached AWS instead of being refused before the first call" >&2
  grep -n "InvalidParameterException" "${PREFLIGHT_LOG}" >&2 || true
  exit 1
fi
echo "    OK: arm B refused by cdkd before any AWS call, naming both properties"

ARM_B_FACTORS_AFTER=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${SIGNIN_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
if ! echo "${ARM_B_FACTORS_AFTER}" | jq -e '. == ["PASSWORD"]' >/dev/null; then
  echo "FAIL: arm B canary AllowedFirstAuthFactors is ${ARM_B_FACTORS_AFTER} after the refused update, expected still exactly [\"PASSWORD\"] -- UpdateUserPool WENT OUT and the sign-in policy partly applied (issue #1975)" >&2
  exit 1
fi
echo "    OK: arm B canary AllowedFirstAuthFactors still [PASSWORD] -- UpdateUserPool never went out"

ARM_B_MFA_AFTER=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${SIGNIN_POOL_ID}" --region "${REGION}" --output json \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if [ "${ARM_B_MFA_AFTER}" != "ON" ]; then
  echo "FAIL: arm B MfaConfiguration after the refused update is '${ARM_B_MFA_AFTER}', expected the untouched baseline 'ON'" >&2
  exit 1
fi
echo "    OK: arm B MFA config untouched (ON)"

rm -f "${PREFLIGHT_LOG}"
PREFLIGHT_LOG=""

echo "==> Phase 6b: arm D (#2064) -- WEB_AUTHN added under MfaConfiguration ON without MULTI_FACTOR_WITH_USER_VERIFICATION must be REFUSED"
PREFLIGHT_LOG="$(mktemp -t cdkd-cognito-preflight.XXXXXX)"
set +e
CDKD_TEST_PREFLIGHT_ARM=D node "${LOCAL_DIST}" deploy "${PREFLIGHT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${PREFLIGHT_LOG}" 2>&1
ARM_D_RC=$?
set -e
cat "${PREFLIGHT_LOG}"

if [ "${ARM_D_RC}" -eq 0 ]; then
  echo "FAIL: arm D deploy exited 0 -- WEB_AUTHN under MfaConfiguration ON without WebAuthnFactorConfiguration must be REFUSED (issue #2064)" >&2
  exit 1
fi
if ! grep -q "Failed to update PreflightWebAuthnSinglePool: AWS::Cognito::UserPool MfaConfiguration is ON while Policies.SignInPolicy.AllowedFirstAuthFactors allows WEB_AUTHN and WebAuthnFactorConfiguration is not MULTI_FACTOR_WITH_USER_VERIFICATION" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm D did not produce cdkd's own pre-flight refusal for PreflightWebAuthnSinglePool" >&2
  grep -i "PreflightWebAuthnSinglePool" "${PREFLIGHT_LOG}" >&2 || true
  exit 1
fi
if grep -q "InvalidParameterException" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm D log contains InvalidParameterException -- the request reached AWS instead of being refused before the first call" >&2
  grep -n "InvalidParameterException" "${PREFLIGHT_LOG}" >&2 || true
  exit 1
fi
DF_FACTORS_AFTER_D=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${WEBAUTHN_SINGLE_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
DF_MFA_AFTER_D=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${WEBAUTHN_SINGLE_POOL_ID}" --region "${REGION}" --output json \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if ! echo "${DF_FACTORS_AFTER_D}" | jq -e '. == ["PASSWORD"]' >/dev/null || [ "${DF_MFA_AFTER_D}" != "OPTIONAL" ]; then
  echo "FAIL: arm D pool after the refused update is AllowedFirstAuthFactors ${DF_FACTORS_AFTER_D} / MfaConfiguration '${DF_MFA_AFTER_D}', expected the untouched [\"PASSWORD\"] / 'OPTIONAL' -- UpdateUserPool WENT OUT (issue #2064)" >&2
  exit 1
fi
echo "    OK: arm D refused before any AWS call; sign-in policy still [PASSWORD], MFA still OPTIONAL"
rm -f "${PREFLIGHT_LOG}"
PREFLIGHT_LOG=""

echo "==> Phase 6c: arm E (#2051) -- SignInPolicy deleted while MFA goes ON, with EMAIL_OTP still LIVE, must be REFUSED"
PREFLIGHT_LOG="$(mktemp -t cdkd-cognito-preflight.XXXXXX)"
set +e
CDKD_TEST_PREFLIGHT_ARM=E node "${LOCAL_DIST}" deploy "${PREFLIGHT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${PREFLIGHT_LOG}" 2>&1
ARM_E_RC=$?
set -e
cat "${PREFLIGHT_LOG}"

if [ "${ARM_E_RC}" -eq 0 ]; then
  echo "FAIL: arm E deploy exited 0 -- MfaConfiguration ON against a LIVE EMAIL_OTP sign-in factor must be REFUSED (issue #2051)" >&2
  exit 1
fi
if ! grep -q "Failed to update PreflightLivePolicyPool: AWS::Cognito::UserPool MfaConfiguration is ON while the pool's LIVE Policies.SignInPolicy.AllowedFirstAuthFactors allows EMAIL_OTP" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm E did not produce cdkd's own live-state pre-flight refusal for PreflightLivePolicyPool" >&2
  grep -i "PreflightLivePolicyPool" "${PREFLIGHT_LOG}" >&2 || true
  exit 1
fi
if grep -q "InvalidParameterException" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm E log contains InvalidParameterException -- the request reached AWS instead of being refused before the first mutating call" >&2
  grep -n "InvalidParameterException" "${PREFLIGHT_LOG}" >&2 || true
  exit 1
fi
E_CANARY_AFTER=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${LIVE_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.AutoVerifiedAttributes' --output json)
E_MFA_AFTER=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${LIVE_POOL_ID}" --region "${REGION}" --output json \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
if ! echo "${E_CANARY_AFTER}" | jq -e '(. // []) | length == 0' >/dev/null || [ "${E_MFA_AFTER}" != "OPTIONAL" ]; then
  echo "FAIL: arm E pool after the refused update is AutoVerifiedAttributes ${E_CANARY_AFTER} / MfaConfiguration '${E_MFA_AFTER}', expected none / 'OPTIONAL' -- UpdateUserPool WENT OUT and the update partly applied (issue #2051)" >&2
  exit 1
fi
echo "    OK: arm E refused on the LIVE sign-in policy; canary still empty, MFA still OPTIONAL"
rm -f "${PREFLIGHT_LOG}"
PREFLIGHT_LOG=""

echo "==> Phase 6d: arm F (#2064) -- the same edit with WebAuthnFactorConfiguration MULTI_FACTOR_WITH_USER_VERIFICATION must SUCCEED"
CDKD_TEST_PREFLIGHT_ARM=F node "${LOCAL_DIST}" deploy "${PREFLIGHT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
DF_MFA_JSON_AFTER_F=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${WEBAUTHN_SINGLE_POOL_ID}" --region "${REGION}" --output json)
DF_MFA_AFTER_F=$(echo "${DF_MFA_JSON_AFTER_F}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
DF_FACTOR_AFTER_F=$(echo "${DF_MFA_JSON_AFTER_F}" \
  | jq -r 'if (.WebAuthnConfiguration|has("FactorConfiguration")) then .WebAuthnConfiguration.FactorConfiguration else "null" end')
DF_FACTORS_AFTER_F=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${WEBAUTHN_SINGLE_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
if [ "${DF_MFA_AFTER_F}" != "ON" ] || [ "${DF_FACTOR_AFTER_F}" != "MULTI_FACTOR_WITH_USER_VERIFICATION" ] \
  || ! echo "${DF_FACTORS_AFTER_F}" | jq -e 'index("WEB_AUTHN") != null' >/dev/null; then
  echo "FAIL: arm F pool is MfaConfiguration '${DF_MFA_AFTER_F}' / FactorConfiguration '${DF_FACTOR_AFTER_F}' / AllowedFirstAuthFactors ${DF_FACTORS_AFTER_F}, expected 'ON' / 'MULTI_FACTOR_WITH_USER_VERIFICATION' / WEB_AUTHN present" >&2
  echo "${DF_MFA_JSON_AFTER_F}" | jq . >&2 || true
  exit 1
fi
DF_STATE_AFTER_F=$(aws s3 cp "s3://${STATE_BUCKET}/${PREFLIGHT_STATE_KEY}" - 2>/dev/null)
DF_PROVISIONED_BY=$(echo "${DF_STATE_AFTER_F}" \
  | jq -r '.resources.PreflightWebAuthnSinglePool.provisionedBy // "sdk"')
if [ -z "${DF_STATE_AFTER_F}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${PREFLIGHT_STATE_KEY} after arm F" >&2
  exit 1
fi
if [ "${DF_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: arm F provisionedBy is '${DF_PROVISIONED_BY}', expected 'sdk' -- the update must go through the SDK provider, which now sends FactorConfiguration (issue #2064)" >&2
  exit 1
fi
echo "    OK: arm F landed WEB_AUTHN + MFA ON + MULTI_FACTOR_WITH_USER_VERIFICATION on the SDK update path"

echo "==> Phase 6e: arm G (#3562) -- WEB_AUTHN + MULTI_FACTOR_WITH_USER_VERIFICATION added to a pool already at MfaConfiguration ON must SUCCEED"
set +e
CDKD_TEST_PREFLIGHT_ARM=G node "${LOCAL_DIST}" deploy "${PREFLIGHT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
ARM_G_RC=$?
set -e
if [ "${ARM_G_RC}" -ne 0 ]; then
  echo "FAIL: arm G deploy exited ${ARM_G_RC} -- adding WEB_AUTHN + MULTI to a pool at ON must deploy, with SetUserPoolMfaConfig sent before UpdateUserPool (issue #3562)" >&2
  exit 1
fi
G_MFA_JSON=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${SIGNIN_POOL_ID}" --region "${REGION}" --output json)
G_MFA=$(echo "${G_MFA_JSON}" \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
G_FACTOR=$(echo "${G_MFA_JSON}" \
  | jq -r 'if (.WebAuthnConfiguration|has("FactorConfiguration")) then .WebAuthnConfiguration.FactorConfiguration else "null" end')
G_FACTORS=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${SIGNIN_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
if [ "${G_MFA}" != "ON" ] || [ "${G_FACTOR}" != "MULTI_FACTOR_WITH_USER_VERIFICATION" ] \
  || ! echo "${G_FACTORS}" | jq -e 'index("WEB_AUTHN") != null' >/dev/null; then
  echo "FAIL: arm G pool is MfaConfiguration '${G_MFA}' / FactorConfiguration '${G_FACTOR}' / AllowedFirstAuthFactors ${G_FACTORS}, expected 'ON' / 'MULTI_FACTOR_WITH_USER_VERIFICATION' / WEB_AUTHN present (issue #3562)" >&2
  echo "${G_MFA_JSON}" | jq . >&2 || true
  exit 1
fi
echo "    OK: arm G landed WEB_AUTHN + MULTI on a pool already at ON (MFA configuration sent first)"

echo "==> Phase 6f: arm H (#3562 parity) -- lowering MFA from ON while adding EMAIL_OTP must still FAIL, as it does under CloudFormation"
PREFLIGHT_LOG="$(mktemp -t cdkd-cognito-preflight.XXXXXX)"
set +e
CDKD_TEST_PREFLIGHT_ARM=H node "${LOCAL_DIST}" deploy "${PREFLIGHT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes --verbose >"${PREFLIGHT_LOG}" 2>&1
ARM_H_RC=$?
set -e
cat "${PREFLIGHT_LOG}"
if [ "${ARM_H_RC}" -eq 0 ]; then
  echo "FAIL: arm H deploy exited 0 -- CloudFormation rolls this edit back, so cdkd must not deploy it (issue #3562 parity)" >&2
  exit 1
fi
# Anchor on the provider's catch-wrap, which pre-flight refusals lack. It shows only the error
# class, ending the line.
if ! grep -qE "Failed to update PreflightWebAuthnOnPool: Failed to update Cognito User Pool PreflightWebAuthnOnPool: [A-Za-z]+\.$" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm H did not fail with the UpdateUserPool catch-wrap (error class only) for PreflightWebAuthnOnPool" >&2
  grep -i "PreflightWebAuthnOnPool" "${PREFLIGHT_LOG}" >&2 || true
  exit 1
fi
if ! grep -q "Failed to update Cognito User Pool PreflightWebAuthnOnPool: .*Only PASSWORD and WEB_AUTHN (if configured) can be enabled as an auth factor if MFA is enabled" "${PREFLIGHT_LOG}"; then
  echo "FAIL: arm H did not fail with AWS's own UpdateUserPool rejection for PreflightWebAuthnOnPool" >&2
  grep -i "PreflightWebAuthnOnPool" "${PREFLIGHT_LOG}" >&2 || true
  exit 1
fi
H_MFA=$(aws cognito-idp get-user-pool-mfa-config \
  --user-pool-id "${WEBAUTHN_ON_POOL_ID}" --region "${REGION}" --output json \
  | jq -r 'if has("MfaConfiguration") then .MfaConfiguration else "null" end')
H_FACTORS=$(aws cognito-idp describe-user-pool \
  --user-pool-id "${WEBAUTHN_ON_POOL_ID}" --region "${REGION}" \
  --query 'UserPool.Policies.SignInPolicy.AllowedFirstAuthFactors' --output json)
if [ "${H_MFA}" != "ON" ] || echo "${H_FACTORS}" | jq -e 'index("EMAIL_OTP") != null' >/dev/null; then
  echo "FAIL: arm H pool after the failed update is MfaConfiguration '${H_MFA}' / AllowedFirstAuthFactors ${H_FACTORS}, expected the untouched 'ON' with no EMAIL_OTP -- the edit partly applied (issue #3562)" >&2
  exit 1
fi
echo "    OK: arm H failed atomically on AWS's UpdateUserPool rejection; pool still ON, no EMAIL_OTP"
rm -f "${PREFLIGHT_LOG}"
PREFLIGHT_LOG=""

echo "==> Phase 7: destroy ${PREFLIGHT_STACK}"
node "${LOCAL_DIST}" destroy "${PREFLIGHT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "arm A UserPool ${OFF_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${OFF_POOL_ID}" --region "${REGION}"
assert_gone "arm B UserPool ${SIGNIN_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${SIGNIN_POOL_ID}" --region "${REGION}"
assert_gone "control C2 UserPool ${OPTIONAL_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${OPTIONAL_POOL_ID}" --region "${REGION}"
assert_gone "control C3 UserPool ${WEBAUTHN_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${WEBAUTHN_POOL_ID}" --region "${REGION}"
assert_gone "control C4 UserPool ${WEBAUTHN_ON_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${WEBAUTHN_ON_POOL_ID}" --region "${REGION}"
assert_gone "arms D/F UserPool ${WEBAUTHN_SINGLE_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${WEBAUTHN_SINGLE_POOL_ID}" --region "${REGION}"
assert_gone "arm E UserPool ${LIVE_POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${LIVE_POOL_ID}" --region "${REGION}"
echo "    OK: all seven pre-flight UserPools are gone"

assert_gone "state file s3://${STATE_BUCKET}/${PREFLIGHT_STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PREFLIGHT_STATE_KEY}"
echo "    OK: pre-flight state file is gone"

assert_gone "rollback journal s3://${STATE_BUCKET}/cdkd/${PREFLIGHT_STACK}/${REGION}/rollback-journal.json still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${PREFLIGHT_STACK}/${REGION}/rollback-journal.json"
echo "    OK: rollback journal is gone"

echo ""
echo "==> cognito test passed (SignInPolicy #1380 / UserPoolTier / EnabledMfas(SOFTWARE_TOKEN) / WebAuthn* backfill (EMAIL_OTP-as-MFA unit-only) / MfaConfiguration defaulting both arms OFF+OPTIONAL #1920 / MFA update transitions: enable-on-update + announced undeclared downgrade #1925 / announced+retained Policies.SignInPolicy removal with fired-call companion #1979 / MFA pre-flight refusals on the UPDATE path with canaries proving no API call went out #1977 + #1975 + WEB_AUTHN without MULTI #2064 + live sign-in policy #2051, WEB_AUTHN + ON + MULTI accepted on create and update #2064 incl. from a pool at ON #3562, lower-MFA-and-add-EMAIL_OTP still refused for CFn parity #3562, plus four negative controls / clean destroy)"
