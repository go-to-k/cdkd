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

STACK="CdkdDiffFailOnDestructiveExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
NESTED="CdkdDiffFailOnNestedExample"
P_INPLACE="/cdkd-integ/fail-on/inplace"
P_RENAMED_A="/cdkd-integ/fail-on/renamed-a"
P_RENAMED_B="/cdkd-integ/fail-on/renamed-b"
P_KEPT="/cdkd-integ/fail-on/kept"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-4429-fail-on.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

export CDKD_INTEG_RUN_ID="$(date +%s)-$$"
QUEUE_PREFIX="cdkd-8311-${CDKD_INTEG_RUN_ID}"
NESTED_PREFIX="cdkd-9031-${CDKD_INTEG_RUN_ID}"

queue_url() {
  aws sqs get-queue-url --queue-name "${QUEUE_PREFIX}-$1" --region "${REGION}" --query QueueUrl --output text
}

visibility() {
  aws sqs get-queue-attributes --queue-url "$(queue_url updated)" --region "${REGION}" \
    --attribute-names VisibilityTimeout --query Attributes.VisibilityTimeout --output text
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${LOG}"
  if [ "${QUEUES_STARTED:-0}" = 1 ]; then
    for suffix in updated original replaced removed; do
      if url="$(queue_url "${suffix}" 2>/dev/null)"; then
        aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1 || true
      fi
    done
  fi
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  if [ "${NESTED_STARTED:-0}" = 1 ] &&
    ! node "${LOCAL_DIST}" state destroy "${NESTED}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >"${LOG}" 2>&1; then
    echo "WARN: cleanup could not destroy ${NESTED}; its IAM role and SSM parameters may remain" >&2
    tail -20 "${LOG}" >&2
  fi
  rm -f "${LOG}"
  for p in "${P_INPLACE}" "${P_RENAMED_A}" "${P_RENAMED_B}" "${P_KEPT}"; do
    aws ssm delete-parameter --name "${p}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for suffix in a b; do
    if url="$(aws sqs get-queue-url --queue-name "${NESTED_PREFIX}-${suffix}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"; then
      aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

param_value() {
  aws ssm get-parameter --name "$1" --region "${REGION}" --query 'Parameter.Value' --output text
}

run_cdkd() {
  RC=0
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    </dev/null >"${LOG}" 2>&1 || RC=$?
}

expect_rc() { # usage: expect_rc <code> <what>
  if [ "${RC}" != "$1" ]; then
    echo "FAIL: $2: expected exit $1, got ${RC}" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

expect_log() { # usage: expect_log <fixed string>
  if ! grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output lacks: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

expect_no_log() { # usage: expect_no_log <fixed string>
  if grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output unexpectedly contains: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

echo "==> Phase 1: baseline deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(param_value "${P_INPLACE}")" = "v1" ] || { echo "FAIL: baseline value is not v1" >&2; exit 1; }
param_value "${P_KEPT}" >/dev/null

echo "==> Phase 2: an in-place update is not destructive"
CDKD_TEST_UPDATE=inplace run_cdkd diff "${STACK}" --fail-on=destructive
expect_rc 0 "diff --fail-on=destructive over an in-place update"
expect_no_log "destructive change(s)"
CDKD_TEST_UPDATE=inplace run_cdkd diff "${STACK}" --fail-on=any-change
expect_rc 1 "diff --fail-on=any-change over an in-place update"
CDKD_TEST_UPDATE=inplace run_cdkd diff "${STACK}" --fail
expect_rc 1 "diff --fail over an in-place update"
CDKD_TEST_UPDATE=inplace run_cdkd deploy "${STACK}" --require-approval=destructive
expect_rc 0 "deploy --require-approval=destructive over an in-place update"
expect_no_log "requires approval"
[ "$(param_value "${P_INPLACE}")" = "v2" ] || { echo "FAIL: in-place value did not reach AWS" >&2; exit 1; }

echo "==> Phase 3: a replacement and an orphaning are destructive"
CDKD_TEST_UPDATE=destructive run_cdkd diff "${STACK}" --fail-on=destructive
expect_rc 1 "diff --fail-on=destructive over a replacement + orphaning"
expect_log "Found 2 destructive change(s) (--fail-on=destructive):"
expect_log "${STACK}: AWS::SSM::Parameter ${STACK}/Renamed Renamed9CF9602B will be replaced"
expect_log "${STACK}: AWS::SSM::Parameter ${STACK}/Kept Kept118DB03B will be orphaned"
CDKD_TEST_UPDATE=destructive run_cdkd diff "${STACK}" --fail-on=destructive \
  --allow-change 'AWS::SSM::Parameter#Name'
expect_rc 1 "property rule must not allow orphaning"
expect_log "Found 1 destructive change(s)"
expect_log "${STACK}/Kept Kept118DB03B will be orphaned"
CDKD_TEST_UPDATE=destructive run_cdkd diff "${STACK}" --fail-on=destructive \
  --allow-change 'AWS::SSM::Parameter#Name' --allow-change "destructive=${STACK}/Kept"
expect_rc 0 "both destructive changes explicitly allowed"
expect_log '2 change(s) allowed by --allow-change'
RC=0
CDKD_TEST_UPDATE=destructive node "${LOCAL_DIST}" diff "${STACK}" --fail-on=destructive --json \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null >"${LOG}" 2>/dev/null || RC=$?
expect_rc 1 "diff --fail-on=destructive --json"
IMPACTS="$(node -e '
  const nodes = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  console.log(nodes.flatMap((n) => n.destructiveChanges.map((c) => c.impact)).sort().join(","));
' "${LOG}")"
if [ "${IMPACTS}" != "WILL_ORPHAN,WILL_REPLACE" ]; then
  echo "FAIL: --json destructiveChanges impacts: '${IMPACTS}'" >&2
  exit 1
fi
CDKD_TEST_UPDATE=destructive run_cdkd deploy "${STACK}" --require-approval=destructive \
  --allow-change 'AWS::SSM::Parameter#Name' --allow-change "${STACK}/Kept"
expect_rc 1 "allowing the plan does not bypass stateful replacement protection"
expect_log "Re-run with --force-stateful-recreation"

CDKD_TEST_UPDATE=destructive run_cdkd deploy "${STACK}" --require-approval=destructive \
  --force-stateful-recreation
expect_rc 1 "deploy --require-approval=destructive without a terminal"
expect_log "requires approval (--require-approval=destructive), but stdin is not interactive"
expect_log 'add them to "allowChange" in cdk.json'
expect_log "Destructive changes:"
param_value "${P_RENAMED_A}" >/dev/null
param_value "${P_KEPT}" >/dev/null
assert_gone "replacement ${P_RENAMED_B} was created by a refused deploy" \
  aws ssm get-parameter --name "${P_RENAMED_B}" --region "${REGION}"

CDKD_TEST_UPDATE=destructive run_cdkd deploy "${STACK}" --require-approval=destructive \
  --allow-change 'AWS::SSM::Parameter#Name' --allow-change "${STACK}/Kept" \
  --force-stateful-recreation
expect_rc 0 "deploy with both destructive changes allowed without a terminal"
expect_log '2 change(s) allowed by --allow-change'
param_value "${P_RENAMED_B}" >/dev/null
assert_gone "replaced ${P_RENAMED_A} survived the replacement" \
  aws ssm get-parameter --name "${P_RENAMED_A}" --region "${REGION}"
[ "$(param_value "${P_KEPT}")" = "kept" ] || { echo "FAIL: RETAIN parameter was not kept" >&2; exit 1; }

echo "==> Phase 4: --allow-change on SQS updates, replacements and deletions"
QUEUES_STARTED=1
CDKD_TEST_UPDATE=queues run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy three queues"
queue_url removed >/dev/null
queue_url original >/dev/null
[ "$(visibility)" = 30 ] || { echo "FAIL: expected default queue visibility" >&2; exit 1; }

UPDATE_RULE="${STACK}/UpdatedQueue#VisibilityTimeout"
CDKD_TEST_UPDATE=queues-update run_cdkd diff "${STACK}" --fail-on=any-change \
  --allow-change "${UPDATE_RULE}" --allow-change '**#Tags'
expect_rc 0 "diff with the visibility update allowed"
expect_log "0 to create, 1 to update, 0 to delete"
expect_log "${UPDATE_RULE} (allowed by"
CDKD_TEST_UPDATE=queues-update run_cdkd deploy "${STACK}" --require-approval=any-change \
  --allow-change "${UPDATE_RULE}"
expect_rc 0 "deploy with only the visibility update allowed"
expect_log "1 change(s) allowed by --allow-change (--require-approval=any-change)"
expect_log "${UPDATE_RULE} (allowed by"
# SQS can serve the old value for up to a minute after SetQueueAttributes.
for ((attempt=0; ; attempt++)); do
  current="$(visibility)"
  if [ "${current}" = 120 ]; then break; fi
  if [ "${current}" != 30 ] || [ "${attempt}" -ge 30 ]; then
    echo "FAIL: expected SQS visibility 120 after update, got ${current}" >&2
    exit 1
  fi
  sleep 2
done

CDKD_TEST_UPDATE=queues-move run_cdkd deploy "${STACK}" --require-approval=destructive \
  --allow-change "destructive=${STACK}/MovedQueue" --force-stateful-recreation
expect_rc 1 "allowing a move destination still warns about deleting the source"
expect_log "requires approval (--require-approval=destructive)"
expect_log "moved to ${STACK}.MovedQueue"
expect_log "1 to create, 0 to update, 1 to delete"

CDKD_TEST_UPDATE=queues-mixed run_cdkd deploy "${STACK}" --require-approval=destructive \
  --allow-change "destructive=${UPDATE_RULE}" --force-stateful-recreation
expect_rc 1 "a non-destructive update remains in the summary alongside a replacement"
expect_log "requires approval (--require-approval=destructive)"
expect_log "0 to create, 2 to update, 0 to delete"
expect_no_log "allowed by --allow-change"

CDKD_TEST_UPDATE=queues-mixed run_cdkd deploy "${STACK}" --require-approval=any-change \
  --allow-change "${UPDATE_RULE}" --force-stateful-recreation
expect_rc 1 "unapproved replacement alongside a permitted update"
expect_log "requires approval (--require-approval=any-change), but stdin is not interactive"
expect_log "${UPDATE_RULE} (allowed by"
[ "$(visibility)" = 120 ] || { echo "FAIL: refused deploy changed queue visibility" >&2; exit 1; }
queue_url original >/dev/null
assert_gone "refused deploy replaced a queue" \
  aws sqs get-queue-url --queue-name "${QUEUE_PREFIX}-replaced" --region "${REGION}"

CDKD_TEST_UPDATE=queues-destructive run_cdkd diff "${STACK}" --fail-on=destructive \
  --allow-change "${STACK}/RemovedQueue"
expect_rc 1 "destructive diff with only deletion allowed"
expect_log "Found 1 destructive change(s) (--fail-on=destructive)"
expect_log "${STACK}/ReplacedQueue ReplacedQueue0853E749 will be replaced"
expect_log "${STACK}/RemovedQueue (allowed by '${STACK}/RemovedQueue')"
CDKD_TEST_UPDATE=queues-destructive run_cdkd diff "${STACK}" --fail-on=destructive \
  --allow-change "${STACK}/RemovedQueue" --allow-change 'destructive=AWS::SQS::Queue#QueueName' \
  --allow-change 'destructive=**#Tags'
expect_rc 0 "destructive diff with deletion and replacement allowed"
expect_log "2 change(s) allowed by --allow-change (--fail-on=destructive)"
expect_log "${STACK}/ReplacedQueue#QueueName (allowed by 'destructive=AWS::SQS::Queue#QueueName')"
expect_no_log "❌"
expect_log "[~] ReplacedQueue0853E749"
expect_log "[-] RemovedQueue5C456F3A"

CDKD_TEST_UPDATE=queues-remove run_cdkd deploy "${STACK}" --require-approval=destructive \
  --allow-change 'destructive=AWS::SQS::Queue'
expect_rc 0 "deploy with queue deletion allowed by type"
expect_log "1 change(s) allowed by --allow-change (--require-approval=destructive)"
expect_log "${STACK}/RemovedQueue (allowed by 'destructive=AWS::SQS::Queue')"
assert_gone "permitted deletion did not remove the queue" \
  aws sqs get-queue-url --queue-name "${QUEUE_PREFIX}-removed" --region "${REGION}"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e '.resources | has("UpdatedQueue43142D3B") and has("ReplacedQueue0853E749") and (has("RemovedQueue5C456F3A") | not)' >/dev/null || {
    echo "FAIL: expected the two surviving queues in state after deletion" >&2
    exit 1
  }

echo "==> Phase 5: a nested stack fed by values the parent's deploy changes"
nested_reader_log() { # the block of the nested stack that reads the values
  sed -n '/Nested stack: .*Reader/,$p' "${LOG}"
}
NESTED_STARTED=1
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${NESTED}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
CDKD_TEST_UPDATE= run_cdkd diff "${NESTED}" --recursive --fail
expect_rc 0 "diff of the unchanged nested tree"

CDKD_TEST_UPDATE=nested-moved run_cdkd diff "${NESTED}" --recursive --fail-on=broadening
expect_rc 1 "diff --fail-on=broadening over a nested policy the parent widens"
expect_log "broadens permissions (--fail-on=broadening)"
if ! nested_reader_log | grep -qF "AWS::IAM::Policy"; then
  echo "FAIL: the nested policy is not listed" >&2
  cat "${LOG}" >&2
  exit 1
fi
if nested_reader_log | grep -qF "AWS::SQS::Queue"; then
  echo "FAIL: the nested queue is listed although its name does not change" >&2
  cat "${LOG}" >&2
  exit 1
fi
CDKD_TEST_UPDATE=nested-moved run_cdkd diff "${NESTED}" --fail-on=destructive
expect_rc 0 "diff --fail-on=destructive without a replacement"
CDKD_TEST_UPDATE=nested-moved run_cdkd deploy "${NESTED}" --yes
expect_rc 0 "deploy of the widened nested policy"

CDKD_TEST_UPDATE=nested-queue-moved run_cdkd diff "${NESTED}" --fail-on=broadening
expect_rc 0 "diff --fail-on=broadening without a permission change"
CDKD_TEST_UPDATE=nested-queue-moved run_cdkd diff "${NESTED}" --fail-on=destructive
expect_rc 1 "diff --fail-on=destructive over a queue renamed through two nested stacks"
expect_log "Found 1 destructive change(s) (--fail-on=destructive):"
expect_log "AWS::SQS::Queue"
CDKD_TEST_UPDATE=nested-queue-moved run_cdkd deploy "${NESTED}" --yes --force-stateful-recreation
expect_rc 0 "deploy of the renamed nested queue"
aws sqs get-queue-url --queue-name "${NESTED_PREFIX}-b" --region "${REGION}" >/dev/null
CDKD_TEST_UPDATE=nested-queue-moved run_cdkd diff "${NESTED}" --recursive --fail
expect_rc 0 "diff after the nested changes were deployed"

echo "==> Phase 6: destroy"
CDKD_TEST_UPDATE=nested-queue-moved node "${LOCAL_DIST}" destroy "${NESTED}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for suffix in a b; do
  assert_gone "nested queue ${suffix} still exists after destroy" \
    aws sqs get-queue-url --queue-name "${NESTED_PREFIX}-${suffix}" --region "${REGION}"
done
LEFT_STATE="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${NESTED}" \
  --query "Contents[?ends_with(Key, '/state.json')].Key" --output text)"
if [ -n "${LEFT_STATE}" ] && [ "${LEFT_STATE}" != "None" ]; then
  echo "FAIL: nested example state still exists after destroy: ${LEFT_STATE}" >&2
  exit 1
fi
CDKD_TEST_UPDATE=queues-remove node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for suffix in updated original; do
  assert_gone "queue ${suffix} still exists after destroy" \
    aws sqs get-queue-url --queue-name "${QUEUE_PREFIX}-${suffix}" --region "${REGION}"
done
for p in "${P_INPLACE}" "${P_RENAMED_B}"; do
  assert_gone "parameter ${p} still exists after destroy" \
    aws ssm get-parameter --name "${p}" --region "${REGION}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws ssm delete-parameter --name "${P_KEPT}" --region "${REGION}" >/dev/null
assert_gone "orphaned ${P_KEPT} still exists after the sweep" \
  aws ssm get-parameter --name "${P_KEPT}" --region "${REGION}"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — diff --fail-on=destructive and deploy --require-approval=destructive"
