#!/usr/bin/env bash
# verify.sh -- `cdkd rollback --orphan <reader>` keeps a resource the failed
# deploy CREATED while the orphaned reader still uses it (issue #8469, a
# recurrence of #7736), instead of deleting it from under the reader.
#
# Phases (stack CdkdRollbackOrphanReaderKeepExample: queue `Reader`):
#   1. Baseline deploy: Reader has no redrive policy.
#   2. `CDKD_TEST_UPDATE=fail deploy --no-rollback`: creates queue `Dlq`,
#      updates Reader in place onto it (RedrivePolicy -> Dlq's ARN), then the
#      `Failing` role's create fails (a missing permissions boundary). The
#      journal is kept.
#   3. `cdkd rollback --force --orphan Reader`: Reader is left at the failed
#      deploy's configuration (its redrive policy still names Dlq), and Dlq is
#      KEPT: live, still recorded, the keep warned naming `--orphan`, exit 2
#      (a skipped/unrecoverable operation). Before #8469 Dlq was deleted
#      (`Dlq deleted successfully`, exit 0) and Reader redrove to a queue
#      that no longer existed.
#   4. Destroy; both queues, the state and the journal are gone.
#
# Region: AWS_REGION (default us-east-1).
# SAFETY NOTE: every delete is scoped to this fixture's stack name; the queue
# sweep lists by the stack-name prefix only after the scope guard below.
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

STACK="CdkdRollbackOrphanReaderKeepExample"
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
    CdkdRollbackOrphanReaderKeep?*) ;;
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

# The dead-letter target Reader's live redrive policy names ("none" without one).
redrive_target() { # usage: redrive_target <queue url>
  local policy
  policy="$(aws sqs get-queue-attributes --queue-url "$1" --attribute-names RedrivePolicy \
    --query 'Attributes.RedrivePolicy' --output text)" || return 1
  if [ "${policy}" = "None" ] || [ -z "${policy}" ]; then
    echo none
  else
    jq -r '.deadLetterTargetArn' <<<"${policy}"
  fi
}

# ---------------------------------------------------------------------------
# PHASE 1: baseline
# ---------------------------------------------------------------------------
echo "[verify] phase 1: baseline deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes </dev/null
R="$(state_field .Reader.physicalId)"
expect_eq "baseline: Reader's redrive target" "$(redrive_target "${R}")" "none"
echo "[verify] phase 1 ok: Reader=${R}"

# ---------------------------------------------------------------------------
# PHASE 2: a failing --no-rollback deploy creates Dlq and moves Reader onto it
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
  echo "[verify] FAIL: the failing deploy SUCCEEDED; the Failing role's create should fail" >&2
  exit 1
fi
D="$(state_field .Dlq.physicalId)"
if [ -z "${D}" ] || [ "${D}" = "null" ]; then
  echo "[verify] FAIL: the failing deploy recorded no Dlq" >&2
  exit 1
fi
D_ARN="$(aws sqs get-queue-attributes --queue-url "${D}" --attribute-names QueueArn \
  --query 'Attributes.QueueArn' --output text)"
expect_eq "after the failing deploy: Reader redrives to Dlq" "$(redrive_target "${R}")" "${D_ARN}"
expect_eq "after the failing deploy: Reader's record depends on Dlq" \
  "$(state_field '.Reader.dependencies | index("Dlq") != null')" "true"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null \
  || { echo "[verify] FAIL: the --no-rollback deploy kept no journal" >&2; exit 1; }
echo "[verify] phase 2 ok: Dlq=${D}"

# ---------------------------------------------------------------------------
# PHASE 3: cdkd rollback --orphan Reader keeps Dlq (#8469)
# ---------------------------------------------------------------------------
echo "[verify] phase 3: cdkd rollback --force --orphan Reader"
set +e
rb_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force --orphan Reader </dev/null 2>&1)
rb_rc=$?
set -e
rb_plain="$(printf '%s' "${rb_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rb_plain}" | sed 's/^/  /'
# Sentinel: the orphan itself ran (an independent marker of the same run).
grep -qF "Leaving Reader at its new state (--orphan)" <<<"${rb_plain}" \
  || { echo "[verify] FAIL: the rollback did not orphan Reader (wording drift?)" >&2; exit 1; }
if grep -qF "Dlq deleted successfully" <<<"${rb_plain}"; then
  echo "[verify] FAIL: the rollback deleted Dlq while the orphaned Reader still uses it (#8469)" >&2
  exit 1
fi
grep -qE "keeping created Dlq .*Reader, left at the failed deploy's configuration by --orphan, still uses it" <<<"${rb_plain}" \
  || { echo "[verify] FAIL: no warned keep of the created Dlq naming --orphan" >&2; exit 1; }
expect_eq "cdkd rollback exit code (a skipped/unrecoverable operation)" "${rb_rc}" "2"
expect_eq "after the rollback: Dlq is still recorded" "$(state_field .Dlq.physicalId)" "${D}"
expect_eq "after the rollback: Dlq is still live" \
  "$(aws sqs get-queue-attributes --queue-url "${D}" --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)" \
  "${D_ARN}"
expect_eq "after the rollback: Reader still redrives to Dlq" "$(redrive_target "${R}")" "${D_ARN}"
assert_gone "the journal is still there after the rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "[verify] phase 3 ok"

# ---------------------------------------------------------------------------
# PHASE 4: destroy
# ---------------------------------------------------------------------------
echo "[verify] phase 4: destroy ${STACK}"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null
assert_gone "queue Reader still exists after destroy" aws sqs get-queue-attributes --queue-url "${R}"
assert_gone "queue Dlq still exists after destroy" aws sqs get-queue-attributes --queue-url "${D}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "journal ${JOURNAL_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true

trap - EXIT INT TERM
echo "[verify] PASS -- cdkd rollback --orphan kept the queue the failed deploy created while the orphaned queue still redrives to it"
