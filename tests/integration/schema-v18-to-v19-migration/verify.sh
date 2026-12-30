#!/usr/bin/env bash
# go-to-k/cdkd#8841: state schema v18 -> v19. A rotated access key whose secret a
# failed reader update already holds is kept by the rollback, marked
# `heldForCredentialReaders`; that mark makes the save stamp 19, which older
# binaries refuse. Phases:
#   0  install the released binary (reads up to 18).
#   1  deploy under the released binary: version 16.
#   2  the local binary reads the released record without writing it.
#   3  local rotation whose secret and function updates start, then fail on their
#      tags: the rollback keeps the new key held for both; state is 19, both keys
#      live, no plaintext in state.
#   4  the released binary refuses the v19 record without a write.
#   5  a local deploy with nothing to change keeps the held key and warns with
#      its access key id and the IAM delete command.
#   6  the named remedy: both readers move to literals, which releases nothing;
#      the held key is deleted with that IAM command (its id from state), and the
#      next deploy finds it gone and drops the record; the state drops below 19.
#      Then rotating again (the secret reading the key) succeeds.
#   6b a rotation onto a second user created in the same failed deploy keeps the
#      key and that user; the key deleted in IAM, a deploy still reading it is refused,
#      and with the readers off the key the next one drops the record and deletes the user.
#   6c --no-rollback, then cdkd rollback in a fresh process keeps the new key as the
#      stack's key (the secret's revert is refused); --orphan Secret then restores the
#      old key and holds the new one; the journal marks the started readers; --orphan Key refuses.
#      Before that, with S3 refusing state.json writes (state-write-fault.mjs): from the first
#      write, the rollback does not start; from the second, its result is lost, and the state
#      (19) keeps the new key both current and held, so deploy, destroy and the released binary
#      refuse until the rollback is run again (#9008).
#   6d removing the user owning the kept key keeps the user (exit 2, user, key and
#      record kept): the kept old key copy still uses it. CloudFormation's handler
#      deletes a user's remaining keys (#7117); cdkd does too, except a key a cdkd
#      state records. Once the key is deleted in IAM, the next deploy drops the
#      record and deletes the user.
#   7  hold a key again, then cdkd destroy deletes everything, held key included.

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

STACK="CdkdSchemaV18ToV19Migration"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# Per run: the teardown deletes this user's keys, so it must never name another run's user.
USER_NAME="cdkd-schema-v18-v19-$(date +%s)-$$"
USER2_NAME="${USER_NAME}-2"
export CDKD_TEST_USER_NAME="${USER_NAME}"
HOLD_LINE="whose operation in the failed deploy may have read its new credential"
KEPT_LINE="is kept: Fn, Secret may still read its secret."
REMEDY_SENTINEL="IAM allows two access keys per user"
GONE_LINE="The kept copy of Key is gone from IAM"
GONE_SENTINEL="cdkd dropped its record"

RELEASED_CDKD_PACKAGE="@cdkd/cli"
RELEASED_CDKD_VERSION="0.384.23"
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
if [ "${LOCAL_SCHEMA_VERSION}" -lt 19 ]; then
  echo "FAIL: the local binary reads up to schema ${LOCAL_SCHEMA_VERSION}; this fixture needs a v19+ local binary" >&2
  exit 1
fi

ASSERTIONS_RUN=0
STATE_FILE=""
DEPLOY_LOG=""
JSON_OUT=""
JOURNAL_FILE=""
SECRET_ARN=""
FN_NAME="${USER_NAME}-fn"
ROLE_NAME="${USER_NAME}-fn-role"

# A rollback whose result was not saved stops the destroy until it is run again.
settle_rollback() {
  ( set +eu
    node "${LOCAL_DIST}" rollback "${STACK}" --orphan Secret \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1 ) || true
}

