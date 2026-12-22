#!/usr/bin/env bash

set -euo pipefail

# gone_probe FAILs on errors other than not-found; the `aws` guard stops "command not found"
# passing as gone.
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

STACK="CdkdDynamodbOndemandExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TABLE_NAME="cdkd-ondemand-test-table"
STREAM_NAME="cdkd-ondemand-test-stream"
EXPECTED_READ=10
EXPECTED_WRITE=5
EXPECTED_CI_MODE="ACCESSED_AND_THROTTLED_KEYS"
PROV_TABLE_NAME="cdkd-ondemand-test-provisioned-table"
BILLING_REMOVAL_TABLE="cdkd-ondemand-test-billing-removal-table"
PROV_INITIAL_READ=5
PROV_INITIAL_WRITE=5
PROV_UPDATED_READ=20
PROV_UPDATED_WRITE=10
GSI_CEILING_TABLE="cdkd-ondemand-test-gsi-ceiling-table"
GSI_CEILING_INDEX="gsi-ceiling"
GSI_CEILING_INITIAL_READ=20
GSI_CEILING_UPDATED_READ=40
GSI_CEILING_WRITE=15
TABLE_CEILING_READ=30
# Ceiling values differ from every other table's, so an assertion cannot match the wrong resource.
CEILING_REMOVAL_TABLE="cdkd-ondemand-test-ceiling-removal-table"
CEILING_REMOVAL_INDEX="gsi-ceiling-removal"
CEILING_REMOVAL_TABLE_READ=61
CEILING_REMOVAL_TABLE_WRITE=57
CEILING_REMOVAL_GSI_READ=43
CEILING_REMOVAL_GSI_WRITE=39
PITR_PERIOD=7
PITR_REFUSED_TABLE="cdkd-ondemand-test-pitr-refused-table"
CEILING_REFUSED_TABLE="cdkd-ondemand-test-ceiling-refused-table"
SSE_REMOVAL_TABLE="cdkd-ondemand-test-sse-removal-table"
SSE_REMOVAL_LOGICAL_ID="SseRemovalTable"
SSE_KEY_ALIAS="alias/${STACK}-sse-removal"
SSE_KEY_TAG="cdkd-integ-sse-removal"
KINESIS_REMOVAL_TABLE="cdkd-ondemand-test-kinesis-removal-table"
KINESIS_REMOVAL_LOGICAL_ID="KinesisRemovalTable"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws dynamodb delete-table --table-name "${TABLE_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb delete-table --table-name "${PROV_TABLE_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb delete-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb delete-table --table-name "${GSI_CEILING_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb delete-table --table-name "${CEILING_REMOVAL_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb delete-table --table-name "${PITR_REFUSED_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb delete-table --table-name "${CEILING_REFUSED_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb delete-table --table-name "${SSE_REMOVAL_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb delete-table --table-name "${KINESIS_REMOVAL_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws kinesis delete-stream --stream-name "${STREAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  # Delete the alias first so a re-run can recreate it; the tag lookup finds a key whose alias is
  # gone.
  local sse_key k
  sse_key=$(aws kms describe-key --key-id "${SSE_KEY_ALIAS}" --region "${REGION}" \
    --query 'KeyMetadata.KeyId' --output text 2>/dev/null)
  if [ -n "${sse_key}" ] && [ "${sse_key}" != "None" ]; then
    aws kms delete-alias --alias-name "${SSE_KEY_ALIAS}" --region "${REGION}" >/dev/null 2>&1
  fi
  for k in ${sse_key} $(aws resourcegroupstaggingapi get-resources --region "${REGION}" \
    --resource-type-filters kms --tag-filters "Key=${SSE_KEY_TAG},Values=${STACK}" \
    --query 'ResourceTagMappingList[].ResourceARN' --output text 2>/dev/null); do
    [ "${k}" = "None" ] && continue
    if [ "$(aws kms describe-key --key-id "${k}" --region "${REGION}" \
      --query 'KeyMetadata.KeyState' --output text 2>/dev/null)" = "Enabled" ]; then
      aws kms schedule-key-deletion --key-id "${k}" --pending-window-in-days 7 \
        --region "${REGION}" >/dev/null 2>&1 ||
        echo "WARN: cleanup could not schedule deletion of KMS key ${k}" >&2
    fi
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::DynamoDB::Table") | .value.provisionedBy] | first // "sdk"')
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: AWS::DynamoDB::Table routed via '${PROVISIONED_BY}', expected 'sdk' (SDK-unwired routing flip — backfill is on the wrong path)" >&2
  exit 1
fi
echo "    OK: AWS::DynamoDB::Table routed via SDK provider (provisionedBy=sdk)"

TABLE=$(aws dynamodb describe-table \
  --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table' --output json 2>/dev/null)
TABLE_ARN=$(echo "${TABLE}" | jq -r '.TableArn')
EXPECTED_STREAM_ARN=$(aws kinesis describe-stream \
  --stream-name "${STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescription.StreamARN' --output text 2>/dev/null)

ODT=$(echo "${TABLE}" | jq -r '.OnDemandThroughput')
ACTUAL_READ=$(echo "${ODT}" | jq -r 'if has("MaxReadRequestUnits") then .MaxReadRequestUnits | tostring else "null" end')
ACTUAL_WRITE=$(echo "${ODT}" | jq -r 'if has("MaxWriteRequestUnits") then .MaxWriteRequestUnits | tostring else "null" end')

if [ "${ACTUAL_READ}" != "${EXPECTED_READ}" ]; then
  echo "FAIL: Table.OnDemandThroughput.MaxReadRequestUnits is '${ACTUAL_READ}', expected '${EXPECTED_READ}' (silent-drop NOT closed)" >&2
  echo "${ODT}" | jq .
  exit 1
fi
echo "    OK: Table.OnDemandThroughput.MaxReadRequestUnits == ${EXPECTED_READ} on AWS"

if [ "${ACTUAL_WRITE}" != "${EXPECTED_WRITE}" ]; then
  echo "FAIL: Table.OnDemandThroughput.MaxWriteRequestUnits is '${ACTUAL_WRITE}', expected '${EXPECTED_WRITE}' (silent-drop NOT closed)" >&2
  echo "${ODT}" | jq .
  exit 1
fi
echo "    OK: Table.OnDemandThroughput.MaxWriteRequestUnits == ${EXPECTED_WRITE} on AWS (silent-drop CLOSED by #609)"

POLICY=$(aws dynamodb get-resource-policy \
  --resource-arn "${TABLE_ARN}" --region "${REGION}" \
  --query 'Policy' --output text)
if [ -z "${POLICY}" ] || [ "${POLICY}" = "None" ]; then
  echo "FAIL: no ResourcePolicy attached to ${TABLE_NAME} (silent-drop NOT closed)" >&2
  exit 1
fi
HAS_GETITEM=$(echo "${POLICY}" | jq -r '
  [.Statement[]?.Action] | flatten | map(select(. == "dynamodb:GetItem")) | length > 0
')
if [ "${HAS_GETITEM}" != "true" ]; then
  echo "FAIL: ResourcePolicy does not contain the templated dynamodb:GetItem action" >&2
  echo "${POLICY}" | jq .
  exit 1
fi
echo "    OK: ResourcePolicy with dynamodb:GetItem reached AWS (silent-drop CLOSED by #609)"

KDS=$(aws dynamodb describe-kinesis-streaming-destination \
  --table-name "${TABLE_NAME}" --region "${REGION}" --output json 2>/dev/null)
ACTUAL_STREAM_ARN=$(echo "${KDS}" | jq -r '
  [.KinesisDataStreamDestinations[]? | select(.DestinationStatus == "ACTIVE" or .DestinationStatus == "ENABLING")][0]
  | if has("StreamArn") then .StreamArn else "null" end
')
if [ "${ACTUAL_STREAM_ARN}" = "null" ] || [ -z "${ACTUAL_STREAM_ARN}" ]; then
  echo "FAIL: no ACTIVE/ENABLING Kinesis streaming destination on ${TABLE_NAME} (silent-drop NOT closed)" >&2
  echo "${KDS}" | jq .
  exit 1
fi
if [ "${ACTUAL_STREAM_ARN}" != "${EXPECTED_STREAM_ARN}" ]; then
  echo "FAIL: Kinesis destination StreamArn is '${ACTUAL_STREAM_ARN}', expected '${EXPECTED_STREAM_ARN}'" >&2
  exit 1
fi
echo "    OK: KinesisStreamSpecification.StreamArn reached AWS (silent-drop CLOSED by #609)"
KDS_STATUS=$(echo "${KDS}" | jq -r --arg arn "${EXPECTED_STREAM_ARN}" '
  [.KinesisDataStreamDestinations[]? | select(.StreamArn == $arn and .DestinationStatus != "DISABLED")][0]
  | .DestinationStatus // "absent"')
if [ "${KDS_STATUS}" != "ACTIVE" ]; then
  echo "FAIL (issue go-to-k/cdkd#7132): the Kinesis destination reads '${KDS_STATUS}' right after the deploy, expected ACTIVE" >&2
  exit 1
fi
echo "    OK (issue #7132): the Kinesis destination reads ACTIVE right after the deploy"

# Precision must read MILLISECOND first: MICROSECOND is AWS's default, so the later assert could
# pass vacuously.
read_kinesis_precision() {
  aws dynamodb describe-kinesis-streaming-destination \
    --table-name "${TABLE_NAME}" --region "${REGION}" --output json \
    | jq -r --arg arn "${EXPECTED_STREAM_ARN}" '
      [.KinesisDataStreamDestinations[]? | select(.StreamArn == $arn and .DestinationStatus != "DISABLED")][0]
      | "\(.DestinationStatus // "absent") \(.ApproximateCreationDateTimePrecision // "unset")"'
}
KDS_PRECISION_BASE=$(read_kinesis_precision)
case "${KDS_PRECISION_BASE}" in
  "ACTIVE MILLISECOND") ;;
  *)
    echo "FAIL (Phase 1, issue #5385): Kinesis destination reads '${KDS_PRECISION_BASE}', expected MILLISECOND before the precision change" >&2
    exit 1
    ;;
esac
echo "    OK (Phase 1): Kinesis destination precision is MILLISECOND before the change"

CI=$(aws dynamodb describe-contributor-insights \
  --table-name "${TABLE_NAME}" --region "${REGION}" --output json 2>/dev/null)
CI_STATUS=$(echo "${CI}" | jq -r 'if has("ContributorInsightsStatus") then .ContributorInsightsStatus else "null" end')
if [ "${CI_STATUS}" != "ENABLED" ]; then
  echo "FAIL (issue go-to-k/cdkd#7132): ContributorInsightsStatus is '${CI_STATUS}' right after the deploy, expected ENABLED" >&2
  echo "${CI}" | jq .
  exit 1
fi
echo "    OK: ContributorInsightsSpecification.Enabled reached AWS (status=${CI_STATUS}, silent-drop CLOSED by #609)"

CI_MODE=$(echo "${CI}" | jq -r 'if has("ContributorInsightsMode") then .ContributorInsightsMode else "null" end')
if [ "${CI_MODE}" != "${EXPECTED_CI_MODE}" ]; then
  echo "FAIL: ContributorInsightsMode is '${CI_MODE}', expected '${EXPECTED_CI_MODE}'" >&2
  echo "${CI}" | jq .
  exit 1
fi
echo "    OK: ContributorInsightsSpecification.Mode == ${EXPECTED_CI_MODE} on AWS"

read_ci_status() {
  aws dynamodb describe-contributor-insights --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query 'ContributorInsightsStatus' --output text
}
wait_ci_status() { # usage: wait_ci_status <status> <label>
  local now=""
  for _ in $(seq 1 60); do
    now=$(read_ci_status || echo error)
    [ "${now}" = "$1" ] && return 0
    sleep 5
  done
  echo "FAIL (issue go-to-k/cdkd#6778, $2): ${TABLE_NAME} ContributorInsightsStatus reads '${now}' after ~5min, expected $1" >&2
  exit 1
}
ci_drift() { # usage: ci_drift <json out>; prints the drift rc
  local err rc
  err=$(mktemp)
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json >"$1" 2>"${err}"
  rc=$?
  set -e
  cat "${err}" >&2
  rm -f "${err}"
  echo "${rc}"
}
CI_LOGICAL_ID=$(echo "${STATE}" | jq -r --arg p "${TABLE_NAME}" \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::DynamoDB::Table" and .value.physicalId == $p) | .key] | first // ""')
if [ -z "${CI_LOGICAL_ID}" ]; then
  echo "FAIL (issue go-to-k/cdkd#6778): no AWS::DynamoDB::Table record for ${TABLE_NAME} in state" >&2
  exit 1
fi
CI_OBSERVED=$(echo "${STATE}" | jq -c --arg id "${CI_LOGICAL_ID}" \
  '.resources[$id].observedProperties.ContributorInsightsSpecification // "absent"')
CI_OBSERVED_OK=$(echo "${STATE}" | jq -r --arg id "${CI_LOGICAL_ID}" --arg m "${EXPECTED_CI_MODE}" \
  '.resources[$id].observedProperties.ContributorInsightsSpecification == {Enabled: true, Mode: $m}')
if [ "${CI_OBSERVED_OK}" != "true" ]; then
  echo "FAIL (issue go-to-k/cdkd#6778): ${CI_LOGICAL_ID} observedProperties.ContributorInsightsSpecification is ${CI_OBSERVED} (post-deploy status was ${CI_STATUS}), expected {\"Enabled\":true,\"Mode\":\"${EXPECTED_CI_MODE}\"}" >&2
  exit 1
fi
echo "    OK (Phase 1.1): the post-deploy baseline records ContributorInsightsSpecification (post-deploy status ${CI_STATUS})"
wait_ci_status ENABLED "before the out-of-band disable"
aws dynamodb update-contributor-insights --table-name "${TABLE_NAME}" --region "${REGION}" \
  --contributor-insights-action DISABLE >/dev/null
wait_ci_status DISABLED "after the out-of-band disable"
CI_DRIFT_JSON=$(mktemp)
CI_DRIFT_RC=$(ci_drift "${CI_DRIFT_JSON}")
CI_DRIFT_PATHS=$(jq -r --arg id "${CI_LOGICAL_ID}" \
  '[.[].drifted[]? | select(.logicalId == $id) | .changes[]?.path | select(startswith("ContributorInsightsSpecification"))] | join(",")' \
  "${CI_DRIFT_JSON}" 2>/dev/null || echo unparsable)
if [ "${CI_DRIFT_RC}" != "1" ] || [ -z "${CI_DRIFT_PATHS}" ] || [ "${CI_DRIFT_PATHS}" = "unparsable" ]; then
  echo "FAIL (issue go-to-k/cdkd#6778): expected cdkd drift to report ${CI_LOGICAL_ID} ContributorInsightsSpecification drift with exit 1 after the out-of-band disable (rc=${CI_DRIFT_RC} paths='${CI_DRIFT_PATHS}'):" >&2
  cat "${CI_DRIFT_JSON}" >&2
  rm -f "${CI_DRIFT_JSON}"
  exit 1
fi
rm -f "${CI_DRIFT_JSON}"
echo "    OK (Phase 1.1): the out-of-band disable is drift (${CI_DRIFT_PATHS}, rc=1)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --revert --yes
CI_AFTER_REVERT=$(read_ci_status || echo error)
if [ "${CI_AFTER_REVERT}" != "ENABLED" ]; then
  echo "FAIL (issue go-to-k/cdkd#7132): ContributorInsightsStatus reads '${CI_AFTER_REVERT}' right after drift --revert, expected ENABLED" >&2
  exit 1
fi
wait_ci_status ENABLED "after drift --revert"
CI_MODE_AFTER=$(aws dynamodb describe-contributor-insights --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'ContributorInsightsMode' --output text)
if [ "${CI_MODE_AFTER}" != "${EXPECTED_CI_MODE}" ]; then
  echo "FAIL (issue go-to-k/cdkd#6778): ContributorInsightsMode reads '${CI_MODE_AFTER}' after drift --revert, expected ${EXPECTED_CI_MODE}" >&2
  exit 1
fi
CI_DRIFT_JSON=$(mktemp)
CI_DRIFT_RC=$(ci_drift "${CI_DRIFT_JSON}")
CI_CLEAN=$(jq --arg id "${CI_LOGICAL_ID}" \
  '[.[].clean[]? | select(.logicalId == $id)] | length' "${CI_DRIFT_JSON}" 2>/dev/null || echo unparsable)
CI_LEFT=$(jq -r --arg id "${CI_LOGICAL_ID}" \
  '[.[].drifted[]? | select(.logicalId == $id) | .changes[]?.path | select(startswith("ContributorInsightsSpecification"))] | join(",")' \
  "${CI_DRIFT_JSON}" 2>/dev/null || echo unparsable)
if [ "${CI_CLEAN}" != "1" ] || [ -n "${CI_LEFT}" ]; then
  echo "FAIL (issue go-to-k/cdkd#6778): expected ${CI_LOGICAL_ID} CLEAN in cdkd drift after drift --revert (rc=${CI_DRIFT_RC} clean=${CI_CLEAN} insights paths='${CI_LEFT}'):" >&2
  cat "${CI_DRIFT_JSON}" >&2
  rm -f "${CI_DRIFT_JSON}"
  exit 1
fi
rm -f "${CI_DRIFT_JSON}"
echo "    OK (Phase 1.1): drift --revert re-enabled Contributor Insights (${EXPECTED_CI_MODE}) and drift reads clean"

assert_provisioned_capacity() {
  local expected_read="$1" expected_write="$2" phase="$3"
  local pt actual_read actual_write
  # `|| return 1`: errexit is cleared inside $( ).
  pt=$(aws dynamodb describe-table \
    --table-name "${PROV_TABLE_NAME}" --region "${REGION}" \
    --query 'Table.ProvisionedThroughput' --output json) || return 1
  actual_read=$(echo "${pt}" | jq -r 'if has("ReadCapacityUnits") then .ReadCapacityUnits | tostring else "null" end')
  actual_write=$(echo "${pt}" | jq -r 'if has("WriteCapacityUnits") then .WriteCapacityUnits | tostring else "null" end')
  if [ "${actual_read}" != "${expected_read}" ]; then
    echo "FAIL (${phase}): ProvisionedThroughput.ReadCapacityUnits is '${actual_read}', expected '${expected_read}'" >&2
    echo "${pt}" | jq .
    exit 1
  fi
  if [ "${actual_write}" != "${expected_write}" ]; then
    echo "FAIL (${phase}): ProvisionedThroughput.WriteCapacityUnits is '${actual_write}', expected '${expected_write}'" >&2
    echo "${pt}" | jq .
    exit 1
  fi
  echo "    OK (${phase}): ProvisionedThroughput RCU=${expected_read} / WCU=${expected_write} on AWS"
}

assert_provisioned_capacity "${PROV_INITIAL_READ}" "${PROV_INITIAL_WRITE}" "Phase 1"

assert_pitr_period() { # usage: assert_pitr_period <expected> <phase> [issue]
  local expected="$1" phase="$2" issue="${3:-#3255}" status="" period=""
  for _ in $(seq 1 24); do
    status=$(aws dynamodb describe-continuous-backups --table-name "${PROV_TABLE_NAME}" --region "${REGION}" \
      --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.PointInTimeRecoveryStatus' --output text) || return 1
    period=$(aws dynamodb describe-continuous-backups --table-name "${PROV_TABLE_NAME}" --region "${REGION}" \
      --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.RecoveryPeriodInDays' --output text) || return 1
    if [ "${status}" = "ENABLED" ] && [ "${period}" = "${expected}" ]; then
      echo "    OK (${phase}): PITR ENABLED with RecoveryPeriodInDays=${expected} on AWS"
      return 0
    fi
    sleep 5
  done
  echo "FAIL (${phase}, issue ${issue}): PITR is '${status}' with RecoveryPeriodInDays='${period}', expected ENABLED / ${expected}" >&2
  exit 1
}
assert_pitr_period "${PITR_PERIOD}" "Phase 1" \
  || { echo "FAIL (Phase 1, issue #3255): describe-continuous-backups failed for ${PROV_TABLE_NAME}" >&2; exit 1; }

REMOVAL_BASE_MODE="$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.BillingModeSummary.BillingMode' --output text)"
if [ "${REMOVAL_BASE_MODE}" != "PAY_PER_REQUEST" ]; then
  echo "FAIL (issue #1553): baseline table must be PAY_PER_REQUEST before the removal phase, got ${REMOVAL_BASE_MODE}" >&2
  exit 1
fi
REMOVAL_BASE_ID="$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.TableId' --output text)"
echo "    OK (Phase 1): BillingMode is PAY_PER_REQUEST on AWS before the removal"
REMOVAL_BASE_GSI="$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='billing-removal-gsi'].IndexName | [0]" --output text)"
if [ "${REMOVAL_BASE_GSI}" != "billing-removal-gsi" ]; then
  echo "FAIL (issue #1588): the GSI must exist on the baseline table before the flip phase, got '${REMOVAL_BASE_GSI}'" >&2
  exit 1
fi
echo "    OK (Phase 1): the GSI exists before the flip, so the capacity assertion cannot pass vacuously"

REMOVAL_BASE_DROPPED_GSI="$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='billing-removal-dropped-gsi'].IndexName | [0]" --output text)"
if [ "${REMOVAL_BASE_DROPPED_GSI}" != "billing-removal-dropped-gsi" ]; then
  echo "FAIL (issue #1617): the to-be-dropped GSI must exist on the baseline table before the flip phase, got '${REMOVAL_BASE_DROPPED_GSI}'" >&2
  exit 1
fi
echo "    OK (Phase 1): the to-be-dropped GSI exists before the flip"

GSI_CEILING_BASE=$(aws dynamodb describe-table --table-name "${GSI_CEILING_TABLE}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='${GSI_CEILING_INDEX}'].OnDemandThroughput | [0]" --output json)
GSI_CEILING_BASE_READ=$(echo "${GSI_CEILING_BASE}" | jq -r 'if has("MaxReadRequestUnits") then .MaxReadRequestUnits | tostring else "absent" end')
GSI_CEILING_BASE_WRITE=$(echo "${GSI_CEILING_BASE}" | jq -r 'if has("MaxWriteRequestUnits") then .MaxWriteRequestUnits | tostring else "absent" end')
if [ "${GSI_CEILING_BASE_READ}" != "${GSI_CEILING_INITIAL_READ}" ]; then
  echo "FAIL (issue #3287): the GSI's baseline MaxReadRequestUnits is '${GSI_CEILING_BASE_READ}', expected '${GSI_CEILING_INITIAL_READ}' -- the Phase 1.5 assertion would pass vacuously" >&2
  echo "${GSI_CEILING_BASE}" | jq .
  exit 1
fi
if [ "${GSI_CEILING_BASE_WRITE}" != "${GSI_CEILING_WRITE}" ]; then
  echo "FAIL (issue #3287): the GSI's baseline MaxWriteRequestUnits is '${GSI_CEILING_BASE_WRITE}', expected '${GSI_CEILING_WRITE}'" >&2
  echo "${GSI_CEILING_BASE}" | jq .
  exit 1
fi
echo "    OK (Phase 1): the GSI carries ${GSI_CEILING_INITIAL_READ}/${GSI_CEILING_WRITE} before the ceiling edit"

TABLE_CEILING=$(aws dynamodb describe-table --table-name "${GSI_CEILING_TABLE}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput' --output json)
TABLE_CEILING_ACTUAL_READ=$(echo "${TABLE_CEILING}" | jq -r 'if has("MaxReadRequestUnits") then .MaxReadRequestUnits | tostring else "absent" end')
TABLE_CEILING_ACTUAL_WRITE=$(echo "${TABLE_CEILING}" | jq -r 'if has("MaxWriteRequestUnits") then .MaxWriteRequestUnits | tostring else "absent" end')
if [ "${TABLE_CEILING_ACTUAL_READ}" != "${TABLE_CEILING_READ}" ]; then
  echo "FAIL (issue #3286): the table-level read ceiling is '${TABLE_CEILING_ACTUAL_READ}' on AWS, expected '${TABLE_CEILING_READ}'" >&2
  echo "${TABLE_CEILING}" | jq .
  exit 1
fi
if [ "${TABLE_CEILING_ACTUAL_WRITE}" != "absent" ]; then
  echo "FAIL (issue #3286): AWS holds a write ceiling of '${TABLE_CEILING_ACTUAL_WRITE}', but the template declares none" >&2
  echo "${TABLE_CEILING}" | jq .
  exit 1
fi
echo "    OK (Phase 1): the table-level ceiling is ${TABLE_CEILING_READ} read / no write"

ceiling_removal_member() { # usage: ceiling_removal_member <json> <member>
  # `type == "object"` stops has() erroring on a string, number or array, which would poll to a
  # misleading timeout.
  echo "$1" | jq -r --arg m "$2" \
    'if type == "object" and has($m) then .[$m] | tostring else "absent" end'
}
assert_ceiling_removal() { # usage: assert_ceiling_removal <label> <json> <member> <expected>
  local actual
  actual="$(ceiling_removal_member "$2" "$3")"
  if [ "${actual}" != "$4" ]; then
    echo "FAIL (issue go-to-k/cdkd#3373): $1 $3 is '${actual}', expected '$4'" >&2
    echo "$2" | jq .
    exit 1
  fi
}

CEILING_REMOVAL_TABLE_BASE=$(aws dynamodb describe-table --table-name "${CEILING_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput' --output json)
assert_ceiling_removal "the removal table's baseline table-level" "${CEILING_REMOVAL_TABLE_BASE}" \
  MaxReadRequestUnits "${CEILING_REMOVAL_TABLE_READ}"
assert_ceiling_removal "the removal table's baseline table-level" "${CEILING_REMOVAL_TABLE_BASE}" \
  MaxWriteRequestUnits "${CEILING_REMOVAL_TABLE_WRITE}"

CEILING_REMOVAL_GSI_BASE=$(aws dynamodb describe-table --table-name "${CEILING_REMOVAL_TABLE}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='${CEILING_REMOVAL_INDEX}'].OnDemandThroughput | [0]" --output json)
assert_ceiling_removal "the removal table's baseline per-index" "${CEILING_REMOVAL_GSI_BASE}" \
  MaxReadRequestUnits "${CEILING_REMOVAL_GSI_READ}"
assert_ceiling_removal "the removal table's baseline per-index" "${CEILING_REMOVAL_GSI_BASE}" \
  MaxWriteRequestUnits "${CEILING_REMOVAL_GSI_WRITE}"
echo "    OK (Phase 1): both ceiling positions carry ${CEILING_REMOVAL_TABLE_READ}/${CEILING_REMOVAL_TABLE_WRITE} and ${CEILING_REMOVAL_GSI_READ}/${CEILING_REMOVAL_GSI_WRITE} before the removal"

SSE_KEY_ARN=$(aws kms describe-key --key-id "${SSE_KEY_ALIAS}" --region "${REGION}" \
  --query 'KeyMetadata.Arn' --output text)
SSE_BASE=$(aws dynamodb describe-table --table-name "${SSE_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.[SSEDescription.Status, SSEDescription.SSEType, SSEDescription.KMSMasterKeyArn]' \
  --output text)
if [ "${SSE_BASE}" != "$(printf 'ENABLED\tKMS\t%s' "${SSE_KEY_ARN}")" ]; then
  echo "FAIL (issue go-to-k/cdkd#5412): ${SSE_REMOVAL_TABLE} reads '${SSE_BASE}' before the removal, expected ENABLED / KMS / ${SSE_KEY_ARN}" >&2
  exit 1
fi
SSE_BASE_ID=$(aws dynamodb describe-table --table-name "${SSE_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.TableId' --output text)
echo "    OK (Phase 1): ${SSE_REMOVAL_TABLE} is on the fixture's customer managed key"

read_kinesis_removal_status() {
  aws dynamodb describe-kinesis-streaming-destination \
    --table-name "${KINESIS_REMOVAL_TABLE}" --region "${REGION}" --output json |
    jq -r --arg arn "${EXPECTED_STREAM_ARN}" '
      [.KinesisDataStreamDestinations[]? | select(.StreamArn == $arn and .DestinationStatus != "DISABLED")][0].DestinationStatus // "none"'
}
KR_BASE=""
for _ in $(seq 1 36); do
  KR_BASE=$(read_kinesis_removal_status)
  [ "${KR_BASE}" = "ACTIVE" ] && break
  sleep 5
done
if [ "${KR_BASE}" != "ACTIVE" ]; then
  echo "FAIL (issue go-to-k/cdkd#5423): ${KINESIS_REMOVAL_TABLE} Kinesis destination reads '${KR_BASE}' ~3min after the deploy, expected ACTIVE before the removal" >&2
  exit 1
fi
KR_BASE_ID=$(aws dynamodb describe-table --table-name "${KINESIS_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.TableId' --output text)
echo "    OK (Phase 1): ${KINESIS_REMOVAL_TABLE} streams to ${STREAM_NAME} (ACTIVE)"

echo "==> Phase 1.5: re-deploy with CDKD_TEST_UPDATE=true (BillingMode/ProvisionedThroughput in-place update)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

UPDATE_OK=""
for _ in $(seq 1 24); do
  STATUS=$(aws dynamodb describe-table --table-name "${PROV_TABLE_NAME}" --region "${REGION}" \
    --query 'Table.TableStatus' --output text)
  READ_NOW=$(aws dynamodb describe-table --table-name "${PROV_TABLE_NAME}" --region "${REGION}" \
    --query 'Table.ProvisionedThroughput.ReadCapacityUnits' --output text)
  if [ "${STATUS}" = "ACTIVE" ] && [ "${READ_NOW}" = "${PROV_UPDATED_READ}" ]; then
    UPDATE_OK=1
    break
  fi
  sleep 5
done
if [ -z "${UPDATE_OK}" ]; then
  echo "FAIL: provisioned table did not reflect the updated capacity within ~2min after CDKD_TEST_UPDATE re-deploy (silent-drop NOT closed)" >&2
  exit 1
fi
assert_provisioned_capacity "${PROV_UPDATED_READ}" "${PROV_UPDATED_WRITE}" "Phase 1.5"
echo "    OK: ProvisionedThroughput in-place UPDATE reached AWS (silent-drop CLOSED)"

KDS_PRECISION_UPDATED=$(read_kinesis_precision)
if [ "${KDS_PRECISION_UPDATED}" != "ACTIVE MICROSECOND" ]; then
  echo "FAIL (Phase 1.5, issue #5385): Kinesis destination reads '${KDS_PRECISION_UPDATED}' after the deploy, expected 'ACTIVE MICROSECOND' (precision change NOT sent)" >&2
  exit 1
fi
echo "    OK (Phase 1.5): Kinesis destination precision changed in place to MICROSECOND (issue #5385)"

SSE_NOW=""
for _ in $(seq 1 36); do
  SSE_NOW=$(aws dynamodb describe-table --table-name "${SSE_REMOVAL_TABLE}" --region "${REGION}" \
    --query 'Table.SSEDescription' --output json)
  [ "${SSE_NOW}" = "null" ] && break
  sleep 5
done
if [ "${SSE_NOW}" != "null" ]; then
  echo "FAIL (issue go-to-k/cdkd#5412): ${SSE_REMOVAL_TABLE} still reports SSEDescription ${SSE_NOW} ~3min after the SSESpecification removal -- the reset to the AWS owned key was NOT sent" >&2
  exit 1
fi
SSE_ID_AFTER=$(aws dynamodb describe-table --table-name "${SSE_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.TableId' --output text)
if [ "${SSE_ID_AFTER}" != "${SSE_BASE_ID}" ]; then
  echo "FAIL (issue go-to-k/cdkd#5412): ${SSE_REMOVAL_TABLE} was REPLACED (TableId ${SSE_BASE_ID} -> ${SSE_ID_AFTER}), not updated in place" >&2
  exit 1
fi
SSE_DRIFT_JSON=$(mktemp)
SSE_DRIFT_ERR=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${SSE_DRIFT_JSON}" 2>"${SSE_DRIFT_ERR}"
SSE_DRIFT_RC=$?
set -e
SSE_CLEAN=$(jq --arg id "${SSE_REMOVAL_LOGICAL_ID}" \
  '[.[].clean[]? | select(.logicalId == $id)] | length' "${SSE_DRIFT_JSON}" 2>/dev/null || echo unparsable)
SSE_DRIFTED=$(jq --arg id "${SSE_REMOVAL_LOGICAL_ID}" \
  '[.[].drifted[]? | select(.logicalId == $id)] | length' "${SSE_DRIFT_JSON}" 2>/dev/null || echo unparsable)
if [ "${SSE_CLEAN}" != "1" ] || [ "${SSE_DRIFTED}" != "0" ]; then
  echo "FAIL (issue go-to-k/cdkd#5412): expected ${SSE_REMOVAL_LOGICAL_ID} CLEAN in cdkd drift after the reset (clean=${SSE_CLEAN} drifted=${SSE_DRIFTED} rc=${SSE_DRIFT_RC}):" >&2
  cat "${SSE_DRIFT_JSON}" "${SSE_DRIFT_ERR}" >&2
  rm -f "${SSE_DRIFT_JSON}" "${SSE_DRIFT_ERR}"
  exit 1
fi
rm -f "${SSE_DRIFT_JSON}" "${SSE_DRIFT_ERR}"
echo "    OK (Phase 1.5): removing SSESpecification moved ${SSE_REMOVAL_TABLE} to the AWS owned key in place, and drift reads it clean (issue go-to-k/cdkd#5412)"

KR_NOW=$(read_kinesis_removal_status)
if [ "${KR_NOW}" != "none" ]; then
  echo "FAIL (issue go-to-k/cdkd#5423): ${KINESIS_REMOVAL_TABLE} Kinesis destination reads '${KR_NOW}' after the removal deploy, expected DISABLED or absent" >&2
  exit 1
fi
KR_ID_AFTER=$(aws dynamodb describe-table --table-name "${KINESIS_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.TableId' --output text)
if [ "${KR_ID_AFTER}" != "${KR_BASE_ID}" ]; then
  echo "FAIL (issue go-to-k/cdkd#5423): ${KINESIS_REMOVAL_TABLE} was REPLACED (TableId ${KR_BASE_ID} -> ${KR_ID_AFTER}), not updated in place" >&2
  exit 1
fi
KR_DRIFT_JSON=$(mktemp)
KR_DRIFT_ERR=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${KR_DRIFT_JSON}" 2>"${KR_DRIFT_ERR}"
KR_DRIFT_RC=$?
set -e
KR_CLEAN=$(jq --arg id "${KINESIS_REMOVAL_LOGICAL_ID}" \
  '[.[].clean[]? | select(.logicalId == $id)] | length' "${KR_DRIFT_JSON}" 2>/dev/null || echo unparsable)
KR_DRIFTED=$(jq --arg id "${KINESIS_REMOVAL_LOGICAL_ID}" \
  '[.[].drifted[]? | select(.logicalId == $id)] | length' "${KR_DRIFT_JSON}" 2>/dev/null || echo unparsable)
if [ "${KR_CLEAN}" != "1" ] || [ "${KR_DRIFTED}" != "0" ]; then
  echo "FAIL (issue go-to-k/cdkd#5423): expected ${KINESIS_REMOVAL_LOGICAL_ID} CLEAN in cdkd drift after the KinesisStreamSpecification removal (clean=${KR_CLEAN} drifted=${KR_DRIFTED} rc=${KR_DRIFT_RC}) -- the drift baseline kept the disabled destination:" >&2
  cat "${KR_DRIFT_JSON}" "${KR_DRIFT_ERR}" >&2
  rm -f "${KR_DRIFT_JSON}" "${KR_DRIFT_ERR}"
  exit 1
fi
rm -f "${KR_DRIFT_JSON}" "${KR_DRIFT_ERR}"
echo "    OK (Phase 1.5): removing KinesisStreamSpecification disabled ${KINESIS_REMOVAL_TABLE}'s destination, and drift reads it clean (issue go-to-k/cdkd#5423)"

GSI_CEILING_OK=""
for _ in $(seq 1 24); do
  GSI_CEILING_NOW=$(aws dynamodb describe-table --table-name "${GSI_CEILING_TABLE}" --region "${REGION}" \
    --query "Table.GlobalSecondaryIndexes[?IndexName=='${GSI_CEILING_INDEX}'].OnDemandThroughput | [0]" --output json)
  if [ "$(echo "${GSI_CEILING_NOW}" | jq -r 'if has("MaxReadRequestUnits") then .MaxReadRequestUnits | tostring else "absent" end')" = "${GSI_CEILING_UPDATED_READ}" ]; then
    GSI_CEILING_OK="yes"
    break
  fi
  sleep 5
done
if [ -z "${GSI_CEILING_OK}" ]; then
  echo "FAIL (issue #3287): the GSI's MaxReadRequestUnits did not reach ${GSI_CEILING_UPDATED_READ} within ~2min after the ceiling edit -- the per-index ceiling send is NOT closed" >&2
  echo "${GSI_CEILING_NOW}" | jq .
  exit 1
fi
echo "    OK (Phase 1.55): the per-GSI ceiling edit reached AWS (MaxReadRequestUnits == ${GSI_CEILING_UPDATED_READ})"

GSI_CEILING_NOW_WRITE=$(echo "${GSI_CEILING_NOW}" | jq -r 'if has("MaxWriteRequestUnits") then .MaxWriteRequestUnits | tostring else "absent" end')
if [ "${GSI_CEILING_NOW_WRITE}" != "${GSI_CEILING_WRITE}" ]; then
  echo "FAIL (issue #3287): the untouched MaxWriteRequestUnits is now '${GSI_CEILING_NOW_WRITE}', expected '${GSI_CEILING_WRITE}' -- the ceiling op disturbed a member the template did not change" >&2
  echo "${GSI_CEILING_NOW}" | jq .
  exit 1
fi
echo "    OK (Phase 1.55): the untouched write ceiling survived the edit"

# DynamoDB's -1 reset reads back as an absent member, never -1.
CEILING_REMOVAL_OK=""
for _ in $(seq 1 24); do
  CEILING_REMOVAL_TABLE_NOW=$(aws dynamodb describe-table --table-name "${CEILING_REMOVAL_TABLE}" --region "${REGION}" \
    --query 'Table.OnDemandThroughput' --output json)
  if [ "$(ceiling_removal_member "${CEILING_REMOVAL_TABLE_NOW}" MaxWriteRequestUnits)" = "absent" ]; then
    CEILING_REMOVAL_OK="yes"
    break
  fi
  sleep 5
done
if [ -z "${CEILING_REMOVAL_OK}" ]; then
  echo "FAIL (issue go-to-k/cdkd#3373): the TABLE-level MaxWriteRequestUnits is still live ~2min after the removal -- the reset sentinel is NOT reaching AWS" >&2
  echo "${CEILING_REMOVAL_TABLE_NOW}" | jq .
  exit 1
fi
assert_ceiling_removal "the removal table's retained table-level" "${CEILING_REMOVAL_TABLE_NOW}" \
  MaxReadRequestUnits "${CEILING_REMOVAL_TABLE_READ}"
echo "    OK (Phase 1.56): the TABLE-level write ceiling was REMOVED and its read sibling retained"

CEILING_REMOVAL_GSI_OK=""
for _ in $(seq 1 24); do
  CEILING_REMOVAL_GSI_NOW=$(aws dynamodb describe-table --table-name "${CEILING_REMOVAL_TABLE}" --region "${REGION}" \
    --query "Table.GlobalSecondaryIndexes[?IndexName=='${CEILING_REMOVAL_INDEX}'].OnDemandThroughput | [0]" --output json)
  if [ "$(ceiling_removal_member "${CEILING_REMOVAL_GSI_NOW}" MaxWriteRequestUnits)" = "absent" ]; then
    CEILING_REMOVAL_GSI_OK="yes"
    break
  fi
  sleep 5
done
if [ -z "${CEILING_REMOVAL_GSI_OK}" ]; then
  echo "FAIL (issue go-to-k/cdkd#3373): the PER-INDEX MaxWriteRequestUnits is still live ~2min after the removal -- the reset sentinel is NOT reaching the UpdateGlobalSecondaryIndexAction position" >&2
  echo "${CEILING_REMOVAL_GSI_NOW}" | jq .
  exit 1
fi
assert_ceiling_removal "the removal table's retained per-index" "${CEILING_REMOVAL_GSI_NOW}" \
  MaxReadRequestUnits "${CEILING_REMOVAL_GSI_READ}"
echo "    OK (Phase 1.56): the PER-INDEX write ceiling was REMOVED and its read sibling retained"

CEILING_REMOVAL_LOGICAL_ID=$(echo "${STATE}" | jq -r --arg p "${CEILING_REMOVAL_TABLE}" \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::DynamoDB::Table" and .value.physicalId == $p) | .key] | first // ""')
if [ -z "${CEILING_REMOVAL_LOGICAL_ID}" ]; then
  echo "FAIL (issue go-to-k/cdkd#7690): no AWS::DynamoDB::Table record for ${CEILING_REMOVAL_TABLE} in state" >&2
  exit 1
fi
# Drift reads past a recorded -1, so the clean drift check below cannot catch one; assert that the
# state itself holds none.
CR_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
CR_OBSERVED=$(echo "${CR_STATE}" | jq -c --arg id "${CEILING_REMOVAL_LOGICAL_ID}" '.resources[$id].observedProperties // null')
if [ "${CR_OBSERVED}" = "null" ] || [ "$(echo "${CR_OBSERVED}" | jq 'has("OnDemandThroughput")')" != "true" ]; then
  echo "FAIL (issue go-to-k/cdkd#7690, premise): ${CEILING_REMOVAL_LOGICAL_ID} has no observedProperties.OnDemandThroughput after the removal deploy (the retained read ceiling must be recorded):" >&2
  echo "${CR_OBSERVED}" | jq . >&2
  exit 1
fi
CR_SENTINELS=$(echo "${CR_OBSERVED}" | jq -c \
  '[.OnDemandThroughput, (.GlobalSecondaryIndexes // [])[].OnDemandThroughput] | map(select(. != null) | to_entries[] | select(.value == -1))')
if [ "${CR_SENTINELS}" != "[]" ]; then
  echo "FAIL (issue go-to-k/cdkd#7690): ${CEILING_REMOVAL_LOGICAL_ID} observedProperties records the -1 reset sentinel: ${CR_SENTINELS}" >&2
  exit 1
fi
echo "    OK (Phase 1.56): observedProperties records no -1 at the table level or on any GSI (issue go-to-k/cdkd#7690)"
CR_DRIFT_JSON=$(mktemp)
CR_DRIFT_RC=$(ci_drift "${CR_DRIFT_JSON}")
CR_CLEAN=$(jq --arg id "${CEILING_REMOVAL_LOGICAL_ID}" \
  '[.[].clean[]? | select(.logicalId == $id)] | length' "${CR_DRIFT_JSON}" 2>/dev/null || echo unparsable)
CR_DRIFTED=$(jq --arg id "${CEILING_REMOVAL_LOGICAL_ID}" \
  '[.[].drifted[]? | select(.logicalId == $id)] | length' "${CR_DRIFT_JSON}" 2>/dev/null || echo unparsable)
if [ "${CR_CLEAN}" != "1" ] || [ "${CR_DRIFTED}" != "0" ]; then
  echo "FAIL (issue go-to-k/cdkd#7690): expected ${CEILING_REMOVAL_LOGICAL_ID} CLEAN in cdkd drift after the ceiling removal (clean=${CR_CLEAN} drifted=${CR_DRIFTED} rc=${CR_DRIFT_RC}) -- the observed baseline kept the -1 reset sentinel:" >&2
  cat "${CR_DRIFT_JSON}" >&2
  rm -f "${CR_DRIFT_JSON}"
  exit 1
fi
rm -f "${CR_DRIFT_JSON}"
echo "    OK (Phase 1.56): drift reads the ceiling-removal table clean (issue go-to-k/cdkd#7690)"

CR_SEEDED=$(echo "${CR_STATE}" | jq -c --arg id "${CEILING_REMOVAL_LOGICAL_ID}" --arg ix "${CEILING_REMOVAL_INDEX}" '
  .resources[$id].observedProperties.OnDemandThroughput.MaxWriteRequestUnits = -1
  | .resources[$id].observedProperties.GlobalSecondaryIndexes |= ((. // []) | map(
      if .IndexName == $ix then .OnDemandThroughput.MaxWriteRequestUnits = -1 else . end))')
if [ "$(echo "${CR_SEEDED}" | jq --arg id "${CEILING_REMOVAL_LOGICAL_ID}" \
  '[.resources[$id].observedProperties | .OnDemandThroughput, (.GlobalSecondaryIndexes // [])[].OnDemandThroughput
    | select(. != null) | to_entries[] | select(.value == -1)] | length')" != "2" ]; then
  echo "FAIL (issue go-to-k/cdkd#7690, premise): the seed did not place -1 at both the table and the index position" >&2
  exit 1
fi
printf '%s\n' "${CR_SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json >/dev/null
CR_SEED_JSON=$(mktemp)
CR_SEED_RC=$(ci_drift "${CR_SEED_JSON}")
CR_SEED_CLEAN=$(jq --arg id "${CEILING_REMOVAL_LOGICAL_ID}" \
  '[.[].clean[]? | select(.logicalId == $id)] | length' "${CR_SEED_JSON}" 2>/dev/null || echo unparsable)
if [ "${CR_SEED_CLEAN}" != "1" ]; then
  echo "FAIL (issue go-to-k/cdkd#7690): with -1 seeded into observedProperties, drift did not read ${CEILING_REMOVAL_LOGICAL_ID} clean (clean=${CR_SEED_CLEAN} rc=${CR_SEED_RC}):" >&2
  cat "${CR_SEED_JSON}" >&2
  rm -f "${CR_SEED_JSON}"
  exit 1
fi
rm -f "${CR_SEED_JSON}"
echo "    OK (Phase 1.56): drift reads past a seeded -1 at the table and index positions (issue go-to-k/cdkd#7690)"
printf '%s\n' "${CR_STATE}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json >/dev/null

REMOVAL_OK=""
for _ in $(seq 1 24); do
  # Do not swallow errors: phase 1 created the table, so a DescribeTable failure here is a real
  # finding, not an expected not-found.
  REMOVAL_MODE=$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
    --query 'Table.BillingModeSummary.BillingMode' --output text)
  REMOVAL_STATUS=$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
    --query 'Table.TableStatus' --output text)
  if [ "${REMOVAL_STATUS}" = "ACTIVE" ] && [ "${REMOVAL_MODE}" = "PROVISIONED" ]; then
    REMOVAL_OK=1
    break
  fi
  sleep 5
done
if [ -z "${REMOVAL_OK}" ]; then
  echo "FAIL (issue #1553): removing BillingMode did not reset the table to PROVISIONED within ~2min (mode='${REMOVAL_MODE}', status='${REMOVAL_STATUS}')" >&2
  exit 1
fi
REMOVAL_READ=$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.ProvisionedThroughput.ReadCapacityUnits' --output text)
REMOVAL_WRITE=$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.ProvisionedThroughput.WriteCapacityUnits' --output text)
if [ "${REMOVAL_READ}" != "3" ] || [ "${REMOVAL_WRITE}" != "4" ]; then
  echo "FAIL (issue #1553): expected the declared 3/4 capacity after the BillingMode removal, got ${REMOVAL_READ}/${REMOVAL_WRITE}" >&2
  exit 1
fi
REMOVAL_ID_AFTER="$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
  --query 'Table.TableId' --output text)"
if [ "${REMOVAL_ID_AFTER}" != "${REMOVAL_BASE_ID}" ]; then
  echo "FAIL (issue #1553): the table was REPLACED (TableId ${REMOVAL_BASE_ID} -> ${REMOVAL_ID_AFTER}), not updated in place" >&2
  exit 1
fi
echo "    OK: BillingMode removal reset the table to PROVISIONED at 3/4 (issue #1553 CLOSED)"

REMOVAL_GSI_OK=""
for _ in $(seq 1 36); do
  REMOVAL_GSI_STATUS=$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
    --query "Table.GlobalSecondaryIndexes[?IndexName=='billing-removal-gsi'].IndexStatus | [0]" --output text)
  if [ "${REMOVAL_GSI_STATUS}" = "ACTIVE" ]; then
    REMOVAL_GSI_OK=1
    break
  fi
  sleep 5
done
if [ -z "${REMOVAL_GSI_OK}" ]; then
  echo "FAIL (issue #1588): the GSI did not reach ACTIVE within ~3min after the flip (status='${REMOVAL_GSI_STATUS}')" >&2
  exit 1
fi
REMOVAL_GSI_READ=$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='billing-removal-gsi'].ProvisionedThroughput.ReadCapacityUnits | [0]" --output text)
REMOVAL_GSI_WRITE=$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='billing-removal-gsi'].ProvisionedThroughput.WriteCapacityUnits | [0]" --output text)
if [ "${REMOVAL_GSI_READ}" != "2" ] || [ "${REMOVAL_GSI_WRITE}" != "2" ]; then
  echo "FAIL (issue #1588): expected the declared 2/2 per-index capacity after the flip, got ${REMOVAL_GSI_READ}/${REMOVAL_GSI_WRITE}" >&2
  exit 1
fi
echo "    OK: the flip carried per-GSI ProvisionedThroughput at 2/2 (issue #1588 CLOSED)"

# DynamoDB can still report the removed index as DELETING after the deploy returns.
DROPPED_GSI_OK=""
for _ in $(seq 1 36); do
  DROPPED_GSI_NOW=$(aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}" \
    --query "Table.GlobalSecondaryIndexes[?IndexName=='billing-removal-dropped-gsi'].IndexName | [0]" --output text)
  if [ "${DROPPED_GSI_NOW}" = "None" ]; then
    DROPPED_GSI_OK=1
    break
  fi
  sleep 5
done
if [ -z "${DROPPED_GSI_OK}" ]; then
  echo "FAIL (issue #1617): the GSI removed by the flip deploy is still present ~3min later (got '${DROPPED_GSI_NOW}')" >&2
  exit 1
fi
echo "    OK: the GSI removed in the same deploy as the flip is gone (issue #1617 CLOSED)"

INTEGER_REFUSAL='expected type: Integer, found: String (CloudFormation refuses it too)'
refusal_deploy() { # usage: refusal_deploy <arm>
  local out rc=0
  out=$(CDKD_TEST_UPDATE=true CDKD_TEST_PITR_REFUSE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes 2>&1) || rc=$?
  out=$(printf '%s\n' "${out}" | sed $'s/\x1b\\[[0-9;]*m//g')
  if [ "${rc}" = 0 ]; then
    printf '%s\n' "${out}" >&2
    echo "FAIL (issue #3255, $1 arm): the deploy SUCCEEDED; a RecoveryPeriodInDays of ' 14 ' must be refused" >&2
    exit 1
  fi
  # Here-string, not `printf | grep -q`: under pipefail an early grep exit makes a match read as
  # failure.
  if ! grep -qF "#/PointInTimeRecoverySpecification.RecoveryPeriodInDays: ${INTEGER_REFUSAL}" <<<"${out}"; then
    printf '%s\n' "${out}" >&2
    echo "FAIL (issue #3255, $1 arm): the deploy failed (rc=${rc}), but not with the RecoveryPeriodInDays refusal" >&2
    exit 1
  fi
  echo "    OK ($1 arm): the deploy was refused (rc=${rc}) naming RecoveryPeriodInDays"
}

echo "==> Phase 1.7a: re-spell the live table's period as ' 14 ' (update arm)"
refusal_deploy update
assert_pitr_period "${PITR_PERIOD}" "Phase 1.7a" \
  || { echo "FAIL (Phase 1.7a, issue #3255): describe-continuous-backups failed for ${PROV_TABLE_NAME}" >&2; exit 1; }
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
RECORDED_PERIOD=$(echo "${STATE}" | jq -c --arg t "${PROV_TABLE_NAME}" \
  '[.resources[] | select(.resourceType == "AWS::DynamoDB::Table" and .properties.TableName == $t) | .properties.PointInTimeRecoverySpecification.RecoveryPeriodInDays] | first')
if [ "${RECORDED_PERIOD}" != "${PITR_PERIOD}" ]; then
  echo "FAIL (issue #3255): state records RecoveryPeriodInDays ${RECORDED_PERIOD} after the refused deploy, expected ${PITR_PERIOD}" >&2
  exit 1
fi
echo "    OK: state still records RecoveryPeriodInDays=${PITR_PERIOD}"

echo "==> Phase 1.7b: a NEW table declaring ' 14 ' (create arm)"
refusal_deploy create
assert_gone "issue #3255: ${PITR_REFUSED_TABLE} exists -- the create was not refused before CreateTable" \
  aws dynamodb describe-table --table-name "${PITR_REFUSED_TABLE}" --region "${REGION}"
echo "    OK: ${PITR_REFUSED_TABLE} was never created"

ceiling_refusal_deploy() { # usage: ceiling_refusal_deploy <arm> <expected needle>
  local out rc=0
  out=$(CDKD_TEST_UPDATE=true CDKD_TEST_CEILING_REFUSE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes 2>&1) || rc=$?
  out=$(printf '%s\n' "${out}" | sed $'s/\x1b\\[[0-9;]*m//g')
  if [ "${rc}" = 0 ]; then
    printf '%s\n' "${out}" >&2
    echo "FAIL (issue #3286, $1 arm): the deploy SUCCEEDED; a padded OnDemandThroughput member must be refused" >&2
    exit 1
  fi
  if ! grep -qF "$2" <<<"${out}"; then
    printf '%s\n' "${out}" >&2
    echo "FAIL (issue #3286, $1 arm): the deploy failed (rc=${rc}), but not with the refusal naming '$2'" >&2
    exit 1
  fi
  echo "    OK ($1 arm): the deploy was refused (rc=${rc}) naming $2"
}
recorded_ceiling_table() { # prints the GSI-ceiling table's recorded properties
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c --arg t "${GSI_CEILING_TABLE}" \
    '[.resources[] | select(.resourceType == "AWS::DynamoDB::Table" and .properties.TableName == $t) | .properties] | first'
}

echo "==> Phase 1.8a: re-spell the live table-level write ceiling as ' 25 ' (update arm)"
# The leading "#/" anchors to the table-level path; without it a per-index refusal matches too.
ceiling_refusal_deploy update "#/OnDemandThroughput.MaxWriteRequestUnits: ${INTEGER_REFUSAL}"
TABLE_CEILING_NOW=$(aws dynamodb describe-table --table-name "${GSI_CEILING_TABLE}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput' --output json)
if [ "$(echo "${TABLE_CEILING_NOW}" | jq -r 'if type == "object" and has("MaxWriteRequestUnits") then "present" else "absent" end')" != "absent" ]; then
  echo "FAIL (issue #3286): AWS holds a table-level write ceiling after the refused deploy" >&2
  echo "${TABLE_CEILING_NOW}" | jq .
  exit 1
fi
RECORDED=$(recorded_ceiling_table)
if [ "$(echo "${RECORDED}" | jq -r '.OnDemandThroughput | has("MaxWriteRequestUnits")')" != "false" ]; then
  echo "FAIL (issue #3286): state records a table-level write ceiling after the refused deploy: ${RECORDED}" >&2
  exit 1
fi
echo "    OK: neither AWS nor state carries the refused table-level write ceiling"

echo "==> Phase 1.8b: re-spell the live per-index write ceiling as ' 15 ' (gsi-update arm)"
ceiling_refusal_deploy gsi-update "#/GlobalSecondaryIndexes[0].OnDemandThroughput.MaxWriteRequestUnits: ${INTEGER_REFUSAL}"
RECORDED=$(recorded_ceiling_table)
RECORDED_GSI_WRITE=$(echo "${RECORDED}" | jq -c '.GlobalSecondaryIndexes[0].OnDemandThroughput.MaxWriteRequestUnits')
if [ "${RECORDED_GSI_WRITE}" != "${GSI_CEILING_WRITE}" ]; then
  echo "FAIL (issue #3286): state records the per-index write ceiling ${RECORDED_GSI_WRITE} after the refused deploy, expected ${GSI_CEILING_WRITE}" >&2
  exit 1
fi
GSI_WRITE_NOW=$(aws dynamodb describe-table --table-name "${GSI_CEILING_TABLE}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='${GSI_CEILING_INDEX}'].OnDemandThroughput.MaxWriteRequestUnits | [0]" --output text)
if [ "${GSI_WRITE_NOW}" != "${GSI_CEILING_WRITE}" ]; then
  echo "FAIL (issue #3286): AWS holds the per-index write ceiling '${GSI_WRITE_NOW}' after the refused deploy, expected ${GSI_CEILING_WRITE}" >&2
  exit 1
fi
echo "    OK: state and AWS still hold the per-index write ceiling ${GSI_CEILING_WRITE}"

echo "==> Phase 1.8c: a NEW table whose index declares ' 25 ' (create arm)"
ceiling_refusal_deploy create "#/GlobalSecondaryIndexes[0].OnDemandThroughput.MaxWriteRequestUnits: ${INTEGER_REFUSAL}"
assert_gone "issue #3286: ${CEILING_REFUSED_TABLE} exists -- the create was not refused before CreateTable" \
  aws dynamodb describe-table --table-name "${CEILING_REFUSED_TABLE}" --region "${REGION}"
echo "    OK: ${CEILING_REFUSED_TABLE} was never created"

echo "==> Phase 1.9: remove RecoveryPeriodInDays with point-in-time recovery still enabled"
assert_pitr_period "${PITR_PERIOD}" "Phase 1.9 premise" \
  || { echo "FAIL (Phase 1.9 premise): describe-continuous-backups failed for ${PROV_TABLE_NAME}" >&2; exit 1; }
SYNTH_1_9=$(mktemp -d)
CDKD_TEST_UPDATE=true CDKD_TEST_PITR_DROP=true node "${LOCAL_DIST}" synth --region "${REGION}" --output "${SYNTH_1_9}" >/dev/null \
  || { rm -rf "${SYNTH_1_9}"; echo "FAIL (Phase 1.9 premise): synth failed" >&2; exit 1; }
DROPPED_PERIOD=$(jq -c --arg t "${PROV_TABLE_NAME}" \
  '[.Resources[] | select(.Type == "AWS::DynamoDB::Table" and .Properties.TableName == $t) | .Properties.PointInTimeRecoverySpecification] | first' \
  "${SYNTH_1_9}/${STACK}.template.json")
rm -rf "${SYNTH_1_9}"
if [ "${DROPPED_PERIOD}" != '{"PointInTimeRecoveryEnabled":true}' ]; then
  echo "FAIL (Phase 1.9 premise): the synthesized spec is ${DROPPED_PERIOD}, expected recovery enabled with no period" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true CDKD_TEST_PITR_DROP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
assert_pitr_period 35 "Phase 1.9" "#7680" \
  || { echo "FAIL (Phase 1.9, issue #7680): describe-continuous-backups failed for ${PROV_TABLE_NAME}" >&2; exit 1; }

echo "==> Phase 1.95: remove the Kinesis destination's precision"
KDS_PRECISION_PRE=$(read_kinesis_precision)
if [ "${KDS_PRECISION_PRE}" != "ACTIVE MICROSECOND" ]; then
  echo "FAIL (Phase 1.95 premise): Kinesis destination reads '${KDS_PRECISION_PRE}', expected 'ACTIVE MICROSECOND' from Phase 1.5" >&2
  exit 1
fi
SYNTH_1_95=$(mktemp -d)
CDKD_TEST_UPDATE=true CDKD_TEST_PITR_DROP=true CDKD_TEST_KDS_PRECISION_DROP=true \
  node "${LOCAL_DIST}" synth --region "${REGION}" --output "${SYNTH_1_95}" >/dev/null \
  || { rm -rf "${SYNTH_1_95}"; echo "FAIL (Phase 1.95 premise): synth failed" >&2; exit 1; }
DROPPED_KDS=$(jq -c --arg t "${TABLE_NAME}" \
  '[.Resources[] | select(.Type == "AWS::DynamoDB::Table" and .Properties.TableName == $t) | .Properties.KinesisStreamSpecification | keys] | first' \
  "${SYNTH_1_95}/${STACK}.template.json")
rm -rf "${SYNTH_1_95}"
if [ "${DROPPED_KDS}" != '["StreamArn"]' ]; then
  echo "FAIL (Phase 1.95 premise): the synthesized KinesisStreamSpecification keys are ${DROPPED_KDS}, expected only StreamArn" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true CDKD_TEST_PITR_DROP=true CDKD_TEST_KDS_PRECISION_DROP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
KDS_PRECISION_DROPPED=""
for _ in $(seq 1 12); do
  KDS_PRECISION_DROPPED=$(read_kinesis_precision)
  [ "${KDS_PRECISION_DROPPED}" = "ACTIVE MILLISECOND" ] && break
  sleep 5
done
if [ "${KDS_PRECISION_DROPPED}" != "ACTIVE MILLISECOND" ]; then
  echo "FAIL (Phase 1.95, issue #7686): after removing the precision, the Kinesis destination reads '${KDS_PRECISION_DROPPED}', expected 'ACTIVE MILLISECOND' (DynamoDB kept the omitted precision)" >&2
  exit 1
fi
echo "    OK (Phase 1.95): the removed precision reset to MILLISECOND (issue #7686)"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

TABLE_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}"; then
    TABLE_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${TABLE_GONE}" ]; then
  echo "FAIL: DynamoDB table ${TABLE_NAME} still exists ~2min after destroy" >&2
  exit 1
fi
echo "    OK: DynamoDB table is gone"

PROV_TABLE_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws dynamodb describe-table --table-name "${PROV_TABLE_NAME}" --region "${REGION}"; then
    PROV_TABLE_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${PROV_TABLE_GONE}" ]; then
  echo "FAIL: DynamoDB table ${PROV_TABLE_NAME} still exists ~2min after destroy" >&2
  exit 1
fi
echo "    OK: provisioned DynamoDB table is gone"

REMOVAL_TABLE_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws dynamodb describe-table --table-name "${BILLING_REMOVAL_TABLE}" --region "${REGION}"; then
    REMOVAL_TABLE_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${REMOVAL_TABLE_GONE}" ]; then
  echo "FAIL: DynamoDB table ${BILLING_REMOVAL_TABLE} still exists ~2min after destroy" >&2
  exit 1
fi
echo "    OK: BillingMode-removal DynamoDB table is gone"

GSI_CEILING_TABLE_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws dynamodb describe-table --table-name "${GSI_CEILING_TABLE}" --region "${REGION}"; then
    GSI_CEILING_TABLE_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${GSI_CEILING_TABLE_GONE}" ]; then
  echo "FAIL: DynamoDB table ${GSI_CEILING_TABLE} still exists ~2min after destroy" >&2
  exit 1
fi
echo "    OK: per-GSI ceiling DynamoDB table is gone"

CEILING_REMOVAL_TABLE_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws dynamodb describe-table --table-name "${CEILING_REMOVAL_TABLE}" --region "${REGION}"; then
    CEILING_REMOVAL_TABLE_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${CEILING_REMOVAL_TABLE_GONE}" ]; then
  echo "FAIL: DynamoDB table ${CEILING_REMOVAL_TABLE} still exists ~2min after destroy" >&2
  exit 1
fi
echo "    OK: ceiling-removal DynamoDB table is gone"

SSE_REMOVAL_TABLE_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws dynamodb describe-table --table-name "${SSE_REMOVAL_TABLE}" --region "${REGION}"; then
    SSE_REMOVAL_TABLE_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${SSE_REMOVAL_TABLE_GONE}" ]; then
  echo "FAIL: DynamoDB table ${SSE_REMOVAL_TABLE} still exists ~2min after destroy" >&2
  exit 1
fi
KINESIS_REMOVAL_TABLE_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws dynamodb describe-table --table-name "${KINESIS_REMOVAL_TABLE}" --region "${REGION}"; then
    KINESIS_REMOVAL_TABLE_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${KINESIS_REMOVAL_TABLE_GONE}" ]; then
  echo "FAIL: DynamoDB table ${KINESIS_REMOVAL_TABLE} still exists ~2min after destroy" >&2
  exit 1
fi
assert_gone "KMS alias ${SSE_KEY_ALIAS} still exists after destroy" \
  aws kms describe-key --key-id "${SSE_KEY_ALIAS}" --region "${REGION}"
SSE_KEY_STATE=$(aws kms describe-key --key-id "${SSE_KEY_ARN}" --region "${REGION}" \
  --query 'KeyMetadata.KeyState' --output text)
if [ "${SSE_KEY_STATE}" != "PendingDeletion" ]; then
  echo "FAIL: KMS key ${SSE_KEY_ARN} is '${SSE_KEY_STATE}' after destroy, expected PendingDeletion" >&2
  exit 1
fi
echo "    OK: SSE-removal DynamoDB table is gone and its key is pending deletion"

STREAM_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws kinesis describe-stream --stream-name "${STREAM_NAME}" --region "${REGION}"; then
    STREAM_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${STREAM_GONE}" ]; then
  echo "FAIL: Kinesis stream ${STREAM_NAME} still exists ~2min after destroy" >&2
  exit 1
fi
echo "    OK: Kinesis stream is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> dynamodb-ondemand test passed (OnDemandThroughput + ResourcePolicy + KinesisStreamSpecification + ContributorInsightsSpecification backfill closed + BillingMode/ProvisionedThroughput in-place UPDATE + per-GSI ceiling edit + rejected ceiling member dropped + per-member ceiling REMOVAL at both positions + malformed RecoveryPeriodInDays refused on create and update + SSESpecification removal reset to the AWS owned key + KinesisStreamSpecification removal drift-clean + clean destroy)"
