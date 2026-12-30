#!/usr/bin/env bash
# BSD-portable (macOS): no `grep -P`, no `date -d`, no GNU-only flags.

set -euo pipefail

export AWS_PAGER=""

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

STACK="CdkdCrPhysidReplace"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match lib/cr-physid-replace-stack.ts.
CR_ID="Res"
READER_ID="Reader"
FN_ON_EVENT="${STACK}-on-event"
ROOT="/cdkd-integ/${STACK}"
NAME_1="${STACK}-name-1"
NAME_2="${STACK}-name-2"
NAME_3="${STACK}-name-3"
NAME_4="${STACK}-name-4"
NAME_5="${STACK}-name-5"
NAME_6="${STACK}-name-6"
NAME_7="${STACK}-name-7"
NAME_8="${STACK}-name-8"
NAME_9="${STACK}-name-9"
# Must match lib/cr-physid-replace-stack.ts.
HOLDER_ID="Holder"
HOLDER_2="${STACK}-holder-2"
HOLDER_9="${STACK}-holder-9"
LATE_ID="Late"
MINTED_ID="Minted"
LEAF_ID="Leaf"
KEEPER_ID="Keeper"
LEAF_A="${ROOT}/leaf-a"
LEAF_B="${ROOT}/leaf-b"
KEEPER_A="${STACK}-keeper-a"
KEEPER_B="${STACK}-keeper-b"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Lambda creates `/aws/lambda/<function>` on first invoke and no stack resource owns it.
. ../cr-log-groups.sh

sweep_params() {
  (
    set +eu
    case "${ROOT}" in
      /cdkd-integ/CdkdCrPhysidReplace) ;;
      *)
        echo "    WARN: teardown sweep refused a parameter scope outside this fixture: '${ROOT:-<empty>}'" >&2
        exit 0
        ;;
    esac
    names=$(aws ssm get-parameters-by-path --path "${ROOT}" --recursive \
      --region "${REGION}" --query 'Parameters[].Name' --output text 2>/dev/null)
    for name in ${names}; do
      case "${name}" in
        "${ROOT}/"?*) ;;
        *) continue ;;
      esac
      aws ssm delete-parameter --name "${name}" --region "${REGION}" >/dev/null 2>&1
    done
  )
}

sweep_stack_roles() {
  (
    set +eu
    case "${STACK}" in
      CdkdCrPhysidReplace) ;;
      *)
        echo "    WARN: teardown sweep refused a stack scope outside this fixture: '${STACK:-<empty>}'" >&2
        exit 0
        ;;
    esac
    roles=$(aws iam list-roles \
      --query "Roles[?starts_with(RoleName, '${STACK}-')].RoleName" --output text 2>/dev/null) || exit 0
    for role in ${roles}; do
      case "${role}" in
        "${STACK}-"?*) ;;
        *) continue ;;
      esac
      for arn in $(aws iam list-attached-role-policies --role-name "${role}" \
        --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
        aws iam detach-role-policy --role-name "${role}" --policy-arn "${arn}" >/dev/null 2>&1
      done
      for name in $(aws iam list-role-policies --role-name "${role}" \
        --query 'PolicyNames[]' --output text 2>/dev/null); do
        aws iam delete-role-policy --role-name "${role}" --policy-name "${name}" >/dev/null 2>&1
      done
      aws iam delete-role --role-name "${role}" >/dev/null 2>&1
    done
  )
}

sweep_stack_functions() {
  (
    set +eu
    case "${STACK}" in
      CdkdCrPhysidReplace) ;;
      *)
        echo "    WARN: teardown sweep refused a stack scope outside this fixture: '${STACK:-<empty>}'" >&2
        exit 0
        ;;
    esac
    fns=$(aws lambda list-functions --region "${REGION}" \
      --query "Functions[?starts_with(FunctionName, '${STACK}-')].FunctionName" --output text 2>/dev/null) || exit 0
    for fn in ${fns}; do
      case "${fn}" in
        "${STACK}-"?*) ;;
        *) continue ;;
      esac
      aws lambda delete-function --function-name "${fn}" --region "${REGION}" >/dev/null 2>&1
    done
  )
}

# Also runs pre-run: every line must target something a phase re-creates.
cleanup() {
  echo "==> Cleanup: dropping any leftover stack resources, parameters and state"
  set +eu
  # A background rollback still holds the lock: stop it before the state destroy below.
  if [ -n "${INT_PID:-}" ]; then
    kill -TERM "${INT_PID}" 2>/dev/null
    wait "${INT_PID}" 2>/dev/null
  fi
  [ -n "${INT_LOG:-}" ] && rm -f "${INT_LOG}"
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  sweep_stack_functions
  sweep_params
  sweep_stack_roles
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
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

param_present() {
  if gone_probe aws ssm get-parameter --name "${ROOT}/$1" --region "${REGION}"; then
    return 1
  fi
  return 0
}

param_value() {
  aws ssm get-parameter --name "${ROOT}/$1" --region "${REGION}" \
    --query Parameter.Value --output text
}

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null
}

strip_ansi() {
  sed $'s/\033\[[0-9;]*m//g'
}

echo "==> Phase 1: deploy (Name = ${NAME_1})"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if ! param_present "res/${NAME_1}"; then
  echo "FAIL: PREMISE not met — the handler did not write res/${NAME_1} (the parameters prove nothing)" >&2
  exit 1
fi
if param_present "deleted/${NAME_1}"; then
  echo "FAIL: PREMISE not met — ${NAME_1} already got a Delete" >&2
  exit 1
fi
RECORDED_1=$(state_json | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')
if [ "${RECORDED_1}" != "${NAME_1}" ]; then
  echo "FAIL: PREMISE not met — ${CR_ID} records '${RECORDED_1}', expected ${NAME_1}" >&2
  exit 1
fi
if [ "$(param_value reader)" != "${NAME_1}" ]; then
  echo "FAIL: PREMISE not met — ${READER_ID} does not name ${NAME_1}" >&2
  exit 1
fi
echo "    OK: PREMISE — res/${NAME_1} written, ${CR_ID} records ${NAME_1}, ${READER_ID} names it"

minted_recorded() {
  state_json | jq -r --arg id "${MINTED_ID}" '.resources[$id].physicalId'
}
minted_live() {
  aws ssm get-parameters-by-path --path "${ROOT}/minted" --region "${REGION}" \
    --query 'sort(Parameters[].Name)' --output text
}
MINTED_1=$(minted_recorded)
if [ "$(minted_live)" != "${ROOT}/minted/${MINTED_1}" ]; then
  echo "FAIL: PREMISE not met — ${MINTED_ID} records '${MINTED_1}', but the handler made '$(minted_live)'" >&2
  exit 1
fi
# What a user keeps in the object the handler made: a re-made one holds 'empty'.
aws ssm put-parameter --name "${ROOT}/minted/${MINTED_1}" --value user-data --type String \
  --overwrite --region "${REGION}" >/dev/null
echo "    OK: PREMISE — ${MINTED_ID} records ${MINTED_1}, now holding user data"

echo "==> Phase 2: redeploy (Name = ${NAME_2}) — the Update answers a new physical id"
set +e
UPDATE_OUT=$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)
UPDATE_RC=$?
set -e
printf '%s\n' "${UPDATE_OUT}"
UPDATE_TXT=$(printf '%s' "${UPDATE_OUT}" | strip_ansi)
if [ "${UPDATE_RC}" -ne 0 ]; then
  echo "FAIL: the redeploy exited ${UPDATE_RC}, expected 0" >&2
  exit 1
fi
if ! grep -qF "Resource ${CR_ID} was replaced: ${NAME_1} -> ${NAME_2}" <<<"${UPDATE_TXT}"; then
  echo "FAIL: PREMISE not met — cdkd did not report ${CR_ID} replaced ${NAME_1} -> ${NAME_2}" >&2
  exit 1
