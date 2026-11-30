#!/usr/bin/env bash
# verify.sh — cdkd template `Rules` assertion refusal integ (issue #7438).
#
# CloudFormation evaluates a template's `Rules` before it touches any
# resource; cdkd used to skip the section and deploy a stack its rule forbade.
#
# Phases:
#   1. Fresh stack, CDKD_TEST_RULE=top (parent Stage defaults to `blocked`):
#      deploy refused naming StageGuard and its description; neither SSM
#      parameter exists and no state or lock was written.
#   1b. Fresh stack, CDKD_TEST_RULE=constraint (Size defaults under its
#      MinValue): refused naming Size; still nothing created.
#   2. Clean deploy: the InThisRegion rule (Fn::Contains over Ref AWS::Region)
#      passes, both parameters exist (top=dev, child=ok).
#   3. Deployed stack, CDKD_TEST_RULE=nested (the parent passes `blocked` to
#      the nested child): refused naming the child's ChildGuard; the child's
#      parameter is still `ok`.
#   3b. CDKD_TEST_RULE=nested-constraint (the parent passes a value outside
#      ChildStage's AllowedValues): refused, the child's parameter still `ok`.
#   4. Destroy; both parameters and every state file are gone.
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

STACK="CdkdTemplateRules"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TOP="/cdkd/template-rules/top"
CHILD="/cdkd/template-rules/child"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
RULE_SENTINEL="a template rule's failed assertion before creating anything"
CONSTRAINT_SENTINEL="violates its constraints before creating anything"
LOG="$(mktemp)"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameters --names "${TOP}" "${CHILD}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  rm -f "${LOG}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup
LOG="$(mktemp)"

param_value() { # usage: param_value <name>
  aws ssm get-parameter --name "$1" --region "${REGION}" --query Parameter.Value --output text
}

# The refusal names the rule (or parameter) and its reason. The closing
# sentence is the sentinel: a deploy that failed for another reason lacks it.
assert_refused() { # usage: assert_refused <phase> <mode> <expected line> <sentinel>
  local phase="$1" mode="$2" expected="$3" sentinel="$4" rc=0
  CDKD_TEST_RULE="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG}" 2>&1 || rc=$?
  if [ "${rc}" -eq 0 ]; then
    cat "${LOG}" >&2
    echo "FAIL: ${phase}: a deploy CloudFormation refuses (${mode}) SUCCEEDED" >&2
    exit 1
  fi
  if ! grep -qF "${sentinel}" "${LOG}"; then
    cat "${LOG}" >&2
    echo "FAIL: ${phase}: deploy failed (rc=${rc}) but not with the expected refusal" >&2
    exit 1
  fi
  if ! grep -qF "${expected}" "${LOG}"; then
    cat "${LOG}" >&2
    echo "FAIL: ${phase}: the refusal did not say '${expected}'" >&2
    exit 1
  fi
  echo "    ${phase}: refused (rc=${rc}): ${expected}"
}

# --- Phase 1: top-level rule on a fresh stack -------------------------------
echo "==> Phase 1: a failing top-level rule refuses a fresh deploy"
assert_refused "Phase 1" top 'Rule StageGuard: assertion error: Stage must not be blocked' "${RULE_SENTINEL}"
assert_gone "Phase 1: ${TOP} exists after a refused deploy" aws ssm get-parameter --name "${TOP}" --region "${REGION}"
assert_gone "Phase 1: ${CHILD} exists after a refused deploy" aws ssm get-parameter --name "${CHILD}" --region "${REGION}"
assert_gone "Phase 1: state file written by a refused deploy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "Phase 1: lock left behind by a refused deploy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/lock.json"
echo "    nothing created, no state written, lock released"

echo "==> Phase 1b: a default under its MinValue refuses a fresh deploy"
assert_refused "Phase 1b" constraint "Parameter 'Size' must be a number not less than 1" "${CONSTRAINT_SENTINEL}"
assert_gone "Phase 1b: ${TOP} exists after a refused deploy" aws ssm get-parameter --name "${TOP}" --region "${REGION}"
assert_gone "Phase 1b: state file written by a refused deploy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

# --- Phase 2: clean deploy (positive control) -------------------------------
echo "==> Phase 2: every rule holds, including the Ref AWS::Region one"
env -u CDKD_TEST_RULE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
TOP2="$(param_value "${TOP}")"
CHILD2="$(param_value "${CHILD}")"
[ "${TOP2}" = "dev" ] || { echo "FAIL: Phase 2: expected ${TOP}=dev, got '${TOP2}'" >&2; exit 1; }
[ "${CHILD2}" = "ok" ] || { echo "FAIL: Phase 2: expected ${CHILD}=ok, got '${CHILD2}'" >&2; exit 1; }
echo "    ${TOP}=${TOP2} ${CHILD}=${CHILD2}"

# --- Phase 3: nested child's rule on the deployed stack ---------------------
echo "==> Phase 3: a failing rule in the nested child refuses the update"
assert_refused "Phase 3" nested 'Rule ChildGuard: assertion error: Child stage must not be blocked' "${RULE_SENTINEL}"
CHILD3="$(param_value "${CHILD}")"
[ "${CHILD3}" = "ok" ] || { echo "FAIL: Phase 3: ${CHILD} changed to '${CHILD3}' by a refused deploy" >&2; exit 1; }
echo "    ${CHILD} still ok"

echo "==> Phase 3b: a value the parent passes outside the child's AllowedValues refuses the update"
assert_refused "Phase 3b" nested-constraint "Parameter 'ChildStage' must be one of AllowedValues" "${CONSTRAINT_SENTINEL}"
CHILD3B="$(param_value "${CHILD}")"
[ "${CHILD3B}" = "ok" ] || { echo "FAIL: Phase 3b: ${CHILD} changed to '${CHILD3B}' by a refused deploy" >&2; exit 1; }
echo "    ${CHILD} still ok"

# --- Phase 4: destroy --------------------------------------------------------
echo "==> Phase 4: destroy"
env -u CDKD_TEST_RULE node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "${TOP} still exists after destroy" aws ssm get-parameter --name "${TOP}" --region "${REGION}"
assert_gone "${CHILD} still exists after destroy" aws ssm get-parameter --name "${CHILD}" --region "${REGION}"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
# Nested children keep their own record at `cdkd/<Stack>~<Child>/`.
LEFT="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}~" \
  --query "Contents[?ends_with(Key, 'state.json')].Key" --output text)"
if [ -n "${LEFT}" ] && [ "${LEFT}" != "None" ]; then
  echo "FAIL: nested child state left after destroy: ${LEFT}" >&2
  exit 1
fi
echo "    parameters and state removed"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — template Rules: top-level refusal on a fresh stack (nothing created), Ref AWS::Region rule passes, parameter-constraint refusals (top default + parent-passed child value), nested child refusal on a deployed stack (value intact), clean destroy, 6 phases passed"
