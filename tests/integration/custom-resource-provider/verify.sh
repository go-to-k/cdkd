#!/usr/bin/env bash
# Keep the final clean destroy: /run-integ passes integ-destroy only with 0 errors and no orphans.
# BSD-portable: no GNU-only flags.

set -euo pipefail

export AWS_PAGER=""

# The `aws` first-arg guard stops a shell "command not found" from matching the not-found
# signature and passing silently.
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

# Layered on gone_probe: a second hand-copied not-found grep would drift from the lint-checked
# canonical block.
poll_until_gone() { # usage: poll_until_gone "<what>" <attempts> <sleep_s> aws <service> <verb> [args...]
  local what="$1" attempts="$2" nap="$3"
  shift 3
  local attempt=1
  while :; do
    if gone_probe "$@"; then
      return 0
    fi
    if [ "${attempt}" -ge "${attempts}" ]; then
      break
    fi
    echo "    (${what} still present — attempt ${attempt}/${attempts})"
    attempt=$((attempt + 1))
    sleep "${nap}"
  done
  echo "FAIL: ${what} was STILL present after $((attempts * nap))s of polling" >&2
  echo "    This wait exists because AWS deletes it asynchronously; if it never" >&2
  echo "    finishes, that is a real leak rather than a slow delete." >&2
  exit 1
}

cd "$(dirname "$0")"

STACK="CustomResourceProviderStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

# Must match lib/custom-resource-provider-stack.ts. The construct id is the CFn logical id
# verbatim (no hash suffix).
CR_LOGICAL_ID="DeleteRefusalResource"
CR_TYPE="Custom::CdkdDeleteRefusal"
PARAM="/cdkd-integ/cr-delete-refusal/${STACK}"
AUTODELETE_BUCKET=""
AUTODELETE_KEY="cdkd-integ-probe-object.txt"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Rule ID must match src/state/state-bucket-lifecycle.ts. The state bucket is shared: teardown
# removes only the sentinel.
LC_RULE_ID="cdkd-custom-resource-responses-expiration"
LC_SENTINEL_ID="cdkd-integ-2353-sentinel"

# stdout and stderr are read by separate calls so a CLI warning never lands inside the JSON.
lc_read() {
  local out err
  if out="$(aws s3api get-bucket-lifecycle-configuration --bucket "${STATE_BUCKET}" --output json 2>/dev/null)"; then
    printf '%s' "${out}"
    return 0
  fi
  if err="$(aws s3api get-bucket-lifecycle-configuration --bucket "${STATE_BUCKET}" --output json 2>&1 >/dev/null)"; then
    echo "get-bucket-lifecycle-configuration failed, then succeeded on retry" >&2
    return 1
  fi
  if grep -q 'NoSuchLifecycleConfiguration' <<<"${err}"; then
    printf '%s' '{"Rules":[]}'
    return 0
  fi
  printf '%s\n' "${err}" >&2
  return 1
}

lc_count() {
  printf '%s' "$1" | jq --arg id "$2" '[.Rules[] | select(.ID == $id)] | length'
}

# Lifecycle changes propagate asynchronously: a read right after a write can be stale.
lc_wait_for() {
  local id="$1" want="$2" json attempt=1
  while [ "${attempt}" -le 12 ]; do
    json="$(lc_read)" || return 1
    if [ "$(lc_count "${json}" "${id}")" = "${want}" ]; then
      printf '%s' "${json}"
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 5
  done
  return 1
}

# S3 refuses a PUT with no rules, so an empty rule list deletes the configuration.
lc_write() {
  local json="$1" size
  if [ "$(printf '%s' "${json}" | jq '.Rules | length')" -eq 0 ]; then
    aws s3api delete-bucket-lifecycle --bucket "${STATE_BUCKET}"
    return
  fi
  size="$(printf '%s' "${json}" | jq -r '.TransitionDefaultMinimumObjectSize // ""')"
  if [ -n "${size}" ]; then
    aws s3api put-bucket-lifecycle-configuration --bucket "${STATE_BUCKET}" \
      --lifecycle-configuration "$(printf '%s' "${json}" | jq -c '{Rules: .Rules}')" \
      --transition-default-minimum-object-size "${size}" >/dev/null
  else
    aws s3api put-bucket-lifecycle-configuration --bucket "${STATE_BUCKET}" \
      --lifecycle-configuration "$(printf '%s' "${json}" | jq -c '{Rules: .Rules}')" >/dev/null
  fi
}

LC_OURS_BEFORE='[]'

lc_teardown() {
  local json next
  json="$(lc_read)" || return 1
  next="$(printf '%s' "${json}" | jq --arg sentinel "${LC_SENTINEL_ID}" --arg ours "${LC_RULE_ID}" \
    --argjson before "${LC_OURS_BEFORE}" '
      .Rules |= (map(select(.ID != $sentinel))
        + (if any(.[]; .ID == $ours) then [] else $before end))')"
  if [ "$(printf '%s' "${json}" | jq -cS .)" = "$(printf '%s' "${next}" | jq -cS .)" ]; then
    return 0
  fi
  lc_write "${next}"
}

. ../cr-log-groups.sh