fi
echo "    OK: PREMISE — the Update answered ${NAME_2}"

if ! param_present "deleted/${NAME_1}"; then
  echo "FAIL (#6117): the old physical id ${NAME_1} never got a Delete" >&2
  exit 1
fi
DELETED_WITH=$(param_value "deleted/${NAME_1}")
if [ "${DELETED_WITH}" != "${NAME_1}" ]; then
  echo "FAIL (#6117): the Delete of ${NAME_1} carried Name '${DELETED_WITH}', expected the OLD properties (${NAME_1})" >&2
  exit 1
fi
assert_gone "res/${NAME_1} survived the cleanup Delete (#6117 orphan)" \
  aws ssm get-parameter --name "${ROOT}/res/${NAME_1}" --region "${REGION}"
if ! param_present "res/${NAME_2}"; then
  echo "FAIL: res/${NAME_2} does not exist after the Update" >&2
  exit 1
fi
if param_present "deleted/${NAME_2}"; then
  echo "FAIL: the NEW id ${NAME_2} got a Delete" >&2
  exit 1
fi
echo "    OK: ${NAME_1} got a Delete with the old properties; res/${NAME_1} gone, res/${NAME_2} live"

STATE_2=$(state_json)
RECORDED_2=$(printf '%s' "${STATE_2}" | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')
PENDING_2=$(printf '%s' "${STATE_2}" | jq -r '(.supersededResources // []) | length')
if [ "${RECORDED_2}" != "${NAME_2}" ]; then
  echo "FAIL: ${CR_ID} records '${RECORDED_2}' after the Update, expected ${NAME_2}" >&2
  exit 1
fi
if [ "${PENDING_2}" != "0" ]; then
  echo "FAIL: state still lists ${PENDING_2} superseded resource(s) after a successful cleanup" >&2
  exit 1
fi
echo "    OK: state records ${NAME_2} and no pending old id"

echo "==> Phase 2b: redeploy (Name = ${NAME_4}) with Gate failing — the automatic rollback reverts the id move"
set +e
ROLLBACK_OUT=$(CDKD_TEST_UPDATE=rollback node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)
ROLLBACK_RC=$?
set -e
printf '%s\n' "${ROLLBACK_OUT}"
ROLLBACK_TXT=$(printf '%s' "${ROLLBACK_OUT}" | strip_ansi)
if [ "${ROLLBACK_RC}" -eq 0 ]; then
  echo "FAIL: PREMISE not met — the deploy with a failing Gate succeeded" >&2
  exit 1
fi
if ! grep -qF "Resource ${CR_ID} was replaced: ${NAME_2} -> ${NAME_4}" <<<"${ROLLBACK_TXT}"; then
  echo "FAIL: PREMISE not met — the forward Update did not move ${CR_ID} ${NAME_2} -> ${NAME_4}" >&2
  exit 1
fi
echo "    OK: PREMISE — the forward Update answered ${NAME_4}, then Gate failed"

if ! param_present "updated/${NAME_2}"; then
  echo "FAIL: PREMISE not met — updated/${NAME_2} (written by Phase 2's Update) is missing" >&2
  exit 1
fi
UPDATED_FROM=$(param_value "updated/${NAME_2}")
if [ "${UPDATED_FROM}" != "${NAME_1}" ]; then
  echo "FAIL (#9713): the rollback sent an Update that answered ${NAME_2} (updated/${NAME_2} names '${UPDATED_FROM}', expected Phase 2's ${NAME_1})" >&2
  exit 1
fi
STATE_2B=$(state_json)
RECORDED_2B=$(printf '%s' "${STATE_2B}" | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')
PENDING_2B=$(printf '%s' "${STATE_2B}" | jq -r '(.supersededResources // []) | length')
if [ "${RECORDED_2B}" != "${NAME_2}" ]; then
  echo "FAIL (#6120): ${CR_ID} records '${RECORDED_2B}' after the rollback, expected ${NAME_2}" >&2
  exit 1
fi
if ! param_present "deleted/${NAME_4}"; then
  echo "FAIL (#6120): the id the rollback moved off (${NAME_4}) never got a Delete" >&2
  exit 1
fi
DELETED_4_WITH=$(param_value "deleted/${NAME_4}")
if [ "${DELETED_4_WITH}" != "${NAME_4}" ]; then
  echo "FAIL (#6120): the Delete of ${NAME_4} carried Name '${DELETED_4_WITH}', expected ${NAME_4}" >&2
  exit 1
fi
assert_gone "res/${NAME_4} survived the rollback's cleanup Delete (#6120 orphan)" \
  aws ssm get-parameter --name "${ROOT}/res/${NAME_4}" --region "${REGION}"
if ! param_present "res/${NAME_2}"; then
  echo "FAIL (#6120): res/${NAME_2} is gone after the rollback restored it" >&2
  exit 1
fi
if param_present "deleted/${NAME_2}"; then
  echo "FAIL (#6120): the rollback sent the restored id ${NAME_2} a Delete" >&2
  exit 1
fi
if [ "${PENDING_2B}" != "0" ]; then
  echo "FAIL (#6120): state still lists ${PENDING_2B} superseded resource(s) after the rollback's cleanup" >&2
  exit 1
fi
echo "    OK: the rollback went back to ${NAME_2} with no Update, then deleted ${NAME_4}; state records ${NAME_2}, nothing pending"
if ! grep -qF "Resource ${MINTED_ID} was replaced: ${MINTED_1} -> minted-" <<<"${ROLLBACK_TXT}"; then
  echo "FAIL: PREMISE not met — the forward Update did not move ${MINTED_ID} off ${MINTED_1}" >&2
  exit 1
fi
assert_minted_kept() { # usage: assert_minted_kept "<when>"
  if [ "$(minted_recorded)" != "${MINTED_1}" ]; then
    echo "FAIL (#9713): ${MINTED_ID} records '$(minted_recorded)' after $1, expected ${MINTED_1}" >&2
    exit 1
  fi
  if [ "$(minted_live)" != "${ROOT}/minted/${MINTED_1}" ]; then
    echo "FAIL (#9713): after $1 the handler's objects are '$(minted_live)', expected only ${ROOT}/minted/${MINTED_1}" >&2
    exit 1
  fi
  if [ "$(param_value "minted/${MINTED_1}")" != "user-data" ]; then
    echo "FAIL (#9713): ${MINTED_1} lost its user data after $1" >&2
    exit 1
  fi
}
assert_minted_kept "the automatic rollback"
echo "    OK: ${MINTED_ID} is back on ${MINTED_1} with its user data; the object the failed deploy made is gone"
READER_2B=$(param_value reader)
if [ "${READER_2B}" != "${NAME_2}" ]; then
  echo "FAIL: ${READER_ID} names '${READER_2B}' after the automatic rollback, expected ${NAME_2}" >&2
  exit 1
fi

echo "==> Phase 2c: --no-rollback redeploy (Name = ${NAME_5}), Gate failing; ${READER_ID} follows ${CR_ID} onto ${NAME_5}"
set +e
ORPHAN_OUT=$(CDKD_TEST_UPDATE=orphan node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback \
  --yes 2>&1)
ORPHAN_RC=$?
set -e
printf '%s\n' "${ORPHAN_OUT}"
ORPHAN_TXT=$(printf '%s' "${ORPHAN_OUT}" | strip_ansi)
if [ "${ORPHAN_RC}" -eq 0 ]; then
  echo "FAIL: PREMISE not met — the deploy with a failing Gate succeeded" >&2
  exit 1
fi
if ! grep -qF "Resource ${CR_ID} was replaced: ${NAME_2} -> ${NAME_5}" <<<"${ORPHAN_TXT}"; then
  echo "FAIL: PREMISE not met — the forward Update did not move ${CR_ID} ${NAME_2} -> ${NAME_5}" >&2
  exit 1
fi
READER_2C=$(param_value reader)
if [ "${READER_2C}" != "${NAME_5}" ]; then
  echo "FAIL: PREMISE not met — ${READER_ID} names '${READER_2C}', expected ${NAME_5}" >&2
  exit 1
fi
echo "    OK: PREMISE — ${CR_ID} moved to ${NAME_5}, ${READER_ID} names it, Gate failed"

echo "==> Phase 2d: cdkd rollback with ${READER_ID}'s revert failing, then --orphan ${READER_ID}"
aws ssm put-parameter --name "${ROOT}/block-reader" --value yes --type String \
  --overwrite --region "${REGION}" >/dev/null
set +e
RB1_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
RB1_RC=$?
RB2_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --orphan "${READER_ID}" \
  --force 2>&1)
RB2_RC=$?
set -e
printf '%s\n' "${RB1_OUT}" "${RB2_OUT}"
RB_TXT=$(printf '%s\n%s' "${RB1_OUT}" "${RB2_OUT}" | strip_ansi)
if [ "${RB1_RC}" -eq 0 ]; then
  echo "FAIL: PREMISE not met — the rollback succeeded although ${READER_ID}'s revert was blocked" >&2
  exit 1
fi
if ! grep -qF "cdkd-integ deliberate Reader update failure" <<<"${RB_TXT}"; then
  echo "FAIL: PREMISE not met — ${READER_ID}'s revert did not fail on the block" >&2
  exit 1
fi
if [ "${RB2_RC}" -ne 0 ] && [ "${RB2_RC}" -ne 2 ]; then
  echo "FAIL: the --orphan ${READER_ID} rollback exited ${RB2_RC}, expected 0 or 2" >&2
  exit 1
fi
if ! grep -qF "Leaving ${READER_ID} at its new state (--orphan)" <<<"${RB_TXT}"; then
  echo "FAIL: PREMISE not met — the re-run did not leave ${READER_ID} alone" >&2
  exit 1
fi
STATE_2D=$(state_json)
RECORDED_2D=$(printf '%s' "${STATE_2D}" | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')
if [ "${RECORDED_2D}" != "${NAME_2}" ]; then
  echo "FAIL: PREMISE not met — ${CR_ID} records '${RECORDED_2D}' after the rollback, expected ${NAME_2}" >&2
  exit 1
fi
# The kept line and its reader are two markers: a reworded line fails on the first.
if ! grep -qF "moved off (${NAME_5}) is not sent a Delete" <<<"${RB_TXT}"; then
  echo "FAIL (#9470): the rollback never said it kept ${NAME_5} for a reader" >&2
  exit 1
fi
if ! grep -F "moved off (${NAME_5}) is not sent a Delete" <<<"${RB_TXT}" | grep -qF "${READER_ID} still reads it"; then
  echo "FAIL (#9470): the kept line for ${NAME_5} does not name ${READER_ID}" >&2
  exit 1
fi
if param_present "deleted/${NAME_5}"; then
  echo "FAIL (#9470): the rollback deleted ${NAME_5} while the --orphan ${READER_ID} still names it" >&2
  exit 1
fi
if ! param_present "res/${NAME_5}"; then
  echo "FAIL (#9470): res/${NAME_5} is gone while ${READER_ID} still names it" >&2
  exit 1
fi
READER_2D=$(param_value reader)
if [ "${READER_2D}" != "${NAME_5}" ]; then
  echo "FAIL: ${READER_ID} names '${READER_2D}' after --orphan, expected ${NAME_5}" >&2
  exit 1
fi
PENDING_2D=$(printf '%s' "${STATE_2D}" | jq -r --arg id "${CR_ID}" \
  '[(.supersededResources // [])[] | select(.logicalId == $id) | .state.physicalId] | join(",")')
if [ "${PENDING_2D}" != "${NAME_5}" ]; then
  echo "FAIL (#9470): state lists '${PENDING_2D}' as ${CR_ID}'s kept id, expected ${NAME_5}" >&2
  exit 1
fi
echo "    OK: ${NAME_5} kept, live and listed while the --orphan ${READER_ID} names it"

echo "==> Phase 2e: a clean deploy moves ${READER_ID} back to ${NAME_2}, then deletes the listed ${NAME_5}"
aws ssm delete-parameter --name "${ROOT}/block-reader" --region "${REGION}" >/dev/null
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
READER_2E=$(param_value reader)
if [ "${READER_2E}" != "${NAME_2}" ]; then
  echo "FAIL: ${READER_ID} names '${READER_2E}' after the clean deploy, expected ${NAME_2}" >&2
  exit 1
fi
if ! param_present "deleted/${NAME_5}"; then
  echo "FAIL (#9470): the clean deploy never sent the listed ${NAME_5} its Delete" >&2
  exit 1
fi
assert_gone "res/${NAME_5} survived the clean deploy's Delete (#9470 orphan)" \
  aws ssm get-parameter --name "${ROOT}/res/${NAME_5}" --region "${REGION}"
PENDING_2E=$(state_json | jq -r '(.supersededResources // []) | length')
if [ "${PENDING_2E}" != "0" ]; then
  echo "FAIL: state still lists ${PENDING_2E} superseded resource(s) after the clean deploy" >&2
  exit 1
fi
echo "    OK: ${READER_ID} back on ${NAME_2}; ${NAME_5} deleted; nothing pending"
assert_minted_kept "the next clean deploy"
echo "    OK: the clean deploy left ${MINTED_1} and its user data alone"

echo "==> Phase 2f: --no-rollback redeploy (Name = ${NAME_6}); ${READER_ID}'s update writes ${NAME_6}, then fails"
aws ssm put-parameter --name "${ROOT}/fail-reader-after" --value yes --type String \
  --overwrite --region "${REGION}" >/dev/null
set +e
FR_OUT=$(CDKD_TEST_UPDATE=failed-reader node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback \
  --yes 2>&1)
FR_RC=$?
set -e
printf '%s\n' "${FR_OUT}"
FR_TXT=$(printf '%s' "${FR_OUT}" | strip_ansi)
aws ssm delete-parameter --name "${ROOT}/fail-reader-after" --region "${REGION}" >/dev/null
if [ "${FR_RC}" -eq 0 ]; then
  echo "FAIL: PREMISE not met — the deploy with ${READER_ID} failing succeeded" >&2
  exit 1
fi
if ! grep -qF "cdkd-integ deliberate Reader failure after its write" <<<"${FR_TXT}"; then
  echo "FAIL: PREMISE not met — ${READER_ID}'s update did not fail after its write" >&2
  exit 1
fi
if [ "$(param_value reader)" != "${NAME_6}" ]; then
  echo "FAIL: PREMISE not met — ${READER_ID} does not name ${NAME_6} after its failed update" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${READER_ID}" '.resources[$id].properties.Target')" != "${NAME_2}" ]; then
  echo "FAIL: PREMISE not met — ${READER_ID}'s record does not keep its old Target (${NAME_2})" >&2
  exit 1
fi
echo "    OK: PREMISE — ${CR_ID} moved to ${NAME_6}; ${READER_ID} names it in AWS, its record names ${NAME_2}"

echo "==> Phase 2f: cdkd rollback --orphan ${READER_ID} keeps ${NAME_6}, which the failed update left it naming"
set +e
RBF_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --orphan "${READER_ID}" \
  --force 2>&1)
