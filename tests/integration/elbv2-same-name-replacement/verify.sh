#!/usr/bin/env bash
set -euo pipefail

# Only a not-found error means gone. The `aws` first-arg guard stops a shell "command not found"
# from passing as not-found.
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

# Keep this block byte-identical to CANONICAL_CAPTURE_BLOCK in
# scripts/check-integ-capture-shape.ts.
capture() {
  local out err rc=0
  err="$(mktemp)"
  out="$("$@" 2>"${err}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] command exited ${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\n' "${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "${err}" >&2
    rm -f "${err}"
    return 0
  fi
  rm -f "${err}"
  printf '%s\n' "${out}" | tail -1
}

cd "$(dirname "$0")"

export AWS_PAGER=""

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

STACK="CdkdElbv2SameName"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

# Must stay declared and unchanged across phases, else the replacement never collides and the test
# is vacuous. ELBv2 caps names at 32.
TG_RUN_ID="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
export TG_DECLARED_NAME="${STACK}-run-${TG_RUN_ID}"

PORT_1=8080   # the template's default; also asserted live in phase 1
PORT_2=8081   # what TG_PORT carries into phase 2's replacement

REPO_ROOT="$(git rev-parse --show-toplevel)"
LOCAL_DIST="${REPO_ROOT}/dist/cli.js"
CLI="node ${LOCAL_DIST}"

LOGICAL_ID=""
VPC_ID=""
TG_NAME=""
ARN_1=""
ARN_2=""
DEPLOY_LOG=""

record() { # usage: record <jq-expression-over-the-resource-object>
  local json key
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null) || return 1
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  key=$(printf '%s' "${json}" | jq -r --arg p "${LOGICAL_ID}" \
    '.resources | keys[] | select(startswith($p))' | head -1)
  [ -n "${key}" ] || { echo "FAIL: no state resource whose logical id starts with ${LOGICAL_ID}" >&2; exit 1; }
  printf '%s' "${json}" | jq -r --arg k "${key}" ".resources[\$k] | $1"
}

state_output() { # usage: state_output <OutputKey>
  local json
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null) || return 1
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${json}" | jq -r --arg k "$1" '.outputs[$k] // empty'
}

# Refuse an empty VPC_ID, and never filter on `VpcId==null`: that matches every Lambda target
# group in the account.
tgs_in_vpc() { # echoes the fixture VPC's target group NAMES, whitespace-separated
  [ -n "${VPC_ID}" ] || { echo "FAIL: tgs_in_vpc called with an empty VPC_ID" >&2; exit 1; }
  aws elbv2 describe-target-groups --region "${REGION}" \
    --query "sort(TargetGroups[?VpcId=='${VPC_ID}'].TargetGroupName)" --output text
}

# Settle on the expected names, not a count: a stale pre-replacement listing also holds exactly
# one target group.
tgs_in_vpc_settled() { # usage: tgs_in_vpc_settled "<expected names, or empty>"
  local want="$1" names="" attempt=0
  while [ "${attempt}" -lt 12 ]; do
    names="$(tgs_in_vpc)" || names=""
    if [ "${names}" = "${want}" ]; then
      printf '%s' "${names}"
      return 0
    fi
    attempt=$((attempt + 1))
    [ "${attempt}" -lt 12 ] && sleep 5
  done
  # Return 0 even on timeout so `set -e` does not abort before the caller's own failure message.
  printf '%s' "${names}"
}

count_words() { # usage: count_words "<string>"  -- BSD `wc` pads to width 8
  printf '%s\n' "$1" | wc -w | tr -d ' '
}

