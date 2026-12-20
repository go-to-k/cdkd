#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#8713.
#
# A Dedicated Host (Cloud Control) and an instance placed on it. Once a deploy
# drops the instance's HostId / Affinity (AWS accepts the pair's removal and
# leaves the instance on the host), the two deletes run in parallel, and the
# AWS::EC2::Host handler answers NotFound for a host that still holds the
# instance. Before the fix cdkd dropped the record, the destroy exited 0 and
# the host stayed allocated (and billed).
#
# Phases:
#   1. Deploy the host and the instance on it (HostId, Affinity host).
#   2. Re-create the instance through Cloud Control, as measured (the
#      Affinity / HostId removal is the Cloud Control handler's).
#   3. Deploy CDKD_TEST_PLACEMENT=released: HostId and Affinity removed; the
#      instance stays on the host, and nothing orders the two deletes.
#   4. Destroy: it exits 0, and the host is RELEASED (the re-sent delete
#      waited out the instance's termination), the instance terminated.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail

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

STACK="CdkdCcEc2DedicatedHostDestroyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET is required" >&2
  exit 1
fi
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build cdkd first (${LOCAL_DIST} missing)" >&2; exit 1; }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local hosts instances
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # This stack's hosts by their Name tag, the instances on them first so a
  # release can succeed. Scope guard: never a sweep over an empty or foreign
  # tag value.
  case "${STACK}" in
    CdkdCcEc2DedicatedHost?*)
      instances="$(aws ec2 describe-instances --region "${REGION}" \
        --filters "Name=tag:Name,Values=${STACK}" "Name=instance-state-name,Values=pending,running,stopping,stopped" \
        --query 'Reservations[].Instances[].InstanceId' --output text 2>/dev/null)"
      if [ -n "${instances}" ] && [ "${instances}" != "None" ]; then
        # shellcheck disable=SC2086 # a list of ids
        aws ec2 terminate-instances --region "${REGION}" --instance-ids ${instances} >/dev/null 2>&1
        # shellcheck disable=SC2086
        aws ec2 wait instance-terminated --region "${REGION}" --instance-ids ${instances} >/dev/null 2>&1
      fi
      hosts="$(aws ec2 describe-hosts --region "${REGION}" \
        --filter "Name=tag:Name,Values=${STACK}" "Name=state,Values=available,under-assessment,pending,permanent-failure" \
        --query 'Hosts[].HostId' --output text 2>/dev/null)"
      if [ -n "${hosts}" ] && [ "${hosts}" != "None" ]; then
        echo "    releasing leftover host(s): ${hosts}" >&2
        # shellcheck disable=SC2086
        aws ec2 release-hosts --region "${REGION}" --host-ids ${hosts} >/dev/null 2>&1
      fi
      ;;
    *)
      echo "    WARN: teardown sweep refused a stack scope outside CdkdCcEc2DedicatedHost: '${STACK:-<empty>}'" >&2
      ;;
  esac
  rm -f "${DESTROY_LOG:-/nonexistent}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup

# m5d: the cheapest Dedicated Host family both offered for hosts
# (describe-host-reservation-offerings lists it; c3 is not, and AWS refuses
# its hosts) and with a free host quota in the account (c6gn's quota of 1 stays
# taken by recently released hosts). An x86 family, so the instance runs the
# x86 image; m5d.large is the family's smallest size.
CDKD_TEST_HOST_TYPE="m5d.large"
CDKD_TEST_HOST_FAMILY="${CDKD_TEST_HOST_TYPE%%.*}"
CDKD_TEST_HOST_AZ="$(aws ec2 describe-instance-type-offerings --region "${REGION}" \
  --location-type availability-zone --filters "Name=instance-type,Values=${CDKD_TEST_HOST_TYPE}" \
  --query 'InstanceTypeOfferings[].Location' --output text | tr '\t' '\n' | sort | head -1)"
CDKD_TEST_AMI="$(aws ssm get-parameter --region "${REGION}" \
  --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
  --query 'Parameter.Value' --output text)"
case "${CDKD_TEST_HOST_AZ}" in
  "${REGION}"?*) ;;
  *) echo "FAIL: no Availability Zone of ${REGION} offers ${CDKD_TEST_HOST_TYPE}" >&2; exit 1 ;;
esac
export CDKD_TEST_HOST_AZ CDKD_TEST_AMI CDKD_TEST_HOST_TYPE
DESTROY_LOG="$(mktemp)"

