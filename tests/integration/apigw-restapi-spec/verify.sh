#!/usr/bin/env bash
# verify.sh -- cdkd AWS::ApiGateway::RestApi SDK provider integ (go-to-k/cdkd#6139).
# Phase 1 creates three REST APIs on the SDK path: an inline OpenAPI Body with
# no Name (ImportRestApi names it from the title), a BodyS3Location asset
# (REGIONAL), and a plain RestApi. Phase 2 checks the CloudFormation update
# semantics measured by a CFn A/B: an overwrite put deletes a dropped path, a
# rename keeps the id, a removed BinaryMediaTypes is cleared, a removed
# Description is kept, and the endpoint type switches in place. Phase 3
# (go-to-k/cdkd#6638) renames the plain API's /items OUT OF BAND and asserts
# `cdkd drift --revert -y` exits 2 refusing to replace the Resource.
# Phase 2e calls rollback. Use a dedicated state bucket for this fixture.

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

cd "$(dirname "$0")"
. ../s3-versions.sh
. ../revert-identity.sh

STACK="CdkdApigwRestApiSpec"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
INLINE_NAME="${STACK}-inline"
ASSET_NAME="${STACK}-asset"
PLAIN_NAME="${STACK}-plain"
PLAIN_RENAMED="${STACK}-plain-renamed"
POLICY_KEPT_NAME="${STACK}-policykept"
CLONE_NAME="${STACK}-clone"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
REVERT_WORK=""

api_ids_named() { # every id of an API with this name (names are not unique)
  aws apigateway get-rest-apis --region "${REGION}" --limit 500 \
    --query "items[?name=='$1'].id" --output text 2>/dev/null
}
one_api_id() {
  local id; id="$(aws apigateway get-rest-apis --region "${REGION}" --limit 500 \
    --query "items[?name=='$1'].id | [0]" --output text)"
  if [ -z "${id}" ] || [ "${id}" = "None" ]; then
    echo "FAIL: no REST API named '$1'" >&2; exit 1
  fi
  printf '%s' "${id}"
}
paths_of() { aws apigateway get-resources --rest-api-id "$1" --region "${REGION}" --query 'items[].path' --output text | tr '\t' '\n' | sort | tr '\n' ' '; }
api_field() { # api_field <id> <js expression over j>
  aws apigateway get-rest-api --rest-api-id "$1" --region "${REGION}" --output json \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=('"$2"');process.stdout.write(v===undefined||v===null?"":String(v))})'
}
expect_eq() { # expect_eq <description> <actual> <expected>
  if [ "$2" != "$3" ]; then echo "FAIL: $1: expected '$3', got '$2'" >&2; exit 1; fi
  echo "    OK: $1 = '$3'"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local n id
  if [ -n "${REVERT_WORK:-}" ]; then
    rm -f "${REVERT_WORK}"/revert-ids-* "${REVERT_WORK}"/revert-*.log
    rmdir "${REVERT_WORK}" 2>/dev/null
  fi
  for n in "${INLINE_NAME}" "${ASSET_NAME}" "${CLONE_NAME}" "${PLAIN_NAME}" "${PLAIN_RENAMED}" "${POLICY_KEPT_NAME}"; do
    for id in $(api_ids_named "${n}"); do
      # DeleteRestApi allows one call per 30 s per account.
      aws apigateway delete-rest-api --rest-api-id "${id}" --region "${REGION}" >/dev/null 2>&1 \
        || { sleep 31; aws apigateway delete-rest-api --rest-api-id "${id}" --region "${REGION}" >/dev/null 2>&1; }
    done
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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

echo "==> Phase 1: deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

# Every RestApi took the SDK path, not Cloud Control.
PROVISIONED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).resources;process.stdout.write(Object.values(r).filter(x=>x.resourceType==="AWS::ApiGateway::RestApi").map(x=>x.provisionedBy??"sdk").sort().join(","))})')"
expect_eq "RestApi provisionedBy" "${PROVISIONED}" "sdk,sdk,sdk,sdk,sdk"

