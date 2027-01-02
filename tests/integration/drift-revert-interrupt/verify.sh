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

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdDriftRevertInterruptExample"
REGION="${AWS_REGION:-us-east-1}"
export CDK_DEFAULT_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
REVERT_PID=""
LOG_DIR="$(mktemp -d)"
COUNT=30

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP}" = "1" ]; then return 0; fi
  CLEANED_UP=1
  if [ -n "${REVERT_PID:-}" ]; then kill -KILL "${REVERT_PID}" 2>/dev/null || true; fi
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # First: a stranded lock, which this fixture tests for, would refuse the state destroy.
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes ||
      echo "WARN: state destroy failed: s3://${STATE_BUCKET}/${STATE_KEY} is kept, and resources of ${STACK} may remain" >&2
  fi
  # What a deploy that lost its state created.
  aws ssm get-parameters-by-path --path "/${STACK}" --region "${REGION}" --query 'Parameters[].Name' --output json |
    jq -r '.[]' | xargs -n 10 aws ssm delete-parameters --region "${REGION}" --names >/dev/null 2>&1
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

expect() { # usage: expect "<what>" "<actual>" "<expected>"
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
}
assert_drift_clean() { # $1 = phase
  local out
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" 2>&1)" ||
    { echo "${out}"; echo "FAIL: drift after $1 is not clean" >&2; exit 1; }
}
edited() { # how many parameters hold the value written by hand
  aws ssm get-parameters-by-path --path "/${STACK}" --region "${REGION}" --query 'Parameters[].Value' --output json | jq '[.[] | select(. == "by-hand")] | length'
}
edit_all() {
  local i
  for i in $(seq 0 $((COUNT - 1))); do
    aws ssm put-parameter --name "/${STACK}/setting-${i}" --value by-hand --overwrite --region "${REGION}" >/dev/null
  done
  expect "the parameters edited by hand" "$(edited)" "${COUNT}"
}
stop_revert() { # usage: stop_revert <INT|TERM> <exit code>
  local log="${LOG_DIR}/revert-$1.log" waited=0 rc=0 left
  node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --concurrency 1 --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" >"${log}" 2>&1 &
  REVERT_PID=$!
  until grep -q 'Setting[0-9]*.*: reverted' "${log}"; do
    kill -0 "${REVERT_PID}" 2>/dev/null || { cat "${log}"; echo "FAIL: the revert ended before the signal" >&2; exit 1; }
    waited=$((waited + 1))
    [ "${waited}" -lt 600 ] || { cat "${log}"; echo "FAIL: no resource was reverted in time" >&2; exit 1; }
    sleep 0.1
  done
  kill "-$1" "${REVERT_PID}"
  wait "${REVERT_PID}" || rc=$?
  REVERT_PID=""
  sed 's/^/      | /' "${log}" | tail -5
  expect "the exit code of a revert stopped with SIG$1" "${rc}" "$2"
  grep -q 'Interrupted: reverted' "${log}" || { echo "FAIL: the stopped revert does not say what it did" >&2; exit 1; }
  assert_gone "SIG$1 left the stack lock" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/lock.json"
  left="$(edited)"
  [ "${left}" -gt 0 ] && [ "${left}" -lt "${COUNT}" ] ||
    { echo "FAIL: ${left} of ${COUNT} parameters still edited, expected a part of them" >&2; exit 1; }
}
finish_revert() { # the next command needs the lock
  node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" >"${LOG_DIR}/finish.log" 2>&1 ||
    { cat "${LOG_DIR}/finish.log"; echo "FAIL: the revert after the stopped one failed" >&2; exit 1; }
  expect "the parameters still edited" "$(edited)" "0"
  assert_drift_clean "the finished revert"
}

echo "==> Phase 1: deploy into a pipe whose reader leaves after the first create (issue #10006)"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --concurrency 2 2>&1 | grep -m1 '\[1/30\]'
PIPE_RC=("${PIPESTATUS[@]}")
set -e
expect "premise: the exit code of the reader that left after the first create" "${PIPE_RC[1]}" "0"
expect "the exit code of the piped deploy" "${PIPE_RC[0]}" "0"
expect "the resources in state" \
  "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq '.resources | length')" "${COUNT}"
assert_gone "the piped deploy left the stack lock" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/lock.json"
assert_drift_clean "the deploy"

echo "==> Phase 2: stop a revert with one Ctrl-C, then finish it"
edit_all
stop_revert INT 130
finish_revert

echo "==> Phase 3: stop a revert with SIGTERM, then deploy"
edit_all
stop_revert TERM 143
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
finish_revert

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
expect "the parameters left" "$(aws ssm get-parameters-by-path --path "/${STACK}" --region "${REGION}" --query 'length(Parameters)' --output text)" "0"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "[verify] PASS — a revert stopped with a signal released the lock, kept what it did and could be finished"
