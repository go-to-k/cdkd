#!/usr/bin/env bash

set -euo pipefail

# gone_probe fails hard on any non-not-found error; the `aws` guard stops a shell "command not
# found" from passing as "gone".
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

STACK="CdkdDynamodbGsiUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TABLE_NAME="cdkd-gsi-update-test-table"
GSI_NAME="gsi1"
INSIGHTS_STACK="CdkdDynamodbGsiInsightsExample"
INSIGHTS_STATE_KEY="cdkd/${INSIGHTS_STACK}/${REGION}/state.json"
INSIGHTS_TABLE="cdkd-gsi-insights-test-table"
VECTOR_STACK="CdkdDynamodbVectorIndexExample"
VECTOR_STATE_KEY="cdkd/${VECTOR_STACK}/${REGION}/state.json"
VECTOR_TABLE="cdkd-vector-index-test-table"
LSI_STACK="CdkdDynamodbLsiRemovalExample"
LSI_STATE_KEY="cdkd/${LSI_STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

DEPLOY_LOG="${TMPDIR:-/tmp}/cdkd-1768-deploy.$$.log"
P1C_CONVERGE_LOG="${TMPDIR:-/tmp}/cdkd-5503-converge.$$.log"
P1C_RETRY_LOG="${TMPDIR:-/tmp}/cdkd-5487-retry.$$.log"
P1D_LOG="${TMPDIR:-/tmp}/cdkd-5505-rollback.$$.log"
STATE_JSON="${TMPDIR:-/tmp}/cdkd-1767-state.$$.json"
DRIFT_JSON="${TMPDIR:-/tmp}/cdkd-1767-drift.$$.json"
DESTROY_LOG="${TMPDIR:-/tmp}/cdkd-1931-destroy.$$.log"
VECTOR_DESTROY_LOG="${TMPDIR:-/tmp}/cdkd-5574-vector-destroy.$$.log"
VECTOR_MALFORMED_LOG="${TMPDIR:-/tmp}/cdkd-5606-vector-malformed.$$.log"
LSI_LOG="${TMPDIR:-/tmp}/cdkd-8635-lsi-removal.$$.log"
REVERT_LOG="${TMPDIR:-/tmp}/cdkd-6639-revert.$$.log"
REVERT_IDS_BEFORE="${TMPDIR:-/tmp}/cdkd-6639-ids-before.$$.tsv"
REVERT_IDS_AFTER="${TMPDIR:-/tmp}/cdkd-6639-ids-after.$$.tsv"

# Once-only guard: the INT/TERM traps call cleanup then `exit`, which re-fires the EXIT trap.
CLEANED_UP=0

