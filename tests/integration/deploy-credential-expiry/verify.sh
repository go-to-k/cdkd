#!/usr/bin/env bash
#
# go-to-k/cdkd#9977: the credentials of a deploy expire while AWS creates resources.
#
#   known    the SDK knows when the session ends (AWS_CREDENTIAL_EXPIRATION): the creates in
#            progress are journaled before that, and the same deploy finishes the stack.
#   unknown  nothing tells when it ends, and it ends within ten minutes: the deploy prints the
#            `cdkd import` that takes the resource over.
#   role     (only with ROLE_HOUR=1, about 70 minutes) a --role-arn deploy outlasts its session.
#
# Takes about 45 minutes: STS issues no session under 15 minutes, and RDS is created twice.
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
# shellcheck source=../cr-log-groups.sh
. ../cr-log-groups.sh

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
KNOWN="CdkdCredentialExpiryKnown"
UNKNOWN="CdkdCredentialExpiryUnknown"
ROLE_STACK="CdkdCredentialExpiryRole"
ROLE_NAME="cdkd-integ-9977-credential-expiry"
CACHE_NAME="cdkd-integ-9977-cache"
DB_NAME="cdkd-integ-9977-db"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
ROLE_CREATED=0
# The DB and the cache have fixed names: delete them only once this run has asked for them.
SLOW_STARTED=0
LOG_DIR=""
PIDS=()

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: no build at ${LOCAL_DIST}; run 'vp run build' first" >&2; exit 1; }

cdkd() { node "${LOCAL_DIST}" "$@"; }

STACK_VPCS=""
DEPLOYED=""
# The NAT gateways no state record names are what this fixture is about, so find them by VPC.
live_nats() { # usage: live_nats <vpc id>
  aws ec2 describe-nat-gateways --region "${REGION}" --filter "Name=vpc-id,Values=$1" \
    "Name=state,Values=pending,available" --query 'NatGateways[].NatGatewayId' --output text
}

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  set +eu
  echo "==> Cleanup"
  for pid in "${PIDS[@]}"; do kill -KILL "${pid}" 2>/dev/null; done
  for vpc in ${STACK_VPCS}; do
    for nat in $(live_nats "${vpc}"); do
      aws ec2 delete-nat-gateway --nat-gateway-id "${nat}" --region "${REGION}" >/dev/null
    done
    # One no record names holds its subnet and security group.
    for target in $(aws ec2 describe-network-interfaces --region "${REGION}" --filters "Name=vpc-id,Values=${vpc}" \
      --query 'NetworkInterfaces[].Description' --output text | grep -oE 'fsmt-[0-9a-f]+'); do
      aws efs delete-mount-target --mount-target-id "${target}" --region "${REGION}"
    done
  done
  for stack in "${KNOWN}" "${UNKNOWN}" "${ROLE_STACK}"; do
    [[ " ${DEPLOYED} " == *" ${stack} "* ]] || continue
    cdkd force-unlock "${stack}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --yes >/dev/null 2>&1
    if [ "${stack}" = "${KNOWN}" ] && [ "${SLOW_STARTED}" -eq 1 ]; then
      aws rds delete-db-instance --db-instance-identifier "${DB_NAME}" --skip-final-snapshot --region "${REGION}" >/dev/null 2>&1
      aws elasticache delete-serverless-cache --serverless-cache-name "${CACHE_NAME}" --region "${REGION}" >/dev/null 2>&1
      aws rds wait db-instance-deleted --db-instance-identifier "${DB_NAME}" --region "${REGION}" 2>/dev/null
    fi
    node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --yes || rc=1
  done
  sweep_stack_lambda_log_groups "${ROLE_STACK}" "${REGION}"
  if [ "${ROLE_CREATED}" -eq 1 ]; then
    # Retried: an admin role must not outlive the run on a transient detach failure.
    for _ in 1 2 3 4 5 6; do
      aws iam detach-role-policy --role-name "${ROLE_NAME}" \
        --policy-arn "arn:aws:iam::aws:policy/AdministratorAccess" 2>/dev/null
      aws iam delete-role --role-name "${ROLE_NAME}" && break
      sleep 5
    done
    local role_gone=0 role_read
    # IAM can still show a role for some seconds after its delete.
    for _ in 1 2 3 4 5 6; do
      # Not piped: under pipefail the refusal itself would fail the pipe.
      role_read="$(aws iam get-role --role-name "${ROLE_NAME}" 2>&1)"
      grep -qiE 'NoSuchEntity|cannot be found' <<<"${role_read}" && role_gone=1 && break
      sleep 5
    done
    if [ "${role_gone}" -ne 1 ]; then
      echo "FAIL: IAM role ${ROLE_NAME} (AdministratorAccess, trusts this account) was not deleted" >&2
      rc=1
    fi
  fi
  [ -n "${LOG_DIR}" ] && rm -rf "${LOG_DIR}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

