#!/usr/bin/env bash
set -euo pipefail

# The `aws` first-arg guard is required: a "command not found" error would match not-found and
# pass silently.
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

PRODUCER_STACK="CdkdRbXregionProducer"
CONSUMER_STACK="CdkdRbXregionConsumer"
PRODUCER_REGION="us-west-2"
CONSUMER_REGION="us-east-1"
PRODUCER_OUTPUT_NAME="SharedSecret"

SHARED_SECURE_PARAM="/cdkd/rollback-xregion/shared-secret"
PRODUCER_PROBE_PARAM="/cdkd/rollback-xregion/producer-probe"
ECHO_PARAM="/cdkd/rollback-xregion/echo"
LOCAL_SECRET_PARAM="/cdkd/rollback-xregion/local-secret"
FAILING_QUEUE_NAME="${CONSUMER_STACK}-failing-queue"
LOCAL_LITERAL_VALUE="local-literal-no-cross-region-read"

PRODUCER_SECRET="cdkd-2057-producer-us-west-2"
CONSUMER_SECRET="cdkd-2057-consumer-us-east-1"
SHARED_EXPRESSION="{{resolve:ssm:${SHARED_SECURE_PARAM}}}"

PRODUCER_STATE_KEY="cdkd/${PRODUCER_STACK}/${PRODUCER_REGION}/state.json"
CONSUMER_STATE_KEY="cdkd/${CONSUMER_STACK}/${CONSUMER_REGION}/state.json"
CONSUMER_JOURNAL_KEY="cdkd/${CONSUMER_STACK}/${CONSUMER_REGION}/rollback-journal.json"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/rollback-cross-region-secret"
LOCAL_DIST="${REPO_ROOT}/dist/cli.js"

# Sweep S3 versions: the bucket is versioned, so `s3 rm` leaves old state readable. Absolute path
# because the script `cd`s later.
. "${REPO_ROOT}/tests/integration/s3-versions.sh"
. "${REPO_ROOT}/tests/integration/revert-identity.sh"

PRODUCER_STATE_PREFIX="$(s3_stack_prefix "${PRODUCER_STACK}" "${PRODUCER_REGION}")"
CONSUMER_STATE_PREFIX="$(s3_stack_prefix "${CONSUMER_STACK}" "${CONSUMER_REGION}")"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local cdkd binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi
CLI="node ${LOCAL_DIST}"

LOGDIR="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-2057-XXXXXX")"

echo "[verify] producer=${PRODUCER_STACK}@${PRODUCER_REGION} consumer=${CONSUMER_STACK}@${CONSUMER_REGION} state-bucket=${STATE_BUCKET}"

