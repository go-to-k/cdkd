#!/usr/bin/env bash
# verify.sh — `cdkd deploy --require-approval` with a nested stack against real
# AWS (issue #7312).
#
# A parent with two SSM parameters and a nested stack (see
# lib/nested-approval-order-stack.ts): `Input` feeds the nested stack's
# parameter, `Marker` is a sibling the nested stack does not wait on. In v2
# every value changes and the nested stack's role policy gains a statement,
# which broadens. Every command runs with stdin closed (no terminal):
#   1. deploy v1; refuse an unapproved parent-side UpdateReplacePolicy
#      change even when the sibling marker update is allowed;
#      1c. a change only inside the nested stack, allowed by --allow-change:
#      `diff --recursive --fail-on=any-change` passes and the deploy asks
#      nothing; without --recursive the diff still fails (#8589);
#   2. v2 under --require-approval=broadening --no-rollback: the nested stack
#      refuses, `Marker` is untouched (before the fix it was updated while the
#      nested stack asked, and kept), `Input` ran first (the nested stack's
#      plan reads it) and the role policy is unchanged;
#      2b. `cdkd rollback --revert-failed` reverts `Input` and skips the
#      nested row, which changed nothing (#8256);
#      2c. a NEW nested stack refuses the same way: no journal, no advice;
#   3. the same with the automatic rollback: `Marker` is still untouched, no
#      revert is advised, and `--revert-failed` has nothing to fail on;
#   4. `--yes` deploys v2: `Marker`, `Input` and the policy all move;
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

STACK="CdkdNestedApprovalOrderExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ROLE="cdkd-integ-7312-child"
EXTRA_ROLE="cdkd-integ-8256-extra"
INPUT="/cdkd-integ-7312/input"
MARKER="/cdkd-integ-7312/marker"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-7312-nested-approval.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${LOG}"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # By name, for what a failed run left outside any state record.
  for p in $(aws iam list-role-policies --role-name "${ROLE}" --query 'PolicyNames' --output text 2>/dev/null); do
    aws iam delete-role-policy --role-name "${ROLE}" --policy-name "${p}" >/dev/null 2>&1
  done
  aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1 || true
  for p in $(aws iam list-role-policies --role-name "${EXTRA_ROLE}" --query 'PolicyNames' --output text 2>/dev/null); do
    aws iam delete-role-policy --role-name "${EXTRA_ROLE}" --policy-name "${p}" >/dev/null 2>&1
  done
  aws iam delete-role --role-name "${EXTRA_ROLE}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${INPUT}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${MARKER}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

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

