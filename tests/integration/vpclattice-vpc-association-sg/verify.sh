#!/usr/bin/env bash
# verify.sh -- VPC Lattice VPC association SecurityGroupIds removal (issue #8037)
#
# Removing `SecurityGroupIds` from an
# `AWS::VpcLattice::ServiceNetworkVpcAssociation` went out as a Cloud Control
# `remove /SecurityGroupIds`. The handler's read model still held
# `PrivateDnsEnabled`, so it sent an UpdateServiceNetworkVpcAssociation without
# security groups, which the API reads as "leave unchanged": the deploy exited
# 0, AWS kept the security group, and state, `cdkd drift` and `cdkd diff` all
# said it was gone. CloudFormation fails the same update ("At least one of the
# following fields are required: SecurityGroupIds, PrivateDnsEnabled"), measured
# 2026-12-11. cdkd now refuses the removal before any AWS call.
#
# Phases:
#   1. Deploy the association with SecurityGroupIds [sg]. Assert AWS holds sg.
#   2. CDKD_TEST_REMOVAL=true: `cdkd diff` exits 3 naming the removal, and
#      `cdkd deploy` is REFUSED with the new message. Assert AWS still holds sg
#      and the state object is byte-identical.
#   3. Rollback arm (#8039). Drop the association, re-add it WITHOUT security
#      groups, then deploy CDKD_TEST_FAIL=true: the security groups go on and a
#      queue created after the association fails. The automatic rollback
#      reverts the association toward the record without SecurityGroupIds.
#      Assert it warns that the security groups are kept, AWS holds sg, and
#      the state record holds [sg]; then that a deploy of the template without
#      security groups is refused (#8037). Repeat with `--no-rollback` and
#      `cdkd rollback`.
#   4. PrivateDnsEnabled declared (#8040): drop the association, re-add it with
#      sg and PrivateDnsEnabled, then remove SecurityGroupIds. The deploy
#      succeeds (CloudFormation completes it too), AWS keeps sg, and the
#      record has no SecurityGroupIds.
#   5. Destroy, assert the association, service network, SG, VPC and state are gone.
#
# Run via: /run-integ vpclattice-vpc-association-sg
#         or: bash tests/integration/vpclattice-vpc-association-sg/verify.sh

set -euo pipefail

# A pager invoked non-interactively is its own route to a hang.
export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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

CDKD="node ../../../dist/cli.js"
AWS_REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STACK="CdkdVpcLatticeVpcAssociationSgExample"
STATE_KEY="cdkd/${STACK}/${AWS_REGION}/state.json"
SN_NAME="cdkd-8037-sn"
TAG_KEY="cdkd-integ"
TAG_VALUE="8037"

# Name- and tag-scoped sweep of anything the stack leaves behind. Best effort:
# runs from the EXIT trap under `set +eu`, so a miss never aborts the teardown.
sweep_leftovers() {
  (
    set +eu
    case "${SN_NAME}" in cdkd-8037-?*) ;; *) echo "WARN: teardown sweep refused (SN_NAME='${SN_NAME}')" >&2; return 0 ;; esac
    case "${TAG_VALUE}" in 8037) ;; *) echo "WARN: teardown sweep refused (TAG_VALUE='${TAG_VALUE}')" >&2; return 0 ;; esac
    for sn in $(aws vpc-lattice list-service-networks --region "${AWS_REGION}" \
      --query "items[?name=='${SN_NAME}'].id" --output text 2>/dev/null); do
      case "${sn}" in sn-?*) ;; *) continue ;; esac
      for assoc in $(aws vpc-lattice list-service-network-vpc-associations --region "${AWS_REGION}" \
        --service-network-identifier "${sn}" --query 'items[].id' --output text 2>/dev/null); do
        aws vpc-lattice delete-service-network-vpc-association --region "${AWS_REGION}" \
          --service-network-vpc-association-identifier "${assoc}" >/dev/null 2>&1
      done
      sleep 30
      aws vpc-lattice delete-service-network --region "${AWS_REGION}" \
        --service-network-identifier "${sn}" >/dev/null 2>&1
    done
    for vpc in $(aws ec2 describe-vpcs --region "${AWS_REGION}" \
      --filters "Name=tag:${TAG_KEY},Values=${TAG_VALUE}" --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
      case "${vpc}" in vpc-?*) ;; *) continue ;; esac
      for sg in $(aws ec2 describe-security-groups --region "${AWS_REGION}" \
        --filters "Name=vpc-id,Values=${vpc}" "Name=tag:${TAG_KEY},Values=${TAG_VALUE}" \
        --query 'SecurityGroups[].GroupId' --output text 2>/dev/null); do
        aws ec2 delete-security-group --region "${AWS_REGION}" --group-id "${sg}" >/dev/null 2>&1
      done
      aws ec2 delete-vpc --region "${AWS_REGION}" --vpc-id "${vpc}" >/dev/null 2>&1
    done
    for left in $(aws ec2 describe-vpcs --region "${AWS_REGION}" \
      --filters "Name=tag:${TAG_KEY},Values=${TAG_VALUE}" --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
      echo "WARN: VPC ${left} (tag ${TAG_KEY}=${TAG_VALUE}) still exists after the sweep; delete it by hand" >&2
    done
  )
}

