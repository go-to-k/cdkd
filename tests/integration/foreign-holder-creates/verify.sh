#!/usr/bin/env bash
# verify.sh — cdkd refuses a CREATE whose key an object OUTSIDE the stack
# already holds, where CloudFormation does (go-to-k/cdkd#7433).
#
# - AWS::ElasticLoadBalancingV2::Listener: CreateListener with identical
#   settings hands back the listener already on the port, so cdkd recorded
#   another owner's listener and its destroy deleted it.
# - AWS::EC2::SubnetNetworkAclAssociation: the create replaced a subnet's
#   association with another owner's network ACL, and its destroy left the
#   subnet on the VPC default ACL instead.
# CloudFormation refuses both ("... already exists", live A/B on the issue).
#
# Phase 1: make the other owner's VPC, two subnets, an internal ALB with an
#          HTTP:80 listener, and a network ACL the first subnet is associated
#          with, out of band; deploy the stack with neither child.
# Phase 2: deploy the listener, then the association: each must FAIL with
#          its refusal, the other owner's object untouched.
# Phase 3: remove the other owner's listener and association, then deploy
#          both: each create now succeeds (the negative control).
# Phase 4: move both to other construct ids: their creates land on the
#          stack's own holders, and the old ids' deletes keep them.
# Phase 4b (go-to-k/cdkd#7656): a destroy-then-create replacement
#          (`--recreate-via-sdk-provider`, seeded onto Cloud Control first)
#          whose new key another owner holds — the listener moved to port
#          8080, the association moved to the second subnet — is REFUSED
#          before the old copy is deleted: the old listener / association
#          and their records stay. Before #7656 the foreign-holder check ran
#          only inside create(), after the delete, so the old copy was gone.
# Phase 5: destroy; the stack's listener is gone and the subnet is back on
#          the VPC default network ACL.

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

STACK="CdkdForeignHolderCreatesExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}" AWS_PAGER=""
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
TAG="cdkd-integ-foreign-holder-${REGION}"
LB_NAME="cdkd-integ-fh-${REGION}"

# The other owner's VPC (by its tag), or empty.
other_vpc() {
  aws ec2 describe-vpcs --filters "Name=tag:Name,Values=${TAG}" --query 'Vpcs[0].VpcId' --output text | sed 's/^None$//'
}

# Tear down everything the other owner made: listeners, ALB, network ACLs,
# subnets, VPC. Best effort, in dependency order; the ENIs an ALB leaves
# release some time after its delete, so the subnet delete retries.
teardown_other() { (
  set +eu
  local vpc lb
  lb=$(aws elbv2 describe-load-balancers --names "${LB_NAME}" --query 'LoadBalancers[0].LoadBalancerArn' --output text 2>/dev/null)
  if [ -n "${lb}" ] && [ "${lb}" != "None" ]; then
    aws elbv2 delete-load-balancer --load-balancer-arn "${lb}" >/dev/null 2>&1
    aws elbv2 wait load-balancers-deleted --load-balancer-arns "${lb}" >/dev/null 2>&1
  fi
  vpc=$(other_vpc)
  [ -n "${vpc}" ] || exit 0
  case "${vpc}" in vpc-?*) ;; *) echo "WARN: teardown sweep refused: unexpected VPC id '${vpc}'" >&2; exit 0 ;; esac
  local default_acl
  default_acl=$(aws ec2 describe-network-acls --filters "Name=vpc-id,Values=${vpc}" "Name=default,Values=true" --query 'NetworkAcls[0].NetworkAclId' --output text)
  for assoc in $(aws ec2 describe-network-acls --filters "Name=vpc-id,Values=${vpc}" "Name=default,Values=false" --query 'NetworkAcls[].Associations[].NetworkAclAssociationId' --output text); do
    aws ec2 replace-network-acl-association --association-id "${assoc}" --network-acl-id "${default_acl}" >/dev/null 2>&1
  done
  for acl in $(aws ec2 describe-network-acls --filters "Name=vpc-id,Values=${vpc}" "Name=default,Values=false" --query 'NetworkAcls[].NetworkAclId' --output text); do
    aws ec2 delete-network-acl --network-acl-id "${acl}" >/dev/null 2>&1
  done
  for subnet in $(aws ec2 describe-subnets --filters "Name=vpc-id,Values=${vpc}" --query 'Subnets[].SubnetId' --output text); do
    for _ in $(seq 1 30); do
      aws ec2 delete-subnet --subnet-id "${subnet}" >/dev/null 2>&1 && break
      sleep 10
    done
  done
  aws ec2 delete-vpc --vpc-id "${vpc}" >/dev/null 2>&1
) }

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  teardown_other
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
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

