#!/usr/bin/env bash
# A deploy force-quit while Cloud Control runs its update: AWS applies the update later. The next
# deploy must put the table back, and a rollback and a destroy must wait the update out.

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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

cd "$(dirname "$0")"

STACK="CdkdCcForceQuitUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
PREFIX="cdkd/${STACK}/${REGION}"
JOURNAL_KEY="${PREFIX}/rollback-journal.json"
HANDLER_STACK="CdkdForceQuitHandlerExample"
HANDLER_PREFIX="cdkd/${HANDLER_STACK}/${REGION}"
HANDLER_JOURNAL_KEY="${HANDLER_PREFIX}/rollback-journal.json"
PARAMETER="/cdkd-integ/cc-force-quit-update"
HANDLER="cdkd-integ-force-quit-handler"
KEYSPACE="cdkd_cc_force_quit_update"
TABLE="items"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR=""
DEPLOY_PID=""

cleanup() {
  echo "==> Cleanup: dropping any leftover deploy, lock, stack and state"
  set +eu
  if [ -n "${DEPLOY_PID}" ] && kill -0 "${DEPLOY_PID}" 2>/dev/null; then
    kill -KILL "${DEPLOY_PID}" 2>/dev/null
    wait "${DEPLOY_PID}" 2>/dev/null
  fi
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    for stack in "${STACK}" "${HANDLER_STACK}"; do
      node "${LOCAL_DIST}" force-unlock "${stack}" --state-bucket "${STATE_BUCKET}" \
        --stack-region "${REGION}" --yes >/dev/null 2>&1
      node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}/${REGION}/" --recursive >/dev/null 2>&1
    done
  fi
  for _ in $(seq 1 30); do
    [ "$(aws keyspaces list-keyspaces --region "${REGION}" \
      --query "length(keyspaces[?keyspaceName=='${KEYSPACE}'])" --output text)" = "0" ] && break
    aws keyspaces delete-table --keyspace-name "${KEYSPACE}" --table-name "${TABLE}" \
      --region "${REGION}" >/dev/null 2>&1
    aws keyspaces delete-keyspace --keyspace-name "${KEYSPACE}" --region "${REGION}" >/dev/null 2>&1
    sleep 4
  done
  [ "$(aws keyspaces list-keyspaces --region "${REGION}" \
    --query "length(keyspaces[?keyspaceName=='${KEYSPACE}'])" --output text)" = "0" ] ||
    echo "WARN: the keyspace ${KEYSPACE} may still exist in ${REGION}" >&2
  if aws lambda delete-function --function-name "${HANDLER}" --region "${REGION}" >/dev/null 2>&1; then
    echo "WARN: ${HANDLER} outlived its stack in ${REGION}; its role may have too" >&2
    # A handler still at work writes the parameter at its end.
    sleep 30
  fi
  aws ssm delete-parameter --name "${PARAMETER}" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "/aws/lambda/${HANDLER}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${LOG_DIR}" ] && rm -rf "${LOG_DIR}"
  set -eu
}

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup
LOG_DIR="$(mktemp -d)"

ttl() {
  aws keyspaces get-table --keyspace-name "${KEYSPACE}" --table-name "${TABLE}" \
    --region "${REGION}" --query defaultTimeToLive --output text
}
assert_ttl() { # usage: assert_ttl <label> <expected>
  local got
  got="$(ttl)"
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1: the table's default TTL is ${got}, expected $2" >&2
    exit 1
  fi
  echo "    OK: $1: default TTL $2"
}
# The table's own status: listing Cloud Control's requests is throttled in a busy account.
updating() {
  [ "$(aws keyspaces get-table --keyspace-name "${KEYSPACE}" --table-name "${TABLE}" \
    --region "${REGION}" --query status --output text)" = "UPDATING" ]
}
# The interrupted update can end before cdkd's next call. Starts another one once it has, so that
# call meets a running update every time.
hold_table() { # usage: hold_table <label>
  local waited=0
  until aws cloudcontrol update-resource --region "${REGION}" --type-name AWS::Cassandra::Table \
    --identifier "${KEYSPACE}|${TABLE}" \
    --patch-document '[{"op":"replace","path":"/DefaultTimeToLive","value":5400}]' \
    >/dev/null 2>"${LOG_DIR}/hold.err"; do
    if ! grep -q "Concurrent operation found" "${LOG_DIR}/hold.err" || [ "${waited}" -ge 90 ]; then
      echo "FAIL: $1: premise: could not start another update of the table" >&2
      cat "${LOG_DIR}/hold.err" >&2
      exit 1
    fi
    sleep 2
    waited=$((waited + 2))
  done
}
assert_waited() { # usage: assert_waited <label> <log>
  if ! grep -q "another Cloud Control operation still runs on it" "$2"; then
    echo "FAIL: $1 did not wait for the running update" >&2
    exit 1
  fi
  echo "    OK: $1 waited for the running update"
}
run_cdkd() { # usage: run_cdkd <log name> <args...>
  local log="${LOG_DIR}/$1" rc=0
  shift
  node "${LOCAL_DIST}" "$@" >"${log}" 2>&1 || rc=$?
  sed 's/^/      | /' "${log}"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: cdkd $1 exited ${rc}" >&2
    exit 1
  fi
}

