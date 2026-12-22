#!/usr/bin/env bash

set -euo pipefail

# First-arg guard: else `assert_gone aws ...` with no description hits "command not found", which
# passes as gone.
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

# A paged `aws` read blocks forever under a non-interactive runner.
export AWS_PAGER=""

STACK="CdkdSdkToCcAutorouteExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOG_GROUP_NAME="${STACK}-log-group"
POLICY_SID="CdkdSdkToCcAutoroute"
LOGICAL_ID=""
LOCAL_DIST="${PWD}/../../../dist/cli.js"
AP_LOGICAL_ID=""
FIXTURE_TAG_VALUE="${STACK}"
CLIENT_TOKEN="cdkd-autoroute-$(date +%s)-$$"
OTHER_NAME="${CLIENT_TOKEN}-other"

record() { # usage: record <jq-expression-over-the-resource-object>
  record_of "${LOGICAL_ID}" "$1"
}

record_of() { # usage: record_of <logical-id> <jq-expression-over-the-resource-object>
  local json key
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  key=$(printf '%s' "${json}" | jq -r --arg p "$1" \
    '.resources | keys[] | select(startswith($p))' | head -1)
  [ -n "${key}" ] || { echo "FAIL: no state resource whose logical id starts with $1" >&2; exit 1; }
  printf '%s' "${json}" | jq -r --arg k "${key}" ".resources[\$k] | $2"
}

access_point_token() { # usage: access_point_token <access-point-id>
  aws efs describe-access-points --access-point-id "$1" --region "${REGION}" \
    --query 'AccessPoints[0].ClientToken' --output text
}

# Match the exact name (the API matches a prefix); use jq, as an empty `--query` prints nothing
# with rc 0.
log_group_json() {
  aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP_NAME}" \
    --region "${REGION}" --output json \
    | jq -c --arg n "${LOG_GROUP_NAME}" '[.logGroups[]? | select(.logGroupName == $n)] | .[0] // null'
}

log_group_arn() {
  local lg arn
  lg=$(log_group_json) || return 1
  arn=$(jq -r 'if . == null then "" else (.logGroupArn // ((.arn // "") | sub(":\\*$"; ""))) end' <<<"${lg}")
  [ -n "${arn}" ] || return 1
  printf '%s' "${arn}"
}

log_group_retention() {
  log_group_json | jq -r 'if . == null then "None" else (.retentionInDays // "None" | tostring) end'
}

witness_count() { # usage: witness_count <log-group-arn>
  aws logs list-tags-for-resource --resource-arn "$1" --region "${REGION}" --output json \
    | jq '(.tags // {}) | has("cdkd-integ-witness") | if . then 1 else 0 end'
}

# Read via the SDK: an older AWS CLI model silently drops log-group resource-policy parameters and
# fields.
REPO_ROOT="${PWD}/../../.."
policy_statement_count() { # usage: policy_statement_count <log-group-arn>
  ( cd "${REPO_ROOT}" && REGION="${REGION}" ARN="$1" SID="${POLICY_SID}" node --input-type=module -e "
import { CloudWatchLogsClient, DescribeResourcePoliciesCommand } from '@aws-sdk/client-cloudwatch-logs';
const client = new CloudWatchLogsClient({ region: process.env.REGION });
const policies = [];
let nextToken;
// A log group with NO resource-scoped policy may answer ResourceNotFound
// rather than an empty list. The caller has already read the log group itself
// through log_group_arn, so that answer here means 'no policy', never 'no log
// group'; every other error still fails the read.
try {
  do {
    const res = await client.send(new DescribeResourcePoliciesCommand({
      resourceArn: process.env.ARN, policyScope: 'RESOURCE', nextToken,
    }));
    policies.push(...(res.resourcePolicies ?? []));
    nextToken = res.nextToken;
  } while (nextToken);
} catch (e) {
  if (e?.name !== 'ResourceNotFoundException') throw e;
}
let count = 0;
for (const p of policies) {
  const doc = JSON.parse(p.policyDocument ?? '{}');
  const statements = Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement];
  count += statements.filter((s) => s && s.Sid === process.env.SID).length;
}
process.stdout.write(String(count));
" ) || return 1
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "${LOG_GROUP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-log-group --log-group-name "${OTHER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  local fs_id ap_id
  for fs_id in $(aws efs describe-file-systems --region "${REGION}" \
    --query "FileSystems[?Tags[?Key=='cdkd-integ-fixture' && Value=='${FIXTURE_TAG_VALUE}']].FileSystemId" \
    --output text 2>/dev/null); do
    case "${fs_id}" in
      fs-?*) ;;
      *) echo "WARN: teardown sweep refused: unexpected file system id '${fs_id}'" >&2; continue ;;
    esac
    for ap_id in $(aws efs describe-access-points --region "${REGION}" --file-system-id "${fs_id}" \
      --query 'AccessPoints[].AccessPointId' --output text 2>/dev/null); do
      aws efs delete-access-point --region "${REGION}" --access-point-id "${ap_id}" >/dev/null 2>&1
    done
    aws efs delete-file-system --region "${REGION}" --file-system-id "${fs_id}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }

