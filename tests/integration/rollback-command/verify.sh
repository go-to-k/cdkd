#!/usr/bin/env bash
#
# End-to-end real-AWS validation for the standalone `cdkd rollback` command
# (issue #1183): revert a failed `--no-rollback` deploy back to its pre-deploy
# state via the persisted rollback journal.
#
# What this asserts:
#   PHASE 1 (update + create rollback):
#     1. Deploy v1 clean (Marker=v1). Marker exists on AWS with value v1.
#     2. Deploy v2 with MARKER_VALUE=v2 + a new Extra param + INJECT_FAIL, under
#        --no-rollback: exit NON-ZERO, a rollback-journal.json object is present,
#        partial state records BOTH Marker + Extra, AND (because --no-rollback
#        skipped rollback) the completed ops LANDED on AWS — Marker is at v2 and
#        Extra exists.
#     3. `cdkd rollback --force`: exit 0. Marker is back to v1, Extra is GONE,
#        the journal is GONE, and state.json records exactly the v1 resource set
#        (1 resource: Marker). `cdkd events` shows a rollback run = SUCCEEDED.
#   PHASE J (a journal that outlived a later successful deploy, go-to-k/cdkd#7524):
#     J1. --no-rollback deploy creating Extra (Marker=vJ1) fails on
#         FailingQueue: its segment holds the completed CREATE of Extra; a copy
#         of the journal is kept.
#     J2. Fix forward (Marker=vJ2, Extra kept): succeeds, deletes the journal,
#         and its state save names the J1 segment (`supersededJournalSegments`).
#     J3. Put the J1 journal back, which is what a kill after J2's save (or a
#         failed journal delete) leaves, and run `cdkd rollback --force`: it
#         replays nothing (Extra still exists and stays in state, Marker stays
#         vJ2), says the journal was superseded, and clears it.
#     J4. Deploy back to v1 for the phases below.
#   PHASE R (reverse-replacement, issue #1199):
#     R1. Deploy with REPLACE_SUFFIX=b + INJECT_FAIL under --no-rollback:
#         ReplaceParam is REPLACED (new `-replace-b` created — Name is
#         create-only), then FailingQueue fails. The old `-replace-a` is
#         deleted only in the cleanup phase after every other change succeeded
#         (go-to-k/cdkd#6374), which the failed deploy never reaches: it still
#         exists, untouched (same LastModifiedDate), state keeps it as
#         superseded, and the deploy says so. Journal records the replacement op.
#     R2. `cdkd rollback --force`: exit 0. The replacement is REVERSED —
#         the untouched `-replace-a` re-adopted (same LastModifiedDate, no
#         longer superseded in state), `-replace-b` deleted, journal gone, and
#         the rollback output says it re-adopted the old parameter.
#   PHASE F (--revert-failed, issue #1198):
#     F1. Deploy with MARKER_VALUE=vF + INJECT_UPDATE_FAIL under
#         --no-rollback: Marker updates to vF (completes first), then
#         RevertQueue's UPDATE fails (out-of-range retention). The journal
#         segment carries failedOperations[] with the failed op's pre-op
#         state + ATTEMPTED properties.
#     F2. `cdkd rollback --force --revert-failed`: exit 0. Marker back to v1
#         AND the failed RevertQueue is force-reverted (retention 3600),
#         journal gone.
#   PHASE O (a CREATE that succeeded at AWS, then failed, go-to-k/cdkd#1710):
#     O1. Deploy with INJECT_ORPHAN_CREATE under --no-rollback: OrphanStream's
#         CreateStream succeeds, then its retention follow-up is rejected (9000
#         hours > AWS's 8760 maximum). The stream exists, state has no record,
#         and the journal's failed op carries the stream name with
#         physicalIdRecoveredFromError=true.
#     O2. `cdkd rollback --force --revert-failed`: exit 0, the stream is gone,
#         journal gone.
#     The default paths (go-to-k/cdkd#4584) — none may drop the journal entry
#     that is the stream's only record:
#     O3. The same deploy WITHOUT --no-rollback: the automatic rollback deletes
#         the stream, and the journal is gone.
#     O4. The same with ORPHAN_RETAIN=true (DeletionPolicy: Retain): the
#         automatic rollback keeps the stream in AWS; the fixture deletes it.
#     O5. --no-rollback again, then a PLAIN `cdkd rollback --force` run with
#         AWS_REGION pointed at ANOTHER region (go-to-k/cdkd#4932): exit 0,
#         the stream is gone, journal gone.
#     O6. --no-rollback again, then a deploy WITHOUT INJECT_ORPHAN_CREATE and
#         with a Marker change (go-to-k/cdkd#4600): it succeeds, deletes the
#         stream before it drops the journal, the journal is gone and no state
#         row names the stream; a plain deploy restores Marker.
#     O7. The same with ORPHAN_RETAIN=true (a no-change deploy): the
#         successful deploy keeps the stream in AWS and still drops the
#         journal; the fixture deletes it.
#     O8. The fix-forward: --no-rollback, then a deploy keeping OrphanStream
#         under another name (ORPHAN_FIX_FORWARD=true, go-to-k/cdkd#4606): it
#         exits 0, deletes the first stream (proven another stream by a live
#         read), keeps the fix-forward one ACTIVE in state, and drops the
#         journal; a plain deploy then removes the fix-forward one.
#     O9. --no-rollback (the journal carries the stream's ARN + creation time,
#         go-to-k/cdkd#4655), the stream deleted by hand and its name re-created
#         with the AWS CLI, then a successful deploy: it exits 2, warns that
#         the live identity differs, keeps the new stream ACTIVE and drops the
#         journal; the fixture deletes it.
#     O10. O9's name reuse met by a PLAIN `cdkd rollback --force`
#         (go-to-k/cdkd#4658): exit 2, the mismatch warned, the new stream kept
#         ACTIVE, journal gone; the fixture deletes it.
#     O11. --no-rollback, then `cdkd import` the stream into the second stack
#         (ADOPT_ORPHAN_STREAM=true), then a PLAIN `cdkd rollback --force`
#         (go-to-k/cdkd#4696): exit 2, the holder warned, the stream kept
#         ACTIVE, journal gone; destroying the second stack removes it.
#     O12. --no-rollback, then the stream's journaled identity stripped (the
#         shape every name-keyed type without one journals), then a PLAIN
#         `cdkd rollback --force` (go-to-k/cdkd#4658): exit 2, the "no
#         identity" warning, the stream kept ACTIVE, journal gone.
#   PHASE P (a replacement whose NEW resource was created, then failed,
#   go-to-k/cdkd#4604):
#     P0. Deploy with WITH_REPLACE_STREAM=true: ReplaceStream `-replace-stream-a`.
#     P1. Flip REPLACE_STREAM_SUFFIX=b with REPLACE_STREAM_FAIL=true under
#         --no-rollback: the replacement creates `-replace-stream-b`, whose
#         retention follow-up fails. Both streams exist, state still records
#         `-a`, and the journal carries `-b` as a proven orphan naming `-a` as
#         the replaced record.
#     P2. `cdkd rollback --force --revert-failed`: exit 0, `-b` gone, `-a`
#         ACTIVE and still in state (the failed UPDATE is a no-op, never a
#         force-revert of `-a`), journal gone.
#     P3. The same deploy with the automatic rollback: `-b` deleted, `-a`
#         ACTIVE and still in state, journal gone (the failed UPDATE settles
#         with its orphan: the old stream was never written to).
#     P4. A plain deploy without WITH_REPLACE_STREAM removes `-a`; journal gone.
#   PHASE S (a removal whose delete fails, in the cleanup phase: no rollback,
#   no journal; go-to-k/cdkd#6969, #7209, #7310):
#     S1. Deploy with WITH_SKIP_PAIR=true (clean): SkipBucket + SkipDoomed.
#         Put one object into SkipBucket (no autoDeleteObjects).
#     S2. Deploy WITHOUT the pair and WITHOUT --no-rollback: SkipDoomed's DELETE
#         completes, SkipBucket's DELETE fails (not empty). As in
#         CloudFormation's cleanup phase (DELETE_FAILED, stack UPDATE_COMPLETE),
#         the deploy keeps its changes: exit 2, SkipBucket still recorded,
#         NO rollback journal (nothing is offered to `cdkd rollback`), and the
#         run records the bucket's RESOURCE_FAILED but no ROLLBACK_* event.
#         Until go-to-k/cdkd#6969 this phase drove an automatic rollback that
#         skipped SkipDoomed's completed DELETE (go-to-k/cdkd#3338). A deploy
#         now deletes removals only after it succeeded (go-to-k/cdkd#7209), so
#         no automatic rollback meets a completed DELETE. The skip a deploy
#         can still reach is a delete-first replacement whose new create left
#         an orphan under another id (skip-failed-replaced-deleted). Through a
#         provider's error-path mark it has no known vehicle: a name-keyed id
#         equals the old one, and the minted-id providers checked
#         (SecurityGroup, TargetGroup, ServiceDiscovery Service) delete their
#         partial create. A fired --resource-timeout during a minted-id
#         create's wait (the created-resource sink, e.g. an ALB Scheme flip
#         under --replace) is an UNPROBED candidate (go-to-k/cdkd#7310). The
#         unit suite pins that the segment is kept
#         (deploy-engine-rollback-journal.test.ts).
#     S4. Empty SkipBucket and deploy plainly: SkipBucket deleted, state back to
#         3 resources, journal gone.
#   PHASE 2 (initialDeploy rollback):
#     4. First-ever deploy of a second stack with INJECT_FAIL + --no-rollback:
#        exit non-zero, journal present, InitMarker created.
#     5. `cdkd rollback --force`: exit 0. InitMarker GONE and state.json for that
#        stack REMOVED ENTIRELY (initialDeploy path), journal GONE.
#   PHASE 3 (destroy clean):
#     6b. Deploy stack 1 with INJECT_ORPHAN_CREATE under --no-rollback: the
#         stream exists and only the journal records it (go-to-k/cdkd#4584).
#     6. Destroy stack 1: clean, state gone, the stream deleted, 0 orphans.
#   PHASE D (an orphan cdkd can never delete, go-to-k/cdkd#4633):
#     D1. A fresh --no-rollback deploy with INJECT_ORPHAN_CREATE journals the
#         stream as a proven orphan.
#     D2. A role scoped to this destroy, which may not call kinesis:DeleteStream.
#     D3. `cdkd destroy` as that role fails, keeps the stream and its entry, and its
#         warning names `cdkd rollback <stack> --drop-failed OrphanStream`. The
#         persisted ROLLBACK_RESOURCE_FAILED event names the denial by its class,
#         never AWS's text (account id, role ARN; go-to-k/cdkd#2319).
#     D4. `--drop-failed` of an unknown id, and one without a terminal or
#         --force, are refused and leave the journal byte-identical.
#     D5. `cdkd rollback --drop-failed OrphanStream --force` (the operator's own
#         credentials from here on): exit 0, the entry is gone, every other
#         segment and completed op kept, the stream untouched.
#     D6. `cdkd destroy` now exits 0: state and journal gone, the stream left.
#     D7. The fixture removes the stream and the role.
#   Cleanup (EXIT trap) aggressively removes any orphan SSM params / SQS queues /
#   the Kinesis stream
#   + the events sidecars for BOTH stacks — this test INTENTIONALLY fails a
#   deploy, so the trap must not leak resources.
#
# BSD/macOS-portable: no grep -P, no date -d. Integ-exit-code-capture pattern
# (bash ...; rc=$?) so a piped/teed harness can't mask a failure; the script
# prints an explicit "[verify] PASS" only at the very end.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

STACK="CdkdRollbackCommandExample"
INIT_STACK="CdkdRollbackCommandInitial"
MARKER_NAME="${STACK}-marker"
EXTRA_NAME="${STACK}-extra"
REPLACE_A_NAME="${STACK}-replace-a"
REPLACE_B_NAME="${STACK}-replace-b"
REVERT_QUEUE_NAME="${STACK}-revert-queue"
FAILING_QUEUE_NAME="${STACK}-failing-queue"
INIT_MARKER_NAME="${INIT_STACK}-marker"
INIT_FAILING_QUEUE_NAME="${INIT_STACK}-failing-queue"
SKIP_DOOMED_NAME="${STACK}-skip-doomed"
ORPHAN_STREAM_NAME="${STACK}-orphan-stream"
# PHASE O step O8's fix-forward stream (ORPHAN_FIX_FORWARD=true).
FIX_FORWARD_STREAM_NAME="${STACK}-orphan-stream-b"
# PHASE P's replaced stream (suffix a) and the replacement's new one (suffix b).
REPLACE_STREAM_A_NAME="${STACK}-replace-stream-a"
REPLACE_STREAM_B_NAME="${STACK}-replace-stream-b"
# PHASE O step O5's ambient region: any region other than the stack's
# (go-to-k/cdkd#4932).
if [ "${REGION}" = "us-west-2" ]; then O5_AMBIENT_REGION="us-east-1"; else O5_AMBIENT_REGION="us-west-2"; fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/rollback-command"
CLI="node ${REPO_ROOT}/dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET env var is required"
  exit 1
fi

# Shared S3 VERSION helpers (issue #2096). Sourced by ABSOLUTE path rather than
# the usual `. ../s3-versions.sh`, because this fixture does not `cd` into its
# own directory until step 1 and the keys below are derived before that.
. "${REPO_ROOT}/tests/integration/s3-versions.sh"

STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
# The lock key. Since issue #2346 site 5 this is a POSITIVE subject rather than
# a negative control: cdkd purges its noncurrent versions on every release, and
# step 4b3 asserts that. The negative control moved to `state.json` (sites 1-3,
# whose history IS the state-recovery capability) -- see step 4b2.
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
INIT_STATE_KEY="cdkd/${INIT_STACK}/${REGION}/state.json"
INIT_JOURNAL_KEY="cdkd/${INIT_STACK}/${REGION}/rollback-journal.json"

# PHASE S's bucket name carries the account (S3 names are global); the stack
# lower-cases its own name into it.
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
SKIP_BUCKET_NAME="$(printf '%s' "${STACK}" | tr '[:upper:]' '[:lower:]')-skip-${ACCOUNT_ID}-${REGION}"
# PHASE D runs one destroy as a role that may not call kinesis:DeleteStream.
DENY_ROLE_PREFIX="cdkd-rollback-drop-deny-"
DENY_ROLE="${DENY_ROLE_PREFIX}$(date +%s)-$$"
DENY_POLICY_NAME="cdkd-rollback-drop-deny"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# --- Read an SSM parameter's value. Called only where the parameter is
# expected to exist, so a failure aborts loudly under set -e (the probe is the
# tail-less LAST command of the body — legal per #1120). ---
ssm_value() { # usage: ssm_value <name>
  aws ssm get-parameter --name "$1" --region "${REGION}" \
    --query 'Parameter.Value' --output text
}

