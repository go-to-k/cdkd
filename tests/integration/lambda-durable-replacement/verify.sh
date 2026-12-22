#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

# Only a not-found error proves gone. The `aws` first-arg guard stops a shell "command not found"
# from passing as not-found.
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

# DeleteFunction returns before GetFunction stops answering (a few seconds), so poll.
assert_gone_eventually() { # usage: assert_gone_eventually <timeout-s> "<desc>" aws <service> <verb> [args...]
  local timeout="$1" desc="$2"
  shift 2
  local deadline=$((SECONDS + timeout))
  while :; do
    if gone_probe "$@"; then
      return 0
    fi
    if [ "${SECONDS}" -ge "${deadline}" ]; then
      echo "FAIL: ${desc} (still present after ${timeout}s)" >&2
      exit 1
    fi
    sleep 3
  done
}

cd "$(dirname "$0")"

STACK="CdkdLambdaDurableReplacementExample"
# Deterministic so `cleanup` can delete it even when phase 1b never ran.
HOLDER="${STACK}-NameHolder"
# Fresh per run so a leftover function cannot collide with phase 1's create.
RUN_ID="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
FN="${STACK}-fn-${RUN_ID}"
export CDKD_TEST_FN_NAME="${FN}"
KEY_ALIAS_PREFIX="alias/${STACK}-durable-"
export CDKD_TEST_KEY_ALIAS="${KEY_ALIAS_PREFIX}${RUN_ID}"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Delete functions directly too: `state destroy` can fail while state.json is still removed
  # below, orphaning them.
  case "${STACK}" in
    CdkdLambdaDurableReplacement?*)
      for leftover in $(aws lambda list-functions --region "${REGION}" \
        --query "Functions[?starts_with(FunctionName, '${STACK}-fn-') || starts_with(FunctionName, '${STACK}-DurableFn')].FunctionName" \
        --output text 2>/dev/null); do
        aws lambda delete-function --function-name "${leftover}" --region "${REGION}" >/dev/null 2>&1
      done
      [ -n "${DURABLE_KEY:-}" ] &&
        aws kms schedule-key-deletion --key-id "${DURABLE_KEY}" --pending-window-in-days 7 \
          --region "${REGION}" >/dev/null 2>&1
      for alias in $(aws kms list-aliases --region "${REGION}" \
        --query "Aliases[?starts_with(AliasName, '${KEY_ALIAS_PREFIX}')].AliasName" \
        --output text 2>/dev/null); do
        key="$(aws kms list-aliases --region "${REGION}" \
          --query "Aliases[?AliasName=='${alias}'].TargetKeyId | [0]" --output text 2>/dev/null)"
        aws kms delete-alias --alias-name "${alias}" --region "${REGION}" >/dev/null 2>&1
        [ -n "${key}" ] && [ "${key}" != "None" ] &&
          aws kms schedule-key-deletion --key-id "${key}" --pending-window-in-days 7 \
            --region "${REGION}" >/dev/null 2>&1
      done
      ;;
    *) echo "[verify] teardown sweep refused: STACK is not this fixture's own name (got: '${STACK}')" >&2 ;;
  esac
  [ -n "${FN:-}" ] && aws lambda delete-function --function-name "${FN}" --region "${REGION}" >/dev/null 2>&1
  aws lambda delete-function --function-name "${HOLDER}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${HOLDER_DIR:-}" ]; then rm -rf "${HOLDER_DIR}"; fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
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

assert_eq() { # usage: assert_eq "<what>" "<expected>" "<actual>"
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 — expected '$2', got '$3'" >&2
    exit 1
  fi
  echo "    OK: $1 = $2"
}

# Strict captures: an AWS failure must reach `set -e`, not become an empty string read as
# "absent".
fncfg() { # usage: fncfg <jmespath>
  local out
  out="$(aws lambda get-function-configuration --function-name "${FN}" \
    --region "${REGION}" --query "$1" --output text)" || return 1
  printf '%s' "${out}"
}

echo "==> Phase 1: baseline deploy (function WITH DurableConfig)"
env -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

