#!/usr/bin/env bash
# verify.sh — cdkd `--role-arn` with the region only in AWS_DEFAULT_REGION
# (issue #7374).
#
# The AssumeRole call at command entry built its STS client from `--region`
# alone and otherwise left the region to the AWS SDK chain, which never reads
# AWS_DEFAULT_REGION. The common CI setup (environment-variable credentials
# plus AWS_DEFAULT_REGION, no profile) failed every command with
# "AssumeRole for <arn> failed: Region is missing". The fix resolves the region
# as the rest of cdkd does (`--region` -> AWS_REGION -> AWS_DEFAULT_REGION ->
# profile) and, like the AWS CDK CLI, falls back to us-east-1 when nothing
# names one.
#
# Every cdkd call below runs in an ISOLATED environment: the caller's
# credentials exported as AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY /
# AWS_SESSION_TOKEN, AWS_CONFIG_FILE and AWS_SHARED_CREDENTIALS_FILE pointed
# at /dev/null (so no profile can supply a region), AWS_PROFILE / AWS_REGION /
# AWS_DEFAULT_REGION unset unless an arm sets one.
#
# Arms:
#   A. synth --role-arn with NO region anywhere: the assume succeeds (the
#      us-east-1 fallback).
#   B. synth --role-arn with AWS_DEFAULT_REGION set to a region that does not
#      exist: the assume FAILS naming that region's STS host — the sentinel
#      that the variable, not the fallback, picks the endpoint.
#   C. synth --role-arn with an aws-cn role ARN and no region: refused before
#      any AWS call, naming --region / AWS_REGION.
#   D. deploy + destroy --role-arn with only AWS_DEFAULT_REGION=<region>: the
#      stack's state and its topic land in that region, and destroy removes
#      both.
#
# A temporary IAM role (trusting this account, AdministratorAccess) is created
# for the run and deleted by the cleanup trap.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — the region arm D deploys to; defaults to us-east-1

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

cd "$(dirname "$0")"

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdRoleArnDefaultRegionExample"
ROLE_NAME="cdkd-integ-7374-role-arn-region"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CDKD="${CDKD_CLI:-node ../../../dist/cli.js}"
BOGUS_REGION="xx-nowhere-9"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET is not set" >&2
  exit 1
fi

ROLE_CREATED=0
# Set to 1 immediately BEFORE arm D's deploy starts, so a deploy killed
# half-way is still destroyed.
DEPLOYED=0
OUT_FILE="$(mktemp)"
CALLER_AKID=""
CALLER_SECRET=""
CALLER_TOKEN=""

SWEEP_RC=0
sweep() {
  set +eu
  rm -f "${OUT_FILE}"
  if [ "${DEPLOYED}" -eq 1 ]; then
    DEPLOYED=0
    echo "==> Cleanup: destroying ${STACK}"
    # As the caller's own identity, so a broken role cannot strand the stack.
    ${CDKD} destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --force
    if [ "$?" -ne 0 ]; then
      echo "FAIL: cdkd destroy ${STACK} failed" >&2
      SWEEP_RC=1
    fi
  fi
  if [ "${ROLE_CREATED}" -eq 1 ]; then
    ROLE_CREATED=0
    echo "==> Cleanup: deleting IAM role ${ROLE_NAME}"
    # Retried: an admin role trusting the account must not outlive the run on a
    # transient detach failure (delete-role then fails with DeleteConflict).
    for _ in 1 2 3 4 5 6; do
      aws iam detach-role-policy --role-name "${ROLE_NAME}" \
        --policy-arn "arn:aws:iam::aws:policy/AdministratorAccess" 2>/dev/null
      aws iam delete-role --role-name "${ROLE_NAME}" && break
      sleep 5
    done
    ROLE_PROBE="$(aws iam get-role --role-name "${ROLE_NAME}" 2>&1 >/dev/null)"
    if ! grep -qiE 'NoSuchEntity|cannot be found' <<<"${ROLE_PROBE}"; then
      echo "FAIL: IAM role ${ROLE_NAME} (AdministratorAccess, trusts this account) was not deleted: ${ROLE_PROBE:-it still exists}" >&2
      SWEEP_RC=1
    fi
  fi
  set -eu
}