fail() { # usage: fail <message> [log]
  echo "FAIL: $1" >&2
  [ -z "${2:-}" ] || cat "$2" >&2
  exit 1
}

[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline
LOG_DIR="$(mktemp -d)"
for stack in "${KNOWN}" "${UNKNOWN}" "${ROLE_STACK}"; do
  assert_gone "a state record of ${stack} exists: a prior run's leftover or a live peer" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${stack}/${REGION}/state.json"
done
assert_slow_names_free() {
  assert_gone "DB instance ${DB_NAME} exists: a prior run's leftover or a live peer" \
    aws rds describe-db-instances --db-instance-identifier "${DB_NAME}" --region "${REGION}"
  assert_gone "serverless cache ${CACHE_NAME} exists: a prior run's leftover or a live peer" \
    aws elasticache describe-serverless-caches --serverless-cache-name "${CACHE_NAME}" --region "${REGION}"
}
assert_slow_names_free
assert_gone "role ${ROLE_NAME} exists: a prior run's leftover or a live peer" \
  aws iam get-role --role-name "${ROLE_NAME}"

echo "==> Role for the short session"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
export CDK_DEFAULT_ACCOUNT="${ACCOUNT_ID}" CDK_DEFAULT_REGION="${REGION}"
TRUST="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"AWS\":\"arn:aws:iam::${ACCOUNT_ID}:root\"},\"Action\":\"sts:AssumeRole\"}]}"
ROLE_ARN="$(aws iam create-role --role-name "${ROLE_NAME}" --assume-role-policy-document "${TRUST}" \
  --description "cdkd integ deploy-credential-expiry; deleted by the fixture" --query 'Role.Arn' --output text)"
ROLE_CREATED=1
aws iam attach-role-policy --role-name "${ROLE_NAME}" --policy-arn "arn:aws:iam::aws:policy/AdministratorAccess"

if [ "${ROLE_HOUR:-}" = "1" ]; then
  echo "==> Arm role: a deploy of more than an hour under --role-arn"
  sleep 20 # IAM propagation
  ROLE_LOG="${LOG_DIR}/role.log"
  ROLE_START="$(date +%s)"
  DEPLOYED="${ROLE_STACK}"
  cdkd deploy "${ROLE_STACK}" --role-arn "${ROLE_ARN}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes --verbose >"${ROLE_LOG}" 2>&1 || fail "role: the deploy failed" "${ROLE_LOG}"
  ROLE_TOOK=$(($(date +%s) - ROLE_START))
  [ "${ROLE_TOOK}" -gt 3660 ] || fail "role: the deploy took ${ROLE_TOOK} s, so it did not outlast its session"
  grep -q "Renewed the session of role" "${ROLE_LOG}" || fail "role: the session was not renewed" "${ROLE_LOG}"
  cdkd destroy "${ROLE_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
  DEPLOYED=""
  echo "    OK: role: the deploy ran ${ROLE_TOOK} s and renewed its session"
fi

echo "==> Base deploy of both stacks"
DEPLOYED="${KNOWN} ${UNKNOWN}"
cdkd deploy "${KNOWN}" "${UNKNOWN}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
vpc_of() { # usage: vpc_of <stack>
  aws s3 cp "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/state.json" - --region "${REGION}" | jq -r '.outputs.VpcId'
}
KNOWN_VPC="$(vpc_of "${KNOWN}")"
UNKNOWN_VPC="$(vpc_of "${UNKNOWN}")"
STACK_VPCS="${KNOWN_VPC} ${UNKNOWN_VPC}"

echo "==> A session of 15 minutes"
SESSION="$(aws sts assume-role --role-arn "${ROLE_ARN}" --role-session-name cdkd-integ-9977 \
  --duration-seconds 900 --query Credentials --output json)"
EXPIRES_ISO="$(jq -r '.Expiration' <<<"${SESSION}")"
EXPIRES="$(node -e 'console.log(Math.floor(Date.parse(process.argv[1]) / 1000))' "${EXPIRES_ISO}")"

# In a subshell: the session must not reach this script's own AWS calls.
deploy_under_session() { # usage: deploy_under_session <stack> <log> [extra env]
  (
    unset AWS_PROFILE
    export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null FIXTURE_SLOW=true
    AWS_ACCESS_KEY_ID="$(jq -r '.AccessKeyId' <<<"${SESSION}")"
    AWS_SECRET_ACCESS_KEY="$(jq -r '.SecretAccessKey' <<<"${SESSION}")"
    AWS_SESSION_TOKEN="$(jq -r '.SessionToken' <<<"${SESSION}")"
    export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
    [ -z "${3:-}" ] || export "${3?}"
    exec node "${LOCAL_DIST}" deploy "$1" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose
  ) >"$2" 2>&1
}

# A NAT gateway becomes available in about 100 s.
WAIT=$((EXPIRES - 75 - $(date +%s)))
[ "${WAIT}" -gt 0 ] || fail "the session has too little time left"
echo "==> Waiting ${WAIT} s, so that the session expires during the creates"
sleep "${WAIT}"
KNOWN_LOG="${LOG_DIR}/known.log"
UNKNOWN_LOG="${LOG_DIR}/unknown.log"
# Again after the wait: the cleanup deletes both names once the deploys start.
assert_slow_names_free
SLOW_STARTED=1
deploy_under_session "${KNOWN}" "${KNOWN_LOG}" "AWS_CREDENTIAL_EXPIRATION=${EXPIRES_ISO}" &
KNOWN_PID=$!
deploy_under_session "${UNKNOWN}" "${UNKNOWN_LOG}" &
UNKNOWN_PID=$!
PIDS=("${KNOWN_PID}" "${UNKNOWN_PID}")
KNOWN_RC=0
wait "${KNOWN_PID}" || KNOWN_RC=$?
UNKNOWN_RC=0
wait "${UNKNOWN_PID}" || UNKNOWN_RC=$?
PIDS=()
OVER=$(($(date +%s) - EXPIRES))
[ "${KNOWN_RC}" -ne 0 ] || fail "known: the deploy succeeded, so nothing was in progress at the expiry" "${KNOWN_LOG}"
[ "${UNKNOWN_RC}" -ne 0 ] || fail "unknown: the deploy succeeded, so nothing was in progress at the expiry" "${UNKNOWN_LOG}"
[ "${OVER}" -lt 180 ] || fail "the deploys went on for ${OVER} s after the expiry" "${KNOWN_LOG}"
echo "    OK: both deploys ended ${OVER} s after the expiry"
for log in "${KNOWN_LOG}" "${UNKNOWN_LOG}"; do
  grep -q "The AWS credentials expired during this deploy" "${log}" || fail "the deploy does not say why it ended" "${log}"
done

echo "==> Arm known: the journal holds the creates"
JOURNAL="$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${KNOWN}/${REGION}/rollback-journal.json" - --region "${REGION}")" \
  || fail "known: no rollback journal" "${KNOWN_LOG}"
