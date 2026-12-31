#!/usr/bin/env bash
# Compare secret values inside node; never print them.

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
. ../s3-versions.sh

STACK="CdkdRollbackRegeneratedSecret"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
QUEUE_NAME="${STACK}-failing"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"
SECRET_ARN=""
FN_NAME=""
NESTED_ARN=""
NESTED_FN=""

expect_eq() { # expect_eq <description> <actual> <expected>
  if [ "$2" != "$3" ]; then echo "FAIL: $1: expected '$3', got '$2'" >&2; exit 1; fi
  echo "    OK: $1 = '$3'"
}
state_output() { # state_output <output name>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s).outputs?.[process.argv[1]];process.stdout.write(v===undefined?"":String(v))})' "$1"
}
secret_password() { # secret_password [arn]: its current password (kept in a variable, never printed)
  local raw
  raw="$(aws secretsmanager get-secret-value --secret-id "${1:-${SECRET_ARN}}" --region "${REGION}" \
    --query SecretString --output text)" || return 1
  node -e 'process.stdout.write(JSON.parse(process.argv[1]).password)' "${raw}"
}
HOLD_PARAM="/CdkdRollbackRegeneratedSecret/hold"
hold_value() { # the Hold parameter's live value (kept in a variable, never printed)
  aws ssm get-parameter --name "${HOLD_PARAM}" --region "${REGION}" \
    --query 'Parameter.Value' --output text
}
hold_state_value() { # the Value the state record of the Hold parameter holds
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=Object.entries(JSON.parse(s).resources).find(([id,v])=>id.startsWith("Hold")&&v.resourceType==="AWS::SSM::Parameter");process.stdout.write(r?String(r[1].properties.Value):"")})'
}
hold_secret_password() { # the named Hold secret's password (kept in a variable, never printed)
  local raw
  raw="$(aws secretsmanager get-secret-value --secret-id CdkdRollbackRegeneratedSecret-hold --region "${REGION}" \
    --query SecretString --output text)" || return 1
  node -e 'process.stdout.write(JSON.parse(process.argv[1]).password)' "${raw}"
}
function_pw() { # function_pw [name]: its PW variable (kept in a variable, never printed)
  aws lambda get-function-configuration --function-name "${1:-${FN_NAME}}" --region "${REGION}" \
    --query 'Environment.Variables.PW' --output text
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws ssm delete-parameter --name "/CdkdRollbackRegeneratedSecret/hold" --region "${REGION}" >/dev/null 2>&1
  aws secretsmanager delete-secret --secret-id CdkdRollbackRegeneratedSecret-hold \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  [ -n "${FN_NAME}" ] && aws lambda delete-function --function-name "${FN_NAME}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${NESTED_FN}" ] && aws lambda delete-function --function-name "${NESTED_FN}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${NESTED_ARN}" ] && aws secretsmanager delete-secret --secret-id "${NESTED_ARN}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  [ -n "${SECRET_ARN}" ] && aws secretsmanager delete-secret --secret-id "${SECRET_ARN}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  local url
  url="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
  [ -n "${url}" ] && aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  rm -rf "${LOG_DIR}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
LOG_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy v1 (generated secret, function reading it)"
env -u ROLLBACK_SECRET_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

SECRET_ARN="$(state_output SecretArn)"
FN_NAME="$(state_output FunctionName)"
NESTED_ARN="$(state_output NestedSecretArn)"
NESTED_FN="$(state_output NestedReaderName)"
[ -n "${SECRET_ARN}" ] && [ -n "${FN_NAME}" ] && [ -n "${NESTED_ARN}" ] && [ -n "${NESTED_FN}" ] || { echo "FAIL: stack outputs missing" >&2; exit 1; }
PRE_PW="$(secret_password)"
expect_eq "v1 password length" "${#PRE_PW}" "20"
expect_eq "v1 function PW equals the secret's password" \
  "$([ "$(function_pw)" = "${PRE_PW}" ] && echo yes || echo no)" "yes"

