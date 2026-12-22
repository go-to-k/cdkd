#!/usr/bin/env bash
set -euo pipefail

# The `aws` first-arg guard stops a forgotten description turning "command not found" into a
# passing "gone" check.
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

export AWS_PAGER=""

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

STACK="CdkdRollbackReplacementRetainExample"

# Fixed names, not per-run: the pre-run sweep must find an aborted run's leftovers, or
# PutParameter fails on them.
PARAM_BASE="/cdkd-integ/rollback-replacement-retain"
RETAIN_V1="${PARAM_BASE}/retain-v1"
RETAIN_V2="${PARAM_BASE}/retain-v2"
CONTROL_V1="${PARAM_BASE}/control-v1"
CONTROL_V2="${PARAM_BASE}/control-v2"
DP_V1="${PARAM_BASE}/deletion-policy-v1"
DP_V2="${PARAM_BASE}/deletion-policy-v2"
LG_V1="${PARAM_BASE}/lg-v1"
LG_V2="${PARAM_BASE}/lg-v2"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/rollback-replacement-retain"
LOCAL_DIST="${REPO_ROOT}/dist/cli.js"
CDKD="node ${LOCAL_DIST}"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

WORK_DIR="$(mktemp -d)"

cd "${TEST_DIR}"

sweep_params() { (
  set +eu
  names="$(aws ssm get-parameters-by-path --path "${PARAM_BASE}" --recursive \
    --query 'Parameters[].Name' --output text 2>/dev/null)"
  for n in ${names}; do
    [ -n "${n}" ] || continue
    [ "${n}" = "None" ] && continue
    echo "[verify] sweep: deleting parameter ${n}"
    aws ssm delete-parameter --name "${n}" >/dev/null 2>&1
  done
  groups="$(aws logs describe-log-groups --log-group-name-prefix "${PARAM_BASE}/" \
    --query 'logGroups[].logGroupName' --output text 2>/dev/null)"
  for g in ${groups}; do
    [ -n "${g}" ] || continue
    [ "${g}" = "None" ] && continue
    echo "[verify] sweep: deleting log group ${g}"
    aws logs delete-log-group --log-group-name "${g}" >/dev/null 2>&1
  done
  # A subshell exits with its last status; without `true`, a failed delete aborts the pre-run call
  # under `set -e`.
  true
) }

cleanup() {
  rc=$?
  set +eu
  echo ""
  echo "[verify] cleanup (rc=${rc})..."

  RETAIN_PARAM_NAME="${RETAIN_V1}" CONTROL_PARAM_NAME="${CONTROL_V1}" \
    DELETION_POLICY_PARAM_NAME="${DP_V1}" RETAIN_LOG_GROUP_NAME="${LG_V1}" \
    ${CDKD} destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --force >/dev/null 2>&1

  sweep_params

  aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/" --recursive >/dev/null 2>&1

  rm -rf "${WORK_DIR}"
  set -eu
  echo "[verify] cleanup done"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "[verify] region=${REGION} stack=${STACK} account=${ACCOUNT_ID}"
echo "[verify] installing fixture deps..."
npm install --silent >/dev/null 2>&1 || npm install >/dev/null

echo "[verify] pre-run sweep"
sweep_params

echo ""
echo "[verify] phase 1: deploy v1"
RETAIN_PARAM_NAME="${RETAIN_V1}" CONTROL_PARAM_NAME="${CONTROL_V1}" \
  DELETION_POLICY_PARAM_NAME="${DP_V1}" RETAIN_LOG_GROUP_NAME="${LG_V1}" \
  ${CDKD} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --yes

for p in "${RETAIN_V1}" "${CONTROL_V1}" "${DP_V1}"; do
  GOT="$(aws ssm get-parameter --name "${p}" --query 'Parameter.Name' --output text)"
  if [ "${GOT}" != "${p}" ]; then
    echo "FAIL: phase 1: get-parameter returned '${GOT}' for ${p}" >&2
    exit 1
  fi
done

aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK_DIR}/state-v1.json" >/dev/null