echo "==> Step 0: trigger premise guard"
if ! (cd "${REPO_ROOT}" && node --input-type=module -e "
const mod = await import('./src/provisioning/property-coverage.generated.ts');
const table = Object.values(mod).find((v) => v instanceof Map);
const cov = table && table.get('AWS::Logs::LogGroup');
if (!cov || !cov.sdkUnwired || !cov.sdkUnwired.has('ResourcePolicyDocument')) process.exit(1);
if (!cov.createOnlyDrops || cov.createOnlyDrops.has('ResourcePolicyDocument')) process.exit(1);
"); then
  echo "FAIL: AWS::Logs::LogGroup.ResourcePolicyDocument is no longer a non-create-only" >&2
  echo "      SDK-unwired property -- the provider wired it (or the schema made it create-only)" >&2
  echo "      and this fixture's premise is dead. Do NOT debug the deploy: move the" >&2
  echo "      fixture to a still-SDK-unwired property that meets the conditions in" >&2
  echo "      lib/sdk-to-cc-autoroute-stack.ts." >&2
  exit 1
fi
echo "    OK: ResourcePolicyDocument is still SDK-unwired (premise holds)"
if ! (cd "${REPO_ROOT}" && node --input-type=module -e "
const mod = await import('./src/provisioning/property-coverage.generated.ts');
const table = Object.values(mod).find((v) => v instanceof Map);
const cov = table && table.get('AWS::EFS::AccessPoint');
if (!cov || !cov.createOnlyDrops || !cov.createOnlyDrops.has('ClientToken')) process.exit(1);
"); then
  echo "FAIL: AWS::EFS::AccessPoint.ClientToken is no longer a create-only SDK-unwired property --" >&2
  echo "      phases 7-10 would test nothing. Move them to another type's create-only drop." >&2
  exit 1
fi
echo "    OK: ClientToken is still a create-only SDK-unwired property (premise holds)"
echo "    OK: phases 7-10 use ClientToken ${CLIENT_TOKEN}"

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

if ! SYNTH_OUT=$(node "${LOCAL_DIST}" synth --region "${REGION}" 2>&1); then
  printf '%s\n' "${SYNTH_OUT}" >&2
  echo "FAIL: synth failed" >&2
  exit 1
fi
TEMPLATE="cdk.out/${STACK}.template.json"
# Use `[ -f ]`, not `ls | head`: under `pipefail` a missing file aborts before the message prints.
[ -f "${TEMPLATE}" ] || { echo "FAIL: no synth template at ${TEMPLATE}" >&2; exit 1; }
LOGICAL_ID=$(jq -r '.Resources | to_entries[] | select(.value.Type == "AWS::Logs::LogGroup") | .key' "${TEMPLATE}" | head -1)
[ -n "${LOGICAL_ID}" ] || { echo "FAIL: no AWS::Logs::LogGroup in ${TEMPLATE}" >&2; exit 1; }
echo "==> Resource under test: ${LOGICAL_ID}"

jq -e --arg k "${LOGICAL_ID}" '.Resources[$k].Properties.ResourcePolicyDocument' "${TEMPLATE}" >/dev/null 2>&1 && {
  echo "FAIL: the BASE phase template already carries ResourcePolicyDocument; phase 1 would not be an SDK-route deploy" >&2; exit 1; }
if ! SYNTH_OUT=$(env CDKD_TEST_PHASE=drop node "${LOCAL_DIST}" synth --region "${REGION}" 2>&1); then
  printf '%s\n' "${SYNTH_OUT}" >&2
  echo "FAIL: drop-phase synth failed" >&2
  exit 1
fi
jq -e --arg k "${LOGICAL_ID}" --arg sid "${POLICY_SID}" '[.Resources[$k].Properties.ResourcePolicyDocument.Statement[]? | select(.Sid == $sid)] | length == 1' "${TEMPLATE}" >/dev/null 2>&1 || {
  echo "FAIL: the DROP phase template does not carry the ${POLICY_SID} ResourcePolicyDocument; addPropertyOverride did not land and the arm would test nothing" >&2; exit 1; }
echo "    OK: the two phases really do differ by the SDK-unwired property"

if ! SYNTH_OUT=$(env CDKD_TEST_PHASE=allowdrop node "${LOCAL_DIST}" synth --region "${REGION}" 2>&1); then
  printf '%s\n' "${SYNTH_OUT}" >&2
  echo "FAIL: allowdrop-phase synth failed" >&2
  exit 1
fi
ALLOW_REST=$(jq -cS --arg k "${LOGICAL_ID}" '.Resources[$k] | del(.UpdateReplacePolicy)' "${TEMPLATE}")
ALLOW_URP=$(jq -r --arg k "${LOGICAL_ID}" '.Resources[$k].UpdateReplacePolicy // "ABSENT"' "${TEMPLATE}")
if ! SYNTH_OUT=$(env CDKD_TEST_PHASE=allowmeta node "${LOCAL_DIST}" synth --region "${REGION}" 2>&1); then
  printf '%s\n' "${SYNTH_OUT}" >&2
  echo "FAIL: allowmeta-phase synth failed" >&2
  exit 1
fi
META_REST=$(jq -cS --arg k "${LOGICAL_ID}" '.Resources[$k] | del(.UpdateReplacePolicy)' "${TEMPLATE}")
META_URP=$(jq -r --arg k "${LOGICAL_ID}" '.Resources[$k].UpdateReplacePolicy // "ABSENT"' "${TEMPLATE}")
[ "${ALLOW_URP}" = "ABSENT" ] && [ "${META_URP}" = "Retain" ] || {
  echo "FAIL: UpdateReplacePolicy is ${ALLOW_URP} in allowdrop and ${META_URP} in allowmeta, expected ABSENT and Retain; phase 4b would flip nothing" >&2; exit 1; }
[ "${ALLOW_REST}" = "${META_REST}" ] || {
  echo "FAIL: allowdrop and allowmeta differ in more than UpdateReplacePolicy (a property or another attribute); phase 4b would not be a policy-only flip" >&2; exit 1; }
jq -e --arg sid "${POLICY_SID}" '[.Properties.ResourcePolicyDocument.Statement[]? | select(.Sid == $sid)] | length == 1' <<<"${META_REST}" >/dev/null || {
  echo "FAIL: the allowmeta template does not carry ResourcePolicyDocument; phase 4b would not exercise the allow-listed drop" >&2; exit 1; }
echo "    OK: allowmeta differs from allowdrop by UpdateReplacePolicy alone"

if ! SYNTH_OUT=$(env CDKD_TEST_PHASE=ap CDKD_TEST_CLIENT_TOKEN="${CLIENT_TOKEN}" node "${LOCAL_DIST}" synth --region "${REGION}" 2>&1); then
  printf '%s\n' "${SYNTH_OUT}" >&2
  echo "FAIL: ap-phase synth failed" >&2
  exit 1
fi
AP_LOGICAL_ID=$(jq -r '.Resources | to_entries[] | select(.value.Type == "AWS::EFS::AccessPoint") | .key' "${TEMPLATE}" | head -1)
[ -n "${AP_LOGICAL_ID}" ] || { echo "FAIL: no AWS::EFS::AccessPoint in the ap-phase template" >&2; exit 1; }
jq -e --arg k "${AP_LOGICAL_ID}" --arg t "${CLIENT_TOKEN}" '.Resources[$k].Properties.ClientToken == $t' "${TEMPLATE}" >/dev/null || {
  echo "FAIL: the access point does not carry ClientToken ${CLIENT_TOKEN}; phases 7-10 would test nothing" >&2; exit 1; }
AP_REST=$(jq -cS --arg k "${AP_LOGICAL_ID}" '.Resources[$k] | del(.Properties.AccessPointTags)' "${TEMPLATE}")
if ! SYNTH_OUT=$(env CDKD_TEST_PHASE=aptag CDKD_TEST_CLIENT_TOKEN="${CLIENT_TOKEN}" node "${LOCAL_DIST}" synth --region "${REGION}" 2>&1); then
  printf '%s\n' "${SYNTH_OUT}" >&2
  echo "FAIL: aptag-phase synth failed" >&2
  exit 1
fi
APTAG_REST=$(jq -cS --arg k "${AP_LOGICAL_ID}" '.Resources[$k] | del(.Properties.AccessPointTags)' "${TEMPLATE}")
[ "${AP_REST}" = "${APTAG_REST}" ] || {
  echo "FAIL: ap and aptag differ in more than the access point's tags; phase 8 would not be an ordinary in-place change" >&2; exit 1; }
echo "==> #2790 resource under test: ${AP_LOGICAL_ID}"

echo "==> Phase 1: Deploy with handled properties only (SDK route expected)"
env CDKD_TEST_PHASE=base \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

P0=$(record '.physicalId')
LAYER0=$(record '.provisionedBy')
[ "${LAYER0}" = "sdk" ] || { echo "FAIL: fresh deploy recorded provisionedBy=${LAYER0}, expected sdk. The question this fixture asks is about a STILL-SDK resource, so nothing below would be about it." >&2; exit 1; }
[ "${P0}" = "${LOG_GROUP_NAME}" ] || { echo "FAIL: the recorded physical id is ${P0}, expected the log group name ${LOG_GROUP_NAME}" >&2; exit 1; }
R0=$(log_group_retention)
[ "${R0}" = "1" ] || { echo "FAIL: the base deploy did not reach AWS (RetentionInDays=${R0}, expected 1)" >&2; exit 1; }
echo "    OK: created on the SDK route (${P0})"

# The fixed name survives delete+create, so an out-of-band tag witnesses in-place update vs
# replacement.
ARN0=$(log_group_arn) || { echo "FAIL: could not read the log group ARN after phase 1" >&2; exit 1; }
aws logs tag-resource --resource-arn "${ARN0}" \
  --tags "cdkd-integ-witness=2744" --region "${REGION}" >/dev/null
WITNESS_BEFORE=$(witness_count "${ARN0}")
[ "${WITNESS_BEFORE}" = "1" ] || { echo "FAIL: identity witness not established (tags=${WITNESS_BEFORE}, expected 1)" >&2; exit 1; }
POLICY0=$(policy_statement_count "${ARN0}") || { echo "FAIL: could not read the log group's resource policies after phase 1" >&2; exit 1; }
[ "${POLICY0}" = "0" ] || { echo "FAIL: the log group already holds a ${POLICY_SID} resource policy after the base deploy (${POLICY0}); a leftover from an earlier run would make phase 2b's readback pass vacuously" >&2; exit 1; }
echo "    OK: identity witness attached (1 unmanaged tag), no resource policy yet"

echo "==> Phase 1a: refuse a Cloud Control create on the SDK record's identifier (#8310)"
if HELD_OUT=$(env CDKD_TEST_PHASE=held \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1); then
  echo "FAIL: Cloud Control took over the existing log group" >&2
  exit 1
fi
HELD_PLAIN=$(printf '%s' "${HELD_OUT}" | sed $'s/\033\[[0-9;]*m//g')
OTHER_ID=$(jq -er --arg name "${LOG_GROUP_NAME}" --arg held "${LOGICAL_ID}" '
  .Resources | to_entries[] | select(.key != $held and .value.Type == "AWS::Logs::LogGroup"
    and .value.Properties.LogGroupName == $name and .value.Properties.ResourcePolicyDocument != null) | .key
' "${TEMPLATE}") || { echo "FAIL: no second Cloud Control log group declaring the held name" >&2; exit 1; }
grep -F -- "${OTHER_ID}" <<<"${HELD_PLAIN}" | grep -F -- "${LOGICAL_ID} holds the same identifier" | grep -F "The create was not sent." >/dev/null || {
  printf '%s\n' "${HELD_PLAIN}" >&2
  echo "FAIL: expected the held-key refusal before Cloud Control was called" >&2
  exit 1
}
HELD_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
jq -e --arg holder "${LOGICAL_ID}" --arg other "${OTHER_ID}" --arg name "${LOG_GROUP_NAME}" '
  .resources | .[$holder].physicalId == $name and .[$holder].provisionedBy == "sdk" and (has($other) | not)
' <<<"${HELD_STATE}" >/dev/null || { echo "FAIL: the SDK record lost exclusive ownership" >&2; exit 1; }
HELD_WITNESS=$(witness_count "${ARN0}")
HELD_POLICY=$(policy_statement_count "${ARN0}")
[ "${HELD_WITNESS}" = "1" ] && [ "${HELD_POLICY}" = "0" ] || {
  echo "FAIL: the held log group was replaced or received the second record's policy" >&2
  exit 1
}

echo "==> Phase 1a-2: a recreate targeting a held name must keep BOTH groups (#8310)"
env CDKD_TEST_PHASE=other CDKD_TEST_OTHER_NAME="${OTHER_NAME}" \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
other_group() {
  aws logs describe-log-groups --log-group-name-prefix "${OTHER_NAME}" --region "${REGION}" --output json \
    | jq --arg n "${OTHER_NAME}" '[.logGroups[] | select(.logGroupName == $n)]'
}
OTHER_ARN=$(other_group | jq -er 'select(length == 1) | .[0].arn | sub(":\\*$"; "")')
aws logs tag-resource --resource-arn "${OTHER_ARN}" --tags "cdkd-integ-witness=8310" --region "${REGION}"
OTHER_BEFORE=$(witness_count "${OTHER_ARN}")
[ "${OTHER_BEFORE}" = 1 ] || { echo "FAIL: missing second identity witness" >&2; exit 1; }
if RECREATE_OUT=$(env CDKD_TEST_PHASE=held \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --recreate-via-cc-api "${OTHER_ID}" --force-stateful-recreation --yes 2>&1); then
  echo "FAIL: the forced recreate took a sibling's key" >&2
  exit 1
fi
grep -F "${LOGICAL_ID} holds the same identifier" <<<"${RECREATE_OUT}" | grep -F "The create was not sent." >/dev/null || {
  printf '%s\n' "${RECREATE_OUT}" >&2
  echo "FAIL: no held-key refusal before the forced recreate" >&2
  exit 1
}
HELD_AFTER=$(witness_count "${ARN0}")
OTHER_AFTER=$(witness_count "${OTHER_ARN}")
[ "${HELD_AFTER}:${OTHER_AFTER}" = 1:1 ] || { echo "FAIL: the refused recreate lost a group" >&2; exit 1; }
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e \
  --arg a "${LOGICAL_ID}" --arg b "${OTHER_ID}" --arg x "${LOG_GROUP_NAME}" --arg y "${OTHER_NAME}" '
  .resources | .[$a].physicalId == $x and .[$b].physicalId == $y and .[$b].provisionedBy == "sdk"
' >/dev/null || { echo "FAIL: the refused recreate changed SDK ownership" >&2; exit 1; }
env CDKD_TEST_PHASE=base \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
OTHER_LEFT=$(other_group | jq length)
[ "${OTHER_LEFT}" = 0 ] || { echo "FAIL: extra log group survived removal" >&2; exit 1; }

echo "==> Phase 1b: an auto-routed update that Cloud Control REFUSES names its remedies (#4904)"
if BAD_OUT=$(env CDKD_TEST_PHASE=badpolicy \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1); then
  printf '%s\n' "${BAD_OUT}" >&2
  echo "FAIL: the badpolicy deploy SUCCEEDED; Cloud Control accepted a resource policy with no Principal and no Resource, so this phase reaches no failure and asserts nothing" >&2
  exit 1
fi
printf '%s\n' "${BAD_OUT}" >&2
BAD_PLAIN=$(printf '%s' "${BAD_OUT}" | sed $'s/\033\[[0-9;]*m//g')
grep -qE "Failed to update resource ${LOGICAL_ID}" <<<"${BAD_PLAIN}" || {
  echo "FAIL: the badpolicy deploy failed, but not on the update of ${LOGICAL_ID}; the arm below would test nothing" >&2; exit 1; }
grep -qF "UPDATE failed for ${LOGICAL_ID}:" <<<"${BAD_PLAIN}" || {
  echo "FAIL: the update of ${LOGICAL_ID} did not fail inside Cloud Control; the arm below would test nothing" >&2; exit 1; }
grep -qF -- "moved the resource from its SDK provider to Cloud Control API" <<<"${BAD_PLAIN}" || {
  echo "FAIL: the update of ${LOGICAL_ID} failed without naming the move to Cloud Control" >&2; exit 1; }
grep -qF -- "--recreate-via-cc-api ${LOGICAL_ID}" <<<"${BAD_PLAIN}" || {
  echo "FAIL: the failure does not name --recreate-via-cc-api ${LOGICAL_ID}" >&2; exit 1; }
grep -qF -- "--prefer-sdk-route AWS::Logs::LogGroup:ResourcePolicyDocument" <<<"${BAD_PLAIN}" || {
  echo "FAIL: the failure does not name --prefer-sdk-route AWS::Logs::LogGroup:ResourcePolicyDocument" >&2; exit 1; }
LAYER_BAD=$(record '.provisionedBy')
[ "${LAYER_BAD}" = "sdk" ] || { echo "FAIL: a FAILED auto-routed update moved the record to provisionedBy=${LAYER_BAD}; it must stay sdk" >&2; exit 1; }
[ "$(record '.physicalId')" = "${P0}" ] || { echo "FAIL: the failed update changed the recorded physical id" >&2; exit 1; }
echo "    OK: the refused update names both remedies; record still sdk at ${P0}"

echo "==> Phase 2a: the plan ANNOUNCES the re-route"
DIFF_OUT=$(env CDKD_TEST_PHASE=drop \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 || true)
grep -q 'via CC API: ResourcePolicyDocument' <<<"${DIFF_OUT}" || {
  echo "FAIL: cdkd diff did not announce the Cloud Control auto-route for ResourcePolicyDocument. A deploy that moves a live resource between provisioning layers must be visible at plan time." >&2
  printf '%s\n' "${DIFF_OUT}" >&2
  exit 1
}
echo "    OK: plan says 'via CC API: ResourcePolicyDocument'"

echo "==> Phase 2b: THE ARM -- deploy the SDK-unwired property with NO flag"
# Do not `tee` to /dev/stderr: on Linux it can truncate the redirected run log. `if !` keeps
# output on failure.
if ! ARM_OUT=$(env CDKD_TEST_PHASE=drop \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1); then
  printf '%s\n' "${ARM_OUT}" >&2
  echo "FAIL: the arm deploy exited non-zero" >&2
  exit 1
fi
printf '%s\n' "${ARM_OUT}" >&2
ARM_PLAIN=$(printf '%s' "${ARM_OUT}" | sed $'s/\033\[[0-9;]*m//g')
# Check the per-resource verb (replacements also count as Updated); herestring, as `grep -q` pipes
# SIGPIPE.
grep -qE "${LOGICAL_ID}.*\breplaced\b" <<<"${ARM_PLAIN}" && { echo "FAIL: the deploy REPLACED the resource instead of updating it in place" >&2; exit 1; }
grep -qE "${LOGICAL_ID}.*\bupdated\b" <<<"${ARM_PLAIN}" || { echo "FAIL: the deploy did not report an update of ${LOGICAL_ID} at all; it may have been a no-op" >&2; exit 1; }
grep -qE '^[[:space:]]*Updated:[[:space:]]*1$' <<<"${ARM_PLAIN}" || { echo "FAIL: the summary does not count exactly one changed resource" >&2; exit 1; }

P1=$(record '.physicalId')
LAYER1=$(record '.provisionedBy')
[ "${LAYER1}" = "cc-api" ] || { echo "FAIL: the record did not move to Cloud Control (provisionedBy=${LAYER1}). docs/cli-deploy-safety.md's --prefer-sdk-route section claims this re-route happens with no flag." >&2; exit 1; }
[ "${P1}" = "${P0}" ] || { echo "FAIL: the auto-route changed the physical id (${P0} -> ${P1})" >&2; exit 1; }

R1=$(log_group_retention)
[ "${R1}" = "3" ] || { echo "FAIL: the deploy did not reach AWS (RetentionInDays=${R1}, expected 3); every assertion here would be vacuous" >&2; exit 1; }

ARN1=$(log_group_arn) || { echo "FAIL: the log group is GONE after the auto-route deploy; it was deleted rather than updated" >&2; exit 1; }

POLICY1=$(policy_statement_count "${ARN1}") || { echo "FAIL: could not read the log group's resource policies after phase 2b" >&2; exit 1; }
[ "${POLICY1}" = "1" ] || { echo "FAIL: ResourcePolicyDocument did NOT reach AWS (${POLICY_SID} statements=${POLICY1}, expected 1). Either docs/cli-deploy-safety.md's recreate-via-cc-api section is right and the auto-route does not apply the property to an existing SDK-created resource, or this fixture's premise (Cloud Control's LogGroup handler writes ResourcePolicyDocument on UPDATE) is false. Check the latter first." >&2; exit 1; }

WITNESS_AFTER=$(witness_count "${ARN1}")
[ "${WITNESS_AFTER}" = "1" ] || { echo "FAIL: the unmanaged tag is gone (tags=${WITNESS_AFTER}, expected 1). Either the log group was REPLACED despite keeping its name, or the Cloud Control update stripped a tag the template does not declare. Disambiguate before reading this as churn." >&2; exit 1; }
echo "    OK: record moved to cc-api, ResourcePolicyDocument reached AWS, id unchanged, unmanaged tag intact"

echo "==> Phase 3: CONTROL -- a genuine recreate MUST kill the witness"
env CDKD_TEST_PHASE=rebase \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --recreate-via-sdk-provider "${LOGICAL_ID}" --force-stateful-recreation --yes

LAYER_RE=$(record '.provisionedBy')
[ "${LAYER_RE}" = "sdk" ] || { echo "FAIL: --recreate-via-sdk-provider did not return the resource to the SDK route (provisionedBy=${LAYER_RE})" >&2; exit 1; }
ARN2=$(log_group_arn) || { echo "FAIL: the log group is gone after the recreate" >&2; exit 1; }
R_RE=$(log_group_retention)
[ "${R_RE}" = "5" ] || { echo "FAIL: the recreate did not reach AWS (RetentionInDays=${R_RE}, expected 5)" >&2; exit 1; }
WITNESS_RECREATED=$(witness_count "${ARN2}")
[ "${WITNESS_RECREATED}" = "0" ] || { echo "FAIL: the unmanaged tag SURVIVED a real destroy-and-recreate (tags=${WITNESS_RECREATED}). The witness cannot distinguish an update from a replacement, so phase 2b's in-place conclusion rests on nothing." >&2; exit 1; }
POLICY_RE=$(policy_statement_count "${ARN2}") || { echo "FAIL: could not read the log group's resource policies after phase 3" >&2; exit 1; }
[ "${POLICY_RE}" = "0" ] || { echo "FAIL: the ${POLICY_SID} resource policy SURVIVED a destroy-and-recreate of its log group (${POLICY_RE}); phase 4's absence control would read a leftover" >&2; exit 1; }
echo "    OK: the witness and the policy die on a real recreate -- the tag's survival in phase 2b is meaningful"

echo "==> Phase 4: CONTROL -- the opt-in flag really does drop the property"
env CDKD_TEST_PHASE=allowdrop \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --prefer-sdk-route "AWS::Logs::LogGroup:ResourcePolicyDocument" --yes

LAYER_ALLOW=$(record '.provisionedBy')
[ "${LAYER_ALLOW}" = "sdk" ] || { echo "FAIL: --prefer-sdk-route did not keep the resource on the SDK route (provisionedBy=${LAYER_ALLOW})" >&2; exit 1; }
R_ALLOW=$(log_group_retention)
[ "${R_ALLOW}" = "7" ] || { echo "FAIL: the control deploy did not reach AWS (RetentionInDays=${R_ALLOW}, expected 7); it proves nothing about the drop" >&2; exit 1; }
ARN_ALLOW=$(log_group_arn) || { echo "FAIL: could not read the log group ARN after phase 4" >&2; exit 1; }
P_ALLOW=$(policy_statement_count "${ARN_ALLOW}") || { echo "FAIL: could not read the log group's resource policies after phase 4" >&2; exit 1; }
[ "${P_ALLOW}" = "0" ] || { echo "FAIL: ResourcePolicyDocument reached AWS on the SDK route (${POLICY_SID} statements=${P_ALLOW}); it is not SDK-unwired for this type, so phase 2b measured nothing" >&2; exit 1; }
RECORDED_ALLOW=$(record '.properties.ResourcePolicyDocument // "ABSENT"')
[ "${RECORDED_ALLOW}" = "ABSENT" ] || { echo "FAIL: the opt-out deploy RECORDED ResourcePolicyDocument (${RECORDED_ALLOW}) even though AWS does not hold it. go-to-k/cdkd#2750: state must not claim a value AWS does not hold -- the Cloud Control re-route below diffs against this bag." >&2; exit 1; }
RECORDED_RETENTION=$(record '.properties.RetentionInDays')
awk -v t="${RECORDED_RETENTION}" 'BEGIN { exit !(t + 0 == 7) }' || { echo "FAIL: the record lost a property the SDK route DID write (RetentionInDays=${RECORDED_RETENTION}, expected 7); the #2750 narrowing must drop only the SDK-unwired keys" >&2; exit 1; }
echo "    OK: stayed on SDK, other properties applied, ResourcePolicyDocument dropped and NOT recorded"

assert_metadata_only() {
  local label="$1" plain
  plain=$(printf '%s' "$2" | sed $'s/\033\[[0-9;]*m//g')
  grep -qE "${LOGICAL_ID}.*\bupdated\b" <<<"${plain}" || {
    echo "FAIL (${label}): the deploy reported no update of ${LOGICAL_ID}; the diff did not see the UpdateReplacePolicy flip and this phase tests nothing" >&2; exit 1; }
  grep -qE "${LOGICAL_ID}.*updated \(metadata\)" <<<"${plain}" || {
    echo "FAIL (${label}): the policy-only flip reached the provider's update() (verb 'updated', not 'updated (metadata)'). go-to-k/cdkd#2809 has regressed: the no-change re-check compared the allow-listed drop on the desired side against a record that never held it." >&2; exit 1; }
}

echo "==> Phase 4b: go-to-k/cdkd#2809 -- a policy-only flip under the flag skips the provider"
if ! META_OUT=$(env CDKD_TEST_PHASE=allowmeta \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --prefer-sdk-route "AWS::Logs::LogGroup:ResourcePolicyDocument" --yes 2>&1); then
  printf '%s\n' "${META_OUT}" >&2
  echo "FAIL: the phase 4b deploy exited non-zero" >&2
  exit 1
fi
printf '%s\n' "${META_OUT}" >&2
assert_metadata_only "phase 4b" "${META_OUT}"
URP_META=$(record '.updateReplacePolicy // "ABSENT"')
[ "${URP_META}" = "Retain" ] || { echo "FAIL: the record's updateReplacePolicy is ${URP_META} after phase 4b, expected Retain; the state half of the attribute refresh did not land" >&2; exit 1; }
LAYER_META=$(record '.provisionedBy')
[ "${LAYER_META}" = "sdk" ] || { echo "FAIL: phase 4b moved the record off the SDK route (provisionedBy=${LAYER_META})" >&2; exit 1; }
RECORDED_META=$(record '.properties.ResourcePolicyDocument // "ABSENT"')
[ "${RECORDED_META}" = "ABSENT" ] || { echo "FAIL: phase 4b recorded ResourcePolicyDocument (${RECORDED_META}); the attribute refresh must leave the narrowed properties alone" >&2; exit 1; }
R_META=$(log_group_retention)
[ "${R_META}" = "7" ] || { echo "FAIL: the log group's RetentionInDays is ${R_META} after phase 4b, expected phase 4's 7" >&2; exit 1; }
echo "    OK: updated (metadata), record carries UpdateReplacePolicy Retain, AWS untouched"

echo "==> Phase 4c: the flip back is state-only too"
if ! BACK_OUT=$(env CDKD_TEST_PHASE=allowdrop \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --prefer-sdk-route "AWS::Logs::LogGroup:ResourcePolicyDocument" --yes 2>&1); then
  printf '%s\n' "${BACK_OUT}" >&2
  echo "FAIL: the phase 4c deploy exited non-zero" >&2
  exit 1
fi
printf '%s\n' "${BACK_OUT}" >&2
assert_metadata_only "phase 4c" "${BACK_OUT}"
URP_BACK=$(record '.updateReplacePolicy // "ABSENT"')
[ "${URP_BACK}" = "ABSENT" ] || { echo "FAIL: the record's updateReplacePolicy is ${URP_BACK} after the flip back, expected it cleared" >&2; exit 1; }
echo "    OK: flipped back through the attribute refresh; the record is phase 4's again"

echo "==> Phase 5: go-to-k/cdkd#2750 -- the re-route applies the property the opt-out dropped"
RECORDED_BEFORE=$(record '.properties.ResourcePolicyDocument // "ABSENT"')
[ "${RECORDED_BEFORE}" = "ABSENT" ] || { echo "FAIL: the opt-out deploy recorded ResourcePolicyDocument (${RECORDED_BEFORE}); go-to-k/cdkd#2750 has regressed on the write side and the patch below will diff it as unchanged" >&2; exit 1; }

ARN_BEFORE_AGAIN=$(log_group_arn) || { echo "FAIL: could not read the log group ARN before phase 5" >&2; exit 1; }
aws logs tag-resource --resource-arn "${ARN_BEFORE_AGAIN}" \
  --tags "cdkd-integ-witness=2750" --region "${REGION}" >/dev/null
WITNESS_REARMED=$(witness_count "${ARN_BEFORE_AGAIN}")
[ "${WITNESS_REARMED}" = "1" ] || { echo "FAIL: identity witness not re-armed for phase 5 (tags=${WITNESS_REARMED}, expected 1)" >&2; exit 1; }

env CDKD_TEST_PHASE=dropagain \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

LAYER_AGAIN=$(record '.provisionedBy')
[ "${LAYER_AGAIN}" = "cc-api" ] || { echo "FAIL: the resource did not re-route to Cloud Control (provisionedBy=${LAYER_AGAIN}); the property below can only land VIA that route, so without it the readback proves nothing about go-to-k/cdkd#2750" >&2; exit 1; }
R_AGAIN=$(log_group_retention)
[ "${R_AGAIN}" = "14" ] || { echo "FAIL: the deploy did not reach AWS (RetentionInDays=${R_AGAIN}, expected 14)" >&2; exit 1; }
ARN_AGAIN=$(log_group_arn) || { echo "FAIL: the log group is gone after phase 5" >&2; exit 1; }
P_AGAIN=$(policy_statement_count "${ARN_AGAIN}") || { echo "FAIL: could not read the log group's resource policies after phase 5" >&2; exit 1; }
[ "${P_AGAIN}" = "1" ] || { echo "FAIL: ResourcePolicyDocument did NOT reach AWS (${POLICY_SID} statements=${P_AGAIN}, expected 1). go-to-k/cdkd#2750 has regressed: the re-route fired but the Cloud Control patch still omitted the property the earlier opt-out deploy dropped." >&2; exit 1; }
WITNESS_AGAIN=$(witness_count "${ARN_AGAIN}")
[ "${WITNESS_AGAIN}" = "1" ] || { echo "FAIL: the unmanaged tag is gone (tags=${WITNESS_AGAIN}, expected 1); the re-route applied ResourcePolicyDocument by REPLACING the log group rather than updating it in place" >&2; exit 1; }
echo "    OK: re-routed to Cloud Control, the property landed, and the log group was not replaced"

echo "==> Phase 7: go-to-k/cdkd#2790 -- a create-only drop accepted with --prefer-sdk-route"
env CDKD_TEST_PHASE=ap CDKD_TEST_CLIENT_TOKEN="${CLIENT_TOKEN}" \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --prefer-sdk-route "AWS::EFS::AccessPoint:ClientToken" --yes
AP_P0=$(record_of "${AP_LOGICAL_ID}" '.physicalId')
case "${AP_P0}" in
  fsap-?*) ;;
  *) echo "FAIL: the access point record has no access point id (physicalId=${AP_P0})" >&2; exit 1 ;;
esac
FS_ID=$(aws efs describe-access-points --access-point-id "${AP_P0}" --region "${REGION}" \
  --query 'AccessPoints[0].FileSystemId' --output text)
case "${FS_ID}" in
  fs-?*) ;;
  *) echo "FAIL: could not read the access point's file system (FileSystemId=${FS_ID})" >&2; exit 1 ;;