INLINE_ID="$(one_api_id "${INLINE_NAME}")"
ASSET_ID="$(one_api_id "${ASSET_NAME}")"
PLAIN_ID="$(one_api_id "${PLAIN_NAME}")"
expect_eq "inline Body paths" "$(paths_of "${INLINE_ID}")" "/ /a /b "
expect_eq "issue #7869 baseline: inline definition binary media type" "$(api_field "${INLINE_ID}" '(j.binaryMediaTypes||[]).join(",")')" "image/jpeg"
expect_eq "BodyS3Location paths" "$(paths_of "${ASSET_ID}")" "/ /x "
expect_eq "BodyS3Location endpoint type" "$(api_field "${ASSET_ID}" 'j.endpointConfiguration.types.join(",")')" "REGIONAL"
expect_eq "plain description" "$(api_field "${PLAIN_ID}" 'j.description')" "kept-on-removal"
expect_eq "plain binaryMediaTypes" "$(api_field "${PLAIN_ID}" '(j.binaryMediaTypes||[]).join(",")')" "image/gif"
POLICY_KEPT_ID="$(one_api_id "${POLICY_KEPT_NAME}")"
CLONE_ID="$(one_api_id "${CLONE_NAME}")"
expect_eq "plain resources" "$(paths_of "${PLAIN_ID}")" "/ /items "
# The root GET is a Method on the RootResourceId attribute the create recorded.
PLAIN_ROOT="$(aws apigateway get-resources --rest-api-id "${PLAIN_ID}" --region "${REGION}" --query "items[?path=='/'].id | [0]" --output text)"
expect_eq "plain root GET (RootResourceId resolved)" "$(aws apigateway get-method --rest-api-id "${PLAIN_ID}" --resource-id "${PLAIN_ROOT}" --http-method GET --region "${REGION}" --query httpMethod --output text)" "GET"
expect_eq "plain tags" "$(api_field "${PLAIN_ID}" 'Object.entries(j.tags||{}).filter(([k])=>!k.startsWith("aws:")).sort().map(([k,v])=>k+"="+v).join(",")')" "drop=me,keep=original"
expect_eq "plain apiKeySource" "$(api_field "${PLAIN_ID}" 'j.apiKeySource')" "HEADER"
expect_eq "plain disableExecuteApiEndpoint" "$(api_field "${PLAIN_ID}" 'j.disableExecuteApiEndpoint')" "false"
expect_eq "plain policy resource" "$(api_field "${PLAIN_ID}" 'JSON.parse(j.policy.replace(/\\(["\\/])/g,"$1")).Statement[0].Resource')" "arn:aws:execute-api:${REGION}:$(aws sts get-caller-identity --query Account --output text):${PLAIN_ID}/*"
expect_eq "policykept has a policy" "$(api_field "${POLICY_KEPT_ID}" 'j.policy ? "yes" : "no"')" "yes"
expect_eq "clone copied the source's resources" "$(paths_of "${CLONE_ID}")" "/ /items "
for id in "${PLAIN_ID}" "${POLICY_KEPT_ID}" "${CLONE_ID}" "${INLINE_ID}"; do
  expect_eq "${id} endpoint type before phase 2" "$(api_field "${id}" 'j.endpointConfiguration.types.join(",")')" "EDGE"
done

echo "==> Phase 1: drift (expect none; Body / BodyS3Location are write-only)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

echo "==> Phase 2: update"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

