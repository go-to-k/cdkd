#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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
# SSM and SQS can still serve a resource for a moment after its delete succeeds.
assert_gone_eventually() { # usage: assert_gone_eventually "<desc>" aws <service> <read-verb> [args...]
  local desc="$1"; shift
  for _ in $(seq 1 18); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 18 probes over ~90s)" >&2
  exit 1
}

cd "$(dirname "$0")"

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

SHARED="CdkdCfnDepShared"
APP="CdkdCfnDepApp"
NAMED="CdkdCfnDepNamed"
NAMED_APP="CdkdCfnDepNamedApp"
HELD="CdkdCfnDepHeld"
HELD_APP="CdkdCfnDepHeldApp"
# Consumers first.
ALL_STACKS=("${APP}" "${NAMED_APP}" "${HELD_APP}" "${SHARED}" "${NAMED}" "${HELD}")
PARAM_PREFIX="/cdkd/cfn-managed-dependency"
PARAMS=(shared-queue named-topic named-msg held-queue)

LOCAL_DIST="${PWD}/../../../dist/cli.js"

state_key() { echo "cdkd/$1/${REGION}/state.json"; }

cleanup() {
  echo "==> Cleanup: cdkd stacks, parameters, CloudFormation stacks"
  set +e
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    for stack in "${ALL_STACKS[@]}"; do
      node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >/dev/null 2>&1
    done
  fi
  for param in "${PARAMS[@]}"; do
    aws ssm delete-parameter --name "${PARAM_PREFIX}/${param}" --region "${REGION}" >/dev/null 2>&1
  done
  for stack in "${SHARED}" "${NAMED}"; do
    if aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}" >/dev/null 2>&1; then
      aws cloudformation delete-stack --stack-name "${stack}" --region "${REGION}"
      aws cloudformation wait stack-delete-complete --stack-name "${stack}" --region "${REGION}"
    fi
  done
  rm -rf cdk.out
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

echo "==> Pre-run cleanup"
cleanup

# Prints the plain output of a cdkd command that must succeed.
cdkd_ok() {
  local out
  if ! out="$(node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"; then
    echo "FAIL: cdkd $* failed:" >&2
    printf '%s\n' "${out}" | tail -40 >&2
    return 1
  fi
  printf '%s\n' "${out}" | sed $'s/\033\\[[0-9;]*m//g'
}
param_value() {
  aws ssm get-parameter --name "${PARAM_PREFIX}/$1" --region "${REGION}" --query 'Parameter.Value' --output text
}
cfn_output() {
  aws cloudformation describe-stacks --stack-name "$1" --region "${REGION}" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}
assert_eq() { # usage: assert_eq "<what>" <got> <want>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1: got '$2', want '$3'" >&2
    exit 1
  fi
  echo "    OK: $1"
}
assert_line() { # usage: assert_line "<output>" "<fixed string>"
  if ! grep -qF -- "$2" <<<"$1"; then
    echo "FAIL: the output has no line with: $2" >&2
    printf '%s\n' "$1" | tail -40 >&2
    exit 1
  fi
  echo "    OK: printed '$2'"
}
assert_no_line() { # usage: assert_no_line "<output>" "<fixed string>"
  if grep -qF -- "$2" <<<"$1"; then
    echo "FAIL: the output has a line with: $2" >&2
    printf '%s\n' "$1" | tail -40 >&2
    exit 1
  fi
  echo "    OK: did not print '$2'"
}

echo "==> Phase 0: CloudFormation deploys ${SHARED} and ${NAMED}"
CDK_OUTDIR=cdk.out node bin/app.ts
for stack in "${SHARED}" "${NAMED}"; do
  aws cloudformation deploy --stack-name "${stack}" \
    --template-file "cdk.out/${stack}.template.json" --region "${REGION}"
done
SHARED_ARN="$(cfn_output "${SHARED}" QueueArn)"
NAMED_ARN="$(cfn_output "${NAMED}" TopicArn)"

echo "==> Phase 1: cdkd deploy ${APP} leaves ${SHARED} to CloudFormation"
OUT="$(cdkd_ok deploy "${APP}" --yes)"
assert_line "${OUT}" "${SHARED} (${REGION}) stays with CloudFormation"
assert_no_line "${OUT}" "Deploying stack: ${SHARED}"
assert_gone "cdkd holds a state record of ${SHARED}: it deployed a second copy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${SHARED}")"
echo "    OK: no state record of ${SHARED}"
assert_eq "the consumer holds the ARN of CloudFormation's queue" "$(param_value shared-queue)" "${SHARED_ARN}"

