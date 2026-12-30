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

SOURCE="CdkdContextLookupsSource"
CONSUMER="CdkdContextLookupsConsumer"
REGION="${AWS_REGION:-us-east-1}"
VPC_NAME="cdkd-context-lookups"
ZONE_NAME="cdkd-context-lookups.example.net"
PARAM_PREFIX="/cdkd-test/context-lookups"
CONTEXT_FILE="${PWD}/cdk.context.json"
export AWS_REGION="${REGION}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found — run 'vp run build' first" >&2
  exit 1
fi
command -v jq >/dev/null || { echo "FAIL: jq is required" >&2; exit 1; }

[ -x "${PWD}/node_modules/.bin/cdk" ] || npm install
export PATH="${PWD}/node_modules/.bin:${PATH}"

CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  for stack in "${CONSUMER}" "${SOURCE}"; do
    node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes 2>&1 | tail -3
  done
  rm -f "${CONTEXT_FILE}" "${CONTEXT_FILE}.cdkd"
  # The pre-run cleanup runs in the main shell, so strict mode must be restored.
  set -eu
  return 0
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Pre-run cleanup"
cleanup
# Reset the flag that the pre-run cleanup latched.
CLEANED_UP=0

assert_eq() { # usage: assert_eq <label> <actual> <expected>
  if [ -z "$3" ] || [ "$3" = "None" ] || [ "$2" != "$3" ]; then
    echo "FAIL: $1: got '$2', expected '$3'" >&2
    exit 1
  fi
  echo "    $1: $2"
}
param() { # usage: param <name>
  aws ssm get-parameter --name "${PARAM_PREFIX}/$1" --region "${REGION}" --query Parameter.Value --output text
}
sorted() { tr ',\t' '\n\n' | sort | paste -sd, -; }

echo "==> Phase 1: deploy the resources that are looked up"
node "${LOCAL_DIST}" deploy "${SOURCE}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

echo "==> Phase 2: deploy the stack that looks them up"
export CDKD_LOOKUPS_CONSUMER=true
node "${LOCAL_DIST}" deploy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

VPC_ID="$(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${VPC_NAME}" --query 'Vpcs[0].VpcId' --output text)"
subnets() { # usage: subnets <type> <field>
  aws ec2 describe-subnets --region "${REGION}" \
    --filters "Name=vpc-id,Values=${VPC_ID}" "Name=tag:aws-cdk:subnet-type,Values=$1" \
    --query "Subnets[].$2" --output text
}
assert_eq "isolated subnets" "$(param isolated-subnets | sorted)" "$(subnets Isolated SubnetId | sorted)"
assert_eq "public subnet CIDRs" "$(param public-cidrs | sorted)" "$(subnets Public CidrBlock | sorted)"

LB_ARNS="$(aws elbv2 describe-load-balancers --region "${REGION}" --query "LoadBalancers[?VpcId=='${VPC_ID}'].LoadBalancerArn" --output text)"
for lb in ${LB_ARNS}; do
  service="$(aws elbv2 describe-tags --region "${REGION}" --resource-arns "${lb}" \
    --query "TagDescriptions[0].Tags[?Key=='cdkd-context-lookups-service'].Value | [0]" --output text)"
  ports="$(aws elbv2 describe-listeners --region "${REGION}" --load-balancer-arn "${lb}" --query 'Listeners[].Port' --output text | tr '\t' '\n' | sort -n | paste -sd, -)"
  case "${service}" in
    billing)
      assert_eq "listeners of the billing load balancer" "${ports}" "80,8080,9090"
      BILLING_8080="$(aws elbv2 describe-listeners --region "${REGION}" --load-balancer-arn "${lb}" --query 'Listeners[?Port==`8080`].ListenerArn | [0]' --output text)"
      ;;
    orders) assert_eq "listeners of the orders load balancer" "${ports}" "80,8080" ;;
    *) echo "FAIL: unexpected load balancer ${lb} (service '${service}')" >&2; exit 1 ;;
  esac
done
assert_eq "looked-up listener" "$(param listener-arn)" "${BILLING_8080:-}"

