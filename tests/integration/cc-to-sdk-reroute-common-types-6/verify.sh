#!/usr/bin/env bash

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

STACK="CdkdCcToSdkRerouteCommonTypes6Example"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

SUBJECTS=(
  RerouteTableBucket
  RerouteRuntime
  RerouteEvaluator
)

STATE_JSON=""
load_state() {
  STATE_JSON=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
  [ -n "${STATE_JSON}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
}

record() { # usage: record <logicalId> <jq-expression-over-the-resource-object>
  printf '%s' "${STATE_JSON}" | jq -e --arg k "$1" '.resources[$k]' >/dev/null || {
    echo "FAIL: no state resource $1" >&2
    exit 1
  }
  printf '%s' "${STATE_JSON}" | jq -r --arg k "$1" ".resources[\$k] | $2"
}

output() { # usage: output <OutputKey>
  printf '%s' "${STATE_JSON}" | jq -r --arg k "$1" '.outputs[$k]'
}

expected() { # usage: expected <logicalId> <a|b>
  case "$1" in
    RerouteTableBucket)
      if [ "$2" = a ]; then printf 'enabled 5 7'; else printf 'enabled 6 7'; fi ;;
    RerouteRuntime | RerouteEvaluator) printf 'phase-%s' "$2" ;;
    *) echo "FAIL: expected has no arm for $1" >&2; return 1 ;;
  esac
}

live_value() { # usage: live_value <logicalId> <physicalId>
  local out
  case "$1" in
    RerouteTableBucket)
      out=$(aws s3tables get-table-bucket-maintenance-configuration --region "${REGION}" \
        --table-bucket-arn "$2" --output json) || return 1
      jq -r '.configuration.icebergUnreferencedFileRemoval
        | "\(.status) \(.settings.icebergUnreferencedFileRemoval.unreferencedDays) \(.settings.icebergUnreferencedFileRemoval.nonCurrentDays)"' <<<"${out}" ;;
    RerouteRuntime)
      aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "$2" --region "${REGION}" \
        --query 'description' --output text ;;
    RerouteEvaluator)
      aws bedrock-agentcore-control get-evaluator --evaluator-id "${2##*/}" --region "${REGION}" \
        --query 'description' --output text ;;
    *) echo "FAIL: live_value has no arm for $1" >&2; return 1 ;;
  esac
}

# The bucket ARN derives from its name and survives a recreate; witness tableBucketId and
# createdAt.
witness() { # usage: witness <logicalId> <physicalId>
  case "$1" in
    RerouteTableBucket)
      aws s3tables get-table-bucket --table-bucket-arn "$2" --region "${REGION}" \
        --query '[tableBucketId, createdAt]' --output text ;;
    RerouteRuntime)
      aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "$2" --region "${REGION}" \
        --query '[agentRuntimeId, createdAt]' --output text ;;
    RerouteEvaluator)
      aws bedrock-agentcore-control get-evaluator --evaluator-id "${2##*/}" --region "${REGION}" \
        --query '[evaluatorId, createdAt]' --output text ;;
    *) echo "FAIL: witness has no arm for $1" >&2; return 1 ;;
  esac
}

GENERATION=1
form_ok() { # usage: form_ok <logicalId> <physicalId>
  case "$1" in
    RerouteTableBucket)
      grep -qE "^arn:aws:s3tables:${REGION}:[0-9]{12}:bucket/cdkd-reroute-common-types-6\$" <<<"$2" ;;
    RerouteRuntime)
      grep -qE "^cdkd_reroute_ct6_runtime_${GENERATION}[-_][A-Za-z0-9_-]+\$" <<<"$2" ;;
    RerouteEvaluator)
      grep -qE "^arn:aws:bedrock-agentcore:${REGION}:[0-9]{12}:evaluator/[A-Za-z0-9._-]+\$" <<<"$2" ;;
    *) echo "FAIL: form_ok has no arm for $1" >&2; return 1 ;;
  esac
}

wait_ready() { # usage: wait_ready <runtime-id>
  local status=""
  for _ in $(seq 1 120); do
    status=$(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "$1" \
      --region "${REGION}" --query status --output text) || return 1
    case "${status}" in
      READY) return 0 ;;
      *FAILED)
        echo "FAIL: runtime $1 is ${status}: $(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "$1" --region "${REGION}" --query failureReason --output text 2>&1)" >&2
        exit 1
        ;;
    esac
    sleep 5
  done
  echo "FAIL: runtime $1 did not reach READY within 600s (last status '${status}')" >&2
  exit 1
}

