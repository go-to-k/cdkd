#!/usr/bin/env bash
# verify.sh — cdkd Cloud Control late-applied update vs rollback integ.
#
# Regression coverage for go-to-k/cdkd#8098: a Cloud Control update of an
# AWS::SSM::MaintenanceWindow reported SUCCESS while the read-back still showed
# the old values; cdkd kept the old values in state, a rollback then sent
# nothing, and the failed deploy's values landed in AWS later. The fix records
# such properties in the record's `unsettledProperties` beside the kept values,
# re-sends an unsettled property on the next Cloud Control update, and reverts
# a record naming unsettled properties on rollback even when it equals the
# pre-deploy record.
#
# The AWS read lag cannot be forced, so every arm SEEDS the record the fixed
# binary writes after a lagged read: the old (A) values plus unsettledProperties.
# What fails on a pre-#8098 binary: arm 2 only (its record equals the
# pre-deploy record, so the rollback plan skipped it). Arms 3 and 4 are
# convergence smoke tests on real AWS: by the time they run AWS already shows
# B, so the existing unsettled convergence (#5380) reads B and sends A without
# the fix too. The re-send under a lagging read, and the names a lagged update
# records, are pinned by the unit tests and specs/tla/late-apply/.
#
# Arms:
#   1. base deploy (values A) — AWS shows A.
#   2. rollback-journal-replay: `deploy --no-rollback` of values B beside a
#      refused queue fails; the forward update lands (AWS shows B); the record
#      is seeded (A + unsettled); `cdkd rollback --force` must restore A, A must
#      still hold 60 s later, and the record must hold A with nothing unsettled.
#   3. automatic-rollback (smoke): AWS is set to B out of band, the record is seeded
#      (A + unsettled); a failing deploy of values C rolls back automatically to A,
#      still A 60 s later, record A with nothing unsettled.
#   4. forward-resend (smoke): same seed (AWS B, record A + unsettled); a deploy of the
#      base values must send A again (exit 0), A after the deploy and 60 s later,
#      nothing unsettled.
#   5. removal-confirm (go-to-k/cdkd#8464): the window's description is cleared
#      and the record seeded with Description unsettled and absent, as after a
#      failed update whose write is still pending; a deploy of a template
#      omitting the description runs while that write lands (an out-of-band
#      set a few seconds after the update starts). The update must confirm
#      the removal and send it again: no description now and 60 s later,
#      nothing unsettled. A pre-#8464 binary's patch is empty, it returns at
#      once, and the late write stays.
#   6. forward-removal-revert (go-to-k/cdkd#8493): a --no-rollback deploy
#      removes the description and fails on the refused queue; the
#      description is set back out of band (the removal not landed yet, as
#      the revert's read would see it), `cdkd rollback --force` runs, and the
#      description is cleared out of band a few seconds after the window's
#      restore starts (the removal landing late). The revert must confirm the
#      re-add and send it again: 'mw base' now and 60 s later. A pre-#8493
#      binary's re-add is a handler no-op and returns at once.
#   7. deploy-readd (go-to-k/cdkd#8509): the record is seeded as after a
#      removal whose read-back lagged (Description gone from its properties,
#      still in its Cloud Control snapshot, named in ccRemovalShownKeys) while
#      AWS still shows it; a deploy
#      of the base template re-adds it, and the description is cleared out of
#      band a few seconds into the window's update (the removal landing late).
#      The deploy must confirm the re-add and send it again: 'mw base' now and
#      60 s later. A pre-#8509 binary's re-add is a handler no-op.
#   8. forward-member-revert (go-to-k/cdkd#8726): a --no-rollback deploy adds
#      a nested `Comment` to the task's run-command parameters beside the
#      refused queue; the update lands. The record and the journal are seeded
#      as the fixed binary writes them after a lagged read: the record keeps
#      the old block with TaskInvocationParameters unsettled, and the journaled
#      completed op carries the forward value (`forwardUnsettledValues`).
#      `cdkd rollback --force` must remove the Comment in AWS (only the forward
#      value declares it), the record must not hold it, and the rollback's
#      output must not print the forward value. A pre-#8726 binary leaves the
#      Comment: neither record names it.
#   9. destroy — the window, its task, and the state file, are gone.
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

