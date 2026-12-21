#!/usr/bin/env bash
# verify.sh — cdkd SageMaker domain VpcId change (go-to-k/cdkd#7126).
#
# CloudFormation replaces an AWS::SageMaker::Domain on a VpcId change; Cloud
# Control refuses it in place (NotUpdatable). The type is stateful, so cdkd
# plans the replacement and refuses it before any call without
# --force-stateful-recreation. DomainName is required and create-only, so with
# the flag the create-first replacement collides with the domain keeping the
# name, and cdkd refuses that too, deleting nothing (CloudFormation's execution
# failed the same way, AlreadyExists).
#
# Phases:
#   1. Deploy the domain in the account's default VPC. Assert it is InService
#      there, and record its id and home EFS.
#   2. Re-deploy with CDKD_TEST_VPC_MOVE=true (VpcId -> the stack's second VPC):
#      2a. WITHOUT --force-stateful-recreation: refused before any call, naming
#          Domain, VpcId, the CloudFormation measurement and the flag. Never the
#          pre-fix in-place update Cloud Control refuses (NotUpdatable).
#      2b. WITH the flag: the create-first replacement collides on DomainName
#          and is refused, deleting nothing.
#      Each: the domain keeps its id and VPC, and no second domain exists.
#   2c. CDKD_TEST_SUBNET_DOMAIN=declared: a second domain (no home EFS) on a
#       subnet the stack creates in the default VPC.
#   2d. CDKD_TEST_SUBNET_DOMAIN=removal: its SubnetIds leave the template. AWS
#       keeps them (#8040 batch 13), so the state keeps the list only as
#       observed, with no recorded dependency on the subnet.
#   3. Destroy. Assert the second domain is ordered before the subnet it still
#      holds (the retained-id delete edge), both domains, the subnet and the
#      state are gone, then sweep the home EFS and the NFS security groups
#      SageMaker leaves behind.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="CdkdSageMakerDomainVpcExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Per run, so the cleanup's by-name sweep only ever finds this run's domains.
DOMAIN_NAME="cdkd-integ-sm-dvpc-$(date +%s)-$$"
export CDKD_TEST_DOMAIN_NAME="${DOMAIN_NAME}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The ids of every domain named DOMAIN_NAME, one per word. No `| [0]` or
# `length()`: the CLI applies --query per page.
domain_ids() { # usage: domain_ids [name] (default DOMAIN_NAME)
  local out
  out="$(aws sagemaker list-domains --region "${REGION}" \
    --query "Domains[?DomainName=='${1:-${DOMAIN_NAME}}'].DomainId" --output text)" || return 1
  printf '%s\n' "${out}" | tr '\t' '\n' | grep '^d-' || true
}

# "<id>\t<status>\t<vpc>" of the domain named DOMAIN_NAME, or empty.
domain_row() {
  local ids id
  ids="$(domain_ids)" || return 1
  id="${ids%%$'\n'*}"
  case "${id}" in
    d-?*) aws sagemaker describe-domain --domain-id "${id}" --region "${REGION}" \
      --query '[DomainId,Status,VpcId]' --output text ;;
  esac
}

domain_count() {
  local ids
  ids="$(domain_ids)" || return 1
  printf '%s\n' "${ids}" | grep -c '^d-' || true
}

