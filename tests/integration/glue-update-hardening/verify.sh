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
# A caller's exported CDKD_TEST_REMOVAL would drop the removed properties from every earlier
# synth.
unset CDKD_TEST_REMOVAL CDKD_TEST_DROP_TABLE_NAME

STACK="GlueUpdateHardeningStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOWER="$(echo "${STACK}" | tr '[:upper:]' '[:lower:]')"
CDKD_TEST_RULESET_ID="$(node -p 'require("node:crypto").randomUUID()')"
export CDKD_TEST_RULESET_ID
RULESET_NAME="${LOWER}-${CDKD_TEST_RULESET_ID}"
JOB_NAME_FALLBACK="${LOWER}-etl-job"
WORKFLOW_NAME_FALLBACK="${LOWER}-workflow"
CRAWLER_NAME_FALLBACK="${LOWER}-crawler"
TRIGGER_NAME_FALLBACK="${LOWER}-trigger"
EVENT_TRIGGER_NAME_FALLBACK="${LOWER}-event-trigger"
CONNECTION_NAME="${LOWER}-connection"
AUTH_CONNECTION_NAME="${LOWER}-auth-${CDKD_TEST_RULESET_ID}"
AUTH_SECRET_NAME="${LOWER}-auth-${CDKD_TEST_RULESET_ID}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

TABLE_DB_NAME="${LOWER}-table-db"
PIPE_TABLE_LID="PipeNamedTable"
PIPE_TABLE_NAME="x|y"
DECOY_TABLE_NAME="x"
RENAME_FROM="${LOWER}-rename-a"
RENAME_TO="${LOWER}-rename-b"
SEP_TABLE_NAME="${LOWER}-sep|table"
PIPE_DB_NAME="${LOWER}-pipe|db"
PIPE_DB_TABLE_NAME="${LOWER}-in-pipe-db"
VIEW_TABLE_NAME="${LOWER}-view"
SCHEMA_TABLE_NAME="${LOWER}-schema-ref"
REGISTRY_NAME="${LOWER}-reg"
SCHEMA_NAME="${LOWER}-sch"
TAGGED_LG_NAME="/cdkd-integ/${STACK}-tagged"
CRAWLER_DB_NAME="${LOWER}-crawler-db"
DESTROY_LOG="${TMPDIR:-/tmp}/cdkd-6752-glue-destroy.$$.log"
CRAWL_EVENTS="${TMPDIR:-/tmp}/cdkd-7398-glue-crawl.$$.log"
CRAWL_STOP="${TMPDIR:-/tmp}/cdkd-7398-glue-crawl.$$.stop"
CRAWL_DRIVER_PID=""

# The stop file lets an in-flight `aws` call finish instead of orphaning it; kill is the fallback.
stop_crawl_driver() {
  ( set +eu
    [ -n "${CRAWL_DRIVER_PID}" ] || exit 0
    touch "${CRAWL_STOP}"
    for _ in $(seq 1 120); do
      kill -0 "${CRAWL_DRIVER_PID}" 2>/dev/null || break
      sleep 0.5
    done
    kill -0 "${CRAWL_DRIVER_PID}" 2>/dev/null && kill "${CRAWL_DRIVER_PID}" 2>/dev/null
    exit 0 )
  wait "${CRAWL_DRIVER_PID:-0}" 2>/dev/null || true
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${CRAWL_DRIVER_PID}" ] && stop_crawl_driver
  CRAWL_DRIVER_PID=""
  local t
  for t in "${PIPE_TABLE_NAME}" "${DECOY_TABLE_NAME}" "${RENAME_TO}" "${SEP_TABLE_NAME}" \
    "${VIEW_TABLE_NAME}" "${SCHEMA_TABLE_NAME}"; do
    aws glue delete-table --database-name "${TABLE_DB_NAME}" --name "${t}" \
      --region "${REGION}" >/dev/null 2>&1
  done
  aws glue delete-table --database-name "${PIPE_DB_NAME}" --name "${PIPE_DB_TABLE_NAME}" \
    --region "${REGION}" >/dev/null 2>&1
  aws glue delete-database --name "${PIPE_DB_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws glue delete-connection --connection-name "${CONNECTION_NAME}" \
    --region "${REGION}" >/dev/null 2>&1
  aws glue delete-connection --connection-name "${AUTH_CONNECTION_NAME}" \
    --region "${REGION}" >/dev/null 2>&1
  aws secretsmanager delete-secret --secret-id "${AUTH_SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  aws glue delete-registry --registry-id "RegistryName=${REGISTRY_NAME}" \
    --region "${REGION}" >/dev/null 2>&1
  local destroy_rc=1
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  aws glue delete-data-quality-ruleset --name "${RULESET_NAME}" \
    --region "${REGION}" >/dev/null 2>&1
  # Never sweep with an empty or foreign STACK: the prefix would widen to other Lambda log groups.
  case "${STACK}" in
    GlueUpdateHardening?*)
      local lg
      for lg in $(aws logs describe-log-groups \
        --log-group-name-prefix "/aws/lambda/${STACK}" --region "${REGION}" \
        --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
        aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1
      done
      aws logs delete-log-group --log-group-name "${TAGGED_LG_NAME}" --region "${REGION}" >/dev/null 2>&1
      aws glue delete-database --name "${CRAWLER_DB_NAME}" --region "${REGION}" >/dev/null 2>&1
      aws logs delete-log-stream --log-group-name /aws-glue/crawlers \
        --log-stream-name "${CRAWLER_NAME:-${CRAWLER_NAME_FALLBACK}}" --region "${REGION}" >/dev/null 2>&1
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK '${STACK}' is not this fixture's stack" >&2
      ;;
  esac
  rm -f "${DESTROY_LOG}" "${CRAWL_EVENTS}" "${CRAWL_STOP}"
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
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
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

check_ruleset() {
  local state="$1" present="$2"
  jq -e --arg name "${RULESET_NAME}" --arg token "${CDKD_TEST_RULESET_ID}" --argjson present "${present}" '
    .resources.QualityRules |
    .resourceType == "AWS::Glue::DataQualityRuleset" and
    .provisionedBy == "cc-api" and .physicalId == $name and
    .properties.Name == $name and .properties.Ruleset == "Rules = [ RowCount > 1 ]" and
    (if $present then .properties.ClientToken == $token else (.properties | has("ClientToken") | not) end)
  ' <<<"${state}" >/dev/null || {
    echo "FAIL: expected Glue ruleset on Cloud Control with ClientToken present=${present} (#8310)" >&2
    exit 1
  }
  aws glue get-data-quality-ruleset --name "${RULESET_NAME}" --region "${REGION}" |
    jq -er --arg name "${RULESET_NAME}" 'select(.Name == $name and .Ruleset == "Rules = [ RowCount > 1 ]") | .CreatedOn // empty'
}
CREATED_ON="$(check_ruleset "${STATE}" true)" || { echo "FAIL: initial Glue ruleset (#8310)" >&2; exit 1; }

JOB_NAME=$(echo "${STATE}" | jq -r '.outputs.JobName // empty')
[ -z "${JOB_NAME}" ] && JOB_NAME="${JOB_NAME_FALLBACK}"
WORKFLOW_NAME=$(echo "${STATE}" | jq -r '.outputs.WorkflowName // empty')
[ -z "${WORKFLOW_NAME}" ] && WORKFLOW_NAME="${WORKFLOW_NAME_FALLBACK}"
CRAWLER_NAME=$(echo "${STATE}" | jq -r '.outputs.CrawlerName // empty')
[ -z "${CRAWLER_NAME}" ] && CRAWLER_NAME="${CRAWLER_NAME_FALLBACK}"
TRIGGER_NAME=$(echo "${STATE}" | jq -r '.outputs.TriggerName // empty')
[ -z "${TRIGGER_NAME}" ] && TRIGGER_NAME="${TRIGGER_NAME_FALLBACK}"
EVENT_TRIGGER_NAME=$(echo "${STATE}" | jq -r '.outputs.EventTriggerName // empty')
[ -z "${EVENT_TRIGGER_NAME}" ] && EVENT_TRIGGER_NAME="${EVENT_TRIGGER_NAME_FALLBACK}"
CRAWLER_TABLE_NAME=$(echo "${STATE}" | jq -r '.outputs.CrawlerTableName // empty')
if [ -z "${CRAWLER_TABLE_NAME}" ]; then
  echo "FAIL: state has no CrawlerTableName output after deploy" >&2
  exit 1
fi
SKEWED_DB_NAME=$(echo "${STATE}" | jq -r '.outputs.SkewedTableDbName // empty')
[ -z "${SKEWED_DB_NAME}" ] && SKEWED_DB_NAME="${LOWER}-table-db"
SKEWED_TABLE_NAME=$(echo "${STATE}" | jq -r '.outputs.SkewedTableName // empty')
[ -z "${SKEWED_TABLE_NAME}" ] && SKEWED_TABLE_NAME="${LOWER}-skewed-table"
LINK_DB_NAME="${LOWER}-link-db"
PERM_DB_NAME="${LOWER}-perm-db"

echo "    Using job '${JOB_NAME}', workflow '${WORKFLOW_NAME}', crawler '${CRAWLER_NAME}', trigger '${TRIGGER_NAME}', crawler table '${CRAWLER_TABLE_NAME}'"

UNNAMED_WORKFLOW_NAME=$(echo "${STATE}" | jq -r '.outputs.UnnamedWorkflowName // empty')
case "${UNNAMED_WORKFLOW_NAME}" in
  "${STACK}-UnnamedWorkflow"?*) ;;
  *)
    echo "FAIL: issue #7366 — the unnamed workflow's Ref is '${UNNAMED_WORKFLOW_NAME}', not a name generated from ${STACK}-UnnamedWorkflow" >&2
    exit 1
    ;;
esac
UNNAMED_WF_LIVE=$(aws glue get-workflow --name "${UNNAMED_WORKFLOW_NAME}" --region "${REGION}" \
  --query 'Workflow.Name' --output text) || { echo "FAIL: get-workflow ${UNNAMED_WORKFLOW_NAME} failed" >&2; exit 1; }
