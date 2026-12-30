#!/usr/bin/env bash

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

. ../s3-versions.sh

REGION="${AWS_REGION:-us-east-1}"
PRODUCER="CdkdCrossStackSecretProducer"
CONSUMER="CdkdCrossStackSecretConsumer"
CHAIN_CONSUMER="CdkdCrossStackSecretChainConsumer"

# Must match lib/shared.ts; no name may contain EXPECTED_PLAINTEXT, which is grepped across the
# consumer's state file.
SECRET_NAME="cdkd-crossstack-secret-import"
EXPORT_NAME="CdkdCrossStackSecretPassword"
PARAMETER_NAME="/cdkd-integ/cross-stack-secret-import/imported-secret"
PASSWORD_OUTPUT="CrossStackSecretPasswordOutput"
ARN_OUTPUT="CrossStackSecretArnOutput"
REEXPORT_NAME="CdkdCrossStackSecretReexport"
REEXPORT_OUTPUT="ReexportedSecretOutput"
CHAIN_PARAMETER_NAME="/cdkd-integ/cross-stack-secret-import/chained-secret"
# Must match lib/shared.ts.
CONDITIONAL_EXPORT_NAME="CdkdCrossStackConditionalSecret"
CONDITIONAL_OUTPUT="CrossStackConditionalSecretOutput"
CONDITIONAL_PLAIN_VALUE="crossstack-conditional-plain-branch"
# Must match lib/shared.ts. The decoy arm must stay expression-free, or a both-arms scan would
# pass.
TAKEN_CONDITIONAL_EXPORT_NAME="CdkdCrossStackConditionalTakenSecret"
TAKEN_CONDITIONAL_OUTPUT="CrossStackConditionalTakenSecretOutput"
TAKEN_CONDITIONAL_DECOY_VALUE="crossstack-conditional-decoy-branch"

PRODUCER_STATE_KEY="cdkd/${PRODUCER}/${REGION}/state.json"
CONSUMER_STATE_KEY="cdkd/${CONSUMER}/${REGION}/state.json"
CHAIN_STATE_KEY="cdkd/${CHAIN_CONSUMER}/${REGION}/state.json"
PRODUCER_STATE_PREFIX="$(s3_stack_prefix "${PRODUCER}" "${REGION}")"
CONSUMER_STATE_PREFIX="$(s3_stack_prefix "${CONSUMER}" "${REGION}")"
CHAIN_STATE_PREFIX="$(s3_stack_prefix "${CHAIN_CONSUMER}" "${REGION}")"
INDEX_KEY="cdkd/_index/${REGION}/exports.json"

# Export before any cdkd call: each one re-synthesizes the app, and the value must not change
# between calls.
RUN_ID="${CDKD_INTEG_RUN_ID:-$(date -u +%Y%m%d%H%M%S)}"
export CDKD_INTEG_RUN_ID="${RUN_ID}"
P7097="CdkdCrossStackSecret7097Producer"
C7097="CdkdCrossStackSecret7097Consumer"
# "q" and "z" are not hex, so a scan for this pin cannot match a hex id, version id or ETag.
PIN_7097="qz"
PIN_7097_PARAM="/cdkd-integ-7097/${RUN_ID:-pre}/pin"
LONG_7097_PARAM="/cdkd-integ-7097/${RUN_ID:-pre}/long"
READER_7097_PARAM="/cdkd-integ-7097/${RUN_ID:-pre}/reader"
EXPORT_7097="cdkd-7097-piece-${RUN_ID:-pre}"
EXPECTED_PLAINTEXT="integ-1934-${RUN_ID}"
QUEUE_NAME="integ-1934q-${RUN_ID}"
# pqueue queue names keep the `integ-1934q-` prefix so sweep deletes them; neither may contain
# QUEUE_NAME.
PROMO_QUEUE_NAME="integ-1934q-pr-${RUN_ID}"
PROMO_QUEUE_NAME_2="integ-1934q-pr2-${RUN_ID}.fifo"
# Must match lib/shared.ts.
PROMO_PARAMETER_NAME="/cdkd-integ/cross-stack-secret-import/promo-import-reader"
PROMO_BLOCKED_PARAMETER_NAME="${PROMO_PARAMETER_NAME}-blocked"
PROMO_EXPORT_NAME="CdkdCrossStackPromoQueueArn"
PROMO_OUTPUT="PromoQueueArnOutput"
PROMO_TOKEN="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pqueue::}}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

pass() { echo "    OK: $1"; }

fail() { # fail <message>
  echo "FAIL: $1" >&2
  exit 1
}

diag() { # diag <text>
  if grep -qF "${EXPECTED_PLAINTEXT}" <<<"$1"; then
    echo "      output: <WITHHELD - it carries the resolved secret, which is itself the bug>" >&2
    return 0
  fi
  echo "      output: $1" >&2
}

assert_no_plaintext() { # assert_no_plaintext <what> <text>
  if grep -qF "${EXPECTED_PLAINTEXT}" <<<"$2"; then
    fail "$1 carries the resolved secret plaintext"
  fi
  pass "$1 carries no plaintext"
}

wait_gone() { # wait_gone <attempts> "<leak description>" aws <service> <read-verb> [args...]
  local attempts="$1" desc="$2"
  shift 2
  local i=1
  while [ "${i}" -le "${attempts}" ]; do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 5
    i=$((i + 1))
  done
  fail "${desc}"
}

sweep() {
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ]; then
      # Destroy order is down the chain: a destroy is refused while a downstream stack still
      # imports its export.
      node "${LOCAL_DIST}" state destroy "${CHAIN_CONSUMER}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes >/dev/null 2>&1
      node "${LOCAL_DIST}" state destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes >/dev/null 2>&1
      node "${LOCAL_DIST}" state destroy "${PRODUCER}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes >/dev/null 2>&1
    fi
    # Direct deletes in case state destroy missed them. Force-delete the secret below: a scheduled
    # deletion holds its name and blocks the next run's create.
    aws ssm delete-parameter --name "${PARAMETER_NAME}" --region "${REGION}" >/dev/null 2>&1
    aws ssm delete-parameter --name "${CHAIN_PARAMETER_NAME}" --region "${REGION}" >/dev/null 2>&1
    aws ssm delete-parameter --name "${PROMO_PARAMETER_NAME}" --region "${REGION}" >/dev/null 2>&1
    aws ssm delete-parameter --name "${PROMO_BLOCKED_PARAMETER_NAME}" --region "${REGION}" >/dev/null 2>&1
    # Match by name prefix: a killed earlier run's queue carries another run id.
    for left_queue_url in $(aws sqs list-queues --queue-name-prefix integ-1934q- --region "${REGION}" \
      --query 'QueueUrls[]' --output text 2>/dev/null); do
      case "${left_queue_url}" in
        https://*/integ-1934q-*)
          aws sqs delete-queue --queue-url "${left_queue_url}" --region "${REGION}" >/dev/null 2>&1
          ;;
      esac
    done
    aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
    if [ -n "${BUCKET_7097:-}" ]; then
      CDKD_TEST_7097=1 node "${LOCAL_DIST}" state destroy "${C7097}" --state-bucket "${BUCKET_7097}" \
        --region "${REGION}" --yes >/dev/null 2>&1
      CDKD_TEST_7097=1 node "${LOCAL_DIST}" state destroy "${P7097}" --state-bucket "${BUCKET_7097}" \
        --region "${REGION}" --yes >/dev/null 2>&1
      delete_bucket_7097 "${BUCKET_7097}" >/dev/null 2>&1 || true
    fi
    aws ssm delete-parameter --name "${READER_7097_PARAM:-}" --region "${REGION}" >/dev/null 2>&1
    aws ssm delete-parameter --name "${PIN_7097_PARAM:-}" --region "${REGION}" >/dev/null 2>&1
    aws ssm delete-parameter --name "${LONG_7097_PARAM:-}" --region "${REGION}" >/dev/null 2>&1
    if [ -n "${STATE_BUCKET:-}" ]; then
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CHAIN_CONSUMER}/${REGION}/lock.json" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CONSUMER}/${REGION}/lock.json" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${PRODUCER}/${REGION}/lock.json" >/dev/null 2>&1
      # Noncurrent only: sweep also runs pre-run and on failure, where live state matters. `||
      # true` keeps errexit from aborting.
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PRODUCER_STATE_PREFIX:-}" noncurrent || true
      s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_STATE_PREFIX:-}" noncurrent || true
      s3_purge_prefix_versions "${STATE_BUCKET}" "${CHAIN_STATE_PREFIX:-}" noncurrent || true
      # The exports index is shared across stacks: only ever purge it key-scoped and noncurrent.
      s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY:-}" noncurrent || true
    fi
  )
}

cleanup() {
  local rc=$?
  echo ""
  echo "==> Cleanup (best-effort; errors in this block are tolerated)"
  sweep
  exit "${rc}"
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  fail "STATE_BUCKET env var is required"
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  fail "local binary not built at ${LOCAL_DIST} - run 'vp run build' from the repo root first"
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run sweep + clean-slate check (run id: ${RUN_ID})"
sweep
assert_gone "producer state exists before the run - clean up first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_STATE_KEY}"
assert_gone "consumer state exists before the run - clean up first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"
assert_gone "chain consumer state exists before the run - clean up first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHAIN_STATE_KEY}"
wait_gone 6 "the SSM parameter exists before the run - a stale value could stand in for the imported one" \
  aws ssm get-parameter --name "${PARAMETER_NAME}" --region "${REGION}"
wait_gone 6 "the chained SSM parameter exists before the run - a stale value could stand in for the chained one" \
  aws ssm get-parameter --name "${CHAIN_PARAMETER_NAME}" --region "${REGION}"
wait_gone 6 "the promo SSM parameter exists before the run - a stale value could stand in for the imported one (go-to-k/cdkd#4852)" \
  aws ssm get-parameter --name "${PROMO_PARAMETER_NAME}" --region "${REGION}"
wait_gone 6 "the fixture secret exists before the run" \
  aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"
pass "clean slate"

echo ""
echo "==> Step 1: deploy Producer + Consumer + ChainConsumer"
node "${LOCAL_DIST}" deploy --all --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

echo ""
echo "==> Step 2 (assertion 1 - PREMISE): the exported value is stored REDACTED"
PRODUCER_STATE_JSON=$(node "${LOCAL_DIST}" state show "${PRODUCER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)

STATE_EXPORT_VALUE=$(printf '%s' "${PRODUCER_STATE_JSON}" \
  | jq -r --arg k "${EXPORT_NAME}" '.state.outputs[$k] // empty')
case "${STATE_EXPORT_VALUE}" in
  '{{resolve:secretsmanager:'*)
    pass "producer state.outputs[${EXPORT_NAME}] kept the expression: ${STATE_EXPORT_VALUE}"
    ;;
  '')
    diag "producer output keys: $(printf '%s' "${PRODUCER_STATE_JSON}" | jq -c '.state.outputs | keys')"
    fail "producer state.outputs has no ${EXPORT_NAME} key (the export alias was not written)"
    ;;
  *)
    fail "producer state.outputs[${EXPORT_NAME}] is NOT the {{resolve:...}} expression - the #1899 redaction premise is broken, so nothing below tests the #1934 fix"
    ;;
esac

STATE_OUTPUT_VALUE=$(printf '%s' "${PRODUCER_STATE_JSON}" \
  | jq -r --arg k "${PASSWORD_OUTPUT}" '.state.outputs[$k] // empty')
case "${STATE_OUTPUT_VALUE}" in
  '{{resolve:secretsmanager:'*) pass "producer state.outputs[${PASSWORD_OUTPUT}] kept the expression too" ;;
  *) fail "producer state.outputs[${PASSWORD_OUTPUT}] is NOT the {{resolve:...}} expression" ;;
esac

STATE_ARN_VALUE=$(printf '%s' "${PRODUCER_STATE_JSON}" \
  | jq -r --arg k "${ARN_OUTPUT}" '.state.outputs[$k] // empty')
case "${STATE_ARN_VALUE}" in
  'arn:'*':secretsmanager:'*)
    pass "the non-secret sibling output stayed RESOLVED (redaction is selective, not wholesale)"
    ;;
  *)
    fail "producer state.outputs[${ARN_OUTPUT}] is not a resolved secret ARN (got: ${STATE_ARN_VALUE}) - the premise check above cannot distinguish selective redaction from a resolver that resolved nothing"
    ;;
esac

# Grep only the outputs bag: the template's literal SecretString puts the plaintext in the
# producer's state.resources.
PRODUCER_OUTPUTS=$(printf '%s' "${PRODUCER_STATE_JSON}" | jq -c '.state.outputs')
assert_no_plaintext "the producer's persisted outputs bag" "${PRODUCER_OUTPUTS}"

for cond_key in "${CONDITIONAL_EXPORT_NAME}" "${CONDITIONAL_OUTPUT}"; do
  COND_STORED=$(printf '%s' "${PRODUCER_STATE_JSON}" \
    | jq -r --arg k "${cond_key}" '.state.outputs[$k] // empty')
  if [ "${COND_STORED}" != "${CONDITIONAL_PLAIN_VALUE}" ]; then
    diag "producer output keys: $(printf '%s' "${PRODUCER_STATE_JSON}" | jq -c '.state.outputs | keys')"
    fail "producer state.outputs[${cond_key}] is '${COND_STORED}', expected the untaken-branch literal '${CONDITIONAL_PLAIN_VALUE}' - the issue 2150 arm is INERT: with an expression stored there, scrub's discriminator returns early and step 8 would pass under the broken code too"
  fi
done
pass "the conditional export stored its UNTAKEN branch ('${CONDITIONAL_PLAIN_VALUE}'), so the issue 2150 arm is armed"

STATE_TAKEN_EXPORT_VALUE=$(printf '%s' "${PRODUCER_STATE_JSON}" \
  | jq -r --arg k "${TAKEN_CONDITIONAL_EXPORT_NAME}" '.state.outputs[$k] // empty')
case "${STATE_TAKEN_EXPORT_VALUE}" in
  '{{resolve:secretsmanager:'*)
    pass "producer state.outputs[${TAKEN_CONDITIONAL_EXPORT_NAME}] kept the expression: ${STATE_TAKEN_EXPORT_VALUE}"
    ;;
  *)
    diag "producer output keys: $(printf '%s' "${PRODUCER_STATE_JSON}" | jq -c '.state.outputs | keys')"
    fail "producer state.outputs[${TAKEN_CONDITIONAL_EXPORT_NAME}] is NOT the {{resolve:...}} expression - the issue 2163 arm is INERT: the deploy did not select (or did not redact) the taken secret arm, so step 10b's seed would not be the pre-#1899 shape"
    ;;
esac
STATE_TAKEN_OUTPUT_VALUE=$(printf '%s' "${PRODUCER_STATE_JSON}" \
  | jq -r --arg k "${TAKEN_CONDITIONAL_OUTPUT}" '.state.outputs[$k] // empty')
if [ "${STATE_TAKEN_OUTPUT_VALUE}" != "${STATE_TAKEN_EXPORT_VALUE}" ]; then
  fail "producer state.outputs[${TAKEN_CONDITIONAL_OUTPUT}] (length ${#STATE_TAKEN_OUTPUT_VALUE}) differs from its export alias - the two spellings must carry ONE value or step 10b's per-key seed checks would disagree about the pre-seed shape"
fi
pass "the taken-branch conditional export stored the EXPRESSION under both keys, so the issue 2163 arm is armed"