RBF_RC=$?
set -e
printf '%s\n' "${RBF_OUT}"
RBF_TXT=$(printf '%s' "${RBF_OUT}" | strip_ansi)
if [ "${RBF_RC}" -ne 0 ] && [ "${RBF_RC}" -ne 2 ]; then
  echo "FAIL: the --orphan ${READER_ID} rollback exited ${RBF_RC}, expected 0 or 2" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')" != "${NAME_2}" ]; then
  echo "FAIL: PREMISE not met — ${CR_ID} was not reverted to ${NAME_2}" >&2
  exit 1
fi
if ! grep -qF "moved off (${NAME_6}) is not sent a Delete" <<<"${RBF_TXT}"; then
  echo "FAIL (#9515): the rollback never said it kept ${NAME_6} for the failed update's reader" >&2
  exit 1
fi
if ! grep -F "moved off (${NAME_6}) is not sent a Delete" <<<"${RBF_TXT}" | grep -qF "failed operation of ${READER_ID} may have written it"; then
  echo "FAIL (#9515): the kept line for ${NAME_6} does not name ${READER_ID}'s failed operation" >&2
  exit 1
fi
if ! grep -F "moved off (${NAME_6}) is not sent a Delete" <<<"${RBF_TXT}" | grep -qF "retries the delete, and"; then
  echo "FAIL (#9515): the kept line for ${NAME_6} does not say the next deploy deletes it" >&2
  exit 1