if [ "${UNNAMED_WF_LIVE}" != "${UNNAMED_WORKFLOW_NAME}" ]; then
  echo "FAIL: issue #7366 — get-workflow returned '${UNNAMED_WF_LIVE}', not '${UNNAMED_WORKFLOW_NAME}'" >&2
  exit 1
fi
echo "    OK: the unnamed workflow exists as ${UNNAMED_WORKFLOW_NAME} (issue #7366)"

UNNAMED_DB_NAME=$(echo "${STATE}" | jq -r '.outputs.UnnamedDatabaseName // empty')
UNNAMED_TABLE_NAME=$(echo "${STATE}" | jq -r '.outputs.UnnamedTableName // empty')
case "${UNNAMED_DB_NAME} ${UNNAMED_TABLE_NAME}" in
  "${LOWER}-unnameddatabase"?*" ${LOWER}-unnamedtable"?*) ;;
  *)
    echo "FAIL: issue #9017 — the unnamed database and table are '${UNNAMED_DB_NAME}' and '${UNNAMED_TABLE_NAME}', not names generated from ${LOWER}" >&2
    exit 1
    ;;
esac
unnamed_glue_descriptions() {
  aws glue get-database --name "${UNNAMED_DB_NAME}" --region "${REGION}" --query 'Database.Description' --output text
  aws glue get-table --database-name "${UNNAMED_DB_NAME}" --name "${UNNAMED_TABLE_NAME}" --region "${REGION}" \
    --query 'Table.Description' --output text
}
assert_unnamed_glue() { # usage: assert_unnamed_glue <phase> <state-json> <description>
  local described recorded
  described="$(unnamed_glue_descriptions)"
  if [ "${described}" != "$3"$'\n'"$3" ]; then
    echo "FAIL: $1: the unnamed database and table are described '${described}', expected '$3' for both (#9017)" >&2
    exit 1
  fi
  recorded=$(echo "$2" | jq -r '[.resources.UnnamedDatabase.physicalId, .resources.UnnamedTable.physicalId,
    (.resources.UnnamedDatabase.properties | has("DatabaseName") or (.DatabaseInput | has("Name")) | tostring),
    (.resources.UnnamedTable.properties | has("Name") or (.TableInput | has("Name")) | tostring)] | join(" ")') || { echo "FAIL: $1: state is unreadable (#9017)" >&2; exit 1; }
  if [ "${recorded}" != "${UNNAMED_DB_NAME} ${UNNAMED_DB_NAME}|${UNNAMED_TABLE_NAME} false false" ]; then
    echo "FAIL: $1: state records the unnamed database and table as '${recorded}' (#9017)" >&2
    exit 1
  fi
  echo "    OK: $1: unnamed database ${UNNAMED_DB_NAME} and table ${UNNAMED_TABLE_NAME} (issue #9017)"
}
assert_unnamed_glue 'create' "${STATE}" 'no name initial'

JOB_JSON=$(aws glue get-job --job-name "${JOB_NAME}" --region "${REGION}" 2>/dev/null)
if [ -z "${JOB_JSON}" ]; then
  echo "FAIL: get-job returned nothing for ${JOB_NAME}" >&2
  exit 1
fi

assert_number() {
  local path="$1" expected="$2" label="$3"
  local typ val
  typ=$(echo "${JOB_JSON}" | jq -r "${path} | type")
  val=$(echo "${JOB_JSON}" | jq -r "${path}")
  if [ "${typ}" != "number" ]; then
    echo "FAIL: ${label} is type '${typ}' (value '${val}'), expected number — numeric coercion NOT applied" >&2
    exit 1
  fi
  if [ "${val}" != "${expected}" ]; then
    echo "FAIL: ${label} is ${val}, expected ${expected}" >&2
    exit 1
  fi
  echo "    OK: ${label} == ${val} (number)"
}

assert_number '.Job.Timeout' '60' 'Job.Timeout'
assert_number '.Job.NumberOfWorkers' '2' 'Job.NumberOfWorkers'
assert_number '.Job.MaxRetries' '1' 'Job.MaxRetries'
assert_number '.Job.ExecutionProperty.MaxConcurrentRuns' '2' 'Job.ExecutionProperty.MaxConcurrentRuns'

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
WF_ARN="arn:aws:glue:${REGION}:${ACCOUNT_ID}:workflow/${WORKFLOW_NAME}"
WF_TAGS=$(aws glue get-tags --resource-arn "${WF_ARN}" --region "${REGION}" \
  --query 'Tags' --output json)
ENV_TAG=$(echo "${WF_TAGS}" | jq -r '.env // empty')
TEAM_TAG=$(echo "${WF_TAGS}" | jq -r '."team" // empty')
if [ "${ENV_TAG}" != "integ" ] || [ "${TEAM_TAG}" != "data-platform" ]; then
  echo "FAIL: Workflow tags missing/wrong on AWS (env='${ENV_TAG}', team='${TEAM_TAG}'); MAP-shape tags were silently dropped" >&2
  echo "${WF_TAGS}" >&2
  exit 1
fi
echo "    OK: Workflow MAP-shape tags reached AWS (env=integ, team=data-platform)"

BASE_TAGS='{"env":"integ","team":"data-platform"}'
UPDATED_TAGS='{"env":"integ-updated","owner":"cdkd"}'
JOB_ARN="arn:aws:glue:${REGION}:${ACCOUNT_ID}:job/${JOB_NAME}"
CONNECTION_ARN="arn:aws:glue:${REGION}:${ACCOUNT_ID}:connection/${CONNECTION_NAME}"
TAGGED_LG_ARN="arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:${TAGGED_LG_NAME}"
assert_tag_set() { # usage: assert_tag_set <label> <want tag map JSON> aws <service> <read-verb> [args...]
  local label="$1" want="$2" raw got
  shift 2
  raw="$("$@")" || { echo "FAIL: ${label}: the tag readback failed: $*" >&2; exit 1; }
  # The AWS CLI prints nothing for an empty object under `--output json`, so a successful empty
  # read is the empty tag set.
  [ -n "${raw}" ] || raw='{}'
  got=$(printf '%s' "${raw}" | jq -cS '.')
  want=$(printf '%s' "${want}" | jq -cS '.')
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${label}: AWS holds tags ${got}, expected exactly ${want} (issue #4073)" >&2
    exit 1
  fi
  echo "    OK: ${label}: AWS holds exactly ${got}"
}
assert_all_tag_sets() { # usage: assert_all_tag_sets <want tag map JSON> <phase label> [<Connection want>]
  local want="$1" phase="$2"
  assert_tag_set "${phase}: Workflow" "${want}" aws glue get-tags --resource-arn "${WF_ARN}" \
    --region "${REGION}" --query 'Tags' --output json
  assert_tag_set "${phase}: Job" "${want}" aws glue get-tags --resource-arn "${JOB_ARN}" \
    --region "${REGION}" --query 'Tags' --output json
  # `|| {}`: an untagged resource may come back without a `Tags` member.
  assert_tag_set "${phase}: Connection" "${3:-${want}}" aws glue get-tags \
    --resource-arn "${CONNECTION_ARN}" --region "${REGION}" --query 'Tags || `{}`' --output json
  assert_tag_set "${phase}: log group" "${want}" aws logs list-tags-for-resource \
    --resource-arn "${TAGGED_LG_ARN}" --region "${REGION}" --query 'tags' --output json
}
assert_all_tag_sets "${BASE_TAGS}" 'create'
CONNECTION_ROUTES=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -r \
  '[.resources[] | select(.resourceType == "AWS::Glue::Connection") | .provisionedBy // "sdk"] | join(" ")')
if [ "${CONNECTION_ROUTES}" != "sdk sdk" ]; then
  echo "FAIL: the Glue Connections' routing layers are '${CONNECTION_ROUTES}', expected 'sdk' for each of the two" >&2
  exit 1
fi
echo "    OK: both Glue Connections are provisioned by the SDK provider"

assert_ddb_scan_tuning() { # usage: assert_ddb_scan_tuning <crawler-json> <want scanAll> <want scanRate> <phase label>
  local json="$1" want_all="$2" want_rate="$3" phase="$4"
  local target got_all got_rate rate_ok
  target=$(printf '%s' "${json}" | jq -c '.Crawler.Targets.DynamoDBTargets[0]')
  if [ -z "${target}" ] || [ "${target}" = "null" ]; then
    echo "FAIL: ${phase}: Crawler has no DynamoDBTargets entry at all" >&2
    printf '%s\n' "${json}" >&2
    exit 1
  fi
  # Use `has()`, not jq's `//`: `//` treats a legitimate `false` as absent.
  got_all=$(printf '%s' "${target}" | jq -r 'if has("scanAll") then (.scanAll|tostring) elif has("ScanAll") then (.ScanAll|tostring) else "<absent>" end')
  got_rate=$(printf '%s' "${target}" | jq -r 'if has("scanRate") then (.scanRate|tostring) elif has("ScanRate") then (.ScanRate|tostring) else "<absent>" end')
  if [ "${got_all}" != "${want_all}" ]; then
    echo "FAIL: ${phase}: DynamoDBTargets[0] scanAll is '${got_all}', expected '${want_all}' — CFn ScanAll never reached AWS (issue #1391)" >&2
    printf '%s\n' "${target}" >&2
    exit 1
  fi
  if [ "${got_rate}" = "<absent>" ]; then
    echo "FAIL: ${phase}: DynamoDBTargets[0] scanRate is absent, expected ${want_rate} — CFn ScanRate never reached AWS (issue #1391)" >&2
    printf '%s\n' "${target}" >&2
    exit 1
  fi
  rate_ok=$(jq -rn --argjson got "${got_rate}" --argjson want "${want_rate}" \
    'if ($got > ($want - 0.0001) and $got < ($want + 0.0001)) then "yes" else "no" end')
  if [ "${rate_ok}" != "yes" ]; then
    echo "FAIL: ${phase}: DynamoDBTargets[0] scanRate is ${got_rate}, expected ${want_rate} (issue #1391)" >&2
    printf '%s\n' "${target}" >&2
    exit 1
  fi
  echo "    OK: ${phase}: DynamoDBTargets[0] scanAll=${got_all} scanRate=${got_rate} reached AWS"
}