# Synthesize here: cdkd synthesizes into its own temp dir, so any local cdk.out would be stale or
# absent.
COND_SYNTH_DIR=$(mktemp -d)
CDK_OUTDIR="${COND_SYNTH_DIR}" node bin/app.ts >/dev/null
COND_ARMS_JSON=$(node -e '
const fs = require("fs");
const t = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const arm = (o, i) => t.Outputs?.[o]?.Value?.["Fn::If"]?.[i] ?? null;
process.stdout.write(JSON.stringify({
  untakenTrue: arm(process.argv[2], 1),
  takenTrue: arm(process.argv[3], 1),
  takenFalse: arm(process.argv[3], 2),
}));
' "${COND_SYNTH_DIR}/${PRODUCER}.template.json" "${CONDITIONAL_OUTPUT}" "${TAKEN_CONDITIONAL_OUTPUT}")
rm -rf "${COND_SYNTH_DIR}"
COND_TEMPLATE_VALUE=$(printf '%s' "${COND_ARMS_JSON}" | jq -c '.untakenTrue')
case "${COND_TEMPLATE_VALUE}" in
  '"{{resolve:secretsmanager:'*)
    pass "the conditional export's UNTAKEN arm carries a secret expression, which is what the old literal scan saw"
    ;;
  *)
    fail "the conditional export's Fn::If ifTrue arm is ${COND_TEMPLATE_VALUE}, not a {{resolve:secretsmanager:...}} expression - the issue 2150 arm is INERT: there is nothing for a both-arms scan to have found"
    ;;
esac
TAKEN_TEMPLATE_FALSE=$(printf '%s' "${COND_ARMS_JSON}" | jq -c '.takenFalse')
case "${TAKEN_TEMPLATE_FALSE}" in
  '"{{resolve:secretsmanager:'*)
    pass "the taken export's SELECTED (false) arm carries the secret expression"
    ;;
  *)
    fail "the taken export's Fn::If ifFalse arm is ${TAKEN_TEMPLATE_FALSE}, not a {{resolve:secretsmanager:...}} expression - the issue 2163 arm is INERT: the selected branch declares no expression, so the verdict under test could never be 'declared'"
    ;;
esac
TAKEN_TEMPLATE_TRUE=$(printf '%s' "${COND_ARMS_JSON}" | jq -r '.takenTrue // empty')
if [ "${TAKEN_TEMPLATE_TRUE}" != "${TAKEN_CONDITIONAL_DECOY_VALUE}" ]; then
  fail "the taken export's Fn::If ifTrue arm is not the plain decoy '${TAKEN_CONDITIONAL_DECOY_VALUE}' (got: ${TAKEN_TEMPLATE_TRUE}) - an expression there would let a both-arms scan verdict this export secret-bearing off the WRONG arm, and step 10b would pass without exercising the branch selection"
fi
pass "the taken export's UNTAKEN (true) arm is the plain decoy"

INDEX_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" -)
INDEX_VALUE=$(printf '%s' "${INDEX_BODY}" \
  | jq -r --arg k "${EXPORT_NAME}" '.exports[$k].value // empty')
case "${INDEX_VALUE}" in
  '{{resolve:secretsmanager:'*)
    pass "exports index entry kept the expression: ${INDEX_VALUE}"
    ;;
  '')
    fail "the exports index has no ${EXPORT_NAME} entry - the consumer cannot have resolved through the index path this test is about"
    ;;
  *)
    fail "the exports index entry for ${EXPORT_NAME} is NOT the {{resolve:...}} expression - premise broken"
    ;;
esac
assert_no_plaintext "the exports index" "${INDEX_BODY}"

echo ""
echo "==> Step 3 (assertion 2 - THE FIX): the LIVE resource carries the RESOLVED secret"
LIVE_VALUE=$(aws ssm get-parameter --name "${PARAMETER_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
case "${LIVE_VALUE}" in
  *'{{resolve:'*)
    fail "the live SSM parameter holds a LITERAL dynamic-reference token - the consumer shipped the redacted expression to AWS (issue #1934 NOT fixed)"
    ;;
esac
if [ "${LIVE_VALUE}" != "${EXPECTED_PLAINTEXT}" ]; then
  # Value not printed: it may be a real resolved secret.
  fail "the live SSM parameter does not carry the imported secret's value (expected the run's plaintext, got a value of length ${#LIVE_VALUE})"
fi
pass "the live SSM parameter carries the RESOLVED secret and no {{resolve: token"

QUEUE_URL_LIVE="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" \
  --query QueueUrl --output text)"
case "${QUEUE_URL_LIVE}" in
  https://*"/${QUEUE_NAME}") ;;
  *) fail "premise: the producer's secret-named queue does not exist under the secret's queue value" ;;
esac
PRODUCER_QUEUE_OUTPUT="$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" - \
  | jq -r '.outputs.SecretNamedQueueUrlOutput // empty')"
if [ "${PRODUCER_QUEUE_OUTPUT}" != "${QUEUE_URL_LIVE}" ]; then
  fail "premise: the producer's stored SecretNamedQueueUrlOutput is not the queue URL in plaintext (the copy this step checks would come from elsewhere)"
fi
RECORDED_QUEUES_0="$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - \
  | jq -r '.resources.ImportedQueuePolicy.properties.Queues[0] // empty')"
if [ "${RECORDED_QUEUES_0}" != "${QUEUE_URL_LIVE}" ]; then
  fail "ImportedQueuePolicy's recorded Queues is not the imported queue URL in plaintext (go-to-k/cdkd#4819: the persist scan rewrote the imported copy)"
fi
pass "ImportedQueuePolicy keeps the imported secret-named queue URL as it is (go-to-k/cdkd#4819)"

# Echo the description only through diag: it contains the resolved secret by design.
LIVE_DESCRIPTION=$(aws ssm describe-parameters \
  --parameter-filters "Key=Name,Values=${PARAMETER_NAME}" \
  --region "${REGION}" --query 'Parameters[0].Description' --output text)
case "${LIVE_DESCRIPTION}" in
  *'{{resolve:'*)
    fail "the live parameter description holds a LITERAL dynamic-reference token - a conditional export shipped an unresolved expression to AWS"
    ;;
esac
case "${LIVE_DESCRIPTION}" in
  *"${CONDITIONAL_PLAIN_VALUE}"*)
    pass "the live parameter description carries the conditional export's untaken-branch value, so that cross-stack read really resolved"
    ;;
  *)
    diag "${LIVE_DESCRIPTION}"
    fail "the live parameter description does not carry '${CONDITIONAL_PLAIN_VALUE}' - the issue 2150 cross-stack read did not resolve, so nothing below exercises that verdict"
    ;;
esac
case "${LIVE_DESCRIPTION}" in
  *"${EXPECTED_PLAINTEXT}")
    pass "the live parameter description ends with the taken-branch export's RESOLVED secret, so the issue 2163 read really resolved"
    ;;
  *)
    diag "${LIVE_DESCRIPTION}"
    fail "the live parameter description does not end with the resolved taken-branch value (description length ${#LIVE_DESCRIPTION}) - the issue 2163 cross-stack read did not resolve, so step 10b would refuse (or pass) for an unrelated reason"
    ;;
esac

echo ""
echo "==> Step 4 (assertion 3): the consumer's own state holds the EXPRESSION"
CONSUMER_STATE_JSON=$(node "${LOCAL_DIST}" state show "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)
STATE_PARAM_VALUE=$(printf '%s' "${CONSUMER_STATE_JSON}" \
  | jq -r '[.state.resources
              | to_entries[]
              | select(.value.resourceType=="AWS::SSM::Parameter")
              | .value.properties.Value] | first // empty')
case "${STATE_PARAM_VALUE}" in
  '{{resolve:secretsmanager:'*)
    pass "consumer state properties.Value kept the expression: ${STATE_PARAM_VALUE}"
    ;;
  '')
    fail "could not read the SSM parameter's persisted Value from the consumer's state"
    ;;
  *)
    fail "consumer state properties.Value is NOT the {{resolve:...}} expression - the re-resolved plaintext was persisted"
    ;;
esac

CONSUMER_STATE_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)
# Grep the whole file: observedProperties is read back from AWS and can hold the decrypted value.
assert_no_plaintext "the consumer's persisted state file" "${CONSUMER_STATE_RAW}"

echo ""
echo "==> Step 5 (assertion 4 - CONVERGENCE): a re-deploy is a no-op and diff exits 0"
set +e
DEPLOY2_OUT=$(node "${LOCAL_DIST}" deploy "${CONSUMER}" --exclusively \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
DEPLOY2_RC=$?
set -e
assert_no_plaintext "the second deploy's output" "${DEPLOY2_OUT}"
if [ "${DEPLOY2_RC}" -ne 0 ]; then
  diag "${DEPLOY2_OUT}"
  fail "the second consumer deploy exited ${DEPLOY2_RC} (expected 0)"
fi
if ! grep -q "No changes detected" <<<"${DEPLOY2_OUT}"; then
  if grep -q "${CONSUMER}" <<<"${DEPLOY2_OUT}"; then
    diag "${DEPLOY2_OUT}"
    fail "the second consumer deploy did not report 'No changes detected' - either the consumer re-UPDATEd (perpetual UPDATE) or cdkd's no-change wording drifted and this grep is now blind; 'cdkd diff ${CONSUMER} --json' separates the two"
  fi
  fail "the second consumer deploy printed neither 'No changes detected' nor the stack name - the output was not captured at all"
fi
pass "the second consumer deploy reported no change"

set +e
DIFF_OUT=$(node "${LOCAL_DIST}" diff "${CONSUMER}" -e --fail \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
DIFF_RC=$?
set -e
assert_no_plaintext "'cdkd diff' output" "${DIFF_OUT}"
if [ "${DIFF_RC}" -ne 0 ]; then
  diag "${DIFF_OUT}"
  fail "'cdkd diff --fail' exited ${DIFF_RC} on an unchanged consumer (expected 0) - the imported secret is a perpetual UPDATE"
fi
pass "'cdkd diff --fail' exits 0 on the unchanged consumer"

set +e
DIFF_JSON=$(node "${LOCAL_DIST}" diff "${CONSUMER}" -e --json \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>/dev/null)
DIFF_JSON_RC=$?
set -e
if [ "${DIFF_JSON_RC}" -ne 0 ]; then
  fail "'cdkd diff --json' exited ${DIFF_JSON_RC}"
fi
assert_no_plaintext "'cdkd diff --json' payload" "${DIFF_JSON}"
# Check the stack was parsed first: `add // 0` also answers 0 for an empty payload.
PARSED_STACK=$(printf '%s' "${DIFF_JSON}" \
  | jq -r --arg s "${CONSUMER}" '[.[] | select(.stack == $s) | .stack] | first // empty')
if [ "${PARSED_STACK}" != "${CONSUMER}" ]; then
  diag "${DIFF_JSON}"
  fail "'cdkd diff --json' payload carries no tree for ${CONSUMER} - the payload shape changed and the change count below would be a vacuous zero"
fi
CHANGE_COUNT=$(printf '%s' "${DIFF_JSON}" \
  | jq '[.. | objects | select(has("changes") and has("outputChanges"))
           | (.changes|length) + (.outputChanges|length)] | add // 0')
if [ "${CHANGE_COUNT}" != "0" ]; then
  diag "${DIFF_JSON}"
  fail "'cdkd diff --json' reports ${CHANGE_COUNT} change(s) on the unchanged consumer (expected 0)"
fi
pass "'cdkd diff --json' parsed the ${CONSUMER} tree and reports zero resource + output changes"

# Versions[] only: get-object on a delete marker returns 405. Count rows: --query `length` applies
# per page.
assert_no_plaintext_in_versions() { # <prefix> <description>
  local prefix="$1" desc="$2" rows key vid body scanned=0
  if ! rows="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
      --prefix "${prefix}" --query 'Versions[].[Key,VersionId]' --output text 2>&1)"; then
    fail "${desc}: could not list object versions under s3://${STATE_BUCKET}/${prefix} (${rows}) — an unverified sweep is not a clean one"
  fi
  while IFS=$'\t' read -r key vid || [ -n "${key}" ]; do
    [ -n "${key}" ] || continue
    [ -n "${vid}" ] || continue
    [ "${vid}" != "None" ] || continue
    # `< /dev/null` keeps the loop body from consuming the row stream.
    if ! body="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" \
        --version-id "${vid}" /dev/stdout < /dev/null 2>&1)"; then
      fail "${desc}: could not read s3://${STATE_BUCKET}/${key} version ${vid} (${body}) — undetermined, which certifies nothing"
    fi
    # Here-string, not a pipe: under pipefail, grep -q's early exit can turn a match into a
    # non-match.
    if grep -qF -- "${EXPECTED_PLAINTEXT}" <<< "${body}"; then
      fail "${desc}: s3://${STATE_BUCKET}/${key} version ${vid} STILL carries this run's plaintext"
    fi
    scanned=$((scanned + 1))
  done <<< "${rows}"
  if [ "${scanned}" -eq 0 ]; then
    fail "${desc}: scanned ZERO object versions under s3://${STATE_BUCKET}/${prefix} — the prefix names nothing, so a clean verdict here would be about the wrong key space"
  fi
  pass "${desc}: ${scanned} surviving object version(s) scanned, none carries the plaintext"
}

CONSUMER_EXPRESSION="${STATE_PARAM_VALUE}"

echo ""
count_key_versions_holding() { # <key> <needle>
  local target="$1" needle="$2" rows key vid body n=0 scanned=0
  if ! rows="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
      --prefix "${target}" --query 'Versions[].[Key,VersionId]' --output text 2>&1)"; then
    fail "could not list object versions of s3://${STATE_BUCKET}/${target} (${rows})"
  fi
  while IFS=$'\t' read -r key vid || [ -n "${key}" ]; do
    [ "${key}" = "${target}" ] || continue
    [ -n "${vid}" ] && [ "${vid}" != "None" ] || continue
    if ! body="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" \
        --version-id "${vid}" /dev/stdout < /dev/null 2>&1)"; then
      fail "could not read s3://${STATE_BUCKET}/${key} version ${vid} - undetermined, which certifies nothing"
    fi
    if grep -qF -- "${needle}" <<< "${body}"; then n=$((n + 1)); fi
    scanned=$((scanned + 1))
  done <<< "${rows}"
  if [ "${scanned}" -eq 0 ]; then
    fail "scanned ZERO object versions of s3://${STATE_BUCKET}/${target} - the key names nothing, so a zero count here would be about the wrong key"
  fi
  printf '%s\n' "${n}"
}

echo ""
echo "==> Step 6 (assertion 5 - NEGATIVE CONTROL): scrubbing the PRODUCER neither refuses nor claims a scrub"
set +e
PRODUCER_SCRUB_OUT=$(node "${LOCAL_DIST}" scrub "${PRODUCER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
PRODUCER_SCRUB_RC=$?
set -e
assert_no_plaintext "the producer scrub's output" "${PRODUCER_SCRUB_OUT}"
if [ "${PRODUCER_SCRUB_RC}" -ne 0 ]; then
  diag "${PRODUCER_SCRUB_OUT}"
  fail "'cdkd scrub ${PRODUCER}' exited ${PRODUCER_SCRUB_RC} (expected 0) — the #2133 pre-pass is refusing a stack that performs no cross-stack read"
fi
case "${PRODUCER_SCRUB_OUT}" in
  *'could not resolve the'*)
    diag "${PRODUCER_SCRUB_OUT}"
    fail "'cdkd scrub ${PRODUCER}' reported an unresolvable cross-stack read — the refusal is firing on a stack that has none, so step 8 could not distinguish the fix from a refusal that fires on everything"
    ;;
esac
case "${PRODUCER_SCRUB_OUT}" in
  *'Scrubbed '*)
    diag "${PRODUCER_SCRUB_OUT}"
    fail "'cdkd scrub ${PRODUCER}' claims it rewrote a record — nothing in the producer's state holds a plaintext scrub can identify, so the 'Scrubbed' marker step 8 asserts on would not discriminate"
    ;;
