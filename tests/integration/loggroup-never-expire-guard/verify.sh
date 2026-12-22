#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

# Check captured logs with `grep -q ... <<<"$VAR"`, never a pipe: under pipefail, SIGPIPE can make
# a real match read as "not found".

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

STACK="CdkdLoggroupNeverExpireGuardExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

# Every log group must live under this prefix so cleanup can sweep it, whichever phase the run
# reached.
LG_PREFIX="/cdkd-integ/never-expire-guard/"
DATA_LG="${LG_PREFIX}data"
DATA_LG_RENAMED="${LG_PREFIX}data-renamed"
EMPTY_LG="${LG_PREFIX}empty"
STRING_RET_LG="${LG_PREFIX}string-retention"
SEED_STREAM="cdkd-integ-seed"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

lg_names_under_prefix() {
  aws logs describe-log-groups --log-group-name-prefix "${LG_PREFIX}" --region "${REGION}" \
    --query 'logGroups[].logGroupName' --output text || return 1
}

sweep_log_groups() { # best-effort teardown; never aborts the sweep
  (
    set +eu
    # Safety guard: an empty LG_PREFIX would delete every log group in the account. `exit`, not
    # `return`, because this is a subshell.
    case "${LG_PREFIX}" in
      /cdkd-integ/*/) ;;
      *)
        echo "    WARN: teardown sweep refused a prefix outside /cdkd-integ/: '${LG_PREFIX:-<empty>}'" >&2
        exit 0
        ;;
    esac
    local names name
    names="$(aws logs describe-log-groups --log-group-name-prefix "${LG_PREFIX}" \
      --region "${REGION}" --query 'logGroups[].logGroupName' --output text 2>/dev/null)"
    for name in ${names}; do
      aws logs delete-log-group --log-group-name "${name}" --region "${REGION}" >/dev/null 2>&1
    done
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Remove the state file only after a successful destroy; otherwise live resources are stranded
  # with no state to destroy them.
  local destroy_rc=1
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  sweep_log_groups
  set -eu
}

trap cleanup EXIT
# Do not add a run-once guard: the EXIT trap's second cleanup retries deletes that a signal
# interrupted.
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

assert_lg_exists() { # $1 = exact log group name
  # Exact-name row count: the prefix also matches `<name>-renamed`, --query applies per page, and
  # a retention read cannot tell "never expires" from "gone".
  local rows
  # Call only bare or in plain assignments: inside `[ $(...) ]` a failure (even `exit 1`) is
  # swallowed and the FAIL branch is skipped.
  rows="$(aws logs describe-log-groups --log-group-name-prefix "$1" --region "${REGION}" \
    --query "logGroups[?logGroupName=='$1'].logGroupName" --output text)" || return 1
  if [ "$(printf '%s' "${rows}" | wc -w | tr -d '[:space:]')" != "1" ]; then
    echo "FAIL: expected exactly one log group named $1, found rows: '${rows}'" >&2
    exit 1
  fi
}

lg_retention() { # prints the live retention, or NONE for never-expire
  # Project rows, not `| [0]` (--query runs per page). Bare single quotes around $1, or nothing
  # matches. Empty also means "no such group".
  local out
  out="$(aws logs describe-log-groups --log-group-name-prefix "$1" --region "${REGION}" \
    --query "logGroups[?logGroupName=='$1'].retentionInDays" --output text)" || return 1
  out="$(printf '%s' "${out}" | tr -d '[:space:]')"
  if [ -z "${out}" ]; then echo "NONE"; else echo "${out}"; fi
}

lg_stream_count() { # rows of a projection, not `length(...)` (see above)
  local out
  out="$(aws logs describe-log-streams --log-group-name "$1" --region "${REGION}" \
    --query 'logStreams[].logStreamName' --output text)" || return 1
  printf '%s' "${out}" | wc -w | tr -d '[:space:]'
}

state_logical_id_for() { # $1 = log group name
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c '
import json, sys
state = json.load(sys.stdin)
name = sys.argv[1]
for logical_id, record in state["resources"].items():
    if (record.get("resourceType") == "AWS::Logs::LogGroup"
            and record.get("properties", {}).get("LogGroupName") == name):
        print(logical_id)
        break
else:
    sys.exit("no AWS::Logs::LogGroup state record named " + name)
' "$1"
}

# Raw json.dumps keeps 30 and "30" distinct. Prints ABSENT for a missing key; any other failure
# must exit non-zero.
state_property_json() { # $1 = log group name, $2 = properties|observedProperties
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c '
import json, sys
state = json.load(sys.stdin)
name, bag = sys.argv[1], sys.argv[2]
for record in state["resources"].values():
    if (record.get("resourceType") == "AWS::Logs::LogGroup"
            and record.get("properties", {}).get("LogGroupName") == name):
        contents = record.get(bag) or {}
        if "RetentionInDays" not in contents:
            print("ABSENT")
        else:
            print(json.dumps(contents["RetentionInDays"]))
        break
else:
    sys.exit("no AWS::Logs::LogGroup state record named " + name)
' "$1" "$2"
}

assert_stateful_refusal() { # $1 = phase label, $2 = output
  local label="$1" out="$2"
  if ! grep -q "log group is not provably empty" <<<"${out}"; then
    if grep -q "AWS::Logs::LogGroup" <<<"${out}"; then
      echo "FAIL: ${label}: the refusal names AWS::Logs::LogGroup but not the reason — renderStatefulReason('has-log-events') wording drifted; update this fixture with the source" >&2
    else
      echo "FAIL: ${label}: expected the stateful-guard refusal, got no reason phrase at all" >&2
    fi
    printf '%s\n' "${out}" | tail -20 >&2
    exit 1
  fi
  if ! grep -q -- "--force-stateful-recreation" <<<"${out}"; then
    echo "FAIL: ${label}: the refusal did not name --force-stateful-recreation as the remedy" >&2
    exit 1
  fi
}

assert_has_retention_refusal() { # $1 = phase label, $2 = output
  local label="$1" out="$2"
  if ! grep -q "log group retains data" <<<"${out}"; then
    if grep -q "log group is not provably empty" <<<"${out}"; then
      echo "FAIL: ${label}: refused with the DEFERRAL reason, not the retention one — the guard did not settle this log group from its recorded bags, which is what issue #2521 fixed" >&2
    elif grep -q "AWS::Logs::LogGroup" <<<"${out}"; then
      echo "FAIL: ${label}: the output names AWS::Logs::LogGroup but carries neither reason phrase. Either renderStatefulReason('has-retention') was reworded — update this fixture with the source — or the run failed for some other reason before the guard; the tail below says which" >&2
    else
      echo "FAIL: ${label}: expected the stateful-guard refusal, got no reason phrase at all" >&2
    fi
    printf '%s\n' "${out}" | tail -20 >&2
    exit 1
  fi
  if grep -q "log group is not provably empty" <<<"${out}"; then
    echo "FAIL: ${label}: BOTH reasons are present — this phase's log group must be settled by the bag alone" >&2
    printf '%s\n' "${out}" | tail -20 >&2
    exit 1
  fi
  if ! grep -q -- "--force-stateful-recreation" <<<"${out}"; then
    echo "FAIL: ${label}: the refusal did not name --force-stateful-recreation as the remedy" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy two log groups with NO retention policy, plus one whose retention is the STRING '30'"
# Without --no-capture-observed-state, the observed bag holds a numeric 30 and phase 4b passes
# through it. Later deploys before 4b must stay --dry-run.
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --no-capture-observed-state

for lg in "${DATA_LG}" "${EMPTY_LG}"; do
  assert_lg_exists "${lg}"
  RET="$(lg_retention "${lg}")"
  if [ "${RET}" != "NONE" ]; then
    echo "FAIL: ${lg} reports retention '${RET}' — this fixture must deploy NEVER-EXPIRE log groups, or every phase below tests the has-retention branch instead" >&2
    exit 1
  fi
done
echo "    both log groups live with no retention policy (never expire)"

assert_lg_exists "${STRING_RET_LG}"
STRING_RET="$(lg_retention "${STRING_RET_LG}")"
if [ "${STRING_RET}" != "30" ]; then
  echo "FAIL: ${STRING_RET_LG} reports retention '${STRING_RET}', expected 30 — the template's STRING '30' did not reach AWS as a number, so issue #2521's coercion arm has nothing to test" >&2
  exit 1
fi
STRING_RET_RECORDED="$(state_property_json "${STRING_RET_LG}" properties)"
if [ "${STRING_RET_RECORDED}" != '30' ]; then
  echo "FAIL: cdkd recorded RetentionInDays as ${STRING_RET_RECORDED} for ${STRING_RET_LG}, expected the JSON number 30 — go-to-k/cdkd#7896's conversion of a template scalar to its schema type did not reach the record" >&2
  exit 1
fi
STRING_RET_OBSERVED_P1="$(state_property_json "${STRING_RET_LG}" observedProperties)"
if [ "${STRING_RET_OBSERVED_P1}" != "ABSENT" ]; then
  echo "FAIL: observedProperties records RetentionInDays as ${STRING_RET_OBSERVED_P1} for ${STRING_RET_LG} right after a --no-capture-observed-state deploy; phase 4b needs it ABSENT, or the guard answers through the observed bag and the string coercion goes untested" >&2
  exit 1
fi
echo "    string-retention log group live with retention 30, recorded as the string \"30\", observed bag empty"

echo "==> Phase 2: seed one log stream + one event into ${DATA_LG}"
aws logs create-log-stream --log-group-name "${DATA_LG}" --log-stream-name "${SEED_STREAM}" \
  --region "${REGION}"
aws logs put-log-events --log-group-name "${DATA_LG}" --log-stream-name "${SEED_STREAM}" \
  --log-events "timestamp=$(($(date +%s) * 1000)),message=cdkd-integ-never-expire-guard-seed" \
  --region "${REGION}" >/dev/null

DATA_STREAMS="$(lg_stream_count "${DATA_LG}")"
EMPTY_STREAMS="$(lg_stream_count "${EMPTY_LG}")"
echo "    streams: data=${DATA_STREAMS} empty=${EMPTY_STREAMS}"
if [ "${DATA_STREAMS}" -lt 1 ]; then
  echo "FAIL: the seeded log group reports ${DATA_STREAMS} streams — the probe's positive input is missing" >&2
  exit 1
fi
if [ "${EMPTY_STREAMS}" -ne 0 ]; then
  echo "FAIL: the empty log group already has ${EMPTY_STREAMS} streams — the probe's negative input is missing" >&2
  exit 1
fi
STRING_RET_STREAMS="$(lg_stream_count "${STRING_RET_LG}")"
if [ "${STRING_RET_STREAMS}" -ne 0 ]; then
  echo "FAIL: the string-retention log group has ${STRING_RET_STREAMS} streams — phase 4b would be satisfied by the emptiness probe rather than by the recorded retention" >&2
  exit 1
fi

echo "==> Phase 3: --recreate-via-cc-api on the SEEDED group without the consent flag (expect refusal)"
DATA_LOGICAL_ID="$(state_logical_id_for "${DATA_LG}")"
EMPTY_LOGICAL_ID="$(state_logical_id_for "${EMPTY_LG}")"
echo "    logical ids: data=${DATA_LOGICAL_ID} empty=${EMPTY_LOGICAL_ID}"
set +e
P3_OUT="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --dry-run \
  --recreate-via-cc-api "${DATA_LOGICAL_ID}" 2>&1)"
P3_RC=$?
set -e
if [ "${P3_RC}" -eq 0 ]; then
  echo "FAIL: pre-flight recreate of a non-empty never-expiring log group exited 0" >&2
  printf '%s\n' "${P3_OUT}" | tail -20 >&2
  exit 1
fi
assert_stateful_refusal "phase 3" "${P3_OUT}"
# A probe that could not run also refuses as has-log-events; reject that so this phase proves a
# stream was found.
if grep -qF -- "live CloudWatch Logs probe failed for" <<<"${P3_OUT}" \
  || grep -qF -- "without settling it" <<<"${P3_OUT}"; then
  echo "FAIL: phase 3 refused because the probe could NOT RUN, not because it found a stream — grant logs:DescribeLogStreams (or retry a throttle); this run proves nothing about the guard" >&2
  printf '%s\n' "${P3_OUT}" | tail -20 >&2
  exit 1
fi
DATA_STREAMS_P3="$(lg_stream_count "${DATA_LG}")"
if [ "${DATA_STREAMS_P3}" -lt 1 ]; then
  echo "FAIL: the seeded log group lost its stream despite the refusal" >&2
  exit 1
fi
echo "    pre-flight refused; log group and its stream intact"

echo "==> Phase 3b: the same target WITH --force-stateful-recreation (expect a DATA LOSS plan row)"
set +e
P3B_OUT="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --dry-run \
  --force-stateful-recreation \
  --recreate-via-cc-api "${DATA_LOGICAL_ID}" 2>&1)"
P3B_RC=$?
set -e
if [ "${P3B_RC}" -ne 0 ]; then
  echo "FAIL: phase 3b: the consented dry-run exited ${P3B_RC}; --force-stateful-recreation should carry it past the guard" >&2
  printf '%s\n' "${P3B_OUT}" | tail -20 >&2
  exit 1
fi
if ! grep -qF -- "**DATA LOSS** ${DATA_LOGICAL_ID} (AWS::Logs::LogGroup)" <<<"${P3B_OUT}"; then
  echo "FAIL: phase 3b: the consented plan did not mark ${DATA_LOGICAL_ID} as DATA LOSS — a never-expiring log group is about to be destroyed with no warning on the plan" >&2
  printf '%s\n' "${P3B_OUT}" | tail -20 >&2
  exit 1
fi
if ! grep -qF -- "DATA: all data in ${DATA_LOGICAL_ID} will be lost" <<<"${P3B_OUT}"; then
  echo "FAIL: phase 3b: the plan carried the DATA LOSS prefix but not the per-target data line" >&2
  printf '%s\n' "${P3B_OUT}" | tail -20 >&2
  exit 1
fi
DATA_STREAMS_P3B="$(lg_stream_count "${DATA_LG}")"
if [ "${DATA_STREAMS_P3B}" -lt 1 ]; then
  echo "FAIL: the seeded log group lost its stream during the dry-run plan" >&2
  exit 1
fi
echo "    consented plan flags DATA LOSS on the never-expiring log group"

echo "==> Phase 4: --recreate-via-cc-api on the EMPTY group without the consent flag (expect the guard to allow it)"
set +e
P4_OUT="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --dry-run \
  --recreate-via-cc-api "${EMPTY_LOGICAL_ID}" 2>&1)"
P4_RC=$?
set -e
if [ "${P4_RC}" -ne 0 ]; then
  echo "FAIL: the pre-flight refused an EMPTY never-expiring log group — the guard is no longer conditional, it refuses every log group" >&2
  printf '%s\n' "${P4_OUT}" | tail -20 >&2
  exit 1
fi
if grep -q "log group is not provably empty" <<<"${P4_OUT}"; then
  echo "FAIL: the pre-flight emitted the stateful refusal for the EMPTY log group" >&2
  printf '%s\n' "${P4_OUT}" | tail -20 >&2
  exit 1
fi
# Match the plan header and the `- <id> (<Type>)` row, not a bare id: the diff also prints the id,
# as `[+] <id>`.
if ! grep -q "will destroy + recreate" <<<"${P4_OUT}"; then
  echo "FAIL: the pre-flight never printed the recreate plan header — it did not reach the allow path" >&2
  printf '%s\n' "${P4_OUT}" | tail -20 >&2
  exit 1
fi
if ! grep -qF -- "- ${EMPTY_LOGICAL_ID} (AWS::Logs::LogGroup)" <<<"${P4_OUT}"; then
  echo "FAIL: the recreate plan never named ${EMPTY_LOGICAL_ID} as a log group — the pre-flight did not reach the allow path" >&2
  printf '%s\n' "${P4_OUT}" | tail -20 >&2
  exit 1
fi
if grep -q "DATA LOSS" <<<"${P4_OUT}"; then
  echo "FAIL: the recreate plan flagged DATA LOSS for a log group the probe proved empty" >&2
  printf '%s\n' "${P4_OUT}" | tail -20 >&2
  exit 1
fi
assert_lg_exists "${EMPTY_LG}"
EMPTY_RET_P4="$(lg_retention "${EMPTY_LG}")"
if [ "${EMPTY_RET_P4}" != "NONE" ]; then
  echo "FAIL: the empty log group is no longer never-expire after the dry-run pre-flight" >&2
  exit 1
fi
EMPTY_STREAMS_P4="$(lg_stream_count "${EMPTY_LG}")"
if [ "${EMPTY_STREAMS_P4}" -ne 0 ]; then
  echo "FAIL: the empty log group has ${EMPTY_STREAMS_P4} streams at phase 4 — the allow-arm was decided on the wrong input" >&2
  exit 1
fi
echo "    empty never-expiring log group ALLOWED through the pre-flight with NO consent flag — the condition is still conditional"

echo "==> Phase 4b: --recreate-via-cc-api on the EMPTY group whose retention is the STRING '30' (expect refusal from the bag)"
STRING_RET_LOGICAL_ID="$(state_logical_id_for "${STRING_RET_LG}")"
echo "    logical id: string-retention=${STRING_RET_LOGICAL_ID}"
# Premises are re-checked here: any non-dry-run deploy since phase 1 would have backfilled the
# observed bag.
STRING_RET_RECORDED_P4B="$(state_property_json "${STRING_RET_LG}" properties)"
if [ "${STRING_RET_RECORDED_P4B}" != '30' ]; then
  echo "FAIL: phase 4b: properties records RetentionInDays as ${STRING_RET_RECORDED_P4B} for ${STRING_RET_LG}, expected the JSON number 30 — the refusal must come from the recorded bag" >&2
  exit 1
fi
STRING_RET_OBSERVED_P4B="$(state_property_json "${STRING_RET_LG}" observedProperties)"
if [ "${STRING_RET_OBSERVED_P4B}" != "ABSENT" ]; then
  echo "FAIL: phase 4b: observedProperties carries RetentionInDays=${STRING_RET_OBSERVED_P4B} for ${STRING_RET_LG}. This arm needs it ABSENT, or the guard settles from the observed bag and the STRING coercion goes untested. Either something between phase 1 and here ran a non-dry-run deploy, or phase 1's --no-capture-observed-state stopped taking effect" >&2
  exit 1
fi
set +e
P4B_OUT="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --dry-run \
  --recreate-via-cc-api "${STRING_RET_LOGICAL_ID}" 2>&1)"
P4B_RC=$?
set -e
if [ "${P4B_RC}" -eq 0 ]; then
  echo "FAIL: phase 4b: the pre-flight ALLOWED a log group whose recorded RetentionInDays is the string '30' — the guard is back on a typeof === 'number' test (issue #2521)" >&2
  printf '%s\n' "${P4B_OUT}" | tail -20 >&2
  exit 1
fi
assert_has_retention_refusal "phase 4b" "${P4B_OUT}"
assert_lg_exists "${STRING_RET_LG}"
echo "    string retention settled the guard from the bag — refused with no probe"

echo "==> Phase 4c: set a retention on ${EMPTY_LG} OUT OF BAND, then re-run phase 4's command (expect refusal)"
aws logs put-retention-policy --log-group-name "${EMPTY_LG}" --retention-in-days 60 \
  --region "${REGION}"
node "${LOCAL_DIST}" state refresh-observed "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
EMPTY_RET_DECLARED="$(state_property_json "${EMPTY_LG}" properties)"
EMPTY_RET_OBSERVED="$(state_property_json "${EMPTY_LG}" observedProperties)"
if [ "${EMPTY_RET_DECLARED}" != "ABSENT" ]; then
  echo "FAIL: phase 4c: the template bag records RetentionInDays as ${EMPTY_RET_DECLARED}; this arm needs it ABSENT there, or it re-tests phase 4b instead" >&2
  exit 1
fi
if [ "${EMPTY_RET_OBSERVED}" != "60" ]; then
  echo "FAIL: phase 4c: observedProperties records RetentionInDays as ${EMPTY_RET_OBSERVED}, expected 60 — the out-of-band retention was not captured, so this arm would prove nothing" >&2
  exit 1
fi
EMPTY_STREAMS_P4C="$(lg_stream_count "${EMPTY_LG}")"
if [ "${EMPTY_STREAMS_P4C}" -ne 0 ]; then
  echo "FAIL: phase 4c: the empty log group has ${EMPTY_STREAMS_P4C} streams — the refusal below could come from the probe rather than from the observed bag" >&2
  exit 1
fi
set +e
P4C_OUT="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --dry-run \
  --recreate-via-cc-api "${EMPTY_LOGICAL_ID}" 2>&1)"
P4C_RC=$?
set -e
if [ "${P4C_RC}" -eq 0 ]; then
  echo "FAIL: phase 4c: the pre-flight ALLOWED a log group whose retention is recorded only in observedProperties — phase 4 allowed the same target and this phase must not (issue #2521)" >&2
  printf '%s\n' "${P4C_OUT}" | tail -20 >&2
  exit 1
fi
assert_has_retention_refusal "phase 4c" "${P4C_OUT}"
assert_lg_exists "${EMPTY_LG}"
echo "    out-of-band retention, visible only in observedProperties, now settles the guard"

echo "==> Phase 5: rename the seeded log group on a PLAIN deploy (expect refusal, data intact)"
set +e
P5_OUT="$(CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
P5_RC=$?
set -e
if [ "${P5_RC}" -eq 0 ]; then
  echo "FAIL: a plain deploy replaced a never-expiring log group and exited 0 — issue #2558 regressed" >&2
  printf '%s\n' "${P5_OUT}" | tail -20 >&2
  exit 1
fi
assert_stateful_refusal "phase 5" "${P5_OUT}"
if ! grep -q "requires replacement" <<<"${P5_OUT}"; then
  echo "FAIL: phase 5: expected the property-driven replacement refusal, not another failure" >&2
  printf '%s\n' "${P5_OUT}" | tail -20 >&2
  exit 1
fi
DATA_STREAMS_P5="$(lg_stream_count "${DATA_LG}")"
if [ "${DATA_STREAMS_P5}" -lt 1 ]; then
  echo "FAIL: the never-expiring log group was destroyed by a plain deploy — the defect this fixture exists for" >&2
  exit 1
fi
assert_gone "renamed log group ${DATA_LG_RENAMED} exists although the deploy was refused" \
  aws logs describe-log-streams --log-group-name "${DATA_LG_RENAMED}" --region "${REGION}"
echo "    plain deploy refused; original log group and its events intact"

echo "==> Phase 6: same rename with --force-stateful-recreation (expect replacement)"
CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --force-stateful-recreation

assert_lg_exists "${DATA_LG_RENAMED}"
RENAMED_RET="$(lg_retention "${DATA_LG_RENAMED}")"
if [ "${RENAMED_RET}" != "NONE" ]; then
  echo "FAIL: expected the renamed log group to carry no retention after the consented replacement" >&2
  exit 1
fi
assert_gone "old log group ${DATA_LG} survived the consented replacement" \
  aws logs describe-log-streams --log-group-name "${DATA_LG}" --region "${REGION}"
echo "    consented replacement performed: old group deleted, renamed group created"

echo "==> Phase 7: destroy"
CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

REMAINING="$(lg_names_under_prefix)"
if [ -n "${REMAINING}" ]; then
  echo "FAIL: log groups still exist under ${LG_PREFIX} after destroy: ${REMAINING}" >&2
  exit 1
fi
echo "    all three log groups deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — log-group stateful guard: never-expire probe both polarities (issue #2558), the string-valued and observed-only retention arms (issue #2521), plain-deploy refusal with data intact, consented replacement, all 9 phases passed"