# --- Count resources recorded in a stack's cdkd state.json (echoes a number,
# or 'gone' when the state object is absent). ---
# ReplaceParam's old parameter's LastModifiedDate: unchanged across a deploy
# and rollback that never wrote it, new on a re-create. Fails when it is gone.
replace_a_modified() {
  aws ssm get-parameter --name "${REPLACE_A_NAME}" --region "${REGION}" \
    --query 'Parameter.LastModifiedDate' --output text
}

# How many superseded resources the stack's state records under physical id
# "$1" (go-to-k/cdkd#6374: an old resource whose delete waits for the cleanup
# phase).
state_superseded_count() { # usage: state_superseded_count <physical-id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r --arg id "$1" '[.supersededResources // [] | .[] | select(.state.physicalId == $id)] | length'
}

state_resource_count() { # usage: state_resource_count <state-key>
  local body
  if ! body="$(aws s3 cp "s3://${STATE_BUCKET}/$1" - 2>/dev/null)"; then
    echo "gone"
    return 0
  fi
  echo "${body}" | jq '(.resources // {}) | length'
}

# --- Whether a stack's cdkd state.json records a logical id (echoes
# true/false). The state object must exist: a failed read aborts under set -e. ---
state_has_resource() { # usage: state_has_resource <state-key> <logical-id>
  aws s3 cp "s3://${STATE_BUCKET}/$1" - | jq --arg id "$2" '(.resources // {}) | has($id)'
}

# --- Delete PHASE O's stream and wait until it is gone. A stream still
# CREATING / UPDATING refuses DeleteStream with ResourceInUseException, so that
# one is retried rather than swallowed. Returns non-zero if it is still there. ---
delete_orphan_stream() { # usage: delete_orphan_stream [<stream name>]
  local stream="${1:-${ORPHAN_STREAM_NAME}}" out i
  for i in $(seq 1 36); do
    if out="$(aws kinesis delete-stream --stream-name "${stream}" --enforce-consumer-deletion \
      --region "${REGION}" 2>&1)"; then
      break
    fi
    grep -q 'ResourceNotFoundException' <<<"${out}" && return 0
    grep -q 'ResourceInUseException' <<<"${out}" || { echo "[verify] delete-stream: ${out}" >&2; return 1; }
    sleep 5
  done
  # Only ResourceNotFoundException is "gone"; any other probe failure is
  # retried and, if it persists, reported rather than read as gone.
  for i in $(seq 1 36); do
    if ! out="$(aws kinesis describe-stream-summary --stream-name "${stream}" \
      --region "${REGION}" 2>&1)"; then
      grep -q 'ResourceNotFoundException' <<<"${out}" && return 0
    fi
    sleep 5
  done
  echo "[verify] ${stream} not confirmed gone: ${out}" >&2
  return 1
}

# DeleteStream is asynchronous: the stream sits in DELETING before it is gone.
# Waits up to ~150s; the caller's assert_gone is the verdict.
wait_orphan_stream_gone() { # usage: wait_orphan_stream_gone [<stream name>]
  local _i stream="${1:-${ORPHAN_STREAM_NAME}}"
  for _i in $(seq 1 30); do
    gone_probe aws kinesis describe-stream-summary --stream-name "${stream}" --region "${REGION}" && return 0
    sleep 5
  done
  return 0
}

# PREMISE for an arm that must delete the stream later: it exists now, state
# has no record of it, and the newest journal segment carries its proven id.
assert_orphan_stream_journaled() { # usage: assert_orphan_stream_journaled "<when>"
  local when="$1" body op status
  if ! status="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
    --query 'StreamDescriptionSummary.StreamStatus' --output text)"; then
    echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} does not exist ${when} -- the CREATE failed before CreateStream"
    exit 1
  fi
  if [ "$(state_has_resource "${STATE_KEY}" OrphanStream)" != "false" ]; then
    echo "[verify] FAIL: state records OrphanStream ${when} (expected no record for a CREATE that threw)"
    exit 1
  fi
  if ! body="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"; then
    echo "[verify] FAIL: no rollback journal ${when}"
    exit 1
  fi
  if ! op="$(printf '%s' "${body}" | jq -c '[.segments[-1].failedOperations[]? | select(.logicalId == "OrphanStream")] | first // empty')"; then
    echo "[verify] FAIL: could not parse the rollback journal ${when}"
    exit 1
  fi
  if [ -z "${op}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalId // "<absent>"')" != "${ORPHAN_STREAM_NAME}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')" != "true" ]; then
    echo "[verify] FAIL: the journal does not carry OrphanStream's proven id ${when} (op: ${op:-<none>})"
    exit 1
  fi
  echo "[verify] ${ORPHAN_STREAM_NAME} (${status}) is journaled with its proven id ${when}"
}

# Delete PHASE D's deny role: this run's own, plus any a past run left behind
# more than an hour ago (the name carries its creation epoch), never a
# concurrent run's. Idempotent and soft-failing.
delete_deny_roles() {
  (
    set +eu
    now="$(date +%s)"
    roles="$(aws iam list-roles \
      --query "Roles[?starts_with(RoleName, '${DENY_ROLE_PREFIX}')].RoleName" --output text 2>/dev/null)"
    for r in ${roles}; do
      [ "${r}" = "None" ] && continue
      created="${r#"${DENY_ROLE_PREFIX}"}"
      created="${created%%-*}"
      if [ "${r}" != "${DENY_ROLE}" ]; then
        case "${created}" in '' | *[!0-9]*) continue ;; esac
        [ $((now - created)) -gt 3600 ] || continue
      fi
      aws iam delete-role-policy --role-name "${r}" --policy-name "${DENY_POLICY_NAME}" >/dev/null 2>&1
      aws iam delete-role --role-name "${r}" >/dev/null 2>&1 \
        || echo "[verify] cleanup: could not delete role ${r}; delete it by hand" >&2
    done
  )
}

aggressive_cleanup() {
  echo "[verify] aggressive cleanup: sweeping any fixture orphans"
  delete_deny_roles
  (
  set +eu
  local name q_url
  for name in "${MARKER_NAME}" "${EXTRA_NAME}" "${REPLACE_A_NAME}" "${REPLACE_B_NAME}" "${INIT_MARKER_NAME}" "${SKIP_DOOMED_NAME}"; do
    aws ssm delete-parameter --name "${name}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for name in "${FAILING_QUEUE_NAME}" "${REVERT_QUEUE_NAME}" "${INIT_FAILING_QUEUE_NAME}"; do
    q_url="$(aws sqs get-queue-url --queue-name "${name}" --region "${REGION}" \
      --query 'QueueUrl' --output text 2>/dev/null || true)"
    if [ -n "${q_url}" ] && [ "${q_url}" != "None" ]; then
      aws sqs delete-queue --queue-url "${q_url}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  # PHASE O's stream is the resource the phase deliberately orphans.
  delete_orphan_stream || echo "[verify] cleanup: ${ORPHAN_STREAM_NAME} may still exist -- delete it by hand"
  delete_orphan_stream "${FIX_FORWARD_STREAM_NAME}" || echo "[verify] cleanup: ${FIX_FORWARD_STREAM_NAME} may still exist -- delete it by hand"
  for name in "${REPLACE_STREAM_A_NAME}" "${REPLACE_STREAM_B_NAME}"; do
    delete_orphan_stream "${name}" || echo "[verify] cleanup: ${name} may still exist -- delete it by hand"
  done
  # PHASE S's bucket holds an object on purpose; empty it before the delete.
  aws s3 rm "s3://${SKIP_BUCKET_NAME}" --recursive >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${SKIP_BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  )
}

# Every cdkd run's log goes under LOG_DIR, which `cleanup` and the success path
# remove: a log can hold AWS's text, and PHASE D's --verbose destroy names the
# deny role's ARN on a debug line.
LOG_DIR="$(mktemp -d)"

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${STACK}"
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INIT_STATE_KEY}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${INIT_STACK}"
      ${CLI} destroy "${INIT_STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    aggressive_cleanup
  fi
  # ALWAYS remove the events / journal / state sidecars for BOTH stacks so the
  # integ leaves nothing behind (events deliberately survive destroy).
  echo "[verify] cleanup: remove sidecars for both stacks"
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${INIT_STACK}/" --recursive >/dev/null 2>&1 || true
  rm -rf "${LOG_DIR}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 1: install + build cdkd (root) + fixture deps"
(cd "${REPO_ROOT}" && CI=true pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi

# ---------------------------------------------------------------------------
# PHASE 1: v1 clean → v2 --no-rollback failure → cdkd rollback
# ---------------------------------------------------------------------------
echo "[verify] step 2: deploy ${STACK} v1 (clean, Marker=v1)"
MARKER_VALUE=v1 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"

V1_MARKER="$(ssm_value "${MARKER_NAME}")"
if [ "${V1_MARKER}" != "v1" ]; then
  echo "[verify] FAIL: after v1 deploy, Marker value is '${V1_MARKER}' (expected 'v1')"
  exit 1
fi
V1_COUNT="$(state_resource_count "${STATE_KEY}")"
if [ "${V1_COUNT}" != "3" ]; then
  echo "[verify] FAIL: v1 state records ${V1_COUNT} resource(s) (expected 3: Marker + ReplaceParam + RevertQueue)"
  exit 1
fi
echo "[verify] step 2 ok: v1 deployed, Marker=v1, state has 3 resources"

echo "[verify] step 3: deploy ${STACK} v2 (Marker=v2 + Extra + INJECT_FAIL) --no-rollback (expect FAILURE)"
set +e
MARKER_VALUE=v2 WITH_EXTRA=true INJECT_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-v2.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-v2.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "[verify] FAIL: v2 --no-rollback deploy unexpectedly SUCCEEDED (rc=0)"
  exit 1
fi
echo "[verify] step 3 ok: v2 --no-rollback deploy failed (rc=${DEPLOY_RC})"

echo "[verify] step 3a: assert the rollback journal was written"
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null 2>&1; then
  echo "[verify] FAIL: no rollback journal at s3://${STATE_BUCKET}/${JOURNAL_KEY}"
  exit 1
fi
echo "[verify]   ok: rollback journal present"

# --- PREMISE for the version arm at step 4b1 -------------------------------
# That arm certifies that the journal's history is GONE after a clean
# rollback. `0 versions AND 0 leaks` is not a pass, it is an arm that did
# nothing -- so establish here, while the journal is still a live object, that
# there IS a body for the purge to have to remove. `head-object` above already
# proves the CURRENT version is a real object rather than a delete marker; this
# adds the count, and distinguishes "zero" from "could not list" via the
# helper's tri-state (it returns 1 on a failed LIST).
if ! JOURNAL_VERSIONS_BEFORE="$(s3_count_key_versions "${STATE_BUCKET}" "${JOURNAL_KEY}" all)"; then
  echo "[verify] FAIL: could not list object versions for s3://${STATE_BUCKET}/${JOURNAL_KEY}." >&2
  echo "         The step 4b1 version assertion would be unverifiable, so failing here instead." >&2
  exit 1
fi
if [ "${JOURNAL_VERSIONS_BEFORE}" -lt 1 ]; then
  echo "[verify] FAIL: the journal key holds ${JOURNAL_VERSIONS_BEFORE} version(s) while head-object says it exists." >&2
  echo "         Step 4b1 would then certify a purge that had nothing to purge." >&2
  exit 1
fi
echo "[verify]   ok: journal key holds ${JOURNAL_VERSIONS_BEFORE} version row(s) before the rollback"

echo "[verify] step 3b: assert --no-rollback left the completed ops on AWS + in partial state"
V2_MARKER="$(ssm_value "${MARKER_NAME}")"
if [ "${V2_MARKER}" != "v2" ]; then
  echo "[verify] FAIL: after v2 --no-rollback, Marker value is '${V2_MARKER}' (expected 'v2' — the update landed and was NOT rolled back)"
  exit 1
fi
if ! aws ssm get-parameter --name "${EXTRA_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: Extra parameter ${EXTRA_NAME} missing after v2 --no-rollback (should have been created)"
  exit 1
fi
V2_COUNT="$(state_resource_count "${STATE_KEY}")"
if [ "${V2_COUNT}" != "4" ]; then
  echo "[verify] FAIL: v2 partial state records ${V2_COUNT} resource(s) (expected 4: Marker + Extra + ReplaceParam + RevertQueue)"
  exit 1
fi
echo "[verify] step 3b ok: Marker=v2 on AWS, Extra created, partial state has 4 resources"

echo "[verify] step 4: cdkd rollback ${STACK} --force (expect exit 0)"
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force

echo "[verify] step 4a: assert the update was reverted + the created resource is gone"
POST_MARKER="$(ssm_value "${MARKER_NAME}")"
if [ "${POST_MARKER}" != "v1" ]; then
  echo "[verify] FAIL: after rollback, Marker value is '${POST_MARKER}' (expected 'v1' — the UPDATE was not reverted)"
  exit 1
fi
assert_gone "Extra parameter ${EXTRA_NAME} still exists — rollback did not delete the v2-created resource" \
  aws ssm get-parameter --name "${EXTRA_NAME}" --region "${REGION}"
echo "[verify]   ok: Marker reverted to v1, Extra deleted"

echo "[verify] step 4b: assert the journal is gone and state matches v1"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after a clean rollback"
  exit 1
fi
POST_COUNT="$(state_resource_count "${STATE_KEY}")"
if [ "${POST_COUNT}" != "3" ]; then
  echo "[verify] FAIL: post-rollback state records ${POST_COUNT} resource(s) (expected 3: the v1 resource set)"
  exit 1
fi

echo "[verify] step 4b ok: journal gone, state back to the v1 resource set"

# --- step 4b1: the journal's NONCURRENT VERSIONS are gone too (issue #2346) ---
#
# Step 4b's `head-object` probe is NOT this. The state bucket is VERSIONED
# (`cdkd bootstrap` turns versioning on), so a bare `DeleteObject` writes a
# DELETE MARKER: `head-object` answers 404 while every earlier body stays
# readable through `GetObject --version-id`. That is the whole defect -- the
# journal's `failedOperations[].attemptedProperties` is the properties of the
# FAILED write verbatim, measured 2026-08-20 on
# CdkdDeletionPolicySnapshotHeavyExample as four surviving versions each
# carrying a literal `"MasterUserPassword": "Cdkdcf2f..."`. So step 4b passes
# identically with the fix reverted, and this is the arm that does not.
#
# WHY THE ASSERTION IS `all == 1` AND NOT MERELY "nothing survives".
# An absence is also produced by a run that died before writing a journal, and
# by a teardown sweep having already run. `all == 1` is a POSITIVE marker of
# the fixed path: exactly one row survives, and it can only be the CURRENT
# delete marker that cdkd's own `DeleteObject` wrote -- the purge filters on
# `IsLatest` and so can never remove it. Expected rows here:
#
#   fixed    [DM_latest]                      -> all 1, noncurrent 0
#   reverted [DM_latest, journal body, DM_0]  -> all 3, noncurrent 2
#
# (`DM_0` is the delete marker the step-2 CLEAN deploy wrote over a key that
# never existed -- `deleteRollbackJournal` runs on the success path too.)
echo "[verify] step 4b1: assert the journal's NONCURRENT versions were purged, not just delete-markered"
if ! JOURNAL_ALL_AFTER="$(s3_count_key_versions "${STATE_BUCKET}" "${JOURNAL_KEY}" all)"; then
  echo "[verify] FAIL: could not list object versions for s3://${STATE_BUCKET}/${JOURNAL_KEY} after the rollback." >&2
  echo "         An unverified purge is not a verified purge - failing rather than assuming." >&2
  exit 1
fi
if ! JOURNAL_NONCURRENT_AFTER="$(s3_count_key_versions "${STATE_BUCKET}" "${JOURNAL_KEY}" noncurrent)"; then
  echo "[verify] FAIL: could not list noncurrent versions for s3://${STATE_BUCKET}/${JOURNAL_KEY}." >&2
  exit 1
fi
if [ "${JOURNAL_ALL_AFTER}" -ne 1 ] || [ "${JOURNAL_NONCURRENT_AFTER}" -ne 0 ]; then
  echo "[verify] FAIL: after a clean rollback the journal key holds ${JOURNAL_ALL_AFTER} row(s)" >&2
  echo "         (${JOURNAL_NONCURRENT_AFTER} noncurrent); expected exactly 1 row, the current delete marker," >&2
  echo "         and 0 noncurrent. ${JOURNAL_VERSIONS_BEFORE} row(s) existed before the rollback, so the" >&2
  echo "         journal body was really there to be removed. Inspect with:" >&2
  echo "           aws s3api list-object-versions --bucket ${STATE_BUCKET} --prefix ${JOURNAL_KEY}" >&2
  exit 1
fi
echo "[verify]   ok: journal key down to 1 row (the current delete marker), 0 noncurrent"

# NEGATIVE CONTROL. Every assertion above is also satisfied by a purge that
# fired on EVERYTHING in the state bucket, which would be a different and worse
# bug. The control is `state.json`: issue #2346 deliberately leaves it alone
# (sites 1-3), because its noncurrent versions ARE the state-recovery
# capability versioning is enabled for, and it is documented as never-purged in
# three places -- so it is the key most likely to break LOUDLY if a future
# purge over-reaches. By this point the fixture has deployed twice and rolled
# back once, so its history is guaranteed non-empty rather than merely likely.
#
# THIS CONTROL USED TO BE `lock.json`, AND HAD TO MOVE. Site 5 now purges the
# lock key on every release, so `LOCK_NONCURRENT >= 1` stopped discriminating
# -- and worse, it would have kept PASSING on accumulated delete markers from
# an un-reaped crash while its comment ("as site 5 intends") became false: a
# fixture that is green and meaningless. Step 4b3 below asserts the NEW lock
# invariant instead, so the pair still fences both directions.
echo "[verify] step 4b2: negative control - state.json history must SURVIVE"
if ! STATE_NONCURRENT="$(s3_count_key_versions "${STATE_BUCKET}" "${STATE_KEY}" noncurrent)"; then
  echo "[verify] FAIL: could not list noncurrent versions for s3://${STATE_BUCKET}/${STATE_KEY}." >&2
  echo "         Without this count the step 4b1 assertion cannot be told apart from a purge-everything bug." >&2
  exit 1
fi
if [ "${STATE_NONCURRENT}" -lt 1 ]; then
  echo "[verify] FAIL: state.json has ${STATE_NONCURRENT} noncurrent version(s) after two deploys and a" >&2
  echo "         rollback. Either a purge is running on keys issue #2346 sites 1-3 exclude - which would" >&2
  echo "         destroy the state-recovery capability - or state is no longer written per deploy. Both" >&2
  echo "         make step 4b1's result meaningless." >&2
  exit 1
fi
echo "[verify]   ok: ${STATE_NONCURRENT} noncurrent state.json version(s) survive, as sites 1-3 intend"

# POSITIVE assertion for issue #2346 SITE 5, the twin of step 4b1. The last
# cdkd command was `cdkd rollback`, which released the lock, so the key must be
# down to exactly one row -- the CURRENT delete marker that release wrote,
# which the purge can never remove because it filters on `IsLatest`.
#
# `all == 1` rather than "nothing survives", for the same reason step 4b1 gives:
# an absence is also what a run that never acquired a lock shows. Expected rows:
#
#   fixed    [DM_latest]                                  -> all 1, noncurrent 0
#   reverted [DM_latest, acquire body, N renewal bodies,
#             the previous commands' delete markers]      -> all >= 3
echo "[verify] step 4b3: assert the LOCK key's noncurrent versions were purged (issue #2346 site 5)"
if ! LOCK_ALL="$(s3_count_key_versions "${STATE_BUCKET}" "${LOCK_KEY}" all)"; then
  echo "[verify] FAIL: could not list object versions for s3://${STATE_BUCKET}/${LOCK_KEY}." >&2
  echo "         An unverified purge is not a verified purge - failing rather than assuming." >&2
  exit 1
fi
if ! LOCK_NONCURRENT="$(s3_count_key_versions "${STATE_BUCKET}" "${LOCK_KEY}" noncurrent)"; then
  echo "[verify] FAIL: could not list noncurrent versions for s3://${STATE_BUCKET}/${LOCK_KEY}." >&2
  exit 1
fi
if [ "${LOCK_ALL}" -ne 1 ] || [ "${LOCK_NONCURRENT}" -ne 0 ]; then
  echo "[verify] FAIL: after two deploys and a rollback the lock key holds ${LOCK_ALL} row(s)" >&2
  echo "         (${LOCK_NONCURRENT} noncurrent); expected exactly 1 row, the current delete marker the" >&2
  echo "         last release wrote, and 0 noncurrent. Before issue #2346 site 5 this key was the" >&2
  echo "         fastest-growing object in the bucket (452 versions measured on one key). Inspect with:" >&2
  echo "           aws s3api list-object-versions --bucket ${STATE_BUCKET} --prefix ${LOCK_KEY}" >&2
  exit 1
fi
echo "[verify]   ok: lock key down to 1 row (the current delete marker), 0 noncurrent (issue #2346 site 5)"

echo "[verify] step 4c: assert cdkd events recorded a rollback run = SUCCEEDED"
EVENTS_JSON="$(${CLI} events "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --format json 2>&1)"
RB_CMD="$(echo "${EVENTS_JSON}" | jq -r '.runs[0].command')"
RB_RESULT="$(echo "${EVENTS_JSON}" | jq -r '.runs[0].result')"
if [ "${RB_CMD}" != "rollback" ] || [ "${RB_RESULT}" != "SUCCEEDED" ]; then
  echo "[verify] FAIL: newest run is not a SUCCEEDED rollback (command=${RB_CMD} result=${RB_RESULT})"
  echo "${EVENTS_JSON}" | sed 's/^/  /'
  exit 1
