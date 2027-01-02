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
# `--query` with `--output text` runs per page, so count rows, not `length()` or `| [0]`.
count_rows() { # usage: count_rows "<text output of a projection>"
  local n=0 tok
  for tok in $1; do [ "${tok}" = "None" ] || n=$((n + 1)); done
  echo "${n}"
}
only_row() { # usage: only_row "<what>" "<text output>" -- the single row, or FAIL
  local n tok
  n="$(count_rows "$2")"
  if [ "${n}" != "1" ]; then
    echo "FAIL: expected exactly one ${1}, found ${n}: $2" >&2
    exit 1
  fi
  for tok in $2; do [ "${tok}" = "None" ] || { echo "${tok}"; return 0; }; done
}

cd "$(dirname "$0")"

STACK="CdkdApigwStagePropsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
API_NAME="cdkd-stage-props-api"
STAGE_NAME="live"
LOG_GROUP_NAME="cdkd-stage-props-logs"
# API Gateway creates this canary access-log group itself; the stack never owns it.
CANARY_LOG_GROUP_NAME="${LOG_GROUP_NAME}/Canary"
CERT_DESCRIPTION="cdkd-stage-props-cert"
DESC_SECRET_NAME="cdkd-stage-props-desc-secret" # #7602
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
  fi

  local api_id
  for api_id in $(aws apigateway get-rest-apis --region "${REGION}" \
    --query "items[?name=='${API_NAME}'].id" --output text 2>/dev/null); do
    [ "${api_id}" = "None" ] && continue
    aws apigateway delete-rest-api --region "${REGION}" --rest-api-id "${api_id}" >/dev/null 2>&1
  done

  for cert_id in $(aws apigateway get-client-certificates --region "${REGION}" \
    --query "items[?starts_with(description, '${CERT_DESCRIPTION}')].clientCertificateId" --output text 2>/dev/null); do
    aws apigateway delete-client-certificate --region "${REGION}" \
      --client-certificate-id "${cert_id}" >/dev/null 2>&1
  done

  aws logs delete-log-group --region "${REGION}" --log-group-name "${LOG_GROUP_NAME}" >/dev/null 2>&1
  aws logs delete-log-group --region "${REGION}" --log-group-name "${CANARY_LOG_GROUP_NAME}" >/dev/null 2>&1
  aws secretsmanager delete-secret --region "${REGION}" --secret-id "${DESC_SECRET_NAME}" \
    --force-delete-without-recovery >/dev/null 2>&1
  # A forced secret delete is asynchronous: wait for the name to free up before the next create.
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    aws secretsmanager describe-secret --region "${REGION}" --secret-id "${DESC_SECRET_NAME}" \
      >/dev/null 2>&1 </dev/null || break
    sleep 5
  done

  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # Noncurrent only: this also runs pre-run and from failure traps, where a live state.json may
    # be the only record.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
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

echo "==> Phase 1: deploy (AccessLogSetting + CanarySetting + ClientCertificateId)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

API_ID="$(only_row "REST API named ${API_NAME}" "$(aws apigateway get-rest-apis --region "${REGION}" \
  --query "items[?name=='${API_NAME}'].id" --output text)")"

STAGE_JSON="$(aws apigateway get-stage --region "${REGION}" \
  --rest-api-id "${API_ID}" --stage-name "${STAGE_NAME}")"

ACCESS_ARN="$(printf '%s' "${STAGE_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.accessLogSettings&&j.accessLogSettings.destinationArn)||"")})')"
case "${ACCESS_ARN}" in
  *":log-group:${LOG_GROUP_NAME}")
    echo "    accessLogSettings.destinationArn delivered (${ACCESS_ARN})" ;;
  *)
    echo "FAIL: accessLogSettings.destinationArn expected ...:log-group:${LOG_GROUP_NAME}, got '${ACCESS_ARN}'" >&2
    exit 1
    ;;
esac
ACCESS_FORMAT="$(printf '%s' "${STAGE_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.accessLogSettings&&j.accessLogSettings.format)||"")})')"
case "${ACCESS_FORMAT}" in
  *'$context.requestId'*) echo "    accessLogSettings.format delivered" ;;
  *)
    echo "FAIL: accessLogSettings.format missing \$context.requestId: '${ACCESS_FORMAT}'" >&2
    exit 1
    ;;
esac

CANARY_PCT="$(printf '%s' "${STAGE_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(String((j.canarySettings&&j.canarySettings.percentTraffic)??""))})')"
if [ "${CANARY_PCT}" != "10" ]; then
  echo "FAIL: canarySettings.percentTraffic expected 10, got '${CANARY_PCT}'" >&2
  exit 1
