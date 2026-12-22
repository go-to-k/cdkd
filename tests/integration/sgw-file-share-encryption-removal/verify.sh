#!/usr/bin/env bash
set -euo pipefail

# gone_probe must hard-fail on errors other than not-found; its `aws` guard stops "command not
# found" from reading as gone.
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
# Mask account IDs (in ARNs and the bucket name) in all output; perl unbuffered because sed
# block-buffers on a pipe.
exec > >(perl -pe 'BEGIN { $| = 1 } s/\b\d{12}\b/<ACCOUNT_ID>/g')
exec 2> >(perl -pe 'BEGIN { $| = 1 } s/\b\d{12}\b/<ACCOUNT_ID>/g' >&2)

REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
export CDKD_INTEG_RUN_ID="$(openssl rand -hex 8)"
STACK="CdkdSgwEncryptionRemoval-${CDKD_INTEG_RUN_ID}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
echo "==> Run ${STACK}"

. ../cr-log-groups.sh
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
gateway_arn() { # fails when the listing itself fails
  local listing
  listing="$(aws storagegateway list-gateways --region "${REGION}" --output json)" || return 1
  jq -r --arg n "${STACK}" '[.Gateways[] | select(.GatewayName == $n) | .GatewayARN] | first // empty' <<<"${listing}"
}
# A gateway name alone can match another gateway, so check the run tag. Fails when tags cannot be
# read.
run_tagged() {
  local tags
  tags="$(aws storagegateway list-tags-for-resource --resource-arn "$1" --region "${REGION}" --output json)" || return 2
  jq -e --arg v "${STACK}" 'any(.Tags[]?; .Key == "cdkd-integ-run" and .Value == $v)' <<<"${tags}" >/dev/null
}
DESTROYED=0
# Deadline for a possibly running Activation create: 30 min from deploy start (VPC, appliance,
# 15-min ActivationFn). 0 before it.
SWEEP_UNTIL=0
cleanup() {
  # Clear traps first: an INT/TERM trap's `exit` would fire the EXIT trap again.
  trap - EXIT INT TERM
  set +eu
  local activated=0
  [ "${DESTROYED}" = 1 ] && activated=1
  state 2>/dev/null | jq -e '.resources.Activation.physicalId // "" | startswith("arn:")' >/dev/null 2>&1 &&
    activated=1
  if [ "${DESTROYED}" != 1 ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}"
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" --region "${REGION}"
  fi
  # No stack resource names the activated gateway. Delete only one with this run's tag; stop once
  # deleted, or when none is listed and no Activation can still run.
  local tries=0 tagged
  while :; do
    tries=$((tries + 1))
    if gw="$(gateway_arn)"; then
      if [ -n "${gw}" ]; then
        run_tagged "${gw}"
        tagged=$?
        if [ "${tagged}" = 0 ]; then
          aws storagegateway delete-gateway --gateway-arn "${gw}" --region "${REGION}" >/dev/null && break
        else
          echo "WARN: gateway ${gw} is named ${STACK} but $([ "${tagged}" = 1 ] && echo 'lacks this run tag' || echo 'its tags cannot be read'): not deleted; it may not be this run's, so confirm who owns it before deleting it" >&2
          break
        fi
      elif [ "${activated}" = 1 ] || [ "$(date +%s)" -ge "${SWEEP_UNTIL}" ]; then
        break
      fi
    else
      echo "WARN: cannot list gateways to sweep ${STACK}" >&2
    fi
    if [ "${tries}" -ge 6 ] && [ "$(date +%s)" -ge "${SWEEP_UNTIL}" ]; then
      echo "WARN: gave up sweeping gateways for ${STACK}" >&2
      break
    fi
    sleep 20
  done
  # Noncurrent only: a later `cdkd state destroy` may need the current state.json after a failed
  # run.
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${PREFIX}" noncurrent || true
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
share_arn() { # logical id -> FileShareARN, asserting the Cloud Control route
  state | jq -er --arg id "$1" '.resources[$id] | select(.provisionedBy == "cc-api") | .physicalId' ||
    fail "$1 is not on Cloud Control"
}
encryption() { # logical id -> [EncryptionType, KMSEncrypted, KMSKey present]
  local arn
  arn="$(share_arn "$1")"
  case "$1" in
    Nfs) aws storagegateway describe-nfs-file-shares --file-share-arn-list "${arn}" --region "${REGION}" \
      --output json | jq -ce '.NFSFileShareInfoList[0] | [.EncryptionType, .KMSEncrypted, (.KMSKey != null)]' ;;
    Smb) aws storagegateway describe-smb-file-shares --file-share-arn-list "${arn}" --region "${REGION}" \
      --output json | jq -ce '.SMBFileShareInfoList[0] | [.EncryptionType, .KMSEncrypted, (.KMSKey != null)]' ;;
  esac
}
assert_encryption() { # expected-json
  local id live
  for id in Nfs Smb; do
    live="$(encryption "${id}")"
    jq -e --argjson want "$1" '. == $want' <<<"${live}" >/dev/null || fail "${id}: expected $1, got ${live}"
  done
}

