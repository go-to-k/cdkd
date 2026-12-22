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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

STACK="CdkdTypeChangeReplacementExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/type-change-replacement"
CLI="node ${REPO_ROOT}/dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET env var is required"
  exit 1
fi

STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"

# A replaced log group takes a new name generation, so each v2 name is derived and remembered for
# the leak checks.
SUBJECT_PARAM="/cdkd-integ/${STACK}/subject"
SUBJECT_TOPIC_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:${STACK}-subject"
OVERLAP_NAME="/cdkd-integ/${STACK}/overlap" # parameter in v1, log group in v2
EQUALBAGS_PREFIX="${STACK}-EqualBags-"
EQUALBAGS_TOPIC_ARN=""
EQUALBAGS_LOG_GROUP=""
EQUALBAGS_LOG_GROUPS=()
FAILING_QUEUE_NAME="${STACK}-failing-queue"

LOG_DIR="$(mktemp -d)"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET} logs=${LOG_DIR}"

state_field() { # usage: state_field <logicalId> <field>
  local body
  body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  jq -r --arg id "$1" --arg f "$2" '.resources[$id][$f] // "MISSING"' <<<"${body}"
}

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

equalbags_log_group_at() { # usage: equalbags_log_group_at <generation>
  local suffix
  suffix="$(state_name_suffix EqualBags "$1")" || return 1
  [ -n "${suffix}" ] || return 1
  printf '%s' "/cdkd/${EQUALBAGS_PREFIX}${suffix}"
}

state_superseded() {
  local body
  body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  jq -r '(.supersededResources // [])[] | "\(.logicalId) \(.state.resourceType) \(.state.physicalId)"' <<<"${body}" | LC_ALL=C sort
}

state_resource_count() {
  local body
  body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  jq '(.resources // {}) | length' <<<"${body}"
}

# describe-log-groups returns an empty list for an unknown name, so this is a strict capture, not
# a gone-probe.
log_group_state() { # usage: log_group_state <name>
  local out
  out="$(aws logs describe-log-groups --log-group-name-prefix "$1" --region "${REGION}" \
    --query "logGroups[?logGroupName=='$1'].logGroupName" --output text)" || return 1
  if [ "${out}" = "$1" ]; then echo present; else echo absent; fi
}

require_state_field() { # usage: require_state_field <step> <logicalId> <field> <expected>
  local got
  got="$(state_field "$2" "$3")"
  if [ "${got}" != "$4" ]; then
    echo "[verify] FAIL ($1): state ${2}.${3} is '${got}' (expected '$4')"
    exit 1
  fi
}

assert_v1_world() { # usage: assert_v1_world <step>
  local step="$1" lg
  if ! aws ssm get-parameter --name "${SUBJECT_PARAM}" --region "${REGION}" >/dev/null; then
    echo "[verify] FAIL (${step}): Subject's SSM parameter ${SUBJECT_PARAM} does not exist"
    exit 1
  fi
  if ! aws ssm get-parameter --name "${OVERLAP_NAME}" --region "${REGION}" >/dev/null; then
    echo "[verify] FAIL (${step}): Overlap's SSM parameter ${OVERLAP_NAME} does not exist"
    exit 1
  fi
  if ! aws sns get-topic-attributes --topic-arn "${EQUALBAGS_TOPIC_ARN}" --region "${REGION}" >/dev/null; then
    echo "[verify] FAIL (${step}): EqualBags' topic ${EQUALBAGS_TOPIC_ARN} does not exist"
    exit 1
  fi
  assert_gone "(${step}) Subject's v2 topic ${SUBJECT_TOPIC_ARN} exists in the v1 world" \
    aws sns get-topic-attributes --topic-arn "${SUBJECT_TOPIC_ARN}" --region "${REGION}"
  lg="$(log_group_state "${OVERLAP_NAME}")"
  if [ "${lg}" != "absent" ]; then
    echo "[verify] FAIL (${step}): Overlap's v2 log group ${OVERLAP_NAME} exists in the v1 world"
    exit 1
  fi
  local high g name
  high="$(state_field EqualBags nameGenerationHigh)" || exit 1
  [ "${high}" = "MISSING" ] && high=0
  case "${high}" in
    0 | [1-9] | [1-9][0-9]) ;;
    *) echo "[verify] FAIL (${step}): EqualBags records nameGenerationHigh '${high}', not a number"; exit 1 ;;
  esac
  g=1
  while [ "${g}" -le "${high}" ]; do
    name="$(equalbags_log_group_at "${g}")" || { echo "[verify] FAIL (${step}): could not derive EqualBags' generation-${g} name"; exit 1; }
    lg="$(log_group_state "${name}")"
    if [ "${lg}" != "absent" ]; then
      echo "[verify] FAIL (${step}): EqualBags' generation-${g} log group ${name} exists in the v1 world"
      exit 1
    fi
    g=$((g + 1))
  done
  for name in ${EQUALBAGS_LOG_GROUPS[@]+"${EQUALBAGS_LOG_GROUPS[@]}"}; do
    lg="$(log_group_state "${name}")"
    if [ "${lg}" != "absent" ]; then
      echo "[verify] FAIL (${step}): EqualBags' v2 log group ${name} exists in the v1 world"
      exit 1
    fi
  done
  require_state_field "${step}" Subject resourceType AWS::SSM::Parameter
  require_state_field "${step}" Subject physicalId "${SUBJECT_PARAM}"
  require_state_field "${step}" Overlap resourceType AWS::SSM::Parameter
  require_state_field "${step}" Overlap physicalId "${OVERLAP_NAME}"
  require_state_field "${step}" EqualBags resourceType AWS::SNS::Topic
  require_state_field "${step}" EqualBags physicalId "${EQUALBAGS_TOPIC_ARN}"
  local count
  count="$(state_resource_count)"
  if [ "${count}" != "3" ]; then
    echo "[verify] FAIL (${step}): state records ${count} resource(s) (expected 3)"
    exit 1
  fi
  local sup
  sup="$(state_superseded)" || exit 1
  if [ -n "${sup}" ]; then
    echo "[verify] FAIL (${step}): state still records superseded resources in the v1 world (the next deploy would delete them):"
    printf '%s\n' "${sup}" | sed 's/^/    /'
    exit 1
  fi
}

