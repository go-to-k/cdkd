#!/usr/bin/env bash

set -euo pipefail

# Only a not-found error proves gone. The `aws` first-arg guard stops a shell "command not found"
# from passing as not-found.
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

STACK="CdkdLambdaEsmSelfManagedKafkaExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
FN="${STACK}-fn"
SECRET="${STACK}-kafka-auth"
EXPECTED_BROKERS="b-1.cdkd-integ.example.com:9092 b-2.cdkd-integ.example.com:9092"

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
  aws secretsmanager delete-secret --secret-id "${SECRET}" --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # Noncurrent only: this also runs pre-run and from failure traps, where live state.json may be
    # the only record of resources.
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
queue_esm_uuid() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query "EventSourceMappings[?Topics[0]=='cdkd-integ-queue-topic'] | [0].UUID" --output text
}
access_esm_uuid() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query "EventSourceMappings[?Topics[0]=='cdkd-integ-access-topic'] | [0].UUID" --output text
}
# aws-cli does not model ConsumptionMode and drops it from get-event-source-mapping, so read it
# via Cloud Control.
queue_esm_mode() { # usage: queue_esm_mode <uuid>
  local raw
  raw="$(aws cloudcontrol get-resource --type-name AWS::Lambda::EventSourceMapping \
    --identifier "$1" --region "${REGION}" --query ResourceDescription.Properties --output text)" || return 1
  printf '%s' "${raw}" | jq -r '.SelfManagedKafkaEventSourceConfig.ConsumptionMode // "ABSENT"'
}
# Sorted because AWS does not preserve broker order; the empty-array fallback keeps `join` from
# failing on null.
esm_brokers() {
  aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query "join(' ', sort((EventSourceMappings[?Topics[0]=='cdkd-integ-topic'] | [0]).SelfManagedEventSource.Endpoints.KAFKA_BOOTSTRAP_SERVERS || \`[]\`))" \
    --output text
}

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

MBW_P1="$(aws lambda get-event-source-mapping --uuid "${UUID_P1}" --region "${REGION}" --output json \
  | jq -r '.MaximumBatchingWindowInSeconds // "ABSENT"')"
if [ "${MBW_P1}" != "0" ]; then
  echo "FAIL: AWS holds MaximumBatchingWindowInSeconds='${MBW_P1}', expected the declared 0 (issue #5356)" >&2
  exit 1
fi
echo "    OK: the declared zero batching window reached AWS"
ESM_ARN_P1="$(aws lambda get-event-source-mapping --uuid "${UUID_P1}" --region "${REGION}" \
  --query 'EventSourceMappingArn' --output text)"
NOVALUE_P1="$(aws lambda list-tags --resource "${ESM_ARN_P1}" --region "${REGION}" --output json \
  | jq -r '.Tags["cdkd-5356-novalue"] // "ABSENT"')"
if [ "${NOVALUE_P1}" != "" ]; then
  echo "FAIL: the Value-less tag cdkd-5356-novalue reads '${NOVALUE_P1}', expected an empty value (issue #5356)" >&2
  exit 1
fi
echo "    OK: the Value-less tag was applied with an empty value"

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

# Check state's CFn spelling directly: drift compares two readbacks, so it cannot catch a missing
# read-side inverse.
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

# cdkd drift exits 1 for drift and 2 for a command error.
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

# UpdateEventSourceMapping rejects in-flight mappings and cdkd does not retry that; wait for a
# terminal state.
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

esm_json() { aws lambda get-event-source-mapping --uuid "${UUID_P1}" --region "${REGION}" --output json; }
SR_URI_P2="$(esm_json | jq -r '.SelfManagedKafkaEventSourceConfig.SchemaRegistryConfig.SchemaRegistryURI // ""')"
SR_ATTR_P2="$(esm_json | jq -r '[.SelfManagedKafkaEventSourceConfig.SchemaRegistryConfig.SchemaValidationConfigs[]?.Attribute] | join(",")')"
if [ "${SR_URI_P2}" != "https://schema-registry.cdkd-integ.example.com" ] || [ "${SR_ATTR_P2}" != "VALUE" ]; then
  echo "FAIL: after update, SchemaRegistryConfig URI='${SR_URI_P2}' attributes='${SR_ATTR_P2}' — the added schema registry did not reach AWS (issue #3851)" >&2
  esm_json >&2
  exit 1
fi
echo "    OK: the added schema registry reached AWS"

LOG_P2="$(esm_json | jq -r '.LoggingConfig.SystemLogLevel // ""')"
if [ "${LOG_P2}" != "WARN" ]; then
  echo "FAIL: after update, LoggingConfig.SystemLogLevel='${LOG_P2}', expected 'WARN'" >&2
  esm_json >&2
  exit 1
fi
echo "    OK: the added LoggingConfig reached AWS"

RETRY_P2="$(esm_json | jq -r '"\(.MaximumRetryAttempts) \(.MaximumRecordAgeInSeconds)"')"
if [ "${RETRY_P2}" != "3 3600" ]; then
  echo "FAIL: after update, MaximumRetryAttempts / MaximumRecordAgeInSeconds read '${RETRY_P2}', expected '3 3600'" >&2
  exit 1
