#!/usr/bin/env bash

set -euo pipefail

# Only a not-found error means gone; the `aws` guard stops a shell "command not found" from
# matching it.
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

STACK="CdkdEfsImmutableReplacementExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TAG_NAME="${STACK}-fs"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

fs_id_by_tag() {
  aws efs describe-file-systems --region "${REGION}" \
    --query "FileSystems[?Tags[?Key=='Name'&&Value=='${TAG_NAME}']].FileSystemId | [0]" \
    --output text 2>/dev/null
}
fs_mode_by_id() {
  aws efs describe-file-systems --region "${REGION}" --file-system-id "$1" \
    --query 'FileSystems[0].PerformanceMode' --output text 2>/dev/null
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for fsid in $(aws efs describe-file-systems --region "${REGION}" \
      --query "FileSystems[?Tags[?Key=='Name'&&Value=='${TAG_NAME}']].FileSystemId" --output text 2>/dev/null); do
    aws efs delete-file-system --file-system-id "${fsid}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy EFS PerformanceMode=maxIO"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FS_ID_P1="$(fs_id_by_tag)"
if [ -z "${FS_ID_P1}" ] || [ "${FS_ID_P1}" = "None" ]; then
  echo "FAIL: no EFS filesystem found after Phase 1" >&2; exit 1
fi
MODE_P1="$(fs_mode_by_id "${FS_ID_P1}")"
if [ "${MODE_P1}" != "maxIO" ]; then
  echo "FAIL: expected PerformanceMode=maxIO, got ${MODE_P1}" >&2; exit 1
fi
echo "    created ${FS_ID_P1} (PerformanceMode=maxIO)"

echo "==> Phase 2: cdkd diff (maxIO -> generalPurpose) must report a replacement"
DIFF_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 || true)"
echo "${DIFF_OUT}" | grep -iE "replace" >/dev/null || {
  echo "FAIL: diff did not report a replacement for the createOnly PerformanceMode change" >&2
  echo "----- diff output -----" >&2; echo "${DIFF_OUT}" >&2
  exit 1
}
echo "    diff reports replacement (createOnly fallback working)"

echo "==> Phase 3: deploy without --force-stateful-recreation must be blocked"
set +e
BLOCK_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
BLOCK_RC=$?
set -e
if [ "${BLOCK_RC}" -eq 0 ]; then
  echo "FAIL: deploy SUCCEEDED without --force-stateful-recreation (stateful guard did not fire)" >&2
  exit 1
fi
echo "${BLOCK_OUT}" | grep -iE "force-stateful-recreation|stateful" >/dev/null || {
  echo "FAIL: deploy failed but not with the stateful-replace guard message" >&2
  echo "----- output -----" >&2; echo "${BLOCK_OUT}" >&2
  exit 1
}
if echo "${BLOCK_OUT}" | grep -F -- '--revert-failed' >/dev/null; then
  echo "FAIL: the pre-flight stateful refusal advised --revert-failed (#6118)" >&2
  echo "----- output -----" >&2; echo "${BLOCK_OUT}" >&2
  exit 1
fi
FS_ID_BLOCK="$(fs_id_by_tag)"
if [ "${FS_ID_BLOCK}" != "${FS_ID_P1}" ]; then
  echo "FAIL: filesystem changed (${FS_ID_P1} -> ${FS_ID_BLOCK}) despite the block" >&2; exit 1
fi
if [ "$(fs_mode_by_id "${FS_ID_P1}")" != "maxIO" ]; then
  echo "FAIL: PerformanceMode changed despite the block" >&2; exit 1
fi
echo "    blocked as expected; filesystem unchanged (${FS_ID_P1}, still maxIO)"

echo "==> Phase 4: deploy --force-stateful-recreation performs DELETE+CREATE"
P4_LOG="$(mktemp)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes \
  2>&1 | tee "${P4_LOG}"
# Sentinel: proves the log was captured, so the absence check for the revert note is not vacuous.
grep -qiE 'replac' "${P4_LOG}" || {
  echo "FAIL: Phase 4 log lacks the replacement line (sentinel); log capture broken?" >&2; exit 1
}
if grep -F -- '--revert-failed' "${P4_LOG}" >/dev/null; then
  echo "FAIL: Phase 4 deploy advised --revert-failed for Phase 3's refused op (#6118)" >&2; exit 1
fi
rm -f "${P4_LOG}"

FS_ID_P4="$(fs_id_by_tag)"
if [ -z "${FS_ID_P4}" ] || [ "${FS_ID_P4}" = "None" ]; then
  echo "FAIL: no EFS filesystem after Phase 4" >&2; exit 1
fi
if [ "${FS_ID_P4}" = "${FS_ID_P1}" ]; then
  echo "FAIL: filesystem was NOT replaced (same id ${FS_ID_P1})" >&2; exit 1
fi
if [ "$(fs_mode_by_id "${FS_ID_P4}")" != "generalPurpose" ]; then
  echo "FAIL: replacement filesystem is not generalPurpose" >&2; exit 1
fi
assert_gone "old filesystem ${FS_ID_P1} still exists after replacement" aws efs describe-file-systems --region "${REGION}" --file-system-id "${FS_ID_P1}"
echo "    replaced: ${FS_ID_P1} -> ${FS_ID_P4} (generalPurpose), old gone"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

if [ -n "$(fs_id_by_tag)" ] && [ "$(fs_id_by_tag)" != "None" ]; then
  echo "FAIL: filesystem still present after destroy" >&2; exit 1
fi
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    filesystem deleted, cdkd state removed"

echo "[verify] PASS — createOnly replacement detection + stateful guard + forced replacement + destroy, all phases passed"