fi
CANARY_OVERRIDE="$(printf '%s' "${STAGE_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.canarySettings&&j.canarySettings.stageVariableOverrides&&j.canarySettings.stageVariableOverrides.flag)||"")})')"
if [ "${CANARY_OVERRIDE}" != "canary" ]; then
  echo "FAIL: canarySettings.stageVariableOverrides.flag expected 'canary', got '${CANARY_OVERRIDE}'" >&2
  exit 1
fi
CANARY_CACHE="$(printf '%s' "${STAGE_JSON}" | jq -r '.canarySettings.useStageCache // empty')"
CANARY_DEP="$(printf '%s' "${STAGE_JSON}" | jq -r '.canarySettings.deploymentId // empty')"
if [ "${CANARY_CACHE}" != "true" ] || [ -z "${CANARY_DEP}" ]; then
  echo "FAIL: issue #7776 baseline — canarySettings useStageCache '${CANARY_CACHE}' deploymentId '${CANARY_DEP}', expected true and a deployment" >&2
  exit 1
fi
echo "    canarySettings delivered (percentTraffic=10, override flag=canary, useStageCache=true, deploymentId=${CANARY_DEP})"
MS_P1="$(printf '%s' "${STAGE_JSON}" | jq -c '.methodSettings["*/*"] | {metricsEnabled, throttlingBurstLimit: (.throttlingBurstLimit | floor), throttlingRateLimit: (.throttlingRateLimit | floor)}')"
if [ "${MS_P1}" != '{"metricsEnabled":true,"throttlingBurstLimit":20,"throttlingRateLimit":10}' ]; then
  echo "FAIL: issue #7869 baseline — the method setting is ${MS_P1}, expected metrics on, burst 20, rate 10" >&2
  exit 1
fi

CERT_ID_LIVE="$(printf '%s' "${STAGE_JSON}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(j.clientCertificateId||"")})')"
if [ -z "${CERT_ID_LIVE}" ]; then
  echo "FAIL: clientCertificateId not attached to the stage" >&2
  exit 1
fi
echo "    clientCertificateId delivered (${CERT_ID_LIVE})"

stage_field() { # usage: stage_field <get-stage json> <field> -> the field as JSON, or ''
  printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];process.stdout.write(v===undefined?"":JSON.stringify(v))})' "$2"
}

DESC_SECRET_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=(JSON.parse(s).resources||{}).DescriptionSecret||{};process.stdout.write(r.physicalId||"")})')"
[ -n "${DESC_SECRET_ID}" ] || { echo "FAIL: issue #7602 — no DescriptionSecret record in ${STATE_KEY}" >&2; exit 1; }
DESC_SECRET="$(aws secretsmanager get-secret-value --region "${REGION}" --secret-id "${DESC_SECRET_ID}" \
  --query SecretString --output text)"
[ "${#DESC_SECRET}" -ge 20 ] || { echo "FAIL: issue #7602 — the generated secret is unreadable or short" >&2; exit 1; }
DESC_P1="$(stage_field "${STAGE_JSON}" description)"
if [ "${DESC_P1}" != "\"cdkd-7538-stage-description-${DESC_SECRET}\"" ]; then
  echo "FAIL: issue #7602 — the stage description does not embed the resolved secret" >&2
  exit 1
fi
echo "    description delivered with the resolved secret (issue #7602)"

assert_secret_never_persisted() { # usage: assert_secret_never_persisted <phase>
  local versions key vid hits=0 count=0 body
  body="$(mktemp)"
  versions="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}/" \
    --query 'Versions[].[Key,VersionId]' --output text)" || return 1 # set -e then fails the run
  while IFS=$'\t' read -r key vid; do
    [ -n "${key}" ] && [ "${key}" != "None" ] || continue
    count=$((count + 1))
    local args=(--bucket "${STATE_BUCKET}" --key "${key}")
    # An unversioned bucket lists its one version as "null".
    [ -n "${vid}" ] && [ "${vid}" != "null" ] && [ "${vid}" != "None" ] && args+=(--version-id "${vid}")
    # Read to a file and check rc: piping into `grep -q` can SIGPIPE the reader under pipefail.
    aws s3api get-object "${args[@]}" "${body}" >/dev/null </dev/null \
      || { echo "FAIL: issue #7602 — ${1}: could not read ${key} (version ${vid})" >&2; rm -f "${body}"; exit 1; }
    if grep -qF -- "${DESC_SECRET}" "${body}"; then
      echo "FAIL: issue #7602 — ${1}: ${key} (version ${vid}) holds the secret in plain text" >&2
      hits=$((hits + 1))
    fi
  done <<<"${versions}"
  rm -f "${body}"
  [ "${count}" -gt 0 ] || { echo "FAIL: issue #7602 — ${1}: no object under cdkd/${STACK}/ to check" >&2; exit 1; }
  [ "${hits}" -eq 0 ] || exit 1
  echo "    ${1}: ${count} object version(s) under cdkd/${STACK}/ hold no plaintext (issue #7602)"
}
assert_secret_never_persisted "phase 1"
# Never print the description: it holds the secret.
if [ "$(stage_field "${STAGE_JSON}" tracingEnabled)" != "true" ]; then
  echo "FAIL: tracingEnabled not delivered: $(stage_field "${STAGE_JSON}" tracingEnabled)" >&2
  exit 1
fi
echo "    tracingEnabled + description delivered"

unnamed_stage_record() { # prints "<output name> <physicalId> <provisionedBy>"
  local state_json
  state_json="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet)" \
    || { echo "FAIL: issue #7366 — could not read the state file ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${state_json}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=(j.resources||{}).UnnamedStage||{};process.stdout.write([(j.outputs||{}).UnnamedStageName||"<none>",r.physicalId||"<none>",r.provisionedBy||"<absent>"].join(" "))})'
}
UNNAMED_REC="$(unnamed_stage_record)" || exit 1
read -r UNNAMED_STAGE UNNAMED_PHYSICAL UNNAMED_BY <<<"${UNNAMED_REC}"
if ! [[ "${UNNAMED_STAGE}" =~ ^${STACK}-UnnamedStage-[0-9a-f]{12}$ ]]; then
  echo "FAIL: issue #7366 — the unnamed stage's Ref is '${UNNAMED_STAGE}', not a name generated as ${STACK}-UnnamedStage-<12 hex>" >&2
  exit 1
fi
if [ "${UNNAMED_PHYSICAL}" != "${UNNAMED_STAGE}" ] || [ "${UNNAMED_BY}" != "sdk" ]; then
  echo "FAIL: issue #7366 — the unnamed stage's record is physicalId='${UNNAMED_PHYSICAL}' provisionedBy='${UNNAMED_BY}', expected '${UNNAMED_STAGE}' via sdk" >&2
  exit 1
fi
UNNAMED_LIVE="$(aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" \
  --stage-name "${UNNAMED_STAGE}" --query stageName --output text)" \
  || { echo "FAIL: get-stage ${UNNAMED_STAGE} failed" >&2; exit 1; }
if [ "${UNNAMED_LIVE}" != "${UNNAMED_STAGE}" ]; then
  echo "FAIL: issue #7366 — get-stage returned '${UNNAMED_LIVE}', not '${UNNAMED_STAGE}'" >&2
  exit 1
fi
echo "    unnamed stage created as ${UNNAMED_STAGE} via the SDK provider (issue #7366)"

UNNAMED_JSON="$(aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" \
  --stage-name "${UNNAMED_STAGE}")"
UNNAMED_CERT="$(printf '%s' "${UNNAMED_JSON}" | jq -r '.clientCertificateId // empty')"
UNNAMED_CANARY_DEP="$(printf '%s' "${UNNAMED_JSON}" | jq -r '.canarySettings.deploymentId // empty')"
if [ -z "${UNNAMED_CERT}" ] || [ -z "${UNNAMED_CANARY_DEP}" ]; then
  echo "FAIL: issue #7538 baseline — the unnamed stage holds cert '${UNNAMED_CERT}' and canary deployment '${UNNAMED_CANARY_DEP}', expected both" >&2
  exit 1
fi
echo "    unnamed stage holds its certificate ${UNNAMED_CERT} and canary deployment ${UNNAMED_CANARY_DEP}"

member_access_log() { # usage: member_access_log -> the member stage's accessLogSettings, compact JSON
  aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" --stage-name member \
    | jq -c '.accessLogSettings // empty'
}
MEMBER_LOG_P1="$(member_access_log)"
case "${MEMBER_LOG_P1}" in
  *'"destinationArn":'*'"format":'*|*'"format":'*'"destinationArn":'*)
    echo "    member stage access log delivered (issue #7943 baseline)" ;;
  *) echo "FAIL: issue #7943 baseline — the member stage's accessLogSettings is '${MEMBER_LOG_P1}', expected destinationArn and format" >&2; exit 1 ;;
esac

FILL_LIVE="$(aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" \
  --stage-name canaryfill | jq -c '{stage: .deploymentId, canary: .canarySettings.deploymentId, pct: .canarySettings.percentTraffic}')" \
  || { echo "FAIL: issue #8647 — get-stage canaryfill failed" >&2; exit 1; }
FILL_STAGE_DEP="$(printf '%s' "${FILL_LIVE}" | jq -r '.stage // empty')"
if [ -z "${FILL_STAGE_DEP}" ] \
  || [ "$(printf '%s' "${FILL_LIVE}" | jq -r '.canary // empty')" != "${FILL_STAGE_DEP}" ] \
  || [ "$(printf '%s' "${FILL_LIVE}" | jq -r '.pct // empty | floor')" != "10" ]; then
  echo "FAIL: issue #8647 — the canaryfill stage reads ${FILL_LIVE}, expected its canary at 10% on the stage's own deployment" >&2
  exit 1
fi
FILL_RECORD="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet \
  | jq -c '.resources.CanaryFillStage.properties.CanarySetting')" \
  || { echo "FAIL: issue #8647 — could not read the state file ${STATE_KEY}" >&2; exit 1; }
if [ "$(printf '%s' "${FILL_RECORD}" | jq -r 'if type == "object" then has("DeploymentId") else "absent" end')" != "false" ]; then
  echo "FAIL: issue #8647 — the CanaryFillStage record's CanarySetting is ${FILL_RECORD}, expected the template's block without DeploymentId" >&2
  exit 1
fi
echo "    canaryfill stage's canary created on the stage's deployment ${FILL_STAGE_DEP}; record keeps the template's block (issue #8647)"

stage_docs() { # usage: stage_docs <stage name> -> its documentationVersion, or ''
  aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" --stage-name "$1" \
    | jq -r '.documentationVersion // empty'
}
DOCS_P1="$(stage_docs "${STAGE_NAME}") $(stage_docs "${UNNAMED_STAGE}")"
if [ "${DOCS_P1}" != "docs-main docs-unnamed" ]; then
  echo "FAIL: issue #10009 baseline — the stages hold documentation versions '${DOCS_P1}', expected 'docs-main docs-unnamed'" >&2
  exit 1
fi
echo "    both stages hold their documentation versions (issue #10009 baseline)"

echo "==> Phase 1: drift read-back (expect no drift)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    drift clean after deploy"

echo "==> Phase 2: re-deploy removing AccessLogSetting + ClientCertificateId + TracingEnabled + Description, canary 10 -> 25, override key dropped"
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  || { echo "FAIL: issue #7776 / #7943 — the phase-2 deploy dropping the kept canary's DeploymentId and UseStageCache, and the member stage's access-log Format, failed (CloudFormation keeps all three and succeeds)" >&2; exit 1; }

MEMBER_LOG_P2="$(member_access_log)"
if [ "${MEMBER_LOG_P2}" != "${MEMBER_LOG_P1}" ]; then
  echo "FAIL: issue #7943 — the member stage's accessLogSettings after Format was dropped is '${MEMBER_LOG_P2}', expected '${MEMBER_LOG_P1}' kept (CloudFormation keeps it)" >&2
  exit 1
fi
echo "    member stage access-log Format kept after its removal (issue #7943)"

STAGE_JSON_P2="$(aws apigateway get-stage --region "${REGION}" \
  --rest-api-id "${API_ID}" --stage-name "${STAGE_NAME}")"

ACCESS_P2="$(stage_field "${STAGE_JSON_P2}" accessLogSettings)"
if [ "${ACCESS_P2}" != "$(stage_field "${STAGE_JSON}" accessLogSettings)" ]; then
  echo "FAIL: issue #7538 — accessLogSettings changed by its removal: '${ACCESS_P2}' (CloudFormation keeps it)" >&2
  exit 1
fi
echo "    accessLogSettings kept (issue #7538)"

CERT_P2="$(stage_field "${STAGE_JSON_P2}" clientCertificateId)"
if [ "${CERT_P2}" != "\"${CERT_ID_LIVE}\"" ]; then
  echo "FAIL: issue #7538 — clientCertificateId '${CERT_P2}' after its removal, expected ${CERT_ID_LIVE} kept (CloudFormation keeps it)" >&2
  exit 1
fi
echo "    clientCertificateId kept attached (issue #7538)"

if [ "$(stage_field "${STAGE_JSON_P2}" tracingEnabled)" != "true" ] \
  || [ "$(stage_field "${STAGE_JSON_P2}" description)" != "${DESC_P1}" ]; then
  # Never print the description: it holds the secret.
  echo "FAIL: issue #7538 — tracingEnabled / description reset by their removal: tracingEnabled $(stage_field "${STAGE_JSON_P2}" tracingEnabled) (CloudFormation keeps both)" >&2
  exit 1
fi
echo "    tracingEnabled + description kept (issue #7538)"

assert_secret_never_persisted "phase 2"
STAGE_MASKED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=(JSON.parse(s).resources||{}).Stage||{};process.stdout.write(JSON.stringify(r.observedMaskedLeaves||[]))})')"
case "${STAGE_MASKED}" in
  *'["Description"]'*) echo "    the kept description is a named masked position (issue #7602)" ;;
  *) echo "FAIL: issue #7602 — the Stage record names no masked Description: ${STAGE_MASKED}" >&2; exit 1 ;;
esac

CANARY_PCT_P2="$(printf '%s' "${STAGE_JSON_P2}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(String((j.canarySettings&&j.canarySettings.percentTraffic)??""))})')"
if [ "${CANARY_PCT_P2}" != "25" ]; then
  echo "FAIL: canarySettings.percentTraffic expected 25 after update, got '${CANARY_PCT_P2}'" >&2
  exit 1
fi
CANARY_OVERRIDE_P2="$(printf '%s' "${STAGE_JSON_P2}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.canarySettings&&j.canarySettings.stageVariableOverrides&&j.canarySettings.stageVariableOverrides.flag)||"")})')"
if [ "${CANARY_OVERRIDE_P2}" != "canary" ]; then
  echo "FAIL: issue #7869 — canary stageVariableOverrides.flag '${CANARY_OVERRIDE_P2}' after its key was dropped, expected 'canary' kept (CloudFormation keeps it)" >&2
  exit 1
fi
MS_P2="$(printf '%s' "${STAGE_JSON_P2}" | jq -c '.methodSettings["*/*"] | {metricsEnabled, throttlingBurstLimit: (.throttlingBurstLimit | floor), throttlingRateLimit: (.throttlingRateLimit | floor)}')"
if [ "${MS_P2}" != '{"metricsEnabled":true,"throttlingBurstLimit":20,"throttlingRateLimit":11}' ]; then
  echo "FAIL: issue #7869 — the method setting after its members were dropped is ${MS_P2}, expected metricsEnabled true and throttlingBurstLimit 20 kept, rate limit 11 (CloudFormation keeps dropped members)" >&2
  exit 1
