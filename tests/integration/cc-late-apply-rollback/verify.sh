#!/usr/bin/env bash
# The AWS read lag cannot be forced, so arms seed the record a lagged read would leave behind.

set -euo pipefail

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

# SSM reads can still find a window for a while after a successful delete, so poll.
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

# Field order as mw_values prints it: Schedule|Duration|AllowUnassociatedTargets|Description
VALUES_A='cron(0 2 ? * SAT *)|2|false|mw base'
VALUES_B='cron(0 3 ? * SUN *)|3|true|mw changed'
UNSETTLED_ALL='AllowUnassociatedTargets,Description,Duration,Schedule'

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # MW_NAME derives from the constant STACK and is never empty, so this delete stays scoped.
  for id in $(aws ssm describe-maintenance-windows --region "${REGION}" \
      --filters "Key=Name,Values=${MW_NAME}" --query 'WindowIdentities[].WindowId' --output text 2>/dev/null); do
    aws ssm delete-maintenance-window --window-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for id in $(aws emr-serverless list-applications --region "${REGION}" \
      --states CREATED STARTED STOPPED --query "applications[?name=='${STACK}-app'].id" --output text 2>/dev/null); do
    aws emr-serverless delete-application --application-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for id in $(aws kafka list-configurations --region "${REGION}" \
      --query "Configurations[?Name=='${STACK}-config'].Arn" --output text 2>/dev/null); do
    aws kafka delete-configuration --arn "${id}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws databrew delete-recipe-version --name "${STACK}-recipe" --recipe-version LATEST_WORKING --region "${REGION}" >/dev/null 2>&1 || true
  for id in $(aws batch describe-job-definitions --job-definition-name "${STACK}-job" --status ACTIVE --region "${REGION}" \
      --query 'jobDefinitions[].jobDefinitionArn' --output text 2>/dev/null); do
    aws batch deregister-job-definition --job-definition "${id}" --region "${REGION}" >/dev/null 2>&1 || true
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
  # A name may stay unsettled while the post-check read still lags; the values themselves are
  # asserted strictly above.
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

