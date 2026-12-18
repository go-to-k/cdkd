#!/usr/bin/env bash
# verify.sh -- cdkd AWS::VpcLattice::Rule priority-only update and drift revert
# when the rule's Match declares no headerMatches (issue #8033).
#
# The Lattice types have no SDK provider, so they go through Cloud Control,
# whose read model spells the unset `Match.HttpMatch.HeaderMatches` as `[]`.
# Cloud Control applies the update patch on top of that model and `UpdateRule`
# refuses the empty list in the update's FAILED event (`Value '[]' at
# 'match.httpMatch.headerMatches' failed to satisfy constraint`), on
# `cdkd deploy` and on `cdkd drift --revert` alike. cdkd removes that member
# from the patch up front (go-to-k/cdkd#8128), and otherwise re-sends the patch
# once with it removed on the refusal (go-to-k/cdkd#8034); both live in
# `src/provisioning/cc-model-validation-empty-key-retry.ts`.
#
# Phases:
#   1. Deploy a service, an HTTP listener and a rule (priority 20) whose match
#      has a path prefix and a method only. Assert: state records the rule on
#      the Cloud Control route, AWS reports priority 20, and the premise holds:
#      the Cloud Control read model carries `Match.HttpMatch.HeaderMatches: []`.
#   2. UPDATE (CDKD_TEST_UPDATE=true: priority 25, nothing else). Assert the
#      update exited 0 with the `[]` kept out (either mechanism; the retry's
#      --verbose line names which), the priority reached AWS and the rule was
#      not replaced (same ARN, same creation time). Then the premise: a direct
#      Cloud Control priority patch, without cdkd, is still refused over the
#      `[]`.
#   3. Change the priority out of band (30). Assert `cdkd drift` reports the
#      rule, then `cdkd drift --revert` restores 25, replaces nothing, and a
#      second drift no longer reports it.
#   4. Destroy. Assert the service and the state file are gone.
#
# Required env vars: STATE_BUCKET; AWS_REGION (defaults us-east-1).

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

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdVpcLatticeRuleUpdate"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
RULE_LOGICAL="Rule"
SERVICE_LOGICAL="Service"
SERVICE_NAME="cdkd-lattice-rule-update"
WORK_DIR=""

