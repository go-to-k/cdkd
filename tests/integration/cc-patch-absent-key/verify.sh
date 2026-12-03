#!/usr/bin/env bash
# verify.sh -- cdkd Cloud Control update of a property the read model leaves
# out (issue #7658).
#
# `AWS::SSM::PatchBaseline` goes through Cloud Control, which applies the
# update patch to the model its read handler returns. A baseline created with
# `RejectedPatches: []` reads back without the key, so cdkd's
# `replace /RejectedPatches` failed with "noSuchPath in source", where
# CloudFormation updates it. `JsonPatchGenerator.generatePatch` now sends a
# changed property as `add`.
#
# Phases:
#   1. Deploy the baseline with `RejectedPatches: []`. Assert state records it
#      on the Cloud Control route, and that the Cloud Control read model has
#      no `RejectedPatches` key (the premise: without it this run proves
#      nothing about #7658).
#   2. `cdkd diff` reports no changes.
#   3. UPDATE (CDKD_TEST_UPDATE=true): `RejectedPatches: ['kernel*']`, a new
#      description and approval delay. Assert SSM reports all three, the
#      baseline id is unchanged, and a diff under the same mode is clean.
#   4. Destroy. Assert the baseline and the state file are gone.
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

STACK="CdkdCcPatchAbsentKey"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOGICAL="Baseline"
BASELINE_NAME="${STACK}-pb"
DIFF_LOG="${TMPDIR:-/tmp}/cdkd-7658-diff.$$.log"

CLEANED_UP=0
PRE_RUN=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DIFF_LOG}"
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
  # A deploy that failed before state recorded the baseline leaves an id
  # nothing here knows, so it is found by its fixed name. The account is
  # shared and a peer may be running this fixture, so the pre-run pass only
  # reports a match and stops.
  LEFT_BY_NAME=""
  case "${STACK}" in
    CdkdCcPatch?*)
      if SWEPT_IDS="$(aws ssm describe-patch-baselines --region "${REGION}" \
        --filters "Key=OWNER,Values=Self" "Key=NAME_PREFIX,Values=${BASELINE_NAME}" \
        --query "BaselineIdentities[?BaselineName=='${BASELINE_NAME}'].BaselineId" --output text 2>&1)"; then
        for id in ${SWEPT_IDS}; do
          [ "${id}" = "None" ] && continue
          if [ "${PRE_RUN}" = "1" ]; then
            LEFT_BY_NAME="${LEFT_BY_NAME} baseline:${id}"
          else
            aws ssm delete-patch-baseline --baseline-id "${id}" --region "${REGION}" >/dev/null 2>&1 ||
              echo "WARN: could not delete patch baseline ${id}" >&2
          fi
        done
      else
        echo "WARN: could not list patch baselines named ${BASELINE_NAME}: ${SWEPT_IDS}" >&2
      fi
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' does not match CdkdCcPatch?*" >&2
      ;;
  esac
  # The state is the only record of what a failed `state destroy` left behind.
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and the baseline of ${STACK} may remain" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
  if [ -n "${LEFT_BY_NAME}" ]; then
    echo "FAIL: ${STACK} patch baselines exist before this run, possibly a peer's live run:${LEFT_BY_NAME}" >&2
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
PRE_RUN=0
CLEANED_UP=0

read_state() { # $1 = python expression over `s` (the state fetched into STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
baseline_field() { # usage: baseline_field <id> <query>; strict, no fallback
  aws ssm get-patch-baseline --baseline-id "$1" --region "${REGION}" --query "$2" --output json
}
assert_clean_diff() { # $1 = phase label; runs under the caller's CDKD_TEST_UPDATE
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1
  # cdkd's own line (src/cli/commands/diff.ts), naming this stack.
  if ! grep -qF "No changes detected for stack ${STACK}" "${DIFF_LOG}"; then
    echo "FAIL: diff $1 is not clean. Tail:" >&2
    tail -20 "${DIFF_LOG}" >&2
    exit 1
  fi
}

# --- Phase 1: deploy --------------------------------------------------------
echo "==> Phase 1: deploy (RejectedPatches: [])"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
BASELINE_ID="$(read_state "s['resources']['${LOGICAL}']['physicalId']")"
ROUTE="$(read_state "s['resources']['${LOGICAL}'].get('provisionedBy', '')")"
case "${BASELINE_ID}" in
  pb-*) ;;
  *) echo "FAIL: ${LOGICAL} physicalId '${BASELINE_ID}' is not a patch baseline id" >&2; exit 1 ;;