esac
if ! grep -qF "No plaintext secrets found in ${PRODUCER}" <<<"${PRODUCER_SCRUB_OUT}"; then
  if grep -qF "${PRODUCER}" <<<"${PRODUCER_SCRUB_OUT}"; then
    diag "${PRODUCER_SCRUB_OUT}"
    fail "'cdkd scrub ${PRODUCER}' did not report 'No plaintext secrets found in ${PRODUCER}' — either it found something it should not have, or scrub's no-finding wording drifted and this grep is now blind"
  fi
  fail "'cdkd scrub ${PRODUCER}' printed neither the no-finding line nor the stack name — the output was not captured at all"
fi
pass "the producer scrub exits 0, refuses nothing, and rewrites nothing"

echo ""
echo "==> Step 7 (assertion 6 - PREMISE): seed the pre-#1899 shape and prove state HOLDS the plaintext"
# Keep this absence check: it is what makes the post-seed grep prove the seed landed.
PRE_SEED_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)
assert_no_plaintext "the consumer's state immediately before the seed" "${PRE_SEED_RAW}"

SEED_TARGETS=$(printf '%s' "${PRE_SEED_RAW}" \
  | jq --arg expr "${CONSUMER_EXPRESSION}" \
       '[.resources | to_entries[] | select(.value.properties.Value == $expr)] | length')
if [ "${SEED_TARGETS}" != "1" ]; then
  fail "expected exactly ONE consumer record whose properties.Value is the imported expression, found ${SEED_TARGETS} — the seed would be ambiguous or a no-op and every assertion after it would pass vacuously"
fi
SEEDED_RAW=$(printf '%s' "${PRE_SEED_RAW}" \
  | jq --arg expr "${CONSUMER_EXPRESSION}" --arg plain "${EXPECTED_PLAINTEXT}" '
      .resources |= with_entries(
        if .value.properties.Value == $expr
        then .value.properties.Value = $plain
        else . end)')
if ! grep -qF "${EXPECTED_PLAINTEXT}" <<<"${SEEDED_RAW}"; then
  fail "the pre-#1899 seed did not take — no plaintext in the patched document"
fi
printf '%s' "${SEEDED_RAW}" | aws s3 cp - "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}"

SEEDED_STATE_JSON=$(node "${LOCAL_DIST}" state show "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)
SEEDED_PARAM_VALUE=$(printf '%s' "${SEEDED_STATE_JSON}" \
  | jq -r '[.state.resources
              | to_entries[]
              | select(.value.resourceType=="AWS::SSM::Parameter")
              | .value.properties.Value] | first // empty')
if [ "${SEEDED_PARAM_VALUE}" != "${EXPECTED_PLAINTEXT}" ]; then
  # Never print the value: it may be a resolved secret.
  fail "the consumer's persisted properties.Value is not the seeded plaintext (length ${#SEEDED_PARAM_VALUE}) — scrub would have nothing to remove and step 8 would be vacuous"
fi
pass "the consumer's state.json now HOLDS the imported secret's plaintext, as an older cdkd would have left it"

echo ""
echo "==> Step 8 (assertion 7 - THE FIX): 'cdkd scrub' resolves the Fn::ImportValue and REWRITES the record"
set +e
SCRUB_OUT=$(node "${LOCAL_DIST}" scrub "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
SCRUB_RC=$?
set -e
assert_no_plaintext "'cdkd scrub' output" "${SCRUB_OUT}"
if [ "${SCRUB_RC}" -ne 0 ]; then
  diag "${SCRUB_OUT}"
  fail "'cdkd scrub ${CONSUMER}' exited ${SCRUB_RC} (expected 0) — it could not scrub a state file whose imported secret IS resolvable"
fi
# The count must stay 1: one record was seeded, and ImportedQueuePolicy's imported URL must not be
# rewritten.
if ! grep -qF "Scrubbed 1 resource record(s) in ${CONSUMER}" <<<"${SCRUB_OUT}"; then
  diag "${SCRUB_OUT}"
  fail "'cdkd scrub ${CONSUMER}' did not report 'Scrubbed 1 resource record(s)' — the seeded plaintext was never recognised, which is issue #2133 exactly: the Fn::ImportValue never resolved, so scrub had no needle and reported the stack clean"
fi
if ! grep -qF "Done: scrubbed 1 stack(s)." <<<"${SCRUB_OUT}"; then
  diag "${SCRUB_OUT}"
  fail "'cdkd scrub ${CONSUMER}' did not print its 'Done: scrubbed 1 stack(s).' summary — the per-stack line and the summary disagree about whether anything was rewritten"
fi
case "${SCRUB_OUT}" in
  *"No plaintext secrets found in ${CONSUMER}"*)
    diag "${SCRUB_OUT}"
    fail "'cdkd scrub ${CONSUMER}' reported the stack clean over state step 7 proved holds the plaintext — issue #2133's silent success"
    ;;
esac
pass "scrub reported rc=0 and 'Scrubbed 1 resource record(s) in ${CONSUMER}'"

SCRUBBED_STATE_JSON=$(node "${LOCAL_DIST}" state show "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)
SCRUBBED_PARAM_VALUE=$(printf '%s' "${SCRUBBED_STATE_JSON}" \
  | jq -r '[.state.resources
              | to_entries[]
              | select(.value.resourceType=="AWS::SSM::Parameter")
              | .value.properties.Value] | first // empty')
if [ "${SCRUBBED_PARAM_VALUE}" != "${CONSUMER_EXPRESSION}" ]; then
  case "${SCRUBBED_PARAM_VALUE}" in
    '{{resolve:secretsmanager:'*)
      fail "scrub rewrote properties.Value to a DIFFERENT secret expression (${SCRUBBED_PARAM_VALUE}) than the one the deploy stored (${CONSUMER_EXPRESSION})"
      ;;
    *)
      fail "scrub left the consumer's properties.Value as something other than the imported expression (length ${#SCRUBBED_PARAM_VALUE})"
      ;;
  esac
fi
pass "the consumer's properties.Value is back to the expression: ${SCRUBBED_PARAM_VALUE}"

SCRUBBED_STATE_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)
assert_no_plaintext "the consumer's persisted state file after scrub" "${SCRUBBED_STATE_RAW}"

# Noncurrent only: destroy needs the current state. Check scrub's own purge before the fixture
# purges.
STATE_BUCKET_VERSIONING=$(aws s3api get-bucket-versioning --bucket "${STATE_BUCKET}" \
  --query 'Status' --output text) || fail "could not read the state bucket's versioning status"
if [ "${STATE_BUCKET_VERSIONING}" != "Enabled" ]; then
  fail "premise: the state bucket is not versioned (Status=${STATE_BUCKET_VERSIONING}) - scrub's purge is unobservable here"
fi
SEEDED_LEFT=$(count_key_versions_holding "${CONSUMER_STATE_KEY}" "${EXPECTED_PLAINTEXT}") \
  || fail "could not count the versions of ${CONSUMER_STATE_KEY} - see the error above"
case "${SEEDED_LEFT}" in ""|*[!0-9]*) fail "version count for ${CONSUMER_STATE_KEY} is not a number" ;; esac
if [ "${SEEDED_LEFT}" -ne 0 ]; then
  fail "${SEEDED_LEFT} version(s) of ${CONSUMER_STATE_KEY} still carry the seeded plaintext after 'cdkd scrub' - scrub did not purge the history of the record it rewrote (#2624)"
fi
pass "scrub purged every version of ${CONSUMER_STATE_KEY} that carried the seeded plaintext (#2624)"

s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_STATE_PREFIX}" noncurrent || true
assert_no_plaintext_in_versions "${CONSUMER_STATE_PREFIX}" \
  "the consumer's surviving state-object versions after scrub"

echo ""
echo "==> Step 9 (assertion 8 - THE REFUSAL): an UNREADABLE producer makes scrub REFUSE, not report clean"
# Back up in a variable, not a file (it holds the secret), and restore before any assertion.
PRODUCER_STATE_BACKUP=$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" -)
if ! printf '%s' "${PRODUCER_STATE_BACKUP}" \
    | jq -e --arg k "${EXPORT_NAME}" '.outputs | has($k)' > /dev/null; then
  fail "the producer state backup does not carry the ${EXPORT_NAME} output — refusing to delete an object this phase could not restore"
fi
aws s3api delete-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_STATE_KEY}" > /dev/null
set +e
REFUSE_OUT=$(node "${LOCAL_DIST}" scrub "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
REFUSE_RC=$?
set -e
printf '%s' "${PRODUCER_STATE_BACKUP}" | aws s3 cp - "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}"
PRODUCER_STATE_BACKUP=""
RESTORED_EXPORT=$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" - \
  | jq -r --arg k "${EXPORT_NAME}" '.outputs[$k] // empty')
if [ "${RESTORED_EXPORT}" != "${STATE_EXPORT_VALUE}" ]; then
  fail "the producer's state was NOT restored (its ${EXPORT_NAME} output reads back as a value of length ${#RESTORED_EXPORT}) — the teardown below cannot destroy the producer"
fi
pass "the producer's state was restored before any assertion ran"

assert_no_plaintext "'cdkd scrub' refusal output" "${REFUSE_OUT}"
if [ "${REFUSE_RC}" -ne 2 ]; then
  diag "${REFUSE_OUT}"
  fail "'cdkd scrub ${CONSUMER}' exited ${REFUSE_RC} with the producer's state unreadable (expected 2) — a 0 here is issue #2133 exactly: the unresolvable cross-stack read was swallowed and the stack reported clean"
fi
if ! grep -qF "could not resolve the Fn::ImportValue in resource" <<<"${REFUSE_OUT}"; then
  diag "${REFUSE_OUT}"
  fail "'cdkd scrub ${CONSUMER}' exited 2 but never named the unresolvable Fn::ImportValue — the exit code came from somewhere other than the #2133 pre-pass"
fi
if ! grep -qF "1 stack(s) could not be scrubbed: ${CONSUMER}" <<<"${REFUSE_OUT}"; then
  diag "${REFUSE_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused without naming the stack in its summary"
fi
pass "scrub refused with rc=2 and named the unresolvable Fn::ImportValue"

echo ""
echo "==> Step 10 (assertion 9 - THE OTHER REFUSAL): an UNSCRUBBED producer makes scrub REFUSE, not report clean"
# Scrub the consumer alone, never --all: --all scrubs the producer first and heals the seeded
# state.
PRODUCER_STATE_BACKUP=$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" -)
# Seed the Export.Name key, which the import read matches; patching the output name is a silent
# no-op.
PRE_SEED_EXPORT=$(printf '%s' "${PRODUCER_STATE_BACKUP}" \
  | jq -r --arg k "${EXPORT_NAME}" '.outputs[$k] // empty')
if [ "${PRE_SEED_EXPORT}" != "${STATE_EXPORT_VALUE}" ]; then
  fail "the producer's state.outputs[${EXPORT_NAME}] is not the expression step 2 recorded (length ${#PRE_SEED_EXPORT}) — the seed below would not be the pre-#1899 shape and this phase would test nothing"
fi
PRODUCER_SEEDED=$(printf '%s' "${PRODUCER_STATE_BACKUP}" \
  | jq --arg k "${EXPORT_NAME}" --arg plain "${EXPECTED_PLAINTEXT}" '.outputs[$k] = $plain')
printf '%s' "${PRODUCER_SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}"
PRODUCER_SEEDED=""
SEEDED_PRODUCER_EXPORT=$(node "${LOCAL_DIST}" state show "${PRODUCER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json \
  | jq -r --arg k "${EXPORT_NAME}" '.state.outputs[$k] // empty')
if [ "${SEEDED_PRODUCER_EXPORT}" != "${EXPECTED_PLAINTEXT}" ]; then
  # Never print the value: it may be a resolved secret.
  fail "the producer's persisted state.outputs[${EXPORT_NAME}] is not the seeded plaintext (length ${#SEEDED_PRODUCER_EXPORT}) — the read below would return an expression and the refusal under test could not fire"
fi
pass "the producer's state.outputs[${EXPORT_NAME}] now holds the BARE PLAINTEXT, as a pre-#1899 binary left it"

PRE_REFUSE_CONSUMER_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)
set +e
PLAINTEXT_PRODUCER_OUT=$(node "${LOCAL_DIST}" scrub "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
PLAINTEXT_PRODUCER_RC=$?
set -e
printf '%s' "${PRODUCER_STATE_BACKUP}" | aws s3 cp - "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}"
PRODUCER_STATE_BACKUP=""
RESTORED_SEEDED_EXPORT=$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" - \
  | jq -r --arg k "${EXPORT_NAME}" '.outputs[$k] // empty')
if [ "${RESTORED_SEEDED_EXPORT}" != "${STATE_EXPORT_VALUE}" ]; then
  fail "the producer's state was NOT restored (its ${EXPORT_NAME} output reads back as a value of length ${#RESTORED_SEEDED_EXPORT}) — a later phase would inherit the seeded plaintext and the teardown could not destroy the producer"
fi
pass "the producer's state was restored before any assertion ran"

# Noncurrent only: destroy needs the current state. That state holds the plaintext by design, so
# no all-versions plaintext check follows.
s3_purge_key_versions "${STATE_BUCKET}" "${PRODUCER_STATE_KEY}" noncurrent || true

assert_no_plaintext "'cdkd scrub' unscrubbed-producer refusal output" "${PLAINTEXT_PRODUCER_OUT}"
# Require exactly 2, not just non-zero: 1 means `--fail` found plaintext, while 2 means scrub
# refused.
if [ "${PLAINTEXT_PRODUCER_RC}" -ne 2 ]; then
  diag "${PLAINTEXT_PRODUCER_OUT}"
  fail "'cdkd scrub ${CONSUMER}' exited ${PLAINTEXT_PRODUCER_RC} with the producer's export stored as a PLAINTEXT (expected 2) — a 0 here is the #2133 silent success reached one step later: the read returned a bare string, nothing became a needle, and the stack was reported clean"
fi
if ! grep -qF "resolved the Fn::ImportValue in resource" <<<"${PLAINTEXT_PRODUCER_OUT}"; then
  if grep -qF "${CONSUMER}" <<<"${PLAINTEXT_PRODUCER_OUT}"; then
    diag "${PLAINTEXT_PRODUCER_OUT}"
    fail "'cdkd scrub ${CONSUMER}' exited 2 but never said it RESOLVED the Fn::ImportValue — the exit code came from somewhere other than the unscrubbed-producer branch, or that refusal's wording drifted and this grep is now blind"
  fi
  fail "'cdkd scrub ${CONSUMER}' printed neither the refusal wording nor the stack name — the output was not captured at all"
fi
if grep -qF "could not resolve the Fn::ImportValue in resource" <<<"${PLAINTEXT_PRODUCER_OUT}"; then
  diag "${PLAINTEXT_PRODUCER_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused with step 9's UNRESOLVABLE-read message instead — the producer's state is readable here, so this phase would be a duplicate of step 9 rather than a test of the plaintext-producer branch"
fi
if ! grep -qF "to a PLAINTEXT value: the producer stack ${PRODUCER} " <<<"${PLAINTEXT_PRODUCER_OUT}"; then
  diag "${PLAINTEXT_PRODUCER_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused without naming '${PRODUCER}' as the producer holding the plaintext"
fi
if ! grep -qF "declares ${EXPORT_NAME} from a {{resolve:...}} expression" <<<"${PLAINTEXT_PRODUCER_OUT}"; then
  diag "${PLAINTEXT_PRODUCER_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused without the 'declared' verdict for ${EXPORT_NAME} — the producer template match fell back to the widened all-outputs scan, so the refusal came from an over-approximation rather than from this export"
fi
RUN_FLAGS_TAIL="( --(profile|state-bucket|state-prefix) [^ ]+)*"
if ! grep -qE "^Scrub with: cdkd scrub '?${PRODUCER}'?${RUN_FLAGS_TAIL}$" <<<"${PLAINTEXT_PRODUCER_OUT}"; then
  diag "${PLAINTEXT_PRODUCER_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused without a 'Scrub with: cdkd scrub ${PRODUCER}' labelled line"
fi
if ! grep -qF "1 stack(s) could not be scrubbed: ${CONSUMER}" <<<"${PLAINTEXT_PRODUCER_OUT}"; then
  diag "${PLAINTEXT_PRODUCER_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused without naming the stack in its summary"
fi
pass "scrub refused with rc=2, named ${PRODUCER} as the unscrubbed producer, and named the remedy"

# Secondary checks only: any failure that stops early also satisfies them. The exit code and
# refusal wording above prove this branch ran.
case "${PLAINTEXT_PRODUCER_OUT}" in
  *"No plaintext secrets found in ${CONSUMER}"*)
    diag "${PLAINTEXT_PRODUCER_OUT}"
    fail "'cdkd scrub ${CONSUMER}' reported the stack clean while refusing — the summary and the refusal contradict each other"
    ;;
esac
case "${PLAINTEXT_PRODUCER_OUT}" in
  *'Scrubbed '*)
    diag "${PLAINTEXT_PRODUCER_OUT}"
    fail "'cdkd scrub ${CONSUMER}' claims it rewrote a record while refusing — there is no expression to write, which is the whole reason this branch refuses"
    ;;
