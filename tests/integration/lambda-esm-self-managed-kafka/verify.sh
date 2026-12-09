#!/usr/bin/env bash
# verify.sh — cdkd Lambda SELF-MANAGED Kafka ESM Endpoints key integ (#1384).
#
# CFn spells the bootstrap-server map key
# `SelfManagedEventSource.Endpoints.KafkaBootstrapServers`; the SDK models
# `Endpoints` as `Partial<Record<EndPointType, string[]>>` keyed by the enum
# value `KAFKA_BOOTSTRAP_SERVERS`. `Endpoints` is a MAP, so the serializer
# forwarded the unknown CFn key verbatim and CreateEventSourceMapping was
# REJECTED — a hard create failure for every CDK SelfManagedKafkaEventSource
# user. A successful Phase 1 deploy is therefore already the proof; the
# readback below pins the exact key AWS ended up with.
#
# The brokers are non-existent hosts and the mapping is created disabled, so
# nothing ever polls them — the API validates the request SHAPE, not
# connectivity.
#
# Phases:
#   1. Deploy. Assert the ESM exists and AWS reports the endpoints under the
#      SDK enum key with both broker strings.
#   1r. CDKD_TEST_ESM_ROLLBACK_7727=true: enter provisioned mode with Bisect on,
#      retry 3 and record age 3600 beside a queue that fails to create. Assert
#      the automatic rollback leaves provisioned mode (PPC absent, Bisect false,
#      -1 / -1) on the same UUID (go-to-k/cdkd#7727: the replay sent no reset
#      and Lambda refused it).
#   2. Re-deploy with CDKD_TEST_UPDATE=true (batchSize 10 -> 20, provisioned
#      mode, and a schema registry ADDED to SelfManagedKafkaEventSourceConfig).
#      Assert the UUID is unchanged (in-place UpdateEventSourceMapping, no
#      replacement), the endpoints survived, the schema registry reached AWS
#      (update() never sent the block before issue #3851) and drift is clean.
#   2b. Re-deploy with CDKD_TEST_REMOVAL=true too: the block leaves the
#      template. Assert the schema registry is gone from AWS while provisioned
#      mode, batchSize 20 and the LoggingConfig (the retained siblings) stay.
#      The MaximumRetryAttempts / MaximumRecordAgeInSeconds Phase 2 added leave
#      too: assert AWS keeps 3 / 3600, as CloudFormation does, and cdkd names
#      them as kept (issue #1160).
#   2c-. The same DEFAULTS deploy with CDKD_TEST_ESM_BISECT_7727=drop: the
#      BisectBatchOnFunctionError: true Phase 2 added leaves together with the
#      poller config. Assert the deploy FAILS naming the declared-false remedy
#      and AWS keeps provisioned mode and Bisect (go-to-k/cdkd#7727:
#      CloudFormation fails this update; cdkd warned "kept" and AWS refused).
#   2c. Re-deploy with CDKD_TEST_ESM_DEFAULTS=true too: batchSize, the poller
#      config and the LoggingConfig leave the template. Assert AWS reset them
#      as CloudFormation does: BatchSize 100, no poller config, no LoggingConfig
#      (issue #1160). It declares MaximumRetryAttempts / MaximumRecordAgeInSeconds
#      as -1 too, a shape AWS accepts when leaving provisioned mode (issue #7301),
#      and BisectBatchOnFunctionError: false, the #7727 remedy: assert it reads false.
#   2d. Re-deploy with CDKD_TEST_ESM_TOPIC=true too: the topic changes, which
#      UpdateEventSourceMapping cannot carry and CloudFormation refuses. Assert
#      the deploy FAILS naming Topics, and AWS keeps the mapping and its topic
#      (issue #5356: cdkd reported success and dropped the change).
#   2e0. CDKD_TEST_ESM_MODE=removed: the second mapping's ConsumptionMode leaves
#      its block (a ConsumerGroupId stays). Assert the deploy succeeds, names
#      the kept Queue, and AWS keeps the mapping in Queue, as CloudFormation
#      does (go-to-k/cdkd#7910: cdkd refused it as a change).
#   2e. Re-deploy with CDKD_TEST_ESM_MODE=stream instead: the second mapping's
#      ConsumptionMode changes, which UpdateEventSourceMapping refuses. Assert
#      the deploy FAILS naming the member and AWS keeps the mapping and its Queue
#      mode (issue #3850). The record names no mode after 2e0, so this refusal
#      reads the live Queue (#7910).
#   2e1. CDKD_TEST_ESM_MODE=queue: the kept Queue declared again. Assert it
#      deploys in place with no refusal (#7910).
#   2f. Queue -> Stream adding a StartingPosition: a create-first replacement on
#      the same function, topic and brokers. Assert it collides and deletes nothing.
#   2g. The mode change alone with --replace, the refusal's advice. Assert a new
#      UUID in Stream mode.
#   2h. CDKD_TEST_ESM_SAC_7538=true: a third mapping drops its
#      SourceAccessConfigurations. Assert the deploy succeeds, names the kept
#      list, and AWS still holds the SASL entry, as CloudFormation keeps it
#      (issue #7538: cdkd sent `[]`, which Lambda refuses).
#   2i. CDKD_TEST_ESM_CG_7538=true too: its SelfManagedKafkaEventSourceConfig
#      (a ConsumerGroupId) leaves the template. Assert the deploy FAILS naming
#      it, and AWS keeps the mapping and its group (issue #7538: CloudFormation
#      fails this removal; cdkd reported success).
#   Phase 1 also asserts the declared zero batching window and the Value-less
#   tag reached AWS (issue #5356), and a second mapping is live in Queue mode
#   (issue #3850; Phase 2 asserts its in-place BatchSize update).
#   3. Destroy + assert the function, the ESM and the state file are gone.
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

# Shared S3 VERSION-sweep helpers (issue #2096). The fixture stack declares its
# SASL/SCRAM secret with `unsafePlainText`, so those placeholder credentials sit
# in that resource's own state properties by construction. The state bucket is
# VERSIONED, so `aws s3 rm` only writes a delete marker and they stay readable.
. ../s3-versions.sh