# No polling: the SDK provider must itself wait for READY, and polling would hide a missing wait.
assert_ready_now() { # usage: assert_ready_now <phase-label> <runtime-id>
  local status
  status=$(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "$2" \
    --region "${REGION}" --query status --output text) || return 1
  [ "${status}" = "READY" ] || {
    echo "FAIL: $1: runtime $2 is ${status} right after the deploy; the SDK provider returned before READY" >&2
    exit 1
  }
}

assert_live_values() { # usage: assert_live_values <phase-label> <a|b>
  local id pid got want
  for id in "${SUBJECTS[@]}"; do
    pid=$(record "${id}" '.physicalId')
    got=$(live_value "${id}" "${pid}")
    want=$(expected "${id}" "$2")
    [ "${got}" = "${want}" ] || { echo "FAIL: $1: ${id} (${pid}) holds '${got}', expected '${want}'" >&2; exit 1; }
  done
}

assert_layers() { # usage: assert_layers <phase-label> <sdk|cc-api>
  local id layer
  for id in "${SUBJECTS[@]}"; do
    layer=$(record "${id}" '.provisionedBy')
    [ "${layer}" = "$2" ] || { echo "FAIL: $1: ${id} recorded provisionedBy=${layer}, expected $2" >&2; exit 1; }
  done
}

RECREATE_FLAGS=()
PIN_FLAGS=()
for id in "${SUBJECTS[@]}"; do
  RECREATE_FLAGS+=(--recreate-via-cc-api "${id}")
  PIN_FLAGS+=(--pin-cc-api "${id}")
done

# A witness has two fields, so a missing one prints `None` beside the other; hence grep -w.
witness_ok() { # usage: witness_ok <witness>
  [ -n "$1" ] && ! grep -qw None <<<"$1"
}

P0=()
P1=()
W0=()
W1=()

# Destroy leaves AgentCore's per-runtime log groups. Keep the prefix literal so this sweep cannot
# widen.
sweep_runtime_log_groups() { (
  set +eu
  set +o pipefail
  local name
  aws logs describe-log-groups --log-group-name-prefix "/aws/bedrock-agentcore/runtimes/cdkd_reroute_ct6_" \
    --region "${REGION}" --query 'logGroups[].logGroupName' --output text 2>/dev/null | tr '\t' '\n' |
    while IFS= read -r name || [ -n "${name}" ]; do
      [ -n "${name}" ] || continue
      aws logs delete-log-group --log-group-name "${name}" --region "${REGION}" >/dev/null 2>&1
    done
  return 0
); }

