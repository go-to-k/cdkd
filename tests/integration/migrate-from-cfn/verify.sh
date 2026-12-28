#!/usr/bin/env bash
# Keep the name verify.sh: the standard integ flow does not supply the TopicDisplayName parameter.

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TEST_DIR}/../../.." && pwd)"
CDKD="node ${REPO_ROOT}/dist/cli.js"
WHICH="${1:-all}"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET_NEW="cdkd-state-${ACCOUNT_ID}"
STATE_BUCKET_LEGACY="cdkd-state-${ACCOUNT_ID}-${REGION}"
if [[ -n "${STATE_BUCKET:-}" ]]; then
  if ! aws s3api head-bucket --bucket "${STATE_BUCKET}" --region us-east-1 >/dev/null 2>&1; then
    echo "ERROR: STATE_BUCKET '${STATE_BUCKET}' does not exist. Run 'cdkd bootstrap --state-bucket ${STATE_BUCKET}' first." >&2
    exit 1
  fi
elif aws s3api head-bucket --bucket "${STATE_BUCKET_NEW}" --region us-east-1 >/dev/null 2>&1; then
  STATE_BUCKET="${STATE_BUCKET_NEW}"
elif aws s3api head-bucket --bucket "${STATE_BUCKET_LEGACY}" --region us-east-1 >/dev/null 2>&1; then
  STATE_BUCKET="${STATE_BUCKET_LEGACY}"
else
  echo "ERROR: neither '${STATE_BUCKET_NEW}' nor '${STATE_BUCKET_LEGACY}' exists. Run 'cdkd bootstrap' first." >&2
  exit 1
fi

log() { printf '\n=== %s ===\n' "$*"; }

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

# Probe the exact key: deployments/ events survive destroy, so a prefix listing would not read as
# clean.
state_json_exists() {
  local stack="$1"
  if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" \
    --key "cdkd/${stack}/${REGION}/state.json" --region us-east-1; then
    return 1
  fi
  return 0
}

preflight_clean() {
  local stack="$1"
  log "[${stack}] pre-flight orphan scan"
  if state_json_exists "${stack}"; then
    echo "ERROR: cdkd state already exists for ${stack}. Run 'cdkd state orphan ${stack} --yes' first." >&2
    exit 1
  fi
  if aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}" >/dev/null 2>&1; then
    echo "ERROR: CloudFormation stack '${stack}' already exists. Delete it first." >&2
    exit 1
  fi
  # Safe only after the no-state and no-stack checks: any such log group is then a failed run's
  # leftover.
  sweep_stack_lambda_log_groups "${stack}" "${REGION}"
}

assert_state_present() {
  local stack="$1"
  if ! state_json_exists "${stack}"; then
    echo "ASSERTION FAILED: cdkd state not written for ${stack}" >&2
    exit 1
  fi
  echo "  ok: cdkd state written"
}

assert_state_absent() {
  local stack="$1"
  if state_json_exists "${stack}"; then
    echo "ASSERTION FAILED: cdkd state still present for ${stack} after destroy" >&2
    exit 1
  fi
  echo "  ok: cdkd state cleaned (deployments/ event log retained by design)"
}

assert_cfn_gone() {
  local stack="$1"
  assert_gone "CloudFormation stack ${stack} should be retired but still exists" \
    aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}"
  echo "  ok: CloudFormation stack retired"
}

assert_migrate_tmp_empty() {
  if aws s3 ls "s3://${STATE_BUCKET}/cdkd-migrate-tmp/" --region us-east-1 2>/dev/null | grep -q .; then
    echo "ASSERTION FAILED: cdkd-migrate-tmp/ has leftover objects (cleanup didn't run)" >&2
    aws s3 ls "s3://${STATE_BUCKET}/cdkd-migrate-tmp/" --recursive --region us-east-1 >&2
    exit 1
  fi
  echo "  ok: cdkd-migrate-tmp/ is empty (transient template cleaned up)"
}

# Not s3-versions.sh: its prefix guard accepts only cdkd/<stack>/<region>/, and this prefix is
# cdkd-migrate-tmp/.
s3_version_rows() {
  local prefix="$1" mode="${2:-all}" query out
  case "${mode}" in
    noncurrent) query="([Versions, DeleteMarkers][])[?IsLatest==\`false\`][].[Key,VersionId]" ;;
    # Delete markers prove cdkd's DeleteObject ran; an all-rows count also rises if a run died
    # before deleting.
    markers)    query="DeleteMarkers[].[Key,VersionId]" ;;
    *)          query="([Versions, DeleteMarkers][])[][].[Key,VersionId]" ;;
  esac
  # Captured, not piped: a pipe would hide a failed LIST, which then reads as empty.
  if ! out="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
      --prefix "${prefix}" --query "${query}" --output text --region us-east-1 2>/dev/null)"; then
    return 1
  fi
  printf '%s\n' "${out}" | awk 'NF && $0 != "None" { n++ } END { print n+0 }'
}