CRAWLER_JSON=$(aws glue get-crawler --name "${CRAWLER_NAME}" --region "${REGION}" --output json)
echo "    OK: crawler ${CRAWLER_NAME} exists"
DDB_TARGET_PATH=$(printf '%s' "${CRAWLER_JSON}" | jq -r '.Crawler.Targets.DynamoDBTargets[0].Path // "<absent>"')
if [ "${DDB_TARGET_PATH}" != "${CRAWLER_TABLE_NAME}" ]; then
  echo "FAIL: DynamoDBTargets[0].Path is '${DDB_TARGET_PATH}', expected '${CRAWLER_TABLE_NAME}'" >&2
  exit 1
fi
echo "    OK: DynamoDBTargets[0].Path == ${CRAWLER_TABLE_NAME}"
assert_ddb_scan_tuning "${CRAWLER_JSON}" 'false' '0.9' 'create'

assert_skewed_info() { # usage: assert_skewed_info <want skewed value> <phase label>
  local want="$1" phase="$2" table_json sd got_names got_values got_map
  # `|| return 1` on every capture: errexit is cleared inside `$( )`.
  table_json=$(aws glue get-table --database-name "${SKEWED_DB_NAME}" --name "${SKEWED_TABLE_NAME}" \
    --region "${REGION}" --output json) || return 1
  sd=$(printf '%s' "${table_json}" | jq -c '.Table.StorageDescriptor // {}') || return 1
  got_names=$(printf '%s' "${sd}" | jq -r '(.SkewedInfo.SkewedColumnNames // []) | sort | join(",")') || return 1
  if [ "${got_names}" != "country" ]; then
    echo "FAIL: ${phase}: StorageDescriptor.SkewedInfo.SkewedColumnNames is '${got_names}', expected 'country' — SkewedInfo never reached AWS (issue #1505)" >&2
    exit 1
  fi
  got_values=$(printf '%s' "${sd}" | jq -r '(.SkewedInfo.SkewedColumnValues // []) | sort | join(",")') || return 1
  if [ "${got_values}" != "${want}" ]; then
    echo "FAIL: ${phase}: SkewedInfo.SkewedColumnValues is '${got_values}', expected '${want}'" >&2
    exit 1
  fi
  got_map=$(printf '%s' "${sd}" | jq -r --arg k "${want}" '.SkewedInfo.SkewedColumnValueLocationMaps[$k] // "<absent>"') || return 1
  case "${got_map}" in
    s3://*"/skewed/${want}/") ;;
    *)
      echo "FAIL: ${phase}: SkewedColumnValueLocationMaps['${want}'] is '${got_map}', expected an s3://.../skewed/${want}/ URI" >&2
      exit 1
      ;;
  esac
  echo "    OK: ${phase}: SkewedInfo reached AWS (names=${got_names} values=${got_values} map[${want}]=${got_map})"
}
assert_skewed_info 'US' 'create'

assert_resource_link() { # usage: assert_resource_link <phase label>
  local phase="$1" db_json got_db got_catalog
  db_json=$(aws glue get-database --name "${LINK_DB_NAME}" --region "${REGION}" --output json) || return 1
  got_db=$(printf '%s' "${db_json}" | jq -r '.Database.TargetDatabase.DatabaseName // "<absent>"') || return 1
  if [ "${got_db}" != "${SKEWED_DB_NAME}" ]; then
    echo "FAIL: ${phase}: TargetDatabase.DatabaseName is '${got_db}', expected '${SKEWED_DB_NAME}' — the resource link never reached AWS (issue #1807)" >&2
    exit 1
  fi
  got_catalog=$(printf '%s' "${db_json}" | jq -r '.Database.TargetDatabase.CatalogId // "<absent>"') || return 1
  case "${got_catalog}" in
    [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;;
    *)
      echo "FAIL: ${phase}: TargetDatabase.CatalogId is '${got_catalog}', expected a 12-digit account id (issue #1807)" >&2
      exit 1
      ;;
  esac
  echo "    OK: ${phase}: DatabaseInput.TargetDatabase reached AWS (${got_catalog}/${got_db})"
}

assert_default_permissions() { # usage: assert_default_permissions <want perms, sorted+joined> <phase label>
  local want="$1" phase="$2" db_json got_perms got_principal
  db_json=$(aws glue get-database --name "${PERM_DB_NAME}" --region "${REGION}" --output json) || return 1
  got_perms=$(printf '%s' "${db_json}" \
    | jq -r '[.Database.CreateTableDefaultPermissions[]?.Permissions[]?] | sort | join(",")') || return 1
  if [ "${got_perms}" != "${want}" ]; then
    echo "FAIL: ${phase}: CreateTableDefaultPermissions grants '${got_perms}', expected '${want}' — the block never reached AWS (issue #1807; AWS defaults an undeclared database to ALL, so a drop reads as 'ALL')" >&2
    exit 1
  fi
  got_principal=$(printf '%s' "${db_json}" \
    | jq -r '.Database.CreateTableDefaultPermissions[0].Principal.DataLakePrincipalIdentifier // "<absent>"') || return 1
  if [ "${got_principal}" != "IAM_ALLOWED_PRINCIPALS" ]; then
    echo "FAIL: ${phase}: CreateTableDefaultPermissions[0].Principal.DataLakePrincipalIdentifier is '${got_principal}', expected IAM_ALLOWED_PRINCIPALS (issue #1807)" >&2
    exit 1
  fi
  echo "    OK: ${phase}: CreateTableDefaultPermissions reached AWS (${got_principal} -> ${got_perms})"
}

assert_resource_link 'create'
assert_default_permissions 'SELECT' 'create'

assert_separator_table() { # usage: assert_separator_table <want description> <phase label>
  local want="$1" phase="$2" state got_id got_ref got_desc
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet) || return 1
  got_id=$(printf '%s' "${state}" | jq -r '.resources.SeparatorTable.physicalId // "<absent>"') || return 1
  if [ "${got_id}" != "${TABLE_DB_NAME}|${SEP_TABLE_NAME}" ]; then
    echo "FAIL: ${phase}: state records SeparatorTable as '${got_id}', expected '${TABLE_DB_NAME}|${SEP_TABLE_NAME}' (issue #1672)" >&2
    exit 1
  fi
  got_ref=$(printf '%s' "${state}" | jq -r '.outputs.SeparatorTableRef // "<absent>"') || return 1
  if [ "${got_ref}" != "${SEP_TABLE_NAME}" ]; then
    echo "FAIL: ${phase}: the SeparatorTableRef output (the table's Ref) is '${got_ref}', expected the whole name '${SEP_TABLE_NAME}' (issue #1672)" >&2
    exit 1
  fi
  got_desc=$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${SEP_TABLE_NAME}" \
    --region "${REGION}" --query 'Table.Description' --output text) || return 1
  if [ "${got_desc}" != "${want}" ]; then
    echo "FAIL: ${phase}: table '${SEP_TABLE_NAME}' has description '${got_desc}', expected '${want}' (issue #1672)" >&2
    exit 1
  fi
  echo "    OK: ${phase}: '${SEP_TABLE_NAME}' recorded as '${got_id}', Ref '${got_ref}', description '${got_desc}'"
}
assert_separator_table 'separator table initial' 'create' || {
  echo "FAIL: create: could not read the separator table or its state record" >&2
  exit 1
}

assert_pipe_db_table() { # usage: assert_pipe_db_table <want description> <phase label>
  local want="$1" phase="$2" state got_id got_ref got_desc
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet) || return 1
  got_id=$(printf '%s' "${state}" | jq -r '.resources.PipeDbTable.physicalId // "<absent>"') || return 1
  if [ "${got_id}" != "${PIPE_DB_NAME}|${PIPE_DB_TABLE_NAME}" ]; then
    echo "FAIL: ${phase}: state records PipeDbTable as '${got_id}', expected '${PIPE_DB_NAME}|${PIPE_DB_TABLE_NAME}' (issue #3892)" >&2
    exit 1
  fi
  got_ref=$(printf '%s' "${state}" | jq -r '.outputs.PipeDbTableRef // "<absent>"') || return 1
  if [ "${got_ref}" != "${PIPE_DB_TABLE_NAME}" ]; then
    echo "FAIL: ${phase}: the PipeDbTableRef output (the table's Ref) is '${got_ref}', expected '${PIPE_DB_TABLE_NAME}' (issue #3892)" >&2
    exit 1
  fi
  got_desc=$(aws glue get-table --database-name "${PIPE_DB_NAME}" --name "${PIPE_DB_TABLE_NAME}" \
    --region "${REGION}" --query 'Table.Description' --output text) || return 1
  if [ "${got_desc}" != "${want}" ]; then
    echo "FAIL: ${phase}: table '${PIPE_DB_TABLE_NAME}' in '${PIPE_DB_NAME}' has description '${got_desc}', expected '${want}' (issue #3892)" >&2
    exit 1
  fi
  echo "    OK: ${phase}: '${PIPE_DB_TABLE_NAME}' in '${PIPE_DB_NAME}' recorded as '${got_id}', Ref '${got_ref}', description '${got_desc}'"
}
assert_pipe_db_table 'pipe db table initial' 'create' || {
  echo "FAIL: create: could not read the pipe-db table or its state record" >&2
  exit 1
}

