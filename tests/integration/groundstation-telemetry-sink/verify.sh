#!/usr/bin/env bash
# verify.sh — issue #8803: an AWS::GroundStation::Config with a
# TelemetrySinkConfig created in the SAME deploy as its Kinesis role. Before
# the fix Ground Station's "Unable to validate provided Kinesis Data Stream."
# failed the first deploy and rolled it back; cdkd now retries that refusal on
# the IAM-propagation grid. Asserts the deploy succeeds on a FRESH stack, the
# Config exists in AWS, and the destroy leaves nothing.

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

STACK="CdkdGroundstationTelemetrySink"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
CONFIG_NAME="cdkdgstelemetrysink"

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
# A record the cleanup could not remove would deploy against an older role
# and pass without the fix: start only from an empty state.
assert_gone "state ${STATE_KEY} survived the pre-run cleanup" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

# The race needs a role this deploy CREATES: a leftover role would already be
# propagated and the run would pass without the fix.
echo "==> Deploy (fresh stack: the role and its telemetry-sink Config in one deploy)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
CONFIG_ARN="$(jq -r '.resources.TelemetrySink.physicalId // empty' <<<"${STATE}")"
ROLE_NAME="$(jq -r '.resources.KinesisRole.physicalId // empty' <<<"${STATE}")"
STREAM_NAME="$(jq -r '.resources.Stream.physicalId // empty' <<<"${STATE}")"
[ -n "${ROLE_NAME}" ] && [ -n "${STREAM_NAME}" ] \
  || { echo "FAIL: state lacks the KinesisRole / Stream records" >&2; exit 1; }
case "${CONFIG_ARN}" in
  arn:*:groundstation:*:config/telemetry-sink/?*) ;;
  *) echo "FAIL: unexpected Config physical id: ${CONFIG_ARN}" >&2; exit 1 ;;
esac
CONFIG_ID="${CONFIG_ARN##*/}"
GOT_NAME="$(aws groundstation get-config --config-id "${CONFIG_ID}" --config-type telemetry-sink --region "${REGION}" --query name --output text)"
[ "${GOT_NAME}" = "${CONFIG_NAME}" ] || { echo "FAIL: Config ${CONFIG_ID} is named '${GOT_NAME}', expected ${CONFIG_NAME}" >&2; exit 1; }
echo "    OK: telemetry-sink Config ${CONFIG_ID} exists"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "Config ${CONFIG_ID} remains" \
  aws groundstation get-config --config-id "${CONFIG_ID}" --config-type telemetry-sink --region "${REGION}"
assert_gone "role ${ROLE_NAME} remains" aws iam get-role --role-name "${ROLE_NAME}"
# Kinesis deletes a stream asynchronously (DELETING, then not found).
GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws kinesis describe-stream-summary --stream-name "${STREAM_NAME}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -n "${GONE}" ] || { echo "FAIL: stream ${STREAM_NAME} remains" >&2; exit 1; }
echo "    OK: every resource gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> groundstation-telemetry-sink test passed"