jq '[.segments[-1].failedOperations[] | {logicalId, physicalId, pending: (.pendingCloudControlRequest != null)}]' <<<"${JOURNAL}"
jq -e '[.segments[-1].failedOperations[]] as $ops
  | ([$ops[] | select(.logicalId == "Nat" and .physicalIdRecoveredFromError)] | length) == 1
    and ([$ops[] | select(.logicalId == "Db" and .createdResourceIdentity != null)] | length) == 1
    and ([$ops[] | select(.logicalId == "Cache" and .pendingCloudControlRequest != null)] | length) == 1' \
  <<<"${JOURNAL}" >/dev/null || fail "known: the journal lacks a create that was in progress" "${KNOWN_LOG}"
if grep -q "cdkd import" "${KNOWN_LOG}"; then fail "known: it asks for an import the next deploy does not need" "${KNOWN_LOG}"; fi

echo "==> Arm known: the same deploy again"
cdkd force-unlock "${KNOWN}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --yes
AGAIN_LOG="${LOG_DIR}/again.log"
cache_created() {
  aws elasticache describe-serverless-caches --serverless-cache-name "${CACHE_NAME}" --region "${REGION}" \
    --query 'ServerlessCaches[0].CreateTime' --output text
}
CACHE_CREATED="$(cache_created)"
# A takeover trusts a finished request's EventTime as the time it ended, so it must not move.
CACHE_TOKEN="$(jq -r '.segments[-1].failedOperations[] | select(.logicalId == "Cache") | .pendingCloudControlRequest.requestToken' <<<"${JOURNAL}")"
aws cloudcontrol wait resource-request-success --request-token "${CACHE_TOKEN}" --region "${REGION}"
cache_ended() {
  aws cloudcontrol get-resource-request-status --request-token "${CACHE_TOKEN}" --region "${REGION}" \
    --query 'ProgressEvent.EventTime' --output text
}
CACHE_ENDED="$(cache_ended)"
[[ "${CACHE_ENDED}" == 20* ]] || fail "the finished request shows no EventTime: ${CACHE_ENDED}"
sleep 5
[ "$(cache_ended)" = "${CACHE_ENDED}" ] || fail "a finished request's EventTime moves, so it is not the time the request ended"
FIXTURE_SLOW=true cdkd deploy "${KNOWN}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${AGAIN_LOG}" 2>&1 || fail "known: the second deploy failed" "${AGAIN_LOG}"
cat "${AGAIN_LOG}"
assert_one_nat() { # usage: assert_one_nat <stack> <vpc>
  local live recorded
  live="$(live_nats "$2")"
  recorded="$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/state.json" - --region "${REGION}" | jq -r '.resources.Nat.physicalId')"
  [ "${live}" = "${recorded}" ] || fail "$1: AWS runs NAT gateways '${live}', the state records '${recorded}'"
  echo "    OK: $1: one NAT gateway, the recorded one"
}
assert_one_nat "${KNOWN}" "${KNOWN_VPC}"
[ "$(cache_created)" = "${CACHE_CREATED}" ] || fail "known: the cache the first deploy made was created again" "${AGAIN_LOG}"
echo "    OK: the cache is the one the first deploy made"
assert_gone "known: the rollback journal is still there after the deploy succeeded" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${KNOWN}/${REGION}/rollback-journal.json"

