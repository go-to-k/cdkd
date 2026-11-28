#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#7212.
#
# Cloud Control applies cdkd's update patch on top of its read model, and two
# types' read models hold values the template never declared:
#   - a `scaleOnSchedule` action reads back `EndTime: "null"` (a string) and
#     its computed next run as `StartTime`; every update failed with
#     "Text 'null' could not be parsed at index 0", and keeping the read-back
#     StartTime pins a changed recurrence to the OLD schedule's next run;
#   - a response headers policy reads back `{}` for each undeclared security
#     header; `drift --revert` sent them back and model validation refused.
#
# Phases:
#   1. Deploy v1 (daily 20:00, max 1; header v1). Premise: both records are
#      Cloud Control provisioned and the action's read model holds
#      `EndTime: "null"`.
#   2. `cdkd drift` exits 0.
#   3. Deploy v2 (every minute, max 2; header v2): exits 0, the live action
#      has the new recurrence and max size, and its StartTime is within the
#      next few minutes (the old read-back StartTime would be the next 20:00).
#   4. Wait for two runs: AWS advances StartTime; `cdkd drift` exits 0.
#   5. Out of band: the action's recurrence and max size, the policy's custom
#      header, and an XSS-protection header the template does not declare
#      (its read-back placeholder `{}` is what the revert's replace carries).
#   6. `cdkd drift` exits 1 naming both.
#   7. `cdkd drift --revert -y` exits 0; the live values are v2 again and the
#      XSS-protection header is gone.
#   8. `cdkd drift` exits 0.
#   9. Destroy + gone-probes.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------

cd "$(dirname "$0")"

STACK="CdkdCcScheduledActionRhpExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
DRIFT_LOG=""
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}"
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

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

echo "==> Pre-run cleanup"
cleanup

run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}
# The logical id of the record whose constructPath is <path>.
logical_id_at() { # usage: logical_id_at <constructPath>
  jq -r --arg p "$1" '[.resources | to_entries[] | select(.value.constructPath == $p) | .key] | if length == 1 then .[0] else empty end' \
    <<<"${STATE_JSON}"
}
action() { # usage: action <JMESPath under the action> -> text
  aws autoscaling describe-scheduled-actions --region "${REGION}" --auto-scaling-group-name "${ASG}" \
    --scheduled-action-names "${ACTION}" --query "ScheduledUpdateGroupActions[0].$1" --output text
}
expect_action() { # usage: expect_action <recurrence> <max size> <phase label>
  local got
  got="$(action '[Recurrence,MaxSize]')" || return 1
  if [ "${got}" != "$1	$2" ]; then
    echo "FAIL: $3: live action is '${got}', want '$1	$2'" >&2
    exit 1
  fi
  echo "    ok: $3: action $1 / max $2"
}
header_value() {
  aws cloudfront get-response-headers-policy --id "${POLICY}" \
    --query 'ResponseHeadersPolicy.ResponseHeadersPolicyConfig.CustomHeadersConfig.Items[0].Value' --output text
}
expect_header() { # usage: expect_header <value> <phase label>
  local got
  got="$(header_value)" || return 1
  if [ "${got}" != "$1" ]; then
    echo "FAIL: $2: live custom header is '${got}', want '$1'" >&2
    exit 1
  fi
  echo "    ok: $2: custom header $1"
}

echo "==> Phase 1: deploy v1"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
SCHED_ID="$(logical_id_at "${STACK}/Asg/ScheduledActionSched/Resource")"
ASG_ID="$(logical_id_at "${STACK}/Asg/ASG")"
RHP_ID="$(logical_id_at "${STACK}/Rhp/Resource")"
if [ -z "${SCHED_ID}" ] || [ -z "${ASG_ID}" ] || [ -z "${RHP_ID}" ]; then
  echo "FAIL: Phase 1: the state lacks the scheduled action, group or policy record" >&2
  exit 1
fi
for id in "${SCHED_ID}" "${RHP_ID}"; do
  if [ "$(jq -r --arg id "${id}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "cc-api" ]; then
    echo "FAIL: premise: ${id} is not Cloud Control provisioned" >&2
    exit 1
  fi
done
SCHED_PID="$(jq -r --arg id "${SCHED_ID}" '.resources[$id].physicalId' <<<"${STATE_JSON}")"
ASG="$(jq -r --arg id "${ASG_ID}" '.resources[$id].physicalId' <<<"${STATE_JSON}")"
POLICY="$(jq -r --arg id "${RHP_ID}" '.resources[$id].physicalId' <<<"${STATE_JSON}")"
ACTION="${SCHED_PID%%|*}"
# Premise: the read model holds the string "null" the handler refuses.
END_TIME="$(aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::AutoScaling::ScheduledAction \
  --identifier "${SCHED_PID}" --query ResourceDescription.Properties --output text | jq -r '.EndTime')"