fi
echo "    canary updated in place (percentTraffic=25, dropped override key kept); dropped method-setting members kept (issue #7869)"
CANARY_CACHE_P2="$(printf '%s' "${STAGE_JSON_P2}" | jq -r '.canarySettings.useStageCache // empty')"
CANARY_DEP_P2="$(printf '%s' "${STAGE_JSON_P2}" | jq -r '.canarySettings.deploymentId // empty')"
if [ "${CANARY_CACHE_P2}" != "true" ] || [ "${CANARY_DEP_P2}" != "${CANARY_DEP}" ]; then
  echo "FAIL: issue #7776 — canary members dropped while the block stays were changed: useStageCache '${CANARY_CACHE_P2}' (expected true), deploymentId '${CANARY_DEP_P2}' (expected ${CANARY_DEP}; CloudFormation keeps both)" >&2
  exit 1
fi
echo "    canary DeploymentId + UseStageCache kept after their removal (issue #7776)"

UNNAMED_REC_P2="$(unnamed_stage_record)" || exit 1
read -r UNNAMED_STAGE_P2 _ _ <<<"${UNNAMED_REC_P2}"
if [ "${UNNAMED_STAGE_P2}" != "${UNNAMED_STAGE}" ]; then
  echo "FAIL: issue #7366 — the redeploy moved the unnamed stage's name '${UNNAMED_STAGE}' -> '${UNNAMED_STAGE_P2}'" >&2
  exit 1