# UpdateFunctionConfiguration replaces the whole environment, so read and merge it.
disarm_refusal() {
  local state token vars env
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)" || return 1
  token="$(printf '%s' "${state}" | jq -r --arg id "${CR_LOGICAL_ID}" \
    '.resources[$id].properties.ServiceToken // empty')" || return 1
  case "${token##*:function:}" in
    "${STACK}"-?*) ;;
    *)
      echo "disarm refused: '${token}' is not a function of ${STACK}" >&2
      return 1
      ;;
  esac
  vars="$(aws lambda get-function-configuration --region "${REGION}" --function-name "${token}" \
    --query 'Environment.Variables' --output json)" || return 1
  env="$(jq -c '{Variables: ((. // {}) + {REFUSE_DELETE: "0"})}' <<<"${vars:-null}")" || return 1
  aws lambda update-function-configuration --region "${REGION}" --function-name "${token}" \
    --environment "${env}" >/dev/null || return 1
  aws lambda wait function-updated --region "${REGION}" --function-name "${token}" || return 1
  printf '%s\n' "${token}"
}

# Returns 0 present, 1 absent (404 / NoSuchKey), 2 unknown. Only "absent" means nothing is held.
state_object_presence() {
  local err
  [ -n "${STATE_BUCKET:-}" ] || return 1
  if err="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
    return 0
  fi
  if grep -qE '\(404\)|NoSuchKey' <<<"${err}"; then
    return 1
  fi
  echo "    cleanup: could not read s3://${STATE_BUCKET}/${STATE_KEY}: ${err}" >&2
  return 2
}

# Non-zero if anything survives or is unknown; the caller must then keep the state record, which
# tracks it.
delete_held_handler() {
  ( set +eu
    local state fn role policy name roles r out listed survivors="" held_ids
    unknown() {
      echo "FAIL: cleanup cannot tell what the destroy kept for its retry: $1." >&2
      echo "    The state record is KEPT; check s3://${STATE_BUCKET}/${STATE_KEY} and remove what it holds by hand." >&2
      exit 1
    }
    step() { # usage: step "<what>" aws <args...>
      local what="$1"
      shift
      echo "    cleanup: ${what}"
      if ! out="$("$@" 2>&1)" && ! grep -qE 'ResourceNotFoundException|NoSuchEntity' <<<"${out}"; then
        survivors="${survivors}${survivors:+, }${what}"
      fi
    }
    # No subshell, so a failure reaches `survivors`.
    list_role() { # usage: list_role <what> aws <args...>
      local what="$1"
      shift
      listed=""
      if ! out="$("$@" 2>&1)"; then
        grep -qE 'NoSuchEntity' <<<"${out}" ||
          survivors="${survivors}${survivors:+, }${what} (could not list)"
        return 0
      fi
      listed="${out}"
    }
    state_object_presence
    case $? in
      1) exit 0 ;;
      2) unknown "its state record could not be read" ;;
    esac
    state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1)" ||
      unknown "its state record could not be read (${state})"
    jq -e '.resources | type == "object"' <<<"${state}" >/dev/null 2>&1 ||
      unknown "its state record could not be parsed"
    held_ids="$(jq -r '[.resources | to_entries[] | select((.key | startswith("DeleteRefusalHandler")) and (.value.resourceType == "AWS::Lambda::Function" or .value.resourceType == "AWS::IAM::Role") and ((.value.physicalId // "") | tostring | length) == 0) | .key] | join(", ")' <<<"${state}")" ||
      unknown "the handler records could not be read"
    [ -z "${held_ids}" ] ||
      unknown "record(s) ${held_ids} hold no physical id to delete by"
    fn="$(jq -r '[.resources | to_entries[] | select((.key | startswith("DeleteRefusalHandler")) and .value.resourceType == "AWS::Lambda::Function") | .value.physicalId][0] // empty' <<<"${state}")" ||
      unknown "the handler function could not be read from the record"
    role="$(jq -r '[.resources | to_entries[] | select((.key | startswith("DeleteRefusalHandler")) and .value.resourceType == "AWS::IAM::Role") | .value.physicalId][0] // empty' <<<"${state}")" ||
      unknown "the handler role could not be read from the record"
    [ -n "${fn}" ] && step "delete the held handler function ${fn}" \
      aws lambda delete-function --region "${REGION}" --function-name "${fn}"
    if [ -n "${role}" ]; then
      list_role "inline policies of ${role}" aws iam list-role-policies --role-name "${role}" --query 'PolicyNames[]' --output text
      for policy in ${listed}; do
        step "delete inline policy ${policy} of the held role ${role}" \
          aws iam delete-role-policy --role-name "${role}" --policy-name "${policy}"
      done
      list_role "managed policies of ${role}" aws iam list-attached-role-policies --role-name "${role}" --query 'AttachedPolicies[].PolicyArn' --output text
      for policy in ${listed}; do
        step "detach ${policy} from the held role ${role}" \
          aws iam detach-role-policy --role-name "${role}" --policy-arn "${policy}"
      done
      step "delete the held role ${role}" aws iam delete-role --role-name "${role}"
    fi
    name="$(jq -r '.resources | to_entries[] | select((.key | startswith("DeleteRefusalHandler")) and .value.resourceType == "AWS::IAM::Policy") | [.value.properties.PolicyName, ((.value.properties.Roles // []) | join(" "))] | @tsv' <<<"${state}")" ||
      unknown "the handler policies could not be read from the record"
    while IFS=$'\t' read -r policy roles; do
      [ -n "${policy}" ] || continue
      for r in ${roles}; do
        [ "${r}" = "${role}" ] && continue
        step "delete policy ${policy} from role ${r}" \
          aws iam delete-role-policy --role-name "${r}" --policy-name "${policy}"
      done
    done <<<"${name}"
    if [ -n "${survivors}" ]; then
      echo "FAIL: cleanup could not remove what the destroy kept for its retry: ${survivors}." >&2
      echo "    The state record is KEPT so they stay tracked; remove them by hand, then" >&2
      echo "    drop the record (s3://${STATE_BUCKET}/${STATE_KEY})." >&2
      exit 1
    fi
  )
}

