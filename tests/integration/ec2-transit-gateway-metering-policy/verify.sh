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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdTgwMeteringPolicyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TYPE="AWS::EC2::TransitGatewayMeteringPolicy"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

delete_leftovers() { (
  set +eu
  for suffix in a b; do
    for gw in $(aws ec2 describe-transit-gateways --region "${REGION}" \
      --filters "Name=state,Values=pending,available" \
      --query "TransitGateways[?Description=='${STACK}-${suffix}'].TransitGatewayId" --output text 2>/dev/null); do
      for mp in $(aws ec2 describe-transit-gateway-metering-policies --region "${REGION}" \
        --filters "Name=transit-gateway-id,Values=${gw}" \
        --query 'TransitGatewayMeteringPolicies[].TransitGatewayMeteringPolicyId' --output text 2>/dev/null); do
        aws ec2 delete-transit-gateway-metering-policy --region "${REGION}" \
          --transit-gateway-metering-policy-id "${mp}" >/dev/null 2>&1
      done
      for att in $(aws ec2 describe-transit-gateway-vpc-attachments --region "${REGION}" \
        --filters "Name=transit-gateway-id,Values=${gw}" "Name=state,Values=available,pending" \
        --query 'TransitGatewayVpcAttachments[].TransitGatewayAttachmentId' --output text 2>/dev/null); do
        aws ec2 delete-transit-gateway-vpc-attachment --region "${REGION}" \
          --transit-gateway-attachment-id "${att}" >/dev/null 2>&1
      done
      for _ in $(seq 1 30); do
        aws ec2 delete-transit-gateway --region "${REGION}" --transit-gateway-id "${gw}" >/dev/null 2>&1 && break
        sleep 10
      done
    done
  done
  for vpc in $(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${STACK}-vpc" \
    --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
    for subnet in $(aws ec2 describe-subnets --region "${REGION}" --filters "Name=vpc-id,Values=${vpc}" \
      --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
      aws ec2 delete-subnet --region "${REGION}" --subnet-id "${subnet}" >/dev/null 2>&1
    done
    aws ec2 delete-vpc --region "${REGION}" --vpc-id "${vpc}" >/dev/null 2>&1
  done
) }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  delete_leftovers
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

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

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Pre-run cleanup"
cleanup

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
deploy_phase() { # usage: deploy_phase <initial|update|removal|replace>
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
policy() { # usage: policy <policy id> <JMESPath under the policy>
  aws ec2 describe-transit-gateway-metering-policies --region "${REGION}" \
    --transit-gateway-metering-policy-ids "$1" \
    --query "TransitGatewayMeteringPolicies[0].$2" --output text
}
user_tags() { # sorted Key=Value list of the policy's own tags, `none` when there is none
  aws ec2 describe-transit-gateway-metering-policies --region "${REGION}" \
    --transit-gateway-metering-policy-ids "$1" --output json |
    jq -r '[.TransitGatewayMeteringPolicies[0].Tags[]? | select(.Key | startswith("aws:") | not) | "\(.Key)=\(.Value)"] | sort | if length == 0 then "none" else join(",") end'
}
entry_payer() { # MeteredAccount of rule 10 on the policy
  aws ec2 get-transit-gateway-metering-policy-entries --region "${REGION}" \
    --transit-gateway-metering-policy-id "$1" \
    --query "TransitGatewayMeteringPolicyEntries[?PolicyRuleNumber=='10'].MeteredAccount | [0]" --output text
}
record() { # usage: record <jq path under the Policy record>
  state_json | jq -r ".resources.Policy.$1 // \"\""
}
output() { state_json | jq -r --arg key "$1" '.outputs[$key] // ""'; }
expect() { # usage: expect <what> <actual> <expected>
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
}
deleted_or_gone() {
  local desc="$1" query="$2" out state i
  shift 2
  [ "${1:-}" = "aws" ] || { echo "FAIL: deleted_or_gone: probe must start with aws (got: ${1:-<empty>})" >&2; exit 1; }
  for i in $(seq 1 60); do
    if out="$("$@" --query "${query}" --output text 2>&1)"; then
      state="${out}"
      case "${state}" in
        deleted | None) echo "    ${desc}: state=${state} (gone)"; return 0 ;;
      esac
      echo "    ${desc}: state=${state}, waiting (${i}/60)"
    else
      if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
        echo "FAIL: gone-probe undetermined ($*): ${out}" >&2
        exit 1
      fi
      echo "    ${desc}: NotFound (gone)"
      return 0
    fi
    sleep 5
  done
  echo "FAIL: ${desc} still exists after destroy (last state: ${state})" >&2
  exit 1
}
expect_drift_rc() { # usage: expect_drift_rc <rc> <when>
  local rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || rc=$?
  [ "${rc}" = "$1" ] || { echo "FAIL: cdkd drift exited ${rc} $2, expected $1" >&2; exit 1; }
}

echo "==> Phase 1: deploy"
deploy_phase initial

ID="$(record physicalId)"
case "${ID}" in tgw-mp-*) ;; *) echo "FAIL: recorded policy id is '${ID}'" >&2; exit 1 ;; esac
GATEWAY_A="$(output GatewayIdA)"
GATEWAY_B="$(output GatewayIdB)"
ATTACHMENT_ONE="$(output AttachmentIdOne)"
ATTACHMENT_TWO="$(output AttachmentIdTwo)"
expect "the record's type" "$(record resourceType)" "${TYPE}"
expect "the record's layer" "$(record provisionedBy)" sdk
expect "the live gateway" "$(policy "${ID}" TransitGatewayId)" "${GATEWAY_A}"
expect "the live middlebox list" "$(policy "${ID}" 'MiddleboxAttachmentIds')" "${ATTACHMENT_ONE}"
expect "the live tags" "$(user_tags "${ID}")" "dropped=yes,stage=initial"
expect "the entry's payer" "$(entry_payer "${ID}")" transit-gateway-owner
expect "output PolicyId" "$(output PolicyId)" "${ID}"
expect "output PolicyState" "$(output PolicyState)" available
EFFECTIVE="$(output PolicyEffectiveAt)"
[[ "${EFFECTIVE}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] ||
  { echo "FAIL: output PolicyEffectiveAt is '${EFFECTIVE}', not CloudFormation's timestamp form" >&2; exit 1; }
expect_drift_rc 0 "right after the deploy"

echo "==> Phase 1b: seed the policy record to provisionedBy=cc-api (what an import through Cloud Control records)"
CC_ID="$(aws cloudcontrol get-resource --type-name "${TYPE}" --identifier "${ID}" --region "${REGION}" \
  --query ResourceDescription.Properties --output text | jq -r '.TransitGatewayMeteringPolicyId')"
expect "the id Cloud Control reads" "${CC_ID}" "${ID}"
SEEDED="$(state_json | jq '.resources.Policy.provisionedBy = "cc-api"')"
[ -n "${SEEDED}" ] || { echo "FAIL: the seeded state is empty -- not uploading it" >&2; exit 1; }
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
expect "the seeded layer" "$(record provisionedBy)" cc-api

echo "==> Phase 2: update (swap the middlebox attachment; change, add and drop a tag)"
deploy_phase update
expect "the policy id after the update" "$(record physicalId)" "${ID}"
expect "the layer after the update" "$(record provisionedBy)" sdk
expect "the live middlebox list" "$(policy "${ID}" 'MiddleboxAttachmentIds')" "${ATTACHMENT_TWO}"
expect "the live tags" "$(user_tags "${ID}")" "added=yes,stage=updated"
LIVE_EFFECTIVE="$(policy "${ID}" UpdateEffectiveAt)"
expect "output PolicyEffectiveAt after the update" "$(output PolicyEffectiveAt | cut -c1-19)" "$(cut -c1-19 <<<"${LIVE_EFFECTIVE}")"

echo "==> Phase 2b: a middlebox attachment removed out of band is drift, and --revert puts it back"
aws ec2 modify-transit-gateway-metering-policy --region "${REGION}" \
  --transit-gateway-metering-policy-id "${ID}" \
  --remove-middlebox-attachment-ids "${ATTACHMENT_TWO}" >/dev/null
expect "the emptied middlebox list" "$(policy "${ID}" 'length(MiddleboxAttachmentIds)')" 0
expect_drift_rc 1 "after the out-of-band removal"
CDKD_TEST_PHASE=update node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect "the reverted middlebox list" "$(policy "${ID}" 'MiddleboxAttachmentIds')" "${ATTACHMENT_TWO}"

echo "==> Phase 3: remove MiddleboxAttachmentIds and Tags"
deploy_phase removal
expect "the policy id after the removal" "$(record physicalId)" "${ID}"
expect "the middlebox count after the removal" "$(policy "${ID}" 'length(MiddleboxAttachmentIds)')" 0
expect "the tags after the removal" "$(user_tags "${ID}")" none
expect "output PolicyState" "$(output PolicyState)" available
expect_drift_rc 0 "after the removal"

echo "==> Phase 3b: an attachment and a tag added out of band are drift, and --revert clears both"
aws ec2 modify-transit-gateway-metering-policy --region "${REGION}" \
  --transit-gateway-metering-policy-id "${ID}" \
  --add-middlebox-attachment-ids "${ATTACHMENT_ONE}" >/dev/null
aws ec2 create-tags --region "${REGION}" --resources "${ID}" --tags Key=manual,Value=yes
expect "the tags set out of band" "$(user_tags "${ID}")" manual=yes
expect "the middlebox list set out of band" "$(policy "${ID}" 'MiddleboxAttachmentIds')" "${ATTACHMENT_ONE}"
expect_drift_rc 1 "after the out-of-band additions"
CDKD_TEST_PHASE=removal node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect "the middlebox count after the revert" "$(policy "${ID}" 'length(MiddleboxAttachmentIds)')" 0
expect "the tags after the revert" "$(user_tags "${ID}")" none

echo "==> Phase 4: move the policy to the second gateway (a replacement, its entry included)"
deploy_phase replace
NEW_ID="$(record physicalId)"
[ "${NEW_ID}" != "${ID}" ] || { echo "FAIL: the policy was not replaced" >&2; exit 1; }
expect "the new policy's gateway" "$(policy "${NEW_ID}" TransitGatewayId)" "${GATEWAY_B}"
expect "the new entry's payer" "$(entry_payer "${NEW_ID}")" transit-gateway-owner
deleted_or_gone "the replaced policy ${ID}" 'TransitGatewayMeteringPolicies[0].State' \
  aws ec2 describe-transit-gateway-metering-policies --region "${REGION}" --transit-gateway-metering-policy-ids "${ID}"

echo "==> Phase 5: destroy"
CDKD_TEST_PHASE=replace node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
deleted_or_gone "policy ${NEW_ID} after destroy" 'TransitGatewayMeteringPolicies[0].State' \
  aws ec2 describe-transit-gateway-metering-policies --region "${REGION}" --transit-gateway-metering-policy-ids "${NEW_ID}"
for GATEWAY in "${GATEWAY_A}" "${GATEWAY_B}"; do
  deleted_or_gone "transit gateway ${GATEWAY}" 'TransitGateways[0].State' \
    aws ec2 describe-transit-gateways --transit-gateway-ids "${GATEWAY}" --region "${REGION}"
done
VPCS_LEFT="$(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${STACK}-vpc" \
  --query 'length(Vpcs)' --output text)"
expect "the count of VPCs left after destroy" "${VPCS_LEFT}" 0
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — metering policy created, updated, cleared, replaced and destroyed through the SDK provider"
