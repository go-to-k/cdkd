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

STACK="CdkdDestroyInterruptExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# Not `aws s3 ls`: it exits 1 with empty output for "no keys", indistinguishable from a silenced
# error.
# Seconds from the first line with $2 to the first later line with $3, by the log's own timestamps.
# Prints "none" without a start line and "unfinished" without an end line.
seconds_between() { # usage: seconds_between <log> <start text> <end text>
  python3 -c '
import datetime, re, sys
path, first, last = sys.argv[1:]
start = None
for line in open(path, encoding="utf-8", errors="replace"):
    line = re.sub(r"\x1b\[[0-9;]*m", "", line)
    stamp = re.match(r"(\d{4}-\d\d-\d\dT[\d:.]+)Z", line)
    if not stamp:
        continue
    when = datetime.datetime.fromisoformat(stamp.group(1))
    if start is None:
        start = when if first in line else None
    elif last in line:
        print(int((when - start).total_seconds()))
        sys.exit(0)
print("none" if start is None else "unfinished")
' "$@"
}

# #804: the custom resource delete stalled ~10 minutes in a wait for its handler function.
assert_cr_delete_prompt() { # usage: assert_cr_delete_prompt <destroy log>
  local took
  took="$(seconds_between "$1" "Deleting custom resource CrProbe" "CrProbe (AWS::CloudFormation::CustomResource) deleted")"
  case "${took}" in
    none) echo "    NOTE: this destroy did not delete the custom resource" ;;
    unfinished)
      echo "FAIL: the custom resource delete started and never finished" >&2
      exit 1
      ;;
    *)
      if [ "${took}" -ge 120 ]; then
        echo "FAIL: the custom resource delete took ${took}s (>=120s) — suggests the #804 stall regressed" >&2
        exit 1
      fi
      echo "    OK: the custom resource was deleted in ${took}s"
      ;;
  esac
}

state_exists() {
  ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
}

lock_exists() {
  ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
}

# Call only after `wait`: a live process legitimately holds the lock; its S3 delete may lag the
# exit.
wait_for_lock_release() {
  local tries=0
  while [ "${tries}" -lt 10 ]; do
    if ! lock_exists; then
      return 0
    fi
    sleep 0.5
    tries=$((tries + 1))
  done
  return 1
}

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if ! state_exists; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi
echo "    OK: deploy created state file"

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
FN_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.physicalId] | first')
VPC_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::VPC") | .value.physicalId] | first')
ROLE_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role") | .value.physicalId] | first')
SG_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup") | .value.physicalId] | first')
PARAM_NAMES=$(echo "${STATE}" | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::SSM::Parameter") | .value.physicalId')
echo "    resolved backing Lambda: ${FN_NAME}"
echo "    resolved VPC: ${VPC_ID}"
echo "    resolved IAM role: ${ROLE_NAME}"
echo "    resolved SecurityGroup: ${SG_ID}"
echo "    resolved SSM parameters:"
echo "${PARAM_NAMES}" | sed 's/^/      - /'

# Safety: run `--all` only under the empty prefix; on the shared one a regression destroys every
# stack in the bucket.
echo "==> Phase 1b: an unsynthesizable app refuses --all and wildcards"
BROKEN_APP="sh -c 'echo cdkd-3839-broken-app >&2; exit 3'"
EMPTY_PREFIX="cdkd-3839-empty-${RANDOM}${RANDOM}"
# Read the first key, not KeyCount: under `--output text` it prints `None` when empty and applies
# per page.
set +e
EMPTY_FIRST_KEY=$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "${EMPTY_PREFIX}/" \
  --max-items 1 --query 'Contents[0].Key' --output text 2>&1)
EMPTY_LIST_RC=$?
set -e
if [ "${EMPTY_LIST_RC}" -ne 0 ]; then
  echo "FAIL: could not list state prefix ${EMPTY_PREFIX}/ (rc=${EMPTY_LIST_RC}): ${EMPTY_FIRST_KEY}" >&2
  exit 1
fi
if [ "${EMPTY_FIRST_KEY}" != "None" ]; then
  echo "FAIL: state prefix ${EMPTY_PREFIX}/ is not empty (first key: ${EMPTY_FIRST_KEY}); the --all arm needs an empty one" >&2
  exit 1
fi
if [ -z "${FN_NAME}" ] || [ "${FN_NAME}" = "null" ]; then
  echo "FAIL: no backing Lambda resolved from state, so Phase 1b cannot prove the stack intact" >&2
  exit 1
fi
ETAG_BEFORE=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ -z "${ETAG_BEFORE}" ]; then
  echo "FAIL: could not read the state object's ETag before Phase 1b" >&2
  exit 1
fi

