#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#7019.
#
# `cdkd drift --revert` on an S3-destination Firehose delivery stream failed
# whatever drifted:
#   InvalidArgumentException: Bucket ARN is required for S3 destination
# The read-back emits `{}` for every ExtendedS3 block AWS reports none of
# (S3BackupConfiguration, ProcessingConfiguration, DataFormatConversion-,
# DynamicPartitioningConfiguration), and the revert sent them back as written.
#
# Phases:
#   1. Deploy. Premise: both streams are SDK provisioned and the L2 stream's
#      baseline holds the `S3BackupConfiguration: {}` placeholder.
#   2. `cdkd drift` exits 0.
#   3. Out of band: BufferingHints 60 s / 1 MiB on both streams.
#   4. `cdkd drift` exits 1 and names both streams.
#   5. `cdkd drift --revert -y` exits 0 and keeps both streams (identity);
#      the live BufferingHints are 300 s / 5 MiB again.
#   6. `cdkd drift` exits 0.
#   7. Out of band: a Lambda processor on the L2 stream.
#   8. `cdkd drift` exits 1; `cdkd drift --revert -y` exits 0; the live
#      processing is disabled.
#   9. `cdkd drift` exits 0: AWS now reports the disabled block with explicit
#      members, which mean the same as the never-set block.
#  9b. Switch `Legacy` from S3DestinationConfiguration to
#      ExtendedS3DestinationConfiguration (prefix `switched/`), then back
#      (prefix `back/`), go-to-k/cdkd#7538: each deploy exits 0, updates the
#      SAME stream (ARN and CreateTimestamp unchanged; CloudFormation updates
#      both switches in place) to the new prefix, and `cdkd drift` exits 0.
#  9c. `Legacy` declares no destination: the deploy is refused.
#  9d. go-to-k/cdkd#7734: add a Splunk and an HttpEndpoint stream
#      (CDKD_TEST_SPLUNK=1) with --no-capture-observed-state; `cdkd drift`
#      against their template properties exits 0 and does not name
#      S3Configuration.
#  9e. For each of the two: out of band, its S3 backup prefix moves;
#      `cdkd drift` exits 1 naming <Destination>.S3Configuration.Prefix,
#      `--revert -y` restores the declared prefix, and `cdkd drift` exits 0.
#  9f. go-to-k/cdkd#8458: out of band, `Legacy` is deleted and re-created
#      under its name with a Snowflake destination (placeholder account);
#      `cdkd drift` exits 1 naming SnowflakeDestinationConfiguration and
#      prints no key; `--revert -y` exits 2 and writes nothing. go-to-k/cdkd#8448:
#      the capture also lists the six other write-only blocks the read reports
#      (Elasticsearch / Amazonopensearchservice / AmazonOpenSearchServerless /
#      Iceberg destinations, Kinesis / MSK sources) and never
#      S3DestinationConfiguration, which AWS describes as ExtendedS3 too.
#  9g. go-to-k/cdkd#8448: out of band, `Legacy` is re-created again under its
#      name as a Kinesis-source stream reading `Source`; `cdkd drift` exits 1
#      naming KinesisStreamSourceConfiguration; `--revert -y` exits 2 and
#      writes nothing (no Firehose call changes a stream's source).
#  10. Destroy + gone-probes.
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
# shellcheck source=../cr-log-groups.sh
. ../cr-log-groups.sh

STACK="CdkdDriftRevertFirehoseExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
DRIFT_LOG=""
REVERT_DIR=""
SF_DIR=""
KS_DIR=""

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}"
  rm -rf "${SF_DIR:-/nonexistent}"
  rm -rf "${KS_DIR:-/nonexistent}"
  rm -f "${REVERT_DIR:-/nonexistent}"/revert-ids-* 2>/dev/null
  rmdir "${REVERT_DIR:-/nonexistent}" 2>/dev/null
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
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
# Created AFTER the pre-run cleanup above, which removes it (go-to-k/cdkd#6639).
REVERT_DIR="$(mktemp -d)"

