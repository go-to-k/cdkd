#!/usr/bin/env bash

set -euo pipefail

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

STACK="CdkdLambdaConfigFieldRemovalExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FN="${STACK}-fn"
DURABLE_FN="${STACK}-durable-fn"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

fncfg() {
  aws lambda get-function-configuration --function-name "${FN}" --region "${REGION}" \
    --query "$1" --output text 2>/dev/null
}

durablecfg() {
  aws lambda get-function-configuration --function-name "${DURABLE_FN}" --region "${REGION}" \
    --query "$1" --output text 2>/dev/null
}

# Strict captures: an AWS failure must reach `set -e`, never default to a value that passes the
# assertion.
recursive_loop() { # -> RecursiveLoop of the main function
  aws lambda get-function-recursion-config --function-name "${FN}" --region "${REGION}" \
    --query 'RecursiveLoop' --output text
}
runtime_mgmt() { # -> UpdateRuntimeOn of the main function
  aws lambda get-runtime-management-config --function-name "${FN}" --region "${REGION}" \
    --query 'UpdateRuntimeOn' --output text
}
code_signing_arn() { # -> attached CodeSigningConfigArn, or GONE when detached
  local out
  if out="$(aws lambda get-function-code-signing-config --function-name "${FN}" \
    --region "${REGION}" --query 'CodeSigningConfigArn' --output text 2>&1)"; then
    # A detached function returns success with `None`; an empty string is a failed probe, not
    # "detached".
    if [ "${out}" = "None" ]; then
      printf 'GONE'
      return 0
    fi
    if [ -z "${out}" ]; then
      echo "FAIL: get-function-code-signing-config returned empty output (probe error)" >&2
      return 1
    fi
    printf '%s' "${out}"
    return 0
  fi
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    printf 'GONE'
    return 0
  fi
  echo "FAIL: get-function-code-signing-config undetermined: ${out}" >&2
  return 1
}
state_provisioned_by() { # $1 = physical id -> that resource's routing layer
  # Look up by physical id: CDK logical ids carry a generated hash suffix.
  local state
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  printf '%s' "${state}" | node -e "
let s='';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  const entry = Object.values(JSON.parse(s).resources ?? {}).find(
    (r) => r?.physicalId === process.argv[1]
  );
  process.stdout.write(entry ? (entry.provisionedBy ?? 'sdk') : 'absent');
});
" "$1"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws lambda delete-function --function-name "${FN}" --region "${REGION}" >/dev/null 2>&1
  aws lambda delete-function --function-name "${DURABLE_FN}" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "/aws/lambda/${DURABLE_FN}" --region "${REGION}" >/dev/null 2>&1
  # Code-signing configs are account-scoped and survive a function delete.
  for csc in $(aws lambda list-code-signing-configs --region "${REGION}" \
    --query "CodeSigningConfigs[?contains(Description, 'issue #609 CodeSigningConfigArn wiring')].CodeSigningConfigArn" \
    --output text 2>/dev/null); do
    aws lambda delete-code-signing-config --code-signing-config-arn "${csc}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy with Timeout/MemorySize/Description/Environment/EphemeralStorage/TracingConfig set"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

if [ "$(fncfg Timeout)" != "30" ] || [ "$(fncfg MemorySize)" != "256" ] \
  || [ "$(fncfg Description)" != "before removal" ] \
  || [ "$(fncfg 'Environment.Variables.FOO')" != "bar" ] \
  || [ "$(fncfg 'EphemeralStorage.Size')" != "1024" ] \
  || [ "$(fncfg 'TracingConfig.Mode')" != "Active" ]; then
  echo "FAIL: Phase 1 fields not all live: Timeout=$(fncfg Timeout) MemorySize=$(fncfg MemorySize) Description='$(fncfg Description)' FOO=$(fncfg 'Environment.Variables.FOO') Eph=$(fncfg 'EphemeralStorage.Size') Tracing=$(fncfg 'TracingConfig.Mode')" >&2
  exit 1
fi
echo "    all six fields live"

RM="$(runtime_mgmt)"
if [ "${RM}" != "FunctionUpdate" ]; then
  echo "FAIL: RuntimeManagementConfig.UpdateRuntimeOn not delivered (want FunctionUpdate, got '${RM}')" >&2
  exit 1
fi
CS="$(code_signing_arn)"
case "${CS}" in
  arn:aws:lambda:*:code-signing-config:*) ;;
  *) echo "FAIL: CodeSigningConfigArn not attached (got '${CS}')" >&2; exit 1 ;;
esac
DUR_TIMEOUT="$(durablecfg 'DurableConfig.ExecutionTimeout')"
DUR_RETENTION="$(durablecfg 'DurableConfig.RetentionPeriodInDays')"
TENANCY="$(durablecfg 'TenancyConfig.TenantIsolationMode')"
if [ "${DUR_TIMEOUT}" != "3600" ] || [ "${DUR_RETENTION}" != "7" ]; then
  echo "FAIL: DurableConfig not delivered (ExecutionTimeout='${DUR_TIMEOUT}' RetentionPeriodInDays='${DUR_RETENTION}')" >&2
  exit 1