# The subnet's current network ACL.
subnet_acl() {
  aws ec2 describe-network-acls --filters "Name=association.subnet-id,Values=${SUBNET_A}" --query 'NetworkAcls[0].NetworkAclId' --output text
}
# The ARN of the listener on port 80, or empty.
port80() {
  aws elbv2 describe-listeners --load-balancer-arn "${LB_ARN}" --query 'Listeners[?Port==`80`].ListenerArn | [0]' --output text | sed 's/^None$//'
}
# A refused deploy: its output (`OUT`) holds both `marker` and `sentinel`.
expect_refused() { # usage: expect_refused <rc> <marker> <sentinel> <label>
  local out="${OUT}" rc="$1"
  printf '%s\n' "${out}" | tail -30
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: $4: the deploy succeeded over the other owner's object (#7433)" >&2
    exit 1
  fi
  if ! grep -qF "$2" <<<"${out}"; then
    if grep -qF "$3" <<<"${out}"; then
      echo "FAIL: $4: the refusal's wording drifted (sentinel present, marker '$2' absent)" >&2
    else
      echo "FAIL: $4: the deploy failed (rc=${rc}) but not with the refusal" >&2
    fi
    exit 1
  fi
  echo "    OK: $4 refused with '$2' (rc=${rc})"
}

echo "==> Phase 1: the other owner's VPC, ALB, listener and network ACL"
VPC=$(aws ec2 create-vpc --cidr-block 10.77.0.0/16 --tag-specifications "ResourceType=vpc,Tags=[{Key=Name,Value=${TAG}}]" --query 'Vpc.VpcId' --output text)
read -r AZ_A AZ_B <<<"$(aws ec2 describe-availability-zones --query 'AvailabilityZones[?State==`available`].ZoneName | [0:2]' --output text)"
SUBNET_A=$(aws ec2 create-subnet --vpc-id "${VPC}" --cidr-block 10.77.1.0/24 --availability-zone "${AZ_A}" --query 'Subnet.SubnetId' --output text)
SUBNET_B=$(aws ec2 create-subnet --vpc-id "${VPC}" --cidr-block 10.77.2.0/24 --availability-zone "${AZ_B}" --query 'Subnet.SubnetId' --output text)
LB_ARN=$(aws elbv2 create-load-balancer --name "${LB_NAME}" --scheme internal --type application --subnets "${SUBNET_A}" "${SUBNET_B}" --query 'LoadBalancers[0].LoadBalancerArn' --output text)
aws elbv2 wait load-balancer-available --load-balancer-arns "${LB_ARN}"
FOREIGN_LISTENER=$(aws elbv2 create-listener --load-balancer-arn "${LB_ARN}" --port 80 --protocol HTTP \
  --default-actions 'Type=fixed-response,FixedResponseConfig={StatusCode=200,ContentType=text/plain,MessageBody=cdkd-integ}' \
  --query 'Listeners[0].ListenerArn' --output text)
DEFAULT_ACL=$(aws ec2 describe-network-acls --filters "Name=vpc-id,Values=${VPC}" "Name=default,Values=true" --query 'NetworkAcls[0].NetworkAclId' --output text)
FOREIGN_ACL=$(aws ec2 create-network-acl --vpc-id "${VPC}" --query 'NetworkAcl.NetworkAclId' --output text)
ASSOC=$(aws ec2 describe-network-acls --filters "Name=association.subnet-id,Values=${SUBNET_A}" --query "NetworkAcls[0].Associations[?SubnetId=='${SUBNET_A}'].NetworkAclAssociationId | [0]" --output text)
aws ec2 replace-network-acl-association --association-id "${ASSOC}" --network-acl-id "${FOREIGN_ACL}" >/dev/null
[ "$(subnet_acl)" = "${FOREIGN_ACL}" ] || { echo "FAIL: the out-of-band association did not take" >&2; exit 1; }
export CDKD_INTEG_VPC="${VPC}" CDKD_INTEG_SUBNET="${SUBNET_A}" CDKD_INTEG_SUBNET_B="${SUBNET_B}" CDKD_INTEG_LB_ARN="${LB_ARN}"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
echo "    OK: the stack deployed without either child"

echo "==> Phase 2: the listener and the association over the other owner's objects"
RC=0
OUT=$(CDKD_TEST_UPDATE=listener node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1) || RC=$?
expect_refused "${RC}" "A listener already exists on port 80 of load balancer" "this stack does not own it" "the listener create"
[ "$(port80)" = "${FOREIGN_LISTENER}" ] || { echo "FAIL: the other owner's listener changed or is gone after the refused deploy" >&2; exit 1; }
echo "    OK: the other owner's listener is untouched"
RC=0
OUT=$(CDKD_TEST_UPDATE=nacl node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1) || RC=$?
expect_refused "${RC}" "is already associated with network ACL ${FOREIGN_ACL}" "replacing it would move the subnet" "the association create"
[ "$(subnet_acl)" = "${FOREIGN_ACL}" ] || { echo "FAIL: the subnet left the other owner's network ACL after the refused deploy" >&2; exit 1; }
echo "    OK: the subnet is still on the other owner's network ACL"

