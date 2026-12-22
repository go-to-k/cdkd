#!/usr/bin/env bash

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdLocalInvokeFromStateFixture"
# Names must match lib/shared.ts.
PRODUCER_STACK="CdkdLocalInvokeFromStateProducer"
SECRET_NAME="cdkd-local-invoke-from-state-2056"
# Export before any cdkd command: every synth reads it to build the secret's plaintext.
CDKD_INTEG_RUN_ID="${CDKD_INTEG_RUN_ID:-$(date +%s)-$$}"
export CDKD_INTEG_RUN_ID
SECRET_PLAINTEXT="itest-2056-${CDKD_INTEG_RUN_ID}"
EXPORT_NAME="CdkdLocalInvokeFromStateSecretPassword"
# Name and value must match lib/shared.ts.
SSM_PARAMETER_NAME="/cdkd-local-invoke-from-state-6307/param"
SSM_PARAMETER_VALUE="itest-6307-${CDKD_INTEG_RUN_ID}"
SECRET_ERR=""
OVERRIDE_FILE=""
IMAGE="public.ecr.aws/lambda/nodejs:20"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-invoke-from-state"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1a: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install --prefer-offline
fi

echo "[verify] step 1b: verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "[verify] step 1c: pulling ${IMAGE} (one-time, ~600MB if not cached)"
docker pull "${IMAGE}"

# Only not-found means gone. The `aws` guard stops a shell "command not found" from matching and
# silently passing.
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

# The S3 auto-delete custom resource's Lambda log group is not in the stack, so destroy leaves it
# behind.
. ../cr-log-groups.sh

# State is versioned and may hold secrets: sweep both prefixes; shared exports index noncurrent
# only (others use it).
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
PRODUCER_STATE_PREFIX="$(s3_stack_prefix "${PRODUCER_STACK}" "${REGION}")"
INDEX_KEY="cdkd/_index/${REGION}/exports.json"

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    # Consumer first: it imports the producer's export.
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    ${CLI} destroy "${PRODUCER_STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
    aws ssm delete-parameter --name "${SSM_PARAMETER_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  rm -f "${SECRET_ERR:-}" "${OVERRIDE_FILE:-}"
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  # On exit purge noncurrent only: after a failed run, `cdkd state destroy` needs the current
  # state.json.
  s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent || true
  s3_purge_prefix_versions "${STATE_BUCKET}" "${PRODUCER_STATE_PREFIX}" noncurrent || true
  s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent || true
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy (producer, then consumer)"
${CLI} deploy "${PRODUCER_STACK}" --state-bucket "${STATE_BUCKET}"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 2b: reading deployed bucket name from cdkd state"
DEPLOYED_BUCKET="$(${CLI} state resources "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);for(const r of j){if(r.resourceType==="AWS::S3::Bucket"){console.log(r.physicalId);process.exit(0)}}process.exit(1)})')"
echo "[verify]   deployed bucket: ${DEPLOYED_BUCKET}"
[ -n "${DEPLOYED_BUCKET}" ] || { echo "[verify] FAIL: could not read deployed bucket name"; exit 1; }

# On a cold start RIE can accept TCP before HTTP is ready (`fetch failed`), so retry.
invoke_with_retry() {
  local args=("$@")
  local attempts=3
  local i=1
  local err
  err="$(mktemp)"
  while [ $i -le $attempts ]; do
    if out=$(${CLI} local invoke "${args[@]}" 2>"${err}" | tail -1) && \
       grep -q '"bucketName":' <<<"${out}"; then
      rm -f "${err}"
      printf '%s' "${out}"
      return 0
    fi
    if [ $i -lt $attempts ]; then
      echo "[verify]   invoke attempt ${i} failed (last stdout line: ${out}); stderr tail:" >&2
      tail -5 "${err}" >&2
      echo "[verify]   retrying..." >&2
      sleep 2
    fi
    i=$((i+1))
  done
  echo "[verify]   all ${attempts} invoke attempts failed (last stdout line: ${out}); last attempt's stderr below:" >&2
  tail -20 "${err}" >&2
  rm -f "${err}"
  return 1
}

