#!/usr/bin/env bash
#
# End-to-end real-AWS validation that `cdkd drift --revert` refuses a drifted
# CREATE-ONLY property instead of sending an update AWS always refuses
# (go-to-k/cdkd#7989). See README.md for the steps.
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
STACK="CdkdDriftRevertCreateOnlyExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-revert-create-only"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi
LOG="$(mktemp)"

cleanup() {
  rc=$?
  rm -f "${LOG:-}"
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    # A re-association left by a failed run would block the DHCP options'
    # delete: put the stack's own options back first.
    if [ -n "${VPC_ID:-}" ] && [ -n "${DOPT_ID:-}" ]; then
      aws ec2 associate-dhcp-options --dhcp-options-id "${DOPT_ID}" --vpc-id "${VPC_ID}" \
        --region "${REGION}" </dev/null || true
    fi
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# $1 = expected exit, rest = the cdkd command. Output goes to ${LOG}.
expect_exit() {
  local want="$1" got=0
  shift
  "$@" >"${LOG}" 2>&1 </dev/null || got=$?
  cat "${LOG}"
  if [ "${got}" -ne "${want}" ]; then
    echo "[verify] FAIL: expected exit ${want}, got ${got}: $*"
    exit 1
  fi
}

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never

STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
read -r VPC_ID DOPT_ID ASSOC_ROUTE <<<"$(printf '%s' "${STATE_JSON}" | python3 -c "
import json, sys
r = json.load(sys.stdin)['resources']
print(r['Vpc']['physicalId'], r['Dhcp']['physicalId'], r['DhcpAssoc'].get('provisionedBy', ''))")"
echo "[verify] vpc=${VPC_ID} dhcp=${DOPT_ID} association route=${ASSOC_ROUTE}"
# The premise: the association goes through Cloud Control, whose update
# handler is what refused the patch before the fix.
if [ "${ASSOC_ROUTE}" != "cc-api" ]; then
  echo "[verify] FAIL: DhcpAssoc is not routed through Cloud Control (${ASSOC_ROUTE}); the fixture no longer reaches #7989"
  exit 1
fi

echo "[verify] step 3: cdkd drift is clean after the deploy"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 4: drift out of band"
aws ec2 associate-dhcp-options --dhcp-options-id default --vpc-id "${VPC_ID}" --region "${REGION}" </dev/null
aws ec2 modify-vpc-attribute --vpc-id "${VPC_ID}" --no-enable-dns-hostnames --region "${REGION}" </dev/null

echo "[verify] step 5: cdkd drift reports both"
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
grep -q "DhcpOptionsId" "${LOG}" || { echo "[verify] FAIL: drift did not report DhcpOptionsId"; exit 1; }
grep -q "EnableDnsHostnames" "${LOG}" || { echo "[verify] FAIL: drift did not report EnableDnsHostnames"; exit 1; }

echo "[verify] step 6: cdkd drift --revert refuses the association, reverts the VPC"
expect_exit 2 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
grep -q "create-only property DhcpOptionsId drifted" "${LOG}" \
  || { echo "[verify] FAIL: no create-only refusal for DhcpAssoc"; exit 1; }
# Sentinel: the refusal line's own marker. A reworded refusal fails here
# rather than passing every negative below.
grep -q "⊘ DhcpAssoc (AWS::EC2::VPCDHCPOptionsAssociation): NOT reverted" "${LOG}" \
  || { echo "[verify] FAIL: the plan still announces an update for DhcpAssoc"; exit 1; }
if grep -q "AWS update failed" "${LOG}"; then
  echo "[verify] FAIL: the revert still sent the create-only patch"
  exit 1
fi
if grep -q "provider.update on DhcpAssoc" "${LOG}"; then
  echo "[verify] FAIL: the plan announced an update for DhcpAssoc"
  exit 1
fi
grep -q "provider.update on Vpc" "${LOG}" || { echo "[verify] FAIL: the VPC was not reverted"; exit 1; }

LIVE_DOPT="$(aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}" --query 'Vpcs[0].DhcpOptionsId' --output text)"
[ "${LIVE_DOPT}" = "default" ] || { echo "[verify] FAIL: the association changed (${LIVE_DOPT}); nothing should have been sent"; exit 1; }
LIVE_HOSTNAMES="$(aws ec2 describe-vpc-attribute --vpc-id "${VPC_ID}" --attribute enableDnsHostnames --region "${REGION}" --query 'EnableDnsHostnames.Value' --output text)"
[ "${LIVE_HOSTNAMES}" = "True" ] || { echo "[verify] FAIL: EnableDnsHostnames not reverted (${LIVE_HOSTNAMES})"; exit 1; }

echo "[verify] step 7: put the association back by hand; drift is clean"
aws ec2 associate-dhcp-options --dhcp-options-id "${DOPT_ID}" --vpc-id "${VPC_ID}" --region "${REGION}" </dev/null
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

# go-to-k/cdkd#8076: a replacement of the association writes the VPC's one
# DHCP options slot under a new identifier. The deploy's delete of the old
# identifier used to put the VPC on `default`; a rollback of the replacement
# deleted the new one (default again) and re-adopted the old record.
state_dopt() { # the options set state records for the association
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "
import json, sys
r = json.load(sys.stdin)['resources']
print(r['Dhcp']['physicalId'], r['DhcpAssoc']['physicalId'])"
}
live_dopt() {
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}" --query 'Vpcs[0].DhcpOptionsId' --output text
}

