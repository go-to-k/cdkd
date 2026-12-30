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

STACK="CdkdCrUrlExpiry"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
WORK_DIR=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Lambda creates `/aws/lambda/<function>` on first invoke and no stack resource owns it.
. ../cr-log-groups.sh

sweep_stack_roles() {
  (
    set +eu
    case "${STACK}" in
      CdkdCrUrlExpiry) ;;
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
      CdkdCrUrlExpiry) ;;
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
  if [ -n "${WORK_DIR:-}" ]; then
    rm -rf "${WORK_DIR}"
  fi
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
WORK_DIR=$(mktemp -d)

fail() {
  echo "FAIL: $1" >&2
  exit 1
}


# The SDK renews credentials in their last 5 minutes and cdkd renews the URL 2 minutes before its
# end: a stated life of 7 minutes gives a new credential after 2 and a new URL after 5.
CLAIMED_LIFE=420
DONE_AFTER=440

write_short_profile() { # usage: write_short_profile <start, epoch seconds>
  cat >"${WORK_DIR}/credentials.sh" <<SCRIPT
#!/usr/bin/env bash
set -euo pipefail
unset AWS_PROFILE AWS_CONFIG_FILE
[ -z "${AWS_PROFILE:-}" ] || export AWS_PROFILE="${AWS_PROFILE:-}"
[ -z "${AWS_CONFIG_FILE:-}" ] || export AWS_CONFIG_FILE="${AWS_CONFIG_FILE:-}"
aws configure export-credentials --format process |
  jq --argjson start "$1" --argjson life "${CLAIMED_LIFE}" '
    if now < \$start + \$life - 300
    then .Expiration = (\$start + \$life | todate)
    else .Expiration //= (now + 3600 | floor | todate)
    end'
SCRIPT
  chmod 700 "${WORK_DIR}/credentials.sh"
  cat >"${WORK_DIR}/config" <<CONFIG
[profile cdkd-integ-short]
region = ${REGION}
credential_process = ${WORK_DIR}/credentials.sh
CONFIG
}

executions() { # usage: executions; prints "<status> <arn>" lines, newest first
  aws stepfunctions list-executions --state-machine-arn "${MACHINE}" --region "${REGION}" \
    --query 'executions[].[status,executionArn]' --output text
}

echo "==> Phase 1: deploy the provider alone"
env -u CDKD_INTEG_DONE_AT node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
MACHINE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
  jq -r '[.resources[] | select(.resourceType == "AWS::StepFunctions::StateMachine")][0].physicalId')
case "${MACHINE}" in
  arn:*:states:*) ;;
  *) fail "PREMISE not met: no state machine in the state record" ;;
esac

echo "==> Phase 2: the handler answers after the URL's credentials expired"
START=$(date +%s)
DONE_AT=$((START + DONE_AFTER))
write_short_profile "${START}"
set +e
OUT=$(CDKD_INTEG_DONE_AT="${DONE_AT}" AWS_PROFILE=cdkd-integ-short AWS_CONFIG_FILE="${WORK_DIR}/config" \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose 2>&1)
RC=$?
set -e
if grep -qE 'X-Amz-(Signature|Security-Token)' <<<"${OUT}"; then
  fail "the verbose log holds a response URL"
fi
printf '%s\n' "${OUT}" | grep -vE ' DEBUG ' || true
[ "${RC}" -eq 0 ] || fail "the deploy exited ${RC}"
grep -qF "renewed its response URL until" <<<"${OUT}" || fail "cdkd did not renew the response URL (#9785)"
RESULT=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.Result')
[ "${RESULT}" = "answered" ] || fail "the output holds '${RESULT}', expected the handler's answer"
EXECUTIONS=$(executions)
STATUSES=$(awk '{print $1}' <<<"${EXECUTIONS}" | tr '\n' ' ')
[ "${STATUSES}" = "SUCCEEDED ABORTED " ] ||
  fail "the waiter executions are '${STATUSES}', expected 'SUCCEEDED ABORTED ' (newest first)"
URL_HASHES=""
for arn in $(awk '{print $2}' <<<"${EXECUTIONS}"); do
  HASH=$(aws stepfunctions describe-execution --execution-arn "${arn}" --region "${REGION}" \
    --query input --output text | jq -r .ResponseURL | shasum -a 256 | cut -c1-16) || fail "could not read ${arn}"
  URL_HASHES="${URL_HASHES}${HASH} "
done
[ "$(tr ' ' '\n' <<<"${URL_HASHES}" | grep -c .)" = "$(tr ' ' '\n' <<<"${URL_HASHES}" | grep . | sort -u | grep -c .)" ] ||
  fail "both executions hold the same response URL"
echo "    OK: the wait moved to a second execution, which answered; the first one was stopped"

echo "==> Phase 3: an unchanged redeploy starts nothing"
CDKD_INTEG_DONE_AT="${DONE_AT}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(executions)" = "${EXECUTIONS}" ] || fail "the unchanged redeploy started a waiter execution"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
LEFT_FNS=$(aws lambda list-functions --region "${REGION}" \
  --query "Functions[?starts_with(FunctionName, '${STACK}-')].FunctionName" --output text)
[ -z "${LEFT_FNS}" ] || fail "functions still exist after the destroy: ${LEFT_FNS}"
LEFT_ROLES=$(aws iam list-roles \
  --query "Roles[?starts_with(RoleName, '${STACK}-')].RoleName" --output text)
[ -z "${LEFT_ROLES}" ] || fail "IAM roles still exist after the destroy: ${LEFT_ROLES}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
MACHINE_STATUS=$(aws stepfunctions list-state-machines --region "${REGION}" \
  --query "stateMachines[?stateMachineArn=='${MACHINE}'].name" --output text)
[ -z "${MACHINE_STATUS}" ] || echo "    note: the state machine is still being deleted"
echo "    OK: functions, roles and the state file are gone"

trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
rm -rf "${WORK_DIR}"

echo ""
echo "[verify] PASS — custom-resource-url-expiry (#9785)"