fi
if param_present "deleted/${NAME_6}"; then
  echo "FAIL (#9515): the rollback deleted ${NAME_6} while ${READER_ID}'s failed update left it naming it" >&2
  exit 1
fi
if ! param_present "res/${NAME_6}"; then
  echo "FAIL (#9515): res/${NAME_6} is gone while ${READER_ID} still names it" >&2
  exit 1
fi
echo "    OK: ${NAME_6} kept and live while the --orphan ${READER_ID} names it"

echo "==> Phase 2f: a clean deploy sends the listed ${NAME_6} its Delete"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
if ! param_present "deleted/${NAME_6}"; then
  echo "FAIL (#9515): the clean deploy never sent the listed ${NAME_6} its Delete" >&2
  exit 1
fi
if [ "$(state_json | jq -r '(.supersededResources // []) | length')" != "0" ]; then
  echo "FAIL: state still lists superseded resources after the clean deploy" >&2
  exit 1
fi
# The --orphan left Reader's record on its old Target, so the clean deploy sends it nothing.
echo "    NOTE: ${READER_ID} names '$(param_value reader)' after the clean deploy; reset to ${NAME_2}"
aws ssm put-parameter --name "${ROOT}/reader" --value "${NAME_2}" --type String \
  --overwrite --region "${REGION}" >/dev/null

ATTEMPT_ID=AttemptTarget
ATTEMPT_NAME="${ROOT}/attempt-target"
# A --no-rollback redeploy creates AttemptTarget; Reader's update writes its name, then fails.
attempt_fail() {
  aws ssm put-parameter --name "${ROOT}/fail-reader-after" --value yes --type String \
    --overwrite --region "${REGION}" >/dev/null
  set +e
  AT_OUT=$(CDKD_TEST_UPDATE=attempt-created node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --no-rollback \
    --yes 2>&1)
  AT_RC=$?
  set -e
  printf '%s\n' "${AT_OUT}"
  AT_TXT=$(printf '%s' "${AT_OUT}" | strip_ansi)
  aws ssm delete-parameter --name "${ROOT}/fail-reader-after" --region "${REGION}" >/dev/null
  if [ "${AT_RC}" -eq 0 ]; then
    echo "FAIL: PREMISE not met — the deploy with ${READER_ID} failing succeeded" >&2
    exit 1
  fi
  if ! grep -qF "cdkd-integ deliberate Reader failure after its write" <<<"${AT_TXT}"; then
    echo "FAIL: PREMISE not met — ${READER_ID}'s update did not fail after its write" >&2
    exit 1
  fi
  if [ "$(param_value reader)" != "${ATTEMPT_NAME}" ]; then
    echo "FAIL: PREMISE not met — ${READER_ID} does not name ${ATTEMPT_NAME} after its failed update" >&2
    exit 1
  fi
  if [ "$(state_json | jq -r --arg id "${ATTEMPT_ID}" '.resources[$id].physicalId')" != "${ATTEMPT_NAME}" ]; then
    echo "FAIL: PREMISE not met — state does not record ${ATTEMPT_ID} as ${ATTEMPT_NAME}" >&2
    exit 1
  fi
  echo "    OK: PREMISE — ${ATTEMPT_ID} created; ${READER_ID} names it in AWS after its failed update"
}

echo "==> Phase 2i: --no-rollback redeploy creates AttemptTarget; ${READER_ID}'s update writes its name, then fails"
attempt_fail

echo "==> Phase 2i: cdkd rollback without --revert-failed keeps ${ATTEMPT_ID}, which the unreverted ${READER_ID} names"
set +e
RBA_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
RBA_RC=$?
set -e
printf '%s\n' "${RBA_OUT}"
RBA_TXT=$(printf '%s' "${RBA_OUT}" | strip_ansi)
if [ "${RBA_RC}" -ne 0 ] && [ "${RBA_RC}" -ne 2 ]; then
  echo "FAIL: the rollback exited ${RBA_RC}, expected 0 or 2" >&2
  exit 1
fi
RBA_KEPT=$(grep -F "keeping created ${ATTEMPT_ID}" <<<"${RBA_TXT}" || true)
if [ -z "${RBA_KEPT}" ]; then
  echo "FAIL (#9667): the rollback never said it kept ${ATTEMPT_ID}" >&2
  exit 1
fi
if ! grep -qF "${READER_ID}, whose failed update this rollback has not reverted" <<<"${RBA_KEPT}"; then
  echo "FAIL (#9667): the kept line for ${ATTEMPT_ID} does not name ${READER_ID}'s unreverted update" >&2
  exit 1
fi
if ! param_present attempt-target; then
  echo "FAIL (#9667): the rollback deleted ${ATTEMPT_NAME} while ${READER_ID} names it" >&2
  exit 1
fi
echo "    OK: ${ATTEMPT_ID} kept and live while ${READER_ID}'s failed update names it"

# Without --revert-failed the journal goes with Reader's failed op, so only a deploy is left.
echo "==> Phase 2i: a clean deploy converges the stack the rollback left; ${ATTEMPT_ID} leaves the template"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
if [ "$(state_json | jq -r --arg id "${ATTEMPT_ID}" '.resources | has($id)')" != "false" ]; then
  echo "FAIL: state still records ${ATTEMPT_ID} after the clean deploy" >&2
  exit 1
fi
# Reader's record kept its old configuration, so the clean deploy sends it nothing.
echo "    NOTE: ${READER_ID} names '$(param_value reader)' after the clean deploy; reset to ${NAME_2}"
aws ssm put-parameter --name "${ROOT}/reader" --value "${NAME_2}" --type String \
  --overwrite --region "${REGION}" >/dev/null

echo "==> Phase 2i: the same failed deploy again, for a rollback that passes --revert-failed"
attempt_fail

echo "==> Phase 2i: cdkd rollback --revert-failed reverts ${READER_ID}, then deletes ${ATTEMPT_ID}"
set +e
RBR_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert-failed \
  --force 2>&1)
RBR_RC=$?
set -e
printf '%s\n' "${RBR_OUT}"
if [ "${RBR_RC}" -ne 0 ]; then
  echo "FAIL: the --revert-failed rollback exited ${RBR_RC}, expected 0" >&2
  exit 1
fi
if [ "$(param_value reader)" != "${NAME_2}" ]; then
  echo "FAIL (#9667): ${READER_ID} names '$(param_value reader)' after its revert, expected ${NAME_2}" >&2
  exit 1
fi
assert_gone "${ATTEMPT_NAME} survived the rollback after ${READER_ID}'s revert landed (#9667)" \
  aws ssm get-parameter --name "${ATTEMPT_NAME}" --region "${REGION}"
if [ "$(state_json | jq -r --arg id "${ATTEMPT_ID}" '.resources | has($id)')" != "false" ]; then
  echo "FAIL (#9667): state still records ${ATTEMPT_ID} after the rollback deleted it" >&2
  exit 1
fi
echo "    OK: ${READER_ID} back on ${NAME_2}; ${ATTEMPT_ID} deleted once its revert landed"

