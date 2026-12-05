#!/usr/bin/env bash
# verify.sh — go-to-k/cdkd#7538: a Step Functions state machine's removed
# EncryptionConfiguration, LoggingConfiguration and TracingConfiguration are
# KEPT, as CloudFormation keeps them (measured A/B), and a rollback puts back
# the values a failed deploy overwrote.
#
# Phases:
#   1. Deploy: CUSTOMER_MANAGED_KMS_KEY (the stack's key), logging ALL + the log
#      group, tracing on, Pass result v1. Assert all three live (the premise).
#   1b. CDKD_TEST_LEVEL_REMOVAL=true (go-to-k/cdkd#7712): only
#      LoggingConfiguration.Level deleted (asserted absent in the synthesized
#      template, the rest of the block kept). Assert the level is OFF, as
#      CloudFormation's update leaves it, and encryption / tracing unchanged. Pre-fix
#      cdkd sent no loggingConfiguration and level ALL stayed.
#      The same phase CREATES a second, level-less machine: assert level OFF
#      (a regression net for the create request shape; AWS's default is OFF).
#   1c. The Phase 1 template again: level ALL back for the phases below, and
#      the level-less machine deleted.
#   2. CDKD_TEST_REMOVAL=true: the three properties deleted from the template
#      (asserted absent in the synthesized template first), the Pass result
#      changed to v2. Assert the definition holds v2 (the update ran) and all
#      three are unchanged. Pre-fix cdkd sent AWS_OWNED_KEY, level OFF and
#      tracing off.
#   2r. Also CDKD_TEST_KEEP_ROLLBACK=true: AWS_OWNED_KEY, logging OFF and
#      tracing off declared beside a queue SQS refuses (created after the state
#      machine), so the deploy fails and rolls back. Assert the forward update
#      and the rollback both wrote the machine, and all three are back. The
#      restored record does not name them; only its observed snapshot does.
#   3. Destroy + assert the state machine, log group and state file are gone
#      and the key is pending deletion.
#
# Required env vars: STATE_BUCKET; AWS_REGION (defaults us-east-1).

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------
cd "$(dirname "$0")"

STACK="CdkdStepfunctionsRemovalKeepExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SM_NAME="cdkd-stepfunctions-removal-keep"
LEVELLESS_SM_NAME="cdkd-stepfunctions-removal-keep-levelless"
LOG_GROUP="/aws/vendedlogs/states/cdkd-stepfunctions-removal-keep"
KEY_ALIAS="alias/cdkd-stepfunctions-removal-keep"
# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK_DIR=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Gate the raw state/lock removal on a SUCCESSFUL state destroy: deleting
  # the state file after a failed destroy strands the generated-name role.
  local destroy_rc=1 acct sm key
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --yes \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  acct="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"
  if [ -n "${acct}" ]; then
    sm="arn:aws:states:${REGION}:${acct}:stateMachine:${SM_NAME}"
    aws stepfunctions delete-state-machine --state-machine-arn "${sm}" --region "${REGION}" >/dev/null 2>&1 || true
    aws stepfunctions delete-state-machine --region "${REGION}" \
      --state-machine-arn "arn:aws:states:${REGION}:${acct}:stateMachine:${LEVELLESS_SM_NAME}" >/dev/null 2>&1 || true
  fi
  aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1 || true
  key="$(aws kms describe-key --key-id "${KEY_ALIAS}" --region "${REGION}" --query KeyMetadata.KeyId --output text 2>/dev/null)"
  if [ -n "${key}" ] && [ "${key}" != "None" ]; then
    aws kms delete-alias --alias-name "${KEY_ALIAS}" --region "${REGION}" >/dev/null 2>&1 || true
    aws kms schedule-key-deletion --key-id "${key}" --pending-window-in-days 7 --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  if [ -n "${WORK_DIR:-}" ]; then rm -rf "${WORK_DIR}"; fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup
WORK_DIR="$(mktemp -d)"

