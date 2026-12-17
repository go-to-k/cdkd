#!/usr/bin/env bash
# EFS replication source stabilization on Cloud Control (#8385); the destroy names a service-created replica it leaves (#8546).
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
# shellcheck source=../s3-versions.sh
source ../s3-versions.sh
BASE="CdkdEfsReplicationExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET to the integration state bucket}"
RUN="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_INTEG_RUN_ID="${RUN}"
STACK="${BASE}-${RUN}"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"

echo "==> Testing ${STACK} with state prefix ${STATE_PREFIX}"
test -f "${LOCAL_DIST}"
unset CDKD_TEST_UPDATE CDKD_TEST_SEED

assert_empty() {
  assert_gone "state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "lock still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
  assert_gone "rollback journal still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"
}

# Never tear down another run or purge the evidence from a failed recovery.
# The run's OzSource by its Name tag (`<stack>-oz`), empty when none.
oz_source_by_name() {
  aws efs describe-file-systems --region "${REGION}" --output json 2>/dev/null |
    jq -r --arg n "${STACK}-oz" '[.FileSystems[] | select(.Name == $n) | .FileSystemId] | first // empty' 2>/dev/null || true
}

# #8485's One Zone replica: the service creates it, so the stack never owns
# it. Delete it once its replication is gone (a no-op when unset).
delete_oz_replica() {
  # A failed or interrupted arm may not have read the replica's id yet: look it
  # up from the record's OzSource first.
  if [ -z "${OZ_SOURCE:-}" ]; then
    OZ_SOURCE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -r '.resources.OzSource.physicalId // empty' 2>/dev/null || true)"
  fi
  # Not in the record (a create that failed after EFS made the pair): by name.
  if [ -z "${OZ_SOURCE:-}" ]; then
    OZ_SOURCE="$(oz_source_by_name)"
  fi
  if [ -z "${OZ_DEST:-}" ] && [ -n "${OZ_SOURCE:-}" ]; then
    OZ_DEST="$(aws efs describe-replication-configurations --region "${REGION}" --file-system-id "${OZ_SOURCE}" --output json 2>/dev/null |
      jq -r '.Replications[0].Destinations[0].FileSystemId // empty' 2>/dev/null || true)"
  fi
  [ -n "${OZ_DEST:-}" ] || return 0
  if [ -n "${OZ_SOURCE:-}" ]; then
    aws efs delete-replication-configuration --region "${REGION}" --source-file-system-id "${OZ_SOURCE}" >/dev/null 2>&1 || true
  fi
  # The replica stays read-only until its replication is gone; then delete it
  # and wait until it is gone too.
  for _ in $(seq 1 90); do
    (gone_probe aws efs describe-file-systems --region "${REGION}" --file-system-id "${OZ_DEST}") && return 0
    aws efs delete-file-system --region "${REGION}" --file-system-id "${OZ_DEST}" >/dev/null 2>&1 || true
    sleep 10
  done
  echo "WARN: could not delete the One Zone replica ${OZ_DEST}" >&2
  return 1
}

cleanup() {
  local destroy_rc=0
  trap - EXIT INT TERM
  [ -z "${DESTROY_LOG:-}" ] || rm -f "${DESTROY_LOG}"
  if [ "${STACK_PHASE}" = before ]; then
    assert_empty
    return
  fi
  if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
    echo "WARN: lock present or unreadable, preserving ${STATE_PREFIX}" >&2
    local oz
    oz="$(oz_source_by_name)"
    [ -z "${oz}" ] || echo "WARN: ${STACK}-oz (${oz}) and its service-created One Zone replica are kept with the state; delete the replica by hand" >&2
    return 1
  fi
  if [ "${STACK_PHASE}" = active ]; then
    # Read the replica's id from the record before the destroy removes it.
    if [ -z "${OZ_DEST:-}" ]; then
      OZ_SOURCE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -r '.resources.OzSource.physicalId // empty' 2>/dev/null || true)"
      if [ -n "${OZ_SOURCE}" ]; then
        OZ_DEST="$(aws efs describe-replication-configurations --region "${REGION}" --file-system-id "${OZ_SOURCE}" --output json 2>/dev/null |
          jq -r '.Replications[0].Destinations[0].FileSystemId // empty' 2>/dev/null || true)"
      fi
    fi
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
      set +e
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes
      destroy_rc=$?
      set -e
    fi
  fi
  delete_oz_replica || true
  if [ "${destroy_rc}" -eq 0 ]; then
    assert_empty
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
    s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
  else
    return "${destroy_rc}"
  fi
}

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

