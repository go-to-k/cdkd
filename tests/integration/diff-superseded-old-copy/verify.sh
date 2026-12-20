#!/usr/bin/env bash
# verify.sh — `cdkd diff` and `--require-approval` over an old copy a failed
# deploy kept in `supersededResources` (issue #7235).
#
#   1. baseline deploy: role `cdkd-integ-7235-role-a`;
#   2. rename the role (create-first replacement) plus a queue AWS refuses,
#      deployed `--no-rollback`: the deploy fails after the replacement, and
#      the old role stays in AWS and in `supersededResources`;
#   3. the template without the queue (no resource change): `cdkd diff` names
#      the old copy, `--fail` and `--fail-on=destructive` fail, `--json` marks
#      it, and a non-interactive `--require-approval=destructive` deploy (the
#      no-change path) refuses with the old role untouched;
#   4. plus a description change (the change path): the same deploy refuses,
#      then `--yes` deploys it, the plan line counts the old copy, and the old
#      role is deleted;
#   4b. issue #8751: rename back under `--no-rollback` with the refused queue
#      (old copy ROLE_B kept), then revert that rename: `cdkd diff` warns,
#      naming `cdkd rollback`, the deploy refuses naming the holder as this
#      stack's own old copy (never "delete it if it is yours"), and the advised
#      `cdkd rollback` takes ROLE_B back and deletes ROLE_A;
#   5. destroy.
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

STACK="CdkdDiffSupersededOldCopyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ROLE_A="cdkd-integ-7235-role-a"
ROLE_B="cdkd-integ-7235-role-b"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-7235-old-copy.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${LOG}"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # By name: a role a failed phase left may be in no state record.
  for r in "${ROLE_A}" "${ROLE_B}"; do
    aws iam delete-role --role-name "${r}" >/dev/null 2>&1 || true
  done
  for k in state.json lock.json rollback-journal.json; do
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/${k}" >/dev/null 2>&1 || true
  done
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

role_description() {
  aws iam get-role --role-name "$1" --query 'Role.Description' --output text
}

# Runs a cdkd command with stdin closed (no terminal), capturing its exit code
# into RC and its combined output into ${LOG}.
run_cdkd() {
  RC=0
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    </dev/null >"${LOG}" 2>&1 || RC=$?
}

expect_rc() { # usage: expect_rc <code> <what>
  if [ "${RC}" != "$1" ]; then
    echo "FAIL: $2: expected exit $1, got ${RC}" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

expect_log() { # usage: expect_log <fixed string>
  if ! grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output lacks: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

expect_no_log() { # usage: expect_no_log <fixed string>
  if grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output unexpectedly contains: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

superseded_ids() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const rows = JSON.parse(s).supersededResources ?? [];
      console.log(rows.map((r) => r.state.physicalId).sort().join(","));
    });'
}

echo "==> Phase 1: baseline deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
role_description "${ROLE_A}" >/dev/null

echo "==> Phase 2: a replacement, then a failure, under --no-rollback"
CDKD_TEST_UPDATE=rename,fail run_cdkd deploy "${STACK}" --no-rollback --yes
if [ "${RC}" = "0" ]; then
  echo "FAIL: the deploy with the refused queue succeeded" >&2
  cat "${LOG}" >&2
  exit 1
fi
expect_log "was not deleted: the deploy failed first"
role_description "${ROLE_B}" >/dev/null
role_description "${ROLE_A}" >/dev/null
[ "$(superseded_ids)" = "${ROLE_A}" ] || { echo "FAIL: state does not keep ${ROLE_A} as superseded" >&2; exit 1; }

echo "==> Phase 3: no resource change; the old copy is still a deletion"
CDKD_TEST_UPDATE=rename run_cdkd diff "${STACK}"
expect_rc 0 "plain diff"
expect_log "1 old resource(s) an earlier deploy replaced, to delete: Role"
# Sentinel: the summary line printed beside it, so a reworded line fails here.
expect_log "0 to create, 0 to update, 0 to delete"
CDKD_TEST_UPDATE=rename run_cdkd diff "${STACK}" --fail
expect_rc 1 "diff --fail over an old copy"
CDKD_TEST_UPDATE=rename run_cdkd diff "${STACK}" --fail-on=destructive
expect_rc 1 "diff --fail-on=destructive over an old copy"
expect_log "(the old copy an earlier deploy replaced) will be destroyed"
# stdout alone is the --json payload.
RC=0
CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" diff "${STACK}" --json \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null >"${LOG}" 2>/dev/null || RC=$?
expect_rc 0 "diff --json"
OLD_COPIES="$(node -e '
  const nodes = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  console.log(nodes.flatMap((n) => n.destructiveChanges.filter((c) => c.oldCopy === true).map((c) => c.impact)).join(","));