assert_v2_world() { # usage: assert_v2_world <step> [kept]
  local step="$1" old="${2:-gone}" lg
  if [ "${old}" = "kept" ]; then
    assert_v2_old_kept "${step}"
  else
    assert_v2_old_gone "${step}"
  fi
  if ! aws sns get-topic-attributes --topic-arn "${SUBJECT_TOPIC_ARN}" --region "${REGION}" >/dev/null; then
    echo "[verify] FAIL (${step}): Subject's new topic ${SUBJECT_TOPIC_ARN} does not exist"
    exit 1
  fi
  lg="$(log_group_state "${OVERLAP_NAME}")"
  if [ "${lg}" != "present" ]; then
    echo "[verify] FAIL (${step}): Overlap's new log group ${OVERLAP_NAME} does not exist — the old resource's delete may have been aimed at it"
    exit 1
  fi
  local gen
  gen="$(state_field EqualBags nameGeneration)" || exit 1
  case "${gen}" in
    [1-9] | [1-9][0-9]) ;;
    *) echo "[verify] FAIL (${step}): EqualBags records nameGeneration '${gen}', expected the replacement's (>= 1)"; exit 1 ;;
  esac
  EQUALBAGS_LOG_GROUP="$(equalbags_log_group_at "${gen}")" || { echo "[verify] FAIL (${step}): could not derive EqualBags' generation-${gen} name"; exit 1; }
  case " ${EQUALBAGS_LOG_GROUPS[*]-} " in
    *" ${EQUALBAGS_LOG_GROUP} "*) ;;
    *) EQUALBAGS_LOG_GROUPS+=("${EQUALBAGS_LOG_GROUP}") ;;
  esac
  lg="$(log_group_state "${EQUALBAGS_LOG_GROUP}")"
  if [ "${lg}" != "present" ]; then
    echo "[verify] FAIL (${step}): EqualBags' new log group ${EQUALBAGS_LOG_GROUP} does not exist — the Type change was swallowed"
    exit 1
  fi
  require_state_field "${step}" Subject resourceType AWS::SNS::Topic
  require_state_field "${step}" Subject physicalId "${SUBJECT_TOPIC_ARN}"
  require_state_field "${step}" Overlap resourceType AWS::Logs::LogGroup
  require_state_field "${step}" Overlap physicalId "${OVERLAP_NAME}"
  require_state_field "${step}" EqualBags resourceType AWS::Logs::LogGroup
  require_state_field "${step}" EqualBags physicalId "${EQUALBAGS_LOG_GROUP}"
}