# Deletes a domain's leftover home EFS (mount targets first) and the two
# security groups SageMaker made for it. Each id is guarded: an empty one
# would match every file system or group.
sweep_domain_leftovers() { ( # usage: sweep_domain_leftovers <domain-id> <efs-id> <domain's vpc-id>
  set +eu
  dom="$1" efs="$2" vpc="$3"
  case "${dom}" in
    d-?*) ;;
    *) echo "    WARN: teardown sweep refused a domain id outside d-*: '${dom:-<empty>}'" >&2
       exit 0 ;;
  esac
  case "${efs}" in
    none) ;; # a domain created without a home EFS
    fs-?*)
      for mt in $(aws efs describe-mount-targets --file-system-id "${efs}" --region "${REGION}" \
        --query 'MountTargets[].MountTargetId' --output text 2>/dev/null); do
        aws efs delete-mount-target --mount-target-id "${mt}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      for i in $(seq 1 30); do
        n="$(aws efs describe-mount-targets --file-system-id "${efs}" --region "${REGION}" \
          --query 'length(MountTargets)' --output text 2>/dev/null)"
        [ "${n}" = "0" ] && break
        sleep 10
      done
      aws efs delete-file-system --file-system-id "${efs}" --region "${REGION}" >/dev/null 2>&1 || true
      ;;
    *) echo "    WARN: teardown sweep refused an EFS id outside fs-*: '${efs:-<empty>}'" >&2 ;;
  esac
  # Only groups in the VPC the domain was read in.
  case "${vpc}" in
    vpc-?*) ;;
    *) echo "    WARN: teardown sweep refused NFS groups of ${dom} without its VPC: '${vpc:-<empty>}'" >&2
       exit 0 ;;
  esac
  # The inbound group allows the outbound one: revoke both sides first.
  sgs="$(aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=vpc-id,Values=${vpc}" "Name=group-name,Values=security-group-for-inbound-nfs-${dom},security-group-for-outbound-nfs-${dom}" \
    --query 'SecurityGroups[].GroupId' --output text 2>/dev/null)"
  for sg in ${sgs}; do
    perms="$(aws ec2 describe-security-groups --group-ids "${sg}" --region "${REGION}" \
      --query 'SecurityGroups[0].IpPermissions' --output json 2>/dev/null)"
    [ -n "${perms}" ] && [ "${perms}" != "[]" ] \
      && aws ec2 revoke-security-group-ingress --group-id "${sg}" --ip-permissions "${perms}" --region "${REGION}" >/dev/null 2>&1
    perms="$(aws ec2 describe-security-groups --group-ids "${sg}" --region "${REGION}" \
      --query 'SecurityGroups[0].IpPermissionsEgress' --output json 2>/dev/null)"
    [ -n "${perms}" ] && [ "${perms}" != "[]" ] \
      && aws ec2 revoke-security-group-egress --group-id "${sg}" --ip-permissions "${perms}" --region "${REGION}" >/dev/null 2>&1
  done
  for sg in ${sgs}; do
    for i in $(seq 1 12); do
      aws ec2 delete-security-group --group-id "${sg}" --region "${REGION}" >/dev/null 2>&1 && break
      sleep 10
    done
  done
) }

wait_domain_gone() { # usage: wait_domain_gone <domain-id>
  local i
  for i in $(seq 1 60); do
    gone_probe aws sagemaker describe-domain --domain-id "$1" --region "${REGION}" && return 0
    sleep 10
  done
  return 1
}

DOMAIN_ID=""
EFS_ID=""
DEFAULT_VPC=""
# A failure message never prints an account id or a local path.
mask() { sed -E -e 's/[0-9]{12}/<ACCOUNT_ID>/g' -e "s|${HOME}|~|g"; }
# usage: show_log <file> -> its result rows and error lines only, masked
show_log() {
  sed $'s/\033\\[[0-9;]*m//g' "$1" | grep -E '(✓|⚠|✗) | (ERROR|WARN) |^(Error|FAIL)' | tail -40 | mask >&2 || true
}
SUBNET_DOMAIN_NAME="${DOMAIN_NAME}-s"
SUBNET_DOMAIN_ID=""
# The VPC each domain was READ in, set only after the read; the sweeps refuse
# a domain whose VPC is still unknown.
DOMAIN_VPC=""
SUBNET_DOMAIN_VPC=""

# The domain ids this stack's state records, one per word (empty without one).
recorded_domain_ids() {
  [ -n "${STATE_BUCKET:-}" ] || return 0
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" 2>/dev/null | python3 -c '
import json, sys
try:
    s = json.load(sys.stdin)
except ValueError:
    sys.exit(0)
for v in (s.get("resources") or {}).values():
    if v.get("resourceType") == "AWS::SageMaker::Domain":
        pid = str(v.get("physicalId") or "").rsplit("/", 1)[-1]
        if pid.startswith("d-"):
            print(pid)
' 2>/dev/null || true
}