cleanup() {
  local rc=$?
  echo ""
  echo "==> Cleanup (errors tolerated)"
  # A `--no-rollback` phase that died leaves a journal: replay it first.
  ${CDKD} rollback ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  ${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  sweep_leftovers || true
  exit ${rc}
}

# Resolve a physical id out of cdkd state by the SYNTHESIZED logical id (the
# stack-root L1s keep their construct ids) and its expected type.
physical_id_of() { # usage: physical_id_of "<state json>" <LogicalId> <ResourceType>
  echo "$1" | python3 -c '
import sys, json
lid, t = sys.argv[1], sys.argv[2]
v = json.load(sys.stdin)["resources"].get(lid)
if v is not None and v["resourceType"] == t:
    print(v["physicalId"])
' "$2" "$3"
}

# The association's security groups in AWS, sorted, space-separated.
live_sgs() { # usage: live_sgs <association-arn>
  local out
  out=$(aws vpc-lattice get-service-network-vpc-association --region "${AWS_REGION}" \
    --service-network-vpc-association-identifier "$1" \
    --query "join(' ', sort(securityGroupIds || \`[]\`))" --output text) || return 1
  printf '%s' "${out}"
}

echo "==> Installing fixture deps"
[ -d node_modules ] || vp install --prefer-offline

echo "==> Pre-flight: clean slate"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1 && {
  echo "FAIL: state ${STATE_KEY} already exists -- clean up first."
  exit 1
} || true

# Armed only AFTER the pre-flight: a "state already exists" FAIL above is another
# run's stack, which this script must not destroy on its way out.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
sweep_leftovers || true

echo ""
echo "==> Phase 1: deploy the association with SecurityGroupIds"
env -u CDKD_TEST_REMOVAL ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"

STATE_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
ASSOC_ARN=$(physical_id_of "${STATE_BODY}" "SnVpc" "AWS::VpcLattice::ServiceNetworkVpcAssociation")
SN_ARN=$(physical_id_of "${STATE_BODY}" "Sn" "AWS::VpcLattice::ServiceNetwork")
SG_ID=$(physical_id_of "${STATE_BODY}" "Sg" "AWS::EC2::SecurityGroup")
VPC_ID=$(physical_id_of "${STATE_BODY}" "Vpc" "AWS::EC2::VPC")
if [[ -z "${ASSOC_ARN}" || -z "${SN_ARN}" || -z "${SG_ID}" || -z "${VPC_ID}" ]]; then
  echo "FAIL: could not resolve the association / service network / SG / VPC from cdkd state" >&2
  exit 1
fi
GOT=$(live_sgs "${ASSOC_ARN}")
if [[ "${GOT}" != "${SG_ID}" ]]; then
  echo "FAIL: Phase 1: the association holds '${GOT}', expected '${SG_ID}'" >&2
  exit 1
fi
echo "    association holds ${SG_ID} (ok)"

echo ""
echo "==> Phase 2: remove SecurityGroupIds -- cdkd diff must block"
NEEDLE="SecurityGroupIds is removed from the template"
DIFF_OUT="$(mktemp -t lattice-8037-diff.XXXXXX)"
set +e
CDKD_TEST_REMOVAL=true ${CDKD} diff ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" >"${DIFF_OUT}" 2>&1
DIFF_RC=$?
set -e
if [[ "${DIFF_RC}" != "3" ]] || ! grep -qF "${NEEDLE}" "${DIFF_OUT}"; then
  # Sentinel: the blocking line's own tail. Present without the needle means
  # the wording drifted, not that the diff stopped blocking.
  if grep -qF "cdkd deploy refuses this removal before any AWS call" "${DIFF_OUT}"; then
    echo "FAIL: Phase 2: cdkd diff blocks, but its wording drifted from '${NEEDLE}'" >&2
  fi
  echo "FAIL: Phase 2: cdkd diff exited ${DIFF_RC} (expected 3) or did not name the removal:" >&2
  tail -40 "${DIFF_OUT}" >&2
  exit 1
fi
rm -f "${DIFF_OUT}"
echo "    cdkd diff exits 3 naming the removal (ok)"

echo ""
echo "==> Phase 2: remove SecurityGroupIds -- cdkd deploy must be refused"
STATE_BEFORE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
DEPLOY_OUT="$(mktemp -t lattice-8037-deploy.XXXXXX)"
set +e
CDKD_TEST_REMOVAL=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" >"${DEPLOY_OUT}" 2>&1
DEPLOY_RC=$?
set -e
if [[ "${DEPLOY_RC}" == "0" ]]; then
  echo "FAIL: Phase 2: the deploy removing SecurityGroupIds succeeded; it must be refused (#8037)" >&2
  tail -40 "${DEPLOY_OUT}" >&2
  exit 1
fi
# Sentinel: the refusal's own header. Present without the needle means the
# wording drifted, not that the refusal did not happen.
if ! grep -qF "${NEEDLE}" "${DEPLOY_OUT}"; then
  if grep -qF "property removal cannot be applied" "${DEPLOY_OUT}"; then
    echo "FAIL: Phase 2: the refusal fired but its wording drifted from '${NEEDLE}'" >&2
  else
    echo "FAIL: Phase 2: the deploy failed (rc ${DEPLOY_RC}) without the #8037 refusal:" >&2
  fi
  tail -40 "${DEPLOY_OUT}" >&2
  exit 1
fi
rm -f "${DEPLOY_OUT}"
GOT=$(live_sgs "${ASSOC_ARN}")
if [[ "${GOT}" != "${SG_ID}" ]]; then
  echo "FAIL: Phase 2: the association holds '${GOT}' after the refused deploy, expected '${SG_ID}'" >&2
  exit 1
fi
STATE_AFTER=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
if [[ "${STATE_AFTER}" != "${STATE_BEFORE}" ]]; then
  echo "FAIL: Phase 2: the refused deploy changed the state object" >&2
  exit 1
fi
echo "    deploy refused; AWS still holds ${SG_ID}; state unchanged (ok)"

# --- Phase 3: rollback arm (#8039) -------------------------------------------
# The state record's SecurityGroupIds for SnVpc as JSON ('null' when absent),
# then whether the failing queue is in state.
recorded_sgs() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import sys, json
r = json.load(sys.stdin)["resources"]
print(json.dumps(r.get("SnVpc", {}).get("properties", {}).get("SecurityGroupIds")))
print("queue" if "FailingQueue" in r else "no-queue")
'
}

