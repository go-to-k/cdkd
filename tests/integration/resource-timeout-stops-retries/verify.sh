#!/usr/bin/env bash
# verify.sh -- `--resource-timeout` stops the retries of the delete it timed
# out (issue #8836).
#
# A security group delete AWS refuses with DependencyViolation (another group
# references it) is retryable, so cdkd's retry loops re-sent it. Before the fix
# the per-resource timeout fired and was reported, but the engine's retry loop,
# the destroy runner's loop and the provider's own loop kept starting new
# attempts behind it: under a 1-minute timeout the run lasted ~16 minutes.
# Phases:
#   1. deploy v1: a VPC (one isolated subnet), the security group `Group` and
#      a topic; an out-of-band group in the VPC references `Group` (premise:
#      a direct DeleteSecurityGroup of `Group` is refused DependencyViolation);
#   2. deploy v2 (`Group` removed) under `--resource-timeout
#      AWS::EC2::SecurityGroup=1m`: it fails, reports the timeout, and ENDS
#      within BOUND_SECONDS (THE DEPLOY ARM); `Group` is still in AWS and state;
#   3. `cdkd destroy` under the same timeout: it fails and ends within
#      BOUND_SECONDS (THE DESTROY ARM); `Group` is still in AWS and state;
#   4. the out-of-band group is deleted; one destroy exits 0 and nothing of
#      this fixture is left.
#
# Required env vars:
#   STATE_BUCKET -- cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   -- defaults to us-east-1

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

STACK="CdkdResourceTimeoutStopsRetriesExample"
REGION="${AWS_REGION:-us-east-1}"
FIXTURE_TAG="resource-timeout-stops-retries"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# 60 s timeout + the one DeleteSecurityGroup in flight when it fires + the
# command's own work (each phase measured ~70 s). Before the fix: ~16 minutes;
# the security group provider's own loop alone, unfixed, runs ~225 s, so the
# bound sits below that.
BOUND_SECONDS=150
TIMEOUT_FLAGS=(--resource-warn-after 'AWS::EC2::SecurityGroup=20s' --resource-timeout 'AWS::EC2::SecurityGroup=1m')
unset CDKD_TEST_UPDATE

# This fixture's VPCs, by tag (one normally; a crashed earlier run may leave more).
fixture_vpcs() { # usage: fixture_vpcs -- ids, one per line, or a hard failure
  aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${FIXTURE_TAG}" \
    --query 'Vpcs[].VpcId' --output text | tr '\t' '\n' | awk 'NF'
}
# This fixture's out-of-band security groups, by tag.
fixture_oob_groups() { # usage: fixture_oob_groups -- ids, one per line, or a hard failure
  aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=tag:cdkd-integ-oob,Values=${FIXTURE_TAG}" \
    --query 'SecurityGroups[].GroupId' --output text | tr '\t' '\n' | awk 'NF'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${CLEANUP_FILES:-}" ] && rm -f ${CLEANUP_FILES}
  for gid in $(fixture_oob_groups 2>/dev/null); do
    case "${gid}" in sg-?*) aws ec2 delete-security-group --group-id "${gid}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
  done
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for vpc in $(fixture_vpcs); do
    case "${vpc}" in
      vpc-?*)
        for gid in $(aws ec2 describe-security-groups --region "${REGION}" \
          --filters "Name=vpc-id,Values=${vpc}" \
          --query "SecurityGroups[?GroupName!='default'].GroupId" --output text 2>/dev/null); do
          case "${gid}" in sg-?*) aws ec2 delete-security-group --group-id "${gid}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
        done
        for subnet in $(aws ec2 describe-subnets --region "${REGION}" \
          --filters "Name=vpc-id,Values=${vpc}" --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
          case "${subnet}" in subnet-?*) aws ec2 delete-subnet --subnet-id "${subnet}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
        done
        for rtb in $(aws ec2 describe-route-tables --region "${REGION}" \
          --filters "Name=vpc-id,Values=${vpc}" \
          --query 'RouteTables[?!(Associations[?Main])].RouteTableId' --output text 2>/dev/null); do
          case "${rtb}" in rtb-?*) aws ec2 delete-route-table --route-table-id "${rtb}" --region "${REGION}" >/dev/null 2>&1 || true ;; esac
        done
        aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" >/dev/null 2>&1 || true ;;
    esac
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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

state_field() { # usage: state_field <jq path>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r "$1"
}
LOG="$(mktemp)"
CLEANUP_FILES="${LOG}"