echo "==> Arm unknown: the printed import, then the same deploy again"
NAT_ID="$(live_nats "${UNKNOWN_VPC}")"
IMPORT="$(grep -oE "cdkd import ${UNKNOWN} .*" "${UNKNOWN_LOG}" | head -n 1)" || fail "unknown: no import command" "${UNKNOWN_LOG}"
grep -q "Nat=${NAT_ID}" <<<"${IMPORT}" || fail "unknown: '${IMPORT}' does not name ${NAT_ID}"
cdkd force-unlock "${UNKNOWN}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --yes
FIXTURE_SLOW=true cdkd import "${UNKNOWN}" --resource "Nat=${NAT_ID}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
FIXTURE_SLOW=true cdkd deploy "${UNKNOWN}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_one_nat "${UNKNOWN}" "${UNKNOWN_VPC}"
[ "$(live_nats "${UNKNOWN_VPC}")" = "${NAT_ID}" ] || fail "unknown: the imported NAT gateway was replaced"

echo "==> Destroy"
FIXTURE_SLOW=true cdkd destroy "${KNOWN}" "${UNKNOWN}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for stack in "${KNOWN}" "${UNKNOWN}"; do
  assert_gone "${stack}: state.json still present after destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${stack}/${REGION}/state.json"
done
for vpc in ${STACK_VPCS}; do
  assert_gone "VPC ${vpc} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${vpc}" --region "${REGION}"
done
assert_gone "DB instance ${DB_NAME} still exists after destroy" \
  aws rds describe-db-instances --db-instance-identifier "${DB_NAME}" --region "${REGION}"
assert_gone "serverless cache ${CACHE_NAME} still exists after destroy" \
  aws elasticache describe-serverless-caches --serverless-cache-name "${CACHE_NAME}" --region "${REGION}"
STACK_VPCS=""
DEPLOYED=""

echo ""
[ "${ROLE_HOUR:-}" = "1" ] || echo "[verify] SKIPPED: the --role-arn renewal arm (set ROLE_HOUR=1 to run it)"
echo "[verify] PASS"
