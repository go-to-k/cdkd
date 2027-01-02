#!/usr/bin/env bash

set -euo pipefail
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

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
. ../cr-log-groups.sh

PREFIX="CdkdCrossMove"
BASE="${PREFIX}BaseExample"
ONE="${PREFIX}OneExample"
TWO="${PREFIX}TwoExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
Q=(--region "${REGION}" --output text)

words() { tr '\t' '\n' | sed '/^$/d;/^None$/d' | sort | paste -sd' ' -; }
by_name() { # usage: by_name <describe verb> <query> <suffix>
  aws ec2 "$1" "${Q[@]}" --filters "Name=tag:Name,Values=${PREFIX}-$3" --query "$2"
}
sids() {
  node -e '
const text = require("fs").readFileSync(0, "utf8").trim();
console.log(text === "None" ? "none" : JSON.parse(text).Statement.map((s) => s.Sid).join(" "));'
}
retries() { # prints the retry attempts of the function's event invoke config, or none
  aws lambda list-function-event-invoke-configs "${Q[@]}" --function-name "${PREFIX}-function" \
    --query 'FunctionEventInvokeConfigs[].MaximumRetryAttempts' | words
}
live() {
  echo "associations: $(aws ec2 describe-route-tables "${Q[@]}" --route-table-ids "${TABLE}" \
    --query 'length(RouteTables[0].Associations)')"
  echo "entries: $(aws ec2 describe-network-acls "${Q[@]}" --network-acl-ids "${ACL}" \
    --query 'NetworkAcls[0].Entries[?RuleNumber<`32767`].CidrBlock' | words)"
  echo "egress ports: $(aws ec2 describe-security-group-rules "${Q[@]}" --filters "Name=group-id,Values=${GROUP}" \
    --query 'SecurityGroupRules[?IsEgress].FromPort' | words)"
  echo "members: $(aws iam get-group --group-name "${PREFIX}-group" --output text --query 'Users[].UserName' | words)"
  echo "queue policy: $(aws sqs get-queue-attributes "${Q[@]}" --queue-url "${QUEUE}" --attribute-names Policy \
    --query 'Attributes.Policy' | sids)"
  echo "topic policy: $(aws sns get-topic-attributes "${Q[@]}" --topic-arn "${TOPIC}" --query 'Attributes.Policy' | sids)"
  echo "subscribers: $(aws sns list-subscriptions-by-topic "${Q[@]}" --topic-arn "${TOPIC}" \
    --query 'Subscriptions[].Protocol' | words)"
  echo "retries: $(retries)"
}
holders() { # prints the stacks whose state records the moved objects, one per object
  local name keys out
  for name in "${ONE}" "${TWO}"; do
    keys="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --region "${REGION}" --output text \
      --prefix "cdkd/${name}/${REGION}/state.json" --query 'Contents[].Key')" || return 1
    [ "${keys}" != "None" ] || continue
    out="$(aws s3 cp "s3://${STATE_BUCKET}/${keys}" - --region "${REGION}")" || return 1
    node -e '
const s = JSON.parse(process.argv[2]);
for (const id of Object.keys(s.resources)) {
  if (/^(Association|Egress|Entry|InvokeConfig|Member|QueuePolicy|Subscription|TopicPolicy)$/.test(id)) console.log(process.argv[1]);
}' "${name}" "${out}"
  done | sort | uniq -c | awk '{print $2 ":" $1}' | paste -sd' ' -
}
assert_live() { # usage: assert_live <phase> "<stack>:<count> ..."
  local got want at
  want="$(printf 'associations: 1\nentries: 10.0.0.0/8\negress ports: 443 80\nmembers: %s-user\nqueue policy: moved\ntopic policy: moved\nsubscribers: sqs\nretries: 1' "${PREFIX}")"
  got="$(live)"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: $1: AWS does not hold what the template declares" >&2
    diff <(echo "${want}") <(echo "${got}") >&2 || true
    exit 1
  fi
  at="$(holders)"
  if [ "${at}" != "$2" ]; then
    echo "FAIL: $1: state records '${at}', expected '$2'" >&2
    exit 1
  fi
  echo "    $1: AWS holds all eight objects, recorded in ${at}"
}
assert_none_live() { # usage: assert_none_live <phase>
  local got want
  want="$(printf 'associations: 0\nentries: \negress ports: 80\nmembers: \nqueue policy: none\ntopic policy: __default_statement_ID\nsubscribers: \nretries: ')"
  got="$(live)"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: $1: objects of the destroyed stacks are left" >&2
    diff <(echo "${want}") <(echo "${got}") >&2 || true
    exit 1
  fi
}
deploy() { # usage: [CDKD_TEST_UPDATE=fail] deploy <One|Two> <stack>... [flags]
  local place="$1"
  shift
  CDKD_TEST_PLACE="${place}" node "${LOCAL_DIST}" deploy "$@" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
teardown() { # usage: teardown <One|Two> <stack>...
  local place="$1"
  shift
  CDKD_TEST_PLACE="${place}" node "${LOCAL_DIST}" destroy "$@" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local x v
  if [ -x "${LOCAL_DIST}" ]; then
    for x in "${ONE}" "${TWO}" "${BASE}"; do
      node "${LOCAL_DIST}" state destroy "${x}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    done
  fi
  v="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"
  aws iam remove-user-from-group --group-name "${PREFIX}-group" --user-name "${PREFIX}-user" >/dev/null 2>&1
  aws iam delete-user --user-name "${PREFIX}-user" >/dev/null 2>&1
  aws iam delete-group --group-name "${PREFIX}-group" >/dev/null 2>&1
  aws lambda delete-function --region "${REGION}" --function-name "${PREFIX}-function" >/dev/null 2>&1
  aws iam delete-role --role-name "${PREFIX}-role" >/dev/null 2>&1
  aws sqs delete-queue --region "${REGION}" --queue-url "https://sqs.${REGION}.amazonaws.com/${v}/${PREFIX}-queue" >/dev/null 2>&1
  for x in $(aws sns list-subscriptions-by-topic "${Q[@]}" --topic-arn "arn:aws:sns:${REGION}:${v}:${PREFIX}-topic" --query 'Subscriptions[].SubscriptionArn' 2>/dev/null); do
    aws sns unsubscribe --region "${REGION}" --subscription-arn "${x}" >/dev/null 2>&1
  done
  for x in topic own-One own-Two; do
    aws sns delete-topic --region "${REGION}" --topic-arn "arn:aws:sns:${REGION}:${v}:${PREFIX}-${x}" >/dev/null 2>&1
  done
  for x in "${BASE}" "${ONE}" "${TWO}"; do
    sweep_stack_lambda_log_groups "${x}" "${REGION}"
  done
  aws logs delete-log-group --region "${REGION}" --log-group-name "/aws/lambda/${PREFIX}-function" >/dev/null 2>&1
  v="$(by_name describe-vpcs 'Vpcs[0].VpcId' vpc 2>/dev/null)"
  if [ -n "${v}" ] && [ "${v}" != "None" ]; then
    for x in $(aws ec2 describe-subnets "${Q[@]}" --filters "Name=vpc-id,Values=${v}" --query 'Subnets[].SubnetId' 2>/dev/null); do
      aws ec2 delete-subnet --subnet-id "${x}" --region "${REGION}" >/dev/null 2>&1
    done
    for x in $(aws ec2 describe-route-tables "${Q[@]}" --filters "Name=vpc-id,Values=${v}" --query 'RouteTables[?!(Associations[?Main])].RouteTableId' 2>/dev/null); do
      aws ec2 delete-route-table --route-table-id "${x}" --region "${REGION}" >/dev/null 2>&1
    done
    for x in $(aws ec2 describe-network-acls "${Q[@]}" --filters "Name=vpc-id,Values=${v}" --query 'NetworkAcls[?!IsDefault].NetworkAclId' 2>/dev/null); do
      aws ec2 delete-network-acl --network-acl-id "${x}" --region "${REGION}" >/dev/null 2>&1
    done
    for x in $(aws ec2 describe-security-groups "${Q[@]}" --filters "Name=vpc-id,Values=${v}" --query "SecurityGroups[?GroupName!='default'].GroupId" 2>/dev/null); do
      aws ec2 delete-security-group --group-id "${x}" --region "${REGION}" >/dev/null 2>&1
    done
    aws ec2 delete-vpc --vpc-id "${v}" --region "${REGION}" >/dev/null 2>&1
  fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

: "${STATE_BUCKET:?STATE_BUCKET must be set}"
[ -x "${LOCAL_DIST}" ] || { echo "FAIL: build cdkd first (vp run build)" >&2; exit 1; }
cleanup
set -eu
[ -d node_modules ] || npm install --no-audit --no-fund >/dev/null

echo "==> Phase 1: stack One declares the eight objects"
deploy One "${BASE}" "${ONE}" "${TWO}"
TABLE="$(by_name describe-route-tables 'RouteTables[0].RouteTableId' table)"
ACL="$(by_name describe-network-acls 'NetworkAcls[0].NetworkAclId' acl)"
VPC="$(by_name describe-vpcs 'Vpcs[0].VpcId' vpc)"
QUEUE="$(aws sqs get-queue-url "${Q[@]}" --queue-name "${PREFIX}-queue" --query QueueUrl)"
TOPIC="$(aws sns list-topics "${Q[@]}" --query "Topics[?ends_with(TopicArn, ':${PREFIX}-topic')].TopicArn")"
GROUP="$(aws ec2 describe-security-groups "${Q[@]}" --filters "Name=group-name,Values=${PREFIX}-sg" --query 'SecurityGroups[0].GroupId')"
assert_live "phase 1" "${ONE}:8"

echo "==> Phase 2: they move to stack Two, both stacks deployed together"
deploy Two "${ONE}" "${TWO}" -e
assert_live "phase 2" "${TWO}:8"

echo "==> Phase 3: they move back and forth while the stacks deploy together"
for place in One Two One; do
  deploy "${place}" "${ONE}" "${TWO}" -e
  stack="${ONE}"
  [ "${place}" = One ] || stack="${TWO}"
  assert_live "phase 3, to ${place}" "${stack}:8"
done

echo "==> Phase 4: stack Two takes them over in its own deploy, a later resource fails, and it rolls back"
rc=0
out="$(CDKD_TEST_UPDATE=fail deploy Two "${TWO}" -e 2>&1)" || rc=$?
echo "${out}"
plain="$(sed $'s/\x1b\\[[0-9;]*m//g' <<<"${out}")"
if [ "${rc}" -eq 0 ] || ! grep -q "Rollback completed" <<<"${plain}"; then
  echo "FAIL: phase 4: the deploy with the refused queue did not fail and roll back" >&2
  exit 1
fi
for id in Association Egress Entry InvokeConfig Member QueuePolicy Subscription TopicPolicy; do
  if ! grep -qE " ${id} \\(AWS::[A-Za-z0-9:]+\\) created" <<<"${plain}"; then
    echo "FAIL: phase 4: ${id} was not created before the failure" >&2
    exit 1
  fi
done
assert_live "phase 4" "${ONE}:8"

echo "==> Phase 5: each stack deploys in a run of its own"
deploy Two "${TWO}" -e
assert_live "phase 5, stack Two" "${ONE}:8 ${TWO}:8"
deploy Two "${ONE}" -e
assert_live "phase 5, stack One" "${TWO}:8"

echo "==> Phase 6: stack One takes them over, and the former owner is destroyed"
deploy One "${ONE}" -e
assert_live "phase 6, before the destroy" "${ONE}:8 ${TWO}:8"
teardown One "${TWO}" -e
assert_live "phase 6" "${ONE}:8"

echo "==> Phase 7: the destroy of the last owner deletes them"
teardown One "${ONE}" -e
assert_none_live "phase 7"

echo "==> Phase 8: one destroy of both owners deletes them"
deploy One "${ONE}" -e
deploy Two "${TWO}" -e
assert_live "phase 8, before the destroy" "${ONE}:8 ${TWO}:8"
teardown Two "${ONE}" "${TWO}" -e
assert_none_live "phase 8"

echo "==> Phase 9: destroy the rest"
teardown One "${BASE}" -e
for name in "${BASE}" "${ONE}" "${TWO}"; do
  keys="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --region "${REGION}" --output text \
    --prefix "cdkd/${name}/${REGION}/state.json" --query 'Contents[].Key')"
  if [ "${keys}" != "None" ]; then
    echo "FAIL: ${keys} is left after destroy" >&2
    exit 1
  fi
done
assert_gone "the VPC is left" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC}"
assert_gone "the group is left" aws iam get-group --group-name "${PREFIX}-group"
assert_gone "the user is left" aws iam get-user --user-name "${PREFIX}-user"
assert_gone "the role is left" aws iam get-role --role-name "${PREFIX}-role"
assert_gone "the function is left" aws lambda get-function --region "${REGION}" --function-name "${PREFIX}-function"
assert_gone "the queue is left" aws sqs get-queue-url --region "${REGION}" --queue-name "${PREFIX}-queue"
assert_gone "the topic is left" aws sns get-topic-attributes --region "${REGION}" --topic-arn "${TOPIC}"
for name in "${BASE}" "${ONE}" "${TWO}"; do
  sweep_stack_lambda_log_groups "${name}" "${REGION}"
done
trap - EXIT INT TERM
echo "[verify] PASS — objects that move between two top-level stacks (#9983), all 9 phases passed"
