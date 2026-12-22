#!/usr/bin/env bash
set -euo pipefail

# The `aws` first-arg guard stops a forgotten description turning "command not found" into a
# passing "gone" check.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

STACK="CdkdRollbackSqsCooldownExample"
QUEUE_X_NAME="${STACK}-queue-x"
QUEUE_Y_NAME="${STACK}-queue-y"
FAILING_QUEUE_NAME="${STACK}-failing-queue"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/rollback-sqs-cooldown"
CLI="node ${REPO_ROOT}/dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET env var is required"
  exit 1
fi

STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

state_resource_count() { # usage: state_resource_count
  local body
  if ! body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)"; then
    echo "gone"
    return 0
  fi
  echo "${body}" | jq '(.resources // {}) | length'
}

aggressive_cleanup() {
  echo "[verify] aggressive cleanup: sweeping any fixture orphans"
  (
  set +eu
  local name q_url
  for name in "${QUEUE_X_NAME}" "${QUEUE_Y_NAME}" "${FAILING_QUEUE_NAME}"; do
    q_url="$(aws sqs get-queue-url --queue-name "${name}" --region "${REGION}" \
      --query 'QueueUrl' --output text 2>/dev/null || true)"
    if [ -n "${q_url}" ] && [ "${q_url}" != "None" ]; then
      aws sqs delete-queue --queue-url "${q_url}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  )
}

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${STACK}"
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    aggressive_cleanup
  fi
  echo "[verify] cleanup: remove sidecars"
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 1: install + build cdkd (root) + fixture deps"
(cd "${REPO_ROOT}" && CI=true pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi

echo "[verify] step 2: deploy ${STACK} v1 (clean, queue suffix x)"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"

if ! aws sqs get-queue-url --queue-name "${QUEUE_X_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${QUEUE_X_NAME} missing after the v1 deploy"
  exit 1
fi
V1_COUNT="$(state_resource_count)"
if [ "${V1_COUNT}" != "1" ]; then
  echo "[verify] FAIL: v1 state records ${V1_COUNT} resource(s) (expected 1: NamedQueue)"
  exit 1
fi
echo "[verify] step 2 ok: v1 deployed, ${QUEUE_X_NAME} exists, state has 1 resource"

echo "[verify] step 3: deploy with QUEUE_SUFFIX=y + INJECT_FAIL --no-rollback --force-stateful-recreation (expect FAILURE after the replacement)"
set +e
QUEUE_SUFFIX=y INJECT_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback --force-stateful-recreation > /tmp/rollback-sqs-replace.log 2>&1
REPLACE_RC=$?
set -e
sed 's/^/  /' /tmp/rollback-sqs-replace.log || true
if [ "${REPLACE_RC}" -eq 0 ]; then
  echo "[verify] FAIL: QUEUE_SUFFIX=y --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null 2>&1; then
  echo "[verify] FAIL: no rollback journal after the replacement deploy"
  exit 1
fi
if ! aws sqs get-queue-url --queue-name "${QUEUE_Y_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${QUEUE_Y_NAME} missing — the replacement did not land"
  exit 1
fi
if ! awk 'index($0, "Old NamedQueue (") && index($0, "was not deleted: the deploy failed first") && index($0, "cdkd keeps it in state, and the next deploy deletes it") { found = 1 } END { exit !found }' \
  /tmp/rollback-sqs-replace.log; then
  echo "[verify] FAIL: the replacement deploy has no 'Old NamedQueue (...) was not deleted: the deploy failed first ... cdkd keeps it in state' line (the old queue was deleted inline, kept untracked, or the wording drifted)"
  exit 1
fi
if ! aws sqs get-queue-url --queue-name "${QUEUE_X_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: old ${QUEUE_X_NAME} is not live after the failed replacement deploy (its delete must wait for a successful deploy)"
  exit 1
fi
X_SUPERSEDED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '[(.supersededResources // [])[] | select(.logicalId == "NamedQueue") | .state.physicalId] | join(",")')"
case "${X_SUPERSEDED}" in
  *,*|"") echo "[verify] FAIL: state records superseded NamedQueue entries '${X_SUPERSEDED}' (expected exactly the old ${QUEUE_X_NAME})"; exit 1 ;;
  */"${QUEUE_X_NAME}") ;;
  *) echo "[verify] FAIL: state's superseded NamedQueue entry is ${X_SUPERSEDED} (expected the old ${QUEUE_X_NAME})"; exit 1 ;;