FN_ROW="$(echo "${STATE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value')"
FN_RECORDED="$(echo "${FN_ROW}" | jq -r '.physicalId')"
FN_ROUTE="$(echo "${FN_ROW}" | jq -r '.provisionedBy // "sdk"')"
if [ -z "${FN_RECORDED}" ] || [ "${FN_RECORDED}" = "null" ]; then
  echo "FAIL: no AWS::Lambda::Function row in state" >&2
  exit 1
fi
echo "    Resolved function name: ${FN_RECORDED}"
assert_eq "function physical name is the declared name" "${FN}" "${FN_RECORDED}"
assert_eq "function provisionedBy" "sdk" "${FN_ROUTE}"

assert_eq "baseline DurableConfig.ExecutionTimeout" "3600" \
  "$(fncfg 'DurableConfig.ExecutionTimeout')"
assert_eq "baseline DurableConfig.RetentionPeriodInDays" "14" \
  "$(fncfg 'DurableConfig.RetentionPeriodInDays')"
assert_eq "baseline description" "cdkd-integ durable present" "$(fncfg 'Description')"

echo "==> Phase 1a: remove the durable-state key out of band (drift must report it, --revert restore it)"
DURABLE_KEY="$(fncfg 'DurableConfig.KMSKeyArn')"
case "${DURABLE_KEY}" in
  arn:aws:kms:*:key/*) echo "    OK: durable-state key delivered (${DURABLE_KEY})" ;;
  *) echo "FAIL: DurableConfig.KMSKeyArn not delivered (got '${DURABLE_KEY}')" >&2; exit 1 ;;
esac
FN_LOGICAL="$(echo "${STATE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .key')"
fn_drift_paths() { # -> JSON array of the function's drifted property paths
  local out
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --json \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>/dev/null)" || true
  jq -c --arg id "${FN_LOGICAL}" '[.[].drifted[]? | select(.logicalId == $id) | .changes[].path]' \
    <<<"${out}" || { echo "FAIL: unreadable drift report: ${out}" >&2; return 1; }
}
assert_eq "function drift before the out-of-band change" "[]" "$(fn_drift_paths)"
aws lambda update-function-configuration --function-name "${FN}" --region "${REGION}" \
  --durable-config '{"ExecutionTimeout":3600,"RetentionPeriodInDays":14,"KMSKeyArn":""}' >/dev/null
aws lambda wait function-updated-v2 --function-name "${FN}" --region "${REGION}"
assert_eq "durable-state key after the out-of-band removal" "None" "$(fncfg 'DurableConfig.KMSKeyArn')"
assert_eq "function drift after the out-of-band removal" '["DurableConfig.KMSKeyArn"]' "$(fn_drift_paths)"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
aws lambda wait function-updated-v2 --function-name "${FN}" --region "${REGION}"
assert_eq "durable-state key after drift --revert" "${DURABLE_KEY}" "$(fncfg 'DurableConfig.KMSKeyArn')"
assert_eq "function drift after drift --revert" "[]" "$(fn_drift_paths)"

echo "==> Phase 1b: rename onto a name another function holds, WITH --replace (must refuse, delete nothing)"
ROLE_ARN="$(fncfg 'Role')"
# Wait for Active first (cdkd does not), so a pending state transition does not change
# LastModified like a re-creation.
aws lambda wait function-active-v2 --function-name "${FN}" --region "${REGION}"
aws lambda wait function-updated-v2 --function-name "${FN}" --region "${REGION}"
MODIFIED_BEFORE="$(fncfg 'LastModified')"
HOLDER_DIR="$(mktemp -d)"
python3 - "${HOLDER_DIR}/holder.zip" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('index.js', 'exports.handler = async () => ({});\n')
PY
aws lambda create-function --function-name "${HOLDER}" --runtime nodejs22.x \
  --handler index.handler --role "${ROLE_ARN}" --description "cdkd-integ third-party holder" \
  --zip-file "fileb://${HOLDER_DIR}/holder.zip" --region "${REGION}" >/dev/null
aws lambda wait function-active-v2 --function-name "${HOLDER}" --region "${REGION}"

set +e
HELD_OUT="$(CDKD_TEST_HELD_NAME="${HOLDER}" env -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --replace \
  --yes 2>&1)"
HELD_RC=$?
set -e
if [ "${HELD_RC}" -eq 0 ]; then
  echo "FAIL: renaming onto a name another function holds SUCCEEDED" >&2
  printf '%s\n' "${HELD_OUT}" >&2
  exit 1
fi
echo "    OK: deploy refused (rc=${HELD_RC})"
if ! grep -q 'held by ANOTHER existing resource' <<<"${HELD_OUT}"; then
  echo "FAIL: the refusal does not say the name is held by another resource" >&2
  printf '%s\n' "${HELD_OUT}" >&2
  exit 1
fi
if ! grep -q -- '--replace was NOT applied and nothing was deleted' <<<"${HELD_OUT}"; then
  echo "FAIL: the refusal does not say --replace was withheld" >&2
  printf '%s\n' "${HELD_OUT}" >&2
  exit 1
fi
echo "    OK: refusal names another holder and withholds --replace"
if grep -q 'deleting old' <<<"${HELD_OUT}"; then
  echo "FAIL: the delete-first fallback ran against the managed function" >&2
  printf '%s\n' "${HELD_OUT}" >&2
  exit 1
fi
assert_eq "managed function is the same function (LastModified)" "${MODIFIED_BEFORE}" \
  "$(fncfg 'LastModified')"
assert_eq "managed function survived (DurableConfig)" "3600" \
  "$(fncfg 'DurableConfig.ExecutionTimeout')"
assert_eq "managed function survived (description)" "cdkd-integ durable present" \
  "$(fncfg 'Description')"
HOLDER_DESC="$(aws lambda get-function-configuration --function-name "${HOLDER}" \
  --region "${REGION}" --query 'Description' --output text)"
assert_eq "the holder is untouched" "cdkd-integ third-party holder" "${HOLDER_DESC}"
STATE_AFTER_HELD="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
assert_eq "state still points at the managed function" "${FN}" \
  "$(echo "${STATE_AFTER_HELD}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.physicalId')"

aws lambda delete-function --function-name "${HOLDER}" --region "${REGION}"
assert_gone_eventually 60 "the out-of-band holder ${HOLDER} still exists after its delete" \
  aws lambda get-function --function-name "${HOLDER}" --region "${REGION}"
rm -rf "${HOLDER_DIR}"
HOLDER_DIR=""
echo "    OK: holder removed"

echo "==> Phase 2: drop DurableConfig WITHOUT --replace (must refuse, actionably)"
set +e
DEPLOY_OUT="$(CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)"
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the replacement deploy SUCCEEDED without --replace — cdkd must refuse a" >&2
  echo "      create-first collision rather than silently reusing the old function" >&2
  printf '%s\n' "${DEPLOY_OUT}" >&2
  exit 1
fi
echo "    OK: deploy refused (rc=${DEPLOY_RC})"
# Match the create-first collision phrase only: other refusals also print "requires replacement".
if ! grep -q 'custom-named resource requires replacing' <<<"${DEPLOY_OUT}"; then
  echo "FAIL: the refusal is not cdkd's create-first collision error — the collision" >&2
  echo "      signature was not recognized (issue #1625: AWS spells it 'already exist')" >&2
  printf '%s\n' "${DEPLOY_OUT}" >&2
  exit 1
fi
echo "    OK: refusal names the create-first collision"
if ! grep -q -- '--replace' <<<"${DEPLOY_OUT}"; then
  echo "FAIL: the refusal does not point at the --replace escape hatch" >&2
  printf '%s\n' "${DEPLOY_OUT}" >&2
  exit 1
fi
echo "    OK: refusal points at --replace"

assert_eq "function survived the refused replacement (DurableConfig)" "3600" \
  "$(fncfg 'DurableConfig.ExecutionTimeout')"
assert_eq "function survived the refused replacement (description)" \
  "cdkd-integ durable present" "$(fncfg 'Description')"
STATE_AFTER_REFUSAL="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
assert_eq "state still records the DurableConfig after the refusal" "3600" \
  "$(echo "${STATE_AFTER_REFUSAL}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.properties.DurableConfig.ExecutionTimeout')"

echo "==> Phase 3: re-deploy with --replace (delete-first fallback executes)"
REPLACE_OUT="$(CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --replace \
  --yes 2>&1)"
printf '%s\n' "${REPLACE_OUT}"

if ! grep -q 'deleting old' <<<"${REPLACE_OUT}"; then
  echo "FAIL: the --replace deploy did not take the delete-first fallback" >&2
  printf '%s\n' "${REPLACE_OUT}" >&2
  exit 1
fi
echo "    OK: delete-first fallback ran"

STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
FN_AFTER="$(echo "${STATE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.physicalId')"
assert_eq "state physicalId after the replacement" "${FN}" "${FN_AFTER}"

DURABLE_AFTER="$(aws lambda get-function-configuration --function-name "${FN}" \
  --region "${REGION}" --query 'DurableConfig' --output json | jq -r '. // "NONE"')"
assert_eq "DurableConfig cleared by the replacement" "NONE" "${DURABLE_AFTER}"
assert_eq "replacement applied the new description" "cdkd-integ durable dropped" \
  "$(fncfg 'Description')"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone_eventually 60 "Lambda function ${FN} still exists after destroy" \
  aws lambda get-function --function-name "${FN}" --region "${REGION}"
echo "    OK: Lambda function is gone"

assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

trap - EXIT INT TERM
echo "==> lambda-durable-replacement test passed (#1625 replacement refused without --replace, executed with it, clean destroy; #3808 rename onto a held name refused without deleting)"