esac
POST_REFUSE_CONSUMER_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)
if [ "${POST_REFUSE_CONSUMER_RAW}" != "${PRE_REFUSE_CONSUMER_RAW}" ]; then
  # Do not echo the document: a difference may be a secret value.
  fail "the consumer's state.json changed across a REFUSED scrub — the refusal must write nothing, and fabricating a value into an imported secret's leaf is the #1934 break class this branch exists to avoid"
fi
assert_no_plaintext "the consumer's persisted state file after the refusal" "${POST_REFUSE_CONSUMER_RAW}"
PRE_REFUSE_CONSUMER_RAW=""
POST_REFUSE_CONSUMER_RAW=""
pass "the consumer's state.json is byte-identical across the refusal and still carries no plaintext"


echo ""
echo "==> Step 10b (assertion 9b - THE Fn::If TAKEN-BRANCH REFUSAL, issue #2163): a seeded CONDITIONAL export refuses too"
PRODUCER_STATE_BACKUP=$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" -)
for taken_key in "${TAKEN_CONDITIONAL_EXPORT_NAME}" "${TAKEN_CONDITIONAL_OUTPUT}"; do
  PRE_SEED_TAKEN=$(printf '%s' "${PRODUCER_STATE_BACKUP}" \
    | jq -r --arg k "${taken_key}" '.outputs[$k] // empty')
  if [ "${PRE_SEED_TAKEN}" != "${STATE_TAKEN_EXPORT_VALUE}" ]; then
    fail "the producer's state.outputs[${taken_key}] is not the expression step 2 recorded (length ${#PRE_SEED_TAKEN}) — the seed below would not be the pre-#1899 shape and this phase would test nothing"
  fi
done
PRODUCER_SEEDED=$(printf '%s' "${PRODUCER_STATE_BACKUP}" \
  | jq --arg k1 "${TAKEN_CONDITIONAL_EXPORT_NAME}" --arg k2 "${TAKEN_CONDITIONAL_OUTPUT}" \
       --arg plain "${EXPECTED_PLAINTEXT}" '.outputs[$k1] = $plain | .outputs[$k2] = $plain')
printf '%s' "${PRODUCER_SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}"
PRODUCER_SEEDED=""
for taken_key in "${TAKEN_CONDITIONAL_EXPORT_NAME}" "${TAKEN_CONDITIONAL_OUTPUT}"; do
  SEEDED_TAKEN=$(node "${LOCAL_DIST}" state show "${PRODUCER}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json \
    | jq -r --arg k "${taken_key}" '.state.outputs[$k] // empty')
  if [ "${SEEDED_TAKEN}" != "${EXPECTED_PLAINTEXT}" ]; then
    # Never print the value: it may be a resolved secret.
    fail "the producer's persisted state.outputs[${taken_key}] is not the seeded plaintext (length ${#SEEDED_TAKEN}) — the read below would return an expression and the refusal under test could not fire"
  fi
done
pass "the producer's taken-branch conditional export now holds the BARE PLAINTEXT under both keys, as a pre-#1899 binary left it"

TAKEN_PRE_CONSUMER_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)
set +e
TAKEN_REFUSE_OUT=$(node "${LOCAL_DIST}" scrub "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
TAKEN_REFUSE_RC=$?
# Re-run while the seed is still in place: neither a refusal nor an unexpected clean run changes
# state.
TAKEN_DIAG_LINES=$(node "${LOCAL_DIST}" scrub "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose 2>&1 \
  | grep -E "Scrub of ${CONSUMER}:|Resolved Fn::ImportValue")
set -e
if [ -z "${TAKEN_DIAG_LINES}" ]; then
  TAKEN_DIAG_LINES="(no per-arm classification line and no Resolved Fn::ImportValue line was captured from the --verbose re-run)"
fi
printf '%s' "${PRODUCER_STATE_BACKUP}" | aws s3 cp - "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}"
PRODUCER_STATE_BACKUP=""
RESTORED_TAKEN_EXPORT=$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" - \
  | jq -r --arg k "${TAKEN_CONDITIONAL_EXPORT_NAME}" '.outputs[$k] // empty')
if [ "${RESTORED_TAKEN_EXPORT}" != "${STATE_TAKEN_EXPORT_VALUE}" ]; then
  fail "the producer's state was NOT restored (its ${TAKEN_CONDITIONAL_EXPORT_NAME} output reads back as a value of length ${#RESTORED_TAKEN_EXPORT}) — a later phase would inherit the seeded plaintext and the teardown could not destroy the producer"
fi
pass "the producer's state was restored before any assertion ran"

s3_purge_key_versions "${STATE_BUCKET}" "${PRODUCER_STATE_KEY}" noncurrent || true

assert_no_plaintext "'cdkd scrub' taken-branch refusal output" "${TAKEN_REFUSE_OUT}"
if [ "${TAKEN_REFUSE_RC}" -ne 2 ]; then
  diag "${TAKEN_REFUSE_OUT}"
  diag "per-arm classification (from the --verbose re-run): ${TAKEN_DIAG_LINES}"
  fail "'cdkd scrub ${CONSUMER}' exited ${TAKEN_REFUSE_RC} with the taken-branch conditional export seeded to PLAINTEXT (expected 2) — the issue #2163 live divergence: the diag lines above name which arm declined the read"
fi
if ! grep -qF "resolved the Fn::ImportValue in resource" <<<"${TAKEN_REFUSE_OUT}"; then
  if grep -qF "${CONSUMER}" <<<"${TAKEN_REFUSE_OUT}"; then
    diag "${TAKEN_REFUSE_OUT}"
    diag "per-arm classification (from the --verbose re-run): ${TAKEN_DIAG_LINES}"
    fail "'cdkd scrub ${CONSUMER}' exited 2 but never said it RESOLVED the Fn::ImportValue — the exit code came from somewhere other than the unscrubbed-producer branch, or that refusal's wording drifted and this grep is now blind"
  fi
  fail "'cdkd scrub ${CONSUMER}' printed neither the refusal wording nor the stack name — the output was not captured at all"
fi
if grep -qF "could not resolve the Fn::ImportValue in resource" <<<"${TAKEN_REFUSE_OUT}"; then
  diag "${TAKEN_REFUSE_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused with step 9's UNRESOLVABLE-read message instead — the producer's state is readable here, so this phase would be a duplicate of step 9 rather than a test of the taken-branch refusal"
fi
if ! grep -qF "to a PLAINTEXT value: the producer stack ${PRODUCER} " <<<"${TAKEN_REFUSE_OUT}"; then
  diag "${TAKEN_REFUSE_OUT}"
  diag "per-arm classification (from the --verbose re-run): ${TAKEN_DIAG_LINES}"
  fail "'cdkd scrub ${CONSUMER}' refused without naming '${PRODUCER}' as the producer holding the plaintext"
fi
if ! grep -qF "declares ${TAKEN_CONDITIONAL_EXPORT_NAME} from a {{resolve:...}} expression" <<<"${TAKEN_REFUSE_OUT}"; then
  diag "${TAKEN_REFUSE_OUT}"
  diag "per-arm classification (from the --verbose re-run): ${TAKEN_DIAG_LINES}"
  fail "'cdkd scrub ${CONSUMER}' refused without the 'declared' verdict for ${TAKEN_CONDITIONAL_EXPORT_NAME} — either the refusal fired over a different export or the producer template match fell back to the widened all-outputs scan"
fi
if ! grep -qF "at \"Description['Fn::Join']" <<<"${TAKEN_REFUSE_OUT}"; then
  diag "${TAKEN_REFUSE_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused from somewhere other than the Description's Fn::Join — the refusal is not attributable to the taken-branch conditional read this phase seeds for"
fi
if ! grep -qE "^Scrub with: cdkd scrub '?${PRODUCER}'?${RUN_FLAGS_TAIL}$" <<<"${TAKEN_REFUSE_OUT}"; then
  diag "${TAKEN_REFUSE_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused without a 'Scrub with: cdkd scrub ${PRODUCER}' labelled line"
fi
if ! grep -qF "1 stack(s) could not be scrubbed: ${CONSUMER}" <<<"${TAKEN_REFUSE_OUT}"; then
  diag "${TAKEN_REFUSE_OUT}"
  fail "'cdkd scrub ${CONSUMER}' refused without naming the stack in its summary"
fi
pass "scrub refused with rc=2, the 'declared' verdict for ${TAKEN_CONDITIONAL_EXPORT_NAME}, and the refusal came from the Description read"

case "${TAKEN_REFUSE_OUT}" in
  *"No plaintext secrets found in ${CONSUMER}"*)
    diag "${TAKEN_REFUSE_OUT}"
    fail "'cdkd scrub ${CONSUMER}' reported the stack clean while refusing — the summary and the refusal contradict each other"
    ;;
esac
case "${TAKEN_REFUSE_OUT}" in
  *'Scrubbed '*)
    diag "${TAKEN_REFUSE_OUT}"
    fail "'cdkd scrub ${CONSUMER}' claims it rewrote a record while refusing — there is no expression to write, which is the whole reason this branch refuses"
    ;;
esac
TAKEN_POST_CONSUMER_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)
if [ "${TAKEN_POST_CONSUMER_RAW}" != "${TAKEN_PRE_CONSUMER_RAW}" ]; then
  # Do not echo the document: a difference may be a secret value.
  fail "the consumer's state.json changed across a REFUSED scrub — the refusal must write nothing, and fabricating a value into an imported secret's leaf is the #1934 break class this branch exists to avoid"
fi
assert_no_plaintext "the consumer's persisted state file after the taken-branch refusal" "${TAKEN_POST_CONSUMER_RAW}"
TAKEN_PRE_CONSUMER_RAW=""
TAKEN_POST_CONSUMER_RAW=""
pass "the consumer's state.json is byte-identical across the taken-branch refusal and still carries no plaintext"


echo ""
echo "==> Step 11 (assertion 10 - THE RE-EXPORT CHAIN): scrubbing the stack at the END of the chain"
# Scrub the chain consumer alone, never --all, which heals the upstream stacks before it is
# reached.

CHAIN_STATE_JSON=$(node "${LOCAL_DIST}" state show "${CHAIN_CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)
CHAIN_PARAM_VALUE=$(printf '%s' "${CHAIN_STATE_JSON}" \
  | jq -r '[.state.resources
              | to_entries[]
              | select(.value.resourceType=="AWS::SSM::Parameter")
              | .value.properties.Value] | first // empty')
case "${CHAIN_PARAM_VALUE}" in
  '{{resolve:secretsmanager:'*)
    pass "chain consumer state properties.Value kept the expression two hops from the secret: ${CHAIN_PARAM_VALUE}"
    ;;
  '')
    fail "could not read the chained SSM parameter's persisted Value from ${CHAIN_CONSUMER}'s state"
    ;;
  *)
    fail "chain consumer state properties.Value is NOT the {{resolve:...}} expression - the re-resolved plaintext was persisted two hops down the chain"
    ;;
esac
CHAIN_LIVE_VALUE=$(aws ssm get-parameter --name "${CHAIN_PARAMETER_NAME}" \
  --region "${REGION}" --query 'Parameter.Value' --output text)
if [ "${CHAIN_LIVE_VALUE}" != "${EXPECTED_PLAINTEXT}" ]; then
  # Never echo the value: it may be a resolved secret.
  fail "the chained SSM parameter does not hold this run's plaintext (length ${#CHAIN_LIVE_VALUE}) — the re-export chain did not deliver the secret, so nothing below tests the chain"
fi
pass "the chained SSM parameter holds the resolved secret, so the chain delivered it end to end"

MIDDLE_STATE_JSON=$(node "${LOCAL_DIST}" state show "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)
MIDDLE_REEXPORT_VALUE=$(printf '%s' "${MIDDLE_STATE_JSON}" \
  | jq -r --arg k "${REEXPORT_NAME}" '.state.outputs[$k] // empty')
MIDDLE_REEXPORT_BY_NAME=$(printf '%s' "${MIDDLE_STATE_JSON}" \
  | jq -r --arg k "${REEXPORT_OUTPUT}" '.state.outputs[$k] // empty')
case "${MIDDLE_REEXPORT_VALUE}" in
  '{{resolve:secretsmanager:'*)
    pass "the middle stack's state.outputs[${REEXPORT_NAME}] holds the expression: ${MIDDLE_REEXPORT_VALUE}"
    ;;
  '')
    fail "the middle stack's state.outputs carries no ${REEXPORT_NAME} key (keys: $(printf '%s' "${MIDDLE_STATE_JSON}" | jq -c '.state.outputs | keys')) — the re-export never reached state and the chain under test does not exist"
    ;;
  *)
    fail "the middle stack's state.outputs[${REEXPORT_NAME}] is NOT the {{resolve:...}} expression (length ${#MIDDLE_REEXPORT_VALUE}) — the re-exported secret was persisted as a plaintext, which is a #1899 redaction regression rather than the #2146 case"
    ;;
esac
if [ "${MIDDLE_REEXPORT_BY_NAME}" != "${MIDDLE_REEXPORT_VALUE}" ]; then
  fail "the middle stack's state.outputs[${REEXPORT_OUTPUT}] and [${REEXPORT_NAME}] disagree — the export alias no longer mirrors the output, so the seed below would patch a key the read does not match"
fi

PRE_SEED_CHAIN_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CHAIN_STATE_KEY}" -)
assert_no_plaintext "the chain consumer's state immediately before the seed" "${PRE_SEED_CHAIN_RAW}"
CHAIN_SEED_TARGETS=$(printf '%s' "${PRE_SEED_CHAIN_RAW}" \
  | jq --arg expr "${CHAIN_PARAM_VALUE}" \
       '[.resources | to_entries[] | select(.value.properties.Value == $expr)] | length')
if [ "${CHAIN_SEED_TARGETS}" != "1" ]; then
  fail "expected exactly ONE chain consumer record whose properties.Value is the imported expression, found ${CHAIN_SEED_TARGETS} — the seed would be ambiguous or a no-op and every assertion after it would pass vacuously"