rc=0
cleaned=0
cleanup() {
  rc=$?
  # INT/TERM traps call cleanup then exit, which re-fires the EXIT trap; this stops a double
  # teardown.
  if [ "${cleaned}" -eq 1 ]; then
    exit "${rc}"
  fi
  cleaned=1
  echo "[verify] cleanup (exit ${rc})"
  set +e
  rm -rf "${LOGDIR}"
  AWS_REGION="${CONSUMER_REGION}" ${CLI} destroy "${CONSUMER_STACK}" \
    --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1
  # Not `local x=$?`: that captures `local`'s own status, always 0.
  consumer_destroy_rc=$?
  AWS_REGION="${PRODUCER_REGION}" ${CLI} destroy "${PRODUCER_STACK}" \
    --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1
  producer_destroy_rc=$?
  aws ssm delete-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${LOCAL_SECRET_PARAM}" --region "${CONSUMER_REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${PRODUCER_PROBE_PARAM}" --region "${PRODUCER_REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${SHARED_SECURE_PARAM}" --region "${PRODUCER_REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${SHARED_SECURE_PARAM}" --region "${CONSUMER_REGION}" >/dev/null 2>&1
  local q_url
  q_url="$(aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}" --region "${CONSUMER_REGION}" \
    --query 'QueueUrl' --output text 2>/dev/null)"
  if [ -n "${q_url}" ] && [ "${q_url}" != "None" ]; then
    aws sqs delete-queue --queue-url "${q_url}" --region "${CONSUMER_REGION}" >/dev/null 2>&1
  fi
  # Remove state only if the script and both destroys succeeded; otherwise it must stay CURRENT
  # for `cdkd state destroy`.
  if [ "${rc}" -eq 0 ] && [ "${consumer_destroy_rc}" -eq 0 ] && [ "${producer_destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CONSUMER_STACK}/" --recursive >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${PRODUCER_STACK}/" --recursive >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_STATE_PREFIX}" all || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${PRODUCER_STATE_PREFIX}" all || true
    s3_assert_versions_swept "${STATE_BUCKET}" "${CONSUMER_STATE_PREFIX}" \
      "rollback-cross-region-secret consumer state teardown"
    s3_assert_versions_swept "${STATE_BUCKET}" "${PRODUCER_STATE_PREFIX}" \
      "rollback-cross-region-secret producer state teardown"
  else
    s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_STATE_PREFIX}" noncurrent || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${PRODUCER_STATE_PREFIX}" noncurrent || true
  fi
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  echo "[verify] installing fixture deps"
  CI=true pnpm install --ignore-workspace --prefer-offline
fi

echo "[verify] pre-run sweep: drop anything stranded by an earlier failed run"
(
  set +e
  # `state destroy` must run before any `s3 rm`, or standing resources are orphaned with no state.
  if [ -f "${LOCAL_DIST}" ]; then
    AWS_REGION="${CONSUMER_REGION}" node "${LOCAL_DIST}" state destroy "${CONSUMER_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${CONSUMER_REGION}" --yes >/dev/null 2>&1
    AWS_REGION="${PRODUCER_REGION}" node "${LOCAL_DIST}" state destroy "${PRODUCER_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${PRODUCER_REGION}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${LOCAL_SECRET_PARAM}" --region "${CONSUMER_REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${PRODUCER_PROBE_PARAM}" --region "${PRODUCER_REGION}" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CONSUMER_STACK}/" --recursive >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${PRODUCER_STACK}/" --recursive >/dev/null 2>&1
  exit 0
)

# Scan before any assertion that can dump a payload, so plaintext never reaches CI logs.
assert_no_plaintext() { # usage: assert_no_plaintext <label> <file>...
  local label="$1"
  shift
  local secret file
  for secret in "${PRODUCER_SECRET}" "${CONSUMER_SECRET}"; do
    for file in "$@"; do
      if grep -qF "${secret}" "${file}"; then
        echo "FAIL: ${label} carries a SecureString plaintext" >&2
        exit 1
      fi
    done
  done
  echo "[verify]   ok: no plaintext in ${label}"
}

ECHO_RECORD='.resources[] | select(.physicalId == $pid)'
LOCAL_SECRET_RECORD='.resources[] | select(.physicalId == $lpid)'
JOURNAL_ECHO_PREVIOUS='.segments[]?.operations[]? | select((.physicalId // .previousState.physicalId) == $pid) | .previousState'

assert_one_record() { # usage: assert_one_record <json file> <record filter> <what>
  local count
  count="$(jq --arg pid "${ECHO_PARAM}" --arg lpid "${LOCAL_SECRET_PARAM}" "[$2] | length" "$1")" \
    || { echo "FAIL: could not parse $1 for $3" >&2; exit 1; }
  if [ "${count}" != "1" ]; then
    echo "FAIL: expected exactly one record for $3, found ${count} -- the provenance check would be ambiguous or vacuous" >&2
    exit 1
  fi
}
assert_recorded_region() { # usage: assert_recorded_region <json file> <record filter> <region> <what>
  local got
  assert_one_record "$1" "$2" "$4"
  got="$(jq -r --arg pid "${ECHO_PARAM}" --arg lpid "${LOCAL_SECRET_PARAM}" --arg t "${SHARED_EXPRESSION}" \
    "$2 | ((.referenceProvenance // {})[\$t] // {}).region // empty" "$1")" \
    || { echo "FAIL: could not read the provenance of $4" >&2; exit 1; }
  if [ "${got}" != "$3" ]; then
    echo "FAIL: $4 records region '${got}' for ${SHARED_EXPRESSION}, expected '$3'" >&2
    exit 1
  fi
  echo "[verify]   ok: $4 records region $3 for the reference"
}
assert_no_reference_provenance() { # usage: assert_no_reference_provenance <json file> <record filter> <what>
  local held
  assert_one_record "$1" "$2" "$3"
  held="$(jq --arg pid "${ECHO_PARAM}" --arg lpid "${LOCAL_SECRET_PARAM}" \
    "[$2 | has(\"referenceProvenance\")] | any" "$1")" \
    || { echo "FAIL: could not parse $1 for $3" >&2; exit 1; }
  if [ "${held}" != "false" ]; then
    echo "FAIL: $3 carries referenceProvenance -- the refusal below would be measuring a v12 record, not a pre-v12 one" >&2
    exit 1
  fi
  echo "[verify]   ok: $3 carries no referenceProvenance (the pre-v12 shape)"
}
assert_stack_unlocked() { # usage: assert_stack_unlocked <state key>
  local lock_key="${1%state.json}lock.json"
  if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${lock_key}"; then
    echo "FAIL: s3://${STATE_BUCKET}/${lock_key} exists -- a cdkd command holds the stack lock, so editing state.json now would race it" >&2
    exit 1
  fi
}
strip_reference_provenance() { # usage: strip_reference_provenance <state key> <tag> <record filter> <what>
  local before="${LOGDIR}/$2-before-strip.json"
  local after="${LOGDIR}/$2-after-strip.json"
  local back="${LOGDIR}/$2-read-back.json"
  local tokens_before tokens_back left
  assert_stack_unlocked "$1"
  aws s3 cp "s3://${STATE_BUCKET}/$1" "${before}" >/dev/null \
    || { echo "FAIL: could not read s3://${STATE_BUCKET}/$1" >&2; exit 1; }
  assert_no_plaintext "$4's state document before the strip" "${before}"
  assert_recorded_region "${before}" "$3" "${PRODUCER_REGION}" "$4 (PREMISE, before the strip)"
  jq 'walk(if type == "object" then del(.referenceProvenance, .outputReferenceProvenance) else . end)' \
    "${before}" > "${after}" || { echo "FAIL: could not strip $1" >&2; exit 1; }
  aws s3 cp - "s3://${STATE_BUCKET}/$1" < "${after}" >/dev/null \
    || { echo "FAIL: could not write the stripped s3://${STATE_BUCKET}/$1" >&2; exit 1; }
  aws s3 cp "s3://${STATE_BUCKET}/$1" "${back}" >/dev/null \
    || { echo "FAIL: could not read back s3://${STATE_BUCKET}/$1" >&2; exit 1; }
  left="$(jq '[.. | objects | select(has("referenceProvenance") or has("outputReferenceProvenance"))] | length' "${back}")" \
    || { echo "FAIL: could not parse the read-back $1" >&2; exit 1; }
  if [ "${left}" != "0" ]; then
    echo "FAIL: the read-back $1 still carries ${left} provenance field(s)" >&2
    exit 1
  fi
  assert_no_reference_provenance "${back}" "$3" "$4 (read back after the strip)"
  tokens_before="$(jq '[.. | strings | select(contains("{{resolve:"))] | length' "${before}")" \
    || { echo "FAIL: could not count tokens in $1" >&2; exit 1; }
  tokens_back="$(jq '[.. | strings | select(contains("{{resolve:"))] | length' "${back}")" \
    || { echo "FAIL: could not count tokens in the read-back $1" >&2; exit 1; }
  if [ "${tokens_before}" != "${tokens_back}" ] || [ "${tokens_back}" = "0" ]; then
    echo "FAIL: the strip changed the references $1 holds (${tokens_before} -> ${tokens_back})" >&2
    exit 1
  fi
}
restore_reference_provenance() { # usage: restore_reference_provenance <state key> <tag> <record filter> <what>
  local saved="${LOGDIR}/$2-before-strip.json"
  local current="${LOGDIR}/$2-before-restore.json"
  local restored="${LOGDIR}/$2-restored.json"
  local back="${LOGDIR}/$2-restored-read-back.json"
  assert_stack_unlocked "$1"
  aws s3 cp "s3://${STATE_BUCKET}/$1" "${current}" >/dev/null \
    || { echo "FAIL: could not read s3://${STATE_BUCKET}/$1" >&2; exit 1; }
  jq --slurpfile saved "${saved}" '
    ($saved[0].resources // {}) as $s
    | .resources |= with_entries(
        if (($s[.key] // null) | type) == "object" and ($s[.key] | has("referenceProvenance"))
        then .value.referenceProvenance = $s[.key].referenceProvenance
        else . end)
    | if ($saved[0] | has("outputReferenceProvenance"))
      then .outputReferenceProvenance = $saved[0].outputReferenceProvenance
      else . end' "${current}" > "${restored}" \
    || { echo "FAIL: could not restore the provenance of $1" >&2; exit 1; }
  aws s3 cp - "s3://${STATE_BUCKET}/$1" < "${restored}" >/dev/null \
    || { echo "FAIL: could not write the restored s3://${STATE_BUCKET}/$1" >&2; exit 1; }
  aws s3 cp "s3://${STATE_BUCKET}/$1" "${back}" >/dev/null \
    || { echo "FAIL: could not read back s3://${STATE_BUCKET}/$1" >&2; exit 1; }
  assert_recorded_region "${back}" "$3" "${PRODUCER_REGION}" "$4 (read back after the restore)"
}

echo_description() { # the live Description; get-parameter does not return it
  aws ssm describe-parameters --region "${CONSUMER_REGION}" \
    --parameter-filters "Key=Name,Values=${ECHO_PARAM}" \
    --query 'Parameters[0].Description' --output text
}
echo_value() {
  aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" \
    --query 'Parameter.Value' --output text
}

echo "[verify] phase 0: seed ${SHARED_SECURE_PARAM} as SecureString in both regions"
if [ "${PRODUCER_SECRET}" = "${CONSUMER_SECRET}" ]; then
  echo "FAIL: the two regions' seeded values are identical — the test could not discriminate" >&2
  exit 1
fi
aws ssm put-parameter --name "${SHARED_SECURE_PARAM}" --type SecureString \
  --value "${PRODUCER_SECRET}" --overwrite --region "${PRODUCER_REGION}" >/dev/null
aws ssm put-parameter --name "${SHARED_SECURE_PARAM}" --type SecureString \
  --value "${CONSUMER_SECRET}" --overwrite --region "${CONSUMER_REGION}" >/dev/null

for region in "${PRODUCER_REGION}" "${CONSUMER_REGION}"; do
  SEED_TYPE="$(aws ssm get-parameter --name "${SHARED_SECURE_PARAM}" --region "${region}" \
    --query 'Parameter.Type' --output text)"
  if [ "${SEED_TYPE}" != "SecureString" ]; then
    echo "FAIL: ${SHARED_SECURE_PARAM} in ${region} has Type '${SEED_TYPE}', expected SecureString" >&2
    exit 1
  fi
done
echo "[verify]   ok: seeded SecureString in both regions, with different values"

echo "[verify] phase 1: deploy ${PRODUCER_STACK} in ${PRODUCER_REGION}"
AWS_REGION="${PRODUCER_REGION}" ${CLI} deploy "${PRODUCER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --yes

PRODUCER_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${PRODUCER_STATE_KEY}" -)"
PRODUCER_OUTPUT="$(printf '%s' "${PRODUCER_STATE}" | jq -r --arg k "${PRODUCER_OUTPUT_NAME}" '.outputs[$k] // empty')"
if [ "${PRODUCER_OUTPUT}" != "${SHARED_EXPRESSION}" ]; then
  echo "FAIL: producer output '${PRODUCER_OUTPUT_NAME}' is '${PRODUCER_OUTPUT}', expected the redacted expression '${SHARED_EXPRESSION}'" >&2
  exit 1
fi
if grep -q "${PRODUCER_SECRET}" <<<"${PRODUCER_STATE}"; then
  echo "FAIL: producer state.json holds the resolved SecureString plaintext (it must stay redacted)" >&2
  exit 1
fi
echo "[verify]   ok: producer state keeps the output REDACTED as the expression"

echo "[verify] phase 2: deploy ${CONSUMER_STACK} v1 in ${CONSUMER_REGION} (reads ${PRODUCER_REGION} cross-region)"
MARKER_VALUE=v1 WITH_XREGION=true AWS_REGION="${CONSUMER_REGION}" ${CLI} deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --yes

ECHO_VALUE="$(aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${ECHO_VALUE}" != "${PRODUCER_SECRET}" ]; then
  if [ "${ECHO_VALUE}" = "${CONSUMER_SECRET}" ]; then
    echo "FAIL: the cross-region read resolved the CONSUMER region's secret — issue #1934 is regressed, so this fixture cannot test #2057" >&2
  else
    echo "FAIL: echo parameter holds an unexpected value after the v1 deploy" >&2
  fi
  exit 1
fi
echo "[verify]   ok: live echo parameter carries the PRODUCER region's secret"

CONSUMER_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)"
RECORDED_VALUE="$(printf '%s' "${CONSUMER_STATE}" | jq -r --arg pid "${ECHO_PARAM}" \
  '[.resources | to_entries[] | select(.value.physicalId == $pid) | .value.properties.Value] | first // empty')"
if [ "${RECORDED_VALUE}" != "${SHARED_EXPRESSION}" ]; then
  echo "FAIL: consumer state records Value '${RECORDED_VALUE}', expected the region-less expression '${SHARED_EXPRESSION}'" >&2
  exit 1
fi
for secret in "${PRODUCER_SECRET}" "${CONSUMER_SECRET}"; do
  if grep -q "${secret}" <<<"${CONSUMER_STATE}"; then
    echo "FAIL: consumer state.json holds a resolved SecureString plaintext (it must stay redacted)" >&2
    exit 1
  fi
done
echo "[verify]   ok: consumer state holds the region-LESS expression and no plaintext"

OUTPUT_READ_REGIONS="$(printf '%s' "${CONSUMER_STATE}" | jq -r --arg s "${PRODUCER_STACK}" \
  '[.outputReads[]? | select(.sourceStack == $s) | .sourceRegion] | unique | join(",")')"
if [ "${OUTPUT_READ_REGIONS}" != "${PRODUCER_REGION}" ]; then
  echo "FAIL: consumer state.outputReads records producer region(s) '${OUTPUT_READ_REGIONS}', expected '${PRODUCER_REGION}'" >&2
  printf '%s' "${CONSUMER_STATE}" | jq '.outputReads' >&2
  exit 1
fi
echo "[verify]   ok: consumer state.outputReads records sourceRegion=${PRODUCER_REGION}"

echo "[verify] phase 2p: the consumer's v12 records name the region of each reference"
CONSUMER_STATE_FILE="${LOGDIR}/consumer-state-v1.json"
printf '%s' "${CONSUMER_STATE}" > "${CONSUMER_STATE_FILE}"
assert_recorded_region "${CONSUMER_STATE_FILE}" "${ECHO_RECORD}" "${PRODUCER_REGION}" "the SecretEcho record"
assert_recorded_region "${CONSUMER_STATE_FILE}" "${LOCAL_SECRET_RECORD}" "${CONSUMER_REGION}" "the LocalSecretEcho record"

echo "[verify] phase 2e: 'cdkd drift' resolves the reference in the region its record names"
DRIFT_V12_JSON="${LOGDIR}/drift-v12-clean.json"
DRIFT_V12_ERR="${LOGDIR}/drift-v12-clean.err"
DRIFT_V12_RC=0
AWS_REGION="${CONSUMER_REGION}" ${CLI} drift "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --json >"${DRIFT_V12_JSON}" 2>"${DRIFT_V12_ERR}" || DRIFT_V12_RC=$?
assert_no_plaintext "the v12 drift --json payload + stderr" "${DRIFT_V12_JSON}" "${DRIFT_V12_ERR}"
if grep -qE 'refused to resolve|carries no region of its own' "${DRIFT_V12_ERR}"; then
  echo "FAIL: drift refused a reference whose record names its region (the pre-#4847 behaviour)" >&2
  sed 's/^/  /' "${DRIFT_V12_ERR}" >&2
  exit 1
fi
if [ "${DRIFT_V12_RC}" -ne 0 ]; then
  echo "FAIL: drift exited ${DRIFT_V12_RC} on the untouched v12 stack; expected 0 (every property compared, nothing drifted)" >&2
  jq '.' "${DRIFT_V12_JSON}" >&2 || cat "${DRIFT_V12_JSON}" >&2
  sed 's/^/  /' "${DRIFT_V12_ERR}" >&2
  exit 1
fi
CLEAN_V12="$(jq -r '[.. | objects | select(has("clean")) | .clean[]?.logicalId] | unique | join(",")' \
  "${DRIFT_V12_JSON}")"
case ",${CLEAN_V12}," in
  *,SecretEcho,*) ;;
  *)
    echo "FAIL: SecretEcho is not in clean[] (got '${CLEAN_V12}') on the untouched v12 stack" >&2
    jq '.' "${DRIFT_V12_JSON}" >&2 || cat "${DRIFT_V12_JSON}" >&2
    exit 1
    ;;
esac
REFS_V12="$(jq -r '[.. | objects | select(.logicalId == "SecretEcho") | .referencesUnresolved] | any' "${DRIFT_V12_JSON}")"
if [ "${REFS_V12}" != "false" ]; then
  echo "FAIL: SecretEcho carries referencesUnresolved on the v12 stack (got '${REFS_V12}')" >&2
  exit 1
fi
echo "[verify]   ok: drift exited 0 with SecretEcho clean and compared"

echo "[verify] phase 2f: 'cdkd scrub' resolves the references in the regions their records name"
SCRUB_V12_LOG="${LOGDIR}/scrub-consumer-v12.log"
SCRUB_V12_RC=0
AWS_REGION="${CONSUMER_REGION}" ${CLI} scrub "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" >"${SCRUB_V12_LOG}" 2>&1 || SCRUB_V12_RC=$?
assert_no_plaintext "the v12 scrub output" "${SCRUB_V12_LOG}"
if grep -qF "cannot re-resolve the secret reference" "${SCRUB_V12_LOG}"; then
  echo "FAIL: scrub refused a reference whose record names its region (the pre-#4847 behaviour)" >&2
  cat "${SCRUB_V12_LOG}" >&2
  exit 1
fi
if [ "${SCRUB_V12_RC}" -ne 0 ]; then
  echo "FAIL: cdkd scrub exited ${SCRUB_V12_RC} on the v12 consumer; expected 0" >&2
  cat "${SCRUB_V12_LOG}" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" "${LOGDIR}/consumer-state-after-v12-scrub.json" >/dev/null
assert_no_plaintext "consumer state.json after the v12 scrub" "${LOGDIR}/consumer-state-after-v12-scrub.json"
echo "[verify]   ok: scrub exited 0 without a region refusal"

TAMPER_SENTINEL="cdkd-2108-tampered-do-not-resolve"
TAMPER_DESCRIPTION="cdkd-2108-tampered-description"
ECHO_DESCRIPTION_V1="cross-region secret echo (v1)"
echo "[verify] phase 2g: 'cdkd drift --revert' on the v12 record writes the producer region's value"
aws ssm put-parameter --name "${ECHO_PARAM}" --value "${TAMPER_SENTINEL}" \
  --type String --description "${TAMPER_DESCRIPTION}" \
  --overwrite --region "${CONSUMER_REGION}" >/dev/null
if [ "$(echo_description)" != "${TAMPER_DESCRIPTION}" ] || [ "$(echo_value)" != "${TAMPER_SENTINEL}" ]; then
  echo "FAIL: the out-of-band tamper did not take; the revert below would have nothing to do" >&2
  exit 1
fi
DRIFT_V12_TAMPERED_JSON="${LOGDIR}/drift-v12-tampered.json"
DRIFT_V12_TAMPERED_ERR="${LOGDIR}/drift-v12-tampered.err"
DRIFT_V12_TAMPERED_RC=0
AWS_REGION="${CONSUMER_REGION}" ${CLI} drift "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --json >"${DRIFT_V12_TAMPERED_JSON}" 2>"${DRIFT_V12_TAMPERED_ERR}" \
  || DRIFT_V12_TAMPERED_RC=$?
assert_no_plaintext "the tampered v12 drift --json payload + stderr" "${DRIFT_V12_TAMPERED_JSON}" "${DRIFT_V12_TAMPERED_ERR}"
DRIFTED_V12_PATHS="$(jq -r '[.. | objects | select(has("drifted")) | .drifted[]? | select(.logicalId == "SecretEcho") | .changes[]?.path] | join(",")' \
  "${DRIFT_V12_TAMPERED_JSON}")"
for path in Description Value; do
  case ",${DRIFTED_V12_PATHS}," in
    *,"${path}",*) ;;
    *)
      echo "FAIL: the tampered v12 SecretEcho is not drifted on ${path} (got '${DRIFTED_V12_PATHS}')" >&2
      jq '.' "${DRIFT_V12_TAMPERED_JSON}" >&2 || cat "${DRIFT_V12_TAMPERED_JSON}" >&2
      exit 1
      ;;
  esac
done
if [ "${DRIFT_V12_TAMPERED_RC}" -ne 1 ]; then
  echo "FAIL: drift exited ${DRIFT_V12_TAMPERED_RC} on the tampered v12 stack; expected 1" >&2
  exit 1
fi
echo "[verify]   ok: the tampered v12 SecretEcho is drifted on Description AND Value (rc=1)"

REVERT_V12_LOG="${LOGDIR}/revert-v12.log"
REVERT_V12_RC=0
REVERT_IDENTITY_REGION="${CONSUMER_REGION}" revert_identity_snapshot "${LOGDIR}/revert-ids-v12-before" "${CONSUMER_STACK}" SecretEcho || exit 1
AWS_REGION="${CONSUMER_REGION}" ${CLI} drift "${CONSUMER_STACK}" --revert -y \
  --state-bucket "${STATE_BUCKET}" >"${REVERT_V12_LOG}" 2>&1 || REVERT_V12_RC=$?
revert_identity_verify "${LOGDIR}/revert-ids-v12-before" "${LOGDIR}/revert-ids-v12-after" 1 "${REVERT_V12_LOG}" || exit 1
assert_no_plaintext "the v12 revert output" "${REVERT_V12_LOG}"
if grep -qF 'refused to re-resolve' "${REVERT_V12_LOG}"; then
  echo "FAIL: drift --revert refused a reference whose record names its region (the pre-#4847 behaviour)" >&2
  sed 's/^/  /' "${REVERT_V12_LOG}" >&2
  exit 1
fi
if [ "${REVERT_V12_RC}" -ne 0 ]; then
  echo "FAIL: drift --revert exited ${REVERT_V12_RC} on the v12 stack; expected 0" >&2
  sed 's/^/  /' "${REVERT_V12_LOG}" >&2
  exit 1
fi
REVERTED_V12_VALUE="$(echo_value)"
if [ "${REVERTED_V12_VALUE}" = "${CONSUMER_SECRET}" ]; then
  echo "FAIL: drift --revert wrote the CONSUMER region's secret onto the live parameter" >&2
  exit 1
fi
if [ "${REVERTED_V12_VALUE}" != "${PRODUCER_SECRET}" ]; then
  echo "FAIL: after drift --revert the live parameter holds neither region's seeded value" >&2
  exit 1
fi
if [ "$(echo_description)" != "${ECHO_DESCRIPTION_V1}" ]; then
  echo "FAIL: drift --revert did not restore the Description" >&2
  exit 1
fi
echo "[verify]   ok: the revert wrote the PRODUCER region's value and restored the Description (rc=0)"

echo "[verify] phase 2s: strip referenceProvenance from the consumer's state (the pre-v12 shape)"
strip_reference_provenance "${CONSUMER_STATE_KEY}" consumer-v1 "${ECHO_RECORD}" "the consumer's SecretEcho record"
assert_no_reference_provenance "${LOGDIR}/consumer-v1-read-back.json" "${LOCAL_SECRET_RECORD}" \
  "the consumer's LocalSecretEcho record (read back after the strip)"

echo "[verify] phase 2b: 'cdkd drift' refuses to baseline the cross-region secret locally"

DRIFT_CLEAN_JSON="${LOGDIR}/drift-clean.json"
DRIFT_CLEAN_ERR="${LOGDIR}/drift-clean.err"
DRIFT_RC=0
AWS_REGION="${CONSUMER_REGION}" ${CLI} drift "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --json >"${DRIFT_CLEAN_JSON}" 2>"${DRIFT_CLEAN_ERR}" || DRIFT_RC=$?

assert_no_plaintext "the drift --json payload + stderr" "${DRIFT_CLEAN_JSON}" "${DRIFT_CLEAN_ERR}"

NOT_COMPARED="$(jq -r '[.. | objects | select(has("notCompared")) | .notCompared[]?.logicalId] | unique | join(",")' \
  "${DRIFT_CLEAN_JSON}")"
case ",${NOT_COMPARED}," in
  *,SecretEcho,*)
    echo "[verify]   ok: SecretEcho reported notCompared (drift rc=${DRIFT_RC})"
    ;;
  *)
    echo "FAIL: drift --json did not mark SecretEcho notCompared (got '${NOT_COMPARED}') -- a refused comparison is being reported as clean" >&2
    jq '.' "${DRIFT_CLEAN_JSON}" >&2 || cat "${DRIFT_CLEAN_JSON}" >&2
    exit 1
    ;;
esac

REFS_UNRESOLVED="$(jq -r '[.. | objects | select(.logicalId == "SecretEcho") | .referencesUnresolved] | any' "${DRIFT_CLEAN_JSON}")"
if [ "${REFS_UNRESOLVED}" != "true" ]; then
  echo "FAIL: SecretEcho's drift entry does not carry referencesUnresolved=true (got '${REFS_UNRESOLVED}')" >&2
  jq '.' "${DRIFT_CLEAN_JSON}" >&2 || cat "${DRIFT_CLEAN_JSON}" >&2
  exit 1
fi
echo "[verify]   ok: SecretEcho carries referencesUnresolved=true"

# Assert on an emitted `clean[]`: a bare absence check also passes when nothing was compared.
CLEAN_IDS="$(jq -r '[.. | objects | select(has("clean")) | .clean[]?.logicalId] | unique | join(",")' \
  "${DRIFT_CLEAN_JSON}")"
if ! jq -e '[.. | objects | select(has("clean"))] | length > 0' "${DRIFT_CLEAN_JSON}" >/dev/null; then
  echo "FAIL: drift --json emitted no clean[] array at all -- the absence assertion below would be vacuous" >&2
  jq '.' "${DRIFT_CLEAN_JSON}" >&2 || cat "${DRIFT_CLEAN_JSON}" >&2
  exit 1
fi
case ",${CLEAN_IDS}," in
  *,SecretEcho,*)
    echo "FAIL: SecretEcho is STILL in clean[] (got '${CLEAN_IDS}') -- pre-#2135 behaviour: a resource whose comparison was refused is being reported as clean-plus-a-flag" >&2
    jq '.' "${DRIFT_CLEAN_JSON}" >&2 || cat "${DRIFT_CLEAN_JSON}" >&2
    exit 1
    ;;
  *)
    echo "[verify]   ok: SecretEcho is absent from clean[] (clean=[${CLEAN_IDS}]) -- notCompared is a first-class outcome, not a rider on clean"
    ;;
esac

# Exit 2 covers only refused comparisons, a subset of `notCompared`, so also assert the refusal
# itself.
if ! grep -q 'refused to resolve' "${DRIFT_CLEAN_ERR}"; then
  echo "FAIL: the drift run did not report a REFUSAL, so an exit 2 here would not be coming from the population the exit code is scoped to" >&2
  sed 's/^/  /' "${DRIFT_CLEAN_ERR}" >&2
  exit 1
fi
if [ "${DRIFT_RC}" -ne 2 ]; then
  echo "FAIL: drift exited ${DRIFT_RC} on a stack whose only secret-bearing property was REFUSED; expected 2 (1 would mean something drifted, 0 that the refusal is being reported as a pass)" >&2
  jq '.' "${DRIFT_CLEAN_JSON}" >&2 || cat "${DRIFT_CLEAN_JSON}" >&2
  exit 1
fi
echo "[verify]   ok: drift exited 2, and the run says it REFUSED (not merely did not compare)"

# Tamper Description too: a Value-only tamper leaves nothing drifted, so `--revert` returns early.
aws ssm put-parameter --name "${ECHO_PARAM}" --value "${TAMPER_SENTINEL}" \
  --type String --description "${TAMPER_DESCRIPTION}" \
  --overwrite --region "${CONSUMER_REGION}" >/dev/null

LIVE_DESCRIPTION="$(echo_description)"
if [ "${LIVE_DESCRIPTION}" != "${TAMPER_DESCRIPTION}" ]; then
  echo "FAIL: the out-of-band tamper did not take -- live Description is '${LIVE_DESCRIPTION}', expected '${TAMPER_DESCRIPTION}'. Phase 2c would exercise no revert code at all." >&2
  exit 1
fi
echo "[verify]   ok: tampered both Value (secret-bearing) and Description (ordinary)"

echo "[verify] phase 2b2: the tampered resource is DRIFTED and still only PARTIALLY compared"
DRIFT_TAMPERED_JSON="${LOGDIR}/drift-tampered.json"
DRIFT_TAMPERED_ERR="${LOGDIR}/drift-tampered.err"
DRIFT2_RC=0
AWS_REGION="${CONSUMER_REGION}" ${CLI} drift "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --json >"${DRIFT_TAMPERED_JSON}" 2>"${DRIFT_TAMPERED_ERR}" || DRIFT2_RC=$?
assert_no_plaintext "the tampered-run --json payload + stderr" "${DRIFT_TAMPERED_JSON}" "${DRIFT_TAMPERED_ERR}"

DRIFTED_PATHS="$(jq -r '[.. | objects | select(has("drifted")) | .drifted[]? | select(.logicalId == "SecretEcho") | .changes[]?.path] | join(",")' \
  "${DRIFT_TAMPERED_JSON}")"
case ",${DRIFTED_PATHS}," in
  *,Description,*)
    echo "[verify]   ok: SecretEcho is drifted on Description (paths: ${DRIFTED_PATHS})"
    ;;
  *)
    echo "FAIL: SecretEcho does not report a Description drift (got '${DRIFTED_PATHS}') -- the revert below would return early and this phase would exercise NO revert code" >&2
    jq '.' "${DRIFT_TAMPERED_JSON}" >&2 || cat "${DRIFT_TAMPERED_JSON}" >&2
    exit 1
    ;;
