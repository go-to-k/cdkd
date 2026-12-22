#!/usr/bin/env bash
# cdk.json pins a dummy cdkd.stateBucket on purpose: --state-bucket and CDKD_STATE_BUCKET must
# override it.
set -euo pipefail

# First-arg guard: without it a forgotten description runs `lambda ...`, and "command not found"
# passes as not-found.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

STACK="CdkdStateInfoExample"
SSM_PARAM_NAME="/cdkd-integ/state-info/marker"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/state-info-command"
CLI="node ${REPO_ROOT}/dist/cli.js"

: "${STATE_BUCKET:?STATE_BUCKET must be set (the real cdkd state bucket)}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

MALFORMED_STACK="${STACK}MalformedBag"
MALFORMED_KEY="cdkd/${MALFORMED_STACK}/${REGION}/state.json"
MALFORMED_PREFIX="cdkd/${MALFORMED_STACK}/${REGION}/"
MALFORMED_BAG="abcdef"

NESTED_ROOT_STACK="${STACK}MalformedNested"
NESTED_CHILD_STACK="${NESTED_ROOT_STACK}~Child"
NESTED_ROOT_KEY="cdkd/${NESTED_ROOT_STACK}/${REGION}/state.json"
NESTED_CHILD_KEY="cdkd/${NESTED_CHILD_STACK}/${REGION}/state.json"
NESTED_ROOT_PREFIX="cdkd/${NESTED_ROOT_STACK}/${REGION}/"
NESTED_CHILD_PREFIX="cdkd/${NESTED_CHILD_STACK}/${REGION}/"
# Not a bash array: under `set -u`, bash 3.2 (macOS) treats an empty one as unbound and aborts
# cleanup.
PLANTED_KEYS="${MALFORMED_KEY}
${NESTED_ROOT_KEY}
${NESTED_CHILD_KEY}"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
. ../s3-versions.sh

if [ ! -d node_modules ]; then
  vp install
fi