# The literal prefix in the `case` pattern stops an empty STACK from widening the sweeps to the
# whole account.
sweep_orphans() {
  (
  set +eu

  case "${STACK}" in
    CdkdElbv2SameName*)
      : # the fixture's own scope — proceed
      ;;
    *)
      echo "[verify] teardown sweep refused: STACK is not this fixture's own name (got: '${STACK}')" >&2
      exit 0
      ;;
  esac

  # Skip on an empty name: `--names ""` can hang.
  local tg_arn tg_name="${TG_NAME:-${TG_DECLARED_NAME:-}}"
  if [ -n "${tg_name}" ]; then
    tg_arn="$(aws elbv2 describe-target-groups --names "${tg_name}" --region "${REGION}" \
      --query 'TargetGroups[0].TargetGroupArn' --output text 2>/dev/null || true)"
    if [ -n "${tg_arn}" ] && [ "${tg_arn}" != "None" ]; then
      echo "[verify]   deleting orphan target group ${tg_name}"
      aws elbv2 delete-target-group --target-group-arn "${tg_arn}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  fi

  if [ -n "${VPC_ID:-}" ]; then
    local arn
    for arn in $(aws elbv2 describe-target-groups --region "${REGION}" \
      --query "TargetGroups[?VpcId=='${VPC_ID}'].TargetGroupArn" --output text 2>/dev/null || true); do
      [ -z "${arn}" ] && continue
      [ "${arn}" = "None" ] && continue
      echo "[verify]   deleting target group ${arn} left in ${VPC_ID}"
      aws elbv2 delete-target-group --target-group-arn "${arn}" --region "${REGION}" >/dev/null 2>&1 || true
    done
  fi

  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  fi
  )
}

teardown() {
  echo "[verify] teardown: sweeping fixture resources"
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ] \
    && aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    echo "[verify]   cdkd destroy ${STACK}"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >/dev/null 2>&1 || true
  fi
  sweep_orphans
  [ -n "${DEPLOY_LOG}" ] && rm -f "${DEPLOY_LOG}"
  return 0
}

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — running teardown"
  fi
  teardown
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build cdkd first (vp run build) — no ${LOCAL_DIST}" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }
[ -d node_modules ] || npm install

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"
echo "[verify] pre-run teardown"
teardown

${CLI} synth --region "${REGION}" >/dev/null
TEMPLATE="cdk.out/${STACK}.template.json"
[ -f "${TEMPLATE}" ] || { echo "FAIL: no synth template at ${TEMPLATE}" >&2; exit 1; }
LOGICAL_ID=$(jq -r '.Resources | to_entries[]
  | select(.value.Type == "AWS::ElasticLoadBalancingV2::TargetGroup") | .key' "${TEMPLATE}" | head -1)
[ -n "${LOGICAL_ID}" ] || { echo "FAIL: no AWS::ElasticLoadBalancingV2::TargetGroup in ${TEMPLATE}" >&2; exit 1; }

jq -e --arg k "${LOGICAL_ID}" --arg n "${TG_DECLARED_NAME}" \
  '(.Resources[$k].Properties // {}).Name == $n' "${TEMPLATE}" >/dev/null \
  || { echo "FAIL: ${LOGICAL_ID} does not declare Name '${TG_DECLARED_NAME}' in ${TEMPLATE}. This fixture only exercises #3208 while the target group keeps one declared name — an un-named one is replaced under its next-generation name and never collides." >&2; exit 1; }

TEMPLATE_PORT=$(jq -r --arg k "${LOGICAL_ID}" '.Resources[$k].Properties.Port // ""' "${TEMPLATE}")
[ "${TEMPLATE_PORT}" = "${PORT_1}" ] || { echo "FAIL: ${LOGICAL_ID} synthesizes Port '${TEMPLATE_PORT}' with TG_PORT unset, expected ${PORT_1}. The TG_PORT seam has drifted and phase 2 would not be changing what this script thinks it is." >&2; exit 1; }
echo "[verify] resource under test: ${LOGICAL_ID} (Name ${TG_DECLARED_NAME} in the template, Port ${TEMPLATE_PORT})"

echo "[verify] phase 1: cdkd deploy ${STACK} (no seams — Port ${PORT_1})"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

VPC_ID=$(state_output VpcId)
[ -n "${VPC_ID}" ] || { echo "FAIL: no VpcId output in state after phase 1 — every enumeration below is scoped by it" >&2; exit 1; }
case "${VPC_ID}" in
  vpc-*) : ;;
  *) echo "FAIL: the VpcId output is '${VPC_ID}', which is not a VPC id. The target-group enumeration would be scoped to nothing." >&2; exit 1 ;;
esac

TGS_1=$(tgs_in_vpc)
N_1=$(count_words "${TGS_1}")
[ "${N_1}" = "1" ] || { echo "FAIL: expected exactly 1 target group in ${VPC_ID} after phase 1, found ${N_1}: ${TGS_1}" >&2; exit 1; }
TG_NAME="${TGS_1}"