# assert_gone_within polls gone_probe for a bounded time: SSM's reads lag a
# successful DeleteMaintenanceWindow the way they lag an update (CloudTrail on
# the first run: the handler's own read and this probe 6 s after the delete
# still found the window, gone later). The Cloud Control handler reports the
# delete SUCCESS without waiting for that, as CloudFormation would.
assert_gone_within() { # usage: assert_gone_within <seconds> "<leak description>" aws <service> <read-verb> [args...]
  local secs="$1" desc="$2" waited=0
  shift 2
  until gone_probe "$@"; do
    if [ "${waited}" -ge "${secs}" ]; then
      echo "FAIL: ${desc} (after ${secs}s)" >&2
      exit 1
    fi
    sleep 5
    waited=$((waited + 5))
  done
}

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

cd "$(dirname "$0")"

STACK="CdkdCcLateApplyRollbackExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
MW_NAME="${STACK}-mw"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Values A (base) and B (fail), as `mw_values` prints them:
# Schedule|Duration|AllowUnassociatedTargets|Description
VALUES_A='cron(0 2 ? * SAT *)|2|false|mw base'
VALUES_B='cron(0 3 ? * SUN *)|3|true|mw changed'
UNSETTLED_ALL='AllowUnassociatedTargets,Description,Duration,Schedule'

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # MW_NAME is a literal derived from the constant STACK, never empty.
  for id in $(aws ssm describe-maintenance-windows --region "${REGION}" \
      --filters "Key=Name,Values=${MW_NAME}" --query 'WindowIdentities[].WindowId' --output text 2>/dev/null); do
    aws ssm delete-maintenance-window --window-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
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

assert_eq() { # usage: assert_eq "<what>" "<expected>" "<actual>"
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 — expected '$2', got '$3'" >&2
    exit 1
  fi
}

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
mw_id() { # the window's physical id, from the state record
  state_json | jq -r '[.resources[] | select(.resourceType == "AWS::SSM::MaintenanceWindow") | .physicalId] | first // ""'
}
mw_values() { # Schedule|Duration|AllowUnassociatedTargets|Description as AWS returns them
  aws ssm get-maintenance-window --window-id "$(mw_id)" --region "${REGION}" \
    --query "join('|', [Schedule, to_string(Duration), to_string(AllowUnassociatedTargets), Description])" --output text
}
record_values() { # the same four fields from the state record's properties
  state_json | jq -r '[.resources[] | select(.resourceType == "AWS::SSM::MaintenanceWindow")
    | [.properties.Schedule, (.properties.Duration | tostring), (.properties.AllowUnassociatedTargets | tostring), .properties.Description]
    | join("|")] | first // ""'
}
unsettled_of() { # the Mw record's unsettledProperties, sorted and comma-joined
  state_json | jq -r '[.resources[] | select(.resourceType == "AWS::SSM::MaintenanceWindow")
    | (.unsettledProperties // [])[]] | sort | join(",")'
}
wait_values() { # usage: wait_values "<what>" "<expected>" -- poll AWS up to 90 s
  local what="$1" want="$2" got=""
  for _ in $(seq 1 45); do
    got="$(mw_values)"
    [ "${got}" = "${want}" ] && return 0
    sleep 2
  done
  assert_eq "${what}" "${want}" "${got}"
}
assert_holds() { # usage: assert_holds "<what>" "<expected>" -- AWS shows it now and 60 s later
  assert_eq "$1" "$2" "$(mw_values)"
  sleep 60
  assert_eq "$1 (60 s later: no late landing)" "$2" "$(mw_values)"
}
oob_set() { # usage: oob_set <schedule> <duration> <true|false> <description> -- out-of-band update
  local flag="--allow-unassociated-targets"
  [ "$3" = "true" ] || flag="--no-allow-unassociated-targets"
  aws ssm update-maintenance-window --window-id "$(mw_id)" --region "${REGION}" \
    --schedule "$1" --duration "$2" "${flag}" --description "$4" >/dev/null
}
seed_record() { # the record the fixed binary writes after a lagged read: A values + unsettledProperties
  local seeded
  seeded="$(state_json | jq '
    .resources |= with_entries(
      if .value.resourceType == "AWS::SSM::MaintenanceWindow" then
        .value.properties += {Schedule: "cron(0 2 ? * SAT *)", Duration: 2, AllowUnassociatedTargets: false, Description: "mw base"}
        | (if .value.observedProperties then .value.observedProperties += {Schedule: "cron(0 2 ? * SAT *)", Duration: 2, AllowUnassociatedTargets: false, Description: "mw base"} else . end)
        | .value.unsettledProperties = ["AllowUnassociatedTargets", "Description", "Duration", "Schedule"]
      else . end)')" || return 1
  printf '%s\n' "${seeded}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
    --content-type application/json >/dev/null || return 1
  assert_eq "seeded record's unsettledProperties" "${UNSETTLED_ALL}" "$(unsettled_of)"
  assert_eq "seeded record's values" "${VALUES_A}" "$(record_values)"
}
assert_unsettled_cleared_or_lagged() { # usage: assert_unsettled_cleared_or_lagged "<what>"
  # A name stays unsettled when the post-check's own read still lags (the
  # convergence keeps it until a read proves it); AWS's values are asserted
  # strictly above. Anything other than none or the four names is a failure.
  local got
  got="$(unsettled_of)"
  case "${got}" in
    "") ;;
    "${UNSETTLED_ALL}") echo "    note: $1 kept unsettled (the post-check read lagged)" ;;
    *) assert_eq "$1" "" "${got}" ;;
  esac
}
deploy_phase() { # usage: deploy_phase <phase> [extra deploy flags...]
  local phase="$1"
  shift
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
    -c "phase=${phase}" "$@"
}
expect_failed_deploy() { # usage: expect_failed_deploy "<what>" <phase> [extra flags...]
  local what="$1" rc
  shift
  set +e
  deploy_phase "$@"
  rc=$?
  set -e
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: ${what}: the deploy succeeded; the refused queue must fail it (premise of the arm)" >&2
    exit 1
  fi
}