V1_RETAIN_URP="$(jq -r '.resources.RetainParam.updateReplacePolicy // "ABSENT"' "${WORK_DIR}/state-v1.json")"
V1_RETAIN_DP="$(jq -r '.resources.RetainParam.deletionPolicy // "ABSENT"' "${WORK_DIR}/state-v1.json")"
V1_CONTROL_URP="$(jq -r '.resources.ControlParam.updateReplacePolicy // "ABSENT"' "${WORK_DIR}/state-v1.json")"
V1_CONTROL_DP="$(jq -r '.resources.ControlParam.deletionPolicy // "ABSENT"' "${WORK_DIR}/state-v1.json")"
V1_DP_URP="$(jq -r '.resources.DeletionPolicyParam.updateReplacePolicy // "ABSENT"' "${WORK_DIR}/state-v1.json")"
V1_DP_DP="$(jq -r '.resources.DeletionPolicyParam.deletionPolicy // "ABSENT"' "${WORK_DIR}/state-v1.json")"
if [ "${V1_RETAIN_URP}" != "Retain" ] || [ "${V1_RETAIN_DP}" != "ABSENT" ]; then
  echo "FAIL: phase 1: RetainParam must record UpdateReplacePolicy=Retain and NO" >&2
  echo "      DeletionPolicy, got urp='${V1_RETAIN_URP}' dp='${V1_RETAIN_DP}'." >&2
  echo "      A DeletionPolicy here would also make 'cdkd destroy' keep the" >&2
  echo "      re-adopted old copy, collapsing phase 7's discrimination." >&2
  exit 1
fi
if [ "${V1_CONTROL_URP}" != "ABSENT" ] || [ "${V1_CONTROL_DP}" != "ABSENT" ]; then
  echo "FAIL: phase 1: ControlParam must carry NO policy at all, got" >&2
  echo "      urp='${V1_CONTROL_URP}' dp='${V1_CONTROL_DP}'" >&2
  exit 1
fi
if [ "${V1_DP_URP}" != "ABSENT" ] || [ "${V1_DP_DP}" != "Retain" ]; then
  echo "FAIL: phase 1: DeletionPolicyParam must record DeletionPolicy=Retain and" >&2
  echo "      NO UpdateReplacePolicy, got urp='${V1_DP_URP}' dp='${V1_DP_DP}'." >&2
  echo "      Without exactly that split it stops being the control that refutes" >&2
  echo "      'DeletionPolicy governs the new copy'." >&2
  exit 1
fi

for pair in "RetainParam=${RETAIN_V1}" "ControlParam=${CONTROL_V1}" "DeletionPolicyParam=${DP_V1}"; do
  lid="${pair%%=*}"; want="${pair#*=}"
  got="$(jq -r --arg id "${lid}" '.resources[$id].physicalId // "ABSENT"' "${WORK_DIR}/state-v1.json")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: phase 1: state records ${lid} physicalId='${got}', expected '${want}'" >&2
    exit 1
  fi
done
echo "[verify] phase 1: OK (3 parameters live; Retain attributes recorded on the right two)"

echo ""
echo "[verify] phase 2: deploy v2 (all three renamed, failure injected) -- expected to FAIL"
set +e
RETAIN_PARAM_NAME="${RETAIN_V2}" CONTROL_PARAM_NAME="${CONTROL_V2}" \
  DELETION_POLICY_PARAM_NAME="${DP_V2}" RETAIN_LOG_GROUP_NAME="${LG_V2}" ROLLBACK_RETAIN_INTEG_FAIL=true \
  ${CDKD} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --force-stateful-recreation --yes > "${WORK_DIR}/deploy-v2.log" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: phase 2: deploy was expected to fail but exited 0" >&2
  tail -40 "${WORK_DIR}/deploy-v2.log" >&2
  exit 1
fi
echo "[verify] phase 2: deploy failed as expected (rc=${DEPLOY_RC})"

echo ""
echo "[verify] phase 3: the deploy engine and the rollback took the expected arms"

