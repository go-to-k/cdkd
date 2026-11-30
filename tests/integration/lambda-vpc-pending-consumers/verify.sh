#!/usr/bin/env bash
#
# go-to-k/cdkd#7376: consumers AWS refuses while a Lambda function is
# `Pending` wait for it on a fresh deploy.
#
# A VPC-attached function stays `Pending` for minutes after CreateFunction
# while its network interfaces attach. cdkd returns from that create without
# waiting, and AWS refuses `PublishVersion` (the `AWS::Lambda::Version` behind
# `fn.currentVersion`) and `PutSubscriptionFilter` (a `LambdaDestination`
# subscription filter) until the function is `Active`. Before #7376 the first
# deploy failed on the version and rolled back, every time.
#
# Phases:
#   1. A fresh deploy succeeds.
#   2. AWS holds what the template declares: the alias `live` points at a
#      published numbered version, the subscription filter delivers to the
#      function, and invoking the alias answers.
#   3. `cdkd destroy`: the function, the log groups, the VPC and the state
#      file are gone. The destroy waits out the release of the function's
#      network interfaces, which can take tens of minutes.
#
# Cost: one never-billed VPC (no NAT), one function invoked once.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off
STACK="CdkdLambdaVpcPendingConsumers"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/lambda-vpc-pending-consumers"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

# The names the stack declares (lib/lambda-vpc-pending-consumers-stack.ts).
FN="cdkd-lvpc-pending-fn"
SOURCE_LG="/cdkd/lvpc-pending/source"
FN_LG="/aws/lambda/${FN}"

VPC_ID=""
CLEANUP_ARMED=""
LOG_DIR="$(mktemp -d)"

cleanup() {
  rc=$?
  set +eu
  rm -rf "${LOG_DIR}"
  if [ "${rc}" -ne 0 ] && [ -n "${CLEANUP_ARMED}" ]; then
    echo "[verify] FAIL (exit ${rc}) -- attempting cleanup"
    (cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
    aws logs delete-log-group --log-group-name "${FN_LG}" --region "${REGION}" >/dev/null 2>&1
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# Preconditions: nothing of an earlier or concurrent run is live.
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: ${STATE_KEY} already exists -- another run may be live; destroy it first" >&2
  exit 1
fi
if ! gone_probe aws lambda get-function --function-name "${FN}" --region "${REGION}"; then
  echo "FAIL: function ${FN} already exists -- another run may be live" >&2
  exit 1
fi
CLEANUP_ARMED=1

cd "${TEST_DIR}"

# ── Phase 1: fresh deploy ────────────────────────────────────────────────
echo "[verify] Phase 1: fresh deploy (the version and the filter must wait for Active)"
if ! ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never \
  >"${LOG_DIR}/deploy.log" 2>&1; then
  tail -40 "${LOG_DIR}/deploy.log" >&2
  echo "FAIL: the fresh deploy failed" >&2
  exit 1
fi

# ── Phase 2: what AWS holds ──────────────────────────────────────────────
echo "[verify] Phase 2: alias, version, subscription filter, invoke"
STATE_FN="$(aws lambda get-function-configuration --function-name "${FN}" --region "${REGION}" \
  --query State --output text)"
if [ "${STATE_FN}" != "Active" ]; then
  echo "FAIL: ${FN} is ${STATE_FN}, expected Active" >&2
  exit 1
fi
ALIAS_VERSION="$(aws lambda get-alias --function-name "${FN}" --name live --region "${REGION}" \
  --query FunctionVersion --output text)"
case "${ALIAS_VERSION}" in
  ''|*[!0-9]*)
    echo "FAIL: alias live points at '${ALIAS_VERSION}', expected a published numbered version" >&2
    exit 1
    ;;
esac
FN_ARN="$(aws lambda get-function-configuration --function-name "${FN}" --region "${REGION}" \
  --query FunctionArn --output text)"
DEST="$(aws logs describe-subscription-filters --log-group-name "${SOURCE_LG}" --region "${REGION}" \
  --query 'subscriptionFilters[0].destinationArn' --output text)"
if [ "${DEST}" != "${FN_ARN}" ]; then
  echo "FAIL: the subscription filter delivers to '${DEST}', expected ${FN_ARN}" >&2
  exit 1
fi
aws lambda invoke --function-name "${FN}:live" --region "${REGION}" "${LOG_DIR}/out.json" >/dev/null
if ! grep -q '"live"' "${LOG_DIR}/out.json"; then
  echo "FAIL: invoking the alias answered $(cat "${LOG_DIR}/out.json")" >&2
  exit 1
fi
VPC_ID="$(aws lambda get-function-configuration --function-name "${FN}" --region "${REGION}" \
  --query VpcConfig.VpcId --output text)"
echo "[verify] alias live -> version ${ALIAS_VERSION}; filter -> ${FN}; vpc ${VPC_ID}"

# ── Phase 3: destroy ─────────────────────────────────────────────────────
echo "[verify] Phase 3: destroy"
if ! ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force >"${LOG_DIR}/destroy.log" 2>&1; then
  tail -40 "${LOG_DIR}/destroy.log" >&2
  echo "FAIL: destroy failed" >&2
  exit 1
fi
# The invoke above made Lambda create the function's own log group, which
# the template does not declare (CloudFormation leaves it too).
aws logs delete-log-group --log-group-name "${FN_LG}" --region "${REGION}" >/dev/null 2>&1 || true

assert_gone "function ${FN} leaked" aws lambda get-function --function-name "${FN}" --region "${REGION}"
if [ "$(aws logs describe-log-groups --log-group-name-prefix "${SOURCE_LG}" --region "${REGION}" \
  --query 'length(logGroups)' --output text)" != "0" ]; then
  echo "FAIL: log group ${SOURCE_LG} leaked" >&2
  exit 1
fi
assert_gone "VPC ${VPC_ID} leaked" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "[verify] PASS"