if [ "${END_TIME}" != "null" ]; then
  echo "FAIL: premise: the action's read model EndTime is '${END_TIME}', want the string null" >&2
  exit 1
fi
expect_action "0 20 * * *" 1 "Phase 1"
expect_header v1 "Phase 1"

echo "==> Phase 2: cdkd drift on the fresh stack reports no drift"
run_drift
expect_drift_rc 0 "Phase 2"

echo "==> Phase 3: deploy v2 (every minute, max 2; header v2)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_action "* * * * *" 2 "Phase 3"
expect_header v2 "Phase 3"
START="$(action StartTime)"
AHEAD="$(node -e 'const s=(Date.parse(process.argv[1])-Date.now())/1000; console.log(Math.round(s))' "${START}")"
if [ "${AHEAD}" -gt 300 ]; then
  echo "FAIL: Phase 3: StartTime ${START} is ${AHEAD} s ahead — the old schedule's next run was kept" >&2
  exit 1
fi
echo "    ok: Phase 3: StartTime ${START} (${AHEAD} s ahead)"

echo "==> Phase 4: after two runs AWS has advanced StartTime; cdkd drift stays clean"
sleep 130
START_LATER="$(action StartTime)"
if [ "${START_LATER}" = "${START}" ]; then
  echo "FAIL: Phase 4: premise: StartTime did not advance (${START})" >&2
  exit 1
fi
run_drift
expect_drift_rc 0 "Phase 4"

echo "==> Phase 5: change the action and the policy out of band"
aws autoscaling put-scheduled-update-group-action --region "${REGION}" --auto-scaling-group-name "${ASG}" \
  --scheduled-action-name "${ACTION}" --recurrence '0 5 * * *' --min-size 0 --max-size 1
POLICY_CONFIG="$(aws cloudfront get-response-headers-policy-config --id "${POLICY}" --output json)"
POLICY_ETAG="$(jq -r .ETag <<<"${POLICY_CONFIG}")"
aws cloudfront update-response-headers-policy --id "${POLICY}" --if-match "${POLICY_ETAG}" \
  --response-headers-policy-config "$(jq -c '.ResponseHeadersPolicyConfig
    | .CustomHeadersConfig.Items[0].Value = "oob"
    | .SecurityHeadersConfig |= with_entries(select(.value != {}))
    | .SecurityHeadersConfig.XSSProtection = {Override: true, Protection: true, ModeBlock: true}' <<<"${POLICY_CONFIG}")" >/dev/null
expect_action "0 5 * * *" 1 "Phase 5"
expect_header oob "Phase 5"
expect_xss() { # usage: expect_xss <Protection value as text> <phase label>
  local got
  got="$(aws cloudfront get-response-headers-policy --id "${POLICY}" \
    --query 'ResponseHeadersPolicy.ResponseHeadersPolicyConfig.SecurityHeadersConfig.XSSProtection.Protection' \
    --output text)" || return 1
  if [ "${got}" != "$1" ]; then
    echo "FAIL: $2: live XSSProtection.Protection is '${got}', want '$1'" >&2
    exit 1
  fi
  echo "    ok: $2: XSSProtection.Protection ${got}"
}
expect_xss True "Phase 5"

echo "==> Phase 6: cdkd drift reports both"
run_drift
expect_drift_rc 1 "Phase 6"
for id in "${SCHED_ID} (AWS::AutoScaling::ScheduledAction)" "${RHP_ID} (AWS::CloudFront::ResponseHeadersPolicy)"; do
  if ! grep -qF "${id}" "${DRIFT_LOG}"; then
    echo "FAIL: Phase 6: no drift block for ${id} — the report wording drifted" >&2
    exit 1
  fi
done
if grep -qF "StartTime" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 6: the report names the computed StartTime" >&2
  exit 1
fi

echo "==> Phase 7: cdkd drift --revert -y reverts both"
run_drift --revert -y
expect_drift_rc 0 "Phase 7"
expect_action "* * * * *" 2 "Phase 7"
expect_header v2 "Phase 7"
# The template declares no XSS protection: the revert's config omits it.
expect_xss None "Phase 7"

echo "==> Phase 8: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 8"

echo "==> Phase 9: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
# DescribeAutoScalingGroups answers an EMPTY list for a missing group, so it
# cannot be a gone-probe; a group still deleting is listed with its Status.
ASG_LEFT="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
  --auto-scaling-group-names "${ASG}" --query "AutoScalingGroups[?Status!='Delete in progress'].AutoScalingGroupName" \
  --output text)" || exit 1
if [ -n "${ASG_LEFT}" ]; then
  echo "FAIL: auto scaling group ${ASG} leaked" >&2
  exit 1
fi
assert_gone "response headers policy ${POLICY} leaked" aws cloudfront get-response-headers-policy --id "${POLICY}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
echo "PASS: cc-scheduled-action-rhp-revert"