fi
CHAIN_SEEDED_RAW=$(printf '%s' "${PRE_SEED_CHAIN_RAW}" \
  | jq --arg expr "${CHAIN_PARAM_VALUE}" --arg plain "${EXPECTED_PLAINTEXT}" '
      .resources |= with_entries(
        if .value.properties.Value == $expr
        then .value.properties.Value = $plain
        else . end)')
if ! grep -qF "${EXPECTED_PLAINTEXT}" <<<"${CHAIN_SEEDED_RAW}"; then
  fail "the pre-#1899 seed did not take on the chain consumer — no plaintext in the patched document"
fi
printf '%s' "${CHAIN_SEEDED_RAW}" | aws s3 cp - "s3://${STATE_BUCKET}/${CHAIN_STATE_KEY}"
CHAIN_SEEDED_RAW=""
PRE_SEED_CHAIN_RAW=""
SEEDED_CHAIN_VALUE=$(node "${LOCAL_DIST}" state show "${CHAIN_CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json \
  | jq -r '[.state.resources
              | to_entries[]
              | select(.value.resourceType=="AWS::SSM::Parameter")
              | .value.properties.Value] | first // empty')
if [ "${SEEDED_CHAIN_VALUE}" != "${EXPECTED_PLAINTEXT}" ]; then
  fail "the chain consumer's persisted properties.Value is not the seeded plaintext (length ${#SEEDED_CHAIN_VALUE}) — scrub would have nothing to remove and 11a would be vacuous"
fi
pass "the chain consumer's state.json now HOLDS the imported secret's plaintext, as an older cdkd would have left it"

set +e
CHAIN_SCRUB_OUT=$(node "${LOCAL_DIST}" scrub "${CHAIN_CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
CHAIN_SCRUB_RC=$?
set -e
assert_no_plaintext "'cdkd scrub ${CHAIN_CONSUMER}' output" "${CHAIN_SCRUB_OUT}"
if [ "${CHAIN_SCRUB_RC}" -ne 0 ]; then
  diag "${CHAIN_SCRUB_OUT}"
  fail "'cdkd scrub ${CHAIN_CONSUMER}' exited ${CHAIN_SCRUB_RC} (expected 0) — every stack in the chain is healthy here, so a refusal means the chain walk refuses on a re-export it should have cleared"
fi
if ! grep -qF "Scrubbed 1 resource record(s) in ${CHAIN_CONSUMER}" <<<"${CHAIN_SCRUB_OUT}"; then
  diag "${CHAIN_SCRUB_OUT}"
  fail "'cdkd scrub ${CHAIN_CONSUMER}' did not report 'Scrubbed 1 resource record(s)' — the seeded plaintext two hops from the secret was never recognised"
fi
case "${CHAIN_SCRUB_OUT}" in
  *"No plaintext secrets found in ${CHAIN_CONSUMER}"*)
    diag "${CHAIN_SCRUB_OUT}"
    fail "'cdkd scrub ${CHAIN_CONSUMER}' reported the stack clean over state this phase proved holds the plaintext"
    ;;
esac
RESCRUBBED_CHAIN_VALUE=$(node "${LOCAL_DIST}" state show "${CHAIN_CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json \
  | jq -r '[.state.resources
              | to_entries[]
              | select(.value.resourceType=="AWS::SSM::Parameter")
              | .value.properties.Value] | first // empty')
if [ "${RESCRUBBED_CHAIN_VALUE}" != "${CHAIN_PARAM_VALUE}" ]; then
  fail "scrub left the chain consumer's properties.Value as something other than the imported expression (length ${#RESCRUBBED_CHAIN_VALUE})"
fi
# Assign first: under errexit, a failed `$(...)` in argument position does not abort.
SCRUBBED_CHAIN_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CHAIN_STATE_KEY}" -)
assert_no_plaintext "the chain consumer's persisted state file after scrub" "${SCRUBBED_CHAIN_RAW}"
SCRUBBED_CHAIN_RAW=""
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHAIN_STATE_PREFIX}" noncurrent || true
assert_no_plaintext_in_versions "${CHAIN_STATE_PREFIX}" \
  "the chain consumer's surviving state-object versions after scrub"
pass "11a: scrub resolved the RE-EXPORTED secret and rewrote the record it was seeded into"

CONSUMER_STATE_BACKUP=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)
PRE_SEED_REEXPORT=$(printf '%s' "${CONSUMER_STATE_BACKUP}" \
  | jq -r --arg k "${REEXPORT_NAME}" '.outputs[$k] // empty')
if [ "${PRE_SEED_REEXPORT}" != "${MIDDLE_REEXPORT_VALUE}" ]; then
  fail "the middle stack's state.outputs[${REEXPORT_NAME}] is not the expression read a moment ago (length ${#PRE_SEED_REEXPORT}) — the seed below would not be the pre-#1899 shape and this phase would test nothing"
fi
MIDDLE_SEEDED=$(printf '%s' "${CONSUMER_STATE_BACKUP}" \
  | jq --arg k "${REEXPORT_NAME}" --arg plain "${EXPECTED_PLAINTEXT}" '.outputs[$k] = $plain')
printf '%s' "${MIDDLE_SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}"
MIDDLE_SEEDED=""
SEEDED_MIDDLE_REEXPORT=$(node "${LOCAL_DIST}" state show "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json \
  | jq -r --arg k "${REEXPORT_NAME}" '.state.outputs[$k] // empty')
if [ "${SEEDED_MIDDLE_REEXPORT}" != "${EXPECTED_PLAINTEXT}" ]; then
  fail "the middle stack's persisted state.outputs[${REEXPORT_NAME}] is not the seeded plaintext (length ${#SEEDED_MIDDLE_REEXPORT}) — the read below would return an expression and the refusal under test could not fire"
fi
pass "the middle stack's re-exported output now holds the BARE PLAINTEXT, as a pre-#1899 binary left it"

PRE_REFUSE_CHAIN_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CHAIN_STATE_KEY}" -)
set +e
CHAIN_REFUSE_OUT=$(node "${LOCAL_DIST}" scrub "${CHAIN_CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
CHAIN_REFUSE_RC=$?
set -e
printf '%s' "${CONSUMER_STATE_BACKUP}" | aws s3 cp - "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}"
CONSUMER_STATE_BACKUP=""
RESTORED_REEXPORT=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - \
  | jq -r --arg k "${REEXPORT_NAME}" '.outputs[$k] // empty')
if [ "${RESTORED_REEXPORT}" != "${MIDDLE_REEXPORT_VALUE}" ]; then
  fail "the middle stack's state was NOT restored (its ${REEXPORT_NAME} output reads back as a value of length ${#RESTORED_REEXPORT}) — a later phase would inherit the seeded plaintext and the teardown could not destroy the stack"
fi
pass "the middle stack's state was restored before any assertion ran"
s3_purge_key_versions "${STATE_BUCKET}" "${CONSUMER_STATE_KEY}" noncurrent || true

assert_no_plaintext "'cdkd scrub ${CHAIN_CONSUMER}' re-export refusal output" "${CHAIN_REFUSE_OUT}"
if [ "${CHAIN_REFUSE_RC}" -ne 2 ]; then
  diag "${CHAIN_REFUSE_OUT}"
  fail "'cdkd scrub ${CHAIN_CONSUMER}' exited ${CHAIN_REFUSE_RC} with the RE-EXPORTED value stored as a PLAINTEXT (expected 2) — this is issue #2146: the producer-plaintext gate asked only the middle stack's template, which declares no {{resolve:, so the stack was reported clean over surviving plaintext"
fi
if ! grep -qF "resolved the Fn::ImportValue in resource" <<<"${CHAIN_REFUSE_OUT}"; then
  if grep -qF "${CHAIN_CONSUMER}" <<<"${CHAIN_REFUSE_OUT}"; then
    diag "${CHAIN_REFUSE_OUT}"
    fail "'cdkd scrub ${CHAIN_CONSUMER}' exited 2 but never said it RESOLVED the Fn::ImportValue — the exit code came from somewhere other than the plaintext-producer branch, or that refusal's wording drifted and this grep is now blind"
  fi
  fail "'cdkd scrub ${CHAIN_CONSUMER}' printed neither the refusal wording nor the stack name — the output was not captured at all"
fi
if grep -qF "could not resolve the Fn::ImportValue in resource" <<<"${CHAIN_REFUSE_OUT}"; then
  diag "${CHAIN_REFUSE_OUT}"
  fail "'cdkd scrub ${CHAIN_CONSUMER}' refused with the UNRESOLVABLE-read message — the middle stack's state is readable here, so the chain broke rather than the gate following it"
fi
if ! grep -qF "to a PLAINTEXT value: the producer stack ${CONSUMER} " <<<"${CHAIN_REFUSE_OUT}"; then
  diag "${CHAIN_REFUSE_OUT}"
  fail "'cdkd scrub ${CHAIN_CONSUMER}' refused without naming '${CONSUMER}' as the producer holding the plaintext"
fi
if ! grep -qF "by RE-EXPORTING a value that ${PRODUCER} declares from a {{resolve:...}} expression" <<<"${CHAIN_REFUSE_OUT}"; then
  diag "${CHAIN_REFUSE_OUT}"
  fail "'cdkd scrub ${CHAIN_CONSUMER}' refused without saying the evidence came through a RE-EXPORT naming '${PRODUCER}' — the verdict did not follow the chain, so this refusal fired for some other reason"
fi
if grep -qF "declares ${REEXPORT_NAME} from a {{resolve:...}} expression" <<<"${CHAIN_REFUSE_OUT}"; then
  diag "${CHAIN_REFUSE_OUT}"
  fail "'cdkd scrub ${CHAIN_CONSUMER}' refused with the DIRECT-import 'declared' verdict — the middle stack's template now carries a literal expression, so this phase is a duplicate of step 10 rather than a test of the chain"
fi
CHAIN_HEAD_LINE="$(printf '%s\n' "${CHAIN_REFUSE_OUT}" | grep -nE "^Scrub with: cdkd scrub '?${PRODUCER}'?${RUN_FLAGS_TAIL}$" | head -1 | cut -d: -f1)"
CHAIN_NEXT_LINE="$(printf '%s\n' "${CHAIN_REFUSE_OUT}" | grep -nE "^Scrub with: cdkd scrub '?${CONSUMER}'?${RUN_FLAGS_TAIL}$" | head -1 | cut -d: -f1)"
if [ -z "${CHAIN_HEAD_LINE}" ] || [ -z "${CHAIN_NEXT_LINE}" ] ||
  [ "${CHAIN_HEAD_LINE}" -ge "${CHAIN_NEXT_LINE}" ]; then
  diag "${CHAIN_REFUSE_OUT}"
  fail "'cdkd scrub ${CHAIN_CONSUMER}' refused without prescribing the chain in scrub order: expected a 'Scrub with: cdkd scrub ${PRODUCER}' line ABOVE a 'Scrub with: cdkd scrub ${CONSUMER}' line (got head=${CHAIN_HEAD_LINE:-none} next=${CHAIN_NEXT_LINE:-none})"
fi
if ! grep -qF "1 stack(s) could not be scrubbed: ${CHAIN_CONSUMER}" <<<"${CHAIN_REFUSE_OUT}"; then
  diag "${CHAIN_REFUSE_OUT}"
  fail "'cdkd scrub ${CHAIN_CONSUMER}' refused without naming the stack in its summary"
fi
pass "11b: scrub refused with rc=2, followed the re-export to ${PRODUCER}, and prescribed the chain in scrub order"

case "${CHAIN_REFUSE_OUT}" in
  *"No plaintext secrets found in ${CHAIN_CONSUMER}"*)
    diag "${CHAIN_REFUSE_OUT}"
    fail "'cdkd scrub ${CHAIN_CONSUMER}' reported the stack clean while refusing — the summary and the refusal contradict each other"
    ;;
esac
case "${CHAIN_REFUSE_OUT}" in
  *'Scrubbed '*)
    diag "${CHAIN_REFUSE_OUT}"
    fail "'cdkd scrub ${CHAIN_CONSUMER}' claims it rewrote a record while refusing — there is no expression to write, which is the whole reason this branch refuses"
    ;;
esac
POST_REFUSE_CHAIN_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${CHAIN_STATE_KEY}" -)
if [ "${POST_REFUSE_CHAIN_RAW}" != "${PRE_REFUSE_CHAIN_RAW}" ]; then
  fail "the chain consumer's state.json changed across a REFUSED scrub — the refusal must write nothing, and fabricating a value into an imported secret's leaf is the #1934 break class this branch exists to avoid"
fi
assert_no_plaintext "the chain consumer's persisted state file after the refusal" "${POST_REFUSE_CHAIN_RAW}"
PRE_REFUSE_CHAIN_RAW=""
POST_REFUSE_CHAIN_RAW=""
pass "the chain consumer's state.json is byte-identical across the refusal and still carries no plaintext"

echo ""
echo "==> Step 11c (assertion 10c - THE EXPORTS INDEX, issue #2667): scrub converges an entry it owns"
# Seed sentinels, never the secret: the index is shared and nothing restores it if this step
# aborts.
INDEX_SEED_OWNED="cdkd-2667-legacy-${RUN_ID}"
INDEX_SEED_FOREIGN="cdkd-2667-foreign-${RUN_ID}"

PRODUCER_STATE_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" -)
PRODUCER_EXPORT_STATE_VALUE=$(printf '%s' "${PRODUCER_STATE_RAW}" \
  | jq -r --arg k "${EXPORT_NAME}" '.outputs[$k] // empty')
case "${PRODUCER_EXPORT_STATE_VALUE}" in
  '{{resolve:secretsmanager:'*) : ;;
  *)
    fail "the producer's state.outputs[${EXPORT_NAME}] is not a {{resolve:secretsmanager:...}} expression - the convergence rule requires a state value carrying {{resolve:, so with anything else here the arm would exercise the SKIP branch and pass vacuously"
    ;;
esac
# Blank it: the document still holds the run's plaintext.
PRODUCER_STATE_RAW=""
pass "premise: the producer's state.outputs[${EXPORT_NAME}] holds the expression the repair converges to"

INDEX_PRE_SEED_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" -)
OWNED_PRODUCER=$(printf '%s' "${INDEX_PRE_SEED_RAW}" \
  | jq -r --arg k "${EXPORT_NAME}" '.exports[$k].producerStack // empty')
FOREIGN_PRODUCER=$(printf '%s' "${INDEX_PRE_SEED_RAW}" \
  | jq -r --arg k "${REEXPORT_NAME}" '.exports[$k].producerStack // empty')
if [ "${OWNED_PRODUCER}" != "${PRODUCER}" ]; then
  fail "the exports index entry ${EXPORT_NAME} names producerStack '${OWNED_PRODUCER}', not '${PRODUCER}' - the arm would seed a key this scrub does not own and its convergence assertion could never pass"
fi
if [ "${FOREIGN_PRODUCER}" != "${CONSUMER}" ]; then
  fail "the exports index entry ${REEXPORT_NAME} names producerStack '${FOREIGN_PRODUCER}', not '${CONSUMER}' - the NEGATIVE CONTROL below needs an entry this scrub does NOT own, and without one 'left untouched' would be satisfied by a repair that touches nothing at all"
fi
REEXPORT_PRE_SEED_VALUE=$(printf '%s' "${INDEX_PRE_SEED_RAW}" \
  | jq -r --arg k "${REEXPORT_NAME}" '.exports[$k].value // empty')
INDEX_PRE_SEED_KEYS=$(printf '%s' "${INDEX_PRE_SEED_RAW}" \
  | jq -r '(.exports // {}) | keys | sort | join(",")')
pass "premise: ${EXPORT_NAME} is owned by ${PRODUCER} and ${REEXPORT_NAME} by ${CONSUMER}"

