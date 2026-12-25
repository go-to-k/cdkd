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

STACK="CdkdRequireApprovalBroadeningExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ROLE="cdkd-integ-4601-broadening"
POLICY="broadening-probe"
QUEUE_A="cdkd-integ-7804-a"
QUEUE_B="cdkd-integ-7804-b"
MOVED_STACK="CdkdRequireApprovalMovedValues"
MOVED_PREFIX="cdkd-integ-9340"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-4601-broadening.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${LOG}"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  node "${LOCAL_DIST}" state destroy "${MOVED_STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws iam delete-role-policy --role-name "${ROLE}" --policy-name "${POLICY}" >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1 || true
  for q in "${QUEUE_A}" "${QUEUE_B}"; do
    url="$(aws sqs get-queue-url --queue-name "${q}" --query QueueUrl --output text 2>/dev/null)"
    [ -n "${url}" ] && aws sqs delete-queue --queue-url "${url}" >/dev/null 2>&1
  done
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

policy_document() {
  aws iam get-role-policy --role-name "${ROLE}" --policy-name "${POLICY}" \
    --query 'PolicyDocument' --output json
}

run_cdkd() {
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

expect_no_log() { # usage: expect_no_log <fixed string>
  if grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output unexpectedly contains: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

unset CDKD_TEST_UPDATE
REFUSAL="requires approval (--require-approval=broadening), but stdin is not interactive"

echo "==> Phase 1: creating the role broadens; cdk.json's level refuses it"
run_cdkd diff "${STACK}" --security-only
expect_rc 0 "show trust policy before creating the role"
expect_log "Defined in"
if ! grep -F 'sts:AssumeRole' "${LOG}" | grep -F 'lambda.amazonaws.com' | grep -F "${STACK}/Role" >/dev/null; then
  echo "FAIL: the trust policy must identify the role that defines it" >&2
  cat "${LOG}" >&2
  exit 1
fi
run_cdkd deploy "${STACK}"
expect_rc 1 "first deploy under cdk.json requireApproval=broadening without a terminal"
expect_log "${REFUSAL}"
expect_log "IAM Statement Changes"
expect_log "Stack includes security-sensitive updates and \"--require-approval\" is set to 'broadening'."
assert_gone "role ${ROLE} was created by a refused deploy" \
  aws iam get-role --role-name "${ROLE}"
run_cdkd deploy "${STACK}" --yes
expect_rc 0 "first deploy with --yes"
policy_document >"${LOG}"
expect_log "s3:GetObject"
expect_log "s3:ListBucket"
expect_no_log "s3:PutObject"

echo "==> Phase 2: a Description change and a dropped statement grant nothing"
CDKD_TEST_UPDATE=describe run_cdkd diff "${STACK}" --fail-on=broadening
expect_rc 0 "diff --fail-on=broadening over a Description change"
expect_no_log "broadens permissions"
CDKD_TEST_UPDATE=describe run_cdkd diff "${STACK}" --fail-on=any-change
expect_rc 1 "diff --fail-on=any-change over a Description change"
CDKD_TEST_UPDATE=describe run_cdkd diff "${STACK}" --security-only --fail-on=any-change
expect_rc 0 "diff --security-only --fail-on=any-change over a Description change"
expect_log "No security-broadening changes for stack ${STACK}"
CDKD_TEST_UPDATE=describe run_cdkd deploy "${STACK}"
expect_rc 0 "deploy under cdk.json broadening over a Description change"
expect_no_log "requires approval"
DESCRIPTION="$(aws iam get-role --role-name "${ROLE}" --query 'Role.Description' --output text)"
[ "${DESCRIPTION}" = "cdkd integ 4601 v2" ] || {
  echo "FAIL: role Description is '${DESCRIPTION}', not v2" >&2
  exit 1
}
policy_document >"${LOG}"
expect_no_log "s3:ListBucket"

CDKD_TEST_UPDATE=describe,move run_cdkd diff "${STACK}" --fail-on=broadening
expect_rc 0 "moving an unchanged grant does not broaden permissions"
CDKD_TEST_UPDATE=describe,move run_cdkd diff "${STACK}" --fail-on=broadening \
  --allow-change "broadening=${STACK}/Probe"
expect_rc 1 "diff flags the remaining grant"
expect_log "remaining permission changes no longer cancel out"
CDKD_TEST_UPDATE=describe,move run_cdkd deploy "${STACK}" --allow-change "broadening=${STACK}/Probe"
expect_rc 1 "pre-approving just the removal exposes the added grant"
expect_log "${REFUSAL}"
expect_log "remaining permission changes no longer cancel out"
expect_log "${STACK}/MovedProbe"

echo "==> Phase 3: an added statement broadens"
CDKD_TEST_UPDATE=broaden,mixed run_cdkd deploy "${STACK}" --allow-change "broadening=${STACK}/Role#*"
expect_rc 1 "the unapproved inline policy still requires approval"
expect_log "${REFUSAL}"
expect_log "${STACK}/Role#AssumeRolePolicyDocument (allowed by"
expect_no_log "${STACK}/Role#Description (allowed by"
expect_log "0 to create, 2 to update, 0 to delete"

CDKD_TEST_UPDATE=broaden run_cdkd diff "${STACK}" --fail-on=broadening
expect_rc 1 "diff --fail-on=broadening over an added statement"
expect_log "Stack ${STACK} broadens permissions (--fail-on=broadening):"
expect_log "IAM Statement Changes"
expect_log "s3:PutObject"
expect_log "Defined in"
if ! grep -F 's3:PutObject' "${LOG}" | grep -F "${STACK}/Probe" >/dev/null; then
  echo "FAIL: the added permission did not identify its defining construct" >&2
  exit 1
fi
# Grep only the security table (after the marker): the ordinary diff above it shows the whole
# policy document.
if sed -n '/broadens permissions (--fail-on=broadening):/,$p' "${LOG}" | grep -qF "iam:GetRole"; then
  echo "FAIL: the security table reports the unchanged iam:GetRole statement" >&2
  cat "${LOG}" >&2
  exit 1
fi
CDKD_TEST_UPDATE=broaden run_cdkd diff "${STACK}" --fail-on=destructive
expect_rc 0 "diff --fail-on=destructive over an added statement"
CDKD_TEST_UPDATE=broaden run_cdkd diff "${STACK}" --security-only --fail-on=any-change
expect_rc 1 "diff --security-only --fail-on=any-change over an added statement"
expect_log "This deployment will make potentially sensitive changes"
expect_log "IAM Statement Changes"
expect_log "s3:PutObject"
expect_no_log "AWS::IAM::Policy"
CDKD_TEST_UPDATE=broaden run_cdkd deploy "${STACK}"
expect_rc 1 "deploy under cdk.json broadening over an added statement"
expect_log "${REFUSAL}"
expect_log "IAM Statement Changes"
expect_log "s3:PutObject"
policy_document >"${LOG}"
expect_no_log "s3:PutObject"
CDKD_TEST_UPDATE=broaden run_cdkd diff "${STACK}" --fail-on=broadening \
  --allow-change "broadening=${STACK}/Probe#PolicyDocument"
expect_rc 0 "allow only the policy document"
expect_log '1 change(s) allowed by --allow-change'
CDKD_TEST_UPDATE=broaden run_cdkd deploy "${STACK}" --allow-change "${STACK}/Probe#PolicyDocument"
expect_rc 0 "pre-approved IAM change under cdk.json broadening"
expect_log '1 change(s) allowed by --allow-change'
expect_no_log "requires approval"
policy_document >"${LOG}"
expect_log "s3:PutObject"

echo "==> Phase 4: a queue renamed while its policy widens (#7804)"
CDKD_TEST_UPDATE=broaden,queue run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy adding the queue"
CDKD_TEST_UPDATE=broaden,queue,queue2 run_cdkd diff "${STACK}" --security-only --fail-on=broadening
expect_rc 1 "diff --security-only --fail-on=broadening over the rename + widened policy"
expect_log "sqs:*"
ADDED_ROWS="$(grep -F '│ + │' "${LOG}" || true)"
grep -qF 'sqs:*' <<<"${ADDED_ROWS}" || {
  echo "FAIL: no added security-table row carries sqs:* (table format changed?)" >&2
  cat "${LOG}" >&2
  exit 1
}
if grep -qF "${QUEUE_A}" <<<"${ADDED_ROWS}"; then
  echo "FAIL: an added row names the queue being replaced (${QUEUE_A})" >&2
  cat "${LOG}" >&2
  exit 1
fi
grep -qF '${' <<<"${ADDED_ROWS}" || {
  echo "FAIL: the added row does not show the queue ARN as a pending reference" >&2
  cat "${LOG}" >&2
  exit 1
}
CDKD_TEST_UPDATE=broaden,queue,queue2 run_cdkd deploy "${STACK}" --require-approval=never
expect_rc 0 "deploy renaming the queue"
QUEUE_B_URL="$(aws sqs get-queue-url --queue-name "${QUEUE_B}" --query QueueUrl --output text)"
aws sqs get-queue-attributes --queue-url "${QUEUE_B_URL}" --attribute-names Policy \
  --query 'Attributes.Policy' --output text | jq -r '.Statement[] | "\(.Action) \(.Resource)"' >"${LOG}"
expect_log "sqs:* arn:aws:sqs:${REGION}:"
expect_log ":${QUEUE_B}"
assert_gone "queue ${QUEUE_A} survived its replacement" \
  aws sqs get-queue-url --queue-name "${QUEUE_A}"

echo "==> Phase 5: a rule that reads a value the same deploy widens (#9340)"
cidr_of() { # usage: cidr_of <direct|chained|nested|looped|returned>
  aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=group-name,Values=${MOVED_PREFIX}-$1" \
    --query 'SecurityGroups[0].IpPermissions[0].IpRanges[0].CidrIp' --output text
}
nested_id() { # the nested stack's logical id, from the parent's state
  aws s3 cp "s3://${STATE_BUCKET}/cdkd/${MOVED_STACK}/${REGION}/state.json" - |
    jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::CloudFormation::Stack") | .key'
}
expect_cidr() { # usage: expect_cidr <group> <cidr>
  local got
  got="$(cidr_of "$1")"
  [ "${got}" = "$2" ] || { echo "FAIL: group $1 allows ${got}, expected $2" >&2; exit 1; }
}
run_cdkd deploy "${MOVED_STACK}" --yes
expect_rc 0 "deploy the narrow rules"

CDKD_TEST_UPDATE=own run_cdkd diff "${MOVED_STACK}" --fail-on=broadening
expect_rc 1 "diff --fail-on=broadening over a widened parameter"
expect_log "${MOVED_STACK}/Direct"
expect_log "${MOVED_STACK}/Chained"
expect_log "${MOVED_STACK}/Looped"
expect_log "Everyone (IPv4)"
CDKD_TEST_UPDATE=own run_cdkd deploy "${MOVED_STACK}"
expect_rc 1 "deploy over a widened parameter"
expect_log "${REFUSAL}"
expect_cidr direct 10.0.0.0/8
expect_cidr chained 10.0.0.0/8
expect_cidr looped 10.0.0.0/8

CDKD_TEST_UPDATE=kid run_cdkd diff "${MOVED_STACK}" --fail-on=broadening
expect_rc 1 "diff --fail-on=broadening over a widened nested output"
expect_log "${MOVED_STACK}/Nested"
CDKD_TEST_UPDATE=kid run_cdkd deploy "${MOVED_STACK}"
expect_rc 1 "deploy over a nested output only the deploy knows"
expect_log "grant more than the plan showed"
expect_log "Nested (AWS::EC2::SecurityGroup): SecurityGroupIngress"
expect_cidr nested 10.0.0.0/8
INNER="$(jq -r '.resources.Inner.physicalId' < <(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${MOVED_STACK}~$(nested_id)/${REGION}/state.json" -))"
INNER_VALUE="$(aws ssm get-parameter --region "${REGION}" --name "${INNER}" --query 'Parameter.Value' --output text)"
[ "${INNER_VALUE}" = "10.0.0.0/8" ] || { echo "FAIL: the refused deploy left ${INNER} at ${INNER_VALUE}" >&2; exit 1; }

CDKD_TEST_UPDATE=custom run_cdkd diff "${MOVED_STACK}" --fail-on=broadening
expect_rc 0 "diff cannot know what the custom resource returns"
expect_log "whether they broaden was not checked: Returned (AWS::EC2::SecurityGroup): SecurityGroupIngress"
expect_log "cdkd deploy --require-approval=broadening"
CDKD_TEST_UPDATE=custom run_cdkd deploy "${MOVED_STACK}"
expect_rc 1 "deploy over a wider value from a custom resource"
expect_log "Returned (AWS::EC2::SecurityGroup): SecurityGroupIngress"
expect_cidr returned 10.0.0.0/8

CDKD_TEST_UPDATE=rename run_cdkd diff "${MOVED_STACK}" --fail-on=broadening
expect_rc 0 "a policy naming a replaced nested queue grants nothing new"
CDKD_TEST_UPDATE=rename run_cdkd deploy "${MOVED_STACK}"
expect_rc 0 "deploy replacing the nested queue asks nothing"
expect_no_log "requires approval"
aws iam get-role-policy --role-name "${MOVED_PREFIX}" --policy-name send \
  --query 'PolicyDocument' --output json >"${LOG}"
expect_log "${MOVED_PREFIX}-b"

CDKD_TEST_UPDATE=own,kid,rename,custom run_cdkd deploy "${MOVED_STACK}" \
  --allow-change "broadening=${MOVED_STACK}/Direct" \
  --allow-change "broadening=${MOVED_STACK}/Chained" \
  --allow-change "broadening=${MOVED_STACK}/Nested" \
  --allow-change "broadening=${MOVED_STACK}/Looped" \
  --allow-change "broadening=${MOVED_STACK}/Returned"
expect_rc 0 "pre-approved widened rules"
expect_no_log "requires approval"
expect_cidr direct 0.0.0.0/0
expect_cidr chained 0.0.0.0/0
expect_cidr nested 0.0.0.0/0
expect_cidr looped 0.0.0.0/0
expect_cidr returned 0.0.0.0/0
CDKD_TEST_UPDATE=own,kid,rename,custom node "${LOCAL_DIST}" destroy "${MOVED_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "role ${MOVED_PREFIX} still exists after destroy" \
  aws iam get-role --role-name "${MOVED_PREFIX}"
assert_gone "queue ${MOVED_PREFIX}-b still exists after destroy" \
  aws sqs get-queue-url --queue-name "${MOVED_PREFIX}-b"
LEFT="$(aws ec2 describe-security-groups --region "${REGION}" \
  --filters "Name=group-name,Values=${MOVED_PREFIX}-*" --query 'length(SecurityGroups)' --output text)"
[ "${LEFT}" = "0" ] || { echo "FAIL: ${LEFT} security group(s) survived destroy" >&2; exit 1; }

echo "==> Phase 6: destroy"
CDKD_TEST_UPDATE=broaden,queue,queue2 node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "role ${ROLE} still exists after destroy" \
  aws iam get-role --role-name "${ROLE}"
assert_gone "queue ${QUEUE_B} still exists after destroy" \
  aws sqs get-queue-url --queue-name "${QUEUE_B}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — diff --fail-on=broadening and deploy --require-approval=broadening"