cleanup() {
  echo "==> Cleanup: dropping the refused parameter, then any leftover state"
  set +eu
  aws ssm delete-parameter --region "${REGION}" --name "${PARAM}" >/dev/null 2>&1
  if [ -n "${AUTODELETE_BUCKET}" ]; then
    aws s3 rm "s3://${AUTODELETE_BUCKET}" --recursive --region "${REGION}" >/dev/null 2>&1
    aws s3api delete-bucket --bucket "${AUTODELETE_BUCKET}" --region "${REGION}" >/dev/null 2>&1
  fi
  # Disarm before the destroy, so its retry reaches the handler and does not keep the Lambda, role
  # and policies.
  disarm_refusal >/dev/null 2>&1
  if [ ! -f "${LOCAL_DIST}" ]; then
    # Without the CLI nothing can tell whether the record holds a kept handler, so never drop it
    # blind.
    state_object_presence
    if [ $? != 1 ]; then
      echo "FAIL: ${LOCAL_DIST} is not built, so cleanup cannot destroy ${STACK}; its state record" >&2
      echo "    s3://${STATE_BUCKET:-}/${STATE_KEY} is KEPT. Build cdkd and re-run, or destroy it by hand." >&2
      held_survivors=1
    fi
  else
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
    # Delete the held handler BEFORE dropping the record that tracks it.
    if ! delete_held_handler; then
      held_survivors=1
    else
      node "${LOCAL_DIST}" state orphan "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" \
        --stack-region "${REGION}" \
        --force
    fi
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${held_survivors:-0}" != 1 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    if ! lc_teardown; then
      echo "WARN: could not restore the lifecycle configuration of ${STATE_BUCKET}: remove rule" >&2
      echo "    ${LC_SENTINEL_ID} by hand (its prefix holds no objects), and check that" >&2
      echo "    ${LC_RULE_ID} is present (any custom-resource deploy re-adds it)." >&2
    fi
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  set -eu
  if [ "${held_survivors:-0}" = 1 ]; then
    exit 1
  fi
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

ACCOUNT_ID="$(aws sts get-caller-identity --query 'Account' --output text)"
case "${ACCOUNT_ID}" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;;
  *)
    echo "FAIL: could not resolve a 12-digit account id (got '${ACCOUNT_ID}')" >&2
    exit 1
    ;;
esac
AUTODELETE_BUCKET="cdkd-integ-cr-autodelete-${ACCOUNT_ID}-${REGION}"
LEGACY_STACK_ID="arn:aws:cloudformation:${REGION}:${ACCOUNT_ID}:stack/cdkd-${CR_LOGICAL_ID}/cdkd"
FABRICATED_STACK_ID="arn:aws:cloudformation:us-east-1:000000000000:stack/cdkd-${CR_LOGICAL_ID}/cdkd"

echo "==> Arm D: seed the state bucket's lifecycle configuration (issue #2353)"
LC_BEFORE="$(lc_read)" || { echo "FAIL: could not read the lifecycle configuration of ${STATE_BUCKET}" >&2; exit 1; }
LC_OURS_BEFORE="$(printf '%s' "${LC_BEFORE}" | jq -c --arg id "${LC_RULE_ID}" '[.Rules[] | select(.ID == $id)]')"
# S3 refuses a configuration that mixes the legacy rule-level `Prefix` with `Filter`.
LC_SEED="$(printf '%s' "${LC_BEFORE}" | jq --arg ours "${LC_RULE_ID}" --arg sentinel "${LC_SENTINEL_ID}" '
  (any(.Rules[]; has("Prefix"))) as $legacy
  | .Rules |= (map(select(.ID != $ours and .ID != $sentinel))
    + [{ID: $sentinel, Status: "Enabled", Expiration: {Days: 30}}
       + (if $legacy then {Prefix: ($sentinel + "/")} else {Filter: {Prefix: ($sentinel + "/")}} end)])')"
lc_write "${LC_SEED}"
LC_KEEP_IDS="$(printf '%s' "${LC_SEED}" | jq -c '[.Rules[].ID] | sort')"
if ! lc_wait_for "${LC_SENTINEL_ID}" 1 >/dev/null \
  || ! LC_SEEDED="$(lc_wait_for "${LC_RULE_ID}" 0)"; then
  echo "FAIL: arm D premise: after 60s ${STATE_BUCKET} still does not read as seeded" >&2
  echo "    (${LC_RULE_ID} absent, ${LC_SENTINEL_ID} present)" >&2
  exit 1
fi
# Read AFTER the seed: a PUT naming no size makes S3 attach a default, so the pre-seed JSON says
# nothing.
LC_KEEP_SIZE="$(printf '%s' "${LC_SEEDED}" | jq -r '.TransitionDefaultMinimumObjectSize // ""')"
echo "    OK: ${STATE_BUCKET} has no ${LC_RULE_ID} rule, and carries ${LC_SENTINEL_ID}"