preflight() {
  aws efs describe-file-systems --region "${REGION}" --output json |
    jq -e --arg stack "${STACK}" 'all(.FileSystems[]; .Name != ($stack + "-source") and .Name != ($stack + "-dest") and .Name != ($stack + "-oz"))'
}

inspect() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -ce --argjson replicating "$1" '.resources |
      select(.Source.provisionedBy == (if $replicating then "cc-api" else "sdk" end) and
      (.Source.properties | has("ReplicationConfiguration")) == $replicating) |
      {source:.Source.physicalId,destination:.Destination.physicalId} |
      select(.source != .destination and all(.[]; type == "string" and startswith("fs-")))'
}

assert_replicating() {
  aws efs describe-replication-configurations --region "${REGION}" --file-system-id "${SOURCE}" --output json |
    jq -e --arg src "${SOURCE}" --arg dest "${DESTINATION}" '
      .Replications | length == 1 and (.[0] | .SourceFileSystemId == $src and
        (.Destinations | length == 1 and .[0].FileSystemId == $dest and .[0].Status == "ENABLED"))'
}

STACK_PHASE=before
cleanup
preflight
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
STACK_PHASE=active
CDKD_TEST_SEED=true deploy
SEED="$(inspect false)"
OLD="$(jq -er .source <<<"${SEED}")"
echo "Replacing seed file system ${OLD} with a replication source"
deploy --resource-timeout 15m --force-stateful-recreation --recreate-via-cc-api Source

BEFORE="$(inspect true)"
SOURCE="$(jq -r .source <<<"${BEFORE}")"
DESTINATION="$(jq -r .destination <<<"${BEFORE}")"
test "${SOURCE}" != "${OLD}"
test "${DESTINATION}" = "$(jq -er .destination <<<"${SEED}")"
assert_gone "seed file system still present" aws efs describe-file-systems --region "${REGION}" --file-system-id "${OLD}"
assert_replicating

if OUT="$(CDKD_TEST_UPDATE=true deploy --pin-cc-api Source 2>&1)"; then
  echo "FAIL: cdkd accepted the removal of the replication configuration" >&2
  echo "${OUT}" >&2
  exit 1
fi
grep -Fq "ReplicationConfiguration is removed from the template" <<<"${OUT}" || { echo "${OUT}" >&2; exit 1; }
AFTER="$(inspect true)"
test "${BEFORE}" = "${AFTER}"
assert_replicating

# --- #8485: a One Zone replica, then a tags-only update ------------------
# Without CDKD_TEST_UPDATE the template matches the record (the removal above
# was refused), so OzSource is the only change.
echo "==> #8485: create OzSource with a One Zone replica (tag a)"
if ! CDKD_TEST_OZ=a deploy --resource-timeout 30m; then
  # The pair may exist without a record: cleanup finds it by name.
  echo "FAIL: creating OzSource failed" >&2
  exit 1
fi
OZ_SOURCE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -er '.resources.OzSource.physicalId')"
REPL="$(aws efs describe-replication-configurations --region "${REGION}" --file-system-id "${OZ_SOURCE}" --output json)"
OZ_DEST="$(jq -er '.Replications[0].Destinations[0].FileSystemId' <<<"${REPL}")"
# The replication read does not echo the zone; the replica itself does.
aws efs describe-file-systems --region "${REGION}" --file-system-id "${OZ_DEST}" --output json |
  jq -e '.FileSystems[0].AvailabilityZoneName != null' >/dev/null ||
  { echo "FAIL: #8485 premise: OzSource's replica is not One Zone" >&2; exit 1; }