assert_v2_old_gone() { # usage: assert_v2_old_gone <step>
  local step="$1" sup
  assert_gone "(${step}) Subject's OLD SSM parameter ${SUBJECT_PARAM} still exists" \
    aws ssm get-parameter --name "${SUBJECT_PARAM}" --region "${REGION}"
  assert_gone "(${step}) Overlap's OLD SSM parameter ${OVERLAP_NAME} still exists" \
    aws ssm get-parameter --name "${OVERLAP_NAME}" --region "${REGION}"
  assert_gone "(${step}) EqualBags' OLD topic ${EQUALBAGS_TOPIC_ARN} still exists — the Type change was swallowed" \
    aws sns get-topic-attributes --topic-arn "${EQUALBAGS_TOPIC_ARN}" --region "${REGION}"
  sup="$(state_superseded)" || exit 1
  if [ -n "${sup}" ]; then
    echo "[verify] FAIL (${step}): state still records superseded resources after a successful deploy:"
    printf '%s\n' "${sup}" | sed 's/^/    /'
    exit 1
  fi
}

assert_v2_old_kept() { # usage: assert_v2_old_kept <step>
  local step="$1" sup want
  if ! aws ssm get-parameter --name "${SUBJECT_PARAM}" --region "${REGION}" >/dev/null; then
    echo "[verify] FAIL (${step}): Subject's OLD SSM parameter ${SUBJECT_PARAM} is gone after a failed deploy (its delete must wait for the cleanup phase)"
    exit 1
  fi
  if ! aws ssm get-parameter --name "${OVERLAP_NAME}" --region "${REGION}" >/dev/null; then
    echo "[verify] FAIL (${step}): Overlap's OLD SSM parameter ${OVERLAP_NAME} is gone after a failed deploy (its delete must wait for the cleanup phase)"
    exit 1
  fi
  if ! aws sns get-topic-attributes --topic-arn "${EQUALBAGS_TOPIC_ARN}" --region "${REGION}" >/dev/null; then
    echo "[verify] FAIL (${step}): EqualBags' OLD topic ${EQUALBAGS_TOPIC_ARN} is gone after a failed deploy (its delete must wait for the cleanup phase)"
    exit 1
  fi
  sup="$(state_superseded)" || exit 1
  want="$(printf '%s\n' \
    "EqualBags AWS::SNS::Topic ${EQUALBAGS_TOPIC_ARN}" \
    "Overlap AWS::SSM::Parameter ${OVERLAP_NAME}" \
    "Subject AWS::SSM::Parameter ${SUBJECT_PARAM}" | LC_ALL=C sort)"
  if [ "${sup}" != "${want}" ]; then
    echo "[verify] FAIL (${step}): state's superseded resources after the failed deploy are not the three old ones under their OLD types:"
    printf '%s\n' "${sup}" | sed 's/^/    got:      /'
    printf '%s\n' "${want}" | sed 's/^/    expected: /'
    exit 1
  fi
}

resolve_equalbags_names() {
  local arn name
  arn="$(state_field EqualBags physicalId)" || return 1
  name="${arn##*:}"
  if [ "${arn}" != "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${name}" ] \
    || ! grep -qE "^${EQUALBAGS_PREFIX}[0-9a-f]{12}\$" <<<"${name}"; then
    echo "[verify] FAIL: EqualBags' recorded topic '${arn}' is not the generated ${EQUALBAGS_PREFIX}<12 hex>"
    exit 1
  fi
  EQUALBAGS_TOPIC_ARN="${arn}"
}

aggressive_cleanup() {
  echo "[verify] aggressive cleanup: sweeping every fixture physical name"
  (
  set +eu
  local q_url
  aws ssm delete-parameter --name "${SUBJECT_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${OVERLAP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws sns delete-topic --topic-arn "${SUBJECT_TOPIC_ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-log-group --log-group-name "${OVERLAP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  # The case guard keeps an empty STACK from widening the sweep.
  case "${STACK:-}" in
    CdkdTypeChange?*)
      for t in $(aws sns list-topics --region "${REGION}" --query 'Topics[].TopicArn' --output text 2>/dev/null); do
        case "${t##*:}" in "${EQUALBAGS_PREFIX}"?*) aws sns delete-topic --topic-arn "${t}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
      done
      for lg in $(aws logs describe-log-groups --log-group-name-prefix "/cdkd/${EQUALBAGS_PREFIX}" --region "${REGION}" \
        --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
        aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *) echo "[verify] teardown sweep refused: STACK='${STACK:-}' is not this fixture's stack" >&2 ;;
  esac
  q_url="$(aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}" --region "${REGION}" \
    --query 'QueueUrl' --output text 2>/dev/null || true)"
  if [ -n "${q_url}" ] && [ "${q_url}" != "None" ]; then
    aws sqs delete-queue --queue-url "${q_url}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  )
}