cleanup() {
  rc=$?
  set +eu
  # The S3 fault must not reach the teardown's own commands.
  unset NODE_OPTIONS CDKD_TEST_STATE_PUT_FAULT_FROM
  echo "==> cleanup (rc=${rc})"
  case "${STACK}" in
    CdkdSchemaV18ToV19?*) ;;
    *)
      echo "WARN: teardown sweep refused -- STACK='${STACK}' is outside this fixture's scope" >&2
      set -eu
      return
      ;;
  esac
  if [ -f "${LOCAL_DIST}" ]; then
    settle_rollback
    node "${LOCAL_DIST}" destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
  fi
  for u in "${USER_NAME}" "${USER2_NAME}"; do
    case "${u}" in
      cdkd-schema-v18-v19-[0-9]*-[0-9]*)
        # The user is this run's own (a per-run name), so every key on it is one this run created.
        for kid in $(aws iam list-access-keys --user-name "${u}" \
          --query 'AccessKeyMetadata[].AccessKeyId' --output text 2>/dev/null); do
          aws iam delete-access-key --user-name "${u}" --access-key-id "${kid}" >/dev/null 2>&1
        done
        aws iam delete-user --user-name "${u}" >/dev/null 2>&1
        ;;
      *)
        echo "WARN: teardown sweep refused -- user '${u}' is outside this fixture's scope" >&2
        ;;
    esac
  done
  case "${FN_NAME}" in
    cdkd-schema-v18-v19-[0-9]*-[0-9]*-fn)
      aws lambda delete-function --function-name "${FN_NAME}" --region "${REGION}" >/dev/null 2>&1
      ;;
    *) echo "WARN: teardown sweep refused -- FN_NAME='${FN_NAME}' is outside this fixture's scope" >&2 ;;
  esac
  case "${ROLE_NAME}" in
    cdkd-schema-v18-v19-[0-9]*-[0-9]*-fn-role) ;;
    *)
      echo "WARN: teardown sweep refused -- ROLE_NAME='${ROLE_NAME}' is outside this fixture's scope" >&2
      ROLE_NAME=""
      ;;
  esac
  if [ -n "${ROLE_NAME}" ]; then
    for arn in $(aws iam list-attached-role-policies --role-name "${ROLE_NAME}" \
      --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
      aws iam detach-role-policy --role-name "${ROLE_NAME}" --policy-arn "${arn}" >/dev/null 2>&1
    done
    for name in $(aws iam list-role-policies --role-name "${ROLE_NAME}" \
      --query 'PolicyNames[]' --output text 2>/dev/null); do
      aws iam delete-role-policy --role-name "${ROLE_NAME}" --policy-name "${name}" >/dev/null 2>&1
    done
    aws iam delete-role --role-name "${ROLE_NAME}" >/dev/null 2>&1
  fi
  [ -n "${SECRET_ARN}" ] && aws secretsmanager delete-secret --secret-id "${SECRET_ARN}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  # Purge NONCURRENT versions only: a failed run may still need the current state.json.
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent || true
  if [ -n "${RELEASED_TMPDIR}" ] && [ -d "${RELEASED_TMPDIR}" ]; then
    rm -rf "${RELEASED_TMPDIR}"
  fi
  rm -rf "${STATE_FILE:-}" "${DEPLOY_LOG:-}" "${JSON_OUT:-}" "${JOURNAL_FILE:-}"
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
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
# A stale state of an earlier run is destroyed by stack name; no user is swept by name.
if [ -f "${LOCAL_DIST}" ]; then
  settle_rollback
  CDKD_TEST_USER_NAME="cdkd-schema-v18-v19-0-0" node "${LOCAL_DIST}" destroy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >/dev/null 2>&1 || true
fi

STATE_FILE="$(mktemp)"
DEPLOY_LOG="$(mktemp)"
JSON_OUT="$(mktemp)"
JOURNAL_FILE="$(mktemp)"

pass() {
  echo "    OK: $1"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}
fail() {
  echo "FAIL: $1" >&2
  exit 1
}

fetch_state() { # usage: fetch_state <label> — strict
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_FILE}" >/dev/null
  [ -s "${STATE_FILE}" ] || fail "$1: s3://${STATE_BUCKET}/${STATE_KEY} is empty"
}

state_field() { # <jq expression>
  jq -r "$1" "${STATE_FILE}"
}

assert_eq() { # <label> <actual> <expected>
  if [ "$2" != "$3" ]; then
    fail "$1: got '$2', expected '$3'"
  fi
  pass "$1"
}

assert_version() { # <label> <expected>
  assert_eq "$1: state.version" "$(state_field '.version')" "$2"
}

state_version_id() {
  local out
  out="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
    --query VersionId --output text)" || return 1
  [ -n "${out}" ] && [ "${out}" != "None" ] || fail "state.json has no VersionId (is bucket versioning on?)"
  printf '%s' "${out}"
}

run_cdkd() { # <expect: ok|fail|partial (0 or 2)> <label> <binary> <args...>
  local expect="$1" label="$2" bin="$3" rc
  shift 3
  set +e
  AWS_REGION="${REGION}" node "${bin}" "$@" >"${DEPLOY_LOG}" 2>&1
  rc=$?
  set -e
  LAST_RC="${rc}"
  if [ "${expect}" = "ok" ] && [ "${rc}" -ne 0 ]; then
    tail -40 "${DEPLOY_LOG}" >&2
    fail "${label}: exited ${rc}"
  fi
  if [ "${expect}" = "partial" ] && [ "${rc}" -ne 0 ] && [ "${rc}" -ne 2 ]; then
    tail -40 "${DEPLOY_LOG}" >&2
    fail "${label}: exited ${rc}, expected 0 or 2"
  fi
  if [ "${expect}" = "fail" ] && [ "${rc}" -eq 0 ]; then
    tail -40 "${DEPLOY_LOG}" >&2
    fail "${label}: exited 0, expected a refusal"
  fi
  pass "${label}: exited ${rc} (${expect})"
}