INDEX_SEEDED_RAW=$(printf '%s' "${INDEX_PRE_SEED_RAW}" \
  | jq --arg o "${EXPORT_NAME}" --arg f "${REEXPORT_NAME}" \
       --arg ov "${INDEX_SEED_OWNED}" --arg fv "${INDEX_SEED_FOREIGN}" \
       '.exports[$o].value = $ov | .exports[$f].value = $fv')
printf '%s' "${INDEX_SEEDED_RAW}" | aws s3 cp - "s3://${STATE_BUCKET}/${INDEX_KEY}"
INDEX_AFTER_SEED_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" -)
SEEDED_OWNED=$(printf '%s' "${INDEX_AFTER_SEED_RAW}" \
  | jq -r --arg k "${EXPORT_NAME}" '.exports[$k].value // empty')
SEEDED_FOREIGN=$(printf '%s' "${INDEX_AFTER_SEED_RAW}" \
  | jq -r --arg k "${REEXPORT_NAME}" '.exports[$k].value // empty')
if [ "${SEEDED_OWNED}" != "${INDEX_SEED_OWNED}" ] || [ "${SEEDED_FOREIGN}" != "${INDEX_SEED_FOREIGN}" ]; then
  fail "the exports index seed did not land (owned='${SEEDED_OWNED}', foreign='${SEEDED_FOREIGN}') - every assertion below would run against an already-converged object"
fi
pass "seeded ${EXPORT_NAME} and ${REEXPORT_NAME} to distinct sentinels"

