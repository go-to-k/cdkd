#!/usr/bin/env bash
# verify.sh — destroy of a VPC event source mapping and its stack-owned
# security group (go-to-k/cdkd#7934).
#
# Lambda creates a network interface for a mapping placed in a VPC, under the
# function's execution role (RequesterId `<role id>:eni-provisioning-session`,
# a hash Description), and removes it while the mapping is deleting -- but
# only while that role exists. cdkd's delete returned with the mapping still
# `Deleting` and the role was deleted 2 s later: the interface stayed
# `available`, the security group's delete failed with DependencyViolation for
# 16 minutes, and destroy exited 2. CloudFormation waits for the mapping to be
# gone and deletes the same template in about 130 s.
#
# Phases:
#   1. Deploy; wait for Lambda's interface to appear in the stack's security
#      group (the premise: no interface, no test).
#   2. Destroy. It must exit 0, the mapping's delete must wait until the
#      mapping is gone, and the interface, the security group and the state
#      must be gone.
#   3. Deploy again, wait for the interface, then strand it the way cdkd did
#      before the fix: delete the mapping and, at once, the role, out of band.
#      Wait until the interface reads `available` and stays there.
#   4. Destroy. The security group's delete must remove the stranded interface
#      (it is `available`, attached to nothing, and Lambda's provisioning
#      session made it) and exit 0.
#   5. go-to-k/cdkd#7936: create a VPC, subnet and security group OUTSIDE the
#      stack (as an MSK cluster's group is), deploy the mapping into them,
#      wait for its interface.
#   6. Destroy. The role's delete must reach the wait for the interfaces
#      Lambda made under the role (its log line: at least one listing), and no
#      interface of Lambda's provisioning session may be left in the outside
#      group: nothing of the stack's cleans that group. A self-managed Kafka
#      interface goes with the mapping, so this proves the wait is reached,
#      not MSK's late release (minutes after the mapping is gone), which needs
#      a cluster and was measured by hand for #7936.
#   7. go-to-k/cdkd#8667: phase 5 again, then move the mapping and the role
#      onto Cloud Control (--recreate-via-cc-api), whose delete skipped the
#      SDK delete's steps.
#   8. Destroy. The Cloud Control mapping delete must register the mapping
#      and the Cloud Control role delete must wait, as in phase 6.
#   9. go-to-k/cdkd#8667: phase 3 with the stack's security group on Cloud
#      Control, in an outside VPC with the mapping in an outside subnet (so no
#      subnet delete of the stack's cleans the interface): the group's handler
#      waits on the stranded interface instead of refusing.
#  10. Destroy. The Cloud Control delete of the group must clean the stranded
#      interface first, as in phase 4.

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

export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off

STACK="CdkdLambdaEsmVpcDestroyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FN="${STACK}-fn"
ROLE="${STACK}-role"
SG_DESCRIPTION="cdkd #7934 event source mapping interfaces"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="$(mktemp -t lambda-esm-vpc-destroy.XXXXXX)"

# The stack's security group, by its fixed description (`None` when none). A
# failed read fails the caller under set -e.
stack_sg() {
  aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=description,Values=${SG_DESCRIPTION}" \
    --query 'SecurityGroups[0].GroupId' --output text
}

# `<id> <status>` of each interface Lambda's provisioning session made in $1.
mapping_enis() {
  aws ec2 describe-network-interfaces --region "${REGION}" \
    --filters "Name=group-id,Values=$1" "Name=requester-id,Values=*:eni-provisioning-session" \
    --query 'NetworkInterfaces[].[NetworkInterfaceId,Status]' --output text
}