# --- Arm 1: base deploy ------------------------------------------------
echo "==> Arm 1: deploy base values (A)"
deploy_phase base
assert_eq "AWS values after the base deploy" "${VALUES_A}" "$(mw_values)"
echo "    OK: AWS shows A"

# --- Arm 2: rollback-journal-replay -------------------------------------
echo "==> Arm 2 (rollback-journal-replay): failed --no-rollback deploy of B, seed, cdkd rollback --force"
expect_failed_deploy "arm 2" fail --no-rollback
wait_values "AWS values after the forward update of the failed deploy (B)" "${VALUES_B}"
seed_record
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_holds "arm 2: AWS values after cdkd rollback (A)" "${VALUES_A}"
assert_eq "arm 2: record values after rollback" "${VALUES_A}" "$(record_values)"
assert_unsettled_cleared_or_lagged "arm 2: record unsettledProperties after rollback"
echo "    OK: rollback restored A, nothing landed later"

# --- Arm 3: automatic-rollback ------------------------------------------
echo "==> Arm 3 (automatic-rollback): AWS at B out of band, record A + unsettled, failing deploy of C"
oob_set 'cron(0 3 ? * SUN *)' 3 true 'mw changed'
wait_values "arm 3: AWS values after the out-of-band update (B)" "${VALUES_B}"
seed_record
expect_failed_deploy "arm 3" fail2
assert_holds "arm 3: AWS values after the automatic rollback (A)" "${VALUES_A}"
assert_eq "arm 3: record values after rollback" "${VALUES_A}" "$(record_values)"
assert_unsettled_cleared_or_lagged "arm 3: record unsettledProperties after rollback"
echo "    OK: automatic rollback restored A, nothing landed later"

# --- Arm 4: forward-resend ----------------------------------------------
echo "==> Arm 4 (forward-resend): AWS at B out of band, record A + unsettled, deploy base"
oob_set 'cron(0 3 ? * SUN *)' 3 true 'mw changed'
wait_values "arm 4: AWS values after the out-of-band update (B)" "${VALUES_B}"
seed_record
deploy_phase base
assert_holds "arm 4: AWS values after the deploy re-sent the unsettled properties (A)" "${VALUES_A}"
assert_eq "arm 4: record values after the deploy" "${VALUES_A}" "$(record_values)"
assert_unsettled_cleared_or_lagged "arm 4: record unsettledProperties after the deploy"
echo "    OK: the deploy re-sent A over the B AWS held"

