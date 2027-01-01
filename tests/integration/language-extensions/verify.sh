#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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
. ../s3-versions.sh

STACK="CdkdIntegLangExt"
SAM_STACK="CdkdIntegLangExtSam"
NESTED_STACK="CdkdIntegLangExtNested"
export CDKD_INTEG_LANGEXT_SECRET="cdkd-integ-langext-source-$(date +%s)-$$"
SOURCE_SECRET_ARN=""
FUNCTIONS="${SAM_STACK}-tick ${NESTED_STACK}-tick ${NESTED_STACK}-aliased"
# A quote and a backslash: Fn::ToJsonString must escape both.
PASSWORD='cdkd-integ-"quoted"\back'
REGION="${AWS_REGION:-us-east-1}"
# The stack is pinned to REGION; phase 1 deploys under another --region, where cdkd once expanded
# the macros and AWS::LanguageExtensions wrote that region in as AWS::Region.
export CDKD_INTEG_LANGEXT_REGION="${REGION}"
case "${REGION}" in
  us-west-2) OTHER_REGION="us-east-2" ;;
  *) OTHER_REGION="us-west-2" ;;
esac
TOKEN="cdkd-integ-langext-token-value"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

strip_ansi() { sed $'s/\x1b\\[[0-9;]*m//g'; }

state_prefixes() { # every state prefix of STACK and its nested children
  aws s3 ls "s3://${STATE_BUCKET:-}/cdkd/" --region "${REGION}" | awk '{print $2}' | grep -E "^($1|$1~.*)/$" || true
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    local s held out
    for s in "${STACK}" "${SAM_STACK}" "${NESTED_STACK}"; do
      held="$(state_prefixes "${s}" 2>/dev/null)"
      if ! out="$(node "${LOCAL_DIST}" destroy "${s}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force 2>&1)" && [ -n "${held}" ]; then
        printf 'WARN: cleanup could not destroy %s:\n%s\n' "${s}" "${out}" >&2
      fi
      node "${LOCAL_DIST}" state destroy "${s}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    done
  fi
  # What a failed destroy left, found by the names only this fixture uses.
  local id
  for id in $(aws apigateway get-rest-apis --region "${REGION}" --query "items[?name=='${NESTED_STACK}-guarded'].id" --output text 2>/dev/null); do
    aws apigateway delete-rest-api --region "${REGION}" --rest-api-id "${id}" || echo "WARN: cleanup could not delete API ${id}" >&2
  done
  for id in $(aws cognito-idp list-user-pools --region "${REGION}" --max-results 60 --query "UserPools[?Name=='${NESTED_STACK}-pool'].Id" --output text 2>/dev/null); do
    aws cognito-idp delete-user-pool --region "${REGION}" --user-pool-id "${id}" || echo "WARN: cleanup could not delete user pool ${id}" >&2
  done
  # The name is this run's own, and finds a secret whose create was interrupted.
  aws secretsmanager delete-secret --region "${REGION}" --secret-id "${SOURCE_SECRET_ARN:-${CDKD_INTEG_LANGEXT_SECRET}}" --force-delete-without-recovery >/dev/null 2>&1
  for f in ${FUNCTIONS}; do
    aws logs delete-log-group --region "${REGION}" --log-group-name "/aws/lambda/${f}" >/dev/null 2>&1
  done
  # Both carry DeletionPolicy Retain, so no destroy deletes them.
  aws ssm delete-parameter --region "${REGION}" --name "/${STACK}/kept" >/dev/null 2>&1
  aws ssm delete-parameter --region "${REGION}" --name "/${STACK}/child-kept" >/dev/null 2>&1
  # Old versions of a record can hold what a failing run stored in the clear.
  if [ -n "${STATE_BUCKET:-}" ]; then
    for record in ${ALL_RECORDS}; do
      s3_purge_prefix_versions "${STATE_BUCKET}" "cdkd/${record}/${REGION}/" noncurrent
    done
  fi
  set -eu
}