run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}
# The logical id of the record whose constructPath is <path>.
logical_id_at() { # usage: logical_id_at <constructPath>
  jq -r --arg p "$1" '[.resources | to_entries[] | select(.value.constructPath == $p) | .key] | if length == 1 then .[0] else empty end' \
    <<<"${STATE_JSON}"
}
stream_dest() { # usage: stream_dest <stream name> <JMESPath under the ExtendedS3 description>
  aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "$1" \
    --query "DeliveryStreamDescription.Destinations[0].ExtendedS3DestinationDescription.$2" --output json
}
update_dest() { # usage: update_dest <stream name> <ExtendedS3DestinationUpdate JSON>
  local described version dest_id
  described="$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "$1" \
    --query 'DeliveryStreamDescription.[VersionId,Destinations[0].DestinationId]' --output text)" || return 1
  read -r version dest_id <<<"${described}"
  aws firehose update-destination --region "${REGION}" --delivery-stream-name "$1" \
    --current-delivery-stream-version-id "${version}" --destination-id "${dest_id}" \
    --extended-s3-destination-update "$2" >/dev/null
}
expect_hints() { # usage: expect_hints <stream name> <phase label>
  local hints
  hints="$(stream_dest "$1" 'BufferingHints' | jq -c '{s: .SizeInMBs, i: .IntervalInSeconds}')" || return 1
  if [ "${hints}" != '{"s":5,"i":300}' ]; then
    echo "FAIL: $2: $1 BufferingHints are ${hints}, want 5 MiB / 300 s" >&2
    exit 1
  fi
  echo "    ok: $2: $1 BufferingHints 5 MiB / 300 s"
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
L2_ID="$(logical_id_at "${STACK}/L2/Resource")"
LEGACY_ID="$(logical_id_at "${STACK}/Legacy")"
PROCESSOR_ID="$(logical_id_at "${STACK}/Processor/Resource")"
BUCKET_ID="$(logical_id_at "${STACK}/Bucket/Resource")"
SOURCE_ID="$(logical_id_at "${STACK}/Source/Resource")"
if [ -z "${L2_ID}" ] || [ -z "${LEGACY_ID}" ] || [ -z "${PROCESSOR_ID}" ] || [ -z "${BUCKET_ID}" ] || [ -z "${SOURCE_ID}" ]; then
  echo "FAIL: Phase 1: the state lacks the L2 / Legacy stream, processor, bucket or Kinesis source record" >&2
  exit 1
fi
pid_of() { jq -r --arg id "$1" '.resources[$id].physicalId // empty' <<<"${STATE_JSON}"; }
L2_STREAM="$(pid_of "${L2_ID}")"
LEGACY_STREAM="$(pid_of "${LEGACY_ID}")"
PROCESSOR="$(pid_of "${PROCESSOR_ID}")"
BUCKET="$(pid_of "${BUCKET_ID}")"
SOURCE_STREAM="$(pid_of "${SOURCE_ID}")"
for id in "${L2_ID}" "${LEGACY_ID}"; do
  if [ "$(jq -r --arg id "${id}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "sdk" ]; then
    echo "FAIL: premise: ${id} is not SDK provisioned" >&2
    exit 1
  fi
done
# Premise: the baseline holds the empty backup placeholder the revert sent back.
if [ "$(jq -c --arg id "${L2_ID}" '.resources[$id].observedProperties.ExtendedS3DestinationConfiguration.S3BackupConfiguration' <<<"${STATE_JSON}")" != "{}" ]; then
  echo "FAIL: premise: the L2 baseline holds no S3BackupConfiguration placeholder" >&2
  exit 1
fi
PROCESSOR_ARN="$(aws lambda get-function --region "${REGION}" --function-name "${PROCESSOR}" \
  --query Configuration.FunctionArn --output text)"

echo "==> Phase 2: cdkd drift on the fresh stack reports no drift"
run_drift
expect_drift_rc 0 "Phase 2"

echo "==> Phase 3: change both streams' BufferingHints out of band"
for stream in "${L2_STREAM}" "${LEGACY_STREAM}"; do
  update_dest "${stream}" '{"BufferingHints":{"IntervalInSeconds":60,"SizeInMBs":1}}'
done

echo "==> Phase 4: cdkd drift reports both streams"
run_drift
expect_drift_rc 1 "Phase 4"
for id in "${L2_ID}" "${LEGACY_ID}"; do
  if ! grep -qF "${id} (AWS::KinesisFirehose::DeliveryStream)" "${DRIFT_LOG}"; then
    echo "FAIL: Phase 4: no drift block for ${id} — the report wording drifted" >&2
    exit 1
  fi
done

echo "==> Phase 5: cdkd drift --revert -y reverts both streams in place"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-1-before" "${STACK}" "${L2_ID}" "${LEGACY_ID}" || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_DIR}/revert-ids-1-before" "${REVERT_DIR}/revert-ids-1-after" 2 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 5"
expect_hints "${L2_STREAM}" "Phase 5"
expect_hints "${LEGACY_STREAM}" "Phase 5"

echo "==> Phase 6: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 6"

echo "==> Phase 7: attach a Lambda processor to the L2 stream out of band"
update_dest "${L2_STREAM}" "$(jq -cn --arg fn "${PROCESSOR_ARN}" \
  '{ProcessingConfiguration: {Enabled: true, Processors: [{Type: "Lambda", Parameters: [{ParameterName: "LambdaArn", ParameterValue: $fn}]}]}}')"

echo "==> Phase 8: cdkd drift reports it, and --revert disables processing"
run_drift
expect_drift_rc 1 "Phase 8 (drift)"
if ! grep -qF "ProcessingConfiguration.Enabled" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 8: the drift report names no ProcessingConfiguration.Enabled change" >&2
  exit 1
fi
revert_identity_snapshot "${REVERT_DIR}/revert-ids-2-before" "${STACK}" "${L2_ID}" || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_DIR}/revert-ids-2-before" "${REVERT_DIR}/revert-ids-2-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 8 (revert)"
PROCESSING_ON="$(stream_dest "${L2_STREAM}" 'ProcessingConfiguration.Enabled')"
if [ "${PROCESSING_ON}" != "false" ]; then
  echo "FAIL: Phase 8: live ProcessingConfiguration.Enabled is ${PROCESSING_ON}, want false" >&2
  exit 1
fi
echo "    ok: Phase 8: processing disabled"