# Args: <stack> <markers-before> <noncurrent-before> <yes|no>. Compares deltas because rows from
# earlier runs persist.
assert_migrate_tmp_versions_purged() {
  local stack="$1" before_markers="$2" before_noncurrent="$3" expect_upload="$4"
  local after_markers after_noncurrent d_markers d_noncurrent

  if ! after_markers="$(s3_version_rows "cdkd-migrate-tmp/" markers)"; then
    echo "ASSERTION FAILED: [${stack}] could not list delete markers under cdkd-migrate-tmp/." >&2
    echo "  An unverified purge is not a verified purge - failing rather than assuming." >&2
    exit 1
  fi
  if ! after_noncurrent="$(s3_version_rows "cdkd-migrate-tmp/" noncurrent)"; then
    echo "ASSERTION FAILED: [${stack}] could not list noncurrent versions under cdkd-migrate-tmp/." >&2
    exit 1
  fi
  d_markers=$((after_markers - before_markers))
  d_noncurrent=$((after_noncurrent - before_noncurrent))

  if [ "${expect_upload}" = "no" ] && [ "${d_markers}" -ne 0 ]; then
    echo "ASSERTION FAILED: [${stack}] the migrate added ${d_markers} delete marker(s) under" >&2
    echo "  cdkd-migrate-tmp/, but this stack's template is under the 51,200-byte inline" >&2
    echo "  TemplateBody ceiling and must never reach S3 at all. Either the ceiling moved or" >&2
    echo "  the inline path regressed into an upload." >&2
    exit 1
  fi
  if [ "${expect_upload}" = "yes" ] && [ "${d_markers}" -lt 1 ]; then
    echo "ASSERTION FAILED: [${stack}] the migrate added ${d_markers} delete marker(s) under" >&2
    echo "  cdkd-migrate-tmp/, so no transient template was uploaded and deleted at all." >&2
    echo "  This stack's template is meant to exceed the 51,200-byte inline TemplateBody" >&2
    echo "  ceiling (see lib/migrate-large-stack.ts); without an upload the purge assertion" >&2
    echo "  below would be vacuous." >&2
    exit 1
  fi
  if [ "${d_noncurrent}" -ne 0 ]; then
    echo "ASSERTION FAILED: [${stack}] the migrate left ${d_noncurrent} NONCURRENT version(s)" >&2
    echo "  under cdkd-migrate-tmp/ (delete markers +${d_markers}). The transient template body is still" >&2
    echo "  readable via GetObject --version-id even though 'aws s3 ls' reports the prefix" >&2
    echo "  empty. Inspect with:" >&2
    echo "    aws s3api list-object-versions --bucket ${STATE_BUCKET} --prefix cdkd-migrate-tmp/" >&2
    exit 1
  fi
  if [ "${expect_upload}" = "yes" ]; then
    echo "  ok: transient template uploaded and delete-markered (+${d_markers}), 0 noncurrent left"
  else
    echo "  ok: no transient upload for this stack (inline TemplateBody), 0 markers and 0 noncurrent added"
  fi

}