esac

case ",${DRIFTED_PATHS}," in
  *,Value,*)
    echo "FAIL: SecretEcho reports a Value drift -- the secret-bearing property is being compared after a refusal" >&2
    exit 1
    ;;
esac

REFS2="$(jq -r '[.. | objects | select(.logicalId == "SecretEcho") | .referencesUnresolved] | any' "${DRIFT_TAMPERED_JSON}")"
if [ "${REFS2}" != "true" ]; then
  echo "FAIL: the DRIFTED SecretEcho entry does not carry referencesUnresolved=true (got '${REFS2}')" >&2
  exit 1
fi
if [ "${DRIFT2_RC}" -ne 1 ]; then
  echo "FAIL: drift exited ${DRIFT2_RC} with a drifted resource on record; expected 1 (2 would mean the refusal outranked a real detection)" >&2
  exit 1
fi
echo "[verify]   ok: drifted + partially compared exits 1, flag present on the drifted entry"

echo "[verify] phase 2c: 'cdkd drift --revert' must not write a foreign region's secret"
REVERT_LOG="${LOGDIR}/revert.log"
REVERT_RC=0
REVERT_IDENTITY_REGION="${CONSUMER_REGION}" revert_identity_snapshot "${LOGDIR}/revert-ids-before" "${CONSUMER_STACK}" SecretEcho || exit 1
AWS_REGION="${CONSUMER_REGION}" ${CLI} drift "${CONSUMER_STACK}" --revert -y \
  --state-bucket "${STATE_BUCKET}" >"${REVERT_LOG}" 2>&1 || REVERT_RC=$?
