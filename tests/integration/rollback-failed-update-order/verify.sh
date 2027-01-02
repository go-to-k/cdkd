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

ORDER="CdkdRollbackFailedUpdateOrder"
FIRST="CdkdRollbackFirstServiceDeploy"
FIRST_CLUSTER="cdkd-rollback-first-service-deploy"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"

state_key() { echo "cdkd/$1/${REGION}/state.json"; }
cleanup_stack() {
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "$1")" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" state destroy "$1" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for file in lock.json rollback-journal.json; do
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/${file}" >/dev/null 2>&1
  done
}
cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    cleanup_stack "${ORDER}" &
    cleanup_stack "${FIRST}" &
    wait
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

plain() { sed 's/\x1b\[[0-9;]*m//g' "$1"; }
line_of() { # line_of <log> <pattern>: the number of the first line that holds it, or nothing
  plain "$1" | grep -nE -m1 "$2" | cut -d: -f1 || true
}

first_deploy() {
  echo "==> First deploy of a service that does not become stable (issue #10008)"
  local log="${LOG_DIR}/first.log" rc=0
  node "${LOCAL_DIST}" deploy "${FIRST}" --output "${LOG_DIR}/first.out" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --yes --resource-timeout AWS::ECS::Service=3m >"${log}" 2>&1 || rc=$?
  cat "${log}"
  if [ "${rc}" -eq 0 ] || ! plain "${log}" | grep -qF 'Deleted partially-created ECS service'; then
    echo "FAIL: the service did not fail its first deploy (rc=${rc}); the arm was not exercised" >&2
    return 1
  fi
  if ! plain "${log}" | grep -qF 'still has tasks that are stopping'; then
    echo "FAIL: no task was stopping when the cluster was deleted; the arm was not exercised" >&2
    return 1
  fi
  local status
  status="$(aws ecs describe-clusters --clusters "${FIRST_CLUSTER}" --region "${REGION}" --query 'clusters[0].status' --output text)" || return 1
  if [ "${status}" != "INACTIVE" ] && [ "${status}" != "None" ]; then
    echo "FAIL: the rollback left cluster ${FIRST_CLUSTER} '${status}' (issue #10008)" >&2
    return 1
  fi
  local left
  left="$(aws s3 cp "s3://${STATE_BUCKET}/$(state_key "${FIRST}")" - --region "${REGION}" 2>/dev/null | jq -r '.resources | keys | join(" ")')"
  if [ -n "${left}" ]; then
    echo "FAIL: the rollback left resources in state: ${left} (issue #10008)" >&2
    return 1
  fi
  echo "    OK: the rollback deleted the cluster and everything else"
}

update_order() {
  echo "==> A failed service update beside a target group change"
  local log="${LOG_DIR}/order.log" rc=0
  env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${ORDER}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes
  CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${ORDER}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes >"${log}" 2>&1 || rc=$?
  cat "${log}"
  if [ "${rc}" -eq 0 ] || ! plain "${log}" | grep -qE 'Failed to update Svc.*did not reach steady state'; then
    echo "FAIL: the service update did not fail (rc=${rc}); the arm was not exercised" >&2
    return 1
  fi
  local group service
  group="$(line_of "${log}" 'Rollback: SvcLBPublicListenerECSGroup[0-9A-F]+ restored successfully')"
  service="$(line_of "${log}" 'Rollback: reverting the failed UPDATE of SvcService')"
  if [ -z "${group}" ] || [ -z "${service}" ] || [ "${group}" -gt "${service}" ]; then
    echo "FAIL: the service (line ${service:-none}) was reverted before its target group (line ${group:-none})" >&2
    return 1
  fi
  if plain "${log}" | tail -n "+${service}" | grep -qF 'did not reach steady state: ECS never completed'; then
    echo "FAIL: the reverted service did not settle" >&2
    return 1
  fi
  if plain "${log}" | grep -qF 'Rollback failed for'; then
    echo "FAIL: a rollback step failed" >&2
    return 1
  fi
  echo "    OK: the target group was restored first, and the service settled"
  node "${LOCAL_DIST}" drift "${ORDER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
  env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${ORDER}" --fail --state-bucket "${STATE_BUCKET}" --region "${REGION}"
  echo "    OK: drift and diff report nothing"
  node "${LOCAL_DIST}" destroy "${ORDER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
}

(set -e; first_deploy) &
FIRST_PID=$!
ORDER_RC=0
set +e
(set -e; update_order)
ORDER_RC=$?
wait "${FIRST_PID}"
FIRST_RC=$?
set -e
if [ "${ORDER_RC}" -ne 0 ] || [ "${FIRST_RC}" -ne 0 ]; then
  echo "FAIL: update order rc=${ORDER_RC}, first deploy rc=${FIRST_RC}" >&2
  exit 1
fi

node "${LOCAL_DIST}" state destroy "${FIRST}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1 || true
for stack in "${ORDER}" "${FIRST}"; do
  assert_gone "state of ${stack} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")"
done
LEFT="$(aws resourcegroupstaggingapi get-resources --region "${REGION}" --resource-type-filters elasticloadbalancing ec2:vpc \
  --tag-filters "Key=Name,Values=${ORDER}/Vpc,${FIRST}/Vpc" --query 'length(ResourceTagMappingList)' --output text)"
if [ "${LEFT}" != "0" ]; then
  echo "FAIL: ${LEFT} VPC(s) of this fixture are left" >&2
  exit 1
fi

echo "[verify] PASS — a failed service update is reverted after its target group, and a failed first deploy leaves no cluster"
