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
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

STACK="CdkdCloudWatchAnomalyDetectorExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

QUEUE_NAME="cdkd-anomaly-detector-queue"
BAND_ALARM="cdkd-anomaly-detector-band"
STATIC_ALARM="cdkd-anomaly-detector-static"
COMPOSITE_ALARM="cdkd-anomaly-detector-composite"
NAMESPACE="AWS/SQS"
METRIC="NumberOfMessagesSent"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

detector_count() {
  aws cloudwatch describe-anomaly-detectors \
    --namespace "${NAMESPACE}" --metric-name "${METRIC}" --region "${REGION}" \
    --query "length(AnomalyDetectors[?SingleMetricAnomalyDetector.Dimensions[?Name=='QueueName' && Value=='${QUEUE_NAME}']] || \`[]\`)" \
    --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Removed here: a second `trap ... EXIT` would replace the AWS teardown trap.
  rm -f "${DRIFT_OUT:-}"
  [ -n "${REVERT_WORK:-}" ] && rm -rf "${REVERT_WORK}"
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # Delete the composite alarm first: AWS refuses to delete an alarm that a composite names.
  aws cloudwatch delete-alarms --alarm-names "${COMPOSITE_ALARM}" --region "${REGION}" >/dev/null 2>&1
  aws cloudwatch delete-alarms --alarm-names "${BAND_ALARM}" "${STATIC_ALARM}" --region "${REGION}" >/dev/null 2>&1
  aws cloudwatch delete-anomaly-detector \
    --single-metric-anomaly-detector "{\"Namespace\":\"${NAMESPACE}\",\"MetricName\":\"${METRIC}\",\"Stat\":\"Sum\",\"Dimensions\":[{\"Name\":\"QueueName\",\"Value\":\"${QUEUE_NAME}\"}]}" \
    --region "${REGION}" >/dev/null 2>&1
  local qurl
  qurl=$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" \
    --query 'QueueUrl' --output text 2>/dev/null)
  if [ -n "${qurl}" ] && [ "${qurl}" != "None" ]; then
    aws sqs delete-queue --queue-url "${qurl}" --region "${REGION}" >/dev/null 2>&1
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

echo "==> Phase 1: deploy (queue + single-metric anomaly detector)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --strict-getatt \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

COUNT=$(detector_count)
if [ "${COUNT}" -lt 1 ]; then
  echo "FAIL: DescribeAnomalyDetectors returned no detector for ${NAMESPACE}/${METRIC} on ${QUEUE_NAME} after create" >&2
  exit 1
fi
echo "    OK: anomaly detector exists on AWS after create"

PHYS_ID_1=$(printf '%s' "${STATE}" | python3 -c "import json,sys; s=json.load(sys.stdin); print(s['resources']['Detector']['physicalId'])")
AWS_ADID=$(aws cloudwatch describe-anomaly-detectors \
  --namespace "${NAMESPACE}" --metric-name "${METRIC}" --region "${REGION}" \
  --query "AnomalyDetectors[?SingleMetricAnomalyDetector.Dimensions[?Name=='QueueName' && Value=='${QUEUE_NAME}']].AnomalyDetectorId | [0]" \
  --output text)
if [ -z "${AWS_ADID}" ] || [ "${AWS_ADID}" = "None" ] || [ "${AWS_ADID}" = "${PHYS_ID_1}" ]; then
  echo "FAIL: DescribeAnomalyDetectors gave no AWS id distinct from the physical id (${AWS_ADID})" >&2
  exit 1
fi
for OUTPUT_KEY in DetectorId AnomalyDetectorId DetectorRef; do
  OUTPUT_VALUE=$(printf '%s' "${STATE}" | python3 -c "import json,sys; s=json.load(sys.stdin); print(s['outputs'].get('${OUTPUT_KEY}',''))")
  if [ "${OUTPUT_VALUE}" != "${AWS_ADID}" ]; then
    echo "FAIL: output ${OUTPUT_KEY} (${OUTPUT_VALUE}) is not the detector's AWS id (${AWS_ADID})" >&2
    exit 1
  fi
done
echo "    OK: Ref / GetAtt AnomalyDetectorId / GetAtt Id resolve to the AWS id (${AWS_ADID})"

echo "==> Phase 2: update (add Configuration: MetricTimeZone + ExcludedTimeRanges)"
# TZ=Asia/Tokyo: offset-less ExcludedTimeRanges must still reach AWS as UTC.
TZ=Asia/Tokyo CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --strict-getatt \
  --yes

CONFIG_SET=$(aws cloudwatch describe-anomaly-detectors \
  --namespace "${NAMESPACE}" --metric-name "${METRIC}" --region "${REGION}" \
  --query "length(AnomalyDetectors[?SingleMetricAnomalyDetector.Dimensions[?Name=='QueueName' && Value=='${QUEUE_NAME}'] && Configuration.MetricTimezone=='UTC' && length(Configuration.ExcludedTimeRanges || \`[]\`) > \`0\`] || \`[]\`)" \
  --output text)
if [ "${CONFIG_SET}" -lt 1 ]; then
  echo "FAIL: Configuration (MetricTimezone=UTC + ExcludedTimeRanges) did not land on the detector after update" >&2
  exit 1
fi
echo "    OK: Configuration update landed in-place (MetricTimezone + ExcludedTimeRanges read back)"

# The CLI renders timestamps in its own zone, so compare instants, not strings.
RANGES_JSON=$(aws cloudwatch describe-anomaly-detectors \
  --namespace "${NAMESPACE}" --metric-name "${METRIC}" --region "${REGION}" \
  --query "AnomalyDetectors[?SingleMetricAnomalyDetector.Dimensions[?Name=='QueueName' && Value=='${QUEUE_NAME}']] | [0].Configuration.ExcludedTimeRanges" \
  --output json)
RANGES_UTC=$(printf '%s' "${RANGES_JSON}" | python3 -c "
import json, sys
from datetime import datetime, timezone
def utc(s):
    d = datetime.fromisoformat(s.replace('Z', '+00:00'))
    if d.tzinfo is None:
        sys.exit('naive timestamp from the CLI: ' + s)
    return d.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
rs = json.load(sys.stdin) or []
print(','.join(sorted(utc(r['StartTime']) + '/' + utc(r['EndTime']) for r in rs)))
")
EXPECTED_RANGES='2026-01-01T00:00:00Z/2026-01-02T00:00:00Z,2026-03-01T00:00:00Z/2026-03-02T00:00:00Z'
if [ "${RANGES_UTC}" != "${EXPECTED_RANGES}" ]; then
  echo "FAIL: ExcludedTimeRanges read back as '${RANGES_UTC}', expected '${EXPECTED_RANGES}' -- an offset-less template time was not read as UTC (go-to-k/cdkd#5311)" >&2
  exit 1
fi
echo "    OK: ExcludedTimeRanges landed as UTC instants under a TZ=Asia/Tokyo deploy (${RANGES_UTC})"

PHYS_ID_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "import json,sys; s=json.load(sys.stdin); print(s['resources']['Detector']['physicalId'])")
if [ "${PHYS_ID_2}" != "${PHYS_ID_1}" ]; then
  echo "FAIL: physical id changed across the in-place update (${PHYS_ID_1} -> ${PHYS_ID_2})" >&2
  exit 1
fi
echo "    OK: physical id stable across the in-place update"
REF_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "import json,sys; s=json.load(sys.stdin); print(s['outputs'].get('DetectorRef',''))")
if [ "${REF_2}" != "${AWS_ADID}" ]; then
  echo "FAIL: Ref output after the in-place update (${REF_2}) is not the AWS id (${AWS_ADID})" >&2
  exit 1
