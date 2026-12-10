#!/usr/bin/env bash
# verify.sh — the stateful guard on a create-only change whose schema lookup
# FAILS, against real AWS (issues #2515, #8007).
#
# `AWS::HealthImaging::Datastore` is a stateful Cloud Control type with no
# schema fixture in tests/fixtures/cfn-schemas/, and its registry schema lists
# `Tags` as create-only. With the live schema a tag change is a REPLACEMENT up
# front and the property-driven stateful guard refuses it.
#
# Until go-to-k/cdkd#8007 a FAILED create-only lookup (`cloudformation:
# DescribeType` denied or throttled) fell back to a snapshot built only from
# the schema fixtures, so this type read as "no create-only property": the tag
# change was sent as an in-place Cloud Control UPDATE, Cloud Control refused it,
# and the UPDATE-FAILURE fallback's guard (issue #2515) refused it instead. The
# snapshot now holds every registry type, so a failed lookup classifies the
# change exactly as the live one does — the property-driven guard refuses it,
# and the forced deploy replaces it as a property-driven replacement. (The
# update-failure arm keeps its unit coverage; this type can no longer reach it.)
#
# The lookup is made to fail by pointing `AWS_ENDPOINT_URL_CLOUDFORMATION` at
# an address where nothing listens (as drift-revert-events-connection-basic
# does): cdkd sends only DescribeType through that client, so the rest of the
# deploy is untouched, and no IAM identity or AWS-side change is needed.
#
# Phases:
#   1. Deploy the data store; capture its id, assert ACTIVE and tag
#      phase=baseline.
#   2. CONTROL, live lookup: the tag change is refused by the PROPERTY-DRIVEN
#      guard (the live schema says Tags is create-only).
#   3. Lookup failing, no flag: refused by the SAME property-driven guard.
#      Asserts the lookup failed and fell back to cdkd's bundled snapshot (not
#      the registry-only classification), the refusal is the property-driven
#      one and not the update-failure one, and the data store is untouched
#      (same id, ACTIVE, still phase=baseline).
#   4. Lookup failing, --force-stateful-recreation: replaced up front as a
#      property-driven replacement (no update-failure fallback) — a NEW id with
#      phase=updated, the old id gone.
#   5. Destroy; assert the data store and the state file are gone.
#
# Required env vars: STATE_BUCKET, AWS_REGION (defaults us-east-1).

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

STACK="CdkdHealthImagingStatefulUpdateFallbackExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match `datastoreName` in lib/. An exact-match filter below, never a
# prefix, so an empty value cannot widen a sweep.
DS_NAME="cdkd-integ-healthimaging-stateful-fallback"
TYPE="AWS::HealthImaging::Datastore"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The needles. ARM_MARKER is the update-failure refusal's own wording;
# PROPERTY_MARKER is the property-driven refusal's; SHARED_MARKER is the phrase
# both refusals carry, the sentinel telling a reword from a missing refusal.
ARM_MARKER='cannot be updated in place by the provisioning layer it routes through'
PROPERTY_MARKER='requires replacement (immutable property changed: Tags'
SHARED_MARKER='but it is a stateful resource'
LOOKUP_MARKER="Failed to resolve create-only properties for ${TYPE} via cloudformation:DescribeType"
REGISTRY_ONLY_MARKER='Falling back to the registry-only replacement classification'
SNAPSHOT_MARKER="Falling back to cdkd's bundled schema snapshot for this resource"
REPLACING_MARKER="UPDATE not supported for Datastore (${TYPE}), replacing"

# Nothing listens here: every DescribeType call cdkd sends fails at once.
UNREACHABLE_CFN="http://127.0.0.1:9"

# Run a command with its CloudFormation endpoint unreachable, in a subshell so
# the caller's environment is untouched.
as_lookup_failing() (
  export AWS_ENDPOINT_URL_CLOUDFORMATION="${UNREACHABLE_CFN}"
  exec "$@"
)

# Prove DescribeType fails under the override before a phase leans on it: a
# phase whose lookup succeeded would take the live schema and prove nothing.
assert_lookup_failing() {
  local dt_out
  if dt_out="$(as_lookup_failing aws cloudformation describe-type --type RESOURCE \
      --type-name "${TYPE}" --region "${REGION}" --query ProvisioningType --output text 2>&1)"; then
    echo "FAIL: DescribeType SUCCEEDED with AWS_ENDPOINT_URL_CLOUDFORMATION=${UNREACHABLE_CFN} (${dt_out}) — the override is not honored" >&2
    exit 1
  fi
}

