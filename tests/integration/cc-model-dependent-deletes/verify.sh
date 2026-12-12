#!/usr/bin/env bash
# verify.sh — go-to-k/cdkd#8172: cdkd deletes Cloud Control types whose delete
# handler needs the previous model, ending where CloudFormation's delete does.
#   Setup    this script creates the hook's execution role and activates the
#            AWS Guard hook under a fixture alias (out of band: the stack's own
#            TypeActivation create is flaky, go-to-k/cdkd#8179, not under test).
#   Phase 1  deploy: ENABLED hook type configuration, a user with a virtual MFA
#            device assigned.
#   Phase 2  CDKD_TEST_UPDATE=true removes the configuration and the device:
#            the configuration stays with HookInvocationStatus DISABLED (what
#            CloudFormation's delete leaves), the device is deactivated + gone.
#   Phase 3  re-add both, then destroy: the configuration DISABLED again, the
#            device and user gone, state gone; then this script deactivates
#            the hook and deletes the role.
# Pre-fix, both deletes failed (`Cannot invoke "String.length()"` / `MFA
# VirtualDevice in use. Must deactivate first (409)`), so phases 2 and 3 fail.

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------
cd "$(dirname "$0")"

STACK="CdkdCcModelDependentDeletesExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ROLE="${STACK}-hookrole"
USER_NAME="${STACK}-user"
MFA_NAME="${STACK}-mfa"
HOOK_ALIAS="Cdkd::Integ8172::GuardHook"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
PARTITION="$(aws sts get-caller-identity --query Arn --output text | cut -d: -f2)"
TYPE_ARN="arn:${PARTITION}:cloudformation:${REGION}:${ACCOUNT}:type/hook/Cdkd-Integ8172-GuardHook"
GUARD_HOOK_ARN="arn:${PARTITION}:cloudformation:${REGION}::type/hook/aws-hooks/AWS-Hooks-GuardHook"
SERIAL="arn:${PARTITION}:iam::${ACCOUNT}:mfa/${MFA_NAME}"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws iam deactivate-mfa-device --user-name "${USER_NAME}" --serial-number "${SERIAL}" >/dev/null 2>&1 || true
  aws iam delete-virtual-mfa-device --serial-number "${SERIAL}" >/dev/null 2>&1 || true
  aws iam delete-user --user-name "${USER_NAME}" >/dev/null 2>&1 || true
  aws cloudformation deactivate-type --arn "${TYPE_ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

