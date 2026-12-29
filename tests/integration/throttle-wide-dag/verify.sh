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

# The create storm also throttles this script's own assertion and cleanup calls, so the AWS CLI
# retries adaptively.
export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10
# cdkd's SDK clients also read AWS_RETRY_MODE and AWS_MAX_ATTEMPTS, hiding the throttle handling
# under test, so every cdkd run drops them with `env -u`.

STACK="CdkdThrottleWideDagExample"
RECORDS_STACK="CdkdThrottleWideRecordsExample"
REGION="${AWS_REGION:-us-east-1}"
CONCURRENCY="${CDKD_CONCURRENCY:-40}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
RECORDS_STATE_KEY="cdkd/${RECORDS_STACK}/${REGION}/state.json"
RECORDS_LOCK_KEY="cdkd/${RECORDS_STACK}/${REGION}/lock.json"

# Resource counts must match lib/throttle-wide-dag-stack.ts.
PARAM_COUNT=80
CHAIN_DEPTH=10
ROLE_COUNT=10
TOPIC_COUNT=10
ALARM_COUNT=300
RECORD_COUNT=300
WIDE_TOTAL=$((PARAM_COUNT + ROLE_COUNT + TOPIC_COUNT + ALARM_COUNT))
RECORDS_TOTAL=$((RECORD_COUNT + 1))
TOTAL=$((WIDE_TOTAL + RECORDS_TOTAL))

ROLE_PREFIX="${STACK}-role-"
TOPIC_PREFIX="${STACK}-topic-"
ALARM_PREFIX="${STACK}-alarm-"
ZONE_NAME="cdkd-throttle-wide-dag.integ-cdkd.net."
ZONE_COMMENT="cdkd integ fixture throttle-wide-dag"

# Match only prefix + index below ALARM_COUNT: the prefix alone can match other alarms, which
# xargs may split on spaces.
fixture_alarm_names() {
  tr '\t' '\n' | awk -v p="${ALARM_PREFIX}" -v n="${ALARM_COUNT}" \
    'index($0, p) == 1 { i = substr($0, length(p) + 1); if (i ~ /^(0|[1-9][0-9]*)$/ && i + 0 < n) print }'
}

# Never `--query 'length(...)'`: it counts per page.
count_alarms() {
  local names
  if ! names=$(aws cloudwatch describe-alarms --region "${REGION}" \
    --alarm-name-prefix "${ALARM_PREFIX}" --alarm-types MetricAlarm \
    --query 'MetricAlarms[].AlarmName' --output text); then
    echo "FAIL: describe-alarms failed; alarm count undetermined" >&2
    exit 1
  fi
  printf '%s\n' "${names}" | fixture_alarm_names | awk 'END { print NR }'
}

# Prints the ids of the hosted zones this fixture made, one per line: the name alone can match
# another zone.
fixture_zone_ids() {
  local ids
  if ! ids=$(aws route53 list-hosted-zones-by-name --dns-name "${ZONE_NAME}" \
    --query "HostedZones[?Name=='${ZONE_NAME}' && Config.Comment=='${ZONE_COMMENT}'].Id" --output text); then
    echo "FAIL: list-hosted-zones-by-name failed; hosted zones undetermined" >&2
    return 1
  fi
  printf '%s\n' "${ids}" | tr '\t' '\n' | sed '/^$/d;/^None$/d'
}

# Prints the zone's own A records as one JSON array.
zone_records() { # usage: zone_records <zone id>
  aws route53 list-resource-record-sets --hosted-zone-id "$1" --output json \
    --query "ResourceRecordSets[?Type=='A']"
}

LOCAL_DIST="${PWD}/../../../dist/cli.js"