cdkd_state_destroy() {
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Every live domain under the name, read BEFORE `state destroy` (which may
  # delete one and leave its EFS and groups with no id to find them by).
  local id efs vpc pairs=""
  # Plus every domain the state records: an earlier run killed before its
  # trap ran used another per-run name, and `state destroy` deletes its
  # domain without its EFS and groups.
  for id in $(domain_ids 2>/dev/null) $(domain_ids "${SUBNET_DOMAIN_NAME}" 2>/dev/null) $(recorded_domain_ids); do
    case " ${pairs} " in *" ${id}:"*) continue ;; esac
    efs="$(aws sagemaker describe-domain --domain-id "${id}" --region "${REGION}" \
      --query HomeEfsFileSystemId --output text 2>/dev/null)"
    vpc="$(aws sagemaker describe-domain --domain-id "${id}" --region "${REGION}" \
      --query VpcId --output text 2>/dev/null)"
    pairs="${pairs} ${id}:${efs}:${vpc}"
  done
  cdkd_state_destroy
  for pair in ${pairs}; do
    id="${pair%%:*}"
    vpc="${pair##*:}"
    efs="${pair#*:}"
    efs="${efs%:*}"
    aws sagemaker delete-domain --domain-id "${id}" --region "${REGION}" \
      --retention-policy HomeEfsFileSystem=Delete >/dev/null 2>&1
    # In a subshell: gone_probe exits on an undetermined probe.
    ( wait_domain_gone "${id}" ) >/dev/null 2>&1
    sweep_domain_leftovers "${id}" "${efs}" "${vpc}"
  done
  # A domain this run deleted itself (destroy) leaves its EFS and groups.
  [ -n "${DOMAIN_ID}" ] && sweep_domain_leftovers "${DOMAIN_ID}" "${EFS_ID}" "${DOMAIN_VPC}"
  [ -n "${SUBNET_DOMAIN_ID}" ] && sweep_domain_leftovers "${SUBNET_DOMAIN_ID}" none "${SUBNET_DOMAIN_VPC}"
  # The stack subnet, by this run's tag in the default VPC, once no domain holds it.
  case "${DOMAIN_NAME}:${DEFAULT_VPC}" in
    cdkd-integ-sm-dvpc-?*:vpc-?*)
      for sn in $(aws ec2 describe-subnets --region "${REGION}" \
        --filters "Name=vpc-id,Values=${DEFAULT_VPC}" "Name=tag:cdkd-integ-run,Values=${DOMAIN_NAME}" \
        --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
        aws ec2 delete-subnet --subnet-id "${sn}" --region "${REGION}" >/dev/null 2>&1
      done
      ;;
    *) echo "    WARN: teardown sweep refused a subnet sweep outside cdkd-integ-sm-dvpc-* in a resolved default VPC: '${DOMAIN_NAME:-<empty>}' '${DEFAULT_VPC:-<empty>}'" >&2 ;;
  esac
  # Again, now the sweep is done: a domain a replacement put in the stack's
  # target VPC leaves an EFS and groups there that block that VPC's delete
  # in the first pass.
  [ -n "${pairs}" ] && cdkd_state_destroy
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

DEFAULT_VPC="$(aws ec2 describe-vpcs --region "${REGION}" --filters Name=is-default,Values=true \
  --query 'Vpcs[0].VpcId' --output text)"
case "${DEFAULT_VPC}" in
  vpc-?*) ;;
  *) echo "FAIL: #7126 premise: no default VPC in ${REGION} (got '${DEFAULT_VPC}')" >&2
     exit 1 ;;
esac
DEFAULT_SUBNET="$(aws ec2 describe-subnets --region "${REGION}" \
  --filters "Name=vpc-id,Values=${DEFAULT_VPC}" Name=default-for-az,Values=true \
  --query 'Subnets[0].SubnetId' --output text)"
case "${DEFAULT_SUBNET}" in
  subnet-?*) ;;
  *) echo "FAIL: #7126 premise: no default subnet in ${DEFAULT_VPC} (got '${DEFAULT_SUBNET}')" >&2
     exit 1 ;;
