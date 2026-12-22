#!/usr/bin/env bash
# SECURITY: never echo a SecureString value or let one reach a failure message.

set -euo pipefail

# The `aws` first-arg guard stops a forgotten description from running a missing command whose
# "not found" would read as gone.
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

assert_state_redacted() { # usage: assert_state_redacted <stack> <region> <plaintext> [source-param]
  local stack="$1" region="$2" plaintext="$3" param="${4:-${SECURE_PARAM}}"
  local state_json
  state_json="$(${CLI} state show "${stack}" --state-bucket "${STATE_BUCKET}" \
    --region "${region}" --json)"
  if printf '%s' "${state_json}" | grep -F -q "${plaintext}"; then
    echo "FAIL: ${stack} (${region}) persisted the decrypted SecureString plaintext in state.json" >&2
    exit 1
  fi
  if ! printf '%s' "${state_json}" | grep -F -q "{{resolve:ssm:${param}}}"; then
    echo "FAIL: ${stack} (${region}) state.json does not carry the unresolved" >&2
    echo "      {{resolve:ssm:...}} expression for the SecureString reference" >&2
    exit 1
  fi
}

assert_state_lacks() { # usage: assert_state_lacks <stack> <region> <plaintext> <description>
  local stack="$1" region="$2" plaintext="$3" desc="$4"
  local state_json
  state_json="$(${CLI} state show "${stack}" --state-bucket "${STATE_BUCKET}" \
    --region "${region}" --json)"
  if printf '%s' "${state_json}" | grep -F -q "${plaintext}"; then
    echo "FAIL: ${desc}" >&2
    exit 1
  fi
}

cd "$(dirname "$0")"

. ../s3-versions.sh

REGION_A="${AWS_REGION:-us-east-1}"
REGION_B="${SECOND_REGION:-us-west-2}"
if [ "${REGION_A}" = "${REGION_B}" ]; then
  REGION_B="us-east-1"
fi
export AWS_REGION="${REGION_A}"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/dynamic-ref-cross-region"
LOCAL_DIST="${REPO_ROOT}/dist/cli.js"
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found — run 'vp run build' first" >&2
  exit 1
fi
CLI="node ${LOCAL_DIST}"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"

STACK_A="CdkdDynamicRefCrossRegionAStack"
STACK_B="CdkdDynamicRefCrossRegionBStack"
STACK_C="CdkdDynamicRefAssembledSecretStack"
ECHO_PARAM_A="${STACK_A}-echo"
ECHO_PARAM_B="${STACK_B}-echo"
SECURE_ECHO_PARAM_A="${STACK_A}-secure-echo"
SECURE_ECHO_PARAM_B="${STACK_B}-secure-echo"
EMBEDDED_ECHO_PARAM_A="${STACK_A}-secure-embedded-echo"
EMBEDDED_ECHO_PARAM_B="${STACK_B}-secure-embedded-echo"
MIXED_ECHO_PARAM_A="${STACK_A}-mixed-echo"
MIXED_ECHO_PARAM_B="${STACK_B}-mixed-echo"
MIXED_REV_ECHO_PARAM_A="${STACK_A}-mixed-rev-echo"
MIXED_REV_ECHO_PARAM_B="${STACK_B}-mixed-rev-echo"
ASSEMBLED_FOREIGN_ECHO_PARAM_A="${STACK_A}-assembled-foreign-echo"

SOURCE_PARAM="/cdkd-test/dynref-cross-region-${ACCOUNT_ID}"
EXPECTED_A="cdkd-dynref-region-a"
EXPECTED_B="cdkd-dynref-region-b"

SECURE_PARAM="/cdkd-test/dynref-cross-region-secure-${ACCOUNT_ID}"
EXPECTED_SECURE_A="cdkd-dynref-secure-a"
EXPECTED_SECURE_B="cdkd-dynref-secure-b"

MIXED_PARAM="/cdkd-test/dynref-cross-region-mixed-${ACCOUNT_ID}"
EXPECTED_MIXED_PUBLIC_A="cdkd-dynref-mixed-public-a"
EXPECTED_MIXED_SECRET_B="cdkd-dynref-mixed-secret-b"

# A distinct stem, not a suffix of MIXED_PARAM, so the state greps cannot match the wrong name.
MIXED_REV_PARAM="/cdkd-test/dynref-cross-region-revmixed-${ACCOUNT_ID}"
EXPECTED_MIXED_REV_SECRET_A="cdkd-dynref-revmixed-secret-a"
EXPECTED_MIXED_REV_PUBLIC_B="cdkd-dynref-revmixed-public-b"

export CDKD_IT_DYNREF_REGION_A="${REGION_A}"
export CDKD_IT_DYNREF_REGION_B="${REGION_B}"
export CDKD_IT_DYNREF_SOURCE_PARAM="${SOURCE_PARAM}"
export CDKD_IT_DYNREF_SECURE_PARAM="${SECURE_PARAM}"
export CDKD_IT_DYNREF_MIXED_PARAM="${MIXED_PARAM}"
export CDKD_IT_DYNREF_MIXED_REV_PARAM="${MIXED_REV_PARAM}"
ASSEMBLED_FOREIGN_ARN="arn:aws:ssm:${REGION_B}:${ACCOUNT_ID}:parameter${SOURCE_PARAM}"
export CDKD_IT_DYNREF_FOREIGN_ARN="${ASSEMBLED_FOREIGN_ARN}"
ASSEMBLED_FOREIGN_SECURE_ARN="arn:aws:ssm:${REGION_B}:${ACCOUNT_ID}:parameter${SECURE_PARAM}"
export CDKD_IT_DYNREF_FOREIGN_SECURE_ARN="${ASSEMBLED_FOREIGN_SECURE_ARN}"
ASSEMBLED_SECRET_ECHO_PARAM="${STACK_C}-assembled-foreign-secret-echo"
ASSEMBLED_SECURE_EXPRESSION="{{resolve:ssm:${ASSEMBLED_FOREIGN_SECURE_ARN}}}"