esac
AP_LAYER0=$(record_of "${AP_LOGICAL_ID}" '.provisionedBy')
[ "${AP_LAYER0}" = "sdk" ] || { echo "FAIL: --prefer-sdk-route did not keep the access point on its SDK provider (provisionedBy=${AP_LAYER0}); the record below is not the one #2790 is about" >&2; exit 1; }
AP_REC_TOKEN=$(record_of "${AP_LOGICAL_ID}" '.properties.ClientToken // "ABSENT"')
[ "${AP_REC_TOKEN}" = "${CLIENT_TOKEN}" ] || { echo "FAIL: the record holds ClientToken=${AP_REC_TOKEN}, expected ${CLIENT_TOKEN}; a create-only drop is no longer kept in the record and phase 9 tests nothing" >&2; exit 1; }
AP_EVIDENCE=$(record_of "${AP_LOGICAL_ID}" '(.acceptedCreateOnlyDrops // []) | any(.[]?; . == "ClientToken")')
[ "${AP_EVIDENCE}" = "true" ] || { echo "FAIL: the record does not name ClientToken in acceptedCreateOnlyDrops; the SDK-route create wrote no #2790 evidence" >&2; exit 1; }
AP_P0_TOKEN=$(access_point_token "${AP_P0}")
case "${AP_P0_TOKEN}" in
  ""|None) echo "FAIL: could not read access point ${AP_P0}'s ClientToken" >&2; exit 1 ;;