run_cdkd_json() { # <label> <binary> <args...>
  local label="$1" bin="$2" rc
  shift 2
  set +e
  AWS_REGION="${REGION}" node "${bin}" "$@" >"${JSON_OUT}" 2>"${DEPLOY_LOG}"
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    tail -40 "${DEPLOY_LOG}" >&2
    fail "${label}: exited ${rc}"
  fi
  jq -e . "${JSON_OUT}" >/dev/null 2>&1 || fail "${label}: stdout is not one JSON document"
  pass "${label}: exited 0 with a JSON document"
}

assert_refusal() { # <label>
  if grep -qF "Unsupported state schema version" "${DEPLOY_LOG}" \
    && ! grep -qF "Unsupported state schema version 19" "${DEPLOY_LOG}"; then
    tail -40 "${DEPLOY_LOG}" >&2
    fail "$1: the output refuses a schema version, but not 19 (sentinel: wording or version drifted)"
  fi
  if ! grep -qF "Unsupported state schema version 19" "${DEPLOY_LOG}"; then
    tail -40 "${DEPLOY_LOG}" >&2
    fail "$1: output lacks 'Unsupported state schema version 19'"
  fi
  if ! grep -qF "Upgrade cdkd" "${DEPLOY_LOG}"; then
    tail -40 "${DEPLOY_LOG}" >&2
    fail "$1: output lacks 'Upgrade cdkd'"
  fi
  pass "$1: output refuses schema 19 and says 'Upgrade cdkd'"
}

# A line of cdkd's own, with an independent sentinel on the same line.
assert_line() { # <label> <line> <sentinel>
  if grep -F -e "$3" "${DEPLOY_LOG}" | grep -qvF -e "$2"; then
    if ! grep -qF -e "$2" "${DEPLOY_LOG}"; then
      tail -40 "${DEPLOY_LOG}" >&2
      fail "$1: a line names '$3' but not '$2' (sentinel: the wording drifted)"
    fi
  fi
  grep -qF -e "$2" "${DEPLOY_LOG}" || { tail -40 "${DEPLOY_LOG}" >&2; fail "$1: output lacks '$2'"; }
  pass "$1: output says '$2'"
}

user_keys() { # [user] the user's access key ids, sorted, strict
  local out
  out="$(aws iam list-access-keys --user-name "${1:-${USER_NAME}}" \
    --query 'AccessKeyMetadata[].AccessKeyId' --output text)" || return 1
  printf '%s\n' ${out} | sort | tr '\n' ' ' | sed 's/ $//'
}

held_count() {
  jq '[.supersededResources[]? | select(.heldForCredentialReaders != null)] | length' "${STATE_FILE}"
}

secret_value() { # strict
  aws secretsmanager get-secret-value --secret-id "${SECRET_ARN}" --region "${REGION}" \
    --query SecretString --output text
}

state_holds() { # <value>: whether state.json contains it; the value goes on stdin, never argv
  printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.exit(s!==""&&require("fs").readFileSync(process.argv[1],"utf8").includes(s)?0:1)})' "${STATE_FILE}"
}

OLD_KEY_SECRET=""
assert_state_keyless() { # <label>: neither the secret's current value nor the old key's is in state.json
  local raw
  raw="$(secret_value)" || fail "$1: could not read the secret"
  if state_holds "${raw}"; then
    raw=""
    fail "$1: state.json holds the secret's value"
  fi
  raw=""
  if [ -n "${OLD_KEY_SECRET}" ] && state_holds "${OLD_KEY_SECRET}"; then
    fail "$1: state.json holds the old key's secret"
  fi
  pass "$1: state.json holds no plaintext (current and old key)"
}

deploy_env() { # reset every fixture toggle, then apply the arguments
  unset CDKD_TEST_SERIAL CDKD_TEST_TAG_REJECTED CDKD_TEST_SECRET_PLAIN CDKD_TEST_USER2 \
    CDKD_TEST_FN_TAG_REJECTED CDKD_TEST_NO_USER
  local kv
  for kv in "$@"; do export "${kv?}"; done
}

