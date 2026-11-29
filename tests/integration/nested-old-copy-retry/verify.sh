#!/usr/bin/env bash
# verify.sh — a nested stack's old copy a deploy could not delete is retried
# by the next deploy, though no template changed (issue #7243).
#
#   1. baseline deploy: Root -> Child (role child-role-a) -> Grand (role
#      grand-role-a); each old role is then added to an instance profile
#      created outside the stack, so IAM refuses its delete;
#   2. rename both roles (create-first replacements): the deploy succeeds with
#      exit 0 and a warning per role, both old roles stay live and in their stacks'
#      `supersededResources`, and each nested-stack row records them pending
#      (`cdkd:PendingChildDeletes`: 2 on the root's Child row, the child's own
#      plus the grandchild's; 1 on the child's Grand row);
#   3. the profiles release the roles; the SAME template again: `cdkd diff`
#      lists both old copies, and the deploy deletes both, drops them from
#      state and clears both pending counts (before #7243 every row diffed
#      NO_CHANGE, no child engine ran, and both old roles stayed);
#   4. the same template once more: nothing pending, so nothing changes;
#   5. destroy.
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

STACK="CdkdNestedOldCopyRetryExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_A="cdkd-integ-7243-child-role-a"
CHILD_B="cdkd-integ-7243-child-role-b"
GRAND_A="cdkd-integ-7243-grand-role-a"
GRAND_B="cdkd-integ-7243-grand-role-b"
CHILD_PROFILE="cdkd-integ-7243-child-profile"
GRAND_PROFILE="cdkd-integ-7243-grand-profile"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-7243-nested-old-copy.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