# Best-effort: the stranded interfaces in this fixture's own security group,
# so a failed run's VPC can be deleted. Scope guard first: only an `sg-` id
# the fixed description found.
sweep_stranded_enis() { (
  set +eu
  local sg
  sg="$(stack_sg)"
  case "${sg}" in
    sg-?*) ;;
    *)
      echo "WARN: teardown sweep refused — no security group with this fixture's description" >&2
      exit 0
      ;;
  esac
  for eni in $(aws ec2 describe-network-interfaces --region "${REGION}" \
    --filters "Name=group-id,Values=${sg}" "Name=status,Values=available" \
    "Name=requester-id,Values=*:eni-provisioning-session" \
    --query 'NetworkInterfaces[].NetworkInterfaceId' --output text 2>/dev/null); do
    aws ec2 delete-network-interface --network-interface-id "${eni}" --region "${REGION}" >/dev/null 2>&1
  done
  true
); }

# The outside network of phase 5, by its Name tag (`None` when absent).
FOREIGN_TAG="cdkd-7936-foreign"
foreign_vpc() {
  aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${FOREIGN_TAG}" \
    --query 'Vpcs[0].VpcId' --output text
}

# Best-effort: delete phase 5's outside network, sweeping any interface
# Lambda's provisioning session stranded in its group first.
cleanup_foreign() { (
  set +eu
  local vpc
  vpc="$(foreign_vpc 2>/dev/null)"
  case "${vpc}" in vpc-?*) ;; *) exit 0 ;; esac
  # Phase 9 puts the stack's own group (by its description) in this VPC too.
  for sg in $(aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=vpc-id,Values=${vpc}" "Name=group-name,Values=${FOREIGN_TAG}" \
    --query 'SecurityGroups[].GroupId' --output text 2>/dev/null) \
    $(aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=vpc-id,Values=${vpc}" "Name=description,Values=${SG_DESCRIPTION}" \
    --query 'SecurityGroups[].GroupId' --output text 2>/dev/null); do
    for eni in $(aws ec2 describe-network-interfaces --region "${REGION}" \
      --filters "Name=group-id,Values=${sg}" "Name=status,Values=available" \
      "Name=requester-id,Values=*:eni-provisioning-session" \
      --query 'NetworkInterfaces[].NetworkInterfaceId' --output text 2>/dev/null); do
      aws ec2 delete-network-interface --network-interface-id "${eni}" --region "${REGION}" >/dev/null 2>&1
    done
    aws ec2 delete-security-group --group-id "${sg}" --region "${REGION}" >/dev/null 2>&1
  done
  for subnet in $(aws ec2 describe-subnets --region "${REGION}" --filters "Name=vpc-id,Values=${vpc}" \
    --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
    aws ec2 delete-subnet --subnet-id "${subnet}" --region "${REGION}" >/dev/null 2>&1
  done
  aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" >/dev/null 2>&1
  true
); }

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    for uuid in $(aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
      --query 'EventSourceMappings[].UUID' --output text 2>/dev/null); do
      aws lambda delete-event-source-mapping --uuid "${uuid}" --region "${REGION}" >/dev/null 2>&1
    done
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    sweep_stranded_enis
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  aws lambda delete-function --function-name "${FN}" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1
  cleanup_foreign
  rm -f "${LOG}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

# Deploy, then wait (up to 6 min; measured ~1 min) for the mapping's interface.
# Called in an `||` context, where set -e is off inside: every failing step
# returns explicitly.
# Extra synth arguments (phase 5: `-c foreignNet=...`); empty for phases 1-4.
CTX=()
deploy_and_wait_for_eni() {
  node "${LOCAL_DIST}" deploy "${STACK}" ${CTX[@]+"${CTX[@]}"} "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes || return 1
  UUID="$(aws lambda list-event-source-mappings --function-name "${FN}" --region "${REGION}" \
    --query 'EventSourceMappings[0].UUID' --output text)" || return 1
  [ -n "${UUID}" ] && [ "${UUID}" != "None" ] || { echo "FAIL: no event source mapping on ${FN}" >&2; exit 1; }
  # The group THIS deploy's mapping names (a stale same-description group from
  # an earlier failed run cannot be picked).
  SG="$(aws lambda get-event-source-mapping --uuid "${UUID}" --region "${REGION}" \
    --query "SourceAccessConfigurations[?Type=='VPC_SECURITY_GROUP'].URI | [0]" --output text)" || return 1
  SG="${SG#security_group:}"
  case "${SG}" in
    sg-?*) ;;
    *) echo "FAIL: the mapping names no security group (read '${SG}')" >&2; exit 1 ;;
  esac
  ENI=""
  for _ in $(seq 1 36); do
    ENI="$(mapping_enis "${SG}" | awk 'NR==1{print $1}')"
    [ -n "${ENI}" ] && break
    sleep 10
  done
  [ -n "${ENI}" ] || { echo "FAIL: Lambda created no interface for the mapping in ${SG} within 6 min (premise)" >&2; exit 1; }
  echo "    OK: mapping ${UUID} has interface ${ENI} in ${SG}"
}

