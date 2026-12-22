#!/usr/bin/env bash
# go-to-k/cdkd#8920: a child resource moved into its parent's property (and back) in one deploy
# keeps the AWS object, also when the deploy fails and rolls the move back.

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
STACK="CdkdInlineParentMoveExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# Must match SWEEP_TAG_KEY in the stack.
SWEEP_TAG_KEY="cdkd-integ-8920"

ec2() { aws ec2 "$@" --region "${REGION}" </dev/null; }
tagged() { # usage: tagged <describe-verb> <query> [extra filter...]
  local verb="$1" query="$2"
  shift 2
  ec2 "${verb}" --filters "Name=tag:${SWEEP_TAG_KEY},Values=${STACK}" "$@" --query "${query}" --output text 2>/dev/null | tr '\t' '\n' | grep -v '^None$'
}
LIVE_STATES="Name=instance-state-name,Values=pending,running,stopping,stopped"

# Runs after `state destroy`, for whatever it could not delete.
sweep() {
  local id vpc
  for id in $(tagged describe-instances 'Reservations[].Instances[].InstanceId' "${LIVE_STATES}"); do
    ec2 terminate-instances --instance-ids "${id}" >/dev/null 2>&1
    ec2 wait instance-terminated --instance-ids "${id}" >/dev/null 2>&1
  done
  for id in $(tagged describe-addresses 'Addresses[].AllocationId'); do
    ec2 release-address --allocation-id "${id}" >/dev/null 2>&1
  done
  for id in $(tagged describe-volumes 'Volumes[].VolumeId'); do
    ec2 delete-volume --volume-id "${id}" >/dev/null 2>&1
  done
  for id in $(tagged describe-subnets 'Subnets[].SubnetId'); do
    ec2 delete-subnet --subnet-id "${id}" >/dev/null 2>&1
  done
  for vpc in $(tagged describe-vpcs 'Vpcs[].VpcId'); do
    for id in $(ec2 describe-internet-gateways --filters "Name=attachment.vpc-id,Values=${vpc}" --query 'InternetGateways[].InternetGatewayId' --output text 2>/dev/null); do
      ec2 detach-internet-gateway --internet-gateway-id "${id}" --vpc-id "${vpc}" >/dev/null 2>&1
    done
    ec2 delete-vpc --vpc-id "${vpc}" >/dev/null 2>&1
  done
  for id in $(tagged describe-internet-gateways 'InternetGateways[].InternetGatewayId'); do
    ec2 delete-internet-gateway --internet-gateway-id "${id}" >/dev/null 2>&1
  done
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  sweep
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
cdkd() { # usage: cdkd <phase> <command> [args...]
  local phase="$1"
  shift
  CDKD_TEST_PHASE="${phase}" node "${LOCAL_DIST}" "$1" "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" "${@:2}"
}
expect() { # usage: expect <what> <actual> <expected>
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
}
output() { # usage: output <name>
  local value
  value="$(state_json | jq -r --arg name "$1" '.outputs[$name] // empty')"
  [ -n "${value}" ] || { echo "FAIL: output $1 is missing from state" >&2; exit 1; }
  printf '%s\n' "${value}"
}
live() { # one line per object, with the ids AWS mints anew when the object is lost and re-made
  local subscriptions
  subscriptions="$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" --region "${REGION}" --output json </dev/null)" || return 1
  jq -r --arg queue "${QUEUE_ARN}" '"subscription " + ([.Subscriptions[] | select(.Endpoint == $queue) | .SubscriptionArn] | join(","))' <<<"${subscriptions}"
  ec2 describe-addresses --allocation-ids "${ALLOCATION_ID}" --output json |
    jq -r '.Addresses[0] | "address " + (.InstanceId // "none")'
  ec2 describe-subnets --subnet-ids "${SUBNET_ID}" --output json |
    jq -r '"block " + ([.Subnets[0].Ipv6CidrBlockAssociationSet[]? | select(.Ipv6CidrBlockState.State == "associated") | .AssociationId + " " + .Ipv6CidrBlock] | join(","))'
  ec2 describe-volumes --volume-ids "${VOLUME_ID}" --output json |
    jq -r '"volume " + ([.Volumes[0].Attachments[]? | select(.State == "attached") | .InstanceId + " " + .Device + " " + .AttachTime] | join(","))'
}
expect_present() { # usage: expect_present <when>
  local now
  now="$(live)"
  grep -q "^subscription ${TOPIC_ARN}:" <<<"${now}" || { echo "FAIL: the queue is not subscribed $1: ${now}" >&2; exit 1; }
  grep -qx "address ${INSTANCE_ID}" <<<"${now}" || { echo "FAIL: the address is not on the instance $1: ${now}" >&2; exit 1; }
  grep -q '^block subnet-cidr-assoc-' <<<"${now}" || { echo "FAIL: the subnet has no IPv6 block $1: ${now}" >&2; exit 1; }
  grep -q "^volume ${INSTANCE_ID} /dev/sdf " <<<"${now}" || { echo "FAIL: the volume is not attached $1: ${now}" >&2; exit 1; }
  echo "    all four objects are in place $1"
}
expect_records() { # usage: expect_records <separate|inline> <when>
  local children parents
  children="$(state_json | jq '[.resources[] | select(.resourceType | IN("AWS::SNS::Subscription", "AWS::EC2::EIPAssociation", "AWS::EC2::SubnetCidrBlock", "AWS::EC2::VolumeAttachment"))] | length')"
  parents="$(state_json | jq '[.resources | .Topic.properties.Subscription, .Eip.properties.InstanceId, .Subnet.properties.Ipv6CidrBlock, .Instance.properties.Volumes | values] | length')"
  if [ "$1" = separate ]; then
    expect "child records / parent properties $2" "${children}/${parents}" 4/0
  else
    expect "child records / parent properties $2" "${children}/${parents}" 0/4
  fi
}
expect_no_drift() { # usage: expect_no_drift <phase> <when>
  local rc=0
  cdkd "$1" drift || rc=$?
  [ "${rc}" = 0 ] || { echo "FAIL: cdkd drift exited ${rc} $2, expected 0" >&2; exit 1; }
}
failing_deploy() { # usage: failing_deploy <phase> [args...]
  local rc=0 out phase="$1"
  shift
  out="$(CDKD_TEST_FAIL=true cdkd "${phase}" deploy --yes "$@" 2>&1)" || rc=$?
  printf '%s\n' "${out}"
  DEPLOY_OUT="${out}"
  [ "${rc}" != 0 ] || { echo "FAIL: the deploy with the invalid queue succeeded" >&2; exit 1; }
  grep -q 'FailingQueue' <<<"${out}" || { echo "FAIL: the deploy failed for another reason than the invalid queue" >&2; exit 1; }
}