# Runs one timed-out command and asserts it failed, reported the timeout, and
# ended within BOUND_SECONDS; `Group` stays in AWS and in state.
expect_bounded_failure() { # usage: expect_bounded_failure <phase> <command...>
  local phase="$1" started rc elapsed clean
  shift
  started=$(date +%s)
  set +e
  "$@" 2>&1 | tee "${LOG}"
  rc=${PIPESTATUS[0]}
  set -e
  elapsed=$(( $(date +%s) - started ))
  echo "    ${phase}: exited ${rc} after ${elapsed}s"
  [ "${rc}" != "0" ] || { echo "FAIL: ${phase}: exited 0 while ${GROUP_ID} is still referenced" >&2; exit 1; }
  clean="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG}")"
  # Sentinel: the timeout is what ended the delete, not some other failure.
  grep -q 'timed out after 1m' <<<"${clean}" || {
    echo "FAIL: ${phase}: no 'timed out after 1m' line; the timeout never fired (wording drift?)" >&2; exit 1; }
  # THE ARM: before #8836 the retry loops kept the run going ~16 minutes.
  [ "${elapsed}" -le "${BOUND_SECONDS}" ] || {
    echo "FAIL: ${phase}: ran ${elapsed}s, more than ${BOUND_SECONDS}s, after a 1m --resource-timeout (go-to-k/cdkd#8836: retries kept starting after the timeout)" >&2
    exit 1
  }
  aws ec2 describe-security-groups --region "${REGION}" --group-ids "${GROUP_ID}" --query 'SecurityGroups[0].GroupId' --output text | grep -qx "${GROUP_ID}" || {
    echo "FAIL: ${phase}: ${GROUP_ID} is gone though it was still referenced" >&2; exit 1; }
  [ "$(state_field ".resources[\"${GROUP_LID}\"].physicalId // \"\"")" = "${GROUP_ID}" ] || {
    echo "FAIL: ${phase}: state no longer records ${GROUP_LID} as ${GROUP_ID}" >&2; exit 1; }
}

echo "==> Phase 1: deploy v1, then reference Group from an out-of-band group"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${LOG}"
GROUP_LID="$(state_field '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup") | .key] | if length == 1 then .[0] else "" end')"
[ -n "${GROUP_LID}" ] || { echo "FAIL: phase 1 premise: state does not hold exactly one AWS::EC2::SecurityGroup" >&2; exit 1; }
GROUP_ID="$(state_field ".resources[\"${GROUP_LID}\"].physicalId // \"\"")"
VPC_ID="$(state_field '[.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId] | if length == 1 then .[0] else "" end')"
case "${GROUP_ID}" in sg-?*) ;; *) echo "FAIL: phase 1: Group recorded '${GROUP_ID}'" >&2; exit 1 ;; esac
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: phase 1: the VPC recorded '${VPC_ID}'" >&2; exit 1 ;; esac
OOB_ID="$(aws ec2 create-security-group --region "${REGION}" --vpc-id "${VPC_ID}" \
  --group-name "cdkd-integ-${FIXTURE_TAG}-oob" --description "cdkd integ ${FIXTURE_TAG}: references Group" \
  --tag-specifications "ResourceType=security-group,Tags=[{Key=cdkd-integ-oob,Value=${FIXTURE_TAG}}]" \
  --query 'GroupId' --output text)"
case "${OOB_ID}" in sg-?*) ;; *) echo "FAIL: phase 1 premise: no out-of-band group was created ('${OOB_ID}')" >&2; exit 1 ;; esac
aws ec2 authorize-security-group-ingress --region "${REGION}" --group-id "${OOB_ID}" \
  --ip-permissions "IpProtocol=tcp,FromPort=443,ToPort=443,UserIdGroupPairs=[{GroupId=${GROUP_ID}}]" >/dev/null
# Premise: AWS refuses a direct delete of Group with DependencyViolation.
PROBE="$(aws ec2 delete-security-group --region "${REGION}" --group-id "${GROUP_ID}" 2>&1 >/dev/null || true)"
grep -q 'DependencyViolation' <<<"${PROBE}" || {
  echo "FAIL: phase 1 premise: deleting ${GROUP_ID} was not refused DependencyViolation: ${PROBE}" >&2; exit 1; }
echo "    OK: ${OOB_ID} references ${GROUP_ID}; its delete is refused DependencyViolation"

echo "==> Phase 2: deploy v2 (Group removed) under a 1m timeout ends within ${BOUND_SECONDS}s"
export CDKD_TEST_UPDATE=v2
expect_bounded_failure "phase 2" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "${TIMEOUT_FLAGS[@]}"
unset CDKD_TEST_UPDATE
echo "    OK: the deploy ended at the timeout; Group kept in AWS and state"

echo "==> Phase 3: destroy under a 1m timeout ends within ${BOUND_SECONDS}s"
expect_bounded_failure "phase 3" node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force "${TIMEOUT_FLAGS[@]}"
echo "    OK: the destroy ended at the timeout; Group kept in AWS and state"

echo "==> Phase 4: without the reference, one destroy removes everything"
aws ec2 delete-security-group --region "${REGION}" --group-id "${OOB_ID}"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${LOG}"
DESTROY_RC=${PIPESTATUS[0]}
set -e
[ "${DESTROY_RC}" = "0" ] || { echo "FAIL: phase 4: cdkd destroy exited ${DESTROY_RC}" >&2; exit 1; }
assert_gone "phase 4: Group ${GROUP_ID} still exists" \
  aws ec2 describe-security-groups --group-ids "${GROUP_ID}" --region "${REGION}"
assert_gone "phase 4: VPC ${VPC_ID} still exists" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "state file of ${STACK} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
LEFT="$(fixture_vpcs)"
[ -z "${LEFT}" ] || { echo "FAIL: phase 4: VPCs of this fixture left: ${LEFT}" >&2; exit 1; }
echo "    OK: nothing of this fixture is left"

echo ""
echo "[verify] PASS — --resource-timeout ends a deploy and a destroy whose delete AWS keeps refusing"