assert_view_and_schema_tables() { # usage: assert_view_and_schema_tables <view desc> <schema desc> <phase label>
  local want_view="$1" want_schema="$2" phase="$3" got want
  got=$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${VIEW_TABLE_NAME}" \
    --region "${REGION}" --output json \
    | jq -cS '{d: .Table.Description, p: .Table.ViewDefinition.IsProtected,
              r: [.Table.ViewDefinition.Representations[] | {Dialect, DialectVersion}]}') || return 1
  want=$(jq -cnS --arg d "${want_view}" '{d: $d, p: true, r: [{Dialect: "SPARK", DialectVersion: "1.0"}]}')
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${phase}: view '${VIEW_TABLE_NAME}' reads ${got}, expected ${want} (issue #7871)" >&2
    exit 1
  fi
  got=$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${SCHEMA_TABLE_NAME}" \
    --region "${REGION}" --output json \
    | jq -cS '{d: .Table.Description, s: .Table.StorageDescriptor.SchemaReference}') || return 1
  want=$(jq -cnS --arg d "${want_schema}" --arg r "${REGISTRY_NAME}" --arg n "${SCHEMA_NAME}" \
    '{d: $d, s: {SchemaId: {SchemaName: $n, RegistryName: $r}, SchemaVersionNumber: 1}}')
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${phase}: schema table '${SCHEMA_TABLE_NAME}' reads ${got}, expected ${want} (issue #7871)" >&2
    exit 1
  fi
  echo "    OK: ${phase}: view and schema-registry tables read '${want_view}' / '${want_schema}', definitions unchanged"
}
assert_view_and_schema_tables 'view initial' 'schema table initial' 'create' || {
  echo "FAIL: create: could not read the view or schema-registry table" >&2
  exit 1
}

if aws glue get-trigger --name "${TRIGGER_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "    OK: trigger ${TRIGGER_NAME} exists"
else
  echo "FAIL: trigger ${TRIGGER_NAME} missing" >&2
  exit 1
fi

workflow_shape() {
  aws glue get-workflow --name "${WORKFLOW_NAME}" --region "${REGION}" --output json \
    | jq -c '.Workflow | {Description, DefaultRunProperties, MaxConcurrentRuns}'
}
trigger_shape() { # usage: trigger_shape <trigger name>
  aws glue get-trigger --name "$1" --region "${REGION}" --output json \
    | jq -c '.Trigger | {Description, EventBatchingCondition, Jobs: [.Actions[].JobName]}'
}
assert_shape() { # usage: assert_shape <label> <want> <got>
  local want got
  want=$(printf '%s' "$2" | jq -cS .)
  got=$(printf '%s' "$3" | jq -cS . 2>/dev/null) || got="$3"
  if [ -z "${got}" ] || [ "${got}" != "${want}" ]; then
    echo "FAIL: $1 is '$3', expected ${want}" >&2
    exit 1
  fi
  echo "    OK: $1 is ${got}"
}
assert_shape "Workflow (create)" \
  '{"Description":"cdkd workflow","DefaultRunProperties":{"stage":"integ"},"MaxConcurrentRuns":1}' \
  "$(workflow_shape)"
assert_shape "ON_DEMAND trigger (create)" \
  "{\"Description\":\"initial trigger description\",\"EventBatchingCondition\":null,\"Jobs\":[\"${JOB_NAME}\"]}" \
  "$(trigger_shape "${TRIGGER_NAME}")"
assert_shape "EVENT trigger (create)" \
  "{\"Description\":\"cdkd event trigger\",\"EventBatchingCondition\":{\"BatchSize\":5,\"BatchWindow\":300},\"Jobs\":[\"${JOB_NAME}\"]}" \
  "$(trigger_shape "${EVENT_TRIGGER_NAME}")"
WF_CREATED=$(aws glue get-workflow --name "${WORKFLOW_NAME}" --region "${REGION}" \
  --query 'Workflow.CreatedOn' --output text)
crawler_shape() {
  aws glue get-crawler --name "${CRAWLER_NAME}" --region "${REGION}" --output json \
    | jq -c '.Crawler | {Description, TablePrefix, SchemaChangePolicy, Configuration}'
}
CRAWLER_KEPT_SHAPE='{"Description":"cdkd crawler","TablePrefix":"cdkd_","SchemaChangePolicy":{"UpdateBehavior":"LOG","DeleteBehavior":"LOG"},"Configuration":"{\"Version\":1.0,\"CrawlerOutput\":{\"Partitions\":{\"AddOrUpdateBehavior\":\"InheritFromTable\"}}}"}'
assert_shape "Crawler (create)" "${CRAWLER_KEPT_SHAPE}" "$(crawler_shape)"

if aws glue get-connection --name "${CONNECTION_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "    OK: connection ${CONNECTION_NAME} exists"
else
  echo "FAIL: connection ${CONNECTION_NAME} missing" >&2
  exit 1
fi

echo "==> Assertion 19: drift --revert of an out-of-band Description change on the auth connection (issue #8439)"
if ! env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
  echo "FAIL: the stack is not drift-clean before the out-of-band change (output above); the issue #8439 arm needs a clean baseline" >&2
  exit 1
fi
auth_block() {
  aws glue get-connection --name "${AUTH_CONNECTION_NAME}" --region "${REGION}" --output json \
    | jq -cS '.Connection.AuthenticationConfiguration'
}
AUTH_BEFORE=$(auth_block) || exit 1
if [ "$(jq -r '.SecretArn // empty' <<<"${AUTH_BEFORE}")" = "" ]; then
  echo "FAIL: connection ${AUTH_CONNECTION_NAME} holds no SecretArn (${AUTH_BEFORE}); the issue #8439 arm would be vacuous" >&2
  exit 1
fi
OOB_CONNECTION_INPUT=$(aws glue get-connection --name "${AUTH_CONNECTION_NAME}" --region "${REGION}" \
  --output json \
  | jq -c '.Connection | {Name, ConnectionType, ConnectionProperties,
           Description: "changed out of band",
           AuthenticationConfiguration: {AuthenticationType: .AuthenticationConfiguration.AuthenticationType,
             SecretArn: .AuthenticationConfiguration.SecretArn}}') || exit 1
aws glue update-connection --name "${AUTH_CONNECTION_NAME}" --region "${REGION}" \
  --connection-input "${OOB_CONNECTION_INPUT}" >/dev/null
OOB_AUTH_DESC=$(aws glue get-connection --name "${AUTH_CONNECTION_NAME}" --region "${REGION}" \
  --query 'Connection.Description' --output text)
if [ "${OOB_AUTH_DESC}" != "changed out of band" ]; then
  echo "FAIL: the out-of-band Description change did not take (read '${OOB_AUTH_DESC}'); the issue #8439 arm would be vacuous" >&2
  exit 1
fi
REVERT_RC=0
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" || REVERT_RC=$?
AUTH_DESC=$(aws glue get-connection --name "${AUTH_CONNECTION_NAME}" --region "${REGION}" \
  --query 'Connection.Description' --output text)
if [ "${AUTH_DESC}" != "auth connection" ]; then
  echo "FAIL: drift --revert left connection Description '${AUTH_DESC}' (want 'auth connection'), rc=${REVERT_RC} (issue #8439)" >&2
  exit 1
fi
AUTH_AFTER=$(auth_block) || exit 1
if [ "${AUTH_AFTER}" != "${AUTH_BEFORE}" ]; then
  echo "FAIL: drift --revert changed the authentication block: ${AUTH_BEFORE} -> ${AUTH_AFTER} (issue #8439)" >&2
  exit 1
fi
if [ "${REVERT_RC}" != "0" ]; then
  echo "FAIL: drift --revert restored the Description but exited ${REVERT_RC} (output above)" >&2
  exit 1
fi
echo "    OK: drift --revert restored the Description, authentication unchanged, exit 0 (issue #8439)"

# An update-table without the view and storage descriptor keeps both. Needs the drift-clean stack
# that Assertion 19 leaves.
echo "==> Assertion 20: drift --revert of an out-of-band Description change on the view (issue #8457)"
view_definition() {
  aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${VIEW_TABLE_NAME}" \
    --region "${REGION}" --output json \
    | jq -cS '.Table.ViewDefinition | {IsProtected, Definer,
        r: [.Representations[] | {Dialect, DialectVersion, ViewOriginalText, ViewExpandedText}]}'
}
VIEW_BEFORE=$(view_definition) || exit 1
if [ "$(jq -r '.r[0].ViewOriginalText // empty' <<<"${VIEW_BEFORE}")" = "" ]; then
  # GetTable leaves the SQL out for a caller that is not a Lake Formation administrator.
  echo "    NOTE: this caller cannot read the SQL of view ${VIEW_TABLE_NAME}; the definition check below covers its other members only"
fi
aws glue update-table --database-name "${TABLE_DB_NAME}" --region "${REGION}" \
  --table-input "$(jq -cn --arg n "${VIEW_TABLE_NAME}" \
    '{Name: $n, TableType: "VIRTUAL_VIEW", Description: "changed out of band"}')" >/dev/null
OOB_VIEW_DESC=$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${VIEW_TABLE_NAME}" \
  --region "${REGION}" --query 'Table.Description' --output text)
if [ "${OOB_VIEW_DESC}" != "changed out of band" ]; then
  echo "FAIL: the out-of-band view Description change did not take (read '${OOB_VIEW_DESC}'); the issue #8457 arm would be vacuous" >&2
  exit 1
fi
VIEW_REVERT_RC=0
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" || VIEW_REVERT_RC=$?
VIEW_DESC=$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${VIEW_TABLE_NAME}" \
  --region "${REGION}" --query 'Table.Description' --output text)
if [ "${VIEW_DESC}" != "view initial" ]; then
  echo "FAIL: drift --revert left view Description '${VIEW_DESC}' (want 'view initial'), rc=${VIEW_REVERT_RC} (issue #8457)" >&2
  exit 1
fi
VIEW_AFTER=$(view_definition) || exit 1
if [ "${VIEW_AFTER}" != "${VIEW_BEFORE}" ]; then
  echo "FAIL: drift --revert changed the view definition: ${VIEW_BEFORE} -> ${VIEW_AFTER} (issue #8457)" >&2
  exit 1
fi
if [ "${VIEW_REVERT_RC}" != "0" ]; then
  echo "FAIL: drift --revert restored the view Description but exited ${VIEW_REVERT_RC} (output above)" >&2
  exit 1
fi
echo "    OK: drift --revert restored the view Description, definition unchanged, exit 0 (issue #8457)"

