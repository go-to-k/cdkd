#!/usr/bin/env bash

set -euo pipefail

# First-arg guard: without it a forgotten description runs `lambda ...`, and "command not found"
# passes as not-found.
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

STACK="CdkdStepfunctionsLoggingExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Remove raw state only after a successful state destroy, or live AWS resources are stranded.
  local destroy_rc=1
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # Removed here, not by a second EXIT trap: that would replace this one and disarm the AWS
  # teardown.
  rm -f "${DEPLOY_LOG:-}"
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

sm_arn() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c 'import json,sys; s=json.load(sys.stdin); print(s["outputs"]["StateMachineArn"])'
}

logging_level() {
  aws stepfunctions describe-state-machine --state-machine-arn "$1" --region "${REGION}" \
    --query 'loggingConfiguration.level' --output text
}

# length(X || `[]`): length() of an absent list makes the AWS CLI exit non-zero under `set -e`.
logging_destinations_count() {
  aws stepfunctions describe-state-machine --state-machine-arn "$1" --region "${REGION}" \
    --query 'length(loggingConfiguration.destinations || `[]`)' --output text
}

tracing_enabled() {
  aws stepfunctions describe-state-machine --state-machine-arn "$1" --region "${REGION}" \
    --query 'tracingConfiguration.enabled' --output text
}

# SFN checks assume-role first: unless the role settles alone, the log-destination race never
# appears.
echo "==> Phase 0: deploy the execution role + log group ALONE"
CDKD_TEST_STAGE=role-only node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

TRUST_SETTLE_S="${TRUST_SETTLE_S:-20}"
echo "    letting the trust policy propagate (${TRUST_SETTLE_S}s)"
sleep "${TRUST_SETTLE_S}"

dump_retry_evidence() {
  echo "      --- last propagation-retry lines seen (may be empty) ---" >&2
  grep -E 'Retrying|attempt [0-9]+/' "${DEPLOY_LOG:-/dev/null}" | tail -5 >&2 || true
  echo "      --- last AccessDenied / authorization lines seen ---" >&2
  # `authorized to assume` is needed: the assume-role error has neither "not authorized" nor
  # "AccessDenied".
  grep -iE 'accessdenied|not authorized|authorized to assume' "${DEPLOY_LOG:-/dev/null}" | tail -5 >&2 || true
}

# The sentinel (cdkd's retry line) tells "race did not occur" from "retry line reworded, needle
# grep blind".
assert_propagation_retry() {
  local needle="$1" label="$2" wrong_window_hint="$3" no_retry_hint="$4"
  local hits propagation_hits
  hits="$(grep -cF "${needle}" "${DEPLOY_LOG}" || true)"
  propagation_hits="$(grep -cE 'attempt [0-9]+/26' "${DEPLOY_LOG}" || true)"
  echo "    ${label} retries: ${hits}; propagation-retry lines: ${propagation_hits}"
  if [ "${hits}" -gt 0 ]; then
    echo "    OK: cdkd retried the ${label} rejection and the deploy still succeeded"
    return 0
  fi
  if [ "${propagation_hits}" -gt 0 ]; then
    echo "FAIL: propagation retries fired but none carried the ${label} phrase." >&2
    echo "      Either AWS reworded the message (update the pattern in" >&2
    echo "      src/deployment/retryable-errors/patterns.ts and this grep), or ${wrong_window_hint}." >&2
    dump_retry_evidence
    exit 1
  fi
  echo "FAIL: no propagation retry at all -- the deploy never raced IAM, so this run" >&2
  echo "      proves nothing about the ${label} pattern. Either the retry debug line" >&2
  echo "      moved off --verbose (it is logger.debug, so --verbose is required), or" >&2
  echo "      IAM now propagates inside the gap cdkd leaves before the create." >&2
  echo "      ${no_retry_hint}" >&2
  dump_retry_evidence
  exit 1
}

destroy_and_assert_gone() {
  local sm_arn="$1" phase="$2"
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

  local sm_gone="" attempt status describe_rc
  for attempt in $(seq 1 15); do
    if status="$(aws stepfunctions describe-state-machine --state-machine-arn "${sm_arn}" \
      --region "${REGION}" --query 'status' --output text 2>&1)"; then
      describe_rc=0
    else
      describe_rc=$?
    fi
    if [ "${describe_rc}" != "0" ]; then
      if grep -q "StateMachineDoesNotExist" <<<"${status}"; then
        sm_gone="yes"
        break
      fi
      echo "    describe failed (attempt ${attempt}/15, rc=${describe_rc}): ${status}"
    elif [ "${status}" != "DELETING" ]; then
      echo "    describe returned unexpected status (attempt ${attempt}/15): ${status}"
    else
      echo "    state machine still DELETING (attempt ${attempt}/15), waiting..."
    fi
    sleep 4
  done
  if [ -z "${sm_gone}" ]; then
    echo "FAIL: state machine ${sm_arn} did not finish deleting within ~60s (${phase})" >&2
    exit 1
  fi
  echo "    state machine deleted"

  assert_gone "state file ${STATE_KEY} still exists after ${phase}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  echo "    cdkd state removed"
}

echo "==> Phase 1: deploy Express state machine with logging level ALL + tracing enabled"
# --verbose is required: a successful propagation retry prints nothing at the default level.
DEPLOY_LOG="$(mktemp)"
# Unset CDKD_TEST_STAGE too: an exported `role-only` would redeploy only the Phase 0 subset.
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_STAGE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose 2>&1 |
  tee "${DEPLOY_LOG}"
