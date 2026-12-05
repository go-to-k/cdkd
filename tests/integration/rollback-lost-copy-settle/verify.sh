#!/usr/bin/env bash
# verify.sh -- `cdkd rollback` settles a revert AWS refuses for good because
# the reader's previous configuration names a copy of its producer that was
# lost BEFORE the deploy, and ends (issue #7747), instead of failing the same
# way on every re-run.
#
# Phases (stack CdkdRollbackLostCopySettleExample: `Queue` + `QueuePolicy`):
#   1. Baseline deploy: the policy is on queue Q1.
#   2. The loss: `cdkd state orphan --resource Queue` drops Q1's record
#      (the policy's record still names Q1's URL), then Q1 is deleted out of
#      band, as a rollback under an outage that could not re-create it leaves
#      it.
#   3. `CDKD_TEST_UPDATE=fail deploy --no-rollback`: creates the queue again
#      (Q2, a new URL), moves the policy onto Q2, then the `Failing` role's
#      create fails (a missing permissions boundary). The journal is kept.
#   4. `cdkd rollback --force`: the policy's revert is SENT and SQS refuses
#      it (QueueDoesNotExist, the "does not exist" kind). It is settled: the
#      settle warning names `cdkd deploy`, Q2 is kept (warned) and recorded,
#      the policy stays on Q2, the exit code is 2 (skipped/unrecoverable), and
#      the journal is gone. A second `cdkd rollback` says "Nothing to roll back".
#   5. Destroy; both queues, the state and the journal are gone.
#
# Region: AWS_REGION (default us-east-1).
# SAFETY NOTE: every delete is scoped to this fixture's stack name; the queue
# sweep lists by the stack-name prefix only after the scope guard below.
# Runs `cdkd rollback`, which reads every stack's record under the state
# prefix, and reads the rollback journal: give it its own state bucket.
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

STACK="CdkdRollbackLostCopySettleExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"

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
  # The queue sweep lists by this fixture's stack name: anything else refuses.
  case "${STACK}" in
    CdkdRollbackLostCopySettle?*) ;;
    *)
      echo "WARN: teardown sweep refused -- stack '${STACK}' is outside this fixture's scope" >&2
      exit 0
      ;;
  esac
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --region "${REGION}" --yes >/dev/null 2>&1 || true
  for url in $(aws sqs list-queues --queue-name-prefix "${STACK}" --query 'QueueUrls[]' --output text 2>/dev/null); do
    [ "${url}" = "None" ] && continue
    aws sqs delete-queue --queue-url "${url}" >/dev/null 2>&1 || true
  done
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

# ---------------------------------------------------------------------------
# PHASE 1: baseline
# ---------------------------------------------------------------------------
echo "[verify] phase 1: baseline deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes </dev/null
Q1="$(state_field .Queue.physicalId)"
expect_eq "baseline: the policy names Q1" "$(state_field '.QueuePolicy.properties.Queues[0]')" "${Q1}"
aws sqs get-queue-attributes --queue-url "${Q1}" --attribute-names Policy --query 'Attributes.Policy' \
  --output text | grep -q 'OwnerOnly' || { echo "[verify] FAIL: baseline: Q1 holds no policy" >&2; exit 1; }
echo "[verify] phase 1 ok: Q1=${Q1}"

# ---------------------------------------------------------------------------
# PHASE 2: Q1 is lost before the next deploy
# ---------------------------------------------------------------------------
echo "[verify] phase 2: orphan Queue's record, delete Q1 out of band"
node "${LOCAL_DIST}" state orphan "${STACK}" --resource Queue --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --force </dev/null
expect_eq "after the orphan: Queue has no record" "$(state_field '.Queue // "none"')" "none"
expect_eq "after the orphan: the policy still names Q1" "$(state_field '.QueuePolicy.properties.Queues[0]')" "${Q1}"
aws sqs delete-queue --queue-url "${Q1}"
echo "[verify] phase 2 ok"