# The case guard keeps an empty STACK from deleting every stack's S3 prefix.
remove_state_prefix() {
  case "${STACK:-}" in
    CdkdTypeChange?*)
      aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
      ;;
    *)
      echo "[verify] WARN: teardown sweep refused — STACK='${STACK:-}' is not this fixture's stack" >&2
      ;;
  esac
}

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup (deploy/rollback logs kept in ${LOG_DIR})"
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${STACK}"
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    aggressive_cleanup
  fi
  # Remove the state sidecars only after the name sweep.
  echo "[verify] cleanup: remove sidecars"
  remove_state_prefix
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

RUN_RC=0
run_logged() { # usage: run_logged <log-file> <command...>
  local log="$1"
  shift
  set +e
  "$@" >"${log}" 2>&1
  RUN_RC=$?
  set -e
  sed 's/^/  /' "${log}" || true
}

assert_readopted() { # usage: assert_readopted <step> <log>
  local row
  for row in "Subject ${SUBJECT_PARAM}" "Overlap ${OVERLAP_NAME}" "EqualBags ${EQUALBAGS_TOPIC_ARN}"; do
    if ! grep -qF "Rollback: the old resource of ${row% *} (${row#* }) was not deleted yet — re-adopting it" "$2"; then
      echo "[verify] FAIL ($1): the rollback did not say it re-adopted old ${row% *} (${row#* }) (output above)"
      exit 1
    fi
  done
}

echo "[verify] step 0: install + build cdkd (root) + fixture deps, then a pre-run sweep"
(cd "${REPO_ROOT}" && CI=true pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi
aggressive_cleanup
remove_state_prefix

echo "[verify] step 1: deploy ${STACK} v1"
run_logged "${LOG_DIR}/1-v1.log" env TYPE_VARIANT=v1 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
if [ "${RUN_RC}" -ne 0 ]; then
  echo "[verify] FAIL (step 1): v1 deploy exited ${RUN_RC} (output above)"
  exit 1
fi
resolve_equalbags_names
assert_v1_world "step 1"
# EqualBags' recorded bag must equal the v2 declared one, or the no-op skip this covers is never
# exercised.
STATE_BODY_V1="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
EQUALBAGS_RECORDED="$(jq -cS '.resources.EqualBags.properties' <<<"${STATE_BODY_V1}")"
EQUALBAGS_DECLARED="$(jq -cnS --arg stack "${STACK}" '{Tags: [{Key: "cdkd-integ-fixture", Value: $stack}]}')"
if [ "${EQUALBAGS_RECORDED}" != "${EQUALBAGS_DECLARED}" ]; then
  echo "[verify] FAIL (step 1): EqualBags' recorded bag is not the bag both of its types declare, so the #3036 arm would be vacuous"
  echo "    recorded: ${EQUALBAGS_RECORDED}"
  echo "    declared: ${EQUALBAGS_DECLARED}"
  exit 1
fi
echo "[verify] step 1 ok: v1 deployed — two parameters and a topic, state records the v1 types"

echo "[verify] step 2: deploy v2 WITHOUT --force-stateful-recreation (expect the stateful refusal, keyed on the OLD type)"
run_logged "${LOG_DIR}/2-refused.log" env TYPE_VARIANT=v2 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
if [ "${RUN_RC}" -eq 0 ]; then
  echo "[verify] FAIL (step 2): the v2 deploy SUCCEEDED without --force-stateful-recreation — the stateful guard did not evaluate the SSM parameter being destroyed"
  exit 1
fi
if ! grep -q -- '--force-stateful-recreation' "${LOG_DIR}/2-refused.log"; then
  echo "[verify] FAIL (step 2): the deploy failed, but not with the stateful refusal (no --force-stateful-recreation in its output)"
  exit 1
fi
# Capture first: under pipefail, `grep | grep -q` can fail on the first grep's SIGPIPE.
REFUSAL_LINES="$(grep -- '--force-stateful-recreation' "${LOG_DIR}/2-refused.log" || true)"
if ! grep -q 'Subject (AWS::SSM::Parameter)' <<<"${REFUSAL_LINES}"; then
  echo "[verify] FAIL (step 2): the stateful refusal does not name 'Subject (AWS::SSM::Parameter)' — the wording moved, or the wrong row / type was evaluated"
  exit 1
fi
assert_v1_world "step 2"
echo "[verify] step 2 ok: refused on the stateful OLD type; AWS and state unchanged"

echo "[verify] step 3: deploy v2 + INJECT_FAIL with the consent flag (expect FAILURE after the replacements, then a clean AUTOMATIC rollback)"
run_logged "${LOG_DIR}/3-autorollback.log" env TYPE_VARIANT=v2 INJECT_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --force-stateful-recreation
if [ "${RUN_RC}" -eq 0 ]; then
  echo "[verify] FAIL (step 3): the INJECT_FAIL deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! grep -q 'Reversing replacement of Subject' "${LOG_DIR}/3-autorollback.log"; then
  echo "[verify] FAIL (step 3): the automatic rollback did not reverse Subject's replacement — the deploy failed before the Type change landed, so this arm was not exercised"
  exit 1
fi
if ! grep -q 'Reversing replacement of Overlap' "${LOG_DIR}/3-autorollback.log"; then
  echo "[verify] FAIL (step 3): the automatic rollback did not reverse Overlap's replacement (equal physical ids across two types must still classify as a replacement)"
  exit 1
fi
if ! grep -q 'Reversing replacement of EqualBags' "${LOG_DIR}/3-autorollback.log"; then
  echo "[verify] FAIL (step 3): the automatic rollback did not reverse EqualBags' replacement — the Type change was swallowed by the no-op skip (#3036)"
  exit 1
fi
assert_gone "(step 3) FailingQueue ${FAILING_QUEUE_NAME} exists — the injected CreateQueue should have been rejected" \
  aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}" --region "${REGION}"
