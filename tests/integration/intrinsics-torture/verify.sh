#!/usr/bin/env bash
set -euo pipefail

# gone_probe passes only on a not-found error; the `aws` guard stops a shell "command not found"
# from reading as gone.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

STACK="CdkdIntrinsicsTortureExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/intrinsics-torture"
CLI="node ${REPO_ROOT}/dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET env var is required"
  exit 1
fi

STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

PFX="/${STACK}"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

FAILURES=0
fail() {
  echo "[verify] FAIL: $*"
  FAILURES=$((FAILURES + 1))
}

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] (exit ${rc}) — attempting cleanup"
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${STACK}"
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    for sfx in cidr-select cidr-join findinmap-default findinmap-region first-az \
               base64 split-select-join nested-sub pseudo topic-ref-sub; do
      aws ssm delete-parameter --name "${PFX}/${sfx}" --region "${REGION}" >/dev/null 2>&1 || true
    done
  fi
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 1: install + build cdkd (root) + fixture deps"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace
fi

echo "[verify] step 2: cdkd deploy ${STACK}"
set +e
DEPLOY_OUT="$(${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" 2>&1)"
DEPLOY_RC=$?
set -e
echo "${DEPLOY_OUT}" | sed 's/^/  /'
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "[verify] FAIL: deploy exited ${DEPLOY_RC}. The output above names the failing resource + error;"
  echo "[verify]       a non-zero deploy here most likely means an intrinsic resolved to a value AWS rejected"
  echo "[verify]       (e.g. a malformed CIDR / ARN / AZ from Fn::Cidr / Fn::Sub / Fn::GetAZs)."
  exit 1
fi

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
if [ -z "${ACCOUNT_ID}" ] || [ "${ACCOUNT_ID}" = "None" ]; then
  echo "[verify] FAIL: could not resolve AWS account id"
  exit 1
fi
case "${REGION}" in
  cn-*) PARTITION="aws-cn" ;;
  us-gov-*) PARTITION="aws-us-gov" ;;
  *) PARTITION="aws" ;;
esac
echo "[verify] account=${ACCOUNT_ID} partition=${PARTITION}"

ssm_val() {
  aws ssm get-parameter --name "$1" --region "${REGION}" \
    --query 'Parameter.Value' --output text 2>/dev/null
}

assert_param() {
  local label="$1" name="$2" expected="$3" actual
  actual="$(ssm_val "${name}")"
  if [ "${actual}" = "${expected}" ]; then
    echo "[verify]   OK  ${label}: ${actual}"
  else
    fail "${label} (${name}): expected '${expected}' but cdkd resolved '${actual}'"
  fi
}

echo "[verify] step 3: assert each resolved intrinsic equals its expected concrete value"

CIDR_LIST="10.0.0.0/24,10.0.1.0/24,10.0.2.0/24,10.0.3.0/24,10.0.4.0/24,10.0.5.0/24,10.0.6.0/24,10.0.7.0/24"
assert_param "Fn::Cidr Fn::Select[3]" "${PFX}/cidr-select" "10.0.3.0/24"
assert_param "Fn::Cidr full list (Fn::Join)" "${PFX}/cidr-join" "${CIDR_LIST}"

assert_param "Fn::FindInMap DEFAULT.tier" "${PFX}/findinmap-default" "default-prod"
case "${REGION}" in
  us-east-1) EXPECT_RETENTION="30" ;;
  us-west-2) EXPECT_RETENTION="14" ;;
  ap-northeast-1) EXPECT_RETENTION="7" ;;
  *) EXPECT_RETENTION="" ;;
esac
if [ -n "${EXPECT_RETENTION}" ]; then
  assert_param "Fn::FindInMap [AWS::Region].retentionDays" "${PFX}/findinmap-region" "${EXPECT_RETENTION}"
else
  echo "[verify]   SKIP Fn::FindInMap [AWS::Region]: ${REGION} is not a mapped row (only us-east-1/us-west-2/ap-northeast-1)"
fi

FIRST_AZ_EXPECTED="$(aws ec2 describe-availability-zones \
  --region "${REGION}" \
  --filters "Name=region-name,Values=${REGION}" "Name=state,Values=available" \
  --query 'AvailabilityZones[].ZoneName' --output text \
  | tr '\t' '\n' | sort | head -n 1)"
if [ -z "${FIRST_AZ_EXPECTED}" ]; then
  echo "[verify]   SKIP Fn::GetAZs: could not enumerate AZs for ${REGION}"