echo "==> Phase 0: the released binary (${RELEASED_CDKD_PACKAGE}@${RELEASED_CDKD_VERSION})"
RELEASED_TMPDIR="$(mktemp -d)"
(cd "${RELEASED_TMPDIR}" && npm init -y >/dev/null && npm install --silent "${RELEASED_CDKD_PACKAGE}@${RELEASED_CDKD_VERSION}" >/dev/null)
RELEASED_BIN="${RELEASED_TMPDIR}/node_modules/${RELEASED_CDKD_PACKAGE}/dist/cli.js"
RELEASED_DIR="${RELEASED_TMPDIR}/node_modules/${RELEASED_CDKD_PACKAGE}/dist"
[ -f "${RELEASED_BIN}" ] || fail "the released binary was not installed at ${RELEASED_BIN}"
RELEASED_SCHEMA_VERSION="$(schema_version_of_dist "${RELEASED_DIR}")"
case "${RELEASED_SCHEMA_VERSION}" in
  '' | *[!0-9]*)
    echo "FAIL: could not read the readable schema versions from the released binary's dist/" >&2
    exit 1
    ;;
esac
assert_eq "premise: the released binary reads at most schema 18" "${RELEASED_SCHEMA_VERSION}" "18"

echo "==> Phase 1: deploy under the released binary"
deploy_env CDKD_TEST_SERIAL=1
run_cdkd ok "released deploy" "${RELEASED_BIN}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
fetch_state "released deploy"
SECRET_ARN="$(state_field '.resources.Secret.physicalId')"
[ -n "${SECRET_ARN}" ] && [ "${SECRET_ARN}" != "null" ] || fail "no secret recorded"
KEY_1="$(state_field '.resources.Key.physicalId')"
[ "$(state_field '.resources.Fn.physicalId // ""')" = "${FN_NAME}" ] ||
  fail "state does not record Fn as this run's function"
[ "$(state_field '.resources.FnRole.physicalId // ""')" = "${ROLE_NAME}" ] ||
  fail "state does not record FnRole as this run's role"
pass "released deploy: the function and its role are recorded"
assert_version "released deploy" "16"
assert_eq "released deploy: the user holds the one recorded key" "$(user_keys)" "${KEY_1}"
# The secret holds KEY_1's secret now: kept in memory only, to check no later state holds it.
OLD_KEY_SECRET="$(secret_value)" || fail "released deploy: could not read the secret"
VID_RELEASED="$(state_version_id)"

echo "==> Phase 2: the local binary READS the released record"
run_cdkd_json "local state show (v16)" "${LOCAL_DIST}" state show "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json
assert_eq "local state show (v16): the record is version 16" "$(jq -r '.state.version' "${JSON_OUT}")" "16"
assert_eq "local reads (v16): state.json VersionId is unchanged" "$(state_version_id)" "${VID_RELEASED}"

echo "==> Phase 3: a rotation whose reader updates start, then fail: the new key is held"
deploy_env CDKD_TEST_SERIAL=2 CDKD_TEST_TAG_REJECTED=true
run_cdkd fail "local rotation (tag rejected)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_line "local rotation (tag rejected)" "${HOLD_LINE}" "still use it"
fetch_state "local rotation (tag rejected)"
assert_version "local rotation (tag rejected)" "19"
assert_eq "local rotation: state re-adopted the old key" "$(state_field '.resources.Key.physicalId')" "${KEY_1}"
KEY_2="$(state_field '[.supersededResources[]? | select(.logicalId == "Key")][0].state.physicalId // ""')"
[ -n "${KEY_2}" ] && [ "${KEY_2}" != "${KEY_1}" ] || fail "local rotation: no new key is recorded superseded"
pass "local rotation: the new key is recorded superseded"
assert_eq "local rotation: the held entry names the function and the secret" \
  "$(state_field '[.supersededResources[] | select(.logicalId == "Key") | .heldForCredentialReaders.holders[] | .logicalId] | sort | join(",")')" \
  "Fn,Secret"
assert_eq "local rotation: both keys are live" "$(user_keys)" "$(printf '%s\n' "${KEY_1}" "${KEY_2}" | sort | tr '\n' ' ' | sed 's/ $//')"
assert_state_keyless "local rotation"
VID_V19="$(state_version_id)"

echo "==> Phase 4: the released binary refuses the v19 record"
run_cdkd fail "released state show over v19" "${RELEASED_BIN}" state show "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}"
assert_refusal "released state show over v19"
run_cdkd fail "released deploy over v19" "${RELEASED_BIN}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_refusal "released deploy over v19"
assert_eq "released refusals: state.json VersionId is unchanged" "$(state_version_id)" "${VID_V19}"

