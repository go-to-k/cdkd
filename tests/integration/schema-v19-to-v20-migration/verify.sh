#!/usr/bin/env bash
# go-to-k/cdkd#9741: state schema v19 -> v20. A rollback that re-creates a copy writes
# `incarnation: {id, token, from}` into its record and links it in the journal (`provenCopies`,
# journalVersion 2); the state is 20 (minReaderVersion: the version without it) only while a record
# holds one. Phases:
#   0  install the released binary (reads up to 19).
#   1  deploy under the released binary: at most 19, no minReaderVersion.
#   2  the local binary reads the released record without writing it.
#   3  local deploy, --no-rollback: Subject renamed (old copy's delete deferred), Extra created,
#      Breaker fails. Journal 1, state at most 19.
#   4  Subject's old copy deleted out of band; cdkd rollback re-creates it, and every state.json
#      PUT after the first one carrying `incarnation` is refused (s3-write-fault.mjs), so the run
#      stops before the journal ends: state 20 with a bound token, journal 2 with its link.
#   5  the released binary reads the v20 record (state show) and refuses deploy and rollback,
#      writing neither state.json nor the journal.
#   6  local cdkd rollback finishes: the re-created copy kept, the failed deploy's copies deleted,
#      the journal gone, state back below 20 with no token and no minReaderVersion.
#   7  the same interrupted rollback, then a later writer's same-named copy (deleted and put again
#      out of band, its record without the token): cdkd rollback leaves it, with a warning.
#   8  destroy; gone-probes.
#   9  automatic rollback of a delete-first replacement re-creates the old table: the save ending
#      the journal leaves state below 20 with no token. Destroy; gone-probes.

set -euo pipefail

cd "$(dirname "$0")"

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

. ../s3-versions.sh

STACK="CdkdSchemaV19ToV20Migration"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
SUBJECT_A="${STACK}-subject-a"
SUBJECT_B="${STACK}-subject-b"
EXTRA_NAME="${STACK}-extra"
BREAKER_NAME="${STACK}-breaker"
AUTO_TABLE="${STACK}-auto"
AUTO_BREAKER="${STACK}-auto-breaker"
FAULT="${PWD}/s3-write-fault.mjs"
DEFERRED_LINE="Old Subject (${SUBJECT_A}) was not deleted: the deploy failed first"
REUSED_SKIP="Rollback: Skipping Subject"
REUSED_SENTINEL="its physical id changed since the failed deploy"

RELEASED_CDKD_PACKAGE="@cdkd/cli"
RELEASED_CDKD_VERSION="0.388.7"
RELEASED_TMPDIR=""
RELEASED_BIN=""
LOCAL_DIST="${PWD}/../../../dist/cli.js"

schema_version_of_dist() { # <dist dir>
  cat "$1"/*.js 2>/dev/null | awk '
    !inside && !done && /STATE_SCHEMA_VERSIONS_READABLE = \[/ {
      inside = 1
      sub(/.*STATE_SCHEMA_VERSIONS_READABLE = \[/, "")
    }
    inside {
      line = $0
      closes = (line ~ /\]/)
      sub(/\].*/, "", line)
      n = split(line, parts, ",")
      for (i = 1; i <= n; i++) {
        gsub(/[^0-9]/, "", parts[i])
        if (parts[i] != "") last = parts[i]
      }
      if (closes) { inside = 0; done = 1 }
    }
    END { if (done) print last }
  '
}
LOCAL_SCHEMA_VERSION="$(schema_version_of_dist ../../../dist)"
case "${LOCAL_SCHEMA_VERSION}" in
  '' | *[!0-9]*)
    echo "FAIL: could not read the readable schema versions from the built dist/ (is it built?)" >&2
    exit 1
    ;;
esac
if [ "${LOCAL_SCHEMA_VERSION}" -lt 20 ]; then
  echo "FAIL: the local binary reads up to schema ${LOCAL_SCHEMA_VERSION}; this fixture needs a v20+ local binary" >&2
  exit 1
fi

