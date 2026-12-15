#!/usr/bin/env bash
#
# go-to-k/cdkd#7378 / #8320: a rollback that reverses the replacement of a
# security group, a target group and an ECS task definition re-adopts the old resources without warning
# that it "could not prove" they are the stack's: their physical ids are ids
# AWS mints per resource and never reuses.
#
# Phases:
#   1. Deploy: a VPC, a security group, an IP target group and a Fargate task
#      definition.
#   2. CDKD_TEST_UPDATE=true: all three are replaced (new description, new
#      name, new revision), then a resource depending on all three fails.
#      Asserted: the deploy failed, the rollback reversed every replacement
#      (the sentinel lines), printed no "could not prove" warning, and AWS
#      holds the ORIGINAL security group, target group and revision while the
#      replacements are gone.
#   3. Destroy: everything and the state file are gone.
#
# Cost: no billed resource (no NAT, no load balancer).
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
STACK="CdkdRollbackMintedIdSurvivor"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/rollback-minted-id-survivor"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

TG1="cdkd-rmis-tg-1"
TG2="cdkd-rmis-tg-2"
TD_FAMILY="cdkd-rmis-td"
CLEANUP_ARMED=""
LOG_DIR="$(mktemp -d)"

cleanup() {
  rc=$?
  set +eu
  rm -rf "${LOG_DIR}"
  if [ "${rc}" -ne 0 ] && [ -n "${CLEANUP_ARMED}" ]; then
    echo "[verify] FAIL (exit ${rc}) -- attempting cleanup"
    (cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: ${STATE_KEY} already exists -- another run may be live; destroy it first" >&2
  exit 1
fi
CLEANUP_ARMED=1
cd "${TEST_DIR}"

state_physical_id() { # usage: state_physical_id <logical-id prefix>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const id = Object.keys(s.resources).find((k) => k.startsWith(process.argv[1]));
    if (!id) process.exit(1);
    process.stdout.write(s.resources[id].physicalId);' "$1"
}

# ── Phase 1 ──────────────────────────────────────────────────────────────
echo "[verify] Phase 1: deploy"
if ! ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never \
  >"${LOG_DIR}/deploy1.log" 2>&1; then
  tail -40 "${LOG_DIR}/deploy1.log" >&2
  echo "FAIL: the first deploy failed" >&2
  exit 1
fi
SG_ID="$(state_physical_id Sg)"
TG_ARN="$(state_physical_id Tg)"
TD_ARN="$(state_physical_id Td52ADF663)"
VPC_ID="$(state_physical_id Vpc8)"
echo "[verify] sg=${SG_ID} tg=${TG_ARN} td=${TD_ARN}"

# ── Phase 2 ──────────────────────────────────────────────────────────────
echo "[verify] Phase 2: replace all three, fail, roll back"
if CDKD_TEST_UPDATE=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --require-approval never >"${LOG_DIR}/deploy2.log" 2>&1; then
  echo "FAIL: the failing deploy succeeded" >&2
  exit 1
fi
# Sentinel: the reversal ran, so a missing warning means something.
if ! grep -q 'Reversing replacement of Sg' "${LOG_DIR}/deploy2.log" \
  || ! grep -q 'Reversing replacement of Tg' "${LOG_DIR}/deploy2.log" \
  || ! grep -q 'Reversing replacement of Td' "${LOG_DIR}/deploy2.log"; then
  tail -40 "${LOG_DIR}/deploy2.log" >&2
  echo "FAIL: the rollback did not reverse every replacement" >&2
  exit 1
fi
if grep -q 'cdkd could not prove' "${LOG_DIR}/deploy2.log"; then
  grep 'cdkd could not prove' "${LOG_DIR}/deploy2.log" >&2
  echo "FAIL: the rollback warned about an AWS-minted id" >&2
  exit 1
fi
if [ "$(state_physical_id Sg)" != "${SG_ID}" ] || [ "$(state_physical_id Tg)" != "${TG_ARN}" ] \
  || [ "$(state_physical_id Td52ADF663)" != "${TD_ARN}" ]; then
  echo "FAIL: state does not hold the original security group, target group and task definition" >&2
  exit 1
fi
# The original revision is the only ACTIVE one: the replacement's revision
# was deregistered by the reversal.
TD_ACTIVE="$(aws ecs list-task-definitions --family-prefix "${TD_FAMILY}" --status ACTIVE \
  --region "${REGION}" --query 'taskDefinitionArns' --output text)"
if [ "${TD_ACTIVE}" != "${TD_ARN}" ]; then
  echo "FAIL: ACTIVE revisions of ${TD_FAMILY} are '${TD_ACTIVE}', expected only ${TD_ARN}" >&2
  exit 1
fi
if ! aws ec2 describe-security-groups --group-ids "${SG_ID}" --region "${REGION}" >/dev/null; then
  echo "FAIL: the original security group ${SG_ID} is gone" >&2
  exit 1
fi
TG1_ARN="$(aws elbv2 describe-target-groups --names "${TG1}" --region "${REGION}" \
  --query 'TargetGroups[0].TargetGroupArn' --output text)"
if [ "${TG1_ARN}" != "${TG_ARN}" ]; then
  echo "FAIL: the original target group ${TG1} is not ${TG_ARN}" >&2
  exit 1
fi
assert_gone "replacement target group ${TG2} leaked" \
  aws elbv2 describe-target-groups --names "${TG2}" --region "${REGION}"
if [ "$(aws ec2 describe-security-groups --filters "Name=vpc-id,Values=${VPC_ID}" \
  "Name=description,Values=cdkd minted id two" --region "${REGION}" \
  --query 'length(SecurityGroups)' --output text)" != "0" ]; then
  echo "FAIL: the replacement security group leaked" >&2
  exit 1
fi

# ── Phase 3 ──────────────────────────────────────────────────────────────
echo "[verify] Phase 3: destroy"
if ! ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force >"${LOG_DIR}/destroy.log" 2>&1; then
  tail -40 "${LOG_DIR}/destroy.log" >&2
  echo "FAIL: destroy failed" >&2
  exit 1
fi
assert_gone "target group ${TG1} leaked" \
  aws elbv2 describe-target-groups --names "${TG1}" --region "${REGION}"
assert_gone "security group ${SG_ID} leaked" \
  aws ec2 describe-security-groups --group-ids "${SG_ID}" --region "${REGION}"
TD_LEFT="$(aws ecs list-task-definitions --family-prefix "${TD_FAMILY}" --status ACTIVE \
  --region "${REGION}" --query 'taskDefinitionArns' --output text)"
if [ -n "${TD_LEFT}" ]; then
  echo "FAIL: ACTIVE revisions of ${TD_FAMILY} leaked: ${TD_LEFT}" >&2
  exit 1
fi
assert_gone "VPC ${VPC_ID} leaked" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "[verify] PASS"