# Snapshot PIPESTATUS in one command: any assignment resets it, and `set -u` then aborts on [1].
PHASE1_RCS=("${PIPESTATUS[@]}")
DEPLOY_RC="${PHASE1_RCS[0]}"
TEE_RC="${PHASE1_RCS[1]}"
set -e
if [ "${DEPLOY_RC}" != "0" ]; then
  echo "FAIL: Phase 1 deploy exited ${DEPLOY_RC}" >&2
  dump_retry_evidence
  exit "${DEPLOY_RC}"
fi
if [ "${TEE_RC}" != "0" ]; then
  echo "FAIL: could not capture the Phase 1 deploy log (tee exited ${TEE_RC});" >&2
  echo "      the assertion below would read an empty log and blame the retry." >&2
  exit 1
fi

echo "==> Phase 1a: assert the log-destination propagation race was retried (#2783)"
assert_propagation_retry \
  'not authorized to access the Log Destination' \
  'log-destination' \
  'window 1 is still open despite the Phase 0 settle (raise TRUST_SETTLE_S)' \
  'Raising TRUST_SETTLE_S does NOT help here -- it widens the TRUST-policy gap, not the grants gap this window races.'

SM_ARN="$(sm_arn)"
echo "    state machine: ${SM_ARN}"

LEVEL_P1="$(logging_level "${SM_ARN}")"
echo "    AWS logging level (Phase 1): ${LEVEL_P1}"
if [ "${LEVEL_P1}" != "ALL" ]; then
  echo "FAIL: expected logging level ALL after Phase 1, got '${LEVEL_P1}'" >&2
  exit 1
fi

TRACING_P1="$(tracing_enabled "${SM_ARN}")"
echo "    AWS tracing enabled (Phase 1): ${TRACING_P1}"
if [ "${TRACING_P1}" != "True" ]; then
  echo "FAIL: expected tracing enabled=True after Phase 1, got '${TRACING_P1}'" >&2
  exit 1
fi

echo "==> Phase 1b: functional check (start-sync-execution)"
EXEC_STATUS="$(aws stepfunctions start-sync-execution --state-machine-arn "${SM_ARN}" \
  --input '{}' --region "${REGION}" --query 'status' --output text)"
echo "    execution status: ${EXEC_STATUS}"
if [ "${EXEC_STATUS}" != "SUCCEEDED" ]; then
  echo "FAIL: expected SUCCEEDED sync execution, got '${EXEC_STATUS}'" >&2
  exit 1
fi

echo "==> Phase 2: re-deploy with logging + tracing REMOVED (go-to-k/cdkd#7538 removal keep)"
env -u CDKD_TEST_STAGE CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

DEF_P2="$(aws stepfunctions describe-state-machine --state-machine-arn "${SM_ARN}" --region "${REGION}" \
  --query definition --output text)"
if ! grep -qF 'done-removed' <<<"${DEF_P2}"; then
  echo "FAIL: Phase 2 premise: the companion definition change did not apply, so the update never ran" >&2
  exit 1
fi

LEVEL_P2="$(logging_level "${SM_ARN}")"
echo "    AWS logging level (Phase 2): ${LEVEL_P2}"
if [ "${LEVEL_P2}" != "ALL" ]; then
  echo "FAIL: expected logging level ALL kept after Phase 2 (CloudFormation keeps a removed LoggingConfiguration, #7538), got '${LEVEL_P2}'" >&2
  exit 1
fi

DEST_P2="$(logging_destinations_count "${SM_ARN}")"
echo "    AWS logging destinations (Phase 2): ${DEST_P2}"
if [ "${DEST_P2}" != "1" ]; then
  echo "FAIL: expected the 1 logging destination kept after Phase 2 (#7538), got '${DEST_P2}'" >&2
  exit 1
fi

TRACING_P2="$(tracing_enabled "${SM_ARN}")"
echo "    AWS tracing enabled (Phase 2): ${TRACING_P2}"
if [ "${TRACING_P2}" != "True" ]; then
  echo "FAIL: expected tracing enabled=True kept after Phase 2 (CloudFormation keeps a removed TracingConfiguration, #7538), got '${TRACING_P2}'" >&2
  exit 1
fi

echo "==> Phase 3: destroy"
destroy_and_assert_gone "${SM_ARN}" "Phase 3"

echo "==> Phase 4: redeploy from scratch (role + policy + state machine together)"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_STAGE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose 2>&1 |
  tee "${DEPLOY_LOG}"
PHASE4_RCS=("${PIPESTATUS[@]}")
P4_DEPLOY_RC="${PHASE4_RCS[0]}"
P4_TEE_RC="${PHASE4_RCS[1]}"
set -e
if [ "${P4_DEPLOY_RC}" != "0" ]; then
  echo "FAIL: Phase 4 deploy exited ${P4_DEPLOY_RC}" >&2
  dump_retry_evidence
  exit "${P4_DEPLOY_RC}"
fi
if [ "${P4_TEE_RC}" != "0" ]; then
  echo "FAIL: could not capture the Phase 4 deploy log (tee exited ${P4_TEE_RC})" >&2
  exit 1
fi

echo "==> Phase 4a: assert the assume-role propagation race was retried"
assert_propagation_retry \
  'authorized to assume the provided role' \
  'assume-role' \
  'the trust policy propagated inside this deploy, closing window 1 before the create' \
  'Nothing to raise here: this phase opens window 1 by CREATING the role in the same deploy, and that gap is cdkd own DAG ordering.'

echo "==> Phase 5: destroy again"
SM_ARN_P4="$(sm_arn)"
destroy_and_assert_gone "${SM_ARN_P4}" "Phase 5"

echo "[verify] PASS — SFN Express + Logging/Tracing: log-destination propagation retry (#2783), assume-role propagation retry (#2801), removal keep on update (#7538), destroy: all phases passed"