fi
if [ "${TENANCY}" != "PER_TENANT" ]; then
  echo "FAIL: TenancyConfig.TenantIsolationMode not delivered (got '${TENANCY}')" >&2
  exit 1
fi
echo "    #609 properties delivered: RuntimeManagementConfig, CodeSigningConfigArn, DurableConfig, TenancyConfig"
RL="$(recursive_loop)"
if [ "${RL}" != "Allow" ]; then
  echo "FAIL: RecursiveLoop not delivered (want Allow, got '${RL}')" >&2
  exit 1
fi
echo "    RecursiveLoop delivered (Allow)"

for fname in "${FN}" "${DURABLE_FN}"; do
  PB="$(state_provisioned_by "${fname}")"
  if [ "${PB}" != "sdk" ]; then
    echo "FAIL: ${fname} not provisioned by the SDK provider (provisionedBy='${PB}')" >&2
    exit 1
  fi
done
echo "    both functions routed through the SDK provider (provisionedBy=sdk)"

echo "==> Phase 2: re-deploy with all six fields removed (must reset to CFn defaults)"
DEPLOY2_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee /dev/stderr)"

T="$(fncfg Timeout)"; M="$(fncfg MemorySize)"; D="$(fncfg Description)"
F="$(fncfg 'Environment.Variables.FOO')"; E="$(fncfg 'EphemeralStorage.Size')"
TR="$(fncfg 'TracingConfig.Mode')"
if [ "${T}" != "3" ]; then
  echo "FAIL: Timeout not reset to 3 after removal (got '${T}')" >&2; exit 1
fi
if [ "${M}" != "128" ]; then
  echo "FAIL: MemorySize not reset to 128 after removal (got '${M}')" >&2; exit 1
fi
if [ "${D}" != "" ] && [ "${D}" != "None" ]; then
  echo "FAIL: Description not cleared after removal (got '${D}')" >&2; exit 1
fi
# `--output text` prints `None` for an absent key; an empty string is a failed probe, not
# "removed".
if [ "${F}" != "None" ]; then
  echo "FAIL: Environment.Variables.FOO not removed (got '${F}'; empty = probe error)" >&2; exit 1
fi
if [ "${E}" != "512" ]; then
  echo "FAIL: EphemeralStorage not reset to 512 after removal (got '${E}')" >&2; exit 1
fi
if [ "${TR}" != "PassThrough" ]; then
  echo "FAIL: TracingConfig not reset to PassThrough after removal (got '${TR}')" >&2; exit 1
fi
echo "    all six fields reset to CFn defaults"

H="$(fncfg Handler)"
if [ "${H}" != "index.handler" ]; then
  echo "FAIL: Handler not kept after its removal (want index.handler, got '${H}')" >&2; exit 1
fi
echo "    Handler removed -> kept index.handler (CFn parity)"

RM_AFTER="$(runtime_mgmt)"
if [ "${RM_AFTER}" != "Auto" ]; then
  echo "FAIL: RuntimeManagementConfig not reset to Auto after removal (got '${RM_AFTER}')" >&2
  exit 1
fi
CS_AFTER="$(code_signing_arn)"
if [ "${CS_AFTER}" != "GONE" ]; then
  echo "FAIL: CodeSigningConfigArn not detached after removal (got '${CS_AFTER}')" >&2
  exit 1
fi
echo "    RuntimeManagementConfig reset to Auto; code-signing config detached"

WARN_LINES="$(printf '%s\n' "${DEPLOY2_OUT}" | grep -F 'removed from the template' || true)"
for declared in Timeout MemorySize Description Environment EphemeralStorage TracingConfig RecursiveLoop; do
  if grep -qw "${declared}" <<<"${WARN_LINES}"; then
    echo "FAIL: the removal warning names ${declared}, which cdkd resets: ${WARN_LINES}" >&2; exit 1
  fi
done
RL_AFTER="$(recursive_loop)"
if [ "${RL_AFTER}" != "Terminate" ]; then
  echo "FAIL: RecursiveLoop not reset to Terminate after removal (got '${RL_AFTER}')" >&2; exit 1
fi
echo "    RecursiveLoop reset to Terminate"

DUR_TIMEOUT_AFTER="$(durablecfg 'DurableConfig.ExecutionTimeout')"
TENANCY_AFTER="$(durablecfg 'TenancyConfig.TenantIsolationMode')"
if [ "${DUR_TIMEOUT_AFTER}" != "3600" ] || [ "${TENANCY_AFTER}" != "PER_TENANT" ]; then
  echo "FAIL: durable/tenancy function lost its config across the update (ExecutionTimeout='${DUR_TIMEOUT_AFTER}' TenantIsolationMode='${TENANCY_AFTER}')" >&2
  exit 1
