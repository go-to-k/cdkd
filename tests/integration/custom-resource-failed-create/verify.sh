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

STACK="CdkdCrFailedCreate"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PREFIX="/CdkdCrFailedCreate"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Lambda creates `/aws/lambda/<function>` on first invoke and no stack resource owns it.
. ../cr-log-groups.sh

sweep_stack_roles() {
  (
    set +eu
    case "${STACK}" in
      CdkdCrFailedCreate) ;;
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
      CdkdCrFailedCreate) ;;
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
  echo "==> Cleanup: dropping any leftover stack resources and state"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    # With the app and the resource in it, or the Delete skips for want of the NoEcho value.
    CDKD_INTEG_ANSWER=success node "${LOCAL_DIST}" destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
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
  aws ssm delete-parameters --names "${PREFIX}/thing" "${PREFIX}/events" "${PREFIX}/keep" \
    --region "${REGION}" >/dev/null 2>&1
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

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

deploy_answering() { # usage: deploy_answering <answer> [flags...]; prints the output, sets RC
  local answer="$1"
  shift
  set +e
  CDKD_INTEG_ANSWER="${answer}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
  RC=$?
  set -e
}

forget_events() {
  aws ssm delete-parameter --name "${PREFIX}/events" --region "${REGION}" >/dev/null 2>&1 || true
}

expect_events() { # usage: expect_events <regex> <what>
  local events
  events=$(aws ssm get-parameter --name "${PREFIX}/events" --region "${REGION}" \
    --query Parameter.Value --output text) || return 1
  grep -qE "^$1\$" <<<"$(sed -E 's/:[0-9a-f]{8}( |$)/\1/g' <<<"${events}")" ||
    fail "$2: the handler got '${events}', expected '$1'"
  # Every request of one phase carries the same StackId, typed Items and NoEcho Token.
  [ "$(grep -oE ':[0-9a-f]{8}( |$)' <<<"${events}" | tr -d ' ' | sort -u | grep -c .)" = 1 ] ||
    fail "$2: the Delete carried another StackId, Items or Token than the Create: '${events}'"
  forget_events
}

thing() {
  aws ssm get-parameter --name "${PREFIX}/thing" --region "${REGION}" \
    --query Parameter.Value --output text
}

GENERATED="${STACK}-Thing-[0-9A-F]{12}"

echo "==> Phase 1: deploy the handler alone"
deploy_answering ""
[ "${RC}" -eq 0 ] || fail "the deploy of the handler exited ${RC}"

echo "==> Phase 2: the rollback of a failed Create sends the Delete"
for case in "failed-with-id thing" "failed-no-id ${GENERATED}" "throw ${GENERATED}"; do
  answer="${case%% *}"
  deploy_answering "${answer}"
  [ "${RC}" -ne 0 ] || fail "PREMISE not met: the deploy answering '${answer}' succeeded"
  expect_events "Create:${answer} Delete:${case#* }" "${answer}"
  assert_gone "what the failed Create (${answer}) made is still there (#9792)" \
    aws ssm get-parameter --name "${PREFIX}/thing" --region "${REGION}"
done
echo "    OK: each failed Create got its Delete"

echo "==> Phase 3: --no-rollback, then rollback --revert-failed"
CDKD_INTEG_PLAIN_TOKEN=true deploy_answering failed-with-id --no-rollback
[ "${RC}" -ne 0 ] || fail "PREMISE not met: the deploy succeeded"
[ "$(thing)" = "failed-with-id" ] || fail "PREMISE not met: the failed Create made nothing"
node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_events "Create:failed-with-id Delete:thing" "rollback --revert-failed"
assert_gone "what the failed Create made survived rollback --revert-failed" \
  aws ssm get-parameter --name "${PREFIX}/thing" --region "${REGION}"
echo "    OK: rollback --revert-failed sent the Delete"

echo "==> Phase 4: --no-rollback, then a deploy that succeeds"
deploy_answering failed-no-id --no-rollback
[ "${RC}" -ne 0 ] || fail "PREMISE not met: the deploy succeeded"
deploy_answering success
[ "${RC}" -eq 0 ] || fail "the deploy after a failed Create exited ${RC}"
expect_events "Create:failed-no-id Delete:${GENERATED} Create:success" "the next deploy"
[ "$(thing)" = "success" ] || fail "what the new Create made is gone"
echo "    OK: the Delete came before the new Create"

echo "==> Phase 5: --no-rollback, then a deploy without the resource and its handler"
CDKD_INTEG_ANSWER=success node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
expect_events "Delete:thing" "destroying the custom resource"
CDKD_INTEG_PLAIN_TOKEN=true deploy_answering failed-with-id --no-rollback
[ "${RC}" -ne 0 ] || fail "PREMISE not met: the deploy succeeded"
CDKD_INTEG_NO_HANDLER=true deploy_answering ""
[ "${RC}" -eq 0 ] || fail "the deploy without the handler exited ${RC}"
expect_events "Create:failed-with-id Delete:thing" "the deploy without the handler"
assert_gone "what the failed Create made survived the deploy that removed its handler" \
  aws ssm get-parameter --name "${PREFIX}/thing" --region "${REGION}"
echo "    OK: the Delete came before the handler was deleted"

echo "==> Phase 6: --no-rollback, then destroy"
deploy_answering throw --no-rollback
[ "${RC}" -ne 0 ] || fail "PREMISE not met: the deploy succeeded"
CDKD_INTEG_ANSWER=throw node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
expect_events "Create:throw Delete:${GENERATED}" "destroy"
assert_gone "what the failed Create made survived the destroy" \
  aws ssm get-parameter --name "${PREFIX}/thing" --region "${REGION}"
LEFT_FNS=$(aws lambda list-functions --region "${REGION}" \
  --query "Functions[?starts_with(FunctionName, '${STACK}-')].FunctionName" --output text)
[ -z "${LEFT_FNS}" ] || fail "functions still exist after the destroy: ${LEFT_FNS}"
LEFT_ROLES=$(aws iam list-roles \
  --query "Roles[?starts_with(RoleName, '${STACK}-')].RoleName" --output text)
[ -z "${LEFT_ROLES}" ] || fail "IAM roles still exist after the destroy: ${LEFT_ROLES}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: functions, roles and the state file are gone"

trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"

echo ""
echo "[verify] PASS — custom-resource-failed-create (#9792)"
