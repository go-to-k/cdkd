#!/usr/bin/env bash
# BSD-portable (macOS): no `grep -P`, no `date -d`, no GNU-only flags.
#
# #9571: a failed `--replace` deploy renames a role, changes the `Type` of a custom resource naming
# it (its handler answers the same physical id for either type, so the old copy is deleted first)
# and replaces a role reading the custom resource. `cdkd rollback` keeps that reader's new copy
# listed as superseded (its delete is refused). It cannot delete the custom resource's new copy
# first (its old properties name the role copy the deploy replaced), so it re-creates first and
# the old handler adopts the live copy. Nothing deleted the custom resource, so the rollback must
# not warn that the listed copy uses a new resource "which state no longer tracks".

set -euo pipefail

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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

STACK="CdkdRollbackTypeChangeListed"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match lib/rollback-type-change-listed-reader-stack.ts.
TARGET_ID="Target"
READER_ID="Reader"
TARGET_PHYS="${STACK}-target"
UPSTREAM_ID="Upstream"
UP_1="${STACK}-up-1"
UP_2="${STACK}-up-2"
READER_1="${STACK}-reader-1"
READER_2="${STACK}-reader-2"
HOLD_PROFILE="${STACK}-hold"
FN_ON_EVENT="${STACK}-on-event"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Lambda creates `/aws/lambda/<function>` on first invoke and no stack resource owns it.
. ../cr-log-groups.sh

sweep_profile() {
  (
    set +eu
    for role in $(aws iam get-instance-profile --instance-profile-name "${HOLD_PROFILE}" \
      --query 'InstanceProfile.Roles[].RoleName' --output text 2>/dev/null); do
      aws iam remove-role-from-instance-profile --instance-profile-name "${HOLD_PROFILE}" \
        --role-name "${role}" >/dev/null 2>&1
    done
    aws iam delete-instance-profile --instance-profile-name "${HOLD_PROFILE}" >/dev/null 2>&1
  )
}

sweep_stack_roles() {
  (
    set +eu
    case "${STACK}" in
      CdkdRollbackTypeChangeListed) ;;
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
      CdkdRollbackTypeChangeListed) ;;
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
  echo "==> Cleanup: dropping any leftover stack resources, the hold profile and state"
  set +eu
  sweep_profile
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  sweep_stack_functions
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
  echo "FAIL: ${LOCAL_DIST} not found — run \`vp run build\` first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null
}

strip_ansi() {
  sed $'s/\033\[[0-9;]*m//g'
}

target_record() { # prints Target's recorded type/physicalId
  state_json | jq -r --arg id "${TARGET_ID}" '.resources[$id] | "\(.resourceType)/\(.physicalId)"'
}

echo "==> Phase 1: deploy (${TARGET_ID} is Custom::CdkdTypeChangeOld; ${READER_ID} is ${READER_1})"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if [ "$(target_record)" != "Custom::CdkdTypeChangeOld/${TARGET_PHYS}" ]; then
  echo "FAIL: PREMISE not met — ${TARGET_ID} records '$(target_record)'" >&2
  exit 1
fi
if ! state_json | jq -e --arg id "${READER_ID}" --arg t "${TARGET_ID}" --arg r "${READER_1}" \
  '.resources[$id].physicalId == $r and (.resources[$id].dependencies | index($t) != null)' >/dev/null; then
  echo "FAIL: PREMISE not met — ${READER_ID} is not ${READER_1} depending on ${TARGET_ID}" >&2
  exit 1
fi
echo "    OK: ${TARGET_ID} is ${TARGET_PHYS}; ${READER_ID} is ${READER_1} and reads it"

echo "==> Phase 2: rename ${UPSTREAM_ID}, change ${TARGET_ID}'s Type, rename ${READER_ID}, fail at Gate (--replace --no-rollback)"
set +e
FAIL_OUT=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --replace \
  --no-rollback \
  --yes 2>&1)
FAIL_RC=$?
set -e
printf '%s\n' "${FAIL_OUT}"
FAIL_TXT=$(printf '%s' "${FAIL_OUT}" | strip_ansi)
if [ "${FAIL_RC}" -eq 0 ] || ! grep -qF 'cdkd-integ deliberate Gate failure' <<<"${FAIL_TXT}"; then
  echo "FAIL: PREMISE not met — the deploy did not fail at Gate (rc ${FAIL_RC})" >&2
  exit 1
fi
if [ "$(target_record)" != "Custom::CdkdTypeChangeNew/${TARGET_PHYS}" ]; then
  echo "FAIL: PREMISE not met — after the Type change ${TARGET_ID} records '$(target_record)'" >&2
  exit 1
fi
if ! grep -qF "and --replace is set — deleting old ${TARGET_ID}" <<<"${FAIL_TXT}"; then
  echo "FAIL: PREMISE not met — ${TARGET_ID}'s Type change did not delete its old copy first (wording drift?)" >&2
  exit 1
fi
aws iam get-role --role-name "${UP_2}" >/dev/null
aws iam get-role --role-name "${READER_2}" >/dev/null
echo "    OK: ${TARGET_ID} is Custom::CdkdTypeChangeNew under the same id (old copy deleted first); ${UP_2} and ${READER_2} exist; Gate failed"

