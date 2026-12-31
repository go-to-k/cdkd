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
STACK="CdkdNetworkFirewallRuleGroupDropExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="cdkd-nfwdrop-${CDKD_TEST_RUN_ID}"
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"
JOURNAL_KEY="${STATE_PREFIX}rollback-journal.json"
echo "==> Run ${NAME}"

state() { # logical id
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce --arg id "$1" '.resources[$id]'
}
assert_no_state() {
  local key
  for key in "${STATE_KEY}" "${LOCK_KEY}" "${JOURNAL_KEY}"; do
    assert_gone "${key} exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  done
}
STARTED=false
cleanup() {
  (
    set +eu
    if [ "${STARTED}" = true ]; then
      case "${CDKD_TEST_RUN_ID}" in
        ????????????????) ;;
        *) echo "WARN: teardown sweep refused for '${CDKD_TEST_RUN_ID}'" >&2; return 1 ;;
      esac
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
      aws network-firewall delete-firewall-policy --firewall-policy-name "${NAME}" --region "${REGION}" >/dev/null 2>&1
      local id
      for id in One Two Three; do
        # AWS counts the deleted policy as a user for some seconds.
        local try out
        for try in 1 2 3 4 5 6 7; do
          out="$(aws network-firewall delete-rule-group --type STATEFUL --rule-group-name "${NAME}-${id}" --region "${REGION}" 2>&1)" && break
          grep -q ResourceNotFoundException <<<"${out}" && break
          [ "${try}" -lt 7 ] || echo "WARN: the rule group ${NAME}-${id} may still exist: ${out}" >&2
          sleep 5
        done
      done
      # The current state stays for `cdkd state destroy`.
      s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX}" noncurrent || true
    fi
  )
}
# EXIT owns teardown, even on interruption; the signal handler only reports it.
interrupted() { echo "Interrupted, cleaning up ${NAME}" >&2; }
trap cleanup EXIT
trap '(exit 130); interrupted; exit 130' INT
trap '(exit 143); interrupted; exit 143' TERM
assert_no_state
[ -d node_modules ] || npm install
STARTED=true

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes "$@"
}
group_exists() { # logical id
  aws network-firewall describe-rule-group --type STATEFUL --rule-group-name "${NAME}-$1" --region "${REGION}" >/dev/null
}
assert_group_gone() { # logical id
  assert_gone "rule group $1 still exists" aws network-firewall describe-rule-group --type STATEFUL \
    --rule-group-name "${NAME}-$1" --region "${REGION}"
}
policy_references() { # the policy's rule groups by logical id, sorted
  aws network-firewall describe-firewall-policy --firewall-policy-name "${NAME}" --region "${REGION}" --output json |
    jq -er '[.FirewallPolicy.StatefulRuleGroupReferences[].ResourceArn | split("-") | last] | sort | join(" ")'
}
assert_references() { # logical ids, sorted
  local held
  held="$(policy_references)" || fail "cannot read the policy"
  [ "${held}" = "$1" ] || fail "the policy names ${held}, expected $1"
}
SENT_AGAIN=0
note_sent_again() { # logical id, output
  if grep -qF "$1 (AWS::NetworkFirewall::RuleGroup): AWS refused the delete just after this run" <<<"$2"; then
    SENT_AGAIN=$((SENT_AGAIN + 1))
    return 0
  fi
  # AWS's handler sometimes waits for the release itself, for minutes: then one delete ends well.
  [ "$(grep -cF "DELETE $1: SUCCESS" <<<"$2")" = 1 ] || fail "the delete of $1 neither was sent again nor succeeded: $2"
  echo "    AWS waited itself: $(grep -F "DELETE $1: SUCCESS" <<<"$2")"
}

unset CDKD_TEST_UPDATE
echo "==> A policy with two rule groups"
deploy
assert_references "One Two"
group_exists Two || fail "rule group Two is missing"

echo "==> Drop one rule group and its reference in one deploy"
out="$(CDKD_TEST_UPDATE=dropped deploy --verbose 2>&1)" || fail "the deploy failed: ${out}"
note_sent_again Two "${out}"
assert_group_gone Two
assert_references "One"
state Two >/dev/null && fail "the state still records Two"

echo "==> A later failure rolls back an added rule group and its reference"
if out="$(CDKD_TEST_UPDATE=later-fails deploy --verbose 2>&1)"; then fail "the refused parameter deployed"; fi
grep -qF 'Failed to create resource Refused' <<<"${out}" || fail "the parameter was not what failed: ${out}"
note_sent_again Three "${out}"
[ "${SENT_AGAIN}" -gt 0 ] || echo "WARN: AWS refused neither delete, so this run did not reach the re-send" >&2
assert_group_gone Three
assert_references "One"
state Three >/dev/null && fail "the state still records Three"

echo "==> Destroy and verify cleanup"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force
assert_group_gone One
assert_gone "the policy still exists" aws network-firewall describe-firewall-policy --firewall-policy-name "${NAME}" --region "${REGION}"
assert_no_state
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "network-firewall-rule-group-drop state teardown"
echo "[verify] PASS — a rule group dropped with its reference, one rolled back, and clean destroy"