STATE_FILE=""
JOURNAL_FILE=""
DEPLOY_LOG=""
JSON_OUT=""

delete_param() { ( set +eu; aws ssm delete-parameter --name "$1" --region "${REGION}" >/dev/null 2>&1 ) || true; }

cleanup() {
  rc=$?
  set +eu
  unset NODE_OPTIONS CDKD_TEST_S3_FAULT CDKD_TEST_S3_FAULT_SEGMENTS_BELOW
  echo "==> cleanup (rc=${rc})"
  case "${STACK}" in
    CdkdSchemaV19ToV20?*) ;;
    *)
      echo "WARN: teardown sweep refused -- STACK='${STACK}' is outside this fixture's scope" >&2
      set -eu
      return
      ;;
  esac
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for p in "${SUBJECT_A}" "${SUBJECT_B}" "${EXTRA_NAME}" "${BREAKER_NAME}" "${AUTO_BREAKER}"; do
    delete_param "${p}"
  done
  aws dynamodb delete-table --table-name "${AUTO_TABLE}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent || true
  if [ -n "${RELEASED_TMPDIR}" ] && [ -d "${RELEASED_TMPDIR}" ]; then
    rm -rf "${RELEASED_TMPDIR}"
  fi
  rm -rf "${STATE_FILE:-}" "${JOURNAL_FILE:-}" "${DEPLOY_LOG:-}" "${JSON_OUT:-}"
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
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

STATE_FILE="$(mktemp)"
JOURNAL_FILE="$(mktemp)"
DEPLOY_LOG="$(mktemp)"
JSON_OUT="$(mktemp)"

pass() { echo "    OK: $1"; }
fail() {
  echo "FAIL: $1" >&2
  exit 1
}

fetch_state() { # <label> — strict
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_FILE}" >/dev/null
  [ -s "${STATE_FILE}" ] || fail "$1: s3://${STATE_BUCKET}/${STATE_KEY} is empty"
}
fetch_journal() { # <label> — strict
  aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" "${JOURNAL_FILE}" >/dev/null
  [ -s "${JOURNAL_FILE}" ] || fail "$1: s3://${STATE_BUCKET}/${JOURNAL_KEY} is empty"
}
state_field() { jq -r "$1" "${STATE_FILE}"; }
journal_field() { jq -r "$@" "${JOURNAL_FILE}"; }

assert_eq() { # <label> <actual> <expected>
  [ "$2" = "$3" ] || fail "$1: got '$2', expected '$3'"
  pass "$1"
}

object_version_id() { # <key>
  local out
  out="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "$1" \
    --query VersionId --output text)" || return 1
  [ -n "${out}" ] && [ "${out}" != "None" ] || fail "$1 has no VersionId (is bucket versioning on?)"
  printf '%s' "${out}"
}

run_cdkd() { # <expect: ok|fail> <label> <binary> <args...>
  local expect="$1" label="$2" bin="$3" rc
  shift 3
  set +e
  AWS_REGION="${REGION}" node "${bin}" "$@" >"${DEPLOY_LOG}" 2>&1
  rc=$?
  set -e
  LAST_RC="${rc}"
  if [ "${expect}" = "ok" ] && [ "${rc}" -ne 0 ]; then
    tail -60 "${DEPLOY_LOG}" >&2
    fail "${label}: exited ${rc}"
  fi
  if [ "${expect}" = "fail" ] && [ "${rc}" -eq 0 ]; then
    tail -60 "${DEPLOY_LOG}" >&2
    fail "${label}: exited 0, expected a failure"
  fi
  pass "${label}: exited ${rc} (${expect})"
}

# One line of cdkd's own (ANSI stripped, joined), with an independent sentinel.
assert_line() { # <label> <line> <sentinel>
  local flat
  flat="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_LOG}" | tr '\n' ' ' | tr -s ' ')"
  if grep -qF -e "$3" <<<"${flat}" && ! grep -qF -e "$2" <<<"${flat}"; then
    tail -60 "${DEPLOY_LOG}" >&2
    fail "$1: the output names '$3' but not '$2' (sentinel: the wording drifted)"
  fi
  grep -qF -e "$2" <<<"${flat}" || { tail -60 "${DEPLOY_LOG}" >&2; fail "$1: output lacks '$2'"; }
  pass "$1: output says '$2'"
}

