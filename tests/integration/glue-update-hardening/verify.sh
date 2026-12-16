#!/usr/bin/env bash
# verify.sh — cdkd Glue update/delete hardening integ test.
#
# Exercises the four Glue provider fixes:
#   1. Job stringly-typed numeric coercion — Timeout / NumberOfWorkers /
#      MaxRetries / ExecutionProperty.MaxConcurrentRuns are synthed as STRINGS
#      in the template; the provider must coerce them to numbers so the Glue
#      SDK accepts them. Asserted via `aws glue get-job` returning real numbers.
#   2. Crawler running-state delete handling (issue #6752, Phase 3a): the
#      crawl is started and read RUNNING BEFORE the destroy is launched, and a
#      background driver keeps it running until the delete reaches the
#      crawler; the destroy must stop it (the provider's debug line) and
#      delete the crawler.
#   3. Trigger state-machine (unit-tested; the ON_DEMAND trigger create+delete
#      is exercised here).
#   4. Workflow Tags from a MAP shape reaching AWS — asserted via
#      `aws glue get-tags` on the workflow ARN.
#   5. Crawler `Targets.DynamoDBTargets[].ScanAll` / `.ScanRate` reaching AWS
#      (issue #1391). CFn spells them PascalCase; the SDK `DynamoDBTarget` is a
#      lowercase island (`scanAll` / `scanRate`), and the SDK v3 serializer
#      drops unknown members, so the scan tuning silently never reached AWS
#      while the target itself (matched by `Path`) survived. Asserted via
#      `aws glue get-crawler` on BOTH the base deploy and the UPDATE re-deploy.
#   6. Table `StorageDescriptor.SkewedInfo` reaching AWS (issue #1505).
#      `buildStorageDescriptor` was an explicit 11-member allow-list that
#      dropped it, and the #1479 live-merge made a DECLARED one worse than a
#      plain drop. Asserted via `aws glue get-table` on BOTH phases; the update
#      phase flips the skewed value so a stale carry-forward cannot pass.
#   7. Database `DatabaseInput.TargetDatabase` / `.CreateTableDefaultPermissions`
#      reaching AWS (issue #1807). `buildDatabaseInput` was a fresh-object
#      builder naming only Description / LocationUri / Parameters, so a
#      RESOURCE LINK database deployed as a plain empty one and a declared Lake
#      Formation default-permission set was dropped on the floor — same
#      spelling on the CFn and SDK sides, so nothing errored and drift could
#      not see it either. Asserted via `aws glue get-database` on BOTH phases;
#      the update phase flips the permission set (UpdateDatabase REPLACES
#      DatabaseInput wholesale, so a regression ERASES it from a live
#      database).
#   8. Table `TableInput.Name` rename (issues #3724, #3750). It is a
#      REPLACEMENT, as in CloudFormation; it once went in place and rewrote an
#      unmanaged table holding the new name. Asserted by planting such a
#      decoy: a plain deploy stops at the stateful guard, a consented one
#      collides with the decoy and `--replace` is refused there (issue #3932:
#      the old table does not hold the new name), all leaving it untouched,
#      and without the decoy `--force-stateful-recreation` performs the rename.
#   9. Database `CatalogId` move (issue #3756). `CatalogId` is not createOnly
#      on a Database, so the move diffs as an in-place UPDATE aimed at another
#      account's catalog; a plain deploy must be REFUSED, the database intact.
#  10. Database `DatabaseInput.TargetDatabase` malformed on a template-path
#      update (issue #3740). It used to warn and re-send the previous block;
#      the deploy must now be REFUSED before any Glue call, the link intact.
#  11. Table whose NAME contains `|` (issue #1672). AWS accepts it and
#      CloudFormation manages it; cdkd refused it at deploy because its
#      `<db>|<name>` id was read back by the last `|`. Asserted: the deploy
#      records `<db>|<name>`, the `Ref` output is the WHOLE name, and the update
#      reaches that table. (Its absence after destroy is checked too, but proves
#      nothing about its own DELETE: deleting the database removes its tables.
#      The anchored delete is pinned by unit tests and by phase 2b.)
#  12. Table inside a DATABASE whose name contains `|` (issue #3892). Glue
#      accepts such a database (probed through this fixture, 2026-09-28) and
#      cdkd refused the table in it. Asserted: the deploy records
#      `<pipe db>|<table>`, the `Ref` output is the table name (the first-`|`
#      reading would give `db|<table>`), and the update reaches that table.
#  13. A `Tags` update on the Workflow, the Job and a CloudWatch Logs log group
#      (issue #4073). The update changes `env`, drops `team` and adds `owner`;
#      asserted as the EXACT tag set on AWS after each phase. The Workflow
#      update used to drop Tags (the base set survived) and fails the update
#      assertion. The final set alone cannot tell the log group's old
#      untag-all-then-retag from the new diff (that is pinned by unit tests);
#      the arm proves the update's tag calls reach AWS through the `:*`-less
#      ARN. The Job's map diff was already correct: a regression guard.
#  14. A Table replacement that KEEPS its address (issue #3932): adding the
#      top-level `Name` (createOnly) collides with the table itself. Without
#      `--replace` the engine names the collision and offers `--replace`; with
#      it the table is deleted first and re-created (a new CreateTime). Before
#      the fix the provider reworded the collision, so neither deploy reached
#      the engine's collision handling and no flag could perform it.
#  16. Removal of optional Workflow / Trigger properties (issue #1160, phase
#      2g). The Workflow drops Description / DefaultRunProperties /
#      MaxConcurrentRuns, the triggers Description and EventBatchingCondition.
#      CloudFormation clears each one (measured A/B), and so do UpdateWorkflow
#      and UpdateTrigger, which replace every field they are not given; the
#      arm fails if cdkd ever carries a removed value forward. Tags, Actions
#      and the Workflow itself are kept. The crawler drops Description /
#      TablePrefix / SchemaChangePolicy / Configuration, which CloudFormation
#      KEEPS (measured A/B; UpdateCrawler keeps a field it is not sent): each
#      must read unchanged afterwards, and the deploy must name them in the
#      provider's own warning, which says CloudFormation keeps them too.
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
# Phase 2g sets CDKD_TEST_REMOVAL on its own deploy only; a caller's export
# would drop the removed properties from every earlier synth.
unset CDKD_TEST_REMOVAL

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
# Assertion 19 (issue #8439): the connection authenticating through a secret,
# and that secret, both named for this run so cleanup never deletes another's.
AUTH_CONNECTION_NAME="${LOWER}-auth-${CDKD_TEST_RULESET_ID}"
AUTH_SECRET_NAME="${LOWER}-auth-${CDKD_TEST_RULESET_ID}"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Phase 2b's out-of-band tables, created in the stack's table database. One
# name for both the phase and cleanup, which runs before any output is read.
TABLE_DB_NAME="${LOWER}-table-db"
PIPE_TABLE_LID="PipeNamedTable"
PIPE_TABLE_NAME="x|y"
DECOY_TABLE_NAME="x"
# Phase 2c: the managed table's two names (the stack lowercases them), and the
# unmanaged decoy planted under the second one before the rename.
RENAME_FROM="${LOWER}-rename-a"
RENAME_TO="${LOWER}-rename-b"
# Assertion 11: the managed table whose name carries the separator.
SEP_TABLE_NAME="${LOWER}-sep|table"
# Assertion 12 (issue #3892): the database whose name carries the separator,
# and the plain-named table inside it.
PIPE_DB_NAME="${LOWER}-pipe|db"
PIPE_DB_TABLE_NAME="${LOWER}-in-pipe-db"
# Assertion 18 (issue #7871): the view and schema-registry tables, and the
# registry + schema the latter references.
VIEW_TABLE_NAME="${LOWER}-view"
SCHEMA_TABLE_NAME="${LOWER}-schema-ref"
REGISTRY_NAME="${LOWER}-reg"
SCHEMA_NAME="${LOWER}-sch"
# Assertion 13 (issue #4073): the tagged log group's name, as the stack sets it.
TAGGED_LG_NAME="/cdkd-integ/${STACK}-tagged"
# Phase 3a (issue #6752): the database the crawler writes to, which a crawl
# creates outside the stack, the destroy's --verbose log, and the crawl
# driver's event log and PID (issue #7398).
CRAWLER_DB_NAME="${LOWER}-crawler-db"
DESTROY_LOG="${TMPDIR:-/tmp}/cdkd-6752-glue-destroy.$$.log"
CRAWL_EVENTS="${TMPDIR:-/tmp}/cdkd-7398-glue-crawl.$$.log"
CRAWL_STOP="${TMPDIR:-/tmp}/cdkd-7398-glue-crawl.$$.stop"
CRAWL_DRIVER_PID=""

