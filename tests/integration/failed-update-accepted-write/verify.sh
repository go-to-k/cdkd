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
. ../s3-versions.sh

STACK=CdkdFailedUpdateAcceptedWrite
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_PREFIX="cdkd/${STACK}/${REGION}"

export CDKD_TEST_SECRET="cdkd-accepted-write-$(date +%s)-$$"
OLD_TEXT="cdkd-hidden-text-old"
NEW_TEXT="cdkd-hidden-text-new"
OLD_TAG="cdkd-hidden-tag-old"
# Too long for a tag value.
NEW_TAG="cdkd-hidden-tag-new-$(printf 'x%.0s' {1..300})"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    # The record stays when that destroy failed: it is the only list of what is left.
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_PREFIX}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}/" noncurrent
  fi
  aws s3 rb "s3://cdkd-9329-$(aws sts get-caller-identity --query Account --output text)-${REGION}" --force >/dev/null 2>&1
  aws secretsmanager delete-secret --region "${REGION}" --secret-id "${CDKD_TEST_SECRET}" --force-delete-without-recovery >/dev/null 2>&1
  [ -n "${LOG:-}" ] && rm -f "${LOG}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
LOG="$(mktemp -t cdkd-accepted-write.XXXXXX)"

deploy() { # usage: deploy <mode> [args...]
  local mode="$1"
  shift
  CDKD_TEST_MODE="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

deploy_failing() { # usage: deploy_failing <mode> [args...]
  local rc=0 needle='Failed to update IAM role Role: NoSuchEntity'
  [ "$1" = rules ] && needle='Failed to update SecurityGroup Group: InvalidParameterValue'
  [ "$1" = masked ] && needle='Failed to update IAM role Masked:'
  [ "$1" = refused ] && needle='InvalidRouteTableId.NotFound|Failed to update Kinesis'
  [ "$1" = handler ] && needle='cdkd-9329 handler v2 always fails'
  deploy "$@" >"${LOG}" 2>&1 || rc=$?
  cat "${LOG}"
  if [ "${rc}" = "0" ] || ! grep -qE "${needle}" "${LOG}"; then
    echo "FAIL: the update did not fail on '${needle}' (rc=${rc}); the arm was not exercised" >&2
    exit 1
  fi
}

expect_policies() { # usage: expect_policies <when> <AWS managed policy>...
  local when="$1" have want inline
  shift
  want="$(printf '%s\n' "$@" SIBLING | LC_ALL=C sort | tr '\n' ' ')"
  have="$(aws iam list-attached-role-policies --role-name "${ROLE}" --query 'AttachedPolicies[].PolicyArn' --output text |
    tr '\t' '\n' | sed -e 's#^arn:aws:iam::aws:policy/##' -e 's#^arn:.*#SIBLING#' | LC_ALL=C sort | tr '\n' ' ')" || return 1
  inline="$(aws iam list-role-policies --role-name "${ROLE}" --query 'PolicyNames' --output text)" || return 1
  if [ "${have}" != "${want}" ] || [ "${inline}" != "SiblingInline" ]; then
    echo "FAIL: ${when}, the role has [${have}] and inline [${inline}], expected [${want}] and [SiblingInline]" >&2
    exit 1
  fi
  echo "    ${when}: ${have}"
}

expect_ports() { # usage: expect_ports <when> <port>...
  local when="$1" have want
  shift
  want="$(printf '%s\n' "$@" | sort -n | tr '\n' ' ')"
  have="$(aws ec2 describe-security-groups --region "${REGION}" --group-ids "${GROUP}" \
    --query 'SecurityGroups[0].IpPermissions[].FromPort' --output text | tr '\t' '\n' | sort -n | tr '\n' ' ')" || return 1
  [ "${have}" = "${want}" ] || { echo "FAIL: ${when}, ports [${have}] are open, expected [${want}]" >&2; exit 1; }
  echo "    ${when}: ports ${have}"
}

PARAMETER="/cdkd/${STACK}/handler"
BUCKET_9329="cdkd-9329-$(aws sts get-caller-identity --query Account --output text)-${REGION}"
expect_no_bucket() { # usage: expect_no_bucket <when>
  assert_gone "$1, the bucket only the handler empties is still there" aws s3api head-bucket --bucket "${BUCKET_9329}"
}
expect_asked() { # usage: expect_asked <when> <what the handler was last asked>
  local have
  have="$(aws ssm get-parameter --region "${REGION}" --name "${PARAMETER}" --query Parameter.Value --output text)" || return 1
  [ "${have}" = "$2" ] || { echo "FAIL: $1, the handler was last asked [${have}], expected [$2]" >&2; exit 1; }
  echo "    $1: ${have}"
}