esac
# Delete the kept old queue out of band: rollback re-creates it only once AWS reports it gone.
# DeleteQueue is eventually consistent, so poll.
X_URL="$(aws sqs get-queue-url --queue-name "${QUEUE_X_NAME}" --region "${REGION}" --query QueueUrl --output text)"
aws sqs delete-queue --queue-url "${X_URL}" --region "${REGION}"
X_GONE=false
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if gone_probe aws sqs get-queue-url --queue-name "${QUEUE_X_NAME}" --region "${REGION}"; then
    X_GONE=true
    break
  fi
  sleep 2
done
if [ "${X_GONE}" != "true" ]; then
  echo "[verify] FAIL: old ${QUEUE_X_NAME} still resolvable ~20s after the fixture deleted it"
  exit 1
fi
echo "[verify] step 3 ok: replacement landed (y created, x kept as superseded, then deleted out of band — cooldown running), journal present"

echo "[verify] step 4: cdkd rollback ${STACK} --force --verbose immediately (expect the re-create to retry through QueueDeletedRecently, exit 0)"
# Echo the output before asserting the exit code, or `set -e` loses a failing rollback's log.
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force --verbose > /tmp/rollback-sqs-rb.log 2>&1
RB_RC=$?
set -e
sed 's/^/  /' /tmp/rollback-sqs-rb.log || true
if [ "${RB_RC}" -ne 0 ]; then
  echo "[verify] FAIL: cooldown reverse-replacement rollback exited ${RB_RC} (output above)"
  exit 1
fi
if ! grep -qi 'reverse-replace\|Reversing replacement' /tmp/rollback-sqs-rb.log; then
  echo "[verify] FAIL: rollback output does not mention the reverse-replacement"
  exit 1
fi
if ! awk 'index($0, "Rollback: the old resource of NamedQueue (") && index($0, "is gone — re-creating it") { found = 1 } END { exit !found }' \
  /tmp/rollback-sqs-rb.log; then
  echo "[verify] FAIL: rollback output has no 'Rollback: the old resource of NamedQueue (...) is gone — re-creating it' line (it re-adopted, or the wording drifted)"
  exit 1
fi
if ! grep -qiE 'QueueDeletedRecently|wait 60 seconds|deleted recently' /tmp/rollback-sqs-rb.log; then
  echo "[verify] FAIL: rollback output shows no QueueDeletedRecently cooldown retry — the #1206 path was not exercised"
  exit 1
fi
if ! aws sqs get-queue-url --queue-name "${QUEUE_X_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${QUEUE_X_NAME} was not re-created by the reverse-replacement"
  exit 1
fi
assert_gone "new ${QUEUE_Y_NAME} still exists — the reverse-replacement did not delete it" \
  aws sqs get-queue-url --queue-name "${QUEUE_Y_NAME}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the reverse-replacement rollback"
  exit 1
fi
RB_COUNT="$(state_resource_count)"
if [ "${RB_COUNT}" != "1" ]; then
  echo "[verify] FAIL: post-rollback state records ${RB_COUNT} resource(s) (expected 1)"
  exit 1
fi
RB_SUPERSEDED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq '[(.supersededResources // [])[] | select(.logicalId == "NamedQueue")] | length')"
if [ "${RB_SUPERSEDED}" != "0" ]; then
  echo "[verify] FAIL: post-rollback state still records ${RB_SUPERSEDED} superseded NamedQueue entr(y/ies) (expected 0: the re-created ${QUEUE_X_NAME} is the record's)"
  exit 1
fi
echo "[verify] step 4 ok: cooldown retried, x re-created, y deleted, journal gone"

echo "[verify] step 5: deploy with INJECT_FAIL WITHOUT --no-rollback (expect FAILURE + clean automatic rollback)"
set +e
INJECT_FAIL=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > /tmp/rollback-sqs-autorb.log 2>&1
AUTORB_RC=$?
set -e
sed 's/^/  /' /tmp/rollback-sqs-autorb.log || true
if [ "${AUTORB_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_FAIL deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! grep -qF -- 'FailingQueue (AWS::SQS::Queue): the failed CREATE recorded no physical id' /tmp/rollback-sqs-autorb.log; then
  echo "[verify] FAIL: deploy output missing the 'FailingQueue (AWS::SQS::Queue): the failed CREATE recorded no physical id' warning of the clean automatic rollback"
  exit 1
fi
if grep -qi 'automatic rollback restored the pre-deploy state' /tmp/rollback-sqs-autorb.log; then
  echo "[verify] FAIL: deploy output prints the --revert-failed guidance although the failed CREATE recorded no physical id (go-to-k/cdkd#6204)"
  exit 1
fi
assert_gone "FailingQueue ${FAILING_QUEUE_NAME} exists — the injected CreateQueue should have been rejected" \
  aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}" --region "${REGION}"