ALL_RECORDS="${STACK} ${SAM_STACK} ${NESTED_STACK}"
note_records() { # adds the nested children of a deployed stack to what cleanup sweeps
  ALL_RECORDS="${ALL_RECORDS} $(state_prefixes "$1" | tr -d '/' | tr '\n' ' ')"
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

id_of() { # usage: id_of <record name> <logical id> -> the physical ID, a role's name for a role
  local json
  json="$(state_json "$1")" || return 1
  node -e '
    const r = JSON.parse(process.argv[1]).resources?.[process.argv[2]];
    if (r === undefined) { console.error(`FAIL: the record has no ${process.argv[2]}`); process.exit(1); }
    console.log(r.physicalId);' "${json}" "$2"
}

deploy_logged() { # usage: deploy_logged <stack> [region] -> prints the plain log, keeps the rc
  local out rc=0
  out="$(node "${LOCAL_DIST}" deploy "$1" --state-bucket "${STATE_BUCKET}" --region "${2:-${REGION}}" --yes 2>&1)" || rc=$?
  printf '%s\n' "${out}" | strip_ansi
  return "${rc}"
}

queue_url() { # usage: queue_url <name> -> the URL, or rc 1
  aws sqs get-queue-url --region "${REGION}" --queue-name "$1" --query QueueUrl --output text
}

ssm_value() { # usage: ssm_value <name>
  aws ssm get-parameter --region "${REGION}" --name "$1" --query Parameter.Value --output text
}

state_json() { # usage: state_json <record name>
  aws s3 cp "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/state.json" - --region "${REGION}"
}

SOURCE_SECRET_ARN="$(aws secretsmanager create-secret --region "${REGION}" --name "${CDKD_INTEG_LANGEXT_SECRET}" \
  --secret-string "$(node -e 'console.log(JSON.stringify({ password: process.argv[1] }))' "${PASSWORD}")" --query ARN --output text)"

echo "==> Phase 1: deploy ${STACK} (AWS::LanguageExtensions root + nested child) under --region ${OTHER_REGION}"
P1="$(CDKD_TEST_UPDATE= deploy_logged "${STACK}" "${OTHER_REGION}")" || {
  printf '%s\n' "${P1}" >&2
  note_records "${STACK}"
  echo "FAIL: deploy failed" >&2
  exit 1
}
note_records "${STACK}"
printf '%s\n' "${P1}"
if ! grep -qE '^\[macros\] Expanding CloudFormation macros for stack '"${STACK}"' .*transforms: AWS::LanguageExtensions' <<<"${P1}"; then
  echo "FAIL: no [macros] line for the root template (wording changed, or it was not expanded)" >&2
  exit 1
fi
if grep -qE 'cdkd-macro-expand|cdkdmx[0-9a-f]{16}' <<<"${P1}"; then
  echo "FAIL: #9319: a transient stack name or parameter sentinel reached the deploy" >&2
  exit 1
fi
for q in Alpha Beta Gamma anchor; do
  queue_url "${STACK}-${q}" >/dev/null || {
    echo "FAIL: #9319: queue ${STACK}-${q} is missing (AWS::StackName resolved to the transient stack?)" >&2
    exit 1
  }
done
URL_ALPHA="$(queue_url "${STACK}-Alpha")"
SUMMARY="$(ssm_value "/${STACK}/summary")"
node -e '
  const [json, stack, region, other] = process.argv.slice(1);
  const v = JSON.parse(json);
  const want = new RegExp(`^arn:aws[a-z-]*:cloudformation:${region}:\\d{12}:stack/${stack}/`);
  if (v.count !== 3 || v.stack !== stack || !want.test(v.id)) {
    console.error(`FAIL: #9319: summary ${json} does not name ${stack} with count 3`);
    process.exit(1);
  }
  if (v.region !== region) {
    console.error(`FAIL: #9324: summary ${json} names region ${v.region}, not ${region} (the macros ran in ${other}?)`);
    process.exit(1);
  }' "${SUMMARY}" "${STACK}" "${REGION}" "${OTHER_REGION}"
if [ "$(ssm_value "/${STACK}/token")" != "token=${TOKEN}" ]; then
  echo "FAIL: the NoEcho parameter did not reach /${STACK}/token" >&2
  exit 1
fi

RAW="$(ssm_value "/${STACK}/raw")"
if [ "${RAW}" != '{"raw":"integ "raw" value"}' ]; then
  echo "FAIL: #9909: the NoEcho value is '${RAW}'; CloudFormation inserts it as it is" >&2
  exit 1
fi
KEPT="$(ssm_value "/${STACK}/kept")"
CHILD_KEPT="$(ssm_value "/${STACK}/child-kept")"
if [ "${KEPT}" != "mine" ] || [ "${CHILD_KEPT}" != "prod|extra" ]; then
  echo "FAIL: #9902: conditions on AWS::StackName and nested parameters gave '${KEPT}' and '${CHILD_KEPT}', expected 'mine' and 'prod|extra'" >&2
  exit 1
fi

for z in a b; do
  GOT="$(ssm_value "/${STACK}/zone-${z}")"
  if [ "${GOT}" != "${z}-/${STACK}/prod-only" ]; then
    echo "FAIL: #9902: the looped item ${z} holds '${GOT}', expected '${z}-/${STACK}/prod-only'" >&2
    exit 1
  fi
done
LOOKED="$(ssm_value "/${STACK}/looked")"
if [ "${LOOKED}" != "looked|${STACK}" ]; then
  echo "FAIL: #9902: /${STACK}/looked holds '${LOOKED}', expected 'looked|${STACK}'" >&2
  exit 1
fi
DOCUMENT="$(ssm_value "/${STACK}/document")"
if [ "${DOCUMENT}" != "{\"zones\":2,\"level\":\"high\",\"other\":\"/${STACK}/prod-only\",\"stack\":\"${REGION}\"}" ]; then
  echo "FAIL: #9902: the child's JSON document is ${DOCUMENT}" >&2
  exit 1
fi

ROOT_STATE="$(state_json "${STACK}")"
if grep -qE "${TOKEN}"'|integ \\*"raw\\*" value' <<<"${ROOT_STATE}"; then
  echo "FAIL: #9319: the NoEcho parameter's value is stored in ${STACK}'s state in the clear" >&2
  exit 1
fi
FROM_PARENT_NAME="/${STACK}-anchor/from-parent"
FROM_PARENT="$(ssm_value "${FROM_PARENT_NAME}")" || {
  echo "FAIL: #9319: the child's parameter ${FROM_PARENT_NAME} is missing" >&2
  exit 1
}
CHILD_ROW="ChildNestedStackChildNestedStackResourceC40294CA"
CHILD_RECORD="${STACK}~${CHILD_ROW}"
state_json "${CHILD_RECORD}" | node -e '
  const { outputs, resources } = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const [stack] = process.argv.slice(1);
  for (const z of ["a", "b"]) {
    const [out, policy] = [outputs[`Out${z}`], resources[`Zone${z}`].updateReplacePolicy];
    if (out !== `${z}-/${stack}/prod-only` || policy !== "Retain") {
      console.error(`FAIL: #9902: looped output ${z} is ${out}, recorded policy ${JSON.stringify(policy)}`);
      process.exit(1);
    }
  }' "${STACK}"
CHILD_STATE="$(state_json "${CHILD_RECORD}")"
LOGIN_ARN="$(node -e '
  const r = JSON.parse(process.argv[1]).resources?.Login;
  if (r === undefined) { console.error("FAIL: the child record has no Login"); process.exit(1); }
  console.log(r.physicalId);' "${CHILD_STATE}")"
LOGIN="$(aws secretsmanager get-secret-value --region "${REGION}" --secret-id "${LOGIN_ARN}" --query SecretString --output text)"
node -e '
  const [got, password] = process.argv.slice(1);
  const inner = JSON.stringify({ quoted: `say "hi" \\o/`, password });
  if (got !== JSON.stringify({ user: "admin", password, inner })) {
    console.error("FAIL: #9909: the SecretString is not the JSON CloudFormation writes");
    process.exit(1);
  }' "${LOGIN}" "${PASSWORD}"
for text in "$(printf '%s\n' "${P1}")" "${ROOT_STATE}" "${CHILD_STATE}"; do
  # Any spelling of the password, escaped or not, holds this piece of it.
  if grep -qE 'cdkd-integ-\\*"quoted' <<<"${text}"; then
    echo "FAIL: #9909: the password is in cdkd's output or state in the clear" >&2
    exit 1
  fi
done
child_own_name() { # the physical name of the child's OwnName parameter, from the child's record
  local json
  json="$(state_json "${CHILD_RECORD}")" || return 1
  node -e '
    const r = JSON.parse(process.argv[1]).resources?.OwnName;
    if (r === undefined) { console.error("FAIL: the child record has no OwnName"); process.exit(1); }
    console.log(r.physicalId);' "${json}"
}
OWN_NAME="$(child_own_name)" || {
  echo "FAIL: #9320: could not read OwnName from ${CHILD_RECORD}'s state" >&2
  exit 1
}
if ! grep -qE "^/${STACK}-${CHILD_ROW}-[A-Z0-9]{12}/own-name$" <<<"${OWN_NAME}"; then
  echo "FAIL: #9320: the child's AWS::StackName named its parameter '${OWN_NAME}', expected '/${STACK}-${CHILD_ROW}-<12 uppercase alphanumerics>/own-name'" >&2
  exit 1
fi
CHILD_NAME="${OWN_NAME#/}"
CHILD_NAME="${CHILD_NAME%/own-name}"
OWN_VALUE="$(ssm_value "${OWN_NAME}")" || {
  echo "FAIL: #9320: the child's parameter ${OWN_NAME} is missing" >&2
  exit 1
}
if ! grep -qE "^${CHILD_NAME}\|arn:aws[a-z-]*:cloudformation:${REGION}:[0-9]{12}:stack/${CHILD_NAME}/[0-9a-f-]{36}$" <<<"${OWN_VALUE}"; then
  echo "FAIL: #9320: the child's StackName|StackId is '${OWN_VALUE}', expected '${CHILD_NAME}|<StackId ARN naming ${CHILD_NAME}>'" >&2
  exit 1
fi
case "${FROM_PARENT}" in
  *cdkd-macro-expand*|*cdkdmx*|"|"*)
    echo "FAIL: #9319: the child's AWS::StackName resolved to '${FROM_PARENT%%|*}'" >&2
    exit 1
    ;;
  "${CHILD_NAME}|${STACK}-anchor") ;;
  *)
    echo "FAIL: #9319/#9320: the child's parameter from its parent holds '${FROM_PARENT}', expected '${CHILD_NAME}|${STACK}-anchor'" >&2
    exit 1
    ;;