set +e
INDEX_DRYRUN_OUT=$(node "${LOCAL_DIST}" scrub "${PRODUCER}" --dry-run --fail \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
INDEX_DRYRUN_RC=$?
set -e
assert_no_plaintext "the index dry-run scrub's output" "${INDEX_DRYRUN_OUT}"
if ! grep -qF "Would converge exports index entry ${EXPORT_NAME} (" <<<"${INDEX_DRYRUN_OUT}"; then
  if grep -qF "${PRODUCER}" <<<"${INDEX_DRYRUN_OUT}"; then
    diag "${INDEX_DRYRUN_OUT}"
    fail "'cdkd scrub ${PRODUCER} --dry-run' did not report 'Would converge exports index entry ${EXPORT_NAME}' - the audit half never examined the index, or its wording drifted and this grep is now blind"
  fi
  fail "'cdkd scrub ${PRODUCER} --dry-run' printed neither the convergence line nor the stack name - the output was not captured at all"
fi
if [ "${INDEX_DRYRUN_RC}" -eq 0 ]; then
  diag "${INDEX_DRYRUN_OUT}"
  fail "'cdkd scrub ${PRODUCER} --dry-run --fail' exited 0 while reporting an index divergence - the documented CI gate is green over it"
fi
INDEX_AFTER_DRYRUN_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" -)
if [ "${INDEX_AFTER_DRYRUN_RAW}" != "${INDEX_AFTER_SEED_RAW}" ]; then
  fail "the exports index object changed across a --dry-run scrub - the command is documented to write nothing under that flag"
fi
pass "11c-i: --dry-run reported the divergence, exited ${INDEX_DRYRUN_RC}, and left the object byte-identical"

set +e
INDEX_SCRUB_OUT=$(node "${LOCAL_DIST}" scrub "${PRODUCER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
INDEX_SCRUB_RC=$?
set -e
assert_no_plaintext "the index repair scrub's output" "${INDEX_SCRUB_OUT}"
if [ "${INDEX_SCRUB_RC}" -ne 0 ]; then
  diag "${INDEX_SCRUB_OUT}"
  fail "'cdkd scrub ${PRODUCER}' exited ${INDEX_SCRUB_RC} (expected 0) while repairing the exports index"
fi
if ! grep -qF "Converged exports index entry ${EXPORT_NAME} (" <<<"${INDEX_SCRUB_OUT}"; then
  diag "${INDEX_SCRUB_OUT}"
  fail "'cdkd scrub ${PRODUCER}' did not report converging ${EXPORT_NAME}"
fi
INDEX_AFTER_SCRUB_RAW=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" -)
REPAIRED_OWNED=$(printf '%s' "${INDEX_AFTER_SCRUB_RAW}" \
  | jq -r --arg k "${EXPORT_NAME}" '.exports[$k].value // empty')
if [ "${REPAIRED_OWNED}" != "${PRODUCER_EXPORT_STATE_VALUE}" ]; then
  fail "the exports index entry ${EXPORT_NAME} is not the producer's state.outputs value after the repair (length ${#REPAIRED_OWNED}) - the value written is not the one a redeploy would write"
fi
UNTOUCHED_FOREIGN=$(printf '%s' "${INDEX_AFTER_SCRUB_RAW}" \
  | jq -r --arg k "${REEXPORT_NAME}" '.exports[$k].value // empty')
if [ "${UNTOUCHED_FOREIGN}" != "${INDEX_SEED_FOREIGN}" ]; then
  fail "the exports index entry ${REEXPORT_NAME} changed - it is published by ${CONSUMER}, which this scrub did not target, so ownership was decided by something other than the entry's producerStack"
fi
INDEX_AFTER_SCRUB_KEYS=$(printf '%s' "${INDEX_AFTER_SCRUB_RAW}" \
  | jq -r '(.exports // {}) | keys | sort | join(",")')
if [ "${INDEX_AFTER_SCRUB_KEYS}" != "${INDEX_PRE_SEED_KEYS}" ]; then
  fail "the exports index MEMBERSHIP changed across the repair (was '${INDEX_PRE_SEED_KEYS}', now '${INDEX_AFTER_SCRUB_KEYS}') - the repair rewrites values only"
fi
assert_no_plaintext "the exports index after the repair" "${INDEX_AFTER_SCRUB_RAW}"
pass "11c-ii: the owned entry converged, the foreign entry is untouched, and membership is unchanged"

INDEX_SEED_LEFT=$(count_key_versions_holding "${INDEX_KEY}" "${INDEX_SEED_OWNED}") \
  || fail "could not count the versions of ${INDEX_KEY} - see the error above"
case "${INDEX_SEED_LEFT}" in ""|*[!0-9]*) fail "version count for ${INDEX_KEY} is not a number" ;; esac
if [ "${INDEX_SEED_LEFT}" -ne 0 ]; then
  fail "${INDEX_SEED_LEFT} version(s) of ${INDEX_KEY} still carry the seeded legacy value after the repair - scrub did not purge the exports index's history (#2624)"
fi
if ! grep -qF "the index's earlier versions were purged, unless a warning above says otherwise" <<<"${INDEX_SCRUB_OUT}"; then
  diag "${INDEX_SCRUB_OUT}"
  fail "'cdkd scrub ${PRODUCER}' did not claim the exports index purge after converging ${EXPORT_NAME}"
fi
pass "11c-ii(b): no version of the exports index still carries the seeded legacy value (#2624)"

set +e
INDEX_RERUN_OUT=$(node "${LOCAL_DIST}" scrub "${PRODUCER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
INDEX_RERUN_RC=$?
set -e
assert_no_plaintext "the index re-run scrub's output" "${INDEX_RERUN_OUT}"
if [ "${INDEX_RERUN_RC}" -ne 0 ]; then
  diag "${INDEX_RERUN_OUT}"
  fail "the second 'cdkd scrub ${PRODUCER}' exited ${INDEX_RERUN_RC} (expected 0)"
fi
if grep -qF "Converged exports index entry ${EXPORT_NAME} (" <<<"${INDEX_RERUN_OUT}"; then
  diag "${INDEX_RERUN_OUT}"
  fail "the second 'cdkd scrub ${PRODUCER}' converged ${EXPORT_NAME} again - the repair is not idempotent, so a re-run after a partial apply cannot be scoped to the remainder"
fi
if ! grep -qF "${PRODUCER}" <<<"${INDEX_RERUN_OUT}"; then
  fail "the second 'cdkd scrub ${PRODUCER}' printed no output naming the stack - the absence assertion above was satisfied by an uncaptured run"
fi
pass "11c-iii: the second run converged nothing and exited 0"

INDEX_RESTORED_RAW=$(printf '%s' "${INDEX_AFTER_SCRUB_RAW}" \
  | jq --arg f "${REEXPORT_NAME}" --arg fv "${REEXPORT_PRE_SEED_VALUE}" \
       '.exports[$f].value = $fv')
printf '%s' "${INDEX_RESTORED_RAW}" | aws s3 cp - "s3://${STATE_BUCKET}/${INDEX_KEY}"
INDEX_PRE_SEED_RAW=""
INDEX_SEEDED_RAW=""
INDEX_AFTER_SEED_RAW=""
INDEX_AFTER_DRYRUN_RAW=""
INDEX_AFTER_SCRUB_RAW=""
INDEX_RESTORED_RAW=""
pass "11c: ${REEXPORT_NAME} restored to the value its own deploy wrote"

# Flags stay set once added: dropping one from a later deploy would DELETE its resources.
CSSI_ENV=(CSSI_PROMO=true)
cssi_put_secret() { # usage: cssi_put_secret <pqueue value>: a new secret version, password and queue unchanged
  local secret_file
  secret_file="$(mktemp -t cross-stack-secret-import-secret.XXXXXX)"
  # From a file, not argv, so the secret never shows in the process list.
  printf '{"password":"%s","queue":"%s","pqueue":"%s"}' "${EXPECTED_PLAINTEXT}" "${QUEUE_NAME}" "$1" > "${secret_file}"
  if ! aws secretsmanager put-secret-value --secret-id "${SECRET_NAME}" --region "${REGION}" \
    --secret-string "file://${secret_file}" >/dev/null; then
    rm -f "${secret_file}"
    fail "could not put a new version of ${SECRET_NAME}"
  fi
  rm -f "${secret_file}"
}
cssi_run() { # usage: cssi_run <which> <stack...>: deploys exactly the named stacks in ONE run -> CSSI_OUT, CSSI_RC (any exit code)
  local which="$1"
  shift
  set +e
  CSSI_OUT=$(env "${CSSI_ENV[@]}" node "${LOCAL_DIST}" deploy "$@" --exclusively \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
  CSSI_RC=$?
  set -e
  assert_no_plaintext "the ${which} deploy's output" "${CSSI_OUT}"
}
cssi_deploy() { # usage: cssi_deploy <stack> <which>: deploys the stack ALONE -> CSSI_OUT; fails on a non-zero exit
  cssi_run "$2" "$1"
  if [ "${CSSI_RC}" -ne 0 ]; then
    diag "${CSSI_OUT}"
    fail "the $2 deploy exited ${CSSI_RC} (expected 0)"
  fi
}
cssi_out_has() { # usage: cssi_out_has <logical id> <(type)> <verb> -> 0 when one CSSI_OUT line holds all three
  # Separate index() checks: colour codes sit between the fields.
  awk -v a="$1" -v b="$2" -v c="$3" 'index($0, a) && index($0, b) && index($0, c) { found = 1 } END { exit !found }' \
    <<< "${CSSI_OUT}"
}
cssi_capture() { # usage: cssi_capture <VAR> <what> <command...>: a failed or EMPTY read fails the run naming it
  # errexit does not reach reads inside `[ "$(...)" ]` or `jq --argjson`, so capture them first.
  local var="$1" what="$2" out
  shift 2
  if ! out="$("$@")" || [ -z "${out}" ]; then
    fail "could not read ${what} (the read failed or returned nothing)"
  fi
  printf -v "${var}" '%s' "${out}"
}
cssi_assert_not_sent() { # usage: cssi_assert_not_sent <which> <fail text>: CSSI_OUT neither updates nor sends PromoImportReader
  # Here-strings, not pipes: grep -q's early exit plus pipefail can turn a match into "no match".
  if ! grep -qF -- "${CONSUMER}" <<< "${CSSI_OUT}"; then
    fail "the $1 deploy's output does not name ${CONSUMER} - the output was not captured, so the absences would be vacuous"
  fi
  if cssi_out_has "PromoImportReader" "(AWS::SSM::Parameter)" "updated" \
    || grep -qF -- "PromoImportReader is sent: " <<< "${CSSI_OUT}"; then
    diag "${CSSI_OUT}"
    fail "$2"
  fi
}
cssi_assert_none_sent() { # usage: cssi_assert_none_sent <stack> <which> [allowed logical id...]
  local stack="$1" which="$2" sent id allowed ok
  shift 2
  if ! grep -qF -- "${stack}" <<< "${CSSI_OUT}"; then
    fail "the ${which} deploy's output does not name ${stack} - the output was not captured, so the absence below would be vacuous"
  fi
  sent="$(awk '{ i = index($0, " is sent: "); if (i) { n = split(substr($0, 1, i - 1), w, /[ \t]+/); print w[n] } }' <<< "${CSSI_OUT}")" \
    || fail "could not scan the ${which} deploy's output for 'is sent:' lines"
  for id in ${sent}; do
    ok=0
    for allowed in "$@"; do
      if [ "${id}" = "${allowed}" ]; then ok=1; fi
    done
    if [ "${ok}" != "1" ]; then
      diag "${CSSI_OUT}"
      fail "${id} was sent after a rotation of another key (go-to-k/cdkd#4852 rotation-alone parity): the ${which} deploy"
    fi
  done
}
cssi_queue_arn() { # usage: cssi_queue_arn <queue name> (a strict capture: a failed read aborts)
  local url
  url="$(aws sqs get-queue-url --queue-name "$1" --region "${REGION}" --query QueueUrl --output text)" || return 1
  aws sqs get-queue-attributes --queue-url "${url}" --region "${REGION}" \
    --attribute-names QueueArn --query 'Attributes.QueueArn' --output text
}
cssi_reader_value() { # (a strict capture)
  aws ssm get-parameter --name "${PROMO_PARAMETER_NAME}" --region "${REGION}" --query 'Parameter.Value' --output text
}
cssi_reader_read_versions() { # -> PromoImportReader's recorded readVersions for the pqueue token, [] when absent
  aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - \
    | jq -c --arg t "${PROMO_TOKEN}" '((.resources.PromoImportReader.referenceProvenance // {})[$t] // {}).readVersions // []'
}
cssi_output_versions() { # -> the producer's recorded versions of the pqueue token in PromoQueueArnOutput, [] when absent
  aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" - \
    | jq -c --arg o "${PROMO_OUTPUT}" --arg t "${PROMO_TOKEN}" \
      '(((.outputReferenceProvenance // {})[$o] // {})[$t] // {}).versions // []'
}
cssi_exported_value() { # -> the producer's stored PromoQueueArnOutput
  aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" - \
    | jq -r --arg o "${PROMO_OUTPUT}" '.outputs[$o] // empty'
}

echo ""
echo "==> Step 11d (go-to-k/cdkd#4852 PREMISE): PromoImportReader records the producer version it read"
cssi_put_secret "${PROMO_QUEUE_NAME}"
cssi_deploy "${PRODUCER}" "step 11d producer"
cssi_assert_none_sent "${PRODUCER}" "step 11d producer (after pqueue entered the secret)"
# Two producer deploys: only the second, unchanged one stores the output as {{resolve: with a read
# version.
cssi_deploy "${PRODUCER}" "step 11d producer settle"
cssi_assert_none_sent "${PRODUCER}" "step 11d producer settle"
cssi_deploy "${CONSUMER}" "step 11d consumer"
cssi_assert_none_sent "${CONSUMER}" "step 11d consumer (after pqueue entered the secret)"
# Settle deploy: writes the reader while the producer is unchanged, so it records the output's
# version.
CSSI_ENV+=(CSSI_PROMO_SETTLE=true)
cssi_deploy "${CONSUMER}" "step 11d consumer settle"
if ! cssi_out_has "PromoImportReader" "(AWS::SSM::Parameter)" "updated"; then
  diag "${CSSI_OUT}"
  fail "premise: the step 11d settle deploy has no 'PromoImportReader (AWS::SSM::Parameter) updated' line (the reader was not written, or the wording drifted)"
fi
cssi_capture PROMO_ARN_1 "PromoQueue's live ARN" cssi_queue_arn "${PROMO_QUEUE_NAME}"
if [ "${PROMO_ARN_1##*:}" != "${PROMO_QUEUE_NAME}" ]; then
  fail "premise: PromoQueue's live ARN does not end with the secret's pqueue value"
fi
cssi_capture PROMO_GOT "PromoImportReader's live SSM value" cssi_reader_value
if [ "${PROMO_GOT}" != "${PROMO_ARN_1}" ]; then
  fail "premise: PromoImportReader's SSM value is not PromoQueue's ARN after the settle deploy"
fi
cssi_capture PROMO_EXPORTED "the producer's stored ${PROMO_OUTPUT}" cssi_exported_value
case "${PROMO_EXPORTED}" in
  arn:*"${PROMO_TOKEN}") ;;
  *) fail "premise: the producer's stored ${PROMO_OUTPUT} is not PromoQueue's ARN in its pqueue {{resolve: spelling" ;;
esac
cssi_capture PROMO_READ_1 "PromoImportReader's recorded readVersions" cssi_reader_read_versions
cssi_capture PROMO_OUT_1 "${PROMO_OUTPUT}'s recorded versions" cssi_output_versions
cssi_capture PROMO_VERDICT "the readVersions-within-versions verdict" \
  jq -n -r --argjson a "${PROMO_READ_1}" --argjson b "${PROMO_OUT_1}" '($a | length) > 0 and (($a - $b) | length) == 0'
if [ "${PROMO_VERDICT}" != "true" ]; then
  fail "premise: PromoImportReader's record holds no readVersions for the pqueue token within ${PROMO_OUTPUT}'s versions (read ${PROMO_READ_1}, output ${PROMO_OUT_1}): state schema v12's read provenance is not recorded, so nothing below can be promoted"
fi
pass "11d: PromoImportReader recorded the producer output version it read"

echo ""
echo "==> Step 11e (go-to-k/cdkd#4852 CONTROL): a rotation alone sends the consumer nothing"
cssi_put_secret "${PROMO_QUEUE_NAME_2}"
cssi_deploy "${CONSUMER}" "step 11e consumer"
cssi_assert_none_sent "${CONSUMER}" "step 11e consumer (after the pqueue rotation)"
cssi_assert_not_sent "step 11e consumer" \
  "the rotation alone UPDATED PromoImportReader: a consumer whose producer did not change was sent (go-to-k/cdkd#4852 CloudFormation parity)"
cssi_capture PROMO_GOT "PromoImportReader's live SSM value" cssi_reader_value
if [ "${PROMO_GOT}" != "${PROMO_ARN_1}" ]; then
  fail "PromoImportReader's SSM value moved after a rotation alone (it should still be the producer's recorded queue's ARN)"
fi
cssi_capture PROMO_GOT "PromoImportReader's recorded readVersions" cssi_reader_read_versions
if [ "${PROMO_GOT}" != "${PROMO_READ_1}" ]; then
  fail "PromoImportReader's recorded readVersions moved after a rotation alone (read ${PROMO_GOT}, was ${PROMO_READ_1})"
fi
pass "11e: a rotation alone neither promoted nor updated PromoImportReader"

echo ""
echo "==> Step 11e-ii (go-to-k/cdkd#4852 CONSUMER PINNING): an edited consumer is resolved at the producer's recorded version"
CSSI_ENV+=(CSSI_PROMO_EDIT=true)
cssi_deploy "${CONSUMER}" "step 11e-ii consumer edit"
cssi_assert_none_sent "${CONSUMER}" "step 11e-ii consumer edit (after the pqueue rotation)"
if ! cssi_out_has "PromoImportReader" "(AWS::SSM::Parameter)" "updated"; then
  diag "${CSSI_OUT}"
  fail "premise: the step 11e-ii consumer edit has no 'PromoImportReader (AWS::SSM::Parameter) updated' line (the reader was not sent, so its value says nothing about pinning)"
fi
cssi_capture PROMO_GOT "PromoImportReader's live SSM value" cssi_reader_value
if [ "${PROMO_GOT}" != "${PROMO_ARN_1}" ]; then
  fail "consumer pinning: PromoImportReader was sent the rotated value, not the producer's recorded version (go-to-k/cdkd#4852)"
fi
cssi_capture PROMO_GOT "PromoImportReader's recorded readVersions" cssi_reader_read_versions
if [ "${PROMO_GOT}" != "${PROMO_READ_1}" ]; then
  fail "consumer pinning: PromoImportReader's recorded readVersions after the edit (${PROMO_GOT}) are not the producer's recorded version (${PROMO_READ_1}) (go-to-k/cdkd#4852)"
fi
pass "11e-ii: the edited consumer was sent the producer's recorded queue's ARN and recorded that version"

echo ""
echo "==> Step 11f-i (go-to-k/cdkd#6089 GUARD): the producer replacing its queue, deployed alone, is refused while the consumer imports it"
CSSI_ENV+=(CSSI_PROMO_FIFO=true)
cssi_run "step 11f-i producer-only" "${PRODUCER}"
if [ "${CSSI_RC}" -ne 1 ]; then
  diag "${CSSI_OUT}"
  fail "the step 11f-i producer-only deploy exited ${CSSI_RC}, not 1: the export guard (go-to-k/cdkd#6089) did not refuse a deploy replacing an export the consumer imports"
fi
if ! grep -qF -- "this deploy would change or remove exports that other stacks may still import via Fn::ImportValue" <<< "${CSSI_OUT}"; then
  diag "${CSSI_OUT}"
  fail "the step 11f-i producer-only deploy failed without the export guard's refusal (go-to-k/cdkd#6089), or its wording drifted"
fi
if ! awk -v a="${CONSUMER} (" -v b="imports export '${PROMO_EXPORT_NAME}', which this deploy would change" \
  'index($0, a) && index($0, b) { found = 1 } END { exit !found }' <<< "${CSSI_OUT}"; then
  diag "${CSSI_OUT}"
  fail "the step 11f-i export-guard refusal does not name ${CONSUMER} as importing ${PROMO_EXPORT_NAME}, which this deploy would change"
fi
if ! grep -qF -- "Nothing was changed." <<< "${CSSI_OUT}"; then
  diag "${CSSI_OUT}"
  fail "the step 11f-i export-guard refusal does not say 'Nothing was changed.' (refused after provisioning started, or the wording drifted)"
fi
if cssi_out_has "PromoQueue" "(AWS::SQS::Queue)" "replaced"; then
  diag "${CSSI_OUT}"
  fail "the step 11f-i refused deploy still printed 'PromoQueue (AWS::SQS::Queue) replaced'"
fi
cssi_capture PROMO_GOT "PromoQueue's live ARN after the refusal" cssi_queue_arn "${PROMO_QUEUE_NAME}"
if [ "${PROMO_GOT}" != "${PROMO_ARN_1}" ]; then
  fail "the step 11f-i refused deploy changed PromoQueue: its live ARN is not the one 11d recorded"
fi
if ! gone_probe aws sqs get-queue-url --queue-name "${PROMO_QUEUE_NAME_2}" --region "${REGION}"; then
  fail "the step 11f-i refused deploy created the replacement PromoQueue (${PROMO_QUEUE_NAME_2})"
fi
cssi_capture PROMO_GOT "the producer's stored ${PROMO_OUTPUT} after the refusal" cssi_exported_value
if [ "${PROMO_GOT}" != "${PROMO_EXPORTED}" ]; then
  fail "the step 11f-i refused deploy changed the producer's stored ${PROMO_OUTPUT}"
fi
cssi_capture PROMO_GOT "${PROMO_OUTPUT}'s recorded versions after the refusal" cssi_output_versions
if [ "${PROMO_GOT}" != "${PROMO_OUT_1}" ]; then
  fail "the step 11f-i refused deploy moved ${PROMO_OUTPUT}'s recorded versions (${PROMO_GOT}, was ${PROMO_OUT_1})"
fi
cssi_capture PROMO_GOT "PromoImportReader's live SSM value after the refusal" cssi_reader_value
if [ "${PROMO_GOT}" != "${PROMO_ARN_1}" ]; then
  fail "PromoImportReader's SSM value moved across the step 11f-i refused producer deploy"
fi
pass "11f-i: the producer-only deploy was refused by the export guard and changed nothing"

echo ""
echo "==> Step 11f-ii (go-to-k/cdkd#4852 INTERRUPTED): one run replaces the producer's queue; the consumer stops before its reader is written"
# Renaming the stateful SSM reader is refused, so the consumer fails after the producer replaced
# its queue.
CSSI_ENV+=(CSSI_PROMO_BLOCK=true)
cssi_run "step 11f-ii joint (consumer blocked)" "${PRODUCER}" "${CONSUMER}"
cssi_assert_none_sent "${PRODUCER}" "step 11f-ii joint (after the pqueue rotation)"
cssi_assert_none_sent "${CONSUMER}" "step 11f-ii joint (after the pqueue rotation)"
if [ "${CSSI_RC}" -eq 0 ]; then
  diag "${CSSI_OUT}"
  fail "premise: the step 11f-ii joint deploy exited 0, so the consumer's blocking rename was not refused"
fi
if ! cssi_out_has "PromoQueue" "(AWS::SQS::Queue)" "replaced"; then
  diag "${CSSI_OUT}"
  fail "premise: the step 11f-ii joint deploy has no 'PromoQueue (AWS::SQS::Queue) replaced' line (the producer did not run first, or the export guard refused with the consumer in the run)"
fi
if ! cssi_out_has "PromoImportReader (AWS::SSM::Parameter) requires replacement" "immutable property changed: Name" "stateful resource"; then
  diag "${CSSI_OUT}"
  fail "premise: the step 11f-ii joint deploy failed without the stateful refusal of PromoImportReader's rename (the consumer may have failed elsewhere, or the wording drifted)"
fi
CSSI_ENV=("${CSSI_ENV[@]/CSSI_PROMO_BLOCK=true/CSSI_PROMO_BLOCK=false}")
assert_gone "premise: the refused rename created ${PROMO_BLOCKED_PARAMETER_NAME}" \
  aws ssm get-parameter --name "${PROMO_BLOCKED_PARAMETER_NAME}" --region "${REGION}"
if ! cssi_out_has "Keeping the replaced resources of stack ${PRODUCER}:" "${CONSUMER}" "did not deploy"; then
  diag "${CSSI_OUT}"
  fail "premise: the step 11f-ii joint deploy has no 'Keeping the replaced resources of stack ${PRODUCER}: ${CONSUMER} ... did not deploy' line (the producer did not finish before the consumer failed, or the wording drifted)"
fi
cssi_capture PROMO_GOT "the replaced PromoQueue's live ARN after the blocked joint deploy" cssi_queue_arn "${PROMO_QUEUE_NAME}"
if [ "${PROMO_GOT}" != "${PROMO_ARN_1}" ]; then
  fail "premise: the replaced PromoQueue was not kept for the consumer that did not deploy (go-to-k/cdkd#7012)"
fi
cssi_capture PROMO_ARN_2 "the replacement PromoQueue's live ARN" cssi_queue_arn "${PROMO_QUEUE_NAME_2}"
if [ "${PROMO_ARN_2##*:}" != "${PROMO_QUEUE_NAME_2}" ]; then
  fail "premise: the replacement PromoQueue's live ARN does not end with the rotated pqueue value"
fi
cssi_capture PROMO_GOT "PromoImportReader's live SSM value" cssi_reader_value
if [ "${PROMO_GOT}" != "${PROMO_ARN_1}" ]; then
  fail "premise: PromoImportReader's SSM value is not the replaced queue's ARN after the blocked joint deploy (the reader was written)"
fi
cssi_capture PROMO_GOT "PromoImportReader's recorded readVersions" cssi_reader_read_versions
if [ "${PROMO_GOT}" != "${PROMO_READ_1}" ]; then
  fail "premise: PromoImportReader's recorded readVersions moved across the blocked joint deploy (read ${PROMO_GOT}, was ${PROMO_READ_1})"
fi
pass "11f-ii: the queue was replaced and the blocked consumer kept the replaced queue's ARN"

echo ""
echo "==> Step 11f (go-to-k/cdkd#4852 THE FIX): the next joint run re-spells the producer's output; the consumer is promoted and sent the new queue"
cssi_run "step 11f joint" "${PRODUCER}" "${CONSUMER}"
if [ "${CSSI_RC}" -ne 0 ]; then
  diag "${CSSI_OUT}"
  fail "the step 11f joint deploy exited ${CSSI_RC} (expected 0)"
fi
cssi_assert_none_sent "${PRODUCER}" "step 11f joint (after the pqueue rotation)" PromoImportReader
cssi_assert_none_sent "${CONSUMER}" "step 11f joint (after the pqueue rotation)" PromoImportReader
cssi_capture PROMO_GOT "the producer's stored ${PROMO_OUTPUT}" cssi_exported_value
if [ "${PROMO_GOT}" != "${PROMO_EXPORTED}" ]; then
  fail "premise: the producer's stored ${PROMO_OUTPUT} is not 11d's reference spelling after the step 11f joint deploy, so the consumer would be updated by a plain diff"
fi
cssi_capture PROMO_OUT_2 "${PROMO_OUTPUT}'s recorded versions" cssi_output_versions
cssi_capture PROMO_VERDICT "the read-version-moved verdict" \
  jq -n -r --argjson a "${PROMO_READ_1}" --argjson b "${PROMO_OUT_2}" '($a | length) > 0 and ($b | length) > 0 and (($a - $b) | length) > 0'
if [ "${PROMO_VERDICT}" != "true" ]; then
  fail "premise: ${PROMO_OUTPUT}'s record still holds the version PromoImportReader read, or none (read ${PROMO_READ_1}, output ${PROMO_OUT_2}), so no promotion is expected"
fi
cssi_capture PROMO_LIVE "PromoImportReader's live SSM value" cssi_reader_value
if [ "${PROMO_LIVE}" != "${PROMO_ARN_2}" ]; then
  if [ "${PROMO_LIVE}" = "${PROMO_ARN_1}" ]; then PROMO_HELD="the replaced queue's ARN"; else PROMO_HELD="neither queue's ARN"; fi
  diag "${CSSI_OUT}"
  fail "consumer NO_CHANGE: PromoImportReader holds ${PROMO_HELD} after the step 11f joint deploy, not the replacement PromoQueue's (go-to-k/cdkd#4852)"
fi
if ! cssi_out_has "PromoImportReader" "(AWS::SSM::Parameter)" "updated"; then
  diag "${CSSI_OUT}"
  fail "the step 11f joint deploy has no 'PromoImportReader (AWS::SSM::Parameter) updated' line"
fi
if ! grep -qF -- "PromoImportReader is sent: Value read a secret-derived value at a newer version than PromoImportReader was deployed with" <<< "${CSSI_OUT}"; then
  diag "${CSSI_OUT}"
  fail "the step 11f joint deploy has no 'PromoImportReader is sent: Value read a secret-derived value ...' info line (go-to-k/cdkd#4852 decision 5, or the wording drifted)"
fi
cssi_capture PROMO_READ_2 "PromoImportReader's recorded readVersions" cssi_reader_read_versions
if [ "${PROMO_READ_2}" != "${PROMO_OUT_2}" ]; then
  fail "PromoImportReader's recorded readVersions after it was sent (${PROMO_READ_2}) are not ${PROMO_OUTPUT}'s new versions (${PROMO_OUT_2}) (go-to-k/cdkd#4852)"
fi
pass "11f: the consumer was promoted and sent the replacement queue's ARN"
# SQS may answer for a deleted queue for up to 60 seconds.
wait_gone 14 "the replaced PromoQueue still exists 70s after the step 11f joint deploy, which deployed its consumer" \
  aws sqs get-queue-url --queue-name "${PROMO_QUEUE_NAME}" --region "${REGION}"
cssi_deploy "${CONSUMER}" "step 11f steady-state consumer"
cssi_assert_not_sent "step 11f steady-state consumer" \
  "PromoImportReader was promoted again on the next deploy (go-to-k/cdkd#4852): nothing upstream moved since it was sent"
pass "11f: the steady-state consumer deploy left PromoImportReader alone"

echo ""
echo "==> Step 11g (go-to-k/cdkd#7097): a legacy mixed-fed nested row's output persists no plaintext"
ACCOUNT_7097=$(aws sts get-caller-identity --query Account --output text)
# Delete the bucket by hand: s3_purge_prefix_versions refuses a bare `cdkd/` prefix and exits
# despite `|| true`.
delete_bucket_7097() { # delete_bucket_7097 <bucket> -- nonzero when the bucket survives
  local bucket="$1" key vid
  [ -n "${bucket}" ] || return 0
  while IFS=$'\t' read -r key vid; do
    [ -n "${key}" ] && [ "${key}" != "None" ] && [ -n "${vid}" ] || continue
    AWS_PAGER="" aws s3api delete-object --bucket "${bucket}" --key "${key}" --version-id "${vid}" \
      --region "${REGION}" >/dev/null 2>&1 </dev/null || true
  done < <(AWS_PAGER="" aws s3api list-object-versions --bucket "${bucket}" --region "${REGION}" \
    --query '[Versions, DeleteMarkers][] | [].[Key, VersionId]' --output text 2>/dev/null </dev/null || true)
  AWS_PAGER="" aws s3api delete-bucket --bucket "${bucket}" --region "${REGION}" </dev/null
}
BUCKET_7097="cdkd-integ-7097-${ACCOUNT_7097}-$(printf '%s' "${RUN_ID}" | tr -cd 'a-z0-9' | tail -c 20)"
if [ "${REGION}" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "${BUCKET_7097}" --region "${REGION}" >/dev/null
else
  aws s3api create-bucket --bucket "${BUCKET_7097}" --region "${REGION}" \
    --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
fi
aws s3api put-bucket-versioning --bucket "${BUCKET_7097}" \
  --versioning-configuration Status=Enabled --region "${REGION}"
aws ssm put-parameter --name "${PIN_7097_PARAM}" --type SecureString --value "${PIN_7097}" \
  --overwrite --region "${REGION}" >/dev/null
aws ssm put-parameter --name "${LONG_7097_PARAM}" --type SecureString \
  --value "l0ng-s3cret-7097-${RUN_ID}" --overwrite --region "${REGION}" >/dev/null
export CDKD_7097_PIN_PARAM="${PIN_7097_PARAM}" CDKD_7097_LONG_PARAM="${LONG_7097_PARAM}" \
  CDKD_7097_READER_PARAM="${READER_7097_PARAM}" CDKD_7097_EXPORT_NAME="${EXPORT_7097}"
P7097_KEY="cdkd/${P7097}/${REGION}/state.json"
C7097_PREFIX="cdkd/${C7097}/${REGION}/"
leaks_7097() { # leaks_7097 <text> -- 0 when the pin appears outside a span
  # Not a pipe: grep -q stops at the first match, and sed's SIGPIPE would read as "no leak".
  local text
  text="$(sed -E 's/\{\{resolve:[^}]*\}\}//g' <<<"$1")"
  grep -qE "(^|[^A-Za-z0-9])${PIN_7097}([^A-Za-z0-9]|$)|pre-${PIN_7097}" <<<"${text}"
}
scan_versions_7097() { # scan_versions_7097 <label> <prefix> [<seeded version id>]
  # S3 lists a key's versions newest first, so what precedes the seeded one was written after it.
  local label="$1" prefix="$2" seeded="${3:-}" scanned=0 seeded_key="" key vid modified body listing
  if ! listing="$(aws s3api list-object-versions --bucket "${BUCKET_7097}" --prefix "${prefix}" --region "${REGION}" \
    --query 'Versions[].[Key,VersionId,LastModified]' --output text)"; then
    fail "#7097: ${label}: could not list the versions under ${prefix}"
  fi
  while IFS=$'\t' read -r key vid modified; do
    [ -n "${key}" ] || continue
    [ -z "${seeded}" ] || [ "${vid}" != "${seeded}" ] || seeded_key="${key}"
    [ "${key}" != "${seeded_key}" ] || continue
    local fetched
    fetched=$(mktemp)
    if ! aws s3api get-object --bucket "${BUCKET_7097}" --key "${key}" --version-id "${vid}" \
      --region "${REGION}" "${fetched}" >/dev/null; then
      rm -f "${fetched}"
      fail "#7097: ${label}: could not read ${key} (version ${vid}), so the scan cannot vouch for it"
    fi
    body=$(head -c 2000000 "${fetched}")
    rm -f "${fetched}"
    scanned=$((scanned + 1))
    if leaks_7097 "${body}"; then
      fail "#7097: ${label}: state object ${key} (version ${vid}, written ${modified}, number ${scanned} scanned) holds the sub-floor pin outside a {{resolve:...}} span"
    fi
  done < <(grep -v '^None$' <<<"${listing}" || true)
  if [ -n "${seeded}" ] && [ -z "${seeded_key}" ]; then
    fail "#7097: ${label}: premise: the seeded version is not listed under ${prefix}"
  fi
  if [ "${scanned}" -eq 0 ]; then
    fail "#7097: ${label}: premise: no state object version under ${prefix} was written after the seed, so the scan read nothing"
  fi
  pass "#7097: ${label}: ${scanned} state object version(s) carry no plaintext pin"
}

CDKD_TEST_7097=1 node "${LOCAL_DIST}" deploy "${P7097}" --state-bucket "${BUCKET_7097}" \
  --region "${REGION}" --yes
P7097_SEEDED="$(aws s3 cp "s3://${BUCKET_7097}/${P7097_KEY}" - --region "${REGION}" \
  | jq --arg pin "${PIN_7097}" --arg exp "${EXPORT_7097}" \
    '.resources.Row.attributes["Outputs.Piece"] = $pin | .outputs.Out = $pin | .outputs[$exp] = $pin')"
if [ "$(jq -r '.resources.Row.attributes["Outputs.Piece"]' <<<"${P7097_SEEDED}")" != "${PIN_7097}" ]; then
  fail "#7097: premise: the seeded producer record does not hold the pin in Row's Outputs.Piece"
fi
aws s3 cp - "s3://${BUCKET_7097}/${P7097_KEY}" --region "${REGION}" <<<"${P7097_SEEDED}" >/dev/null
version_7097() { # version_7097 <key> -- the current version id
  aws s3api head-object --bucket "${BUCKET_7097}" --key "$1" --region "${REGION}" --query VersionId --output text
}
P7097_SEED_VID="$(version_7097 "${P7097_KEY}")"
# Seed the index as the legacy writer left it: the first deploy already publishes ***, so without
# this the redeploy has nothing to rewrite and the index scan below reads no version.
I7097_SEEDED="$(aws s3 cp "s3://${BUCKET_7097}/${INDEX_KEY}" - --region "${REGION}" \
  | jq -e --arg pin "${PIN_7097}" --arg exp "${EXPORT_7097}" --arg p "${P7097}" \
    'if .exports[$exp].producerStack == $p then .exports[$exp].value = $pin else error("no entry") end')" \
  || fail "#7097: premise: the exports index holds no entry of ${P7097} for ${EXPORT_7097} to seed"