echo "==> Phase 2h: ${HOLDER_ID}, a custom resource reading ${CR_ID}'s id, is created as ${HOLDER_2}"
CDKD_TEST_UPDATE=holder-base node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
if [ "$(state_json | jq -r --arg id "${HOLDER_ID}" '.resources[$id].physicalId')" != "${HOLDER_2}" ] ||
  [ "$(state_json | jq -r --arg id "${HOLDER_ID}" '(.resources[$id].noEchoLeaves // []) | length')" != "0" ]; then
  echo "FAIL: PREMISE not met — state does not record ${HOLDER_ID} as ${HOLDER_2} without a NoEcho leaf" >&2
  exit 1
fi

echo "==> Phase 2h: --no-rollback redeploy (Name = ${NAME_9}); ${HOLDER_ID} moves to ${HOLDER_9} with a NoEcho Secret, reading ${NAME_9}"
set +e
HM_OUT=$(CDKD_TEST_UPDATE=holder-move node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback \
  --yes 2>&1)
HM_RC=$?
set -e
printf '%s\n' "${HM_OUT}"
if [ "${HM_RC}" -eq 0 ]; then
  echo "FAIL: PREMISE not met — the deploy with Gate failing succeeded" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${HOLDER_ID}" '.resources[$id].physicalId')" != "${HOLDER_9}" ] ||
  [ "$(state_json | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')" != "${NAME_9}" ] ||
  [ "$(param_value "holder/${HOLDER_9}")" != "${NAME_9}" ] ||
  [ "$(state_json | jq -r --arg id "${HOLDER_ID}" '(.resources[$id].noEchoLeaves // []) | length')" = "0" ]; then
  echo "FAIL: PREMISE not met — ${HOLDER_ID} is not on ${HOLDER_9} reading ${NAME_9} with a NoEcho leaf" >&2
  exit 1
fi
# The rollback's Delete of the id Holder moves off fails, so the id stays live.
aws ssm put-parameter --name "${ROOT}/block-holder-delete" --value yes --type String \
  --overwrite --region "${REGION}" >/dev/null
echo "    OK: PREMISE — ${HOLDER_ID} on ${HOLDER_9} (Delete blocked), ${CR_ID} on ${NAME_9}"

echo "==> Phase 2h: cdkd rollback keeps ${NAME_9}, which ${HOLDER_9}, left live with no record, still reads"
# --revert-failed: Gate's failed update, left unreverted, would hold every id of Holder it orders
# after, and the id Holder moves off would never be sent its Delete.
set +e
HR_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert-failed \
  --force 2>&1)
HR_RC=$?
set -e
printf '%s\n' "${HR_OUT}"
HR_TXT=$(printf '%s' "${HR_OUT}" | strip_ansi)
aws ssm delete-parameter --name "${ROOT}/block-holder-delete" --region "${REGION}" >/dev/null
if [ "${HR_RC}" -ne 0 ] && [ "${HR_RC}" -ne 2 ]; then
  echo "FAIL: the rollback exited ${HR_RC}, expected 0 or 2" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')" != "${NAME_2}" ] ||
  [ "$(state_json | jq -r --arg id "${HOLDER_ID}" '.resources[$id].physicalId')" != "${HOLDER_2}" ]; then
  echo "FAIL: PREMISE not met — ${CR_ID} and ${HOLDER_ID} were not reverted to ${NAME_2} and ${HOLDER_2}" >&2
  exit 1
fi
# The route under test: the moved-off id's Delete failed, and no entry lists it.
if ! grep -qF "deleting the physical id it moved off (${HOLDER_9}) failed" <<<"${HR_TXT}"; then
  echo "FAIL: PREMISE not met — the rollback did not leave ${HOLDER_9} behind a failed Delete" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg h "${HOLDER_9}" '[(.supersededResources // [])[] | select(.state.physicalId == $h)] | length')" != "0" ]; then
  echo "FAIL: PREMISE not met — ${HOLDER_9} is listed in supersededResources" >&2
  exit 1
fi
if param_present "deleted/${NAME_9}"; then
  echo "FAIL (#9651): the rollback deleted ${NAME_9} while ${HOLDER_9}, left live, still reads it" >&2
  exit 1
fi
if ! param_present "res/${NAME_9}"; then
  echo "FAIL (#9651): res/${NAME_9} is gone while ${HOLDER_9} still reads it" >&2
  exit 1
fi
if ! grep -F "moved off (${NAME_9}) is not sent a Delete" <<<"${HR_TXT}" | grep -qF "${HOLDER_ID} still reads it"; then
  echo "FAIL (#9651): no kept line for ${NAME_9} names ${HOLDER_ID} as still reading it" >&2
  exit 1
fi
echo "    OK: ${NAME_9} kept and live while ${HOLDER_9}, left live with no record, reads it"

echo "==> Phase 2h: delete what the rollback left untracked; a clean deploy removes ${HOLDER_ID}"
aws ssm delete-parameter --name "${ROOT}/holder/${HOLDER_9}" --region "${REGION}" >/dev/null
aws ssm delete-parameter --name "${ROOT}/res/${NAME_9}" --region "${REGION}" >/dev/null
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
if ! param_present "deleted/${HOLDER_2}"; then
  echo "FAIL: the clean deploy never sent ${HOLDER_2} its Delete" >&2
  exit 1
fi
if [ "$(state_json | jq -r '(.supersededResources // []) | length')" != "0" ]; then
  echo "FAIL: state still lists superseded resources after Phase 2h's clean deploy" >&2
  exit 1
fi
echo "    OK: Phase 2h left nothing behind"

echo "==> Phase 2i: ${KEEPER_ID} reads ${LEAF_ID}, an SSM parameter, as ${KEEPER_A} reading ${LEAF_A}"
CDKD_TEST_UPDATE=leftover-base node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
if [ "$(state_json | jq -r --arg id "${LEAF_ID}" '.resources[$id].physicalId')" != "${LEAF_A}" ] ||
  [ "$(state_json | jq -r --arg id "${KEEPER_ID}" '.resources[$id].physicalId')" != "${KEEPER_A}" ]; then
  echo "FAIL: PREMISE not met — state does not record ${LEAF_ID} as ${LEAF_A} and ${KEEPER_ID} as ${KEEPER_A}" >&2
  exit 1
fi