esac
export CDKD_TEST_DEFAULT_VPC_ID="${DEFAULT_VPC}" CDKD_TEST_DEFAULT_SUBNET_ID="${DEFAULT_SUBNET}"
# The phase 2c subnet: the default subnet's AZ (the domain works there) and a
# random free /28 from the top quarter of the default VPC's range.
CDKD_TEST_STACK_SUBNET_AZ="$(aws ec2 describe-subnets --subnet-ids "${DEFAULT_SUBNET}" --region "${REGION}" \
  --query 'Subnets[0].AvailabilityZone' --output text)"
VPC_CIDR="$(aws ec2 describe-vpcs --vpc-ids "${DEFAULT_VPC}" --region "${REGION}" --query 'Vpcs[0].CidrBlock' --output text)"
USED_CIDRS="$(aws ec2 describe-subnets --region "${REGION}" --filters "Name=vpc-id,Values=${DEFAULT_VPC}" \
  --query 'Subnets[].CidrBlock' --output text)"
CDKD_TEST_STACK_SUBNET_CIDR="$(python3 -c '
import ipaddress, random, sys
vpc = ipaddress.ip_network(sys.argv[1])
used = [ipaddress.ip_network(c) for c in sys.argv[2].split()]
quarter = list(vpc.subnets(new_prefix=vpc.prefixlen + 2))[-1]
free = [n for n in quarter.subnets(new_prefix=28) if not any(n.overlaps(u) for u in used)]
print(random.choice(free) if free else "")
' "${VPC_CIDR}" "${USED_CIDRS}")"
case "${CDKD_TEST_STACK_SUBNET_AZ}:${CDKD_TEST_STACK_SUBNET_CIDR}" in
  ?*-?*:?*/28) ;;
  *) echo "FAIL: #8040 premise: no AZ or free /28 for the stack subnet in ${DEFAULT_VPC} (got '${CDKD_TEST_STACK_SUBNET_AZ}', '${CDKD_TEST_STACK_SUBNET_CIDR}')" >&2
     exit 1 ;;
esac
export CDKD_TEST_STACK_SUBNET_AZ CDKD_TEST_STACK_SUBNET_CIDR

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

# --- Phase 1: deploy in the default VPC -------------------------------
echo "==> Phase 1: deploy the domain in the default VPC ${DEFAULT_VPC}"
env -u CDKD_TEST_VPC_MOVE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

read -r DOMAIN_ID P1_STATUS P1_VPC <<<"$(domain_row)"
case "${DOMAIN_ID}" in
  d-?*) ;;
  *) echo "FAIL: domain ${DOMAIN_NAME} not found after Phase 1" >&2
     exit 1 ;;
esac
if [ "${P1_STATUS}" != "InService" ] || [ "${P1_VPC}" != "${DEFAULT_VPC}" ]; then
  echo "FAIL: domain ${DOMAIN_ID} is '${P1_STATUS}' in '${P1_VPC}' after Phase 1 (expected InService in ${DEFAULT_VPC})" >&2
  exit 1
fi
EFS_ID="$(aws sagemaker describe-domain --domain-id "${DOMAIN_ID}" --region "${REGION}" \
  --query HomeEfsFileSystemId --output text)"
# Premises of the leftover sweep: the home EFS and the two NFS groups it names.
case "${EFS_ID}" in
  fs-?*) ;;
  *) echo "FAIL: #7126 premise: domain ${DOMAIN_ID} reports no home EFS (got '${EFS_ID}')" >&2
     exit 1 ;;
esac
NFS_SGS="$(aws ec2 describe-security-groups --region "${REGION}" \
  --filters "Name=group-name,Values=security-group-for-inbound-nfs-${DOMAIN_ID},security-group-for-outbound-nfs-${DOMAIN_ID}" \
  --query 'SecurityGroups[].GroupId' --output text)"
NFS_SG_COUNT="$(printf '%s\n' "${NFS_SGS}" | tr '\t' '\n' | grep -c '^sg-' || true)"
if [ "${NFS_SG_COUNT}" != "2" ]; then
  echo "FAIL: #7126 premise: ${NFS_SG_COUNT} NFS security groups named for ${DOMAIN_ID} (expected 2: the sweep would miss them)" >&2
  exit 1
fi
DOMAIN_VPC="${P1_VPC}"
echo "    domain ${DOMAIN_ID} InService in ${DEFAULT_VPC} (home EFS ${EFS_ID})"

