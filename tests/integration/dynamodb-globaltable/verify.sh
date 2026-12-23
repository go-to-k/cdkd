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

# Keep outside the gone-probe block (matched verbatim by a lint). Key on this log line: an earlier
# trigger makes the arm pass vacuously.
delete_retry_race_driver() { # $1=destroy log  $2=table  $3=marker file
  local log="$1" table="$2" marker="$3"
  local signal="Deregistered auto-scaling target table/${table} (dynamodb:table:WriteCapacityUnits)"
  local i
  for i in $(seq 1 12000); do
    if [ -s "${log}" ] && grep -qF "${signal}" "${log}"; then
      # CREATE an index, not Update: an Update settles before DeleteTable arrives, while a CREATE
      # keeps the table UPDATING.
      local err
      if err="$(aws dynamodb update-table \
        --table-name "${table}" \
        --attribute-definitions AttributeName=raceKey,AttributeType=S \
        --global-secondary-index-updates \
        "[{\"Create\":{\"IndexName\":\"raceIdx\",\"KeySchema\":[{\"AttributeName\":\"raceKey\",\"KeyType\":\"HASH\"}],\"Projection\":{\"ProjectionType\":\"KEYS_ONLY\"},\"ProvisionedThroughput\":{\"ReadCapacityUnits\":1,\"WriteCapacityUnits\":1}}}]" \
        --region "${REGION}" 2>&1 >/dev/null)"; then
        printf 'fired' >"${marker}"
      else
        printf 'update-rejected: %s' "${err}" >"${marker}"
      fi
      return 0
    fi
    sleep 0.05
  done
  printf 'signal-timeout' >"${marker}"
  return 0
}

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdDynamoDBGlobalTableExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/dynamodb-globaltable"
CLI="node ${REPO_ROOT}/dist/cli.js"
# shellcheck source=../revert-identity.sh
. "${REPO_ROOT}/tests/integration/revert-identity.sh"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi

DELETE_RETRY_DRIVER_PID=""
# Declared early so cleanup() can read these under `set -u` on exits before step 15.
DESTROY_LOG=""
DELETE_RETRY_MARKER=""
DRIFT_3573_DIR=""

cleanup() {
  rc=$?
  if [ -n "${DELETE_RETRY_DRIVER_PID}" ]; then
    kill "${DELETE_RETRY_DRIVER_PID}" 2>/dev/null || true
    wait "${DELETE_RETRY_DRIVER_PID}" 2>/dev/null || true
    DELETE_RETRY_DRIVER_PID=""
  fi
  # Remove these only after the driver is dead: it writes the marker, so a live driver would
  # re-create it.
  if [ -n "${DESTROY_LOG}" ]; then
    rm -f "${DESTROY_LOG}"
    DESTROY_LOG=""
  fi
  if [ -n "${DELETE_RETRY_MARKER}" ]; then
    rm -f "${DELETE_RETRY_MARKER}"
    DELETE_RETRY_MARKER=""
  fi
  if [ -n "${DRIFT_3573_DIR}" ]; then
    rm -rf "${DRIFT_3573_DIR}"
    DRIFT_3573_DIR=""
  fi
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --remove-protection --force || \
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --remove-protection --force || true
    # A leftover rollback journal would hijack the next run's rollback.
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy (baseline — no UPDATE flags)"
unset CDKD_TEST_UPDATE
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

echo "[verify] step 3: read deployed table names from cdkd state"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"

# Keep the deploy inlined at each call site so the mode-timeline check can resolve every
# CDKD_TEST_UPDATE.
doctor_gt_journal() {
  local log="$1" rc="$2" doctor="$3" tmp out
  tail -40 "${log}" | sed 's/^/  /' || true
  rm -f "${log}"
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: the inject-fail deploy SUCCEEDED — there is no journal to roll back" >&2
    exit 1
  fi
  tmp="$(mktemp)"
  out="$(mktemp)"
  aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" "${tmp}" >/dev/null
  DOCTOR="${doctor}" python3 - "${tmp}" > "${out}" <<'PY'
import json, os, sys
with open(sys.argv[1]) as fh:
    journal = json.load(fh)
def ops(prefix):
    found = [op for seg in journal.get("segments", []) for op in seg.get("operations", [])
             if op.get("changeType") == "UPDATE" and op.get("logicalId", "").startswith(prefix)]
    if len(found) != 1:
        sys.exit("expected exactly one UPDATE op for %s in the journal, got %d" % (prefix, len(found)))
    return found[0]["previousState"]["properties"]
exec(os.environ["DOCTOR"])
json.dump(journal, sys.stdout)
PY
  aws s3 cp "${out}" "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null
  rm -f "${tmp}" "${out}"
}

check_template_refusal() {
  local log="$1" rc="$2" pattern="$3"
  tail -30 "${log}" | sed 's/^/  /' || true
  if [ "${rc}" -eq 0 ]; then
    rm -f "${log}"
    echo "FAIL: issue #3740 — the malformed template deployed (exit 0) on the template path" >&2
    exit 1
  fi
  if ! grep -qE "${pattern}" "${log}" || ! grep -q "Nothing was applied to the table; fix the template value" "${log}"; then
    rm -f "${log}"
    echo "FAIL: issue #3740 — the deploy failed, but not with the template-path refusal /${pattern}/" >&2
    exit 1
  fi
  rm -f "${log}"
  echo "    issue #3740 ok: refused on the template path before any write (${pattern})"
}
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
table_name_for() { # $1 = construct id prefix [, $2 = resource type] -> physical table name
  echo "${STATE_JSON}" | python3 -c '
import json, sys
prefix = sys.argv[1]
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if resource.get("resourceType") == sys.argv[2] and logical_id.startswith(prefix):
        print(resource["physicalId"])
        break
' "$1" "${2:-AWS::DynamoDB::GlobalTable}"
}
TABLE_NAME="$(table_name_for HistoryTable)"
STREAM_RECOVERY_TABLE="$(table_name_for StreamRecoveryTable)"
GSI_PROV_TABLE="$(table_name_for GsiProvisionedTable)"
GSI_OD_TABLE="$(table_name_for GsiOnDemandTable)"
GSI_FLIP_TABLE="$(table_name_for GsiFlipTable)"
OD_REPLICA_TABLE="$(table_name_for OnDemandReplicaTable)"
WARM_COERCION_TABLE="$(table_name_for WarmCoercionTable)"
GSI_DELETE_RETRY_TABLE="$(table_name_for GsiDeleteRetryTable)"
UNAPPLIED_EDITS_TABLE="$(table_name_for UnappliedEditsTable)"
UNAPPLIED_EDITS_PLAIN_TABLE="$(table_name_for UnappliedEditsPlainTable AWS::DynamoDB::Table)"
if [ -z "${WARM_COERCION_TABLE}" ] || [ -z "${GSI_DELETE_RETRY_TABLE}" ]; then
  echo "FAIL: issues #1857 / #1830 — WarmCoercionTable / GsiDeleteRetryTable missing from cdkd state (got '${WARM_COERCION_TABLE}' / '${GSI_DELETE_RETRY_TABLE}')" >&2
  exit 1
fi
# Later deploys must keep declaring the on-demand replica: removing it from a live table arms
# DynamoDB's 24h source-region delete lock.
OD_MODE_SUFFIX=""
if [ -z "${TABLE_NAME}" ]; then
  echo "[verify] FAIL: no HistoryTable AWS::DynamoDB::GlobalTable resource in cdkd state"
  exit 1
fi
if [ -z "${GSI_FLIP_TABLE}" ]; then
  echo "[verify] FAIL: Issue #1421 billing-flip fixture table missing from cdkd state"
  exit 1
fi
if [ -z "${GSI_PROV_TABLE}" ] || [ -z "${GSI_OD_TABLE}" ]; then
  echo "[verify] FAIL: Issue #1387 GSI fixture tables missing from cdkd state (prov='${GSI_PROV_TABLE}' on-demand='${GSI_OD_TABLE}')"
  exit 1
fi
if [ -z "${STREAM_RECOVERY_TABLE}" ]; then
  echo "[verify] FAIL: Issue #1653 StreamRecoveryTable missing from cdkd state"
  exit 1
fi
echo "[verify] step 3 ok: deployed table names = ${TABLE_NAME} / ${GSI_PROV_TABLE} / ${GSI_OD_TABLE}"

case "${TABLE_NAME}" in
  "${STACK}-"*)
    echo "[verify] step 3 ok: name has the expected '${STACK}-' prefix"
    ;;
  *)
    echo "[verify] FAIL: deployed table name '${TABLE_NAME}' does not start with '${STACK}-'"
    echo "[verify]   (pre-PR bug: CC API auto-generated random names; the new SDK Provider must apply cdkd's stack-name prefix)"
    exit 1
    ;;
esac

echo "[verify] step 4: assert table exists on AWS"
aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" >/dev/null
echo "[verify] step 4 ok: DescribeTable succeeded"

echo "[verify] step 4b (Issue #1387): assert per-GSI throughput reached AWS"
gsi_field() { # $1 = table, $2 = index name, $3 = JMESPath under the index object
  local out
  out="$(aws dynamodb describe-table --table-name "$1" --region "${REGION}" \
    --query "Table.GlobalSecondaryIndexes[?IndexName=='$2'] | [0].$3" --output text)" || return 1
  printf '%s' "${out}"
}
assert_gsi_field() { # $1 = table, $2 = index, $3 = JMESPath, $4 = expected
  local actual
  actual="$(gsi_field "$1" "$2" "$3")"
  if [ "${actual}" != "$4" ]; then
    echo "[verify] FAIL (issue #1387): ${1} index ${2} ${3} is '${actual}' (expected '$4')" >&2
    echo "[verify]   pre-fix cdkd forwarded the CFn-only spelling and the SDK dropped it" >&2
    exit 1
  fi
  echo "[verify] step 4b ok: ${2}.${3} = ${actual}"
}
assert_gsi_field "${GSI_PROV_TABLE}" byStatus ProvisionedThroughput.ReadCapacityUnits 7
assert_gsi_field "${GSI_PROV_TABLE}" byStatus ProvisionedThroughput.WriteCapacityUnits 2
assert_gsi_field "${GSI_OD_TABLE}" byOwner OnDemandThroughput.MaxReadRequestUnits 50
assert_gsi_field "${GSI_OD_TABLE}" byOwner OnDemandThroughput.MaxWriteRequestUnits 60

PROV_TABLE_READ="$(aws dynamodb describe-table --table-name "${GSI_PROV_TABLE}" --region "${REGION}" \
  --query 'Table.ProvisionedThroughput.ReadCapacityUnits' --output text)"
if [ "${PROV_TABLE_READ}" != "5" ]; then
  echo "[verify] FAIL: ${GSI_PROV_TABLE} table-level ReadCapacityUnits is '${PROV_TABLE_READ}' (expected 5)" >&2
  exit 1
fi
OD_TABLE_MAX_WRITE="$(aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput.MaxWriteRequestUnits' --output text)"
if [ "${OD_TABLE_MAX_WRITE}" != "200" ]; then
  echo "[verify] FAIL: ${GSI_OD_TABLE} table-level MaxWriteRequestUnits is '${OD_TABLE_MAX_WRITE}' (expected 200)" >&2
  exit 1
fi
OD_TABLE_MAX_READ="$(aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput.MaxReadRequestUnits' --output text)"
if [ "${OD_TABLE_MAX_READ}" != "100" ]; then
  echo "[verify] FAIL (issue #1436): ${GSI_OD_TABLE} table-level MaxReadRequestUnits is '${OD_TABLE_MAX_READ}' (expected 100)" >&2
  echo "[verify]   pre-fix cdkd read only the WRITE half and dropped this one entirely" >&2
  exit 1
fi
echo "[verify] step 4b ok: table-level throughput preserved on both GSI fixtures (incl. the #1436 read ceiling)"

echo "[verify] step 4d (Issue #1421): assert the billing-flip fixture starts PAY_PER_REQUEST with BOTH indexes"
FLIP_BILLING_BEFORE="$(aws dynamodb describe-table --table-name "${GSI_FLIP_TABLE}" --region "${REGION}" \
  --query 'Table.BillingModeSummary.BillingMode' --output text)"
