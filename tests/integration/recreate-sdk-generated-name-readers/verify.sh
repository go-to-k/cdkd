#!/usr/bin/env bash
# --recreate-via-sdk-provider of an un-named security group that a sibling rule reads
# (go-to-k/cdkd#9133): the way back from Cloud Control must create the new group first, as the way
# there does, since EC2 refuses to delete a group another group's rule names.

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

STACK="CdkdRecreateSdkGeneratedNameReaders"
REGION="${AWS_REGION:-us-east-1}"
FIXTURE_TAG="recreate-sdk-generated-name-readers"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

fixture_vpcs() { # usage: fixture_vpcs -- ids, one per line, or a hard failure
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Vpcs[].VpcId' --output text | tr '\t' '\n' | awk 'NF'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for vpc in $(fixture_vpcs); do
    case "${vpc}" in
      vpc-?*)
        local groups
        groups="$(aws ec2 describe-security-groups --region "${REGION}" \
          --filters "Name=vpc-id,Values=${vpc}" \
          --query "SecurityGroups[?GroupName!='default'].GroupId" --output text 2>/dev/null)"
        # A rule naming another group blocks that group's delete: revoke those first.
        for gid in ${groups}; do
          case "${gid}" in sg-?*)
            for rid in $(aws ec2 describe-security-group-rules --region "${REGION}" \
              --filters "Name=group-id,Values=${gid}" \
              --query 'SecurityGroupRules[?ReferencedGroupInfo!=`null` && IsEgress==`false`].SecurityGroupRuleId' \
              --output text 2>/dev/null); do
              case "${rid}" in sgr-?*)
                aws ec2 revoke-security-group-ingress --region "${REGION}" --group-id "${gid}" \
                  --security-group-rule-ids "${rid}" >/dev/null 2>&1 || true ;;
              esac
            done ;;
          esac
        done
        for gid in ${groups}; do
          case "${gid}" in sg-?*) aws ec2 delete-security-group --group-id "${gid}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
        done
        aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" >/dev/null 2>&1 || true ;;
      *) echo "WARN: teardown sweep refused a VPC id outside vpc-*: '${vpc}'" >&2 ;;
    esac
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  rm -rf "${LOG_DIR}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
LOG_DIR="$(mktemp -d)"