esac
echo "    names carry ${STACK}; the child received ${STACK}-anchor; the child is named ${CHILD_NAME}; the NoEcho value is masked"

echo "==> Phase 2: an unchanged diff and redeploy change nothing"
DIFF_OUT="$(CDKD_TEST_UPDATE= node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 | strip_ansi)"
if ! grep -q "No changes detected for stack ${STACK}" <<<"${DIFF_OUT}" || grep -q 'requires replacement' <<<"${DIFF_OUT}"; then
  printf '%s\n' "${DIFF_OUT}" >&2
  echo "FAIL: #9319: an unchanged diff reported changes" >&2
  exit 1
fi
P2="$(CDKD_TEST_UPDATE= deploy_logged "${STACK}")" || {
  printf '%s\n' "${P2}" >&2
  echo "FAIL: no-op redeploy failed" >&2
  exit 1
}
if ! grep -q 'No changes detected' <<<"${P2}"; then
  printf '%s\n' "${P2}" >&2
  echo "FAIL: #9319: the unchanged redeploy did not report 'No changes detected'" >&2
  exit 1
fi
if [ "$(child_own_name)" != "${OWN_NAME}" ] || [ "$(ssm_value "${OWN_NAME}")" != "${OWN_VALUE}" ]; then
  echo "FAIL: #9320: the child's stack name changed across an unchanged redeploy" >&2
  exit 1