echo "==> Phase 9: cdkd drift reads the disabled block as the never-set one"
run_drift
expect_drift_rc 0 "Phase 9"

# --- Phase 9a: members the deploy never set (go-to-k/cdkd#8845) --------------
# UpdateDestination keeps a member the request omits, so the revert has to send
# the value that clears it. The names point at no log group: nothing is written.
echo "==> Phase 9a: set members the template never declared, out of band"
update_dest "${L2_STREAM}" '{"ErrorOutputPrefix":"oob-err/","FileExtension":".oob","CustomTimeZone":"Asia/Tokyo","CloudWatchLoggingOptions":{"Enabled":true,"LogGroupName":"/cdkd/oob","LogStreamName":"oob"}}'
run_drift
expect_drift_rc 1 "Phase 9a (drift)"
for member in ErrorOutputPrefix FileExtension CustomTimeZone CloudWatchLoggingOptions.LogGroupName \
  CloudWatchLoggingOptions.LogStreamName; do
  if ! grep -qF "ExtendedS3DestinationConfiguration.${member}" "${DRIFT_LOG}"; then
    echo "FAIL: Phase 9a: the drift report does not name ${member}" >&2
    exit 1
  fi
done
run_drift --revert -y
expect_drift_rc 0 "Phase 9a (revert)"
CLEARED="$(stream_dest "${L2_STREAM}" '[Prefix,ErrorOutputPrefix,FileExtension,CustomTimeZone,CloudWatchLoggingOptions.[Enabled,LogGroupName,LogStreamName]]' | jq -c .)"
if [ "${CLEARED}" != '["l2/","","","UTC",[false,"",""]]' ]; then
  echo "FAIL: Phase 9a: the live destination is ${CLEARED} after --revert" >&2
  exit 1
fi
run_drift
expect_drift_rc 0 "Phase 9a (after the revert)"
echo "    ok: Phase 9a: members set out of band are cleared, and read as unset"

# --- Phase 9b: S3 <-> ExtendedS3 destination switch (go-to-k/cdkd#7538) -------
legacy_identity() { # -> "<ARN> <CreateTimestamp>"
  aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
    --query 'DeliveryStreamDescription.[DeliveryStreamARN,CreateTimestamp]' --output text
}
LEGACY_IDENTITY="$(legacy_identity)"
for step in extended:ExtendedS3DestinationConfiguration:S3DestinationConfiguration:switched/ \
  back:S3DestinationConfiguration:ExtendedS3DestinationConfiguration:back/; do
  IFS=: read -r mode declared dropped prefix <<<"${step}"
  echo "==> Phase 9b (${mode}): Legacy declares ${declared} (prefix ${prefix}) instead of ${dropped}"
  CDKD_TEST_DEST_SWITCH="${mode}" node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
  SHAPE="$(jq -r --arg d "${declared}" --arg x "${dropped}" \
    '.Resources.Legacy.Properties // {} | "\(has($d)) \(has($x)) \(.[$d].Prefix // "")"' \
    "cdk.out/${STACK}.template.json")"
  if [ "${SHAPE}" != "true false ${prefix}" ]; then
    echo "FAIL: Phase 9b (${mode}): premise: the synthesized Legacy stream is '${SHAPE}', want 'true false ${prefix}' (declares ${declared}, not ${dropped})" >&2
    exit 1
  fi
  set +e
  CDKD_TEST_DEST_SWITCH="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes
  SWITCH_RC=$?
  set -e
  if [ "${SWITCH_RC}" != "0" ]; then
    echo "FAIL: Phase 9b (${mode}): the deploy switching Legacy to ${declared} exited ${SWITCH_RC}; CloudFormation updates it in place (go-to-k/cdkd#7538)" >&2
    exit 1
  fi
  if [ "$(legacy_identity)" != "${LEGACY_IDENTITY}" ]; then
    echo "FAIL: Phase 9b (${mode}): Legacy is no longer the same stream (ARN / CreateTimestamp '${LEGACY_IDENTITY}' -> '$(legacy_identity)'); the switch must update it in place (go-to-k/cdkd#7538)" >&2
    exit 1
  fi
  LIVE_PREFIX="$(stream_dest "${LEGACY_STREAM}" 'Prefix' | jq -r .)"
  if [ "${LIVE_PREFIX}" != "${prefix}" ]; then
    echo "FAIL: Phase 9b (${mode}): live Legacy prefix is '${LIVE_PREFIX}', want '${prefix}' (the switch sent no update)" >&2
    exit 1
  fi
  run_drift
  expect_drift_rc 0 "Phase 9b (${mode}) drift"
  echo "    ok: Phase 9b (${mode}): same stream, prefix ${prefix}, drift clean"
done

# --- Phase 9c: removing the only destination is refused (go-to-k/cdkd#7538) ---
# CloudFormation fails this template with the stream unchanged. cdkd used to
# send an empty UpdateDestination, a Firehose no-op, exit 0 and record a stream
# with no destination: a pre-fix build fails the exit check and the record check.
echo "==> Phase 9c: Legacy declares no destination block (expect a refusal)"
CDKD_TEST_DEST_SWITCH=none node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
DEST_KEYS="$(jq -r '.Resources.Legacy.Properties // {} | [keys[] | select(endswith("DestinationConfiguration"))] | join(",")' \
  "cdk.out/${STACK}.template.json")"
