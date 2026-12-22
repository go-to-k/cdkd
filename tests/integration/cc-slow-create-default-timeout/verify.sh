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
# The poll cap an ordinary Cloud Control type had before go-to-k/cdkd#8869.
OLD_CAP_SECONDS=900

fixture_vpcs() { # usage: fixture_vpcs -- ids, one per line, or a hard failure
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Vpcs[].VpcId' --output text | tr '\t' '\n' | awk 'NF'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${CLEANUP_FILES:-}" ] && rm -f ${CLEANUP_FILES}
  CLEANUP_LOG="$(mktemp)"
  if [ -f "${LOCAL_DIST}" ]; then
    # Settles a create a killed run left behind before it deletes, so it can take half an hour.
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >"${CLEANUP_LOG}" 2>&1
    CLEANUP_RC=$?
    tail -20 "${CLEANUP_LOG}"
    [ "${CLEANUP_RC}" = "0" ] || grep -q "No state found" "${CLEANUP_LOG}" || echo "WARN: 'cdkd state destroy' failed; an InfluxDB instance of this fixture may still be billed" >&2
  fi
  case "${INFLUX_ID:-}" in
    ?*) aws timestream-influxdb delete-db-instance --identifier "${INFLUX_ID}" --region "${REGION}" >/dev/null 2>&1 || true ;;
  esac
  case "${SERVICE_SECRET:-}" in
    arn:*) aws secretsmanager delete-secret --secret-id "${SERVICE_SECRET}" --region "${REGION}" --force-delete-without-recovery >/dev/null 2>&1 || true ;;
  esac
  if [ -n "${STATE_BUCKET:-}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" noncurrent || true
  fi
  for vpc in $(fixture_vpcs); do
    echo "WARN: ${vpc} of this fixture is still there; rerun '/cleanup' once its InfluxDB instance is gone" >&2
  done
  rm -f "${CLEANUP_LOG}"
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
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 |
  while IFS= read -r line; do printf '%s %s\n' "$(date +%s)" "${line}"; done | tee "${LOG}"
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
# The poll itself, not cdkd's setup or read-back around it: Cloud Control's own finish time, less
# the poll's start, which is 10 minutes or a little more before the first 'Still waiting' line.
FINISHED="$(aws cloudcontrol list-resource-requests --region "${REGION}" \
  --resource-request-status-filter Operations=CREATE,OperationStatuses=SUCCESS \
  --query "ResourceRequestStatusSummaries[?Identifier=='${INFLUX_ID}'].EventTime" --output json | jq -r '.[]' | head -1)"
FINISHED_AT="$(python3 -I -c 'import sys,datetime;v=sys.argv[1];print(int(float(v)) if v.replace(".","",1).isdigit() else int(datetime.datetime.fromisoformat(v.replace("Z","+00:00")).timestamp()))' "${FINISHED}")" || {
  echo "FAIL: phase 2: Cloud Control names no finish time for the create of ${INFLUX_ID} ('${FINISHED}')" >&2; exit 1; }
TEN_MINUTES_AT="$(sed -n "s/^\([0-9]*\) .*Still waiting for the CREATE of ${INFLUX_LID} .* after 10m.*/\1/p" <<<"${CLEAN}" | head -1)"
STARTED_AT="$(head -1 "${LOG}" | cut -d' ' -f1)"
if [ -z "${TEN_MINUTES_AT}" ] && [ $((FINISHED_AT - STARTED_AT)) -gt "${OLD_CAP_SECONDS}" ]; then
  echo "FAIL: phase 2: the create finished $((FINISHED_AT - STARTED_AT))s after the deploy began, with no 'Still waiting' line at 10m" >&2; exit 1
fi
POLL_SECONDS=0
[ -z "${TEN_MINUTES_AT}" ] || POLL_SECONDS=$((FINISHED_AT - TEN_MINUTES_AT + 600))
echo "    cdkd polled the create of ${INFLUX_LID} for at least ${POLL_SECONDS}s"

echo "==> Phase 3: destroy at default settings"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "InfluxDB instance ${INFLUX_ID} still exists after destroy" aws timestream-influxdb get-db-instance --identifier "${INFLUX_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
LEFT_VPCS="$(fixture_vpcs)"
[ -z "${LEFT_VPCS}" ] || { echo "FAIL: the VPC outlived the destroy: ${LEFT_VPCS}" >&2; exit 1; }
# Timestream made this secret, not the stack, so one left behind is no failure of the destroy.
if ! gone_probe aws secretsmanager describe-secret --secret-id "${SERVICE_SECRET}" --region "${REGION}"; then
  echo "WARN: the secret Timestream made for the instance is still there: ${SERVICE_SECRET}; deleting it" >&2
  aws secretsmanager delete-secret --secret-id "${SERVICE_SECRET}" --region "${REGION}" --force-delete-without-recovery >/dev/null
  sleep 20
  assert_gone "the secret ${SERVICE_SECRET} outlived its deletion" aws secretsmanager describe-secret --secret-id "${SERVICE_SECRET}" --region "${REGION}"
fi
INFLUX_ID=""
SERVICE_SECRET=""
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"

# Last, so a fast run still tears everything down. It is not a pass: nothing passed the old cap.
if [ "${POLL_SECONDS}" -le "${OLD_CAP_SECONDS}" ]; then
  echo "NOT EXERCISED: cdkd polled the create of ${INFLUX_LID} for ${POLL_SECONDS}s, inside the old ${OLD_CAP_SECONDS}s cap (0: no 'Still waiting' line, so under 10 minutes); rerun" >&2
  exit 1
fi
echo "[verify] PASS — cdkd polled the create of ${TYPE} for ${POLL_SECONDS}s and finished at default settings"