hook_status() {
  aws cloudformation batch-describe-type-configurations --region "${REGION}" \
    --type-configuration-identifiers "TypeArn=${TYPE_ARN}" \
    --query 'TypeConfigurations[0].Configuration' --output text |
    jq -r '.CloudFormationConfiguration.HookConfiguration.HookInvocationStatus'
}
mfa_of_user() {
  aws iam list-mfa-devices --user-name "${USER_NAME}" --query 'MFADevices[].SerialNumber' --output text
}
deploy() { # usage: deploy <phase label> [env assignments...]
  local label="$1"
  shift
  echo "==> Deploy (${label})"
  env -u CDKD_TEST_UPDATE "$@" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
# By NAME: a by-ARN DescribeType keeps answering a deactivated type
# (DeprecatedStatus DEPRECATED) for minutes; by name it is
# TypeNotFoundException at once (measured, #8172).
hook_by_name() {
  aws cloudformation describe-type --type HOOK --type-name "${HOOK_ALIAS}" --region "${REGION}"
}

echo "==> Setup: execution role and hook activation (out of band, #8179)"
aws iam create-role --role-name "${ROLE}" --assume-role-policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":["hooks.cloudformation.amazonaws.com","resources.cloudformation.amazonaws.com"]},"Action":"sts:AssumeRole"}]}' >/dev/null
ROLE_ARN="arn:${PARTITION}:iam::${ACCOUNT}:role/${ROLE}"
ACTIVATED=""
for _ in $(seq 1 12); do # a new role takes seconds to be assumable
  if aws cloudformation activate-type --type HOOK --public-type-arn "${GUARD_HOOK_ARN}" \
    --type-name-alias "${HOOK_ALIAS}" --execution-role-arn "${ROLE_ARN}" --no-auto-update \
    --region "${REGION}" >/dev/null; then
    ACTIVATED=1
    break
  fi
  sleep 10
done
[ -n "${ACTIVATED}" ] || { echo "FAIL: could not activate ${HOOK_ALIAS}" >&2; exit 1; }
hook_by_name >/dev/null || { echo "FAIL: the by-name DescribeType cannot see the activated hook ${HOOK_ALIAS}" >&2; exit 1; }
echo "    OK: ${HOOK_ALIAS} activated"

deploy "phase 1"
[ "$(hook_status)" = "ENABLED" ] || { echo "FAIL: hook configuration is not ENABLED after deploy" >&2; exit 1; }
[ "$(mfa_of_user)" = "${SERIAL}" ] || { echo "FAIL: ${MFA_NAME} is not assigned to ${USER_NAME} after deploy" >&2; exit 1; }
echo "    OK: hook configuration ENABLED, MFA device assigned to ${USER_NAME}"

deploy "phase 2: remove the configuration and the device" CDKD_TEST_UPDATE=true
STATUS="$(hook_status)"
if [ "${STATUS}" != "DISABLED" ]; then
  echo "FAIL: after removing the hook configuration its HookInvocationStatus is '${STATUS}', expected DISABLED (CloudFormation's delete end state)" >&2
  exit 1
fi
echo "    OK: removed hook configuration left DISABLED, as CloudFormation's delete leaves it"
[ -z "$(mfa_of_user)" ] || { echo "FAIL: ${USER_NAME} still has an MFA device after the device was removed" >&2; exit 1; }
assert_gone "MFA device ${SERIAL} still exists after its removal" aws iam list-mfa-device-tags --serial-number "${SERIAL}"
echo "    OK: MFA device deactivated and deleted"
aws iam get-user --user-name "${USER_NAME}" >/dev/null || { echo "FAIL: ${USER_NAME} was removed with the device" >&2; exit 1; }

deploy "phase 3: re-add both"
[ "$(hook_status)" = "ENABLED" ] || { echo "FAIL: hook configuration is not ENABLED after re-adding it" >&2; exit 1; }
[ "$(mfa_of_user)" = "${SERIAL}" ] || { echo "FAIL: ${MFA_NAME} is not assigned after re-adding it" >&2; exit 1; }

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

STATUS="$(hook_status)"
if [ "${STATUS}" != "DISABLED" ]; then
  echo "FAIL: after destroy the hook configuration's HookInvocationStatus is '${STATUS}', expected DISABLED (CloudFormation's delete end state)" >&2
  exit 1
fi
echo "    OK: destroy left the hook configuration DISABLED"
assert_gone "MFA device ${SERIAL} still exists after destroy" aws iam list-mfa-device-tags --serial-number "${SERIAL}"
assert_gone "user ${USER_NAME} still exists after destroy" aws iam get-user --user-name "${USER_NAME}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: device, user and state gone"

echo "==> Teardown: deactivate the hook and delete its role"
hook_by_name >/dev/null || { echo "FAIL: ${HOOK_ALIAS} is no longer activated before this script deactivates it" >&2; exit 1; }
aws cloudformation deactivate-type --arn "${TYPE_ARN}" --region "${REGION}"
aws iam delete-role --role-name "${ROLE}"
assert_gone "hook type ${HOOK_ALIAS} still activated after deactivation" aws cloudformation describe-type --type HOOK --type-name "${HOOK_ALIAS}" --region "${REGION}"
assert_gone "role ${ROLE} still exists" aws iam get-role --role-name "${ROLE}"
echo ""
echo "[verify] PASS — cc-model-dependent-deletes: hook type configuration and in-use MFA device deleted as CloudFormation deletes them (#8172)"