assert_db_location() { # usage: assert_db_location <label> <regex>
  local live
  live="$(aws glue get-database --name "${UNNAMED_DB_NAME}" --region "${REGION}" --output json \
    | jq -r '.Database.LocationUri // "<none>"')" || { echo "FAIL: $1: could not read ${UNNAMED_DB_NAME}" >&2; exit 1; }
  if ! [[ "${live}" =~ $2 ]]; then
    echo "FAIL: $1: LocationUri of ${UNNAMED_DB_NAME} is '${live}', expected $2 (#10022)" >&2
    exit 1
  fi
  echo "    OK: $1: database LocationUri is ${live} (#10022)"
}
assert_db_location 'created with an empty LocationUri' '^<none>$'

echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (trigger desc + job timeout + crawler scan tuning)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes || { echo "FAIL: Phase 2 deploy including Glue ClientToken removal (#8310)" >&2; exit 1; }
UPDATED_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet)"
UPDATED_CREATION="$(check_ruleset "${UPDATED_STATE}" false)" || { echo "FAIL: updated Glue ruleset (#8310)" >&2; exit 1; }
[ "${UPDATED_CREATION}" = "${CREATED_ON}" ] || { echo "FAIL: Glue ruleset replaced (#8310)" >&2; exit 1; }
echo "    OK: removed ClientToken without replacing the Cloud Control ruleset (#8310)"
assert_unnamed_glue 'update' "${UPDATED_STATE}" 'no name updated'
assert_db_location 'update sets a LocationUri' '^s3://.+/db/$'
NEW_TIMEOUT=$(aws glue get-job --job-name "${JOB_NAME}" --region "${REGION}" \
  --query 'Job.Timeout' --output text)
if [ "${NEW_TIMEOUT}" != "90" ]; then
  echo "FAIL: Job.Timeout after update is '${NEW_TIMEOUT}', expected 90 (update numeric coercion failed)" >&2
  exit 1
fi
echo "    OK: Job.Timeout updated to 90 (number)"

assert_all_tag_sets "${UPDATED_TAGS}" 'update'

CRAWLER_JSON=$(aws glue get-crawler --name "${CRAWLER_NAME}" --region "${REGION}" --output json)
assert_ddb_scan_tuning "${CRAWLER_JSON}" 'true' '1.2' 'update'

assert_resource_link 'update'
assert_default_permissions 'ALL,DROP' 'update'

assert_skewed_info 'CA' 'update'

assert_separator_table 'separator table updated' 'update' || {
  echo "FAIL: update: could not read the separator table or its state record" >&2
  exit 1
}
assert_pipe_db_table 'pipe db table updated' 'update' || {
  echo "FAIL: update: could not read the pipe-db table or its state record" >&2
  exit 1
}

assert_view_and_schema_tables 'view updated' 'schema table updated' 'update' || {
  echo "FAIL: update: could not read the view or schema-registry table" >&2
  exit 1
}

echo "==> Phase 2b: template-removal DELETE of a '|'-named Glue table"
aws glue create-table --database-name "${TABLE_DB_NAME}" --region "${REGION}" \
  --table-input "{\"Name\":\"${PIPE_TABLE_NAME}\"}"
aws glue create-table --database-name "${TABLE_DB_NAME}" --region "${REGION}" \
  --table-input "{\"Name\":\"${DECOY_TABLE_NAME}\"}"
INJECTED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -c \
  --arg lid "${PIPE_TABLE_LID}" --arg db "${TABLE_DB_NAME}" --arg t "${PIPE_TABLE_NAME}" \
  '.resources[$lid] = {physicalId: ($db + "|" + $t), resourceType: "AWS::Glue::Table",
     properties: {DatabaseName: $db, TableInput: {Name: $t}}, attributes: {}, dependencies: []}')
if [ -z "${INJECTED}" ]; then
  echo "FAIL: could not inject the ${PIPE_TABLE_LID} record into the state document" >&2
  exit 1
fi
printf '%s' "${INJECTED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet
if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -r --arg lid "${PIPE_TABLE_LID}" '.resources[$lid].physicalId // empty')" != "${TABLE_DB_NAME}|${PIPE_TABLE_NAME}" ]; then
  echo "FAIL: the injected ${PIPE_TABLE_LID} record did not land in S3" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
if ! gone_probe aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${PIPE_TABLE_NAME}" --region "${REGION}"; then
  echo "FAIL: table '${PIPE_TABLE_NAME}' survived its template-removal DELETE (the id was mis-decoded)" >&2
  exit 1
fi
if gone_probe aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${DECOY_TABLE_NAME}" --region "${REGION}"; then
  echo "FAIL: decoy table '${DECOY_TABLE_NAME}' was deleted in place of '${PIPE_TABLE_NAME}'" >&2
  exit 1
fi
if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -r --arg lid "${PIPE_TABLE_LID}" '.resources | has($lid)')" != "false" ]; then
  echo "FAIL: state still records ${PIPE_TABLE_LID} after its DELETE" >&2
  exit 1
fi
aws glue delete-table --database-name "${TABLE_DB_NAME}" --name "${DECOY_TABLE_NAME}" --region "${REGION}"
echo "    OK: '${PIPE_TABLE_NAME}' deleted, decoy '${DECOY_TABLE_NAME}' untouched"

echo "==> Phase 2c: TableInput.Name rename onto an unmanaged table"
aws glue create-table --database-name "${TABLE_DB_NAME}" --region "${REGION}" \
  --table-input "{\"Name\":\"${RENAME_TO}\",\"Description\":\"unmanaged decoy\"}"
DECOY_VERSION=$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_TO}" \
  --region "${REGION}" --query 'Table.VersionId' --output text)

assert_rename_not_applied() { # usage: assert_rename_not_applied <step label>
  local step="$1" decoy_json
  decoy_json=$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_TO}" \
    --region "${REGION}" --output json) || return 1
  if [ "$(printf '%s' "${decoy_json}" | jq -r '.Table.Description // "<absent>"')" != "unmanaged decoy" ] \
    || [ "$(printf '%s' "${decoy_json}" | jq -r '.Table.VersionId')" != "${DECOY_VERSION}" ]; then
    echo "FAIL: ${step}: the unmanaged decoy '${RENAME_TO}' was rewritten" >&2
    printf '%s\n' "${decoy_json}" >&2
    exit 1
  fi
  if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -r '.resources.RenameTable.physicalId // empty')" != "${TABLE_DB_NAME}|${RENAME_FROM}" ]; then
    echo "FAIL: ${step}: state no longer records RenameTable as '${TABLE_DB_NAME}|${RENAME_FROM}'" >&2
    exit 1
  fi
  if ! aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_FROM}" --region "${REGION}" >/dev/null; then
    echo "FAIL: ${step}: the managed table '${RENAME_FROM}' is gone" >&2
    exit 1
  fi
}

set +e
RENAME_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
RENAME_RC=$?
set -e
if [ "${RENAME_RC}" -eq 0 ]; then
  echo "FAIL: the TableInput.Name rename deployed without --force-stateful-recreation" >&2
  printf '%s\n' "${RENAME_OUT}" >&2
  exit 1
fi
# Use `grep >/dev/null`, not `-q`: under pipefail an early exit can SIGPIPE the printf and fail a
# correct match.
if ! printf '%s' "${RENAME_OUT}" | grep -F "RenameTable (AWS::Glue::Table) requires replacement (immutable property changed: TableInput" >/dev/null \
  || ! printf '%s' "${RENAME_OUT}" | grep -F -- "--force-stateful-recreation" >/dev/null \
  || printf '%s' "${RENAME_OUT}" | grep -F "TableInput.Name changed from" >/dev/null; then
  echo "FAIL: the rename deploy failed, but not at the stateful guard of a planned replacement (#3750)" >&2
  printf '%s\n' "${RENAME_OUT}" >&2
  exit 1
fi
assert_rename_not_applied 'plain deploy' || {
  echo "FAIL: plain deploy: the unmanaged decoy '${RENAME_TO}' could not be read (gone?)" >&2
  exit 1
}
echo "    OK: rename planned as a replacement; the stateful guard held it"

set +e
RENAME_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes 2>&1)"
RENAME_RC=$?
set -e
if [ "${RENAME_RC}" -eq 0 ]; then
  echo "FAIL: the replacement succeeded although an unmanaged table holds '${RENAME_TO}'" >&2
  printf '%s\n' "${RENAME_OUT}" >&2
  exit 1
fi
if ! printf '%s' "${RENAME_OUT}" | grep -F "RenameTable (AWS::Glue::Table) requires replacement, but the create-first attempt collided:" >/dev/null \
  || ! printf '%s' "${RENAME_OUT}" | grep -F "so another resource holds the colliding name" >/dev/null \
  || ! printf '%s' "${RENAME_OUT}" | grep -F "Underlying collision: Failed to create Glue Table RenameTable:" >/dev/null; then
  echo "FAIL: the consented replacement failed, but not on the engine's refusal naming the decoy as another holder" >&2
  printf '%s\n' "${RENAME_OUT}" >&2
  exit 1
fi
assert_rename_not_applied 'consented deploy with the decoy present' || {
  echo "FAIL: consented deploy with the decoy present: the unmanaged decoy '${RENAME_TO}' could not be read (gone?)" >&2
  exit 1
}
echo "    OK: the replacement's CREATE met the decoy; decoy and '${RENAME_FROM}' untouched"

set +e
RENAME_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --replace --force-stateful-recreation --yes 2>&1)"
RENAME_RC=$?
set -e
if [ "${RENAME_RC}" -eq 0 ]; then
  echo "FAIL: --replace performed the rename although an unmanaged table holds '${RENAME_TO}'" >&2
  printf '%s\n' "${RENAME_OUT}" >&2
  exit 1
fi
if ! printf '%s' "${RENAME_OUT}" | grep -F "RenameTable (AWS::Glue::Table) requires replacement, but the create-first attempt collided:" >/dev/null \
  || ! printf '%s' "${RENAME_OUT}" | grep -F -- "--replace was NOT applied and nothing was deleted" >/dev/null; then
  echo "FAIL: --replace with the decoy present failed, but not on the holder-proof refusal" >&2
  printf '%s\n' "${RENAME_OUT}" >&2
  exit 1
