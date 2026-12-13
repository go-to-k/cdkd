#!/usr/bin/env bash
# verify.sh — cdkd sends back a declared property an update cleared as a side
# effect (go-to-k/cdkd#8175).
# Deploys a SELF_MANAGED stack set (no instances) with a Description and
# ManagedExecution { Active: true }, then removes ManagedExecution with the
# Description unchanged. AWS clears the Description on that update (its handler
# calls UpdateStackSet without it, under CloudFormation too). Before the fix
# cdkd recorded the Description as applied, so it stayed empty for good and
# `cdkd drift` reported nothing; now the update's read-back proves the loss
# and cdkd sends the template's value once more.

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
. ../s3-versions.sh

STACK="CdkdCcClearedSiblingResendExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
CSR_SUFFIX="r$(date +%s | tail -c 9)"
export CSR_SUFFIX
SS_NAME="cdkd-csr-ss-${CSR_SUFFIX}"
DESC="cdkd integ stack set description (#8175)"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # Only this fixture's own names (`cdkd-csr-` prefix), an earlier interrupted run's included.
  for ss in $(aws cloudformation list-stack-sets --status ACTIVE --region "${REGION}" \
    --query "Summaries[?starts_with(StackSetName, 'cdkd-csr-ss-')].StackSetName" --output text 2>/dev/null); do
    aws cloudformation delete-stack-set --stack-set-name "${ss}" --region "${REGION}" >/dev/null 2>&1
  done
  for r in $(aws iam list-roles --query "Roles[?starts_with(RoleName, 'cdkd-csr-')].RoleName" --output text 2>/dev/null); do
    for p in $(aws iam list-role-policies --role-name "${r}" --query 'PolicyNames' --output text 2>/dev/null); do
      aws iam delete-role-policy --role-name "${r}" --policy-name "${p}" >/dev/null 2>&1
    done
    for a in $(aws iam list-attached-role-policies --role-name "${r}" --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
      aws iam detach-role-policy --role-name "${r}" --policy-arn "${a}" >/dev/null 2>&1
    done
    aws iam delete-role --role-name "${r}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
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

ss_field() { # usage: ss_field <JMESPath under StackSet>
  aws cloudformation describe-stack-set --stack-set-name "${SS_NAME}" --region "${REGION}" \
    --query "StackSet.$1" --output text
}

echo "==> Deploy (phase 1: Description + ManagedExecution active)"
CSR_PHASE=1 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
D=$(ss_field Description)
[ "${D}" = "${DESC}" ] || { echo "FAIL: phase 1: Description is '${D}', expected '${DESC}'" >&2; exit 1; }
M=$(ss_field ManagedExecution.Active)
[ "${M}" = "True" ] || { echo "FAIL: phase 1: ManagedExecution.Active is '${M}', expected True" >&2; exit 1; }
echo "    OK: ${SS_NAME} deployed with its Description and ManagedExecution active"

echo "==> Deploy (phase 2: ManagedExecution removed, Description unchanged)"
OUT=$(CSR_PHASE=2 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
echo "${OUT}"
M=$(ss_field ManagedExecution.Active)
[ "${M}" = "False" ] || { echo "FAIL: phase 2: ManagedExecution.Active is '${M}', expected False" >&2; exit 1; }
D=$(ss_field Description)
[ "${D}" = "${DESC}" ] || {
  echo "FAIL: #8175: the ManagedExecution removal left Description '${D}' in AWS, expected '${DESC}' (AWS cleared it and cdkd did not send it back)" >&2
  exit 1
}
if grep -qF '[cc-cleared-sibling]' <<<"${OUT}"; then
  grep -qF 'sent the template' <<<"${OUT}" || { echo "FAIL: #8175: the cleared-sibling report does not say the value was sent back" >&2; exit 1; }
else
  echo "NOTE: #8175: AWS kept the Description on this update (no cleared-sibling report); the measured clear did not occur"
fi
echo "    OK: Description held after the ManagedExecution removal"

echo "==> Drift — the record and AWS agree"
set +e
DRIFT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
DRIFT_RC=$?
set -e
echo "${DRIFT_OUT}"
[ "${DRIFT_RC}" = "0" ] || { echo "FAIL: drift exited ${DRIFT_RC} after the phase 2 deploy" >&2; exit 1; }

echo "==> Destroy"
CSR_PHASE=2 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "${SS_NAME} still exists after destroy" aws cloudformation describe-stack-set --stack-set-name "${SS_NAME}" --region "${REGION}"
assert_gone "cdkd-csr-admin-${CSR_SUFFIX} still exists after destroy" aws iam get-role --role-name "cdkd-csr-admin-${CSR_SUFFIX}"
assert_gone "cdkd-csr-exec-${CSR_SUFFIX} still exists after destroy" aws iam get-role --role-name "cdkd-csr-exec-${CSR_SUFFIX}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state remains after destroy" >&2
  exit 1
fi
echo "    OK: stack set, roles and state gone"
trap - EXIT INT TERM
cleanup
# AFTER cleanup: its `aws s3 rm` of each key writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-cleared-sibling-resend state teardown"
echo ""
echo "[verify] PASS — cc-cleared-sibling-resend"