cleanup() {
  echo "==> Cleanup"
  set +eu
  local destroy_rc=1 destroy_out=""
  if [ -f "${LOCAL_DIST}" ]; then
    destroy_out=$(node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes 2>&1)
    destroy_rc=$?
    if [ "${destroy_rc}" -ne 0 ] && ! grep -q 'No state found' <<<"${destroy_out}"; then
      echo "WARN: cdkd state destroy exited ${destroy_rc}; state was kept, so check the account for leftovers" >&2
    fi
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  sweep_runtime_log_groups
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null 2>&1
TEMPLATE="cdk.out/${STACK}.template.json"
[ -f "${TEMPLATE}" ] || { echo "FAIL: no synth template at ${TEMPLATE}" >&2; exit 1; }
for id in "${SUBJECTS[@]}"; do
  jq -e --arg k "${id}" '.Resources[$k]' "${TEMPLATE}" >/dev/null || { echo "FAIL: ${TEMPLATE} declares no ${id}" >&2; exit 1; }
done
echo "==> Phase 1: Deploy (SDK route by default -- no type under test has SDK-unwired properties)"
env CDKD_TEST_PHASE=base \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
load_state
assert_layers "phase 1 (fresh deploy)" sdk
assert_ready_now "phase 1" "$(record RerouteRuntime '.physicalId')"
for i in "${!SUBJECTS[@]}"; do
  id=${SUBJECTS[$i]}
  P0[$i]=$(record "${id}" '.physicalId')
  form_ok "${id}" "${P0[$i]}" || { echo "FAIL: the SDK provider recorded ${id} as '${P0[$i]}', not the expected id form" >&2; exit 1; }
  W0[$i]=$(witness "${id}" "${P0[$i]}")
  witness_ok "${W0[$i]}" || { echo "FAIL: no identity witness for ${id}" >&2; exit 1; }
done
assert_live_values "phase 1 (SDK create)" a
echo "    OK: all ${#SUBJECTS[@]} created on the SDK route"

echo "==> Phase 2: force each resource onto Cloud Control (--recreate-via-cc-api)"
GENERATION=2
env CDKD_TEST_PHASE=seed \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    "${RECREATE_FLAGS[@]}" --force-stateful-recreation --yes
load_state
assert_layers "phase 2 (after --recreate-via-cc-api)" cc-api
wait_ready "$(record RerouteRuntime '.physicalId')"
for i in "${!SUBJECTS[@]}"; do
  id=${SUBJECTS[$i]}
  P1[$i]=$(record "${id}" '.physicalId')
  form_ok "${id}" "${P1[$i]}" || {
    echo "FAIL: Cloud Control recorded ${id} as '${P1[$i]}', not the form the SDK provider records ('${P0[$i]}')" >&2
    exit 1
  }
  W1[$i]=$(witness "${id}" "${P1[$i]}")
  witness_ok "${W1[$i]}" || { echo "FAIL: no identity witness for ${id} after the recreate" >&2; exit 1; }
  [ "${W1[$i]}" != "${W0[$i]}" ] || {
    echo "FAIL: the recreate kept ${id}'s witness (${W0[$i]}); it was not recreated, so the witness cannot prove phase 5" >&2
    exit 1
  }
done
assert_live_values "phase 2 (CC recreate)" b
echo "    OK: all ${#SUBJECTS[@]} pinned to Cloud Control with fresh witnesses"

echo "==> Phase 3: the plan ANNOUNCES each return"
# `pinned`, not `flip`: seed already declares flip's values, and cdkd diff marks only changed
# resources.
DIFF_OUT=$(env CDKD_TEST_PHASE=pinned \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 || true)
for id in "${SUBJECTS[@]}"; do
  row=$(grep -F "] ${id} (AWS::" <<<"${DIFF_OUT}" || true)
  [ -n "${row}" ] || { echo "FAIL: cdkd diff shows no change row for ${id}" >&2; printf '%s\n' "${DIFF_OUT}" >&2; exit 1; }
  grep -qF '[returning to SDK provider]' <<<"${row}" || {
    echo "FAIL: cdkd diff did not announce ${id}'s return: ${row}" >&2
    exit 1
  }
done
if grep -q 'via CC API: sticky' <<<"${DIFF_OUT}"; then
  echo "FAIL: cdkd diff still renders the sticky tag for a resource about to leave Cloud Control" >&2
  printf '%s\n' "${DIFF_OUT}" >&2
  exit 1
fi
echo "    OK: plan says 'returning to SDK provider' for all ${#SUBJECTS[@]}"

echo "==> Phase 4: --pin-cc-api DECLINES each flip"
env CDKD_TEST_PHASE=pinned \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    "${PIN_FLAGS[@]}" --yes
load_state
assert_layers "phase 4 (--pin-cc-api)" cc-api
wait_ready "$(record RerouteRuntime '.physicalId')"
for i in "${!SUBJECTS[@]}"; do
  id=${SUBJECTS[$i]}
  [ "$(record "${id}" '.physicalId')" = "${P1[$i]}" ] || { echo "FAIL: the pinned deploy changed ${id}'s id" >&2; exit 1; }
  [ "$(witness "${id}" "${P1[$i]}")" = "${W1[$i]}" ] || {
    echo "FAIL: the pinned Cloud Control update replaced ${id} (its witness changed)" >&2
    exit 1
  }
done
assert_live_values "phase 4 (CC update)" a
echo "    OK: all ${#SUBJECTS[@]} still on Cloud Control, updates applied via CC"

echo "==> Phase 5: THE ARM -- redeploy unpinned; each flip must be churn-free"
env CDKD_TEST_PHASE=flip \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
load_state
assert_layers "phase 5 (flip)" sdk
assert_ready_now "phase 5" "$(record RerouteRuntime '.physicalId')"
for i in "${!SUBJECTS[@]}"; do
  id=${SUBJECTS[$i]}
  p2=$(record "${id}" '.physicalId')
  [ "${p2}" = "${P1[$i]}" ] || {
    echo "FAIL: PHYSICAL ID CHURN across ${id}'s flip: ${P1[$i]} -> ${p2}. This type must not carry an 'sdk-coverage' exemption." >&2
    exit 1
  }
  w2=$(witness "${id}" "${p2}")
  [ "${w2}" = "${W1[$i]}" ] || {
    echo "FAIL: ${id}'s witness changed across the flip (${W1[$i]} -> ${w2}); the SDK provider replaced it" >&2
    exit 1
  }
done
assert_live_values "phase 5 (SDK update)" b
echo "    OK: same ids and witnesses, all ${#SUBJECTS[@]} records flipped to sdk, updates applied in place"

echo "==> Phase 6: no drift on the flipped records"
DRIFT_JSON=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --stack-region "${REGION}" --json >"${DRIFT_JSON}" 2>/dev/null
DRIFT_RC=$?
set -e
for id in "${SUBJECTS[@]}"; do
  bucket=$(jq -r --arg id "${id}" '[.. | objects | to_entries[]
    | select((.value | type) == "array") | .key as $bucket
    | .value[]? | objects | select(.logicalId == $id) | $bucket] | join(",")' \
    "${DRIFT_JSON}" 2>/dev/null || true)
  if [ "${DRIFT_RC}" -ne 0 ] || [ "${bucket}" != "clean" ]; then
    echo "FAIL: cdkd drift did not report ${id} clean after the flip (bucket '${bucket}', rc=${DRIFT_RC}):" >&2
    cat "${DRIFT_JSON}" >&2
    rm -f "${DRIFT_JSON}"
    exit 1
  fi
done
rm -f "${DRIFT_JSON}"
echo "    OK: cdkd drift reported all ${#SUBJECTS[@]} clean (rc=0)"

echo "==> Phase 7: Destroy + gone-probes"
TABLE_BUCKET_ARN=$(record RerouteTableBucket '.physicalId')
RUNTIME_ID=$(record RerouteRuntime '.physicalId')
EVALUATOR_ARN=$(record RerouteEvaluator '.physicalId')
EVAL_FN_NAME=$(output EvalFnName)
EVAL_FN_ROLE=$(output EvalFnRoleName)
RUNTIME_ROLE=$(output RuntimeRoleName)
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
# AgentCore deletes asynchronously and can stay DELETING for ~11 min, hence the 15 min budget.
assert_gone_within() { # usage: assert_gone_within "<leak description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  for _ in $(seq 1 180); do
    gone_probe "$@" && return 0
    sleep 5
  done
  echo "FAIL: ${desc} (still readable 15 min after destroy)" >&2
  exit 1
}
assert_gone "table bucket ${TABLE_BUCKET_ARN} survived destroy" \
  aws s3tables get-table-bucket --table-bucket-arn "${TABLE_BUCKET_ARN}" --region "${REGION}"
assert_gone_within "runtime ${RUNTIME_ID} survived destroy" \
  aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${RUNTIME_ID}" --region "${REGION}"
assert_gone_within "evaluator ${EVALUATOR_ARN} survived destroy" \
  aws bedrock-agentcore-control get-evaluator --evaluator-id "${EVALUATOR_ARN##*/}" --region "${REGION}"
assert_gone_within "phase-1 runtime ${P0[1]} survived its recreate" \
  aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${P0[1]}" --region "${REGION}"
assert_gone_within "phase-1 evaluator ${P0[2]} survived its recreate" \
  aws bedrock-agentcore-control get-evaluator --evaluator-id "${P0[2]##*/}" --region "${REGION}"
assert_gone "function ${EVAL_FN_NAME} survived destroy" \
  aws lambda get-function --function-name "${EVAL_FN_NAME}" --region "${REGION}"
assert_gone "role ${EVAL_FN_ROLE} survived destroy" aws iam get-role --role-name "${EVAL_FN_ROLE}"
assert_gone "role ${RUNTIME_ROLE} survived destroy" aws iam get-role --role-name "${RUNTIME_ROLE}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
sweep_runtime_log_groups
echo "    OK: destroyed clean"

echo "[verify] PASS -- cc-to-sdk-reroute-common-types-6 (physicalId parity observed on ${#SUBJECTS[@]} live resources)"