[ "${TG_NAME}" = "${TG_DECLARED_NAME}" ] || { echo "FAIL: the target group is named '${TG_NAME}', not the declared '${TG_DECLARED_NAME}'. #3208's collision only occurs because both deploys send the SAME declared name." >&2; exit 1; }

ARN_1=$(capture aws elbv2 describe-target-groups --names "${TG_NAME}" --region "${REGION}" \
  --query 'TargetGroups[0].TargetGroupArn' --output text)
[ -n "${ARN_1}" ] || { echo "FAIL: could not read the TargetGroupArn for ${TG_NAME} after phase 1 — phase 3's replacement sentinel would be unfalsifiable" >&2; exit 1; }

STATE_ARN_1=$(record '.physicalId')
[ "${STATE_ARN_1}" = "${ARN_1}" ] || { echo "FAIL: state records physicalId '${STATE_ARN_1}' but AWS reports '${ARN_1}' for ${TG_NAME}" >&2; exit 1; }
OUT_ARN_1=$(state_output TargetGroupArn)
[ "${OUT_ARN_1}" = "${ARN_1}" ] || { echo "FAIL: the TargetGroupArn output is '${OUT_ARN_1}' but the live ARN is '${ARN_1}' — Ref on AWS::ElasticLoadBalancingV2::TargetGroup must resolve to the ARN" >&2; exit 1; }

LIVE_PORT_1=$(capture aws elbv2 describe-target-groups --target-group-arns "${ARN_1}" --region "${REGION}" \
  --query 'TargetGroups[0].Port' --output text)
[ "${LIVE_PORT_1}" = "${PORT_1}" ] || { echo "FAIL: the target group's live Port is '${LIVE_PORT_1}', expected ${PORT_1}. Phase 2 changes Port to ${PORT_2}; without a known baseline the change proves nothing." >&2; exit 1; }
echo "[verify] phase 1 ok: '${TG_NAME}' in ${VPC_ID} on port ${LIVE_PORT_1} (${ARN_1})"

echo "[verify] phase 2: TG_PORT=${PORT_2} cdkd deploy ${STACK} --replace (MUST SUCCEED)"
DEPLOY_LOG="$(mktemp)"
set +e
TG_PORT="${PORT_2}" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --replace --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${DEPLOY_LOG}" || true
[ "${DEPLOY_RC}" -eq 0 ] || { echo "FAIL: the same-name replacement deploy FAILED (rc=${DEPLOY_RC}). This is the arm for go-to-k/cdkd#3208. Read the log above: the deploy dies at the FORWARD REPLACEMENT — the create-first attempt for ${LOGICAL_ID} collides with the live target group '${TG_NAME}', which still holds the name, and the run then reports 'No completed operations to roll back'. The likely cause is NOT in the ELBv2 provider and NOT in the replacement planner: it is that isNameCollisionErrorFrom (src/deployment/retryable-errors.ts) does not recognise this service's duplicate-name spelling, so --replace's delete-first fallback never engages. ELBv2 states the condition as exception name 'DuplicateTargetGroupNameException' with the message \"A target group with the same name '...' exists, but with different settings\" — no 'already exists', no error code in the text — so the message-only predicate misses it and NAME_COLLISION_ERROR_NAMES is what must carry it. Do not go hunting elsewhere." >&2; exit 1; }

# `Re-creating` is logged only by the delete-first fallback; `Old resource deleted` detects that
# the wording drifted.
if ! grep -q "Re-creating ${LOGICAL_ID}" "${DEPLOY_LOG}"; then
  if grep -q 'Old resource deleted' "${DEPLOY_LOG}"; then
    echo "FAIL: the delete-first fallback ran (saw 'Old resource deleted') but this check greps for 'Re-creating ${LOGICAL_ID}' and did not find it. cdkd's wording drifted; fix THIS grep, do not read it as a go-to-k/cdkd#3208 regression." >&2
  else
    echo "FAIL: --replace succeeded but the delete-first fallback never engaged — no 'Re-creating ${LOGICAL_ID}' in the deploy log. The replacement completed some other way, so this run proves NOTHING about go-to-k/cdkd#3208, whose whole subject is that fallback being reachable for ELBv2." >&2
  fi
  exit 1
fi
echo "[verify] phase 2 ok: --replace completed the same-name replacement (rc=0)"

echo "[verify] phase 3: assert the target group was REPLACED under the same name"