# Run after destroy (first guaranteed noncurrent row) and count only the state.json key: lock and
# journal rows would mask it.
assert_state_history_survives() {
  local stack="$1" rows versioning
  local probe_err
  probe_err="$(mktemp)"
  if ! versioning="$(aws s3api get-bucket-versioning --bucket "${STATE_BUCKET}" \
    --region us-east-1 --query 'Status' --output text 2>"${probe_err}")"; then
    versioning="ERROR"
  fi
  # ERROR means the probe could not ask, so it must fail; only None/Suspended may skip.
  if [ "${versioning}" = "ERROR" ]; then
    echo "ASSERTION FAILED: [${stack}] could not read the versioning state of" >&2
    echo "  s3://${STATE_BUCKET}. The control below is only meaningful on a versioned" >&2
    echo "  bucket, so an unreadable answer cannot be treated as 'skip' - that would" >&2
    echo "  drop the control and still report PASS. AWS said:" >&2
    sed 's/^/    /' "${probe_err}" >&2
    rm -f "${probe_err}"
    exit 1
  fi
  rm -f "${probe_err}"
  if [ "${versioning}" != "Enabled" ]; then
    echo "  skip: s3://${STATE_BUCKET} reports versioning '${versioning}', not 'Enabled', so a" >&2
    echo "        deleted object leaves no noncurrent body to assert on. This control needs a" >&2
    echo "        versioned state bucket - the one 'cdkd bootstrap' creates." >&2
    return 0
  fi
  if ! rows="$(s3_version_rows "cdkd/${stack}/${REGION}/state.json" noncurrent)"; then
    echo "ASSERTION FAILED: [${stack}] could not list noncurrent versions of the state key." >&2
    echo "  An unverified control is not a control - failing rather than assuming." >&2
    exit 1
  fi
  if [ "${rows}" -lt 1 ]; then
    echo "ASSERTION FAILED: [${stack}] cdkd/${stack}/${REGION}/state.json has ${rows} noncurrent" >&2
    echo "  version(s) after the destroy. The destroy delete-markers the key, so the imported body" >&2
    echo "  must survive underneath it - issue #2346 sites 1-3 are held open precisely so state" >&2
    echo "  history remains recoverable. Zero here means something purged it." >&2
    echo "  Inspect with:" >&2
    echo "    aws s3api list-object-versions --bucket ${STATE_BUCKET} --prefix cdkd/${stack}/${REGION}/state.json" >&2
    exit 1
  fi
  echo "  ok: ${rows} noncurrent state.json version(s) survive the destroy, as sites 1-3 intend"
}

. "${TEST_DIR}/../cr-log-groups.sh"

TEST_DOCUMENT_PREFIX="CdkdMigrateSmall-TestDocument-"

list_test_documents() {
  local out
  out="$(aws ssm list-documents --region "${REGION}" --filters Key=Owner,Values=Self \
    --query "DocumentIdentifiers[?starts_with(Name, '${TEST_DOCUMENT_PREFIX}')].Name" \
    --output text)" || return 1
  # Unquoted on purpose: text output tab-joins names, and prints `None` for an empty page.
  printf '%s\n' ${out} | grep -E "^${TEST_DOCUMENT_PREFIX}" | LC_ALL=C sort -u || true
}

new_lines() {
  LC_ALL=C comm -13 <(printf '%s\n' "$1" | grep . || true) <(printf '%s\n' "$2" | grep . || true)
}

# Re-reads because the listing lags creates and deletes; the caller judges the last listing.
list_test_documents_settled() {
  local mode="$1" ref="$2" out extra attempt
  for attempt in 1 2 3 4 5 6; do
    out="$(list_test_documents)" || return 1
    extra="$(new_lines "${ref}" "${out}")"
    if [[ "${mode}" == has-new && -n "${extra}" ]] || [[ "${mode}" == no-new && -z "${extra}" ]]; then
      break
    fi
    [[ "${attempt}" == 6 ]] || sleep 10
  done
  printf '%s\n' "${out}"
}

TEST_DOCS_ARMED=0
TEST_DOCS_BEFORE=""
sweep_new_test_documents_on_failure() {
  local rc="$1" now name
  [[ "${rc}" != 0 && "${TEST_DOCS_ARMED}" == 1 ]] || return 0
  set +e
  now="$(list_test_documents)" || { echo "  could not list TestDocuments to sweep; check by hand" >&2; return 0; }
  for name in $(new_lines "${TEST_DOCS_BEFORE}" "${now}"); do
    aws ssm delete-document --region "${REGION}" --name "${name}" >/dev/null 2>&1 \
      && echo "  swept TestDocument ${name} left by the failed run" >&2 \
      || echo "  could not delete TestDocument ${name}; delete it by hand" >&2
  done
  return 0
}
trap 'rc=$?; sweep_new_test_documents_on_failure "${rc}"; exit "${rc}"' EXIT
trap '(exit 130); sweep_new_test_documents_on_failure 130; exit 130' INT
trap '(exit 143); sweep_new_test_documents_on_failure 143; exit 143' TERM

