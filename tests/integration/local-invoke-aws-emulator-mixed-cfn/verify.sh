#!/usr/bin/env bash
#
# AWS Emulator mixed mode across `cdk deploy` and `cdkd deploy`
# (go-to-k/cdkd#8374). One stack, a Secret, a Table and a Lambda whose env
# holds `SECRET_ARN: { Ref: Secret }` and `TABLE_NAME: { Ref: Table }`, is
# deployed under ONE name to real AWS (the shared stack) and into AWS Emulator
# (the test copy). SECRETS_MANAGER is marked "real-aws". The state flag names
# how the REAL copy was deployed; cdkd finds the emulator copy itself.
#
#   A. shared `cdk deploy`, test copy `cdkd deploy --aws-emulator`,
#      `--from-cfn-stack`: SECRET_ARN is the real secret's ARN, TABLE_NAME the
#      emulator table's; the handler writes only to the emulator table and
#      reads the real secret.
#   B. the emulator ALSO holds a CloudFormation copy: refused under both flags,
#      naming `cdkd destroy` and `cdk destroy against AWS Emulator`.
#   E. shared `cdk deploy`, test copy `cdk deploy` into the emulator,
#      `--from-cfn-stack`: TABLE_NAME from the emulator's CloudFormation.
#   D. shared `cdkd deploy`, test copy `cdk deploy`, `--from-state`.
#   C. shared `cdkd deploy`, test copy `cdkd deploy --aws-emulator`,
#      `--from-state`.
#   R. `local run-task --profile` (go-to-k/cdkd#8420), a second, never-deployed
#      stack: the containers keeping an STS exception get the profile's
#      credentials file (no `AWS_PROFILE` in mixed mode) and reach the real
#      account through the file alone, from the AWS SDK for JavaScript's
#      `fromIni({ profile })` and from the AWS CLI; the container keeping none
#      gets no file.
#   F. `cdkd local run-task --from-state` (go-to-k/cdkd#8409): a producer
#      stack exports a `{{resolve:secretsmanager:...}}` reference to a secret
#      holding a different value on each side; a never-deployed consumer task
#      imports it into two containers, and only `app`'s own --env-vars section
#      excepts SECRETS_MANAGER. `app` must print the real value, `side` the
#      emulator's. go-to-k/cdkd#8417: the consumer (its secret only; the
#      task is synthesized for the run) is deployed to both sides too, and
#      `JOINED` joins a plain export with `Ref: ConsumerSecret`: `app` must get
#      the REAL consumer secret's ARN in it, `side` the emulator's (F2). F1
#      runs before the consumer is deployed: the pure imports still resolve.
#
# Requires Docker, an AWS Emulator image built per docs/aws-emulator.md "Run
# the emulator" (default tag `aws-emulator`; override with
# CDKD_AWS_EMULATOR_IMAGE), AWS credentials with deploy permissions, and the
# built dist/cli.js (`vp run build`; this script builds nothing). The real
# copy's cdkd state lives in the DEFAULT bucket `cdkd-state-<account>`: a
# `--state-bucket` would name the emulator's bucket too. Region us-east-1.
#
# Run via `/run-integ local-invoke-aws-emulator-mixed-cfn`.

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------

REGION="us-east-1"
export AWS_REGION="${REGION}"
# A name per run: this run creates, and so deletes, only stacks under it.
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(4).toString('hex')")"
export CDKD_TEST_RUN_ID
STACK="CdkdLocalEmuMixedCfnFixture-${CDKD_TEST_RUN_ID}"
# Step F (go-to-k/cdkd#8409); the names match bin/app.ts.
P8409="CdkdEmuMixed8409Producer-${CDKD_TEST_RUN_ID}"
C8409="CdkdEmuMixed8409Consumer-${CDKD_TEST_RUN_ID}"
SECRET_8409="cdkd-emu-mixed-8409-${CDKD_TEST_RUN_ID}"
FAMILY_8409="cdkd-emu-mixed-8409-${CDKD_TEST_RUN_ID}"
EMU_IMAGE="${CDKD_AWS_EMULATOR_IMAGE:-aws-emulator}"
# Not the emulator's default 9297, so a developer's own emulator keeps running.
PORT="${CDKD_AWS_EMULATOR_PORT:-9374}"
case "${PORT}" in
  '' | *[!0-9]*) echo "FAIL: CDKD_AWS_EMULATOR_PORT must be a port number (got '${PORT}')" >&2; exit 1 ;;
esac
EMU="https://127.0.0.1:${PORT}"
EMU_HOME="${HOME}/.aws/emulator"
RUN_DIR="${EMU_HOME}/${PORT}"
CONTAINER="cdkd-integ-emu-mixed-cfn"