assert_v1_world "step 3"
assert_readopted "step 3" "${LOG_DIR}/3-autorollback.log"
STEP3_HIGH="$(state_field EqualBags nameGenerationHigh)"
if [ "${STEP3_HIGH}" != "1" ]; then
  echo "[verify] FAIL (step 3): EqualBags records nameGenerationHigh '${STEP3_HIGH}' after the rollback, expected 1"
  exit 1
fi
echo "[verify] step 3 ok: automatic rollback re-adopted each OLD resource under its old type and deleted each new resource"

echo "[verify] step 4: the same failing deploy under --no-rollback (expect v2 to have landed and the journal to record BOTH types)"
run_logged "${LOG_DIR}/4-norollback.log" env TYPE_VARIANT=v2 INJECT_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --force-stateful-recreation --no-rollback
if [ "${RUN_RC}" -eq 0 ]; then
  echo "[verify] FAIL (step 4): the INJECT_FAIL --no-rollback deploy unexpectedly SUCCEEDED"
  exit 1
fi
assert_v2_world "step 4" kept
for row in "Subject ${SUBJECT_PARAM}" "Overlap ${OVERLAP_NAME}" "EqualBags ${EQUALBAGS_TOPIC_ARN}"; do
  if ! grep -qF "Old ${row% *} (${row#* }) was not deleted: the deploy failed first" "${LOG_DIR}/4-norollback.log"; then
    echo "[verify] FAIL (step 4): the failed deploy did not say old ${row% *} (${row#* }) was not deleted (output above)"
    exit 1
  fi
