#!/usr/bin/env bash
# verify.sh -- cdkd AWS::KinesisVideo::Stream and AWS::KinesisVideo::SignalingChannel
# update and drift revert without `Tags` (issue #7798).
#
# Neither type has an SDK provider, so both go through Cloud Control, whose read
# model for an untagged resource carries `"Tags": []`. Cloud Control applies the
# update patch on top of that model and its own model validation refuses the
# merged model (`#/Tags: expected minimum item count: 1, found: 0`), on
# `cdkd deploy` and on `cdkd drift --revert` alike. cdkd now adds `remove /Tags`
# (`src/provisioning/cc-read-back-empty-keys.ts`).
#
# Phases:
#   1. Deploy a stream (24 h retention) and a signaling channel (TTL 60 s), both
#      without tags. Assert: state records both on the Cloud Control route, AWS
#      reports the template's values, and the premise holds: the Cloud Control
#      read model carries `Tags: []`.
#   2. UPDATE (CDKD_TEST_UPDATE=true: retention 48 h, TTL 120 s). Assert both
#      reached AWS and neither was replaced (same ARN, same creation time).
#   3. Change both out of band (retention 36 h, TTL 90 s). Assert `cdkd drift`
#      reports both, then `cdkd drift --revert` restores 48 h / 120 s, replaces
#      nothing, and a second drift no longer reports either.
#   4. Destroy. Assert both resources and the state file are gone.
#
# Required env vars: STATE_BUCKET; AWS_REGION (defaults us-east-1).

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

# revert_identity_* : prove a drift --revert kept every resource it touched (#6639).
. ../revert-identity.sh
export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdKinesisVideoEmptyTagsUpdate"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STREAM_LOGICAL="Stream"
CHANNEL_LOGICAL="Channel"
STREAM_NAME="${STACK}-stream"
CHANNEL_NAME="${STACK}-channel"
DRIFT_OUT="${TMPDIR:-/tmp}/cdkd-7798-drift.$$.log"
REVERT_DIR=""
REVERT_PFX=""

CLEANED_UP=0
PRE_RUN=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DRIFT_OUT}"
  if [ -n "${REVERT_DIR:-}" ]; then
    rm -f "${REVERT_DIR}"/revert.*
    rmdir "${REVERT_DIR}" 2>/dev/null
  fi
  # `state destroy` throws when there is no state, as before any run and after a
  # PASS, so its failure means something only for a state that exists. Anything
  # but a clean not-found counts as existing: keeping a record costs nothing.
  STATE_LEFT=0
  if [ -n "${STATE_BUCKET:-}" ]; then
    if STATE_HEAD="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
      STATE_LEFT=1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${STATE_HEAD}"; then
      STATE_LEFT=1
    fi
  fi
  if [ "${STATE_LEFT}" = "1" ] && [ -f "${LOCAL_DIST}" ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    STATE_LEFT=0
  fi
  # A deploy that failed before state recorded them leaves resources nothing
  # here knows, and both names start with the stack. The account is shared and
  # a peer may be running this fixture, so only this run's own teardown deletes
  # by name: before the run, a match is reported and stops it.
  LEFT_BY_PREFIX=""
  case "${STACK}" in
    CdkdKinesisVideo?*)
      # DeleteStream is asynchronous: a DELETING stream is already gone for this sweep.
      STREAM_ROW="$(aws kinesisvideo describe-stream --stream-name "${STREAM_NAME}" --region "${REGION}" \
        --query '[StreamInfo.Status, StreamInfo.StreamARN, StreamInfo.Version]' --output text 2>/dev/null)"
      if [ -n "${STREAM_ROW}" ] && [ "$(printf '%s' "${STREAM_ROW}" | cut -f1)" != "DELETING" ]; then
        if [ "${PRE_RUN}" = "1" ]; then
          LEFT_BY_PREFIX="${LEFT_BY_PREFIX} stream:${STREAM_NAME}"
        else
          aws kinesisvideo delete-stream --stream-arn "$(printf '%s' "${STREAM_ROW}" | cut -f2)" \
            --current-version "$(printf '%s' "${STREAM_ROW}" | cut -f3)" --region "${REGION}" >/dev/null 2>&1 || echo "WARN: could not delete stream ${STREAM_NAME}" >&2
        fi
      fi
      CHANNEL_STATUS="$(aws kinesisvideo describe-signaling-channel --channel-name "${CHANNEL_NAME}" --region "${REGION}" \
        --query 'ChannelInfo.ChannelStatus' --output text 2>/dev/null)"
      if [ -n "${CHANNEL_STATUS}" ] && [ "${CHANNEL_STATUS}" != "DELETING" ]; then
        if [ "${PRE_RUN}" = "1" ]; then
          LEFT_BY_PREFIX="${LEFT_BY_PREFIX} signaling-channel:${CHANNEL_NAME}"
        else
          aws kinesisvideo delete-signaling-channel --channel-arn "$(aws kinesisvideo describe-signaling-channel --channel-name "${CHANNEL_NAME}" --region "${REGION}" --query 'ChannelInfo.ChannelARN' --output text)" \
            --region "${REGION}" >/dev/null 2>&1 || echo "WARN: could not delete signaling channel ${CHANNEL_NAME}" >&2
        fi
      fi
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' does not match CdkdKinesisVideo?*" >&2
      ;;
  esac
  # The state is the only record of what a failed `state destroy` left behind.
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and resources of ${STACK} may remain" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
  if [ -n "${LEFT_BY_PREFIX}" ]; then
    echo "FAIL: ${STACK} resources exist before this run, possibly a peer's live run:${LEFT_BY_PREFIX}" >&2
    exit 1
  fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
