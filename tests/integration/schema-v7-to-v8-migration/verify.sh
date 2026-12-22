#!/usr/bin/env bash

set -euo pipefail

# Only a not-found error means gone. The `aws` guard stops a shell "command not found" passing as
# one.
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
. ../state-schema-version.sh

PRODUCER_STACK="CdkdSchemaV7ToV8MigrationProducer"
CONSUMER_STACK="CdkdSchemaV7ToV8MigrationConsumer"
REGION="${AWS_REGION:-us-east-1}"
PRODUCER_STATE_KEY="cdkd/${PRODUCER_STACK}/${REGION}/state.json"
CONSUMER_STATE_KEY="cdkd/${CONSUMER_STACK}/${REGION}/state.json"
PRODUCER_PARAM_NAME="/cdkd/schema-v7-to-v8-migration/producer"
CONSUMER_PARAM_NAME="/cdkd/schema-v7-to-v8-migration/consumer"

V7_CDKD_VERSION="0.167.1"
V7_TMPDIR=""
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS probes"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${CONSUMER_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${PRODUCER_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${CONSUMER_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${PRODUCER_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CONSUMER_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${PRODUCER_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  if [ -n "${V7_TMPDIR}" ] && [ -d "${V7_TMPDIR}" ]; then
    rm -rf "${V7_TMPDIR}"
  fi
  set -e
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local v8 binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

# Read from the built binary: the readable list's last entry is the newest version it knows.
LOCAL_SCHEMA_VERSION="$(cat ../../../dist/*.js 2>/dev/null | awk '
  !inside && !done && /STATE_SCHEMA_VERSIONS_READABLE = \[/ {
    inside = 1
    sub(/.*STATE_SCHEMA_VERSIONS_READABLE = \[/, "")
  }
  inside {
    line = $0
    closes = (line ~ /\]/)
    sub(/\].*/, "", line)
    n = split(line, parts, ",")
    for (i = 1; i <= n; i++) {
      gsub(/[^0-9]/, "", parts[i])
      if (parts[i] != "") last = parts[i]
    }
    if (closes) { inside = 0; done = 1 }
  }
  END { if (done) print last }
')"
case "${LOCAL_SCHEMA_VERSION}" in
  '' | *[!0-9]*)
    echo "FAIL: could not read the readable schema versions from the built dist/ (is it built?)" >&2
    exit 1
    ;;
esac
if [ "${LOCAL_SCHEMA_VERSION}" -lt 8 ]; then
  echo "FAIL: the local binary writes schema ${LOCAL_SCHEMA_VERSION}; this fixture needs a v8+ local binary" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup (drop any stranded state / probes from a prior failed integ)"
cleanup

V7_TMPDIR=$(mktemp -d)
echo "==> Installing @go-to-k/cdkd@${V7_CDKD_VERSION} into ${V7_TMPDIR} (the pre-PR v7 binary)"
( cd "${V7_TMPDIR}" && npm init -y >/dev/null && npm install --no-audit --no-fund "@go-to-k/cdkd@${V7_CDKD_VERSION}" >/dev/null )
V7_BIN="${V7_TMPDIR}/node_modules/@go-to-k/cdkd/dist/cli.js"
if [ ! -f "${V7_BIN}" ]; then
  echo "FAIL: v7 binary not found at ${V7_BIN} after install" >&2
  exit 1
fi

echo "==> Phase 1a: deploy Producer with v7 binary (cdkd ${V7_CDKD_VERSION}) -> writes version: 7 state"
CDKD_TEST_SCHEMA_PHASE=v7 node "${V7_BIN}" deploy "${PRODUCER_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

PRODUCER_V7_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" - 2>/dev/null)
PRODUCER_V7_VERSION=$(echo "${PRODUCER_V7_STATE}" | jq -r '.version')
if [ "${PRODUCER_V7_VERSION}" != "7" ]; then
  echo "FAIL: producer state.version after v7 deploy is ${PRODUCER_V7_VERSION}, expected 7" >&2
  echo "${PRODUCER_V7_STATE}" | jq .
  exit 1