fi
aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" \
  --stage-name "${UNNAMED_STAGE}" >/dev/null \
  || { echo "FAIL: issue #7366 — the unnamed stage ${UNNAMED_STAGE} is gone after the redeploy" >&2; exit 1; }
echo "    unnamed stage kept its generated name across the redeploy"

DOCS_P2="$(stage_docs "${STAGE_NAME}")"
if [ "${DOCS_P2}" != "docs-main" ]; then
  echo "FAIL: issue #10009 — documentationVersion '${DOCS_P2}' after its removal, expected docs-main kept while the version stays (CloudFormation keeps it)" >&2
  exit 1
fi
echo "    documentationVersion kept while its version stays (issue #10009)"

echo "==> Phase 2: drift read-back (expect no drift over the kept values)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    drift clean after update"

echo "==> Phase 2c: re-deploy removing CanarySetting, flag variable main -> removal"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  || { echo "FAIL: issue #7943 — the phase-2c deploy emptying the member stage's AccessLogSetting block failed (CloudFormation keeps both members and succeeds)" >&2; exit 1; }
MEMBER_LOG_P2C="$(member_access_log)"
if [ "${MEMBER_LOG_P2C}" != "${MEMBER_LOG_P1}" ]; then
  echo "FAIL: issue #7943 — the member stage's accessLogSettings after its block was emptied is '${MEMBER_LOG_P2C}', expected '${MEMBER_LOG_P1}' kept (CloudFormation keeps both members)" >&2
  exit 1
