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

STACK="StepFunctionsS3Stack"
BAD_STACK="StepFunctionsS3BadStack"
CODE_STACK="StepFunctionsS3MissingCodeStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ]; then
    for side in "${BAD_STACK}" "${CODE_STACK}"; do
      node "${LOCAL_DIST}" state destroy "${side}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes >/dev/null 2>&1
      if aws s3 ls "s3://${STATE_BUCKET:-}/cdkd/${side}/${REGION}/state.json" >/dev/null 2>&1; then
        echo "WARN: ${side} still has state; destroy it by hand" >&2
      fi
    done
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${BAD_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CODE_STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 0: a definition AWS refuses fails at once, though its role is new (#9783)"
BAD_RC=0
BAD_OUT=$(node "${LOCAL_DIST}" deploy "${BAD_STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes 2>&1) || BAD_RC=$?
echo "${BAD_OUT}"
if [ "${BAD_RC}" -eq 0 ] || ! grep -q 'InvalidDefinition' <<<"${BAD_OUT}"; then
  echo "FAIL: #9783 the refused definition did not end the deploy with InvalidDefinition (rc=${BAD_RC})" >&2
  exit 1
fi
if grep -q 'IAM-propagation retr' <<<"${BAD_OUT}"; then
  echo "FAIL: #9783 the refused definition was retried as IAM propagation" >&2
  exit 1
fi
node "${LOCAL_DIST}" destroy "${BAD_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
# IAM lists a deleted role for a few seconds.
for _ in 1 2 3 4 5 6; do
  BAD_ROLES=$(aws iam list-roles --query "Roles[?contains(RoleName, '${BAD_STACK}')].RoleName" --output text)
  if [ -z "${BAD_ROLES}" ] || [ "${BAD_ROLES}" = "None" ]; then break; fi
  sleep 5
done
if [ -n "${BAD_ROLES}" ] && [ "${BAD_ROLES}" != "None" ]; then
  echo "FAIL: #9783 the failed deploy left a role: ${BAD_ROLES}" >&2
  exit 1
fi
echo "    OK: InvalidDefinition on the first answer, nothing left"

echo "==> Phase 0b: a code object that is not in S3 fails at once, on update and on create (#9928)"
code_deploy() { # usage: code_deploy <mode>
  node "${LOCAL_DIST}" deploy "${CODE_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    -c codeBucket="${STATE_BUCKET}" -c code="$1" --yes --verbose 2>&1
}
CODE_OUT=$(code_deploy inline) || {
  echo "${CODE_OUT}" | tail -40
  echo "FAIL: #9928 the baseline deploy of ${CODE_STACK} failed" >&2
  exit 1
}
for mode in missing missing-new; do
  CODE_RC=0
  CODE_OUT=$(code_deploy "${mode}") || CODE_RC=$?
  if [ "${CODE_RC}" -eq 0 ] || ! grep -q 'S3 Error Code: NoSuchKey' <<<"${CODE_OUT}"; then
    echo "${CODE_OUT}" | tail -40
    echo "FAIL: #9928 ${mode}: the missing object did not end the deploy with NoSuchKey (rc=${CODE_RC})" >&2
    exit 1
  fi
  # The hash keeps the function's role (NewServiceRole...) out.
  if grep -E 'Retrying (Existing|New)[0-9A-F]{8} ' <<<"${CODE_OUT}"; then
    echo "FAIL: #9928 ${mode}: the missing object was retried" >&2
    exit 1
  fi
done
node "${LOCAL_DIST}" destroy "${CODE_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  -c codeBucket="${STATE_BUCKET}" -c code=inline --force
assert_gone "state of ${CODE_STACK} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${CODE_STACK}/${REGION}/state.json"
CODE_FNS=$(aws lambda list-functions --region "${REGION}" --query "Functions[?contains(FunctionName, '${CODE_STACK}')].FunctionName" --output text)
if [ -n "${CODE_FNS}" ] && [ "${CODE_FNS}" != "None" ]; then
  echo "FAIL: #9928 a function is left: ${CODE_FNS}" >&2
  exit 1
fi
for _ in 1 2 3 4 5 6; do
  CODE_ROLES=$(aws iam list-roles --query "Roles[?contains(RoleName, '${CODE_STACK}')].RoleName" --output text)
  if [ -z "${CODE_ROLES}" ] || [ "${CODE_ROLES}" = "None" ]; then break; fi
  sleep 5
done
if [ -n "${CODE_ROLES}" ] && [ "${CODE_ROLES}" != "None" ]; then
  echo "FAIL: #9928 a role is left: ${CODE_ROLES}" >&2
  exit 1
fi
echo "    OK: NoSuchKey on the first answer, nothing left"

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

SM_ARN=$(echo "${STATE}" | jq -r '.resources.StateMachine.physicalId // empty')
if [ -z "${SM_ARN}" ] || [ "${SM_ARN}" = "null" ]; then
  echo "FAIL: could not resolve StateMachine ARN from state" >&2
  echo "${STATE}" | jq . >&2
  exit 1
fi
echo "    resolved state machine ARN: ${SM_ARN}"

DEFINITION=$(aws stepfunctions describe-state-machine \
  --state-machine-arn "${SM_ARN}" --region "${REGION}" \
  --query 'definition' --output text 2>/dev/null)
if [ -z "${DEFINITION}" ] || [ "${DEFINITION}" = "None" ]; then
  echo "FAIL: describe-state-machine returned an empty definition - DefinitionS3Location did not reach AWS" >&2
  exit 1
fi

if ! echo "${DEFINITION}" | jq -e '.States.Greet.Type == "Pass"' >/dev/null 2>&1; then
  echo "FAIL: deployed definition is not the ASL from S3 (no Pass state 'Greet'). Got:" >&2
  echo "${DEFINITION}" >&2
  exit 1
fi
echo "    OK: state machine definition was sourced from the S3 object (DefinitionS3Location reached AWS)"

GREETING=$(echo "${DEFINITION}" | jq -r '.States.Greet.Result // empty')
if [ "${GREETING}" != "hello-from-cdkd" ]; then
  echo "FAIL: \${Greeting} substitution not applied - Result is '${GREETING}', expected 'hello-from-cdkd'" >&2
  echo "${DEFINITION}" >&2
  exit 1
fi
if grep -q '${Greeting}' <<<"${DEFINITION}"; then
  echo "FAIL: raw \${Greeting} token still present in deployed definition (substitution not applied)" >&2
  exit 1
fi
echo "    OK: DefinitionSubstitutions applied to the S3 body (\${Greeting} -> hello-from-cdkd)"

resolve_sm_arn() {
  local prefix="$1" state="$2" arns
  arns=$(echo "${state}" | jq -r --arg p "${prefix}" \
    '.resources | to_entries[] | select(.key | startswith($p)) | select(.value.resourceType == "AWS::StepFunctions::StateMachine") | .value.physicalId')
  if [ -z "${arns}" ] || [ "$(printf '%s\n' "${arns}" | wc -l | tr -d ' ')" != "1" ]; then
    echo "FAIL: expected exactly one StateMachine with logical id prefix '${prefix}' in state, got: '${arns}'" >&2
    exit 1
  fi
  printf '%s' "${arns}"
}
assert_inline_result() {
  local arn="$1" state_name="$2" token="$3" expected="$4" def got
  if ! def=$(aws stepfunctions describe-state-machine --state-machine-arn "${arn}" \
    --region "${REGION}" --query 'definition' --output text); then
    echo "FAIL: #5298 describe-state-machine failed for ${state_name} (${arn})" >&2
    return 1
  fi
  got=$(echo "${def}" | jq -r --arg s "${state_name}" '.States[$s].Result // empty')
  if [ "${got}" != "${expected}" ]; then
    echo "FAIL: #5298 inline DefinitionSubstitutions not applied on ${state_name} - Result is '${got}', expected '${expected}'" >&2
    echo "${def}" >&2
    exit 1
  fi
  if grep -qF "\${${token}}" <<<"${def}"; then
    echo "FAIL: #5298 raw \${${token}} token still present in ${state_name}'s deployed definition" >&2
    exit 1
  fi
  echo "    OK: ${state_name} Result is '${expected}' (inline \${${token}} substituted)"
}

assert_yaml_result() { # usage: assert_yaml_result <arn> <greeting> <count>
  local arn="$1" def got want
  if ! def=$(aws stepfunctions describe-state-machine --state-machine-arn "${arn}" \
    --region "${REGION}" --query 'definition' --output text); then
    echo "FAIL: #9782 describe-state-machine failed for ${arn}" >&2
    return 1
  fi
  got=$(echo "${def}" | jq -cS '.States.Greet.Result')
  want=$(jq -cnS --arg g "$2" --argjson c "$3" \
    '{text: $g, count: $c, enabled: true, ratio: 1.0, day: "2024-01-01", quoted: "007"}')
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: #9782 the YAML definition reached AWS as '${got}', expected '${want}'" >&2
    exit 1
  fi
  # jq may print 1.0 as 1, so this reads the raw text.
  if ! grep -qE '"ratio": ?1\.0[,}]' <<<"${def}"; then
    echo "FAIL: #9782 a whole-number float lost its fraction: ${def}" >&2
    exit 1
  fi
  echo "    OK: YAML definition sent as JSON (${got})"
}

YAML_ARN=$(resolve_sm_arn "YamlMachine" "${STATE}")
MOVED_ARN=$(resolve_sm_arn "MovedMachine" "${STATE}")
assert_yaml_result "${YAML_ARN}" "yaml-hello" 1
assert_inline_result "${MOVED_ARN}" "Greet" "Greeting" "moved-hello"

CHAIN_ARN=$(resolve_sm_arn "ChainMachine" "${STATE}")
OBJECT_ARN=$(resolve_sm_arn "ObjectMachine" "${STATE}")
echo "    resolved ChainMachine ARN: ${CHAIN_ARN}"
echo "    resolved ObjectMachine ARN: ${OBJECT_ARN}"
assert_inline_result "${CHAIN_ARN}" "InlineGreet" "InlineGreeting" "inline-hello-v1"
assert_inline_result "${OBJECT_ARN}" "ObjectGreet" "ObjectGreeting" "object-hello-v1"

echo "==> Phase 1b: redeploy with -c phase=2 (inline DefinitionSubstitutions values change)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  -c phase=2 \
  --yes

STATE2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
CHAIN_ARN2=$(resolve_sm_arn "ChainMachine" "${STATE2}")
OBJECT_ARN2=$(resolve_sm_arn "ObjectMachine" "${STATE2}")
if [ "${CHAIN_ARN2}" != "${CHAIN_ARN}" ] || [ "${OBJECT_ARN2}" != "${OBJECT_ARN}" ]; then
  echo "FAIL: #5298 a DefinitionSubstitutions-only change replaced a state machine (expected an in-place update)" >&2
  echo "    ChainMachine: ${CHAIN_ARN} -> ${CHAIN_ARN2}" >&2
  echo "    ObjectMachine: ${OBJECT_ARN} -> ${OBJECT_ARN2}" >&2
  exit 1
fi
echo "    OK: both inline machines updated in place (ARNs unchanged)"
assert_inline_result "${CHAIN_ARN}" "InlineGreet" "InlineGreeting" "inline-hello-v2"
assert_inline_result "${OBJECT_ARN}" "ObjectGreet" "ObjectGreeting" "object-hello-v2"

MOVED_ARN2=$(resolve_sm_arn "MovedMachine" "${STATE2}")
if [ "${MOVED_ARN2}" != "${MOVED_ARN}" ]; then
  echo "FAIL: #9782 moving a definition from JSON to YAML replaced the state machine: ${MOVED_ARN} -> ${MOVED_ARN2}" >&2
  exit 1
fi
assert_yaml_result "${MOVED_ARN}" "moved-hello" 2

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

# DeleteStateMachine is async: a successful describe showing DELETING is not a failure.
assert_sm_deleted() { # usage: assert_sm_deleted <arn>
  local arn="$1" sm_status
  if gone_probe aws stepfunctions describe-state-machine --state-machine-arn "${arn}" --region "${REGION}"; then
    sm_status="GONE"
  elif ! sm_status=$(aws stepfunctions describe-state-machine --state-machine-arn "${arn}" \
      --region "${REGION}" --query 'status' --output text 2>&1); then
    # The machine can finish deleting between gone_probe and this requery, so a not-found error
    # here means GONE.
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${sm_status}" \
      && sm_status="GONE" \
      || { echo "FAIL: describe-state-machine requery undetermined: ${sm_status}" >&2; exit 1; }
  fi
  case "${sm_status}" in
    GONE | DELETING | DELETED)
      echo "    OK: state machine ${arn} is deleted or async-deleting (status=${sm_status})"
      ;;
    *)
      echo "FAIL: state machine ${arn} is still '${sm_status}' after destroy" >&2
      exit 1
      ;;
  esac
}
assert_sm_deleted "${SM_ARN}"
assert_sm_deleted "${CHAIN_ARN}"
assert_sm_deleted "${OBJECT_ARN}"
assert_sm_deleted "${YAML_ARN}"
assert_sm_deleted "${MOVED_ARN}"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo "    NOTE: bootstrap-bucket asset object persists by design (cdkd does not delete the CDK bootstrap bucket)"

echo ""
echo "==> stepfunctions-s3-definition test passed (DefinitionS3Location fetch + DefinitionSubstitutions applied to S3 and inline bodies on create and update + clean destroy)"
echo "[verify] PASS"