esac
[ "${ROUTE}" = "cc-api" ] ||
  { echo "FAIL: ${LOGICAL} provisionedBy='${ROUTE}', expected cc-api (the path #7658 is about)" >&2; exit 1; }

# The premise: the Cloud Control read model leaves the empty list out. If AWS
# ever returns it, a `replace` would work too and this run proves nothing.
MODEL="$(aws cloudcontrol get-resource --type-name AWS::SSM::PatchBaseline --identifier "${BASELINE_ID}" \
  --region "${REGION}" --query ResourceDescription.Properties --output text)"
if printf '%s' "${MODEL}" | python3 -c "import json, sys; sys.exit(0 if 'RejectedPatches' in json.load(sys.stdin) else 1)"; then
  echo "FAIL [premise]: the Cloud Control read model now holds RejectedPatches, so this fixture no longer exercises #7658: ${MODEL}" >&2
  exit 1
fi
echo "    ${BASELINE_ID} on the Cloud Control route; its read model has no RejectedPatches"

# --- Phase 2: diff is clean -------------------------------------------------
echo "==> Phase 2: diff (expect no changes)"
# Empty rather than unset: a function call cannot take `env -u`, and the stack
# only updates when the value is exactly `true`.
CDKD_TEST_UPDATE= assert_clean_diff "after the create"
echo "    diff reports no changes"

# --- Phase 3: UPDATE --------------------------------------------------------
echo "==> Phase 3: update (RejectedPatches: [] -> ['kernel*'])"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
BASELINE_ID_AFTER="$(read_state "s['resources']['${LOGICAL}']['physicalId']")"
[ "${BASELINE_ID_AFTER}" = "${BASELINE_ID}" ] ||
  { echo "FAIL: ${LOGICAL} physicalId changed across the update ('${BASELINE_ID}' -> '${BASELINE_ID_AFTER}')" >&2; exit 1; }
REJECTED="$(baseline_field "${BASELINE_ID}" RejectedPatches | python3 -c "import json, sys; print(json.load(sys.stdin))")"
DESCRIPTION="$(baseline_field "${BASELINE_ID}" Description | python3 -c "import json, sys; print(json.load(sys.stdin))")"
DELAY="$(baseline_field "${BASELINE_ID}" 'ApprovalRules.PatchRules[0].ApproveAfterDays')"
[ "${REJECTED}" = "['kernel*']" ] ||
  { echo "FAIL [#7658]: RejectedPatches is ${REJECTED}, expected ['kernel*']" >&2; exit 1; }
[ "${DESCRIPTION}" = "cdkd integ baseline v2" ] ||
  { echo "FAIL: Description is '${DESCRIPTION}', expected 'cdkd integ baseline v2'" >&2; exit 1; }
[ "${DELAY}" = "14" ] ||
  { echo "FAIL: ApproveAfterDays is '${DELAY}', expected 14" >&2; exit 1; }
echo "    ${BASELINE_ID} updated in place: RejectedPatches ['kernel*'], v2 description, 14 days"

CDKD_TEST_UPDATE=true assert_clean_diff "after the update"
echo "    diff under the update mode reports no changes"

# --- Phase 4: destroy -------------------------------------------------------
echo "==> Phase 4: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "patch baseline ${BASELINE_ID} still exists after destroy" \
  aws ssm get-patch-baseline --baseline-id "${BASELINE_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — a Cloud Control patch baseline's empty RejectedPatches was updated in place, destroy left nothing"
