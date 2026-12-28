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

STACK="CdkdNestedCleanupAtRootExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_PREFIX="cdkd/${STACK}~"
G1="cdkd-ncar-g1"
G2="cdkd-ncar-g2"
SCHEDULE="cdkd-ncar-schedule"
BUS_PREFIX="cdkd-ncar-bus-"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

bus_names() {
  aws events list-event-buses --name-prefix "${BUS_PREFIX}" --region "${REGION}" \
    --query 'sort(EventBuses[].Name)' --output text | tr '\t' ' '
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  local g
  for g in "${G1}" "${G2}"; do
    aws scheduler delete-schedule --name "${SCHEDULE}" --group-name "${g}" --region "${REGION}" >/dev/null 2>&1 || true
    aws scheduler delete-schedule-group --name "${g}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  local pair bus rule
  for pair in childroot siblings grandroot childgrand rootgrand rootchild new; do
    bus="${BUS_PREFIX}${pair}"
    for rule in $(aws events list-rules --event-bus-name "${bus}" --region "${REGION}" --query 'Rules[].Name' --output text 2>/dev/null); do
      aws events delete-rule --name "${rule}" --event-bus-name "${bus}" --region "${REGION}" >/dev/null 2>&1 || true
    done
    aws events delete-event-bus --name "${bus}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
    # The child prefix sweep must never widen past this fixture's children.
    case "${CHILD_PREFIX}" in
      cdkd/CdkdNestedCleanupAtRootExample~)
        aws s3 rm "s3://${STATE_BUCKET}/${CHILD_PREFIX}" --recursive >/dev/null 2>&1 || true
        ;;
      *)
        echo "    teardown sweep refused: child prefix '${CHILD_PREFIX}' is not this fixture's" >&2
        ;;
    esac
  fi
  [ -n "${P2_LOG:-}" ] && rm -f "${P2_LOG}"
  [ -n "${P3_LOG:-}" ] && rm -f "${P3_LOG}"
  [ -n "${P3B_LOG:-}" ] && rm -f "${P3B_LOG}"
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

schedule_created_in() {
  aws scheduler get-schedule --name "${SCHEDULE}" --group-name "$1" --region "${REGION}" \
    --query 'CreationDate' --output text
}
child_b_state_key() {
  aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "${CHILD_PREFIX}ChildB" \
    --query "Contents[?ends_with(Key, '/${REGION}/state.json')].Key | [0]" --output text
}
child_b_queue_url() {
  local key
  key="$(child_b_state_key)" || return 1
  aws s3 cp "s3://${STATE_BUCKET}/${key}" - --region "${REGION}" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const found = Object.values(JSON.parse(s).resources).filter((r) => r.resourceType === "AWS::SQS::Queue");
      if (found.length !== 1) { console.error("expected one queue record, got " + found.length); process.exit(1); }
      console.log(found[0].physicalId);
    });'
}

echo "==> Phase 1: deploy group ${G1} (child A) and schedule ${SCHEDULE} (child B)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
CREATED_P1="$(schedule_created_in "${G1}")"
if [ -z "${CREATED_P1}" ] || [ "${CREATED_P1}" = "None" ]; then
  echo "FAIL: schedule ${SCHEDULE} has no CreationDate in ${G1} after Phase 1" >&2
  exit 1
fi
echo "    schedule is in ${G1} (created ${CREATED_P1})"
OLD_BUSES="$(bus_names)"
if [ "$(wc -w <<<"${OLD_BUSES}" | tr -d ' ')" -ne 6 ]; then
  echo "FAIL: expected six buses after Phase 1, got: ${OLD_BUSES}" >&2
  exit 1
fi

echo "==> Phase 2: rename the group without --replace (child B refuses, the parent rolls back)"
P2_LOG="$(mktemp -t cdkd-ncar-p2.XXXXXX)"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_FAIL CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes >"${P2_LOG}" 2>&1
P2_RC=$?
set -e
cat "${P2_LOG}"
P2_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${P2_LOG}")"
if [ "${P2_RC}" -eq 0 ]; then
  echo "FAIL: Phase 2 deploy succeeded, but child B's schedule should have refused its GroupName change" >&2
  exit 1
fi
if ! grep -qE 'Replacing Group[0-9A-F]+ \(AWS::Scheduler::ScheduleGroup\)' <<<"${P2_PLAIN}"; then
  echo "FAIL: Phase 2 never replaced the group; the deferred delete was not exercised" >&2
  exit 1
fi
if ! grep -qF 'GroupName cannot be changed this way on an existing resource' <<<"${P2_PLAIN}"; then
  echo "FAIL: Phase 2 did not fail on child B's schedule refusing its GroupName change" >&2
  exit 1
fi

if gone_probe aws scheduler get-schedule-group --name "${G1}" --region "${REGION}"; then
  echo "FAIL: group ${G1} is gone after the rollback" >&2
  exit 1
fi
if gone_probe aws scheduler get-schedule --name "${SCHEDULE}" --group-name "${G1}" --region "${REGION}"; then
  echo "FAIL: schedule ${SCHEDULE} is gone from ${G1} after the rollback (issue #6398)" >&2
  exit 1
fi
CREATED_P2="$(schedule_created_in "${G1}")"
if [ "${CREATED_P2}" != "${CREATED_P1}" ]; then
  echo "FAIL: schedule ${SCHEDULE} in ${G1} was re-created (CreationDate ${CREATED_P1} -> ${CREATED_P2}): child A's cleanup deleted it with the old group (issue #6398)" >&2
  exit 1
fi
echo "    the original schedule survived in ${G1}"
assert_gone "group ${G2} left behind by the rollback" aws scheduler get-schedule-group --name "${G2}" --region "${REGION}"
echo "    ${G2} removed by the rollback"
if grep -qF 'Deleting the replaced resources of nested stack' <<<"${P2_PLAIN}"; then
  echo "FAIL: a nested stack's cleanup ran although the root deploy failed" >&2
  exit 1
