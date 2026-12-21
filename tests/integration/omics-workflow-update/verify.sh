#!/usr/bin/env bash
# go-to-k/cdkd#8798: an Omics workflow and workflow version whose WDL input has
# no description, on the Cloud Control route: every Cloud Control patch is
# refused over the read model's empty ParameterTemplate.s.Description, which sits
# under the create-only ParameterTemplate. The empty-member retry must not re-send
# without it (that re-send was NotUpdatable and printed false replacement
# advice): phase 2's deploy fails once, with the cause, and AWS is unchanged.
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

STACK=CdkdOmicsWorkflowUpdateExample
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET}"
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build cdkd first (${LOCAL_DIST})" >&2; exit 1; }
unset CDKD_TEST_PHASE
assert_gone "refusing to reuse existing state" aws s3api head-object --bucket "$STATE_BUCKET" --key "$STATE_KEY"
assert_gone "stack is locked" aws s3api head-object --bucket "$STATE_BUCKET" --key "cdkd/$STACK/$REGION/lock.json"

WF=""
# The workflow name carries this run's token, so the sweep below deletes only this run's workflow.
export CDKD_RUN_TOKEN="r$(date +%s)$$"
cleanup() {
  if [ "${CLEANED_UP:-0}" = 1 ]; then return 0; fi
  CLEANED_UP=1
  echo "==> Cleaning up test stack"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes || echo "WARN: check remaining stack resources" >&2
  # This run's workflow, if state no longer tracks it (a failed create).
  local id
  for id in $(aws omics list-workflows --name "${STACK}-wf-${CDKD_RUN_TOKEN}" --output json 2>/dev/null |
    jq -r --arg n "${STACK}-wf-${CDKD_RUN_TOKEN}" '.items[]? | select(.name == $n) | .id'); do
    case "${id}" in
      [0-9]*)
        aws omics delete-workflow-version --workflow-id "${id}" --version-name v1 2>/dev/null || true
        aws omics delete-workflow --id "${id}" || echo "WARN: delete workflow ${id} by hand" >&2
        ;;
      *) echo "WARN: teardown sweep refused for unexpected workflow id" >&2 ;;
    esac
  done
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

LOG="$(mktemp)"
deploy() { # $1 = phase
  export CDKD_TEST_PHASE="$1"
  if ! node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${LOG}" 2>&1; then
    tail -40 "${LOG}" >&2
    echo "FAIL: phase $1 deploy failed" >&2
    exit 1
  fi
}
state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
wf() { aws omics get-workflow --id "${WF}" --output json; }
wfv() { aws omics get-workflow-version --workflow-id "${WF}" --version-name v1 --output json; }
expect() { # $1 = label, $2 = actual, $3 = expected
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
}
tags_of() { jq -cS '.tags // {} | with_entries(select(.key | startswith("aws:") | not))'; }

echo "==> Phase 1: create the workflow and its version through Cloud Control"
deploy 1
STATE_1="$(state)"
WF="$(jq -er '.outputs.WorkflowId' <<<"${STATE_1}")"
WFV_ARN="$(jq -er '.outputs.VersionArn' <<<"${STATE_1}")"
for id in Wf WfV; do
  expect "${id} provisionedBy" "$(jq -r --arg l "${id}" '.resources[$l].provisionedBy // "<absent>"' <<<"${STATE_1}")" cc-api
done
# The premise: the read model holds the empty parameter description Cloud Control's schema refuses.
for pair in "AWS::Omics::Workflow ${WF}" "AWS::Omics::WorkflowVersion ${WFV_ARN}"; do
  set -- ${pair}
  MODEL="$(aws cloudcontrol get-resource --type-name "$1" --identifier "$2" --query ResourceDescription.Properties --output text)" ||
    { echo "FAIL: cannot read $1 through Cloud Control" >&2; exit 1; }
  jq -e '.ParameterTemplate.s | has("Description") and .Description == ""' <<<"${MODEL}" >/dev/null ||
    { echo "FAIL: premise gone: $1's read model no longer holds ParameterTemplate.s.Description \"\"" >&2; exit 1; }
done
for read in wf wfv; do
  expect "phase 1 ${read} description" "$(${read} | jq -r .description)" d1
  expect "phase 1 ${read} tags" "$(${read} | tags_of)" '{"gone":"x","k":"v"}'
done

echo "==> Phase 2: a Description and Tags change is refused once, with the cause"
export CDKD_TEST_PHASE=2
if node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${LOG}" 2>&1; then
  echo "FAIL: phase 2 deploy succeeded; Cloud Control was expected to refuse it" >&2
  exit 1
fi
grep -q 'ParameterTemplate/s/Description' "${LOG}" ||
  { tail -40 "${LOG}" >&2; echo "FAIL: premise gone: the refusal no longer names ParameterTemplate/s/Description" >&2; exit 1; }
grep -q 'which is at or under a create-only property' "${LOG}" ||
  { tail -40 "${LOG}" >&2; echo "FAIL: phase 2 output lacks the create-only cause (#8798)" >&2; exit 1; }
# No re-send: its NotUpdatable answer, and the false replacement advice, never appear.
if grep -qE 'NotUpdatable|CloudFormation replaces|--replace-resource|re-sending it with those members removed' "${LOG}"; then
  tail -40 "${LOG}" >&2
  echo "FAIL: phase 2 re-sent the update or printed replacement advice" >&2
  exit 1
fi
for read in wf wfv; do
  expect "phase 2 ${read} description (unchanged)" "$(${read} | jq -r .description)" d1
  expect "phase 2 ${read} tags (unchanged)" "$(${read} | tags_of)" '{"gone":"x","k":"v"}'
done
expect "phase 2 workflow id (not replaced)" "$(state | jq -er '.outputs.WorkflowId')" "${WF}"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "workflow remains" aws omics get-workflow --id "${WF}"
assert_gone "state remains" aws s3api head-object --bucket "$STATE_BUCKET" --key "$STATE_KEY"
assert_gone "lock remains" aws s3api head-object --bucket "$STATE_BUCKET" --key "cdkd/$STACK/$REGION/lock.json"
rm -f "${LOG}"
trap - EXIT INT TERM
echo "[verify] PASS — Omics workflow and version update refused once with the create-only cause, unchanged, and destroyed"