# --verbose is required: only cdkd's debug line shows that this run, not a concurrent one, added
# the rule.
echo "==> Phase 1: deploy with the local binary"
set +e
DEPLOY1_OUT=$(node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1)
DEPLOY1_RC=$?
set -e
printf '%s\n' "${DEPLOY1_OUT}"
# Use here-strings: under pipefail, `printf | grep -q` on large output can turn a hit into a miss
# (SIGPIPE).
DEPLOY1_TXT=$(printf '%s' "${DEPLOY1_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if [ "${DEPLOY1_RC}" -ne 0 ]; then
  echo "FAIL: phase 1 deploy exited ${DEPLOY1_RC}" >&2
  exit 1
fi

LC_AFTER="$(lc_wait_for "${LC_RULE_ID}" 1)" || LC_AFTER="$(lc_read)" \
  || { echo "FAIL: could not read the lifecycle configuration after phase 1" >&2; exit 1; }
LC_OURS="$(printf '%s' "${LC_AFTER}" | jq -c --arg id "${LC_RULE_ID}" '[.Rules[] | select(.ID == $id)]')"
if [ "$(printf '%s' "${LC_OURS}" | jq 'length')" -ne 1 ]; then
  echo "FAIL: expected exactly one ${LC_RULE_ID} rule after a custom-resource deploy, found:" >&2
  printf '%s\n' "${LC_OURS}" >&2
  echo "    => an already-bootstrapped bucket did not get the issue #2353 rule." >&2
  exit 1
fi
LC_SHAPE="$(printf '%s' "${LC_OURS}" | jq -r '.[0] | [.Status, (.Filter.Prefix // .Prefix // ""), (.Expiration.Days // ""), (.NoncurrentVersionExpiration.NoncurrentDays // "")] | map(tostring) | join(" ")')"
if [ "${LC_SHAPE}" != "Enabled custom-resource-responses/cdkd-1 1 1" ]; then
  echo "FAIL: ${LC_RULE_ID} reads '${LC_SHAPE}', expected 'Enabled custom-resource-responses/cdkd-1 1 1'" >&2
  exit 1
fi
LC_MISSING="$(printf '%s' "${LC_AFTER}" | jq -r --argjson keep "${LC_KEEP_IDS}" '$keep - [.Rules[].ID] | join(",")')"
if [ -n "${LC_MISSING}" ]; then
  echo "FAIL: the lifecycle merge dropped existing rule(s): ${LC_MISSING}" >&2
  exit 1
fi
if [ "$(printf '%s' "${LC_AFTER}" | jq -r '.TransitionDefaultMinimumObjectSize // ""')" != "${LC_KEEP_SIZE}" ]; then
  echo "FAIL: the lifecycle merge changed TransitionDefaultMinimumObjectSize (was '${LC_KEEP_SIZE}')" >&2
  exit 1
fi
if ! grep -q 'Added the 1-day expiration lifecycle rule for custom-resource-responses/' <<<"${DEPLOY1_TXT}"; then
  echo "FAIL: the rule is present but this deploy did not report adding it." >&2
  echo "    Either a concurrent run on ${STATE_BUCKET} added it first (re-run), or the" >&2
  echo "    debug line in src/state/state-bucket-lifecycle.ts was reworded (fix this grep)." >&2
  exit 1
fi
if grep -q 'Could not add the 1-day expiration lifecycle rule' <<<"${DEPLOY1_TXT}"; then
  echo "FAIL: phase 1 warned that it could not add the lifecycle rule" >&2
  exit 1
fi
echo "    OK: phase 1 added ${LC_RULE_ID} and kept every existing rule (issue #2353)"

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi
echo "    OK: state file written"

cr_timestamps() { # usage: cr_timestamps <state-json>; prints "<Timestamp> <SeenTimestamp>"
  printf '%s' "$1" | jq -r '.resources.AsyncResource | "\(.properties.Timestamp // "") \(.attributes.SeenTimestamp // "")"'
}
read -r CR_TS1 CR_SEEN1 <<<"$(cr_timestamps "${STATE}")" || true
if [ -z "${CR_TS1:-}" ] || [ "${CR_TS1}" != "${CR_SEEN1:-}" ]; then
  echo "FAIL: AsyncResource Timestamp '${CR_TS1:-}' vs handler-seen '${CR_SEEN1:-}' after phase 1" >&2
  exit 1
fi
echo "    OK: the async handler saw Timestamp ${CR_TS1}"

# Capture the ARN from state now: the logical id carries a CDK hash, and phase 6 needs it after
# the state is gone.
SM_ARN=$(printf '%s' "${STATE}" \
  | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::StepFunctions::StateMachine") | .value.physicalId] | first // ""')
if [ -z "${SM_ARN}" ]; then
  echo "FAIL: no AWS::StepFunctions::StateMachine in state — the CDK Provider" >&2
  echo "    framework's waiter is what phase 6 has to wait out, so losing it here" >&2
  echo "    would make that wait silently vacuous." >&2
  printf '%s' "${STATE}" | jq -r '[.resources | to_entries[] | .value.resourceType] | unique | join(", ")' >&2
  exit 1
fi
echo "    OK: waiter state machine is ${SM_ARN}"

EXPECTED_STACK_ID=$(printf '%s' "${STATE}" \
  | jq -r --arg id "${CR_LOGICAL_ID}" '.resources[$id].customResourceStackId // ""')
case "${EXPECTED_STACK_ID}" in
  "arn:aws:cloudformation:${REGION}:${ACCOUNT_ID}:stack/${STACK}/"????????-????-????-????-????????????) ;;
  *)
    echo "FAIL: #7400: ${CR_LOGICAL_ID}'s record holds customResourceStackId '${EXPECTED_STACK_ID}'" >&2
    echo "    expected this stack's AWS::StackId, arn:aws:cloudformation:${REGION}:${ACCOUNT_ID}:stack/${STACK}/<uuid>" >&2
    exit 1
    ;;
