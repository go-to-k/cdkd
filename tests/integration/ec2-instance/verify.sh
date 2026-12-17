#!/usr/bin/env bash
# verify.sh — cdkd EC2::Instance security-focused property backfill integ
# test (issue #609).
#
# Asserts that an EC2 Instance whose template sets the five security-focused
# SDK-unwired properties has each one reach AWS after `cdkd deploy` — each was
# SDK-unwired before #609:
#   - DisableApiTermination  (DescribeInstanceAttribute)
#   - MetadataOptions        (DescribeInstances .MetadataOptions; IMDSv2)
#   - Monitoring             (DescribeInstances .Monitoring.State)
#   - EbsOptimized           (DescribeInstances .EbsOptimized)
#   - CreditSpecification    (DescribeInstanceCreditSpecifications)
#
# Also exercises the destroy path: the instance is created with
# DisableApiTermination=true, so destroy MUST pass --remove-protection (the
# SDK delete path flips the attribute off before TerminateInstances).
#
# Also asserts the issue #1276 AvailabilityZone -> RunInstances
# `Placement.AvailabilityZone` mapping: the template emits AvailabilityZone (as
# CDK's L2 `ec2.Instance` always does), the instance must STILL take the SDK
# provider path (before #1276 that property was SDK-unwired and the #614 rule
# flipped the whole resource onto Cloud Control), and the AZ must reach AWS.
#
# Also the issue #3077 arm: a `--no-wait` deploy first (Phase 0), asserting the
# provider recorded NO empty-string attribute for the still-pending instances
# and kept the launch-time members, then the default deploy (Phase 1) as the
# no-change second deploy whose Outputs pass heals `PublicIp` to the live
# address -- the half that reds with the pre-#3077 `?? ''` restored.
#
# Also the issue #3097 arm: a security group declared WITHOUT VpcId (lands in
# the account's default VPC). Its state record must carry `attributes.VpcId`
# from the Phase 0 deploy on (the provider reads it back at create), and the
# `DefaultVpcSgVpcId` Output must equal the default VPC's id read live
# (`describe-vpcs --filters Name=is-default`) -- never '' (the pre-#3097
# record copied the absent template property), 'undefined' (the pre-#3097
# resolver arm inside a join) or the group id. Negative control: the stack's
# own `VpcId` Output still equals its own VPC, which is NOT the default one.
#
# Also the issue #4606 arm (Phase 1b): `same-resource-probe.mjs` drives the
# built `EC2Provider.isSameResource` against live instances -- this stack's two,
# a throwaway launched and terminated here (still described as `terminated`),
# and a random 8-hex id that never existed -- asserting same / different /
# unknown per case. With the #4606 change reverted, five cases fail: (a), (b)
# and the journaled halves of (c) / (d) answer `unknown`, and (g) prints no
# `already gone` line; the record halves of (c) / (d), (e) and (f) are controls.
#
# Phase 1c is the same arm for VPC / Subnet / SecurityGroup:
# `network-same-resource-probe.mjs` against this stack's resources, a
# throwaway VPC / subnet / group created here, the default VPC and
# never-existed ids, then the settle's delete of the throwaways and the reads
# once they are gone (see the phase's own comment).
#
# Phases 1d-1g are the issue #1160 removal arms: Monitoring removed is turned
# off and MetadataOptions / CreditSpecification removed are kept (1d); a
# removed DisableApiTermination, InstanceInitiatedShutdownBehavior and
# PrivateDnsNameOptions A-record flag reset to EC2's defaults in place (1e,
# go-to-k/cdkd#8006); an explicit `false` is applied (1f), and `true` again
# (1g, for the destroy arm). See the phases' comment.
#
# Also the issue #5445 arm: the #1281 instance declares a /dev/sdf gp3 data
# volume Encrypted with a fixture-owned CMK and 3500 IOPS; DescribeVolumes must
# show that key and those IOPS (pre-#5445 both were dropped on create), and the
# destroy must leave the CMK PendingDeletion.
#
# Phase 1h is the issue #5446 arm: one deploy changes InstanceType, moves the
# instance to a second security group and adds UserData; the instance must
# keep its id and come back running as t3.small, in that group only, with the
# template's user data. Phase 1g adds an SSM parameter reading
# Fn::GetAtt Instance.PublicIp, and after the stop/start both the PublicIp
# Output and that parameter must carry the instance's new address.
#
# Also the issue #5630 arm: the instance launches with
# InstanceInitiatedShutdownBehavior=terminate, which Phase 1h changes to stop in
# place, and the #1281 instance launches with CpuOptions (1 core, 1 thread)
# and HibernationOptions.Configured=true; each is read back from AWS.
# The second #5630 slice: the instance launches with SourceDestCheck=false, a
# fixed PrivateIpAddress, a spread PlacementGroupName and Tenancy=default
# (read back from DescribeInstances), Phase 1h removes SourceDestCheck (back
# to true in place, as CloudFormation does), and the #1281 instance's
# PropagateTagsToVolumeOnCreation tag must be on both of its volumes.
# The third #5630 slice: PrivateDnsNameOptions on the instance (Phase 1h
# changes it inside the InstanceType stop; Phase 1i flips the A record alone, in
# place; Phase 1j changes HostnameType alone, with its own stop and start; a
# PrivateDnsName reader must follow each name change), and two instances in an
# IPv6 subnet launched with Ipv6AddressCount / Ipv6Addresses.
# The fourth #5630 slice: an instance launched from a launch template (the
# template's tag and `aws:ec2launchtemplate:id` must be on it) with a Volumes
# entry attached by the --no-wait Phase 0 create; Phase 1h swaps the entry for
# another volume at another device, on the same instance, and Phase 1i moves
# that volume to a third device. Phase 1k removes the Volumes property and
# volume B in one deploy (B detached and deleted; neither volume remains
# attached).
# The fifth #5630 slice: an instance launched with LicenseSpecifications (a
# PERMANENT account-level license configuration, looked up by name and created
# only when absent, never deleted: License Manager counts a terminated
# instance for an hour or more) and an AWS-RunShellScript SsmAssociations
# entry. Phase 1l changes the association's parameter in place (new
# association id, same instance), 1m removes it, 1n adds it back, and 1o
# drops the license, which replaces the instance; the replaced instance's
# association is deleted, and so is the last one on destroy.
# The final #5630 slice: a c6a.xlarge launched with EnclaveOptions.Enabled
# (EC2 refuses enclaves on t3), asserted on the SDK route, read back enabled,
# and never replaced by a later phase.
# Phases 1p-1q are the go-to-k/cdkd#7132 arm: Monitor / Unmonitor,
# ModifyInstanceMetadataOptions and the IAM instance profile associate /
# replace each answer a transitional state; the update now waits it out, so the
# settled values are read (no poll) right after the deploy returns, and the
# drift baseline the deploy recorded carries them.
# Phases 1g1-1g3 are the go-to-k/cdkd#7905 arm: PublicInstance's /dev/sdf
# DeleteOnTermination turned false in place, its removal refused before any
# call (marker tag absent, the volume still false), then true again.
#
# Authored against a RAW L1 `ec2.CfnInstance` because the L2 construct does not
# expose the five #609 security-backfill props this fixture verifies -- see the
# fixture stack doc.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1
#
# BSD-safe (macOS): no `grep -P`, no `date -d`; boolean asserts use the
# `if has("X") then .X|tostring else "null" end` jq idiom (jq's `//` treats an
# explicit `false` as missing).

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

# --- one-line, control-byte-free command output ------------------------------
# A diagnostic that destroys its own message is worse than none. A failed `aws`
# call can answer with CR and other control bytes (an auto-prompt redraw, a
# progress spinner), and interpolating those into a FAIL line makes the terminal
# overwrite everything after them -- which is how a real run reported
# `FAIL: ... (rc=255): ` with the output, and the whole explanatory tail after
# it, invisible. Newlines become spaces so the message stays one line; every
# remaining control byte (INCLUDING CR at \015, which is the one that does the
# overwriting) is dropped; tab is kept because `--output text` uses it.
sanitize_aws_output() {
  printf '%s' "$1" | tr '\n' ' ' | tr -d '\000-\010\013-\037\177'
}

cd "$(dirname "$0")"

STACK="Ec2InstanceStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

INSTANCE_ID=""
# Issue #2039: read off the live instance after deploy; `cleanup` sweeps every
# instance carrying it, so a replay leak is reachable without a captured id.
CLIENT_TOKEN=""
# Issue #3097: the GroupName the fixture stack gives its default-VPC security
# group -- a literal the stack and this sweep must agree on. A run killed
# between CreateSecurityGroup and the state write leaves a group no state
# record names, and the next run's create fails InvalidGroup.Duplicate.
DEFAULT_VPC_SG_NAME="CdkdEc2InstanceIntegDefaultVpcSg"
# go-to-k/cdkd#4606 (Phase 1c): the tag key the throwaway VPC, subnet and
# security group carry; the value is per run (NET_PROBE_TAG).
NET_PROBE_TAG_KEY="cdkd-integ-4606-net-probe"
# Issue #5630: the fixture's spread placement group (a generated name, read
# from the state outputs after Phase 1), swept if state destroy cannot reach it.
PLACEMENT_GROUP_NAME=""
# Issue #5630 (third slice): the two instances in the IPv6 subnet, terminated
# by the trap if state destroy cannot reach them.
IPV6_COUNT_INSTANCE_ID=""
IPV6_ADDRESS_INSTANCE_ID=""
# Issue #5630 (final slice): the Nitro Enclaves instance, terminated by the trap
# if state destroy cannot reach it.
ENCLAVE_INSTANCE_ID=""
# Issue #5630 (fourth slice): the launch-template instance, its two volumes and
# the template, swept by the trap if state destroy cannot reach them.
LT_INSTANCE_ID=""
LT_VOLUME_A_ID=""
LT_VOLUME_B_ID=""
LAUNCH_TEMPLATE_ID=""
# Issue #5630 (fifth slice): every SsmInstance5630 id this run saw (Phase 1o
# replaces it), whose SSM associations and instance the trap sweeps if state
# destroy cannot reach them.
SSM_INSTANCE_IDS=""
# The permanent license configuration's fixed name (see the header).
LICENSE_CONFIG_NAME="cdkd-integ-ec2-instance-5630"

# Issue #5630: delete an instance's instance-id SSM associations by id and
# terminate it. Best effort, for the trap: a subshell, so calling it from a
# `set +eu` cleanup never re-arms strict mode.
sweep_ssm_instance() { (
  set +eu
  ssm_assoc_ids=$(aws ssm list-associations \
    --association-filter-list "key=InstanceId,value=$1" \
    --region "${REGION}" \
    --query 'Associations[].AssociationId' \
    --output text 2>/dev/null)
  for ssm_assoc in ${ssm_assoc_ids}; do
    [ "${ssm_assoc}" = "None" ] && continue
    aws ssm delete-association \
      --association-id "${ssm_assoc}" \
      --region "${REGION}" >/dev/null 2>&1 \
      || echo "NOTE: issue #5630 -- could not delete SSM association ${ssm_assoc}; remove it with: aws ssm delete-association --association-id ${ssm_assoc} --region ${REGION}" >&2
  done
  aws ec2 terminate-instances \
    --instance-ids "$1" \
    --region "${REGION}" >/dev/null 2>&1 || true
) }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS instance"
  set +eu
  if [ -n "${DRIFT_JSON:-}" ]; then
    rm -f "${DRIFT_JSON}"
  fi
  if [ -n "${PUBLIC_INSTANCE_ID:-}" ]; then
    # go-to-k/cdkd#7905: a run stopped between Phases 1g1 and 1g3 leaves
    # /dev/sdf at DeleteOnTermination false; turn it back on before anything
    # terminates the instance, so the volume does not outlive it.
    aws ec2 modify-instance-attribute --instance-id "${PUBLIC_INSTANCE_ID}" \
      --block-device-mappings '[{"DeviceName":"/dev/sdf","Ebs":{"DeleteOnTermination":true}}]' \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${NET_PROBE_TAG:-}" ]; then
    # go-to-k/cdkd#4606: the throwaway VPC, subnet and security group of the
    # network identity probe, swept by their per-run tag (set BEFORE the
    # creates, so a kill between a create and the id capture still reaches
    # them). Dependents first: a VPC delete fails while its subnet or group
    # is still there. The probe's own deletes normally leave nothing here.
    for net_kind in security-group subnet vpc; do
      case "${net_kind}" in
        security-group) net_list=describe-security-groups net_del=delete-security-group net_flag=--group-id net_query='SecurityGroups[].GroupId' ;;
        subnet) net_list=describe-subnets net_del=delete-subnet net_flag=--subnet-id net_query='Subnets[].SubnetId' ;;
        vpc) net_list=describe-vpcs net_del=delete-vpc net_flag=--vpc-id net_query='Vpcs[].VpcId' ;;
      esac
      if ! LEAKED_NET=$(aws ec2 "${net_list}" \
        --filters "Name=tag:${NET_PROBE_TAG_KEY},Values=${NET_PROBE_TAG}" \
        --region "${REGION}" \
        --query "${net_query}" \
        --output text 2>/dev/null); then
        echo "    NOTE: could not list the probe ${net_kind}; check and delete by hand: aws ec2 ${net_list} --region ${REGION} --filters Name=tag:${NET_PROBE_TAG_KEY},Values=${NET_PROBE_TAG}" >&2
        LEAKED_NET=""
      fi
      for leaked in ${LEAKED_NET}; do
        # Retried: a VPC delete right after its subnet / group delete can
        # still meet the dependency for a few seconds.
        net_rc=1
        for net_attempt in 1 2 3 4 5 6; do
          net_out=$(aws ec2 "${net_del}" "${net_flag}" "${leaked}" --region "${REGION}" 2>&1)
          net_rc=$?
          [ "${net_rc}" -eq 0 ] && break
          sleep 5
        done
        [ "${net_rc}" -eq 0 ] \
          || echo "    NOTE: could not delete the probe ${net_kind} ${leaked} ($(sanitize_aws_output "${net_out}")); delete it by hand" >&2
      done
    done
  fi
  rm -f "${NET_IDS_FILE:-}"
  if [ -n "${PROBE_TOKEN:-}" ]; then
    # go-to-k/cdkd#4606: the throwaway instance the identity probe launches,
    # swept by its per-run client token (set BEFORE the launch, so a kill
    # between `run-instances` and the id capture still reaches it). First,
    # and waited on: it sits in the stack's subnet, whose delete below fails
    # while the instance's network interface is still attached.
    if ! LEAKED_PROBE=$(aws ec2 describe-instances \
      --filters "Name=client-token,Values=${PROBE_TOKEN}" \
      --region "${REGION}" \
      --query 'Reservations[].Instances[?State.Name!=`terminated`].InstanceId[]' \
      --output text 2>/dev/null); then
      # The probe instance carries no stack tag, so nothing else finds it.
      echo "    NOTE: could not list the probe instance; check and terminate by hand: aws ec2 describe-instances --region ${REGION} --filters Name=client-token,Values=${PROBE_TOKEN}" >&2
      LEAKED_PROBE=""
    fi
    for leaked in ${LEAKED_PROBE}; do
      aws ec2 terminate-instances \
        --instance-ids "${leaked}" \
        --region "${REGION}" >/dev/null 2>&1 || true
      aws ec2 wait instance-terminated \
        --instance-ids "${leaked}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    done
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # state destroy with --remove-protection so a leftover protected instance
    # is still terminated. Do NOT silence stderr — a partial failure must be
    # visible so we never leak a billing instance.
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --remove-protection \
      --yes
  fi
  # Issue #3097: sweep the default-VPC security group by its fixture-only
  # name, in case state destroy could not reach it. Scoped to the ONE name
  # (never a prefix, never the VPC), so nothing else in the default VPC is
  # touched; `|| true` because a missing group is the normal case here.
  LEFTOVER_SG=$(aws ec2 describe-security-groups \
    --filters "Name=group-name,Values=${DEFAULT_VPC_SG_NAME}" \
    --region "${REGION}" \
    --query 'SecurityGroups[].GroupId' \
    --output text 2>/dev/null)
  for leftover_sg in ${LEFTOVER_SG}; do
    aws ec2 delete-security-group \
      --group-id "${leftover_sg}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${INSTANCE_ID}" ]; then
    # Belt-and-suspenders: flip protection off then terminate directly in
    # case state destroy could not (e.g. state already gone).
    aws ec2 modify-instance-attribute \
      --instance-id "${INSTANCE_ID}" \
      --no-disable-api-termination \
      --region "${REGION}" >/dev/null 2>&1 || true
    aws ec2 terminate-instances \
      --instance-ids "${INSTANCE_ID}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${PUBLIC_INSTANCE_ID:-}" ]; then
    aws ec2 terminate-instances \
      --instance-ids "${PUBLIC_INSTANCE_ID}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
  for v6_instance in ${IPV6_COUNT_INSTANCE_ID:-} ${IPV6_ADDRESS_INSTANCE_ID:-} ${ENCLAVE_INSTANCE_ID:-}; do
    aws ec2 terminate-instances \
      --instance-ids "${v6_instance}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  done
  for ssm_instance in ${SSM_INSTANCE_IDS:-}; do
    sweep_ssm_instance "${ssm_instance}"
  done
  if [ -n "${LT_INSTANCE_ID:-}" ]; then
    # Issue #5630: a volume refuses DeleteVolume while it is attached, so
    # wait for the instance to terminate before the volumes go.
    aws ec2 terminate-instances \
      --instance-ids "${LT_INSTANCE_ID}" \
      --region "${REGION}" >/dev/null 2>&1 || true
    aws ec2 wait instance-terminated \
      --instance-ids "${LT_INSTANCE_ID}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
  for lt_volume in ${LT_VOLUME_A_ID:-} ${LT_VOLUME_B_ID:-}; do
    # A volume the destroy already deleted answers not-found, the normal
    # case. Any other refusal (still in-use after a terminate wait that timed
    # out) leaves it behind, so say how to remove it.
    lt_volume_out=$(aws ec2 delete-volume \
      --volume-id "${lt_volume}" \
      --region "${REGION}" 2>&1 >/dev/null || true)
    if [ -n "${lt_volume_out}" ] && ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${lt_volume_out}"; then
      echo "NOTE: issue #5630 -- could not delete volume ${lt_volume} ($(sanitize_aws_output "${lt_volume_out}")); remove it with: aws ec2 delete-volume --volume-id ${lt_volume} --region ${REGION}" >&2
    fi
  done
  if [ -n "${LAUNCH_TEMPLATE_ID:-}" ]; then
    aws ec2 delete-launch-template \
      --launch-template-id "${LAUNCH_TEMPLATE_ID}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${PLACEMENT_GROUP_NAME:-}" ]; then
    # Issue #5630: the group refuses a delete while an instance is in it, so
    # wait for the main instance to terminate first. A group state destroy
    # already deleted answers not-found, the normal case, hence `|| true`.
    if [ -n "${INSTANCE_ID}" ]; then
      aws ec2 wait instance-terminated \
        --instance-ids "${INSTANCE_ID}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    fi
    aws ec2 delete-placement-group \
      --group-name "${PLACEMENT_GROUP_NAME}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${CLIENT_TOKEN:-}" ]; then
    # Sweep every instance carrying the #2039 client token, rather than an id
    # captured into a variable: a kill between `run-instances` returning and the
    # assignment would leak a billable instance nothing else in this teardown
    # names, and more than one extra would overwrite a single variable. cdkd
    # mixes a per-process nonce into the token, so this filter cannot match an
    # instance from any other run.
    LEAKED=$(aws ec2 describe-instances \
      --filters "Name=client-token,Values=${CLIENT_TOKEN}" \
      --region "${REGION}" \
      --query 'Reservations[].Instances[?State.Name!=`terminated`].InstanceId[]' \
      --output text 2>/dev/null)
    for leaked in ${LEAKED}; do
      if [ "${leaked}" != "${INSTANCE_ID}" ]; then
        aws ec2 terminate-instances \
          --instance-ids "${leaked}" \
          --region "${REGION}" >/dev/null 2>&1 || true
      fi
    done
  fi
  if [ -n "${EBS_KEY_ARN:-}" ]; then
    # Issue #5445: the fixture CMK, in case state destroy could not reach it.
    # A key already PendingDeletion refuses a second schedule; that is the
    # normal case after a clean destroy, hence `|| true`.
    aws kms schedule-key-deletion \
      --key-id "${EBS_KEY_ARN}" \
      --pending-window-in-days 7 \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

# --- issue #3097 pre-flight: the account must have a default VPC here -------
# The DefaultVpcSg fixture resource is declared without VpcId and lands in the
# default VPC; read its id LIVE (never hardcoded) so the assertions below
# compare against what AWS holds. An account with no default VPC in this
# region cannot reach the premise, and the create would fail with
# VPCIdNotSpecified -- say so up front rather than as a deploy failure.
DEFAULT_VPC_ID=$(aws ec2 describe-vpcs \
  --filters "Name=is-default,Values=true" \
  --region "${REGION}" \
  --query 'Vpcs[0].VpcId' \
  --output text)
case "${DEFAULT_VPC_ID}" in
  vpc-*)
    echo "    default VPC in ${REGION}: ${DEFAULT_VPC_ID} (issue #3097 control)"
    ;;
  *)
    echo "FAIL: issue #3097 premise not reached -- no default VPC in ${REGION} (describe-vpcs is-default answered '${DEFAULT_VPC_ID}'); the DefaultVpcSg fixture resource needs one" >&2
    exit 1
    ;;
esac

# --- issue #5630 pre-flight: the permanent license configuration ----------
# Looked up by its fixed name and created only when absent; never deleted
# (License Manager counts a terminated instance for an hour or more, so a
# delete right after the run fails on non-zero usage). `--output json` so the
# CLI merges every page before jq reads it.
LICENSE_CONFIGS=$(aws license-manager list-license-configurations \
  --region "${REGION}" \
  --output json) || { echo "FAIL: issue #5630 -- could not list license configurations" >&2; exit 1; }
CDKD_TEST_LICENSE_ARN=$(echo "${LICENSE_CONFIGS}" | jq -r --arg n "${LICENSE_CONFIG_NAME}" '[.LicenseConfigurations[] | select(.Name == $n) | .LicenseConfigurationArn] | first // ""')
if [ -z "${CDKD_TEST_LICENSE_ARN}" ]; then
  CDKD_TEST_LICENSE_ARN=$(aws license-manager create-license-configuration \
    --name "${LICENSE_CONFIG_NAME}" \
    --description "cdkd ec2-instance integ (go-to-k/cdkd#5630): permanent; verify.sh looks it up by name and never deletes it" \
    --license-counting-type vCPU \
    --region "${REGION}" \
    --query LicenseConfigurationArn \
    --output text) || { echo "FAIL: issue #5630 -- could not create license configuration ${LICENSE_CONFIG_NAME}" >&2; exit 1; }
  echo "    created the permanent license configuration ${LICENSE_CONFIG_NAME}: ${CDKD_TEST_LICENSE_ARN}"
fi
case "${CDKD_TEST_LICENSE_ARN}" in
  arn:aws*:license-manager:*:license-configuration:lic-*) ;;
  *) echo "FAIL: issue #5630 -- license configuration ${LICENSE_CONFIG_NAME} has no usable ARN ('${CDKD_TEST_LICENSE_ARN}')" >&2; exit 1 ;;
esac
export CDKD_TEST_LICENSE_ARN
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text) \
  || { echo "FAIL: issue #5630 -- could not read the account id" >&2; exit 1; }