# The arm proves the Cloud Control patch only while OzSource takes that route.
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e '.resources.OzSource.provisionedBy == "cc-api"' >/dev/null ||
  { echo "FAIL: #8485 premise: OzSource is not on the Cloud Control route" >&2; exit 1; }
echo "==> #8485: OzSource tag a -> b only (must succeed)"
CDKD_TEST_OZ=b deploy ||
  { echo "FAIL [#8485]: OzSource's tags-only update failed (the unchanged ReplicationConfiguration was re-sent and refused)" >&2; exit 1; }
aws efs describe-file-systems --region "${REGION}" --file-system-id "${OZ_SOURCE}" --output json |
  jq -e '.FileSystems[0].Tags | any(.Key == "cdkd-8485" and .Value == "b")' >/dev/null ||
  { echo "FAIL [#8485]: OzSource's tag change never reached AWS" >&2; exit 1; }
aws efs describe-replication-configurations --region "${REGION}" --file-system-id "${OZ_SOURCE}" --output json |
  jq -e --arg dest "${OZ_DEST}" '.Replications[0].Destinations[0].FileSystemId == $dest' >/dev/null ||
  { echo "FAIL [#8485]: OzSource lost its One Zone replica" >&2; exit 1; }
echo "    OzSource tag b landed; replica ${OZ_DEST} kept"

DESTROY_LOG="$(mktemp)"
CDKD_TEST_OZ=b node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${DESTROY_LOG}"
STACK_PHASE=destroyed
# --- #8546: the destroy names the replica it leaves -------------------------
# Deleting OzSource deletes its replication and leaves the One Zone replica
# EFS created (CloudFormation leaves it too); the destroy must name it with its
# region and the delete command. Destination, which the template declares by
# FileSystemId, is the stack's own and deleted by it: never named.
# The replica outlives the destroy; delete_oz_replica below removes it.
aws efs describe-file-systems --region "${REGION}" --file-system-id "${OZ_DEST}" >/dev/null ||
  { echo "FAIL: #8546 premise: the destroy removed OzSource's replica ${OZ_DEST}" >&2; exit 1; }
grep -Fq "EFS file system ${OZ_DEST} in ${REGION} (the replication destination)" "${DESTROY_LOG}" &&
  grep -Eq "aws( --profile [^ ]+)? efs delete-file-system --file-system-id ${OZ_DEST} --region ${REGION}" "${DESTROY_LOG}" ||
  { echo "FAIL [#8546]: the destroy did not name the One Zone replica ${OZ_DEST} it leaves" >&2; exit 1; }
# Fail closed: the negative control below proves nothing on an empty id, or
# when a failed read for Source only said it could not read.
[ -n "${DESTINATION:-}" ] || { echo "FAIL [#8546]: no declared destination id to check" >&2; exit 1; }
if grep -Eq "(Deleted|delete) Source \(AWS::EFS::FileSystem\).*(could not read|cannot name)" "${DESTROY_LOG}"; then
  echo "FAIL [#8546]: the destroy could not read Source's replication, so the declared-destination check is vacuous" >&2
  exit 1
fi
if grep -Fq "EFS file system ${DESTINATION} in" "${DESTROY_LOG}"; then
  echo "FAIL [#8546]: the destroy named the declared destination ${DESTINATION} as left behind" >&2
  exit 1
fi
rm -f "${DESTROY_LOG}"
echo "    destroy named the One Zone replica ${OZ_DEST}; the declared destination was not named"
delete_oz_replica
assert_empty

for id in "${SOURCE}" "${DESTINATION}" "${OZ_SOURCE}" "${OZ_DEST}"; do
  assert_gone "file system ${id} still present" aws efs describe-file-systems --region "${REGION}" --file-system-id "${id}"
done
preflight
cleanup
echo "[verify] PASS — EFS replication pair created and removed, a One Zone replica survives a tags-only update (#8485), and the destroy names the replica it leaves (#8546)"
