#!/usr/bin/env bash

set -euo pipefail

# The `aws` first-arg guard stops a shell "command not found" from matching the not-found
# signature and passing silently.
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

# No `2>/dev/null` or fallback: a failed read must abort. An absent key prints as `None` with
# --output text.
table_query() { # usage: table_query <table-name> <jmespath> -> value
  aws glue get-table \
    --database-name "${DB_NAME}" --name "$1" --region "${REGION}" \
    --query "$2" --output text
}

db_query() { # usage: db_query <jmespath> -> value
  aws glue get-database --name "${DB_NAME}" --region "${REGION}" --query "$1" --output text
}

assert_iceberg_markers() { # usage: assert_iceberg_markers "<phase label>"
  local phase="$1"
  local table_type metadata_location table_type_upper

  table_type="$(table_query "${TABLE_NAME}" 'Table.Parameters.table_type')"
  table_type_upper="$(echo "${table_type}" | tr '[:lower:]' '[:upper:]')"
  if [ "${table_type_upper}" != "ICEBERG" ]; then
    echo "FAIL: ${phase}: Table.Parameters.table_type is '${table_type}', expected 'ICEBERG'" >&2
    echo "      after CREATE this means the #609 OpenTableFormatInput silent-drop is NOT closed;" >&2
    echo "      after UPDATE it means the #1461 AWS-managed-Parameters wipe is NOT closed." >&2
    aws glue get-table --database-name "${DB_NAME}" --name "${TABLE_NAME}" --region "${REGION}" \
      --query 'Table.Parameters' --output json >&2
    exit 1
  fi

  metadata_location="$(table_query "${TABLE_NAME}" 'Table.Parameters.metadata_location')"
  case "${metadata_location}" in
    s3://*)
      ;;
    *)
      echo "FAIL: ${phase}: Table.Parameters.metadata_location is '${metadata_location}', expected an s3:// URI" >&2
      echo "      after CREATE this means MetadataOperation: CREATE did not write Iceberg metadata (#609/#1408);" >&2
      echo "      after UPDATE it means the #1461 AWS-managed-Parameters wipe is NOT closed." >&2
      aws glue get-table --database-name "${DB_NAME}" --name "${TABLE_NAME}" --region "${REGION}" \
        --query 'Table.Parameters' --output json >&2
      exit 1
      ;;
  esac
  echo "    OK: ${phase}: table_type == ICEBERG, metadata_location == ${metadata_location}"
}

cd "$(dirname "$0")"

STACK="DataAnalyticsStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match the fixture's database name (lowercased).
DB_NAME_FALLBACK="$(echo "${STACK}-analytics-db" | tr '[:upper:]' '[:lower:]')"
ICEBERG_TABLE_NAME="events_iceberg"
EVENTS_TABLE_NAME="events"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

. ../cr-log-groups.sh

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local destroy_rc=1
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    # Sweep state only if destroy succeeded, or the resources it still records are orphaned.
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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

echo "==> Phase 1: deploy with the local binary"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

DB_NAME=$(echo "${STATE}" | jq -r '.outputs.DatabaseName // empty')
if [ -z "${DB_NAME}" ]; then
  DB_NAME="${DB_NAME_FALLBACK}"
fi
TABLE_NAME=$(echo "${STATE}" | jq -r '.outputs.IcebergTableName // empty')
if [ -z "${TABLE_NAME}" ]; then
  TABLE_NAME="${ICEBERG_TABLE_NAME}"
fi
echo "    Using database '${DB_NAME}', iceberg table '${TABLE_NAME}'"

# GetTable does not echo OpenTableFormatInput. CloudFormation cannot deploy
# IcebergInput.IcebergTableInput in any shape.
assert_iceberg_markers "after CREATE"

EVENTS_CLASSIFICATION="$(table_query "${EVENTS_TABLE_NAME}" 'Table.Parameters.classification')"
EVENTS_OWNER_TEAM="$(table_query "${EVENTS_TABLE_NAME}" 'Table.Parameters.owner_team')"
if [ "${EVENTS_CLASSIFICATION}" != "json" ] || [ "${EVENTS_OWNER_TEAM}" != "analytics" ]; then
  echo "FAIL: after CREATE: expected events Parameters {classification=json, owner_team=analytics}, got {classification=${EVENTS_CLASSIFICATION}, owner_team=${EVENTS_OWNER_TEAM}}" >&2
  exit 1
fi
echo "    OK: user-authored events Parameters present after CREATE"

DB_KEEP="$(db_query 'Database.Parameters.keep_me')"
DB_DROP="$(db_query 'Database.Parameters.drop_me')"
if [ "${DB_KEEP}" != "yes" ] || [ "${DB_DROP}" != "phase-1-only" ]; then
  echo "FAIL: after CREATE: expected database Parameters {keep_me=yes, drop_me=phase-1-only}, got {keep_me=${DB_KEEP}, drop_me=${DB_DROP}}" >&2
  exit 1
