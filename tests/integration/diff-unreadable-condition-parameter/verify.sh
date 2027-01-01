#!/usr/bin/env bash
# `cdkd diff` run by a role that cannot read the SSM parameter behind a condition: no gate passes a
# change that credentials which can read it would stop.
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

nested_states() { # state records of the app's nested stacks, one per line
  local keys
  keys=$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}~" \
    --region "${REGION}" --query "Contents[?ends_with(Key, '/state.json')].[Key]" --output text) || return 1
  if [ "${keys}" != "None" ]; then printf '%s' "${keys}"; fi
}

cd "$(dirname "$0")"

STACK="CdkdDiffUnreadableConditionExample"
ROLE_STACK="CdkdDiffUnreadableConditionRoleExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-9949.$$.log"
SETTINGS=12

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

export CDKD_INTEG_RUN_ID="$(date +%s)-$$"
PREFIX="cdkd-9949-${CDKD_INTEG_RUN_ID}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
PARAMETER_ARN="arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/${PREFIX}"

delete_parameters() { # verify.sh creates these itself, so no stack deletes them
  aws ssm delete-parameter --name "/${PREFIX}/mode" --region "${REGION}" >/dev/null 2>&1
  for ((i = 0; i < SETTINGS; i++)); do
    aws ssm delete-parameter --name "/${PREFIX}/setting-${i}" --region "${REGION}" >/dev/null 2>&1
  done
  return 0
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  for stack in "${STACK}" "${ROLE_STACK}"; do
    node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >"${LOG}" 2>&1 ||
      { grep -qi 'no state found' "${LOG}" || { echo "WARN: cleanup could not destroy ${stack}" >&2; tail -20 "${LOG}" >&2; }; }
  done
  delete_parameters
  rm -f "${LOG}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

cdkd() {
  RC=0
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    </dev/null >"${LOG}" 2>&1 || RC=$?
}
expect_rc() { # usage: expect_rc <code> <what>
  if [ "${RC}" != "$1" ]; then
    echo "FAIL: $2: expected exit $1, got ${RC}" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}
expect_log() { # usage: expect_log <fixed string>
  if ! grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output lacks: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}
put_mode() {
  aws ssm put-parameter --name "/${PREFIX}/mode" --type String --value "$1" --overwrite --region "${REGION}" >/dev/null
}
queue_url() {
  aws sqs get-queue-url --queue-name "${PREFIX}-$1" --region "${REGION}" --query QueueUrl --output text
}

session() { # usage: session <denied actions, JSON array> <denied resource>: prints key, secret, token
  aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT}:role/${PREFIX}-reader" \
    --role-session-name cdkd-integ --duration-seconds 900 --region "${REGION}" \
    --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"*\",\"Resource\":\"*\"},{\"Effect\":\"Deny\",\"Action\":$1,\"Resource\":\"$2\"}]}" \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text
}
as_session() { # usage: as_session "<key secret token>" <cdkd args...>: runs cdkd with the narrowed role
  local key secret token
  read -r key secret token <<<"$1"
  shift
  AWS_ACCESS_KEY_ID="${key}" AWS_SECRET_ACCESS_KEY="${secret}" AWS_SESSION_TOKEN="${token}" cdkd "$@"
}

echo "==> Phase 1: the reader role, the parameters and the app"
put_mode on
for ((i = 0; i < SETTINGS; i++)); do
  aws ssm put-parameter --name "/${PREFIX}/setting-${i}" --type String --value "v${i}" --region "${REGION}" >/dev/null
done
cdkd deploy "${ROLE_STACK}" --yes
expect_rc 0 "deploy of the reader role"
cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy of the app"
JOINED="$(aws ssm get-parameter --name "/${PREFIX}/joined" --region "${REGION}" --query Parameter.Value --output text)"
[ "${JOINED}" = "v0,v1,v2,v3,v4,v5,v6,v7,v8,v9,v10,v11" ] ||
  { echo "FAIL: the settings were bound to the wrong parameters: ${JOINED}" >&2; exit 1; }
queue_url gated >/dev/null
queue_url nested-gated >/dev/null

NO_MODE=""
for attempt in $(seq 1 12); do
  if NO_MODE="$(session '["ssm:GetParameter","ssm:GetParameters"]' "${PARAMETER_ARN}/mode" 2>"${LOG}")"; then break; fi
  NO_MODE=""
  sleep 5
done
[ -n "${NO_MODE}" ] || { echo "FAIL: the reader role cannot be assumed" >&2; cat "${LOG}" >&2; exit 1; }
ONLY_BATCH="$(session '["ssm:GetParameter"]' "${PARAMETER_ARN}/setting-*")"
NO_BATCH="$(session '["ssm:GetParameters"]' '*')"

