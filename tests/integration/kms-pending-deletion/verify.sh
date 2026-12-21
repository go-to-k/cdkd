#!/usr/bin/env bash
# A KMS key scheduled for deletion out of band reads as deleted in
# `cdkd drift`, and a deploy removal and `cdkd destroy` treat it as deleted
# (go-to-k/cdkd#8786).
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
STACK="CdkdKmsPendingDeletionExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
key_id() { # construct id
  local id
  id=$(state_json | jq -r --arg p "${STACK}/$1/Resource" \
    '.resources | to_entries[] | select(.value.constructPath == $p) | .value.physicalId') || return 1
  [ -n "${id}" ] || { echo "FAIL: no $1 record in state" >&2; return 1; }
  printf '%s\n' "${id}"
}
logical_id() { # construct id; prints nothing for a construct with no record
  local state
  state=$(state_json) || return 1
  jq -er '.resources | type == "object"' <<<"${state}" >/dev/null || return 1
  jq -r --arg p "${STACK}/$1/Resource" \
    '.resources | to_entries[] | select(.value.constructPath == $p) | .key' <<<"${state}" || return 1
}
key_state() { # key id
  aws kms describe-key --region "${REGION}" --key-id "$1" --query KeyMetadata.KeyState --output text
}
# cdkd drift --json: "<drifted ids>|<deleted ids>|<notCompared count>", ids sorted.
drift_line() {
  local report
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
  jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" +
    ([$r[0].deleted[].logicalId] | sort | join(",")) + "|" +
    ($r[0].notCompared | length | tostring) end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}
expect_drift() { # expected drift_line, label
  local got
  got=$(drift_line)
  [ "${got}" = "$1" ] || { echo "FAIL: $2: drift reported '${got}', expected '$1'" >&2; exit 1; }
  echo "    OK: $2"
}

cleanup
CLEANED_UP=0

echo "==> Deploy three keys"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
LIVE_ID=$(key_id LiveKey)
REMOVED_ID=$(key_id RemovedKey)
DESTROYED_ID=$(key_id DestroyedKey)
REMOVED_LOGICAL=$(logical_id RemovedKey) || exit 1
DESTROYED_LOGICAL=$(logical_id DestroyedKey) || exit 1
[ -n "${REMOVED_LOGICAL}" ] && [ -n "${DESTROYED_LOGICAL}" ] || { echo "FAIL: no logical id for a key" >&2; exit 1; }
[ "$(aws kms list-aliases --region "${REGION}" --key-id "${DESTROYED_ID}" --query 'length(Aliases)' --output text)" = 1 ] ||
  { echo "FAIL: DestroyedKey has no alias after deploy" >&2; exit 1; }
expect_drift "||0" "drift clean after deploy"

echo "==> Schedule two keys' deletion out of band: drift reports them deleted (#8786)"
for id in "${REMOVED_ID}" "${DESTROYED_ID}"; do
  aws kms schedule-key-deletion --region "${REGION}" --key-id "${id}" --pending-window-in-days 7 >/dev/null
  [ "$(key_state "${id}")" = PendingDeletion ] || { echo "FAIL: ${id} is not PendingDeletion" >&2; exit 1; }
done
EXPECTED_DELETED=$(printf '%s\n' "${REMOVED_LOGICAL}" "${DESTROYED_LOGICAL}" | sort | paste -sd, -)
expect_drift "|${EXPECTED_DELETED}|0" "drift reports both pending keys deleted, not drifted"

echo "==> drift --accept refuses them (exit 2) and records nothing: drift still reports them"
rc=0
node "${LOCAL_DIST}" drift "${STACK}" --accept --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" || rc=$?
[ "${rc}" = 2 ] || { echo "FAIL: drift --accept exited ${rc}, expected 2" >&2; exit 1; }
expect_drift "|${EXPECTED_DELETED}|0" "drift after --accept still reports both deleted"

echo "==> A deploy that removes a pending key succeeds and drops its record"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
REMOVED_AFTER=$(logical_id RemovedKey) || { echo "FAIL: state unreadable after the removal deploy" >&2; exit 1; }
[ -z "${REMOVED_AFTER}" ] || { echo "FAIL: the removed key's record survived the deploy" >&2; exit 1; }
[ "$(key_id DestroyedKey)" = "${DESTROYED_ID}" ] || { echo "FAIL: DestroyedKey's record did not survive the removal deploy" >&2; exit 1; }
[ "$(key_id LiveKey)" = "${LIVE_ID}" ] || { echo "FAIL: LiveKey's record did not survive the removal deploy" >&2; exit 1; }
[ "$(key_state "${REMOVED_ID}")" = PendingDeletion ] || { echo "FAIL: the removed key is not PendingDeletion" >&2; exit 1; }
echo "    OK: removal deploy dropped the pending key's record"

echo "==> Destroy succeeds over the remaining pending key"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
ALIASES=$(aws kms list-aliases --region "${REGION}" --key-id "${DESTROYED_ID}" --query 'length(Aliases)' --output text) || exit 1
[ "${ALIASES}" = 0 ] || { echo "FAIL: the pending key's alias survived destroy" >&2; exit 1; }
# A PendingDeletion key is the terminal state of a deleted key (7 days minimum).
for id in "${LIVE_ID}" "${DESTROYED_ID}"; do
  [ "$(key_state "${id}")" = PendingDeletion ] || { echo "FAIL: key ${id} is $(key_state "${id}") after destroy" >&2; exit 1; }
done
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: keys scheduled for deletion out of band read as deleted, --accept refused them, a removal deploy and destroy treated them as deleted (#8786)"