else
  assert_param "Fn::Select[0] of Fn::GetAZs" "${PFX}/first-az" "${FIRST_AZ_EXPECTED}"
fi

assert_param "Fn::Base64('cdkd-intrinsics-torture')" "${PFX}/base64" "Y2RrZC1pbnRyaW5zaWNzLXRvcnR1cmU="

assert_param "nested Split/Select/Join" "${PFX}/split-select-join" "a|c|e"

NESTED_SUB="$(ssm_val "${PFX}/nested-sub")"
NESTED_SUB_EXPECTED_PREFIX="label=cdkd-torture-sub;region=${REGION};queueArn=arn:${PARTITION}:sqs:${REGION}:${ACCOUNT_ID}:"
case "${NESTED_SUB}" in
  "${NESTED_SUB_EXPECTED_PREFIX}"*)
    QTAIL="${NESTED_SUB#${NESTED_SUB_EXPECTED_PREFIX}}"
    if [ -n "${QTAIL}" ] && [ "${QTAIL}" != "undefined" ]; then
      echo "[verify]   OK  nested Fn::Sub (label+region+GetAtt queue ARN): ${NESTED_SUB}"
    else
      fail "nested Fn::Sub: queue-ARN tail empty/placeholder in '${NESTED_SUB}'"
    fi
    ;;
  *)
    fail "nested Fn::Sub: expected prefix '${NESTED_SUB_EXPECTED_PREFIX}' but cdkd resolved '${NESTED_SUB}'"
    ;;
esac

# AWS::NotificationARNs is omitted on purpose: it is a list, which Fn::Sub rejects.
PSEUDO_EXPECTED="account=${ACCOUNT_ID};region=${REGION};partition=${PARTITION};stack=${STACK};urlsuffix=amazonaws.com"
assert_param "string pseudo-parameters (Fn::Sub)" "${PFX}/pseudo" "${PSEUDO_EXPECTED}"

TOPIC_REF_SUB="$(ssm_val "${PFX}/topic-ref-sub")"
TOPIC_REF_EXPECTED_PREFIX="arn-prefix=arn:${PARTITION}:sns:${REGION}:${ACCOUNT_ID};topicRef=arn:${PARTITION}:sns:${REGION}:${ACCOUNT_ID}:"
case "${TOPIC_REF_SUB}" in
  "${TOPIC_REF_EXPECTED_PREFIX}"*)
    TTAIL="${TOPIC_REF_SUB#${TOPIC_REF_EXPECTED_PREFIX}}"
    if [ -n "${TTAIL}" ] && [ "${TTAIL}" != "undefined" ]; then
      echo "[verify]   OK  Fn::Sub pseudo + topic Ref: ${TOPIC_REF_SUB}"
    else
      fail "Fn::Sub topic Ref: topic-name tail empty/placeholder in '${TOPIC_REF_SUB}'"
    fi
    ;;
  *)
    fail "Fn::Sub topic Ref: expected prefix '${TOPIC_REF_EXPECTED_PREFIX}' but cdkd resolved '${TOPIC_REF_SUB}'"
    ;;
esac

if [ "${FAILURES}" -ne 0 ]; then
  echo "[verify] FAIL: ${FAILURES} intrinsic assertion(s) failed (see lines above)"
  exit 1
fi
echo "[verify] step 3 ok: all intrinsic assertions passed"

echo "[verify] step 4: cdkd destroy ${STACK} --force"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force

echo "[verify] step 5: assert clean — state.json gone + all SSM parameters gone (0 orphans)"
assert_gone "state.json still present after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
ORPHANS=0
for sfx in cidr-select cidr-join findinmap-default findinmap-region first-az \
           base64 split-select-join nested-sub pseudo topic-ref-sub; do
  if ! gone_probe aws ssm get-parameter --name "${PFX}/${sfx}" --region "${REGION}"; then
    echo "[verify] FAIL: SSM parameter ${PFX}/${sfx} still exists after destroy (orphan)"
    ORPHANS=$((ORPHANS + 1))
  fi
done
if [ "${ORPHANS}" -ne 0 ]; then
  echo "[verify] FAIL: ${ORPHANS} orphan SSM parameter(s) remain after destroy"
  exit 1
fi
echo "[verify] step 5 ok: state gone, no orphan SSM parameters"

aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true

trap - EXIT INT TERM
echo "[verify] PASS"