# Ids of every data store carrying our name that is not already DELETED.
live_ids() {
  aws medical-imaging list-datastores --region "${REGION}" \
    --query "datastoreSummaries[?datastoreName=='${DS_NAME}' && datastoreStatus!='DELETED'].datastoreId" \
    --output text
}
ds_status() {
  aws medical-imaging get-datastore --region "${REGION}" --datastore-id "$1" \
    --query 'datastoreProperties.datastoreStatus' --output text
}
ds_tag_phase() {
  local arn
  arn="$(aws medical-imaging get-datastore --region "${REGION}" --datastore-id "$1" \
    --query 'datastoreProperties.datastoreArn' --output text)" || return 1
  aws medical-imaging list-tags-for-resource --region "${REGION}" --resource-arn "${arn}" \
    --query 'tags.phase' --output text
}
# Exactly one live data store with our name; prints its id.
single_live_id() {
  local ids count
  ids="$(live_ids)" || { echo "FAIL: list-datastores failed" >&2; exit 1; }
  count="$(printf '%s' "${ids}" | wc -w | tr -d ' ')"
  if [ "${count}" != "1" ]; then
    echo "FAIL: expected exactly one live data store named ${DS_NAME}, found ${count}: ${ids}" >&2
    exit 1
  fi
  printf '%s' "${ids}" | tr -d '[:space:]'
}
# A deleted HealthImaging data store can stay readable with status DELETED, so
# "gone" is not-found OR DELETED. Polls up to 10 minutes for DELETING to settle.
assert_datastore_gone() { # usage: assert_datastore_gone <id> <description>
  local id="$1" desc="$2" status deadline
  deadline=$(( $(date +%s) + 600 ))
  while :; do
    if gone_probe aws medical-imaging get-datastore --region "${REGION}" --datastore-id "${id}"; then
      return 0
    fi
    status="$(ds_status "${id}")" || { echo "FAIL: could not read the status of ${id}" >&2; exit 1; }
    [ "${status}" = "DELETED" ] && return 0
    if [ "${status}" != "DELETING" ] || [ "$(date +%s)" -ge "${deadline}" ]; then
      echo "FAIL: ${desc} (data store ${id} is ${status})" >&2
      exit 1
    fi
    sleep 15
  done
}
# Strict reads for assertions: a failed AWS read FAILs naming the read, rather
# than reading as a wrong value.
status_of() {
  local v
  v="$(ds_status "$1")" || { echo "FAIL: could not read the status of data store $1" >&2; exit 1; }
  printf '%s' "${v}"
}
tag_phase_of() {
  local v
  v="$(ds_tag_phase "$1")" || { echo "FAIL: could not read the tags of data store $1" >&2; exit 1; }
  printf '%s' "${v}"
}
strip_ansi() { sed $'s/\x1b\\[[0-9;]*m//g'; }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Exact-name match (see DS_NAME), so this cannot widen to other data stores.
  for dsid in $(aws medical-imaging list-datastores --region "${REGION}" \
      --query "datastoreSummaries[?datastoreName=='${DS_NAME}' && datastoreStatus!='DELETED' && datastoreStatus!='DELETING'].datastoreId" \
      --output text 2>/dev/null); do
    aws medical-imaging delete-datastore --region "${REGION}" --datastore-id "${dsid}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' first" >&2; exit 1
fi

echo "==> Precondition: DescribeType fails under the endpoint override"
assert_lookup_failing
echo "    cloudformation:DescribeType fails with AWS_ENDPOINT_URL_CLOUDFORMATION=${UNREACHABLE_CFN}"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup
# cleanup only REQUESTS deletion. Wait for every earlier run's data store to
# settle, or Phase 1 would count a still-DELETING one as a second live store.
PRE_IDS="$(live_ids)" || { echo "FAIL: list-datastores failed after pre-run cleanup" >&2; exit 1; }
# One interrupted mid-CREATE is still CREATING, which refuses a delete: wait
# for it to settle (10 minutes), then delete it again.
for id in ${PRE_IDS}; do
  deadline=$(( $(date +%s) + 600 ))
  while :; do
    if gone_probe aws medical-imaging get-datastore --region "${REGION}" --datastore-id "${id}"; then
      PRE_STATUS="DELETED"; break
    fi
    PRE_STATUS="$(status_of "${id}")"
    [ "${PRE_STATUS}" = "CREATING" ] && [ "$(date +%s)" -lt "${deadline}" ] || break
    sleep 15
  done
  if [ "${PRE_STATUS}" = "ACTIVE" ]; then
    aws medical-imaging delete-datastore --region "${REGION}" --datastore-id "${id}" >/dev/null || {
      echo "FAIL: could not delete leftover data store ${id}" >&2; exit 1
    }
  fi
  assert_datastore_gone "${id}" "a data store from an earlier run did not delete"