# Nothing inherited may redirect a command: a role to assume, an emulator
# for the real-AWS steps, another state bucket, or a per-service endpoint.
unset CDKD_ROLE_ARN CDKD_AWS_EMULATOR CDKD_STATE_BUCKET AWS_ENDPOINT_URL AWS_IGNORE_CONFIGURED_ENDPOINT_URLS
while IFS= read -r ENDPOINT_VAR; do
  unset "${ENDPOINT_VAR}"
done < <(env | sed -n 's/^\(AWS_ENDPOINT_URL[A-Z0-9_]*\)=.*/\1/p')

TEST_DIR="$(cd "$(dirname "$0")" && pwd)"
LOCAL_DIST="$(cd "${TEST_DIR}/../../../dist" && pwd)/cli.js"
[ -x "${TEST_DIR}/node_modules/.bin/cdk" ] || (cd "${TEST_DIR}" && npm install)
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"
cd "${TEST_DIR}"

# Step F's detached run-task: a unique --cluster and its stop / sweep helpers.
CDKD="node ${LOCAL_DIST}"
# shellcheck source=../local-task-cleanup.sh
. ../local-task-cleanup.sh
# Step F's producer seeds a plaintext secret value into its real-AWS state
# record: sweep the state VERSIONS too (issue #2096).
. ../s3-versions.sh
P8409_PREFIX="$(s3_stack_prefix "${P8409}" "${REGION}")"
C8409_PREFIX="$(s3_stack_prefix "${C8409}" "${REGION}")"
# The real consumer secret's ARN from its cdkd state (empty when none).
consumer_secret_8417() {
  aws s3 cp "s3://cdkd-state-${ACCOUNT:-}/${C8409_PREFIX}state.json" - --region "${REGION}" 2>/dev/null \
    | jq -r '.resources.ConsumerSecret.physicalId // empty'
}
INDEX_KEY_8409="cdkd/_index/${REGION}/exports.json"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-emu-mixed-cfn.XXXXXX")"
LOG="${WORK}/invoke.log"

# Every command through `emu` reaches AWS Emulator, never real AWS.
emu() {
  env -u AWS_PROFILE -u AWS_DEFAULT_PROFILE -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY \
    -u AWS_SESSION_TOKEN -u AWS_DEFAULT_REGION \
    AWS_ENDPOINT_URL="${EMU}" AWS_CA_BUNDLE="${RUN_DIR}/ca.pem" \
    AWS_CONFIG_FILE="${RUN_DIR}/config" AWS_SHARED_CREDENTIALS_FILE="${RUN_DIR}/emulator_credentials" \
    AWS_EC2_METADATA_DISABLED=true AWS_PAGER="" "$@"
}

CDK_FLAGS=(--require-approval never --no-version-reporting --no-asset-metadata --no-path-metadata)
# Ownership, each set only once this run owns the thing (the name proven
# absent first): cleanup removes nothing else.
WE_STARTED_EMULATOR=0
REAL_CFN=0
REAL_CDKD=0
REAL_SECRETS=()
REAL_PRODUCER_8409=0
REAL_CONSUMER_8417=0
REAL_CONSUMER_SECRET_8417=""
OWNS_8409_STATE=0
CLEANED_UP=0

# Purge a real secret: a destroy only schedules its deletion.
purge_secret() { # usage: purge_secret <arn>
  aws secretsmanager delete-secret --secret-id "$1" --force-delete-without-recovery \
    --region "${REGION}" >/dev/null 2>&1 && return 0
  # Already scheduled: restore, then delete at once.
  aws secretsmanager restore-secret --secret-id "$1" --region "${REGION}" >/dev/null 2>&1 || true
  aws secretsmanager delete-secret --secret-id "$1" --force-delete-without-recovery \
    --region "${REGION}" >/dev/null 2>&1 || true
}

cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  cleanup_body
}
cleanup_body() { (
  set +eu
  if [ "${REAL_CDKD}" = 1 ]; then
    echo "[verify] cleanup: cdkd destroy ${STACK} (real AWS)"
    node "${LOCAL_DIST}" destroy "${STACK}" --force --region "${REGION}"
  fi
  cleanup_fixture_task
  # The consumer imports the producer's exports: it goes first.
  if [ "${REAL_CONSUMER_8417}" = 1 ]; then
    # A deploy that failed after creating the secret left no ARN in the variable.
    [ -n "${REAL_CONSUMER_SECRET_8417}" ] || REAL_CONSUMER_SECRET_8417="$(consumer_secret_8417)"
    echo "[verify] cleanup: cdkd destroy ${C8409} (real AWS)"
    CDKD_INTEG_8409=1 CDKD_INTEG_8409_SIDE=real node "${LOCAL_DIST}" destroy "${C8409}" --force --region "${REGION}"
    [ -n "${REAL_CONSUMER_SECRET_8417}" ] && purge_secret "${REAL_CONSUMER_SECRET_8417}"
  fi
  if [ "${REAL_PRODUCER_8409}" = 1 ]; then
    echo "[verify] cleanup: cdkd destroy ${P8409} (real AWS)"
    CDKD_INTEG_8409=1 CDKD_INTEG_8409_SIDE=real node "${LOCAL_DIST}" destroy "${P8409}" --force --region "${REGION}"
    purge_secret "${SECRET_8409}"
  fi
  # NONCURRENT only on every exit, and only once this run owns the prefix; the
  # success path sweeps everything and asserts.
  [ "${OWNS_8409_STATE}" = 1 ] && s3_purge_prefix_versions "cdkd-state-${ACCOUNT:-}" "${P8409_PREFIX}" noncurrent
  [ "${OWNS_8409_STATE}" = 1 ] && s3_purge_prefix_versions "cdkd-state-${ACCOUNT:-}" "${C8409_PREFIX}" noncurrent
  [ "${OWNS_8409_STATE}" = 1 ] && s3_purge_key_versions "cdkd-state-${ACCOUNT:-}" "${INDEX_KEY_8409}" noncurrent
  if [ "${REAL_CFN}" = 1 ]; then
    echo "[verify] cleanup: delete CloudFormation stack ${STACK} (real AWS)"
    aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
    aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
  fi
  for arn in "${REAL_SECRETS[@]+"${REAL_SECRETS[@]}"}"; do purge_secret "${arn}"; done
  if [ "${WE_STARTED_EMULATOR}" = 1 ]; then
    # The emulator keeps everything in memory: removing it discards its copies.
    docker rm -f "${CONTAINER}" >/dev/null 2>&1
    case "${PORT}" in
      [0-9]*) if [ -d "${RUN_DIR}" ]; then (cd "${EMU_HOME}" && rm -rf "./${PORT}"); fi ;;
      *) echo "WARN: teardown sweep refused: PORT '${PORT}' is not a port number" >&2 ;;
    esac
  fi
  rm -rf "${WORK}"
  exit 0
) }
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

fail() { echo "[verify] FAIL: $*" >&2; [ -f "${LOG}" ] && tail -40 "${LOG}" >&2; exit 1; }

echo "[verify] step 1: pre-flight"
[ -f "${LOCAL_DIST}" ] || fail "${LOCAL_DIST} not found -- run 'vp run build' first"
docker info >/dev/null 2>&1 || fail "Docker is not running"
docker image inspect "${EMU_IMAGE}" >/dev/null 2>&1 \
  || fail "no AWS Emulator image '${EMU_IMAGE}'. Build one per docs/aws-emulator.md \"Run the emulator\", or set CDKD_AWS_EMULATOR_IMAGE."
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)" || fail "no usable AWS credentials"
STATE_BUCKET_REAL="cdkd-state-${ACCOUNT}"
if [ -n "${STATE_BUCKET:-}" ] && [ "${STATE_BUCKET}" != "${STATE_BUCKET_REAL}" ]; then
  fail "STATE_BUCKET must be the default ${STATE_BUCKET_REAL}: a --state-bucket would name the emulator's bucket too"
fi
unset STATE_BUCKET
aws s3api head-bucket --bucket "${STATE_BUCKET_REAL}" --region "${REGION}" >/dev/null \
  || fail "the default cdkd state bucket ${STATE_BUCKET_REAL} is missing or unreadable; run 'cdkd bootstrap' first"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Strict: only the service's own not-found proves a name free; any other
# failure (credentials, throttling, network) stops the run.
if PROBE="$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" 2>&1 >/dev/null)"; then
  fail "${STACK} already exists in CloudFormation; delete it first"
fi
case "${PROBE}" in
  *"Stack with id ${STACK} does not exist"*) ;;
  *) fail "could not prove CloudFormation stack ${STACK} absent: ${PROBE}" ;;
esac
if PROBE="$(aws s3api head-object --bucket "${STATE_BUCKET_REAL}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
  fail "cdkd state ${STATE_KEY} already exists; destroy ${STACK} first"
fi
case "${PROBE}" in
  *"(404)"* | *"Not Found"*) ;;
  *) fail "could not prove cdkd state ${STATE_KEY} absent: ${PROBE}" ;;