# go-to-k/cdkd#8667: the logical id of the stack's record of type $1.
record_id_of_type() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -r --arg t "$1" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key][0] // ""'
}

# go-to-k/cdkd#8667: move the records of the given types onto Cloud Control
# (--recreate-via-cc-api), then wait for the replaced mapping's interface.
recreate_on_cc_and_wait_for_eni() {
  local args=() id t
  for t in "$@"; do
    id="$(record_id_of_type "${t}")"
    [ -n "${id}" ] || { echo "FAIL: no ${t} record to move onto Cloud Control" >&2; exit 1; }
    args+=(--recreate-via-cc-api "${id}")
  done
  deploy_and_wait_for_eni "${args[@]}" --force-stateful-recreation || return 1
  for t in "$@"; do
    id="$(record_id_of_type "${t}")"
    local by
    by="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "${id}" '.resources[$id].provisionedBy // ""')"
    [ "${by}" = "cc-api" ] || { echo "FAIL: premise: ${id} (${t}) is provisioned by '${by}' after --recreate-via-cc-api, not Cloud Control (the #8667 route)" >&2; exit 1; }
  done
  echo "    OK: $* recorded cc-api"
}

# After the role is deleted out of band: wait until the mapping's interface is
# `available` (stranded, STRANDED=1). AWS has also been seen removing it on
# its own (InvalidNetworkInterfaceID.NotFound): STRANDED=0, and the destroy's
# cleanup then has nothing to prove. Anything else fails the premise.
wait_stranded() {
  local out rc
  STRANDED=""
  for _ in $(seq 1 60); do
    out="$(aws ec2 describe-network-interfaces --network-interface-ids "${ENI}" --region "${REGION}" \
      --query 'NetworkInterfaces[0].Status' --output text 2>&1)" && rc=0 || rc=$?
    if [ "${rc}" -ne 0 ]; then
      # Only EC2's own not-found code is "AWS removed it"; any other failed
      # read (a throttle, a denial) fails the premise rather than reading as gone.
      if grep -q 'InvalidNetworkInterfaceID.NotFound' <<<"${out}"; then STRANDED=0; return 0; fi
      echo "FAIL: reading interface ${ENI} failed: ${out}" >&2
      exit 1
    fi
    if [ "${out}" = "available" ]; then STRANDED=1; return 0; fi
    sleep 10
  done
  echo "FAIL: interface ${ENI} read '${out}', not available, 10 min after the role was deleted (premise)" >&2
  exit 1
}

# Whether the destroy's cleanup (label $1) deleted the stranded interface. A
# run where AWS removed it first (STRANDED=0, or the cleanup never listed it)
# is a NOTE, not a pass of the arm; a cleanup that listed it and left it fails.
assert_cleaned_stranded() {
  local label="$1" issue="$2"
  if grep -q "${label}: deleted Lambda ENI ${ENI}" "${LOG}"; then
    echo "    OK: the ${label} cleanup deleted the stranded interface ${ENI} (${issue})"
  elif [ "${STRANDED}" = "0" ] || ! grep -qF "${ENI}" "${LOG}"; then
    echo "    NOTE (${issue}): AWS removed interface ${ENI} itself before the cleanup listed it; this run does not exercise the cleanup"
  else
    tail -60 "${LOG}" >&2
    echo "FAIL: the ${label} cleanup listed the stranded interface ${ENI} but did not delete it (${issue})" >&2
    exit 1
  fi
}