expect_eq "inline Body overwrite (dropped path deleted)" "$(paths_of "${INLINE_ID}")" "/ /a /c "
# go-to-k/cdkd#7869: the definition dropped image/jpeg with Mode omitted;
# CloudFormation keeps it (before the fix the overwrite put cleared it).
expect_eq "issue #7869: inline binaryMediaTypes re-applied, the dropped definition type kept" "$(api_field "${INLINE_ID}" '(j.binaryMediaTypes||[]).sort().join(",")')" "image/jpeg,image/png"
expect_eq "inline name (definition title)" "$(api_field "${INLINE_ID}" 'j.name')" "${INLINE_NAME}"
expect_eq "BodyS3Location replaced asset, Mode merge keeps /x" "$(paths_of "${ASSET_ID}")" "/ /x /y "
expect_eq "plain renamed in place (same id)" "$(api_field "${PLAIN_ID}" 'j.name')" "${PLAIN_RENAMED}"
expect_eq "removed Description kept (CloudFormation keeps it)" "$(api_field "${PLAIN_ID}" 'j.description')" "kept-on-removal"
expect_eq "removed BinaryMediaTypes cleared" "$(api_field "${PLAIN_ID}" '(j.binaryMediaTypes||[]).join(",")')" ""
expect_eq "endpoint type switched in place" "$(api_field "${PLAIN_ID}" 'j.endpointConfiguration.types.join(",")')" "REGIONAL"
expect_eq "plain tags changed / removed / added" "$(api_field "${PLAIN_ID}" 'Object.entries(j.tags||{}).filter(([k])=>!k.startsWith("aws:")).sort().map(([k,v])=>k+"="+v).join(",")')" "added=new,keep=changed"
expect_eq "plain apiKeySource changed" "$(api_field "${PLAIN_ID}" 'j.apiKeySource')" "AUTHORIZER"
expect_eq "plain disableExecuteApiEndpoint changed" "$(api_field "${PLAIN_ID}" 'j.disableExecuteApiEndpoint')" "true"
expect_eq "plain policy changed" "$(api_field "${PLAIN_ID}" 'JSON.parse(j.policy.replace(/\\(["\\/])/g,"$1")).Statement[0].Resource.endsWith("/*/GET/*")')" "true"
expect_eq "removed Policy kept (CloudFormation keeps it)" "$(api_field "${POLICY_KEPT_ID}" 'j.policy ? "yes" : "no"')" "yes"

echo "==> Phase 2: drift (expect none)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

echo "==> Phase 2b: drift --revert restores a Method's integration and responses (go-to-k/cdkd#8690)"
# The root GET's Mock integration, its 200 integration response and its 200
# method response are changed OUT OF BAND. The read-back was in the SDK's
# shape, so the revert sent nothing, said "not applied by AWS" and exited 2.
aws apigateway update-integration --rest-api-id "${PLAIN_ID}" --resource-id "${PLAIN_ROOT}" --http-method GET \
  --region "${REGION}" --patch-operations op=replace,path=/timeoutInMillis,value=5000 >/dev/null
aws apigateway update-integration-response --rest-api-id "${PLAIN_ID}" --resource-id "${PLAIN_ROOT}" --http-method GET \
  --status-code 200 --region "${REGION}" --patch-operations op=replace,path=/selectionPattern,value=2.. >/dev/null
aws apigateway update-method-response --rest-api-id "${PLAIN_ID}" --resource-id "${PLAIN_ROOT}" --http-method GET \
  --status-code 200 --region "${REGION}" --patch-operations op=add,path=/responseParameters/method.response.header.X-Oob8690,value=false >/dev/null
expect_eq "phase 2b premise: integration timeout changed" "$(aws apigateway get-integration --rest-api-id "${PLAIN_ID}" \
  --resource-id "${PLAIN_ROOT}" --http-method GET --region "${REGION}" --query timeoutInMillis --output text)" "5000"
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_RC=$?
set -e
printf '%s\n' "${DRIFT_OUT}" | sed 's/^/    | /'
expect_eq "phase 2b: cdkd drift exit code" "${DRIFT_RC}" "1"
for path in Integration.TimeoutInMillis Integration.IntegrationResponses MethodResponses; do
  grep -qF "${path}" <<<"${DRIFT_OUT}" || { echo "FAIL: phase 2b: the drift report does not name ${path}" >&2; exit 1; }