app_id() { # the EMR Serverless application's physical id, from the state record
  state_json | jq -r '[.resources[] | select(.resourceType == "AWS::EMRServerless::Application") | .physicalId] | first // ""'
}
app_cores() { # spark.executor.cores as the service itself returns it
  aws emr-serverless get-application --application-id "$(app_id)" --region "${REGION}" \
    --query 'application.runtimeConfiguration[0].properties."spark.executor.cores"' --output text
}
app_unsettled() {
  state_json | jq -r '[.resources[] | select(.resourceType == "AWS::EMRServerless::Application")
    | (.unsettledProperties // [])[]] | sort | join(",")'
}

config_revisions() { # the configuration's descriptions by revision, joined with "|"
  aws kafka list-configuration-revisions --arn "${CONFIG_ARN}" --region "${REGION}" --output json \
    | jq -r '.Revisions | sort_by(.Revision) | map(.Description // "") | join("|")'
}
config_unsettled() {
  state_json | jq -r '[.resources[] | select(.resourceType == "AWS::MSK::Configuration")
    | (.unsettledProperties // [])[]] | sort | join(",")'
}

respelled_unsettled() { # unsettled names of the recipe and the job definition
  state_json | jq -r '[.resources[] | select(.resourceType == "AWS::DataBrew::Recipe" or .resourceType == "AWS::Batch::JobDefinition")
    | (.unsettledProperties // [])[]] | sort | join(",")'
}
job_revisions() {
  aws batch describe-job-definitions --job-definition-name "${STACK}-job" --region "${REGION}" \
    --query 'length(jobDefinitions)' --output text
}

echo "==> Arm 1: deploy base values (A)"
deploy_phase base
assert_eq "AWS values after the base deploy" "${VALUES_A}" "$(mw_values)"
echo "    OK: AWS shows A"

echo "==> Arm 2 (rollback-journal-replay): failed --no-rollback deploy of B, seed, cdkd rollback --force"
expect_failed_deploy "arm 2" fail --no-rollback
wait_values "AWS values after the forward update of the failed deploy (B)" "${VALUES_B}"
seed_record
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_holds "arm 2: AWS values after cdkd rollback (A)" "${VALUES_A}"
assert_eq "arm 2: record values after rollback" "${VALUES_A}" "$(record_values)"
assert_unsettled_cleared_or_lagged "arm 2: record unsettledProperties after rollback"
echo "    OK: rollback restored A, nothing landed later"

echo "==> Arm 2b (filled-empty-list): the reverted list AWS reads back with an empty member settles"
APP_ID="$(app_id)"
[ -n "${APP_ID}" ] || { echo "FAIL: arm 2b: no application id in state" >&2; exit 1; }
FILLED="$(aws cloudcontrol get-resource --type-name AWS::EMRServerless::Application --identifier "${APP_ID}" \
  --region "${REGION}" --query 'ResourceDescription.Properties' --output text \
  | jq -c '.RuntimeConfiguration[0].Configurations')"
assert_eq "arm 2b: Cloud Control fills Configurations in (premise)" "[]" "${FILLED}"
assert_eq "arm 2b: AWS value after the rollback" "2" "$(app_cores)"
UNSETTLED="$(app_unsettled)"
assert_eq "arm 2b: record unsettledProperties after the rollback" "" "${UNSETTLED}"
DRIFT_JSON="$(mktemp)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}" || true
assert_eq "arm 2b: drift compared the application and the configuration, and found none" "App,Config" \
  "$(jq -r '[.[] | .clean[]? | (.logicalId? // .) | select(. == "App" or . == "Config")] | sort | join(",")' "${DRIFT_JSON}")"
rm -f "${DRIFT_JSON}"
echo "    OK: no unsettled name and no drift on the application"

echo "==> Arm 2d (respelled): values AWS reads back in its own spelling settle after the rollback"
RESPELLED="$(aws cloudcontrol get-resource --type-name AWS::DataBrew::Recipe --identifier "${STACK}-recipe" \
  --region "${REGION}" --query 'ResourceDescription.Properties' --output text \
  | jq -r '.Steps[0].Action | "\(.Operation)|\(.Parameters | keys | join(","))"')"
assert_eq "arm 2d: AWS holds the restored step under its own key (premise)" "LOWER_CASE|SourceColumn" "${RESPELLED}"
RETRY_ACTION="$(aws batch describe-job-definitions --job-definition-name "${STACK}-job" --status ACTIVE --region "${REGION}" \
  --query 'sort_by(jobDefinitions, &revision)[-1].retryStrategy.evaluateOnExit[0].action' --output text)"
assert_eq "arm 2d: AWS holds the restored retry action in lower case (premise)" "exit" "${RETRY_ACTION}"
UNSETTLED="$(respelled_unsettled)"
assert_eq "arm 2d: record unsettledProperties after the rollback" "" "${UNSETTLED}"
DRIFT_JSON="$(mktemp)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}" || true
assert_eq "arm 2d: drift compared the recipe and the job definition, and found none" "Job,Recipe" \
  "$(jq -r '[.[] | .clean[]? | (.logicalId? // .) | select(. == "Job" or . == "Recipe")] | sort | join(",")' "${DRIFT_JSON}")"
rm -f "${DRIFT_JSON}"
echo "    OK: no unsettled name and no drift"

echo "==> Arm 2c (versioned-description): one revision per change, read from the latest one"
CONFIG_ARN="$(state_json | jq -r '[.resources[] | select(.resourceType == "AWS::MSK::Configuration") | .physicalId] | first // ""')"
[ -n "${CONFIG_ARN}" ] || { echo "FAIL: arm 2c: no configuration ARN in state" >&2; exit 1; }
assert_eq "arm 2c: revisions after the deploy, its change and the rollback" \
  "config base|config changed|config base" "$(config_revisions)"
UNSETTLED="$(config_unsettled)"
assert_eq "arm 2c: record unsettledProperties" "" "${UNSETTLED}"
echo "    OK: the change and its rollback made one revision each"

echo "==> Arm 3 (automatic-rollback): AWS at B out of band, record A + unsettled, failing deploy of C"
oob_set 'cron(0 3 ? * SUN *)' 3 true 'mw changed'
wait_values "arm 3: AWS values after the out-of-band update (B)" "${VALUES_B}"
seed_record
expect_failed_deploy "arm 3" fail2
assert_holds "arm 3: AWS values after the automatic rollback (A)" "${VALUES_A}"
assert_eq "arm 3: record values after rollback" "${VALUES_A}" "$(record_values)"
assert_unsettled_cleared_or_lagged "arm 3: record unsettledProperties after rollback"
echo "    OK: automatic rollback restored A, nothing landed later"

echo "==> Arm 4 (forward-resend): AWS at B out of band, record A + unsettled, deploy base"
oob_set 'cron(0 3 ? * SUN *)' 3 true 'mw changed'
wait_values "arm 4: AWS values after the out-of-band update (B)" "${VALUES_B}"
seed_record
deploy_phase base
assert_holds "arm 4: AWS values after the deploy re-sent the unsettled properties (A)" "${VALUES_A}"
assert_eq "arm 4: record values after the deploy" "${VALUES_A}" "$(record_values)"
assert_unsettled_cleared_or_lagged "arm 4: record unsettledProperties after the deploy"
APP_UPDATED="$(aws emr-serverless get-application --application-id "${APP_ID}" --region "${REGION}" --query 'application.updatedAt' --output text)"
JOB_REVISIONS="$(job_revisions)"
deploy_phase base
assert_eq "arm 4: an unchanged deploy registers no job definition revision" "${JOB_REVISIONS}" "$(job_revisions)"
assert_eq "arm 4: an unchanged deploy does not update the application" "${APP_UPDATED}" \
  "$(aws emr-serverless get-application --application-id "${APP_ID}" --region "${REGION}" --query 'application.updatedAt' --output text)"
assert_eq "arm 4: unchanged deploys add no configuration revision" \
  "config base|config changed|config base" "$(config_revisions)"
echo "    OK: the deploy re-sent A over the B AWS held"

echo "==> Arm 5 (removal-confirm): Description unsettled and absent, a late write lands during the deploy removing it"
mw_desc() { # the window's Description as AWS returns it ("None" when it has none)
  aws ssm get-maintenance-window --window-id "$(mw_id)" --region "${REGION}" --query 'Description' --output text
}
mw_clear_desc() { # clear the description out of band: --replace resets every optional field not given
  aws ssm update-maintenance-window --window-id "$(mw_id)" --region "${REGION}" --name "${MW_NAME}" \
    --schedule 'cron(0 2 ? * SAT *)' --duration 2 --cutoff 1 --no-allow-unassociated-targets --replace >/dev/null
}
# SSM applies writes late and an earlier one can land after this, so resend the clear until a read
# shows it.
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
# The simulated late write must land after the window's update has started.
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
assert_eq "arm 5: the removed description is gone from the latest configuration revision" \
  "config base|config changed|config base|" "$(config_revisions)"
UNSETTLED="$(config_unsettled)"
assert_eq "arm 5: configuration unsettledProperties after the removal" "" "${UNSETTLED}"
echo "    OK: the removal was confirmed and sent again over the late write"

echo "==> Arm 5b (old-snapshot): a snapshot an earlier cdkd stored holds the first description; loading it takes the latest revision's"
SEEDED="$(state_json | jq '
  .resources |= with_entries(
    if .value.resourceType == "AWS::MSK::Configuration" then
      .value.observedProperties += {Description: "config base", LatestRevision: {Revision: 4}}
      | (if .value.ccUnsetKeysAtCapture then .value.ccUnsetKeysAtCapture -= ["Description"] else . end)
    else . end)')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
assert_eq "arm 5b: seeded snapshot (premise)" "config base|4" "$(state_json | jq -r '.resources[]
  | select(.resourceType == "AWS::MSK::Configuration") | .observedProperties | "\(.Description)|\(.LatestRevision.Revision)"')"
DRIFT_JSON="$(mktemp)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}" || true
assert_eq "arm 5b: drift compared the configuration, and found none" "Config" \
  "$(jq -r '[.[] | .clean[]? | (.logicalId? // .) | select(. == "Config")] | join(",")' "${DRIFT_JSON}")"
rm -f "${DRIFT_JSON}"
echo "    OK: the old snapshot's first description is not reported as drift"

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
# Set the description back, as if the removal has not landed, so the revert's re-add is a handler
# no-op.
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
# Simulates the pending removal landing after the revert's update.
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
# Simulates the pending removal landing after the re-add was sent.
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
# Seeds the record a lagged read leaves: the old block, marked unsettled.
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
# Seeds the journal as after a lagged read: the forward template's value of the unsettled key.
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

echo "==> Arm 9 (late-revert-refused): record A + unsettled + replaced-value names, AWS at B (the late write landed); drift --revert refuses"
replaced_of() { # the Mw record's unsettledReplacedKeys, sorted and comma-joined
  state_json | jq -r '[.resources[] | select(.resourceType == "AWS::SSM::MaintenanceWindow")
    | (.unsettledReplacedKeys // [])[]] | sort | join(",")'
}
drift_revert() { # usage: drift_revert <log> -- prints the exit code
  local rc
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --revert --yes >"$1" 2>&1
  rc=$?
  set -e
  echo "${rc}"
}
LATE_WORDING="AWS may apply the last deploy's values after its update reported success"
MW_REFUSAL="/Mw (AWS::SSM::MaintenanceWindow): refused to revert"
oob_set 'cron(0 3 ? * SUN *)' 3 true 'mw changed'
wait_values "arm 9: AWS values after the out-of-band update (B)" "${VALUES_B}"
seed_record
SEEDED="$(state_json | jq '
  .resources |= with_entries(
    if .value.resourceType == "AWS::SSM::MaintenanceWindow" then
      .value.unsettledReplacedKeys = ["AllowUnassociatedTargets", "Description", "Duration", "Schedule"]
    else . end)')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
assert_eq "arm 9: seeded record's unsettledReplacedKeys" "${UNSETTLED_ALL}" "$(replaced_of)"
DRIFT_LOG="$(mktemp)"
DRIFT_RC="$(drift_revert "${DRIFT_LOG}")"
MW_LINE="$(grep -F "${MW_REFUSAL}" "${DRIFT_LOG}" || true)"
if [ -n "${MW_LINE}" ] && ! grep -qF "${LATE_WORDING}" <<<"${MW_LINE}"; then
  tail -30 "${DRIFT_LOG}" >&2
  echo "FAIL: arm 9: a refusal was printed without the late-write wording (sentinel: the wording drifted)" >&2
  exit 1
fi
if ! grep -qF "${LATE_WORDING}" <<<"${MW_LINE}"; then
  tail -30 "${DRIFT_LOG}" >&2
  echo "FAIL: arm 9: drift --revert did not refuse the replaced-value names (issue #9108)" >&2
  exit 1
fi
assert_eq "arm 9: drift --revert exit code (refused)" "2" "${DRIFT_RC}"
assert_holds "arm 9: AWS values after the refused revert (B, the deploy's late write)" "${VALUES_B}"
assert_eq "arm 9: record values after the refused revert" "${VALUES_A}" "$(record_values)"
assert_eq "arm 9: record unsettledProperties after the refused revert" "${UNSETTLED_ALL}" "$(unsettled_of)"
assert_eq "arm 9: record unsettledReplacedKeys after the refused revert" "${UNSETTLED_ALL}" "$(replaced_of)"
rm -f "${DRIFT_LOG}"
echo "    OK: the revert refused to send back the values the deploy replaced"

echo "==> Arm 10 (failed-mark-revert, control): the same seed without replaced-value names reverts AWS to A"
seed_record
SEEDED="$(state_json | jq '.resources |= with_entries(.value |= del(.unsettledReplacedKeys))')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
assert_eq "arm 10: seeded record has no unsettledReplacedKeys (premise)" "" "$(replaced_of)"
assert_eq "arm 10: AWS values before the revert (premise)" "${VALUES_B}" "$(mw_values)"
DRIFT_LOG="$(mktemp)"
DRIFT_RC="$(drift_revert "${DRIFT_LOG}")"
if grep -qF "${MW_REFUSAL}" "${DRIFT_LOG}"; then
  tail -30 "${DRIFT_LOG}" >&2
  echo "FAIL: arm 10: drift --revert refused a failed update's mark" >&2
  exit 1
fi
case "${DRIFT_RC}" in
  0) ;;
  2) echo "    note: arm 10 drift --revert exited 2 (a post-revert read may lag); values are asserted below" ;;
  *) tail -30 "${DRIFT_LOG}" >&2; echo "FAIL: arm 10: drift --revert exited ${DRIFT_RC}" >&2; exit 1 ;;
esac
rm -f "${DRIFT_LOG}"
wait_values "arm 10: AWS values after the revert (A)" "${VALUES_A}"
assert_holds "arm 10: AWS values after the revert" "${VALUES_A}"
echo "    OK: a failed update's mark still reverts"

echo "==> Arm 11 (partial-revert-keeps-stamp): Description stamped, Duration a failed update's mark; the revert puts Duration back and a second revert still refuses Description"
VALUES_PARTIAL='cron(0 2 ? * SAT *)|3|false|mw changed'
VALUES_PARTIAL_REVERTED='cron(0 2 ? * SAT *)|2|false|mw changed'
LATE_ONE="AWS may apply the last deploy's value after its update reported success"
assert_late_refusal() { # usage: assert_late_refusal "<what>" <log>
  local line
  line="$(grep -F "${MW_REFUSAL}" "$2" || true)"
  if [ -n "${line}" ] && ! grep -qF "${LATE_ONE}" <<<"${line}"; then
    tail -30 "$2" >&2
    echo "FAIL: $1: a refusal was printed without the late-write wording (sentinel: the wording drifted)" >&2
    exit 1
  fi
  if ! grep -qF "refused to revert Description: ${LATE_ONE}" <<<"${line}"; then
    tail -30 "$2" >&2
    echo "FAIL: $1: drift --revert did not refuse Description, whose record keeps the replaced value (issue #9108)" >&2
    exit 1
  fi
}
oob_set 'cron(0 2 ? * SAT *)' 3 false 'mw changed'
wait_values "arm 11: AWS values after the out-of-band update (premise)" "${VALUES_PARTIAL}"
seed_record
SEEDED="$(state_json | jq '
  .resources |= with_entries(
    if .value.resourceType == "AWS::SSM::MaintenanceWindow" then
      .value.unsettledProperties = ["Description", "Duration"]
      | .value.unsettledReplacedKeys = ["Description"]
    else . end)')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
assert_eq "arm 11: seeded record's unsettledProperties (premise)" "Description,Duration" "$(unsettled_of)"
assert_eq "arm 11: seeded record's unsettledReplacedKeys (premise)" "Description" "$(replaced_of)"
DRIFT_LOG="$(mktemp)"
DRIFT_RC="$(drift_revert "${DRIFT_LOG}")"
assert_late_refusal "arm 11: first revert" "${DRIFT_LOG}"
assert_eq "arm 11: first drift --revert exit code (Description refused)" "2" "${DRIFT_RC}"
wait_values "arm 11: AWS values after the first revert (Duration back, Description kept)" "${VALUES_PARTIAL_REVERTED}"
assert_eq "arm 11: record unsettledProperties after the first revert (premise: Duration settled)" \
  "Description" "$(unsettled_of)"
assert_eq "arm 11: record unsettledReplacedKeys after the first revert (issue #9108)" "Description" "$(replaced_of)"
rm -f "${DRIFT_LOG}"
DRIFT_LOG="$(mktemp)"
DRIFT_RC="$(drift_revert "${DRIFT_LOG}")"
assert_late_refusal "arm 11: second revert" "${DRIFT_LOG}"
assert_eq "arm 11: second drift --revert exit code (refused)" "2" "${DRIFT_RC}"
assert_holds "arm 11: AWS values after the second revert (the deploy's description kept)" "${VALUES_PARTIAL_REVERTED}"
assert_eq "arm 11: record unsettledReplacedKeys after the second revert" "Description" "$(replaced_of)"
rm -f "${DRIFT_LOG}"
echo "    OK: a revert of the other keys kept the stamp, and the next revert still refused"

echo "==> Arm 12 (deploy-sent-refused): no mark, the baseline keeps the read before AWS applied the deploy's Description; drift --revert refuses it and still reverts Duration"
VALUES_SENT_DRIFTED='cron(0 2 ? * SAT *)|3|false|mw sent'
VALUES_SENT_REVERTED='cron(0 2 ? * SAT *)|2|false|mw sent'
SENT_WORDING="AWS holds what the last deploy left there"
observed_of() { # usage: observed_of <key> -- the Mw record's observed baseline value of <key>
  state_json | jq -r --arg k "$1" '[.resources[] | select(.resourceType == "AWS::SSM::MaintenanceWindow")
    | (.observedProperties[$k] // "" | tostring)] | first // ""'
}
assert_sent_refusal() { # usage: assert_sent_refusal "<what>" <log>
  local line
  line="$(grep -F "${MW_REFUSAL}" "$2" || true)"
  if [ -n "${line}" ] && ! grep -qF "${SENT_WORDING}" <<<"${line}"; then
    tail -30 "$2" >&2
    echo "FAIL: $1: a refusal was printed without the deploy-sent wording (sentinel: the wording drifted)" >&2
    exit 1
  fi
  if ! grep -qF "refused to revert Description: ${SENT_WORDING}" <<<"${line}"; then
    tail -30 "$2" >&2
    echo "FAIL: $1: drift --revert did not refuse Description, which AWS holds at the deploy's value (issue #9108)" >&2
    exit 1
  fi
  if grep -qF "mw sent" <<<"${line}" || grep -qF "mw base" <<<"${line}"; then
    echo "FAIL: $1: the refusal printed a property value" >&2
    exit 1
  fi
}
oob_set 'cron(0 2 ? * SAT *)' 3 false 'mw sent'
wait_values "arm 12: AWS values after the out-of-band update (premise)" "${VALUES_SENT_DRIFTED}"
assert_eq "arm 12: the window's record has an observed baseline (premise)" "true" \
  "$(state_json | jq -r '[.resources[] | select(.resourceType == "AWS::SSM::MaintenanceWindow") | (.observedProperties != null)] | first // false')"
SEEDED="$(state_json | jq '
  .resources |= with_entries(
    if .value.resourceType == "AWS::SSM::MaintenanceWindow" then
      .value.properties += {Schedule: "cron(0 2 ? * SAT *)", Duration: 2, AllowUnassociatedTargets: false, Description: "mw sent"}
      | .value.observedProperties += {Schedule: "cron(0 2 ? * SAT *)", Duration: 2, AllowUnassociatedTargets: false, Description: "mw base"}
      | del(.value.unsettledProperties, .value.unsettledReplacedKeys, .value.unsettledItems)
    else . end)')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
assert_eq "arm 12: seeded record's unsettledProperties (premise: no mark)" "" "$(unsettled_of)"
assert_eq "arm 12: seeded record's unsettledReplacedKeys (premise)" "" "$(replaced_of)"
assert_eq "arm 12: seeded record's values (the deploy sent 'mw sent')" "cron(0 2 ? * SAT *)|2|false|mw sent" "$(record_values)"
assert_eq "arm 12: seeded baseline Description (the read before AWS applied it)" "mw base" "$(observed_of Description)"
DRIFT_LOG="$(mktemp)"
DRIFT_RC="$(drift_revert "${DRIFT_LOG}")"
assert_sent_refusal "arm 12: first revert" "${DRIFT_LOG}"
assert_eq "arm 12: first drift --revert exit code (Description refused)" "2" "${DRIFT_RC}"
rm -f "${DRIFT_LOG}"
wait_values "arm 12: AWS values after the first revert (Duration back, the deploy's Description kept)" "${VALUES_SENT_REVERTED}"
assert_eq "arm 12: baseline Description after the first revert (still the stale read)" "mw base" "$(observed_of Description)"
DRIFT_LOG="$(mktemp)"
DRIFT_RC="$(drift_revert "${DRIFT_LOG}")"
assert_sent_refusal "arm 12: second revert" "${DRIFT_LOG}"
assert_eq "arm 12: second drift --revert exit code (refused)" "2" "${DRIFT_RC}"
rm -f "${DRIFT_LOG}"
assert_holds "arm 12: AWS values after the second revert (the deploy's Description kept)" "${VALUES_SENT_REVERTED}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --accept --yes
assert_eq "arm 12: baseline Description after drift --accept" "mw sent" "$(observed_of Description)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
DRIFT_RC=$?
set -e
assert_eq "arm 12: drift exit code after --accept (clean)" "0" "${DRIFT_RC}"
echo "    OK: the revert kept the deploy's value AWS applied late, and --accept settled it"

echo "==> Arm 13 (removal-sent-refused): the template dropped Description, the record names the removal its read still showed, AWS now holds none; drift --revert refuses it and still reverts Duration"
for i in $(seq 1 90); do
  [ $((i % 15)) -eq 1 ] && mw_clear_desc
  [ "$(mw_desc)" = "None" ] && break
  sleep 2
done
assert_eq "arm 13: AWS description after clearing it (premise)" "None" "$(mw_desc)"
assert_eq "arm 13: AWS duration after clearing (premise)" "2" \
  "$(aws ssm get-maintenance-window --window-id "$(mw_id)" --region "${REGION}" --query 'to_string(Duration)' --output text)"
SEEDED="$(state_json | jq '
  .resources |= with_entries(
    if .value.resourceType == "AWS::SSM::MaintenanceWindow" then
      .value.properties |= del(.Description)
      | .value.properties += {Duration: 3}
      | .value.observedProperties += {Description: "mw base", Duration: 3}
      | .value.ccRemovalShownKeys = ["Description"]
      | del(.value.unsettledProperties, .value.unsettledReplacedKeys, .value.unsettledItems)
    else . end)')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
assert_eq "arm 13: seeded record's ccRemovalShownKeys (premise)" "Description" \
  "$(state_json | jq -r '[.resources[] | select(.resourceType == "AWS::SSM::MaintenanceWindow") | (.ccRemovalShownKeys // []) | join(",")] | first // ""')"
assert_eq "arm 13: seeded record omits the description (premise)" "" \
  "$(state_json | jq -r '[.resources[] | select(.resourceType == "AWS::SSM::MaintenanceWindow") | (.properties.Description // "")] | first // ""')"
assert_eq "arm 13: seeded baseline Description (the read before AWS removed it)" "mw base" "$(observed_of Description)"
assert_eq "arm 13: seeded record's unsettledProperties (premise: no mark)" "" "$(unsettled_of)"
DRIFT_LOG="$(mktemp)"
DRIFT_RC="$(drift_revert "${DRIFT_LOG}")"
assert_sent_refusal "arm 13: revert" "${DRIFT_LOG}"
assert_eq "arm 13: drift --revert exit code (Description refused)" "2" "${DRIFT_RC}"
rm -f "${DRIFT_LOG}"
mw_duration() { # the window's Duration as AWS returns it
  aws ssm get-maintenance-window --window-id "$(mw_id)" --region "${REGION}" --query 'to_string(Duration)' --output text
}
for _ in $(seq 1 45); do
  [ "$(mw_duration)" = "3" ] && break
  sleep 2
done
assert_eq "arm 13: AWS duration after the revert (the control drift reverted)" "3" "$(mw_duration)"
assert_eq "arm 13: AWS description after the revert (the deploy's removal kept)" "None" "$(mw_desc)"
sleep 60
assert_eq "arm 13: AWS description 60 s later" "None" "$(mw_desc)"
echo "    OK: the revert kept the deploy's removal AWS applied late"

echo "==> Arm 14: destroy"
MW_ID="$(mw_id)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone_within 120 "maintenance window ${MW_ID} still exists after destroy" \
  aws ssm get-maintenance-window --window-id "${MW_ID}" --region "${REGION}"
APP_STATE="$(aws emr-serverless get-application --application-id "${APP_ID}" --region "${REGION}" --query 'application.state' --output text 2>&1 || true)"
case "${APP_STATE}" in
  TERMINATED|*ResourceNotFoundException*) ;;
  *) echo "FAIL: application ${APP_ID} still exists after destroy (${APP_STATE})" >&2; exit 1 ;;
esac
assert_gone_within 120 "configuration ${CONFIG_ARN} still exists after destroy" \
  aws kafka describe-configuration --arn "${CONFIG_ARN}" --region "${REGION}"
assert_gone "recipe ${STACK}-recipe still exists after destroy" aws databrew describe-recipe --name "${STACK}-recipe" \
  --recipe-version LATEST_WORKING --region "${REGION}"
assert_eq "active job definition revisions after destroy" "0" "$(aws batch describe-job-definitions \
  --job-definition-name "${STACK}-job" --status ACTIVE --region "${REGION}" --query 'length(jobDefinitions)' --output text)"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    window and state removed"

echo "[verify] PASS — a Cloud Control update left unapplied on its read-back is re-sent and rolled back (go-to-k/cdkd#8098), all 14 arms passed"