esac
if docker container inspect "${CONTAINER}" >/dev/null 2>&1 || [ -e "${RUN_DIR}" ]; then
  fail "${CONTAINER} or ${RUN_DIR} already exists (another emulator on port ${PORT}?). Stop it, or set CDKD_AWS_EMULATOR_PORT."
fi

echo "[verify] step 2: start AWS Emulator (${EMU_IMAGE}) on ${EMU}"
mkdir -p "${EMU_HOME}"
docker run -d --rm --name "${CONTAINER}" --memory=2g --memory-swap=2g \
  -p "127.0.0.1:${PORT}:${PORT}" -e HOME="${HOME}" -v "${EMU_HOME}:${EMU_HOME}" \
  "${EMU_IMAGE}" -p "${PORT}" >/dev/null
WE_STARTED_EMULATOR=1
HEALTHY=0
for _ in $(seq 1 60); do
  if [ -f "${RUN_DIR}/ca.pem" ] && curl -fsS --cacert "${RUN_DIR}/ca.pem" "${EMU}/__admin/health" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 1
done
[ "${HEALTHY}" = 1 ] || fail "the emulator did not answer its health check within 60s"
EMU_ACCOUNT="$(emu aws sts get-caller-identity --query Account --output text)"
EMU_STATE_BUCKET="cdkd-state-${EMU_ACCOUNT}"

echo "[verify] step R: local run-task --profile in mixed mode (go-to-k/cdkd#8420)"
# A named profile holding this run's own credentials, in a file of its own,
# so the step needs no particular profile on the machine.
PROFILE_DIR="${WORK}/profile"
RT_TMP="${WORK}/run-task-tmp"
mkdir -p "${PROFILE_DIR}" "${RT_TMP}"
chmod 700 "${PROFILE_DIR}"
(
  umask 077
  aws configure export-credentials --format process \
    | jq -r '"[cdkd-8420]\naws_access_key_id = \(.AccessKeyId)\naws_secret_access_key = \(.SecretAccessKey)" + (if .SessionToken then "\naws_session_token = \(.SessionToken)" else "" end)' \
      >"${PROFILE_DIR}/credentials"
  printf '[profile cdkd-8420]\nregion = %s\n' "${REGION}" >"${PROFILE_DIR}/config"
)
grep -q '^aws_access_key_id = .' "${PROFILE_DIR}/credentials" || fail "could not export this run's credentials"
# `js` and `app` keep an exception (STS): `check` keeps none.
printf '{"js":{"AWS_ENDPOINT_URL_STS":"real-aws"},"app":{"AWS_ENDPOINT_URL_STS":"real-aws"}}' \
  >"${WORK}/run-task-env.json"
RT_LOG="${WORK}/run-task.log"
if ! env -u AWS_PROFILE -u AWS_DEFAULT_PROFILE -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN \
  AWS_SHARED_CREDENTIALS_FILE="${PROFILE_DIR}/credentials" AWS_CONFIG_FILE="${PROFILE_DIR}/config" \
  TMPDIR="${RT_TMP}" \
  node "${LOCAL_DIST}" local run-task CdkdLocalEmuMixedRunTaskFixture/ProfileTask \
  --aws-emulator="${EMU}" --env-vars "${WORK}/run-task-env.json" --region "${REGION}" \
  --profile cdkd-8420 --container-host 127.0.0.1 >"${RT_LOG}" 2>&1; then
  tail -60 "${RT_LOG}" >&2
  fail "run-task in mixed mode failed"
fi
expect_rt() { # usage: expect_rt <fixed text>
  grep -qF -- "$1" "${RT_LOG}" || { tail -60 "${RT_LOG}" >&2; fail "run-task log lacks: $1"; }
}
expect_rt '[check] CDKD8420_NO_EXCEPTION=CLEAN'
# The #8420 case: the AWS SDK for JavaScript v3's fromIni({ profile }), through
# the mounted file alone (the env keys were dropped first).
expect_rt "[js] CDKD8420_JS_ACCOUNT=${ACCOUNT} "
# Mixed mode sets no AWS_PROFILE: the env keys stay the default chain's answer.
expect_rt '[app] CDKD8420_PROFILE=[]'
expect_rt '[app] CDKD8420_FILE=PRESENT'
# The same through the AWS CLI's --profile.
expect_rt "[app] CDKD8420_ACCOUNT=${ACCOUNT} "
[ "${ACCOUNT}" != "${EMU_ACCOUNT}" ] || fail "the emulator account equals the real one; step R proves nothing"
# The credentials file is removed when the synchronous run ends.
if compgen -G "${RT_TMP}/cdkd-profile-creds-*" >/dev/null; then
  fail "run-task left its credentials file under ${RT_TMP}"