echo "==> Phase 3: remove the other owner's listener and association, then deploy both"
aws elbv2 delete-listener --listener-arn "${FOREIGN_LISTENER}"
ASSOC=$(aws ec2 describe-network-acls --filters "Name=association.subnet-id,Values=${SUBNET_A}" --query "NetworkAcls[0].Associations[?SubnetId=='${SUBNET_A}'].NetworkAclAssociationId | [0]" --output text)
aws ec2 replace-network-acl-association --association-id "${ASSOC}" --network-acl-id "${DEFAULT_ACL}" >/dev/null
CDKD_TEST_UPDATE=listener,nacl node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
OWN_LISTENER="$(port80)"
[ -n "${OWN_LISTENER}" ] && [ "${OWN_LISTENER}" != "${FOREIGN_LISTENER}" ] || { echo "FAIL: no new listener on port 80 after phase 3" >&2; exit 1; }
STACK_ACL="$(subnet_acl)"
[ "${STACK_ACL}" != "${DEFAULT_ACL}" ] && [ "${STACK_ACL}" != "${FOREIGN_ACL}" ] || { echo "FAIL: the subnet is not on the stack's network ACL after phase 3 (${STACK_ACL})" >&2; exit 1; }
echo "    OK: both creates succeeded once nothing outside the stack held their keys"

echo "==> Phase 4: move the listener and the association to other construct ids"
CDKD_TEST_UPDATE=listener,nacl,renamed node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(port80)" = "${OWN_LISTENER}" ] || { echo "FAIL: the moved listener is not the stack's own listener on port 80 (#7433 refused its own holder, or the old id's delete removed it)" >&2; exit 1; }
[ "$(subnet_acl)" = "${STACK_ACL}" ] || { echo "FAIL: the subnet left the stack's network ACL after the move" >&2; exit 1; }
LIDS="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::ElasticLoadBalancingV2::Listener" or .value.resourceType == "AWS::EC2::SubnetNetworkAclAssociation") | .key] | sort | join(" ")')"
case "${LIDS}" in
  "AssocMoved ListenerMoved") ;;
  *) echo "FAIL: state's listener / association records after the move are '${LIDS}', want 'AssocMoved ListenerMoved'" >&2; exit 1 ;;
esac
echo "    OK: both moved creates landed on the stack's own holders, which the old ids' deletes kept"

echo "==> Phase 4b: a destroy-then-create replacement onto another owner's key keeps the old copy (#7656)"
state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
record_of() { state_json | jq -r --arg k "$1" '.resources[$k] | "\(.provisionedBy) \(.physicalId)"'; }
# The association id that holds the first subnet now.
assoc_a() {
  aws ec2 describe-network-acls --filters "Name=association.subnet-id,Values=${SUBNET_A}" --query "NetworkAcls[0].Associations[?SubnetId=='${SUBNET_A}'].NetworkAclAssociationId | [0]" --output text
}
# Seed both on Cloud Control: `--recreate-via-sdk-provider` acts on a cc-api record.
CDKD_TEST_UPDATE=listener,nacl,renamed node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --recreate-via-cc-api ListenerMoved --recreate-via-cc-api AssocMoved --yes
LISTENER_BEFORE="$(port80)"
ASSOC_BEFORE="$(assoc_a)"
LISTENER_RECORD="$(record_of ListenerMoved)"
ASSOC_RECORD="$(record_of AssocMoved)"
[ "${LISTENER_RECORD}" = "cc-api ${LISTENER_BEFORE}" ] ||
  { echo "FAIL: #7656 premise: ListenerMoved is recorded as '${LISTENER_RECORD}', want 'cc-api ${LISTENER_BEFORE}'" >&2; exit 1; }
[ "${ASSOC_RECORD}" = "cc-api ${ASSOC_BEFORE}" ] ||
  { echo "FAIL: #7656 premise: AssocMoved is recorded as '${ASSOC_RECORD}', want 'cc-api ${ASSOC_BEFORE}'" >&2; exit 1; }
[ "$(subnet_acl)" = "${STACK_ACL}" ] || { echo "FAIL: #7656 premise: the subnet left the stack's network ACL after the seed" >&2; exit 1; }
# The other owner's objects on the keys the replacements will need.
FOREIGN_8080=$(aws elbv2 create-listener --load-balancer-arn "${LB_ARN}" --port 8080 --protocol HTTP \
  --default-actions 'Type=fixed-response,FixedResponseConfig={StatusCode=200,ContentType=text/plain,MessageBody=cdkd-integ}' \
  --query 'Listeners[0].ListenerArn' --output text)