revert_identity_verify "${LOGDIR}/revert-ids-before" "${LOGDIR}/revert-ids-after" 1 "${REVERT_LOG}" || exit 1
assert_no_plaintext "the revert output" "${REVERT_LOG}"

# `refused to re-resolve` is printed only by the revert path; detection says `refused to resolve`.
if ! grep -q 'refused to re-resolve' "${REVERT_LOG}"; then
  echo "FAIL: the revert never reached the per-resource refusal branch -- it either returned early (nothing drifted) or resolved the reference in the wrong region" >&2
  sed 's/^/  /' "${REVERT_LOG}" >&2
  exit 1
fi
for needle in "${SHARED_SECURE_PARAM}" "${PRODUCER_REGION}" "${CONSUMER_REGION}"; do
  if ! grep -qF "${needle}" "${REVERT_LOG}"; then
    echo "FAIL: the revert refusal does not name '${needle}'" >&2
    sed 's/^/  /' "${REVERT_LOG}" >&2
    exit 1
  fi
done
if [ "${REVERT_RC}" -ne 2 ]; then
  echo "FAIL: drift --revert exited ${REVERT_RC}, expected 2 (one resource refused, nothing written)" >&2
  sed 's/^/  /' "${REVERT_LOG}" >&2
  exit 1
