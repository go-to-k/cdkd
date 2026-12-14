#!/usr/bin/env bash
#
# End-to-end real-AWS validation that `cdkd drift` reports a property set out
# of band that an SDK provider's read left out as UNSET at capture
# (go-to-k/cdkd#8234), and that `--revert` / `--accept` handle it as
# documented. See README.md for the steps.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off
STACK="CdkdDriftSdkUnsetKeysExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-sdk-unset-keys"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi
LOG="$(mktemp)"

cleanup() {
  rc=$?
  rm -f "${LOG:-}"
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# $1 = expected exit, rest = the cdkd command. Output goes to ${LOG}.
expect_exit() {
  local want="$1" got=0
  shift
  "$@" >"${LOG}" 2>&1 </dev/null || got=$?
  cat "${LOG}"
  if [ "${got}" -ne "${want}" ]; then
    echo "[verify] FAIL: expected exit ${want}, got ${got}: $*"
    exit 1
  fi
}

# Prints "<route> <physicalId> <absent|present> <listed|unlisted>" for a logical id and key.
record_of() { # usage: record_of <logicalId> <key>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "
import json, sys
r = json.load(sys.stdin)['resources'][sys.argv[1]]
absent = sys.argv[2] not in (r.get('observedProperties') or {})
listed = sys.argv[2] in (r.get('ccUnsetKeysAtCapture') or [])
print(r.get('provisionedBy', 'sdk'), r['physicalId'], 'absent' if absent else 'present', 'listed' if listed else 'unlisted')" "$1" "$2"
}

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never </dev/null

read -r Q_ROUTE QUEUE_URL Q_ABSENT Q_LISTED <<<"$(record_of Queue RedriveAllowPolicy)"
read -r S_ROUTE SUB_ARN S_ABSENT S_LISTED <<<"$(record_of Sub FilterPolicy)"
read -r F_ROUTE FN F_ABSENT F_LISTED <<<"$(record_of Fn ReservedConcurrentExecutions)"
read -r A_ROUTE ALARM A_ABSENT A_LISTED <<<"$(record_of Alarm ExtendedStatistic)"
TOPIC_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "import json,sys; print(json.load(sys.stdin)['resources']['Topic']['physicalId'])")"
ROLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "import json,sys; print(json.load(sys.stdin)['resources']['FnRole']['physicalId'])")"
echo "[verify] queue=${QUEUE_URL} (${Q_ROUTE} ${Q_ABSENT} ${Q_LISTED}) sub=${SUB_ARN} (${S_ROUTE} ${S_ABSENT} ${S_LISTED}) fn=${FN} (${F_ROUTE} ${F_ABSENT} ${F_LISTED})"
# The premise, true before the fix too: all three on the SDK route, each
# property absent from the snapshot (the provider's read omits it unset).
for row in "Queue:${Q_ROUTE}:${Q_ABSENT}" "Sub:${S_ROUTE}:${S_ABSENT}" "Fn:${F_ROUTE}:${F_ABSENT}"; do
  IFS=: read -r lid route absent <<<"${row}"
  [ "${route}" = "sdk" ] || { echo "[verify] FAIL: ${lid} is not on the SDK route (${route})"; exit 1; }
  [ "${absent}" = "absent" ] || { echo "[verify] FAIL: ${lid}: the snapshot already holds the key; the fixture no longer reaches #8234"; exit 1; }
done