fi
echo "    durable/tenancy function unchanged across the update"
DUR_RETENTION_AFTER="$(durablecfg 'DurableConfig.RetentionPeriodInDays')"
if [ "${DUR_RETENTION_AFTER}" != "14" ]; then
  echo "FAIL: DurableConfig.RetentionPeriodInDays not reset to 14 after removal (got '${DUR_RETENTION_AFTER}')" >&2
  exit 1
fi
echo "    DurableConfig.RetentionPeriodInDays reset to 14"

echo "==> Phase 2d: declare Handler other.handler beside a queue SQS refuses (expect a rollback)"
DEPLOY_2D_LOG="$(mktemp)"
if CDKD_TEST_UPDATE=true CDKD_TEST_HANDLER_ROLLBACK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${DEPLOY_2D_LOG}" 2>&1; then
  echo "FAIL: the deploy with the refused queue succeeded. Tail:" >&2
  tail -30 "${DEPLOY_2D_LOG}" >&2
  exit 1
fi
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${DEPLOY_2D_LOG}" >/dev/null ||
  { echo "FAIL: no failure line names DoomedQueue. Tail:" >&2; tail -30 "${DEPLOY_2D_LOG}" >&2; exit 1; }
grep -qiF "rollback completed" "${DEPLOY_2D_LOG}" ||
  { echo "FAIL: the failed deploy did not report a completed rollback. Tail:" >&2; tail -30 "${DEPLOY_2D_LOG}" >&2; exit 1; }
# "Rollback completed." prints even when a rollback operation failed, so check for failures too.
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed" "${DEPLOY_2D_LOG}"; then
  echo "FAIL: the rollback reported failed operations. Tail:" >&2; tail -30 "${DEPLOY_2D_LOG}" >&2; exit 1
fi
rm -f "${DEPLOY_2D_LOG}"
H_RB="$(fncfg Handler)"
if [ "${H_RB}" != "index.handler" ]; then
  echo "FAIL: the rollback did not put back the pre-deploy Handler (want index.handler, got '${H_RB}')" >&2; exit 1
fi
echo "    rolled back to Handler index.handler"

echo "==> Phase 2e: drop Runtime beside inline code (expect a refusal)"
CDKD_TEST_UPDATE=true CDKD_TEST_RUNTIME_REMOVAL=true node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
DECLARED_RT="$(jq -r --arg fn "${FN}" '[.Resources[] | select(.Type == "AWS::Lambda::Function" and .Properties.FunctionName == $fn) | .Properties | has("Runtime")] | map(tostring) | join(",")' "cdk.out/${STACK}.template.json")"
if [ "${DECLARED_RT}" != "false" ]; then
  echo "FAIL: #7538 premise: the removal template's function declares Runtime ('${DECLARED_RT}', expected 'false')" >&2
  exit 1
fi
DEPLOY_2E_LOG="$(mktemp)"
if CDKD_TEST_UPDATE=true CDKD_TEST_RUNTIME_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_2E_LOG}" 2>&1; then
  echo "FAIL: #7538: the deploy removing Runtime beside inline code succeeded; CloudFormation fails it. Tail:" >&2
  tail -30 "${DEPLOY_2E_LOG}" >&2
  exit 1
fi
grep -qF "removes Runtime while Code is an inline ZipFile" "${DEPLOY_2E_LOG}" ||
  { echo "FAIL: #7538: the failed deploy does not name the Runtime refusal. Tail:" >&2; tail -30 "${DEPLOY_2E_LOG}" >&2; exit 1; }
rm -f "${DEPLOY_2E_LOG}"
RT_2E="$(fncfg Runtime)"
if [ "${RT_2E}" != "nodejs20.x" ]; then
  echo "FAIL: #7538: Runtime changed by the refused removal (want nodejs20.x, got '${RT_2E}')" >&2; exit 1
fi
echo "    Runtime removal refused, nodejs20.x kept"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone_eventually 60 "function ${FN} still exists after destroy" aws lambda get-function --function-name "${FN}" --region "${REGION}"
assert_gone_eventually 60 "function ${DURABLE_FN} still exists after destroy" aws lambda get-function --function-name "${DURABLE_FN}" --region "${REGION}"
echo "    both functions deleted"

LEFTOVER_CSC="$(aws lambda list-code-signing-configs --region "${REGION}" \
  --query "length(CodeSigningConfigs[?contains(Description, 'issue #609 CodeSigningConfigArn wiring')])" \
  --output text)"
if [ "${LEFTOVER_CSC}" != "0" ]; then
  echo "FAIL: ${LEFTOVER_CSC} code-signing config(s) leaked after destroy" >&2
  exit 1
fi
echo "    code-signing config deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — Lambda config-field removal reset (issue #1155), all 3 phases passed"