# End the crawl driver and reap it. The stop file lets an in-flight `aws` call
# finish rather than orphaning it; the kill is the fallback for a driver that
# has not ended after 60 s.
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
  # Assertion 18's registry (DeleteRegistry also deletes its schemas).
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
  # A failed deploy may have created the ruleset before saving its ID.
  aws glue delete-data-quality-ruleset --name "${RULESET_NAME}" \
    --region "${REGION}" >/dev/null 2>&1
  # The ScriptBucket's auto-delete custom-resource Lambda runs on destroy and
  # leaves its /aws/lambda/${STACK}* log group behind (not stack-managed; CFn
  # leaves it too). Sweep it so the run is orphan-zero, refusing an empty or
  # foreign scope, which would widen the prefix to every Lambda log group.
  case "${STACK}" in
    GlueUpdateHardening?*)
      local lg
      for lg in $(aws logs describe-log-groups \
        --log-group-name-prefix "/aws/lambda/${STACK}" --region "${REGION}" \
        --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
        aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1
      done
      # Assertion 13's log group, should a failed run leave it behind.
      aws logs delete-log-group --log-group-name "${TAGGED_LG_NAME}" --region "${REGION}" >/dev/null 2>&1
      # Phase 3a's crawl may create its target database (and tables in it); the
      # stack never declares it. Runs on every exit: the EXIT trap stays armed.
      aws glue delete-database --name "${CRAWLER_DB_NAME}" --region "${REGION}" >/dev/null 2>&1
      # ...and writes a stream named after the crawler into Glue's shared log
      # group, which only that stream of is this fixture's.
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

# --- Phase 1: deploy --------------------------------------------------
# Force the base (non-update) synth even if the caller exported
# CDKD_TEST_UPDATE=true — the update path is exercised unconditionally in
# Phase 2 below, so Phase 1 must always create the base shape (Job.Timeout 60).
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

# Issue #8310: verify the route and recorded key before exercising its removal.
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
# The crawler's DynamoDB target table is CDK-autonamed, so there is no
# deterministic fallback — the output is the only source.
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

# --- Assertion 17: a workflow without Name is created under a generated name (#7366) ---
# CloudFormation generates the name; cdkd refused the create before #7366, so
# a pre-fix run fails at the deploy above. The Ref output is the physical id.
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

# --- Assertion 1: Job numeric props reached AWS as NUMBERS ------------
# The provider's numeric-coercion fix sends real numbers to the Glue SDK.
# `aws glue get-job` returns JSON numbers — jq `type` confirms they are numbers
# (not strings) and the values match the fixture. (The string-INPUT coercion
# path is unit-tested; CDK's L1 validator rejects string numerics at synth.)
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

# --- Assertion 2: Workflow tags (MAP shape) reached AWS ---------------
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

# --- Assertion 13: exact Tags on the Workflow, Job and log group (#4073) ---
BASE_TAGS='{"env":"integ","team":"data-platform"}'
UPDATED_TAGS='{"env":"integ-updated","owner":"cdkd"}'
JOB_ARN="arn:aws:glue:${REGION}:${ACCOUNT_ID}:job/${JOB_NAME}"
CONNECTION_ARN="arn:aws:glue:${REGION}:${ACCOUNT_ID}:connection/${CONNECTION_NAME}"
TAGGED_LG_ARN="arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:${TAGGED_LG_NAME}"
assert_tag_set() { # usage: assert_tag_set <label> <want tag map JSON> aws <service> <read-verb> [args...]
  local label="$1" want="$2" raw got
  shift 2
  # A failed probe (throttle, auth) must not read as the #4073 regression.
  raw="$("$@")" || { echo "FAIL: ${label}: the tag readback failed: $*" >&2; exit 1; }
  # The AWS CLI prints NOTHING for an empty object under `--output json`
  # (measured: `--query '\`{}\`'` prints no bytes), so a successful empty read
  # is the empty tag set, not a lost one.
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
  # go-to-k/cdkd#2762: the Connection's Tags (create on CreateConnection,
  # update through TagResource / UntagResource). Its third argument, when
  # given, overrides the expected set (the removal phase drops its Tags).
  # `|| {}`: an untagged resource may come back without a `Tags` member at all.
  assert_tag_set "${phase}: Connection" "${3:-${want}}" aws glue get-tags \
    --resource-arn "${CONNECTION_ARN}" --region "${REGION}" --query 'Tags || `{}`' --output json
  assert_tag_set "${phase}: log group" "${want}" aws logs list-tags-for-resource \
    --resource-arn "${TAGGED_LG_ARN}" --region "${REGION}" --query 'tags' --output json
}
assert_all_tag_sets "${BASE_TAGS}" 'create'
# go-to-k/cdkd#2762 routing guard: a Connection declaring Tags used to
# auto-route to Cloud Control, which would satisfy the tag read too.
# Each connection on its own (Assertion 19 adds the second, #8439).
CONNECTION_ROUTES=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -r \
  '[.resources[] | select(.resourceType == "AWS::Glue::Connection") | .provisionedBy // "sdk"] | join(" ")')
