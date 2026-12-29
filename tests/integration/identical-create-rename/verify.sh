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

STACK="CdkdIdenticalCreateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
Q=(--region "${REGION}" --output text)

words() { tr '\t' '\n' | sed '/^$/d;/^None$/d' | sort | paste -sd' ' -; }
by_name() { # usage: by_name <describe verb> <query> <suffix>
  aws ec2 "$1" "${Q[@]}" --filters "Name=tag:Name,Values=${STACK}-$3" --query "$2"
}
live_moved() { # what the renamed records name
  echo "routes: $(aws ec2 describe-route-tables "${Q[@]}" --route-table-ids "${TABLE}" \
    --query 'RouteTables[0].Routes[?Origin==`CreateRoute`].DestinationCidrBlock' | words)"
  echo "entries: $(aws ec2 describe-network-acls "${Q[@]}" --network-acl-ids "${ACL}" \
    --query 'NetworkAcls[0].Entries[?RuleNumber<`32767`].CidrBlock' | words)"
  echo "associations: $(aws ec2 describe-route-tables "${Q[@]}" --route-table-ids "${TABLE}" \
    --query 'length(RouteTables[0].Associations)')"
  echo "jobs: $(aws glue get-jobs "${Q[@]}" --query "Jobs[?Name=='${STACK}-job'].Name" | words)"
  echo "triggers: $(aws glue get-triggers "${Q[@]}" --query "Triggers[?Name=='${STACK}-trigger'].Name" | words)"
  echo "deliveries: $(aws logs describe-deliveries "${Q[@]}" \
    --query "length(deliveries[?deliverySourceName=='${STACK}-source'])")"
}
live_lists() { # what the re-indexed records name
  local x out
  echo "rules: $(aws ec2 describe-security-group-rules "${Q[@]}" --filters "Name=group-id,Values=${SG}" \
    --query 'SecurityGroupRules[?!IsEgress].[join(`=`,[CidrIpv4,Description])]' | words)"
  echo "members: $(aws iam get-group --group-name "${STACK}-group" --output text --query 'Users[].UserName' | words)"
  out=""
  for x in a b c d; do
    if aws sqs get-queue-attributes "${Q[@]}" --queue-url "$(aws sqs get-queue-url "${Q[@]}" --queue-name "${STACK}-${x}" --query QueueUrl)" \
      --attribute-names Policy --query 'Attributes.Policy' | grep -q "\"Sid\":\"${x}\""; then out="${out}${x}"; fi
  done
  echo "queue policies: ${out}"
  out=""
  for x in a b c d; do
    if aws sns get-topic-attributes "${Q[@]}" --topic-arn "${TOPIC_PREFIX}-${x}" --query 'Attributes.Policy' \
      | grep -q "\"Sid\":\"${x}\""; then out="${out}${x}"; fi
  done
  echo "topic policies: ${out}"
}
expected() { # usage: expected <letters, sorted>
  local x n cidrs="" rules="" users=""
  for x in $(fold -w1 <<<"$1"); do
    case "${x}" in a) n=16 ;; b) n=17 ;; c) n=18 ;; d) n=19 ;; esac
    cidrs="${cidrs} 172.${n}.0.0/16"
    rules="${rules} 172.${n}.0.0/16=rule ${x}"
    users="${users} ${STACK}-${x}"
  done
  printf 'routes:%s\nentries:%s\nassociations: 2\njobs: %s\ntriggers: %s\ndeliveries: 1\n' \
    "${cidrs}" "${cidrs}" "${STACK}-job" "${STACK}-trigger"
  printf 'rules:%s\nmembers:%s\nqueue policies: %s\ntopic policies: %s\n' "${rules}" "${users}" "$1" "$1"
}
assert_live() { # usage: assert_live <phase> <letters, sorted>
  local got want
  got="$(live_moved; live_lists)"
  want="$(expected "$2")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: $1: AWS does not hold what the template declares" >&2
    diff <(echo "${want}") <(echo "${got}") >&2 || true
    exit 1
  fi
  echo "    $1: AWS holds $2 for every list, and the job, trigger, delivery and associations"
}
assert_state_prefix() { # usage: assert_state_prefix <phase> <P|R> <letters>
  local got want i
  want=""
  for i in 0 1; do want="${want} $2Assoc${i}"; done
  want="${want} $2Delivery"
  for i in $(seq 0 $((${#3} - 1))); do want="${want} $2Entry${i}"; done
  want="${want} $2Job"
  for i in $(seq 0 $((${#3} - 1))); do want="${want} $2Route${i}"; done
  want="${want} $2Trigger"
  got="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | node -e '
const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
console.log(" " + Object.keys(s.resources).filter((id) => /^[PR](Assoc|Delivery|Entry|Job|Route|Trigger)\d?$/.test(id)).sort().join(" "));')"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: $1: state records '${got}', expected '${want}'" >&2; exit 1
  fi
}
deploy() { # usage: deploy <P|R> <letters> [mode] [flags...]
  local p="$1" l="$2" m="${3:-}"
  shift; shift; [ $# -eq 0 ] || shift
  CDKD_TEST_ID="${p}" CDKD_TEST_LIST="${l}" CDKD_TEST_UPDATE="${m}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local x v
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws glue delete-trigger --name "${STACK}-trigger" --region "${REGION}" >/dev/null 2>&1
  aws glue delete-job --job-name "${STACK}-job" --region "${REGION}" >/dev/null 2>&1
  for x in $(aws logs describe-deliveries "${Q[@]}" --query "deliveries[?deliverySourceName=='${STACK}-source'].id" 2>/dev/null); do
    aws logs delete-delivery --id "${x}" --region "${REGION}" >/dev/null 2>&1
  done
  aws logs delete-delivery-source --name "${STACK}-source" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-delivery-destination --name "${STACK}-destination" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "/aws/vendedlogs/${STACK}" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "/cdkd-integ/${STACK}" --region "${REGION}" >/dev/null 2>&1
  aws events delete-event-bus --name "${STACK}-bus" --region "${REGION}" >/dev/null 2>&1
  aws lambda delete-function --function-name "${STACK}-fn" --region "${REGION}" >/dev/null 2>&1
  aws iam delete-role --role-name "${STACK}-role" >/dev/null 2>&1
  v="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"
  for x in a b c d; do
    aws iam remove-user-from-group --group-name "${STACK}-group" --user-name "${STACK}-${x}" >/dev/null 2>&1
    aws iam delete-user --user-name "${STACK}-${x}" >/dev/null 2>&1
    aws sqs delete-queue --region "${REGION}" --queue-url "https://sqs.${REGION}.amazonaws.com/${v}/${STACK}-${x}" >/dev/null 2>&1
    aws sns delete-topic --region "${REGION}" --topic-arn "arn:aws:sns:${REGION}:${v}:${STACK}-${x}" >/dev/null 2>&1
  done
  aws iam delete-group --group-name "${STACK}-group" >/dev/null 2>&1
  v="$(by_name describe-vpcs 'Vpcs[0].VpcId' vpc 2>/dev/null)"
  case "${v}" in
    vpc-?*)
      for x in $(aws ec2 describe-subnets "${Q[@]}" --filters "Name=vpc-id,Values=${v}" --query 'Subnets[].SubnetId' 2>/dev/null); do
        aws ec2 delete-subnet --subnet-id "${x}" --region "${REGION}" >/dev/null 2>&1
      done
      for x in $(by_name describe-route-tables 'RouteTables[].RouteTableId' table 2>/dev/null); do
        aws ec2 delete-route-table --route-table-id "${x}" --region "${REGION}" >/dev/null 2>&1
      done
      for x in $(by_name describe-network-acls 'NetworkAcls[].NetworkAclId' acl 2>/dev/null); do
        aws ec2 delete-network-acl --network-acl-id "${x}" --region "${REGION}" >/dev/null 2>&1
      done
      for x in $(aws ec2 describe-security-groups "${Q[@]}" --filters "Name=vpc-id,Values=${v}" "Name=group-name,Values=${STACK}-sg" --query 'SecurityGroups[].GroupId' 2>/dev/null); do
        aws ec2 delete-security-group --group-id "${x}" --region "${REGION}" >/dev/null 2>&1
      done
      ;;
  esac
  for x in $(by_name describe-internet-gateways 'InternetGateways[].InternetGatewayId' igw 2>/dev/null); do
    aws ec2 detach-internet-gateway --internet-gateway-id "${x}" --vpc-id "${v}" --region "${REGION}" >/dev/null 2>&1
    aws ec2 delete-internet-gateway --internet-gateway-id "${x}" --region "${REGION}" >/dev/null 2>&1
  done
  case "${v}" in vpc-?*) aws ec2 delete-vpc --vpc-id "${v}" --region "${REGION}" >/dev/null 2>&1 ;; esac
  if [ -n "${STATE_BUCKET:-}" ]; then
    for x in state.json lock.json rollback-journal.json; do
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/${x}" >/dev/null 2>&1
    done
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy a b c"
deploy P abc
VPC="$(by_name describe-vpcs 'Vpcs[0].VpcId' vpc)"
TABLE="$(by_name describe-route-tables 'RouteTables[0].RouteTableId' table)"
ACL="$(by_name describe-network-acls 'NetworkAcls[0].NetworkAclId' acl)"
IGW="$(by_name describe-internet-gateways 'InternetGateways[0].InternetGatewayId' igw)"
SG="$(aws ec2 describe-security-groups "${Q[@]}" --filters "Name=vpc-id,Values=${VPC}" "Name=group-name,Values=${STACK}-sg" --query 'SecurityGroups[0].GroupId')"
TOPIC_PREFIX="$(aws sns list-topics "${Q[@]}" --query "Topics[?ends_with(TopicArn, ':${STACK}-a')].TopicArn | [0]")"
TOPIC_PREFIX="${TOPIC_PREFIX%-a}"
assert_live "phase 1" abc
assert_state_prefix "phase 1" P abc

echo "==> Phase 2: rename every construct (the old ids are deleted)"
deploy R abc
assert_live "phase 2" abc
assert_state_prefix "phase 2" R abc

echo "==> Phase 3: rename back beside a failing queue (expect failure + rollback)"
LOG="$(mktemp)"
rc=0
deploy P abc fail >"${LOG}" 2>&1 || rc=$?
cat "${LOG}"
[ "${rc}" -ne 0 ] || { echo "FAIL: phase 3: the deploy with the failing queue succeeded" >&2; exit 1; }
grep -q 'FailingQueue' "${LOG}" || { echo "FAIL: phase 3: did not reach the queue" >&2; exit 1; }
assert_live "phase 3" abc
assert_state_prefix "phase 3" R abc

echo "==> Phase 4: remove the first entry (a b c -> b c)"
deploy R bc
assert_live "phase 4" bc
assert_state_prefix "phase 4" R bc

echo "==> Phase 5: add an entry before the others (b c -> d b c)"
deploy R dbc
assert_live "phase 5" bcd

echo "==> Phase 6: reorder (d b c -> c b d)"
deploy R cbd
assert_live "phase 6" bcd

echo "==> Phase 7: a route made outside the stack is refused, and stays"
aws ec2 create-route --region "${REGION}" --route-table-id "${TABLE}" --destination-cidr-block 172.31.0.0/16 \
  --gateway-id "${IGW}" >/dev/null
rc=0
deploy R cbd outside >"${LOG}" 2>&1 || rc=$?
cat "${LOG}"
[ "${rc}" -ne 0 ] || { echo "FAIL: phase 7: the deploy adopted a route it did not make" >&2; exit 1; }
grep -q 'a route to 172.31.0.0/16 in route table .* already exists' "${LOG}" \
  || { echo "FAIL: phase 7: another refusal than expected" >&2; exit 1; }
rm -f "${LOG}"
aws ec2 describe-route-tables "${Q[@]}" --route-table-ids "${TABLE}" --query 'RouteTables[0].Routes[].DestinationCidrBlock' \
  | grep -q '172.31.0.0/16' || { echo "FAIL: phase 7: the route is gone" >&2; exit 1; }
aws ec2 delete-route --region "${REGION}" --route-table-id "${TABLE}" --destination-cidr-block 172.31.0.0/16
assert_live "phase 7" bcd

echo "==> Phase 8: destroy"
CDKD_TEST_ID=R CDKD_TEST_LIST=cbd node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "the VPC still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
assert_gone "the internet gateway still exists after destroy" aws ec2 describe-internet-gateways --internet-gateway-ids "${IGW}" --region "${REGION}"
assert_gone "the job still exists after destroy" aws glue get-job --job-name "${STACK}-job" --region "${REGION}"
assert_gone "the trigger still exists after destroy" aws glue get-trigger --name "${STACK}-trigger" --region "${REGION}"
assert_gone "the delivery source still exists after destroy" aws logs get-delivery-source --name "${STACK}-source" --region "${REGION}"
assert_gone "the delivery destination still exists after destroy" aws logs get-delivery-destination --name "${STACK}-destination" --region "${REGION}"
assert_gone "the event bus still exists after destroy" aws events describe-event-bus --name "${STACK}-bus" --region "${REGION}"
assert_gone "the function still exists after destroy" aws lambda get-function --function-name "${STACK}-fn" --region "${REGION}"
assert_gone "the role still exists after destroy" aws iam get-role --role-name "${STACK}-role"
assert_gone "the IAM group still exists after destroy" aws iam get-group --group-name "${STACK}-group"
for x in a b c d; do
  assert_gone "user ${x} still exists after destroy" aws iam get-user --user-name "${STACK}-${x}"
  assert_gone "queue ${x} still exists after destroy" aws sqs get-queue-url --queue-name "${STACK}-${x}" --region "${REGION}"
  assert_gone "topic ${x} still exists after destroy" aws sns get-topic-attributes --topic-arn "${TOPIC_PREFIX}-${x}" --region "${REGION}"
done
for x in "/aws/vendedlogs/${STACK}" "/cdkd-integ/${STACK}"; do
  n="$(aws logs describe-log-groups "${Q[@]}" --log-group-name-prefix "${x}" --query 'length(logGroups)')"
  [ "${n}" = "0" ] || { echo "FAIL: log group ${x} still exists after destroy" >&2; exit 1; }
done
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — identical-create rename (#9709, #9710, #9711, #9712), all 8 phases passed"