# --- Phase 1 / 2: deploy, destroy ------------------------------------------
echo "==> Phase 1: deploy"
deploy_and_wait_for_eni || { echo "FAIL: deploy / interface wait failed" >&2; exit 1; }

echo "==> Phase 2: destroy"
START=$(date +%s)
if ! node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose >"${LOG}" 2>&1; then
  tail -60 "${LOG}" >&2
  echo "FAIL: destroy failed (go-to-k/cdkd#7934: the security group's delete is blocked by the mapping's interface)" >&2
  exit 1
fi
echo "    OK: destroy exited 0 in $(( $(date +%s) - START ))s"
if ! grep -q 'Event source mapping Esm is gone' "${LOG}"; then
  echo "FAIL: the mapping's delete did not wait until the mapping was gone (#7934)" >&2
  exit 1
fi
echo "    OK: the mapping's delete waited until it was gone"
assert_gone "mapping ${UUID} still exists after destroy" aws lambda get-event-source-mapping --uuid "${UUID}" --region "${REGION}"
assert_gone "interface ${ENI} still exists after destroy" aws ec2 describe-network-interfaces --network-interface-ids "${ENI}" --region "${REGION}"
assert_gone "security group ${SG} still exists after destroy" aws ec2 describe-security-groups --group-ids "${SG}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: mapping, interface, security group and state gone"

# --- Phase 3 / 4: a stranded interface -------------------------------------
echo "==> Phase 3: deploy again, then strand the interface as cdkd did before the fix"
deploy_and_wait_for_eni || { echo "FAIL: deploy / interface wait failed" >&2; exit 1; }
aws lambda delete-event-source-mapping --uuid "${UUID}" --region "${REGION}" >/dev/null
aws iam detach-role-policy --role-name "${ROLE}" \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole
aws iam delete-role-policy --role-name "${ROLE}" --policy-name EsmVpcAccess
aws iam delete-role --role-name "${ROLE}"
wait_stranded
[ "${STRANDED}" = 1 ] && echo "    OK: interface ${ENI} is available with its role gone (stranded)"

echo "==> Phase 4: destroy with the stranded interface"
if ! node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose >"${LOG}" 2>&1; then
  tail -60 "${LOG}" >&2
  echo "FAIL: destroy failed on the stranded interface (#7934: the security group's cleanup did not remove it)" >&2
  exit 1
fi
if grep -q "cleanupSubnetLambdaEnis: deleted Lambda ENI ${ENI}" "${LOG}"; then
  echo "    OK: the subnet cleanup deleted the stranded interface ${ENI} (#7934)"
else
  assert_cleaned_stranded cleanupSecurityGroupLambdaEnis '#7934'
fi
assert_gone "interface ${ENI} still exists after destroy" aws ec2 describe-network-interfaces --network-interface-ids "${ENI}" --region "${REGION}"
assert_gone "security group ${SG} still exists after destroy" aws ec2 describe-security-groups --group-ids "${SG}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1 || true
echo "    OK: stranded interface removed, security group and state gone"

# --- Phase 5 / 6: the interface in a group outside the stack (#7936) --------
echo "==> Phase 5: deploy the mapping into a VPC, subnet and security group outside the stack"
cleanup_foreign
FVPC="$(aws ec2 create-vpc --cidr-block 10.80.0.0/16 --region "${REGION}" \
  --tag-specifications "ResourceType=vpc,Tags=[{Key=Name,Value=${FOREIGN_TAG}}]" \
  --query 'Vpc.VpcId' --output text)"