fi
echo "    no changes; the child keeps ${CHILD_NAME}"

echo "==> Phase 3: drop Beta from the Fn::ForEach collection"
DIFF_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 | strip_ansi)"
if ! grep -qE '\[-\] QueueBeta \(AWS::SQS::Queue\)' <<<"${DIFF_OUT}" \
  || ! grep -qE '0 to create, 1 to update, 1 to delete' <<<"${DIFF_OUT}"; then
  printf '%s\n' "${DIFF_OUT}" >&2
  echo "FAIL: the diff did not forecast exactly QueueBeta's delete plus Summary's update" >&2
  exit 1
fi
P3="$(CDKD_TEST_UPDATE=true deploy_logged "${STACK}")" || {
  printf '%s\n' "${P3}" >&2
  echo "FAIL: update deploy failed" >&2
  exit 1
}
if grep -qE '(created|replaced)' <<<"$(grep -E '^\s*✓ ' <<<"${P3}" || true)"; then
  printf '%s\n' "${P3}" >&2
  echo "FAIL: the update created or replaced a resource" >&2
  exit 1
fi
assert_gone "queue ${STACK}-Beta still exists after it left the collection" aws sqs get-queue-url --region "${REGION}" --queue-name "${STACK}-Beta"
if [ "$(queue_url "${STACK}-Alpha")" != "${URL_ALPHA}" ]; then
  echo "FAIL: ${STACK}-Alpha changed identity" >&2
  exit 1