echo "[verify] step 3: cdkd local invoke (no --from-state) — expect BUCKET_NAME=unset"
RESULT_PR1=$(invoke_with_retry "${STACK}/EchoBucketHandler" --no-pull --state-bucket "${STATE_BUCKET}")
echo "[verify]   response: ${RESULT_PR1}"
grep -q '"bucketName":"unset"' <<<"${RESULT_PR1}" || {
  echo "[verify] FAIL: expected BUCKET_NAME to be dropped (PR 1 warn-and-drop), got: ${RESULT_PR1}"
  exit 1
}
grep -q '"staticValue":"always-the-same"' <<<"${RESULT_PR1}" || {
  echo "[verify] FAIL: expected STATIC_VALUE=always-the-same in response, got: ${RESULT_PR1}"
  exit 1
}
grep -q '"accountTag":"unset"' <<<"${RESULT_PR1}" || {
  echo "[verify] FAIL: expected ACCOUNT_TAG to be dropped without --from-state, got: ${RESULT_PR1}"
  exit 1
}
grep -q '"stackNameSub":"unset"' <<<"${RESULT_PR1}" || {
  echo "[verify] FAIL: expected STACK_NAME_SUB to be dropped without --from-state, got: ${RESULT_PR1}"
  exit 1
}
grep -q '"paramValue":"unset"' <<<"${RESULT_PR1}" || {
  echo "[verify] FAIL: expected PARAM_VALUE to be dropped without --from-state, got: ${RESULT_PR1}"
  exit 1
}

echo "[verify] step 4: cdkd local invoke --from-state — expect BUCKET_NAME=${DEPLOYED_BUCKET}"
RESULT_PR2=$(invoke_with_retry "${STACK}/EchoBucketHandler" --from-state --no-pull --state-bucket "${STATE_BUCKET}")
echo "[verify]   response: ${RESULT_PR2}"
grep -q "\"bucketName\":\"${DEPLOYED_BUCKET}\"" <<<"${RESULT_PR2}" || {
  echo "[verify] FAIL: expected BUCKET_NAME=${DEPLOYED_BUCKET}, got: ${RESULT_PR2}"
  exit 1
}
grep -q '"staticValue":"always-the-same"' <<<"${RESULT_PR2}" || {
  echo "[verify] FAIL: STATIC_VALUE regressed under --from-state, got: ${RESULT_PR2}"
  exit 1
}
grep -q "\"accountTag\":\"acct-${ACCOUNT_ID}\"" <<<"${RESULT_PR2}" || {
  echo "[verify] FAIL: expected ACCOUNT_TAG=acct-${ACCOUNT_ID} under --from-state, got: ${RESULT_PR2}"
  exit 1
}
grep -qF "\"stackNameSub\":\"${STACK}-sub\"" <<<"${RESULT_PR2}" || {
  echo "[verify] FAIL: expected STACK_NAME_SUB=${STACK}-sub under --from-state (#6336), got: ${RESULT_PR2}"
  exit 1
}
grep -qF "\"paramValue\":\"${SSM_PARAMETER_VALUE}\"" <<<"${RESULT_PR2}" || {
  echo "[verify] FAIL: expected PARAM_VALUE=${SSM_PARAMETER_VALUE} under --from-state (#6307), got: ${RESULT_PR2}"
  exit 1
}

UPPER_REGION="$(printf '%s' "${REGION}" | tr '[:lower:]' '[:upper:]')"
echo "[verify] step 4b: --from-state --stack-region ${UPPER_REGION} — expect BUCKET_NAME=${DEPLOYED_BUCKET}"
RESULT_UPPER=$(invoke_with_retry "${STACK}/EchoBucketHandler" --from-state \
  --stack-region "${UPPER_REGION}" --no-pull --state-bucket "${STATE_BUCKET}")
