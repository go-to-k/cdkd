#!/usr/bin/env bash
# The destroy names the snapshots a Redshift Serverless snapshot copy configuration copied to another region (#8557).
#
# Phases:
#   1. Deploy a namespace (copy configuration to DEST) and an idle workgroup.
#   2. Take a snapshot and wait until its copy shows in DEST.
#   3. Destroy. The namespace's delete leaves the copy in DEST (CloudFormation's
#      leaves it too); the destroy must name it with the command that deletes it.
#   4. Delete the source snapshot and the copy (the stack owns neither).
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
BASE="CdkdRedshiftServerlessSnapshotCopyExample"
REGION="${AWS_REGION:-us-east-1}"
if [ "${REGION}" = us-west-2 ]; then DEST=us-east-1; else DEST=us-west-2; fi
export CDKD_TEST_COPY_REGION="${DEST}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET to the integration state bucket}"
RUN="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_INTEG_RUN_ID="${RUN}"
STACK="${BASE}-${RUN}"
NAME="cdkd-rssc-${RUN}"
SNAP="${NAME}-snap"
COPY="copy:${SNAP}"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"

echo "==> Testing ${STACK} (copies to ${DEST}) with state prefix ${STATE_PREFIX}"
test -f "${LOCAL_DIST}"

assert_empty() {
  assert_gone "state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "lock still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
}

# Only for a snapshot known to exist: any read failure surfaces.
snapshot_status() { # usage: snapshot_status <name> <region>
  aws redshift-serverless get-snapshot --snapshot-name "$1" --region "$2" \
    --query snapshot.status --output text
}

# Deletes a snapshot by name once it is not mid-copy (a no-op when gone).
delete_snapshot() { # usage: delete_snapshot <name> <region>
  for _ in $(seq 1 120); do
    (gone_probe aws redshift-serverless get-snapshot --snapshot-name "$1" --region "$2") && return 0
    if [ "$(snapshot_status "$1" "$2")" = AVAILABLE ]; then
      aws redshift-serverless delete-snapshot --snapshot-name "$1" --region "$2" >/dev/null 2>&1 || true
    fi
    sleep 15
  done
  echo "WARN: could not delete snapshot $1 in $2; delete it by hand" >&2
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
    echo "WARN: lock present or unreadable, preserving ${STATE_PREFIX}; snapshots ${SNAP} (${REGION}) and ${COPY} (${DEST}) may remain" >&2
    return 1
  fi
  if [ "${STACK_PHASE}" = active ] &&
    ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
    set +e
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes
    destroy_rc=$?
    set -e
  fi
  # A run stopped between the snapshot and its copy: the copy can still show
  # up after the source is gone, so give it a few minutes before deleting it.
  if ! (gone_probe aws redshift-serverless get-snapshot --snapshot-name "${SNAP}" --region "${REGION}"); then
    for _ in $(seq 1 16); do
      (gone_probe aws redshift-serverless get-snapshot --snapshot-name "${COPY}" --region "${DEST}") || break
      sleep 15
    done
  fi
  delete_snapshot "${SNAP}" "${REGION}" || true
  delete_snapshot "${COPY}" "${DEST}" || true
  if [ "${destroy_rc}" -eq 0 ]; then
    assert_empty
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
    s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
  else
    return "${destroy_rc}"
  fi
}

STACK_PHASE=before
cleanup
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
STACK_PHASE=active
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

aws redshift-serverless list-snapshot-copy-configurations --namespace-name "${NAME}" --region "${REGION}" --output json |
  jq -e --arg d "${DEST}" '[.snapshotCopyConfigurations[] | select(.destinationRegion == $d)] | length == 1' >/dev/null ||
  { echo "FAIL: premise: ${NAME} has no snapshot copy configuration to ${DEST}" >&2; exit 1; }

# The namespace refuses a snapshot until its workgroup has settled.
for i in $(seq 1 40); do
  aws redshift-serverless create-snapshot --namespace-name "${NAME}" --snapshot-name "${SNAP}" --region "${REGION}" >/dev/null 2>&1 && break
  [ "${i}" -lt 40 ] || { echo "FAIL: could not take snapshot ${SNAP}" >&2; exit 1; }
  sleep 15
done
# The copy shows in DEST (COPYING first) once the source snapshot is taken.
for i in $(seq 1 80); do
  (gone_probe aws redshift-serverless get-snapshot --snapshot-name "${COPY}" --region "${DEST}") || break
  [ "${i}" -lt 80 ] || { echo "FAIL: premise: no copy ${COPY} appeared in ${DEST}" >&2; exit 1; }
  sleep 15
done
echo "    copy ${COPY} is in ${DEST} ($(snapshot_status "${COPY}" "${DEST}"))"

DESTROY_LOG="$(mktemp)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${DESTROY_LOG}"
STACK_PHASE=destroyed
assert_gone "namespace ${NAME} still exists after destroy" aws redshift-serverless get-namespace --namespace-name "${NAME}" --region "${REGION}"
assert_gone "workgroup ${NAME} still exists after destroy" aws redshift-serverless get-workgroup --workgroup-name "${NAME}" --region "${REGION}"
# --- #8557: the destroy names the copy it leaves -----------------------------
if (gone_probe aws redshift-serverless get-snapshot --snapshot-name "${COPY}" --region "${DEST}"); then
  echo "FAIL: #8557 premise: the destroy removed the copy ${COPY} in ${DEST}" >&2
  exit 1
fi
grep -Eq "aws( --profile [^ ]+)? redshift-serverless delete-snapshot --snapshot-name ${COPY} --region ${DEST}" "${DESTROY_LOG}" ||
  { echo "FAIL [#8557]: the destroy did not name the copy ${COPY} it leaves in ${DEST}" >&2; exit 1; }
# The snapshot taken in the source region is the user's, not a copy: never named.
if grep -Fq -- "--snapshot-name ${SNAP} " "${DESTROY_LOG}"; then
  echo "FAIL [#8557]: the destroy named the source snapshot ${SNAP} as a copy" >&2
  exit 1
fi
rm -f "${DESTROY_LOG}"
echo "    destroy named the copy ${COPY} in ${DEST}"

delete_snapshot "${SNAP}" "${REGION}"
delete_snapshot "${COPY}" "${DEST}"
assert_empty
cleanup
echo "[verify] PASS — the namespace's destroy named the snapshot its copy configuration left in ${DEST} (#8557)"