ASSOC_B=$(aws ec2 describe-network-acls --filters "Name=association.subnet-id,Values=${SUBNET_B}" --query "NetworkAcls[0].Associations[?SubnetId=='${SUBNET_B}'].NetworkAclAssociationId | [0]" --output text)
aws ec2 replace-network-acl-association --association-id "${ASSOC_B}" --network-acl-id "${FOREIGN_ACL}" >/dev/null
subnet_b_acl() {
  aws ec2 describe-network-acls --filters "Name=association.subnet-id,Values=${SUBNET_B}" --query 'NetworkAcls[0].NetworkAclId' --output text
}
[ "$(subnet_b_acl)" = "${FOREIGN_ACL}" ] || { echo "FAIL: #7656 premise: the out-of-band association of ${SUBNET_B} did not take" >&2; exit 1; }

RC=0
OUT=$(CDKD_TEST_UPDATE=listener,nacl,renamed,port8080 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --recreate-via-sdk-provider ListenerMoved --yes 2>&1) || RC=$?
expect_refused "${RC}" "A listener already exists on port 8080 of load balancer" "this stack does not own it" "the listener re-create onto port 8080"
[ "$(port80)" = "${LISTENER_BEFORE}" ] ||
  { echo "FAIL: #7656: the old listener ${LISTENER_BEFORE} on port 80 is gone or changed after the refused re-create (the refusal ran after the delete)" >&2; exit 1; }
[ "$(record_of ListenerMoved)" = "${LISTENER_RECORD}" ] || { echo "FAIL: #7656: ListenerMoved's record changed after the refused re-create" >&2; exit 1; }
[ "$(aws elbv2 describe-listeners --listener-arns "${FOREIGN_8080}" --query 'Listeners[0].Port' --output text)" = "8080" ] ||
  { echo "FAIL: #7656: the other owner's port-8080 listener changed or is gone" >&2; exit 1; }
echo "    OK: the listener re-create was refused before the delete; the old listener and its record stay"

RC=0
OUT=$(CDKD_TEST_UPDATE=listener,nacl,renamed,subnetb node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --recreate-via-sdk-provider AssocMoved --yes 2>&1) || RC=$?
expect_refused "${RC}" "Subnet ${SUBNET_B} is already associated with network ACL ${FOREIGN_ACL}" "replacing it would move the subnet" "the association re-create onto ${SUBNET_B}"
[ "$(assoc_a)" = "${ASSOC_BEFORE}" ] && [ "$(subnet_acl)" = "${STACK_ACL}" ] ||
  { echo "FAIL: #7656: ${SUBNET_A} left the stack's association ${ASSOC_BEFORE} after the refused re-create (the refusal ran after the delete)" >&2; exit 1; }
[ "$(record_of AssocMoved)" = "${ASSOC_RECORD}" ] || { echo "FAIL: #7656: AssocMoved's record changed after the refused re-create" >&2; exit 1; }
[ "$(subnet_b_acl)" = "${FOREIGN_ACL}" ] || { echo "FAIL: #7656: ${SUBNET_B} left the other owner's network ACL" >&2; exit 1; }
echo "    OK: the association re-create was refused before the delete; the old association and its record stay"
# The other owner's objects go before the destroy.
aws elbv2 delete-listener --listener-arn "${FOREIGN_8080}"
ASSOC_B=$(aws ec2 describe-network-acls --filters "Name=association.subnet-id,Values=${SUBNET_B}" --query "NetworkAcls[0].Associations[?SubnetId=='${SUBNET_B}'].NetworkAclAssociationId | [0]" --output text)
aws ec2 replace-network-acl-association --association-id "${ASSOC_B}" --network-acl-id "${DEFAULT_ACL}" >/dev/null

echo "==> Phase 5: destroy"
CDKD_TEST_UPDATE=listener,nacl,renamed node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
[ -z "$(port80)" ] || { echo "FAIL: the stack's listener is still on port 80 after destroy" >&2; exit 1; }
[ "$(subnet_acl)" = "${DEFAULT_ACL}" ] || { echo "FAIL: the subnet is not back on the VPC default network ACL after destroy" >&2; exit 1; }
echo "    OK: the stack's listener is gone and the subnet is back on the default network ACL"
assert_gone "state ${STATE_KEY} remains after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"

teardown_other
[ -z "$(other_vpc)" ] || { echo "FAIL: the other owner's VPC ${VPC} survived the teardown" >&2; exit 1; }
trap - EXIT INT TERM
echo ""
echo "[verify] PASS — foreign-holder-creates: a Listener or SubnetNetworkAclAssociation create refuses a holder outside the stack"