echo "==> Phase 2i: two failed deploys: ${LEAF_ID} is replaced by ${LEAF_B}, then ${KEEPER_ID} moves to ${KEEPER_B} reading it"
for round in leftover-leaf leftover-keeper; do
  set +e
  LO_OUT=$(CDKD_TEST_UPDATE="${round}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --no-rollback \
    --force-stateful-recreation \
    --yes 2>&1)
  LO_RC=$?
  set -e
  printf '%s\n' "${LO_OUT}"
  if [ "${LO_RC}" -eq 0 ]; then
    echo "FAIL: PREMISE not met — the ${round} deploy with Gate failing succeeded" >&2
    exit 1
  fi
done
if [ "$(state_json | jq -r --arg id "${LEAF_ID}" '.resources[$id].physicalId')" != "${LEAF_B}" ] ||
  [ "$(state_json | jq -r --arg id "${KEEPER_ID}" '.resources[$id].physicalId')" != "${KEEPER_B}" ] ||
  [ "$(param_value "holder/${KEEPER_B}")" != "${LEAF_B}" ] ||
  [ "$(state_json | jq -r --arg id "${KEEPER_ID}" '(.resources[$id].noEchoLeaves // []) | length')" = "0" ]; then
  echo "FAIL: PREMISE not met — ${KEEPER_ID} is not on ${KEEPER_B} reading ${LEAF_B} with a NoEcho leaf" >&2
  exit 1
fi
echo "    OK: PREMISE — ${LEAF_ID} on ${LEAF_B}, ${KEEPER_ID} on ${KEEPER_B}, two segments"

echo "==> Phase 2i: cdkd rollback, interrupted once ${KEEPER_ID} is back on its old id, leaves ${KEEPER_B} live with no record"
aws ssm put-parameter --name "${ROOT}/slow-keeper" --value yes --type String \
  --overwrite --region "${REGION}" >/dev/null
gone_probe aws ssm get-parameter --name "${ROOT}/release-keeper" --region "${REGION}" || {
  echo "FAIL: PREMISE not met — ${ROOT}/release-keeper exists before the interrupt" >&2
  exit 1
}
INT_LOG=$(mktemp)
INT_PID=""
node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force >"${INT_LOG}" 2>&1 &
INT_PID=$!
waited=0
until param_present pausing-keeper; do
  if ! kill -0 "${INT_PID}" 2>/dev/null || [ "${waited}" -ge 180 ]; then
    cat "${INT_LOG}"
    echo "FAIL: PREMISE not met — the rollback never reached Anchor's slow revert" >&2
    exit 1
  fi
  sleep 2
  waited=$((waited + 2))
done
# Anchor's revert, which follows Keeper's, is held until release-keeper exists: the interrupt is in
# before it returns, so the cleanup sends the id Keeper left nothing, and the older segment is not
# replayed.
kill -TERM "${INT_PID}" 2>/dev/null || true
sleep 2
aws ssm put-parameter --name "${ROOT}/release-keeper" --value yes --type String \
  --overwrite --region "${REGION}" >/dev/null
INT_RC=0
wait "${INT_PID}" || INT_RC=$?
INT_PID=""
LR_TXT=$(strip_ansi <"${INT_LOG}")
rm -f "${INT_LOG}"
printf '%s\n' "${LR_TXT}"
aws ssm delete-parameter --name "${ROOT}/slow-keeper" --region "${REGION}" >/dev/null
aws ssm delete-parameter --name "${ROOT}/release-keeper" --region "${REGION}" >/dev/null
aws ssm delete-parameter --name "${ROOT}/pausing-keeper" --region "${REGION}" >/dev/null
if [ "${INT_RC}" -eq 0 ] || ! grep -qF "Rollback interrupted. Journal preserved" <<<"${LR_TXT}"; then
  echo "FAIL: PREMISE not met — the rollback did not stop on the interrupt (exit ${INT_RC})" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${KEEPER_ID}" '.resources[$id].physicalId')" != "${KEEPER_A}" ] ||
  [ "$(state_json | jq -r --arg id "${LEAF_ID}" '.resources[$id].physicalId')" != "${LEAF_B}" ] ||
  [ "$(state_json | jq -r --arg k "${KEEPER_B}" '[(.supersededResources // [])[] | select(.state.physicalId == $k)] | length')" != "0" ] ||
  ! param_present "holder/${KEEPER_B}"; then
  echo "FAIL: PREMISE not met — ${KEEPER_ID} is not back on ${KEEPER_A} with ${KEEPER_B} live and unlisted, ${LEAF_ID} on ${LEAF_B}" >&2
  exit 1
fi
JOURNAL_2I=$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)
if [ "$(jq -r '.segments | length' <<<"${JOURNAL_2I}")" != "1" ]; then
  echo "FAIL: PREMISE not met — the interrupt did not stop between the two segments" >&2
  exit 1
fi
SAVED_2I=$(jq -r --arg k "${KEEPER_B}" --arg l "${LEAF_ID}" --arg p "${LEAF_B}" \
  '[(.segments[0].leftLiveReads // [])[] | select(.logicalId == $l and .physicalId == $p) | (.leftBy // [])[] | select(.physicalId == $k)] | length' \
  <<<"${JOURNAL_2I}")
if [ "${SAVED_2I}" = "0" ]; then
  echo "FAIL (#9656): the older segment saved no read of ${LEAF_ID} (${LEAF_B}) by ${KEEPER_B}, which the stopped pass left live" >&2
  exit 1
fi
echo "    OK: PREMISE — ${KEEPER_B} live and unlisted, its reads saved on the older segment"

echo "==> Phase 2i: the re-run keeps ${LEAF_B}, which ${KEEPER_B}, left live by the stopped pass, still reads"
set +e
LR2_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
LR2_RC=$?
set -e
printf '%s\n' "${LR2_OUT}"
LR2_TXT=$(printf '%s' "${LR2_OUT}" | strip_ansi)
if [ "${LR2_RC}" -ne 0 ] && [ "${LR2_RC}" -ne 2 ]; then
  echo "FAIL: the re-run exited ${LR2_RC}, expected 0 or 2" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${LEAF_ID}" '.resources[$id].physicalId')" != "${LEAF_A}" ]; then
  echo "FAIL: PREMISE not met — the re-run did not put ${LEAF_ID} back on ${LEAF_A}" >&2
  exit 1
fi
if gone_probe aws ssm get-parameter --name "${LEAF_B}" --region "${REGION}"; then
  echo "FAIL (#9656): the re-run deleted ${LEAF_B} while ${KEEPER_B}, left live by the stopped pass, still reads it" >&2
  exit 1
fi
if ! grep -qE "${KEEPER_ID}(, whose copy this rollback leaves in AWS without tracking it,|, left in AWS by this rollback without a record,) still (uses?|reads?) it" <<<"${LR2_TXT}"; then
  echo "FAIL (#9656): no kept line names ${KEEPER_ID} as still reading ${LEAF_B}" >&2
  exit 1
fi
echo "    OK: ${LEAF_B} kept and live while ${KEEPER_B}, which only the journal remembered, reads it"

echo "==> Phase 2i: delete what the rollback left untracked; a clean deploy removes ${LEAF_ID} and ${KEEPER_ID}"
aws ssm delete-parameter --name "${ROOT}/holder/${KEEPER_B}" --region "${REGION}" >/dev/null
if [ "$(state_json | jq -r --arg l "${LEAF_B}" '[(.supersededResources // [])[] | select(.state.physicalId == $l)] | length')" = "0" ]; then
  echo "    NOTE: the re-run kept ${LEAF_B} unlisted; deleting it by hand"
  aws ssm delete-parameter --name "${LEAF_B}" --region "${REGION}" >/dev/null
fi
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
if [ "$(state_json | jq -r '(.supersededResources // []) | length')" != "0" ]; then
  echo "FAIL: state still lists superseded resources after Phase 2i's clean deploy" >&2
  exit 1
fi
assert_gone "${LEAF_A} outlived the clean deploy" aws ssm get-parameter --name "${LEAF_A}" --region "${REGION}"
assert_gone "${LEAF_B} outlived the clean deploy" aws ssm get-parameter --name "${LEAF_B}" --region "${REGION}"
echo "    OK: Phase 2i left nothing behind"

echo "==> Phase 2j: two failed deploys: ${CR_ID} moves to ${NAME_8}, then answers ${NAME_2} again"
for reuse in reuse-away reuse-back; do
  set +e
  REUSE_OUT=$(CDKD_TEST_UPDATE="${reuse}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes 2>&1)
  REUSE_RC=$?
  set -e
  echo "${REUSE_OUT}"
  if [ "${REUSE_RC}" -eq 0 ]; then
    echo "FAIL: PREMISE not met — the ${reuse} deploy succeeded, but Gate must fail it" >&2
    exit 1
  fi
done
if [ "$(state_json | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')" != "${NAME_2}" ] ||
  [ "$(param_value "updated/${NAME_2}")" != "${NAME_8}" ]; then
  echo "FAIL: PREMISE not met — ${CR_ID} did not move to ${NAME_8} and back to ${NAME_2}" >&2
  exit 1
fi
aws ssm put-parameter --name "${ROOT}/res/${NAME_2}" --value user-data --type String \
  --overwrite --region "${REGION}" >/dev/null

if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - | jq -r '.segments | length')" != "2" ]; then
  echo "FAIL: PREMISE not met — the journal does not hold two segments" >&2
  exit 1
fi

