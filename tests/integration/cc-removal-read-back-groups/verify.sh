#!/usr/bin/env bash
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

# go-to-k/cdkd#8643, #8660, #8673: on the Cloud Control route, a removal of
# one spelling of a value the read model also holds under other keys resets
# it as under CloudFormation, and a removal CloudFormation fails only beside
# a sibling's value is refused before any AWS call.
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
export CDKD_INTEG_RUN_ID="$(openssl rand -hex 8)"
STACK="CdkdCcRemovalReadBackGroupsExample-${CDKD_INTEG_RUN_ID}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
WORK="$(mktemp -d)"
echo "==> Run ${STACK}"

state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
cleanup() { (
  set +eu
  if node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}"
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" --region "${REGION}"
  fi
  rm -rf "${WORK}"
) }
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
PIN=(--pin-cc-api Capacity --pin-cc-api Workers --pin-cc-api Inline --pin-cc-api Nat)
job_capacity() { # job logical id -> [MaxCapacity, AllocatedCapacity, WorkerType, NumberOfWorkers]
  local name
  name="$(state | jq -er --arg id "$1" '.resources[$id] | select(.provisionedBy == "cc-api") | .physicalId')" ||
    fail "$1 is not on Cloud Control"
  aws glue get-job --job-name "${name}" --region "${REGION}" --output json |
    jq -ce '.Job | [.MaxCapacity, .AllocatedCapacity, .WorkerType, .NumberOfWorkers]'
}
assert_job() { # id expected-json
  local live
  live="$(job_capacity "$1")"
  jq -e --argjson want "$2" '. == $want' <<<"${live}" >/dev/null || fail "$1: expected $2, got ${live}"
}
nat_addresses() { # -> sorted [IsPrimary] of the succeeded addresses
  aws ec2 describe-nat-gateways --nat-gateway-ids "${NAT}" --region "${REGION}" --output json |
    jq -ce '[.NatGateways[0].NatGatewayAddresses[] | select((.Status // "succeeded") == "succeeded") | .IsPrimary] | sort'
}
refused() { # phase, expected text
  local out
  if out="$(CDKD_TEST_PHASE="$1" deploy "${PIN[@]}" 2>&1)"; then
    fail "the $1 removal was not refused: ${out}"
  fi
  grep -qF "$2" <<<"${out}" || fail "the $1 refusal does not name its cause: ${out}"
  grep -qF 'No resource was changed' <<<"${out}" || fail "the $1 refusal changed resources: ${out}"
}

echo "==> Deploy, then move each resource to Cloud Control"
unset CDKD_TEST_PHASE
deploy
deploy --recreate-via-cc-api Capacity --recreate-via-cc-api Workers --recreate-via-cc-api Inline \
  --recreate-via-cc-api Nat --force-stateful-recreation
assert_job Capacity '[2,2,"G.1X",2]'
assert_job Workers '[3,3,"G.1X",3]'
NAT="$(state | jq -er '.resources.Nat | select(.provisionedBy == "cc-api") | .physicalId')"
FN="$(state | jq -er '.resources.Inline | select(.provisionedBy == "cc-api") | .physicalId')"
for n in $(seq 1 24); do
  [ "$(nat_addresses)" = '[false,true]' ] && break
  sleep 5
done
[ "$(nat_addresses)" = '[false,true]' ] || fail "expected a primary and a secondary address: $(nat_addresses)"

echo "==> #8643: removing only WorkerType is refused (Glue needs both worker keys)"
refused workers 'Please set both Worker Type and Number of Workers.'
assert_job Workers '[3,3,"G.1X",3]'

echo "==> #8673: removing Runtime beside an inline ZipFile is refused"
refused runtime 'Using the ZipFile attribute requires a runtime to be specified'
[ "$(aws lambda get-function-configuration --function-name "${FN}" --region "${REGION}" --query Runtime --output text)" = nodejs22.x ] ||
  fail "the runtime changed"

echo "==> #8660: removing SecondaryAllocationIds beside declared addresses is refused"
refused nat-addresses 'SecondaryPrivateIpAddresses stays declared'
[ "$(nat_addresses)" = '[false,true]' ] || fail "the refused NAT update changed addresses: $(nat_addresses)"

echo "==> #8643, #8660: the removals reset as under CloudFormation"
CDKD_TEST_PHASE=removed deploy "${PIN[@]}"
assert_job Capacity '[10,10,"G.1X",10]'
assert_job Workers '[10,10,"G.1X",10]'
for n in $(seq 1 24); do
  [ "$(nat_addresses)" = '[true]' ] && break
  sleep 5
done
[ "$(nat_addresses)" = '[true]' ] || fail "the secondary address was not released: $(nat_addresses)"
state | jq -e --arg nat "${NAT}" '.resources | .Nat.physicalId == $nat and
  (.Nat.properties | has("SecondaryAllocationIds") | not) and
  (.Capacity.properties | has("MaxCapacity") | not) and
  (.Workers.properties | (has("WorkerType") or has("NumberOfWorkers")) | not)' >/dev/null ||
  fail "the record still declares a removed key, or the NAT gateway was replaced"

echo "==> Destroy and verify cleanup"
CAPACITY="$(state | jq -er '.resources.Capacity.physicalId')"
WORKERS="$(state | jq -er '.resources.Workers.physicalId')"
CDKD_TEST_PHASE=removed node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "Glue job ${CAPACITY} still exists" aws glue get-job --job-name "${CAPACITY}" --region "${REGION}"
assert_gone "Glue job ${WORKERS} still exists" aws glue get-job --job-name "${WORKERS}" --region "${REGION}"
assert_gone "function ${FN} still exists" aws lambda get-function --function-name "${FN}" --region "${REGION}"
# EC2 keeps a deleted gateway visible for a while.
if ! gone_probe aws ec2 describe-nat-gateways --region "${REGION}" --nat-gateway-ids "${NAT}"; then
  NAT_STATE="$(aws ec2 describe-nat-gateways --region "${REGION}" --nat-gateway-ids "${NAT}" --query 'NatGateways[0].State' --output text)"
  [ "${NAT_STATE}" = deleted ] || fail "${NAT} still in state ${NAT_STATE}"
fi
assert_gone "state file ${STATE_KEY} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS — Glue capacity and NAT secondary removals reset, worker and runtime removals refused, clean destroy"
