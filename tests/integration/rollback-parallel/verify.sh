#!/usr/bin/env bash

set -euo pipefail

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
cd "$(dirname "$0")"
. ../s3-versions.sh

STACK="CdkdRollbackParallel"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"
ADDED=(0 1 2 3 4 5 6 7)
CHILD_PREFIX=""

values() { # values: every parameter of the stack, sorted by name
  aws ssm get-parameters-by-path --path "/${STACK}" --recursive --region "${REGION}" \
    --query 'sort_by(Parameters,&Name)[].[Name,Value]' --output text
}
# Reads the rollback's own lines: how many steps were open at once, and whether the chain kept its
# order (a parameter is restored before the one that reads it starts).
check_log() { # check_log <log file> <phase label> <concurrency>
  if grep -qF "Rollback failed for" "$1"; then
    echo "FAIL: $2: a rollback step failed" >&2
    exit 1
  fi
  node -e '
    const lines = require("fs").readFileSync(process.argv[1], "utf8").replace(/\u001b\[[0-9;]*m/g, "").split("\n");
    const kinds = ["revert", "delete", "nested"], open = {}, most = {}, begun = {}, ended = {}, at = new Map();
    for (const k of kinds) { open[k] = new Set(); most[k] = begun[k] = ended[k] = 0; }
    const revertOf = (id) => (id.startsWith("Nested") ? "nested" : "revert");
    lines.forEach((line, n) => {
      let m;
      const start = (kind, id) => { begun[kind]++; open[kind].add(id); most[kind] = Math.max(most[kind], open[kind].size); at.set("start " + id, n); };
      const end = (kind, id) => { if (open[kind].delete(id)) ended[kind]++; at.set("end " + id, n); };
      if ((m = /Rollback: Restoring (\S+) /.exec(line))) start(revertOf(m[1]), m[1]);
      else if ((m = /Rollback: Deleting created resource (\S+) /.exec(line))) start("delete", m[1]);
      else if ((m = /Rollback: (\S+) restored successfully/.exec(line))) end(revertOf(m[1]), m[1]);
      else if ((m = /Rollback: (\S+) deleted successfully/.exec(line))) end("delete", m[1]);
    });
    const fail = (why) => { console.error("FAIL: " + process.argv[2] + ": " + why); process.exit(1); };
    for (const kind of kinds) {
      if (begun[kind] !== ended[kind]) fail(begun[kind] + " " + kind + " step(s) started and " + ended[kind] + " ended");
      if (most[kind] < 3) fail("at most " + most[kind] + " " + kind + " step(s) ran at once, expected 3 or more");
      if (most[kind] > Number(process.argv[3])) fail(most[kind] + " " + kind + " steps ran at once, more than " + process.argv[3]);
    }
    for (let i = 1; i < 4; i++) {
      const before = at.get("end Chain" + (i - 1)), start = at.get("start Chain" + i);
      if (before === undefined || start === undefined) fail("no rollback lines for Chain" + (i - 1) + " and Chain" + i);
      if (start < before) fail("Chain" + i + " was reverted before the parameter it reads");
    }
    console.log("    OK: " + process.argv[2] + ": " + most.revert + " reverts, " + most.nested + " nested reverts and " + most.delete + " deletes at once, the chain in order");
  ' "$1" "$2" "$3"
}
assert_v1() { # assert_v1 <phase label>
  if ! diff <(printf '%s\n' "${V1_VALUES}") <(values); then
    echo "FAIL: $1: the parameters are not back at v1" >&2
    exit 1
  fi
  echo "    OK: $1: every parameter is back at v1"
  for i in "${ADDED[@]}"; do
    assert_gone "$1: queue ${STACK}-added-${i} was left behind" \
      aws sqs get-queue-url --queue-name "${STACK}-added-${i}" --region "${REGION}"
  done
  echo "    OK: $1: no added queue left"
}
assert_clean() { # assert_clean <command> <phase label>: diff and drift both report nothing
  local rc=0
  node "${LOCAL_DIST}" "$1" "${STACK}" "${@:3}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    >"${LOG_DIR}/$1.log" 2>&1 || rc=$?
  if [ "${rc}" -ne 0 ]; then
    sed 's/^/  /' "${LOG_DIR}/$1.log"
    echo "FAIL: $2: cdkd $1 exited ${rc}" >&2
    exit 1
  fi
  echo "    OK: $2: cdkd $1 reports nothing"
}
fail_v2() { # fail_v2 <log file> [flags...]
  local rc=0 log="$1"
  shift
  ROLLBACK_PARALLEL_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" --concurrency 10 "$@" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${log}" 2>&1 || rc=$?
  sed 's/^/  /' "${log}"
  if [ "${rc}" -eq 0 ] || ! grep -qF "Failed to create Failer" "${log}"; then
    echo "FAIL: the v2 deploy did not fail on Failer (rc=${rc})" >&2
    exit 1
  fi
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local url name
  for name in $(aws ssm get-parameters-by-path --path "/${STACK}" --recursive --region "${REGION}" --query 'Parameters[].Name' --output text 2>/dev/null); do
    aws ssm delete-parameter --name "${name}" --region "${REGION}" >/dev/null 2>&1
  done
  for i in "${ADDED[@]}"; do
    url="$(aws sqs get-queue-url --queue-name "${STACK}-added-${i}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
    [ -n "${url}" ] && aws sqs delete-queue --queue-url "${url}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    local prefix
    for prefix in "${STATE_PREFIX}" "${CHILD_PREFIX}"; do
      [ -n "${prefix}" ] || continue
      aws s3 rm "s3://${STATE_BUCKET}/${prefix}" --recursive --exclude 'deployments/*' >/dev/null 2>&1 || true
      s3_purge_prefix_versions "${STATE_BUCKET}" "${prefix}" noncurrent || true
    done
  fi
  rm -rf "${LOG_DIR}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
LOG_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy v1"
env -u ROLLBACK_PARALLEL_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
V1_VALUES="$(values)"
[ "$(printf '%s\n' "${V1_VALUES}" | wc -l | tr -d ' ')" = 30 ] || { echo "FAIL: expected 30 parameters, got: ${V1_VALUES}" >&2; exit 1; }

CHILD_KEY="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}~" \
  --query "Contents[?ends_with(Key,'/${REGION}/state.json')].Key | [0]" --output text)"
case "${CHILD_KEY}" in "cdkd/${STACK}~"*) ;; *) echo "FAIL: no state of the nested stack" >&2; exit 1 ;; esac
CHILD_PREFIX="${CHILD_KEY%state.json}"