fi
assert_rename_not_applied '--replace with the decoy present' || {
  echo "FAIL: --replace with the decoy present: the unmanaged decoy '${RENAME_TO}' could not be read (gone?)" >&2
  exit 1
}
echo "    OK: --replace refused on the decoy; decoy and '${RENAME_FROM}' untouched"

aws glue delete-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_TO}" --region "${REGION}"
CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force-stateful-recreation --yes
if [ "$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_TO}" --region "${REGION}" \
  --query 'Table.Description' --output text)" != "managed by cdkd" ]; then
  echo "FAIL: '${RENAME_TO}' is not the managed table after the replacement" >&2
  exit 1
fi
if ! gone_probe aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_FROM}" --region "${REGION}"; then
  echo "FAIL: '${RENAME_FROM}' survived the replacement" >&2
  exit 1
fi
if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -r '.resources.RenameTable.physicalId // empty')" != "${TABLE_DB_NAME}|${RENAME_TO}" ]; then
  echo "FAIL: state does not record RenameTable as '${TABLE_DB_NAME}|${RENAME_TO}' after the replacement" >&2
  exit 1
fi
echo "    OK: --force-stateful-recreation replaced '${RENAME_FROM}' with '${RENAME_TO}'"

# Later deploys keep CDKD_TEST_RENAME set so the rename is not undone.
echo "==> Phase 2d: Database CatalogId move to another Data Catalog"
PERM_CATALOG_BEFORE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -c '.resources.DefaultPermissionsDatabase.properties.CatalogId')
set +e
CATALOG_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true CDKD_TEST_CATALOG=foreign node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
CATALOG_RC=$?
set -e
if [ "${CATALOG_RC}" -eq 0 ]; then
  echo "FAIL: the CatalogId move deployed IN PLACE (issue #3756)" >&2
  printf '%s\n' "${CATALOG_OUT}" >&2
  exit 1
fi
if ! printf '%s' "${CATALOG_OUT}" | grep -F "CatalogId cannot be changed this way on an existing resource" >/dev/null \
  || ! printf '%s' "${CATALOG_OUT}" | grep -F -- "--replace --force-stateful-recreation" >/dev/null; then
  echo "FAIL: the CatalogId deploy failed, but not with the plan refusal (#9113)" >&2
  printf '%s\n' "${CATALOG_OUT}" >&2
  exit 1
fi
if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -c '.resources.DefaultPermissionsDatabase.properties.CatalogId')" != "${PERM_CATALOG_BEFORE}" ]; then
  echo "FAIL: state's DefaultPermissionsDatabase CatalogId changed from ${PERM_CATALOG_BEFORE} after the refusal" >&2
  exit 1
fi
assert_default_permissions 'ALL,DROP' 'catalog-refused'
echo "    OK: CatalogId move refused; '${PERM_DB_NAME}' untouched (recorded CatalogId ${PERM_CATALOG_BEFORE})"

echo "==> Phase 2e: malformed DatabaseInput.TargetDatabase on a template-path update"
set +e
DBINPUT_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true CDKD_TEST_DBINPUT_MALFORMED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
DBINPUT_RC=$?
set -e
if [ "${DBINPUT_RC}" -eq 0 ]; then
  echo "FAIL: the malformed DatabaseInput.TargetDatabase deployed on a template-path update (issue #3740)" >&2
  printf '%s\n' "${DBINPUT_OUT}" >&2
  exit 1
fi
if ! printf '%s' "${DBINPUT_OUT}" | grep -F "AWS::Glue::Database DatabaseInput.TargetDatabase must be an object" >/dev/null \
  || ! printf '%s' "${DBINPUT_OUT}" | grep -F "Nothing was applied to Glue Database ResourceLinkDatabase; fix the template value" >/dev/null; then
  echo "FAIL: the malformed DatabaseInput deploy failed, but not with the #3740 refusal" >&2
  printf '%s\n' "${DBINPUT_OUT}" >&2
  exit 1
fi
if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -r '.resources.ResourceLinkDatabase.properties.DatabaseInput.TargetDatabase | type')" != "object" ]; then
  echo "FAIL: state's ResourceLinkDatabase TargetDatabase is no longer the applied object after the refusal" >&2
  exit 1
fi
assert_resource_link 'dbinput-refused'
echo "    OK: malformed TargetDatabase refused; '${LINK_DB_NAME}' and its state record untouched"

echo "==> Phase 2f: a same-address Table replacement (top-level Name)"
table_create_time() {
  aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_TO}" \
    --region "${REGION}" --query 'Table.CreateTime' --output text
}
CREATE_TIME_BEFORE=$(table_create_time)

set +e
SAME_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true CDKD_TEST_TOPLEVEL_NAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes 2>&1)"
SAME_RC=$?
set -e
if [ "${SAME_RC}" -eq 0 ]; then
  echo "FAIL: the same-address replacement deployed without --replace (its create-first must collide)" >&2
  printf '%s\n' "${SAME_OUT}" >&2
  exit 1
fi
if ! printf '%s' "${SAME_OUT}" | grep -F "RenameTable (AWS::Glue::Table) requires replacement, but the create-first attempt collided with the existing resource:" >/dev/null \
  || ! printf '%s' "${SAME_OUT}" | grep -F -- "re-run with cdkd deploy --replace" >/dev/null; then
  echo "FAIL: the same-address replacement failed, but not on the engine's collision advice offering --replace (#3932)" >&2
  printf '%s\n' "${SAME_OUT}" >&2
  exit 1
fi
if [ "$(table_create_time)" != "${CREATE_TIME_BEFORE}" ]; then
  echo "FAIL: '${RENAME_TO}' was re-created by a deploy that was refused" >&2
  exit 1
fi
if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -r '.resources.RenameTable.properties | has("Name")')" != "false" ]; then
  echo "FAIL: state records the top-level Name after the refused deploy" >&2
  exit 1
fi
echo "    OK: the collision reached the engine, which offered --replace; '${RENAME_TO}' untouched"

CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true CDKD_TEST_TOPLEVEL_NAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --replace --force-stateful-recreation --yes
if [ "$(table_create_time)" = "${CREATE_TIME_BEFORE}" ]; then
  echo "FAIL: '${RENAME_TO}' keeps its CreateTime ${CREATE_TIME_BEFORE}: --replace did not re-create it" >&2
  exit 1
fi
if [ "$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_TO}" --region "${REGION}" \
  --query 'Table.Description' --output text)" != "managed by cdkd" ]; then
  echo "FAIL: '${RENAME_TO}' is not the managed table after the same-address replacement" >&2
  exit 1
fi
SAME_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet)
if [ "$(printf '%s' "${SAME_STATE}" | jq -r '.resources.RenameTable.physicalId // empty')" != "${TABLE_DB_NAME}|${RENAME_TO}" ] \
  || [ "$(printf '%s' "${SAME_STATE}" | jq -r '.resources.RenameTable.properties.Name // empty')" != "${RENAME_TO}" ]; then
  echo "FAIL: state does not record RenameTable as '${TABLE_DB_NAME}|${RENAME_TO}' with its top-level Name after --replace" >&2
  exit 1
fi
echo "    OK: --replace deleted '${RENAME_TO}' first and re-created it under the same address"

echo "==> Phase 2g: removal (Workflow Description / DefaultRunProperties / MaxConcurrentRuns, trigger Description / EventBatchingCondition, crawler Description / TablePrefix / SchemaChangePolicy / Configuration)"
REMOVAL_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true CDKD_TEST_TOPLEVEL_NAME=true CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
  printf '%s\n' "${REMOVAL_OUT}"
  echo "FAIL: the removal deploy failed (output above)" >&2
  exit 1
}
printf '%s\n' "${REMOVAL_OUT}"
if printf '%s' "${REMOVAL_OUT}" | grep -F 'cdkd leaves the current AWS value in place' | grep -qE 'AWS::Glue::(Workflow|Trigger)'; then
  echo "FAIL: the removal deploy warned that a Glue Workflow / Trigger property was left in place (issue #1160)" >&2
  exit 1
fi
CRAWLER_REMOVAL_NEEDLE="(AWS::Glue::Crawler): properties Description, TablePrefix, SchemaChangePolicy, Configuration were removed from the template and keep their current AWS value, as CloudFormation leaves them"
CRAWLER_REMOVAL_SENTINEL="UpdateCrawler keeps a setting it is not sent"
if ! printf '%s' "${REMOVAL_OUT}" | grep -F "${CRAWLER_REMOVAL_SENTINEL}" | grep -qF "${CRAWLER_REMOVAL_NEEDLE}"; then
  echo "FAIL: the removal deploy did not name the crawler's kept properties in its warning (issue #1160)" >&2
  exit 1
fi
if printf '%s' "${REMOVAL_OUT}" | grep -F 'CloudFormation would reset it to its default' | grep -qF 'AWS::Glue::Crawler'; then
  echo "FAIL: the removal deploy claimed CloudFormation would reset a removed crawler property (issue #1160)" >&2
  exit 1
fi
assert_shape "Crawler (removal, kept)" "${CRAWLER_KEPT_SHAPE}" "$(crawler_shape)"
assert_shape "Workflow (removal)" \
  '{"Description":null,"DefaultRunProperties":null,"MaxConcurrentRuns":null}' \
  "$(workflow_shape)"
assert_shape "ON_DEMAND trigger (removal)" \
  "{\"Description\":null,\"EventBatchingCondition\":null,\"Jobs\":[\"${JOB_NAME}\"]}" \
  "$(trigger_shape "${TRIGGER_NAME}")"
assert_shape "EVENT trigger (removal)" \
  "{\"Description\":null,\"EventBatchingCondition\":null,\"Jobs\":[\"${JOB_NAME}\"]}" \
  "$(trigger_shape "${EVENT_TRIGGER_NAME}")"
RM_WF_CREATED=$(aws glue get-workflow --name "${WORKFLOW_NAME}" --region "${REGION}" \
  --query 'Workflow.CreatedOn' --output text)
if [ -z "${WF_CREATED}" ] || [ "${RM_WF_CREATED}" != "${WF_CREATED}" ]; then
  echo "FAIL: Workflow CreatedOn is '${RM_WF_CREATED}' after the removal, '${WF_CREATED}' after create (the removal must clear in place, not replace)" >&2
  exit 1
