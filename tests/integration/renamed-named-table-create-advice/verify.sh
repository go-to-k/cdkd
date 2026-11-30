#!/usr/bin/env bash
# verify.sh — go-to-k/cdkd#7367: a create AWS refused for a taken name made
# nothing, so no advice tells the operator to delete what was "partially
# created" (the stack's own table, after a construct rename).
#
# Phases:
#   1. Deploy the table as `TableA` (explicit tableName) and put one item.
#   2. Deploy again with CDKD_TEST_RENAME=1 (construct id `TableB`, same
#      tableName). Expect FAILURE: DynamoDB refuses the create of TableB, the
#      automatic rollback has nothing to undo, and its settle line for TableB
#      says nothing was created and names TableA as the holder not to delete.
#      The old "if it was partially created in AWS, delete it manually" advice
#      is absent. The journaled failed op carries nameTakenAtCreate and
#      nameHeldBy.
#   3. `cdkd rollback` with no --force on a non-TTY stdin prints the plan and
#      refuses (nothing changes): TableB's left-as-is line carries the same
#      advice and no "pass --revert-failed" suggestion.
#   4. `cdkd rollback --force --revert-failed`: exit 0 (TableA holds the name,
#      so nothing was created and nothing is a skipped op); the plan's skip row
#      and the replay's line carry the advice, the old wording is absent.
#   5. The table and its item survived every phase, and state still records
#      TableA.
#   6. Destroy (TableA app); the table and the state are gone.
#
# Required env vars: STATE_BUCKET; AWS_REGION (defaults us-east-1).
# Expected runtime: ~3 min (two table creates + one delete).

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

STACK="CdkdRenamedNamedTable"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
TABLE_NAME="cdkd-renamed-named-table"
ITEM_PK="survivor-7367"
OLD_ADVICE="if it was partially created in AWS, delete it manually"
NEW_ADVICE="AWS refused its create because another resource already holds its name, so nothing was created"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/renamed-named-table.XXXXXX")"

strip_ansi() { # usage: strip_ansi <raw log> <plain log>
  sed $'s/\x1b\\[[0-9;]*m//g' "$1" > "$2"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws dynamodb delete-table --table-name "${TABLE_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

on_exit() {
  cleanup
  rm -rf "${LOG_DIR}"
}

trap on_exit EXIT
trap '(exit 130); on_exit; exit 130' INT
trap '(exit 143); on_exit; exit 143' TERM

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
# delete-table returns while the table is DELETING: wait for it to go.
aws dynamodb wait table-not-exists --table-name "${TABLE_NAME}" --region "${REGION}"

# The plain line of <log> that starts with "<logical id> (AWS::DynamoDB::Table)",
# or empty. The prefix is the SENTINEL: it proves the settle reached TableB
# whatever the advice after it says.
settle_line() { # usage: settle_line <plain log> <logical id>
  grep -F -- "$2 (AWS::DynamoDB::Table):" "$1" || true
}

# --- Phase 1: deploy TableA + put an item -----------------------------
echo "==> Phase 1: deploy the table as TableA"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
aws dynamodb put-item --table-name "${TABLE_NAME}" --region "${REGION}" \
  --item "{\"pk\":{\"S\":\"${ITEM_PK}\"}}"
TABLE_A_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::DynamoDB::Table") | .key')"
case "${TABLE_A_ID}" in
  TableA*) ;;
  *) echo "FAIL: premise: state records no TableA* table (got '${TABLE_A_ID}')" >&2; exit 1 ;;
esac
echo "    ${TABLE_A_ID} deployed, item ${ITEM_PK} written"

# --- Phase 2: rename the construct; the create of TableB must fail ----
echo "==> Phase 2: deploy with CDKD_TEST_RENAME=1 (expect FAILURE: the name is TableA's)"
P2_RC=0
CDKD_TEST_RENAME=1 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${LOG_DIR}/p2.raw" 2>&1 || P2_RC=$?
strip_ansi "${LOG_DIR}/p2.raw" "${LOG_DIR}/p2.log"
sed 's/^/  /' "${LOG_DIR}/p2.log" || true
if [ "${P2_RC}" -eq 0 ]; then
  echo "FAIL: phase 2: the renamed deploy SUCCEEDED — DynamoDB was meant to refuse the taken name" >&2
  exit 1