STACK="CdkdLambdaEsmSelfManagedKafkaExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Everything this stack owns in the bucket: state.json, lock.json,
# rollback-journal.json and deployments/**.
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
FN="${STACK}-fn"
SECRET="${STACK}-kafka-auth"
EXPECTED_BROKERS="b-1.cdkd-integ.example.com:9092 b-2.cdkd-integ.example.com:9092"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for uuid in $(aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" --query 'EventSourceMappings[].UUID' --output text 2>/dev/null); do
    aws lambda delete-event-source-mapping --uuid "${uuid}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws lambda delete-function --function-name "${FN}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1 || true
  # Force-delete so a re-run is not blocked by the 7-day recovery window.
  aws secretsmanager delete-secret --secret-id "${SECRET}" --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # The `aws s3 rm` above only wrote DELETE MARKERS. NONCURRENT-only here:
    # this runs from the pre-run sweep and the failure traps too, where a live
    # state.json may be the only record of resources still standing.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

esm_uuid() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query "EventSourceMappings[?Topics[0]=='cdkd-integ-topic'] | [0].UUID" --output text
}
# The issue #3850 mapping, on its own topic.
queue_esm_uuid() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query "EventSourceMappings[?Topics[0]=='cdkd-integ-queue-topic'] | [0].UUID" --output text
}
# The issue #7538 mapping, on its own topic.
access_esm_uuid() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query "EventSourceMappings[?Topics[0]=='cdkd-integ-access-topic'] | [0].UUID" --output text
}
# ConsumptionMode, through Cloud Control: aws-cli 2.38.4 does not model the member
# and drops it from get-event-source-mapping (measured 2026-11-01, the SDK and
# Cloud Control both read Queue on the same mapping).
queue_esm_mode() { # usage: queue_esm_mode <uuid>
  local raw
  raw="$(aws cloudcontrol get-resource --type-name AWS::Lambda::EventSourceMapping \
    --identifier "$1" --region "${REGION}" --query ResourceDescription.Properties --output text)" || return 1
  printf '%s' "${raw}" | jq -r '.SelfManagedKafkaEventSourceConfig.ConsumptionMode // "ABSENT"'
}
# Bootstrap servers AWS reports, under the SDK's enum key. A missing key yields
# an empty string (the `|| ` + backtick-empty-array coalesces null INSIDE
# JMESPath so the CLI never errors on `join` receiving None, which under
# `set -e` would abort at the `$( )` assignment instead of hitting the FAIL
# branch below). SORTED because AWS does not preserve the submitted order —
# an order-sensitive compare fails intermittently (observed 2026-08-09: AWS
# returned b-2 before b-1).
esm_brokers() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query "join(' ', sort((EventSourceMappings[?Topics[0]=='cdkd-integ-topic'] | [0]).SelfManagedEventSource.Endpoints.KAFKA_BOOTSTRAP_SERVERS || \`[]\`))" \
    --output text
}

# --- Phase 1: deploy ---------------------------------------------------
echo "==> Phase 1: deploy (self-managed Kafka ESM; create FAILED outright before #1384)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_ESM_DEFAULTS -u CDKD_TEST_ESM_TOPIC -u CDKD_TEST_ESM_MODE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

UUID_P1="$(esm_uuid)"
if [ -z "${UUID_P1}" ] || [ "${UUID_P1}" = "None" ]; then
  echo "FAIL: no event source mapping found on ${FN} after deploy" >&2
  exit 1
fi
echo "    ESM created (UUID=${UUID_P1})"

BROKERS_P1="$(esm_brokers)"
if [ "${BROKERS_P1}" != "${EXPECTED_BROKERS}" ]; then
  echo "FAIL: AWS reports Endpoints.KAFKA_BOOTSTRAP_SERVERS='${BROKERS_P1}', expected '${EXPECTED_BROKERS}' (issue #1384 NOT closed)" >&2
  aws lambda get-event-source-mapping --uuid "${UUID_P1}" --region "${REGION}" >&2
  exit 1
fi
echo "    OK: KafkaBootstrapServers translated to the SDK enum key and reached AWS"

# Issue #5356: the template declares MaximumBatchingWindowInSeconds 0. Before the
# fix create() dropped it, and AWS reads an omitted window back as no value
# (measured on a CloudFormation-created mapping), so "ABSENT" is the symptom.
MBW_P1="$(aws lambda get-event-source-mapping --uuid "${UUID_P1}" --region "${REGION}" --output json \
  | jq -r '.MaximumBatchingWindowInSeconds // "ABSENT"')"
if [ "${MBW_P1}" != "0" ]; then
  echo "FAIL: AWS holds MaximumBatchingWindowInSeconds='${MBW_P1}', expected the declared 0 (issue #5356)" >&2
  exit 1
fi
echo "    OK: the declared zero batching window reached AWS"
# The Value-less tag (CFn accepts it; cdkd refused the deploy before the fix).
ESM_ARN_P1="$(aws lambda get-event-source-mapping --uuid "${UUID_P1}" --region "${REGION}" \
  --query 'EventSourceMappingArn' --output text)"
NOVALUE_P1="$(aws lambda list-tags --resource "${ESM_ARN_P1}" --region "${REGION}" --output json \
  | jq -r '.Tags["cdkd-5356-novalue"] // "ABSENT"')"
if [ "${NOVALUE_P1}" != "" ]; then
  echo "FAIL: the Value-less tag cdkd-5356-novalue reads '${NOVALUE_P1}', expected an empty value (issue #5356)" >&2
  exit 1
fi
echo "    OK: the Value-less tag was applied with an empty value"

# Issue #3850: the SDK dropped ConsumptionMode before 3.1161.0, so a mapping
# without the member reads back as Stream, which is the symptom here.
QUEUE_UUID_P1="$(queue_esm_uuid)"
if [ -z "${QUEUE_UUID_P1}" ] || [ "${QUEUE_UUID_P1}" = "None" ]; then
  echo "FAIL: no Queue-mode event source mapping found on ${FN} after deploy" >&2
  exit 1
fi
MODE_P1="$(queue_esm_mode "${QUEUE_UUID_P1}")"
if [ "${MODE_P1}" != "Queue" ]; then
  echo "FAIL: AWS holds ConsumptionMode='${MODE_P1}', expected 'Queue' (issue #3850)" >&2
  exit 1
fi
echo "    OK: ConsumptionMode Queue reached AWS"

