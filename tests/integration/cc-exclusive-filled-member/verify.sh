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

STACK="CdkdCcExclusiveFilledMemberExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CDKD_TEST_RUN_ID="$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
export CDKD_TEST_RUN_ID
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="$(mktemp -t cc-exclusive.XXXXXX)"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }

echo "==> Run id: ${CDKD_TEST_RUN_ID}"
echo "==> Installing fixture deps"
[ -d node_modules ] || npm install

# Before the trap: a cleanup must not destroy a stack another run left.
assert_gone "state exists at ${STATE_KEY} before the run, check it first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

delete_two_versions() {
  aws glue delete-schema --region "${REGION}" \
    --schema-id "SchemaName=TwoVersions-${CDKD_TEST_RUN_ID},RegistryName=cdkd-integ-${CDKD_TEST_RUN_ID}" >/dev/null || return 1
  local i
  for i in $(seq 1 30); do
    if gone_probe aws glue get-schema --region "${REGION}" \
      --schema-id "SchemaName=TwoVersions-${CDKD_TEST_RUN_ID},RegistryName=cdkd-integ-${CDKD_TEST_RUN_ID}"; then
      return 0
    fi
    sleep 2
  done
  return 1
}
cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  (delete_two_versions) 2>/dev/null
  local out
  if ! out="$(node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --region "${REGION}" --yes 2>&1)"; then
    echo "WARN: state destroy of ${STACK} (run id ${CDKD_TEST_RUN_ID}) failed in the cleanup; check ${REGION} for leftovers named with that id:" >&2
    tail -40 <<<"${out}" >&2
  fi
  rm -f "${LOG}"
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

physical_id() { # usage: physical_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg id "$1" '.resources[$id].physicalId // ""'
}
fail_with_log() {
  echo "FAIL: $1" >&2
  tail -60 "${LOG}" >&2
  exit 1
}
run_deploy() { # usage: run_deploy <compatibility>
  CDKD_TEST_COMPATIBILITY="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose > "${LOG}" 2>&1 \
    || fail_with_log "the deploy with compatibility $1 failed"
}
run_drift() { # usage: run_drift <expected exit code> <what> [drift flags...]
  local want="$1" what="$2" rc
  shift 2
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" "$@" > "${LOG}" 2>&1
  rc=$?
  set -e
  [ "${rc}" -eq "${want}" ] || fail_with_log "${what}: cdkd drift exited ${rc}, expected ${want}"
}
assert_schemas() { # usage: assert_schemas <what> <expected compatibility>
  local arn held
  for arn in "${BY_NUMBER}" "${BY_LATEST}"; do
    held="$(aws glue get-schema --schema-id "SchemaArn=${arn}" --region "${REGION}" \
      --query '[Compatibility,SchemaCheckpoint]' --output text | tr '\t' ' ')" || return 1
    [ "${held}" = "$2 1" ] || fail_with_log "$1: ${arn##*/} holds '${held}', expected '$2 1'"
  done
}
assert_two_versions() { # usage: assert_two_versions <what> <expected "checkpoint latest">
  local held
  held="$(aws glue get-schema --schema-id "SchemaArn=${TWO_VERSIONS}" --region "${REGION}" \
    --query '[SchemaCheckpoint,LatestSchemaVersion]' --output text | tr '\t' ' ')" || return 1
  [ "${held}" = "$2" ] || fail_with_log "$1: TwoVersions holds checkpoint and latest '${held}', expected '$2'"
}
assert_resent() { # usage: assert_resent <what>
  grep -qF '/CheckpointVersion/IsLatest beside it, which the template does not declare' "${LOG}" \
    || fail_with_log "$1: ByNumber was not re-sent without IsLatest, so this step proves nothing"
}

echo "==> Step 1: deploy a schema of each kind"
run_deploy NONE
BY_NUMBER="$(physical_id ByNumber)"
BY_LATEST="$(physical_id ByLatest)"
REGISTRY="$(physical_id Registry)"
TWO_VERSIONS="$(physical_id TwoVersions)"
[ -n "${BY_NUMBER}" ] && [ -n "${BY_LATEST}" ] && [ -n "${REGISTRY}" ] && [ -n "${TWO_VERSIONS}" ] || fail_with_log "the state names no schema or registry"
assert_schemas "step 1" NONE

echo "==> Step 1b (#9426): a second version in the same deploy is no drift of the schema"
assert_two_versions "step 1b" "1 2"
run_drift 0 "after the first deploy"

for level in BACKWARD FULL; do
  echo "==> Step 2 (#9180): the compatibility becomes ${level}"
  run_deploy "${level}"
  assert_resent "step 2, ${level}"
  assert_schemas "step 2" "${level}"
  run_drift 0 "after ${level}"
done

echo "==> Step 3: drift reports a compatibility changed by hand"
for arn in "${BY_NUMBER}" "${BY_LATEST}"; do
  aws glue update-schema --schema-id "SchemaArn=${arn}" --schema-version-number LatestVersion=true \
    --compatibility DISABLED --region "${REGION}" >/dev/null
done
assert_schemas "step 3" DISABLED
run_drift 1 "step 3"
for id in ByNumber ByLatest; do
  awk -v head="~ ${id} (AWS::Glue::Schema)" \
    'index($0, "(AWS::")   { mine = index($0, head) > 0 }
     mine && /Compatibility/ { found = 1 }
     END                   { exit !found }' "${LOG}" \
    || fail_with_log "step 3: drift does not report the Compatibility of ${id}"
done

echo "==> Step 4 (#9180): drift --revert puts it back"
run_drift 0 "step 4" --revert --yes
assert_resent "step 4"
assert_schemas "step 4" FULL
run_drift 0 "after the revert"

echo "==> Step 4b (#9426): a checkpoint moved by hand is still drift"
aws glue update-schema --schema-id "SchemaArn=${TWO_VERSIONS}" --schema-version-number VersionNumber=2 \
  --region "${REGION}" >/dev/null
assert_two_versions "step 4b" "2 2"
run_drift 1 "step 4b"
grep -q 'CheckpointVersion.VersionNumber' "${LOG}" || fail_with_log "step 4b: drift does not report the moved checkpoint"
if grep -q 'CheckpointVersion.IsLatest' "${LOG}"; then fail_with_log "step 4b: drift reports IsLatest, which AWS derives"; fi
# Glue never moves a checkpoint back and never deletes a checkpoint version, so the schema goes by hand.
delete_two_versions || { echo "FAIL: could not delete the schema TwoVersions" >&2; exit 1; }

echo "==> Step 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force > "${LOG}" 2>&1 \
  || fail_with_log "destroy failed"
for arn in "${BY_NUMBER}" "${BY_LATEST}" "${TWO_VERSIONS}"; do
  assert_gone "schema ${arn##*/} still exists after destroy" \
    aws glue get-schema --schema-id "SchemaArn=${arn}" --region "${REGION}"
done
assert_gone "registry still exists after destroy" \
  aws glue get-registry --registry-id "RegistryArn=${REGISTRY}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS - a Glue schema's compatibility changes and reverts, whichever checkpoint member the template declares (#9180), and a second version is no drift (#9426)"
trap - EXIT INT TERM
rm -f "${LOG}"