echo "==> Phase 2: deploy v2 (GenerateSecretString changed, failing queue last) -- expect FAILURE"
set +e
ROLLBACK_SECRET_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v2.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v2.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the v2 deploy unexpectedly SUCCEEDED (the failing queue did not fail)" >&2
  exit 1
fi
echo "    OK: v2 deploy failed (rc=${DEPLOY_RC})"
if grep -qF -- "${PRE_PW}" "${LOG_DIR}/deploy-v2.log"; then
  echo "FAIL: the deploy log carries the secret's plaintext" >&2
  exit 1
fi

RB_PW="$(secret_password)"
expect_eq "rolled-back password length" "${#RB_PW}" "20"
if [ "${RB_PW}" = "${PRE_PW}" ]; then
  echo "FAIL: premise not reproduced: the rollback did not regenerate the secret" >&2
  exit 1
fi
echo "    OK: the rollback regenerated the secret"
LIVE_PW="$(function_pw)"
if [ "${LIVE_PW}" = "${PRE_PW}" ]; then
  echo "FAIL: the function holds the password from before the deploy, which the secret no longer serves (go-to-k/cdkd#6591)" >&2
  exit 1
fi
expect_eq "rolled-back function PW equals the secret's current password" \
  "$([ "${LIVE_PW}" = "${RB_PW}" ] && echo yes || echo no)" "yes"
expect_eq "rolled-back function PLAIN" \
  "$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" \
    --query 'Environment.Variables.PLAIN' --output text)" "one"
if aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | grep -qF -- "${RB_PW}"; then
  echo "FAIL: the state record carries the secret's plaintext" >&2
  exit 1
fi
echo "    OK: state carries no plaintext"
if ! gone_probe aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"; then
  echo "FAIL: failing queue ${QUEUE_NAME} exists -- the invalid CreateQueue should have been rejected" >&2
  exit 1
fi
echo "    OK: no failing queue left behind"

echo "==> Phase 2: drift after the rollback (expect none)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${LOG_DIR}/drift.log" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/drift.log" || true
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: cdkd drift after the rollback exited ${DRIFT_RC}" >&2
  exit 1
fi
echo "    OK: no drift after the rollback"

echo "==> Phase 3: deploy v3 (GenerateSecretString changed, the function's own update fails) -- expect FAILURE"
set +e
ROLLBACK_SECRET_FAIL=reader node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v3.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v3.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the v3 deploy unexpectedly SUCCEEDED (the function update did not fail)" >&2
  exit 1
fi
echo "    OK: v3 deploy failed (rc=${DEPLOY_RC})"
if grep -qF -- "${RB_PW}" "${LOG_DIR}/deploy-v3.log"; then
  echo "FAIL: the deploy log carries the secret's plaintext" >&2
  exit 1
fi
RB3_PW="$(secret_password)"
expect_eq "v3 rolled-back password length" "${#RB3_PW}" "20"
if [ "${RB3_PW}" = "${RB_PW}" ]; then
  echo "FAIL: premise not reproduced: the v3 rollback did not regenerate the secret" >&2
  exit 1
fi
echo "    OK: the v3 rollback regenerated the secret"
LIVE3_PW="$(function_pw)"
if [ "${LIVE3_PW}" = "${RB_PW}" ]; then
  echo "FAIL: the failed function holds the password from before the v3 deploy, which the secret no longer serves (go-to-k/cdkd#6597)" >&2
  exit 1
fi
# A 24-character value is the v3 deploy's password, read before AWSCURRENT caught up (go-to-k/cdkd#9805).
expect_eq "rolled-back failed function PW length" "${#LIVE3_PW}" "20"
expect_eq "rolled-back failed function PW equals the secret's current password" \
  "$([ "${LIVE3_PW}" = "${RB3_PW}" ] && echo yes || echo no)" "yes"
expect_eq "rolled-back failed function PLAIN" \
  "$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" \
    --query 'Environment.Variables.PLAIN' --output text)" "one"
if aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | grep -qF -- "${RB3_PW}"; then
  echo "FAIL: the state record carries the secret's plaintext" >&2
  exit 1
fi
echo "    OK: state carries no plaintext"

echo "==> Phase 3: drift after the rollback (expect none)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${LOG_DIR}/drift3.log" 2>&1
DRIFT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/drift3.log" || true
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: cdkd drift after the v3 rollback exited ${DRIFT_RC}" >&2
  exit 1
fi
echo "    OK: no drift after the v3 rollback"

echo "==> Phase 3b: a later deploy that leaves the secret alone fails -- the rollback must not go back to an older password"
set +e
ROLLBACK_SECRET_FAIL=reader-only node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v3b.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v3b.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the v3b deploy unexpectedly SUCCEEDED (the failing queue did not fail)" >&2
  exit 1
fi
if ! grep -qE 'Rollback: Fn[A-Za-z0-9]* restored successfully' "${LOG_DIR}/deploy-v3b.log"; then
  echo "FAIL: premise not reproduced: the rollback did not restore the function" >&2
  exit 1
fi
expect_eq "the secret kept its password" \
  "$([ "$(secret_password)" = "${RB3_PW}" ] && echo yes || echo no)" "yes"
expect_eq "function PW equals the secret's current password after v3b" \
  "$([ "$(function_pw)" = "${RB3_PW}" ] && echo yes || echo no)" "yes"

echo "==> Phase 3c: two kept failed deploys, the newer one changed the secret -- one rollback undoes both"
for MODE in reader-only true; do
  set +e
  ROLLBACK_SECRET_FAIL="${MODE}" node "${LOCAL_DIST}" deploy "${STACK}" --no-rollback \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v3c-${MODE}.log" 2>&1
  DEPLOY_RC=$?
  set -e
  if [ "${DEPLOY_RC}" -eq 0 ]; then
    echo "FAIL: the v3c ${MODE} deploy unexpectedly SUCCEEDED (the failing queue did not fail)" >&2
    exit 1
  fi
done
V3C_PW="$(secret_password)"
expect_eq "v3c forward password length" "${#V3C_PW}" "24"
node "${LOCAL_DIST}" rollback "${STACK}" --force \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG_DIR}/rollback-v3c.log" 2>&1 || {
  echo "FAIL: cdkd rollback of the two kept deploys failed" >&2
  sed 's/^/  /' "${LOG_DIR}/rollback-v3c.log" >&2
  exit 1
}
if [ "$(grep -cE 'Rollback: Fn[A-Za-z0-9]* restored successfully' "${LOG_DIR}/rollback-v3c.log")" -ne 2 ]; then
  echo "FAIL: premise not reproduced: the rollback did not restore the function twice" >&2
  exit 1
fi
RB3C_PW="$(secret_password)"
expect_eq "v3c rolled-back password length" "${#RB3C_PW}" "20"
expect_eq "the v3c rollback regenerated the secret" \
  "$([ "${RB3C_PW}" != "${RB3_PW}" ] && echo yes || echo no)" "yes"
expect_eq "function PW equals the secret's current password after v3c" \
  "$([ "$(function_pw)" = "${RB3C_PW}" ] && echo yes || echo no)" "yes"
expect_eq "rolled-back function PLAIN after v3c" \
  "$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" \
    --query 'Environment.Variables.PLAIN' --output text)" "one"
assert_gone "the journal remains after both deploys were rolled back" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --region "${REGION}" \
  --key "cdkd/${STACK}/${REGION}/rollback-journal.json"

echo "==> Phase 4: deploy v4 (a parameter moves into the secret's reference, failing queue last) -- expect FAILURE"
expect_eq "pre-v4 Hold value" "$(hold_value)" "plain-v1"
set +e
ROLLBACK_SECRET_FAIL=into-ref node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v4.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-v4.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the v4 deploy unexpectedly SUCCEEDED (the failing queue did not fail)" >&2
  exit 1
