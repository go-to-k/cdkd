#!/usr/bin/env bash
# verify.sh — cdkd held-key create rename integ (go-to-k/cdkd#7372).
#
# A construct renamed gives its resource a new logical id, created before the
# old one is deleted. For Lambda EventInvokeConfig, CloudWatch
# AnomalyDetector, IAM UserToGroupAddition and EC2
# SubnetNetworkAclAssociation the create lands on what the old record holds,
# so both records describe one AWS object: the old id's delete (or a
# rollback's delete of the new id) used to remove it while the deploy
# reported success.
#
# Phases:
#   1. Deploy ids A: retries 1, time zone UTC, membership, subnet on ACL X.
#   2. CDKD_TEST_UPDATE=rename: ids B (retries 2, Asia/Tokyo, ACL Y). The
#      deploy deletes the A ids; assert the B settings and objects survive.
#   3. CDKD_TEST_UPDATE=back,fail: ids A again plus a queue whose create
#      fails after them. The deploy must fail and roll the A creates back;
#      assert the B records' settings are what AWS holds, and that AssocB
#      records the association id the rollback's replace minted
#      (go-to-k/cdkd#7395).
#   4. Keep AssocB and switch its ACL from Y to X (#8236).
#   5. Switch back with a failing dependent. Manual rollback restores X.
#   6. Destroy and assert everything and the state file are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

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

STACK="CdkdHeldKeyRenameExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FN="${STACK}-fn"
ROLE="${STACK}-fn-role"
USER_NAME="${STACK}-user"
GROUP_NAME="${STACK}-group"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

eic_retries() {
  aws lambda get-function-event-invoke-config --function-name "${FN}" --region "${REGION}" \
    --query 'MaximumRetryAttempts' --output text
}
detector_zone() { # prints the detector's time zone, or NONE when no detector exists
  aws cloudwatch describe-anomaly-detectors --namespace "${STACK}" --metric-name Probe --region "${REGION}" \
    --query 'AnomalyDetectors[].Configuration.MetricTimezone' --output json \
    | node -e 'const a = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(a.length === 0 ? "NONE" : (a[0] ?? "null"))'
}
group_members() {
  aws iam get-group --group-name "${GROUP_NAME}" --query 'Users[].UserName' --output text
}
acl_id() { # usage: acl_id <x|y>
  aws ec2 describe-network-acls --region "${REGION}" \
    --filters "Name=tag:Name,Values=${STACK}-acl-$1" --query 'NetworkAcls[0].NetworkAclId' --output text
}
subnet_id() {
  aws ec2 describe-subnets --region "${REGION}" \
    --filters "Name=tag:Name,Values=${STACK}-subnet" --query 'Subnets[0].SubnetId' --output text
}
subnet_acl() {
  aws ec2 describe-network-acls --region "${REGION}" \
    --filters "Name=association.subnet-id,Values=${SUBNET}" --query 'NetworkAcls[0].NetworkAclId' --output text
}

# The association id cdkd state records for a SubnetNetworkAclAssociation.
recorded_assoc() { # usage: recorded_assoc <logicalId>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e '
const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
console.log(s.resources[process.argv[1]]?.physicalId ?? "MISSING");' "$1"
}

# go-to-k/cdkd#7395: the recorded association id is the subnet's live one, on
# the expected ACL (a retired id leaves the subnet behind on destroy).
assert_recorded_assoc_live() { # usage: assert_recorded_assoc_live <phase> <logicalId> <acl id>
  local id live q
  q="NetworkAcls[0].Associations[?SubnetId=='${SUBNET}'].NetworkAclAssociationId | [0]"
  id="$(recorded_assoc "$2")" || return 1
  live="$(aws ec2 describe-network-acls --region "${REGION}" --filters "Name=association.subnet-id,Values=${SUBNET}" --query "${q}" --output text)" || return 1
  case "${id}" in
    aclassoc-?*) ;;
    *) echo "FAIL: $1: $2 records association id '${id}'" >&2; exit 1 ;;
  esac
  if [ "${id}" != "${live}" ]; then
    echo "FAIL: $1: $2 records association ${id}, but the subnet's live association is ${live}" >&2; exit 1
  fi
  [ "$(subnet_acl)" = "$3" ] || { echo "FAIL: $1: subnet not on $3" >&2; exit 1; }
  echo "    $1: $2 records the live association ${id} on $3"
}