# Retried: AWS refuses DeleteTable while an index builds. Only an explicit not-found may end the
# loop early, never a failed describe.
reap_table() { # usage: reap_table <table-name>
  (
    set +eu
    # Exact names: a prefix glob would also reap another fixture's `cdkd-gsi-*` table.
    case "${1:-}" in
      cdkd-gsi-update-test-table | cdkd-gsi-insights-test-table | cdkd-vector-index-test-table) ;;
      '')
        echo "WARN: teardown sweep refused — no table name given" >&2
        exit 0
        ;;
      CdkdDynamodbLsiRemovalExample-?*) ;;
      *)
        echo "WARN: teardown sweep refused — '${1}' is not one of this fixture's table names" >&2
        exit 0
        ;;
    esac
    DELETE_DONE=""
    DELETE_ERR=""
    for _ in $(seq 1 40); do
      DELETE_ERR="$(aws dynamodb delete-table --table-name "$1" --region "${REGION}" 2>&1 >/dev/null)" && { DELETE_DONE=1; break; }
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${DELETE_ERR}" && { DELETE_DONE=1; break; }
      sleep 15
    done
    if [ -z "${DELETE_DONE}" ]; then
      echo "WARN: cleanup could not delete $1 after 40 attempts (~10 min) — it may still exist and MUST be checked. Last AWS error: ${DELETE_ERR}" >&2
    fi
  )
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DEPLOY_LOG}" "${P1C_CONVERGE_LOG}" "${P1C_RETRY_LOG}" "${P1D_LOG}" "${STATE_JSON}" "${STATE_JSON}.stripped" "${STATE_JSON}.stale" "${STATE_JSON}.warm" "${DRIFT_JSON}" "${DESTROY_LOG}" "${VECTOR_DESTROY_LOG}" "${VECTOR_MALFORMED_LOG}" "${LSI_LOG}" "${REVERT_LOG}" "${REVERT_IDS_BEFORE}" "${REVERT_IDS_AFTER}"
  # Delete tables by name before `state destroy`, so a half-failed destroy cannot leak them.
  reap_table "${TABLE_NAME}"
  reap_table "${INSIGHTS_TABLE}"
  reap_table "${VECTOR_TABLE}"
  for LSI_T in $(aws dynamodb list-tables --region "${REGION}" \
    --query "TableNames[?starts_with(@, '${LSI_STACK}-')]" --output text 2>/dev/null); do
    reap_table "${LSI_T}"
  done
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${INSIGHTS_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${VECTOR_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${LSI_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${INSIGHTS_STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${INSIGHTS_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${VECTOR_STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${VECTOR_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${LSI_STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${LSI_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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
# Reset the latch after the pre-run sweep, or the EXIT trap would skip the real teardown.
CLEANED_UP=0

echo "==> Phase 1: deploy baseline table (pk only, no GSI)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

GSI_COUNT_P1="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'length(Table.GlobalSecondaryIndexes || `[]`)' --output text)"
if [ "${GSI_COUNT_P1}" != "0" ]; then
  echo "FAIL: expected 0 GSIs after Phase 1, got ${GSI_COUNT_P1}" >&2
  exit 1
fi

CREATION_P1="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table.CreationDateTime' --output text)"
echo "    baseline table CreationDateTime=${CREATION_P1}"

WARM_P1="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'join(`/`, [to_string(Table.WarmThroughput.ReadUnitsPerSecond), to_string(Table.WarmThroughput.WriteUnitsPerSecond)])' \
  --output text)"
case "${WARM_P1}" in
  *null* | '' )
    echo "FAIL (issue #1768): could not read the table's WarmThroughput ('${WARM_P1}') — the Phase 2a assertion would be vacuous" >&2
    exit 1
    ;;
esac
echo "    baseline WarmThroughput=${WARM_P1}"

table_unsettled() { # the table record's unsettledProperties, comma-joined
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${TABLE_NAME}" '[.resources[]
        | select(.resourceType == "AWS::DynamoDB::Table" and .physicalId == $name)
        | (.unsettledProperties // [])[]] | join(",")'
}
table_attempted_gsis() { # the table record's attempted index names, comma-joined
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${TABLE_NAME}" '[.resources[]
        | select(.resourceType == "AWS::DynamoDB::Table" and .physicalId == $name)
        | (.unsettledItems.GlobalSecondaryIndexes // [])[]] | join(",")'
}
table_has_items_field() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${TABLE_NAME}" '[.resources[]
        | select(.resourceType == "AWS::DynamoDB::Table" and .physicalId == $name)
        | has("unsettledItems")] | any'
}
gsi_status() {
  aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query "Table.GlobalSecondaryIndexes[?IndexName=='${GSI_NAME}'].IndexStatus | [0]" --output text
}
echo "==> Phase 1c: add ${GSI_NAME} under a 10s DynamoDB deadline (must fail while the index backfills)"
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback \
  --resource-warn-after AWS::DynamoDB::Table=5s --resource-timeout AWS::DynamoDB::Table=10s
P1C_EXIT=$?
set -e
if [ "${P1C_EXIT}" -eq 0 ]; then
  echo "FAIL: Phase 1c's deploy succeeded; the 10s deadline must cut the GSI backfill short (premise of the arm)" >&2
  exit 1
fi
case ",$(table_unsettled)," in
  *,GlobalSecondaryIndexes,*) : ;;
  *) echo "FAIL: table record's unsettledProperties after the cut-short GSI add is '$(table_unsettled)', expected it to name GlobalSecondaryIndexes (go-to-k/cdkd#5487)" >&2; exit 1 ;;
esac
if [ "$(table_attempted_gsis)" != "${GSI_NAME}" ]; then
  echo "FAIL: table record's attempted indexes after the cut-short GSI add are '$(table_attempted_gsis)', expected exactly '${GSI_NAME}' (go-to-k/cdkd#5498)" >&2
  exit 1
fi
echo "    the record names GlobalSecondaryIndexes unsettled and ${GSI_NAME} as the accepted Create"
if [ "$(gsi_status)" = "CREATING" ]; then
  set +e
  CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback >"${P1C_RETRY_LOG}" 2>&1
  P1C_RETRY_EXIT=$?
  set -e
  if [ "${P1C_RETRY_EXIT}" -eq 0 ] || ! grep -q "AWS is still changing it" "${P1C_RETRY_LOG}"; then
    echo "FAIL: the same-template retry while ${GSI_NAME} is CREATING must be refused as in transition (exit ${P1C_RETRY_EXIT}):" >&2
    cat "${P1C_RETRY_LOG}" >&2
    exit 1
  fi
  echo "    the same-template retry during the backfill was refused and kept the name"
fi
P1C_STATUS=""
P1C_T0="$(date +%s)"
for _ in $(seq 1 360); do
  P1C_STATUS="$(gsi_status)"
  [ "${P1C_STATUS}" = "ACTIVE" ] && break
  sleep 5
done
if [ "${P1C_STATUS}" != "ACTIVE" ]; then
  echo "FAIL: ${GSI_NAME} is '${P1C_STATUS}' after the cut-short add, expected it to reach ACTIVE within the 30-min bound" >&2
  exit 1
fi
echo "    ${GSI_NAME} reached ACTIVE $(( $(date +%s) - P1C_T0 ))s after the cut-short add returned"
echo "==> Phase 1c: redeploy the base template (no GSI, the record's own value)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${P1C_CONVERGE_LOG}"
# A DELETING index may still be listed briefly.
for _ in $(seq 1 120); do
  P1C_COUNT="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query 'length(Table.GlobalSecondaryIndexes || `[]`)' --output text)"
  [ "${P1C_COUNT}" = "0" ] && break
  [ "$(gsi_status)" = "DELETING" ] || break
  sleep 5
done
if [ "${P1C_COUNT}" != "0" ]; then
  echo "FAIL: ${GSI_NAME} is still on the table after the converging deploy (${P1C_COUNT} GSI(s), status '$(gsi_status)'): the failed update created it and the template dropped it, so the redeploy must delete it (go-to-k/cdkd#5498)" >&2
  exit 1
fi
if grep -qF "GSI ${GSI_NAME} on DynamoDB table ${TABLE_NAME} is live, but neither" "${P1C_CONVERGE_LOG}"; then
  echo "FAIL: the converging deploy warned ${GSI_NAME} is undeclared, but the record names it as attempted (go-to-k/cdkd#5498)" >&2
  exit 1
fi
if [ -n "$(table_unsettled)" ]; then
  echo "FAIL: table record still names unsettled properties after the converging deploy: $(table_unsettled)" >&2
  exit 1
fi
if [ "$(table_has_items_field)" != "false" ]; then
  echo "FAIL: table record still carries unsettledItems after the converging deploy" >&2
  exit 1
fi
echo "    the unsettled GSI add converged: the redeploy deleted ${GSI_NAME} and cleared the names and items (go-to-k/cdkd#5498)"

echo "==> Phase 1d: add ${GSI_NAME} under a 10s DynamoDB deadline, with the automatic rollback"
set +e
# A no-wait revert would return while the index is still DELETING.
env -u CDKD_NO_WAIT -u CDKD_FULL_WAIT CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --resource-warn-after AWS::DynamoDB::Table=5s --resource-timeout AWS::DynamoDB::Table=10s \
  >"${P1D_LOG}" 2>&1
P1D_EXIT=$?
set -e
cat "${P1D_LOG}"
if [ "${P1D_EXIT}" -eq 0 ]; then
  echo "FAIL: Phase 1d's deploy succeeded; the 10s deadline must cut the GSI backfill short (premise of the arm)" >&2
  exit 1
fi
# Read AWS first: the arm asserts what holds the moment the deploy returns.
P1D_COUNT="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'length(Table.GlobalSecondaryIndexes || `[]`)' --output text)"
P1D_STATUS="$(gsi_status)"
if [ "${P1D_COUNT}" != "0" ] && [ "${P1D_STATUS}" != "DELETING" ]; then
  echo "FAIL: ${GSI_NAME} is still on the table right after the auto-rolled-back deploy (${P1D_COUNT} GSI(s), status '${P1D_STATUS}'): the automatic rollback must revert the failed update's GSI add (go-to-k/cdkd#5505)" >&2
  exit 1
fi
P1D_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
P1D_RECORDS="$(jq -r --arg name "${TABLE_NAME}" '[.resources[]
    | select(.resourceType == "AWS::DynamoDB::Table" and .physicalId == $name)] | length' <<<"${P1D_STATE}")"
if [ "${P1D_RECORDS}" != "1" ]; then
  echo "FAIL: expected exactly one ${TABLE_NAME} record in the state after the automatic rollback, found '${P1D_RECORDS}' (the record checks would be vacuous)" >&2
  exit 1
fi
if [ -n "$(table_unsettled)" ]; then
  echo "FAIL: table record still names unsettled properties after the automatic rollback reverted them: $(table_unsettled) (go-to-k/cdkd#5505)" >&2
  exit 1
fi
if [ "$(table_has_items_field)" != "false" ]; then
  echo "FAIL: table record still carries unsettledItems after the automatic rollback reverted them (go-to-k/cdkd#5505)" >&2
  exit 1
fi
# Either revert line is valid: the abandoned update may still complete or fail. The needle is
# their shared tail.
if ! grep -qE 'Rollback: reverting (what )?the failed UPDATE of .*to its pre-deploy properties' "${P1D_LOG}"; then
  if grep -q 'to its pre-deploy properties' "${P1D_LOG}"; then
    echo "FAIL: the rollback's revert line changed wording; update this arm's needle (go-to-k/cdkd#5505)" >&2
  else
    echo "FAIL: the automatic rollback logged no revert of the failed GSI add (go-to-k/cdkd#5505)" >&2
  fi
  exit 1
fi
# A DELETING index may still be listed briefly; Phase 2 needs it gone.
for _ in $(seq 1 120); do
  P1D_COUNT="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query 'length(Table.GlobalSecondaryIndexes || `[]`)' --output text)"
  [ "${P1D_COUNT}" = "0" ] && break
  [ "$(gsi_status)" = "DELETING" ] || break
  sleep 5
done
if [ "${P1D_COUNT}" != "0" ]; then
  echo "FAIL: ${GSI_NAME} is still on the table after the automatic rollback (status '$(gsi_status)')" >&2
  exit 1
fi
echo "    the automatic rollback reverted the cut-short GSI add: ${GSI_NAME} gone and the names cleared right after the failed deploy (go-to-k/cdkd#5505)"

echo "==> Phase 2: re-deploy adding GSI ${GSI_NAME} (in-place UpdateTable)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${DEPLOY_LOG}"

CREATION_P2="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'Table.CreationDateTime' --output text)"
if [ "${CREATION_P1}" != "${CREATION_P2}" ]; then
  echo "FAIL: table was REPLACED (CreationDateTime ${CREATION_P1} -> ${CREATION_P2})" >&2
  exit 1
fi
echo "    table identity preserved (CreationDateTime unchanged) — no replacement"

GSI_STATUS="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='${GSI_NAME}'].IndexStatus | [0]" --output text)"
if [ "${GSI_STATUS}" != "ACTIVE" ]; then
  echo "FAIL: GSI ${GSI_NAME} expected ACTIVE, got '${GSI_STATUS}'" >&2
  exit 1
fi
echo "    GSI ${GSI_NAME} is ACTIVE"

PROVISIONED_BY="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=j.state.resources;const k=Object.keys(r).find(x=>r[x].resourceType==="AWS::DynamoDB::Table");process.stdout.write((r[k]&&r[k].provisionedBy)||"sdk")})')"
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: expected DynamoDB table provisionedBy=sdk, got '${PROVISIONED_BY}'" >&2
  exit 1
fi
echo "    table routed via SDK provider (provisionedBy=sdk)"

if ! grep -q 'decreasing WarmThroughput is not supported' "${DEPLOY_LOG}"; then
  echo "FAIL (issue #1768): the deploy did not report skipping the WarmThroughput decrease" >&2
  grep -i 'warmthroughput' "${DEPLOY_LOG}" >&2 || echo "  (no WarmThroughput line at all)" >&2
  rm -f "${DEPLOY_LOG}"
  exit 1
fi
WARM_P2="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query 'join(`/`, [to_string(Table.WarmThroughput.ReadUnitsPerSecond), to_string(Table.WarmThroughput.WriteUnitsPerSecond)])' \
  --output text)"
if [ "${WARM_P2}" != "${WARM_P1}" ]; then
  echo "FAIL (issue #1768): AWS WarmThroughput changed ${WARM_P1} -> ${WARM_P2}; nothing should have been sent" >&2
  rm -f "${DEPLOY_LOG}"
  exit 1
fi
rm -f "${DEPLOY_LOG}"
echo "    WarmThroughput decrease skipped with a warning; AWS still holds ${WARM_P2}"

# 12001 differs from AWS's 12000/4000 default. Do not wait on WarmThroughput.Status: it stays
# UPDATING for minutes and the provider does not wait either.
GSI_WARM_EXPECTED_READ=12001
GSI_WARM_EXPECTED_WRITE=4000
GSI_WARM_DEFAULT_READ=12000
gsi_warm_units() { # -> "<read>/<write>" for ${GSI_NAME}
  aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query "join(\`/\`, [to_string(Table.GlobalSecondaryIndexes[?IndexName=='${GSI_NAME}'].WarmThroughput.ReadUnitsPerSecond | [0]), to_string(Table.GlobalSecondaryIndexes[?IndexName=='${GSI_NAME}'].WarmThroughput.WriteUnitsPerSecond | [0])])" \
    --output text || return 1
}
GSI_WARM=""
for _ in $(seq 1 12); do
  # `if !` keeps `set -e` from aborting on a transient describe failure, so it is retried.
  if ! GSI_WARM="$(gsi_warm_units)"; then
    GSI_WARM=""
  fi
  [ "${GSI_WARM}" = "${GSI_WARM_EXPECTED_READ}/${GSI_WARM_EXPECTED_WRITE}" ] && break
  sleep 5
done
if [ "${GSI_WARM}" != "${GSI_WARM_EXPECTED_READ}/${GSI_WARM_EXPECTED_WRITE}" ]; then
  echo "FAIL (issue #1768): GSI ${GSI_NAME} WarmThroughput is '${GSI_WARM}', expected ${GSI_WARM_EXPECTED_READ}/${GSI_WARM_EXPECTED_WRITE} — the per-index WarmThroughput the template declares never reached AWS" >&2
  case "${GSI_WARM}" in
    "${GSI_WARM_DEFAULT_READ}/"*)
      echo "  (it reports AWS's default floor, which is exactly what an index created with NO declared WarmThroughput looks like)" >&2
      ;;
  esac
  aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query "Table.GlobalSecondaryIndexes[?IndexName=='${GSI_NAME}'].WarmThroughput" --output json >&2
  exit 1
fi
echo "    per-index WarmThroughput reached AWS: ${GSI_WARM} (not the ${GSI_WARM_DEFAULT_READ}/4000 default)"

insights_field() { # usage: insights_field <table> <index> <Field> -> value ("None" when absent)
  aws dynamodb describe-contributor-insights --table-name "$1" --index-name "$2" \
    --region "${REGION}" --query "$3" --output text || return 1
}
# The Contributor Insights toggle is async and cdkd does not wait for it, so poll.
wait_insights_status() { # usage: wait_insights_status <table> <index> <ENABLED|DISABLED> <label>
  local status=""
  for _ in $(seq 1 60); do
    if ! status="$(insights_field "$1" "$2" 'ContributorInsightsStatus')"; then
      status=""
    fi
    [ "${status}" = "$3" ] && break
    sleep 10
  done
  if [ "${status}" != "$3" ]; then
    echo "FAIL (issue #1782): $4 — Contributor Insights on index $2 of $1 is '${status}', expected $3" >&2
    aws dynamodb describe-contributor-insights --table-name "$1" --index-name "$2" \
      --region "${REGION}" --output json >&2 || true
    exit 1
  fi
  echo "    Contributor Insights on index $2: ${status} ($4)"
}

echo "==> Phase 2e: per-index Contributor Insights reached the newly added ${GSI_NAME} (issue #1782)"
wait_insights_status "${TABLE_NAME}" "${GSI_NAME}" ENABLED "declared {Enabled: true} on an index added by this update"

echo "==> Phase 2b: write items, then assert no phantom drift on the GSI table (issue #1767)"

ITEM_PAYLOAD="$(printf 'x%.0s' $(seq 1 512))"
for i in 1 2 3 4 5; do
  aws dynamodb put-item --table-name "${TABLE_NAME}" --region "${REGION}" \
    --item "{\"pk\":{\"S\":\"p${i}\"},\"gsipk\":{\"S\":\"g${i}\"},\"payload\":{\"S\":\"${ITEM_PAYLOAD}\"}}" \
    >/dev/null
done
echo "    wrote 5 items — the GSI now holds real entries"

aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_JSON}" --region "${REGION}" >/dev/null

TABLE_LID="$(jq -r '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::DynamoDB::Table") | .key] | first // ""' "${STATE_JSON}")"
if [ -z "${TABLE_LID}" ]; then
  echo "FAIL: no AWS::DynamoDB::Table resource in the cdkd state record" >&2
  exit 1