fi
echo "[verify]   ok: the revert reached the refusal branch and exited 2"

POST_REVERT="$(aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${POST_REVERT}" = "${CONSUMER_SECRET}" ]; then
  echo "FAIL: drift --revert wrote the CONSUMER region's secret onto the live parameter (issue #2108 regressed)" >&2
  exit 1
fi
POST_REVERT_DESCRIPTION="$(echo_description)"
if [ "${POST_REVERT_DESCRIPTION}" != "${TAMPER_DESCRIPTION}" ]; then
  echo "FAIL: the revert wrote Description ('${POST_REVERT_DESCRIPTION}') -- the refusal is expected to abandon the whole resource before provider.update" >&2
  exit 1
fi
echo "[verify]   ok: nothing was written to the live parameter (revert rc=${REVERT_RC})"

aws ssm put-parameter --name "${ECHO_PARAM}" --value "${PRODUCER_SECRET}" \
  --type String --description "${ECHO_DESCRIPTION_V1}" \
  --overwrite --region "${CONSUMER_REGION}" >/dev/null
RESTORED="$(aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" \
  --query 'Parameter.Value' --output text)"
RESTORED_DESCRIPTION="$(echo_description)"
if [ "${RESTORED}" != "${PRODUCER_SECRET}" ] || [ "${RESTORED_DESCRIPTION}" != "${ECHO_DESCRIPTION_V1}" ]; then
  echo "FAIL: could not restore the echo parameter after the #2108 arm (value='${RESTORED}', description='${RESTORED_DESCRIPTION}'); later phases would be measuring the wrong baseline" >&2
  exit 1
fi
echo "[verify]   ok: echo parameter restored for the rollback arms"

echo "[verify] phase 2d: 'cdkd scrub' refuses the region-ambiguous reference"