fi
assert_all_tag_sets "${UPDATED_TAGS}" 'removal' '{}'
assert_db_location 'update back to an empty LocationUri' '^<none>$'
echo "    OK: removed Workflow / Trigger properties cleared in place, tags and actions kept, removed crawler properties kept and named (issue #1160)"

echo "==> Phase 2h: TableInput.Name removed (issue #9017)"
NAME_DROP_FROM="${LOWER}-name-drop"
name_drop_deploy() { # usage: name_drop_deploy <empty|omit> [deploy flags...]
  local how="$1"
  shift
  CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true CDKD_TEST_TOPLEVEL_NAME=true CDKD_TEST_REMOVAL=true \
    CDKD_TEST_DROP_TABLE_NAME="${how}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@" 2>&1
}
name_drop_id() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -r '.resources.NameDropTable.physicalId // empty'
}
name_drop_recorded() { # the recorded TableInput.Name as JSON, or "omitted"
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet \
    | jq -r '.resources.NameDropTable.properties.TableInput | if has("Name") then (.Name | tojson) else "omitted" end'
}
if NAME_DROP_OUT="$(name_drop_deploy empty)"; then
  echo "FAIL: removing TableInput.Name replaced a stateful table without consent (issue #9017)" >&2
  printf '%s\n' "${NAME_DROP_OUT}" >&2
  exit 1
fi
if ! printf '%s' "${NAME_DROP_OUT}" | grep -F 'NameDropTable' | grep -F -- '--force-stateful-recreation' >/dev/null; then
  echo "FAIL: removing TableInput.Name failed, but not on the stateful guard (issue #9017)" >&2
  printf '%s\n' "${NAME_DROP_OUT}" >&2
  exit 1
fi
NAME_DROP_LIVE=$(aws glue get-table --database-name "${UNNAMED_DB_NAME}" --name "${NAME_DROP_FROM}" --region "${REGION}" \
  --query 'Table.Name' --output text) || { echo "FAIL: the refused deploy lost table ${NAME_DROP_FROM} (issue #9017)" >&2; exit 1; }
NAME_DROP_ID="$(name_drop_id)"
if [ "${NAME_DROP_LIVE}" != "${NAME_DROP_FROM}" ] || [ "${NAME_DROP_ID}" != "${UNNAMED_DB_NAME}|${NAME_DROP_FROM}" ]; then
  echo "FAIL: the refused deploy left table '${NAME_DROP_LIVE}' and record '${NAME_DROP_ID}' (issue #9017)" >&2
  exit 1
fi

NAME_DROP_OUT="$(name_drop_deploy empty --force-stateful-recreation)" || {
  printf '%s\n' "${NAME_DROP_OUT}"
  echo "FAIL: the consented replacement of the table without a name failed (issue #9017)" >&2
  exit 1
}
NAME_DROP_ID="$(name_drop_id)"
NAME_DROP_TO="${NAME_DROP_ID#"${UNNAMED_DB_NAME}|"}"
case "${NAME_DROP_ID}" in
  "${UNNAMED_DB_NAME}|${LOWER}-namedroptable"?*) ;;
  *)
    echo "FAIL: the replacement is recorded as '${NAME_DROP_ID}', not under a generated name (issue #9017)" >&2
    exit 1
    ;;
esac
NAME_DROP_CREATED=$(aws glue get-table --database-name "${UNNAMED_DB_NAME}" --name "${NAME_DROP_TO}" --region "${REGION}" \
  --query 'Table.CreateTime' --output text) || { echo "FAIL: the generated table ${NAME_DROP_TO} is not live (issue #9017)" >&2; exit 1; }
if [ -z "${NAME_DROP_CREATED}" ] || [ "${NAME_DROP_CREATED}" = "None" ]; then
  echo "FAIL: the generated table ${NAME_DROP_TO} has no CreateTime (issue #9017)" >&2
  exit 1
fi
NAME_DROP_RECORDED="$(name_drop_recorded)"
if [ "${NAME_DROP_RECORDED}" != '""' ]; then
  echo "FAIL: the record holds the table name ${NAME_DROP_RECORDED}, not the empty one it was sent (issue #9017)" >&2
  exit 1
fi
assert_gone "table ${NAME_DROP_FROM} survived its replacement (issue #9017)" \
  aws glue get-table --database-name "${UNNAMED_DB_NAME}" --name "${NAME_DROP_FROM}" --region "${REGION}"

# An empty name and an omitted one are the same: no replacement, so no consent is needed.
NAME_DROP_OUT="$(name_drop_deploy omit)" || {
  printf '%s\n' "${NAME_DROP_OUT}"
  echo "FAIL: moving from an empty name to an omitted one failed (issue #9017)" >&2
  exit 1
}
NAME_DROP_AFTER=$(aws glue get-table --database-name "${UNNAMED_DB_NAME}" --name "${NAME_DROP_TO}" --region "${REGION}" \
  --query 'Table.CreateTime' --output text) || { echo "FAIL: table ${NAME_DROP_TO} is gone after an omitted name (issue #9017)" >&2; exit 1; }
if [ "${NAME_DROP_AFTER}" != "${NAME_DROP_CREATED}" ] || [ "$(name_drop_id)" != "${NAME_DROP_ID}" ]; then
  echo "FAIL: an empty name moving to an omitted one replaced ${NAME_DROP_TO} (issue #9017)" >&2
  exit 1
fi
# The two spellings compare equal, so the record keeps the empty one; the template shows the move.
if [ "$(jq -r '.Resources.NameDropTable.Properties.TableInput | has("Name")' "cdk.out/${STACK}.template.json")" != "false" ]; then
  echo "FAIL: the omit phase did not synthesize NameDropTable without a TableInput.Name (issue #9017)" >&2
  exit 1
fi
echo "    OK: the removed name was refused, then replaced '${NAME_DROP_FROM}' with '${NAME_DROP_TO}' (issue #9017)"

# Read the crawl RUNNING before destroy; stop restarting at the delete line. Parent and budget
# checks end an orphaned driver.
crawl_keepalive_driver() { # $1=destroy log  $2=delete line  $3=event log  $4=stop file  $5=pre-destroy RUNNING time (empty: none)  [$6=budget s]
  local log="$1" sentinel="$2" events="$3" stop="$4" pre_at="$5" budget="${6:-900}"
  local state="" last="" err="" late="" last_read="" last_read_at=""
  local deadline=$((SECONDS + budget))
  if [ -n "${pre_at}" ]; then
    last="RUNNING" last_read="RUNNING" last_read_at="${pre_at}"
  fi
  until [ -s "${log}" ] && grep -qF "${sentinel}" "${log}"; do
    crawl_driver_should_end "${stop}" "${deadline}" "${events}" && return 0
    if state="$(aws glue get-crawler --name "${CRAWLER_NAME}" --region "${REGION}" \
      --query 'Crawler.State' --output text 2>&1)"; then
      # Grep the log only AFTER the read returns: with no delete line then, the state was read
      # before DeleteCrawler.
      late=""
      grep -qF "${sentinel}" "${log}" && late=" after-delete"
      if [ -z "${late}" ]; then
        last_read="${state}"
        last_read_at="$(date -u +%H:%M:%S)"
      fi
      if [ "${state}" != "${last}" ]; then
        printf '%s %s%s\n' "$(date -u +%H:%M:%S)" "${state}" "${late}" >>"${events}"
        last="${state}"
      fi
      if [ "${state}" = "READY" ] && [ -z "${late}" ]; then
        if err="$(aws glue start-crawler --name "${CRAWLER_NAME}" --region "${REGION}" 2>&1 >/dev/null)"; then
          printf '%s start-crawler\n' "$(date -u +%H:%M:%S)" >>"${events}"
          last_read="start-crawler"
          last_read_at="$(date -u +%H:%M:%S)"
        else
          printf '%s start-crawler refused: %s\n' "$(date -u +%H:%M:%S)" "${err}" >>"${events}"
        fi
      fi
    else
      printf '%s get-crawler failed: %s\n' "$(date -u +%H:%M:%S)" "${state}" >>"${events}"
    fi
    if [ "${state}" = "RUNNING" ]; then sleep 1; else sleep 0.3; fi
  done
  printf '%s delete-reached\n' "$(date -u +%H:%M:%S)" >>"${events}"
  printf 'last-read %s %s\n' "${last_read_at:-none}" "${last_read:-none}" >>"${events}"
  return 0
}

crawl_driver_should_end() { # $1=stop file  $2=deadline (SECONDS)  $3=event log; rc 0 = end now
  if [ -e "$1" ]; then
    printf '%s stopped\n' "$(date -u +%H:%M:%S)" >>"$3"
  elif ! kill -0 $$ 2>/dev/null; then
    printf '%s parent-gone\n' "$(date -u +%H:%M:%S)" >>"$3"
  elif [ "${SECONDS}" -ge "$2" ]; then
    printf '%s budget-exhausted\n' "$(date -u +%H:%M:%S)" >>"$3"
  else
    return 1
  fi
  return 0
}

# Only a RUNNING read counts: a crawler just restarted by start-crawler may not yet be RUNNING on
# Glue's side.
crawl_delete_verdict() { # $1=event log  $2=stop line seen (yes|no)
  local events="$1" seen="$2" last_read="" last_at="" last_state=""
  [ "${seen}" = "yes" ] && return 0
  if ! grep -qE '^[0-9:]+ RUNNING( pre-destroy)?$' "${events}"; then
    echo "FAIL: issues #7398/#7646 — no read of the crawler RUNNING before the destroy reached it (see its events above): the RUNNING precondition did not hold, a fixture timing miss, not a verdict on the provider" >&2
    return 1
  fi
  last_read="$(grep -E '^last-read ' "${events}" | tail -n 1 || true)"
  last_at="$(cut -d' ' -f2 <<<"${last_read}")"
  last_state="$(cut -d' ' -f3 <<<"${last_read}")"
  if [ -z "${last_read}" ]; then
    last_state="none"
    last_at="driver ended: $(tail -n 1 "${events}")"
  fi
  if [ "${last_state}" != "RUNNING" ]; then
    echo "FAIL: issue #7398 — the last crawler read before the delete was '${last_state}' (at ${last_at}), not RUNNING (see its events above): the crawl ended, or a restart was not yet read RUNNING, before the delete — a fixture timing miss, not a verdict on the provider" >&2
    return 1
  fi
  echo "FAIL: issue #6752 — DeleteCrawler was not refused as running: the last crawler read before the delete line was '${last_state}' at ${last_at}, and the delete went through without the provider's stop line. A provider regression (or a reworded stop line), unless the crawl ended in the second or two between that read and the delete: compare with the delete line's timestamp" >&2
  return 1
}

