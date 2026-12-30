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

STACK="CdkdNestedMoveHolderExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
ZONE_NAME="cdkd-nested-move.internal."
Q=(--region "${REGION}" --output text)

words() { tr '\t' '\n' | sed '/^$/d;/^None$/d' | sort | paste -sd' ' -; }
by_name() { # usage: by_name <describe verb> <query> <suffix>
  aws ec2 "$1" "${Q[@]}" --filters "Name=tag:Name,Values=${STACK}-$3" --query "$2"
}
live() {
  echo "associations: $(aws ec2 describe-route-tables "${Q[@]}" --route-table-ids "${TABLE}" \
    --query 'length(RouteTables[0].Associations)')"
  echo "entries: $(aws ec2 describe-network-acls "${Q[@]}" --network-acl-ids "${ACL}" \
    --query 'NetworkAcls[0].Entries[?RuleNumber<`32767`].CidrBlock' | words)"
  echo "dhcp: $(aws ec2 describe-dhcp-options "${Q[@]}" --dhcp-options-ids "$(aws ec2 describe-vpcs "${Q[@]}" \
    --vpc-ids "${VPC}" --query 'Vpcs[0].DhcpOptionsId')" \
    --query "DhcpOptions[0].DhcpConfigurations[?Key=='domain-name'].Values[0].Value")"
  echo "members: $(aws iam get-group --group-name "${STACK}-group" --output text --query 'Users[].UserName' | words)"
  echo "queue policy: $(aws sqs get-queue-attributes "${Q[@]}" --queue-url "${QUEUE}" --attribute-names Policy \
    --query 'Attributes.Policy' | node -e '
const text = require("fs").readFileSync(0, "utf8").trim();
console.log(text === "None" ? "none" : JSON.parse(text).Statement.map((s) => s.Sid).join(" "));')"
  echo "record: $(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE}" --output text \
    --query "ResourceRecordSets[?Type=='TXT' && Name=='moved.${ZONE_NAME}'].ResourceRecords[0].Value" | tr -d '"')"
  echo "gateway response: $(aws apigateway get-gateway-response "${Q[@]}" --rest-api-id "${API}" \
    --response-type DEFAULT_4XX --query statusCode)"
  echo "egress ports: $(aws ec2 describe-security-group-rules "${Q[@]}" --filters "Name=group-id,Values=${GROUP}" \
    --query 'SecurityGroupRules[?IsEgress].FromPort' | words)"
}
inline_policies() {
  aws iam list-role-policies --role-name "${STACK}-role" --output text --query 'PolicyNames' | words
}
subscribers() {
  aws sns list-subscriptions-by-topic "${Q[@]}" --topic-arn "${TOPIC}" --query 'Subscriptions[].Endpoint' \
    | tr '\t' '\n' | sed 's/.*://' | words
}
assert_subscribers() { # usage: assert_subscribers <phase> "<queue names>"
  local got
  got="$(subscribers)"
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1: the topic's subscribers are '${got}', expected '$2'" >&2
    exit 1
  fi
}
assert_inline() { # usage: assert_inline <phase>
  local got
  got="$(inline_policies)"
  if [ "${got}" != "moved" ]; then
    echo "FAIL: $1: the role holds the inline policies '${got}', expected 'moved'" >&2
    exit 1
  fi
}
assert_records() { # usage: assert_records <phase> "<record names>"
  local got
  got="$(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE}" --output text \
    --query "ResourceRecordSets[?Type=='TXT'].Name" | words)" || return 1
  if [ "${got//.${ZONE_NAME}/}" != "$2" ]; then
    echo "FAIL: $1: the zone's TXT records are '${got}', expected '$2'" >&2
    exit 1
  fi
}
zone_id() {
  aws route53 list-hosted-zones-by-name --dns-name "${ZONE_NAME}" --max-items 1 --output text \
    --query "HostedZones[?Name=='${ZONE_NAME}'].Id"
}
api_id() {
  aws apigateway get-rest-apis "${Q[@]}" --query "items[?name=='${STACK}-api'].id"
}
holder() { # prints the stacks whose state records the moved objects, one per object
  local name key out
  for name in "${STACK}" "${STACK}~One" "${STACK}~Two"; do
    key="$(state_key "${name}")" || return 1
    [ -n "${key}" ] || continue
    out="$(aws s3 cp "s3://${STATE_BUCKET}/${key}" - --region "${REGION}")" || return 1
    node -e '
const s = JSON.parse(process.argv[2]);
for (const id of Object.keys(s.resources)) {
  if (/^(Association|Dhcp|Egress|Entry|Member|QueuePolicy|Record|Response)([0-9A-F]{8})?$/.test(id)) console.log(`${process.argv[1]}/${id.replace(/[0-9A-F]{8}$/, "")}`);
}' "${name#"${STACK}"}" "${out}"
  done | sort | paste -sd' ' -
}
state_key() { # usage: state_key <record name>; CDK appends hashes to a nested stack's logical id
  local keys
  keys="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --region "${REGION}" --prefix "cdkd/$1" \
    --query 'Contents[].Key' --output text)" || return 1
  tr '\t' '\n' <<<"${keys}" | grep -E "^cdkd/${1}(NestedStack[A-Za-z0-9]*)?/${REGION}/state\.json$" || true
}
assert_live() { # usage: assert_live <phase> <holder: "", "~One" or "~Two">
  local got want at
  want="$(printf 'associations: 1\nentries: 10.0.0.0/8\ndhcp: moved.internal\nmembers: %s-user\nqueue policy: moved\nrecord: one\ngateway response: 418\negress ports: 443 80' "${STACK}")"
  got="$(live)"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: $1: AWS does not hold what the template declares" >&2
    diff <(echo "${want}") <(echo "${got}") >&2 || true
    exit 1
  fi
  at="$(holder)"
  want="$2/Association $2/Dhcp $2/Egress $2/Entry $2/Member $2/QueuePolicy $2/Record $2/Response"
  if [ "${at}" != "${want}" ]; then
    echo "FAIL: $1: state records '${at}', expected '${want}'" >&2
    exit 1
  fi
  echo "    $1: AWS holds all eight objects, recorded once in '${STACK}$2'"
}
deploy() { # usage: [CDKD_TEST_UPDATE=<modes>] deploy <parent|One|Two> [flags]
  local place="$1"
  shift
  CDKD_TEST_PLACE="${place}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
deploy_fails() { # usage: deploy_fails <parent|One|Two> [flags]; it fails after it created all eight
  local rc=0 id out plain
  out="$(CDKD_TEST_UPDATE=fail deploy "$@" 2>&1)" || rc=$?
  echo "${out}"
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: the deploy with the refused queue succeeded" >&2
    exit 1
  fi
  plain="$(sed $'s/\x1b\\[[0-9;]*m//g' <<<"${out}")"
  for id in Association Dhcp Egress Entry Member QueuePolicy Record Response; do
    if ! grep -qE " ${id} \\(AWS::[A-Za-z0-9:]+\\) created" <<<"${plain}"; then
      echo "FAIL: ${id} was not created before the failure" >&2
      exit 1
    fi
  done
  if [[ " $* " != *" --no-rollback "* ]] && ! grep -q "Rollback completed" <<<"${plain}"; then
    echo "FAIL: the failed deploy did not roll back" >&2
    exit 1
  fi
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local x v
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  v="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"
  aws iam remove-user-from-group --group-name "${STACK}-group" --user-name "${STACK}-user" >/dev/null 2>&1
  aws iam delete-user --user-name "${STACK}-user" >/dev/null 2>&1
  aws iam delete-group --group-name "${STACK}-group" >/dev/null 2>&1
  aws iam delete-role-policy --role-name "${STACK}-role" --policy-name moved >/dev/null 2>&1
  aws iam delete-role --role-name "${STACK}-role" >/dev/null 2>&1
  x="$(api_id 2>/dev/null)"
  if [ -n "${x}" ] && [ "${x}" != "None" ]; then
    aws apigateway delete-rest-api --region "${REGION}" --rest-api-id "${x}" >/dev/null 2>&1
  fi
  aws sqs delete-queue --region "${REGION}" --queue-url "https://sqs.${REGION}.amazonaws.com/${v}/${STACK}-queue" >/dev/null 2>&1
  aws sqs delete-queue --region "${REGION}" --queue-url "https://sqs.${REGION}.amazonaws.com/${v}/${STACK}-other" >/dev/null 2>&1
  for x in One Two topic; do
    aws sns delete-topic --region "${REGION}" --topic-arn "arn:aws:sns:${REGION}:${v}:${STACK}-${x}" >/dev/null 2>&1
  done
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  v="$(zone_id 2>/dev/null)"
  if [ -n "${v}" ] && [ "${v}" != "None" ]; then
    x="$(aws route53 list-resource-record-sets --hosted-zone-id "${v}" --output json 2>/dev/null \
      | jq -c '{Changes: [.ResourceRecordSets[] | select(.Type == "TXT") | {Action: "DELETE", ResourceRecordSet: .}]}')"
    aws route53 change-resource-record-sets --hosted-zone-id "${v}" --change-batch "${x}" >/dev/null 2>&1
    aws route53 delete-hosted-zone --id "${v}" >/dev/null 2>&1
  fi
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
  v="$(by_name describe-dhcp-options 'DhcpOptions[0].DhcpOptionsId' options 2>/dev/null)"
  if [ -n "${v}" ] && [ "${v}" != "None" ]; then
    aws ec2 delete-dhcp-options --dhcp-options-id "${v}" --region "${REGION}" >/dev/null 2>&1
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

echo "==> Phase 1: the parent declares the eight objects"
deploy parent
TABLE="$(by_name describe-route-tables 'RouteTables[0].RouteTableId' table)"
ACL="$(by_name describe-network-acls 'NetworkAcls[0].NetworkAclId' acl)"
VPC="$(by_name describe-vpcs 'Vpcs[0].VpcId' vpc)"
QUEUE="$(aws sqs get-queue-url "${Q[@]}" --queue-name "${STACK}-queue" --query QueueUrl)"
ZONE="$(zone_id)"
API="$(api_id)"
TOPIC="$(aws sns list-topics "${Q[@]}" --query "Topics[?ends_with(TopicArn, ':${STACK}-topic')].TopicArn")"
GROUP="$(aws ec2 describe-security-groups "${Q[@]}" --filters "Name=group-name,Values=${STACK}-sg" --query 'SecurityGroups[0].GroupId')"
assert_live "phase 1" ""

echo "==> Phase 2: they move into a nested stack"
deploy One
assert_live "phase 2" "~One"

echo "==> Phase 3: they move back, a later resource fails, and the deploy rolls back"
deploy_fails parent
assert_live "phase 3" "~One"

echo "==> Phase 4: they move to the other nested stack"
deploy Two
assert_live "phase 4" "~Two"

echo "==> Phase 5: they move back as both nested stacks go away"
CDKD_TEST_UPDATE=flat deploy parent
assert_live "phase 5" ""

echo "==> Phase 6: they move into a new nested stack, whose deploy fails and rolls back"
deploy_fails One
assert_live "phase 6" ""

echo "==> Phase 7: the same deploy stops half-way (--no-rollback), and the next one finishes it"
deploy_fails One --no-rollback
if [ "$(holder | wc -w | tr -d ' ')" != 16 ]; then
  echo "FAIL: phase 7: the stopped deploy did not leave a record of each object in both stacks" >&2
  exit 1
fi
deploy One
assert_live "phase 7" "~One"

echo "==> Phase 8: an inline policy moves from the nested stack into the role's own Policies, and a"
echo "    subscription and a record into the nested stack while the parent's own ones change"
CDKD_TEST_INLINE=child deploy One
assert_inline "phase 8, before the move"
assert_subscribers "phase 8, before the move" "${STACK}-queue"
assert_records "phase 8, before the move" "moved own"
rc=0
out="$(CDKD_TEST_INLINE=role CDKD_TEST_UPDATE=fail deploy One 2>&1)" || rc=$?
echo "${out}"
if [ "${rc}" -eq 0 ] || ! grep -q "Rollback completed" <<<"$(sed $'s/\x1b\\[[0-9;]*m//g' <<<"${out}")"; then
  echo "FAIL: phase 8: the deploy with the refused queue did not fail and roll back" >&2
  exit 1
fi
assert_inline "phase 8, after the rollback"
assert_subscribers "phase 8, after the rollback" "${STACK}-queue"
assert_records "phase 8, after the rollback" "moved own"
assert_live "phase 8, after the rollback" "~One"
CDKD_TEST_INLINE=role deploy One
assert_inline "phase 8"
assert_subscribers "phase 8" "${STACK}-other ${STACK}-queue"
assert_records "phase 8" "moved own renamed"
assert_live "phase 8" "~One"

echo "==> Phase 9: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for name in "${STACK}" "${STACK}~One" "${STACK}~Two"; do
  key="$(state_key "${name}")"
  if [ -n "${key}" ]; then
    echo "FAIL: ${key} is left after destroy" >&2
    exit 1
  fi
done
assert_gone "the VPC is left" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC}"
assert_gone "the hosted zone is left" aws route53 get-hosted-zone --id "${ZONE}"
assert_gone "the group is left" aws iam get-group --group-name "${STACK}-group"
assert_gone "the role is left" aws iam get-role --role-name "${STACK}-role"
assert_gone "the API is left" aws apigateway get-rest-api --region "${REGION}" --rest-api-id "${API}"
assert_gone "the user is left" aws iam get-user --user-name "${STACK}-user"
assert_gone "the queue is left" aws sqs get-queue-url --region "${REGION}" --queue-name "${STACK}-queue"
assert_gone "the second queue is left" aws sqs get-queue-url --region "${REGION}" --queue-name "${STACK}-other"

assert_gone "the topic is left" aws sns get-topic-attributes --region "${REGION}" --topic-arn "${TOPIC}"
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
trap - EXIT INT TERM
echo "[verify] PASS — objects that move between a stack and its nested stacks (#9720, #9727), all 9 phases passed"
