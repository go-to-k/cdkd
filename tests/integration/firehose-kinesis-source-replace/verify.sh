#!/usr/bin/env bash
# verify.sh — a Firehose delivery stream whose Kinesis source stream is
# replaced must be replaced onto the new stream (go-to-k/cdkd#8603).
#
# Phases:
#   1. Deploy baseline; the delivery stream reads stream A.
#   2. `cdkd diff` with CDKD_TEST_UPDATE=true (stream renamed, so replaced):
#      the delivery stream's KinesisStreamSourceConfiguration is a possible
#      replacement, and `--fail-on destructive` exits 1.
#   3. Deploy CDKD_TEST_UPDATE=true: the delivery stream is replaced through
#      KinesisStreamSourceConfiguration (pre-fix it was "updated" in place and
#      kept reading stream A while state recorded stream B); the live stream
#      reads B, state agrees, the old delivery stream is gone, drift is clean.
#   4. Destroy; the delivery stream, both streams and the state file are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------

cd "$(dirname "$0")"
# The bucket's autoDeleteObjects handler leaves its Lambda log group behind.
. ../cr-log-groups.sh

STACK="CdkdFirehoseKinesisSourceReplaceExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STREAM_A="cdkd-integ-fh-source-a"
STREAM_B="cdkd-integ-fh-source-b"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The delivery stream names cdkd generated, from every state record kept here.
DELIVERY_STREAMS_SEEN=""

state_fh() { # the recorded delivery stream: "<physicalId> <KinesisStreamARN>"
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '
    .resources.Fh | "\(.physicalId) \(.properties.KinesisStreamSourceConfiguration.KinesisStreamARN // "<absent>")"'
}
live_source() { # usage: live_source <delivery stream name>
  aws firehose describe-delivery-stream --delivery-stream-name "$1" --region "${REGION}" \
    --query 'DeliveryStreamDescription.Source.KinesisStreamSourceDescription.KinesisStreamARN' --output text
}
wait_gone() { # usage: wait_gone "<desc>" aws <service> <read-verb> [args...]; 5 min cap
  local desc="$1"
  shift
  local i
  for i in $(seq 1 60); do
    if gone_probe "$@"; then return 0; fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 5 min)" >&2
  exit 1
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] || [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for fh in ${DELIVERY_STREAMS_SEEN}; do
    aws firehose delete-delivery-stream --delivery-stream-name "${fh}" --region "${REGION}" >/dev/null 2>&1
  done
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  aws kinesis delete-stream --stream-name "${STREAM_A}" --enforce-consumer-deletion --region "${REGION}" >/dev/null 2>&1
  aws kinesis delete-stream --stream-name "${STREAM_B}" --enforce-consumer-deletion --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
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

echo "==> Pre-run cleanup"
cleanup
wait_gone "stream ${STREAM_A} left by an earlier run" aws kinesis describe-stream-summary --stream-name "${STREAM_A}" --region "${REGION}"
wait_gone "stream ${STREAM_B} left by an earlier run" aws kinesis describe-stream-summary --stream-name "${STREAM_B}" --region "${REGION}"

# --- Phase 1: deploy baseline (stream A) --------------------------------
echo "==> Phase 1: deploy baseline (the delivery stream reads ${STREAM_A})"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

P1_FH="$(state_fh)"
FH_A="${P1_FH%% *}"
DELIVERY_STREAMS_SEEN="${FH_A}"
case "${P1_FH##* }" in */"${STREAM_A}") ;; *)
  echo "FAIL: Phase 1: state records the source as '${P1_FH##* }', expected stream ${STREAM_A}" >&2; exit 1 ;;
esac
LIVE_A="$(live_source "${FH_A}")"
case "${LIVE_A}" in */"${STREAM_A}") ;; *)
  echo "FAIL: Phase 1: delivery stream ${FH_A} reads '${LIVE_A}', expected stream ${STREAM_A}" >&2; exit 1 ;;
esac
echo "    delivery stream ${FH_A} reads ${STREAM_A}"