echo "[verify] region-a=${REGION_A} region-b=${REGION_B} source-param=${SOURCE_PARAM}"

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi

rc=0
cleaned=0
# These may hold SecureString plaintext: declare them before the trap is armed so `cleanup` can
# always shred them.
SEEDED_STATE=""
LEGACY_STATE=""
SEEDED_STATE_C=""
LEGACY_STATE_C=""
SCRUB_C_LOG=""
REV_DIFF_ERR=""
SCRUB_G_LOG=""
SCRUB_H_LOG=""
cleanup() {
  rc=$?
  # The INT/TERM traps call `cleanup` then `exit`, which re-fires the EXIT trap; tear down only
  # once.
  if [ "${cleaned}" -eq 1 ]; then
    exit "${rc}"
  fi
  cleaned=1
  echo "[verify] cleanup (exit ${rc})"
  # Shred plaintext files first: the AWS teardown is slow and can fail.
  rm -f "${SEEDED_STATE}" "${LEGACY_STATE}" "${SEEDED_STATE_C}" "${LEGACY_STATE_C}" \
    "${SCRUB_C_LOG}" "${REV_DIFF_ERR}" "${SCRUB_G_LOG}" "${SCRUB_H_LOG}" >/dev/null 2>&1 || true
  ${CLI} destroy "${STACK_A}" "${STACK_B}" "${STACK_C}" \
    --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${ECHO_PARAM_A}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${ECHO_PARAM_B}" --region "${REGION_B}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${SECURE_ECHO_PARAM_A}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${SECURE_ECHO_PARAM_B}" --region "${REGION_B}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${EMBEDDED_ECHO_PARAM_A}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${EMBEDDED_ECHO_PARAM_B}" --region "${REGION_B}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${MIXED_ECHO_PARAM_A}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${MIXED_ECHO_PARAM_B}" --region "${REGION_B}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${MIXED_REV_ECHO_PARAM_A}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${MIXED_REV_ECHO_PARAM_B}" --region "${REGION_B}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${ASSEMBLED_SECRET_ECHO_PARAM}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${SOURCE_PARAM}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${SOURCE_PARAM}" --region "${REGION_B}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${SECURE_PARAM}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${SECURE_PARAM}" --region "${REGION_B}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${MIXED_PARAM}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${MIXED_PARAM}" --region "${REGION_B}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${MIXED_REV_PARAM}" --region "${REGION_A}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${MIXED_REV_PARAM}" --region "${REGION_B}" >/dev/null 2>&1 || true
  for region in "${REGION_A}" "${REGION_B}"; do
    for stack in "${STACK_A}" "${STACK_B}" "${STACK_C}"; do
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}/${region}/state.json" >/dev/null 2>&1 || true
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}/${region}/lock.json" >/dev/null 2>&1 || true
      # Keep `noncurrent`: if destroy failed, the current state.json is what a follow-up `cdkd
      # state destroy` needs.
      s3_purge_prefix_versions "${STATE_BUCKET}" "$(s3_stack_prefix "${stack}" "${region}")" noncurrent || true
    done
  done
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Phase 1: seed the SAME parameter name in both regions with DIFFERENT values"
aws ssm put-parameter --name "${SOURCE_PARAM}" --type String \
  --value "${EXPECTED_A}" --overwrite --region "${REGION_A}" >/dev/null
aws ssm put-parameter --name "${SOURCE_PARAM}" --type String \
  --value "${EXPECTED_B}" --overwrite --region "${REGION_B}" >/dev/null
echo "    OK: ${SOURCE_PARAM} = ${EXPECTED_A} (${REGION_A}) / ${EXPECTED_B} (${REGION_B})"

aws ssm put-parameter --name "${SECURE_PARAM}" --type SecureString \
  --value "${EXPECTED_SECURE_A}" --overwrite --region "${REGION_A}" >/dev/null
aws ssm put-parameter --name "${SECURE_PARAM}" --type SecureString \
  --value "${EXPECTED_SECURE_B}" --overwrite --region "${REGION_B}" >/dev/null
for region in "${REGION_A}" "${REGION_B}"; do
  SECURE_TYPE="$(aws ssm get-parameter --name "${SECURE_PARAM}" --region "${region}" \
    --query 'Parameter.Type' --output text)"
  if [ "${SECURE_TYPE}" != "SecureString" ]; then
    echo "FAIL: ${SECURE_PARAM} in ${region} has Type '${SECURE_TYPE}', expected SecureString" >&2
    exit 1
  fi
done
echo "    OK: ${SECURE_PARAM} seeded as SecureString in both regions (values not shown)"

aws ssm put-parameter --name "${MIXED_PARAM}" --type String \
  --value "${EXPECTED_MIXED_PUBLIC_A}" --overwrite --region "${REGION_A}" >/dev/null
aws ssm put-parameter --name "${MIXED_PARAM}" --type SecureString \
  --value "${EXPECTED_MIXED_SECRET_B}" --overwrite --region "${REGION_B}" >/dev/null
MIXED_TYPE_A="$(aws ssm get-parameter --name "${MIXED_PARAM}" --region "${REGION_A}" \
  --query 'Parameter.Type' --output text)"
MIXED_TYPE_B="$(aws ssm get-parameter --name "${MIXED_PARAM}" --region "${REGION_B}" \
  --query 'Parameter.Type' --output text)"
if [ "${MIXED_TYPE_A}" != "String" ]; then
  echo "FAIL: ${MIXED_PARAM} in ${REGION_A} has Type '${MIXED_TYPE_A}', expected String" >&2
  exit 1
fi
if [ "${MIXED_TYPE_B}" != "SecureString" ]; then
  echo "FAIL: ${MIXED_PARAM} in ${REGION_B} has Type '${MIXED_TYPE_B}', expected SecureString" >&2
  exit 1
