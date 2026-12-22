#!/usr/bin/env bash
# BSD-safe (macOS): no `grep -P`, no `date -d`.

set -euo pipefail

# gone_probe must hard-fail on errors other than not-found; its `aws` guard stops "command not
# found" from reading as gone.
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

# Polls because EC2 Describe* can still report a just-deleted resource. A lint matches the helper
# block above verbatim.
assert_gone_eventually() { # usage: assert_gone_eventually "<leak description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  local attempt=1
  while [ "${attempt}" -le 12 ]; do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 5
    attempt=$((attempt + 1))
  done
  echo "FAIL: ${desc} (still present after 12 probes over ~60s)" >&2
  exit 1
}

cd "$(dirname "$0")"

STACK="CdkdSgCircularExample"
EXPORT_STACK="CdkdSgIngressExportExample"
AMBIGUOUS_STACK="CdkdSgIngressAmbiguousExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
EXPORT_STATE_KEY="cdkd/${EXPORT_STACK}/${REGION}/state.json"
AMBIGUOUS_STATE_KEY="cdkd/${AMBIGUOUS_STACK}/${REGION}/state.json"
STRANGER_STACK="CdkdSgIngressStrangerExample"
STRANGER_PREFIX="cdkd/${STRANGER_STACK}/${REGION}"
SHARED_STACK="CdkdSgIngressSharedExample"
SHARED_PREFIX="cdkd/${SHARED_STACK}/${REGION}"
FIXTURE_TAG_KEY="cdkd:integ-fixture"
FIXTURE_TAG_VALUE="sg-circular-dependency"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

SG_A_ID=""
SG_B_ID=""
VPC_ID=""
EXPORT_SG_A_ID=""
EXPORT_SG_B_ID=""
EXPORT_VPC_ID=""
AMBIG_SG_ID=""
AMBIG_VPC_ID=""
STRANGER_GROUP_ID=""
STRANGER_RULE_ID=""

STATE_TMP_IN=""
STATE_TMP_OUT=""

# `|| return 1`: errexit is cleared inside `$( )`, so a failed probe would read as "no rules".
ingress_rule_ids_json() { # usage: ingress_rule_ids_json <groupId>
  local out
  out="$(aws ec2 describe-security-group-rules \
    --filters "Name=group-id,Values=$1" \
    --region "${REGION}" \
    --output json)" || return 1
  printf '%s' "${out}" | jq -c '[.SecurityGroupRules[] | select(.IsEgress == false) | .SecurityGroupRuleId] | sort'
}