# Args: <before> <after-deploy> <after-import> <after-destroy>
assert_no_test_document_left() {
  local deployed replacement survivors leaked lost name
  deployed="$(new_lines "$1" "$2")"
  replacement="$(new_lines "$2" "$3")"
  survivors="$(new_lines "$1" "$4")"
  leaked="$(new_lines "$2" "$4")"
  # The deployed copy the Retain update superseded must still be in the after-destroy listing:
  # UpdateReplacePolicy: Retain keeps cdkd from deleting it.
  lost="$(new_lines "$4" "${deployed}")"
  for name in ${survivors}; do
    aws ssm delete-document --region "${REGION}" --name "${name}" >/dev/null 2>&1 \
      || echo "  could not delete Document ${name}; delete it by hand" >&2
  done
  if [[ -z "${deployed}" ]]; then
    echo "ASSERTION FAILED: no ${TEST_DOCUMENT_PREFIX}* Document appeared after 'cdk deploy'," >&2
    echo "  so the leak check below cannot see the Document this fixture creates." >&2
    exit 1
  fi
  if [[ -z "${replacement}" ]]; then
    echo "ASSERTION FAILED: the import's Retain update created no replacement Document, so" >&2
    echo "  this arm no longer exercises issue #4873. CloudFormation may have stopped" >&2
    echo "  replacing an auto-named Document on that update; re-check the premise." >&2
    exit 1
  fi
  if [[ -n "${leaked}" ]]; then
    echo "ASSERTION FAILED: the replacement Document outlived 'cdkd destroy' (issue #4873):" >&2
    printf '  %s\n' ${leaked} >&2
    echo "  cdkd state named the copy the Retain update superseded, not the one the stack held." >&2
    exit 1
  fi
  if [[ -n "${lost}" ]]; then
    echo "ASSERTION FAILED: the Document 'cdk deploy' created was deleted, although the" >&2
    echo "  retirement's UpdateReplacePolicy: Retain should keep a superseded copy:" >&2
    printf '  %s\n' ${lost} >&2
    exit 1
  fi
  echo "  ok: the replacement Document was managed and destroyed; $(printf '%s\n' "${survivors}" | grep -c . || true) retained copy(ies) swept"
}

assert_appconfig_environment_migrated() {
  local stack="$1" cfn_id="$2" recorded env_lid app_id report rc
  log "[${stack}] AppConfig Environment id (issue #6848)"
  recorded="$(AWS_REGION="${REGION}" ${CDKD} state show "${stack}" --state-bucket "${STATE_BUCKET}" --json \
    | jq -r '[.state.resources | to_entries[] | select(.value.resourceType == "AWS::AppConfig::Environment")] | map(.value.physicalId) | join(",")')"
  app_id="$(AWS_REGION="${REGION}" ${CDKD} state show "${stack}" --state-bucket "${STATE_BUCKET}" --json \
    | jq -r '[.state.resources | to_entries[] | select(.value.resourceType == "AWS::AppConfig::Application")] | map(.value.physicalId) | join(",")')"
  if [[ -z "${app_id}" || "${app_id}" == *","* || "${recorded}" != "${app_id}|${cfn_id}" ]]; then
    echo "ASSERTION FAILED: [${stack}] recorded AppConfig Environment id is '${recorded}'," >&2
    echo "  expected '${app_id}|${cfn_id}' (<ApplicationId>|<CloudFormation EnvironmentId>)" >&2
    exit 1
  fi
  echo "  ok: recorded ${recorded}"
  env_lid="$(AWS_REGION="${REGION}" ${CDKD} state show "${stack}" --state-bucket "${STATE_BUCKET}" --json \
    | jq -r '[.state.resources | to_entries[] | select(.value.resourceType == "AWS::AppConfig::Environment") | .key] | .[0]')"
  local drift_err
  drift_err="$(mktemp)"
  set +e
  report="$(AWS_REGION="${REGION}" ${CDKD} drift "${stack}" --state-bucket "${STATE_BUCKET}" --json 2>"${drift_err}")"
  rc=$?
  set -e
  if [[ "${rc}" -ge 2 ]]; then
    echo "ASSERTION FAILED: [${stack}] cdkd drift exited ${rc} (command error, not a drift verdict):" >&2
    tail -n 20 "${drift_err}" >&2
    rm -f "${drift_err}"
    exit 1
  fi
  rm -f "${drift_err}"
  if ! jq -e --arg id "${env_lid}" --arg stack "${stack}" \
    '[.[] | select(.stack == $stack)] | length == 1 and ([.[0].clean[].logicalId] | index($id) != null)' \
    <<<"${report}" >/dev/null; then
    echo "ASSERTION FAILED: [${stack}] cdkd drift does not list the AppConfig Environment ${env_lid} as clean (drifted, deleted, not compared, or no report):" >&2
    echo "${report}" >&2
    exit 1
  fi
  echo "  ok: cdkd drift lists ${env_lid} as clean"
}

cfn_physical_id() { # usage: cfn_physical_id <stack> <type>
  aws cloudformation describe-stack-resources --stack-name "$1" --region "${REGION}" \
    --query "StackResources[?ResourceType=='$2'].PhysicalResourceId | [0]" --output text
}