echo "==> Phase 2: an unchanged app"
cdkd diff "${STACK}" --fail --recursive
expect_rc 0 "diff of an unchanged app"
as_session "${NO_BATCH}" diff "${STACK}" --fail --recursive
expect_rc 0 "diff by a role without ssm:GetParameters"
as_session "${ONLY_BATCH}" diff "${STACK}" --fail --recursive
expect_rc 0 "diff by a role that can read the settings only in a batch"
as_session "${NO_MODE}" diff "${STACK}" --fail-on=destructive
expect_rc 1 "diff --fail-on=destructive by a role that cannot read the condition's parameter"
expect_log "could not be read"
expect_log "Gated may be destroyed"
expect_log "NestedGated may be destroyed"
expect_log "Renamed may be replaced"

echo "==> Phase 3: the parameter changes outside the app"
put_mode off
cdkd diff "${STACK}" --fail-on=destructive
expect_rc 1 "diff --fail-on=destructive by credentials that can read it"
expect_log "Gated will be destroyed"
expect_log "NestedGated will be destroyed"
for gate in any-change destructive broadening; do
  as_session "${NO_MODE}" diff "${STACK}" --fail-on="${gate}" --recursive
  expect_rc 1 "diff --fail-on=${gate} by a role that cannot read it"
done
as_session "${NO_MODE}" diff "${STACK}" --recursive
expect_rc 0 "plain diff by a role that cannot read it"
expect_log "(known after deploy)"
if grep -qF 'assuming false' "${LOG}"; then
  echo "FAIL: the diff decided a condition it cannot read" >&2
  cat "${LOG}" >&2
  exit 1
fi

echo "==> Phase 4: the deploy does what the gates stopped"
cdkd deploy "${STACK}" --yes --force-stateful-recreation
expect_rc 0 "deploy after the parameter changed"
assert_gone "queue ${PREFIX}-gated still exists" aws sqs get-queue-url --queue-name "${PREFIX}-gated" --region "${REGION}"
assert_gone "queue ${PREFIX}-nested-gated still exists" aws sqs get-queue-url --queue-name "${PREFIX}-nested-gated" --region "${REGION}"
queue_url b >/dev/null
cdkd diff "${STACK}" --fail --recursive
expect_rc 0 "diff after the deploy"
assert_gone "policy ${PREFIX}-nested-access still exists" aws iam get-policy --policy-arn "arn:aws:iam::${ACCOUNT}:policy/${PREFIX}-nested-access"

echo "==> Phase 5: the other way: a guess of false would match what is deployed"
put_mode on
for gate in any-change destructive broadening; do
  as_session "${NO_MODE}" diff "${STACK}" --fail-on="${gate}" --recursive
  expect_rc 1 "diff --fail-on=${gate} with false deployed, by a role that cannot read it"
done
expect_log "NestedAccess"

echo "==> Phase 6: destroy"
for stack in "${STACK}" "${ROLE_STACK}"; do
  cdkd destroy "${stack}" --force
  expect_rc 0 "destroy of ${stack}"
  assert_gone "state of ${stack} remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${stack}/${REGION}/state.json"
done
LEFT="$(nested_states)"
[ -z "${LEFT}" ] || { echo "FAIL: nested state remains: ${LEFT}" >&2; exit 1; }
delete_parameters
for name in a b nested-kept; do
  assert_gone "queue ${PREFIX}-${name} still exists" aws sqs get-queue-url --queue-name "${PREFIX}-${name}" --region "${REGION}"
done
assert_gone "policy ${PREFIX}-access still exists" aws iam get-policy --policy-arn "arn:aws:iam::${ACCOUNT}:policy/${PREFIX}-access"
assert_gone "policy ${PREFIX}-nested-access still exists" aws iam get-policy --policy-arn "arn:aws:iam::${ACCOUNT}:policy/${PREFIX}-nested-access"
assert_gone "role ${PREFIX}-reader still exists" aws iam get-role --role-name "${PREFIX}-reader"
assert_gone "parameter /${PREFIX}/joined still exists" aws ssm get-parameter --name "/${PREFIX}/joined" --region "${REGION}"
assert_gone "parameter /${PREFIX}/mode still exists" aws ssm get-parameter --name "/${PREFIX}/mode" --region "${REGION}"
for ((i = 0; i < SETTINGS; i++)); do
  assert_gone "parameter /${PREFIX}/setting-${i} still exists" aws ssm get-parameter --name "/${PREFIX}/setting-${i}" --region "${REGION}"
done

echo "PASS: diff-unreadable-condition-parameter"