echo "==> Phase 5: a deploy with nothing to change keeps the held key and names the IAM delete"
deploy_env CDKD_TEST_SERIAL=1
run_cdkd ok "local deploy (no change)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_line "local deploy (no change)" "${KEPT_LINE}" "${REMEDY_SENTINEL}"
assert_line "local deploy (no change): the remedy command" \
  "aws iam delete-access-key --user-name ${USER_NAME} --access-key-id ${KEY_2}" "${REMEDY_SENTINEL}"
fetch_state "local deploy (no change)"
assert_eq "local deploy (no change): the held entry is kept" "$(held_count)" "1"
assert_eq "local deploy (no change): both keys are still live" "$(user_keys)" "$(printf '%s\n' "${KEY_1}" "${KEY_2}" | sort | tr '\n' ' ' | sed 's/ $//')"

echo "==> Phase 6: the named remedy: readers off the key, the held key deleted in IAM, then deploy"
deploy_env CDKD_TEST_SERIAL=1 CDKD_TEST_SECRET_PLAIN=true
run_cdkd ok "local deploy (readers off the key)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
# A reader changed to another value proves nothing: only its absence or the key's releases it.
assert_line "local deploy (readers off the key): still kept" "${KEPT_LINE}" "${REMEDY_SENTINEL}"
fetch_state "local deploy (readers off the key)"
assert_eq "local deploy (readers off the key): the held entry is kept" "$(held_count)" "1"
assert_eq "local deploy (readers off the key): both keys are still live" "$(user_keys)" "$(printf '%s\n' "${KEY_1}" "${KEY_2}" | sort | tr '\n' ' ' | sed 's/ $//')"
HELD_KEY="$(state_field '[.supersededResources[] | select(.heldForCredentialReaders != null) | .state.physicalId][0] // ""')"
[ "${HELD_KEY}" = "${KEY_2}" ] || fail "the held entry names '${HELD_KEY}', expected the kept key"
aws iam delete-access-key --user-name "${USER_NAME}" --access-key-id "${HELD_KEY}"
pass "the kept key (its id from state) is deleted in IAM"
run_cdkd ok "local deploy (kept key deleted)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if grep -qF "${KEPT_LINE}" "${DEPLOY_LOG}"; then
  tail -40 "${DEPLOY_LOG}" >&2
  fail "local deploy (kept key deleted): still warns the key is kept"
fi
pass "local deploy (kept key deleted): no kept line"
assert_line "local deploy (kept key deleted)" "${GONE_LINE}" "${GONE_SENTINEL}"
fetch_state "local deploy (kept key deleted)"
V="$(state_field '.version')"
[ "${V}" -lt 19 ] || fail "local deploy (kept key deleted): state.version is ${V}, expected below 19"
pass "local deploy (kept key deleted): state.version ${V} is below 19"
assert_eq "local deploy (kept key deleted): no held entry is left" "$(held_count)" "0"
assert_eq "local deploy (kept key deleted): only the recorded key is live" "$(user_keys)" "${KEY_1}"
# The remedy's last step: rotating again (the secret reading the key) now fits IAM's two keys.
deploy_env CDKD_TEST_SERIAL=4
run_cdkd ok "local rotation after the remedy" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
fetch_state "local rotation after the remedy"
KEY_4="$(state_field '.resources.Key.physicalId')"
[ -n "${KEY_4}" ] && [ "${KEY_4}" != "${KEY_1}" ] || fail "local rotation after the remedy: the key did not rotate"
pass "local rotation after the remedy: the key rotated"
assert_eq "local rotation after the remedy: only the new key is live" "$(user_keys)" "${KEY_4}"
assert_eq "local rotation after the remedy: nothing is held" "$(held_count)" "0"
assert_state_keyless "local rotation after the remedy"

echo "==> Phase 6b: a rotation onto a user the failed deploy created keeps the key and the user"
deploy_env CDKD_TEST_SERIAL=4 CDKD_TEST_USER2=true CDKD_TEST_TAG_REJECTED=true
run_cdkd fail "local rotation onto a new user (tag rejected)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
fetch_state "local rotation onto a new user"
assert_eq "local rotation onto a new user: one held entry" "$(held_count)" "1"
assert_eq "local rotation onto a new user: the held entry names the user it keeps" \
  "$(state_field '[.supersededResources[] | select(.heldForCredentialReaders != null) | .heldForCredentialReaders.user.logicalId][0] // ""')" "User2"
assert_eq "local rotation onto a new user: the user stays in state" \
  "$(state_field '.resources.User2.physicalId // ""')" "${USER2_NAME}"
