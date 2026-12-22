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

export AWS_PAGER=""

STACK="CdkdRetainOrphanSecretExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Create the canary out of band, never in the template: a template literal is persisted to state
# regardless of redaction.
PLAINTEXT="cdkd-2934-orphan-leak-canary-9f3a7c1e"
CANARY_ID="cdkd-2934-canary-$$"
export CDKD_TEST_SECRET_NAME="${CANARY_ID}"

PARAM_NAME=""
PARAM_NAME_2=""
LOG=""

# The stackInstanceId is piped from S3 into node and must never be printed.
state_name_suffix() { # usage: state_name_suffix <logicalId> <generation>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
const { createHash } = require("node:crypto");
let raw = "";
process.stdin.on("data", (c) => (raw += c)).on("end", () => {
  const [logicalId, generation] = process.argv.slice(1);
  const id = JSON.parse(raw).stackInstanceId;
  if (typeof id !== "string" || id === "" || !/^(0|[1-9][0-9]*)$/.test(generation ?? "")) {
    process.stderr.write("state.json carries no stackInstanceId, or the generation is not a number\n");
    process.exit(1);
  }
  const hash = createHash("sha256").update(id).update("\0").update(logicalId);
  if (generation !== "0") hash.update("\0").update(generation);
  process.stdout.write(hash.digest("hex").slice(0, 12));
});' "$1" "$2"
}

cleanup() {
  echo "==> Cleanup: dropping leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  if [ -n "${PARAM_NAME}" ]; then
    aws ssm delete-parameter --name "${PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1
  fi
  if [ -n "${PARAM_NAME_2}" ]; then
    aws ssm delete-parameter --name "${PARAM_NAME_2}" --region "${REGION}" >/dev/null 2>&1
  fi
  aws secretsmanager delete-secret --secret-id "${CANARY_ID}" --region "${REGION}" \
    --force-delete-without-recovery >/dev/null 2>&1
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent || true
  rm -f "${LOG:-}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup

# Scan every object version under the prefix, not just the current one. Returns 0 when the
# plaintext is found in any version (a leak).
plaintext_survives_in_s3() {
  local found=1
  local key version

  # Do not silence a failed listing: zero rows would report "no leak" having examined nothing.
  local listing listing_err
  listing_err="$(mktemp)"
  if ! listing="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
    --prefix "${STATE_PREFIX}" --region "${REGION}" \
    --query 'Versions[].[Key,VersionId]' --output text 2>"${listing_err}")"; then
    echo "FAIL: could not list object versions under ${STATE_PREFIX} — this" >&2
    echo "      assertion cannot conclude anything about versions it never saw:" >&2
    cat "${listing_err}" >&2
    rm -f "${listing_err}"
    exit 1
  fi
  rm -f "${listing_err}"

  if [ -z "${listing}" ] || [ "${listing}" = "None" ]; then
    echo "FAIL: no object versions under ${STATE_PREFIX} after a deploy." >&2
    echo "      A clean scan over an empty key space proves nothing; the prefix" >&2
    echo "      is almost certainly wrong." >&2
    exit 1
  fi

  while IFS=$'\t' read -r key version || [ -n "${key}" ]; do
    [ -n "${key}" ] || continue
    local body err
    err="$(mktemp)"
    if ! body="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" \
      --version-id "${version}" --region "${REGION}" /dev/stdout 2>"${err}")"; then
      echo "FAIL: could not read ${key} (version ${version}) — this assertion" >&2
      echo "      cannot conclude anything about a version it never fetched:" >&2
      cat "${err}" >&2
      rm -f "${err}"
      exit 1
    fi
    rm -f "${err}"
    if grep -qF "${PLAINTEXT}" <<<"${body}"; then
      echo "    LEAKED in ${key} (version ${version})" >&2
      found=0
    fi
  done <<< "${listing}"
  return "${found}"
}

command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }

echo "==> Phase 0: create the canary out of band"
aws secretsmanager create-secret --name "${CANARY_ID}" --region "${REGION}" \
  --secret-string "${PLAINTEXT}" >/dev/null