fi
echo "[verify] step 4c ok: newest run = rollback / SUCCEEDED"

# ---------------------------------------------------------------------------
# PHASE J: a journal that outlived a later successful deploy (go-to-k/cdkd#7524)
# ---------------------------------------------------------------------------
echo "[verify] step J1: deploy ${STACK} (Marker=vJ1 + Extra + INJECT_FAIL) --no-rollback (expect FAILURE)"
set +e
MARKER_VALUE=vJ1 WITH_EXTRA=true INJECT_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-j1.log" 2>&1
J1_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-j1.log" || true
if [ "${J1_RC}" -eq 0 ]; then
  echo "[verify] FAIL: J1 --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
# The journal a kill after the next deploy's save (or its failed delete) leaves.
aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" "${LOG_DIR}/stale-journal.json" >/dev/null
J1_SEGMENT_TS="$(jq -r '.segments[-1].timestamp' "${LOG_DIR}/stale-journal.json")"
# The synthesized logical id of the `Extra` construct (path-derived, stable).
EXTRA_LOGICAL_ID="Extra6C4EAC05"
J1_CREATES="$(jq -r --arg id "${EXTRA_LOGICAL_ID}" '[.segments[-1].operations[]? | select(.changeType == "CREATE" and .logicalId == $id)] | length' "${LOG_DIR}/stale-journal.json")"
if [ "${J1_CREATES}" != "1" ]; then
  echo "[verify] FAIL: J1's journal segment holds ${J1_CREATES} completed CREATE(s) of Extra (expected 1: the op a stale replay would delete)"
  exit 1
fi
echo "[verify] step J1 ok: journal segment ${J1_SEGMENT_TS} holds the completed CREATE of Extra"

echo "[verify] step J2: fix forward (Marker=vJ2, Extra kept) — expect SUCCESS, journal deleted"
MARKER_VALUE=vJ2 WITH_EXTRA=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: the successful J2 deploy left the rollback journal"
  exit 1
fi
J2_STAMP="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --argjson ts "${J1_SEGMENT_TS}" \
  '[.supersededJournalSegments[]? | select(.timestamp == $ts)] | length')"
if [ "${J2_STAMP}" != "1" ]; then
  echo "[verify] FAIL: the J2 success save does not name journal segment ${J1_SEGMENT_TS} in supersededJournalSegments"
  exit 1
fi
echo "[verify] step J2 ok: journal deleted, the success save names segment ${J1_SEGMENT_TS}"

echo "[verify] step J3: put the J1 journal back (what a kill after J2's save leaves) and run cdkd rollback"
aws s3 cp "${LOG_DIR}/stale-journal.json" "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-cmd-j3.log" 2>&1
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-j3.log" || true
if ! grep -q 'a later successful deploy superseded' "${LOG_DIR}/rollback-cmd-j3.log"; then
  echo "[verify] FAIL: cdkd rollback did not report the journal as superseded by the J2 success"
  exit 1
fi
if ! aws ssm get-parameter --name "${EXTRA_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: cdkd rollback deleted ${EXTRA_NAME}, which the successful J2 deploy kept (go-to-k/cdkd#7524)"
  exit 1
fi
J3_MARKER="$(ssm_value "${MARKER_NAME}")"
if [ "${J3_MARKER}" != "vJ2" ]; then
  echo "[verify] FAIL: after cdkd rollback, Marker is '${J3_MARKER}' (expected 'vJ2': the success's value, not reset under it)"
  exit 1
fi
if [ "$(state_has_resource "${STATE_KEY}" "${EXTRA_LOGICAL_ID}")" != "true" ]; then
  echo "[verify] FAIL: cdkd rollback dropped Extra from state"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: cdkd rollback left the superseded journal in place"
  exit 1
fi
echo "[verify] step J3 ok: Extra kept, Marker=vJ2, journal cleared"

echo "[verify] step J4: deploy back to v1 (Extra removed) for the phases below"
MARKER_VALUE=v1 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
J4_COUNT="$(state_resource_count "${STATE_KEY}")"
if [ "${J4_COUNT}" != "3" ]; then
  echo "[verify] FAIL: after J4 state records ${J4_COUNT} resource(s) (expected 3)"
  exit 1
fi
if [ "$(ssm_value "${MARKER_NAME}")" != "v1" ]; then
  echo "[verify] FAIL: after J4 Marker is not v1"
  exit 1
fi
echo "[verify] step J4 ok: back to the v1 resource set, Marker=v1"

# ---------------------------------------------------------------------------
# PHASE R: reverse-replacement rollback (issue #1199)
# ---------------------------------------------------------------------------
echo "[verify] step R1: deploy ${STACK} with REPLACE_SUFFIX=b + INJECT_FAIL --no-rollback (expect FAILURE after the replacement)"
R0_A_MODIFIED="$(replace_a_modified)"
# --force-stateful-recreation: AWS::SSM::Parameter is a stateful type, so the
# property-driven replacement (create-only Name change) requires the explicit
# data-loss confirmation flag.
set +e
REPLACE_SUFFIX=b INJECT_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback --force-stateful-recreation > "${LOG_DIR}/rollback-cmd-replace.log" 2>&1
REPLACE_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-replace.log" || true
if [ "${REPLACE_RC}" -eq 0 ]; then
  echo "[verify] FAIL: REPLACE_SUFFIX=b --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null 2>&1; then
  echo "[verify] FAIL: no rollback journal after the replacement deploy"
  exit 1
fi
# The replacement landed: new-named param exists. go-to-k/cdkd#6374: the
# failed deploy never sent the old one's delete, so it exists, untouched, and
# state keeps it as superseded. AWS and state before the wording.
if ! aws ssm get-parameter --name "${REPLACE_B_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${REPLACE_B_NAME} missing — the replacement did not land"
  exit 1
fi
if ! R1_A_MODIFIED="$(replace_a_modified)"; then
  echo "[verify] FAIL: old ${REPLACE_A_NAME} is gone after the failed deploy — a failed deploy must never send the replaced resource's delete (go-to-k/cdkd#6374)"
  exit 1
fi
if [ "${R1_A_MODIFIED}" != "${R0_A_MODIFIED}" ]; then
  echo "[verify] FAIL: old ${REPLACE_A_NAME} was modified by the failed deploy (LastModifiedDate ${R0_A_MODIFIED} -> ${R1_A_MODIFIED}): it was deleted and re-created, or written"
  exit 1
fi
R1_SUPERSEDED="$(state_superseded_count "${REPLACE_A_NAME}")"
if [ "${R1_SUPERSEDED}" != "1" ]; then
  echo "[verify] FAIL: state records ${R1_SUPERSEDED} superseded resource(s) named ${REPLACE_A_NAME} after the failed deploy (expected 1: kept for a later run)"
  exit 1
fi
if ! grep -qF "(${REPLACE_A_NAME}) was not deleted: the deploy failed first" "${LOG_DIR}/rollback-cmd-replace.log"; then
  echo "[verify] FAIL: the failed deploy did not say old ${REPLACE_A_NAME} was not deleted (output above)"
  exit 1
fi
echo "[verify] step R1 ok: replacement landed (b created, a kept for the cleanup phase), journal present"

echo "[verify] step R2: cdkd rollback ${STACK} --force (expect reverse-replacement, exit 0)"
# Success-expected, but echo the captured output BEFORE asserting the exit
# code — a bare invocation under `set -e` would abort before the sed echo,
# losing the failing rollback's output from the harness log (issue #1220).
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-cmd-replace-rb.log" 2>&1
R2_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-replace-rb.log" || true
if [ "${R2_RC}" -ne 0 ]; then
  echo "[verify] FAIL: reverse-replacement rollback exited ${R2_RC} (output above)"
  exit 1
fi
if ! grep -qi 'reverse-replace\|Reversing replacement' "${LOG_DIR}/rollback-cmd-replace-rb.log"; then
  echo "[verify] FAIL: rollback output does not mention the reverse-replacement"
  exit 1
fi
# AWS and state first: the SAME old parameter is back in the stack, and no
# superseded entry is left for the next deploy to delete it by.
if ! R2_A_MODIFIED="$(replace_a_modified)"; then
  echo "[verify] FAIL: ${REPLACE_A_NAME} is gone after the reverse-replacement"
  exit 1
fi
if [ "${R2_A_MODIFIED}" != "${R0_A_MODIFIED}" ]; then
  echo "[verify] FAIL: ${REPLACE_A_NAME} was re-created or written by the rollback (LastModifiedDate ${R0_A_MODIFIED} -> ${R2_A_MODIFIED}); it must be re-adopted untouched (go-to-k/cdkd#6374)"
  exit 1
