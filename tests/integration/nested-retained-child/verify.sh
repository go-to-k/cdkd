#!/usr/bin/env bash
# go-to-k/cdkd#9241: a nested stack row with DeletionPolicy: Retain keeps its child's resources
# when the parent is destroyed. The child's records must move to a stack of their own, so a row
# re-added under the same id starts an empty child, and that child's rollback deletes only what it
# created. Also: a child record a cdkd before the fix left refuses a re-added row, and a deploy's
# removal keeps the row too. Interrupting the move itself is not reachable by a kill here (a few S3
# calls); the unit and property tests (nested-detach-pbt) cover every interrupt point.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

STACK="CdkdNestedRetainedChild9241"
CHILD_STACK="${STACK}~Kept"
KEPT_PREFIX="${STACK}-Kept-retained-"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/nested-retained-child"
CLI="node ${REPO_ROOT}/dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET env var is required"
  exit 1
fi

RUN_ID="$(node -p "require('node:crypto').randomBytes(6).toString('hex')")"
KEPT_QUEUE_NAME="${STACK}-k-${RUN_ID}"
READD_QUEUE_NAME="${STACK}-r-${RUN_ID}"
FAILED_QUEUE_NAME="${STACK}-f-${RUN_ID}"
# SQS refuses a name deleted under 60 s ago: the row re-added for good takes a fresh one.
NEW_QUEUE_NAME="${STACK}-n-${RUN_ID}"
PARENT_STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_STATE_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
LOG_DIR="$(mktemp -d)"
echo "[verify] region=${REGION} stack=${STACK} run=${RUN_ID} logs=${LOG_DIR}"

read_state() { # usage: read_state <key>  -> body on stdout, or nothing when absent
  aws s3 cp "s3://${STATE_BUCKET}/$1" - 2>"${LOG_DIR}/s3-read.err" || true
}

state_present() { # usage: state_present <key>
  local out
  if out="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "$1" 2>&1)"; then
    return 0
  fi
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    return 1
  fi
  echo "FAIL: head-object undetermined ($1): ${out}" >&2
  exit 1
}

kept_stacks() { # the record names under the kept-stack prefix, one per line
  local out
  out="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${KEPT_PREFIX}" \
    --output json)" || return 1
  printf '%s\n' "${out:-{\}}" | jq -r '(.Contents // [])[].Key | select(endswith("/state.json"))' \
    | sed -E 's#^cdkd/([^/]+)/.*#\1#' | sort -u
}

