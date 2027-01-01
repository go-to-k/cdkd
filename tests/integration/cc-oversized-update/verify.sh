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

STACK="CdkdCcOversizedUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
TOKEN_ID="TokenCB33349F"
# Set once this run created the secret, so cleanup never deletes another one.
LONG_SECRET_ARN=""
STATE_PREFIX="cdkd/${STACK}/${REGION}/"
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh
LOG="$(mktemp -t cc-oversized.XXXXXX)"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install

# Before the trap: a cleanup must not destroy a stack another run left.
assert_gone "state exists at ${STATE_KEY} before the run, check it first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --region "${REGION}" --yes >/dev/null 2>&1 \
    || echo "WARN: state destroy of ${STACK} failed in the cleanup; check ${REGION} for leftovers" >&2
  [ -z "${LONG_SECRET_ARN}" ] || aws secretsmanager delete-secret --secret-id "${LONG_SECRET_ARN}" --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent
  rm -f "${LOG}"
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

physical_id() { # usage: physical_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg id "$1" '.resources[$id].physicalId // ""'
}
fail_with_log() {
  echo "FAIL: $1" >&2
  tail -60 "${LOG}" >&2
  exit 1
}
run_deploy() { # usage: run_deploy <phase> [deploy flags...]; sets RC
  local phase="$1"
  shift
  set +e
  CDKD_TEST_PHASE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose "$@" > "${LOG}" 2>&1
  RC=$?
  set -e
}

assert_version() { # usage: assert_version <what> <version> <first address, last group>
  local what="$1" v="$2" first="$3" held
  held="$(aws wafv2 get-ip-set --scope REGIONAL --name "${IPS%%|*}" --id "$(cut -d'|' -f2 <<<"${IPS}")" --region "${REGION}" --output json \
    | jq -r '"\(.IPSet.Description) \(.IPSet.Addresses | length) \(.IPSet.Addresses | sort | first | split(":") | last)"')" || return 1
  [ "${held}" = "list ${v} 7000 ${first}/128" ] || fail_with_log "${what}: the IP set holds '${held}'"
  held="$(aws cloudwatch get-dashboard --dashboard-name "${BOARD}" --region "${REGION}" --output json \
    | jq -r '.DashboardBody | fromjson | "\(.widgets | length) \(.widgets[399].properties.markdown | split(" ")[1])"')" || return 1
  [ "${held}" = "400 v${v}" ] || fail_with_log "${what}: the dashboard holds '${held}'"
  held="$(aws network-firewall describe-rule-group --rule-group-arn "${RULES}" --region "${REGION}" --output json \
    | jq -r '"\(.RuleGroupResponse.Description) \(.RuleGroupResponse.Tags[] | select(.Key == "Version").Value) \(.RuleGroup.RulesSource.RulesString | split("\n") | length) \(.RuleGroup.RulesSource.RulesString | capture("msg:\"(?<v>v[0-9]+) rule 2799 ").v)"')" || return 1
  [ "${held}" = "rules ${v} v${v} 2800 v${v}" ] || fail_with_log "${what}: the rule group holds '${held}'"
}
assert_tokens() { # usage: assert_tokens <what> <version>
  local what="$1" v="$2" held
  held="$(aws cloudwatch get-dashboard --dashboard-name "${TOKENS}" --region "${REGION}" --output json \
    | jq -r --arg token "${TOKEN}" '.DashboardBody | fromjson | "\(.widgets | length) \(.widgets[59].properties.markdown | split(" ")[1]) \(.widgets[1].properties.markdown | contains($token))"')" || return 1
  [ "${held}" = "60 v${v} true" ] || fail_with_log "${what}: the dashboard with the secret holds '${held}'"
  held="$(aws cloudwatch get-dashboard --dashboard-name "${LONG_BOARD}" --region "${REGION}" --output json \
    | jq -r --arg mark "${LONG_MARK}" '.DashboardBody | fromjson | .widgets[0].properties.markdown | "\(split("\n")[0]) \(length > 40000) \(contains($mark))"')" || return 1
  [ "${held}" = "# v${v} true true" ] || fail_with_log "${what}: the dashboard with the long secret is wrong"
}
# usage: assert_no_token <what>
assert_no_token() {
  if grep -qF "${TOKEN}" "${LOG}"; then echo "FAIL: $1: the output holds the secret" >&2; exit 1; fi
  local state
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")" || return 1
  if grep -qF "${TOKEN}" <<<"${state}"; then echo "FAIL: $1: state holds the secret" >&2; exit 1; fi
  if grep -qF "${LONG_MARK}" "${LOG}" || grep -qF "${LONG_MARK}" <<<"${state}"; then
    echo "FAIL: $1: the output or state holds the long secret" >&2
    exit 1
  fi
}
assert_no_drift() { # usage: assert_no_drift <what>
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" > "${LOG}" 2>&1 \
    || fail_with_log "$1: cdkd drift reports a difference"
  grep -qF '0 unsupported' "${LOG}" || fail_with_log "$1: cdkd drift did not compare every resource"
  assert_no_token "$1 drift"
}
BY_SERVICE="through the service's own API, because Cloud Control does not take an update that long"