PUBLIC_ZONE="$(aws route53 list-hosted-zones-by-name --dns-name "${ZONE_NAME}" \
  --query "HostedZones[?Name=='${ZONE_NAME}.' && Config.PrivateZone==\`false\`].Id | [0]" --output text)"
assert_eq "record in the public zone" "$(aws route53 list-resource-record-sets --hosted-zone-id "${PUBLIC_ZONE}" \
  --query "ResourceRecordSets[?Type=='TXT'].Name | [0]" --output text)" "lookup.${ZONE_NAME}."

PRIVATE_ZONE="$(aws route53 list-hosted-zones-by-name --dns-name "${ZONE_NAME}" \
  --query "HostedZones[?Name=='${ZONE_NAME}.' && Config.PrivateZone==\`true\`].Id | [0]" --output text)"
case "${PRIVATE_ZONE}" in
  /hostedzone/*) ;;
  *) echo "FAIL: no private zone ${ZONE_NAME} (got '${PRIVATE_ZONE}')" >&2; exit 1 ;;
esac
GROUP_ID="$(aws ec2 describe-security-groups --region "${REGION}" \
  --filters "Name=vpc-id,Values=${VPC_ID}" "Name=group-name,Values=cdkd-context-lookups-sg" --query 'SecurityGroups[0].GroupId' --output text)"
assert_eq "security group" "$(param security-group)" "${GROUP_ID}"
KEY_ID="$(aws kms describe-key --region "${REGION}" --key-id alias/cdkd-context-lookups --query KeyMetadata.KeyId --output text)"
assert_eq "KMS key" "$(param key)" "${KEY_ID}"
assert_eq "missing KMS key" "$(param missing-key)" "dummy"

echo "==> Phase 3: the CDK CLI writes the same cdk.context.json"
mv "${CONTEXT_FILE}" "${CONTEXT_FILE}.cdkd"
cdk synth --quiet "${CONSUMER}"
for provider in vpc-provider load-balancer load-balancer-listener hosted-zone security-group key-provider; do
  if ! jq -e --arg p "${provider}:" 'keys | any(startswith($p))' "${CONTEXT_FILE}" >/dev/null; then
    echo "FAIL: the CDK CLI recorded no ${provider} lookup" >&2
    exit 1
  fi
done
# AWS returns the subnets in no fixed order, so arrays are compared as sets.
ordered() { jq -S 'walk(if type == "array" then sort_by(tojson) else . end)' "$1"; }
if ! diff <(ordered "${CONTEXT_FILE}") <(ordered "${CONTEXT_FILE}.cdkd"); then
  echo "FAIL: cdkd's lookups (>) differ from the CDK CLI's (<)" >&2
  exit 1
fi

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
node "${LOCAL_DIST}" destroy "${SOURCE}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
for lb in ${LB_ARNS}; do
  assert_gone "load balancer ${lb} still exists after destroy" aws elbv2 describe-load-balancers --load-balancer-arns "${lb}" --region "${REGION}"
done
for zone in "${PUBLIC_ZONE}" "${PRIVATE_ZONE}"; do
  assert_gone "hosted zone ${zone} still exists after destroy" aws route53 get-hosted-zone --id "${zone}"
done
KEY_STATE="$(aws kms describe-key --region "${REGION}" --key-id "${KEY_ID}" --query KeyMetadata.KeyState --output text)"
assert_eq "KMS key state after destroy" "${KEY_STATE}" "PendingDeletion"
for name in isolated-subnets public-cidrs listener-arn security-group key missing-key; do
  assert_gone "parameter ${name} still exists after destroy" aws ssm get-parameter --name "${PARAM_PREFIX}/${name}" --region "${REGION}"
done
for stack in "${CONSUMER}" "${SOURCE}"; do
  assert_gone "state of ${stack} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${stack}/${REGION}/state.json"
done

echo "[verify] PASS — VPC, load balancer, listener, hosted zone, security group and KMS key lookups return the resource the app names, cdk.context.json equals the CDK CLI's, and destroy leaves nothing behind (go-to-k/cdkd#9772)"