assert_cfn_id_forms_migrated() {
  local stack="$1" state
  log "[${stack}] resources whose CloudFormation id is not their lookup id"
  state="$(AWS_REGION="${REGION}" ${CDKD} state show "${stack}" --state-bucket "${STATE_BUCKET}" --json)"
  recorded_id() {
    jq -r --arg t "$1" '[.state.resources[] | select(.resourceType == $t) | .physicalId] | join(",")' <<<"${state}"
  }
  RULE_ARN="$(recorded_id AWS::Events::Rule)"
  POLICY_ID="$(recorded_id AWS::ApplicationAutoScaling::ScalingPolicy)"
  CONSUMER_ARN="$(recorded_id AWS::Kinesis::StreamConsumer)"
  MIGRATED_BUS="$(recorded_id AWS::Events::EventBus)"
  MIGRATED_REPOS="$(jq -r '.state.resources[] | select(.resourceType == "AWS::CodeCommit::Repository") | .physicalId' <<<"${state}")"
  if [[ "${CFN_RULE_ID}" != *"|"* || "${CFN_POLICY_ID}" != arn:* || "${CFN_CONSUMER_ID}" != arn:* ||
    "${RULE_ARN}" != arn:*":rule/${CFN_RULE_ID/|//}" ||
    "${POLICY_ID}" != "${CFN_POLICY_ID}|dynamodb:table:ReadCapacityUnits" ||
    "${CONSUMER_ARN}" != "${CFN_CONSUMER_ID}" ]]; then
    echo "ASSERTION FAILED: [${stack}] unexpected recorded ids: rule '${RULE_ARN}'," >&2
    echo "  scaling policy '${POLICY_ID}', stream consumer '${CONSUMER_ARN}'" >&2
    echo "  CloudFormation had: '${CFN_RULE_ID}', '${CFN_POLICY_ID}', '${CFN_CONSUMER_ID}'" >&2
    exit 1
  fi
  aws events describe-rule --region "${REGION}" --name "${RULE_ARN##*/}" \
    --event-bus-name "${MIGRATED_BUS##*/}" >/dev/null
  aws kinesis describe-stream-consumer --region "${REGION}" --consumer-arn "${CONSUMER_ARN}" >/dev/null
  local repo id ids=""
  for repo in ${MIGRATED_REPOS}; do
    id="$(aws codecommit get-repository --region "${REGION}" --repository-name "${repo}" \
      --query repositoryMetadata.repositoryId --output text)" || return 1
    ids="${ids}${id}"$'\n'
  done
  ids="$(sed '/^$/d' <<<"${ids}" | sort)"
  if [[ "$(grep -cE '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' <<<"${CFN_REPO_IDS}")" != 2 ||
    "${ids}" != "${CFN_REPO_IDS}" ]]; then
    echo "ASSERTION FAILED: [${stack}] recorded repositories '${MIGRATED_REPOS}' have ids '${ids}'," >&2
    echo "  CloudFormation had: '${CFN_REPO_IDS}'" >&2
    exit 1
  fi
  echo "  ok: the rule, the scaling policy, the stream consumer and the repositories are recorded"
}

assert_cfn_id_forms_gone() {
  assert_gone "rule ${RULE_ARN} outlived the destroy" \
    aws events describe-rule --region "${REGION}" --name "${RULE_ARN##*/}" \
    --event-bus-name "${MIGRATED_BUS##*/}"
  assert_gone "stream consumer ${CONSUMER_ARN} outlived the destroy" \
    aws kinesis describe-stream-consumer --region "${REGION}" --consumer-arn "${CONSUMER_ARN}"
  local repo
  for repo in ${MIGRATED_REPOS}; do
    assert_gone "repository ${repo} outlived the destroy" \
      aws codecommit get-repository --region "${REGION}" --repository-name "${repo}"
  done
  local left arn="${POLICY_ID%|*}"
  left="$(aws application-autoscaling describe-scaling-policies --region "${REGION}" \
    --service-namespace dynamodb \
    --query "length(ScalingPolicies[?PolicyARN=='${arn}'])" --output json)" || return 1
  if [[ "${left}" != 0 ]]; then
    echo "FAIL: scaling policy ${arn} outlived the destroy (count: ${left})" >&2
    exit 1
  fi
  echo "  ok: the rule, the scaling policy, the stream consumer and the repositories are deleted"
}

GET_ATT_STACK="CdkdMigrateGetAtt"

