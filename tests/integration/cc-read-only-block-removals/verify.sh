#!/usr/bin/env bash

set -euo pipefail

# Mask account ids in ARNs, on stderr too: AWS CLI errors quote the ARN they were given.
mask() { sed -E 's/:[0-9]{12}:/:<ACCOUNT_ID>:/g'; }
exec 2> >(mask >&2)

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

STACK="CdkdCcReadOnlyBlockRemovalsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
INSTANCE="cdkd-rorb-instance"
DISK="cdkd-rorb-disk"
DOMAIN="cdkd_rorb_domain"
HARNESS_NAME="cdkd_rorb_harness"
RB_HARNESS_NAME="cdkd_rorb_rb_harness"
ROLE="cdkd-rorb-harness-role"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG=""
MEMORY_ID=""
RB_MEMORY_ID=""
HID=""
RB_HID=""
RUNTIME_IDS=""


harness_id() { # usage: harness_id [name]
  local out name="${1:-${HARNESS_NAME}}"
  out="$(aws bedrock-agentcore-control list-harnesses --region "${REGION}" --output json)" || return 1
  jq -r --arg n "${name}" '[.harnesses[] | select(.harnessName == $n) | .harnessId][0] // empty' <<<"${out}"
}

wait_for() {
  local desc="$1" want="$2" got=""
  shift 2
  for _ in $(seq 1 24); do
    got="$("$@")"
    [ "${got}" = "${want}" ] && return 0
    sleep 5
  done
  echo "FAIL: ${desc}: got '$(mask <<<"${got}")', expected '${want}'" >&2
  exit 1
}

# AgentCore names a harness's log group after its runtime id, and keeps it after the harness is deleted.
runtime_id() { # usage: runtime_id <harness id>
  aws bedrock-agentcore-control get-harness --harness-id "$1" --region "${REGION}" --output json |
    jq -r '.harness.environment.agentCoreRuntimeEnvironment.agentRuntimeId // empty'
}
delete_harness_logs() {
  local id
  for id in $(tr ' ' '\n' <<<"${RUNTIME_IDS}" | sort -u); do
    aws logs delete-log-group --log-group-name "/aws/bedrock-agentcore/runtimes/${id}-DEFAULT" \
      --region "${REGION}" >/dev/null 2>&1
  done
}