fi
echo "    member stage access log kept with its block emptied (issue #7943)"
STAGE_JSON_P2C="$(aws apigateway get-stage --region "${REGION}" \
  --rest-api-id "${API_ID}" --stage-name "${STAGE_NAME}")"
FLAG_P2C="$(stage_field "${STAGE_JSON_P2C}" variables)"
if [ "${FLAG_P2C}" != '{"flag":"removal"}' ]; then
  echo "FAIL: the companion change did not land: variables '${FLAG_P2C}', expected flag=removal" >&2
  exit 1
fi
CANARY_P2C="$(stage_field "${STAGE_JSON_P2C}" canarySettings)"
if [ -z "${CANARY_P2C}" ] || [ "${CANARY_P2C}" != "$(stage_field "${STAGE_JSON_P2}" canarySettings)" ]; then
  echo "FAIL: issue #7538 — canarySettings changed by its removal: '${CANARY_P2C}' (CloudFormation keeps it)" >&2
  exit 1
fi
echo "    canarySettings kept (issue #7538), companion variable change applied"
echo "==> Phase 2c: drift read-back (expect no drift)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    drift clean after the canary removal"

echo "==> Phase 2d: re-deploy removing the unnamed stage's certificate + canary deployment with their references"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_REFERENT_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
UNNAMED_JSON_P2D="$(aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" \
  --stage-name "${UNNAMED_STAGE}")"
