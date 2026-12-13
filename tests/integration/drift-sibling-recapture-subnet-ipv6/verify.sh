#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#8255 (a recurrence of #1498):
#   AWS::EC2::Subnet <- AWS::EC2::SubnetCidrBlock (Ipv6CidrBlock, undeclared)
#
# Phases:
#   1. Deploy v1 with CDKD_TEST_UPDATE=nocidr: the subnet alone, declaring no
#      IPv6 block. Its baseline lacks Ipv6CidrBlock (premise).
#   1b. Deploy with no mode: a SubnetCidrBlock associates a /64; the subnet is
#      unchanged, so its baseline is not re-read (no race with the capture).
#      `cdkd drift` exits 0.
#   2. CDKD_TEST_UPDATE=update changes MapPublicIpOnLaunch: an in-place update
#      that re-captures the subnet's baseline while the /64 is associated. The
#      record must name Ipv6CidrBlock in undeclaredWrittenKeys (before the fix
#      the re-captured /64 became a compared baseline). `cdkd drift` exits 0.
#   3. CDKD_TEST_UPDATE=update,nocidr removes the SubnetCidrBlock; the subnet
#      is unchanged and AWS disassociates the /64. `cdkd drift` exits 0 and
#      does not name Ipv6CidrBlock (before the fix: exit 1, the /64 reported
#      lost), and `drift --revert -y` changes nothing: the subnet keeps no /64
#      (before the fix the revert associated it again).
#   4. Destroy + gone-probes.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — any region with Amazon-provided IPv6 (default us-east-1)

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

STACK="CdkdDriftSiblingRecaptureSubnetIpv6Example"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# The phases set the mode; an inherited value would deploy one early.
unset CDKD_TEST_UPDATE
DRIFT_LOG=""
REVERT_DIR=""
SUBNET_ID=""
VPC_ID=""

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

# The subnet's associated IPv6 blocks, space-joined ("" for none).
live_ipv6() {
  aws ec2 describe-subnets --region "${REGION}" --subnet-ids "${SUBNET_ID}" \
    --query "Subnets[0].Ipv6CidrBlockAssociationSet[?Ipv6CidrBlockState.State=='associated'].Ipv6CidrBlock" \
    --output text | tr -s ' \t' ' ' | sed -e 's/^None$//' -e 's/ $//'
}
# Polled up to 120 s until the count of associated blocks is <want>.
expect_ipv6_count() { # usage: expect_ipv6_count <label> <want>
  local got="" n=0 i
  for i in $(seq 1 24); do
    if ! got="$(live_ipv6)"; then
      echo "FAIL: describe-subnets ${SUBNET_ID} failed" >&2
      exit 1
    fi
    n=0
    [ -n "${got}" ] && n="$(wc -w <<<"${got}" | tr -d ' ')"
    [ "${n}" = "$2" ] && break
    [ "${i}" -lt 24 ] && sleep 5
  done
  if [ "${n}" != "$2" ]; then
    echo "FAIL: $1: subnet ${SUBNET_ID} has ${n} associated IPv6 block(s) [${got}], want $2" >&2
    exit 1
  fi
  echo "    ok: $1: ${n} associated IPv6 block(s) [${got}]"
}
# The subnet record's recorded Ipv6CidrBlock ("absent" when the baseline lacks it).
subnet_baseline() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r '.resources.Subnet.observedProperties | if . == null then "no-baseline" else (.Ipv6CidrBlock // "absent") end'
}
expect_baseline_absent() { # usage: expect_baseline_absent <label>
  local got
  got="$(subnet_baseline)"
  if [ "${got}" != "absent" ]; then
    echo "FAIL: $1: the subnet's baseline Ipv6CidrBlock is '${got}', want absent (the update adopted the sibling's /64)" >&2
    exit 1
  fi
  echo "    ok: $1: the subnet's baseline has no Ipv6CidrBlock"
}
expect_named() { # usage: expect_named <label>
  local got
  got="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r '(.resources.Subnet.undeclaredWrittenKeys // []) | join(" ")')"
  case " ${got} " in
    *" Ipv6CidrBlock "*) echo "    ok: $1: the subnet's record names Ipv6CidrBlock as another writer's" ;;
    *) echo "FAIL: $1: the subnet's undeclaredWrittenKeys is [${got}], want it to name Ipv6CidrBlock (the update made the sibling's /64 compared)" >&2; exit 1 ;;
  esac
}
run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  [ -n "${DRIFT_LOG}" ] || DRIFT_LOG="$(mktemp)"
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

echo "==> Phase 1: deploy v1 (the subnet alone)"
CDKD_TEST_UPDATE=nocidr node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
SUBNET_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.SubnetId // empty')"
VPC_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.VpcId // empty')"
case "${SUBNET_ID}" in subnet-?*) ;; *) echo "FAIL: SubnetId output is not a subnet id: '${SUBNET_ID}'" >&2; exit 1 ;; esac
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: VpcId output is not a VPC id: '${VPC_ID}'" >&2; exit 1 ;; esac
expect_ipv6_count "Phase 1" 0
expect_baseline_absent "Phase 1 (premise)"

echo "==> Phase 1b: add the SubnetCidrBlock (subnet unchanged)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_ipv6_count "Phase 1b" 1
expect_baseline_absent "Phase 1b (premise)"
run_drift
expect_drift_rc 0 "Phase 1b"

echo "==> Phase 2: UPDATE the subnet (MapPublicIpOnLaunch) while the /64 is associated"
CDKD_TEST_UPDATE=update node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
MAP="$(aws ec2 describe-subnets --region "${REGION}" --subnet-ids "${SUBNET_ID}" \
  --query 'Subnets[0].MapPublicIpOnLaunch' --output text)"
if [ "${MAP}" != "True" ]; then
  echo "FAIL: premise: Phase 2: MapPublicIpOnLaunch is ${MAP}, so the subnet was not updated" >&2
  exit 1
fi
expect_ipv6_count "Phase 2" 1
expect_named "Phase 2"
run_drift
expect_drift_rc 0 "Phase 2"

echo "==> Phase 3: remove the SubnetCidrBlock (subnet unchanged)"
CDKD_TEST_UPDATE=update,nocidr node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
expect_ipv6_count "Phase 3" 0
expect_named "Phase 3"
run_drift
expect_drift_rc 0 "Phase 3"
if grep -qF "Ipv6CidrBlock" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 3: the drift report names Ipv6CidrBlock" >&2
  exit 1
fi
revert_identity_snapshot "${REVERT_DIR}/revert-ids-1-before" "${STACK}" Subnet || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_DIR}/revert-ids-1-before" "${REVERT_DIR}/revert-ids-1-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 3 (--revert)"
# Give a wrongly sent association time to land before reading the count.
sleep 15
expect_ipv6_count "Phase 3 (after --revert)" 0

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "subnet ${SUBNET_ID} leaked" aws ec2 describe-subnets --region "${REGION}" --subnet-ids "${SUBNET_ID}"
assert_gone "VPC ${VPC_ID} leaked" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC_ID}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
rm -f "${REVERT_DIR}"/revert-ids-*
rmdir "${REVERT_DIR}"
echo "PASS: drift-sibling-recapture-subnet-ipv6"