aws s3 cp - "s3://${BUCKET_7097}/${INDEX_KEY}" --region "${REGION}" <<<"${I7097_SEEDED}" >/dev/null
I7097_SEED_VID="$(version_7097 "${INDEX_KEY}")"

set +e
P7097_OUT="$(CDKD_TEST_7097=1 node "${LOCAL_DIST}" deploy "${P7097}" --state-bucket "${BUCKET_7097}" \
  --region "${REGION}" --yes --verbose 2>&1)"
P7097_RC=$?
set -e
if [ "${P7097_RC}" -ne 0 ]; then
  echo "${P7097_OUT}" | tail -40 >&2
  fail "#7097: the producer's redeploy over the legacy row record exited ${P7097_RC}"
fi
if leaks_7097 "${P7097_OUT}"; then
  fail "#7097: the producer's --verbose redeploy printed the sub-floor pin outside a {{resolve:...}} span"
fi
P7097_STATE="$(aws s3 cp "s3://${BUCKET_7097}/${P7097_KEY}" - --region "${REGION}")"
if [ "$(jq -r --arg exp "${EXPORT_7097}" '.outputs[$exp]' <<<"${P7097_STATE}")" != "***" ]; then
  fail "#7097: the producer persisted its export alias ${EXPORT_7097} as something other than *** (the legacy row's plaintext reached state)"
fi
if [ "$(jq -r '.outputs.Out' <<<"${P7097_STATE}")" != "***" ]; then
  fail "#7097: the producer persisted Out as '$(jq -r '.outputs.Out' <<<"${P7097_STATE}" | sed "s/${PIN_7097}/<pin>/g")', not *** (the legacy row's plaintext reached state)"
fi

# The approval run is expected to be refused: stdin is not a terminal.
set +e
C7097_APPROVAL="$(CDKD_TEST_7097=1 node "${LOCAL_DIST}" deploy "${C7097}" --state-bucket "${BUCKET_7097}" \
  --region "${REGION}" --require-approval any-change </dev/null 2>&1)"
set -e
if ! grep -qF "${C7097}" <<<"${C7097_APPROVAL}"; then
  echo "${C7097_APPROVAL}" | tail -20 >&2
  fail "#7097: premise: the consumer's --require-approval run printed no summary naming ${C7097}"
fi
if leaks_7097 "${C7097_APPROVAL}"; then
  fail "#7097: the consumer's --require-approval summary printed the sub-floor pin"
fi
set +e
C7097_OUT="$(CDKD_TEST_7097=1 node "${LOCAL_DIST}" deploy "${C7097}" --state-bucket "${BUCKET_7097}" \
  --region "${REGION}" --yes --verbose 2>&1)"
C7097_RC=$?
set -e
if [ "${C7097_RC}" -ne 0 ]; then
  echo "${C7097_OUT}" | tail -40 >&2
  fail "#7097: the consumer's deploy exited ${C7097_RC}"
fi
if leaks_7097 "${C7097_OUT}"; then
  fail "#7097: the consumer's deploy plan / --verbose output printed the sub-floor pin"
fi
scan_versions_7097 "producer state" "cdkd/${P7097}/" "${P7097_SEED_VID}"
scan_versions_7097 "consumer state" "${C7097_PREFIX}"
scan_versions_7097 "exports index" "cdkd/_index/" "${I7097_SEED_VID}"
pass "#7097: the legacy row's pin reached no state version, plan or approval summary"

CDKD_TEST_7097=1 node "${LOCAL_DIST}" destroy "${C7097}" --state-bucket "${BUCKET_7097}" \
  --region "${REGION}" --force
CDKD_TEST_7097=1 node "${LOCAL_DIST}" destroy "${P7097}" --state-bucket "${BUCKET_7097}" \
  --region "${REGION}" --force
delete_bucket_7097 "${BUCKET_7097}" \
  || fail "#7097: teardown: the step's state bucket ${BUCKET_7097} could not be deleted"
BUCKET_7097=""
aws ssm delete-parameter --name "${PIN_7097_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
aws ssm delete-parameter --name "${LONG_7097_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
unset CDKD_7097_PIN_PARAM CDKD_7097_LONG_PARAM CDKD_7097_READER_PARAM CDKD_7097_EXPORT_NAME

echo ""
echo "==> Step 12 (assertion 11): destroy ChainConsumer, then Consumer, then Producer"

# Order matters: a destroy is refused while a downstream stack still imports its export.
node "${LOCAL_DIST}" destroy "${CHAIN_CONSUMER}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force
node "${LOCAL_DIST}" destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force
node "${LOCAL_DIST}" destroy "${PRODUCER}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force

echo ""
echo "==> Step 13: no orphans left behind"
assert_gone "chain consumer state still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHAIN_STATE_KEY}"
assert_gone "consumer state still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"
assert_gone "producer state still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_STATE_KEY}"
wait_gone 6 "the imported-value SSM parameter still exists after destroy" \
  aws ssm get-parameter --name "${PARAMETER_NAME}" --region "${REGION}"
wait_gone 6 "the chained-value SSM parameter still exists after destroy" \
  aws ssm get-parameter --name "${CHAIN_PARAMETER_NAME}" --region "${REGION}"
# The describe-secret probe below also succeeds for a secret only scheduled for deletion, so it
# passes only after a force delete.
wait_gone 6 "the secret-named queue still exists after destroy" \
  aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
wait_gone 6 "the promo SSM parameter still exists after destroy" \
  aws ssm get-parameter --name "${PROMO_PARAMETER_NAME}" --region "${REGION}"
wait_gone 14 "the replacement PromoQueue still exists after destroy" \
  aws sqs get-queue-url --queue-name "${PROMO_QUEUE_NAME_2}" --region "${REGION}"
wait_gone 6 "the fixture secret still exists (or is only pending deletion) after destroy - it must be force-deleted, not scheduled" \
  aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"

if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INDEX_KEY}"; then
  pass "the exports index object is gone entirely"
else
  INDEX_AFTER=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" -)
  STILL_INDEXED=$(printf '%s' "${INDEX_AFTER}" \
    | jq -r --arg k "${EXPORT_NAME}" 'if ((.exports // {}) | has($k)) then "yes" else "no" end')
  if [ "${STILL_INDEXED}" != "no" ]; then
    fail "the exports index still carries ${EXPORT_NAME} after the producer was destroyed"
  fi
  REEXPORT_STILL_INDEXED=$(printf '%s' "${INDEX_AFTER}" \
    | jq -r --arg k "${REEXPORT_NAME}" 'if ((.exports // {}) | has($k)) then "yes" else "no" end')
  if [ "${REEXPORT_STILL_INDEXED}" != "no" ]; then
    fail "the exports index still carries ${REEXPORT_NAME} after the middle stack was destroyed"
  fi
  PROMO_STILL_INDEXED=$(printf '%s' "${INDEX_AFTER}" \
    | jq -r --arg k "${PROMO_EXPORT_NAME}" 'if ((.exports // {}) | has($k)) then "yes" else "no" end')
  if [ "${PROMO_STILL_INDEXED}" != "no" ]; then
    fail "the exports index still carries ${PROMO_EXPORT_NAME} after the producer was destroyed"
  fi
  assert_no_plaintext "the exports index after teardown" "${INDEX_AFTER}"
fi
pass "no orphan state, parameter, secret or exports-index entry"

# The trap is disarmed below, so cleanup never runs on success: sweep here, before disarming.
echo ""
echo "==> Final teardown + state-version sweep"
sweep
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${PRODUCER_STATE_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_STATE_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHAIN_STATE_PREFIX}" all || true
# Index: key-scoped, noncurrent only, never `all`; other stacks share the current object.
s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent || true
s3_assert_key_versions_swept "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent \
  "cross-stack-secret-import exports-index teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${PRODUCER_STATE_PREFIX}" "cross-stack-secret-import producer state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CONSUMER_STATE_PREFIX}" "cross-stack-secret-import consumer state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CHAIN_STATE_PREFIX}" "cross-stack-secret-import chain consumer state teardown"

echo ""
echo "==> All cross-stack-secret-import assertions passed"