echo "==> Phase 2j: cdkd rollback keeps ${NAME_2}, which the older segment goes back to"
# Gate's failed update may read the ids, which holds their deletes until it is reverted.
REUSE_RB=$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1) || {
  echo "${REUSE_RB}"
  echo "FAIL: the rollback of the two failed deploys failed" >&2
  exit 1
}
echo "${REUSE_RB}"
if param_present "deleted/${NAME_2}" || [ "$(param_value "res/${NAME_2}")" != "user-data" ]; then
  echo "FAIL (#9713): the rollback deleted ${NAME_2}, the object it went back to" >&2
  exit 1
fi
if ! param_present "deleted/${NAME_8}" || param_present "res/${NAME_8}"; then
  echo "FAIL (#9713): ${NAME_8}, which the first failed deploy made, was not sent its Delete" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${CR_ID}" '[.resources[$id].physicalId, (.supersededResources // [] | length)] | join(" ")')" != "${NAME_2} 0" ]; then
  echo "FAIL (#9713): state does not record ${NAME_2} alone after the rollback" >&2
  exit 1
fi
echo "    OK: ${CR_ID} is back on ${NAME_2} with its user data; ${NAME_8} is deleted; nothing pending"

echo "==> Phase 2g: two failed deploys: ${CR_ID} moves to ${NAME_7}, then ${LATE_ID} is created reading it"
for round in interrupt-old interrupt-new; do
  set +e
  IR_OUT=$(CDKD_TEST_UPDATE="${round}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --no-rollback \
    --yes 2>&1)
  IR_RC=$?
  set -e
  printf '%s\n' "${IR_OUT}"
  if [ "${IR_RC}" -eq 0 ]; then
    echo "FAIL: PREMISE not met — the ${round} deploy with a failing Gate succeeded" >&2
    exit 1
  fi
done
SEGMENTS_2G=$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" - | jq -r '.segments | length')
if [ "${SEGMENTS_2G}" != "2" ]; then
  echo "FAIL: PREMISE not met — the journal holds ${SEGMENTS_2G} segment(s), expected 2" >&2
  exit 1
fi
if [ "$(param_value late)" != "${NAME_7}" ]; then
  echo "FAIL: PREMISE not met — ${LATE_ID} does not name ${NAME_7}" >&2
  exit 1
fi
echo "    OK: PREMISE — two segments; ${LATE_ID} names ${NAME_7}"

echo "==> Phase 2g: cdkd rollback --orphan ${LATE_ID}, interrupted inside the newer segment, then run again"
aws ssm put-parameter --name "${ROOT}/slow-pause" --value yes --type String \
  --overwrite --region "${REGION}" >/dev/null
gone_probe aws ssm get-parameter --name "${ROOT}/release-pause" --region "${REGION}" || {
  echo "FAIL: PREMISE not met — ${ROOT}/release-pause exists before the interrupt" >&2
  exit 1
}
# Gate's failed update may read Pause and Tail, which holds their deletes until it is reverted.
INT_LOG=$(mktemp)
INT_PID=""
node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --orphan "${LATE_ID}" \
  --revert-failed \
  --force >"${INT_LOG}" 2>&1 &
INT_PID=$!
waited=0
until param_present pausing; do
  if ! kill -0 "${INT_PID}" 2>/dev/null || [ "${waited}" -ge 180 ]; then
    cat "${INT_LOG}"
    echo "FAIL: PREMISE not met — the rollback never reached Pause's slow Delete" >&2
    exit 1
  fi
  sleep 2
  waited=$((waited + 2))
done
# Pause's Delete is held until release-pause exists: the interrupt is in before it returns, and
# Tail, deleted after Pause, keeps the newer segment journaled. SIGTERM is forwarded to the
# rollback's interrupt: it stops after the current operation.
kill -TERM "${INT_PID}" 2>/dev/null || true
sleep 2
aws ssm put-parameter --name "${ROOT}/release-pause" --value yes --type String \
  --overwrite --region "${REGION}" >/dev/null
INT_RC=0
wait "${INT_PID}" || INT_RC=$?
INT_PID=""
INT_TXT=$(strip_ansi <"${INT_LOG}")
rm -f "${INT_LOG}"
printf '%s\n' "${INT_TXT}"
aws ssm delete-parameter --name "${ROOT}/slow-pause" --region "${REGION}" >/dev/null
aws ssm delete-parameter --name "${ROOT}/release-pause" --region "${REGION}" >/dev/null
if ! grep -qF "Deleting created resource Pause" <<<"${INT_TXT}" ||
  grep -qF "Deleting created resource Tail" <<<"${INT_TXT}"; then
  echo "FAIL: PREMISE not met — the interrupt did not stop between Pause's and Tail's Delete" >&2
  exit 1
fi
if [ "${INT_RC}" -eq 0 ]; then
  echo "FAIL: PREMISE not met — the interrupted rollback exited 0" >&2
  exit 1
fi
if ! grep -qF "Rollback interrupted. Journal preserved" <<<"${INT_TXT}"; then
  echo "FAIL: PREMISE not met — the rollback did not stop on the interrupt" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${LATE_ID}" '.resources[$id] // empty | length')" != "" ]; then
  echo "FAIL: PREMISE not met — ${LATE_ID} is still in state after its --orphan step" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')" != "${NAME_7}" ]; then
  echo "FAIL: PREMISE not met — ${CR_ID} was reverted before the interrupt" >&2
  exit 1
fi
JOURNAL_2G=$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" -)
if [ "$(jq -r '.segments | length' <<<"${JOURNAL_2G}")" != "2" ]; then
  echo "FAIL: PREMISE not met — the interrupt did not stop inside the newer segment" >&2
  exit 1
fi
SAVED_2G=$(jq -r --arg id "${CR_ID}" --arg pid "${NAME_7}" \
  '[(.segments[-1].leftLiveReads // [])[] | select(.logicalId == $id and .physicalId == $pid) | .readers[]] | join(",")' \
  <<<"${JOURNAL_2G}")
if [ "${SAVED_2G}" != "${LATE_ID}" ]; then
  echo "FAIL (#9515): the newer segment saved '${SAVED_2G}' as ${CR_ID}@${NAME_7}'s left-live readers, expected ${LATE_ID}" >&2
  exit 1
fi
echo "    OK: PREMISE — interrupted after ${LATE_ID} left the state, before ${CR_ID}'s revert"
set +e
RR_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --orphan "${LATE_ID}" \
  --revert-failed \
  --force 2>&1)
RR_RC=$?
set -e
printf '%s\n' "${RR_OUT}"
RR_TXT=$(printf '%s' "${RR_OUT}" | strip_ansi)
if [ "${RR_RC}" -ne 0 ] && [ "${RR_RC}" -ne 2 ]; then
  echo "FAIL: the re-run exited ${RR_RC}, expected 0 or 2" >&2
  exit 1
fi
if [ "$(state_json | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')" != "${NAME_2}" ]; then
  echo "FAIL: PREMISE not met — the re-run did not revert ${CR_ID} to ${NAME_2}" >&2
  exit 1
fi
if ! grep -qF "moved off (${NAME_7}) is not sent a Delete" <<<"${RR_TXT}"; then
  echo "FAIL (#9515): the re-run never said it kept ${NAME_7} for ${LATE_ID}" >&2
  exit 1
fi
if ! grep -F "moved off (${NAME_7}) is not sent a Delete" <<<"${RR_TXT}" | grep -qF "stopped pass of this rollback left ${LATE_ID} in AWS, which may still read it"; then
  echo "FAIL (#9515): the re-run's kept line for ${NAME_7} does not name ${LATE_ID}, left by the stopped run" >&2
  exit 1
fi
if param_present "deleted/${NAME_7}"; then
  echo "FAIL (#9515): the re-run deleted ${NAME_7} while the --orphan ${LATE_ID} names it" >&2
  exit 1