fi
echo "    OK: ${MIXED_PARAM} seeded String in ${REGION_A} / SecureString in ${REGION_B}"

aws ssm put-parameter --name "${MIXED_REV_PARAM}" --type SecureString \
  --value "${EXPECTED_MIXED_REV_SECRET_A}" --overwrite --region "${REGION_A}" >/dev/null
aws ssm put-parameter --name "${MIXED_REV_PARAM}" --type String \
  --value "${EXPECTED_MIXED_REV_PUBLIC_B}" --overwrite --region "${REGION_B}" >/dev/null
MIXED_REV_TYPE_A="$(aws ssm get-parameter --name "${MIXED_REV_PARAM}" --region "${REGION_A}" \
  --query 'Parameter.Type' --output text)"
MIXED_REV_TYPE_B="$(aws ssm get-parameter --name "${MIXED_REV_PARAM}" --region "${REGION_B}" \
  --query 'Parameter.Type' --output text)"
if [ "${MIXED_REV_TYPE_A}" != "SecureString" ]; then
  echo "FAIL: ${MIXED_REV_PARAM} in ${REGION_A} has Type '${MIXED_REV_TYPE_A}', expected SecureString" >&2
  exit 1
fi
if [ "${MIXED_REV_TYPE_B}" != "String" ]; then
  echo "FAIL: ${MIXED_REV_PARAM} in ${REGION_B} has Type '${MIXED_REV_TYPE_B}', expected String" >&2
  exit 1
fi
echo "    OK: ${MIXED_REV_PARAM} seeded SecureString in ${REGION_A} / String in ${REGION_B}"

echo "==> Phase 2: deploy BOTH stacks in ONE cdkd process (serial)"
${CLI} deploy "${STACK_A}" "${STACK_B}" "${STACK_C}" \
  --state-bucket "${STATE_BUCKET}" \
  --stack-concurrency 1 \
  --yes

echo "==> Phase 3: assert each region's echo carries ITS OWN region's value"
ACTUAL_A="$(aws ssm get-parameter --name "${ECHO_PARAM_A}" --region "${REGION_A}" \
  --query 'Parameter.Value' --output text)"
ACTUAL_B="$(aws ssm get-parameter --name "${ECHO_PARAM_B}" --region "${REGION_B}" \
  --query 'Parameter.Value' --output text)"

echo "    ${REGION_A}: ${ECHO_PARAM_A} = ${ACTUAL_A}"
echo "    ${REGION_B}: ${ECHO_PARAM_B} = ${ACTUAL_B}"

if [ "${ACTUAL_A}" != "${EXPECTED_A}" ]; then
  echo "FAIL: ${ECHO_PARAM_A} (${REGION_A}) resolved to '${ACTUAL_A}', expected '${EXPECTED_A}'" >&2
  exit 1
fi
if [ "${ACTUAL_B}" = "${EXPECTED_A}" ]; then
  echo "FAIL: ${ECHO_PARAM_B} (${REGION_B}) carries region A's value '${ACTUAL_A}' — the" >&2
  echo "      dynamic-reference cache leaked one region's value into another (issue #1933)." >&2
  exit 1
fi
if [ "${ACTUAL_B}" != "${EXPECTED_B}" ]; then
  echo "FAIL: ${ECHO_PARAM_B} (${REGION_B}) resolved to '${ACTUAL_B}', expected '${EXPECTED_B}'" >&2
  exit 1
fi
echo "    OK: each region resolved its own value"

echo "==> Phase 3a-2: the ASSEMBLED FOREIGN reference resolved in the region its ARN NAMES (issue #2134)"
ASSEMBLED_FOREIGN_VALUE="$(aws ssm get-parameter --name "${ASSEMBLED_FOREIGN_ECHO_PARAM_A}" \
  --region "${REGION_A}" --query 'Parameter.Value' --output text)"
if [ "${ASSEMBLED_FOREIGN_VALUE}" != "${EXPECTED_B}" ]; then
  echo "FAIL: ${ASSEMBLED_FOREIGN_ECHO_PARAM_A} = '${ASSEMBLED_FOREIGN_VALUE}', expected '${EXPECTED_B}'" >&2
  if [ "${ASSEMBLED_FOREIGN_VALUE}" = "${EXPECTED_A}" ]; then
    echo "      That is region A's value: the assembled reference was resolved" >&2
    echo "      against this stack's OWN endpoint instead of the region its ARN" >&2
    echo "      names -- the pre-#2134 behaviour." >&2
  fi
  exit 1
fi
echo "    OK: the assembled foreign reference resolved in ${REGION_B} (${EXPECTED_B})"

PLAIN_A_BESIDE="$(aws ssm get-parameter --name "${ECHO_PARAM_A}" \
  --region "${REGION_A}" --query 'Parameter.Value' --output text)"
if [ "${PLAIN_A_BESIDE}" != "${EXPECTED_A}" ]; then
  echo "FAIL: the plain region-A echo reads '${PLAIN_A_BESIDE}', expected '${EXPECTED_A}'" >&2
  echo "      The foreign delegation leaked to a sibling reference in the same stack." >&2
  exit 1
fi
echo "    OK: the region-LESS reference beside it still resolved locally (${EXPECTED_A})"

echo "==> Phase 3a-3: the ASSEMBLED FOREIGN *SECRET* reference resolved in region B, and is stored REDACTED"
ASSEMBLED_SECRET_LIVE="$(aws ssm get-parameter --name "${ASSEMBLED_SECRET_ECHO_PARAM}" \
  --region "${REGION_A}" --query 'Parameter.Value' --output text)"
if [ "${ASSEMBLED_SECRET_LIVE}" = "${EXPECTED_SECURE_A}" ]; then
  echo "FAIL: ${ASSEMBLED_SECRET_ECHO_PARAM} carries REGION A's SecureString value - the assembled" >&2
  echo "      reference was resolved by the stack's own region instead of the one its ARN names" >&2
  exit 1