fi

if [ "$(jq -r --arg l "${TABLE_LID}" '.resources[$l].observedProperties | type' "${STATE_JSON}")" != "object" ]; then
  echo "FAIL: ${TABLE_LID} has no observedProperties — the issue #1767 assertions would be vacuous" >&2
  exit 1
fi

OBSERVED_GSI_KEYS="$(jq -r --arg l "${TABLE_LID}" \
  '((.resources[$l].observedProperties.GlobalSecondaryIndexes // [])[0] // {}) | keys | join(",")' \
  "${STATE_JSON}")"
if [ -z "${OBSERVED_GSI_KEYS}" ]; then
  echo "FAIL: the observed baseline for ${TABLE_LID} captured no GlobalSecondaryIndexes entry — the issue #1767 assertion would be vacuous" >&2
  exit 1
fi
# WarmThroughput and ContributorInsightsSpecification are expected because gsi1 declares them.
EXPECTED_GSI_KEYS="ContributorInsightsSpecification,IndexName,KeySchema,Projection,WarmThroughput"
if [ "${OBSERVED_GSI_KEYS}" != "${EXPECTED_GSI_KEYS}" ]; then
  echo "FAIL (issues #1767 / #1782): the observed GSI baseline has the wrong member set — got '${OBSERVED_GSI_KEYS}', expected '${EXPECTED_GSI_KEYS}'" >&2
  jq --arg l "${TABLE_LID}" '.resources[$l].observedProperties.GlobalSecondaryIndexes' "${STATE_JSON}" >&2
  exit 1
fi
echo "    observed GSI baseline carries only the CFn members (${OBSERVED_GSI_KEYS})"

# `cdkd drift` exits non-zero on drift but zero on "drift unknown", so require the table in the
# `clean` bucket.
run_drift_json() { # $1 = label, $2 = stack (default ${STACK}) -> writes ${DRIFT_JSON}
  node "${LOCAL_DIST}" drift "${2:-${STACK}}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json >"${DRIFT_JSON}" 2>/dev/null || true
  if ! jq empty "${DRIFT_JSON}" >/dev/null 2>&1; then
    echo "FAIL: cdkd drift --json ($1) produced no parseable JSON report:" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
  fi
  # `jq empty` accepts an empty file, and `jq -e` confuses a false result with a jq failure;
  # compare a string.
  if [ "$(jq -r 'if type == "array" and length > 0 then "yes" else "no" end' "${DRIFT_JSON}")" != "yes" ]; then
    echo "FAIL: cdkd drift --json ($1) reported no stacks — the assertions below would be vacuous:" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
  fi
}
table_outcome_count() { # $1 = bucket (clean|drifted|notSupported)
  jq --arg b "$1" '[.[][$b][] | select(.type == "AWS::DynamoDB::Table")] | length' "${DRIFT_JSON}"
}

run_drift_json "observed baseline"
if [ "$(table_outcome_count notSupported)" != "0" ]; then
  echo "FAIL (issue #1767): the table was reported as drift UNKNOWN — a provider that stopped reading back reads as clean on the exit code alone" >&2
  exit 1
fi
if [ "$(table_outcome_count drifted)" != "0" ]; then
  echo "FAIL (issue #1767): cdkd drift reported drift on the in-use GSI table against its own deploy-time capture:" >&2
  jq '[.[].drifted[] | select(.type == "AWS::DynamoDB::Table")]' "${DRIFT_JSON}" >&2
  exit 1
fi
if [ "$(table_outcome_count clean)" != "1" ]; then
  echo "FAIL: the table appears in no drift outcome bucket — the assertion checked nothing" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    observed baseline: table reported CLEAN"

echo "==> Phase 2f: the table-level WarmThroughput is read back per member (issue #3777)"
OBSERVED_WARM_KEYS="$(jq -r --arg l "${TABLE_LID}" \
  '(.resources[$l].observedProperties.WarmThroughput // {}) | keys | join(",")' "${STATE_JSON}")"
if [ "${OBSERVED_WARM_KEYS}" != "ReadUnitsPerSecond" ]; then
  echo "FAIL (issue #3777): the observed table WarmThroughput carries '${OBSERVED_WARM_KEYS}', expected 'ReadUnitsPerSecond' alone (the template declares no WriteUnitsPerSecond)" >&2
  jq --arg l "${TABLE_LID}" '.resources[$l].observedProperties.WarmThroughput' "${STATE_JSON}" >&2
  exit 1
fi
echo "    observed WarmThroughput carries only the declared member (${OBSERVED_WARM_KEYS})"