KEY_U2="$(user_keys "${USER2_NAME}")" || fail "could not list ${USER2_NAME}'s keys"
[ -n "${KEY_U2}" ] && [ "${KEY_U2}" = "$(state_field '[.supersededResources[] | select(.heldForCredentialReaders != null) | .state.physicalId][0] // ""')" ] ||
  fail "local rotation onto a new user: the new user does not hold exactly the kept key"
pass "local rotation onto a new user: the new user holds exactly the kept key"
assert_eq "local rotation onto a new user: the old user keeps its key" "$(user_keys)" "${KEY_4}"
aws iam delete-access-key --user-name "${USER2_NAME}" --access-key-id "${KEY_U2}"
pass "the kept key on the new user is deleted in IAM"
# The Secret still holds the deleted key's secret, so a deploy that keeps reading the key is refused.
STATE_BEFORE_REFUSAL="$(state_version_id)"
deploy_env CDKD_TEST_SERIAL=4
run_cdkd fail "local deploy still reading the deleted kept key" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_line "local deploy still reading the deleted kept key: refused" \
  "Secret reads Key.SecretAccessKey" "(AWS::IAM::AccessKey)"
assert_eq "local deploy still reading the deleted kept key: state.json VersionId is unchanged" \
  "$(state_version_id)" "${STATE_BEFORE_REFUSAL}"
# Remedy step 1: the readers come off the kept key.
deploy_env CDKD_TEST_SERIAL=4 CDKD_TEST_SECRET_PLAIN=true
run_cdkd ok "local deploy (kept key on the new user deleted)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_line "local deploy (kept key on the new user deleted)" "${GONE_LINE}" "${GONE_SENTINEL}"
fetch_state "local deploy (kept key on the new user deleted)"
assert_eq "local deploy (kept key on the new user deleted): no held entry is left" "$(held_count)" "0"
assert_eq "local deploy (kept key on the new user deleted): the user left state" \
  "$(state_field '.resources.User2.physicalId // ""')" ""
assert_gone "user ${USER2_NAME} still exists after its kept key was deleted" \
  aws iam get-user --user-name "${USER2_NAME}"
pass "the new user is deleted once its kept key is gone"

echo "==> Phase 6c: --no-rollback, then cdkd rollback in a fresh process keeps the key"
# The secret's update completes; the function's fails after it landed.
deploy_env CDKD_TEST_SERIAL=5 CDKD_TEST_FN_TAG_REJECTED=true
run_cdkd fail "local rotation (--no-rollback)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback
aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" "${JOURNAL_FILE}" >/dev/null
[ -s "${JOURNAL_FILE}" ] || fail "no rollback journal after the --no-rollback deploy"
assert_eq "journal: the rotation records that readers exist" \
  "$(jq -r '[.segments[].operations[] | select(.logicalId == "Key") | .readersPresent][0] // ""' "${JOURNAL_FILE}")" "true"
assert_eq "journal: a reader's start marked the rotation" \
  "$(jq -r '[.segments[].operations[] | select(.logicalId == "Key") | .readerStarted][0] // ""' "${JOURNAL_FILE}")" "true"
assert_eq "journal: the rotation names the completed secret and the failed function" \
  "$(jq -r '[.segments[].operations[] | select(.logicalId == "Key") | .startedReaders[]?] | unique | join(",")' "${JOURNAL_FILE}")" "Fn,Secret"
