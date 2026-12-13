#!/usr/bin/env bash
# verify.sh — raw-CFn-template (CfnInclude) diff-vs-deploy parity (issues #1027 / #1028).
#
# A raw CloudFormation template ingested via CfnInclude carries Parameters
# (with defaults), Mappings, and Conditions — notations CDK-synthesized
# templates rarely emit. Pre-fix, `cdkd diff` did not bind parameters or
# evaluate conditions (deploy did), so a no-op diff reported a phantom
# `[requires replacement]` on QueueName, a phantom `to create` for the
# condition-false resource, and spurious value changes; and every deploy
# warned `Failed to resolve output` for the condition-false output.
#
# Phases:
#   1. Deploy baseline (RetentionSeconds=120 via template Default). Assert:
#      queue retention 120, EnvParam resolved (`dev:...`), prod-only resource
#      + output ABSENT, and NO "Failed to resolve output" warn (#1028).
#   2. No-op `cdkd diff --fail` must exit 0 (#1027 — pre-fix it reported
#      1 to create + 2 to update on a freshly deployed stack).
#   3. UPDATE (CDKD_TEST_UPDATE=true inlines RetentionSeconds=600 and Env=dev). The diff
#      must show ONLY the real in-place update (no create, no replacement);
#      the deploy must update in place (same QueueUrl) to retention 600.
#   4. Post-update no-op diff --fail exits 0 again.
#   5. Check deploy and selective import dependencies, then destroy and assert gone.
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

STACK="CdkdRawCfnCondParamsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
QUEUE_NAME="cdkd-raw-cfn-cond-dev-q"
ENV_PARAM="/cdkd-raw-cfn-cond/env"
PROD_PARAM="/cdkd-raw-cfn-cond/prod-only"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  QURL="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
  if [ -n "${QURL}" ] && [ "${QURL}" != "None" ]; then
    aws sqs delete-queue --queue-url "${QURL}" --region "${REGION}" >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${ENV_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${PROD_PARAM}" --region "${REGION}" >/dev/null 2>&1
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

# --- Phase 1: deploy baseline (retention 120 via parameter Default) ----
echo "==> Phase 1: deploy baseline (RetentionSeconds default = 120)"
DEPLOY_LOG="$(mktemp)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${DEPLOY_LOG}"

if grep -q "Failed to resolve output" "${DEPLOY_LOG}"; then
  echo "FAIL: deploy warned 'Failed to resolve output' for a condition-false output (#1028)" >&2
  exit 1
fi
echo "    OK: no condition-false output warn (#1028)"

# The value check below proves the attribute was actually resolved. A missing
# target warning for either the attribute or the pruned parameter is spurious.
if grep -E 'WorkQueue\.QueueName|ProdOnlyParam' "${DEPLOY_LOG}"; then
  echo "FAIL: deploy reported a missing reference (#8225, #8226)" >&2
  exit 1
fi

QURL="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text)"
RETENTION_P1="$(aws sqs get-queue-attributes --queue-url "${QURL}" \
  --attribute-names MessageRetentionPeriod --region "${REGION}" \
  --query 'Attributes.MessageRetentionPeriod' --output text)"
if [ "${RETENTION_P1}" != "120" ]; then
  echo "FAIL: expected retention 120 after Phase 1, got '${RETENTION_P1}'" >&2
  exit 1
fi
echo "    OK: queue retention == 120 (parameter Default applied)"

ENV_VALUE="$(aws ssm get-parameter --name "${ENV_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${ENV_VALUE}" != "dev:${QUEUE_NAME}:${STACK}" ]; then
  echo "FAIL: expected EnvParam 'dev:${QUEUE_NAME}:${STACK}', got '${ENV_VALUE}'" >&2
  exit 1
fi
echo "    OK: Fn::Sub over parameter + GetAtt resolved (${ENV_VALUE})"

assert_gone "condition-false resource ${PROD_PARAM} was created" aws ssm get-parameter --name "${PROD_PARAM}" --region "${REGION}"
echo "    OK: condition-false resource not created"

if aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -e '.outputs.ProdParamName' >/dev/null 2>&1; then
  echo "FAIL: condition-false output ProdParamName persisted to state outputs (#1028)" >&2
  exit 1
fi
echo "    OK: condition-false output not persisted to state"

# --- Phase 2: no-op diff must be clean (#1027) --------------------------
echo "==> Phase 2: no-op diff --fail (must exit 0 with no changes)"
DIFF_LOG="$(mktemp)"
if ! env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail > "${DIFF_LOG}" 2>&1; then
  echo "FAIL: no-op diff reported changes on a freshly deployed stack (#1027):" >&2
  cat "${DIFF_LOG}" >&2
  exit 1
fi
echo "    OK: no-op diff is clean"

# --- Phase 3: UPDATE (retention 120 -> 600, in place) -------------------
echo "==> Phase 3: diff + deploy with RetentionSeconds=600"
UPDATE_DIFF_LOG="$(mktemp)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${UPDATE_DIFF_LOG}" 2>&1 || true
cat "${UPDATE_DIFF_LOG}"

if grep -q "requires replacement" "${UPDATE_DIFF_LOG}"; then
  echo "FAIL: update diff claims a replacement for an unchanged create-only property (#1027)" >&2
  exit 1
fi
if ! grep -q "0 to create, 1 to update, 0 to delete" "${UPDATE_DIFF_LOG}"; then
  echo "FAIL: update diff should report exactly '0 to create, 1 to update, 0 to delete' (#1027)" >&2
  exit 1
fi
echo "    OK: update diff shows only the real in-place update"

CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

QURL_P3="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text)"
if [ "${QURL_P3}" != "${QURL}" ]; then
  echo "FAIL: queue was replaced (URL changed) instead of updated in place" >&2
  exit 1
fi
RETENTION_P3="$(aws sqs get-queue-attributes --queue-url "${QURL_P3}" \
  --attribute-names MessageRetentionPeriod --region "${REGION}" \
  --query 'Attributes.MessageRetentionPeriod' --output text)"
if [ "${RETENTION_P3}" != "600" ]; then
  echo "FAIL: expected retention 600 after UPDATE, got '${RETENTION_P3}'" >&2
  exit 1
fi
echo "    OK: in-place UPDATE applied (retention 600, same queue)"

# --- Phase 4: post-update no-op diff ------------------------------------
echo "==> Phase 4: post-update no-op diff --fail (must exit 0)"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail >/dev/null 2>&1; then
  echo "FAIL: post-update no-op diff reported changes (#1027)" >&2
  exit 1
fi
echo "    OK: post-update no-op diff is clean"

# --- Phase 5: selective import and destroy --------------------------------
assert_dependencies() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e '
    .resources.EnvParam.dependencies == ["WorkQueue"] and
    (.resources | has("ProdOnlyParam") | not)
  ' >/dev/null || { echo "FAIL: unexpected resource dependencies after $1 (#8226)" >&2; exit 1; }
}
assert_dependencies deploy
echo "==> Phase 5: re-import EnvParam only"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" import "${STACK}" \
  --resource "EnvParam=${ENV_PARAM}" --force --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  2>&1 | tee "${DEPLOY_LOG}"
grep -Eq 'Summary: 1 imported,' "${DEPLOY_LOG}" || { echo "FAIL: EnvParam was not re-imported" >&2; exit 1; }
assert_dependencies import
echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${DEPLOY_LOG}"
if grep -q 'ProdOnlyParam' "${DEPLOY_LOG}"; then
  echo "FAIL: destroy still references a condition-false parameter (#8226)" >&2
  exit 1
fi

assert_gone "queue ${QUEUE_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
assert_gone "parameter ${ENV_PARAM} still exists after destroy" aws ssm get-parameter --name "${ENV_PARAM}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: queue, parameters, and cdkd state removed"

echo "[verify] PASS — raw-CFn Parameters/Conditions diff-deploy parity (#1027) + condition-false output skip (#1028), all 5 phases passed"