# The domain keeps its id and VPC, and no second domain holds the name.
assert_domain_untouched() { # usage: assert_domain_untouched <phase>
  local id status vpc count
  read -r id status vpc <<<"$(domain_row)"
  if [ "${id}" != "${DOMAIN_ID}" ] || [ "${vpc}" != "${DEFAULT_VPC}" ]; then
    echo "FAIL: #7126 ($1): the refused deploy changed the domain (id '${id}', VPC '${vpc}'; expected ${DOMAIN_ID} in ${DEFAULT_VPC})" >&2
    exit 1
  fi
  count="$(domain_count)"
  if [ "${count}" != "1" ]; then
    echo "FAIL: #7126 ($1): ${count} domains named ${DOMAIN_NAME} after the refused deploy (expected 1)" >&2
    exit 1
  fi
}

# --- Phase 2a: move the VPC without the flag ---------------------------
echo "==> Phase 2a: the VpcId change WITHOUT --force-stateful-recreation (#7126)"
P2A_LOG="$(mktemp)"
set +e
CDKD_TEST_VPC_MOVE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${P2A_LOG}"
P2A_RC=${PIPESTATUS[0]}
set -e
# The pre-fix shape: an in-place update Cloud Control refuses.
if grep -qE 'NotUpdatable|VpcId change requires replacement' "${P2A_LOG}"; then
  echo "FAIL: #7126: the VpcId change was sent as an in-place update (Cloud Control refused it) instead of a replacement" >&2
  exit 1
fi
if [ "${P2A_RC}" -eq 0 ]; then
  echo "FAIL: #7126: the VpcId change deployed without --force-stateful-recreation (the stateful replacement gate did not refuse)" >&2
  exit 1
fi
if ! grep -qE 'Domain.*requires replacement.*VpcId' "${P2A_LOG}" \
  || ! grep -qF 'CloudFormation was measured replacing it on a VpcId change, and failing that replacement on the DomainName it keeps' "${P2A_LOG}" \
  || ! grep -qF 'Change DomainName as well and re-run with --force-stateful-recreation' "${P2A_LOG}" \
  || ! grep -qF -- '--force-stateful-recreation' "${P2A_LOG}"; then
  echo "FAIL: #7126: the deploy exited ${P2A_RC} without the stateful refusal naming Domain, VpcId, the CloudFormation measurement and the change-DomainName-too advice" >&2
  exit 1
fi
assert_domain_untouched 2a
echo "    refused without the flag; domain ${DOMAIN_ID} untouched"

# --- Phase 2b: the same move with the flag -----------------------------
echo "==> Phase 2b: the VpcId change WITH --force-stateful-recreation (#7126)"
P2B_LOG="$(mktemp)"
set +e
CDKD_TEST_VPC_MOVE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force-stateful-recreation 2>&1 | tee "${P2B_LOG}"
P2B_RC=${PIPESTATUS[0]}
set -e
if grep -qE 'NotUpdatable|VpcId change requires replacement' "${P2B_LOG}"; then
  echo "FAIL: #7126: with the flag, the VpcId change was sent as an in-place update instead of a replacement" >&2
  exit 1
fi
if [ "${P2B_RC}" -eq 0 ]; then
  echo "FAIL: #7126: with the flag, the VpcId replacement deployed although DomainName is kept (expected the create-first collision)" >&2
  exit 1
fi
# create-first.ts's refusal when cdkd cannot prove the old domain holds the
# name (the type has no name key): it deletes nothing under any flag. Not the
# Retain branch: the fixture's policy is Delete.
if ! grep -qF 'requires replacement, but the create-first attempt collided' "${P2B_LOG}" \
  || ! grep -qF 'Nothing was deleted' "${P2B_LOG}"; then
  echo "FAIL: #7126: with the flag, the deploy exited ${P2B_RC} without the create-first collision refusal for DomainName" >&2
  exit 1
fi
assert_domain_untouched 2b
echo "    refused with the flag (DomainName collision); domain ${DOMAIN_ID} untouched"