done
ROOT_GET_LID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -r --arg id "${PLAIN_ID}|${PLAIN_ROOT}|GET" \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::ApiGateway::Method" and .value.physicalId == $id) | .key] | if length == 1 then .[0] else empty end')"
[ -n "${ROOT_GET_LID}" ] || { echo "FAIL: phase 2b premise: no single AWS::ApiGateway::Method record holds the root GET" >&2; exit 1; }
REVERT_WORK="$(mktemp -d)"
revert_identity_snapshot "${REVERT_WORK}/revert-ids-2b-before" "${STACK}" "${ROOT_GET_LID}" || exit 1
set +e
REVERT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert -y 2>&1)"
REVERT_RC=$?
set -e
printf '%s\n' "${REVERT_OUT}" | sed 's/^/    | /'
printf '%s\n' "${REVERT_OUT}" > "${REVERT_WORK}/revert-2b.log"
revert_identity_verify "${REVERT_WORK}/revert-ids-2b-before" "${REVERT_WORK}/revert-ids-2b-after" 1 "${REVERT_WORK}/revert-2b.log" || exit 1
expect_eq "phase 2b: cdkd drift --revert exit code" "${REVERT_RC}" "0"
expect_eq "phase 2b: integration timeout restored" "$(aws apigateway get-integration --rest-api-id "${PLAIN_ID}" \
  --resource-id "${PLAIN_ROOT}" --http-method GET --region "${REGION}" --query timeoutInMillis --output text)" "29000"
expect_eq "phase 2b: integration request template kept" "$(aws apigateway get-integration --rest-api-id "${PLAIN_ID}" \
  --resource-id "${PLAIN_ROOT}" --http-method GET --region "${REGION}" --query "requestTemplates.\"application/json\"" --output text)" '{"statusCode": 200}'
expect_eq "phase 2b: integration response selection pattern restored" "$(aws apigateway get-integration-response \
  --rest-api-id "${PLAIN_ID}" --resource-id "${PLAIN_ROOT}" --http-method GET --status-code 200 --region "${REGION}" \
  --query 'selectionPattern || `none`' --output text)" "none"
expect_eq "phase 2b: method response parameter removed" "$(aws apigateway get-method-response \
  --rest-api-id "${PLAIN_ID}" --resource-id "${PLAIN_ROOT}" --http-method GET --status-code 200 --region "${REGION}" \
  --query 'length(keys(responseParameters || `{}`))' --output text)" "0"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

echo "==> Phase 2c: drift --accept records a request parameter under its dotted key (go-to-k/cdkd#8692)"
# The /items GET's declared header parameter is flipped and a query-string one
# added OUT OF BAND. Both keys hold dots; --accept split the drift path on
# every dot and nested the value, so the next drift reported it again.
ITEMS_RES="$(aws apigateway get-resources --rest-api-id "${PLAIN_ID}" --region "${REGION}" \
  --query "items[?path=='/items'].id | [0]" --output text)"
case "${ITEMS_RES}" in ''|None) echo "FAIL: phase 2c premise: ${PLAIN_ID} has no /items resource" >&2; exit 1 ;; esac
expect_eq "phase 2c premise: declared header parameter" "$(aws apigateway get-method --rest-api-id "${PLAIN_ID}" \
  --resource-id "${ITEMS_RES}" --http-method GET --region "${REGION}" \
  --query 'requestParameters."method.request.header.X-Id8692"' --output text)" "False"
aws apigateway update-method --rest-api-id "${PLAIN_ID}" --resource-id "${ITEMS_RES}" --http-method GET --region "${REGION}" \
  --patch-operations op=replace,path=/requestParameters/method.request.header.X-Id8692,value=true \
  op=add,path=/requestParameters/method.request.querystring.q8692,value=false >/dev/null
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_RC=$?
set -e
printf '%s\n' "${DRIFT_OUT}" | sed 's/^/    | /'
expect_eq "phase 2c: cdkd drift exit code" "${DRIFT_RC}" "1"
for p in RequestParameters.method.request.header.X-Id8692 RequestParameters.method.request.querystring.q8692; do
  grep -qF "${p}" <<<"${DRIFT_OUT}" || { echo "FAIL: phase 2c: the drift report does not name ${p}" >&2; exit 1; }