# --- Arm 5: removal-confirm ---------------------------------------------
echo "==> Arm 5 (removal-confirm): Description unsettled and absent, a late write lands during the deploy removing it"
mw_desc() { # the window's Description as AWS returns it ("None" when it has none)
  aws ssm get-maintenance-window --window-id "$(mw_id)" --region "${REGION}" --query 'Description' --output text
}
mw_clear_desc() { # clear the description out of band: --replace resets every optional field not given
  aws ssm update-maintenance-window --window-id "$(mw_id)" --region "${REGION}" --name "${MW_NAME}" \
    --schedule 'cron(0 2 ? * SAT *)' --duration 2 --cutoff 1 --no-allow-unassociated-targets --replace >/dev/null
}
# SSM applies a write late, and an earlier write can land after this one, so
# the clear is sent again every 30 s until a read shows it (at most 3 min).
for i in $(seq 1 90); do
  [ $((i % 15)) -eq 1 ] && mw_clear_desc
  [ "$(mw_desc)" = "None" ] && break
  sleep 2
done
assert_eq "arm 5: AWS description after clearing it (premise)" "None" "$(mw_desc)"
SEEDED="$(state_json | jq '
  .resources |= with_entries(
    if .value.resourceType == "AWS::SSM::MaintenanceWindow" then
      .value.properties |= del(.Description)
      | (if .value.observedProperties then .value.observedProperties |= del(.Description) else . end)
      | .value.unsettledProperties = ["Description"]
    else . end)')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
assert_eq "arm 5: seeded record's unsettledProperties" "Description" "$(unsettled_of)"
DEPLOY_LOG="$(mktemp)"
deploy_phase nodesc --verbose >"${DEPLOY_LOG}" 2>&1 &
DEPLOY_PID=$!
# The late write lands once the window's update has started.
for _ in $(seq 1 120); do
  grep -q 'Updating Mw (AWS::SSM::MaintenanceWindow)' "${DEPLOY_LOG}" && break
  if ! kill -0 "${DEPLOY_PID}" 2>/dev/null; then break; fi
  sleep 1
done
grep -q 'Updating Mw (AWS::SSM::MaintenanceWindow)' "${DEPLOY_LOG}" || {
  tail -20 "${DEPLOY_LOG}" >&2
  echo "FAIL: arm 5: the deploy never logged the window's update (premise: --verbose prints it)" >&2
  exit 1
}
sleep 5
oob_set 'cron(0 2 ? * SAT *)' 2 false 'mw late'
set +e
wait "${DEPLOY_PID}"
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  tail -30 "${DEPLOY_LOG}" >&2
  echo "FAIL: arm 5: the deploy omitting the description exited ${DEPLOY_RC}" >&2
  exit 1
fi
rm -f "${DEPLOY_LOG}"
assert_eq "arm 5: AWS description after the deploy (the late write removed again)" "None" "$(mw_desc)"
sleep 60
assert_eq "arm 5: AWS description 60 s later" "None" "$(mw_desc)"
case "$(unsettled_of)" in
  "") ;;
  "Description") echo "    note: arm 5 kept Description unsettled (the post-check read lagged)" ;;
  *) assert_eq "arm 5: record unsettledProperties after the deploy" "" "$(unsettled_of)" ;;
esac
echo "    OK: the removal was confirmed and sent again over the late write"

# --- Arm 6: forward-removal-revert ---------------------------------------
echo "==> Arm 6 (forward-removal-revert): a --no-rollback deploy removes the description; cdkd rollback re-adds it while the removal lands late"
wait_desc() { # usage: wait_desc "<what>" "<expected>" -- poll AWS up to 90 s
  for _ in $(seq 1 45); do
    [ "$(mw_desc)" = "$2" ] && return 0
    sleep 2
  done
  assert_eq "$1" "$2" "$(mw_desc)"
}
deploy_phase base
wait_desc "arm 6: AWS description after the base deploy (premise)" "mw base"
expect_failed_deploy "arm 6" nodescfail --no-rollback
wait_desc "arm 6: AWS description after the forward removal (premise)" "None"
# The removal has not landed yet, as the revert's own read would see it: the
# description is back, so the revert's re-add is a handler no-op.
for i in $(seq 1 90); do
  [ $((i % 15)) -eq 1 ] && oob_set 'cron(0 2 ? * SAT *)' 2 false 'mw base'
  [ "$(mw_desc)" = "mw base" ] && break
  sleep 2
done
assert_eq "arm 6: AWS description restored out of band (premise)" "mw base" "$(mw_desc)"
ROLLBACK_LOG="$(mktemp)"
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  >"${ROLLBACK_LOG}" 2>&1 &
ROLLBACK_PID=$!
for _ in $(seq 1 120); do
  grep -q 'Rollback: Restoring Mw (AWS::SSM::MaintenanceWindow)' "${ROLLBACK_LOG}" && break
  if ! kill -0 "${ROLLBACK_PID}" 2>/dev/null; then break; fi
  sleep 1
