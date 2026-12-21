#!/usr/bin/env bash
# verify.sh — cdkd refuses at plan a Cloud Control update of a type whose
# required key is write-only and create-only (go-to-k/cdkd#8754).
# Deploys a DataZone domain and a project, then changes the project's
# Description. Cloud Control fails every in-place update of a project (its
# DomainIdentifier is never read back and cannot be re-sent), so cdkd deploy
# must refuse it at the plan, cdkd diff must block on it, and cdkd drift
# --revert must refuse a revert of an out-of-band change.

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
. ../s3-versions.sh

REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# Seconds plus 4 random hex digits: two runs started in the same second never share a name.
RWC_SUFFIX="r$(date +%s | tail -c 7)$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
export RWC_SUFFIX
# Run-unique: cleanup's `state destroy` can never reach another run's record.
STACK="CdkdCcRequiredWriteOnlyCreateOnly-${RWC_SUFFIX}"
export RWC_STACK="${STACK}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
DOMAIN_NAME="cdkd-rwc-${RWC_SUFFIX}"
PROJECT_NAME="cdkd-rwc-prj-${RWC_SUFFIX}"
ROLE_NAME="cdkd-rwc-exec-${RWC_SUFFIX}"

domain_id() { # this run's domain id, empty when none
  aws datazone list-domains --region "${REGION}" \
    --query "items[?name=='${DOMAIN_NAME}'].id | [0]" --output text | sed 's/^None$//'
}
project_id() { # usage: project_id <domain id> [project name]
  aws datazone list-projects --domain-identifier "$1" --region "${REGION}" \
    --query "items[?name=='${2:-${PROJECT_NAME}}'].id | [0]" --output text | sed 's/^None$//'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  # Only THIS run's names (its suffix): never a concurrent run's in another region.
  local d p
  d=$(domain_id 2>/dev/null)
  if [ -n "${d}" ]; then
    for n in "${PROJECT_NAME}" "${PROJECT_NAME}-2"; do
      p=$(project_id "${d}" "${n}" 2>/dev/null)
      [ -n "${p}" ] && aws datazone delete-project --domain-identifier "${d}" --identifier "${p}" --region "${REGION}" >/dev/null 2>&1
    done
    aws datazone delete-domain --identifier "${d}" --skip-deletion-check --region "${REGION}" >/dev/null 2>&1
  fi
  aws iam detach-role-policy --role-name "${ROLE_NAME}" --policy-arn arn:aws:iam::aws:policy/service-role/AmazonDataZoneDomainExecutionRolePolicy >/dev/null 2>&1
  aws iam delete-role --role-name "${ROLE_NAME}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

project_description() { # usage: project_description <domain id> <project id>
  aws datazone get-project --domain-identifier "$1" --identifier "$2" --region "${REGION}" \
    --query description --output text
}

# The refusal's own phrase; the sentinel is an independent marker of the same message.
REFUSAL='DomainIdentifier is declared, and Cloud Control refuses every in-place update of this type'
SENTINEL='an update Cloud Control cannot apply'

echo "==> Deploy (phase 1: domain + project, Description v1)"
RWC_PHASE=1 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
DID=$(domain_id)
[ -n "${DID}" ] || { echo "FAIL: phase 1: domain ${DOMAIN_NAME} not found" >&2; exit 1; }
PID=$(project_id "${DID}")
[ -n "${PID}" ] || { echo "FAIL: phase 1: project ${PROJECT_NAME} not found" >&2; exit 1; }
D=$(project_description "${DID}" "${PID}")
[ "${D}" = "cdkd integ project v1" ] || { echo "FAIL: phase 1: project description is '${D}'" >&2; exit 1; }
echo "    OK: project ${PID} in domain ${DID}"

echo "==> Diff (phase 2: Description v2) — blocking"
set +e
DIFF_OUT=$(RWC_PHASE=2 node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)
DIFF_RC=$?
set -e
echo "${DIFF_OUT}"
[ "${DIFF_RC}" = "3" ] || { echo "FAIL: #8754: cdkd diff exited ${DIFF_RC}; a blocking refusal exits 3" >&2; exit 1; }
grep -qF "${REFUSAL}" <<<"${DIFF_OUT}" || { echo "FAIL: #8754: cdkd diff did not report the refusal" >&2; exit 1; }
grep -qF 'cdkd deploy refuses this update before any AWS call' <<<"${DIFF_OUT}" || {
  echo "FAIL: #8754: cdkd diff names the refusal but not as blocking" >&2
  exit 1
}

echo "==> Deploy (phase 2: Description v2) — refused before any AWS call"
set +e
OUT=$(RWC_PHASE=2 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
RC=$?
set -e
echo "${OUT}"
[ "${RC}" != "0" ] || { echo "FAIL: #8754: the phase 2 deploy exited 0; expected a refusal" >&2; exit 1; }
if ! grep -qF "${REFUSAL}" <<<"${OUT}"; then
  if grep -qF "${SENTINEL}" <<<"${OUT}"; then
    echo "FAIL: #8754: the refusal's wording drifted (sentinel present, phrase absent)" >&2
    exit 1
  fi
  echo "FAIL: #8754: the phase 2 deploy failed without the plan refusal (Cloud Control reached?)" >&2
  exit 1
fi
grep -qF 'No resource was changed' <<<"${OUT}" || { echo "FAIL: #8754: the refusal does not say nothing changed" >&2; exit 1; }
D=$(project_description "${DID}" "${PID}")
[ "${D}" = "cdkd integ project v1" ] || { echo "FAIL: #8754: project description is '${D}' after the refusal" >&2; exit 1; }
echo "    OK: refused at the plan, project unchanged"

echo "==> drift --revert after an out-of-band Description change — refused in the plan"
aws datazone update-project --domain-identifier "${DID}" --identifier "${PID}" --description 'cdkd integ oob' --region "${REGION}" >/dev/null
set +e
REV_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes 2>&1)
REV_RC=$?
set -e
echo "${REV_OUT}"
[ "${REV_RC}" != "0" ] || { echo "FAIL: #8754: drift --revert exited 0 over a refused revert" >&2; exit 1; }
grep -qF "NOT reverted — ${REFUSAL}" <<<"${REV_OUT}" || {
  echo "FAIL: #8754: drift --revert's plan did not refuse the revert" >&2
  exit 1
}
grep -qF '1 update-not-supported' <<<"${REV_OUT}" || {
  echo "FAIL: #8754: drift --revert did not count the refusal as update-not-supported" >&2
  exit 1
}
D=$(project_description "${DID}" "${PID}")
[ "${D}" = "cdkd integ oob" ] || { echo "FAIL: #8754: drift --revert changed the description to '${D}'" >&2; exit 1; }
echo "    OK: revert refused, nothing sent"

# The new copy is created first, so the remedy gives it a new name: under the
# old one DataZone answers 409 Conflict.
echo "==> Deploy (phase 3: new name) with --replace-resource Project — the remedy the refusal names"
RWC_PHASE=3 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --replace-resource Project --force-stateful-recreation --yes
NEW_PID=$(project_id "${DID}" "${PROJECT_NAME}-2")
[ -n "${NEW_PID}" ] || { echo "FAIL: #8754: no project ${PROJECT_NAME}-2 after the replacement" >&2; exit 1; }
[ "${NEW_PID}" != "${PID}" ] || { echo "FAIL: #8754: --replace-resource kept project ${PID}" >&2; exit 1; }
D=$(project_description "${DID}" "${NEW_PID}")
[ "${D}" = "cdkd integ project v2" ] || { echo "FAIL: #8754: replaced project description is '${D}'" >&2; exit 1; }
# A failed listing must fail here, never read as the old project gone.
OLD_PID=$(project_id "${DID}") || { echo "FAIL: #8754: could not list the domain's projects" >&2; exit 1; }
[ -z "${OLD_PID}" ] || { echo "FAIL: #8754: the replaced project ${PROJECT_NAME} is still listed" >&2; exit 1; }
echo "    OK: project replaced (${PID} -> ${NEW_PID}) with Description v2, the old one deleted"

echo "==> Destroy"
RWC_PHASE=3 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
# DataZone answers a gone domain's GetDomain AccessDenied, which no gone-probe
# can tell from a real denial; the account's listing is read instead.
# JSON, not text: a text `--query` applies per page.
LEFT=$(aws datazone list-domains --region "${REGION}" \
  --query "items[?name=='${DOMAIN_NAME}' && status!='DELETED'].[id,status]" --output json)
[ "$(tr -d '[:space:]' <<<"${LEFT}")" = "[]" ] || { echo "FAIL: domain ${DOMAIN_NAME} still listed after destroy: ${LEFT}" >&2; exit 1; }
assert_gone "${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state remains after destroy" >&2
  exit 1
fi
echo "    OK: domain, project, role and state gone"
trap - EXIT INT TERM
cleanup
# AFTER cleanup: its `aws s3 rm` of each key writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-required-write-only-create-only state teardown"
echo ""
echo "[verify] PASS — cc-required-write-only-create-only"