queue_url() { # usage: queue_url <name>
  aws sqs get-queue-url --queue-name "$1" --region "${REGION}" --query QueueUrl --output text
}

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) - attempting cleanup"
  fi
  if aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${PARENT_STATE_KEY}" >/dev/null 2>&1; then
    echo "[verify] cleanup: cdkd destroy ${STACK}"
    (cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force) || true
  fi
  for name in $(kept_stacks 2>/dev/null); do
    echo "[verify] cleanup: cdkd state destroy ${name}"
    ${CLI} state destroy "${name}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes || true
  done
  for q in "${KEPT_QUEUE_NAME}" "${READD_QUEUE_NAME}" "${FAILED_QUEUE_NAME}" "${NEW_QUEUE_NAME}"; do
    url="$(queue_url "${q}" 2>/dev/null)"
    [ -n "${url}" ] && aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1
  done
  case "${STACK}" in
    CdkdNestedRetainedChild9241?*) echo "teardown sweep refused: stack name widened (${STACK})" >&2 ;;
    CdkdNestedRetainedChild9241)
      for p in "cdkd/${STACK}/" "cdkd/${CHILD_STACK}/"; do
        aws s3 rm "s3://${STATE_BUCKET:-}/${p}" --recursive >/dev/null 2>&1
      done
      ;;
    *) echo "teardown sweep refused: unexpected stack name (${STACK})" >&2 ;;
  esac
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 1: install + build cdkd (root) + fixture deps"
(cd "${REPO_ROOT}" && CI=true pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi

if [ -n "$(kept_stacks)" ]; then
  echo "[verify] FAIL: premise: kept-stack records already exist under cdkd/${KEPT_PREFIX}; clean them first"
  exit 1
fi

echo "[verify] step 2: deploy the parent with its Retain nested row"
CHILD_QUEUE_NAME="${KEPT_QUEUE_NAME}" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  > "${LOG_DIR}/deploy1.log" 2>&1 || { sed 's/^/  /' "${LOG_DIR}/deploy1.log"; echo "[verify] FAIL: deploy 1"; exit 1; }
KEPT_URL="$(read_state "${CHILD_STATE_KEY}" | jq -r '.resources.KeptQueue.physicalId // empty')"
if [ -z "${KEPT_URL}" ] || [ "${KEPT_URL}" != "$(queue_url "${KEPT_QUEUE_NAME}")" ]; then
  echo "[verify] FAIL: premise: the child record names no live KeptQueue (${KEPT_URL:-none})"
  exit 1
fi
echo "[verify] step 2 ok: kept queue ${KEPT_URL}"

echo "[verify] step 3: destroy the parent: the Retain row's child becomes a stack of its own"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/destroy1.log" 2>&1 \
  || { sed 's/^/  /' "${LOG_DIR}/destroy1.log"; echo "[verify] FAIL: destroy 1"; exit 1; }
sed 's/^/  /' "${LOG_DIR}/destroy1.log"
if state_present "${PARENT_STATE_KEY}"; then echo "[verify] FAIL: the parent record survived its destroy"; exit 1; fi
if state_present "${CHILD_STATE_KEY}"; then
  echo "[verify] FAIL: #9241: the kept child's record is still at ${CHILD_STATE_KEY}, where a re-added row adopts it"
  exit 1
fi
KEPT_STACK="$(kept_stacks)"
if [ "$(printf '%s\n' "${KEPT_STACK}" | grep -c .)" -ne 1 ]; then
  echo "[verify] FAIL: expected exactly one kept-stack record under cdkd/${KEPT_PREFIX}, got: '${KEPT_STACK}'"
  exit 1
fi
if ! grep -qF "Kept nested stack" "${LOG_DIR}/destroy1.log"; then
  echo "[verify] FAIL: the destroy printed no 'Kept nested stack' line naming the new stack"
  exit 1
fi
KEPT_BODY="$(read_state "cdkd/${KEPT_STACK}/${REGION}/state.json")"
if [ "$(printf '%s' "${KEPT_BODY}" | jq -r '.resources.KeptQueue.physicalId // empty')" != "${KEPT_URL}" ] \
  || [ "$(printf '%s' "${KEPT_BODY}" | jq -r '.parentStack // "none"')" != "none" ] \
  || [ "$(printf '%s' "${KEPT_BODY}" | jq -r '.detachedFrom.stackName // empty')" != "${CHILD_STACK}" ] \
  || [ "$(printf '%s' "${KEPT_BODY}" | jq -r '.detachedFrom.complete // false')" != "true" ]; then
  echo "[verify] FAIL: the kept-stack record ${KEPT_STACK} is not the kept child as a top-level stack"
  printf '%s\n' "${KEPT_BODY}" | jq '{stackName, parentStack, detachedFrom, resources: (.resources | keys)}'
  exit 1
fi
if [ "$(queue_url "${KEPT_QUEUE_NAME}")" != "${KEPT_URL}" ]; then
  echo "[verify] FAIL: the Retain row's queue is gone after the destroy"
  exit 1
fi
echo "[verify] step 3 ok: kept as ${KEPT_STACK}"

echo "[verify] step 3b: a kept child record left at ${CHILD_STACK} (as a cdkd before #9241 left it) refuses the re-added row"
printf '%s' "${KEPT_BODY}" \
  | jq --arg n "${CHILD_STACK}" --arg p "${STACK}" --arg r "${REGION}" \
    '.stackName = $n | .parentStack = $p | .parentLogicalId = "Kept" | .parentRegion = $r | del(.detachedFrom)' \
  > "${LOG_DIR}/planted.json"
aws s3 cp "${LOG_DIR}/planted.json" "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" >/dev/null
for attempt in 1 2; do
  set +e
  CHILD_QUEUE_NAME="${READD_QUEUE_NAME}" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    > "${LOG_DIR}/deploy-planted-${attempt}.log" 2>&1
  RCP=$?
  set -e
  sed 's/^/  /' "${LOG_DIR}/deploy-planted-${attempt}.log"
  if [ "${RCP}" -eq 0 ]; then
    echo "[verify] FAIL: #9241: deploy ${attempt} created the row over a kept child record"
    exit 1
  fi
  if ! grep -qF "already holds resources" "${LOG_DIR}/deploy-planted-${attempt}.log"; then
    echo "[verify] FAIL: deploy ${attempt} failed without the kept-child refusal"
    exit 1
  fi
  assert_gone "the refused deploy ${attempt} created the re-added child's queue" \
    aws sqs get-queue-url --queue-name "${READD_QUEUE_NAME}" --region "${REGION}"
  if [ "$(read_state "${CHILD_STATE_KEY}" | jq -r '.resources.KeptQueue.physicalId // empty')" != "${KEPT_URL}" ]; then
    echo "[verify] FAIL: the refused deploy ${attempt} changed the kept child record"
    exit 1
  fi
done
aws s3 rm "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" >/dev/null
if state_present "${CHILD_STATE_KEY}"; then echo "[verify] FAIL: the planted record survived its removal"; exit 1; fi
echo "[verify] step 3b ok: refused twice, nothing created"

echo "[verify] step 4: re-add the row (RetainExceptOnCreate) and fail the deploy after its child is created"
set +e
ROW_POLICY=retain-except-on-create CHILD_QUEUE_NAME="${READD_QUEUE_NAME}" INJECT_FAIL=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/deploy2.log" 2>&1
RC2=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy2.log"
if [ "${RC2}" -eq 0 ]; then echo "[verify] FAIL: premise: the INJECT_FAIL deploy succeeded"; exit 1; fi
if ! grep -qF "Deploying nested stack ${CHILD_STACK}" "${LOG_DIR}/deploy2.log"; then
  echo "[verify] FAIL: premise: the re-added row's child never deployed"
  exit 1
fi
if ! grep -qF "KeptQueue" "${LOG_DIR}/deploy2.log"; then
  echo "[verify] FAIL: premise: the re-added child never reached its KeptQueue"
  exit 1
fi
if grep -qF "already holds resources" "${LOG_DIR}/deploy2.log"; then
  echo "[verify] FAIL: the re-added row was refused, but its child record should have been empty"
  exit 1
fi
if [ "$(queue_url "${KEPT_QUEUE_NAME}")" != "${KEPT_URL}" ]; then
  echo "[verify] FAIL: #9241: the rollback of the re-added row deleted the kept queue"
  exit 1
fi
assert_gone "the rollback left the re-added child's queue ${READD_QUEUE_NAME}" \
  aws sqs get-queue-url --queue-name "${READD_QUEUE_NAME}" --region "${REGION}"
if [ "$(read_state "cdkd/${KEPT_STACK}/${REGION}/state.json" | jq -r '.resources.KeptQueue.physicalId // empty')" != "${KEPT_URL}" ]; then
  echo "[verify] FAIL: the kept-stack record changed under the re-added row's deploy"
  exit 1
fi
echo "[verify] step 4 ok: the rollback deleted only the new child"

echo "[verify] step 4b: re-add the row with Retain and fail again: the rolled-back create is kept as a second stack"
set +e
CHILD_QUEUE_NAME="${FAILED_QUEUE_NAME}" INJECT_FAIL=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/deploy2b.log" 2>&1
RC2B=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy2b.log"
if [ "${RC2B}" -eq 0 ]; then echo "[verify] FAIL: premise: the second INJECT_FAIL deploy succeeded"; exit 1; fi
if ! grep -qF "Kept nested stack" "${LOG_DIR}/deploy2b.log"; then
  echo "[verify] FAIL: the rollback of a Retain row's create printed no 'Kept nested stack' line"
  exit 1
fi
if state_present "${CHILD_STATE_KEY}"; then
  echo "[verify] FAIL: the rollback left the rolled-back child's record at ${CHILD_STATE_KEY}"
  exit 1
fi
FAILED_STACK="$(kept_stacks | grep -vxF "${KEPT_STACK}" || true)"
if [ "$(printf '%s\n' "${FAILED_STACK}" | grep -c .)" -ne 1 ]; then
  echo "[verify] FAIL: expected one more kept-stack record beside ${KEPT_STACK}, got: '${FAILED_STACK}'"
  exit 1
fi
FAILED_URL="$(queue_url "${FAILED_QUEUE_NAME}" 2>"${LOG_DIR}/failed-queue.err" || true)"
if [ -z "${FAILED_URL}" ]; then
  echo "[verify] FAIL: the Retain rollback did not keep the rolled-back child's queue ${FAILED_QUEUE_NAME}"
  cat "${LOG_DIR}/failed-queue.err" || true
  exit 1
fi
if [ "$(read_state "cdkd/${FAILED_STACK}/${REGION}/state.json" | jq -r '.resources.KeptQueue.physicalId // empty')" != "${FAILED_URL}" ]; then
  echo "[verify] FAIL: the second kept stack does not hold the rolled-back child's live queue"
  exit 1
fi
if [ "$(queue_url "${KEPT_QUEUE_NAME}")" != "${KEPT_URL}" ] \
  || [ "$(read_state "cdkd/${KEPT_STACK}/${REGION}/state.json" | jq -r '.resources.KeptQueue.physicalId // empty')" != "${KEPT_URL}" ]; then
  echo "[verify] FAIL: the second rollback touched the first kept stack"
  exit 1
fi
${CLI} state destroy "${FAILED_STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes \
  > "${LOG_DIR}/destroy-failed-kept.log" 2>&1 || { sed 's/^/  /' "${LOG_DIR}/destroy-failed-kept.log"; echo "[verify] FAIL: state destroy ${FAILED_STACK}"; exit 1; }
assert_gone "the second kept stack's destroy left its queue ${FAILED_QUEUE_NAME}" \
  aws sqs get-queue-url --queue-name "${FAILED_QUEUE_NAME}" --region "${REGION}"
echo "[verify] step 4b ok: kept as ${FAILED_STACK}, then destroyed"

echo "[verify] step 5: re-add the row for good: a new, empty child"
CHILD_QUEUE_NAME="${NEW_QUEUE_NAME}" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  > "${LOG_DIR}/deploy3.log" 2>&1 || { sed 's/^/  /' "${LOG_DIR}/deploy3.log"; echo "[verify] FAIL: deploy 3"; exit 1; }
NEW_URL="$(read_state "${CHILD_STATE_KEY}" | jq -r '.resources.KeptQueue.physicalId // empty')"
if [ -z "${NEW_URL}" ] || [ "${NEW_URL}" = "${KEPT_URL}" ] || [ "${NEW_URL}" != "$(queue_url "${NEW_QUEUE_NAME}")" ]; then
  echo "[verify] FAIL: the re-added row's child does not hold its own new queue (${NEW_URL:-none})"
  exit 1
fi
echo "[verify] step 5 ok: new child queue ${NEW_URL}"

echo "[verify] step 6: destroy the kept stack by name"
${CLI} state destroy "${KEPT_STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes \
  > "${LOG_DIR}/destroy-kept.log" 2>&1 || { sed 's/^/  /' "${LOG_DIR}/destroy-kept.log"; echo "[verify] FAIL: state destroy ${KEPT_STACK}"; exit 1; }
assert_gone "the kept stack's destroy left its queue ${KEPT_QUEUE_NAME}" \
  aws sqs get-queue-url --queue-name "${KEPT_QUEUE_NAME}" --region "${REGION}"
if state_present "cdkd/${KEPT_STACK}/${REGION}/state.json"; then
  echo "[verify] FAIL: the kept stack's record survived its destroy"
  exit 1
fi
if [ "$(queue_url "${NEW_QUEUE_NAME}")" != "${NEW_URL}" ]; then
  echo "[verify] FAIL: destroying the kept stack touched the re-added row's queue"
  exit 1
fi
echo "[verify] step 6 ok"

echo "[verify] step 7: remove the row by deploy: the deploy's removal keeps the second lifetime under another name"
REMOVE_ROW=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/deploy-remove.log" 2>&1 \
  || { sed 's/^/  /' "${LOG_DIR}/deploy-remove.log"; echo "[verify] FAIL: deploy removing the row"; exit 1; }
sed 's/^/  /' "${LOG_DIR}/deploy-remove.log"
if ! grep -qF "Kept nested stack" "${LOG_DIR}/deploy-remove.log"; then
  echo "[verify] FAIL: the removal printed no 'Kept nested stack' line"
  exit 1
fi
if state_present "${CHILD_STATE_KEY}"; then echo "[verify] FAIL: the removal left ${CHILD_STATE_KEY}"; exit 1; fi
if [ "$(read_state "${PARENT_STATE_KEY}" | jq -r '.resources.Kept // empty')" != "" ]; then
  echo "[verify] FAIL: the parent still records the removed row"
  exit 1
fi
KEPT_STACK_2="$(kept_stacks)"
if [ "$(printf '%s\n' "${KEPT_STACK_2}" | grep -c .)" -ne 1 ] || [ "${KEPT_STACK_2}" = "${KEPT_STACK}" ]; then
  echo "[verify] FAIL: expected one new kept-stack record, got: '${KEPT_STACK_2}'"
  exit 1
fi
if [ "$(read_state "cdkd/${KEPT_STACK_2}/${REGION}/state.json" | jq -r '.resources.KeptQueue.physicalId // empty')" != "${NEW_URL}" ] \
  || [ "$(queue_url "${NEW_QUEUE_NAME}")" != "${NEW_URL}" ]; then
  echo "[verify] FAIL: the second kept stack does not hold the live re-added queue"
  exit 1
fi
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/destroy2.log" 2>&1 \
  || { sed 's/^/  /' "${LOG_DIR}/destroy2.log"; echo "[verify] FAIL: destroy 2"; exit 1; }
${CLI} state destroy "${KEPT_STACK_2}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes \
  > "${LOG_DIR}/destroy-kept2.log" 2>&1 || { sed 's/^/  /' "${LOG_DIR}/destroy-kept2.log"; echo "[verify] FAIL: state destroy ${KEPT_STACK_2}"; exit 1; }
assert_gone "the second kept stack's destroy left its queue ${NEW_QUEUE_NAME}" \
  aws sqs get-queue-url --queue-name "${NEW_QUEUE_NAME}" --region "${REGION}"
for key in "${PARENT_STATE_KEY}" "${CHILD_STATE_KEY}" "cdkd/${KEPT_STACK_2}/${REGION}/state.json"; do
  if state_present "${key}"; then echo "[verify] FAIL: ${key} survived"; exit 1; fi
done
echo "[verify] step 7 ok"

echo "[verify] PASS"
