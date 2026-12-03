#!/usr/bin/env bash
# verify.sh — cdkd Bedrock AgentCore tools integ (issues #1038 / #1039 / #1058 / #1160).
#
# Exercises the three AgentCore tool-side SDK Providers:
#   - AWS::BedrockAgentCore::Browser (adopt-only default singleton)
#   - AWS::BedrockAgentCore::CodeInterpreter (adopt-only default singleton)
#   - AWS::BedrockAgentCore::Evaluator (custom code-based evaluator, and an
#     LLM-as-a-judge one with a multi-dimensional rating scale, #5432)
#
# Phases:
#   1. Deploy; assert the default browser / code interpreter were adopted
#      (outputs carry their ARNs) and the evaluator exists at TRACE level.
#   2. Re-deploy with CDKD_TEST_UPDATE=true (Description / Level / tags
#      change). Assert the changes reached AWS in-place: same evaluator id.
#   3. Re-deploy with CDKD_TEST_REMOVAL=true: Description REMOVED, Level
#      back to TRACE (#1160). A CloudFormation A/B kept a removed Evaluator
#      Description, so assert the live one survives, in place; the Level
#      change proves the redeploy reached UpdateEvaluator.
#   The judge evaluator's RatingScale.MultiDimensional (#5432) must read back
#   with its 2 dimensions after Phase 1 and 3 after Phase 2 (in place). Before
#   the SDK bump cdkd's client dropped the member: the read was empty.
#   4. Destroy; assert the evaluator is gone, the AWS-managed defaults are
#      STILL there (no-op delete must not touch them), and state is removed.
#      Eight evaluators (six siblings, #7653) are deleted in parallel: a
#      DeleteEvaluator AWS refuses for another evaluator's in-flight delete
#      must be re-sent, not fail the destroy.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="CdkdAgentcoreToolsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
EVALUATOR_NAME="cdkd_integ_agentcore_evaluator"
JUDGE_NAME="cdkd_integ_agentcore_judge"
# go-to-k/cdkd#7653: the stack's parallel-deleted sibling evaluators
# Keep SIBLING_COUNT equal to SIBLING_EVALUATORS in lib/agentcore-tools-stack.ts.
SIBLING_COUNT=6
SIBLING_NAMES=""
for i in $(seq 0 $((SIBLING_COUNT - 1))); do SIBLING_NAMES="${SIBLING_NAMES} cdkd_integ_agentcore_sibling_${i}"; done

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Resolve the fixture evaluator's id by its fixed name prefix (the service
# appends a random 10-char suffix to EvaluatorName).
find_evaluator_id() {
  local name="${1:-${EVALUATOR_NAME}}"
  # Strict: errexit is CLEARED inside $( ) command substitutions (bash without
  # inherit_errexit), so an intermediate capture failure would NOT abort this
  # body on its own -- the explicit `|| return 1` propagates the probe error
  # through the function's exit status to the caller's `set -e` instead of
  # silently reading as "no evaluator".
  local out
  out="$(aws bedrock-agentcore-control list-evaluators --region "${REGION}" \
    --query "evaluators[?starts_with(evaluatorId, '${name}-')].evaluatorId | [0]" \
    --output text)" || return 1
  printf '%s\n' "${out}" | grep -v '^None$' || true
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for name in "${EVALUATOR_NAME}" "${JUDGE_NAME}" ${SIBLING_NAMES}; do
    LEFTOVER_ID="$(find_evaluator_id "${name}")"
    if [ -n "${LEFTOVER_ID}" ]; then
      # Re-sent: AWS refuses a delete landing during another evaluator's
      # delete with ConflictException (go-to-k/cdkd#7653).
      for _try in 1 2 3 4 5; do
        aws bedrock-agentcore-control delete-evaluator --evaluator-id "${LEFTOVER_ID}" \
          --region "${REGION}" >/dev/null 2>&1 && break
        sleep 2
      done
      if [ -n "$(find_evaluator_id "${name}")" ]; then
        echo "WARN: cleanup could not delete evaluator ${LEFTOVER_ID}" >&2
      fi
    fi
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
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

# Pre-flight: the judge evaluator names a `us.` cross-region inference
# profile (lib/agentcore-tools-stack.ts), which only US regions serve.
case "${REGION}" in
  us-*) ;;
  *)
    echo "FAIL: this integ runs in a us-* region only (the judge evaluator's ModelId is a US inference profile); got AWS_REGION=${REGION}" >&2
    exit 1
    ;;
