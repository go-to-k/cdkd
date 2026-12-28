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

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdCcHandlerDefaultName"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
NAME_PREFIX="cdkdcchandlerdefaultname"
WORK_DIR=""

CLEANED_UP=0
PRE_RUN=0
names_by_prefix() { # $1 = label; stdin = one name per line
  tr '\t' '\n' | grep -v '^None$' | awk -v p="${NAME_PREFIX}" 'tolower($0) ~ "^" p "[-_]" { print }'
}
docdb_params_left() { aws docdb describe-db-cluster-parameter-groups --region "${REGION}" --query 'DBClusterParameterGroups[].DBClusterParameterGroupName' --output text 2>/dev/null | names_by_prefix; }
docdb_subs_left() { aws docdb describe-event-subscriptions --region "${REGION}" --query 'EventSubscriptionsList[].CustSubscriptionId' --output text 2>/dev/null | names_by_prefix; }
dax_params_left() { aws dax describe-parameter-groups --region "${REGION}" --query 'ParameterGroups[].ParameterGroupName' --output text 2>/dev/null | names_by_prefix; }
dax_subnets_left() { aws dax describe-subnet-groups --region "${REGION}" --query 'SubnetGroups[].SubnetGroupName' --output text 2>/dev/null | names_by_prefix; }
dms_subs_left() { aws dms describe-event-subscriptions --region "${REGION}" --query 'EventSubscriptionsList[].CustSubscriptionId' --output text 2>/dev/null | names_by_prefix; }
dms_endpoints_left() { aws dms describe-endpoints --region "${REGION}" --query 'Endpoints[].EndpointIdentifier' --output text 2>/dev/null | names_by_prefix; }
report_plans_left() { aws backup list-report-plans --region "${REGION}" --query 'ReportPlans[].ReportPlanName' --output text 2>/dev/null | names_by_prefix; }
analyzers_left() { aws accessanalyzer list-analyzers --region "${REGION}" --query 'analyzers[].name' --output text 2>/dev/null | names_by_prefix; }
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${WORK_DIR:-}" ]; then
    rm -f "${WORK_DIR:?}"/*.log
    rmdir "${WORK_DIR}" 2>/dev/null
  fi
  STATE_LEFT=0
  if [ -n "${STATE_BUCKET:-}" ]; then
    if STATE_HEAD="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
      STATE_LEFT=1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${STATE_HEAD}"; then
      STATE_LEFT=1
    fi
  fi
  if [ "${STATE_LEFT}" = "1" ] && [ -f "${LOCAL_DIST}" ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    STATE_LEFT=0
  fi
  # Shared account: delete by name only in this run's own teardown; a match before the run stops
  # it.
  LEFT_BY_NAME=""
  case "${NAME_PREFIX}" in
    cdkdcchandlerdefaultname)
      for n in $(docdb_params_left); do
        if [ "${PRE_RUN}" = "1" ]; then LEFT_BY_NAME="${LEFT_BY_NAME} ${n}"; else
          aws docdb delete-db-cluster-parameter-group --region "${REGION}" --db-cluster-parameter-group-name "${n}" >/dev/null 2>&1 || echo "WARN: could not delete ${n}" >&2; fi
      done
      for n in $(docdb_subs_left); do
        if [ "${PRE_RUN}" = "1" ]; then LEFT_BY_NAME="${LEFT_BY_NAME} ${n}"; else
          aws docdb delete-event-subscription --region "${REGION}" --subscription-name "${n}" >/dev/null 2>&1 || echo "WARN: could not delete ${n}" >&2; fi
      done
      for n in $(dax_params_left); do
        if [ "${PRE_RUN}" = "1" ]; then LEFT_BY_NAME="${LEFT_BY_NAME} ${n}"; else
          aws dax delete-parameter-group --region "${REGION}" --parameter-group-name "${n}" >/dev/null 2>&1 || echo "WARN: could not delete ${n}" >&2; fi
      done
      for n in $(dax_subnets_left); do
        if [ "${PRE_RUN}" = "1" ]; then LEFT_BY_NAME="${LEFT_BY_NAME} ${n}"; else
          aws dax delete-subnet-group --region "${REGION}" --subnet-group-name "${n}" >/dev/null 2>&1 || echo "WARN: could not delete ${n}" >&2; fi
      done
      for n in $(dms_subs_left); do
        if [ "${PRE_RUN}" = "1" ]; then LEFT_BY_NAME="${LEFT_BY_NAME} ${n}"; else
          aws dms delete-event-subscription --region "${REGION}" --subscription-name "${n}" >/dev/null 2>&1 || echo "WARN: could not delete ${n}" >&2; fi
      done
      for n in $(dms_endpoints_left); do
        if [ "${PRE_RUN}" = "1" ]; then LEFT_BY_NAME="${LEFT_BY_NAME} ${n}"; else
          arn="$(aws dms describe-endpoints --region "${REGION}" --filters "Name=endpoint-id,Values=${n}" --query 'Endpoints[0].EndpointArn' --output text 2>/dev/null)"
          aws dms delete-endpoint --region "${REGION}" --endpoint-arn "${arn}" >/dev/null 2>&1 || echo "WARN: could not delete ${n}" >&2; fi
      done
      for n in $(report_plans_left); do
        if [ "${PRE_RUN}" = "1" ]; then LEFT_BY_NAME="${LEFT_BY_NAME} ${n}"; else
          aws backup delete-report-plan --region "${REGION}" --report-plan-name "${n}" >/dev/null 2>&1 || echo "WARN: could not delete ${n}" >&2; fi
      done
      for n in $(analyzers_left); do
        if [ "${PRE_RUN}" = "1" ]; then LEFT_BY_NAME="${LEFT_BY_NAME} ${n}"; else
          aws accessanalyzer delete-analyzer --region "${REGION}" --analyzer-name "${n}" >/dev/null 2>&1 || echo "WARN: could not delete ${n}" >&2; fi
      done
      ;;
    *)
      echo "WARN: teardown sweep refused: NAME_PREFIX='${NAME_PREFIX}' is not this fixture's" >&2
      ;;
  esac
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and resources of ${STACK} may remain" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
  if [ -n "${LEFT_BY_NAME}" ]; then
    echo "FAIL: ${STACK} resources exist before this run, possibly a peer's live run:${LEFT_BY_NAME}" >&2
    exit 1
  fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
PRE_RUN=1
cleanup
WORK_DIR="$(mktemp -d)"
PRE_RUN=0
CLEANED_UP=0

read_state() { # $1 = python expression over `s` (the state fetched into STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
physical_id() { read_state "s['resources']['$1']['physicalId']"; }
assert_generated_name() { # $1 = label, $2 = name, $3 = max length
  python3 -c "import re, sys; n, p, m = sys.argv[1], sys.argv[2], int(sys.argv[3]); sys.exit(0 if n.lower().startswith(p) and re.fullmatch(r'[A-Za-z](?:[-_]?[A-Za-z0-9])*', n) and len(n) <= m else 1)" "$2" "${NAME_PREFIX}" "$3" ||
    { echo "FAIL: $1 is named '$2', not a generated ${NAME_PREFIX}... name starting with a letter, at most $3 (go-to-k/cdkd#8086)" >&2; exit 1; }
}
assert_clean_diff() { # $1 = phase label; runs under the caller's CDKD_TEST_UPDATE
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${WORK_DIR}/diff.log" 2>&1
  if ! grep -qF "No changes detected for stack ${STACK}" "${WORK_DIR}/diff.log"; then
    echo "FAIL: diff $1 is not clean. Tail:" >&2
    tail -20 "${WORK_DIR}/diff.log" >&2
    exit 1
  fi
}
docdb_params_name() { aws docdb describe-db-cluster-parameter-groups --region "${REGION}" --db-cluster-parameter-group-name "$1" --query 'DBClusterParameterGroups[0].DBClusterParameterGroupName' --output text; }
docdb_sub_field() { aws docdb describe-event-subscriptions --region "${REGION}" --subscription-name "$1" --query "EventSubscriptionsList[0].$2" --output text; }
dax_params_name() { aws dax describe-parameter-groups --region "${REGION}" --parameter-group-names "$1" --query 'ParameterGroups[0].ParameterGroupName' --output text; }
dax_subnet_field() { aws dax describe-subnet-groups --region "${REGION}" --subnet-group-names "$1" --query "SubnetGroups[0].$2" --output text; }
dms_sub_field() { aws dms describe-event-subscriptions --region "${REGION}" --subscription-name "$1" --query "EventSubscriptionsList[0].$2" --output text; }
dms_endpoint_field() { aws dms describe-endpoints --region "${REGION}" --filters "Name=endpoint-arn,Values=$1" --query "Endpoints[0].$2" --output text; }
report_plan_name() { aws backup list-report-plans --region "${REGION}" --query "ReportPlans[?ReportPlanArn=='$1'].ReportPlanName | [0]" --output text; }

echo "==> Phase 1: deploy (DocumentDB, DAX, DMS, Backup and Access Analyzer resources, none named)"
DEPLOY_RC=0
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${WORK_DIR}/deploy.log" 2>&1 || DEPLOY_RC=$?
cat "${WORK_DIR}/deploy.log"
if grep -qE 'Invalid (cluster parameter group|subscription) name|is not a valid identifier|must begin with a letter|start with a letter' "${WORK_DIR}/deploy.log"; then
  echo "FAIL: a Cloud Control create of an un-named resource was refused for a name not starting with a letter (go-to-k/cdkd#8086)" >&2
  exit 1
fi
[ "${DEPLOY_RC}" -eq 0 ] || { echo "FAIL: deploy exited ${DEPLOY_RC}" >&2; exit 1; }

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
for logical in DocDbParams1 DocDbParams2 DocDbParams3 DocDbSubscription DaxParams DaxSubnets DmsSubscription DmsEndpoint ReportPlan Analyzer; do
  route="$(read_state "s['resources']['${logical}'].get('provisionedBy', '')")"
  [ "${route}" = "cc-api" ] || { echo "FAIL: ${logical} provisionedBy '${route}', expected cc-api" >&2; exit 1; }
done
DOCDB_PARAMS=()
for n in 1 2 3; do
  id="$(physical_id "DocDbParams${n}")"
  [ "$(docdb_params_name "${id}")" = "${id}" ] || { echo "FAIL: DocDbParams${n} '${id}' not found in DocumentDB" >&2; exit 1; }
  assert_generated_name "DocDbParams${n}" "${id}" 255
  DOCDB_PARAMS+=("${id}")
done
DOCDB_SUB="$(physical_id DocDbSubscription)"
[ "$(docdb_sub_field "${DOCDB_SUB}" CustSubscriptionId)" = "${DOCDB_SUB}" ] || { echo "FAIL: DocumentDB subscription '${DOCDB_SUB}' not found" >&2; exit 1; }
assert_generated_name "the DocumentDB subscription" "${DOCDB_SUB}" 255
DAX_PARAMS="$(physical_id DaxParams)"
[ "$(dax_params_name "${DAX_PARAMS}")" = "${DAX_PARAMS}" ] || { echo "FAIL: DAX parameter group '${DAX_PARAMS}' not found" >&2; exit 1; }
assert_generated_name "the DAX parameter group" "${DAX_PARAMS}" 255
DAX_SUBNETS="$(physical_id DaxSubnets)"
[ "$(dax_subnet_field "${DAX_SUBNETS}" SubnetGroupName)" = "${DAX_SUBNETS}" ] || { echo "FAIL: DAX subnet group '${DAX_SUBNETS}' not found" >&2; exit 1; }
assert_generated_name "the DAX subnet group" "${DAX_SUBNETS}" 255
DMS_SUB="$(physical_id DmsSubscription)"
[ "$(dms_sub_field "${DMS_SUB}" CustSubscriptionId)" = "${DMS_SUB}" ] || { echo "FAIL: DMS subscription '${DMS_SUB}' not found" >&2; exit 1; }
assert_generated_name "the DMS subscription" "${DMS_SUB}" 255
DMS_ENDPOINT_ARN="$(physical_id DmsEndpoint)"
DMS_ENDPOINT="$(dms_endpoint_field "${DMS_ENDPOINT_ARN}" EndpointIdentifier)"
assert_generated_name "the DMS endpoint" "${DMS_ENDPOINT}" 255
REPORT_PLAN_ARN="$(physical_id ReportPlan)"
REPORT_PLAN="$(report_plan_name "${REPORT_PLAN_ARN}")"
assert_generated_name "the Backup report plan" "${REPORT_PLAN}" 256
case "${REPORT_PLAN}" in *-*) echo "FAIL: report plan name '${REPORT_PLAN}' holds a '-', which Backup refuses" >&2; exit 1 ;; esac
[ "$(dax_subnet_field "${DAX_SUBNETS}" Description)" = "cdkd integ 8086" ] || { echo "FAIL: DAX subnet group description" >&2; exit 1; }
[ "$(dms_endpoint_field "${DMS_ENDPOINT_ARN}" Port)" = "3306" ] || { echo "FAIL: DMS endpoint port before the update" >&2; exit 1; }
ANALYZER_ARN="$(physical_id Analyzer)"
ANALYZER="${ANALYZER_ARN##*/}"
[ "$(aws accessanalyzer get-analyzer --region "${REGION}" --analyzer-name "${ANALYZER}" --query analyzer.arn --output text)" = "${ANALYZER_ARN}" ] ||
  { echo "FAIL: analyzer '${ANALYZER_ARN}' not found" >&2; exit 1; }
