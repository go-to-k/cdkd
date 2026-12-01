#!/usr/bin/env bash
# verify.sh -- cdkd Athena WorkGroup RecursiveDeleteOption integ (issue #7514,
# recurrence of #5875). The option is write-only and a parameter of Athena's
# DeleteWorkGroup; Cloud Control DeleteResource sends only the identifier, so
# a used workgroup failed `WorkGroup ... is not empty` on removal and destroy.
# Phases: deploy -> use two workgroups (named query + finished query) and
# prove the premise (a non-recursive delete is refused) -> remove one from the
# template -> destroy. The unused `plain` workgroup (no option) stays on the
# Cloud Control delete.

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

STACK="CdkdAthenaWorkgroupRecursiveDeleteExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
WG_REMOVED="${STACK}-removed"
WG_DESTROYED="${STACK}-destroyed"
WG_PLAIN="${STACK}-plain"
# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Resolved after Phase 1 from the stack output.
RESULTS_BUCKET=""

sweep_log_groups() {
  for lg in $(aws logs describe-log-groups \
    --log-group-name-prefix "/aws/lambda/${STACK}" --region "${REGION}" \
    --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for wg in "${WG_REMOVED}" "${WG_DESTROYED}" "${WG_PLAIN}"; do
    aws athena delete-work-group --work-group "${wg}" --recursive-delete-option --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${RESULTS_BUCKET}" ]; then
    aws s3 rb "s3://${RESULTS_BUCKET}" --force >/dev/null 2>&1 || true
  fi
  sweep_log_groups
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

record_field() { # usage: record_field <logicalId> <jq path under the record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "$1" ".resources[\$id]$2 // \"<absent>\""
}

use_workgroup() { # usage: use_workgroup <workgroup> -- a named query plus one finished query
  local wg="$1" qid state i
  aws athena create-named-query --work-group "${wg}" --database default --name "cdkd-7514" \
    --query-string 'SELECT 1' --region "${REGION}" >/dev/null
  qid=$(aws athena start-query-execution --work-group "${wg}" --query-string 'SELECT 1' \
    --region "${REGION}" --query QueryExecutionId --output text) || return 1
  state=""
  for i in $(seq 1 30); do
    state=$(aws athena get-query-execution --query-execution-id "${qid}" --region "${REGION}" \
      --query QueryExecution.Status.State --output text) || return 1
    case "${state}" in SUCCEEDED | FAILED | CANCELLED) break ;; esac
    sleep 2
  done
  [ "${state}" = "SUCCEEDED" ] || { echo "FAIL: query ${qid} in ${wg} ended '${state}'" >&2; exit 1; }
  local named
  named=$(aws athena list-named-queries --work-group "${wg}" --region "${REGION}" \
    --query 'length(NamedQueryIds)' --output text) || return 1
  [ "${named}" = "1" ] || { echo "FAIL: ${wg} holds ${named} named queries, expected 1" >&2; exit 1; }
}

echo "==> Phase 1: Deploy (three workgroups, two with RecursiveDeleteOption)"
env -u CDKD_TEST_REMOVAL \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RESULTS_BUCKET="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.ResultsBucketName // empty')"
[ -n "${RESULTS_BUCKET}" ] || { echo "FAIL: no ResultsBucketName output in state" >&2; exit 1; }
for id in Removed Destroyed Plain; do
  BY=$(record_field "${id}" '.provisionedBy')
  [ "${BY}" = "cc-api" ] || { echo "FAIL: premise: ${id} is provisioned by '${BY}', not Cloud Control (the #7514 route)" >&2; exit 1; }
done
for id in Removed Destroyed; do
  OPT=$(record_field "${id}" '.properties.RecursiveDeleteOption')
  [ "${OPT}" = "true" ] || { echo "FAIL: premise: ${id}'s record holds RecursiveDeleteOption '${OPT}'" >&2; exit 1; }
done
echo "    OK: three Cloud Control workgroups; the two records carry RecursiveDeleteOption true"

use_workgroup "${WG_REMOVED}"
use_workgroup "${WG_DESTROYED}"
echo "    OK: both workgroups hold a named query and a finished query"

# The premise the fix answers: a delete WITHOUT the option (what Cloud Control
# DeleteResource sends) is refused while the workgroup holds the named query.
if PREMISE="$(aws athena delete-work-group --work-group "${WG_REMOVED}" --region "${REGION}" 2>&1)"; then
  echo "FAIL: premise: a non-recursive DeleteWorkGroup of a used workgroup succeeded" >&2
  exit 1
fi
grep -q 'is not empty' <<<"${PREMISE}" || { echo "FAIL: premise: unexpected refusal: ${PREMISE}" >&2; exit 1; }
echo "    OK: premise holds -- a non-recursive delete is refused (not empty)"

echo "==> Phase 2: Remove the used 'Removed' workgroup from the template"
CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_gone "workgroup ${WG_REMOVED} still exists after its removal" aws athena get-work-group --work-group "${WG_REMOVED}" --region "${REGION}"
[ "$(record_field Removed '.physicalId')" = "<absent>" ] || { echo "FAIL: the Removed record survived its delete" >&2; exit 1; }
aws athena get-work-group --work-group "${WG_DESTROYED}" --region "${REGION}" >/dev/null
echo "    OK: the removed workgroup is gone with its record; the other stays"

echo "==> Phase 3: Destroy"
CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "workgroup ${WG_DESTROYED} still exists after destroy" aws athena get-work-group --work-group "${WG_DESTROYED}" --region "${REGION}"
assert_gone "workgroup ${WG_PLAIN} still exists after destroy" aws athena get-work-group --work-group "${WG_PLAIN}" --region "${REGION}"
echo "    OK: workgroups gone (the used one recursively, the plain one through Cloud Control)"
assert_gone "bucket ${RESULTS_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${RESULTS_BUCKET}" --region "${REGION}"
echo "    OK: results bucket gone"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
sweep_log_groups
echo "    OK: lambda log groups swept"

echo "[verify] PASS -- used Athena workgroups with RecursiveDeleteOption removed and destroyed; the plain one through Cloud Control"