if [ "${CONNECTION_ROUTES}" != "sdk sdk" ]; then
  echo "FAIL: the Glue Connections' routing layers are '${CONNECTION_ROUTES}', expected 'sdk' for each of the two" >&2
  exit 1
fi
echo "    OK: both Glue Connections are provisioned by the SDK provider"

# --- Assertion 3: Crawler DynamoDB scan tuning reached AWS (#1391) -----
# The SDK `DynamoDBTarget` spells the scan tuning `scanAll` / `scanRate`
# (lowercase) while CFn spells it `ScanAll` / `ScanRate`; the SDK v3 serializer
# DROPS unknown members, so without the rename the target still reaches AWS
# (matched by `Path`) but the tuning is silently lost. The fixture sends
# NON-DEFAULT values (`ScanAll: false`, `ScanRate: 0.9`) precisely so an
# AWS-side default cannot satisfy this assertion: `ScanAll` defaults to true
# when unset, and `ScanRate` is stored as null when unset.
assert_ddb_scan_tuning() { # usage: assert_ddb_scan_tuning <crawler-json> <want scanAll> <want scanRate> <phase label>
  local json="$1" want_all="$2" want_rate="$3" phase="$4"
  local target got_all got_rate rate_ok
  target=$(printf '%s' "${json}" | jq -c '.Crawler.Targets.DynamoDBTargets[0]')
  if [ -z "${target}" ] || [ "${target}" = "null" ]; then
    echo "FAIL: ${phase}: Crawler has no DynamoDBTargets entry at all" >&2
    printf '%s\n' "${json}" >&2
    exit 1
  fi
  # `has()` rather than jq's `//` alternative operator: `//` treats a
  # legitimate `false` as absent, which is exactly the base-phase ScanAll
  # value. The PascalCase branch is a diagnostic fallback — if AWS ever starts
  # echoing the CFn spelling we want a value mismatch, not a bogus "absent".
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
  # AWS echoes ScanRate as a JSON double, so compare numerically with a
  # tolerance instead of string-matching a float rendering.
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
# `Path` is the member that survived even BEFORE the #1391 fix (it is
# PascalCase in the SDK too), so asserting it separately keeps the two halves
# of the bug distinguishable in a failure report: target present, tuning lost.
DDB_TARGET_PATH=$(printf '%s' "${CRAWLER_JSON}" | jq -r '.Crawler.Targets.DynamoDBTargets[0].Path // "<absent>"')
if [ "${DDB_TARGET_PATH}" != "${CRAWLER_TABLE_NAME}" ]; then
  echo "FAIL: DynamoDBTargets[0].Path is '${DDB_TARGET_PATH}', expected '${CRAWLER_TABLE_NAME}'" >&2
  exit 1
fi
echo "    OK: DynamoDBTargets[0].Path == ${CRAWLER_TABLE_NAME}"
assert_ddb_scan_tuning "${CRAWLER_JSON}" 'false' '0.9' 'create'

# --- Assertion: Table StorageDescriptor.SkewedInfo reached AWS (issue #1505) --
# `buildStorageDescriptor` was an explicit 11-member allow-list, so SkewedInfo
# was dropped outright. There is no AWS-side default that can satisfy this:
# an unset SkewedInfo reads back absent (or with empty member lists), so any
# non-empty skewed column name proves the member was delivered.
# `SkewedColumnValueLocationMaps` additionally proves the CFn free-form-object
# -> SDK Record<string,string> coercion.
assert_skewed_info() { # usage: assert_skewed_info <want skewed value> <phase label>
  local want="$1" phase="$2" table_json sd got_names got_values got_map
  # `|| return 1` on every capture (#1120): errexit is CLEARED inside `$( )`, so
  # without it a failed probe would fall through to the comparisons below and
  # report a misleading "SkewedInfo never reached AWS" instead of the real error.
  table_json=$(aws glue get-table --database-name "${SKEWED_DB_NAME}" --name "${SKEWED_TABLE_NAME}" \
    --region "${REGION}" --output json) || return 1
  sd=$(printf '%s' "${table_json}" | jq -c '.Table.StorageDescriptor // {}') || return 1
  # sort() both sides: AWS does not guarantee list order on readback.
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

# --- issue #1807: DatabaseInput.TargetDatabase / CreateTableDefaultPermissions
# `buildDatabaseInput` named only Description / LocationUri / Parameters, so a
# database declared as a RESOURCE LINK deployed as a plain empty database and
# a declared Lake Formation default-permission set never reached AWS. Both
# spell identically on the CFn and SDK sides, so nothing errored and the
# nested-key critic's KEY pass could not see it either — only its write pass
# could, which is why the fix and the `freshObjectMapper` opt-in landed
# together.
assert_resource_link() { # usage: assert_resource_link <phase label>
  local phase="$1" db_json got_db got_catalog
  # `|| return 1` on every capture (#1120): errexit is CLEARED inside `$( )`.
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
  # sort() both sides: AWS does not guarantee list order on readback.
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

# --- Assertion 11: a Table NAME containing '|' (issue #1672) ------------
# Before the fix the deploy above REFUSED this table (its `<db>|<name>` id was
# read back by the last `|`, so `Ref` would have been `table`). Now the record
# is `<db>|<name>`, and the `Ref` output must be the WHOLE name.
assert_separator_table() { # usage: assert_separator_table <want description> <phase label>
  local want="$1" phase="$2" state got_id got_ref got_desc
  # `|| return 1` on every capture (#1120): errexit is CLEARED inside `$( )`.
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

# --- Assertion 12: a Table inside a DATABASE named with '|' (issue #3892) --
# Before the fix the deploy above REFUSED this table. Its id is
# `<pipe db>|<table>`; the table name is plain, so the first-`|` reading of the
# id would be `db|<table>` and only the DatabaseName anchor yields the name.
assert_pipe_db_table() { # usage: assert_pipe_db_table <want description> <phase label>
  local want="$1" phase="$2" state got_id got_ref got_desc
  # `|| return 1` on every capture (#1120): errexit is CLEARED inside `$( )`.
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

# --- Assertion 18: a view and a schema-registry table take an update (#7871)
# Before the fix the UPDATE deploy failed on both: the view's UpdateTable had
# no `ViewUpdateAction` ("View update action must be one of: [ADD, REPLACE,
# ADD_OR_REPLACE, DROP]"), and the schema table's re-sent the registry-derived
# Columns beside SchemaReference ("Both SchemaReference and Columns are
# populated"). The update phase flips only their Description.
assert_view_and_schema_tables() { # usage: assert_view_and_schema_tables <view desc> <schema desc> <phase label>
  local want_view="$1" want_schema="$2" phase="$3" got want
  # `|| return 1` on every capture (#1120): errexit is CLEARED inside `$( )`.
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

# --- Sanity: trigger exists -------------------------------------------
if aws glue get-trigger --name "${TRIGGER_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "    OK: trigger ${TRIGGER_NAME} exists"
else
  echo "FAIL: trigger ${TRIGGER_NAME} missing" >&2
  exit 1
fi

# --- Assertion 16 baseline: the properties phase 2g removes are live (#1160)
# Each shape is compact JSON, an absent field reading `null`, so the removal
# phase's all-null expectation cannot pass on a read that returned nothing.
workflow_shape() {
  aws glue get-workflow --name "${WORKFLOW_NAME}" --region "${REGION}" --output json \
    | jq -c '.Workflow | {Description, DefaultRunProperties, MaxConcurrentRuns}'
}
trigger_shape() { # usage: trigger_shape <trigger name>
  aws glue get-trigger --name "$1" --region "${REGION}" --output json \
    | jq -c '.Trigger | {Description, EventBatchingCondition, Jobs: [.Actions[].JobName]}'
}
assert_shape() { # usage: assert_shape <label> <want> <got>
  # Key-sorted on both sides: AWS's member order is not a contract. An empty
  # read normalizes to "" and fails too.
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
# The same shape after phase 2g's removal: CloudFormation keeps all four.
CRAWLER_KEPT_SHAPE='{"Description":"cdkd crawler","TablePrefix":"cdkd_","SchemaChangePolicy":{"UpdateBehavior":"LOG","DeleteBehavior":"LOG"},"Configuration":"{\"Version\":1.0,\"CrawlerOutput\":{\"Partitions\":{\"AddOrUpdateBehavior\":\"InheritFromTable\"}}}"}'
assert_shape "Crawler (create)" "${CRAWLER_KEPT_SHAPE}" "$(crawler_shape)"

# --- Sanity: connection exists (issue #4639) ---------------------------
if aws glue get-connection --name "${CONNECTION_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "    OK: connection ${CONNECTION_NAME} exists"
else
  echo "FAIL: connection ${CONNECTION_NAME} missing" >&2
  exit 1
fi

# --- Assertion 19: drift --revert keeps a connection's authentication (#8439)
# The SDK read left out the connection's `AuthenticationConfiguration`, so a
# revert of any other drift sent `UpdateConnection` without it, and AWS
# refused it ("ConnectionInput.AuthenticationConfiguration is required.").
# Change its Description out of band; the revert must put it back, the
# authentication block intact.
echo "==> Assertion 19: drift --revert of an out-of-band Description change on the auth connection (issue #8439)"
# The revert runs over the whole stack, so drift elsewhere would fail it for
# another reason.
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

# --- Assertion 20: drift --revert of a view keeps its definition (#8457) -----
# The SDK read left out the view's `ViewDefinition`, so a revert of any other
# drift sent `UpdateTable` with the read's StorageDescriptor and no view, and
# AWS refused it ("Updating the storage descriptor of a Glue view is not
# supported."). Change the view's Description out of band (an update without
# the view and the storage descriptor keeps both); the revert must put it
# back with the view definition intact. The stack is drift-clean here:
# Assertion 19 checked it and reverted its own change.
echo "==> Assertion 20: drift --revert of an out-of-band Description change on the view (issue #8457)"
view_definition() {
  aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${VIEW_TABLE_NAME}" \
    --region "${REGION}" --output json \
    | jq -cS '.Table.ViewDefinition | {IsProtected, Definer,
        r: [.Representations[] | {Dialect, DialectVersion, ViewOriginalText, ViewExpandedText}]}'
}
VIEW_BEFORE=$(view_definition) || exit 1
if [ "$(jq -r '.r[0].ViewOriginalText // empty' <<<"${VIEW_BEFORE}")" = "" ]; then
  echo "FAIL: view ${VIEW_TABLE_NAME} reads no SPARK SQL (${VIEW_BEFORE}); the issue #8457 arm would be vacuous" >&2
  exit 1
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

# --- Phase 2: UPDATE --------------------------------------------------
# Always exercise the update path (the whole point of "update hardening") by
# inlining CDKD_TEST_UPDATE=true on THIS deploy only — matching the
# dynamodb-ondemand Phase 1.5 convention. Gating the phase on a caller-set env
# would (a) skip the update test on a plain `bash verify.sh` run and (b) make
# Phase 1's base-shape deploy synth the updated values, so the env must be
# controlled per-phase, not globally.
echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (trigger desc + job timeout + crawler scan tuning)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes || { echo "FAIL: Phase 2 deploy including Glue ClientToken removal (#8310)" >&2; exit 1; }
UPDATED_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet)"
UPDATED_CREATION="$(check_ruleset "${UPDATED_STATE}" false)" || { echo "FAIL: updated Glue ruleset (#8310)" >&2; exit 1; }
[ "${UPDATED_CREATION}" = "${CREATED_ON}" ] || { echo "FAIL: Glue ruleset replaced (#8310)" >&2; exit 1; }
echo "    OK: removed ClientToken without replacing the Cloud Control ruleset (#8310)"
NEW_TIMEOUT=$(aws glue get-job --job-name "${JOB_NAME}" --region "${REGION}" \
  --query 'Job.Timeout' --output text)
if [ "${NEW_TIMEOUT}" != "90" ]; then
  echo "FAIL: Job.Timeout after update is '${NEW_TIMEOUT}', expected 90 (update numeric coercion failed)" >&2
  exit 1
fi
echo "    OK: Job.Timeout updated to 90 (number)"

# Issue #4073: `env` changed, `team` dropped, `owner` added. Before the fix the
# Workflow kept its base set (its update dropped Tags) and the log group's
# update untagged every key and re-tagged through an ARN ending in `:*`.
assert_all_tag_sets "${UPDATED_TAGS}" 'update'

# The UPDATE path has its own CFn -> SDK rename call site (UpdateCrawler), so
# re-assert the scan tuning against the second, distinct pair.
CRAWLER_JSON=$(aws glue get-crawler --name "${CRAWLER_NAME}" --region "${REGION}" --output json)
# NOTE: scanRate carries the regression signal for THIS phase. `true` is AWS's
# own default for scanAll, so that half of the assertion would also pass if the
# update dropped the tuning entirely — only the 1.2 discriminates. (The create
# phase asserts the drop-proof pair, false/0.9, and fails first anyway.)
assert_ddb_scan_tuning "${CRAWLER_JSON}" 'true' '1.2' 'update'

# The UPDATE path shares `buildDatabaseInput` with create, but through
# UpdateDatabase — which REPLACES DatabaseInput wholesale, so a member the
# builder stopped naming is erased from a LIVE database rather than merely
# never sent. The resource link is re-asserted unchanged; the permission set
# flips to a second, distinct payload so a stale carry-forward cannot pass.
assert_resource_link 'update'
assert_default_permissions 'ALL,DROP' 'update'

# The UPDATE path is where the #1479 interaction bites: the merge's key sets
# come from the RAW template, so DECLARING SkewedInfo suppresses the live
# carry-forward — and before #1505 the builder sent nothing, so UpdateTable's
# full replace ERASED the member. The flipped value ('CA') is what discriminates:
# a carry-forward of the create-phase value would still read 'US'.
assert_skewed_info 'CA' 'update'

# The UPDATE of the separator-named table goes through `UpdateTable`, addressed
# by the id's DatabaseName-anchored decode: a bare split would read table
# '${LOWER}-sep' and fail (or update a different table).
assert_separator_table 'separator table updated' 'update' || {
  echo "FAIL: update: could not read the separator table or its state record" >&2
  exit 1
}
# The same for the table in the '|'-named database: `UpdateTable` is addressed
# by the DatabaseName-anchored decode; without the anchor the three-segment id
# is refused rather than split.
assert_pipe_db_table 'pipe db table updated' 'update' || {
  echo "FAIL: update: could not read the pipe-db table or its state record" >&2
  exit 1
}

# Assertion 18: the Description-only update of the view and the
# schema-registry table landed (the deploy above exited 0 under `set -e`).
assert_view_and_schema_tables 'view updated' 'schema table updated' 'update' || {
  echo "FAIL: update: could not read the view or schema-registry table" >&2
  exit 1
}

# --- Phase 2b: a table id carrying the separator deletes the RIGHT table (#1672)
# A table named `x|y` records `<db>|x|y`, which a bare split reads as table `x`.
# The record is injected (a resource the template does not declare, so the
# redeploy DELETEs it) beside a DECOY table `x`. The template-removal DELETE
# must remove `x|y` and leave `x` alone; before the fix it deleted the decoy and
# left `x|y` behind.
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

# --- Phase 2c: a TableInput.Name rename is a REPLACEMENT, never aimed at the decoy (#3724, #3750)
# CloudFormation replaces a Glue table on a TableInput.Name change (measured,
# #3750), and so does cdkd: the diff plans a replacement, which the stateful
# guard holds until --force-stateful-recreation. Before #3724 the in-place
# UpdateTable REWROTE the unmanaged decoy; before #3750 the provider refused
# the rename and demanded --replace. A decoy holding the new name must survive
# every step: the replacement's create-first CREATE collides with it instead.
echo "==> Phase 2c: TableInput.Name rename onto an unmanaged table"
aws glue create-table --database-name "${TABLE_DB_NAME}" --region "${REGION}" \
  --table-input "{\"Name\":\"${RENAME_TO}\",\"Description\":\"unmanaged decoy\"}"
DECOY_VERSION=$(aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_TO}" \
  --region "${REGION}" --query 'Table.VersionId' --output text)

# The rename must be refused WITHOUT the decoy being touched, the managed table
# intact and state still naming it, after each failed attempt below.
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

# Step 1: a plain deploy stops at the stateful guard, naming the replacement.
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
# Two markers: the guard's replacement wording naming TableInput, and the flag
# it asks for. The #3724 refusal ("TableInput.Name changed from") must NOT be
# what stopped it — that would mean the diff still planned an in-place update.
# `grep >/dev/null`, not `grep -q`: under pipefail an early `-q` exit can
# SIGPIPE the printf and fail a correct match.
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

# Step 2: with consent, the replacement's create-first CREATE meets the decoy,
# so nothing is created and nothing is deleted.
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
# The engine's holder proof names the decoy as another resource (#3932): the
# old table holds '${RENAME_FROM}', so --replace could not free the name, and
# the refusal must not offer it as the way out.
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

# Step 2b: --replace must be refused on the same collision, nothing deleted:
# deleting '${RENAME_FROM}' first would destroy it and collide with the decoy
# again (#3932 keeps the #3750 protection through the holder proof).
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

# Step 3: without the decoy, the consented replacement renames the table
# (create '${RENAME_TO}', then delete '${RENAME_FROM}').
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

# --- Phase 2d: a Database CatalogId move is refused (#3756) -------------
# CatalogId is not createOnly on AWS::Glue::Database, so the change diffs as an
# in-place UPDATE that would address the same-named database in ANOTHER Data
# Catalog. The placeholder 000000000000 is owned by no caller: before the fix
# the deploy failed on AWS's own rejection of that catalog; now cdkd refuses
# first, naming both catalogs. CDKD_TEST_RENAME stays set so phase 2c's rename
# is not undone.
echo "==> Phase 2d: Database CatalogId move to another Data Catalog"
# Whatever shape the record holds (a literal, or the pseudo parameter an
# environment-agnostic synth leaves), the refusal must leave it as it was.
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
# Two markers: the refusal's own wording, and the remedy it must name.
if ! printf '%s' "${CATALOG_OUT}" | grep -F "CatalogId moves the database '${PERM_DB_NAME}' from " >/dev/null \
  || ! printf '%s' "${CATALOG_OUT}" | grep -F " to Data Catalog 000000000000, and an in-place update" >/dev/null \
  || ! printf '%s' "${CATALOG_OUT}" | grep -F -- "--replace --force-stateful-recreation" >/dev/null; then
  echo "FAIL: the CatalogId deploy failed, but not with the #3756 refusal" >&2
  printf '%s\n' "${CATALOG_OUT}" >&2
  exit 1
fi
if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet | jq -c '.resources.DefaultPermissionsDatabase.properties.CatalogId')" != "${PERM_CATALOG_BEFORE}" ]; then
  echo "FAIL: state's DefaultPermissionsDatabase CatalogId changed from ${PERM_CATALOG_BEFORE} after the refusal" >&2
  exit 1
fi
assert_default_permissions 'ALL,DROP' 'catalog-refused'
echo "    OK: CatalogId move refused; '${PERM_DB_NAME}' untouched (recorded CatalogId ${PERM_CATALOG_BEFORE})"

# --- Phase 2e: a malformed DatabaseInput block is refused on a template-path update (#3740)
# CDKD_TEST_DBINPUT_MALFORMED turns the resource link's TargetDatabase into a
# string. DatabaseInput is mutable in place, so this is an UPDATE, and the
# block is template-borne: cdkd must refuse it before any Glue call. Before the
# fix the update WARNED, re-sent the previously applied block and exited 0, so
# the exit code is the discriminator; the link and its state record must be
# exactly as they were. (The warn-and-retain arm the rollback revert and
# `drift --revert` keep is unit-tested; this template carries no other change.)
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
# Two markers: the create-path refusal the message leads with, and the
# template-path clause appended to it. A failure carrying neither is some
# other error, not the refusal under test.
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

# --- Phase 2f: a Table replacement that KEEPS its address (#3932) ------
# CDKD_TEST_TOPLEVEL_NAME adds the top-level `Name` (createOnly) equal to
# TableInput.Name, so the replacement's create-first CreateTable collides with
# '${RENAME_TO}' ITSELF. Before #3932 the provider reworded that collision, the
# engine never saw one, and both deploys below failed on the provider's
# "revert the change that planned it" with no flag able to perform it.
echo "==> Phase 2f: a same-address Table replacement (top-level Name)"
table_create_time() {
  aws glue get-table --database-name "${TABLE_DB_NAME}" --name "${RENAME_TO}" \
    --region "${REGION}" --query 'Table.CreateTime' --output text
}
CREATE_TIME_BEFORE=$(table_create_time)

# Step 1: without --replace the engine names the collision and offers --replace.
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

# Step 2: with --replace the old table holds the address, so it is deleted
# first and re-created.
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

# --- Phase 2g: REMOVAL of optional Workflow / Trigger properties (#1160) ---
# The template no longer declares the Workflow's Description /
# DefaultRunProperties / MaxConcurrentRuns, nor the triggers' Description /
# EventBatchingCondition. CloudFormation clears each one (measured A/B), so
# every one must read absent afterwards, in place. Phase 2f's flags stay set so
# nothing else in the stack changes.
echo "==> Phase 2g: removal (Workflow Description / DefaultRunProperties / MaxConcurrentRuns, trigger Description / EventBatchingCondition, crawler Description / TablePrefix / SchemaChangePolicy / Configuration)"
REMOVAL_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RENAME=true CDKD_TEST_TOPLEVEL_NAME=true CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
  printf '%s\n' "${REMOVAL_OUT}"
  echo "FAIL: the removal deploy failed (output above)" >&2
  exit 1
}
printf '%s\n' "${REMOVAL_OUT}"
# Every removed property is handled (removalHandledInUpdate), so the shared
# "leaves the current AWS value in place" warning must not name any of them.
# This passes on the pre-declaration code too; the declaration itself is pinned
# by tests/unit/provisioning/glue-workflow-removal-1160.test.ts.
if printf '%s' "${REMOVAL_OUT}" | grep -F 'cdkd leaves the current AWS value in place' | grep -qE 'AWS::Glue::(Workflow|Trigger)'; then
  echo "FAIL: the removal deploy warned that a Glue Workflow / Trigger property was left in place (issue #1160)" >&2
  exit 1
fi
# The crawler's removal is named once, by the provider's own line (issue
# #1160). The needle names the removed properties; the sentinel is an
# independent substring of the same line, so a reworded warning fails loudly
# instead of reading as "not fired". The shared caller's line claims a
# CloudFormation reset, which CloudFormation does not do here, so it must not
# name the crawler.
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
# The Workflow's tags are not part of the removal: the updated set stays.
# go-to-k/cdkd#2762: CDKD_TEST_REMOVAL drops the Connection's whole Tags, so
# every key is untagged; the other three keep theirs (the retained siblings).
assert_all_tag_sets "${UPDATED_TAGS}" 'removal' '{}'
echo "    OK: removed Workflow / Trigger properties cleared in place, tags and actions kept, removed crawler properties kept and named (issue #1160)"

# --- Phase 3a: a RUNNING crawler at destroy time (go-to-k/cdkd#6752) -----
# DeleteCrawler refuses a crawler mid-run (CrawlerRunningException); the
# provider stops it, waits it out and retries. The destroy must meet that
# refusal, so the crawl has to be RUNNING when the delete reaches the crawler.
#
# The crawl must not race the destroy's speed in EITHER direction: a crawl
# started before a slow destroy ended before the delete (issue #7398), and a
# crawl started from a destroy log line was not yet RUNNING when a fast
# destroy reached the crawler about a second later (issue #7646). So the order
# is fixed by construction: the script starts the crawl and reads it RUNNING
# BEFORE it launches the destroy. The destroy can then reach the crawler no
# earlier than RUNNING, however fast it is. Should a slow destroy outlast the
# crawl, the background driver starts it again whenever it reads READY, until
# the delete's own debug line appears; then it stops, so it never restarts a
# crawl the provider has just stopped.
#
# The driver greps the RAW log: the logger colours only a line's timestamp and
# level, never the message, so the delete line matches without stripping ANSI.
# CRAWL_EVENTS holds one line per event (UTC times, comparable with the
# destroy log's): the script's `start-crawler pre-destroy` and `RUNNING
# pre-destroy`, then the driver's own: each crawler state it reads when the
# state changes (suffixed `after-delete` if the delete line was already in the
# log when the read returned), each start-crawler, and on exit one of
# `delete-reached` (with `last-read <time> <state>`: the last read before the
# delete line, the pre-destroy RUNNING read when the driver made none),
# `stopped`, `parent-gone` or `budget-exhausted`.
#
# It ends itself: the script touches the stop file (so no `aws` call is cut
# off mid-flight and orphaned), and should the script die without its cleanup
# (SIGKILL, a runner timeout killing only bash), the parent check and the
# budget keep it from re-starting the crawler forever. `$$` is the script's PID
# inside the background subshell too.
crawl_keepalive_driver() { # $1=destroy log  $2=delete line  $3=event log  $4=stop file  $5=pre-destroy RUNNING time (empty: none)  [$6=budget s]
  local log="$1" sentinel="$2" events="$3" stop="$4" pre_at="$5" budget="${6:-900}"
  local state="" last="" err="" late="" last_read="" last_read_at=""
  local deadline=$((SECONDS + budget))
  # Seeded from the script's own pre-destroy read, so a delete arriving before
  # the driver's first read returns still has a RUNNING read before it.
  if [ -n "${pre_at}" ]; then
    last="RUNNING" last_read="RUNNING" last_read_at="${pre_at}"
  fi
  until [ -s "${log}" ] && grep -qF "${sentinel}" "${log}"; do
    crawl_driver_should_end "${stop}" "${deadline}" "${events}" && return 0
    if state="$(aws glue get-crawler --name "${CRAWLER_NAME}" --region "${REGION}" \
      --query 'Crawler.State' --output text 2>&1)"; then
      # Checked AFTER the read returned: no delete line here means the state
      # was read before the destroy issued DeleteCrawler. With the line there,
      # the READY read may be the provider's own stop settling, so no restart.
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
    # Off RUNNING (STOPPING, READY, just restarted) poll fast: the restart
    # fires at the first READY and the new crawl is read RUNNING sooner, which
    # narrows, but cannot close, the window a slow destroy's delete can hit.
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

# Phase 3a's verdict, from the event log and whether the destroy log holds the
# provider's stop line. rc 0: the stop line is there, direct proof the crawl
# was running when the delete reached it. Otherwise it prints the FAIL and
# returns 1, telling a fixture timing miss (no crawl read RUNNING, or the last
# read before the delete not RUNNING) from a RUNNING crawl the destroy went
# through without stopping. Only a RUNNING read counts: a trailing
# start-crawler (a restart the delete beat to the next read) is not yet
# RUNNING on Glue's side, so a delete going through then is a timing miss.
crawl_delete_verdict() { # $1=event log  $2=stop line seen (yes|no)
  local events="$1" seen="$2" last_read="" last_at="" last_state=""
  [ "${seen}" = "yes" ] && return 0
  # Unreachable while the pre-destroy precondition stands (it always writes a
  # RUNNING line before the destroy starts): the guard that reports its removal.
  if ! grep -qE '^[0-9:]+ RUNNING( pre-destroy)?$' "${events}"; then
    echo "FAIL: issues #7398/#7646 — no read of the crawler RUNNING before the destroy reached it (see its events above): the RUNNING precondition did not hold, a fixture timing miss, not a verdict on the provider" >&2
    return 1
  fi
  last_read="$(grep -E '^last-read ' "${events}" | tail -n 1 || true)"
  last_at="$(cut -d' ' -f2 <<<"${last_read}")"
  last_state="$(cut -d' ' -f3 <<<"${last_read}")"
  # No last-read line: the driver ended before the delete line (stopped,
  # parent-gone, budget-exhausted); name how.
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

# The RUNNING precondition (#7646): start the crawl and poll until a read says
# RUNNING; print that read's UTC time and return 0, or return 1 after
# `attempts` reads without one. The destroy is launched only on rc 0.
crawl_start_until_running() { # $1=event log  [$2=attempts, 1 s apart]
  local events="$1" attempts="${2:-60}" state="" at="" err=""
  # Explicit: errexit is off inside the caller's `if !`.
  if ! err="$(aws glue start-crawler --name "${CRAWLER_NAME}" --region "${REGION}" 2>&1 >/dev/null)"; then
    printf '%s start-crawler refused pre-destroy: %s\n' "$(date -u +%H:%M:%S)" "${err}" >>"${events}"
    return 1
  fi
  printf '%s start-crawler pre-destroy\n' "$(date -u +%H:%M:%S)" >>"${events}"
  for _ in $(seq 1 "${attempts}"); do
    # A failed read (a throttle) is recorded and retried, never read as a state.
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

# The sentinel (the delete's own first debug line) is both the driver's stop
# signal and, below, the proof that the debug channel was captured, so a
# missing needle is never a quiet log.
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
# The destroy below is launched only once a read has said RUNNING, so no
# destroy speed can reach the crawler before it runs.
CRAWL_RUNNING_AT=""
if ! CRAWL_RUNNING_AT="$(crawl_start_until_running "${CRAWL_EVENTS}")"; then
  echo "FAIL: issue #7646 — crawler ${CRAWLER_NAME} was not read RUNNING after StartCrawler ($(tail -n 1 "${CRAWL_EVENTS}")), so the destroy was not launched" >&2
  exit 1
fi
echo "    OK: crawler ${CRAWLER_NAME} read RUNNING at ${CRAWL_RUNNING_AT} UTC; launching the destroy"

# --- Phase 3: destroy -------------------------------------------------
# `--verbose` is load-bearing for Phase 3a: the driver keys on the delete's
# debug line, and the stop is announced at debug level.
echo "==> Phase 3: destroy"
crawl_keepalive_driver "${DESTROY_LOG}" "${CRAWLER_DELETE_SENTINEL}" "${CRAWL_EVENTS}" "${CRAWL_STOP}" "${CRAWL_RUNNING_AT:-}" &
CRAWL_DRIVER_PID=$!
DESTROY_RC=0
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force --verbose >"${DESTROY_LOG}" 2>&1 || DESTROY_RC=$?
# Stop rather than wait it out: a driver still looping here never saw the
# delete line, which the assertions below report.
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
# The crawl was still running when the delete reached it, and the provider
# stopped it: the stop line is direct proof (crawl_delete_verdict above).
CRAWL_STOP_SEEN="no"
grep -qF "${CRAWLER_STOP_NEEDLE}" <<<"${DESTROY_PLAIN}" && CRAWL_STOP_SEEN="yes"
crawl_delete_verdict "${CRAWL_EVENTS}" "${CRAWL_STOP_SEEN}" || exit 1
# The measured margin (#7646): the delete line's time against the pre-destroy
# RUNNING read, for comparison with the crawl's RUNNING duration.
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
  "get-table --database-name ${TABLE_DB_NAME} --name ${VIEW_TABLE_NAME}" \
  "get-table --database-name ${TABLE_DB_NAME} --name ${SCHEMA_TABLE_NAME}" \
  "get-data-quality-ruleset --name ${RULESET_NAME}" \
  "get-registry --registry-id RegistryName=${REGISTRY_NAME}"; do
  # Route through gone_probe (issue #1097 pattern 2): Glue get-* not-found is
  # EntityNotFoundException, which matches the canonical signature; any other
  # probe failure (throttle, auth) hard-FAILs instead of reading as "gone".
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

# DeleteTable is async and the provider does not wait, so the table is normally
# still DELETING moments after destroy returns. Accept GONE or DELETING; only a
# live state (ACTIVE / UPDATING) means the delete never happened. Same shape as
# dynamodb-gsi-update/verify.sh. (No sleep: DeleteTable transitions the table to
# DELETING synchronously, so one check right after destroy is sufficient.)
if gone_probe aws dynamodb describe-table --table-name "${CRAWLER_TABLE_NAME}" --region "${REGION}"; then
  ddb_status="GONE"
elif ! ddb_status="$(aws dynamodb describe-table --table-name "${CRAWLER_TABLE_NAME}" --region "${REGION}" \
    --query 'Table.TableStatus' --output text 2>&1)"; then
  # TOCTOU: the table can vanish between gone_probe and this requery.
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
echo "==> glue-update-hardening test passed (numeric coercion + MAP tags + DynamoDB scan tuning + Table SkewedInfo + Database TargetDatabase/CreateTableDefaultPermissions + TableInput.Name rename refusal + Database CatalogId move refusal + DatabaseInput template-path refusal + '|'-named Table deploy/Ref/update + Table in a '|'-named Database deploy/Ref/update + Workflow/Job/log group Tags update + Workflow/Trigger property removal + unnamed Workflow (#7366) + Crawler property keep-on-removal + view/schema-registry Table update (#7871) + running-Crawler destroy + clean destroy)"