fi
echo "    OK: the added MaximumRetryAttempts / MaximumRecordAgeInSeconds reached AWS"

BISECT_P2="$(esm_json | jq -r '.BisectBatchOnFunctionError')"
if [ "${BISECT_P2}" != "true" ]; then
  echo "FAIL: after update, BisectBatchOnFunctionError read '${BISECT_P2}', expected 'true' (go-to-k/cdkd#7727 baseline)" >&2
  exit 1
fi
echo "    OK: BisectBatchOnFunctionError true reached AWS"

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
# The awk matches the old "not measured" warning on purpose: it must not appear.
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

echo "==> Phase 2c-: re-deploy with CDKD_TEST_ESM_DEFAULTS=true CDKD_TEST_ESM_LEAVE_8006=declared (must be refused)"
LEAVE_LOG="$(mktemp)"
LEAVE_RC=0
env -u CDKD_TEST_ESM_TOPIC -u CDKD_TEST_ESM_MODE CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ESM_DEFAULTS=true CDKD_TEST_ESM_LEAVE_8006=declared \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${LEAVE_LOG}" 2>&1 || LEAVE_RC=$?
if [ "${LEAVE_RC}" = "0" ]; then
  echo "FAIL: leaving provisioned mode with Bisect true / retry 3 declared deployed (exit 0) (go-to-k/cdkd#8006)" >&2
  tail -n 40 "${LEAVE_LOG}" >&2
  rm -f "${LEAVE_LOG}"
  exit 1
fi
if ! grep -qF 'declares BisectBatchOnFunctionError: true, a finite MaximumRetryAttempts, which Lambda accepts in provisioned mode only' "${LEAVE_LOG}" \
  || ! grep -qF 'Declare BisectBatchOnFunctionError: false, MaximumRetryAttempts: -1 (or remove them)' "${LEAVE_LOG}"; then
  echo "FAIL: the Phase 2c- deploy failed (exit ${LEAVE_RC}) without cdkd's refusal naming both members (go-to-k/cdkd#8006)" >&2
  tail -n 40 "${LEAVE_LOG}" >&2
  rm -f "${LEAVE_LOG}"
  exit 1
fi
rm -f "${LEAVE_LOG}"
wait_settled || { echo "FAIL: waiting for ESM ${UUID_P1} to settle failed" >&2; exit 1; }
BISECT_P3B="$(esm_json | jq -r '"\(.BisectBatchOnFunctionError) \(.ProvisionedPollerConfig.MinimumPollers // "")"')"
if [ "$(esm_uuid)" != "${UUID_P1}" ] || [ "${BISECT_P3B}" != "true 1" ]; then
  echo "FAIL: after the refused leave, AWS holds Bisect / MinimumPollers '${BISECT_P3B}', expected 'true 1' on ESM ${UUID_P1}" >&2
  exit 1
fi
echo "    OK: the leave with declared provisioned-only values was refused naming both; AWS kept provisioned mode and Bisect"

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
  echo "FAIL: after leaving provisioned mode with them undeclared, MaximumRetryAttempts / MaximumRecordAgeInSeconds read '${RETRY_P4}', expected the defaults '-1 -1' (go-to-k/cdkd#8006)" >&2
  exit 1
fi
BISECT_P4="$(printf '%s' "${ESM_P4}" | jq -r '.BisectBatchOnFunctionError')"
if [ "${BISECT_P4}" != "false" ]; then
  echo "FAIL: after removing BisectBatchOnFunctionError while leaving provisioned mode, it reads '${BISECT_P4}', expected the default 'false' (go-to-k/cdkd#8006)" >&2
  exit 1
fi
echo "    OK: BatchSize reset to 100; the poller config and the LoggingConfig were cleared; the retry settings read -1 / -1; Bisect reads false"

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

# Must run after 2e0: the record then names no mode, so this refusal has to read the live Queue.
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

echo "==> Phase 2f: Queue -> Stream with a StartingPosition collides and keeps the mapping"
COLLIDE_LOG="$(mktemp)"
COLLIDE_RC=0
deploy_mode stream-sp --force-stateful-recreation >"${COLLIDE_LOG}" 2>&1 || COLLIDE_RC=$?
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

echo "==> Phase 2g: Queue -> Stream with --replace recreates the mapping"
deploy_mode stream --force-stateful-recreation --replace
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

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

GONE=""
for _ in $(seq 1 18); do
  if gone_probe aws lambda get-function --function-name "${FN}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: function ${FN} still exists after destroy" >&2; exit 1; }
echo "    OK: function gone"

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

# Assert before cleanup force-deletes the secret; DeleteSecret is eventually consistent, so poll.
SECRET_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET}" --region "${REGION}"; then SECRET_GONE=1; break; fi
  sleep 5
done
[ -z "${SECRET_GONE}" ] && { echo "FAIL: secret ${SECRET} still exists after destroy" >&2; exit 1; }
echo "    OK: secret gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"

# Sweep state versions on success too: the placeholder SASL credentials survive in prior versions.
echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "lambda-esm-self-managed-kafka state teardown"

echo ""
echo "==> lambda-esm-self-managed-kafka test passed (issue #1384 closed + clean destroy + zero surviving state versions)"
