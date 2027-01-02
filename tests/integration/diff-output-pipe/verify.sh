#!/usr/bin/env bash
# A `cdkd diff` or `cdkd drift` report longer than a pipe holds reaches its
# reader whole when the command exits 1.
set -euo pipefail

cd "$(dirname "$0")"

STACK="CdkdDiffOutputPipeExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

export CDKD_INTEG_RUN_ID="$(date +%s)-$$"
PREFIX="/cdkd-10019/${CDKD_INTEG_RUN_ID}"
TMP="$(mktemp -d)"

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes \
    >"${TMP}/cleanup.log" 2>&1 ||
    { grep -qi 'no state found' "${TMP}/cleanup.log" || { echo "WARN: cleanup could not destroy ${STACK}" >&2; tail -20 "${TMP}/cleanup.log" >&2; }; }
  set -eu
}

trap 'cleanup; rm -rf "${TMP}"' EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

cdkd() {
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null
}

# usage: same_through_pipe <name> <cdkd args...>: the report in a file and the
# one a slow reader takes from a pipe are the same, and both runs exit 1.
same_through_pipe() {
  local name="$1" rc=0
  shift
  cdkd "$@" >"${TMP}/${name}.file" 2>"${TMP}/${name}.err" || rc=$?
  if [ "${rc}" != 1 ]; then
    echo "FAIL: ${name}: expected exit 1, got ${rc}" >&2
    cat "${TMP}/${name}.err" >&2
    exit 1
  fi
  local size
  size="$(wc -c <"${TMP}/${name}.file" | tr -d ' ')"
  if [ "${size}" -lt 200000 ]; then
    echo "FAIL: premise: ${name} printed only ${size} bytes, which a pipe may hold" >&2
    exit 1
  fi
  set +e
  cdkd "$@" 2>/dev/null | { sleep 8; cat >"${TMP}/${name}.pipe"; }
  rc="${PIPESTATUS[0]}"
  set -e
  if [ "${rc}" != 1 ]; then
    echo "FAIL: ${name} through a pipe: expected exit 1, got ${rc}" >&2
    exit 1
  fi
  if ! cmp "${TMP}/${name}.file" "${TMP}/${name}.pipe" >&2; then
    echo "FAIL: ${name}: $(wc -c <"${TMP}/${name}.pipe" | tr -d ' ') of ${size} bytes came through the pipe" >&2
    exit 1
  fi
  echo "    ${name}: ${size} bytes, the same through a pipe"
}

echo "==> Phase 1: deploy"
cdkd deploy "${STACK}" --yes

echo "==> Phase 2: diff reports"
export CDKD_TEST_UPDATE=true
same_through_pipe diff-json diff "${STACK}" --json --fail
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "${TMP}/diff-json.pipe"
same_through_pipe diff-text diff "${STACK}" --fail-on=any-change
unset CDKD_TEST_UPDATE

echo "==> Phase 3: drift report"
HAND="$(printf 'hand-%.0s' $(seq 1 700))"
for i in $(seq 0 39); do
  aws ssm put-parameter --region "${REGION}" --name "${PREFIX}/${i}" --value "${HAND}" --overwrite >/dev/null
done
same_through_pipe drift-json drift "${STACK}" --json
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "${TMP}/drift-json.pipe"

echo "==> Phase 4: destroy"
cdkd destroy "${STACK}" --force
CLEANED_UP=1
LEFT="$(aws ssm get-parameters-by-path --region "${REGION}" --path "${PREFIX}" --query 'length(Parameters)' --output text)"
if [ "${LEFT}" != 0 ]; then
  echo "FAIL: ${LEFT} parameter(s) under ${PREFIX} survived the destroy" >&2
  exit 1
fi
LEFT="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}/" --region "${REGION}" \
  --query "length(Contents[?ends_with(Key, '/state.json')] || \`[]\`)" --output text)"
if [ "${LEFT}" != 0 ]; then
  echo "FAIL: the state record of ${STACK} survived the destroy" >&2
  exit 1
fi
echo "PASS: diff-output-pipe"
