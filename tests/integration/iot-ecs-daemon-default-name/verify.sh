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

STACK="CdkdIotEcsDaemonDefaultName"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DIFF_LOG="${TMPDIR:-/tmp}/cdkd-9115-diff.$$.log"

CLEANED_UP=0
PRE_RUN=0
actions_left() {
  aws iot list-mitigation-actions --region "${REGION}" \
    --query "actionIdentifiers[?starts_with(actionName, '${STACK}-')].actionName" --output text
}
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DIFF_LOG}"
  # `state destroy` fails when there is no state; treat anything but a clean not-found as state
  # existing.
  STATE_LEFT=0
  if [ -n "${STATE_BUCKET:-}" ]; then
    if STATE_HEAD="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
      STATE_LEFT=1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${STATE_HEAD}"; then
      STATE_LEFT=1
    fi
  fi
  if [ "${STATE_LEFT}" = "1" ] && [ -f "${LOCAL_DIST}" ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    STATE_LEFT=0
  fi
  LEFT_BY_PREFIX=""
  case "${STACK}" in
    CdkdIotEcs?*)
      if SWEPT_ACTIONS="$(actions_left 2>&1)"; then
        for name in ${SWEPT_ACTIONS}; do
          [ "${name}" = "None" ] && continue
          if [ "${PRE_RUN}" = "1" ]; then
            LEFT_BY_PREFIX="${LEFT_BY_PREFIX} mitigation-action:${name}"
          else
            aws iot delete-mitigation-action --action-name "${name}" --region "${REGION}" >/dev/null 2>&1 ||
              echo "WARN: could not delete mitigation action ${name}" >&2
          fi
        done
      else
        echo "WARN: could not list mitigation actions of ${STACK}: ${SWEPT_ACTIONS}" >&2
      fi
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' does not match CdkdIotEcs?*" >&2
      ;;
  esac
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and resources of ${STACK} (daemon, cluster, VPC, roles) may remain" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
  if [ -n "${LEFT_BY_PREFIX}" ]; then
    echo "FAIL: ${STACK} resources exist before this run, possibly a peer's live run:${LEFT_BY_PREFIX}" >&2
    exit 1
  fi
}
# Checked before the trap: a run that never started has nothing to clean up.
if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
PRE_RUN=1
cleanup
PRE_RUN=0
CLEANED_UP=0

read_state() { # $1 = python expression over `s` (the state fetched into STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
fetch_state() { STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"; }
physical_id() { read_state "s['resources']['$1']['physicalId']"; }
action_field() { aws iot describe-mitigation-action --action-name "${ACTION_NAME}" --region "${REGION}" --query "$1" --output text; }
daemon_name() {
  aws ecs list-daemons --cluster-arn "${CLUSTER_ARN}" --region "${REGION}" \
    --query "daemonSummariesList[?daemonArn=='${DAEMON_ARN}'].daemonArn | [0]" --output text | sed 's|.*/||'
}
assert_generated_name() { # $1 = logical id, $2 = name
  grep -qE "^${STACK}-$1-[0-9a-f]{12}\$" <<<"$2" ||
    { echo "FAIL: $1 is named '$2', not the generated ${STACK}-$1-<12 hex>" >&2; exit 1; }
}
assert_clean_diff() { # $1 = phase label; runs under the caller's CDKD_TEST_UPDATE
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1
  if ! grep -qF "No changes detected for stack ${STACK}" "${DIFF_LOG}"; then
    echo "FAIL: diff $1 is not clean. Tail:" >&2
    tail -20 "${DIFF_LOG}" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy (a mitigation action and an ECS daemon, neither named)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

fetch_state
for logical in Action Daemon; do
  route="$(read_state "s['resources']['${logical}'].get('provisionedBy', '')")"
  [ "${route}" = "cc-api" ] || { echo "FAIL: ${logical} provisionedBy='${route}', expected cc-api" >&2; exit 1; }
done
ACTION_NAME="$(physical_id Action)"
DAEMON_ARN="$(physical_id Daemon)"
CLUSTER_ARN="$(read_state "s['resources']['Cluster']['attributes']['Arn']")"
assert_generated_name Action "${ACTION_NAME}"
assert_generated_name Daemon "$(daemon_name)"
ACTION_ID="$(action_field actionId)"
[ "$(action_field actionParams.addThingsToThingGroupParams.overrideDynamicGroups)" = "False" ] ||
  { echo "FAIL: the mitigation action does not hold overrideDynamicGroups=false" >&2; exit 1; }
echo "    AWS holds ${ACTION_NAME} and ${DAEMON_ARN##*/}"

echo "==> Phase 2: diff (expect no changes)"
# Empty, not unset: a function call cannot take `env -u`, and only the exact value `true` updates
# the stack.
CDKD_TEST_UPDATE= assert_clean_diff "after the create"

echo "==> Phase 3: update the mitigation action in place"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(action_field actionParams.addThingsToThingGroupParams.overrideDynamicGroups)" = "True" ] ||
  { echo "FAIL: the update did not reach the mitigation action" >&2; exit 1; }
[ "$(action_field actionId)" = "${ACTION_ID}" ] || { echo "FAIL: the mitigation action was replaced" >&2; exit 1; }
fetch_state
[ "$(physical_id Action)" = "${ACTION_NAME}" ] && [ "$(physical_id Daemon)" = "${DAEMON_ARN}" ] ||
  { echo "FAIL: a physical id changed across the update" >&2; exit 1; }
CDKD_TEST_UPDATE=true assert_clean_diff "after the update"

echo "==> Phase 4: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

ACTIONS_LEFT="$(actions_left)"
[ -z "${ACTIONS_LEFT}" ] || [ "${ACTIONS_LEFT}" = "None" ] || { echo "FAIL: a mitigation action still exists after destroy" >&2; exit 1; }
CLUSTER_STATUS="$(aws ecs describe-clusters --clusters "${CLUSTER_ARN}" --region "${REGION}" --query 'clusters[0].status' --output text)"
[ "${CLUSTER_STATUS}" = "INACTIVE" ] || [ "${CLUSTER_STATUS}" = "None" ] ||
  { echo "FAIL: cluster ${CLUSTER_ARN} is '${CLUSTER_STATUS}' after destroy" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — an unnamed mitigation action and ECS daemon deployed under generated names, updated in place, diff clean, destroy left nothing"