if [ "${DEST_KEYS}" != "" ]; then
  echo "FAIL: Phase 9c: premise: the synthesized Legacy stream declares '${DEST_KEYS}', want no destination block" >&2
  exit 1
fi
DEPLOY_9C_LOG="$(mktemp)"
if CDKD_TEST_DEST_SWITCH=none node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes >"${DEPLOY_9C_LOG}" 2>&1; then
  echo "FAIL: Phase 9c: the deploy removing Legacy's only destination succeeded; CloudFormation fails it (go-to-k/cdkd#7538). Tail:" >&2
  tail -30 "${DEPLOY_9C_LOG}" >&2
  exit 1
fi
grep -qF "removes S3DestinationConfiguration and declares no other destination" "${DEPLOY_9C_LOG}" ||
  { echo "FAIL: Phase 9c: the failed deploy does not name the destination refusal. Tail:" >&2; tail -30 "${DEPLOY_9C_LOG}" >&2; exit 1; }
rm -f "${DEPLOY_9C_LOG}"
LIVE_PREFIX_9C="$(stream_dest "${LEGACY_STREAM}" 'Prefix' | jq -r .)"
if [ "${LIVE_PREFIX_9C}" != "back/" ]; then
  echo "FAIL: Phase 9c: live Legacy prefix is '${LIVE_PREFIX_9C}', want 'back/' after the refused removal" >&2
  exit 1
fi
RECORDED_DEST="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r --arg id "${LEGACY_ID}" '.resources[$id].properties.S3DestinationConfiguration.Prefix // "NONE"')"
if [ "${RECORDED_DEST}" != "back/" ]; then
  echo "FAIL: Phase 9c: the state record of Legacy declares destination prefix '${RECORDED_DEST}', want 'back/' (a refused deploy records nothing)" >&2
  exit 1
fi
echo "    ok: Phase 9c: removal refused, destination back/ live and recorded"

# --- Phase 9d: a Splunk stream compared against its template (go-to-k/cdkd#7734) ---
# Deployed with --no-capture-observed-state, so drift compares the record's
# template properties. The readback used to leave the S3 backup as
# `S3DestinationDescription`, and drift reported `S3Configuration` removed: a
# pre-fix build fails the first drift's exit check.
echo "==> Phase 9d: add a Splunk stream without an observed baseline"
CDKD_TEST_DEST_SWITCH=back CDKD_TEST_SPLUNK=1 node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
SPLUNK_S3_PREFIX="$(jq -r '.Resources.Splunk.Properties.SplunkDestinationConfiguration.S3Configuration.Prefix // "NONE"' \
  "cdk.out/${STACK}.template.json")"
if [ "${SPLUNK_S3_PREFIX}" != "splunk/" ]; then
  echo "FAIL: Phase 9d: premise: the synthesized Splunk stream's S3Configuration prefix is '${SPLUNK_S3_PREFIX}', want 'splunk/'" >&2
  exit 1
fi
CDKD_TEST_DEST_SWITCH=back CDKD_TEST_SPLUNK=1 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --no-capture-observed-state
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
SPLUNK_ID="$(logical_id_at "${STACK}/Splunk")"
SPLUNK_STREAM="$(pid_of "${SPLUNK_ID}")"
if [ -z "${SPLUNK_STREAM}" ]; then
  echo "FAIL: Phase 9d: the state lacks the Splunk stream record" >&2
  exit 1
fi
SPLUNK_RECORD="$(jq -r --arg id "${SPLUNK_ID}" \
  '.resources[$id] | "\(.provisionedBy) \(has("observedProperties") and .observedProperties != null) \(.properties.SplunkDestinationConfiguration.S3Configuration.Prefix)"' \
  <<<"${STATE_JSON}")"
if [ "${SPLUNK_RECORD}" != "sdk false splunk/" ]; then
  echo "FAIL: Phase 9d: premise: the Splunk record is '${SPLUNK_RECORD}', want 'sdk false splunk/' (SDK provisioned, no observed baseline, template S3Configuration)" >&2
  exit 1
fi
HTTP_ID="$(logical_id_at "${STACK}/HttpEndpoint")"
HTTP_STREAM="$(pid_of "${HTTP_ID}")"
HTTP_RECORD="$(jq -r --arg id "${HTTP_ID}" \
  '.resources[$id] | "\(.provisionedBy) \(has("observedProperties") and .observedProperties != null) \(.properties.HttpEndpointDestinationConfiguration.S3Configuration.Prefix)"' \
  <<<"${STATE_JSON}")"
if [ -z "${HTTP_STREAM}" ] || [ "${HTTP_RECORD}" != "sdk false http/" ]; then
  echo "FAIL: Phase 9d: premise: the HttpEndpoint record is '${HTTP_RECORD}' (stream '${HTTP_STREAM}'), want 'sdk false http/'" >&2
  exit 1
