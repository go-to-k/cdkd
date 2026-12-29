#!/usr/bin/env bash
# A Customer Profiles intent definition through deploy, update, destroy and export (PR #9671).
# Runs in us-west-2: us-east-1 does not register the type.
#
#   Phase 1: deploy; the definition is live and its CreatedAt is recorded.
#   Phase 2: enable a second intent in place; AWS keeps CreatedAt.
#   Phase 3: destroy; the delete compares CreatedAt and removes both resources.
#   Phase 4: deploy again, export; CloudFormation imports both under their ids.
#
# Not covered: the re-create of the definition with its domain. It needs an UpdateDomain that AWS
# refuses with an error the re-create fallback accepts, which a template cannot force.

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

STACK="CdkdCustomerProfilesIntentDefinitionExample"
CFN_STACK="cdkd-integ-intent-definition-exported"
DOMAIN="cdkd-integ-intent-definition"
TYPE="AWS::CustomerProfiles::IntentDefinition"
REGION="us-west-2"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

fail() { echo "FAIL: $*" >&2; exit 1; }

definition() { # usage: definition <jq filter>
  local body
  body=$(aws cloudcontrol get-resource --type-name "${TYPE}" --identifier "${DOMAIN}|DEFAULT" \
    --region "${REGION}" --query ResourceDescription.Properties --output text) || return 1
  jq -r "$1" <<<"${body}"
}

recorded_created_at() {
  local body
  body=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  jq -r '.resources.IntentDefinition.attributes.CreatedAt // empty' <<<"${body}"
}

assert_all_gone() {
  assert_gone "intent definition of ${DOMAIN} survived $1" \
    aws cloudcontrol get-resource --type-name "${TYPE}" --identifier "${DOMAIN}|DEFAULT" --region "${REGION}"
  assert_gone "domain ${DOMAIN} survived $1" \
    aws customer-profiles get-domain --domain-name "${DOMAIN}" --region "${REGION}"
  assert_gone "state file ${STATE_KEY} still exists after $1" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  aws cloudformation delete-stack --stack-name "${CFN_STACK}" --region "${REGION}" >/dev/null 2>&1
  aws cloudformation wait stack-delete-complete --stack-name "${CFN_STACK}" --region "${REGION}" >/dev/null 2>&1
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # Deleting the domain deletes its intent definition.
  aws customer-profiles delete-domain --domain-name "${DOMAIN}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    for f in state.json lock.json rollback-journal.json; do
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/${f}" >/dev/null 2>&1
    done
  fi
  set -eu
}
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
command -v jq >/dev/null || fail "jq required"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Phase 1: deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
C1=$(definition .CreatedAt)
[ -n "${C1}" ] && [ "${C1}" != "null" ] || fail "phase 1: the intent definition reads no CreatedAt"
R1=$(recorded_created_at)
[ "${R1}" = "${C1}" ] || fail "phase 1: state records CreatedAt '${R1}', AWS holds '${C1}'"
N1=$(definition '.Intents | length')
[ "${N1}" = "1" ] || fail "phase 1: ${N1} intents, expected 1"
echo "    OK: live, CreatedAt ${C1} recorded"

echo "==> Phase 2: enable a second intent in place"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
N2=$(definition '.Intents | length')
[ "${N2}" = "2" ] || fail "phase 2: ${N2} intents, expected 2"
C2=$(definition .CreatedAt)
[ "${C2}" = "${C1}" ] || fail "phase 2: CreatedAt moved ${C1} -> ${C2}; the definition was replaced, or AWS moves it on an update"
R2=$(recorded_created_at)
[ "${R2}" = "${C1}" ] || fail "phase 2: state records CreatedAt '${R2}', expected '${C1}'"
echo "    OK: two intents, same definition"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_all_gone "phase 3"
echo "    OK: destroyed clean"

echo "==> Phase 4: deploy again and export"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
C4=$(definition .CreatedAt)
[ "${C4}" != "${C1}" ] || fail "phase 4: a definition created again kept CreatedAt ${C1}, so it tells no two apart"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" export "${STACK}" --cfn-stack-name "${CFN_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATUS=$(aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}" \
  --query 'Stacks[0].StackStatus' --output text)
case "${STATUS}" in
  IMPORT_COMPLETE | UPDATE_COMPLETE) ;;
  *) fail "phase 4: the exported stack is ${STATUS}" ;;
esac
CFN_ID=$(aws cloudformation describe-stack-resource --stack-name "${CFN_STACK}" --region "${REGION}" \
  --logical-resource-id IntentDefinition --query StackResourceDetail.PhysicalResourceId --output text)
[ "${CFN_ID}" = "${DOMAIN}|DEFAULT" ] || fail "phase 4: CloudFormation holds the intent definition as '${CFN_ID}'"
C5=$(definition .CreatedAt)
[ "${C5}" = "${C4}" ] || fail "phase 4: the export re-created the intent definition (${C4} -> ${C5})"
aws cloudformation delete-stack --stack-name "${CFN_STACK}" --region "${REGION}"
aws cloudformation wait stack-delete-complete --stack-name "${CFN_STACK}" --region "${REGION}"
assert_all_gone "phase 4"
echo "    OK: CloudFormation imported it as ${CFN_ID}"

echo "[verify] PASS — customer-profiles-intent-definition"
