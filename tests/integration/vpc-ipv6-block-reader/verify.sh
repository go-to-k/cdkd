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

STACK="CdkdVpcIpv6BlockReaderExample"
REGION="${AWS_REGION:-us-east-1}"
FIXTURE_TAG="vpc-ipv6-block-reader"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
unset CDKD_TEST_UPDATE

fixture_vpcs() { # usage: fixture_vpcs -- ids, one per line, or a hard failure
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Vpcs[].VpcId' --output text | tr '\t' '\n' | awk 'NF'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for vpc in $(fixture_vpcs); do
    case "${vpc}" in
      vpc-?*)
        for sid in $(aws ec2 describe-subnets --region "${REGION}" \
          --filters "Name=vpc-id,Values=${vpc}" --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
          case "${sid}" in subnet-?*) aws ec2 delete-subnet --subnet-id "${sid}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
        done
        aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" >/dev/null 2>&1 || true ;;
    esac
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

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

state_field() { # usage: state_field <jq path>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r "$1"
}
deploy() { # usage: deploy <phase> [deploy args...]
  local phase="$1"
  shift
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@" || {
    echo "FAIL: ${phase}: deploy failed" >&2
    return 1
  }
}
id_of() { # usage: id_of <phase> <logical id>
  local id
  id="$(state_field ".resources[\"$2\"].physicalId // \"\"")" || return 1
  [ -n "${id}" ] || { echo "FAIL: $1: state records no $2" >&2; return 1; }
  printf '%s' "${id}"
}
expect_readers() { # usage: expect_readers <phase> <vpc logical id> <reader prefix>
  local vpc block param sub subnet reader got
  vpc="$(id_of "$1" "$2")" || return 1
  block="$(aws ec2 describe-vpcs --vpc-ids "${vpc}" --region "${REGION}" \
    --query "Vpcs[0].Ipv6CidrBlockAssociationSet[?Ipv6CidrBlockState.State=='associated']|[0].Ipv6CidrBlock" --output text)" || return 1
  case "${block}" in *::/56) ;; *) echo "FAIL: $1 premise: VPC ${vpc} holds no associated IPv6 block (${block})" >&2; return 1 ;; esac
  param="$(id_of "$1" "$3Param")" || return 1
  sub="$(id_of "$1" "$3SubParam")" || return 1
  subnet="$(id_of "$1" "$3Subnet")" || return 1
  got="$(aws ssm get-parameter --name "${param}" --region "${REGION}" --query Parameter.Value --output text)" || return 1
  [ "${got}" = "${block}" ] || { echo "FAIL: $1: $3Param holds '${got}', expected '${block}'" >&2; return 1; }
  got="$(aws ssm get-parameter --name "${sub}" --region "${REGION}" --query Parameter.Value --output text)" || return 1
  [ "${got}" = "v6=${block}" ] || { echo "FAIL: $1: $3SubParam holds '${got}', expected 'v6=${block}'" >&2; return 1; }
  got="$(aws ec2 describe-subnets --subnet-ids "${subnet}" --region "${REGION}" \
    --query 'Subnets[0].Ipv6CidrBlockAssociationSet[0].Ipv6CidrBlock' --output text)" || return 1
  [ "${got}" = "${block%/56}/64" ] || { echo "FAIL: $1: $3Subnet holds '${got}', expected '${block%/56}/64'" >&2; return 1; }
  for reader in Param SubParam Subnet; do
    got="$(state_field ".resources[\"$3${reader}\"].dependencies | index(\"$3Block\") != null")" || return 1
    [ "${got}" = "true" ] || { echo "FAIL: $1: $3${reader} does not record that it depends on $3Block" >&2; return 1; }
  done
  echo "    OK: $3 readers hold ${block} and record the block as a dependency"
}
expect_drift_clean() { # usage: expect_drift_clean <phase>
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || {
    echo "FAIL: $1: cdkd drift is not clean" >&2
    return 1
  }
}

echo "==> Phase 1: create a VPC, its IPv6 block and the readers together (go-to-k/cdkd#9507)"
deploy "phase 1"
expect_readers "phase 1" Vpc First
VPC_ID="$(id_of "phase 1" Vpc)"
LATE_VPC_ID="$(id_of "phase 1" LateVpc)"
expect_drift_clean "phase 1"

echo "==> Phase 2: an update gives LateVpc a block and its readers"
export CDKD_TEST_UPDATE=ipv6
deploy "phase 2"
[ "$(id_of "phase 2" LateVpc)" = "${LATE_VPC_ID}" ] || { echo "FAIL: phase 2 premise: LateVpc was replaced" >&2; exit 1; }
expect_readers "phase 2" LateVpc Late
expect_readers "phase 2" Vpc First
FIRST_PARAM="$(id_of "phase 2" FirstParam)"
LATE_PARAM="$(id_of "phase 2" LateParam)"
expect_drift_clean "phase 2"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for v in "${VPC_ID}" "${LATE_VPC_ID}"; do
  assert_gone "VPC ${v} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${v}" --region "${REGION}"
done
for p in "${FIRST_PARAM}" "${LATE_PARAM}"; do
  assert_gone "parameter ${p} still exists after destroy" aws ssm get-parameter --name "${p}" --region "${REGION}"
done
LEFT="$(fixture_vpcs)"
[ -z "${LEFT}" ] || { echo "FAIL: VPCs of this fixture left after destroy: ${LEFT}" >&2; exit 1; }
assert_gone "state file of ${STACK} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: nothing left"

echo ""
echo "[verify] PASS — readers of a VPC's IPv6 block wait for the VPCCidrBlock, on a create and on an update"
