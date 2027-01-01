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
STACK="CdkdFirehoseEncryptionSwitchExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="cdkd-fhenc-${CDKD_TEST_RUN_ID}"
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"
JOURNAL_KEY="${STATE_PREFIX}rollback-journal.json"
echo "==> Run ${NAME}"

state() { # logical id
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce --arg id "$1" '.resources[$id]'
}
assert_no_state() {
  local key
  for key in "${STATE_KEY}" "${LOCK_KEY}" "${JOURNAL_KEY}"; do
    assert_gone "${key} exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  done
}
streams() { # names of this stack's streams
  aws firehose list-delivery-streams --region "${REGION}" --limit 100 \
    --exclusive-start-delivery-stream-name "${STACK}" --output json |
    jq -c --arg stack "${STACK}" '[.DeliveryStreamNames[] | select(startswith($stack + "-"))]'
}
STARTED=false
STREAM=""
cleanup() {
  (
    set +eu
    if [ "${STARTED}" = true ]; then
      case "${CDKD_TEST_RUN_ID}" in
        ????????????????) ;;
        *) echo "WARN: teardown sweep refused for '${CDKD_TEST_RUN_ID}'" >&2; return 1 ;;
      esac
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
      # `cdkd state destroy` already deleted it on a run that got that far.
      if [ -n "${STREAM:-}" ]; then
        local _i
        for _i in $(seq 1 30); do
          aws firehose describe-delivery-stream --delivery-stream-name "${STREAM}" --region "${REGION}" >/dev/null 2>&1 || break
          aws firehose delete-delivery-stream --delivery-stream-name "${STREAM}" --region "${REGION}" 2>/dev/null && break
          sleep 5
        done
      fi
      # The current state stays for `cdkd state destroy`.
      s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX}" noncurrent || true
    fi
  )
}
# EXIT owns teardown, even on interruption; the signal handler only reports it.
interrupted() { echo "Interrupted, cleaning up ${NAME}" >&2; }
trap cleanup EXIT
trap '(exit 130); interrupted; exit 130' INT
trap '(exit 143); interrupted; exit 143' TERM
assert_no_state
[ -d node_modules ] || npm install
# Before STARTED: the cleanup deletes what this lists.
[ "$(streams)" = "[]" ] || fail "a stream of an earlier run exists: $(streams)"
STARTED=true

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes "$@"
}
encryption() {
  aws firehose describe-delivery-stream --delivery-stream-name "${STREAM}" --region "${REGION}" \
    --query DeliveryStreamDescription.DeliveryStreamEncryptionConfiguration.Status --output text
}
interval() {
  aws firehose describe-delivery-stream --delivery-stream-name "${STREAM}" --region "${REGION}" \
    --query 'DeliveryStreamDescription.Destinations[0].ExtendedS3DestinationDescription.BufferingHints.IntervalInSeconds' \
    --output text
}
unset CDKD_TEST_UPDATE
echo "==> Deploy"
deploy
STREAM="$(state Stream | jq -er '.physicalId')"
[ "$(interval)" = 60 ] || fail "the stream buffers for $(interval) s, not 60"

echo "==> An update while the encryption is being enabled outside cdkd"
aws firehose start-delivery-stream-encryption --delivery-stream-name "${STREAM}" --region "${REGION}" \
  --delivery-stream-encryption-configuration-input KeyType=AWS_OWNED_CMK
[ "$(encryption)" = ENABLING ] || fail "the encryption reads $(encryption), not ENABLING"
out="$(CDKD_TEST_UPDATE=true deploy --verbose 2>&1)" || fail "the update during the switch failed: ${out}"
# Else AWS never refused the update, and this run proves nothing.
grep -qF 'Firehose delivery stream Stream is busy' <<<"${out}" || fail "AWS did not refuse the update: ${out}"
[ "$(interval)" = 120 ] || fail "the stream buffers for $(interval) s, not 120"
[ "$(encryption)" = ENABLED ] || fail "the encryption set outside cdkd reads $(encryption)"

echo "==> A destroy while the encryption is being disabled outside cdkd"
aws firehose stop-delivery-stream-encryption --delivery-stream-name "${STREAM}" --region "${REGION}"
[ "$(encryption)" = DISABLING ] || fail "the encryption reads $(encryption), not DISABLING"
out="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force --verbose 2>&1)" || fail "the destroy during the switch failed: ${out}"
grep -qF 'Firehose delivery stream Stream is busy' <<<"${out}" || fail "AWS did not refuse the delete: ${out}"
assert_gone "the stream still exists" aws firehose describe-delivery-stream --delivery-stream-name "${STREAM}" --region "${REGION}"
assert_no_state
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "firehose-encryption-switch state teardown"
echo "[verify] PASS — an update and a destroy during an encryption switch wait for it, and clean destroy"