SCRUB_STATE_BEFORE="$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - | shasum -a 256 | cut -d' ' -f1)"
SCRUB_LOG="${LOGDIR}/scrub-consumer.log"
SCRUB_RC=0
AWS_REGION="${CONSUMER_REGION}" ${CLI} scrub "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" >"${SCRUB_LOG}" 2>&1 || SCRUB_RC=$?

assert_no_plaintext "scrub output" "${SCRUB_LOG}"

if [ "${SCRUB_RC}" -eq 0 ]; then
  echo "FAIL: cdkd scrub exited 0 over a state file it could not re-resolve — issue #2109 regressed" >&2
  cat "${SCRUB_LOG}" >&2
  exit 1
fi

if ! grep -qF "cannot re-resolve the secret reference" "${SCRUB_LOG}"; then
  echo "FAIL: scrub exited ${SCRUB_RC} but not with the region-ambiguity refusal" >&2
  cat "${SCRUB_LOG}" >&2
  exit 1
fi
for needle in "${SHARED_SECURE_PARAM}" "${PRODUCER_REGION}"; do
  if ! grep -qF "${needle}" "${SCRUB_LOG}"; then
    echo "FAIL: the scrub refusal does not name '${needle}'" >&2
    cat "${SCRUB_LOG}" >&2
    exit 1
  fi
done
echo "[verify]   ok: scrub refused (rc=${SCRUB_RC}), naming the reference and ${PRODUCER_REGION}"

SCRUB_STATE_AFTER="$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - | shasum -a 256 | cut -d' ' -f1)"
if [ "${SCRUB_STATE_BEFORE}" != "${SCRUB_STATE_AFTER}" ]; then
  echo "FAIL: the refusing scrub still rewrote consumer state.json" >&2
  exit 1
fi
echo "[verify]   ok: consumer state.json is byte-identical after the refusal"

PROD_SCRUB_LOG="${LOGDIR}/scrub-producer.log"
PROD_SCRUB_RC=0
AWS_REGION="${PRODUCER_REGION}" ${CLI} scrub "${PRODUCER_STACK}" \
  --state-bucket "${STATE_BUCKET}" >"${PROD_SCRUB_LOG}" 2>&1 || PROD_SCRUB_RC=$?
assert_no_plaintext "producer scrub output" "${PROD_SCRUB_LOG}"
if grep -qF "cannot re-resolve the secret reference" "${PROD_SCRUB_LOG}"; then
  echo "FAIL: scrub refused the PRODUCER, which has no foreign producer region on record — the refusal is firing on everything" >&2
  cat "${PROD_SCRUB_LOG}" >&2
  exit 1
fi
echo "[verify]   ok: the producer scrubs normally (rc=${PROD_SCRUB_RC}) — the refusal is scoped to foreign evidence"

echo "[verify] phase 3: deploy ${CONSUMER_STACK} v2 (Description change + INJECT_FAIL) --no-rollback (expect FAILURE)"
aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" "${LOGDIR}/consumer-state-before-v2.json" >/dev/null
assert_no_reference_provenance "${LOGDIR}/consumer-state-before-v2.json" "${ECHO_RECORD}" \
  "the SecretEcho record before the v2 deploy"
set +e
MARKER_VALUE=v2 WITH_XREGION=true INJECT_FAIL=true AWS_REGION="${CONSUMER_REGION}" ${CLI} deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --no-rollback --yes > "${LOGDIR}/v2-deploy.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOGDIR}/v2-deploy.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the v2 --no-rollback deploy unexpectedly SUCCEEDED (rc=0) — no journal to replay" >&2
  exit 1
fi
echo "[verify]   ok: v2 --no-rollback deploy failed (rc=${DEPLOY_RC})"

if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_JOURNAL_KEY}" >/dev/null 2>&1; then
  echo "FAIL: no rollback journal at s3://${STATE_BUCKET}/${CONSUMER_JOURNAL_KEY}" >&2
  exit 1
fi
JOURNAL="$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_JOURNAL_KEY}" -)"
JOURNAL_OPS="$(printf '%s' "${JOURNAL}" | jq -r --arg pid "${ECHO_PARAM}" \
  '[.segments[]?.operations[]? | select((.physicalId // .previousState.physicalId) == $pid) | .changeType] | join(",")')"
if [ "${JOURNAL_OPS}" != "UPDATE" ]; then
  echo "FAIL: journal records op(s) '${JOURNAL_OPS}' for the echo parameter, expected exactly 'UPDATE'" >&2
  printf '%s' "${JOURNAL}" | jq '.segments[]?.operations' >&2
  exit 1
fi
JOURNAL_PREV_VALUE="$(printf '%s' "${JOURNAL}" | jq -r --arg pid "${ECHO_PARAM}" \
  '[.segments[]?.operations[]? | select((.physicalId // .previousState.physicalId) == $pid) | .previousState.properties.Value] | first // empty')"
if [ "${JOURNAL_PREV_VALUE}" != "${SHARED_EXPRESSION}" ]; then
  echo "FAIL: journaled previous Value is '${JOURNAL_PREV_VALUE}', expected the region-less expression" >&2
  exit 1
fi
echo "[verify]   ok: journal carries an UPDATE op whose previous Value is the region-less expression"
printf '%s' "${JOURNAL}" > "${LOGDIR}/journal-arm-a.json"
assert_no_reference_provenance "${LOGDIR}/journal-arm-a.json" "${JOURNAL_ECHO_PREVIOUS}" \
  "the journaled previousState of the echo"
aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" "${LOGDIR}/consumer-state-after-v2.json" >/dev/null
assert_recorded_region "${LOGDIR}/consumer-state-after-v2.json" "${ECHO_RECORD}" "${PRODUCER_REGION}" \
  "the SecretEcho record the failed v2 deploy wrote"

MID_ECHO_VALUE="$(aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${MID_ECHO_VALUE}" != "${PRODUCER_SECRET}" ]; then
  echo "FAIL: after the v2 deploy the echo parameter no longer holds the producer's secret" >&2
  exit 1
fi
MID_ECHO_DESC="$(aws ssm describe-parameters --region "${CONSUMER_REGION}" \
  --parameter-filters "Key=Name,Values=${ECHO_PARAM}" \
  --query 'Parameters[0].Description' --output text)"
if [ "${MID_ECHO_DESC}" != "cross-region secret echo (v2)" ]; then
  echo "FAIL: after the v2 deploy the echo Description is '${MID_ECHO_DESC}', expected 'cross-region secret echo (v2)' — the UPDATE did not land" >&2
  exit 1
fi
echo "[verify]   ok: the v2 UPDATE landed (Description=v2) and the value is still the producer's"

echo "[verify] phase 4: cdkd rollback ${CONSUMER_STACK} --force (expect exit 2 = partial)"
set +e
AWS_REGION="${CONSUMER_REGION}" ${CLI} rollback "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${CONSUMER_REGION}" --force \
  > "${LOGDIR}/rollback.log" 2>&1
ROLLBACK_RC=$?
set -e
sed 's/^/  /' "${LOGDIR}/rollback.log" || true
if [ "${ROLLBACK_RC}" -ne 2 ]; then
  echo "FAIL: cdkd rollback exited ${ROLLBACK_RC}, expected 2 (partial — one op refused, journal kept)" >&2
  exit 1
fi
echo "[verify]   ok: rollback exited 2 (partial)"

for needle in \
  'cannot re-resolve the secret reference' \
  "${SHARED_SECURE_PARAM}" \
  "${PRODUCER_REGION}" \
  "${CONSUMER_REGION}"; do
  if ! grep -qF -- "${needle}" "${LOGDIR}/rollback.log"; then
    echo "FAIL: the rollback refusal does not mention '${needle}'" >&2
    exit 1
  fi
done
echo "[verify]   ok: the refusal names the reference and BOTH regions"

for secret in "${PRODUCER_SECRET}" "${CONSUMER_SECRET}"; do
  if grep -qF -- "${secret}" "${LOGDIR}/rollback.log"; then
    echo "FAIL: the rollback output leaked a SecureString plaintext" >&2
    exit 1
  fi
