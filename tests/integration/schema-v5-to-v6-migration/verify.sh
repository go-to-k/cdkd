#!/usr/bin/env bash

set -euo pipefail

# Only a not-found error means gone; the `aws` first-arg guard stops a shell "command not found"
# from passing as gone.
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

STACK="CdkdSchemaV5ToV6Migration"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PARAM_NAME="/cdkd/schema-v5-to-v6-migration/probe"

V5_CDKD_VERSION="0.139.0"
V5_TMPDIR=""
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS probe"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  if [ -n "${V5_TMPDIR}" ] && [ -d "${V5_TMPDIR}" ]; then
    rm -rf "${V5_TMPDIR}"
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
  echo "FAIL: local v6 binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup (drop any stranded state / probe from a prior failed integ)"
cleanup

V5_TMPDIR=$(mktemp -d)
echo "==> Installing @go-to-k/cdkd@${V5_CDKD_VERSION} into ${V5_TMPDIR} (the pre-PR v5 binary)"
( cd "${V5_TMPDIR}" && npm init -y >/dev/null && npm install --no-audit --no-fund "@go-to-k/cdkd@${V5_CDKD_VERSION}" >/dev/null )
V5_BIN="${V5_TMPDIR}/node_modules/@go-to-k/cdkd/dist/cli.js"
if [ ! -f "${V5_BIN}" ]; then
  echo "FAIL: v5 binary not found at ${V5_BIN} after install" >&2
  exit 1
fi

echo "==> Phase 1: deploy with v5 binary (cdkd ${V5_CDKD_VERSION}) -> writes version: 5 state"
CDKD_TEST_SCHEMA_PHASE=v5 node "${V5_BIN}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

V5_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${V5_STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after v5 deploy" >&2
  exit 1
fi
V5_VERSION=$(echo "${V5_STATE}" | jq -r '.version')
if [ "${V5_VERSION}" != "5" ]; then
  echo "FAIL: state.version after v5 deploy is ${V5_VERSION}, expected 5" >&2
  echo "${V5_STATE}" | jq .
  exit 1
fi
echo "    OK: state.version == 5 after v5 deploy"

echo "==> Phase 2: read v5 state with v6 binary (transparent auto-migration on read)"
node "${LOCAL_DIST}" state show "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" >/dev/null
echo "    OK: v6 binary read v5 state cleanly"

V5_STATE_AFTER_READ=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
V5_VERSION_AFTER_READ=$(echo "${V5_STATE_AFTER_READ}" | jq -r '.version')
if [ "${V5_VERSION_AFTER_READ}" != "5" ]; then
  echo "FAIL: read-only 'state show' bumped state.version to ${V5_VERSION_AFTER_READ} (expected 5 — writes only on deploy/destroy)" >&2
  exit 1
fi
echo "    OK: read alone left state.version at 5 (no spurious write)"

echo "==> Phase 3: re-deploy with v6 binary -> upgrades state to version: 6 silently"
# The phase env var must change the template: a no-change deploy writes no state, so nothing would
# be migrated.
CDKD_TEST_SCHEMA_PHASE=v6 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

V6_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
V6_VERSION=$(echo "${V6_STATE}" | jq -r '.version')
# Expect the version the record's shape needs, not the binary's newest.
EXPECTED_VERSION=$(printf '%s\n' "${V6_STATE}" | expected_state_schema_version -)
if [ -z "${EXPECTED_VERSION}" ]; then
  echo "FAIL: could not derive the expected schema version from the re-deployed state.json" >&2
  exit 1
fi
if [ "${V6_VERSION}" != "${EXPECTED_VERSION}" ]; then
  echo "FAIL: state.version after re-deploy is ${V6_VERSION}, expected ${EXPECTED_VERSION} (the version its records' shape needs: 18 versionsSent / 17 noEchoValueMacs / 16; v5 -> current transparent auto-migration)" >&2
  echo "${V6_STATE}" | jq .
  exit 1
fi
echo "    OK: state.version == ${EXPECTED_VERSION} after re-deploy (v5 -> current transparent upgrade)"

for FIELD in parentStack parentLogicalId parentRegion; do
  if echo "${V6_STATE}" | jq -e "has(\"${FIELD}\")" >/dev/null; then
    echo "FAIL: top-level stack state has ${FIELD} key (= writer leaked a nested-stack-only field)" >&2
    echo "${V6_STATE}" | jq .
    exit 1
  fi
done
echo "    OK: parent-* fields absent from top-level stack state (correct)"

if ! aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: SSM parameter ${PARAM_NAME} disappeared during the v5 -> v6 migration" >&2
  exit 1
fi
echo "    OK: AWS resource (${PARAM_NAME}) survived the v5 -> v6 migration"

echo "==> Phase 4: destroy with v6 binary"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "SSM parameter ${PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
echo "    OK: SSM parameter is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> schema-v5-to-v6-migration test passed (transparent auto-migration verified)"