echo "==> Phase 3: hold ${READER_2} in an instance profile no record names, so its delete is refused"
aws iam create-instance-profile --instance-profile-name "${HOLD_PROFILE}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${HOLD_PROFILE}" --role-name "${READER_2}"
# The deploy deferred ${READER_1}'s delete; with it gone the rollback re-creates it and keeps
# ${READER_2} listed, where a re-adopt would put the refused copy back in the record instead.
aws iam delete-role --role-name "${READER_1}"
assert_gone "${READER_1} still exists after its out-of-band delete" \
  aws iam get-role --role-name "${READER_1}"

echo "==> Phase 4: cdkd rollback --revert-failed"
# Gate's failed update, left unreverted, would hold every copy of ${READER_ID} it orders after.
set +e
RB_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert-failed \
  --force 2>&1)
RB_RC=$?
set -e
printf '%s\n' "${RB_OUT}"
RB_TXT=$(printf '%s' "${RB_OUT}" | strip_ansi)
echo "    cdkd rollback exited ${RB_RC}"
if [ "$(target_record)" != "Custom::CdkdTypeChangeOld/${TARGET_PHYS}" ]; then
  echo "FAIL: PREMISE not met — after the rollback ${TARGET_ID} records '$(target_record)', expected Custom::CdkdTypeChangeOld/${TARGET_PHYS}" >&2
  exit 1
fi
if ! state_json | jq -e --arg id "${UPSTREAM_ID}" --arg u "${UP_1}" '.resources[$id].physicalId == $u' >/dev/null; then
  echo "FAIL: PREMISE not met — ${UPSTREAM_ID} is not back on ${UP_1} after the rollback" >&2
  exit 1
fi
if ! grep -qF "${TARGET_ID} adopted the live resource" <<<"${RB_TXT}"; then
  echo "FAIL: PREMISE not met — the rollback did not say ${TARGET_ID}'s old handler adopted the live resource (wording drift?)" >&2
  exit 1
fi
if ! state_json | jq -e --arg id "${READER_ID}" --arg t "${TARGET_ID}" --arg r "${READER_2}" \
  '[.supersededResources[]? | select(.logicalId == $id and .state.physicalId == $r and (.state.dependencies | index($t) != null))] | length == 1' >/dev/null; then
  echo "FAIL: PREMISE not met — ${READER_2} is not listed as a superseded copy of ${READER_ID} reading ${TARGET_ID}" >&2
  exit 1
fi
aws iam get-role --role-name "${READER_2}" >/dev/null
# The advisory and its sentinel: a reworded advisory still names the listed copy's target.
if grep -qF "which state no longer tracks" <<<"${RB_TXT}" ||
  grep -qF "a copy of ${READER_ID} stays recorded as superseded" <<<"${RB_TXT}"; then
  echo "FAIL (#9571): the rollback warned that the listed ${READER_2} uses a new ${TARGET_ID} state no longer tracks, though the old handler kept it under ${TARGET_PHYS}" >&2
  exit 1
fi
echo "    OK: ${TARGET_ID} adopted under ${TARGET_PHYS}, ${READER_2} listed, and no false advisory"

echo "==> Phase 5: release the hold, then a clean destroy (this is the run the integ-destroy gate reads)"
aws iam remove-role-from-instance-profile --instance-profile-name "${HOLD_PROFILE}" --role-name "${READER_2}"
aws iam delete-instance-profile --instance-profile-name "${HOLD_PROFILE}"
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
if grep -q 'Destroy skipped ' <<<"${DESTROY_TXT}"; then
  echo "FAIL: the clean destroy still skipped something" >&2
  exit 1
fi
assert_gone "role ${UP_1} still exists after the clean destroy (orphan)" \
  aws iam get-role --role-name "${UP_1}"
assert_gone "role ${UP_2} still exists after the clean destroy (orphan)" \
  aws iam get-role --role-name "${UP_2}"
assert_gone "role ${READER_1} still exists after the clean destroy (orphan)" \
  aws iam get-role --role-name "${READER_1}"
assert_gone "listed role ${READER_2} still exists after the clean destroy (orphan)" \
  aws iam get-role --role-name "${READER_2}"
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
assert_gone "instance profile ${HOLD_PROFILE} still exists" \
  aws iam get-instance-profile --instance-profile-name "${HOLD_PROFILE}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the clean destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: roles, function, profile and the state file are gone"

trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
LEFT_GROUPS=$(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}-" \
  --region "${REGION}" --query 'logGroups[].logGroupName' --output text)
if [ -n "${LEFT_GROUPS}" ]; then
  echo "FAIL: log groups survived the sweep: ${LEFT_GROUPS}" >&2
  exit 1
fi

echo ""
echo "[verify] PASS — rollback-type-change-listed-reader (#9571: cdkd rollback re-creates a custom resource first across a --replace Type change whose delete-first reversal is blocked, adopts the copy its old handler answers with, and warns of no listed copy reading it)"