# The fields a FAIL line may print from those records (masked).
record_summary() {
  jq -c '{domain: {physicalId: .SubnetDomain.physicalId, provisionedBy: .SubnetDomain.provisionedBy,
    declaresSubnetIds: (.SubnetDomain.properties // {} | has("SubnetIds")),
    dependencies: .SubnetDomain.dependencies, observedSubnetIds: .SubnetDomain.observedProperties.SubnetIds},
    subnet: .StackSubnet.physicalId}' <<<"$1" | mask
}
# The SubnetDomain and StackSubnet records as JSON.
subnet_domain_records() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -c '.resources | {SubnetDomain, StackSubnet}'
}

# --- Phase 2c: a second domain on a stack subnet -----------------------
echo "==> Phase 2c: a second domain on a stack subnet (${CDKD_TEST_STACK_SUBNET_CIDR}, #8040)"
env -u CDKD_TEST_VPC_MOVE CDKD_TEST_SUBNET_DOMAIN=declared node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SUBNET_DOMAIN_ID="$(domain_ids "${SUBNET_DOMAIN_NAME}")"
case "${SUBNET_DOMAIN_ID}" in
  *$'\n'*) echo "FAIL: #8040: more than one domain named ${SUBNET_DOMAIN_NAME} after Phase 2c" >&2
     exit 1 ;;
  d-?*) ;;
  *) echo "FAIL: #8040: domain ${SUBNET_DOMAIN_NAME} not found after Phase 2c (got '${SUBNET_DOMAIN_ID}')" >&2
     exit 1 ;;
esac
P2C="$(subnet_domain_records)"
STACK_SUBNET_ID="$(jq -r '.StackSubnet.physicalId // empty' <<<"${P2C}")"
case "${STACK_SUBNET_ID}" in
  subnet-?*) ;;
  *) echo "FAIL: #8040: no StackSubnet record after Phase 2c (physicalId '$(jq -r '.StackSubnet.physicalId // "<absent>"' <<<"${P2C}" | mask)')" >&2
     exit 1 ;;