assert_newer_refusal() { # <label>: refused by the state's v20 or the journal's version 2, naming the upgrade
  local flat
  flat="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_LOG}" | tr '\n' ' ' | tr -s ' ')"
  grep -qF "Upgrade cdkd" <<<"${flat}" || { tail -40 "${DEPLOY_LOG}" >&2; fail "$1: output lacks 'Upgrade cdkd'"; }
  if ! grep -qF "state schema version 20" <<<"${flat}" && ! grep -qF "has journalVersion 2" <<<"${flat}"; then
    tail -40 "${DEPLOY_LOG}" >&2
    fail "$1: says 'Upgrade cdkd' but names neither state schema 20 nor journalVersion 2 (wording drifted)"
  fi
  pass "$1: refused, naming schema 20 or journalVersion 2"
}

param_value() { # <name>, strict
  aws ssm get-parameter --name "$1" --region "${REGION}" --query Parameter.Value --output text
}

tokens_in_state() { jq '[.. | objects | select(has("incarnation"))] | length' "${STATE_FILE}"; }

assert_downgraded() { # <label>: below 20, no token, no minReaderVersion
  local v
  v="$(state_field '.version')"
  case "${v}" in '' | *[!0-9]*) fail "$1: state.version '${v}' is not a number" ;; esac
  [ "${v}" -lt 20 ] || fail "$1: state.version is ${v}, expected below 20"
  pass "$1: state.version ${v} is below 20"
  assert_eq "$1: no record holds incarnation" "$(tokens_in_state)" "0"
  assert_eq "$1: no minReaderVersion" "$(state_field '.minReaderVersion // "<absent>"')" "<absent>"
}

assert_breaker_failure() { # <label> <logical id>
  grep -q "$2: ParameterPatternMismatchException\|Failed to create SSM parameter $2" "${DEPLOY_LOG}" || {
    tail -40 "${DEPLOY_LOG}" >&2
    fail "$1: premise: the deploy failed for another reason than $2's refused value"
  }
  pass "$1: $2's refused value failed the deploy"
}

failed_deploy_and_old_gone() { # <label>: the renaming deploy fails; Subject's old copy is then deleted out of band
  export CDKD_TEST_PHASE=fail
  run_cdkd fail "$1: local deploy --no-rollback" "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes
  assert_breaker_failure "$1" Breaker
  assert_line "$1: Subject's old copy is deferred" "${DEFERRED_LINE}" "Old Subject (${SUBJECT_A})"
  fetch_journal "$1"
  [ "$(journal_field --arg b "${SUBJECT_B}" '[.segments[].operations[] | select(.logicalId == "Subject" and .physicalId == $b)] | length')" = "1" ] ||
    fail "$1: premise: the journal does not hold Subject's replacement onto ${SUBJECT_B}"
  pass "$1: the journal holds Subject's replacement"
  aws ssm delete-parameter --name "${SUBJECT_A}" --region "${REGION}"
  assert_gone "$1: premise: the old copy ${SUBJECT_A} is still there" \
    aws ssm get-parameter --name "${SUBJECT_A}" --region "${REGION}"
}