esac
OBSERVED_STACK_ID=$(aws ssm get-parameter --region "${REGION}" --name "${PARAM}" \
  --query 'Parameter.Value' --output text)
if [ "${OBSERVED_STACK_ID}" = "${LEGACY_STACK_ID}" ]; then
  echo "FAIL: #7400: the handler received the per-logical-id StackId another stack shares: ${OBSERVED_STACK_ID}" >&2
  exit 1
fi
if [ "${OBSERVED_STACK_ID}" = "${FABRICATED_STACK_ID}" ]; then
  echo "FAIL: the handler received the pre-#1866 fabricated StackId: ${OBSERVED_STACK_ID}" >&2
  echo "    => the account (000000000000) and region (us-east-1) are both invented." >&2
  exit 1
fi
if [ "${OBSERVED_STACK_ID}" != "${EXPECTED_STACK_ID}" ]; then
  echo "FAIL: the handler received StackId '${OBSERVED_STACK_ID}'" >&2
  echo "    expected '${EXPECTED_STACK_ID}' (the value recorded on its state record)" >&2
  exit 1
fi
echo "    OK: handler observed the REAL StackId (${OBSERVED_STACK_ID})"

echo "cdkd integ probe" | aws s3 cp - "s3://${AUTODELETE_BUCKET}/${AUTODELETE_KEY}" \
  --region "${REGION}" >/dev/null
OBJ_COUNT=$(aws s3api list-objects-v2 --bucket "${AUTODELETE_BUCKET}" --region "${REGION}" \
  --query 'length(Contents || `[]`)' --output text)
if [ "${OBJ_COUNT}" != "1" ]; then
  echo "FAIL: expected 1 object in ${AUTODELETE_BUCKET}, found '${OBJ_COUNT}'" >&2
  exit 1
fi
echo "    OK: ${AUTODELETE_BUCKET} holds an object the destroy must clear"

echo "==> Phase 2: redeploy with the delete-refusal injection armed"
CDKD_TEST_UPDATE=cr-delete-fails node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
read -r CR_TS2 CR_SEEN2 <<<"$(cr_timestamps "${STATE2}")" || true
if [ -z "${CR_TS2:-}" ] || [ "${CR_TS2}" = "${CR_TS1}" ]; then
  echo "FAIL: AsyncResource Timestamp stayed '${CR_TS2:-}' over the phase 2 redeploy (issue #6853)" >&2
  echo "    => a new custom-resource Timestamp was not deployed as an UPDATE." >&2
  exit 1
fi
if [ "${CR_SEEN2:-}" != "${CR_TS2}" ]; then
  echo "FAIL: the async handler saw '${CR_SEEN2:-}', expected the redeployed Timestamp ${CR_TS2} (issue #6853)" >&2
  exit 1
fi
echo "    OK: the redeploy updated AsyncResource and its handler saw Timestamp ${CR_TS2} (issue #6853)"

echo "==> Phase 3: destroy (the delete handler will answer FAILED)"
set +e
DESTROY_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
DESTROY_RC=$?
set -e
printf '%s\n' "${DESTROY_OUT}"

if [ "${DESTROY_RC}" -ne 2 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}, expected 2 (partial failure)" >&2
  echo "    => a handler that REPORTED it did not delete must not produce a green destroy." >&2
  exit 1
fi
echo "    OK: destroy exited 2"

# Two markers from different producers (destroy.ts, destroy-runner.ts), so reworded output is
# distinguishable from a skip that did not happen.
SUMMARY_SEEN=0
if grep -q 'Destroy skipped ' <<<"${DESTROY_OUT}"; then
  SUMMARY_SEEN=1
fi
ROW_SEEN=0
if grep -q 'skipped (Delete handler reported FAILED' <<<"${DESTROY_OUT}"; then
  ROW_SEEN=1
fi

if [ "${SUMMARY_SEEN}" -eq 1 ] && [ "${ROW_SEEN}" -eq 0 ]; then
  echo "FAIL: cdkd reported a skipped destroy but the per-resource row did not carry the" >&2
  echo "    #2054 skip reason. The reason WORDING has drifted away from this assertion —" >&2
  echo "    fix the grep in verify.sh rather than reading this as 'the refusal did not fire'." >&2
  exit 1
fi
if [ "${ROW_SEEN}" -eq 0 ]; then
  echo "FAIL: destroy output carried no '${CR_LOGICAL_ID} ... skipped (Delete handler reported FAILED' row" >&2
  exit 1
fi
if ! grep -q 'Destroy skipped 1 entr' <<<"${DESTROY_OUT}"; then
  echo "FAIL: expected EXACTLY ONE skipped entry (the refusing custom resource)" >&2
  echo "    => a second skip means another resource could not be addressed either." >&2
  exit 1
fi
if ! grep -q 'whose delete cdkd did not confirm' <<<"${DESTROY_OUT}"; then
  echo "FAIL: the exit-2 summary did not say the delete was unconfirmed (go-to-k/cdkd#2122)" >&2
  exit 1
fi
if ! grep -q 'did not confirm the skipped resource(s) were deleted' <<<"${DESTROY_OUT}"; then
  echo "FAIL: the per-stack summary did not say the delete was unconfirmed (go-to-k/cdkd#2122)" >&2
  exit 1