# Delete only what this stack's state records or this run read, never by fixed name alone.
cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${LOG}" ] && rm -f "${LOG}"
  local st instance disk domain role harnesses mems i out id mem
  st="$(aws s3 cp "s3://${STATE_BUCKET:-}/${STATE_KEY}" - 2>/dev/null)"
  owned() { jq -r --arg id "$1" '.resources[$id].physicalId // empty' <<<"${st}" 2>/dev/null; }
  instance="$(owned Instance)"
  disk="$(owned ExtraDisk)"
  domain="$(owned Domain)"
  role="$(owned HarnessRoleB55BF37F)"
  harnesses=""
  for id in "$(owned Harness)" "$(owned RollbackHarness)"; do
    [ -n "${id}" ] || continue
    harnesses="${harnesses} ${id##*/}"
    RUNTIME_IDS="${RUNTIME_IDS} $(runtime_id "${id##*/}" 2>/dev/null)"
  done
  mems="${MEMORY_ID} ${RB_MEMORY_ID} $(jq -r '[.resources.Harness, .resources.RollbackHarness]
    | map(.observedProperties.Memory.ManagedMemoryConfiguration.Arn // empty) | map(split("/") | last) | join(" ")' \
    <<<"${st}" 2>/dev/null)"
  [ -n "${st}" ] && [ -f "${LOCAL_DIST}" ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  [ -n "${instance}" ] && aws lightsail delete-instance --instance-name "${instance}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${disk}" ]; then
    # An attached disk cannot be deleted; retry while the instance goes away.
    for i in $(seq 1 18); do
      out="$(aws lightsail delete-disk --disk-name "${disk}" --region "${REGION}" 2>&1)" && break
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && break
      sleep 10
    done
    for i in $(seq 1 18); do
      out="$(aws lightsail get-disk --disk-name "${disk}" --region "${REGION}" 2>&1)" || break
      sleep 10
    done
  fi
  [ -n "${domain}" ] && aws customer-profiles delete-domain --domain-name "${domain}" --region "${REGION}" >/dev/null 2>&1
  for id in $(tr ' ' '\n' <<<"${harnesses}" | sort -u); do
    mem="$(aws bedrock-agentcore-control get-harness --harness-id "${id}" --region "${REGION}" \
      --query 'harness.memory.managedMemoryConfiguration.arn' --output text 2>/dev/null)"
    [ -n "${mem}" ] && [ "${mem}" != "None" ] && mems="${mems} ${mem##*/}"
    aws bedrock-agentcore-control delete-harness --harness-id "${id}" --region "${REGION}" >/dev/null 2>&1
    # Wait for the delete, so a rerun's create does not meet a harness still deleting.
    for i in $(seq 1 24); do
      out="$(aws bedrock-agentcore-control get-harness --harness-id "${id}" --region "${REGION}" 2>&1)" || break
      sleep 5
    done
  done
  delete_harness_logs
  for mem in $(tr ' ' '\n' <<<"${mems}" | sort -u); do
    aws bedrock-agentcore-control delete-memory --memory-id "${mem}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${role}" ]; then
    for p in $(aws iam list-role-policies --role-name "${role}" --query 'PolicyNames' --output text 2>/dev/null); do
      aws iam delete-role-policy --role-name "${role}" --policy-name "${p}" >/dev/null 2>&1
    done
    aws iam delete-role --role-name "${role}" >/dev/null 2>&1
  fi
  if [ -n "${st}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  set -eu
}
[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
# Set the traps only after the preflight checks, so an early exit never runs the cleanup.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
echo "==> Pre-run cleanup"; cleanup
LOG="$(mktemp)"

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
# An empty or `None` creation time on both reads would hide a re-create.
created_at() { # usage: created_at <description> aws ...
  local desc="$1" out
  shift
  out="$("$@")" || { echo "FAIL: reading the creation time of ${desc} failed" >&2; return 1; }
  if [ -z "${out}" ] || [ "${out}" = "None" ]; then
    echo "FAIL: the creation time of ${desc} read empty" >&2
    return 1
  fi
  printf '%s' "${out}"
}
identities() {
  local instance disk domain
  instance="$(created_at "instance ${INSTANCE}" aws lightsail get-instance --instance-name "${INSTANCE}" --region "${REGION}" --query 'instance.createdAt' --output text)" || exit 1
  disk="$(created_at "disk ${DISK}" aws lightsail get-disk --disk-name "${DISK}" --region "${REGION}" --query 'disk.createdAt' --output text)" || exit 1
  domain="$(created_at "domain ${DOMAIN}" aws customer-profiles get-domain --domain-name "${DOMAIN}" --region "${REGION}" --query 'CreatedAt' --output text)" || exit 1
  printf '%s %s %s\n' "${instance}" "${disk}" "${domain}"
}
harness_read() {
  aws bedrock-agentcore-control get-harness --harness-id "${HID}" --region "${REGION}" --output json
}

echo "==> Phase 1: deploy with Hardware, RuleBasedMatching and the harness Memory declared"
deploy 1 2>&1 | tee "${LOG}" | mask
STATE="$(state_json)"
for id in Instance Domain Harness; do
  BY="$(jq -r --arg id "${id}" '.resources[$id].provisionedBy // "<absent>"' <<<"${STATE}")"
  [ "${BY}" = "cc-api" ] || { echo "FAIL: ${id} provisionedBy is '${BY}', expected 'cc-api'" >&2; exit 1; }
done
echo "    OK: Instance, Domain and Harness provisioned through Cloud Control"
ROLE_ID="$(jq -r '.resources.HarnessRoleB55BF37F.physicalId // empty' <<<"${STATE}")"
[ "${ROLE_ID}" = "${ROLE}" ] || { echo "FAIL: the harness role is '${ROLE_ID}', expected '${ROLE}' (the cleanup sweeps that name)" >&2; exit 1; }
HID="$(jq -r '.resources.Harness.physicalId // empty' <<<"${STATE}")"
HID="${HID##*/}"
[ -n "${HID}" ] && [ "$(harness_id)" = "${HID}" ] ||
  { echo "FAIL: harness ${HARNESS_NAME} is not the one the record holds ('${HID}')" >&2; exit 1; }
RUNTIME_ID="$(runtime_id "${HID}")"
[ -n "${RUNTIME_ID}" ] || { echo "FAIL: harness ${HID} reports no runtime id" >&2; exit 1; }
RUNTIME_IDS="${RUNTIME_ID}"
wait_for "disk attached after phase 1" True disk_attached
wait_for "ports after phase 1" '[22,443]' ports
wait_for "rule-based matching after phase 1" True matching_enabled
MEMORY_ARN="$(jq -r '.resources.Harness.observedProperties.Memory.ManagedMemoryConfiguration.Arn // empty' <<<"${STATE}")"
[ -n "${MEMORY_ARN}" ] || { echo "FAIL: the Harness record's observed Memory holds no managed memory ARN" >&2; exit 1; }
MEMORY_ID="${MEMORY_ARN##*/}"
IDS_BEFORE="$(identities)" || exit 1
echo "    OK: disk attached, ports [22,443], matching enabled, managed memory ${MEMORY_ID} recorded"

echo "==> Phase 2: remove Hardware (measured reset) and RuleBasedMatching (measured kept)"
deploy 2 2>&1 | tee "${LOG}" | mask
wait_for "disk attachment after the Hardware removal" False disk_attached
wait_for "ports after the Hardware removal" '[22,443]' ports
echo "    OK: Hardware removal detached the extra disk and left the ports"
[ "$(matching_enabled)" = "True" ] || { echo "FAIL: rule-based matching changed after its removal; CloudFormation keeps it" >&2; exit 1; }
echo "    OK: RuleBasedMatching removal kept matching enabled"
IDS_AFTER="$(identities)" || exit 1
[ "${IDS_AFTER}" = "${IDS_BEFORE}" ] || {
  echo "FAIL: a resource was re-created by phase 2: ${IDS_BEFORE} -> ${IDS_AFTER}" >&2
  exit 1
}
echo "    OK: instance, disk and domain updated in place"
STATE="$(state_json)"
if ! jq -e '(.resources.Instance.properties | has("Hardware") | not) and
    (.resources.Domain.properties | has("RuleBasedMatching") | not) and
    .resources.Instance.provisionedBy == "cc-api" and .resources.Domain.provisionedBy == "cc-api"' \
  >/dev/null <<<"${STATE}"; then
  echo "FAIL: phase 2 record still names a removed block or left Cloud Control" >&2
  exit 1
fi
echo "    OK: the record follows the template"
# Require a captured read model: without one, both checks below pass.
jq -e '.resources.Instance | (.observedCaptureMissed != true) and (.observedProperties | type == "object")' >/dev/null <<<"${STATE}" || {
  echo "FAIL: the Instance record holds no read model after phase 2" >&2
  exit 1
}
OBSERVED_HARDWARE="$(jq -c '.resources.Instance.observedProperties.Hardware // "<absent>"' <<<"${STATE}")"
echo "    read model Hardware after the removal: ${OBSERVED_HARDWARE}"
jq -e '(.resources.Instance.observedProperties.Hardware.Disks // []) == []' >/dev/null <<<"${STATE}" || {
  echo "FAIL: the read model's Hardware after the removal is not the measured { Disks: [] } shape: ${OBSERVED_HARDWARE}" >&2
  exit 1
}
jq -e '.resources.Instance | has("ccRemovalShownKeys") | not' >/dev/null <<<"${STATE}" || {
  echo "FAIL: the Instance record names a removal the read already shows applied: $(jq -c '.resources.Instance.ccRemovalShownKeys' <<<"${STATE}")" >&2
  exit 1
}
HARNESS_BEFORE="$(harness_read | jq -cS '.harness | {v: .harnessVersion, m: .memory, s: .status}')"

echo "==> Phase 3: remove the harness Memory (measured kept): deployed, AWS keeps it"
deploy 3 2>&1 | tee "${LOG}" | mask
HARNESS_AFTER="$(harness_read | jq -cS '.harness | {v: .harnessVersion, m: .memory, s: .status}')"
[ "${HARNESS_AFTER}" = "${HARNESS_BEFORE}" ] || {
  echo "FAIL: the harness changed; CloudFormation keeps it: $(mask <<<"${HARNESS_BEFORE}") -> $(mask <<<"${HARNESS_AFTER}")" >&2
  exit 1
}
jq -e --arg arn "${MEMORY_ARN}" '.s == "READY" and .m.managedMemoryConfiguration.arn == $arn' >/dev/null <<<"${HARNESS_AFTER}" || {
  echo "FAIL: the harness is not READY with managed memory ${MEMORY_ID}: $(mask <<<"${HARNESS_AFTER}")" >&2
  exit 1
}
state_json | jq -e '.resources.Harness | .provisionedBy == "cc-api" and (.properties | has("Memory") | not)' >/dev/null || {
  echo "FAIL: the Harness record still names Memory or left Cloud Control" >&2
  exit 1
}
echo "    OK: the removal deployed, the harness kept its managed memory, the record follows the template"

echo "==> Phase 4: add the rollback harness Memory beside a failing queue: the rollback leaves it in AWS"
RB_HID="$(state_json | jq -r '.resources.RollbackHarness.physicalId // empty')" || exit 1
RB_HID="${RB_HID##*/}"
[ -n "${RB_HID}" ] && [ "$(harness_id "${RB_HARNESS_NAME}")" = "${RB_HID}" ] ||
  { echo "FAIL: harness ${RB_HARNESS_NAME} is not the one the record holds ('${RB_HID}')" >&2; exit 1; }
RUNTIME_ID="$(runtime_id "${RB_HID}")"
[ -n "${RUNTIME_ID}" ] || { echo "FAIL: harness ${RB_HID} reports no runtime id" >&2; exit 1; }
RUNTIME_IDS="${RUNTIME_IDS} ${RUNTIME_ID}"
set +e
deploy 4 >"${LOG}" 2>&1
RC=$?
set -e
mask <"${LOG}"
[ "${RC}" != "0" ] || { echo "FAIL: phase 4 deploy exited 0; the failing queue did not fail" >&2; exit 1; }
for needle in "FailingQueue (AWS::SQS::Queue): the failed CREATE recorded no physical id" \
  "RollbackHarness restored successfully"; do
  grep -qF "${needle}" "${LOG}" || { echo "FAIL: phase 4 output lacks '${needle}'" >&2; exit 1; }
done
RB_READ="$(aws bedrock-agentcore-control get-harness --harness-id "${RB_HID}" --region "${REGION}" --output json 2>&1)" || {
  echo "FAIL: reading harness ${RB_HID} failed: $(mask <<<"${RB_READ}")" >&2
  exit 1
}
RB_MEMORY_ARN="$(jq -r '.harness.memory.managedMemoryConfiguration.arn // empty' <<<"${RB_READ}")"
RB_MEMORY_ID="${RB_MEMORY_ARN##*/}"
[ -n "${RB_MEMORY_ARN}" ] || { echo "FAIL: the rollback harness holds no managed memory after the rollback" >&2; exit 1; }
state_json | jq -e '(.resources.RollbackHarness | .provisionedBy == "cc-api" and (.properties | has("Memory") | not)) and
    (.resources | has("FailingQueue") | not)' >/dev/null || {
  echo "FAIL: the RollbackHarness record is not the one before the failed deploy, or the queue was recorded" >&2
  exit 1
}
echo "    OK: harness restored, managed memory ${RB_MEMORY_ID} left in AWS as CloudFormation leaves it"

