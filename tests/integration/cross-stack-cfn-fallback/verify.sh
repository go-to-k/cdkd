#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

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
# SSM can still serve a parameter for a moment after DeleteParameter succeeds.
assert_gone_eventually() { # usage: assert_gone_eventually "<desc>" aws ssm get-parameter ...
  local desc="$1"; shift
  for _ in $(seq 1 12); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 12 probes over ~60s)" >&2
  exit 1
}

cd "$(dirname "$0")"

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

PRODUCER_STACK="CdkdCfnFallbackProducer"
CONSUMER_STACK="CdkdCfnFallbackConsumer"
IMPORTVALUE_PARAM_NAME="/cdkd/cfn-fallback-integ/via-importvalue"
GETSTACKOUTPUT_PARAM_NAME="/cdkd/cfn-fallback-integ/via-getstackoutput"
CONSUMER_STATE_KEY="cdkd/${CONSUMER_STACK}/${REGION}/state.json"
CONSUMER_LOCK_KEY="cdkd/${CONSUMER_STACK}/${REGION}/lock.json"

# epoch + RANDOM, not `date +%s%N`: BSD date does not support %N.
SUFFIX="$(date +%s)${RANDOM}"
EXPECTED_EXPORTED_VALUE="cfn-exported-${SUFFIX}"
EXPECTED_SHARED_VALUE="cfn-shared-${SUFFIX}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover consumer state / producer CFn stack / probes"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${CONSUMER_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${IMPORTVALUE_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${GETSTACKOUTPUT_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  if aws cloudformation describe-stacks --stack-name "${PRODUCER_STACK}" --region "${REGION}" >/dev/null 2>&1; then
    aws cloudformation delete-stack --stack-name "${PRODUCER_STACK}" --region "${REGION}" || true
    aws cloudformation wait stack-delete-complete --stack-name "${PRODUCER_STACK}" --region "${REGION}" || true
  fi
  aws s3 rm "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${CONSUMER_LOCK_KEY}" >/dev/null 2>&1 || true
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
  echo "FAIL: local cdkd binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup (drop any stranded state / stacks from a prior failed integ)"
cleanup

echo "==> Phase 1: aws cloudformation deploy ${PRODUCER_STACK} (suffix ${SUFFIX})"
aws cloudformation deploy \
  --stack-name "${PRODUCER_STACK}" \
  --template-file cfn-producer-template.json \
  --parameter-overrides "ResourceSuffix=${SUFFIX}" \
  --region "${REGION}"

PRODUCER_SHARED_VALUE=$(aws cloudformation describe-stacks \
  --stack-name "${PRODUCER_STACK}" --region "${REGION}" \
  --query "Stacks[0].Outputs[?OutputKey=='SharedValue'].OutputValue | [0]" --output text)
PRODUCER_EXPORTED_VALUE=$(aws cloudformation describe-stacks \
  --stack-name "${PRODUCER_STACK}" --region "${REGION}" \
  --query "Stacks[0].Outputs[?OutputKey=='ExportedValue'].OutputValue | [0]" --output text)
if [ "${PRODUCER_SHARED_VALUE}" != "${EXPECTED_SHARED_VALUE}" ] || [ "${PRODUCER_EXPORTED_VALUE}" != "${EXPECTED_EXPORTED_VALUE}" ]; then
  echo "FAIL: producer outputs do not carry this run's suffix (shared='${PRODUCER_SHARED_VALUE}', exported='${PRODUCER_EXPORTED_VALUE}', suffix='${SUFFIX}')" >&2
  exit 1
fi
echo "    OK: producer outputs live with suffix ${SUFFIX}"

assert_gone "producer unexpectedly has a cdkd state record — the fallback would never fire" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${PRODUCER_STACK}/${REGION}/state.json" --region "${REGION}"
echo "    OK: producer has no cdkd state record (fallback is the only resolution path)"

echo "==> Phase 2: cdkd deploy ${CONSUMER_STACK} (resolves both refs via the CFn fallback)"
node "${LOCAL_DIST}" deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

IMPORTED_VALUE=$(aws ssm get-parameter --name "${IMPORTVALUE_PARAM_NAME}" --region "${REGION}" --query 'Parameter.Value' --output text)
if [ "${IMPORTED_VALUE}" != "${EXPECTED_EXPORTED_VALUE}" ]; then
  echo "FAIL: Fn::ImportValue fallback resolved WRONG value: '${IMPORTED_VALUE}' (expected '${EXPECTED_EXPORTED_VALUE}')" >&2
  exit 1
fi
echo "    OK: Fn::ImportValue resolved via ListExports fallback (${IMPORTED_VALUE})"

GSO_VALUE=$(aws ssm get-parameter --name "${GETSTACKOUTPUT_PARAM_NAME}" --region "${REGION}" --query 'Parameter.Value' --output text)
if [ "${GSO_VALUE}" != "${EXPECTED_SHARED_VALUE}" ]; then
  echo "FAIL: Fn::GetStackOutput fallback resolved WRONG value: '${GSO_VALUE}' (expected '${EXPECTED_SHARED_VALUE}')" >&2
  exit 1
fi
echo "    OK: Fn::GetStackOutput resolved via DescribeStacks fallback (${GSO_VALUE})"

echo "==> Phase 3: assert the consumer state records both reads under the CloudFormation producer's name (#9138)"
CONSUMER_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - --region "${REGION}")
# The whole entry: CdkdCfnFallbackExport and SharedValue are the names lib/ spells.
IMPORTS_HIT=$(echo "${CONSUMER_STATE}" | jq --arg s "${PRODUCER_STACK}" --arg r "${REGION}" \
  '[.imports // [] | .[] | select(. == {exportName: "CdkdCfnFallbackExport", sourceStack: $s, sourceRegion: $r})] | length')
OUTPUT_READS_HIT=$(echo "${CONSUMER_STATE}" | jq --arg s "${PRODUCER_STACK}" --arg r "${REGION}" \
  '[.outputReads // [] | .[] | select(. == {sourceStack: $s, sourceRegion: $r, outputName: "SharedValue"})] | length')
if [ "${IMPORTS_HIT}" != "1" ] || [ "${OUTPUT_READS_HIT}" != "1" ]; then
  echo "FAIL: the CFn-sourced reads were not recorded under ${PRODUCER_STACK} (imports=${IMPORTS_HIT}, outputReads=${OUTPUT_READS_HIT}; each must be 1)" >&2
  echo "${CONSUMER_STATE}" | jq '{imports, outputReads}' >&2
  exit 1
fi
echo "    OK: state records one imports[] and one outputReads[] entry naming ${PRODUCER_STACK}"

echo "==> Phase 4: cdkd deploy --no-cfn-fallback must FAIL with the cdkd-state-only error"
set +e
NO_FALLBACK_OUT=$(node "${LOCAL_DIST}" deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-cfn-fallback \
  --yes 2>&1)
NO_FALLBACK_RC=$?
set -e
if [ "${NO_FALLBACK_RC}" -eq 0 ]; then
  echo "FAIL: deploy with --no-cfn-fallback unexpectedly SUCCEEDED — the opt-out did not disable the fallback" >&2
  exit 1
fi
# Either parameter may resolve first, so accept both cdkd-state-only messages.
if ! grep -qE "not found in any stack|not found in region" <<<"${NO_FALLBACK_OUT}"; then
  echo "FAIL: --no-cfn-fallback deploy failed with an UNEXPECTED error (wanted a cross-stack not-found error):" >&2
  printf '%s\n' "${NO_FALLBACK_OUT}" | tail -20 >&2
  exit 1
fi
if grep -qE "and CloudFormation exports|Searched cdkd state and CloudFormation stacks" <<<"${NO_FALLBACK_OUT}"; then
  echo "FAIL: --no-cfn-fallback error message claims CloudFormation was searched — the flag did not reach the resolver" >&2
  exit 1
fi
echo "    OK: --no-cfn-fallback fails at resolve time with the cdkd-state-only error"

echo "==> Phase 5a: cdkd destroy ${CONSUMER_STACK}"
node "${LOCAL_DIST}" destroy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone_eventually "consumer SSM parameter ${IMPORTVALUE_PARAM_NAME} leaked after destroy" \
  aws ssm get-parameter --name "${IMPORTVALUE_PARAM_NAME}" --region "${REGION}"
assert_gone_eventually "consumer SSM parameter ${GETSTACKOUTPUT_PARAM_NAME} leaked after destroy" \
  aws ssm get-parameter --name "${GETSTACKOUTPUT_PARAM_NAME}" --region "${REGION}"
assert_gone "consumer state file leaked after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}" --region "${REGION}"
echo "    OK: consumer resources + state gone"

echo "==> Phase 5b: delete producer CFn stack"
aws cloudformation delete-stack --stack-name "${PRODUCER_STACK}" --region "${REGION}"
aws cloudformation wait stack-delete-complete --stack-name "${PRODUCER_STACK}" --region "${REGION}"
assert_gone "producer CFn stack still describeable after delete" \
  aws cloudformation describe-stacks --stack-name "${PRODUCER_STACK}" --region "${REGION}"
echo "    OK: producer CFn stack gone"

trap - EXIT INT TERM
echo "PASS: cross-stack-cfn-fallback"