fi
if [ "${ASSEMBLED_SECRET_LIVE}" != "${EXPECTED_SECURE_B}" ]; then
  echo "FAIL: ${ASSEMBLED_SECRET_ECHO_PARAM} carries neither region's expected value (length ${#ASSEMBLED_SECRET_LIVE})" >&2
  exit 1
fi
assert_state_redacted "${STACK_C}" "${REGION_A}" "${EXPECTED_SECURE_B}" \
  "${ASSEMBLED_FOREIGN_SECURE_ARN}"
echo "    OK: the assembled foreign SECRET resolved in ${REGION_B} and is stored as its expression"

echo "==> Phase 3b: same assertion for the SecureString arm (values never printed)"
ACTUAL_SECURE_A="$(aws ssm get-parameter --name "${SECURE_ECHO_PARAM_A}" --region "${REGION_A}" \
  --query 'Parameter.Value' --output text)"
ACTUAL_SECURE_B="$(aws ssm get-parameter --name "${SECURE_ECHO_PARAM_B}" --region "${REGION_B}" \
  --query 'Parameter.Value' --output text)"

if [ "${ACTUAL_SECURE_A}" != "${EXPECTED_SECURE_A}" ]; then
  echo "FAIL: ${SECURE_ECHO_PARAM_A} (${REGION_A}) did not resolve to its own region's SecureString value" >&2
  exit 1
fi
if [ "${ACTUAL_SECURE_B}" = "${EXPECTED_SECURE_A}" ]; then
  echo "FAIL: ${SECURE_ECHO_PARAM_B} (${REGION_B}) carries region A's SECRET — the dynamic-reference" >&2
  echo "      cache leaked one region's decrypted SecureString into another (issue #1933)." >&2
  exit 1
fi
if [ "${ACTUAL_SECURE_B}" != "${EXPECTED_SECURE_B}" ]; then
  echo "FAIL: ${SECURE_ECHO_PARAM_B} (${REGION_B}) did not resolve to its own region's SecureString value" >&2
  exit 1
fi
echo "    OK: each region resolved its own SecureString value"

echo "==> Phase 3b-2: the CACHE-HIT resource resolved the same region's secret"
ACTUAL_EMBEDDED_A="$(aws ssm get-parameter --name "${EMBEDDED_ECHO_PARAM_A}" --region "${REGION_A}" \
  --query 'Parameter.Value' --output text)"
ACTUAL_EMBEDDED_B="$(aws ssm get-parameter --name "${EMBEDDED_ECHO_PARAM_B}" --region "${REGION_B}" \
  --query 'Parameter.Value' --output text)"
if [ "${ACTUAL_EMBEDDED_A}" != "db=${EXPECTED_SECURE_A};mode=test" ]; then
  echo "FAIL: ${EMBEDDED_ECHO_PARAM_A} (${REGION_A}) did not substitute its own region's secret" >&2
  exit 1
fi
if [ "${ACTUAL_EMBEDDED_B}" != "db=${EXPECTED_SECURE_B};mode=test" ]; then
  echo "FAIL: ${EMBEDDED_ECHO_PARAM_B} (${REGION_B}) did not substitute its own region's secret" >&2
  exit 1
fi
echo "    OK: the cache-hit arm substituted the region-local secret in both stacks"

echo "==> Phase 3b-3: the MIXED-TYPE arm resolved each region's own value"
ACTUAL_MIXED_A="$(aws ssm get-parameter --name "${MIXED_ECHO_PARAM_A}" --region "${REGION_A}" \
  --query 'Parameter.Value' --output text)"
ACTUAL_MIXED_B="$(aws ssm get-parameter --name "${MIXED_ECHO_PARAM_B}" --region "${REGION_B}" \
  --query 'Parameter.Value' --output text)"
if [ "${ACTUAL_MIXED_A}" != "${EXPECTED_MIXED_PUBLIC_A}" ]; then
  echo "FAIL: ${MIXED_ECHO_PARAM_A} (${REGION_A}) resolved to '${ACTUAL_MIXED_A}', expected" >&2
  echo "      the region-local public String value '${EXPECTED_MIXED_PUBLIC_A}'" >&2
  exit 1
fi
if [ "${ACTUAL_MIXED_B}" = "${EXPECTED_MIXED_PUBLIC_A}" ]; then
  echo "FAIL: ${MIXED_ECHO_PARAM_B} (${REGION_B}) carries region A's PUBLIC String value —" >&2
  echo "      its reference was answered by the wrong region (issue #1957)." >&2
  exit 1
fi
if [ "${ACTUAL_MIXED_B}" != "${EXPECTED_MIXED_SECRET_B}" ]; then
  echo "FAIL: ${MIXED_ECHO_PARAM_B} (${REGION_B}) did not resolve to its own region's" >&2
  echo "      SecureString value" >&2
  exit 1
fi
assert_state_redacted "${STACK_B}" "${REGION_B}" "${EXPECTED_MIXED_SECRET_B}" "${MIXED_PARAM}"
assert_state_lacks "${STACK_A}" "${REGION_A}" "${EXPECTED_MIXED_SECRET_B}" \
  "${STACK_A} (${REGION_A}) state.json carries region B's SecureString value"
echo "    OK: mixed-type arm resolved per region and region B's copy is redacted"
ACTUAL_MIXED_REV_A="$(aws ssm get-parameter --name "${MIXED_REV_ECHO_PARAM_A}" --region "${REGION_A}" \
  --query 'Parameter.Value' --output text)"
ACTUAL_MIXED_REV_B="$(aws ssm get-parameter --name "${MIXED_REV_ECHO_PARAM_B}" --region "${REGION_B}" \
  --query 'Parameter.Value' --output text)"
if [ "${ACTUAL_MIXED_REV_A}" != "${EXPECTED_MIXED_REV_SECRET_A}" ]; then
  echo "FAIL: ${MIXED_REV_ECHO_PARAM_A} (${REGION_A}) did not resolve to its own region's" >&2
  echo "      SecureString value" >&2
  exit 1
