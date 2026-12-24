#!/usr/bin/env bash
# verify.sh — removing Tags from a Cloud Control-routed OpenSearch application
# (go-to-k/cdkd#8708).
#
# The application reads back IamIdentityCenterOptions with empty ARNs; every
# Cloud Control update removed them up front (#8078) and the handler refused
# that as "Invalid update request", so the Tags removal failed (and every later
# deploy too), where CloudFormation's update completes. Step 2 removes Tags
# and asserts AWS no longer holds the tag.
#
# BSD/macOS-portable.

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

STACK="CdkdOsApplicationTags"
APP_NAME="cdkd-os-app-tags"
BARE_NAME="cdkd-os-app-bare"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t osapp-deploy.XXXXXX)"

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  rm -f "${DEPLOY_LOG}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if aws s3 ls "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} — clean up first." >&2
  exit 1
fi

app_arn() { # usage: app_arn <application name>
  aws opensearch list-applications --region "${REGION}" \
    --query "ApplicationSummaries[?name=='$1'].arn | [0]" --output text
}
deploy_phase() { # usage: deploy_phase <label> [CDKD_TEST_UPDATE value]
  local label="$1" phase="${2:-}" rc
  echo "==> ${label}"
  set +e
  CDKD_TEST_UPDATE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose > "${DEPLOY_LOG}" 2>&1
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: ${label}: deploy exited ${rc}" >&2
    grep -iE "Invalid update request|failed for|Invalid|ValidationException" "${DEPLOY_LOG}" >&2 || true
    tail -60 "${DEPLOY_LOG}" >&2
    exit 1
  fi
  echo "    OK: deploy exited 0"
}

deploy_phase "Step 1: deploy the application with Tags k1=v1"
ARN="$(app_arn "${APP_NAME}")"
BARE_ARN="$(app_arn "${BARE_NAME}")"
case "${ARN}" in arn:aws:opensearch:*) ;; *) echo "FAIL: application ${APP_NAME} not found (${ARN})" >&2; exit 1 ;; esac
case "${BARE_ARN}" in arn:aws:opensearch:*) ;; *) echo "FAIL: application ${BARE_NAME} not found (${BARE_ARN})" >&2; exit 1 ;; esac
TAGS="$(aws opensearch list-tags --arn "${ARN}" --region "${REGION}" --query "TagList[?Key=='k1'].Value | [0]" --output text)"
[ "${TAGS}" = "v1" ] || { echo "FAIL: the application lacks tag k1=v1 (${TAGS})" >&2; exit 1; }
echo "    OK: ${APP_NAME} tagged k1=v1"
BARE_TAG="$(aws opensearch list-tags --arn "${BARE_ARN}" --region "${REGION}" --query "TagList[?Key=='k1'].Value | [0]" --output text)"
[ "${BARE_TAG}" = "v1" ] || { echo "FAIL: ${BARE_NAME} holds k1=${BARE_TAG} before the update, expected v1" >&2; exit 1; }
BARE_MODEL="$(aws cloudcontrol get-resource --type-name AWS::OpenSearchService::Application --identifier "${BARE_NAME}" \
  --region "${REGION}" --query 'ResourceDescription.Properties' --output text)"
[ "$(jq -c '.AppConfigs' <<<"${BARE_MODEL}")" = "[]" ] \
  || { echo "FAIL: ${BARE_NAME} reads back no empty AppConfigs, so step 2 proves nothing for #9103" >&2; exit 1; }
echo "    OK: ${BARE_NAME} tagged k1=v1, AppConfigs read back empty"

deploy_phase "Step 2 (#8708, #9103): remove Tags, and change the tag of an application without AppConfigs" no-tags
TAGS="$(aws opensearch list-tags --arn "${ARN}" --region "${REGION}" --query "TagList[?Key=='k1'] | length(@)" --output text)"
[ "${TAGS}" = "0" ] || { echo "FAIL: tag k1 is still on the application after its removal" >&2; exit 1; }
echo "    OK: the tag is gone"
BARE_TAG="$(aws opensearch list-tags --arn "${BARE_ARN}" --region "${REGION}" --query "TagList[?Key=='k1'].Value | [0]" --output text)"
[ "${BARE_TAG}" = "v2" ] || { echo "FAIL: ${BARE_NAME} holds k1=${BARE_TAG}, expected v2" >&2; exit 1; }
echo "    OK: the tag of ${BARE_NAME} changed"

deploy_phase "Step 3: redeploy the same template (no change)" no-tags

echo "==> Step 4: destroy"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: destroy exited 0"

echo "==> Step 5: assert 0 orphans"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
LEFT="$(aws opensearch list-applications --region "${REGION}" \
  --query "ApplicationSummaries[?contains(['${APP_NAME}', '${BARE_NAME}'], name)] | length(@)" --output text)"
[ "${LEFT}" = "0" ] || { echo "FAIL: an application still exists after destroy (orphan)" >&2; exit 1; }
echo "    OK: 0 orphans (state + application gone)"

echo ""
echo "==> opensearch-application-tags test passed: the Tags removal reached AWS, clean destroy 0 orphans"
trap - EXIT INT TERM