fi
echo "    OK: producer state.version == 7 after v7 deploy"

echo "==> Phase 1b: deploy Consumer with v7 binary -> writes version: 7 state, NO outputReads field"
CDKD_TEST_SCHEMA_PHASE=v7 node "${V7_BIN}" deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

CONSUMER_V7_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - 2>/dev/null)
CONSUMER_V7_VERSION=$(echo "${CONSUMER_V7_STATE}" | jq -r '.version')
if [ "${CONSUMER_V7_VERSION}" != "7" ]; then
  echo "FAIL: consumer state.version after v7 deploy is ${CONSUMER_V7_VERSION}, expected 7" >&2
  echo "${CONSUMER_V7_STATE}" | jq .
  exit 1
fi
echo "    OK: consumer state.version == 7 after v7 deploy"

CONSUMER_V7_HAS_OUTPUT_READS=$(echo "${CONSUMER_V7_STATE}" | jq -r 'has("outputReads")')
if [ "${CONSUMER_V7_HAS_OUTPUT_READS}" = "true" ]; then
  echo "FAIL: v7 binary wrote outputReads on consumer state (= wrong V7_CDKD_VERSION pin)" >&2
  echo "${CONSUMER_V7_STATE}" | jq .
  exit 1
fi
echo "    OK: v7 binary left outputReads unset on consumer (correct)"

echo "==> Phase 2: read v7 consumer state with v8 binary (transparent auto-migration on read)"
node "${LOCAL_DIST}" state show "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" >/dev/null
echo "    OK: v8 binary read v7 consumer state cleanly"

CONSUMER_V7_AFTER_READ=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - 2>/dev/null)
CONSUMER_V7_VERSION_AFTER_READ=$(echo "${CONSUMER_V7_AFTER_READ}" | jq -r '.version')
if [ "${CONSUMER_V7_VERSION_AFTER_READ}" != "7" ]; then
  echo "FAIL: read-only 'state show' bumped consumer state.version to ${CONSUMER_V7_VERSION_AFTER_READ} (expected 7 — writes only on deploy/destroy)" >&2
  exit 1
fi
echo "    OK: read alone left consumer state.version at 7 (no spurious write)"

echo "==> Phase 3: re-deploy consumer with v8 binary -> upgrades to version: 8 + populates outputReads silently"
CDKD_TEST_SCHEMA_PHASE=v8 node "${LOCAL_DIST}" deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

CONSUMER_V8_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - 2>/dev/null)
CONSUMER_V8_VERSION=$(echo "${CONSUMER_V8_STATE}" | jq -r '.version')
# The binary writes the version the record's shape needs, not its newest.
CONSUMER_V8_EXPECTED=$(printf '%s\n' "${CONSUMER_V8_STATE}" | expected_state_schema_version -)
if [ -z "${CONSUMER_V8_EXPECTED}" ]; then
  echo "FAIL: could not derive the expected schema version from the consumer's state.json" >&2
  exit 1
fi
if [ "${CONSUMER_V8_VERSION}" != "${CONSUMER_V8_EXPECTED}" ]; then
  echo "FAIL: consumer state.version after v8 deploy is ${CONSUMER_V8_VERSION}, expected ${CONSUMER_V8_EXPECTED} (the version its records' shape needs: 18 versionsSent / 17 noEchoValueMacs / 16)" >&2
  echo "${CONSUMER_V8_STATE}" | jq .
  exit 1
fi
echo "    OK: consumer state.version == ${CONSUMER_V8_EXPECTED} after v8 deploy (transparent upgrade, the version its records' shape needs)"

OUTPUT_READS_COUNT=$(echo "${CONSUMER_V8_STATE}" | jq -r '(.outputReads // []) | length')
if [ "${OUTPUT_READS_COUNT}" -ne 1 ]; then
  echo "FAIL: expected 1 outputReads entry on consumer state, got ${OUTPUT_READS_COUNT}" >&2
  echo "${CONSUMER_V8_STATE}" | jq .
  exit 1
