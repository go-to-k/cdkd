#!/usr/bin/env bash
# verify.sh — cdkd Classic ELB HealthCheck removal (go-to-k/cdkd#8079).
#
# CloudFormation updates a changed HealthCheck in place, and REPLACES the load
# balancer when the block is removed (the registry schema leaves it mutable).
# cdkd plans the same from a measured removal row (`removal-arm.ts`); before
# it, the removal deploy failed with Cloud Control NotUpdatable.
#
# Phases:
#   1. Deploy with HealthCheck target HTTP:80/.
#   2. CDKD_TEST_UPDATE=true: target HTTP:80/healthz, applied IN PLACE (same name).
#   3. CDKD_TEST_REMOVAL=true: the block removed. The deploy exits 0, the load
#      balancer is REPLACED (new name), the old one is gone, and the new one
#      carries the default TCP:80 health check.
#   4. Destroy: no load balancer, no state.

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

STACK="CdkdElbClassicHealthcheckRemovalExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TAG_VALUE="elb-classic-healthcheck-removal"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Every Classic ELB carrying this fixture's tag (a literal, never empty).
tagged_lbs() {
  local names
  names="$(aws elb describe-load-balancers --region "${REGION}" \
    --query 'LoadBalancerDescriptions[].LoadBalancerName' --output text)" || return 1
  for name in ${names}; do
    [ "${name}" = "None" ] && continue
    if [ "$(aws elb describe-tags --load-balancer-names "${name}" --region "${REGION}" \
      --query "TagDescriptions[0].Tags[?Key=='cdkd-integ'].Value | [0]" --output text 2>/dev/null)" = "${TAG_VALUE}" ]; then
      echo "${name}"
    fi
  done
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for name in $(tagged_lbs); do
    aws elb delete-load-balancer --load-balancer-name "${name}" --region "${REGION}" >/dev/null 2>&1 || true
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

DEPLOY=(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes)
lb_name() {
  local names
  names="$(tagged_lbs)" || { echo "FAIL: could not list the tagged load balancers" >&2; exit 1; }
  if [ "$(wc -w <<<"${names}" | tr -d ' ')" -ne 1 ]; then
    echo "FAIL: expected exactly one tagged load balancer, found: '${names}'" >&2
    exit 1
  fi
  echo "${names}"
}
health_target() {
  aws elb describe-load-balancers --load-balancer-names "$1" --region "${REGION}" \
    --query 'LoadBalancerDescriptions[0].HealthCheck.Target' --output text
}

echo "==> Phase 1: deploy (HealthCheck HTTP:80/)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL "${DEPLOY[@]}"
NAME1="$(lb_name)"
TARGET1="$(health_target "${NAME1}")"
[ "${TARGET1}" = "HTTP:80/" ] || { echo "FAIL: Phase 1 health check target is '${TARGET1}', expected HTTP:80/" >&2; exit 1; }
echo "    OK: ${NAME1} health check ${TARGET1}"

echo "==> Phase 2: change the health check target (in place)"
CDKD_TEST_UPDATE=true env -u CDKD_TEST_REMOVAL "${DEPLOY[@]}"
NAME2="$(lb_name)"
[ "${NAME2}" = "${NAME1}" ] || { echo "FAIL: Phase 2 replaced the load balancer (${NAME1} -> ${NAME2}); a HealthCheck change is in place" >&2; exit 1; }
TARGET2="$(health_target "${NAME2}")"
[ "${TARGET2}" = "HTTP:80/healthz" ] || { echo "FAIL: Phase 2 health check target is '${TARGET2}', expected HTTP:80/healthz" >&2; exit 1; }
echo "    OK: ${NAME2} kept, health check ${TARGET2}"

echo "==> Phase 3: remove the HealthCheck (#8079: CloudFormation replaces)"
P3_LOG="$(mktemp)"
set +e
CDKD_TEST_REMOVAL=true env -u CDKD_TEST_UPDATE "${DEPLOY[@]}" 2>&1 | tee "${P3_LOG}"
P3_RC=${PIPESTATUS[0]}
set -e
P3_OUT="$(cat "${P3_LOG}")"
rm -f "${P3_LOG}"
if [ "${P3_RC}" -ne 0 ]; then
  echo "FAIL: #8079: the HealthCheck removal deploy exited ${P3_RC} (CloudFormation replaces the load balancer)" >&2
  if grep -q 'no replacement rule' <<<"${P3_OUT}"; then
    echo "      (cdkd sent the removal in place: 'no replacement rule for this property')" >&2
  fi
  exit 1
fi
NAME3="$(lb_name)"
[ "${NAME3}" != "${NAME1}" ] || { echo "FAIL: #8079: the HealthCheck removal kept ${NAME1}; CloudFormation replaces it" >&2; exit 1; }
assert_gone "#8079: the replaced load balancer ${NAME1} still exists" \
  aws elb describe-load-balancers --load-balancer-names "${NAME1}" --region "${REGION}"
TARGET3="$(health_target "${NAME3}")"
[ "${TARGET3}" = "TCP:80" ] || { echo "FAIL: #8079: the replacement's health check is '${TARGET3}', expected the default TCP:80" >&2; exit 1; }
echo "    OK: replaced ${NAME1} -> ${NAME3}, health check ${TARGET3}"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "load balancer ${NAME3} still exists after destroy" \
  aws elb describe-load-balancers --load-balancer-names "${NAME3}" --region "${REGION}"
LEFT="$(tagged_lbs)" || { echo "FAIL: could not list the tagged load balancers after destroy" >&2; exit 1; }
[ -z "${LEFT}" ] || { echo "FAIL: tagged load balancers left after destroy: ${LEFT}" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: load balancer and state gone"

echo "[verify] PASS — Classic ELB HealthCheck change in place, removal replaces the load balancer (#8079), destroy clean"