set +e
WILDCARD_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}*" --app "${BROKEN_APP}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
WILDCARD_RC=$?
set -e
printf '%s\n' "${WILDCARD_OUT}"
if [ "${WILDCARD_RC}" -ne 1 ]; then
  echo "FAIL: destroy '${STACK}*' with an unsynthesizable app exited ${WILDCARD_RC}, expected 1" >&2
  exit 1
fi
if ! grep -qF "${STACK}* selects among the stacks this app synthesizes, and the app could not be synthesized; refusing to fall back to every stack in state" <<<"${WILDCARD_OUT}"; then
  echo "FAIL: the wildcard refusal did not name the pattern and the failed synth" >&2
  exit 1
fi
if ! grep -qF "Caused by: CDK app exited with code 3" <<<"${WILDCARD_OUT}"; then
  echo "FAIL: the wildcard refusal did not surface the synth error" >&2
  exit 1
fi
ETAG_AFTER=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)
if [ "${ETAG_AFTER}" != "${ETAG_BEFORE}" ]; then
  echo "FAIL: state object changed across a refused destroy (${ETAG_BEFORE} -> ${ETAG_AFTER})" >&2
  exit 1
fi
if lock_exists; then
  echo "FAIL: a refused destroy left a lock object at ${LOCK_KEY}" >&2
  exit 1
fi
if gone_probe aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"; then
  echo "FAIL: backing Lambda ${FN_NAME} is gone after a refused destroy" >&2
  exit 1
fi
echo "    OK: wildcard refused (rc=1, synth error surfaced); state, lock and Lambda untouched"

set +e
ALL_OUT=$(node "${LOCAL_DIST}" destroy --all --app "${BROKEN_APP}" \
  --state-bucket "${STATE_BUCKET}" --state-prefix "${EMPTY_PREFIX}" --region "${REGION}" --force 2>&1)
ALL_RC=$?
set -e
printf '%s\n' "${ALL_OUT}"
if [ "${ALL_RC}" -ne 1 ]; then
  echo "FAIL: destroy --all with an unsynthesizable app exited ${ALL_RC}, expected 1" >&2
  exit 1
fi
if ! grep -qF -- "--all selects among the stacks this app synthesizes, and the app could not be synthesized; refusing to fall back to every stack in state" <<<"${ALL_OUT}"; then
  echo "FAIL: the --all refusal did not name --all and the failed synth" >&2
  exit 1
fi
if ! grep -qF "Caused by: CDK app exited with code 3" <<<"${ALL_OUT}"; then
  echo "FAIL: the --all refusal did not surface the synth error" >&2
  exit 1
fi
echo "    OK: --all refused (rc=1, synth error surfaced)"

set +e
EXACT_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" --app "${BROKEN_APP}" \
  --state-bucket "${STATE_BUCKET}" --state-prefix "${EMPTY_PREFIX}" --region "${REGION}" --force 2>&1)
EXACT_RC=$?
set -e
printf '%s\n' "${EXACT_OUT}"
if [ "${EXACT_RC}" -ne 0 ]; then
  echo "FAIL: destroy of an exact name with an unsynthesizable app exited ${EXACT_RC}, expected 0" >&2
  exit 1
fi
if ! grep -qF "No matching stacks found in state" <<<"${EXACT_OUT}"; then
  echo "FAIL: the exact-name control did not reach the state fallback" >&2
  exit 1
fi
if grep -qF "selects among the stacks this app synthesizes" <<<"${EXACT_OUT}"; then
  echo "FAIL: an exact name was refused like a wildcard" >&2
  exit 1
fi
echo "    OK: exact name reached the state fallback"

# Keep both arms on the empty prefix: a regressed `--all` on the shared one destroys every stack
# in the bucket.
echo "==> Phase 1c: state destroy refuses --all"
STATE_ALL_REFUSAL="no longer accepts --all: it destroyed every stack in the state bucket"
for STATE_ALL_ARGS in "--all" "${STACK} --all"; do
  set +e
  # Word-splitting STATE_ALL_ARGS is intentional.
  # shellcheck disable=SC2086
  STATE_ALL_OUT=$(node "${LOCAL_DIST}" state destroy ${STATE_ALL_ARGS} --yes \
    --state-bucket "${STATE_BUCKET:-}" --state-prefix "${EMPTY_PREFIX}" --region "${REGION}" 2>&1)
  STATE_ALL_RC=$?
  set -e
  printf '%s\n' "${STATE_ALL_OUT}"
  if [ "${STATE_ALL_RC}" -ne 1 ]; then
    echo "FAIL: state destroy ${STATE_ALL_ARGS} --yes exited ${STATE_ALL_RC}, expected 1" >&2
    exit 1
  fi
  if ! grep -qF -- "${STATE_ALL_REFUSAL}" <<<"${STATE_ALL_OUT}"; then
    echo "FAIL: state destroy ${STATE_ALL_ARGS} did not print the --all removal refusal" >&2
    exit 1
  fi
  if grep -qiF "unknown option" <<<"${STATE_ALL_OUT}"; then
    echo "FAIL: state destroy ${STATE_ALL_ARGS} hit commander's unknown-option error instead of the refusal" >&2
    exit 1
  fi
  echo "    OK: state destroy ${STATE_ALL_ARGS} refused (rc=1)"
