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
TYPE="AWS::MSK::Cluster"
CLUSTER_NAME="cdkd-integ-cc-slow-create"
# What an ordinary type had before go-to-k/cdkd#8869. The run must pass the poll cap; whether it
# also passed the deadline is only reported, since this create took 26.8 minutes when measured.
OLD_CAP_SECONDS=900
OLD_DEADLINE_SECONDS=1800

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
# Never the caller's: cleanup acts on these.
LOG=""
# Set once no cluster of this name exists: only then is one found later this run's to delete.
CLUSTER_IS_OURS=""

fixture_vpcs() { # usage: fixture_vpcs -- ids, one per line, or a hard failure
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Vpcs[].VpcId' --output text | tr '\t' '\n' | awk 'NF'
}

cluster_arn() { # usage: cluster_arn -- the fixture cluster's ARN, or nothing
  aws kafka list-clusters-v2 --cluster-name-filter "${CLUSTER_NAME}" --region "${REGION}" \
    --query "ClusterInfoList[?ClusterName=='${CLUSTER_NAME}'].ClusterArn" --output text
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${LOG}" ] && rm -f "${LOG}"
  CLEANUP_LOG="$(mktemp)"
  if [ -f "${LOCAL_DIST}" ]; then
    # Settles a create a killed run left behind before it deletes, so it can take an hour.
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >"${CLEANUP_LOG}" 2>&1
    CLEANUP_RC=$?
    tail -20 "${CLEANUP_LOG}"
    [ "${CLEANUP_RC}" = "0" ] || grep -q "No state found" "${CLEANUP_LOG}" || echo "WARN: 'cdkd state destroy' failed; an MSK cluster of this fixture may still be billed" >&2
  fi
  if [ -n "${CLUSTER_IS_OURS}" ]; then
    LEFT_CLUSTER="$(cluster_arn)" || echo "WARN: could not list MSK clusters; check by hand that ${CLUSTER_NAME} is gone, or it stays billed" >&2
    case "${LEFT_CLUSTER}" in
      arn:*)
        aws kafka delete-cluster --cluster-arn "${LEFT_CLUSTER}" --region "${REGION}" >/dev/null 2>&1
        LEFT_STATE="$(aws kafka describe-cluster-v2 --cluster-arn "${LEFT_CLUSTER}" --region "${REGION}" --query 'ClusterInfo.State' --output text 2>&1)"
        case "${LEFT_STATE}" in
          DELETING | *NotFound*) ;;
          *) echo "WARN: ${LEFT_CLUSTER} is still there and billed (${LEFT_STATE}); delete it by hand" >&2 ;;
        esac
        ;;
    esac
  fi
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${PREFIX}" noncurrent || true
  for vpc in $(fixture_vpcs); do
    echo "WARN: ${vpc} of this fixture is still there; rerun '/cleanup' once its MSK cluster is gone" >&2
  done
  rm -f "${CLEANUP_LOG}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
EXISTING="$(cluster_arn)"
[ -z "${EXISTING}" ] || { echo "FAIL: precondition: ${EXISTING} already exists (left by an earlier run, or another one is running); delete it first" >&2; exit 1; }
CLUSTER_IS_OURS=1

LOG="$(mktemp)"

echo "==> Phase 1: deploy at default settings (about 30 minutes)"
# An array, so the flags that ran are the ones checked: a longer limit would prove nothing here.
DEPLOY=(deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes)
case " ${DEPLOY[*]} " in
  *--resource-timeout*) echo "FAIL: phase 1 premise: --resource-timeout is set; this fixture measures the defaults" >&2; exit 1 ;;
esac
set +e
node "${LOCAL_DIST}" "${DEPLOY[@]}" 2>&1 |
  while IFS= read -r line; do printf '%s %s\n' "$(date +%s)" "${line}"; done | tee "${LOG}"
RC=${PIPESTATUS[0]}
set -e
CLEAN="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG}")"
[ "${RC}" = "0" ] || { echo "FAIL: phase 1: the deploy exited ${RC} at default settings" >&2; exit 1; }

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
RECORD="$(jq -c --arg type "${TYPE}" '[.resources | to_entries[] | select(.value.resourceType == $type)] | if length == 1 then .[0] else empty end' <<<"${STATE_JSON}")"
[ -n "${RECORD}" ] || { echo "FAIL: phase 1: state does not hold exactly one ${TYPE}" >&2; exit 1; }
CLUSTER_LID="$(jq -r '.key' <<<"${RECORD}")"
CLUSTER_ARN="$(jq -r '.value.physicalId' <<<"${RECORD}")"
[ "$(jq -r '.value.provisionedBy' <<<"${RECORD}")" = "cc-api" ] || {
  echo "FAIL: phase 1 premise: ${TYPE} did not run through Cloud Control" >&2; exit 1; }
