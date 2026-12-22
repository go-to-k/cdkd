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

assert_exists() { # usage: assert_exists "<missing description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  [ "${1:-}" = "aws" ] || { echo "FAIL: assert_exists: probe must start with aws (got: ${1:-<empty>})" >&2; exit 1; }
  local out
  if out="$("$@" 2>&1)"; then
    return 0
  fi
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    echo "FAIL: ${desc}" >&2
    exit 1
  fi
  echo "FAIL: exists-probe undetermined ($*): ${out}" >&2
  exit 1
}

cd "$(dirname "$0")"

export AWS_PAGER=""

LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
STACK="CdkdDestroyNestedXregionExample"
CHILD_STACK="${STACK}~Child"
REGION="us-west-2"
CLI_REGION="us-east-1"
STREAM_NAME="${STACK}-child-stream"
API_NAME="${STACK}-api"
API_ID=""
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_STATE_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

# Create WORK_DIR only after the pre-run cleanup, which removes it.
WORK_DIR=""
# Gates sentinel deletion in cleanup: never delete a stream this run did not create.
SENTINEL_CREATED=0

echo "=== destroy of a cross-region nested stack (issues #4941, #5115) ==="
echo "Stack:        ${STACK} (${REGION})"
echo "CLI region:   ${CLI_REGION}"
echo "Stream name:  ${STREAM_NAME}"
echo "State bucket: ${STATE_BUCKET}"

strip_ansi() { sed -e $'s/\033\\[[0-9;]*m//g'; }

delete_stream() { # usage: delete_stream <region>
  (
    set +eu
    aws kinesis delete-stream --stream-name "${STREAM_NAME}" --enforce-consumer-deletion \
      --region "$1" >/dev/null 2>&1
    aws kinesis wait stream-not-exists --stream-name "${STREAM_NAME}" --region "$1" >/dev/null 2>&1
  )
}

api_ids_by_name() { # usage: api_ids_by_name <region>
  aws apigateway get-rest-apis --region "$1" --limit 500 \
    --query "items[?name=='${API_NAME}'].id" --output text
}

cleanup() {
  (
    set +eu
    echo "=== cleanup ==="
    AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}" node "${LOCAL_DIST}" destroy "${STACK}" \
      --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --force >/dev/null 2>&1
    AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}" node "${LOCAL_DIST}" state destroy "${CHILD_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}" node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    delete_stream "${REGION}"
    for id in $(api_ids_by_name "${REGION}" 2>/dev/null); do
      [ "${id}" = "None" ] && continue
      aws apigateway delete-rest-api --rest-api-id "${id}" --region "${REGION}" >/dev/null 2>&1
    done
    if [ "${SENTINEL_CREATED}" = "1" ]; then
      delete_stream "${CLI_REGION}"
    fi
    rm -rf "${WORK_DIR:-}"
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-4941-XXXXXX")"

stream_status() { # usage: stream_status <region>
  local out
  if out="$(aws kinesis describe-stream-summary --stream-name "${STREAM_NAME}" --region "$1" \
    --query 'StreamDescriptionSummary.StreamStatus' --output text 2>&1)"; then
    printf '%s\n' "${out}"
    return 0
  fi
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    echo "GONE"
    return 0
  fi
  echo "FAIL: stream-status probe undetermined (${STREAM_NAME} in $1): ${out}" >&2
  exit 1
}

assert_destroyed_in_stack_region() { # usage: assert_destroyed_in_stack_region <arm> <rc> <log>
  local arm="$1" rc="$2" log="$3" sentinel child
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: ${arm}: the destroy exited ${rc} (want 0):" >&2
    tail -40 "${log}" | strip_ansi >&2
    exit 1
  fi
  sentinel="$(stream_status "${CLI_REGION}")"
  if [ "${sentinel}" != "ACTIVE" ]; then
    echo "FAIL: ${arm}: the sentinel stream ${STREAM_NAME} in ${CLI_REGION}, which cdkd does not manage, is ${sentinel} after the destroy (want ACTIVE): the nested child's delete ran in the CLI's region (issue #4941)" >&2
    exit 1
  fi
  child="$(stream_status "${REGION}")"
  if [ "${child}" != "GONE" ] && [ "${child}" != "DELETING" ]; then
    echo "FAIL: ${arm}: the child's stream ${STREAM_NAME} in ${REGION} is ${child} after the destroy (want GONE or DELETING) (issue #4941)" >&2
    exit 1
  fi
  assert_gone "${arm}: the parent's REST API ${API_ID} in ${REGION} (issue #5115) still exists after the destroy" \
    aws apigateway get-rest-api --rest-api-id "${API_ID}" --region "${REGION}"
  assert_gone "${arm}: the parent state ${STATE_KEY} still exists after the destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "${arm}: the child state ${CHILD_STATE_KEY} still exists after the destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}"
  echo "PASS: ${arm}: sentinel in ${CLI_REGION} ACTIVE, child stream in ${REGION} ${child}, REST API gone, both records gone"
  aws kinesis wait stream-not-exists --stream-name "${STREAM_NAME}" --region "${REGION}"
}