# Drop the association, then re-add it without security groups (the v1 record).
reset_without_sgs() { # usage: reset_without_sgs <label>
  echo ""
  echo "==> Phase 3 ($1): drop the association, re-add it without SecurityGroupIds"
  CDKD_TEST_NO_ASSOC=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
  CDKD_TEST_REMOVAL=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
  STATE_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
  ASSOC_ARN=$(physical_id_of "${STATE_BODY}" "SnVpc" "AWS::VpcLattice::ServiceNetworkVpcAssociation")
  [[ -n "${ASSOC_ARN}" ]] || { echo "FAIL: Phase 3 ($1): no association in state" >&2; exit 1; }
  local rec
  rec=$(recorded_sgs | head -1)
  if [[ "${rec}" != "null" ]]; then
    echo "FAIL: Phase 3 ($1): the re-added association records SecurityGroupIds ${rec}" >&2
    exit 1
  fi
  echo "    association re-added without SecurityGroupIds (AWS holds: '$(live_sgs "${ASSOC_ARN}")')"
}

KEPT_NEEDLE="SecurityGroupIds is kept, not removed"
# After the rollback: the warning, AWS holding sg, state holding [sg], no queue.
assert_kept() { # usage: assert_kept <label> <log>
  if ! grep -qF "${KEPT_NEEDLE}" "$2"; then
    # Sentinel: the warning's own cause text. Present without the needle
    # means the wording drifted, not that nothing was kept.
    if grep -qF "cannot remove every security group" "$2"; then
      echo "FAIL: Phase 3 ($1): the keep warning fired but its wording drifted from '${KEPT_NEEDLE}'" >&2
    else
      echo "FAIL: Phase 3 ($1): the rollback printed no '${KEPT_NEEDLE}' warning:" >&2
    fi
    tail -60 "$2" >&2
    exit 1
  fi
  local got rec want
  got=$(live_sgs "${ASSOC_ARN}")
  if [[ "${got}" != "${SG_ID}" ]]; then
    echo "FAIL: Phase 3 ($1): the association holds '${got}' after the rollback, expected '${SG_ID}'" >&2
    exit 1
  fi
  rec=$(recorded_sgs | tr '\n' ' ')
  want="[\"${SG_ID}\"] no-queue "
  if [[ "${rec}" != "${want}" ]]; then
    echo "FAIL: Phase 3 ($1): state after the rollback reads '${rec}', expected '${want}'" >&2
    exit 1
  fi
  echo "    warned; AWS holds ${SG_ID}; state records [${SG_ID}] and no queue (ok)"
}