fi
echo "    OK: Ref output still the AWS id after the in-place update"

echo "==> Phase 2b: drift compares the detector (clean -> out-of-band change -> restored)"
DRIFT_OUT="$(mktemp)"
run_drift() {
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" > "${DRIFT_OUT}" 2>&1
  DRIFT_RC=$?
  set -e
  cat "${DRIFT_OUT}"
}
assert_clean() { # usage: assert_clean <label>
  # Match the full parenthetical: `5 resources checked` alone also matches an `N of 5 resources
  # checked` warning.
  if [ "${DRIFT_RC}" -ne 0 ] || ! grep -qF "✓ ${STACK} (${REGION}): no drift detected (5 resources checked, 0 unsupported)" "${DRIFT_OUT}"; then
    echo "FAIL: drift after $1 is not clean with all five rows compared (rc=${DRIFT_RC}) (go-to-k/cdkd#6769)" >&2
    exit 1
  fi
  if grep -qE '^ +\? ' "${DRIFT_OUT}"; then
    echo "FAIL: drift after $1 reported a drift-unknown row; Detector must be compared (go-to-k/cdkd#6769)" >&2
    exit 1
  fi
  echo "    OK: drift clean after $1, the detector, the queue and the three alarms compared"
}
DETECTOR_JSON="{\"Namespace\":\"${NAMESPACE}\",\"MetricName\":\"${METRIC}\",\"Stat\":\"Sum\",\"Dimensions\":[{\"Name\":\"QueueName\",\"Value\":\"${QUEUE_NAME}\"}]}"