echo "[verify]   response: ${RESULT_UPPER}"
grep -q "\"bucketName\":\"${DEPLOYED_BUCKET}\"" <<<"${RESULT_UPPER}" || {
  echo "[verify] FAIL: an upper-cased --stack-region must still read the ${REGION} state record;"
  echo "[verify]       expected BUCKET_NAME=${DEPLOYED_BUCKET}, got: ${RESULT_UPPER}"
  exit 1
}
grep -q '"bucketName":"unset"' <<<"${RESULT_UPPER}" && {
  echo "[verify] FAIL: --stack-region ${UPPER_REGION} fell back to no state (BUCKET_NAME unset)"
  exit 1
}
echo "[verify] step 4c: --from-state --stack-region ${REGION} (canonical counter-case)"
RESULT_CANON=$(invoke_with_retry "${STACK}/EchoBucketHandler" --from-state \
  --stack-region "${REGION}" --no-pull --state-bucket "${STATE_BUCKET}")
[ "${RESULT_UPPER}" = "${RESULT_CANON}" ] || {
  echo "[verify] FAIL: an already-canonical --stack-region must be byte-identical to the folded one"
  echo "[verify]   upper: ${RESULT_UPPER}"
  echo "[verify]   lower: ${RESULT_CANON}"
  exit 1
}

echo "[verify] step 4d: AWS_REGION=${UPPER_REGION} --from-state (no --region) — expect BUCKET_NAME=${DEPLOYED_BUCKET}"
RESULT_ENV_UPPER=$(AWS_REGION="${UPPER_REGION}" AWS_DEFAULT_REGION="${UPPER_REGION}" \
  invoke_with_retry "${STACK}/EchoBucketHandler" --from-state --no-pull --state-bucket "${STATE_BUCKET}")
echo "[verify]   response: ${RESULT_ENV_UPPER}"
grep -q "\"bucketName\":\"${DEPLOYED_BUCKET}\"" <<<"${RESULT_ENV_UPPER}" || {
  echo "[verify] FAIL: AWS_REGION=${UPPER_REGION} must still read the ${REGION} state record;"
  echo "[verify]       expected BUCKET_NAME=${DEPLOYED_BUCKET}, got: ${RESULT_ENV_UPPER}"
  exit 1
}
[ "${RESULT_ENV_UPPER}" = "${RESULT_CANON}" ] || {
  echo "[verify] FAIL: an upper-cased AWS_REGION must answer byte-identically to the canonical run"
  echo "[verify]   upper env: ${RESULT_ENV_UPPER}"
  echo "[verify]   canonical: ${RESULT_CANON}"
  exit 1
}

echo "[verify] step 4e: --from-state --role-arn <LocalReadRole> — expect acct-${ACCOUNT_ID} + BUCKET_NAME"
READ_ROLE_NAME="$(${CLI} state resources "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);for(const r of j){if(r.resourceType==="AWS::IAM::Role"&&r.logicalId.startsWith("LocalReadRole")){console.log(r.physicalId);process.exit(0)}}process.exit(1)})')"
[ -n "${READ_ROLE_NAME}" ] || { echo "[verify] FAIL: could not read LocalReadRole from cdkd state"; exit 1; }
READ_ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${READ_ROLE_NAME}"
# A just-created role is not assumable until IAM propagates.
role_ready=0
assume_err=""
for _ in $(seq 1 30); do
  # Keep only the error text; the issued credentials must go to /dev/null.
  if assume_err="$(aws sts assume-role --role-arn "${READ_ROLE_ARN}" --role-session-name cdkd-3230-probe \
       --query 'Credentials.Expiration' --output text 2>&1 >/dev/null)"; then
    role_ready=1
    break
  fi
  sleep 3