done
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --accept -y
ITEMS_GET_LID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -r --arg id "${PLAIN_ID}|${ITEMS_RES}|GET" \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::ApiGateway::Method" and .value.physicalId == $id) | .key] | if length == 1 then .[0] else empty end')"
[ -n "${ITEMS_GET_LID}" ] || { echo "FAIL: phase 2c: no single AWS::ApiGateway::Method record holds the /items GET" >&2; exit 1; }
# THE ARM: the accepted baseline holds both values under the flat keys, nothing nested.
STATE_NOW="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
expect_eq "phase 2c: accepted request parameters" "$(jq -cS --arg l "${ITEMS_GET_LID}" \
  '.resources[$l].observedProperties.RequestParameters' <<<"${STATE_NOW}")" \
  '{"method.request.header.X-Id8692":true,"method.request.querystring.q8692":false}'
# --accept writes the observed baseline only; the template's properties stay.
expect_eq "phase 2c: properties keep the template's parameters" "$(jq -cS --arg l "${ITEMS_GET_LID}" \
  '.resources[$l].properties.RequestParameters' <<<"${STATE_NOW}")" '{"method.request.header.X-Id8692":false}'
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

echo "==> Phase 2d: drift compares the public response beside NoEcho templates (#8698)"
post_response() {
  aws apigateway get-integration-response --rest-api-id "${PLAIN_ID}" --resource-id "${PLAIN_ROOT}" \
    --http-method POST --status-code "$1" --region "${REGION}" --query "$2" --output text
}
check_post_responses() {
  local state
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
  if grep -qF 'fixture-response-8698' <<<"${state}"; then
    echo "FAIL: phase 2d: NoEcho value in state" >&2; exit 1
  fi
  # A failed deploy has written the updated properties but has not yet
  # captured a successful observed baseline. Always check AWS below too.
  jq -e --arg bag "${1:-observedProperties}" '.resources.ResponseMethod |
    (.noEchoLeaves | length == 2) and
    (.[$bag].Integration.IntegrationResponses | sort_by(.StatusCode) |
      map([.StatusCode, .SelectionPattern, .ResponseTemplates["application/json"]]) ==
      [["200", null, "***"], ["400", "4..", "***"], ["500", "5..", null]])' <<<"${state}" >/dev/null || {
    echo "FAIL: phase 2d: expected exactly the two templates masked" >&2; exit 1; }
  expect_eq "phase 2d: public pattern" "$(post_response 500 selectionPattern)" "5.."
  [ "$(post_response 200 'responseTemplates."application/json"')" = "ok-fixture-response-8698" ] &&
    [ "$(post_response 400 'responseTemplates."application/json"')" = "error-fixture-response-8698" ] || {
    echo "FAIL: phase 2d: AWS templates missing or exchanged" >&2; exit 1; }
}
check_post_responses
aws apigateway update-integration-response --rest-api-id "${PLAIN_ID}" --resource-id "${PLAIN_ROOT}" --http-method POST \
  --status-code 500 --region "${REGION}" --patch-operations op=replace,path=/selectionPattern,value=5x >/dev/null
expect_eq "phase 2d premise: public pattern changed" "$(post_response 500 selectionPattern)" "5x"
DRIFT_RC=0
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || DRIFT_RC=$?
expect_eq "phase 2d: cdkd drift exit code" "${DRIFT_RC}" "1"
grep -qF 'Integration.IntegrationResponses' <<<"${DRIFT_OUT}" || { echo "FAIL: phase 2d: missing response drift" >&2; exit 1; }
revert_identity_snapshot "${REVERT_WORK}/revert-ids-2d-before" "${STACK}" ResponseMethod || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert -y \
  >"${REVERT_WORK}/revert-2d.log" 2>&1 || REVERT_RC=$?