done
grep -q 'Rollback: Restoring Mw (AWS::SSM::MaintenanceWindow)' "${ROLLBACK_LOG}" || {
  tail -20 "${ROLLBACK_LOG}" >&2
  echo "FAIL: arm 6: cdkd rollback never logged the window's restore (premise)" >&2
  exit 1
}
# The pending removal lands after the revert's update.
sleep 3
mw_clear_desc
set +e
wait "${ROLLBACK_PID}"
ROLLBACK_RC=$?
set -e
if [ "${ROLLBACK_RC}" -ne 0 ]; then
  tail -30 "${ROLLBACK_LOG}" >&2
  echo "FAIL: arm 6: cdkd rollback exited ${ROLLBACK_RC}" >&2
  exit 1
fi
rm -f "${ROLLBACK_LOG}"
assert_eq "arm 6: AWS description after cdkd rollback" "mw base" "$(mw_desc)"
sleep 60
assert_eq "arm 6: AWS description 60 s later" "mw base" "$(mw_desc)"
assert_eq "arm 6: record description after the rollback" "mw base" \
  "$(state_json | jq -r '.resources.Mw.properties.Description // ""')"
echo "    OK: the rollback re-added the description over the late removal"

# --- Arm 7: deploy-readd ---------------------------------------------------
echo "==> Arm 7 (deploy-readd): record as after a lagging removal; a deploy re-adds the description while the removal lands late"
assert_eq "arm 7: AWS description before the seed (premise)" "mw base" "$(mw_desc)"
assert_eq "arm 7: the window's record is provisioned through Cloud Control (premise)" "cc-api" \
  "$(state_json | jq -r '.resources.Mw.provisionedBy // ""')"
SEEDED="$(state_json | jq '
  .resources.Mw.properties |= del(.Description)
  | .resources.Mw.observedProperties.Description = "mw base"
  | .resources.Mw.ccRemovalShownKeys = ["Description"]
  | .resources.Mw |= del(.unsettledProperties)')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
assert_eq "arm 7: seeded record omits the description (premise)" "" \
  "$(state_json | jq -r '.resources.Mw.properties.Description // ""')"
DEPLOY_LOG="$(mktemp)"
deploy_phase base --verbose >"${DEPLOY_LOG}" 2>&1 &
DEPLOY_PID=$!
for _ in $(seq 1 120); do
  grep -q 'Updating Mw (AWS::SSM::MaintenanceWindow)' "${DEPLOY_LOG}" && break
  if ! kill -0 "${DEPLOY_PID}" 2>/dev/null; then break; fi
  sleep 1
done
grep -q 'Updating Mw (AWS::SSM::MaintenanceWindow)' "${DEPLOY_LOG}" || {
  tail -20 "${DEPLOY_LOG}" >&2
  echo "FAIL: arm 7: the deploy never logged the window's update (premise)" >&2
  exit 1
}
# The pending removal lands after the re-add was sent.
sleep 3
mw_clear_desc
set +e
wait "${DEPLOY_PID}"
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  tail -30 "${DEPLOY_LOG}" >&2
  echo "FAIL: arm 7: the deploy re-adding the description exited ${DEPLOY_RC}" >&2
  exit 1
fi
rm -f "${DEPLOY_LOG}"
wait_desc "arm 7: AWS description after the deploy" "mw base"
sleep 60
assert_eq "arm 7: AWS description 60 s later" "mw base" "$(mw_desc)"
echo "    OK: the deploy re-added the description over the late removal"

# --- Arm 8: forward-member-revert (go-to-k/cdkd#8726) -----------------
echo "==> Arm 8 (forward-member-revert): the rollback removes a nested member only the forward update declared"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
task_ids() { # WindowId and WindowTaskId, from the task record's physical id (WindowId|WindowTaskId)
  state_json | jq -r '.resources.Task.physicalId // ""' | tr '|' ' '
}
task_comment() { # the task's run-command Comment as AWS returns it ("None" when it has none)
  local ids
  read -r -a ids <<<"$(task_ids)"
  aws ssm get-maintenance-window-task --window-id "${ids[0]}" --window-task-id "${ids[1]}" \
    --region "${REGION}" --query 'TaskInvocationParameters.RunCommand.Comment' --output text
}
wait_comment() { # usage: wait_comment "<what>" "<expected>" -- poll AWS up to 90 s
  local got=""
  for _ in $(seq 1 45); do
    got="$(task_comment)"
    [ "${got}" = "$2" ] && return 0
    sleep 2
  done
  assert_eq "$1" "$2" "${got}"
}
assert_eq "arm 8: the task's record is provisioned through Cloud Control (premise)" "cc-api" \
  "$(state_json | jq -r '.resources.Task.provisionedBy // ""')"