deploy_and_check_premise() { # usage: deploy_and_check_premise <phase>
  AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --region "${REGION}" --state-bucket "${STATE_BUCKET}"
  assert_exists "$1: the parent state ${STATE_KEY} was not written by the deploy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_exists "$1: the child state ${CHILD_STATE_KEY} was not written by the deploy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}"
  local child
  child="$(stream_status "${REGION}")"
  if [ "${child}" != "ACTIVE" ]; then
    echo "FAIL: $1: the child's stream in ${REGION} is ${child} after the deploy (want ACTIVE)" >&2
    exit 1
  fi
  API_ID="$(api_ids_by_name "${REGION}")" || {
    echo "FAIL: $1: REST API lookup undetermined (get-rest-apis in ${REGION} failed)" >&2
    exit 1
  }
  case "${API_ID}" in
    "" | None | *[[:space:]]*)
      echo "FAIL: $1: want exactly one REST API named ${API_NAME} in ${REGION} after the deploy, got: '${API_ID}'" >&2
      exit 1
      ;;
  esac
  echo "PASS: $1: deployed; the child's stream is ACTIVE and the REST API ${API_ID} exists in ${REGION}"
}

echo "=== Phase 0: creating the sentinel stream in ${CLI_REGION} ==="
PREEXISTING_STATUS="$(stream_status "${CLI_REGION}")"
if [ "${PREEXISTING_STATUS}" != "GONE" ]; then
  echo "FAIL: a stream named ${STREAM_NAME} already exists in ${CLI_REGION} (${PREEXISTING_STATUS}); this fixture does not delete a stream it did not create. If it is a leftover of an earlier run of this fixture, delete it with: aws kinesis delete-stream --stream-name ${STREAM_NAME} --region ${CLI_REGION}" >&2
  exit 1
fi
aws kinesis create-stream --stream-name "${STREAM_NAME}" --shard-count 1 --region "${CLI_REGION}"
SENTINEL_CREATED=1
aws kinesis wait stream-exists --stream-name "${STREAM_NAME}" --region "${CLI_REGION}"
SENTINEL_STATUS="$(stream_status "${CLI_REGION}")"
if [ "${SENTINEL_STATUS}" != "ACTIVE" ]; then
  echo "FAIL: the sentinel stream is ${SENTINEL_STATUS} after create (want ACTIVE)" >&2
  exit 1
fi
echo "PASS: sentinel ACTIVE in ${CLI_REGION}"

echo "=== Phase D1/D2: deploy ==="
deploy_and_check_premise "D2"

echo "=== Phase D3: cdkd destroy with AWS_REGION=${CLI_REGION} ==="
set +e
AWS_REGION="${CLI_REGION}" AWS_DEFAULT_REGION="${CLI_REGION}" node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --force > "${WORK_DIR}/destroy.log" 2>&1
D_RC=$?
set -e
assert_destroyed_in_stack_region "D3 (cdkd destroy)" "${D_RC}" "${WORK_DIR}/destroy.log"

echo "=== Phase S1: deploy ==="
deploy_and_check_premise "S1"

echo "=== Phase S2: cdkd state destroy with AWS_REGION=${CLI_REGION} ==="
set +e
AWS_REGION="${CLI_REGION}" AWS_DEFAULT_REGION="${CLI_REGION}" node "${LOCAL_DIST}" state destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET:-}" --yes > "${WORK_DIR}/state-destroy.log" 2>&1
S_RC=$?
set -e
assert_destroyed_in_stack_region "S2 (the state subcommand)" "${S_RC}" "${WORK_DIR}/state-destroy.log"

echo "=== Phase R1: deploy ==="
deploy_and_check_premise "R1"

echo "=== Phase R2: cdkd state destroy --region ${REGION} with AWS_REGION=${CLI_REGION} ==="
set +e
AWS_REGION="${CLI_REGION}" AWS_DEFAULT_REGION="${CLI_REGION}" node "${LOCAL_DIST}" state destroy "${STACK}" \
  --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes > "${WORK_DIR}/state-destroy-region.log" 2>&1
R_RC=$?
set -e
assert_destroyed_in_stack_region "R2 (the state subcommand with --region)" "${R_RC}" "${WORK_DIR}/state-destroy-region.log"

echo "[verify] PASS — destroy and state destroy (with and without --region) of a cross-region nested stack deleted the child's stream and the parent's Cloud Control-routed REST API in ${REGION} and left the same-named stream in ${CLI_REGION} alone (issues #4941, #5115)"