# Removes each profile's roles, then the profile (both created outside the stack).
release_profiles() {
  local p r
  for p in "${CHILD_PROFILE}" "${GRAND_PROFILE}"; do
    for r in "${CHILD_A}" "${GRAND_A}"; do
      aws iam remove-role-from-instance-profile --instance-profile-name "${p}" --role-name "${r}" >/dev/null 2>&1 || true
    done
  done
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${LOG}"
  release_profiles
  for p in "${CHILD_PROFILE}" "${GRAND_PROFILE}"; do
    aws iam delete-instance-profile --instance-profile-name "${p}" >/dev/null 2>&1 || true
  done
  # By name: an old copy a failed phase left may be in no state record.
  for r in "${CHILD_A}" "${CHILD_B}" "${GRAND_A}" "${GRAND_B}"; do
    aws iam delete-role --role-name "${r}" >/dev/null 2>&1 || true
  done
  for prefix in $(aws s3api list-objects-v2 --bucket "${STATE_BUCKET:-}" --prefix "cdkd/${STACK}" \
    --query 'Contents[].Key' --output text 2>/dev/null | tr '\t' '\n' | grep -E "^cdkd/${STACK}(~[^/]+)*/${REGION}/(state|lock|rollback-journal)\.json$"); do
    aws s3 rm "s3://${STATE_BUCKET:-}/${prefix}" >/dev/null 2>&1 || true
  done
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

cleanup
CLEANED_UP=0

# Runs a cdkd command with stdin closed (no terminal), capturing its exit code
# into RC and its combined output into ${LOG}.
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

expect_log_count() { # usage: expect_log_count <count> <fixed string>
  local n
  n="$(grep -cF -- "$2" "${LOG}" || true)"
  if [ "${n}" != "$1" ]; then
    echo "FAIL: expected $1 line(s) with: $2 (got ${n})" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

role_exists() {
  aws iam get-role --role-name "$1" --query 'Role.RoleName' --output text >/dev/null
}

fetch_state() { # usage: fetch_state <stackName>
  aws s3 cp "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/state.json" -
}

# The logical id of the one nested-stack row in a state document.
nested_row() {
  jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::CloudFormation::Stack") | .key] | if length == 1 then .[0] else error("expected one nested-stack row") end'
}

superseded_ids() {
  jq -r '[(.supersededResources // [])[] | .state.physicalId] | sort | join(",")'
}

pending_of() { # usage: pending_of <logicalId>  (stdin: state)
  jq -r --arg id "$1" '.resources[$id].properties["cdkd:PendingChildDeletes"] // "none"'
}

assert_eq() { # usage: assert_eq <what> <expected> <actual>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1: expected '$2', got '$3'" >&2
    exit 1
  fi
}

echo "==> Phase 1: baseline deploy, then outside instance profiles hold the roles"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
role_exists "${CHILD_A}"
role_exists "${GRAND_A}"
ROOT_JSON="$(fetch_state "${STACK}")"
CHILD_ROW="$(nested_row <<<"${ROOT_JSON}")"
CHILD="${STACK}~${CHILD_ROW}"
CHILD_JSON="$(fetch_state "${CHILD}")"
GRAND_ROW="$(nested_row <<<"${CHILD_JSON}")"
GRAND="${CHILD}~${GRAND_ROW}"
fetch_state "${GRAND}" >/dev/null
aws iam create-instance-profile --instance-profile-name "${CHILD_PROFILE}" >/dev/null
aws iam create-instance-profile --instance-profile-name "${GRAND_PROFILE}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${CHILD_PROFILE}" --role-name "${CHILD_A}"
aws iam add-role-to-instance-profile --instance-profile-name "${GRAND_PROFILE}" --role-name "${GRAND_A}"

echo "==> Phase 2: rename both roles; the old copies' deletes are refused"
CDKD_TEST_UPDATE=rename run_cdkd deploy "${STACK}" --yes
# A kept old copy warns and the deploy still succeeds (superseded-retry.ts).
expect_rc 0 "deploy whose old-copy deletes IAM refuses"
expect_log_count 2 "Failed to delete old resource Role"
# Sentinel: the same line's tail, so a reworded line fails here.
expect_log_count 2 "of this stack retries the delete, and"
role_exists "${CHILD_B}"
role_exists "${GRAND_B}"
role_exists "${CHILD_A}"
role_exists "${GRAND_A}"
ROOT_JSON="$(fetch_state "${STACK}")"
CHILD_JSON="$(fetch_state "${CHILD}")"
GRAND_JSON="$(fetch_state "${GRAND}")"
assert_eq "child keeps its old role" "${CHILD_A}" "$(superseded_ids <<<"${CHILD_JSON}")"
assert_eq "grandchild keeps its old role" "${GRAND_A}" "$(superseded_ids <<<"${GRAND_JSON}")"
assert_eq "#7243: the root's Child row records both old copies pending" \
  "2" "$(pending_of "${CHILD_ROW}" <<<"${ROOT_JSON}")"
assert_eq "#7243: the child's Grand row records the grandchild's old copy pending" \
  "1" "$(pending_of "${GRAND_ROW}" <<<"${CHILD_JSON}")"

echo "==> Phase 3: the profiles release the roles; the same template again"
release_profiles
# IAM is eventually consistent: let the removals reach DeleteRole.
sleep 15
# `--recursive`: a plain diff stops at the top-level rows, as `cdk diff` does.
CDKD_TEST_UPDATE=rename run_cdkd diff "${STACK}" --recursive
expect_rc 0 "diff over the pending old copies"
expect_log_count 2 "old resource(s) an earlier deploy replaced, to delete: Role"
# Sentinel: the line's count prefix, independent of the logical id.
expect_log_count 2 "1 old resource(s) an earlier deploy replaced"
CDKD_TEST_UPDATE=rename run_cdkd deploy "${STACK}" --yes
expect_rc 0 "unchanged redeploy that retries the old copies"
assert_gone "#7243: old copy ${CHILD_A} survived the retrying deploy" \
  aws iam get-role --role-name "${CHILD_A}"
assert_gone "#7243: old copy ${GRAND_A} survived the retrying deploy" \
  aws iam get-role --role-name "${GRAND_A}"
role_exists "${CHILD_B}"
role_exists "${GRAND_B}"
ROOT_JSON="$(fetch_state "${STACK}")"
CHILD_JSON="$(fetch_state "${CHILD}")"
GRAND_JSON="$(fetch_state "${GRAND}")"
assert_eq "child's superseded list" "" "$(superseded_ids <<<"${CHILD_JSON}")"
assert_eq "grandchild's superseded list" "" "$(superseded_ids <<<"${GRAND_JSON}")"
assert_eq "the root's Child row has nothing pending" "none" "$(pending_of "${CHILD_ROW}" <<<"${ROOT_JSON}")"
assert_eq "the child's Grand row has nothing pending" "none" "$(pending_of "${GRAND_ROW}" <<<"${CHILD_JSON}")"

echo "==> Phase 4: the same template once more: nothing left to do"
CDKD_TEST_UPDATE=rename run_cdkd deploy "${STACK}" --yes
expect_rc 0 "unchanged redeploy"
expect_log "No changes detected"
# Sentinel: the same line's tail.
expect_log "Stack is up to date."

echo "==> Phase 5: destroy"
CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "role ${CHILD_B} still exists after destroy" \
  aws iam get-role --role-name "${CHILD_B}"
assert_gone "role ${GRAND_B} still exists after destroy" \
  aws iam get-role --role-name "${GRAND_B}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "state file of ${CHILD} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${CHILD}/${REGION}/state.json"
assert_gone "state file of ${GRAND} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${GRAND}/${REGION}/state.json"
for p in "${CHILD_PROFILE}" "${GRAND_PROFILE}"; do
  aws iam delete-instance-profile --instance-profile-name "${p}"
done

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — a nested stack's old copy a deploy could not delete is retried by an unchanged redeploy"