DEPLOY_LOG="$(mktemp -t throttle-deploy.XXXXXX)"
DESTROY_LOG="$(mktemp -t throttle-destroy.XXXXXX)"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    # One command each: `state destroy` refuses the whole list when one stack has no state.
    for NAME in "${STACK}" "${RECORDS_STACK}"; do
      env -u AWS_RETRY_MODE -u AWS_MAX_ATTEMPTS node "${LOCAL_DIST}" state destroy "${NAME}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    done
  fi
  for i in $(seq 0 $((ROLE_COUNT - 1))); do
    aws iam delete-role --role-name "${ROLE_PREFIX}${i}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  ACCOUNT=$(aws sts get-caller-identity --query Account --output text 2>/dev/null)
  if [ -n "${ACCOUNT}" ]; then
    for i in $(seq 0 $((TOPIC_COUNT - 1))); do
      aws sns delete-topic \
        --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT}:${TOPIC_PREFIX}${i}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    done
  fi
  # DeleteAlarms takes at most 100 names, and a batch naming an already-gone alarm may fail as a
  # whole.
  LEFT_ALARMS=$(aws cloudwatch describe-alarms --region "${REGION}" \
    --alarm-name-prefix "${ALARM_PREFIX}" --alarm-types MetricAlarm \
    --query 'MetricAlarms[].AlarmName' --output text 2>/dev/null | fixture_alarm_names)
  if [ -n "${LEFT_ALARMS}" ]; then
    printf '%s\n' "${LEFT_ALARMS}" | xargs -n 100 \
      aws cloudwatch delete-alarms --region "${REGION}" --alarm-names >/dev/null 2>&1
  fi
  for ZONE in $(fixture_zone_ids 2>/dev/null); do
    LEFT_RECORDS=$(zone_records "${ZONE}" 2>/dev/null)
    if [ -n "${LEFT_RECORDS}" ] && [ "${LEFT_RECORDS}" != "[]" ]; then
      aws route53 change-resource-record-sets --hosted-zone-id "${ZONE}" \
        --change-batch "$(jq -c '{Changes: map({Action: "DELETE", ResourceRecordSet: .})}' <<<"${LEFT_RECORDS}")" >/dev/null 2>&1
    fi
    aws route53 delete-hosted-zone --id "${ZONE}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    for KEY in "${STATE_KEY}" "${LOCK_KEY}" "${RECORDS_STATE_KEY}" "${RECORDS_LOCK_KEY}"; do
      aws s3 rm "s3://${STATE_BUCKET}/${KEY}" >/dev/null 2>&1 || true
    done
  fi
  rm -f "${DEPLOY_LOG}" "${DESTROY_LOG}" 2>/dev/null || true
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
cleanup

echo "==> Phase 1: deploy ${TOTAL} resources with --concurrency ${CONCURRENCY}"
set +e
env -u AWS_RETRY_MODE -u AWS_MAX_ATTEMPTS node "${LOCAL_DIST}" deploy "${STACK}" "${RECORDS_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --concurrency "${CONCURRENCY}" \
  --verbose \
  --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e

echo "==> Throttle / retry activity observed during deploy:"
# Capture before trimming: `grep | head` can SIGPIPE grep and, under pipefail, exit the script.
THROTTLE_DEPLOY="$(grep -E -i "Retrying|TooManyRequests|Rate exceeded|Throttl|429" "${DEPLOY_LOG}" || true)"
if [ -n "${THROTTLE_DEPLOY}" ]; then
  head -40 <<<"${THROTTLE_DEPLOY}"
else
  echo "    (none observed this run — throttling is probabilistic; the retry"
  echo "     path is still the safety net if AWS throttles a future burst)"
fi

if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC} — a wide burst failed the deploy." >&2
  echo "      If this is a throttle (TooManyRequests / Rate exceeded / 429)," >&2
  echo "      cdkd did NOT retry it -> REAL FINDING in the retry classifier." >&2
  if grep "Failed to create CloudWatch alarm" "${DEPLOY_LOG}" | grep "Rate exceeded" >/dev/null; then
    echo "      A CloudWatch alarm create was throttled out: go-to-k/cdkd#4781's PutMetricAlarm" >&2
    echo "      retry in src/provisioning/providers/cloudwatch-alarm-provider.ts did not absorb it." >&2
  fi
  echo "----- deploy log tail -----" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: deploy exited 0 (any throttle in the burst was retried, not fatal)"

assert_state_count() { # usage: assert_state_count <state key> <expected resources>
  local state count
  state=$(aws s3 cp "s3://${STATE_BUCKET}/$1" - 2>/dev/null) || state=""
  if [ -z "${state}" ]; then
    echo "FAIL: no state file at s3://${STATE_BUCKET}/$1 after deploy" >&2
    exit 1
  fi
  count=$(jq '.resources | length' <<<"${state}")
  if [ "${count}" -ne "$2" ]; then
    echo "FAIL: $1 records ${count} resources, expected $2" >&2
    exit 1
  fi
}
assert_state_count "${STATE_KEY}" "${WIDE_TOTAL}"
assert_state_count "${RECORDS_STATE_KEY}" "${RECORDS_TOTAL}"
echo "    OK: cdkd state records all ${TOTAL} resources"

