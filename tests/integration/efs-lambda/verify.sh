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

STACK="EfsLambdaStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
OUTPUTS="$(mktemp -t cdkd-efs-lambda-outputs.XXXXXX)"
DESTROY_LOG="$(mktemp -t cdkd-efs-lambda-destroy.XXXXXX)"

# Must match the lines cdkd's Lambda delete logs for the pre-delete VPC detach.
DETACH_FAILED_LINE="Pre-delete VPC detach failed for"
DETACH_DONE_LINE="Detached VPC config from Lambda"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ] &&
    ! node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    local probe
    if probe="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1)" ||
      ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${probe}"; then
      echo "    state destroy failed: destroy ${STACK} with a fixed cdkd (s3://${STATE_BUCKET:-}/${STATE_KEY})" >&2
    fi
  fi
  rm -f "${OUTPUTS}" "${DESTROY_LOG}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Phase 1: deploy a VPC Lambda that mounts an EFS access point"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --outputs-file "${OUTPUTS}"
FN="$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(o[process.argv[2]].FunctionName)' "${OUTPUTS}" "${STACK}")"
VPC_ID="$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(o[process.argv[2]].VpcId)' "${OUTPUTS}" "${STACK}")"
FS_ID="$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(o[process.argv[2]].FileSystemId)' "${OUTPUTS}" "${STACK}")"
# A function still Pending from its create refuses the detach for that reason instead; wait it out.
STATE=""
for _ in $(seq 1 60); do
  STATE="$(aws lambda get-function-configuration --function-name "${FN}" --region "${REGION}" \
    --query 'State' --output text)"
  [ "${STATE}" = "Active" ] && break
  sleep 10
done
if [ "${STATE}" != "Active" ]; then
  echo "FAIL: ${FN} did not become Active within 10 minutes (State=${STATE})" >&2; exit 1
fi
MOUNTS="$(aws lambda get-function-configuration --function-name "${FN}" --region "${REGION}" \
  --query 'length(FileSystemConfigs || `[]`)' --output text)"
if [ "${MOUNTS}" != "1" ]; then
  echo "FAIL: expected 1 EFS mount on ${FN}, got '${MOUNTS}'" >&2; exit 1
fi
aws lambda invoke --function-name "${FN}" --region "${REGION}" "${OUTPUTS}.invoke" >/dev/null
if grep -q '"errorMessage"' "${OUTPUTS}.invoke"; then
  echo "FAIL: ${FN} could not read its EFS mount: $(cat "${OUTPUTS}.invoke")" >&2; rm -f "${OUTPUTS}.invoke"; exit 1
fi
rm -f "${OUTPUTS}.invoke"
echo "    ${FN} mounts ${FS_ID} in ${VPC_ID}"

echo "==> Phase 2: destroy; the pre-delete VPC detach must be accepted (#9193)"
if ! node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose 2>&1 | tee "${DESTROY_LOG}"; then
  echo "FAIL: destroy failed" >&2; exit 1
fi
if grep -qF "${DETACH_FAILED_LINE}" "${DESTROY_LOG}"; then
  echo "FAIL: Lambda refused the pre-delete VPC detach of ${FN} (#9193): $(grep -F "${DETACH_FAILED_LINE}" "${DESTROY_LOG}")" >&2; exit 1
fi
if ! grep -qF "${DETACH_DONE_LINE}" "${DESTROY_LOG}"; then
  echo "FAIL: neither '${DETACH_DONE_LINE}' nor '${DETACH_FAILED_LINE}' in the --verbose destroy log — the wording drifted, so this run proves nothing for #9193" >&2
  exit 1
fi
echo "    pre-delete VPC detach accepted"

assert_gone "function ${FN} still exists after destroy" aws lambda get-function --function-name "${FN}" --region "${REGION}"
assert_gone "file system ${FS_ID} still exists after destroy" aws efs describe-file-systems --file-system-id "${FS_ID}" --region "${REGION}"
assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    function, file system, VPC and state removed"

echo "[verify] PASS — a VPC Lambda with an EFS mount is detached before its delete (#9193)"