esac

# Pre-flight: AgentCore must be available in this region (the adopt-only
# providers resolve the AWS-managed defaults live).
if ! aws bedrock-agentcore-control get-browser --browser-id aws.browser.v1 \
  --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: Bedrock AgentCore control plane not reachable in ${REGION} (get-browser aws.browser.v1 failed)" >&2
  exit 1
fi

# The judge evaluator's dimension names, in order, one line (#5432).
#
# Read through the repo's own @aws-sdk/client-bedrock-agentcore-control (the
# version cdkd ships), NOT the AWS CLI: a CLI whose model predates
# RatingScale.multiDimensional drops the member from its output, which would
# read as an empty scale and demand a CLI upgrade of every contributor. With
# the SDK pinned back to 3.1152.0 this read would drop the member too, but
# Phase 1 fails before it: the create itself is refused ("RatingScale must
# contain at least one non-empty scale definition", classified above).
REPO_ROOT="$(cd "${PWD}/../../.." && pwd)"
judge_dimensions() {
  local id out
  id="$(find_evaluator_id "${JUDGE_NAME}")" || return 1
  if [ -z "${id}" ]; then
    echo "FAIL: evaluator ${JUDGE_NAME}-* not found" >&2
    return 1
  fi
  out="$(EVALUATOR_ID="${id}" REGION="${REGION}" REPO_ROOT="${REPO_ROOT}" node -e '
    const sdk = require(require.resolve("@aws-sdk/client-bedrock-agentcore-control", {
      paths: [process.env.REPO_ROOT],
    }));
    new sdk.BedrockAgentCoreControlClient({ region: process.env.REGION })
      .send(new sdk.GetEvaluatorCommand({ evaluatorId: process.env.EVALUATOR_ID }))
      .then((r) => {
        const dims = r.evaluatorConfig?.llmAsAJudge?.ratingScale?.multiDimensional ?? [];
        console.log(dims.map((d) => d.dimensionName).join(" "));
      })
      .catch((e) => {
        console.error(`FAIL: GetEvaluator ${process.env.EVALUATOR_ID}: ${e.name}: ${e.message}`);
        process.exit(1);
      });
  ')" || return 1
  printf '%s %s\n' "${id}" "${out}"
}

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

# --- Phase 1: deploy baseline (evaluator at TRACE) ---------------------
echo "==> Phase 1: deploy AgentCore tools stack"
# A failed judge-evaluator create is classified. "RatingScale must contain"
# IS the #5432 symptom: an SDK without the multiDimensional member sends an
# empty RatingScale, which AWS refuses (measured on 3.1152.0). An
# access refusal is the account's Bedrock model access, not #5432.
P1_LOG="$(mktemp)"
# --verbose: cdkd prints only AWS's exception class without it (#5271), and
# the classifier below reads AWS's own text.
if ! env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose 2>&1 | tee "${P1_LOG}"; then
  if grep -q "Failed to create BedrockAgentCore Evaluator JudgeEvaluator" "${P1_LOG}"; then
    if grep -q "RatingScale must contain" "${P1_LOG}"; then
      echo "FAIL: the judge evaluator's MultiDimensional rating scale was dropped by the SDK before CreateEvaluator (#5432): AWS received an empty RatingScale" >&2
    elif grep -qE "AccessDenied|[Mm]odel access|access to the model" "${P1_LOG}"; then
      echo "FAIL: the judge evaluator's CreateEvaluator was refused -- model access, not #5432 (check Bedrock model access for the ModelId in ${REGION}; re-run with --verbose for AWS's text)" >&2
    else
      echo "FAIL: the judge evaluator's CreateEvaluator failed; see the error above" >&2
    fi
  fi
  rm -f "${P1_LOG}"
  exit 1
