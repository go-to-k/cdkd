#!/usr/bin/env bash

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
cd "$(dirname "$0")"
export AWS_PAGER=""
. ../cr-log-groups.sh

STACK="CdkdCwMetricStreamDefaultName"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STREAM_LOGICAL="MetricStream"
DELIVERY_LOGICAL="Delivery5F6C039D"
BUCKET_LOGICAL="MetricBucket8C17F29F"
ROLE_LOGICAL="MetricStreamRoleD308D174"
LOG_GROUP_LOGICAL="DeliveryLogsAB0E43B0"
DIFF_LOG="${TMPDIR:-/tmp}/cdkd-6555-diff.$$.log"

CLEANED_UP=0
PRE_RUN=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DIFF_LOG}"
  # `state destroy` fails when there is no state; treat anything but a clean not-found as state
  # existing.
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
  LEFT_BY_PREFIX=""
  case "${STACK}" in
    CdkdCw?*)
      if SWEPT_STREAMS="$(aws cloudwatch list-metric-streams --region "${REGION}" \
        --query "Entries[?starts_with(Name, '${STACK}-')].Name" --output text 2>&1)"; then
        for name in ${SWEPT_STREAMS}; do
          [ "${name}" = "None" ] && continue
          if [ "${PRE_RUN}" = "1" ]; then
            LEFT_BY_PREFIX="${LEFT_BY_PREFIX} metric-stream:${name}"
          else
            aws cloudwatch delete-metric-stream --name "${name}" --region "${REGION}" >/dev/null 2>&1 ||
              echo "WARN: could not delete metric stream ${name}" >&2
          fi
        done
      else
        echo "WARN: could not list metric streams of ${STACK}: ${SWEPT_STREAMS}" >&2
      fi
      if SWEPT_DELIVERY="$(aws firehose list-delivery-streams --region "${REGION}" --limit 10000 \
        --query "DeliveryStreamNames[?starts_with(@, '${STACK}-')]" --output text 2>&1)"; then
        for name in ${SWEPT_DELIVERY}; do
          [ "${name}" = "None" ] && continue
          if [ "${PRE_RUN}" = "1" ]; then
            LEFT_BY_PREFIX="${LEFT_BY_PREFIX} delivery-stream:${name}"
          else
            aws firehose delete-delivery-stream --delivery-stream-name "${name}" --region "${REGION}" >/dev/null 2>&1 ||
              echo "WARN: could not delete delivery stream ${name}" >&2
          fi
        done
      else
        echo "WARN: could not list delivery streams of ${STACK}: ${SWEPT_DELIVERY}" >&2
      fi
      if [ "${PRE_RUN}" != "1" ]; then
        # Sweeps the delivery log group of a deploy that failed before state recorded it; cdkd
        # prefixes generated log group names with `/cdkd/`.
        for lg in $(aws logs describe-log-groups --region "${REGION}" \
          --log-group-name-prefix "/cdkd/${STACK}-" --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
          aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
        done
      fi
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' does not match CdkdCw?*" >&2
      ;;
  esac
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and resources of ${STACK} (bucket, roles) may remain" >&2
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
PRE_RUN=0
CLEANED_UP=0

read_state() { # $1 = python expression over `s` (the state fetched into STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
stream_field() { # usage: stream_field <query>; strict, no fallback
  aws cloudwatch get-metric-stream --name "${STREAM_NAME}" --region "${REGION}" --query "$1" --output text
}
stream_filters() { # the include filters' namespaces, sorted
  stream_field "join(' ', sort(IncludeFilters[].Namespace || \`[]\`))"
}
assert_clean_diff() { # $1 = phase label; runs under the caller's CDKD_TEST_UPDATE
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1
  if ! grep -qF "No changes detected for stack ${STACK}" "${DIFF_LOG}"; then
    echo "FAIL: diff $1 is not clean. Tail:" >&2
    tail -20 "${DIFF_LOG}" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy (a metric stream without a name)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
STREAM_NAME="$(read_state "s['resources']['${STREAM_LOGICAL}']['physicalId']")"
STREAM_ROUTE="$(read_state "s['resources']['${STREAM_LOGICAL}'].get('provisionedBy', '')")"
DELIVERY_NAME="$(read_state "s['resources']['${DELIVERY_LOGICAL}']['physicalId']")"
BUCKET_NAME="$(read_state "s['resources']['${BUCKET_LOGICAL}']['physicalId']")"
ROLE_NAME="$(read_state "s['resources']['${ROLE_LOGICAL}']['physicalId']")"
LOG_GROUP_NAME="$(read_state "s['resources']['${LOG_GROUP_LOGICAL}']['physicalId']")"
OUT_NAME="$(read_state "s.get('outputs', {}).get('MetricStreamName', '')")"
OUT_ARN="$(read_state "s.get('outputs', {}).get('MetricStreamArn', '')")"
OUT_DELIVERY="$(read_state "s.get('outputs', {}).get('DeliveryStreamName', '')")"

grep -qE "^${STACK}-${STREAM_LOGICAL}-[0-9a-f]{12}\$" <<<"${STREAM_NAME}" ||
  { echo "FAIL: ${STREAM_LOGICAL} physicalId '${STREAM_NAME}' is not the generated ${STACK}-${STREAM_LOGICAL}-<12 hex>" >&2; exit 1; }
[ "${STREAM_ROUTE}" = "cc-api" ] ||
  { echo "FAIL: ${STREAM_LOGICAL} provisionedBy='${STREAM_ROUTE}', expected cc-api" >&2; exit 1; }
echo "    state records ${STREAM_NAME} via cc-api"

STREAM_ARN="$(stream_field Arn)"
STREAM_CREATED="$(stream_field CreationDate)"
STREAM_STATE="$(stream_field State)"
STREAM_FORMAT="$(stream_field OutputFormat)"
STREAM_FIREHOSE="$(stream_field FirehoseArn)"
STREAM_FILTERS="$(stream_filters)"
DELIVERY_ARN="$(aws firehose describe-delivery-stream --delivery-stream-name "${DELIVERY_NAME}" --region "${REGION}" \
  --query 'DeliveryStreamDescription.DeliveryStreamARN' --output text)"
[ "${STREAM_STATE}" = "running" ] ||
  { echo "FAIL: metric stream State='${STREAM_STATE}', expected running" >&2; exit 1; }
[ "${STREAM_FORMAT}" = "json" ] ||
  { echo "FAIL: metric stream OutputFormat='${STREAM_FORMAT}', expected json" >&2; exit 1; }
[ "${STREAM_FILTERS}" = "AWS/Lambda" ] ||
  { echo "FAIL: metric stream include filters '${STREAM_FILTERS}', expected 'AWS/Lambda'" >&2; exit 1; }
[ "${STREAM_FIREHOSE}" = "${DELIVERY_ARN}" ] ||
  { echo "FAIL: metric stream FirehoseArn '${STREAM_FIREHOSE}' != delivery stream ARN '${DELIVERY_ARN}'" >&2; exit 1; }
[ "${OUT_NAME}" = "${STREAM_NAME}" ] && [ "${OUT_ARN}" = "${STREAM_ARN}" ] && [ "${OUT_DELIVERY}" = "${DELIVERY_NAME}" ] ||
  { echo "FAIL: outputs name='${OUT_NAME}' arn='${OUT_ARN}' delivery='${OUT_DELIVERY}' disagree with AWS ('${STREAM_NAME}', '${STREAM_ARN}', '${DELIVERY_NAME}')" >&2; exit 1; }
echo "    AWS reports ${STREAM_NAME} running (json, AWS/Lambda) into ${DELIVERY_NAME}; outputs agree"

echo "==> Phase 2: diff (expect no changes)"
# Empty, not unset: a function call cannot take `env -u`, and only the exact value `true` updates
# the stack.
CDKD_TEST_UPDATE= assert_clean_diff "after the create"
echo "    diff reports no changes"

echo "==> Phase 3: update (OutputFormat opentelemetry1.0 + a second include filter)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

FORMAT_AFTER="$(stream_field OutputFormat)"
FILTERS_AFTER="$(stream_filters)"
ARN_AFTER="$(stream_field Arn)"
CREATED_AFTER="$(stream_field CreationDate)"
[ "${FORMAT_AFTER}" = "opentelemetry1.0" ] ||
  { echo "FAIL: OutputFormat after the update is '${FORMAT_AFTER}', expected opentelemetry1.0" >&2; exit 1; }
[ "${FILTERS_AFTER}" = "AWS/Lambda AWS/S3" ] ||
  { echo "FAIL: include filters after the update are '${FILTERS_AFTER}', expected 'AWS/Lambda AWS/S3'" >&2; exit 1; }
[ "${ARN_AFTER}" = "${STREAM_ARN}" ] && [ "${CREATED_AFTER}" = "${STREAM_CREATED}" ] ||
  { echo "FAIL: the metric stream was replaced (ARN '${STREAM_ARN}' -> '${ARN_AFTER}', created '${STREAM_CREATED}' -> '${CREATED_AFTER}')" >&2; exit 1; }
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
STREAM_ID_AFTER="$(read_state "s['resources']['${STREAM_LOGICAL}']['physicalId']")"
[ "${STREAM_ID_AFTER}" = "${STREAM_NAME}" ] ||
  { echo "FAIL: ${STREAM_LOGICAL} state physical id changed across the update ('${STREAM_NAME}' -> '${STREAM_ID_AFTER}')" >&2; exit 1; }
echo "    update reached AWS; ${STREAM_NAME} updated in place"

CDKD_TEST_UPDATE=true assert_clean_diff "after the update"
echo "    diff under the update mode reports no changes"

echo "==> Phase 3b: switch from include filters to exclude filters"
export CDKD_TEST_EXCLUDE=true
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SWITCHED="$(stream_field "[length(IncludeFilters || \`[]\`), join(' ', ExcludeFilters[].Namespace || \`[]\`)]")"
[ "${SWITCHED}" = $'0\tAWS/EC2' ] ||
  { echo "FAIL: filters after the switch are '${SWITCHED}', expected no include filter and the exclude filter AWS/EC2" >&2; exit 1; }
assert_clean_diff "after the switch to exclude filters"
assert_no_drift() { # $1 = phase label
  local rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: drift $1 exited ${rc}, expected 0. Tail:" >&2
    tail -20 "${DIFF_LOG}" >&2
    exit 1
  fi
}
assert_no_drift "after the switch to exclude filters"
echo "    switched in place; diff and drift are clean"

echo "==> Phase 3b2: a failed switch back to include filters is rolled back and leaves nothing unsettled"
SWITCH_UPDATED="$(stream_field LastUpdateDate)"
[ -n "${SWITCH_UPDATED}" ] && [ "${SWITCH_UPDATED}" != "None" ] ||
  { echo "FAIL: the metric stream has no LastUpdateDate" >&2; exit 1; }
if CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DIFF_LOG}" 2>&1; then
  cat "${DIFF_LOG}" >&2
  echo "FAIL: the deploy succeeded, but FailingQueue should have failed it" >&2
  exit 1
fi
ROLLBACK_OUT="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DIFF_LOG}")"
# Without this line the stream was never updated, and the checks below prove nothing.
if ! grep -qF "Rollback: ${STREAM_LOGICAL} restored successfully" <<<"${ROLLBACK_OUT}"; then
  printf '%s\n' "${ROLLBACK_OUT}" >&2
  echo "FAIL: the deploy did not report ${STREAM_LOGICAL} restored by the rollback" >&2
  exit 1
fi
if grep -qF "does not yet show" <<<"${ROLLBACK_OUT}"; then
  printf '%s\n' "${ROLLBACK_OUT}" >&2
  echo "FAIL: the rollback says AWS does not show the restored filters of ${STREAM_LOGICAL}" >&2
  exit 1
fi
ROLLBACK_UPDATED="$(stream_field LastUpdateDate)"
[ "${ROLLBACK_UPDATED}" != "${SWITCH_UPDATED}" ] ||
  { echo "FAIL: the failed deploy never updated the metric stream" >&2; exit 1; }
RESTORED="$(stream_field "[length(IncludeFilters || \`[]\`), join(' ', ExcludeFilters[].Namespace || \`[]\`)]")"
[ "${RESTORED}" = $'0\tAWS/EC2' ] ||
  { echo "FAIL: filters after the rollback are '${RESTORED}', expected no include filter and the exclude filter AWS/EC2" >&2; exit 1; }
assert_no_drift "after the rollback"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DIFF_LOG}" 2>&1 ||
  { echo "FAIL: the unchanged deploy after the rollback failed. Tail:" >&2; tail -20 "${DIFF_LOG}" >&2; exit 1; }
if grep -qF "does not yet show" "${DIFF_LOG}"; then
  tail -20 "${DIFF_LOG}" >&2
  echo "FAIL: an unchanged deploy after the rollback still waits for ${STREAM_LOGICAL}" >&2
  exit 1
fi
[ "$(stream_field LastUpdateDate)" = "${ROLLBACK_UPDATED}" ] ||
  { echo "FAIL: an unchanged deploy after the rollback updated the metric stream" >&2; exit 1; }
echo "    rolled back without an unsettled filter; drift is clean and the next deploy sent nothing"

echo "==> Phase 3c: a metric name added to the exclude filter outside cdkd is drift"
aws cloudwatch put-metric-stream --name "${STREAM_NAME}" --region "${REGION}" \
  --firehose-arn "${DELIVERY_ARN}" --role-arn "$(stream_field RoleArn)" --output-format opentelemetry1.0 \
  --exclude-filters 'Namespace=AWS/EC2,MetricNames=CPUUtilization' >/dev/null
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 || DRIFT_RC=$?
if [ "${DRIFT_RC}" -ne 1 ] || ! grep -qF "ExcludeFilters" "${DIFF_LOG}"; then
  echo "FAIL: drift exited ${DRIFT_RC} for an added metric name, expected 1 naming ExcludeFilters. Tail:" >&2
  tail -20 "${DIFF_LOG}" >&2
  exit 1
fi
echo "    the added metric name is reported"

echo "==> Phase 4: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "metric stream ${STREAM_NAME} still exists after destroy" \
  aws cloudwatch get-metric-stream --name "${STREAM_NAME}" --region "${REGION}"
assert_gone "delivery stream ${DELIVERY_NAME} still exists after destroy" \
  aws firehose describe-delivery-stream --delivery-stream-name "${DELIVERY_NAME}" --region "${REGION}"
assert_gone "bucket ${BUCKET_NAME} still exists after destroy" \
  aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}"
assert_gone "role ${ROLE_NAME} still exists after destroy" \
  aws iam get-role --role-name "${ROLE_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
LOG_GROUP_LEFT="$(aws logs describe-log-groups --region "${REGION}" --log-group-name-prefix "${LOG_GROUP_NAME}" \
  --query "logGroups[?logGroupName=='${LOG_GROUP_NAME}'].logGroupName" --output text)"
[ -z "${LOG_GROUP_LEFT}" ] ||
  { echo "FAIL: delivery log group ${LOG_GROUP_NAME} still exists after destroy" >&2; exit 1; }

cleanup
trap - EXIT INT TERM
# Sweep again: the delete-time handler invocation can create its log group late.
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
echo "[verify] PASS — an unnamed metric stream deployed under its generated name, updated in place, diff clean, destroy left nothing"
