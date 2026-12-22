#!/usr/bin/env bash
# go-to-k/cdkd#8917: removing After from an SES receipt rule moves it to the head of its rule set.
# The rule set is never activated.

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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdSesReceiptRuleHeadExample"
RULE_SET="cdkd-ses-receipt-rule-head"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Deletes the rules in the set too; SES refuses it for an active set.
  aws ses delete-receipt-rule-set --rule-set-name "${RULE_SET}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Pre-run cleanup"
cleanup

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
cdkd() { # usage: cdkd <phase> <command> [args...]
  local phase="$1"
  shift
  CDKD_TEST_PHASE="${phase}" node "${LOCAL_DIST}" "$1" "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" "${@:2}"
}
live_set() { aws ses describe-receipt-rule-set --rule-set-name "${RULE_SET}" --region "${REGION}" --output json </dev/null; }
expect() { # usage: expect <what> <actual> <expected>
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
}
label_names() { # the rules' logical name prefixes against the generated live names; run while all three exist
  local state
  state="$(state_json)"
  for label in First Second Third; do
    jq -r --arg label "${label}" '
      [.resources | to_entries[]
        | select(.value.resourceType == "AWS::SES::ReceiptRule")
        | select(.key | startswith("Set" + $label))
        | .value.physicalId | split("|")[0]] | if length == 1 then .[0] else error("no single rule " + $label) end
    ' <<<"${state}"
  done
}
expect_order() { # usage: expect_order <when> <label> [label...]
  local when="$1" live
  shift
  live="$(live_set | jq -r --arg first "${FIRST}" --arg second "${SECOND}" --arg third "${THIRD}" '
    [.Rules[].Name | if . == $first then "First" elif . == $second then "Second"
      elif . == $third then "Third" else "unknown:" + . end] | join(" ")')"
  expect "the live rule order ${when}" "${live}" "$*"
  echo "    order ${when}: ${live}"
}
third_scan() { live_set | jq -r --arg name "${THIRD}" '.Rules[] | select(.Name == $name) | .ScanEnabled'; }
third_after() { # the recorded After label of Third, `none` when the record holds none
  state_json | jq -r --arg second "${SECOND}" '
    [.resources | to_entries[] | select(.key | startswith("SetThird")) | .value.properties.After // "none"]
    | if .[0] == $second then "Second" else .[0] end'
}
expect_drift_rc() { # usage: expect_drift_rc <rc> <phase> <when>
  local rc=0
  cdkd "$2" drift || rc=$?
  [ "${rc}" = "$1" ] || { echo "FAIL: cdkd drift exited ${rc} $3, expected $1" >&2; exit 1; }
}
failing_deploy() { # usage: failing_deploy <phase>
  local rc=0 out
  out="$(CDKD_TEST_FAIL=true cdkd "$1" deploy --yes 2>&1)" || rc=$?
  printf '%s\n' "${out}"
  [ "${rc}" != 0 ] || { echo "FAIL: the deploy with the invalid queue succeeded" >&2; exit 1; }
  grep -q 'FailingQueue' <<<"${out}" || { echo "FAIL: the deploy failed for another reason than the invalid queue" >&2; exit 1; }
  grep -q 'Rollback: Restoring SetThird' <<<"${out}" ||
    { echo "FAIL: the rollback did not restore Third: its update was not part of the failed deploy" >&2; exit 1; }
}

echo "==> Phase 1: deploy three chained rules"
cdkd initial deploy --yes
NAMES="$(label_names)"
FIRST="$(sed -n 1p <<<"${NAMES}")"
SECOND="$(sed -n 2p <<<"${NAMES}")"
THIRD="$(sed -n 3p <<<"${NAMES}")"
[ -n "${FIRST}" ] && [ -n "${SECOND}" ] && [ -n "${THIRD}" ] || { echo "FAIL: could not read the rule names" >&2; exit 1; }
expect_order "after the deploy" First Second Third
expect_drift_rc 0 initial "after the deploy"

echo "==> Phase 2: remove only After from Third (the rule before it stays)"
DIFF_OUT="$(cdkd detach diff 2>&1)" || true
if grep -qE 'refuses this removal|Refusing to deploy' <<<"${DIFF_OUT}"; then
  printf '%s\n' "${DIFF_OUT}" >&2
  echo "FAIL: cdkd diff still blocks on the After removal" >&2
  exit 1
fi
grep -q 'After' <<<"${DIFF_OUT}" || { printf '%s\n' "${DIFF_OUT}" >&2; echo "FAIL: cdkd diff does not show After" >&2; exit 1; }
cdkd detach deploy --yes
expect_order "after removing After" Third First Second
expect "the recorded After of Third" "$(third_after)" none
expect_drift_rc 0 detach "after removing After"

echo "==> Phase 3: declare After again"
cdkd initial deploy --yes
expect_order "after declaring After again" First Second Third
expect_drift_rc 0 initial "after declaring After again"

echo "==> Phase 4: remove After and change the rule in one update"
cdkd detach-change deploy --yes
expect_order "after removing After with a rule change" Third First Second
expect "ScanEnabled of Third" "$(third_scan)" true
expect_drift_rc 0 detach-change "after removing After with a rule change"

echo "==> Phase 5: a failed deploy that added After rolls the rule back to the head"
failing_deploy initial
expect_order "after rolling back an added After" Third First Second
expect "ScanEnabled of Third after the rollback" "$(third_scan)" true
expect "the recorded After of Third after the rollback" "$(third_after)" none
expect_drift_rc 0 detach-change "after rolling back an added After"

echo "==> Phase 6: a failed deploy that removed After rolls the rule back behind its neighbour"
cdkd initial deploy --yes
expect_order "before the failed removal" First Second Third
failing_deploy detach
expect_order "after rolling back a removed After" First Second Third
expect "the recorded After of Third after the rollback" "$(third_after)" Second
expect_drift_rc 0 initial "after rolling back a removed After"

echo "==> Phase 7: drift --revert keeps the position of a rule that declares After"
aws ses update-receipt-rule --rule-set-name "${RULE_SET}" --region "${REGION}" \
  --rule "Name=${THIRD},Enabled=false,ScanEnabled=true,TlsPolicy=Optional" </dev/null
expect "ScanEnabled set out of band" "$(third_scan)" true
expect_drift_rc 1 initial "after the out-of-band change"
cdkd initial drift --revert --yes
expect "ScanEnabled after the revert" "$(third_scan)" false
expect_order "after drift --revert" First Second Third

echo "==> Phase 8: remove the first rule, so Second loses After"
cdkd drop-first deploy --yes
expect_order "after removing the first rule" Second Third
assert_gone "rule First still exists after its removal" \
  aws ses describe-receipt-rule --rule-set-name "${RULE_SET}" --rule-name "${FIRST}" --region "${REGION}"
expect_drift_rc 0 drop-first "after removing the first rule"

echo "==> Phase 9: destroy"
cdkd drop-first destroy --force
assert_gone "rule set ${RULE_SET} still exists after destroy" \
  aws ses describe-receipt-rule-set --rule-set-name "${RULE_SET}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — receipt rules moved to the head, back behind their neighbour, and rolled back both ways"