# Use get-parameter: DescribeParameters has a very low throttle limit and fails right after the
# create storm.
LAST_WIDE=$((PARAM_COUNT - CHAIN_DEPTH - 1)) # 80 - 10 - 1 = 69
MID_WIDE=$((LAST_WIDE / 2))
for IDX in 0 "${MID_WIDE}" "${LAST_WIDE}"; do
  SPOT=$(aws ssm get-parameter --region "${REGION}" \
    --name "/${STACK}/wide/${IDX}" \
    --query 'Parameter.Name' --output text)
  if [ "${SPOT}" != "/${STACK}/wide/${IDX}" ]; then
    echo "FAIL: spot-check SSM parameter /${STACK}/wide/${IDX} not found on AWS (got '${SPOT}')" >&2
    exit 1
  fi
done
echo "    OK: SSM parameters reached AWS (state records all ${PARAM_COUNT}; spot-checked wide/0, wide/${MID_WIDE}, wide/${LAST_WIDE})"

LAST_CHAIN=$((CHAIN_DEPTH - 1))
CHAIN_VALUE=$(aws ssm get-parameter \
  --region "${REGION}" \
  --name "/${STACK}/chain/${LAST_CHAIN}" \
  --query 'Parameter.Value' --output text 2>/dev/null)
case "${CHAIN_VALUE}" in
  child-of-*)
    echo "    OK: deepest chain param /${STACK}/chain/${LAST_CHAIN} created in DAG order (value='${CHAIN_VALUE}')"
    ;;
  *)
    echo "FAIL: deepest chain param value is '${CHAIN_VALUE}', expected a 'child-of-...' Fn::Sub result (DAG ordering bug?)" >&2
    exit 1
    ;;
esac

ROLE_SEEN=0
for i in $(seq 0 $((ROLE_COUNT - 1))); do
  if aws iam get-role --role-name "${ROLE_PREFIX}${i}" >/dev/null 2>&1; then
    ROLE_SEEN=$((ROLE_SEEN + 1))
  fi
done
if [ "${ROLE_SEEN}" -ne "${ROLE_COUNT}" ]; then
  echo "FAIL: AWS has ${ROLE_SEEN} IAM roles named ${ROLE_PREFIX}*, expected ${ROLE_COUNT}" >&2
  exit 1
fi
echo "    OK: all ${ROLE_COUNT} IAM roles reached AWS"

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
TOPIC_SEEN=0
for i in $(seq 0 $((TOPIC_COUNT - 1))); do
  if aws sns get-topic-attributes \
    --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT}:${TOPIC_PREFIX}${i}" \
    --region "${REGION}" >/dev/null 2>&1; then
    TOPIC_SEEN=$((TOPIC_SEEN + 1))
  fi
done
if [ "${TOPIC_SEEN}" -ne "${TOPIC_COUNT}" ]; then
  echo "FAIL: AWS has ${TOPIC_SEEN} SNS topics named ${TOPIC_PREFIX}*, expected ${TOPIC_COUNT}" >&2
  exit 1
fi
echo "    OK: all ${TOPIC_COUNT} SNS topics reached AWS"

ALARM_SEEN=$(count_alarms) || exit 1
if [ "${ALARM_SEEN}" -ne "${ALARM_COUNT}" ]; then
  echo "FAIL: AWS has ${ALARM_SEEN} CloudWatch alarms named ${ALARM_PREFIX}*, expected ${ALARM_COUNT}" >&2
  exit 1
fi
echo "    OK: all ${ALARM_COUNT} CloudWatch alarms reached AWS"

ZONE_ID=$(fixture_zone_ids) || exit 1
RECORD_SEEN=$(zone_records "${ZONE_ID}" | jq 'length')
if [ "${RECORD_SEEN}" -ne "${RECORD_COUNT}" ]; then
  echo "FAIL: hosted zone ${ZONE_ID} has ${RECORD_SEEN} A records, expected ${RECORD_COUNT}" >&2
  exit 1
fi
echo "    OK: all ${RECORD_COUNT} record sets reached AWS"

# `cdkd destroy` does not accept --concurrency.
echo "==> Phase 2: destroy ${TOTAL} resources"
set +e
env -u AWS_RETRY_MODE -u AWS_MAX_ATTEMPTS node "${LOCAL_DIST}" destroy "${STACK}" "${RECORDS_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --force > "${DESTROY_LOG}" 2>&1
DESTROY_RC=$?
set -e

