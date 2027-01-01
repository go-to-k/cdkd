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

REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DMS_SUFFIX="r$(date +%s | tail -c 7)$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
export DMS_SUFFIX
# Run-unique, so cleanup's `state destroy` can never reach another run's record.
STACK="CdkdDmsReplicationInstanceResize-${DMS_SUFFIX}"
export DMS_STACK="${STACK}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
NAME="cdkd-dms-${DMS_SUFFIX}"

instance_field() { # usage: instance_field <JMESPath>
  aws dms describe-replication-instances --region "${REGION}" \
    --query "ReplicationInstances[?ReplicationInstanceIdentifier=='${NAME}'] | [0].$1" --output text
}

state_destroy() {
  [ ! -f "${LOCAL_DIST}" ] || node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1
}

stop_poller() {
  [ -z "${POLLER:-}" ] || kill "${POLLER}" 2>/dev/null || true
  [ -z "${SEEN:-}" ] || rm -f "${SEEN}"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  stop_poller
  local destroyed=0
  state_destroy || destroyed=1
  local arn
  arn=$(instance_field ReplicationInstanceArn 2>/dev/null)
  if [ -n "${arn}" ] && [ "${arn}" != "None" ]; then
    # DMS refuses to delete an instance that it still changes.
    for _ in $(seq 1 160); do
      aws dms delete-replication-instance --replication-instance-arn "${arn}" --region "${REGION}" >/dev/null 2>&1
      (gone_probe aws dms describe-replication-instances --filters "Name=replication-instance-arn,Values=${arn}" --region "${REGION}") && break
      sleep 15
    done
    # What the instance still used: the subnet group, the VPC, the role.
    destroyed=0
    state_destroy || destroyed=1
  fi
  aws dms delete-replication-subnet-group --replication-subnet-group-identifier "${NAME}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    # The record names what a failed destroy left.
    if [ "${destroyed}" = "0" ] || (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    else
      echo "FAIL: the cleanup could not delete everything; the state of ${STACK} is kept" >&2
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
DMS_CREATE_ROLE=0
if gone_probe aws iam get-role --role-name dms-vpc-role; then DMS_CREATE_ROLE=1; fi
export DMS_CREATE_ROLE

run() { # usage: run <phase> <command> [args...]
  local phase="$1" command="$2"
  shift 2
  DMS_PHASE="${phase}" node "${LOCAL_DIST}" "${command}" "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@"
}
assert_instance() { # usage: assert_instance <when>
  local got
  got=$(instance_field '[ReplicationInstanceStatus, ReplicationInstanceClass] | join(`,`, @)') || return 1
  [ "${got}" = "available,dms.t3.small" ] || { echo "FAIL: #9959: $1: the instance is '${got}', expected 'available,dms.t3.small'" >&2; exit 1; }
}

echo "==> Deploy (phase 1: create)"
run 1 deploy --yes
ARN=$(instance_field ReplicationInstanceArn)
[ -n "${ARN}" ] && [ "${ARN}" != "None" ] || { echo "FAIL: phase 1 created no instance named ${NAME}" >&2; exit 1; }
assert_instance "phase 1"
echo "    OK: ${NAME} created"

echo "==> Deploy (phase 2: a larger class, then another resource fails)"
# The class AWS held during the deploy: the rollback leaves no other trace of a resize that landed.
SEEN="$(mktemp)"
( while [ -f "${SEEN}" ]; do instance_field ReplicationInstanceClass >>"${SEEN}" 2>/dev/null || true; sleep 10; done ) &
POLLER=$!
set +e
OUT=$(run 2 deploy --yes 2>&1)
RC=$?
set -e
CLASSES="$(cat "${SEEN}")"
stop_poller
echo "${OUT}"
[ "${RC}" != "0" ] || { echo "FAIL: phase 2 succeeded, although its parameter is invalid" >&2; exit 1; }
grep -qE 'Instance.*updated' <<<"${OUT}" || { echo "FAIL: #9959: the resize failed" >&2; exit 1; }
grep -qF 'dms.t3.medium' <<<"${CLASSES}" || { echo "FAIL: #9959: AWS never held the larger class" >&2; exit 1; }
grep -qF 'DMS still applies the change' <<<"${OUT}" || { echo "FAIL: premise: DMS was done before the handler stopped waiting, so nothing was tested" >&2; exit 1; }
if grep -qF 'Rollback failed' <<<"${OUT}"; then
  echo "FAIL: #9959: the rollback of the resize failed" >&2
  exit 1
fi
[ "$(instance_field ReplicationInstanceArn)" = "${ARN}" ] || { echo "FAIL: #9959: the instance was replaced" >&2; exit 1; }
assert_instance "the rollback of phase 2"
echo "    OK: the instance was resized and resized back"

echo "==> Diff (the first template)"
set +e
OUT=$(run 1 diff --fail 2>&1)
RC=$?
set -e
echo "${OUT}"
[ "${RC}" = "0" ] || { echo "FAIL: #9959: diff exited ${RC} after the rollback" >&2; exit 1; }
echo "    OK: no difference is left"

echo "==> Destroy"
DMS_PHASE=1 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "${NAME} still exists after destroy" aws dms describe-replication-instances --filters "Name=replication-instance-arn,Values=${ARN}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state remains after destroy" >&2
  exit 1
fi
echo "    OK: instance and state gone"
trap - EXIT INT TERM
cleanup
# Must run after cleanup: its `aws s3 rm` of each key writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "dms-replication-instance-resize state teardown"
echo ""
echo "[verify] PASS — dms-replication-instance-resize"