esac
[ "${AP_P0_TOKEN}" != "${CLIENT_TOKEN}" ] || { echo "FAIL: the SDK-created access point already holds the template's ClientToken; the drop this fixture rests on did not happen" >&2; exit 1; }
echo "    OK: access point ${AP_P0} on the SDK route (token ${AP_P0_TOKEN}), record keeps ClientToken"

echo "==> Phase 8: NEGATIVE CONTROL -- a flag-ful redeploy over that record does not replace"
env CDKD_TEST_PHASE=aptag CDKD_TEST_CLIENT_TOKEN="${CLIENT_TOKEN}" \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --prefer-sdk-route "AWS::EFS::AccessPoint:ClientToken" --yes
AP_P1=$(record_of "${AP_LOGICAL_ID}" '.physicalId')
[ "${AP_P1}" = "${AP_P0}" ] || { echo "FAIL: the flag-ful redeploy REPLACED the access point (${AP_P0} -> ${AP_P1}); keeping the drop on both sides of the diff is what must prevent that" >&2; exit 1; }
NAME_TAG=$(aws efs describe-access-points --access-point-id "${AP_P0}" --region "${REGION}" \
  --query "AccessPoints[0].Tags[?Key=='Name'].Value | [0]" --output text)
[ "${NAME_TAG}" = "${STACK}-aptag" ] || { echo "FAIL: the tag change did not reach AWS (Name=${NAME_TAG}); the phase changed nothing and proves nothing" >&2; exit 1; }
echo "    OK: tag updated in place, access point not replaced"

