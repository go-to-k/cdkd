#!/usr/bin/env bash
# verify.sh -- a rollback whose revert AWS refuses as an invalid request names
# the ways out (`cdkd deploy`, `--orphan`) instead of only "re-run the
# rollback" (issue #8470, a recurrence of #7747).
#
# Phases (stack CdkdRollbackInvalidRefusalExample: keyspace `Ks`, table `Tbl`):
#   1. Baseline deploy: Tbl has regular columns `name` and `score`.
#   2. `CDKD_TEST_UPDATE=fail deploy --no-rollback`: creates KMS key `Key`,
#      updates Tbl in place (adds column `tags`, encryption with Key), then the
#      `Failing` queue's create fails. The journal is kept.
#   3. `cdkd rollback --force`: Keyspaces refuses Tbl's revert ("Drop column is
#      not supported"), so Key is kept for Tbl. Exit 2, the journal kept, and
#      the messages name `cdkd deploy` and `--orphan Tbl`; neither says that a
#      re-run reverts Tbl or retries the rollback. Before #8470 both did.
#   4. `cdkd rollback --force --orphan Tbl`: Tbl is left with column `tags`,
#      Key is kept for it (#8469), exit 2, the journal gone.
#   5. Destroy; the keyspace is gone and Key is pending deletion.
#
# Then the same refusal inside a nested stack (issue #8488; stack
# CdkdRollbackInvalidRefusalNested, nested row `Child` holding keyspace `Ks`
# and table `Tbl`):
#   6. Baseline deploy.
#   7. `CDKD_TEST_UPDATE=fail deploy --no-rollback`: the child's Tbl gets column
#      `tags`, then the parent's `Failing` queue's create fails.
#   8. `cdkd rollback --force`: Keyspaces refuses the child's column drop, the
#      nested row fails, exit 2, and the tail names the child's refusal and a
#      deploy of the top-level stack, never "re-run the rollback to retry".
#   9. The named way out, `CDKD_TEST_UPDATE=forward deploy`, succeeds and
#      settles the journal.
#  10. Destroy; the keyspace is gone.
#
# Region: AWS_REGION (default us-east-1).
# SAFETY NOTE: every delete is scoped to this fixture's stack name, its fixed
# keyspace name, and the key id its own state recorded.
# Runs `cdkd rollback`, which reads the rollback journal: give it its own
# state bucket.
#
# Required env vars:
#   STATE_BUCKET -- cdkd state bucket (its own)
#   AWS_REGION   -- defaults to us-east-1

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

STACK="CdkdRollbackInvalidRefusalExample"
KEYSPACE="cdkd_integ_rollback_invalid"
NSTACK="CdkdRollbackInvalidRefusalNested"
NKEYSPACE="cdkd_integ_rollback_invalid_n"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
KEY_ID=""

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "[verify] FAIL: ${LOCAL_DIST} not found -- run 'vp run build' at the repo root first" >&2
  exit 1
fi