fi
BARE_ID="$(logical_id_at "${STACK}/LegacyBare")"
BARE_STREAM="$(pid_of "${BARE_ID}")"
BARE_RECORD="$(jq -r --arg id "${BARE_ID}" \
  '.resources[$id] | "\(.provisionedBy) \(has("observedProperties") and .observedProperties != null) \(.properties.S3DestinationConfiguration.Prefix)"' \
  <<<"${STATE_JSON}")"
if [ -z "${BARE_STREAM}" ] || [ "${BARE_RECORD}" != "sdk false bare/" ]; then
  echo "FAIL: Phase 9d: premise: the LegacyBare record is '${BARE_RECORD}' (stream '${BARE_STREAM}'), want 'sdk false bare/'" >&2
  exit 1
fi
backup_prefix() { # usage: backup_prefix <stream> <destination description key>
  aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "$1" \
    --query "DeliveryStreamDescription.Destinations[0].$2.S3DestinationDescription.Prefix" --output text
}
run_drift
expect_drift_rc 0 "Phase 9d drift against the template (go-to-k/cdkd#7734: S3Configuration read as removed)"
if grep -qF "S3Configuration" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 9d: the clean drift names S3Configuration (go-to-k/cdkd#7734)" >&2
  exit 1
fi
echo "    ok: Phase 9d: Splunk, HttpEndpoint and legacy S3 streams compare clean against their templates"

echo "==> Phase 9d2: a legacy S3 stream without a snapshot: a moved prefix is reported and reverted (go-to-k/cdkd#8848)"
update_dest "${BARE_STREAM}" '{"Prefix":"moved/"}'
run_drift
expect_drift_rc 1 "Phase 9d2 (drift)"
if ! grep -qE "(^|[^A-Za-z])S3DestinationConfiguration\.Prefix" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 9d2: the drift report does not name the moved prefix" >&2
  exit 1
fi
run_drift --revert -y
expect_drift_rc 0 "Phase 9d2 (revert)"
if [ "$(stream_dest "${BARE_STREAM}" Prefix)" != '"bare/"' ]; then
  echo "FAIL: Phase 9d2: the live prefix is $(stream_dest "${BARE_STREAM}" Prefix) after --revert, want bare/" >&2
  exit 1
fi
run_drift
expect_drift_rc 0 "Phase 9d2 (after the revert)"
update_dest "${BARE_STREAM}" '{"Prefix":"accepted/"}'
run_drift --accept -y
expect_drift_rc 0 "Phase 9d2 (accept)"
BARE_ACCEPTED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c --arg id "${BARE_ID}" \
  '.resources[$id].observedProperties | [.S3DestinationConfiguration.Prefix, has("ExtendedS3DestinationConfiguration")]')"
if [ "${BARE_ACCEPTED}" != '["accepted/",false]' ]; then
  echo "FAIL: Phase 9d2: the accepted snapshot holds ${BARE_ACCEPTED}, want the declared key at accepted/" >&2
  exit 1
fi
update_dest "${BARE_STREAM}" '{"FileExtension":".oob"}'
run_drift
expect_drift_rc 1 "Phase 9d2 (a member only the extended shape has)"
run_drift --revert -y
expect_drift_rc 0 "Phase 9d2 (its revert)"
run_drift
expect_drift_rc 0 "Phase 9d2 (after its revert)"
echo "    ok: Phase 9d2: the legacy S3 stream's changes are reported, reverted and accepted under its own key"

# Each destination's update mapper sends `S3Configuration` as `S3Update`:
# Splunk through mapSplunkConfigToUpdate, HttpEndpoint through
# mapHttpEndpointConfigToUpdate.
for row in "${SPLUNK_STREAM}:SplunkDestinationDescription:splunk-destination-update:SplunkDestinationConfiguration:splunk/" \
  "${HTTP_STREAM}:HttpEndpointDestinationDescription:http-endpoint-destination-update:HttpEndpointDestinationConfiguration:http/"; do
  IFS=: read -r stream desc_key update_flag cfn_key prefix <<<"${row}"
  echo "==> Phase 9e (${cfn_key}): out of band, the backup prefix moves; drift reports it, --revert restores it"
  read -r version dest_id <<<"$(aws firehose describe-delivery-stream --region "${REGION}" \
    --delivery-stream-name "${stream}" \
    --query 'DeliveryStreamDescription.[VersionId,Destinations[0].DestinationId]' --output text)"
  # An HttpEndpoint UpdateDestination without EndpointConfiguration is refused
  # ("Invalid Url. Supported Url format is https://<domain> ...", measured
  # 2026-12-05 for a Url with and without a path), so the out-of-band change
  # echoes it as cdkd's own update does.
  oob_update='{"S3Update":{"Prefix":"moved/"}}'
  if [ "${update_flag}" = "http-endpoint-destination-update" ]; then
    oob_update='{"EndpointConfiguration":{"Url":"https://endpoint.example.com/ingest","Name":"probe"},"S3Update":{"Prefix":"moved/"}}'
  fi
  aws firehose update-destination --region "${REGION}" --delivery-stream-name "${stream}" \
    --current-delivery-stream-version-id "${version}" --destination-id "${dest_id}" \
    "--${update_flag}" "${oob_update}" >/dev/null
  if [ "$(backup_prefix "${stream}" "${desc_key}")" != "moved/" ]; then
    echo "FAIL: Phase 9e (${cfn_key}): premise: the out-of-band prefix change did not land ($(backup_prefix "${stream}" "${desc_key}"))" >&2
    exit 1
  fi
  run_drift
  expect_drift_rc 1 "Phase 9e (${cfn_key}) drift after the out-of-band prefix change"
  grep -qF "${cfn_key}.S3Configuration.Prefix" "${DRIFT_LOG}" ||
    { echo "FAIL: Phase 9e: drift does not name ${cfn_key}.S3Configuration.Prefix" >&2; exit 1; }
  run_drift --revert -y
  expect_drift_rc 0 "Phase 9e (${cfn_key}) drift --revert"
  if [ "$(backup_prefix "${stream}" "${desc_key}")" != "${prefix}" ]; then
    echo "FAIL: Phase 9e (${cfn_key}): the backup prefix is '$(backup_prefix "${stream}" "${desc_key}")' after --revert, want '${prefix}'" >&2
    exit 1
  fi
  run_drift
  expect_drift_rc 0 "Phase 9e (${cfn_key}) drift after --revert"
  echo "    ok: Phase 9e (${cfn_key}): prefix drift reported under S3Configuration and reverted"