fi
ACTUAL_MIXED_REV_A=""
# Guard before the message below, which prints the value: a wrong-region answer is region A's
# SecureString.
if [ "${ACTUAL_MIXED_REV_B}" = "${EXPECTED_MIXED_REV_SECRET_A}" ]; then
  echo "FAIL: ${MIXED_REV_ECHO_PARAM_B} (${REGION_B}) carries region A's SecureString value —" >&2
  echo "      its reference was answered by the wrong region." >&2
  exit 1
fi
if [ "${ACTUAL_MIXED_REV_B}" != "${EXPECTED_MIXED_REV_PUBLIC_B}" ]; then
  echo "FAIL: ${MIXED_REV_ECHO_PARAM_B} (${REGION_B}) resolved to '${ACTUAL_MIXED_REV_B}', expected" >&2
  echo "      the region-local public String value '${EXPECTED_MIXED_REV_PUBLIC_B}'" >&2
  exit 1
fi
echo "    OK: reversed mixed-type arm resolved per region"
# Do not assert A's state holds the mixed value resolved: the process-global secret verdict can
# legitimately redact it.

echo "==> Phase 3c: persisted state holds the EXPRESSION, never the plaintext"
assert_state_redacted "${STACK_A}" "${REGION_A}" "${EXPECTED_SECURE_A}"
assert_state_redacted "${STACK_B}" "${REGION_B}" "${EXPECTED_SECURE_B}"
assert_state_redacted "${STACK_A}" "${REGION_A}" "${EXPECTED_SECURE_B}"
assert_state_redacted "${STACK_B}" "${REGION_B}" "${EXPECTED_SECURE_A}"
echo "    OK: both states hold the expression and neither plaintext"

echo "==> Phase 3d: 'cdkd scrub --all' classifies each stack against ITS OWN region"
# No --region flag on purpose: scrub's ambient clients must point at region A while B's reference
# resolves in B.
MIXED_EXPRESSION="{{resolve:ssm:${MIXED_PARAM}}}"
STATE_KEY_B="cdkd/${STACK_B}/${REGION_B}/state.json"
SEEDED_STATE="$(mktemp)"
LEGACY_STATE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY_B}" "${SEEDED_STATE}"
jq --arg expr "${MIXED_EXPRESSION}" --arg plain "${EXPECTED_MIXED_SECRET_B}" \
  '.resources |= with_entries(
     if .value.properties.Value == $expr
     then .value.properties.Value = $plain
     else . end)' "${SEEDED_STATE}" > "${LEGACY_STATE}"
# This grep proves the seed landed only because phase 3b-3 asserted the plaintext absent; keep
# that earlier assertion.
if ! grep -F -q "${EXPECTED_MIXED_SECRET_B}" "${LEGACY_STATE}"; then
  echo "FAIL: could not seed legacy plaintext into ${STACK_B} state — no record held" >&2
  echo "      the mixed-type expression, so the scrub arm would pass vacuously" >&2
  rm -f "${SEEDED_STATE}" "${LEGACY_STATE}"
  exit 1
fi
aws s3 cp "${LEGACY_STATE}" "s3://${STATE_BUCKET}/${STATE_KEY_B}"
rm -f "${SEEDED_STATE}" "${LEGACY_STATE}"
SEEDED_STATE=""
LEGACY_STATE=""
echo "    seeded: ${STACK_B} state holds the mixed-type value as legacy plaintext"

AWS_REGION="${REGION_A}" ${CLI} scrub --all --state-bucket "${STATE_BUCKET}"

assert_state_redacted "${STACK_B}" "${REGION_B}" "${EXPECTED_MIXED_SECRET_B}" "${MIXED_PARAM}"
assert_state_lacks "${STACK_A}" "${REGION_A}" "${EXPECTED_MIXED_SECRET_B}" \
  "${STACK_A} (${REGION_A}) state.json carries region B's SecureString value after scrub"
assert_state_redacted "${STACK_A}" "${REGION_A}" "${EXPECTED_SECURE_A}"
assert_state_redacted "${STACK_B}" "${REGION_B}" "${EXPECTED_SECURE_B}"
# Keep `noncurrent`: StackB is still deployed, and purging its current state.json breaks phases 4
# and 5.
s3_purge_key_versions "${STATE_BUCKET}" "${STATE_KEY_B}" noncurrent || true
echo "    OK: scrub classified region B's SecureString against region B (issue #1957)"

echo "==> Phase 3e: 'cdkd scrub' handles an ASSEMBLED foreign reference instead of REFUSING it (issue #2157)"
# Both seeds are required: without `outputReads` naming region B, the arm passes even without the
# fix.
STATE_KEY_C="cdkd/${STACK_C}/${REGION_A}/state.json"
SEEDED_STATE_C="$(mktemp)"
LEGACY_STATE_C="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY_C}" "${SEEDED_STATE_C}"
jq --arg expr "${ASSEMBLED_SECURE_EXPRESSION}" --arg plain "${EXPECTED_SECURE_B}" \
   --arg stack "${STACK_B}" --arg region "${REGION_B}" \
  '.resources |= with_entries(
     if .value.properties.Value == $expr
     then .value.properties.Value = $plain
     else . end)
   | .outputReads = [{sourceStack: $stack, sourceRegion: $region, outputName: "SeededForeignEvidence"}]' \
  "${SEEDED_STATE_C}" > "${LEGACY_STATE_C}"
# Finding the plaintext proves the seed landed only because phase 3a-3 asserted it absent from
# this record.
if ! grep -F -q "${EXPECTED_SECURE_B}" "${LEGACY_STATE_C}"; then
  echo "FAIL: could not seed the legacy plaintext into ${STACK_C} state - no record held" >&2
  echo "      the assembled expression, so the scrub arm would pass vacuously" >&2
  rm -f "${SEEDED_STATE_C}" "${LEGACY_STATE_C}"
  exit 1