ARN_2=$(capture aws elbv2 describe-target-groups --names "${TG_NAME}" --region "${REGION}" \
  --query 'TargetGroups[0].TargetGroupArn' --output text)
[ -n "${ARN_2}" ] || { echo "FAIL: no target group named '${TG_NAME}' exists after the replacement — the delete-first fallback deleted the old one and the re-create never landed" >&2; exit 1; }
[ "${ARN_2}" != "${ARN_1}" ] || { echo "FAIL: '${TG_NAME}' still carries its phase-1 ARN (${ARN_1}) — it was never destroyed and re-created, so the replacement path was NEVER ENTERED and this run proves NOTHING about #3208. Check the deploy log above: if it reports no changes, the TG_PORT seam did not reach the template." >&2; exit 1; }

POST_TGS=$(tgs_in_vpc_settled "${TG_NAME}")
N_POST=$(count_words "${POST_TGS}")
[ "${N_POST}" = "1" ] || { echo "FAIL: expected exactly 1 target group in ${VPC_ID} after the replacement, found ${N_POST}: ${POST_TGS}. More than one means the old target group was not deleted; zero means the replacement's re-create never landed." >&2; exit 1; }

[ "${POST_TGS}" = "${TG_NAME}" ] || { echo "FAIL: the target group in ${VPC_ID} is now named '${POST_TGS}', not '${TG_NAME}'. The replacement did not reuse the declared name, so this run exercised an ordinary rename and never reached #3208's collision." >&2; exit 1; }

LIVE_PORT_2=$(capture aws elbv2 describe-target-groups --target-group-arns "${ARN_2}" --region "${REGION}" \
  --query 'TargetGroups[0].Port' --output text)
[ "${LIVE_PORT_2}" = "${PORT_2}" ] || { echo "FAIL: the replaced target group's live Port is '${LIVE_PORT_2}', expected ${PORT_2}" >&2; exit 1; }

STATE_ARN_2=$(record '.physicalId')
[ "${STATE_ARN_2}" = "${ARN_2}" ] || { echo "FAIL: state records physicalId '${STATE_ARN_2}' but the live target group is '${ARN_2}' — the replacement did not update the state record" >&2; exit 1; }
OUT_ARN_2=$(state_output TargetGroupArn)
[ "${OUT_ARN_2}" = "${ARN_2}" ] || { echo "FAIL: the TargetGroupArn output is '${OUT_ARN_2}' but the live ARN is '${ARN_2}' — the outputs were not re-resolved after the replacement" >&2; exit 1; }
echo "[verify] phase 3 ok: '${TG_NAME}' replaced in place of its name — ARN ${ARN_1} -> ${ARN_2}, port ${LIVE_PORT_1} -> ${LIVE_PORT_2}"

echo "[verify] phase 4: cdkd destroy ${STACK}"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_gone "target group ${ARN_2} survived destroy" \
  aws elbv2 describe-target-groups --target-group-arns "${ARN_2}" --region "${REGION}"

assert_gone "the declared name ${TG_NAME} is still taken after destroy" \
  aws elbv2 describe-target-groups --names "${TG_NAME}" --region "${REGION}"

LEFTOVER_TGS=$(tgs_in_vpc_settled "")
N_LEFT=$(count_words "${LEFTOVER_TGS}")
[ "${N_LEFT}" = "0" ] || { echo "FAIL: ${N_LEFT} target group(s) still in ${VPC_ID} after destroy: ${LEFTOVER_TGS}" >&2; exit 1; }

assert_gone "state.json still present after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "[verify] phase 4 ok: the target group, its name, the VPC's target groups and the state are all gone"

aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
# `--recursive` is required: a delimited `s3 ls` shows only `PRE` entries here, so the grep below
# would never match.
REMAINING="$(aws s3 ls "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive 2>&1 || true)"
if printf '%s' "${REMAINING}" | grep -E -q '\.(jsonl|json)$'; then
  echo "FAIL: events sidecar not fully removed:" >&2
  printf '%s\n' "${REMAINING}" | sed 's/^/  /' >&2
  exit 1
fi

rm -f "${DEPLOY_LOG}"
DEPLOY_LOG=""
trap - EXIT INT TERM
echo "[verify] PASS: elbv2-same-name-replacement (issue #3208)"