# The logical ids of the four records in cdkd state, sorted.
state_ids() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | node -e '
const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
const types = new Set(["AWS::Lambda::EventInvokeConfig", "AWS::CloudWatch::AnomalyDetector",
  "AWS::IAM::UserToGroupAddition", "AWS::EC2::SubnetNetworkAclAssociation"]);
console.log(Object.entries(s.resources).filter(([, r]) => types.has(r.resourceType)).map(([id]) => id).sort().join(" "));'
}

assert_state_ids() { # usage: assert_state_ids <phase> <expected sorted ids>
  local got
  got="$(state_ids)"
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1: state records '${got}', expected '$2'" >&2; exit 1
  fi
  echo "    $1: state records ${got}"
}

# What AWS holds for the four objects.
assert_live() { # usage: assert_live <phase> <retries> <time zone> <acl id>
  local got
  got="$(eic_retries)"
  [ "${got}" = "$2" ] || { echo "FAIL: $1: EventInvokeConfig MaximumRetryAttempts '${got}', expected $2" >&2; exit 1; }
  got="$(detector_zone)"
  [ "${got}" = "$3" ] || { echo "FAIL: $1: anomaly detector time zone '${got}', expected $3" >&2; exit 1; }
  got="$(group_members)"
  [ "${got}" = "${USER_NAME}" ] || { echo "FAIL: $1: group members '${got}', expected ${USER_NAME}" >&2; exit 1; }
  got="$(subnet_acl)"
  [ "${got}" = "$4" ] || { echo "FAIL: $1: subnet on network ACL '${got}', expected $4" >&2; exit 1; }
  echo "    $1: retries $2, time zone $3, ${USER_NAME} in ${GROUP_NAME}, subnet on $4"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws lambda delete-function --function-name "${FN}" --region "${REGION}" >/dev/null 2>&1
  aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1
  aws cloudwatch delete-anomaly-detector --region "${REGION}" \
    --single-metric-anomaly-detector "Namespace=${STACK},MetricName=Probe,Stat=Average" >/dev/null 2>&1
  aws iam remove-user-from-group --group-name "${GROUP_NAME}" --user-name "${USER_NAME}" >/dev/null 2>&1
  aws iam delete-user --user-name "${USER_NAME}" >/dev/null 2>&1
  aws iam delete-group --group-name "${GROUP_NAME}" >/dev/null 2>&1
  local vpc s a
  vpc="$(aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:Name,Values=${STACK}-vpc" \
    --query 'Vpcs[0].VpcId' --output text 2>/dev/null)"
  case "${vpc}" in
    vpc-?*)
      s="$(aws ec2 describe-subnets --region "${REGION}" --filters "Name=vpc-id,Values=${vpc}" \
        --query 'Subnets[].SubnetId' --output text 2>/dev/null)"
      for x in ${s}; do aws ec2 delete-subnet --subnet-id "${x}" --region "${REGION}" >/dev/null 2>&1; done
      a="$(aws ec2 describe-network-acls --region "${REGION}" \
        --filters "Name=vpc-id,Values=${vpc}" "Name=default,Values=false" \
        --query 'NetworkAcls[].NetworkAclId' --output text 2>/dev/null)"
      for x in ${a}; do aws ec2 delete-network-acl --network-acl-id "${x}" --region "${REGION}" >/dev/null 2>&1; done
      aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" >/dev/null 2>&1
      ;;
  esac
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

# --- Phase 1: ids A ----------------------------------------------------
echo "==> Phase 1: deploy EicA / DetA / AddA / AssocA"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

SUBNET="$(subnet_id)"
ACL_X="$(acl_id x)"
ACL_Y="$(acl_id y)"
for v in "${SUBNET}" "${ACL_X}" "${ACL_Y}"; do
  case "${v}" in
    subnet-?* | acl-?*) ;;
    *) echo "FAIL: phase 1: could not read the subnet / ACL ids (got '${SUBNET}' '${ACL_X}' '${ACL_Y}')" >&2; exit 1 ;;
  esac
done
assert_state_ids "phase 1" "AddA AssocA DetA EicA"
assert_live "phase 1" 1 UTC "${ACL_X}"

