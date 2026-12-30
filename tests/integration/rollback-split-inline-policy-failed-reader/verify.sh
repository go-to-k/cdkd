#!/usr/bin/env bash
# BSD-portable (macOS): no `grep -P`, no `date -d`, no GNU-only flags.
#
# #9531: `cdkd rollback` reverses a standalone inline policy's create-first replacement in two
# steps: it re-creates the old policy before a reader whose revert needs it, and deletes the new
# one after. No `supersededResources` entry can list an inline policy, so when that reader's revert
# fails the delete still runs, and the rollback must warn that the reader may name the deleted copy.
# A re-run with the revert still failing warns again from the journal (#9579). A re-run then
# reverts the reader. Every rollback passes --revert-failed: Gate's failed update, left unreverted,
# would hold every copy of Policy it orders after.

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

STACK="CdkdRollbackSplitInlineReader"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
# Must match lib/rollback-split-inline-policy-failed-reader-stack.ts.
POLICY_ID="Policy"
READER_ID="Reader"
HOLDER_ROLE="${STACK}-holder"
POLICY_1="${STACK}-p1"
POLICY_2="${STACK}-p2"
FN_ON_EVENT="${STACK}-on-event"
ROOT="/cdkd-integ/${STACK}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Lambda creates `/aws/lambda/<function>` on first invoke and no stack resource owns it.
. ../cr-log-groups.sh

sweep_params() {
  (
    set +eu
    case "${ROOT}" in
      /cdkd-integ/CdkdRollbackSplitInlineReader) ;;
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
      CdkdRollbackSplitInlineReader) ;;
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
      CdkdRollbackSplitInlineReader) ;;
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

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null
}

strip_ansi() {
  sed $'s/\033\[[0-9;]*m//g'
}

reader_value() {
  aws ssm get-parameter --name "${ROOT}/reader" --region "${REGION}" \
    --query Parameter.Value --output text
}

# The holder role's inline policy names, sorted, one per line.
inline_policies() {
  aws iam list-role-policies --role-name "${HOLDER_ROLE}" --query 'PolicyNames[]' --output text |
    tr '\t' '\n' | sed '/^$/d' | sort
}

echo "==> Phase 1: deploy (${POLICY_ID} is ${POLICY_1}; ${READER_ID} holds b)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if [ "$(inline_policies)" != "${POLICY_1}" ]; then
  echo "FAIL: PREMISE not met — ${HOLDER_ROLE}'s inline policies are '$(inline_policies)', expected ${POLICY_1}" >&2
  exit 1
fi
if [ "$(reader_value)" != "b" ]; then
  echo "FAIL: PREMISE not met — ${READER_ID} holds '$(reader_value)', expected b" >&2
  exit 1
fi
if ! state_json | jq -e --arg id "${READER_ID}" --arg p "${POLICY_ID}" \
  '.resources[$id].dependencies | index($p) != null' >/dev/null; then
  echo "FAIL: PREMISE not met — ${READER_ID}'s record does not depend on ${POLICY_ID}" >&2
  exit 1
fi
echo "    OK: ${POLICY_ID} is ${POLICY_1}; ${READER_ID} holds b and depends on it"

echo "==> Phase 2: rename ${POLICY_ID} (create-first), change ${READER_ID}, fail at Gate (--no-rollback)"
set +e
FAIL_OUT=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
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
if ! grep -qF "Replacing ${POLICY_ID} (AWS::IAM::RolePolicy)" <<<"${FAIL_TXT}"; then
  echo "FAIL: PREMISE not met — no replacement line for ${POLICY_ID} (wording drift?)" >&2
  exit 1
fi
if [ "$(inline_policies)" != "${POLICY_2}" ]; then
  echo "FAIL: PREMISE not met — after the replacement ${HOLDER_ROLE} holds '$(inline_policies)', expected only ${POLICY_2}" >&2
  exit 1
fi
if [ "$(reader_value)" != "c" ]; then
  echo "FAIL: PREMISE not met — ${READER_ID} holds '$(reader_value)', expected c" >&2
  exit 1