fi

# usage: state_json <real|emu> -- a cdkd state record.
state_json() {
  if [ "$1" = real ]; then
    aws s3 cp "s3://${STATE_BUCKET_REAL}/${STATE_KEY}" - --region "${REGION}"
  else
    emu aws s3 cp "s3://${EMU_STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"
  fi
}
# usage: state_id <real|emu> <logical id> -- a physical id from a cdkd state record.
state_id() {
  state_json "$1" | jq -r --arg id "$2" '.resources[$id].physicalId // empty'
}
# usage: cfn_id <real|emu> <logical id> -- a physical id from a CloudFormation stack.
cfn_id() {
  local cmd=(aws)
  [ "$1" = emu ] && cmd=(emu aws)
  "${cmd[@]}" cloudformation describe-stack-resource --stack-name "${STACK}" --region "${REGION}" \
    --logical-resource-id "$2" --query 'StackResourceDetail.PhysicalResourceId' --output text
}
require() { # usage: require <var name>
  case "${!1}" in '' | None) fail "could not read $1" ;; esac
}

printf '{"Parameters":{"AWS_ENDPOINT_URL_SECRETS_MANAGER":"real-aws"}}' >"${WORK}/env.json"
MIXED=(--aws-emulator="${EMU}" --env-vars "${WORK}/env.json" --region "${REGION}")

# usage: invoke <state flag> -- prints the response line; the full log is ${LOG}.
invoke() {
  local out attempt
  for attempt in 1 2 3; do
    if out="$(node "${LOCAL_DIST}" local invoke "${STACK}/Handler" "$1" "${MIXED[@]}" 2>"${LOG}" | tail -1)" \
      && grep -q '"tableName"' <<<"${out}"; then
      printf '%s' "${out}"
      return 0
    fi
    echo "[verify]   invoke attempt ${attempt} returned no payload" >&2
    sleep 2
  done
  fail "invoke $1 returned no payload"
}
expect_field() { # usage: expect_field <json> <field> <expected>
  local got
  got="$(jq -r --arg f "$2" '.[$f] | tostring' <<<"$1")"
  [ "${got}" = "$3" ] || fail "$2 = '${got}', expected '$3'"
}
expect_log() { # usage: expect_log <fixed text>
  grep -qF -- "$1" "${LOG}" || fail "log lacks: $1"
}
emu_item_count() { # usage: emu_item_count <table>
  emu aws dynamodb scan --table-name "$1" --region "${REGION}" --select COUNT --query Count --output text
}
real_item_count() { # usage: real_item_count <table>
  aws dynamodb scan --table-name "$1" --region "${REGION}" --select COUNT --query Count --output text
}
# usage: check_arm <json> <secret arn> <table> <real table> -- the split every arm asserts.
check_arm() {
  echo "[verify]   response: $1"
  expect_field "$1" secretArn "$2"
  expect_field "$1" tableName "$3"
  expect_field "$1" errors ""
  expect_field "$1" wrote true
  expect_field "$1" secretRead true
  [ "$(emu_item_count "$3")" = 1 ] || fail "the handler's item is not in the emulator table $3"
  [ "$(real_item_count "$4")" = 0 ] || fail "the handler wrote to the REAL table $4"
}

echo "[verify] step 3: shared stack with cdk deploy (real AWS)"
# Owned from the deploy on: step 1 proved the name absent, and a deploy that
# fails part-way still leaves a stack only this run made.
REAL_CFN=1
cdk deploy "${STACK}" "${CDK_FLAGS[@]}" --region "${REGION}"
REAL_CFN_SECRET="$(cfn_id real Secret)"
require REAL_CFN_SECRET
REAL_SECRETS+=("${REAL_CFN_SECRET}")
REAL_CFN_TABLE="$(cfn_id real Table)"
REAL_CFN_FN="$(cfn_id real Handler)"
REAL_CFN_ROLE="$(aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::IAM::Role`].PhysicalResourceId | [0]' --output text)"
for v in REAL_CFN_TABLE REAL_CFN_FN REAL_CFN_ROLE; do require "${v}"; done

echo "[verify] step 4: test copy with cdkd deploy --aws-emulator"
node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}"
EMU_TABLE="$(state_id emu Table)"
require EMU_TABLE
echo "[verify]   real table ${REAL_CFN_TABLE}, emulator table ${EMU_TABLE}"