crawl_start_until_running() { # $1=event log  [$2=attempts, 1 s apart]
  local events="$1" attempts="${2:-60}" state="" at="" err=""
  # Return explicitly: errexit is off inside the caller's `if !`.
  if ! err="$(aws glue start-crawler --name "${CRAWLER_NAME}" --region "${REGION}" 2>&1 >/dev/null)"; then
    printf '%s start-crawler refused pre-destroy: %s\n' "$(date -u +%H:%M:%S)" "${err}" >>"${events}"
    return 1
  fi
  printf '%s start-crawler pre-destroy\n' "$(date -u +%H:%M:%S)" >>"${events}"
  for _ in $(seq 1 "${attempts}"); do
    if ! state="$(aws glue get-crawler --name "${CRAWLER_NAME}" --region "${REGION}" \
      --query 'Crawler.State' --output text 2>&1)"; then
      printf '%s get-crawler failed pre-destroy: %s\n' "$(date -u +%H:%M:%S)" "${state}" >>"${events}"
      state="read-failed"
    elif [ "${state}" = "RUNNING" ]; then
      at="$(date -u +%H:%M:%S)"
      printf '%s RUNNING pre-destroy\n' "${at}" >>"${events}"
      printf '%s\n' "${at}"
      return 0
    fi
    sleep 1
  done
  printf '%s never-running pre-destroy (last read %s)\n' "$(date -u +%H:%M:%S)" "${state}" >>"${events}"
  return 1
}

CRAWLER_LID="$(jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Glue::Crawler") | .key] | if length == 1 then .[0] else empty end' <<<"${STATE}")"
if [ -z "${CRAWLER_LID}" ]; then
  echo "FAIL: the deploy-time state holds no single AWS::Glue::Crawler record" >&2
  exit 1
fi
CRAWLER_DELETE_SENTINEL="Deleting Glue Crawler ${CRAWLER_LID}: ${CRAWLER_NAME}"
CRAWLER_STOP_NEEDLE="Glue Crawler ${CRAWLER_NAME} is running; stopping before delete and retrying"
CRAWLER_STATE="$(aws glue get-crawler --name "${CRAWLER_NAME}" --region "${REGION}" \
  --query 'Crawler.State' --output text)"
if [ "${CRAWLER_STATE}" != "READY" ]; then
  echo "FAIL: crawler ${CRAWLER_NAME} is '${CRAWLER_STATE}' before the destroy, expected READY (nothing has started it yet)" >&2
  exit 1
fi
echo "==> Phase 3a: start the crawl and read it RUNNING before the destroy is launched (issues #6752, #7398, #7646)"
: >"${DESTROY_LOG}"
: >"${CRAWL_EVENTS}"
rm -f "${CRAWL_STOP}"
CRAWL_RUNNING_AT=""
if ! CRAWL_RUNNING_AT="$(crawl_start_until_running "${CRAWL_EVENTS}")"; then
  echo "FAIL: issue #7646 — crawler ${CRAWLER_NAME} was not read RUNNING after StartCrawler ($(tail -n 1 "${CRAWL_EVENTS}")), so the destroy was not launched" >&2
  exit 1
fi
echo "    OK: crawler ${CRAWLER_NAME} read RUNNING at ${CRAWL_RUNNING_AT} UTC; launching the destroy"

# `--verbose` is required: the crawl driver keys on the delete's debug line, and the crawler stop
# is logged at debug level.
echo "==> Phase 3: destroy"
crawl_keepalive_driver "${DESTROY_LOG}" "${CRAWLER_DELETE_SENTINEL}" "${CRAWL_EVENTS}" "${CRAWL_STOP}" "${CRAWL_RUNNING_AT:-}" &
CRAWL_DRIVER_PID=$!
DESTROY_RC=0
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force --verbose >"${DESTROY_LOG}" 2>&1 || DESTROY_RC=$?
stop_crawl_driver
CRAWL_DRIVER_PID=""
cat "${DESTROY_LOG}"
echo "    crawl driver events (UTC):"
sed 's/^/      /' "${CRAWL_EVENTS}"
DESTROY_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DESTROY_LOG}")"
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}; CrawlerRunningException lines in the log: $(grep -cF 'CrawlerRunningException' <<<"${DESTROY_PLAIN}" || true)" >&2
  exit 1
fi
if ! grep -qF "${CRAWLER_DELETE_SENTINEL}" <<<"${DESTROY_PLAIN}"; then
  echo "FAIL: the --verbose destroy log has no '${CRAWLER_DELETE_SENTINEL}' line: debug output was not captured or its wording changed" >&2
  exit 1
fi
CRAWL_STOP_SEEN="no"
grep -qF "${CRAWLER_STOP_NEEDLE}" <<<"${DESTROY_PLAIN}" && CRAWL_STOP_SEEN="yes"
crawl_delete_verdict "${CRAWL_EVENTS}" "${CRAWL_STOP_SEEN}" || exit 1
CRAWL_DELETE_AT="$(grep -m1 -F "${CRAWLER_DELETE_SENTINEL}" <<<"${DESTROY_PLAIN}" | cut -c12-19)"
echo "    OK: the destroy stopped the running crawler and deleted it (issue #6752; crawl read RUNNING ${CRAWL_RUNNING_AT}, delete line ${CRAWL_DELETE_AT} UTC)"

for chk in \
  "get-job --job-name ${JOB_NAME}" \
  "get-crawler --name ${CRAWLER_NAME}" \
  "get-trigger --name ${TRIGGER_NAME}" \
  "get-trigger --name ${EVENT_TRIGGER_NAME}" \
  "get-workflow --name ${WORKFLOW_NAME}" \
  "get-workflow --name ${UNNAMED_WORKFLOW_NAME}" \
  "get-connection --name ${CONNECTION_NAME}" \
  "get-connection --name ${AUTH_CONNECTION_NAME}" \
  "get-table --database-name ${SKEWED_DB_NAME} --name ${SKEWED_TABLE_NAME}" \
  "get-table --database-name ${TABLE_DB_NAME} --name ${RENAME_TO}" \
  "get-table --database-name ${TABLE_DB_NAME} --name ${SEP_TABLE_NAME}" \
  "get-database --name ${SKEWED_DB_NAME}" \
  "get-database --name ${LINK_DB_NAME}" \
  "get-database --name ${PERM_DB_NAME}" \
  "get-table --database-name ${PIPE_DB_NAME} --name ${PIPE_DB_TABLE_NAME}" \
  "get-database --name ${PIPE_DB_NAME}" \
  "get-table --database-name ${UNNAMED_DB_NAME} --name ${UNNAMED_TABLE_NAME}" \
  "get-table --database-name ${UNNAMED_DB_NAME} --name ${NAME_DROP_TO}" \
  "get-database --name ${UNNAMED_DB_NAME}" \
  "get-table --database-name ${TABLE_DB_NAME} --name ${VIEW_TABLE_NAME}" \
  "get-table --database-name ${TABLE_DB_NAME} --name ${SCHEMA_TABLE_NAME}" \
  "get-data-quality-ruleset --name ${RULESET_NAME}" \
  "get-registry --registry-id RegistryName=${REGISTRY_NAME}"; do
  # shellcheck disable=SC2086
  if ! gone_probe aws glue ${chk} --region "${REGION}"; then
    echo "FAIL: Glue resource still exists after destroy: ${chk}" >&2
    exit 1
  fi
done
echo "    OK: all Glue resources are gone"
assert_gone "secret ${AUTH_SECRET_NAME} is still present after the teardown (issue #8439)" \
  aws secretsmanager describe-secret --secret-id "${AUTH_SECRET_NAME}" --region "${REGION}"

assert_gone "log group ${TAGGED_LG_NAME} still exists after destroy" \
  aws logs list-tags-for-resource --resource-arn "${TAGGED_LG_ARN}" --region "${REGION}"
echo "    OK: tagged log group is gone"

# DeleteTable is async and not awaited: DELETING counts as deleted.
if gone_probe aws dynamodb describe-table --table-name "${CRAWLER_TABLE_NAME}" --region "${REGION}"; then
  ddb_status="GONE"
elif ! ddb_status="$(aws dynamodb describe-table --table-name "${CRAWLER_TABLE_NAME}" --region "${REGION}" \
    --query 'Table.TableStatus' --output text 2>&1)"; then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${ddb_status}" \
    && ddb_status="GONE" \
    || { echo "FAIL: describe-table requery undetermined: ${ddb_status}" >&2; exit 1; }
fi
if [ "${ddb_status}" != "GONE" ] && [ "${ddb_status}" != "DELETING" ]; then
  echo "FAIL: DynamoDB crawler-target table ${CRAWLER_TABLE_NAME} still exists (status ${ddb_status}) after destroy" >&2
  exit 1
fi
echo "    OK: DynamoDB crawler-target table is gone (status: ${ddb_status})"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> glue-update-hardening test passed (numeric coercion + MAP tags + DynamoDB scan tuning + Table SkewedInfo + Database TargetDatabase/CreateTableDefaultPermissions + TableInput.Name rename refusal + Database CatalogId move refusal + DatabaseInput template-path refusal + '|'-named Table deploy/Ref/update + Table in a '|'-named Database deploy/Ref/update + Workflow/Job/log group Tags update + Workflow/Trigger property removal + unnamed Workflow (#7366) + removed TableInput.Name replacement (#9017) + Crawler property keep-on-removal + view/schema-registry Table update (#7871) + running-Crawler destroy + clean destroy)"