echo "==> Phase 9: THE #2790 ARM -- the same template with NO flag must refuse"
if REFUSE_OUT=$(env CDKD_TEST_PHASE=aptag CDKD_TEST_CLIENT_TOKEN="${CLIENT_TOKEN}" \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1); then
  printf '%s\n' "${REFUSE_OUT}" >&2
  echo "FAIL: the flag-less deploy SUCCEEDED. go-to-k/cdkd#2790: ClientToken was never written, applying it needs a replacement, and the deploy must refuse rather than report success." >&2
  exit 1
fi
printf '%s\n' "${REFUSE_OUT}" >&2
REFUSE_PLAIN=$(printf '%s' "${REFUSE_OUT}" | sed $'s/\033\[[0-9;]*m//g')
grep -qF "${AP_LOGICAL_ID} (AWS::EFS::AccessPoint): ClientToken is create-only, and the state record holds it" <<<"${REFUSE_PLAIN}" || {
  echo "FAIL: the deploy failed, but not with the #2790 refusal; read the output above" >&2; exit 1; }
grep -qF -- "--prefer-sdk-route does not cover ClientToken" <<<"${REFUSE_PLAIN}" || {
  echo "FAIL: the refusal does not name ClientToken as the key routing the access point to Cloud Control" >&2; exit 1; }