revert_identity_verify "${REVERT_WORK}/revert-ids-2d-before" "${REVERT_WORK}/revert-ids-2d-after" 1 "${REVERT_WORK}/revert-2d.log" || exit 1
if grep -qF 'fixture-response-8698' <<<"${DRIFT_OUT}" || grep -qF 'fixture-response-8698' "${REVERT_WORK}/revert-2d.log"; then
  echo "FAIL: phase 2d: NoEcho value in drift output" >&2; exit 1
fi
cat "${REVERT_WORK}/revert-2d.log"
expect_eq "phase 2d: cdkd drift --revert exit code" "${REVERT_RC}" "0"
check_post_responses
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

echo "==> Phase 2e: scrub and roll back reordered responses (#8698)"
check_output() {
  if grep -qF 'fixture-response-8698' <<<"$1"; then
    echo "FAIL: phase 2e: NoEcho value in $2" >&2; exit 1
  fi
}
ARGS=("${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}")
SCRUB_RC=0
SCRUB_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" scrub "${ARGS[@]}" --dry-run --fail 2>&1)" || SCRUB_RC=$?
check_output "${SCRUB_OUT}" scrub
echo "${SCRUB_OUT}"
expect_eq "phase 2e: scrub finds no unmasked property" "${SCRUB_RC}" 0
for mode in explicit automatic; do
  echo "==> Phase 2e: ${mode} rollback"
  DEPLOY_RC=0
  FLAGS=(--yes)
  [ "${mode}" != explicit ] || FLAGS+=(--no-rollback)
  OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RESPONSE_FAIL=true node "${LOCAL_DIST}" deploy "${ARGS[@]}" "${FLAGS[@]}" 2>&1)" || DEPLOY_RC=$?
  check_output "${OUT}" deploy
  echo "${OUT}"
  if [ "${DEPLOY_RC}" -eq 0 ] || ! grep -qF InvalidResponsePath <<<"${OUT}"; then
    echo "FAIL: phase 2e: expected InvalidResponsePath to fail after ResponseMethod" >&2; exit 1
  fi
  if [ "${mode}" = explicit ]; then
    expect_eq "phase 2e: changed before rollback" "$(post_response 500 selectionPattern)" "5x"
    JOURNAL="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}rollback-journal.json" - --region "${REGION}")"
    check_output "${JOURNAL}" journal
    jq -e '[.segments[].operations[] | select(.logicalId == "ResponseMethod") |
      .properties.Integration.IntegrationResponses | map([.StatusCode, .ResponseTemplates["application/json"]])] ==
      [[["200","***"],["500",null],["400","***"]]]' <<<"${JOURNAL}" >/dev/null || {
        echo "FAIL: phase 2e: journal did not mask the reordered update" >&2; exit 1; }
    RC=0
    OUT="$(node "${LOCAL_DIST}" rollback "${ARGS[@]}" --force 2>&1)" || RC=$?
    check_output "${OUT}" rollback
    echo "${OUT}"
    expect_eq "phase 2e: explicit rollback exit code" "${RC}" 0
  fi
  grep -qF 'ResponseMethod restored successfully' <<<"${OUT}" || {
    echo "FAIL: phase 2e: ${mode} rollback did not restore ResponseMethod" >&2; exit 1; }
  check_post_responses
done
# A successful deploy clears the automatic rollback's failed-only journal.
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${ARGS[@]}" --yes
assert_gone "phase 2e: journal remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"
check_post_responses