done
JOURNAL_BODY="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
JOURNAL_TYPES="$(jq -r '.segments[-1].operations[] | "\(.logicalId) \(.resourceType) \(.previousResourceType // "MISSING")"' <<<"${JOURNAL_BODY}" | sort)"
EXPECTED_JOURNAL_TYPES="$(printf '%s\n' \
  'EqualBags AWS::Logs::LogGroup AWS::SNS::Topic' \
  'Overlap AWS::Logs::LogGroup AWS::SSM::Parameter' \
  'Subject AWS::SNS::Topic AWS::SSM::Parameter' | sort)"
if [ "${JOURNAL_TYPES}" != "${EXPECTED_JOURNAL_TYPES}" ]; then
  echo "[verify] FAIL (step 4): the journal does not record both types per replacement:"
  printf '%s\n' "${JOURNAL_TYPES}" | sed 's/^/    got:      /'
  printf '%s\n' "${EXPECTED_JOURNAL_TYPES}" | sed 's/^/    expected: /'
  exit 1
fi
echo "[verify] step 4 ok: v2 landed under --no-rollback with every old resource kept; the journal names the old AND the new type of all three ops"

echo "[verify] step 4a: cdkd rollback ${STACK} --force (expect v1 restored, journal cleared, exit 0)"
run_logged "${LOG_DIR}/4a-rollback.log" ${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force
if [ "${RUN_RC}" -ne 0 ]; then
  echo "[verify] FAIL (step 4a): cdkd rollback exited ${RUN_RC} (output above)"
  exit 1
fi
assert_v1_world "step 4a"
assert_readopted "step 4a" "${LOG_DIR}/4a-rollback.log"
assert_gone "(step 4a) rollback journal still present after a clean rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "[verify] step 4a ok: cdkd rollback reversed all three Type changes, re-adopting each old resource"

echo "[verify] step 5: deploy v2 for real"
run_logged "${LOG_DIR}/5-v2.log" env TYPE_VARIANT=v2 \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --force-stateful-recreation
if [ "${RUN_RC}" -ne 0 ]; then
  echo "[verify] FAIL (step 5): the v2 deploy exited ${RUN_RC} (output above)"
  exit 1
fi
assert_v2_world "step 5"
V2_COUNT="$(state_resource_count)"
if [ "${V2_COUNT}" != "3" ]; then
  echo "[verify] FAIL (step 5): state records ${V2_COUNT} resource(s) (expected 3)"
  exit 1
fi
echo "[verify] step 5 ok: the cleanup phase deleted each old resource through its own type, each new one created, state records the v2 types"

echo "[verify] step 6: re-deploy v2 (expect 'No changes detected')"
run_logged "${LOG_DIR}/6-noop.log" env TYPE_VARIANT=v2 \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --force-stateful-recreation
if [ "${RUN_RC}" -ne 0 ]; then
  echo "[verify] FAIL (step 6): the v2 re-deploy exited ${RUN_RC} (output above)"
  exit 1
fi
if ! grep -qi 'No changes detected' "${LOG_DIR}/6-noop.log"; then
  echo "[verify] FAIL (step 6): the v2 re-deploy was not a no-op — state does not hold the v2 types, so the Type change is re-planned on every deploy"
  exit 1
fi
assert_v2_world "step 6"
echo "[verify] step 6 ok: the second v2 deploy had nothing to do"

echo "[verify] step 7: cdkd destroy ${STACK} --force"
run_logged "${LOG_DIR}/7-destroy.log" ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
if [ "${RUN_RC}" -ne 0 ]; then
  echo "[verify] FAIL (step 7): destroy exited ${RUN_RC} (output above)"
  exit 1
fi

echo "[verify] step 7a: assert destroy is clean (state gone, every physical name from BOTH variants gone)"
assert_gone "state.json still present after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "Subject's SSM parameter ${SUBJECT_PARAM} still exists after destroy" \
  aws ssm get-parameter --name "${SUBJECT_PARAM}" --region "${REGION}"
assert_gone "Overlap's SSM parameter ${OVERLAP_NAME} still exists after destroy" \
  aws ssm get-parameter --name "${OVERLAP_NAME}" --region "${REGION}"
assert_gone "Subject's topic ${SUBJECT_TOPIC_ARN} still exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${SUBJECT_TOPIC_ARN}" --region "${REGION}"
assert_gone "EqualBags' topic ${EQUALBAGS_TOPIC_ARN} still exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${EQUALBAGS_TOPIC_ARN}" --region "${REGION}"
assert_gone "FailingQueue ${FAILING_QUEUE_NAME} still exists after destroy" \
  aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}" --region "${REGION}"
for lg_name in "${OVERLAP_NAME}" ${EQUALBAGS_LOG_GROUPS[@]+"${EQUALBAGS_LOG_GROUPS[@]}"}; do
  LG_AFTER="$(log_group_state "${lg_name}")"
  if [ "${LG_AFTER}" != "absent" ]; then
    echo "[verify] FAIL (step 7a): log group ${lg_name} still exists after destroy"
    exit 1
  fi
done
echo "[verify] step 7a ok: destroy clean, 0 orphans"

echo "[verify] step 8: cleanup — remove the events sidecars so the integ leaves nothing behind"
remove_state_prefix
# --recursive is required: a delimited listing shows only `PRE <region>/`, so the check could
# never fail.
REMAINING="$(aws s3 ls "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive 2>&1 || true)"
if grep -E -q '\.(jsonl|json)$' <<<"${REMAINING}"; then
  echo "[verify] FAIL (step 8): sidecar not fully removed for ${STACK}:"
  sed 's/^/  /' <<<"${REMAINING}"
  exit 1
fi
echo "[verify] step 8 ok: sidecars removed"

trap - EXIT INT TERM
echo "[verify] PASS — a resource Type change is a replacement routed per half, forward and in both rollbacks"