# --- Phase 1.5: read-side inverse ---------------------------------------
# The persisted observedProperties spelling is the ONLY asymmetric probe for the
# read-side inverse. A `cdkd drift` run is NOT: its baseline is
# observedProperties, captured at deploy time from the SAME readCurrentState
# call, so both comparison sides pass through toCfnSelfManagedEventSource and
# the rename cancels — deleting the inverse (or renaming to a third key) leaves
# drift green. State, by contrast, must hold the CFn spelling the template used,
# so a missing inverse shows up immediately.
echo "==> Phase 1.5: observedProperties must hold the CFn spelling, and drift must be clean"
OBS_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
OBS_ENDPOINTS=$(printf '%s' "${OBS_STATE}" | jq -r '
  [ .resources | to_entries[] | select(.key != "QueueEsm" and .value.resourceType == "AWS::Lambda::EventSourceMapping")
                 | .value.observedProperties.SelfManagedEventSource.Endpoints // {} ] | first // {}')
if [ "$(printf '%s' "${OBS_ENDPOINTS}" | jq -r 'has("KafkaBootstrapServers")')" != "true" ]; then
  echo "FAIL: observedProperties Endpoints has no 'KafkaBootstrapServers' — the readCurrentState inverse is missing (issue #1384)" >&2
  echo "      raw: ${OBS_ENDPOINTS}" >&2
  exit 1
fi
if [ "$(printf '%s' "${OBS_ENDPOINTS}" | jq -r 'has("KAFKA_BOOTSTRAP_SERVERS")')" != "false" ]; then
  echo "FAIL: observedProperties Endpoints still carries the SDK enum key 'KAFKA_BOOTSTRAP_SERVERS' — the inverse did not run (issue #1384)" >&2
  echo "      raw: ${OBS_ENDPOINTS}" >&2
  exit 1
fi
echo "    OK: state holds the CFn spelling (readCurrentState inverse applied)"

# Belt-and-braces: the two sides must also agree end to end. Branch on the exit
# code — cdkd drift exits 1 for "drift found" and 2 for a command error, and
# conflating them reports an IAM/throttle failure as a real drift finding.
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || DRIFT_RC=$?
if [ "${DRIFT_RC}" = "1" ]; then
  echo "FAIL: cdkd drift reported drift on a freshly deployed stack" >&2
  exit 1
elif [ "${DRIFT_RC}" != "0" ]; then
  echo "FAIL: cdkd drift errored (exit ${DRIFT_RC}) — result undetermined" >&2
  exit 1
fi
echo "    OK: no drift"

# --- Phase 2: in-place update -----------------------------------------
# Wait out an in-flight state: UpdateEventSourceMapping rejects a mapping that
# is still Creating / Updating with ResourceInUseException, which is NOT in
# cdkd's retryable pattern table. Gate on the TERMINAL set, not on "not
# Creating": Enabling / Disabling are also in-flight states.
wait_settled() { # usage: wait_settled [uuid]; defaults to the first mapping
  local uuid="${1:-${UUID_P1}}"
  local state="" settled=""
  for _ in $(seq 1 24); do
    state="$(aws lambda get-event-source-mapping --uuid "${uuid}" --region "${REGION}" \
      --query 'State' --output text)" || return 1
    case "${state}" in
      Enabled | Disabled) settled=1; break ;;
    esac
    sleep 5
  done
  [ -z "${settled}" ] && { echo "FAIL: ESM ${uuid} never reached Enabled/Disabled (last State=${state})" >&2; return 1; }
  echo "    ESM settled (State=${state})"
}
# --- Phase 1r: automatic rollback out of provisioned mode (go-to-k/cdkd#7727)
# The deploy puts the mapping in provisioned mode with Bisect on, retry 3 and
# record age 3600, then a sibling queue fails to create. The rollback replays
# the Phase 1 record, which declares none of them. Lambda refuses to leave
# provisioned mode while Bisect is on or either numeric is finite (measured), so
# before the fix the replay failed and the mapping stayed provisioned.
echo "==> Phase 1r: CDKD_TEST_ESM_ROLLBACK_7727=true (enter provisioned mode beside a failing queue; the rollback must leave it)"
wait_settled || { echo "FAIL: waiting for ESM ${UUID_P1} to settle failed" >&2; exit 1; }
RB_LOG="$(mktemp)"
RB_RC=0
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_ESM_DEFAULTS -u CDKD_TEST_ESM_TOPIC -u CDKD_TEST_ESM_MODE CDKD_TEST_ESM_ROLLBACK_7727=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${RB_LOG}" 2>&1 || RB_RC=$?
if [ "${RB_RC}" = "0" ]; then
  echo "FAIL: the Phase 1r deploy succeeded; its queue (retention 10 s) must fail to create" >&2
  tail -n 40 "${RB_LOG}" >&2
  rm -f "${RB_LOG}"
  exit 1
fi
RB_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${RB_LOG}")"
# Discriminating, since the end state equals Phase 1's: the queue's create is
# what failed, and the replay reverted the mapping's forward update.
if ! grep -qF 'Failed to create SQS queue Fail7727' <<<"${RB_PLAIN}"; then
  echo "FAIL: the Phase 1r deploy failed (exit ${RB_RC}) without the Fail7727 queue's create failure" >&2
  tail -n 40 "${RB_LOG}" >&2
  rm -f "${RB_LOG}"
  exit 1
fi
if ! grep -qE 'Rollback: .?FnKafkaEventSource[A-Za-z0-9]*.? restored successfully' <<<"${RB_PLAIN}"; then
  echo "FAIL: the Phase 1r rollback did not restore the Kafka mapping (go-to-k/cdkd#7727)" >&2
  grep -F 'Rollback' <<<"${RB_PLAIN}" >&2 || true
  rm -f "${RB_LOG}"
  exit 1
fi
if grep -qF 'Rollback failed for' "${RB_LOG}"; then
  echo "FAIL: the automatic rollback out of provisioned mode failed (go-to-k/cdkd#7727)" >&2
  grep -F 'Rollback failed for' "${RB_LOG}" >&2
  rm -f "${RB_LOG}"
  exit 1
fi
rm -f "${RB_LOG}"
wait_settled || { echo "FAIL: waiting for ESM ${UUID_P1} to settle failed" >&2; exit 1; }
RB_P1="$(aws lambda get-event-source-mapping --uuid "${UUID_P1}" --region "${REGION}" --output json \
  | jq -r '"\(.ProvisionedPollerConfig // "ABSENT") \(.BisectBatchOnFunctionError) \(.MaximumRetryAttempts) \(.MaximumRecordAgeInSeconds)"')"
if [ "$(esm_uuid)" != "${UUID_P1}" ] || [ "${RB_P1}" != "ABSENT false -1 -1" ]; then
  echo "FAIL: after the rollback, ESM reads PPC / Bisect / retry / age '${RB_P1}', expected 'ABSENT false -1 -1' on ${UUID_P1} (go-to-k/cdkd#7727)" >&2
  exit 1
fi
echo "    OK: the rollback left provisioned mode (Bisect false, retry and record age -1)"

echo "==> Phase 2: wait for the ESM to settle, then re-deploy with CDKD_TEST_UPDATE=true (batchSize 10 -> 20)"
wait_settled || { echo "FAIL: waiting for ESM ${UUID_P1} to settle failed" >&2; exit 1; }
wait_settled "${QUEUE_UUID_P1}" || { echo "FAIL: waiting for ESM ${QUEUE_UUID_P1} to settle failed" >&2; exit 1; }
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_ESM_DEFAULTS -u CDKD_TEST_ESM_TOPIC -u CDKD_TEST_ESM_MODE CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

UUID_P2="$(esm_uuid)"
if [ "${UUID_P2}" != "${UUID_P1}" ]; then
  echo "FAIL: ESM was REPLACED (${UUID_P1} -> ${UUID_P2}), expected an in-place update" >&2
  exit 1
fi
# Issue #3850: an in-place update of a Queue mapping, which must not name the mode.
if [ "$(queue_esm_uuid)" != "${QUEUE_UUID_P1}" ]; then
  echo "FAIL: the UPDATE phase replaced the Queue mapping (issue #3850)" >&2
  exit 1
fi
QUEUE_BATCH_P2="$(aws lambda get-event-source-mapping --uuid "${QUEUE_UUID_P1}" --region "${REGION}" --query BatchSize --output text)"
QUEUE_MODE_P2="$(queue_esm_mode "${QUEUE_UUID_P1}")"
if [ "${QUEUE_BATCH_P2}" != "20" ] || [ "${QUEUE_MODE_P2}" != "Queue" ]; then
  echo "FAIL: the Queue mapping holds BatchSize='${QUEUE_BATCH_P2}' ConsumptionMode='${QUEUE_MODE_P2}', expected 20 and Queue (issue #3850)" >&2
  exit 1
fi
echo "    OK: the Queue mapping updated in place and kept its mode"

BATCH_P2="$(aws lambda get-event-source-mapping --uuid "${UUID_P2}" --region "${REGION}" \
  --query 'BatchSize' --output text)"
if [ "${BATCH_P2}" != "20" ]; then
  echo "FAIL: Phase 2 expected BatchSize 20, got '${BATCH_P2}'" >&2
  exit 1
fi
BROKERS_P2="$(esm_brokers)"
if [ "${BROKERS_P2}" != "${EXPECTED_BROKERS}" ]; then
  echo "FAIL: after update, Endpoints.KAFKA_BOOTSTRAP_SERVERS='${BROKERS_P2}', expected '${EXPECTED_BROKERS}'" >&2
  exit 1
fi
echo "    OK: in-place update kept the UUID and the endpoints"

# The schema registry this phase ADDED (issue #3851). Read the URI and the
# validation attribute AWS holds; before the fix update() never sent the block,
# so both came back empty while the deploy reported success.
esm_json() { aws lambda get-event-source-mapping --uuid "${UUID_P1}" --region "${REGION}" --output json; }
SR_URI_P2="$(esm_json | jq -r '.SelfManagedKafkaEventSourceConfig.SchemaRegistryConfig.SchemaRegistryURI // ""')"
SR_ATTR_P2="$(esm_json | jq -r '[.SelfManagedKafkaEventSourceConfig.SchemaRegistryConfig.SchemaValidationConfigs[]?.Attribute] | join(",")')"
if [ "${SR_URI_P2}" != "https://schema-registry.cdkd-integ.example.com" ] || [ "${SR_ATTR_P2}" != "VALUE" ]; then
  echo "FAIL: after update, SchemaRegistryConfig URI='${SR_URI_P2}' attributes='${SR_ATTR_P2}' — the added schema registry did not reach AWS (issue #3851)" >&2
  esm_json >&2
  exit 1
fi
echo "    OK: the added schema registry reached AWS"

# The LoggingConfig this phase ADDED, the baseline Phase 2c removes (#1160).
LOG_P2="$(esm_json | jq -r '.LoggingConfig.SystemLogLevel // ""')"
if [ "${LOG_P2}" != "WARN" ]; then
  echo "FAIL: after update, LoggingConfig.SystemLogLevel='${LOG_P2}', expected 'WARN'" >&2
  esm_json >&2
  exit 1
fi
echo "    OK: the added LoggingConfig reached AWS"

# The Kafka error-handling numerics this phase ADDED, the baseline Phase 2b
# removes (#1160).
RETRY_P2="$(esm_json | jq -r '"\(.MaximumRetryAttempts) \(.MaximumRecordAgeInSeconds)"')"
if [ "${RETRY_P2}" != "3 3600" ]; then
  echo "FAIL: after update, MaximumRetryAttempts / MaximumRecordAgeInSeconds read '${RETRY_P2}', expected '3 3600'" >&2
  exit 1
fi
echo "    OK: the added MaximumRetryAttempts / MaximumRecordAgeInSeconds reached AWS"

# The Bisect this phase turned on, the baseline Phase 2c- / 2c remove (#7727).
BISECT_P2="$(esm_json | jq -r '.BisectBatchOnFunctionError')"
if [ "${BISECT_P2}" != "true" ]; then
  echo "FAIL: after update, BisectBatchOnFunctionError read '${BISECT_P2}', expected 'true' (go-to-k/cdkd#7727 baseline)" >&2
  exit 1
fi
echo "    OK: BisectBatchOnFunctionError true reached AWS"

# Belt-and-braces only, for the reason Phase 1.5 gives: the baseline is the
# readback captured by this same deploy. The AWS assertions above are the proof.
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || DRIFT_RC=$?
if [ "${DRIFT_RC}" = "1" ]; then
  echo "FAIL: cdkd drift reported drift right after the schema-registry update" >&2
  exit 1
elif [ "${DRIFT_RC}" != "0" ]; then
  echo "FAIL: cdkd drift errored (exit ${DRIFT_RC}) — result undetermined" >&2
  exit 1
fi
echo "    OK: no drift after the update"

# --- Phase 2b: remove the schema registry -------------------------------
echo "==> Phase 2b: re-deploy with CDKD_TEST_REMOVAL=true (the schema registry leaves the template)"
wait_settled || { echo "FAIL: waiting for ESM ${UUID_P1} to settle failed" >&2; exit 1; }
REMOVAL_LOG="$(mktemp)"
REMOVAL_RC=0
env -u CDKD_TEST_ESM_DEFAULTS -u CDKD_TEST_ESM_TOPIC -u CDKD_TEST_ESM_MODE CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${REMOVAL_LOG}" 2>&1 || REMOVAL_RC=$?
cat "${REMOVAL_LOG}"
if [ "${REMOVAL_RC}" != "0" ]; then
  echo "FAIL: the Phase 2b deploy failed (exit ${REMOVAL_RC})" >&2
  rm -f "${REMOVAL_LOG}"
  exit 1
fi
# Issue #1160, third CloudFormation A/B: on a provisioned-mode Kafka mapping a
# removed MaximumRetryAttempts / MaximumRecordAgeInSeconds is kept (CFn sent
# neither). cdkd keeps them too, and names them as kept the way CFn keeps them.
# The sentinel is the pre-fix line, which called CFn's answer unmeasured.
RETRY_KEPT_LINE='properties MaximumRetryAttempts, MaximumRecordAgeInSeconds were removed from the template; the Kafka mapping keeps its current values, as CloudFormation keeps them.'
if awk 'index($0, "since what CloudFormation resets there is not measured") && index($0, "MaximumRetryAttempts") { found = 1 } END { exit !found }' "${REMOVAL_LOG}"; then
  echo "FAIL: cdkd still calls CloudFormation's answer for the removed Kafka retry settings unmeasured (issue #1160)" >&2
  rm -f "${REMOVAL_LOG}"
  exit 1
fi
if ! grep -qF "${RETRY_KEPT_LINE}" "${REMOVAL_LOG}"; then
  echo "FAIL: the Phase 2b deploy did not name the kept MaximumRetryAttempts / MaximumRecordAgeInSeconds (issue #1160)" >&2
  rm -f "${REMOVAL_LOG}"
  exit 1
fi
rm -f "${REMOVAL_LOG}"
RETRY_P3="$(esm_json | jq -r '"\(.MaximumRetryAttempts) \(.MaximumRecordAgeInSeconds)"')"
if [ "${RETRY_P3}" != "3 3600" ]; then
  echo "FAIL: after removing them from the template, MaximumRetryAttempts / MaximumRecordAgeInSeconds read '${RETRY_P3}'; CloudFormation keeps '3 3600' (issue #1160)" >&2
  exit 1
fi
echo "    OK: the removed MaximumRetryAttempts / MaximumRecordAgeInSeconds were kept and named, as CloudFormation keeps them"
wait_settled || { echo "FAIL: waiting for ESM ${UUID_P1} to settle failed" >&2; exit 1; }
if [ "$(esm_uuid)" != "${UUID_P1}" ]; then
  echo "FAIL: ESM was REPLACED on the schema-registry removal, expected an in-place update" >&2
  exit 1
fi
SR_P3="$(esm_json | jq -c '.SelfManagedKafkaEventSourceConfig.SchemaRegistryConfig // "ABSENT"')"
MIN_POLLERS_P3="$(esm_json | jq -r '.ProvisionedPollerConfig.MinimumPollers // ""')"
BATCH_P3="$(esm_json | jq -r '.BatchSize')"
if [ "${SR_P3}" != '"ABSENT"' ]; then
  echo "FAIL: after removing it from the template, AWS still holds SchemaRegistryConfig=${SR_P3} (issue #3851)" >&2
  exit 1
fi
LOG_P3="$(esm_json | jq -r '.LoggingConfig.SystemLogLevel // ""')"
if [ "${MIN_POLLERS_P3}" != "1" ] || [ "${BATCH_P3}" != "20" ] || [ "${LOG_P3}" != "WARN" ]; then
  echo "FAIL: the retained siblings changed on the removal (MinimumPollers='${MIN_POLLERS_P3}', BatchSize='${BATCH_P3}', SystemLogLevel='${LOG_P3}')" >&2
  exit 1
fi
echo "    OK: the schema registry was removed; provisioned mode, batchSize 20 and the LoggingConfig stayed"

# --- Phase 2c-: Bisect removed while leaving provisioned mode (go-to-k/cdkd#7727)
# CloudFormation A/B: it sent `ProvisionedPollerConfig: {}` and no Bisect, and
# Lambda refused ("BisectBatchOnFunctionError is only available for
# provisioned mode"), failing the update. cdkd used to warn that the value was
# kept and then hit the same refusal. It must now refuse before any call,
# naming the declared-false remedy Phase 2c deploys.
echo "==> Phase 2c-: re-deploy with CDKD_TEST_ESM_DEFAULTS=true CDKD_TEST_ESM_BISECT_7727=drop (must be refused)"
BISECT_LOG="$(mktemp)"
BISECT_RC=0
env -u CDKD_TEST_ESM_TOPIC -u CDKD_TEST_ESM_MODE CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ESM_DEFAULTS=true CDKD_TEST_ESM_BISECT_7727=drop \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${BISECT_LOG}" 2>&1 || BISECT_RC=$?
if [ "${BISECT_RC}" = "0" ]; then
  echo "FAIL: removing Bisect while leaving provisioned mode deployed (exit 0); CloudFormation fails it (go-to-k/cdkd#7727)" >&2
  tail -n 40 "${BISECT_LOG}" >&2
  rm -f "${BISECT_LOG}"
  exit 1
fi
if ! grep -qF 'BisectBatchOnFunctionError: true cannot be removed in the same update that leaves provisioned mode' "${BISECT_LOG}" \
  || ! grep -qF 'Declare BisectBatchOnFunctionError: false in this update instead' "${BISECT_LOG}"; then
  # The remedy names only Bisect here: this template already declares
  # MaximumRetryAttempts / MaximumRecordAgeInSeconds -1 (the #7301 shape), and
  # Phase 2c deploys exactly that remedy.
  echo "FAIL: the Phase 2c- deploy failed (exit ${BISECT_RC}) without cdkd's refusal naming the remedy (go-to-k/cdkd#7727)" >&2
  tail -n 40 "${BISECT_LOG}" >&2
  rm -f "${BISECT_LOG}"
  exit 1
fi
rm -f "${BISECT_LOG}"
wait_settled || { echo "FAIL: waiting for ESM ${UUID_P1} to settle failed" >&2; exit 1; }
BISECT_P3B="$(esm_json | jq -r '"\(.BisectBatchOnFunctionError) \(.ProvisionedPollerConfig.MinimumPollers // "")"')"
if [ "$(esm_uuid)" != "${UUID_P1}" ] || [ "${BISECT_P3B}" != "true 1" ]; then
  echo "FAIL: after the refused Bisect removal, AWS holds Bisect / MinimumPollers '${BISECT_P3B}', expected 'true 1' on ESM ${UUID_P1}" >&2
  exit 1
fi
echo "    OK: the Bisect removal was refused naming the remedy; AWS kept provisioned mode and Bisect"

# --- Phase 2c: remove batchSize, the poller config and the LoggingConfig -----
# The mapping still holds the MaximumRetryAttempts / MaximumRecordAgeInSeconds
# Phase 2b kept. AWS accepted clearing the poller config with `{}` while they
# were set when #1160 probed it, but by 2026-11-30 it refused that
# ("MaximumRetryAttempts is only available for provisioned mode"), for a
# CloudFormation stack too (#7301). So this phase declares both as -1, the shape
# both accept, and asserts AWS reads them back as -1.
echo "==> Phase 2c: re-deploy with CDKD_TEST_ESM_DEFAULTS=true (batchSize, poller config and LoggingConfig leave the template)"
env -u CDKD_TEST_ESM_TOPIC -u CDKD_TEST_ESM_MODE CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ESM_DEFAULTS=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled || { echo "FAIL: waiting for ESM ${UUID_P1} to settle failed" >&2; exit 1; }
if [ "$(esm_uuid)" != "${UUID_P1}" ]; then
  echo "FAIL: ESM was REPLACED on the Phase 2c removal, expected an in-place update" >&2
  exit 1
fi
ESM_P4="$(esm_json)"
BATCH_P4="$(printf '%s' "${ESM_P4}" | jq -r '.BatchSize')"
PPC_P4="$(printf '%s' "${ESM_P4}" | jq -c '.ProvisionedPollerConfig // "ABSENT"')"
LOG_P4="$(printf '%s' "${ESM_P4}" | jq -c '.LoggingConfig // "ABSENT"')"
if [ "${BATCH_P4}" != "100" ] || [ "${PPC_P4}" != '"ABSENT"' ] || [ "${LOG_P4}" != '"ABSENT"' ]; then
  echo "FAIL: after removing them from the template, AWS holds BatchSize='${BATCH_P4}' ProvisionedPollerConfig=${PPC_P4} LoggingConfig=${LOG_P4}; CloudFormation resets them to 100 / absent / absent (issue #1160)" >&2
  exit 1
fi
RETRY_P4="$(printf '%s' "${ESM_P4}" | jq -r '"\(.MaximumRetryAttempts) \(.MaximumRecordAgeInSeconds)"')"
if [ "${RETRY_P4}" != "-1 -1" ]; then
  echo "FAIL: after declaring them -1 while leaving provisioned mode, MaximumRetryAttempts / MaximumRecordAgeInSeconds read '${RETRY_P4}', expected '-1 -1' (issue #7301)" >&2
  exit 1
fi
BISECT_P4="$(printf '%s' "${ESM_P4}" | jq -r '.BisectBatchOnFunctionError')"
if [ "${BISECT_P4}" != "false" ]; then
  echo "FAIL: after declaring BisectBatchOnFunctionError false while leaving provisioned mode, it reads '${BISECT_P4}' (go-to-k/cdkd#7727)" >&2
  exit 1
fi
echo "    OK: BatchSize reset to 100; the poller config and the LoggingConfig were cleared; the retry settings read -1 / -1; Bisect reads false"

# --- Phase 2d: a Topics change is refused (issue #5356) ----------------------
# UpdateEventSourceMapping takes no Topics and CloudFormation refuses the change
# ("Parameter 'Topics' can not be updated"). Before the fix cdkd reported
# success, recorded the new topic and left AWS on the old one.
echo "==> Phase 2d: re-deploy with CDKD_TEST_ESM_TOPIC=true (the topic changes; the deploy must be refused)"
TOPIC_LOG="$(mktemp)"
TOPIC_RC=0
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ESM_DEFAULTS=true CDKD_TEST_ESM_TOPIC=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${TOPIC_LOG}" 2>&1 || TOPIC_RC=$?
if [ "${TOPIC_RC}" = "0" ]; then
  echo "FAIL: the Topics change deployed (exit 0); it must be refused, as CloudFormation refuses it (issue #5356)" >&2
  tail -n 40 "${TOPIC_LOG}" >&2
  rm -f "${TOPIC_LOG}"
  exit 1
fi
if ! grep -qF 'Topics cannot be changed on an existing event source mapping' "${TOPIC_LOG}"; then
  echo "FAIL: the Topics deploy failed (exit ${TOPIC_RC}) without the Topics refusal (issue #5356)" >&2
  tail -n 40 "${TOPIC_LOG}" >&2
  rm -f "${TOPIC_LOG}"
  exit 1
fi
rm -f "${TOPIC_LOG}"
if [ "$(esm_uuid)" != "${UUID_P1}" ]; then
  echo "FAIL: the refused Topics change replaced the ESM" >&2
  exit 1
fi
TOPICS_P5="$(esm_json | jq -r '(.Topics // []) | join(",")')"
if [ "${TOPICS_P5}" != "cdkd-integ-topic" ]; then
  echo "FAIL: after the refused Topics change, AWS holds Topics='${TOPICS_P5}', expected 'cdkd-integ-topic'" >&2
  exit 1
fi
echo "    OK: the Topics change was refused and the mapping kept its topic"

deploy_mode() { # usage: deploy_mode <CDKD_TEST_ESM_MODE> [deploy flags...]
  local mode="$1"; shift
  env -u CDKD_TEST_ESM_TOPIC CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ESM_DEFAULTS=true \
    CDKD_TEST_ESM_MODE="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

# go-to-k/cdkd#7910 (CloudFormation A/B): removing ConsumptionMode from a block
# the template still declares is no change. CloudFormation completes the update
# and the mapping keeps Queue under the same UUID; cdkd refused it as a change.
echo "==> Phase 2e0: re-deploy with CDKD_TEST_ESM_MODE=removed (the mode leaves the block; kept, as CloudFormation keeps it)"
KEEP_LOG="$(mktemp)"
KEEP_RC=0
deploy_mode removed >"${KEEP_LOG}" 2>&1 || KEEP_RC=$?
if [ "${KEEP_RC}" != "0" ]; then
  echo "FAIL: removing ConsumptionMode failed (exit ${KEEP_RC}); CloudFormation keeps the mode and succeeds (issue #7910)" >&2
  tail -n 40 "${KEEP_LOG}" >&2
  rm -f "${KEEP_LOG}"
  exit 1
fi
if ! grep -qF 'SelfManagedKafkaEventSourceConfig.ConsumptionMode was removed from the template; the mapping keeps Queue, as CloudFormation keeps it' "${KEEP_LOG}"; then
  echo "FAIL: the deploy did not name the kept ConsumptionMode (issue #7910)" >&2
  tail -n 40 "${KEEP_LOG}" >&2
  rm -f "${KEEP_LOG}"
  exit 1
fi
rm -f "${KEEP_LOG}"
wait_settled "${QUEUE_UUID_P1}" || { echo "FAIL: waiting for ESM ${QUEUE_UUID_P1} to settle failed" >&2; exit 1; }
if [ "$(queue_esm_uuid)" != "${QUEUE_UUID_P1}" ] || [ "$(queue_esm_mode "${QUEUE_UUID_P1}")" != "Queue" ]; then
  echo "FAIL: after the ConsumptionMode removal the mapping is '$(queue_esm_uuid)' in mode '$(queue_esm_mode "${QUEUE_UUID_P1}")', expected ${QUEUE_UUID_P1} in Queue (issue #7910)" >&2
  exit 1
fi
echo "    OK: the ConsumptionMode removal deployed and the mapping kept Queue"
# The kept Queue is absent from the record but present in the readback: no
# phantom drift may follow (#7910).
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || DRIFT_RC=$?
if [ "${DRIFT_RC}" = "1" ]; then
  echo "FAIL: cdkd drift reported drift right after the kept ConsumptionMode removal (issue #7910)" >&2
  exit 1
elif [ "${DRIFT_RC}" != "0" ]; then
  echo "FAIL: cdkd drift errored (exit ${DRIFT_RC}) — result undetermined" >&2
  exit 1
fi
echo "    OK: no drift after the kept removal"

# UpdateEventSourceMapping refuses a ConsumptionMode change (measured 2026-11-01),
# and the schema does not mark it create-only, so no replacement happens either.
# After Phase 2e0 the state record names no mode, so the refusal reads the live
# Queue (go-to-k/cdkd#7910) instead of assuming the default Stream.
echo "==> Phase 2e: re-deploy with CDKD_TEST_ESM_MODE=stream (the mode changes; the deploy must be refused)"
MODE_LOG="$(mktemp)"
MODE_RC=0
env -u CDKD_TEST_ESM_TOPIC CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ESM_DEFAULTS=true CDKD_TEST_ESM_MODE=stream \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${MODE_LOG}" 2>&1 || MODE_RC=$?
if [ "${MODE_RC}" = "0" ]; then
  echo "FAIL: the ConsumptionMode change deployed (exit 0); it must be refused (issue #3850)" >&2
  tail -n 40 "${MODE_LOG}" >&2
  rm -f "${MODE_LOG}"
  exit 1
fi
if ! grep -qF 'ConsumptionMode cannot be changed on an existing event source mapping' "${MODE_LOG}"; then
  echo "FAIL: the ConsumptionMode deploy failed (exit ${MODE_RC}) without the refusal (issue #3850)" >&2
  tail -n 40 "${MODE_LOG}" >&2
  rm -f "${MODE_LOG}"
  exit 1
fi
rm -f "${MODE_LOG}"
if [ "$(queue_esm_uuid)" != "${QUEUE_UUID_P1}" ]; then
  echo "FAIL: the refused ConsumptionMode change replaced the mapping (issue #3850)" >&2
  exit 1
fi
MODE_P5="$(queue_esm_mode "${QUEUE_UUID_P1}")"
if [ "${MODE_P5}" != "Queue" ]; then
  echo "FAIL: after the refused change, AWS holds ConsumptionMode='${MODE_P5}', expected 'Queue'" >&2
  exit 1
fi
echo "    OK: the ConsumptionMode change was refused and the mapping kept its mode"

# go-to-k/cdkd#7910: declaring the kept Queue again is no change, though the
# record (from Phase 2e0) names no mode.
echo "==> Phase 2e1: re-deploy with CDKD_TEST_ESM_MODE=queue (the kept mode declared again; no change)"
REDECLARE_LOG="$(mktemp)"
REDECLARE_RC=0
deploy_mode queue >"${REDECLARE_LOG}" 2>&1 || REDECLARE_RC=$?
if [ "${REDECLARE_RC}" != "0" ] || grep -qF 'ConsumptionMode cannot be changed' "${REDECLARE_LOG}"; then
  echo "FAIL: declaring the live Queue again failed or was refused (exit ${REDECLARE_RC}, issue #7910)" >&2
  tail -n 40 "${REDECLARE_LOG}" >&2
  rm -f "${REDECLARE_LOG}"
  exit 1
fi
rm -f "${REDECLARE_LOG}"
if [ "$(queue_esm_uuid)" != "${QUEUE_UUID_P1}" ] || [ "$(queue_esm_mode "${QUEUE_UUID_P1}")" != "Queue" ]; then
  echo "FAIL: declaring Queue again changed the mapping (issue #7910)" >&2
  exit 1
fi
echo "    OK: the kept Queue declared again deployed in place"

# A real move off Queue adds a StartingPosition, which is create-only, so cdkd
# replaces create-first. Lambda keys a mapping on function, topic and brokers, so
# the new one collides with the old, and nothing may be deleted.
echo "==> Phase 2f: Queue -> Stream with a StartingPosition collides and keeps the mapping"
COLLIDE_LOG="$(mktemp)"
COLLIDE_RC=0
deploy_mode stream-sp >"${COLLIDE_LOG}" 2>&1 || COLLIDE_RC=$?
if [ "${COLLIDE_RC}" = "0" ] || ! grep -qF 'the create-first attempt collided' "${COLLIDE_LOG}"; then
  echo "FAIL: expected the create-first collision, got exit ${COLLIDE_RC} (issue #3850)" >&2
  tail -n 40 "${COLLIDE_LOG}" >&2
  rm -f "${COLLIDE_LOG}"
  exit 1
fi
rm -f "${COLLIDE_LOG}"
if [ "$(queue_esm_uuid)" != "${QUEUE_UUID_P1}" ] || [ "$(queue_esm_mode "${QUEUE_UUID_P1}")" != "Queue" ]; then
  echo "FAIL: the collided replacement changed the Queue mapping (issue #3850)" >&2
  exit 1
fi
echo "    OK: the collision left the Queue mapping in place"

# The refusal's own advice: a mode change alone, opted into a delete + create.
echo "==> Phase 2g: Queue -> Stream with --replace recreates the mapping"
deploy_mode stream --replace
QUEUE_UUID_LAST="$(queue_esm_uuid)"
if [ -z "${QUEUE_UUID_LAST}" ] || [ "${QUEUE_UUID_LAST}" = "None" ] || [ "${QUEUE_UUID_LAST}" = "${QUEUE_UUID_P1}" ]; then
  echo "FAIL: expected a new mapping replacing ${QUEUE_UUID_P1}, found '${QUEUE_UUID_LAST}' (issue #3850)" >&2
  exit 1
fi
wait_settled "${QUEUE_UUID_LAST}" || { echo "FAIL: waiting for ESM ${QUEUE_UUID_LAST} to settle failed" >&2; exit 1; }
MODE_P7="$(queue_esm_mode "${QUEUE_UUID_LAST}")"
if [ "${MODE_P7}" != "Stream" ]; then
  echo "FAIL: mapping ${QUEUE_UUID_LAST} holds ConsumptionMode='${MODE_P7}', expected 'Stream' (issue #3850)" >&2
  exit 1
fi
echo "    OK: --replace recreated the mapping in Stream mode"

# --- Phase 2h / 2i: issue #7538 (CloudFormation A/B) ------------------------
ACCESS_UUID="$(access_esm_uuid)"
if [ -z "${ACCESS_UUID}" ] || [ "${ACCESS_UUID}" = "None" ]; then
  echo "FAIL: the issue #7538 mapping (topic cdkd-integ-access-topic) is missing" >&2
  exit 1
fi
access_json() { aws lambda get-event-source-mapping --uuid "${ACCESS_UUID}" --region "${REGION}" --output json; }
ACCESS_SAC_P1="$(access_json | jq -r '[.SourceAccessConfigurations[]? | .Type] | join(",")')"
ACCESS_CG_P1="$(access_json | jq -r '.SelfManagedKafkaEventSourceConfig.ConsumerGroupId // ""')"
if [ "${ACCESS_SAC_P1}" != "SASL_SCRAM_512_AUTH" ] || [ "${ACCESS_CG_P1}" != "cdkd-7538-group" ]; then
  echo "FAIL: the issue #7538 mapping holds SourceAccessConfigurations='${ACCESS_SAC_P1}' ConsumerGroupId='${ACCESS_CG_P1}' before the removals" >&2
  exit 1
fi

echo "==> Phase 2h: re-deploy with CDKD_TEST_ESM_SAC_7538=true (SourceAccessConfigurations leave the template; kept, as CloudFormation keeps them)"
SAC_LOG="$(mktemp)"
SAC_RC=0
CDKD_TEST_ESM_SAC_7538=true deploy_mode stream >"${SAC_LOG}" 2>&1 || SAC_RC=$?
if [ "${SAC_RC}" != "0" ]; then
  echo "FAIL: removing SourceAccessConfigurations failed (exit ${SAC_RC}); CloudFormation keeps the list and succeeds (issue #7538)" >&2
  tail -n 40 "${SAC_LOG}" >&2
  rm -f "${SAC_LOG}"
  exit 1
fi
if ! grep -qF 'SourceAccessConfigurations was removed from the template; the mapping keeps its current access configuration, as CloudFormation keeps it' "${SAC_LOG}"; then
  echo "FAIL: the deploy did not name the kept SourceAccessConfigurations (issue #7538)" >&2
  tail -n 40 "${SAC_LOG}" >&2
  rm -f "${SAC_LOG}"
  exit 1
fi
rm -f "${SAC_LOG}"
wait_settled "${ACCESS_UUID}" || { echo "FAIL: waiting for ESM ${ACCESS_UUID} to settle failed" >&2; exit 1; }
ACCESS_SAC_P8="$(access_json | jq -r '[.SourceAccessConfigurations[]? | .Type] | join(",")')"
if [ "${ACCESS_SAC_P8}" != "SASL_SCRAM_512_AUTH" ]; then
  echo "FAIL: after the removal AWS holds SourceAccessConfigurations='${ACCESS_SAC_P8}', expected the kept SASL_SCRAM_512_AUTH (issue #7538)" >&2
  exit 1
fi
echo "    OK: the removed SourceAccessConfigurations were kept and named"

echo "==> Phase 2i: re-deploy with CDKD_TEST_ESM_CG_7538=true too (the ConsumerGroupId block leaves the template; the deploy must be refused)"
CG_LOG="$(mktemp)"
CG_RC=0
CDKD_TEST_ESM_SAC_7538=true CDKD_TEST_ESM_CG_7538=true deploy_mode stream >"${CG_LOG}" 2>&1 || CG_RC=$?
if [ "${CG_RC}" = "0" ]; then
  echo "FAIL: removing SelfManagedKafkaEventSourceConfig deployed (exit 0); CloudFormation fails it, so cdkd must refuse it (issue #7538)" >&2
  tail -n 40 "${CG_LOG}" >&2
  rm -f "${CG_LOG}"
  exit 1
fi
if ! grep -qF 'SelfManagedKafkaEventSourceConfig (with its ConsumerGroupId) cannot be removed' "${CG_LOG}"; then
  echo "FAIL: the deploy failed (exit ${CG_RC}) without the ConsumerGroupId refusal (issue #7538)" >&2
  tail -n 40 "${CG_LOG}" >&2
  rm -f "${CG_LOG}"
  exit 1
fi
rm -f "${CG_LOG}"
ACCESS_CG_P9="$(access_json | jq -r '.SelfManagedKafkaEventSourceConfig.ConsumerGroupId // ""')"
if [ "$(access_esm_uuid)" != "${ACCESS_UUID}" ] || [ "${ACCESS_CG_P9}" != "cdkd-7538-group" ]; then
  echo "FAIL: after the refusal the mapping is '$(access_esm_uuid)' with ConsumerGroupId='${ACCESS_CG_P9}', expected ${ACCESS_UUID} with cdkd-7538-group (issue #7538)" >&2
  exit 1
fi
echo "    OK: the ConsumerGroupId block removal was refused and the mapping kept its group"

# --- Phase 3: destroy --------------------------------------------------
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

GONE=""
for _ in $(seq 1 18); do
  if gone_probe aws lambda get-function --function-name "${FN}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: function ${FN} still exists after destroy" >&2; exit 1; }
echo "    OK: function gone"

# DeleteEventSourceMapping is ASYNC: the mapping keeps answering 200 with
# State=Deleting for tens of seconds, so a bare assert_gone races (the same
# trap tests/integration/eventsourcemapping-race/verify.sh documents).
ESM_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws lambda get-event-source-mapping --uuid "${UUID_P1}" --region "${REGION}"; then ESM_GONE=1; break; fi
  sleep 5
done
[ -z "${ESM_GONE}" ] && { echo "FAIL: event source mapping ${UUID_P1} still exists after destroy" >&2; exit 1; }
QUEUE_ESM_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws lambda get-event-source-mapping --uuid "${QUEUE_UUID_LAST}" --region "${REGION}"; then QUEUE_ESM_GONE=1; break; fi
  sleep 5
done
[ -z "${QUEUE_ESM_GONE}" ] && { echo "FAIL: event source mapping ${QUEUE_UUID_LAST} still exists after destroy" >&2; exit 1; }
ACCESS_ESM_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws lambda get-event-source-mapping --uuid "${ACCESS_UUID}" --region "${REGION}"; then ACCESS_ESM_GONE=1; break; fi
  sleep 5
done
[ -z "${ACCESS_ESM_GONE}" ] && { echo "FAIL: event source mapping ${ACCESS_UUID} still exists after destroy" >&2; exit 1; }
echo "    OK: event source mapping gone"

# The Secret is the one resource this fixture adds beyond Lambda, and cleanup()
# force-deletes it on EXIT — so without an explicit assert here a destroy-path
# regression that strands it in a 7-day recovery window would pass green.
# DeleteSecret is eventually consistent the same way DeleteEventSourceMapping
# is: observed 2026-08-09, describe-secret still answered 200 right after a
# clean destroy and returned ResourceNotFoundException ~a minute later. Poll.
SECRET_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET}" --region "${REGION}"; then SECRET_GONE=1; break; fi
  sleep 5
done
[ -z "${SECRET_GONE}" ] && { echo "FAIL: secret ${SECRET} still exists after destroy" >&2; exit 1; }
echo "    OK: secret gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"

# --- Teardown + VERSION sweep, ON THE SUCCESS PATH -------------------------
# head-object only looks at the CURRENT object; the bucket is VERSIONED, so the
# placeholder SASL credentials survive in prior versions without this (issue
# #2096). On the success path, not only in `cleanup`, and asserted rather than
# assumed.
echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "lambda-esm-self-managed-kafka state teardown"

echo ""
echo "==> lambda-esm-self-managed-kafka test passed (issue #1384 closed + clean destroy + zero surviving state versions)"
