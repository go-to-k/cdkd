#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#7241.
#
# `AWS::Glue::DataCatalogEncryptionSettings` is ACCOUNT-level (one per
# account and region) and Cloud Control-routed. Its read model keeps
# `EncryptionAtRest.SseAwsKmsKeyId` beside SSE-KMS and
# `ConnectionPasswordEncryption.KmsKeyId` beside password encryption, and
# `cdkd drift --revert` replaces the whole `DataCatalogEncryptionSettings`
# with that read-back. Reverting an out-of-band SSE-KMS to the template's
# DISABLED therefore sent the key and failed ("EncryptionMode is NONE but
# KmsKeyId is specified"); so did reverting password encryption to false
# (InvalidInputException).
#
# The fixture changes an account-level setting: the settings found before the
# run are saved first and put back on EVERY exit (the EXIT / INT / TERM
# traps), and the last phase asserts they were.
#
# Phases:
#   1. Save the account's settings. Deploy v1 (at rest DISABLED, password
#      encryption on). Premise: Cloud Control provisioned.
#   2. `cdkd drift` exits 0.
#   3. Out of band: at rest SSE-KMS (AWS managed key).
#   4. `cdkd drift` exits 1 naming the mode.
#   5. `cdkd drift --revert -y` exits 0: at rest DISABLED again, no key.
#   6. `cdkd drift` exits 0.
#   7. Deploy v2 (at rest SSE-KMS, password encryption off).
#   8. `cdkd drift` exits 0.
#   9. Out of band: password encryption on (AWS managed key).
#  10. `cdkd drift` exits 1 naming the flag.
#  11. `cdkd drift --revert -y` exits 0: password encryption off, no key.
#  12. `cdkd drift` exits 0.
#  13. Destroy; the state is gone and the saved settings are back.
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

STACK="CdkdCcGlueCatalogEncryptionExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
DRIFT_LOG=""
SAVED=""
KEY="alias/aws/glue"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The account's settings, sorted, as one line.
settings() {
  aws glue get-data-catalog-encryption-settings --region "${REGION}" </dev/null |
    jq -cS '.DataCatalogEncryptionSettings'
}
# Put the saved settings back (no-op before they were saved).
restore_settings() {
  [ -n "${SAVED}" ] || return 0
  echo "==> Restoring the account's Glue Data Catalog encryption settings: ${SAVED}"
  aws glue put-data-catalog-encryption-settings --region "${REGION}" \
    --data-catalog-encryption-settings "${SAVED}" </dev/null
}

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}"
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
  fi
  restore_settings ||
    echo "WARN: the account's Glue Data Catalog encryption settings were NOT restored; put them back: ${SAVED}" >&2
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

echo "==> Phase 1: save the account's settings"
# Before the pre-run cleanup: its destroy of a leftover stack would change them.
SAVED="$(settings)"
if [ -z "${SAVED}" ] || [ "${SAVED}" = "null" ]; then
  SAVED=""
  echo "FAIL: could not read the account's Glue Data Catalog encryption settings" >&2
  exit 1
fi
echo "    saved: ${SAVED}"

echo "==> Pre-run cleanup"
cleanup

run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1 </dev/null
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}
expect_drift_names() { # usage: expect_drift_names <property path fragment> <phase label>
  if ! grep -qF "$1" "${DRIFT_LOG}"; then
    echo "FAIL: $2: the drift output does not name $1 — the report wording drifted" >&2
    exit 1
  fi
}
expect_settings() { # usage: expect_settings '<sorted jq -cS JSON>' <phase label>
  local got
  got="$(settings)"
  if [ "${got}" != "$1" ]; then
    echo "FAIL: $2: the account's settings are ${got}, want $1" >&2
    exit 1
  fi
  echo "    ok: $2: ${got}"
}
put_settings() { # usage: put_settings '<JSON>'
  aws glue put-data-catalog-encryption-settings --region "${REGION}" \
    --data-catalog-encryption-settings "$1" </dev/null
}
# The settings each phase expects, spelled as `jq -cS` prints them.
sorted() { jq -cS . <<<"$1"; }
CPE_ON="{\"AwsKmsKeyId\":\"${KEY}\",\"ReturnConnectionPasswordEncrypted\":true}"
CPE_OFF='{"ReturnConnectionPasswordEncrypted":false}'
EAR_OFF='{"CatalogEncryptionMode":"DISABLED"}'
EAR_KMS="{\"CatalogEncryptionMode\":\"SSE-KMS\",\"SseAwsKmsKeyId\":\"${KEY}\"}"
V1="$(sorted "{\"ConnectionPasswordEncryption\":${CPE_ON},\"EncryptionAtRest\":${EAR_OFF}}")"
V1_OOB="$(sorted "{\"ConnectionPasswordEncryption\":${CPE_ON},\"EncryptionAtRest\":${EAR_KMS}}")"
V2="$(sorted "{\"ConnectionPasswordEncryption\":${CPE_OFF},\"EncryptionAtRest\":${EAR_KMS}}")"
V2_OOB="${V1_OOB}"

echo "==> Phase 1: deploy v1"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes </dev/null
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
LID="$(jq -r --arg p "${STACK}/Settings" \
  '[.resources | to_entries[] | select(.value.constructPath == $p) | .key] | if length == 1 then .[0] else empty end' \
  <<<"${STATE_JSON}")"
if [ -z "${LID}" ]; then
  echo "FAIL: Phase 1: the state lacks the Settings record" >&2
  exit 1
fi
if [ "$(jq -r --arg id "${LID}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "cc-api" ]; then
  echo "FAIL: premise: Settings is not Cloud Control provisioned" >&2
  exit 1
fi
expect_settings "${V1}" "Phase 1"

echo "==> Phase 2: cdkd drift on the fresh stack reports no drift"
run_drift
expect_drift_rc 0 "Phase 2"

echo "==> Phase 3: at-rest encryption SSE-KMS, out of band"
put_settings "${V1_OOB}"
expect_settings "${V1_OOB}" "Phase 3"

echo "==> Phase 4: cdkd drift reports the mode"
run_drift
expect_drift_rc 1 "Phase 4"
expect_drift_names "CatalogEncryptionMode" "Phase 4"

echo "==> Phase 5: cdkd drift --revert -y restores DISABLED without the key"
run_drift --revert -y
expect_drift_rc 0 "Phase 5"
expect_settings "${V1}" "Phase 5"

echo "==> Phase 6: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 6"

echo "==> Phase 7: deploy v2"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes </dev/null
expect_settings "${V2}" "Phase 7"

echo "==> Phase 8: cdkd drift after the update is clean"
run_drift
expect_drift_rc 0 "Phase 8"

echo "==> Phase 9: password encryption on, out of band"
put_settings "${V2_OOB}"
expect_settings "${V2_OOB}" "Phase 9"

echo "==> Phase 10: cdkd drift reports the flag"
run_drift
expect_drift_rc 1 "Phase 10"
expect_drift_names "ReturnConnectionPasswordEncrypted" "Phase 10"

echo "==> Phase 11: cdkd drift --revert -y turns password encryption off without the key"
run_drift --revert -y
expect_drift_rc 0 "Phase 11"
expect_settings "${V2}" "Phase 11"

echo "==> Phase 12: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 12"

echo "==> Phase 13: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force </dev/null
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    settings after destroy: $(settings)"
restore_settings
expect_settings "${SAVED}" "Phase 13 (restored)"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
echo "PASS: cc-glue-catalog-encryption"
