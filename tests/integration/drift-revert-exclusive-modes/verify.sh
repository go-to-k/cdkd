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

. ../s3-versions.sh

STACK="CdkdDriftRevertExclusiveModes"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}" AWS_PAGER=""
# Kinesis allows two mode switches in 24 hours per stream NAME, a recreated stream included.
export STREAM_PREFIX="${STACK}-$(date +%s)"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK_DIR=""

run_cdkd() { # usage: run_cdkd <log file> <command> [args...]
  local log="$1" rc=0
  shift
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${log}" 2>&1 || rc=$?
  echo "${rc}"
}

expect_rc() { # usage: expect_rc "<phase>" <expected rc> <rc> <log file>
  if [ "$3" != "$2" ]; then
    echo "FAIL: $1 exited $3, expected $2" >&2
    tail -60 "$4" >&2
    exit 1
  fi
}

deploy() { # usage: deploy "<phase>" [extra env]
  local log="${WORK_DIR}/deploy.txt"
  expect_rc "$1" 0 "$(run_cdkd "${log}" deploy "${STACK}" --yes)" "${log}"
  # Each of these writes sends the trust policy with six services, or reads it back (#9963).
  if grep -q "never showed AssumeRolePolicyDocument" "${log}"; then
    echo "FAIL: $1 warns that AWS never showed the trust policy it holds (issue #9963)" >&2
    exit 1
  fi
}

drifted_ids() { # usage: drifted_ids <json file>
  jq -er '[.[] | .drifted[]? | .logicalId | sub("[0-9A-F]{8}$"; "")] | sort | join(" ")' "$1"
}

assert_drift() { # usage: assert_drift "<phase>" <expected rc> "<expected logical ids>"
  local file="${WORK_DIR}/drift.json" rc=0 ids
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --json >"${file}" 2>"${file}.err" || rc=$?
  ids="$(drifted_ids "${file}")" || { echo "FAIL: $1: drift --json is not readable (rc ${rc})" >&2; cat "${file}.err" >&2; exit 1; }
  if [ "${rc}" != "$2" ] || [ "${ids}" != "$3" ]; then
    echo "FAIL: $1: drift exited ${rc} naming [${ids}]; expected exit $2 naming [$3]" >&2
    cat "${file}" "${file}.err" >&2
    exit 1
  fi
  echo "    $1: drift exit ${rc} [${ids}]"
}

revert() { # usage: revert "<phase>"
  local log="${WORK_DIR}/revert.txt"
  expect_rc "$1" 0 "$(run_cdkd "${log}" drift "${STACK}" --revert --yes)" "${log}"
}

queue_attributes() {
  aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --attribute-names All \
    --query 'Attributes.[SqsManagedSseEnabled,KmsMasterKeyId]' --output text | tr '\t' ' '
}
rule() { # usage: rule <suffix>
  aws events describe-rule --name "${STACK}-$1" --query '[ScheduleExpression,EventPattern]' --output text | tr '\t' ' '
}
table() {
  aws dynamodb describe-table --table-name "${STACK}-table" \
    --query 'Table.[BillingModeSummary.BillingMode,ProvisionedThroughput.ReadCapacityUnits]' --output text | tr '\t' ' '
}
alarm() {
  aws cloudwatch describe-alarms --alarm-names "${STACK}-alarm" \
    --query 'MetricAlarms[0].[Statistic,ExtendedStatistic,EvaluateLowSampleCountPercentile]' --output text | tr '\t' ' '
}
stream() { # usage: stream <suffix>
  aws kinesis describe-stream-summary --stream-name "${STREAM_PREFIX}-$1" \
    --query 'StreamDescriptionSummary.[StreamModeDetails.StreamMode,StreamStatus]' --output text | tr '\t' ' '
}

expect() { # usage: expect "<what>" "<expected>" "<actual>"
  if [ "$2" != "$3" ]; then echo "FAIL: $1 is [$3], expected [$2]" >&2; exit 1; fi
}

wait_for() { # usage: wait_for "<expected>" <command> [args...]
  local want="$1" got=""
  shift
  for _ in $(seq 1 60); do
    got="$("$@")"
    if [ "${got}" = "${want}" ]; then return 0; fi
    sleep 5
  done
  echo "FAIL: $* never answered [${want}] (last: [${got}])" >&2
  exit 1
}

switch_modes() {
  aws dynamodb update-table --table-name "${STACK}-table" --billing-mode PAY_PER_REQUEST >/dev/null
  aws sqs set-queue-attributes --queue-url "${QUEUE_URL}" --attributes KmsMasterKeyId=alias/aws/sqs
  aws cloudwatch put-metric-alarm --alarm-name "${STACK}-alarm" --alarm-description "$1" --namespace Cdkd/Integ \
    --metric-name M --period 60 --extended-statistic p50 --evaluate-low-sample-count-percentile evaluate \
    --threshold 5 --evaluation-periods 1 --comparison-operator GreaterThanThreshold
  aws events put-rule --name "${STACK}-schedule" --description "$1" --state DISABLED --event-pattern '{"source":["x"]}' >/dev/null
  aws events put-rule --name "${STACK}-pattern" --description "$1" --state DISABLED --schedule-expression 'rate(2 days)' >/dev/null
  wait_for "PAY_PER_REQUEST 0" table
  wait_for "false alias/aws/sqs" queue_attributes
  for _ in $(seq 1 60); do
    if [ "$(aws dynamodb describe-table --table-name "${STACK}-table" --query Table.TableStatus --output text)" = "ACTIVE" ]; then return 0; fi
    sleep 5
  done
  echo "FAIL: the table never became ACTIVE after the switch" >&2
  exit 1
}

