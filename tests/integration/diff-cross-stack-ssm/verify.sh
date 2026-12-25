#!/usr/bin/env bash
# cdkd diff previews a stack that reads, by name, SSM parameters another stack
# of the same run changes: the values the deploy then really gives it.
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

nested_states() { # state records of the reader's nested stacks, one per line
  local keys
  keys=$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${READER}~" \
    --region "${REGION}" --query "Contents[?ends_with(Key, '/state.json')].[Key]" --output text) || return 1
  if [ "${keys}" != "None" ]; then printf '%s' "${keys}"; fi
}

cd "$(dirname "$0")"

WRITER="CdkdDiffCrossStackSsmWriterExample"
READER="CdkdDiffCrossStackSsmReaderExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-9284.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

export CDKD_INTEG_RUN_ID="$(date +%s)-$$"
PREFIX="cdkd-9284-${CDKD_INTEG_RUN_ID}"

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  for stack in "${READER}" "${WRITER}"; do
    node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >"${LOG}" 2>&1 ||
      { grep -qi 'no state found' "${LOG}" || { echo "WARN: cleanup could not destroy ${stack}" >&2; tail -20 "${LOG}" >&2; }; }
  done
  rm -f "${LOG}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

cdkd() {
  RC=0
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    </dev/null >"${LOG}" 2>&1 || RC=$?
}
expect_rc() { # usage: expect_rc <code> <what>
  if [ "${RC}" != "$1" ]; then
    echo "FAIL: $2: expected exit $1, got ${RC}" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}
expect_log() { # usage: expect_log <fixed string>
  if ! grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output lacks: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}
queue_url() {
  aws sqs get-queue-url --queue-name "$1" --region "${REGION}" --query QueueUrl --output text
}
ingress() {
  aws ec2 describe-security-groups --region "${REGION}" --filters "Name=group-name,Values=${PREFIX}" \
    --query 'SecurityGroups[0].IpPermissions[0].IpRanges[0].CidrIp' --output text
}

echo "==> Phase 1: baseline deploy"
cdkd deploy "${READER}" --yes
expect_rc 0 "baseline deploy"
[ "$(ingress)" = "10.0.0.0/16" ] || { echo "FAIL: baseline ingress is not 10.0.0.0/16" >&2; exit 1; }
queue_url "${PREFIX}-a" >/dev/null
queue_url "${PREFIX}-nested-a" >/dev/null

echo "==> Phase 2: an unchanged run is clean"
cdkd diff "${READER}" --fail --recursive
expect_rc 0 "diff of an unchanged run"

echo "==> Phase 3: the diff shows what the writer's new values do to the reader"
CDKD_TEST_UPDATE=moved cdkd diff "${READER}" --fail-on=broadening
expect_rc 1 "diff --fail-on=broadening over an ingress rule opened through SSM"
expect_log "Stack ${READER} broadens permissions"
CDKD_TEST_UPDATE=moved cdkd diff "${READER}" --fail-on=destructive
expect_rc 1 "diff --fail-on=destructive over names moved through SSM"
expect_log "Found 3 destructive change(s)"
expect_log "AWS::SNS::Topic ${READER}/Topic Topic will be replaced"
expect_log "AWS::SQS::Queue ${READER}/Queue Queue will be replaced"
expect_log "NestedQueue will be replaced"
expect_log "${PREFIX}-nested-b"

echo "==> Phase 4: the deploy does the same"
CDKD_TEST_UPDATE=moved cdkd deploy "${READER}" --yes --force-stateful-recreation
expect_rc 0 "deploy of the moved values"
[ "$(ingress)" = "0.0.0.0/0" ] || { echo "FAIL: the ingress rule did not follow the parameter" >&2; exit 1; }
queue_url "${PREFIX}-b" >/dev/null
queue_url "${PREFIX}-nested-b" >/dev/null
CDKD_TEST_UPDATE=moved cdkd diff "${READER}" --fail --recursive
expect_rc 0 "diff after the moved values deployed"

echo "==> Phase 5: reads of what the writer drops are named, and fail the deploy"
CDKD_TEST_UPDATE=dropped cdkd diff "${READER}"
expect_rc 0 "diff of a run that drops what the reader reads"
expect_log "is deleted by stack ${WRITER}, which this run deploys first"
expect_log "stack ${WRITER}, which this run deploys first, stops exporting it"
CDKD_TEST_UPDATE=dropped cdkd deploy "${READER}" --yes
[ "${RC}" != 0 ] || { echo "FAIL: the deploy succeeded over the dropped values" >&2; cat "${LOG}" >&2; exit 1; }
grep -qE "ParameterNotFound|parameter .*not found|export '.*' not found in any stack" "${LOG}" ||
  { echo "FAIL: the deploy failed for another reason" >&2; cat "${LOG}" >&2; exit 1; }

echo "==> Phase 6: destroy"
read -r GROUP_ID VPC_ID <<<"$(aws ec2 describe-security-groups --region "${REGION}" \
  --filters "Name=group-name,Values=${PREFIX}" --query 'SecurityGroups[0].[GroupId,VpcId]' --output text)"
TOPIC_ARN="$(aws sns list-topics --region "${REGION}" --output text \
  --query "Topics[?ends_with(TopicArn, ':${PREFIX}-b')].TopicArn")"
[ -n "${VPC_ID}" ] && [ -n "${TOPIC_ARN}" ] || { echo "FAIL: no VPC or topic to follow through the destroy" >&2; exit 1; }
[ -n "$(nested_states)" ] || { echo "FAIL: no nested state to follow through the destroy" >&2; exit 1; }
cdkd destroy "${READER}" "${WRITER}" --force
expect_rc 0 "destroy"
for suffix in a b nested-a nested-b; do
  assert_gone "queue ${suffix} still exists after destroy" \
    aws sqs get-queue-url --queue-name "${PREFIX}-${suffix}" --region "${REGION}"
done
for name in cidr topic queue own imported; do
  assert_gone "parameter ${name} still exists after destroy" \
    aws ssm get-parameter --name "/${PREFIX}/${name}" --region "${REGION}"
done
assert_gone "the VPC still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "the security group still exists after destroy" \
  aws ec2 describe-security-groups --group-ids "${GROUP_ID}" --region "${REGION}"
for suffix in a b; do
  assert_gone "topic ${suffix} still exists after destroy" \
    aws sns get-topic-attributes --topic-arn "${TOPIC_ARN%-?}-${suffix}" --region "${REGION}"
done
NESTED="$(nested_states)"
if [ -n "${NESTED}" ]; then
  echo "FAIL: nested state still exists after destroy: ${NESTED}" >&2
  exit 1
fi
for stack in "${WRITER}" "${READER}"; do
  assert_gone "state of ${stack} still exists after destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${stack}/${REGION}/state.json"
done

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — cdkd diff previews what a run writes to SSM and stops exporting"