echo "[verify] step 5a: assert the journal survived as the failed-only shape (raw S3 read)"
JOURNAL_BODY="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
J_SEGS="$(echo "${JOURNAL_BODY}" | jq '.segments | length')"
J_REASON="$(echo "${JOURNAL_BODY}" | jq -r '.segments[-1].reason')"
J_OPS_LEN="$(echo "${JOURNAL_BODY}" | jq '.segments[-1].operations | length')"
J_FAILED_ID="$(echo "${JOURNAL_BODY}" | jq -r '.segments[-1].failedOperations[0].logicalId')"
if [ "${J_SEGS}" != "1" ] || [ "${J_REASON}" != "auto-rollback-clean" ] || [ "${J_OPS_LEN}" != "0" ] || [ "${J_FAILED_ID}" != "FailingQueue" ]; then
  echo "[verify] FAIL: journal shape wrong (segments=${J_SEGS} reason=${J_REASON} ops=${J_OPS_LEN} failedId=${J_FAILED_ID}; expected 1 / auto-rollback-clean / 0 / FailingQueue)"
  exit 1
fi
echo "[verify] step 5 ok: clean auto-rollback retained the failed-only journal (auto-rollback-clean, operations=[], failedOperations=[FailingQueue])"

echo "[verify] step 6: next deploy (re-run the failing deploy) must print NO --revert-failed note, and must keep the older failed-only segment"
set +e
INJECT_FAIL=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > /tmp/rollback-sqs-note.log 2>&1
NOTE_RC=$?
set -e
sed 's/^/  /' /tmp/rollback-sqs-note.log || true
if [ "${NOTE_RC}" -eq 0 ]; then
  echo "[verify] FAIL: second INJECT_FAIL deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! grep -qF -- 'FailingQueue (AWS::SQS::Queue): the failed CREATE recorded no physical id' /tmp/rollback-sqs-note.log; then
  echo "[verify] FAIL: the second INJECT_FAIL deploy has no 'FailingQueue (AWS::SQS::Queue): the failed CREATE recorded no physical id' warning (it failed elsewhere, or the wording drifted)"
  exit 1
fi
if grep -qi 'failed and was automatically rolled back' /tmp/rollback-sqs-note.log; then
  echo "[verify] FAIL: next deploy printed the failed-only --revert-failed note although the kept failed CREATE has no physical id (go-to-k/cdkd#6204)"
  exit 1
fi
JOURNAL2_BODY="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
J2_SEGS="$(echo "${JOURNAL2_BODY}" | jq '.segments | length')"
J2_NONEMPTY_OPS="$(echo "${JOURNAL2_BODY}" | jq '[.segments[].operations | length] | map(select(. != 0)) | length')"
if [ "${J2_SEGS}" != "2" ] || [ "${J2_NONEMPTY_OPS}" != "0" ]; then
  echo "[verify] FAIL: journal after the 2nd clean auto-rollback should hold 2 failed-only segments (got segments=${J2_SEGS}, segments-with-ops=${J2_NONEMPTY_OPS}) — the older segment must be preserved (PR #1216)"
  exit 1
fi
echo "[verify] step 6 ok: the next deploy printed no --revert-failed note (nothing to revert); older journal segment preserved (2 failed-only segments)"

echo "[verify] step 7: cdkd rollback ${STACK} --force --revert-failed (expect the #1198 skip-with-warning; exit 0 or 2)"
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force --revert-failed > /tmp/rollback-sqs-revertfailed.log 2>&1
RF_RC=$?
set -e
sed 's/^/  /' /tmp/rollback-sqs-revertfailed.log || true
if [ "${RF_RC}" -ne 0 ] && [ "${RF_RC}" -ne 2 ]; then
  echo "[verify] FAIL: rollback --revert-failed exited ${RF_RC} (expected 0, or 2 for the skipped-operations partial result)"
  exit 1