done
[ "${role_ready}" = 1 ] || {
  echo "[verify] FAIL: ${READ_ROLE_ARN} never became assumable; last error: ${assume_err}"
  exit 1
}
RESULT_ROLE=$(invoke_with_retry "${STACK}/EchoBucketHandler" --from-state --role-arn "${READ_ROLE_ARN}" \
  --no-pull --state-bucket "${STATE_BUCKET}")
echo "[verify]   response: ${RESULT_ROLE}"
grep -q "\"bucketName\":\"${DEPLOYED_BUCKET}\"" <<<"${RESULT_ROLE}" || {
  echo "[verify] FAIL: --role-arn must still read the state record; expected BUCKET_NAME=${DEPLOYED_BUCKET}, got: ${RESULT_ROLE}"
  exit 1
}
grep -q "\"accountTag\":\"acct-${ACCOUNT_ID}\"" <<<"${RESULT_ROLE}" || {
  echo "[verify] FAIL: expected ACCOUNT_TAG=acct-${ACCOUNT_ID} under --from-state --role-arn, got: ${RESULT_ROLE}"
  exit 1
}
grep -qF "\"paramValue\":\"${SSM_PARAMETER_VALUE}\"" <<<"${RESULT_ROLE}" || {
  echo "[verify] FAIL: expected PARAM_VALUE=${SSM_PARAMETER_VALUE} under --from-state --role-arn (#6307), got: ${RESULT_ROLE}"
  exit 1
}

# Check only the output value: the producer's Secret properties hold the plaintext, so a
# whole-record grep always matches.
EXPECTED_TOKEN="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:password::}}"
echo "[verify] step 4f-premise: the export is persisted as its {{resolve:...}} token"
PRODUCER_STATE_JSON="$(${CLI} state show "${PRODUCER_STACK}" --state-bucket "${STATE_BUCKET}" --json)"
STATE_EXPORT_VALUE="$(printf '%s' "${PRODUCER_STATE_JSON}" \
  | jq -r --arg k "${EXPORT_NAME}" '.state.outputs[$k] // empty')"
[ "${STATE_EXPORT_VALUE}" = "${EXPECTED_TOKEN}" ] || {
  echo "[verify] FAIL: producer state.outputs[${EXPORT_NAME}] is not the dynamic-reference expression"
  exit 1
}
INDEX_EXPORT_VALUE="$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - \
  | jq -r --arg k "${EXPORT_NAME}" '.exports[$k].value // empty')"
[ "${INDEX_EXPORT_VALUE}" = "${EXPECTED_TOKEN}" ] || {
  echo "[verify] FAIL: the exports index entry for ${EXPORT_NAME} is not the dynamic-reference expression"
  exit 1
}

SECRET_ERR="$(mktemp)"
OVERRIDE_FILE="$(mktemp)"
invoke_secret() {
  local i=1 out=""
  while [ $i -le 3 ]; do
    if out=$(${CLI} local invoke "${STACK}/EchoSecretHandler" "$@" 2>"${SECRET_ERR}" | tail -1) && \
       grep -q '"importedSecret":' <<<"${out}"; then
      printf '%s' "${out}"
      return 0
    fi
    # Masked: a failed attempt can still have printed the payload.
    echo "[verify]   invoke attempt ${i} failed (last stdout line: ${out//${SECRET_PLAINTEXT}/<plaintext>}); stderr tail:" >&2
    tail -5 "${SECRET_ERR}" | sed "s/${SECRET_PLAINTEXT}/<plaintext>/g" >&2
    i=$((i+1))
    sleep 2
  done
  return 1
}