if ! grep -qF "Creating new RetainParam" "${WORK_DIR}/deploy-v2.log"; then
  echo "FAIL: phase 3: RetainParam was never REPLACED -- the create-first line is" >&2
  echo "      absent, so the run never reached the arm under test (or the deploy" >&2
  echo "      engine's wording drifted and this grep is blind)." >&2
  tail -40 "${WORK_DIR}/deploy-v2.log" >&2
  exit 1
fi
if ! grep -qF "Retaining old RetainParam (${RETAIN_V1}) - UpdateReplacePolicy: Retain" \
  "${WORK_DIR}/deploy-v2.log"; then
  echo "FAIL: phase 3: the replacement of RetainParam did NOT take the retain arm." >&2
  echo "      The old copy ${RETAIN_V1} was deleted instead of orphaned, so the" >&2
  echo "      rollback cannot classify reverse-replacement-readopt and the whole" >&2
  echo "      fixture would measure the wrong branch." >&2
  tail -40 "${WORK_DIR}/deploy-v2.log" >&2
  exit 1
fi

if ! grep -qF "Rollback: RetainParam restored to the retained old resource" \
  "${WORK_DIR}/deploy-v2.log"; then
  echo "FAIL: phase 3: the rollback did not take the reverse-replacement-readopt" >&2
  echo "      arm for RetainParam, so this run does not exercise issue #2598." >&2
  tail -40 "${WORK_DIR}/deploy-v2.log" >&2
  exit 1
fi
if ! grep -qF "(${RETAIN_V2}) is RETAINED by this rollback" "${WORK_DIR}/deploy-v2.log"; then
  echo "FAIL: phase 3: the rollback never warned that ${RETAIN_V2} was retained." >&2
  echo "      The sentinel line above proves the readopt arm RAN, so this is" >&2
  echo "      either the issue #2598 regression (the arm deleted the new copy" >&2
  echo "      silently) or a reworded warning that no longer names the physical" >&2
  echo "      id -- and an unnamed survivor is an orphan the user cannot find." >&2
  grep -aiE 'rollback|retain' "${WORK_DIR}/deploy-v2.log" | tail -20 >&2
  exit 1
fi

if ! grep -qF "Rollback: Reversing replacement of ControlParam (AWS::SSM::Parameter) — deleting the new resource and re-adopting the surviving old one (${CONTROL_V1})" \
  "${WORK_DIR}/deploy-v2.log"; then
  echo "FAIL: phase 3: ControlParam did not take the reverse-replacement arm" >&2
  echo "      (re-adopt the old copy, delete the new one)." >&2
  tail -40 "${WORK_DIR}/deploy-v2.log" >&2
  exit 1
fi
if ! grep -qF "Rollback: Reversing replacement of DeletionPolicyParam (AWS::SSM::Parameter) — deleting the new resource and re-adopting the surviving old one (${DP_V1})" \
  "${WORK_DIR}/deploy-v2.log"; then
  echo "FAIL: phase 3: DeletionPolicyParam did not take the reverse-replacement arm." >&2
  tail -40 "${WORK_DIR}/deploy-v2.log" >&2
  exit 1
fi
# The positive match on this exact phrase keeps the control-negative loop below from passing
# vacuously after a rewording.
if ! grep -qF "RetainParam (AWS::SSM::Parameter) has UpdateReplacePolicy: Retain" \
  "${WORK_DIR}/deploy-v2.log"; then
  echo "FAIL: phase 3: the retain warning's exact phrasing was not found for" >&2
  echo "      RetainParam, so the control-negative loop below cannot" >&2
  echo "      discriminate -- it would pass against ANY output. Re-sync the" >&2
  echo "      substring with rollback-executor/messages.ts's retainedSurvivorMessages()." >&2
  tail -40 "${WORK_DIR}/deploy-v2.log" >&2
  exit 1