CLEANED_UP=0
PRE_RUN=0
# The service id of a service named SERVICE_NAME, or empty. Best-effort: the
# sweep below runs under `set +eu`.
service_id_by_name() {
  aws vpc-lattice list-services --region "${REGION}" \
    --query "items[?name=='${SERVICE_NAME}'].id | [0]" --output text 2>/dev/null | grep -v '^None$'
}
# Delete a service with its listeners and their non-default rules (DeleteService
# refuses a service that still has listeners). Best-effort.
sweep_service() { # $1 = service id
  ( set +eu
    local sid="$1" lid rid
    for lid in $(aws vpc-lattice list-listeners --region "${REGION}" --service-identifier "${sid}" \
      --query 'items[].id' --output text 2>/dev/null); do
      for rid in $(aws vpc-lattice list-rules --region "${REGION}" --service-identifier "${sid}" \
        --listener-identifier "${lid}" --query 'items[?isDefault==`false`].id' --output text 2>/dev/null); do
        aws vpc-lattice delete-rule --region "${REGION}" --service-identifier "${sid}" \
          --listener-identifier "${lid}" --rule-identifier "${rid}" >/dev/null 2>&1
      done
      aws vpc-lattice delete-listener --region "${REGION}" --service-identifier "${sid}" \
        --listener-identifier "${lid}" >/dev/null 2>&1
    done
    aws vpc-lattice delete-service --region "${REGION}" --service-identifier "${sid}" >/dev/null 2>&1 ||
      echo "WARN: could not delete VPC Lattice service ${sid}" >&2
  )
}
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${WORK_DIR:-}" ]; then
    rm -f "${WORK_DIR}"/*.log
    rmdir "${WORK_DIR}" 2>/dev/null
  fi
  # `state destroy` throws when there is no state, as before any run and after a
  # PASS, so its failure means something only for a state that exists. Anything
  # but a clean not-found counts as existing: keeping a record costs nothing.
  STATE_LEFT=0
  if [ -n "${STATE_BUCKET:-}" ]; then
    if STATE_HEAD="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
      STATE_LEFT=1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${STATE_HEAD}"; then
      STATE_LEFT=1
    fi
  fi
  if [ "${STATE_LEFT}" = "1" ] && [ -f "${LOCAL_DIST}" ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    STATE_LEFT=0
  fi
  # A deploy that failed before state recorded the service leaves one nothing
  # here knows, named SERVICE_NAME. The account is shared and a peer may be
  # running this fixture, so only this run's own teardown deletes by name:
  # before the run, a match is reported and stops it.
  LEFT_BY_NAME=""
  case "${SERVICE_NAME}" in
    cdkd-lattice-rule-update)
      SID="$(service_id_by_name)"
      if [ -n "${SID}" ]; then
        if [ "${PRE_RUN}" = "1" ]; then
          LEFT_BY_NAME="service:${SERVICE_NAME} (${SID})"
        else
          sweep_service "${SID}"
        fi
      fi
      ;;
    *)
      echo "WARN: teardown sweep refused: SERVICE_NAME='${SERVICE_NAME}' is not this fixture's" >&2
      ;;
  esac
  # The state is the only record of what a failed `state destroy` left behind.
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and resources of ${STACK} may remain" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
  if [ -n "${LEFT_BY_NAME}" ]; then
    echo "FAIL: ${STACK} resources exist before this run, possibly a peer's live run: ${LEFT_BY_NAME}" >&2
    exit 1
  fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
PRE_RUN=1
cleanup
# Created AFTER the pre-run cleanup above, which removes it.
WORK_DIR="$(mktemp -d)"
PRE_RUN=0
CLEANED_UP=0

read_state() { # $1 = python expression over `s` (the state fetched into STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
# The rule ARN is arn:...:service/<svc>/listener/<listener>/rule/<rule>; GetRule
# takes the three ids.
rule_field() { # usage: rule_field <query>; strict, no fallback
  local svc lst rid
  svc="$(printf '%s' "${RULE_ARN}" | sed -E 's#.*service/([^/]+)/listener/.*#\1#')"
  lst="$(printf '%s' "${RULE_ARN}" | sed -E 's#.*/listener/([^/]+)/rule/.*#\1#')"
  rid="${RULE_ARN##*/}"
  aws vpc-lattice get-rule --region "${REGION}" --service-identifier "${svc}" \
    --listener-identifier "${lst}" --rule-identifier "${rid}" --query "$1" --output text
}
# The premise: without it the updates below would pass on a tree without the fix.
assert_empty_header_matches_premise() { # $1 = phase label
  local model premise
  model="$(aws cloudcontrol get-resource --type-name AWS::VpcLattice::Rule --identifier "${RULE_ARN}" \
    --region "${REGION}" --query 'ResourceDescription.Properties' --output text)" || return 1
  premise="$(printf '%s' "${model}" | python3 -c "import json, sys; m = json.load(sys.stdin); print(m.get('Match', {}).get('HttpMatch', {}).get('HeaderMatches', 'absent') == [])")" || return 1
  [ "${premise}" = "True" ] ||
    { echo "FAIL: premise gone $1: the Cloud Control read model of the rule no longer carries Match.HttpMatch.HeaderMatches: [], so this fixture no longer exercises go-to-k/cdkd#8033 (model: ${model})" >&2; exit 1; }
  echo "    premise $1: the Cloud Control read model carries Match.HttpMatch.HeaderMatches: []"
}

# Which of cdkd's two mechanisms kept the read-back `[]` out of the request:
# the refusal retry (go-to-k/cdkd#8034, a --verbose line naming the SERVICE's
# camelCase path), or the up-front removal of undeclared empty members before
# every Cloud Control update (go-to-k/cdkd#8128), which logs no line of its
# own. Either is #8033's fix; the caller already asserted exit 0, and the
# phase asserts the value reached AWS. The up-front removal is told apart from
# "AWS stopped refusing `[]`" by assert_aws_still_refuses_empty_header_matches.
# Sentinels: the patch line proves the log covers the rule's Cloud Control
# update, and a retry line citing #8033 without the parsed text is wording
# drift, not "the retry did not fire".
assert_empty_member_kept_out() { # $1 = phase label, $2 = the --verbose log
  grep -qE "Generated [0-9]+ patch operations for ${RULE_LOGICAL}:" "$2" ||
    { echo "FAIL: the --verbose log $1 has no patch line for ${RULE_LOGICAL}: cdkd's wording drifted, or no Cloud Control update was sent" >&2; exit 1; }
  if grep -qF "${RULE_LOGICAL}: the update was refused over read-back empty match.httpMatch.headerMatches (list); re-sending it with those members removed" "$2"; then
    echo "    the read-back [] was kept out $1 by the refusal retry (go-to-k/cdkd#8034)"
    return 0
  fi
  if grep -F "${RULE_LOGICAL}: " "$2" | grep -qF 'go-to-k/cdkd#7799, #8033'; then
    grep -F 'go-to-k/cdkd#7799, #8033' "$2" >&2
    echo "FAIL: a retry line $1 cites #8033 without the expected text: cdkd's wording drifted" >&2
    exit 1
  fi
  echo "    the read-back [] was kept out $1 up front (go-to-k/cdkd#8128; no retry needed)"
}

