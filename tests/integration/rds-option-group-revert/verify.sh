#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#7238.
#
# Cloud Control's read model of an RDS option group lists EVERY setting of
# each option, and `cdkd drift --revert` replaced `/OptionConfigurations` with
# that recorded snapshot. RDS refuses a non-modifiable setting
# ("The setting: SERVER_AUDIT_LOGGING cannot be modified") and a valueless one
# ("Value cannot be empty for setting: SERVER_AUDIT_INCL_USERS"), so every
# revert failed. RDS also lists the settings in a new order after a modify,
# which the drift compare read as drift.
#
# Phases:
#   1. Deploy (SERVER_AUDIT_EVENTS=CONNECT). Premise: Cloud Control
#      provisioned, and the recorded read model holds SERVER_AUDIT_LOGGING and
#      a valueless SERVER_AUDIT_INCL_USERS.
#   2. `cdkd drift` exits 0.
#   3. Out of band: SERVER_AUDIT_EVENTS=QUERY and the modifiable, undeclared
#      SERVER_AUDIT_QUERY_LOG_LIMIT=2048. `cdkd drift` exits 1.
#   4. `cdkd drift --revert -y` exits 0: EVENTS is CONNECT again and
#      QUERY_LOG_LIMIT is the recorded 1024. `cdkd drift` exits 0 (the
#      reordered settings are no drift).
#   5. Out of band: QUERY_LOG_LIMIT=2048, then `cdkd drift --accept -y`, so the
#      record holds 2048 (and EVENTS, which the same call resets to its
#      default CONNECT,QUERY). Then out of band EVENTS=QUERY.
#   6. `cdkd drift --revert -y` exits 0: EVENTS is the recorded CONNECT,QUERY
#      and QUERY_LOG_LIMIT keeps the recorded 2048 (a revert sending only the
#      declared setting resets it to its default 1024). `cdkd drift` exits 0.
#   7. Destroy + gone-probes.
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

STACK="CdkdRdsOptionGroupRevertExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
DRIFT_LOG=""
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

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

run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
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
# The logical id of the record whose constructPath is <path>.
logical_id_at() { # usage: logical_id_at <constructPath>
  jq -r --arg p "$1" '[.resources | to_entries[] | select(.value.constructPath == $p) | .key] | if length == 1 then .[0] else empty end' \
    <<<"${STATE_JSON}"
}
setting() { # usage: setting <name> -> its live value as text
  aws rds describe-option-groups --region "${REGION}" --option-group-name "${OG}" \
    --query "OptionGroupsList[0].Options[?OptionName=='MARIADB_AUDIT_PLUGIN'] | [0].OptionSettings[?Name=='$1'] | [0].Value" \
    --output text
}
expect_settings() { # usage: expect_settings <events> <query log limit> <phase label>
  local events limit
  events="$(setting SERVER_AUDIT_EVENTS)" || return 1
  limit="$(setting SERVER_AUDIT_QUERY_LOG_LIMIT)" || return 1
  if [ "${events}" != "$1" ] || [ "${limit}" != "$2" ]; then
    echo "FAIL: $3: live SERVER_AUDIT_EVENTS / QUERY_LOG_LIMIT are '${events}' / '${limit}', want '$1' / '$2'" >&2
    exit 1
  fi
  echo "    ok: $3: SERVER_AUDIT_EVENTS=$1, SERVER_AUDIT_QUERY_LOG_LIMIT=$2"
}
oob_settings() { # usage: oob_settings <OptionSettings shorthand list>
  aws rds add-option-to-option-group --region "${REGION}" --option-group-name "${OG}" --apply-immediately \
    --options "OptionName=MARIADB_AUDIT_PLUGIN,OptionSettings=[$1]" >/dev/null
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
OG_ID="$(logical_id_at "${STACK}/OG/Resource")"
if [ -z "${OG_ID}" ]; then
  echo "FAIL: Phase 1: the state lacks the option group record" >&2
  exit 1
fi
if [ "$(jq -r --arg id "${OG_ID}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "cc-api" ]; then
  echo "FAIL: premise: ${OG_ID} is not Cloud Control provisioned" >&2
  exit 1
fi
OG="$(jq -r --arg id "${OG_ID}" '.resources[$id].physicalId // empty' <<<"${STATE_JSON}")"
if [ -z "${OG}" ]; then
  echo "FAIL: Phase 1: the option group record has no physical id" >&2
  exit 1
fi
# Premise: the recorded read model holds what RDS refuses to be sent.
RECORDED="$(jq -c --arg id "${OG_ID}" '[.resources[$id].observedProperties.OptionConfigurations[].OptionSettings[]
  | select(.Name == "SERVER_AUDIT_LOGGING" or (.Name == "SERVER_AUDIT_INCL_USERS" and (has("Value") | not)))] | length' \
  <<<"${STATE_JSON}")"
if [ "${RECORDED}" != "2" ]; then
  echo "FAIL: premise: the recorded read model lacks SERVER_AUDIT_LOGGING or a valueless SERVER_AUDIT_INCL_USERS" >&2
  exit 1
fi
expect_settings CONNECT 1024 "Phase 1"

echo "==> Phase 2: cdkd drift on the fresh stack reports no drift"
run_drift
expect_drift_rc 0 "Phase 2"

echo "==> Phase 3: change SERVER_AUDIT_EVENTS and an undeclared setting out of band"
oob_settings '{Name=SERVER_AUDIT_EVENTS,Value=QUERY},{Name=SERVER_AUDIT_QUERY_LOG_LIMIT,Value=2048}'
expect_settings QUERY 2048 "Phase 3"
run_drift
expect_drift_rc 1 "Phase 3"
if ! grep -qF "${OG_ID} (AWS::RDS::OptionGroup)" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 3: no drift block for ${OG_ID} — the report wording drifted" >&2
  exit 1
fi

echo "==> Phase 4: cdkd drift --revert -y reverts to the recorded settings"
run_drift --revert -y
expect_drift_rc 0 "Phase 4"
expect_settings CONNECT 1024 "Phase 4"
run_drift
expect_drift_rc 0 "Phase 4 (re-read)"

echo "==> Phase 5: the record holds QUERY_LOG_LIMIT=2048 (accepted), then EVENTS changes out of band"
# Setting only QUERY_LOG_LIMIT resets SERVER_AUDIT_EVENTS to its default.
oob_settings '{Name=SERVER_AUDIT_QUERY_LOG_LIMIT,Value=2048}'
expect_settings CONNECT,QUERY 2048 "Phase 5"
run_drift --accept -y
expect_drift_rc 0 "Phase 5 (accept)"
run_drift
expect_drift_rc 0 "Phase 5 (re-read)"
oob_settings '{Name=SERVER_AUDIT_EVENTS,Value=QUERY},{Name=SERVER_AUDIT_QUERY_LOG_LIMIT,Value=2048}'
expect_settings QUERY 2048 "Phase 5"

echo "==> Phase 6: cdkd drift --revert -y keeps the recorded undeclared setting"
run_drift --revert -y
expect_drift_rc 0 "Phase 6"
expect_settings CONNECT,QUERY 2048 "Phase 6"
run_drift
expect_drift_rc 0 "Phase 6 (re-read)"

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "option group ${OG} leaked" aws rds describe-option-groups --region "${REGION}" --option-group-name "${OG}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
echo "PASS: rds-option-group-revert"