UNNAMED_REFS_P2D="$(printf '%s' "${UNNAMED_JSON_P2D}" | jq -c '[(.clientCertificateId // "" | length), (.canarySettings == null)]')"
if [ "${UNNAMED_REFS_P2D}" != "[0,true]" ]; then
  echo "FAIL: issue #7538 — the unnamed stage still holds a certificate or canary ([certificate id length, no canary] = ${UNNAMED_REFS_P2D}) after both referents left the stack" >&2
  exit 1
fi
assert_gone "issue #7538 — certificate ${UNNAMED_CERT} still exists after its removal" \
  aws apigateway get-client-certificate --region "${REGION}" --client-certificate-id "${UNNAMED_CERT}"
assert_gone "issue #7538 — canary deployment ${UNNAMED_CANARY_DEP} still exists after its removal" \
  aws apigateway get-deployment --region "${REGION}" --rest-api-id "${API_ID}" --deployment-id "${UNNAMED_CANARY_DEP}"
echo "    unnamed stage detached; its certificate and canary deployment deleted (issue #7538)"

if [ -n "$(stage_docs "${UNNAMED_STAGE}")" ]; then
  echo "FAIL: issue #10009 — the unnamed stage still holds a documentation version after it left the stack" >&2
  exit 1
fi
assert_gone "issue #10009 — documentation version docs-unnamed still exists after its removal" \
  aws apigateway get-documentation-version --region "${REGION}" --rest-api-id "${API_ID}" --documentation-version docs-unnamed
echo "    unnamed stage detached; its documentation version deleted (issue #10009)"

echo "==> Phase 2e: re-deploy removing the client certificate + documentation version the main stage still holds"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_REFERENT_REMOVAL=true CDKD_TEST_CERT_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
MAIN_CERT_P2E="$(aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" \
  --stage-name "${STAGE_NAME}" | jq -r '.clientCertificateId // ""')"
if [ -n "${MAIN_CERT_P2E}" ]; then
  echo "FAIL: issue #7538 — stage ${STAGE_NAME} still holds certificate '${MAIN_CERT_P2E}' after the certificate left the stack" >&2
  exit 1
fi
assert_gone "issue #7538 — certificate ${CERT_ID_LIVE} still exists after its removal" \
  aws apigateway get-client-certificate --region "${REGION}" --client-certificate-id "${CERT_ID_LIVE}"
echo "    stage ${STAGE_NAME} detached; its kept certificate deleted (issue #7538)"
if [ -n "$(stage_docs "${STAGE_NAME}")" ]; then
  echo "FAIL: issue #10009 — stage ${STAGE_NAME} still holds a documentation version after it left the stack" >&2
  exit 1