fi
echo "    OK: v4 deploy failed (rc=${DEPLOY_RC})"
V4_PW="$(hold_secret_password)"
if grep -qF -- "${V4_PW}" "${LOG_DIR}/deploy-v4.log"; then
  echo "FAIL: the deploy log carries the secret's plaintext" >&2
  exit 1
fi
if ! grep -qE 'Rollback: Hold[A-Za-z0-9]* restored successfully' "${LOG_DIR}/deploy-v4.log"; then
  echo "FAIL: premise not reproduced: the rollback did not restore the Hold parameter" >&2
  exit 1
fi
# Check plaintext first, and print only plain-v1 or yes/no below: a regression must not print the
# secret.
if aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | grep -qF -- "${V4_PW}"; then
  echo "FAIL: the state record carries the secret's plaintext" >&2
  exit 1
fi
echo "    OK: state carries no plaintext"
HOLD_LIVE="$(hold_value)"
expect_eq "rolled-back Hold value in AWS is plain-v1" \
  "$([ "${HOLD_LIVE}" = "plain-v1" ] && echo yes || echo no)" "yes"
HOLD_STATE="$(hold_state_value)"
expect_eq "rolled-back Hold value in state is plain-v1 (go-to-k/cdkd#7441)" \
  "$([ "${HOLD_STATE}" = "plain-v1" ] && echo yes || echo no)" "yes"

echo "==> Phase 4: the same change without the failing queue reaches AWS"
ROLLBACK_SECRET_FAIL=into-ref-ok node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v4ok.log" 2>&1
expect_eq "Hold value equals the secret's password after the successful deploy" \
  "$([ "$(hold_value)" = "${V4_PW}" ] && echo yes || echo no)" "yes"
if grep -qF -- "${V4_PW}" "${LOG_DIR}/deploy-v4ok.log"; then
  echo "FAIL: the deploy log carries the secret's plaintext" >&2
  exit 1
fi
if aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | grep -qF -- "${V4_PW}"; then
  echo "FAIL: the state record carries the secret's plaintext" >&2
  exit 1
fi
echo "    OK: state carries no plaintext"

echo "==> Phase 5: a nested stack's secret changes and its reader's own update in the parent fails -- expect FAILURE"
PRE5_PW="$(secret_password "${NESTED_ARN}")"
expect_eq "pre-v5 nested reader PW equals the nested secret's password" \
  "$([ "$(function_pw "${NESTED_FN}")" = "${PRE5_PW}" ] && echo yes || echo no)" "yes"
set +e
ROLLBACK_SECRET_FAIL=nested node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy-v5.log" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the v5 deploy unexpectedly SUCCEEDED (the reader's update did not fail)" >&2
  exit 1
fi
RB5_PW="$(secret_password "${NESTED_ARN}")"
expect_eq "v5 rolled-back nested password length" "${#RB5_PW}" "20"
expect_eq "the v5 rollback regenerated the nested secret" \
  "$([ "${RB5_PW}" != "${PRE5_PW}" ] && echo yes || echo no)" "yes"
if grep -qF -e "${PRE5_PW}" -e "${RB5_PW}" -e "${V4_PW}" "${LOG_DIR}/deploy-v5.log"; then
  echo "FAIL: the deploy log carries the secret's plaintext" >&2
  exit 1
fi
sed 's/^/  /' "${LOG_DIR}/deploy-v5.log"
if ! grep -E 'NestedReader[A-Za-z0-9]* was not restored after a secret' "${LOG_DIR}/deploy-v5.log" \
  | grep -qF "cdkd drift ${STACK} --revert"; then
  echo "FAIL: the rollback did not name the nested secret's reader, which keeps the old password (go-to-k/cdkd#9124)" >&2
  exit 1
fi
expect_eq "premise: the reader still holds the old password" \
  "$([ "$(function_pw "${NESTED_FN}")" = "${PRE5_PW}" ] && echo yes || echo no)" "yes"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG_DIR}/drift-v5.log" 2>&1 || true
