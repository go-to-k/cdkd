#!/usr/bin/env bash
# NoEcho values are generated per run and must never be printed.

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
. ../state-schema-version.sh

STACK="CdkdNoechoParameterMaskingExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# The exports index is shared with other stacks: only read it here, and purge only its noncurrent
# versions.
INDEX_KEY="cdkd/_index/${REGION}/exports.json"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
CONSUMER_NAME="cdkd-test-noecho-consumer-${ACCOUNT_ID}"
STRING_CONSUMER_NAME="cdkd-test-noecho-string-${ACCOUNT_ID}"
REJECT_NAME="cdkd-test-noecho-reject-${ACCOUNT_ID}"
RENAME_TOPIC_PREFIX="arn:aws:sns:${REGION}:${ACCOUNT_ID}:cdkd-test-noecho-rename-${ACCOUNT_ID}"

# TOKEN must never be a valid SSM `Tier` value, so NoEchoReject's create is always rejected.
TOKEN="cdkd-noecho-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
if [ "${#TOKEN}" -lt 20 ]; then
  echo "FAIL: premise: could not generate the NoEcho value (got ${#TOKEN} characters)" >&2
  exit 1
fi
export CDKD_TEST_NOECHO_TOKEN="${TOKEN}"
STRING_TOKEN="CdkdNoEchoString$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
if [ "${#STRING_TOKEN}" -lt 20 ]; then
  echo "FAIL: premise: could not generate the string-form NoEcho value (got ${#STRING_TOKEN} characters)" >&2
  exit 1
fi
export CDKD_TEST_NOECHO_STRING_TOKEN="${STRING_TOKEN}"
ALIAS_TOKEN="CdkdNoEchoAlias$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
if [ "${#ALIAS_TOKEN}" -lt 20 ]; then
  echo "FAIL: premise: could not generate the NoEcho alias value (got ${#ALIAS_TOKEN} characters)" >&2
  exit 1
fi
export CDKD_TEST_NOECHO_ALIAS_TOKEN="${ALIAS_TOKEN}"
# The two split pieces must be distinct and long enough for the substring mask.
SPLIT_A="CdkdSplitA$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
SPLIT_B="CdkdSplitB$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
if [ "${#SPLIT_A}" -lt 20 ] || [ "${#SPLIT_B}" -lt 20 ]; then
  echo "FAIL: premise: could not generate the NoEcho split pieces" >&2
  exit 1
fi
export CDKD_TEST_NOECHO_SPLIT_TOKEN="${SPLIT_A},${SPLIT_B}"
# go-to-k/cdkd#9408: `Fn::Split ""` cuts it into characters; each is a needle a log line could print.
CHAR_TOKEN="qzx7"
export CDKD_TEST_NOECHO_CHAR_TOKEN="${CHAR_TOKEN}"
CHAR_CHILD_NAME="cdkd-test-noecho-charchild-${ACCOUNT_ID}"
CHAR_GRAND_NAME="cdkd-test-noecho-chargrand-${ACCOUNT_ID}"
CHAR_GRAND_CUT_NAME="cdkd-test-noecho-chargrandcut-${ACCOUNT_ID}"
# go-to-k/cdkd#9462: the short NoEcho value embedded in a string handed to SplitChild, then on.
EMBED_CHILD_NAME="cdkd-test-noecho-embedchild-${ACCOUNT_ID}"
GRAND_EMBED_NAME="cdkd-test-noecho-grandembed-${ACCOUNT_ID}"
CHAR_GATED_NAME="cdkd-test-noecho-chargated-${ACCOUNT_ID}"
# A lookup keyed by a NoEcho value, and a Cidr count cut from one by `-`.
LOOKUP_KEY="lookupkey17"
export CDKD_TEST_NOECHO_LOOKUP_KEY="${LOOKUP_KEY}"
COUNT_TOKEN="07-23"
export CDKD_TEST_NOECHO_COUNT_TOKEN="${COUNT_TOKEN}"
LOOKUP_NAME="cdkd-test-noecho-lookup-${ACCOUNT_ID}"
# Three characters on purpose: under the 4-character containment floor, so only the positional
# refusal catches it.
SHORT_TOKEN="q$(od -An -N1 -tx1 /dev/urandom | tr -d ' \n')"
if [ "${#SHORT_TOKEN}" -ne 3 ]; then
  echo "FAIL: premise: could not generate the 3-character NoEcho value (got ${#SHORT_TOKEN} characters)" >&2
  exit 1
fi
export CDKD_TEST_NOECHO_SHORT_TOKEN="${SHORT_TOKEN}"
SPLIT_NAME="cdkd-test-noecho-split-${ACCOUNT_ID}"
# The nested child's state prefix is a sibling of the parent's, so it must be swept separately.
SPLIT_CHILD_NAME="cdkd-test-noecho-splitchild-${ACCOUNT_ID}"
CHILD_STACK="${STACK}~SplitChild"
CHILD_STATE_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
CHILD_PREFIX="$(s3_stack_prefix "${CHILD_STACK}" "${REGION}")"
GRAND_STACK="${CHILD_STACK}~CharGrandchild"
GRAND_STATE_KEY="cdkd/${GRAND_STACK}/${REGION}/state.json"
GRAND_PREFIX="$(s3_stack_prefix "${GRAND_STACK}" "${REGION}")"
# The 28-character final-snapshot base must end inside the value's random part, or a whole-value
# needle still matches it.
SNAP_GROUP_ID="rg-${TOKEN}"
SNAP_STEM="${SNAP_GROUP_ID:0:28}"
if [ "${#SNAP_GROUP_ID}" -le 28 ] || [ "${#SNAP_GROUP_ID}" -gt 40 ] || [ "${#TOKEN}" -lt 28 ]; then
  echo "FAIL: premise: NoEchoSnapshotGroup's id is ${#SNAP_GROUP_ID} characters; the snapshot arm needs 29 to 40, cut inside the value" >&2
  exit 1
fi
RENAME_OLD_ARN="${RENAME_TOPIC_PREFIX}-a"
WITNESS_NAME="cdkd-test-noecho-witness-${ACCOUNT_ID}-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
if [ "${#WITNESS_NAME}" -lt 40 ]; then
  echo "FAIL: premise: could not generate NoEchoWitnessTopic's name" >&2
  exit 1
fi
export CDKD_TEST_NOECHO_WITNESS_NAME="${WITNESS_NAME}"
WITNESS_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:${WITNESS_NAME}"
VA_STACK="CdkdNoechoValueArmExample"
VA_STATE_KEY="cdkd/${VA_STACK}/${REGION}/state.json"
VA_PREFIX="$(s3_stack_prefix "${VA_STACK}" "${REGION}")"
VA_CDKD_VERSION="0.297.0"
VA_TMPDIR=""
VA_NAME="CdkdNoEchoValueArm$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
if [ "${#VA_NAME}" -lt 30 ]; then
  echo "FAIL: premise: could not generate the value-arm topic name" >&2
  exit 1
fi
export CDKD_TEST_NOECHO_VALUE_ARM_NAME="${VA_NAME}"
VA_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:${VA_NAME}"
VA_READER="/cdkd-test/noecho-value-arm/$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
export CDKD_TEST_NOECHO_VALUE_ARM_READER="${VA_READER}"
RENAME_NEW_ARN="${RENAME_TOPIC_PREFIX}-${TOKEN}"
# Mixed-case values, so a lower-cased spelling differs.
CV_STACK="CdkdNoechoChangedValueArm"
CV_STATE_KEY="cdkd/${CV_STACK}/${REGION}/state.json"
CV_PREFIX="$(s3_stack_prefix "${CV_STACK}" "${REGION}")"
CV_TOKEN_A="CdkdCvA$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
CV_TOKEN_B="CdkdCvB$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
CV_TOKEN_C="CdkdCvC$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
if [ "${#CV_TOKEN_A}" -lt 20 ] || [ "${#CV_TOKEN_B}" -lt 20 ] || [ "${#CV_TOKEN_C}" -lt 20 ]; then
  echo "FAIL: premise: could not generate the changed-value arm's values" >&2
  exit 1
fi
CV_PADDING="-padding-past-the-iam-name-limit-0123456789"
CV_ROLES=()

LOCAL_DIST="${PWD}/../../../dist/cli.js"
# The bundler inlines the current schema version but keeps the readable list as an array, whose
# LAST entry is current.
LOCAL_SCHEMA_VERSION="$(cat ../../../dist/*.js 2>/dev/null | awk '
  !inside && !done && /STATE_SCHEMA_VERSIONS_READABLE = \[/ {
    inside = 1
    sub(/.*STATE_SCHEMA_VERSIONS_READABLE = \[/, "")
  }
  inside {
    line = $0
    closes = (line ~ /\]/)
    sub(/\].*/, "", line)
    n = split(line, parts, ",")
    for (i = 1; i <= n; i++) {
      gsub(/[^0-9]/, "", parts[i])
      if (parts[i] != "") last = parts[i]
    }
    if (closes) { inside = 0; done = 1 }
  }
  END { if (done) print last }
')"
case "${LOCAL_SCHEMA_VERSION}" in
  '' | *[!0-9]*)
    echo "FAIL: could not read the readable schema versions from the built dist/ (is it built?)" >&2
    exit 1
    ;;
esac

SCRATCH_FILES=()

# Never echo output that carries a secret value: these failure paths fire exactly when masking has
# regressed.
diag_output() { # diag_output <text>
  if [[ "$1" == *"${CV_TOKEN_A}"* ]] || [[ "$1" == *"${CV_TOKEN_B}"* ]] || [[ "$1" == *"${CV_TOKEN_C}"* ]] \
    || [[ "$1" == *"${TOKEN}"* ]] || [[ "$1" == *"${STRING_TOKEN}"* ]] || [[ -n "${VA_NAME:-}" && "$1" == *"${VA_NAME}"* ]] || [[ "$1" == *"${SNAP_STEM}"* ]] || [[ "$1" == *"${SPLIT_A}"* ]] || [[ "$1" == *"${SPLIT_B}"* ]] \
    || [[ -n "${TOKEN_4R:-}" && "$1" == *"${TOKEN_4R}"* ]] || [[ "$1" == *"${ALIAS_TOKEN}"* ]] || [[ -n "${ALIAS_ENCODING:-}" && "$1" == *"${ALIAS_ENCODING}"* ]]; then
    echo "    (output withheld: it carries a NoEcho value, split piece or encoding)" >&2
  else
    printf '%s\n' "$1" | tail -40 >&2
  fi
}

# awk index(), not a regex: base64 `+` `/` `=` must be matched literally.
mask_literals() { # mask_literals <text> <needle>...
  local text="$1"
  shift
  local needle
  for needle in "$@"; do
    text=$(awk -v n="${needle}" '{ while (n != "" && (i = index($0, n)) > 0) $0 = substr($0, 1, i - 1) "***" substr($0, i + length(n)); print }' <<< "${text}")
  done
  printf '%s' "${text}"
}

# gone_probe's error line echoes the probe command and AWS's text, so run it in a subshell and
# print that line masked.
masked_gone_probe() { # usage: masked_gone_probe aws <service> <read-verb> [args...]
  local err rc
  err=$( { gone_probe "$@"; } 2>&1 >/dev/null ) && rc=0 || rc=$?
  if [ -n "${err}" ]; then
    mask_literals "${err}" "${TOKEN}" "${SNAP_STEM}" "${TOKEN_RN:-}" "${TOKEN_4R:-}" >&2
    echo >&2
    exit 1
  fi
  return "${rc}"
}
masked_assert_gone() { # usage: masked_assert_gone "<leak description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  if ! masked_gone_probe "$@"; then
    echo "FAIL: ${desc}" >&2
    exit 1
  fi
}