fi
R2_SUPERSEDED="$(state_superseded_count "${REPLACE_A_NAME}")"
if [ "${R2_SUPERSEDED}" != "0" ]; then
  echo "[verify] FAIL: state still records ${REPLACE_A_NAME} as superseded after the rollback re-adopted it — the next deploy would delete the stack's live parameter"
  exit 1
fi
R2_A_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "${REPLACE_A_NAME}" '[.resources[] | select(.physicalId == $id)] | length')"
if [ "${R2_A_ID}" != "1" ]; then
  echo "[verify] FAIL: state records ${R2_A_ID} resource(s) named ${REPLACE_A_NAME} after the rollback (expected 1: ReplaceParam re-pointed at it)"
  exit 1
fi
assert_gone "new ${REPLACE_B_NAME} still exists — the reverse-replacement did not delete it" \
  aws ssm get-parameter --name "${REPLACE_B_NAME}" --region "${REGION}"
if ! grep -qF "(${REPLACE_A_NAME}) was not deleted yet — re-adopting it" "${LOG_DIR}/rollback-cmd-replace-rb.log"; then
  echo "[verify] FAIL: the rollback did not say it re-adopted the untouched old ${REPLACE_A_NAME} (output above)"
  exit 1
fi
# go-to-k/cdkd#6655 (D5): an SSM parameter records no AWS-assigned id, so the
# re-adopt says cdkd could not prove it is the one it created, once, with the
# single-record `cdkd state orphan` way out; uncounted, so the exit above stays 0.
R2_UNVERIFIED="$(grep -cF 'cdkd could not prove that the resource AWS reports under the old id of ReplaceParam' "${LOG_DIR}/rollback-cmd-replace-rb.log" || true)"
if [ "${R2_UNVERIFIED}" != "1" ]; then
  echo "[verify] FAIL: the re-adopt printed ${R2_UNVERIFIED} unverified-identity warning line(s) for ReplaceParam (expected 1, go-to-k/cdkd#6655)"
  exit 1
fi
if ! grep -F 'cdkd could not prove' "${LOG_DIR}/rollback-cmd-replace-rb.log" | grep -qF 'cdkd state orphan'; then
  echo "[verify] FAIL: the unverified-identity warning does not name cdkd state orphan (go-to-k/cdkd#6655)"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the reverse-replacement rollback"
  exit 1
fi
R2_COUNT="$(state_resource_count "${STATE_KEY}")"
if [ "${R2_COUNT}" != "3" ]; then
  echo "[verify] FAIL: post-reverse-replacement state records ${R2_COUNT} resource(s) (expected 3)"
  exit 1
fi
echo "[verify] step R2 ok: replacement reversed (a re-adopted untouched, b deleted), journal gone"