if grep -qF -e "${PRE5_PW}" -e "${RB5_PW}" -e "${V4_PW}" "${LOG_DIR}/drift-v5.log"; then
  echo "FAIL: the drift log carries the secret's plaintext" >&2
  exit 1
fi
sed 's/^/  /' "${LOG_DIR}/drift-v5.log"
expect_eq "nested reader PW equals the nested secret's current password" \
  "$([ "$(function_pw "${NESTED_FN}")" = "${RB5_PW}" ] && echo yes || echo no)" "yes"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "function ${FN_NAME} still exists after destroy" \
  aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
echo "    OK: function gone"
assert_gone "function ${NESTED_FN} still exists after destroy" \
  aws lambda get-function --function-name "${NESTED_FN}" --region "${REGION}"
# One read: a deleted secret can answer with DeletedDate set, and a moment later not at all.
if NESTED_DELETED="$(aws secretsmanager describe-secret --secret-id "${NESTED_ARN}" --region "${REGION}" \
    --query 'DeletedDate' --output text 2>&1)"; then
  [ "${NESTED_DELETED}" != "None" ] || { echo "FAIL: the nested secret is still ACTIVE after destroy" >&2; exit 1; }
else
  grep -qi 'ResourceNotFoundException' <<<"${NESTED_DELETED}" || {
    echo "FAIL: describe-secret of the nested secret undetermined: ${NESTED_DELETED}" >&2
    exit 1
  }
fi
echo "    OK: nested reader and secret gone"
assert_gone "parameter ${HOLD_PARAM} still exists after destroy" \
  aws ssm get-parameter --name "${HOLD_PARAM}" --region "${REGION}"
echo "    OK: parameter gone"
# A deleted secret can still answer describe-secret with DeletedDate set; only one without
# DeletedDate is a leak.
if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" --region "${REGION}"; then
  SECRET_DELETED_DATE="GONE"
elif ! SECRET_DELETED_DATE=$(aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" \
    --region "${REGION}" --query 'DeletedDate' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${SECRET_DELETED_DATE}" \
    && SECRET_DELETED_DATE="GONE" \
    || { echo "FAIL: describe-secret requery undetermined: ${SECRET_DELETED_DATE}" >&2; exit 1; }
fi
if [ "${SECRET_DELETED_DATE}" = "GONE" ]; then
  echo "    OK: secret is gone"
elif [ -n "${SECRET_DELETED_DATE}" ] && [ "${SECRET_DELETED_DATE}" != "None" ]; then
  echo "    OK: secret is deleted (DeletedDate=${SECRET_DELETED_DATE})"
else
  echo "FAIL: the secret is still ACTIVE after destroy (no DeletedDate set)" >&2
  exit 1
fi
if gone_probe aws secretsmanager describe-secret --secret-id CdkdRollbackRegeneratedSecret-hold --region "${REGION}"; then
  HOLD_DELETED_DATE="GONE"
elif ! HOLD_DELETED_DATE=$(aws secretsmanager describe-secret --secret-id CdkdRollbackRegeneratedSecret-hold \
    --region "${REGION}" --query 'DeletedDate' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${HOLD_DELETED_DATE}" \
    && HOLD_DELETED_DATE="GONE" \
    || { echo "FAIL: Hold describe-secret requery undetermined: ${HOLD_DELETED_DATE}" >&2; exit 1; }
fi
if [ "${HOLD_DELETED_DATE}" = "GONE" ]; then
  echo "    OK: Hold secret is gone"
elif [ -n "${HOLD_DELETED_DATE}" ] && [ "${HOLD_DELETED_DATE}" != "None" ]; then
  echo "    OK: Hold secret is deleted (DeletedDate=${HOLD_DELETED_DATE})"
else
  echo "FAIL: the Hold secret is still ACTIVE after destroy (no DeletedDate set)" >&2
  exit 1
fi
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rollback-regenerated-secret state teardown"

echo ""
echo "==> rollback-regenerated-secret test passed"
