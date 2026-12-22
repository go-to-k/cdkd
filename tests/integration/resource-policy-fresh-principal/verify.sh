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
cd "$(dirname "$0")"

STACK="CdkdResourcePolicyFreshPrincipal"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

# The role must be created by this deploy: a leftover, already-propagated role would make the run
# pass vacuously.
echo "==> Deploy (fresh stack: the role and every policy in one deploy)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
phys() {
  local ids
  ids="$(jq -r --arg t "$1" '[.resources[] | select(.resourceType == $t) | .physicalId]' <<<"${STATE}")" || return 1
  [ "$(jq 'length' <<<"${ids}")" = "1" ] || { echo "FAIL: expected one $1 record, got ${ids}" >&2; return 1; }
  jq -r '.[0]' <<<"${ids}"
}
ROLE_NAME="$(phys AWS::IAM::Role)"
SECRET_ARN="$(phys AWS::SecretsManager::Secret)"
REPO_NAME="$(phys AWS::ECR::Repository)"
VAULT_NAME="$(phys AWS::Backup::BackupVault)"
FS_ID="$(phys AWS::EFS::FileSystem)"
BUS_NAME="$(phys AWS::Events::EventBus)"
ROLE_ARN="$(aws iam get-role --role-name "${ROLE_NAME}" --query Role.Arn --output text)"

assert_names_role() { # usage: assert_names_role <label> <policy JSON>
  local principals
  principals="$(jq -c '[.Statement[].Principal.AWS] | flatten' <<<"$2")" || { echo "FAIL: $1 policy unreadable: $2" >&2; exit 1; }
  if ! jq -e --arg r "${ROLE_ARN}" 'index($r) != null' <<<"${principals}" >/dev/null; then
    echo "FAIL: $1 policy does not name ${ROLE_ARN}: ${principals}" >&2
    exit 1
  fi
  echo "    OK: $1 policy names the role"
}
assert_names_role "Secrets Manager" \
  "$(aws secretsmanager get-resource-policy --secret-id "${SECRET_ARN}" --region "${REGION}" --query ResourcePolicy --output text)"
assert_names_role "ECR" \
  "$(aws ecr get-repository-policy --repository-name "${REPO_NAME}" --region "${REGION}" --query policyText --output text)"
assert_names_role "Backup" \
  "$(aws backup get-backup-vault-access-policy --backup-vault-name "${VAULT_NAME}" --region "${REGION}" --query Policy --output text)"
assert_names_role "EFS" \
  "$(aws efs describe-file-system-policy --file-system-id "${FS_ID}" --region "${REGION}" --query Policy --output text)"
assert_names_role "EventBridge" \
  "$(aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}" --query Policy --output text)"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "role ${ROLE_NAME} remains" aws iam get-role --role-name "${ROLE_NAME}"
assert_gone "repository ${REPO_NAME} remains" aws ecr describe-repositories --repository-names "${REPO_NAME}" --region "${REGION}"
# DescribeBackupVault answers AccessDenied for a deleted vault, so look for it in the list.
VAULT_LEFT="$(aws backup list-backup-vaults --region "${REGION}" \
  --query "BackupVaultList[?BackupVaultName=='${VAULT_NAME}'].BackupVaultName" --output text)"
[ -z "${VAULT_LEFT}" ] || { echo "FAIL: vault ${VAULT_NAME} remains" >&2; exit 1; }
assert_gone "event bus ${BUS_NAME} remains" aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"
# A deleted secret reads as scheduled for deletion, then not found. Use ONE read: the state can
# change between two.
if SECRET_OUT="$(aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" --region "${REGION}" \
  --query DeletedDate --output text 2>&1)"; then
  [ "${SECRET_OUT}" != "None" ] || { echo "FAIL: secret ${SECRET_ARN} remains" >&2; exit 1; }
elif ! grep -qiE "ResourceNotFoundException" <<<"${SECRET_OUT}"; then
  echo "FAIL: secret gone-probe undetermined: ${SECRET_OUT}" >&2
  exit 1
fi
GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws efs describe-file-systems --file-system-id "${FS_ID}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -n "${GONE}" ] || { echo "FAIL: file system ${FS_ID} remains" >&2; exit 1; }
echo "    OK: every resource gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> resource-policy-fresh-principal test passed"