fi
rm -f "${P1_LOG}"

EVALUATOR_ID_P1="$(find_evaluator_id)"
if [ -z "${EVALUATOR_ID_P1}" ]; then
  echo "FAIL: evaluator ${EVALUATOR_NAME}-* not found after Phase 1" >&2
  exit 1
fi
LEVEL_P1="$(aws bedrock-agentcore-control get-evaluator --evaluator-id "${EVALUATOR_ID_P1}" \
  --region "${REGION}" --query 'level' --output text)"
if [ "${LEVEL_P1}" != "TRACE" ]; then
  echo "FAIL: expected level TRACE after Phase 1, got ${LEVEL_P1}" >&2
  exit 1
fi
echo "    evaluator ${EVALUATOR_ID_P1} created at level ${LEVEL_P1}"

JUDGE_P1="$(judge_dimensions)"
JUDGE_ID_P1="${JUDGE_P1%% *}"
if [ "${JUDGE_P1#* }" != "accuracy tone" ]; then
  echo "FAIL: judge evaluator's multi-dimensional rating scale did not reach AWS on create (#5432): dimensions '${JUDGE_P1#* }', want 'accuracy tone'" >&2
  exit 1
fi
echo "    judge evaluator ${JUDGE_ID_P1} created with dimensions: ${JUDGE_P1#* }"

# The adopted defaults must be surfaced through the stack outputs.
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)"
for expected in "browser/aws.browser.v1" "code-interpreter/aws.codeinterpreter.v1"; do
  if ! grep -q "${expected}" <<<"${STATE_JSON}"; then
    echo "FAIL: state.json does not carry the adopted default (${expected})" >&2
    exit 1
  fi
done
echo "    default browser + code interpreter adopted into state"

# --- Phase 2: in-place UPDATE (Description / Level / tags) -------------
echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (TRACE -> SESSION)"
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

EVALUATOR_ID_P2="$(find_evaluator_id)"
LEVEL_P2="$(aws bedrock-agentcore-control get-evaluator --evaluator-id "${EVALUATOR_ID_P2}" \
  --region "${REGION}" --query 'level' --output text)"
DESC_P2="$(aws bedrock-agentcore-control get-evaluator --evaluator-id "${EVALUATOR_ID_P2}" \
  --region "${REGION}" --query 'description' --output text)"
if [ "${LEVEL_P2}" != "SESSION" ]; then
  echo "FAIL: expected level SESSION after Phase 2, got ${LEVEL_P2}" >&2
  exit 1
fi
if [ "${DESC_P2}" != "cdkd integ evaluator (updated)" ]; then
  echo "FAIL: expected updated description after Phase 2, got '${DESC_P2}'" >&2
  exit 1
fi
# In-place update: the evaluator id must not change (no replacement).
if [ "${EVALUATOR_ID_P1}" != "${EVALUATOR_ID_P2}" ]; then
  echo "FAIL: evaluator was REPLACED (${EVALUATOR_ID_P1} -> ${EVALUATOR_ID_P2})" >&2
  exit 1
fi
echo "    evaluator updated in-place (id unchanged, level ${LEVEL_P2})"

JUDGE_P2="$(judge_dimensions)"
if [ "${JUDGE_P2%% *}" != "${JUDGE_ID_P1}" ]; then
  echo "FAIL: judge evaluator was REPLACED (${JUDGE_ID_P1} -> ${JUDGE_P2%% *})" >&2
  exit 1
fi
if [ "${JUDGE_P2#* }" != "accuracy tone brevity" ]; then
  echo "FAIL: judge evaluator's added dimension did not reach AWS on update (#5432): dimensions '${JUDGE_P2#* }', want 'accuracy tone brevity'" >&2
  exit 1
fi
echo "    judge evaluator updated in-place with dimensions: ${JUDGE_P2#* }"

# --- Phase 3: REMOVAL drops Description (issue #1160) ------------------
echo "==> Phase 3: re-deploy with CDKD_TEST_REMOVAL=true (Description removed, SESSION -> TRACE)"
env -u CDKD_TEST_UPDATE CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

