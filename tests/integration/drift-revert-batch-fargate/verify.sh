#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#7239.
#
# A CDK-default Fargate `batch.FargateComputeEnvironment` (Cloud Control
# routed). Its template declares the write-only `ReplaceComputeEnvironment:
# false` and `UpdatePolicy: {}`. A deploy leaves both out on a Fargate
# environment (#6822), while `cdkd drift --revert -y` re-sent them, and Batch
# refused every revert:
#   The following parameters can't be updated for Fargate compute environment:
#   ... updatePolicy ...
#
# Phases:
#   1. Deploy (maxvCpus 8). Premise: the environment is Cloud Control
#      provisioned and FARGATE.
#   2. CDKD_TEST_UPDATE=true deploys maxvCpus 4, in place.
#   3. `cdkd drift` exits 0.
#   4. Out of band: maxvCpus 6.
#   5. `cdkd drift` exits 1 and names the environment.
#   6. `cdkd drift --revert -y` exits 0, keeps the environment, and its plan
#      names neither ReplaceComputeEnvironment nor UpdatePolicy; live maxvCpus 4.
#   7. `cdkd drift` exits 0 again.
#   8. Destroy + gone-probes.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

STACK="CdkdDriftRevertBatchFargateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CE_ID="Environment78414C64"
# The phases set the mode; an inherited value would deploy the update early.
unset CDKD_TEST_UPDATE
DRIFT_LOG=""
REVERT_DIR=""

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}"
  rm -f "${REVERT_DIR:-/nonexistent}"/revert-ids-* 2>/dev/null
  rmdir "${REVERT_DIR:-/nonexistent}" 2>/dev/null
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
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
# Created AFTER the pre-run cleanup above, which removes it (go-to-k/cdkd#6639).
REVERT_DIR="$(mktemp -d)"

run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}
# Batch applies an update asynchronously: wait for VALID before reading it.
wait_valid() { # usage: wait_valid <phase label>
  local status=""
  for _ in $(seq 1 30); do
    status="$(aws batch describe-compute-environments --compute-environments "${CE_ARN}" \
      --region "${REGION}" --query 'computeEnvironments[0].status' --output text)" || return 1
    [ "${status}" = "VALID" ] && return 0
    sleep 5
  done
  echo "FAIL: $1: compute environment status '${status}', want VALID" >&2
  exit 1
}
expect_maxv() { # usage: expect_maxv <want> <phase label>
  local got
  wait_valid "$2" || return 1
  got="$(aws batch describe-compute-environments --compute-environments "${CE_ARN}" \
    --region "${REGION}" --query 'computeEnvironments[0].computeResources.maxvCpus' --output text)" || return 1
  if [ "${got}" != "$1" ]; then
    echo "FAIL: $2: live maxvCpus ${got}, want $1" >&2
    exit 1
  fi
  echo "    ok: $2: live maxvCpus ${got}"
}

echo "==> Phase 1: deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
CE_ARN="$(jq -r --arg id "${CE_ID}" '.resources[$id].physicalId // empty' <<<"${STATE_JSON}")"
VPC_ID="$(jq -r '[.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId][0] // empty' <<<"${STATE_JSON}")"
if [ -z "${CE_ARN}" ] || [ -z "${VPC_ID}" ]; then
  echo "FAIL: Phase 1: the state lacks the ${CE_ID} or VPC record" >&2
  exit 1
fi
# Premise: Cloud Control provisioned and FARGATE, and the template declares
# both write-only keys. Without all three this run proves nothing.
if [ "$(jq -r --arg id "${CE_ID}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "cc-api" ]; then
  echo "FAIL: premise: the compute environment record is not Cloud Control provisioned" >&2
  exit 1
fi
if [ "$(jq -r --arg id "${CE_ID}" '.resources[$id].properties.ComputeResources.Type // empty' <<<"${STATE_JSON}")" != "FARGATE" ]; then
  echo "FAIL: premise: the compute environment is not FARGATE" >&2
  exit 1
fi
if [ "$(jq -r --arg id "${CE_ID}" '.resources[$id].properties | has("ReplaceComputeEnvironment") and has("UpdatePolicy")' <<<"${STATE_JSON}")" != "true" ]; then
  echo "FAIL: premise: the template no longer declares ReplaceComputeEnvironment and UpdatePolicy" >&2
  exit 1
fi
expect_maxv 8 "Phase 1"

echo "==> Phase 2: deploy maxvCpus 4 in place"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
if [ "$(jq -r --arg id "${CE_ID}" '.resources[$id].physicalId // empty' <<<"${STATE_JSON}")" != "${CE_ARN}" ]; then
  echo "FAIL: Phase 2: the maxvCpus update replaced the compute environment" >&2
  exit 1
fi
expect_maxv 4 "Phase 2"

echo "==> Phase 3: cdkd drift reports no drift"
run_drift
expect_drift_rc 0 "Phase 3"

echo "==> Phase 4: change maxvCpus out of band"
aws batch update-compute-environment --compute-environment "${CE_ARN}" --region "${REGION}" \
  --compute-resources maxvCpus=6 >/dev/null
expect_maxv 6 "Phase 4"

echo "==> Phase 5: cdkd drift reports the environment"
run_drift
expect_drift_rc 1 "Phase 5"
if ! grep -qF "${CE_ID} (AWS::Batch::ComputeEnvironment)" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 5: no drift block for ${CE_ID} — the report wording drifted" >&2
  exit 1
fi

echo "==> Phase 6: cdkd drift --revert -y reverts maxvCpus in place"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-1-before" "${STACK}" "${CE_ID}" || exit 1
run_drift --revert -y
# The pre-fix plan line names ReplaceComputeEnvironment, which the helper's
# `replac` needle would read as a replacement: the checks below name it instead.
revert_identity_verify "${REVERT_DIR}/revert-ids-1-before" "${REVERT_DIR}/revert-ids-1-after" 1 "${DRIFT_LOG}" \
  ignore=ReplaceComputeEnvironment || exit 1
expect_drift_rc 0 "Phase 6"
# The plan names the write-only keys the update re-sends: a Fargate
# environment's two must stay out, as on a deploy. The line itself must be
# there, or the absence check below passes on nothing.
if ! grep -qF "also sends the template's write-only fields of ComputeResources" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 6: no write-only re-send line naming ComputeResources — the plan wording drifted" >&2
  exit 1
fi
if grep -E 'ReplaceComputeEnvironment|UpdatePolicy' "${DRIFT_LOG}" >/dev/null; then
  echo "FAIL: Phase 6: the revert re-sent ReplaceComputeEnvironment or UpdatePolicy" >&2
  exit 1
fi
expect_maxv 4 "Phase 6"

echo "==> Phase 7: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 7"

echo "==> Phase 8: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
# DescribeComputeEnvironments answers an unknown ARN with an empty list, and a
# deleted environment lists as DELETED for a while: poll for neither.
LEFT=""
for _ in $(seq 1 30); do
  LEFT="$(aws batch describe-compute-environments --compute-environments "${CE_ARN}" --region "${REGION}" \
    --query "length(computeEnvironments[?status!='DELETED'])" --output text)"
  [ "${LEFT}" = "0" ] && break
  sleep 10
done
if [ "${LEFT}" != "0" ]; then
  echo "FAIL: compute environment ${CE_ARN} still exists after destroy" >&2
  exit 1
fi
assert_gone "VPC ${VPC_ID} leaked" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC_ID}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
echo "[verify] PASS — drift --revert of a Fargate Batch compute environment sends neither ReplaceComputeEnvironment nor UpdatePolicy (#7239), destroy clean"