# Not use1-az3: Lambda refuses VPC networking there.
AZ="$(aws ec2 describe-availability-zones --region "${REGION}" \
  --query "AvailabilityZones[?ZoneId!='use1-az3'] | [0].ZoneName" --output text)"
FSUBNET="$(aws ec2 create-subnet --vpc-id "${FVPC}" --cidr-block 10.80.0.0/24 --availability-zone "${AZ}" \
  --region "${REGION}" --query 'Subnet.SubnetId' --output text)"
FSG="$(aws ec2 create-security-group --vpc-id "${FVPC}" --group-name "${FOREIGN_TAG}" \
  --description "cdkd #7936 group outside the stack" --region "${REGION}" --query 'GroupId' --output text)"
case "${FSG}" in sg-?*) ;; *) echo "FAIL: could not create the outside security group (read '${FSG}')" >&2; exit 1 ;; esac
CTX=(-c "foreignNet=${FSUBNET},${FSG}")
deploy_and_wait_for_eni || { echo "FAIL: deploy / interface wait failed" >&2; exit 1; }
[ "${SG}" = "${FSG}" ] || { echo "FAIL: the mapping names ${SG}, not the outside group ${FSG}" >&2; exit 1; }

echo "==> Phase 6: destroy; the role's delete reaches the wait for the interfaces made under it"
if ! node "${LOCAL_DIST}" destroy "${STACK}" "${CTX[@]}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose >"${LOG}" 2>&1; then
  tail -60 "${LOG}" >&2
  echo "FAIL: destroy failed with the mapping in an outside group" >&2
  exit 1
fi
if ! grep -qE 'Network interfaces of event source mapping\(s\) Esm under IAM role FnRole[0-9A-F]* is gone' "${LOG}"; then
  echo "FAIL: the role's delete did not wait for the mapping's interfaces (#7936)" >&2
  exit 1
fi
echo "    OK: the role's delete listed the interfaces under it and found none left"
LEFT="$(mapping_enis "${FSG}")"
[ -z "${LEFT}" ] || { echo "FAIL: interface(s) of Lambda's provisioning session left in the outside group ${FSG}: ${LEFT} (#7936)" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: no interface left in the outside group"
aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1 || true

# --- Phase 7 / 8: the mapping and the role on Cloud Control (#8667) ---------
echo "==> Phase 7: phase 5 again, then the mapping and the role onto Cloud Control"
cleanup_foreign
FVPC="$(aws ec2 create-vpc --cidr-block 10.80.0.0/16 --region "${REGION}" \
  --tag-specifications "ResourceType=vpc,Tags=[{Key=Name,Value=${FOREIGN_TAG}}]" \
  --query 'Vpc.VpcId' --output text)"
FSUBNET="$(aws ec2 create-subnet --vpc-id "${FVPC}" --cidr-block 10.80.0.0/24 --availability-zone "${AZ}" \
  --region "${REGION}" --query 'Subnet.SubnetId' --output text)"
FSG="$(aws ec2 create-security-group --vpc-id "${FVPC}" --group-name "${FOREIGN_TAG}" \
  --description "cdkd #7936 group outside the stack" --region "${REGION}" --query 'GroupId' --output text)"
case "${FSG}" in sg-?*) ;; *) echo "FAIL: could not create the outside security group (read '${FSG}')" >&2; exit 1 ;; esac
CTX=(-c "foreignNet=${FSUBNET},${FSG}")
deploy_and_wait_for_eni || { echo "FAIL: deploy / interface wait failed" >&2; exit 1; }
recreate_on_cc_and_wait_for_eni AWS::Lambda::EventSourceMapping AWS::IAM::Role \
  || { echo "FAIL: the move onto Cloud Control / interface wait failed" >&2; exit 1; }
[ "${SG}" = "${FSG}" ] || { echo "FAIL: the mapping names ${SG}, not the outside group ${FSG}" >&2; exit 1; }