cleanup() {
  rc=$?
  echo "[verify] cleanup (rc=${rc})"
  (
  set +eu
  case "${STACK}" in
    CdkdRollbackInvalidRefusal?*) ;;
    *)
      echo "WARN: teardown sweep refused -- stack '${STACK}' is outside this fixture's scope" >&2
      exit 0
      ;;
  esac
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --region "${REGION}" --yes >/dev/null 2>&1 || true
  aws keyspaces delete-keyspace --keyspace-name "${KEYSPACE}" >/dev/null 2>&1 || true
  case "${NSTACK}" in
    CdkdRollbackInvalidRefusal?*)
      node "${LOCAL_DIST}" state destroy "${NSTACK}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes >/dev/null 2>&1 || true
      aws keyspaces delete-keyspace --keyspace-name "${NKEYSPACE}" >/dev/null 2>&1 || true
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/" --recursive --exclude '*' \
        --include "${NSTACK}/*" --include "${NSTACK}~*" >/dev/null 2>&1 || true
      ;;
    *) echo "WARN: teardown sweep refused -- stack '${NSTACK}' is outside this fixture's scope" >&2 ;;
  esac
  if [ -n "${KEY_ID}" ]; then
    aws kms schedule-key-deletion --key-id "${KEY_ID}" --pending-window-in-days 7 >/dev/null 2>&1 || true
  fi
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  )
  exit "${rc}"
}

if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "[verify] FAIL: s3://${STATE_BUCKET}/${STATE_KEY} already exists before the run -- nothing was touched" >&2
  exit 1
fi
if ! gone_probe aws keyspaces get-keyspace --keyspace-name "${KEYSPACE}"; then
  echo "[verify] FAIL: keyspace ${KEYSPACE} already exists before the run -- nothing was touched" >&2
  exit 1
fi

if ! gone_probe aws keyspaces get-keyspace --keyspace-name "${NKEYSPACE}"; then
  echo "[verify] FAIL: keyspace ${NKEYSPACE} already exists before the run -- nothing was touched" >&2
  exit 1
fi

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi

expect_eq() { # usage: expect_eq <what> <actual> <expected>
  if [ "$2" != "$3" ]; then
    echo "[verify] FAIL: $1: got '$2', expected '$3'" >&2
    exit 1
  fi
}

state_field() { # usage: state_field <jq path under .resources>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r ".resources$1"
}

# Tbl's live regular and key columns, sorted, space-separated.
table_columns() {
  aws keyspaces get-table --keyspace-name "${KEYSPACE}" --table-name items \
    --query "join(' ', sort(schemaDefinition.allColumns[].name || \`[]\`))" --output text
}

key_state() {
  aws kms describe-key --key-id "${KEY_ID}" --query 'KeyMetadata.KeyState' --output text
}

expect_line() { # usage: expect_line <what> <extended regex> <text>
  grep -qE -- "$2" <<<"$3" || { echo "[verify] FAIL: $1 (no line matching: $2)" >&2; exit 1; }
}
expect_no_line() { # usage: expect_no_line <what> <fixed string> <text>
  if grep -qF -- "$2" <<<"$3"; then
    echo "[verify] FAIL: $1 (found: $2)" >&2
    exit 1
  fi
}

# ---------------------------------------------------------------------------
# PHASE 1: baseline
# ---------------------------------------------------------------------------
echo "[verify] phase 1: baseline deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes </dev/null
expect_eq "baseline: Tbl's columns" "$(table_columns)" "id name score"
echo "[verify] phase 1 ok"

# ---------------------------------------------------------------------------
# PHASE 2: a failing --no-rollback deploy adds a column and moves Tbl onto Key
# ---------------------------------------------------------------------------
echo "[verify] phase 2: CDKD_TEST_UPDATE=fail deploy --no-rollback (expected to fail)"
set +e
d_out=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --no-rollback </dev/null 2>&1)
d_rc=$?
set -e
d_out="$(printf '%s' "${d_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${d_out}" | sed 's/^/  /'
if [ "${d_rc}" -eq 0 ]; then
  echo "[verify] FAIL: the failing deploy SUCCEEDED; the Failing queue's create should fail" >&2
  exit 1
fi
KEY_ID="$(state_field .Key.physicalId)"
if [ -z "${KEY_ID}" ] || [ "${KEY_ID}" = "null" ]; then
  KEY_ID=""
  echo "[verify] FAIL: the failing deploy recorded no Key" >&2
  exit 1
fi
expect_eq "after the failing deploy: Tbl's columns" "$(table_columns)" "id name score tags"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null \
  || { echo "[verify] FAIL: the --no-rollback deploy kept no journal" >&2; exit 1; }
echo "[verify] phase 2 ok: Key=${KEY_ID}"

# ---------------------------------------------------------------------------
# PHASE 3: cdkd rollback: Keyspaces refuses for good; the ways out are named
# ---------------------------------------------------------------------------
echo "[verify] phase 3: cdkd rollback --force (Tbl's revert refused for good)"
set +e
rb_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rb_rc=$?
set -e
rb_plain="$(printf '%s' "${rb_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rb_plain}" | sed 's/^/  /'
# Sentinels: the failure summary and AWS's own refusal (independent markers).
expect_line "no failure summary (wording drift?)" "Rollback completed with [0-9]+ failed operation" "${rb_plain}"
expect_line "Keyspaces did not refuse the column drop" "Drop column is not supported" "${rb_plain}"
expect_line "the kept Key's line does not name the refusal" \
  "Not deleting created Key yet: Tbl did not revert.*AWS refused the revert of Tbl as an invalid request" "${rb_plain}"
expect_no_line "the kept Key's line still promises a re-run reverts Tbl" \
  "reverts that resource first, then deletes it" "${rb_plain}"
expect_no_line "the summary still says re-run the rollback" "re-run the rollback to retry" "${rb_plain}"
expect_line "no deploy-forward command" "^Fix forward with: .*cdkd deploy .*${STACK}" "${rb_plain}"
expect_line "no --orphan command" "^Or orphan with: .*cdkd rollback .*${STACK}.* --orphan Tbl" "${rb_plain}"
expect_eq "cdkd rollback exit code (failed operations)" "${rb_rc}" "2"
expect_eq "after the rollback: Key is still recorded" "$(state_field .Key.physicalId)" "${KEY_ID}"
expect_eq "after the rollback: Key is still enabled" "$(key_state)" "Enabled"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null \
  || { echo "[verify] FAIL: the failed rollback dropped its journal" >&2; exit 1; }
echo "[verify] phase 3 ok"

# ---------------------------------------------------------------------------
# PHASE 4: the named way out: --orphan Tbl keeps Key for it
# ---------------------------------------------------------------------------
echo "[verify] phase 4: cdkd rollback --force --orphan Tbl"
set +e
ob_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force --orphan Tbl </dev/null 2>&1)
ob_rc=$?
set -e
ob_plain="$(printf '%s' "${ob_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${ob_plain}" | sed 's/^/  /'
expect_line "the rollback did not orphan Tbl (wording drift?)" "Leaving Tbl at its new state \(--orphan\)" "${ob_plain}"
expect_line "no warned keep of Key naming --orphan" "keeping created Key .*Tbl, left at the failed deploy's configuration by --orphan" "${ob_plain}"
expect_eq "cdkd rollback --orphan exit code (a skipped/unrecoverable operation)" "${ob_rc}" "2"
expect_eq "after --orphan: Tbl keeps the failed deploy's column" "$(table_columns)" "id name score tags"
expect_eq "after --orphan: Key is still enabled" "$(key_state)" "Enabled"
assert_gone "the --orphan rollback left its journal behind" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "[verify] phase 4 ok"

# ---------------------------------------------------------------------------
# PHASE 5: destroy
# ---------------------------------------------------------------------------
echo "[verify] phase 5: destroy ${STACK}"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null
gone=no
for _ in $(seq 1 60); do
  if gone_probe aws keyspaces get-keyspace --keyspace-name "${KEYSPACE}"; then gone=yes; break; fi
  sleep 5
done
expect_eq "keyspace ${KEYSPACE} gone after destroy" "${gone}" "yes"
expect_eq "Key after destroy" "$(key_state)" "PendingDeletion"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "journal ${JOURNAL_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
echo "[verify] phase 5 ok"

# ---------------------------------------------------------------------------
# PHASES 6-10: the same refusal inside a nested stack (#8488)
# ---------------------------------------------------------------------------
NJOURNAL_KEY="cdkd/${NSTACK}/${REGION}/rollback-journal.json"
NSTATE_KEY="cdkd/${NSTACK}/${REGION}/state.json"
nested_columns() {
  aws keyspaces get-table --keyspace-name "${NKEYSPACE}" --table-name items \
    --query "join(' ', sort(schemaDefinition.allColumns[].name || \`[]\`))" --output text
}

echo "[verify] phase 6: baseline deploy ${NSTACK}"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${NSTACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes </dev/null
expect_eq "nested baseline: Tbl's columns" "$(nested_columns)" "id name score"
echo "[verify] phase 6 ok"

echo "[verify] phase 7: CDKD_TEST_UPDATE=fail deploy ${NSTACK} --no-rollback (expected to fail)"
set +e
nd_out=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${NSTACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --no-rollback </dev/null 2>&1)
nd_rc=$?
set -e
echo "${nd_out}" | sed 's/\x1b\[[0-9;]*m//g; s/^/  /'
if [ "${nd_rc}" -eq 0 ]; then
  echo "[verify] FAIL: the failing nested deploy SUCCEEDED; the Failing queue's create should fail" >&2
  exit 1
fi
expect_eq "after the failing nested deploy: Tbl's columns" "$(nested_columns)" "id name score tags"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${NJOURNAL_KEY}" >/dev/null \
  || { echo "[verify] FAIL: the --no-rollback nested deploy kept no journal" >&2; exit 1; }
echo "[verify] phase 7 ok"

echo "[verify] phase 8: cdkd rollback ${NSTACK} --force (the child's revert refused for good)"
set +e
nr_out=$(node "${LOCAL_DIST}" rollback "${NSTACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
nr_rc=$?
set -e
nr_plain="$(printf '%s' "${nr_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${nr_plain}" | sed 's/^/  /'
# Sentinels: the failure summary and AWS's own refusal (independent markers).
expect_line "no nested failure summary (wording drift?)" "Rollback completed with [0-9]+ failed operation" "${nr_plain}"
expect_line "Keyspaces did not refuse the child's column drop" "Drop column is not supported" "${nr_plain}"
expect_line "the tail does not name the child's refusal" \
  "In nested stack ${NSTACK}~Child, AWS refused the revert of Tbl as an invalid request" "${nr_plain}"
expect_no_line "the nested tail still says re-run the rollback" "re-run the rollback to retry" "${nr_plain}"
expect_no_line "the nested tail still prints a re-run command" "Re-run with:" "${nr_plain}"
expect_line "no deploy-forward command for the top-level stack" "^Fix forward with: .*cdkd deploy .*${NSTACK}" "${nr_plain}"
expect_eq "cdkd rollback exit code (nested failure)" "${nr_rc}" "2"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${NJOURNAL_KEY}" >/dev/null \
  || { echo "[verify] FAIL: the failed nested rollback dropped its journal" >&2; exit 1; }
echo "[verify] phase 8 ok"

echo "[verify] phase 9: the named way out, CDKD_TEST_UPDATE=forward deploy ${NSTACK}"
CDKD_TEST_UPDATE=forward node "${LOCAL_DIST}" deploy "${NSTACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes </dev/null
expect_eq "after the deploy forward: Tbl's columns" "$(nested_columns)" "id name score tags"
assert_gone "the deploy forward left the nested journal behind" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${NJOURNAL_KEY}"
echo "[verify] phase 9 ok"

echo "[verify] phase 10: destroy ${NSTACK}"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy "${NSTACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null
gone=no
for _ in $(seq 1 60); do
  if gone_probe aws keyspaces get-keyspace --keyspace-name "${NKEYSPACE}"; then gone=yes; break; fi
  sleep 5
done
expect_eq "keyspace ${NKEYSPACE} gone after destroy" "${gone}" "yes"
assert_gone "state file ${NSTATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${NSTATE_KEY}"
CHILD_STATE_KEY="cdkd/${NSTACK}~Child/${REGION}/state.json"
assert_gone "nested child state ${CHILD_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}"
assert_gone "nested child journal still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${NSTACK}~Child/${REGION}/rollback-journal.json"
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${NSTACK}/" --recursive >/dev/null 2>&1 || true
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${NSTACK}~Child/" --recursive >/dev/null 2>&1 || true

trap - EXIT INT TERM
echo "[verify] PASS -- a revert AWS refused as an invalid request named cdkd deploy and --orphan, --orphan kept the key the table uses, and the nested refusal named the top-level deploy"
