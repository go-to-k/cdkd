#!/usr/bin/env bash
# verify.sh -- cdkd Cloud Control read-only block removals (issue #8797).
# A Cloud Control `remove` of a top-level block whose schema holds a read-only
# member drags that member, and Cloud Control refuses the patch. Phase 2
# removes a measured RESET block (Lightsail instance Hardware: the extra disk
# is detached, the ports stay) and a measured KEPT one (Customer Profiles
# RuleBasedMatching: no op, matching stays enabled). Phase 3 removes an
# UNMEASURED block whose read-only member the record holds (AgentCore harness
# Memory with a managed memory ARN): refused at plan, AWS untouched.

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

STACK="CdkdCcReadOnlyBlockRemovalsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
INSTANCE="cdkd-rorb-instance"
DISK="cdkd-rorb-disk"
DOMAIN="cdkd_rorb_domain"
HARNESS_NAME="cdkd_rorb_harness"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="$(mktemp)"
MEMORY_ID=""

harness_id() {
  aws bedrock-agentcore-control list-harnesses --region "${REGION}" \
    --query "harnesses[?harnessName=='${HARNESS_NAME}'].harnessId | [0]" --output text 2>/dev/null
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws lightsail delete-instance --instance-name "${INSTANCE}" --region "${REGION}" >/dev/null 2>&1 || true
  for _ in $(seq 1 24); do
    gone_probe aws lightsail get-instance --instance-name "${INSTANCE}" --region "${REGION}" 2>/dev/null && break
    sleep 5
  done
  aws lightsail delete-disk --disk-name "${DISK}" --region "${REGION}" >/dev/null 2>&1 || true
  aws customer-profiles delete-domain --domain-name "${DOMAIN}" --region "${REGION}" >/dev/null 2>&1 || true
  case "${HARNESS_NAME}" in
    cdkd_rorb_?*)
      local id
      id="$(harness_id)"
      if [ -n "${id}" ] && [ "${id}" != "None" ]; then
        aws bedrock-agentcore-control delete-harness --harness-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
      fi
      ;;
    *) echo "WARN: teardown sweep refused for harness '${HARNESS_NAME}'" >&2 ;;
  esac
  if [ -n "${MEMORY_ID}" ]; then
    aws bedrock-agentcore-control delete-memory --memory-id "${MEMORY_ID}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  # The execution role's generated name starts with the stack name.
  local role
  for role in $(aws iam list-roles --query "Roles[?starts_with(RoleName, 'CdkdCcReadOnlyBlockRemova')].RoleName" --output text 2>/dev/null); do
    case "${role}" in
      CdkdCcReadOnlyBlockRemova?*)
        for p in $(aws iam list-role-policies --role-name "${role}" --query 'PolicyNames' --output text 2>/dev/null); do
          aws iam delete-role-policy --role-name "${role}" --policy-name "${p}" >/dev/null 2>&1 || true
        done
        aws iam delete-role --role-name "${role}" >/dev/null 2>&1 || true
        ;;
      *) echo "WARN: teardown sweep refused for role '${role}'" >&2 ;;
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

