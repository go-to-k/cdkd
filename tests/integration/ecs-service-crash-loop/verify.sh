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

STACK="CdkdEcsServiceCrashLoopExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLUSTER="cdkd-ecs-crash-loop-test"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    fi
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  [ -n "${DEPLOY_LOG:-}" ] && rm -f "${DEPLOY_LOG}"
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

service_status() { # usage: service_status <service>
  aws ecs describe-services --cluster "${CLUSTER}" --services "$1" --region "${REGION}" \
    --query 'services[0].[status, runningCount]' --output text | tr '\t' '|'
}

echo "==> Phase 1: an exiting container and a failing health check must fail the deploy (about 10 minutes)"
DEPLOY_LOG="$(mktemp -t cdkd-ecs-crash-loop.XXXXXX)"
set +e
CDKD_TEST_BROKEN=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback >"${DEPLOY_LOG}" 2>&1
RC=$?
set -e
cat "${DEPLOY_LOG}"
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: the deploy succeeded although neither service can become healthy" >&2
  exit 1
fi
for NAME in exiting unhealthy; do
  STATUS="$(service_status "cdkd-ecs-crash-loop-${NAME}")"
  echo "    ${NAME}: ${STATUS}"
  case "${STATUS}" in
    DRAINING*|INACTIVE*) ;;
    *) echo "FAIL: service ${NAME} is '${STATUS}' after the failed deploy, expected it deleted" >&2; exit 1 ;;
  esac
done
# The waiter's own timeout reads differently, so this proves the rollout check failed the service.
if ! grep -qE 'Unhealthy.*ECS never completed its rollout' "${DEPLOY_LOG}"; then
  echo "FAIL: the unhealthy service did not fail on its incomplete rollout" >&2
  exit 1
fi

echo "==> Phase 2: redeploy at once, while ECS still drains the deleted services"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_LOG}" 2>&1
RC=$?
set -e
cat "${DEPLOY_LOG}"
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: the immediate redeploy failed" >&2
  exit 1
fi
if ! grep -q 'is still draining; waiting until ECS releases the name' "${DEPLOY_LOG}"; then
  echo "FAIL: no create met a draining service, so the wait was not exercised" >&2
  exit 1
fi
for NAME in exiting unhealthy; do
  STATUS="$(service_status "cdkd-ecs-crash-loop-${NAME}")"
  if [ "${STATUS}" != "ACTIVE|1" ]; then
    echo "FAIL: service ${NAME} is '${STATUS}' after the redeploy, expected 'ACTIVE|1'" >&2
    exit 1
  fi
done

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

STATUS="$(aws ecs describe-clusters --clusters "${CLUSTER}" --region "${REGION}" --query 'clusters[0].status' --output text)"
if [ "${STATUS}" != "INACTIVE" ] && [ "${STATUS}" != "None" ]; then
  echo "FAIL: cluster ${CLUSTER} is still '${STATUS}' after destroy" >&2
  exit 1
fi
echo "    cluster ${CLUSTER} deleted (${STATUS})"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — services that never become healthy fail the deploy, and an immediate redeploy succeeds"