# ---------------------------------------------------------------------------
# PHASE F: --revert-failed (issue #1198)
# ---------------------------------------------------------------------------
echo "[verify] step F1: deploy ${STACK} with MARKER_VALUE=vF + INJECT_UPDATE_FAIL --no-rollback (expect FAILURE on the RevertQueue UPDATE)"
set +e
MARKER_VALUE=vF INJECT_UPDATE_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-updfail.log" 2>&1
UPDFAIL_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-updfail.log" || true
if [ "${UPDFAIL_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_UPDATE_FAIL --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
FM_MARKER="$(ssm_value "${MARKER_NAME}")"
if [ "${FM_MARKER}" != "vF" ]; then
  echo "[verify] FAIL: Marker is '${FM_MARKER}' (expected 'vF' — the completed update should have landed before the queue UPDATE failed)"
  exit 1
fi
echo "[verify] step F1a: assert the journal records failedOperations with the attempted properties"
JOURNAL_BODY="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
FAILED_COUNT="$(echo "${JOURNAL_BODY}" | jq '.segments[-1].failedOperations | length')"
FAILED_ID="$(echo "${JOURNAL_BODY}" | jq -r '.segments[-1].failedOperations[0].logicalId')"
FAILED_ATTEMPTED="$(echo "${JOURNAL_BODY}" | jq -r '.segments[-1].failedOperations[0].attemptedProperties.MessageRetentionPeriod')"
FAILED_PREV="$(echo "${JOURNAL_BODY}" | jq -r '.segments[-1].failedOperations[0].previousState.properties.MessageRetentionPeriod')"
if [ "${FAILED_COUNT}" != "1" ] || [ "${FAILED_ID}" != "RevertQueue" ]; then
  echo "[verify] FAIL: journal failedOperations wrong (count=${FAILED_COUNT} id=${FAILED_ID})"
  exit 1
fi
if [ "${FAILED_ATTEMPTED}" != "9999999" ] || [ "${FAILED_PREV}" != "3600" ]; then
  echo "[verify] FAIL: failed op properties wrong (attempted=${FAILED_ATTEMPTED} previous=${FAILED_PREV})"
  exit 1
fi
echo "[verify] step F1 ok: deploy failed on the UPDATE, journal carries the failed op (prev=3600, attempted=9999999)"

echo "[verify] step F2: cdkd rollback ${STACK} --force --revert-failed (expect exit 0)"
# Same echo-before-assert pattern as step R2 (issue #1220).
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force --revert-failed > "${LOG_DIR}/rollback-cmd-updfail-rb.log" 2>&1
F2_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-updfail-rb.log" || true
if [ "${F2_RC}" -ne 0 ]; then
  echo "[verify] FAIL: --revert-failed rollback exited ${F2_RC} (output above)"
  exit 1
fi
if ! grep -qi 'force-reverting failed UPDATE' "${LOG_DIR}/rollback-cmd-updfail-rb.log"; then
  echo "[verify] FAIL: rollback output does not mention the failed-op force-revert"
  exit 1
fi
F2_MARKER="$(ssm_value "${MARKER_NAME}")"
if [ "${F2_MARKER}" != "v1" ]; then
  echo "[verify] FAIL: after --revert-failed rollback, Marker is '${F2_MARKER}' (expected 'v1')"
  exit 1
fi
REVERT_Q_URL="$(aws sqs get-queue-url --queue-name "${REVERT_QUEUE_NAME}" --region "${REGION}" --query 'QueueUrl' --output text)"
REVERT_RETENTION="$(aws sqs get-queue-attributes --queue-url "${REVERT_Q_URL}" --region "${REGION}" \
  --attribute-names MessageRetentionPeriod --query 'Attributes.MessageRetentionPeriod' --output text)"
if [ "${REVERT_RETENTION}" != "3600" ]; then
  echo "[verify] FAIL: RevertQueue retention is '${REVERT_RETENTION}' (expected 3600 — the failed UPDATE was not force-reverted)"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the --revert-failed rollback"
  exit 1
fi
echo "[verify] step F2 ok: Marker back to v1, RevertQueue force-reverted to 3600, journal gone"

# ---------------------------------------------------------------------------
# PHASE O: a CREATE that succeeded at AWS and then failed (go-to-k/cdkd#1710)
# ---------------------------------------------------------------------------
echo "[verify] step O1: deploy ${STACK} with INJECT_ORPHAN_CREATE --no-rollback (expect FAILURE after CreateStream)"
# A stream left by an earlier, interrupted run would make CreateStream collide
# and the phase test nothing.
if ! delete_orphan_stream; then
  echo "[verify] FAIL: a leftover ${ORPHAN_STREAM_NAME} could not be removed before PHASE O"
  exit 1
fi
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan.log" 2>&1
ORPHAN_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan.log" || true
if [ "${ORPHAN_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
# The precondition the phase exists for: the stream WAS created. Without it the
# failure happened before CreateStream and nothing below tests #1710.
if ! ORPHAN_STATUS="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamStatus' --output text)"; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} does not exist after the failed deploy -- the CREATE failed before CreateStream, so this phase tests nothing"
  exit 1
fi
echo "[verify] ${ORPHAN_STREAM_NAME} status after the failed deploy: ${ORPHAN_STATUS}"
if [ "$(state_has_resource "${STATE_KEY}" OrphanStream)" != "false" ]; then
  echo "[verify] FAIL: state records OrphanStream (expected no record for a CREATE that threw)"
  exit 1
fi
JOURNAL_BODY="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
ORPHAN_OP="$(echo "${JOURNAL_BODY}" | jq -c '[.segments[-1].failedOperations[]? | select(.logicalId == "OrphanStream")] | first // empty')"
if [ -z "${ORPHAN_OP}" ]; then
  echo "[verify] FAIL: the journal records no failed op for OrphanStream"
  exit 1
fi
ORPHAN_PID="$(echo "${ORPHAN_OP}" | jq -r '.physicalId // "<absent>"')"
ORPHAN_FLAG="$(echo "${ORPHAN_OP}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')"
# Before #1710 the failed CREATE journaled no physical id at all.
if [ "${ORPHAN_PID}" != "${ORPHAN_STREAM_NAME}" ] || [ "${ORPHAN_FLAG}" != "true" ]; then
  echo "[verify] FAIL: failed OrphanStream op journaled physicalId=${ORPHAN_PID} physicalIdRecoveredFromError=${ORPHAN_FLAG} (expected ${ORPHAN_STREAM_NAME} / true)"
  exit 1
fi
echo "[verify] step O1 ok: stream created then the CREATE failed; journal carries its id (recovered from the error)"

echo "[verify] step O2: cdkd rollback ${STACK} --force --revert-failed (expect exit 0, the stream deleted)"
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force --revert-failed > "${LOG_DIR}/rollback-cmd-orphan-rb.log" 2>&1
O2_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-rb.log" || true
if [ "${O2_RC}" -ne 0 ]; then
  echo "[verify] FAIL: --revert-failed rollback of the orphaned create exited ${O2_RC} (output above)"
  exit 1
fi
if ! grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-rb.log"; then
  echo "[verify] FAIL: rollback output does not mention deleting the partially-created OrphanStream"
  exit 1
fi
# DeleteStream is asynchronous: the stream sits in DELETING before it is gone.
for _ in $(seq 1 30); do
  gone_probe aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" && break
  sleep 5
done
assert_gone "OrphanStream ${ORPHAN_STREAM_NAME} still exists after the --revert-failed rollback" \
  aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the orphan --revert-failed rollback"
  exit 1
fi
echo "[verify] step O2 ok: the orphaned stream was deleted, journal gone"

# go-to-k/cdkd#4584: the default paths. Each arm starts with no stream: O2 (or
# the arm before it) asserted it gone.
echo "[verify] step O3: deploy ${STACK} with INJECT_ORPHAN_CREATE, automatic rollback (expect FAILURE, the stream deleted)"
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/rollback-cmd-orphan-auto.log" 2>&1
O3_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-auto.log" || true
if [ "${O3_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE deploy unexpectedly SUCCEEDED"
  exit 1
fi
# PREMISE: the CREATE reached CreateStream. The rollback's delete line names
# the stream only when the journaled op carried its proven id.
if ! grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-auto.log"; then
  echo "[verify] FAIL: the automatic rollback did not delete the partially-created OrphanStream (output above)"
  echo "         (before go-to-k/cdkd#4584 it left the stream and only printed the --revert-failed command)"
  exit 1
fi
wait_orphan_stream_gone
assert_gone "OrphanStream ${ORPHAN_STREAM_NAME} still exists after the automatic rollback" \
  aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the automatic rollback handled the orphan"
  exit 1
fi
if [ "$(state_has_resource "${STATE_KEY}" OrphanStream)" != "false" ]; then
  echo "[verify] FAIL: state records OrphanStream after the automatic rollback (expected no record)"
  exit 1
fi
echo "[verify] step O3 ok: the automatic rollback deleted the stream, journal gone, no state row"

echo "[verify] step O4: the same with ORPHAN_RETAIN=true (expect FAILURE, the stream KEPT)"
set +e
INJECT_ORPHAN_CREATE=true ORPHAN_RETAIN=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/rollback-cmd-orphan-retain.log" 2>&1
O4_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-retain.log" || true
if [ "${O4_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE ORPHAN_RETAIN deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! grep -q 'leaving partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-retain.log"; then
  echo "[verify] FAIL: the automatic rollback did not report keeping the Retain OrphanStream (output above)"
  exit 1
fi
if ! O4_STATUS="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamStatus' --output text)"; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} is gone -- the automatic rollback deleted a DeletionPolicy: Retain resource"
  exit 1
fi
echo "[verify] ${ORPHAN_STREAM_NAME} kept under Retain (status ${O4_STATUS})"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the automatic rollback handled the Retain orphan"
  exit 1
fi
# Retain keeps the stream in AWS, never in state: it was never a state resource.
if [ "$(state_has_resource "${STATE_KEY}" OrphanStream)" != "false" ]; then
  echo "[verify] FAIL: state records OrphanStream after the Retain rollback (expected no record)"
  exit 1
fi
if ! delete_orphan_stream; then
  echo "[verify] FAIL: the retained ${ORPHAN_STREAM_NAME} could not be removed after step O4"
  exit 1
fi
echo "[verify] step O4 ok: the Retain stream was kept (then removed by the fixture), journal gone"

echo "[verify] step O5: deploy with INJECT_ORPHAN_CREATE --no-rollback, then a PLAIN cdkd rollback (the stream deleted)"
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan-plain.log" 2>&1
O5_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-plain.log" || true
if [ "${O5_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
# PREMISE: --no-rollback deleted nothing, and the journal holds the proven id.
assert_orphan_stream_journaled "after the --no-rollback deploy of step O5"
# go-to-k/cdkd#4932: the rollback runs with the shell's region pointed AWAY
# from the stack's. The Kinesis provider builds its client from
# `ambientRegion()`; before the fix that was the shell's AWS_REGION, so the
# replay's identity read and delete went to ${O5_AMBIENT_REGION}, where no
# such stream exists. Whether that skipped the delete, refused it, or took the
# NotFound as done, the checks below fail.
set +e
AWS_REGION="${O5_AMBIENT_REGION}" AWS_DEFAULT_REGION="${O5_AMBIENT_REGION}" \
  ${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-cmd-orphan-plain-rb.log" 2>&1
O5_RB_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-plain-rb.log" || true
if [ "${O5_RB_RC}" -ne 0 ]; then
  echo "[verify] FAIL: the plain rollback of the orphaned create exited ${O5_RB_RC} (output above)"
  exit 1
fi
if ! grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-plain-rb.log"; then
  echo "[verify] FAIL: the plain rollback did not delete the partially-created OrphanStream (output above)"
  echo "         (before go-to-k/cdkd#4584 it popped the entry and left the stream)"
  exit 1
fi
wait_orphan_stream_gone
assert_gone "OrphanStream ${ORPHAN_STREAM_NAME} still exists after the plain rollback" \
  aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the plain rollback"
  exit 1
fi
echo "[verify] step O5 ok: the plain rollback deleted the stream, journal gone"

# go-to-k/cdkd#4600: a later SUCCESSFUL deploy is a default path too. The
# second deploy drops OrphanStream from the template, so it diffs NO_CHANGE
# and settles the journal on the no-change path.
echo "[verify] step O6: deploy with INJECT_ORPHAN_CREATE --no-rollback, then a deploy WITHOUT it (succeeds, the stream deleted)"
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan-success.log" 2>&1
O6_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-success.log" || true
if [ "${O6_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_orphan_stream_journaled "after the --no-rollback deploy of step O6"
set +e
# A CHANGES deploy (Marker's value moves), so the settle runs on the path that
# also saves new state; step O7's runs on the no-change path.
MARKER_VALUE=vO6 \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/rollback-cmd-orphan-success-2.log" 2>&1
O6_DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-success-2.log" || true
if [ "${O6_DEPLOY_RC}" -ne 0 ]; then
  echo "[verify] FAIL: the deploy without INJECT_ORPHAN_CREATE exited ${O6_DEPLOY_RC} (expected 0 -- output above)"
  exit 1
fi
if ! grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-success-2.log"; then
  echo "[verify] FAIL: the successful deploy did not delete the partially-created OrphanStream (output above)"
  echo "         (before go-to-k/cdkd#4600 it dropped the journal and left the stream)"
  exit 1
fi
wait_orphan_stream_gone
assert_gone "OrphanStream ${ORPHAN_STREAM_NAME} still exists after the successful deploy (go-to-k/cdkd#4600)" \
  aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the successful deploy"
  exit 1
fi
if [ "$(state_has_resource "${STATE_KEY}" OrphanStream)" != "false" ]; then
  echo "[verify] FAIL: state records OrphanStream after the successful deploy (expected no record)"
  exit 1
fi
if [ "$(ssm_value "${MARKER_NAME}")" != "vO6" ]; then
  echo "[verify] FAIL: step O6's deploy did not apply its change (Marker is not vO6)"
  exit 1
fi
# Back to the baseline the later phases start from.
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
echo "[verify] step O6 ok: the successful (changes) deploy deleted the stream, journal gone"

echo "[verify] step O7: the same with ORPHAN_RETAIN=true (the successful deploy KEEPS the stream)"
set +e
INJECT_ORPHAN_CREATE=true ORPHAN_RETAIN=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan-success-retain.log" 2>&1
O7_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-success-retain.log" || true
if [ "${O7_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE ORPHAN_RETAIN --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_orphan_stream_journaled "after the --no-rollback deploy of step O7"
set +e
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/rollback-cmd-orphan-success-retain-2.log" 2>&1
O7_DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-success-retain-2.log" || true
if [ "${O7_DEPLOY_RC}" -ne 0 ]; then
  echo "[verify] FAIL: the deploy without INJECT_ORPHAN_CREATE exited ${O7_DEPLOY_RC} (expected 0 -- output above)"
  exit 1
fi
if ! grep -q 'leaving partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-success-retain-2.log"; then
  echo "[verify] FAIL: the successful deploy did not report keeping the Retain OrphanStream (output above)"
  exit 1
fi
if ! O7_STATUS="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamStatus' --output text)"; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} is gone -- the successful deploy deleted a DeletionPolicy: Retain resource"
  exit 1
fi
echo "[verify] ${ORPHAN_STREAM_NAME} kept under Retain (status ${O7_STATUS})"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the successful deploy handled the Retain orphan"
  exit 1
fi
if ! delete_orphan_stream; then
  echo "[verify] FAIL: the retained ${ORPHAN_STREAM_NAME} could not be removed after step O7"
  exit 1
fi
if [ "$(state_has_resource "${STATE_KEY}" OrphanStream)" != "false" ]; then
  echo "[verify] FAIL: state records OrphanStream after the Retain settle (expected no record)"
  exit 1
fi
echo "[verify] step O7 ok: the Retain stream was kept (then removed by the fixture), journal gone"

# go-to-k/cdkd#4606: the fix-forward. The redeploy keeps the logical id under
# another name, so a record under that id holds a NEW stream. The provider's
# live read (`isSameResource`) proves the earlier stream is a different one:
# the deploy deletes it, keeps the new one, exits 0 and drops the journal.
# Before #4606 it warned, named the earlier stream, exited 2 and left it.
echo "[verify] step O8: --no-rollback with INJECT_ORPHAN_CREATE, then the fix-forward (same logical id, another name)"
if ! delete_orphan_stream "${FIX_FORWARD_STREAM_NAME}"; then
  echo "[verify] FAIL: a leftover ${FIX_FORWARD_STREAM_NAME} could not be removed before step O8"
  exit 1
fi
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan-ff.log" 2>&1
O8_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-ff.log" || true
if [ "${O8_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_orphan_stream_journaled "after the --no-rollback deploy of step O8"
set +e
INJECT_ORPHAN_CREATE=true ORPHAN_FIX_FORWARD=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/rollback-cmd-orphan-ff-2.log" 2>&1
O8_DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-ff-2.log" || true
if [ "${O8_DEPLOY_RC}" -ne 0 ]; then
  echo "[verify] FAIL: the fix-forward deploy exited ${O8_DEPLOY_RC} (expected 0: the earlier stream is proven another one and deleted -- output above)"
  echo "         (before go-to-k/cdkd#4606 it exited 2 and left the earlier stream)"
  exit 1
fi
if ! grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-ff-2.log"; then
  echo "[verify] FAIL: the fix-forward deploy did not delete the earlier attempt's OrphanStream (output above)"
  exit 1
fi
if grep -q 'Skipping failed CREATE of OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-ff-2.log"; then
  echo "[verify] FAIL: the fix-forward deploy still warned about the earlier OrphanStream instead of deleting it (output above)"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the fix-forward deploy"
  exit 1
fi
wait_orphan_stream_gone
assert_gone "the earlier attempt's ${ORPHAN_STREAM_NAME} still exists after the fix-forward deploy (go-to-k/cdkd#4606)" \
  aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
# The new stream is the record's: deleting the earlier one must not touch it.
if ! FF_STATUS="$(aws kinesis describe-stream-summary --stream-name "${FIX_FORWARD_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamStatus' --output text)"; then
  echo "[verify] FAIL: the fix-forward stream ${FIX_FORWARD_STREAM_NAME} does not exist after the fix-forward deploy"
  exit 1
fi
if [ "${FF_STATUS}" != "ACTIVE" ]; then
  echo "[verify] FAIL: the fix-forward stream ${FIX_FORWARD_STREAM_NAME} is ${FF_STATUS} (expected ACTIVE -- the settle must not delete the record's stream)"
  exit 1
fi
FF_PID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.OrphanStream.physicalId // "<absent>"')"
if [ "${FF_PID}" != "${FIX_FORWARD_STREAM_NAME}" ]; then
  echo "[verify] FAIL: state records OrphanStream as ${FF_PID} (expected the fix-forward ${FIX_FORWARD_STREAM_NAME})"
  exit 1
fi
# The fix-forward stream is a normal state resource: the next plain deploy
# removes it from the template and deletes it.
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
wait_orphan_stream_gone "${FIX_FORWARD_STREAM_NAME}"
assert_gone "${FIX_FORWARD_STREAM_NAME} still exists after the deploy that removed it" \
  aws kinesis describe-stream-summary --stream-name "${FIX_FORWARD_STREAM_NAME}" --region "${REGION}"
echo "[verify] step O8 ok: the fix-forward deleted the earlier stream, kept its own, exited 0 and dropped the journal"

# go-to-k/cdkd#4655: the orphan is deleted by hand and ANOTHER stream reuses
# its name before the next successful deploy. The journal carries the failed
# CREATE's identity (ARN + creation time), which the new stream's differs from:
# the deploy must keep it, warn, and exit 2. Before #4655 it deleted it.
echo "[verify] step O9: --no-rollback, delete the stream by hand, re-create its name, then a successful deploy (the new stream KEPT)"
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan-reuse.log" 2>&1
O9_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-reuse.log" || true
if [ "${O9_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_orphan_stream_journaled "after the --no-rollback deploy of step O9"
O9_IDENTITY="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - \
  | jq -r '[.segments[-1].failedOperations[]? | select(.logicalId == "OrphanStream")] | first | .createdResourceIdentity // "<absent>"')"
case "${O9_IDENTITY}" in
  arn:aws*:kinesis:*":stream/${ORPHAN_STREAM_NAME}@"[0-9]*) ;;
  *)
    echo "[verify] FAIL: the journal carries no Kinesis identity for OrphanStream (createdResourceIdentity=${O9_IDENTITY})"
    exit 1
    ;;
esac
if ! delete_orphan_stream; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} could not be deleted by hand in step O9"
  exit 1
fi
aws kinesis create-stream --stream-name "${ORPHAN_STREAM_NAME}" --shard-count 1 --region "${REGION}"
aws kinesis wait stream-exists --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
# The ARN is built from the name, so only the creation time tells this stream
# from the one the failed CREATE made.
O9_CREATED="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamCreationTimestamp' --output text)"
set +e
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/rollback-cmd-orphan-reuse-2.log" 2>&1
O9_DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-reuse-2.log" || true
if [ "${O9_DEPLOY_RC}" -ne 2 ]; then
  echo "[verify] FAIL: the deploy after the name reuse exited ${O9_DEPLOY_RC} (expected 2: the stream under the name is not the one the failed CREATE made -- output above)"
  exit 1
fi
# The MISMATCH line, printed only when the live identity was read and differs
# from the journaled one. The "nothing proves" line (no token, no read) would
# pass the exit-2 and kept-stream checks too without proving the comparison.
if ! grep -q 'OrphanStream.*is not deleted: the resource now under its physical id is another one' \
  "${LOG_DIR}/rollback-cmd-orphan-reuse-2.log"; then
  echo "[verify] FAIL: the deploy did not report that the stream under OrphanStream's name has another identity (output above)"
  if grep -q 'OrphanStream.*nothing proves the resource now under its physical id' "${LOG_DIR}/rollback-cmd-orphan-reuse-2.log"; then
    echo "         (it kept the stream without reading a live identity to compare)"
  fi
  exit 1
fi
if ! grep -q 'Skipping failed CREATE of OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-reuse-2.log"; then
  echo "[verify] FAIL: the deploy did not name the kept OrphanStream for manual attention (output above)"
  exit 1
fi
if grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-reuse-2.log"; then
  echo "[verify] FAIL: the deploy deleted the stream that reused OrphanStream's name (output above)"
  exit 1
fi
if ! O9_STATUS="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamStatus' --output text)"; then
  echo "[verify] FAIL: the stream that reused ${ORPHAN_STREAM_NAME} is gone -- the successful deploy deleted a resource it never created"
  exit 1
fi
if [ "${O9_STATUS}" != "ACTIVE" ]; then
  echo "[verify] FAIL: the stream that reused ${ORPHAN_STREAM_NAME} is ${O9_STATUS} (expected ACTIVE -- a delete was started)"
  exit 1
fi
if [ "$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamCreationTimestamp' --output text)" != "${O9_CREATED}" ]; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} is not the stream step O9 created by hand (creation time differs from ${O9_CREATED})"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the deploy warned about the reused name"
  exit 1
fi
if [ "$(state_has_resource "${STATE_KEY}" OrphanStream)" != "false" ]; then
  echo "[verify] FAIL: state records OrphanStream after step O9 (expected no record)"
  exit 1
fi
if ! delete_orphan_stream; then
  echo "[verify] FAIL: the stream that reused ${ORPHAN_STREAM_NAME} could not be removed after step O9"
  exit 1
fi
echo "[verify] step O9 ok: the stream that reused the name was kept and warned about (exit 2), journal gone"

# go-to-k/cdkd#4658: O9's name reuse, met by a PLAIN `cdkd rollback` instead
# of a successful deploy. The replay reads the live identity before its delete
# and keeps the stream that reused the name: a warned skip, exit 2. Before
# #4658 it deleted it by its physical id alone. O5 is the control: the same
# rollback over the stream the failed CREATE made deletes it.
echo "[verify] step O10: --no-rollback, delete the stream by hand, re-create its name, then a PLAIN cdkd rollback (the new stream KEPT)"
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan-reuse-rb.log" 2>&1
O10_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-reuse-rb.log" || true
if [ "${O10_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_orphan_stream_journaled "after the --no-rollback deploy of step O10"
if ! delete_orphan_stream; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} could not be deleted by hand in step O10"
  exit 1
fi
aws kinesis create-stream --stream-name "${ORPHAN_STREAM_NAME}" --shard-count 1 --region "${REGION}"
aws kinesis wait stream-exists --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
O10_CREATED="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamCreationTimestamp' --output text)"
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-cmd-orphan-reuse-rb-2.log" 2>&1
O10_RB_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-reuse-rb-2.log" || true
if [ "${O10_RB_RC}" -ne 2 ]; then
  echo "[verify] FAIL: the plain rollback after the name reuse exited ${O10_RB_RC} (expected 2: the stream under the name is not the one the failed CREATE made -- output above)"
  exit 1
fi
# The MISMATCH reason, printed only when the live identity was read and
# differs; the "nothing proves" one (no token, or no answer) would pass the
# exit-2 and kept-stream checks without proving the comparison.
if ! grep -q 'Skipping failed CREATE of OrphanStream.*the resource now under that id is another one' \
  "${LOG_DIR}/rollback-cmd-orphan-reuse-rb-2.log"; then
  echo "[verify] FAIL: the rollback did not report that the stream under OrphanStream's name has another identity (output above)"
  if grep -q 'OrphanStream.*nothing proves the resource now under that id' "${LOG_DIR}/rollback-cmd-orphan-reuse-rb-2.log"; then
    echo "         (it kept the stream without reading a live identity to compare)"
  fi
  exit 1
fi
if grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-reuse-rb-2.log"; then
  echo "[verify] FAIL: the rollback deleted the stream that reused OrphanStream's name (output above)"
  exit 1
fi
if ! O10_STATUS="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamStatus' --output text)"; then
  echo "[verify] FAIL: the stream that reused ${ORPHAN_STREAM_NAME} is gone -- the rollback deleted a resource the failed deploy never created"
  exit 1
fi
if [ "${O10_STATUS}" != "ACTIVE" ]; then
  echo "[verify] FAIL: the stream that reused ${ORPHAN_STREAM_NAME} is ${O10_STATUS} (expected ACTIVE -- a delete was started)"
  exit 1
fi
if [ "$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamCreationTimestamp' --output text)" != "${O10_CREATED}" ]; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} is not the stream step O10 created by hand (creation time differs from ${O10_CREATED})"
  exit 1
fi
# A warned skip is settled, as every other one: the entry leaves the journal.
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the rollback warned about the reused name"
  exit 1
fi
if [ "$(state_has_resource "${STATE_KEY}" OrphanStream)" != "false" ]; then
  echo "[verify] FAIL: state records OrphanStream after step O10 (expected no record)"
  exit 1
fi
if ! delete_orphan_stream; then
  echo "[verify] FAIL: the stream that reused ${ORPHAN_STREAM_NAME} could not be removed after step O10"
  exit 1
fi
echo "[verify] step O10 ok: the plain rollback kept the stream that reused the name and warned (exit 2), journal gone"

# go-to-k/cdkd#4696: a later `cdkd import` adopted the journaled orphan into
# ANOTHER stack (${INIT_STACK}, ADOPT_ORPHAN_STREAM=true) before the rollback.
# The stream IS the one the failed CREATE made, so only the foreign-holder
# check keeps it: before #4696 the plain rollback deleted the stream another
# stack's state records.
echo "[verify] step O11: --no-rollback, cdkd import the stream into ${INIT_STACK}, then a PLAIN cdkd rollback (the stream KEPT)"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INIT_STATE_KEY}"; then
  echo "[verify] FAIL: ${INIT_STACK} already has a state record before step O11 (PHASE 2 needs it absent)"
  exit 1
fi
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan-held.log" 2>&1
O11_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-held.log" || true
if [ "${O11_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_orphan_stream_journaled "after the --no-rollback deploy of step O11"
O11_CREATED="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamCreationTimestamp' --output text)"
ADOPT_ORPHAN_STREAM=true \
  ${CLI} import "${INIT_STACK}" --state-bucket "${STATE_BUCKET}" \
  --resource "AdoptedStream=${ORPHAN_STREAM_NAME}" --yes
O11_HELD="$(aws s3 cp "s3://${STATE_BUCKET}/${INIT_STATE_KEY}" - | jq -r '.resources.AdoptedStream.physicalId // "<absent>"')"
if [ "${O11_HELD}" != "${ORPHAN_STREAM_NAME}" ]; then
  echo "[verify] FAIL: ${INIT_STACK}'s state does not hold ${ORPHAN_STREAM_NAME} after the import (AdoptedStream=${O11_HELD})"
  exit 1
fi
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-cmd-orphan-held-rb.log" 2>&1
O11_RB_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-held-rb.log" || true
if [ "${O11_RB_RC}" -ne 2 ]; then
  echo "[verify] FAIL: the plain rollback of an orphan ${INIT_STACK} holds exited ${O11_RB_RC} (expected 2 -- output above)"
  exit 1
fi
if ! grep -q "Skipping failed CREATE of OrphanStream.*${INIT_STACK}.* holds a resource of that type" \
  "${LOG_DIR}/rollback-cmd-orphan-held-rb.log"; then
  echo "[verify] FAIL: the rollback did not report that ${INIT_STACK}'s state record holds the stream (output above)"
  exit 1
fi
if grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-held-rb.log"; then
  echo "[verify] FAIL: the rollback deleted the stream ${INIT_STACK}'s state records (output above)"
  exit 1
fi
if ! O11_STATUS="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamStatus' --output text)"; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} is gone -- the rollback deleted a stream ${INIT_STACK}'s state records"
  exit 1
fi
if [ "${O11_STATUS}" != "ACTIVE" ] || [ "$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" \
  --region "${REGION}" --query 'StreamDescriptionSummary.StreamCreationTimestamp' --output text)" != "${O11_CREATED}" ]; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} is ${O11_STATUS} or not the stream the failed CREATE made (expected ACTIVE, created ${O11_CREATED})"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the rollback warned about the held stream"
  exit 1
fi
# ${INIT_STACK} owns the stream now: its destroy removes both.
ADOPT_ORPHAN_STREAM=true \
  ${CLI} destroy "${INIT_STACK}" --state-bucket "${STATE_BUCKET}" --force
wait_orphan_stream_gone
assert_gone "${ORPHAN_STREAM_NAME} still exists after the destroy of ${INIT_STACK}, which held it" \
  aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INIT_STATE_KEY}"; then
  echo "[verify] FAIL: ${INIT_STACK}'s state record is still present after its destroy in step O11"
  exit 1
fi
echo "[verify] step O11 ok: the plain rollback kept the stream ${INIT_STACK} holds and warned (exit 2), journal gone"

# go-to-k/cdkd#4658: a journaled orphan with NO creation identity -- what every
# name-keyed type whose provider reads none journals (an SQS queue, an S3
# bucket, an IAM role, ...), and what a journal an older cdkd wrote holds. This
# fixture's only orphan-producing resource is the Kinesis stream, whose
# provider does journal one, so the step strips it from the journal to stand
# for that class. The plain rollback must keep the stream (nothing proves it is
# the one the failed CREATE made), warn naming it, and exit 2. Before #4658 it
# deleted it by its physical id.
echo "[verify] step O12: --no-rollback, strip the journaled identity, then a PLAIN cdkd rollback (the stream KEPT)"
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan-notoken.log" 2>&1
O12_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-notoken.log" || true
if [ "${O12_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_orphan_stream_journaled "after the --no-rollback deploy of step O12"
O12_JOURNAL="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - \
  | jq '(.segments[].failedOperations[]? | select(.logicalId == "OrphanStream")) |= del(.createdResourceIdentity)' \
  > "${O12_JOURNAL}"
if [ "$(jq '[.segments[].failedOperations[]? | select(.logicalId == "OrphanStream" and has("createdResourceIdentity"))] | length' "${O12_JOURNAL}")" != "0" ]; then
  echo "[verify] FAIL: could not strip OrphanStream's createdResourceIdentity from the journal"
  rm -f "${O12_JOURNAL}"
  exit 1
fi
aws s3 cp "${O12_JOURNAL}" "s3://${STATE_BUCKET}/${JOURNAL_KEY}" --content-type application/json >/dev/null
rm -f "${O12_JOURNAL}"
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-cmd-orphan-notoken-rb.log" 2>&1
O12_RB_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-notoken-rb.log" || true
if [ "${O12_RB_RC}" -ne 2 ]; then
  echo "[verify] FAIL: the plain rollback of an orphan with no journaled identity exited ${O12_RB_RC} (expected 2 -- output above)"
  exit 1
fi
if ! grep -q 'Skipping failed CREATE of OrphanStream.*the journal recorded no identity for it' \
  "${LOG_DIR}/rollback-cmd-orphan-notoken-rb.log"; then
  echo "[verify] FAIL: the rollback did not report that nothing proves the stream is the one the failed CREATE made (output above)"
  exit 1
fi
if grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-orphan-notoken-rb.log"; then
  echo "[verify] FAIL: the rollback deleted a stream it had no identity for (output above)"
  exit 1
fi
if ! O12_STATUS="$(aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" \
  --query 'StreamDescriptionSummary.StreamStatus' --output text)" || [ "${O12_STATUS}" != "ACTIVE" ]; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} is not ACTIVE after the rollback (${O12_STATUS:-gone}) -- it was deleted with no identity"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the rollback warned about the unproven stream"
  exit 1
fi
if ! delete_orphan_stream; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} could not be removed after step O12"
  exit 1