force_cleanup_aws() {
  set +eu
  SWEPT_SGS=$(aws ec2 describe-security-groups \
    --filters "Name=tag:${FIXTURE_TAG_KEY},Values=${FIXTURE_TAG_VALUE}" \
    --region "${REGION}" \
    --query 'SecurityGroups[].GroupId' --output text 2>/dev/null)
  SWEPT_VPCS=$(aws ec2 describe-vpcs \
    --filters "Name=tag:${FIXTURE_TAG_KEY},Values=${FIXTURE_TAG_VALUE}" \
    --region "${REGION}" \
    --query 'Vpcs[].VpcId' --output text 2>/dev/null)
  for SG in "${SG_A_ID}" "${SG_B_ID}" "${EXPORT_SG_A_ID}" "${EXPORT_SG_B_ID}" "${AMBIG_SG_ID}" ${SWEPT_SGS}; do
    [ -z "${SG}" ] && continue
    PERMS=$(aws ec2 describe-security-groups \
      --group-ids "${SG}" \
      --region "${REGION}" \
      --query 'SecurityGroups[0].IpPermissions' --output json 2>/dev/null)
    if [ -n "${PERMS}" ] && [ "${PERMS}" != "null" ] && [ "${PERMS}" != "[]" ]; then
      echo "    [cleanup] revoking ingress on ${SG}"
      aws ec2 revoke-security-group-ingress \
        --group-id "${SG}" \
        --ip-permissions "${PERMS}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  for SG in "${SG_A_ID}" "${SG_B_ID}" "${EXPORT_SG_A_ID}" "${EXPORT_SG_B_ID}" "${AMBIG_SG_ID}" ${SWEPT_SGS}; do
    [ -z "${SG}" ] && continue
    echo "    [cleanup] deleting ${SG}"
    aws ec2 delete-security-group --group-id "${SG}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for VPC in "${VPC_ID}" "${EXPORT_VPC_ID}" "${AMBIG_VPC_ID}" ${SWEPT_VPCS}; do
    [ -z "${VPC}" ] && continue
    echo "    [cleanup] attempting VPC delete ${VPC} (best-effort)"
    aws ec2 delete-vpc --vpc-id "${VPC}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  set -eu
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
    node "${LOCAL_DIST}" state destroy "${EXPORT_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
    # The stranger and shared stacks hold rules on the ambiguity-arm group, so destroy them before
    # the stack that deletes it.
    node "${LOCAL_DIST}" state destroy "${STRANGER_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
    node "${LOCAL_DIST}" state destroy "${SHARED_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
    node "${LOCAL_DIST}" state destroy "${AMBIGUOUS_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  force_cleanup_aws
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${EXPORT_STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${EXPORT_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${AMBIGUOUS_STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${AMBIGUOUS_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    for KEY in state.json lock.json rollback-journal.json; do
      aws s3 rm "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/${KEY}" >/dev/null 2>&1 || true
      aws s3 rm "s3://${STATE_BUCKET}/${SHARED_PREFIX}/${KEY}" >/dev/null 2>&1 || true
    done
  fi
  rm -f "${STATE_TMP_IN:-}" "${STATE_TMP_OUT:-}"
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

echo "==> Phase 0: synth and confirm standalone SecurityGroupIngress resources"
SYNTH_DIR="$(mktemp -d)"
# `cdkd synth` rejects --state-bucket and --region.
node "${LOCAL_DIST}" synth "${STACK}" \
  --output "${SYNTH_DIR}" >/dev/null

TEMPLATE_FILE="${SYNTH_DIR}/${STACK}.template.json"
if [ ! -f "${TEMPLATE_FILE}" ]; then
  TEMPLATE_FILE=$(find "${SYNTH_DIR}" -name '*.template.json' | head -1)
fi
if [ -z "${TEMPLATE_FILE}" ] || [ ! -f "${TEMPLATE_FILE}" ]; then
  echo "FAIL: could not find synthesized template under ${SYNTH_DIR}" >&2
  rm -rf "${SYNTH_DIR}"
  exit 1
fi

INGRESS_COUNT=$(jq '[.Resources | to_entries[] | select(.value.Type == "AWS::EC2::SecurityGroupIngress")] | length' "${TEMPLATE_FILE}")
if [ "${INGRESS_COUNT}" -lt 2 ]; then
  echo "FAIL: expected >= 2 standalone AWS::EC2::SecurityGroupIngress resources, found ${INGRESS_COUNT} — the circular ref is NOT modeled the CFn-safe way" >&2
  jq '.Resources | to_entries[] | {id: .key, type: .value.Type}' "${TEMPLATE_FILE}" >&2
  rm -rf "${SYNTH_DIR}"
  exit 1
fi
echo "    OK: ${INGRESS_COUNT} standalone AWS::EC2::SecurityGroupIngress resources (cycle broken)"

CROSS_REF_COUNT=$(jq '[.Resources | to_entries[]
  | select(.value.Type == "AWS::EC2::SecurityGroupIngress")
  | select(.value.Properties.SourceSecurityGroupId != null)] | length' "${TEMPLATE_FILE}")
if [ "${CROSS_REF_COUNT}" -lt 2 ]; then
  echo "FAIL: expected >= 2 ingress resources with SourceSecurityGroupId (SG-to-SG cross-ref), found ${CROSS_REF_COUNT}" >&2
  jq '.Resources | to_entries[] | select(.value.Type == "AWS::EC2::SecurityGroupIngress") | .value.Properties' "${TEMPLATE_FILE}" >&2
  rm -rf "${SYNTH_DIR}"
  exit 1
fi
echo "    OK: ${CROSS_REF_COUNT} ingress resources carry a SG-to-SG SourceSecurityGroupId (true circular ref)"

INLINE_INGRESS_SGS=$(jq -r '[.Resources | to_entries[]
  | select(.value.Type == "AWS::EC2::SecurityGroup")
  | select((.value.Properties.SecurityGroupIngress // []) | length > 0)
  | .key] | join(", ")' "${TEMPLATE_FILE}")
if [ -n "${INLINE_INGRESS_SGS}" ]; then
  echo "FAIL: SecurityGroup(s) carry a non-empty inline Properties.SecurityGroupIngress: ${INLINE_INGRESS_SGS} — the circular refs must be emitted ONLY as standalone AWS::EC2::SecurityGroupIngress resources, not inline ingress" >&2
  jq '.Resources | to_entries[] | select(.value.Type == "AWS::EC2::SecurityGroup") | {id: .key, ingress: .value.Properties.SecurityGroupIngress}' "${TEMPLATE_FILE}" >&2
  rm -rf "${SYNTH_DIR}"
  exit 1
fi
echo "    OK: zero inline Properties.SecurityGroupIngress on any SecurityGroup (cross-refs are standalone-only)"
rm -rf "${SYNTH_DIR}"

echo "==> Phase 1: deploy with the local binary (DAG builder must NOT see a false cycle)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if ! STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null); then
  echo "FAIL: could not read the state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy (deploy likely failed, or the object is missing)" >&2
  exit 1
fi
if [ -z "${STATE}" ]; then
  echo "FAIL: state file at s3://${STATE_BUCKET}/${STATE_KEY} is EMPTY after deploy" >&2
  exit 1
fi

SG_IDS=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup") | .value.physicalId] | .[]')
SG_A_ID=$(echo "${SG_IDS}" | sed -n '1p')
SG_B_ID=$(echo "${SG_IDS}" | sed -n '2p')
VPC_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::VPC") | .value.physicalId] | first // ""')

if [ -z "${SG_A_ID}" ] || [ -z "${SG_B_ID}" ] || [ "${SG_A_ID}" = "null" ] || [ "${SG_B_ID}" = "null" ]; then
  echo "FAIL: could not resolve both SecurityGroup ids from state (got A='${SG_A_ID}' B='${SG_B_ID}')" >&2
  echo "${STATE}" | jq '.resources | to_entries[] | {id: .key, type: .value.resourceType, physicalId: .value.physicalId}'
  exit 1
fi
echo "    resolved SG-A=${SG_A_ID} SG-B=${SG_B_ID} VPC=${VPC_ID}"

SG_DESC=$(aws ec2 describe-security-groups \
  --group-ids "${SG_A_ID}" "${SG_B_ID}" \
  --region "${REGION}" \
  --query 'SecurityGroups' --output json 2>/dev/null)
if [ -z "${SG_DESC}" ] || [ "${SG_DESC}" = "null" ]; then
  echo "FAIL: DescribeSecurityGroups returned empty for ${SG_A_ID} / ${SG_B_ID}" >&2
  exit 1
fi

FOUND_SGS=$(echo "${SG_DESC}" | jq 'length')
if [ "${FOUND_SGS}" -ne 2 ]; then
  echo "FAIL: expected 2 security groups present after deploy, found ${FOUND_SGS}" >&2
  echo "${SG_DESC}" | jq '[.[].GroupId]'
  exit 1
fi
echo "    OK: both security groups exist on AWS"

A_REFERENCES_B=$(echo "${SG_DESC}" | jq --arg a "${SG_A_ID}" --arg b "${SG_B_ID}" \
  '[.[] | select(.GroupId == $a) | .IpPermissions[].UserIdGroupPairs[].GroupId] | index($b) != null')
B_REFERENCES_A=$(echo "${SG_DESC}" | jq --arg a "${SG_A_ID}" --arg b "${SG_B_ID}" \
  '[.[] | select(.GroupId == $b) | .IpPermissions[].UserIdGroupPairs[].GroupId] | index($a) != null')

if [ "${A_REFERENCES_B}" != "true" ]; then
  echo "FAIL: SG-A (${SG_A_ID}) has no ingress rule referencing SG-B (${SG_B_ID}) — circular ingress not applied" >&2
  echo "${SG_DESC}" | jq --arg a "${SG_A_ID}" '.[] | select(.GroupId == $a) | .IpPermissions'
  exit 1
fi
if [ "${B_REFERENCES_A}" != "true" ]; then
  echo "FAIL: SG-B (${SG_B_ID}) has no ingress rule referencing SG-A (${SG_A_ID}) — circular ingress not applied" >&2
  echo "${SG_DESC}" | jq --arg b "${SG_B_ID}" '.[] | select(.GroupId == $b) | .IpPermissions'
  exit 1
fi
echo "    OK: SG-A ingress references SG-B AND SG-B ingress references SG-A (circular ref is live on AWS)"

# No `jq -e` here: it exits non-zero on a `false` result, which would read as a read failure.
assert_recorded_rule_ids() { # usage: assert_recorded_rule_ids "<state json>" "<label>"
  local state_json="$1"
  local label="$2"
  local rows logical_id rule_id count

  rows=$(printf '%s' "${state_json}" | jq -r '
    .resources | to_entries[]
    | select(.value.resourceType == "AWS::EC2::SecurityGroupIngress")
    | .key + " " + (.value.attributes.Id // "<MISSING>")')

  count=0
  while IFS=' ' read -r logical_id rule_id; do
    [ -z "${logical_id}" ] && continue
    count=$((count + 1))
    case "${rule_id}" in
      sgr-*)
        echo "    OK: ${label} ${logical_id} recorded attributes.Id=${rule_id}"
        ;;
      *)
        echo "FAIL: ${label} ${logical_id} (AWS::EC2::SecurityGroupIngress) has attributes.Id='${rule_id}' — expected the 'sgr-...' security-group rule id AWS returns from AuthorizeSecurityGroupIngress. Without it 'cdkd export' cannot build the CloudFormation import identifier (issue #1761)." >&2
        printf '%s' "${state_json}" | jq '.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroupIngress") | {id: .key, physicalId: .value.physicalId, attributes: .value.attributes}' >&2
        exit 1
        ;;
    esac
  done <<EOF
${rows}
EOF

  if [ "${count}" -lt 2 ]; then
    echo "FAIL: ${label} expected >= 2 AWS::EC2::SecurityGroupIngress rows in state, found ${count} — the assertion above would have passed vacuously" >&2
    exit 1
  fi
}

assert_recorded_rule_ids "${STATE}" "${STACK}"

echo "==> Phase 1b: deploy the export-arm stack (${EXPORT_STACK})"
node "${LOCAL_DIST}" deploy "${EXPORT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if ! EXPORT_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${EXPORT_STATE_KEY}" - 2>/dev/null); then
  echo "FAIL: could not read the state file at s3://${STATE_BUCKET}/${EXPORT_STATE_KEY} after deploy (deploy likely failed, or the object is missing)" >&2
  exit 1
fi
if [ -z "${EXPORT_STATE}" ]; then
  echo "FAIL: state file at s3://${STATE_BUCKET}/${EXPORT_STATE_KEY} is EMPTY after deploy" >&2
  exit 1
fi

EXPORT_SG_IDS=$(echo "${EXPORT_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup") | .value.physicalId] | .[]')
EXPORT_SG_A_ID=$(echo "${EXPORT_SG_IDS}" | sed -n '1p')
EXPORT_SG_B_ID=$(echo "${EXPORT_SG_IDS}" | sed -n '2p')
EXPORT_VPC_ID=$(echo "${EXPORT_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::VPC") | .value.physicalId] | first // ""')
echo "    resolved export SG-A=${EXPORT_SG_A_ID} SG-B=${EXPORT_SG_B_ID} VPC=${EXPORT_VPC_ID}"

assert_recorded_rule_ids "${EXPORT_STATE}" "${EXPORT_STACK}"

echo "==> Phase 1b: cdkd export --dry-run must resolve Id=sgr-... for every ingress row"
if EXPORT_PLAN_RAW=$(node "${LOCAL_DIST}" export "${EXPORT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --dry-run 2>&1); then
  EXPORT_PLAN_EXIT=0
else
  EXPORT_PLAN_EXIT=$?
fi
EXPORT_PLAN=$(printf '%s' "${EXPORT_PLAN_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')

if [ "${EXPORT_PLAN_EXIT}" -ne 0 ]; then
  echo "FAIL: cdkd export --dry-run exited ${EXPORT_PLAN_EXIT} for ${EXPORT_STACK}. If the failure names AWS::EC2::SecurityGroupIngress, cdkd could not resolve the rule's CloudFormation identifier — the state assertion above discriminates: an sgr- shaped attributes.Id there means the PROVIDER recorded it and the gap is the COMPOSITE_PHYSICAL_ID_IDENTIFIERS resolution in src/cli/commands/export/composite-physical-id.ts; a missing or non-sgr Id means the provider did not record it (issue #1761). If the failure names some OTHER type, an unregistered composite identifier is aborting the whole plan before the ingress rows are reached — that is not a #1761 regression. Full output:" >&2
  printf '%s\n' "${EXPORT_PLAN}" >&2
  exit 1
fi

EXPORT_INGRESS_ROWS=$(echo "${EXPORT_STATE}" | jq -r '
  .resources | to_entries[]
  | select(.value.resourceType == "AWS::EC2::SecurityGroupIngress")
  | .key + " " + (.value.attributes.Id // "<MISSING>")')

EXPORT_ASSERTED=0
while IFS=' ' read -r LID RID; do
  [ -z "${LID}" ] && continue
  PLAN_LINE=$(printf '%s\n' "${EXPORT_PLAN}" | grep -F "${LID} (AWS::EC2::SecurityGroupIngress)" || true)
  if [ -z "${PLAN_LINE}" ]; then
    echo "FAIL: cdkd export --dry-run printed no import-plan row for ${LID} (AWS::EC2::SecurityGroupIngress). Full output:" >&2
    printf '%s\n' "${EXPORT_PLAN}" >&2
    exit 1
  fi
  if ! grep -qF "Id=${RID}" <<<"${PLAN_LINE}"; then
    echo "FAIL: import-plan row for ${LID} does not carry the recorded rule id 'Id=${RID}' — got: ${PLAN_LINE}" >&2
    exit 1
  fi
  echo "    OK: export plan resolves ${LID} <- Id=${RID}"
  EXPORT_ASSERTED=$((EXPORT_ASSERTED + 1))
done <<EOF
${EXPORT_INGRESS_ROWS}
EOF

if [ "${EXPORT_ASSERTED}" -lt 2 ]; then
  echo "FAIL: expected to assert >= 2 export-plan ingress rows, asserted ${EXPORT_ASSERTED} — the loop above passed vacuously" >&2
  exit 1
fi

echo "==> Phase 1c: strip attributes.Id from every ingress row (pre-#1761 state shape)"
STATE_TMP_IN="${TMPDIR:-/tmp}/cdkd-1791-state-in.$$.json"
STATE_TMP_OUT="${TMPDIR:-/tmp}/cdkd-1791-state-out.$$.json"
aws s3 cp "s3://${STATE_BUCKET}/${EXPORT_STATE_KEY}" "${STATE_TMP_IN}" --region "${REGION}" >/dev/null

STRIP_CANDIDATES=$(jq '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::EC2::SecurityGroupIngress")
  | select(.value.attributes.Id != null)] | length' "${STATE_TMP_IN}")
if [ "${STRIP_CANDIDATES}" -lt 2 ]; then
  echo "FAIL: expected >= 2 ingress rows carrying attributes.Id to strip, found ${STRIP_CANDIDATES} — the healing assertion below would be vacuous" >&2
  jq '.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroupIngress") | {id: .key, physicalId: .value.physicalId, attributes: .value.attributes}' "${STATE_TMP_IN}" >&2
  exit 1
fi

jq '.resources |= map_values(
  if .resourceType == "AWS::EC2::SecurityGroupIngress"
  then .attributes |= del(.Id)
  else . end)' "${STATE_TMP_IN}" > "${STATE_TMP_OUT}"
aws s3 cp "${STATE_TMP_OUT}" "s3://${STATE_BUCKET}/${EXPORT_STATE_KEY}" --region "${REGION}" >/dev/null
rm -f "${STATE_TMP_IN}" "${STATE_TMP_OUT}"
STATE_TMP_IN=""
STATE_TMP_OUT=""

if ! HEALED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${EXPORT_STATE_KEY}" - 2>/dev/null); then
  echo "FAIL: could not re-read the state file at s3://${STATE_BUCKET}/${EXPORT_STATE_KEY} after the attributes.Id strip" >&2
  exit 1
fi
SURVIVING_IDS=$(printf '%s' "${HEALED_STATE}" | jq '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::EC2::SecurityGroupIngress")
  | select(.value.attributes.Id != null)] | length')
if [ "${SURVIVING_IDS}" -ne 0 ]; then
  echo "FAIL: ${SURVIVING_IDS} ingress row(s) still carry attributes.Id after the strip — the write did not land, so the assertion below would not reach the backfill" >&2
  exit 1
fi
echo "    OK: ${STRIP_CANDIDATES} ingress rows now carry no recorded rule id (pre-#1761 shape)"

echo "==> Phase 1c: cdkd export --dry-run must RECOVER each rule id from AWS"
if EXPORT_HEAL_RAW=$(node "${LOCAL_DIST}" export "${EXPORT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --dry-run 2>&1); then
  EXPORT_HEAL_EXIT=0
else
  EXPORT_HEAL_EXIT=$?
fi
EXPORT_HEAL=$(printf '%s' "${EXPORT_HEAL_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')

if [ "${EXPORT_HEAL_EXIT}" -ne 0 ]; then
  echo "FAIL: cdkd export --dry-run exited ${EXPORT_HEAL_EXIT} for ${EXPORT_STACK} with the rule ids stripped from state. This is the pre-#1791 behavior: the state-only resolve refuses the row and the whole export aborts. If the failure names AWS::EC2::SecurityGroupIngress, the live DescribeSecurityGroupRules backfill did not run or did not find exactly one match. Full output:" >&2
  printf '%s\n' "${EXPORT_HEAL}" >&2
  exit 1
fi

HEAL_ASSERTED=0
while IFS=' ' read -r LID RID; do
  [ -z "${LID}" ] && continue
  GROUP_ID=$(printf '%s' "${EXPORT_STATE}" | jq -r --arg l "${LID}" '.resources[$l].physicalId // ""' | cut -d'|' -f1)
  if [ -z "${GROUP_ID}" ]; then
    echo "FAIL: could not read a group id out of ${LID}'s composite physicalId" >&2
    exit 1
  fi
  if ! AWS_RULE_IDS=$(ingress_rule_ids_json "${GROUP_ID}"); then
    echo "FAIL: DescribeSecurityGroupRules failed for ${GROUP_ID} (the group ${LID} names) — the healing assertion has no AWS-side value to compare against" >&2
    exit 1
  fi
  AWS_RULE_COUNT=$(printf '%s' "${AWS_RULE_IDS}" | jq 'length')
  if [ "${AWS_RULE_COUNT}" -ne 1 ]; then
    echo "FAIL: expected exactly 1 ingress rule on ${GROUP_ID} (the group ${LID} names), AWS reports ${AWS_RULE_COUNT}: ${AWS_RULE_IDS} — this fixture's shape guarantees one, so the run cannot say which id ${LID} should resolve to" >&2
    exit 1
  fi
  AWS_RULE_ID=$(printf '%s' "${AWS_RULE_IDS}" | jq -r '.[0]')
  if [ "${AWS_RULE_ID}" != "${RID}" ]; then
    echo "FAIL: AWS reports rule id ${AWS_RULE_ID} for ${LID}'s group ${GROUP_ID}, but cdkd had recorded ${RID} before the strip — the two must name the same rule" >&2
    exit 1
  fi
  PLAN_LINE=$(printf '%s\n' "${EXPORT_HEAL}" | grep -F "${LID} (AWS::EC2::SecurityGroupIngress)" || true)
  if [ -z "${PLAN_LINE}" ]; then
    echo "FAIL: cdkd export --dry-run printed no import-plan row for ${LID} (AWS::EC2::SecurityGroupIngress) after the strip. Full output:" >&2
    printf '%s\n' "${EXPORT_HEAL}" >&2
    exit 1
  fi
  if ! grep -qF "Id=${AWS_RULE_ID}" <<<"${PLAN_LINE}"; then
    echo "FAIL: import-plan row for ${LID} does not carry the rule id AWS holds ('Id=${AWS_RULE_ID}') — got: ${PLAN_LINE}" >&2
    exit 1
  fi
  echo "    OK: backfill recovered ${LID} <- Id=${AWS_RULE_ID} (live DescribeSecurityGroupRules on ${GROUP_ID})"
  HEAL_ASSERTED=$((HEAL_ASSERTED + 1))
done <<EOF
${EXPORT_INGRESS_ROWS}
EOF

if [ "${HEAL_ASSERTED}" -lt 2 ]; then
  echo "FAIL: expected to assert >= 2 healed export-plan ingress rows, asserted ${HEAL_ASSERTED} — the loop above passed vacuously" >&2
  exit 1
fi

echo "==> Phase 1b: destroy the export-arm stack"
if ! node "${LOCAL_DIST}" destroy "${EXPORT_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force; then
  echo "FAIL: cdkd destroy returned non-zero for ${EXPORT_STACK}" >&2
  exit 1
fi

assert_gone "state file s3://${STATE_BUCKET}/${EXPORT_STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${EXPORT_STATE_KEY}"
for SG in "${EXPORT_SG_A_ID}" "${EXPORT_SG_B_ID}"; do
  # `--group-ids ""` is a malformed-id error, not not-found, so empty ids must be skipped.
  [ -z "${SG}" ] && continue
  assert_gone "export-arm security group ${SG} still exists after destroy (orphan)" aws ec2 describe-security-groups --group-ids "${SG}" --region "${REGION}"
done
if [ -n "${EXPORT_VPC_ID}" ]; then
  assert_gone "export-arm VPC ${EXPORT_VPC_ID} still exists after destroy (orphan)" aws ec2 describe-vpcs --vpc-ids "${EXPORT_VPC_ID}" --region "${REGION}"
fi
echo "    OK: export-arm stack destroyed cleanly (SGs + VPC + state gone)"
EXPORT_SG_A_ID=""
EXPORT_SG_B_ID=""
EXPORT_VPC_ID=""

echo "==> Phase 1d: deploy the ambiguity-arm stack (${AMBIGUOUS_STACK})"
node "${LOCAL_DIST}" deploy "${AMBIGUOUS_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if ! AMBIGUOUS_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${AMBIGUOUS_STATE_KEY}" - 2>/dev/null); then
  echo "FAIL: could not read the state file at s3://${STATE_BUCKET}/${AMBIGUOUS_STATE_KEY} after deploy (deploy likely failed, or the object is missing)" >&2
  exit 1
fi
if [ -z "${AMBIGUOUS_STATE}" ]; then
  echo "FAIL: state file at s3://${STATE_BUCKET}/${AMBIGUOUS_STATE_KEY} is EMPTY after deploy" >&2
  exit 1
fi

AMBIG_SG_ID=$(printf '%s' "${AMBIGUOUS_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup") | .value.physicalId] | first // ""')
AMBIG_VPC_ID=$(printf '%s' "${AMBIGUOUS_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::VPC") | .value.physicalId] | first // ""')
AMBIG_ROW=$(printf '%s' "${AMBIGUOUS_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroupIngress") | .key] | first // ""')
if [ -z "${AMBIG_SG_ID}" ] || [ -z "${AMBIG_ROW}" ]; then
  echo "FAIL: could not resolve the ambiguity-arm security group and ingress row from state (got SG='${AMBIG_SG_ID}' row='${AMBIG_ROW}')" >&2
  printf '%s' "${AMBIGUOUS_STATE}" | jq '.resources | to_entries[] | {id: .key, type: .value.resourceType, physicalId: .value.physicalId}' >&2
  exit 1
fi
echo "    resolved ambiguity-arm SG=${AMBIG_SG_ID} VPC=${AMBIG_VPC_ID} row=${AMBIG_ROW}"

AMBIG_RECORDED_ID=$(printf '%s' "${AMBIGUOUS_STATE}" | jq -r --arg l "${AMBIG_ROW}" '.resources[$l].attributes.Id // ""')
if [ -n "${AMBIG_RECORDED_ID}" ]; then
  echo "FAIL: ${AMBIG_ROW} recorded attributes.Id='${AMBIG_RECORDED_ID}'. This arm needs the row to carry NO id — a resource declaring both CidrIp and CidrIpv6 is expected to make AWS mint one rule PER SOURCE, so cdkd's exactly-one rule records nothing. If AWS now mints a single rule for that shape, the ambiguity premise is gone and this fixture needs a different way to reach two matches." >&2
  exit 1
fi
echo "    OK: ${AMBIG_ROW} carries no recorded rule id (the pre-#1761 shape, reached without mutating state)"

if ! AMBIG_RULE_IDS=$(ingress_rule_ids_json "${AMBIG_SG_ID}"); then
  echo "FAIL: DescribeSecurityGroupRules failed for ${AMBIG_SG_ID} — the refusal assertion has no AWS-side ids to compare against" >&2
  exit 1
fi
AMBIG_RULE_COUNT=$(printf '%s' "${AMBIG_RULE_IDS}" | jq 'length')
if [ "${AMBIG_RULE_COUNT}" -ne 2 ]; then
  echo "FAIL: expected AWS to hold exactly 2 ingress rules on ${AMBIG_SG_ID} (one per declared source), found ${AMBIG_RULE_COUNT}: ${AMBIG_RULE_IDS} — without two matches the export below is not exercising the ambiguity branch" >&2
  exit 1
fi
AMBIG_RULE_ID_1=$(printf '%s' "${AMBIG_RULE_IDS}" | jq -r '.[0]')
AMBIG_RULE_ID_2=$(printf '%s' "${AMBIG_RULE_IDS}" | jq -r '.[1]')
echo "    OK: AWS holds 2 ingress rules for the one declared row: ${AMBIG_RULE_ID_1} ${AMBIG_RULE_ID_2}"

echo "==> Phase 1d: cdkd export --dry-run must REFUSE the ambiguous row, naming both ids"
if AMBIG_EXPORT_RAW=$(node "${LOCAL_DIST}" export "${AMBIGUOUS_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --dry-run 2>&1); then
  AMBIG_EXPORT_EXIT=0
else
  AMBIG_EXPORT_EXIT=$?
fi
AMBIG_EXPORT=$(printf '%s' "${AMBIG_EXPORT_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')

if [ "${AMBIG_EXPORT_EXIT}" -eq 0 ]; then
  echo "FAIL: cdkd export --dry-run SUCCEEDED for ${AMBIGUOUS_STACK}. Two AWS rules match this row's tuple, so cdkd cannot say which one it is — adopting either would hand CloudFormation the identifier of a rule cdkd does not exclusively own. Full output:" >&2
  printf '%s\n' "${AMBIG_EXPORT}" >&2
  exit 1
fi

# A non-zero exit alone proves nothing; only the rule ids show that a live lookup happened.
for TOKEN in "${AMBIG_ROW}" "${AMBIG_RULE_ID_1}" "${AMBIG_RULE_ID_2}"; do
  if ! grep -qF "${TOKEN}" <<<"${AMBIG_EXPORT}"; then
    echo "FAIL: the export refusal does not name '${TOKEN}'. It must name the ROW and BOTH candidate rule ids (${AMBIG_RULE_ID_1}, ${AMBIG_RULE_ID_2}) — a refusal naming neither id is the pre-#1791 state-only message, which tells the user to re-deploy and would not help here. Full output:" >&2
    printf '%s\n' "${AMBIG_EXPORT}" >&2
    exit 1
  fi
done
echo "    OK: export refused ${AMBIG_ROW} naming both candidate rule ids"

echo "==> Phase 1e: add the rule out of band to ${AMBIG_SG_ID}"
STRANGER_GROUP_ID="${AMBIG_SG_ID}"
if ! STRANGER_AUTH=$(aws ec2 authorize-security-group-ingress \
  --group-id "${STRANGER_GROUP_ID}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=5432,ToPort=5432,IpRanges=[{CidrIp=10.63.0.0/16}]' \
  --region "${REGION}" \
  --output json); then
  echo "FAIL: could not add the out-of-band rule to ${STRANGER_GROUP_ID}" >&2
  exit 1
fi
STRANGER_RULE_ID=$(printf '%s' "${STRANGER_AUTH}" | jq -r '.SecurityGroupRules[0].SecurityGroupRuleId // ""')
case "${STRANGER_RULE_ID}" in
  sgr-*) echo "    added ${STRANGER_RULE_ID}" ;;
  *)
    echo "FAIL: the out-of-band authorize returned no sgr- id (got '${STRANGER_RULE_ID}'): ${STRANGER_AUTH}" >&2
    exit 1
    ;;
esac

stranger_rule_present() {
  local out
  if out="$(aws ec2 describe-security-group-rules \
    --security-group-rule-ids "${STRANGER_RULE_ID}" \
    --region "${REGION}" \
    --output json 2>&1)"; then
    [ "$(printf '%s' "${out}" | jq '.SecurityGroupRules | length')" -eq 1 ]
    return
  fi
  if grep -qiE 'NotFound|does not exist' <<<"${out}"; then
    return 1
  fi
  echo "FAIL: describe-security-group-rules on ${STRANGER_RULE_ID} undetermined: ${out}" >&2
  exit 1
}

for ATTEMPT in first second; do
  echo "==> Phase 1e: ${ATTEMPT} deploy of ${STRANGER_STACK} must REFUSE the identical rule"
  if STRANGER_RAW=$(node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
    -c "strangerGroupId=${STRANGER_GROUP_ID}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes 2>&1); then
    STRANGER_EXIT=0
  else
    STRANGER_EXIT=$?
  fi
  STRANGER_OUT=$(printf '%s' "${STRANGER_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')
  if [ "${STRANGER_EXIT}" -eq 0 ]; then
    echo "FAIL: the ${ATTEMPT} deploy of ${STRANGER_STACK} SUCCEEDED over ${STRANGER_RULE_ID}, a rule this stack never created — cdkd adopted it, so 'cdkd destroy' would revoke it. Full output:" >&2
    printf '%s\n' "${STRANGER_OUT}" >&2
    exit 1
  fi
  for TOKEN in "${STRANGER_RULE_ID}" "already exists on security group ${STRANGER_GROUP_ID}" "nothing in this stack's records shows cdkd created it"; do
    if ! grep -qF "${TOKEN}" <<<"${STRANGER_OUT}"; then
      echo "FAIL: the ${ATTEMPT} deploy failed, but not with the ownership refusal (missing '${TOKEN}'). Full output:" >&2
      printf '%s\n' "${STRANGER_OUT}" >&2
      exit 1
    fi
  done
  echo "    OK: the ${ATTEMPT} deploy refused, naming ${STRANGER_RULE_ID}"
  if [ "${ATTEMPT}" = first ]; then
    STRANGER_JOURNAL_ERR="$(mktemp)"
    if STRANGER_JOURNAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" - 2>"${STRANGER_JOURNAL_ERR}"); then
      REFUSED_OPS=$(printf '%s' "${STRANGER_JOURNAL}" | jq '[.segments[].failedOperations[]? | select(.logicalId == "StrangerIngress")]')
      if [ "$(printf '%s' "${REFUSED_OPS}" | jq 'length')" -ne 0 ]; then
        echo "FAIL: the journal records the refused StrangerIngress CREATE as a failed op: ${REFUSED_OPS}" >&2
        rm -f "${STRANGER_JOURNAL_ERR}"
        exit 1
      fi
    elif ! grep -qF '(404)' "${STRANGER_JOURNAL_ERR}" && ! grep -qF 'NoSuchKey' "${STRANGER_JOURNAL_ERR}"; then
      echo "FAIL: could not read the rollback journal at s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json after the refused deploy: $(cat "${STRANGER_JOURNAL_ERR}")" >&2
      rm -f "${STRANGER_JOURNAL_ERR}"
      exit 1
    fi
    rm -f "${STRANGER_JOURNAL_ERR}"
    echo "    OK: the refusal left no failed-op record in the journal"
  fi
done

echo "==> Phase 1e: destroy ${STRANGER_STACK}; the hand-made rule must survive"
# No exit-code check: the refused deploys may have left no state at all.
node "${LOCAL_DIST}" destroy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force || true
if ! stranger_rule_present; then
  echo "FAIL: ${STRANGER_RULE_ID} is GONE after the stranger stack's deploy + destroy — cdkd revoked a rule it never created" >&2
  exit 1
fi
echo "    OK: ${STRANGER_RULE_ID} is still on ${STRANGER_GROUP_ID}"
assert_gone "stranger-arm state file s3://${STATE_BUCKET}/${STRANGER_PREFIX}/state.json still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STRANGER_PREFIX}/state.json"

# `|| return 1`: errexit is cleared inside the caller's `$( )`.
ingress_rules_for_cidr() { # usage: ingress_rules_for_cidr <cidr>
  local out
  out="$(aws ec2 describe-security-group-rules \
    --filters "Name=group-id,Values=${STRANGER_GROUP_ID}" \
    --region "${REGION}" \
    --output json)" || return 1
  printf '%s' "${out}" | jq --arg c "$1" '[.SecurityGroupRules[] | select(.IsEgress == false and .CidrIpv4 == $c)] | length'
}

echo "==> Phase 1e: deploy ${STRANGER_STACK} on its own range (10.64.0.0/16) — must succeed"
node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  -c "strangerCidr=10.64.0.0/16" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

echo "==> Phase 1e: update ${STRANGER_STACK} onto the hand-made rule's range — must REFUSE"
if STRANGER_RAW=$(node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  STRANGER_EXIT=0
else
  STRANGER_EXIT=$?
fi
STRANGER_OUT=$(printf '%s' "${STRANGER_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')
if [ "${STRANGER_EXIT}" -eq 0 ]; then
  echo "FAIL: the update of ${STRANGER_STACK} onto 10.63.0.0/16 SUCCEEDED over ${STRANGER_RULE_ID} — cdkd adopted a rule it never created. Full output:" >&2
  printf '%s\n' "${STRANGER_OUT}" >&2
  exit 1
fi
for TOKEN in "${STRANGER_RULE_ID}" "already exists on security group ${STRANGER_GROUP_ID}"; do
  if ! grep -qF "${TOKEN}" <<<"${STRANGER_OUT}"; then
    echo "FAIL: the update failed, but not with the ownership refusal (missing '${TOKEN}'). Full output:" >&2
    printf '%s\n' "${STRANGER_OUT}" >&2
    exit 1
  fi
done
echo "    OK: the update refused, naming ${STRANGER_RULE_ID}"
if ! OWN_COUNT=$(ingress_rules_for_cidr 10.64.0.0/16); then
  echo "FAIL: describe-security-group-rules on ${STRANGER_GROUP_ID} failed — cannot check the stack's own rule" >&2
  exit 1
fi
if [ "${OWN_COUNT}" -ne 1 ]; then
  echo "FAIL: expected the stack's own 10.64.0.0/16 rule to survive the refused replacement (create-first), found ${OWN_COUNT}" >&2
  exit 1
fi
echo "    OK: the stack's own 10.64.0.0/16 rule is still in place"

echo "==> Phase 1e: destroy ${STRANGER_STACK} after the refused update; the hand-made rule must survive"
if ! node "${LOCAL_DIST}" destroy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force; then
  echo "FAIL: cdkd destroy returned non-zero for ${STRANGER_STACK} after the refused update" >&2
  exit 1
fi
if ! stranger_rule_present; then
  echo "FAIL: ${STRANGER_RULE_ID} is GONE after the stranger stack's refused update + destroy — cdkd revoked a rule it never created" >&2
  exit 1
fi
echo "    OK: ${STRANGER_RULE_ID} survived the refused update and the destroy"
if ! OWN_COUNT=$(ingress_rules_for_cidr 10.64.0.0/16); then
  echo "FAIL: describe-security-group-rules on ${STRANGER_GROUP_ID} failed after the destroy" >&2
  exit 1
fi
if [ "${OWN_COUNT}" -ne 0 ]; then
  echo "FAIL: the stack's own 10.64.0.0/16 rule is still on ${STRANGER_GROUP_ID} after its destroy (orphan)" >&2
  exit 1
fi
echo "    OK: the destroy revoked the stack's own rule and only that"
assert_gone "stranger-arm state file s3://${STATE_BUCKET}/${STRANGER_PREFIX}/state.json still exists after the update-arm destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STRANGER_PREFIX}/state.json"

echo "==> Phase 1e: ADOPT arm — refuse once, then give the journal the attempt"
if ADOPT_RAW=$(node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the ADOPT arm's first deploy SUCCEEDED over ${STRANGER_RULE_ID} with no journal evidence. Full output:" >&2
  printf '%s\n' "${ADOPT_RAW}" >&2
  exit 1
fi
ADOPT_OUT=$(printf '%s' "${ADOPT_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')
if ! grep -qF "nothing in this stack's records shows cdkd created it" <<<"${ADOPT_OUT}"; then
  echo "FAIL: the ADOPT arm's first deploy failed, but not with the ownership refusal. Full output:" >&2
  printf '%s\n' "${ADOPT_OUT}" >&2
  exit 1
fi
if ! ADOPT_JOURNAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" - 2>&1); then
  if grep -qE '\(404\)|NoSuchKey|Not Found' <<<"${ADOPT_JOURNAL}"; then
    ADOPT_JOURNAL=$(jq -n --arg s "${STRANGER_STACK}" --arg r "${REGION}" \
      '{journalVersion: 1, stackName: $s, region: $r, segments: []}')
  else
    echo "FAIL: could not read the rollback journal after the ADOPT arm's refused deploy: ${ADOPT_JOURNAL}" >&2
    exit 1
  fi
fi
if [ "$(printf '%s' "${ADOPT_JOURNAL}" | jq '[.segments[].failedOperations[]? | select(.logicalId == "StrangerIngress")] | length')" -ne 0 ]; then
  echo "FAIL: the refused-before-applying create was journaled as a failed op (go-to-k/cdkd#4356): ${ADOPT_JOURNAL}" >&2
  exit 1
fi
echo "    OK: the refused create left no failed-op record"
echo "==> Phase 1e: STALE arm — a completed CREATE of the identical rule in the journal must NOT adopt"
STALE_JOURNAL=$(printf '%s' "${ADOPT_JOURNAL}" | jq --arg g "${STRANGER_GROUP_ID}" '
  .segments += [{
    timestamp: 1, reason: "no-rollback-failure", initialDeploy: false,
    operations: [{
      logicalId: "StrangerIngress", changeType: "CREATE",
      resourceType: "AWS::EC2::SecurityGroupIngress",
      physicalId: ($g + "|tcp|5432|5432"),
      properties: {GroupId: $g, IpProtocol: "tcp", FromPort: 5432, ToPort: 5432, CidrIp: "10.63.0.0/16"}
    }]
  }]')
printf '%s' "${STALE_JOURNAL}" | aws s3 cp - "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" \
  --content-type application/json >/dev/null
if STALE_RAW=$(node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the deploy ADOPTED ${STRANGER_RULE_ID} on a completed op's bag (a stale journal entry). Full output:" >&2
  printf '%s\n' "${STALE_RAW}" >&2
  exit 1
fi
STALE_OUT=$(printf '%s' "${STALE_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')
if ! grep -qF "nothing in this stack's records shows cdkd created it" <<<"${STALE_OUT}"; then
  echo "FAIL: the STALE arm's deploy failed, but not with the ownership refusal. Full output:" >&2
  printf '%s\n' "${STALE_OUT}" >&2
  exit 1
fi
# An unreadable journal refuses with the same sentence, so rule that out or this arm passes
# vacuously.
if grep -qF "could not be read" <<<"${STALE_OUT}"; then
  echo "FAIL: the STALE arm refused because the journal could not be read, not because a completed op is no evidence. Full output:" >&2
  printf '%s\n' "${STALE_OUT}" >&2
  exit 1
fi
echo "    OK: a completed op's bag did not count as evidence"
if ! ADOPT_JOURNAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" - 2>&1); then
  echo "FAIL: could not read the rollback journal after the STALE arm's refused deploy: ${ADOPT_JOURNAL}" >&2
  exit 1
fi
STALE_SEEDED_COUNT=$(printf '%s' "${STALE_JOURNAL}" | jq '.segments | length')
if [ "$(printf '%s' "${ADOPT_JOURNAL}" | jq --argjson n "${STALE_SEEDED_COUNT}" \
  '(.segments | length) == $n and .segments[-1].timestamp == 1 and .segments[-1].reason == "no-rollback-failure"')" != true ]; then
  echo "FAIL: the STALE arm's refused deploy changed the seeded journal (expected ${STALE_SEEDED_COUNT} segment(s), newest timestamp 1): ${ADOPT_JOURNAL}" >&2
  exit 1
fi
echo "    OK: the refused deploy left the seeded journal as it was"

echo "==> Phase 1e: STALE-2 arm — a failed attempt a removed adoption superseded must NOT adopt"
SUPERSEDED_JOURNAL=$(printf '%s' "${ADOPT_JOURNAL}" | jq --arg g "${STRANGER_GROUP_ID}" '
  .segments += [{
    timestamp: 2, reason: "auto-rollback-clean", initialDeploy: false, operations: [],
    failedOperations: [{
      logicalId: "StrangerIngress", changeType: "CREATE",
      resourceType: "AWS::EC2::SecurityGroupIngress",
      attemptedProperties: {GroupId: $g, IpProtocol: "tcp", FromPort: 5432, ToPort: 5432, CidrIp: "10.63.0.0/16"}
    }],
    supersededLogicalIds: ["StrangerIngress"]
  }]')
printf '%s' "${SUPERSEDED_JOURNAL}" | aws s3 cp - "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" \
  --content-type application/json >/dev/null
if STALE2_RAW=$(node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the deploy ADOPTED ${STRANGER_RULE_ID} on a failed attempt a removed segment superseded. Full output:" >&2
  printf '%s\n' "${STALE2_RAW}" >&2
  exit 1
fi
STALE2_OUT=$(printf '%s' "${STALE2_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')
if ! grep -qF "nothing in this stack's records shows cdkd created it" <<<"${STALE2_OUT}" \
  || grep -qF "could not be read" <<<"${STALE2_OUT}"; then
  echo "FAIL: the STALE-2 arm's deploy failed, but not with the ownership refusal over a READ journal. Full output:" >&2
  printf '%s\n' "${STALE2_OUT}" >&2
  exit 1
fi
echo "    OK: a superseded failed attempt did not count as evidence"
if ! ADOPT_JOURNAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" - 2>&1); then
  echo "FAIL: could not read the rollback journal after the STALE-2 arm's refused deploy: ${ADOPT_JOURNAL}" >&2
  exit 1
fi
STALE2_SEEDED_COUNT=$(printf '%s' "${SUPERSEDED_JOURNAL}" | jq '.segments | length')
if [ "$(printf '%s' "${ADOPT_JOURNAL}" | jq --argjson n "${STALE2_SEEDED_COUNT}" \
  '(.segments | length) == $n and .segments[-1].timestamp == 2 and ((.segments[-1].supersededLogicalIds // []) | index("StrangerIngress")) != null')" != true ]; then
  echo "FAIL: the STALE-2 arm's refused deploy changed the seeded journal (expected ${STALE2_SEEDED_COUNT} segment(s), newest timestamp 2 superseding StrangerIngress): ${ADOPT_JOURNAL}" >&2
  exit 1
fi
echo "    OK: the refused deploy left the seeded journal as it was"

ADOPT_JOURNAL=$(printf '%s' "${ADOPT_JOURNAL}" | jq --arg g "${STRANGER_GROUP_ID}" '
  .segments += [{
    timestamp: 3, reason: "no-rollback-failure", initialDeploy: false, operations: [],
    failedOperations: [{
      logicalId: "StrangerIngress", changeType: "CREATE",
      resourceType: "AWS::EC2::SecurityGroupIngress",
      attemptedProperties: {GroupId: $g, IpProtocol: "tcp", FromPort: 5432, ToPort: 5432, CidrIp: "10.63.0.0/16"}
    }]
  }]')
if [ "$(printf '%s' "${ADOPT_JOURNAL}" | jq '[.segments[] | select(((.supersededLogicalIds // []) | index("StrangerIngress")) == null) | .failedOperations[]? | select(.logicalId == "StrangerIngress" and has("attemptedProperties"))] | length')" -lt 1 ]; then
  echo "FAIL: the journal rewrite added no attempted bag (no StrangerIngress failed CREATE to rewrite): ${ADOPT_JOURNAL}" >&2
  exit 1
fi
printf '%s' "${ADOPT_JOURNAL}" | aws s3 cp - "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" \
  --content-type application/json >/dev/null

echo "==> Phase 1e: ADOPT arm — the deploy must now adopt ${STRANGER_RULE_ID}"
if ! node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes; then
  echo "FAIL: the deploy refused although the stack's journal shows it attempted the identical rule" >&2
  exit 1
fi
if ! ADOPT_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/state.json" - 2>&1); then
  echo "FAIL: could not read state for ${STRANGER_STACK} after the adopting deploy: ${ADOPT_STATE}" >&2
  exit 1
fi
ADOPTED_ID=$(printf '%s' "${ADOPT_STATE}" | jq -r '.resources.StrangerIngress.attributes.Id // ""')
if [ "${ADOPTED_ID}" != "${STRANGER_RULE_ID}" ]; then
  echo "FAIL: the adopting deploy recorded Id '${ADOPTED_ID}', expected ${STRANGER_RULE_ID}" >&2
  exit 1
fi
echo "    OK: adopted and recorded ${STRANGER_RULE_ID}"

echo "==> Phase 1e: ADOPT arm — destroy revokes the adopted rule (it is the stack's now)"
if ! node "${LOCAL_DIST}" destroy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force; then
  echo "FAIL: cdkd destroy returned non-zero for ${STRANGER_STACK} after adopting" >&2
  exit 1
fi
if stranger_rule_present; then
  echo "FAIL: ${STRANGER_RULE_ID} is still on ${STRANGER_GROUP_ID} after destroying the stack that adopted it" >&2
  exit 1
fi
echo "    OK: the destroy revoked the adopted rule"
assert_gone "stranger-arm state file s3://${STATE_BUCKET}/${STRANGER_PREFIX}/state.json still exists after the ADOPT-arm destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STRANGER_PREFIX}/state.json"
aws s3 rm "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" >/dev/null 2>&1 || true

add_stranger_rule() {
  local out
  out="$(aws ec2 authorize-security-group-ingress \
    --group-id "${STRANGER_GROUP_ID}" \
    --ip-permissions 'IpProtocol=tcp,FromPort=5432,ToPort=5432,IpRanges=[{CidrIp=10.63.0.0/16}]' \
    --region "${REGION}" \
    --output json)" || return 1
  printf '%s' "${out}" | jq -r '.SecurityGroupRules[0].SecurityGroupRuleId // ""'
}
echo "==> Phase 1e: POP arm — re-add the rule, refuse once, give the journal the attempt"
if ! STRANGER_RULE_ID=$(add_stranger_rule) || [ -z "${STRANGER_RULE_ID}" ]; then
  echo "FAIL: could not re-add the out-of-band rule for the POP arm" >&2
  exit 1
fi
if node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >/dev/null 2>&1; then
  echo "FAIL: the POP arm's first deploy SUCCEEDED over ${STRANGER_RULE_ID} with no journal evidence" >&2
  exit 1
fi
if ! POP_JOURNAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" - 2>&1); then
  if grep -qE '\(404\)|NoSuchKey|Not Found' <<<"${POP_JOURNAL}"; then
    POP_JOURNAL=$(jq -n --arg s "${STRANGER_STACK}" --arg r "${REGION}" \
      '{journalVersion: 1, stackName: $s, region: $r, segments: []}')
  else
    echo "FAIL: could not read the rollback journal for the POP arm: ${POP_JOURNAL}" >&2
    exit 1
  fi
fi
if [ "$(printf '%s' "${POP_JOURNAL}" | jq '[.segments[].failedOperations[]? | select(.logicalId == "StrangerIngress")] | length')" != 0 ]; then
  echo "FAIL: the POP arm's refused create was journaled as a failed op (go-to-k/cdkd#4356): ${POP_JOURNAL}" >&2
  exit 1
fi
POP_JOURNAL=$(printf '%s' "${POP_JOURNAL}" | jq --arg g "${STRANGER_GROUP_ID}" '
  .segments += [{
    timestamp: 4, reason: "no-rollback-failure", initialDeploy: false, operations: [],
    failedOperations: [{
      logicalId: "StrangerIngress", changeType: "CREATE",
      resourceType: "AWS::EC2::SecurityGroupIngress",
      attemptedProperties: {GroupId: $g, IpProtocol: "tcp", FromPort: 5432, ToPort: 5432, CidrIp: "10.63.0.0/16"}
    }]
  }]')
printf '%s' "${POP_JOURNAL}" | aws s3 cp - "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" \
  --content-type application/json >/dev/null

echo "==> Phase 1e: POP arm — adopt, then fail on FailIngress (clean automatic rollback)"
if POP_RAW=$(node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  -c "strangerFailAfter=1" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the POP arm's failing deploy SUCCEEDED — FailIngress did not fail. Full output:" >&2
  printf '%s\n' "${POP_RAW}" >&2
  exit 1
fi
POP_OUT=$(printf '%s' "${POP_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')
if ! grep -qF "adopting the existing identical rule ${STRANGER_RULE_ID}" <<<"${POP_OUT}"; then
  echo "FAIL: the POP arm's deploy did not adopt ${STRANGER_RULE_ID} before failing — the arm cannot reach the pop. Full output:" >&2
  printf '%s\n' "${POP_OUT}" >&2
  exit 1
fi
if stranger_rule_present; then
  echo "FAIL: ${STRANGER_RULE_ID} is still on ${STRANGER_GROUP_ID} after the clean rollback of the deploy that adopted it" >&2
  exit 1
fi
if ! POP_JOURNAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" - 2>&1); then
  echo "FAIL: no rollback journal after the POP arm's rollback: ${POP_JOURNAL}" >&2
  exit 1
fi
if [ "$(printf '%s' "${POP_JOURNAL}" | jq '[.segments[] | select(((.supersededLogicalIds // []) | index("StrangerIngress")) != null)] | length')" -lt 1 ]; then
  echo "FAIL: the clean rollback popped the adopting segment without carrying StrangerIngress onto supersededLogicalIds: ${POP_JOURNAL}" >&2
  exit 1
fi
echo "    OK: the rollback revoked the adopted rule and the pop carried the supersede"

echo "==> Phase 1e: POP arm — a rule re-added by hand must now be REFUSED"
if ! STRANGER_RULE_ID=$(add_stranger_rule) || [ -z "${STRANGER_RULE_ID}" ]; then
  echo "FAIL: could not re-add the out-of-band rule after the POP arm's rollback" >&2
  exit 1
fi
if POP2_RAW=$(node "${LOCAL_DIST}" deploy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the deploy ADOPTED ${STRANGER_RULE_ID} on an attempt the reverted adoption had consumed. Full output:" >&2
  printf '%s\n' "${POP2_RAW}" >&2
  exit 1
fi
POP2_OUT=$(printf '%s' "${POP2_RAW}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')
if ! grep -qF "nothing in this stack's records shows cdkd created it" <<<"${POP2_OUT}" \
  || grep -qF "could not be read" <<<"${POP2_OUT}"; then
  echo "FAIL: the POP arm's last deploy failed, but not with the ownership refusal over a READ journal. Full output:" >&2
  printf '%s\n' "${POP2_OUT}" >&2
  exit 1
fi
echo "    OK: a re-added identical rule was refused after the reverted adoption"
node "${LOCAL_DIST}" destroy "${STRANGER_STACK}" \
  -c "strangerGroupId=${STRANGER_GROUP_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force || true
if ! stranger_rule_present; then
  echo "FAIL: ${STRANGER_RULE_ID} is GONE after the POP arm's destroy — cdkd revoked a rule it never created" >&2
  exit 1
fi
aws ec2 revoke-security-group-ingress \
  --group-id "${STRANGER_GROUP_ID}" \
  --security-group-rule-ids "${STRANGER_RULE_ID}" \
  --region "${REGION}" >/dev/null
aws s3 rm "s3://${STATE_BUCKET}/${STRANGER_PREFIX}/rollback-journal.json" >/dev/null 2>&1 || true
echo "    OK: POP arm complete"

# `|| return 1`: errexit is cleared inside the caller's `$( )`.
shared_rule_ids() {
  local out
  out="$(aws ec2 describe-security-group-rules \
    --filters "Name=group-id,Values=${AMBIG_SG_ID}" \
    --region "${REGION}" \
    --output json)" || return 1
  printf '%s' "${out}" | jq -c '[.SecurityGroupRules[] | select(.IsEgress == false and .CidrIpv4 == "10.65.0.0/16") | .SecurityGroupRuleId] | sort'
}

shared_deploy() {
  local raw rc=0
  raw=$(node "${LOCAL_DIST}" deploy "${SHARED_STACK}" \
    -c "sharedGroupId=${AMBIG_SG_ID}" "$@" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes 2>&1) || rc=$?
  printf '%s' "${raw}" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g'
  return "${rc}"
}

shared_one_rule() { # usage: shared_one_rule <when>
  local ids
  if ! ids=$(shared_rule_ids); then
    echo "FAIL: could not read the rules on ${AMBIG_SG_ID} $1" >&2
    return 1
  fi
  if [ "$(printf '%s' "${ids}" | jq 'length')" -ne 1 ]; then
    echo "FAIL: expected exactly one 10.65.0.0/16 rule on ${AMBIG_SG_ID} $1, found ${ids}" >&2
    return 1
  fi
  printf '%s' "${ids}" | jq -r '.[0]'
}

echo "==> Phase 1f: fresh deploy of ${SHARED_STACK} with BOTH twins (no dependency: created together)"
if ! SHARED_OUT=$(shared_deploy); then
  echo "FAIL: the fresh deploy with both twins failed — the twin created beside the explicit rule must share it. Full output:" >&2
  printf '%s\n' "${SHARED_OUT}" >&2
  exit 1
fi
if ! grep -qE "(already held by|created in this deploy and is held by) (ExplicitIngress|TwinIngress) of this stack" <<<"${SHARED_OUT}"; then
  echo "FAIL: the fresh deploy succeeded without either twin reporting the shared rule — the sharing arm is unreached. Full output:" >&2
  printf '%s\n' "${SHARED_OUT}" >&2
  exit 1
fi
FRESH_RULE_ID=$(shared_one_rule "after the fresh two-twin deploy") || exit 1
if ! FRESH_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${SHARED_PREFIX}/state.json" - 2>&1); then
  echo "FAIL: could not read ${SHARED_STACK}'s state: ${FRESH_STATE}" >&2
  exit 1
fi
for LID in ExplicitIngress TwinIngress; do
  REC_ID=$(printf '%s' "${FRESH_STATE}" | jq -r --arg l "${LID}" '.resources[$l].attributes.Id // ""')
  if [ "${REC_ID}" != "${FRESH_RULE_ID}" ]; then
    echo "FAIL: after the fresh deploy ${LID} records rule id '${REC_ID}', not the shared ${FRESH_RULE_ID}" >&2
    exit 1
  fi
done
if ! node "${LOCAL_DIST}" destroy "${SHARED_STACK}" \
  -c "sharedGroupId=${AMBIG_SG_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force; then
  echo "FAIL: cdkd destroy returned non-zero after the fresh two-twin deploy" >&2
  exit 1
fi
if ! LEFT_IDS=$(shared_rule_ids); then
  echo "FAIL: could not read the rules on ${AMBIG_SG_ID} after the fresh-arm destroy" >&2
  exit 1
fi
if [ "${LEFT_IDS}" != "[]" ]; then
  echo "FAIL: the shared rule is still live after the fresh-arm destroy: ${LEFT_IDS}" >&2
  exit 1
fi
aws s3 rm "s3://${STATE_BUCKET}/${SHARED_PREFIX}/rollback-journal.json" >/dev/null 2>&1 || true
echo "    OK: both twins created together share ${FRESH_RULE_ID}, and the destroy revoked it"

echo "==> Phase 1f: deploy ${SHARED_STACK} with the explicit rule only"
if ! SHARED_OUT=$(shared_deploy -c "sharedTwin=0"); then
  echo "FAIL: the first deploy of ${SHARED_STACK} failed. Full output:" >&2
  printf '%s\n' "${SHARED_OUT}" >&2
  exit 1
fi
SHARED_RULE_ID=$(shared_one_rule "after the first deploy") || exit 1
echo "    OK: ${SHARED_RULE_ID}"

echo "==> Phase 1f: add the twin and fail after it — the rollback must keep the rule"
if SHARED_OUT=$(shared_deploy -c "sharedFailAfter=1"); then
  echo "FAIL: the failing deploy of ${SHARED_STACK} SUCCEEDED — FailIngress did not fail. Full output:" >&2
  printf '%s\n' "${SHARED_OUT}" >&2
  exit 1
fi
if ! grep -qF "already held by ExplicitIngress of this stack" <<<"${SHARED_OUT}"; then
  echo "FAIL: the twin did not share the explicit rule before the deploy failed — the rollback arm is unreached. Full output:" >&2
  printf '%s\n' "${SHARED_OUT}" >&2
  exit 1
fi
ROLLED_RULE_ID=$(shared_one_rule "after the rollback deleted the twin") || exit 1
if [ "${ROLLED_RULE_ID}" != "${SHARED_RULE_ID}" ]; then
  echo "FAIL: the rule changed across the rollback (${SHARED_RULE_ID} -> ${ROLLED_RULE_ID})" >&2
  exit 1
fi
echo "    OK: the rollback deleted the twin and left ${SHARED_RULE_ID}"

echo "==> Phase 1f: add the twin — it must share ${SHARED_RULE_ID}"
if ! SHARED_OUT=$(shared_deploy); then
  echo "FAIL: the deploy adding the twin failed — cdkd refused a rule its own explicit record holds. Full output:" >&2
  printf '%s\n' "${SHARED_OUT}" >&2
  exit 1
fi
shared_one_rule "after the twin was added" >/dev/null || exit 1
if ! SHARED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${SHARED_PREFIX}/state.json" - 2>&1); then
  echo "FAIL: could not read ${SHARED_STACK}'s state: ${SHARED_STATE}" >&2
  exit 1
fi
for LID in ExplicitIngress TwinIngress; do
  REC_ID=$(printf '%s' "${SHARED_STATE}" | jq -r --arg l "${LID}" '.resources[$l].attributes.Id // ""')
  if [ "${REC_ID}" != "${SHARED_RULE_ID}" ]; then
    echo "FAIL: ${LID} records rule id '${REC_ID}', not the shared ${SHARED_RULE_ID}" >&2
    exit 1
  fi
done
echo "    OK: both records hold ${SHARED_RULE_ID}"

echo "==> Phase 1f: remove the twin from the template — the rule must stay for the explicit one"
if ! SHARED_OUT=$(shared_deploy -c "sharedTwin=0"); then
  echo "FAIL: the deploy removing the twin failed. Full output:" >&2
  printf '%s\n' "${SHARED_OUT}" >&2
  exit 1
fi
if ! grep -qF "also held by ExplicitIngress of this stack" <<<"${SHARED_OUT}"; then
  echo "FAIL: the twin's DELETE did not report the rule as still held — the survivor arm is unreached. Full output:" >&2
  printf '%s\n' "${SHARED_OUT}" >&2
  exit 1
fi
KEPT_RULE_ID=$(shared_one_rule "after the twin's DELETE") || exit 1
if [ "${KEPT_RULE_ID}" != "${SHARED_RULE_ID}" ]; then
  echo "FAIL: the rule changed across the twin's DELETE (${SHARED_RULE_ID} -> ${KEPT_RULE_ID})" >&2
  exit 1
fi
echo "    OK: ${SHARED_RULE_ID} survived the twin's DELETE"

echo "==> Phase 1f: add the twin back, then destroy — the rule must be revoked"
if ! SHARED_OUT=$(shared_deploy); then
  echo "FAIL: the deploy re-adding the twin failed. Full output:" >&2
  printf '%s\n' "${SHARED_OUT}" >&2
  exit 1
fi
if ! node "${LOCAL_DIST}" destroy "${SHARED_STACK}" \
  -c "sharedGroupId=${AMBIG_SG_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force; then
  echo "FAIL: cdkd destroy returned non-zero for ${SHARED_STACK} — the second revoke of the shared rule must read as already gone" >&2
  exit 1
fi
if ! LEFT_IDS=$(shared_rule_ids); then
  echo "FAIL: could not read the rules on ${AMBIG_SG_ID} after the destroy" >&2
  exit 1
fi
if [ "${LEFT_IDS}" != "[]" ]; then
  echo "FAIL: ${SHARED_STACK}'s rule is still live after its destroy: ${LEFT_IDS}" >&2
  exit 1
fi
assert_gone "shared-arm state file s3://${STATE_BUCKET}/${SHARED_PREFIX}/state.json still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${SHARED_PREFIX}/state.json"
aws s3 rm "s3://${STATE_BUCKET}/${SHARED_PREFIX}/rollback-journal.json" >/dev/null 2>&1 || true
echo "    OK: shared-rule arm complete"

echo "==> Phase 1d: destroy the ambiguity-arm stack"
if ! node "${LOCAL_DIST}" destroy "${AMBIGUOUS_STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force; then
  echo "FAIL: cdkd destroy returned non-zero for ${AMBIGUOUS_STACK} — the dual-source revoke must remove BOTH rules AWS minted, or the SG delete fails" >&2
  exit 1
fi

assert_gone "state file s3://${STATE_BUCKET}/${AMBIGUOUS_STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${AMBIGUOUS_STATE_KEY}"
assert_gone_eventually "ambiguity-arm security group ${AMBIG_SG_ID} still exists after destroy (orphan — the dual-source revoke likely left a rule behind)" aws ec2 describe-security-groups --group-ids "${AMBIG_SG_ID}" --region "${REGION}"
if [ -n "${AMBIG_VPC_ID}" ]; then
  assert_gone_eventually "ambiguity-arm VPC ${AMBIG_VPC_ID} still exists after destroy (orphan)" aws ec2 describe-vpcs --vpc-ids "${AMBIG_VPC_ID}" --region "${REGION}"
fi
echo "    OK: ambiguity-arm stack destroyed cleanly (SG + VPC + state gone)"
AMBIG_SG_ID=""
AMBIG_VPC_ID=""

echo "==> Phase 2: destroy (ingress rules MUST be revoked before the SGs are deleted)"
if ! node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force; then
  echo "FAIL: cdkd destroy returned non-zero — likely DeleteSecurityGroup DependencyViolation because an SG was deleted while still cross-referenced. Check the destroy output above for the offending resource + AWS error." >&2
  exit 1
fi

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

for SG in "${SG_A_ID}" "${SG_B_ID}"; do
  assert_gone "security group ${SG} still exists after destroy (orphan — destroy ordering likely deleted in the wrong order or skipped it)" aws ec2 describe-security-groups --group-ids "${SG}" --region "${REGION}"
done
echo "    OK: both security groups are gone from AWS"

if [ -n "${VPC_ID}" ]; then
  assert_gone "VPC ${VPC_ID} still exists after destroy (orphan)" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
  echo "    OK: VPC ${VPC_ID} is gone from AWS"
fi

SG_A_ID=""
SG_B_ID=""
VPC_ID=""

echo ""
echo "=== PASS: circular Security Group reference deploy + destroy integ"
echo "          (incl. the issue #1791 healing + ambiguity export-backfill arms) ==="