force_quit() { # usage: force_quit <arm> <deploy log>
  local rc=0
  kill -INT "${DEPLOY_PID}"
  sleep 0.2
  kill -INT "${DEPLOY_PID}"
  wait "${DEPLOY_PID}" || rc=$?
  DEPLOY_PID=""
  if [ "${rc}" -ne 130 ]; then
    echo "FAIL: $1: the force-quit deploy exited ${rc}, expected 130" >&2
    cat "$2" >&2
    exit 1
  fi
}

force_quit_v2_deploy() { # usage: force_quit_v2_deploy <arm>
  local log="${LOG_DIR}/$1-deploy.log" waited=0 journal
  echo "==> Arm $1: deploy v2, force-quit while Cloud Control runs the table's update"
  FIXTURE_VERSION=v2 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes >"${log}" 2>&1 &
  DEPLOY_PID=$!
  until updating; do
    if ! kill -0 "${DEPLOY_PID}" 2>/dev/null || [ "${waited}" -ge 120 ]; then
      echo "FAIL: $1: the table's update was not seen running" >&2
      cat "${log}" >&2
      exit 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  force_quit "$1" "${log}"
  journal="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - --region "${REGION}")"
  if ! jq -e '[.segments[-1].failedOperations[] | select(.resourceType == "AWS::Cassandra::Table")]
      | length == 1 and .[0].acceptedWrite == true' <<<"${journal}" >/dev/null; then
    echo "FAIL: $1: the journal does not say AWS accepted the table's update" >&2
    exit 1
  fi
  echo "    OK: $1: the journal says AWS accepted the update"
  node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --stack-region "${REGION}" --yes >/dev/null
}

echo "==> Phase 1: deploy v1"
run_cdkd v1.log deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_ttl "after the v1 deploy" 3600

force_quit_v2_deploy redeploy
for _ in $(seq 1 60); do
  [ "$(ttl)" = "7200" ] && break
  sleep 3
done
assert_ttl "once the interrupted update ended" 7200
run_cdkd redeploy.log deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_ttl "after deploying v1 again" 3600
assert_gone "the journal outlived the v1 deploy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"

force_quit_v2_deploy rollback
hold_table rollback
run_cdkd rollback.log rollback "${STACK}" --revert-failed --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --force
assert_waited "the rollback" "${LOG_DIR}/rollback.log"
assert_ttl "after the rollback" 3600
run_cdkd diff.log diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail

force_quit_v2_deploy teardown
hold_table teardown
echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force 2>&1 | tee "${LOG_DIR}/destroy.log"
assert_waited "the destroy" "${LOG_DIR}/destroy.log"
assert_gone "the table outlived the destroy" \
  aws keyspaces get-table --keyspace-name "${KEYSPACE}" --table-name "${TABLE}" --region "${REGION}"
assert_gone "the keyspace outlived the destroy" \
  aws keyspaces get-keyspace --keyspace-name "${KEYSPACE}" --region "${REGION}"
assert_gone "the journal outlived the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
assert_gone "the state outlived the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PREFIX}/state.json"

setting() {
  aws ssm get-parameter --name "${PARAMETER}" --region "${REGION}" --query Parameter.Value --output text
}
wait_for_setting() { # usage: wait_for_setting <label> <expected> <seconds>
  local got="" waited=0
  until got="$(setting)" && [ "${got}" = "$2" ]; do
    if [ "${waited}" -ge "$3" ]; then
      echo "FAIL: $1: the setting is ${got}, expected $2" >&2
      exit 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  echo "    OK: $1: the setting is $2"
}

echo "==> Arm handler: force-quit while a custom resource's handler works"
run_cdkd handler-v1.log deploy "${HANDLER_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_for_setting "after the v1 deploy" v1 1
FIXTURE_VERSION=v2 node "${LOCAL_DIST}" deploy "${HANDLER_STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes >"${LOG_DIR}/handler-v2.log" 2>&1 &
DEPLOY_PID=$!
wait_for_setting "the v2 handler started" working 120
force_quit handler "${LOG_DIR}/handler-v2.log"
aws s3 cp "s3://${STATE_BUCKET}/${HANDLER_JOURNAL_KEY}" "${LOG_DIR}/handler-journal.json" --region "${REGION}" >/dev/null
if ! jq -e '[.segments[-1].failedOperations[] | select(.logicalId == "Setting")]
    | length == 1 and .[0].acceptedWrite == true' "${LOG_DIR}/handler-journal.json" >/dev/null; then
  echo "FAIL: handler: the journal does not say the handler was given the update" >&2
  exit 1
fi
node "${LOCAL_DIST}" force-unlock "${HANDLER_STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --yes >/dev/null
wait_for_setting "the handler went on without cdkd" v2 90
run_cdkd handler-redeploy.log deploy "${HANDLER_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_for_setting "after deploying v1 again" v1 1
node "${LOCAL_DIST}" destroy "${HANDLER_STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force
assert_gone "the parameter outlived the destroy" \
  aws ssm get-parameter --name "${PARAMETER}" --region "${REGION}"
assert_gone "the handler outlived the destroy" \
  aws lambda get-function --function-name "${HANDLER}" --region "${REGION}"
assert_gone "the handler stack's journal outlived the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${HANDLER_JOURNAL_KEY}"
assert_gone "the handler stack's state outlived the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${HANDLER_PREFIX}/state.json"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
echo "==> PASS: cc-force-quit-update"