fi
for lid in ControlParam DeletionPolicyParam; do
  if grep -qF "${lid} (AWS::SSM::Parameter) has UpdateReplacePolicy: Retain" \
    "${WORK_DIR}/deploy-v2.log"; then
    echo "FAIL: phase 3: ${lid} declares no UpdateReplacePolicy, yet the rollback" >&2
    echo "      announced it as retained -- the retention verdict is not reading" >&2
    echo "      the attribute it claims to read." >&2
    exit 1
  fi
done
echo "[verify] phase 3: OK (retain arm + retain warning + both control arms observed)"

echo ""
echo "[verify] phase 4: post-rollback AWS state"

set +e
RETAIN_V2_PROBE="$(aws ssm get-parameter --name "${RETAIN_V2}" --query 'Parameter.Name' --output text 2>&1)"
RETAIN_V2_RC=$?
set -e
if [ "${RETAIN_V2_RC}" -ne 0 ] || [ "${RETAIN_V2_PROBE}" != "${RETAIN_V2}" ]; then
  echo "FAIL: phase 4: issue #2598 REGRESSION -- the replacement's NEW physical" >&2
  echo "      resource ${RETAIN_V2} is GONE after the rollback." >&2
  echo "      It declares UpdateReplacePolicy: Retain, which CloudFormation" >&2
  echo "      honours on exactly this delete (DELETE_SKIPPED, resource orphaned" >&2
  echo "      out of the stack). cdkd destroyed a resource the user marked to" >&2
  echo "      survive." >&2
  echo "      probe: rc=${RETAIN_V2_RC} out='${RETAIN_V2_PROBE}'" >&2
  exit 1
fi

assert_gone "phase 4: ${CONTROL_V2} survived the rollback -- a resource with NO UpdateReplacePolicy must be deleted" \
  aws ssm get-parameter --name "${CONTROL_V2}"
assert_gone "phase 4: ${DP_V2} survived the rollback -- DeletionPolicy: Retain does NOT govern the replacement's new copy (see the A/B table in this file's header)" \
  aws ssm get-parameter --name "${DP_V2}"

for p in "${RETAIN_V1}" "${CONTROL_V1}" "${DP_V1}"; do
  GOT="$(aws ssm get-parameter --name "${p}" --query 'Parameter.Name' --output text)"
  if [ "${GOT}" != "${p}" ]; then
    echo "FAIL: phase 4: the rollback did not restore ${p} (got '${GOT}')" >&2
    exit 1
  fi
done
LG_V2_ALIVE="$(aws logs describe-log-groups --log-group-name-prefix "${LG_V2}" \
  --query "logGroups[?logGroupName=='${LG_V2}'].logGroupName" --output text)"
if [ "${LG_V2_ALIVE}" != "${LG_V2}" ]; then
  echo "FAIL: phase 4: the log group's retained new copy ${LG_V2} is gone (got '${LG_V2_ALIVE}')" >&2
  exit 1
fi
echo "[verify] phase 4: OK (retain-v2 + lg-v2 ALIVE; control-v2 + deletion-policy-v2 gone; all three v1 copies restored)"

echo ""
echo "[verify] phase 5: post-rollback state record"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK_DIR}/state-rolled-back.json" >/dev/null

for pair in "RetainParam=${RETAIN_V1}" "ControlParam=${CONTROL_V1}" "DeletionPolicyParam=${DP_V1}"; do
  lid="${pair%%=*}"; want="${pair#*=}"
  got="$(jq -r --arg id "${lid}" '.resources[$id].physicalId // "ABSENT"' "${WORK_DIR}/state-rolled-back.json")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: phase 5: state records ${lid} physicalId='${got}', expected '${want}'" >&2
    exit 1
  fi
done

if grep -qF "${RETAIN_V2}" "${WORK_DIR}/state-rolled-back.json"; then
  echo "FAIL: phase 5: the state record still names the RETAINED new resource" >&2
  echo "      ${RETAIN_V2}. It is orphaned out of the stack (CloudFormation" >&2
  echo "      parity: DELETE_SKIPPED leaves it untracked), so a surviving" >&2
  echo "      reference would make 'cdkd destroy' or a later deploy act on a" >&2
  echo "      resource cdkd no longer manages." >&2
  jq -r '.resources | to_entries[] | "\(.key) -> \(.value.physicalId)"' \
    "${WORK_DIR}/state-rolled-back.json" >&2
  exit 1
