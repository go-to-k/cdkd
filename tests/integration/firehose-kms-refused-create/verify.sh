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
STACK="CdkdFirehoseKmsRefusedCreateExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="cdkd-fhkms-${CDKD_TEST_RUN_ID}"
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
      local name
      for name in $(streams | jq -r '.[]'); do
        # Another run of this fixture can hold a healthy one.
        [ "$(aws firehose describe-delivery-stream --delivery-stream-name "${name}" --region "${REGION}" \
          --query DeliveryStreamDescription.DeliveryStreamStatus --output text)" = CREATING_FAILED ] || continue
        aws firehose delete-delivery-stream --delivery-stream-name "${name}" --region "${REGION}" ||
          echo "WARN: the stream ${name} may still exist" >&2
      done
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
unset CDKD_TEST_UPDATE
echo "==> AWS refuses the create over a disabled KMS key"
if out="$(deploy --no-rollback --verbose 2>&1)"; then fail "the stream was created with a disabled key"; fi
grep -qF 'InvalidKMSResourceException' <<<"${out}" || fail "the KMS key was not what failed: ${out}"
if grep -qiF 'already exists' <<<"${out}"; then fail "the failure names a taken name, not the key: ${out}"; fi
# Else AWS no longer keeps the refused stream, and this run proves nothing.
grep -qF 'Deleting Firehose delivery stream Stream' <<<"${out}" || fail "cdkd found no stream to remove: ${out}"
left="$(streams)" || fail "cannot list the streams"
[ "${left}" = "[]" ] || fail "the refused create left ${left}"

echo "==> The corrected template deploys under the same name"
CDKD_TEST_UPDATE=fixed deploy
STREAM="$(state Stream | jq -er '.physicalId')"
[ "$(streams)" = "[\"${STREAM}\"]" ] || fail "expected only ${STREAM}, AWS holds $(streams)"
[ "$(aws firehose describe-delivery-stream --delivery-stream-name "${STREAM}" --region "${REGION}" \
  --query DeliveryStreamDescription.DeliveryStreamStatus --output text)" = ACTIVE ] || fail "the stream is not ACTIVE"
KEY_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -er '.resources[] | select(.resourceType == "AWS::KMS::Key") | .physicalId')"

echo "==> Destroy and verify cleanup"
CDKD_TEST_UPDATE=fixed node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force
assert_gone "the stream still exists" aws firehose describe-delivery-stream --delivery-stream-name "${STREAM}" --region "${REGION}"
[ "$(aws kms describe-key --key-id "${KEY_ID}" --region "${REGION}" --query KeyMetadata.KeyState --output text)" = PendingDeletion ] ||
  fail "the KMS key is not scheduled for deletion"
assert_no_state
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "firehose-kms-refused-create state teardown"
echo "[verify] PASS — a refused create leaves no stream, the corrected one deploys, and clean destroy"