fi
echo "    OK: user-authored database Parameters present after CREATE"

echo "==> Injecting an out-of-band (AWS-authored-equivalent) database parameter"
DB_LIVE_JSON="$(aws glue get-database --name "${DB_NAME}" --region "${REGION}" --query 'Database' --output json)"
# Delete only the read-only members: UpdateDatabase replaces wholesale, so an allow-list would
# drop other fields.
DB_INJECT_INPUT="$(printf '%s' "${DB_LIVE_JSON}" | jq -c '
  del(.CatalogId, .CreateTime)
  | .Parameters = ((.Parameters // {}) + {"out_of_band_marker": "must-survive"})
  | with_entries(select(.value != null))')"
aws glue update-database --name "${DB_NAME}" --region "${REGION}" \
  --database-input "${DB_INJECT_INPUT}" >/dev/null
if [ "$(db_query 'Database.Parameters.out_of_band_marker')" != "must-survive" ]; then
  echo "FAIL: the out-of-band database parameter injection did not take" >&2
  exit 1
fi
echo "    OK: out_of_band_marker injected"

echo "==> Injecting out-of-band (crawler-equivalent) StorageDescriptor members onto '${EVENTS_TABLE_NAME}' (#1479)"
EVENTS_LIVE_JSON="$(aws glue get-table --database-name "${DB_NAME}" --name "${EVENTS_TABLE_NAME}" --region "${REGION}" --query 'Table' --output json)"
EVENTS_INJECT_INPUT="$(printf '%s' "${EVENTS_LIVE_JSON}" | jq -c '
  del(.DatabaseName, .CreateTime, .UpdateTime, .LastAccessTime, .CreatedBy,
      .IsRegisteredWithLakeFormation, .CatalogId, .VersionId,
      .IsMultiDialectView, .IsMaterializedView)
  | .StorageDescriptor.Parameters = ((.StorageDescriptor.Parameters // {}) + {"UPDATED_BY_CRAWLER": "cdkd-1479-sim"})
  | .StorageDescriptor.SerdeInfo.Parameters = ((.StorageDescriptor.SerdeInfo.Parameters // {}) + {"crawler.added": "yes"})
  | with_entries(select(.value != null))')"
aws glue update-table --database-name "${DB_NAME}" --region "${REGION}" \
  --table-input "${EVENTS_INJECT_INPUT}" >/dev/null
if [ "$(table_query "${EVENTS_TABLE_NAME}" 'Table.StorageDescriptor.Parameters.UPDATED_BY_CRAWLER')" != "cdkd-1479-sim" ]; then
  echo "FAIL: the out-of-band StorageDescriptor.Parameters injection did not take" >&2
  exit 1
fi
if [ "$(table_query "${EVENTS_TABLE_NAME}" 'Table.StorageDescriptor.SerdeInfo.Parameters."crawler.added"')" != "yes" ]; then
  echo "FAIL: the out-of-band SerdeInfo.Parameters injection did not take" >&2
  exit 1
fi
echo "    OK: crawler-equivalent SD members injected"

ICEBERG_CREATE_TIME_BEFORE="$(table_query "${TABLE_NAME}" 'Table.CreateTime')"
if [ -z "${ICEBERG_CREATE_TIME_BEFORE}" ] || [ "${ICEBERG_CREATE_TIME_BEFORE}" = "None" ]; then
  echo "FAIL: could not read Table.CreateTime before the update phase" >&2
  exit 1
fi

echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (unrelated TableInput edit)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

ICEBERG_DESCRIPTION="$(table_query "${TABLE_NAME}" 'Table.Description')"
if [ "${ICEBERG_DESCRIPTION}" != "phase-2 update" ]; then
  echo "FAIL: after UPDATE: Table.Description is '${ICEBERG_DESCRIPTION}', expected 'phase-2 update' (the UpdateTable never landed, so the Parameters assertions below would be vacuous)" >&2
  exit 1
fi
echo "    OK: the unrelated TableInput.Description edit reached AWS"

ICEBERG_CREATE_TIME_AFTER="$(table_query "${TABLE_NAME}" 'Table.CreateTime')"
if [ "${ICEBERG_CREATE_TIME_AFTER}" != "${ICEBERG_CREATE_TIME_BEFORE}" ]; then
  echo "FAIL: after UPDATE: Table.CreateTime changed (${ICEBERG_CREATE_TIME_BEFORE} -> ${ICEBERG_CREATE_TIME_AFTER}) -- the table was REPLACED, not updated in place, so the Iceberg assertions below would only prove a fresh create" >&2
  exit 1
fi
echo "    OK: Table.CreateTime unchanged (the update was in-place, not a replacement)"

assert_iceberg_markers "after UPDATE"

EVENTS_CLASSIFICATION="$(table_query "${EVENTS_TABLE_NAME}" 'Table.Parameters.classification')"
EVENTS_OWNER_TEAM="$(table_query "${EVENTS_TABLE_NAME}" 'Table.Parameters.owner_team')"
if [ "${EVENTS_OWNER_TEAM}" != "None" ]; then
  echo "FAIL: after UPDATE: events Parameters.owner_team is '${EVENTS_OWNER_TEAM}', expected it to be REMOVED (the #1461 merge must not resurrect a user-removed parameter)" >&2
  exit 1
fi
if [ "${EVENTS_CLASSIFICATION}" != "json" ]; then
  echo "FAIL: after UPDATE: events Parameters.classification is '${EVENTS_CLASSIFICATION}', expected 'json' (a kept user parameter must pass through unchanged)" >&2
  exit 1
fi
echo "    OK: user-removed events parameter is gone, kept one passed through"

SD_CRAWLER_MARKER="$(table_query "${EVENTS_TABLE_NAME}" 'Table.StorageDescriptor.Parameters.UPDATED_BY_CRAWLER')"
if [ "${SD_CRAWLER_MARKER}" != "cdkd-1479-sim" ]; then
  echo "FAIL: after UPDATE: StorageDescriptor.Parameters.UPDATED_BY_CRAWLER is '${SD_CRAWLER_MARKER}', expected 'cdkd-1479-sim' (the #1479 SD-subtree merge is NOT closed)" >&2
  exit 1
fi
SERDE_CRAWLER_MARKER="$(table_query "${EVENTS_TABLE_NAME}" 'Table.StorageDescriptor.SerdeInfo.Parameters."crawler.added"')"
if [ "${SERDE_CRAWLER_MARKER}" != "yes" ]; then
  echo "FAIL: after UPDATE: SerdeInfo.Parameters.\"crawler.added\" is '${SERDE_CRAWLER_MARKER}', expected 'yes' (the #1479 SerdeInfo bag merge is NOT closed)" >&2
  exit 1
fi
EVENTS_SERDE_LIB="$(table_query "${EVENTS_TABLE_NAME}" 'Table.StorageDescriptor.SerdeInfo.SerializationLibrary')"
if [ "${EVENTS_SERDE_LIB}" != "org.openx.data.jsonserde.JsonSerDe" ]; then
  echo "FAIL: after UPDATE: SerdeInfo.SerializationLibrary is '${EVENTS_SERDE_LIB}', expected the template value (the merge must not clobber template-declared members)" >&2
  exit 1
fi
EVENTS_COLUMN_COUNT="$(table_query "${EVENTS_TABLE_NAME}" 'length(Table.StorageDescriptor.Columns)')"
if [ "${EVENTS_COLUMN_COUNT}" != "3" ]; then
  echo "FAIL: after UPDATE: events Columns count is '${EVENTS_COLUMN_COUNT}', expected 3 (template-declared Columns must round-trip)" >&2
  exit 1
fi
echo "    OK: crawler-equivalent SD members survived the unrelated update; template-declared SD members intact (#1479)"

DB_MARKER="$(db_query 'Database.Parameters.out_of_band_marker')"
DB_KEEP="$(db_query 'Database.Parameters.keep_me')"
DB_DROP="$(db_query 'Database.Parameters.drop_me')"
DB_DESCRIPTION="$(db_query 'Database.Description')"
if [ "${DB_DESCRIPTION}" != "phase-2 update" ]; then
  echo "FAIL: after UPDATE: Database.Description is '${DB_DESCRIPTION}', expected 'phase-2 update' (the UpdateDatabase never landed, so the assertions below would be vacuous)" >&2
  exit 1
fi
if [ "${DB_MARKER}" != "must-survive" ]; then
  echo "FAIL: after UPDATE: database Parameters.out_of_band_marker is '${DB_MARKER}', expected 'must-survive' (UpdateDatabase wiped an entry no template side declared -- the #1461 database half is NOT closed)" >&2
  exit 1
fi
if [ "${DB_DROP}" != "None" ]; then
  echo "FAIL: after UPDATE: database Parameters.drop_me is '${DB_DROP}', expected it to be REMOVED (the merge must not resurrect a user-removed database parameter)" >&2
  exit 1
fi
if [ "${DB_KEEP}" != "yes" ]; then
  echo "FAIL: after UPDATE: database Parameters.keep_me is '${DB_KEEP}', expected 'yes' (a kept user parameter must pass through unchanged)" >&2
  exit 1
fi
echo "    OK: database AWS-authored parameter survived, user removal applied, kept one unchanged"

# UpdateTable's VersionId is not documented as a precondition. Probe `events`, never Iceberg, to
# avoid half-writing it.
echo "==> Phase 2b: proving UpdateTable VersionId is a precondition (not advisory)"
EVENTS_LIVE_JSON="$(aws glue get-table --database-name "${DB_NAME}" --name "${EVENTS_TABLE_NAME}" --region "${REGION}" --query 'Table' --output json)"
STALE_VERSION_ID="$(printf '%s' "${EVENTS_LIVE_JSON}" | jq -r '.VersionId // empty')"
if [ -z "${STALE_VERSION_ID}" ]; then
  echo "FAIL: GetTable returned no VersionId for ${EVENTS_TABLE_NAME} -- cdkd's concurrency guard can never attach a precondition, so it is dead code. Remove the guard or find the shape that does return one." >&2
  exit 1
fi
echo "    Current VersionId: ${STALE_VERSION_ID}"

# UpdateTable rejects GetTable's read-only members; delete them, since an allow-list would drop
# the rest of the table.
EVENTS_TABLE_INPUT="$(printf '%s' "${EVENTS_LIVE_JSON}" | jq -c '
  del(.DatabaseName, .CatalogId, .CreateTime, .UpdateTime, .CreatedBy,
      .IsRegisteredWithLakeFormation, .VersionId, .FederatedTable,
      .IsMultiDialectView, .IsMaterializedView, .Status, .LastAccessTime,
      .LastAnalyzedTime)
  | with_entries(select(.value != null))')"

BUMPED_TABLE_INPUT="$(printf '%s' "${EVENTS_TABLE_INPUT}" | jq -c '.Description = "version-bump-probe"')"
aws glue update-table --database-name "${DB_NAME}" --region "${REGION}" \
  --table-input "${BUMPED_TABLE_INPUT}" >/dev/null

NEW_VERSION_ID="$(table_query "${EVENTS_TABLE_NAME}" 'Table.VersionId')"
if [ "${NEW_VERSION_ID}" = "${STALE_VERSION_ID}" ]; then
  echo "FAIL: VersionId did not advance after an out-of-band UpdateTable (${STALE_VERSION_ID} -> ${NEW_VERSION_ID}); the probe cannot distinguish stale from current, so it cannot prove anything." >&2
  exit 1
fi
echo "    VersionId advanced: ${STALE_VERSION_ID} -> ${NEW_VERSION_ID}"

PROBE_TABLE_INPUT="$(printf '%s' "${EVENTS_TABLE_INPUT}" | jq -c '.Description = "stale-version-probe"')"
set +e
STALE_UPDATE_OUT="$(aws glue update-table \
  --database-name "${DB_NAME}" --region "${REGION}" \
  --table-input "${PROBE_TABLE_INPUT}" \
  --version-id "${STALE_VERSION_ID}" 2>&1)"
STALE_UPDATE_RC=$?
set -e

if [ "${STALE_UPDATE_RC}" -eq 0 ]; then
  echo "FAIL: AWS ACCEPTED an UpdateTable carrying a stale VersionId (${STALE_VERSION_ID}, current ${NEW_VERSION_ID})." >&2
  echo "      UpdateTable's VersionId is therefore ADVISORY, not a precondition, and cdkd's" >&2
  echo "      TOCTOU guard in GlueProvider.updateTable is a PLACEBO: it cannot detect a" >&2
  echo "      concurrent Iceberg commit and must be removed rather than shipped, with the" >&2
  echo "      exposure documented instead. See issue #1461." >&2
  exit 1
fi

if ! grep -qiE 'ConcurrentModification|concurrent' <<<"${STALE_UPDATE_OUT}"; then
  echo "FAIL: the stale-VersionId UpdateTable was refused, but NOT with a concurrency error -- so this does not prove the precondition works. AWS said: ${STALE_UPDATE_OUT}" >&2
  exit 1
fi
echo "    OK: AWS refused the stale-VersionId UpdateTable with a concurrency error"
echo "        (UpdateTable.VersionId IS a precondition -- cdkd's TOCTOU guard is real)"

echo "==> Phase 3: destroy"
# CDKD_TEST_UPDATE stays set so destroy synths the shape that is deployed.
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "Glue Iceberg table ${DB_NAME}.${TABLE_NAME} still exists after destroy" aws glue get-table --database-name "${DB_NAME}" --name "${TABLE_NAME}" --region "${REGION}"
echo "    OK: Glue Iceberg table is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> data-analytics test passed (Iceberg backfill #609 + AWS-managed Parameters survive UPDATE #1461 + out-of-band SD members survive UPDATE #1479 + clean destroy)"
