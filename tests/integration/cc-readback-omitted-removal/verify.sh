#!/usr/bin/env bash
# verify.sh — cdkd refusal of removing a property Cloud Control never reads
# back (go-to-k/cdkd#8171).
# Deploys an IAM user and a tagged virtual MFA device (Cloud Control; its read
# model holds no Tags), then removes the Tags: `cdkd diff` must block and
# `cdkd deploy` must refuse before any AWS call, with IAM keeping the tag.
# Before the fix the deploy exited 0, the record dropped Tags and IAM kept the
# tag. Then the tag's value changes (issue #8181): before that fix Cloud
# Control refused it with `required key [Users] not found` (its read model
# omits the declared, unchanged Users); now cdkd re-sends it with Users and the
# handler fails with IAM's 403, as CloudFormation fails every Tags change of the
# type. Destroys clean: the device's delete deactivates it first (issue #8172,
# fixed by PR #8177).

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

STACK="CdkdCcReadbackOmittedRemovalExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
ROM_SUFFIX="r$(date +%s | tail -c 9)"
export ROM_SUFFIX
MFA_NAME="cdkd-rom-mfa-${ROM_SUFFIX}"
USER_NAME="cdkd-rom-user-${ROM_SUFFIX}"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # Only this fixture's own names (`cdkd-rom-` prefix), an earlier interrupted run's included.
  for sn in $(aws iam list-virtual-mfa-devices \
    --query "VirtualMFADevices[?contains(SerialNumber, ':mfa/cdkd-rom-mfa-')].SerialNumber" --output text 2>/dev/null); do
    u=$(aws iam list-virtual-mfa-devices --query "VirtualMFADevices[?SerialNumber=='${sn}'].User.UserName" --output text 2>/dev/null)
    [ -n "${u}" ] && [ "${u}" != "None" ] && aws iam deactivate-mfa-device --user-name "${u}" --serial-number "${sn}" >/dev/null 2>&1
    aws iam delete-virtual-mfa-device --serial-number "${sn}" >/dev/null 2>&1
  done
  for u in $(aws iam list-users --query "Users[?starts_with(UserName, 'cdkd-rom-user-')].UserName" --output text 2>/dev/null); do
    aws iam delete-user --user-name "${u}" >/dev/null 2>&1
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

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
SERIAL="arn:aws:iam::${ACCOUNT}:mfa/${MFA_NAME}"
# Rows, never `--query 'length(...)'` (per page).
tag_rows() {
  aws iam list-mfa-device-tags --serial-number "${SERIAL}" \
    --query "Tags[?Key=='cdkd-integ'].Value" --output text | wc -w | tr -d ' '
}

echo "==> Deploy (phase 1: a tagged virtual MFA device)"
ROM_PHASE=1 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
N=$(tag_rows)
[ "${N}" = "1" ] || { echo "FAIL: phase 1: the device carries ${N} 'cdkd-integ' tags, expected 1" >&2; exit 1; }
echo "    OK: ${MFA_NAME} deployed and tagged"

echo "==> Diff (phase 2: Tags removed) — must block"
set +e
DIFF_OUT=$(ROM_PHASE=2 node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
set -e
echo "${DIFF_OUT}"
for NEEDLE in '(AWS::IAM::VirtualMFADevice): Tags is removed from the template' \
              'cdkd deploy refuses this removal before any AWS call'; do
  grep -qF "${NEEDLE}" <<<"${DIFF_OUT}" || { echo "FAIL: #8171: cdkd diff does not block with '${NEEDLE}'" >&2; exit 1; }
done
echo "    OK: diff blocks the removal"

echo "==> Deploy (phase 2: Tags removed) — must refuse before any AWS call"
set +e
OUT=$(ROM_PHASE=2 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
RC=$?
set -e
echo "${OUT}"
if [ "${RC}" = "0" ]; then
  echo "FAIL: #8171: removing Tags deployed (rc=0) though IAM keeps them" >&2
  exit 1
fi
for NEEDLE in 'a Cloud Control property removal cannot be applied' \
              '(AWS::IAM::VirtualMFADevice): Tags is removed from the template' \
              'CloudFormation fails every Tags change of a virtual MFA device' \
              'No resource was changed'; do
  grep -qF "${NEEDLE}" <<<"${OUT}" || { echo "FAIL: #8171: the refusal does not carry '${NEEDLE}' (rc=${RC})" >&2; exit 1; }
done
N=$(tag_rows)
[ "${N}" = "1" ] || { echo "FAIL: phase 2: the device carries ${N} 'cdkd-integ' tags after the refusal, expected 1" >&2; exit 1; }
echo "    OK: refused, tag kept"

echo "==> Deploy (phase 3: the tag's value changed) — fails at IAM, as under CloudFormation"
set +e
OUT=$(ROM_PHASE=3 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback 2>&1)
RC=$?
set -e
echo "${OUT}"
if grep -qF 'required key [Users] not found' <<<"${OUT}"; then
  echo "FAIL: #8181: Cloud Control was sent the Tags change without the declared, unchanged Users" >&2
  exit 1
fi
if [ "${RC}" = "0" ]; then
  # Exit 0 must mean the change reached IAM, never an update that was skipped.
  V=$(aws iam list-mfa-device-tags --serial-number "${SERIAL}" \
    --query "Tags[?Key=='cdkd-integ'].Value" --output text)
  [ "${V}" = "issue-8181" ] || {
    echo "FAIL: #8181: the Tags change exited 0 but IAM holds cdkd-integ='${V}', expected issue-8181" >&2
    exit 1
  }
  echo "NOTE: #8181: the Tags change deployed (rc=0) and IAM holds it; CloudFormation fails it with IAM 403"
else
  grep -qF 'The security token included in the request is invalid' <<<"${OUT}" || {
    echo "FAIL: #8181: the Tags change failed (rc=${RC}) without IAM's 403 from the handler" >&2
    exit 1
  }
fi
echo "    OK: the Tags change reached the handler with Users (rc=${RC})"

echo "==> Destroy"
ROM_PHASE=1 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
if [ -n "$(aws iam list-virtual-mfa-devices --query "VirtualMFADevices[?SerialNumber=='${SERIAL}'].SerialNumber" --output text)" ]; then
  echo "FAIL: ${MFA_NAME} still exists after destroy" >&2; exit 1
fi
assert_gone "${USER_NAME} still exists after destroy" aws iam get-user --user-name "${USER_NAME}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state remains after destroy" >&2
  exit 1
fi
echo "    OK: device, user and state gone"
trap - EXIT INT TERM
cleanup
# AFTER cleanup: its `aws s3 rm` of each key writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-readback-omitted-removal state teardown"
echo ""
echo "==> cc-readback-omitted-removal test passed"