fi
echo "[verify] step O12 ok: the plain rollback kept a stream with no journaled identity and warned (exit 2), journal gone"

# ---------------------------------------------------------------------------
# PHASE P: a replacement whose NEW resource was created, then failed
# (go-to-k/cdkd#4604)
# ---------------------------------------------------------------------------
# PREMISE for each failing arm: both streams exist, state still records the
# replaced `-a`, and the newest journal segment carries `-b` as a proven orphan
# naming `-a`. Before #4604 the segment held only the UPDATE, naming `-a`.
assert_replacement_orphan_journaled() { # usage: assert_replacement_orphan_journaled "<when>"
  local when="$1" body op name pid
  for name in "${REPLACE_STREAM_A_NAME}" "${REPLACE_STREAM_B_NAME}"; do
    if ! aws kinesis describe-stream-summary --stream-name "${name}" --region "${REGION}" >/dev/null; then
      echo "[verify] FAIL: ${name} does not exist ${when} -- the replacement never reached CreateStream"
      exit 1
    fi
  done
  pid="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.ReplaceStream.physicalId // "<absent>"')"
  if [ "${pid}" != "${REPLACE_STREAM_A_NAME}" ]; then
    echo "[verify] FAIL: state records ReplaceStream as ${pid} ${when} (expected the replaced ${REPLACE_STREAM_A_NAME})"
    exit 1
  fi
  if ! body="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"; then
    echo "[verify] FAIL: no rollback journal ${when}"
    exit 1
  fi
  if ! op="$(printf '%s' "${body}" | jq -c '[.segments[-1].failedOperations[]? | select(.logicalId == "ReplaceStream" and .changeType == "CREATE")] | first // empty')"; then
    echo "[verify] FAIL: could not parse the rollback journal ${when}"
    exit 1
  fi
  if [ -z "${op}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalId // "<absent>"')" != "${REPLACE_STREAM_B_NAME}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')" != "true" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.replacedPhysicalId // "<absent>"')" != "${REPLACE_STREAM_A_NAME}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.replacedResourceType // "<absent>"')" != "AWS::Kinesis::Stream" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.deletionPolicy // "<absent>"')" != "Delete" ]; then
    echo "[verify] FAIL: the journal does not carry the replacement's new stream as a proven orphan ${when} (op: ${op:-<none>})"
    echo "         (before go-to-k/cdkd#4604 only the UPDATE naming ${REPLACE_STREAM_A_NAME} was journaled)"
    exit 1
  fi
  echo "[verify] ${REPLACE_STREAM_B_NAME} is journaled beside the replacement ${when}"
}

# The verdict after each rollback arm: `-b` gone, `-a` live and still in state,
# journal gone.
assert_replacement_rolled_back() { # usage: assert_replacement_rolled_back "<arm>"
  local arm="$1" pid status
  wait_orphan_stream_gone "${REPLACE_STREAM_B_NAME}"
  assert_gone "${REPLACE_STREAM_B_NAME} still exists after ${arm}" \
    aws kinesis describe-stream-summary --stream-name "${REPLACE_STREAM_B_NAME}" --region "${REGION}"
  if ! status="$(aws kinesis describe-stream-summary --stream-name "${REPLACE_STREAM_A_NAME}" --region "${REGION}" \
    --query 'StreamDescriptionSummary.StreamStatus' --output text)"; then
    echo "[verify] FAIL: the replaced ${REPLACE_STREAM_A_NAME} is gone after ${arm}"
    exit 1
  fi
  if [ "${status}" != "ACTIVE" ]; then
    echo "[verify] FAIL: the replaced ${REPLACE_STREAM_A_NAME} is ${status} after ${arm} (expected ACTIVE)"
    exit 1
  fi
  pid="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.ReplaceStream.physicalId // "<absent>"')"
  if [ "${pid}" != "${REPLACE_STREAM_A_NAME}" ]; then
    echo "[verify] FAIL: state records ReplaceStream as ${pid} after ${arm} (expected ${REPLACE_STREAM_A_NAME})"
    exit 1
  fi
  # The failed UPDATE settles with its orphan (the old stream was never
  # written to), so nothing is kept for --revert-failed either.
  if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
    echo "[verify] FAIL: rollback journal still present after ${arm}"
    exit 1
  fi
}

echo "[verify] step P0: deploy ${STACK} with WITH_REPLACE_STREAM=true (clean, ${REPLACE_STREAM_A_NAME})"
for name in "${REPLACE_STREAM_A_NAME}" "${REPLACE_STREAM_B_NAME}"; do
  if ! delete_orphan_stream "${name}"; then
    echo "[verify] FAIL: a leftover ${name} could not be removed before PHASE P"
    exit 1
  fi
done
WITH_REPLACE_STREAM=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step P1: replace ReplaceStream (suffix b, failing retention) under --no-rollback (expect FAILURE)"
# --force-stateful-recreation: AWS::Kinesis::Stream is a stateful type.
set +e
WITH_REPLACE_STREAM=true REPLACE_STREAM_SUFFIX=b REPLACE_STREAM_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback --force-stateful-recreation \
  > "${LOG_DIR}/rollback-cmd-replace-orphan.log" 2>&1
P1_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-replace-orphan.log" || true
if [ "${P1_RC}" -eq 0 ]; then
  echo "[verify] FAIL: the failing replacement deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_replacement_orphan_journaled "after the --no-rollback replacement"

echo "[verify] step P2: cdkd rollback ${STACK} --force --revert-failed (expect exit 0, ${REPLACE_STREAM_B_NAME} deleted)"
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force --revert-failed > "${LOG_DIR}/rollback-cmd-replace-orphan-rb.log" 2>&1
P2_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-replace-orphan-rb.log" || true
if [ "${P2_RC}" -ne 0 ]; then
  echo "[verify] FAIL: --revert-failed rollback of the failed replacement exited ${P2_RC} (output above)"
  exit 1
fi
if ! grep -q 'deleting partially-created ReplaceStream' "${LOG_DIR}/rollback-cmd-replace-orphan-rb.log"; then
  echo "[verify] FAIL: the rollback did not delete the replacement's new ReplaceStream (output above)"
  exit 1
fi
assert_replacement_rolled_back "the --revert-failed rollback"
echo "[verify] step P2 ok: the new stream deleted, the replaced one intact and in state, journal gone"

echo "[verify] step P3: the same replacement with the automatic rollback (expect FAILURE, ${REPLACE_STREAM_B_NAME} deleted)"
set +e
WITH_REPLACE_STREAM=true REPLACE_STREAM_SUFFIX=b REPLACE_STREAM_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --force-stateful-recreation \
  > "${LOG_DIR}/rollback-cmd-replace-orphan-auto.log" 2>&1
P3_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-replace-orphan-auto.log" || true
if [ "${P3_RC}" -eq 0 ]; then
  echo "[verify] FAIL: the failing replacement deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! grep -q 'deleting partially-created ReplaceStream' "${LOG_DIR}/rollback-cmd-replace-orphan-auto.log"; then
  echo "[verify] FAIL: the automatic rollback did not delete the replacement's new ReplaceStream (output above)"
  echo "         (before go-to-k/cdkd#4604 nothing recorded it, so nothing deleted it)"
  exit 1
fi
assert_replacement_rolled_back "the automatic rollback"
echo "[verify] step P3 ok: the automatic rollback deleted the new stream; the replaced one is intact and in state"

echo "[verify] step P4: deploy without WITH_REPLACE_STREAM (removes ${REPLACE_STREAM_A_NAME})"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal still present after the successful deploy of step P4"
  exit 1
fi
wait_orphan_stream_gone "${REPLACE_STREAM_A_NAME}"
assert_gone "${REPLACE_STREAM_A_NAME} still exists after the deploy that removed it" \
  aws kinesis describe-stream-summary --stream-name "${REPLACE_STREAM_A_NAME}" --region "${REGION}"
echo "[verify] step P4 ok: ${REPLACE_STREAM_A_NAME} removed"

# ---------------------------------------------------------------------------
# PHASE S: a removal's failed delete in the cleanup phase keeps the deploy,
# with no rollback and no journal (go-to-k/cdkd#6969, #7209, #7310)
# ---------------------------------------------------------------------------
echo "[verify] step S1: deploy ${STACK} with WITH_SKIP_PAIR=true (clean)"
WITH_SKIP_PAIR=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
if ! aws ssm get-parameter --name "${SKIP_DOOMED_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${SKIP_DOOMED_NAME} missing after the WITH_SKIP_PAIR deploy"
  exit 1
fi
aws s3api head-bucket --bucket "${SKIP_BUCKET_NAME}" --region "${REGION}"
# The object that makes the bucket's DELETE fail: no autoDeleteObjects, so cdkd
# refuses a non-empty bucket the way CloudFormation's DELETE_FAILED does.
aws s3api put-object --bucket "${SKIP_BUCKET_NAME}" --key keep.txt --region "${REGION}" >/dev/null
echo "[verify] step S1 ok: SkipBucket (holding keep.txt) + SkipDoomed deployed"

echo "[verify] step S2: deploy ${STACK} WITHOUT the pair (expect exit 2: SkipBucket's DELETE fails in the cleanup phase)"
set +e
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/rollback-cmd-skip.log" 2>&1
SKIP_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-skip.log" || true
if [ "${SKIP_RC}" -ne 0 ] && [ "${SKIP_RC}" -ne 2 ]; then
  echo "[verify] FAIL: the pair-removal deploy exited ${SKIP_RC}, expected 2 (output above;"
  echo "         go-to-k/cdkd#6969: 1 after the bucket's failed delete is the pre-fix rollback of the whole deploy)"
  exit 1
fi
# PREMISE: SkipDoomed's DELETE completed and SkipBucket's really failed.
# Without both, the arms below assert about a run that never reached the
# cleanup phase's failed delete.
assert_gone "${SKIP_DOOMED_NAME} still exists — its DELETE never completed" \
  aws ssm get-parameter --name "${SKIP_DOOMED_NAME}" --region "${REGION}"
aws s3api head-bucket --bucket "${SKIP_BUCKET_NAME}" --region "${REGION}"
echo "[verify]   premise ok: SkipDoomed deleted, SkipBucket still there"
# Sentinel: the bucket's own failure line prints whatever the outcome, so its
# presence without the kept-record line means that line's wording drifted.
SKIP_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/rollback-cmd-skip.log")"
if ! grep -qE 'SkipBucket[0-9A-F]* \(AWS::S3::Bucket\) was removed from the template, but its delete failed' <<<"${SKIP_PLAIN}"; then
  if grep -qE 'Failed to delete SkipBucket' <<<"${SKIP_PLAIN}"; then
    echo "[verify] FAIL: S2 printed SkipBucket's delete failure but not the kept-record line this fixture parses — update the marker"
    exit 1
  fi
  echo "[verify] FAIL: S2 never reached SkipBucket's failed delete (output above)"
  exit 1
fi
if [ "${SKIP_RC}" -ne 2 ]; then
  echo "[verify] FAIL: the pair-removal deploy exited ${SKIP_RC}, expected 2 (a removal kept in the cleanup phase;"
  echo "         go-to-k/cdkd#6969: 1 is the pre-fix rollback of the whole deploy)"
  exit 1
fi
# No rollback: S2b's zero-ROLLBACK_* event check is the guard. A "Rolling back"
# grep is not, since the replay prints it only over completed operations.
if ! SKIP_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" \
  || ! SKIP_KEPT="$(printf '%s' "${SKIP_STATE}" | jq '[(.resources // {}) | keys[] | select(startswith("SkipBucket"))] | length')" \
  || ! SKIP_DROPPED="$(printf '%s' "${SKIP_STATE}" | jq '[(.resources // {}) | keys[] | select(startswith("SkipDoomed"))] | length')"; then
  echo "[verify] FAIL: could not read state s3://${STATE_BUCKET}/${STATE_KEY} after S2"
  exit 1
fi
if [ "${SKIP_KEPT}" != "1" ] || [ "${SKIP_DROPPED}" != "0" ]; then
  echo "[verify] FAIL: after S2 state records SkipBucket x${SKIP_KEPT} (expected 1: kept for the retry)"
  echo "         and SkipDoomed x${SKIP_DROPPED} (expected 0: deleted)"
  exit 1
fi
echo "[verify]   ok: exit 2, SkipBucket's record kept for the next deploy, SkipDoomed's dropped"

echo "[verify] step S2a: assert no rollback journal (the deploy succeeded; nothing to roll back)"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: a rollback journal is present after a deploy whose only failure was a cleanup-phase delete"
  echo "         (CloudFormation leaves such an update applied; 'cdkd rollback' would revert a succeeded deploy)"
  exit 1
fi
echo "[verify]   ok: no journal"

echo "[verify] step S2b: assert the deploy's run recorded SkipBucket's failed DELETE and no rollback"
if ! SKIP_RUNS_JSON="$(${CLI} events "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --format json)" \
  || ! SKIP_RUN_ID="$(printf '%s' "${SKIP_RUNS_JSON}" | jq -r '.runs[0].runId')" \
  || ! SKIP_RUN_CMD="$(printf '%s' "${SKIP_RUNS_JSON}" | jq -r '.runs[0].command')"; then
  echo "[verify] FAIL: could not read the run listing from 'cdkd events ${STACK} --format json'"
  exit 1