echo "[verify] step A: cdk / cdkd, --from-cfn-stack"
OUT="$(invoke --from-cfn-stack)"
check_arm "${OUT}" "${REAL_CFN_SECRET}" "${EMU_TABLE}" "${REAL_CFN_TABLE}"
expect_log "AWS Emulator copy read as deployed by --from-state."

echo "[verify] step B: a CloudFormation copy in the emulator too -> refused"
emu cdk deploy "${STACK}" "${CDK_FLAGS[@]}" --region "${REGION}"
for flag in --from-cfn-stack --from-state; do
  if node "${LOCAL_DIST}" local invoke "${STACK}/Handler" "${flag}" "${MIXED[@]}" >"${LOG}" 2>&1; then
    fail "${flag}: an emulator stack deployed by both tools was read"
  fi
  expect_log "is deployed into AWS Emulator in more than one way"
  expect_log "cdkd destroy"
  expect_log "cdk destroy against AWS Emulator"
done

echo "[verify] step E: cdk / cdk, --from-cfn-stack"
node "${LOCAL_DIST}" destroy "${STACK}" --force --aws-emulator="${EMU}"
EMU_CFN_TABLE="$(cfn_id emu Table)"
require EMU_CFN_TABLE
OUT="$(invoke --from-cfn-stack)"
check_arm "${OUT}" "${REAL_CFN_SECRET}" "${EMU_CFN_TABLE}" "${REAL_CFN_TABLE}"
expect_log "AWS Emulator copy read as deployed by --from-cfn-stack."

echo "[verify] step 5: replace the shared stack: cdk destroy, then cdkd deploy (real AWS)"
cdk destroy "${STACK}" --force --region "${REGION}" --no-version-reporting --no-asset-metadata --no-path-metadata
REAL_CFN=0
purge_secret "${REAL_CFN_SECRET}"
REAL_CDKD=1
node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}"
REAL_CDKD_SECRET="$(state_id real Secret)"
require REAL_CDKD_SECRET
REAL_SECRETS+=("${REAL_CDKD_SECRET}")
REAL_CDKD_TABLE="$(state_id real Table)"
REAL_CDKD_FN="$(state_id real Handler)"
REAL_CDKD_ROLE="$(state_json real | jq -r '[.resources[] | select(.resourceType == "AWS::IAM::Role") | .physicalId][0] // empty')"
for v in REAL_CDKD_TABLE REAL_CDKD_FN REAL_CDKD_ROLE; do require "${v}"; done

echo "[verify] step D: cdkd / cdk, --from-state"
emu aws dynamodb delete-item --table-name "${EMU_CFN_TABLE}" --key '{"pk":{"S":"cdkd-8374"}}' --region "${REGION}"
OUT="$(invoke --from-state)"
check_arm "${OUT}" "${REAL_CDKD_SECRET}" "${EMU_CFN_TABLE}" "${REAL_CDKD_TABLE}"
expect_log "AWS Emulator copy read as deployed by --from-cfn-stack."

echo "[verify] step C: cdkd / cdkd, --from-state"
emu aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
emu aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}"
EMU_TABLE="$(state_id emu Table)"
require EMU_TABLE
OUT="$(invoke --from-state)"
check_arm "${OUT}" "${REAL_CDKD_SECRET}" "${EMU_TABLE}" "${REAL_CDKD_TABLE}"
expect_log "AWS Emulator copy read as deployed by --from-state."

echo "[verify] step F: local run-task, a cross-stack {{resolve:}} token per container (go-to-k/cdkd#8409)"
# The producer on both sides, each side's secret holding its own value. Owned
# only once its names are proven absent: cleanup removes nothing else.
if PROBE="$(aws secretsmanager describe-secret --secret-id "${SECRET_8409}" --region "${REGION}" 2>&1 >/dev/null)"; then
  fail "secret ${SECRET_8409} already exists; delete it first"
fi
case "${PROBE}" in
  *ResourceNotFoundException*) ;;
  *) fail "could not prove secret ${SECRET_8409} absent: ${PROBE}" ;;
esac
if PROBE="$(aws s3api head-object --bucket "${STATE_BUCKET_REAL}" --key "${P8409_PREFIX}state.json" 2>&1 >/dev/null)"; then
  fail "cdkd state of ${P8409} already exists; destroy it first"
fi
case "${PROBE}" in
  *"(404)"* | *"Not Found"*) ;;
  *) fail "could not prove cdkd state of ${P8409} absent: ${PROBE}" ;;
