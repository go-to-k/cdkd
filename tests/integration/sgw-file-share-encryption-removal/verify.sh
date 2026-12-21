#!/usr/bin/env bash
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
# ARNs and the state bucket's name carry the account ID: mask it in all
# output. (perl unbuffered: sed block-buffers on a pipe.)
exec > >(perl -pe 'BEGIN { $| = 1 } s/\b\d{12}\b/<ACCOUNT_ID>/g')
exec 2> >(perl -pe 'BEGIN { $| = 1 } s/\b\d{12}\b/<ACCOUNT_ID>/g' >&2)

# go-to-k/cdkd#8801: a Storage Gateway file share's EncryptionType removal
# beside a declared KMSKey is refused before any AWS call (CloudFormation
# fails it; Cloud Control kept SSE-KMS and cdkd recorded SSE-S3), and a
# KMSKey removal after KMSEncrypted left the template resets the share to
# SSE-S3, as under CloudFormation (Cloud Control's read model still held
# KMSEncrypted, so AWS refused the update).
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
export CDKD_INTEG_RUN_ID="$(openssl rand -hex 8)"
STACK="CdkdSgwEncryptionRemoval-${CDKD_INTEG_RUN_ID}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
echo "==> Run ${STACK}"

# The handlers' log groups are not stack resources.
. ../cr-log-groups.sh
# Sweep the state prefix's object versions on teardown.
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
# The gateway the Activation custom resource made, by its name (the stack's);
# GatewayRemoval deletes it.
gateway_arn() { # fails when the listing itself fails
  local listing
  listing="$(aws storagegateway list-gateways --region "${REGION}" --output json)" || return 1
  jq -r --arg n "${STACK}" '[.Gateways[] | select(.GatewayName == $n) | .GatewayARN] | first // empty' <<<"${listing}"
}
# Whether a gateway carries this run's tag (cdkd-integ-run=<stack>): a name
# alone can be another gateway's. Fails when the tags cannot be read.
run_tagged() {
  local tags
  tags="$(aws storagegateway list-tags-for-resource --resource-arn "$1" --region "${REGION}" --output json)" || return 2
  jq -e --arg v "${STACK}" 'any(.Tags[]?; .Key == "cdkd-integ-run" and .Value == $v)' <<<"${tags}" >/dev/null
}
DESTROYED=0
# Until when an Activation create may still be running: the first deploy
# reaches Activation after the VPC and the appliance (minutes), then
# ActivationFn runs up to 15 minutes; 30 minutes from the deploy's start
# covers both. 0 before it.
SWEEP_UNTIL=0
cleanup() {
  # Once: an INT/TERM trap's `exit` would fire the EXIT trap again.
  trap - EXIT INT TERM
  set +eu
  # Activation finished when the record holds its gateway ARN; until then it
  # may still be running.
  local activated=0
  [ "${DESTROYED}" = 1 ] && activated=1
  state 2>/dev/null | jq -e '.resources.Activation.physicalId // "" | startswith("arn:")' >/dev/null 2>&1 &&
    activated=1
  # The success path destroys (and sweeps state versions) itself.
  if [ "${DESTROYED}" != 1 ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}"
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" --region "${REGION}"
  fi
  # A torn run can leave the activated gateway, which no stack resource names.
  # Delete only a gateway carrying this run's tag; report any other. Retry a
  # failed listing or delete. Stop once the gateway is deleted, or once a
  # listing shows none and no Activation create can still be running (it
  # finished, or ActivationFn's timeout has passed).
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
  # Safe on a failed run: the CURRENT state.json a later `cdkd state destroy`
  # may need survives.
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
