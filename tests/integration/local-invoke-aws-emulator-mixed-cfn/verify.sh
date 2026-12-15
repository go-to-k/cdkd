#!/usr/bin/env bash
#
# AWS Emulator mixed mode across `cdk deploy` and `cdkd deploy`
# (go-to-k/cdkd#8374). One stack, a Secret, a Table and a Lambda whose env
# holds `SECRET_ARN: { Ref: Secret }` and `TABLE_NAME: { Ref: Table }`, is
# deployed under ONE name to real AWS (the shared stack) and into AWS Emulator
# (the test copy). SECRETS_MANAGER is marked "real-aws". The state flag names
# how the REAL copy was deployed; cdkd finds the emulator copy itself.
#
#   A. shared stack `cdk deploy`, test copy `cdkd deploy --aws-emulator`,
#      `--from-cfn-stack`: SECRET_ARN is the real secret's ARN (real
#      CloudFormation), TABLE_NAME the emulator table's name (cdkd state in the
#      emulator); the handler writes only to the emulator table and reads the
#      real secret.
#   B. the emulator ALSO holds a CloudFormation copy: refused under both flags,
#      naming `cdkd destroy` and `cdk destroy against AWS Emulator`.
#   C. shared stack `cdkd deploy`, test copy `cdkd deploy --aws-emulator`,
#      `--from-state`: SECRET_ARN from the real cdkd state, TABLE_NAME from the
#      emulator's.
#   D. shared stack `cdkd deploy`, test copy `cdk deploy` into the emulator,
#      `--from-state`: TABLE_NAME from the emulator's CloudFormation.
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
STACK="CdkdLocalEmuMixedCfnFixture"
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

TEST_DIR="$(cd "$(dirname "$0")" && pwd)"
LOCAL_DIST="$(cd "${TEST_DIR}/../../../dist" && pwd)/cli.js"
[ -x "${TEST_DIR}/node_modules/.bin/cdk" ] || (cd "${TEST_DIR}" && npm install)
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"
cd "${TEST_DIR}"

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
REAL_CFN=0
REAL_CDKD=0
REAL_SECRETS=()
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
  if [ "${REAL_CFN}" = 1 ]; then
    echo "[verify] cleanup: delete CloudFormation stack ${STACK} (real AWS)"
    aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
    aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
  fi
  for arn in "${REAL_SECRETS[@]+"${REAL_SECRETS[@]}"}"; do purge_secret "${arn}"; done
  # The emulator keeps everything in memory: removing it discards its copies.
  docker rm -f "${CONTAINER}" >/dev/null 2>&1
  case "${PORT}" in
    [0-9]*) if [ -d "${RUN_DIR}" ]; then (cd "${EMU_HOME}" && rm -rf "./${PORT}"); fi ;;
    *) echo "WARN: teardown sweep refused: PORT '${PORT}' is not a port number" >&2 ;;
  esac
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
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET_REAL="cdkd-state-${ACCOUNT}"
if [ -n "${STATE_BUCKET:-}" ] && [ "${STATE_BUCKET}" != "${STATE_BUCKET_REAL}" ]; then
  fail "STATE_BUCKET must be the default ${STATE_BUCKET_REAL}: a --state-bucket would name the emulator's bucket too"
fi
unset STATE_BUCKET CDKD_STATE_BUCKET
aws s3api head-bucket --bucket "${STATE_BUCKET_REAL}" --region "${REGION}" >/dev/null \
  || fail "the default cdkd state bucket ${STATE_BUCKET_REAL} is missing; run 'cdkd bootstrap' first"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
  fail "${STACK} already exists in CloudFormation; delete it first"
fi
if aws s3api head-object --bucket "${STATE_BUCKET_REAL}" --key "${STATE_KEY}" >/dev/null 2>&1; then
  fail "cdkd state ${STATE_KEY} already exists; destroy ${STACK} first"
fi

echo "[verify] step 2: start AWS Emulator (${EMU_IMAGE}) on ${EMU}"
cleanup
CLEANED_UP=0
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-emu-mixed-cfn.XXXXXX")"
LOG="${WORK}/invoke.log"
mkdir -p "${EMU_HOME}"
docker run -d --rm --name "${CONTAINER}" --memory=2g --memory-swap=2g \
  -p "127.0.0.1:${PORT}:${PORT}" -e HOME="${HOME}" -v "${EMU_HOME}:${EMU_HOME}" \
  "${EMU_IMAGE}" -p "${PORT}" >/dev/null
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