echo "==> Phase 2f: redeploy after a response list loses an AWS::NoValue member (#8698)"
CDKD_TEST_UPDATE=true CDKD_TEST_RESPONSE_SHORT=true node "${LOCAL_DIST}" deploy "${ARGS[@]}" --yes
expect_eq "phase 2f: shortened list reached AWS" "$(post_response 500 selectionPattern)" "5x"
SHORT_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
check_output "${SHORT_STATE}" state
jq -e '.resources.ResponseMethod |
  (.noEchoLeaves | sort) == [["Integration","IntegrationResponses"],["MethodResponses"]] and
  (.properties.MethodResponses | map(.StatusCode) == ["***","***","***"]) and
  (.properties.Integration.IntegrationResponses | map(.StatusCode) == ["***","***","***"])' <<<"${SHORT_STATE}" >/dev/null || {
    echo "FAIL: phase 2f: expected the shortened list to be masked" >&2; exit 1; }
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${ARGS[@]}" --yes
check_post_responses

echo "==> Phase 2g: swap only the NoEcho parameter values (#8698)"
for mode in original swap; do
  CDKD_TEST_UPDATE=true CDKD_TEST_RESPONSE_SWAP="${mode}" node "${LOCAL_DIST}" deploy "${ARGS[@]}" --yes
  if [ "${mode}" = original ]; then
    check_post_responses
  else
    [ "$(post_response 200 'responseTemplates."application/json"')" = "error-fixture-response-8698" ] &&
      [ "$(post_response 400 'responseTemplates."application/json"')" = "ok-fixture-response-8698" ] || {
      echo "FAIL: phase 2g: swapped NoEcho values did not reach both responses" >&2; exit 1; }
  fi
done
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${ARGS[@]}" --yes
check_post_responses

echo "==> Phase 2h: rollback cannot prove the previous response set (#8698)"
CDKD_TEST_UPDATE=true CDKD_TEST_RESPONSE_SHORT=true node "${LOCAL_DIST}" deploy "${ARGS[@]}" --yes
expect_eq "phase 2h: pre-update pattern" "$(post_response 500 selectionPattern)" "5x"
RC=0
OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_RESPONSE_FAIL=true CDKD_TEST_RESPONSE_SWAP=original \
  node "${LOCAL_DIST}" deploy "${ARGS[@]}" --yes --no-rollback 2>&1)" || RC=$?
check_output "${OUT}" deploy
if [ "${RC}" = 0 ] || ! grep -qF InvalidResponsePath <<<"${OUT}"; then
  echo "FAIL: phase 2h: expected the dependent resource to fail" >&2; exit 1
fi
check_post_responses properties
RC=0
OUT="$(node "${LOCAL_DIST}" rollback "${ARGS[@]}" --force 2>&1)" || RC=$?
check_output "${OUT}" rollback
echo "${OUT}"
expect_eq "phase 2h: rollback refused" "${RC}" 2
grep -qF 'has no unambiguous StatusCode' <<<"${OUT}" || {
  echo "FAIL: phase 2h: missing response identity refusal" >&2; exit 1; }
check_post_responses properties
# Keep the successful UPDATE in state, then deploy the normal template.
RC=0
OUT="$(node "${LOCAL_DIST}" rollback "${ARGS[@]}" --force --orphan ResponseMethod 2>&1)" || RC=$?
check_output "${OUT}" rollback
echo "${OUT}"
expect_eq "phase 2h: keep updated method" "${RC}" 0
grep -qF 'Leaving ResponseMethod at its new state' <<<"${OUT}" || {
  echo "FAIL: phase 2h: did not keep the updated method" >&2; exit 1; }
assert_gone "phase 2h: journal remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${ARGS[@]}" --yes
check_post_responses

echo "==> Phase 3: drift --revert refuses to replace a Resource (go-to-k/cdkd#6638)"
# UpdateResource renames /items OUT OF BAND under the same resource id. The SDK
# update() reaches a changed PathPart only by creating a new resource and
# deleting the recorded one (with every Method under it); a revert must refuse.
ITEMS_ID="$(aws apigateway get-resources --rest-api-id "${PLAIN_ID}" --region "${REGION}" \
  --query "items[?path=='/items'].id | [0]" --output text)"
