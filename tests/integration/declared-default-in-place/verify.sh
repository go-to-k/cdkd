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

STACK="CdkdDeclaredDefaultInPlaceExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match the names in lib/.
NAME="cdkd-integ-declared-default"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
KEPT="NamedRule DroppedRule ArnRule BusRule Api Schedule Profile AclEntry Policy"

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' first" >&2; exit 1
fi

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1 \
    || echo "WARN: state destroy of ${STACK} failed; the sweep below covers fixed names only" >&2
  aws events delete-rule --name "${NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  local rule
  for rule in $(aws events list-rules --event-bus-name "${NAME}" --region "${REGION}" \
    --query 'Rules[].Name' --output text 2>/dev/null); do
    aws events delete-rule --name "${rule}" --event-bus-name "${NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws events delete-event-bus --name "${NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cdkd() { # usage: cdkd <command> [args...]
  local command="$1"
  shift
  node "${LOCAL_DIST}" "${command}" "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@"
}
physical_id() { # usage: physical_id <logical id>
  local json
  json="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")" || return 1
  node -e 'const id = JSON.parse(process.argv[1]).resources?.[process.argv[2]]?.physicalId;
    if (typeof id !== "string") { console.error("no record of " + process.argv[2]); process.exit(1); }
    console.log(id);' "${json}" "$1"
}
all_ids() {
  local id value
  for id in ${KEPT}; do
    value="$(physical_id "${id}")" || return 1
    printf '%s=%s\n' "${id}" "${value}"
  done
}
# A re-created API would have another id, a re-created schedule another creation date.
live_facts() {
  local api schedule named dropped busrule acl entries
  api="$(aws appsync get-graphql-api --api-id "${API_ID}" --region "${REGION}" \
    --query 'graphqlApi.[visibility,apiType]' --output text)" || return 1
  schedule="$(aws scheduler get-schedule --name "${SCHEDULE}" --region "${REGION}" \
    --query '[GroupName,CreationDate]' --output text)" || return 1
  named="$(aws events describe-rule --name "${NAME}" --region "${REGION}" --query Arn --output text)" || return 1
  dropped="$(aws events describe-rule --name "${DROPPED_RULE}" --region "${REGION}" --query Arn --output text)" || return 1
  busrule="$(aws events describe-rule --name "${BUS_RULE}" --event-bus-name "${NAME}" --region "${REGION}" \
    --query Arn --output text)" || return 1
  acl="$(physical_id Acl)" || return 1
  entries="$(aws ec2 describe-network-acls --network-acl-ids "${acl}" --region "${REGION}" \
    --query 'NetworkAcls[0].Entries[?RuleNumber==`100`].[Egress,CidrBlock,RuleAction]' --output text)" || return 1
  printf '%s\n' "${api}" "${schedule}" "${named}" "${dropped}" "${busrule}" "${entries}"
}
check_kept() { # usage: check_kept <phase label>
  local ids facts
  ids="$(all_ids)" || { echo "FAIL: $1: could not read the records" >&2; exit 1; }
  if [ "${ids}" != "${FIRST_IDS}" ]; then
    echo "FAIL: $1: a physical id moved" >&2
    diff <(printf '%s\n' "${FIRST_IDS}") <(printf '%s\n' "${ids}") >&2 || true
    exit 1
  fi
  facts="$(live_facts)" || { echo "FAIL: $1: a live resource could not be read" >&2; exit 1; }
  if [ "${facts}" != "${FIRST_FACTS}" ]; then
    echo "FAIL: $1: a live resource changed" >&2
    diff <(printf '%s\n' "${FIRST_FACTS}") <(printf '%s\n' "${facts}") >&2 || true
    exit 1
  fi
}
check_diff_in_place() { # usage: check_diff_in_place <phase label>
  local rc=0 out
  # --fail-on exits 1 for a replacement, a deletion or a refused change.
  out="$(cdkd diff --fail-on=destructive 2>&1)" || rc=$?
  if [ "${rc}" -ne 0 ] || grep -qE 'requires replacement|will be replaced|cannot be changed this way' <<<"${out}"; then
    echo "FAIL: $1: diff announces a replacement (exit ${rc})" >&2; printf '%s\n' "${out}" >&2; exit 1
  fi
  if ! grep -qF 'EventBusName' <<<"${out}"; then
    echo "FAIL: $1: diff does not show the change under test" >&2; printf '%s\n' "${out}" >&2; exit 1
  fi
}

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy with the defaults left out"
cdkd deploy --yes
API_ID="$(physical_id Api)"
SCHEDULE="$(physical_id Schedule)"
RULE_ARN="$(physical_id DroppedRule)"
DROPPED_RULE="${RULE_ARN##*/}"
RULE_ARN="$(physical_id BusRule)"
BUS_RULE="${RULE_ARN##*/}"
POLICY_ARN="$(physical_id Policy)"
FIRST_IDS="$(all_ids)"
FIRST_FACTS="$(live_facts)"

echo "==> Phase 2: the template names the defaults: in place"
export CDKD_TEST_DECLARE=true
check_diff_in_place "Phase 2"
cdkd deploy --yes
check_kept "Phase 2"
cdkd diff --fail >/dev/null || { echo "FAIL: Phase 2: a second diff is not clean" >&2; exit 1; }
cdkd drift >/dev/null || { echo "FAIL: Phase 2: drift after the deploy" >&2; exit 1; }

echo "==> Phase 3: the template stops naming them: in place"
unset CDKD_TEST_DECLARE
check_diff_in_place "Phase 3"
cdkd deploy --yes
check_kept "Phase 3"
cdkd diff --fail >/dev/null || { echo "FAIL: Phase 3: a second diff is not clean" >&2; exit 1; }
cdkd drift >/dev/null || { echo "FAIL: Phase 3: drift after the deploy" >&2; exit 1; }

echo "==> Phase 4: the same on the Cloud Control route"
cdkd deploy --yes --recreate-via-cc-api Policy
CC_POLICY="$(physical_id Policy)"
CDKD_TEST_DECLARE=true cdkd deploy --yes --pin-cc-api Policy
cdkd deploy --yes --pin-cc-api Policy
if [ "$(physical_id Policy)" != "${CC_POLICY}" ]; then
  echo "FAIL: Phase 4: the policy on Cloud Control was replaced" >&2; exit 1
fi
aws iam get-policy --policy-arn "${CC_POLICY}" >/dev/null || { echo "FAIL: Phase 4: the policy is gone" >&2; exit 1; }

echo "==> Phase 5: destroy"
cdkd destroy --force
assert_gone "rule ${NAME} still exists" aws events describe-rule --name "${NAME}" --region "${REGION}"
assert_gone "rule ${DROPPED_RULE} still exists" aws events describe-rule --name "${DROPPED_RULE}" --region "${REGION}"
assert_gone "event bus ${NAME} still exists" aws events describe-event-bus --name "${NAME}" --region "${REGION}"
assert_gone "API ${API_ID} still exists" aws appsync get-graphql-api --api-id "${API_ID}" --region "${REGION}"
assert_gone "schedule ${SCHEDULE} still exists" aws scheduler get-schedule --name "${SCHEDULE}" --region "${REGION}"
assert_gone "policy still exists" aws iam get-policy --policy-arn "${POLICY_ARN}"
assert_gone "Cloud Control policy still exists" aws iam get-policy --policy-arn "${CC_POLICY}"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "==> PASS"