reset_without_sgs "automatic rollback"
echo ""
echo "==> Phase 3 (automatic rollback): add SecurityGroupIds beside a failing queue"
RB_LOG="$(mktemp -t lattice-8039-auto.XXXXXX)"
set +e
CDKD_TEST_FAIL=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" >"${RB_LOG}" 2>&1
RB_RC=$?
set -e
if [[ "${RB_RC}" == "0" ]]; then
  echo "FAIL: Phase 3 (automatic rollback): the deploy with the failing queue succeeded" >&2
  tail -40 "${RB_LOG}" >&2
  exit 1
fi
assert_kept "automatic rollback" "${RB_LOG}"
rm -f "${RB_LOG}"

echo ""
echo "==> Phase 3: the template without SecurityGroupIds is now refused (#8037)"
DEPLOY_OUT="$(mktemp -t lattice-8039-refuse.XXXXXX)"
set +e
CDKD_TEST_REMOVAL=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" >"${DEPLOY_OUT}" 2>&1
DEPLOY_RC=$?
set -e
if [[ "${DEPLOY_RC}" == "0" ]] || ! grep -qF "${NEEDLE}" "${DEPLOY_OUT}"; then
  echo "FAIL: Phase 3: the deploy without SecurityGroupIds exited ${DEPLOY_RC} without the #8037 refusal" >&2
  tail -40 "${DEPLOY_OUT}" >&2
  exit 1
fi
rm -f "${DEPLOY_OUT}"
echo "    refused (ok)"

reset_without_sgs "cdkd rollback"
echo ""
echo "==> Phase 3 (cdkd rollback): --no-rollback deploy with the failing queue, then cdkd rollback"
RB_LOG="$(mktemp -t lattice-8039-manual.XXXXXX)"
set +e
CDKD_TEST_FAIL=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --no-rollback >"${RB_LOG}" 2>&1
RB_RC=$?
set -e
if [[ "${RB_RC}" == "0" ]]; then
  echo "FAIL: Phase 3 (cdkd rollback): the --no-rollback deploy with the failing queue succeeded" >&2
  tail -40 "${RB_LOG}" >&2
  exit 1
fi
if grep -qF "${KEPT_NEEDLE}" "${RB_LOG}"; then
  echo "FAIL: Phase 3 (cdkd rollback): the --no-rollback deploy rolled back" >&2
  exit 1
fi
set +e
${CDKD} rollback ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >"${RB_LOG}" 2>&1
RB_RC=$?
set -e
if [[ "${RB_RC}" != "0" ]]; then
  echo "FAIL: Phase 3 (cdkd rollback): cdkd rollback exited ${RB_RC}" >&2
  tail -40 "${RB_LOG}" >&2
  exit 1
fi
assert_kept "cdkd rollback" "${RB_LOG}"
rm -f "${RB_LOG}"