esac
if PROBE="$(aws s3api head-object --bucket "${STATE_BUCKET_REAL}" --key "${C8409_PREFIX}state.json" 2>&1 >/dev/null)"; then
  fail "cdkd state of ${C8409} already exists; destroy it first"
fi
case "${PROBE}" in
  *"(404)"* | *"Not Found"*) ;;
  *) fail "could not prove cdkd state of ${C8409} absent: ${PROBE}" ;;
esac
OWNS_8409_STATE=1
REAL_PRODUCER_8409=1
CDKD_INTEG_8409=1 CDKD_INTEG_8409_SIDE=real node "${LOCAL_DIST}" deploy "${P8409}" --region "${REGION}"
CDKD_INTEG_8409=1 CDKD_INTEG_8409_SIDE=emulator node "${LOCAL_DIST}" deploy "${P8409}" --aws-emulator="${EMU}"
# Premise: the two copies answer differently, so the value names the side.
REAL_8409="$(aws secretsmanager get-secret-value --secret-id "${SECRET_8409}" --region "${REGION}" \
  --query SecretString --output text | jq -r .password)"
EMU_8409="$(emu aws secretsmanager get-secret-value --secret-id "${SECRET_8409}" --region "${REGION}" \
  --query SecretString --output text | jq -r .password)"
[ "${REAL_8409}" = "side-real-${CDKD_TEST_RUN_ID}" ] || fail "real producer secret holds '${REAL_8409}'"
[ "${EMU_8409}" = "side-emulator-${CDKD_TEST_RUN_ID}" ] || fail "emulator producer secret holds '${EMU_8409}'"
# Only app's own section excepts Secrets Manager; Parameters excepts nothing.
printf '{"app":{"AWS_ENDPOINT_URL_SECRETS_MANAGER":"real-aws"}}' >"${WORK}/env-8409.json"
docker pull -q public.ecr.aws/docker/library/busybox:1.36 >/dev/null
# usage: run_8409 <label> -- run the task detached; APP_OUT / SIDE_OUT get each container's lines.
run_8409() {
  CDKD_INTEG_8409=1 node "${LOCAL_DIST}" local run-task "${C8409}/Task" --from-state \
    --aws-emulator="${EMU}" --env-vars "${WORK}/env-8409.json" --region "${REGION}" \
    --cluster "${TASK_CLUSTER}" --detach --no-pull --no-interactive-overrides >"${LOG}" 2>&1 \
    || fail "local run-task ${C8409}/Task ($1) exited non-zero"
  sleep 3
  APP_OUT="$(task_output app)"
  SIDE_OUT="$(task_output side)"
  echo "[verify]   ($1) app: ${APP_OUT}"
  echo "[verify]   ($1) side: ${SIDE_OUT}"
}
# usage: task_output <container> -- the container's printed lines.
task_output() {
  local id
  id="$(docker ps -a --filter "name=^/cdkd-local-${FAMILY_8409}-$1-[0-9a-f]+$" --format '{{.ID}}' | head -n 1)"
  [ -n "${id}" ] || fail "no container for $1"
  docker logs "${id}" 2>&1
}
# usage: expect_imported -- the token each container gets, by its own exceptions (go-to-k/cdkd#8409).
expect_imported() {
  # The container that excepts Secrets Manager read the token on real AWS.
  grep -qxF "APP_IMPORTED=${REAL_8409}" <<<"${APP_OUT}" \
    || fail "app did not get the real secret: its own real-aws exception was ignored (go-to-k/cdkd#8409)"
  # The one that does not read it in the emulator.
  grep -qxF "SIDE_IMPORTED=${EMU_8409}" <<<"${SIDE_OUT}" || fail "side did not get the emulator's secret"
}

# F1: the consumer deployed nowhere. app has no record of its own, so only the
# pure imports resolve (go-to-k/cdkd#8417 keeps them: the producer exports are
# shared by every container).
run_8409 "consumer not deployed"
expect_imported
stop_fixture_task || fail "could not stop the step F1 task"

# F2 (go-to-k/cdkd#8417): the consumer's own secret on both sides (no task:
# synthesized for the run). JOINED joins a plain export with Ref: ConsumerSecret.
REAL_CONSUMER_8417=1
CDKD_INTEG_8409=1 CDKD_INTEG_8409_SIDE=real node "${LOCAL_DIST}" deploy "${C8409}" --region "${REGION}"
REAL_CONSUMER_SECRET_8417="$(consumer_secret_8417)"
require REAL_CONSUMER_SECRET_8417
CDKD_INTEG_8409=1 CDKD_INTEG_8409_SIDE=emulator node "${LOCAL_DIST}" deploy "${C8409}" --aws-emulator="${EMU}"
EMU_CONSUMER_SECRET_8417="$(emu aws s3 cp "s3://${EMU_STATE_BUCKET}/${C8409_PREFIX}state.json" - --region "${REGION}" \
  | jq -r '.resources.ConsumerSecret.physicalId // empty')"