grep -qF -- "--recreate-via-cc-api ${AP_LOGICAL_ID}" <<<"${REFUSE_PLAIN}" || {
  echo "FAIL: the refusal does not name --recreate-via-cc-api ${AP_LOGICAL_ID}, the opt-in phase 10 takes" >&2; exit 1; }
AP_P2=$(record_of "${AP_LOGICAL_ID}" '.physicalId')
[ "${AP_P2}" = "${AP_P0}" ] || { echo "FAIL: the refused deploy changed the access point's record (${AP_P0} -> ${AP_P2})" >&2; exit 1; }
AP_LAYER2=$(record_of "${AP_LOGICAL_ID}" '.provisionedBy')
[ "${AP_LAYER2}" = "sdk" ] || { echo "FAIL: the refused deploy moved the access point's record to ${AP_LAYER2}" >&2; exit 1; }
LIVE_AFTER_REFUSAL=$(aws efs describe-access-points --access-point-id "${AP_P0}" --region "${REGION}" \
  --query 'AccessPoints[0].AccessPointId' --output text)
[ "${LIVE_AFTER_REFUSAL}" = "${AP_P0}" ] || { echo "FAIL: access point ${AP_P0} is gone after the refusal (${LIVE_AFTER_REFUSAL}); the refusal must come before the delete" >&2; exit 1; }
echo "    OK: refused, naming ClientToken and the opt-in; the access point is untouched"

