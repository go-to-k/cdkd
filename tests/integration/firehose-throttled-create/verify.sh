#!/usr/bin/env bash

# A deploy of many Firehose streams while AWS throttles the status reads (go-to-k/cdkd#9884).
# It uses up the Region's DescribeDeliveryStream rate, so no other Firehose fixture may run in the
# same Region meanwhile.

set -euo pipefail

cd "$(dirname "$0")"

STACK="CdkdFirehoseThrottledCreateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STREAMS=20

export CDKD_FTC_PREFIX="cdkd-firehose-throttled-$(date +%s)"
LOG="${TMPDIR:-/tmp}/cdkd-9884-deploy.$$.log"
PRESSURE_PID=""

stop_pressure() {
  if [ -n "${PRESSURE_PID}" ]; then
    kill "${PRESSURE_PID}" 2>/dev/null || true
    wait "${PRESSURE_PID}" 2>/dev/null || true
    PRESSURE_PID=""
  fi
}

# The CLI's own retries: these reads can meet the rate the deploy just used up.
firehose_aws() {
  AWS_RETRY_MODE=standard AWS_MAX_ATTEMPTS=10 aws firehose "$@"
}

live_streams() {
  firehose_aws list-delivery-streams --region "${REGION}" --limit 100 \
    --exclusive-start-delivery-stream-name "${CDKD_FTC_PREFIX}" \
    --query "DeliveryStreamNames[?starts_with(@, '${CDKD_FTC_PREFIX}-')]" --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  stop_pressure
  # AWS refuses to delete a stream that is still CREATING, so go on until none is listed.
  local left="" i
  for i in $(seq 1 40); do
    if left="$(live_streams)" && { [ -z "${left}" ] || [ "${left}" = "None" ]; }; then
      break
    fi
    for s in ${left}; do
      firehose_aws delete-delivery-stream --delivery-stream-name "${s}" --region "${REGION}" >/dev/null 2>&1 || true
    done
    left="${left:-<the listing failed>}"
    sleep 10
  done
  if [ -n "${left}" ] && [ "${left}" != "None" ]; then
    echo "WARNING: delivery streams left in ${REGION}, delete them by hand: ${left}" >&2
  fi
  # After the streams: they hold the role and the bucket.
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ] &&
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >"${LOG}" 2>&1 ||
      { tail -20 "${LOG}" >&2; echo "WARNING: the clean-up destroy of ${STACK} failed" >&2; }
  fi
  rm -f "${LOG}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Phase 1: deploy ${STREAMS} delivery streams while the status reads are throttled"
node pressure.mjs "${REGION}" "${CDKD_FTC_PREFIX}-0" &
PRESSURE_PID=$!
RC=0
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --yes --verbose >"${LOG}" 2>&1 || RC=$?
stop_pressure
THROTTLED="$(grep -cE 'a status read failed \(.*[Tt]hrottl.*\); reading again' "${LOG}" || true)"
if [ "${RC}" -ne 0 ]; then
  tail -40 "${LOG}" >&2
  echo "FAIL: the deploy exited ${RC} (${THROTTLED} throttled status read(s)): a throttled read must not fail a create AWS accepted" >&2
  exit 1
fi
if [ "${THROTTLED}" -eq 0 ]; then
  grep -E 'status read|hrottl' "${LOG}" | head -10 >&2 || true
  echo "FAIL: no status read was throttled, so this run proves nothing about go-to-k/cdkd#9884" >&2
  exit 1
fi
echo "    deployed through ${THROTTLED} throttled status read(s)"

echo "==> Phase 1: each stream is recorded and ACTIVE"
RECORDED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq '[.resources[] | select(.resourceType == "AWS::KinesisFirehose::DeliveryStream")] | length')"
if [ "${RECORDED}" -ne "${STREAMS}" ]; then
  echo "FAIL: the state holds ${RECORDED} streams, expected ${STREAMS}" >&2
  exit 1
fi
for i in $(seq 0 $((STREAMS - 1))); do
  STATUS="$(firehose_aws describe-delivery-stream --delivery-stream-name "${CDKD_FTC_PREFIX}-${i}" \
    --region "${REGION}" --query 'DeliveryStreamDescription.DeliveryStreamStatus' --output text)"
  if [ "${STATUS}" != "ACTIVE" ]; then
    echo "FAIL: stream ${i} is ${STATUS}, expected ACTIVE" >&2
    exit 1
  fi
done

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
LEFT="$(live_streams)"
if [ -n "${LEFT}" ] && [ "${LEFT}" != "None" ]; then
  echo "FAIL: streams still exist after destroy: ${LEFT}" >&2
  exit 1
fi
KEYS="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "${STATE_KEY}" --query 'length(Contents || `[]`)' --output text)"
if [ "${KEYS}" != "0" ]; then
  echo "FAIL: state file ${STATE_KEY} still exists after destroy" >&2
  exit 1
fi

echo "[verify] PASS — ${STREAMS} streams deployed through throttled status reads (go-to-k/cdkd#9884)"