done
echo "[verify]   ok: no plaintext in the rollback output"

POST_ECHO_VALUE="$(aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${POST_ECHO_VALUE}" = "${CONSUMER_SECRET}" ]; then
  echo "FAIL: the rollback replaced the live value with the CONSUMER region's secret — issue #2057, the exact wrong-region write this test exists to catch" >&2
  exit 1
fi
if [ "${POST_ECHO_VALUE}" != "${PRODUCER_SECRET}" ]; then
  echo "FAIL: after the refused rollback the echo parameter holds neither region's seeded value" >&2
  exit 1
fi
echo "[verify]   ok: the live value is STILL the producer region's secret"

POST_ECHO_DESC="$(aws ssm describe-parameters --region "${CONSUMER_REGION}" \
  --parameter-filters "Key=Name,Values=${ECHO_PARAM}" \
  --query 'Parameters[0].Description' --output text)"
if [ "${POST_ECHO_DESC}" != "cross-region secret echo (v2)" ]; then
  echo "FAIL: the refused rollback still applied the revert (Description is '${POST_ECHO_DESC}')" >&2
  exit 1
fi
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_JOURNAL_KEY}" >/dev/null 2>&1; then
  echo "FAIL: the journal was deleted after a partial rollback — a re-run would have nothing to retry" >&2
  exit 1
fi
echo "[verify]   ok: the revert did not apply and the journal is preserved for a re-run"

echo "[verify] phase 5: destroy ${CONSUMER_STACK} (${CONSUMER_REGION}) — arm A done"
AWS_REGION="${CONSUMER_REGION}" ${CLI} destroy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --force

assert_gone "echo parameter ${ECHO_PARAM} still exists after destroy" \
  aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}"
assert_gone "local-secret parameter ${LOCAL_SECRET_PARAM} still exists after destroy" \
  aws ssm get-parameter --name "${LOCAL_SECRET_PARAM}" --region "${CONSUMER_REGION}"
assert_gone "consumer state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"

# The live value is the producer's either way, so only the Description flip proves the replay
# wrote.
echo "[verify] phase 5b: arm A on v12 records -- deploy v1, fail v2, cdkd rollback completes"
MARKER_VALUE=v1 WITH_XREGION=true AWS_REGION="${CONSUMER_REGION}" ${CLI} deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --yes
aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" "${LOGDIR}/consumer-state-5b-v1.json" >/dev/null
assert_no_plaintext "consumer state.json after the 5b v1 deploy" "${LOGDIR}/consumer-state-5b-v1.json"
assert_recorded_region "${LOGDIR}/consumer-state-5b-v1.json" "${ECHO_RECORD}" "${PRODUCER_REGION}" \
  "the 5b SecretEcho record"

V12_DEPLOY_RC=0
MARKER_VALUE=v2 WITH_XREGION=true INJECT_FAIL=true AWS_REGION="${CONSUMER_REGION}" ${CLI} deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --no-rollback --yes > "${LOGDIR}/v12-v2-deploy.log" 2>&1 || V12_DEPLOY_RC=$?
sed 's/^/  /' "${LOGDIR}/v12-v2-deploy.log" || true
if [ "${V12_DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the 5b v2 --no-rollback deploy unexpectedly SUCCEEDED (rc=0) — no journal to replay" >&2
  exit 1
fi
assert_no_plaintext "the 5b v2 deploy output" "${LOGDIR}/v12-v2-deploy.log"
if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_JOURNAL_KEY}"; then
  echo "FAIL: no rollback journal after the 5b v2 deploy" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_JOURNAL_KEY}" "${LOGDIR}/journal-5b.json" >/dev/null
assert_recorded_region "${LOGDIR}/journal-5b.json" "${JOURNAL_ECHO_PREVIOUS}" "${PRODUCER_REGION}" \
  "the journaled previousState of the echo (5b)"
if [ "$(echo_description)" != "cross-region secret echo (v2)" ]; then
  echo "FAIL: the 5b v2 UPDATE did not land, so the rollback would have nothing to revert" >&2
  exit 1
fi

V12_ROLLBACK_RC=0
AWS_REGION="${CONSUMER_REGION}" ${CLI} rollback "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${CONSUMER_REGION}" --force \
  > "${LOGDIR}/v12-rollback.log" 2>&1 || V12_ROLLBACK_RC=$?
sed 's/^/  /' "${LOGDIR}/v12-rollback.log" || true
assert_no_plaintext "the 5b rollback output" "${LOGDIR}/v12-rollback.log"
if grep -qF -- 'cannot re-resolve the secret reference' "${LOGDIR}/v12-rollback.log"; then
  echo "FAIL: the rollback refused a reference whose journaled record names its region (the pre-#4847 behaviour)" >&2
  exit 1
fi
if [ "${V12_ROLLBACK_RC}" -ne 0 ]; then
  echo "FAIL: cdkd rollback exited ${V12_ROLLBACK_RC} on the v12 journal; expected 0" >&2
  exit 1
fi
V12_ROLLBACK_VALUE="$(echo_value)"
if [ "${V12_ROLLBACK_VALUE}" = "${CONSUMER_SECRET}" ]; then
  echo "FAIL: the rollback wrote the CONSUMER region's secret onto the live parameter — issue #2057's wrong-region write" >&2
  exit 1
fi
if [ "${V12_ROLLBACK_VALUE}" != "${PRODUCER_SECRET}" ]; then
  echo "FAIL: after the 5b rollback the echo parameter holds neither region's seeded value" >&2
  exit 1
fi
if [ "$(echo_description)" != "${ECHO_DESCRIPTION_V1}" ]; then
  echo "FAIL: the 5b rollback exited 0 but did not restore the v1 Description — the revert was not applied" >&2
  exit 1
fi
assert_gone "the journal survived a rollback that completed" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_JOURNAL_KEY}"
echo "[verify]   ok: the v12 rollback completed (rc=0), restored v1 and wrote the PRODUCER region's value"

echo "[verify] phase 5c: destroy ${CONSUMER_STACK} again, so arm B starts from a stack that never read across a region"
AWS_REGION="${CONSUMER_REGION}" ${CLI} destroy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --force
assert_gone "echo parameter ${ECHO_PARAM} still exists after the 5c destroy" \
  aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}"
assert_gone "consumer state file still exists after the 5c destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"

echo "[verify] phase 6a: deploy ${CONSUMER_STACK} v1 with NO cross-region read"
MARKER_VALUE=v1 AWS_REGION="${CONSUMER_REGION}" ${CLI} deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --yes

LOCAL_ONLY_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)"
LOCAL_ONLY_READS="$(printf '%s' "${LOCAL_ONLY_STATE}" | jq -r '(.outputReads // []) | length')"
if [ "${LOCAL_ONLY_READS}" != "0" ]; then
  echo "FAIL: the local-only deploy recorded ${LOCAL_ONLY_READS} outputRead(s); arm B needs a stack that has never read across a region" >&2
  printf '%s' "${LOCAL_ONLY_STATE}" | jq '.outputReads' >&2
  exit 1
fi
BASE_ECHO_VALUE="$(aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${BASE_ECHO_VALUE}" != "${LOCAL_LITERAL_VALUE}" ]; then
  echo "FAIL: the local-only echo value is '${BASE_ECHO_VALUE}', expected the literal" >&2
  exit 1
fi
echo "[verify]   ok: no cross-stack read on record, echo holds the local literal"

echo "[verify] phase 6b: deploy v2 that BOTH introduces the cross-region read AND fails"
set +e
MARKER_VALUE=v2 WITH_XREGION=true INJECT_FAIL=true AWS_REGION="${CONSUMER_REGION}" \
  ${CLI} deploy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --no-rollback --yes > "${LOGDIR}/armb-deploy.log" 2>&1
ARMB_RC=$?
set -e
sed 's/^/  /' "${LOGDIR}/armb-deploy.log" || true
if [ "${ARMB_RC}" -eq 0 ]; then
  echo "FAIL: the arm-B deploy unexpectedly SUCCEEDED (rc=0) — no journal to replay" >&2
  exit 1