echo "==> Destroy"
[ "$(state_json | jq -r '.resources.BuiltInObjectType.physicalId')" = "${DOMAIN}|_order" ] ||
  { echo "FAIL: the built-in object type is not recorded as ${DOMAIN}|_order" >&2; exit 1; }
RORB_PHASE=2 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${LOG}" | mask
grep -qF "_order is built in to Amazon Connect Customer Profiles" "${LOG}" ||
  { echo "FAIL: destroy did not report the built-in object type (go-to-k/cdkd#8953)" >&2; exit 1; }

GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws lightsail get-instance --instance-name "${INSTANCE}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: instance ${INSTANCE} still exists after destroy" >&2; exit 1; }
GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws lightsail get-disk --disk-name "${DISK}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: disk ${DISK} still exists after destroy" >&2; exit 1; }
assert_gone "domain ${DOMAIN} still exists after destroy" aws customer-profiles get-domain --domain-name "${DOMAIN}" --region "${REGION}"
GONE=""
for _ in $(seq 1 36); do
  if gone_probe aws bedrock-agentcore-control get-harness --harness-id "${HID}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: harness ${HID} still exists after destroy" >&2; exit 1; }
GONE=""
for _ in $(seq 1 36); do
  if gone_probe aws bedrock-agentcore-control get-memory --memory-id "${MEMORY_ID}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: managed memory ${MEMORY_ID} still exists after destroy" >&2; exit 1; }