assert_no_split_piece() { # assert_no_split_piece <label> <text>
  if [[ "$2" == *"${SPLIT_A}"* ]] || [[ "$2" == *"${SPLIT_B}"* ]]; then
    echo "FAIL: $1 carries a split piece of the NoEcho value in plaintext (issue #4049)" >&2
    exit 1
  fi
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Restore state before state destroy: Phase 1c's planted alias must not reach its export
  # cleanup.
  if [ -n "${P1C_ORIGINAL:-}" ] && [ -s "${P1C_ORIGINAL}" ]; then
    aws s3 cp "${P1C_ORIGINAL}" "s3://${STATE_BUCKET:-}/${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ "${#SCRATCH_FILES[@]}" -gt 0 ]; then
    rm -f "${SCRATCH_FILES[@]}" || true
  fi
  destroy_rc=0
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  aws ssm delete-parameters --names "${CONSUMER_NAME}" "${STRING_CONSUMER_NAME}" "${REJECT_NAME}" "${SPLIT_NAME}" "${SPLIT_CHILD_NAME}" "${CHAR_CHILD_NAME}" "${CHAR_GRAND_NAME}" "${CHAR_GRAND_CUT_NAME}" "${CHAR_GATED_NAME}" "${LOOKUP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  # DeleteParameters takes at most 10 names.
  aws ssm delete-parameters --names "${EMBED_CHILD_NAME}" "${GRAND_EMBED_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  failing_queue_url=$(aws sqs get-queue-url --queue-name "cdkd-test-noecho-failing-${ACCOUNT_ID:-}" \
    --region "${REGION}" --query QueueUrl --output text 2>/dev/null)
  if [ -n "${failing_queue_url}" ]; then
    aws sqs delete-queue --queue-url "${failing_queue_url}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  aws sns delete-topic --topic-arn "${RENAME_OLD_ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  aws sns delete-topic --topic-arn "${WITNESS_ARN:-}" --region "${REGION}" >/dev/null 2>&1 || true
  va_destroy_rc=1
  if [ -f "${LOCAL_DIST}" ] && [ -n "${VA_STACK:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${VA_STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    va_destroy_rc=$?
  fi
  aws sns delete-topic --topic-arn "${VA_ARN:-}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${VA_READER:-}" ]; then
    aws ssm delete-parameter --name "${VA_READER}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${VA_TMPDIR:-}" ] && [ -d "${VA_TMPDIR}" ]; then
    rm -rf "${VA_TMPDIR}" || true
  fi
  # Delete only this run's roles, never another run's or stack's.
  cv_destroy_rc=1
  if [ -f "${LOCAL_DIST}" ] && [ -n "${CV_STACK:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${CV_STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    cv_destroy_rc=$?
  fi
  for cv_role in ${CV_ROLES[@]+"${CV_ROLES[@]}"} $(aws iam list-roles \
    --query "Roles[?contains(RoleName, '${CV_TOKEN_A:-unset-cv-token}') || contains(RoleName, '${CV_TOKEN_B:-unset-cv-token}') || contains(RoleName, '${CV_TOKEN_C:-unset-cv-token}')].RoleName" \
    --output text 2>/dev/null); do
    [ "${cv_role}" = "None" ] && continue
    aws iam delete-role --role-name "${cv_role}" >/dev/null 2>&1 || true
  done
  aws sns delete-topic --topic-arn "${RENAME_NEW_ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${RN_NEW_ARN:-}" ]; then
    aws sns delete-topic --topic-arn "${RN_NEW_ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${R4_NEW_ARN:-}" ]; then
    aws sns delete-topic --topic-arn "${R4_NEW_ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  # A creating/modifying group or creating snapshot refuses delete, so wait and retry (bounded) to
  # avoid orphans.
  for _ in $(seq 1 90); do
    aws elasticache delete-replication-group --replication-group-id "${SNAP_GROUP_ID}" \
      --region "${REGION}" >/dev/null 2>&1 && break
    rg_probe=$(aws elasticache describe-replication-groups --replication-group-id "${SNAP_GROUP_ID}" \
      --region "${REGION}" --query 'ReplicationGroups[0].Status' --output text 2>&1)
    case "${rg_probe}" in
      *ReplicationGroupNotFound* | deleting) break ;;
    esac
    sleep 10
  done
  for _ in $(seq 1 90); do
    creating=$(aws elasticache describe-snapshots --region "${REGION}" \
      --query "length(Snapshots[?starts_with(SnapshotName, '${SNAP_STEM}-final-') && SnapshotStatus=='creating'])" \
      --output text 2>/dev/null)
    [ "${creating:-0}" = "0" ] && break
    sleep 10
  done
  for snap in $(aws elasticache describe-snapshots --region "${REGION}" \
    --query "Snapshots[?starts_with(SnapshotName, '${SNAP_STEM}-final-')].SnapshotName" \
    --output text 2>/dev/null); do
    [ "${snap}" = "None" ] && continue
    aws elasticache delete-snapshot --snapshot-name "${snap}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CHILD_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX:-}" noncurrent || true
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${GRAND_STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${GRAND_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${GRAND_PREFIX:-}" noncurrent || true
    if [ "${va_destroy_rc:-1}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${VA_STATE_KEY:-}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${VA_STACK:-}/${REGION}/lock.json" >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${VA_PREFIX:-}" noncurrent || true
    if [ "${cv_destroy_rc:-1}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${CV_STATE_KEY:-}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CV_STACK:-}/${REGION}/lock.json" >/dev/null 2>&1 || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${CV_PREFIX:-}" noncurrent || true
    # Noncurrent only: failure traps run this too, and a live state.json may be the only record of
    # standing resources.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
    s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY:-}" noncurrent || true
  fi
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup
# The events scan must see only this run's objects: an earlier run's rejection event would satisfy
# its floors.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}deployments/" all || true
if [ "$(s3_count_versions "${STATE_BUCKET}" "${STATE_PREFIX}deployments/")" != "0" ]; then
  echo "FAIL: premise: ${STATE_PREFIX}deployments/ still holds object versions after the pre-run purge -- the events scan could read an earlier run" >&2
  exit 1
fi

cv_rewrite_pre_v11() { # usage: cv_rewrite_pre_v11 <token>: the record as a pre-v11 binary stored it
  local state new leaf="$1${CV_PADDING}"
  state=$(mktemp)
  new=$(mktemp)
  SCRATCH_FILES+=("${state}" "${new}")
  aws s3 cp "s3://${STATE_BUCKET}/${CV_STATE_KEY}" "${state}" --region "${REGION}" --quiet
  jq --arg leaf "${leaf}" '
    .resources.NoEchoChangedRole.properties.RoleName = $leaf
    | del(.resources.NoEchoChangedRole.noEchoLeaves, .resources.NoEchoChangedRole.noEchoExactEchoLeaves,
        .resources.NoEchoChangedRole.maskedPropertyFingerprints,
        .resources.NoEchoChangedRole.maskedPropertyInputFingerprints)
    | if (.resources.NoEchoChangedRole.observedProperties.RoleName? // null) == "***"
      then .resources.NoEchoChangedRole.observedProperties.RoleName = $leaf else . end' \
    "${state}" > "${new}"
  aws s3 cp "${new}" "s3://${STATE_BUCKET}/${CV_STATE_KEY}" --region "${REGION}" --quiet
  aws s3 cp "s3://${STATE_BUCKET}/${CV_STATE_KEY}" "${state}" --region "${REGION}" --quiet
  if [ "$(jq -r '.resources.NoEchoChangedRole.properties.RoleName' "${state}")" != "${leaf}" ] \
    || [ "$(jq -c '.resources.NoEchoChangedRole.noEchoLeaves // "<absent>"' "${state}")" != '"<absent>"' ]; then
    echo "FAIL: premise: state.json does not hold NoEchoChangedRole as a pre-v11 plaintext record" >&2
    exit 1
  fi
}
cv_physical_id() {
  aws s3 cp "s3://${STATE_BUCKET}/${CV_STATE_KEY}" - --region "${REGION}" \
    | jq -r '.resources.NoEchoChangedRole.physicalId // empty'
}
cv_expect_masked() { # usage: cv_expect_masked <label> <text> <old token> <old role id>
  if [[ "$2" == *"$3"* ]] || [[ "$2" == *"$4"* ]]; then
    echo "FAIL: $1 prints NoEchoChangedRole's name taken from a NoEcho value since changed, in plaintext (go-to-k/cdkd#3869)" >&2
    mask_literals "$(grep -F -- "$3" <<< "$2" | head -5)" "$3" >&2
    echo >&2
    exit 1
  fi
  echo "    OK: $1 withholds the name taken from the old value"
}

echo "==> Phase 0: deploy the changed-value arm under value A"
if ! CV_OUT=$(CDKD_TEST_NOECHO_CV_TOKEN="${CV_TOKEN_A}" node "${LOCAL_DIST}" deploy "${CV_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1); then
  echo "FAIL: the Phase 0 deploy under value A exited non-zero" >&2
  diag_output "${CV_OUT}"
  exit 1
fi
CV_ROLE_A="$(cv_physical_id)"
CV_ROLES+=("${CV_ROLE_A}")
if [[ "${CV_ROLE_A}" != *"${CV_TOKEN_A}"* ]] || [[ "${CV_ROLE_A}" == *"${CV_TOKEN_A}${CV_PADDING}"* ]]; then
  echo "FAIL: premise: NoEchoChangedRole's id does not hold value A without the whole stored name (prefix and truncation changed?)" >&2
  exit 1
fi
aws iam get-role --role-name "${CV_ROLE_A}" --query Role.RoleName --output text >/dev/null
cv_rewrite_pre_v11 "${CV_TOKEN_A}"

echo "==> Phase 0: redeploy under value B (a replacement of the role named from A)"
if ! CV_OUT=$(CDKD_TEST_NOECHO_CV_TOKEN="${CV_TOKEN_B}" node "${LOCAL_DIST}" deploy "${CV_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1); then
  echo "FAIL: the Phase 0 deploy under value B exited non-zero" >&2
  diag_output "${CV_OUT}"
  exit 1
fi
if [[ "${CV_OUT}" != *"Deleting old NoEchoChangedRole ("* ]]; then
  echo "FAIL: sentinel: the Phase 0 deploy under value B printed no 'Deleting old NoEchoChangedRole (' line -- it did not replace the role, or the wording drifted" >&2
  exit 1
fi
cv_expect_masked "the Phase 0 replacement deploy" "${CV_OUT}" "${CV_TOKEN_A}" "${CV_ROLE_A}"
CV_ROLE_B="$(cv_physical_id)"
CV_ROLES+=("${CV_ROLE_B}")
if [[ "${CV_ROLE_B}" != *"${CV_TOKEN_B}"* ]]; then
  echo "FAIL: premise: NoEchoChangedRole's id after the replacement does not hold value B" >&2
  exit 1
fi
assert_gone "NoEchoChangedRole's role named from value A survived its replacement" \
  aws iam get-role --role-name "${CV_ROLE_A}"
cv_rewrite_pre_v11 "${CV_TOKEN_B}"

echo "==> Phase 0: destroy under value C"
if ! CV_OUT=$(CDKD_TEST_NOECHO_CV_TOKEN="${CV_TOKEN_C}" node "${LOCAL_DIST}" destroy "${CV_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1); then
  echo "FAIL: the Phase 0 destroy exited non-zero" >&2
  diag_output "${CV_OUT}"
  exit 1
fi
if [[ "${CV_OUT}" != *"Deleting IAM role NoEchoChangedRole: "* ]]; then
  echo "FAIL: sentinel: the Phase 0 destroy printed no 'Deleting IAM role NoEchoChangedRole: ' line -- its wording drifted, so the check is vacuous" >&2
  exit 1
fi
cv_expect_masked "the Phase 0 destroy" "${CV_OUT}" "${CV_TOKEN_B}" "${CV_ROLE_B}"
assert_gone "NoEchoChangedRole survived the Phase 0 destroy" aws iam get-role --role-name "${CV_ROLE_B}"
assert_gone "the changed-value arm's state survived the Phase 0 destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CV_STATE_KEY}"

echo "==> Phase 1: deploy with --verbose"
if ! DEPLOY_OUT_P1=$(env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the Phase 1 deploy exited non-zero" >&2
  diag_output "${DEPLOY_OUT_P1}"
  exit 1
fi
SYNTH_TEMPLATE="cdk.out/${STACK}.template.json"
NOECHO_SHAPE=$(jq -r --arg tok "${TOKEN}" '
  (.Parameters.NoEchoToken.NoEcho == true and .Parameters.NoEchoToken.Default == $tok)
  and ([.Resources[] | select(.Type == "AWS::SSM::Parameter") | .Properties.Value
        | select(type == "object" and .["Fn::Sub"] == "token-${NoEchoToken}")] | length == 1)
' "${SYNTH_TEMPLATE}")
if [ "${NOECHO_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the synthesized template does not declare NoEchoToken as NoEcho with this run's Default, consumed through Fn::Sub" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P1}" != *'Resolved Fn::Sub:'* ]]; then
  echo "FAIL: premise: the Phase 1 --verbose log carries no 'Resolved Fn::Sub:' line at all -- the resolver stopped logging it (issue #1998)" >&2
  diag_output "${DEPLOY_OUT_P1}"
  exit 1
fi
if ! grep -qE 'Resolved Fn::Sub: \*\*\*$' <<< "${DEPLOY_OUT_P1}"; then
  echo "FAIL: premise: the Phase 1 --verbose log carries 'Resolved Fn::Sub:' lines but none is the whole mask 'Resolved Fn::Sub: ***' -- the masking or its wording drifted (issue #1998 / #4043)" >&2
  diag_output "${DEPLOY_OUT_P1}"
  exit 1
fi
if [[ "${DEPLOY_OUT_P1}" == *"${TOKEN}"* ]]; then
  echo "FAIL: the Phase 1 --verbose log carries the NoEcho value in plaintext (issue #1998)" >&2
  exit 1
fi
echo "    OK: the --verbose log masks the NoEcho value"
STRING_SHAPE=$(jq -r --arg tok "${STRING_TOKEN}" '
  .Parameters.NoEchoStringToken.NoEcho == "true" and .Parameters.NoEchoStringToken.Default == $tok
  and .Resources.NoEchoStringConsumer.Properties.Value == {"Fn::Sub": "str-${NoEchoStringToken}"}
' "${SYNTH_TEMPLATE}")
if [ "${STRING_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the synthesized template does not declare NoEchoStringToken with NoEcho \"true\" (a string) and this run's Default, read by NoEchoStringConsumer" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P1}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 1 --verbose log carries the value of a parameter declared NoEcho \"true\" (the string form) in plaintext (go-to-k/cdkd#4824)" >&2
  exit 1
fi
# Require exactly one whole-mask line per Fn::Sub reader, so one reader logged twice cannot hide
# another's missing line.
SUB_READERS=$(jq -r '[.Resources[] | .Properties // {} | .. | objects | .["Fn::Sub"]? | strings
  | select(test("\\$\\{NoEcho(String)?Token\\}"))] | length' "${SYNTH_TEMPLATE}")
if [ "${SUB_READERS}" != "2" ]; then
  echo "FAIL: premise: the Phase 1 template has ${SUB_READERS} Fn::Sub readers of NoEchoToken / NoEchoStringToken, expected 2 (NoEchoConsumer, NoEchoStringConsumer) -- the line count below would not discriminate" >&2
  exit 1
fi
if grep -qE 'Resolved Fn::Sub: str-' <<< "${DEPLOY_OUT_P1}"; then
  echo "FAIL: NoEchoStringConsumer's 'Resolved Fn::Sub:' line keeps its 'str-' frame -- the string-declared value is a log-only needle again, not the fresh mask-only needle the boolean form is (go-to-k/cdkd#4831)" >&2
  exit 1
fi
SUB_MASKED=$(grep -cE 'Resolved Fn::Sub: \*\*\*$' <<< "${DEPLOY_OUT_P1}" || true)
SUB_LINES=$(grep -c 'Resolved Fn::Sub:' <<< "${DEPLOY_OUT_P1}" || true)
if [ "${SUB_MASKED}" != "${SUB_READERS}" ] || [ "${SUB_LINES}" != "${SUB_READERS}" ]; then
  echo "FAIL: premise: the Phase 1 --verbose log carries ${SUB_MASKED} whole-mask 'Resolved Fn::Sub: ***' line(s) of ${SUB_LINES} 'Resolved Fn::Sub:' line(s), expected exactly ${SUB_READERS} of ${SUB_READERS} -- NoEchoStringConsumer's substitution was not logged, not masked whole, or a reader logged more than once (go-to-k/cdkd#4824 / #4831)" >&2
  diag_output "${DEPLOY_OUT_P1}"
  exit 1
fi
STRING_CONSUMER_VALUE=$(aws ssm get-parameter --name "${STRING_CONSUMER_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${STRING_CONSUMER_VALUE}" != "str-${STRING_TOKEN}" ]; then
  echo "FAIL: ${STRING_CONSUMER_NAME} does not hold 'str-<the string-form NoEcho value>' -- the value AWS received was altered (go-to-k/cdkd#4824)" >&2
  exit 1
fi
echo "    OK: the --verbose log masks a NoEcho \"true\" (string) value, and AWS holds the real one"
CONSUMER_VALUE=$(aws ssm get-parameter --name "${CONSUMER_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${CONSUMER_VALUE}" != "token-${TOKEN}" ]; then
  echo "FAIL: ${CONSUMER_NAME} does not hold 'token-<the NoEcho value>' -- the value AWS received was altered (issue #1998)" >&2
  exit 1
fi
echo "    OK: AWS holds the real value"
P1_STATE=$(mktemp)
SCRATCH_FILES+=("${P1_STATE}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${P1_STATE}" --quiet
P1_VERSION=$(jq -r '.version' "${P1_STATE}")
P1_EXPECTED_VERSION=$(expected_state_schema_version "${P1_STATE}")
if [ "${P1_VERSION}" != "${P1_EXPECTED_VERSION}" ]; then
  echo "FAIL: state.json is version ${P1_VERSION}, not ${P1_EXPECTED_VERSION} (the version its records' shape needs: 18 versionsSent / 17 noEchoValueMacs / 16; issue #4043)" >&2
  exit 1
fi
P1_PERSISTED=$(jq -r '.resources.NoEchoConsumer.properties.Value // "<absent>"' "${P1_STATE}")
P1_LEAVES=$(jq -c '.resources.NoEchoConsumer.noEchoLeaves // "<absent>"' "${P1_STATE}")
if [ "${P1_PERSISTED}" != '***' ] || [ "${P1_LEAVES}" != '[["Value"]]' ]; then
  echo "FAIL: state.json does not hold NoEchoConsumer.Value as the mask named in noEchoLeaves (got leaves ${P1_LEAVES}; issue #4043)" >&2
  exit 1
fi
P1_OBSERVED=$(jq -r '.resources.NoEchoConsumer.observedProperties.Value // "<absent>"' "${P1_STATE}")
if [ "${P1_OBSERVED}" != '***' ]; then
  echo "FAIL: NoEchoConsumer's observed baseline does not hold the mask at the marked coordinate (issue #4043)" >&2
  exit 1
fi
if grep -qF -- "${TOKEN}" "${P1_STATE}" || grep -qF -- "${STRING_TOKEN}" "${P1_STATE}" \
  || grep -qF -- "${SPLIT_A}" "${P1_STATE}" || grep -qF -- "${SPLIT_B}" "${P1_STATE}"; then
  echo "FAIL: the Phase 1 state.json carries a NoEcho value or a split piece of one (issue #4043)" >&2
  exit 1
fi
echo "    OK: state.json holds *** at the marked coordinate and no copy of any NoEcho value"
ALIAS_SHAPE=$(jq -r --arg tok "${ALIAS_TOKEN}" '
  (.Parameters.NoEchoAliasToken.NoEcho == true and .Parameters.NoEchoAliasToken.Default == $tok)
  and (.Outputs.NoEchoAliasProbe.Export.Name == {"Ref": "NoEchoAliasToken"})
' "${SYNTH_TEMPLATE}")
if [ "${ALIAS_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the synthesized template does not export NoEchoAliasProbe under a Ref to the NoEcho NoEchoAliasToken with this run's Default" >&2
  exit 1
fi
REFUSAL_TEXT='has an Export.Name that resolves to a value containing a secret'
POSITIONAL_TEXT='has an Export.Name that reads the NoEcho template parameter'
P1_REFUSAL_LINE=$(grep -m1 -F -- "Output NoEchoAliasProbe ${POSITIONAL_TEXT} NoEchoAliasToken " <<< "${DEPLOY_OUT_P1}" || true)
if [ -z "${P1_REFUSAL_LINE}" ]; then
  echo "FAIL: the Phase 1 deploy printed no export-name refusal naming NoEchoAliasToken for NoEchoAliasProbe -- the NoEcho alias was not refused (issues #4043, #4657)" >&2
  diag_output "$(grep -F 'NoEchoAliasProbe' <<< "${DEPLOY_OUT_P1}" | sed "s/${ALIAS_TOKEN}/***/g" || true)"
  exit 1
fi
if [[ "${DEPLOY_OUT_P1}" == *"${ALIAS_TOKEN}"* ]]; then
  echo "FAIL: the Phase 1 deploy output carries the NoEcho alias value in plaintext (issue #4043)" >&2
  exit 1
fi
P1_PROBE_VALUE=$(jq -r '.outputs.NoEchoAliasProbe // "<absent>"' "${P1_STATE}")
if [ "${P1_PROBE_VALUE}" != "alias-probe-value" ]; then
  echo "FAIL: premise: state.json does not hold NoEchoAliasProbe's own value -- the outputs pass did not run as expected" >&2
  exit 1
fi
if grep -qF -- "${ALIAS_TOKEN}" "${P1_STATE}"; then
  echo "FAIL: state.json carries the NoEcho alias value -- the refused alias was published (issue #4043)" >&2
  exit 1
fi
P1_ALIAS_KEYS=$(jq -r '[(.outputs // {} | to_entries[] | select(.value == "alias-probe-value") | .key)] | join(",")' "${P1_STATE}")
if [ "${P1_ALIAS_KEYS}" != "NoEchoAliasProbe" ]; then
  echo "FAIL: state.json holds NoEchoAliasProbe's value under another key -- an alias was published (issue #4043)" >&2
  exit 1
fi
P1_INDEX=$(mktemp)
SCRATCH_FILES+=("${P1_INDEX}")
if ! gone_probe aws s3api get-object --bucket "${STATE_BUCKET}" --key "${INDEX_KEY}" "${P1_INDEX}"; then
  if grep -qF -- "${ALIAS_TOKEN}" "${P1_INDEX}"; then
    echo "FAIL: the exports index carries the NoEcho alias value -- the refused alias was published (issue #4043)" >&2
    exit 1
  fi
  P1_INDEX_ENTRIES=$(jq -r --arg stack "${STACK}" '[.exports // {} | to_entries[] | select(.value.producerStack == $stack)] | length' "${P1_INDEX}")
  if [ "${P1_INDEX_ENTRIES}" != "0" ]; then
    echo "FAIL: the exports index holds ${P1_INDEX_ENTRIES} entr(ies) for ${STACK}, which exports nothing once every alias is refused (issue #4043)" >&2
    exit 1
  fi
fi
echo "    OK: the NoEcho export alias is refused, its warning naming the parameter, and in neither state nor the exports index"

ALIAS_ENCODING=$(printf '%s' "${ALIAS_TOKEN}" | base64 | tr -d '\n')
if [ "${#ALIAS_ENCODING}" -lt 20 ]; then
  echo "FAIL: premise: could not encode the NoEcho alias value" >&2
  exit 1
fi
PHASE_B_SHAPE=$(jq -r --arg tok "${TOKEN}" --arg enc "${ALIAS_ENCODING}" '
  (.Outputs.NoEchoLiteralAliasProbe.Export.Name == ("literal-" + $tok))
  and ([.Outputs[] | select((.Value | tostring | contains("NoEchoToken"))
        or (.Export.Name | tostring | contains("NoEchoToken")))] | length == 0)
  and (.Outputs.NoEchoEarlyAliasProbe.Export.Name == ("early-" + $enc))
  and (.Outputs.NoEchoLateEncodedProbe.Export.Name == {"Fn::Base64": {"Ref": "NoEchoAliasToken"}})
  and ((.Outputs | keys_unsorted | index("NoEchoEarlyAliasProbe"))
       < (.Outputs | keys_unsorted | index("NoEchoLateEncodedProbe")))
' "${SYNTH_TEMPLATE}" 2>/dev/null || echo "unparsable")
if [ "${PHASE_B_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the synthesized template does not declare the Phase B alias probes as expected (got ${PHASE_B_SHAPE})" >&2
  exit 1
fi
for probe in NoEchoLiteralAliasProbe NoEchoEarlyAliasProbe; do
  PROBE_LINE=$(grep -m1 -F -- "Output ${probe} ${REFUSAL_TEXT}" <<< "${DEPLOY_OUT_P1}" || true)
  if [ -z "${PROBE_LINE}" ]; then
    echo "FAIL: the Phase 1 deploy printed no export-name refusal for ${probe} -- its alias was published (issue #4043, Phase B)" >&2
    exit 1
  fi
  if [[ "${PROBE_LINE}" != *'(masked: "'*'***'*'")'* ]]; then
    echo "FAIL: the export-name refusal for ${probe} does not name the export masked (issue #4043, Phase B)" >&2
    exit 1
  fi
done
if ! grep -qF -- "Output NoEchoLateEncodedProbe ${POSITIONAL_TEXT} NoEchoAliasToken " <<< "${DEPLOY_OUT_P1}"; then
  echo "FAIL: the Phase 1 deploy printed no export-name refusal naming NoEchoAliasToken for NoEchoLateEncodedProbe (issues #4043, #4657)" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P1}" == *"${ALIAS_ENCODING}"* ]]; then
  echo "FAIL: the Phase 1 deploy output carries the encoding of the NoEcho alias value (issue #4043)" >&2
  exit 1
fi
for pair in NoEchoLiteralAliasProbe:literal-alias-probe-value \
  NoEchoEarlyAliasProbe:early-alias-probe-value \
  NoEchoLateEncodedProbe:late-encoded-probe-value; do
  probe="${pair%%:*}"
  probe_value="${pair#*:}"
  PROBE_KEYS=$(jq -r --arg v "${probe_value}" '[(.outputs // {} | to_entries[] | select(.value == $v) | .key)] | join(",")' "${P1_STATE}")
  if [ "${PROBE_KEYS}" != "${probe}" ]; then
    echo "FAIL: state.json holds ${probe}'s value under keys [$(mask_literals "${PROBE_KEYS}" "${TOKEN}" "${ALIAS_ENCODING}")] -- an alias was published (issue #4043, Phase B)" >&2
    exit 1
  fi
done
P1_EXPORT_NAMES=$(jq -r '(.exportNames // []) | length' "${P1_STATE}")
if [ "${P1_EXPORT_NAMES}" != "0" ]; then
  echo "FAIL: state.json lists ${P1_EXPORT_NAMES} exportName(s); every alias of this stack is refused (issue #4043)" >&2
  exit 1
fi
if grep -qF -- "${ALIAS_ENCODING}" "${P1_STATE}" || grep -qF -- "literal-${TOKEN}" "${P1_STATE}"; then
  echo "FAIL: state.json carries a refused Phase B alias name (issue #4043)" >&2
  exit 1
fi
if [ -s "${P1_INDEX}" ] && { grep -qF -- "${ALIAS_ENCODING}" "${P1_INDEX}" || grep -qF -- "literal-${TOKEN}" "${P1_INDEX}"; }; then
  echo "FAIL: the exports index carries a refused Phase B alias name (issue #4043)" >&2
  exit 1
fi
echo "    OK: a literal name spelling a resource-only NoEcho value, and an earlier name spelling a later name's encoding, are refused (#4043 Phase B)"

SHORT_SHAPE=$(jq -r --arg tok "${SHORT_TOKEN}" '
  (.Parameters.NoEchoShortToken.NoEcho == true and .Parameters.NoEchoShortToken.Default == $tok)
  and (.Outputs.NoEchoShortAliasProbe.Export.Name
       == {"Fn::Join": ["-", ["short", {"Ref": "NoEchoShortToken"}, "probe"]]})
' "${SYNTH_TEMPLATE}" 2>/dev/null || echo "unparsable")
if [ "${SHORT_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the synthesized template does not export NoEchoShortAliasProbe under an Fn::Join embedding the 3-character NoEcho NoEchoShortToken (got ${SHORT_SHAPE})" >&2
  exit 1
fi
SHORT_LINE=$(grep -m1 -F -- "Output NoEchoShortAliasProbe ${POSITIONAL_TEXT} NoEchoShortToken " <<< "${DEPLOY_OUT_P1}" || true)
if [ -z "${SHORT_LINE}" ]; then
  echo "FAIL: the Phase 1 deploy printed no positional refusal for NoEchoShortAliasProbe -- a name embedding a 3-character NoEcho value was not refused (go-to-k/cdkd#4657)" >&2
  diag_output "$(grep -F 'NoEchoShortAliasProbe' <<< "${DEPLOY_OUT_P1}" || true)"
  exit 1
fi
if [[ "${SHORT_LINE}" == *"${SHORT_TOKEN}"* ]]; then
  echo "FAIL: the positional refusal prints the NoEcho value or the resolved name holding it (go-to-k/cdkd#4657)" >&2
  exit 1
fi
SHORT_KEYS=$(jq -r '[(.outputs // {} | to_entries[] | select(.value == "short-alias-probe-value") | .key)] | join(",")' "${P1_STATE}")
if [ "${SHORT_KEYS}" != "NoEchoShortAliasProbe" ]; then
  echo "FAIL: state.json holds NoEchoShortAliasProbe's value under another key -- the alias embedding a 3-character NoEcho value was published (go-to-k/cdkd#4657)" >&2
  exit 1
fi
if [ -s "${P1_INDEX}" ] && grep -qF -- "short-${SHORT_TOKEN}-probe" "${P1_INDEX}"; then
  echo "FAIL: the exports index carries the alias embedding a 3-character NoEcho value (go-to-k/cdkd#4657)" >&2
  exit 1
fi
echo "    OK: a name embedding a 3-character NoEcho value through Fn::Join is refused, naming the parameter (#4657)"

SPLIT_SHAPE=$(jq -r --arg tok "${SPLIT_A},${SPLIT_B}" '
  {"Fn::Split": [",", {"Ref": "NoEchoSplitToken"}]} as $sp
  | (.Parameters.NoEchoSplitToken.NoEcho == true and .Parameters.NoEchoSplitToken.Default == $tok)
  and ([.Resources[] | select(.Type == "AWS::SSM::Parameter") | .Properties.Value
        | select(. == {"Fn::Select": [1, $sp]})] | length == 1)
  and (.Outputs.NoEchoSplitAliasProbe.Export.Name == {"Fn::Select": [0, $sp]})
' "${SYNTH_TEMPLATE}" 2>/dev/null || echo "unparsable")
if [ "${SPLIT_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the synthesized template does not split the NoEcho NoEchoSplitToken (this run's Default) into NoEchoSplitConsumer's Value and NoEchoSplitAliasProbe's Export.Name (got ${SPLIT_SHAPE})" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P1}" != *'Resolved Fn::Split: split by ","'* ]]; then
  echo "FAIL: premise: the Phase 1 --verbose log carries no 'Resolved Fn::Split' line -- the split arm did not run" >&2
  diag_output "${DEPLOY_OUT_P1}"
  exit 1
fi
assert_no_split_piece "the Phase 1 --verbose log" "${DEPLOY_OUT_P1}"
echo "    OK: the --verbose log masks both split pieces"
SPLIT_VALUE=$(aws ssm get-parameter --name "${SPLIT_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${SPLIT_VALUE}" != "${SPLIT_B}" ]; then
  echo "FAIL: ${SPLIT_NAME} does not hold the second split piece -- the value AWS received was altered (issue #4049)" >&2
  exit 1
fi
P1_SPLIT_PERSISTED=$(jq -r '.resources.NoEchoSplitConsumer.properties.Value // "<absent>"' "${P1_STATE}")
P1_SPLIT_LEAVES=$(jq -c '.resources.NoEchoSplitConsumer.noEchoLeaves // "<absent>"' "${P1_STATE}")
if [ "${P1_SPLIT_PERSISTED}" != '***' ] || [ "${P1_SPLIT_LEAVES}" != '[["Value"]]' ]; then
  echo "FAIL: state.json does not hold the split piece as the mask named in noEchoLeaves (issue #4043)" >&2
  exit 1
fi
P1_ROW_LISTIN=$(jq -r '.resources.SplitChild.properties.Parameters.ListIn // "<absent>"' "${P1_STATE}")
if [ "${P1_ROW_LISTIN}" != '***' ]; then
  echo "FAIL: the parent's SplitChild row does not persist its ListIn parameter as the mask (issue #4043)" >&2
  exit 1
fi
echo "    OK: AWS holds the real piece; state.json holds *** for it and for the nested row's parameter"
if ! grep -qF -- "Output NoEchoSplitAliasProbe ${POSITIONAL_TEXT} NoEchoSplitToken " <<< "${DEPLOY_OUT_P1}"; then
  echo "FAIL: the Phase 1 deploy printed no export-name refusal naming NoEchoSplitToken for NoEchoSplitAliasProbe -- an Export.Name holding a split piece was not refused (issues #4049, #4657)" >&2
  diag_output "$(grep -F 'NoEchoSplitAliasProbe' <<< "${DEPLOY_OUT_P1}" || true)"
  exit 1
fi
P1_SPLIT_KEYS=$(jq -r --arg p "${SPLIT_A}" '[(.outputs // {} | keys[]), (.exportNames // [])[] | select(contains($p))] | length' "${P1_STATE}")
if [ "${P1_SPLIT_KEYS}" != "0" ]; then
  echo "FAIL: state.json holds an outputs key or exportName carrying the first split piece -- the refused split alias was published (issue #4049)" >&2
  exit 1
fi
P1_SPLIT_ALIAS_KEYS=$(jq -r '[(.outputs // {} | to_entries[] | select(.value == "split-alias-probe-value") | .key)] | join(",")' "${P1_STATE}")
if [ "${P1_SPLIT_ALIAS_KEYS}" != "NoEchoSplitAliasProbe" ]; then
  echo "FAIL: state.json holds NoEchoSplitAliasProbe's value under another key -- the split alias was published (issue #4049)" >&2
  exit 1
fi
echo "    OK: the Export.Name holding a split piece is refused and published nowhere"

SPLIT_CHILD_TEMPLATE=$(jq -r '.Resources.SplitChild.Metadata["aws:asset:path"] // empty' "${SYNTH_TEMPLATE}")
CHILD_SHAPE=$(jq -r --slurpfile parent "${SYNTH_TEMPLATE}" '
  ($parent[0].Resources.SplitChild.Properties.Parameters.ListIn == {"Ref": "NoEchoSplitToken"})
  and (.Parameters.ListIn.Type == "CommaDelimitedList")
  and ([.Resources[] | select(.Type == "AWS::SSM::Parameter") | .Properties.Value
        | select(. == {"Fn::Select": [0, {"Ref": "ListIn"}]})] | length == 1)
' "cdk.out/${SPLIT_CHILD_TEMPLATE:-<absent>}" 2>/dev/null || echo "unparsable")
if [ "${CHILD_SHAPE}" != "true" ]; then
  echo "FAIL: premise: SplitChild does not receive the NoEcho NoEchoSplitToken as its CommaDelimitedList ListIn read through Fn::Select (got ${CHILD_SHAPE})" >&2
  exit 1
fi
P1_LISTIN_LINE=$(grep -m1 -F 'Resolved Ref to parameter: ListIn resolved to' <<< "${DEPLOY_OUT_P1}" || true)
if [ -z "${P1_LISTIN_LINE}" ]; then
  echo "FAIL: premise: the Phase 1 --verbose log carries no 'Resolved Ref to parameter: ListIn' line -- the child's list arm did not run" >&2
  exit 1
fi
assert_no_split_piece "SplitChild's 'Resolved Ref to parameter: ListIn' line" "${P1_LISTIN_LINE}"
SPLIT_CHILD_VALUE=$(aws ssm get-parameter --name "${SPLIT_CHILD_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${SPLIT_CHILD_VALUE}" != "${SPLIT_A}" ]; then
  echo "FAIL: ${SPLIT_CHILD_NAME} does not hold the first list element -- the value AWS received was altered (issue #4049)" >&2
  exit 1
fi
echo "==> Phase 1: a NoEcho value cut into characters by Fn::Split \"\" (go-to-k/cdkd#9408)"
CHAR_SHAPE=$(jq -r --arg tok "${CHAR_TOKEN}" '
  (.Parameters.NoEchoCharToken.NoEcho == true and .Parameters.NoEchoCharToken.Default == $tok)
  and (.Conditions.NoEchoCharCut == {"Fn::Equals": [{"Fn::Select": [0, {"Fn::Split": ["", {"Ref": "NoEchoCharToken"}]}]}, "none"]})
  and (.Resources.SplitChild.Properties.Parameters.CharIn == {"Fn::Select": [0, {"Fn::Split": ["", {"Ref": "NoEchoCharToken"}]}]})
  and ([.Resources[] | select(.Condition == "NoEchoCharCut")] | length == 1)
' "${SYNTH_TEMPLATE}")
if [ "${CHAR_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the template does not cut NoEchoCharToken by Fn::Split \"\" into the NoEchoCharCut condition and SplitChild's CharIn" >&2
  exit 1
fi
# Positive control: the cut's own line is printed, so the lines around it were logged.
if [[ "${DEPLOY_OUT_P1}" != *'Resolved Fn::Split: split by "" resolved to ["***","***","***","***"]'* ]]; then
  echo "FAIL: premise: the Phase 1 --verbose log carries no 'Resolved Fn::Split: split by \"\"' line for the 4-character value -- the arm did not run, or the line's wording drifted" >&2
  exit 1
fi
CHAR_LINES=$(grep -E 'Resolved Fn::(Select|Equals):' <<< "${DEPLOY_OUT_P1}" || true)
if [ -z "${CHAR_LINES}" ] || ! grep -q 'Resolved Fn::Equals:' <<< "${CHAR_LINES}"; then
  echo "FAIL: premise: the Phase 1 --verbose log carries no 'Resolved Fn::Equals:' line -- NoEchoCharCut was not evaluated" >&2
  exit 1
fi
for char in q z x 7; do
  if grep -qF -- "\"${char}\"" <<< "${CHAR_LINES}"; then
    echo "FAIL: a 'Resolved Fn::Select' / 'Resolved Fn::Equals' line prints the character \"${char}\" cut from the NoEcho value (go-to-k/cdkd#9408)" >&2
    exit 1
  fi
done
P1_CHARIN_LINE=$(grep -m1 -F 'Resolved Ref to parameter: CharIn resolved to' <<< "${DEPLOY_OUT_P1}" || true)
if [ -z "${P1_CHARIN_LINE}" ]; then
  echo "FAIL: premise: the Phase 1 --verbose log carries no 'Resolved Ref to parameter: CharIn' line -- SplitChild's character arm did not run" >&2
  exit 1
fi
if [[ "${P1_CHARIN_LINE}" != *'Resolved Ref to parameter: CharIn resolved to ***' ]]; then
  echo "FAIL: SplitChild's 'Resolved Ref to parameter: CharIn' line does not print the mask for the character its parent cut from a NoEcho value (go-to-k/cdkd#9408)" >&2
  exit 1
fi
CHAR_CHILD_VALUE=$(aws ssm get-parameter --name "${CHAR_CHILD_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${CHAR_CHILD_VALUE}" != "${CHAR_TOKEN:0:1}" ]; then
  echo "FAIL: ${CHAR_CHILD_NAME} does not hold the first character -- the value AWS received was altered (go-to-k/cdkd#9408)" >&2
  exit 1
fi
assert_gone "NoEchoCharGated was created although NoEchoCharCut is false (go-to-k/cdkd#9408)" \
  aws ssm get-parameter --name "${CHAR_GATED_NAME}" --region "${REGION}"
# go-to-k/cdkd#9418: SplitChild hands CharIn on to CharGrandchild, whose row reads no secret of its own.
assert_cut_char_masked() { # assert_cut_char_masked <label> <log text>
  local label="$1" text="$2" param lines
  for param in CharIn GrandIn GrandCut; do
    lines=$(grep -F "Resolved Ref to parameter: ${param} resolved to" <<< "${text}" || true)
    if [ -z "${lines}" ]; then
      echo "FAIL: premise: ${label} carries no 'Resolved Ref to parameter: ${param}' line -- that stack's character arm did not run" >&2
      exit 1
    fi
    if grep -vqF "Resolved Ref to parameter: ${param} resolved to ***" <<< "${lines}"; then
      echo "FAIL: ${label}: a 'Resolved Ref to parameter: ${param}' line does not print the mask for the character cut from a NoEcho value (go-to-k/cdkd#9418)" >&2
      exit 1
    fi
  done
  if ! grep -qF 'Evaluated condition GrandInCut = false' <<< "${text}"; then
    echo "FAIL: premise: ${label} carries no 'Evaluated condition GrandInCut = false' line -- CharGrandchild's condition over the character was not evaluated" >&2
    exit 1
  fi
  local char
  for char in q z x 7; do
    if grep -E 'Resolved (Ref to parameter|Fn::(Select|Equals)):' <<< "${text}" | grep -F -- "\"${char}\"" >/dev/null; then
      echo "FAIL: ${label}: a resolver line prints the character \"${char}\" cut from the NoEcho value (go-to-k/cdkd#9418)" >&2
      exit 1
    fi
    if grep -qE "Resolved Ref to parameter: (CharIn|GrandIn) resolved to ${char}\$" <<< "${text}"; then
      echo "FAIL: ${label}: a 'Resolved Ref to parameter' line prints the character ${char} cut from the NoEcho value (go-to-k/cdkd#9418)" >&2
      exit 1
    fi
  done
}
GRAND_SHAPE=$(jq -r '
  (.Resources.CharGrandchild.Type == "AWS::CloudFormation::Stack")
  and (.Resources.CharGrandchild.Properties.Parameters == {"GrandIn": {"Ref": "CharIn"}, "GrandCut": {"Fn::Select": [1, {"Fn::Split": ["", {"Ref": "WholeIn"}]}]}, "GrandEmbed": {"Ref": "EmbedIn"}})
' "cdk.out/${SPLIT_CHILD_TEMPLATE:-<absent>}" 2>/dev/null || echo "unparsable")
if [ "${GRAND_SHAPE}" != "true" ]; then
  echo "FAIL: premise: SplitChild does not hand CharIn on to CharGrandchild's GrandIn and EmbedIn to its GrandEmbed as plain Refs, and cut WholeIn into its GrandCut (got ${GRAND_SHAPE})" >&2
  exit 1
fi
assert_cut_char_masked "the Phase 1 deploy --verbose log" "${DEPLOY_OUT_P1}"
CHAR_GRAND_VALUE=$(aws ssm get-parameter --name "${CHAR_GRAND_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${CHAR_GRAND_VALUE}" != "${CHAR_TOKEN:0:1}" ]; then
  echo "FAIL: ${CHAR_GRAND_NAME} does not hold the first character -- the value AWS received was altered (go-to-k/cdkd#9418)" >&2
  exit 1
fi
CHAR_GRAND_CUT_VALUE=$(aws ssm get-parameter --name "${CHAR_GRAND_CUT_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${CHAR_GRAND_CUT_VALUE}" != "${CHAR_TOKEN:1:1}" ]; then
  echo "FAIL: ${CHAR_GRAND_CUT_NAME} does not hold the second character -- the value AWS received was altered (go-to-k/cdkd#9418)" >&2
  exit 1
fi
echo "==> Phase 1: cdkd diff --recursive --verbose and cdkd scrub --dry-run --verbose over the grandchild (go-to-k/cdkd#9418)"
set +e
DIFF_OUT_P1G=$(env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --recursive --verbose 2>&1)
DIFF_RC_P1G=$?
SCRUB_OUT_P1G=$(env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --dry-run --verbose 2>&1)
SCRUB_RC_P1G=$?
set -e
if [ "${DIFF_RC_P1G}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --recursive --verbose' exited ${DIFF_RC_P1G}, not 0" >&2
  exit 1
fi
if [ "${SCRUB_RC_P1G}" -ne 0 ]; then
  echo "FAIL: 'cdkd scrub --dry-run --verbose' exited ${SCRUB_RC_P1G}, not 0" >&2
  exit 1
fi
assert_cut_char_masked "the 'cdkd diff --recursive --verbose' output" "${DIFF_OUT_P1G}"
assert_cut_char_masked "the 'cdkd scrub --dry-run --verbose' output" "${SCRUB_OUT_P1G}"
echo "    OK: no line prints a character cut from the NoEcho value, and AWS holds the real one"
echo "==> Phase 1: a short NoEcho value embedded in a string handed to SplitChild, then on (go-to-k/cdkd#9462)"
EMBED_SHAPE=$(jq -r '
  .Resources.SplitChild.Properties.Parameters.EmbedIn == {"Fn::Join": ["-", ["emb", {"Ref": "NoEchoShortToken"}, "x"]]}
' "${SYNTH_TEMPLATE}")
if [ "${EMBED_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the parent does not embed NoEchoShortToken in SplitChild's EmbedIn by Fn::Join" >&2
  exit 1
fi
assert_embed_masked() { # assert_embed_masked <label> <log text>
  local label="$1" text="$2" param lines
  for param in EmbedIn GrandEmbed; do
    lines=$(grep -F "Resolved Ref to parameter: ${param} resolved to" <<< "${text}" || true)
    if [ -z "${lines}" ]; then
      echo "FAIL: premise: ${label} carries no 'Resolved Ref to parameter: ${param}' line -- that stack's embedded arm did not run" >&2
      exit 1
    fi
    if grep -vqF "Resolved Ref to parameter: ${param} resolved to ***" <<< "${lines}"; then
      echo "FAIL: ${label}: a 'Resolved Ref to parameter: ${param}' line does not print the mask for the string embedding a short NoEcho value (go-to-k/cdkd#9462)" >&2
      exit 1
    fi
  done
  # Not `grep | grep -q`: under pipefail, -q's early exit fails the pipe with 141 and hides the match.
  if grep -qE "Resolved .*(^|[^A-Za-z0-9])${SHORT_TOKEN}([^A-Za-z0-9]|$)" <<< "${text}"; then
    echo "FAIL: ${label}: a resolver line prints the short NoEcho value embedded in a nested parameter (go-to-k/cdkd#9462)" >&2
    exit 1
  fi
}
assert_embed_masked "the Phase 1 deploy --verbose log" "${DEPLOY_OUT_P1}"
assert_embed_masked "the 'cdkd diff --recursive --verbose' output" "${DIFF_OUT_P1G}"
assert_embed_masked "the 'cdkd scrub --dry-run --verbose' output" "${SCRUB_OUT_P1G}"
for name in "${EMBED_CHILD_NAME}" "${GRAND_EMBED_NAME}"; do
  EMBED_VALUE=$(aws ssm get-parameter --name "${name}" --region "${REGION}" \
    --query 'Parameter.Value' --output text)
  if [ "${EMBED_VALUE}" != "emb-${SHORT_TOKEN}-x" ]; then
    echo "FAIL: ${name} does not hold the string embedding the short value -- the value AWS received was altered (go-to-k/cdkd#9462)" >&2
    exit 1
  fi
done
echo "    OK: no line prints the embedded short NoEcho value, and AWS holds the real string"
echo "==> Phase 1: results looked up or computed from a NoEcho value (go-to-k/cdkd#9419)"
LOOKUP_SHAPE=$(jq -r --arg key "${LOOKUP_KEY}" --arg count "${COUNT_TOKEN}" '
  (.Parameters.NoEchoLookupKey.NoEcho == true and .Parameters.NoEchoLookupKey.Default == $key)
  and (.Parameters.NoEchoCountToken.NoEcho == true and .Parameters.NoEchoCountToken.Default == $count)
  and (.Mappings.NoEchoLookupMap[$key] == {"k": "lkv17", "i": "17"})
  and (.Resources.NoEchoLookupConsumer.Properties.Value["Fn::Join"][1][0] == {"Fn::FindInMap": ["NoEchoLookupMap", {"Ref": "NoEchoLookupKey"}, "k"]})
  and (.Resources.NoEchoLookupConsumer.Properties.Value["Fn::Join"][1][1]["Fn::Select"][0] == {"Fn::FindInMap": ["NoEchoLookupMap", {"Ref": "NoEchoLookupKey"}, "i"]})
  and (.Resources.NoEchoLookupConsumer.Properties.Value["Fn::Join"][1][2]["Fn::Select"][1]["Fn::Cidr"][1] == {"Fn::Select": [0, {"Fn::Split": ["-", {"Ref": "NoEchoCountToken"}]}]})
' "${SYNTH_TEMPLATE}")
if [ "${LOOKUP_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the template does not key NoEchoLookupConsumer's FindInMap and Select index by NoEchoLookupKey, or take its Cidr count from a piece of NoEchoCountToken" >&2
  exit 1
fi
LOOKUP_LINES=$(grep -E 'Resolved Fn::(FindInMap|Select|Join):|Fn::Cidr result:|Resolving Fn::Cidr:' <<< "${DEPLOY_OUT_P1}" || true)
for prefix in 'Resolved Fn::FindInMap: NoEchoLookupMap.***.k resolved to' 'Fn::Cidr result:' 'Resolved Fn::Select: index *** resolved to' 'Resolved Fn::Join:'; do
  if ! grep -qF -- "${prefix}" <<< "${LOOKUP_LINES}"; then
    echo "FAIL: premise: the Phase 1 --verbose log carries no '${prefix}' line -- the lookup arm did not run, or the line's wording drifted" >&2
    exit 1
  fi
done
if grep -qE 'lkv[0-9]|item17|count=7,|index 17|10\.0\.0\.0/28' <<< "${DEPLOY_OUT_P1}"; then
  echo "FAIL: a Phase 1 --verbose line prints a value looked up or computed from a NoEcho value (go-to-k/cdkd#9419):" >&2
  grep -E 'lkv[0-9]|item17|count=7,|index 17|10\.0\.0\.0/28' <<< "${DEPLOY_OUT_P1}" | sed 's/^/    /' >&2
  exit 1
fi
if grep -F 'Fn::Cidr result:' <<< "${LOOKUP_LINES}" | grep -vF 'Fn::Cidr result: ***' >/dev/null; then
  echo "FAIL: the 'Fn::Cidr result:' line prints the subnets, whose count is the piece cut from NoEchoCountToken (go-to-k/cdkd#9419)" >&2
  exit 1
fi
LOOKUP_VALUE=$(aws ssm get-parameter --name "${LOOKUP_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${LOOKUP_VALUE}" != "lkv17+item17+10.0.0.0/28" ]; then
  echo "FAIL: ${LOOKUP_NAME} holds '${LOOKUP_VALUE}', not the looked-up and computed value -- the value AWS received was altered (go-to-k/cdkd#9419)" >&2
  exit 1
fi
echo "    OK: no line prints a value looked up or computed from a NoEcho value, and AWS holds the real one"
P1_CHILD_STATE=$(mktemp)
SCRATCH_FILES+=("${P1_CHILD_STATE}")
aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" "${P1_CHILD_STATE}" --quiet
P1_CHILD_PERSISTED=$(jq -r '.resources.SplitChildConsumer.properties.Value // "<absent>"' "${P1_CHILD_STATE}")
if [ "${P1_CHILD_PERSISTED}" != '***' ]; then
  echo "FAIL: SplitChild's state.json does not hold the list element as the mask (issue #4043)" >&2
  exit 1
fi
P1_CHILD_LEAVES=$(jq -c '.resources.SplitChildConsumer.noEchoLeaves // "<absent>"' "${P1_CHILD_STATE}")
if [ "${P1_CHILD_LEAVES}" != '[["Value"]]' ]; then
  echo "FAIL: SplitChild's record does not name its NoEcho position (got ${P1_CHILD_LEAVES}; issue #4043 review round 9)" >&2
  exit 1
fi
P1_CHAR_PERSISTED=$(jq -r '.resources.CharChildConsumer.properties.Value // "<absent>"' "${P1_CHILD_STATE}")
if [ "${P1_CHAR_PERSISTED}" != '***' ]; then
  echo "FAIL: SplitChild's state.json does not hold CharChildConsumer's character cut from a NoEcho value as the mask (go-to-k/cdkd#9408)" >&2
  exit 1
fi
if grep -qF -- "\"${CHAR_TOKEN:0:1}\"" "${P1_CHILD_STATE}"; then
  echo "FAIL: SplitChild's state.json carries the character cut from the NoEcho value in plaintext (go-to-k/cdkd#9408)" >&2
  exit 1
fi
if grep -qF -- "${SPLIT_A}" "${P1_CHILD_STATE}" || grep -qF -- "${SPLIT_B}" "${P1_CHILD_STATE}"; then
  echo "FAIL: SplitChild's state.json carries a split piece of the NoEcho value in plaintext (issue #4043)" >&2
  exit 1
fi
echo "    OK: the nested child's list line masks both elements; AWS holds the real one, the child's state.json the mask"

echo "==> Phase 1b: redeploy unchanged; cdkd diff --fail; cdkd drift --json"
P1B_BEFORE=$(aws ssm get-parameter --name "${CONSUMER_NAME}" --region "${REGION}" \
  --query 'Parameter.LastModifiedDate' --output text)
P1B_SPLIT_BEFORE=$(aws ssm get-parameter --name "${SPLIT_NAME}" --region "${REGION}" \
  --query 'Parameter.LastModifiedDate' --output text)
P1B_STRING_BEFORE=$(aws ssm get-parameter --name "${STRING_CONSUMER_NAME}" --region "${REGION}" \
  --query 'Parameter.LastModifiedDate' --output text)
if ! DEPLOY_OUT_P1B=$(env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the Phase 1b redeploy exited non-zero" >&2
  diag_output "${DEPLOY_OUT_P1B}"
  exit 1
fi
if [[ "${DEPLOY_OUT_P1B}" == *"${TOKEN}"* ]] || [[ "${DEPLOY_OUT_P1B}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 1b deploy output carries the NoEcho value in plaintext" >&2
  exit 1
fi
assert_no_split_piece "the Phase 1b deploy output" "${DEPLOY_OUT_P1B}"
P1B_AFTER=$(aws ssm get-parameter --name "${CONSUMER_NAME}" --region "${REGION}" \
  --query 'Parameter.LastModifiedDate' --output text)
P1B_SPLIT_AFTER=$(aws ssm get-parameter --name "${SPLIT_NAME}" --region "${REGION}" \
  --query 'Parameter.LastModifiedDate' --output text)
P1B_STRING_AFTER=$(aws ssm get-parameter --name "${STRING_CONSUMER_NAME}" --region "${REGION}" \
  --query 'Parameter.LastModifiedDate' --output text)
if [ -z "${P1B_STRING_BEFORE}" ] || [ "${P1B_STRING_BEFORE}" = "None" ]; then
  echo "FAIL: premise: no LastModifiedDate for ${STRING_CONSUMER_NAME} before the Phase 1b redeploy" >&2
  exit 1
fi
if [ "${P1B_STRING_BEFORE}" != "${P1B_STRING_AFTER}" ]; then
  echo "FAIL: an unchanged redeploy UPDATED NoEchoStringConsumer, the reader of a parameter declared NoEcho \"true\" (the string form) (go-to-k/cdkd#4824)" >&2
  exit 1
fi
if [ "${P1B_BEFORE}" != "${P1B_AFTER}" ] || [ "${P1B_SPLIT_BEFORE}" != "${P1B_SPLIT_AFTER}" ]; then
  echo "FAIL: an unchanged redeploy UPDATED a NoEcho reader -- the readback did not confirm the value AWS holds (issue #4043)" >&2
  exit 1
fi
echo "    OK: the unchanged redeploy updated neither NoEcho reader"
set +e
DIFF_OUT_P1B=$(env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --fail 2>&1)
DIFF_RC_P1B=$?
set -e
if [[ "${DIFF_OUT_P1B}" == *"${TOKEN}"* ]]; then
  echo "FAIL: the Phase 1b 'cdkd diff' output carries the NoEcho value in plaintext" >&2
  exit 1
fi
if [[ "${DIFF_OUT_P1B}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 1b 'cdkd diff' output carries the value of a parameter declared NoEcho \"true\" (the string form) in plaintext (go-to-k/cdkd#4824)" >&2
  exit 1
fi
assert_no_split_piece "the Phase 1b 'cdkd diff' output" "${DIFF_OUT_P1B}"
if [ "${DIFF_RC_P1B}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --fail' exited ${DIFF_RC_P1B} on the unchanged stack -- a masked NoEcho reader diffs as a change (issue #4043)" >&2
  diag_output "${DIFF_OUT_P1B}"
  exit 1
fi
echo "    OK: cdkd diff --fail exits 0 on the unchanged stack"

echo "==> Phase 1c: a planted legacy alias spelling a previous short NoEcho value (go-to-k/cdkd#4723)"
# `z` is no hex digit, so this never equals today's `q<hex>` value; it is also under the
# 4-character containment floor.
OLD_SHORT="qzz"
PLANTED_ALIAS="short-${OLD_SHORT}-probe"
P1C_ORIGINAL=$(mktemp)
P1C_PLANTED=$(mktemp)
P1C_JSON=$(mktemp)
P1C_JSON_ERR=$(mktemp)
SCRATCH_FILES+=("${P1C_ORIGINAL}" "${P1C_PLANTED}" "${P1C_JSON}" "${P1C_JSON_ERR}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${P1C_ORIGINAL}" --region "${REGION}" --quiet
# Use files, not a pipe into `aws s3 cp -`: a jq failure mid-pipe would upload an EMPTY state
# object.
jq --arg k "${PLANTED_ALIAS}" \
  '.outputs[$k] = .outputs.NoEchoShortAliasProbe | .exportNames = ((.exportNames // []) + [$k])' \
  "${P1C_ORIGINAL}" >"${P1C_PLANTED}"
if [ "$(jq -r --arg k "${PLANTED_ALIAS}" '(.outputs[$k] == "short-alias-probe-value") and (.exportNames | index($k) != null)' "${P1C_PLANTED}" 2>/dev/null)" != "true" ]; then
  echo "FAIL: premise: the planted state document does not hold the legacy alias in outputs and exportNames" >&2
  exit 1
fi
aws s3 cp "${P1C_PLANTED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --quiet
if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -r --arg k "${PLANTED_ALIAS}" '.outputs | has($k)')" != "true" ]; then
  echo "FAIL: premise: the planted legacy alias did not land in state.json" >&2
  exit 1
fi
set +e
DIFF_OUT_P1C=$(env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" 2>&1)
DIFF_RC_P1C=$?
env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --json >"${P1C_JSON}" 2>"${P1C_JSON_ERR}"
DIFF_JSON_RC_P1C=$?
SCRUB_OUT_P1C=$(env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --dry-run --fail 2>&1)
SCRUB_RC_P1C=$?
set -e
# Restore before asserting, so a failed assertion leaves no planted alias behind.
aws s3 cp "${P1C_ORIGINAL}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --quiet
if [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -r --arg k "${PLANTED_ALIAS}" '.outputs | has($k)')" != "false" ]; then
  echo "FAIL: the original state.json was not restored after Phase 1c" >&2
  exit 1
fi
P1C_ORIGINAL=""
if grep -qE "(^|[^A-Za-z0-9])${SHORT_TOKEN}([^A-Za-z0-9]|$)" <<< "${SCRUB_OUT_P1C}" \
  || grep -qE "(^|[^A-Za-z0-9])${OLD_SHORT}([^A-Za-z0-9]|$)" <<< "${SCRUB_OUT_P1C}" \
  || [[ "${SCRUB_OUT_P1C}" == *"${TOKEN}"* ]] || [[ "${SCRUB_OUT_P1C}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 1c 'cdkd scrub' output carries a NoEcho value in plaintext (issue #4043)" >&2
  exit 1
fi
if [ "${SCRUB_RC_P1C}" -ne 1 ]; then
  echo "FAIL: 'cdkd scrub --dry-run --fail' exited ${SCRUB_RC_P1C} over the planted legacy alias (expected 1: a key the deploy would not publish) (issue #4043 Phase C)" >&2
  diag_output "${SCRUB_OUT_P1C}"
  exit 1
fi
# A crash also exits 1, so the finding line is the positive sentinel.
if ! grep -qE "the template no longer declares would be dropped|may be a live export alias" <<< "${SCRUB_OUT_P1C}"; then
  echo "FAIL: 'cdkd scrub --dry-run --fail' exited 1 over the planted legacy alias without reporting it as a key to drop (issue #4043 Phase C)" >&2
  diag_output "${SCRUB_OUT_P1C}"
  exit 1
fi
echo "    OK: cdkd scrub --dry-run --fail reports the planted alias (exit 1), printing no value"
if [ "${DIFF_RC_P1C}" -ne 0 ] || [ "${DIFF_JSON_RC_P1C}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff' over the planted alias exited ${DIFF_RC_P1C} (human) / ${DIFF_JSON_RC_P1C} (--json)" >&2
  diag_output "${DIFF_OUT_P1C}"
  exit 1
fi
if [[ "${DIFF_OUT_P1C}" == *"${OLD_SHORT}"* ]] || grep -qF -- "${OLD_SHORT}" "${P1C_JSON}" "${P1C_JSON_ERR}"; then
  echo "FAIL: 'cdkd diff' prints the previous NoEcho value inside the planted alias's name (go-to-k/cdkd#4723)" >&2
  exit 1
fi
if [[ "${DIFF_OUT_P1C}" == *"${TOKEN}"* ]] || [[ "${DIFF_OUT_P1C}" == *"${STRING_TOKEN}"* ]] || grep -qF -- "${TOKEN}" "${P1C_JSON}" "${P1C_JSON_ERR}" || grep -qF -- "${STRING_TOKEN}" "${P1C_JSON}" "${P1C_JSON_ERR}"; then
  echo "FAIL: the Phase 1c 'cdkd diff' output carries the NoEcho value in plaintext" >&2
  exit 1
fi
P1C_ROWS=$(jq -c '[.. | objects | select(has("outputChanges")) | .outputChanges[] | select(.changeType == "REMOVE")]' "${P1C_JSON}" 2>/dev/null || echo "unparsable")
if [ "$(jq -r 'length' <<< "${P1C_ROWS}" 2>/dev/null)" != "1" ] ||
  [ "$(jq -r '.[0].nameRedacted == true and .[0].name == "<name withheld: contains a secret>"' <<< "${P1C_ROWS}" 2>/dev/null)" != "true" ]; then
  echo "FAIL: 'cdkd diff --json' does not report exactly one REMOVE row for the planted alias with its name withheld (got ${P1C_ROWS}; go-to-k/cdkd#4723)" >&2
  exit 1
fi
if [[ "${DIFF_OUT_P1C}" != *"<name withheld: contains a secret>"* ]]; then
  echo "FAIL: the human 'cdkd diff' output shows no withheld Outputs row for the planted alias (go-to-k/cdkd#4723)" >&2
  diag_output "${DIFF_OUT_P1C}"
  exit 1
fi
echo "    OK: the planted legacy alias is reported as a REMOVE with its name withheld, human and --json; state restored"
DRIFT_JSON_P1B=$(mktemp)
DRIFT_ERR_P1B=$(mktemp)
SCRATCH_FILES+=("${DRIFT_JSON_P1B}" "${DRIFT_ERR_P1B}")
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON_P1B}" 2>"${DRIFT_ERR_P1B}"
DRIFT_RC_P1B=$?
set -e
if grep -qF -- "${TOKEN}" "${DRIFT_JSON_P1B}" "${DRIFT_ERR_P1B}" || grep -qF -- "${STRING_TOKEN}" "${DRIFT_JSON_P1B}" "${DRIFT_ERR_P1B}"; then
  echo "FAIL: the Phase 1b 'cdkd drift' output carries the NoEcho value in plaintext (issue #4043)" >&2
  exit 1
fi
assert_no_split_piece "the Phase 1b 'cdkd drift' output" "$(cat "${DRIFT_JSON_P1B}" "${DRIFT_ERR_P1B}")"
P1B_BUCKET=$(jq -r '[.[] | .notCompared[]? | select(.logicalId == "NoEchoConsumer" and .cause == "noEchoParameter")] | length' "${DRIFT_JSON_P1B}" 2>/dev/null || echo "unparsable")
P1B_DRIFTED=$(jq -r '[.[] | .drifted[]? | select(.logicalId == "NoEchoConsumer")] | length' "${DRIFT_JSON_P1B}" 2>/dev/null || echo "unparsable")
if [ "${P1B_BUCKET}" != "1" ] || [ "${P1B_DRIFTED}" != "0" ]; then
  echo "FAIL: cdkd drift does not report NoEchoConsumer under noEchoParameter (bucketed ${P1B_BUCKET}, drifted ${P1B_DRIFTED}; issue #4043)" >&2
  diag_output "$(cat "${DRIFT_JSON_P1B}" "${DRIFT_ERR_P1B}")"
  exit 1
fi
if [ "${DRIFT_RC_P1B}" -ne 0 ]; then
  echo "FAIL: cdkd drift exited ${DRIFT_RC_P1B}, not 0, on the unchanged stack (issue #4043)" >&2
  diag_output "$(cat "${DRIFT_JSON_P1B}" "${DRIFT_ERR_P1B}")"
  exit 1
fi
echo "    OK: cdkd drift exits 0 and reports NoEchoConsumer's marked leaf under noEchoParameter"

echo "==> Phase 1d: cdkd scrub --dry-run --fail on the v11 stack"
set +e
SCRUB_OUT_P1D=$(env -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --dry-run --fail 2>&1)
P1D_RC=$?
set -e
if [[ "${SCRUB_OUT_P1D}" == *"${TOKEN}"* ]] || [[ "${SCRUB_OUT_P1D}" == *"${ALIAS_TOKEN}"* ]] \
  || grep -qE "(^|[^A-Za-z0-9])${SHORT_TOKEN}([^A-Za-z0-9]|$)" <<< "${SCRUB_OUT_P1D}"; then
  echo "FAIL: the Phase 1d 'cdkd scrub' output carries a NoEcho value in plaintext (issue #4043)" >&2
  exit 1
fi
assert_no_split_piece "the Phase 1d 'cdkd scrub' output" "${SCRUB_OUT_P1D}"
if [ "${P1D_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd scrub --dry-run --fail' exited ${P1D_RC} on a stack a v11 deploy just wrote -- scrub's NoEcho arm disagrees with the deploy's (issue #4043 Phase C)" >&2
  diag_output "${SCRUB_OUT_P1D}"
  exit 1
fi
echo "    OK: cdkd scrub --dry-run --fail exits 0 on the v11 stack"

echo "==> Phase 2: probe deploy whose SSM Tier is the NoEcho value, which SSM rejects quoting it"
assert_gone "premise: ${REJECT_NAME} already exists before its probe deploy" \
  aws ssm get-parameter --name "${REJECT_NAME}" --region "${REGION}"
set +e
DEPLOY_OUT_P2=$(CDKD_TEST_NOECHO_REJECT=true env -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1)
P2_RC=$?
set -e
# aws-cdk-lib's synth-time validator warns with the template's Default value; exclude only those
# exact line shapes.
P2_CDKD_OUT=$(grep -vE \
  -e "^(.*\[AppExecutor\] )?WARNING Tier: '.*' is not one of \[.*\] \(CloudFormation Validate\)$" \
  -e "^(.*\[AppExecutor\] )?WARNING Parameters/NoEchoToken/Default: .* is not one of the allowed values for property 'Tier' when resolved at Resources/NoEchoReject/Properties/Tier \(CloudFormation Validate\)$" \
  <<< "${DEPLOY_OUT_P2}" || true)
if [[ "${P2_CDKD_OUT}" == *"${TOKEN}"* ]] || [[ "${P2_CDKD_OUT}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 2 deploy output carries the NoEcho value in plaintext (issue #1998); the lines, value masked:" >&2
  while IFS= read -r p2_line; do
    if [[ "${p2_line}" == *"${TOKEN}"* || "${p2_line}" == *"${STRING_TOKEN}"* ]]; then
      p2_line="${p2_line//${TOKEN}/<NOECHO>}"
      printf '    %s\n' "${p2_line//${STRING_TOKEN}/<NOECHO>}" >&2
    fi
  done <<< "${P2_CDKD_OUT}"
  exit 1
fi
assert_no_split_piece "the Phase 2 deploy output" "${DEPLOY_OUT_P2}"
if [ "${P2_RC}" -eq 0 ]; then
  echo "FAIL: premise: the Phase 2 deploy exited 0 -- SSM accepted the NoEcho value as a Tier, so nothing was quoted back" >&2
  diag_output "${P2_CDKD_OUT}"
  exit 1
fi
REJECTION_RE='failed to satisfy constraint'
# Match against the FILTERED text, so a filter that drops cdkd's lines fails here instead of
# passing the leak check.
P2_REJECTION_LINE=$(grep -F 'Failed to create SSM parameter NoEchoReject' <<< "${P2_CDKD_OUT}" \
  | grep -m1 -iE "${REJECTION_RE}" || true)
if [ -z "${P2_REJECTION_LINE}" ]; then
  echo "FAIL: premise: the Phase 2 deploy failed, but not with SSM's Tier validation rejection -- this arm did not run" >&2
  diag_output "${P2_CDKD_OUT}"
  exit 1
fi
if [[ "${P2_REJECTION_LINE}" != *"***"* ]]; then
  echo "FAIL: premise: SSM's Tier validation rejection carries no masked value -- AWS no longer quotes the value, so this arm needs another vehicle" >&2
  exit 1
fi
echo "    OK: the rejection AWS quoted the value in is printed masked"
assert_gone "${REJECT_NAME} exists after its rejected create" \
  aws ssm get-parameter --name "${REJECT_NAME}" --region "${REGION}"
# With --verbose there is no "Re-run with --verbose" suffix, so the error class ends the JSON
# string.
CLASS_ONLY_RE="Failed to create SSM parameter NoEchoReject: [A-Za-z0-9]+\\.\""
EVENT_KEYS=$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${STATE_PREFIX}deployments/" --output json | jq -r '.Contents // [] | .[].Key')
EVENTS_SCANNED=0
EVENTS_REJECTION=0
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  EVENT_FILE=$(mktemp)
  SCRATCH_FILES+=("${EVENT_FILE}")
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" "${EVENT_FILE}" --quiet
  EVENTS_SCANNED=$((EVENTS_SCANNED + 1))
  if grep -qF -- "${TOKEN}" "${EVENT_FILE}" || grep -qF -- "${STRING_TOKEN}" "${EVENT_FILE}"; then
    echo "FAIL: deployment events object ${event_key} carries the NoEcho value in plaintext (issue #1998)" >&2
    exit 1
  fi
  if grep -qF -- "${ALIAS_TOKEN}" "${EVENT_FILE}" || grep -qF -- "${ALIAS_ENCODING}" "${EVENT_FILE}"; then
    echo "FAIL: deployment events object ${event_key} carries the NoEcho alias value or its encoding (issue #4043)" >&2
    exit 1
  fi
  assert_no_split_piece "deployment events object ${event_key}" "$(cat "${EVENT_FILE}")"
  if grep -F 'Failed to create SSM parameter NoEchoReject' "${EVENT_FILE}" | grep -iE "${REJECTION_RE}" >/dev/null; then
    echo "FAIL: deployment events object ${event_key} persists SSM's rejection text for NoEchoReject; the thrown message must name the error class only (go-to-k/cdkd#2319)" >&2
    exit 1
  fi
  if grep -qE -- "${CLASS_ONLY_RE}" "${EVENT_FILE}"; then
    EVENTS_REJECTION=$((EVENTS_REJECTION + 1))
  fi
done <<< "${EVENT_KEYS}"
if [ "${EVENTS_SCANNED}" -lt 2 ]; then
  echo "FAIL: the deployment-events scan read ${EVENTS_SCANNED} object(s) under ${STATE_PREFIX}deployments/, fewer than the index plus one run stream -- the negative above passes for free" >&2
  exit 1
fi
if [ "${EVENTS_REJECTION}" -lt 1 ]; then
  echo "FAIL: no deployment-events object carries the Tier validation rejection as 'Failed to create SSM parameter NoEchoReject: <ErrorClass>.' -- the failed resource's event was not among what the scan read, or its message is not class-only (go-to-k/cdkd#2319)" >&2
  exit 1
fi
echo "    OK: no deployment-events object carries the value (${EVENTS_SCANNED} objects, ${EVENTS_REJECTION} with the rejection)"

gen_rb_token() { # gen_rb_token <label>
  local t
  t="cdkd-noecho-$1-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  if [ "${#t}" -lt 20 ]; then
    echo "FAIL: premise: could not generate the Phase $1 NoEcho value" >&2
    exit 1
  fi
  printf '%s' "${t}"
}
consumer_field() { # consumer_field <Value|Description>
  if [ "$1" = Value ]; then
    aws ssm get-parameter --name "${CONSUMER_NAME}" --region "${REGION}" \
      --query 'Parameter.Value' --output text || return 1
  else
    # GetParameter returns no Description; DescribeParameters does.
    aws ssm describe-parameters --region "${REGION}" \
      --parameter-filters "Key=Name,Option=Equals,Values=${CONSUMER_NAME}" \
      --query 'Parameters[0].Description' --output text || return 1
  fi
}
assert_noecho_rollback_kept() {
  # <journal>: `gone` after `cdkd rollback`, `failed-only` after automatic rollback.
  # <min-reverted> counts revert events so far.
  local phase="$1" tok="$2" out="$3" min_reverted="$4" journal="$5" value description state leaf event_keys scanned=0 reverted=0 journal_body
  if [[ "${out}" == *"${tok}"* ]] || [[ "${out}" == *"${TOKEN}"* ]]; then
    echo "FAIL: the Phase ${phase} rollback output carries a NoEcho value in plaintext (issue #4043)" >&2
    exit 1
  fi
  if ! grep -qF 'Rollback: NoEchoConsumer restored successfully' <<< "${out}"; then
    echo "FAIL: premise: the Phase ${phase} rollback printed no 'NoEchoConsumer restored successfully' line -- the revert arm did not run" >&2
    diag_output "${out}"
    exit 1
  fi
  if grep -qF 'redaction mask' <<< "${out}"; then
    echo "FAIL: the Phase ${phase} rollback refused a masked baseline (issue #4043 Phase C)" >&2
    diag_output "${out}"
    exit 1
  fi
  value=$(consumer_field Value) || { echo "FAIL: could not read ${CONSUMER_NAME}" >&2; exit 1; }
  if [ "${value}" != "token-${tok}" ]; then
    if [[ "${value}" == *'***'* ]]; then
      echo "FAIL: the Phase ${phase} rollback wrote the mask to NoEchoConsumer (issue #4043 Phase C)" >&2
    else
      echo "FAIL: NoEchoConsumer no longer holds the value AWS held before the Phase ${phase} rollback (issue #4043 Phase C)" >&2
    fi
    exit 1
  fi
  description=$(consumer_field Description) || { echo "FAIL: could not read ${CONSUMER_NAME}" >&2; exit 1; }
  if [ "${description}" != 'noecho-consumer' ]; then
    echo "FAIL: the Phase ${phase} rollback did not restore NoEchoConsumer's Description (got '${description}') -- the revert's update did not run" >&2
    exit 1
  fi
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
  if [[ "${state}" == *"${tok}"* ]] || [[ "${state}" == *"${TOKEN}"* ]]; then
    echo "FAIL: state.json after the Phase ${phase} rollback carries a NoEcho value (issue #4043 Phase C)" >&2
    exit 1
  fi
  leaf=$(jq -c '[.resources.NoEchoConsumer.properties.Value, (.resources.NoEchoConsumer.noEchoLeaves // [] | index([["Value"]]) != null)]' <<< "${state}")
  if [ "${leaf}" != '["***",true]' ]; then
    echo "FAIL: state.json after the Phase ${phase} rollback does not hold *** at NoEchoConsumer.Value named in noEchoLeaves (got ${leaf})" >&2
    exit 1
  fi
  if [ "${journal}" = gone ]; then
    if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"; then
      echo "FAIL: the rollback journal survived the clean Phase ${phase} rollback" >&2
      exit 1
    fi
  else
    if ! grep -qF 'NoEchoFailingQueue (AWS::SQS::Queue): the failed CREATE recorded no physical id' <<< "${out}"; then
      echo "FAIL: premise: the Phase ${phase} deploy did not name NoEchoFailingQueue's failed CREATE as having no physical id -- the clean rollback did not keep a failed-only journal; its NoEchoFailingQueue lines, values masked:" >&2
      while IFS= read -r p2_line; do
        if [[ "${p2_line}" == *NoEchoFailingQueue* ]]; then
          p2_line="${p2_line//${TOKEN}/<NOECHO>}"
          printf '    %s\n' "${p2_line//${tok}/<NOECHO>}" >&2
        fi
      done <<< "${out}"
      exit 1
    fi
    journal_body=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}rollback-journal.json" - --region "${REGION}") || {
      echo "FAIL: the Phase ${phase} clean rollback kept no failed-only journal" >&2
      exit 1
    }
    if [[ "${journal_body}" == *"${tok}"* ]] || [[ "${journal_body}" == *"${TOKEN}"* ]]; then
      echo "FAIL: the Phase ${phase} failed-only journal carries a NoEcho value in plaintext (issue #4043)" >&2
      exit 1
    fi
    if [ "$(jq -c '[.segments[] | {o: (.operations | length), f: [.failedOperations[]?.logicalId]}]' <<< "${journal_body}")" != '[{"o":0,"f":["NoEchoFailingQueue"]}]' ]; then
      echo "FAIL: the Phase ${phase} journal is not one failed-only segment for NoEchoFailingQueue" >&2
      exit 1
    fi
  fi
  event_keys=$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
    --prefix "${STATE_PREFIX}deployments/" --output json | jq -r '.Contents // [] | .[].Key') || return 1
  while IFS= read -r event_key || [ -n "${event_key}" ]; do
    [ -n "${event_key}" ] || continue
    EVENT_FILE=$(mktemp)
    SCRATCH_FILES+=("${EVENT_FILE}")
    aws s3 cp "s3://${STATE_BUCKET}/${event_key}" "${EVENT_FILE}" --quiet
    scanned=$((scanned + 1))
    if grep -qF -- "${tok}" "${EVENT_FILE}" || grep -qF -- "${TOKEN}" "${EVENT_FILE}"; then
      echo "FAIL: deployment events object ${event_key} carries a NoEcho value after the Phase ${phase} rollback (issue #4043 Phase C)" >&2
      exit 1
    fi
    if grep -F '"ROLLBACK_RESOURCE_SUCCEEDED"' "${EVENT_FILE}" | grep -F '"NoEchoConsumer"' >/dev/null; then
      reverted=$((reverted + 1))
    fi
  done <<< "${event_keys}"
  if [ "${reverted}" -lt "${min_reverted}" ]; then
    echo "FAIL: fewer than ${min_reverted} deployment-events object(s) (of ${scanned}) record NoEchoConsumer's ROLLBACK_RESOURCE_SUCCEEDED -- the scan did not read the Phase ${phase} rollback's stream" >&2
    exit 1
  fi
  echo "    OK: Phase ${phase}: the rollback kept NoEchoConsumer's value as AWS holds it and restored its Description; state holds ***; no event carries a value (${scanned} objects)"
}
assert_noecho_failed_deploy() {
  local phase="$1" tok="$2" out="$3" rc="$4"
  if [[ "${out}" == *"${tok}"* ]] || [[ "${out}" == *"${TOKEN}"* ]]; then
    echo "FAIL: the Phase ${phase} deploy output carries a NoEcho value in plaintext (issue #4043)" >&2
    exit 1
  fi
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: premise: the Phase ${phase} deploy exited 0 -- NoEchoFailingQueue did not fail, so nothing is left to roll back" >&2
    exit 1
  fi
  if ! grep -qF 'NoEchoFailingQueue' <<< "${out}"; then
    echo "FAIL: premise: the Phase ${phase} deploy failed, but its output never names NoEchoFailingQueue -- it failed for another reason" >&2
    diag_output "${out}"
    exit 1
  fi
}

echo "==> Phase 2j: a rejected create whose error quotes the NoEcho value as JSON (go-to-k/cdkd#9431)"
# A 3-character value is searched for with the quote before it: alone, it could stand in a random id.
for QUOTED_TOKEN in "CdkdQuoted\"$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')\\Zq" "Z$(od -An -N1 -tx1 /dev/urandom | tr -d ' \n')"; do
QUOTED_BEFORE=""
[ "${#QUOTED_TOKEN}" -gt 3 ] || QUOTED_BEFORE='"'
QUOTED_ONCE=$(jq -Rr '@json | .[1:-1]' <<< "${QUOTED_TOKEN}")
QUOTED_TWICE=$(jq -Rr '@json | .[1:-1]' <<< "${QUOTED_ONCE}")
if [ "${#QUOTED_TOKEN}" -lt 3 ] || { [ -z "${QUOTED_BEFORE}" ] && { [ "${QUOTED_ONCE}" = "${QUOTED_TOKEN}" ] || [ "${QUOTED_TWICE}" = "${QUOTED_ONCE}" ]; }; }; then
  echo "FAIL: premise: Phase 2j: JSON does not respell the generated NoEcho value" >&2
  exit 1
fi
assert_no_quoted_token() { # usage: assert_no_quoted_token <what> <text>
  local spelling
  for spelling in "${QUOTED_TOKEN}" "${QUOTED_ONCE}" "${QUOTED_TWICE}"; do
    if [[ "$2" == *"${QUOTED_BEFORE}${spelling}"* ]]; then
      echo "FAIL: Phase 2j: $1 carries the NoEcho value in plaintext or in its JSON spelling (go-to-k/cdkd#9431)" >&2
      exit 1
    fi
  done
}
P2J_KEYS_BEFORE=$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${STATE_PREFIX}deployments/" --output json | jq -r '.Contents // [] | .[].Key')
P2J_RC=0
DEPLOY_OUT_P2J=$(CDKD_TEST_NOECHO_JSON=true CDKD_TEST_NOECHO_QUOTED_TOKEN="${QUOTED_TOKEN}" \
  env -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1) || P2J_RC=$?
assert_no_quoted_token "the deploy output" "${DEPLOY_OUT_P2J}"
if [ "${P2J_RC}" -eq 0 ]; then
  echo "FAIL: premise: the Phase 2j deploy exited 0 -- SQS accepted the policy" >&2
  exit 1
fi
if ! grep -F 'deadLetterTargetArn' <<< "${DEPLOY_OUT_P2J}" | grep -F 'RedrivePolicy is invalid' | grep -F '***' >/dev/null; then
  echo "FAIL: premise: no masked SQS rejection quoting the policy -- this arm needs another vehicle" >&2
  diag_output "${DEPLOY_OUT_P2J}"
  exit 1
fi
P2J_FAILED_EVENTS=0
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  grep -qxF -- "${event_key}" <<< "${P2J_KEYS_BEFORE}" && continue
  EVENT_FILE=$(mktemp)
  SCRATCH_FILES+=("${EVENT_FILE}")
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" "${EVENT_FILE}" --quiet
  assert_no_quoted_token "deployment events object ${event_key}" "$(cat "${EVENT_FILE}")"
  if grep -F 'RESOURCE_FAILED' "${EVENT_FILE}" | grep -F 'NoEchoJsonReject' >/dev/null; then
    P2J_FAILED_EVENTS=$((P2J_FAILED_EVENTS + 1))
  fi
done <<< "$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${STATE_PREFIX}deployments/" --output json | jq -r '.Contents // [] | .[].Key')"
if [ "${P2J_FAILED_EVENTS}" -lt 1 ]; then
  echo "FAIL: Phase 2j: no new deployment events object records the failure of NoEchoJsonReject -- the scan passes for free" >&2
  exit 1
fi
echo "    OK: the policy SQS quoted as JSON is printed and stored without the ${#QUOTED_TOKEN}-character NoEcho value"
done

echo "==> Phase 2b: --no-rollback deploy changing the NoEcho value fails; cdkd rollback"
TOKEN_RB="$(gen_rb_token rb)"
set +e
DEPLOY_OUT_P2B=$(CDKD_TEST_NOECHO_TOKEN="${TOKEN_RB}" CDKD_TEST_NOECHO_FAIL=true \
  env -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback \
  --yes 2>&1)
P2B_RC=$?
set -e
assert_noecho_failed_deploy 2b "${TOKEN_RB}" "${DEPLOY_OUT_P2B}" "${P2B_RC}"
if [ "$(consumer_field Value)" != "token-${TOKEN_RB}" ] \
  || [ "$(consumer_field Description)" != 'noecho-consumer-failing' ]; then
  echo "FAIL: premise: NoEchoConsumer does not hold the Phase 2b value and Description after the failed deploy -- the update did not run before the failure" >&2
  exit 1
fi
P2B_JOURNAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}rollback-journal.json" - --region "${REGION}") || {
  echo "FAIL: premise: no rollback journal after the --no-rollback deploy" >&2
  exit 1
}
if ! grep -qF '"NoEchoConsumer"' <<< "${P2B_JOURNAL}"; then
  echo "FAIL: premise: the rollback journal does not record NoEchoConsumer's update" >&2
  exit 1
fi
if [[ "${P2B_JOURNAL}" == *"${TOKEN_RB}"* ]] || [[ "${P2B_JOURNAL}" == *"${TOKEN}"* ]]; then
  echo "FAIL: the rollback journal carries a NoEcho value in plaintext (issue #4043)" >&2
  exit 1
fi
set +e
ROLLBACK_OUT_P2B=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
P2B_ROLLBACK_RC=$?
set -e
if [ "${P2B_ROLLBACK_RC}" -ne 0 ]; then
  if [[ "${ROLLBACK_OUT_P2B}" != *"${TOKEN_RB}"* ]] && [[ "${ROLLBACK_OUT_P2B}" != *"${TOKEN}"* ]]; then
    diag_output "${ROLLBACK_OUT_P2B}"
  fi
  echo "FAIL: cdkd rollback exited ${P2B_ROLLBACK_RC} -- the marked NoEcho leaf was not read back (issue #4043 Phase C)" >&2
  exit 1
fi
assert_noecho_rollback_kept 2b "${TOKEN_RB}" "${ROLLBACK_OUT_P2B}" 1 gone

echo "==> Phase 2c: the same failure under the deploy's automatic rollback"
TOKEN_RB2="$(gen_rb_token rb2)"
set +e
DEPLOY_OUT_P2C=$(CDKD_TEST_NOECHO_TOKEN="${TOKEN_RB2}" CDKD_TEST_NOECHO_FAIL=true \
  env -u CDKD_TEST_NOECHO_RENAME node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1)
P2C_RC=$?
set -e
assert_noecho_failed_deploy 2c "${TOKEN_RB2}" "${DEPLOY_OUT_P2C}" "${P2C_RC}"
if [[ "${DEPLOY_OUT_P2C}" == *"${TOKEN_RB}"* ]]; then
  echo "FAIL: the Phase 2c deploy output carries the Phase 2b NoEcho value in plaintext (issue #4043)" >&2
  exit 1
fi
assert_noecho_rollback_kept 2c "${TOKEN_RB2}" "${DEPLOY_OUT_P2C}" 2 failed-only

echo "==> Phase 2b/2c: no object version under the stack's prefix carries a NoEcho value"
P2_VERSION_ROWS=$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
  --prefix "${STATE_PREFIX}" --output json \
  | jq -r '.Versions // [] | .[] | "\(.Key)\t\(.VersionId)\t\(.IsLatest)"')
P2_VERSIONS_SCANNED=0
P2_NONCURRENT_STATE=0
while IFS=$'\t' read -r version_key version_id version_latest || [ -n "${version_key}" ]; do
  [ -n "${version_key}" ] || continue
  VERSION_FILE=$(mktemp)
  SCRATCH_FILES+=("${VERSION_FILE}")
  aws s3api get-object --bucket "${STATE_BUCKET}" --key "${version_key}" \
    --version-id "${version_id}" "${VERSION_FILE}" >/dev/null
  P2_VERSIONS_SCANNED=$((P2_VERSIONS_SCANNED + 1))
  if [ "${version_key}" = "${STATE_PREFIX}state.json" ] && [ "${version_latest}" = "false" ]; then
    P2_NONCURRENT_STATE=$((P2_NONCURRENT_STATE + 1))
  fi
  if grep -qF -- "${TOKEN_RB}" "${VERSION_FILE}" || grep -qF -- "${TOKEN_RB2}" "${VERSION_FILE}" \
    || grep -qF -- "${TOKEN}" "${VERSION_FILE}" || grep -qF -- "${STRING_TOKEN}" "${VERSION_FILE}"; then
    echo "FAIL: an object version of ${version_key} carries a NoEcho value in plaintext (issue #4043)" >&2
    exit 1
  fi
done < <(printf '%s\n' "${P2_VERSION_ROWS}")
# Floor on NONCURRENT state.json versions: current objects alone would satisfy any total floor.
if [ "${P2_NONCURRENT_STATE}" -lt 2 ]; then
  echo "FAIL: the version scan read ${P2_NONCURRENT_STATE} noncurrent state.json version(s) under ${STATE_PREFIX} (${P2_VERSIONS_SCANNED} versions in all) -- the negative above did not reach what the rollbacks wrote" >&2
  exit 1
fi
echo "    OK: no object version under the stack's prefix carries a NoEcho value (${P2_VERSIONS_SCANNED} versions)"

# Must run before Phase 3, while state still holds the literal name, so the diff has a real
# TopicName change.
echo "==> Phase 3a: cdkd diff (human --verbose, and --json --fail) over the pending rename"
set +e
DIFF_OUT_P3A=$(CDKD_TEST_NOECHO_RENAME=true env -u CDKD_TEST_NOECHO_REJECT \
  node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose 2>&1)
DIFF_RC_P3A=$?
DIFF_JSON_ERR=$(mktemp)
SCRATCH_FILES+=("${DIFF_JSON_ERR}")
DIFF_JSON_P3A=$(CDKD_TEST_NOECHO_RENAME=true env -u CDKD_TEST_NOECHO_REJECT \
  node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --json \
  --fail 2>"${DIFF_JSON_ERR}")
DIFF_JSON_RC_P3A=$?
set -e
DIFF_JSON_STDERR_P3A=$(cat "${DIFF_JSON_ERR}")
if [[ "${DIFF_OUT_P3A}" == *"${TOKEN}"* ]] || [[ "${DIFF_OUT_P3A}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 3a 'cdkd diff --verbose' output carries the NoEcho value in plaintext (issue #4049)" >&2
  exit 1
fi
if [[ "${DIFF_JSON_P3A}${DIFF_JSON_STDERR_P3A}" == *"${TOKEN}"* ]] || [[ "${DIFF_JSON_P3A}${DIFF_JSON_STDERR_P3A}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 3a 'cdkd diff --json' output carries the NoEcho value in plaintext (issue #4049)" >&2
  exit 1
fi
if [[ "${DIFF_OUT_P3A}" != *'Resolved Fn::Split: split by ","'* ]]; then
  echo "FAIL: premise: 'cdkd diff --verbose' logged no 'Resolved Fn::Split' line -- the split arm did not run on the diff" >&2
  diag_output "${DIFF_OUT_P3A}"
  exit 1
fi
assert_no_split_piece "the Phase 3a 'cdkd diff' output" "${DIFF_OUT_P3A}${DIFF_JSON_P3A}${DIFF_JSON_STDERR_P3A}"
if [ "${DIFF_RC_P3A}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --verbose' exited ${DIFF_RC_P3A}, not 0" >&2
  diag_output "${DIFF_OUT_P3A}"
  exit 1
fi
if [ "${DIFF_JSON_RC_P3A}" -ne 1 ]; then
  echo "FAIL: 'cdkd diff --json --fail' exited ${DIFF_JSON_RC_P3A}, not 1 -- the pending rename was not reported as a change" >&2
  diag_output "${DIFF_JSON_STDERR_P3A}"
  exit 1
fi
RENAMED_ROW='  [~] NoEchoRenamed (AWS::SNS::Topic)'
if [[ "${DIFF_OUT_P3A}" != *"${RENAMED_ROW}"* ]]; then
  echo "FAIL: premise: 'cdkd diff' printed no UPDATE row for NoEchoRenamed -- this arm did not run" >&2
  diag_output "${DIFF_OUT_P3A}"
  exit 1
fi
# --verbose prefixes each line with a colored timestamp and level; strip both before anchoring on
# row indent.
RENAMED_BLOCK=$(awk -v hdr="${RENAMED_ROW}" '
  {
    gsub(/\033\[[0-9;]*m/, "")
    sub(/^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9:.]*Z (DEBUG|INFO |WARN |ERROR) /, "")
  }
  index($0, hdr) == 1 { inside = 1; print; next }
  inside && /^  \[/ { exit }
  inside { print }
' <<< "${DIFF_OUT_P3A}")
if [[ "${RENAMED_BLOCK}" != *'(previous NoEcho value)'* ]] \
  || [[ "${RENAMED_BLOCK}" != *'new: "***"'* ]]; then
  echo "FAIL: the NoEchoRenamed row does not print its old side as the placeholder and its new side as the mask (issue #4043)" >&2
  diag_output "${RENAMED_BLOCK:-<no NoEchoRenamed row block>}"
  exit 1
fi
DIFF_REPLACE_LINE=$(grep -m1 -F 'Property TopicName of AWS::SNS::Topic requires replacement (from ' <<< "${DIFF_OUT_P3A}" || true)
if [ -z "${DIFF_REPLACE_LINE}" ] || [[ "${DIFF_REPLACE_LINE}" != *'***'* ]]; then
  echo "FAIL: 'cdkd diff --verbose' does not print a masked 'requires replacement' line for NoEchoRenamed (issue #4049)" >&2
  diag_output "$(grep -F 'requires replacement' <<< "${DIFF_OUT_P3A}" || true)"
  exit 1
fi
JSON_ROW=$(jq -c '
  [.[] | .changes[] | select(.logicalId == "NoEchoRenamed") | .propertyChanges[]?
   | select(.path == "TopicName" and .oldValue == "(previous NoEcho value)" and .newValue == "***")] | length
' <<< "${DIFF_JSON_P3A}" 2>/dev/null || echo "unparsable")
if [ "${JSON_ROW}" != "1" ]; then
  echo "FAIL: the --json payload does not carry NoEchoRenamed's TopicName change masked (issue #4049; got ${JSON_ROW})" >&2
  diag_output "${DIFF_JSON_P3A}"
  exit 1
fi
if [[ "${DIFF_JSON_P3A}${DIFF_JSON_STDERR_P3A}${DIFF_OUT_P3A}" == *"omitting the Outputs section"* ]] \
  || [[ "${DIFF_JSON_P3A}${DIFF_JSON_STDERR_P3A}${DIFF_OUT_P3A}" == *"output(s) could not be resolved for this diff"* ]]; then
  echo "FAIL: premise: the Phase 3a diff suppressed or partially resolved its Outputs section, so the alias check below would be vacuous" >&2
  exit 1
fi
ALIAS_ROWS=$(jq -c '[.[] | .outputChanges[]? | select(.export == true or .changeType == "ADD")] | length' <<< "${DIFF_JSON_P3A}" 2>/dev/null || echo "unparsable")
if [ "${ALIAS_ROWS}" != "0" ]; then
  echo "FAIL: the --json payload previews ${ALIAS_ROWS} added or export output row(s) -- the refused NoEcho alias is previewed as published (issue #4043)" >&2
  exit 1
fi
if [[ "${DIFF_JSON_P3A}${DIFF_JSON_STDERR_P3A}${DIFF_OUT_P3A}" == *"${ALIAS_TOKEN}"* ]] || [[ "${DIFF_JSON_P3A}${DIFF_JSON_STDERR_P3A}${DIFF_OUT_P3A}" == *"${ALIAS_ENCODING}"* ]]; then
  echo "FAIL: the Phase 3a diff output carries the NoEcho alias value or its encoding (issue #4043)" >&2
  exit 1
fi
echo "    OK: cdkd diff masks the NoEcho value on its rows, its --json payload and its replacement line"

# Must stay after Phase 2's events scan: this deploy records an ARN embedding the value in its
# event stream.
echo "==> Phase 3: redeploy with NoEchoRenamed's TopicName embedding the NoEcho value"
if ! DEPLOY_OUT_P3=$(CDKD_TEST_NOECHO_RENAME=true env -u CDKD_TEST_NOECHO_REJECT \
  node "${LOCAL_DIST}" deploy --force-stateful-recreation "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the Phase 3 deploy exited non-zero" >&2
  diag_output "${DEPLOY_OUT_P3}"
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"; then
  echo "FAIL: the Phase 3 deploy left Phase 2c's failed-only rollback journal in place" >&2
  exit 1
fi
if [ "$(consumer_field Value)" != "token-${TOKEN}" ]; then
  echo "FAIL: the Phase 3 deploy did not restore NoEchoConsumer's value after the Phase 2b/2c rollbacks (issue #4043 Phase C)" >&2
  exit 1
fi
# Check replacement lines only: the new topic's ARN embeds the value and is printed as its
# physical id.
P3_REPLACE_LINES=$(grep -F 'requires replacement' <<< "${DEPLOY_OUT_P3}" || true)
if [[ "${P3_REPLACE_LINES}" == *"${TOKEN}"* ]]; then
  echo "FAIL: the Phase 3 'requires replacement' line carries the NoEcho value in plaintext (issue #4049)" >&2
  exit 1
fi
REPLACE_LINE=$(grep -m1 -F 'Property TopicName of AWS::SNS::Topic requires replacement (from ' <<< "${DEPLOY_OUT_P3}" || true)
if [ -z "${REPLACE_LINE}" ] || [[ "${REPLACE_LINE}" != *'***'* ]] \
  || [[ "${DEPLOY_OUT_P3}" != *"Replacing NoEchoRenamed (AWS::SNS::Topic)"* ]]; then
  if [[ "${DEPLOY_OUT_P3}" == *"Replacing NoEchoRenamed (AWS::SNS::Topic)"* ]]; then
    echo "FAIL: NoEchoRenamed was replaced but the --verbose log carries no masked 'requires replacement' line for it (issue #4049)" >&2
  else
    echo "FAIL: premise: the Phase 3 deploy did not replace NoEchoRenamed -- this arm did not run" >&2
  fi
  diag_output "${P3_REPLACE_LINES}"
  exit 1
fi
echo "    OK: the replacement line masks the NoEcho value"
assert_no_split_piece "the Phase 3 deploy output" "${DEPLOY_OUT_P3}"
if gone_probe aws sns get-topic-attributes --topic-arn "${RENAME_NEW_ARN}" --region "${REGION}"; then
  echo "FAIL: the replacement topic named with the real NoEcho value does not exist -- the name AWS received was altered (issue #4049)" >&2
  exit 1
fi
assert_gone "the replaced topic still exists after Phase 3" \
  aws sns get-topic-attributes --topic-arn "${RENAME_OLD_ARN}" --region "${REGION}"
echo "    OK: AWS holds the real name and the old topic is gone"

echo "==> Phase 3b: redeploy with the same NoEcho-fed TopicName"
# A replacement keeps the ARN, so an out-of-band DisplayName marker is what proves the topic was
# not replaced.
P3B_MARKER="cdkd-noecho-p3b-${RANDOM}${RANDOM}"
aws sns set-topic-attributes --region "${REGION}" --topic-arn "${RENAME_NEW_ARN}" \
  --attribute-name DisplayName --attribute-value "${P3B_MARKER}" >/dev/null
if ! DEPLOY_OUT_P3B=$(CDKD_TEST_NOECHO_RENAME=true env -u CDKD_TEST_NOECHO_REJECT \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the Phase 3b deploy exited non-zero" >&2
  diag_output "$(grep -F 'NoEchoRenamed' <<< "${DEPLOY_OUT_P3B}" || true)"
  exit 1
fi
if [[ "${DEPLOY_OUT_P3B}" == *"Replacing NoEchoRenamed"* ]]; then
  echo "FAIL: an unchanged NoEcho-fed create-only TopicName REPLACED the topic -- the readback did not confirm it (issue #4043)" >&2
  exit 1
fi
if ! grep -qF -- 'is a create-only property fed by a NoEcho parameter' ../../../dist/*.js \
    || ! grep -qF -- '--recreate-via-cc-api ${' ../../../dist/*.js; then
  echo "FAIL: sentinel: the built binary no longer carries the create-only NoEcho warning this phase greps for -- its wording drifted, so the negative check below is vacuous" >&2
  exit 1
fi
if grep -F 'NoEchoRenamed.TopicName' <<< "${DEPLOY_OUT_P3B}" | grep -F -- '--recreate-via' >/dev/null; then
  echo "FAIL: the Phase 3b deploy warned that NoEchoRenamed.TopicName cannot be confirmed -- the readback of an unchanged name did not hold (issue #4043)" >&2
  diag_output "$(grep -F 'NoEchoRenamed' <<< "${DEPLOY_OUT_P3B}" || true)"
  exit 1
fi
if gone_probe aws sns get-topic-attributes --topic-arn "${RENAME_NEW_ARN}" --region "${REGION}"; then
  echo "FAIL: the value-named topic is gone after Phase 3b -- it was replaced (issue #4043)" >&2
  exit 1
fi
P3B_DISPLAY=$(aws sns get-topic-attributes --region "${REGION}" --topic-arn "${RENAME_NEW_ARN}" \
  --query 'Attributes.DisplayName' --output text)
if [ "${P3B_DISPLAY}" != "${P3B_MARKER}" ]; then
  echo "FAIL: the out-of-band DisplayName marker is gone after Phase 3b -- the topic was replaced under the same name (issue #4043)" >&2
  exit 1
fi
P3B_STATE=$(mktemp)
SCRATCH_FILES+=("${P3B_STATE}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${P3B_STATE}" --quiet
P3B_TOPIC=$(jq -r '.resources.NoEchoRenamed.properties.TopicName // "<absent>"' "${P3B_STATE}")
P3B_LEAVES=$(jq -c '.resources.NoEchoRenamed.noEchoLeaves // "<absent>"' "${P3B_STATE}")
if [ "${P3B_TOPIC}" != '***' ] || [ "${P3B_LEAVES}" != '[["TopicName"]]' ]; then
  echo "FAIL: state.json does not hold NoEchoRenamed.TopicName as the mask named in noEchoLeaves (got leaves ${P3B_LEAVES}; issue #4043)" >&2
  exit 1
fi
echo "    OK: the create-only topic is not replaced, and state holds *** at its TopicName"

# Drops the documented placements of a value-derived physical name (SECURITY.md): every
# `physicalId` holding the value, and the same object's attributes equal to that id (an SNS
# topic's `TopicArn`). Anything left that still holds the value is a leak.
RN_STRIP_JQ='walk(if type == "object" and (.physicalId | type) == "string" and (.physicalId | contains($t))
  then .physicalId as $p
    | (if (.attributes | type) == "object" then .attributes |= with_entries(select(.value != $p)) else . end)
    | del(.physicalId)
  else . end)'

# After Phase 3b, so Phase 3a's diff reads the record a deploy wrote: a `cdkd rollback` restores the
# journal's baseline, masked at this deploy's NoEcho positions.
echo "==> Phase 3c: cdkd rollback re-adopts a replaced topic whose new name holds the NoEcho value (go-to-k/cdkd#9399)"
TOKEN_RN="$(gen_rb_token rn)"
RN_NEW_NAME="cdkd-test-noecho-rename-${ACCOUNT_ID}-${TOKEN_RN}"
RN_NEW_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:${RN_NEW_NAME}"
# Spells the name only where it is the copy's identity, so a log line naming the copy passes.
rn_unname() { # rn_unname <text>
  local t="${1//${RN_NEW_ARN}/<RN_ARN>}"
  printf '%s' "${t//${RN_NEW_NAME}/<RN_NAME>}"
}
set +e
DEPLOY_OUT_P2A=$(CDKD_TEST_NOECHO_TOKEN="${TOKEN_RN}" CDKD_TEST_NOECHO_FAIL=true CDKD_TEST_NOECHO_RENAME=true \
  node "${LOCAL_DIST}" deploy --force-stateful-recreation "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback \
  --yes 2>&1)
P3C_RC=$?
set -e
if [ "${P3C_RC}" -eq 0 ] || ! grep -qF 'NoEchoFailingQueue' <<< "${DEPLOY_OUT_P2A}"; then
  echo "FAIL: premise: the Phase 3c deploy did not fail on NoEchoFailingQueue (rc ${P3C_RC})" >&2
  diag_output "$(mask_literals "$(rn_unname "${DEPLOY_OUT_P2A}")" "${TOKEN_RN}")"
  exit 1
fi
if [[ "$(rn_unname "${DEPLOY_OUT_P2A}")" == *"${TOKEN_RN}"* ]]; then
  echo "FAIL: the Phase 3c deploy output carries the NoEcho value outside the new topic's name (issue #9399)" >&2
  exit 1
fi
P3C_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
if [ "$(jq -r '.resources.NoEchoRenamed.physicalId' <<< "${P3C_STATE}")" != "${RN_NEW_ARN}" ]; then
  echo "FAIL: premise: NoEchoRenamed's record does not name the new topic after the failed deploy -- the replacement did not complete" >&2
  exit 1
fi
if masked_gone_probe aws sns get-topic-attributes --topic-arn "${RN_NEW_ARN}" --region "${REGION}" \
  || masked_gone_probe aws sns get-topic-attributes --topic-arn "${RENAME_NEW_ARN}" --region "${REGION}"; then
  echo "FAIL: premise: the new and the old topic do not both exist after the failed deploy -- the old one's delete did not wait for the cleanup phase" >&2
  exit 1
fi
set +e
ROLLBACK_OUT_P2A=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
P3C_ROLLBACK_RC=$?
set -e
if [ "${P3C_ROLLBACK_RC}" -ne 0 ]; then
  diag_output "$(mask_literals "$(rn_unname "${ROLLBACK_OUT_P2A}")" "${TOKEN_RN}")"
  echo "FAIL: the Phase 3c cdkd rollback exited ${P3C_ROLLBACK_RC}" >&2
  exit 1
fi
# The rollback masks the physical ids it prints, the new topic's included.
if [[ "${ROLLBACK_OUT_P2A}" == *"${TOKEN_RN}"* ]]; then
  echo "FAIL: the Phase 3c rollback output carries the NoEcho value (issue #9399)" >&2
  exit 1
fi
P3C_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
if [ "$(jq -r '.resources.NoEchoRenamed.physicalId' <<< "${P3C_STATE}")" != "${RENAME_NEW_ARN}" ] \
  || [ "$(jq '.supersededResources // [] | length' <<< "${P3C_STATE}")" != "0" ]; then
  echo "FAIL: after the Phase 3c rollback NoEchoRenamed is not back on the old topic, or a supersededResources entry is left (issue #9399)" >&2
  exit 1
fi
if masked_gone_probe aws sns get-topic-attributes --topic-arn "${RENAME_NEW_ARN}" --region "${REGION}"; then
  echo "FAIL: the old topic the Phase 3c rollback re-adopted does not exist" >&2
  exit 1
fi
masked_assert_gone "the new topic survived the Phase 3c rollback" \
  aws sns get-topic-attributes --topic-arn "${RN_NEW_ARN}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"; then
  echo "FAIL: the rollback journal survived the clean Phase 3c rollback" >&2
  exit 1
fi
P3C_VERSION_ROWS=$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
  --prefix "${STATE_PREFIX}" --output json \
  | jq -r '.Versions // [] | .[] | "\(.Key)\t\(.VersionId)"')
P3C_SCANNED=0
P3C_LISTED=0
while IFS=$'\t' read -r version_key version_id || [ -n "${version_key}" ]; do
  [ -n "${version_key}" ] || continue
  VERSION_FILE=$(mktemp)
  SCRATCH_FILES+=("${VERSION_FILE}")
  aws s3api get-object --bucket "${STATE_BUCKET}" --key "${version_key}" \
    --version-id "${version_id}" "${VERSION_FILE}" >/dev/null
  P3C_SCANNED=$((P3C_SCANNED + 1))
  grep -qF -- "${TOKEN_RN}" "${VERSION_FILE}" || continue
  # A body that is not JSON keeps no documented placement: every occurrence is a leak.
  if ! STRIPPED=$(jq -c --arg t "${TOKEN_RN}" "${RN_STRIP_JQ}" "${VERSION_FILE}" 2>/dev/null); then
    echo "FAIL: ${version_key} (version ${version_id}) is not JSON and carries the NoEcho value (issue #9399)" >&2
    exit 1
  fi
  if [[ "${STRIPPED}" == *"${TOKEN_RN}"* ]]; then
    echo "FAIL: an object version of ${version_key} carries the NoEcho value outside a physicalId (issue #9399)" >&2
    exit 1
  fi
  if [ "${version_key}" = "${STATE_KEY}" ] && jq -e --arg a "${RN_NEW_ARN}" \
    '[.supersededResources[]? | select(.logicalId == "NoEchoRenamed" and .state.physicalId == $a and .state.properties.TopicName == "***")] | length > 0' \
    "${VERSION_FILE}" >/dev/null; then
    P3C_LISTED=$((P3C_LISTED + 1))
  fi
done < <(printf '%s\n' "${P3C_VERSION_ROWS}")
# The entry exists only between the re-point and the delete: without one, the listing never ran.
if [ "${P3C_LISTED}" -lt 1 ]; then
  echo "FAIL: premise: no state.json version (of ${P3C_SCANNED} versions) lists NoEchoRenamed's new topic masked in supersededResources -- the rollback did not list the copy before its delete (issue #9399)" >&2
  exit 1
fi
echo "    OK: the rollback listed the new topic masked, then deleted it; the value is in no version outside a physicalId (${P3C_SCANNED} versions, ${P3C_LISTED} listing it)"

echo "==> Phase 4: redeploy with NoEchoRenamed's literal TopicName"
if ! DEPLOY_OUT_P4=$(env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME \
  node "${LOCAL_DIST}" deploy --force-stateful-recreation "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the Phase 4 deploy exited non-zero" >&2
  diag_output "${DEPLOY_OUT_P4}"
  exit 1
fi
P4_REPLACE_LINES=$(grep -F 'requires replacement' <<< "${DEPLOY_OUT_P4}" || true)
if [[ "${P4_REPLACE_LINES}" == *"${TOKEN}"* ]]; then
  echo "FAIL: the Phase 4 'requires replacement' line carries the NoEcho value in plaintext (issue #4049)" >&2
  exit 1
fi
REVERT_LINE=$(grep -m1 -F 'Property TopicName of AWS::SNS::Topic requires replacement (from ' <<< "${DEPLOY_OUT_P4}" || true)
if [ -z "${REVERT_LINE}" ] || [[ "${REVERT_LINE}" != *'***'* ]] \
  || [[ "${REVERT_LINE}" != *"cdkd-test-noecho-rename-${ACCOUNT_ID}-a"* ]] \
  || [[ "${DEPLOY_OUT_P4}" != *"Replacing NoEchoRenamed (AWS::SNS::Topic)"* ]]; then
  if [[ "${DEPLOY_OUT_P4}" == *"Replacing NoEchoRenamed (AWS::SNS::Topic)"* ]]; then
    echo "FAIL: NoEchoRenamed was replaced back but its 'requires replacement' line does not mask the old name (issue #4049)" >&2
  else
    echo "FAIL: premise: the Phase 4 deploy did not replace NoEchoRenamed back -- this arm did not run" >&2
  fi
  diag_output "${P4_REPLACE_LINES}"
  exit 1
fi
if gone_probe aws sns get-topic-attributes --topic-arn "${RENAME_OLD_ARN}" --region "${REGION}"; then
  echo "FAIL: premise: the literal-named topic does not exist after Phase 4" >&2
  exit 1
fi
assert_gone "the value-named topic still exists after Phase 4" \
  aws sns get-topic-attributes --topic-arn "${RENAME_NEW_ARN}" --region "${REGION}"
echo "    OK: the replacement back masks the old, value-bearing name"
assert_no_split_piece "the Phase 4 deploy output" "${DEPLOY_OUT_P4}"

# After Phase 4, so the record holds the literal name again: the journal must hand it back
# literal, not masked at the failed deploy's NoEcho positions.
echo "==> Phase 4r: cdkd rollback re-adopts the literal-named topic, and its template redeploys with no replacement (go-to-k/cdkd#9423)"
RENAME_LITERAL="cdkd-test-noecho-rename-${ACCOUNT_ID}-a"
P4R_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
if [ "$(jq -r '.resources.NoEchoRenamed.properties.TopicName' <<< "${P4R_STATE}")" != "${RENAME_LITERAL}" ] \
  || [ "$(jq -c '.resources.NoEchoRenamed.noEchoLeaves // "<absent>"' <<< "${P4R_STATE}")" != '[]' ]; then
  echo "FAIL: premise: NoEchoRenamed's record does not hold the literal TopicName under an empty noEchoLeaves before Phase 4r" >&2
  exit 1
fi
TOKEN_4R="$(gen_rb_token r4)"
R4_NEW_NAME="cdkd-test-noecho-rename-${ACCOUNT_ID}-${TOKEN_4R}"
R4_NEW_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:${R4_NEW_NAME}"
r4_unname() { # r4_unname <text>
  local t="${1//${R4_NEW_ARN}/<R4_ARN>}"
  printf '%s' "${t//${R4_NEW_NAME}/<R4_NAME>}"
}
set +e
DEPLOY_OUT_P4R=$(env -u CDKD_TEST_NOECHO_REJECT CDKD_TEST_NOECHO_TOKEN="${TOKEN_4R}" \
  CDKD_TEST_NOECHO_FAIL=true CDKD_TEST_NOECHO_RENAME=true \
  node "${LOCAL_DIST}" deploy --force-stateful-recreation "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback \
  --yes 2>&1)
P4R_RC=$?
set -e
if [ "${P4R_RC}" -eq 0 ] || ! grep -qF 'NoEchoFailingQueue' <<< "${DEPLOY_OUT_P4R}"; then
  echo "FAIL: premise: the Phase 4r deploy did not fail on NoEchoFailingQueue (rc ${P4R_RC})" >&2
  diag_output "$(mask_literals "$(r4_unname "${DEPLOY_OUT_P4R}")" "${TOKEN_4R}")"
  exit 1
fi
if [[ "$(r4_unname "${DEPLOY_OUT_P4R}")" == *"${TOKEN_4R}"* ]]; then
  echo "FAIL: the Phase 4r deploy output carries the NoEcho value outside the new topic's name (issue #9423)" >&2
  exit 1
fi
P4R_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
if [ "$(jq -r '.resources.NoEchoRenamed.physicalId' <<< "${P4R_STATE}")" != "${R4_NEW_ARN}" ] \
  || masked_gone_probe aws sns get-topic-attributes --topic-arn "${RENAME_OLD_ARN}" --region "${REGION}"; then
  echo "FAIL: premise: after the failed Phase 4r deploy the record does not name the new topic, or the literal-named one is gone -- no re-adopt can run" >&2
  exit 1
fi
set +e
ROLLBACK_OUT_P4R=$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)
P4R_ROLLBACK_RC=$?
set -e
if [ "${P4R_ROLLBACK_RC}" -ne 0 ]; then
  diag_output "$(mask_literals "$(r4_unname "${ROLLBACK_OUT_P4R}")" "${TOKEN_4R}")"
  echo "FAIL: the Phase 4r cdkd rollback exited ${P4R_ROLLBACK_RC}" >&2
  exit 1
fi
if [[ "${ROLLBACK_OUT_P4R}" == *"${TOKEN_4R}"* ]]; then
  echo "FAIL: the Phase 4r rollback output carries the NoEcho value (issue #9423)" >&2
  exit 1
fi
P4R_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
if [ "$(jq -r '.resources.NoEchoRenamed.physicalId' <<< "${P4R_STATE}")" != "${RENAME_OLD_ARN}" ]; then
  echo "FAIL: premise: after the Phase 4r rollback NoEchoRenamed is not back on the literal-named topic" >&2
  exit 1
fi
P4R_TOPIC=$(jq -r '.resources.NoEchoRenamed.properties.TopicName // "<absent>"' <<< "${P4R_STATE}")
P4R_LEAVES=$(jq -c '.resources.NoEchoRenamed.noEchoLeaves // []' <<< "${P4R_STATE}")
if [ "${P4R_TOPIC}" != "${RENAME_LITERAL}" ] || [ "${P4R_LEAVES}" != '[]' ]; then
  echo "FAIL: the Phase 4r rollback restored NoEchoRenamed.TopicName as '$(mask_literals "${P4R_TOPIC}" "${TOKEN}" "${TOKEN_4R}")' (noEchoLeaves ${P4R_LEAVES}), not its literal name -- the journal masked it at the failed deploy's NoEcho positions (issue #9423)" >&2
  exit 1
fi
masked_assert_gone "the new topic survived the Phase 4r rollback" \
  aws sns get-topic-attributes --topic-arn "${R4_NEW_ARN}" --region "${REGION}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"; then
  echo "FAIL: the rollback journal survived the clean Phase 4r rollback" >&2
  exit 1
fi
DIFF_OUT_P4R=$(CDKD_TEST_NOECHO_RENAME=true env -u CDKD_TEST_NOECHO_REJECT \
  node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose 2>&1) || {
  echo "FAIL: the Phase 4r 'cdkd diff --verbose' exited non-zero" >&2
  diag_output "${DIFF_OUT_P4R}"
  exit 1
}
if [[ "${DIFF_OUT_P4R}" == *"${TOKEN}"* ]] || [[ "${DIFF_OUT_P4R}" == *"${TOKEN_4R}"* ]]; then
  echo "FAIL: the Phase 4r 'cdkd diff' output carries a NoEcho value (issue #9423)" >&2
  exit 1
fi
P4R_BLOCK=$(awk -v hdr="${RENAMED_ROW}" '
  {
    gsub(/\033\[[0-9;]*m/, "")
    sub(/^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9:.]*Z (DEBUG|INFO |WARN |ERROR) /, "")
  }
  index($0, hdr) == 1 { inside = 1; print; next }
  inside && /^  \[/ { exit }
  inside { print }
' <<< "${DIFF_OUT_P4R}")
if [[ "${P4R_BLOCK}" != *'(previous NoEcho value)'* ]]; then
  echo "FAIL: after the Phase 4r rollback the NoEchoRenamed diff row does not print its old side as the placeholder (issue #9423)" >&2
  diag_output "${P4R_BLOCK:-<no NoEchoRenamed row block>}"
  exit 1
fi
# A replacement keeps the ARN, so an out-of-band DisplayName marker is what proves none happened.
P4R_MARKER="cdkd-noecho-p4r-${RANDOM}${RANDOM}"
aws sns set-topic-attributes --region "${REGION}" --topic-arn "${RENAME_OLD_ARN}" \
  --attribute-name DisplayName --attribute-value "${P4R_MARKER}" >/dev/null
if ! REDEPLOY_OUT_P4R=$(env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: redeploying Phase 4's template after the Phase 4r rollback exited non-zero -- a restored masked TopicName planned a refused replacement (issue #9423)" >&2
  diag_output "$(grep -F 'NoEchoRenamed' <<< "${REDEPLOY_OUT_P4R}" || true)"
  exit 1
fi
if [[ "${REDEPLOY_OUT_P4R}" == *"${TOKEN}"* ]] || [[ "${REDEPLOY_OUT_P4R}" == *"${TOKEN_4R}"* ]]; then
  echo "FAIL: the redeploy after the Phase 4r rollback printed a NoEcho value (issue #9423)" >&2
  exit 1
fi
if [[ "${REDEPLOY_OUT_P4R}" == *"Replacing NoEchoRenamed"* ]] \
  || grep -qF 'Property TopicName of AWS::SNS::Topic requires replacement' <<< "${REDEPLOY_OUT_P4R}"; then
  echo "FAIL: redeploying Phase 4's template after the Phase 4r rollback replaced NoEchoRenamed (issue #9423)" >&2
  exit 1
fi
P4R_DISPLAY=$(aws sns get-topic-attributes --region "${REGION}" --topic-arn "${RENAME_OLD_ARN}" \
  --query 'Attributes.DisplayName' --output text)
if [ "${P4R_DISPLAY}" != "${P4R_MARKER}" ]; then
  echo "FAIL: the DisplayName marker is gone after the Phase 4r redeploy -- the topic was replaced under the same name (issue #9423)" >&2
  exit 1
fi
P4R_VERSION_ROWS=$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
  --prefix "${STATE_PREFIX}" --output json \
  | jq -r '.Versions // [] | .[] | "\(.Key)\t\(.VersionId)"')
P4R_SCANNED=0
while IFS=$'\t' read -r version_key version_id || [ -n "${version_key}" ]; do
  [ -n "${version_key}" ] || continue
  VERSION_FILE=$(mktemp)
  SCRATCH_FILES+=("${VERSION_FILE}")
  aws s3api get-object --bucket "${STATE_BUCKET}" --key "${version_key}" \
    --version-id "${version_id}" "${VERSION_FILE}" >/dev/null
  P4R_SCANNED=$((P4R_SCANNED + 1))
  grep -qF -- "${TOKEN_4R}" "${VERSION_FILE}" || continue
  if ! STRIPPED=$(jq -c --arg t "${TOKEN_4R}" "${RN_STRIP_JQ}" "${VERSION_FILE}" 2>/dev/null); then
    echo "FAIL: ${version_key} (version ${version_id}) is not JSON and carries the Phase 4r NoEcho value (issue #9423)" >&2
    exit 1
  fi
  if [[ "${STRIPPED}" == *"${TOKEN_4R}"* ]]; then
    echo "FAIL: an object version of ${version_key} carries the Phase 4r NoEcho value outside a physicalId (issue #9423)" >&2
    exit 1
  fi
done < <(printf '%s\n' "${P4R_VERSION_ROWS}")
if [ "${P4R_SCANNED}" -lt 1 ]; then
  echo "FAIL: premise: the Phase 4r version sweep read no object version under ${STATE_PREFIX}" >&2
  exit 1
fi
echo "    OK: the rollback restored the literal name, the diff prints the placeholder, and the redeploy replaced nothing (${P4R_SCANNED} versions swept)"

echo "==> Phase 4a: redeploy adding NoEchoSnapshotGroup (id rg-<value>, DeletionPolicy: Snapshot)"
if ! DEPLOY_OUT_P4A=$(CDKD_TEST_NOECHO_SNAPSHOT=true env -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the Phase 4a deploy exited non-zero" >&2
  diag_output "${DEPLOY_OUT_P4A}"
  exit 1
fi
if [[ "${DEPLOY_OUT_P4A}" == *"${TOKEN}"* ]] || [[ "${DEPLOY_OUT_P4A}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 4a deploy output carries the NoEcho value in plaintext (issue #1998)" >&2
  exit 1
fi
assert_no_split_piece "the Phase 4a deploy output" "${DEPLOY_OUT_P4A}"
P4A_STATUS=$(aws elasticache describe-replication-groups --replication-group-id "${SNAP_GROUP_ID}" \
  --region "${REGION}" --query 'ReplicationGroups[0].Status' --output text)
if [ "${P4A_STATUS}" != "available" ]; then
  echo "FAIL: premise: NoEchoSnapshotGroup is '${P4A_STATUS}' after Phase 4a, not 'available' -- the final snapshot cannot be taken" >&2
  exit 1
fi
echo "    OK: AWS holds the replication group under the value-bearing id"

echo "==> Phase 4b: redeploy without NoEchoSnapshotGroup (a final snapshot of a cut, value-bearing id)"
if ! DEPLOY_OUT_P4B=$(env -u CDKD_TEST_NOECHO_SNAPSHOT -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the Phase 4b deploy exited non-zero" >&2
  diag_output "${DEPLOY_OUT_P4B}"
  exit 1
fi
if [[ "${DEPLOY_OUT_P4B}" == *"${TOKEN}"* ]] || [[ "${DEPLOY_OUT_P4B}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 4b deploy output carries the NoEcho value in plaintext (issue #1998)" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P4B}" == *"${SNAP_STEM}"* ]]; then
  echo "FAIL: the Phase 4b deploy prints NoEchoSnapshotGroup's final-snapshot base in plaintext -- the snapshot name cuts the id inside the NoEcho value, and no needle masked the fragment (go-to-k/cdkd#3869)" >&2
  mask_literals "$(grep -F 'final snapshot' <<< "${DEPLOY_OUT_P4B}" || true)" "${SNAP_STEM}" "${TOKEN}" >&2
  echo >&2
  exit 1
fi
assert_no_split_piece "the Phase 4b deploy output" "${DEPLOY_OUT_P4B}"
if ! grep -qE 'Creating final snapshot \*\*\*[0-9]{8}-[0-9]{6} for NoEchoSnapshotGroup ' <<< "${DEPLOY_OUT_P4B}"; then
  echo "FAIL: premise: the Phase 4b deploy printed no masked 'Creating final snapshot ***<timestamp> for NoEchoSnapshotGroup' line -- the final-snapshot arm did not run" >&2
  diag_output "$(grep -F 'NoEchoSnapshotGroup' <<< "${DEPLOY_OUT_P4B}" || true)"
  exit 1
fi
masked_assert_gone "NoEchoSnapshotGroup still exists after Phase 4b" \
  aws elasticache describe-replication-groups --replication-group-id "${SNAP_GROUP_ID}" --region "${REGION}"
SNAP_NAME=$(aws elasticache describe-snapshots --region "${REGION}" \
  --query "Snapshots[?starts_with(SnapshotName, '${SNAP_STEM}-final-')].SnapshotName | [0]" \
  --output text)
if [ -z "${SNAP_NAME}" ] || [ "${SNAP_NAME}" = "None" ]; then
  echo "FAIL: premise: AWS holds no final snapshot of NoEchoSnapshotGroup after Phase 4b (DeletionPolicy: Snapshot ignored)" >&2
  exit 1
fi
SNAP_STATUS=$(aws elasticache describe-snapshots --snapshot-name "${SNAP_NAME}" --region "${REGION}" \
  --query 'Snapshots[0].SnapshotStatus' --output text)
if [ "${SNAP_STATUS}" != "available" ]; then
  echo "FAIL: NoEchoSnapshotGroup's final snapshot is '${SNAP_STATUS}', not 'available', after its delete" >&2
  exit 1
fi
echo "    OK: the snapshot line masks the cut, value-bearing name, and AWS holds the snapshot"
aws elasticache delete-snapshot --snapshot-name "${SNAP_NAME}" --region "${REGION}" >/dev/null
SNAP_GONE=0
for _ in $(seq 1 60); do
  if masked_gone_probe aws elasticache describe-snapshots --snapshot-name "${SNAP_NAME}" --region "${REGION}"; then
    SNAP_GONE=1
    break
  fi
  # Once deleted, describe-snapshots by name returns an empty list, not a not-found error.
  if [ "$(aws elasticache describe-snapshots --snapshot-name "${SNAP_NAME}" --region "${REGION}" \
    --query 'length(Snapshots)' --output text 2>/dev/null)" = "0" ]; then
    SNAP_GONE=1
    break
  fi
  sleep 10
done
if [ "${SNAP_GONE}" -ne 1 ]; then
  # ElastiCache can take far longer than this poll to delete a snapshot, so an accepted delete
  # (`deleting`) passes.
  SNAP_STATUS=$(aws elasticache describe-snapshots --snapshot-name "${SNAP_NAME}" --region "${REGION}" \
    --query 'Snapshots[0].SnapshotStatus' --output text)
  if [ "${SNAP_STATUS}" != "deleting" ]; then
    echo "FAIL: NoEchoSnapshotGroup's final snapshot is '${SNAP_STATUS}' 10 minutes after its delete, not 'deleting'" >&2
    exit 1
  fi
  echo "    note: the final snapshot is still 'deleting' after 10 minutes; AWS accepted the delete and finishes it asynchronously"
fi

echo "==> Phase 4w: redeploy with NoEchoWitnessName newly declared NoEcho, value unchanged"
P4W_STATE=$(mktemp)
SCRATCH_FILES+=("${P4W_STATE}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${P4W_STATE}" --region "${REGION}" --quiet
if [ "$(jq -r '.resources.NoEchoWitnessTopic.properties.TopicName' "${P4W_STATE}")" != "${WITNESS_NAME}" ] \
  || [ "$(jq -c '.resources.NoEchoWitnessTopic.noEchoLeaves // "<absent>"' "${P4W_STATE}")" != '[["DisplayName"]]' ]; then
  echo "FAIL: premise: before Phase 4w, NoEchoWitnessTopic's record is not marked at DisplayName alone with its TopicName in plaintext" >&2
  exit 1
fi
P4W_MARKER="cdkd-noecho-p4w-${RANDOM}${RANDOM}"
aws sns tag-resource --region "${REGION}" --resource-arn "${WITNESS_ARN}" \
  --tags "Key=cdkd-p4w-marker,Value=${P4W_MARKER}" >/dev/null
if ! DEPLOY_OUT_P4W=$(CDKD_TEST_NOECHO_WITNESS=true env -u CDKD_TEST_NOECHO_SNAPSHOT -u CDKD_TEST_NOECHO_REJECT -u CDKD_TEST_NOECHO_RENAME \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the Phase 4w deploy exited non-zero" >&2
  diag_output "$(grep -F 'NoEchoWitnessTopic' <<< "${DEPLOY_OUT_P4W}" | grep -vF -- "${WITNESS_NAME}" || true)"
  exit 1
fi
if ! grep -qF -- 'Replacing ' ../../../dist/*.js; then
  echo "FAIL: sentinel: the built binary no longer prints 'Replacing <id>' -- the negative below is vacuous" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P4W}" == *"Replacing NoEchoWitnessTopic"* ]]; then
  echo "FAIL: the Phase 4w deploy REPLACED NoEchoWitnessTopic -- a parameter declared NoEcho with its value unchanged read as a create-only change (go-to-k/cdkd#4831)" >&2
  exit 1
fi
if gone_probe aws sns get-topic-attributes --topic-arn "${WITNESS_ARN}" --region "${REGION}"; then
  echo "FAIL: NoEchoWitnessTopic is gone after Phase 4w (go-to-k/cdkd#4831)" >&2
  exit 1
fi
P4W_TAG=$(aws sns list-tags-for-resource --region "${REGION}" --resource-arn "${WITNESS_ARN}" \
  --query "Tags[?Key=='cdkd-p4w-marker'].Value | [0]" --output text)
if [ "${P4W_TAG}" != "${P4W_MARKER}" ]; then
  echo "FAIL: NoEchoWitnessTopic lost its out-of-band tag in Phase 4w -- it was replaced under the same name (go-to-k/cdkd#4831)" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P4W}" == *"${WITNESS_NAME}"* ]]; then
  echo "FAIL: the Phase 4w deploy output carries NoEchoWitnessName's value, now declared NoEcho, in plaintext (go-to-k/cdkd#4831)" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${P4W_STATE}" --region "${REGION}" --quiet
if [ "$(jq -r '.resources.NoEchoWitnessTopic.properties.TopicName' "${P4W_STATE}")" != '***' ] \
  || [ "$(jq -c '.resources.NoEchoWitnessTopic.noEchoLeaves // "<absent>"' "${P4W_STATE}")" != '[["DisplayName"],["TopicName"]]' ]; then
  echo "FAIL: after Phase 4w, state.json does not hold NoEchoWitnessTopic.TopicName as the mask named in noEchoLeaves (go-to-k/cdkd#4831)" >&2
  exit 1
fi
echo "    OK: the newly declared NoEcho name is not replaced, and state holds *** named in noEchoLeaves"

echo "==> Phase 4v: deploy the value-arm stack with @go-to-k/cdkd@${VA_CDKD_VERSION}, then unchanged with this binary"
VA_TMPDIR="$(mktemp -d)"
(cd "${VA_TMPDIR}" && npm init -y >/dev/null && npm install --silent --ignore-scripts "@go-to-k/cdkd@${VA_CDKD_VERSION}" >/dev/null)
VA_BIN="${VA_TMPDIR}/node_modules/@go-to-k/cdkd/dist/cli.js"
if [ ! -f "${VA_BIN}" ]; then
  echo "FAIL: premise: @go-to-k/cdkd@${VA_CDKD_VERSION} was not installed at ${VA_BIN}" >&2
  exit 1
fi
if ! VA_OLD_OUT=$(node "${VA_BIN}" deploy "${VA_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the Phase 4v deploy with @go-to-k/cdkd@${VA_CDKD_VERSION} exited non-zero" >&2
  # That release prints the string-declared value, so filter it from the diagnostics.
  diag_output "$(grep -vF -- "${VA_NAME}" <<< "${VA_OLD_OUT}" || true)"
  exit 1
fi
VA_STATE=$(mktemp)
SCRATCH_FILES+=("${VA_STATE}")
aws s3 cp "s3://${STATE_BUCKET}/${VA_STATE_KEY}" "${VA_STATE}" --region "${REGION}" --quiet
if [ "$(jq -r '.resources.NoEchoValueArmTopic.properties.TopicName' "${VA_STATE}")" != "${VA_NAME}" ] \
  || [ "$(jq -r '.resources.NoEchoValueArmTopic.properties.DisplayName' "${VA_STATE}")" != '***' ] \
  || [ "$(jq -c '.resources.NoEchoValueArmTopic.noEchoLeaves // "<absent>"' "${VA_STATE}")" != '[["DisplayName"]]' ]; then
  echo "FAIL: premise: @go-to-k/cdkd@${VA_CDKD_VERSION} did not store NoEchoValueArmTopic as a record marked at DisplayName with the literal TopicName in plaintext" >&2
  exit 1
fi
if [ "$(jq -r '.resources.NoEchoValueArmReader.physicalId // "<absent>"' "${VA_STATE}")" != "${VA_READER}" ]; then
  echo "FAIL: premise: @go-to-k/cdkd@${VA_CDKD_VERSION} did not create the TopicArn reader NoEchoValueArmReader" >&2
  exit 1
fi
if gone_probe aws sns get-topic-attributes --topic-arn "${VA_ARN}" --region "${REGION}"; then
  echo "FAIL: premise: AWS holds no value-arm topic after the older binary's deploy" >&2
  exit 1
fi
VA_MARKER="cdkd-noecho-p4v-${RANDOM}${RANDOM}"
aws sns tag-resource --region "${REGION}" --resource-arn "${VA_ARN}" \
  --tags "Key=cdkd-p4v-marker,Value=${VA_MARKER}" >/dev/null
if ! VA_NEW_OUT=$(node "${LOCAL_DIST}" deploy "${VA_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the Phase 4v redeploy with this binary exited non-zero (go-to-k/cdkd#4831)" >&2
  diag_output "$(grep -vF -- "${VA_NAME}" <<< "${VA_NEW_OUT}" || true)"
  exit 1
fi
if [[ "${VA_NEW_OUT}" == *"Replacing NoEchoValueArmTopic"* ]]; then
  echo "FAIL: the Phase 4v redeploy REPLACED NoEchoValueArmTopic -- an unchanged string-declared NoEcho value read as a create-only change (go-to-k/cdkd#4831)" >&2
  exit 1
fi
if [[ "${VA_NEW_OUT}" != *"NoEchoValueArmTopic: its physical id contains a NoEcho parameter value"* ]]; then
  echo "FAIL: premise: the Phase 4v redeploy printed no 'NoEchoValueArmTopic: its physical id contains a NoEcho parameter value' line -- the value arm did not see the copy, or the wording drifted (go-to-k/cdkd#4831)" >&2
  diag_output "$(grep -vF -- "${VA_NAME}" <<< "${VA_NEW_OUT}" || true)"
  exit 1
fi
if [[ "${VA_NEW_OUT}" == *"${VA_NAME}"* ]]; then
  echo "FAIL: the Phase 4v redeploy output carries the string-declared NoEcho value in plaintext (go-to-k/cdkd#4831)" >&2
  exit 1
fi
if gone_probe aws sns get-topic-attributes --topic-arn "${VA_ARN}" --region "${REGION}"; then
  echo "FAIL: NoEchoValueArmTopic is gone after the Phase 4v redeploy (go-to-k/cdkd#4831)" >&2
  exit 1
fi
VA_TAG=$(aws sns list-tags-for-resource --region "${REGION}" --resource-arn "${VA_ARN}" \
  --query "Tags[?Key=='cdkd-p4v-marker'].Value | [0]" --output text)
if [ "${VA_TAG}" != "${VA_MARKER}" ]; then
  echo "FAIL: NoEchoValueArmTopic lost its out-of-band tag in Phase 4v -- it was replaced under the same name (go-to-k/cdkd#4831)" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${VA_STATE_KEY}" "${VA_STATE}" --region "${REGION}" --quiet
if [ "$(jq -r '.resources.NoEchoValueArmTopic.properties.TopicName' "${VA_STATE}")" != '***' ] \
  || [ "$(jq -c '.resources.NoEchoValueArmTopic.noEchoLeaves // "<absent>"' "${VA_STATE}")" != '[["DisplayName"],["TopicName"]]' ]; then
  echo "FAIL: after Phase 4v, state.json does not store the literal copy of the string-declared NoEcho value as the mask named in noEchoLeaves -- the value arm skipped the string form (go-to-k/cdkd#4831)" >&2
  exit 1
fi
if [ "$(jq -r '.resources.NoEchoValueArmTopic.attributes.TopicArn' "${VA_STATE}")" != "${VA_ARN}" ]; then
  echo "FAIL: after Phase 4v, state.json does not hold NoEchoValueArmTopic.attributes.TopicArn as the topic's ARN -- it was masked, and a reader edit will be refused (go-to-k/cdkd#4849)" >&2
  exit 1
fi
if ! VA_EDIT_OUT=$(CDKD_TEST_NOECHO_VALUE_ARM_EDIT=true node "${LOCAL_DIST}" deploy "${VA_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  if [[ "${VA_EDIT_OUT}" == *"redaction mask"* ]]; then
    echo "FAIL: the Phase 4v reader edit was refused reading NoEchoValueArmTopic.TopicArn as the redaction mask (go-to-k/cdkd#4849)" >&2
  else
    echo "FAIL: the Phase 4v reader edit exited non-zero" >&2
  fi
  diag_output "$(grep -vF -- "${VA_NAME}" <<< "${VA_EDIT_OUT}" || true)"
  exit 1
fi
if [[ "${VA_EDIT_OUT}" == *"${VA_NAME}"* ]]; then
  echo "FAIL: the Phase 4v reader edit output carries the string-declared NoEcho value in plaintext (go-to-k/cdkd#4849)" >&2
  exit 1
fi
# JSON output merges pages before the query; `--output text` applies it per page, and a page may
# be empty.
VA_READ_VALUE=$(aws ssm get-parameter --name "${VA_READER}" --region "${REGION}" \
  --query Parameter.Value --output text)
VA_READ_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${VA_READER}" --query 'Parameters[].Description' --output json \
  | jq -r 'if length == 1 then .[0] else "<\(length) matches>" end')
if [ "${VA_READ_VALUE}" != "${VA_ARN}" ] || [ "${VA_READ_DESC}" != "edited" ]; then
  echo "FAIL: after the Phase 4v reader edit, the reader does not hold the topic's ARN with the edited description (got description '${VA_READ_DESC}') (go-to-k/cdkd#4849)" >&2
  exit 1
fi
if ! node "${LOCAL_DIST}" destroy "${VA_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >/dev/null 2>&1; then
  echo "FAIL: the Phase 4v destroy of ${VA_STACK} exited non-zero" >&2
  exit 1
fi
assert_gone "NoEchoValueArmTopic still exists after its destroy" \
  aws sns get-topic-attributes --topic-arn "${VA_ARN}" --region "${REGION}"
assert_gone "NoEchoValueArmReader still exists after its destroy" \
  aws ssm get-parameter --name "${VA_READER}" --region "${REGION}"
assert_gone "state file s3://${STATE_BUCKET}/${VA_STATE_KEY} still exists after its destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${VA_STATE_KEY}"
rm -rf "${VA_TMPDIR}"
VA_TMPDIR=""
echo "    OK: the string-declared value's literal copy is stored masked and named; the topic was not replaced; its TopicArn reader redeployed edited"

echo "==> Phase 4c: redeploy with NoEchoRenamed's TopicName embedding the NoEcho value"
if ! DEPLOY_OUT_P4C=$(CDKD_TEST_NOECHO_RENAME=true CDKD_TEST_NOECHO_WITNESS=true env -u CDKD_TEST_NOECHO_SNAPSHOT -u CDKD_TEST_NOECHO_REJECT \
  node "${LOCAL_DIST}" deploy --force-stateful-recreation "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the Phase 4c deploy exited non-zero" >&2
  diag_output "${DEPLOY_OUT_P4C}"
  exit 1
fi
if gone_probe aws sns get-topic-attributes --topic-arn "${RENAME_NEW_ARN}" --region "${REGION}"; then
  echo "FAIL: premise: AWS holds no value-named topic after Phase 4c" >&2
  exit 1
fi

# The document's `version` stays 11 on purpose: only the record's markers are judged.
echo "==> Phase 4d: rewrite NoEchoRenamed's record as a pre-v11 binary stored it"
P4D_STATE=$(mktemp)
SCRATCH_FILES+=("${P4D_STATE}")
P4D_NEW=$(mktemp)
SCRATCH_FILES+=("${P4D_NEW}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${P4D_STATE}" --region "${REGION}" --quiet
P4D_TOPIC_NAME="cdkd-test-noecho-rename-${ACCOUNT_ID}-${TOKEN}"
jq --arg name "${P4D_TOPIC_NAME}" '
  .resources.NoEchoRenamed.properties.TopicName = $name
  | del(.resources.NoEchoRenamed.noEchoLeaves, .resources.NoEchoRenamed.noEchoExactEchoLeaves,
      .resources.NoEchoRenamed.noEchoAttributeNames)
  | if (.resources.NoEchoRenamed.observedProperties.TopicName? // null) == "***"
    then .resources.NoEchoRenamed.observedProperties.TopicName = $name else . end' \
  "${P4D_STATE}" > "${P4D_NEW}"
aws s3 cp "${P4D_NEW}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --quiet
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${P4D_STATE}" --region "${REGION}" --quiet
if [ "$(jq -r '.resources.NoEchoRenamed.properties.TopicName' "${P4D_STATE}")" != "${P4D_TOPIC_NAME}" ] \
  || [ "$(jq -c '.resources.NoEchoRenamed.noEchoLeaves // "<absent>"' "${P4D_STATE}")" != '"<absent>"' ] \
  || [ "$(jq -r '.resources.NoEchoRenamed.physicalId' "${P4D_STATE}")" != "${RENAME_NEW_ARN}" ]; then
  echo "FAIL: premise: state.json does not hold NoEchoRenamed as a pre-v11 plaintext record of the value-named topic" >&2
  exit 1
fi

echo "==> Phase 5: destroy"
if ! DESTROY_OUT_P5=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the Phase 5 destroy exited non-zero" >&2
  diag_output "${DESTROY_OUT_P5}"
  exit 1
fi
P5_DELETE_LINE=$(grep -F 'Deleting SNS topic NoEchoRenamed: ' <<< "${DESTROY_OUT_P5}" || true)
if [ -z "${P5_DELETE_LINE}" ]; then
  echo "FAIL: sentinel: the Phase 5 destroy printed no 'Deleting SNS topic NoEchoRenamed: ' line -- its wording drifted, so the check below is vacuous" >&2
  exit 1
fi
if [[ "${DESTROY_OUT_P5}" == *"${TOKEN}"* ]] || [[ "${DESTROY_OUT_P5}" == *"${STRING_TOKEN}"* ]]; then
  echo "FAIL: the Phase 5 destroy prints a name taken from the NoEcho value in plaintext -- a pre-v11 record holds it unmarked, and the destroy did not judge it with the stack's NoEcho values (go-to-k/cdkd#3869)" >&2
  mask_literals "${P5_DELETE_LINE}" "${TOKEN}" >&2
  echo >&2
  exit 1
fi
assert_no_split_piece "the Phase 5 destroy output" "${DESTROY_OUT_P5}"
if grep -qE "(^|[^A-Za-z0-9])${SHORT_TOKEN}([^A-Za-z0-9]|$)" <<< "${DESTROY_OUT_P5}"; then
  echo "FAIL: the Phase 5 destroy prints the short NoEcho value NoEchoShortToken (read by NoEchoShortAliasProbe, NoEchoWitnessTopic and SplitChild's EmbedIn; go-to-k/cdkd#9462)" >&2
  exit 1
fi
echo "    OK: the destroy withholds the value-named topic of a pre-v11 plaintext record"
assert_gone "SSM parameter '${CONSUMER_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${CONSUMER_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${STRING_CONSUMER_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${STRING_CONSUMER_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${REJECT_NAME}' exists after destroy" \
  aws ssm get-parameter --name "${REJECT_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${SPLIT_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${SPLIT_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${SPLIT_CHILD_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${SPLIT_CHILD_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${CHAR_CHILD_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${CHAR_CHILD_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${LOOKUP_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${LOOKUP_NAME}" --region "${REGION}"
assert_gone "child state file s3://${STATE_BUCKET}/${CHILD_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}"
assert_gone "SSM parameter '${CHAR_GRAND_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${CHAR_GRAND_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${CHAR_GRAND_CUT_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${CHAR_GRAND_CUT_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${EMBED_CHILD_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${EMBED_CHILD_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${GRAND_EMBED_NAME}' still exists after destroy" \
  aws ssm get-parameter --name "${GRAND_EMBED_NAME}" --region "${REGION}"
assert_gone "grandchild state file s3://${STATE_BUCKET}/${GRAND_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${GRAND_STATE_KEY}"
assert_gone "SNS topic NoEchoRenamed still exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${RENAME_OLD_ARN}" --region "${REGION}"
assert_gone "the value-named SNS topic exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${RENAME_NEW_ARN}" --region "${REGION}"
assert_gone "NoEchoWitnessTopic still exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${WITNESS_ARN}" --region "${REGION}"
masked_assert_gone "NoEchoSnapshotGroup exists after destroy" \
  aws elasticache describe-replication-groups --replication-group-id "${SNAP_GROUP_ID}" --region "${REGION}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: resources and state are gone"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "noecho-parameter-masking state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${CHILD_PREFIX}" "noecho-parameter-masking SplitChild state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${GRAND_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${GRAND_PREFIX}" "noecho-parameter-masking CharGrandchild state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${VA_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${VA_PREFIX}" "noecho-parameter-masking value-arm state teardown"
s3_purge_prefix_versions "${STATE_BUCKET}" "${CV_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${CV_PREFIX}" "noecho-parameter-masking changed-value arm state teardown"

echo "[verify] PASS - a NoEcho parameter value is masked on the deploy's provider, error, event, resolver and replacement-line surfaces, and so are its Fn::Split pieces, an Export.Name holding one is refused, state persists *** at every NoEcho position (schema v11), and an unchanged redeploy neither updates nor replaces its readers"