fi
assert_gone "issue #10009 — documentation version docs-main still exists after its removal" \
  aws apigateway get-documentation-version --region "${REGION}" --rest-api-id "${API_ID}" --documentation-version docs-main
echo "    stage ${STAGE_NAME} detached; its kept documentation version deleted (issue #10009)"
echo "==> Phase 2e: drift read-back (expect no drift)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    drift clean after the certificate removal"

echo "==> Phase 2b: out-of-band ApiKeyRequired on the method + the stage's declared tag changed (expect drift on both)"
ROOT_ID="$(only_row "root resource of ${API_ID}" "$(aws apigateway get-resources --region "${REGION}" --rest-api-id "${API_ID}" \
  --query "items[?path=='/'].id" --output text)")"
aws apigateway update-method --region "${REGION}" --rest-api-id "${API_ID}" \
  --resource-id "${ROOT_ID}" --http-method GET \
  --patch-operations op=replace,path=/apiKeyRequired,value=true >/dev/null
aws apigateway tag-resource --region "${REGION}" \
  --resource-arn "arn:aws:apigateway:${REGION}::/restapis/${API_ID}/stages/${STAGE_NAME}" \
  --tags cdkdIntegStage=changed-out-of-band
DRIFT_RC=0
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || DRIFT_RC=$?
if [ "${DRIFT_RC}" != "1" ]; then
  echo "FAIL: drift after the out-of-band change exited ${DRIFT_RC}, expected 1: ${DRIFT_OUT}" >&2
  exit 1
fi
drift_paths() { # usage: drift_paths <type>
  printf '%s' "${DRIFT_OUT}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);const t=process.argv[1];process.stdout.write(r.flatMap(x=>x.drifted||[]).filter(d=>d.type===t).flatMap(d=>(d.changes||[]).map(c=>c.path)).join(","))})' "$1"
}
METHOD_PATHS="$(drift_paths AWS::ApiGateway::Method)"
STAGE_PATHS="$(drift_paths AWS::ApiGateway::Stage)"
case ",${METHOD_PATHS}," in
  *,ApiKeyRequired,*) echo "    method ApiKeyRequired drift reported" ;;
  *) echo "FAIL: no ApiKeyRequired drift on the method (paths: '${METHOD_PATHS}'): ${DRIFT_OUT}" >&2; exit 1 ;;
esac
case ",${STAGE_PATHS}," in
  *,Tags*) echo "    stage Tags drift reported" ;;
  *) echo "FAIL: no Tags drift on the stage (paths: '${STAGE_PATHS}'): ${DRIFT_OUT}" >&2; exit 1 ;;
esac

assert_secret_never_persisted "phases 2c-2e"

echo "==> Phase 2f: re-deploy dropping the member stage's canary DeploymentId and removing that deployment (expect exit 2)"
MEMBER_DEP="$(aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" \
  --stage-name member | jq -r '.canarySettings.deploymentId // empty')"
[ -n "${MEMBER_DEP}" ] || { echo "FAIL: issue #7784 baseline — stage member has no canary deployment" >&2; exit 1; }
P2F_RC=0
P2F_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_REFERENT_REMOVAL=true CDKD_TEST_CERT_REMOVAL=true \
  CDKD_TEST_MEMBER_CANARY_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || P2F_RC=$?
if [ "${P2F_RC}" != "2" ]; then
  echo "FAIL: issue #7784 — the phase-2f deploy exited ${P2F_RC}, expected 2 (the canary deployment's delete refused): ${P2F_OUT}" >&2
  exit 1
fi
case "${P2F_OUT}" in
  *"declare CanarySetting.DeploymentId to a deployment that stays in the stack"*) ;;
  *) echo "FAIL: issue #7784 — the refusal names no working remedy: ${P2F_OUT}" >&2; exit 1 ;;
esac
case "${P2F_OUT}" in
  *"empty value"*) echo "FAIL: issue #7784 — the canary remedy still asks for an empty value: ${P2F_OUT}" >&2; exit 1 ;;
esac
aws apigateway get-deployment --region "${REGION}" --rest-api-id "${API_ID}" --deployment-id "${MEMBER_DEP}" >/dev/null \
  || { echo "FAIL: issue #7784 — the canary deployment ${MEMBER_DEP} is gone, though the stage still serves it" >&2; exit 1; }
if [ "$(aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" --stage-name member \
  | jq -r '.canarySettings.deploymentId // empty')" != "${MEMBER_DEP}" ]; then
  echo "FAIL: issue #7784 — stage member's canary moved off ${MEMBER_DEP}" >&2
  exit 1