KEY_5="$(jq -r '[.segments[].operations[] | select(.logicalId == "Key") | .physicalId][0] // ""' "${JOURNAL_FILE}")"
[ -n "${KEY_5}" ] && [ "${KEY_5}" != "${KEY_4}" ] || fail "the journal names no new key"
pass "journal: the rotation names a new key"
run_cdkd fail "local cdkd rollback --orphan Key" "${LOCAL_DIST}" rollback "${STACK}" --orphan Key \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_line "local cdkd rollback --orphan Key: refused" "cdkd will not orphan Key" "Nothing was changed"
# The secret holds the new key's secret and its old one is not stored: its revert is refused, so
# the new key stays the stack's key (the old key is not restored) and the rollback fails.
run_cdkd fail "local cdkd rollback" "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_line "local cdkd rollback: the plan keeps the new key as the stack's key" \
  "KEEP the new key as the stack's key and do not restore the old one: Secret" "cannot be rolled back (it may hold the new key's"
fetch_state "local cdkd rollback"
assert_eq "local cdkd rollback: the new key stays the stack's key" \
  "$(state_field '.resources.Key.physicalId // ""')" "${KEY_5}"
assert_eq "local cdkd rollback: nothing is held yet" "$(held_count)" "0"
# The plan's other way out: leave the secret as the deploy made it; the old key is restored and
# the new one kept for its readers.
STATE_BEFORE_FAULT="$(state_version_id)"
BOTH_KEYS="$(printf '%s\n' "${KEY_4}" "${KEY_5}" | sort | tr '\n' ' ' | sed 's/ $//')"
export NODE_OPTIONS="--import=${PWD}/state-write-fault.mjs"
export CDKD_TEST_STATE_PUT_FAULT_FROM=1
run_cdkd fail "local cdkd rollback, no state write lands" "${LOCAL_DIST}" rollback "${STACK}" --orphan Secret \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_line "no state write lands: the fault fired" "[state-write-fault] refusing state.json PUT 1" "[state-write-fault]"
assert_line "no state write lands: the rollback did not start" "Not rolling back ${STACK}" "Nothing was reverted"
assert_eq "no state write lands: state.json is untouched" "$(state_version_id)" "${STATE_BEFORE_FAULT}"
assert_eq "no state write lands: both keys are live" "$(user_keys)" "${BOTH_KEYS}"
export CDKD_TEST_STATE_PUT_FAULT_FROM=2
run_cdkd fail "local cdkd rollback, its result is not saved" "${LOCAL_DIST}" rollback "${STACK}" --orphan Secret \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
unset NODE_OPTIONS CDKD_TEST_STATE_PUT_FAULT_FROM
assert_line "its result is not saved: the fault fired" "[state-write-fault] refusing state.json PUT 2" "[state-write-fault]"
fetch_state "its result is not saved"
assert_version "its result is not saved" "19"
assert_eq "its result is not saved: the new key is still the current record" \
  "$(state_field '.resources.Key.physicalId // ""')" "${KEY_5}"
assert_eq "its result is not saved: the new key is held too" \
  "$(state_field '[.supersededResources[]? | select(.heldForCredentialReaders != null) | .state.physicalId] | join(",")')" "${KEY_5}"
assert_eq "its result is not saved: both keys are live" "$(user_keys)" "${BOTH_KEYS}"
STATE_UNSAVED="$(state_version_id)"
run_cdkd fail "local deploy over the unsaved rollback" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_line "local deploy over the unsaved rollback: refused" "Not running cdkd deploy on ${STACK}" "its result was never saved"
run_cdkd fail "local destroy over the unsaved rollback" "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_line "local destroy over the unsaved rollback: refused" "Not running cdkd destroy on ${STACK}" "its result was never saved"
run_cdkd fail "released deploy over the unsaved rollback" "${RELEASED_BIN}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_refusal "released deploy over the unsaved rollback"
assert_eq "the refused commands wrote no state" "$(state_version_id)" "${STATE_UNSAVED}"
# The function's failed update stays journaled without --revert-failed.
run_cdkd partial "local cdkd rollback --orphan Secret" "${LOCAL_DIST}" rollback "${STACK}" --orphan Secret \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
fetch_state "local cdkd rollback --orphan Secret"
assert_version "local cdkd rollback --orphan Secret" "19"
assert_eq "local cdkd rollback --orphan Secret: the kept key is the new one" \
  "$(state_field '[.supersededResources[] | select(.heldForCredentialReaders != null) | .state.physicalId][0] // ""')" "${KEY_5}"
assert_eq "local cdkd rollback --orphan Secret: the completed secret is a holder" \
  "$(state_field '[.supersededResources[] | select(.heldForCredentialReaders != null) | .heldForCredentialReaders.holders[] | .logicalId] | sort | join(",")')" "Fn,Secret"
assert_eq "local cdkd rollback --orphan Secret: both keys are live" "$(user_keys)" "$(printf '%s\n' "${KEY_4}" "${KEY_5}" | sort | tr '\n' ' ' | sed 's/ $//')"
# A third key is refused by IAM; the warning comes first, with the kept key's id.
deploy_env CDKD_TEST_SERIAL=6
run_cdkd fail "local rotation over the kept key" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_line "local rotation over the kept key: the remedy command" \
  "aws iam delete-access-key --user-name ${USER_NAME} --access-key-id ${KEY_5}" "${REMEDY_SENTINEL}"
deploy_env CDKD_TEST_SERIAL=4 CDKD_TEST_SECRET_PLAIN=true
run_cdkd ok "local deploy (readers off the kept key)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
echo "==> Phase 6d: removing the user owning the kept key keeps it while the key is kept"
# The kept old key copy still uses the user, so its removal is kept before any IAM call.
deploy_env CDKD_TEST_NO_USER=true
run_cdkd fail "local deploy removing the user owning the kept key" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_eq "local deploy removing the user owning the kept key: exits 2" "${LAST_RC}" "2"
assert_line "local deploy removing the user owning the kept key: the user is kept" \
  "User (AWS::IAM::User) was removed from the template, but the old Key still uses it and is kept" \
  "its cdkd state record was KEPT"
aws iam get-user --user-name "${USER_NAME}" >/dev/null || fail "the user owning the kept key was deleted"
pass "the user owning the kept key still exists"
assert_eq "the kept key alone is left on the user" "$(user_keys)" "${KEY_5}"
fetch_state "local deploy removing the user owning the kept key"
assert_eq "local deploy removing the user owning the kept key: state keeps the user" \
  "$(state_field '.resources.User.physicalId // ""')" "${USER_NAME}"
aws iam delete-access-key --user-name "${USER_NAME}" --access-key-id "${KEY_5}"
pass "the kept key ${KEY_5} is deleted in IAM"
run_cdkd ok "local deploy (kept key deleted, again)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_line "local deploy (kept key deleted, again)" "${GONE_LINE}" "${GONE_SENTINEL}"
fetch_state "local deploy (kept key deleted, again)"
assert_eq "local deploy (kept key deleted, again): no held entry is left" "$(held_count)" "0"
assert_eq "local deploy (kept key deleted, again): the user left state" \
  "$(state_field '.resources.User.physicalId // ""')" ""
assert_gone "user ${USER_NAME} still exists once its kept key was deleted" \
  aws iam get-user --user-name "${USER_NAME}"
pass "the user is deleted once the kept key is gone"
deploy_env CDKD_TEST_SERIAL=4
run_cdkd ok "local deploy re-creating the user and its key" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

echo "==> Phase 7: hold a key again, then cdkd destroy deletes everything"
deploy_env CDKD_TEST_SERIAL=3 CDKD_TEST_TAG_REJECTED=true
run_cdkd fail "local rotation again (tag rejected)" "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
fetch_state "local rotation again"
assert_version "local rotation again" "19"
assert_eq "local rotation again: one held entry" "$(held_count)" "1"
deploy_env CDKD_TEST_SERIAL=1
run_cdkd ok "local destroy" "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
pass "the state file is gone after the destroy"
assert_gone "user ${USER_NAME} (and so its held key) still exists after the destroy" \
  aws iam get-user --user-name "${USER_NAME}"
pass "the user and every key are gone after the destroy"
assert_gone "function ${FN_NAME} still exists after the destroy" \
  aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
pass "the function is gone after the destroy"
# A deleted secret may still answer describe with DeletedDate set (scheduled deletion): that
# counts as deleted.
if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" --region "${REGION}"; then
  SECRET_DELETED="GONE"
elif ! SECRET_DELETED="$(aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" \
    --region "${REGION}" --query DeletedDate --output text 2>&1)"; then
  # The secret can vanish between gone_probe and this requery.
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${SECRET_DELETED}" \
    && SECRET_DELETED="GONE" \
    || fail "describe-secret requery undetermined: ${SECRET_DELETED}"