PRE_RUN=1
cleanup
# Created AFTER the pre-run cleanup above, which removes it (go-to-k/cdkd#6639).
REVERT_DIR="$(mktemp -d)"
REVERT_PFX="${REVERT_DIR}/revert"
PRE_RUN=0
CLEANED_UP=0

read_state() { # $1 = python expression over `s` (the state fetched into STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
stream_field() { # usage: stream_field <query under StreamInfo>; strict, no fallback
  aws kinesisvideo describe-stream --stream-name "${STREAM_NAME}" --region "${REGION}" \
    --query "StreamInfo.$1" --output text
}
channel_field() { # usage: channel_field <query under ChannelInfo>; strict, no fallback
  aws kinesisvideo describe-signaling-channel --channel-name "${CHANNEL_NAME}" --region "${REGION}" \
    --query "ChannelInfo.$1" --output text
}
# The premise: without it the updates below would pass on a tree without the fix.
assert_empty_tags_premise() { # $1 = phase label
  local type id model premise
  for pair in "AWS::KinesisVideo::Stream:${STREAM_LOGICAL}" "AWS::KinesisVideo::SignalingChannel:${CHANNEL_LOGICAL}"; do
    type="${pair%:*}"
    STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
    id="$(read_state "s['resources']['${pair##*:}']['physicalId']")"
    model="$(aws cloudcontrol get-resource --type-name "${type}" --identifier "${id}" \
      --region "${REGION}" --query 'ResourceDescription.Properties' --output text)" || return 1
    premise="$(printf '%s' "${model}" | python3 -c "import json, sys; m = json.load(sys.stdin); print('Tags' in m and m['Tags'] == [])")" || return 1
    [ "${premise}" = "True" ] ||
      { echo "FAIL: premise gone $1: the Cloud Control read model of ${type} no longer carries an empty Tags, so this fixture no longer exercises go-to-k/cdkd#7798 (model: ${model})" >&2; exit 1; }
    echo "    premise $1: the Cloud Control read model of ${type} carries Tags: []"
  done
}

# --- Phase 1: deploy without tags -------------------------------------------
echo "==> Phase 1: deploy (a stream and a signaling channel without tags)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
STREAM_PID="$(read_state "s['resources']['${STREAM_LOGICAL}']['physicalId']")"
CHANNEL_PID="$(read_state "s['resources']['${CHANNEL_LOGICAL}']['physicalId']")"
STREAM_ROUTE="$(read_state "s['resources']['${STREAM_LOGICAL}'].get('provisionedBy', '')")"
CHANNEL_ROUTE="$(read_state "s['resources']['${CHANNEL_LOGICAL}'].get('provisionedBy', '')")"
[ "${STREAM_ROUTE}" = "cc-api" ] && [ "${CHANNEL_ROUTE}" = "cc-api" ] ||
  { echo "FAIL: provisionedBy stream='${STREAM_ROUTE}' channel='${CHANNEL_ROUTE}', expected cc-api for both" >&2; exit 1; }

STREAM_ARN="$(stream_field StreamARN)"
CHANNEL_ARN="$(channel_field ChannelARN)"
STREAM_CREATED="$(stream_field CreationTime)"
CHANNEL_CREATED="$(channel_field CreationTime)"
[ "$(stream_field DataRetentionInHours)" = "24" ] ||
  { echo "FAIL: stream DataRetentionInHours '$(stream_field DataRetentionInHours)', expected 24" >&2; exit 1; }
[ "$(channel_field SingleMasterConfiguration.MessageTtlSeconds)" = "60" ] ||
  { echo "FAIL: channel MessageTtlSeconds '$(channel_field SingleMasterConfiguration.MessageTtlSeconds)', expected 60" >&2; exit 1; }
echo "    ${STREAM_NAME} (24 h) and ${CHANNEL_NAME} (TTL 60 s) created via cc-api"
assert_empty_tags_premise "after the create"

# --- Phase 2: in-place UPDATE through Cloud Control -------------------------
echo "==> Phase 2: update (retention 48 h, TTL 120 s)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

[ "$(stream_field DataRetentionInHours)" = "48" ] ||
  { echo "FAIL: stream DataRetentionInHours after the update '$(stream_field DataRetentionInHours)', expected 48 (go-to-k/cdkd#7798)" >&2; exit 1; }
[ "$(channel_field SingleMasterConfiguration.MessageTtlSeconds)" = "120" ] ||
  { echo "FAIL: channel MessageTtlSeconds after the update '$(channel_field SingleMasterConfiguration.MessageTtlSeconds)', expected 120 (go-to-k/cdkd#7798)" >&2; exit 1; }
[ "$(stream_field StreamARN)" = "${STREAM_ARN}" ] && [ "$(stream_field CreationTime)" = "${STREAM_CREATED}" ] ||
  { echo "FAIL: the stream was replaced by the update" >&2; exit 1; }
[ "$(channel_field ChannelARN)" = "${CHANNEL_ARN}" ] && [ "$(channel_field CreationTime)" = "${CHANNEL_CREATED}" ] ||
  { echo "FAIL: the signaling channel was replaced by the update" >&2; exit 1; }
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
[ "$(read_state "s['resources']['${STREAM_LOGICAL}']['physicalId']")" = "${STREAM_PID}" ] &&
  [ "$(read_state "s['resources']['${CHANNEL_LOGICAL}']['physicalId']")" = "${CHANNEL_PID}" ] ||
  { echo "FAIL: a state physical id changed across the update" >&2; exit 1; }
echo "    both updated in place"

echo "==> Removing the TTL must stop at plan time (#8040)"
rc=0
out=$(CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1) || rc=$?
if [ "${rc}" = 0 ] || ! grep -qF 'MessageTtlSeconds is removed from the template' <<<"${out}" ||
  ! grep -qF 'No resource was changed' <<<"${out}"; then
  echo "${out}"; echo "FAIL: expected a plan-time MessageTtlSeconds refusal (#8040)" >&2; exit 1
fi
[ "$(channel_field SingleMasterConfiguration.MessageTtlSeconds)" = "120" ] ||
  { echo "FAIL: channel TTL changed after refusal" >&2; exit 1; }

# --- Phase 3: out-of-band change, drift, revert -----------------------------
echo "==> Phase 3: change both out of band (retention 36 h, TTL 90 s), then drift --revert"
aws kinesisvideo update-data-retention --region "${REGION}" --stream-name "${STREAM_NAME}" \
  --current-version "$(stream_field Version)" --operation DECREASE_DATA_RETENTION \
  --data-retention-change-in-hours 12 >/dev/null
aws kinesisvideo update-signaling-channel --region "${REGION}" --channel-arn "${CHANNEL_ARN}" \
  --current-version "$(channel_field Version)" \
  --single-master-configuration MessageTtlSeconds=90 >/dev/null
[ "$(stream_field DataRetentionInHours)" = "36" ] ||
  { echo "FAIL: the out-of-band update did not set retention to 36, got '$(stream_field DataRetentionInHours)'" >&2; exit 1; }
[ "$(channel_field SingleMasterConfiguration.MessageTtlSeconds)" = "90" ] ||
  { echo "FAIL: the out-of-band update did not set TTL to 90, got '$(channel_field SingleMasterConfiguration.MessageTtlSeconds)'" >&2; exit 1; }
assert_empty_tags_premise "after the out-of-band update"

set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DRIFT_OUT}" 2>&1
DRIFT_RC=$?
set -e
cat "${DRIFT_OUT}"
grep -qF "~ ${STREAM_LOGICAL} (AWS::KinesisVideo::Stream)" "${DRIFT_OUT}" ||
  { echo "FAIL: drift did not report the out-of-band retention change on ${STREAM_LOGICAL}" >&2; exit 1; }
