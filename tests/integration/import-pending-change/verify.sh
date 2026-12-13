#!/usr/bin/env bash
#
# End-to-end real-AWS validation that a plain `cdkd import --resource` of a
# resource AWS holds differently from the template records AWS's value, so
# `cdkd diff` shows the template's change and `cdkd deploy` applies it
# (issue #8212).
#
# Flow:
#   1. Build cdkd; install the fixture's deps.
#   2. Pre-flight: no cdkd state, no queue of the fixed name.
#   3. `cdkd deploy` WITHOUT CDKD_TEST_UPDATE: VisibilityTimeout 30.
#   4. `cdkd state orphan --resource PendingQueue --force`: the queue stays.
#   5. `cdkd import --resource PendingQueue=<url> --yes` WITH
#      CDKD_TEST_UPDATE=true (the template now says 45). The import names the
#      queue and the property; state records 30, the value AWS holds.
#   6. `cdkd diff` shows PendingQueue as an UPDATE, and only that.
#   7. `cdkd deploy` applies it: AWS holds 45, and the next diff is clean.
#   8. `cdkd destroy --force`; gone-probes for both queues and the state file.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/import-pending-change"
CLI="node ${REPO_ROOT}/dist/cli.js"

STACK="CdkdImportPendingChangeExample"
QUEUE_ID="PendingQueue"
ANCHOR_ID="AnchorQueue"
QUEUE_NAME="cdkd-integ-import-pending-${REGION}"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-import-pending-change.XXXXXX")"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# Between step 4 and step 5 the queue is in no state record, so a failure there
# leaves it to the name sweep below. The anchor queue's name is generated; it
# is destroyed through the state record, which holds it throughout.
# Armed only once the pre-flight proved neither the state record nor the
# fixed-name queue existed before this run: a cleanup before that point would
# destroy someone else's stack or queue.
CLEANUP_ARMED=0
cleanup() {
  rc=$?
  set +eu
  if [ "${CLEANUP_ARMED}" -ne 1 ]; then
    rm -rf "${WORK}"
    exit "${rc}"
  fi
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
  fi
  if [ -f "${REPO_ROOT}/dist/cli.js" ] && aws s3api head-object \
      --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: cdkd destroy ${STACK}"
    (cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1) || true
  fi
  LEFT_URL="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
  if [ -n "${LEFT_URL}" ] && [ "${LEFT_URL}" != "None" ]; then
    echo "[verify] cleanup: deleting leftover queue ${QUEUE_NAME}"
    aws sqs delete-queue --queue-url "${LEFT_URL}" --region "${REGION}" || true
  fi
  rm -rf "${WORK}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

live_visibility_timeout() {
  aws sqs get-queue-attributes --queue-url "$1" --attribute-names VisibilityTimeout \
    --region "${REGION}" --query 'Attributes.VisibilityTimeout' --output text
}

# Prints the `cdkd diff --json` verdict for this stack: `undetermined: ...`,
# `no-change`, or the sorted `logicalId:changeType` list of changed resources.
diff_verdict() {
  python3 -c '
import json, sys
try:
    payload = json.load(open(sys.argv[1]))
except Exception as exc:  # noqa: BLE001 - any parse failure is undetermined
    print("undetermined: %s" % exc)
    sys.exit(0)
if not isinstance(payload, list) or not payload:
    print("undetermined: empty diff payload")
    sys.exit(0)
changes = sorted(
    "%s:%s" % (change.get("logicalId", ""), change.get("changeType", ""))
    for node in payload
    for change in node.get("changes", [])
)
print(" ".join(changes) if changes else "no-change")
' "$1"
}

# Prints `<properties.VisibilityTimeout> <observedProperties.VisibilityTimeout>`
# of the queue's state record, read by its synthesized logical id.
recorded_visibility_timeouts() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/state.json" --region "${REGION}" >/dev/null || return 1
  python3 -c '
import json, sys
record = json.load(open(sys.argv[1]))["resources"].get(sys.argv[2])
if record is None:
    print("missing missing")
    sys.exit(0)
print(record.get("properties", {}).get("VisibilityTimeout"), (record.get("observedProperties") or {}).get("VisibilityTimeout"))
' "${WORK}/state.json" "${QUEUE_ID}"
}

echo "[verify] step 1: install + build cdkd, install fixture deps"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
(cd "${TEST_DIR}" && { [ -d node_modules/aws-cdk-lib ] || npm install; })
echo "[verify] step 1 ok"

echo "[verify] step 2: pre-flight orphan scan"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"; then
  echo "[verify] FAIL: cdkd state ${STATE_KEY} already exists — clean up first"
  exit 1
fi
if ! gone_probe aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"; then
  echo "[verify] FAIL: queue ${QUEUE_NAME} already exists — clean up first"
  exit 1
fi
CLEANUP_ARMED=1