require EMU_CONSUMER_SECRET_8417
[ "${REAL_CONSUMER_SECRET_8417}" != "${EMU_CONSUMER_SECRET_8417}" ] \
  || fail "the two consumer secrets share an ARN, so JOINED cannot tell the sides apart"
PLAIN_8417="plain-8417-${CDKD_TEST_RUN_ID}"
run_8409 "consumer deployed"
expect_imported
# The same-stack half of a cross-stack value follows the container's own
# record: app's names the real consumer secret.
grep -qxF "APP_JOINED=${PLAIN_8417}|${REAL_CONSUMER_SECRET_8417}" <<<"${APP_OUT}" \
  || fail "app's JOINED does not name the real consumer secret: the cross-stack post-pass read the shared record (go-to-k/cdkd#8417)"
grep -qxF "SIDE_JOINED=${PLAIN_8417}|${EMU_CONSUMER_SECRET_8417}" <<<"${SIDE_OUT}" \
  || fail "side's JOINED does not name the emulator's consumer secret"
stop_fixture_task || fail "could not stop the step F2 task"
CDKD_INTEG_8409=1 CDKD_INTEG_8409_SIDE=real node "${LOCAL_DIST}" destroy "${C8409}" --force --region "${REGION}"
REAL_CONSUMER_8417=0
purge_secret "${REAL_CONSUMER_SECRET_8417}"
CDKD_INTEG_8409=1 CDKD_INTEG_8409_SIDE=real node "${LOCAL_DIST}" destroy "${P8409}" --force --region "${REGION}"
REAL_PRODUCER_8409=0
purge_secret "${SECRET_8409}"
# The producer's state versions held the seeded value: sweep them and assert.
# The shared exports index keeps its CURRENT object; its noncurrent versions go.
s3_purge_prefix_versions "${STATE_BUCKET_REAL}" "${P8409_PREFIX}" all || true
s3_purge_key_versions "${STATE_BUCKET_REAL}" "${INDEX_KEY_8409}" noncurrent || true
s3_purge_prefix_versions "${STATE_BUCKET_REAL}" "${C8409_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET_REAL}" "${P8409_PREFIX}" "step F producer state teardown"
s3_assert_versions_swept "${STATE_BUCKET_REAL}" "${C8409_PREFIX}" "step F consumer state teardown"
s3_assert_key_versions_swept "${STATE_BUCKET_REAL}" "${INDEX_KEY_8409}" noncurrent "step F exports index teardown"

echo "[verify] step 6: destroy the shared stack and confirm nothing is left in real AWS"
node "${LOCAL_DIST}" destroy "${STACK}" --force --region "${REGION}"
REAL_CDKD=0
for arn in "${REAL_SECRETS[@]}"; do purge_secret "${arn}"; done
for t in "${REAL_CDKD_TABLE}" "${REAL_CFN_TABLE}"; do
  assert_gone "table ${t} still exists" aws dynamodb describe-table --table-name "${t}" --region "${REGION}"
done
for fn in "${REAL_CDKD_FN}" "${REAL_CFN_FN}"; do
  assert_gone "function ${fn} still exists" aws lambda get-function --function-name "${fn}" --region "${REGION}"
done
for role in "${REAL_CDKD_ROLE}" "${REAL_CFN_ROLE}"; do
  assert_gone "role ${role} still exists" aws iam get-role --role-name "${role}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET_REAL}" --key "${STATE_KEY}"
assert_gone "CloudFormation stack ${STACK} still exists" \
  aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
assert_gone "state file of ${P8409} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET_REAL}" --key "cdkd/${P8409}/${REGION}/state.json"
assert_gone "state file of ${C8409} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET_REAL}" --key "${C8409_PREFIX}state.json"
for arn in "${REAL_SECRETS[@]}" "${SECRET_8409}" "${REAL_CONSUMER_SECRET_8417}"; do
  PURGED=0
  for _ in $(seq 1 30); do
    if gone_probe aws secretsmanager describe-secret --secret-id "${arn}" --region "${REGION}"; then
      PURGED=1
      break
    fi
    sleep 2
  done
  [ "${PURGED}" = 1 ] || fail "secret ${arn} was not purged"
done

echo "[verify] PASS — mixed mode read the shared stack as each tool deployed it and found the test copy in the emulator"