FLIP_IDX_BEFORE="$(aws dynamodb describe-table --table-name "${GSI_FLIP_TABLE}" --region "${REGION}" \
  --query "join(' ', sort(Table.GlobalSecondaryIndexes[].IndexName || \`[]\`))" --output text)"
if [ "${FLIP_BILLING_BEFORE}" != "PAY_PER_REQUEST" ] || [ "${FLIP_IDX_BEFORE}" != "flipDrop flipKeep" ]; then
  echo "[verify] FAIL (issue #1421 precondition): expected PAY_PER_REQUEST with 'flipDrop flipKeep', got '${FLIP_BILLING_BEFORE}' / '${FLIP_IDX_BEFORE}'" >&2
  exit 1
fi
echo "[verify] step 4d ok: ${GSI_FLIP_TABLE} is PAY_PER_REQUEST with indexes ${FLIP_IDX_BEFORE}"

echo "[verify] step 4e (Issue #1420): assert cdkd drift reports NO drift on the freshly-deployed GSI tables"
if ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
  echo "[verify] step 4e ok: zero drift on the freshly-deployed stack (issue #1420 closed)"
else
  echo "[verify] FAIL (issue #1420): cdkd drift reported drift on a freshly-deployed stack — the GSI reverse map does not round-trip" >&2
  exit 1
fi

echo "[verify] step 4f (Issue #1857): assert the QUOTED-STRING WarmThroughput was COERCED onto the wire"
# Never assert an exact WarmThroughput: AWS reports one on every index, and raising it above the
# declared default is billed.
warm_units_ok() { # $1 = readback value, $2 = declared floor
  case "$1" in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "$1" -ge "$2" ]
}
WARM_READ="$(gsi_field "${WARM_COERCION_TABLE}" warmIdx WarmThroughput.ReadUnitsPerSecond)"
WARM_WRITE="$(gsi_field "${WARM_COERCION_TABLE}" warmIdx WarmThroughput.WriteUnitsPerSecond)"
if ! warm_units_ok "${WARM_READ}" 12000 || ! warm_units_ok "${WARM_WRITE}" 4000; then
  echo "FAIL: issue #1857 — expected warmIdx on ${WARM_COERCION_TABLE} to carry a NUMERIC WarmThroughput of at least 12000 read / 4000 write after coercion, got read='${WARM_READ}' write='${WARM_WRITE}'" >&2
  exit 1
fi
echo "[verify] step 4f ok: warmIdx WarmThroughput = ${WARM_READ} read / ${WARM_WRITE} write (declared as the strings '12000' / '4000')"

echo "[verify] step 4c (Issue #1419): assert the per-INDEX auto-scaling target + policy exist on AWS"
scalable_target_field() { # $1 = resource id, $2 = dimension, $3 = field
  local out
  out="$(aws application-autoscaling describe-scalable-targets \
    --service-namespace dynamodb \
    --resource-ids "$1" \
    --scalable-dimension "$2" \
    --region "${REGION}" \
    --query "ScalableTargets[0].$3" --output text)" || return 1
  printf '%s' "${out}"
}
assert_scalable_target() { # $1 = resource id, $2 = dimension, $3 = min, $4 = max, $5 = label
  # Poll: DescribeScalableTargets can lag RegisterScalableTarget by several seconds.
  local got_min got_max i
  for i in $(seq 1 30); do
    got_min="$(scalable_target_field "$1" "$2" MinCapacity)"
    got_max="$(scalable_target_field "$1" "$2" MaxCapacity)"
    if [ "${got_min}" = "$3" ] && [ "${got_max}" = "$4" ]; then break; fi
    sleep 2
  done
  if [ "${got_min}" != "$3" ] || [ "${got_max}" != "$4" ]; then
    echo "[verify] FAIL (issue #1419): $5 on $1 ($2)" >&2
    echo "[verify]   got Min=${got_min} Max=${got_max}, expected Min=$3 Max=$4" >&2
    echo "[verify]   pre-fix cdkd never registered this scalable dimension" >&2
    exit 1
  fi
  echo "[verify] $5 ok: Min=${got_min} Max=${got_max}"
}

INDEX_RESOURCE_ID="table/${GSI_PROV_TABLE}/index/byStatus"
assert_scalable_target "${INDEX_RESOURCE_ID}" dynamodb:index:WriteCapacityUnits 2 20 \
  "step 4c index write autoscaling"
INDEX_POLICY_TARGET="$(aws application-autoscaling describe-scaling-policies \
  --service-namespace dynamodb \
  --resource-id "${INDEX_RESOURCE_ID}" \
  --scalable-dimension dynamodb:index:WriteCapacityUnits \
  --region "${REGION}" \
  --query 'ScalingPolicies[?PolicyType==`TargetTrackingScaling`] | [0].TargetTrackingScalingPolicyConfiguration.TargetValue' \
  --output text)"
case "${INDEX_POLICY_TARGET}" in
  60|60.0)
    echo "[verify] step 4c ok: index write autoscaling registered (Min=2 Max=20 TargetValue=${INDEX_POLICY_TARGET})"
    ;;
  *)
    echo "[verify] FAIL (issue #1419): index write autoscaling TargetValue is '${INDEX_POLICY_TARGET}' (expected 60)" >&2
    exit 1
    ;;
esac

assert_scalable_target "${INDEX_RESOURCE_ID}" dynamodb:index:ReadCapacityUnits 7 70 \
  "step 4c index read autoscaling"

PROV_TABLE_WRITE="$(aws dynamodb describe-table --table-name "${GSI_PROV_TABLE}" --region "${REGION}" \
  --query 'Table.ProvisionedThroughput.WriteCapacityUnits' --output text)"
if [ "${PROV_TABLE_WRITE}" != "1" ]; then
  echo "[verify] FAIL (issue #1435): ${GSI_PROV_TABLE} table-level WriteCapacityUnits is '${PROV_TABLE_WRITE}' (expected 1 = MinCapacity, not 8 = SeedCapacity)" >&2
  exit 1
fi
echo "[verify] step 4c ok: table-level write capacity created at MinCapacity (${PROV_TABLE_WRITE})"

echo "[verify] step 4f2 (go-to-k/cdkd#7749): a replica read capacity removed from a PROVISIONED table is refused before any call"
RR_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=drop-replica-read ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${RR_LOG}" 2>&1
RR_RC=$?
set -e
if [ "${RR_RC}" -eq 0 ] || ! grep -q "ReadProvisionedThroughputSettings no longer declares a read capacity, but every replica of a PROVISIONED table must declare its read capacity" "${RR_LOG}" \
  || ! grep -q "Nothing was applied to the table; fix the template value" "${RR_LOG}"; then
  tail -30 "${RR_LOG}" | sed 's/^/  /'
  rm -f "${RR_LOG}"
  echo "[verify] FAIL (#7749): removing the replica read capacity was not refused before any call (rc=${RR_RC})" >&2
  exit 1
fi
rm -f "${RR_LOG}"
RR_RECORDED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -c '[.resources | to_entries[] | select(.key | startswith("GsiDeleteRetryTable")) | .value.properties.Replicas[0].ReadProvisionedThroughputSettings.ReadCapacityUnits][0]')"
if [ "${RR_RECORDED}" != "1" ]; then
  echo "[verify] FAIL (#7749): the refused removal changed the record's replica read capacity (got ${RR_RECORDED}, expected 1)" >&2
  exit 1
fi
echo "[verify] step 4f2 ok: refused, and the record keeps the replica read capacity"

echo "[verify] step 4f3 (go-to-k/cdkd#7872): an emptied index write / replica index read capacity is refused before any call"
GT_7872_TABLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '[.resources | to_entries[] | select(.key | startswith("GsiDeleteRetryTable")) | .value.physicalId][0]')"
assert_refused_7872() {
  local mode="$1" rc="$2" log="$3" needle="$4"
  if [ "${rc}" -eq 0 ] || ! grep -qF "${needle}" "${log}" \
    || ! grep -q "Nothing was applied to the table; fix the template value" "${log}"; then
    tail -30 "${log}" | sed 's/^/  /'
    rm -f "${log}"
    echo "[verify] FAIL (#7872): ${mode} was not refused before any call (rc=${rc})" >&2
    exit 1
  fi
  rm -f "${log}"
}
LOG_7872="$(mktemp)"
set +e
CDKD_TEST_UPDATE=drop-index-write ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_7872}" 2>&1
RC_7872=$?
set -e
assert_refused_7872 drop-index-write "${RC_7872}" "${LOG_7872}" \
  'GlobalSecondaryIndexes busyIdx0: WriteProvisionedThroughputSettings cannot be removed from an index of a table that stays PROVISIONED'
LOG_7872="$(mktemp)"
set +e
CDKD_TEST_UPDATE=drop-replica-index-read ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_7872}" 2>&1
RC_7872=$?
set -e
assert_refused_7872 drop-replica-index-read "${RC_7872}" "${LOG_7872}" \
  "Replicas[].GlobalSecondaryIndexes ${REGION}/busyIdx0: ReadProvisionedThroughputSettings no longer declares a read capacity"
IDX_TARGETS_7872="$(aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
  --resource-ids "table/${GT_7872_TABLE}/index/busyIdx0" --region "${REGION}" \
  --query 'length(ScalableTargets[?ScalableDimension==`dynamodb:index:WriteCapacityUnits`])' --output text)"
IDX_READ_7872="$(aws dynamodb describe-table --table-name "${GT_7872_TABLE}" --region "${REGION}" \
  --query 'Table.GlobalSecondaryIndexes[?IndexName==`busyIdx0`].ProvisionedThroughput.ReadCapacityUnits | [0]' --output text)"
if [ "${IDX_TARGETS_7872}" != "1" ] || [ "${IDX_READ_7872}" != "1" ]; then
  echo "[verify] FAIL (#7872): live changed after the refusals (index write targets ${IDX_TARGETS_7872}, expected 1; index read ${IDX_READ_7872}, expected 1)" >&2
  exit 1
fi
echo "[verify] step 4f3 ok: both refused, index write auto-scaling and replica index read kept"

echo "[verify] step 4g (#5570): a declared DisassociationProtectionEnabled on a single-region table is refused before any call"
NEEDLE_DISASSOC='is applied by DynamoDB only to a replica of a multi-Region (MREC) global table'
history_record() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -cS '[.resources | to_entries[] | select(.key | startswith("HistoryTable"))]'
}
RECORD_BEFORE="$(history_record)"
case "${RECORD_BEFORE}" in '[{'*) ;; *) echo "[verify] FAIL (#5570): could not read the HistoryTable record (${RECORD_BEFORE})" >&2; exit 1 ;; esac
set +e
DISASSOC_OUT="$(CDKD_TEST_UPDATE=disassociation-probe ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" 2>&1)"
DISASSOC_RC=$?
set -e
DISASSOC_OUT="$(printf '%s\n' "${DISASSOC_OUT}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${DISASSOC_RC}" = 0 ]; then
  printf '%s\n' "${DISASSOC_OUT}" | tail -40 >&2
  echo "[verify] FAIL (#5570): the deploy declaring DisassociationProtectionEnabled on a single-region table SUCCEEDED; DynamoDB does not apply it there, so cdkd must refuse it" >&2
  exit 1
fi
if ! grep -qF "${NEEDLE_DISASSOC}" <<<"${DISASSOC_OUT}"; then
  printf '%s\n' "${DISASSOC_OUT}" | tail -40 >&2
  echo "[verify] FAIL (#5570): the deploy failed (rc=${DISASSOC_RC}), but not with the single-replica DisassociationProtectionEnabled refusal" >&2
  exit 1
fi
RECORD_AFTER="$(history_record)"
if [ "${RECORD_AFTER}" != "${RECORD_BEFORE}" ]; then
  echo "[verify] FAIL (#5570): the refused deploy changed the HistoryTable record" >&2
  exit 1
fi
DISASSOC_STATUS="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" --query 'Table.TableStatus' --output text)"
[ "${DISASSOC_STATUS}" = "ACTIVE" ] || { echo "[verify] FAIL (#5570): ${TABLE_NAME} is ${DISASSOC_STATUS} after the refused deploy, expected ACTIVE" >&2; exit 1; }
echo "[verify] step 4g ok: refused (rc=${DISASSOC_RC}) naming the single-replica rule; HistoryTable record unchanged, table ACTIVE"

echo "[verify] step 5 (was steps 5/6/7): cdkd deploy with CDKD_TEST_UPDATE=deletion-protection (in-place update — Issue #389)"
# TTL toggle stays last: a structural UpdateTable within ~1h of UpdateTimeToLive hits AWS's TTL
# rate limit.
CDKD_TEST_UPDATE=deletion-protection ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

echo "[verify] step 8: assert DeletionProtectionEnabled is now true on AWS"
DP_ENABLED="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table.DeletionProtectionEnabled' --output text)"
if [ "${DP_ENABLED}" != "True" ] && [ "${DP_ENABLED}" != "true" ]; then
  echo "[verify] FAIL: DeletionProtectionEnabled is '${DP_ENABLED}' on '${TABLE_NAME}' after the deletion-protection UPDATE deploy (expected true)"
  exit 1
fi
echo "[verify] step 8 ok: DeletionProtectionEnabled = ${DP_ENABLED}"

echo "[verify] step 9: cdkd deploy with CDKD_TEST_UPDATE=billing-provisioned (Issue #402 Item C)"
CDKD_TEST_UPDATE=deletion-protection,billing-provisioned ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

echo "[verify] step 10: assert BillingMode is now PROVISIONED on AWS"
BILLING_MODE="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table.BillingModeSummary.BillingMode' --output text)"
if [ "${BILLING_MODE}" != "PROVISIONED" ]; then
  echo "[verify] FAIL: BillingMode is '${BILLING_MODE}' on '${TABLE_NAME}' after the billing-provisioned UPDATE deploy (expected PROVISIONED)"
  exit 1
fi
echo "[verify] step 10 ok: BillingMode = ${BILLING_MODE}"

echo "[verify] step 11: cdkd deploy with CDKD_TEST_UPDATE=autoscaling (Issue #402 Item B — exercises Item A's write-path autoscaling wiring)"
CDKD_TEST_UPDATE=deletion-protection,autoscaling ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

echo "[verify] step 12: assert auto-scaling target + policy are registered on AWS for the WriteCapacityUnits dimension"
WRITE_POLICY_COUNT="$(aws application-autoscaling describe-scaling-policies \
  --service-namespace dynamodb \
  --resource-id "table/${TABLE_NAME}" \
  --scalable-dimension dynamodb:table:WriteCapacityUnits \
  --region "${REGION}" \
  --query 'length(ScalingPolicies[?PolicyType==`TargetTrackingScaling`])' \
  --output text)"
if [ "${WRITE_POLICY_COUNT}" != "1" ]; then
  echo "[verify] FAIL: expected 1 TargetTrackingScaling policy on the WriteCapacityUnits dimension, got '${WRITE_POLICY_COUNT}'"
  exit 1
fi
WRITE_TARGET_VALUE="$(aws application-autoscaling describe-scaling-policies \
  --service-namespace dynamodb \
  --resource-id "table/${TABLE_NAME}" \
  --scalable-dimension dynamodb:table:WriteCapacityUnits \
  --region "${REGION}" \
  --query 'ScalingPolicies[?PolicyType==`TargetTrackingScaling`] | [0].TargetTrackingScalingPolicyConfiguration.TargetValue' \
  --output text)"
case "${WRITE_TARGET_VALUE}" in
  70|70.0)
    echo "[verify] step 12 ok: write autoscaling policy registered, TargetValue=${WRITE_TARGET_VALUE}"
    ;;
  *)
    echo "[verify] FAIL: write autoscaling TargetValue is '${WRITE_TARGET_VALUE}' (expected 70 from Capacity.autoscaled)"
    exit 1
    ;;
esac

echo "[verify] step 12a (Issue #1419): assert the LOCAL replica's read dimension is registered too"
assert_scalable_target "table/${TABLE_NAME}" dynamodb:table:ReadCapacityUnits 5 50 \
  "step 12a local replica read autoscaling"

# Filter projection, not `length(...)`, which the CLI evaluates per page. A failed list must never
# read as "nothing registered".
replica_region_targets() { # $1 = region, $2 = table name
  aws application-autoscaling describe-scalable-targets \
    --service-namespace dynamodb \
    --region "$1" \
    --query "ScalableTargets[?ResourceId=='table/$2' || starts_with(ResourceId, 'table/$2/index/')].[ResourceId, ScalableDimension]" \
    --output text
}
assert_no_replica_region_targets() { # $1 = region, $2 = table name, $3 = label
  local left
  left="$(replica_region_targets "$1" "$2")" || {
    echo "[verify] FAIL (#5581) $3: could not list the scalable targets in $1" >&2
    exit 1
  }
  if [ -n "${left}" ]; then
    echo "[verify] FAIL (#5581) $3: scalable target(s) for table/$2 survived in $1 (the removed replica's table is gone):" >&2
    echo "${left}" >&2
    exit 1
  fi
  echo "[verify] $3 ok (#5581): no scalable target for table/$2 left in $1"
}

if [ "${CDKD_INTEG_MULTI_REGION:-0}" = "1" ]; then
  echo "[verify] step 12b (Item D): cross-region replica round-trip (CDKD_INTEG_MULTI_REGION=1)"
  CDKD_TEST_UPDATE=deletion-protection,autoscaling,cross-region ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

  echo "[verify] step 12c: assert the eu-west-1 replica reaches ACTIVE"
  EU_STATUS="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region eu-west-1 \
    --query 'Table.TableStatus' --output text 2>&1 || echo MISSING)"
  if [ "${EU_STATUS}" != "ACTIVE" ]; then
    echo "[verify] FAIL: cross-region replica eu-west-1 not ACTIVE (got '${EU_STATUS}')"
    exit 1
  fi
  echo "[verify] step 12c ok: eu-west-1 replica = ${EU_STATUS}"

  EU_DISASSOC="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region eu-west-1 \
    --query 'Table.DisassociationProtectionEnabled' --output text)"
  if [ "${EU_DISASSOC}" != "True" ]; then
    echo "[verify] FAIL (#5570): the eu-west-1 replica cdkd added reads DisassociationProtectionEnabled='${EU_DISASSOC}', expected True (the AWS default)" >&2
    exit 1
  fi
  echo "[verify] step 12c (#5570) ok: the added eu-west-1 replica is disassociation-protected by default"

  # 7 differs from the source table's 5 on purpose, so an inherited capacity cannot pass. Poll:
  # the readback is eventually consistent.
  EU_PROV_OVERRIDE=""
  for _ in $(seq 1 30); do
    EU_PROV_OVERRIDE="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
      --query "Table.Replicas[?RegionName=='eu-west-1'].ProvisionedThroughputOverride.ReadCapacityUnits | [0]" \
      --output text)"
    [ "${EU_PROV_OVERRIDE}" = "7" ] && break
    sleep 10
  done
  if [ "${EU_PROV_OVERRIDE}" != "7" ]; then
    echo "[verify] FAIL: eu-west-1 ProvisionedThroughputOverride.ReadCapacityUnits is '${EU_PROV_OVERRIDE}', expected 7 (the replica's declared min capacity)"
    exit 1
  fi
  echo "[verify] step 12c-2 ok: eu-west-1 ProvisionedThroughputOverride = 7"

  echo "[verify] step 12c-3 (Issue #3573): local-replica drift on a multi-region table"
  HISTORY_LID="$(echo "${STATE_JSON}" | python3 -c '
import json, sys
for logical_id, resource in json.load(sys.stdin).get("resources", {}).items():
    if resource.get("resourceType") == "AWS::DynamoDB::GlobalTable" and logical_id.startswith("HistoryTable"):
        print(logical_id)
        break
')"
  if [ -z "${HISTORY_LID}" ]; then
    echo "[verify] FAIL (#3573): no HistoryTable logical id in cdkd state" >&2
    exit 1
  fi
  LOCAL_ARN="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query 'Table.TableArn' --output text)"
  DRIFT_3573_DIR="$(mktemp -d)"
  echo "[verify] step 12c-3 scratch: ${DRIFT_3573_DIR}"
  PROBE_TAG_KEY="cdkd-3573-probe"

  aws dynamodb tag-resource --resource-arn "${LOCAL_ARN}" --region "${REGION}" \
    --tags "Key=${PROBE_TAG_KEY},Value=out-of-band"
  SAW_LOCAL_DRIFT=0
  for _ in $(seq 1 6); do
    set +e
    ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
      > "${DRIFT_3573_DIR}/drift-a.log" 2>&1
    set -e
    if grep -qE "^[[:space:]]+~ ${HISTORY_LID} " "${DRIFT_3573_DIR}/drift-a.log" &&
       grep -qF "${PROBE_TAG_KEY}" "${DRIFT_3573_DIR}/drift-a.log"; then
      SAW_LOCAL_DRIFT=1
      break
    fi
    sleep 10
  done
  aws dynamodb untag-resource --resource-arn "${LOCAL_ARN}" --region "${REGION}" \
    --tag-keys "${PROBE_TAG_KEY}"
  if [ "${SAW_LOCAL_DRIFT}" != "1" ]; then
    echo "[verify] FAIL (#3573 a): an out-of-band tag on the LOCAL replica of ${TABLE_NAME} was not reported by cdkd drift -- the readback still drops the local entry" >&2
    tail -30 "${DRIFT_3573_DIR}/drift-a.log" >&2
    exit 1
  fi
  echo "[verify] step 12c-3 (a) ok: the local replica's out-of-band tag is reported"
  for _ in $(seq 1 30); do
    TAG_LEFT="$(aws dynamodb list-tags-of-resource --resource-arn "${LOCAL_ARN}" --region "${REGION}" \
      --query "Tags[?Key=='${PROBE_TAG_KEY}'].Key" --output text)"
    [ -z "${TAG_LEFT}" ] && break
    sleep 5
  done
  if [ -n "${TAG_LEFT}" ]; then
    echo "[verify] FAIL (#3573): the probe tag ${PROBE_TAG_KEY} is still on ${TABLE_NAME} after untag" >&2
    exit 1
  fi

  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${DRIFT_3573_DIR}/state.json" >/dev/null
  CAPTURED_LOCAL="$(jq -r --arg lid "${HISTORY_LID}" --arg r "${REGION}" \
    '.resources[$lid].observedProperties.Replicas // [] | map(select(.Region == $r)) | length' \
    "${DRIFT_3573_DIR}/state.json")"
  if [ "${CAPTURED_LOCAL}" != "1" ]; then
    echo "[verify] FAIL (#3573 b): the deploy captured ${CAPTURED_LOCAL} local (${REGION}) entries in ${HISTORY_LID}'s observed Replicas, want 1" >&2
    exit 1
  fi
  OTHER_REGIONS="$(jq -r --arg lid "${HISTORY_LID}" --arg r "${REGION}" \
    '[.resources[$lid].observedProperties.Replicas[] | select(.Region != $r) | .Region] | join(",")' \
    "${DRIFT_3573_DIR}/state.json")"
  if [ -z "${OTHER_REGIONS}" ]; then
    echo "[verify] FAIL (#3573 b): ${HISTORY_LID}'s observed Replicas holds no cross-region entry, so there is no legacy shape to build" >&2
    exit 1
  fi
  jq --arg lid "${HISTORY_LID}" --arg r "${REGION}" \
    '.resources[$lid].observedProperties.Replicas |= map(select(.Region != $r))' \
    "${DRIFT_3573_DIR}/state.json" > "${DRIFT_3573_DIR}/state-legacy.json"
  LEGACY_SHAPE="$(jq -r --arg lid "${HISTORY_LID}" --arg r "${REGION}" \
    '[(.resources[$lid].observedProperties.Replicas | map(.Region)),
      (.resources[$lid].observedProperties.Replicas | map(select(.Region == $r)) | length)]
     | "\(.[0] | join(","))|\(.[1])"' "${DRIFT_3573_DIR}/state-legacy.json")"
  if [ "${LEGACY_SHAPE}" != "${OTHER_REGIONS}|0" ]; then
    echo "[verify] FAIL (#3573 b): the legacy baseline is not in the shape the arm needs (got '${LEGACY_SHAPE}', want '${OTHER_REGIONS}|0')" >&2
    exit 1
  fi
  aws s3 cp "${DRIFT_3573_DIR}/state-legacy.json" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
  set +e
  ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    > "${DRIFT_3573_DIR}/drift-b.log" 2>&1
  DRIFT_B_RC=$?
  set -e
  aws s3 cp "${DRIFT_3573_DIR}/state.json" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
  if grep -qE "^[[:space:]]+~ ${HISTORY_LID} " "${DRIFT_3573_DIR}/drift-b.log"; then
    echo "[verify] FAIL (#3573 b): a legacy observed baseline (no local replica entry) drifted against the new readback -- the upgrade phantom was not absorbed" >&2
    tail -30 "${DRIFT_3573_DIR}/drift-b.log" >&2
    exit 1
  fi
  if grep -qE "^[[:space:]]+! ${HISTORY_LID} " "${DRIFT_3573_DIR}/drift-b.log" ||
     grep -qF 'drift unknown' "${DRIFT_3573_DIR}/drift-b.log"; then
    echo "[verify] FAIL (#3573 b): ${HISTORY_LID} was not fully compared, so the absence of a drift row proves nothing" >&2
    tail -30 "${DRIFT_3573_DIR}/drift-b.log" >&2
    exit 1
  fi
  case "${DRIFT_B_RC}" in
    0) B_REPORT='\([0-9]+ resources checked, 0 unsupported\)' ;;
    1) B_REPORT='drift detected on' ;;
    *) B_REPORT='' ;;
  esac
  if [ -z "${B_REPORT}" ] || ! grep -qE "${B_REPORT}" "${DRIFT_3573_DIR}/drift-b.log"; then
    echo "[verify] FAIL (#3573 b): cdkd drift exited ${DRIFT_B_RC} without the report that exit code implies, so the run compared nothing provable" >&2
    tail -30 "${DRIFT_3573_DIR}/drift-b.log" >&2
    exit 1
  fi
  echo "[verify] step 12c-3 (b) ok: a legacy observed baseline compares clean"
  rm -rf "${DRIFT_3573_DIR}"
  DRIFT_3573_DIR=""

  disassoc_live() {
    aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
      --query 'Table.[TableStatus, DisassociationProtectionEnabled]' --output text
  }
  echo "[verify] step 12c-4 (#5570): a declared DisassociationProtectionEnabled=false reaches AWS"
  DISASSOC_LIVE="$(disassoc_live)"
  if [ "${DISASSOC_LIVE}" != "$(printf 'ACTIVE\tTrue')" ]; then
    echo "[verify] FAIL (#5570 precondition): ${TABLE_NAME} in ${REGION} reads '${DISASSOC_LIVE}' before step 12c-4, expected ACTIVE / True (the AWS default)" >&2
    exit 1
  fi
  set +e
  DISASSOC_OUT="$(CDKD_TEST_UPDATE=deletion-protection,autoscaling,cross-region,disassociation-probe ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose 2>&1)"
  DISASSOC_RC=$?
  set -e
  DISASSOC_OUT="$(printf '%s\n' "${DISASSOC_OUT}" | sed $'s/\x1b\\[[0-9;]*m//g')"
  if [ "${DISASSOC_RC}" != 0 ]; then
    printf '%s\n' "${DISASSOC_OUT}" | tail -40 >&2
    echo "[verify] FAIL (#5570): the deploy declaring DisassociationProtectionEnabled=false on the multi-region table failed (rc=${DISASSOC_RC})" >&2
    exit 1
  fi
  NEEDLE_DISASSOC_SENT="Sending UpdateTable DisassociationProtectionEnabled=false to the ${REGION} replica of"
  if ! grep -qF "${NEEDLE_DISASSOC_SENT}" <<<"${DISASSOC_OUT}"; then
    printf '%s\n' "${DISASSOC_OUT}" | tail -40 >&2
    echo "[verify] FAIL (#5570): the deploy succeeded but the --verbose log shows no solo UpdateTable for DisassociationProtectionEnabled" >&2
    exit 1
  fi
  DISASSOC_LIVE="$(disassoc_live)"
  if [ "${DISASSOC_LIVE}" != "$(printf 'ACTIVE\tFalse')" ]; then
    echo "[verify] FAIL (#5570): ${TABLE_NAME} in ${REGION} reads '${DISASSOC_LIVE}' after the deploy, expected ACTIVE / False" >&2
    exit 1
  fi
  EU_DISASSOC="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region eu-west-1 \
    --query 'Table.DisassociationProtectionEnabled' --output text)"
  [ "${EU_DISASSOC}" = "True" ] || { echo "[verify] FAIL (#5570): the eu-west-1 replica reads '${EU_DISASSOC}' after a write to ${REGION} only, expected True" >&2; exit 1; }
  echo "[verify] step 12c-4 ok: ${REGION} reads ACTIVE / False, eu-west-1 still True"

  echo "[verify] step 12c-5 (#5570): removing the member sends nothing, and the replica keeps its setting"
  set +e
  DISASSOC_RM_OUT="$(CDKD_TEST_UPDATE=deletion-protection,autoscaling,cross-region ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" 2>&1)"
  DISASSOC_RM_RC=$?
  set -e
  DISASSOC_RM_OUT="$(printf '%s\n' "${DISASSOC_RM_OUT}" | sed $'s/\x1b\\[[0-9;]*m//g')"
  if [ "${DISASSOC_RM_RC}" != 0 ]; then
    printf '%s\n' "${DISASSOC_RM_OUT}" | tail -40 >&2
    echo "[verify] FAIL (#5570): the deploy removing DisassociationProtectionEnabled failed (rc=${DISASSOC_RM_RC})" >&2
    exit 1
  fi
  NEEDLE_DISASSOC_KEPT="DisassociationProtectionEnabled was removed from the ${REGION} replica"
  if ! grep -qF "${NEEDLE_DISASSOC_KEPT}" <<<"${DISASSOC_RM_OUT}"; then
    printf '%s\n' "${DISASSOC_RM_OUT}" | tail -40 >&2
    echo "[verify] FAIL (#5570): the deploy removing DisassociationProtectionEnabled did not warn that the replica keeps it" >&2
    exit 1
  fi
  DISASSOC_LIVE="$(disassoc_live)"
  if [ "${DISASSOC_LIVE}" != "$(printf 'ACTIVE\tFalse')" ]; then
    echo "[verify] FAIL (#5570): ${TABLE_NAME} reads '${DISASSOC_LIVE}' after the removal, expected ACTIVE / False (kept)" >&2
    exit 1
  fi
  echo "[verify] step 12c-5 ok: removal warned and ${REGION} kept False"

  # AWS refuses to remove a deletion-protected replica and cdkd must not auto-disable it, so the
  # template turns protection off first.
  echo "[verify] step 12c-6 (#5355): turn the eu-west-1 replica's deletion protection off before removing it"
  CDKD_TEST_UPDATE=deletion-protection,autoscaling,cross-region,replica-unprotected ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose
  EU_DPE="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region eu-west-1 \
    --query 'Table.DeletionProtectionEnabled' --output text)"
  if [ "${EU_DPE}" != "False" ]; then
    echo "[verify] FAIL (#5355): the eu-west-1 replica reads DeletionProtectionEnabled='${EU_DPE}' after the deploy that turns it off, expected False" >&2
    exit 1
  fi
  echo "[verify] step 12c-6 ok: eu-west-1 replica DeletionProtectionEnabled = False"

  # DynamoDB itself registers the replica's WRITE target and may lag replica ACTIVE; without
  # waiting, step 12e0 passes vacuously.
  echo "[verify] step 12c-7 (#5581): the eu-west-1 replica table has a WriteCapacityUnits scalable target before its removal"
  EU_WRITE_TARGET=""
  for _ in $(seq 1 18); do
    EU_TARGETS="$(replica_region_targets eu-west-1 "${TABLE_NAME}")" || {
      echo "[verify] FAIL (#5581) step 12c-7: could not list the scalable targets in eu-west-1" >&2
      exit 1
    }
    EU_WRITE_TARGET="$(printf '%s\n' "${EU_TARGETS}" | grep -F 'dynamodb:table:WriteCapacityUnits' || true)"
    [ -n "${EU_WRITE_TARGET}" ] && break
    sleep 10
  done
  if [ -z "${EU_WRITE_TARGET}" ]; then
    echo "[verify] FAIL (#5581): no dynamodb:table:WriteCapacityUnits target for table/${TABLE_NAME} in eu-west-1 after ~3 min, so step 12e0 could not tell a fixed removal from a broken one (did DynamoDB stop registering replica write targets?)" >&2
    exit 1
  fi
  echo "[verify] step 12c-7 ok: ${EU_WRITE_TARGET}"

  echo "[verify] step 12d: remove the eu-west-1 replica"
  CDKD_TEST_UPDATE=deletion-protection,autoscaling ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

  echo "[verify] step 12e: assert the eu-west-1 replica is gone (DescribeTable → RNF)"
  # The regional replica can stay DELETING for minutes after leaving Replicas[]; only
  # ResourceNotFoundException counts as gone.
  EU_GONE=0
  for i in $(seq 1 60); do
    EU_ERR="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region eu-west-1 2>&1 >/dev/null || true)"
    if [ -z "${EU_ERR}" ]; then
      sleep 10
      continue
    fi
    case "${EU_ERR}" in
      *ResourceNotFoundException*|*"Requested resource not found"*)
        EU_GONE=1
        echo "[verify] step 12e: eu-west-1 DescribeTable returned RNF after ~$((i * 10))s"
        break
        ;;
      *)
        echo "[verify] step 12e: transient error from eu-west-1 DescribeTable, retrying: ${EU_ERR}"
        sleep 10
        ;;
    esac
  done
  if [ "${EU_GONE}" != "1" ]; then
    echo "[verify] FAIL: cross-region replica eu-west-1 still exists (or DescribeTable kept erroring transiently) after ~10 min of polling"
    exit 1
  fi
  echo "[verify] step 12e ok: eu-west-1 replica removed (DescribeTable returns RNF)"

  echo "[verify] step 12e0 (#5581): the removed replica left no scalable target in eu-west-1"
  assert_no_replica_region_targets eu-west-1 "${TABLE_NAME}" "step 12e0"

  # Only ADD replicas here: removing one from a live table arms DynamoDB's 24h source-region
  # delete lock.
  if [ -z "${OD_REPLICA_TABLE}" ]; then
    echo "[verify] FAIL: no OnDemandReplicaTable AWS::DynamoDB::GlobalTable resource in cdkd state"
    exit 1
  fi

  od_override_from_source() {
    aws dynamodb describe-table --table-name "${OD_REPLICA_TABLE}" --region "${REGION}" \
      --query "Table.Replicas[?RegionName=='eu-west-1'].OnDemandThroughputOverride.MaxReadRequestUnits | [0]" \
      --output text
  }
  od_override_from_replica() {
    aws dynamodb describe-table --table-name "${OD_REPLICA_TABLE}" --region eu-west-1 \
      --query 'Table.OnDemandThroughput.MaxReadRequestUnits' --output text
  }
  OD_LAST_SRC=""
  OD_LAST_REP=""
  wait_od_override() { # $1 = expected value -> 0 when both sides agree
    for _ in $(seq 1 60); do
      OD_LAST_SRC="$(od_override_from_source 2>/dev/null || true)"
      OD_LAST_REP="$(od_override_from_replica 2>/dev/null || true)"
      if [ "${OD_LAST_SRC}" = "$1" ] && [ "${OD_LAST_REP}" = "$1" ]; then
        return 0
      fi
      sleep 10
    done
    return 1
  }

  echo "[verify] step 12e1 (Issue #1512): add the eu-west-1 replica WITH an on-demand ceiling (20)"
  CDKD_TEST_UPDATE=deletion-protection,autoscaling,cross-region-ondemand ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose
  if ! wait_od_override 20; then
    echo "[verify] FAIL: eu-west-1 OnDemandThroughputOverride is source='${OD_LAST_SRC}' replica='${OD_LAST_REP}', expected 20 on both"
    echo "[verify]       (pre-(#1503) the addReplica call dropped the override entirely and the replica inherited the source default)"
    exit 1
  fi
  echo "[verify] step 12e1 ok: addReplica sent OnDemandThroughputOverride = 20"

  echo "[verify] step 12e2 (Issue #1512): CHANGE the ceiling 20 -> 40 (replica-modify action)"
  CDKD_TEST_UPDATE=deletion-protection,autoscaling,cross-region-ondemand-changed ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose
  if ! wait_od_override 40; then
    echo "[verify] FAIL: eu-west-1 OnDemandThroughputOverride is source='${OD_LAST_SRC}' replica='${OD_LAST_REP}', expected 40 after the change round"
    exit 1
  fi
  echo "[verify] step 12e2 ok: the Update action applied OnDemandThroughputOverride = 40"

  echo "[verify] step 12e3 (Issue #1512, go-to-k/cdkd#7749): DROP the ceiling — the override must be CLEARED"
  OD_DROP_LOG="$(mktemp)"
  CDKD_TEST_UPDATE=deletion-protection,autoscaling,cross-region-ondemand-dropped ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose 2>&1 | tee "${OD_DROP_LOG}"
  OD_CLEARED=0
  for _ in $(seq 1 60); do
    OD_LAST_SRC="$(od_override_from_source 2>/dev/null || true)"
    OD_LAST_REP="$(od_override_from_replica 2>/dev/null || true)"
    if [ "${OD_LAST_SRC}" = "None" ] && [ -n "${OD_LAST_REP}" ] && [ "${OD_LAST_REP}" != "40" ]; then
      OD_CLEARED=1
      break
    fi
    sleep 10
  done
  if [ "${OD_CLEARED}" != "1" ]; then
    rm -f "${OD_DROP_LOG}"
    echo "[verify] FAIL: go-to-k/cdkd#7749 — dropping the ceiling did not clear the override (source='${OD_LAST_SRC}' replica='${OD_LAST_REP}'), as CloudFormation does"
    exit 1
  fi
  if grep -q "STILL IN EFFECT" "${OD_DROP_LOG}"; then
    rm -f "${OD_DROP_LOG}"
    echo "[verify] FAIL: go-to-k/cdkd#7749 — cdkd still warned that the dropped override stays in effect"
    exit 1
  fi
  rm -f "${OD_DROP_LOG}"
  echo "[verify] step 12e3 ok: dropped override cleared (source='${OD_LAST_SRC}' replica='${OD_LAST_REP}')"

  OD_MODE_SUFFIX=",cross-region-ondemand-dropped"

  # Wait for table and replica: the table reads ACTIVE while a replica is UPDATING, and destroy
  # then fails with ResourceInUseException.
  echo "[verify] step 12e4 (Issue #1512): wait for the on-demand table + replica to settle"
  OD_SETTLED=0
  for i in $(seq 1 60); do
    OD_TBL_STATUS="$(aws dynamodb describe-table --table-name "${OD_REPLICA_TABLE}" \
      --region "${REGION}" --query 'Table.TableStatus' --output text)"
    OD_REP_STATUSES="$(aws dynamodb describe-table --table-name "${OD_REPLICA_TABLE}" \
      --region "${REGION}" --query "join(' ', Table.Replicas[].ReplicaStatus || \`[]\`)" --output text)"
    # An empty replica list must not count as settled: it means the replica was deleted.
    case "${OD_TBL_STATUS}:${OD_REP_STATUSES}" in
      ACTIVE:ACTIVE)
        OD_SETTLED=1
        echo "[verify] step 12e4: settled after ~$((i * 10))s (table=${OD_TBL_STATUS} replicas=${OD_REP_STATUSES:-none})"
        break
        ;;
    esac
    sleep 10
  done
  if [ "${OD_SETTLED}" != "1" ]; then
    echo "[verify] FAIL: on-demand table did not settle (table='${OD_TBL_STATUS}' replicas='${OD_REP_STATUSES}') — destroy would hit ResourceInUseException"
    exit 1
  fi
  echo "[verify] step 12e4 ok: on-demand table + replica ACTIVE"
else
  echo "[verify] (skipping Item D — set CDKD_INTEG_MULTI_REGION=1 to opt into the cross-region scenario)"
fi

echo "[verify] step 12f (was steps 5/6): cdkd deploy with CDKD_TEST_UPDATE=ttl,tags (in-place update)"
CDKD_TEST_UPDATE=deletion-protection,autoscaling,ttl,tags${OD_MODE_SUFFIX} ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

echo "[verify] step 12g: assert TTL is now ENABLED and UpdateTest tag is present"
TTL_STATUS="$(aws dynamodb describe-time-to-live --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'TimeToLiveDescription.TimeToLiveStatus' --output text)"
if [ "${TTL_STATUS}" != "ENABLED" ] && [ "${TTL_STATUS}" != "ENABLING" ]; then
  echo "[verify] FAIL: TimeToLive on '${TABLE_NAME}' is '${TTL_STATUS}' after the UPDATE deploy (expected ENABLED / ENABLING)"
  exit 1
fi
echo "[verify] step 12g ok: TTL = ${TTL_STATUS}"

TABLE_ARN="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table.TableArn' --output text)"
TAG_VALUE="$(aws dynamodb list-tags-of-resource --resource-arn "${TABLE_ARN}" --region "${REGION}" \
  --query "Tags[?Key=='UpdateTest'].Value | [0]" --output text)"
if [ "${TAG_VALUE}" != "true" ]; then
  echo "[verify] FAIL: UpdateTest tag was not applied (got '${TAG_VALUE}')"
  exit 1
fi
echo "[verify] step 12g ok: UpdateTest tag present"

echo "[verify] step 12g-6609: the local replica's baseline Tags hold UpdateTest, and drift --revert restores an out-of-band untag in place"
GT6609_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
GT6609_LID="$(jq -r --arg n "${TABLE_NAME}" '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::DynamoDB::GlobalTable" and .value.physicalId == $n) | .key]
  | if length == 1 then .[0] else "" end' <<<"${GT6609_STATE}")"
if [ -z "${GT6609_LID}" ]; then
  echo "[verify] FAIL (#6609): expected exactly one GlobalTable record holding ${TABLE_NAME}" >&2
  exit 1
fi
gt6609_baseline_tags() { # the local replica's user tags in the observed baseline, sorted
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c --arg id "${GT6609_LID}" --arg r "${REGION}" \
    '[.resources[$id].observedProperties.Replicas[]? | select(.Region == $r) | .Tags // []] | first // null
     | if . == null then null else map(select(.Key | startswith("aws:") | not)) | sort_by(.Key) end'
}
gt6609_live_tags() {
  aws dynamodb list-tags-of-resource --resource-arn "${TABLE_ARN}" --region "${REGION}" --output json \
    | jq -c '.Tags | map(select(.Key | startswith("aws:") | not)) | sort_by(.Key)'
}
gt6609_await_live() { # $1 = jq predicate over the sorted user tags, $2 = label; 3 reads in a row
  local seen=0 got=""
  for _ in $(seq 1 30); do
    got="$(gt6609_live_tags 2>/dev/null)" || got="read-failed"
    if [ "${got}" != read-failed ] && jq -e "$1" <<<"${got}" >/dev/null; then seen=$((seen + 1)); else seen=0; fi
    [ "${seen}" -ge 3 ] && return 0
    sleep 2
  done
  echo "[verify] FAIL (#6609): $2: the live tags never matched $1 (last: ${got})" >&2
  exit 1
}
GT6609_HAS_PROBE='any(.[]; .Key == "UpdateTest" and .Value == "true")'
GT6609_BASE="$(gt6609_baseline_tags)"
if ! jq -e "${GT6609_HAS_PROBE}" <<<"${GT6609_BASE}" >/dev/null 2>&1; then
  echo "[verify] FAIL (#6609): the local replica's baseline Tags lack UpdateTest=true (got ${GT6609_BASE}): the pre-write tags were recorded" >&2
  exit 1
fi
GT6609_LIVE="$(gt6609_live_tags)"
if [ "${GT6609_BASE}" != "${GT6609_LIVE}" ]; then
  echo "[verify] FAIL (#6609): the local replica's baseline Tags ${GT6609_BASE} differ from the live ${GT6609_LIVE}" >&2
  exit 1
fi
echo "[verify] step 12g-6609 ok: baseline Tags = live Tags = ${GT6609_BASE}"

aws dynamodb untag-resource --resource-arn "${TABLE_ARN}" --region "${REGION}" --tag-keys UpdateTest >/dev/null
gt6609_await_live "${GT6609_HAS_PROBE} | not" "after the out-of-band untag"
set +e
GT6609_DRIFT="$(${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)"
set -e
# Only this table may have drifted: --revert pushes every drifted resource.
GT6609_DRIFTED="$(jq -c '[.[].drifted[].logicalId] | unique' <<<"${GT6609_DRIFT}")" || {
  echo "[verify] FAIL (#6609): could not parse cdkd drift --json" >&2
  printf '%s\n' "${GT6609_DRIFT}" >&2
  exit 1
}
if [ "${GT6609_DRIFTED}" != "[\"${GT6609_LID}\"]" ]; then
  echo "[verify] FAIL (#6609): expected drift on ${GT6609_LID} alone, got ${GT6609_DRIFTED}" >&2
  printf '%s\n' "${GT6609_DRIFT}" >&2
  exit 1
fi
# Replica Tags drift is reported on the `Replicas` path, since the replica list is compared as a
# whole.
if ! jq -e --arg id "${GT6609_LID}" '
  [.[].drifted[] | select(.logicalId == $id) | .changes[]
    | select((.path | test("Tags"))
      or ((.path | test("^Replicas")) and
          (([.stateValue[]? | .Tags] | tojson) != ([.awsValue[]? | .Tags] | tojson))))]
  | length > 0' \
  <<<"${GT6609_DRIFT}" >/dev/null; then
  echo "[verify] FAIL (#6609): drift on ${GT6609_LID} does not name a Tags path" >&2
  printf '%s\n' "${GT6609_DRIFT}" >&2
  exit 1
fi
GT6609_DIR="$(mktemp -d)"
revert_identity_snapshot "${GT6609_DIR}/ids-before" "${STACK}" "${GT6609_LID}" || exit 1
GT6609_RC=0
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes \
  >"${GT6609_DIR}/revert.log" 2>&1 || GT6609_RC=$?
revert_identity_verify "${GT6609_DIR}/ids-before" "${GT6609_DIR}/ids-after" 1 "${GT6609_DIR}/revert.log" || exit 1
if [ "${GT6609_RC}" -ne 0 ]; then
  echo "[verify] FAIL (#6609): cdkd drift --revert exited ${GT6609_RC}" >&2
  cat "${GT6609_DIR}/revert.log" >&2
  exit 1
fi
rm -rf "${GT6609_DIR}"
gt6609_await_live "${GT6609_HAS_PROBE}" "after drift --revert"
set +e
GT6609_AFTER="$(${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)"
set -e
if ! jq -e --arg id "${GT6609_LID}" '([.[].clean[] | select(.logicalId == $id)] | length) == 1 and ([.[].drifted[]] | length) == 0' \
  <<<"${GT6609_AFTER}" >/dev/null; then
  echo "[verify] FAIL (#6609): the stack is not drift-clean after --revert" >&2
  printf '%s\n' "${GT6609_AFTER}" >&2
  exit 1
fi
echo "[verify] step 12g-6609 ok: --revert restored UpdateTest on the same table; drift clean"

echo "[verify] step 13: cdkd deploy with CDKD_TEST_UPDATE=ttl,tags (structural teardown — flip deletion-protection back to false, flip BillingMode back to PAY_PER_REQUEST, tear down autoscaling)"
# Keep ttl,tags on: DynamoDB rate-limits TTL updates, so disabling it this soon after enabling
# fails.
CDKD_TEST_UPDATE=ttl,tags${OD_MODE_SUFFIX} ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

echo "[verify] step 13b: cdkd deploy with drop-gsi-ondemand-limits (issue #1423 — REMOVING a per-GSI on-demand limit must RESET it, not no-op)"
CDKD_TEST_UPDATE=ttl,tags,drop-gsi-ondemand-limits${OD_MODE_SUFFIX} ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

# A reset limit reads back as absent, not -1. Assert the index exists first: `| [0]` on a missing
# index also answers None.
OD_IDX="$(aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}" \
  --query "length(Table.GlobalSecondaryIndexes[?IndexName=='byOwner'])" --output text)"
if [ "${OD_IDX}" != "1" ]; then
  echo "FAIL: byOwner index missing after the drop-limits update (count=${OD_IDX})" >&2
  exit 1
fi
OD_WRITE="$(aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='byOwner'].OnDemandThroughput.MaxWriteRequestUnits | [0]" --output text)"
OD_READ="$(aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='byOwner'].OnDemandThroughput.MaxReadRequestUnits | [0]" --output text)"
if [ "${OD_WRITE}" != "None" ] || [ "${OD_READ}" != "50" ]; then
  echo "FAIL: issue #1423 — expected write=None (reset) / read=50 (kept), got write=${OD_WRITE} / read=${OD_READ}" >&2
  exit 1
fi
echo "    per-GSI write limit reset (absent) and read limit kept at 50, issue #1423 closed"

echo "[verify] step 13c: cdkd deploy with drop-table-ondemand-limit (issue #1434 — the TABLE-level sibling of #1423)"
TBL_WRITE_BEFORE="$(aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput.MaxWriteRequestUnits' --output text)"
if [ "${TBL_WRITE_BEFORE}" != "200" ]; then
  echo "FAIL: issue #1434 precondition — expected table-level write ceiling 200 before the drop, got ${TBL_WRITE_BEFORE}" >&2
  exit 1
fi

CDKD_TEST_UPDATE=ttl,tags,drop-gsi-ondemand-limits,drop-table-ondemand-limit${OD_MODE_SUFFIX} ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

TBL_WRITE_AFTER="$(aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput.MaxWriteRequestUnits' --output text)"
if [ "${TBL_WRITE_AFTER}" != "None" ]; then
  echo "FAIL: issue #1434 — expected the table-level write ceiling to reset to absent, got ${TBL_WRITE_AFTER}" >&2
  exit 1
fi
TBL_READ_AFTER="$(aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput.MaxReadRequestUnits' --output text)"
if [ "${TBL_READ_AFTER}" != "100" ]; then
  echo "FAIL: issue #1434 — the untouched table-level READ ceiling should still be 100, got ${TBL_READ_AFTER}" >&2
  exit 1
fi
echo "    table-level write ceiling reset (absent), read ceiling kept at 100, issue #1434 closed"

echo "[verify] step 13d: cdkd deploy with drop-table-ondemand-read-limit (issue #1436 — the READ half of the same pair)"
CDKD_TEST_UPDATE=ttl,tags,drop-gsi-ondemand-limits,drop-table-ondemand-limit,drop-table-ondemand-read-limit${OD_MODE_SUFFIX} ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

TBL_READ_DROPPED="$(aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput.MaxReadRequestUnits' --output text)"
if [ "${TBL_READ_DROPPED}" != "None" ]; then
  echo "FAIL: issue #1436 — expected the table-level read ceiling to reset to absent, got ${TBL_READ_DROPPED}" >&2
  exit 1
fi
echo "    table-level read ceiling reset (absent), issue #1436 closed"

echo "[verify] step 13e: cdkd deploy with gsi-billing-flip (issue #1421 — PAY_PER_REQUEST -> PROVISIONED on a table WITH GSIs)"
CDKD_TEST_UPDATE=ttl,tags,drop-gsi-ondemand-limits,drop-table-ondemand-limit,drop-table-ondemand-read-limit,gsi-billing-flip${OD_MODE_SUFFIX} ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

FLIP_BILLING_AFTER="$(aws dynamodb describe-table --table-name "${GSI_FLIP_TABLE}" --region "${REGION}" \
  --query 'Table.BillingModeSummary.BillingMode' --output text)"
if [ "${FLIP_BILLING_AFTER}" != "PROVISIONED" ]; then
  echo "FAIL: issue #1421 — expected PROVISIONED after the flip, got ${FLIP_BILLING_AFTER}" >&2
  exit 1
fi
# Poll: the table can read ACTIVE while the dropped index is still DELETING.
FLIP_IDX_AFTER=""
for _ in $(seq 1 36); do
  FLIP_IDX_AFTER="$(aws dynamodb describe-table --table-name "${GSI_FLIP_TABLE}" --region "${REGION}" \
    --query "join(' ', sort(Table.GlobalSecondaryIndexes[].IndexName || \`[]\`))" --output text)"
  if [ "${FLIP_IDX_AFTER}" = "flipKeep" ]; then
    break
  fi
  sleep 5
done
if [ "${FLIP_IDX_AFTER}" != "flipKeep" ]; then
  echo "FAIL: issue #1421 — expected only 'flipKeep' to survive the flip (waited 180s), got '${FLIP_IDX_AFTER}'" >&2
  exit 1
fi
FLIP_KEEP_READ="$(gsi_field "${GSI_FLIP_TABLE}" flipKeep ProvisionedThroughput.ReadCapacityUnits)"
FLIP_KEEP_WRITE="$(gsi_field "${GSI_FLIP_TABLE}" flipKeep ProvisionedThroughput.WriteCapacityUnits)"
# A PAY_PER_REQUEST to PROVISIONED flip sets the surviving index's write capacity to SeedCapacity
# (5), not MinCapacity (2).
if [ "${FLIP_KEEP_READ}" != "3" ] || [ "${FLIP_KEEP_WRITE}" != "5" ]; then
  echo "FAIL: issue #1421 — expected flipKeep read=3 / write=5 (SeedCapacity) after the flip, got read=${FLIP_KEEP_READ} / write=${FLIP_KEEP_WRITE}" >&2
  exit 1
fi
FLIP_TABLE_WRITE="$(aws dynamodb describe-table --table-name "${GSI_FLIP_TABLE}" --region "${REGION}" \
  --query 'Table.ProvisionedThroughput.WriteCapacityUnits' --output text)"
if [ "${FLIP_TABLE_WRITE}" != "6" ]; then
  echo "FAIL: issue #1421 — expected table-level write seed 6 after the flip, got ${FLIP_TABLE_WRITE}" >&2
  exit 1
fi
echo "    billing flip with GSIs succeeded, dropped index gone, seed capacities applied, issue #1421 closed"

echo "[verify] step 13f: cdkd deploy with unresolvable-capacity (issue #1511 / #7897 — a DECLARED capacity that resolves to a non-integer string is REFUSED at create, as CloudFormation refuses it)"
UNRESOLVABLE_TABLES_BEFORE="$(aws dynamodb list-tables --region "${REGION}" --query "length(TableNames[?starts_with(@, '${STACK}-')])" --output text </dev/null)"
UNRESOLVABLE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=ttl,tags,drop-gsi-ondemand-limits,drop-table-ondemand-limit,drop-table-ondemand-read-limit,gsi-billing-flip,unresolvable-capacity${OD_MODE_SUFFIX} \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${UNRESOLVABLE_LOG}" 2>&1
UNRESOLVABLE_RC=$?
set -e
tail -30 "${UNRESOLVABLE_LOG}" | sed 's/^/  /' || true
if [ "${UNRESOLVABLE_RC}" -eq 0 ]; then
  rm -f "${UNRESOLVABLE_LOG}"
  echo "FAIL: issue #8133 — the non-integer read capacity deployed (exit 0); CloudFormation refuses it" >&2
  exit 1
fi
if ! grep -F "#/Replicas[0].ReadProvisionedThroughputSettings.ReadCapacityUnits: expected type: Integer, found: String (CloudFormation refuses it too)" "${UNRESOLVABLE_LOG}" \
    | grep -q "UnresolvableCapacityTable"; then
  rm -f "${UNRESOLVABLE_LOG}"
  echo "FAIL: issue #8133 — the deploy failed, but not with the schema-type refusal of UnresolvableCapacityTable Replicas[0] ReadCapacityUnits" >&2
  exit 1
fi
rm -f "${UNRESOLVABLE_LOG}"

UNRESOLVABLE_TABLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("UnresolvableCapacityTable"):
        print(logical_id, resource.get("physicalId"))
')"
if [ -n "${UNRESOLVABLE_TABLE}" ]; then
  echo "FAIL: issue #8133 — the refused table is in cdkd state: ${UNRESOLVABLE_TABLE}" >&2
  exit 1
fi
UNRESOLVABLE_TABLES_AFTER="$(aws dynamodb list-tables --region "${REGION}" --query "length(TableNames[?starts_with(@, '${STACK}-')])" --output text </dev/null)"
if [ "${UNRESOLVABLE_TABLES_AFTER}" != "${UNRESOLVABLE_TABLES_BEFORE}" ]; then
  echo "FAIL: issue #8133 — the refused deploy changed the stack's table count in AWS (${UNRESOLVABLE_TABLES_BEFORE} -> ${UNRESOLVABLE_TABLES_AFTER})" >&2
  exit 1
fi
echo "    non-integer read capacity refused at create (CloudFormation parity), nothing in state or AWS, issue #8133 closed"

echo "[verify] step 13f2: stream-state-junk — refused on the template path (#3740); on a REVERT a SKIPPED StreamSpecification must record the PREVIOUS value (#1653)"
STREAM_MODES="ttl,tags,drop-gsi-ondemand-limits,drop-table-ondemand-limit,drop-table-ondemand-read-limit,gsi-billing-flip${OD_MODE_SUFFIX}"

STREAM_ARN_BEFORE="$(aws dynamodb describe-table --table-name "${STREAM_RECOVERY_TABLE}" --region "${REGION}" \
  --query 'Table.LatestStreamArn' --output text)"
STREAM_VIEW_BEFORE="$(aws dynamodb describe-table --table-name "${STREAM_RECOVERY_TABLE}" --region "${REGION}" \
  --query 'Table.StreamSpecification.StreamViewType' --output text)"
if [ "${STREAM_VIEW_BEFORE}" != "KEYS_ONLY" ]; then
  echo "FAIL: issue #1653 precondition — StreamRecoveryTable should start with a KEYS_ONLY stream, got '${STREAM_VIEW_BEFORE}'" >&2
  exit 1
fi

REFUSE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${STREAM_MODES},stream-state-junk" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${REFUSE_LOG}" 2>&1
REFUSE_RC=$?
set -e
check_template_refusal "${REFUSE_LOG}" "${REFUSE_RC}" \
  "GlobalTable StreamRecoveryTable: .*StreamSpecification must be an object"
if [ "$(aws dynamodb describe-table --table-name "${STREAM_RECOVERY_TABLE}" --region "${REGION}" \
  --query 'Table.LatestStreamArn' --output text)" != "${STREAM_ARN_BEFORE}" ]; then
  echo "FAIL: issue #3740 — the refused deploy changed the live stream" >&2
  exit 1
fi
STAGE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${STREAM_MODES},revert-probe,inject-fail" \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${STAGE_LOG}" 2>&1
STAGE_RC=$?
set -e
doctor_gt_journal "${STAGE_LOG}" "${STAGE_RC}" \
  "ops('StreamRecoveryTable')['StreamSpecification'] = '${REGION}-x'"
STREAM_JUNK_LOG="$(mktemp)"
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1 | tee "${STREAM_JUNK_LOG}"

if ! grep -q "GlobalTable StreamRecoveryTable: .*StreamSpecification must be an object" "${STREAM_JUNK_LOG}"; then
  echo "FAIL: issue #1653 — cdkd did not report the malformed desired StreamSpecification on StreamRecoveryTable" >&2
  grep -i "StreamSpecification" "${STREAM_JUNK_LOG}" >&2 || echo "  (no StreamSpecification diagnostic at all)" >&2
  exit 1
fi
if ! grep -q "stream configuration is left untouched for this update" "${STREAM_JUNK_LOG}"; then
  echo "FAIL: issue #1653 — the warning did not announce that the block was SKIPPED" >&2
  exit 1
fi
rm -f "${STREAM_JUNK_LOG}"

stream_spec_recorded() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("StreamRecoveryTable"):
        props = resource.get("properties", {})
        if "StreamSpecification" not in props:
            print("<absent>")
        else:
            print(json.dumps(props["StreamSpecification"], sort_keys=True))
        break
'
}
STREAM_RECORDED="$(stream_spec_recorded)"
if [ "${STREAM_RECORDED}" != '{"StreamViewType": "KEYS_ONLY"}' ]; then
  echo "FAIL: issue #1653 — state must record the PREVIOUS StreamSpecification, got ${STREAM_RECORDED}" >&2
  exit 1
fi

STREAM_VIEW_AFTER="$(aws dynamodb describe-table --table-name "${STREAM_RECOVERY_TABLE}" --region "${REGION}" \
  --query 'Table.StreamSpecification.StreamViewType' --output text)"
STREAM_ARN_AFTER="$(aws dynamodb describe-table --table-name "${STREAM_RECOVERY_TABLE}" --region "${REGION}" \
  --query 'Table.LatestStreamArn' --output text)"
if [ "${STREAM_VIEW_AFTER}" != "KEYS_ONLY" ] || [ "${STREAM_ARN_AFTER}" != "${STREAM_ARN_BEFORE}" ]; then
  echo "FAIL: issue #1653 — the skipped update must leave the live stream alone: view=${STREAM_VIEW_AFTER} (expected KEYS_ONLY), arn=${STREAM_ARN_AFTER} (expected ${STREAM_ARN_BEFORE})" >&2
  exit 1
fi
echo "    skipped StreamSpecification recorded as the PREVIOUS value, live stream untouched"

echo "[verify] step 13f2b: issue #1653 — the CORRECTED template is a NO-OP against the recorded value"
# Use `diff`, not `drift`: drift compares the live observed baseline, so it passes vacuously; the
# fix writes `properties`.
DIFF_JSON="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${STREAM_MODES}" \
  ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" --json > "${DIFF_JSON}" 2>/dev/null
DIFF_RC=$?
set -e
DIFF_VERDICT="$(python3 -c '
import json, sys
try:
    payload = json.load(open(sys.argv[1]))
except Exception as exc:  # noqa: BLE001 - any parse failure is undetermined
    print("undetermined: %s" % exc)
    sys.exit(0)
if not isinstance(payload, list) or not payload:
    print("undetermined: empty diff payload")
    sys.exit(0)
for node in payload:
    for change in node.get("changes", []):
        if change.get("logicalId", "").startswith("StreamRecoveryTable"):
            print("changed: %s" % json.dumps(change))
            sys.exit(0)
print("no-change")
' "${DIFF_JSON}")"
rm -f "${DIFF_JSON}"
if [ "${DIFF_VERDICT}" != "no-change" ]; then
  echo "FAIL: issue #1653 — the corrected template must diff clean against the recorded PREVIOUS value: ${DIFF_VERDICT} (cdkd diff exit ${DIFF_RC})" >&2
  exit 1
fi
echo "    corrected template is a no-op against the recorded value, issue #1653 closed"

echo "[verify] step 13f3: issue #1653 review (A2) — a MALFORMED previous side must be DROPPED, not copied into state"
STAGE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${STREAM_MODES},revert-probe,inject-fail" \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${STAGE_LOG}" 2>&1
STAGE_RC=$?
set -e
doctor_gt_journal "${STAGE_LOG}" "${STAGE_RC}" \
  "ops('StreamRecoveryTable')['StreamSpecification'] = '${REGION}-x'"
STATE_PATCH="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
patched = False
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("StreamRecoveryTable"):
        resource.setdefault("properties", {})["StreamSpecification"] = ""
        patched = True
        break
if not patched:
    sys.stderr.write("no StreamRecoveryTable in state to patch\n")
    sys.exit(1)
json.dump(state, sys.stdout)
' > "${STATE_PATCH}"
aws s3 cp "${STATE_PATCH}" "s3://${STATE_BUCKET}/${STATE_KEY}"
rm -f "${STATE_PATCH}"

STREAM_JUNK2_LOG="$(mktemp)"
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1 | tee "${STREAM_JUNK2_LOG}"
if ! grep -q "GlobalTable StreamRecoveryTable: .*StreamSpecification must be an object" "${STREAM_JUNK2_LOG}"; then
  echo "FAIL: issue #1653 (A2) — the skip did not fire on the both-sides-malformed revert" >&2
  exit 1
fi
rm -f "${STREAM_JUNK2_LOG}"

STREAM_RECORDED2="$(stream_spec_recorded)"
if [ "${STREAM_RECORDED2}" != "<absent>" ]; then
  echo "FAIL: issue #1653 (A2) — an unusable PREVIOUS value must be DROPPED, not recorded; state holds ${STREAM_RECORDED2}" >&2
  exit 1
fi
STREAM_VIEW_A2="$(aws dynamodb describe-table --table-name "${STREAM_RECOVERY_TABLE}" --region "${REGION}" \
  --query 'Table.StreamSpecification.StreamViewType' --output text)"
STREAM_ARN_A2="$(aws dynamodb describe-table --table-name "${STREAM_RECOVERY_TABLE}" --region "${REGION}" \
  --query 'Table.LatestStreamArn' --output text)"
if [ "${STREAM_VIEW_A2}" != "KEYS_ONLY" ] || [ "${STREAM_ARN_A2}" != "${STREAM_ARN_BEFORE}" ]; then
  echo "FAIL: issue #1653 (A2) — the live stream must still be untouched: view=${STREAM_VIEW_A2}, arn=${STREAM_ARN_A2}" >&2
  exit 1
fi
echo "    both-sides-malformed dropped the key, live stream still untouched"

# Restore the record by hand: otherwise the next deploy re-enables an already-enabled stream,
# whose AWS behavior is unverified.
STATE_RESTORE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("StreamRecoveryTable"):
        resource.setdefault("properties", {})["StreamSpecification"] = {"StreamViewType": "KEYS_ONLY"}
        break
json.dump(state, sys.stdout)
' > "${STATE_RESTORE}"
aws s3 cp "${STATE_RESTORE}" "s3://${STATE_BUCKET}/${STATE_KEY}"
rm -f "${STATE_RESTORE}"
STREAM_RESTORED="$(stream_spec_recorded)"
if [ "${STREAM_RESTORED}" != '{"StreamViewType": "KEYS_ONLY"}' ]; then
  echo "FAIL: issue #1653 (A2) — could not restore the StreamRecoveryTable record (got ${STREAM_RESTORED}); later steps would run against a patched record" >&2
  exit 1
fi
echo "    record restored to the pre-patch value"

echo "[verify] step 13g: gsi-state-junk — refused on the template path (#3740); the warn arms driven through a REVERT (issue #1571 phase 1)"
GSI_RECOVERY_MODES="ttl,tags,drop-gsi-ondemand-limits,drop-table-ondemand-limit,drop-table-ondemand-read-limit,gsi-billing-flip${OD_MODE_SUFFIX}"
REFUSE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${GSI_RECOVERY_MODES},gsi-state-junk" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${REFUSE_LOG}" 2>&1
REFUSE_RC=$?
set -e
check_template_refusal "${REFUSE_LOG}" "${REFUSE_RC}" \
  "GlobalTable Gsi(Prov)?RecoveryTable: .*(GlobalSecondaryIndexes must be an array|BillingMode must be a non-empty string)"
STAGE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${GSI_RECOVERY_MODES},revert-probe,inject-fail" \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${STAGE_LOG}" 2>&1
STAGE_RC=$?
set -e
doctor_gt_journal "${STAGE_LOG}" "${STAGE_RC}" "
p = ops('GsiRecoveryTable')
p['GlobalSecondaryIndexes'] = '${REGION}-x'
p['Replicas'][0].pop('GlobalSecondaryIndexes', None)
q = ops('GsiProvRecoveryTable')
q['GlobalSecondaryIndexes'] = '${REGION}-y'
q['Replicas'][0].pop('GlobalSecondaryIndexes', None)
q['BillingMode'] = {'Unusable': 'not-a-string'}
q['WriteOnDemandThroughputSettings']['MaxWriteRequestUnits'] = 200
"
JUNK_LOG="$(mktemp)"
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1 | tee "${JUNK_LOG}"

if ! grep -q "GlobalTable GsiRecoveryTable: .*GlobalSecondaryIndexes must be an array" "${JUNK_LOG}"; then
  echo "FAIL: issue #1571 phase 1 — cdkd did not report the malformed desired GlobalSecondaryIndexes on GsiRecoveryTable" >&2
  exit 1
fi
if ! grep -q "GlobalTable GsiProvRecoveryTable: .*GlobalSecondaryIndexes must be an array" "${JUNK_LOG}"; then
  echo "FAIL: issue #1585 — cdkd did not report the malformed desired GlobalSecondaryIndexes on GsiProvRecoveryTable" >&2
  exit 1
fi
if ! grep -q "GlobalTable GsiProvRecoveryTable: .*is kept for this update" "${JUNK_LOG}"; then
  echo "FAIL: issue #1683 — cdkd did not report the malformed desired BillingMode on GsiProvRecoveryTable" >&2
  exit 1
fi
rm -f "${JUNK_LOG}"

GSI_RECOVERY_TABLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if resource.get("resourceType") == "AWS::DynamoDB::GlobalTable" and logical_id.startswith("GsiRecoveryTable"):
        print(resource["physicalId"])
        break
')"
if [ -z "${GSI_RECOVERY_TABLE}" ]; then
  echo "FAIL: issue #1571 — no GsiRecoveryTable in cdkd state" >&2
  exit 1
fi
# Stage state through a temp file: with `python3 -` and a heredoc, stdin is the program, so piped
# JSON is lost.
assert_retained_previous_gsi() { # $1 = logical-id prefix
  local prefix="$1" verdict tmp
  tmp="$(mktemp)" || return 1
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - > "${tmp}" || { rm -f "${tmp}"; return 1; }
  verdict="$(python3 - "${tmp}" "${prefix}" <<'PY'
import json, sys
path, prefix = sys.argv[1], sys.argv[2]
with open(path) as fh:
    state = json.load(fh)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith(prefix):
        value = resource.get("properties", {}).get("GlobalSecondaryIndexes")
        if not isinstance(value, list):
            # A SENTINEL, not sys.exit: the caller runs under `set -e` inside a
            # command substitution, so exiting non-zero here aborts the script
            # before its `case` arm can print the diagnostic naming the issue.
            # This is the PRIMARY regression shape (state records the junk
            # string) and it must reach that message, not a bare abort.
            print(f"NOT-A-LIST {json.dumps(value)}")
        else:
            # FILTER before sorting: an entry without IndexName yields None,
            # and sorting a mixed str/None sequence raises TypeError, which
            # would surface as an empty verdict accusing the fix.
            names = sorted(
                entry["IndexName"]
                for entry in value
                if isinstance(entry, dict) and entry.get("IndexName")
            )
            print(" ".join(names))
        break
else:
    sys.exit(f"no {prefix} in cdkd state")
PY
)" || { rm -f "${tmp}"; return 1; }
  rm -f "${tmp}"
  printf '%s' "${verdict}"
}

GSI_AFTER_JUNK="$(assert_retained_previous_gsi GsiRecoveryTable)"
case "${GSI_AFTER_JUNK}" in
  *recoverIdx*)
    echo "    issue #1683 ok: GsiRecoveryTable retained the PREVIOUS index list (${GSI_AFTER_JUNK})"
    ;;
  *)
    echo "FAIL: issue #1683 — a skipped GlobalSecondaryIndexes update must RETAIN the previous list, got '${GSI_AFTER_JUNK}'" >&2
    exit 1
    ;;
esac
PROV_AFTER_JUNK="$(assert_retained_previous_gsi GsiProvRecoveryTable)"
case "${PROV_AFTER_JUNK}" in
  *autoProvIdx*)
    echo "    issue #1683 ok: GsiProvRecoveryTable retained the PREVIOUS index list (${PROV_AFTER_JUNK})"
    ;;
  *)
    echo "FAIL: issue #1683 — GsiProvRecoveryTable must RETAIN the previous list, got '${PROV_AFTER_JUNK}'" >&2
    exit 1
    ;;
esac

read_state_billing_mode() { # $1 = logical-id prefix
  local prefix="$1" verdict tmp
  tmp="$(mktemp)" || return 1
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - > "${tmp}" || { rm -f "${tmp}"; return 1; }
  verdict="$(python3 - "${tmp}" "${prefix}" <<'PY'
import json, sys
path, prefix = sys.argv[1], sys.argv[2]
with open(path) as fh:
    state = json.load(fh)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith(prefix):
        print(json.dumps(resource.get("properties", {}).get("BillingMode")))
        break
else:
    sys.exit(f"no {prefix} in cdkd state")
PY
)" || { rm -f "${tmp}"; return 1; }
  rm -f "${tmp}"
  printf '%s' "${verdict}"
}
BILLING_AFTER_JUNK="$(read_state_billing_mode GsiProvRecoveryTable)"
if [ "${BILLING_AFTER_JUNK}" != '"PROVISIONED"' ]; then
  echo "FAIL: issue #1683 — a suppressed BillingMode flip must record the PREVIOUS mode, got ${BILLING_AFTER_JUNK}" >&2
  exit 1
fi
echo "    issue #1683 ok: GsiProvRecoveryTable retained the PREVIOUS BillingMode (PROVISIONED)"
PROV_TABLE_FOR_BILLING="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("GsiProvRecoveryTable"):
        print(resource["physicalId"])
        break
')"
if [ -z "${PROV_TABLE_FOR_BILLING}" ]; then
  echo "FAIL: issue #1683 — no GsiProvRecoveryTable in cdkd state" >&2
  exit 1
fi
LIVE_BILLING_AFTER_JUNK="$(aws dynamodb describe-table \
  --table-name "${PROV_TABLE_FOR_BILLING}" --region "${REGION}" \
  --query 'Table.BillingModeSummary.BillingMode' --output text)"
if [ "${LIVE_BILLING_AFTER_JUNK}" = 'PAY_PER_REQUEST' ]; then
  echo "FAIL: issue #1683 — the unusable BillingMode must NOT flip the live table, got ${LIVE_BILLING_AFTER_JUNK}" >&2
  exit 1
fi
echo "    issue #1683 ok: live billing mode untouched (${LIVE_BILLING_AFTER_JUNK})"

read_state_table_max_write() { # $1 = logical-id prefix
  local prefix="$1" verdict tmp
  tmp="$(mktemp)" || return 1
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - > "${tmp}" || { rm -f "${tmp}"; return 1; }
  verdict="$(python3 - "${tmp}" "${prefix}" <<'PY'
import json, sys
path, prefix = sys.argv[1], sys.argv[2]
with open(path) as fh:
    state = json.load(fh)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith(prefix):
        block = resource.get("properties", {}).get("WriteOnDemandThroughputSettings")
        print(json.dumps(block.get("MaxWriteRequestUnits") if isinstance(block, dict) else block))
        break
else:
    sys.exit(f"no {prefix} in cdkd state")
PY
)" || { rm -f "${tmp}"; return 1; }
  rm -f "${tmp}"
  printf '%s' "${verdict}"
}
PROV_CEILING_AFTER_JUNK="$(read_state_table_max_write GsiProvRecoveryTable)"
if [ "${PROV_CEILING_AFTER_JUNK}" != "100" ]; then
  echo "FAIL: issue #1738 — a suppressed flip must retain the PREVIOUS on-demand ceiling (100), got ${PROV_CEILING_AFTER_JUNK}" >&2
  exit 1
fi
LIVE_CEILING_AFTER_JUNK="$(aws dynamodb describe-table \
  --table-name "${PROV_TABLE_FOR_BILLING}" --region "${REGION}" \
  --query 'Table.OnDemandThroughput.MaxWriteRequestUnits' --output text)"
case "${LIVE_CEILING_AFTER_JUNK}" in
  None|'')
    ;;
  *)
    echo "FAIL: issue #1738 — no on-demand ceiling may reach a PROVISIONED table, got ${LIVE_CEILING_AFTER_JUNK}" >&2
    exit 1
    ;;
esac
echo "    issue #1738 ok: kept-PROVISIONED retained the PREVIOUS on-demand ceiling (100), nothing sent"

seed_junk_gsi_state() { # $1 = logical-id prefix
  local prefix="$1" tmp
  tmp="$(mktemp)" || return 1
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - > "${tmp}" || { rm -f "${tmp}"; return 1; }
  python3 - "${tmp}" "${prefix}" "${REGION}-x" <<'PY' || { rm -f "${tmp}"; return 1; }
import json, sys
path, prefix, junk = sys.argv[1], sys.argv[2], sys.argv[3]
with open(path) as fh:
    state = json.load(fh)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith(prefix):
        resource.setdefault("properties", {})["GlobalSecondaryIndexes"] = junk
        break
else:
    sys.exit(f"no {prefix} in cdkd state")
with open(path, "w") as fh:
    json.dump(state, fh)
PY
  aws s3 cp "${tmp}" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || { rm -f "${tmp}"; return 1; }
  rm -f "${tmp}"
}
seed_junk_gsi_state GsiRecoveryTable
seed_junk_gsi_state GsiProvRecoveryTable

JUNK_RECORDED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("GsiRecoveryTable"):
        print(json.dumps(resource.get("properties", {}).get("GlobalSecondaryIndexes")))
        break
')"
case "${JUNK_RECORDED}" in
  \[*)
    echo "FAIL: issue #1571 phase 1 — state still records an ARRAY (${JUNK_RECORDED}); phase 2 would not exercise the recovery path" >&2
    exit 1
    ;;
esac
JUNK_READ="$(gsi_field "${GSI_RECOVERY_TABLE}" recoverIdx OnDemandThroughput.MaxReadRequestUnits)"
JUNK_WRITE="$(gsi_field "${GSI_RECOVERY_TABLE}" recoverIdx OnDemandThroughput.MaxWriteRequestUnits)"
if [ "${JUNK_READ}" != "40" ] || [ "${JUNK_WRITE}" != "50" ]; then
  echo "FAIL: issue #1571 phase 1 — the malformed block must leave the live index untouched, got read=${JUNK_READ} / write=${JUNK_WRITE} (expected 40 / 50)" >&2
  exit 1
fi
echo "    junk GlobalSecondaryIndexes recorded (${JUNK_RECORDED}), live index untouched"

LIVEONLY_STATUS="$(gsi_field "${GSI_RECOVERY_TABLE}" liveOnlyIdx IndexStatus)"
if [ "${LIVEONLY_STATUS}" != "ACTIVE" ]; then
  echo "FAIL: issue #1585 — liveOnlyIdx must be ACTIVE before the recovery phase, got '${LIVEONLY_STATUS}'" >&2
  exit 1
fi
GSI_PROV_RECOVERY_TABLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if resource.get("resourceType") == "AWS::DynamoDB::GlobalTable" and logical_id.startswith("GsiProvRecoveryTable"):
        print(resource["physicalId"])
        break
')"
if [ -z "${GSI_PROV_RECOVERY_TABLE}" ]; then
  echo "FAIL: issue #1585 — no GsiProvRecoveryTable in cdkd state" >&2
  exit 1
fi
PROV_JUNK_RECORDED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("GsiProvRecoveryTable"):
        print(json.dumps(resource.get("properties", {}).get("GlobalSecondaryIndexes")))
        break
')"
case "${PROV_JUNK_RECORDED}" in
  \[*)
    echo "FAIL: issue #1585 — GsiProvRecoveryTable state still records an ARRAY (${PROV_JUNK_RECORDED}); step 13h would not exercise the recovery path" >&2
    exit 1
    ;;
esac
echo "    liveOnlyIdx ACTIVE, GsiProvRecoveryTable junk recorded (${PROV_JUNK_RECORDED})"

echo "[verify] step 13g2: out-of-band capacity raise on the autoscaled index (issue #1585)"
# The idle index's scale-in alarm is already firing, so Application Auto Scaling would take the write
# capacity back to 1 at once. cdkd never sends SuspendedState, and AWS keeps it when it is not sent.
aws application-autoscaling register-scalable-target \
  --service-namespace dynamodb \
  --resource-id "table/${GSI_PROV_RECOVERY_TABLE}/index/autoProvIdx" \
  --scalable-dimension dynamodb:index:WriteCapacityUnits \
  --suspended-state DynamicScalingInSuspended=true \
  --region "${REGION}" >/dev/null
raise_auto_prov_idx() {
  aws dynamodb update-table \
    --table-name "${GSI_PROV_RECOVERY_TABLE}" \
    --global-secondary-index-updates \
    '[{"Update":{"IndexName":"autoProvIdx","ProvisionedThroughput":{"ReadCapacityUnits":7,"WriteCapacityUnits":7}}}]' \
    --region "${REGION}" >/dev/null
}
raise_auto_prov_idx
RAISED=0
for i in $(seq 1 60); do
  RAISED_STATUS="$(gsi_field "${GSI_PROV_RECOVERY_TABLE}" autoProvIdx IndexStatus)"
  RAISED_READ="$(gsi_field "${GSI_PROV_RECOVERY_TABLE}" autoProvIdx ProvisionedThroughput.ReadCapacityUnits)"
  RAISED_WRITE="$(gsi_field "${GSI_PROV_RECOVERY_TABLE}" autoProvIdx ProvisionedThroughput.WriteCapacityUnits)"
  if [ "${RAISED_STATUS}" = "ACTIVE" ] && [ "${RAISED_READ}" = "7" ] && [ "${RAISED_WRITE}" = "7" ]; then
    RAISED=1
    echo "    autoProvIdx raised to 7/7 and ACTIVE after ~$((i * 10))s"
    break
  fi
  # The suspension can take a moment to reach the scaler: raise again after one late scale-in.
  if [ "${RAISED_STATUS}" = "ACTIVE" ]; then
    raise_auto_prov_idx || echo "    autoProvIdx is at ${RAISED_READ}/${RAISED_WRITE}; the repeated raise was refused, polling on" >&2
  fi
  sleep 10
done
if [ "${RAISED}" != "1" ]; then
  echo "FAIL: issue #1585 — autoProvIdx did not reach 7/7 ACTIVE after the out-of-band raise (status=${RAISED_STATUS}, read=${RAISED_READ}, write=${RAISED_WRITE})" >&2
  exit 1
fi

echo "[verify] step 13h: cdkd deploy with gsi-state-recovery (issue #1571 phase 2 — the corrected template must apply VALUES, not just ADDs)"
RECOVERY_LOG="$(mktemp)"
CDKD_TEST_UPDATE="${GSI_RECOVERY_MODES},gsi-state-recovery" \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose 2>&1 | tee "${RECOVERY_LOG}"

if ! grep -q "GlobalTable GsiRecoveryTable: .*using the table's LIVE indexes as the comparison baseline" "${RECOVERY_LOG}"; then
  echo "FAIL: issue #1571 phase 2 — the recovery path did not run on GsiRecoveryTable (no LIVE-baseline warning)" >&2
  exit 1
fi
if ! grep -q "GlobalTable GsiRecoveryTable: liveOnlyIdx exist(s) on the table but not in the template" "${RECOVERY_LOG}"; then
  echo "FAIL: issue #1585 — the live-only warning did not fire (or did not name liveOnlyIdx)" >&2
  grep "exist(s) on the" "${RECOVERY_LOG}" >&2 || echo "  (no live-only warning at all)" >&2
  exit 1
fi
if ! grep -q "GlobalTable GsiProvRecoveryTable: .*using the table's LIVE indexes as the comparison baseline" "${RECOVERY_LOG}"; then
  echo "FAIL: issue #1585 — the recovery path did not run on GsiProvRecoveryTable (no LIVE-baseline warning)" >&2
  exit 1
fi
# Check what cdkd SENT; the live 7/7 below proves the capacity still differed from the template.
GSI_SEND_PREFIX='Sending UpdateTable GlobalSecondaryIndexUpdates'
GSI_SEND_NEEDLE="${GSI_SEND_PREFIX} Update for index"
if ! grep -qF "State saved after GsiProvRecoveryTable" "${RECOVERY_LOG}"; then
  echo "FAIL: issue #1585 — the 13h --verbose log has no 'State saved after GsiProvRecoveryTable' line; the send check below would be vacuous" >&2
  exit 1
fi
if ! grep -qF "${GSI_SEND_NEEDLE} recoverIdx on ${GSI_RECOVERY_TABLE}" "${RECOVERY_LOG}"; then
  echo "FAIL: issue #1585 — the 13h --verbose log has no '${GSI_SEND_NEEDLE} recoverIdx' line (positive control); the send check below would be vacuous" >&2
  exit 1
fi
if grep -F "${GSI_SEND_PREFIX}" "${RECOVERY_LOG}" | grep -F "for index autoProvIdx on ${GSI_PROV_RECOVERY_TABLE}" >&2; then
  echo "FAIL: issue #1585 — the recovery deploy sent an index UpdateTable (Delete / Create / Update) for the autoscaled index autoProvIdx (an unrequested scale-down or re-create is the destructive failure mode the exclusion exists to prevent)" >&2
  exit 1
fi
AUTO_PROV_STATUS="$(gsi_field "${GSI_PROV_RECOVERY_TABLE}" autoProvIdx IndexStatus)"
case "${AUTO_PROV_STATUS}" in
  ACTIVE|UPDATING) ;;
  *) echo "FAIL: issue #1585 — autoProvIdx is '${AUTO_PROV_STATUS}' after the recovery deploy, expected ACTIVE or UPDATING (it must survive)" >&2; exit 1 ;;
esac
KEPT_READ="$(gsi_field "${GSI_PROV_RECOVERY_TABLE}" autoProvIdx ProvisionedThroughput.ReadCapacityUnits)"
KEPT_WRITE="$(gsi_field "${GSI_PROV_RECOVERY_TABLE}" autoProvIdx ProvisionedThroughput.WriteCapacityUnits)"
if [ "${KEPT_READ}" != "7" ] || [ "${KEPT_WRITE}" != "7" ]; then
  echo "FAIL: issue #1585 — autoProvIdx is at read=${KEPT_READ} / write=${KEPT_WRITE} after the recovery deploy, expected the raised 7/7 (with scale-in suspended nothing else lowers it; the send check above needs a live value that differs)" >&2
  exit 1
fi
rm -f "${RECOVERY_LOG}"

RECOVERED_READ="$(gsi_field "${GSI_RECOVERY_TABLE}" recoverIdx OnDemandThroughput.MaxReadRequestUnits)"
RECOVERED_WRITE="$(gsi_field "${GSI_RECOVERY_TABLE}" recoverIdx OnDemandThroughput.MaxWriteRequestUnits)"
if [ "${RECOVERED_READ}" != "90" ]; then
  echo "FAIL: issue #1571 phase 2 — expected the read ceiling edit to apply on the recovery deploy (90), got ${RECOVERED_READ}" >&2
  exit 1
fi
case "${RECOVERED_WRITE}" in
  None|'')
    ;;
  *)
    echo "FAIL: issue #1571 phase 2 — expected the dropped write ceiling to be RESET (absent), got ${RECOVERED_WRITE}" >&2
    exit 1
    ;;
esac
echo "    recovery deploy applied the value edit (read=90) and the removal (write cleared), issue #1571 closed"

echo "[verify] step 13i: issue #1585 — liveOnlyIdx survived, autoscaled capacity untouched"
LIVEONLY_AFTER="$(gsi_field "${GSI_RECOVERY_TABLE}" liveOnlyIdx IndexStatus)"
case "${LIVEONLY_AFTER}" in
  ACTIVE|UPDATING)
    ;;
  *)
    echo "FAIL: issue #1585 — liveOnlyIdx did not survive the recovery deploy (status='${LIVEONLY_AFTER}')" >&2
    exit 1
    ;;
esac
echo "    liveOnlyIdx survived (${LIVEONLY_AFTER}); no capacity UpdateTable sent for autoProvIdx (13h) — issue #1585 covered"

BILLING_SEED_TABLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if resource.get("resourceType") == "AWS::DynamoDB::GlobalTable" and logical_id.startswith("BillingSeedTable"):
        print(resource["physicalId"])
        break
')"
if [ -z "${BILLING_SEED_TABLE}" ]; then
  echo "FAIL: issue #1733 — no BillingSeedTable in cdkd state" >&2
  exit 1
fi

# Logged, not asserted: the code is correct whatever BillingModeSummary reports here.
SEED_SUMMARY_BEFORE="$(aws dynamodb describe-table --table-name "${BILLING_SEED_TABLE}" --region "${REGION}" \
  --query 'Table.BillingModeSummary.BillingMode' --output text)"
echo "[measure] issue #1733 (a): explicit-PROVISIONED create reports BillingModeSummary='${SEED_SUMMARY_BEFORE}'"

echo "[verify] step 13j: issue #1733 — an ABSENT recorded BillingMode consults AWS"
SEED_PATCH="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("BillingSeedTable"):
        resource.get("properties", {}).pop("BillingMode", None)
        break
json.dump(state, sys.stdout)
' > "${SEED_PATCH}"
aws s3 cp "${SEED_PATCH}" "s3://${STATE_BUCKET}/${STATE_KEY}"
rm -f "${SEED_PATCH}"
SEED_RECORDED="$(read_state_billing_mode BillingSeedTable)"
if [ "${SEED_RECORDED}" != "null" ]; then
  echo "FAIL: issue #1733 — could not remove BillingMode from the BillingSeedTable record (got ${SEED_RECORDED})" >&2
  exit 1
fi

SEED_FLIP_LOG="$(mktemp)"
CDKD_TEST_UPDATE="${GSI_RECOVERY_MODES},gsi-state-recovery,billing-seed-flip" \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose 2>&1 | tee "${SEED_FLIP_LOG}"

if ! grep -q "GlobalTable BillingSeedTable: the cdkd state record declares no BillingMode" "${SEED_FLIP_LOG}"; then
  echo "FAIL: issue #1733 — the absent-previous seed did not announce itself" >&2
  exit 1
fi
rm -f "${SEED_FLIP_LOG}"

SEED_LIVE_AFTER_FLIP="$(aws dynamodb describe-table --table-name "${BILLING_SEED_TABLE}" --region "${REGION}" \
  --query 'Table.BillingModeSummary.BillingMode' --output text)"
if [ "${SEED_LIVE_AFTER_FLIP}" != "PAY_PER_REQUEST" ]; then
  echo "FAIL: issue #1733 — the corrected template's flip was not applied; live mode is ${SEED_LIVE_AFTER_FLIP}" >&2
  exit 1
fi
echo "    issue #1733 ok: an absent recorded mode resolved from AWS and the flip applied"

echo "[verify] step 13j2: issues #7743 / #7744 — edits DynamoDB cannot apply are refused; SSEType dropped beside a key keeps KMS"
UE_BASE="${GSI_RECOVERY_MODES},gsi-state-recovery,billing-seed-flip"
if [ -z "${UNAPPLIED_EDITS_TABLE}" ]; then
  echo "FAIL: issue #7743 — UnappliedEditsTable missing from cdkd state" >&2
  exit 1
fi
ue_live() { # prints "<projection type>:<sorted non-key attrs>|<ttl status>:<ttl attr>|<sse type>"
  local proj ttl sse
  proj="$(aws dynamodb describe-table --table-name "${UNAPPLIED_EDITS_TABLE}" --region "${REGION}" \
    --query 'Table.GlobalSecondaryIndexes[0].Projection' --output json </dev/null | python3 -c '
import json, sys
p = json.load(sys.stdin) or {}
print(p.get("ProjectionType", "") + ":" + ",".join(sorted(p.get("NonKeyAttributes", []))))')" || return 1
  ttl="$(aws dynamodb describe-time-to-live --table-name "${UNAPPLIED_EDITS_TABLE}" --region "${REGION}" \
    --query '[TimeToLiveDescription.TimeToLiveStatus,TimeToLiveDescription.AttributeName]' --output text </dev/null | tr '\t' ':')" || return 1
  sse="$(aws dynamodb describe-table --table-name "${UNAPPLIED_EDITS_TABLE}" --region "${REGION}" \
    --query 'Table.SSEDescription.SSEType' --output text </dev/null)" || return 1
  printf '%s|%s|%s' "${proj}" "${ttl}" "${sse}"
}
UE_EXPECTED="INCLUDE:a,b|ENABLED:expiresAt|KMS"
UE_BEFORE="$(ue_live)"
if [ "${UE_BEFORE}" != "${UE_EXPECTED}" ]; then
  echo "FAIL: issue #7743 — UnappliedEditsTable precondition: expected ${UE_EXPECTED}, got ${UE_BEFORE}" >&2
  exit 1
fi
UE_SYNTH_DIR="$(mktemp -d)"
CDKD_TEST_UPDATE="${UE_BASE},ue-drop-nonkey,ue-drop-ttl-name,ue-drop-ssetype" CDK_OUTDIR="${UE_SYNTH_DIR}" node bin/app.ts >/dev/null
UE_SYNTH="$(find "${UE_SYNTH_DIR}" -name '*.template.json' -print0 | xargs -0 python3 -c '
import json, sys
for path in sys.argv[1:]:
    for lid, r in json.load(open(path)).get("Resources", {}).items():
        if lid.startswith("UnappliedEditsTable"):
            p = r["Properties"]
            print("|".join([
                ",".join(p["GlobalSecondaryIndexes"][0]["Projection"]["NonKeyAttributes"]),
                str("AttributeName" in p["TimeToLiveSpecification"]),
                str("SSEType" in p["SSESpecification"]),
            ]))
')"
rm -rf "${UE_SYNTH_DIR}"
if [ "${UE_SYNTH}" != "a|False|False" ]; then
  echo "FAIL: issue #7743 — the removal modes did not synth the removals (got '${UE_SYNTH}')" >&2
  exit 1
fi
REFUSE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UE_BASE},ue-drop-nonkey" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${REFUSE_LOG}" 2>&1
REFUSE_RC=$?
set -e
check_template_refusal "${REFUSE_LOG}" "${REFUSE_RC}" \
  "GlobalTable UnappliedEditsTable.*: GlobalSecondaryIndexes byGpk: KeySchema or Projection changed"
UE_AFTER="$(ue_live)"
if [ "${UE_AFTER}" != "${UE_EXPECTED}" ]; then
  echo "FAIL: issue #7743 — ue-drop-nonkey: the refused deploy changed the live table: ${UE_AFTER}" >&2
  exit 1
fi
REFUSE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UE_BASE},ue-drop-ttl-name" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${REFUSE_LOG}" 2>&1
REFUSE_RC=$?
set -e
check_template_refusal "${REFUSE_LOG}" "${REFUSE_RC}" \
  "GlobalTable UnappliedEditsTable.*TimeToLiveSpecification enables TimeToLive without an AttributeName"
UE_AFTER="$(ue_live)"
if [ "${UE_AFTER}" != "${UE_EXPECTED}" ]; then
  echo "FAIL: issue #7743 — ue-drop-ttl-name: the refused deploy changed the live table: ${UE_AFTER}" >&2
  exit 1
fi
echo "    issue #7743 ok: the NonKeyAttributes and TTL AttributeName removals were refused, the live table unchanged"
SSE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UE_BASE},ue-drop-ssetype" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${SSE_LOG}" 2>&1
SSE_RC=$?
set -e
if [ "${SSE_RC}" -ne 0 ]; then
  tail -30 "${SSE_LOG}" | sed 's/^/  /'
  rm -f "${SSE_LOG}"
  echo "FAIL: issue #7744 — dropping SSEType beside the kept replica key failed the deploy (CloudFormation keeps KMS)" >&2
  exit 1
fi
rm -f "${SSE_LOG}"
UE_AFTER="$(ue_live)"
if [ "${UE_AFTER}" != "${UE_EXPECTED}" ]; then
  echo "FAIL: issue #7744 — expected ${UE_EXPECTED} after the SSEType drop, got ${UE_AFTER}" >&2
  exit 1
fi
echo "    issue #7744 ok: SSEType dropped beside the key deployed, SSE stays KMS"

UE_PATCH="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("UnappliedEditsTable"):
        props = resource.setdefault("properties", {})
        props["GlobalSecondaryIndexes"][0]["Projection"]["NonKeyAttributes"] = ["a"]
        props["TimeToLiveSpecification"] = {"Enabled": True}
        break
else:
    sys.exit("no UnappliedEditsTable in cdkd state")
json.dump(state, sys.stdout)
' > "${UE_PATCH}"
aws s3 cp "${UE_PATCH}" "s3://${STATE_BUCKET}/${STATE_KEY}"
rm -f "${UE_PATCH}"
HEAL_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UE_BASE}" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose > "${HEAL_LOG}" 2>&1
HEAL_RC=$?
set -e
if [ "${HEAL_RC}" -ne 0 ] || grep -q "GSI 'byGpk'.*UpdateTable cannot express" "${HEAL_LOG}"; then
  tail -30 "${HEAL_LOG}" | sed 's/^/  /'
  rm -f "${HEAL_LOG}"
  echo "FAIL: issue #7743 — restoring the live GSI shape / TTL name over a stale record did not deploy cleanly (rc=${HEAL_RC})" >&2
  exit 1
fi
rm -f "${HEAL_LOG}"
UE_AFTER="$(ue_live)"
if [ "${UE_AFTER}" != "${UE_EXPECTED}" ]; then
  echo "FAIL: issue #7743 — the heal deploy changed the live table: ${UE_AFTER}" >&2
  exit 1
fi
echo "    issue #7743 ok: a stale record healed by restoring the live shape and TTL name"

UE_TABLES_BEFORE="$(aws dynamodb list-tables --region "${REGION}" --query "length(TableNames[?starts_with(@, '${STACK}-')])" --output text </dev/null)"
CREATE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UE_BASE},ue-create-ttl-gt" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${CREATE_LOG}" 2>&1
CREATE_RC=$?
set -e
if [ "${CREATE_RC}" -eq 0 ] || ! grep -q "TimeToLiveSpecification enables TimeToLive without an AttributeName" "${CREATE_LOG}" \
  || ! grep -q "Nothing was created" "${CREATE_LOG}"; then
  tail -30 "${CREATE_LOG}" | sed 's/^/  /'
  rm -f "${CREATE_LOG}"
  echo "FAIL: issue #7743 — ue-create-ttl-gt: the name-less TTL create was not refused (rc=${CREATE_RC})" >&2
  exit 1
fi
rm -f "${CREATE_LOG}"
CREATE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UE_BASE},ue-create-ttl-tb" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${CREATE_LOG}" 2>&1
CREATE_RC=$?
set -e
if [ "${CREATE_RC}" -eq 0 ] || ! grep -q "TimeToLiveSpecification enables TimeToLive without an AttributeName" "${CREATE_LOG}" \
  || ! grep -q "Nothing was created" "${CREATE_LOG}"; then
  tail -30 "${CREATE_LOG}" | sed 's/^/  /'
  rm -f "${CREATE_LOG}"
  echo "FAIL: issue #7743 — ue-create-ttl-tb: the name-less TTL create was not refused (rc=${CREATE_RC})" >&2
  exit 1
fi
rm -f "${CREATE_LOG}"
UE_TABLES_AFTER="$(aws dynamodb list-tables --region "${REGION}" --query "length(TableNames[?starts_with(@, '${STACK}-')])" --output text </dev/null)"
if [ "${UE_TABLES_AFTER}" != "${UE_TABLES_BEFORE}" ]; then
  echo "FAIL: issue #7743 — a refused create left a table behind (${UE_TABLES_BEFORE} -> ${UE_TABLES_AFTER} tables named ${STACK}-*)" >&2
  exit 1
fi
echo "    issue #7743 ok: name-less TTL creates refused on GlobalTable and Table, nothing created"

tb_live() { # "<ttl status>:<ttl attr>|<sse type>"
  local ttl sse
  ttl="$(aws dynamodb describe-time-to-live --table-name "${UNAPPLIED_EDITS_PLAIN_TABLE}" --region "${REGION}" \
    --query '[TimeToLiveDescription.TimeToLiveStatus,TimeToLiveDescription.AttributeName]' --output text </dev/null | tr '\t' ':')" || return 1
  sse="$(aws dynamodb describe-table --table-name "${UNAPPLIED_EDITS_PLAIN_TABLE}" --region "${REGION}" \
    --query 'Table.SSEDescription.SSEType' --output text </dev/null)" || return 1
  printf '%s|%s' "${ttl}" "${sse}"
}
TB_EXPECTED="ENABLED:expiresAt|KMS"
if [ -z "${UNAPPLIED_EDITS_PLAIN_TABLE}" ] || [ "$(tb_live)" != "${TB_EXPECTED}" ]; then
  echo "FAIL: issue #7743 — UnappliedEditsPlainTable precondition: expected ${TB_EXPECTED}, got '$(tb_live)'" >&2
  exit 1
fi
REFUSE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UE_BASE},ue-tb-drop-ttl-name" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${REFUSE_LOG}" 2>&1
REFUSE_RC=$?
set -e
check_template_refusal "${REFUSE_LOG}" "${REFUSE_RC}" \
  "AWS::DynamoDB::Table UnappliedEditsPlainTable.* TimeToLiveSpecification enables TimeToLive without an AttributeName"
SSE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UE_BASE},ue-tb-drop-ssetype" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${SSE_LOG}" 2>&1
SSE_RC=$?
set -e
if [ "${SSE_RC}" -ne 0 ]; then
  tail -30 "${SSE_LOG}" | sed 's/^/  /'
  rm -f "${SSE_LOG}"
  echo "FAIL: issue #7744 — Table: dropping SSEType beside the kept alias key failed the deploy (CloudFormation keeps KMS)" >&2
  exit 1
fi
rm -f "${SSE_LOG}"
TB_PATCH="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith("UnappliedEditsPlainTable"):
        resource.setdefault("properties", {})["TimeToLiveSpecification"] = {"Enabled": True}
        break
else:
    sys.exit("no UnappliedEditsPlainTable in cdkd state")
json.dump(state, sys.stdout)
' > "${TB_PATCH}"
aws s3 cp "${TB_PATCH}" "s3://${STATE_BUCKET}/${STATE_KEY}"
rm -f "${TB_PATCH}"
HEAL_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${UE_BASE}" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${HEAL_LOG}" 2>&1
HEAL_RC=$?
set -e
if [ "${HEAL_RC}" -ne 0 ]; then
  tail -30 "${HEAL_LOG}" | sed 's/^/  /'
  rm -f "${HEAL_LOG}"
  echo "FAIL: issue #7743 — Table: re-adding the TTL name AWS kept over a stale record failed (rc=${HEAL_RC})" >&2
  exit 1
fi
rm -f "${HEAL_LOG}"
if [ "$(tb_live)" != "${TB_EXPECTED}" ]; then
  echo "FAIL: issue #7743 / #7744 — UnappliedEditsPlainTable changed: expected ${TB_EXPECTED}, got '$(tb_live)'" >&2
  exit 1
fi
echo "    issues #7743 / #7744 ok (Table): name-less TTL refused, SSEType drop kept KMS, stale TTL record healed"

echo "[verify] step 13k: issue #1738 — kept-PAY_PER_REQUEST retains the previous provisioned capacity"
REFUSE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${GSI_RECOVERY_MODES},gsi-state-recovery,billing-seed-unusable" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${REFUSE_LOG}" 2>&1
REFUSE_RC=$?
set -e
check_template_refusal "${REFUSE_LOG}" "${REFUSE_RC}" \
  "GlobalTable BillingSeedTable: .*BillingMode must be a non-empty string"
STAGE_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE="${GSI_RECOVERY_MODES},gsi-state-recovery,billing-seed-flip,revert-probe,inject-fail" \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${STAGE_LOG}" 2>&1
STAGE_RC=$?
set -e
doctor_gt_journal "${STAGE_LOG}" "${STAGE_RC}" "
s = ops('BillingSeedTable')
s['BillingMode'] = {'Unusable': 'not-a-string'}
s['Replicas'][0]['ReadProvisionedThroughputSettings']['ReadCapacityUnits'] = 9
"
SEED_UNUSABLE_LOG="$(mktemp)"
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1 | tee "${SEED_UNUSABLE_LOG}"

if ! grep -q "GlobalTable BillingSeedTable: .*is kept for this update" "${SEED_UNUSABLE_LOG}"; then
  echo "FAIL: issue #1738 — the BillingMode guard did not suppress the flip on BillingSeedTable" >&2
  exit 1
fi
rm -f "${SEED_UNUSABLE_LOG}"

read_state_replica_read_capacity() { # $1 = logical-id prefix
  local prefix="$1" verdict tmp
  tmp="$(mktemp)" || return 1
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - > "${tmp}" || { rm -f "${tmp}"; return 1; }
  verdict="$(python3 - "${tmp}" "${prefix}" <<'PY'
import json, sys
path, prefix = sys.argv[1], sys.argv[2]
with open(path) as fh:
    state = json.load(fh)
for logical_id, resource in state.get("resources", {}).items():
    if logical_id.startswith(prefix):
        replicas = resource.get("properties", {}).get("Replicas")
        entry = replicas[0] if isinstance(replicas, list) and replicas else {}
        block = entry.get("ReadProvisionedThroughputSettings") if isinstance(entry, dict) else None
        print(json.dumps(block.get("ReadCapacityUnits") if isinstance(block, dict) else block))
        break
else:
    sys.exit(f"no {prefix} in cdkd state")
PY
)" || { rm -f "${tmp}"; return 1; }
  rm -f "${tmp}"
  printf '%s' "${verdict}"
}
SEED_CAPACITY_AFTER="$(read_state_replica_read_capacity BillingSeedTable)"
if [ "${SEED_CAPACITY_AFTER}" != "3" ]; then
  echo "FAIL: issue #1738 — a suppressed flip must retain the PREVIOUS replica read capacity (3), got ${SEED_CAPACITY_AFTER}" >&2
  exit 1
fi
SEED_BILLING_AFTER="$(read_state_billing_mode BillingSeedTable)"
if [ "${SEED_BILLING_AFTER}" != '"PAY_PER_REQUEST"' ]; then
  echo "FAIL: issue #1738 — the kept mode must be recorded, got ${SEED_BILLING_AFTER}" >&2
  exit 1
fi
SEED_LIVE_FINAL="$(aws dynamodb describe-table --table-name "${BILLING_SEED_TABLE}" --region "${REGION}" \
  --query 'Table.BillingModeSummary.BillingMode' --output text)"
if [ "${SEED_LIVE_FINAL}" != "PAY_PER_REQUEST" ]; then
  echo "FAIL: issue #1738 — the unusable BillingMode must not re-price the live table, got ${SEED_LIVE_FINAL}" >&2
  exit 1
fi
echo "    issue #1738 ok: kept-PAY_PER_REQUEST retained the PREVIOUS provisioned capacity (3), nothing sent"

echo "[verify] step 14a: assert DeletionProtectionEnabled flipped back to false on AWS"
DP_FINAL="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table.DeletionProtectionEnabled' --output text)"
case "${DP_FINAL}" in
  True|true)
    echo "[verify] FAIL: DeletionProtectionEnabled is '${DP_FINAL}' on '${TABLE_NAME}' after the cleared UPDATE deploy (expected false / absent)"
    exit 1
    ;;
esac
echo "[verify] step 14a ok: DeletionProtectionEnabled = ${DP_FINAL} (flipped back)"

echo "[verify] step 14b: assert BillingMode flipped back to PAY_PER_REQUEST"
BILLING_FINAL="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table.BillingModeSummary.BillingMode' --output text)"
if [ "${BILLING_FINAL}" != "PAY_PER_REQUEST" ]; then
  echo "[verify] FAIL: BillingMode is '${BILLING_FINAL}' after the cleared UPDATE deploy (expected PAY_PER_REQUEST)"
  exit 1
fi
echo "[verify] step 14b ok: BillingMode = ${BILLING_FINAL}"

echo "[verify] step 14c: assert auto-scaling policy is gone after the cleared deploy"
WRITE_POLICY_AFTER="$(aws application-autoscaling describe-scaling-policies \
  --service-namespace dynamodb \
  --resource-id "table/${TABLE_NAME}" \
  --scalable-dimension dynamodb:table:WriteCapacityUnits \
  --region "${REGION}" \
  --query 'length(ScalingPolicies[?PolicyType==`TargetTrackingScaling`])' \
  --output text)"
if [ "${WRITE_POLICY_AFTER}" != "0" ]; then
  echo "[verify] FAIL: write autoscaling policy still present after cleared deploy (count=${WRITE_POLICY_AFTER}, expected 0)"
  exit 1
fi
echo "[verify] step 14c ok: write autoscaling policy torn down"

echo "[verify] step 14d (Issue #1830): assert the delete-retry preconditions hold"
# All indexes must be ACTIVE (else the arm passes with the fix reverted) and the WRITE target must
# exist (the driver's signal).
DELETE_RETRY_BUSY="$(aws dynamodb describe-table --table-name "${GSI_DELETE_RETRY_TABLE}" --region "${REGION}" \
  --query "length(Table.GlobalSecondaryIndexes[?IndexStatus!='ACTIVE'] || \`[]\`)" --output text)"
if [ "${DELETE_RETRY_BUSY}" != "0" ]; then
  echo "FAIL: issue #1830 precondition — ${GSI_DELETE_RETRY_TABLE} has ${DELETE_RETRY_BUSY} non-ACTIVE index(es) before destroy; the #1521 gate would absorb the race and the arm would not discriminate" >&2
  exit 1
fi
DELETE_RETRY_SIGNAL_TARGETS="$(aws application-autoscaling describe-scalable-targets \
  --service-namespace dynamodb \
  --resource-ids "table/${GSI_DELETE_RETRY_TABLE}" \
  --scalable-dimension dynamodb:table:WriteCapacityUnits \
  --region "${REGION}" \
  --query 'length(ScalableTargets)' --output text)"
if [ "${DELETE_RETRY_SIGNAL_TARGETS}" != "1" ]; then
  echo "FAIL: issue #1830 precondition — expected exactly 1 table-level write scalable target on ${GSI_DELETE_RETRY_TABLE} (the driver's signal), got ${DELETE_RETRY_SIGNAL_TARGETS}" >&2
  exit 1
fi
echo "[verify] step 14d ok: all indexes ACTIVE and the signal target is registered"

echo "[verify] step 15: cdkd destroy --remove-protection --force --verbose (with the issue #1830 race driver)"
DESTROY_LOG="$(mktemp)"
DELETE_RETRY_MARKER="$(mktemp)"
delete_retry_race_driver "${DESTROY_LOG}" "${GSI_DELETE_RETRY_TABLE}" "${DELETE_RETRY_MARKER}" &
DELETE_RETRY_DRIVER_PID=$!
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --remove-protection --force --verbose 2>&1 | tee "${DESTROY_LOG}"
kill "${DELETE_RETRY_DRIVER_PID}" 2>/dev/null || true
wait "${DELETE_RETRY_DRIVER_PID}" 2>/dev/null || true
DELETE_RETRY_DRIVER_PID=""

echo "[verify] step 15b (Issue #1830): assert the destroy ABSORBED an index-busy DeleteTable refusal"
DELETE_RETRY_OUTCOME="$(cat "${DELETE_RETRY_MARKER}" 2>/dev/null || true)"
rm -f "${DELETE_RETRY_MARKER}"
case "${DELETE_RETRY_OUTCOME}" in
  fired) ;;
  update-rejected*)
    echo "FAIL: issue #1830 — the race driver fired inside the window but AWS REFUSED its own out-of-band UpdateTable, so no index ever entered a transitional state and the retry path was never reached. AWS said: ${DELETE_RETRY_OUTCOME#update-rejected: }" >&2
    echo "       If that text says the table is already being deleted or does not exist, the driver fired too LATE in the auto-scaling teardown window: GsiDeleteRetryTable needs more indexes to widen it. Anything else (throttle, index/attribute limit, permissions) is a refusal of the driver's own call and is what to fix." >&2
    exit 1
    ;;
  signal-timeout)
    echo "FAIL: issue #1830 — the race driver polled the destroy log for its full budget and never saw the deregistration line it keys on, so it never fired. Check that the destroy still logs 'Deregistered auto-scaling target table/${GSI_DELETE_RETRY_TABLE} (dynamodb:table:WriteCapacityUnits)' at debug level and that step 15 still passes --verbose; a renamed or re-ordered log line silences this driver." >&2
    exit 1
    ;;
  '')
    echo "FAIL: issue #1830 — the race driver recorded no outcome at all, i.e. the destroy finished (and the driver was killed) before its signal line appeared. Same diagnosis as signal-timeout: the log line the driver keys on, or --verbose, is what to check first." >&2
    exit 1
    ;;
  *)
    echo "FAIL: issue #1830 — the race driver wrote an outcome this step does not know: '${DELETE_RETRY_OUTCOME}'. Add a branch for it here rather than widening the 'fired' test." >&2
    exit 1
    ;;
esac
if ! grep -qF "Cannot delete table while indexes are being" "${DESTROY_LOG}"; then
  echo "FAIL: issue #1830 — the out-of-band UpdateTable landed but AWS never refused the DeleteTable, so the retry path was not exercised. Re-run; if it repeats, the driver is firing too late in the auto-scaling teardown window." >&2
  exit 1
fi
if ! grep -qF "Retrying GsiDeleteRetryTable" "${DESTROY_LOG}"; then
  echo "FAIL: issue #1830 — AWS refused the DeleteTable but cdkd logged no retry for GsiDeleteRetryTable; the delete did not go through withRetry" >&2
  exit 1
fi
if grep -qF "Failed to delete GsiDeleteRetryTable" "${DESTROY_LOG}"; then
  echo "FAIL: issue #1830 — the retry did not recover: destroy reported a failure for GsiDeleteRetryTable" >&2
  exit 1
fi
rm -f "${DESTROY_LOG}"
echo "[verify] step 15b ok: AWS refused the DeleteTable mid-teardown and cdkd retried it to success"

echo "[verify] step 16a: assert tables are gone on AWS"
assert_gone "table '${TABLE_NAME}' still exists after destroy" aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}"
assert_gone "table '${GSI_PROV_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${GSI_PROV_TABLE}" --region "${REGION}"
assert_gone "table '${GSI_OD_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${GSI_OD_TABLE}" --region "${REGION}"
assert_gone "table '${OD_REPLICA_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${OD_REPLICA_TABLE}" --region "${REGION}"
assert_gone "table '${GSI_RECOVERY_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${GSI_RECOVERY_TABLE}" --region "${REGION}"
assert_gone "table '${GSI_PROV_RECOVERY_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${GSI_PROV_RECOVERY_TABLE}" --region "${REGION}"
assert_gone "table '${STREAM_RECOVERY_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${STREAM_RECOVERY_TABLE}" --region "${REGION}"
assert_gone "table '${WARM_COERCION_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${WARM_COERCION_TABLE}" --region "${REGION}"
assert_gone "table '${GSI_DELETE_RETRY_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${GSI_DELETE_RETRY_TABLE}" --region "${REGION}"
assert_gone "table '${UNAPPLIED_EDITS_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${UNAPPLIED_EDITS_TABLE}" --region "${REGION}"
assert_gone "table '${UNAPPLIED_EDITS_PLAIN_TABLE}' still exists after destroy" aws dynamodb describe-table --table-name "${UNAPPLIED_EDITS_PLAIN_TABLE}" --region "${REGION}"
echo "[verify] step 16a ok: all eleven tables deleted"

if [ "${CDKD_INTEG_MULTI_REGION:-0}" = "1" ]; then
  echo "[verify] step 16a3 (Issue #1512): assert the eu-west-1 replica of the on-demand table is gone"
  OD_EU_GONE=0
  for i in $(seq 1 60); do
    OD_EU_ERR="$(aws dynamodb describe-table --table-name "${OD_REPLICA_TABLE}" --region eu-west-1 2>&1 >/dev/null || true)"
    if [ -z "${OD_EU_ERR}" ]; then
      sleep 10
      continue
    fi
    case "${OD_EU_ERR}" in
      *ResourceNotFoundException*|*"Requested resource not found"*)
        OD_EU_GONE=1
        echo "[verify] step 16a3: eu-west-1 copy gone after ~$((i * 10))s"
        break
        ;;
      *)
        echo "[verify] step 16a3: transient error from eu-west-1 DescribeTable, retrying: ${OD_EU_ERR}"
        sleep 10
        ;;
    esac
  done
  if [ "${OD_EU_GONE}" != "1" ]; then
    echo "[verify] FAIL: eu-west-1 copy of '${OD_REPLICA_TABLE}' still exists after destroy — cross-region orphan"
    exit 1
  fi
  echo "[verify] step 16a3 ok: no cross-region orphan left behind"

  echo "[verify] step 16a4 (#5581): no scalable target for a destroyed table survives in eu-west-1"
  assert_no_replica_region_targets eu-west-1 "${TABLE_NAME}" "step 16a4"
  assert_no_replica_region_targets eu-west-1 "${OD_REPLICA_TABLE}" "step 16a4"
fi

echo "[verify] step 16a2 (Issue #1419): assert the per-INDEX scalable target did not survive destroy"
assert_target_gone() { # $1 = resource id, $2 = scalable dimension
  local remaining
  remaining="$(aws application-autoscaling describe-scalable-targets \
    --service-namespace dynamodb \
    --resource-ids "$1" \
    --scalable-dimension "$2" \
    --region "${REGION}" \
    --query 'length(ScalableTargets)' --output text)" || return 1
  if [ "${remaining}" != "0" ]; then
    echo "[verify] FAIL (issue #1419): scalable target $1 ($2) survived destroy (count=${remaining}, expected 0)" >&2
    exit 1
  fi
  echo "[verify] step 16a2 ok: $2 on $1 deregistered"
}
assert_target_gone "table/${GSI_PROV_TABLE}/index/byStatus" dynamodb:index:WriteCapacityUnits
assert_target_gone "table/${GSI_PROV_TABLE}/index/byStatus" dynamodb:index:ReadCapacityUnits
assert_target_gone "table/${TABLE_NAME}" dynamodb:table:ReadCapacityUnits
assert_target_gone "table/${TABLE_NAME}" dynamodb:table:WriteCapacityUnits
assert_target_gone "table/${GSI_PROV_RECOVERY_TABLE}" dynamodb:table:WriteCapacityUnits
assert_target_gone "table/${GSI_PROV_RECOVERY_TABLE}/index/autoProvIdx" dynamodb:index:WriteCapacityUnits
# Assert first and last index: a concurrent UpdateTable may abort only the tail of the teardown
# loop.
assert_target_gone "table/${GSI_DELETE_RETRY_TABLE}" dynamodb:table:WriteCapacityUnits
assert_target_gone "table/${GSI_DELETE_RETRY_TABLE}/index/busyIdx0" dynamodb:index:WriteCapacityUnits
assert_target_gone "table/${GSI_DELETE_RETRY_TABLE}/index/busyIdx11" dynamodb:index:WriteCapacityUnits

echo "[verify] step 16b: assert cdkd state is empty"
assert_gone "cdkd state file still exists at s3://${STATE_BUCKET}/${STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "[verify] step 16b ok: cdkd state cleared"

trap - EXIT INT TERM
echo "[verify] PASS"