fi
for FALSE_CLAIM in 'could not address' 'no delete was issued' 'Fix the physicalId' 'Repair the physicalId'; do
  if grep -qF "${FALSE_CLAIM}" <<<"${DESTROY_OUT}"; then
    echo "FAIL: destroy output says '${FALSE_CLAIM}' about a resource whose handler RAN and refused" >&2
    exit 1
  fi
done
if ! grep -q 'LEFT IN PLACE' <<<"${DESTROY_OUT}"; then
  echo "FAIL: the skip warning did not say the managed resource is left in place" >&2
  exit 1
fi
echo "    OK: the row, the summary and the warning all report the skip"

STATE_AFTER=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE_AFTER}" ]; then
  echo "FAIL: state file was deleted by a destroy that skipped a resource" >&2
  echo "    => without the record the user has neither the resource deleted nor an id to retry with." >&2
  exit 1
fi

KEPT=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg t "${CR_TYPE}" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key] | join(",")')
if [ "${KEPT}" != "${CR_LOGICAL_ID}" ]; then
  echo "FAIL: state kept '${KEPT}' for ${CR_TYPE}, expected '${CR_LOGICAL_ID}'" >&2
  printf '%s' "${STATE_AFTER}" | jq '.resources | keys' >&2
  exit 1
fi
echo "    OK: the refused custom resource is still in state as ${CR_LOGICAL_ID}"

HELD=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg cr "${CR_LOGICAL_ID}" '[.resources | keys[] | select(. != $cr)] | sort | join(",")')
OUTSIDE=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg cr "${CR_LOGICAL_ID}" '[.resources | keys[] | select(. != $cr and (startswith("DeleteRefusalHandler") | not))] | join(",")')
if [ -n "${OUTSIDE}" ]; then
  echo "FAIL: destroy kept resources the refusing custom resource does not depend on: ${OUTSIDE}" >&2
  exit 1
fi
HELD_SHAPE=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg cr "${CR_LOGICAL_ID}" '[.resources | to_entries[] | select(.key != $cr) | "\(.value.resourceType) \(.key | sub("[0-9A-F]{8}$"; ""))"] | sort | join(",")')
EXPECTED_SHAPE="AWS::IAM::Policy DeleteRefusalHandlerExtraGrants,AWS::IAM::Policy DeleteRefusalHandlerServiceRoleDefaultPolicy,AWS::IAM::Role DeleteRefusalHandlerServiceRole,AWS::Lambda::Function DeleteRefusalHandler"
if [ "${HELD_SHAPE}" != "${EXPECTED_SHAPE}" ]; then
  echo "FAIL: destroy kept '${HELD_SHAPE}' beside ${CR_LOGICAL_ID}, expected '${EXPECTED_SHAPE}'" >&2
  echo "    (go-to-k/cdkd#8756: the retry needs the handler's Lambda, role and policies)" >&2
  exit 1