run_drift
assert_clean "the Configuration update"

aws cloudwatch put-anomaly-detector \
  --single-metric-anomaly-detector "${DETECTOR_JSON}" \
  --configuration '{"MetricTimezone":"Asia/Tokyo","ExcludedTimeRanges":[]}' \
  --region "${REGION}"
TZ_OOB=$(aws cloudwatch describe-anomaly-detectors \
  --namespace "${NAMESPACE}" --metric-name "${METRIC}" --region "${REGION}" \
  --query "AnomalyDetectors[?SingleMetricAnomalyDetector.Dimensions[?Name=='QueueName' && Value=='${QUEUE_NAME}']] | [0].Configuration.MetricTimezone" \
  --output text)
[ "${TZ_OOB}" = "Asia/Tokyo" ] || { echo "FAIL: premise: the out-of-band put-anomaly-detector did not land (MetricTimezone=${TZ_OOB})" >&2; exit 1; }
run_drift
if [ "${DRIFT_RC}" -ne 1 ] || ! grep -qF '~ Detector (AWS::CloudWatch::AnomalyDetector)' "${DRIFT_OUT}"; then
  echo "FAIL: drift did not report the out-of-band Configuration change on Detector, exit 1 (rc=${DRIFT_RC}) (go-to-k/cdkd#6769)" >&2
  exit 1
fi
if ! grep -qE '^ +[-+~] Configuration' "${DRIFT_OUT}"; then
  echo "FAIL: drift did not name Configuration as Detector's drifted property (go-to-k/cdkd#6769)" >&2
  exit 1
fi
echo "    OK: drift reports the out-of-band Configuration change (exit 1)"

