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

STACK="CdkdConditionsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t conditions.XXXXXX)"

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  rm -f "${DEPLOY_LOG}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
PROD_BUCKET="cdkd-prod-bucket-${ACCOUNT}"

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} - clean up first." >&2
  exit 1
fi
for name in ReplicasIsZero RatioAsGiven RatioCanonical SecretJoined SecretMapped; do
  assert_gone "marker /cdkd-integ/${STACK}/${name} left by an earlier run - clean up first" \
    aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}"
done

echo "==> Step 1: deploy (default params: Environment=Development, EnableVersioning=false)"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: deploy exited 0"

echo "==> Step 2 (LOAD-BEARING): assert the condition-gated ProductionBucket was NOT created"
assert_gone "ProductionBucket ${PROD_BUCKET} exists despite non-production condition (Fn::If gate failed)" \
  aws s3api head-bucket --bucket "${PROD_BUCKET}"
echo "    OK: ProductionBucket suppressed by the Development condition"

echo "==> Step 3: assert the always-on basic bucket WAS created"
BASIC_BUCKET=$(aws s3api list-buckets \
  --query "Buckets[?contains(Name, 'cdkdconditionsexample')].Name" \
  --output text | tr '\t' '\n' | awk 'NF{print; exit}')
if [ -z "${BASIC_BUCKET}" ]; then
  echo "FAIL: no basic bucket found for ${STACK} (always-on resource missing)" >&2
  exit 1
fi
echo "    OK: basic bucket present (${BASIC_BUCKET})"

echo "==> Step 3b (LOAD-BEARING, #9253): Number-parameter conditions compare the text CloudFormation compares"
for name in ReplicasIsZero RatioAsGiven; do
  if ! aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}" >/dev/null 2>&1; then
    echo "FAIL: ${name}Marker missing: its Fn::Equals on a Number parameter is true in CloudFormation" >&2
    exit 1
  fi
done
assert_gone "RatioCanonicalMarker exists: CloudFormation compares the Default '1.50', which is not '1.5'" \
  aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/RatioCanonical"
echo "    OK: Number parameters compared by their text"

echo "==> Step 3c (LOAD-BEARING, #9388): text built from a NoEcho Number is its given text, and no redaction needle"
for name in SecretJoined SecretMapped; do
  if ! aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}" >/dev/null 2>&1; then
    echo "FAIL: ${name}Marker missing: CloudFormation builds the NoEcho Number's text '007', not '7'" >&2
    exit 1
  fi
done
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
for name in SecretJoined SecretMapped; do
  RECORDED="$(jq -r --arg id "${name}Marker" '.resources[$id].properties.Value // "<absent>"' <<<"${STATE_JSON}")"
  if [ "${RECORDED}" != "007" ]; then
    echo "FAIL: state records ${name}Marker Value as '${RECORDED}', not its template literal '007'" >&2
    exit 1
  fi
done
echo "    OK: NoEcho Number text served to Join / FindInMap; an unrelated '007' stays unmasked in state"

echo "==> Step 4: destroy"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: destroy exited 0"

echo "==> Step 5: assert 0 orphans"
assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "basic bucket ${BASIC_BUCKET} still exists after destroy" \
  aws s3api head-bucket --bucket "${BASIC_BUCKET}"
for name in ReplicasIsZero RatioAsGiven SecretJoined SecretMapped; do
  assert_gone "${name}Marker still exists after destroy" \
    aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}"
done
echo "    OK: 0 orphans (state, basic bucket and markers all gone)"

echo ""
echo "==> conditions test passed: Fn::If suppressed the production bucket, basic bucket created + destroyed clean, 0 orphans"
trap - EXIT INT TERM