echo "==> Throttle / retry activity observed during destroy:"
THROTTLE_DESTROY="$(grep -E -i "Retrying|TooManyRequests|Rate exceeded|Throttl|429" "${DESTROY_LOG}" || true)"
if [ -n "${THROTTLE_DESTROY}" ]; then
  head -40 <<<"${THROTTLE_DESTROY}"
else
  echo "    (none observed this run)"
fi

if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC} — wide delete burst failed." >&2
  echo "      If this is a throttle, the destroy path did NOT retry it -> REAL FINDING." >&2
  if grep -q "Failed to delete CloudWatch alarm" "${DESTROY_LOG}"; then
    echo "      A CloudWatch alarm delete failed: go-to-k/cdkd#4774's throttled DeleteAlarms" >&2
    echo "      retry in src/provisioning/providers/cloudwatch-alarm-provider.ts did not absorb it." >&2
  fi
  if grep -q "Failed to delete record set" "${DESTROY_LOG}"; then
    echo "      A record set delete failed: go-to-k/cdkd#9576's throttle budget in" >&2
    echo "      src/cli/commands/destroy-runner/delete-retry.ts did not absorb it." >&2
  fi
  echo "----- destroy log tail -----" >&2
  tail -60 "${DESTROY_LOG}" >&2
  exit 1
fi
echo "    OK: destroy exited 0"

for IDX in 0 "${MID_WIDE}" "${LAST_WIDE}"; do
  assert_gone "SSM parameter /${STACK}/wide/${IDX} still exists after destroy (orphan)" aws ssm get-parameter --region "${REGION}" --name "/${STACK}/wide/${IDX}"
done
echo "    OK: 0 SSM parameter orphans (spot-checked wide/0, wide/${MID_WIDE}, wide/${LAST_WIDE})"

ROLE_LEFT=0
for i in $(seq 0 $((ROLE_COUNT - 1))); do
  if ! gone_probe aws iam get-role --role-name "${ROLE_PREFIX}${i}"; then
    ROLE_LEFT=$((ROLE_LEFT + 1))
  fi
done
if [ "${ROLE_LEFT}" -ne 0 ]; then
  echo "FAIL: ${ROLE_LEFT} IAM roles named ${ROLE_PREFIX}* still exist after destroy (orphans)" >&2
  exit 1
fi
echo "    OK: 0 IAM role orphans"

TOPIC_LEFT=0
for i in $(seq 0 $((TOPIC_COUNT - 1))); do
  if ! gone_probe aws sns get-topic-attributes \
    --topic-arn "arn:aws:sns:${REGION}:${ACCOUNT}:${TOPIC_PREFIX}${i}" \
    --region "${REGION}"; then
    TOPIC_LEFT=$((TOPIC_LEFT + 1))
  fi
done
if [ "${TOPIC_LEFT}" -ne 0 ]; then
  echo "FAIL: ${TOPIC_LEFT} SNS topics named ${TOPIC_PREFIX}* still exist after destroy (orphans)" >&2
  exit 1
fi
echo "    OK: 0 SNS topic orphans"

ALARM_LEFT=$(count_alarms) || exit 1
if [ "${ALARM_LEFT}" -ne 0 ]; then
  echo "FAIL: ${ALARM_LEFT} CloudWatch alarms named ${ALARM_PREFIX}* still exist after destroy (orphans, #4774)" >&2
  exit 1
fi
echo "    OK: 0 CloudWatch alarm orphans"

ZONE_LEFT=$(fixture_zone_ids) || exit 1
if [ -n "${ZONE_LEFT}" ]; then
  echo "FAIL: hosted zone ${ZONE_LEFT} still exists after destroy (orphan, #9576)" >&2
  exit 1
fi
echo "    OK: 0 hosted zone orphans"

for KEY in "${STATE_KEY}" "${RECORDS_STATE_KEY}"; do
  assert_gone "state file s3://${STATE_BUCKET}/${KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${KEY}"
done
echo "    OK: both state files are gone"

echo ""
echo "==> throttle-wide-dag test passed: ${TOTAL} resources deployed under --concurrency ${CONCURRENCY} (throttles retried, not fatal), DAG chain ordered, clean destroy with 0 orphans"