EVALUATOR_ID_P3="$(find_evaluator_id)"
if [ "${EVALUATOR_ID_P3}" != "${EVALUATOR_ID_P1}" ]; then
  echo "FAIL: evaluator was REPLACED by the removal (${EVALUATOR_ID_P1} -> ${EVALUATOR_ID_P3})" >&2
  exit 1
fi
LEVEL_P3="$(aws bedrock-agentcore-control get-evaluator --evaluator-id "${EVALUATOR_ID_P3}" \
  --region "${REGION}" --query 'level' --output text)"
DESC_P3="$(aws bedrock-agentcore-control get-evaluator --evaluator-id "${EVALUATOR_ID_P3}" \
  --region "${REGION}" --query 'description' --output text)"
# The Level change is the proof the redeploy reached UpdateEvaluator, so a
# kept Description below is not a skipped update.
if [ "${LEVEL_P3}" != "TRACE" ]; then
  echo "FAIL: expected level TRACE after Phase 3, got ${LEVEL_P3}" >&2
  exit 1
fi
if [ "${DESC_P3}" != "cdkd integ evaluator (updated)" ]; then
  echo "FAIL: a removed Description must stay as it was, as CloudFormation keeps it (issue #1160); got '${DESC_P3}'" >&2
  exit 1
fi
echo "    evaluator updated in-place (level ${LEVEL_P3}); removed Description kept, as CloudFormation does (issue #1160)"

# --- Phase 4: destroy --------------------------------------------------
echo "==> Phase 4: destroy"
# go-to-k/cdkd#7653: eight evaluators are deleted in parallel here, and AWS
# refuses a DeleteEvaluator that lands during another evaluator's delete. The
# destroy must re-send it, not fail the row.
DESTROY_LOG="$(mktemp)"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${DESTROY_LOG}"
DESTROY_RC=${PIPESTATUS[0]}
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  if grep -q 'Failed to delete BedrockAgentCore Evaluator .*ConflictException' "${DESTROY_LOG}"; then
    echo "FAIL: destroy surfaced a DeleteEvaluator ConflictException from the parallel evaluator deletes instead of re-sending it (#7653)" >&2
  else
    echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  fi
  rm -f "${DESTROY_LOG}"
  exit 1
fi
rm -f "${DESTROY_LOG}"

LEFTOVER_EVALUATOR="$(find_evaluator_id)"
if [ -n "${LEFTOVER_EVALUATOR}" ]; then
  echo "FAIL: evaluator ${EVALUATOR_NAME}-* still exists after destroy" >&2
  exit 1
fi
LEFTOVER_JUDGE="$(find_evaluator_id "${JUDGE_NAME}")"
if [ -n "${LEFTOVER_JUDGE}" ]; then
  echo "FAIL: evaluator ${JUDGE_NAME}-* still exists after destroy" >&2
  exit 1
fi
for name in ${SIBLING_NAMES}; do
  if [ -n "$(find_evaluator_id "${name}")" ]; then
    echo "FAIL: evaluator ${name}-* still exists after destroy" >&2
    exit 1
  fi
done
echo "    evaluators deleted (8, in parallel)"

# The AWS-managed defaults must be untouched by the no-op deletes.
BROWSER_STATUS="$(aws bedrock-agentcore-control get-browser --browser-id aws.browser.v1 \
  --region "${REGION}" --query 'status' --output text)"
CI_STATUS="$(aws bedrock-agentcore-control get-code-interpreter \
  --code-interpreter-id aws.codeinterpreter.v1 \
  --region "${REGION}" --query 'status' --output text)"
if [ "${BROWSER_STATUS}" != "READY" ] || [ "${CI_STATUS}" != "READY" ]; then
  echo "FAIL: AWS-managed defaults not READY after destroy (browser=${BROWSER_STATUS}, ci=${CI_STATUS})" >&2
  exit 1
fi
echo "    AWS-managed defaults untouched (READY)"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — AgentCore Browser/CodeInterpreter adopt + Evaluator CREATE/UPDATE/destroy (incl. a multi-dimensional judge), all 4 phases passed"