echo "[verify] step 4f: --from-state --verbose — expect both secret env vars RESOLVED"
RESULT_SECRET=$(invoke_secret --from-state --verbose --no-pull --state-bucket "${STATE_BUCKET}") || {
  echo "[verify] FAIL: local invoke of EchoSecretHandler failed; stderr tail:"
  tail -20 "${SECRET_ERR}" | sed "s/${SECRET_PLAINTEXT}/<plaintext>/g"
  exit 1
}
echo "[verify]   response: ${RESULT_SECRET//${SECRET_PLAINTEXT}/<plaintext>}"
grep -qF "\"importedSecret\":\"${SECRET_PLAINTEXT}\"" <<<"${RESULT_SECRET}" || {
  echo "[verify] FAIL: IMPORTED_SECRET (Fn::ImportValue of a redacted output) did not reach the container resolved"
  exit 1
}
grep -qF "\"sameStackSecret\":\"${SECRET_PLAINTEXT}\"" <<<"${RESULT_SECRET}" || {
  echo "[verify] FAIL: SAME_STACK_SECRET (a same-stack dynamic reference) did not reach the container resolved"
  exit 1
}
grep -qF '{{resolve:' <<<"${RESULT_SECRET}" && {
  echo "[verify] FAIL: a {{resolve:...}} token reached the container"
  exit 1
}
# The value-less `-e KEY` (secret kept off argv) must be present, or the absence checks below
# prove nothing. An inline value would read `-e "KEY=***"`.
grep -qE -- '-e IMPORTED_SECRET( |$)' "${SECRET_ERR}" || {
  echo "[verify] FAIL: no value-less '-e IMPORTED_SECRET' on the --verbose docker run line"
  exit 1
}
grep -qE -- '-e SAME_STACK_SECRET( |$)' "${SECRET_ERR}" || {
  echo "[verify] FAIL: no value-less '-e SAME_STACK_SECRET' on the --verbose docker run line"
  exit 1
}
grep -qE -- '-e "?(IMPORTED|SAME_STACK)_SECRET=' "${SECRET_ERR}" && {
  echo "[verify] FAIL: a resolved secret was passed inline on the docker argv"
  exit 1
}
grep -qF "${SECRET_PLAINTEXT}" "${SECRET_ERR}" && {
  echo "[verify] FAIL: the secret plaintext appeared in the --verbose output"
  exit 1
}

echo "[verify] step 4g: no --from-state — the same-stack reference still resolves, the import is dropped"
RESULT_SECRET_NOSTATE=$(invoke_secret --no-pull --state-bucket "${STATE_BUCKET}") || {
  echo "[verify] FAIL: local invoke of EchoSecretHandler (no --from-state) failed"
  exit 1
}
grep -qF "\"sameStackSecret\":\"${SECRET_PLAINTEXT}\"" <<<"${RESULT_SECRET_NOSTATE}" || {
  echo "[verify] FAIL: SAME_STACK_SECRET must resolve without any state flag"
  exit 1
}
grep -q '"importedSecret":"unset"' <<<"${RESULT_SECRET_NOSTATE}" || {
  echo "[verify] FAIL: IMPORTED_SECRET must be dropped without --from-state"
  exit 1
}

echo "[verify] step 4h: --env-vars override — the developer literal wins"
printf '{"Parameters":{"IMPORTED_SECRET":"local-override-2056"}}' > "${OVERRIDE_FILE}"
RESULT_SECRET_OVR=$(invoke_secret --from-state --env-vars "${OVERRIDE_FILE}" --no-pull --state-bucket "${STATE_BUCKET}") || {
  echo "[verify] FAIL: local invoke of EchoSecretHandler with --env-vars failed"
  exit 1
}
grep -q '"importedSecret":"local-override-2056"' <<<"${RESULT_SECRET_OVR}" || {
  echo "[verify] FAIL: the --env-vars override of IMPORTED_SECRET did not reach the container"
  exit 1
}

# Probe with DescribeSecret, not a value read: it needs the denial, never the plaintext.
echo "[verify] step 4i-control: <LocalReadRole> is denied on the secret (and on the #6307 SSM parameter)"
ROLE_CREDS="$(aws sts assume-role --role-arn "${READ_ROLE_ARN}" --role-session-name cdkd-2056-control \
  --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text)"