fi
echo "    OK: ${POLICY_ID} replaced by ${POLICY_2} (${POLICY_1} deleted); ${READER_ID} holds c; Gate failed"

echo "==> Phase 3: cdkd rollback --revert-failed with ${READER_ID}'s revert failing"
aws ssm put-parameter --name "${ROOT}/block-reader" --value yes --type String \
  --overwrite --region "${REGION}" >/dev/null
set +e
RB1_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert-failed \
  --force 2>&1)
RB1_RC=$?
set -e
printf '%s\n' "${RB1_OUT}"
RB1_TXT=$(printf '%s' "${RB1_OUT}" | strip_ansi)
if [ "${RB1_RC}" -eq 0 ]; then
  echo "FAIL: PREMISE not met — the rollback succeeded although ${READER_ID}'s revert was blocked" >&2
  exit 1
fi
if ! grep -qF "cdkd-integ deliberate Reader update failure" <<<"${RB1_TXT}"; then
  echo "FAIL: PREMISE not met — ${READER_ID}'s revert did not fail on the block" >&2
  exit 1
fi
# The two steps: the re-create ran ahead of the reader, the new copy's delete after it.
if ! grep -qF "old ${POLICY_ID} re-created first; the new resource" <<<"${RB1_TXT}"; then
  echo "FAIL: PREMISE not met — ${POLICY_ID}'s reversal did not split around ${READER_ID} (wording drift?)" >&2
  exit 1
fi
if [ "$(inline_policies)" != "${POLICY_1}" ]; then
  echo "FAIL: after the rollback ${HOLDER_ROLE} holds '$(inline_policies)', expected only the re-created ${POLICY_1}" >&2
  exit 1
fi
if [ "$(reader_value)" != "c" ]; then
  echo "FAIL: PREMISE not met — ${READER_ID} holds '$(reader_value)' after its failed revert, expected c" >&2
  exit 1
fi
# The warning and its sentinel: a reworded line fails on the second marker.
WARN_LINE="${READER_ID} may still name a copy of ${POLICY_ID} that this rollback no longer keeps: it let the new one go when it re-created the old one."
if ! grep -qF "${WARN_LINE}" <<<"${RB1_TXT}"; then
  if grep -qF "may still name a copy of ${POLICY_ID}" <<<"${RB1_TXT}"; then
    echo "FAIL: the warning for ${READER_ID} is worded differently than this fixture expects" >&2
  else
    echo "FAIL (#9531): the rollback deleted ${POLICY_ID}'s new copy under ${READER_ID}, whose revert failed, without a warning" >&2
  fi
  exit 1
fi
echo "    OK: ${POLICY_1} re-created, ${POLICY_2} deleted, and the rollback warned that ${READER_ID} may name it"

# Prints the Policy op's reversal stamp as newCopy/newCopyDeleted, or "absent"; fails on an unreadable journal.
journal_reversal() {
  local body
  body=$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -) || return 1
  jq -r --arg id "${POLICY_ID}" '[.segments[].operations[]? | select(.logicalId == $id) | (.reversal // null | if . == null then "absent" else "\(.newCopy)/\(.newCopyDeleted // "none")" end)] | first // "no-op"' <<<"${body}" || return 1
}
REV_3=$(journal_reversal) || { echo "FAIL: phase 3: rollback-journal.json unreadable" >&2; exit 1; }
if [ "${REV_3}" != "deleted/after" ]; then
  echo "FAIL (#9579): the journaled ${POLICY_ID} op records its reversal as '${REV_3}', expected deleted/after (the landed delete)" >&2
  exit 1
fi
echo "    OK: the journal records that ${POLICY_ID}'s new copy was deleted after the re-create"

echo "==> Phase 3b: re-run cdkd rollback --revert-failed with ${READER_ID}'s revert still failing (#9579)"
set +e
RB1B_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert-failed \
  --force 2>&1)