' "${LOG}")"
[ "${OLD_COPIES}" = "WILL_DESTROY" ] || { echo "FAIL: --json old copies: '${OLD_COPIES}'" >&2; exit 1; }
CDKD_TEST_UPDATE=rename run_cdkd deploy "${STACK}" --require-approval=destructive
expect_rc 1 "no-change deploy --require-approval=destructive without a terminal"
expect_log "requires approval (--require-approval=destructive), but stdin is not interactive"
expect_no_log "superseded by an earlier deploy..."
role_description "${ROLE_A}" >/dev/null

echo "==> Phase 4: a change too; refused, then approved"
CDKD_TEST_UPDATE=rename,desc run_cdkd deploy "${STACK}" --require-approval=destructive
expect_rc 1 "deploy --require-approval=destructive without a terminal"
expect_log "Destructive changes:"
expect_log "(the old copy an earlier deploy replaced) will be destroyed"
role_description "${ROLE_A}" >/dev/null
[ "$(role_description "${ROLE_B}")" = "old copy probe" ] || { echo "FAIL: a refused deploy changed ${ROLE_B}" >&2; exit 1; }
CDKD_TEST_UPDATE=rename,desc run_cdkd deploy "${STACK}" --require-approval=destructive --yes
expect_rc 0 "deploy --require-approval=destructive --yes"
# The count is colored, so the match starts after it.
expect_log " old resource(s) an earlier deploy replaced to delete"
# Sentinel: the same line's fixed prefix.
expect_log "to update, "
[ "$(role_description "${ROLE_B}")" = "old copy probe v2" ] || { echo "FAIL: description did not reach AWS" >&2; exit 1; }
assert_gone "old copy ${ROLE_A} survived the approved deploy" \
  aws iam get-role --role-name "${ROLE_A}"
[ -z "$(superseded_ids)" ] || { echo "FAIL: state still keeps a superseded entry" >&2; exit 1; }

echo "==> Phase 4b: reverting a failed rename asks for the old copy's name (#8751)"
CDKD_TEST_UPDATE=desc,fail run_cdkd deploy "${STACK}" --no-rollback --yes
if [ "${RC}" = "0" ]; then
  echo "FAIL: the rename-back deploy with the refused queue succeeded" >&2
  cat "${LOG}" >&2
  exit 1
fi
expect_log "was not deleted: the deploy failed first"
[ "$(superseded_ids)" = "${ROLE_B}" ] || { echo "FAIL: state does not keep ${ROLE_B} as superseded" >&2; exit 1; }
# The template the failed deploy started from: the role asks for ROLE_B again.
CDKD_TEST_UPDATE=rename,desc run_cdkd diff "${STACK}"
expect_rc 0 "diff of the reverted rename"
expect_log "is replaced under a name an old copy of it in this stack's state holds"
# Sentinel: the same warning's remedy, keyed on a different substring.
expect_log "The holder is this stack's own old copy of Role"
expect_log "cdkd rollback ${STACK}"
CDKD_TEST_UPDATE=rename,desc run_cdkd deploy "${STACK}" --yes
if [ "${RC}" = "0" ]; then
  echo "FAIL: the deploy reverting the rename onto the old copy's name succeeded" >&2
  cat "${LOG}" >&2
  exit 1
fi
expect_log "This stack's state keeps an old copy of this resource under that name"
expect_log "The holder is this stack's own old copy of Role"
expect_no_log "delete the resource holding it if it is yours"
# Refused before applying: the rollback asks for no --revert-failed.
expect_no_log "AWS may hold part of its update"
role_description "${ROLE_A}" >/dev/null
role_description "${ROLE_B}" >/dev/null
[ "$(superseded_ids)" = "${ROLE_B}" ] || { echo "FAIL: the refused deploy changed supersededResources" >&2; exit 1; }
# The advised way back: the rollback takes the old copy back and deletes the new one.
run_cdkd rollback "${STACK}" --yes
expect_rc 0 "cdkd rollback after the refused revert"
role_description "${ROLE_B}" >/dev/null
assert_gone "new copy ${ROLE_A} survived the rollback" \
  aws iam get-role --role-name "${ROLE_A}"
[ -z "$(superseded_ids)" ] || { echo "FAIL: state still keeps a superseded entry after the rollback" >&2; exit 1; }
CDKD_TEST_UPDATE=rename,desc run_cdkd diff "${STACK}" --fail
expect_rc 0 "diff --fail after the rollback"

echo "==> Phase 5: destroy"
CDKD_TEST_UPDATE=rename,desc node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "role ${ROLE_B} still exists after destroy" \
  aws iam get-role --role-name "${ROLE_B}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — diff and --require-approval count a superseded old copy"