done

# go-to-k/cdkd#8845: the same clears inside a nested S3Configuration and on a
# destination other than S3. These streams have no observed baseline yet, and a
# revert against a template keeps what it does not declare, so record one first.
echo "==> Phase 9e2: members set out of band on the Splunk stream are cleared"
node "${LOCAL_DIST}" state refresh-observed "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
read -r version dest_id <<<"$(aws firehose describe-delivery-stream --region "${REGION}" \
  --delivery-stream-name "${SPLUNK_STREAM}" \
  --query 'DeliveryStreamDescription.[VersionId,Destinations[0].DestinationId]' --output text)"
SPLUNK_LOGGING='{"Enabled":true,"LogGroupName":"/cdkd/oob","LogStreamName":"oob"}'
aws firehose update-destination --region "${REGION}" --delivery-stream-name "${SPLUNK_STREAM}" \
  --current-delivery-stream-version-id "${version}" --destination-id "${dest_id}" --splunk-destination-update \
  "{\"CloudWatchLoggingOptions\":${SPLUNK_LOGGING},\"S3Update\":{\"ErrorOutputPrefix\":\"oob-err/\",\"CloudWatchLoggingOptions\":${SPLUNK_LOGGING}}}" \
  >/dev/null
run_drift
expect_drift_rc 1 "Phase 9e2 (drift)"
for member in CloudWatchLoggingOptions.LogGroupName S3Configuration.ErrorOutputPrefix \
  S3Configuration.CloudWatchLoggingOptions.LogGroupName; do
  if ! grep -qF "SplunkDestinationConfiguration.${member}" "${DRIFT_LOG}"; then
    echo "FAIL: Phase 9e2: the drift report does not name ${member}" >&2
    exit 1
  fi
done
run_drift --revert -y
expect_drift_rc 0 "Phase 9e2 (revert)"
CLEARED="$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${SPLUNK_STREAM}" \
  --query 'DeliveryStreamDescription.Destinations[0].SplunkDestinationDescription.[CloudWatchLoggingOptions.[Enabled,LogGroupName,LogStreamName],S3DestinationDescription.[Prefix,ErrorOutputPrefix,CloudWatchLoggingOptions.[Enabled,LogGroupName,LogStreamName]]]' \
  --output json | jq -c .)"
if [ "${CLEARED}" != '[[false,"",""],["splunk/","",[false,"",""]]]' ]; then
  echo "FAIL: Phase 9e2: the live Splunk destination is ${CLEARED} after --revert" >&2
  exit 1
fi
run_drift
expect_drift_rc 0 "Phase 9e2 (after the revert)"
echo "    ok: Phase 9e2: the Splunk stream's members are cleared, and read as unset"

# --- Phase 9f: a Snowflake destination appears (go-to-k/cdkd#8458) -----------
# Firehose refuses a destination-type change to or from Snowflake, so the
# block appears only on a same-named stream re-created out of band. A
# placeholder Snowflake account is enough for CreateDeliveryStream to take the
# stream and go ACTIVE (measured 2026-12-17); nothing is delivered. Pre-fix the
# read has no Snowflake branch and the key is not declared read back, so the
# capture never lists it and drift names only the lost destination.
echo "==> Phase 9f: Legacy re-created out of band with a Snowflake destination"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
if ! jq -e --arg id "${LEGACY_ID}" \
  '.resources[$id].ccUnsetKeysAtCapture // [] | index("SnowflakeDestinationConfiguration")' \
  <<<"${STATE_JSON}" >/dev/null; then
  echo "FAIL: Phase 9f: Legacy's capture does not list SnowflakeDestinationConfiguration as unset (go-to-k/cdkd#8458)" >&2
  exit 1
