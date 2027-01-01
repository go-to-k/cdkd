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

. ../s3-versions.sh

STACK="CdkdDriftOlderReleaseBaseline"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# Must stay a release that reads back none of the properties Phase 1 checks.
OLD_CDKD_VERSION="${OLD_CDKD_VERSION:-0.322.1}"
OLD_TMPDIR=""
WORK_DIR=""

run_drift() { # usage: run_drift <json file>
  local rc
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --json >"$1" 2>"$1.err"
  rc=$?
  set -e
  echo "${rc}"
}

drifted_paths() { # usage: drifted_paths <json file>
  jq -er '[.[] | .drifted[]? | .logicalId as $id | .changes[]? | "\($id).\(.path)"] | sort | join(" ")' "$1"
}

assert_drift() { # usage: assert_drift "<phase>" "<expected rc>" "<expected paths>"
  local file="${WORK_DIR}/drift-$(tr -c 'a-zA-Z0-9' '-' <<<"$1").json" rc paths
  rc="$(run_drift "${file}")"
  paths="$(drifted_paths "${file}")" || {
    echo "FAIL: $1: drift --json is not readable (rc ${rc})" >&2
    cat "${file}" "${file}.err" >&2
    exit 1
  }
  if [ "${rc}" != "$2" ] || [ "${paths}" != "$3" ]; then
    echo "FAIL: $1: drift exited ${rc} naming [${paths}]; expected exit $2 naming [$3]" >&2
    cat "${file}.err" >&2
    exit 1
  fi
  echo "    $1: drift exit ${rc} [${paths}]"
}

refresh() { # usage: refresh "<phase>"
  local rc=0
  node "${LOCAL_DIST}" state refresh-observed "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --yes >"${WORK_DIR}/refresh.txt" 2>&1 || rc=$?
  if [ "${rc}" != "0" ]; then
    echo "FAIL: $1: state refresh-observed exited ${rc}" >&2
    tail -20 "${WORK_DIR}/refresh.txt" >&2
    exit 1
  fi
}

revert() {
  node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
}

method_field() { # usage: method_field <verb> <field>
  aws apigateway get-method --region "${REGION}" --rest-api-id "${API_ID}" --resource-id "${ROOT_ID}" \
    --http-method "$1" --query "$2" --output text
}

patch_method() { # usage: patch_method <verb> <path> <value>
  aws apigateway update-method --region "${REGION}" --rest-api-id "${API_ID}" --resource-id "${ROOT_ID}" \
    --http-method "$1" --patch-operations "op=replace,path=$2,value=$3" >/dev/null
}

recorded() { # usage: recorded <jq filter over .resources>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c ".resources | $1"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # No record holds the topic between Phase 7's orphan and its import.
  if [ -n "${TOPIC_ARN:-}" ]; then aws sns delete-topic --region "${REGION}" --topic-arn "${TOPIC_ARN}" >/dev/null 2>&1; fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  if [ -n "${WORK_DIR:-}" ]; then rm -rf "${WORK_DIR}"; fi
  if [ -n "${OLD_TMPDIR:-}" ]; then rm -rf "${OLD_TMPDIR}"; fi
  set -eu
}

TOPIC_ARN=""
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup
WORK_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy with cdkd ${OLD_CDKD_VERSION}"
OLD_TMPDIR="$(mktemp -d)"
(cd "${OLD_TMPDIR}" && npm init -y >/dev/null && npm install --silent "@go-to-k/cdkd@${OLD_CDKD_VERSION}" >/dev/null)
node "${OLD_TMPDIR}/node_modules/@go-to-k/cdkd/dist/cli.js" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
API_ID="$(recorded '.Api.physicalId' | jq -r .)"
ROOT_ID="$(aws apigateway get-resources --region "${REGION}" --rest-api-id "${API_ID}" --query 'items[0].id' --output text)"
GATEWAY_ID="$(recorded '.Gateway.physicalId' | jq -r .)"
APP_ID="$(recorded '.App.physicalId' | jq -r .)"
PREMISE="$(recorded '[(.Get.observedProperties | has("HttpMethod"), has("ApiKeyRequired"), has("RequestValidatorId"), has("RequestParameters")), (.Gateway.observedProperties | has("Tags")), (.Env | .provisionedBy, (.observedProperties | has("EnvironmentId")))]')"
if [ "${PREMISE}" != '[true,false,false,false,false,"cc-api",true]' ]; then
  echo "FAIL: Phase 1 premise: the older release recorded ${PREMISE}" >&2
  exit 1
fi

echo "==> Phase 2: an untouched stack is clean, the environment's read-only id included (#9921)"
assert_drift "Phase 2" 0 ""

echo "==> Phase 3: edits at properties the snapshot lacks are drift (#9920)"
patch_method GET /apiKeyRequired false
patch_method POST /requestValidatorId ""
aws apigateway update-method --region "${REGION}" --rest-api-id "${API_ID}" --resource-id "${ROOT_ID}" --http-method POST \
  --patch-operations "op=replace,path=/requestParameters/method.request.querystring.q,value=false" \
  "op=add,path=/requestParameters/method.request.querystring.x,value=true" >/dev/null
