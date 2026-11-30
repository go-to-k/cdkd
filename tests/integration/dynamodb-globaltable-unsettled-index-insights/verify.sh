#!/usr/bin/env bash
# verify.sh — go-to-k/cdkd#7453: a GlobalTable's `Replicas` settle after a
# failed update when a replica index declares contributor insights.
#
# A single-region `TableV2` with a GSI `byG` and `contributorInsights: true`
# renders `Replicas[].GlobalSecondaryIndexes[].ContributorInsightsSpecification`.
# Before the fix a failed update left `Replicas` unsettled forever: every later
# deploy of the unchanged template planned "1 to update" and warned "AWS does
# not yet show the template's Replicas".
#
# Phases:
#   1. Deploy the baseline; assert the table is ACTIVE and byG's Contributor
#      Insights is ENABLED / ENABLING.
#   2. CDKD_TEST_UPDATE=badtag (a 300-char tag value TagResource refuses) with
#      --no-rollback: the deploy MUST fail, and the record MUST name Replicas
#      unsettled (otherwise the premise of this fixture is gone).
#   3. CDKD_TEST_UPDATE=fixed twice: both succeed, and after the second the
#      record names nothing unsettled (the first may keep it for one deploy
#      while the tags it re-sent are still settling).
#   4. CDKD_TEST_UPDATE=fixed again: "No changes detected" and no
#      "does not yet show the template's" warning.
#   5. Destroy; assert the table and the state are gone.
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

STACK="CdkdDynamodbGlobalTableUnsettledIndexInsightsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TABLE="cdkd-gt-unsettled-idx-test"
INDEX="byG"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

BADTAG_LOG="${TMPDIR:-/tmp}/cdkd-7453-badtag.$$.log"
FIXED_LOG="${TMPDIR:-/tmp}/cdkd-7453-fixed.$$.log"
NOOP_LOG="${TMPDIR:-/tmp}/cdkd-7453-noop.$$.log"
CLEANED_UP=0

reap_table() { # usage: reap_table <table-name>
  (
    set +eu
    # EXACT name, accepting arm first.
    case "${1:-}" in
      cdkd-gt-unsettled-idx-test) ;;
      *)
        echo "WARN: teardown sweep refused — '${1:-}' is not this fixture's table name" >&2
        exit 0
        ;;
    esac
    DELETE_DONE=""
    DELETE_ERR=""
    for _ in $(seq 1 40); do
      DELETE_ERR="$(aws dynamodb delete-table --table-name "$1" --region "${REGION}" 2>&1 >/dev/null)" && { DELETE_DONE=1; break; }
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${DELETE_ERR}" && { DELETE_DONE=1; break; }
      sleep 15
    done
    if [ -z "${DELETE_DONE}" ]; then
      echo "WARN: cleanup could not delete $1 after 40 attempts (~10 min) — it may still exist and MUST be checked. Last AWS error: ${DELETE_ERR}" >&2
    fi
  )
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${BADTAG_LOG}" "${FIXED_LOG}" "${FIXED_LOG}.settle" "${NOOP_LOG}"
  reap_table "${TABLE}"
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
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
CLEANED_UP=0

# The GlobalTable record's unsettledProperties, comma-joined (by type and
# physical id, never `first`).
table_unsettled() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${TABLE}" '[.resources[]
        | select(.resourceType == "AWS::DynamoDB::GlobalTable" and .physicalId == $name)
        | (.unsettledProperties // [])[]] | join(",")'
}
# Count of GlobalTable records with that physical id: a vacuous read guard.
table_record_count() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${TABLE}" '[.resources[]
        | select(.resourceType == "AWS::DynamoDB::GlobalTable" and .physicalId == $name)] | length'
}

# --- Phase 1: baseline ------------------------------------------------------
echo "==> Phase 1: deploy baseline (GSI ${INDEX} + contributorInsights)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATUS="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
  --query 'Table.TableStatus' --output text)"
if [ "${STATUS}" != "ACTIVE" ]; then
  echo "FAIL: table ${TABLE} is ${STATUS}, expected ACTIVE" >&2
  exit 1
fi
INSIGHTS="$(aws dynamodb describe-contributor-insights --table-name "${TABLE}" --index-name "${INDEX}" \
  --region "${REGION}" --query 'ContributorInsightsStatus' --output text)"
case "${INSIGHTS}" in
  ENABLED | ENABLING) echo "    ${INDEX} contributor insights: ${INSIGHTS}" ;;
  *) echo "FAIL: ${INDEX} contributor insights is '${INSIGHTS}', expected ENABLED or ENABLING" >&2; exit 1 ;;
esac
if [ "$(table_record_count)" != "1" ]; then
  echo "FAIL: expected exactly one GlobalTable record named ${TABLE} in ${STATE_KEY}" >&2
  exit 1
fi