fi
node -e '
  const v = JSON.parse(process.argv[1]);
  if (v.count !== 2) { console.error(`FAIL: summary ${process.argv[1]} count is not 2`); process.exit(1); }
' "$(ssm_value "/${STACK}/summary")"
echo "    Beta deleted; Alpha kept; summary counts 2"

echo "==> Phase 4: ${SAM_STACK} (AWS::LanguageExtensions before AWS::Serverless)"
SAM_OUT="$(CDKD_TEST_UPDATE=true deploy_logged "${SAM_STACK}")" || {
  printf '%s\n' "${SAM_OUT}" >&2
  echo "FAIL: #9910: the deploy with both transforms failed" >&2
  exit 1
}
RULE_STATE="$(aws events describe-rule --region "${REGION}" --name "${SAM_STACK}-hourly" --query State --output text)"
if [ "${RULE_STATE}" != "DISABLED" ]; then
  echo "FAIL: #9910: the schedule is ${RULE_STATE}; its Enabled condition settles to false" >&2
  exit 1
fi
SAM_ROLE="$(id_of "${SAM_STACK}" TickRole)"
SAM_OUT="$(CDKD_TEST_UPDATE=true deploy_logged "${SAM_STACK}")"
if ! grep -q 'No changes detected' <<<"${SAM_OUT}"; then
  printf '%s\n' "${SAM_OUT}" >&2
  echo "FAIL: #9910: the unchanged redeploy of ${SAM_STACK} did not report 'No changes detected'" >&2
  exit 1
fi
node "${LOCAL_DIST}" destroy "${SAM_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "rule ${SAM_STACK}-hourly still exists after destroy" aws events describe-rule --region "${REGION}" --name "${SAM_STACK}-hourly"
assert_gone "function ${SAM_STACK}-tick still exists after destroy" aws lambda get-function --region "${REGION}" --function-name "${SAM_STACK}-tick"
assert_gone "role ${SAM_ROLE} still exists after destroy" aws iam get-role --role-name "${SAM_ROLE}"
assert_gone "state of ${SAM_STACK} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${SAM_STACK}/${REGION}/state.json"
echo "    schedule DISABLED; unchanged redeploy quiet; stack gone"

