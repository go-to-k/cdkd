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

STACK="CdkdInlineCfnResponse"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match lib/inline-response-module-stack.ts.
ROOT="/cdkd-integ/${STACK}"
NAMES="node22 node24 python"
WORK_DIR=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Lambda creates `/aws/lambda/<function>` on first invoke and no stack resource owns it.
. ../cr-log-groups.sh

sweep_params() {
  (
    set +eu
    case "${ROOT}" in
      /cdkd-integ/CdkdInlineCfnResponse) ;;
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
      CdkdInlineCfnResponse) ;;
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
      CdkdInlineCfnResponse) ;;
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

deploy() { # usage: deploy <mode, empty for the first version>; sets OUT and RC
  local mode="$1"
  set +e
  if [ -z "${mode}" ]; then
    OUT=$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
  else
    OUT=$(CDKD_TEST_UPDATE="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
  fi
  RC=$?
  set -e
  printf '%s\n' "${OUT}"
}

# JSON output, because text output of a non-ASCII value depends on the locale.
assert_readers() { # usage: assert_readers <version> <when>
  local name value
  for name in ${NAMES}; do
    value=$(aws ssm get-parameter --name "${ROOT}/echo/${name}" --region "${REGION}" --output json |
      jq -r .Parameter.Value)
    [ "${value}" = "cdkd-integ-data-$1-é" ] ||
      fail "$2: the reader of ${name} holds '${value}', expected cdkd-integ-data-$1-é"
  done
  echo "    OK: $2: every reader holds the Data of version $1"
}

# The code location is a pre-signed URL: never print it.
assert_package() { # usage: assert_package <function suffix> <expected files, sorted, space separated>
  local url files
  url=$(aws lambda get-function --function-name "${STACK}-$1" --region "${REGION}" \
    --query Code.Location --output text) || return 1
  curl -sSf -o "${WORK_DIR}/$1.zip" "${url}" || fail "could not download the package of $1"
  files=$(unzip -Z1 "${WORK_DIR}/$1.zip" | LC_ALL=C sort | tr '\n' ' ')
  [ "${files}" = "$2 " ] || fail "the package of $1 holds '${files}', expected '$2 '"
}

assert_packages() {
  assert_package node22 "cfn-response.js index.js node_modules/cfn-response.js"
  assert_package node24 "cfn-response.js index.js node_modules/cfn-response.js"
  assert_package python "cfnresponse.py index.py"
  assert_package plain "index.js"
  echo "    OK: $1: the three packages hold the module, the plain one only index.js"
}

code_hashes() {
  local name
  for name in ${NAMES} plain; do
    aws lambda get-function-configuration --function-name "${STACK}-${name}" --region "${REGION}" \
      --query '[FunctionName,CodeSha256]' --output text || return 1
  done
}

echo "==> Phase 1: deploy"
deploy ""
[ "${RC}" -eq 0 ] || fail "the first deploy exited ${RC} (#9179: an inline handler could not load its response module)"
assert_readers 1 "after the create"
assert_packages "after the create"

for name in ${NAMES}; do
  SENT=0
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    SENT=$(aws logs filter-log-events --log-group-name "/aws/lambda/${STACK}-${name}" \
      --region "${REGION}" --filter-pattern '"Status code: 200"' --output json | jq '.events | length')
    [ "${SENT}" -gt 0 ] && break
    sleep 5
  done
  [ "${SENT}" -gt 0 ] || fail "PREMISE not met: the log of ${name} never showed 'Status code: 200'"
  aws logs filter-log-events --log-group-name "/aws/lambda/${STACK}-${name}" \
    --region "${REGION}" --output json >"${WORK_DIR}/${name}.log.json"
  if grep -qE 'cdkd-integ-data-|X-Amz-Signature' "${WORK_DIR}/${name}.log.json"; then
    fail "the log of ${name} holds the response Data or the response URL"
  fi
done
echo "    OK: every handler logged its status, never the Data or the response URL"

echo "==> Phase 2: an unchanged redeploy uploads nothing"
HASHES_1=$(code_hashes)
deploy ""
[ "${RC}" -eq 0 ] || fail "the unchanged redeploy exited ${RC}"
HASHES_1B=$(code_hashes)
[ "${HASHES_1}" = "${HASHES_1B}" ] || fail "the unchanged redeploy uploaded a function's code again"
DIFF_OUT=$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || { echo "${DIFF_OUT}"; fail "cdkd diff failed"; }
grep -qF "No changes detected" <<<"${DIFF_OUT}" || { echo "${DIFF_OUT}"; fail "cdkd diff is not clean"; }
DRIFT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || { echo "${DRIFT_OUT}"; fail "cdkd drift reported drift"; }
echo "    OK: same code hashes, clean diff, no drift"

echo "==> Phase 3: update the handlers' code and the properties"
deploy true
[ "${RC}" -eq 0 ] || fail "the update exited ${RC}"
HASHES_2=$(code_hashes)
for name in ${NAMES}; do
  BEFORE=$(grep -F "${STACK}-${name}" <<<"${HASHES_1}")
  AFTER=$(grep -F "${STACK}-${name}" <<<"${HASHES_2}")
  [ "${BEFORE}" != "${AFTER}" ] || fail "PREMISE not met: the update did not change the code of ${name}"
done
assert_readers 2 "after the update"
assert_packages "after the update"

echo "==> Phase 4: a FAILED response fails the deploy with its reason"
deploy fail-python
[ "${RC}" -ne 0 ] || fail "the deploy succeeded although the Python handler answered FAILED"
grep -qF "Custom resource handler returned FAILED: cdkd-integ deliberate refusal" <<<"${OUT}" ||
  fail "the deploy did not name the Python handler's reason"
assert_readers 2 "after the Python FAILED"
deploy true
[ "${RC}" -eq 0 ] || fail "the deploy after the Python FAILED exited ${RC}"

deploy fail-node22
[ "${RC}" -ne 0 ] || fail "the deploy succeeded although the Node.js handler answered FAILED"
grep -qF "Custom resource handler returned FAILED: See the details in CloudWatch Log Stream: " <<<"${OUT}" ||
  fail "the deploy did not name the Node.js handler's reason"
assert_readers 2 "after the Node.js FAILED"
deploy true
[ "${RC}" -eq 0 ] || fail "the deploy after the Node.js FAILED exited ${RC}"
assert_readers 2 "after the last deploy"

for name in ${NAMES}; do
  assert_gone "PREMISE not met: ${name} already got a Delete" \
    aws ssm get-parameter --name "${ROOT}/deleted/${name}" --region "${REGION}"
done

echo "==> Phase 5: destroy"
set +e
DESTROY_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
DESTROY_RC=$?
set -e
printf '%s\n' "${DESTROY_OUT}"
[ "${DESTROY_RC}" -eq 0 ] || fail "the destroy exited ${DESTROY_RC}"
for name in ${NAMES}; do
  DELETED=$(aws ssm get-parameter --name "${ROOT}/deleted/${name}" --region "${REGION}" \
    --query Parameter.Value --output text) || fail "the handler of ${name} never got its Delete"
  [ "${DELETED}" = "cdkd-integ-${name}" ] || fail "the Delete of ${name} carried the id '${DELETED}'"
  assert_gone "parameter ${ROOT}/echo/${name} still exists after the destroy" \
    aws ssm get-parameter --name "${ROOT}/echo/${name}" --region "${REGION}"
done
LEFT_FNS=$(aws lambda list-functions --region "${REGION}" \
  --query "Functions[?starts_with(FunctionName, '${STACK}-')].FunctionName" --output text)
[ -z "${LEFT_FNS}" ] || fail "functions still exist after the destroy: ${LEFT_FNS}"
LEFT_ROLES=$(aws iam list-roles \
  --query "Roles[?starts_with(RoleName, '${STACK}-')].RoleName" --output text)
[ -z "${LEFT_ROLES}" ] || fail "IAM roles still exist after the destroy: ${LEFT_ROLES}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: every handler got its Delete; functions, roles, parameters and the state file are gone"

trap - EXIT INT TERM
sweep_params
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
rm -rf "${WORK_DIR}"
for name in ${NAMES}; do
  assert_gone "marker ${ROOT}/deleted/${name} survived the sweep" \
    aws ssm get-parameter --name "${ROOT}/deleted/${name}" --region "${REGION}"
done
LEFT_GROUPS=$(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}-" \
  --region "${REGION}" --query 'logGroups[].logGroupName' --output text)
[ -z "${LEFT_GROUPS}" ] || fail "log groups survived the sweep: ${LEFT_GROUPS}"

echo ""
echo "[verify] PASS — custom-resource-inline-response-module (#9179)"
