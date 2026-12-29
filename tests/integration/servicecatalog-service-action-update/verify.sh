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

STACK="CdkdServiceCatalogServiceActionUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CDKD_TEST_RUN_ID="$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
export CDKD_TEST_RUN_ID
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="$(mktemp -t sc-service-action.XXXXXX)"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }

echo "==> Run id: ${CDKD_TEST_RUN_ID}"
echo "==> Installing fixture deps"
[ -d node_modules ] || npm install

# Before the trap: a cleanup must not destroy a stack another run left.
assert_gone "state exists at ${STATE_KEY} before the run, check it first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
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
run_deploy() { # usage: run_deploy <description>
  CDKD_TEST_DESCRIPTION="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose > "${LOG}" 2>&1 \
    || fail_with_log "the deploy with description $1 failed"
}
run_drift() { # usage: run_drift <expected exit code> <what> [drift flags...]
  local want="$1" what="$2" rc
  shift 2
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --verbose "$@" > "${LOG}" 2>&1
  rc=$?
  set -e
  [ "${rc}" -eq "${want}" ] || fail_with_log "${what}: cdkd drift exited ${rc}, expected ${want}"
}
DEFINITION='{"Name":"AWS-RestartEC2Instance","Parameters":"[{\"Name\":\"InstanceId\",\"Type\":\"TARGET\"}]","Version":"1"}'
assert_action() { # usage: assert_action <what> <expected description>
  local held description definition
  held="$(aws servicecatalog describe-service-action --id "${ACTION}" --region "${REGION}" --output json)" || return 1
  description="$(jq -r '.ServiceActionDetail.ServiceActionSummary.Description' <<<"${held}")" || return 1
  definition="$(jq -cS '.ServiceActionDetail.Definition | with_entries(select(.value != null))' <<<"${held}")" || return 1
  [ "${description}" = "$2" ] || fail_with_log "$1: the description is '${description}', expected '$2'"
  [ "${definition}" = "${DEFINITION}" ] || fail_with_log "$1: the definition is ${definition}, expected ${DEFINITION}"
}
assert_resent() { # usage: assert_resent <what>
  grep -qF "lacks a required member under Definition; re-sending it once with the template's value" "${LOG}" \
    || fail_with_log "$1: the update was not re-sent with the declared definition, so this step proves nothing"
}

echo "==> Step 1: deploy the service action"
run_deploy first
ACTION="$(physical_id RestartInstance)"
[ -n "${ACTION}" ] || fail_with_log "the state names no service action"
assert_action "step 1" first
run_drift 0 "after the first deploy"

echo "==> Step 2 (#9628): only the description changes"
run_deploy second
assert_resent "step 2"
[ "$(physical_id RestartInstance)" = "${ACTION}" ] || fail_with_log "step 2: the service action was replaced"
assert_action "step 2" second

echo "==> Step 3: the diff and the drift are empty"
CDKD_TEST_DESCRIPTION=second node "${LOCAL_DIST}" diff "${STACK}" --fail \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" > "${LOG}" 2>&1 \
  || fail_with_log "step 3: cdkd diff --fail reports a change, or failed"
run_drift 0 "step 3"

echo "==> Step 4: drift reports a description changed by hand"
aws servicecatalog update-service-action --id "${ACTION}" --description "by hand" --region "${REGION}" >/dev/null
assert_action "step 4" "by hand"
run_drift 1 "step 4"
awk '/\(AWS::/ { mine = index($0, "~ RestartInstance (AWS::ServiceCatalog::ServiceAction)") > 0 }
     mine && /Description/ { found = 1 }
     END { exit !found }' "${LOG}" || fail_with_log "step 4: drift does not report the description"

echo "==> Step 5 (#9628): drift --revert puts it back"
run_drift 0 "step 5" --revert --yes
assert_resent "step 5"
assert_action "step 5" second
run_drift 0 "after the revert"

echo "==> Step 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force > "${LOG}" 2>&1 \
  || fail_with_log "destroy failed"
assert_gone "service action ${ACTION} still exists after destroy" \
  aws servicecatalog describe-service-action --id "${ACTION}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS - a service action's description changes and reverts while AWS reads back a definition entry without its required value (#9628)"
trap - EXIT INT TERM
rm -f "${LOG}"