REVERT_WORK="$(mktemp -d)"
revert_identity_snapshot "${REVERT_WORK}/revert-ids-before" "${STACK}" Detector || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes > "${REVERT_WORK}/revert.log" 2>&1 || REVERT_RC=$?
cat "${REVERT_WORK}/revert.log"
revert_identity_verify "${REVERT_WORK}/revert-ids-before" "${REVERT_WORK}/revert-ids-after" 1 "${REVERT_WORK}/revert.log" || exit 1
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL: drift --revert exited ${REVERT_RC} (go-to-k/cdkd#6769)" >&2; exit 1; }
RESTORED=$(aws cloudwatch describe-anomaly-detectors \
  --namespace "${NAMESPACE}" --metric-name "${METRIC}" --region "${REGION}" \
  --query "AnomalyDetectors[?SingleMetricAnomalyDetector.Dimensions[?Name=='QueueName' && Value=='${QUEUE_NAME}']] | [0].Configuration.[MetricTimezone, length(ExcludedTimeRanges)]" \
  --output text)
[ "${RESTORED}" = "$(printf 'UTC\t2')" ] || { echo "FAIL: drift --revert did not restore MetricTimezone UTC and the two ranges (got '${RESTORED}') (go-to-k/cdkd#6769)" >&2; exit 1; }
echo "    OK: drift --revert restored the Configuration in place"
run_drift
assert_clean "the revert"

echo "==> Phase 2c: drift --revert restores a band alarm and a composite alarm (go-to-k/cdkd#8592)"
aws cloudwatch put-metric-alarm --alarm-name "${BAND_ALARM}" \
  --namespace "${NAMESPACE}" --metric-name "${METRIC}" \
  --dimensions "Name=QueueName,Value=${QUEUE_NAME}" \
  --statistic Sum --period 300 --threshold 7 --evaluation-periods 1 \
  --comparison-operator GreaterThanThreshold --region "${REGION}"
aws cloudwatch put-composite-alarm --alarm-name "${COMPOSITE_ALARM}" \
  --alarm-rule "ALARM(\"${STATIC_ALARM}\")" --region "${REGION}"
BAND_OOB=$(aws cloudwatch describe-alarms --alarm-names "${BAND_ALARM}" --alarm-types MetricAlarm \
  --region "${REGION}" --query 'MetricAlarms[0].[Threshold, length(Metrics || `[]`)]' --output text)
[ "${BAND_OOB}" = "$(printf '7.0\t0')" ] || { echo "FAIL: premise: the out-of-band put-metric-alarm did not land (got '${BAND_OOB}')" >&2; exit 1; }
RULE_OOB=$(aws cloudwatch describe-alarms --alarm-names "${COMPOSITE_ALARM}" --alarm-types CompositeAlarm \
  --region "${REGION}" --query 'CompositeAlarms[0].AlarmRule' --output text)
[ "${RULE_OOB}" = "ALARM(\"${STATIC_ALARM}\")" ] || { echo "FAIL: premise: the out-of-band put-composite-alarm did not land (got '${RULE_OOB}')" >&2; exit 1; }
run_drift
if [ "${DRIFT_RC}" -ne 1 ] \
  || ! grep -qF '~ BandAlarm (AWS::CloudWatch::Alarm)' "${DRIFT_OUT}" \
  || ! grep -qF '~ Composite (AWS::CloudWatch::CompositeAlarm)' "${DRIFT_OUT}"; then
  echo "FAIL: drift did not report both out-of-band alarm changes, exit 1 (rc=${DRIFT_RC}) (go-to-k/cdkd#8592)" >&2
  exit 1
fi
echo "    OK: drift reports the band alarm and the composite alarm (exit 1)"

revert_identity_snapshot "${REVERT_WORK}/revert-alarm-ids-before" "${STACK}" BandAlarm Composite || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes > "${REVERT_WORK}/revert-alarms.log" 2>&1 || REVERT_RC=$?
cat "${REVERT_WORK}/revert-alarms.log"
revert_identity_verify "${REVERT_WORK}/revert-alarm-ids-before" "${REVERT_WORK}/revert-alarm-ids-after" 2 "${REVERT_WORK}/revert-alarms.log" || exit 1
if grep -qF 'possible sibling writer' "${REVERT_WORK}/revert-alarms.log"; then
  echo "FAIL: drift --revert refused an alarm as a possible sibling write (go-to-k/cdkd#8592)" >&2
  exit 1
fi
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL: drift --revert of the alarms exited ${REVERT_RC} (go-to-k/cdkd#8592)" >&2; exit 1; }
BAND_BACK=$(aws cloudwatch describe-alarms --alarm-names "${BAND_ALARM}" --alarm-types MetricAlarm \
  --region "${REGION}" --query 'MetricAlarms[0].[ThresholdMetricId, length(Metrics || `[]`), ComparisonOperator]' --output text)
[ "${BAND_BACK}" = "$(printf 'ad1\t2\tGreaterThanUpperThreshold')" ] || { echo "FAIL: drift --revert did not restore the band alarm (got '${BAND_BACK}') (go-to-k/cdkd#8592)" >&2; exit 1; }
RULE_BACK=$(aws cloudwatch describe-alarms --alarm-names "${COMPOSITE_ALARM}" --alarm-types CompositeAlarm \
  --region "${REGION}" --query 'CompositeAlarms[0].AlarmRule' --output text)
[ "${RULE_BACK}" = "ALARM(\"${BAND_ALARM}\") OR ALARM(\"${STATIC_ALARM}\")" ] || { echo "FAIL: drift --revert did not restore the composite alarm rule (got '${RULE_BACK}') (go-to-k/cdkd#8592)" >&2; exit 1; }
echo "    OK: drift --revert restored the band alarm and the composite alarm in place"
run_drift
assert_clean "the alarm revert"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

REMAINING=$(detector_count)
if [ "${REMAINING}" != "0" ]; then
  echo "FAIL: ${REMAINING} anomaly detector(s) still exist for ${QUEUE_NAME} after destroy" >&2
  exit 1
fi
echo "    OK: anomaly detector is gone"

ALARMS_LEFT=$(aws cloudwatch describe-alarms --region "${REGION}" \
  --alarm-names "${BAND_ALARM}" "${STATIC_ALARM}" "${COMPOSITE_ALARM}" --alarm-types MetricAlarm CompositeAlarm \
  --query '[MetricAlarms[].AlarmName, CompositeAlarms[].AlarmName][]' --output text)
if [ -n "${ALARMS_LEFT}" ]; then
  echo "FAIL: alarm(s) still exist after destroy: ${ALARMS_LEFT}" >&2
  exit 1
fi
echo "    OK: the three alarms are gone"

# CloudWatch can recreate the detector for a band alarm that still exists, so re-poll before
# calling it gone.
for _ in $(seq 1 12); do
  sleep 15
  REMAINING=$(detector_count)
  if [ "${REMAINING}" != "0" ]; then
    echo "FAIL: an anomaly detector for ${QUEUE_NAME} came back after destroy (${REMAINING} listed) -- the band alarm was not deleted before the detector (go-to-k/cdkd#8608)" >&2
    exit 1
  fi
done
echo "    OK: no anomaly detector came back within three minutes of the destroy"

assert_gone "queue ${QUEUE_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
echo "    OK: queue is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> cloudwatch-anomaly-detector test passed (create + in-place Configuration update + drift reverts incl. alarms + clean destroy)"
