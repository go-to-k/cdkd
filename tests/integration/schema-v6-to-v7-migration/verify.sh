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

STACK="CdkdSchemaV6ToV7Migration"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PARAM_NAME="/cdkd/schema-v6-to-v7-migration/probe"

V6_CDKD_VERSION="0.159.3"
V6_TMPDIR=""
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
  if [ -n "${V6_TMPDIR}" ] && [ -d "${V6_TMPDIR}" ]; then
    rm -rf "${V6_TMPDIR}"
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
  echo "FAIL: local v7 binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup (drop any stranded state / probe from a prior failed integ)"
cleanup

V6_TMPDIR=$(mktemp -d)
echo "==> Installing @go-to-k/cdkd@${V6_CDKD_VERSION} into ${V6_TMPDIR} (the pre-PR v6 binary)"
( cd "${V6_TMPDIR}" && npm init -y >/dev/null && npm install --no-audit --no-fund "@go-to-k/cdkd@${V6_CDKD_VERSION}" >/dev/null )
V6_BIN="${V6_TMPDIR}/node_modules/@go-to-k/cdkd/dist/cli.js"
if [ ! -f "${V6_BIN}" ]; then
  echo "FAIL: v6 binary not found at ${V6_BIN} after install" >&2
  exit 1
fi

echo "==> Phase 1: deploy with v6 binary (cdkd ${V6_CDKD_VERSION}) -> writes version: 6 state"
CDKD_TEST_SCHEMA_PHASE=v6 node "${V6_BIN}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

V6_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${V6_STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after v6 deploy" >&2
  exit 1
fi
V6_VERSION=$(echo "${V6_STATE}" | jq -r '.version')
if [ "${V6_VERSION}" != "6" ]; then
  echo "FAIL: state.version after v6 deploy is ${V6_VERSION}, expected 6" >&2
  echo "${V6_STATE}" | jq .
  exit 1
fi
echo "    OK: state.version == 6 after v6 deploy"

V6_HAS_PROVISIONED_BY=$(echo "${V6_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::SSM::Parameter") | .value | has("provisionedBy")] | first')
if [ "${V6_HAS_PROVISIONED_BY}" = "true" ]; then
  echo "FAIL: v6 binary wrote provisionedBy on the resource (= wrong V6_CDKD_VERSION pin)" >&2
  echo "${V6_STATE}" | jq .
  exit 1
fi
echo "    OK: v6 binary left provisionedBy unset (correct)"

echo "==> Phase 2: read v6 state with v7 binary (transparent auto-migration on read)"
node "${LOCAL_DIST}" state show "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" >/dev/null
echo "    OK: v7 binary read v6 state cleanly"

V6_STATE_AFTER_READ=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
V6_VERSION_AFTER_READ=$(echo "${V6_STATE_AFTER_READ}" | jq -r '.version')
if [ "${V6_VERSION_AFTER_READ}" != "6" ]; then
  echo "FAIL: read-only 'state show' bumped state.version to ${V6_VERSION_AFTER_READ} (expected 6 — writes only on deploy/destroy)" >&2
  exit 1
fi
echo "    OK: read alone left state.version at 6 (no spurious write)"

echo "==> Phase 3: re-deploy with v7 binary -> upgrades state to version: 7 silently"
# The phase bump changes the template; with no change the deploy skips the state write.
CDKD_TEST_SCHEMA_PHASE=v7 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

V7_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
V7_VERSION=$(echo "${V7_STATE}" | jq -r '.version')
# The binary writes the lowest schema version the record's shape needs, so never hardcode the
# newest.
EXPECTED_VERSION=$(printf '%s\n' "${V7_STATE}" | expected_state_schema_version -)
if [ -z "${EXPECTED_VERSION}" ]; then
  echo "FAIL: could not derive the expected schema version from the re-deployed state.json" >&2
  exit 1
fi
if [ "${V7_VERSION}" != "${EXPECTED_VERSION}" ]; then
  echo "FAIL: state.version after re-deploy is ${V7_VERSION}, expected ${EXPECTED_VERSION} (the version its records' shape needs: 18 versionsSent / 17 noEchoValueMacs / 16; v6 -> current transparent auto-migration)" >&2
  echo "${V7_STATE}" | jq .
  exit 1
fi
echo "    OK: state.version == ${EXPECTED_VERSION} after re-deploy (v6 -> current transparent upgrade)"

PROVISIONED=$(echo "${V7_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::SSM::Parameter") | .value.provisionedBy // ""] | first')
if [ "${PROVISIONED}" != "sdk" ]; then
  echo "FAIL: SSM Parameter resource has provisionedBy='${PROVISIONED}', expected 'sdk'" >&2
  echo "${V7_STATE}" | jq .
  exit 1
fi
echo "    OK: SSM Parameter resource has provisionedBy == 'sdk' (correct routing)"

if ! aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: SSM parameter ${PARAM_NAME} disappeared during the v6 -> v7 migration" >&2
  exit 1
fi
echo "    OK: AWS resource (${PARAM_NAME}) survived the v6 -> v7 migration"

echo "==> Phase 4: destroy with v7 binary"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "SSM parameter ${PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
echo "    OK: SSM parameter is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> schema-v6-to-v7-migration test passed (transparent auto-migration verified)"