assert_generated_name "the analyzer" "${ANALYZER}" 255
echo "    all ten created via cc-api under generated, letter-first names"

echo "==> Phase 2: diff (expect no changes)"
CDKD_TEST_UPDATE= assert_clean_diff "after the create"
echo "    diff reports no changes"

echo "==> Phase 3: update (DAX subnet group description, DMS endpoint port)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(dax_subnet_field "${DAX_SUBNETS}" Description)" = "cdkd integ 8086 updated" ] ||
  { echo "FAIL: DAX subnet group description after the update '$(dax_subnet_field "${DAX_SUBNETS}" Description)'" >&2; exit 1; }
[ "$(dms_endpoint_field "${DMS_ENDPOINT_ARN}" Port)" = "3307" ] || { echo "FAIL: DMS endpoint port after the update '$(dms_endpoint_field "${DMS_ENDPOINT_ARN}" Port)'" >&2; exit 1; }
[ "$(dms_endpoint_field "${DMS_ENDPOINT_ARN}" EndpointIdentifier)" = "${DMS_ENDPOINT}" ] || { echo "FAIL: DMS endpoint renamed by the update" >&2; exit 1; }
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
[ "$(physical_id DaxSubnets)" = "${DAX_SUBNETS}" ] && [ "$(physical_id DmsEndpoint)" = "${DMS_ENDPOINT_ARN}" ] ||
  { echo "FAIL: a state physical id changed across the update" >&2; exit 1; }