# 987654 is a value AWS does not hold, so the two sides cannot agree on it.
jq --arg l "${TABLE_LID}" \
  '.resources[$l].observedProperties.WarmThroughput.WriteUnitsPerSecond = 987654' \
  "${STATE_JSON}" > "${STATE_JSON}.warm"
aws s3 cp "${STATE_JSON}.warm" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
run_drift_json "legacy WarmThroughput capture"
if [ "$(table_outcome_count notSupported)" != "0" ] || [ "$(table_outcome_count drifted)" != "0" ] \
  || [ "$(table_outcome_count clean)" != "1" ]; then
  echo "FAIL (issue #3777): a capture holding the unsent WriteUnitsPerSecond must compare CLEAN:" >&2
  jq '[.[].drifted[] | select(.type == "AWS::DynamoDB::Table")]' "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    legacy capture with the unsent member: table reported CLEAN"

jq --arg l "${TABLE_LID}" \
  '.resources[$l].observedProperties.WarmThroughput |= (.WriteUnitsPerSecond = 987654 | .ReadUnitsPerSecond -= 1)' \
  "${STATE_JSON}" > "${STATE_JSON}.warm"
aws s3 cp "${STATE_JSON}.warm" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
run_drift_json "legacy WarmThroughput capture, sent member changed"
WARM_DRIFT_PATHS="$(jq -r '[.[].drifted[] | select(.type == "AWS::DynamoDB::Table") | .changes[].path] | join(" ")' \
  "${DRIFT_JSON}")"
if [ "${WARM_DRIFT_PATHS}" != "WarmThroughput.ReadUnitsPerSecond" ]; then
  echo "FAIL (issue #3777): expected drift on WarmThroughput.ReadUnitsPerSecond alone, got '${WARM_DRIFT_PATHS}'" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    a change to the sent member is still reported: ${WARM_DRIFT_PATHS}"

# Insights and WarmThroughput come from the CFn capture: raw has no Insights, and a Status-bearing
# Warm block is dropped whole.
echo "==> Phase 2c: a stale (pre-#1767) observed baseline reports the table CLEAN (issue #1812)"
RAW_GSI="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='${GSI_NAME}'] | [0]" --output json)"
jq --arg l "${TABLE_LID}" --arg n "${GSI_NAME}" --argjson raw "${RAW_GSI}" '
  .resources[$l].observedProperties.GlobalSecondaryIndexes |= map(
    if .IndexName == $n
    then ($raw | del(.WarmThroughput)) + {WarmThroughput, ContributorInsightsSpecification}
    else . end)' "${STATE_JSON}" > "${STATE_JSON}.stale"
STALE_GSI_KEYS="$(jq -r --arg l "${TABLE_LID}" --arg n "${GSI_NAME}" \
  '(.resources[$l].observedProperties.GlobalSecondaryIndexes[] | select(.IndexName == $n)) | keys | join(",")' \
  "${STATE_JSON}.stale")"
case ",${STALE_GSI_KEYS}," in
  *,IndexArn,*IndexStatus,*) ;;
  *)
    echo "FAIL (issue #1812): the rewritten observed entry lacks IndexArn / IndexStatus ('${STALE_GSI_KEYS}') — the stale-baseline arm would be vacuous" >&2
    exit 1
    ;;
esac
aws s3 cp "${STATE_JSON}.stale" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
echo "    observed gsi1 entry rewritten to the raw description (${STALE_GSI_KEYS})"

run_drift_json "stale observed baseline"
if [ "$(table_outcome_count notSupported)" != "0" ] || [ "$(table_outcome_count drifted)" != "0" ] \
  || [ "$(table_outcome_count clean)" != "1" ]; then
  echo "FAIL (issue #1812): expected the table CLEAN against a stale observed baseline:" >&2
  jq '[.[].drifted[] | select(.type == "AWS::DynamoDB::Table")]' "${DRIFT_JSON}" >&2
  echo "  rewritten gsi1 entry:" >&2
  jq --arg l "${TABLE_LID}" '.resources[$l].observedProperties.GlobalSecondaryIndexes' "${STATE_JSON}.stale" >&2
  exit 1
fi
echo "    stale observed baseline: table reported CLEAN"

aws dynamodb update-contributor-insights --table-name "${TABLE_NAME}" --index-name "${GSI_NAME}" \
  --contributor-insights-action DISABLE --region "${REGION}" >/dev/null
wait_insights_status "${TABLE_NAME}" "${GSI_NAME}" DISABLED "out-of-band DISABLE behind a stale baseline"
run_drift_json "stale baseline, after out-of-band DISABLE"
STALE_DRIFT_PATHS="$(jq -r '[.[].drifted[] | select(.type == "AWS::DynamoDB::Table") | .changes[].path] | join(" ")' \
  "${DRIFT_JSON}")"
case " ${STALE_DRIFT_PATHS} " in
  *" GlobalSecondaryIndexes"*) ;;
  *)
    echo "FAIL (issue #1812): a real per-index change behind a stale baseline was not reported on GlobalSecondaryIndexes (drifted paths: '${STALE_DRIFT_PATHS}')" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
    ;;
esac
echo "    out-of-band change reported as drift on: ${STALE_DRIFT_PATHS}"
aws dynamodb update-contributor-insights --table-name "${TABLE_NAME}" --index-name "${GSI_NAME}" \
  --contributor-insights-action ENABLE --region "${REGION}" >/dev/null
wait_insights_status "${TABLE_NAME}" "${GSI_NAME}" ENABLED "re-enabled after the stale-baseline arm"

# Only the template baseline binds: with observedProperties, both sides come from the same read.
# Plain `drift` never rewrites state.
jq --arg l "${TABLE_LID}" 'del(.resources[$l].observedProperties)' "${STATE_JSON}" > "${STATE_JSON}.stripped"
aws s3 cp "${STATE_JSON}.stripped" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null

run_drift_json "properties baseline"
INDEX_DRIFT_PATHS="$(jq -r '[.[].drifted[] | select(.type == "AWS::DynamoDB::Table") | .changes[].path
  | select(startswith("GlobalSecondaryIndexes") or startswith("LocalSecondaryIndexes"))] | join(" ")' \
  "${DRIFT_JSON}")"
if [ -n "${INDEX_DRIFT_PATHS}" ]; then
  echo "FAIL (issue #1767): the TEMPLATE baseline still drifts on the index list (${INDEX_DRIFT_PATHS}) — the readback does not round-trip to the CFn shape:" >&2
  jq '[.[].drifted[] | select(.type == "AWS::DynamoDB::Table")]' "${DRIFT_JSON}" >&2
  exit 1
fi
OTHER_DRIFT_PATHS="$(jq -r '[.[].drifted[] | select(.type == "AWS::DynamoDB::Table") | .changes[].path]
  | join(" ")' "${DRIFT_JSON}")"
if [ -n "${OTHER_DRIFT_PATHS}" ]; then
  echo "    note: template baseline differs on non-index paths (out of scope for issue #1767): ${OTHER_DRIFT_PATHS}"
fi
echo "    properties baseline: no GlobalSecondaryIndexes / LocalSecondaryIndexes drift"

rm -f "${STATE_JSON}" "${STATE_JSON}.stripped" "${STATE_JSON}.stale" "${STATE_JSON}.warm" "${DRIFT_JSON}"

insights_table_outcome_paths() { # -> the drifted change paths of the insights table
  jq -r '[.[].drifted[] | select(.type == "AWS::DynamoDB::Table") | .changes[].path] | join(" ")' "${DRIFT_JSON}"
}
assert_insights_drift_clean() { # $1 = label
  run_drift_json "$1" "${INSIGHTS_STACK}"
  if [ "$(table_outcome_count notSupported)" != "0" ] || [ "$(table_outcome_count drifted)" != "0" ] \
    || [ "$(table_outcome_count clean)" != "1" ]; then
    echo "FAIL (issue #1782): expected the insights table CLEAN ($1); drifted paths: '$(insights_table_outcome_paths)'" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
  fi
  echo "    $1: insights table reported CLEAN"
}

echo "==> Phase I1: deploy the insights table (giA declares Contributor Insights, giB does not)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${INSIGHTS_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
INSIGHTS_CREATION_I1="$(aws dynamodb describe-table --table-name "${INSIGHTS_TABLE}" --region "${REGION}" \
  --query 'Table.CreationDateTime' --output text)"
wait_insights_status "${INSIGHTS_TABLE}" giA ENABLED "declared {Enabled: true} at table create"
# Read giB only after giA settles; DISABLED or an absent status both mean never enabled.
GIB_STATUS_I1="$(insights_field "${INSIGHTS_TABLE}" giB 'ContributorInsightsStatus')"
case "${GIB_STATUS_I1}" in
  ENABLED | ENABLING)
    echo "FAIL (issue #1782): giB declares no ContributorInsightsSpecification but reports ${GIB_STATUS_I1}" >&2
    exit 1
    ;;