fi
HELD_ROLE=$(printf '%s' "${STATE_AFTER}" \
  | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role" and (.key | startswith("DeleteRefusalHandlerServiceRole"))) | .value.physicalId][0] // empty')
HELD_POLICY_NAMES=$(printf '%s' "${STATE_AFTER}" \
  | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Policy" and (.key | startswith("DeleteRefusalHandler"))) | .value.properties.PolicyName // empty] | join(" ")')
if [ -z "${HELD_ROLE}" ] || [ "$(wc -w <<<"${HELD_POLICY_NAMES}" | tr -d ' ')" != "2" ]; then
  echo "FAIL: could not read the kept role ('${HELD_ROLE}') or both policy names ('${HELD_POLICY_NAMES}')" >&2
  exit 1
fi
HELD_COUNT=$(printf '%s' "${HELD}" | tr ',' '\n' | grep -c .)
DESTROY_TXT=$(printf '%s' "${DESTROY_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if ! grep -q "${HELD_COUNT} resource(s) not deleted because a resource that depends on them was not deleted" <<<"${DESTROY_TXT}"; then
  echo "FAIL: the summary did not count ${HELD_COUNT} blocked resource(s) (go-to-k/cdkd#8756)" >&2
  exit 1
fi
BLOCKED_LINES=$(grep -c "not deleted (${CR_LOGICAL_ID} depends on it and a re-run retries its delete)" <<<"${DESTROY_TXT}" || true)
if [ "${BLOCKED_LINES}" != "${HELD_COUNT}" ]; then
  echo "FAIL: ${BLOCKED_LINES} blocked line(s) named ${CR_LOGICAL_ID}, expected ${HELD_COUNT} (${HELD})" >&2
  exit 1
fi
if ! grep -q 'This record is a retry' <<<"${DESTROY_TXT}"; then
  echo "FAIL: the skip warning did not say the kept record is a retry (go-to-k/cdkd#8756)" >&2
  exit 1
fi
SERVICE_TOKEN=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg id "${CR_LOGICAL_ID}" '.resources[$id].properties.ServiceToken // empty')
if [ -z "${SERVICE_TOKEN}" ]; then
  echo "FAIL: the kept ${CR_LOGICAL_ID} record carries no ServiceToken" >&2
  exit 1
fi
HELD_REFUSE=$(aws lambda get-function-configuration --region "${REGION}" \
  --function-name "${SERVICE_TOKEN}" --query 'Environment.Variables.REFUSE_DELETE' --output text)
if [ "${HELD_REFUSE}" != "1" ]; then
  echo "FAIL: the kept handler ${SERVICE_TOKEN} reads REFUSE_DELETE='${HELD_REFUSE}', expected the armed '1'" >&2
  exit 1
fi
echo "    OK: the handler's Lambda, role and policies were kept (${HELD}); everything else was destroyed"

SURVIVOR=$(aws ssm get-parameter --region "${REGION}" --name "${PARAM}" \
  --query 'Parameter.Value' --output text)
if [ "${SURVIVOR}" != "${EXPECTED_STACK_ID}" ]; then
  echo "FAIL: the managed SSM parameter ${PARAM} reads '${SURVIVOR}' after the refused delete" >&2
  echo "    expected it untouched at '${EXPECTED_STACK_ID}'" >&2
  exit 1
fi
echo "    OK: ${PARAM} survived the destroy, exactly as the handler reported"

echo "==> Phase 4: disarm the kept handler out of band, then destroy again"
DISARMED=$(disarm_refusal) || { echo "FAIL: could not disarm the kept handler" >&2; exit 1; }
if [ "${DISARMED}" != "${SERVICE_TOKEN}" ]; then
  echo "FAIL: disarmed '${DISARMED}', expected the kept handler '${SERVICE_TOKEN}'" >&2
  exit 1
fi
set +e
DESTROY2_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
DESTROY2_RC=$?
set -e
printf '%s\n' "${DESTROY2_OUT}"
DESTROY2_TXT=$(printf '%s' "${DESTROY2_OUT}" | sed $'s/\033\[[0-9;]*m//g')

if [ "${DESTROY2_RC}" -ne 0 ]; then
  echo "FAIL: the retry destroy exited ${DESTROY2_RC}, expected 0 (go-to-k/cdkd#8756)" >&2
  if grep -q 'skipped (backing Lambda function is gone' <<<"${DESTROY2_TXT}"; then
    echo "    => destroy #1 deleted the handler, so the retry could not reach it." >&2
  fi
  exit 1
fi
if ! grep -q "${CR_LOGICAL_ID} (${CR_TYPE}) deleted" <<<"${DESTROY2_TXT}"; then
  echo "FAIL: the retry destroy printed no '${CR_LOGICAL_ID} (${CR_TYPE}) deleted' row" >&2
  exit 1
fi
if grep -q 'Destroy skipped ' <<<"${DESTROY2_TXT}"; then
  echo "FAIL: the retry destroy still skipped something" >&2
  exit 1
fi
echo "    OK: the retry destroy exited 0 and deleted ${CR_LOGICAL_ID}"

assert_gone "SSM parameter ${PARAM} still exists after the retry destroy (the handler never ran)" \
  aws ssm get-parameter --region "${REGION}" --name "${PARAM}"
assert_gone "kept handler ${SERVICE_TOKEN} still exists after the retry destroy" \
  aws lambda get-function --region "${REGION}" --function-name "${SERVICE_TOKEN}"
for HELD_POLICY in ${HELD_POLICY_NAMES}; do
  assert_gone "kept policy ${HELD_POLICY} still on ${HELD_ROLE} after the retry destroy" \
    aws iam get-role-policy --role-name "${HELD_ROLE}" --policy-name "${HELD_POLICY}"
done
assert_gone "kept role ${HELD_ROLE} still exists after the retry destroy" \
  aws iam get-role --role-name "${HELD_ROLE}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the retry destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: the handler deleted its parameter, and the kept Lambda, role and policies are gone"

# Do not wait for the state machine: redeploying while its name is held tests the cooldown retry.
# The bucket wait must stay.
echo "==> Phase 6: wait for the bucket name to be released (NOT the state machine)"
poll_until_gone "bucket ${AUTODELETE_BUCKET}" 40 5 \
  aws s3api head-bucket --bucket "${AUTODELETE_BUCKET}" --region "${REGION}"
echo "    OK: the bucket name is free again"

# Context only, not a verdict: the delete window can close before CreateStateMachine runs.
SM_STATUS="$(aws stepfunctions describe-state-machine --region "${REGION}" \
  --state-machine-arn "${SM_ARN}" --query 'status' --output text 2>&1 || true)"
echo "    PREMISE: DescribeStateMachine answers '${SM_STATUS}' at redeploy time"

echo "==> Phase 6: deploy again with the refusal disabled (no state-machine wait)"
# --verbose is required: withRetry's debug line is the only positive evidence that the cooldown
# was ridden out.
set +e
REDEPLOY_OUT=$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1)
REDEPLOY_RC=$?
set -e
printf '%s\n' "${REDEPLOY_OUT}"
REDEPLOY_TXT=$(printf '%s' "${REDEPLOY_OUT}" | sed $'s/\033\[[0-9;]*m//g')

if [ "${REDEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: the unarmed redeploy exited ${REDEPLOY_RC}, expected 0" >&2
  echo "    If the failure names 'State Machine is being deleted', the #2116" >&2
  echo "    name-cooldown retry regressed -- that is what this phase fences." >&2
  exit 1
fi
if ! grep -q 'Deployment completed successfully' <<<"${REDEPLOY_TXT}"; then
  echo "FAIL: the unarmed redeploy never printed 'Deployment completed successfully'" >&2
  exit 1
fi

# Non-fatal: the cooldown window depends on AWS timing. Anchor on `Retrying ` so merely logging
# the message does not count.
if grep -qE 'Retrying .*(State Machine is being deleted|StateMachineDeleting)' <<<"${REDEPLOY_TXT}"; then
  echo "    OK: COVERED -- the redeploy hit the state-machine name cooldown and"
  echo "        retried through it (issue #2116), with no wait in the fixture"
else
  echo "    INCONCLUSIVE: the redeploy succeeded, but no cooldown retry line"
  echo "        appeared, so the #2116 window had already closed by the time"
  echo "        CreateStateMachine fired (DescribeStateMachine read"
  echo "        '${SM_STATUS}' beforehand). This run PROVES the redeploy works;"
  echo "        it does NOT exercise the cooldown retry. Re-run before reading"
  echo "        this phase as coverage."
fi

LC_AFTER6="$(lc_read)" || { echo "FAIL: could not read the lifecycle configuration after phase 6" >&2; exit 1; }
LC_COUNT6="$(lc_count "${LC_AFTER6}" "${LC_RULE_ID}")"
if [ "${LC_COUNT6}" != "1" ]; then
  echo "FAIL: after the phase-6 redeploy ${STATE_BUCKET} carries ${LC_COUNT6} ${LC_RULE_ID} rules, expected 1" >&2
  exit 1
fi
if grep -q 'Added the 1-day expiration lifecycle rule' <<<"${REDEPLOY_TXT}"; then
  echo "FAIL: the phase-6 redeploy re-wrote a lifecycle rule that was already present" >&2
  exit 1
fi
# S3 refuses a duplicate-ID PUT, leaving the count at 1, so only this warning reveals a dropped
# `present` check.
if grep -q 'Could not add the 1-day expiration lifecycle rule' <<<"${REDEPLOY_TXT}"; then
  echo "FAIL: the phase-6 redeploy tried to add a lifecycle rule that was already present" >&2
  exit 1
fi
echo "    OK: the redeploy left exactly one ${LC_RULE_ID} rule and wrote nothing"

echo "cdkd integ probe" | aws s3 cp - "s3://${AUTODELETE_BUCKET}/${AUTODELETE_KEY}" \
  --region "${REGION}" >/dev/null
echo "    OK: rebuilt, and the autoDelete bucket holds an object again"

echo "==> Phase 7: clean destroy (this is the run the integ-destroy gate reads)"
set +e
DESTROY3_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
DESTROY3_RC=$?
set -e
printf '%s\n' "${DESTROY3_OUT}"
DESTROY3_TXT=$(printf '%s' "${DESTROY3_OUT}" | sed $'s/\033\[[0-9;]*m//g')

if [ "${DESTROY3_RC}" -ne 0 ]; then
  echo "FAIL: the unarmed destroy exited ${DESTROY3_RC}, expected 0" >&2
  exit 1
fi
if grep -q 'Destroy skipped ' <<<"${DESTROY3_TXT}"; then
  echo "FAIL: the unarmed destroy still skipped something" >&2
  exit 1
fi
echo "    OK: clean destroy, no skips"

EVENTS_JSON=$(node "${LOCAL_DIST}" events "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --format json) || { echo "FAIL: cdkd events failed" >&2; exit 1; }
DESTROY_RUN=$(jq -r '[.runs[] | select(.command == "destroy")][0].runId // empty' <<<"${EVENTS_JSON}")
if [ -z "${DESTROY_RUN}" ]; then
  echo "FAIL: no destroy run in cdkd events" >&2
  exit 1
fi
RUN_EVENTS=$(node "${LOCAL_DIST}" events "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --run "${DESTROY_RUN}" --format json) ||
  { echo "FAIL: cdkd events --run failed" >&2; exit 1; }
CR_DONE=$(jq '[to_entries[] | select(.value.eventType == "RESOURCE_SUCCEEDED" and .value.logicalId == "DeleteRefusalResource") | .key][0] // -1' <<<"${RUN_EVENTS}")
POLICY_START=$(jq '[to_entries[] | select(.value.eventType == "RESOURCE_STARTED" and (.value.logicalId | startswith("DeleteRefusalHandlerExtraGrants"))) | .key][0] // -1' <<<"${RUN_EVENTS}")
if [ "${CR_DONE}" -lt 0 ] || [ "${POLICY_START}" -lt 0 ]; then
  echo "FAIL: the destroy run lacks the custom resource's success (${CR_DONE}) or the policy's start (${POLICY_START})" >&2
  exit 1
fi
if [ "${POLICY_START}" -lt "${CR_DONE}" ]; then
  echo "FAIL: the handler's policy started deleting (event ${POLICY_START}) before the custom resource finished (event ${CR_DONE})" >&2
  exit 1
fi
echo "    OK: the custom resource was deleted before its handler's standalone policy (#7208)"

assert_gone "SSM parameter ${PARAM} still exists after the clean destroy (orphan)" \
  aws ssm get-parameter --region "${REGION}" --name "${PARAM}"
echo "    OK: the handler deleted its managed parameter"

assert_gone "bucket ${AUTODELETE_BUCKET} still exists after the clean destroy (orphan)" \
  aws s3api head-bucket --bucket "${AUTODELETE_BUCKET}" --region "${REGION}"
echo "    OK: CDK's autoDeleteObjects handler emptied and removed its bucket"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the clean destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "=== PASS: custom-resource provider integ (async Provider + #2054 refused delete + its"
echo "          retry on a kept handler (#8756) + #1866 StackId incl. CDK autoDeleteObjects + #2353 lifecycle"
echo "          rule + clean destroy) ==="
