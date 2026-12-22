#!/usr/bin/env bash
# No UPDATE phase: the no-op rotation never completes, so AWS rejects RotationRules updates ("A
# previous rotation isn't complete").

set -euo pipefail

# The aws-first guard stops a shell "command not found" from matching the not-found signature and
# passing silently.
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
. ../state-physical-id.sh

STACK="CdkdSecretsRotationScheduleExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SECRET_NAME="${STACK}-secret"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

sweep_log_groups() {
  for lg in $(aws logs describe-log-groups --region "${REGION}" \
    --log-group-name-prefix "/aws/lambda/${STACK}" \
    --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  sweep_log_groups
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy secret + rotation schedule"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

ROTATION_ENABLED="$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}" \
  --query 'RotationEnabled' --output text)"
if [ "${ROTATION_ENABLED}" != "True" ]; then
  echo "FAIL: expected RotationEnabled=True, got '${ROTATION_ENABLED}'" >&2
  exit 1
fi

ROTATION_FN_NAME="$(state_physical_id "${STACK}" "${STATE_BUCKET}" "AWS::Lambda::Function" "RotationFn")" \
  || { echo "FAIL: could not read RotationFn physical id from state" >&2; exit 1; }

LAMBDA_ARN="$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}" \
  --query 'RotationLambdaARN' --output text)"
case "${LAMBDA_ARN}" in
  *":function:${ROTATION_FN_NAME}") ;;
  *) echo "FAIL: RotationLambdaARN does not point at the stack rotation fn ${ROTATION_FN_NAME}: '${LAMBDA_ARN}'" >&2; exit 1 ;;
esac

ROTATION_DAYS="$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}" \
  --query 'RotationRules.AutomaticallyAfterDays' --output text)"
if [ "${ROTATION_DAYS}" != "30" ]; then
  echo "FAIL: expected rotation interval 30 days, got '${ROTATION_DAYS}'" >&2
  exit 1
fi
echo "    rotation enabled, lambda=${LAMBDA_ARN}, interval=30 days"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
  DELETED_DATE="GONE"
elif ! DELETED_DATE="$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}" \
    --query 'DeletedDate' --output text 2>&1)"; then
  # TOCTOU: the secret can vanish between gone_probe and this requery.
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${DELETED_DATE}" \
    && DELETED_DATE="GONE" \
    || { echo "FAIL: describe-secret requery undetermined: ${DELETED_DATE}" >&2; exit 1; }
fi
if [ "${DELETED_DATE}" = "None" ]; then
  echo "FAIL: secret ${SECRET_NAME} still live (not deleted/scheduled) after destroy" >&2
  exit 1
fi
echo "    secret deleted (state: ${DELETED_DATE})"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

sweep_log_groups
echo "    rotation lambda log group swept"

echo "[verify] PASS — Secrets Manager RotationSchedule CC-API create + destroy passed"