fi
FAILED_OP="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - \
  | jq -c '[.segments[-1].failedOperations[]? | select(.logicalId | startswith("TableB"))] | first // empty')"
if [ -z "${FAILED_OP}" ]; then
  echo "FAIL: phase 2: the rollback journal holds no failed TableB* op" >&2
  exit 1
fi
TABLE_B_ID="$(jq -r '.logicalId' <<<"${FAILED_OP}")"
if ! grep -qF -- "Failed to create ${TABLE_B_ID}" "${LOG_DIR}/p2.log" || ! grep -qi 'already exists' "${LOG_DIR}/p2.log"; then
  echo "FAIL: premise: phase 2 did not fail on ${TABLE_B_ID}'s create with 'already exists'" >&2
  exit 1
fi
if [ "$(jq -r '.nameTakenAtCreate // false' <<<"${FAILED_OP}")" != "true" ] \
  || [ "$(jq -r '.nameHeldBy // ""' <<<"${FAILED_OP}")" != "${TABLE_A_ID}" ]; then
  echo "FAIL: phase 2: the journaled op lacks nameTakenAtCreate / nameHeldBy=${TABLE_A_ID}: ${FAILED_OP}" >&2
  exit 1
fi
P2_LINE="$(settle_line "${LOG_DIR}/p2.log" "${TABLE_B_ID}")"
if [ -z "${P2_LINE}" ]; then
  echo "FAIL: phase 2: no '${TABLE_B_ID} (AWS::DynamoDB::Table):' settle line (the settle printed nothing for it)" >&2
  exit 1
fi
if ! grep -qF -- "${NEW_ADVICE}" <<<"${P2_LINE}" \
  || ! grep -qF -- "This stack's ${TABLE_A_ID} holds that name" <<<"${P2_LINE}" \
  || ! grep -qF -- "Do not delete or import that resource" <<<"${P2_LINE}"; then
  echo "FAIL: phase 2: the settle line for ${TABLE_B_ID} lacks the name-taken advice (or the wording drifted): ${P2_LINE}" >&2
  exit 1
fi
if grep -qF -- "${OLD_ADVICE}" "${LOG_DIR}/p2.log"; then
  echo "FAIL: phase 2: the deploy still prints '${OLD_ADVICE}' (go-to-k/cdkd#7367)" >&2
  exit 1
fi
echo "    ${TABLE_B_ID} refused; the settle names ${TABLE_A_ID} as the holder, no manual-delete advice"

# --- Phase 3: `cdkd rollback` plan (non-TTY, no --force: refuses) -----
echo "==> Phase 3: cdkd rollback without --force (prints the plan, then refuses on a non-TTY)"
P3_RC=0
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  > "${LOG_DIR}/p3.raw" 2>&1 < /dev/null || P3_RC=$?
strip_ansi "${LOG_DIR}/p3.raw" "${LOG_DIR}/p3.log"
sed 's/^/  /' "${LOG_DIR}/p3.log" || true
if [ "${P3_RC}" -eq 0 ]; then
  echo "FAIL: phase 3: the rollback without --force exited 0 on a non-TTY stdin (expected the confirmation refusal)" >&2
  exit 1
fi
# The refusal, not some other failure, ended it: the plan above was printed
# and nothing was rolled back.
if ! grep -qF -- "cannot run in a non-interactive environment" "${LOG_DIR}/p3.log"; then
  echo "FAIL: phase 3: the rollback failed without the non-TTY confirmation refusal (or its wording drifted)" >&2
  exit 1
fi
P3_LINE="$(grep -F -- "(left as-is) ${TABLE_B_ID} (AWS::DynamoDB::Table)" "${LOG_DIR}/p3.log" || true)"
if [ -z "${P3_LINE}" ]; then
  echo "FAIL: phase 3: the plan has no '(left as-is) ${TABLE_B_ID}' row" >&2
  exit 1