aws ec2 create-tags --region "${REGION}" --resources "${GATEWAY_ID}" --tags Key=team,Value=b Key=extra,Value=x
assert_drift "Phase 3" 1 "Gateway.Tags Get.ApiKeyRequired Post.RequestParameters.method.request.querystring.q Post.RequestValidatorId"

echo "==> Phase 4: --revert restores them"
revert
if [ "$(method_field GET apiKeyRequired)" != "True" ] || [ "$(method_field POST requestValidatorId)" = "None" ]; then
  echo "FAIL: Phase 4: --revert left the API key requirement or the validator off" >&2
  exit 1
fi
PARAMETERS="$(aws apigateway get-method --region "${REGION}" --rest-api-id "${API_ID}" --resource-id "${ROOT_ID}" \
  --http-method POST --query requestParameters --output json | jq -cS .)"
if [ "${PARAMETERS}" != '{"method.request.querystring.q":true,"method.request.querystring.x":true}' ]; then
  echo "FAIL: Phase 4: the request parameters are ${PARAMETERS} after --revert (want q restored, x kept)" >&2
  exit 1
fi
GATEWAY_TAGS="$(aws ec2 describe-tags --region "${REGION}" --filters "Name=resource-id,Values=${GATEWAY_ID}" --query 'Tags[].[Key,Value]' --output json | jq -c .)"
if [ "${GATEWAY_TAGS}" != '[["team","a"]]' ]; then
  echo "FAIL: Phase 4: the gateway tags are ${GATEWAY_TAGS} after --revert (want team=a alone)" >&2
  exit 1
fi
assert_drift "Phase 4" 0 ""

echo "==> Phase 5: --accept records the edit"
aws ec2 create-tags --region "${REGION}" --resources "${GATEWAY_ID}" --tags Key=team,Value=c
assert_drift "Phase 5a" 1 "Gateway.Tags"
node "${LOCAL_DIST}" drift "${STACK}" --accept --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
assert_drift "Phase 5b" 0 ""

echo "==> Phase 6: a deploy that changes another property keeps the edit reported"
patch_method PUT /apiKeyRequired false
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ "$(recorded '.Put.properties.Integration.TimeoutInMillis')" != "9000" ]; then
  echo "FAIL: Phase 6 premise: the deploy did not update the PUT method" >&2
  exit 1
fi
assert_drift "Phase 6" 1 "Put.ApiKeyRequired"
revert
if [ "$(method_field PUT apiKeyRequired)" != "True" ]; then
  echo "FAIL: Phase 6: --revert left the PUT method's API key requirement off" >&2
  exit 1
fi
assert_drift "Phase 6 after the revert" 0 ""

echo "==> Phase 7: importing another resource keeps the edit reported"
if [ "$(recorded '.Del.observedProperties | has("ApiKeyRequired")')" != "false" ]; then
  echo "FAIL: Phase 7 premise: the DELETE method's snapshot already holds ApiKeyRequired" >&2
  exit 1
fi
patch_method DELETE /apiKeyRequired false
TOPIC_ARN="$(recorded '.Topic.physicalId' | jq -r .)"
node "${LOCAL_DIST}" state orphan "${STACK}" --resource Topic --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --yes
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" import "${STACK}" --resource "Topic=${TOPIC_ARN}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ "$(recorded '.Topic.physicalId' | jq -r .)" != "${TOPIC_ARN}" ]; then
  echo "FAIL: Phase 7 premise: the import did not record the topic" >&2
  exit 1
fi
assert_drift "Phase 7" 1 "Del.ApiKeyRequired"
revert
assert_drift "Phase 7 after the revert" 0 ""

echo "==> Phase 8: state refresh-observed keeps the edit reported"
patch_method GET /apiKeyRequired false
refresh "Phase 8"
assert_drift "Phase 8" 1 "Get.ApiKeyRequired"
revert
if [ "$(method_field GET apiKeyRequired)" != "True" ]; then
  echo "FAIL: Phase 8: --revert left the API key requirement off" >&2
  exit 1
fi
assert_drift "Phase 8 after the revert" 0 ""

echo "==> Phase 9: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "REST API ${API_ID} still exists after destroy" aws apigateway get-rest-api --region "${REGION}" --rest-api-id "${API_ID}"
assert_gone "internet gateway ${GATEWAY_ID} still exists after destroy" aws ec2 describe-internet-gateways --region "${REGION}" --internet-gateway-ids "${GATEWAY_ID}"
assert_gone "topic ${TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --region "${REGION}" --topic-arn "${TOPIC_ARN}"
assert_gone "AppConfig application ${APP_ID} still exists after destroy" aws appconfig get-application --region "${REGION}" --application-id "${APP_ID}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    resources and state gone"

trap - EXIT INT TERM
rm -rf "${WORK_DIR}" "${OLD_TMPDIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "drift-older-release-baseline state teardown"
echo "[verify] PASS — on a stack cdkd ${OLD_CDKD_VERSION} deployed, drift compares the declared properties its snapshot lacks through --revert, --accept, a deploy, an import and refresh-observed (issue #9920), and does not report a read-only property only Cloud Control returned (issue #9921), all 9 phases passed"