fi
if ! grep -qi 'recorded no physical id' /tmp/rollback-sqs-revertfailed.log; then
  echo "[verify] FAIL: rollback output missing the #1198 physical-id-less failed-CREATE skip warning"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after --revert-failed consumed it"
  exit 1
fi
if ! aws sqs get-queue-url --queue-name "${QUEUE_X_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${QUEUE_X_NAME} disappeared during --revert-failed (it must stay untouched)"
  exit 1
fi
echo "[verify] step 7 ok: --revert-failed consumed the journal (skip-with-warning, rc=${RF_RC})"

echo "[verify] step 8: re-create the failing state (INJECT_FAIL deploy)"
set +e
INJECT_FAIL=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > /tmp/rollback-sqs-refail.log 2>&1
REFAIL_RC=$?
set -e
sed 's/^/  /' /tmp/rollback-sqs-refail.log || true
if [ "${REFAIL_RC}" -eq 0 ]; then
  echo "[verify] FAIL: third INJECT_FAIL deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null 2>&1; then
  echo "[verify] FAIL: no retained journal after re-creating the failing state"
  exit 1
fi
echo "[verify] step 8 ok: failing state re-created, journal retained"

echo "[verify] step 9: NO-CHANGE fix-forward deploy (bad resource removed) must clear the journal (PR #1212 regression)"
set +e
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > /tmp/rollback-sqs-fixforward.log 2>&1
FF_RC=$?
set -e
sed 's/^/  /' /tmp/rollback-sqs-fixforward.log || true
if [ "${FF_RC}" -ne 0 ]; then
  echo "[verify] FAIL: fix-forward deploy exited ${FF_RC} (output above)"
  exit 1
fi
if ! grep -qi 'No changes detected' /tmp/rollback-sqs-fixforward.log; then
  echo "[verify] FAIL: fix-forward deploy was not the no-change path — the #1212 regression is not being exercised"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: journal still present after the no-change fix-forward deploy (the PR #1212 gap)"
  exit 1
fi
echo "[verify] step 9 ok: no-change deploy cleared the journal"

echo "[verify] step 10: one more clean deploy must NOT print the journal note"
set +e
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > /tmp/rollback-sqs-clean.log 2>&1
CLEAN_RC=$?
set -e
sed 's/^/  /' /tmp/rollback-sqs-clean.log || true
if [ "${CLEAN_RC}" -ne 0 ]; then
  echo "[verify] FAIL: final clean deploy exited ${CLEAN_RC} (output above)"
  exit 1
fi
if grep -qi 'automatically rolled back\|revert-failed' /tmp/rollback-sqs-clean.log; then
  echo "[verify] FAIL: the journal note survived the fix-forward deploy"
  exit 1
fi
if ! aws sqs get-queue-url --queue-name "${QUEUE_X_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${QUEUE_X_NAME} is gone after the clean deploys (a superseded entry's delete reached the live queue?)"
  exit 1
fi
echo "[verify] step 10 ok: note cleared, ${QUEUE_X_NAME} still live"

echo "[verify] step 11: cdkd destroy ${STACK} --force"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force

echo "[verify] step 11a: assert destroy is clean (state gone, 0 orphans)"
assert_gone "state.json still present after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "NamedQueue ${QUEUE_X_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${QUEUE_X_NAME}" --region "${REGION}"
assert_gone "old-replacement ${QUEUE_Y_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${QUEUE_Y_NAME}" --region "${REGION}"
assert_gone "FailingQueue ${FAILING_QUEUE_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}" --region "${REGION}"
echo "[verify] step 11a ok: destroy clean"

echo "[verify] step 12: cleanup — remove the events sidecars so the integ leaves nothing behind"
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
# `--recursive` is required: a delimited `s3 ls` shows only `PRE <region>/`, so the grep below
# could never match.
REMAINING="$(aws s3 ls "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive 2>&1 || true)"
if echo "${REMAINING}" | grep -E -q '\.(jsonl|json)$'; then
  echo "[verify] FAIL: sidecar not fully removed for ${STACK}:"
  echo "${REMAINING}" | sed 's/^/  /'
  exit 1
fi
echo "[verify] step 12 ok: sidecars removed"

trap - EXIT INT TERM
echo "[verify] PASS"