fi
if ! grep -qF -- "${NEW_ADVICE}" <<<"${P3_LINE}" || grep -qF -- "pass --revert-failed" <<<"${P3_LINE}"; then
  echo "FAIL: phase 3: the left-as-is row for ${TABLE_B_ID} lacks the advice or still suggests --revert-failed: ${P3_LINE}" >&2
  exit 1
fi
echo "    the plan leaves ${TABLE_B_ID} as-is with the name-taken advice"

# --- Phase 4: `cdkd rollback --force --revert-failed` -----------------
echo "==> Phase 4: cdkd rollback --force --revert-failed (expect exit 0: nothing was created, nothing to skip)"
P4_RC=0
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --revert-failed \
  > "${LOG_DIR}/p4.raw" 2>&1 || P4_RC=$?
strip_ansi "${LOG_DIR}/p4.raw" "${LOG_DIR}/p4.log"
sed 's/^/  /' "${LOG_DIR}/p4.log" || true
if [ "${P4_RC}" -ne 0 ]; then
  echo "FAIL: phase 4: the rollback exited ${P4_RC} (expected 0: a create refused for a name the stack's own TableA holds is no skipped op)" >&2
  exit 1
fi
P4_ROW="$(grep -F -- "- skip     ${TABLE_B_ID} (AWS::DynamoDB::Table)" "${LOG_DIR}/p4.log" || true)"
P4_WARN="$(grep -F -- "Rollback: failed CREATE of ${TABLE_B_ID} (AWS::DynamoDB::Table)" "${LOG_DIR}/p4.log" || true)"
if [ -z "${P4_ROW}" ] || [ -z "${P4_WARN}" ]; then
  echo "FAIL: phase 4: no plan skip row or replay line for ${TABLE_B_ID} (the op was not reached, or the wording drifted)" >&2
  exit 1
fi
for line in "${P4_ROW}" "${P4_WARN}"; do
  if ! grep -qF -- "${NEW_ADVICE}" <<<"${line}" || ! grep -qF -- "This stack's ${TABLE_A_ID} holds that name" <<<"${line}"; then
    echo "FAIL: phase 4: a ${TABLE_B_ID} line lacks the name-taken advice: ${line}" >&2
    exit 1
  fi
done
if grep -qF -- "partially created" "${LOG_DIR}/p4.log"; then
  echo "FAIL: phase 4: the rollback still prints 'partially created' advice (go-to-k/cdkd#7367)" >&2
  exit 1
fi
echo "    the revert skips ${TABLE_B_ID} with the name-taken advice"

# --- Phase 5: the table and its item survived ------------------------
echo "==> Phase 5: the table, its item and TableA's record survived"
ITEM="$(aws dynamodb get-item --table-name "${TABLE_NAME}" --region "${REGION}" \
  --key "{\"pk\":{\"S\":\"${ITEM_PK}\"}}" --query 'Item.pk.S' --output text)"
if [ "${ITEM}" != "${ITEM_PK}" ]; then
  echo "FAIL: phase 5: item ${ITEM_PK} is gone from ${TABLE_NAME} (got '${ITEM}')" >&2
  exit 1
fi
HAS_A="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq --arg id "${TABLE_A_ID}" '(.resources // {}) | has($id)')"
if [ "${HAS_A}" != "true" ]; then
  echo "FAIL: phase 5: state no longer records ${TABLE_A_ID}" >&2
  exit 1
fi
echo "    table, item and ${TABLE_A_ID}'s record intact"

# --- Phase 6: destroy --------------------------------------------------
echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "table ${TABLE_NAME} still exists straight after destroy returned" \
  aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    table and state gone"

echo "[verify] PASS — a create DynamoDB refused for a renamed construct's taken name gets name-taken advice (no manual delete) at the deploy settle and in cdkd rollback; table and item intact; destroy clean"