fi
if ! grep -qF 'is deleted after the rest of the deploy succeeds' <<<"${P2_PLAIN}"; then
  echo "FAIL: no line saying the old group's delete waits for the deploy" >&2
  exit 1
fi
rm -f "${P2_LOG}"

echo "==> Phase 3: rename the group with --replace (succeeds)"
P3_LOG="$(mktemp -t cdkd-ncar-p3.XXXXXX)"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_FAIL CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes --replace >"${P3_LOG}" 2>&1
P3_RC=$?
set -e
cat "${P3_LOG}"
P3_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${P3_LOG}")"
if [ "${P3_RC}" -ne 0 ]; then
  echo "FAIL: Phase 3 deploy failed (rc=${P3_RC})" >&2
  exit 1
fi
CREATED_P3="$(schedule_created_in "${G2}")"
if [ -z "${CREATED_P3}" ] || [ "${CREATED_P3}" = "None" ]; then
  echo "FAIL: schedule ${SCHEDULE} not found in ${G2} after Phase 3" >&2
  exit 1
fi
assert_gone "old group ${G1} still exists after the replacement" aws scheduler get-schedule-group --name "${G1}" --region "${REGION}"
echo "    schedule moved to ${G2}; ${G1} deleted"
SCHEDULE_LINE="$(grep -nE 'Schedule[0-9A-F]+ \(AWS::Scheduler::Schedule\) (was )?replaced|replacing \(DELETE → CREATE\)' <<<"${P3_PLAIN}" | grep -F 'Schedule' | tail -n 1 | cut -d: -f1 || true)"
CLEANUP_LINE="$(grep -nF "Deleting the replaced resources of nested stack ${STACK}~ChildA" <<<"${P3_PLAIN}" | head -n 1 | cut -d: -f1 || true)"
if [ -z "${SCHEDULE_LINE}" ]; then
  echo "FAIL: Phase 3 never replaced child B's schedule" >&2
  exit 1
fi
if [ -z "${CLEANUP_LINE}" ]; then
  echo "FAIL: Phase 3 printed no cleanup line naming child A's nested stack" >&2
  exit 1
fi
if [ "${CLEANUP_LINE}" -le "${SCHEDULE_LINE}" ]; then
  echo "FAIL: child A's cleanup (line ${CLEANUP_LINE}) ran before child B's schedule moved (line ${SCHEDULE_LINE})" >&2
  exit 1
fi
echo "    the old group was deleted at the root's cleanup, after the schedule moved"
QUEUE_URL="$(child_b_queue_url)"
rm -f "${P3_LOG}"

echo "==> Phase 3b: move every rule to a new bus and drop the old buses (issue #9633)"
P3B_LOG="$(mktemp -t cdkd-ncar-p3b.XXXXXX)"
set +e
env -u CDKD_TEST_FAIL CDKD_TEST_UPDATE=true CDKD_TEST_BUSES_MOVED=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P3B_LOG}" 2>&1
P3B_RC=$?
set -e
cat "${P3B_LOG}"
if [ "${P3B_RC}" -ne 0 ]; then
  echo "FAIL: Phase 3b deploy exited ${P3B_RC}: a bus was deleted while an old rule in another stack still used it (issue #9633)" >&2
  exit 1
fi
if grep -qF 'refuses to delete an event bus that has rules' "${P3B_LOG}"; then
  echo "FAIL: AWS refused a bus delete in Phase 3b, so the cleanup order was wrong (issue #9633)" >&2
  exit 1
fi
BUSES_LEFT="$(bus_names)"
if [ "${BUSES_LEFT}" != "${BUS_PREFIX}new" ]; then
  echo "FAIL: expected only ${BUS_PREFIX}new after Phase 3b, got: ${BUSES_LEFT}" >&2
  exit 1
fi
MOVED_RULES="$(aws events list-rules --event-bus-name "${BUS_PREFIX}new" --region "${REGION}" --query 'length(Rules)' --output text)"
if [ "${MOVED_RULES}" != "6" ]; then
  echo "FAIL: expected six rules on ${BUS_PREFIX}new, got ${MOVED_RULES}" >&2
  exit 1
fi
rm -f "${P3B_LOG}"
echo "    six rules moved, six old buses deleted in one deploy"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "schedule ${SCHEDULE} still exists after destroy" aws scheduler get-schedule --name "${SCHEDULE}" --group-name "${G2}" --region "${REGION}"
assert_gone "group ${G2} still exists after destroy" aws scheduler get-schedule-group --name "${G2}" --region "${REGION}"
assert_gone "group ${G1} still exists after destroy" aws scheduler get-schedule-group --name "${G1}" --region "${REGION}"
assert_gone "target queue ${QUEUE_URL} still exists after destroy" aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}"
BUSES_LEFT="$(bus_names)"
if [ -n "${BUSES_LEFT}" ]; then
  echo "FAIL: buses left after destroy: ${BUSES_LEFT}" >&2
  exit 1
fi
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CHILD_KEYS="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "${CHILD_PREFIX}" \
  --query "Contents[?ends_with(Key, '/state.json')].Key" --output text)"
if [ -n "${CHILD_KEYS}" ] && [ "${CHILD_KEYS}" != "None" ]; then
  echo "FAIL: nested child state records left after destroy: ${CHILD_KEYS}" >&2
  exit 1
fi
echo "    groups, schedule, queue and every cdkd state record removed"

echo "[verify] PASS — a nested child's replaced schedule group is deleted only after the root deploy succeeds, so a failed root keeps the schedules, and old buses go after the rules other stacks had on them"