fi
# go-to-k/cdkd#8448: no out-of-band change can make these appear on this
# stream (Firehose refuses the destination-type switch, measured, and no call
# changes a source), and a re-create needs an OpenSearch domain, a Glue Iceberg
# table, a Kinesis stream or an MSK cluster; Phase 9f's Snowflake re-create
# proves the appearance path they share. The deploy's capture must list them.
for KEY in ElasticsearchDestinationConfiguration AmazonopensearchserviceDestinationConfiguration \
  AmazonOpenSearchServerlessDestinationConfiguration IcebergDestinationConfiguration \
  KinesisStreamSourceConfiguration MSKSourceConfiguration; do
  if ! jq -e --arg id "${LEGACY_ID}" --arg key "${KEY}" \
    '.resources[$id].ccUnsetKeysAtCapture // [] | index($key)' <<<"${STATE_JSON}" >/dev/null; then
    echo "FAIL: Phase 9f: Legacy's capture does not list ${KEY} as unset (go-to-k/cdkd#8448)" >&2
    exit 1
  fi
done
# Legacy declares S3DestinationConfiguration itself, so the never-listed check
# reads L2 (ExtendedS3-declared), whose list must exist for it to mean anything.
L2_UNSET="$(jq -c --arg id "${L2_ID}" '.resources[$id].ccUnsetKeysAtCapture // []' <<<"${STATE_JSON}")"
if ! jq -e 'index("IcebergDestinationConfiguration")' <<<"${L2_UNSET}" >/dev/null; then
  echo "FAIL: Phase 9f: L2's capture does not list IcebergDestinationConfiguration as unset (go-to-k/cdkd#8448)" >&2
  exit 1
fi
if jq -e 'index("S3DestinationConfiguration")' <<<"${L2_UNSET}" >/dev/null; then
  echo "FAIL: Phase 9f: L2's capture lists S3DestinationConfiguration, which the read never reports (go-to-k/cdkd#8448)" >&2
  exit 1
fi
echo "    ok: Phase 9f: the capture lists the six write-only blocks the read reports (go-to-k/cdkd#8448)"
read -r SF_ROLE SF_BUCKET <<<"$(aws firehose describe-delivery-stream --region "${REGION}" \
  --delivery-stream-name "${LEGACY_STREAM}" \
  --query 'DeliveryStreamDescription.Destinations[0].S3DestinationDescription.[RoleARN,BucketARN]' \
  --output text)"
aws firehose delete-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" >/dev/null
for _ in $(seq 1 60); do
  gone_probe aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" && break
  sleep 5
done
gone_probe aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" ||
  { echo "FAIL: Phase 9f: ${LEGACY_STREAM} is still there 300 s after its delete" >&2; exit 1; }
SF_DIR="$(mktemp -d)"
openssl genrsa 2048 2>/dev/null | openssl pkcs8 -topk8 -nocrypt 2>/dev/null | grep -v -- '-----' | tr -d '\n' >"${SF_DIR}/key"
SF_KEY_PROBE="$(cut -c 40-80 "${SF_DIR}/key")"
jq -n --rawfile key "${SF_DIR}/key" --arg role "${SF_ROLE}" --arg bucket "${SF_BUCKET}" '{
  AccountUrl: "https://cdkd8458.us-east-1.snowflakecomputing.com", PrivateKey: $key,
  User: "cdkd", Database: "CDKD", Schema: "PUBLIC", Table: "T1", RoleARN: $role,
  DataLoadingOption: "JSON_MAPPING", S3BackupMode: "FailedDataOnly",
  S3Configuration: { RoleARN: $role, BucketARN: $bucket, Prefix: "snowflake/" } }' >"${SF_DIR}/sf.json"
rm -f "${SF_DIR}/key"
aws firehose create-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
  --delivery-stream-type DirectPut --snowflake-destination-configuration "file://${SF_DIR}/sf.json" >/dev/null
rm -rf "${SF_DIR}"
for _ in $(seq 1 60); do
  [ "$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
    --query 'DeliveryStreamDescription.DeliveryStreamStatus' --output text)" = ACTIVE ] && break
  sleep 5
done
SF_STATUS="$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
  --query 'DeliveryStreamDescription.DeliveryStreamStatus' --output text)"
if [ "${SF_STATUS}" != ACTIVE ]; then
  echo "FAIL: Phase 9f: the re-created ${LEGACY_STREAM} is ${SF_STATUS} after 300 s, want ACTIVE" >&2
  exit 1
fi
SF_VERSION="$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
  --query 'DeliveryStreamDescription.VersionId' --output text)"
run_drift
expect_drift_rc 1 "Phase 9f drift after the Snowflake re-create"
grep -qF "SnowflakeDestinationConfiguration" "${DRIFT_LOG}" ||
  { echo "FAIL: Phase 9f: drift does not name SnowflakeDestinationConfiguration (go-to-k/cdkd#8458)" >&2; exit 1; }
if grep -qF -e "${SF_KEY_PROBE}" -e "PrivateKey" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 9f: drift printed the Snowflake private key" >&2
  exit 1
fi
run_drift --revert -y
expect_drift_rc 2 "Phase 9f drift --revert (a switch from Snowflake is no in-place update)"
grep -qF "could not revert" "${DRIFT_LOG}" ||
  { echo "FAIL: Phase 9f: the revert does not say it could not revert Legacy" >&2; exit 1; }
grep -qF "to or from Snowflake" "${DRIFT_LOG}" ||
  { echo "FAIL: Phase 9f: the refusal does not name the measured reason (go-to-k/cdkd#8458)" >&2; exit 1; }