deploy() { # usage: deploy <phase>
  RORB_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
ports() {
  aws lightsail get-instance --instance-name "${INSTANCE}" --region "${REGION}" \
    --query 'instance.networking.ports[].fromPort' --output json | jq -c 'sort'
}
disk_attached() {
  aws lightsail get-disk --disk-name "${DISK}" --region "${REGION}" --query 'disk.isAttached' --output text
}
matching_enabled() {
  aws customer-profiles get-domain --domain-name "${DOMAIN}" --region "${REGION}" \
    --query 'RuleBasedMatching.Enabled' --output text
}
harness_read() {
  aws bedrock-agentcore-control get-harness --harness-id "$(harness_id)" --region "${REGION}" --output json
}

echo "==> Phase 1: deploy with Hardware, RuleBasedMatching and the harness Memory declared"
deploy 1 2>&1 | tee "${LOG}"
STATE="$(state_json)"
for id in Instance Domain Harness; do
  BY="$(jq -r --arg id "${id}" '.resources[$id].provisionedBy // "<absent>"' <<<"${STATE}")"
  [ "${BY}" = "cc-api" ] || { echo "FAIL: ${id} provisionedBy is '${BY}', expected 'cc-api'" >&2; exit 1; }
done
echo "    OK: Instance, Domain and Harness provisioned through Cloud Control"
[ "$(disk_attached)" = "True" ] || { echo "FAIL: ${DISK} is not attached after phase 1" >&2; exit 1; }
[ "$(ports)" = "[22,443]" ] || { echo "FAIL: ports after phase 1 are $(ports), expected [22,443]" >&2; exit 1; }
[ "$(matching_enabled)" = "True" ] || { echo "FAIL: rule-based matching is not enabled after phase 1" >&2; exit 1; }
# The proof the phase 3 refusal rests on: the record's read model holds the
# read-only managed memory ARN.
MEMORY_ARN="$(jq -r '.resources.Harness.observedProperties.Memory.ManagedMemoryConfiguration.Arn // empty' <<<"${STATE}")"
[ -n "${MEMORY_ARN}" ] || { echo "FAIL: the Harness record's observed Memory holds no managed memory ARN" >&2; exit 1; }
MEMORY_ID="${MEMORY_ARN##*/}"
HARNESS_BEFORE="$(harness_read | jq -c '.harness | {v: .harnessVersion, m: .memory}')"
echo "    OK: disk attached, ports [22,443], matching enabled, managed memory ${MEMORY_ID} recorded"

echo "==> Phase 2: remove Hardware (measured reset) and RuleBasedMatching (measured kept)"
deploy 2 2>&1 | tee "${LOG}"
DETACHED=""
for _ in $(seq 1 24); do
  if [ "$(disk_attached)" = "False" ]; then DETACHED=1; break; fi
  sleep 5
done
[ -n "${DETACHED}" ] || { echo "FAIL: ${DISK} is still attached after the Hardware removal" >&2; exit 1; }
[ "$(ports)" = "[22,443]" ] || { echo "FAIL: ports after the Hardware removal are $(ports), expected [22,443]" >&2; exit 1; }
echo "    OK: Hardware removal detached the extra disk and left the ports"
[ "$(matching_enabled)" = "True" ] || { echo "FAIL: rule-based matching changed after its removal; CloudFormation keeps it" >&2; exit 1; }
echo "    OK: RuleBasedMatching removal kept matching enabled"
STATE="$(state_json)"
if ! jq -e '(.resources.Instance.properties | has("Hardware") | not) and
    (.resources.Domain.properties | has("RuleBasedMatching") | not) and
    .resources.Instance.provisionedBy == "cc-api" and .resources.Domain.provisionedBy == "cc-api"' \
  >/dev/null <<<"${STATE}"; then
  echo "FAIL: phase 2 record still names a removed block or left Cloud Control" >&2
  exit 1
fi
echo "    OK: the record follows the template"

echo "==> Phase 3: remove the harness Memory (unmeasured, read-only ARN held): refused at plan"
set +e
deploy 3 >"${LOG}" 2>&1
RC=$?
set -e
cat "${LOG}"
[ "${RC}" != "0" ] || { echo "FAIL: phase 3 deploy exited 0; the Memory removal was not refused" >&2; exit 1; }
for needle in "Refusing to deploy" "No resource was changed" \
  "Cloud Control would also remove the read-only Memory.ManagedMemoryConfiguration.Arn"; do
  grep -qF "${needle}" "${LOG}" || { echo "FAIL: phase 3 output lacks '${needle}'" >&2; exit 1; }
done
HARNESS_AFTER="$(harness_read | jq -c '.harness | {v: .harnessVersion, m: .memory}')"
[ "${HARNESS_AFTER}" = "${HARNESS_BEFORE}" ] || {
  echo "FAIL: the harness changed after the refusal: ${HARNESS_BEFORE} -> ${HARNESS_AFTER}" >&2
  exit 1
}
STATE="$(state_json)"
jq -e '.resources.Harness.properties.Memory.ManagedMemoryConfiguration.EventExpiryDuration == 30' >/dev/null <<<"${STATE}" || {
  echo "FAIL: the Harness record lost its Memory after the refused deploy" >&2
  exit 1
}
echo "    OK: refused at plan with the cause; harness and record untouched"

echo "==> Destroy"
RORB_PHASE=2 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws lightsail get-instance --instance-name "${INSTANCE}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: instance ${INSTANCE} still exists after destroy" >&2; exit 1; }
assert_gone "disk ${DISK} still exists after destroy" aws lightsail get-disk --disk-name "${DISK}" --region "${REGION}"
assert_gone "domain ${DOMAIN} still exists after destroy" aws customer-profiles get-domain --domain-name "${DOMAIN}" --region "${REGION}"
HID="$(harness_id)"
if [ -n "${HID}" ] && [ "${HID}" != "None" ]; then
  echo "FAIL: harness ${HARNESS_NAME} (${HID}) still listed after destroy" >&2
  exit 1
fi
GONE=""
for _ in $(seq 1 36); do
  if gone_probe aws bedrock-agentcore-control get-memory --memory-id "${MEMORY_ID}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: managed memory ${MEMORY_ID} still exists after destroy" >&2; exit 1; }
echo "    OK: instance, disk, domain, harness and its managed memory gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
trap - EXIT INT TERM
rm -f "${LOG}"
echo ""
echo "[verify] PASS -- cc-read-only-block-removals"