# ---------------------------------------------------------------------------
# PHASE 3: a failing --no-rollback deploy moves the policy onto a new queue
# ---------------------------------------------------------------------------
echo "[verify] phase 3: CDKD_TEST_UPDATE=fail deploy --no-rollback (expected to fail)"
set +e
d_out=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --no-rollback </dev/null 2>&1)
d_rc=$?
set -e
d_out="$(printf '%s' "${d_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${d_out}" | sed 's/^/  /'
if [ "${d_rc}" -eq 0 ]; then
  echo "[verify] FAIL: the failing deploy SUCCEEDED; the Failing role's create should fail" >&2
  exit 1
fi
Q2="$(state_field .Queue.physicalId)"
if [ "${Q2}" = "${Q1}" ] || [ -z "${Q2}" ] || [ "${Q2}" = "null" ]; then
  echo "[verify] FAIL: the deploy did not create a new queue (Queue is '${Q2}')" >&2
  exit 1
fi
expect_eq "after the failing deploy: the policy names Q2" "$(state_field '.QueuePolicy.properties.Queues[0]')" "${Q2}"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null \
  || { echo "[verify] FAIL: the --no-rollback deploy kept no journal" >&2; exit 1; }
echo "[verify] phase 3 ok: Q2=${Q2}"

# ---------------------------------------------------------------------------
# PHASE 4: cdkd rollback settles the refused revert and ends (#7747)
# ---------------------------------------------------------------------------
echo "[verify] phase 4: cdkd rollback --force"
set +e
rb_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rb_rc=$?
set -e
rb_plain="$(printf '%s' "${rb_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rb_plain}" | sed 's/^/  /'
expect_eq "cdkd rollback exit code (skipped/unrecoverable)" "${rb_rc}" "2"
if ! grep -qE "not reverting QueuePolicy: its previous configuration names a copy of Queue lost before this deploy.*cdkd deploy" <<<"${rb_plain}"; then
  echo "[verify] FAIL: no settle warning naming 'cdkd deploy' for QueuePolicy" >&2
  exit 1
fi
if grep -qF "Not deleting created Queue yet" <<<"${rb_plain}"; then
  echo "[verify] FAIL: the rollback kept Queue waiting for a re-run (the pre-#7747 loop)" >&2
  exit 1
fi
grep -qF "keeping created Queue" <<<"${rb_plain}" \
  || { echo "[verify] FAIL: no warned keep of the created Queue" >&2; exit 1; }
assert_gone "the journal is still there after the settled rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
expect_eq "after the rollback: Queue is still Q2" "$(state_field .Queue.physicalId)" "${Q2}"
expect_eq "after the rollback: the policy still names Q2" "$(state_field '.QueuePolicy.properties.Queues[0]')" "${Q2}"
aws sqs get-queue-attributes --queue-url "${Q2}" --attribute-names Policy --query 'Attributes.Policy' \
  --output text | grep -q 'OwnerOnly' || { echo "[verify] FAIL: Q2 lost its policy" >&2; exit 1; }
set +e
rb2_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rb2_rc=$?
set -e
# With no journal left, `cdkd rollback` refuses "Nothing to roll back" (exit 1).
[ "${rb2_rc}" = 1 ] || echo "${rb2_out}" >&2
expect_eq "the second cdkd rollback's exit code" "${rb2_rc}" "1"
grep -qF "Nothing to roll back" <<<"${rb2_out}" \
  || { echo "${rb2_out}" >&2; echo "[verify] FAIL: a second cdkd rollback found work left" >&2; exit 1; }
echo "[verify] phase 4 ok"

# ---------------------------------------------------------------------------
# PHASE 5: destroy
# ---------------------------------------------------------------------------
echo "[verify] phase 5: destroy ${STACK}"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null
assert_gone "queue Q2 still exists after destroy" aws sqs get-queue-attributes --queue-url "${Q2}"
assert_gone "queue Q1 exists again" aws sqs get-queue-attributes --queue-url "${Q1}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "journal ${JOURNAL_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true

trap - EXIT INT TERM
echo "[verify] PASS -- cdkd rollback settled a revert refused for good over a queue lost before the deploy, kept the queue it uses, and ended"