fi
if [ "${SKIP_RUN_CMD}" != "deploy" ] || [ -z "${SKIP_RUN_ID}" ] || [ "${SKIP_RUN_ID}" = "null" ]; then
  echo "[verify] FAIL: newest run is not the S2 deploy (command=${SKIP_RUN_CMD} runId=${SKIP_RUN_ID})"
  exit 1
fi
if ! SKIP_EVENTS_JSON="$(${CLI} events "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --run "${SKIP_RUN_ID}" --format json)"; then
  echo "[verify] FAIL: could not read run ${SKIP_RUN_ID}'s events"
  exit 1
fi
# Guard against a vacuous read: the run must hold the bucket's failed delete.
if ! printf '%s' "${SKIP_EVENTS_JSON}" | jq -e '[.[] | select(.eventType == "RESOURCE_FAILED" and (.logicalId | startswith("SkipBucket")))] | length >= 1' >/dev/null; then
  echo "[verify] FAIL: run ${SKIP_RUN_ID} has no RESOURCE_FAILED for SkipBucket — the events read is not the S2 run's"
  printf '%s\n' "${SKIP_EVENTS_JSON}" | sed 's/^/  /'
  exit 1
fi
if ! printf '%s' "${SKIP_EVENTS_JSON}" | jq -e '[.[] | select(.eventType | startswith("ROLLBACK_"))] | length == 0' >/dev/null; then
  echo "[verify] FAIL: run ${SKIP_RUN_ID} recorded rollback events for a cleanup-phase delete failure"
  printf '%s\n' "${SKIP_EVENTS_JSON}" | jq '[.[] | select(.eventType | startswith("ROLLBACK_"))]' | sed 's/^/  /'
  exit 1
fi
echo "[verify] step S2 ok: deploy kept, no journal, no rollback"

echo "[verify] step S4: empty SkipBucket and deploy plainly (SkipBucket deleted)"
aws s3 rm "s3://${SKIP_BUCKET_NAME}" --recursive >/dev/null
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
# HeadBucket can still answer 200 for a few seconds after DeleteBucket returns
# (a pre-fix probe run read the bucket as live right after cdkd's "Deleted: 1"),
# and it can flip back to 200 after a 404, so the loop's own 404 is the verdict:
# a second probe after it reads the stale answer (go-to-k/cdkd#6476).
for attempt in $(seq 1 12); do
  gone_probe aws s3api head-bucket --bucket "${SKIP_BUCKET_NAME}" --region "${REGION}" && break
  if [ "${attempt}" = 12 ]; then
    echo "FAIL: SkipBucket ${SKIP_BUCKET_NAME} still exists after the converging deploy" >&2
    exit 1
  fi
  sleep 5
done
S4_COUNT="$(state_resource_count "${STATE_KEY}")"
if [ "${S4_COUNT}" != "3" ]; then
  echo "[verify] FAIL: after the converging deploy state records ${S4_COUNT} resource(s) (expected 3)"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal present after the converging deploy succeeded"
  exit 1
fi
echo "[verify] step S4 ok: SkipBucket gone, state has 3 resources, journal gone"

# ---------------------------------------------------------------------------
# PHASE 2: first-ever failing deploy → cdkd rollback deletes state.json
# ---------------------------------------------------------------------------
echo "[verify] step 5: first-ever deploy of ${INIT_STACK} with INJECT_FAIL --no-rollback (expect FAILURE)"
set +e
INJECT_FAIL=true ${CLI} deploy "${INIT_STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-init.log" 2>&1
INIT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-init.log" || true
if [ "${INIT_RC}" -eq 0 ]; then
  echo "[verify] FAIL: first-ever ${INIT_STACK} --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INIT_JOURNAL_KEY}" >/dev/null 2>&1; then
  echo "[verify] FAIL: no rollback journal for ${INIT_STACK}"
  exit 1
fi
if ! aws ssm get-parameter --name "${INIT_MARKER_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${INIT_MARKER_NAME} missing — the created sibling was not recorded"
  exit 1
fi
echo "[verify] step 5 ok: first-ever deploy failed, journal present, InitMarker created"

echo "[verify] step 6: cdkd rollback ${INIT_STACK} --force (initialDeploy path)"
${CLI} rollback "${INIT_STACK}" --state-bucket "${STATE_BUCKET}" --force

assert_gone "InitMarker ${INIT_MARKER_NAME} still exists after rollback" \
  aws ssm get-parameter --name "${INIT_MARKER_NAME}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INIT_STATE_KEY}"; then
  echo "[verify] FAIL: state.json for ${INIT_STACK} still present — the initialDeploy rollback must delete it"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INIT_JOURNAL_KEY}"; then
  echo "[verify] FAIL: rollback journal for ${INIT_STACK} still present after a clean rollback"
  exit 1
fi
echo "[verify] step 6 ok: initialDeploy rollback deleted InitMarker + state.json + journal"

# ---------------------------------------------------------------------------
# PHASE 3: destroy stack 1 clean
# ---------------------------------------------------------------------------
echo "[verify] step 6b: deploy ${STACK} with INJECT_ORPHAN_CREATE --no-rollback (only the journal records the stream)"
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-orphan-destroy.log" 2>&1
D_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-orphan-destroy.log" || true
if [ "${D_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_orphan_stream_journaled "after the --no-rollback deploy of step 6b"
echo "[verify] step 6b ok: the stream exists and only the journal records it"

echo "[verify] step 7: cdkd destroy ${STACK} --force (go-to-k/cdkd#4584: deletes the journaled stream first)"
set +e
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-cmd-destroy.log" 2>&1
DESTROY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-destroy.log" || true
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "[verify] FAIL: destroy exited ${DESTROY_RC} (output above)"
  exit 1
fi
if ! grep -q 'deleting partially-created OrphanStream' "${LOG_DIR}/rollback-cmd-destroy.log"; then
  echo "[verify] FAIL: destroy did not delete the journaled OrphanStream (output above)"
  echo "         (before go-to-k/cdkd#4584 it swept the journal and left the stream)"
  exit 1
fi
wait_orphan_stream_gone

echo "[verify] step 7a: assert destroy is clean (state gone, 0 orphans)"
assert_gone "state.json still present after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "Marker ${MARKER_NAME} still exists after destroy" aws ssm get-parameter --name "${MARKER_NAME}" --region "${REGION}"
assert_gone "ReplaceParam ${REPLACE_A_NAME} still exists after destroy" aws ssm get-parameter --name "${REPLACE_A_NAME}" --region "${REGION}"
assert_gone "RevertQueue ${REVERT_QUEUE_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${REVERT_QUEUE_NAME}" --region "${REGION}"
assert_gone "SkipDoomed ${SKIP_DOOMED_NAME} still exists after destroy" aws ssm get-parameter --name "${SKIP_DOOMED_NAME}" --region "${REGION}"
assert_gone "OrphanStream ${ORPHAN_STREAM_NAME} still exists after destroy" aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
assert_gone "SkipBucket ${SKIP_BUCKET_NAME} still exists after destroy" aws s3api head-bucket --bucket "${SKIP_BUCKET_NAME}" --region "${REGION}"
echo "[verify] step 7a ok: destroy clean"

# ---------------------------------------------------------------------------
# PHASE D: a journaled orphan cdkd can never delete blocks destroy until
# `cdkd rollback --drop-failed` drops that one entry (go-to-k/cdkd#4633)
# ---------------------------------------------------------------------------
echo "[verify] step D1: deploy ${STACK} with INJECT_ORPHAN_CREATE --no-rollback (only the journal records the stream)"
set +e
INJECT_ORPHAN_CREATE=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/rollback-cmd-drop-deploy.log" 2>&1
D1_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-drop-deploy.log" || true
if [ "${D1_RC}" -eq 0 ]; then
  echo "[verify] FAIL: INJECT_ORPHAN_CREATE --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_orphan_stream_journaled "after the --no-rollback deploy of step D1"

echo "[verify] step D2: a role that may not call kinesis:DeleteStream (a cause cdkd cannot fix)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
if [ -z "${CALLER_USERID}" ]; then
  echo "[verify] FAIL: precondition -- the caller's user id is empty"
  exit 1
fi
# Assumable by THIS caller identity only.
TRUST="$(jq -cn --arg acct "${ACCOUNT_ID}" --arg uid "${CALLER_USERID}" \
  '{Version: "2012-10-17", Statement: [{Effect: "Allow", Principal: {AWS: ("arn:aws:iam::" + $acct + ":root")},
    Action: "sts:AssumeRole", Condition: {StringEquals: {"aws:userid": $uid}}}]}')"
# Scoped to the reads and deletes this stack's destroy sends (the SSM, SQS and
# Kinesis providers' delete paths) on this fixture's own names, the state
# bucket, and the one deny. A missing action fails D3 loudly at its grep.
DENY_POLICY="$(jq -cn --arg bucket "${STATE_BUCKET}" --arg r "${REGION}" --arg a "${ACCOUNT_ID}" --arg s "${STACK}" \
  '{Version: "2012-10-17", Statement: [
    {Effect: "Allow", Action: "s3:*", Resource: [("arn:aws:s3:::" + $bucket), ("arn:aws:s3:::" + $bucket + "/*")]},
    {Effect: "Allow", Action: ["ssm:GetParameter", "ssm:GetParameters", "ssm:DeleteParameter", "ssm:ListTagsForResource"],
      Resource: ("arn:aws:ssm:" + $r + ":" + $a + ":parameter/" + $s + "-*")},
    {Effect: "Allow", Action: ["sqs:GetQueueUrl", "sqs:GetQueueAttributes", "sqs:ListQueueTags", "sqs:DeleteQueue"],
      Resource: ("arn:aws:sqs:" + $r + ":" + $a + ":" + $s + "-*")},
    {Effect: "Allow", Action: ["kinesis:DescribeStream", "kinesis:DescribeStreamSummary", "kinesis:ListTagsForStream", "kinesis:DeleteStream"],
      Resource: ("arn:aws:kinesis:" + $r + ":" + $a + ":stream/" + $s + "-*")},
    {Effect: "Allow", Action: ["ssm:DescribeParameters", "kms:Decrypt", "kms:GenerateDataKey", "sts:GetCallerIdentity"], Resource: "*"},
    {Effect: "Deny", Action: "kinesis:DeleteStream", Resource: "*"}]}')"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=rollback-command >/dev/null
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
# A new role is assumable only once IAM has propagated it.
DENY_CREDS=""
for _ in $(seq 1 24); do
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-rollback-drop \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null)"; then
    break
  fi
  DENY_CREDS=""
  sleep 5