GONE=""
for _ in $(seq 1 36); do
  if gone_probe aws bedrock-agentcore-control get-harness --harness-id "${RB_HID}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: harness ${RB_HID} still exists after destroy" >&2; exit 1; }
GONE=""
for _ in $(seq 1 36); do
  if gone_probe aws bedrock-agentcore-control get-memory --memory-id "${RB_MEMORY_ID}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -z "${GONE}" ] && { echo "FAIL: managed memory ${RB_MEMORY_ID} still exists after destroy" >&2; exit 1; }
assert_gone "role ${ROLE} still exists after destroy" aws iam get-role --role-name "${ROLE}"
echo "    OK: instance, disk, domain, both harnesses, their managed memories and role gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
# The groups may never have been written, so a refused delete is judged by the read below.
set +e; delete_harness_logs; set -e
for id in ${RUNTIME_IDS}; do
  LEFT="$(aws logs describe-log-groups --log-group-name-prefix "/aws/bedrock-agentcore/runtimes/${id}" \
    --region "${REGION}" --query 'length(logGroups)' --output text)"
  [ "${LEFT}" = "0" ] || { echo "FAIL: ${LEFT} log group(s) of runtime ${id} remain" >&2; exit 1; }
done
trap - EXIT INT TERM
rm -f "${LOG}"
echo ""
echo "[verify] PASS -- cc-read-only-block-removals"
