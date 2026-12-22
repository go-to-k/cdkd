#!/usr/bin/env bash

set -euo pipefail

# Only a not-found error means gone. The `aws` first-arg guard stops a shell "command not found"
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

STACK="CdkdNestedRequiredPreflight"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
QUEUE="cdkd-nested-required-queue"
GUARDED="cdkd-nested-required-guarded"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="$(mktemp)"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for q in "${QUEUE}" "${GUARDED}"; do
    url="$(aws sqs get-queue-url --queue-name "${q}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
    [ -n "${url}" ] && aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  rm -f "${LOG}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup
LOG="$(mktemp)"

owner_tag() { # usage: owner_tag <queue-name>
  local url
  url="$(aws sqs get-queue-url --queue-name "$1" --region "${REGION}" --query QueueUrl --output text)" || return 1
  aws sqs list-queue-tags --queue-url "${url}" --region "${REGION}" --query 'Tags.owner' --output text
}

assert_refused() { # usage: assert_refused <phase>
  local phase="$1" rc=0
  CDKD_TEST_PARTIAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG}" 2>&1 || rc=$?
  if [ "${rc}" -eq 0 ]; then
    cat "${LOG}" >&2
    echo "FAIL: ${phase}: deploy with a Tags element missing Value SUCCEEDED; pre-flight should refuse it" >&2
    exit 1
  fi
  if ! grep -qF 'declare a nested property block without a member it requires' "${LOG}"; then
    cat "${LOG}" >&2
    echo "FAIL: ${phase}: deploy failed (rc=${rc}) but not with the nested-required refusal" >&2
    exit 1
  fi
  if ! grep -qF 'Queue (AWS::SQS::Queue): Tags[0] is missing required member Value' "${LOG}"; then
    cat "${LOG}" >&2
    echo "FAIL: ${phase}: refusal did not name Queue / Tags[0] / Value" >&2
    exit 1
  fi
  local jwt=AuthorizerConfiguration.CustomJWTAuthorizer expected missing=0
  for expected in \
    "${jwt} is missing required member DiscoveryUrl" \
    "${jwt}.CertificateConfigurations[0].S3 is missing required member Uri" \
    "${jwt}.CertificateConfigurations[1].SecretsManager is missing required member SecretArn" \
    "${jwt}.CustomClaims[0] is missing required members AuthorizingClaimMatchValue, InboundTokenClaimName, InboundTokenClaimValueType" \
    "${jwt}.CustomClaims[1].AuthorizingClaimMatchValue is missing required members ClaimMatchOperator, ClaimMatchValue" \
    "${jwt}.PrivateEndpoint.ManagedVpcResource is missing required members EndpointIpAddressType, SubnetIds, VpcIdentifier" \
    "InterceptorConfigurations[0].Interceptor.Lambda is missing required member Arn"; do
    if ! grep -qF "Gateway (AWS::BedrockAgentCore::Gateway): ${expected}" "${LOG}"; then
      echo "FAIL: ${phase}: expected Gateway refusal for ${expected}" >&2
      missing=1
    fi
  done
  if [ "${missing}" -ne 0 ]; then
    cat "${LOG}" >&2
    exit 1
  fi
  if grep -qF 'GuardedQueue' "${LOG}"; then
    cat "${LOG}" >&2
    echo "FAIL: ${phase}: GuardedQueue (partial only behind an unresolved Fn::If) was refused" >&2
    exit 1
  fi
  echo "    ${phase}: refused at pre-flight (rc=${rc}), naming Queue Tags[0] Value and all seven Gateway blocks"
}

echo "==> Phase 1: partial tag on a fresh stack must be refused before any AWS call"
assert_refused "Phase 1"
assert_gone "Phase 1: ${QUEUE} exists after a refused deploy" aws sqs get-queue-url --queue-name "${QUEUE}" --region "${REGION}"
assert_gone "Phase 1: ${GUARDED} exists after a refused deploy" aws sqs get-queue-url --queue-name "${GUARDED}" --region "${REGION}"
assert_gone "Phase 1: state file written by a refused deploy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "Phase 1: lock left behind by a refused deploy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/lock.json"
echo "    nothing created, no state written, lock released"

echo "==> Phase 2: complete tag deploys; the Fn::If-guarded partial is not refused"
env -u CDKD_TEST_PARTIAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
TAG2="$(owner_tag "${QUEUE}")"
GTAG2="$(owner_tag "${GUARDED}")"
echo "    Queue owner=${TAG2} GuardedQueue owner=${GTAG2}"
[ "${TAG2}" = "cdkd" ] || { echo "FAIL: Phase 2: expected Queue owner=cdkd, got '${TAG2}'" >&2; exit 1; }
[ "${GTAG2}" = "guarded" ] || { echo "FAIL: Phase 2: expected GuardedQueue owner=guarded (the Fn::If else arm), got '${GTAG2}'" >&2; exit 1; }

echo "==> Phase 3: partial tag on the deployed stack must be refused, live tag intact"
assert_refused "Phase 3"
TAG3="$(owner_tag "${QUEUE}")"
[ "${TAG3}" = "cdkd" ] || { echo "FAIL: Phase 3: live Queue tag changed to '${TAG3}' by a refused deploy" >&2; exit 1; }
echo "    live Queue tag still owner=cdkd"

echo "==> Phase 4: destroy"
env -u CDKD_TEST_PARTIAL node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "${QUEUE} still exists after destroy" aws sqs get-queue-url --queue-name "${QUEUE}" --region "${REGION}"
assert_gone "${GUARDED} still exists after destroy" aws sqs get-queue-url --queue-name "${GUARDED}" --region "${REGION}"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    queues and state removed"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — nested required pre-flight: refused on a fresh and a deployed stack (nothing created, live tag intact), Fn::If-guarded partial deployed, clean destroy, 4 phases passed"