cfn_resource_id() { # usage: cfn_resource_id <stack> <logical id>
  aws cloudformation describe-stack-resource --stack-name "$1" --logical-resource-id "$2" \
    --region "${REGION}" --query StackResourceDetail.PhysicalResourceId --output text
}

capture_get_att_ids() {
  local stack="$1" env_id
  GA_APP="$(cfn_resource_id "${stack}" Application)"
  env_id="$(cfn_resource_id "${stack}" Environment)"
  GA_QUEUE="$(cfn_resource_id "${stack}" Queue)"
  GA_ACL="$(cfn_resource_id "${stack}" Acl)"
  GA_GATEWAY="$(cfn_resource_id "${stack}" Gateway)"
  GA_ROUTE_TABLE="$(cfn_resource_id "${stack}" RouteTable)"
  GA_PROPAGATION="$(cfn_resource_id "${stack}" Propagation)"
  GA_VPC="$(cfn_resource_id "${stack}" Vpc)"
  GA_ZONE="$(cfn_resource_id "${stack}" Zone)"
  GA_RECORD="$(cfn_resource_id "${stack}" Record)"
  GA_ENV="${env_id}"
  GA_TOTAL="$(aws cloudformation describe-stack-resources --stack-name "${stack}" \
    --region "${REGION}" --output json \
    | jq '[.StackResources[] | select(.ResourceType != "AWS::CDK::Metadata")] | length')"
}

assert_get_att_children_migrated() {
  local stack="$1" state id want got
  log "[${stack}] children whose parent is named by Fn::GetAtt (issue #9564)"
  state="$(AWS_REGION="${REGION}" ${CDKD} state show "${stack}" --state-bucket "${STATE_BUCKET}" --json)"
  got="$(jq '[.state.resources[] | select(.resourceType != "AWS::CDK::Metadata")] | length' <<<"${state}")"
  if [[ "${got}" != "${GA_TOTAL}" ]]; then
    echo "ASSERTION FAILED: [${stack}] ${got} of ${GA_TOTAL} resources were imported" >&2
    exit 1
  fi
  while read -r id want; do
    got="$(jq -r --arg id "${id}" '.state.resources[$id].physicalId // "missing"' <<<"${state}")"
    if [[ "${got}" != "${want}" ]]; then
      echo "ASSERTION FAILED: [${stack}] ${id} is recorded as '${got}', expected '${want}'" >&2
      exit 1
    fi
  done <<IDS
Environment ${GA_APP}|${GA_ENV}
QueuePolicy ${GA_QUEUE}
AclEntry ${GA_ACL}|100|true
Propagation ${GA_PROPAGATION}
IDS
  got="$(jq -r '.state.resources.Record.physicalId // "missing"' <<<"${state}")"
  if [[ "${got}" != "${GA_ZONE}|${GA_RECORD}"*"|A" ]]; then
    echo "ASSERTION FAILED: [${stack}] Record is recorded as '${got}', expected zone ${GA_ZONE}" >&2
    exit 1
  fi
  echo "  ok: all ${GA_TOTAL} resources are recorded, the children by their parents' ids"
  if ! AWS_REGION="${REGION}" ${CDKD} diff "${stack}" --state-bucket "${STATE_BUCKET}" --fail; then
    echo "ASSERTION FAILED: [${stack}] cdkd diff is not clean after the migration" >&2
    exit 1
  fi
  echo "  ok: cdkd diff is clean"
}

assert_get_att_children_gone() {
  local state
  assert_gone "AppConfig environment ${GA_ENV} outlived the destroy" \
    aws appconfig get-environment --region "${REGION}" --application-id "${GA_APP}" --environment-id "${GA_ENV}"
  assert_gone "AppConfig application ${GA_APP} outlived the destroy" \
    aws appconfig get-application --region "${REGION}" --application-id "${GA_APP}"
  assert_gone "queue ${GA_QUEUE} (and its policy) outlived the destroy" \
    aws sqs get-queue-attributes --region "${REGION}" --queue-url "${GA_QUEUE}" --attribute-names Policy
  assert_gone "network ACL ${GA_ACL} (and its entry) outlived the destroy" \
    aws ec2 describe-network-acls --region "${REGION}" --network-acl-ids "${GA_ACL}"
  assert_gone "route table ${GA_ROUTE_TABLE} (and its propagation) outlived the destroy" \
    aws ec2 describe-route-tables --region "${REGION}" --route-table-ids "${GA_ROUTE_TABLE}"
  assert_gone "VPC ${GA_VPC} outlived the destroy" \
    aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${GA_VPC}"
  assert_gone "hosted zone ${GA_ZONE} (and its record) outlived the destroy" \
    aws route53 get-hosted-zone --id "${GA_ZONE}"
  # EC2 keeps listing a deleted gateway for a while, in the state `deleted`.
  state="$(aws ec2 describe-vpn-gateways --region "${REGION}" \
    --filters "Name=vpn-gateway-id,Values=${GA_GATEWAY}" \
    --query 'VpnGateways[0].State' --output text)" || return 1
  if [[ "${state}" != deleted && "${state}" != None ]]; then
    echo "FAIL: VPN gateway ${GA_GATEWAY} outlived the destroy (state: ${state})" >&2
    exit 1
  fi
  echo "  ok: the children named by Fn::GetAtt and their parents are deleted"
}

