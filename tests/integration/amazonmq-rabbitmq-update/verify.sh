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
RMQ_SUFFIX="r$(date +%s | tail -c 7)$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
export RMQ_SUFFIX
# Run-unique, so cleanup's `state destroy` can never reach another run's record.
STACK="CdkdAmazonmqRabbitmqUpdate-${RMQ_SUFFIX}"
export RMQ_STACK="${STACK}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
NAME="cdkd-rmq-${RMQ_SUFFIX}"

broker_ids() {
  aws mq list-brokers --region "${REGION}" --query "BrokerSummaries[?BrokerName=='${NAME}'].BrokerId" --output text
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  for id in $(broker_ids 2>/dev/null); do
    # AWS refuses to delete a broker that is being created, and a configuration a broker still uses.
    for _ in $(seq 1 120); do
      aws mq delete-broker --broker-id "${id}" --region "${REGION}" >/dev/null 2>&1
      # A subshell: an unclear answer ends gone_probe with an exit.
      (gone_probe aws mq describe-broker --broker-id "${id}" --region "${REGION}") && break
      sleep 15
    done
  done
  # Amazon MQ creates the broker's log groups itself and keeps them after the broker.
  if [ -n "${BROKER:-}" ]; then
    for group in $(aws logs describe-log-groups --log-group-name-prefix "/aws/amazonmq/broker/${BROKER}/" --region "${REGION}" --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
      aws logs delete-log-group --log-group-name "${group}" --region "${REGION}" >/dev/null 2>&1
    done
  fi
  for id in $(aws mq list-configurations --region "${REGION}" --query "Configurations[?Name=='${NAME}'].Id" --output text 2>/dev/null); do
    aws mq delete-configuration --configuration-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  aws secretsmanager delete-secret --secret-id "${NAME}" --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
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
echo "==> Pre-run cleanup"; cleanup

run() { # usage: run <phase> <command> [args...]
  local phase="$1" command="$2"
  shift 2
  RMQ_PHASE="${phase}" node "${LOCAL_DIST}" "${command}" "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@"
}
broker_field() { # usage: broker_field <JMESPath>
  aws mq describe-broker --broker-id "${BROKER}" --region "${REGION}" --query "$1" --output text
}
assert_updated() { # usage: assert_updated <when>
  local want
  want=$(aws mq describe-configuration --configuration-id "${CONFIGURATION}" --region "${REGION}" --query LatestRevision.Revision --output text) || return 1
  local got
  got=$(broker_field '[Configurations.Current.Revision, Logs.General, MaintenanceWindowStartTime.DayOfWeek] | join(`,`, [to_string([0]), to_string([1]), [2]])') || return 1
  [ "${want}" -gt "${FIRST_REVISION}" ] || { echo "FAIL: $1: the configuration is still at revision ${want}" >&2; exit 1; }
  [ "${got}" = "${want},true,TUESDAY" ] || { echo "FAIL: $1: the broker holds '${got}', expected '${want},true,TUESDAY'" >&2; exit 1; }
}

assert_first() { # usage: assert_first <when>
  local got
  got=$(broker_field '[Logs.General, MaintenanceWindowStartTime.DayOfWeek] | join(`,`, [to_string([0]), [1]])') || return 1
  [ "${got}" = "false,MONDAY" ] || { echo "FAIL: #9953: $1: the broker holds '${got}', expected 'false,MONDAY'" >&2; exit 1; }
}

echo "==> Deploy (phase 1: create)"
run 1 deploy --yes
BROKER=$(broker_ids)
[ -n "${BROKER}" ] && [ "${BROKER}" != "None" ] || { echo "FAIL: phase 1 created no broker named ${NAME}" >&2; exit 1; }
CONFIGURATION=$(broker_field Configurations.Current.Id)
FIRST_REVISION=$(broker_field Configurations.Current.Revision)
DAY=$(broker_field MaintenanceWindowStartTime.DayOfWeek)
[ "${DAY}" = "MONDAY" ] || { echo "FAIL: phase 1: the maintenance window is on '${DAY}', expected MONDAY" >&2; exit 1; }
echo "    OK: ${NAME} created"

echo "==> Deploy (phase 2: configuration, logs and maintenance window change, the user does not)"
run 2 deploy --yes
[ "$(broker_ids)" = "${BROKER}" ] || { echo "FAIL: #9953: phase 2 replaced the broker" >&2; exit 1; }
assert_updated "#9953: phase 2"
echo "    OK: the broker took the update"

echo "==> Deploy (phase 3: another user, which AWS refuses, as under CloudFormation)"
set +e
OUT=$(run 3 deploy --yes 2>&1)
RC=$?
set -e
echo "${OUT}"
[ "${RC}" != "0" ] || { echo "FAIL: phase 3 succeeded, although AWS cannot change a RabbitMQ user" >&2; exit 1; }
grep -qF 'Users cannot be specified' <<<"${OUT}" || { echo "FAIL: phase 3 failed without the refusal of Users" >&2; exit 1; }
grep -qF 'Rollback failed' <<<"${OUT}" && { echo "FAIL: #9953: phase 3: the rollback failed" >&2; exit 1; }
echo "    OK: the refusal is reported and the update is rolled back"

echo "==> Deploy (phase 2 again: the failed user must not go out again)"
run 2 deploy --yes
assert_updated "#9953: phase 2 after the refused user"
set +e
OUT=$(run 2 diff --fail 2>&1)
RC=$?
set -e
echo "${OUT}"
[ "${RC}" = "0" ] || { echo "FAIL: #9953: diff exited ${RC} after the template went back" >&2; exit 1; }
echo "    OK: the stack is settled again"

echo "==> Deploy (phase 1 again: the first template)"
run 1 deploy --yes
assert_first "phase 1 again"
echo "    OK: the first template is back"

echo "==> Deploy (phase 4: the broker updates, then another resource fails)"
set +e
OUT=$(run 4 deploy --yes 2>&1)
RC=$?
set -e
echo "${OUT}"
[ "${RC}" != "0" ] || { echo "FAIL: phase 4 succeeded, although its parameter is invalid" >&2; exit 1; }
grep -qF 'Rollback failed' <<<"${OUT}" && { echo "FAIL: #9953: phase 4: the rollback failed" >&2; exit 1; }
grep -qE 'Broker.*updated' <<<"${OUT}" || { echo "FAIL: phase 4 failed before the broker was updated" >&2; exit 1; }
grep -qE 'Boom' <<<"${OUT}" || { echo "FAIL: phase 4 failed on something else than its parameter" >&2; exit 1; }
assert_first "the rollback of phase 4"
echo "    OK: a completed update is rolled back"

echo "==> Drift (the maintenance window changed by hand)"
aws mq update-broker --broker-id "${BROKER}" --region "${REGION}" \
  --maintenance-window-start-time DayOfWeek=FRIDAY,TimeOfDay=03:00,TimeZone=UTC >/dev/null
for _ in $(seq 1 20); do
  [ "$(broker_field MaintenanceWindowStartTime.DayOfWeek)" != "FRIDAY" ] || break
  sleep 6
done
[ "$(broker_field MaintenanceWindowStartTime.DayOfWeek)" = "FRIDAY" ] || { echo "FAIL: AWS did not take the change made by hand" >&2; exit 1; }
run 1 drift --revert --yes
assert_first "drift --revert"
echo "    OK: the change made by hand is reverted"

echo "==> Destroy"
RMQ_PHASE=1 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "${BROKER} still exists after destroy" aws mq describe-broker --broker-id "${BROKER}" --region "${REGION}"
assert_gone "${CONFIGURATION} still exists after destroy" aws mq describe-configuration --configuration-id "${CONFIGURATION}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state remains after destroy" >&2
  exit 1
fi
echo "    OK: broker, configuration and state gone"
trap - EXIT INT TERM
cleanup
# Must run after cleanup: its `aws s3 rm` of each key writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "amazonmq-rabbitmq-update state teardown"
echo ""
echo "[verify] PASS — amazonmq-rabbitmq-update"