fi
[ "${SECRET_DELETED}" = "GONE" ] || { [ -n "${SECRET_DELETED}" ] && [ "${SECRET_DELETED}" != "None" ]; } \
  || fail "secret ${SECRET_ARN} is still active after the destroy"
pass "the secret is deleted after the destroy"
OLD_KEY_SECRET=""

trap - EXIT INT TERM
cleanup
# Purge AFTER cleanup: its sweeps can write delete markers.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" \
  "schema-v18-to-v19-migration state teardown"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))

# Exact count maintained by hand: update it when adding or removing an assertion.
EXPECTED_ASSERTIONS=116
if [ "${ASSERTIONS_RUN:-0}" -ne "${EXPECTED_ASSERTIONS}" ]; then
  echo "FAIL: ${ASSERTIONS_RUN:-0} assertions executed, expected exactly ${EXPECTED_ASSERTIONS} — a block was skipped," >&2
  echo "      so this run proves less than it claims." >&2
  exit 1
fi

echo ""
echo "==> schema-v18-to-v19-migration test passed (the released record is read by the local binary, a rotation whose secret and function updates started keeps the new key held and stamps 19, the released binary refuses it without a write, a no-change deploy keeps the held key and names the IAM delete, moving the readers off releases nothing, deleting the key in IAM (the named remedy) lets the next deploy drop it below 19, rotating again then succeeds, a rollback starts nothing until its hold is saved and an unsaved result stops the next deploy, destroy and released binary, a key kept on a user the failed deploy created keeps that user until the key is gone, and the destroy deletes a held key too); ${ASSERTIONS_RUN} assertions executed"
echo "[verify] PASS -- schema-v18-to-v19-migration"