echo "    OK: ${CANARY_ID} created"

echo "==> Phase 1: deploy with a resource that FAILS after the parameter is created"
LOG="$(mktemp)"
CDKD_TEST_SECRET_ORPHAN=fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${LOG}" 2>&1 || true

echo "==> Phase 2: the rollback must have ORPHANED the parameter and recorded it"
STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || echo '{}')"
read -r ORPHAN_COUNT PARAM_NAME PARAM_LOGICAL_ID <<EOF
$(printf '%s' "${STATE}" | node -e '
let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
  let parsed = {};
  try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; }
  const orphans = parsed.orphans ?? [];
  process.stdout.write(orphans.length + " " + (orphans[0]?.state?.physicalId ?? "") + " " + (orphans[0]?.logicalId ?? ""));
});')
EOF
if [ "${ORPHAN_COUNT}" != "1" ] || [ -z "${PARAM_NAME}" ] || [ -z "${PARAM_LOGICAL_ID}" ]; then
  echo "FAIL: expected exactly 1 orphan record in ${STATE_KEY}, got '${ORPHAN_COUNT}'."
  echo "      With no record there is nothing to leak, so every assertion below"
  echo "      would pass VACUOUSLY — this fixture would report clean over an"
  echo "      untested code path."
  printf '%s\n' "${STATE}" | head -40
  tail -40 "${LOG}"
  exit 1
fi
if ! aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: ${PARAM_NAME} is not in AWS — either it was never created (the"
  echo "      addDependency is not holding) or the rollback deleted it despite"
  echo "      RETAIN. Either way the record describes nothing."
  exit 1
fi
if ! aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text 2>/dev/null | grep -qF "${PLAINTEXT}"; then
  echo "FAIL: the live parameter does not carry the resolved canary."
  echo "      cdkd never turned the dynamic reference into plaintext, so the"
  echo "      leak assertions below would pass VACUOUSLY."
  exit 1
fi
echo "    OK: 1 orphan record; ${PARAM_NAME} is live and carries the resolved canary"

echo "==> Phase 3: the record must hold the EXPRESSION, never the plaintext"
RECORDED_VALUE="$(printf '%s' "${STATE}" | node -e '
let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
  let parsed = {};
  try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; }
  process.stdout.write(String((parsed.orphans ?? [])[0]?.state?.properties?.Value ?? ""));
});')"
case "${RECORDED_VALUE}" in
  *'{{resolve:secretsmanager:'*) ;;
  *)
    echo "FAIL: the orphan record's Value is not a redacted dynamic reference."
    echo "      got: ${RECORDED_VALUE}"
    echo "      cdkd resolved the secret to call AWS; the persisted record must"
    echo "      carry the EXPRESSION back, as it does for \`resources\`."
    exit 1
    ;;
esac
echo "    OK: record holds the {{resolve:secretsmanager:...}} expression"

echo "==> Phase 4: the plaintext must be in NO S3 object version"
if plaintext_survives_in_s3; then
  echo "FAIL: the seeded plaintext is readable in the state bucket after the"
  echo "      rollback. The orphan record is not going through redaction."
  exit 1
fi
echo "    OK: plaintext absent from every version under ${STATE_PREFIX}"

PARAM_SUFFIX_G0="$(state_name_suffix "${PARAM_LOGICAL_ID}" 0)" || exit 1
if [ "${PARAM_NAME##*-}" != "${PARAM_SUFFIX_G0}" ]; then
  echo "FAIL: the orphan ${PARAM_NAME} is not ${PARAM_LOGICAL_ID}'s generation-0 name (suffix derived from state.json's stackInstanceId: ${PARAM_SUFFIX_G0})"
  exit 1
fi
if [ "$(printf '%s' "${STATE}" | jq -r --arg k "${PARAM_LOGICAL_ID}" '.retiredNameGenerations[$k] // "none"')" != "0" ]; then
  echo "FAIL: the rollback did not retire ${PARAM_LOGICAL_ID} at generation 0 (retiredNameGenerations)"
  exit 1