# usage: state_id <real|emu> <logical id> -- a physical id from a cdkd state record.
state_id() {
  if [ "$1" = real ]; then
    aws s3 cp "s3://${STATE_BUCKET_REAL}/${STATE_KEY}" - --region "${REGION}"
  else
    emu aws s3 cp "s3://${EMU_STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"
  fi | jq -r --arg id "$2" '.resources[$id].physicalId // empty'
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

echo "[verify] step 3: shared stack with cdk deploy (real AWS)"
REAL_CFN=1
cdk deploy "${STACK}" "${CDK_FLAGS[@]}" --region "${REGION}"
REAL_CFN_SECRET="$(cfn_id real Secret)"
REAL_CFN_TABLE="$(cfn_id real Table)"
require REAL_CFN_SECRET
require REAL_CFN_TABLE
REAL_SECRETS+=("${REAL_CFN_SECRET}")

echo "[verify] step 4: test copy with cdkd deploy --aws-emulator"
node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}"
EMU_TABLE="$(state_id emu Table)"
require EMU_TABLE
echo "[verify]   real table ${REAL_CFN_TABLE}, emulator table ${EMU_TABLE}"

echo "[verify] step A: cdk / cdkd, --from-cfn-stack"
OUT="$(invoke --from-cfn-stack)"
echo "[verify]   response: ${OUT}"
expect_field "${OUT}" secretArn "${REAL_CFN_SECRET}"
expect_field "${OUT}" tableName "${EMU_TABLE}"
expect_field "${OUT}" errors ""
expect_field "${OUT}" wrote true
expect_field "${OUT}" secretRead true
expect_log "AWS Emulator copy read as deployed by --from-state."
[ "$(emu_item_count "${EMU_TABLE}")" = 1 ] || fail "the handler's item is not in the emulator table"
[ "$(real_item_count "${REAL_CFN_TABLE}")" = 0 ] || fail "the handler wrote to the REAL table"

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
emu aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
emu aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"

echo "[verify] step 5: replace the shared stack: cdk destroy, then cdkd deploy (real AWS)"
cdk destroy "${STACK}" --force --region "${REGION}" --no-version-reporting --no-asset-metadata --no-path-metadata
REAL_CFN=0
purge_secret "${REAL_CFN_SECRET}"
REAL_CDKD=1
node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}"
REAL_CDKD_SECRET="$(state_id real Secret)"
REAL_CDKD_TABLE="$(state_id real Table)"
require REAL_CDKD_SECRET
require REAL_CDKD_TABLE
REAL_SECRETS+=("${REAL_CDKD_SECRET}")

echo "[verify] step C: cdkd / cdkd, --from-state"
emu aws dynamodb delete-item --table-name "${EMU_TABLE}" --key '{"pk":{"S":"cdkd-8374"}}' --region "${REGION}"
OUT="$(invoke --from-state)"
echo "[verify]   response: ${OUT}"
expect_field "${OUT}" secretArn "${REAL_CDKD_SECRET}"
expect_field "${OUT}" tableName "${EMU_TABLE}"
expect_field "${OUT}" errors ""
expect_field "${OUT}" secretRead true
[ "$(emu_item_count "${EMU_TABLE}")" = 1 ] || fail "the handler's item is not in the emulator table"
[ "$(real_item_count "${REAL_CDKD_TABLE}")" = 0 ] || fail "the handler wrote to the REAL table"

echo "[verify] step D: cdkd / cdk, --from-state"
node "${LOCAL_DIST}" destroy "${STACK}" --force --aws-emulator="${EMU}"
emu cdk deploy "${STACK}" "${CDK_FLAGS[@]}" --region "${REGION}"
EMU_CFN_TABLE="$(cfn_id emu Table)"
require EMU_CFN_TABLE
OUT="$(invoke --from-state)"
echo "[verify]   response: ${OUT}"
expect_field "${OUT}" secretArn "${REAL_CDKD_SECRET}"
expect_field "${OUT}" tableName "${EMU_CFN_TABLE}"
expect_field "${OUT}" errors ""
expect_log "AWS Emulator copy read as deployed by --from-cfn-stack."
[ "$(real_item_count "${REAL_CDKD_TABLE}")" = 0 ] || fail "the handler wrote to the REAL table"

echo "[verify] step 6: destroy the shared stack and confirm nothing is left in real AWS"
node "${LOCAL_DIST}" destroy "${STACK}" --force --region "${REGION}"
REAL_CDKD=0
for arn in "${REAL_SECRETS[@]}"; do purge_secret "${arn}"; done
assert_gone "table ${REAL_CDKD_TABLE} still exists after destroy" \
  aws dynamodb describe-table --table-name "${REAL_CDKD_TABLE}" --region "${REGION}"
assert_gone "table ${REAL_CFN_TABLE} still exists after cdk destroy" \
  aws dynamodb describe-table --table-name "${REAL_CFN_TABLE}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET_REAL}" --key "${STATE_KEY}"
assert_gone "CloudFormation stack ${STACK} still exists" \
  aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
for arn in "${REAL_SECRETS[@]}"; do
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