echo "[verify] step 3: cdkd deploy WITHOUT the template change (VisibilityTimeout 30)"
(cd "${TEST_DIR}" && env -u CDKD_TEST_UPDATE ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}")
QUEUE_URL="$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text)"
LIVE_BEFORE="$(live_visibility_timeout "${QUEUE_URL}")"
if [ "${LIVE_BEFORE}" != "30" ]; then
  echo "[verify] FAIL: after the first deploy the queue's VisibilityTimeout is '${LIVE_BEFORE}', expected 30"
  exit 1
fi
ANCHOR_URL="$(python3 -c '
import json, sys
print(json.load(open(sys.argv[1]))["resources"][sys.argv[2]]["physicalId"])
' <(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}") "${ANCHOR_ID}")"
echo "[verify] step 3 ok: ${QUEUE_URL} holds 30; anchor ${ANCHOR_URL}"

echo "[verify] step 4: cdkd state orphan --resource ${QUEUE_ID}"
(cd "${TEST_DIR}" && ${CLI} state orphan "${STACK}" --resource "${QUEUE_ID}" --state-bucket "${STATE_BUCKET}" --force)
if [ "$(recorded_visibility_timeouts)" != "missing missing" ]; then
  echo "[verify] FAIL: ${QUEUE_ID} is still in state after the orphan"
  exit 1
fi
echo "[verify] step 4 ok: ${QUEUE_ID} left state, the queue stays"

echo "[verify] step 5: cdkd import --resource WITH the template change (45)"
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --resource "${QUEUE_ID}=${QUEUE_URL}" \
  --yes) 2>&1 | tee "${WORK}/import.log"
PLAIN_IMPORT="$(sed 's/\x1b\[[0-9;]*m//g' "${WORK}/import.log")"
# Sentinel: the import's own summary line, independent of the #8212 line.
if ! grep -qE '^Summary: ' <<<"${PLAIN_IMPORT}"; then
  echo "[verify] FAIL: the import printed no 'Summary:' line (its wording changed?)"
  exit 1
fi
if ! grep -qF "${QUEUE_ID} (VisibilityTimeout)" <<<"${PLAIN_IMPORT}"; then
  echo "[verify] FAIL: the import did not name ${QUEUE_ID} (VisibilityTimeout) as differing from the template (issue #8212)"
  exit 1
fi
RECORDED="$(recorded_visibility_timeouts)"
if [ "${RECORDED}" != "30 30" ]; then
  echo "[verify] FAIL: state records properties/observed VisibilityTimeout '${RECORDED}', expected '30 30' (issue #8212)"
  exit 1
fi
echo "[verify] step 5 ok: state records 30, the value AWS holds"

echo "[verify] step 6: cdkd diff shows the pending change"
set +e
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --json) > "${WORK}/diff1.json" 2>"${WORK}/diff1.err"
DIFF_RC=$?
set -e
DIFF1="$(diff_verdict "${WORK}/diff1.json")"
if [ "${DIFF_RC}" -ne 0 ] || [ "${DIFF1}" != "${QUEUE_ID}:UPDATE" ]; then
  tail -20 "${WORK}/diff1.err" >&2 || true
  echo "[verify] FAIL: after the import cdkd diff reported '${DIFF1}' (exit ${DIFF_RC}); expected only '${QUEUE_ID}:UPDATE' (issue #8212)"
  exit 1
fi
echo "[verify] step 6 ok: ${DIFF1}"

echo "[verify] step 7: cdkd deploy applies it"
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}")
LIVE_AFTER="$(live_visibility_timeout "${QUEUE_URL}")"
if [ "${LIVE_AFTER}" != "45" ]; then
  echo "[verify] FAIL: after cdkd deploy the queue's VisibilityTimeout is '${LIVE_AFTER}', expected 45 (issue #8212)"
  exit 1
fi
set +e
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --json) > "${WORK}/diff2.json" 2>"${WORK}/diff2.err"
DIFF2_RC=$?
set -e
DIFF2="$(diff_verdict "${WORK}/diff2.json")"
if [ "${DIFF2_RC}" -ne 0 ] || [ "${DIFF2}" != "no-change" ]; then
  tail -20 "${WORK}/diff2.err" >&2 || true
  echo "[verify] FAIL: after the deploy cdkd diff reported '${DIFF2}' (exit ${DIFF2_RC}), expected no-change"
  exit 1
fi
(cd "${TEST_DIR}" && ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}")
echo "[verify] step 7 ok: AWS holds 45; diff and drift clean"

echo "[verify] step 8: cdkd destroy --force"
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
assert_gone "queue ${QUEUE_NAME} still exists after destroy" aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}"
assert_gone "anchor queue still exists after destroy" aws sqs get-queue-attributes --queue-url "${ANCHOR_URL}" --region "${REGION}"
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
echo "[verify] step 8 ok: both queues and the state gone"

trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS — a plain import records AWS's value, so the template's change shows in diff and deploys"
