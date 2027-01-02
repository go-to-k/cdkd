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

STACK="CdkdCreateLostAnswerExample"
HELD="CdkdCreateLostAnswerHeld"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Each lists every match: a second one is the duplicate this fixture looks for.
app_ids() { # usage: app_ids <name>
  aws appconfig list-applications --region "${REGION}" --query "Items[?Name=='$1'].Id" --output text
}
env_ids() { # usage: env_ids <application id>
  aws appconfig list-environments --application-id "$1" --region "${REGION}" --query 'Items[].Id' --output text
}
dist_ids() {
  aws cloudfront list-distributions --query "DistributionList.Items[?Comment=='${STACK}-cdn'].Id || \`[]\`" --output text
}

delete_app() { # usage: delete_app <name>
  local id eid
  for id in $(app_ids "$1" 2>/dev/null); do
    for eid in $(env_ids "${id}" 2>/dev/null); do
      aws appconfig delete-environment --application-id "${id}" --environment-id "${eid}" \
        --deletion-protection-check BYPASS --region "${REGION}" >/dev/null 2>&1
    done
    aws appconfig delete-application --application-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
}

delete_distributions() {
  local id etag
  for id in $(dist_ids 2>/dev/null); do
    etag="$(aws cloudfront get-distribution-config --id "${id}" --query ETag --output text)" || return 1
    aws cloudfront get-distribution-config --id "${id}" --query DistributionConfig --output json \
      | jq '.Enabled = false' > "${WORK}/dist.json"
    aws cloudfront update-distribution --id "${id}" --if-match "${etag}" \
      --distribution-config "file://${WORK}/dist.json" >/dev/null 2>&1
    aws cloudfront wait distribution-deployed --id "${id}"
    etag="$(aws cloudfront get-distribution-config --id "${id}" --query ETag --output text)" || return 1
    aws cloudfront delete-distribution --id "${id}" --if-match "${etag}"
  done
}

WORK="$(mktemp -d)"
cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${STATE_BUCKET:-}" ]; then
    for s in "${STACK}" "${HELD}"; do
      node "${LOCAL_DIST}" state destroy "${s}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    done
  fi
  delete_app "${STACK}-app"
  delete_app "${HELD}-app"
  delete_distributions
  if [ -n "${STATE_BUCKET:-}" ]; then
    for s in "${STACK}" "${HELD}"; do
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${REGION}/state.json" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${REGION}/lock.json" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${REGION}/rollback-journal.json" >/dev/null 2>&1
    done
  fi
  set -eu
}
finish() {
  cleanup
  rm -rf "${WORK}"
}
trap finish EXIT
trap '(exit 130); finish; trap - EXIT; exit 130' INT
trap '(exit 143); finish; trap - EXIT; exit 143' TERM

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

deploy_losing_answers() { # usage: deploy_losing_answers <stack> <log>
  NODE_OPTIONS="--import ${PWD}/lose-answer.mjs" node "${LOCAL_DIST}" deploy "$1" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"$2" 2>&1
}
assert_lost() { # usage: assert_lost <log> <create> <status AWS answered>
  if ! grep -q "\[lose-answer\] $2 answered $3, shown as 500" "$1"; then
    sed 's/^/    | /' "$1"
    echo "FAIL: premise: no $2 answered $3 was hidden from cdkd" >&2
    exit 1
  fi
}

echo "==> Phase 1: AWS makes both resources, and both answers are lost"
if ! deploy_losing_answers "${STACK}" "${WORK}/deploy.log"; then
  sed 's/^/    | /' "${WORK}/deploy.log"
  echo "FAIL: Phase 1: the deploy failed on what its own creates made" >&2
  exit 1
fi
assert_lost "${WORK}/deploy.log" CreateEnvironment 201
assert_lost "${WORK}/deploy.log" CreateDistribution 201
APP_ID="$(app_ids "${STACK}-app")"
ENV_ID="$(env_ids "${APP_ID}")"
DIST_ID="$(dist_ids)"
if ! [[ "${ENV_ID}" =~ ^[a-z0-9]+$ && "${DIST_ID}" =~ ^[A-Z0-9]+$ ]]; then
  echo "FAIL: Phase 1: want one environment and one distribution, got '${ENV_ID}' and '${DIST_ID}'" >&2
  exit 1
fi
STATE="$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/state.json" -)"
recorded() { # usage: recorded <resource type>
  jq -r --arg t "$1" '[.resources[] | select(.resourceType == $t) | .physicalId] | join(" ")' <<<"${STATE}"
}
if [ "$(recorded AWS::AppConfig::Environment)" != "${APP_ID}|${ENV_ID}" ] \
  || [ "$(recorded AWS::CloudFront::Distribution)" != "${DIST_ID}" ]; then
  echo "FAIL: Phase 1: state records '$(recorded AWS::AppConfig::Environment)' and '$(recorded AWS::CloudFront::Distribution)', AWS holds '${APP_ID}|${ENV_ID}' and '${DIST_ID}'" >&2
  exit 1
fi
echo "    ok: Phase 1: environment ${ENV_ID} and distribution ${DIST_ID}, each made once and recorded"

echo "==> Phase 2: an environment made by hand holds the name, and the answer is lost"
HELD_APP_ID="$(aws appconfig create-application --name "${HELD}-app" --region "${REGION}" --query Id --output text)"
export HELD_APP_ID
HELD_ENV_ID="$(aws appconfig create-environment --application-id "${HELD_APP_ID}" --name "${HELD}-env" \
  --description 'made once' --region "${REGION}" --query Id --output text)"
if deploy_losing_answers "${HELD}" "${WORK}/held.log"; then
  sed 's/^/    | /' "${WORK}/held.log"
  echo "FAIL: Phase 2: the deploy took an environment it did not make" >&2
  exit 1
fi
assert_lost "${WORK}/held.log" CreateEnvironment 400
if ! grep -q "cdkd cannot prove that" "${WORK}/held.log"; then
  sed 's/^/    | /' "${WORK}/held.log"
  echo "FAIL: Phase 2: the failure does not say how to go on" >&2
  exit 1
fi
if [ "$(env_ids "${HELD_APP_ID}")" != "${HELD_ENV_ID}" ]; then
  echo "FAIL: Phase 2: the environment made by hand is gone or has company: '$(env_ids "${HELD_APP_ID}")'" >&2
  exit 1
fi
echo "    ok: Phase 2: refused, and environment ${HELD_ENV_ID} is untouched"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "application ${APP_ID} still exists after destroy" aws appconfig get-application --application-id "${APP_ID}" --region "${REGION}"
assert_gone "distribution ${DIST_ID} still exists after destroy" aws cloudfront get-distribution --id "${DIST_ID}"
assert_gone "state of ${STACK} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" \
  --key "cdkd/${STACK}/${REGION}/state.json"

echo "[verify] PASS — a create whose answer was lost is used once it is proven, and refused otherwise"