run_one() {
  local stack="$1"
  preflight_clean "${stack}"

  local docs_before="" docs_after_deploy="" docs_after_import="" docs_after_destroy=""
  if [[ "${stack}" == "CdkdMigrateSmall" ]]; then
    if ! docs_before="$(list_test_documents)"; then
      echo "ASSERTION FAILED: [${stack}] could not list SSM Documents before the deploy." >&2
      exit 1
    fi
    TEST_DOCS_BEFORE="${docs_before}"
    TEST_DOCS_ARMED=1
  fi

  log "[${stack}] cdk deploy (real CloudFormation)"
  # TopicDisplayName has no default, so it must be supplied.
  local -a deploy_params=()
  if [[ "${stack}" == "CdkdMigrateSmall" ]]; then
    deploy_params=(--parameters "TopicDisplayName=cdkd-integ-${stack}")
  fi
  AWS_REGION="${REGION}" npx cdk deploy "${stack}" --require-approval never \
    "${deploy_params[@]+"${deploy_params[@]}"}"
  if [[ "${stack}" == "CdkdMigrateSmall" ]]; then
    if ! docs_after_deploy="$(list_test_documents)"; then
      echo "ASSERTION FAILED: [${stack}] could not list SSM Documents after the deploy." >&2
      exit 1
    fi
  fi

  if ! MIGRATE_TMP_MARKERS_BEFORE="$(s3_version_rows "cdkd-migrate-tmp/" markers)"; then
    echo "ASSERTION FAILED: [${stack}] could not baseline cdkd-migrate-tmp/ before the migrate." >&2
    exit 1
  fi
  if ! MIGRATE_TMP_NONCURRENT_BEFORE="$(s3_version_rows "cdkd-migrate-tmp/" noncurrent)"; then
    echo "ASSERTION FAILED: [${stack}] could not baseline noncurrent rows under cdkd-migrate-tmp/." >&2
    exit 1
  fi

  local appconfig_env_cfn_id=""
  if [[ "${stack}" == "CdkdMigrateSmall" ]]; then
    appconfig_env_cfn_id="$(aws cloudformation describe-stack-resources --stack-name "${stack}" \
      --region "${REGION}" \
      --query "StackResources[?ResourceType=='AWS::AppConfig::Environment'].PhysicalResourceId | [0]" \
      --output text)" || return 1
    if [[ -z "${appconfig_env_cfn_id}" || "${appconfig_env_cfn_id}" == "None" || "${appconfig_env_cfn_id}" == *"|"* ]]; then
      echo "ASSERTION FAILED: [${stack}] expected a bare EnvironmentId from CloudFormation, got '${appconfig_env_cfn_id}'" >&2
      exit 1
    fi
    echo "  CloudFormation PhysicalResourceId of the AppConfig Environment: ${appconfig_env_cfn_id}"
  fi

  if [[ "${stack}" == "CdkdMigrateSmall" ]]; then
    CFN_RULE_ID="$(cfn_physical_id "${stack}" AWS::Events::Rule)"
    CFN_POLICY_ID="$(cfn_physical_id "${stack}" AWS::ApplicationAutoScaling::ScalingPolicy)"
    CFN_CONSUMER_ID="$(cfn_physical_id "${stack}" AWS::Kinesis::StreamConsumer)"
    CFN_REPO_IDS="$(aws cloudformation describe-stack-resources --stack-name "${stack}" --region "${REGION}" \
      --query "StackResources[?ResourceType=='AWS::CodeCommit::Repository'].PhysicalResourceId" \
      --output text | tr '\t' '\n' | sort)" || return 1
  fi

  if [[ "${stack}" == "${GET_ATT_STACK}" ]]; then
    capture_get_att_ids "${stack}"
  fi

  log "[${stack}] cdkd import --migrate-from-cloudformation"
  AWS_REGION="${REGION}" ${CDKD} import "${stack}" --state-bucket "${STATE_BUCKET}" --migrate-from-cloudformation --yes
  if [[ "${stack}" == "CdkdMigrateSmall" ]]; then
    if ! docs_after_import="$(list_test_documents_settled has-new "${docs_after_deploy}")"; then
      echo "ASSERTION FAILED: [${stack}] could not list SSM Documents after the import." >&2
      exit 1
    fi
  fi

  log "[${stack}] post-migrate assertions"
  assert_state_present "${stack}"
  assert_cfn_gone "${stack}"
  assert_migrate_tmp_empty
  if [[ "${stack}" == "CdkdMigrateLarge" ]]; then
    assert_migrate_tmp_versions_purged "${stack}" \
      "${MIGRATE_TMP_MARKERS_BEFORE}" "${MIGRATE_TMP_NONCURRENT_BEFORE}" yes
  else
    assert_migrate_tmp_versions_purged "${stack}" \
      "${MIGRATE_TMP_MARKERS_BEFORE}" "${MIGRATE_TMP_NONCURRENT_BEFORE}" no
  fi

  if [[ "${stack}" == "CdkdMigrateSmall" ]]; then
    log "[${stack}] cdkd diff (PR #331 regression guard for AWS::ECR::Repository.Arn)"
    diff_output=$(AWS_REGION="${REGION}" ${CDKD} diff "${stack}" --state-bucket "${STATE_BUCKET}" 2>&1 || true)
    echo "${diff_output}"
    if grep -q "Unknown attribute Arn for resource type AWS::ECR::Repository" <<<"${diff_output}"; then
      echo "ASSERTION FAILED: PR #331 regression — ECR Repository.Arn handler missing from intrinsic resolver" >&2
      exit 1
    fi
    if grep -q "Fn::Select: index .* out of bounds (array length: 1)" <<<"${diff_output}"; then
      echo "ASSERTION FAILED: PR #331 regression — Fn::Select OOB on ECR ARN parse" >&2
      exit 1
    fi
    echo "  ok: no ECR Arn fallback / Fn::Select OOB warnings in cdkd diff"
  fi

  if [[ "${stack}" == "CdkdMigrateSmall" ]]; then
    assert_appconfig_environment_migrated "${stack}" "${appconfig_env_cfn_id}"
    assert_cfn_id_forms_migrated "${stack}"
  fi

  if [[ "${stack}" == "${GET_ATT_STACK}" ]]; then
    assert_get_att_children_migrated "${stack}"
  fi

  log "[${stack}] cdkd destroy"
  AWS_REGION="${REGION}" ${CDKD} destroy "${stack}" --state-bucket "${STATE_BUCKET}" --force

  # Nothing owns the custom resource's Lambda log group; sweep BEFORE the assertions, or a failure
  # skips it.
  sweep_stack_lambda_log_groups "${stack}" "${REGION}"

  log "[${stack}] post-destroy assertions"
  assert_state_absent "${stack}"
  assert_state_history_survives "${stack}"
  if [[ "${stack}" == "${GET_ATT_STACK}" ]]; then
    assert_get_att_children_gone
  fi
  if [[ "${stack}" == "CdkdMigrateSmall" ]]; then
    assert_cfn_id_forms_gone
    if ! docs_after_destroy="$(list_test_documents_settled no-new "${docs_after_deploy}")"; then
      echo "ASSERTION FAILED: [${stack}] could not list SSM Documents after the destroy." >&2
      exit 1
    fi
    assert_no_test_document_left "${docs_before}" "${docs_after_deploy}" \
      "${docs_after_import}" "${docs_after_destroy}"
  fi
}

log "build cdkd"
(cd "${REPO_ROOT}" && vp run build >/dev/null)

if [[ ! -x "${TEST_DIR}/node_modules/.bin/cdk" ]]; then
  log "install integ deps"
  (cd "${TEST_DIR}" && vp install --silent)
fi
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"

case "${WHICH}" in
  small) run_one CdkdMigrateSmall ;;
  large) run_one CdkdMigrateLarge ;;
  getatt) run_one "${GET_ATT_STACK}" ;;
  all)
    run_one CdkdMigrateSmall
    run_one CdkdMigrateLarge
    run_one "${GET_ATT_STACK}"
    ;;
  *)
    echo "Usage: $0 [small|large|getatt|all]" >&2
    exit 2
    ;;
esac

log "ALL CHECKS PASSED"
