#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"
. ../s3-versions.sh

STACK="CdkdNestedStackMany"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"
NESTED=31
NO_CHANGE_LIMIT_S=45

values() { # values: the value of every parameter of the stack, once each
  aws ssm get-parameters-by-path --path "/${STACK}" --recursive --region "${REGION}" \
    --query 'Parameters[].Value' --output text | tr '\t' '\n' | sort | uniq -c | awk '{print $2"="$1}' | tr '\n' ' '
}
state_files() { # state_files <file name> [~]: how many stacks of the tree have it ("~": nested ones only)
  aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}${2:-}" \
    --query "Contents[?ends_with(Key,'/${REGION}/$1')].Key" --output json | node -e '
      console.log((JSON.parse(require("fs").readFileSync(0, "utf8") || "[]") ?? []).length)'
}
assert_values() { # assert_values <phase label> <expected>
  local got
  got="$(values)"
  [ "${got}" = "$2 " ] || { echo "FAIL: $1: expected the values $2, got ${got}" >&2; exit 1; }
  echo "    OK: $1: ${got}"
}
assert_nested_journals() { # assert_nested_journals <phase label> <expected count>
  local got
  got="$(state_files rollback-journal.json "~")"
  [ "${got}" = "$2" ] || { echo "FAIL: $1: expected $2 nested rollback journal(s), got ${got}" >&2; exit 1; }
  echo "    OK: $1: ${got} nested rollback journal(s)"
}
deploy_v1() { # deploy_v1 [flags...]
  env -u NESTED_MANY_FAIL node "${LOCAL_DIST}" deploy "${STACK}" "$@" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
fail_v2() { # fail_v2 <log file> [flags...]
  local rc=0 log="$1"
  shift
  NESTED_MANY_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" "$@" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${log}" 2>&1 || rc=$?
  if [ "${rc}" -eq 0 ] || ! grep -qF "Failed to create Failer" "${log}"; then
    sed 's/^/  /' "${log}"
    echo "FAIL: the v2 deploy did not fail on Failer (rc=${rc})" >&2
    exit 1
  fi
}

state_prefixes() { # state_prefixes: the state prefix of the stack and of each nested stack
  s3_stack_prefix "${STACK}" "${REGION}"
  aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}~" \
    --query '[Versions[].Key,DeleteMarkers[].Key][][]' --output text | tr '\t' '\n' |
    awk -F/ -v region="${REGION}" 'NF > 3 && $3 == region {print $1"/"$2"/"$3"/"}' | sort -u
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local name prefix
  for name in $(aws ssm get-parameters-by-path --path "/${STACK}" --recursive --region "${REGION}" --query 'Parameters[].Name' --output text 2>/dev/null); do
    aws ssm delete-parameter --name "${name}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    for prefix in $(state_prefixes 2>/dev/null); do
      aws s3 rm "s3://${STATE_BUCKET}/${prefix}" --recursive --exclude 'deployments/*' >/dev/null 2>&1 || true
      s3_purge_prefix_versions "${STATE_BUCKET}" "${prefix}" noncurrent || true
    done
  fi
  rm -rf "${LOG_DIR}"
  set -eu
}
[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
LOG_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy v1"
deploy_v1
assert_values "first deploy" "v1=${NESTED}"
RECORDS="$(state_files state.json)"
[ "${RECORDS}" = $((NESTED + 1)) ] || { echo "FAIL: expected $((NESTED + 1)) state records, got ${RECORDS}" >&2; exit 1; }

echo "==> Phase 2: deploy v1 again -- no changes"
SECONDS=0
deploy_v1 --verbose >"${LOG_DIR}/same.log" 2>&1 || { sed 's/^/  /' "${LOG_DIR}/same.log"; echo "FAIL: the deploy without changes failed" >&2; exit 1; }
TOOK="${SECONDS}"
node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").replace(/\u001b\[[0-9;]*m/g, "").split("\n");
  const fail = (why) => { console.error("FAIL: " + why); process.exit(1); };
  const cleared = lines.map((l) => /Deleted the rollback journal of nested stack (\S+)/.exec(l)?.[1]).filter(Boolean);
  if (new Set(cleared).size !== Number(process.argv[2])) fail("expected " + process.argv[2] + " journals cleared, got " + cleared.length);
  const inner = cleared.find((name) => name.split("~").length === 3);
  if (!inner) fail("no journal of the inner nested stack was cleared");
  const holder = inner.split("~").slice(0, 2).join("~");
  if (cleared.indexOf(inner) > cleared.indexOf(holder)) fail("the inner nested stack was cleared after the one that holds it");
' "${LOG_DIR}/same.log" "${NESTED}"
[ "${TOOK}" -le "${NO_CHANGE_LIMIT_S}" ] || { echo "FAIL: the deploy without changes took ${TOOK} s, limit ${NO_CHANGE_LIMIT_S} s" >&2; exit 1; }
echo "    OK: ${NESTED} journals cleared, ${TOOK} s in all"
assert_nested_journals "deploy without changes" 0

echo "==> Phase 3: deploy v2 with --no-rollback -- expect FAILURE, then deploy v1"
fail_v2 "${LOG_DIR}/v2-kept.log" --no-rollback
assert_values "--no-rollback" "v2=${NESTED}"
assert_nested_journals "--no-rollback" "${NESTED}"
deploy_v1
assert_values "deploy after the failure" "v1=${NESTED}"
assert_nested_journals "deploy after the failure" 0

echo "==> Phase 4: deploy v2 -- expect FAILURE and an automatic rollback"
fail_v2 "${LOG_DIR}/v2.log"
assert_values "automatic rollback" "v1=${NESTED}"
assert_nested_journals "automatic rollback" 0
env -u NESTED_MANY_FAIL node "${LOCAL_DIST}" diff "${STACK}" --fail --state-bucket "${STATE_BUCKET}" --region "${REGION}"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
LEFT="$(values)"
[ -z "${LEFT}" ] || { echo "FAIL: parameters left after destroy" >&2; exit 1; }
RECORDS="$(state_files state.json)"
[ "${RECORDS}" = 0 ] || { echo "FAIL: state records left after destroy" >&2; exit 1; }

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
PREFIXES="$(state_prefixes)"
for prefix in ${PREFIXES}; do
  s3_purge_prefix_versions "${STATE_BUCKET}" "${prefix}" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "${prefix}" "nested-stack-many state teardown"
done

echo ""
echo "==> nested-stack-many test passed"