fi
SEEDED_EVIDENCE="$(jq -r '[.outputReads[]?.sourceRegion] | join(",")' "${LEGACY_STATE_C}")"
if [ "${SEEDED_EVIDENCE}" != "${REGION_B}" ]; then
  echo "FAIL: seeded outputReads records region(s) '${SEEDED_EVIDENCE}', expected '${REGION_B}' -" >&2
  echo "      with no FOREIGN producer region on record the pre-#2157 guard never armed," >&2
  echo "      so this arm would pass under the reverted code too" >&2
  rm -f "${SEEDED_STATE_C}" "${LEGACY_STATE_C}"
  exit 1
fi
aws s3 cp "${LEGACY_STATE_C}" "s3://${STATE_BUCKET}/${STATE_KEY_C}"
rm -f "${SEEDED_STATE_C}" "${LEGACY_STATE_C}"
SEEDED_STATE_C=""
LEGACY_STATE_C=""
echo "    seeded: ${STACK_C} state holds the assembled reference's value as legacy plaintext, with ${REGION_B} on record"

SCRUB_C_LOG="$(mktemp)"
SCRUB_C_RC=0
AWS_REGION="${REGION_A}" ${CLI} scrub "${STACK_C}" \
  --state-bucket "${STATE_BUCKET}" >"${SCRUB_C_LOG}" 2>&1 || SCRUB_C_RC=$?
# Check both regions' values: a wrong-region resolve would put region A's secret in the log dumped
# on failure.
for secret_needle in "${EXPECTED_SECURE_B}" "${EXPECTED_SECURE_A}"; do
  if grep -F -q "${secret_needle}" "${SCRUB_C_LOG}"; then
    rm -f "${SCRUB_C_LOG}"
    SCRUB_C_LOG=""
    echo "FAIL: the scrub output carries a SecureString plaintext" >&2
    exit 1
  fi
done
if [ "${SCRUB_C_RC}" -ne 0 ]; then
  sed 's/^/    /' "${SCRUB_C_LOG}" >&2 || true
  rm -f "${SCRUB_C_LOG}"
  echo "FAIL: 'cdkd scrub ${STACK_C}' exited ${SCRUB_C_RC}, expected 0 - the assembled reference was" >&2
  echo "      REFUSED rather than deferred to the resolver (issue #2157 regressed)" >&2
  exit 1
fi
if ! grep -qF "Scrubbed 1 resource record(s) in ${STACK_C}" "${SCRUB_C_LOG}"; then
  sed 's/^/    /' "${SCRUB_C_LOG}" >&2 || true
  rm -f "${SCRUB_C_LOG}"
  echo "FAIL: scrub did not report rewriting exactly one record in ${STACK_C} - the assembled" >&2
  echo "      reference resolved to something that did not match the seeded plaintext, which" >&2
  echo "      means it was answered by the WRONG region" >&2
  exit 1
fi
rm -f "${SCRUB_C_LOG}"
SCRUB_C_LOG=""
assert_state_redacted "${STACK_C}" "${REGION_A}" "${EXPECTED_SECURE_B}" \
  "${ASSEMBLED_FOREIGN_SECURE_ARN}"
# Keep `noncurrent`: STACK_C is still deployed and phase 4 destroys from its current state.json.
s3_purge_key_versions "${STATE_BUCKET}" "${STATE_KEY_C}" noncurrent || true
echo "    OK: the assembled foreign reference was scrubbed, not refused (issue #2157)"

echo "==> Phase 3f: 'cdkd diff' over BOTH stacks reads region B's own copy of a name region A pinned as a SecureString (issue #4105)"
# The arm depends on `cdkd diff` walking stacks in assembly order (A, then B).
assert_state_redacted "${STACK_A}" "${REGION_A}" "${EXPECTED_MIXED_REV_SECRET_A}" "${MIXED_REV_PARAM}"
B_REV_STATE="$(${CLI} state show "${STACK_B}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION_B}" --json)"
if ! printf '%s' "${B_REV_STATE}" | grep -F -q "${EXPECTED_MIXED_REV_PUBLIC_B}"; then
  echo "FAIL: ${STACK_B} (${REGION_B}) state.json does not hold ${MIXED_REV_PARAM}'s public" >&2
  echo "      value resolved, so the phase-3f comparison has no baseline to measure" >&2
  exit 1
fi
if printf '%s' "${B_REV_STATE}" | grep -F -q "{{resolve:ssm:${MIXED_REV_PARAM}}}"; then
  echo "FAIL: ${STACK_B} (${REGION_B}) persisted ${MIXED_REV_PARAM}'s public String as" >&2
  echo "      the unresolved expression (issue #1901's class)" >&2
  exit 1
fi

REV_DIFF_ERR="$(mktemp)"
set +e
REV_DIFF_JSON="$(${CLI} diff "${STACK_A}" "${STACK_B}" --json \
  --state-bucket "${STATE_BUCKET}" 2>"${REV_DIFF_ERR}")"
REV_DIFF_RC=$?
set -e
for secret in "${EXPECTED_MIXED_REV_SECRET_A}" "${EXPECTED_MIXED_SECRET_B}" \
  "${EXPECTED_SECURE_A}" "${EXPECTED_SECURE_B}"; do
  if printf '%s' "${REV_DIFF_JSON}" | grep -F -q "${secret}" \
    || grep -F -q "${secret}" "${REV_DIFF_ERR}"; then
    echo "FAIL: 'cdkd diff --json' (rc ${REV_DIFF_RC}) printed a SecureString plaintext" >&2
    exit 1
  fi