# --- Phase 2: a failing update leaves Replicas unsettled --------------------
echo "==> Phase 2: CDKD_TEST_UPDATE=badtag --no-rollback (must FAIL)"
set +e
CDKD_TEST_UPDATE=badtag node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback >"${BADTAG_LOG}" 2>&1
BADTAG_RC=$?
set -e
if [ "${BADTAG_RC}" = "0" ]; then
  echo "FAIL: the badtag deploy succeeded — DynamoDB accepted a 300-char tag value, the premise of this fixture is gone" >&2
  cat "${BADTAG_LOG}" >&2
  exit 1
fi
echo "    badtag deploy failed as expected (rc=${BADTAG_RC})"
UNSETTLED_P2="$(table_unsettled)"
case ",${UNSETTLED_P2}," in
  *,Replicas,*) echo "    record names unsettled: ${UNSETTLED_P2}" ;;
  *)
    echo "FAIL: after the failed update the table record's unsettledProperties is '${UNSETTLED_P2}', expected it to name Replicas (go-to-k/cdkd#7453 premise gone)" >&2
    cat "${BADTAG_LOG}" >&2
    exit 1
    ;;
esac

# --- Phase 3: the fixed deploy, then the one after it settles Replicas ------
# The fixed deploy re-sends every template tag (an unsettled Replicas converges
# from the template), and ListTagsOfResource can lag that write, so its own
# proof may keep Replicas for one more deploy -- the documented "converges again
# on the next deploy". The deploy after it reads settled tags, so it must settle
# Replicas; before the fix the never-read replica index insights kept it forever.
echo "==> Phase 3: CDKD_TEST_UPDATE=fixed (must succeed)"
CDKD_TEST_UPDATE=fixed node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${FIXED_LOG}" 2>&1 || {
  echo "FAIL: the fixed deploy failed" >&2
  cat "${FIXED_LOG}" >&2
  exit 1
}
echo "==> Phase 3b: CDKD_TEST_UPDATE=fixed again (must settle Replicas)"
CDKD_TEST_UPDATE=fixed node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${FIXED_LOG}.settle" 2>&1 || {
  echo "FAIL: the settling fixed deploy failed" >&2
  cat "${FIXED_LOG}.settle" >&2
  exit 1
}
UNSETTLED_P3="$(table_unsettled)"
if [ -n "${UNSETTLED_P3}" ]; then
  echo "FAIL (go-to-k/cdkd#7453): two successful deploys later the record still names unsettled: '${UNSETTLED_P3}'" >&2
  cat "${FIXED_LOG}.settle" >&2
  exit 1
fi
if [ "$(table_record_count)" != "1" ]; then
  echo "FAIL: expected exactly one GlobalTable record named ${TABLE} after the fixed deploy" >&2
  exit 1
fi
echo "    record names nothing unsettled"

# --- Phase 4: the deploy after that plans no change ------------------------
echo "==> Phase 4: CDKD_TEST_UPDATE=fixed again (must report no changes)"
CDKD_TEST_UPDATE=fixed node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${NOOP_LOG}" 2>&1 || {
  echo "FAIL: the second fixed deploy failed" >&2
  cat "${NOOP_LOG}" >&2
  exit 1
}
# Sentinel: the warning's tail ("the update succeeded, but AWS does not yet
# show") is a second, less specific marker. Seeing it while the parsed
# "does not yet show the template's" is absent means the wording drifted.
if grep -q "does not yet show the template's" <<<"$(cat "${NOOP_LOG}")"; then
  echo "FAIL (go-to-k/cdkd#7453): the unchanged deploy still warns that AWS does not yet show the template's properties" >&2
  cat "${NOOP_LOG}" >&2
  exit 1
fi
if grep -q "the update succeeded, but AWS does not yet show" <<<"$(cat "${NOOP_LOG}")"; then
  echo "FAIL: the unsettled warning's wording drifted (sentinel matched, parsed marker did not) — update this fixture" >&2
  cat "${NOOP_LOG}" >&2
  exit 1
fi
# Positive marker with its own sentinel: both come from one cdkd line.
if ! grep -q "No changes detected" <<<"$(cat "${NOOP_LOG}")"; then
  if grep -q "Stack is up to date" <<<"$(cat "${NOOP_LOG}")"; then
    echo "FAIL: the no-change line's wording drifted ('Stack is up to date' present, 'No changes detected' absent) — update this fixture" >&2
  else
    echo "FAIL (go-to-k/cdkd#7453): the second fixed deploy did not report 'No changes detected' — it planned work" >&2
  fi
  cat "${NOOP_LOG}" >&2
  exit 1
fi
echo "    second fixed deploy: no changes, no unsettled warning"

# --- Phase 5: destroy -------------------------------------------------------
echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "table ${TABLE} still exists after destroy" aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${BADTAG_LOG}" "${FIXED_LOG}" "${FIXED_LOG}.settle" "${NOOP_LOG}"
echo "PASS: go-to-k/cdkd#7453 — Replicas settle after a failed update and the next deploy plans no change"