done

set +e
STATE_EXACT_OUT=$(node "${LOCAL_DIST}" state destroy "${STACK}" --yes \
  --state-bucket "${STATE_BUCKET:-}" --state-prefix "${EMPTY_PREFIX}" --region "${REGION}" 2>&1)
STATE_EXACT_RC=$?
set -e
printf '%s\n' "${STATE_EXACT_OUT}"
if [ "${STATE_EXACT_RC}" -ne 1 ] || ! grep -qF "No state found for stack(s): ${STACK}" <<<"${STATE_EXACT_OUT}"; then
  echo "FAIL: state destroy of an exact name did not reach the state listing (rc=${STATE_EXACT_RC})" >&2
  exit 1
fi
if grep -qF -- "${STATE_ALL_REFUSAL}" <<<"${STATE_EXACT_OUT}"; then
  echo "FAIL: an exact state destroy name was refused like --all" >&2
  exit 1
fi
echo "    OK: exact name reached the state listing"

# SIGINT only on output printed after the handler registers (not the plan banner), else Node dies
# and strands the lock.
SIGINT_WAIT_MAX_S=30
DESTROY_LOG="$(mktemp)"

echo "==> Phase 2: destroy in background, then send one SIGINT mid-delete"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force --verbose >"${DESTROY_LOG}" 2>&1 &
DESTROY_PID=$!

interrupted_sent=0
deadline=$((SECONDS + SIGINT_WAIT_MAX_S))
while [ "${SECONDS}" -lt "${deadline}" ]; do
  if ! kill -0 "${DESTROY_PID}" 2>/dev/null; then
    break
  fi
  if grep -E -q "Building dependency graph|\) deleted" "${DESTROY_LOG}" 2>/dev/null; then
    echo "    delete loop started (handler registered) — sending SIGINT to PID ${DESTROY_PID}"
    kill -INT "${DESTROY_PID}" 2>/dev/null || true
    interrupted_sent=1
    break
  fi
  sleep 0.3
done

if [ "${interrupted_sent}" -eq 0 ] && kill -0 "${DESTROY_PID}" 2>/dev/null; then
  if grep -E -q "Building dependency graph|\) deleted" "${DESTROY_LOG}" 2>/dev/null; then
    echo "    handler registered but no per-resource delete yet within ${SIGINT_WAIT_MAX_S}s; sending SIGINT now"
    kill -INT "${DESTROY_PID}" 2>/dev/null || true
    interrupted_sent=1
  else
    echo "    WARNING: no handler-registration signal within ${SIGINT_WAIT_MAX_S}s — destroy appears stuck pre-handler; NOT sending SIGINT (would strand the lock via default-terminate)"
  fi
fi

DESTROY_RC=0
wait "${DESTROY_PID}" || DESTROY_RC=$?
echo "    first destroy exited rc=${DESTROY_RC}"
echo "----- first destroy log (tail) -----"
tail -n 25 "${DESTROY_LOG}" || true
echo "------------------------------------"
assert_cr_delete_prompt "${DESTROY_LOG}"

if state_exists; then
  echo "    interrupt landed mid-destroy — asserting #816 first-Ctrl-C contract"

  # Do not match a bare "interrupt": the stack name CdkdDestroyInterruptExample contains it.
  if grep -E -q "finishing in-flight deletes" "${DESTROY_LOG}"; then
    echo "    OK: destroy logged the graceful-interrupt drain notice"
  else
    echo "    NOTE: no explicit drain notice in log (interrupt may have landed between levels, before any in-flight delete); continuing"
  fi

  if ! wait_for_lock_release; then
    echo "FAIL: stack lock object still present after graceful interrupt (should be released)" >&2
    exit 1
  fi
  echo "    OK: stack lock was released after the interrupt (no 30m strand)"

  PRESERVED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
  REMAIN=$(echo "${PRESERVED}" | jq -r '.resources | length')
  echo "    OK: state preserved with ${REMAIN} resource(s) still listed (partial destroy)"
else
  echo "    NOTE: destroy finished before the interrupt could land (fast-account race);"
  echo "          state is already gone. The #816 contract is only assertable on an"
  echo "          actual interrupt, so skipping the lock/state-preserved asserts and"
  echo "          verifying the clean-end state below."
  if ! wait_for_lock_release; then
    echo "FAIL: stack lock object present after a completed destroy" >&2
    exit 1
  fi