# Issue #3097: the security group declared WITHOUT VpcId, as recorded in a
# state file and as AWS holds it. Run after BOTH deploys: the provider reads
# the VpcId back at CREATE, so the Phase 0 (--no-wait) record already carries
# it, and the Phase 1 no-change deploy must keep it. `$1` is the state JSON,
# `$2` the phase label for the messages.
assert_default_vpc_sg() {
  local state="$1" phase="$2"
  local sg_logical sg_physical sg_route recorded_vpc output_vpc stack_vpc control_vpc live_vpc
  sg_logical=$(echo "${state}" | jq -r --arg name "${DEFAULT_VPC_SG_NAME}" '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup") | select(.value.properties.GroupName == $name) | .key] | first // ""')
  if [ -z "${sg_logical}" ]; then
    echo "FAIL: issue #3097 (${phase}) -- no AWS::EC2::SecurityGroup record with GroupName ${DEFAULT_VPC_SG_NAME} in state; the fixture stack must declare DefaultVpcSg" >&2
    echo "${state}" | jq '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup") | {key, properties: .value.properties}]'
    exit 1
  fi
  sg_physical=$(echo "${state}" | jq -r --arg id "${sg_logical}" '.resources[$id].physicalId // ""')
  case "${sg_physical}" in
    sg-*) ;;
    *)
      echo "FAIL: issue #3097 (${phase}) -- ${sg_logical}.physicalId is '${sg_physical}', not a security group id" >&2
      exit 1
      ;;
  esac
  # The read-back under test is the SDK provider's; a cc-api route would
  # record Cloud Control's readback instead and prove nothing about #3097.
  sg_route=$(echo "${state}" | jq -r --arg id "${sg_logical}" '.resources[$id].provisionedBy // "sdk"')
  if [ "${sg_route}" != "sdk" ]; then
    echo "FAIL: issue #3097 (${phase}) -- ${sg_logical} was provisioned via ${sg_route}, not the SDK provider; an SDK-unwired property crept into the DefaultVpcSg declaration" >&2
    exit 1
  fi
  # (1) The record carries attributes.VpcId, a real vpc- id, equal to the
  # default VPC. `has` rather than `//`: an absent key, '' and the string
  # 'undefined' must each fail with their own name.
  recorded_vpc=$(echo "${state}" | jq -r --arg id "${sg_logical}" '.resources[$id].attributes // {} | if has("VpcId") then .VpcId | tostring else "<absent>" end')
  if [ "${recorded_vpc}" != "${DEFAULT_VPC_ID}" ]; then
    echo "FAIL: issue #3097 (${phase}) -- ${sg_logical}.attributes.VpcId is '${recorded_vpc}', expected the default VPC ${DEFAULT_VPC_ID} (the provider must record VpcId from DescribeSecurityGroups at create, never copy the template's absent property as '')" >&2
    echo "${state}" | jq --arg id "${sg_logical}" '.resources[$id].attributes'
    exit 1
  fi
  echo "    OK (${phase}): ${sg_logical}.attributes.VpcId == ${DEFAULT_VPC_ID} (read back at create, issue #3097)"
  # (2) The Output over Fn::GetAtt [DefaultVpcSg, VpcId] is that same id --
  # never '', null, the literal 'undefined' (the pre-#3097 resolver arm
  # inside a join), or the group id.
  output_vpc=$(echo "${state}" | jq -r '.outputs | if has("DefaultVpcSgVpcId") then .DefaultVpcSgVpcId | tostring else "<absent>" end')
  case "${output_vpc}" in
    ""|null|undefined|"<absent>")
      echo "FAIL: issue #3097 (${phase}) -- .outputs.DefaultVpcSgVpcId is '${output_vpc}'; Fn::GetAtt [DefaultVpcSg, VpcId] must resolve to the default VPC's id" >&2
      echo "${state}" | jq '{outputs, skippedOutputs}'
      exit 1
      ;;
    sg-*)
      echo "FAIL: issue #3097 (${phase}) -- .outputs.DefaultVpcSgVpcId is the group id '${output_vpc}'; the resolver degraded the attribute to the physical id" >&2
      exit 1
      ;;
  esac
  if [ "${output_vpc}" != "${DEFAULT_VPC_ID}" ]; then
    echo "FAIL: issue #3097 (${phase}) -- .outputs.DefaultVpcSgVpcId is '${output_vpc}', expected the default VPC ${DEFAULT_VPC_ID}" >&2
    echo "${state}" | jq '.outputs'
    exit 1
  fi
  echo "    OK (${phase}): .outputs.DefaultVpcSgVpcId == ${DEFAULT_VPC_ID}"
  # (3) Negative control: the stack's OWN VpcId Output still names the
  # stack's VPC, which is a different VPC from the default one -- a fix that
  # answered the default VPC for every VpcId would pass (1) and (2) and fail
  # here.
  stack_vpc=$(echo "${state}" | jq -r '[.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId] | first // ""')
  control_vpc=$(echo "${state}" | jq -r '.outputs | if has("VpcId") then .VpcId | tostring else "<absent>" end')
  case "${stack_vpc}" in
    vpc-*) ;;
    *)
      echo "FAIL: issue #3097 (${phase}) -- no AWS::EC2::VPC record with a vpc- physical id in state (got '${stack_vpc}')" >&2
      exit 1
      ;;
  esac
  if [ "${control_vpc}" != "${stack_vpc}" ]; then
    echo "FAIL: issue #3097 (${phase}) negative control -- .outputs.VpcId is '${control_vpc}', expected the stack's own VPC ${stack_vpc}" >&2
    echo "${state}" | jq '.outputs'
    exit 1
  fi
  if [ "${stack_vpc}" = "${DEFAULT_VPC_ID}" ]; then
    echo "FAIL: issue #3097 (${phase}) negative control -- the stack's own VPC ${stack_vpc} IS the default VPC, so the two Outputs cannot discriminate" >&2
    exit 1
  fi
  echo "    OK (${phase}): negative control .outputs.VpcId == ${stack_vpc} (the stack's own VPC, not the default one)"
  # (4) AWS agrees: the live group sits in the default VPC. `|| return 1`
  # because errexit is cleared inside `$( )` (#1120): the failure reaches the
  # caller's `set -e` through the function's status, with the CLI's own
  # stderr (not silenced) as the diagnostic.
  live_vpc=$(aws ec2 describe-security-groups \
    --group-ids "${sg_physical}" \
    --region "${REGION}" \
    --query 'SecurityGroups[0].VpcId' \
    --output text) || return 1
  if [ "${live_vpc}" != "${DEFAULT_VPC_ID}" ]; then
    echo "FAIL: issue #3097 (${phase}) -- live DescribeSecurityGroups reports ${sg_physical} in '${live_vpc}', expected the default VPC ${DEFAULT_VPC_ID}" >&2
    exit 1
  fi
  echo "    OK (${phase}): live ${sg_physical} sits in ${DEFAULT_VPC_ID}"
}

# --- Phase 0: --no-wait create records no '' attribute (issue #3077) --------
# Under --no-wait the provider skips the `running` wait and describes the
# instance while it is still `pending`, when EC2 has not assigned the public
# address yet. Before #3077 every unassigned field was recorded as '' -- a
# KNOWN-EMPTY the resolver then served from state forever (no later deploy
# re-read AWS), and the Outputs pass exported. Now an unassigned field is
# ABSENT from `attributes`, so the next deploy's Outputs pass re-describes the
# instance and heals the Output. Phase 1 below (the default-wait deploy over an
# unchanged template) is that next deploy, and its post-deploy assertion is the
# discriminating half: with the pre-#3077 `?? ''` restored, `.outputs.PublicIp`
# stays '' there.
echo "==> Phase 0: deploy with --no-wait (issue #3077: unassigned attributes are omitted, never '')"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-wait \
  --yes