echo "[verify] step 3: cdkd drift is clean after the deploy (no phantom drift on unset keys)"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] restore a mutually exclusive alarm statistic (#8266)"
[ "${A_ROUTE}:${A_ABSENT}:${A_LISTED}" = sdk:absent:listed ] || { echo "FAIL: missing SDK alarm baseline"; exit 1; }
alarm_stats() {
  aws cloudwatch describe-alarms --region "${REGION}" --alarm-names "${ALARM}" \
    --query 'MetricAlarms[0].[Statistic,ExtendedStatistic]' --output json | jq -c .
}
aws cloudwatch put-metric-alarm --region "${REGION}" --alarm-name "${ALARM}" \
  --namespace Cdkd/Drift --metric-name Latency --comparison-operator GreaterThanThreshold \
  --evaluation-periods 1 --threshold 10 --period 60 --extended-statistic p99
[ "$(alarm_stats)" = '[null,"p99"]' ] || { echo "FAIL: alarm statistic did not change"; exit 1; }
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
grep -qF ExtendedStatistic "${LOG}" || { echo "FAIL: statistic change missed"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
[ "$(alarm_stats)" = '["Average",null]' ] || { echo "FAIL: alarm statistic was not restored"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] restore a single metric over an out-of-band metric query"
aws cloudwatch put-metric-alarm --region "${REGION}" --alarm-name "${ALARM}" \
  --comparison-operator GreaterThanThreshold --evaluation-periods 1 --threshold 10 \
  --metrics '[{"Id":"m","MetricStat":{"Metric":{"Namespace":"Cdkd/Drift","MetricName":"Latency"},"Period":60,"Stat":"Sum"},"ReturnData":true}]'
alarm_metric() {
  aws cloudwatch describe-alarms --region "${REGION}" --alarm-names "${ALARM}" \
    --query 'MetricAlarms[0].[MetricName,Metrics[0].Id]' --output json | jq -c .
}
[ "$(alarm_metric)" = '[null,"m"]' ] || { echo "FAIL: alarm query did not change"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
[ "$(alarm_metric)" = '["Latency",null]' ] || { echo "FAIL: alarm query was not cleared"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 4: set the three properties out of band"
aws sqs set-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}" \
  --attributes '{"RedriveAllowPolicy":"{\"redrivePermission\":\"denyAll\"}"}' </dev/null
aws sns set-subscription-attributes --subscription-arn "${SUB_ARN}" --attribute-name FilterPolicy \
  --attribute-value '{"cdkd":["oob"]}' --region "${REGION}" </dev/null
aws lambda put-function-concurrency --function-name "${FN}" --reserved-concurrent-executions 1 \
  --region "${REGION}" </dev/null >/dev/null

echo "[verify] step 5: cdkd drift reports all three (#8234)"
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
for needle in "Queue (AWS::SQS::Queue)" "RedriveAllowPolicy" "Sub (AWS::SNS::Subscription)" "FilterPolicy" "Fn (AWS::Lambda::Function)" "ReservedConcurrentExecutions"; do
  grep -qF "${needle}" "${LOG}" || { echo "[verify] FAIL: drift did not report ${needle} (#8234)"; exit 1; }
done
# The fix's proof, after the user-visible assertion: each capture listed the key.
for row in "Queue:${Q_LISTED}" "Sub:${S_LISTED}" "Fn:${F_LISTED}"; do
  IFS=: read -r lid listed <<<"${row}"
  [ "${listed}" = "listed" ] || { echo "[verify] FAIL: ${lid}: the capture did not record its unset property (#8234)"; exit 1; }
done

echo "[verify] step 6: cdkd drift --revert resets all three (each measured to reset on removal, #8280)"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
for res in "Queue (AWS::SQS::Queue)" "Sub (AWS::SNS::Subscription)" "Fn (AWS::Lambda::Function)"; do
  grep -qF "provider.update on ${res}" "${LOG}" || { echo "[verify] FAIL: the plan did not revert ${res}"; exit 1; }
done
if grep -qF "NOT reverted" "${LOG}"; then
  echo "[verify] FAIL: a resource was refused; every key here has a measured reset"
  exit 1
fi
# SQS applies an attribute change within 60 s: poll up to 90 s for the reset.
for attempt in $(seq 1 19); do
  [ "${attempt}" -gt 1 ] && sleep 5
  LIVE_RAP="$(aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --attribute-names RedriveAllowPolicy --region "${REGION}" --query Attributes.RedriveAllowPolicy --output text)"
  case "${LIVE_RAP}" in ""|None) break ;; esac
done
case "${LIVE_RAP}" in ""|None) ;; *) echo "[verify] FAIL: RedriveAllowPolicy not reset (${LIVE_RAP})"; exit 1 ;; esac
LIVE_FP="$(aws sns get-subscription-attributes --subscription-arn "${SUB_ARN}" --region "${REGION}" --query Attributes.FilterPolicy --output text)"
case "${LIVE_FP}" in ""|None) ;; *) echo "[verify] FAIL: FilterPolicy not reset (${LIVE_FP})"; exit 1 ;; esac
LIVE_RC="$(aws lambda get-function-concurrency --function-name "${FN}" --region "${REGION}" --query ReservedConcurrentExecutions --output text)"
case "${LIVE_RC}" in ""|None) ;; *) echo "[verify] FAIL: reserved concurrency not reset (${LIVE_RC})"; exit 1 ;; esac
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 7: set one again; cdkd drift --accept records it; drift is clean"
aws sqs set-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}" \
  --attributes '{"RedriveAllowPolicy":"{\"redrivePermission\":\"denyAll\"}"}' </dev/null
# Poll up to 90 s until the re-set policy reads back; an empty or `None`
# read is not it.
RESET_SEEN=no
for attempt in $(seq 1 19); do
  [ "${attempt}" -gt 1 ] && sleep 5
  LIVE_RAP="$(aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --attribute-names RedriveAllowPolicy --region "${REGION}" --query Attributes.RedriveAllowPolicy --output text)"
  case "${LIVE_RAP}" in ""|None) ;; *denyAll*) RESET_SEEN=yes; break ;; esac
done
[ "${RESET_SEEN}" = yes ] || { echo "[verify] FAIL: the re-set RedriveAllowPolicy never read back (${LIVE_RAP})"; exit 1; }
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
grep -qF "RedriveAllowPolicy" "${LOG}" || { echo "[verify] FAIL: the second RedriveAllowPolicy was not reported"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --accept --yes
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 8: cdkd destroy"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force </dev/null
assert_gone "queue ${QUEUE_URL} leaked" aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --region "${REGION}"
assert_gone "topic ${TOPIC_ARN} leaked" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "function ${FN} leaked" aws lambda get-function --function-name "${FN}" --region "${REGION}"
assert_gone "role ${ROLE} leaked" aws iam get-role --role-name "${ROLE}"
[ "$(alarm_stats)" = null ] || { echo "FAIL: alarm survived destroy"; exit 1; }
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>"${LOG}"; then
  echo "[verify] FAIL: state.json survived the destroy"
  exit 1
fi
grep -qE 'Not Found|404' "${LOG}" || { echo "[verify] FAIL: state probe undetermined: $(cat "${LOG}")"; exit 1; }

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS"
