#!/usr/bin/env bash

set -euo pipefail

# The `aws` first-arg guard stops a shell "command not found" from matching the not-found
# signature and passing.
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

STACK="CdkdCcMrscGlobalTableDestroyExample"
THREE="CdkdCcMrscThreeReplicas"
WITNESS="CdkdCcMrscWitness"
REGION="${AWS_REGION:-us-east-1}"
REGIONS=(us-east-1 us-east-2 us-west-2)
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"

targets_of() { # usage: targets_of <table> <region>
  aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
    --resource-ids "table/$1" --region "$2" \
    --query 'ScalableTargets[].ScalableDimension' --output text | tr '\t' '\n' | sed '/^$/d'
}

# DynamoDB refuses a lone removal on an MRSC table: drop every other replica and every witness in
# ONE UpdateTable.
drop_replicas() { # usage: drop_replicas <table>
  local t="$1" others witnesses left
  others="$(aws dynamodb describe-table --table-name "${t}" --region "${REGION}" \
    --query "Table.Replicas[?RegionName!='${REGION}' && ReplicaStatus!='DELETING'].RegionName" --output text 2>/dev/null)" || return 1
  witnesses="$(aws dynamodb describe-table --table-name "${t}" --region "${REGION}" \
    --query "Table.GlobalTableWitnesses[?WitnessStatus!='DELETING'].RegionName" --output text 2>/dev/null)" || return 1
  [ "${others}" = "None" ] && others=""
  [ "${witnesses}" = "None" ] && witnesses=""
  local args=() r
  if [ -n "${others}" ]; then
    args+=(--replica-updates)
    for r in ${others}; do args+=("Delete={RegionName=${r}}"); done
  fi
  if [ -n "${witnesses}" ]; then
    args+=(--global-table-witness-updates)
    for r in ${witnesses}; do args+=("Delete={RegionName=${r}}"); done
  fi
  [ "${#args[@]}" -gt 0 ] && aws dynamodb update-table --table-name "${t}" --region "${REGION}" "${args[@]}" >/dev/null 2>&1
  for _ in $(seq 1 60); do
    left="$(aws dynamodb describe-table --table-name "${t}" --region "${REGION}" \
      --query "length(Table.Replicas[?RegionName!='${REGION}'] || \`[]\`) + length(Table.GlobalTableWitnesses || \`[]\`)" --output text 2>/dev/null)" || return 1
    [ "${left}" = "0" ] && return 0
    sleep 10
  done
}

force_delete_table() { # usage: force_delete_table <table>
  local t="$1" r dim
  drop_replicas "$1" || true
  aws dynamodb delete-table --table-name "${t}" --region "${REGION}" >/dev/null 2>&1
  for r in "${REGIONS[@]}"; do
    for dim in $(targets_of "${t}" "${r}" 2>/dev/null); do
      aws application-autoscaling deregister-scalable-target --service-namespace dynamodb \
        --resource-id "table/${t}" --scalable-dimension "${dim}" --region "${r}" >/dev/null 2>&1
    done
  done
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  force_delete_table "${THREE}"
  force_delete_table "${WITNESS}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ "${REGION}" = "us-east-1" ] || { echo "FAIL: MRSC accepts only the us-east-1 / us-east-2 / us-west-2 set; run in us-east-1" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

for t in "${THREE}" "${WITNESS}"; do
  mode="$(aws dynamodb describe-table --table-name "${t}" --region "${REGION}" \
    --query 'Table.MultiRegionConsistency' --output text)"
  [ "${mode}" = "STRONG" ] || { echo "FAIL: Phase 1: ${t} is ${mode}, not STRONG" >&2; exit 1; }
done
others="$(aws dynamodb describe-table --table-name "${THREE}" --region "${REGION}" \
  --query "join(',', sort(Table.Replicas[?RegionName!='us-east-1'].RegionName))" --output text)"
[ "${others}" = "us-east-2,us-west-2" ] || { echo "FAIL: Phase 1: ${THREE} lacks its us-east-2 / us-west-2 replicas" >&2; exit 1; }
witnesses="$(aws dynamodb describe-table --table-name "${WITNESS}" --region "${REGION}" \
  --query "length(Table.GlobalTableWitnesses[?RegionName=='us-west-2'])" --output text)"
[ "${witnesses}" = "1" ] || { echo "FAIL: Phase 1: ${WITNESS} has no us-west-2 witness" >&2; exit 1; }
for pair in "${THREE}:us-east-1" "${THREE}:us-east-2" "${THREE}:us-west-2" "${WITNESS}:us-east-1" "${WITNESS}:us-east-2"; do
  t="${pair%%:*}"; r="${pair#*:}"
  n="$(targets_of "${t}" "${r}" | wc -l | tr -d ' ')"
  [ "${n}" = "2" ] || { echo "FAIL: Phase 1: expected 2 scaling targets for ${t} in ${r}, got ${n}" >&2; exit 1; }
done
routes="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '[.resources.ThreeReplicas.provisionedBy, .resources.WitnessTable.provisionedBy] | join(",")')"
[ "${routes}" = "cc-api,cc-api" ] || { echo "FAIL: Phase 1: routes are '${routes}', expected cc-api,cc-api" >&2; exit 1; }
echo "    OK: both tables STRONG, replicas, witness and scaling targets in place"

echo "==> Phase 2: destroy (refused for MRSC before #8541)"
if ! node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${LOG_DIR}/destroy.log" 2>&1; then
  cat "${LOG_DIR}/destroy.log" >&2
  echo "FAIL: Phase 2: the destroy failed" >&2
  exit 1
fi
for t in "${THREE}" "${WITNESS}"; do
  for r in "${REGIONS[@]}"; do
    assert_gone "table ${t} remains in ${r}" aws dynamodb describe-table --table-name "${t}" --region "${r}"
    left="$(targets_of "${t}" "${r}" | wc -l | tr -d ' ')"
    [ "${left}" = "0" ] || { echo "FAIL: Phase 2: ${left} scaling target(s) of ${t} remain in ${r}" >&2; exit 1; }
  done
done
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: no table, replica, witness, scaling target or state left in any region"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
echo "[verify] PASS — cdkd destroys an MRSC global table (three replicas, and two plus a witness) with nothing left in any region"