echo "==> Phase 1: deploy the four objects as separate resources"
cdkd separate deploy --yes
VPC_ID="$(output VpcId)"
SUBNET_ID="$(output SubnetId)"
INSTANCE_ID="$(output InstanceId)"
VOLUME_ID="$(output VolumeId)"
ALLOCATION_ID="$(output AllocationId)"
TOPIC_ARN="$(output TopicArn)"
QUEUE_ARN="$(output QueueArn)"
expect_present "after the deploy"
expect_records separate "after the deploy"
FIRST="$(live)"

echo "==> Phase 2: a failed deploy of the move is rolled back"
failing_deploy inline
expect "the live objects after the rollback" "$(live)" "${FIRST}"
expect_records separate "after the rollback"
expect_no_drift separate "after the rollback"

echo "==> Phase 3: move all four into their parents"
cdkd inline deploy --yes
expect "the live objects after the move" "$(live)" "${FIRST}"
expect_records inline "after the move"
expect_no_drift inline "after the move"

echo "==> Phase 4: a failed deploy of the move back, undone by cdkd rollback"
failing_deploy separate --no-rollback
cdkd inline rollback --yes
expect_present "after cdkd rollback"
expect_records inline "after cdkd rollback"
expect_no_drift inline "after cdkd rollback"

echo "==> Phase 5: move all four back to separate resources"
cdkd separate deploy --yes
expect_present "after the move back"
expect_records separate "after the move back"
expect_no_drift separate "after the move back"

echo "==> Phase 6: a failed deploy to other values leaves no undeclared block and keeps the handed-over subscription"
OLD_BLOCK="$(live | sed -n 's/^block subnet-cidr-assoc-[^ ]* //p')"
[ -n "${OLD_BLOCK}" ] || { echo "FAIL: could not read the subnet's block" >&2; exit 1; }
OLD_SUBSCRIPTION="$(live | sed -n 's/^subscription //p')"
# --recreate-via-cc-api deletes the old subscription first, while the topic already declares it.
failing_deploy other-values --recreate-via-cc-api Subscription
grep -q 'Rollback: Restoring Subnet' <<<"${DEPLOY_OUT}" ||
  { echo "FAIL: the rollback did not restore the subnet: its update was not part of the failed deploy" >&2; exit 1; }
expect_records separate "after the rollback of the other block"
# The deploy took the old block off the subnet, and only the old block is declared again.
expect "the subnet's block after the rollback" "$(live | grep '^block ')" "block "
grep -q 'Subscription: Topic of this stack holds the same object' <<<"${DEPLOY_OUT}" ||
  { echo "FAIL: the old subscription was not handed over to the topic" >&2; exit 1; }
grep -q 're-adopting the retained old one' <<<"${DEPLOY_OUT}" ||
  { echo "FAIL: the rollback did not re-adopt the old subscription" >&2; exit 1; }
expect "the live subscription after the rollback" "$(live | sed -n 's/^subscription //p')" "${OLD_SUBSCRIPTION}"
expect "the recorded subscription after the rollback" "$(state_json | jq -r '.resources.Subscription.physicalId')" "${OLD_SUBSCRIPTION}"
# The list can still show the new subscription for a moment after its Unsubscribe.
for _ in 1 2 3 4 5 6; do
  SUBSCRIPTIONS="$(aws sns list-subscriptions-by-topic --topic-arn "${TOPIC_ARN}" --region "${REGION}" --output json </dev/null)"
  [ "$(jq '.Subscriptions | length' <<<"${SUBSCRIPTIONS}")" != 1 ] || break
  sleep 5
done
expect "the topic's subscriptions after the rollback" "$(jq '.Subscriptions | length' <<<"${SUBSCRIPTIONS}")" 1

echo "==> Phase 7: destroy"
cdkd separate destroy --force
assert_gone "VPC ${VPC_ID} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
ec2 wait volume-deleted --volume-ids "${VOLUME_ID}"
assert_gone "volume ${VOLUME_ID} still exists after destroy" aws ec2 describe-volumes --volume-ids "${VOLUME_ID}" --region "${REGION}"
assert_gone "address ${ALLOCATION_ID} still exists after destroy" aws ec2 describe-addresses --allocation-ids "${ALLOCATION_ID}" --region "${REGION}"
assert_gone "topic ${TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — four child resources moved into their parents and back, and rolled back both ways, keeping each AWS object"