done

# --- Phase 1: deploy ----------------------------------------------------
echo "==> Phase 1: deploy the data store (phase=baseline)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

DS_ID_P1="$(single_live_id)"
if [ "$(status_of "${DS_ID_P1}")" != "ACTIVE" ]; then
  echo "FAIL: data store ${DS_ID_P1} is not ACTIVE after Phase 1" >&2; exit 1
fi
if [ "$(tag_phase_of "${DS_ID_P1}")" != "baseline" ]; then
  echo "FAIL: data store ${DS_ID_P1} does not carry tag phase=baseline" >&2; exit 1
fi
echo "    created ${DS_ID_P1} (ACTIVE, phase=baseline)"

# The data store must be exactly as Phase 1 left it.
assert_untouched() { # usage: assert_untouched <phase label>
  local now
  now="$(single_live_id)"
  if [ "${now}" != "${DS_ID_P1}" ]; then
    echo "FAIL: $1: the data store changed (${DS_ID_P1} -> ${now}) although the deploy was refused" >&2; exit 1
  fi
  if [ "$(status_of "${DS_ID_P1}")" != "ACTIVE" ]; then
    echo "FAIL: $1: data store ${DS_ID_P1} is no longer ACTIVE" >&2; exit 1
  fi
  if [ "$(tag_phase_of "${DS_ID_P1}")" != "baseline" ]; then
    echo "FAIL: $1: data store ${DS_ID_P1} no longer carries phase=baseline" >&2; exit 1
  fi
}

# --- Phase 2: CONTROL — the caller's own identity takes the other guard -----
echo "==> Phase 2: control — with the live lookup, the property-driven guard refuses"
set +e
CONTROL_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
CONTROL_RC=$?
set -e
CONTROL_PLAIN="$(printf '%s\n' "${CONTROL_OUT}" | strip_ansi)"
if [ "${CONTROL_RC}" -eq 0 ]; then
  echo "FAIL: Phase 2 deploy SUCCEEDED — no stateful guard fired for a create-only Tags change" >&2
  printf '%s\n' "${CONTROL_PLAIN}" >&2; exit 1
fi
if grep -qF "${LOOKUP_MARKER}" <<<"${CONTROL_PLAIN}"; then
  echo "FAIL: Phase 2 runs with the live lookup, but it failed — the caller lacks cloudformation:DescribeType, so the control proves nothing" >&2
  printf '%s\n' "${CONTROL_PLAIN}" >&2; exit 1
fi
if ! grep -qF "${PROPERTY_MARKER}" <<<"${CONTROL_PLAIN}"; then
  if grep -qF "${SHARED_MARKER}" <<<"${CONTROL_PLAIN}"; then
    echo "FAIL: Phase 2 was refused by a stateful guard, but not with '${PROPERTY_MARKER}' — the wording moved, or AWS no longer lists Tags as create-only" >&2
  else
    echo "FAIL: Phase 2 failed, but not with a stateful refusal" >&2
  fi
  printf '%s\n' "${CONTROL_PLAIN}" >&2; exit 1
fi
assert_untouched "Phase 2"
echo "    refused by the property-driven guard; data store untouched"

# --- Phase 3: lookup failing, no flag — the same property-driven guard -------
echo "==> Phase 3: DescribeType failing — the property-driven guard still refuses (#8007)"
assert_lookup_failing
set +e
BLOCK_OUT="$(as_lookup_failing env CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
BLOCK_RC=$?
set -e
BLOCK_PLAIN="$(printf '%s\n' "${BLOCK_OUT}" | strip_ansi)"
if [ "${BLOCK_RC}" -eq 0 ]; then
  echo "FAIL: Phase 3 deploy SUCCEEDED without --force-stateful-recreation (no stateful guard fired)" >&2
  printf '%s\n' "${BLOCK_PLAIN}" >&2; exit 1
fi
# The premise: the lookup failed and fell back to the bundled snapshot, which
# holds every registry type since #8007.
if ! grep -qF "${LOOKUP_MARKER}" <<<"${BLOCK_PLAIN}"; then
  echo "FAIL: Phase 3 output does not show the failed create-only lookup ('${LOOKUP_MARKER}')" >&2
  printf '%s\n' "${BLOCK_PLAIN}" >&2; exit 1