deploy() { # usage: deploy <placement> [flags...]
  local placement="$1"
  shift
  CDKD_TEST_PLACEMENT="${placement}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@" || return
  STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
}

echo "==> Phase 1: a Dedicated Host and an instance placed on it"
PHASE1_LOG="$(mktemp)"
if ! deploy placed >"${PHASE1_LOG}" 2>&1; then
  cat "${PHASE1_LOG}" >&2
  # The Host handler words a quota refusal as "Resource Handler Internal
  # Failure"; name it from AWS's own count of this family's hosts. A host
  # released recently is still listed and still counts against the quota.
  if grep -qE "HostLimitExceeded|Failed to create Host|Resource Handler Internal Failure" "${PHASE1_LOG}"; then
    held="$(aws ec2 describe-hosts --region "${REGION}" \
      --query "length(Hosts[?starts_with(HostProperties.InstanceType || '', '${CDKD_TEST_HOST_FAMILY}.') || HostProperties.InstanceFamily == '${CDKD_TEST_HOST_FAMILY}'])" \
      --output text 2>/dev/null)"
  fi
  if grep -qE "HostLimitExceeded|Failed to create Host|Resource Handler Internal Failure" "${PHASE1_LOG}" && [ "${held:-0}" -ge 1 ] 2>/dev/null; then
    echo "FAIL: HostLimitExceeded: quota for ${CDKD_TEST_HOST_FAMILY} used (${held:-unknown} host(s) of the family listed, recently released ones included: they still count). Pick another family in verify.sh (CDKD_TEST_HOST_TYPE) or wait." >&2
  else
    echo "FAIL: Phase 1 deploy failed (see the log above)" >&2
  fi
  rm -f "${PHASE1_LOG}"
  exit 1
fi
rm -f "${PHASE1_LOG}"
HOST="$(jq -er '.resources.Host.physicalId' <<<"${STATE_JSON}")"
jq -e '.resources.Host.provisionedBy == "cc-api"' <<<"${STATE_JSON}" >/dev/null \
  || { echo "FAIL: premise: the host is not on the Cloud Control route" >&2; exit 1; }

echo "==> Phase 2: the instance re-created through Cloud Control"
deploy placed --recreate-via-cc-api Inst --force-stateful-recreation
INSTANCE="$(jq -er '.resources.Inst.physicalId' <<<"${STATE_JSON}")"
jq -e '.resources.Inst.provisionedBy == "cc-api"' <<<"${STATE_JSON}" >/dev/null \
  || { echo "FAIL: premise: the instance is not on the Cloud Control route" >&2; exit 1; }

echo "==> Phase 3: HostId and Affinity removed; the instance stays on the host"
deploy released
on_host="$(aws ec2 describe-hosts --region "${REGION}" --host-ids "${HOST}" \
  --query 'Hosts[0].Instances[].InstanceId' --output text)"
[ "${on_host}" = "${INSTANCE}" ] \
  || { echo "FAIL: premise: ${HOST} holds '${on_host}', not ${INSTANCE}" >&2; exit 1; }

echo "==> Phase 4: destroy releases the host (#8713)"
if ! CDKD_TEST_PLACEMENT=released node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${DESTROY_LOG}" 2>&1; then
  cat "${DESTROY_LOG}" >&2
  echo "FAIL: #8713: the destroy failed (the host's delete was refused while the stack's own instance terminated)" >&2
  exit 1
fi
aws ec2 wait instance-terminated --region "${REGION}" --instance-ids "${INSTANCE}"
host_state="$(aws ec2 describe-hosts --region "${REGION}" --host-ids "${HOST}" \
  --query 'Hosts[0].State' --output text)"
case "${host_state}" in
  released | released-permanent-failure) ;;
  *)
    cat "${DESTROY_LOG}" >&2
    echo "FAIL: #8713: the destroy reported success but host ${HOST} is ${host_state}, still allocated" >&2
    exit 1
    ;;
esac
# The run must have taken the race: the host's delete answered NotFound while
# the instance was still on it, and cdkd sent it again. Otherwise a PASS says
# nothing about #8713.
grep -q "answered NotFound, but Cloud Control still reads" "${DESTROY_LOG}" \
  || { cat "${DESTROY_LOG}" >&2; echo "FAIL: premise (#8713): the host's delete never met the instance still on it (no re-send line); re-run" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DESTROY_LOG}"
echo "[verify] PASS — cc-ec2-dedicated-host-destroy"