# --- Phase 2: diff previews the delivery stream as a possible replacement -
echo "==> Phase 2: diff with the stream renamed"
P2_PLAIN="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 | sed $'s/\x1b\\[[0-9;]*m//g')"
P2_ROW="$(grep -E '^ +- KinesisStreamSourceConfiguration:' <<<"${P2_PLAIN}" || true)"
# Sentinel: the propagation marker proves the row is the one under test.
if ! grep -qF '[replacement propagated]' <<<"${P2_ROW}"; then
  printf '%s\n' "${P2_PLAIN}" | sed 's/^/  /'
  echo "FAIL: #8603: no propagated KinesisStreamSourceConfiguration row in the diff (output above)" >&2
  exit 1
fi
if ! grep -qF '[may require replacement]' <<<"${P2_ROW}"; then
  printf '%s\n' "${P2_PLAIN}" | sed 's/^/  /'
  echo "FAIL: #8603: the delivery stream's source is not previewed as a possible replacement: ${P2_ROW}" >&2
  exit 1
fi
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail-on destructive >/dev/null 2>&1
P2_RC=$?
set -e
if [ "${P2_RC}" -ne 1 ]; then
  echo "FAIL: #8603: diff --fail-on destructive exited ${P2_RC}, expected 1" >&2
  exit 1
fi
echo "    diff previews the source as a possible replacement; --fail-on destructive exits 1"

# --- Phase 3: deploy the rename ----------------------------------------
echo "==> Phase 3: deploy the stream rename"
# The stream is stateful (DESTROY), so its replacement needs the opt-in.
P3_PLAIN="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes 2>&1 | sed $'s/\x1b\\[[0-9;]*m//g')" || {
  printf '%s\n' "${P3_PLAIN:-}" | sed 's/^/  /'
  echo "FAIL: #8603: the rename deploy failed (output above)" >&2
  exit 1
}
printf '%s\n' "${P3_PLAIN}" | sed 's/^/  /'
if ! grep -qE 'Replacing Fh \(AWS::KinesisFirehose::DeliveryStream\) - immutable properties changed: KinesisStreamSourceConfiguration' <<<"${P3_PLAIN}"; then
  echo "FAIL: #8603: the delivery stream was not replaced through KinesisStreamSourceConfiguration (output above)" >&2
  exit 1
fi
P3_FH="$(state_fh)"
FH_B="${P3_FH%% *}"
DELIVERY_STREAMS_SEEN="${FH_A} ${FH_B}"
if [ "${FH_B}" = "${FH_A}" ]; then
  echo "FAIL: #8603: state still records the old delivery stream ${FH_A}" >&2
  exit 1
fi
case "${P3_FH##* }" in */"${STREAM_B}") ;; *)
  echo "FAIL: #8603: state records the source as '${P3_FH##* }', expected stream ${STREAM_B}" >&2; exit 1 ;;
esac
LIVE_B="$(live_source "${FH_B}")"
if [ "${LIVE_B}" != "${P3_FH##* }" ]; then
  echo "FAIL: #8603: delivery stream ${FH_B} reads '${LIVE_B}' while state records '${P3_FH##* }'" >&2
  exit 1
fi
wait_gone "the old delivery stream ${FH_A} survived the replacement" \
  aws firehose describe-delivery-stream --delivery-stream-name "${FH_A}" --region "${REGION}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    delivery stream replaced (${FH_A} -> ${FH_B}), reads ${STREAM_B}, state agrees, drift clean"

# --- Phase 4: destroy ----------------------------------------------------
echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

wait_gone "delivery stream ${FH_B} still exists after destroy" \
  aws firehose describe-delivery-stream --delivery-stream-name "${FH_B}" --region "${REGION}"
wait_gone "stream ${STREAM_A} still exists after destroy" \
  aws kinesis describe-stream-summary --stream-name "${STREAM_A}" --region "${REGION}"
wait_gone "stream ${STREAM_B} still exists after destroy" \
  aws kinesis describe-stream-summary --stream-name "${STREAM_B}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    delivery stream, both streams and cdkd state removed"

echo "[verify] PASS — a Firehose whose Kinesis source stream is replaced is replaced onto the new stream (#8603), all 4 phases passed"