fi
if grep -qF "${REGISTRY_ONLY_MARKER}" <<<"${BLOCK_PLAIN}" || ! grep -qF "${SNAPSHOT_MARKER}" <<<"${BLOCK_PLAIN}"; then
  echo "FAIL: the failed lookup did not fall back to the bundled snapshot — ${TYPE} is missing from it (the #8007 regression)" >&2
  printf '%s\n' "${BLOCK_PLAIN}" >&2; exit 1
fi
if grep -qF "${ARM_MARKER}" <<<"${BLOCK_PLAIN}"; then
  echo "FAIL: Phase 3 was refused by the UPDATE-FAILURE guard — the change was sent in place, so the snapshot missed Tags" >&2
  printf '%s\n' "${BLOCK_PLAIN}" >&2; exit 1
fi
if ! grep -qF "${PROPERTY_MARKER}" <<<"${BLOCK_PLAIN}"; then
  if grep -qF "${SHARED_MARKER}" <<<"${BLOCK_PLAIN}"; then
    echo "FAIL: Phase 3 carries '${SHARED_MARKER}' but not '${PROPERTY_MARKER}' — the property-driven refusal was reworded; update PROPERTY_MARKER" >&2
  else
    echo "FAIL: Phase 3 failed, but not with the property-driven stateful refusal" >&2
  fi
  printf '%s\n' "${BLOCK_PLAIN}" >&2; exit 1
fi
assert_untouched "Phase 3"
echo "    refused by the property-driven guard from the snapshot; data store untouched (${DS_ID_P1})"

# --- Phase 4: lookup failing + flag — a property-driven replacement ----------
echo "==> Phase 4: DescribeType failing + --force-stateful-recreation — replaced up front"
assert_lookup_failing
set +e
FORCE_OUT="$(as_lookup_failing env CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force-stateful-recreation \
  --yes 2>&1)"
FORCE_RC=$?
set -e
FORCE_PLAIN="$(printf '%s\n' "${FORCE_OUT}" | strip_ansi)"
printf '%s\n' "${FORCE_PLAIN}"
if [ "${FORCE_RC}" -ne 0 ]; then
  echo "FAIL: Phase 4 deploy failed (rc=${FORCE_RC})" >&2; exit 1
fi
# The run must have classified from the snapshot: the CLI probe above proves the
# override for `aws`, and this proves it for cdkd's own client.
if ! grep -qF "${LOOKUP_MARKER}" <<<"${FORCE_PLAIN}" || ! grep -qF "${SNAPSHOT_MARKER}" <<<"${FORCE_PLAIN}"; then
  echo "FAIL: Phase 4 output lacks the failed lookup's snapshot fallback — the live lookup answered, so this phase proves nothing" >&2
  exit 1
fi
# The replacement must be the property-driven one, decided before any update
# was sent: only the update-failure fallback logs this line.
if grep -qF "${REPLACING_MARKER}" <<<"${FORCE_PLAIN}"; then
  echo "FAIL: Phase 4 output has '${REPLACING_MARKER}' — the change was sent in place and replaced by the update-failure fallback" >&2
  exit 1
fi
# The old id first: a replacement that left it DELETING would otherwise count
# as a second live data store below.
assert_datastore_gone "${DS_ID_P1}" "the OLD data store survived the forced replacement"
DS_ID_P4="$(single_live_id)"
if [ "${DS_ID_P4}" = "${DS_ID_P1}" ]; then
  echo "FAIL: the data store was NOT replaced (same id ${DS_ID_P1})" >&2; exit 1
fi
if [ "$(status_of "${DS_ID_P4}")" != "ACTIVE" ]; then
  echo "FAIL: replacement data store ${DS_ID_P4} is not ACTIVE" >&2; exit 1
fi
if [ "$(tag_phase_of "${DS_ID_P4}")" != "updated" ]; then
  echo "FAIL: replacement data store ${DS_ID_P4} does not carry phase=updated" >&2; exit 1
fi
echo "    replaced: ${DS_ID_P1} -> ${DS_ID_P4} (phase=updated), old gone"

# --- Phase 5: destroy -----------------------------------------------------
echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_datastore_gone "${DS_ID_P4}" "data store still present after destroy"
REMAINING="$(live_ids)" || { echo "FAIL: list-datastores failed after destroy" >&2; exit 1; }
for id in ${REMAINING}; do
  assert_datastore_gone "${id}" "a data store named ${DS_NAME} is left after destroy"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    data store deleted, cdkd state removed"

echo "[verify] PASS — stateful guard under a failed create-only lookup (#2515, #8007): property-driven control, the same refusal from the snapshot, forced property-driven replacement, destroy: all phases passed"