esac
echo "    Contributor Insights on index giB: ${GIB_STATUS_I1} (declares nothing — negative control)"

echo "==> Phase I2: no phantom drift, and the capture carries the block on giA only"
aws s3 cp "s3://${STATE_BUCKET}/${INSIGHTS_STATE_KEY}" "${STATE_JSON}" --region "${REGION}" >/dev/null
INSIGHTS_LID="$(jq -r '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::DynamoDB::Table") | .key] | first // ""' "${STATE_JSON}")"
if [ -z "${INSIGHTS_LID}" ]; then
  echo "FAIL: no AWS::DynamoDB::Table resource in the insights stack's state record" >&2
  exit 1
fi
OBSERVED_INSIGHTS="$(jq -r --arg l "${INSIGHTS_LID}" \
  '[(.resources[$l].observedProperties.GlobalSecondaryIndexes // [])[]
    | "\(.IndexName)=\(.ContributorInsightsSpecification | tojson)"] | sort | join(" ")' "${STATE_JSON}")"
if [ "${OBSERVED_INSIGHTS}" != 'giA={"Enabled":true} giB=null' ]; then
  echo "FAIL (issue #1782): the observed baseline's per-index blocks are '${OBSERVED_INSIGHTS}', expected 'giA={\"Enabled\":true} giB=null' (giA read back WITHOUT the undeclared Mode; giB not read at all)" >&2
  exit 1
fi
echo "    observed baseline: ${OBSERVED_INSIGHTS}"
assert_insights_drift_clean "observed baseline"

echo "==> Phase I3: an out-of-band DISABLE of giA is detected, and --revert undoes it"
aws dynamodb update-contributor-insights --table-name "${INSIGHTS_TABLE}" --index-name giA \
  --contributor-insights-action DISABLE --region "${REGION}" >/dev/null
wait_insights_status "${INSIGHTS_TABLE}" giA DISABLED "out-of-band DISABLE"
run_drift_json "after out-of-band DISABLE" "${INSIGHTS_STACK}"
INSIGHTS_DRIFT_PATHS="$(insights_table_outcome_paths)"
case " ${INSIGHTS_DRIFT_PATHS} " in
  *" GlobalSecondaryIndexes"*) ;;
  *)
    echo "FAIL (issue #1782): an out-of-band per-index Contributor Insights DISABLE was not reported as drift on GlobalSecondaryIndexes (drifted paths: '${INSIGHTS_DRIFT_PATHS}')" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
    ;;
esac
echo "    out-of-band DISABLE reported as drift on: ${INSIGHTS_DRIFT_PATHS}"
revert_identity_snapshot "${REVERT_IDS_BEFORE}" "${INSIGHTS_STACK}" "${INSIGHTS_LID}" || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${INSIGHTS_STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --revert --yes 2>&1 | tee "${REVERT_LOG}" || REVERT_RC=$?
revert_identity_verify "${REVERT_IDS_BEFORE}" "${REVERT_IDS_AFTER}" 1 "${REVERT_LOG}" || exit 1
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL: Phase I3: drift --revert exited ${REVERT_RC}, expected 0" >&2; exit 1; }
wait_insights_status "${INSIGHTS_TABLE}" giA ENABLED "re-enabled by drift --revert"
assert_insights_drift_clean "after --revert"

echo "==> Phase I4: the TEMPLATE baseline shows no index-list drift"
aws s3 cp "s3://${STATE_BUCKET}/${INSIGHTS_STATE_KEY}" "${STATE_JSON}" --region "${REGION}" >/dev/null
jq --arg l "${INSIGHTS_LID}" 'del(.resources[$l].observedProperties)' "${STATE_JSON}" > "${STATE_JSON}.stripped"
aws s3 cp "${STATE_JSON}.stripped" "s3://${STATE_BUCKET}/${INSIGHTS_STATE_KEY}" --region "${REGION}" >/dev/null
run_drift_json "insights properties baseline" "${INSIGHTS_STACK}"
if [ "$(table_outcome_count notSupported)" != "0" ] \
  || [ "$(( $(table_outcome_count clean) + $(table_outcome_count drifted) ))" != "1" ]; then
  echo "FAIL (issue #1782): the insights table was not COMPARED against the template baseline — the assertion below would be vacuous:" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
INSIGHTS_DRIFT_PATHS="$(insights_table_outcome_paths)"
case " ${INSIGHTS_DRIFT_PATHS} " in
  *" GlobalSecondaryIndexes"* | *" LocalSecondaryIndexes"*)
    echo "FAIL (issue #1782): the TEMPLATE baseline drifts on the index list (${INSIGHTS_DRIFT_PATHS}) — the per-index read-back does not round-trip to the declared block" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
    ;;
esac
if [ -n "${INSIGHTS_DRIFT_PATHS}" ]; then
  echo "    note: template baseline differs on non-index paths (out of scope for issue #1782): ${INSIGHTS_DRIFT_PATHS}"
fi
echo "    properties baseline: no index-list drift"