echo "==> Phase 2: deploy v2 -- expect FAILURE and an automatic rollback"
fail_v2 "${LOG_DIR}/v2.log"
check_log "${LOG_DIR}/v2.log" "automatic rollback" 10
assert_v1 "automatic rollback"
assert_clean diff "automatic rollback" --fail
assert_clean drift "automatic rollback"

echo "==> Phase 3: deploy v2 with --no-rollback, then cdkd rollback"
fail_v2 "${LOG_DIR}/v2-kept.log" --no-rollback
if diff <(printf '%s\n' "${V1_VALUES}") <(values) >/dev/null; then
  echo "FAIL: --no-rollback left no v2 value, so cdkd rollback has nothing to prove" >&2
  exit 1
fi
RC=0
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  >"${LOG_DIR}/rollback.log" 2>&1 || RC=$?
sed 's/^/  /' "${LOG_DIR}/rollback.log"
[ "${RC}" -eq 0 ] || { echo "FAIL: cdkd rollback exited ${RC}" >&2; exit 1; }
check_log "${LOG_DIR}/rollback.log" "cdkd rollback" 20
assert_v1 "cdkd rollback"
assert_clean diff "cdkd rollback" --fail
assert_clean drift "cdkd rollback"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
[ -z "$(values)" ] || { echo "FAIL: parameters left after destroy" >&2; exit 1; }
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "the nested stack's state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
for prefix in "${STATE_PREFIX}" "${CHILD_PREFIX}"; do
  s3_purge_prefix_versions "${STATE_BUCKET}" "${prefix}" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "${prefix}" "rollback-parallel state teardown"
done

echo ""
echo "==> rollback-parallel test passed"