echo "==> Phase 10: the opt-in -- --recreate-via-cc-api applies the property"
env CDKD_TEST_PHASE=aptag CDKD_TEST_CLIENT_TOKEN="${CLIENT_TOKEN}" \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --recreate-via-cc-api "${AP_LOGICAL_ID}" --yes
AP_P3=$(record_of "${AP_LOGICAL_ID}" '.physicalId')
case "${AP_P3}" in
  fsap-?*) ;;
  *) echo "FAIL: the recreated access point's record has no access point id (physicalId=${AP_P3})" >&2; exit 1 ;;
esac
[ "${AP_P3}" != "${AP_P0}" ] || { echo "FAIL: --recreate-via-cc-api kept access point ${AP_P0}; nothing was re-created" >&2; exit 1; }
AP_LAYER3=$(record_of "${AP_LOGICAL_ID}" '.provisionedBy')
[ "${AP_LAYER3}" = "cc-api" ] || { echo "FAIL: the recreate did not land on Cloud Control (provisionedBy=${AP_LAYER3})" >&2; exit 1; }
LIVE_TOKEN=$(access_point_token "${AP_P3}")
[ "${LIVE_TOKEN}" = "${CLIENT_TOKEN}" ] || { echo "FAIL: the recreated access point holds ClientToken ${LIVE_TOKEN}, expected ${CLIENT_TOKEN}: ClientToken did not reach AWS" >&2; exit 1; }
assert_gone "the old access point ${AP_P0} survived the recreate" \
  aws efs describe-access-points --access-point-id "${AP_P0}" --region "${REGION}"
echo "    OK: re-created on Cloud Control with ClientToken ${CLIENT_TOKEN}; the old access point is gone"

echo "==> Phase 6: Destroy + gone-probe"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "access point ${AP_P3} survived destroy" \
  aws efs describe-access-points --access-point-id "${AP_P3}" --region "${REGION}"
# EFS lists a file system as `deleting` for a while after DeleteFileSystem returns.
for _ in $(seq 1 24); do
  gone_probe aws efs describe-file-systems --file-system-id "${FS_ID}" --region "${REGION}" && break
  sleep 5
done
assert_gone "file system ${FS_ID} survived destroy" \
  aws efs describe-file-systems --file-system-id "${FS_ID}" --region "${REGION}"
LG_GONE=$(log_group_json)
[ "${LG_GONE}" = "null" ] || { echo "FAIL: log group ${LOG_GROUP_NAME} survived destroy (${LG_GONE})" >&2; exit 1; }
echo "    OK: destroyed clean"

echo "PASS: sdk-to-cc-autoroute (auto-route observed on a live SDK-created resource; a never-written create-only drop refused)"