fi

if state_exists; then
  echo "==> Phase 3: re-run destroy to completion (assert resume + CR fail-fast)"
  RERUN_LOG="$(mktemp)"
  RERUN_START=${SECONDS}
  RERUN_RC=0
  node "${LOCAL_DIST}" destroy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --force --verbose >"${RERUN_LOG}" 2>&1 || RERUN_RC=$?
  RERUN_ELAPSED=$((SECONDS - RERUN_START))
  echo "    re-run destroy exited rc=${RERUN_RC} in ${RERUN_ELAPSED}s"
  echo "----- re-run destroy log (tail) -----"
  tail -n 25 "${RERUN_LOG}" || true
  echo "-------------------------------------"

  if [ "${RERUN_RC}" -ne 0 ]; then
    echo "FAIL: re-run destroy exited non-zero (rc=${RERUN_RC}) — should resume cleanly" >&2
    exit 1
  fi
  echo "    OK: re-run destroy completed with rc=0 (clean resume)"

  # AWS can take ~20 minutes to release the network interfaces of the deleted VPC function. That
  # wait is not a stall of cdkd, so it does not count.
  ENI_WAIT="$(seconds_between "${RERUN_LOG}" "Cleaning up Lambda VPC ENIs for function" "(AWS::Lambda::Function) deleted")"
  case "${ENI_WAIT}" in none|unfinished) ENI_WAIT=0 ;; esac
  RERUN_OWN=$((RERUN_ELAPSED - ENI_WAIT))
  if [ "${RERUN_OWN}" -ge 180 ]; then
    echo "FAIL: re-run destroy took ${RERUN_OWN}s (>=180s) besides ${ENI_WAIT}s of network interface release — suggests the #804 CR GetFunction stall regressed" >&2
    exit 1
  fi
  echo "    OK: re-run finished in ${RERUN_OWN}s (< 180s) besides ${ENI_WAIT}s of network interface release — no 10m CR stall"

  assert_cr_delete_prompt "${RERUN_LOG}"
  if grep -E -q "currently in the following state: .?Pending|waitUntilFunctionActive" "${RERUN_LOG}"; then
    echo "FAIL: re-run log shows a long Lambda-waiter / CR stall signature (#804 regression)" >&2
    exit 1
  fi
  echo "    OK: re-run log shows no CR GetFunction stall signature"
else
  echo "==> Phase 3: state already gone from the completed Phase 2 destroy — skipping re-run"
fi

echo "==> Phase 4: assert fully gone (state + AWS resources)"

if state_exists; then
  echo "FAIL: state file still exists after destroy completion" >&2
  exit 1
fi
echo "    OK: state file is gone"

if ! wait_for_lock_release; then
  echo "FAIL: lock object still present at end of run" >&2
  exit 1
fi
echo "    OK: lock object is gone"

if [ -n "${FN_NAME}" ] && [ "${FN_NAME}" != "null" ]; then
  assert_gone "backing Lambda ${FN_NAME} still exists after destroy" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
  echo "    OK: backing Lambda is gone"
fi

if [ -n "${VPC_ID}" ] && [ "${VPC_ID}" != "null" ]; then
  assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
  echo "    OK: VPC is gone (subnets / SG / ENI implicitly cleared)"

  LEFT_ENIS=$(aws ec2 describe-network-interfaces --region "${REGION}" \
    --filters "Name=vpc-id,Values=${VPC_ID}" \
    --query 'length(NetworkInterfaces)' --output text)
  if [ "${LEFT_ENIS}" != "0" ] && [ "${LEFT_ENIS}" != "None" ]; then
    echo "FAIL: ${LEFT_ENIS} ENI(s) still attached to ${VPC_ID} after destroy" >&2
    exit 1
  fi
  echo "    OK: no leftover ENIs for the VPC"
fi

if [ -n "${SG_ID}" ] && [ "${SG_ID}" != "null" ]; then
  assert_gone "SecurityGroup ${SG_ID} still exists after destroy" aws ec2 describe-security-groups --group-ids "${SG_ID}" --region "${REGION}"
  echo "    OK: SecurityGroup is gone"
fi

if [ -n "${ROLE_NAME}" ] && [ "${ROLE_NAME}" != "null" ]; then
  assert_gone "IAM role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
  echo "    OK: IAM role is gone"
fi

if [ -n "${PARAM_NAMES}" ]; then
  while IFS= read -r pname; do
    [ -z "${pname}" ] && continue
    assert_gone "SSM parameter ${pname} still exists after destroy" aws ssm get-parameter --name "${pname}" --region "${REGION}"
  done <<EOF
${PARAM_NAMES}
EOF
  echo "    OK: all SSM parameters are gone"
fi

echo ""
echo "[verify] PASS"