state_field() { # usage: state_field <jq path>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r "$1"
}
recorded_group() { # usage: recorded_group <logical id> -- prints its group id
  local gid
  gid="$(state_field ".resources.$1.physicalId // \"\"")" || return 1
  case "${gid}" in sg-?*) printf '%s' "${gid}" ;; *) echo "FAIL: $1 recorded '${gid}', not a group id" >&2; return 1 ;; esac
}
# Must match cdkd's naming formula for SgA's recorded generation. Never print the stack instance id.
expected_name() {
  local id generation
  id="$(state_field '.stackInstanceId // ""')" || return 1
  [ -n "${id}" ] || { echo "FAIL: the record carries no stackInstanceId" >&2; return 1; }
  generation="$(state_field '.resources.SgA.nameGeneration // 0')" || return 1
  [ "${generation}" != "0" ] || { echo "FAIL: SgA's nameGeneration is 0 after two recreates" >&2; return 1; }
  ID="${id}" node -e '
    const [stack, logical, max, generation] = process.argv.slice(1);
    const hash = require("crypto").createHash("sha256")
      .update(process.env.ID).update("\u0000").update(logical);
    if (generation !== "0") hash.update("\u0000").update(generation);
    const suffix = hash.digest("hex").slice(0, 12);
    const base = `${stack}-${logical}`.slice(0, Number(max) - 13).replace(/-+$/, "");
    process.stdout.write(`${base}-${suffix}`);
  ' "${STACK}" SgA 255 "${generation}"
}
reader_source() { # usage: reader_source <reader group id> -- the group BFromA's live rule names
  aws ec2 describe-security-group-rules --region "${REGION}" \
    --filters "Name=group-id,Values=$1" \
    --query 'SecurityGroupRules[?IsEgress==`false` && FromPort==`5432`].ReferencedGroupInfo.GroupId' \
    --output text
}
check_readers() { # usage: check_readers <phase> <target group id> <reader group id>
  local source
  source="$(reader_source "$3")" || return 1
  [ "${source}" = "$2" ] || { echo "FAIL: $1: BFromA's live rule names '${source}', not ${2}" >&2; return 1; }
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
A0="$(recorded_group SgA)"
B="$(recorded_group SgB)"
check_readers "phase 1" "${A0}" "${B}"

echo "==> Phase 2: --recreate-via-cc-api SgA"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --recreate-via-cc-api SgA --yes
[ "$(state_field '.resources.SgA.provisionedBy // "sdk"')" = "cc-api" ] || {
  echo "FAIL: phase 2: SgA is not recorded on Cloud Control" >&2; exit 1; }
A1="$(recorded_group SgA)"
[ "${A1}" != "${A0}" ] || { echo "FAIL: phase 2: SgA kept ${A0}" >&2; exit 1; }
assert_gone "phase 2: the old group ${A0} survived" \
  aws ec2 describe-security-groups --group-ids "${A0}" --region "${REGION}"
check_readers "phase 2" "${A1}" "${B}"

echo "==> Phase 3: --recreate-via-sdk-provider SgA creates the new group first"
RC=0
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --recreate-via-sdk-provider SgA --resource-timeout AWS::EC2::SecurityGroup=10m --yes \
  >"${LOG_DIR}/phase3.log" 2>&1 || RC=$?
cat "${LOG_DIR}/phase3.log" >&2
[ "${RC}" = "0" ] || {
  echo "FAIL: phase 3: the recreate exited ${RC} (go-to-k/cdkd#9133: it deleted SgA first, which BFromA blocks)" >&2
  exit 1
}
# Sentinel: the recreate's own banner proves the log was read, so the absence check is not vacuous.
grep -q 'recreate-via-sdk-provider will destroy + recreate' "${LOG_DIR}/phase3.log" || {
  echo "FAIL: phase 3: no recreate line in the deploy output — the wording drifted" >&2; exit 1; }
grep -q "Old SgA (${A1}) is deleted after the rest of the deploy succeeds" "${LOG_DIR}/phase3.log" || {
  echo "FAIL: phase 3: the old group was not deleted after the create" >&2; exit 1; }
if grep -q 'before recreate' "${LOG_DIR}/phase3.log"; then
  echo "FAIL: phase 3: the recreate deleted SgA first (go-to-k/cdkd#9133)" >&2; exit 1
fi
[ "$(state_field '.resources.SgA.provisionedBy // "sdk"')" = "sdk" ] || {
  echo "FAIL: phase 3: SgA is not recorded on the SDK provider" >&2; exit 1; }
A2="$(recorded_group SgA)"
[ "${A2}" != "${A1}" ] || { echo "FAIL: phase 3: SgA kept ${A1}" >&2; exit 1; }
assert_gone "phase 3: the Cloud Control group ${A1} survived" \
  aws ec2 describe-security-groups --group-ids "${A1}" --region "${REGION}"
check_readers "phase 3" "${A2}" "${B}"
WANT="$(expected_name)"
[ -n "${WANT}" ] || { echo "FAIL: phase 3: empty expected name" >&2; exit 1; }
LIVE="$(aws ec2 describe-security-groups --group-ids "${A2}" --region "${REGION}" \
  --query 'SecurityGroups[0].GroupName' --output text)"
[ "${LIVE}" = "${WANT}" ] || {
  echo "FAIL: phase 3: ${A2} is named '${LIVE}', not the recorded generation's '${WANT}'" >&2; exit 1; }
echo "    OK: ${A2} created first under its next generated name, BFromA moved to it, ${A1} deleted"

echo "==> Phase 4: drift is clean"
RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || RC=$?
[ "${RC}" = "0" ] || { echo "FAIL: phase 4: cdkd drift exited ${RC}, want 0" >&2; exit 1; }

echo "==> Phase 5: destroy"
VPC_ID="$(state_field '.resources.Vpc.physicalId // ""')"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for gid in "${A2}" "${B}"; do
  assert_gone "group ${gid} still exists after destroy" \
    aws ec2 describe-security-groups --group-ids "${gid}" --region "${REGION}"
done
case "${VPC_ID}" in vpc-?*) assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}" ;; esac
LEFT="$(fixture_vpcs)"
[ -z "${LEFT}" ] || { echo "FAIL: VPCs of this fixture left after destroy: ${LEFT}" >&2; exit 1; }
assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
echo ""
echo "[verify] PASS — --recreate-via-sdk-provider creates an un-named security group first while a sibling rule reads it, and deletes the Cloud Control one after"