echo "==> Step 1: create"
LONG_MARK="mark$(openssl rand -hex 12)"
LONG_SECRET_ARN="$(aws secretsmanager create-secret --name "${STACK}-long" --region "${REGION}" \
  --secret-string "$(openssl rand -hex 20000)${LONG_MARK}" --query ARN --output text)"
run_deploy base
[ "${RC}" -eq 0 ] || fail_with_log "the base deploy exited ${RC}"
IPS="$(physical_id Ips)"
BOARD="$(physical_id Board)"
RULES="$(physical_id Rules)"
TOKENS="$(physical_id Tokens)"
LONG_BOARD="$(physical_id LongSecret)"
TOKEN="$(aws secretsmanager get-secret-value --secret-id "$(physical_id "${TOKEN_ID}")" --region "${REGION}" --query SecretString --output text)"
[ "${#TOKEN}" -eq 32 ] || fail_with_log "could not read the secret"
assert_tokens "step 1" 1
assert_no_token "step 1"
assert_version "step 1" 1 1000

echo "==> Step 2: change a few entries and every rule"
run_deploy edit
[ "${RC}" -eq 0 ] || fail_with_log "the update exited ${RC}"
for sent in 'Board: sent DashboardBody' 'Rules: sent RuleGroup'; do
  grep -qF "${sent} ${BY_SERVICE}" "${LOG}" || fail_with_log "no '${sent}' by the service: this step proves nothing"
done
# Five entries of this list changed, so Cloud Control takes them.
if grep -qF "Ips: sent Addresses" "${LOG}"; then fail_with_log "the whole list went to WAF"; fi
assert_version "step 2" 2 1005
assert_tokens "step 2" 2
assert_no_token "step 2"
assert_no_drift "step 2"

echo "==> Step 3: a deploy that changes everything fails and is rolled back"
run_deploy fail
[ "${RC}" -ne 0 ] || fail_with_log "the deploy with the refused queue succeeded"
grep -qF 'Failed to create Refused' "${LOG}" || fail_with_log "the deploy did not fail on the refused queue"
if grep -qF 'Rollback failed for' "${LOG}"; then fail_with_log "a rollback failed"; fi
for sent in 'Board: sent DashboardBody' 'Rules: sent RuleGroup' 'Ips: sent Addresses'; do
  [ "$(grep -cF "${sent} ${BY_SERVICE}" "${LOG}")" -ge 2 ] || fail_with_log "'${sent}' by the service is not there for the update and its rollback"
done
assert_version "step 3" 2 1005
assert_tokens "step 3" 2
assert_no_token "step 3"
assert_no_drift "step 3"

echo "==> Step 4: dashboards changed by hand are reverted"
for name in "${BOARD}" "${TOKENS}"; do
  aws cloudwatch put-dashboard --dashboard-name "${name}" --dashboard-body '{"widgets":[]}' --region "${REGION}" >/dev/null
done
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" > "${LOG}" 2>&1 \
  || fail_with_log "the revert failed"
assert_version "step 4" 2 1005
assert_tokens "step 4" 2
assert_no_token "step 4"
assert_no_drift "step 4"

echo "==> Step 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force --verbose > "${LOG}" 2>&1 \
  || fail_with_log "destroy failed"
if grep -qF "${TOKEN}" "${LOG}"; then echo "FAIL: the destroy output holds the secret" >&2; exit 1; fi
assert_gone "the IP set still exists after destroy" \
  aws wafv2 get-ip-set --scope REGIONAL --name "${IPS%%|*}" --id "$(cut -d'|' -f2 <<<"${IPS}")" --region "${REGION}"
for name in "${BOARD}" "${TOKENS}" "${LONG_BOARD}"; do
  assert_gone "dashboard ${name} still exists after destroy" aws cloudwatch get-dashboard --dashboard-name "${name}" --region "${REGION}"
done
assert_gone "the rule group still exists after destroy" aws network-firewall describe-rule-group --rule-group-arn "${RULES}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${LOG}"
aws secretsmanager delete-secret --secret-id "${LONG_SECRET_ARN}" --force-delete-without-recovery --region "${REGION}" >/dev/null
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "stack state teardown"

echo "[verify] PASS - updates longer than Cloud Control takes, and a long text beside a secret: deployed, rolled back and reverted (#9970, #9973)"
