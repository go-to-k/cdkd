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
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off
STACK="CdkdGlobalAcceleratorListOrderExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}" # an unset one lets the profile's region pick where the deploy goes
# Global Accelerator has one API endpoint, whatever region the endpoint group is in.
GA_REGION="us-west-2"
STATE_PREFIX="cdkd/${STACK}/${REGION}"
STATE_KEY="${STATE_PREFIX}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
SENT="443:9443 80:9080 8000:9000"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build'" >&2; exit 1; }

WORK="$(mktemp -d)"
LOG="${WORK}/out.log"
CLEANED_UP=0
DESTROYED=0

cleanup() {
  [ "${CLEANED_UP}" = "1" ] && return 0
  CLEANED_UP=1
  set +eu
  echo "==> Cleanup"
  # Without --stack-region it destroys the one record left, another region's included.
  if [ "${DESTROYED}" != "1" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --region "${REGION}" --yes >"${WORK}/cleanup.log" 2>&1
  fi
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    echo "WARN: state destroy left ${STATE_KEY}; the accelerator may still exist:" >&2
    [ -f "${WORK}/cleanup.log" ] && tail -20 "${WORK}/cleanup.log" >&2
  fi
  case "${WORK}" in
    ?*) (cd "${WORK}" && rm -f out.log cleanup.log ids-before ids-after); rmdir "${WORK}" ;;
  esac
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

fail() {
  echo "FAIL: $*" >&2
  [ -s "${LOG}" ] && cat "${LOG}" >&2
  exit 1
}
run() { # usage: run <expected exit code> <description> <cdkd args...>
  local want="$1" what="$2" rc=0
  shift 2
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET:-}" >"${LOG}" 2>&1 || rc=$?
  [ "${rc}" -eq "${want}" ] || fail "${what} exited ${rc}, expected ${want}"
}
group_record() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
    jq -ce '.resources.Group'
}
live_overrides() { # prints "<listener>:<endpoint> ..." in the order AWS answers
  aws globalaccelerator describe-endpoint-group --region "${GA_REGION}" --endpoint-group-arn "${GROUP_ARN}" \
    --output json | jq -r '[.EndpointGroup.PortOverrides[]? | "\(.ListenerPort):\(.EndpointPort)"] | join(" ")'
}
cc_overrides() { # the same through Cloud Control, which is what cdkd reads
  aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::GlobalAccelerator::EndpointGroup \
    --identifier "${GROUP_ARN}" --query 'ResourceDescription.Properties' --output text |
    jq -r '[.PortOverrides[]? | "\(.ListenerPort):\(.EndpointPort)"] | join(" ")'
}
sorted() { tr ' ' '\n' <<<"$1" | sort | paste -sd' ' -; }
assert_unmarked() { # usage: assert_unmarked <when>
  local record
  record="$(group_record)" || fail "$1: no Group record in state"
  jq -e '(.sentUnshownKeys // []) + (.unsettledProperties // []) == []' <<<"${record}" >/dev/null ||
    fail "$1: the endpoint group is marked $(jq -c '{sentUnshownKeys, unsettledProperties}' <<<"${record}") (#9857)"
}

echo "==> Phase 1: deploy an endpoint group with two endpoints and no port override"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" >"${LOG}" 2>&1 ||
  fail "the first deploy failed"
GROUP_ARN="$(group_record | jq -er '.physicalId')" || fail "no endpoint group ARN in state"
ACCELERATOR_ARN="${GROUP_ARN%%/listener/*}"
LIVE="$(live_overrides)" || fail "could not read the new endpoint group"
[ -z "${LIVE}" ] || fail "premise: the new endpoint group already has port overrides"
ADDRESS_IDS="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
  jq -er '[.resources[] | select(.resourceType == "AWS::EC2::EIP") | .attributes.AllocationId] | select(length == 2 and all(startswith("eipalloc-"))) | .[]')" ||
  fail "no two allocation ids in state"

export CDKD_TEST_UPDATE=true

echo "==> Phase 2: add three port overrides; AWS answers them in another order"
run 0 "the deploy that adds the port overrides" deploy "${STACK}"
PHYSICAL_ID="$(group_record | jq -er '.physicalId')" || fail "no endpoint group ARN in state after the update"
[ "${PHYSICAL_ID}" = "${GROUP_ARN}" ] || fail "adding port overrides replaced the endpoint group"
LIVE="$(cc_overrides)" || fail "could not read the endpoint group"
echo "    sent: ${SENT}; AWS answers: ${LIVE}"
[ "$(sorted "${LIVE}")" = "$(sorted "${SENT}")" ] || fail "AWS does not hold the port overrides that were sent"
[ "${LIVE}" != "${SENT}" ] || fail "premise (#9857): AWS answered in the order sent, so nothing below tests the order"
assert_unmarked "after the deploy that added the overrides"
run 0 "drift right after the deploy" drift "${STACK}"

echo "==> Phase 3: a deploy of the unchanged template sends nothing"
run 0 "the unchanged deploy" deploy "${STACK}"
grep -q 'No changes detected' "${LOG}" || fail "the unchanged deploy sent a change (#9857)"

echo "==> Phase 4: a port changed by hand is reported and reverted"
aws globalaccelerator update-endpoint-group --region "${GA_REGION}" --endpoint-group-arn "${GROUP_ARN}" \
  --port-overrides ListenerPort=443,EndpointPort=9999 ListenerPort=80,EndpointPort=9080 ListenerPort=8000,EndpointPort=9000 >/dev/null
for _ in $(seq 1 40); do
  STATUS="$(aws globalaccelerator describe-accelerator --region "${GA_REGION}" --accelerator-arn "${ACCELERATOR_ARN}" --query 'Accelerator.Status' --output text)"
  [ "${STATUS}" = "DEPLOYED" ] && break
  sleep 5
done
[ "${STATUS}" = "DEPLOYED" ] || fail "the accelerator is still ${STATUS} after the change by hand"
run 1 "drift after the change by hand" drift "${STACK}"
grep -q 'PortOverrides' "${LOG}" || fail "drift does not name PortOverrides"
revert_identity_snapshot "${WORK}/ids-before" "${STACK}" Group
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --revert -y --state-bucket "${STATE_BUCKET:-}" >"${LOG}" 2>&1 || REVERT_RC=$?
revert_identity_verify "${WORK}/ids-before" "${WORK}/ids-after" 1 "${LOG}" || fail "the revert replaced the endpoint group"
[ "${REVERT_RC}" -eq 0 ] || fail "drift --revert exited ${REVERT_RC}, expected 0 (#9857: pre-fix it refused PortOverrides)"
LIVE="$(live_overrides)" || fail "could not read the endpoint group after the revert"
[ "$(sorted "${LIVE}")" = "$(sorted "${SENT}")" ] || fail "the revert did not restore the port overrides"
assert_unmarked "after the revert"
run 0 "drift after the revert" drift "${STACK}"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --force >"${LOG}" 2>&1 || fail "destroy failed"
DESTROYED=1
assert_gone "accelerator still exists after destroy" aws globalaccelerator describe-accelerator --region "${GA_REGION}" --accelerator-arn "${ACCELERATOR_ARN}"
for id in ${ADDRESS_IDS}; do
  assert_gone "Elastic IP ${id} still exists after destroy" aws ec2 describe-addresses --region "${REGION}" --allocation-ids "${id}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — an endpoint group whose port overrides AWS reorders settles, reverts and reads clean"