interrupted_recreate() { # <label>: cdkd rollback re-creates Subject's old copy; its later saves are refused
  export NODE_OPTIONS="--import=${FAULT}" CDKD_TEST_S3_FAULT=state-after-token
  run_cdkd fail "$1: local cdkd rollback, saves after the token refused" "${LOCAL_DIST}" rollback "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
  unset NODE_OPTIONS CDKD_TEST_S3_FAULT
  assert_line "$1: the fault fired" "[s3-write-fault] refusing state.json PUT (state-after-token)" "[s3-write-fault]"
  assert_line "$1: the old copy was found gone" "the old resource of Subject (${SUBJECT_A}) is gone" "the old resource of Subject"
  fetch_state "$1"
  fetch_journal "$1"
  assert_eq "$1: state.version" "$(state_field '.version')" "20"
  MIN_READER="$(state_field '.minReaderVersion // ""')"
  case "${MIN_READER}" in '' | *[!0-9]*) fail "$1: minReaderVersion '${MIN_READER}' is not a number" ;; esac
  [ "${MIN_READER}" -ge 1 ] && [ "${MIN_READER}" -le 19 ] || fail "$1: minReaderVersion ${MIN_READER} is not 1..19"
  pass "$1: minReaderVersion ${MIN_READER} lets a 19 reader read it"
  assert_eq "$1: Subject is recorded as the re-created copy" "$(state_field '.resources.Subject.physicalId')" "${SUBJECT_A}"
  assert_eq "$1: incarnation is bound to the record's id" "$(state_field '.resources.Subject.incarnation.id // ""')" "${SUBJECT_A}"
  assert_eq "$1: incarnation names the copy it was re-created from" "$(state_field '.resources.Subject.incarnation.from // ""')" "${SUBJECT_A}"
  TOKEN="$(state_field '.resources.Subject.incarnation.token // ""')"
  [ -n "${TOKEN}" ] || fail "$1: incarnation carries no token"
  pass "$1: incarnation carries a token"
  assert_eq "$1: only Subject holds a token" "$(tokens_in_state)" "1"
  assert_eq "$1: journalVersion" "$(journal_field '.journalVersion')" "2"
  assert_eq "$1: the journal links the re-created copy" \
    "$(journal_field --arg a "${SUBJECT_A}" '[.segments[] | .provenCopies.Subject[$a]? | select(. != null) | .to] | join(",")')" \
    "${SUBJECT_A}"
  assert_eq "$1: the link carries the record's token" \
    "$(journal_field --arg a "${SUBJECT_A}" '[.segments[] | .provenCopies.Subject[$a]? | select(. != null) | .token] | join(",")')" \
    "${TOKEN}"
  assert_eq "$1: the re-created copy is live with its value from before the deploy" "$(param_value "${SUBJECT_A}")" "v1"
}

echo "==> Phase 0: the released binary (${RELEASED_CDKD_PACKAGE}@${RELEASED_CDKD_VERSION})"
RELEASED_TMPDIR="$(mktemp -d)"
(cd "${RELEASED_TMPDIR}" && npm init -y >/dev/null && npm install --silent "${RELEASED_CDKD_PACKAGE}@${RELEASED_CDKD_VERSION}" >/dev/null)
RELEASED_BIN="${RELEASED_TMPDIR}/node_modules/${RELEASED_CDKD_PACKAGE}/dist/cli.js"
RELEASED_DIR="${RELEASED_TMPDIR}/node_modules/${RELEASED_CDKD_PACKAGE}/dist"
[ -f "${RELEASED_BIN}" ] || fail "the released binary was not installed at ${RELEASED_BIN}"
assert_eq "premise: the released binary reads at most schema 19" "$(schema_version_of_dist "${RELEASED_DIR}")" "19"

echo "==> Phase 1: deploy under the released binary"
export CDKD_TEST_PHASE=base
  run_cdkd ok "released deploy" "${RELEASED_BIN}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
fetch_state "released deploy"
assert_downgraded "released deploy"
assert_eq "released deploy: Subject is the first copy" "$(state_field '.resources.Subject.physicalId')" "${SUBJECT_A}"
VID_RELEASED="$(object_version_id "${STATE_KEY}")"

echo "==> Phase 2: the local binary reads the released record"
set +e
AWS_REGION="${REGION}" node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --json >"${JSON_OUT}" 2>"${DEPLOY_LOG}"
SHOW_RC=$?
set -e
[ "${SHOW_RC}" -eq 0 ] || { tail -40 "${DEPLOY_LOG}" >&2; fail "local state show exited ${SHOW_RC}"; }
assert_eq "local state show: the released record's version" "$(jq -r '.state.version' "${JSON_OUT}")" "$(state_field '.version')"
assert_eq "local state show: state.json VersionId is unchanged" "$(object_version_id "${STATE_KEY}")" "${VID_RELEASED}"