echo "==> Phase I5: update — remove giA's block, enable giB with Mode THROTTLED_KEYS"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${INSIGHTS_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_insights_status "${INSIGHTS_TABLE}" giA DISABLED "block REMOVED from the template"
wait_insights_status "${INSIGHTS_TABLE}" giB ENABLED "block ADDED to an existing index"
GIB_MODE_I5="$(insights_field "${INSIGHTS_TABLE}" giB 'ContributorInsightsMode')"
if [ "${GIB_MODE_I5}" != "THROTTLED_KEYS" ]; then
  echo "FAIL (issue #1782): giB's ContributorInsightsMode is '${GIB_MODE_I5}', expected THROTTLED_KEYS — the declared Mode never reached AWS" >&2
  exit 1
fi
echo "    giB Mode: ${GIB_MODE_I5}"
INSIGHTS_CREATION_I5="$(aws dynamodb describe-table --table-name "${INSIGHTS_TABLE}" --region "${REGION}" \
  --query 'Table.CreationDateTime' --output text)"
if [ "${INSIGHTS_CREATION_I1}" != "${INSIGHTS_CREATION_I5}" ]; then
  echo "FAIL (issue #1782): the insights table was REPLACED (CreationDateTime ${INSIGHTS_CREATION_I1} -> ${INSIGHTS_CREATION_I5})" >&2
  exit 1
fi
INSIGHTS_INDEX_STATES="$(aws dynamodb describe-table --table-name "${INSIGHTS_TABLE}" --region "${REGION}" \
  --query "join(' ', sort(Table.GlobalSecondaryIndexes[].join('=', [IndexName, IndexStatus]) || \`[]\`))" --output text)"
if [ "${INSIGHTS_INDEX_STATES}" != "giA=ACTIVE giB=ACTIVE" ]; then
  echo "FAIL (issue #1782): expected both indexes ACTIVE and untouched, got '${INSIGHTS_INDEX_STATES}'" >&2
  exit 1
fi
assert_insights_drift_clean "after the update"

echo "==> Phase I5: destroy the insights stack"
node "${LOCAL_DIST}" destroy "${INSIGHTS_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
if gone_probe aws dynamodb describe-table --table-name "${INSIGHTS_TABLE}" --region "${REGION}"; then
  insights_table_status="GONE"
elif ! insights_table_status="$(aws dynamodb describe-table --table-name "${INSIGHTS_TABLE}" --region "${REGION}" \
    --query 'Table.TableStatus' --output text 2>&1)"; then
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${insights_table_status}"; then
    insights_table_status="GONE"
  else
    echo "FAIL: describe-table requery undetermined: ${insights_table_status}" >&2
    exit 1
  fi
fi
if [ "${insights_table_status}" != "GONE" ] && [ "${insights_table_status}" != "DELETING" ]; then
  echo "FAIL: table ${INSIGHTS_TABLE} still exists (status ${insights_table_status}) after destroy" >&2
  exit 1
fi
echo "    insights table deleted (status: ${insights_table_status})"
assert_gone "state file ${INSIGHTS_STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INSIGHTS_STATE_KEY}"
echo "    insights stack state removed"
rm -f "${STATE_JSON}" "${STATE_JSON}.stripped" "${DRIFT_JSON}"

vector_index_shape() { # $1 = table -> "<name>:<vector attribute>:<dims>:<fn>:<projection>:<search schema>:<status>" per index, sorted
  aws dynamodb describe-table --table-name "$1" --region "${REGION}" --output json \
    | jq -r '[(.Table.VectorIndexes // [])[]
        | "\(.IndexName):\(.VectorAttribute.AttributeName):\(.Dimensions):\(.DistanceFunction):\(.Projection.ProjectionType)\((.Projection.NonKeyAttributes // []) | sort | map("+" + .) | join("")):\((.SearchSchema // []) | map("\(.AttributeName)=\(.SearchSchemaElementType)") | sort | join(",")):\(.IndexStatus)"]
        | sort | join(" ")'
}
assert_vector_drift_clean() { # $1 = label
  run_drift_json "$1" "${VECTOR_STACK}"
  if [ "$(table_outcome_count notSupported)" != "0" ] || [ "$(table_outcome_count drifted)" != "0" ] \
    || [ "$(table_outcome_count clean)" != "1" ]; then
    echo "FAIL (go-to-k/cdkd#2762): expected the vector-index table CLEAN ($1)" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
  fi
  echo "    $1: vector-index table reported CLEAN"
}

echo "==> Phase V1: deploy the vector-index table (vec1 created with the table)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${VECTOR_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
aws s3 cp "s3://${STATE_BUCKET}/${VECTOR_STATE_KEY}" "${STATE_JSON}" --region "${REGION}" >/dev/null
VECTOR_LID="$(jq -r '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::DynamoDB::Table") | .key] | first // ""' "${STATE_JSON}")"
if [ -z "${VECTOR_LID}" ]; then
  echo "FAIL: no AWS::DynamoDB::Table resource in the vector-index stack's state record" >&2
  exit 1
fi
VECTOR_ROUTE="$(jq -r --arg l "${VECTOR_LID}" '.resources[$l].provisionedBy // "absent"' "${STATE_JSON}")"
if [ "${VECTOR_ROUTE}" != "sdk" ]; then
  echo "FAIL (go-to-k/cdkd#2762): a table declaring VectorIndexes was provisioned by '${VECTOR_ROUTE}', expected the SDK provider (sdk)" >&2
  exit 1
fi
echo "    table routed via SDK provider (provisionedBy=sdk)"
VECTOR_CREATION_V1="$(aws dynamodb describe-table --table-name "${VECTOR_TABLE}" --region "${REGION}" \
  --query 'Table.CreationDateTime' --output text)"
VECTOR_SHAPE_V1="$(vector_index_shape "${VECTOR_TABLE}")"
if [ "${VECTOR_SHAPE_V1}" != "vec1:embedding:3:COSINE:KEYS_ONLY:tenant=HASH:ACTIVE" ]; then
  echo "FAIL (go-to-k/cdkd#2762): AWS holds vector indexes '${VECTOR_SHAPE_V1}', expected 'vec1:embedding:3:COSINE:KEYS_ONLY:tenant=HASH:ACTIVE'" >&2
  exit 1
fi
echo "    vector indexes: ${VECTOR_SHAPE_V1}"

echo "==> Phase V2: no phantom drift, and the capture carries vec1 in its CFn shape"
OBSERVED_VECTOR_KEYS="$(jq -r --arg l "${VECTOR_LID}" \
  '[(.resources[$l].observedProperties.VectorIndexes // [])[] | keys[]] | unique | join(",")' "${STATE_JSON}")"
if [ "${OBSERVED_VECTOR_KEYS}" != "Dimensions,DistanceFunction,IndexName,Projection,SearchSchema,VectorAttribute" ]; then
  echo "FAIL (go-to-k/cdkd#2762): the observed VectorIndexes entry carries '${OBSERVED_VECTOR_KEYS}', expected the six CFn members only" >&2
  exit 1
fi
echo "    observed VectorIndexes keys: ${OBSERVED_VECTOR_KEYS}"
assert_vector_drift_clean "observed baseline"

echo "==> Phase V3: update — remove vec1, add vec2 on the same table"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${VECTOR_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
VECTOR_CREATION_V3="$(aws dynamodb describe-table --table-name "${VECTOR_TABLE}" --region "${REGION}" \
  --query 'Table.CreationDateTime' --output text)"
if [ "${VECTOR_CREATION_V1}" != "${VECTOR_CREATION_V3}" ]; then
  echo "FAIL (go-to-k/cdkd#2762): the vector-index table was REPLACED (CreationDateTime ${VECTOR_CREATION_V1} -> ${VECTOR_CREATION_V3})" >&2
  exit 1
fi
VECTOR_SHAPE_V3="$(vector_index_shape "${VECTOR_TABLE}")"
if [ "${VECTOR_SHAPE_V3}" != "vec2:embedding:4:EUCLIDEAN:INCLUDE+title:tenant=HASH:ACTIVE" ]; then
  echo "FAIL (go-to-k/cdkd#2762): after the update AWS holds vector indexes '${VECTOR_SHAPE_V3}', expected 'vec2:embedding:4:EUCLIDEAN:INCLUDE+title:tenant=HASH:ACTIVE' (vec1 deleted, vec2 created and settled)" >&2
  exit 1
fi
echo "    vector indexes: ${VECTOR_SHAPE_V3} (same table)"
assert_vector_drift_clean "after the update"

echo "==> Phase V3m (go-to-k/cdkd#5606): a VectorIndexes entry with a non-string IndexName is refused and vec2 stays"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_VECTOR_MALFORMED=true node "${LOCAL_DIST}" deploy "${VECTOR_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${VECTOR_MALFORMED_LOG}" 2>&1
VECTOR_MALFORMED_EXIT=$?
set -e
cat "${VECTOR_MALFORMED_LOG}"
VECTOR_SHAPE_V3M="$(vector_index_shape "${VECTOR_TABLE}")"
if [ "${VECTOR_SHAPE_V3M}" != "${VECTOR_SHAPE_V3}" ]; then
  echo "FAIL (go-to-k/cdkd#5606): the malformed VectorIndexes changed the live indexes: '${VECTOR_SHAPE_V3}' -> '${VECTOR_SHAPE_V3M}'" >&2
  exit 1
fi
if [ "${VECTOR_MALFORMED_EXIT}" -eq 0 ] \
  || ! grep -qF "every VectorIndexes entry must carry a string IndexName" "${VECTOR_MALFORMED_LOG}"; then
  echo "FAIL (go-to-k/cdkd#5606): the malformed VectorIndexes was not refused by name (exit ${VECTOR_MALFORMED_EXIT})" >&2
  exit 1
fi
echo "    refused; vector indexes: ${VECTOR_SHAPE_V3M}"

echo "==> Phase V3w (go-to-k/cdkd#5606): raise WarmThroughput on the table and on warmGsi"
CDKD_TEST_UPDATE=true CDKD_TEST_WARM_RAISE=true node "${LOCAL_DIST}" deploy "${VECTOR_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
# Vacuity guard: the arm proves something only if AWS is still UPDATING and answering the old
# value.
VECTOR_WARM_LIVE="$(aws dynamodb describe-table --table-name "${VECTOR_TABLE}" --region "${REGION}" --output json \
  | jq -r '[.Table.WarmThroughput, (.Table.GlobalSecondaryIndexes[] | select(.IndexName == "warmGsi") | .WarmThroughput)]
      | map("\(.Status):\(.ReadUnitsPerSecond)/\(.WriteUnitsPerSecond)") | join(" ")')"
if [ "${VECTOR_WARM_LIVE}" != "UPDATING:12000/4000 UPDATING:12000/4000" ]; then
  echo "FAIL (go-to-k/cdkd#5606): the arm needs the table and warmGsi UPDATING at the old 12000/4000 right after the deploy, got '${VECTOR_WARM_LIVE}': it cannot discriminate" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${VECTOR_STATE_KEY}" "${STATE_JSON}" --region "${REGION}" >/dev/null
OBSERVED_WARM="$(jq -r --arg l "${VECTOR_LID}" '.resources[$l].observedProperties
  | [.WarmThroughput, ((.GlobalSecondaryIndexes // [])[] | select(.IndexName == "warmGsi") | .WarmThroughput)]
  | map("\(.ReadUnitsPerSecond)/\(.WriteUnitsPerSecond)") | join(" ")' "${STATE_JSON}")"
if [ "${OBSERVED_WARM}" != "14000/6000 14000/6000" ]; then
  echo "FAIL (go-to-k/cdkd#5606): the deploy-time capture holds WarmThroughput '${OBSERVED_WARM}', expected the declared '14000/6000 14000/6000' (AWS read ${VECTOR_WARM_LIVE})" >&2
  exit 1
fi
echo "    AWS reads ${VECTOR_WARM_LIVE}; the capture holds ${OBSERVED_WARM}"
assert_vector_drift_clean "inside the warm throughput window"
vector_warm_settled() { # -> "<status>:<read>/<write>" for the table and warmGsi
  aws dynamodb describe-table --table-name "${VECTOR_TABLE}" --region "${REGION}" --output json \
    | jq -r '[.Table.WarmThroughput, (.Table.GlobalSecondaryIndexes[] | select(.IndexName == "warmGsi") | .WarmThroughput)]
        | map("\(.Status):\(.ReadUnitsPerSecond)/\(.WriteUnitsPerSecond)") | join(" ")'
}
echo "    waiting for AWS to settle both raises"
VECTOR_WARM_SETTLED=""
for _ in $(seq 1 100); do
  VECTOR_WARM_SETTLED="$(vector_warm_settled || true)"
  [ "${VECTOR_WARM_SETTLED}" = "ACTIVE:14000/6000 ACTIVE:14000/6000" ] && break
  sleep 15
done
if [ "${VECTOR_WARM_SETTLED}" != "ACTIVE:14000/6000 ACTIVE:14000/6000" ]; then
  echo "FAIL (go-to-k/cdkd#5606): the raise did not settle at 14000/6000 on the table and warmGsi within 25 minutes, last read '${VECTOR_WARM_SETTLED}'" >&2
  exit 1
fi
echo "    settled: ${VECTOR_WARM_SETTLED}"
assert_vector_drift_clean "after the warm throughput settled"

# Exit 0 with no refusal means a missed window or AWS accepting DeleteTable mid-build, so re-arm
# once and record vecRace's status.
VEC_ARM_MAX=2
VEC_ARM_HIT=""
VEC_RACE_STATUSES=""
for VEC_ARM in $(seq 1 ${VEC_ARM_MAX}); do
  echo "==> Phase V3b (go-to-k/cdkd#5574), arm ${VEC_ARM}/${VEC_ARM_MAX}: create a vector index out of band so DeleteTable meets it building"
  if ! VEC_RACE_ERR="$(aws dynamodb update-table --table-name "${VECTOR_TABLE}" \
    --vector-index-updates \
    '[{"Create":{"IndexName":"vecRace","VectorAttribute":{"AttributeName":"raceEmbedding"},"Dimensions":3,"DistanceFunction":"COSINE","Projection":{"ProjectionType":"KEYS_ONLY"}}}]' \
    --region "${REGION}" 2>&1 >/dev/null)"; then
    echo "FAIL (go-to-k/cdkd#5574): AWS / the CLI refused the out-of-band vector-index Create (an older aws CLI lacks --vector-index-updates), so the arm cannot reach a building index. It said: ${VEC_RACE_ERR}" >&2
    exit 1
  fi
  VEC_RACE_STATUS="$(aws dynamodb describe-table --table-name "${VECTOR_TABLE}" --region "${REGION}" \
    --query 'Table.VectorIndexes[?IndexName==`vecRace`].IndexStatus | [0]' --output text)"
  VEC_RACE_STATUSES="${VEC_RACE_STATUSES:+${VEC_RACE_STATUSES},}${VEC_RACE_STATUS}"
  echo "    vecRace is ${VEC_RACE_STATUS} before the destroy"

  echo "==> Phase V4: destroy the vector-index stack (arm ${VEC_ARM}/${VEC_ARM_MAX})"
  node "${LOCAL_DIST}" destroy "${VECTOR_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose 2>&1 | tee "${VECTOR_DESTROY_LOG}"
  if grep -qF "Cannot delete table while indexes are being" "${VECTOR_DESTROY_LOG}"; then
    VEC_ARM_HIT="yes"
    break
  fi
  if [ "${VEC_ARM}" -lt "${VEC_ARM_MAX}" ]; then
    echo "    note: AWS accepted the DeleteTable with no index-busy refusal (vecRace was ${VEC_RACE_STATUS} before the destroy); re-arming"
    aws dynamodb wait table-not-exists --table-name "${VECTOR_TABLE}" --region "${REGION}"
    CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${VECTOR_STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  fi
done
if [ -z "${VEC_ARM_HIT}" ]; then
  if [ "${VEC_RACE_STATUSES}" = "CREATING,CREATING" ]; then
    echo "FAIL (go-to-k/cdkd#5574): AWS accepted DeleteTable twice while vecRace was CREATING just before each destroy (no index-busy refusal in either log), so the issue's premise does not hold; record the measurement on the issue and drop this arm" >&2
  else
    echo "FAIL (go-to-k/cdkd#5574): ${VEC_ARM_MAX} armed destroys ran and AWS never refused a DeleteTable (vecRace statuses before each destroy: ${VEC_RACE_STATUSES}); the window was missed, so the retry path was not exercised and the arm needs a slower-settling index" >&2
  fi
  exit 1
fi
if ! grep -qF "AWS refused DeleteTable on ${VECTOR_TABLE} because a global secondary index or vector index is still being" "${VECTOR_DESTROY_LOG}"; then
  echo "FAIL (go-to-k/cdkd#5574): AWS refused the DeleteTable but cdkd printed no index-busy retry warning naming vector indexes" >&2
  exit 1
fi
if ! grep -qF ": a vector index still transitioning" "${VECTOR_DESTROY_LOG}"; then
  echo "FAIL (go-to-k/cdkd#5574): AWS refused the DeleteTable but the settle wait never reported polling a transitioning vector index" >&2
  exit 1
fi
VEC_SETTLE_TIMEOUTS="$(grep -cF "did not all reach ACTIVE within 60 DescribeTable polls" "${VECTOR_DESTROY_LOG}" || true)"
if [ "${VEC_SETTLE_TIMEOUTS}" != "0" ]; then
  echo "FAIL (go-to-k/cdkd#5574): the settle wait gave up at the 60-poll GSI re-arm ${VEC_SETTLE_TIMEOUTS} time(s) while a vector index built; the long vector-index cap did not apply" >&2
  exit 1
fi
# The 60-poll check is vacuous unless the build outlasted 60 polls; FAIL, not SKIP.
VEC_SETTLE_POLLS="$(grep -oE "\(${VECTOR_LID}\) settled after [0-9]+ DescribeTable polls" "${VECTOR_DESTROY_LOG}" \
  | grep -oE "[0-9]+ DescribeTable" | grep -oE "^[0-9]+" | sort -n | tail -1 || true)"
if [ -z "${VEC_SETTLE_POLLS}" ] || [ "${VEC_SETTLE_POLLS}" -le 60 ]; then
  echo "FAIL (go-to-k/cdkd#5574): the vector-index settle wait settled after '${VEC_SETTLE_POLLS:-no line}' polls, not past the 60-poll GSI re-arm, so this run cannot show the long vector-index cap applied" >&2
  exit 1
fi
echo "    one settle wait covered the vector build (${VEC_SETTLE_POLLS} DescribeTable polls)"
if grep -qF "Failed to delete DynamoDB table ${VECTOR_LID}" "${VECTOR_DESTROY_LOG}"; then
  echo "FAIL (go-to-k/cdkd#5574): the retry did not recover: destroy reported a failure for ${VECTOR_LID}" >&2
  exit 1
fi
rm -f "${VECTOR_DESTROY_LOG}"
echo "    AWS refused the DeleteTable while vecRace built, and cdkd waited it out and retried to success"
if gone_probe aws dynamodb describe-table --table-name "${VECTOR_TABLE}" --region "${REGION}"; then
  vector_table_status="GONE"
elif ! vector_table_status="$(aws dynamodb describe-table --table-name "${VECTOR_TABLE}" --region "${REGION}" \
    --query 'Table.TableStatus' --output text 2>&1)"; then
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${vector_table_status}"; then
    vector_table_status="GONE"
  else
    echo "FAIL: describe-table requery undetermined: ${vector_table_status}" >&2
    exit 1
  fi
fi
if [ "${vector_table_status}" != "GONE" ] && [ "${vector_table_status}" != "DELETING" ]; then
  echo "FAIL: table ${VECTOR_TABLE} still exists (status ${vector_table_status}) after destroy" >&2
  exit 1
fi
echo "    vector-index table deleted (status: ${vector_table_status})"
assert_gone "state file ${VECTOR_STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${VECTOR_STATE_KEY}"
echo "    vector-index stack state removed"
rm -f "${STATE_JSON}" "${DRIFT_JSON}"

lsi_table_of_state() { # -> the stack's one table's physical id, from its state record
  aws s3 cp "s3://${STATE_BUCKET}/${LSI_STATE_KEY}" "${STATE_JSON}" --region "${REGION}" >/dev/null
  jq -r '[.resources[] | select(.resourceType == "AWS::DynamoDB::Table") | .physicalId] | first // ""' "${STATE_JSON}"
}
lsi_names() { # $1 = table -> its LSI names, sorted, space-joined
  aws dynamodb describe-table --table-name "$1" --region "${REGION}" --output json \
    | jq -r '[(.Table.LocalSecondaryIndexes // [])[] | .IndexName] | sort | join(" ")'
}

echo "==> Phase L1: deploy the LSI table (lsi1 created with the table)"
env -u CDKD_TEST_LSI_REMOVED node "${LOCAL_DIST}" deploy "${LSI_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
LSI_TABLE_L1="$(lsi_table_of_state)"
if [ -z "${LSI_TABLE_L1}" ]; then
  echo "FAIL (go-to-k/cdkd#8635): no AWS::DynamoDB::Table in the LSI stack's state record" >&2
  exit 1
fi
if [ "$(lsi_names "${LSI_TABLE_L1}")" != "lsi1" ]; then
  echo "FAIL (go-to-k/cdkd#8635): ${LSI_TABLE_L1} holds LSIs '$(lsi_names "${LSI_TABLE_L1}")', expected 'lsi1'" >&2
  exit 1
fi
echo "    ${LSI_TABLE_L1} holds lsi1"

echo "==> Phase L2: removing the LSI list without --force-stateful-recreation is refused"
set +e
CDKD_TEST_LSI_REMOVED=true node "${LOCAL_DIST}" deploy "${LSI_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LSI_LOG}" 2>&1
LSI_L2_EXIT=$?
set -e
cat "${LSI_LOG}"
if [ "${LSI_L2_EXIT}" = "0" ]; then
  echo "FAIL (go-to-k/cdkd#8635): the LSI removal deployed without --force-stateful-recreation, though it replaces a stateful table" >&2
  exit 1
fi
if ! grep -qF "requires replacement (immutable property changed: LocalSecondaryIndexes" "${LSI_LOG}"; then
  echo "FAIL (go-to-k/cdkd#8635): the deploy failed, but not on the stateful-replacement guard for LocalSecondaryIndexes (the removal was not planned as a replacement)" >&2
  exit 1
fi
if [ "$(lsi_table_of_state)" != "${LSI_TABLE_L1}" ] || [ "$(lsi_names "${LSI_TABLE_L1}")" != "lsi1" ]; then
  echo "FAIL (go-to-k/cdkd#8635): the refused deploy changed the table (state now names '$(lsi_table_of_state)')" >&2
  exit 1
fi
echo "    refused by the stateful guard; ${LSI_TABLE_L1} untouched"

echo "==> Phase L3: with --force-stateful-recreation the table is replaced, as CloudFormation does"
CDKD_TEST_LSI_REMOVED=true node "${LOCAL_DIST}" deploy "${LSI_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes
LSI_TABLE_L3="$(lsi_table_of_state)"
if [ -z "${LSI_TABLE_L3}" ] || [ "${LSI_TABLE_L3}" = "${LSI_TABLE_L1}" ]; then
  echo "FAIL (go-to-k/cdkd#8635): the state record names '${LSI_TABLE_L3}' after the removal, expected a NEW table (was ${LSI_TABLE_L1})" >&2
  exit 1
fi
if [ -n "$(lsi_names "${LSI_TABLE_L3}")" ]; then
  echo "FAIL (go-to-k/cdkd#8635): the replacement ${LSI_TABLE_L3} holds LSIs '$(lsi_names "${LSI_TABLE_L3}")', expected none" >&2
  exit 1
fi
aws dynamodb wait table-not-exists --table-name "${LSI_TABLE_L1}" --region "${REGION}"
assert_gone "the replaced table ${LSI_TABLE_L1} still exists" aws dynamodb describe-table --table-name "${LSI_TABLE_L1}" --region "${REGION}"
echo "    replaced: ${LSI_TABLE_L1} -> ${LSI_TABLE_L3} (no LSI); the old table is gone"

echo "==> Phase L4: destroy the LSI stack"
node "${LOCAL_DIST}" destroy "${LSI_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
aws dynamodb wait table-not-exists --table-name "${LSI_TABLE_L3}" --region "${REGION}"
assert_gone "table ${LSI_TABLE_L3} still exists after destroy" aws dynamodb describe-table --table-name "${LSI_TABLE_L3}" --region "${REGION}"
assert_gone "state file ${LSI_STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LSI_STATE_KEY}"
echo "    LSI stack destroyed, state removed"
rm -f "${STATE_JSON}" "${LSI_LOG}"

# Arm with a GSI CREATE (a capacity update settles too fast). A missed window exits 0 and re-arms;
# a broken retry aborts at the destroy.
ARM_MAX=2
ARM_HIT=""
RACE_INDEX_STATUS=""
for ARM in $(seq 1 ${ARM_MAX}); do
  echo "==> Phase 3a (Issue #1931), arm ${ARM}/${ARM_MAX}: create a GSI out of band so DeleteTable is refused"
  if ! RACE_ERR="$(aws dynamodb update-table \
    --table-name "${TABLE_NAME}" \
    --attribute-definitions AttributeName=raceKey,AttributeType=S \
    --global-secondary-index-updates \
    '[{"Create":{"IndexName":"raceIdx","KeySchema":[{"AttributeName":"raceKey","KeyType":"HASH"}],"Projection":{"ProjectionType":"KEYS_ONLY"}}}]' \
    --region "${REGION}" 2>&1 >/dev/null)"; then
    echo "FAIL: issue #1931 — AWS refused the out-of-band UpdateTable, so no index ever entered a transitional state and the retry path cannot be reached. AWS said: ${RACE_ERR}" >&2
    exit 1
  fi

  RACE_INDEX_STATUS="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query 'Table.GlobalSecondaryIndexes[?IndexName==`raceIdx`].IndexStatus | [0]' --output text)"
  echo "    raceIdx is ${RACE_INDEX_STATUS} — the DeleteTable below has to be refused"

  # `--verbose` and the tee are required: 3b greps AWS's refusal from the log. pipefail must abort
  # on a failed destroy.
  echo "==> Phase 3: destroy (arm ${ARM}/${ARM_MAX})"
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose 2>&1 | tee "${DESTROY_LOG}"

  if grep -qF "Cannot delete table while indexes are being" "${DESTROY_LOG}"; then
    ARM_HIT="yes"
    break
  fi

  if [ "${ARM}" -lt "${ARM_MAX}" ]; then
    echo "    note: AWS accepted the DeleteTable, so raceIdx had reached ACTIVE before it landed (last status observed before the destroy: ${RACE_INDEX_STATUS}); re-arming"
    aws dynamodb wait table-not-exists --table-name "${TABLE_NAME}" --region "${REGION}"
    env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
    for i in 1 2 3 4 5; do
      aws dynamodb put-item --table-name "${TABLE_NAME}" --region "${REGION}" \
        --item "{\"pk\":{\"S\":\"p${i}\"},\"gsipk\":{\"S\":\"g${i}\"},\"payload\":{\"S\":\"${ITEM_PAYLOAD}\"}}" \
        >/dev/null
    done
  fi
done

echo "==> Phase 3b (Issue #1931): assert the destroy ABSORBED an index-busy DeleteTable refusal"
if [ -z "${ARM_HIT}" ]; then
  echo "FAIL: issue #1931 — ${ARM_MAX} armed destroys ran and AWS never refused a DeleteTable, so the retry path was not exercised (last raceIdx status observed before a destroy: ${RACE_INDEX_STATUS}). AWS is settling index creates faster than it did when this arm was written; the driver needs a slower-settling condition." >&2
  exit 1
fi
if ! grep -qF "Retrying GsiTable" "${DESTROY_LOG}"; then
  echo "FAIL: issue #1931 — AWS refused the DeleteTable but cdkd logged no retry for GsiTable; the delete did not go through withRetry" >&2
  exit 1
fi
if ! grep -qF "AWS refused DeleteTable on ${TABLE_NAME}" "${DESTROY_LOG}"; then
  echo "FAIL: issue #1931 — cdkd retried but printed no warning naming the cause; withRetry announces only at debug level, so a default-verbosity run would have shown nothing while the delete spent minutes re-polling" >&2
  exit 1
fi
if grep -qF "Failed to delete DynamoDB table GsiTable" "${DESTROY_LOG}"; then
  echo "FAIL: issue #1931 — the retry did not recover: destroy reported a failure for GsiTable" >&2
  exit 1
fi
rm -f "${DESTROY_LOG}"
echo "    AWS refused the DeleteTable and cdkd retried it to success"

if gone_probe aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}"; then
  status="GONE"
elif ! status="$(aws dynamodb describe-table --table-name "${TABLE_NAME}" --region "${REGION}" \
    --query 'Table.TableStatus' --output text 2>&1)"; then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${status}" \
    && status="GONE" \
    || { echo "FAIL: describe-table requery undetermined: ${status}" >&2; exit 1; }
fi
if [ "${status}" != "GONE" ] && [ "${status}" != "DELETING" ]; then
  echo "FAIL: table ${TABLE_NAME} still exists (status ${status}) after destroy" >&2
  exit 1
fi
echo "    table deleted (status: ${status})"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — DynamoDB GSI add is an in-place UPDATE (no replacement), an in-use table with a GSI reports no phantom drift (issue #1767) even against a stale pre-#1767 baseline (issue #1812), a per-index ContributorInsightsSpecification is applied, read back, reverted and removed (issue #1782), VectorIndexes are created, added and removed on the SDK route (go-to-k/cdkd#2762) and a destroy waits out a building vector index (go-to-k/cdkd#5574), and destroy absorbs the index-busy DeleteTable refusal (issue #1931); all phases passed"