STATUS="$(aws kafka describe-cluster-v2 --cluster-arn "${CLUSTER_ARN}" --region "${REGION}" --query 'ClusterInfo.State' --output text)"
[ "${STATUS}" = "ACTIVE" ] || { echo "FAIL: phase 1: ${CLUSTER_ARN} is ${STATUS}, not ACTIVE" >&2; exit 1; }
[ "$(cluster_arn)" = "${CLUSTER_ARN}" ] || { echo "FAIL: phase 1 premise: the name lookup does not find ${CLUSTER_ARN}, so cleanup would not either" >&2; exit 1; }
[ -n "$(fixture_vpcs)" ] || { echo "FAIL: phase 1 premise: the VPC does not carry the fixture tag, so the leftover check would see nothing" >&2; exit 1; }

echo "==> Phase 2: the create outlived the old poll cap"
# The poll itself, not cdkd's setup or read-back around it: Cloud Control's own finish time, less
# the poll's start, which is 10 minutes or a little more before the first 'Still waiting' line.
to_epoch() { # usage: to_epoch <epoch or ISO time>
  python3 -I -c 'import sys,datetime;v=sys.argv[1];print(int(float(v)) if v.replace(".","",1).isdigit() else int(datetime.datetime.fromisoformat(v.replace("Z","+00:00")).timestamp()))' "$1"
}
FINISHED="$(aws cloudcontrol list-resource-requests --region "${REGION}" \
  --resource-request-status-filter Operations=CREATE,OperationStatuses=SUCCESS \
  --query "ResourceRequestStatusSummaries[?Identifier=='${CLUSTER_ARN}'].EventTime" --output json | jq -r '.[]' | head -1)"
FINISHED_AT="$(to_epoch "${FINISHED}")" || {
  echo "FAIL: phase 2: Cloud Control names no finish time for the create of ${CLUSTER_ARN} ('${FINISHED}')" >&2; exit 1; }
RUNS="$(node "${LOCAL_DIST}" events "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json)"
RUN_ID="$(jq -r '[.runs[] | select(.command == "deploy")] | sort_by(.startedAt) | last | .runId // empty' <<<"${RUNS}")"
[ -n "${RUN_ID}" ] || { echo "FAIL: phase 2: no deploy run in cdkd events: ${RUNS}" >&2; exit 1; }
STARTED="$(node "${LOCAL_DIST}" events "${STACK}" --run "${RUN_ID}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json |
  jq -r --arg lid "${CLUSTER_LID}" '[.[] | select(.eventType == "RESOURCE_STARTED" and .logicalId == $lid)] | first | .timestamp // empty')"
STARTED_AT="$(to_epoch "${STARTED}")" || {
  echo "FAIL: phase 2: the run's events lack the start of ${CLUSTER_LID} ('${STARTED}')" >&2; exit 1; }
CREATE_SECONDS=$((FINISHED_AT - STARTED_AT))
TEN_MINUTES_AT="$(sed -n "s/^\([0-9]*\) .*Still waiting for the CREATE of ${CLUSTER_LID} .* after 10m.*/\1/p" <<<"${CLEAN}" | head -1)"
POLL_SECONDS=0
[ -z "${TEN_MINUTES_AT}" ] || POLL_SECONDS=$((FINISHED_AT - TEN_MINUTES_AT + 600))
echo "    cdkd polled the create of ${CLUSTER_LID} for at least ${POLL_SECONDS}s; the create took ${CREATE_SECONDS}s"

echo "==> Phase 3: destroy at default settings"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "MSK cluster ${CLUSTER_ARN} still exists after destroy" aws kafka describe-cluster-v2 --cluster-arn "${CLUSTER_ARN}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
LEFT_VPCS="$(fixture_vpcs)"
[ -z "${LEFT_VPCS}" ] || { echo "FAIL: the VPC outlived the destroy: ${LEFT_VPCS}" >&2; exit 1; }
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"

# Last, so that either verdict still tears everything down.
if [ -z "${TEN_MINUTES_AT}" ] && [ "${CREATE_SECONDS}" -gt 660 ]; then
  echo "FAIL: phase 2: the create of ${CLUSTER_LID} took ${CREATE_SECONDS}s, with no 'Still waiting' line at 10m" >&2
  exit 1
fi
if [ "${POLL_SECONDS}" -le "${OLD_CAP_SECONDS}" ]; then
  echo "NOT EXERCISED: cdkd polled the create of ${CLUSTER_LID} for ${POLL_SECONDS}s, inside the old ${OLD_CAP_SECONDS}s poll cap; rerun" >&2
  exit 1
fi
PASSED_DEADLINE="no"
[ "${POLL_SECONDS}" -le "${OLD_DEADLINE_SECONDS}" ] || PASSED_DEADLINE="yes"
echo "    also past the old ${OLD_DEADLINE_SECONDS}s deadline: ${PASSED_DEADLINE} (information only)"
echo "[verify] PASS — cdkd polled the create of ${TYPE} for ${POLL_SECONDS}s and finished at default settings"