# The premise of #8033 itself: Cloud Control applies a patch on top of its read
# model, and AWS still refuses the `[]` it carries. Sends a priority-only patch
# (26) straight to Cloud Control, without cdkd: a SUCCESS means AWS accepts the
# `[]` now, so a cdkd update passing proves nothing about either mechanism.
assert_aws_still_refuses_empty_header_matches() {
  local token status msg
  token="$(aws cloudcontrol update-resource --region "${REGION}" --type-name AWS::VpcLattice::Rule \
    --identifier "${RULE_ARN}" --patch-document '[{"op":"replace","path":"/Priority","value":26}]' \
    --query 'ProgressEvent.RequestToken' --output text)" || return 1
  for _ in $(seq 1 60); do
    status="$(aws cloudcontrol get-resource-request-status --region "${REGION}" --request-token "${token}" \
      --query 'ProgressEvent.OperationStatus' --output text)" || return 1
    case "${status}" in SUCCESS | FAILED | CANCEL_COMPLETE) break ;; esac
    sleep 3
  done
  msg="$(aws cloudcontrol get-resource-request-status --region "${REGION}" --request-token "${token}" \
    --query 'ProgressEvent.StatusMessage' --output text)" || return 1
  if [ "${status}" = "FAILED" ] && grep -qF "'match.httpMatch.headerMatches'" <<<"${msg}"; then
    echo "    premise: Cloud Control's own patch over the read model is still refused over match.httpMatch.headerMatches"
    return 0
  fi
  echo "FAIL: premise gone: a direct Cloud Control priority patch ended ${status} (${msg}), expected FAILED over match.httpMatch.headerMatches, so this fixture no longer exercises go-to-k/cdkd#8033" >&2
  exit 1
}

# --- Phase 1: deploy --------------------------------------------------------
echo "==> Phase 1: deploy (a service, an HTTP listener and a rule at priority 20 without headerMatches)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
RULE_ARN="$(read_state "s['resources']['${RULE_LOGICAL}']['physicalId']")"
RULE_ROUTE="$(read_state "s['resources']['${RULE_LOGICAL}'].get('provisionedBy', '')")"
SERVICE_PID="$(read_state "s['resources']['${SERVICE_LOGICAL}']['physicalId']")"
[ "${RULE_ROUTE}" = "cc-api" ] ||
  { echo "FAIL: rule provisionedBy '${RULE_ROUTE}', expected cc-api" >&2; exit 1; }
case "${RULE_ARN}" in
  arn:*:vpc-lattice:*:service/*/listener/*/rule/*) ;;
  *) echo "FAIL: rule physicalId '${RULE_ARN}' is not a rule ARN" >&2; exit 1 ;;
esac
RULE_CREATED="$(rule_field createdAt)"
[ "$(rule_field priority)" = "20" ] ||
  { echo "FAIL: rule priority '$(rule_field priority)', expected 20" >&2; exit 1; }
echo "    rule ${RULE_ARN##*/} created at priority 20 via cc-api"
assert_empty_header_matches_premise "after the create"

# --- Phase 2: priority-only UPDATE through Cloud Control --------------------
echo "==> Phase 2: update (priority 25, Match untouched)"
UPDATE_RC=0
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${WORK_DIR}/update.log" 2>&1 || UPDATE_RC=$?
grep -vF 'DEBUG' "${WORK_DIR}/update.log" || true
[ "${UPDATE_RC}" -eq 0 ] || { grep -F 'headerMatches' "${WORK_DIR}/update.log" || true; echo "FAIL: the priority-only update failed with exit ${UPDATE_RC} (go-to-k/cdkd#8033)" >&2; exit 1; }
assert_empty_member_kept_out "on the update" "${WORK_DIR}/update.log"

[ "$(rule_field priority)" = "25" ] ||
  { echo "FAIL: rule priority after the update '$(rule_field priority)', expected 25 (go-to-k/cdkd#8033)" >&2; exit 1; }
[ "$(rule_field arn)" = "${RULE_ARN}" ] && [ "$(rule_field createdAt)" = "${RULE_CREATED}" ] ||
  { echo "FAIL: the rule was replaced by the update" >&2; exit 1; }