grep -qF "~ ${CHANNEL_LOGICAL} (AWS::KinesisVideo::SignalingChannel)" "${DRIFT_OUT}" ||
  { echo "FAIL: drift did not report the out-of-band TTL change on ${CHANNEL_LOGICAL}" >&2; exit 1; }
[ "${DRIFT_RC}" -eq 1 ] ||
  { echo "FAIL: drift exited ${DRIFT_RC} on a drifted stack, expected 1" >&2; exit 1; }
echo "    drift reports both drifted"

revert_identity_snapshot "${REVERT_PFX}.ids-before" "${STACK}" "${STREAM_LOGICAL}" "${CHANNEL_LOGICAL}" || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes >"${REVERT_PFX}.log" 2>&1 || REVERT_RC=$?
cat "${REVERT_PFX}.log"
revert_identity_verify "${REVERT_PFX}.ids-before" "${REVERT_PFX}.ids-after" 2 "${REVERT_PFX}.log" || exit 1
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL: cdkd drift --revert failed (go-to-k/cdkd#7798)" >&2; exit 1; }
[ "$(stream_field DataRetentionInHours)" = "48" ] ||
  { echo "FAIL: drift --revert left retention '$(stream_field DataRetentionInHours)', expected 48 (go-to-k/cdkd#7798)" >&2; exit 1; }
[ "$(channel_field SingleMasterConfiguration.MessageTtlSeconds)" = "120" ] ||
  { echo "FAIL: drift --revert left TTL '$(channel_field SingleMasterConfiguration.MessageTtlSeconds)', expected 120 (go-to-k/cdkd#7798)" >&2; exit 1; }
[ "$(stream_field StreamARN)" = "${STREAM_ARN}" ] && [ "$(channel_field ChannelARN)" = "${CHANNEL_ARN}" ] ||
  { echo "FAIL: drift --revert replaced a resource (ARN changed)" >&2; exit 1; }

set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DRIFT_OUT}" 2>&1
set -e
if grep -qE "~ (${STREAM_LOGICAL} \(AWS::KinesisVideo::Stream\)|${CHANNEL_LOGICAL} \(AWS::KinesisVideo::SignalingChannel\))" "${DRIFT_OUT}"; then
  cat "${DRIFT_OUT}"
  echo "FAIL: a resource still reports drift after drift --revert" >&2
  exit 1