fi
PARAM_SUFFIX_G1="$(state_name_suffix "${PARAM_LOGICAL_ID}" 1)" || exit 1
PARAM_EXPECTED_G1="${PARAM_NAME%-*}-${PARAM_SUFFIX_G1}"
# Register for cleanup before the deploy, or a failed deploy could leak a Retain parameter holding
# the canary.
PARAM_NAME_2="${PARAM_EXPECTED_G1}"
PARAM_ORPHAN_MODIFIED="$(aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.LastModifiedDate' --output text)"

echo "==> Phase 5: redeploy with the failure repaired (a NEW parameter; the orphan is not taken back)"
CDKD_TEST_SECRET_ORPHAN=fixed node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${LOG}" 2>&1 || {
  echo "FAIL: the redeploy did not succeed — on a stack with a stack instance id"
  echo "      the create asks for the next generation's name, so nothing should"
  echo "      collide; phase 6 would measure the wrong path."
  tail -40 "${LOG}"
  exit 1
}
if grep -qF -e "adopt it with: cdkd import" -e "This deploy does not take" "${LOG}"; then
  echo "FAIL: the redeploy warned about the rollback's orphan; it creates beside it silently"
  grep -F -e "adopt it with: cdkd import" -e "This deploy does not take" "${LOG}" | sed 's/^/  /'
  exit 1
fi
if grep -q "Adopting " "${LOG}"; then
  echo "FAIL: the redeploy adopted the rollback orphan on a stack with a stack instance id"
  tail -40 "${LOG}"
  exit 1
fi
STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
PARAM_NAME_2="$(printf '%s' "${STATE}" | jq -r --arg k "${PARAM_LOGICAL_ID}" '.resources[$k].physicalId // ""')"
if [ "${PARAM_NAME_2}" != "${PARAM_EXPECTED_G1}" ]; then
  echo "FAIL: state records ${PARAM_LOGICAL_ID} as '${PARAM_NAME_2}', expected the generation-1 name ${PARAM_EXPECTED_G1}"
  exit 1
fi
if ! aws ssm get-parameter --name "${PARAM_NAME_2}" --region "${REGION}" \
  --query 'Parameter.Value' --output text 2>/dev/null | grep -qF "${PLAINTEXT}"; then
  echo "FAIL: the new parameter ${PARAM_NAME_2} does not carry the resolved canary."
  exit 1
fi
if [ "$(aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.LastModifiedDate' --output text)" != "${PARAM_ORPHAN_MODIFIED}" ]; then
  echo "FAIL: the redeploy wrote to the orphan ${PARAM_NAME} — it must leave it alone"
  exit 1
fi
echo "    OK: ${PARAM_NAME_2} created beside the untouched orphan ${PARAM_NAME}, without a warning"

echo "==> Phase 6: the REDEPLOY's writes must not leak either"
if plaintext_survives_in_s3; then
  echo "FAIL: the seeded plaintext became readable after the REDEPLOY."
  echo "      The rollback write was clean but the redeploy's write is not."
  exit 1
fi
echo "    OK: plaintext still absent after the redeploy"
aws ssm delete-parameter --name "${PARAM_NAME}" --region "${REGION}"
assert_gone "the orphaned parameter ${PARAM_NAME} survived its own delete" \
  aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
PARAM_NAME=""

echo "==> Phase 7: destroy, then prove the versions are gone too"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws ssm delete-parameter --name "${PARAM_NAME_2}" --region "${REGION}"
assert_gone "the retained parameter ${PARAM_NAME_2} survived its own delete" \
  aws ssm get-parameter --name "${PARAM_NAME_2}" --region "${REGION}"
PARAM_NAME_2=""

cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "retain-orphan-secret state teardown"
echo "    OK: no versions survive"

echo ""
echo "=== PASS: retain-orphan-secret integ (the orphan record carries the expression, and the seeded plaintext is readable in no S3 version after either the rollback write or the redeploy write; the orphan is left alone and a new parameter takes the next name generation) ==="