expect_param() { # usage: expect_param <name> <value>
  local got
  got="$(aws ssm get-parameter --name "$1" --query 'Parameter.Value' --output text)" || return 1
  if [ "${got}" != "$2" ]; then
    echo "FAIL: parameter $1 is '${got}', expected '$2'" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

# Every inline policy document on the nested stack's role, as AWS holds it.
role_policies() {
  local names
  names="$(aws iam list-role-policies --role-name "${ROLE}" --query 'PolicyNames' --output text)" || return 1
  for p in ${names}; do
    aws iam get-role-policy --role-name "${ROLE}" --policy-name "${p}" \
      --query 'PolicyDocument' --output json || return 1
  done
}

expect_policy() { # usage: expect_policy present|absent <action>
  local docs
  docs="$(role_policies)" || return 1
  if [ -z "${docs}" ]; then
    echo "FAIL: no inline policy found on ${ROLE}" >&2
    exit 1
  fi
  if grep -qF -- "$2" <<<"${docs}"; then
    [ "$1" = present ] && return 0
  else
    [ "$1" = absent ] && return 0
  fi
  echo "FAIL: ${ROLE}'s policy: $2 expected $1" >&2
  printf '%s\n' "${docs}" >&2
  exit 1
}

unset CDKD_TEST_UPDATE
REFUSAL="requires approval (--require-approval=broadening), but stdin is not interactive"

echo "==> Phase 1: deploy v1"
run_cdkd deploy "${STACK}"
expect_rc 0 "first deploy"
expect_param "${INPUT}" input-v1
expect_param "${MARKER}" marker-v1
expect_policy present sqs:GetQueueUrl
expect_policy absent s3:GetObject

echo "==> Phase 1b: the parent must approve a nested resource attribute"
CDKD_TEST_UPDATE=policy run_cdkd deploy "${STACK}" --require-approval=any-change \
  --allow-change 'AWS::SSM::Parameter#Value'
expect_rc 1 "allowing Marker must not allow a nested UpdateReplacePolicy change"
expect_log "requires approval (--require-approval=any-change), but stdin is not interactive"
expect_log "${STACK}/Marker#Value (allowed by"
expect_param "${MARKER}" marker-v1

echo "==> Phase 1c: diff --recursive passes a nested row whose child changes are all allowed (#8589)"
ALLOW_DESC='AWS::IAM::Role#Description'
CDKD_TEST_UPDATE=child run_cdkd diff "${STACK}" --recursive --fail-on=any-change \
  --allow-change "${ALLOW_DESC}"
expect_log "${STACK}/Child/ChildRole#Description (allowed by"
expect_rc 0 "every change inside the nested stack is allowed"
# Without --recursive the diff cannot see inside the child: the row still counts.
CDKD_TEST_UPDATE=child run_cdkd diff "${STACK}" --fail-on=any-change --allow-change "${ALLOW_DESC}"
expect_rc 1 "a non-recursive diff keeps the nested-stack row"
# The deploy agrees with the recursive diff: it asks nothing.
CDKD_TEST_UPDATE=child run_cdkd deploy "${STACK}" --require-approval=any-change \
  --allow-change "${ALLOW_DESC}"
expect_rc 0 "the deploy approves the same allowed changes without asking"
expect_log "${STACK}/Child/ChildRole#Description (allowed by"
DESC="$(aws iam get-role --role-name "${ROLE}" --query 'Role.Description' --output text)"
if [ "${DESC}" != "input-v1 (child)" ]; then
  echo "FAIL: ${ROLE}'s description is '${DESC}', expected 'input-v1 (child)'" >&2
  exit 1
fi
# Back to v1, so the later phases start from the stack they assume.
unset CDKD_TEST_UPDATE
run_cdkd deploy "${STACK}"
expect_rc 0 "redeploy v1 after Phase 1c"

echo "==> Phase 2: the nested stack refuses under --no-rollback; Marker is untouched"
CDKD_TEST_UPDATE=v2 run_cdkd deploy "${STACK}" --require-approval=broadening --no-rollback
expect_rc 1 "v2 deploy refused by the nested stack"
expect_log "${STACK}~Child"
expect_log "${REFUSAL}"
expect_param "${MARKER}" marker-v1
# The nested stack's parameter is read before it asks.
expect_param "${INPUT}" input-v2
expect_policy absent s3:GetObject

echo "==> Phase 2b: cdkd rollback --revert-failed reverts Input and skips the refused nested row (#8256)"
run_cdkd rollback "${STACK}" --revert-failed --yes
expect_rc 0 "rollback --revert-failed after the nested refusal"
expect_log "left nothing to revert"
if grep -qF -- "its revert will FAIL" "${LOG}"; then
  echo "FAIL: the plan still previews a child replay for the refused nested row (#8256)" >&2
  cat "${LOG}" >&2
  exit 1
fi
expect_param "${INPUT}" input-v1
expect_param "${MARKER}" marker-v1

echo "==> Phase 2c: a NEW nested stack refuses: nothing is journaled or advised (#8256)"
CDKD_TEST_UPDATE=extra run_cdkd deploy "${STACK}" --require-approval=broadening
expect_rc 1 "a new nested stack refused"
expect_log "${STACK}~Extra"
expect_log "${REFUSAL}"
if grep -qF -- "--revert-failed" "${LOG}" || grep -qF -- "delete it manually" "${LOG}"; then
  echo "FAIL: a refused new nested stack is pointed at a revert or a manual delete (#8256)" >&2
  cat "${LOG}" >&2
  exit 1
fi
assert_gone "a refused new nested stack left a rollback journal (#8256)" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/rollback-journal.json"
# ...and created nothing: neither its role nor a record of the nested stack.
assert_gone "the refused new nested stack created ${EXTRA_ROLE} (#8256)" \
  aws iam get-role --role-name "${EXTRA_ROLE}"
EXTRA_KEYS="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}~Extra" \
  --query 'Contents[?ends_with(Key, `/state.json`)].Key' --output text)" || exit 1
if [ -n "${EXTRA_KEYS}" ] && [ "${EXTRA_KEYS}" != "None" ]; then
  echo "FAIL: the refused new nested stack left a state record: ${EXTRA_KEYS} (#8256)" >&2
  exit 1
fi
expect_param "${MARKER}" marker-v1

echo "==> Phase 3: the same with the automatic rollback"
CDKD_TEST_UPDATE=v2 run_cdkd deploy "${STACK}" --require-approval=broadening
expect_rc 1 "v2 deploy refused by the nested stack, rolled back"
expect_log "${REFUSAL}"
# The refusal changed nothing, so no revert is advised (#8256); the refusal
# line asserted above shows this run reached the nested stack's question.
if grep -qF -- "--revert-failed" "${LOG}" || grep -qF -- "delete it manually" "${LOG}"; then
  echo "FAIL: a refused nested stack is pointed at a revert (#8256)" >&2
  cat "${LOG}" >&2
  exit 1
fi
expect_param "${MARKER}" marker-v1
expect_policy absent s3:GetObject
run_cdkd rollback "${STACK}" --revert-failed --yes
expect_rc 0 "rollback --revert-failed after the rolled-back nested refusal"
# The refused row's failed-only segment is what it replays, and skips.
expect_log "left nothing to revert"

echo "==> Phase 4: --yes deploys v2"
CDKD_TEST_UPDATE=v2 run_cdkd deploy "${STACK}" --require-approval=broadening --yes
expect_rc 0 "v2 deploy with --yes"
expect_param "${INPUT}" input-v2
expect_param "${MARKER}" marker-v2
expect_policy present s3:GetObject

echo "==> Phase 5: destroy"
CDKD_TEST_UPDATE=v2 node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "role ${ROLE} still exists after destroy" \
  aws iam get-role --role-name "${ROLE}"
assert_gone "parameter ${INPUT} still exists after destroy" \
  aws ssm get-parameter --name "${INPUT}"
assert_gone "parameter ${MARKER} still exists after destroy" \
  aws ssm get-parameter --name "${MARKER}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — deploy --require-approval holds a parent's rows until its nested stack has asked"