NOWAIT_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${NOWAIT_STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after the --no-wait deploy" >&2
  exit 1
fi
# Capture the ids now so the cleanup trap can reach the instances from here on.
INSTANCE_ID=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.InstanceId // ""')
PUBLIC_INSTANCE_ID=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.PublicInstanceId // ""')
# Issue #5630: set this early too, so a failure between Phase 0 and Phase 1
# still lets cleanup sweep the placement group.
PLACEMENT_GROUP_NAME=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.PlacementGroupName // ""')
# Issue #5630 (third slice): the IPv6-subnet instances, for the trap.
IPV6_COUNT_INSTANCE_ID=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.Ipv6CountInstanceId // ""')
IPV6_ADDRESS_INSTANCE_ID=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.Ipv6AddressInstanceId // ""')
# Issue #5630 (final slice): the Nitro Enclaves instance, for the trap.
ENCLAVE_INSTANCE_ID=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.EnclaveInstanceId // ""')
# Issue #5630 (fourth slice): the launch-template instance, its volumes and the
# template, for the trap.
LT_INSTANCE_ID=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.LtInstanceId // ""')
LT_VOLUME_A_ID=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.LtVolumeAId // ""')
LT_VOLUME_B_ID=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.LtVolumeBId // ""')
LAUNCH_TEMPLATE_ID=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.LaunchTemplateId // ""')
# Issue #5630 (fifth slice): the licensed, associated instance, for the trap.
SSM_INSTANCE_ID=$(echo "${NOWAIT_STATE}" | jq -r '.resources.SsmInstance5630.physicalId // ""')
SSM_INSTANCE_IDS="${SSM_INSTANCE_ID}"
# Issue #5445: the fixture CMK exists from this deploy on, so the trap's
# schedule-key-deletion must be able to reach it from here too.
EBS_KEY_ARN=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.EbsKeyArn // ""')
if [ -z "${INSTANCE_ID}" ] || [ "${INSTANCE_ID}" = "null" ] || [ -z "${PUBLIC_INSTANCE_ID}" ] || [ "${PUBLIC_INSTANCE_ID}" = "null" ]; then
  echo "FAIL: could not resolve both instance ids from the --no-wait state" >&2
  echo "${NOWAIT_STATE}" | jq '.outputs'
  exit 1
fi

# (a) No AWS::EC2::Instance record carries an EMPTY-STRING public attribute.
# The positive marker of the fixed path is the key being ABSENT; a present,
# non-empty value means EC2 had already assigned it by describe time.
EMPTY_ATTRS=$(echo "${NOWAIT_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::Instance") | .key as $id | (.value.attributes // {}) | to_entries[] | select(.value == "") | "\($id).\(.key)"] | join(" ")')
if [ -n "${EMPTY_ATTRS}" ]; then
  echo "FAIL: issue #3077 -- the --no-wait create recorded an empty-string attribute (${EMPTY_ATTRS}); an unassigned read-back must be ABSENT from attributes, never ''" >&2
  echo "${NOWAIT_STATE}" | jq '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::Instance") | {key, attributes: .value.attributes}]'
  exit 1
fi
PENDING_OMITS=$(echo "${NOWAIT_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::Instance") | .key as $id | (.value.attributes // {}) | select((has("PublicIp") | not) or (has("PublicDnsName") | not)) | $id] | join(" ")')
if [ -z "${PENDING_OMITS}" ]; then
  # Both instances were already running when the provider described them, so
  # the pending arm never ran and (a) above attests only that no '' was
  # written. Say so rather than pass quietly: the premise was not reached.
  echo "FAIL: issue #3077 premise not reached -- both instances were already running at describe time (no PublicIp / PublicDnsName key omitted), so the --no-wait pending path was not exercised; re-run" >&2
  echo "${NOWAIT_STATE}" | jq '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::Instance") | {key, attributes: .value.attributes}]'
  exit 1
fi
echo "    OK: pending-path omission observed on: ${PENDING_OMITS} (no '' attribute recorded)"

# (b) Negative control: the launch-time members are assigned while `pending`
# and must still be RECORDED -- a fix that dropped every attribute would pass
# (a) and fail here.
for id in ${PENDING_OMITS}; do
  for key in PrivateIp AvailabilityZone InstanceId; do
    VAL=$(echo "${NOWAIT_STATE}" | jq -r --arg id "${id}" --arg key "${key}" '.resources[$id].attributes[$key] // ""')
    if [ -z "${VAL}" ]; then
      echo "FAIL: issue #3077 -- ${id}.attributes.${key} is missing or empty on the pending record; launch-time members must be recorded even under --no-wait" >&2
      echo "${NOWAIT_STATE}" | jq --arg id "${id}" '.resources[$id].attributes'
      exit 1
    fi
  done
done
echo "    OK: launch-time members (PrivateIp / AvailabilityZone / InstanceId) recorded on the pending record"

# (b') Issue #3097: the security group declared without VpcId already carries
# the read-back on the --no-wait record (the describe runs at create, not in
# a later wait), and its Output resolved from state.
assert_default_vpc_sg "${NOWAIT_STATE}" "Phase 0 --no-wait"

# (c) The Output over the omitted attribute took one of exactly two arms
# (issue #3096): the resolver's live re-read answered the ADDRESS (EC2 had
# assigned it by the time the Outputs pass ran), or the read found the
# instance still pending and REFUSED, so the Outputs pass SKIPPED the Output
# and the key is ABSENT from `.outputs` (recorded in `skippedOutputs`, healed
# by Phase 1). What it must never be: '' (the pre-#3077 stored placeholder)
# or the instance id (the pre-#3096 physical-id degradation, an `i-...`
# where an address belongs -- the discriminating negative).
if echo "${NOWAIT_STATE}" | jq -e '.outputs | has("PublicIp")' >/dev/null; then
  NOWAIT_PUBLIC_IP_OUTPUT=$(echo "${NOWAIT_STATE}" | jq -r '.outputs.PublicIp // ""')
  case "${NOWAIT_PUBLIC_IP_OUTPUT}" in
    i-*)
      echo "FAIL: issue #3096 -- .outputs.PublicIp is the instance id '${NOWAIT_PUBLIC_IP_OUTPUT}' after the --no-wait deploy; the live arm degraded a still-unassigned address to the physical id instead of refusing" >&2
      echo "${NOWAIT_STATE}" | jq '.outputs'
      exit 1
      ;;
    ""|null)
      echo "FAIL: issue #3077 -- .outputs.PublicIp is '${NOWAIT_PUBLIC_IP_OUTPUT}' after the --no-wait deploy; an unassigned address must be ABSENT (skipped) or the live address, never a stored placeholder" >&2
      echo "${NOWAIT_STATE}" | jq '.outputs'
      exit 1
      ;;
  esac
  if ! echo "${NOWAIT_PUBLIC_IP_OUTPUT}" | grep -Eq '^[0-9]+(\.[0-9]+){3}$'; then
    echo "FAIL: issue #3096 -- .outputs.PublicIp is '${NOWAIT_PUBLIC_IP_OUTPUT}' after the --no-wait deploy, neither an IPv4 address nor absent" >&2
    echo "${NOWAIT_STATE}" | jq '.outputs'
    exit 1
  fi
  echo "    OK: --no-wait Output PublicIp resolved to the live address '${NOWAIT_PUBLIC_IP_OUTPUT}' (assigned by the time the Outputs pass ran)"
else
  NOWAIT_SKIPPED=$(echo "${NOWAIT_STATE}" | jq -r '.skippedOutputs // {} | has("PublicIp")')
  if [ "${NOWAIT_SKIPPED}" != "true" ]; then
    echo "FAIL: issue #3096 -- .outputs.PublicIp is absent after the --no-wait deploy but .skippedOutputs does not record it; a refused Output must be recorded as skipped so the next deploy re-resolves it" >&2
    echo "${NOWAIT_STATE}" | jq '{outputs, skippedOutputs}'
    exit 1
  fi
  echo "    OK: --no-wait Output PublicIp was REFUSED while the instance was pending and skipped (absent from .outputs, recorded in .skippedOutputs) -- never the instance id"
fi

# Let both instances settle so Phase 1's Outputs pass can resolve the real
# address, and so the pre-existing #1281 association assertion below reads a
# running instance.
echo "    waiting for both instances to reach running"
aws ec2 wait instance-running \
  --instance-ids "${INSTANCE_ID}" "${PUBLIC_INSTANCE_ID}" \
  --region "${REGION}"

# --- Phase 1: deploy --------------------------------------------------
# Over the Phase 0 stack this is a no-change deploy, whose Outputs pass
# re-resolves every Output against state (issue #875) -- the heal #3077 buys.
echo "==> Phase 1: deploy with the local binary (default wait; heals the --no-wait Outputs)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

# --- Assertions: the Output healed (issue #3077, the discriminating half) ---
HEALED_PUBLIC_IP=$(echo "${STATE}" | jq -r '.outputs.PublicIp // ""')
LIVE_PUBLIC_IP=$(aws ec2 describe-instances \
  --instance-ids "${INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' \
  --output text)
if [ -z "${LIVE_PUBLIC_IP}" ] || [ "${LIVE_PUBLIC_IP}" = "None" ]; then
  echo "FAIL: running instance ${INSTANCE_ID} reports no PublicIpAddress; the fixture's public subnet should map one on launch" >&2
  exit 1
fi
if [ "${HEALED_PUBLIC_IP}" != "${LIVE_PUBLIC_IP}" ]; then
  echo "FAIL: issue #3077 -- .outputs.PublicIp is '${HEALED_PUBLIC_IP}' after the second deploy, expected the live address ${LIVE_PUBLIC_IP}; the --no-wait record did not heal (a stored '' is served from state and never re-read)" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
echo "    OK: .outputs.PublicIp healed to the live address ${LIVE_PUBLIC_IP} on the second deploy (issue #3077)"

# The healing deploy also CLEARS the skipped-outputs digest row Phase 0 may
# have written (issue #3096): the record says what THIS deploy skipped, and
# it skipped nothing. A row surviving here would make `cdkd diff` preview the
# healed Output as absent.
HEALED_SKIPPED=$(echo "${STATE}" | jq -r '.skippedOutputs // {} | has("PublicIp")')
if [ "${HEALED_SKIPPED}" != "false" ]; then
  echo "FAIL: issue #3096 -- .skippedOutputs still records PublicIp after the healing deploy (has=${HEALED_SKIPPED}); the digest row must clear once the Output resolves" >&2
  echo "${STATE}" | jq '{outputs, skippedOutputs}'
  exit 1
fi
echo "    OK: .skippedOutputs no longer records PublicIp after the healing deploy"

# Issue #3097: the no-change deploy keeps the read-back and the Output.
assert_default_vpc_sg "${STATE}" "Phase 1"

# Confirm the instance took the SDK provider path (NOT Cloud Control). If a
# SDK-unwired prop ever sneaks into the template, provisionedBy flips to
# 'cc-api' and this fixture would no longer verify the SDK backfill.
# Both instances (the #609 backfill one AND the #1281 NetworkInterfaces one)
# must be on the SDK path; a cc-api entry means an SDK-unwired prop crept in.
CC_API_COUNT=$(echo "${STATE}" | jq '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::Instance") | select((.value.provisionedBy // "sdk") == "cc-api")] | length')
if [ "${CC_API_COUNT}" != "0" ]; then
  echo "FAIL: ${CC_API_COUNT} instance(s) provisioned via Cloud Control (cc-api), not the SDK provider — an SDK-unwired prop must have crept into the template (#609 / #1281)" >&2
  exit 1
fi
echo "    OK: all instances provisioned via the SDK provider path"

INSTANCE_ID=$(echo "${STATE}" | jq -r '.outputs.InstanceId // ""')
if [ -z "${INSTANCE_ID}" ] || [ "${INSTANCE_ID}" = "null" ]; then
  echo "FAIL: could not resolve EC2 Instance id from state" >&2
  echo "${STATE}" | jq .
  exit 1
fi
echo "    resolved instance id: ${INSTANCE_ID}"
PLACEMENT_GROUP_NAME=$(echo "${STATE}" | jq -r '.outputs.PlacementGroupName // ""')

# --- Assertions: issue #2039 RunInstances idempotency token -----------------
# cdkd retries a transient HTTP 500 across a multi-second schedule, so a 500
# whose RunInstances actually SUCCEEDED server-side re-invokes create(). Without
# a ClientToken that replay launches a SECOND instance which no state record
# names -- invisible to `cdkd destroy`, billing forever.
#
# The property cannot be provoked from outside (AWS does not 500 on demand), so
# it is verified in its two halves, both against real AWS:
#   (a) cdkd SENT a cdkd-derived token -- read back off the live instance;
#   (b) that token is REGISTERED with EC2 as an idempotency key -- replaying
#       RunInstances with it must NOT produce a new instance.
# Half (b) is the one that matters: a token EC2 does not recognise would let the
# replay through, which is precisely the pre-fix behaviour.
CLIENT_TOKEN=$(aws ec2 describe-instances \
  --instance-ids "${INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'Reservations[0].Instances[0].ClientToken' \
  --output text)
case "${CLIENT_TOKEN}" in
  cdkd-*)
    echo "    OK: RunInstances carried a cdkd-derived ClientToken (${CLIENT_TOKEN})"
    ;;
  *)
    echo "FAIL: issue #2039 -- the instance carries no cdkd ClientToken (got: '${CLIENT_TOKEN}'); a retried 500 would launch a duplicate, untracked instance" >&2
    exit 1
    ;;
esac

# Replay the launch with the SAME token. Two independent checks follow, because
# each one alone has a hole:
#   - the BRANCH on the replay's exit code proves the replay actually reached
#     EC2's idempotency machinery (without it, a replay refused for an unrelated
#     reason -- no permission, no capacity -- would leave the count check below
#     passing vacuously);
#   - the COUNT of instances carrying this client token is the real verdict, and
#     it depends on no error-code spelling at all. `client-token` is a documented
#     describe-instances filter ("The idempotency token you provided when you
#     launched the instance"), and cdkd mixes a per-process nonce into the token,
#     so no earlier run of this fixture can contribute to the count.
# Read the launch parameters off the live instance so the replay is a
# WELL-FORMED request. Omitting the subnet makes EC2 fall back to the default
# VPC, and an account without one answers `VPCIdNotSpecified` -- which would red
# a CORRECT implementation, since the request never reaches the idempotency
# check at all. The subnet also pins the security groups' VPC.
REPLAY_PARAMS=$(aws ec2 describe-instances \
  --instance-ids "${INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'Reservations[0].Instances[0].[ImageId,InstanceType,SubnetId]' \
  --output text)
REPLAY_IMAGE_ID=$(printf '%s' "${REPLAY_PARAMS}" | awk '{print $1}')
REPLAY_INSTANCE_TYPE=$(printf '%s' "${REPLAY_PARAMS}" | awk '{print $2}')
REPLAY_SUBNET_ID=$(printf '%s' "${REPLAY_PARAMS}" | awk '{print $3}')
# `--output text` renders a JMESPath null as the literal string None, so an
# instance with no SubnetId would otherwise be replayed as `--subnet-id None`.
if [ "${REPLAY_SUBNET_ID}" = "None" ]; then
  REPLAY_SUBNET_ID=""
fi
if [ -z "${REPLAY_IMAGE_ID}" ] || [ "${REPLAY_IMAGE_ID}" = "None" ]; then
  echo "FAIL: could not read the launch parameters back off instance ${INSTANCE_ID} for the #2039 replay" >&2
  exit 1
fi

set +e
# `--count 1`, NOT `--min-count 1 --max-count 1`: those are the API's parameter
# names (`MinCount` / `MaxCount`) and the CLI v2 rejects them outright with
# `Unknown options` (rc=255) -- so the replay never reaches EC2 at all. Measured
# against the real CLI with `--dry-run`.
#
# `--no-cli-auto-prompt` because a machine with `cli_auto_prompt = on-partial`
# in ~/.aws/config answers a malformed request with an interactive prompt whose
# escape sequences then land in the captured output.
REPLAY_OUT=$(aws ec2 run-instances \
  --no-cli-auto-prompt \
  --client-token "${CLIENT_TOKEN}" \
  --image-id "${REPLAY_IMAGE_ID}" \
  --instance-type "${REPLAY_INSTANCE_TYPE}" \
  ${REPLAY_SUBNET_ID:+--subnet-id "${REPLAY_SUBNET_ID}"} \
  --count 1 \
  --region "${REGION}" \
  --query 'Instances[0].InstanceId' \
  --output text 2>&1 </dev/null)
REPLAY_RC=$?
REPLAY_OUT=$(sanitize_aws_output "${REPLAY_OUT}")
set -e

# The EXIT CODE decides which branch applies -- greping the output alone would
# read a new instance id and an error string the same way.
if [ "${REPLAY_RC}" -eq 0 ]; then
  if [ "${REPLAY_OUT}" = "${INSTANCE_ID}" ]; then
    echo "    OK: replaying RunInstances with the same ClientToken returned the ORIGINAL instance"
  else
    # The replay launched a real instance. Record it so cleanup terminates it,
    # then fail -- this is exactly the orphan issue #2039 is about.
    aws ec2 terminate-instances \
      --instance-ids "${REPLAY_OUT}" \
      --region "${REGION}" >/dev/null 2>&1 || true
    echo "FAIL: issue #2039 -- replaying RunInstances with the cdkd ClientToken launched a SECOND instance (${REPLAY_OUT}); the token is not registered with EC2. Terminate requested; verify with: aws ec2 describe-instances --instance-ids ${REPLAY_OUT}" >&2
    exit 1
  fi
# Matched case-INSENSITIVELY on the substring rather than on one exact code:
# EC2 answers a known token with IdempotentParameterMismatch (this replay sends
# a deliberately minimal request) or IdempotentInstanceTerminated, and neither
# spelling is carried in any local artifact this repo can check before the run.
# Any EC2 error containing "idempotent" comes from the idempotency machinery,
# which is all this branch needs to establish.
elif grep -qi 'idempotent' <<<"${REPLAY_OUT}"; then
  echo "    OK: EC2 recognised the ClientToken (idempotency error on the minimal replay: ${REPLAY_OUT})"
else
  echo "FAIL: issue #2039 -- the ClientToken replay never reached the EC2 idempotency check (rc=${REPLAY_RC}): ${REPLAY_OUT}. Without it the count assertion below would pass vacuously." >&2
  exit 1
fi

# The verdict, independent of the branch above: exactly ONE live instance may
# carry this token.
TOKEN_HOLDERS=$(aws ec2 describe-instances \
  --filters "Name=client-token,Values=${CLIENT_TOKEN}" \
  --region "${REGION}" \
  --query 'Reservations[].Instances[?State.Name!=`terminated`].InstanceId[]' \
  --output text)
TOKEN_HOLDER_COUNT=$(printf '%s' "${TOKEN_HOLDERS}" | wc -w | tr -d ' ')
if [ "${TOKEN_HOLDER_COUNT}" != "1" ]; then
  for extra in ${TOKEN_HOLDERS}; do
    if [ "${extra}" != "${INSTANCE_ID}" ]; then
      aws ec2 terminate-instances \
        --instance-ids "${extra}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  echo "FAIL: issue #2039 -- ${TOKEN_HOLDER_COUNT} live instances carry ClientToken ${CLIENT_TOKEN} (expected exactly 1): ${TOKEN_HOLDERS}. Terminate requested for the extras." >&2
  exit 1
fi
echo "    OK: exactly one live instance carries the ClientToken"

# --- Assertions: the #1281 NetworkInterfaces-shaped instance ----------------
PUBLIC_INSTANCE_ID=$(echo "${STATE}" | jq -r '.outputs.PublicInstanceId // ""')
if [ -z "${PUBLIC_INSTANCE_ID}" ] || [ "${PUBLIC_INSTANCE_ID}" = "null" ]; then
  echo "FAIL: could not resolve the NetworkInterfaces-shaped instance id from state outputs" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
PUBLIC_INSTANCE=$(aws ec2 describe-instances \
  --instance-ids "${PUBLIC_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'Reservations[0].Instances[0]' --output json)
# The whole point of associatePublicIpAddress: the launched ENI must carry a
# public IP association. A NetworkInterfaces mapping that silently dropped the
# flag would still launch a working instance -- without the address.
PUBLIC_IP=$(echo "${PUBLIC_INSTANCE}" | jq -r '.NetworkInterfaces[0].Association.PublicIp // ""')
if [ -z "${PUBLIC_IP}" ]; then
  echo "FAIL: NetworkInterfaces-shaped instance ${PUBLIC_INSTANCE_ID} has no public IP association — AssociatePublicIpAddress did not reach RunInstances (#1281)" >&2
  echo "${PUBLIC_INSTANCE}" | jq '{NetworkInterfaces}'
  exit 1
fi
NI_GROUP=$(echo "${PUBLIC_INSTANCE}" | jq -r '.NetworkInterfaces[0].Groups[0].GroupId // ""')
if [ -z "${NI_GROUP}" ]; then
  echo "FAIL: NetworkInterfaces-shaped instance has no security group on its ENI — GroupSet did not reach RunInstances (#1281)" >&2
  exit 1
fi
echo "    OK: #1281 instance ${PUBLIC_INSTANCE_ID} has public IP ${PUBLIC_IP} and ENI group ${NI_GROUP}"

# --- Assertions: the #5445 BlockDeviceMappings Ebs members reached AWS -------
# The #1281 instance also declares a /dev/sdf gp3 data volume, Encrypted with
# the fixture-owned CMK and 3500 IOPS. Before #5445 only VolumeSize /
# VolumeType / DeleteOnTermination were sent, so the volume launched without
# the CMK (unencrypted, or under the account's default key) and at the gp3
# baseline of 3000 IOPS. KmsKeyId is the discriminating half for encryption:
# an account with EBS encryption-by-default passes `Encrypted` on its own.
EBS_KEY_ARN=$(echo "${STATE}" | jq -r '.outputs.EbsKeyArn // ""')
case "${EBS_KEY_ARN}" in
  arn:aws*:kms:*:key/*) ;;
  *)
    echo "FAIL: issue #5445 -- .outputs.EbsKeyArn is '${EBS_KEY_ARN}', expected a KMS key ARN" >&2
    echo "${STATE}" | jq '.outputs'
    exit 1
    ;;
esac
SDF_VOLUME_ID=$(echo "${PUBLIC_INSTANCE}" | jq -r '[.BlockDeviceMappings[]? | select(.DeviceName == "/dev/sdf") | .Ebs.VolumeId] | first // ""')
if [ -z "${SDF_VOLUME_ID}" ]; then
  echo "FAIL: issue #5445 -- instance ${PUBLIC_INSTANCE_ID} has no /dev/sdf volume; the BlockDeviceMappings entry did not reach RunInstances" >&2
  echo "${PUBLIC_INSTANCE}" | jq '{BlockDeviceMappings}'
  exit 1
fi
SDF_VOLUME=$(aws ec2 describe-volumes \
  --volume-ids "${SDF_VOLUME_ID}" \
  --region "${REGION}" \
  --query 'Volumes[0]' --output json)
SDF_ENCRYPTED=$(echo "${SDF_VOLUME}" | jq -r 'if has("Encrypted") then .Encrypted | tostring else "null" end')
SDF_KMS_KEY=$(echo "${SDF_VOLUME}" | jq -r '.KmsKeyId // "<absent>"')
SDF_IOPS=$(echo "${SDF_VOLUME}" | jq -r '.Iops // "<absent>"')
SDF_TYPE=$(echo "${SDF_VOLUME}" | jq -r '.VolumeType // "<absent>"')
SDF_SIZE=$(echo "${SDF_VOLUME}" | jq -r '.Size // "<absent>"')
if [ "${SDF_ENCRYPTED}" != "true" ]; then
  echo "FAIL: issue #5445 -- /dev/sdf volume ${SDF_VOLUME_ID} Encrypted is '${SDF_ENCRYPTED}', expected true; Ebs.Encrypted was dropped on create" >&2
  echo "${SDF_VOLUME}" | jq '{Encrypted, KmsKeyId, Iops, VolumeType, Size}'
  exit 1
fi
if [ "${SDF_KMS_KEY}" != "${EBS_KEY_ARN}" ]; then
  echo "FAIL: issue #5445 -- /dev/sdf volume ${SDF_VOLUME_ID} KmsKeyId is '${SDF_KMS_KEY}', expected the fixture CMK ${EBS_KEY_ARN}; Ebs.KmsKeyId was dropped on create" >&2
  echo "${SDF_VOLUME}" | jq '{Encrypted, KmsKeyId, Iops, VolumeType, Size}'
  exit 1
fi
if [ "${SDF_IOPS}" != "3500" ]; then
  echo "FAIL: issue #5445 -- /dev/sdf volume ${SDF_VOLUME_ID} Iops is '${SDF_IOPS}', expected 3500 (the gp3 baseline is 3000); Ebs.Iops was dropped on create" >&2
  echo "${SDF_VOLUME}" | jq '{Encrypted, KmsKeyId, Iops, VolumeType, Size}'
  exit 1
fi
# Controls: members the pre-#5445 mapper already sent.
if [ "${SDF_TYPE}" != "gp3" ] || [ "${SDF_SIZE}" != "8" ]; then
  echo "FAIL: issue #5445 control -- /dev/sdf volume ${SDF_VOLUME_ID} is ${SDF_TYPE} / ${SDF_SIZE} GiB, expected gp3 / 8 GiB" >&2
  exit 1
fi
echo "    OK: #5445 /dev/sdf volume ${SDF_VOLUME_ID} is Encrypted with the fixture CMK ${EBS_KEY_ARN}, Iops 3500, gp3 / 8 GiB"

# --- Assertions: each backfilled prop reached AWS ---------------------
INSTANCE=$(aws ec2 describe-instances \
  --instance-ids "${INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'Reservations[0].Instances[0]' --output json 2>/dev/null)
if [ -z "${INSTANCE}" ] || [ "${INSTANCE}" = "null" ]; then
  echo "FAIL: DescribeInstances returned empty for ${INSTANCE_ID}" >&2
  exit 1
fi

# Monitoring: detailed monitoring -> .Monitoring.State == 'enabled'
# (or 'pending' right after launch). A silent-drop leaves it 'disabled'.
ACTUAL_MONITORING=$(echo "${INSTANCE}" | jq -r '.Monitoring.State // "null"')
if [ "${ACTUAL_MONITORING}" != "enabled" ] && [ "${ACTUAL_MONITORING}" != "pending" ]; then
  echo "FAIL: Monitoring.State is '${ACTUAL_MONITORING}', expected enabled/pending (Monitoring silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: Monitoring.State == ${ACTUAL_MONITORING} on AWS (Monitoring silent-drop CLOSED by #609)"

# EbsOptimized: explicit true from the template. A silent-drop leaves false.
ACTUAL_EBS_OPTIMIZED=$(echo "${INSTANCE}" | jq -r 'if has("EbsOptimized") then .EbsOptimized | tostring else "null" end')
if [ "${ACTUAL_EBS_OPTIMIZED}" != "true" ]; then
  echo "FAIL: EbsOptimized is '${ACTUAL_EBS_OPTIMIZED}', expected true (EbsOptimized silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: EbsOptimized == true on AWS (EbsOptimized silent-drop CLOSED by #609)"

# MetadataOptions: IMDSv2 enforcement (HttpTokens == 'required'). A
# silent-drop leaves AWS at the account default (commonly 'optional').
ACTUAL_HTTP_TOKENS=$(echo "${INSTANCE}" | jq -r '.MetadataOptions.HttpTokens // "null"')
if [ "${ACTUAL_HTTP_TOKENS}" != "required" ]; then
  echo "FAIL: MetadataOptions.HttpTokens is '${ACTUAL_HTTP_TOKENS}', expected required (MetadataOptions silent-drop NOT closed)" >&2
  echo "${INSTANCE}" | jq '.MetadataOptions'
  exit 1
fi
echo "    OK: MetadataOptions.HttpTokens == required on AWS (IMDSv2 enforced; MetadataOptions silent-drop CLOSED by #609)"
# HttpPutResponseHopLimit: the fixture sets 3, NOT the AL2023 default (2), so
# the issue #1160 removal phase can tell CloudFormation's KEEP from a reset.
ACTUAL_HOP_LIMIT=$(echo "${INSTANCE}" | jq -r '.MetadataOptions.HttpPutResponseHopLimit // "null"')
if [ "${ACTUAL_HOP_LIMIT}" != "3" ]; then
  echo "FAIL: MetadataOptions.HttpPutResponseHopLimit is '${ACTUAL_HOP_LIMIT}', expected 3 (MetadataOptions silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: MetadataOptions.HttpPutResponseHopLimit == 3 on AWS"

# DisableApiTermination: not on DescribeInstances — needs the dedicated
# DescribeInstanceAttribute call. A silent-drop leaves it false.
ACTUAL_DISABLE_TERM=$(aws ec2 describe-instance-attribute \
  --instance-id "${INSTANCE_ID}" \
  --attribute disableApiTermination \
  --region "${REGION}" \
  --query 'DisableApiTermination.Value' --output text)
if [ "${ACTUAL_DISABLE_TERM}" != "True" ] && [ "${ACTUAL_DISABLE_TERM}" != "true" ]; then
  echo "FAIL: DisableApiTermination is '${ACTUAL_DISABLE_TERM}', expected True (DisableApiTermination silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: DisableApiTermination == ${ACTUAL_DISABLE_TERM} on AWS (DisableApiTermination silent-drop CLOSED by #609)"

# CreditSpecification: T-family burstable mode. The fixture sets 'standard',
# which is NOT the t3 default ('unlimited'), so a silent-drop reads as
# 'unlimited'.
ACTUAL_CPU_CREDITS=$(aws ec2 describe-instance-credit-specifications \
  --instance-ids "${INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'InstanceCreditSpecifications[0].CpuCredits' --output text)
if [ "${ACTUAL_CPU_CREDITS}" != "standard" ]; then
  echo "FAIL: CreditSpecification.CpuCredits is '${ACTUAL_CPU_CREDITS}', expected standard (CreditSpecification silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: CreditSpecification.CpuCredits == standard on AWS (CreditSpecification silent-drop CLOSED by #609)"

# AvailabilityZone (#1276): the CFn property maps to RunInstances'
# `Placement.AvailabilityZone`. Compare AWS against the value cdkd recorded in
# state for THIS instance (the resolved template value) rather than a hardcoded
# AZ, which would break the moment the fixture's VPC lands elsewhere.
# Read by logical id: other instances (LtInstance5630 takes its zone from its
# subnet) declare no AvailabilityZone.
EXPECTED_AZ=$(echo "${STATE}" | jq -r '.resources.Instance.properties.AvailabilityZone // ""')
if [ -z "${EXPECTED_AZ}" ] || [ "${EXPECTED_AZ}" = "null" ]; then
  echo "FAIL: state records no AvailabilityZone for the instance — the template must emit it (issue #1276)" >&2
  echo "${STATE}" | jq '.resources'
  exit 1
fi
ACTUAL_AZ=$(echo "${INSTANCE}" | jq -r '.Placement.AvailabilityZone // "null"')
if [ "${ACTUAL_AZ}" != "${EXPECTED_AZ}" ]; then
  echo "FAIL: Placement.AvailabilityZone is '${ACTUAL_AZ}', expected '${EXPECTED_AZ}' (AvailabilityZone silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: Placement.AvailabilityZone == ${ACTUAL_AZ} on AWS (AvailabilityZone silent-drop CLOSED by #1276, instance stayed on the SDK path)"

# --- Assertions: the issue #5630 launch options reached AWS ------------------
# Before #5630 each of these was SDK-unwired, so the instance carrying it went
# to Cloud Control (the provisionedBy guard above reds first); each value here
# is the non-default one, so a dropped member reads as the default.
ACTUAL_SHUTDOWN=$(aws ec2 describe-instance-attribute --instance-id "${INSTANCE_ID}" \
  --attribute instanceInitiatedShutdownBehavior --region "${REGION}" \
  --query 'InstanceInitiatedShutdownBehavior.Value' --output text 2>&1) \
  || ACTUAL_SHUTDOWN="<describe-failed: $(sanitize_aws_output "${ACTUAL_SHUTDOWN}")>"
if [ "${ACTUAL_SHUTDOWN}" != "terminate" ]; then
  echo "FAIL: issue #5630 -- InstanceInitiatedShutdownBehavior of ${INSTANCE_ID} is '${ACTUAL_SHUTDOWN}', expected terminate (the default is stop)" >&2
  exit 1
fi
echo "    OK: #5630 InstanceInitiatedShutdownBehavior == terminate on ${INSTANCE_ID}"
ACTUAL_CPU=$(echo "${PUBLIC_INSTANCE}" | jq -r '"\(.CpuOptions.CoreCount // "null")/\(.CpuOptions.ThreadsPerCore // "null")"')
if [ "${ACTUAL_CPU}" != "1/1" ]; then
  echo "FAIL: issue #5630 -- CpuOptions CoreCount/ThreadsPerCore of ${PUBLIC_INSTANCE_ID} is '${ACTUAL_CPU}', expected 1/1 (t3.nano's default is 1/2)" >&2
  exit 1
fi
ACTUAL_HIBERNATION=$(echo "${PUBLIC_INSTANCE}" | jq -r 'if (.HibernationOptions | has("Configured")) then .HibernationOptions.Configured | tostring else "null" end')
if [ "${ACTUAL_HIBERNATION}" != "true" ]; then
  echo "FAIL: issue #5630 -- HibernationOptions.Configured of ${PUBLIC_INSTANCE_ID} is '${ACTUAL_HIBERNATION}', expected true" >&2
  exit 1
fi
echo "    OK: #5630 ${PUBLIC_INSTANCE_ID} launched with CpuOptions 1/1 and hibernation configured"

# Issue #5630 (second slice): SourceDestCheck=false is not a RunInstances input,
# so cdkd sends it after the launch (Phase 0 sent it to a `pending` instance);
# a dropped call reads as true, the EC2 default.
ACTUAL_SDC=$(echo "${INSTANCE}" | jq -r 'if has("SourceDestCheck") then .SourceDestCheck | tostring else "null" end')
if [ "${ACTUAL_SDC}" != "false" ]; then
  echo "FAIL: issue #5630 -- SourceDestCheck of ${INSTANCE_ID} is '${ACTUAL_SDC}', expected false (the default is true)" >&2
  exit 1
fi
ACTUAL_PRIVATE_IP=$(echo "${INSTANCE}" | jq -r '.PrivateIpAddress // "null"')
if [ "${ACTUAL_PRIVATE_IP}" != "10.0.0.200" ]; then
  echo "FAIL: issue #5630 -- PrivateIpAddress of ${INSTANCE_ID} is '${ACTUAL_PRIVATE_IP}', expected 10.0.0.200 (a dropped one is AWS-assigned)" >&2
  exit 1
fi
EXPECTED_PG="${PLACEMENT_GROUP_NAME}"
ACTUAL_PG=$(echo "${INSTANCE}" | jq -r '.Placement.GroupName // ""')
if [ -z "${EXPECTED_PG}" ] || [ "${ACTUAL_PG}" != "${EXPECTED_PG}" ]; then
  echo "FAIL: issue #5630 -- Placement.GroupName of ${INSTANCE_ID} is '${ACTUAL_PG}', expected the fixture's placement group '${EXPECTED_PG}'" >&2
  exit 1
fi
ACTUAL_TENANCY=$(echo "${INSTANCE}" | jq -r '.Placement.Tenancy // "null"')
if [ "${ACTUAL_TENANCY}" != "default" ]; then
  echo "FAIL: issue #5630 -- Placement.Tenancy of ${INSTANCE_ID} is '${ACTUAL_TENANCY}', expected default" >&2
  exit 1
fi
echo "    OK: #5630 ${INSTANCE_ID} has SourceDestCheck=false, PrivateIpAddress 10.0.0.200, placement group ${ACTUAL_PG}, tenancy default"
# Issue #5630 (third slice): PrivateDnsNameOptions rides RunInstances. Both
# declared values are the non-default ones (the subnet's default is ip-name,
# A record off), and a resource-name hostname is the instance id.
ACTUAL_DNS=$(echo "${INSTANCE}" | jq -r '"\(.PrivateDnsNameOptions.HostnameType // "null")/\(.PrivateDnsNameOptions.EnableResourceNameDnsARecord | if . == null then "null" else tostring end)"')
if [ "${ACTUAL_DNS}" != "resource-name/true" ]; then
  echo "FAIL: issue #5630 -- PrivateDnsNameOptions HostnameType/EnableResourceNameDnsARecord of ${INSTANCE_ID} is '${ACTUAL_DNS}', expected resource-name/true (the subnet default is ip-name/false)" >&2
  exit 1
fi
P1_DNS_NAME=$(echo "${INSTANCE}" | jq -r '.PrivateDnsName // ""')
case "${P1_DNS_NAME}" in
  "${INSTANCE_ID}".*) ;;
  *) echo "FAIL: issue #5630 -- PrivateDnsName of ${INSTANCE_ID} is '${P1_DNS_NAME}', expected the resource-name form ${INSTANCE_ID}.<domain>" >&2; exit 1 ;;
esac
echo "    OK: #5630 ${INSTANCE_ID} launched with PrivateDnsNameOptions resource-name + A record (${P1_DNS_NAME})"
# Issue #5630 (third slice): Ipv6AddressCount / Ipv6Addresses ride RunInstances
# for the two instances in the IPv6 subnet; a dropped one leaves the instance
# with no IPv6 address (the subnet does not assign one on its own).
IPV6_COUNT_INSTANCE_ID=$(echo "${STATE}" | jq -r '.outputs.Ipv6CountInstanceId // ""')
IPV6_ADDRESS_INSTANCE_ID=$(echo "${STATE}" | jq -r '.outputs.Ipv6AddressInstanceId // ""')
IPV6_EXPECTED=$(echo "${STATE}" | jq -r '.outputs.Ipv6AddressExpected // ""')
# Kept to prove no later phase replaces them (both properties are create-only).
P1_IPV6_COUNT_INSTANCE_ID="${IPV6_COUNT_INSTANCE_ID}"
P1_IPV6_ADDRESS_INSTANCE_ID="${IPV6_ADDRESS_INSTANCE_ID}"
case "${IPV6_EXPECTED}" in
  *::77) ;;
  *) echo "FAIL: issue #5630 -- .outputs.Ipv6AddressExpected is '${IPV6_EXPECTED}', expected <the subnet /64>::77" >&2; exit 1 ;;
esac
V6_COUNT_ADDRS=$(aws ec2 describe-instances --instance-ids "${IPV6_COUNT_INSTANCE_ID}" --region "${REGION}" \
  --query "join(',', sort(Reservations[0].Instances[0].NetworkInterfaces[0].Ipv6Addresses[].Ipv6Address || \`[]\`))" \
  --output text 2>&1) \
  || V6_COUNT_ADDRS="<describe-failed: $(sanitize_aws_output "${V6_COUNT_ADDRS}")>"
case "${V6_COUNT_ADDRS}" in
  *:*,*|""|"<"*|None) echo "FAIL: issue #5630 -- ${IPV6_COUNT_INSTANCE_ID} (Ipv6AddressCount 1) holds IPv6 addresses '${V6_COUNT_ADDRS}', expected exactly one" >&2; exit 1 ;;
  *:*) ;;
  *) echo "FAIL: issue #5630 -- ${IPV6_COUNT_INSTANCE_ID} (Ipv6AddressCount 1) holds IPv6 addresses '${V6_COUNT_ADDRS}', expected exactly one" >&2; exit 1 ;;
esac
V6_FIXED_ADDRS=$(aws ec2 describe-instances --instance-ids "${IPV6_ADDRESS_INSTANCE_ID}" --region "${REGION}" \
  --query "join(',', sort(Reservations[0].Instances[0].NetworkInterfaces[0].Ipv6Addresses[].Ipv6Address || \`[]\`))" \
  --output text 2>&1) \
  || V6_FIXED_ADDRS="<describe-failed: $(sanitize_aws_output "${V6_FIXED_ADDRS}")>"
# Compared in canonical form: the expected value is built from uncompressed
# hextets (`<h1>:<h2>:<h3>:0::77` when the fourth is zero), while EC2 reports
# RFC 5952 compression.
canonical_v6() { python3 -c 'import ipaddress, sys; print(ipaddress.ip_address(sys.argv[1]))' "$1" 2>/dev/null || printf '<not an address: %s>' "$1"; }
if [ "$(canonical_v6 "${V6_FIXED_ADDRS}")" != "$(canonical_v6 "${IPV6_EXPECTED}")" ]; then
  echo "FAIL: issue #5630 -- ${IPV6_ADDRESS_INSTANCE_ID} (Ipv6Addresses ${IPV6_EXPECTED}) holds IPv6 addresses '${V6_FIXED_ADDRS}'" >&2
  exit 1
fi
echo "    OK: #5630 Ipv6AddressCount gave ${IPV6_COUNT_INSTANCE_ID} ${V6_COUNT_ADDRS}; Ipv6Addresses gave ${IPV6_ADDRESS_INSTANCE_ID} ${V6_FIXED_ADDRS}"
# Issue #7768: AvailabilityZoneId rides RunInstances' Placement on the SDK
# route. Before the wiring it was SDK-unwired, so the instance went to Cloud
# Control (which also places it): the route check discriminates, the record
# check rules out a template that stopped declaring it, and the readback
# proves the zone id reached EC2 as the subnet's.
AZID_RECORD=$(echo "${STATE}" | jq -r '[(.resources.Ipv6CountInstance5630.provisionedBy // "missing"), (.resources.Ipv6CountInstance5630.properties.AvailabilityZoneId // "absent")] | join("|")')
AZID_DECLARED="${AZID_RECORD#*|}"
case "${AZID_RECORD}" in
  sdk\|*-az[0-9]*) ;;
  *) echo "FAIL: issue #7768 -- Ipv6CountInstance5630 provisionedBy|recorded AvailabilityZoneId is '${AZID_RECORD}', expected sdk|<a zone id>" >&2; exit 1 ;;
esac
AZID_LIVE=$(aws ec2 describe-instances --instance-ids "${IPV6_COUNT_INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].[Placement.AvailabilityZoneId, SubnetId]' --output text 2>&1) \
  || AZID_LIVE="<describe-failed: $(sanitize_aws_output "${AZID_LIVE}")>"
AZID_SUBNET="${AZID_LIVE##*[[:space:]]}"
SUBNET_AZID=$(aws ec2 describe-subnets --subnet-ids "${AZID_SUBNET}" --region "${REGION}" \
  --query 'Subnets[0].AvailabilityZoneId' --output text 2>&1) \
  || SUBNET_AZID="<describe-failed: $(sanitize_aws_output "${SUBNET_AZID}")>"
if [ "${AZID_LIVE%%[[:space:]]*}" != "${AZID_DECLARED}" ] || [ "${SUBNET_AZID}" != "${AZID_DECLARED}" ]; then
  echo "FAIL: issue #7768 -- ${IPV6_COUNT_INSTANCE_ID} reads Placement.AvailabilityZoneId|SubnetId '${AZID_LIVE}' (subnet zone id '${SUBNET_AZID}'), expected the declared ${AZID_DECLARED}" >&2
  exit 1
fi
echo "    OK: #7768 ${IPV6_COUNT_INSTANCE_ID} launched on the SDK route in zone id ${AZID_DECLARED}"
# Issue #5630 (final slice): EnclaveOptions rides RunInstances on the SDK route.
# Before the wiring it was SDK-unwired, so the resource went to Cloud Control
# (which also enables enclaves): the route check is the discriminating one,
# and the readback proves the value reached EC2.
ENCLAVE_INSTANCE_ID=$(echo "${STATE}" | jq -r '.outputs.EnclaveInstanceId // ""')
P1_ENCLAVE_INSTANCE_ID="${ENCLAVE_INSTANCE_ID}"
ENCLAVE_ROUTE=$(echo "${STATE}" | jq -r '.resources.EnclaveInstance5630.provisionedBy // "missing"')
if [ "${ENCLAVE_ROUTE}" != "sdk" ]; then
  echo "FAIL: issue #5630 -- EnclaveInstance5630 is provisionedBy '${ENCLAVE_ROUTE}', expected sdk (EnclaveOptions must not route the instance to Cloud Control)" >&2
  exit 1
fi
ENCLAVE_ENABLED=$(aws ec2 describe-instances --instance-ids "${ENCLAVE_INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].EnclaveOptions.Enabled' --output text 2>&1) \
  || ENCLAVE_ENABLED="<describe-failed: $(sanitize_aws_output "${ENCLAVE_ENABLED}")>"
if [ "${ENCLAVE_ENABLED}" != "True" ]; then
  echo "FAIL: issue #5630 -- EnclaveOptions.Enabled of ${ENCLAVE_INSTANCE_ID} reads '${ENCLAVE_ENABLED}', expected True" >&2
  exit 1
fi
echo "    OK: #5630 ${ENCLAVE_INSTANCE_ID} launched on the SDK route with Nitro Enclaves enabled"
# PropagateTagsToVolumeOnCreation: RunInstances tags BOTH block-device volumes
# (root /dev/xvda and data /dev/sdf) with the instance's tag. Count the volume
# ROWS carrying it, never a length(), and require the attached total too.
PROPAGATE_VOLUMES=$(aws ec2 describe-volumes --region "${REGION}" \
  --filters "Name=attachment.instance-id,Values=${PUBLIC_INSTANCE_ID}" \
  --query 'Volumes[].[VolumeId, join(`,`, Tags[?Key==`Cdkd5630Propagate`].Value || `[]`)]' \
  --output text 2>&1) || {
  echo "FAIL: issue #5630 -- describe-volumes for ${PUBLIC_INSTANCE_ID} failed: $(sanitize_aws_output "${PROPAGATE_VOLUMES}")" >&2
  exit 1
}
PROPAGATE_TOTAL=$(printf '%s\n' "${PROPAGATE_VOLUMES}" | awk 'NF>0' | wc -l | tr -d ' ')
PROPAGATE_TAGGED=$(printf '%s\n' "${PROPAGATE_VOLUMES}" | awk '$2=="volume-tag"' | wc -l | tr -d ' ')
if [ "${PROPAGATE_TOTAL}" != "2" ] || [ "${PROPAGATE_TAGGED}" != "2" ]; then
  echo "FAIL: issue #5630 -- ${PROPAGATE_TAGGED} of ${PROPAGATE_TOTAL} volumes of ${PUBLIC_INSTANCE_ID} carry Cdkd5630Propagate=volume-tag, expected 2 of 2 (PropagateTagsToVolumeOnCreation):" >&2
  printf '%s\n' "${PROPAGATE_VOLUMES}" >&2
  exit 1
fi
echo "    OK: #5630 both volumes of ${PUBLIC_INSTANCE_ID} carry the propagated instance tag"

# Issue #5630 (fourth slice): LtInstance5630 launched from LaunchTemplate5630
# (it declares no ImageId / InstanceType of its own). EC2 tags an instance
# launched from a template with `aws:ec2launchtemplate:id`, and gives it the
# template's instance tag: neither exists when RunInstances dropped the
# LaunchTemplate (which also fails the launch for want of an ImageId). Phase 0
# created it under --no-wait, so the /dev/sdf attachment read here also proves
# the declared Volumes made the create wait for `running` and attach (Phase 1
# changes nothing on it).
P1_LT_INSTANCE_ID=$(echo "${STATE}" | jq -r '.outputs.LtInstanceId // ""')
LAUNCH_TEMPLATE_ID=$(echo "${STATE}" | jq -r '.outputs.LaunchTemplateId // ""')
LT_VOLUME_A_ID=$(echo "${STATE}" | jq -r '.outputs.LtVolumeAId // ""')
LT_VOLUME_B_ID=$(echo "${STATE}" | jq -r '.outputs.LtVolumeBId // ""')
LT_INSTANCE_ID="${P1_LT_INSTANCE_ID}"
case "${LT_INSTANCE_ID}|${LAUNCH_TEMPLATE_ID}|${LT_VOLUME_A_ID}|${LT_VOLUME_B_ID}" in
  i-*"|"lt-*"|"vol-*"|"vol-*) ;;
  *) echo "FAIL: issue #5630 -- outputs LtInstanceId/LaunchTemplateId/LtVolumeAId/LtVolumeBId are '${LT_INSTANCE_ID}|${LAUNCH_TEMPLATE_ID}|${LT_VOLUME_A_ID}|${LT_VOLUME_B_ID}'" >&2; exit 1 ;;
esac
LT_SUMMARY=$(aws ec2 describe-instances --instance-ids "${LT_INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].[InstanceType, Tags[?Key==`aws:ec2launchtemplate:id`].Value | [0], Tags[?Key==`Cdkd5630Lt`].Value | [0]]' \
  --output text 2>&1) \
  || LT_SUMMARY="<describe-failed: $(sanitize_aws_output "${LT_SUMMARY}")>"
LT_SUMMARY=$(printf '%s' "${LT_SUMMARY}" | tr '\t' '|')
if [ "${LT_SUMMARY}" != "t3.nano|${LAUNCH_TEMPLATE_ID}|from-template" ]; then
  echo "FAIL: issue #5630 -- ${LT_INSTANCE_ID} reads InstanceType|aws:ec2launchtemplate:id|Cdkd5630Lt '${LT_SUMMARY}', expected 't3.nano|${LAUNCH_TEMPLATE_ID}|from-template'; the LaunchTemplate did not reach RunInstances" >&2
  exit 1
fi
lt_volume_attachment() { # usage: lt_volume_attachment <volume-id> -> "<state>|<instance>|<device>|<attach state>"
  local out
  out=$(aws ec2 describe-volumes --volume-ids "$1" --region "${REGION}" \
    --query 'Volumes[0].[State, Attachments[0].InstanceId, Attachments[0].Device, Attachments[0].State]' \
    --output text) || return 1  # the CLI's own error stays on stderr
  printf '%s' "${out}" | tr '\t' '|'
}
P1_VOL_A=$(lt_volume_attachment "${LT_VOLUME_A_ID}") || P1_VOL_A="<describe-failed>"
P1_VOL_B=$(lt_volume_attachment "${LT_VOLUME_B_ID}") || P1_VOL_B="<describe-failed>"
if [ "${P1_VOL_A}" != "in-use|${LT_INSTANCE_ID}|/dev/sdf|attached" ] || [ "${P1_VOL_B}" != "available|None|None|None" ]; then
  echo "FAIL: issue #5630 -- volume A ${LT_VOLUME_A_ID} reads '${P1_VOL_A}' (expected in-use|${LT_INSTANCE_ID}|/dev/sdf|attached) and volume B ${LT_VOLUME_B_ID} '${P1_VOL_B}' (expected available|None|None|None); the declared Volumes entry was not attached" >&2
  exit 1
fi
echo "    OK: #5630 ${LT_INSTANCE_ID} launched from ${LAUNCH_TEMPLATE_ID} (t3.nano, template tag) with volume ${LT_VOLUME_A_ID} attached at /dev/sdf"
OBSERVED_LT_VOLUMES=$(echo "${STATE}" | jq -c '.resources.LtInstance5630.observedProperties.Volumes // "<absent>"')
if [ "${OBSERVED_LT_VOLUMES}" != "[{\"Device\":\"/dev/sdf\",\"VolumeId\":\"${LT_VOLUME_A_ID}\"}]" ]; then
  echo "FAIL: issue #5630 -- observedProperties.Volumes of LtInstance5630 is '${OBSERVED_LT_VOLUMES}', expected the /dev/sdf entry for ${LT_VOLUME_A_ID} (readCurrentState did not read Volumes back)" >&2
  exit 1
fi
echo "    OK: #5630 observedProperties.Volumes recorded on LtInstance5630"

# Issue #5630 (third slice): the deploy-time readback recorded the hostname
# options in the instance's observedProperties, so the drift arm below compares
# a real baseline under PrivateDnsNameOptions rather than an absent key.
OBSERVED_DNS=$(echo "${STATE}" | jq -r '.resources.Instance.observedProperties.PrivateDnsNameOptions.HostnameType // "<absent>"')
if [ "${OBSERVED_DNS}" != "resource-name" ]; then
  echo "FAIL: issue #5630 -- observedProperties.PrivateDnsNameOptions.HostnameType of Instance is '${OBSERVED_DNS}', expected resource-name (readCurrentState did not record the hostname options)" >&2
  exit 1
fi
echo "    OK: #5630 observedProperties.PrivateDnsNameOptions.HostnameType == resource-name on Instance"

# Issue #5630: `cdkd drift` reads the three properties back. Both instances
# must be COMPARED (never drift unknown), and neither may report drift under
# them; drift elsewhere on an instance is out of this arm's scope.
DRIFT_JSON="$(mktemp -t cdkd-ec2-instance-drift.XXXXXX)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}"
DRIFT_RC=$?
set -e
for lid in Instance PublicInstance LtInstance5630; do
  COMPARED=$(jq --arg l "${lid}" '[(.[].clean[], .[].drifted[]) | select(.logicalId == $l)] | length' "${DRIFT_JSON}") || COMPARED="?"
  BACKFILL_DRIFT=$(jq -r --arg l "${lid}" '[.[].drifted[] | select(.logicalId == $l) | .changes[].path | select(test("^(CpuOptions|HibernationOptions|InstanceInitiatedShutdownBehavior|SourceDestCheck|Tenancy|PlacementGroupName|PrivateIpAddress|PrivateDnsNameOptions|Volumes)(\\.|$)"))] | join(",")' "${DRIFT_JSON}") || BACKFILL_DRIFT="?"
  if [ "${COMPARED}" != "1" ] || [ -n "${BACKFILL_DRIFT}" ]; then
    echo "FAIL: issue #5630 -- cdkd drift on ${lid}: compared=${COMPARED} drifted paths under the backfilled properties='${BACKFILL_DRIFT}' (rc=${DRIFT_RC}):" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
  fi
done
rm -f "${DRIFT_JSON}"
echo "    OK: #5630 the three instances compared by cdkd drift, no drift under CpuOptions / HibernationOptions / InstanceInitiatedShutdownBehavior / SourceDestCheck / Tenancy / PlacementGroupName / PrivateIpAddress / PrivateDnsNameOptions / Volumes"

# go-to-k/cdkd#8510: `cdkd drift` reads PublicInstance's declared
# NetworkInterfaces back (it declared the list drift-unknown before). Clean on
# the fresh deploy; an out-of-band description change on the interface is
# drift under NetworkInterfaces; `drift --revert` refuses it before any write
# (create-only: CloudFormation launches a new instance); restoring the
# description out of band makes drift clean again.
echo "==> #8510: PublicInstance NetworkInterfaces drift (out-of-band ENI description)"
ni_drift_paths() {
  local out rc
  out="$(mktemp -t cdkd-ec2-instance-8510.XXXXXX)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${out}"
  rc=$?
  set -e
  if ! jq -e 'type == "array"' "${out}" >/dev/null 2>&1; then
    echo "FAIL: go-to-k/cdkd#8510 -- cdkd drift --json printed no report (rc=${rc}):" >&2
    cat "${out}" >&2
    exit 1
  fi
  # "<logicalId>:<path>" per drifted change, stack-wide, sorted.
  jq -r '[.[].drifted[] | .logicalId as $l | .changes[] | "\($l):\(.path)"] | sort | join(",")' "${out}"
  rm -f "${out}"
}
P8510_ENI=$(aws ec2 describe-instances --instance-ids "${PUBLIC_INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].NetworkInterfaces[?Attachment.DeviceIndex==`0`].NetworkInterfaceId | [0]' \
  --output text 2>&1) || { echo "FAIL: go-to-k/cdkd#8510 -- describe-instances ${PUBLIC_INSTANCE_ID}: $(sanitize_aws_output "${P8510_ENI}")" >&2; exit 1; }
case "${P8510_ENI}" in eni-*) ;; *) echo "FAIL: go-to-k/cdkd#8510 -- no primary interface on ${PUBLIC_INSTANCE_ID}: $(sanitize_aws_output "${P8510_ENI}")" >&2; exit 1 ;; esac
P8510_BEFORE=$(ni_drift_paths)
if echo "${P8510_BEFORE}" | tr ',' '\n' | grep -q '^PublicInstance:NetworkInterfaces'; then
  echo "FAIL: go-to-k/cdkd#8510 -- PublicInstance reports NetworkInterfaces drift on a fresh deploy: ${P8510_BEFORE}" >&2
  exit 1
fi
aws ec2 modify-network-interface-attribute --network-interface-id "${P8510_ENI}" \
  --description Value=cdkd-8510-oob --region "${REGION}" >/dev/null
P8510_AFTER=$(ni_drift_paths)
if ! echo "${P8510_AFTER}" | tr ',' '\n' | grep -qx 'PublicInstance:NetworkInterfaces'; then
  echo "FAIL: go-to-k/cdkd#8510 -- an out-of-band description change on ${P8510_ENI} is not reported as PublicInstance NetworkInterfaces drift (drifted: '${P8510_AFTER}')" >&2
  exit 1
fi
echo "    OK: #8510 the out-of-band ENI description change is NetworkInterfaces drift"
# `drift --revert` has no per-resource filter, so it acts on every drifted
# resource of the stack; only PublicInstance's refusal is asserted. Other drift
# is listed, not failed: in this IPv6 VPC AWS adds a `::/0` egress rule the
# security groups' declared SecurityGroupEgress does not hold (filed by the
# #8510 run, separately from this arm).
P8510_OTHER=$(echo "${P8510_AFTER}" | tr ',' '\n' | grep -v '^PublicInstance:' | paste -sd, - || true)
if [ -n "${P8510_OTHER}" ]; then
  echo "    NOTE: go-to-k/cdkd#8510 -- the stack also drifts on '${P8510_OTHER}'; the revert below acts on it too"
fi
P8510_REVERT_LOG="$(mktemp -t cdkd-ec2-instance-8510-revert.XXXXXX)"
P8510_REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes >"${P8510_REVERT_LOG}" 2>&1 || P8510_REVERT_RC=$?
# The provider's refusal (`NetworkInterfaces can be set only when the
# instance is launched`) goes to the debug log; the revert's line names the
# re-create (`revert-apply.ts`).
if ! grep -qF 'PublicInstance) cannot be updated in place, so reverting it would replace it' "${P8510_REVERT_LOG}"; then
  echo "FAIL: go-to-k/cdkd#8510 -- drift --revert of the interface (rc=${P8510_REVERT_RC}) did not refuse PublicInstance:" >&2
  cat "${P8510_REVERT_LOG}" >&2
  exit 1
fi
rm -f "${P8510_REVERT_LOG}"
P8510_DESC=$(aws ec2 describe-network-interfaces --network-interface-ids "${P8510_ENI}" --region "${REGION}" \
  --query 'NetworkInterfaces[0].Description' --output text 2>&1) || P8510_DESC="?"
if [ "${P8510_DESC}" != "cdkd-8510-oob" ]; then
  echo "FAIL: go-to-k/cdkd#8510 -- the refused revert changed ${P8510_ENI}'s description to '$(sanitize_aws_output "${P8510_DESC}")'" >&2
  exit 1
fi
echo "    OK: #8510 drift --revert refused the create-only NetworkInterfaces change before any write"
aws ec2 modify-network-interface-attribute --network-interface-id "${P8510_ENI}" \
  --description Value=cdkd-8510-ni --region "${REGION}" >/dev/null
P8510_RESTORED=$(ni_drift_paths)
if echo "${P8510_RESTORED}" | tr ',' '\n' | grep -q '^PublicInstance:NetworkInterfaces'; then
  echo "FAIL: go-to-k/cdkd#8510 -- NetworkInterfaces still drifts after the description was restored: ${P8510_RESTORED}" >&2
  exit 1
fi
echo "    OK: #8510 NetworkInterfaces compares clean once the description is restored"

# go-to-k/cdkd#8510: the top-level Ipv6AddressCount / Ipv6Addresses are read
# back from the primary interface. Clean as launched (the template spells the
# fixed address uncompressed, EC2 compressed); an address assigned out of band
# on the count instance is Ipv6AddressCount drift until it is unassigned.
echo "==> #8510: Ipv6AddressCount / Ipv6Addresses drift"
if echo "${P8510_RESTORED}" | tr ',' '\n' | grep -qE '^Ipv6(Count|Address)Instance5630:Ipv6'; then
  echo "FAIL: go-to-k/cdkd#8510 -- the IPv6 instances report IPv6 drift as launched: ${P8510_RESTORED}" >&2
  exit 1
fi
P8510_V6_ENI=$(aws ec2 describe-instances --instance-ids "${IPV6_COUNT_INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].NetworkInterfaces[?Attachment.DeviceIndex==`0`].NetworkInterfaceId | [0]' \
  --output text 2>&1) || { echo "FAIL: go-to-k/cdkd#8510 -- describe-instances ${IPV6_COUNT_INSTANCE_ID}: $(sanitize_aws_output "${P8510_V6_ENI}")" >&2; exit 1; }
case "${P8510_V6_ENI}" in eni-*) ;; *) echo "FAIL: go-to-k/cdkd#8510 -- no primary interface on ${IPV6_COUNT_INSTANCE_ID}: $(sanitize_aws_output "${P8510_V6_ENI}")" >&2; exit 1 ;; esac
P8510_V6_EXTRA=$(aws ec2 assign-ipv6-addresses --network-interface-id "${P8510_V6_ENI}" --ipv6-address-count 1 \
  --region "${REGION}" --query 'AssignedIpv6Addresses[0]' --output text)
P8510_V6_AFTER=$(ni_drift_paths)
aws ec2 unassign-ipv6-addresses --network-interface-id "${P8510_V6_ENI}" --ipv6-addresses "${P8510_V6_EXTRA}" \
  --region "${REGION}" >/dev/null
if ! echo "${P8510_V6_AFTER}" | tr ',' '\n' | grep -qx 'Ipv6CountInstance5630:Ipv6AddressCount'; then
  echo "FAIL: go-to-k/cdkd#8510 -- an IPv6 address assigned out of band on ${P8510_V6_ENI} is not Ipv6AddressCount drift (drifted: '${P8510_V6_AFTER}')" >&2
  exit 1
fi
P8510_V6_RESTORED=$(ni_drift_paths)
if echo "${P8510_V6_RESTORED}" | tr ',' '\n' | grep -q '^Ipv6CountInstance5630:Ipv6'; then
  echo "FAIL: go-to-k/cdkd#8510 -- Ipv6AddressCount still drifts after the extra address was unassigned: ${P8510_V6_RESTORED}" >&2
  exit 1
fi
echo "    OK: #8510 the IPv6 instances compare clean as launched; an out-of-band address is Ipv6AddressCount drift"

# --- Phase 1b: the instance identity read (go-to-k/cdkd#4606) --------------
# A successful deploy deletes a journaled failed-CREATE instance only when
# `EC2Provider.isSameResource` answers 'different'. The fix-forward that
# journals one cannot be driven here (the create marks an instance only when
# its wiring AND its cleanup terminate both fail), so `same-resource-probe.mjs`
# drives the built provider against live instances: the two this stack holds,
# a throwaway launched and terminated below (EC2 keeps describing it as
# `terminated` for about an hour, which no mock proves), and a well-formed id
# that never existed. With the #4606 change reverted, (a), (b) and the
# journaled halves of (c) / (d) answer 'unknown' and (g) prints no 'already
# gone' line; the record halves of (c) / (d), (e) and (f) pass either way.
echo "==> Phase 1b: EC2Provider.isSameResource against live instances (issue #4606)"
# Per run, so the cleanup sweep cannot reach another run's instance.
PROBE_TOKEN="cdkd-integ-4606-$$-$(date +%s)"
PROBE_INSTANCE_ID=$(aws ec2 run-instances \
  --no-cli-auto-prompt \
  --client-token "${PROBE_TOKEN}" \
  --image-id "${REPLAY_IMAGE_ID}" \
  --instance-type "${REPLAY_INSTANCE_TYPE}" \
  ${REPLAY_SUBNET_ID:+--subnet-id "${REPLAY_SUBNET_ID}"} \
  --count 1 \
  --region "${REGION}" \
  --query 'Instances[0].InstanceId' \
  --output text </dev/null)
case "${PROBE_INSTANCE_ID}" in
  i-*) ;;
  *)
    echo "FAIL: issue #4606 -- the throwaway probe instance launch answered '${PROBE_INSTANCE_ID}', not an instance id" >&2
    exit 1
    ;;
esac
aws ec2 terminate-instances --instance-ids "${PROBE_INSTANCE_ID}" --region "${REGION}" >/dev/null
aws ec2 wait instance-terminated --instance-ids "${PROBE_INSTANCE_ID}" --region "${REGION}"
# Premise of case (c): EC2 still describes it, as terminated.
PROBE_STATE=$(aws ec2 describe-instances \
  --instance-ids "${PROBE_INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'Reservations[0].Instances[0].State.Name' \
  --output text)
if [ "${PROBE_STATE}" != "terminated" ]; then
  echo "FAIL: issue #4606 premise not reached -- the throwaway ${PROBE_INSTANCE_ID} describes as '${PROBE_STATE}', expected terminated" >&2
  exit 1
fi
# Premise of case (d): an id that never existed answers NotFound (a Malformed
# answer would make the probe exercise the wrong error). Short form, 8 hex: EC2
# answers a synthetic 17-hex id `InvalidInstanceID.Malformed` (measured in
# us-east-1 on i-0000000000000000f and random 17-hex ids). Random per run; one
# that happens to exist is drawn again.
NEVER_INSTANCE_ID=""
for _attempt in 1 2 3 4 5; do
  CANDIDATE_ID="i-$(openssl rand -hex 4)"
  set +e
  NEVER_OUT=$(aws ec2 describe-instances --instance-ids "${CANDIDATE_ID}" --region "${REGION}" 2>&1)
  NEVER_RC=$?
  set -e
  if [ "${NEVER_RC}" -ne 0 ] && grep -q 'InvalidInstanceID.NotFound' <<<"${NEVER_OUT}"; then
    NEVER_INSTANCE_ID="${CANDIDATE_ID}"
    break
  fi
  if [ "${NEVER_RC}" -ne 0 ]; then
    # Not "exists, draw again": any other error is a broken premise.
    echo "FAIL: issue #4606 premise not reached -- describe-instances ${CANDIDATE_ID} (rc=${NEVER_RC}) did not answer InvalidInstanceID.NotFound: $(sanitize_aws_output "${NEVER_OUT}")" >&2
    exit 1
  fi
done
case "${NEVER_INSTANCE_ID}" in
  i-????????) ;;
  *)
    echo "FAIL: issue #4606 premise not reached -- no never-existed 8-hex instance id found in 5 draws" >&2
    exit 1
    ;;
esac
echo "    never-existed instance id for case (d): ${NEVER_INSTANCE_ID} (InvalidInstanceID.NotFound)"
set +e
PROBE_OUT=$(node same-resource-probe.mjs "${REGION}" "${INSTANCE_ID}" "${PUBLIC_INSTANCE_ID}" \
  "${PROBE_INSTANCE_ID}" "${NEVER_INSTANCE_ID}" 2>&1)
PROBE_RC=$?
set -e
printf '%s\n' "${PROBE_OUT}" | sed 's/^/    /'
# The rc AND the receipt line only a complete run prints: 9 cases.
if [ "${PROBE_RC}" -ne 0 ] || ! grep -qx '\[probe\] ALL 9 PASSED' <<<"${PROBE_OUT}"; then
  echo "FAIL: issue #4606 -- the isSameResource probe exited ${PROBE_RC} without '[probe] ALL 9 PASSED' (output above)" >&2
  exit 1
fi
echo "    OK: isSameResource answers same / different / unknown against live instances (issue #4606)"

# --- Phase 1c: the VPC / subnet / security group identity read (go-to-k/cdkd#4606)
# The same settle, for the network types: a journaled VPC, subnet or security
# group is deleted only when `isSameResource` answers 'different'. The create
# journals one only when its wiring AND its cleanup delete both fail, which
# nothing makes happen on demand, so `network-same-resource-probe.mjs` drives
# the built provider against this stack's resources, a throwaway VPC / subnet
# / group created here out of band (standing in for the earlier attempt's
# orphans), the default VPC, and well-formed ids that never existed. Phase
# `live` ends with the settle's delete (`failedCreateOrphan`) of each
# throwaway; once EC2 answers NotFound for all three, phase `gone` asks again.
# With the #4606 change reverted, phase `live` fails 14 cases: (a), (b), the
# journaled half of (c) and (e) answer 'unknown'; the record half of (c), (d)
# and (f) are controls.
echo "==> Phase 1c: EC2Provider.isSameResource for VPC / Subnet / SecurityGroup (issue #4606)"
STACK_VPC_ID=$(echo "${STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId] | first // ""')
STACK_SUBNET_ID=$(echo "${STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::EC2::Subnet") | .physicalId] | first // ""')
STACK_SG_ID=$(echo "${STATE}" | jq -r --arg name "${DEFAULT_VPC_SG_NAME}" '[.resources[] | select(.resourceType == "AWS::EC2::SecurityGroup") | select(.properties.GroupName != $name) | .physicalId] | first // ""')
OTHER_SG_ID=$(echo "${STATE}" | jq -r --arg name "${DEFAULT_VPC_SG_NAME}" '[.resources[] | select(.resourceType == "AWS::EC2::SecurityGroup") | select(.properties.GroupName == $name) | .physicalId] | first // ""')
case "${STACK_VPC_ID}|${STACK_SUBNET_ID}|${STACK_SG_ID}|${OTHER_SG_ID}" in
  vpc-*\|subnet-*\|sg-*\|sg-*) ;;
  *)
    echo "FAIL: issue #4606 premise not reached -- the stack's VPC / subnet / security groups read from state as '${STACK_VPC_ID}' / '${STACK_SUBNET_ID}' / '${STACK_SG_ID}' / '${OTHER_SG_ID}'" >&2
    exit 1
    ;;
esac

# Per run, so the cleanup sweep cannot reach another run's resources.
NET_PROBE_TAG="ec2-instance-$$-$(date +%s)"
NET_TAGS="{Key=${NET_PROBE_TAG_KEY},Value=${NET_PROBE_TAG}},{Key=Name,Value=cdkd-integ-ec2-instance-4606-probe}"
THROW_VPC_ID=$(aws ec2 create-vpc \
  --cidr-block 10.250.0.0/16 \
  --tag-specifications "ResourceType=vpc,Tags=[${NET_TAGS}]" \
  --region "${REGION}" \
  --query 'Vpc.VpcId' \
  --output text)
# The id shape first, as for the subnet and group below: a wait on a
# non-id would fail under `set -e` before the clearer FAIL line.
case "${THROW_VPC_ID}" in
  vpc-*) ;;
  *)
    echo "FAIL: issue #4606 -- the throwaway create-vpc answered '${THROW_VPC_ID}'" >&2
    exit 1
    ;;
esac
# The subnet and group are created in it, so it must be available first.
aws ec2 wait vpc-available --vpc-ids "${THROW_VPC_ID}" --region "${REGION}"
THROW_SUBNET_ID=$(aws ec2 create-subnet \
  --vpc-id "${THROW_VPC_ID}" \
  --cidr-block 10.250.0.0/24 \
  --tag-specifications "ResourceType=subnet,Tags=[${NET_TAGS}]" \
  --region "${REGION}" \
  --query 'Subnet.SubnetId' \
  --output text)
THROW_SG_ID=$(aws ec2 create-security-group \
  --group-name "cdkd-integ-4606-${NET_PROBE_TAG}" \
  --description "cdkd ec2-instance integ (issue #4606) throwaway" \
  --vpc-id "${THROW_VPC_ID}" \
  --tag-specifications "ResourceType=security-group,Tags=[${NET_TAGS}]" \
  --region "${REGION}" \
  --query 'GroupId' \
  --output text)
case "${THROW_VPC_ID}|${THROW_SUBNET_ID}|${THROW_SG_ID}" in
  vpc-*\|subnet-*\|sg-*) ;;
  *)
    echo "FAIL: issue #4606 -- the throwaway creates answered '${THROW_VPC_ID}' / '${THROW_SUBNET_ID}' / '${THROW_SG_ID}'" >&2
    exit 1
    ;;
esac
# The probe reads each throwaway as a record in case (b): wait until EC2
# lists them, or a Describe* lag right after the create reads as gone.
aws ec2 wait subnet-available --subnet-ids "${THROW_SUBNET_ID}" --region "${REGION}"
aws ec2 wait security-group-exists --group-ids "${THROW_SG_ID}" --region "${REGION}"
echo "    throwaway VPC ${THROW_VPC_ID}, subnet ${THROW_SUBNET_ID}, security group ${THROW_SG_ID}"

# Premise of case (c): a well-formed id that never existed answers NotFound;
# a Malformed answer would make the probe exercise the wrong error. EC2
# answers a synthetic 17-hex INSTANCE id Malformed and an 8-hex one NotFound
# (Phase 1b). For these types the 8-hex form is tried first and is the form
# that answered NotFound for all three on real EC2; the 17-hex form is only a
# fallback should EC2 ever answer the short form Malformed. Random per run;
# one that happens to exist, or a throttled answer, is drawn again. Prints
# the id on stdout, the measurement on stderr.
draw_never_id() { # usage: draw_never_id <prefix> <describe-subcommand> <ids-flag> <notfound-code>
  local prefix="$1" list="$2" flag="$3" code="$4" len attempt candidate out rc
  for len in 8 17; do
    for attempt in 1 2 3 4 5; do
      candidate="${prefix}-$(openssl rand -hex 9 | cut -c1-"${len}")"
      set +e
      out=$(aws ec2 "${list}" "${flag}" "${candidate}" --region "${REGION}" 2>&1)
      rc=$?
      set -e
      if [ "${rc}" -eq 0 ]; then
        continue
      fi
      if grep -qF "${code}" <<<"${out}"; then
        echo "    never-existed ${prefix} id: ${candidate} (${len} hex, ${code})" >&2
        printf '%s' "${candidate}"
        return 0
      fi
      if grep -q '\.Malformed' <<<"${out}"; then
        echo "    NOTE: EC2 answers a ${len}-hex ${prefix} id Malformed: $(sanitize_aws_output "${out}")" >&2
        break
      fi
      # Throttling is not an answer: wait and draw again (counts as an attempt).
      if grep -qE 'RequestLimitExceeded|Throttling' <<<"${out}"; then
        sleep 5
        continue
      fi
      # Not "exists, draw again" and not Malformed: a broken premise.
      echo "FAIL: issue #4606 premise not reached -- ${list} ${candidate} (rc=${rc}) did not answer ${code}: $(sanitize_aws_output "${out}")" >&2
      return 1
    done
  done
  echo "FAIL: issue #4606 premise not reached -- no 8- or 17-hex ${prefix} id answered ${code} (Malformed, or existed or was throttled in every draw)" >&2
  return 1
}
NEVER_VPC_ID=$(draw_never_id vpc describe-vpcs --vpc-ids InvalidVpcID.NotFound)
NEVER_SUBNET_ID=$(draw_never_id subnet describe-subnets --subnet-ids InvalidSubnetID.NotFound)
NEVER_SG_ID=$(draw_never_id sg describe-security-groups --group-ids InvalidGroup.NotFound)
case "${NEVER_VPC_ID}|${NEVER_SUBNET_ID}|${NEVER_SG_ID}" in
  vpc-*\|subnet-*\|sg-*) ;;
  *)
    echo "FAIL: issue #4606 premise not reached -- the never-existed ids drew '${NEVER_VPC_ID}' / '${NEVER_SUBNET_ID}' / '${NEVER_SG_ID}'" >&2
    exit 1
    ;;
esac

NET_IDS_FILE=$(mktemp)
jq -n \
  --arg sv "${STACK_VPC_ID}" --arg ss "${STACK_SUBNET_ID}" --arg sg "${STACK_SG_ID}" \
  --arg tv "${THROW_VPC_ID}" --arg ts "${THROW_SUBNET_ID}" --arg tg "${THROW_SG_ID}" \
  --arg nv "${NEVER_VPC_ID}" --arg ns "${NEVER_SUBNET_ID}" --arg ng "${NEVER_SG_ID}" \
  --arg ov "${DEFAULT_VPC_ID}" --arg og "${OTHER_SG_ID}" \
  '{stack: {vpc: $sv, subnet: $ss, sg: $sg},
    throwaway: {vpc: $tv, subnet: $ts, sg: $tg},
    never: {vpc: $nv, subnet: $ns, sg: $ng},
    otherVpc: $ov, otherSg: $og}' > "${NET_IDS_FILE}"

# usage: run_net_probe <phase> <case count>; the rc AND the receipt line only
# a complete run of that phase prints.
run_net_probe() {
  local out rc
  set +e
  out=$(node network-same-resource-probe.mjs "${REGION}" "$1" "${NET_IDS_FILE}" 2>&1)
  rc=$?
  set -e
  printf '%s\n' "${out}" | sed 's/^/    /'
  if [ "${rc}" -ne 0 ] || ! grep -qx "\[probe\] ALL $2 PASSED" <<<"${out}"; then
    echo "FAIL: issue #4606 -- the network probe's '$1' phase exited ${rc} without '[probe] ALL $2 PASSED' (output above)" >&2
    exit 1
  fi
}
run_net_probe live 23

# Premise of phase `gone`: EC2 no longer lists any throwaway.
assert_net_gone() { # usage: assert_net_gone <describe-subcommand> <ids-flag> <id> <notfound-code>
  local attempt out rc
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
    set +e
    out=$(aws ec2 "$1" "$2" "$3" --region "${REGION}" 2>&1)
    rc=$?
    set -e
    if [ "${rc}" -ne 0 ] && grep -qF "$4" <<<"${out}"; then
      return 0
    fi
    # Throttling is not an answer: wait and ask again.
    if [ "${rc}" -ne 0 ] && ! grep -qE 'RequestLimitExceeded|Throttling' <<<"${out}"; then
      echo "FAIL: issue #4606 premise not reached -- $1 $3 (rc=${rc}) did not answer $4: $(sanitize_aws_output "${out}")" >&2
      exit 1
    fi
    sleep 5
  done
  echo "FAIL: issue #4606 -- $3 did not answer $4 within 60s of the probe's settle delete (last answer: $(sanitize_aws_output "${out}"))" >&2
  exit 1
}
assert_net_gone describe-security-groups --group-ids "${THROW_SG_ID}" InvalidGroup.NotFound
assert_net_gone describe-subnets --subnet-ids "${THROW_SUBNET_ID}" InvalidSubnetID.NotFound
assert_net_gone describe-vpcs --vpc-ids "${THROW_VPC_ID}" InvalidVpcID.NotFound
run_net_probe gone 9
rm -f "${NET_IDS_FILE}"
echo "    OK: isSameResource and the settle's delete for VPC / Subnet / SecurityGroup against live resources (issue #4606)"

# --- Phases 1d-1g: REMOVAL of the in-place security props (issue #1160) ----
# CloudFormation A/B (go-to-k/cdkd#1160 issuecomment-6281778130): a removed
# Monitoring is turned OFF; a removed MetadataOptions / CreditSpecification is
# KEPT; a removed DisableApiTermination FAILS the whole update (from true or
# false), while an explicit true <-> false change is applied. cdkd resets a
# removed DisableApiTermination to false instead (go-to-k/cdkd#8006, Phase 1e).
#
# Reads poll: `describe-instance-attribute disableApiTermination` returns a
# change only 1.5 to 2 minutes later, so every changed read waits up to 3 min.

# Run one removal-phase deploy, its output captured into the named variable
# and echoed. `$1` = variable name, `$2` = expected outcome (ok|fail), rest =
# env assignments for the deploy.
removal_deploy() {
  local var="$1" want="$2"; shift 2
  local dir log rc
  # A private directory, so nothing can pre-place the log path.
  dir="$(mktemp -d -t cdkd-ec2-instance-1160.XXXXXX)"
  log="${dir}/deploy.log"
  set +e
  env "$@" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes >"${log}" 2>&1
  rc=$?
  set -e
  REMOVAL_RC="${rc}"
  printf -v "${var}" '%s' "$(cat "${log}")"
  rm -rf "${dir}"
  printf '%s\n' "${!var}"
  if [ "${want}" = ok ] && [ "${rc}" -ne 0 ]; then
    echo "FAIL: issue #1160 -- the deploy with $* failed (rc=${rc}, log above)" >&2
    exit 1
  fi
  if [ "${want}" = fail ] && [ "${rc}" -eq 0 ]; then
    echo "FAIL: issue #1160 -- the deploy with $* succeeded; it must be refused" >&2
    exit 1
  fi
}

# Poll a command until its output equals one of the wanted values (12 x 15s).
# `$1` = description, `$2` = space-separated wanted values, rest = command.
POLLED=""
poll_until() {
  local what="$1" want="$2"; shift 2
  local _ w
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    # A transient read failure (throttling) keeps polling instead of ending
    # the run under `set -e` with no FAIL line.
    POLLED=$("$@" 2>/dev/null) || POLLED="<read error>"
    for w in ${want}; do [ "${POLLED}" = "${w}" ] && return 0; done
    sleep 15
  done
  echo "FAIL: issue #1160 -- ${what} is '${POLLED}' after 3 minutes; expected one of: ${want}" >&2
  exit 1
}
read_dat() {
  aws ec2 describe-instance-attribute --instance-id "${INSTANCE_ID}" --attribute disableApiTermination \
    --region "${REGION}" --query 'DisableApiTermination.Value' --output text
}
read_monitoring() {
  aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
    --query 'Reservations[0].Instances[0].Monitoring.State' --output text
}
recorded_props() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
    | jq -r --arg id "${INSTANCE_ID}" '[.resources | to_entries[] | select(.value.physicalId == $id) | .value.properties | keys[] | select(. == "DisableApiTermination" or . == "MetadataOptions" or . == "Monitoring" or . == "CreditSpecification")] | join(",")'
}

# Phase 1d: MetadataOptions / Monitoring / CreditSpecification removed,
# DisableApiTermination still declared true. Before #1160 the update sent
# nothing for Monitoring, so it stayed `enabled`.
echo "==> Phase 1d: removal (drop MetadataOptions / Monitoring / CreditSpecification; issue #1160)"
removal_deploy P1D_OUTPUT ok CDKD_TEST_REMOVAL=true
RM_INSTANCE_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -r '.outputs.InstanceId // ""')
if [ "${RM_INSTANCE_ID}" != "${INSTANCE_ID}" ]; then
  echo "FAIL: issue #1160 -- the removal replaced the instance ('${INSTANCE_ID}' -> '${RM_INSTANCE_ID}'); these properties update in place" >&2
  exit 1
fi
# The template no longer declares them, so state must not either (an injected
# reset value recorded in state would read as removed again on every deploy).
RM_RECORDED=$(recorded_props)
if [ "${RM_RECORDED}" != "DisableApiTermination" ]; then
  echo "FAIL: issue #1160 -- state records '${RM_RECORDED}' for ${INSTANCE_ID}; expected only DisableApiTermination" >&2
  exit 1
fi
poll_until "Monitoring.State after a removed Monitoring (CloudFormation turns it off)" "disabled disabling" read_monitoring
echo "    OK: removed Monitoring reset: Monitoring.State == ${POLLED} (issue #1160)"
# Kept, as CloudFormation keeps them (controls: a reset of either is the bug).
# Both values are NON-default (AL2023 hop limit 2, t3 credits `unlimited`), so
# a reset fails these. HttpTokens `required` is the AL2023 default and proves
# nothing here. They are read after the Monitoring poll above, which already
# waited for the update to show.
RM_HOP_LIMIT=$(aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].MetadataOptions.HttpPutResponseHopLimit' --output text)
if [ "${RM_HOP_LIMIT}" != "3" ]; then
  echo "FAIL: issue #1160 -- a removed MetadataOptions changed HttpPutResponseHopLimit to '${RM_HOP_LIMIT}'; CloudFormation keeps it (3)" >&2
  exit 1
fi
RM_CPU_CREDITS=$(aws ec2 describe-instance-credit-specifications --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
  --query 'InstanceCreditSpecifications[0].CpuCredits' --output text)
if [ "${RM_CPU_CREDITS}" != "standard" ]; then
  echo "FAIL: issue #1160 -- a removed CreditSpecification changed CpuCredits to '${RM_CPU_CREDITS}'; CloudFormation keeps it (standard)" >&2
  exit 1
fi
echo "    OK: removed MetadataOptions / CreditSpecification kept (hop limit 3 / standard) (issue #1160)"

# Phase 1e (go-to-k/cdkd#8006): DisableApiTermination,
# InstanceInitiatedShutdownBehavior and PrivateDnsNameOptions'
# EnableResourceNameDnsARecord removed, plus a marker tag in the SAME update.
# CloudFormation fails this update ("No attributes specified"); cdkd resets
# each to EC2's default on the running instance (false / stop / false), and
# the tag lands. Before #8006 the deploy was refused before any call.
read_shutdown() {
  aws ec2 describe-instance-attribute --instance-id "${INSTANCE_ID}" --attribute instanceInitiatedShutdownBehavior \
    --region "${REGION}" --query 'InstanceInitiatedShutdownBehavior.Value' --output text
}
read_dns_a() {
  aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
    --query 'Reservations[0].Instances[0].PrivateDnsNameOptions.EnableResourceNameDnsARecord' --output text
}
echo "==> Phase 1e: removing DisableApiTermination / shutdown behavior / DNS A flag resets them (go-to-k/cdkd#8006)"
P1E_PRE_SHUTDOWN=$(read_shutdown)
P1E_PRE_DNS_A=$(read_dns_a)
if [ "${P1E_PRE_SHUTDOWN}" != "terminate" ] || [ "${P1E_PRE_DNS_A}" != "True" ]; then
  echo "FAIL: go-to-k/cdkd#8006 -- premise: shutdown behavior '${P1E_PRE_SHUTDOWN}' (want terminate), A-record flag '${P1E_PRE_DNS_A}' (want True) before the removal" >&2
  exit 1
fi
removal_deploy P1E_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_DAT=remove
P1E_INSTANCE_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -r '.outputs.InstanceId // ""')
if [ "${P1E_INSTANCE_ID}" != "${INSTANCE_ID}" ]; then
  echo "FAIL: go-to-k/cdkd#8006 -- the removal replaced the instance ('${INSTANCE_ID}' -> '${P1E_INSTANCE_ID}'); these reset in place" >&2
  exit 1
fi
poll_until "termination protection after a removed DisableApiTermination" "False" read_dat
poll_until "shutdown behavior after a removed InstanceInitiatedShutdownBehavior" "stop" read_shutdown
poll_until "A-record flag after a removed EnableResourceNameDnsARecord" "False" read_dns_a
P1E_TAG=$(aws ec2 describe-tags --region "${REGION}" \
  --filters "Name=resource-id,Values=${INSTANCE_ID}" "Name=key,Values=Cdkd8006Reset" \
  --query 'length(Tags)' --output text)
if [ "${P1E_TAG}" != "1" ]; then
  echo "FAIL: go-to-k/cdkd#8006 -- the marker tag of the same update did not land (Cdkd8006Reset count ${P1E_TAG})" >&2
  exit 1
fi
# The template no longer declares them, so state must not either (an injected
# reset value recorded in state would read as removed again on every deploy).
if [ -n "$(recorded_props)" ]; then
  echo "FAIL: go-to-k/cdkd#8006 -- state still records '$(recorded_props)' after the removal" >&2
  exit 1
fi
P1E_RECORDED_SHUTDOWN=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
  | jq -r --arg id "${INSTANCE_ID}" '[.resources | to_entries[] | select(.value.physicalId == $id) | .value.properties.InstanceInitiatedShutdownBehavior // empty] | join(",")')
if [ -n "${P1E_RECORDED_SHUTDOWN}" ]; then
  echo "FAIL: go-to-k/cdkd#8006 -- state records InstanceInitiatedShutdownBehavior '${P1E_RECORDED_SHUTDOWN}' the template no longer declares" >&2
  exit 1
fi
# The same template again: nothing recorded the injected defaults, so the
# diff must be empty (a recorded reset would read as removed again).
removal_deploy P1E_AGAIN_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_DAT=remove
if ! grep -qF "No changes detected" <<<"${P1E_AGAIN_OUTPUT}"; then
  echo "FAIL: go-to-k/cdkd#8006 -- redeploying the Phase 1e template was not a no-op (output above)" >&2
  exit 1
fi
echo "    OK: reset in place: protection False, shutdown stop, A-record flag False, tag landed, state declares none, redeploy is a no-op (go-to-k/cdkd#8006)"

# Phase 1f: declare it false explicitly (already false after 1e, so a no-op
# for it), with the shutdown behavior and the A-record flag declared again.
echo "==> Phase 1f: DisableApiTermination declared false (issue #1160)"
removal_deploy P1F_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_DAT=false
poll_until "termination protection after DisableApiTermination: false" "False" read_dat
echo "    OK: explicit DisableApiTermination false applied (issue #1160)"

# Phase 1g: declare it true again, so Phase 2's destroy still exercises the
# --remove-protection flip of a protected instance (the #609 destroy arm).
echo "==> Phase 1g: DisableApiTermination declared true again (issue #1160)"
removal_deploy P1G_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_IP_READER=true
poll_until "termination protection after DisableApiTermination: true" "True" read_dat
echo "    OK: explicit DisableApiTermination true applied; the destroy below meets a protected instance"
# Issue #5630 (third slice): the PrivateDnsName reader exists from this deploy
# on, holding the resource-name form, so Phase 1h's check below proves it was
# PROMOTED rather than created with the new name.
P1G_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1) || {
  echo "FAIL: issue #5630 -- could not read the state after the Phase 1g deploy: $(sanitize_aws_output "${P1G_STATE}")" >&2
  exit 1
}
P1G_DNS_READER=$(echo "${P1G_STATE}" | jq -r '.outputs.DnsReaderParamName // ""')
if [ -z "${P1G_DNS_READER}" ]; then
  echo "FAIL: issue #5630 -- .outputs.DnsReaderParamName is missing after Phase 1g" >&2
  exit 1
fi
P1G_DNS_READER_VALUE=$(aws ssm get-parameter --name "${P1G_DNS_READER}" --region "${REGION}" \
  --query 'Parameter.Value' --output text 2>&1) || {
  echo "FAIL: issue #5630 -- get-parameter ${P1G_DNS_READER} failed: $(sanitize_aws_output "${P1G_DNS_READER_VALUE}")" >&2
  exit 1
}
if [ "${P1G_DNS_READER_VALUE}" != "${P1_DNS_NAME}" ]; then
  echo "FAIL: issue #5630 -- SSM parameter ${P1G_DNS_READER} (Fn::GetAtt Instance.PrivateDnsName) is '${P1G_DNS_READER_VALUE}' after Phase 1g, expected the resource-name form '${P1_DNS_NAME}'" >&2
  exit 1
fi
echo "    OK: #5630 the PrivateDnsName reader holds ${P1G_DNS_READER_VALUE} before the hostname change"

# --- Phases 1g1-1g3: a removed BlockDeviceMappings DeleteOnTermination (go-to-k/cdkd#7905)
# CloudFormation A/B (#7683 batch 8): a volume declared DeleteOnTermination
# false, then the member removed with its Ebs kept, FAILS the update and stays
# false. cdkd used to send true, arming the volume for deletion. The same
# Phase 1g environment rides along, so only PublicInstance's /dev/sdf changes.
read_sdf_dot() {
  aws ec2 describe-instances --instance-ids "${PUBLIC_INSTANCE_ID}" --region "${REGION}" \
    --query "Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName=='/dev/sdf'].Ebs.DeleteOnTermination | [0]" \
    --output text
}
echo "==> Phase 1g1: /dev/sdf DeleteOnTermination true -> false, in place (issue #7905)"
removal_deploy P1G1_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_IP_READER=true CDKD_TEST_DOT_7905=false
P1G1_PUBLIC_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -r '.outputs.PublicInstanceId // ""')
if [ "${P1G1_PUBLIC_ID}" != "${PUBLIC_INSTANCE_ID}" ]; then
  echo "FAIL: issue #7905 -- the DeleteOnTermination-only change replaced PublicInstance ('${PUBLIC_INSTANCE_ID}' -> '${P1G1_PUBLIC_ID}'); it is in place" >&2
  exit 1
fi
poll_until "/dev/sdf DeleteOnTermination after declaring false" "False" read_sdf_dot
echo "    OK: /dev/sdf DeleteOnTermination is False on the same instance (issue #7905)"

echo "==> Phase 1g2: removing /dev/sdf DeleteOnTermination is refused (issue #7905)"
removal_deploy P1G2_OUTPUT any CDKD_TEST_REMOVAL=true CDKD_TEST_IP_READER=true CDKD_TEST_DOT_7905=remove
if ! grep -qF "BlockDeviceMappings Ebs.DeleteOnTermination of /dev/sdf was removed from the template, and CloudFormation fails that update" <<<"${P1G2_OUTPUT}"; then
  echo "FAIL: issue #7905 -- the deploy removing /dev/sdf DeleteOnTermination was not refused (log above); CloudFormation fails that update" >&2
  exit 1
fi
if [ "${REMOVAL_RC}" -eq 0 ]; then
  echo "FAIL: issue #7905 -- the deploy removing /dev/sdf DeleteOnTermination printed the refusal but exited 0" >&2
  exit 1
fi
P1G2_TAG=$(aws ec2 describe-tags --region "${REGION}" \
  --filters "Name=resource-id,Values=${PUBLIC_INSTANCE_ID}" "Name=key,Values=Cdkd7905Refused" \
  --query 'length(Tags)' --output text)
if [ "${P1G2_TAG}" != "0" ]; then
  echo "FAIL: issue #7905 -- the refused update still applied its tag change (Cdkd7905Refused count ${P1G2_TAG}); the refusal must come before any call" >&2
  exit 1
fi
P1G2_DOT=$(read_sdf_dot)
if [ "${P1G2_DOT}" != "False" ]; then
  echo "FAIL: issue #7905 -- /dev/sdf DeleteOnTermination is '${P1G2_DOT}' after the refused removal; it must stay False" >&2
  exit 1
fi
echo "    OK: removal refused before any call: no tag, /dev/sdf DeleteOnTermination still False (issue #7905)"

echo "==> Phase 1g3: /dev/sdf DeleteOnTermination declared true again (issue #7905)"
removal_deploy P1G3_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_IP_READER=true
poll_until "/dev/sdf DeleteOnTermination after declaring true again" "True" read_sdf_dot
echo "    OK: /dev/sdf DeleteOnTermination is True again; the destroy deletes the volume (issue #7905)"

# Phase 1h (issue #5446): InstanceType t3.micro -> t3.small, SecurityGroupIds
# moved to the stack's second group, and UserData added, in ONE deploy.
# CloudFormation applies all three to the SAME instance (measured: a stop and
# a start for the type and the user data, the groups with no interruption).
# Before #5446 the deploy reported success and AWS kept t3.micro, the first
# group and no user data. Termination protection (Phase 1g) does not block a
# stop, and the destroy below still meets a protected instance.
echo "==> Phase 1h: in-place InstanceType / SecurityGroupIds / UserData update (issue #5446)"
UPDATE_SG_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -r '.outputs.UpdateSgId // ""') \
  || UPDATE_SG_ID="<state read error>"
case "${UPDATE_SG_ID}" in
  sg-*) ;;
  *) echo "FAIL: issue #5446 -- .outputs.UpdateSgId is '${UPDATE_SG_ID}', expected a security group id" >&2; exit 1 ;;
esac
P1H_IP_BEFORE=$(aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' --output text 2>&1) \
  || P1H_IP_BEFORE="<read error>"
removal_deploy P1H_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE_5446=true CDKD_TEST_IP_READER=true
P1H_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1) || {
  echo "FAIL: issue #5446 -- could not read the state after the Phase 1h deploy: $(sanitize_aws_output "${P1H_STATE}")" >&2
  exit 1
}
P1H_INSTANCE_ID=$(echo "${P1H_STATE}" | jq -r '.outputs.InstanceId // ""')
if [ "${P1H_INSTANCE_ID}" != "${INSTANCE_ID}" ]; then
  echo "FAIL: issue #5446 -- .outputs.InstanceId is '${P1H_INSTANCE_ID}' after the update, expected the same instance ${INSTANCE_ID}; CloudFormation updates these in place" >&2
  exit 1
fi
P1H_INSTANCE=$(aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0]' --output json 2>&1) || {
  echo "FAIL: issue #5446 -- describe-instances ${INSTANCE_ID} failed after the Phase 1h deploy: $(sanitize_aws_output "${P1H_INSTANCE}")" >&2
  exit 1
}
P1H_TYPE=$(echo "${P1H_INSTANCE}" | jq -r '.InstanceType // "<absent>"')
P1H_STATE_NAME=$(echo "${P1H_INSTANCE}" | jq -r '.State.Name // "<absent>"')
P1H_GROUPS=$(echo "${P1H_INSTANCE}" | jq -r '[.SecurityGroups[]?.GroupId] | sort | join(",")')
if [ "${P1H_TYPE}" != "t3.small" ]; then
  echo "FAIL: issue #5446 -- instance ${INSTANCE_ID} is '${P1H_TYPE}' after the update, expected t3.small; the InstanceType change was not applied" >&2
  exit 1
fi
if [ "${P1H_GROUPS}" != "${UPDATE_SG_ID}" ]; then
  echo "FAIL: issue #5446 -- instance ${INSTANCE_ID} is in '${P1H_GROUPS}' after the update, expected only ${UPDATE_SG_ID}; the SecurityGroupIds change was not applied" >&2
  exit 1
fi
if [ "${P1H_STATE_NAME}" != "running" ]; then
  echo "FAIL: issue #5446 -- instance ${INSTANCE_ID} is '${P1H_STATE_NAME}' after the update, expected running; the stop for the change was not followed by a start" >&2
  exit 1
fi
P1H_USERDATA=$(aws ec2 describe-instance-attribute --instance-id "${INSTANCE_ID}" --attribute userData \
  --region "${REGION}" --query 'UserData.Value' --output text 2>&1) \
  || P1H_USERDATA="<describe-failed: $(sanitize_aws_output "${P1H_USERDATA}")>"
# The template value is Fn::Base64 of this script; EC2 reports the stored user
# data base64-encoded, so the two must be byte-equal (a double encoding would
# store the base64 text itself).
P1H_WANT_USERDATA=$(printf '#!/bin/bash\necho cdkd-5446\n' | base64 | tr -d '\n')
if [ "${P1H_USERDATA}" != "${P1H_WANT_USERDATA}" ]; then
  echo "FAIL: issue #5446 -- instance ${INSTANCE_ID} user data is '${P1H_USERDATA}', expected '${P1H_WANT_USERDATA}'; the UserData change was not applied, or was encoded twice" >&2
  exit 1
fi
echo "    OK: #5446 same instance ${INSTANCE_ID} is t3.small, in ${UPDATE_SG_ID} only, running, with the template's user data"
# go-to-k/cdkd#6754: the drift readback now returns a declared UserData, so
# the capture right after this update records it in the drift baseline, equal
# to the base64 text the template declares and EC2 stores. Before #6754 the
# baseline had no UserData at all; a spelling that differed would be drift on
# every later run.
P1H_OBSERVED_USERDATA=$(echo "${P1H_STATE}" | jq -r --arg pid "${INSTANCE_ID}" \
  '[.resources[] | select(.resourceType == "AWS::EC2::Instance" and .physicalId == $pid) | .observedProperties.UserData // "<absent>"] | first // "<no record>"')
if [ "${P1H_OBSERVED_USERDATA}" != "${P1H_WANT_USERDATA}" ]; then
  echo "FAIL: go-to-k/cdkd#6754 -- instance ${INSTANCE_ID}'s drift baseline UserData is '${P1H_OBSERVED_USERDATA}', expected '${P1H_WANT_USERDATA}' (the template's and EC2's value)" >&2
  exit 1
fi
echo "    OK: #6754 the drift baseline reads the instance's UserData back as declared"
# Issue #5630: the same deploy changes InstanceInitiatedShutdownBehavior
# terminate -> stop; the instance id check above proves it was in place.
P1H_SHUTDOWN=$(aws ec2 describe-instance-attribute --instance-id "${INSTANCE_ID}" \
  --attribute instanceInitiatedShutdownBehavior --region "${REGION}" \
  --query 'InstanceInitiatedShutdownBehavior.Value' --output text 2>&1) \
  || P1H_SHUTDOWN="<describe-failed: $(sanitize_aws_output "${P1H_SHUTDOWN}")>"
if [ "${P1H_SHUTDOWN}" != "stop" ]; then
  echo "FAIL: issue #5630 -- InstanceInitiatedShutdownBehavior of ${INSTANCE_ID} is '${P1H_SHUTDOWN}' after the Phase 1h update, expected stop" >&2
  exit 1
fi
echo "    OK: #5630 InstanceInitiatedShutdownBehavior changed terminate -> stop in place on ${INSTANCE_ID}"
# go-to-k/cdkd#7023: the same deploy turns EbsOptimized true -> false. Before
# the fix cdkd replaced the instance for it (the instance id check above fails
# then); CloudFormation stops and starts the same instance.
P1H_EBS=$(echo "${P1H_INSTANCE}" | jq -r 'if has("EbsOptimized") then (.EbsOptimized | tostring) else "<absent>" end')
if [ "${P1H_EBS}" != "false" ]; then
  echo "FAIL: issue #7023 -- EbsOptimized of ${INSTANCE_ID} is '${P1H_EBS}' after the Phase 1h update, expected false" >&2
  exit 1
fi
echo "    OK: #7023 EbsOptimized changed true -> false in place on ${INSTANCE_ID}"
# Issue #5630 (second slice): Phase 1h's template no longer declares
# SourceDestCheck; CloudFormation sets a removed one back to true in place
# (measured, us-east-1), and the instance id check above proves it was in place.
P1H_SDC=$(echo "${P1H_INSTANCE}" | jq -r 'if has("SourceDestCheck") then .SourceDestCheck | tostring else "null" end')
if [ "${P1H_SDC}" != "true" ]; then
  echo "FAIL: issue #5630 -- SourceDestCheck of ${INSTANCE_ID} is '${P1H_SDC}' after Phase 1h removed it, expected true (CloudFormation resets a removed one)" >&2
  exit 1
fi
echo "    OK: #5630 a removed SourceDestCheck went back to true in place on ${INSTANCE_ID}"
# Issue #5630 (third slice): the same deploy changes PrivateDnsNameOptions
# resource-name/true -> ip-name/false. CloudFormation keeps the instance (the
# id check above), turning the A record off in place and changing the hostname
# type with a stop and a start; EC2 refuses a HostnameType on a running
# instance, so one sent outside the stopped window fails this deploy.
P1H_DNS=$(echo "${P1H_INSTANCE}" | jq -r '"\(.PrivateDnsNameOptions.HostnameType // "null")/\(.PrivateDnsNameOptions.EnableResourceNameDnsARecord | if . == null then "null" else tostring end)"')
if [ "${P1H_DNS}" != "ip-name/false" ]; then
  echo "FAIL: issue #5630 -- PrivateDnsNameOptions HostnameType/EnableResourceNameDnsARecord of ${INSTANCE_ID} is '${P1H_DNS}' after Phase 1h, expected ip-name/false" >&2
  exit 1
fi
P1H_DNS_NAME=$(echo "${P1H_INSTANCE}" | jq -r '.PrivateDnsName // ""')
case "${P1H_DNS_NAME}" in
  ip-*) ;;
  *) echo "FAIL: issue #5630 -- PrivateDnsName of ${INSTANCE_ID} is '${P1H_DNS_NAME}' after Phase 1h, expected the ip-name form ip-<address>.<domain>" >&2; exit 1 ;;
esac
echo "    OK: #5630 PrivateDnsNameOptions changed to ip-name/false in place on ${INSTANCE_ID} (${P1H_DNS_NAME})"
# Issue #5630 (fourth slice): Phase 1h swapped LtInstance5630's Volumes entry
# (volume A at /dev/sdf -> volume B at /dev/sdg). CloudFormation detaches A
# and attaches B on the SAME instance (measured); before the wiring the entry
# list was the Cloud Control route's, and an SDK-route drop would leave A
# attached and B available.
P1H_LT_INSTANCE_ID=$(echo "${P1H_STATE}" | jq -r '.outputs.LtInstanceId // ""')
if [ "${P1H_LT_INSTANCE_ID}" != "${P1_LT_INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- .outputs.LtInstanceId is '${P1H_LT_INSTANCE_ID}' after Phase 1h, expected the same instance ${P1_LT_INSTANCE_ID}; a Volumes change is in place" >&2
  exit 1
fi
P1H_VOL_A=$(lt_volume_attachment "${LT_VOLUME_A_ID}") || P1H_VOL_A="<describe-failed>"
P1H_VOL_B=$(lt_volume_attachment "${LT_VOLUME_B_ID}") || P1H_VOL_B="<describe-failed>"
if [ "${P1H_VOL_A}" != "available|None|None|None" ] || [ "${P1H_VOL_B}" != "in-use|${LT_INSTANCE_ID}|/dev/sdg|attached" ]; then
  echo "FAIL: issue #5630 -- after Phase 1h volume A ${LT_VOLUME_A_ID} reads '${P1H_VOL_A}' (expected available|None|None|None) and volume B ${LT_VOLUME_B_ID} '${P1H_VOL_B}' (expected in-use|${LT_INSTANCE_ID}|/dev/sdg|attached)" >&2
  exit 1
fi
P1H_LT_ROUTE=$(echo "${P1H_STATE}" | jq -r '.resources.LtInstance5630.provisionedBy // "sdk"')
if [ "${P1H_LT_ROUTE}" != "sdk" ]; then
  echo "FAIL: issue #5630 -- LtInstance5630 is provisionedBy '${P1H_LT_ROUTE}' after Phase 1h, expected sdk" >&2
  exit 1
fi
echo "    OK: #5630 Volumes swap on ${LT_INSTANCE_ID}: ${LT_VOLUME_A_ID} detached, ${LT_VOLUME_B_ID} attached at /dev/sdg, same instance, SDK route"
# The stop/start gives the instance (no Elastic IP) a new public address. The
# update records it, so the `PublicIp` Output (Fn::GetAtt Instance.PublicIp)
# must read the NEW live address, not the one the instance had before.
P1H_IP_AFTER=$(echo "${P1H_INSTANCE}" | jq -r '.PublicIpAddress // ""')
P1H_IP_OUTPUT=$(echo "${P1H_STATE}" | jq -r '.outputs.PublicIp // ""')
if [ -z "${P1H_IP_AFTER}" ] || [ "${P1H_IP_OUTPUT}" != "${P1H_IP_AFTER}" ]; then
  echo "FAIL: issue #5446 -- .outputs.PublicIp is '${P1H_IP_OUTPUT}' after the stop/start, expected the live address '${P1H_IP_AFTER}' (before: ${P1H_IP_BEFORE}); the update did not record the new public address" >&2
  exit 1
fi
if [ "${P1H_IP_AFTER}" = "${P1H_IP_BEFORE}" ]; then
  echo "    NOTE: #5446 the public address did not change across the stop/start (${P1H_IP_AFTER}); the Output check above holds but does not discriminate this run"
else
  echo "    OK: #5446 .outputs.PublicIp moved with the stop/start (${P1H_IP_BEFORE} -> ${P1H_IP_AFTER})"
fi
# A RESOURCE reader too (Phase 1g created it): the SSM parameter whose Value is
# Fn::GetAtt Instance.PublicIp must be PROMOTED by the update and carry the new
# address. Before the reader promotion it kept the pre-stop address.
IP_READER_NAME=$(echo "${P1H_STATE}" | jq -r '.outputs.IpReaderParamName // ""')
if [ -z "${IP_READER_NAME}" ]; then
  echo "FAIL: issue #5446 -- .outputs.IpReaderParamName is missing; Phase 1g should have created the PublicIp reader" >&2
  exit 1
fi
IP_READER_VALUE=$(aws ssm get-parameter --name "${IP_READER_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text 2>&1) || {
  echo "FAIL: issue #5446 -- get-parameter ${IP_READER_NAME} failed: $(sanitize_aws_output "${IP_READER_VALUE}")" >&2
  exit 1
}
if [ "${IP_READER_VALUE}" != "${P1H_IP_AFTER}" ]; then
  echo "FAIL: issue #5446 -- SSM parameter ${IP_READER_NAME} (Fn::GetAtt Instance.PublicIp) is '${IP_READER_VALUE}' after the stop/start, expected the live address '${P1H_IP_AFTER}' (before: ${P1H_IP_BEFORE}); the reader was not promoted" >&2
  exit 1
fi
if [ "${P1H_IP_AFTER}" = "${P1H_IP_BEFORE}" ]; then
  echo "    NOTE: #5446 the public address did not change, so the reader check does not discriminate this run"
else
  echo "    OK: #5446 the PublicIp reader (SSM parameter) followed the stop/start to ${IP_READER_VALUE}"
fi

# Issue #5630 (third slice): the RESOURCE reader of Fn::GetAtt
# Instance.PrivateDnsName (Phase 1g created it, while the name was the
# resource-name form) must be promoted by Phase 1h and carry the new name.
DNS_READER_NAME=$(echo "${P1H_STATE}" | jq -r '.outputs.DnsReaderParamName // ""')
if [ -z "${DNS_READER_NAME}" ]; then
  echo "FAIL: issue #5630 -- .outputs.DnsReaderParamName is missing; Phase 1g should have created the PrivateDnsName reader" >&2
  exit 1
fi
DNS_READER_VALUE=$(aws ssm get-parameter --name "${DNS_READER_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text 2>&1) || {
  echo "FAIL: issue #5630 -- get-parameter ${DNS_READER_NAME} failed: $(sanitize_aws_output "${DNS_READER_VALUE}")" >&2
  exit 1
}
if [ "${DNS_READER_VALUE}" != "${P1H_DNS_NAME}" ] || [ "${DNS_READER_VALUE}" = "${P1G_DNS_READER_VALUE}" ]; then
  echo "FAIL: issue #5630 -- SSM parameter ${DNS_READER_NAME} (Fn::GetAtt Instance.PrivateDnsName) is '${DNS_READER_VALUE}' after Phase 1h, expected the live name '${P1H_DNS_NAME}' (before: ${P1_DNS_NAME}); the reader was not promoted" >&2
  exit 1
fi
echo "    OK: #5630 the PrivateDnsName reader (SSM parameter) followed the hostname change ${P1_DNS_NAME} -> ${DNS_READER_VALUE}"

# Read the main instance's launch time, state, hostname options and DNS name.
read_dns_snapshot() {
  aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
    --query 'Reservations[0].Instances[0].{t:LaunchTime,s:State.Name,h:PrivateDnsNameOptions.HostnameType,a:PrivateDnsNameOptions.EnableResourceNameDnsARecord,n:PrivateDnsName}' \
    --output json
}

# Phase 1i (issue #5630, third slice): ONLY the A-record flag changes
# (false -> true, HostnameType stays ip-name). CloudFormation applies it in
# place with no stop (measured), so the instance keeps its launch time and
# stays running, and ModifyPrivateDnsNameOptions is sent to a RUNNING instance.
echo "==> Phase 1i: PrivateDnsNameOptions flag-only change, in place with no stop (issue #5630)"
P1I_BEFORE=$(read_dns_snapshot 2>&1) || {
  echo "FAIL: issue #5630 -- describe-instances ${INSTANCE_ID} failed before Phase 1i: $(sanitize_aws_output "${P1I_BEFORE}")" >&2
  exit 1
}
removal_deploy P1I_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE_5446=true CDKD_TEST_IP_READER=true CDKD_TEST_DNS_5630=flag
P1I_AFTER=$(read_dns_snapshot 2>&1) || {
  echo "FAIL: issue #5630 -- describe-instances ${INSTANCE_ID} failed after Phase 1i: $(sanitize_aws_output "${P1I_AFTER}")" >&2
  exit 1
}
P1I_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1) || {
  echo "FAIL: issue #5630 -- could not read the state after Phase 1i: $(sanitize_aws_output "${P1I_STATE}")" >&2
  exit 1
}
P1I_STATE_ID=$(echo "${P1I_STATE}" | jq -r '.outputs.InstanceId // ""')
if [ "${P1I_STATE_ID}" != "${INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- .outputs.InstanceId is '${P1I_STATE_ID}' after Phase 1i, expected the same instance ${INSTANCE_ID}" >&2
  exit 1
fi
P1I_SUMMARY=$(echo "${P1I_AFTER}" | jq -r '"\(.s)/\(.h)/\(.a | if . == null then "null" else tostring end)"')
if [ "${P1I_SUMMARY}" != "running/ip-name/true" ]; then
  echo "FAIL: issue #5630 -- state/HostnameType/EnableResourceNameDnsARecord of ${INSTANCE_ID} is '${P1I_SUMMARY}' after Phase 1i, expected running/ip-name/true" >&2
  exit 1
fi
P1I_T_BEFORE=$(echo "${P1I_BEFORE}" | jq -r '.t // ""')
P1I_T_AFTER=$(echo "${P1I_AFTER}" | jq -r '.t // ""')
if [ -z "${P1I_T_BEFORE}" ] || [ "${P1I_T_AFTER}" != "${P1I_T_BEFORE}" ]; then
  echo "FAIL: issue #5630 -- LaunchTime of ${INSTANCE_ID} moved '${P1I_T_BEFORE}' -> '${P1I_T_AFTER}' in Phase 1i; a flag-only PrivateDnsNameOptions change must not stop the instance" >&2
  exit 1
fi
echo "    OK: #5630 EnableResourceNameDnsARecord turned on in place on ${INSTANCE_ID} (no stop, LaunchTime ${P1I_T_AFTER})"

# Issue #5630 (fourth slice): Phase 1i also moved volume B from /dev/sdg to
# /dev/sdh on LtInstance5630. The same volume must be detached and then
# re-attached (EC2 refuses the attach while the detach is still running), on
# the same instance.
P1I_LT_INSTANCE_ID=$(echo "${P1I_STATE}" | jq -r '.outputs.LtInstanceId // ""')
P1I_VOL_B=$(lt_volume_attachment "${LT_VOLUME_B_ID}") || P1I_VOL_B="<describe-failed>"
if [ "${P1I_LT_INSTANCE_ID}" != "${P1_LT_INSTANCE_ID}" ] || [ "${P1I_VOL_B}" != "in-use|${LT_INSTANCE_ID}|/dev/sdh|attached" ]; then
  echo "FAIL: issue #5630 -- after Phase 1i LtInstanceId is '${P1I_LT_INSTANCE_ID}' (expected ${P1_LT_INSTANCE_ID}) and volume B ${LT_VOLUME_B_ID} reads '${P1I_VOL_B}' (expected in-use|${LT_INSTANCE_ID}|/dev/sdh|attached); the Device change was not applied" >&2
  exit 1
fi
echo "    OK: #5630 volume ${LT_VOLUME_B_ID} moved /dev/sdg -> /dev/sdh on the same instance ${LT_INSTANCE_ID}"

# Phase 1j (issue #5630, third slice): ONLY HostnameType changes
# (ip-name -> resource-name, the flag stays true), so PrivateDnsNameOptions
# alone takes the stop and the start CloudFormation applies it with
# (measured): same instance, a new launch time, the resource-name DNS name.
echo "==> Phase 1j: PrivateDnsNameOptions HostnameType-only change, with a stop and a start (issue #5630)"
removal_deploy P1J_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE_5446=true CDKD_TEST_IP_READER=true CDKD_TEST_DNS_5630=hostname
P1J_AFTER=$(read_dns_snapshot 2>&1) || {
  echo "FAIL: issue #5630 -- describe-instances ${INSTANCE_ID} failed after Phase 1j: $(sanitize_aws_output "${P1J_AFTER}")" >&2
  exit 1
}
P1J_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1) || {
  echo "FAIL: issue #5630 -- could not read the state after Phase 1j: $(sanitize_aws_output "${P1J_STATE}")" >&2
  exit 1
}
P1J_STATE_ID=$(echo "${P1J_STATE}" | jq -r '.outputs.InstanceId // ""')
if [ "${P1J_STATE_ID}" != "${INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- .outputs.InstanceId is '${P1J_STATE_ID}' after Phase 1j, expected the same instance ${INSTANCE_ID}; CloudFormation changes HostnameType in place" >&2
  exit 1
fi
P1J_SUMMARY=$(echo "${P1J_AFTER}" | jq -r '"\(.s)/\(.h)/\(.a | if . == null then "null" else tostring end)"')
if [ "${P1J_SUMMARY}" != "running/resource-name/true" ]; then
  echo "FAIL: issue #5630 -- state/HostnameType/EnableResourceNameDnsARecord of ${INSTANCE_ID} is '${P1J_SUMMARY}' after Phase 1j, expected running/resource-name/true" >&2
  exit 1
fi
P1J_T_AFTER=$(echo "${P1J_AFTER}" | jq -r '.t // ""')
if [ -z "${P1J_T_AFTER}" ] || [ "${P1J_T_AFTER}" = "${P1I_T_AFTER}" ]; then
  echo "FAIL: issue #5630 -- LaunchTime of ${INSTANCE_ID} is '${P1J_T_AFTER}' after Phase 1j, the same as before (${P1I_T_AFTER}); the HostnameType change was not applied with a stop and a start" >&2
  exit 1
fi
P1J_DNS_NAME=$(echo "${P1J_AFTER}" | jq -r '.n // ""')
case "${P1J_DNS_NAME}" in
  "${INSTANCE_ID}".*) ;;
  *) echo "FAIL: issue #5630 -- PrivateDnsName of ${INSTANCE_ID} is '${P1J_DNS_NAME}' after Phase 1j, expected the resource-name form ${INSTANCE_ID}.<domain>" >&2; exit 1 ;;
esac
P1J_READER_VALUE=$(aws ssm get-parameter --name "${DNS_READER_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text 2>&1) || {
  echo "FAIL: issue #5630 -- get-parameter ${DNS_READER_NAME} failed after Phase 1j: $(sanitize_aws_output "${P1J_READER_VALUE}")" >&2
  exit 1
}
if [ "${P1J_READER_VALUE}" != "${P1J_DNS_NAME}" ]; then
  echo "FAIL: issue #5630 -- SSM parameter ${DNS_READER_NAME} is '${P1J_READER_VALUE}' after Phase 1j, expected the live name '${P1J_DNS_NAME}'; the reader was not promoted" >&2
  exit 1
fi
echo "    OK: #5630 HostnameType alone stopped and restarted ${INSTANCE_ID} (LaunchTime ${P1I_T_AFTER} -> ${P1J_T_AFTER}); name ${P1J_DNS_NAME}, reader followed"

# Issue #5630 (third slice): Ipv6AddressCount / Ipv6Addresses are create-only,
# and no phase changed them, so both instances must still be the Phase 1 ones.
IPV6_COUNT_INSTANCE_ID=$(echo "${P1J_STATE}" | jq -r '.outputs.Ipv6CountInstanceId // ""')
IPV6_ADDRESS_INSTANCE_ID=$(echo "${P1J_STATE}" | jq -r '.outputs.Ipv6AddressInstanceId // ""')
if [ "${IPV6_COUNT_INSTANCE_ID}" != "${P1_IPV6_COUNT_INSTANCE_ID}" ] || [ "${IPV6_ADDRESS_INSTANCE_ID}" != "${P1_IPV6_ADDRESS_INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- the IPv6 instances are '${IPV6_COUNT_INSTANCE_ID}' / '${IPV6_ADDRESS_INSTANCE_ID}' after the update phases, expected the Phase 1 ones '${P1_IPV6_COUNT_INSTANCE_ID}' / '${P1_IPV6_ADDRESS_INSTANCE_ID}' (a spurious create-only replacement)" >&2
  exit 1
fi
echo "    OK: #5630 the IPv6 instances were not replaced by the update phases"
# Issue #5630 (final slice): EnclaveOptions is create-only and no phase changed
# it; a changed id means its recorded value compared unequal to the template's.
ENCLAVE_INSTANCE_ID=$(echo "${P1J_STATE}" | jq -r '.outputs.EnclaveInstanceId // ""')
if [ "${ENCLAVE_INSTANCE_ID}" != "${P1_ENCLAVE_INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- the enclave instance is '${ENCLAVE_INSTANCE_ID}' after the update phases, expected the Phase 1 one '${P1_ENCLAVE_INSTANCE_ID}' (a spurious create-only replacement)" >&2
  exit 1
fi
echo "    OK: #5630 the enclave instance was not replaced by the update phases"

# Phase 1k (issue #5630, fourth slice): ONE deploy removes LtInstance5630's
# Volumes property AND volume B (the volume it lists) from the template. As in
# CloudFormation (measured), the removal detaches every listed volume on the
# same instance; cdkd runs every update before any delete, so B's delete meets
# a detached volume rather than VolumeInUse.
echo "==> Phase 1k: remove the Volumes property and the volume it lists, in one deploy (issue #5630)"
removal_deploy P1K_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE_5446=true CDKD_TEST_IP_READER=true CDKD_TEST_DNS_5630=hostname CDKD_TEST_VOLUMES_5630=removed
P1K_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1) || {
  echo "FAIL: issue #5630 -- could not read the state after Phase 1k: $(sanitize_aws_output "${P1K_STATE}")" >&2
  exit 1
}
P1K_LT=$(echo "${P1K_STATE}" | jq -r '[.outputs.LtInstanceId // "", (.resources.LtInstance5630.provisionedBy // "sdk"), (.resources.LtInstance5630.properties | has("Volumes") | tostring), (.resources | has("LtVolumeB5630") | tostring)] | join("|")')
if [ "${P1K_LT}" != "${P1_LT_INSTANCE_ID}|sdk|false|false" ]; then
  echo "FAIL: issue #5630 -- after Phase 1k LtInstanceId|provisionedBy|records Volumes|records LtVolumeB5630 is '${P1K_LT}', expected '${P1_LT_INSTANCE_ID}|sdk|false|false'" >&2
  exit 1
fi
# Regression net: A was detached in Phase 1h; nothing in 1k may re-attach it.
P1K_VOL_A=$(lt_volume_attachment "${LT_VOLUME_A_ID}") || P1K_VOL_A="<describe-failed>"
if [ "${P1K_VOL_A}" != "available|None|None|None" ]; then
  echo "FAIL: issue #5630 -- volume A ${LT_VOLUME_A_ID} reads '${P1K_VOL_A}' after Phase 1k, expected available|None|None|None" >&2
  exit 1
fi
if gone_probe aws ec2 describe-volumes --volume-ids "${LT_VOLUME_B_ID}" --region "${REGION}"; then
  P1K_VOL_B="gone"
else
  P1K_VOL_B=$(aws ec2 describe-volumes --volume-ids "${LT_VOLUME_B_ID}" --region "${REGION}" \
    --query 'Volumes[0].State' --output text 2>&1) || P1K_VOL_B="<describe-failed: $(sanitize_aws_output "${P1K_VOL_B}")>"
fi
case "${P1K_VOL_B}" in
  gone|deleted|deleting) ;;
  *) echo "FAIL: issue #5630 -- volume B ${LT_VOLUME_B_ID} is '${P1K_VOL_B}' after Phase 1k deleted it from the template (expected gone; a VolumeInUse delete means the instance update did not detach it first)" >&2; exit 1 ;;
esac
P1K_ATTACHED=$(aws ec2 describe-instances --instance-ids "${LT_INSTANCE_ID}" --region "${REGION}" \
  --query "join(',', sort(Reservations[0].Instances[0].BlockDeviceMappings[?Ebs.VolumeId=='${LT_VOLUME_A_ID}' || Ebs.VolumeId=='${LT_VOLUME_B_ID}'].Ebs.VolumeId || \`[]\`))" \
  --output text 2>&1) || P1K_ATTACHED="<describe-failed: $(sanitize_aws_output "${P1K_ATTACHED}")>"
if [ -n "${P1K_ATTACHED}" ]; then
  echo "FAIL: issue #5630 -- ${LT_INSTANCE_ID} still lists '${P1K_ATTACHED}' after Phase 1k removed Volumes" >&2
  exit 1
fi
DRIFT_JSON="$(mktemp -t cdkd-ec2-instance-drift.XXXXXX)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}"
DRIFT_RC=$?
set -e
P1K_CLEAN=$(jq '[.[].clean[] | select(.logicalId == "LtInstance5630")] | length' "${DRIFT_JSON}") || P1K_CLEAN="?"
P1K_DRIFTED=$(jq -r '[.[].drifted[] | select(.logicalId == "LtInstance5630") | .changes[].path] | join(",")' "${DRIFT_JSON}") || P1K_DRIFTED="?"
if [ "${P1K_CLEAN}" != "1" ] || [ -n "${P1K_DRIFTED}" ]; then
  echo "FAIL: issue #5630 -- cdkd drift on LtInstance5630 after Phase 1k: clean=${P1K_CLEAN} drifted paths='${P1K_DRIFTED}' (rc=${DRIFT_RC}):" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
rm -f "${DRIFT_JSON}"
echo "    OK: #5630 Phase 1k detached volume ${LT_VOLUME_B_ID} from ${LT_INSTANCE_ID} and deleted it (same instance, SDK route); neither volume remains attached, and drift is clean"

# --- Phases 1l-1o: LicenseSpecifications and SsmAssociations (issue #5630) ---
# CloudFormation (measured us-east-1, CloudTrail-verified) sends the license
# on RunInstances and associates the document with the instance-id form of
# CreateAssociation after the launch. Every selector below is pinned to the
# SsmInstance5630 logical id or to an instance id, never a type-filtered
# `first`.

# `<association id>|<document>` of every instance-id association of `$1`,
# sorted and comma-joined ('' for none). `--output json` so the CLI merges
# every page before jq reads it.
ssm_associations_of() {
  local out
  out=$(aws ssm list-associations \
    --association-filter-list "key=InstanceId,value=$1" \
    --region "${REGION}" \
    --output json) || return 1
  echo "${out}" | jq -r --arg id "$1" '[.Associations[] | select(.InstanceId == $id) | "\(.AssociationId)|\(.Name)"] | sort | join(",")'
}
# The `commands` parameter of association `$1`, as compact JSON.
ssm_commands_of() {
  local out
  out=$(aws ssm describe-association \
    --association-id "$1" \
    --region "${REGION}" \
    --output json) || return 1
  echo "${out}" | jq -c '.AssociationDescription.Parameters.commands // null'
}
# The license configuration ARNs License Manager lists for instance `$1`,
# sorted and comma-joined. DescribeInstances reports none (measured), so this
# is the only reader.
# With `$2` = `none-ok`, the one refusal License Manager answers for an
# instance never launched with a license reads as an empty list.
licenses_of() {
  local out err
  err=$(mktemp -t cdkd-ec2-instance-lm.XXXXXX)
  if ! out=$(aws license-manager list-license-specifications-for-resource \
    --resource-arn "arn:aws:ec2:${REGION}:${ACCOUNT_ID}:instance/$1" \
    --region "${REGION}" \
    --output json 2>"${err}"); then
    # License Manager refuses a never-licensed instance's ARN (measured) rather than listing none.
    if [ "${2:-}" = none-ok ] \
      && grep -q 'InvalidParameterValueException' "${err}" \
      && grep -q 'Resource ARN is invalid' "${err}"; then
      rm -f "${err}"
      return 0
    fi
    echo "NOTE: issue #5630 -- list-license-specifications-for-resource failed for $1: $(sanitize_aws_output "$(tail -n 3 "${err}")")" >&2
    rm -f "${err}"
    return 1
  fi
  rm -f "${err}"
  echo "${out}" | jq -r '[.LicenseSpecifications[].LicenseConfigurationArn] | sort | join(",")'
}
# `$1` = phase label. Reads the state record of SsmInstance5630 into
# SSM_RECORD (`<physical id>|<provisionedBy>`) and its one association into
# SSM_ASSOC_ID, asserting exactly one AWS-RunShellScript association whose
# commands are `$2` (compact JSON), or none when `$2` is `none`.
assert_ssm_instance() {
  local phase="$1" want="$2" state assocs commands
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1) || {
    echo "FAIL: issue #5630 -- could not read the state after ${phase}: $(sanitize_aws_output "${state}")" >&2
    exit 1
  }
  SSM_RECORD=$(echo "${state}" | jq -r '[.resources.SsmInstance5630.physicalId // "", (.resources.SsmInstance5630.provisionedBy // "sdk")] | join("|")')
  case "${SSM_RECORD}" in
    i-*"|sdk") ;;
    *) echo "FAIL: issue #5630 (${phase}) -- SsmInstance5630 physicalId|provisionedBy is '${SSM_RECORD}', expected an instance id on the SDK route" >&2; exit 1 ;;
  esac
  assocs=$(ssm_associations_of "${SSM_RECORD%%|*}") || {
    echo "FAIL: issue #5630 (${phase}) -- could not list the SSM associations of ${SSM_RECORD%%|*}" >&2
    exit 1
  }
  if [ "${want}" = none ]; then
    if [ -n "${assocs}" ]; then
      echo "FAIL: issue #5630 (${phase}) -- ${SSM_RECORD%%|*} still has SSM associations '${assocs}', expected none" >&2
      exit 1
    fi
    SSM_ASSOC_ID=""
    return 0
  fi
  case "${assocs}" in
    *,*|"") echo "FAIL: issue #5630 (${phase}) -- ${SSM_RECORD%%|*} has SSM associations '${assocs}', expected exactly one" >&2; exit 1 ;;
    *"|AWS-RunShellScript") ;;
    *) echo "FAIL: issue #5630 (${phase}) -- ${SSM_RECORD%%|*}'s association is '${assocs}', expected document AWS-RunShellScript" >&2; exit 1 ;;
  esac
  SSM_ASSOC_ID="${assocs%%|*}"
  commands=$(ssm_commands_of "${SSM_ASSOC_ID}") || {
    echo "FAIL: issue #5630 (${phase}) -- could not describe SSM association ${SSM_ASSOC_ID}" >&2
    exit 1
  }
  if [ "${commands}" != "${want}" ]; then
    echo "FAIL: issue #5630 (${phase}) -- association ${SSM_ASSOC_ID} has commands ${commands}, expected ${want}" >&2
    exit 1
  fi
}
# `$1` = instance id, `$2` = wanted ARN list ('' for none), `$3` = phase.
# License Manager can lag the launch, so a mismatch is re-read for 2 minutes.
# For an expected EMPTY list an empty read proves nothing on its own (the
# lag reads empty too), so every read of the window must stay empty.
assert_licenses() {
  local got="" _ accept=""
  case "$1" in
    i-?*) ;;
    *) echo "FAIL: issue #5630 ($3) -- no instance id to read licenses for ('$1')" >&2; exit 1 ;;
  esac
  if [ -z "$2" ]; then accept=none-ok; fi
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    got=$(licenses_of "$1" "${accept}") || got="<read error>"
    if [ -n "$2" ]; then
      [ "${got}" = "$2" ] && return 0
    elif [ -n "${got}" ]; then
      break
    fi
    sleep 10
  done
  if [ -z "$2" ] && [ -z "${got}" ]; then
    return 0
  fi
  echo "FAIL: issue #5630 ($3) -- License Manager lists '${got}' for $1, expected '$2'" >&2
  exit 1
}

echo "==> Phase 1l-0: the instance launched with LicenseSpecifications and SsmAssociations (issue #5630)"
assert_ssm_instance "create" '["echo cdkd-5630-a"]'
if [ "${SSM_RECORD%%|*}" != "${SSM_INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- SsmInstance5630 is ${SSM_RECORD%%|*} after Phase 1k, expected the Phase 0 instance ${SSM_INSTANCE_ID} (nothing before Phase 1o may replace it)" >&2
  exit 1
fi
assert_licenses "${SSM_INSTANCE_ID}" "${CDKD_TEST_LICENSE_ARN}" "create"
P1L0_ASSOC="${SSM_ASSOC_ID}"
echo "    OK: #5630 ${SSM_INSTANCE_ID} launched on the SDK route with license ${CDKD_TEST_LICENSE_ARN} and association ${P1L0_ASSOC} (AWS-RunShellScript, commands a)"

# Phase 1l: a parameter change. CloudFormation fails it (its handler deletes
# the association, then the update fails); cdkd deletes and re-creates it on
# the same instance (a deliberate deviation), so the association id changes.
echo "==> Phase 1l: SsmAssociations parameter change, in place (issue #5630)"
removal_deploy P1L_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE_5446=true CDKD_TEST_IP_READER=true CDKD_TEST_DNS_5630=hostname CDKD_TEST_VOLUMES_5630=removed CDKD_TEST_SSM_5630=params
assert_ssm_instance "Phase 1l" '["echo cdkd-5630-b"]'
if [ "${SSM_RECORD%%|*}" != "${SSM_INSTANCE_ID}" ] || [ "${SSM_ASSOC_ID}" = "${P1L0_ASSOC}" ]; then
  echo "FAIL: issue #5630 -- after Phase 1l instance|association is '${SSM_RECORD%%|*}|${SSM_ASSOC_ID}', expected the same instance ${SSM_INSTANCE_ID} and a new association (not ${P1L0_ASSOC})" >&2
  exit 1
fi
assert_gone "issue #5630 -- the Phase 0 association ${P1L0_ASSOC} still exists after Phase 1l replaced it" aws ssm describe-association --association-id "${P1L0_ASSOC}" --region "${REGION}"
# The readback: drift must compare SsmInstance5630 and find nothing.
DRIFT_JSON="$(mktemp -t cdkd-ec2-instance-drift.XXXXXX)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_JSON}"
DRIFT_RC=$?
set -e
P1L_CLEAN=$(jq '[.[].clean[] | select(.logicalId == "SsmInstance5630")] | length' "${DRIFT_JSON}") || P1L_CLEAN="?"
P1L_DRIFTED=$(jq -r '[.[].drifted[] | select(.logicalId == "SsmInstance5630") | .changes[].path] | join(",")' "${DRIFT_JSON}") || P1L_DRIFTED="?"
if [ "${P1L_CLEAN}" != "1" ] || [ -n "${P1L_DRIFTED}" ]; then
  echo "FAIL: issue #5630 -- cdkd drift on SsmInstance5630 after Phase 1l: clean=${P1L_CLEAN} drifted paths='${P1L_DRIFTED}' (rc=${DRIFT_RC}):" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
rm -f "${DRIFT_JSON}"
P1L_ASSOC="${SSM_ASSOC_ID}"
echo "    OK: #5630 Phase 1l replaced association ${P1L0_ASSOC} with ${P1L_ASSOC} (commands b) on the same instance; drift is clean"

echo "==> Phase 1m: SsmAssociations removed, in place (issue #5630)"
removal_deploy P1M_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE_5446=true CDKD_TEST_IP_READER=true CDKD_TEST_DNS_5630=hostname CDKD_TEST_VOLUMES_5630=removed CDKD_TEST_SSM_5630=removed
assert_ssm_instance "Phase 1m" none
if [ "${SSM_RECORD%%|*}" != "${SSM_INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- Phase 1m replaced SsmInstance5630 (${SSM_INSTANCE_ID} -> ${SSM_RECORD%%|*}); removing the association is in place" >&2
  exit 1
fi
assert_gone "issue #5630 -- association ${P1L_ASSOC} still exists after Phase 1m removed SsmAssociations" aws ssm describe-association --association-id "${P1L_ASSOC}" --region "${REGION}"
echo "    OK: #5630 Phase 1m deleted association ${P1L_ASSOC}; ${SSM_INSTANCE_ID} has none"

# Phase 1n: absent -> one entry, the one in-place change CloudFormation
# itself completes.
echo "==> Phase 1n: SsmAssociations added back, in place (issue #5630)"
removal_deploy P1N_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE_5446=true CDKD_TEST_IP_READER=true CDKD_TEST_DNS_5630=hostname CDKD_TEST_VOLUMES_5630=removed CDKD_TEST_SSM_5630=readded
assert_ssm_instance "Phase 1n" '["echo cdkd-5630-c"]'
if [ "${SSM_RECORD%%|*}" != "${SSM_INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- Phase 1n replaced SsmInstance5630 (${SSM_INSTANCE_ID} -> ${SSM_RECORD%%|*}); adding the association is in place" >&2
  exit 1
fi
P1N_ASSOC="${SSM_ASSOC_ID}"
echo "    OK: #5630 Phase 1n associated ${P1N_ASSOC} (commands c) with the same instance"

# Phase 1o: removing LicenseSpecifications replaces the instance (create-only,
# CloudFormation measured). The new instance is created with the association,
# and the replaced one's delete removes its association (CloudFormation leaves
# it on the terminated instance).
echo "==> Phase 1o: LicenseSpecifications removed, which replaces the instance (issue #5630)"
removal_deploy P1O_OUTPUT ok CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE_5446=true CDKD_TEST_IP_READER=true CDKD_TEST_DNS_5630=hostname CDKD_TEST_VOLUMES_5630=removed CDKD_TEST_SSM_5630=unlicensed
# Handed to the trap BEFORE any assertion, so a failing one still sweeps it.
P1O_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1) || {
  echo "FAIL: issue #5630 -- could not read the state after Phase 1o: $(sanitize_aws_output "${P1O_STATE}")" >&2
  exit 1
}
P1O_INSTANCE_ID=$(echo "${P1O_STATE}" | jq -r '.resources.SsmInstance5630.physicalId // ""')
[ -n "${P1O_INSTANCE_ID}" ] && SSM_INSTANCE_IDS="${SSM_INSTANCE_IDS} ${P1O_INSTANCE_ID}"
# The state record must not declare a license either.
P1O_LICENSE_RECORDED=$(echo "${P1O_STATE}" | jq -r '.resources.SsmInstance5630.properties | has("LicenseSpecifications") | tostring')
if [ "${P1O_LICENSE_RECORDED}" != "false" ]; then
  echo "FAIL: issue #5630 -- after Phase 1o the SsmInstance5630 record still declares LicenseSpecifications (${P1O_LICENSE_RECORDED})" >&2
  exit 1
fi
assert_ssm_instance "Phase 1o" '["echo cdkd-5630-c"]'
if [ "${SSM_RECORD%%|*}" != "${P1O_INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- Phase 1o record changed between two reads (${P1O_INSTANCE_ID} -> ${SSM_RECORD%%|*})" >&2
  exit 1
fi
if [ "${P1O_INSTANCE_ID}" = "${SSM_INSTANCE_ID}" ]; then
  echo "FAIL: issue #5630 -- Phase 1o kept SsmInstance5630 ${SSM_INSTANCE_ID}; removing LicenseSpecifications must replace it" >&2
  exit 1
fi
assert_licenses "${P1O_INSTANCE_ID}" "" "Phase 1o"
P1O_OLD_ASSOCS=$(ssm_associations_of "${SSM_INSTANCE_ID}") || P1O_OLD_ASSOCS="<list-failed>"
if [ -n "${P1O_OLD_ASSOCS}" ]; then
  echo "FAIL: issue #5630 -- the replaced instance ${SSM_INSTANCE_ID} still has SSM associations '${P1O_OLD_ASSOCS}'; its delete must remove them" >&2
  exit 1
fi
if gone_probe aws ec2 describe-instances --instance-ids "${SSM_INSTANCE_ID}" --region "${REGION}"; then
  P1O_OLD_STATE="gone"
else
  P1O_OLD_STATE=$(aws ec2 describe-instances --instance-ids "${SSM_INSTANCE_ID}" --region "${REGION}" \
    --query 'Reservations[0].Instances[0].State.Name' --output text 2>&1) || P1O_OLD_STATE="<describe-failed: $(sanitize_aws_output "${P1O_OLD_STATE}")>"
fi
case "${P1O_OLD_STATE}" in
  terminated|shutting-down|gone) ;;
  *) echo "FAIL: issue #5630 -- the replaced instance ${SSM_INSTANCE_ID} is '${P1O_OLD_STATE}' after Phase 1o, expected terminated" >&2; exit 1 ;;
esac
echo "    OK: #5630 Phase 1o replaced ${SSM_INSTANCE_ID} with ${P1O_INSTANCE_ID} (no license, association ${SSM_ASSOC_ID}); the old instance and its association are gone"
P1O_ASSOC="${SSM_ASSOC_ID}"

# --- Phases 1p-1q: the asynchronous instance updates settle (go-to-k/cdkd#7132)
# MonitorInstances answers `pending`, UnmonitorInstances `disabling`,
# ModifyInstanceMetadataOptions `pending`, Associate / Replace
# IamInstanceProfile `associating`; measured, the first DescribeInstances right
# after still showed the old value. CloudFormation's update completes only once
# each settled. So the reads below run ONCE, right after the deploy returns:
# before #7132 they could read the transitional state, and the drift baseline
# the deploy records (observedProperties) the old value.
# `$1` = phase label, `$2` = Monitoring.State, `$3` = hop limit, `$4` = the
# profile ARN the one live association must carry.
assert_async_settled_7132() {
  local phase="$1" want_mon="$2" want_hop="$3" want_arn="$4"
  local state rec live assocs drift_json drift_rc compared drifted
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1) || {
    echo "FAIL: go-to-k/cdkd#7132 -- could not read the state after ${phase}: $(sanitize_aws_output "${state}")" >&2
    exit 1
  }
  rec=$(echo "${state}" | jq -r '.resources.Instance.physicalId // ""')
  if [ "${rec}" != "${INSTANCE_ID}" ]; then
    echo "FAIL: go-to-k/cdkd#7132 -- ${phase} replaced the instance (${INSTANCE_ID} -> '${rec}'); Monitoring / MetadataOptions / IamInstanceProfile update in place" >&2
    exit 1
  fi
  live=$(aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
    --query 'Reservations[0].Instances[0].[Monitoring.State, MetadataOptions.State, MetadataOptions.HttpPutResponseHopLimit, IamInstanceProfile.Arn]' \
    --output text) || return 1  # the CLI's own error stays on stderr
  live=$(printf '%s' "${live}" | tr '\t' '|')
  if [ "${live}" != "${want_mon}|applied|${want_hop}|${want_arn}" ]; then
    echo "FAIL: go-to-k/cdkd#7132 -- right after the ${phase} deploy returned, ${INSTANCE_ID} reads '${live}' (Monitoring|MetadataOptions.State|hop limit|profile), expected '${want_mon}|applied|${want_hop}|${want_arn}'; the update returned before the change settled" >&2
    exit 1
  fi
  # Every association not yet `disassociated`: exactly the new one, settled.
  assocs=$(aws ec2 describe-iam-instance-profile-associations \
    --filters "Name=instance-id,Values=${INSTANCE_ID}" --region "${REGION}" \
    --query "IamInstanceProfileAssociations[?State!='disassociated'].[State, IamInstanceProfile.Arn]" \
    --output text) || return 1  # the CLI's own error stays on stderr
  assocs=$(printf '%s' "${assocs}" | tr '\t' '|')
  if [ "${assocs}" != "associated|${want_arn}" ]; then
    echo "FAIL: go-to-k/cdkd#7132 -- right after the ${phase} deploy returned, ${INSTANCE_ID}'s profile associations read '${assocs}', expected exactly 'associated|${want_arn}'" >&2
    exit 1
  fi
  # The drift baseline the deploy recorded carries the settled values.
  rec=$(echo "${state}" | jq -r '.resources.Instance.observedProperties | "\(.Monitoring)|\(.MetadataOptions.HttpPutResponseHopLimit)|\(.IamInstanceProfile)"')
  local want_obs_mon=false
  [ "${want_mon}" = enabled ] && want_obs_mon=true
  if [ "${rec}" != "${want_obs_mon}|${want_hop}|${want_arn}" ]; then
    echo "FAIL: go-to-k/cdkd#7132 -- ${phase} recorded the drift baseline '${rec}' (Monitoring|hop limit|profile), expected '${want_obs_mon}|${want_hop}|${want_arn}'; the deploy-time readback saw the pre-settle value" >&2
    exit 1
  fi
  drift_json="$(mktemp -t cdkd-ec2-instance-drift-7132.XXXXXX)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${drift_json}"
  drift_rc=$?
  set -e
  compared=$(jq '[(.[].clean[], .[].drifted[]) | select(.logicalId == "Instance")] | length' "${drift_json}") || compared="?"
  drifted=$(jq -r '[.[].drifted[] | select(.logicalId == "Instance") | .changes[].path | select(test("^(Monitoring|MetadataOptions|IamInstanceProfile)(\\.|$)"))] | join(",")' "${drift_json}") || drifted="?"
  if [ "${compared}" != "1" ] || [ -n "${drifted}" ]; then
    echo "FAIL: go-to-k/cdkd#7132 -- cdkd drift after ${phase}: Instance compared=${compared}, drifted paths under Monitoring / MetadataOptions / IamInstanceProfile='${drifted}' (rc=${drift_rc}):" >&2
    cat "${drift_json}" >&2
    rm -f "${drift_json}"
    exit 1
  fi
  rm -f "${drift_json}"
  echo "    OK: go-to-k/cdkd#7132 ${phase}: ${INSTANCE_ID} read ${want_mon} / applied hop ${want_hop} / associated ${want_arn} right after the deploy, recorded as such, no drift"
}
SSM_PROFILE_ARN=$(echo "${P1O_STATE}" | jq -r '.outputs.SsmProfileArn // ""')
ASYNC_PROFILE_ARN=$(echo "${P1O_STATE}" | jq -r '.outputs.AsyncProfileArn // ""')
case "${SSM_PROFILE_ARN}|${ASYNC_PROFILE_ARN}" in
  arn:aws*:iam::*:instance-profile/*\|arn:aws*:iam::*:instance-profile/*) ;;
  *) echo "FAIL: go-to-k/cdkd#7132 -- the profile ARN outputs read '${SSM_PROFILE_ARN}' / '${ASYNC_PROFILE_ARN}'" >&2; exit 1 ;;
esac
# Baseline: Phase 1d turned Monitoring off and kept hop limit 3; no profile.
P1P_BEFORE=$(aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].[Monitoring.State, MetadataOptions.HttpPutResponseHopLimit, IamInstanceProfile.Arn]' \
  --output text 2>&1) || P1P_BEFORE="<describe-failed: $(sanitize_aws_output "${P1P_BEFORE}")>"
P1P_BEFORE=$(printf '%s' "${P1P_BEFORE}" | tr '\t' '|')
if [ "${P1P_BEFORE}" != "disabled|3|None" ]; then
  echo "FAIL: go-to-k/cdkd#7132 -- before Phase 1p ${INSTANCE_ID} reads '${P1P_BEFORE}', expected 'disabled|3|None' (the arm would prove nothing)" >&2
  exit 1
fi
P1PQ_ENV=(CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE_5446=true CDKD_TEST_IP_READER=true CDKD_TEST_DNS_5630=hostname CDKD_TEST_VOLUMES_5630=removed CDKD_TEST_SSM_5630=unlicensed)
echo "==> Phase 1p: Monitoring on, hop limit 3 -> 4, profile associated; settled when the deploy returns (go-to-k/cdkd#7132)"
removal_deploy P1P_OUTPUT ok "${P1PQ_ENV[@]}" CDKD_TEST_ASYNC_7132=on
assert_async_settled_7132 "Phase 1p" enabled 4 "${SSM_PROFILE_ARN}"
echo "==> Phase 1q: Monitoring off, hop limit 4 -> 5, profile association replaced; settled when the deploy returns (go-to-k/cdkd#7132)"
removal_deploy P1Q_OUTPUT ok "${P1PQ_ENV[@]}" CDKD_TEST_ASYNC_7132=swap
assert_async_settled_7132 "Phase 1q" disabled 5 "${ASYNC_PROFILE_ARN}"

# --- Phase 2: destroy (--remove-protection required) ------------------
echo "==> Phase 2: destroy with --remove-protection (instance is termination-protected)"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --remove-protection \
  --force

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

# Issue #3097: the default-VPC security group is deleted by the stack's own
# destroy (nothing references it), and the default VPC itself is untouched.
DEFAULT_VPC_SG_ID=$(echo "${STATE}" | jq -r --arg name "${DEFAULT_VPC_SG_NAME}" '[.resources[] | select(.resourceType == "AWS::EC2::SecurityGroup") | select(.properties.GroupName == $name) | .physicalId] | first // ""')
assert_gone "issue #3097 -- default-VPC security group ${DEFAULT_VPC_SG_ID} still exists after destroy" aws ec2 describe-security-groups --group-ids "${DEFAULT_VPC_SG_ID}" --region "${REGION}"
echo "    OK: default-VPC security group ${DEFAULT_VPC_SG_ID} is gone"
DEFAULT_VPC_AFTER=$(aws ec2 describe-vpcs \
  --vpc-ids "${DEFAULT_VPC_ID}" \
  --region "${REGION}" \
  --query 'Vpcs[0].VpcId' \
  --output text)
if [ "${DEFAULT_VPC_AFTER}" != "${DEFAULT_VPC_ID}" ]; then
  echo "FAIL: issue #3097 -- the default VPC ${DEFAULT_VPC_ID} is no longer describable after destroy (got '${DEFAULT_VPC_AFTER}'); the fixture must never touch it" >&2
  exit 1
fi
echo "    OK: default VPC ${DEFAULT_VPC_ID} untouched"

# Instance should be terminated (or shutting-down right after the call).
if gone_probe aws ec2 describe-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}"; then
  INSTANCE_STATE="gone"
elif ! INSTANCE_STATE=$(aws ec2 describe-instances \
    --instance-ids "${INSTANCE_ID}" \
    --region "${REGION}" \
    --query 'Reservations[0].Instances[0].State.Name' --output text 2>&1); then
  # TOCTOU: the record can be swept between gone_probe and this requery.
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${INSTANCE_STATE}" \
    && INSTANCE_STATE="gone" \
    || { echo "FAIL: describe-instances requery undetermined: ${INSTANCE_STATE}" >&2; exit 1; }
fi
if [ "${INSTANCE_STATE}" = "terminated" ] || [ "${INSTANCE_STATE}" = "shutting-down" ] || [ "${INSTANCE_STATE}" = "gone" ]; then
  echo "    OK: instance is terminated/shutting-down/gone (state: ${INSTANCE_STATE})"
  # State is already gone, so the cleanup trap need not re-terminate.
  INSTANCE_ID=""
else
  echo "FAIL: instance still in unexpected state after destroy: ${INSTANCE_STATE}" >&2
  exit 1
fi

# The #1281 NetworkInterfaces-shaped instance must be gone too.
if gone_probe aws ec2 describe-instances --instance-ids "${PUBLIC_INSTANCE_ID}" --region "${REGION}"; then
  PUB_STATE="gone"
elif ! PUB_STATE=$(aws ec2 describe-instances \
    --instance-ids "${PUBLIC_INSTANCE_ID}" \
    --region "${REGION}" \
    --query 'Reservations[0].Instances[0].State.Name' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${PUB_STATE}" \
    && PUB_STATE="gone" \
    || { echo "FAIL: describe-instances requery undetermined: ${PUB_STATE}" >&2; exit 1; }
fi
if [ "${PUB_STATE}" = "terminated" ] || [ "${PUB_STATE}" = "shutting-down" ] || [ "${PUB_STATE}" = "gone" ]; then
  echo "    OK: #1281 instance is terminated/shutting-down/gone (state: ${PUB_STATE})"
  PUBLIC_INSTANCE_ID=""
else
  echo "FAIL: #1281 instance still in unexpected state after destroy: ${PUB_STATE}" >&2
  exit 1
fi

# Issue #5630: the two IPv6-subnet instances (third slice) and the enclave
# instance (final slice) must be gone too.
for v6_instance in "${IPV6_COUNT_INSTANCE_ID}" "${IPV6_ADDRESS_INSTANCE_ID}" "${ENCLAVE_INSTANCE_ID}"; do
  if gone_probe aws ec2 describe-instances --instance-ids "${v6_instance}" --region "${REGION}"; then
    V6_STATE="gone"
  elif ! V6_STATE=$(aws ec2 describe-instances \
      --instance-ids "${v6_instance}" \
      --region "${REGION}" \
      --query 'Reservations[0].Instances[0].State.Name' --output text 2>&1); then
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${V6_STATE}" \
      && V6_STATE="gone" \
      || { echo "FAIL: describe-instances requery undetermined: ${V6_STATE}" >&2; exit 1; }
  fi
  case "${V6_STATE}" in
    terminated|shutting-down|gone) echo "    OK: #5630 instance ${v6_instance} is ${V6_STATE}" ;;
    *) echo "FAIL: #5630 instance ${v6_instance} still in unexpected state after destroy: ${V6_STATE}" >&2; exit 1 ;;
  esac
done
IPV6_COUNT_INSTANCE_ID=""
IPV6_ADDRESS_INSTANCE_ID=""
ENCLAVE_INSTANCE_ID=""

# Issue #5630 (fourth slice): the launch-template instance, both volumes and
# the template must be gone too.
if gone_probe aws ec2 describe-instances --instance-ids "${LT_INSTANCE_ID}" --region "${REGION}"; then
  LT_STATE="gone"
elif ! LT_STATE=$(aws ec2 describe-instances \
    --instance-ids "${LT_INSTANCE_ID}" \
    --region "${REGION}" \
    --query 'Reservations[0].Instances[0].State.Name' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${LT_STATE}" \
    && LT_STATE="gone" \
    || { echo "FAIL: describe-instances requery undetermined: ${LT_STATE}" >&2; exit 1; }
fi
case "${LT_STATE}" in
  terminated|shutting-down|gone) echo "    OK: #5630 instance ${LT_INSTANCE_ID} is ${LT_STATE}" ;;
  *) echo "FAIL: #5630 instance ${LT_INSTANCE_ID} still in unexpected state after destroy: ${LT_STATE}" >&2; exit 1 ;;
esac
LT_INSTANCE_ID=""
# EC2 can list a deleted volume as `deleted` for a short while.
for lt_volume in "${LT_VOLUME_A_ID}" "${LT_VOLUME_B_ID}"; do
  if gone_probe aws ec2 describe-volumes --volume-ids "${lt_volume}" --region "${REGION}"; then
    LT_VOLUME_STATE="gone"
  elif ! LT_VOLUME_STATE=$(aws ec2 describe-volumes \
      --volume-ids "${lt_volume}" \
      --region "${REGION}" \
      --query 'Volumes[0].State' --output text 2>&1); then
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${LT_VOLUME_STATE}" \
      && LT_VOLUME_STATE="gone" \
      || { echo "FAIL: describe-volumes requery undetermined: ${LT_VOLUME_STATE}" >&2; exit 1; }
  fi
  case "${LT_VOLUME_STATE}" in
    deleted|gone) ;;
    *) echo "FAIL: issue #5630 -- volume ${lt_volume} is '${LT_VOLUME_STATE}' after destroy, expected deleted or gone" >&2; exit 1 ;;
  esac
done
echo "    OK: #5630 volumes ${LT_VOLUME_A_ID} / ${LT_VOLUME_B_ID} are gone"
LT_VOLUME_A_ID=""
LT_VOLUME_B_ID=""
assert_gone "issue #5630 -- launch template ${LAUNCH_TEMPLATE_ID} still exists after destroy" aws ec2 describe-launch-templates --launch-template-ids "${LAUNCH_TEMPLATE_ID}" --region "${REGION}"
echo "    OK: #5630 launch template ${LAUNCH_TEMPLATE_ID} is gone"
LAUNCH_TEMPLATE_ID=""

# Issue #5630 (fifth slice): the last SsmInstance5630 is gone, and its
# association with it (CloudFormation leaves it; cdkd deletes it, best effort).
if gone_probe aws ec2 describe-instances --instance-ids "${P1O_INSTANCE_ID}" --region "${REGION}"; then
  SSM_STATE="gone"
else
  SSM_STATE=$(aws ec2 describe-instances --instance-ids "${P1O_INSTANCE_ID}" --region "${REGION}" \
    --query 'Reservations[0].Instances[0].State.Name' --output text 2>&1) || SSM_STATE="<describe-failed: $(sanitize_aws_output "${SSM_STATE}")>"
fi
case "${SSM_STATE}" in
  terminated|shutting-down|gone) ;;
  *) echo "FAIL: #5630 instance ${P1O_INSTANCE_ID} still in unexpected state after destroy: ${SSM_STATE}" >&2; exit 1 ;;
esac
assert_gone "issue #5630 -- association ${P1O_ASSOC} of ${P1O_INSTANCE_ID} still exists after destroy" aws ssm describe-association --association-id "${P1O_ASSOC}" --region "${REGION}"
echo "    OK: #5630 instance ${P1O_INSTANCE_ID} is ${SSM_STATE} and its association ${P1O_ASSOC} is gone"
SSM_INSTANCE_IDS=""

# Issue #5445: the fixture CMK must be scheduled for deletion by the destroy
# (RemovalPolicy.DESTROY), never left Enabled.
EBS_KEY_STATE=$(aws kms describe-key \
  --key-id "${EBS_KEY_ARN}" \
  --region "${REGION}" \
  --query KeyMetadata.KeyState --output text 2>&1) \
  || EBS_KEY_STATE="<describe-failed: $(sanitize_aws_output "${EBS_KEY_STATE}")>"
if [ "${EBS_KEY_STATE}" != "PendingDeletion" ]; then
  echo "FAIL: issue #5445 -- fixture CMK ${EBS_KEY_ARN} is '${EBS_KEY_STATE}' after destroy, expected PendingDeletion" >&2
  exit 1
fi
echo "    OK: #5445 fixture CMK is PendingDeletion"
EBS_KEY_ARN=""

echo ""
echo "=== PASS: EC2::Instance integ (#609 security backfill + #1276 AvailabilityZone + #1281 NetworkInterfaces + #5445 Ebs members + #4606 identity reads + #1160 removal + #5446 in-place update + #5630 launch options, LaunchTemplate, Volumes, LicenseSpecifications and SsmAssociations) ==="