sm_arn() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -r '.outputs.StateMachineArn // error("no StateMachineArn output in state")'
}
key_arn() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -r '.outputs.KeyArn // error("no KeyArn output in state")'
}
# One describe, the fields the assertions compare, tab-separated:
# encryption type, the key id (the last segment of kmsKeyId, ARN or id), reuse seconds, logging level, includeExecutionData,
# destination count, tracing enabled.
sm_configs() {
  aws stepfunctions describe-state-machine --state-machine-arn "$1" --region "${REGION}" --output json |
    jq -r '[.encryptionConfiguration.type // "NONE",
            (.encryptionConfiguration.kmsKeyId // "NONE" | split("/") | last),
            (.encryptionConfiguration.kmsDataKeyReusePeriodSeconds // "NONE" | tostring),
            .loggingConfiguration.level // "NONE",
            (.loggingConfiguration.includeExecutionData // false | tostring),
            ((.loggingConfiguration.destinations // []) | length | tostring),
            (.tracingConfiguration.enabled // false | tostring)] | @tsv'
}
sm_definition() {
  aws stepfunctions describe-state-machine --state-machine-arn "$1" --region "${REGION}" \
    --query definition --output text
}

# The baseline every later phase must still show.
assert_baseline_live() { # usage: assert_baseline_live <label>
  local got want
  got="$(sm_configs "${SM_ARN}")"
  want="$(printf 'CUSTOMER_MANAGED_KMS_KEY\t%s\t300\tALL\ttrue\t1\ttrue' "${KEY_ARN##*/}")"
  echo "    $1: $(tr '\t' ' ' <<<"${got}")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: $1: expected [$(tr '\t' ' ' <<<"${want}")], got [$(tr '\t' ' ' <<<"${got}")]" >&2
    echo "      (go-to-k/cdkd#7538: a removed EncryptionConfiguration / LoggingConfiguration /" >&2
    echo "      TracingConfiguration must stay live, as CloudFormation keeps it)" >&2
    exit 1
  fi
}

# --- Phase 1: baseline ----------------------------------------------------
echo "==> Phase 1: deploy (customer-managed key, logging ALL, tracing on)"
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_KEEP_ROLLBACK -u CDKD_TEST_LEVEL_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SM_ARN="$(sm_arn)"
KEY_ARN="$(key_arn)"
echo "    state machine: ${SM_ARN}"
assert_baseline_live "Phase 1"
grep -qF '"v1"' <<<"$(sm_definition "${SM_ARN}")" ||
  { echo "FAIL: Phase 1: the definition does not carry the v1 result" >&2; exit 1; }

# --- Phase 1b: only LoggingConfiguration.Level removed (go-to-k/cdkd#7712) ---
echo "==> Phase 1b: synth the Level-removal template and assert Level ABSENT, the block kept"
SYNTH_1B_DIR="${WORK_DIR}/synth-level-removal"
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_KEEP_ROLLBACK CDKD_TEST_LEVEL_REMOVAL=true \
  node "${LOCAL_DIST}" synth --region "${REGION}" --output "${SYNTH_1B_DIR}" >/dev/null
# Both machines (KeepMachine, then the created LevelLessMachine), in logical-id order.
LEVEL_PROPS="$(jq -c '[.Resources | to_entries | sort_by(.key)[]
  | select(.value.Type == "AWS::StepFunctions::StateMachine")
  | .value.Properties.LoggingConfiguration | (has("Level"), .IncludeExecutionData, (.Destinations | length))]' \
  "${SYNTH_1B_DIR}/${STACK}.template.json")"
[ "${LEVEL_PROPS}" = "[false,true,1,false,true,1]" ] ||
  { echo "FAIL: Phase 1b premise: expected [has Level, IncludeExecutionData, destinations] x2 machines = [false,true,1,false,true,1], got ${LEVEL_PROPS}" >&2; exit 1; }

echo "==> Phase 1b: re-deploy with Level removed; the level must reset to OFF, as CloudFormation does"
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_KEEP_ROLLBACK CDKD_TEST_LEVEL_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
# The encryption and tracing fields and the level; what AWS keeps of
# includeExecutionData and the destinations under OFF is printed, not asserted.
ALL_1B="$(sm_configs "${SM_ARN}")"
echo "    Phase 1b: $(tr '\t' ' ' <<<"${ALL_1B}")"
GOT_1B="$(cut -f1-4,7 <<<"${ALL_1B}")"
WANT_1B="$(printf 'CUSTOMER_MANAGED_KMS_KEY\t%s\t300\tOFF\ttrue' "${KEY_ARN##*/}")"
if [ "${GOT_1B}" != "${WANT_1B}" ]; then
  echo "FAIL: Phase 1b: expected [$(tr '\t' ' ' <<<"${WANT_1B}")], got [$(tr '\t' ' ' <<<"${GOT_1B}")]" >&2
  echo "      (go-to-k/cdkd#7712: a removed LoggingConfiguration.Level must reset to OFF, as CloudFormation does;" >&2
  echo "      pre-fix cdkd sent no loggingConfiguration and level ALL stayed)" >&2
  exit 1
fi

# The level-less machine this phase CREATED: level OFF. A regression net for
# the create request shape (declared members at level OFF); AWS's create
# default is OFF too, so this is no pre-fix discriminator.
LEVELLESS_ARN="${SM_ARN%:stateMachine:*}:stateMachine:${LEVELLESS_SM_NAME}"
ALL_1B_NEW="$(sm_configs "${LEVELLESS_ARN}")"
echo "    Phase 1b created: $(tr '\t' ' ' <<<"${ALL_1B_NEW}")"
[ "$(cut -f4 <<<"${ALL_1B_NEW}")" = "OFF" ] ||
  { echo "FAIL: Phase 1b: the level-less machine was created at level $(cut -f4 <<<"${ALL_1B_NEW}"), expected OFF" >&2; exit 1; }

echo "==> Phase 1c: re-deploy the Phase 1 template (level ALL back) for the phases below"
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_KEEP_ROLLBACK -u CDKD_TEST_LEVEL_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_baseline_live "Phase 1c"
# DeleteStateMachine is async: poll the listing until the machine is gone.
LEVELLESS_GONE=""
for attempt in $(seq 1 15); do
  LEVELLESS_LISTED="$(aws stepfunctions list-state-machines --region "${REGION}" \
    --query "stateMachines[?stateMachineArn=='${LEVELLESS_ARN}'].stateMachineArn" --output text)" ||
    { echo "FAIL: Phase 1c: list-state-machines failed" >&2; exit 1; }
  if [ -z "${LEVELLESS_LISTED}" ] || [ "${LEVELLESS_LISTED}" = "None" ]; then
    LEVELLESS_GONE="yes"
    break
  fi
  echo "    level-less machine still deleting (attempt ${attempt}/15)"
  sleep 4
done
[ -n "${LEVELLESS_GONE}" ] || { echo "FAIL: Phase 1c: the level-less machine ${LEVELLESS_ARN} was not deleted" >&2; exit 1; }

# --- Phase 2: the three removed, a companion definition change -------------
echo "==> Phase 2: synth the removal template and assert the three are ABSENT"
SYNTH_DIR="${WORK_DIR}/synth-removal"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" synth --region "${REGION}" --output "${SYNTH_DIR}" >/dev/null
REMOVAL_PROPS="$(jq -c '[.Resources[] | select(.Type == "AWS::StepFunctions::StateMachine") | .Properties
  | has("EncryptionConfiguration", "LoggingConfiguration", "TracingConfiguration")]' \
  "${SYNTH_DIR}/${STACK}.template.json")"
[ "${REMOVAL_PROPS}" = "[false,false,false]" ] ||
  { echo "FAIL: Phase 2 premise: the removal template still declares a config (has: ${REMOVAL_PROPS})" >&2; exit 1; }

echo "==> Phase 2: re-deploy with the three removed (go-to-k/cdkd#7538)"
env -u CDKD_TEST_KEEP_ROLLBACK CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
grep -qF '"v2"' <<<"$(sm_definition "${SM_ARN}")" ||
  { echo "FAIL: Phase 2 premise: the companion definition change did not apply, so the update never ran" >&2; exit 1; }
assert_baseline_live "Phase 2"
echo "    removed encryption / logging / tracing kept, as CloudFormation does"

# --- Phase 2r: a rollback puts back the kept values --------------------------
echo "==> Phase 2r: declare AWS_OWNED_KEY, logging OFF, tracing off beside a queue SQS refuses (expect a rollback)"
DEPLOY_2R_LOG="${WORK_DIR}/deploy2r.log"
if CDKD_TEST_REMOVAL=true CDKD_TEST_KEEP_ROLLBACK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${DEPLOY_2R_LOG}" 2>&1; then
  echo "FAIL: Phase 2r: the deploy with the refused queue succeeded. Tail:" >&2
  tail -30 "${DEPLOY_2R_LOG}" >&2
  exit 1
fi
# The forward update and the rollback both wrote the machine (the provider's
# debug line), the deploy failed on the queue, and it rolled back.
N="$(grep -cF "Updated Step Functions state machine ${SM_ARN}" "${DEPLOY_2R_LOG}" || true)"
[ "${N}" -ge 2 ] ||
  { echo "FAIL: Phase 2r: expected the forward and the rollback update of the state machine, saw ${N}. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${DEPLOY_2R_LOG}" >/dev/null ||
  { echo "FAIL: Phase 2r: no failure line names DoomedQueue. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
grep -qiF "rollback completed" "${DEPLOY_2R_LOG}" ||
  { echo "FAIL: Phase 2r: the failed deploy did not report a completed rollback. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed" "${DEPLOY_2R_LOG}"; then
  echo "FAIL: Phase 2r: the rollback reported failed operations. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1
fi
if grep -qF "recorded no usable pre-deploy reading" "${DEPLOY_2R_LOG}"; then
  echo "FAIL: Phase 2r: the rollback found no observed snapshot to restore from. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1
fi
assert_baseline_live "Phase 2r"
echo "    rolled back to the customer-managed key, logging ALL and tracing on"

# --- Phase 3: destroy ------------------------------------------------------
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# SFN DeleteStateMachine is ASYNC: poll until gone. Poll the LISTING, not
# DescribeStateMachine: destroy schedules the customer-managed key's deletion
# while the machine is still DELETING, and a describe then fails with
# KmsInvalidStateException ("pending deletion") instead of a not-found.
SM_GONE=""
for attempt in $(seq 1 15); do
  SM_LISTED="$(aws stepfunctions list-state-machines --region "${REGION}" \
    --query "stateMachines[?stateMachineArn=='${SM_ARN}'].stateMachineArn" --output text)" \
    || { echo "FAIL: list-state-machines failed while waiting for ${SM_ARN} to go" >&2; exit 1; }
  if [ -z "${SM_LISTED}" ] || [ "${SM_LISTED}" = "None" ]; then
    SM_GONE="yes"
    break
  fi
  echo "    state machine still deleting (attempt ${attempt}/15)"
  sleep 4
done
[ -n "${SM_GONE}" ] || { echo "FAIL: state machine ${SM_ARN} still exists after destroy" >&2; exit 1; }
echo "    state machine deleted"
LG_COUNT="$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
  --query "length(logGroups[?logGroupName=='${LOG_GROUP}'])" --output text)"
[ "${LG_COUNT}" = "0" ] || { echo "FAIL: log group ${LOG_GROUP} still exists after destroy" >&2; exit 1; }
echo "    log group deleted"
KEY_STATE="$(aws kms describe-key --key-id "${KEY_ARN}" --region "${REGION}" --query KeyMetadata.KeyState --output text)"
[ "${KEY_STATE}" = "PendingDeletion" ] || { echo "FAIL: key ${KEY_ARN} is ${KEY_STATE} after destroy, expected PendingDeletion" >&2; exit 1; }
echo "    key pending deletion"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — Step Functions removed EncryptionConfiguration / LoggingConfiguration / TracingConfiguration kept on a removal deploy and put back by a rollback (go-to-k/cdkd#7538), destroy clean"