echo "[verify] step 7b: replace the options set (new DomainName); the VPC is on the new one"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never \
  -c domain=cdkd-integ-b.internal </dev/null
read -r DOPT_B ASSOC_B <<<"$(state_dopt)"
[ "${DOPT_B}" != "${DOPT_ID}" ] || { echo "[verify] FAIL: step 7b: the options set was not replaced"; exit 1; }
[ "${ASSOC_B%%|*}" = "${DOPT_B}" ] || [ "${ASSOC_B##*|}" = "${DOPT_B}" ] \
  || { echo "[verify] FAIL: step 7b: the association records ${ASSOC_B}, not ${DOPT_B}"; exit 1; }
LIVE_DOPT="$(live_dopt)"
[ "${LIVE_DOPT}" = "${DOPT_B}" ] || { echo "[verify] FAIL: step 7b: the VPC is on ${LIVE_DOPT}, expected ${DOPT_B} (#8076)"; exit 1; }
assert_gone "step 7b: the replaced DHCP options ${DOPT_ID} leaked" aws ec2 describe-dhcp-options --dhcp-options-ids "${DOPT_ID}" --region "${REGION}"
DOPT_ID="${DOPT_B}"

# Options sets the stack made for a domain, which a rollback must have deleted.
assert_no_options_for() { # usage: assert_no_options_for <step> <domain>
  local left
  if ! left="$(aws ec2 describe-dhcp-options --region "${REGION}" \
    --filters "Name=key,Values=domain-name" "Name=value,Values=$2" \
    --query 'DhcpOptions[].DhcpOptionsId' --output text)"; then
    echo "[verify] FAIL: $1: the options probe for $2 failed"
    exit 1
  fi
  [ -z "${left}" ] || { echo "[verify] FAIL: $1: options for $2 leaked: ${left}"; exit 1; }
}
# The rollback re-created the old association (#8076), not re-adopted it.
assert_recreated() { # usage: assert_recreated <step>
  grep -qE "old resource of DhcpAssoc .* is gone — re-creating it" "${LOG}" \
    || { echo "[verify] FAIL: $1: the rollback did not re-create the old association"; exit 1; }
}

echo "[verify] step 7c: replace it again beside a failing queue; the rollback puts the VPC back on ${DOPT_B}"
rc=0
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never \
  -c domain=cdkd-integ-c.internal -c fail=1 >"${LOG}" 2>&1 </dev/null || rc=$?
cat "${LOG}"
[ "${rc}" -ne 0 ] || { echo "[verify] FAIL: step 7c: the deploy with the failing queue succeeded"; exit 1; }
grep -q "FailingQueue" "${LOG}" || { echo "[verify] FAIL: step 7c: the failing queue was not reached"; exit 1; }
read -r DOPT_C ASSOC_C <<<"$(state_dopt)"
[ "${DOPT_C}" = "${DOPT_B}" ] || { echo "[verify] FAIL: step 7c: state records options ${DOPT_C} after the rollback, expected ${DOPT_B}"; exit 1; }
[ "${ASSOC_C}" = "${ASSOC_B}" ] || { echo "[verify] FAIL: step 7c: state records association ${ASSOC_C}, expected ${ASSOC_B}"; exit 1; }
LIVE_DOPT="$(live_dopt)"
[ "${LIVE_DOPT}" = "${DOPT_B}" ] || { echo "[verify] FAIL: step 7c: the VPC is on ${LIVE_DOPT} after the rollback, expected ${DOPT_B} (#8076)"; exit 1; }
assert_recreated "step 7c"
assert_no_options_for "step 7c" cdkd-integ-c.internal
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 7d: the same failure under --no-rollback, then cdkd rollback"
rc=0
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never --no-rollback \
  -c domain=cdkd-integ-d.internal -c fail=1 >"${LOG}" 2>&1 </dev/null || rc=$?
cat "${LOG}"
[ "${rc}" -ne 0 ] || { echo "[verify] FAIL: step 7d: the deploy with the failing queue succeeded"; exit 1; }
expect_exit 0 ${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force
read -r DOPT_D ASSOC_D <<<"$(state_dopt)"
[ "${DOPT_D}" = "${DOPT_B}" ] && [ "${ASSOC_D}" = "${ASSOC_B}" ] \
  || { echo "[verify] FAIL: step 7d: state records ${DOPT_D} / ${ASSOC_D} after cdkd rollback, expected ${DOPT_B} / ${ASSOC_B}"; exit 1; }
LIVE_DOPT="$(live_dopt)"
[ "${LIVE_DOPT}" = "${DOPT_B}" ] || { echo "[verify] FAIL: step 7d: the VPC is on ${LIVE_DOPT} after cdkd rollback, expected ${DOPT_B} (#8076)"; exit 1; }
assert_recreated "step 7d"
assert_no_options_for "step 7d" cdkd-integ-d.internal
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 8: cdkd destroy"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
assert_gone "DHCP options ${DOPT_ID} leaked" aws ec2 describe-dhcp-options --dhcp-options-ids "${DOPT_ID}" --region "${REGION}"
assert_gone "VPC ${VPC_ID} leaked" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>"${LOG}"; then
  echo "[verify] FAIL: state.json survived the destroy"
  exit 1
fi
grep -qE 'Not Found|404' "${LOG}" || { echo "[verify] FAIL: state probe undetermined: $(cat "${LOG}")"; exit 1; }

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS"