echo "==> Phase 8: destroy; the Cloud Control role delete waits for the interfaces made under it (#8667)"
if ! node "${LOCAL_DIST}" destroy "${STACK}" "${CTX[@]}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose >"${LOG}" 2>&1; then
  tail -60 "${LOG}" >&2
  echo "FAIL: destroy failed with the Cloud Control mapping in an outside group" >&2
  exit 1
fi
if ! grep -qE 'Network interfaces of event source mapping\(s\) Esm under IAM role FnRole[0-9A-F]* is gone' "${LOG}"; then
  echo "FAIL: the Cloud Control role delete did not wait for the Cloud Control mapping's interfaces (#8667)" >&2
  exit 1
fi
LEFT="$(mapping_enis "${FSG}")"
[ -z "${LEFT}" ] || { echo "FAIL: interface(s) of Lambda's provisioning session left in the outside group ${FSG}: ${LEFT} (#8667)" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: the Cloud Control role delete waited, no interface left in the outside group"
aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1 || true
cleanup_foreign
CTX=()

# --- Phase 9 / 10: the security group on Cloud Control (#8667) --------------
echo "==> Phase 9: phase 3 with the stack's security group on Cloud Control, in an outside subnet"
FVPC="$(aws ec2 create-vpc --cidr-block 10.80.0.0/16 --region "${REGION}" \
  --tag-specifications "ResourceType=vpc,Tags=[{Key=Name,Value=${FOREIGN_TAG}}]" \
  --query 'Vpc.VpcId' --output text)"
FSUBNET="$(aws ec2 create-subnet --vpc-id "${FVPC}" --cidr-block 10.80.0.0/24 --availability-zone "${AZ}" \
  --region "${REGION}" --query 'Subnet.SubnetId' --output text)"
case "${FSUBNET}" in subnet-?*) ;; *) echo "FAIL: could not create the outside subnet (read '${FSUBNET}')" >&2; exit 1 ;; esac
CTX=(-c "foreignSubnetOwnSg=${FSUBNET},${FVPC}")
deploy_and_wait_for_eni || { echo "FAIL: deploy / interface wait failed" >&2; exit 1; }
recreate_on_cc_and_wait_for_eni AWS::EC2::SecurityGroup \
  || { echo "FAIL: the move onto Cloud Control / interface wait failed" >&2; exit 1; }
aws lambda delete-event-source-mapping --uuid "${UUID}" --region "${REGION}" >/dev/null
aws iam detach-role-policy --role-name "${ROLE}" \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole
aws iam delete-role-policy --role-name "${ROLE}" --policy-name EsmVpcAccess
aws iam delete-role --role-name "${ROLE}"
wait_stranded
[ "${STRANDED}" = 1 ] && echo "    OK: interface ${ENI} in the Cloud Control group ${SG} is stranded"

echo "==> Phase 10: destroy; the Cloud Control group delete cleans the stranded interface first (#8667)"
if ! node "${LOCAL_DIST}" destroy "${STACK}" "${CTX[@]}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose >"${LOG}" 2>&1; then
  tail -60 "${LOG}" >&2
  echo "FAIL: destroy failed on the stranded interface in the Cloud Control group (#8667)" >&2
  exit 1
fi
assert_cleaned_stranded cleanupSecurityGroupLambdaEnis '#8667'
assert_gone "interface ${ENI} still exists after destroy" aws ec2 describe-network-interfaces --network-interface-ids "${ENI}" --region "${REGION}"
assert_gone "security group ${SG} still exists after destroy" aws ec2 describe-security-groups --group-ids "${SG}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws logs delete-log-group --log-group-name "/aws/lambda/${FN}" --region "${REGION}" >/dev/null 2>&1 || true
echo "    OK: stranded interface removed by the Cloud Control group delete, group and state gone"
cleanup_foreign
CTX=()

echo "[verify] PASS — lambda-esm-vpc-destroy (#7934: mapping delete waits until gone; stranded mapping interface cleaned; #7936: the role waits for the interfaces in an outside group; #8667: the same on Cloud Control)"