fi

OUTPUT_READS_SOURCE_STACK=$(echo "${CONSUMER_V8_STATE}" | jq -r '.outputReads[0].sourceStack')
OUTPUT_READS_SOURCE_REGION=$(echo "${CONSUMER_V8_STATE}" | jq -r '.outputReads[0].sourceRegion')
OUTPUT_READS_OUTPUT_NAME=$(echo "${CONSUMER_V8_STATE}" | jq -r '.outputReads[0].outputName')

if [ "${OUTPUT_READS_SOURCE_STACK}" != "${PRODUCER_STACK}" ]; then
  echo "FAIL: outputReads[0].sourceStack = '${OUTPUT_READS_SOURCE_STACK}', expected '${PRODUCER_STACK}'" >&2
  exit 1
fi
if [ "${OUTPUT_READS_SOURCE_REGION}" != "${REGION}" ]; then
  echo "FAIL: outputReads[0].sourceRegion = '${OUTPUT_READS_SOURCE_REGION}', expected '${REGION}'" >&2
  exit 1
fi
if [ "${OUTPUT_READS_OUTPUT_NAME}" != "ProducerArn" ]; then
  echo "FAIL: outputReads[0].outputName = '${OUTPUT_READS_OUTPUT_NAME}', expected 'ProducerArn'" >&2
  exit 1
fi
echo "    OK: consumer state.outputReads[0] = (${OUTPUT_READS_SOURCE_STACK}, ${OUTPUT_READS_SOURCE_REGION}, ${OUTPUT_READS_OUTPUT_NAME})"

PRODUCER_AFTER_PHASE_3=$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" - 2>/dev/null)
PRODUCER_VERSION_AFTER_PHASE_3=$(echo "${PRODUCER_AFTER_PHASE_3}" | jq -r '.version')
if [ "${PRODUCER_VERSION_AFTER_PHASE_3}" != "7" ]; then
  echo "FAIL: producer state.version drifted to ${PRODUCER_VERSION_AFTER_PHASE_3} during consumer-only Phase 3 deploy (expected 7 — consumer redeploy must not touch producer)" >&2
  exit 1
fi
echo "    OK: producer state.version still 7 after consumer-only Phase 3 deploy"

CONSUMER_PARAM_VALUE=$(aws ssm get-parameter --name "${CONSUMER_PARAM_NAME}" --region "${REGION}" --query 'Parameter.Value' --output text 2>/dev/null)
PRODUCER_PARAM_ARN=$(aws ssm get-parameter --name "${PRODUCER_PARAM_NAME}" --region "${REGION}" --query 'Parameter.ARN' --output text 2>/dev/null)
if [ "${CONSUMER_PARAM_VALUE}" != "${PRODUCER_PARAM_ARN}" ]; then
  echo "FAIL: consumer parameter value '${CONSUMER_PARAM_VALUE}' does not match producer ARN '${PRODUCER_PARAM_ARN}'" >&2
  exit 1
fi
echo "    OK: consumer parameter value resolved to producer ARN via Fn::GetStackOutput"

echo "==> Phase 4a: destroy Consumer with v8 binary"
node "${LOCAL_DIST}" destroy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "consumer parameter still exists after destroy" aws ssm get-parameter --name "${CONSUMER_PARAM_NAME}" --region "${REGION}"
assert_gone "consumer state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"
echo "    OK: consumer is gone (AWS resource + state)"

echo "==> Phase 4b: destroy Producer with v8 binary"
node "${LOCAL_DIST}" destroy "${PRODUCER_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "producer parameter still exists after destroy" aws ssm get-parameter --name "${PRODUCER_PARAM_NAME}" --region "${REGION}"
assert_gone "producer state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_STATE_KEY}"
echo "    OK: producer is gone (AWS resource + state)"

echo ""
echo "==> schema-v7-to-v8-migration test passed (transparent auto-migration + outputReads populated)"
