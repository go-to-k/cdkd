#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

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

[ -x "${PWD}/node_modules/.bin/cdk" ] || npm install
export PATH="${PWD}/node_modules/.bin:${PATH}"

. ../s3-versions.sh

STACK="CdkdNoEchoNamedProducerExample"
CONSUMER="CdkdNoEchoNamedProducerConsumer"
OUTPUT_ONLY="CdkdNoEchoNamedProducerOutputOnly"
MIDDLE="CdkdNoEchoNamedProducerMiddle"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: built CLI not found at ${LOCAL_DIST} — run 'vp run build' from the repo root" >&2
  exit 1
fi
export AWS_PAGER=""

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
RUN_HEX="$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
TOKEN="cdkd-test-noecho-producer-${RUN_HEX}"
ENCODED=$(printf 'name=%s' "${TOKEN}" | base64 | tr -d '\n')
QUEUE_NAME="cdkd-test-noecho-producer-q-${RUN_HEX}"
PARAM_NAME="/cdkd-test/noecho-producer/${RUN_HEX}"
READER_NAME="${PARAM_NAME}/name"
URL_READER_NAME="${PARAM_NAME}/url"
BOTH_READER_NAME="${PARAM_NAME}/both"
ENCODED_READER_NAME="${PARAM_NAME}/encoded"
LEAD_READER_NAME="${PARAM_NAME}/lead"
if [ "${#RUN_HEX}" -ne 16 ]; then
  echo "FAIL: premise: could not generate the per-run value" >&2
  exit 1
fi
export CDKD_TEST_NOECHO_PRODUCER_NAME="${TOKEN}"
export CDKD_TEST_NOECHO_PRODUCER_QUEUE="${QUEUE_NAME}"
export CDKD_TEST_NOECHO_PRODUCER_PARAM="${PARAM_NAME}"

TOPIC_ARN="arn:aws:sns:${REGION}:${ACCOUNT_ID}:${TOKEN}"
EXPORT_NAME="CdkdNoEchoNamedProducerTopicArn"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CONSUMER_STATE_KEY="cdkd/${CONSUMER}/${REGION}/state.json"
OUTPUT_ONLY_STATE_KEY="cdkd/${OUTPUT_ONLY}/${REGION}/state.json"
MIDDLE_STATE_KEY="cdkd/${MIDDLE}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
CONSUMER_STATE_PREFIX="$(s3_stack_prefix "${CONSUMER}" "${REGION}")"
OUTPUT_ONLY_STATE_PREFIX="$(s3_stack_prefix "${OUTPUT_ONLY}" "${REGION}")"
MIDDLE_STATE_PREFIX="$(s3_stack_prefix "${MIDDLE}" "${REGION}")"
INDEX_KEY="cdkd/_index/${REGION}/exports.json"

