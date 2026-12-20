#!/usr/bin/env bash
#
# End-to-end real-AWS validation for go-to-k/cdkd#8768: `cdkd rollback` of a
# replacement whose old copy was deleted out of band re-creates the old
# EventBridge connection under a NEW name (Cloud Control mints it), then moves
# the API destination reading the connection's ARN onto the re-created one.
# A connection ARN is `connection/<name>/<uuid>`: the moves were applied pair
# after pair, so the name pair rewrote the old ARN first and the destination
# was sent `connection/<new name>/<OLD uuid>`, which does not exist; the
# rollback failed, and failed again on every re-run.
#
# What this asserts:
#   1. Deploy v1 (unnamed connection): the destination reads its ARN.
#   2. Deploy CONN_NAME + INJECT_FAIL under --no-rollback
#      --force-stateful-recreation: exit NON-ZERO. Premise read back: the
#      destination now reads the new named connection, and the old one is kept.
#   3. Delete the old connection out of band and wait until AWS reports it gone.
#   4. `cdkd rollback --force`: exit 0, and THE POINT: the destination reads the
#      re-created connection's actual ARN (describe-connection), which state
#      records too; the named copy is deleted; the journal is gone.
#   5. `cdkd drift`: exit 0.
#   6. Destroy: connection, destination, secret and state gone; versions swept.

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
# A connection delete is asynchronous (DELETING first): poll the strict probe.
wait_gone() { # usage: wait_gone "<leak description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  for _ in $(seq 1 30); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 4
  done
  echo "FAIL: ${desc} (still present ~120s later)" >&2
  exit 1
}


cd "$(dirname "$0")"
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh

STACK="CdkdRollbackRecreatedConnectionReadersExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
CONN_ID="ConnConnectionAFDA4369"
DEST_ID="DestApiDestinationED9D3D65"
SECRET_ID="Password67973E0B"
NAMED_CONN="${STACK}-conn"
FAILING_QUEUE_NAME="${STACK}-failing-queue"
LOG_DIR=""
OLD_NAME=""
RE_NAME=""
CLEANUP_INCOMPLETE=0

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Whatever a run aborted mid-scenario left outside the state record. A
  # delete is asynchronous, and the next deploy reuses the named one: wait.
  for c in "${NAMED_CONN}" "${OLD_NAME:-}" "${RE_NAME:-}"; do
    [ -n "${c}" ] || continue
    aws events delete-connection --name "${c}" >/dev/null 2>&1
    gone=0
    for _ in $(seq 1 30); do
      out="$(aws events describe-connection --name "${c}" 2>&1)" \
        || { grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && gone=1 && break; }
      sleep 4
    done
    if [ "${gone}" != 1 ]; then
      echo "WARN: connection ${c} is still present after cleanup" >&2
      CLEANUP_INCOMPLETE=1
    fi
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    out="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" 2>&1)"
    if [ $? -eq 0 ] || ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" \
      || ! grep -qF '(404) when calling the HeadObject operation' <<<"${out}"; then
      # Destroy did not finish (or the probe could not tell): the record is
      # what a manual cleanup needs.
      echo "WARN: ${STATE_KEY} kept: destroy did not finish; clean up with cdkd destroy, then the prefix" >&2
    else
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" noncurrent || true
    fi
  fi
  rm -f "${LOG_DIR:-/nonexistent}"/*.log 2>/dev/null
  rmdir "${LOG_DIR:-/nonexistent}" 2>/dev/null
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi

echo "==> Pre-run cleanup"
cleanup
if [ "${CLEANUP_INCOMPLETE}" != 0 ]; then
  echo "FAIL: the pre-run cleanup left a connection the deploy would collide with" >&2
  exit 1
fi
LOG_DIR="$(mktemp -d)"

cdkd() { node "${LOCAL_DIST}" "$@"; }
state_field() { # usage: state_field <logical id> <jq path below the record>; fails on a missing value
  local body value
  body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  value="$(jq -r --arg id "$1" ".resources[\$id]$2 // empty" <<<"${body}")" || return 1
  if [ -z "${value}" ]; then
    echo "FAIL: state holds no $1$2" >&2
    return 1
  fi
  printf '%s\n' "${value}"
}
conn_arn() { # echoes the live ARN of connection $1
  aws events describe-connection --name "$1" --query ConnectionArn --output text
}
dest_conn_arn() { # echoes the ConnectionArn the live destination reads
  local dest
  dest="$(state_field "${DEST_ID}" '.physicalId')" || return 1
  aws events describe-api-destination --name "${dest}" --query ConnectionArn --output text
}
journal_present() {
  if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
    return 1
  fi
  return 0
}

echo "==> Phase 1: deploy v1 (unnamed connection)"
cdkd deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
OLD_NAME="$(state_field "${CONN_ID}" '.physicalId')"
OLD_ARN="$(conn_arn "${OLD_NAME}")"
DEST_ARN="$(dest_conn_arn)"
if [ "${DEST_ARN}" != "${OLD_ARN}" ]; then
  echo "FAIL: Phase 1: the destination does not read the connection's ARN" >&2
  exit 1
fi
echo "    ok: Phase 1: connection ${OLD_NAME}, destination reads its ARN"

echo "==> Phase 2: deploy CONN_NAME + INJECT_FAIL --no-rollback --force-stateful-recreation (expect FAILURE)"
set +e
CONN_NAME="${NAMED_CONN}" INJECT_FAIL=true \
  cdkd deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --no-rollback --force-stateful-recreation --require-approval never >"${LOG_DIR}/p2-deploy.log" 2>&1
P2_RC=$?
set -e
sed 's/^/    | /' "${LOG_DIR}/p2-deploy.log"
if [ "${P2_RC}" -eq 0 ]; then
  echo "FAIL: Phase 2: the INJECT_FAIL deploy unexpectedly SUCCEEDED" >&2
  exit 1
fi
NAMED_ARN="$(conn_arn "${NAMED_CONN}")"
DEST_ARN="$(dest_conn_arn)"
if [ "${DEST_ARN}" != "${NAMED_ARN}" ]; then
  echo "FAIL: Phase 2: premise: the destination does not read the replacement connection" >&2
  exit 1
fi
KEPT_ARN="$(conn_arn "${OLD_NAME}")"
if [ "${KEPT_ARN}" != "${OLD_ARN}" ]; then
  echo "FAIL: Phase 2: premise: the old connection is not kept" >&2
  exit 1
fi
if ! journal_present; then
  echo "FAIL: Phase 2: no rollback journal after the failed deploy" >&2
  exit 1
fi
echo "    ok: Phase 2: replaced by ${NAMED_CONN}, old copy kept, journal present"

echo "==> Phase 3: delete the old connection out of band"
aws events delete-connection --name "${OLD_NAME}" >/dev/null
wait_gone "the out-of-band delete of ${OLD_NAME} did not finish" \
  aws events describe-connection --name "${OLD_NAME}"
echo "    ok: Phase 3: ${OLD_NAME} is gone"

echo "==> Phase 4: cdkd rollback --force (expect exit 0, destination on the re-created ARN)"
set +e
cdkd rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  >"${LOG_DIR}/p4-rollback.log" 2>&1
P4_RC=$?
set -e
sed 's/^/    | /' "${LOG_DIR}/p4-rollback.log"
if [ "${P4_RC}" -ne 0 ]; then
  echo "FAIL: Phase 4: THE BUG: the rollback exited ${P4_RC} (output above)" >&2
  exit 1
fi
RE_NAME="$(state_field "${CONN_ID}" '.physicalId')"
if [ "${RE_NAME}" = "${NAMED_CONN}" ] || [ "${RE_NAME}" = "${OLD_NAME}" ]; then
  echo "FAIL: Phase 4: premise: the record names '${RE_NAME}', not a re-created connection" >&2
  exit 1
fi
RE_ARN="$(conn_arn "${RE_NAME}")"
DEST_ARN="$(dest_conn_arn)"
if [ "${DEST_ARN}" != "${RE_ARN}" ]; then
  echo "FAIL: Phase 4: THE BUG: the destination does not read the re-created connection's ARN" >&2
  exit 1
fi
STATE_ARN="$(state_field "${CONN_ID}" '.attributes.Arn')"
if [ "${STATE_ARN}" != "${RE_ARN}" ]; then
  echo "FAIL: Phase 4: state does not record the re-created connection's ARN" >&2
  exit 1
fi
STATE_DEST_ARN="$(state_field "${DEST_ID}" '.properties.ConnectionArn')"
if [ "${STATE_DEST_ARN}" != "${RE_ARN}" ]; then
  echo "FAIL: Phase 4: state does not record the destination on the re-created ARN" >&2
  exit 1
fi
wait_gone "the replacement connection ${NAMED_CONN} was not deleted by the rollback" \
  aws events describe-connection --name "${NAMED_CONN}"
if journal_present; then
  echo "FAIL: Phase 4: rollback journal still present after a successful rollback" >&2
  exit 1
fi
echo "    ok: Phase 4: re-created as ${RE_NAME}, destination and state on its ARN, ${NAMED_CONN} deleted, journal gone"

echo "==> Phase 5: cdkd drift is clean"
cdkd drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    ok: Phase 5: no drift"

echo "==> Phase 6: destroy"
DEST_NAME="$(state_field "${DEST_ID}" '.physicalId')"
SECRET_ARN="$(state_field "${SECRET_ID}" '.physicalId')"
cdkd destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
wait_gone "connection ${RE_NAME} leaked" aws events describe-connection --name "${RE_NAME}"
assert_gone "API destination ${DEST_NAME} leaked" aws events describe-api-destination --name "${DEST_NAME}"
# ForceDeleteWithoutRecovery is asynchronous too.
wait_gone "password secret leaked" aws secretsmanager describe-secret --secret-id "${SECRET_ARN}"
assert_gone "FailingQueue ${FAILING_QUEUE_NAME} exists (its CreateQueue should have been rejected)" \
  aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${LOG_DIR}"/*.log
rmdir "${LOG_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"
echo "PASS: rollback-recreated-connection-readers"