fi
echo "[verify] phase 5: OK (all three records point at the old copies; nothing names ${RETAIN_V2})"

# Phase 6 must run before destroy, which appends its own run to the event stream.
echo ""
echo "[verify] phase 6: the recorded ROLLBACK_RESOURCE_SUCCEEDED events"

EVENTS_LIST="$(${CDKD} events "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --format json)"
# `!= SUCCEEDED`, not `== FAILED`: a run whose terminal event was lost lists as `UNKNOWN`.
FAILED_RUN_ID="$(printf '%s' "${EVENTS_LIST}" | jq -r \
  '[.runs[] | select(.command == "deploy" and .result != "SUCCEEDED")][0].runId // ""')"
FAILED_RUN_RESULT="$(printf '%s' "${EVENTS_LIST}" | jq -r \
  '[.runs[] | select(.command == "deploy" and .result != "SUCCEEDED")][0].result // ""')"
if [ -z "${FAILED_RUN_ID}" ]; then
  echo "FAIL: phase 6: the event history holds no failed deploy run, so the" >&2
  echo "      rollback recorded nothing durable at all." >&2
  printf '%s\n' "${EVENTS_LIST}" | sed 's/^/  /' >&2
  exit 1
fi
echo "[verify] phase 6: failed deploy run ${FAILED_RUN_ID} (result=${FAILED_RUN_RESULT})"

${CDKD} events "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" \
  --run "${FAILED_RUN_ID}" --format json > "${WORK_DIR}/run-events.json"

ROLLBACK_ROWS="$(jq '[.[] | select(.eventType == "ROLLBACK_RESOURCE_SUCCEEDED")] | length' \
  "${WORK_DIR}/run-events.json")"
if [ "${ROLLBACK_ROWS}" -lt 3 ]; then
  echo "FAIL: phase 6: expected 3 ROLLBACK_RESOURCE_SUCCEEDED rows (one per" >&2
  echo "      subject), got ${ROLLBACK_ROWS} -- the field assertions below would" >&2
  echo "      pass vacuously against a stream that names nothing." >&2
  jq -r '.[] | "\(.eventType) \(.logicalId // "-")"' "${WORK_DIR}/run-events.json" >&2
  exit 1
fi

EV_RETAIN_PID="$(jq -r '([.[] | select(.eventType == "ROLLBACK_RESOURCE_SUCCEEDED" and .logicalId == "RetainParam")][0] // {}) | if has("physicalId") then .physicalId else "ABSENT" end' "${WORK_DIR}/run-events.json")"
EV_RETAIN_REASON="$(jq -r '([.[] | select(.eventType == "ROLLBACK_RESOURCE_SUCCEEDED" and .logicalId == "RetainParam")][0] // {}) | if has("reason") then .reason else "ABSENT" end' "${WORK_DIR}/run-events.json")"
EV_RETAIN_LAYER="$(jq -r '([.[] | select(.eventType == "ROLLBACK_RESOURCE_SUCCEEDED" and .logicalId == "RetainParam")][0] // {}) | if has("provisionedBy") then .provisionedBy else "ABSENT" end' "${WORK_DIR}/run-events.json")"

if [ "${EV_RETAIN_PID}" != "${RETAIN_V2}" ]; then
  echo "FAIL: phase 6: the rollback's recorded event does not name the survivor." >&2
  echo "      physicalId='${EV_RETAIN_PID}', expected '${RETAIN_V2}'." >&2
  echo "      The warning in the deploy log is not a substitute: this run's log" >&2
  echo "      is the one thing a real user is least likely to still have, and" >&2
  echo "      state deliberately names only the OLD copy. Without this field the" >&2
  echo "      survivor is a live, billing resource nothing points at." >&2
  jq -r '.[] | select(.eventType == "ROLLBACK_RESOURCE_SUCCEEDED")' "${WORK_DIR}/run-events.json" >&2
  exit 1