fi
if [ "$(param_value late)" != "${NAME_7}" ] || ! param_present "res/${NAME_7}"; then
  echo "FAIL (#9515): res/${NAME_7} or ${LATE_ID}'s value is gone after the re-run" >&2
  exit 1
fi
echo "    OK: the re-run kept ${NAME_7} for ${LATE_ID}, which the interrupted run left in AWS"

echo "==> Phase 2g: a clean deploy sends the listed ${NAME_7} its Delete"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
if ! param_present "deleted/${NAME_7}"; then
  echo "FAIL (#9515): the clean deploy never sent the listed ${NAME_7} its Delete" >&2
  exit 1
fi
if [ "$(state_json | jq -r '(.supersededResources // []) | length')" != "0" ]; then
  echo "FAIL: state still lists superseded resources after the clean deploy" >&2
  exit 1
fi
if [ "$(param_value reader)" != "${NAME_2}" ]; then
  echo "FAIL: ${READER_ID} names '$(param_value reader)' after the clean deploy, expected ${NAME_2}" >&2
  exit 1
fi
echo "    OK: ${NAME_7} deleted; nothing pending"

echo "==> Phase 3: redeploy (Name = ${NAME_3}) with Gate failing, under --no-rollback"
set +e
FAIL_OUT=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback \
  --yes 2>&1)
FAIL_RC=$?
set -e
printf '%s\n' "${FAIL_OUT}"
if [ "${FAIL_RC}" -eq 0 ]; then
  echo "FAIL: PREMISE not met — the deploy with a failing Gate succeeded" >&2
  exit 1
fi
STATE_3=$(state_json)
RECORDED_3=$(printf '%s' "${STATE_3}" | jq -r --arg id "${CR_ID}" '.resources[$id].physicalId')
PENDING_3=$(printf '%s' "${STATE_3}" | jq -r --arg id "${CR_ID}" \
  '[(.supersededResources // [])[] | select(.logicalId == $id) | .state.physicalId] | join(",")')
if [ "${RECORDED_3}" != "${NAME_3}" ]; then
  echo "FAIL: PREMISE not met — ${CR_ID} records '${RECORDED_3}' after the failed deploy, expected ${NAME_3}" >&2
  exit 1
fi
if [ "${PENDING_3}" != "${NAME_2}" ]; then
  echo "FAIL (#6117): state lists '${PENDING_3}' as ${CR_ID}'s superseded old id after the failed deploy, expected ${NAME_2}" >&2
  exit 1
fi
if param_present "deleted/${NAME_2}"; then
  echo "FAIL (#6117): the failed deploy sent ${NAME_2} a Delete (only a successful deploy may)" >&2
  exit 1
fi
if ! param_present "res/${NAME_2}"; then
  echo "FAIL: res/${NAME_2} is gone after a failed deploy that sent no Delete" >&2
  exit 1
fi
echo "    OK: the failed deploy kept ${NAME_2} in state, unsent; ${CR_ID} records ${NAME_3}"

echo "==> Phase 4: clean destroy (this is the run the integ-destroy gate reads)"
set +e
DESTROY_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
DESTROY_RC=$?
set -e
printf '%s\n' "${DESTROY_OUT}"
DESTROY_TXT=$(printf '%s' "${DESTROY_OUT}" | strip_ansi)
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: the clean destroy exited ${DESTROY_RC}, expected 0" >&2
  exit 1
fi
# This positive grep also proves the capture holds destroy output, so the absence grep that
# follows is meaningful.
if ! grep -qF "Deleting ${CR_ID}'s superseded Custom::CdkdPhysidReplace (${NAME_2})" <<<"${DESTROY_TXT}"; then
  echo "FAIL (#6117): the destroy did not delete ${CR_ID}'s superseded old id ${NAME_2}" >&2
  exit 1
fi
if grep -q 'Destroy skipped ' <<<"${DESTROY_TXT}"; then
  echo "FAIL: the clean destroy still skipped something" >&2
  exit 1
fi
if ! param_present "deleted/${NAME_2}"; then
  echo "FAIL (#6117): the destroy never delivered ${NAME_2}'s Delete to the handler" >&2
  exit 1
fi
DELETED_2_WITH=$(param_value "deleted/${NAME_2}")
if [ "${DELETED_2_WITH}" != "${NAME_2}" ]; then
  echo "FAIL (#6117): the destroy's Delete of ${NAME_2} carried Name '${DELETED_2_WITH}', expected ${NAME_2}" >&2
  exit 1
fi
if ! param_present "deleted/${NAME_3}"; then
  echo "FAIL: ${NAME_3} did not get its Delete from the destroy" >&2
  exit 1
fi
for name in "${NAME_1}" "${NAME_2}" "${NAME_3}" "${NAME_4}" "${NAME_5}" "${NAME_6}" "${NAME_7}" "${NAME_8}"; do
  assert_gone "res/${name} still exists after the clean destroy (orphan)" \
    aws ssm get-parameter --name "${ROOT}/res/${name}" --region "${REGION}"
done
assert_gone "${READER_ID}'s ${ROOT}/reader still exists after the clean destroy (orphan)" \
  aws ssm get-parameter --name "${ROOT}/reader" --region "${REGION}"
assert_gone "Lambda ${FN_ON_EVENT} still exists after the clean destroy (orphan)" \
  aws lambda get-function --function-name "${FN_ON_EVENT}" --region "${REGION}"
LEFT_FNS=$(aws lambda list-functions --region "${REGION}" \
  --query "Functions[?starts_with(FunctionName, '${STACK}-')].FunctionName" --output text)
if [ -n "${LEFT_FNS}" ]; then
  echo "FAIL: functions still exist after the clean destroy (orphan): ${LEFT_FNS}" >&2
  exit 1
fi
LEFT_ROLES=$(aws iam list-roles \
  --query "Roles[?starts_with(RoleName, '${STACK}-')].RoleName" --output text)
if [ -n "${LEFT_ROLES}" ]; then
  echo "FAIL: IAM roles still exist after the clean destroy (orphan): ${LEFT_ROLES}" >&2
  exit 1
fi
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the clean destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: every id got its Delete; functions, roles, parameters and the state file are gone"

trap - EXIT INT TERM
sweep_params
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
for name in "${NAME_1}" "${NAME_2}" "${NAME_3}" "${NAME_4}" "${NAME_5}" "${NAME_6}" "${NAME_7}" "${NAME_8}"; do
  assert_gone "marker ${ROOT}/deleted/${name} survived the sweep" \
    aws ssm get-parameter --name "${ROOT}/deleted/${name}" --region "${REGION}"
done
for name in "${NAME_2}" "${NAME_3}" "${NAME_4}" "${NAME_5}" "${NAME_6}" "${NAME_7}" "${NAME_8}"; do
  assert_gone "marker ${ROOT}/updated/${name} survived the sweep" \
    aws ssm get-parameter --name "${ROOT}/updated/${name}" --region "${REGION}"
done
assert_gone "log group /aws/lambda/${FN_ON_EVENT} survived the sweep" \
  aws logs describe-log-streams --log-group-name "/aws/lambda/${FN_ON_EVENT}" --region "${REGION}"
LEFT_GROUPS=$(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}-" \
  --region "${REGION}" --query 'logGroups[].logGroupName' --output text)
if [ -n "${LEFT_GROUPS}" ]; then
  echo "FAIL: log groups survived the sweep: ${LEFT_GROUPS}" >&2
  exit 1
fi

echo ""
echo "[verify] PASS — custom-resource-physid-replace (#6117: the old physical id gets a Delete with the old properties after the Update; a failed deploy keeps it for destroy, which deletes it first; #9713: a rollback goes back to the old object without calling the handler, deletes the new one, and keeps an id an older failed deploy goes back to; #9470: cdkd rollback keeps the id it moved off while an --orphan reader names it; #9515: also for a failed update it left, and on a re-run after an interrupt)"
