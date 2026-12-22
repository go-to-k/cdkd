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
. ../s3-versions.sh

STACK="CdkdCcSlowCreateDefaultTimeoutExample"
REGION="${AWS_REGION:-us-east-1}"
FIXTURE_TAG="cc-slow-create-default-timeout"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
TYPE="AWS::Timestream::InfluxDBInstance"
# The poll cap an ordinary Cloud Control type had before go-to-k/cdkd#8869 is 900 s. The measured
# duration also holds cdkd's own setup and read-back, so ask for 45 s more than the cap.
MIN_CREATE_SECONDS=945

fixture_vpcs() { # usage: fixture_vpcs -- ids, one per line, or a hard failure
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Vpcs[].VpcId' --output text | tr '\t' '\n' | awk 'NF'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${CLEANUP_FILES:-}" ] && rm -f ${CLEANUP_FILES}
  if [ -f "${LOCAL_DIST}" ]; then
    # Settles a create a killed run left behind before it deletes, so it can take half an hour.
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes 2>&1 | tail -20
    [ "${PIPESTATUS[0]}" = "0" ] || echo "WARN: 'cdkd state destroy' failed; an InfluxDB instance of this fixture may still be billed" >&2
  fi
  case "${INFLUX_ID:-}" in
    ?*) aws timestream-influxdb delete-db-instance --identifier "${INFLUX_ID}" --region "${REGION}" >/dev/null 2>&1 || true ;;
  esac
  if [ -n "${STATE_BUCKET:-}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" noncurrent || true
  fi
  for vpc in $(fixture_vpcs); do
    echo "WARN: ${vpc} of this fixture is still there; rerun '/cleanup' once its InfluxDB instance is gone" >&2
  done
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

LOG="$(mktemp)"
CLEANUP_FILES="${LOG}"

echo "==> Phase 1: deploy at default settings (about 20 minutes)"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${LOG}"
RC=${PIPESTATUS[0]}
set -e
CLEAN="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG}")"
[ "${RC}" = "0" ] || { echo "FAIL: phase 1: the deploy exited ${RC} at default settings" >&2; exit 1; }

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
RECORD="$(jq -c --arg type "${TYPE}" '[.resources | to_entries[] | select(.value.resourceType == $type)] | if length == 1 then .[0] else empty end' <<<"${STATE_JSON}")"
[ -n "${RECORD}" ] || { echo "FAIL: phase 1: state does not hold exactly one ${TYPE}" >&2; exit 1; }
INFLUX_LID="$(jq -r '.key' <<<"${RECORD}")"
INFLUX_ID="$(jq -r '.value.physicalId' <<<"${RECORD}")"
[ "$(jq -r '.value.provisionedBy' <<<"${RECORD}")" = "cc-api" ] || {
  echo "FAIL: phase 1 premise: ${TYPE} did not run through Cloud Control" >&2; exit 1; }
STATUS="$(aws timestream-influxdb get-db-instance --identifier "${INFLUX_ID}" --region "${REGION}" --query 'status' --output text)"
[ "${STATUS}" = "AVAILABLE" ] || { echo "FAIL: phase 1: ${INFLUX_ID} is ${STATUS}, not AVAILABLE" >&2; exit 1; }

[ -n "$(fixture_vpcs)" ] || { echo "FAIL: phase 1 premise: the VPC does not carry the fixture tag, so the leftover check would see nothing" >&2; exit 1; }
SERVICE_SECRET="$(aws timestream-influxdb get-db-instance --identifier "${INFLUX_ID}" --region "${REGION}" --query 'influxAuthParametersSecretArn' --output text)"
case "${SERVICE_SECRET}" in arn:*) ;; *) echo "FAIL: phase 1 premise: no service-made secret on ${INFLUX_ID} ('${SERVICE_SECRET}')" >&2; exit 1 ;; esac
aws secretsmanager describe-secret --secret-id "${SERVICE_SECRET}" --region "${REGION}" --query 'Name' --output text

echo "==> Phase 2: the create outlived the old cap"
EVENTS="$(node "${LOCAL_DIST}" events "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json)"
CREATE_MS="$(jq -r --arg id "${INFLUX_LID}" '[.. | objects | select(.eventType? == "RESOURCE_SUCCEEDED" and .operation? == "CREATE" and .logicalId? == $id) | .durationMs] | last // empty' <<<"${EVENTS}")"
case "${CREATE_MS}" in
  '' | *[!0-9]*) echo "FAIL: phase 2: no create duration for ${INFLUX_LID} in 'cdkd events' ('${CREATE_MS}')" >&2; exit 1 ;;
esac
CREATE_SECONDS=$((CREATE_MS / 1000))
echo "    ${INFLUX_LID} was created in ${CREATE_SECONDS}s"
if [ "${CREATE_SECONDS}" -ge 660 ]; then
  grep -q "Still waiting for the CREATE of ${INFLUX_LID} (${TYPE}) after 10m" <<<"${CLEAN}" || {
    echo "FAIL: phase 2: no 'Still waiting' line in a ${CREATE_SECONDS}s create" >&2; exit 1; }
fi

echo "==> Phase 3: destroy at default settings"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "InfluxDB instance ${INFLUX_ID} still exists after destroy" aws timestream-influxdb get-db-instance --identifier "${INFLUX_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
LEFT_VPCS="$(fixture_vpcs)"
[ -z "${LEFT_VPCS}" ] || { echo "FAIL: the VPC outlived the destroy: ${LEFT_VPCS}" >&2; exit 1; }
# Timestream made this secret, not the stack, so one left behind is no failure of the destroy.
if ! gone_probe aws secretsmanager describe-secret --secret-id "${SERVICE_SECRET}" --region "${REGION}"; then
  echo "WARN: the secret Timestream made for the instance is still there: ${SERVICE_SECRET}; deleting it" >&2
  aws secretsmanager delete-secret --secret-id "${SERVICE_SECRET}" --region "${REGION}" --force-delete-without-recovery >/dev/null 2>&1 || true
fi
INFLUX_ID=""
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"

# Last, so a fast run still tears everything down. It is not a pass: nothing passed the old cap.
if [ "${CREATE_SECONDS}" -lt "${MIN_CREATE_SECONDS}" ]; then
  echo "NOT EXERCISED: AWS created ${INFLUX_LID} in ${CREATE_SECONDS}s, not clearly past the old 900s cap; rerun" >&2
  exit 1
fi
echo "[verify] PASS — ${TYPE} took ${CREATE_SECONDS}s to create and finished at default settings"