read -r CTL_AKID CTL_SECRET CTL_TOKEN <<< "${ROLE_CREDS}"
[ -n "${CTL_TOKEN:-}" ] || { echo "[verify] FAIL: could not assume ${READ_ROLE_ARN} for the 4i control"; exit 1; }
# Export in a subshell, never `env K=V`: session credentials must not reach any argv.
if control_err="$(
  unset AWS_PROFILE
  export AWS_ACCESS_KEY_ID="${CTL_AKID}" AWS_SECRET_ACCESS_KEY="${CTL_SECRET}" AWS_SESSION_TOKEN="${CTL_TOKEN}"
  aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}" 2>&1 >/dev/null
)"; then
  echo "[verify] FAIL: the 4i role CAN describe ${SECRET_NAME}, so 4i would not tell the caller from the role"
  exit 1
fi
grep -q 'AccessDenied' <<<"${control_err}" || {
  echo "[verify] FAIL: the 4i control failed for a reason other than AccessDenied: ${control_err}"
  exit 1
}
if control_err="$(
  unset AWS_PROFILE
  export AWS_ACCESS_KEY_ID="${CTL_AKID}" AWS_SECRET_ACCESS_KEY="${CTL_SECRET}" AWS_SESSION_TOKEN="${CTL_TOKEN}"
  aws ssm get-parameters --names "${SSM_PARAMETER_NAME}" --region "${REGION}" 2>&1 >/dev/null
)"; then
  echo "[verify] FAIL: the 4e role CAN read ${SSM_PARAMETER_NAME}, so 4e would not tell the caller from the role"
  exit 1
fi
grep -q 'AccessDenied' <<<"${control_err}" || {
  echo "[verify] FAIL: the #6307 control failed for a reason other than AccessDenied: ${control_err}"
  exit 1
}
unset ROLE_CREDS CTL_AKID CTL_SECRET CTL_TOKEN

echo "[verify] step 4i: --from-state --role-arn <LocalReadRole> — the lookups still run as the caller"
RESULT_SECRET_ROLE=$(invoke_secret --from-state --role-arn "${READ_ROLE_ARN}" --no-pull --state-bucket "${STATE_BUCKET}") || {
  echo "[verify] FAIL: local invoke of EchoSecretHandler under --role-arn failed (did a lookup run as the role?)"
  exit 1
}
grep -qF "\"sameStackSecret\":\"${SECRET_PLAINTEXT}\"" <<<"${RESULT_SECRET_ROLE}" || {
  echo "[verify] FAIL: SAME_STACK_SECRET did not resolve under --role-arn"
  exit 1
}
grep -qF "\"importedSecret\":\"${SECRET_PLAINTEXT}\"" <<<"${RESULT_SECRET_ROLE}" || {
  echo "[verify] FAIL: IMPORTED_SECRET did not resolve under --role-arn"
  exit 1
}
rm -f "${SECRET_ERR}"