[ "$(rule_field 'match.httpMatch.method')" = "POST" ] && [ "$(rule_field 'match.httpMatch.pathMatch.match.prefix')" = "/v2" ] ||
  { echo "FAIL: the update changed the rule's match" >&2; exit 1; }
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
[ "$(read_state "s['resources']['${RULE_LOGICAL}']['physicalId']")" = "${RULE_ARN}" ] ||
  { echo "FAIL: the rule's state physical id changed across the update" >&2; exit 1; }
echo "    rule updated in place to priority 25"
assert_aws_still_refuses_empty_header_matches ||
  { echo "FAIL: the direct Cloud Control premise probe could not be read (see the aws error above)" >&2; exit 1; }
[ "$(rule_field priority)" = "25" ] ||
  { echo "FAIL: the refused premise probe changed the rule's priority to '$(rule_field priority)'" >&2; exit 1; }

# --- Phase 3: out-of-band change, drift, revert -----------------------------
echo "==> Phase 3: change the priority out of band (30), then drift --revert"
aws vpc-lattice update-rule --region "${REGION}" \
  --service-identifier "$(printf '%s' "${RULE_ARN}" | sed -E 's#.*service/([^/]+)/listener/.*#\1#')" \
  --listener-identifier "$(printf '%s' "${RULE_ARN}" | sed -E 's#.*/listener/([^/]+)/rule/.*#\1#')" \
  --rule-identifier "${RULE_ARN##*/}" --priority 30 >/dev/null
[ "$(rule_field priority)" = "30" ] ||
  { echo "FAIL: the out-of-band update did not set priority 30, got '$(rule_field priority)'" >&2; exit 1; }
assert_empty_header_matches_premise "after the out-of-band update"

set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${WORK_DIR}/drift.log" 2>&1
DRIFT_RC=$?
set -e
cat "${WORK_DIR}/drift.log"
grep -qF "~ ${RULE_LOGICAL} (AWS::VpcLattice::Rule)" "${WORK_DIR}/drift.log" ||
  { echo "FAIL: drift did not report the out-of-band priority change on ${RULE_LOGICAL}" >&2; exit 1; }
[ "${DRIFT_RC}" -eq 1 ] ||
  { echo "FAIL: drift exited ${DRIFT_RC} on a drifted stack, expected 1" >&2; exit 1; }
echo "    drift reports the rule drifted"

REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes --verbose >"${WORK_DIR}/revert.log" 2>&1 || REVERT_RC=$?
grep -vF 'DEBUG' "${WORK_DIR}/revert.log" || true
# Identity first: a revert that replaced the rule would carry priority 25 too.
[ "$(rule_field arn)" = "${RULE_ARN}" ] && [ "$(rule_field createdAt)" = "${RULE_CREATED}" ] ||
  { echo "FAIL: drift --revert replaced the rule (ARN or creation time changed)" >&2; exit 1; }
[ "${REVERT_RC}" -eq 0 ] || { grep -F 'headerMatches' "${WORK_DIR}/revert.log" || true; echo "FAIL: cdkd drift --revert failed with exit ${REVERT_RC} (go-to-k/cdkd#8033)" >&2; exit 1; }
assert_empty_member_kept_out "on the revert" "${WORK_DIR}/revert.log"
[ "$(rule_field priority)" = "25" ] ||
  { echo "FAIL: drift --revert left priority '$(rule_field priority)', expected 25 (go-to-k/cdkd#8033)" >&2; exit 1; }

set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${WORK_DIR}/drift.log" 2>&1
set -e
if grep -qF "~ ${RULE_LOGICAL} (AWS::VpcLattice::Rule)" "${WORK_DIR}/drift.log"; then
  cat "${WORK_DIR}/drift.log"
  echo "FAIL: the rule still reports drift after drift --revert" >&2
  exit 1
fi
# Sentinel: the report must have run and named the stack, or the absence above
# proves nothing.
grep -qF "${STACK}" "${WORK_DIR}/drift.log" ||
  { cat "${WORK_DIR}/drift.log"; echo "FAIL: the drift after the revert printed no report for ${STACK}" >&2; exit 1; }
echo "    drift --revert restored priority 25; drift no longer reports the rule"

# --- Phase 4: destroy -------------------------------------------------------
echo "==> Phase 4: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# DeleteService is asynchronous: wait out DELETE_IN_PROGRESS (bounded) before the strict probe.
for _ in $(seq 1 60); do
  if gone_probe aws vpc-lattice get-service --region "${REGION}" --service-identifier "${SERVICE_PID}"; then
    break
  fi
  sleep 5
done
assert_gone "VPC Lattice service ${SERVICE_PID} still exists after destroy" \
  aws vpc-lattice get-service --region "${REGION}" --service-identifier "${SERVICE_PID}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — a VPC Lattice rule without headerMatches updated its priority in place, drift --revert restored it, destroy left nothing"