echo "==> Phase 2: a rolled-back first deploy of ${NAMED} leaves an empty record"
set +e
OUT="$(node "${LOCAL_DIST}" deploy "${NAMED}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
RC=$?
set -e
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: cdkd deploy ${NAMED} succeeded over CloudFormation's topic name" >&2
  exit 1
fi
OUT="$(sed $'s/\033\\[[0-9;]*m//g' <<<"${OUT}")"
assert_line "${OUT}" "Deploying stack: ${NAMED}"
RECORD="$(aws s3 cp "s3://${STATE_BUCKET}/$(state_key "${NAMED}")" -)"
assert_eq "the record of ${NAMED} holds nothing" \
  "$(jq -c '[.resources, .outputs, (.orphans // [])]' <<<"${RECORD}")" '[{},{},[]]'
aws sns get-topic-attributes --topic-arn "${NAMED_ARN}" --region "${REGION}" >/dev/null
echo "    OK: CloudFormation's topic survived the rollback"

echo "==> Phase 2b: cdkd deploy ${NAMED_APP} reads both values from CloudFormation"
OUT="$(cdkd_ok deploy "${NAMED_APP}" --yes)"
assert_line "${OUT}" "${NAMED} (${REGION}) stays with CloudFormation"
assert_eq "Fn::ImportValue" "$(param_value named-topic)" "${NAMED_ARN}"
assert_eq "Fn::GetStackOutput" "$(param_value named-msg)" "from-cloudformation"

echo "==> Phase 3: a producer cdkd holds is included and updated"
OUT="$(cdkd_ok deploy "${HELD_APP}" --yes)"
assert_line "${OUT}" "Deploying stack: ${HELD}"
assert_no_line "${OUT}" "stays with CloudFormation"
HELD_ARN="$(param_value held-queue)"
HELD_URL="$(aws sqs get-queue-url --queue-name "${HELD_ARN##*:}" --region "${REGION}" --query QueueUrl --output text)"
OUT="$(cdkd_ok deploy "${HELD_APP}" --yes -c rev=2)"
assert_line "${OUT}" "Deploying stack: ${HELD}"
assert_no_line "${OUT}" "stays with CloudFormation"
assert_eq "the included producer was updated" \
  "$(jq -r '[.resources[] | select(.resourceType == "AWS::SQS::Queue") | .properties.VisibilityTimeout] | first' \
    <<<"$(aws s3 cp "s3://${STATE_BUCKET}/$(state_key "${HELD}")" -)")" "32"

echo "==> Phase 4: naming the producer selects it"
OUT="$(cdkd_ok deploy "${SHARED}" "${APP}" --dry-run)"
assert_line "${OUT}" "Deploying stack: ${SHARED}"
assert_no_line "${OUT}" "stays with CloudFormation"

echo "==> Phase 5: destroy"
for stack in "${APP}" "${NAMED_APP}" "${HELD_APP}" "${NAMED}" "${HELD}"; do
  cdkd_ok destroy "${stack}" --force >/dev/null
  assert_gone "the state record of ${stack} is left" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")"
done
for param in "${PARAMS[@]}"; do
  assert_gone_eventually "parameter ${param} is left" \
    aws ssm get-parameter --name "${PARAM_PREFIX}/${param}" --region "${REGION}"
done
assert_gone_eventually "the queue of ${HELD} is left" \
  aws sqs get-queue-attributes --queue-url "${HELD_URL}" --region "${REGION}"
for stack in "${SHARED}" "${NAMED}"; do
  assert_eq "CloudFormation still has ${stack} untouched" \
    "$(aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}" --query 'Stacks[0].StackStatus' --output text)" \
    "CREATE_COMPLETE"
  aws cloudformation delete-stack --stack-name "${stack}" --region "${REGION}"
  aws cloudformation wait stack-delete-complete --stack-name "${stack}" --region "${REGION}"
  assert_gone "CloudFormation still has ${stack}" \
    aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}"
done

rm -rf cdk.out
trap - EXIT INT TERM
echo "PASS: cfn-managed-dependency"