echo "[verify] step 4j: --from-state with the region only in the profile (no AWS_REGION) — expect REGION_VALUE=${REGION}"
PARTITION="$(aws sts get-caller-identity --query Arn --output text | cut -d: -f2)"
URL_SUFFIX="amazonaws.com"
case "${REGION}" in cn-*) URL_SUFFIX="amazonaws.com.cn" ;; esac
PROFILE_DIR="$(mktemp -d)"
PROFILE_ERR="${PROFILE_DIR}/stderr"
RESULT_PROFILE="$(
  creds="$(aws configure export-credentials --format env)" || {
    echo "[verify] FAIL: aws configure export-credentials failed" >&2
    exit 1
  }
  eval "${creds}"
  printf '[default]\nregion = %s\n' "${REGION}" >"${PROFILE_DIR}/config"
  : >"${PROFILE_DIR}/no-credentials"
  unset AWS_REGION AWS_DEFAULT_REGION AWS_PROFILE
  export AWS_CONFIG_FILE="${PROFILE_DIR}/config"
  export AWS_SHARED_CREDENTIALS_FILE="${PROFILE_DIR}/no-credentials"
  [ "$(aws configure get region)" = "${REGION}" ] || {
    echo "[verify] FAIL: the simulated profile does not resolve ${REGION}" >&2
    exit 1
  }
  ${CLI} local invoke "${STACK}/EchoBucketHandler" --from-state --no-pull \
    --state-bucket "${STATE_BUCKET}" 2>"${PROFILE_ERR}" | tail -1
)" || {
  echo "[verify] FAIL: step 4j invoke failed; stderr tail:"
  tail -20 "${PROFILE_ERR}"
  exit 1
}
echo "[verify]   response: ${RESULT_PROFILE}"
grep -qF "\"bucketName\":\"${DEPLOYED_BUCKET}\"" <<<"${RESULT_PROFILE}" || {
  echo "[verify] FAIL: step 4j did not read the state record (BUCKET_NAME), got: ${RESULT_PROFILE}"
  exit 1
}
grep -qF "\"regionValue\":\"${REGION}\"" <<<"${RESULT_PROFILE}" || {
  echo "[verify] FAIL: REGION_VALUE (Ref AWS::Region) was not ${REGION} with a profile-only region (#6325), got: ${RESULT_PROFILE}"
  exit 1
}
grep -qF "\"partitionArn\":\"arn:${PARTITION}:s3:::${DEPLOYED_BUCKET}\"" <<<"${RESULT_PROFILE}" || {
  echo "[verify] FAIL: PARTITION_ARN (\${AWS::Partition}) was dropped with a profile-only region (#6325), got: ${RESULT_PROFILE}"
  exit 1
}
grep -qF "\"suffixHost\":\"s3.${URL_SUFFIX}\"" <<<"${RESULT_PROFILE}" || {
  echo "[verify] FAIL: SUFFIX_HOST (\${AWS::URLSuffix}) was dropped with a profile-only region (#6325), got: ${RESULT_PROFILE}"
  exit 1
}
if grep -qF 'could not determine the target region' "${PROFILE_ERR}"; then
  echo "[verify] FAIL: step 4j still warned that the region could not be determined (#6325)"
  exit 1
fi
rm -rf "${PROFILE_DIR}"

echo "[verify] step 5: cdkd destroy --force (consumer, then producer)"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
${CLI} destroy "${PRODUCER_STACK}" --state-bucket "${STATE_BUCKET}" --force

secret_gone=0
for _ in $(seq 1 10); do
  if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
    secret_gone=1
    break
  fi
  sleep 3
done
[ "${secret_gone}" = 1 ] || {
  echo "[verify] FAIL: secret ${SECRET_NAME} survived destroy"
  exit 1
}

# The shared exports index keeps its CURRENT object (another stack may own it); purge only
# noncurrent versions.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${PRODUCER_STATE_PREFIX}" all || true
s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "local-invoke-from-state consumer state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${PRODUCER_STATE_PREFIX}" "local-invoke-from-state producer state teardown"

assert_gone "SSM parameter ${SSM_PARAMETER_NAME} survived destroy" \
  aws ssm get-parameter --name "${SSM_PARAMETER_NAME}" --region "${REGION}"

assert_gone "LocalReadRole ${READ_ROLE_NAME} survived destroy" \
  aws iam get-role --role-name "${READ_ROLE_NAME}"

echo ""
echo "[verify] All checks passed: --from-state substituted BUCKET_NAME with the deployed bucket name,"
echo "[verify] an upper-cased --stack-region still read the ${REGION} state record (#1836),"
echo "[verify] --from-state --role-arn resolved \${AWS::AccountId} as the state reader (#3230),"
echo "[verify] a secret-bearing cross-stack output reached the container resolved, off the argv (#2056),"
echo "[verify] and a Ref to an SSM-typed parameter resolved from SSM, as the caller (#6307)."