assert_recorded_modes() { # usage: assert_recorded_modes "<phase>"
  expect "$1: the table" "PROVISIONED 2" "$(table)"
  expect "$1: the queue" "true None" "$(queue_attributes)"
  expect "$1: the alarm" "Sum None None" "$(alarm)"
  expect "$1: the schedule rule" "rate(1 day) None" "$(rule schedule)"
  expect "$1: the pattern rule" 'None {"source":["my.app"]}' "$(rule pattern)"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  if [ -n "${WORK_DIR:-}" ]; then rm -rf "${WORK_DIR}"; fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup
WORK_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy, and a trust policy of six services settles without a warning"
deploy "Phase 1 deploy"
QUEUE_URL="$(aws sqs get-queue-url --queue-name "${STACK}-queue" --output text)"
assert_drift "Phase 1" 0 ""

echo "==> Phase 2: switch five modes outside cdkd; --revert restores every one"
switch_modes v1
assert_drift "Phase 2" 1 "Alarm PatternRule Queue ScheduleRule Table"
revert "Phase 2 revert"
assert_recorded_modes "Phase 2"
assert_drift "Phase 2 after the revert" 0 ""

echo "==> Phase 3: switch again, both streams too, and deploy another property of each"
switch_modes v1
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STREAM_ARN="arn:aws:kinesis:${REGION}:${ACCOUNT_ID}:stream/${STREAM_PREFIX}"
aws kinesis update-stream-mode --stream-arn "${STREAM_ARN}-Provisioned" --stream-mode-details StreamMode=ON_DEMAND
aws kinesis update-stream-mode --stream-arn "${STREAM_ARN}-OnDemand" --stream-mode-details StreamMode=PROVISIONED
wait_for "ON_DEMAND ACTIVE" stream Provisioned
wait_for "PROVISIONED ACTIVE" stream OnDemand
export CDKD_TEST_UPDATE=true
deploy "Phase 3 deploy"
# The deploy itself puts back what its update calls replace whole (alarm, rules).
expect "Phase 3: the table after the deploy" "PAY_PER_REQUEST 0" "$(table)"
expect "Phase 3: the stream after the deploy" "ON_DEMAND ACTIVE" "$(stream Provisioned)"

echo "==> Phase 4: the baseline of that deploy holds one mode, so --revert completes"
revert "Phase 4 revert"
assert_recorded_modes "Phase 4"
expect "Phase 4: the provisioned stream" "PROVISIONED ACTIVE" "$(stream Provisioned)"
expect "Phase 4: the on-demand stream" "ON_DEMAND ACTIVE" "$(stream OnDemand)"
expect "Phase 4: open shards" "1" "$(aws kinesis describe-stream-summary --stream-name "${STREAM_PREFIX}-Provisioned" --query StreamDescriptionSummary.OpenShardCount --output text)"
assert_drift "Phase 4 after the revert" 0 ""

echo "==> Phase 5: destroy"
LOG="${WORK_DIR}/destroy.txt"
expect_rc "Phase 5 destroy" 0 "$(run_cdkd "${LOG}" destroy "${STACK}" --force)" "${LOG}"
assert_gone "table still exists after destroy" aws dynamodb describe-table --table-name "${STACK}-table"
assert_gone "queue still exists after destroy" aws sqs get-queue-url --queue-name "${STACK}-queue"
assert_gone "provisioned stream still exists after destroy" aws kinesis describe-stream-summary --stream-name "${STREAM_PREFIX}-Provisioned"
assert_gone "on-demand stream still exists after destroy" aws kinesis describe-stream-summary --stream-name "${STREAM_PREFIX}-OnDemand"
assert_gone "schedule rule still exists after destroy" aws events describe-rule --name "${STACK}-schedule"
assert_gone "pattern rule still exists after destroy" aws events describe-rule --name "${STACK}-pattern"
assert_gone "role still exists after destroy" aws iam get-role --role-name "${STACK}-role"
expect "alarms after destroy" "0" "$(aws cloudwatch describe-alarms --alarm-names "${STACK}-alarm" --query 'length(MetricAlarms)' --output text)"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    resources and state gone"

trap - EXIT INT TERM
rm -rf "${WORK_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "drift-revert-exclusive-modes state teardown"
echo "[verify] PASS — drift --revert undoes a mode switched outside cdkd, also after a deploy of another property (issue #9964), and a trust policy of several services settles without a warning (issue #9963), all 5 phases passed"