# Backdated 5 minutes so local clock skew cannot drop this run's own writes (compared with S3
# LastModified).
RUN_STARTED_AT=$(date -u -v-5M +%Y-%m-%dT%H:%M:%S 2>/dev/null || date -u -d '5 minutes ago' +%Y-%m-%dT%H:%M:%S)
SCRATCH_FILES=()
cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ "${#SCRATCH_FILES[@]}" -gt 0 ]; then
    rm -f "${SCRATCH_FILES[@]}" || true
  fi
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${MIDDLE}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${OUTPUT_ONLY}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${READER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${URL_READER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${BOTH_READER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${ENCODED_READER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${LEAD_READER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws sns delete-topic --topic-arn "${TOPIC_ARN}" --region "${REGION}" >/dev/null 2>&1 || true
  local queue_url
  queue_url=$(aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}" \
    --query QueueUrl --output text 2>/dev/null)
  if [ -n "${queue_url}" ] && [ "${queue_url}" != "None" ]; then
    aws sqs delete-queue --queue-url "${queue_url}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent || true
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${CONSUMER_STATE_PREFIX:-}" noncurrent || true
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${OUTPUT_ONLY_STATE_PREFIX:-}" noncurrent || true
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${MIDDLE_STATE_PREFIX:-}" noncurrent || true
  # The exports index is shared with other stacks: purge by key and noncurrent only, never `all`.
  s3_purge_key_versions "${STATE_BUCKET:-}" "${INDEX_KEY:-}" noncurrent || true
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# Never echo a captured output that may carry the value outside the topic's ARN.
assert_value_only_in_arn() { # assert_value_only_in_arn <label> <text>
  local stripped="${2//"${TOPIC_ARN}"/}"
  if [[ "${stripped}" == *"${TOKEN}"* ]] || [[ "${stripped}" == *"${ENCODED}"* ]]; then
    echo "FAIL: $1 carries the NoEcho value outside the topic's ARN (go-to-k/cdkd#4849)" >&2
    exit 1
  fi
}

echo "==> Pre-flight: no leftovers from an earlier run"
assert_gone "premise: state file ${STATE_KEY} already exists — clean it up first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "premise: state file ${CONSUMER_STATE_KEY} already exists — clean it up first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"
assert_gone "premise: state file ${OUTPUT_ONLY_STATE_KEY} already exists — clean it up first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${OUTPUT_ONLY_STATE_KEY}"
assert_gone "premise: state file ${MIDDLE_STATE_KEY} already exists — clean it up first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MIDDLE_STATE_KEY}"

deploy_stack() { # deploy_stack <label> <stack> [env assignments...]; sets DEPLOY_OUT
  local label="$1" stack="$2"
  shift 2
  set +e
  DEPLOY_OUT=$(env -u CDKD_TEST_UPDATE "$@" node "${LOCAL_DIST}" deploy "${stack}" --exclusively \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
  local rc=$?
  set -e
  assert_value_only_in_arn "the ${label} output" "${DEPLOY_OUT}"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: the ${label} exited ${rc}" >&2
    printf '%s\n' "${DEPLOY_OUT}" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy the producer"
deploy_stack "first producer deploy" "${STACK}"
if [ "$(aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
  --query Attributes.TopicArn --output text)" != "${TOPIC_ARN}" ]; then
  echo "FAIL: premise: AWS does not hold the topic named from the NoEcho value" >&2
  exit 1
fi
STATE_P1=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
assert_value_only_in_arn "state.json after the first deploy" "${STATE_P1}"
P1_SHAPE=$(jq -c --arg arn "${TOPIC_ARN}" --arg exp "${EXPORT_NAME}" '[
  .resources.Topic.physicalId == $arn,
  .resources.Topic.attributes.TopicArn == $arn,
  .resources.Topic.attributes.TopicName,
  .outputs.TopicArnOut == $arn,
  .outputs[$exp] == $arn,
  .outputs.NameOut,
  .resources.Sub.properties.TopicArn == $arn
]' <<< "${STATE_P1}")
ARM="${CDKD_TEST_NOECHO_PRODUCER_ARM:-}"
arm_or_fail() { # arm_or_fail <message>: a warning under the pre-fix arm, else FAIL
  if [ "${ARM}" = "1" ]; then
    echo "    ARM: $1 (continuing to Phase 3)"
  else
    echo "FAIL: $1" >&2
    exit 1
  fi
}
if [ "${P1_SHAPE}" != '[true,true,"***",true,true,"***",true]' ]; then
  arm_or_fail "state.json after the first deploy does not keep the topic's ARN at its physical id, TopicArn attribute, output, export and the reader, with *** at the TopicName attribute and the value's output (got ${P1_SHAPE})"
fi
INDEX_P1=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - --region "${REGION}")
assert_value_only_in_arn "the exports index" "${INDEX_P1}"
if [[ "${INDEX_P1}" != *"\"${TOPIC_ARN}\""* ]]; then
  arm_or_fail "the exports index does not hold the topic's ARN (it was stored masked)"
fi
echo "    OK: Phase 1 state checked"

if [ "${ARM}" = "1" ]; then
  echo "==> Phase 2: skipped under the pre-fix arm"
else
  echo "==> Phase 2: deploy the consumer in a separate process (reads the export from the index)"
  deploy_stack "consumer deploy" "${CONSUMER}"
  if [ "$(aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" \
    --query Parameter.Value --output text)" != "${TOPIC_ARN}" ]; then
    echo "FAIL: the consumer's SSM parameter does not hold the imported topic ARN" >&2
    exit 1
  fi
  echo "    OK: the consumer imported the ARN"
fi

echo "==> Phase 3: edit the Fn::GetAtt Topic.TopicArn reader and redeploy the producer"
SUB_ARN=$(jq -r '.resources.Sub.physicalId' <<< "${STATE_P1}")
if [[ "${SUB_ARN}" != "${TOPIC_ARN}:"* ]]; then
  echo "FAIL: premise: the subscription's recorded physical id is not a subscription of the topic" >&2
  exit 1
fi
if [ "$(aws sns get-subscription-attributes --subscription-arn "${SUB_ARN}" --region "${REGION}" \
  --query Attributes.RawMessageDelivery --output text)" != "false" ]; then
  echo "FAIL: premise: raw delivery is already on before the edit" >&2
  exit 1
fi
set +e
DEPLOY_OUT=$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --exclusively \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
DEPLOY_RC=$?
set -e
assert_value_only_in_arn "the edited producer deploy output" "${DEPLOY_OUT}"
if grep -q 'redaction mask' <<< "${DEPLOY_OUT}"; then
  echo "FAIL: the edited deploy was refused reading Topic.TopicArn from state as the redaction mask (go-to-k/cdkd#4849); exit ${DEPLOY_RC}" >&2
  printf '%s\n' "${DEPLOY_OUT}" >&2
  exit 1
fi
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: the edited producer deploy exited ${DEPLOY_RC}" >&2
  printf '%s\n' "${DEPLOY_OUT}" >&2
  exit 1
fi
if [ "${ARM}" = "1" ]; then
  echo "FAIL: pre-fix arm: Phase 3 passed, so the arm no longer discriminates" >&2
  exit 1
fi
STATE_P3=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")
assert_value_only_in_arn "state.json after the edited deploy" "${STATE_P3}"
SUB_ARN_P3=$(jq -r '.resources.Sub.physicalId' <<< "${STATE_P3}")
QUEUE_ARN="arn:aws:sqs:${REGION}:${ACCOUNT_ID}:${QUEUE_NAME}"
LIVE_SUBS=$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
  --output json | jq -c '[.Subscriptions[] | [.SubscriptionArn, .Protocol, .Endpoint]]')
if [ "$(jq -c --arg sub "${SUB_ARN_P3}" --arg q "${QUEUE_ARN}" '. == [[$sub, "sqs", $q]]' <<< "${LIVE_SUBS}")" != "true" ]; then
  echo "FAIL: the topic's live subscriptions are not exactly the recorded one, to the queue (got ${LIVE_SUBS}, state ${SUB_ARN_P3})" >&2
  exit 1
fi
if [ "$(aws sns get-subscription-attributes --subscription-arn "${SUB_ARN_P3}" --region "${REGION}" \
  --query 'Attributes.[RawMessageDelivery,TopicArn]' --output text)" != "true"$'\t'"${TOPIC_ARN}" ]; then
  echo "FAIL: the edit did not reach AWS (raw delivery is not on, or the subscription is on another topic)" >&2
  exit 1
fi
P3_SHAPE=$(jq -c --arg arn "${TOPIC_ARN}" '[
  .resources.Topic.physicalId == $arn,
  .resources.Topic.attributes.TopicArn == $arn,
  .resources.Topic.attributes.TopicName,
  .outputs.TopicArnOut == $arn,
  .resources.Sub.properties.TopicArn == $arn
]' <<< "${STATE_P3}")
if [ "${P3_SHAPE}" != '[true,true,"***",true,true]' ]; then
  echo "FAIL: state.json after the edited deploy lost the ARN or the TopicName mask (got ${P3_SHAPE})" >&2
  exit 1
fi
echo "    OK: the edited reader redeployed; the edit reached AWS on the topic's one subscription"

reader_deploy() { # reader_deploy <label> <reader description> <expected version>
  set +e
  DEPLOY_OUT=$(CDKD_TEST_UPDATE=true CDKD_TEST_NOECHO_READER="$2" node "${LOCAL_DIST}" deploy "${CONSUMER}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
  local rc=$?
  set -e
  assert_value_only_in_arn "the $1 output" "${DEPLOY_OUT}"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: the $1 exited ${rc}: a consumer deployed with its unchanged producer was refused (go-to-k/cdkd#9752)" >&2
    printf '%s\n' "${DEPLOY_OUT}" >&2
    exit 1
  fi
  if ! grep -q 'No changes detected. Stack is up to date.' <<< "${DEPLOY_OUT}"; then
    echo "FAIL: premise: the producer was not unchanged in the $1" >&2
    exit 1
  fi
  assert_reader "$1" "${READER_NAME}" "${TOKEN}" "$3"
  assert_reader "$1" "${URL_READER_NAME}" "name=${TOKEN}" 1
  assert_reader "$1" "${BOTH_READER_NAME}" "${TOKEN}" 1
  assert_reader "$1" "${ENCODED_READER_NAME}" "${ENCODED}" 1
}
assert_reader() { # assert_reader <label> <parameter> <value> <version>
  local live
  live=$(aws ssm get-parameter --name "$2" --region "${REGION}" \
    --query 'Parameter.[Value,Version]' --output text) || return 1
  if [ "${live}" != "$3"$'\t'"$4" ]; then
    echo "FAIL: after the $1, ${2##*/} does not hold its NoEcho value at version $4 (version ${live##*$'\t'})" >&2
    exit 1
  fi
}
echo "==> Phase 3b: an unchanged producer serves its NoEcho output to a consumer of the same run"
deploy_stack "output-only producer deploy" "${OUTPUT_ONLY}"
reader_deploy "deploy that adds a reader" one 1
reader_deploy "deploy that edits the reader" two 2
reader_deploy "deploy that changes nothing" two 2
deploy_stack "middle stack deploy without its producer" "${MIDDLE}"
URL_OUT=$(aws s3 cp "s3://${STATE_BUCKET}/${MIDDLE_STATE_KEY}" - | jq -r '.outputs.UrlOut')
if [ "${URL_OUT}" != '***' ]; then
  echo "FAIL: the middle stack deployed alone saved UrlOut other than as the whole mask" >&2
  exit 1
fi
reader_deploy "deploy after the middle stack ran alone" two 2
set +e
DIFF_OUT=$(CDKD_TEST_UPDATE=true CDKD_TEST_NOECHO_READER=two node "${LOCAL_DIST}" diff "${MIDDLE}" "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)
DIFF_RC=$?
set -e
assert_value_only_in_arn "the diff of the deployed stacks" "${DIFF_OUT}"
if [ "${DIFF_RC}" -ne 0 ]; then
  echo "FAIL: diff --fail exited ${DIFF_RC} for unchanged stacks" >&2
  printf '%s\n' "${DIFF_OUT}" >&2
  exit 1
fi
echo "    OK: the added and the edited reader got the value; the unchanged ones were not sent"

assert_lead() { # assert_lead <label> <value>
  local live
  live=$(aws ssm get-parameter --name "${LEAD_READER_NAME}" --region "${REGION}" \
    --query Parameter.Value --output text) || return 1
  if [ "${live}" != "$2" ]; then
    echo "FAIL: after the $1, the lead reader does not hold the value with the text '${2%%=*}=' (go-to-k/cdkd#9784)" >&2
    exit 1
  fi
}
echo "==> Phase 3c: a rollback that cannot put back the text around the value says so, and the next deploy sends it"
assert_lead "deploys above" "old=${TOKEN}"
set +e
DEPLOY_OUT=$(CDKD_TEST_UPDATE=true CDKD_TEST_NOECHO_READER=two CDKD_TEST_NOECHO_LEAD='new=' CDKD_TEST_NOECHO_FAIL=true \
  node "${LOCAL_DIST}" deploy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
DEPLOY_RC=$?
set -e
assert_value_only_in_arn "the failing deploy output" "${DEPLOY_OUT}"
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: premise: the deploy with the refused queue succeeded" >&2
  exit 1
fi
assert_lead "rollback" "new=${TOKEN}"
if ! grep -q 'LeadReader keeps what the failed deploy sent for Value' <<< "${DEPLOY_OUT}"; then
  echo "FAIL: the rollback did not say that LeadReader keeps the failed deploy's value (go-to-k/cdkd#9784)" >&2
  printf '%s\n' "${DEPLOY_OUT}" >&2
  exit 1
fi
set +e
DEPLOY_OUT=$(CDKD_TEST_UPDATE=true CDKD_TEST_NOECHO_READER=two node "${LOCAL_DIST}" deploy "${CONSUMER}" --exclusively \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
DEPLOY_RC=$?
set -e
assert_value_only_in_arn "the consumer-only deploy output" "${DEPLOY_OUT}"
if [ "${DEPLOY_RC}" -ne 0 ] || ! grep -q 'LeadReader: Value may still hold the value' <<< "${DEPLOY_OUT}"; then
  echo "FAIL: the consumer deployed alone exited ${DEPLOY_RC}, or did not say that it lacks the producer's value (go-to-k/cdkd#9784)" >&2
  printf '%s\n' "${DEPLOY_OUT}" >&2
  exit 1
fi
assert_lead "deploy of the consumer alone" "new=${TOKEN}"
reader_deploy "deploy of the old app after the rollback" two 2
assert_lead "deploy of the old app after the rollback" "old=${TOKEN}"
echo "    OK: the rollback named the reader; the old app put the old text back"

echo "==> Phase 4: no object version carries the value outside the ARN"
VERSIONS_SCANNED=0
INDEX_VERSIONS_SCANNED=0
for prefix in "${STATE_PREFIX}" "${CONSUMER_STATE_PREFIX}" "${OUTPUT_ONLY_STATE_PREFIX}" "${MIDDLE_STATE_PREFIX}" "${INDEX_KEY}"; do
  VERSION_ROWS=$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
    --prefix "${prefix}" --output json \
    | jq -r --arg index "${INDEX_KEY}" --arg prefix "${prefix}" \
      --arg since "${RUN_STARTED_AT}" \
      '.Versions // [] | .[] | select($prefix != $index or (.Key == $index and .LastModified >= $since)) | "\(.Key)\t\(.VersionId)"')
  while IFS=$'\t' read -r version_key version_id || [ -n "${version_key}" ]; do
    [ -n "${version_key}" ] || continue
    VERSION_FILE=$(mktemp)
    SCRATCH_FILES+=("${VERSION_FILE}")
    aws s3api get-object --bucket "${STATE_BUCKET}" --key "${version_key}" \
      --version-id "${version_id}" "${VERSION_FILE}" >/dev/null
    VERSIONS_SCANNED=$((VERSIONS_SCANNED + 1))
    if [ "${version_key}" = "${INDEX_KEY}" ]; then INDEX_VERSIONS_SCANNED=$((INDEX_VERSIONS_SCANNED + 1)); fi
    assert_value_only_in_arn "an object version of ${version_key}" "$(cat "${VERSION_FILE}")"
  done < <(printf '%s\n' "${VERSION_ROWS}")
done
if [ "${INDEX_VERSIONS_SCANNED}" -lt 1 ]; then
  echo "FAIL: the exports index scan read no version this run wrote (clock skew past ${RUN_STARTED_AT}?)" >&2
  exit 1
fi
if [ "${VERSIONS_SCANNED}" -lt 3 ]; then
  echo "FAIL: the version scan read ${VERSIONS_SCANNED} object version(s) -- the negative above passes for free" >&2
  exit 1
fi
echo "    OK: ${VERSIONS_SCANNED} versions scanned"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
node "${LOCAL_DIST}" destroy "${MIDDLE}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
node "${LOCAL_DIST}" destroy "${OUTPUT_ONLY}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "${PARAM_NAME} exists after destroy" \
  aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
assert_gone "${READER_NAME} exists after destroy" \
  aws ssm get-parameter --name "${READER_NAME}" --region "${REGION}"
assert_gone "${URL_READER_NAME} exists after destroy" \
  aws ssm get-parameter --name "${URL_READER_NAME}" --region "${REGION}"
assert_gone "${BOTH_READER_NAME} exists after destroy" \
  aws ssm get-parameter --name "${BOTH_READER_NAME}" --region "${REGION}"
assert_gone "${ENCODED_READER_NAME} exists after destroy" \
  aws ssm get-parameter --name "${ENCODED_READER_NAME}" --region "${REGION}"
assert_gone "${LEAD_READER_NAME} exists after destroy" \
  aws ssm get-parameter --name "${LEAD_READER_NAME}" --region "${REGION}"
assert_gone "topic ${TOPIC_ARN} exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "subscription ${SUB_ARN_P3} exists after destroy" \
  aws sns get-subscription-attributes --subscription-arn "${SUB_ARN_P3}" --region "${REGION}"
assert_gone "queue ${QUEUE_NAME} exists after destroy" \
  aws sqs get-queue-url --queue-name "${QUEUE_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "state file ${CONSUMER_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"
assert_gone "state file ${MIDDLE_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${MIDDLE_STATE_KEY}"
assert_gone "state file ${OUTPUT_ONLY_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${OUTPUT_ONLY_STATE_KEY}"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_STATE_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${OUTPUT_ONLY_STATE_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${MIDDLE_STATE_PREFIX}" all || true
s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent || true
s3_assert_key_versions_swept "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent \
  "noecho-named-producer exports index teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "noecho-named-producer producer state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CONSUMER_STATE_PREFIX}" "noecho-named-producer consumer state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${OUTPUT_ONLY_STATE_PREFIX}" "noecho-named-producer output-only state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${MIDDLE_STATE_PREFIX}" "noecho-named-producer middle state teardown"

echo "[verify] PASS - a resource named from a NoEcho parameter keeps its ARN in state, outputs, exports and readers; an edited Fn::GetAtt reader redeploys, a later consumer imports the ARN, and the name stays ***"