done
REV_DIFF_ORDER="$(printf '%s' "${REV_DIFF_JSON}" | jq -r '[.[].stack] | join(",")' 2>/dev/null || true)"
if [ "${REV_DIFF_ORDER}" != "${STACK_A},${STACK_B}" ]; then
  echo "FAIL: 'cdkd diff --json' (rc ${REV_DIFF_RC}) did not emit ${STACK_A} then ${STACK_B}" >&2
  echo "      (got '${REV_DIFF_ORDER}'), so the order phase 3f depends on is unproven:" >&2
  printf '%s\n' "${REV_DIFF_JSON}" >&2
  cat "${REV_DIFF_ERR}" >&2
  exit 1
fi
REV_DIFF_ROWS="$(printf '%s' "${REV_DIFF_JSON}" | jq -r \
  '[.[] | .stack as $s | .changes[] | select(.logicalId == "MixedTypeReversedEchoParameter")
   | "\($s): \(.changeType)"] | join("; ")')"
if [ -n "${REV_DIFF_ROWS}" ]; then
  echo "FAIL: 'cdkd diff' reports a change on the unchanged reversed mixed-type echo:" >&2
  echo "      ${REV_DIFF_ROWS}" >&2
  echo "      Region A's SecureString verdict made region B skip its own lookup (issue #4105)." >&2
  printf '%s\n' "${REV_DIFF_JSON}" >&2
  cat "${REV_DIFF_ERR}" >&2
  exit 1
fi
# `diffTreeToJson` drops NO_CHANGE rows, so also require that the echo is not in a refusal or
# unreadable list.
REV_DIFF_PARKED="$(printf '%s' "${REV_DIFF_JSON}" | jq -r \
  '[.[] | .stack as $s | (.blocking, .unreadable, .unreadableContainers) | tostring
   | select(contains("MixedTypeReversedEchoParameter")) | $s] | unique | join(",")')"
if [ -n "${REV_DIFF_PARKED}" ]; then
  echo "FAIL: 'cdkd diff' did not compare the reversed mixed-type echo in ${REV_DIFF_PARKED}:" >&2
  echo "      it was reported blocking or unreadable, so the missing change row proves nothing" >&2
  printf '%s\n' "${REV_DIFF_JSON}" >&2
  cat "${REV_DIFF_ERR}" >&2
  exit 1
fi
rm -f "${REV_DIFF_ERR}"
REV_DIFF_ERR=""
echo "    OK: each region's diff answered the reversed mixed-type name from its own region"

run_unresolved_scrub() {
  SCRUB_UNRESOLVED_RC=0
  AWS_REGION="${REGION_A}" ${CLI} scrub "${STACK_C}" \
    --state-bucket "${STATE_BUCKET}" --dry-run --fail >"$1" 2>&1 || SCRUB_UNRESOLVED_RC=$?
}
# Run this before anything prints the log: a scrub log may carry a SecureString plaintext from
# either region.
assert_log_has_no_plaintext() {
  local log="$1" label="$2"
  for secret_needle in "${EXPECTED_SECURE_B}" "${EXPECTED_SECURE_A}"; do
    if grep -F -q "${secret_needle}" "${log}"; then
      echo "FAIL: ${label}: the scrub output carries a SecureString plaintext" >&2
      return 1
    fi
  done
}
assert_unresolved_finding() {
  local log="$1" label="$2"
  assert_log_has_no_plaintext "${log}" "${label}"
  if [ "${SCRUB_UNRESOLVED_RC}" -ne 1 ] || ! grep -qF "ABANDONED" "${log}" \
    || grep -qF "No plaintext secrets found" "${log}"; then
    sed 's/^/    /' "${log}" >&2 || true
    echo "FAIL: ${label}: 'cdkd scrub ${STACK_C} --dry-run --fail' exited ${SCRUB_UNRESOLVED_RC}," >&2
    echo "      expected 1 with an ABANDONED finding and no 'No plaintext secrets found' line -" >&2
    echo "      a reference nothing resolved was reported clean (issue #2166)" >&2
    return 1
  fi
}

echo "==> Phase 3g: an Fn::Sub placeholder KEPT inside the reference is a finding, not clean (issue #2166)"
SCRUB_G_LOG="$(mktemp)"
CDKD_IT_DYNREF_KEPT_PLACEHOLDER=1 run_unresolved_scrub "${SCRUB_G_LOG}"
assert_log_has_no_plaintext "${SCRUB_G_LOG}" "phase 3g"
if ! grep -qF "keeping placeholder" "${SCRUB_G_LOG}"; then
  sed 's/^/    /' "${SCRUB_G_LOG}" >&2 || true
  echo "FAIL: phase 3g: no 'keeping placeholder' warning, so the kept-placeholder template" >&2
  echo "      was not what scrub synthesized and the phase would measure nothing" >&2
  exit 1
fi
assert_unresolved_finding "${SCRUB_G_LOG}" "phase 3g"
rm -f "${SCRUB_G_LOG}"
SCRUB_G_LOG=""
echo "    OK: the kept placeholder was reported as a finding and --fail exited 1"

echo "==> Phase 3h: a deferred reference whose lookup FAILS is a finding, not clean (issue #2166)"
aws ssm delete-parameter --name "${SECURE_PARAM}" --region "${REGION_B}" >/dev/null
SCRUB_H_LOG="$(mktemp)"
run_unresolved_scrub "${SCRUB_H_LOG}"
aws ssm put-parameter --name "${SECURE_PARAM}" --type SecureString \
  --value "${EXPECTED_SECURE_B}" --overwrite --region "${REGION_B}" >/dev/null
assert_unresolved_finding "${SCRUB_H_LOG}" "phase 3h"
rm -f "${SCRUB_H_LOG}"
SCRUB_H_LOG=""
echo "    OK: the failed foreign lookup was reported as a finding and --fail exited 1"

echo "==> Phase 4: destroy both stacks"
${CLI} destroy "${STACK_A}" "${STACK_B}" "${STACK_C}" \
  --state-bucket "${STATE_BUCKET}" --force