echo "==> Phase 3: a failed deploy renames Subject under --no-rollback; its old copy is deleted out of band"
failed_deploy_and_old_gone "phase 3"
assert_eq "phase 3: journalVersion (no token yet)" "$(journal_field '.journalVersion')" "1"
fetch_state "phase 3"
assert_downgraded "phase 3"

echo "==> Phase 4: cdkd rollback re-creates the old copy and stops before the journal ends"
interrupted_recreate "phase 4"

echo "==> Phase 5: the released binary reads the v20 record and refuses to write it"
VID_V20="$(object_version_id "${STATE_KEY}")"
JVID_V20="$(object_version_id "${JOURNAL_KEY}")"
set +e
AWS_REGION="${REGION}" node "${RELEASED_BIN}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --json >"${JSON_OUT}" 2>"${DEPLOY_LOG}"
SHOW_RC=$?
set -e
[ "${SHOW_RC}" -eq 0 ] || { tail -40 "${DEPLOY_LOG}" >&2; fail "released state show over v20 exited ${SHOW_RC}"; }
assert_eq "released state show over v20: reads version 20" "$(jq -r '.state.version' "${JSON_OUT}")" "20"
assert_eq "released state show over v20: reads the re-created copy" "$(jq -r '.state.resources.Subject.physicalId' "${JSON_OUT}")" "${SUBJECT_A}"
export CDKD_TEST_PHASE=base
  run_cdkd fail "released deploy over v20" "${RELEASED_BIN}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_newer_refusal "released deploy over v20"
run_cdkd fail "released rollback over v20" "${RELEASED_BIN}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_newer_refusal "released rollback over v20"
assert_eq "released refusals: state.json VersionId is unchanged" "$(object_version_id "${STATE_KEY}")" "${VID_V20}"
assert_eq "released refusals: journal VersionId is unchanged" "$(object_version_id "${JOURNAL_KEY}")" "${JVID_V20}"
assert_eq "released refusals: the re-created copy is untouched" "$(param_value "${SUBJECT_A}")" "v1"

echo "==> Phase 6: local cdkd rollback finishes; the state goes back below 20"
run_cdkd ok "local cdkd rollback (re-run)" "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_eq "re-run: the re-created copy is kept" "$(param_value "${SUBJECT_A}")" "v1"
assert_gone "re-run: the failed deploy's new copy ${SUBJECT_B} survived" \
  aws ssm get-parameter --name "${SUBJECT_B}" --region "${REGION}"
pass "re-run: the failed deploy's new copy is deleted"
assert_gone "re-run: Extra, which the failed deploy created, survived" \
  aws ssm get-parameter --name "${EXTRA_NAME}" --region "${REGION}"
pass "re-run: Extra is deleted"
assert_gone "re-run: the journal survived the finished rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
pass "re-run: the journal is gone"
fetch_state "re-run"
assert_downgraded "re-run"
assert_eq "re-run: Subject is the re-created copy" "$(state_field '.resources.Subject.physicalId')" "${SUBJECT_A}"
assert_eq "re-run: Extra left state" "$(state_field '.resources.Extra // "<absent>"')" "<absent>"
# The downgrade is transparent: the released binary deploys over it again.
export CDKD_TEST_PHASE=base
  run_cdkd ok "released deploy over the downgraded record" "${RELEASED_BIN}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

echo "==> Phase 7: a later writer's same-named copy, without a token: cdkd rollback leaves it"
failed_deploy_and_old_gone "phase 7"
interrupted_recreate "phase 7"
aws ssm delete-parameter --name "${SUBJECT_A}" --region "${REGION}"
aws ssm put-parameter --name "${SUBJECT_A}" --type String --value reused --region "${REGION}" >/dev/null
# Stands in for a later writer of the same name: a forward deploy writes its record without a token.
jq '(del(.resources.Subject.incarnation)) | .version = .minReaderVersion | del(.minReaderVersion)' \
  "${STATE_FILE}" >"${JSON_OUT}"