cleanup() {
  rc=$?
  sweep
  if [ "${rc}" -eq 0 ] && [ "${SWEEP_RC}" -ne 0 ]; then rc="${SWEEP_RC}"; fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

fail() {
  echo "[verify] FAIL: $*" >&2
  echo "----- cdkd output -----" >&2
  cat "${OUT_FILE}" >&2 || true
  echo "-----------------------" >&2
  exit 1
}

# Run a command in the isolated CI-shaped environment described in the header.
# Extra VAR=value words before the command are exported first. Call it inside
# ( ) so the environment stays out of this shell.
isolated() {
  unset AWS_PROFILE AWS_REGION AWS_DEFAULT_REGION
  export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null
  export AWS_ACCESS_KEY_ID="${CALLER_AKID}" AWS_SECRET_ACCESS_KEY="${CALLER_SECRET}"
  if [ -n "${CALLER_TOKEN}" ]; then export AWS_SESSION_TOKEN="${CALLER_TOKEN}"; else unset AWS_SESSION_TOKEN; fi
  while [ "$#" -gt 0 ] && [[ "$1" == *=* ]]; do
    export "$1"
    shift
  done
  exec "$@"
}

# cdkd must report its own AssumeRole, or a silently ignored --role-arn would
# make a green arm prove nothing.
assert_assumed() { # usage: assert_assumed <arm>
  awk -v arn="${ROLE_ARN}" 'index($0, "Assumed role ") && index($0, arn) { found = 1 } END { exit !found }' "${OUT_FILE}" \
    || fail "arm $1: cdkd did not report assuming ${ROLE_ARN}; --role-arn may have been ignored"
}

echo "[verify] region=${REGION} stack=${STACK} role=${ROLE_NAME}"

echo "[verify] step 0: orphan guard"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "[verify] FAIL: ${STATE_KEY} already exists: a prior run's orphan or a concurrent run of this fixture" >&2
  exit 1
fi
if ! gone_probe aws iam get-role --role-name "${ROLE_NAME}"; then
  echo "[verify] FAIL: IAM role ${ROLE_NAME} already exists: a prior run's orphan or a concurrent run of this fixture" >&2
  exit 1
fi

echo "[verify] step 1: install fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "[verify] step 2: capture the caller's static identity"
CALLER_ENV="$(aws configure export-credentials --format env-no-export)" \
  || { echo "[verify] FAIL: aws configure export-credentials failed (AWS CLI v2.9+ and resolvable credentials are required)" >&2; exit 1; }
CALLER_AKID="$(printf '%s\n' "${CALLER_ENV}" | awk -F= '$1=="AWS_ACCESS_KEY_ID"{print substr($0,length($1)+2)}')"
CALLER_SECRET="$(printf '%s\n' "${CALLER_ENV}" | awk -F= '$1=="AWS_SECRET_ACCESS_KEY"{print substr($0,length($1)+2)}')"
CALLER_TOKEN="$(printf '%s\n' "${CALLER_ENV}" | awk -F= '$1=="AWS_SESSION_TOKEN"{print substr($0,length($1)+2)}')"
unset CALLER_ENV
if [ -z "${CALLER_AKID}" ] || [ -z "${CALLER_SECRET}" ]; then
  echo "[verify] FAIL: aws configure export-credentials returned no static credentials for the caller" >&2
  exit 1
fi
# Premise: the isolated environment really has no region from a profile.
ISOLATED_REGION="$( (isolated aws configure get region) 2>/dev/null || true)"
[ -z "${ISOLATED_REGION}" ] \
  || { echo "[verify] FAIL: premise broken: the isolated environment still resolves region '${ISOLATED_REGION}'" >&2; exit 1; }

echo "[verify] step 3: create the temporary role"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
TRUST="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"AWS\":\"arn:aws:iam::${ACCOUNT_ID}:root\"},\"Action\":\"sts:AssumeRole\"}]}"
ROLE_CREATED=1
ROLE_ARN="$(aws iam create-role --role-name "${ROLE_NAME}" --assume-role-policy-document "${TRUST}" \
  --description "cdkd integ role-arn-default-region (issue #7374); deleted by the fixture" \
  --query 'Role.Arn' --output text)"
aws iam attach-role-policy --role-name "${ROLE_NAME}" --policy-arn "arn:aws:iam::aws:policy/AdministratorAccess"
case "${ROLE_ARN}" in
  arn:aws:iam::*:role/*) ;;
  *) echo "[verify] FAIL: unexpected role ARN '${ROLE_ARN}'" >&2; exit 1 ;;
esac
# IAM propagation lags create-role; wait until the caller can assume it.
ASSUMABLE=0
for _ in $(seq 1 24); do
  if (isolated aws sts assume-role --role-arn "${ROLE_ARN}" --role-session-name cdkd-integ-7374 \
    --region "${REGION}" --query 'Credentials.AccessKeyId' --output text) >/dev/null 2>&1; then
    ASSUMABLE=1
    break
  fi
  sleep 5
done
[ "${ASSUMABLE}" -eq 1 ] || { echo "[verify] FAIL: could not assume ${ROLE_ARN} within 120s" >&2; exit 1; }

echo "[verify] arm A: synth --role-arn with no region anywhere (us-east-1 fallback)"
# shellcheck disable=SC2086 # CDKD is "node <path>", split on purpose
if ! (isolated ${CDKD} synth "${STACK}" --role-arn "${ROLE_ARN}") > "${OUT_FILE}" 2>&1; then
  grep -q 'Region is missing' "${OUT_FILE}" \
    && fail "arm A: #7374: the AssumeRole call found no region instead of falling back to us-east-1"
  fail "arm A: cdkd synth --role-arn failed with no region configured"
fi
assert_assumed A

echo "[verify] arm B: AWS_DEFAULT_REGION=${BOGUS_REGION} picks the STS endpoint"
# shellcheck disable=SC2086
if (isolated "AWS_DEFAULT_REGION=${BOGUS_REGION}" ${CDKD} synth "${STACK}" --role-arn "${ROLE_ARN}") > "${OUT_FILE}" 2>&1; then
  fail "arm B: #7374: synth succeeded although AWS_DEFAULT_REGION names a region with no STS endpoint, so the variable did not pick the endpoint"
fi
grep -q 'AssumeRole for' "${OUT_FILE}" \
  || fail "arm B: the failure is not the AssumeRole call's (sentinel: 'AssumeRole for' is missing)"
grep -q "${BOGUS_REGION}" "${OUT_FILE}" \
  || fail "arm B: #7374: the AssumeRole failure does not name ${BOGUS_REGION}'s STS endpoint, so another region was used"

echo "[verify] arm C: an aws-cn role ARN with no region is refused before any AWS call"
CN_ROLE_ARN="arn:aws-cn:iam::${ACCOUNT_ID}:role/${ROLE_NAME}"
# shellcheck disable=SC2086
if (isolated ${CDKD} synth "${STACK}" --role-arn "${CN_ROLE_ARN}") > "${OUT_FILE}" 2>&1; then
  fail "arm C: synth succeeded with an aws-cn role ARN and no region"
fi
grep -q 'needs a region in its partition' "${OUT_FILE}" \
  || fail "arm C: the refusal does not explain the missing region"
grep -q 'pass --region or set AWS_REGION' "${OUT_FILE}" \
  || fail "arm C: the refusal does not name --region / AWS_REGION"

echo "[verify] arm D: deploy --role-arn with only AWS_DEFAULT_REGION=${REGION}"
DEPLOYED=1
# shellcheck disable=SC2086
if ! (isolated "AWS_DEFAULT_REGION=${REGION}" ${CDKD} deploy "${STACK}" --role-arn "${ROLE_ARN}" \
  --state-bucket "${STATE_BUCKET}") > "${OUT_FILE}" 2>&1; then
  grep -q 'Region is missing' "${OUT_FILE}" \
    && fail "arm D: #7374: the AssumeRole call ignored AWS_DEFAULT_REGION"
  fail "arm D: cdkd deploy --role-arn failed with only AWS_DEFAULT_REGION set"
fi
assert_assumed D
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null \
  || fail "arm D: no state at ${STATE_KEY}: the stack was not deployed to ${REGION}"
TOPIC_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).resources||{};const t=Object.values(r).find(x=>x.resourceType==="AWS::SNS::Topic");process.stdout.write(t?t.physicalId:"")})')"
case "${TOPIC_ARN}" in
  "arn:aws:sns:${REGION}:${ACCOUNT_ID}:"*) ;;
  *) fail "arm D: the topic is not in ${REGION} (state records '${TOPIC_ARN}')" ;;
esac
aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}" >/dev/null \
  || fail "arm D: topic ${TOPIC_ARN} is not live"

echo "[verify] arm D: destroy --role-arn with only AWS_DEFAULT_REGION=${REGION}"
# shellcheck disable=SC2086
if ! (isolated "AWS_DEFAULT_REGION=${REGION}" ${CDKD} destroy "${STACK}" --role-arn "${ROLE_ARN}" \
  --state-bucket "${STATE_BUCKET}" --force) > "${OUT_FILE}" 2>&1; then
  fail "arm D: cdkd destroy --role-arn failed with only AWS_DEFAULT_REGION set"
fi
DEPLOYED=0
assert_assumed D
assert_gone "topic ${TOPIC_ARN} survived destroy" \
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "state ${STATE_KEY} survived destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS"