if grep -qF -e "${SF_KEY_PROBE}" -e "PrivateKey" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 9f: drift --revert printed the Snowflake private key" >&2
  exit 1
fi
if [ "$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
  --query 'DeliveryStreamDescription.VersionId' --output text)" != "${SF_VERSION}" ]; then
  echo "FAIL: Phase 9f: the refused revert wrote to the stream (VersionId moved)" >&2
  exit 1
fi
echo "    ok: Phase 9f: the Snowflake destination is drift, printed without its key, and its revert writes nothing"

# --- Phase 9g: a Kinesis source appears (go-to-k/cdkd#8448) -----------------
# No call changes a stream's source, so the block appears only on a same-named
# stream re-created out of band. A Kinesis-source stream reading a one-shard
# stream goes ACTIVE (measured 2026-12-17). Pre-fix the key is not declared read
# back, so the capture never lists it and drift does not name it.
echo "==> Phase 9g: Legacy re-created out of band as a Kinesis-source stream"
SOURCE_ARN="$(aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${SOURCE_STREAM}" \
  --query 'StreamDescriptionSummary.StreamARN' --output text)"
aws firehose delete-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" >/dev/null
for _ in $(seq 1 60); do
  gone_probe aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" && break
  sleep 5
done
gone_probe aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" ||
  { echo "FAIL: Phase 9g: ${LEGACY_STREAM} is still there 300 s after its delete" >&2; exit 1; }
KS_DIR="$(mktemp -d)"
jq -n --arg arn "${SOURCE_ARN}" --arg role "${SF_ROLE}" '{ KinesisStreamARN: $arn, RoleARN: $role }' >"${KS_DIR}/source.json"
jq -n --arg role "${SF_ROLE}" --arg bucket "${SF_BUCKET}" \
  '{ RoleARN: $role, BucketARN: $bucket, Prefix: "kinesis/" }' >"${KS_DIR}/dest.json"
aws firehose create-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
  --delivery-stream-type KinesisStreamAsSource \
  --kinesis-stream-source-configuration "file://${KS_DIR}/source.json" \
  --extended-s3-destination-configuration "file://${KS_DIR}/dest.json" >/dev/null
rm -rf "${KS_DIR}"
for _ in $(seq 1 60); do
  [ "$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
    --query 'DeliveryStreamDescription.DeliveryStreamStatus' --output text)" = ACTIVE ] && break
  sleep 5
done
KS_STATUS="$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
  --query 'DeliveryStreamDescription.DeliveryStreamStatus' --output text)"
if [ "${KS_STATUS}" != ACTIVE ]; then
  echo "FAIL: Phase 9g: the re-created ${LEGACY_STREAM} is ${KS_STATUS} after 300 s, want ACTIVE" >&2
  exit 1
fi
KS_VERSION="$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
  --query 'DeliveryStreamDescription.VersionId' --output text)"
run_drift
expect_drift_rc 1 "Phase 9g drift after the Kinesis-source re-create"
grep -qF "KinesisStreamSourceConfiguration" "${DRIFT_LOG}" ||
  { echo "FAIL: Phase 9g: drift does not name KinesisStreamSourceConfiguration (go-to-k/cdkd#8448)" >&2; exit 1; }
run_drift --revert -y
expect_drift_rc 2 "Phase 9g drift --revert (no call changes a stream's source)"
grep -qF "could not revert" "${DRIFT_LOG}" ||
  { echo "FAIL: Phase 9g: the revert does not say it could not revert Legacy" >&2; exit 1; }
grep -qF "no call that changes a delivery stream's source" "${DRIFT_LOG}" ||
  { echo "FAIL: Phase 9g: the refusal does not name the measured reason (go-to-k/cdkd#8448)" >&2; exit 1; }
if [ "$(aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${LEGACY_STREAM}" \
  --query 'DeliveryStreamDescription.[VersionId,DeliveryStreamType]' --output text)" != "${KS_VERSION}	KinesisStreamAsSource" ]; then
  echo "FAIL: Phase 9g: the refused revert wrote to or replaced the stream" >&2
  exit 1
fi
echo "    ok: Phase 9g: the Kinesis source is drift, and its revert writes nothing"

echo "==> Phase 10: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for stream in "${L2_STREAM}" "${LEGACY_STREAM}" "${SPLUNK_STREAM}" "${HTTP_STREAM}" "${BARE_STREAM}"; do
  assert_gone "delivery stream ${stream} leaked" aws firehose describe-delivery-stream --region "${REGION}" --delivery-stream-name "${stream}"
done
assert_gone "function ${PROCESSOR} leaked" aws lambda get-function --region "${REGION}" --function-name "${PROCESSOR}"
assert_gone "bucket ${BUCKET} leaked" aws s3api head-bucket --bucket "${BUCKET}"
assert_gone "Kinesis stream ${SOURCE_STREAM} leaked" aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${SOURCE_STREAM}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
rm -f "${DRIFT_LOG:-}"
rm -f "${REVERT_DIR}"/revert-ids-* 2>/dev/null || true
rmdir "${REVERT_DIR}" 2>/dev/null || true
echo "PASS: drift-revert-firehose"