echo "==> Phase 5: ${NESTED_STACK} (nested transforms reading passed parameters)"
NESTED_OUT="$(CDKD_TEST_UPDATE=true deploy_logged "${NESTED_STACK}")" || {
  note_records "${NESTED_STACK}"
  printf '%s\n' "${NESTED_OUT}" >&2
  echo "FAIL: #9908/#9910: the deploy of ${NESTED_STACK} failed" >&2
  exit 1
}
note_records "${NESTED_STACK}"
NESTED_RECORDS="$(state_prefixes "${NESTED_STACK}" | tr -d '/')"
if [ "$(ssm_value "/${NESTED_STACK}/from-source")" != "got from-source" ]; then
  echo "FAIL: #9908: the child did not read the SSM parameter its parent named" >&2
  exit 1
fi
ALIASES="$(aws lambda list-aliases --region "${REGION}" --function-name "${NESTED_STACK}-aliased" --query 'Aliases[].Name' --output text)"
if [ "${ALIASES}" != "prod" ]; then
  echo "FAIL: #9910: SAM made alias '${ALIASES}', expected 'prod', which the parent passes" >&2
  exit 1
fi
RULE_STATE="$(aws events describe-rule --region "${REGION}" --name "${NESTED_STACK}-hourly" --query State --output text)"
if [ "${RULE_STATE}" != "ENABLED" ]; then
  echo "FAIL: #9910: the schedule is ${RULE_STATE}; SAM runs before the condition is settled, so CloudFormation enables it" >&2
  exit 1
fi
POOL_ID="$(id_of "${NESTED_STACK}" Pool)"
API_ID=""
NESTED_ROLES=""
for record in ${NESTED_RECORDS}; do
  case "${record}" in
    *Aliased*) NESTED_ROLES="${NESTED_ROLES} $(id_of "${record}" AliasingRole)" ;;
    *SamFirst*) NESTED_ROLES="${NESTED_ROLES} $(id_of "${record}" TickRole)" ;;
    *Guarded*) API_ID="$(id_of "${record}" GuardedApi)" ;;
  esac
done
if [ "$(wc -w <<<"${NESTED_ROLES}" | tr -d ' ')" -ne 2 ]; then
  echo "FAIL: expected the roles of two nested SAM functions, got:${NESTED_ROLES}" >&2
  exit 1
fi
if [ -z "${API_ID}" ]; then
  echo "FAIL: no record of the nested API among: ${NESTED_RECORDS}" >&2
  exit 1
fi
POOLS="$(aws apigateway get-authorizers --region "${REGION}" --rest-api-id "${API_ID}" --query 'items[].providerARNs[]' --output text)"
case "${POOLS}" in
  arn:*:userpool/"${POOL_ID}") ;;
  *)
    echo "FAIL: #9910: the authorizer trusts '${POOLS}', expected the pool ${POOL_ID} the parent created" >&2
    exit 1
    ;;
esac
RESOURCE_ID="$(aws apigateway get-resources --region "${REGION}" --rest-api-id "${API_ID}" --query "items[?path=='/guarded'].id" --output text)"
AUTH_TYPE="$(aws apigateway get-method --region "${REGION}" --rest-api-id "${API_ID}" --resource-id "${RESOURCE_ID}" --http-method GET --query authorizationType --output text)"
if [ "${AUTH_TYPE}" != "COGNITO_USER_POOLS" ]; then
  echo "FAIL: #9910: GET /guarded is authorized by ${AUTH_TYPE}, expected COGNITO_USER_POOLS" >&2
  exit 1
fi
node "${LOCAL_DIST}" destroy "${NESTED_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for role in ${NESTED_ROLES}; do
  assert_gone "role ${role} still exists after destroy" aws iam get-role --role-name "${role}"