assert_eq "arm 8: AWS task Comment before the deploy (premise)" "None" "$(task_comment)"
expect_failed_deploy "arm 8" taskfail --no-rollback
wait_comment "arm 8: AWS task Comment after the forward update landed (premise)" "forward-added"
# The record the fixed binary keeps after a lagged read: the old block, unsettled.
SEEDED="$(state_json | jq '
  .resources.Task.properties.TaskInvocationParameters.MaintenanceWindowRunCommandParameters |= del(.Comment)
  | (if .resources.Task.observedProperties.TaskInvocationParameters then
      .resources.Task.observedProperties.TaskInvocationParameters.MaintenanceWindowRunCommandParameters |= del(.Comment)
    else . end)
  | .resources.Task.unsettledProperties = ["TaskInvocationParameters"]')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
assert_eq "arm 8: seeded record omits the Comment (premise)" "" \
  "$(state_json | jq -r '.resources.Task.properties.TaskInvocationParameters.MaintenanceWindowRunCommandParameters.Comment // ""')"
# The journaled completed update the fixed binary writes after that read: the
# forward template's value of the key it left unsettled.
JOURNAL="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - --region "${REGION}")"
[ -n "${JOURNAL}" ] || { echo "FAIL: arm 8: no rollback journal after the failed deploy (premise)" >&2; exit 1; }
SEEDED_JOURNAL="$(printf '%s' "${JOURNAL}" | jq '
  .segments |= map(.operations |= map(
    if .logicalId == "Task" and .changeType == "UPDATE" then
      .forwardUnsettledValues = {TaskInvocationParameters: .properties.TaskInvocationParameters}
    else . end))')"
assert_eq "arm 8: the journaled task update carries the forward Comment (premise)" "forward-added" \
  "$(printf '%s' "${SEEDED_JOURNAL}" | jq -r '[.segments[].operations[]
    | select(.logicalId == "Task" and .changeType == "UPDATE")
    | .forwardUnsettledValues.TaskInvocationParameters.MaintenanceWindowRunCommandParameters.Comment] | first // ""')"
printf '%s\n' "${SEEDED_JOURNAL}" | aws s3 cp - "s3://${STATE_BUCKET}/${JOURNAL_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
ROLLBACK_LOG="$(mktemp)"
set +e
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  >"${ROLLBACK_LOG}" 2>&1
ROLLBACK_RC=$?
set -e
if [ "${ROLLBACK_RC}" -ne 0 ]; then
  tail -30 "${ROLLBACK_LOG}" >&2
  echo "FAIL: arm 8: cdkd rollback exited ${ROLLBACK_RC}" >&2
  exit 1
fi
wait_comment "arm 8: AWS task Comment after cdkd rollback (issue #8726)" "None"
if grep -q 'forward-added' "${ROLLBACK_LOG}"; then
  echo "FAIL: arm 8: the rollback's output printed the forward value" >&2
  grep -n 'forward-added' "${ROLLBACK_LOG}" | head -5 >&2
  exit 1
fi
assert_eq "arm 8: record Comment after rollback" "" \
  "$(state_json | jq -r '.resources.Task.properties.TaskInvocationParameters.MaintenanceWindowRunCommandParameters.Comment // ""')"
rm -f "${ROLLBACK_LOG}"
echo "    OK: the rollback removed the member only the forward update declared"

# --- Arm 9: destroy ------------------------------------------------------
echo "==> Arm 9: destroy"
MW_ID="$(mw_id)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone_within 120 "maintenance window ${MW_ID} still exists after destroy" \
  aws ssm get-maintenance-window --window-id "${MW_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    window and state removed"

echo "[verify] PASS — a Cloud Control update left unapplied on its read-back is re-sent and rolled back (go-to-k/cdkd#8098), all 9 arms passed"