esac
P2C_SUBNETS="$(aws sagemaker describe-domain --domain-id "${SUBNET_DOMAIN_ID}" --region "${REGION}" \
  --query "join(',', SubnetIds || \`[]\`)" --output text)"
[ "${P2C_SUBNETS}" = "${STACK_SUBNET_ID}" ] \
  || { echo "FAIL: #8040: domain ${SUBNET_DOMAIN_ID} holds '${P2C_SUBNETS}', expected ${STACK_SUBNET_ID}" >&2; exit 1; }
jq -e '.SubnetDomain.provisionedBy == "cc-api" and ((.SubnetDomain.dependencies // []) | index("StackSubnet") != null)' \
  <<<"${P2C}" >/dev/null \
  || { echo "FAIL: #8040: SubnetDomain is not on cc-api with a recorded dependency on StackSubnet: $(record_summary "${P2C}")" >&2; exit 1; }
SUBNET_DOMAIN_VPC="$(aws sagemaker describe-domain --domain-id "${SUBNET_DOMAIN_ID}" --region "${REGION}" \
  --query VpcId --output text)"
[ "${SUBNET_DOMAIN_VPC}" = "${DEFAULT_VPC}" ] \
  || { echo "FAIL: #8040: domain ${SUBNET_DOMAIN_ID} is in '${SUBNET_DOMAIN_VPC}', expected ${DEFAULT_VPC}" >&2; exit 1; }
echo "    domain ${SUBNET_DOMAIN_ID} holds stack subnet ${STACK_SUBNET_ID}"

# --- Phase 2d: SubnetIds removed; AWS keeps them -----------------------
echo "==> Phase 2d: drop SubnetDomain's SubnetIds from the template (#8040 batch 13: AWS keeps them)"
env -u CDKD_TEST_VPC_MOVE CDKD_TEST_SUBNET_DOMAIN=removal node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
P2D="$(subnet_domain_records)"
jq -e --arg domain "${SUBNET_DOMAIN_ID}" --arg subnet "${STACK_SUBNET_ID}" --argjson before "${P2C}" '
  (.SubnetDomain.physicalId // "" | split("/") | last) == $domain and
  ($before.SubnetDomain.physicalId // "" | split("/") | last) == $domain and
  .SubnetDomain.provisionedBy == "cc-api" and
  (.SubnetDomain.properties | has("SubnetIds") | not) and
  ((.SubnetDomain.dependencies // []) | index("StackSubnet") == null) and
  ((.SubnetDomain.observedProperties.SubnetIds // []) | index($subnet) != null) and
  .StackSubnet.physicalId == $subnet
' <<<"${P2D}" >/dev/null \
  || { echo "FAIL: #8040: expected the same SubnetDomain on cc-api, SubnetIds only observed, no recorded StackSubnet dependency: $(record_summary "${P2D}")" >&2; exit 1; }
P2D_SUBNETS="$(aws sagemaker describe-domain --domain-id "${SUBNET_DOMAIN_ID}" --region "${REGION}" \
  --query "join(',', SubnetIds || \`[]\`)" --output text)"
[ "${P2D_SUBNETS}" = "${STACK_SUBNET_ID}" ] \
  || { echo "FAIL: #8040 premise: domain ${SUBNET_DOMAIN_ID} holds '${P2D_SUBNETS}' after the removal, expected AWS to keep ${STACK_SUBNET_ID}" >&2; exit 1; }
echo "    SubnetIds left the template and the recorded dependencies; AWS and the observed record keep ${STACK_SUBNET_ID}"

# --- Phase 3: destroy --------------------------------------------------
echo "==> Phase 3: destroy"
P3_LOG="$(mktemp)"
CDKD_TEST_SUBNET_DOMAIN=removal node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose >"${P3_LOG}" 2>&1 \
  || { show_log "${P3_LOG}"; echo "FAIL: destroy failed" >&2; exit 1; }
P3_PLAIN="$(sed $'s/\033\\[[0-9;]*m//g' "${P3_LOG}")"
# #8040 batch 13: the order comes from the observed SubnetIds alone (no Ref
# and no type pair names the subnet). The sentinel is the same edge's
# message for any pair: present without ours means the wording held and the
# edge is missing.
SUBNET_EDGE='Implicit delete dependency: SubnetDomain (AWS::SageMaker::Domain) must be deleted before StackSubnet (AWS::EC2::Subnet)'
if ! grep -qF -- "${SUBNET_EDGE}" <<<"${P3_PLAIN}"; then
  grep -F 'Implicit delete dependency:' <<<"${P3_PLAIN}" | mask >&2 || true
  if grep -qF 'Implicit delete dependency:' <<<"${P3_PLAIN}"; then
    echo "FAIL: #8040: destroy did not order SubnetDomain before the StackSubnet it still holds" >&2
  else
    echo "FAIL: #8040: destroy printed no implicit delete edge at all (--verbose wording drifted?)" >&2
  fi
  exit 1
fi
if grep -qiE 'DependencyViolation' <<<"${P3_PLAIN}"; then
  grep -iE 'DependencyViolation' <<<"${P3_PLAIN}" | mask >&2 || true
  echo "FAIL: #8040: destroy hit a DependencyViolation" >&2; exit 1
fi
# Only formatResourceLine's result rows (`✓ <id> (<type>) deleted`, or
# `⚠ ... deleted (<left in AWS>)`), never the debug edge line naming both.
# --verbose prefixes each line with `<ISO timestamp> <LEVEL>`.
RESULT_ROW='^([^ ]+ +(DEBUG|INFO|WARN|ERROR) +)?(\[[^]]*\] )?[[:space:]]*(\[[0-9]+/[0-9]+\] )?(✓|⚠) '
DOMAIN_DONE="$(grep -nE "${RESULT_ROW}SubnetDomain \(AWS::SageMaker::Domain\) deleted( \(.*\))?\$" <<<"${P3_PLAIN}" | head -1 | cut -d: -f1 || true)"
SUBNET_DONE="$(grep -nE "${RESULT_ROW}StackSubnet \(AWS::EC2::Subnet\) deleted( \(.*\))?\$" <<<"${P3_PLAIN}" | head -1 | cut -d: -f1 || true)"
if [ -z "${DOMAIN_DONE}" ] || [ -z "${SUBNET_DONE}" ]; then
  grep -E "${RESULT_ROW}" <<<"${P3_PLAIN}" | mask >&2 || true
  if grep -qE "${RESULT_ROW}[^ ]+ \(AWS::[A-Za-z0-9:]+\) deleted" <<<"${P3_PLAIN}"; then
    echo "FAIL: #8040: no deleted row for SubnetDomain (line ${DOMAIN_DONE:-none}) or StackSubnet (line ${SUBNET_DONE:-none})" >&2
  else
    echo "FAIL: #8040: destroy printed no deleted result row at all (row wording drifted?)" >&2
  fi
  exit 1
fi
if [ "${DOMAIN_DONE}" -ge "${SUBNET_DONE}" ]; then
  grep -E "${RESULT_ROW}" <<<"${P3_PLAIN}" | mask >&2 || true
  echo "FAIL: #8040: expected SubnetDomain's deletion (line ${DOMAIN_DONE:-none}) before StackSubnet's (line ${SUBNET_DONE:-none})" >&2
  exit 1
fi
echo "    destroy ordered SubnetDomain before StackSubnet from the retained SubnetIds (#8040)"
# go-to-k/cdkd#8232: the destroy names what the domain leaves, each with the
# command that deletes it (the EFS's mount targets, the EFS, both groups).
P3_NEEDLES=("aws efs delete-mount-target --mount-target-id fsmt-"
  "aws efs delete-file-system --file-system-id ${EFS_ID} --region ${REGION}")
for sg in $(printf '%s\n' "${NFS_SGS}" | tr '\t' '\n' | grep '^sg-'); do
  P3_NEEDLES+=("aws ec2 delete-security-group --group-id ${sg} --region ${REGION}")
done
for needle in "${P3_NEEDLES[@]}"; do
  grep -qF -- "${needle}" "${P3_LOG}" \
    || { show_log "${P3_LOG}"; echo "FAIL: #8232: the destroy did not name: ${needle}" >&2; exit 1; }
done
echo "    destroy named the home EFS, its mount targets and both NFS groups (#8232)"

if ! wait_domain_gone "${DOMAIN_ID}"; then
  echo "FAIL: domain ${DOMAIN_ID} still exists 10 minutes after destroy" >&2
  exit 1
fi
echo "    domain deleted"
if ! wait_domain_gone "${SUBNET_DOMAIN_ID}"; then
  echo "FAIL: domain ${SUBNET_DOMAIN_ID} still exists 10 minutes after destroy" >&2
  exit 1
fi
assert_gone "stack subnet ${STACK_SUBNET_ID} still exists after destroy" \
  aws ec2 describe-subnets --subnet-ids "${STACK_SUBNET_ID}" --region "${REGION}"
echo "    second domain and stack subnet deleted"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "==> Sweeping the home EFS and NFS security groups the domains left"
sweep_domain_leftovers "${DOMAIN_ID}" "${EFS_ID}" "${DOMAIN_VPC}"
sweep_domain_leftovers "${SUBNET_DOMAIN_ID}" none "${SUBNET_DOMAIN_VPC}"
case "${EFS_ID}" in
  fs-?*)
    for i in $(seq 1 30); do
      gone_probe aws efs describe-file-systems --file-system-id "${EFS_ID}" --region "${REGION}" && break
      sleep 10
    done
    assert_gone "home EFS ${EFS_ID} still exists after the sweep" \
      aws efs describe-file-systems --file-system-id "${EFS_ID}" --region "${REGION}"
    ;;
esac
LEFT_SGS="$(aws ec2 describe-security-groups --region "${REGION}" \
  --filters "Name=group-name,Values=security-group-for-inbound-nfs-${DOMAIN_ID},security-group-for-outbound-nfs-${DOMAIN_ID},security-group-for-inbound-nfs-${SUBNET_DOMAIN_ID},security-group-for-outbound-nfs-${SUBNET_DOMAIN_ID}" \
  --query 'SecurityGroups[].GroupId' --output text)"
if [ -n "${LEFT_SGS}" ]; then
  echo "FAIL: NFS security groups of ${DOMAIN_ID} still exist after the sweep: ${LEFT_SGS}" >&2
  exit 1
fi
echo "    leftovers swept"

echo "[verify] PASS — a SageMaker domain VpcId change is a stateful replacement refused without --force-stateful-recreation, refused with it on the kept DomainName, and destroy is clean (#7126); a domain's retained SubnetIds order its delete before the stack subnet (#8040)"