done
if [ -z "${DENY_CREDS}" ]; then
  echo "[verify] FAIL: precondition -- could not assume ${DENY_ROLE} within 2 minutes"
  exit 1
fi
# Process substitution, not a here-string: these are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# A profile in the environment would win over the key variables, so it is dropped.
as_deny_role() {
  env -u AWS_PROFILE -u AWS_DEFAULT_PROFILE \
    AWS_ACCESS_KEY_ID="${DENY_AK}" AWS_SECRET_ACCESS_KEY="${DENY_SK}" AWS_SESSION_TOKEN="${DENY_ST}" "$@"
}
# Fresh role credentials can be refused for a while; poll until STS accepts them.
DENY_ARN=""
for _ in $(seq 1 24); do
  DENY_ARN="$(as_deny_role aws sts get-caller-identity --query Arn --output text 2>/dev/null || true)"
  [ -n "${DENY_ARN}" ] && break
  sleep 5
done
case "${DENY_ARN}" in
  *":assumed-role/${DENY_ROLE}/"*) ;;
  *)
    echo "[verify] FAIL: precondition -- the deny-role commands run as '${DENY_ARN}', not ${DENY_ROLE}"
    exit 1
    ;;
esac

echo "[verify] step D3: cdkd destroy ${STACK} --force, as the deny role, must fail and keep the journal entry"
EVENTS_PREFIX="cdkd/${STACK}/${REGION}/deployments/"
list_event_streams() { # the run streams under EVENTS_PREFIX, one key per line
  aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "${EVENTS_PREFIX}" --output json \
    | jq -r '.Contents // [] | .[].Key | select(endswith(".jsonl"))'
}
if ! EVENT_KEYS_BEFORE_D3="$(list_event_streams)"; then
  echo "[verify] FAIL: could not list s3://${STATE_BUCKET}/${EVENTS_PREFIX} before step D3 (list_event_streams failed)"
  exit 1
fi
set +e
# --verbose: the thrown message names the AWS failure by its class only
# (go-to-k/cdkd#2319); AWS's own text, which the premise check below reads,
# is on the debug line.
as_deny_role ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force --verbose > "${LOG_DIR}/rollback-cmd-drop-destroy1.log" 2>&1
D3_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-drop-destroy1.log" || true
if [ "${D3_RC}" -eq 0 ]; then
  echo "[verify] FAIL: destroy SUCCEEDED -- the DeleteStream deny did not hold, so this phase tests nothing (premise)"
  exit 1
fi
if ! aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" >/dev/null; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} is gone after the failed destroy (premise)"
  exit 1
fi
journal_orphan_entries() { # echoes how many failed OrphanStream entries the journal holds; 'gone' without one
  local body
  if ! body="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - 2>/dev/null)"; then
    echo "gone"
    return 0
  fi
  printf '%s' "${body}" | jq '[.segments[].failedOperations[]? | select(.logicalId == "OrphanStream")] | length'
}
if [ "$(journal_orphan_entries)" != "1" ]; then
  echo "[verify] FAIL: the journal does not keep exactly one OrphanStream entry after the failed destroy ($(journal_orphan_entries))"
  exit 1
fi
# The premise is the DeleteStream deny itself: an action the narrowed Allow
# lacks would fail the orphan delete too, naming another action.
if ! grep -qF 'kinesis:DeleteStream' "${LOG_DIR}/rollback-cmd-drop-destroy1.log"; then
  echo "[verify] FAIL: the failed destroy's error does not name kinesis:DeleteStream -- it failed for another reason, not the deny (output above)"
  exit 1
fi
# The way out, named by the retry warning (go-to-k/cdkd#4633).
if ! grep -qF "Drop with: cdkd rollback ${STACK} --stack-region ${REGION} --drop-failed OrphanStream" "${LOG_DIR}/rollback-cmd-drop-destroy1.log"; then
  echo "[verify] FAIL: the failed destroy did not name 'cdkd rollback ${STACK} --stack-region ${REGION} --drop-failed OrphanStream' (output above)"
  exit 1
fi
# go-to-k/cdkd#2319: the failed delete's event is persisted to
# deployments/*.jsonl, which outlives the run, so it carries the AWS error
# class only: never this account's id, the deny role or AWS's text. Read from
# the streams D3 added, so an earlier phase's event cannot answer for it. Kept
# in a variable, never a file: it may hold AWS's text.
if ! EVENT_KEYS_AFTER_D3="$(list_event_streams)"; then
  echo "[verify] FAIL: could not list s3://${STATE_BUCKET}/${EVENTS_PREFIX} after step D3 (list_event_streams failed)"
  exit 1
fi
D3_FAILED_MSG=""
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  # Matched in bash, not `printf | grep -q`: under pipefail a grep that exits
  # on its first match can SIGPIPE the printf and read as no match.
  case $'\n'"${EVENT_KEYS_BEFORE_D3}"$'\n' in *$'\n'"${event_key}"$'\n'*) continue ;; esac
  # A failed read or an unparseable line FAILs with a name, never a bare set -e exit.
  if ! msg="$(aws s3 cp "s3://${STATE_BUCKET}/${event_key}" - --quiet \
    | jq -r 'select((.eventType == "ROLLBACK_RESOURCE_FAILED" or .eventType == "RESOURCE_FAILED") and .logicalId == "OrphanStream") | .error.message // empty' \
    | tail -n 1)"; then
    echo "[verify] FAIL: could not read the event stream s3://${STATE_BUCKET}/${event_key} after step D3"
    exit 1
  fi
  if [ -n "${msg}" ]; then D3_FAILED_MSG="${msg}"; fi
done <<< "${EVENT_KEYS_AFTER_D3}"
# Never print this account's id, the deny role's name or its session on a FAIL.
D3_SHOWN="$(printf '%s' "${D3_FAILED_MSG}" | sed -e "s/${ACCOUNT_ID}/<account>/g" -e "s/${DENY_ROLE}/<deny-role>/g" -e "s/cdkd-rollback-drop/<session>/g")"
if [ -z "${D3_FAILED_MSG}" ]; then
  echo "[verify] FAIL: no new ROLLBACK_RESOURCE_FAILED / RESOURCE_FAILED event with an error message for OrphanStream under s3://${STATE_BUCKET}/${EVENTS_PREFIX} after step D3 (the #2319 checks below would pass for free)"
  exit 1
fi
# Step D3's destroy is --verbose, so no "Re-run with --verbose" pointer
# (go-to-k/cdkd#6162): the class ends the message.
D3_CLASS_ONLY="Failed to delete Kinesis stream OrphanStream: [A-Za-z0-9]+\.$"
if ! [[ "${D3_FAILED_MSG}" =~ ${D3_CLASS_ONLY} ]]; then
  echo "[verify] FAIL: OrphanStream's persisted failure is not 'Failed to delete Kinesis stream OrphanStream: <ErrorClass>.' (#2319, #6162); observed: ${D3_SHOWN}"
  exit 1
fi
D3_LOWER="$(printf '%s' "${D3_FAILED_MSG}" | tr '[:upper:]' '[:lower:]')"
if [[ "${D3_FAILED_MSG}" == *"${ACCOUNT_ID}"* || "${D3_LOWER}" == *"not authorized"* \
  || "${D3_FAILED_MSG}" == *"${DENY_ROLE}"* ]]; then
  echo "[verify] FAIL: OrphanStream's persisted failure quotes AWS's text (account id, deny role or 'not authorized') (#2319); observed: ${D3_SHOWN}"
  exit 1
fi
unset D3_FAILED_MSG D3_SHOWN D3_LOWER msg
echo "[verify] step D3 ok: destroy failed (rc ${D3_RC}), the stream and its journal entry are kept, the warning names --drop-failed, and the persisted event names the denial by its class"

echo "[verify] step D4: refusals change nothing (unknown id; no terminal and no --force)"
JOURNAL_ETAG_BEFORE="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" --query ETag --output text)"
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --drop-failed NoSuchResource --force > "${LOG_DIR}/rollback-cmd-drop-unknown.log" 2>&1
D4A_RC=$?
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --drop-failed OrphanStream < /dev/null > "${LOG_DIR}/rollback-cmd-drop-noforce.log" 2>&1
D4B_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-drop-unknown.log" "${LOG_DIR}/rollback-cmd-drop-noforce.log" || true
if [ "${D4A_RC}" -eq 0 ] || ! grep -q 'has no entry for NoSuchResource' "${LOG_DIR}/rollback-cmd-drop-unknown.log"; then
  echo "[verify] FAIL: --drop-failed of an unknown id exited ${D4A_RC} without its refusal (output above)"
  exit 1
fi
if [ "${D4B_RC}" -eq 0 ] || ! grep -q 'confirmation prompt cannot run in a non-interactive' "${LOG_DIR}/rollback-cmd-drop-noforce.log"; then
  echo "[verify] FAIL: --drop-failed without a terminal or --force exited ${D4B_RC} without its refusal (output above)"
  exit 1
fi
if [ "$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" --query ETag --output text)" != "${JOURNAL_ETAG_BEFORE}" ]; then
  echo "[verify] FAIL: a refused --drop-failed rewrote the rollback journal"
  exit 1
fi
echo "[verify] step D4 ok: both refused, journal untouched"

echo "[verify] step D5: cdkd rollback ${STACK} --drop-failed OrphanStream --force"
journal_shape() { # per segment: its completed-op count and its failed ops other than OrphanStream; aborts when unreadable
  aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - \
    | jq -c '[.segments[] | [(.operations | length), ([.failedOperations[]? | select(.logicalId != "OrphanStream")] | length)]]'
}
SHAPE_BEFORE="$(journal_shape)"
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --drop-failed OrphanStream --force > "${LOG_DIR}/rollback-cmd-drop.log" 2>&1
D5_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-drop.log" || true
if [ "${D5_RC}" -ne 0 ]; then
  echo "[verify] FAIL: --drop-failed exited ${D5_RC} (output above)"
  exit 1
fi
# Every other entry is kept: the journal is still there, with the same
# segments and completed operations, and only the OrphanStream entry gone.
if [ "$(journal_orphan_entries)" != "0" ]; then
  echo "[verify] FAIL: after --drop-failed the journal holds $(journal_orphan_entries) OrphanStream entries (expected 0, and the journal kept)"
  exit 1
fi
if [ "$(journal_shape)" != "${SHAPE_BEFORE}" ]; then
  echo "[verify] FAIL: --drop-failed changed the journal's segments or completed operations ($(journal_shape), was ${SHAPE_BEFORE})"
  exit 1
fi
if ! aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" >/dev/null; then
  echo "[verify] FAIL: --drop-failed deleted ${ORPHAN_STREAM_NAME} -- it must act on the journal only"
  exit 1
fi
echo "[verify] step D5 ok: the entry is dropped and the stream is untouched"

echo "[verify] step D6: cdkd destroy ${STACK} --force now succeeds (the stack is no longer undestroyable)"
set +e
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-cmd-drop-destroy2.log" 2>&1
D6_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback-cmd-drop-destroy2.log" || true
if [ "${D6_RC}" -ne 0 ]; then
  echo "[verify] FAIL: destroy after --drop-failed exited ${D6_RC} (output above)"
  exit 1
fi
assert_gone "state.json still present after the destroy of step D6" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "rollback-journal.json still present after the destroy of step D6" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
assert_gone "Marker ${MARKER_NAME} still exists after the destroy of step D6" aws ssm get-parameter --name "${MARKER_NAME}" --region "${REGION}"
if ! aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}" >/dev/null; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} is gone after step D6 -- nothing cdkd ran may have deleted it"
  exit 1
fi
echo "[verify] step D6 ok: destroy clean, the stream left for the operator"

echo "[verify] step D7: the operator removes the stream and the deny role"
delete_deny_roles
assert_gone "deny role ${DENY_ROLE} still exists after step D7" aws iam get-role --role-name "${DENY_ROLE}"
if ! delete_orphan_stream; then
  echo "[verify] FAIL: ${ORPHAN_STREAM_NAME} could not be removed after step D6"
  exit 1
fi
assert_gone "OrphanStream ${ORPHAN_STREAM_NAME} still exists after step D7" aws kinesis describe-stream-summary --stream-name "${ORPHAN_STREAM_NAME}" --region "${REGION}"
echo "[verify] step D7 ok"

echo "[verify] step 8: cleanup — remove the events sidecars so the integ leaves nothing behind"
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${INIT_STACK}/" --recursive >/dev/null 2>&1 || true
for prefix in "${STACK}" "${INIT_STACK}"; do
  # `--recursive` is LOAD-BEARING, not tidiness: a delimited `s3 ls` of this
  # prefix returns only `PRE <region>/`, while state.json and `deployments/`
  # sit one level deeper — so the grep below had no key space to match and this
  # check could never fail. Measured 2026-09-16 against a prefix holding 21
  # sidecar objects: 0 matching lines delimited, 21 recursive. Issue go-to-k/cdkd#3216.
  REMAINING="$(aws s3 ls "s3://${STATE_BUCKET}/cdkd/${prefix}/" --recursive 2>&1 || true)"
  if echo "${REMAINING}" | grep -E -q '\.(jsonl|json)$'; then
    echo "[verify] FAIL: sidecar not fully removed for ${prefix}:"
    echo "${REMAINING}" | sed 's/^/  /'
    exit 1
  fi
done
echo "[verify] step 8 ok: sidecars removed"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"

# --- SUCCESS-PATH VERSION SWEEP + ASSERTION (issue #2096) -------------------
# Step 8 above removes the sidecars with `aws s3 rm` and then proves it with
# `aws s3 ls`, which is precisely the vacuous shape #2096 was raised about: on
# a VERSIONED bucket `aws s3 rm` writes a DELETE MARKER, so the listing goes
# empty while every byte this fixture ever wrote -- including the rollback
# journal's `failedOperations[].attemptedProperties` -- stays readable through
# `GetObject --version-id`. This fixture drives THREE failing deploys, so it
# writes more journal bodies than most.
#
# Mode is `all`, not `noncurrent`, and that follows the DESTROY rather than the
# script: step 7a has already asserted both stacks are gone, so nothing needs
# the state any more -- and after step 8's `aws s3 rm` the delete marker is the
# entry carrying `IsLatest == true`, so a noncurrent-only sweep would leave one
# marker per key behind forever and the zero-assertion could never pass.
# Placed AFTER the trap disarm so it runs on the NORMAL path (trap 1), which a
# trap-only sweep never does.
#
# Both stacks, because this fixture owns two: `INIT_STACK` is the
# initial-deploy-failure arm and writes its own journal.
for sweep_stack in "${STACK}" "${INIT_STACK}"; do
  SWEEP_PREFIX="$(s3_stack_prefix "${sweep_stack}" "${REGION}")"
  s3_purge_prefix_versions "${STATE_BUCKET}" "${SWEEP_PREFIX}" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "${SWEEP_PREFIX}" \
    "rollback-command state teardown (${sweep_stack})"
done

echo "[verify] PASS"