echo "==> Deploy the gateway and two SSE-KMS file shares"
unset CDKD_TEST_PHASE
SWEEP_UNTIL=$(($(date +%s) + 1800))
deploy
GATEWAY="$(gateway_arn)" || fail "cannot list gateways"
[ -n "${GATEWAY}" ] || fail "no activated gateway named ${STACK}"
assert_encryption '["SseKms",true,true]'

echo "==> #8801: removing EncryptionType beside KMSKey is refused"
if out="$(CDKD_TEST_PHASE=encryption-type deploy 2>&1)"; then
  fail "the EncryptionType removal was not refused: ${out}"
fi
for id in Nfs Smb; do
  grep -qF "${id} (AWS::StorageGateway::" <<<"${out}" || fail "the refusal does not name ${id}: ${out}"
done
grep -qF 'EncryptionType is removed from the template, but Storage Gateway keeps SSE-KMS while KMSKey is declared' <<<"${out}" ||
  fail "the refusal does not name its cause: ${out}"
grep -qF 'No resource was changed' <<<"${out}" || fail "the refusal changed resources: ${out}"
assert_encryption '["SseKms",true,true]'

echo "==> Removing only KMSEncrypted keeps it, as under CloudFormation"
CDKD_TEST_PHASE=kms-encrypted deploy
assert_encryption '["SseKms",true,true]'
state | jq -e '[.resources.Nfs, .resources.Smb] | all(.properties | has("KMSEncrypted") | not)' >/dev/null ||
  fail "the record still declares KMSEncrypted"

echo "==> #8801: removing EncryptionType and KMSKey resets the shares to SSE-S3"
CDKD_TEST_PHASE=removed deploy
assert_encryption '["SseS3",false,false]'
state | jq -e '[.resources.Nfs, .resources.Smb] | all(.properties |
  (has("EncryptionType") or has("KMSEncrypted") or has("KMSKey")) | not)' >/dev/null ||
  fail "the record still declares a removed encryption key"

echo "==> Turning SSE-KMS back on over the reset read model"
CDKD_TEST_PHASE=reenabled deploy
assert_encryption '["SseKms",true,true]'

echo "==> Turning it on with the deprecated KMSEncrypted over a read model holding SseS3"
CDKD_TEST_PHASE=removed deploy
assert_encryption '["SseS3",false,false]'
CDKD_TEST_PHASE=kms-encrypted-on deploy
assert_encryption '["SseKms",true,true]'

echo "==> Destroy and verify cleanup"
NFS="$(share_arn Nfs)"
SMB="$(share_arn Smb)"
INSTANCE="$(state | jq -er '.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::Instance") | .value.physicalId')"
KEY="$(state | jq -er '.resources | to_entries[] | select(.value.resourceType == "AWS::KMS::Key") | .value.physicalId')"
CDKD_TEST_PHASE=kms-encrypted-on node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
DESTROYED=1
assert_gone "file share ${NFS} still exists" aws storagegateway describe-nfs-file-shares --file-share-arn-list "${NFS}" --region "${REGION}"
assert_gone "file share ${SMB} still exists" aws storagegateway describe-smb-file-shares --file-share-arn-list "${SMB}" --region "${REGION}"
LEFT="$(gateway_arn)" || fail "cannot list gateways"
[ -z "${LEFT}" ] || fail "gateway ${GATEWAY} still exists"
INSTANCE_STATE="$(aws ec2 describe-instances --instance-ids "${INSTANCE}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].State.Name' --output text)"
case "${INSTANCE_STATE}" in shutting-down | terminated) ;; *) fail "instance ${INSTANCE} is ${INSTANCE_STATE}" ;; esac
KEY_STATE="$(aws kms describe-key --key-id "${KEY}" --region "${REGION}" --query KeyMetadata.KeyState --output text)"
[ "${KEY_STATE}" = PendingDeletion ] || fail "KMS key ${KEY} is ${KEY_STATE}"
assert_gone "state file ${STATE_KEY} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"
echo "[verify] PASS — EncryptionType removal beside KMSKey refused, KMSKey removal reset both shares to SSE-S3, SSE-KMS re-enabled by both spellings, clean destroy"
