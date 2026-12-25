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
STACK="CdkdEcsHookRoleLateRefusalExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
CLUSTER="${STACK}-c"
SERVICE="${STACK}-s"
LOG="$(mktemp)"
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    # A service a failed cleanup left out of state would keep the cluster.
    aws ecs delete-service --cluster "${CLUSTER}" --service "${SERVICE}" --force --region "${REGION}" >/dev/null 2>&1
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    rm -f "${LOG}" "${LOG}.stop"
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi

deploy() { # <HOOK_TRUST>; the output goes to ${LOG} without colours
  local rc=0
  HOOK_TRUST="$1" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes >"${LOG}.raw" 2>&1 || rc=$?
  sed $'s/\x1b\\[[0-9;]*[A-Za-z]//g' "${LOG}.raw" >"${LOG}"
  rm -f "${LOG}.raw"
  return "${rc}"
}
fail() {
  echo "FAIL: $1" >&2
  cat "${LOG}" >&2
  exit 1
}
names_role() { # <logical id part>
  grep -qE "The IAM role that ECS did not assume: [A-Za-z0-9_+=,.@-]*$1" "${LOG}" || fail "the error does not name the role $1"
}
count() { grep -cF -- "$1" "${LOG}" || true; }
# Sets SERVICE_STATUS: what ECS shows, or None once the service or its cluster is gone.
read_service_status() {
  local out
  if out=$(aws ecs describe-services --cluster "${CLUSTER}" --services "${SERVICE}" --region "${REGION}" \
    --query 'services[0].status' --output text 2>&1); then
    SERVICE_STATUS="${out}"
  elif grep -q ClusterNotFoundException <<<"${out}"; then
    SERVICE_STATUS=None
  else
    echo "FAIL: could not read the service: ${out}" >&2
    exit 1
  fi
}

cleanup
CLEANED_UP=0
DELETED="Deleted partially-created ECS service"
AGAIN="AWS could not use an IAM role this deploy had just written ("

echo "==> A new role ECS can never assume: a few creates, then the error that names it"
if deploy never; then fail "the deploy succeeded with a role ECS cannot assume"; fi
made=$(count "${DELETED}")
[ "${made}" -ge 2 ] && [ "${made}" -le 4 ] || fail "the service was created and deleted ${made} times, expected 2 to 4"
[ "$(count "${AGAIN}")" = "$((made - 1))" ] || fail "expected $((made - 1)) announced retries"
names_role HookRole
read_service_status
case "${SERVICE_STATUS}" in
  None | INACTIVE | DRAINING) ;;
  *) fail "a service is left after the failed deploy" ;;
esac
echo "    OK: ${made} creates, no service left"

echo "==> A new role that does not trust ECS: one create"
if deploy other-service; then fail "the deploy succeeded with a role that does not trust ECS"; fi
[ "$(count "${DELETED}")" = 1 ] || fail "the service was created and deleted $(count "${DELETED}") times, expected once"
[ "$(count "${AGAIN}")" = 0 ] || fail "a role that does not trust ECS was retried"
names_role HookRole
echo "    OK: one create"

echo "==> A new role that works"
deploy good || fail "the deploy failed"
echo "    creates repeated because the role was not ready: $(count "${AGAIN}")"
read_service_status
[ "${SERVICE_STATUS}" = ACTIVE ] || fail "the service is not ACTIVE"

echo "==> An update to a new role ECS can never assume: sent again, the service stays"
(
  # Shows which deployment ECS returns the service to; ends with the arm.
  last=""
  while [ -f "${LOG}" ] && [ ! -f "${LOG}.stop" ]; do
    now=$(aws ecs describe-services --cluster "${CLUSTER}" --services "${SERVICE}" --region "${REGION}" --output json \
      --query 'services[0].{status:status,deployments:deployments[].{id:id,status:status,rollout:rolloutState,reason:rolloutStateReason,task:taskDefinition,created:createdAt},event:events[0].message}' 2>&1 |
      jq -c . 2>&1 | sed -E 's/[0-9]{12}/<ACCOUNT_ID>/g')
    [ "${now}" = "${last}" ] || echo "    [ecs $(date -u +%H:%M:%S)] ${now}"
    last="${now}"
    sleep 3
  done
) &
WATCH=$!
rc=0
deploy moved || rc=$?
touch "${LOG}.stop"
wait "${WATCH}" || true
rm -f "${LOG}.stop"
[ "${rc}" -ne 0 ] || fail "the deploy succeeded with a role ECS cannot assume"
again=$(count "${AGAIN}")
[ "${again}" -ge 1 ] && [ "${again}" -le 3 ] || fail "the update was announced as sent again ${again} times, expected 1 to 3"
names_role MovedRole
[ "$(count "${DELETED}")" = 0 ] || fail "an update deleted the service"
read_service_status
[ "${SERVICE_STATUS}" = ACTIVE ] || fail "the service is ${SERVICE_STATUS} after the failed update"
echo "    OK: sent again ${again} times, the service is ACTIVE"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
read_service_status
case "${SERVICE_STATUS}" in
  None | INACTIVE) ;;
  *) echo "FAIL: the service is still there after destroy" >&2; exit 1 ;;
esac
left=$(aws ecs describe-clusters --clusters "${CLUSTER}" --region "${REGION}" \
  --query 'length(clusters[?status==`ACTIVE`])' --output text)
[ "${left}" = 0 ] || { echo "FAIL: the cluster is still ACTIVE after destroy" >&2; exit 1; }
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
rm -f "${LOG}"
trap - EXIT INT TERM
echo "[verify] PASS: a service whose new hook role ECS cannot assume is created again within the bound, once for a role that does not trust ECS, a working one deploys, and an update is sent again without deleting the service (#9346)"