# --- Phase 2: rename to ids B -------------------------------------------
echo "==> Phase 2: rename to the B ids (the A ids are deleted)"
CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_state_ids "phase 2" "AddB AssocB DetB EicB"
assert_live "phase 2" 2 Asia/Tokyo "${ACL_Y}"
assert_recorded_assoc_live "phase 2" AssocB "${ACL_Y}"

# --- Phase 3: rename back + a failing create -> rollback -----------------
echo "==> Phase 3: rename back to the A ids beside a failing queue (expect failure + rollback)"
PHASE3_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=back,fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE3_LOG}"
rc=${PIPESTATUS[0]}
set -e
if [ "${rc}" -eq 0 ]; then
  echo "FAIL: phase 3: the deploy with the failing queue succeeded" >&2; exit 1
fi
# The rollback must have deleted the A creates: a refusal before any create
# would also fail the deploy and leave the objects alone.
for id in EicA DetA AddA AssocA; do
  if ! grep -qE "Rollback: ${id} deleted successfully" "${PHASE3_LOG}"; then
    echo "FAIL: phase 3: the rollback did not delete the created ${id}" >&2; exit 1
  fi
done
rm -f "${PHASE3_LOG}"
echo "    phase 3: deploy failed as expected (rc=${rc}) and rolled back the four A creates"
assert_state_ids "phase 3" "AddB AssocB DetB EicB"
assert_live "phase 3" 2 Asia/Tokyo "${ACL_Y}"
assert_recorded_assoc_live "phase 3" AssocB "${ACL_Y}"

# #8236: after rollback the id AWS minted is this UPDATE's own holder.
# A rename reads a settled sibling and cannot exercise that path.
echo "==> Phase 4: replace AssocB on the same subnet, keeping its logical id"
CDKD_TEST_UPDATE=rename,move node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_state_ids "phase 4" "AddB AssocB DetB EicB"
assert_live "phase 4" 2 Asia/Tokyo "${ACL_X}"
assert_recorded_assoc_live "phase 4" AssocB "${ACL_X}"

# --- Phase 5: undo a same-id replacement from the journal ----------------
echo "==> Phase 5: fail after switching AssocB to Y, then roll back to X"
if out="$(CDKD_TEST_UPDATE=rename,fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback 2>&1)"; then
  echo "FAIL: phase 5: deploy with the failing queue succeeded" >&2; exit 1
fi
echo "${out}"
grep -q 'FailingQueue' <<<"${out}" || { echo "FAIL: phase 5: did not reach the queue" >&2; exit 1; }
assert_recorded_assoc_live "phase 5 before rollback" AssocB "${ACL_Y}"
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_state_ids "phase 5" "AddB AssocB DetB EicB"
assert_live "phase 5" 2 Asia/Tokyo "${ACL_X}"
assert_recorded_assoc_live "phase 5 after rollback" AssocB "${ACL_X}"

# --- Phase 6: destroy ---------------------------------------------------
echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "function ${FN} still exists after destroy" aws lambda get-function --function-name "${FN}" --region "${REGION}"
assert_gone "role ${ROLE} still exists after destroy" aws iam get-role --role-name "${ROLE}"
assert_gone "user ${USER_NAME} still exists after destroy" aws iam get-user --user-name "${USER_NAME}"
assert_gone "group ${GROUP_NAME} still exists after destroy" aws iam get-group --group-name "${GROUP_NAME}"
assert_gone "subnet ${SUBNET} still exists after destroy" aws ec2 describe-subnets --subnet-ids "${SUBNET}" --region "${REGION}"
assert_gone "network ACL ${ACL_X} still exists after destroy" aws ec2 describe-network-acls --network-acl-ids "${ACL_X}" --region "${REGION}"
assert_gone "network ACL ${ACL_Y} still exists after destroy" aws ec2 describe-network-acls --network-acl-ids "${ACL_Y}" --region "${REGION}"
if [ "$(detector_zone)" != "NONE" ]; then
  echo "FAIL: the anomaly detector on ${STACK}/Probe still exists after destroy" >&2; exit 1
fi
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    function, role, detector, user, group, subnet, ACLs and cdkd state removed"

echo "[verify] PASS — held-key create rename (#7372, #8236), all 6 phases passed"