encoded() { printf '%s' "$1" | base64 | tr -d '\n'; }
expect_masked() { # usage: expect_masked <when> <text>
  local have want
  want="$(encoded "$2") $(encoded "${OLD_TAG}")"
  have="$(aws iam get-role --role-name "${MASKED}" --query 'Role.[Description,Tags[?Key==`cdkd-9209`]|[0].Value]' --output text | tr '\t\n' '  ')" || return 1
  [ "${have% }" = "${want}" ] || { echo "FAIL: $1, the second role has [${have% }], expected [${want}]" >&2; exit 1; }
  echo "    $1: the expected description and tag"
}
expect_hidden() { # usage: expect_hidden <where> <text>
  local value
  for value in cdkd-hidden- "$(encoded cdkd-hidden-)"; do
    if grep -qF -- "${value}" <<<"$2"; then
      echo "FAIL: $1 shows a secret value" >&2
      exit 1
    fi
  done
}
expect_hidden_in_bucket() { # usage: expect_hidden_in_bucket <when> <state|rollback-journal>...
  local when="$1" name body
  shift
  for name in "$@"; do
    body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}/${name}.json" - --region "${REGION}")" || return 1
    [ -n "${body}" ] || { echo "FAIL: ${when}, ${name}.json is empty" >&2; exit 1; }
    expect_hidden "${when}, ${name}.json" "${body}"
  done
}

aws secretsmanager create-secret --region "${REGION}" --name "${CDKD_TEST_SECRET}" --secret-string \
  "{\"oldText\":\"${OLD_TEXT}\",\"newText\":\"${NEW_TEXT}\",\"oldTag\":\"${OLD_TAG}\",\"newTag\":\"${NEW_TAG}\"}" >/dev/null

echo "==> Phase 1: base deploy"
deploy base
ROLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}/state.json" - --region "${REGION}" | jq -r '.resources.Role.physicalId')"
GROUP="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}/state.json" - --region "${REGION}" | jq -r '.resources.Group.physicalId')"
MASKED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}/state.json" - --region "${REGION}" | jq -r '.resources.Masked.physicalId')"
expect_ports "after the first deploy" 443
expect_masked "after the first deploy" "${OLD_TEXT}"
expect_policies "after the first deploy" AmazonS3ReadOnlyAccess

echo "==> Phase 2: the update fails after one attach (automatic rollback)"
deploy_failing fail
expect_policies "after the automatic rollback" AmazonS3ReadOnlyAccess

echo "==> Phase 3: the same under --no-rollback, then the old template"
deploy_failing fail --no-rollback
expect_policies "after the failed deploy" AmazonS3ReadOnlyAccess AmazonSQSReadOnlyAccess
deploy base
expect_policies "after the old template" AmazonS3ReadOnlyAccess
deploy base >"${LOG}" 2>&1
grep -q 'No changes detected' "${LOG}" || { cat "${LOG}"; echo "FAIL: a second deploy of the same template still found changes" >&2; exit 1; }

echo "==> Phase 4: the same under --no-rollback, then a third template"
deploy_failing fail --no-rollback
expect_policies "after the failed deploy" AmazonS3ReadOnlyAccess AmazonSQSReadOnlyAccess
deploy third
expect_policies "after the third template" AmazonS3ReadOnlyAccess AmazonSNSReadOnlyAccess

echo "==> Phase 5: two failures in a row under --no-rollback, then the first template"
deploy_failing fail --no-rollback
deploy_failing failAgain --no-rollback
expect_policies "after both failures" AmazonS3ReadOnlyAccess AmazonSNSReadOnlyAccess AmazonSQSReadOnlyAccess
deploy base
expect_policies "after the first template again" AmazonS3ReadOnlyAccess

echo "==> Phase 6: AWS also refuses to undo the failed rule, beside a rule someone else added"
deploy_failing rules
expect_ports "after the automatic rollback" 443
deploy_failing rules --no-rollback
expect_ports "after the failed deploy" 22 443
aws ec2 authorize-security-group-ingress --region "${REGION}" --group-id "${GROUP}" --protocol tcp --port 8443 --cidr 172.16.0.0/12 >/dev/null
deploy base
expect_ports "after the old template" 443 8443