fi
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_JOURNAL_KEY}" >/dev/null 2>&1; then
  echo "FAIL: no rollback journal after the arm-B deploy" >&2
  exit 1
fi

ARMB_ECHO_VALUE="$(aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${ARMB_ECHO_VALUE}" != "${PRODUCER_SECRET}" ]; then
  echo "FAIL: after the arm-B deploy the echo parameter does not hold the producer's secret — the UPDATE that introduces the read did not complete, so there is nothing to roll back" >&2
  exit 1
fi

ARMB_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -)"
ARMB_READ_REGIONS="$(printf '%s' "${ARMB_STATE}" | jq -r --arg s "${PRODUCER_STACK}" \
  '[.outputReads[]? | select(.sourceStack == $s) | .sourceRegion] | unique | join(",")')"
if [ "${ARMB_READ_REGIONS}" != "${PRODUCER_REGION}" ]; then
  echo "FAIL: the FAILED deploy persisted producer region(s) '${ARMB_READ_REGIONS}', expected '${PRODUCER_REGION}' — a non-success save is dropping this session's cross-stack reads (issue #2057 blocker)" >&2
  printf '%s' "${ARMB_STATE}" | jq '.outputReads' >&2
  exit 1
fi
echo "[verify]   ok: the FAILED deploy recorded sourceRegion=${PRODUCER_REGION}"

# Strip AFTER the failed deploy: in this arm the token is only in the record that deploy writes.
echo "[verify] phase 6s: strip the provenance the FAILED deploy recorded (the pre-v12 shape)"
strip_reference_provenance "${CONSUMER_STATE_KEY}" consumer-armb "${ECHO_RECORD}" \
  "the SecretEcho record the failed arm-B deploy wrote"

echo "[verify] phase 6c: cdkd rollback ${CONSUMER_STACK} --force (expect exit 2 = partial)"
set +e
AWS_REGION="${CONSUMER_REGION}" ${CLI} rollback "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${CONSUMER_REGION}" --force \
  > "${LOGDIR}/armb-rollback.log" 2>&1
ARMB_ROLLBACK_RC=$?
set -e
sed 's/^/  /' "${LOGDIR}/armb-rollback.log" || true
if [ "${ARMB_ROLLBACK_RC}" -ne 2 ]; then
  echo "FAIL: arm-B rollback exited ${ARMB_ROLLBACK_RC}, expected 2 — the read this deploy introduced was not on record, so the replay resolved it in '${CONSUMER_REGION}'" >&2
  exit 1
fi
if ! grep -qF -- 'cannot re-resolve the secret reference' "${LOGDIR}/armb-rollback.log"; then
  echo "FAIL: the arm-B rollback did not refuse the region-ambiguous reference" >&2
  exit 1
fi
for secret in "${PRODUCER_SECRET}" "${CONSUMER_SECRET}"; do
  if grep -qF -- "${secret}" "${LOGDIR}/armb-rollback.log"; then
    echo "FAIL: the arm-B rollback output leaked a SecureString plaintext" >&2
    exit 1
  fi
done
ARMB_POST_VALUE="$(aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${ARMB_POST_VALUE}" = "${CONSUMER_SECRET}" ]; then
  echo "FAIL: the arm-B rollback wrote the CONSUMER region's secret to the live resource" >&2
  exit 1
fi
if [ "${ARMB_POST_VALUE}" != "${PRODUCER_SECRET}" ]; then
  echo "FAIL: the arm-B rollback applied its revert (value is now '${ARMB_POST_VALUE}') instead of refusing" >&2
  exit 1
fi
echo "[verify]   ok: arm B refused, and the live value is untouched"

echo "[verify] phase 6d: restore the arm-B record's provenance, then cdkd rollback completes"
restore_reference_provenance "${CONSUMER_STATE_KEY}" consumer-armb "${ECHO_RECORD}" \
  "the arm-B SecretEcho record"
ARMB_V12_ROLLBACK_RC=0
AWS_REGION="${CONSUMER_REGION}" ${CLI} rollback "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${CONSUMER_REGION}" --force \
  > "${LOGDIR}/armb-v12-rollback.log" 2>&1 || ARMB_V12_ROLLBACK_RC=$?
sed 's/^/  /' "${LOGDIR}/armb-v12-rollback.log" || true
assert_no_plaintext "the 6d rollback output" "${LOGDIR}/armb-v12-rollback.log"
if grep -qF -- 'cannot re-resolve the secret reference' "${LOGDIR}/armb-v12-rollback.log"; then
  echo "FAIL: the 6d rollback refused a reference whose record names its region (the pre-#4847 behaviour)" >&2
  exit 1
fi
if [ "${ARMB_V12_ROLLBACK_RC}" -ne 0 ]; then
  echo "FAIL: the 6d rollback exited ${ARMB_V12_ROLLBACK_RC}; expected 0" >&2
  exit 1
fi
ARMB_V12_VALUE="$(echo_value)"
if [ "${ARMB_V12_VALUE}" = "${CONSUMER_SECRET}" ]; then
  echo "FAIL: the 6d rollback wrote the CONSUMER region's secret onto the live parameter" >&2
  exit 1
fi
if [ "${ARMB_V12_VALUE}" != "${LOCAL_LITERAL_VALUE}" ]; then
  echo "FAIL: the 6d rollback did not restore the pre-read literal (live value is neither the literal nor the consumer region's secret)" >&2
  exit 1
fi
if [ "$(echo_description)" != "${ECHO_DESCRIPTION_V1}" ]; then
  echo "FAIL: the 6d rollback did not restore the v1 Description" >&2
  exit 1
fi
assert_gone "the journal survived the 6d rollback that completed" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_JOURNAL_KEY}"
echo "[verify]   ok: the v12 arm-B rollback completed (rc=0) and restored the pre-read literal"

echo "[verify] phase 7a: destroy ${CONSUMER_STACK} (${CONSUMER_REGION})"
AWS_REGION="${CONSUMER_REGION}" ${CLI} destroy "${CONSUMER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --force

assert_gone "echo parameter ${ECHO_PARAM} still exists after the arm-B destroy" \
  aws ssm get-parameter --name "${ECHO_PARAM}" --region "${CONSUMER_REGION}"
assert_gone "consumer state file still exists after the arm-B destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"

echo "[verify] phase 7b: destroy ${PRODUCER_STACK} (${PRODUCER_REGION})"
AWS_REGION="${PRODUCER_REGION}" ${CLI} destroy "${PRODUCER_STACK}" \
  --state-bucket "${STATE_BUCKET}" --force

assert_gone "producer probe parameter still exists after destroy" \
  aws ssm get-parameter --name "${PRODUCER_PROBE_PARAM}" --region "${PRODUCER_REGION}"
assert_gone "producer state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_STATE_KEY}"

echo "[verify] phase 7c: delete the seeded SecureString in both regions"
aws ssm delete-parameter --name "${SHARED_SECURE_PARAM}" --region "${PRODUCER_REGION}" >/dev/null
aws ssm delete-parameter --name "${SHARED_SECURE_PARAM}" --region "${CONSUMER_REGION}" >/dev/null
assert_gone "seeded SecureString still exists in ${PRODUCER_REGION}" \
  aws ssm get-parameter --name "${SHARED_SECURE_PARAM}" --region "${PRODUCER_REGION}"
assert_gone "seeded SecureString still exists in ${CONSUMER_REGION}" \
  aws ssm get-parameter --name "${SHARED_SECURE_PARAM}" --region "${CONSUMER_REGION}"

assert_gone "the injected failing queue exists — it should never have been created" \
  aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}" --region "${CONSUMER_REGION}"


echo ""
echo "[verify] PASS: rollback-cross-region-secret — on v12 records drift, scrub, drift --revert and both rollbacks resolved each reference in the region its record names and never wrote the consumer region's secret; on pre-v12 records every one of them still refused; both regions are clean"