RB1B_RC=$?
set -e
printf '%s\n' "${RB1B_OUT}"
RB1B_TXT=$(printf '%s' "${RB1B_OUT}" | strip_ansi)
if [ "${RB1B_RC}" -eq 0 ] || ! grep -qF "cdkd-integ deliberate Reader update failure" <<<"${RB1B_TXT}"; then
  echo "FAIL: PREMISE not met — the re-run did not fail on ${READER_ID}'s blocked revert (rc ${RB1B_RC})" >&2
  exit 1
fi
if grep -qF "old ${POLICY_ID} re-created" <<<"${RB1B_TXT}"; then
  echo "FAIL: PREMISE not met — the re-run reversed ${POLICY_ID} again instead of reading it as done" >&2
  exit 1
fi
if ! grep -qF "${WARN_LINE}" <<<"${RB1B_TXT}"; then
  if grep -qF "may still name a copy of ${POLICY_ID}" <<<"${RB1B_TXT}"; then
    echo "FAIL: the re-run's warning for ${READER_ID} is worded differently than this fixture expects" >&2
  else
    echo "FAIL (#9579): the re-run forgot that the first run deleted ${POLICY_ID}'s new copy, and did not warn that ${READER_ID} may name it" >&2
  fi
  exit 1
fi
if [ "$(inline_policies)" != "${POLICY_1}" ] || [ "$(reader_value)" != "c" ]; then
  echo "FAIL: the re-run changed ${HOLDER_ROLE}'s policies ('$(inline_policies)') or ${READER_ID} ('$(reader_value)')" >&2
  exit 1
fi
echo "    OK: the re-run read the journal and warned again that ${READER_ID} may name the deleted copy"

echo "==> Phase 4: re-run cdkd rollback --revert-failed: ${READER_ID} reverts"
aws ssm delete-parameter --name "${ROOT}/block-reader" --region "${REGION}" >/dev/null
set +e
RB2_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --revert-failed \
  --force 2>&1)
RB2_RC=$?
set -e
printf '%s\n' "${RB2_OUT}"
RB2_TXT=$(printf '%s' "${RB2_OUT}" | strip_ansi)
if [ "${RB2_RC}" -ne 0 ]; then
  echo "FAIL: the re-run rollback exited ${RB2_RC}, expected 0" >&2
  exit 1
fi
if grep -qF "may still name a copy of ${POLICY_ID}" <<<"${RB2_TXT}"; then
  echo "FAIL: the re-run warned of ${READER_ID} again after its revert succeeded" >&2
  exit 1
fi
if [ "$(reader_value)" != "b" ]; then
  echo "FAIL: ${READER_ID} holds '$(reader_value)' after the re-run, expected b" >&2
  exit 1
fi
if [ "$(inline_policies)" != "${POLICY_1}" ]; then
  echo "FAIL: after the re-run ${HOLDER_ROLE} holds '$(inline_policies)', expected only ${POLICY_1}" >&2
  exit 1
fi
echo "    OK: ${READER_ID} back on b; ${HOLDER_ROLE} holds only ${POLICY_1}"

echo "==> Phase 5: clean destroy (this is the run the integ-destroy gate reads)"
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
assert_gone "role ${HOLDER_ROLE} still exists after the clean destroy (orphan)" \
  aws iam get-role --role-name "${HOLDER_ROLE}"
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
echo "    OK: role, function, roles, parameter and the state file are gone"

trap - EXIT INT TERM
sweep_params
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
assert_gone "marker ${ROOT}/block-reader survived the sweep" \
  aws ssm get-parameter --name "${ROOT}/block-reader" --region "${REGION}"
LEFT_GROUPS=$(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}-" \
  --region "${REGION}" --query 'logGroups[].logGroupName' --output text)
if [ -n "${LEFT_GROUPS}" ]; then
  echo "FAIL: log groups survived the sweep: ${LEFT_GROUPS}" >&2
  exit 1
fi

echo ""
echo "[verify] PASS — rollback-split-inline-policy-failed-reader (#9531: cdkd rollback re-creates a renamed inline policy ahead of a reader whose revert needs it, deletes the new one after, warns that the failed reader may still name it, warns again from the journal on a re-run whose revert still fails (#9579), and a re-run reverts the reader)"