case "${ITEMS_ID}" in ''|None) echo "FAIL: phase 3 premise: ${PLAIN_ID} has no /items resource" >&2; exit 1 ;; esac
ITEMS_LID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -r --arg id "${ITEMS_ID}" \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::ApiGateway::Resource" and .value.physicalId == $id) | .key] | if length == 1 then .[0] else empty end')"
[ -n "${ITEMS_LID}" ] || { echo "FAIL: phase 3 premise: no single AWS::ApiGateway::Resource record holds ${ITEMS_ID}" >&2; exit 1; }
aws apigateway update-resource --rest-api-id "${PLAIN_ID}" --resource-id "${ITEMS_ID}" --region "${REGION}" \
  --patch-operations op=replace,path=/pathPart,value=items6638 >/dev/null
expect_eq "phase 3 premise: /items renamed out of band" "$(paths_of "${PLAIN_ID}")" "/ /items6638 "
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DRIFT_RC=$?
set -e
printf '%s\n' "${DRIFT_OUT}" | sed 's/^/    | /'
expect_eq "phase 3 premise: cdkd drift exit code" "${DRIFT_RC}" "1"
grep -q "${ITEMS_LID}" <<<"${DRIFT_OUT}" || { echo "FAIL: phase 3 premise: the drift report does not name ${ITEMS_LID}" >&2; exit 1; }
revert_identity_snapshot "${REVERT_WORK}/revert-ids-3-before" "${STACK}" "${ITEMS_LID}" || exit 1
set +e
REVERT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert -y 2>&1)"
REVERT_RC=$?
set -e
printf '%s\n' "${REVERT_OUT}" | sed 's/^/    | /'
printf '%s\n' "${REVERT_OUT}" > "${REVERT_WORK}/revert-3.log"
revert_identity_verify "${REVERT_WORK}/revert-ids-3-before" "${REVERT_WORK}/revert-ids-3-after" 1 "${REVERT_WORK}/revert-3.log" expect-refusal || exit 1
expect_eq "phase 3: cdkd drift --revert exit code (the Resource refused)" "${REVERT_RC}" "2"
REFUSAL="$(sed 's/\x1b\[[0-9;]*m//g' <<<"${REVERT_OUT}" | grep -F "${ITEMS_LID} (AWS::ApiGateway::Resource): could not revert" || true)"
[ -n "${REFUSAL}" ] || { echo "FAIL: phase 3: no 'could not revert' line for ${ITEMS_LID}" >&2; exit 1; }
grep -q 'a drift revert never replaces a resource' <<<"${REFUSAL}" || {
  echo "FAIL: phase 3: the refusal does not say a revert never replaces: ${REFUSAL}" >&2; exit 1; }
# THE ARM: no new /items, the renamed resource kept its id, and the record too.
expect_eq "phase 3: paths after the refused revert" "$(paths_of "${PLAIN_ID}")" "/ /items6638 "
expect_eq "phase 3: the resource kept its id" "$(aws apigateway get-resources --rest-api-id "${PLAIN_ID}" --region "${REGION}" \
  --query "items[?path=='/items6638'].id | [0]" --output text)" "${ITEMS_ID}"
expect_eq "phase 3: the record kept its physical id" "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq -r --arg l "${ITEMS_LID}" '.resources[$l].physicalId')" "${ITEMS_ID}"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for id in "${INLINE_ID}" "${ASSET_ID}" "${PLAIN_ID}" "${POLICY_KEPT_ID}" "${CLONE_ID}"; do
  assert_gone "REST API ${id} still exists after destroy" aws apigateway get-rest-api --rest-api-id "${id}" --region "${REGION}"
done
echo "    OK: REST APIs gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "apigw-restapi-spec state teardown"

echo ""
echo "==> apigw-restapi-spec test passed"
