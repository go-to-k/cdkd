#!/usr/bin/env bash
# verify.sh — cdkd AWS::CloudWatch::AnomalyDetector SDK provider integ test
# (issue #1304).
#
# The type was NON_PROVISIONABLE in the CloudFormation registry when the SDK
# provider was written (AWS has since added Cloud Control handlers; cdkd keeps
# the SDK route, #4668). This test proves the full lifecycle against real AWS:
#
#   Phase 1 (create): deploy an SQS queue + an anomaly detection model on its
#     NumberOfMessagesSent metric; assert DescribeAnomalyDetectors returns it.
#   Phase 2 (update, CDKD_TEST_UPDATE=true): re-deploy with a Configuration
#     (MetricTimeZone + ExcludedTimeRanges) — the only in-place-mutable
#     property per the registry schema; assert the configuration landed, and
#     (deployed under TZ=Asia/Tokyo) that the offset-less range landed as UTC
#     (go-to-k/cdkd#5311).
#   Phase 2b (drift, go-to-k/cdkd#6769): drift clean with the detector
#     compared (exit 0) -> an out-of-band Configuration change is drift (exit 1)
#     -> `drift --revert` restores it in place, clean again.
#   Phase 2c (go-to-k/cdkd#8592): a band alarm on the detector's metric and a
#     composite alarm over it and a static alarm are changed out of band;
#     `drift --revert` restores both (no "possible sibling writer" refusal).
#   Phase 3 (destroy): tear down; assert the detector, queue, and state file
#     are gone, and that no detector comes back within three minutes
#     (go-to-k/cdkd#8608).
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

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Count the fixture's anomaly detectors currently on AWS (strict capture —
# a probe failure aborts the run under `set -e` rather than reading as 0).
detector_count() {
  aws cloudwatch describe-anomaly-detectors \
    --namespace "${NAMESPACE}" --metric-name "${METRIC}" --region "${REGION}" \
    --query "length(AnomalyDetectors[?SingleMetricAnomalyDetector.Dimensions[?Name=='QueueName' && Value=='${QUEUE_NAME}']] || \`[]\`)" \
    --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Phase 2b's scratch file. Removed HERE rather than under its own
  # `trap ... EXIT`, because bash replaces a signal's handler instead of
  # chaining one: a second EXIT trap would disarm everything below it.
  rm -f "${DRIFT_OUT:-}"
  [ -n "${REVERT_WORK:-}" ] && rm -rf "${REVERT_WORK}"
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # Direct sweep in case state-based teardown could not run: the alarms (the
  # composite first, AWS refuses deleting an alarm a composite names), the
  # detector (addressed by descriptor) and the queue.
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

# --- Phase 1: create -------------------------------------------------------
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

# go-to-k/cdkd#8604: the physical id stays cdkd's descriptor, while Ref,
# GetAtt AnomalyDetectorId and GetAtt Id all resolve to the AWS-assigned id
# (`<hash>-<Stat>-<period>-<...>`), as CloudFormation returns.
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

# --- Phase 2: update (add Configuration — the only mutable property) -------
# NOTE: the Describe output field is `MetricTimezone` (lowercase z, the SDK /
# wire casing) even though the CFn property is `MetricTimeZone` — the
# provider re-keys it on write; asserting the readback here is what catches
# a client-side silent drop of the miscased key (found live 2026-07-31).
echo "==> Phase 2: update (add Configuration: MetricTimeZone + ExcludedTimeRanges)"
# TZ=Asia/Tokyo: the template's offset-less ExcludedTimeRanges must reach AWS
# as UTC, not shifted by the deployer's offset (go-to-k/cdkd#5311).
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

# go-to-k/cdkd#5311: the EXACT instants, normalized to UTC (the CLI renders
# timestamps in its own zone, so compare instants, not strings). Pre-fix, the
# JST deploy above sent 2025-12-31T15:00:00Z for `2026-01-01T00:00:00`.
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

# In-place means IN PLACE: the descriptor-derived physical id must survive
# the Configuration update unchanged (a replacement would mint a new record).
PHYS_ID_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "import json,sys; s=json.load(sys.stdin); print(s['resources']['Detector']['physicalId'])")
if [ "${PHYS_ID_2}" != "${PHYS_ID_1}" ]; then
  echo "FAIL: physical id changed across the in-place update (${PHYS_ID_1} -> ${PHYS_ID_2})" >&2
  exit 1
fi
echo "    OK: physical id stable across the in-place update"
# go-to-k/cdkd#8604: the upsert keeps the AWS id, and the update records it.
REF_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "import json,sys; s=json.load(sys.stdin); print(s['outputs'].get('DetectorRef',''))")
if [ "${REF_2}" != "${AWS_ADID}" ]; then
  echo "FAIL: Ref output after the in-place update (${REF_2}) is not the AWS id (${AWS_ADID})" >&2
  exit 1
fi
echo "    OK: Ref output still the AWS id after the in-place update"

# --- Phase 2b: drift reads the detector back ------------------------------
# go-to-k/cdkd#6769: the SDK provider reads the detector back through
# DescribeAnomalyDetectors, filtered by the recorded descriptor (its physicalId
# is a cdkd descriptor Cloud Control cannot address, #4668). The fresh deploy
# drifts clean with both rows compared (exit 0); an out-of-band
# Configuration change (PutAnomalyDetector with another MetricTimezone and no
# exclusions) is drift (exit 1); `drift --revert` puts the deployed
# Configuration back in place and drift is clean again.
echo "==> Phase 2b: drift compares the detector (clean -> out-of-band change -> restored)"
# NOT given its own `trap ... EXIT`: bash REPLACES a signal's handler rather
# than chaining, so a second one would disarm the AWS teardown. The file is
# removed by `cleanup` instead.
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
  # The FULL parenthetical, anchored: a bare `2 resources checked` is a
  # substring of the `0 of 2 resources checked` warning (go-to-k/cdkd#2154).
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

# Out of band: another time zone and no exclusions.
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

# `drift --revert` puts the deployed Configuration back IN PLACE
# (PutAnomalyDetector on the same descriptor): same physical id, the detector
# still there, the two ranges and the time zone restored (go-to-k/cdkd#6638).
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

# --- Phase 2c: alarm reverts beside their siblings (go-to-k/cdkd#8592) -----
# A metric alarm, a composite alarm and an anomaly detector each write only
# themselves. Before #8592 the revert refused the band alarm ("possible
# sibling writer AWS::CloudWatch::AnomalyDetector ... may manage Metrics") and
# the composite ("... AWS::CloudWatch::Alarm ... may manage AlarmRule"), exit 2.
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

# --- Phase 3: destroy ------------------------------------------------------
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

# go-to-k/cdkd#8608: CloudWatch creates the model a band alarm needs when the
# detector is gone while the alarm exists. With the detector deleted first it
# was listed again ~16 s after the alarm's delete, so the check above passed.
# Re-poll for three minutes: a detector that comes back is a leak.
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
