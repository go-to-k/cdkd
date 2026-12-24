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
# Consumers first.
ALL_STACKS=("${APP}" "${NAMED_APP}" "${SHARED}" "${NAMED}")
PARAM_PREFIX="/cdkd/cfn-managed-dependency"
PARAMS=(shared-queue named-topic named-msg)

LOCAL_DIST="${PWD}/../../../dist/cli.js"

state_key() { echo "cdkd/$1/${REGION}/state.json"; }

# Every delete runs even when one before it failed; what is left is named, and fails the run.
cleanup() {
  local out stack param
  local leftovers=()
  echo "==> Cleanup: cdkd stacks, parameters, CloudFormation stacks"
  set +e
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    for stack in "${ALL_STACKS[@]}"; do
      if out="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")" 2>&1)"; then
        out="$(node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes 2>&1)" ||
          leftovers+=("cdkd stack ${stack}: $(tail -3 <<<"${out}")")
      elif ! grep -q '(404' <<<"${out}"; then
        leftovers+=("cdkd stack ${stack}, not checked: ${out}")
      # A deploy killed before its first state write leaves these, and maybe a resource.
      elif ! out="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${stack}/${REGION}/" \
        --query 'Contents[].Key' --output text 2>&1)"; then
        leftovers+=("cdkd stack ${stack}, not checked: ${out}")
      elif grep -qE '/(create-tokens|rollback-journal|lock)\.json' <<<"${out}"; then
        leftovers+=("cdkd stack ${stack} has no state record, but an unfinished deploy left: ${out}. Find and delete its resources, then delete these keys by hand; until then every run stops here.")
      fi
    done
  fi
  for param in "${PARAMS[@]}"; do
    out="$(aws ssm delete-parameter --name "${PARAM_PREFIX}/${param}" --region "${REGION}" 2>&1)" ||
      grep -q ParameterNotFound <<<"${out}" ||
      leftovers+=("parameter ${PARAM_PREFIX}/${param}: ${out}")
  done
  for stack in "${SHARED}" "${NAMED}"; do
    if out="$(aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}" 2>&1)"; then
      out="$(aws cloudformation delete-stack --stack-name "${stack}" --region "${REGION}" 2>&1 &&
        aws cloudformation wait stack-delete-complete --stack-name "${stack}" --region "${REGION}" 2>&1)" ||
        leftovers+=("CloudFormation stack ${stack}: ${out}")
    elif ! grep -q 'does not exist' <<<"${out}"; then
      leftovers+=("CloudFormation stack ${stack}, not checked: ${out}")
    fi
  done
  rm -rf cdk.out
  set -e
  if [ "${#leftovers[@]}" -gt 0 ]; then
    echo "FAIL: the cleanup left:" >&2
    printf '  - %s\n' "${leftovers[@]}" >&2
    return 1
  fi
}

on_exit() {
  local rc=$?
  trap - EXIT INT TERM
  cleanup || { [ "${rc}" -ne 0 ] || rc=1; }
  exit "${rc}"
}

trap on_exit EXIT
trap 'trap - EXIT; (exit 130); cleanup || true; exit 130' INT
trap 'trap - EXIT; (exit 143); cleanup || true; exit 143' TERM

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

echo "==> Phase 1a: cdkd diff and validate ${APP} leave ${SHARED} out, as the deploy will"
OUT="$(cdkd_ok diff "${APP}")"
assert_line "${OUT}" "${SHARED} (${REGION}) stays with CloudFormation"
assert_no_line "${OUT}" "AWS::SQS::Queue"
OUT="$(cdkd_ok validate "${APP}")"
assert_line "${OUT}" "Validating 1 of"
OUT="$(cdkd_ok diff "${APP}" --no-cfn-fallback)"
assert_line "${OUT}" "Including dependency stack ${SHARED}"
assert_line "${OUT}" "AWS::SQS::Queue"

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

echo "==> Phase 3: a named ${SHARED} is deployed as a second copy, and then included for its consumer"
OUT="$(cdkd_ok deploy "${SHARED}" --yes)"
assert_line "${OUT}" "Deploying stack: ${SHARED}"
assert_no_line "${OUT}" "stays with CloudFormation"
shared_record() { aws s3 cp "s3://${STATE_BUCKET}/$(state_key "${SHARED}")" -; }
COPY_URL="$(jq -r '[.resources[] | select(.resourceType == "AWS::SQS::Queue") | .physicalId] | first' <<<"$(shared_record)")"
COPY_ARN="$(aws sqs get-queue-attributes --queue-url "${COPY_URL}" --attribute-names QueueArn --region "${REGION}" --query Attributes.QueueArn --output text)"
if [ "${COPY_ARN}" = "${SHARED_ARN}" ]; then
  echo "FAIL: cdkd's queue is CloudFormation's own" >&2
  exit 1
fi
OUT="$(cdkd_ok deploy "${APP}" --yes -c rev=2)"
assert_line "${OUT}" "Deploying stack: ${SHARED}"
assert_no_line "${OUT}" "stays with CloudFormation"
assert_eq "the included producer was updated" \
  "$(jq -r '[.resources[] | select(.resourceType == "AWS::SQS::Queue") | .properties.VisibilityTimeout] | first' <<<"$(shared_record)")" "32"
assert_eq "the consumer reads the copy cdkd holds" "$(param_value shared-queue)" "${COPY_ARN}"

echo "==> Phase 4: the documented way back to CloudFormation's values"
app_imports() {
  aws s3 cp "s3://${STATE_BUCKET}/$(state_key "${APP}")" - | jq -c '[(.imports // [])[].sourceStack]'
}
set +e
OUT="$(node "${LOCAL_DIST}" destroy "${SHARED}" -e --force --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
RC=$?
set -e
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: cdkd destroyed ${SHARED} while ${APP} imports from it" >&2
  exit 1
fi
assert_line "${OUT}" "${APP}"
cdkd_ok deploy "${APP}" -e --yes -c "literal=${SHARED_ARN}" >/dev/null
assert_eq "the consumer holds the literal value" "$(param_value shared-queue)" "${SHARED_ARN}"
assert_eq "the consumer no longer imports" "$(app_imports)" "[]"
node "${LOCAL_DIST}" destroy "${SHARED}" -e --force --state-bucket "${STATE_BUCKET}" --region "${REGION}" >/dev/null
assert_eq "the consumer survived the destroy of the copy" "$(param_value shared-queue)" "${SHARED_ARN}"
assert_gone_eventually "the copy's queue is left" \
  aws sqs get-queue-attributes --queue-url "${COPY_URL}" --region "${REGION}"
OUT="$(cdkd_ok deploy "${APP}" --yes)"
assert_line "${OUT}" "${SHARED} (${REGION}) stays with CloudFormation"
assert_eq "the consumer reads CloudFormation's queue again" "$(param_value shared-queue)" "${SHARED_ARN}"
assert_eq "the consumer imports again" "$(app_imports)" "[\"${SHARED}\"]"

echo "==> Phase 5: destroy"
for stack in "${APP}" "${NAMED_APP}" "${NAMED}"; do
  node "${LOCAL_DIST}" destroy "${stack}" -e --force --state-bucket "${STATE_BUCKET}" --region "${REGION}" >/dev/null
  assert_gone "the state record of ${stack} is left" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")"
done
for param in "${PARAMS[@]}"; do
  assert_gone_eventually "parameter ${param} is left" \
    aws ssm get-parameter --name "${PARAM_PREFIX}/${param}" --region "${REGION}"
done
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