# --- Phase 4: PrivateDnsEnabled declared (#8040) ------------------------------
# CloudFormation completes a SecurityGroupIds removal beside a declared
# PrivateDnsEnabled and AWS keeps the groups, so cdkd deploys it too: exit 0,
# no refusal, AWS still holds sg, the record has no SecurityGroupIds.
echo ""
echo "==> Phase 4: drop the association, re-add it with SecurityGroupIds and PrivateDnsEnabled"
CDKD_TEST_NO_ASSOC=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
env -u CDKD_TEST_REMOVAL CDKD_TEST_PRIVATE_DNS=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
STATE_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
ASSOC_ARN=$(physical_id_of "${STATE_BODY}" "SnVpc" "AWS::VpcLattice::ServiceNetworkVpcAssociation")
[[ -n "${ASSOC_ARN}" ]] || { echo "FAIL: Phase 4: no association in state" >&2; exit 1; }
DNS=$(aws vpc-lattice get-service-network-vpc-association --region "${AWS_REGION}" \
  --service-network-vpc-association-identifier "${ASSOC_ARN}" --query 'privateDnsEnabled' --output text)
GOT=$(live_sgs "${ASSOC_ARN}")
if [[ "${DNS}" != "True" || "${GOT}" != "${SG_ID}" ]]; then
  echo "FAIL: Phase 4: the association reads privateDnsEnabled='${DNS}', groups '${GOT}' (expected True, '${SG_ID}')" >&2
  exit 1
fi

echo ""
echo "==> Phase 4: remove SecurityGroupIds beside PrivateDnsEnabled -- deploys, AWS keeps the groups"
DEPLOY_OUT="$(mktemp -t lattice-8040-dns.XXXXXX)"
set +e
CDKD_TEST_PRIVATE_DNS=true CDKD_TEST_REMOVAL=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" >"${DEPLOY_OUT}" 2>&1
DEPLOY_RC=$?
set -e
if [[ "${DEPLOY_RC}" != "0" ]]; then
  # Sentinel: the #8037 refusal header means the condition did not lift it.
  if grep -qF "a property removal cannot be applied" "${DEPLOY_OUT}"; then
    echo "FAIL: Phase 4: the removal beside PrivateDnsEnabled was refused (#8040 condition not applied)" >&2
  else
    echo "FAIL: Phase 4: the deploy exited ${DEPLOY_RC}:" >&2
  fi
  tail -40 "${DEPLOY_OUT}" >&2
  exit 1
fi
rm -f "${DEPLOY_OUT}"
GOT=$(live_sgs "${ASSOC_ARN}")
if [[ "${GOT}" != "${SG_ID}" ]]; then
  echo "FAIL: Phase 4: the association holds '${GOT}' after the removal; CloudFormation keeps '${SG_ID}'" >&2
  exit 1
fi
REC=$(recorded_sgs | head -1)
if [[ "${REC}" != "null" ]]; then
  echo "FAIL: Phase 4: state records SecurityGroupIds ${REC} after the removal" >&2
  exit 1
fi
echo "    deployed; AWS keeps ${SG_ID} as CloudFormation does; state records none (ok)"

echo ""
echo "==> Destroy"
env -u CDKD_TEST_REMOVAL ${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force

echo ""
echo "==> Verify clean"
assert_gone "association ${ASSOC_ARN} still exists after destroy" \
  aws vpc-lattice get-service-network-vpc-association --region "${AWS_REGION}" \
  --service-network-vpc-association-identifier "${ASSOC_ARN}"
assert_gone "service network ${SN_ARN} still exists after destroy" \
  aws vpc-lattice get-service-network --region "${AWS_REGION}" --service-network-identifier "${SN_ARN}"
assert_gone "security group ${SG_ID} still exists after destroy" \
  aws ec2 describe-security-groups --region "${AWS_REGION}" --group-ids "${SG_ID}"
assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --region "${AWS_REGION}" --vpc-ids "${VPC_ID}"
assert_gone "state ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    association, service network, SG, VPC and state removed (ok)"

trap - EXIT INT TERM
echo ""
echo "[verify] PASS -- vpclattice-vpc-association-sg (#8037: a SecurityGroupIds removal is refused before any AWS call; #8039: a rollback keeps and records them; #8040: beside PrivateDnsEnabled it deploys and AWS keeps them)"