fi
for want in "${RETAIN_V2}" "${RETAIN_V1}"; do
  if ! grep -qF "${want}" <<<"${EV_RETAIN_REASON}"; then
    echo "FAIL: phase 6: the recorded reason does not name ${want}." >&2
    echo "      reason='${EV_RETAIN_REASON}'" >&2
    exit 1
  fi
done
if [ "${EV_RETAIN_LAYER}" != "sdk" ]; then
  echo "FAIL: phase 6: the survivor's event reports provisionedBy='${EV_RETAIN_LAYER}'," >&2
  echo "      expected 'sdk' (AWS::SSM::Parameter has an SDK provider). A wrong or" >&2
  echo "      missing layer beside the physical id dispatches a cleanup pass at" >&2
  echo "      the wrong API." >&2
  exit 1
fi

for lid in ControlParam DeletionPolicyParam; do
  pid="$(jq -r --arg id "${lid}" '([.[] | select(.eventType == "ROLLBACK_RESOURCE_SUCCEEDED" and .logicalId == $id)][0] // {}) | if has("physicalId") then .physicalId else "ABSENT" end' "${WORK_DIR}/run-events.json")"
  reason="$(jq -r --arg id "${lid}" '([.[] | select(.eventType == "ROLLBACK_RESOURCE_SUCCEEDED" and .logicalId == $id)][0] // {}) | if has("reason") then .reason else "ABSENT" end' "${WORK_DIR}/run-events.json")"
  layer="$(jq -r --arg id "${lid}" '([.[] | select(.eventType == "ROLLBACK_RESOURCE_SUCCEEDED" and .logicalId == $id)][0] // {}) | if has("provisionedBy") then .provisionedBy else "ABSENT" end' "${WORK_DIR}/run-events.json")"
  if [ "${pid}" != "ABSENT" ] || [ "${reason}" != "ABSENT" ]; then
    echo "FAIL: phase 6: ${lid} retained NOTHING (its new copy was deleted), yet" >&2
    echo "      its event carries physicalId='${pid}' reason='${reason}'." >&2
    echo "      Those fields are the survivor record; emitting them here points a" >&2
    echo "      cleanup pass at a resource this rollback just destroyed." >&2
    exit 1
  fi
  if [ "${layer}" != "sdk" ]; then
    echo "FAIL: phase 6: ${lid}'s event reports provisionedBy='${layer}', expected" >&2
    echo "      'sdk' (the op's own layer, which is what a non-retain row describes)." >&2
    exit 1
  fi
done
echo "[verify] phase 6: OK (survivor id + reason + layer recorded for RetainParam; both controls carry neither field)"

echo ""
echo "[verify] phase 6b: re-deploy the log group rename onto its retained copy"
set +e
RETAIN_PARAM_NAME="${RETAIN_V1}" CONTROL_PARAM_NAME="${CONTROL_V1}" \
  DELETION_POLICY_PARAM_NAME="${DP_V1}" RETAIN_LOG_GROUP_NAME="${LG_V2}" \
  ${CDKD} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --yes > "${WORK_DIR}/phase6b.log" 2>&1
P6B_RC=$?
set -e
if [ "${P6B_RC}" -eq 0 ] || ! grep -q "already holds the name it asks for" "${WORK_DIR}/phase6b.log"; then
  echo "FAIL: phase 6b: expected the name-collision refusal (rc=${P6B_RC}):" >&2
  tail -20 "${WORK_DIR}/phase6b.log" >&2
  exit 1
fi
if ! grep -q "a rolled-back deploy kept RetainLogGroup's replacement under this name" "${WORK_DIR}/phase6b.log"; then
  echo "FAIL: phase 6b: the refusal does not name the holder as this stack's rollback-retained copy:" >&2
  grep -n "already holds" "${WORK_DIR}/phase6b.log" >&2
  exit 1
fi
LG_STILL="$(aws logs describe-log-groups --log-group-name-prefix "${PARAM_BASE}/lg-" \
  --query 'logGroups[].logGroupName' --output text | tr '\t' '\n' | sort | tr '\n' ' ')"