echo "==> Phase 7: a custom resource fails with the handler the same deploy changed"
expect_asked "before" "value=one old=none handler=v1"
deploy_failing handler
expect_asked "after the automatic rollback" "value=one old=two handler=v1"
expect_no_bucket "after the automatic rollback"
deploy_failing handler --no-rollback
expect_asked "after the failed deploy" "value=two old=one handler=v2"
CDKD_TEST_MODE=handler node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_asked "after rollback --revert-failed" "value=one old=two handler=v1"
expect_no_bucket "after rollback --revert-failed"
deploy_failing handler --no-rollback
deploy base
expect_asked "after the old template" "value=one old=two handler=v1"
expect_no_bucket "after the old template"

echo "==> Phase 8: a value state holds only as *** fails under --no-rollback, then the old template"
deploy_failing masked --no-rollback
expect_hidden "the failed deploy's output" "$(cat "${LOG}")"
expect_masked "after the failed deploy" "${NEW_TEXT}"
expect_hidden_in_bucket "after the failed deploy" state rollback-journal
CDKD_TEST_MODE=base node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG}" 2>&1 || { cat "${LOG}"; exit 1; }
cat "${LOG}"
expect_hidden "cdkd diff" "$(cat "${LOG}")"
grep -q 'Masked' "${LOG}" || { echo "FAIL: cdkd diff does not list the resource the next deploy sends" >&2; exit 1; }
deploy base >"${LOG}" 2>&1 || { cat "${LOG}"; exit 1; }
cat "${LOG}"
expect_hidden "the next deploy's output" "$(cat "${LOG}")"
expect_masked "after the old template" "${OLD_TEXT}"
expect_hidden_in_bucket "after the old template" state
deploy base >"${LOG}" 2>&1
grep -q 'No changes detected' "${LOG}" || { cat "${LOG}"; echo "FAIL: a second deploy of the same template still found changes" >&2; exit 1; }
expect_masked "after one more deploy" "${OLD_TEXT}"

echo "==> Phase 9: AWS takes none of an update, nor its undo: rollback --revert-failed finishes"
physical_id() { # usage: physical_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}/state.json" - | jq -er --arg id "$1" '.resources[$id].physicalId'
}
expect_untouched() { # usage: expect_untouched <when>
  local tables encryption
  tables="$(aws ec2 describe-vpc-endpoints --region "${REGION}" --vpc-endpoint-ids "${ENDPOINT}" --query 'VpcEndpoints[0].RouteTableIds' --output text)" || return 1
  encryption="$(aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM}" --query StreamDescriptionSummary.EncryptionType --output text)" || return 1
  if [ "${tables}" != "${TABLE_A}" ] || [ "${encryption}" != NONE ]; then
    echo "FAIL: $1, the endpoint is on [${tables}] (want ${TABLE_A}) and the stream's encryption is ${encryption} (want NONE)" >&2
    exit 1
  fi
  echo "    $1: route table ${tables}, encryption ${encryption}"
}
ENDPOINT="$(physical_id Endpoint)" STREAM="$(physical_id Stream)" TABLE_A="$(physical_id TableA)"
expect_untouched "before"
deploy_failing refused --no-rollback
expect_untouched "after the failed deploy"
JOURNALED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}/rollback-journal.json" - | jq -r '[.segments[-1].failedOperations[] | select(.logicalId == "Endpoint" or .logicalId == "Stream") | select(.acceptedWrite != true) | .logicalId] | sort | join(" ")')"
echo "    journaled as refused: ${JOURNALED}"
[ "${JOURNALED}" = "Endpoint Stream" ] || { echo "FAIL: premise: want both refused updates journaled" >&2; exit 1; }
UNDONE="$(node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || { echo "${UNDONE}"; echo "FAIL: rollback --revert-failed failed" >&2; exit 1; }
echo "${UNDONE}"
for id in Endpoint Stream; do
  grep -q "${id} (.*so there was nothing to undo there" <<<"${UNDONE}" || { echo "FAIL: the rollback did not say that AWS refused the undo of ${id}" >&2; exit 1; }
done
expect_untouched "after rollback --revert-failed"
assert_gone "the rollback journal is still there" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}/rollback-journal.json"
deploy base

echo "==> Phase 10: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "the role is still there after destroy" aws iam get-role --role-name "${ROLE}"
assert_gone "the second role is still there after destroy" aws iam get-role --role-name "${MASKED}"
assert_gone "the security group is still there after destroy" aws ec2 describe-security-groups --region "${REGION}" --group-ids "${GROUP}"
assert_gone "the stream is still there after destroy" aws kinesis describe-stream-summary --region "${REGION}" --stream-name "${STREAM}"
assert_gone "the custom resource's parameter is still there after destroy" aws ssm get-parameter --region "${REGION}" --name "${PARAMETER}"
assert_gone "the state is still there after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}/state.json"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}/" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}/" "failed-update-accepted-write state teardown"
echo "PASS: ${STACK}"