aws s3 cp "${JSON_OUT}" "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json >/dev/null
fetch_state "phase 7: the later writer's record"
assert_eq "phase 7: the later writer's record holds no token" "$(tokens_in_state)" "0"
run_cdkd fail "phase 7: local cdkd rollback over the reused id" "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_eq "phase 7: exits 2 (a skip)" "${LAST_RC}" "2"
assert_line "phase 7: Subject is skipped" "${REUSED_SKIP}" "${REUSED_SENTINEL}"
assert_line "phase 7: the skip names the changed id" "${REUSED_SENTINEL}" "${REUSED_SKIP}"
assert_eq "phase 7: the reused copy is neither deleted nor replaced" "$(param_value "${SUBJECT_A}")" "reused"
fetch_state "phase 7: after the rollback"
assert_eq "phase 7: state still records the reused copy" "$(state_field '.resources.Subject.physicalId')" "${SUBJECT_A}"
assert_downgraded "phase 7: after the rollback"
if gone_probe aws ssm get-parameter --name "${SUBJECT_B}" --region "${REGION}"; then
  echo "    NOTE: ${SUBJECT_B} is gone after the skip"
else
  echo "    NOTE: ${SUBJECT_B} is still live after the skip (left with the skipped reversal)"
fi

echo "==> Phase 8: destroy; gone-probes"
delete_param "${SUBJECT_B}"
export CDKD_TEST_PHASE=base
  run_cdkd ok "local destroy" "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for p in "${SUBJECT_A}" "${SUBJECT_B}" "${EXTRA_NAME}" "${BREAKER_NAME}"; do
  assert_gone "parameter ${p} survived the destroy" aws ssm get-parameter --name "${p}" --region "${REGION}"
done
assert_gone "state file ${STATE_KEY} still exists after the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "journal ${JOURNAL_KEY} still exists after the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
pass "destroyed clean"

echo "==> Phase 9: an automatic rollback re-creates a delete-first replacement; its last save drops the token"
export CDKD_TEST_PHASE=auto-base
  run_cdkd ok "auto: base deploy" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
export CDKD_TEST_PHASE=auto-fail
  run_cdkd fail "auto: failed deploy, rolled back" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --replace --force-stateful-recreation --yes
assert_breaker_failure "auto: failed deploy" AutoBreaker
assert_line "auto: AutoTable was replaced deleting the old table first" \
  "--replace is set — deleting old AutoTable (${AUTO_TABLE}) first..." "deleting old AutoTable"
assert_eq "auto: the table is back on its old key" \
  "$(aws dynamodb describe-table --table-name "${AUTO_TABLE}" --region "${REGION}" \
    --query '[Table.TableStatus, Table.KeySchema[0].AttributeName]' --output text | tr -s '\t ' ' ')" "ACTIVE a"
assert_gone "auto: the journal survived the clean automatic rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
pass "auto: no journal is left"
fetch_state "auto"
assert_downgraded "auto"
assert_eq "auto: AutoTable is recorded" "$(state_field '.resources.AutoTable.physicalId')" "${AUTO_TABLE}"
export CDKD_TEST_PHASE=auto-base
  run_cdkd ok "auto: local destroy" "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "table ${AUTO_TABLE} survived the destroy" \
  aws dynamodb describe-table --table-name "${AUTO_TABLE}" --region "${REGION}"
assert_gone "parameter ${AUTO_BREAKER} exists" aws ssm get-parameter --name "${AUTO_BREAKER}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
pass "auto: destroyed clean"

trap - EXIT INT TERM
cleanup
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" \
  "schema-v19-to-v20-migration state teardown"

echo ""
echo "==> schema-v19-to-v20-migration test passed (a rollback's re-create stamps 20 with a bound token and journal 2, the released binary reads it and refuses to write it, the finished rollback goes back below 20, a reused same-named copy without a token is left with a warning, and an automatic rollback's last save drops the token)"
echo "[verify] PASS -- schema-v19-to-v20-migration"