fi
# Sentinel: the report must have run and named the stack, or the absence above
# proves nothing.
grep -qF "${STACK}" "${DRIFT_OUT}" ||
  { cat "${DRIFT_OUT}"; echo "FAIL: the drift after the revert printed no report for ${STACK}" >&2; exit 1; }
echo "    drift --revert restored 48 h / TTL 120 s; drift no longer reports either"

# --- Phase 4: destroy -------------------------------------------------------
echo "==> Phase 4: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# Both deletes are asynchronous: wait out DELETING (bounded) before the strict probe.
status_or_gone() { # usage: status_or_gone <query> aws ...; prints the status, GONE on not-found, FAILs otherwise
  local q="$1" out
  shift
  if out="$("$@" --query "${q}" --output text 2>&1)"; then
    printf '%s' "${out}"
  elif grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    printf 'GONE'
  else
    echo "FAIL: probe undetermined ($*): ${out}" >&2
    exit 1
  fi
}
for _ in $(seq 1 60); do
  S1="$(status_or_gone 'StreamInfo.Status' aws kinesisvideo describe-stream --stream-name "${STREAM_NAME}" --region "${REGION}")"
  S2="$(status_or_gone 'ChannelInfo.ChannelStatus' aws kinesisvideo describe-signaling-channel --channel-name "${CHANNEL_NAME}" --region "${REGION}")"
  [ "${S1}" = "DELETING" ] || [ "${S2}" = "DELETING" ] || break
  sleep 5
done
assert_gone "stream ${STREAM_NAME} still exists after destroy" \
  aws kinesisvideo describe-stream --stream-name "${STREAM_NAME}" --region "${REGION}"
assert_gone "signaling channel ${CHANNEL_NAME} still exists after destroy" \
  aws kinesisvideo describe-signaling-channel --channel-name "${CHANNEL_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — an untagged stream and signaling channel updated in place, drift --revert restored them, destroy left nothing"