fi
echo "    canary deployment delete refused with a working remedy; deployment and canary kept (issue #7784)"

echo "==> Phase 2g: re-deploy removing the member stage's CanarySetting block (expect exit 0, deployment deleted)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_REFERENT_REMOVAL=true CDKD_TEST_CERT_REMOVAL=true \
  CDKD_TEST_MEMBER_CANARY_REMOVAL=true CDKD_TEST_MEMBER_CANARY_BLOCK_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  || { echo "FAIL: issue #7784 — removing the CanarySetting block (the remedy) did not let the deploy succeed" >&2; exit 1; }
assert_gone "issue #7784 — canary deployment ${MEMBER_DEP} still exists after the remedy" \
  aws apigateway get-deployment --region "${REGION}" --rest-api-id "${API_ID}" --deployment-id "${MEMBER_DEP}"
if [ -n "$(aws apigateway get-stage --region "${REGION}" --rest-api-id "${API_ID}" --stage-name member \
  | jq -r '.canarySettings.deploymentId // empty')" ]; then
  echo "FAIL: issue #7784 — stage member still has a canary after the remedy" >&2
  exit 1
fi
MEMBER_OBSERVED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet \
  | jq -c '.resources.MemberCanaryStage.observedProperties // "absent"')"
case "${MEMBER_OBSERVED}" in
  *CanarySetting*) echo "FAIL: issue #7784 — the recorded baseline still holds the detached canary: ${MEMBER_OBSERVED}" >&2; exit 1 ;;
  '"absent"') echo "FAIL: issue #7784 — the member stage record has no observed baseline to check" >&2; exit 1 ;;
esac
echo "    remedy applied: canary detached, deployment deleted, baseline holds no canary (issue #7784)"

assert_secret_never_persisted "phases 2f-2g"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  || { echo "FAIL: destroy failed" >&2; exit 1; }

API_LEFT="$(aws apigateway get-rest-apis --region "${REGION}" \
  --query "items[?name=='${API_NAME}'].id" --output text)"
API_LEFT="$(count_rows "${API_LEFT}")"
if [ "${API_LEFT}" != "0" ]; then
  echo "FAIL: REST API still present after destroy (count=${API_LEFT})" >&2
  exit 1
fi
CERT_LEFT="$(aws apigateway get-client-certificates --region "${REGION}" \
  --query "items[?starts_with(description, '${CERT_DESCRIPTION}')].clientCertificateId" --output text)"
CERT_LEFT="$(count_rows "${CERT_LEFT}")"
if [ "${CERT_LEFT}" != "0" ]; then
  echo "FAIL: client certificate still present after destroy (count=${CERT_LEFT})" >&2
  exit 1
fi
LG_LEFT="$(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "${LOG_GROUP_NAME}" \
  --query "logGroups[?logGroupName=='${LOG_GROUP_NAME}'].logGroupName" --output text)"
LG_LEFT="$(count_rows "${LG_LEFT}")"
if [ "${LG_LEFT}" != "0" ]; then
  echo "FAIL: log group still present after destroy (count=${LG_LEFT})" >&2
  exit 1
fi
echo "    REST API, client certificate, and log group all gone"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"
# Secrets Manager keeps a deleted secret describable for minutes, so poll.
SECRET_GONE=0
for _ in $(seq 1 60); do
  if gone_probe aws secretsmanager describe-secret --region "${REGION}" --secret-id "${DESC_SECRET_NAME}"; then
    SECRET_GONE=1
    break
  fi
  sleep 10
done
if [ "${SECRET_GONE}" != "1" ]; then
  echo "FAIL: secret ${DESC_SECRET_NAME} still exists 10 minutes after destroy" >&2
  exit 1
fi
echo "    description secret gone"

echo "==> Final teardown + state-version sweep"
aws logs describe-log-streams --region "${REGION}" --log-group-name "${CANARY_LOG_GROUP_NAME}" >/dev/null \
  || { echo "FAIL: canary access-log group ${CANARY_LOG_GROUP_NAME} does not exist before cleanup (the gone-check below would be vacuous)" >&2; exit 1; }
cleanup
assert_gone "canary access-log group ${CANARY_LOG_GROUP_NAME} still exists after cleanup" \
  aws logs describe-log-streams --region "${REGION}" --log-group-name "${CANARY_LOG_GROUP_NAME}"
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "apigw-stage-props state teardown"

echo "[verify] PASS — ApiGateway Stage backfilled props: create delivery, unnamed stage generated name (#7366), removals CloudFormation keeps (#7538) + per-key remove, drift read-back, and destroy all verified"
