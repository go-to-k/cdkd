#!/usr/bin/env bash
# EFS replication source stabilization on Cloud Control (#8385).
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
cleanup() {
  local destroy_rc=0
  trap - EXIT INT TERM
  if [ "${STACK_PHASE}" = before ]; then
    assert_empty
    return
  fi
  if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
    echo "WARN: lock present or unreadable, preserving ${STATE_PREFIX}" >&2
    return 1
  fi
  if [ "${STACK_PHASE}" = active ]; then
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
      set +e
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes
      destroy_rc=$?
      set -e
    fi
  fi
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
    jq -e --arg stack "${STACK}" 'all(.FileSystems[]; .Name != ($stack + "-source") and .Name != ($stack + "-dest"))'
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

node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty

for id in "${SOURCE}" "${DESTINATION}"; do
  assert_gone "file system ${id} still present" aws efs describe-file-systems --region "${REGION}" --file-system-id "${id}"
done
preflight
cleanup
echo "[verify] PASS — EFS replication pair created and removed"