cleanup() {
  rc=$?
  # No `2>&1` on the purge: a failed sweep must reach the log, since a leftover malformed record
  # breaks `cdkd gc`.
  printf '%s\n' "${PLANTED_KEYS:-}" | while IFS= read -r planted_key; do
    [ -n "${planted_key}" ] || continue
    aws s3api delete-object --bucket "${STATE_BUCKET:-}" --key "${planted_key}" \
      --region "${REGION:-}" >/dev/null 2>&1 || true
    s3_purge_key_versions "${STATE_BUCKET:-}" "${planted_key}" all >/dev/null || true
  done
  rm -f "${MALFORMED_TMP_DIR:-/nonexistent}"/* 2>/dev/null || true
  [ -n "${MALFORMED_TMP_DIR:-}" ] && rmdir "${MALFORMED_TMP_DIR}" 2>/dev/null || true
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${STACK}"
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    echo "[verify] cleanup: delete SSM parameter ${SSM_PARAM_NAME} (ignore NotFound)"
    aws ssm delete-parameter --name "${SSM_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 3: state info (human output, bucket via --state-bucket flag)"
INFO_TXT="$(${CLI} state info --state-bucket "${STATE_BUCKET}")"
echo "${INFO_TXT}"
if ! echo "${INFO_TXT}" | grep -F -q "${STATE_BUCKET}"; then
  echo "[verify] FAIL: 'state info' output does not name the state bucket ${STATE_BUCKET}"
  exit 1
fi
STACK_COUNT_TXT="$(echo "${INFO_TXT}" | sed -n 's/^Stacks:[[:space:]]*\([0-9][0-9]*\)$/\1/p')"
case "${STACK_COUNT_TXT}" in
  '' | *[!0-9]*)
    echo "[verify] FAIL: could not parse a numeric 'Stacks:' line from state info output"
    exit 1
    ;;
esac
if [ "${STACK_COUNT_TXT}" -lt 1 ]; then
  echo "[verify] FAIL: 'state info' reports ${STACK_COUNT_TXT} stacks while ${STACK} is deployed"
  exit 1
fi
echo "[verify] step 3 ok (Stacks: ${STACK_COUNT_TXT})"

echo "[verify] step 4: state info --json (bucket via CDKD_STATE_BUCKET env)"
INFO_JSON="$(CDKD_STATE_BUCKET="${STATE_BUCKET}" ${CLI} state info --json)"
echo "${INFO_JSON}"
EXPECTED_BUCKET="${STATE_BUCKET}" node -e '
  const d = JSON.parse(process.argv[1]);
  const fail = (msg) => {
    console.error(`[verify] FAIL: state info --json: ${msg}`);
    process.exit(1);
  };
  if (d.bucket !== process.env.EXPECTED_BUCKET) fail(`bucket=${d.bucket}, expected ${process.env.EXPECTED_BUCKET}`);
  if (d.bucketSource !== "env") fail(`bucketSource=${d.bucketSource}, expected env (CDKD_STATE_BUCKET)`);
  if (!Number.isInteger(d.schemaVersion)) fail(`schemaVersion=${JSON.stringify(d.schemaVersion)}, expected an integer while a stack is deployed`);
  if (!Number.isInteger(d.stackCount) || d.stackCount < 1) fail(`stackCount=${JSON.stringify(d.stackCount)}, expected >= 1`);
' "${INFO_JSON}"
echo "[verify] step 4 ok"

echo "[verify] step 5: malformed 'resources' bag — the two read-only views (issue #3172)"
MALFORMED_TMP_DIR="$(mktemp -d)"

plant_state_record() {
  local stack_name="$1" key="$2" resources_json="$3" body_file
  body_file="${MALFORMED_TMP_DIR}/planted-$(printf '%s' "${key}" | tr '/~' '__').json"
  PLANT_STACK="${stack_name}" PLANT_REGION="${REGION}" PLANT_RESOURCES="${resources_json}" node -e '
    process.stdout.write(
      JSON.stringify({
        version: 2,
        stackName: process.env.PLANT_STACK,
        region: process.env.PLANT_REGION,
        resources: JSON.parse(process.env.PLANT_RESOURCES),
        outputs: {},
        lastModified: 0,
      })
    );
  ' > "${body_file}"
  aws s3api put-object --bucket "${STATE_BUCKET}" --key "${key}" \
    --body "${body_file}" --region "${REGION}" --output json >/dev/null
  rm -f "${body_file}"
}

plant_state_record "${MALFORMED_STACK}" "${MALFORMED_KEY}" "\"${MALFORMED_BAG}\""

MALFORMED_SHOW_JSON_ERR="${MALFORMED_TMP_DIR}/show-json.err"
MALFORMED_SHOW_JSON="$(${CLI} state show "${MALFORMED_STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json \
  2>"${MALFORMED_SHOW_JSON_ERR}")" || {
  echo "[verify] FAIL: state show --json over the planted record exited non-zero" >&2
  tail -20 "${MALFORMED_SHOW_JSON_ERR}" >&2
  exit 1
}
EXPECTED_BAG="${MALFORMED_BAG}" node -e '
  const d = JSON.parse(process.argv[1]);
  if (d.state.resources !== process.env.EXPECTED_BAG) {
    console.error(`[verify] FAIL: state show --json laundered the bag: ${JSON.stringify(d.state.resources)}`);
    process.exit(1);
  }
' "${MALFORMED_SHOW_JSON}"
# Plain `--json` must stay silent: it returns the record whole. `--show-nested --json` must warn,
# since `children: []` looks like a genuine leaf.
if grep -q "no readable 'resources' map" "${MALFORMED_SHOW_JSON_ERR}"; then
  echo "[verify] FAIL: plain state show --json warned — this branch repairs nothing and has nothing to report" >&2
  exit 1
fi
rm -f "${MALFORMED_SHOW_JSON_ERR}"

NESTED_JSON_ERR="${MALFORMED_TMP_DIR}/show-nested-json.err"
NESTED_JSON="$(${CLI} state show "${MALFORMED_STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --show-nested --json \
  2>"${NESTED_JSON_ERR}")" || {
  echo "[verify] FAIL: state show --show-nested --json over the planted record exited non-zero" >&2
  tail -20 "${NESTED_JSON_ERR}" >&2
  exit 1
}
EXPECTED_BAG="${MALFORMED_BAG}" node -e '
  const d = JSON.parse(process.argv[1]);
  if (d.state.resources !== process.env.EXPECTED_BAG) {
    console.error(`[verify] FAIL: state show --show-nested --json laundered the bag: ${JSON.stringify(d.state.resources)}`);
    process.exit(1);
  }
  if (!Array.isArray(d.children) || d.children.length !== 0) {
    console.error(`[verify] FAIL: state show --show-nested --json invented children: ${JSON.stringify(d.children)}`);
    process.exit(1);
  }
' "${NESTED_JSON}"
if ! grep -q "no readable 'resources' map" "${NESTED_JSON_ERR}"; then
  echo "[verify] FAIL: --show-nested --json reported a childless tree SILENTLY — a cut subtree is indistinguishable from a leaf" >&2
  exit 1
fi
if ! grep -qF "${MALFORMED_STACK}" "${NESTED_JSON_ERR}"; then
  echo "[verify] FAIL: the --show-nested --json warning does not name the record whose subtree was cut" >&2
  tail -20 "${NESTED_JSON_ERR}" >&2
  exit 1
fi
case "${NESTED_JSON}" in
  *"no readable 'resources' map"*)
    echo "[verify] FAIL: the warning reached the --json PAYLOAD on stdout" >&2
    exit 1
    ;;
esac
rm -f "${NESTED_JSON_ERR}"

malformed_view() { # usage: malformed_view <label> <expected-stdout-check> <cli args...>
  local label="$1" check="$2"
  shift 2
  local out err rc nested_child_block
  err="${MALFORMED_TMP_DIR}/${label}.err"
  out="$("$@" 2>"${err}")" && rc=0 || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL: ${label} exited ${rc} over the planted record" >&2
    tail -20 "${err}" >&2
    exit 1
  fi
  case "${check}" in
    empty)
      if [ -n "${out}" ]; then
        echo "[verify] FAIL: ${label} printed rows for a bag that holds none: ${out}" >&2
        exit 1
      fi
      ;;
    empty-json)
      if [ "${out}" != "[]" ]; then
        echo "[verify] FAIL: ${label} emitted ${out}, expected []" >&2
        exit 1
      fi
      ;;
    zero-resources)
      case "${out}" in
        *"Resources (0):"*) ;;
        *)
          echo "[verify] FAIL: ${label} did not print 'Resources (0):'" >&2
          echo "${out}" >&2
          exit 1
          ;;
      esac
      # Whole-stdout check: valid only when the malformed record is the only thing rendered.
      case "${out}" in
        *"Type:"*)
          echo "[verify] FAIL: ${label} rendered a resource block for a fabricated row" >&2
          echo "${out}" >&2
          exit 1
          ;;
      esac
      ;;
    nested-child-zero-resources)
      # Judge only the child's block: the healthy parent legitimately prints `Type:
      # AWS::CloudFormation::Stack`.
      case "${out}" in
        *"Nested stack: "*) ;;
        *)
          echo "[verify] FAIL: ${label} rendered no 'Nested stack: ' header — the walk found no child" >&2
          echo "${out}" >&2
          exit 1
          ;;
      esac
      nested_child_block="${out#*Nested stack: }"
      case "${nested_child_block}" in
        *"Resources (0):"*) ;;
        *)
          echo "[verify] FAIL: ${label} child block did not print 'Resources (0):'" >&2
          echo "${nested_child_block}" >&2
          exit 1
          ;;
      esac
      case "${nested_child_block}" in
        *"Type:"*)
          echo "[verify] FAIL: ${label} rendered a resource block for a fabricated row under the child" >&2
          echo "${nested_child_block}" >&2
          exit 1
          ;;
      esac
      case "${out}" in
        *"Resources (1):"*) ;;
        *)
          echo "[verify] FAIL: ${label} parent did not render its own resource — the child-scoped check would pass vacuously" >&2
          echo "${out}" >&2
          exit 1
          ;;
      esac
      ;;
  esac
  if ! grep -q "no readable 'resources' map" "${err}"; then
    echo "[verify] FAIL: ${label} described zero resources SILENTLY — the warning is the only thing that tells the operator the record is broken" >&2
    tail -20 "${err}" >&2
    exit 1
  fi
  rm -f "${err}"
}

malformed_view resources empty \
  ${CLI} state resources "${MALFORMED_STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}"
malformed_view resources-long empty \
  ${CLI} state resources "${MALFORMED_STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --long
malformed_view resources-json empty-json \
  ${CLI} state resources "${MALFORMED_STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json
malformed_view show zero-resources \
  ${CLI} state show "${MALFORMED_STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}"
malformed_view show-nested zero-resources \
  ${CLI} state show "${MALFORMED_STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --show-nested

# The child's bag is a list on purpose: an unguarded walk reads index `0` as a logical id and
# aborts.
plant_state_record "${NESTED_ROOT_STACK}" "${NESTED_ROOT_KEY}" \
  '{"Child":{"resourceType":"AWS::CloudFormation::Stack","physicalId":"arn:aws:cloudformation:::stack/planted","properties":{}}}'
plant_state_record "${NESTED_CHILD_STACK}" "${NESTED_CHILD_KEY}" \
  '[{"resourceType":"AWS::CloudFormation::Stack","physicalId":"arn:aws:cloudformation:::stack/planted-grandchild","properties":{}}]'

malformed_view nested-text nested-child-zero-resources \
  ${CLI} state show "${NESTED_ROOT_STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --show-nested

NESTED_JSON_ERR2="${MALFORMED_TMP_DIR}/nested-depth-json.err"
NESTED_DEPTH_JSON="$(${CLI} state show "${NESTED_ROOT_STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --show-nested --json \
  2>"${NESTED_JSON_ERR2}")" || {
  echo "[verify] FAIL: state show --show-nested --json aborted on a malformed CHILD record" >&2
  tail -20 "${NESTED_JSON_ERR2}" >&2
  exit 1
}
node -e '
  const d = JSON.parse(process.argv[1]);
  const fail = (m) => { console.error(`[verify] FAIL: depth arm: ${m}`); process.exit(1); };
  if (!Array.isArray(d.children) || d.children.length !== 1) {
    fail(`parent should report exactly one child, got ${JSON.stringify(d.children)}`);
  }
  const child = d.children[0];
  // The child record comes back AS STORED — a list, not a repaired `{}`.
  if (!Array.isArray(child.state.resources)) {
    fail(`child bag was not preserved: ${JSON.stringify(child.state.resources)}`);
  }
  // ...and the walk stopped there rather than inventing `<child>~0`.
  if (!Array.isArray(child.children) || child.children.length !== 0) {
    fail(`walk descended past the malformed child: ${JSON.stringify(child.children)}`);
  }
' "${NESTED_DEPTH_JSON}"
if ! grep -q "no readable 'resources' map" "${NESTED_JSON_ERR2}"; then
  echo "[verify] FAIL: --show-nested --json cut a subtree SILENTLY at depth 1" >&2
  exit 1
fi
if ! grep -qF "${NESTED_CHILD_STACK}" "${NESTED_JSON_ERR2}"; then
  echo "[verify] FAIL: the depth-1 warning does not name the child record" >&2
  tail -20 "${NESTED_JSON_ERR2}" >&2
  exit 1
fi
# Count warnings: the child's name contains the parent's, so grepping the parent name also matches
# the child.
NESTED_WARN_COUNT="$(grep -c "no readable 'resources' map" "${NESTED_JSON_ERR2}" || true)"
if [ "${NESTED_WARN_COUNT}" != "1" ]; then
  echo "[verify] FAIL: expected exactly 1 malformed-record warning (the child), got ${NESTED_WARN_COUNT} — a healthy parent must not be warned about" >&2
  tail -20 "${NESTED_JSON_ERR2}" >&2
  exit 1
fi
case "${NESTED_DEPTH_JSON}" in
  *"${NESTED_CHILD_STACK}~0"*)
    echo "[verify] FAIL: payload names a fabricated grandchild" >&2
    exit 1
    ;;
esac
rm -f "${NESTED_JSON_ERR2}"

HEALTHY_ERR="${MALFORMED_TMP_DIR}/healthy-show.err"
${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" \
  >/dev/null 2>"${HEALTHY_ERR}"
if grep -q "no readable 'resources' map" "${HEALTHY_ERR}"; then
  echo "[verify] FAIL: state show warned about the HEALTHY record deployed in step 2" >&2
  exit 1
fi
rm -f "${HEALTHY_ERR}"

echo "[verify] step 5: removing every planted record"
printf '%s\n' "${PLANTED_KEYS}" | while IFS= read -r planted_key; do
  [ -n "${planted_key}" ] || continue
  aws s3api delete-object --bucket "${STATE_BUCKET}" --key "${planted_key}" \
    --region "${REGION}" --output json >/dev/null
  s3_purge_key_versions "${STATE_BUCKET}" "${planted_key}" all
done
# Keep outside the loop: in a piped `while` subshell, `exit 1` from assert_gone would not end the
# run.
assert_gone "planted malformed state.json survived step 5" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MALFORMED_KEY}" --region "${REGION}"
assert_gone "planted nested-parent state.json survived step 5" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${NESTED_ROOT_KEY}" --region "${REGION}"
assert_gone "planted nested-child state.json survived step 5" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${NESTED_CHILD_KEY}" --region "${REGION}"
rmdir "${MALFORMED_TMP_DIR}" 2>/dev/null || true
echo "[verify] step 5 ok"

echo "[verify] step 6: cdkd destroy"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force

echo "[verify] step 7: assert state + SSM parameter gone; state info still works"
assert_gone "state.json still present after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "SSM parameter ${SSM_PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${SSM_PARAM_NAME}" --region "${REGION}"
# No count assert: stackCount is bucket-wide and parallel integ runs share the bucket.
${CLI} state info --state-bucket "${STATE_BUCKET}" --json >/dev/null
echo "[verify] step 7 ok"

trap - EXIT INT TERM
# Probe prefixes only: the real stack's prefix legitimately keeps the delete markers `cdkd
# destroy` leaves.
s3_assert_versions_swept "${STATE_BUCKET}" "${MALFORMED_PREFIX}" "state-info-command planted malformed record"
s3_assert_versions_swept "${STATE_BUCKET}" "${NESTED_ROOT_PREFIX}" "state-info-command planted nested parent"
s3_assert_versions_swept "${STATE_BUCKET}" "${NESTED_CHILD_PREFIX}" "state-info-command planted nested child"
echo "[verify] PASS — cdkd state info (human + --json, flag + env bucket sources) verified end-to-end"
