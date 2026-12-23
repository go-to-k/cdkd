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

STACK="CdkdHealthLakeDatastoreCreateRateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# Unique per run, so the cleanup by name deletes only what this run created.
export CDKD_TEST_PREFIX="cdkd-integ-hl-rate-$(od -An -N5 -tx1 /dev/urandom | tr -d ' \n')"
LOG="$(mktemp -t healthlake-rate.XXXXXX)"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install

list_datastores() { # usage: list_datastores <JMESPath over DatastorePropertiesList[]>
  aws healthlake list-fhir-datastores --max-results 500 --region "${REGION}" --query "$1" --output text
}

# Before the trap: a cleanup must not destroy a stack or a datastore another run left.
assert_gone "state exists at ${STATE_KEY} before the run, check it first" \
  aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}"
LEFT="$(list_datastores "DatastorePropertiesList[?DatastoreStatus!='DELETED' && (DatastoreStatus=='CREATING' || starts_with(DatastoreName || '', 'cdkd-integ-hl-rate-'))].DatastoreId")"
[ -z "${LEFT}" ] || { echo "FAIL: datastores this run would collide with: ${LEFT}" >&2; exit 1; }

MINE="DatastorePropertiesList[?DatastoreStatus!='DELETED' && starts_with(DatastoreName || '', '${CDKD_TEST_PREFIX}-')]"

delete_datastores() { # AWS accepts one delete per minute, and none while a datastore is still creating.
  local ids id empty=0
  for _ in $(seq 1 60); do
    if ids="$(list_datastores "${MINE}.DatastoreId")"; then
      # Twice in a row: a create just sent may not be listed yet.
      if [ -n "${ids}" ]; then empty=0; else empty=$((empty + 1)); fi
      [ "${empty}" -lt 2 ] || return 0
      for id in ${ids}; do
        aws healthlake delete-fhir-datastore --datastore-id "${id}" --region "${REGION}" >/dev/null 2>&1
      done
    fi
    sleep 20
  done
  echo "WARN: datastores left behind: ${ids:-unknown}" >&2
  return 1
}
cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  # By name first: an interrupted create may be in no state file.
  delete_datastores
  if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}"; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --region "${REGION}" --yes >/dev/null 2>&1 \
      || echo "WARN: state destroy failed; check ${STATE_KEY}" >&2
  fi
  rm -f "${LOG}"
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

fail_with_log() {
  echo "FAIL: $1" >&2
  grep -vF ' DEBUG' "${LOG}" | tail -60 >&2
  exit 1
}

echo "==> Step 1 (#9027): deploy three datastores that do not depend on each other"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose > "${LOG}" 2>&1 \
  || fail_with_log "the deploy failed"

for id in First Second Third; do
  SENT="$(grep -cF "Create request submitted for ${id}," "${LOG}" || true)"
  [ "${SENT}" = 1 ] || fail_with_log "the create of ${id} was sent ${SENT} times, expected 1"
done
WAITED="$(grep -cF 'waiting to create; AWS accepts one AWS::HealthLake::FHIRDatastore create per minute' "${LOG}" || true)"
[ "${WAITED}" = 2 ] || fail_with_log "${WAITED} creates said why they waited, expected 2"
GAP="$(grep -F 'Create request submitted for ' "${LOG}" \
  | grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}\.[0-9]{3}Z' \
  | jq -Rrn '[inputs | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601] | sort | [.[1:], .[:-1]] | transpose | map(.[0] - .[1]) | min')"
[ "${GAP}" -ge 60 ] || fail_with_log "two creates were sent ${GAP} s apart, expected at least 60"
ACTIVE="$(list_datastores "length(${MINE} | [?DatastoreStatus=='ACTIVE'])")"
[ "${ACTIVE}" = 3 ] || fail_with_log "${ACTIVE} datastores are ACTIVE, expected 3"

echo "==> Step 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force > "${LOG}" 2>&1 \
  || fail_with_log "destroy failed"
LEFT="$(list_datastores "${MINE}.DatastoreId")"
[ -z "${LEFT}" ] || { echo "FAIL: datastores left after destroy: ${LEFT}" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}"

echo "[verify] PASS - AWS HealthLake datastores are created more than a minute apart (#9027)"
trap - EXIT INT TERM
rm -f "${LOG}"