echo "==> Phase 5: assert no leftovers"
assert_gone "${ECHO_PARAM_A} still exists in ${REGION_A} after destroy" \
  aws ssm get-parameter --name "${ECHO_PARAM_A}" --region "${REGION_A}"
assert_gone "${ECHO_PARAM_B} still exists in ${REGION_B} after destroy" \
  aws ssm get-parameter --name "${ECHO_PARAM_B}" --region "${REGION_B}"
assert_gone "${SECURE_ECHO_PARAM_A} still exists in ${REGION_A} after destroy" \
  aws ssm get-parameter --name "${SECURE_ECHO_PARAM_A}" --region "${REGION_A}"
assert_gone "${SECURE_ECHO_PARAM_B} still exists in ${REGION_B} after destroy" \
  aws ssm get-parameter --name "${SECURE_ECHO_PARAM_B}" --region "${REGION_B}"
assert_gone "${EMBEDDED_ECHO_PARAM_A} still exists in ${REGION_A} after destroy" \
  aws ssm get-parameter --name "${EMBEDDED_ECHO_PARAM_A}" --region "${REGION_A}"
assert_gone "${EMBEDDED_ECHO_PARAM_B} still exists in ${REGION_B} after destroy" \
  aws ssm get-parameter --name "${EMBEDDED_ECHO_PARAM_B}" --region "${REGION_B}"
assert_gone "${MIXED_ECHO_PARAM_A} still exists in ${REGION_A} after destroy" \
  aws ssm get-parameter --name "${MIXED_ECHO_PARAM_A}" --region "${REGION_A}"
assert_gone "${MIXED_ECHO_PARAM_B} still exists in ${REGION_B} after destroy" \
  aws ssm get-parameter --name "${MIXED_ECHO_PARAM_B}" --region "${REGION_B}"
assert_gone "${MIXED_REV_ECHO_PARAM_A} still exists in ${REGION_A} after destroy" \
  aws ssm get-parameter --name "${MIXED_REV_ECHO_PARAM_A}" --region "${REGION_A}"
assert_gone "${MIXED_REV_ECHO_PARAM_B} still exists in ${REGION_B} after destroy" \
  aws ssm get-parameter --name "${MIXED_REV_ECHO_PARAM_B}" --region "${REGION_B}"
assert_gone "state.json for ${STACK_A} still present after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK_A}/${REGION_A}/state.json"
assert_gone "state.json for ${STACK_B} still present after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK_B}/${REGION_B}/state.json"
assert_gone "${ASSEMBLED_SECRET_ECHO_PARAM} still exists in ${REGION_A} after destroy" \
  aws ssm get-parameter --name "${ASSEMBLED_SECRET_ECHO_PARAM}" --region "${REGION_A}"
assert_gone "state.json for ${STACK_C} still present after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK_C}/${REGION_A}/state.json"

echo "==> Phase 6: delete the seeded source parameters"
aws ssm delete-parameter --name "${SOURCE_PARAM}" --region "${REGION_A}" >/dev/null
aws ssm delete-parameter --name "${SOURCE_PARAM}" --region "${REGION_B}" >/dev/null
aws ssm delete-parameter --name "${SECURE_PARAM}" --region "${REGION_A}" >/dev/null
aws ssm delete-parameter --name "${SECURE_PARAM}" --region "${REGION_B}" >/dev/null
aws ssm delete-parameter --name "${MIXED_PARAM}" --region "${REGION_A}" >/dev/null
aws ssm delete-parameter --name "${MIXED_PARAM}" --region "${REGION_B}" >/dev/null
aws ssm delete-parameter --name "${MIXED_REV_PARAM}" --region "${REGION_A}" >/dev/null
aws ssm delete-parameter --name "${MIXED_REV_PARAM}" --region "${REGION_B}" >/dev/null
assert_gone "source parameter still exists in ${REGION_A}" \
  aws ssm get-parameter --name "${SOURCE_PARAM}" --region "${REGION_A}"
assert_gone "source parameter still exists in ${REGION_B}" \
  aws ssm get-parameter --name "${SOURCE_PARAM}" --region "${REGION_B}"
assert_gone "SecureString source parameter still exists in ${REGION_A}" \
  aws ssm get-parameter --name "${SECURE_PARAM}" --region "${REGION_A}"
assert_gone "SecureString source parameter still exists in ${REGION_B}" \
  aws ssm get-parameter --name "${SECURE_PARAM}" --region "${REGION_B}"
assert_gone "mixed-type source parameter still exists in ${REGION_A}" \
  aws ssm get-parameter --name "${MIXED_PARAM}" --region "${REGION_A}"
assert_gone "mixed-type source parameter still exists in ${REGION_B}" \
  aws ssm get-parameter --name "${MIXED_PARAM}" --region "${REGION_B}"
assert_gone "reversed mixed-type source parameter still exists in ${REGION_A}" \
  aws ssm get-parameter --name "${MIXED_REV_PARAM}" --region "${REGION_A}"
assert_gone "reversed mixed-type source parameter still exists in ${REGION_B}" \
  aws ssm get-parameter --name "${MIXED_REV_PARAM}" --region "${REGION_B}"

# The trap running `cleanup` is disarmed below, so the success path must sweep versions itself.
trap - EXIT INT TERM
for region in "${REGION_A}" "${REGION_B}"; do
  # STACK_C exists only in region A; sweeping it in B would assert zero over a key space that
  # never existed.
  stacks="${STACK_A} ${STACK_B}"
  if [ "${region}" = "${REGION_A}" ]; then
    stacks="${stacks} ${STACK_C}"
  fi
  for stack in ${stacks}; do
    prefix="$(s3_stack_prefix "${stack}" "${region}")"
    s3_purge_prefix_versions "${STATE_BUCKET}" "${prefix}" all || true
    s3_assert_versions_swept "${STATE_BUCKET}" "${prefix}" "dynamic-ref-cross-region ${stack} (${region}) state teardown"
  done
done

echo "PASS: dynamic-ref-cross-region"