done
for f in aliased tick; do
  assert_gone "function ${NESTED_STACK}-${f} still exists after destroy" aws lambda get-function --region "${REGION}" --function-name "${NESTED_STACK}-${f}"
done
assert_gone "API ${API_ID} still exists after destroy" aws apigateway get-rest-api --region "${REGION}" --rest-api-id "${API_ID}"
assert_gone "user pool ${POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${POOL_ID}"
assert_gone "rule ${NESTED_STACK}-hourly still exists after destroy" aws events describe-rule --region "${REGION}" --name "${NESTED_STACK}-hourly"
for p in source from-source; do
  assert_gone "parameter /${NESTED_STACK}/${p} still exists after destroy" aws ssm get-parameter --region "${REGION}" --name "/${NESTED_STACK}/${p}"
done
for record in ${NESTED_RECORDS}; do
  assert_gone "state ${record} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${record}/${REGION}/state.json"
done
echo "    the child read its parent's SSM parameter; alias prod; schedule ENABLED; the API asks the parent's pool; stack gone"

echo "==> Phase 6: destroy ${STACK}"
RECORDS="$(state_prefixes "${STACK}" | tr -d '/')"
case "${RECORDS}" in
  *"${STACK}~"*) ;;
  *)
    echo "FAIL: expected ${STACK} and its nested child among the state records, got: ${RECORDS}" >&2
    exit 1
    ;;
esac
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for q in Alpha Gamma anchor; do
  assert_gone "queue ${STACK}-${q} still exists after destroy" aws sqs get-queue-url --region "${REGION}" --queue-name "${STACK}-${q}"
done
for p in "/${STACK}/summary" "/${STACK}/token" "${FROM_PARENT_NAME}" "${OWN_NAME}" \
  "/${STACK}/zone-a" "/${STACK}/zone-b" "/${STACK}/document" "/${STACK}/looked" "/${STACK}/prod-only" \
  "/${STACK}/raw"; do
  assert_gone "parameter ${p} still exists after destroy" aws ssm get-parameter --region "${REGION}" --name "${p}"
done
login_gone=""
for _ in $(seq 1 12); do
  if gone_probe aws secretsmanager describe-secret --region "${REGION}" --secret-id "${LOGIN_ARN}"; then
    login_gone=yes
    break
  fi
  sleep 5
done
if [ -z "${login_gone}" ]; then
  echo "FAIL: secret ${LOGIN_ARN} still exists after destroy" >&2
  exit 1
fi
aws secretsmanager delete-secret --region "${REGION}" --secret-id "${SOURCE_SECRET_ARN}" --force-delete-without-recovery >/dev/null
SOURCE_SECRET_ARN=""
for p in "/${STACK}/kept" "/${STACK}/child-kept"; do
  ssm_value "${p}" >/dev/null || {
    echo "FAIL: #9902: ${p} has DeletionPolicy Retain in the deployed stack, but the destroy deleted it" >&2
    exit 1
  }
  aws ssm delete-parameter --region "${REGION}" --name "${p}"
  assert_gone "parameter ${p} still exists after its own delete" aws ssm get-parameter --region "${REGION}" --name "${p}"
done
for record in ${RECORDS}; do
  assert_gone "state ${record}/${REGION}/state.json still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${record}/${REGION}/state.json"
done
for f in ${FUNCTIONS}; do
  assert_gone "log group /aws/lambda/${f} exists, so ${f} ran" aws logs describe-log-streams --region "${REGION}" --log-group-name "/aws/lambda/${f}"
done
echo "    queues, parameters and state gone"

trap - EXIT INT TERM
# The state bucket is versioned, so old records stay readable after the destroy.
for record in ${RECORDS} "${SAM_STACK}" ${NESTED_RECORDS}; do
  s3_purge_prefix_versions "${STATE_BUCKET}" "cdkd/${record}/${REGION}/" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "cdkd/${record}/${REGION}/" "language-extensions state teardown of ${record}"
done
echo "[verify] PASS — language-extensions"