if [ "${LG_STILL}" != "${LG_V1} ${LG_V2} " ]; then
  echo "FAIL: phase 6b: the refusal changed the log groups: '${LG_STILL}'" >&2
  exit 1
fi
echo "[verify] phase 6b: OK (refused, naming RetainLogGroup's rollback-retained copy; nothing changed)"

echo ""
echo "[verify] phase 7: destroy + orphan accounting"
RETAIN_PARAM_NAME="${RETAIN_V1}" CONTROL_PARAM_NAME="${CONTROL_V1}" \
  DELETION_POLICY_PARAM_NAME="${DP_V1}" RETAIN_LOG_GROUP_NAME="${LG_V1}" \
  ${CDKD} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force

assert_gone "phase 7: ${RETAIN_V1} survived destroy (it was re-adopted into state and carries no DeletionPolicy)" \
  aws ssm get-parameter --name "${RETAIN_V1}"
assert_gone "phase 7: ${CONTROL_V1} survived destroy" \
  aws ssm get-parameter --name "${CONTROL_V1}"

set +e
RETAIN_V2_AFTER="$(aws ssm get-parameter --name "${RETAIN_V2}" --query 'Parameter.Name' --output text 2>&1)"
RETAIN_V2_AFTER_RC=$?
set -e
if [ "${RETAIN_V2_AFTER_RC}" -ne 0 ] || [ "${RETAIN_V2_AFTER}" != "${RETAIN_V2}" ]; then
  echo "FAIL: phase 7: ${RETAIN_V2} disappeared during destroy. The rollback" >&2
  echo "      warned it was no longer tracked and that destroy would not remove" >&2
  echo "      it; something is still reaching it." >&2
  echo "      probe: rc=${RETAIN_V2_AFTER_RC} out='${RETAIN_V2_AFTER}'" >&2
  exit 1
fi
DP_V1_AFTER="$(aws ssm get-parameter --name "${DP_V1}" --query 'Parameter.Name' --output text)"
if [ "${DP_V1_AFTER}" != "${DP_V1}" ]; then
  echo "FAIL: phase 7: ${DP_V1} was deleted by destroy despite DeletionPolicy: Retain" >&2
  exit 1
fi

assert_gone "phase 7: state.json survived destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] phase 7: deleting the three deliberate survivors (test artifacts)"
aws ssm delete-parameter --name "${RETAIN_V2}"
aws ssm delete-parameter --name "${DP_V1}"
aws logs delete-log-group --log-group-name "${LG_V2}"
# Names, not `length()`: the AWS CLI applies `--query` per page.
LG_LEFT="$(aws logs describe-log-groups --log-group-name-prefix "${PARAM_BASE}/" \
  --query 'logGroups[].logGroupName' --output text)"
if [ -n "${LG_LEFT}" ] && [ "${LG_LEFT}" != "None" ]; then
  echo "FAIL: phase 7: log groups survive under ${PARAM_BASE}: ${LG_LEFT}" >&2
  exit 1
fi
assert_gone "phase 7: ${RETAIN_V2} still present after artifact cleanup" \
  aws ssm get-parameter --name "${RETAIN_V2}"
assert_gone "phase 7: ${DP_V1} still present after artifact cleanup" \
  aws ssm get-parameter --name "${DP_V1}"

LEFTOVER="$(aws ssm get-parameters-by-path --path "${PARAM_BASE}" --recursive \
  --query 'Parameters[].Name' --output text)"
if [ -n "${LEFTOVER}" ] && [ "${LEFTOVER}" != "None" ]; then
  echo "FAIL: phase 7: parameters survive under ${PARAM_BASE}: ${LEFTOVER}" >&2
  exit 1
fi
echo "[verify] phase 7: OK (0 orphans under ${PARAM_BASE}, state gone)"

trap - EXIT INT TERM
cleanup
echo ""
echo "[verify] PASS -- UpdateReplacePolicy: Retain kept the replacement's new resource across the rollback; DeletionPolicy: Retain and the bare control did not"