CDKD_TEST_UPDATE=true assert_clean_diff "after the update"
echo "    updated in place under their generated names; diff under the update mode is clean"

echo "==> Phase 4: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

for id in "${DOCDB_PARAMS[@]}"; do
  assert_gone "DocumentDB cluster parameter group ${id} still exists after destroy" \
    aws docdb describe-db-cluster-parameter-groups --region "${REGION}" --db-cluster-parameter-group-name "${id}"
done
for _ in $(seq 1 60); do
  if gone_probe aws docdb describe-event-subscriptions --region "${REGION}" --subscription-name "${DOCDB_SUB}" &&
    gone_probe aws dms describe-event-subscriptions --region "${REGION}" --subscription-name "${DMS_SUB}"; then
    break
  fi
  sleep 5
done
assert_gone "DocumentDB subscription ${DOCDB_SUB} still exists after destroy" \
  aws docdb describe-event-subscriptions --region "${REGION}" --subscription-name "${DOCDB_SUB}"
assert_gone "DMS subscription ${DMS_SUB} still exists after destroy" \
  aws dms describe-event-subscriptions --region "${REGION}" --subscription-name "${DMS_SUB}"
assert_gone "DAX parameter group ${DAX_PARAMS} still exists after destroy" \
  aws dax describe-parameter-groups --region "${REGION}" --parameter-group-names "${DAX_PARAMS}"
assert_gone "DAX subnet group ${DAX_SUBNETS} still exists after destroy" \
  aws dax describe-subnet-groups --region "${REGION}" --subnet-group-names "${DAX_SUBNETS}"
assert_gone "DMS endpoint ${DMS_ENDPOINT} still exists after destroy" \
  aws dms describe-endpoints --region "${REGION}" --filters "Name=endpoint-arn,Values=${DMS_ENDPOINT_ARN}"
assert_gone "Backup report plan ${REPORT_PLAN} still exists after destroy" \
  aws backup describe-report-plan --region "${REGION}" --report-plan-name "${REPORT_PLAN}"
assert_gone "analyzer ${ANALYZER} still exists after destroy" \
  aws accessanalyzer get-analyzer --region "${REGION}" --analyzer-name "${ANALYZER}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — un-named DocumentDB, DAX, DMS, Backup and Access Analyzer resources deployed under generated, letter-first names, updated in place, diff clean, destroy left nothing"
