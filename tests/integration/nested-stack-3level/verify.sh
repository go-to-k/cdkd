#!/usr/bin/env bash

set -euo pipefail
export AWS_PAGER=""

# gone = a not-found error only; other failures abort. The `aws` guard stops "command not found"
# reading as gone.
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

. ../s3-versions.sh

CDKD="node ../../../dist/cli.js"
AWS_REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"

STACK="CdkdNestedStack3LevelExample"
CHILD="${STACK}~Child"
GRANDCHILD="${STACK}~Child~Grandchild"
GREATGRANDCHILD="${STACK}~Child~Grandchild~GreatGrandchild"
FRAMED="${STACK}~Framed"
FRAMED_GC="${STACK}~Framed~FramedGrandchild"
CHANGED_VALUE="cdkd-3level-ggc-CHANGED"
LEVELS=("${STACK}" "${CHILD}" "${GRANDCHILD}" "${GREATGRANDCHILD}" "${FRAMED}" "${FRAMED_GC}")

# SECRET_NAME must match lib/nested-stack-3level.ts; the odd plaintext keeps "appears nowhere"
# greps from colliding.
SECRET_NAME="cdkd-3level-secret-${ACCOUNT_ID}"
HANDOFF_PW_VALUE="h4ndoff-3level-pl4intext-3094"
HANDOFF_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:handoff::}}"
HANDOFF_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:handoff:AWSCURRENT:}}"

# Frames must match lib/nested-stack-3level.ts. Bare 2-char secrets are ungreppable, so scans grep
# the FRAMED plaintext.
PIN_SSM_PARAM_NAME="cdkd-3level-pinssm-${ACCOUNT_ID}"
PIN_SSM_VALUE="Jx"
PIN_OUT_VALUE="Zq"
PIN_SSM_FRAMED="pin3156s:${PIN_SSM_VALUE}"
PIN_OUT_FRAMED="pin3156o:${PIN_OUT_VALUE}@${AWS_REGION}"
PIN_SSM_EXPR="pin3156s:{{resolve:ssm:${PIN_SSM_PARAM_NAME}}}"
PIN_OUT_EXPR="pin3156o:{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pin}}@${AWS_REGION}"
# Each frame needs its own prefix: the carry records one frame per value in a row.
PIN_NEST_FRAMED="pin3306n:${PIN_SSM_VALUE}"
PIN_VAR_FRAMED="pin3306v:${PIN_SSM_VALUE}"
PIN_IF_FRAMED="pin3306i:${PIN_SSM_VALUE}"
PIN_NEST_EXPR="pin3306n:{{resolve:ssm:${PIN_SSM_PARAM_NAME}}}"
PIN_VAR_EXPR="pin3306v:{{resolve:ssm:${PIN_SSM_PARAM_NAME}}}"
PIN_IF_EXPR="pin3306i:{{resolve:ssm:${PIN_SSM_PARAM_NAME}}}"
FRAMED_PLAINTEXTS=("${PIN_SSM_FRAMED}" "${PIN_OUT_FRAMED}" "${PIN_NEST_FRAMED}" "${PIN_VAR_FRAMED}" "${PIN_IF_FRAMED}")
for v in "${PIN_SSM_VALUE}" "${PIN_OUT_VALUE}"; do
  if [[ -z "${v}" || ${#v} -ge 4 ]]; then
    echo "FAIL: premise: a #3156 secret must be 1-3 characters, or the needle mask covers it and the arm tests nothing" >&2
    exit 1
  fi
done
if [[ "${PIN_SSM_VALUE}" == "${PIN_OUT_VALUE}" ]]; then
  echo "FAIL: premise: the two #3156 secrets must differ, or one frame's entry masks the other and that half is vacuous" >&2
  exit 1
fi

# W1 names must match lib/nested-stack-3level.ts. Scans cover the plaintext and both base64
# encodings of the script.
W1_PARAM_NAME="cdkd-3level-w1-${ACCOUNT_ID}"
W1_PW_VALUE="w1nput-3level-pl4intext-4543"
w1_script() { printf '#!/bin/bash\nINPUT=%s\nPW=%s\n' "$1" "${W1_PW_VALUE}"; }
W1_ONE_B64=$(w1_script one | base64 | tr -d '\n')
W1_TWO_B64=$(w1_script two | base64 | tr -d '\n')
if [[ -z "${W1_ONE_B64}" || -z "${W1_TWO_B64}" || "${W1_ONE_B64}" == "${W1_TWO_B64}" ]] \
  || [[ "$(printf '%s' "${W1_TWO_B64}" | base64 --decode)" != "$(w1_script two)" ]]; then
  echo "FAIL: premise: could not derive two distinct, round-tripping encodings of the #4543 script -- the arm would be vacuous" >&2
  exit 1
fi
W1_PLAINTEXTS=("${W1_PW_VALUE}" "${W1_ONE_B64}" "${W1_TWO_B64}")

# Names must match lib/nested-stack-3level.ts. Both script encodings carry the w1 plaintext, so
# scans cover them.
R4565_PARAM_NAME="cdkd-3level-r4565-${ACCOUNT_ID}"
T4565_NAME_ONE="cdkd-3level-t4565-${ACCOUNT_ID}-one"
T4565_NAME_TWO="cdkd-3level-t4565-${ACCOUNT_ID}-two"
r4565_script() { printf '#!/bin/bash\nTARGET=%s\nPW=%s\n' "$1" "${W1_PW_VALUE}"; }
R4565_ONE_B64=$(r4565_script "${T4565_NAME_ONE}" | base64 | tr -d '\n')
R4565_TWO_B64=$(r4565_script "${T4565_NAME_TWO}" | base64 | tr -d '\n')
if [[ -z "${R4565_ONE_B64}" || -z "${R4565_TWO_B64}" || "${R4565_ONE_B64}" == "${R4565_TWO_B64}" ]] \
  || [[ "$(printf '%s' "${R4565_TWO_B64}" | base64 --decode)" != "$(r4565_script "${T4565_NAME_TWO}")" ]]; then
  echo "FAIL: premise: could not derive two distinct, round-tripping encodings of the #4565 script -- the arm would be vacuous" >&2
  exit 1
fi
W1_PLAINTEXTS+=("${R4565_ONE_B64}" "${R4565_TWO_B64}")

SSM_PARAM_NAMES=()
SNS_TOPIC_ARNS=()

cleanup() {
  local rc=$?
  echo ""
  echo "==> Cleanup (errors during this block are tolerated)"
  remove_injected_1989 >/dev/null 2>&1 || true
  ${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery --region "${AWS_REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${PIN_SSM_PARAM_NAME}" --region "${AWS_REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${W1_PARAM_NAME}" --region "${AWS_REGION}" >/dev/null 2>&1 || true
  local p4565
  for p4565 in "${R4565_PARAM_NAME}" "${T4565_NAME_ONE}" "${T4565_NAME_TWO}"; do
    aws ssm delete-parameter --name "${p4565}" --region "${AWS_REGION}" >/dev/null 2>&1 || true
  done
  # NONCURRENT only: on failure traps a live state.json may be the only record of standing
  # resources.
  local lvl
  for lvl in "${LEVELS[@]}"; do
    s3_purge_prefix_versions "${STATE_BUCKET}" "$(s3_stack_prefix "${lvl}" "${AWS_REGION}")" noncurrent || true
  done
  exit ${rc}
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

state_key_uri() {
  echo "s3://${STATE_BUCKET}/cdkd/$1/${AWS_REGION}/state.json"
}

fetch_state() {
  aws s3 cp "$(state_key_uri "$1")" - 2>/dev/null
}

# cleanup must remove the injected record: destroy would skip it, keep that level's state and fail
# the teardown.
INJECTED_1989="Cdkd1989Injected"
# Refuse an empty document: a failed jq piped to `s3 cp` would blank the state.json and orphan its
# resources.
write_ggc_state_1989() {
  [[ -n "$1" ]] || { echo "refusing to write an empty ${GREATGRANDCHILD} state.json" >&2; return 1; }
  aws s3 cp - "$(state_key_uri "${GREATGRANDCHILD}")" >/dev/null <<<"$1" || return 1
}
inject_1989() {
  local ggc_json new_json
  ggc_json=$(fetch_state "${GREATGRANDCHILD}") || return 1
  [[ -n "${ggc_json}" ]] || return 1
  new_json=$(jq --arg id "${INJECTED_1989}" '.resources[$id] = {
      physicalId: "cdkd-1989-not-composite",
      resourceType: "AWS::AppSync::Resolver",
      properties: {},
      attributes: {},
      dependencies: [],
      provisionedBy: "sdk"
    }' <<<"${ggc_json}") || return 1
  write_ggc_state_1989 "${new_json}" || return 1
}
remove_injected_1989() {
  local ggc_json new_json
  ggc_json=$(fetch_state "${GREATGRANDCHILD}") || return 1
  [[ -n "${ggc_json}" ]] || return 1
  new_json=$(jq --arg id "${INJECTED_1989}" 'del(.resources[$id])' <<<"${ggc_json}") || return 1
  write_ggc_state_1989 "${new_json}" || return 1
}

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo ""
echo "==> Building cdkd"
(cd ../../.. && vp run build) >/dev/null

echo ""
echo "==> Step 0: create the out-of-band secret ${SECRET_NAME}"
aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
  --force-delete-without-recovery --region "${AWS_REGION}" >/dev/null 2>&1 || true
# Force-delete is asynchronous, so the create retries while a prior run's secret is still pending
# deletion.
created=0
create_err=""
for attempt in 1 2 3 4 5 6; do
  if create_err=$(aws secretsmanager create-secret --name "${SECRET_NAME}" \
       --secret-string "{\"handoff\":\"${HANDOFF_PW_VALUE}\",\"pin\":\"${PIN_OUT_VALUE}\",\"w1\":\"${W1_PW_VALUE}\"}" \
       --region "${AWS_REGION}" 2>&1 >/dev/null); then
    created=1
    break
  fi
  [[ ${attempt} -lt 6 ]] && sleep 5
done
if [[ ${created} -ne 1 ]]; then
  echo "FAIL: could not create the out-of-band secret ${SECRET_NAME} after 6 attempts; last error: ${create_err}" >&2
  exit 1
fi
# Must be SecureString: a plain String is public config that stays resolved, so the `ssm` arm
# would test nothing.
aws ssm put-parameter --name "${PIN_SSM_PARAM_NAME}" --type SecureString \
  --value "${PIN_SSM_VALUE}" --overwrite --region "${AWS_REGION}" >/dev/null
PIN_SSM_TYPE=$(aws ssm get-parameter --name "${PIN_SSM_PARAM_NAME}" --region "${AWS_REGION}" \
  --query 'Parameter.Type' --output text)
if [[ "${PIN_SSM_TYPE}" != "SecureString" ]]; then
  echo "FAIL: premise: ${PIN_SSM_PARAM_NAME} is a ${PIN_SSM_TYPE}, not a SecureString" >&2
  exit 1
fi

echo ""
echo "==> Step 1: deploy ${STACK} (root -> Child -> Grandchild -> GreatGrandchild)"
# Scan before echoing; judge rc after both, so a failed deploy still logs its output.
scan_output() { # scan_output <label> <text> -- FAIL (without echoing) on the plaintext
  local plaintext
  for plaintext in "${HANDOFF_PW_VALUE}" "${FRAMED_PLAINTEXTS[@]}" "${W1_PLAINTEXTS[@]}"; do
    if grep -qF "${plaintext}" <<<"$2"; then
      echo "FAIL: $1 printed a secret plaintext" >&2
      exit 1
    fi
  done
}
set +e
DEPLOY_OUT=$(${CDKD} deploy ${STACK} \
  --region "${AWS_REGION}" \
  --state-bucket "${STATE_BUCKET}" \
  --yes --verbose 2>&1)
DEPLOY_RC=$?
set -e
scan_output "cdkd deploy --verbose" "${DEPLOY_OUT}"
# 0 = all lines holding prefix end `<prefix>***`, 1 = not, 2 = none. Prints nothing: a line may
# hold a bare secret.
masked_whole() {
  awk -v p="$2" 'index($0, p) { n++; if (substr($0, length($0) - length(p) - 2) != p "***") bad = 1 }
    END { exit n == 0 ? 2 : (bad ? 1 : 0) }' <<<"$1"
}
GC_LINE_PREFIXES=()
for name in GcSsmPass GcSsmWrap GcOutPass GcOutWrap GcNestPass GcVarPass GcIfPass; do
  GC_LINE_PREFIXES+=("Parameter ${name}: using user-provided value " "Resolved Ref to parameter: ${name} resolved to ")
done
for prefix in "${GC_LINE_PREFIXES[@]}"; do
  rc=0
  masked_whole "${DEPLOY_OUT}" "${prefix}" || rc=$?
  if [[ ${rc} -eq 1 ]]; then
    echo "FAIL: #3156: a '${prefix}...' line is not masked whole (output withheld: it may carry the secret)" >&2
    exit 1
  fi
done
echo "${DEPLOY_OUT}"
if [[ ${DEPLOY_RC} -ne 0 ]]; then
  echo "FAIL: cdkd deploy exited ${DEPLOY_RC}" >&2
  exit 1
fi
if ! grep -qF "${STACK}" <<<"${DEPLOY_OUT}"; then
  echo "FAIL: premise: the captured deploy output does not mention ${STACK} (nothing was captured)" >&2
  exit 1
fi
echo "  OK: the deploy's --verbose output carries no plaintext"
W1_VERSION_STEP1=$(aws ssm get-parameter --name "${W1_PARAM_NAME}" --region "${AWS_REGION}" \
  --query 'Parameter.Version' --output text)
case "${W1_VERSION_STEP1}" in
  '' | *[!0-9]*)
    echo "FAIL: premise: ${W1_PARAM_NAME}'s version after Step 1 did not read as a number (${W1_VERSION_STEP1})" >&2
    exit 1
    ;;
esac
R4565_VERSION_STEP1=$(aws ssm get-parameter --name "${R4565_PARAM_NAME}" --region "${AWS_REGION}" \
  --query 'Parameter.Version' --output text)
case "${R4565_VERSION_STEP1}" in
  '' | *[!0-9]*)
    echo "FAIL: premise: ${R4565_PARAM_NAME}'s version after Step 1 did not read as a number (${R4565_VERSION_STEP1})" >&2
    exit 1
    ;;
esac

for prefix in "${GC_LINE_PREFIXES[@]}"; do
  rc=0
  masked_whole "${DEPLOY_OUT}" "${prefix}" || rc=$?
  if [[ ${rc} -ne 0 ]]; then
    echo "FAIL: #3156: no '${prefix}***' line in the deploy's --verbose output (masked_whole rc=${rc})" >&2
    exit 1
  fi
done
echo "  OK: #3156: the grandchild's parameter and Ref lines are present and masked whole"

echo ""
echo "==> Step 2: per-level state files + v6 parent fields"

assert_level() {
  local key="$1" expectedParent="$2" expectedLogicalId="$3"
  local json
  if ! json=$(fetch_state "${key}"); then
    echo "FAIL: missing state file at $(state_key_uri "${key}")"
    exit 1
  fi
  local actualName
  actualName=$(echo "${json}" | jq -r '.stackName')
  if [[ "${actualName}" != "${key}" ]]; then
    echo "FAIL: state ${key} has stackName='${actualName}' (expected '${key}')"
    exit 1
  fi
  local actualParent actualLogicalId
  actualParent=$(echo "${json}" | jq -r 'if has("parentStack") then .parentStack else "null" end')
  actualLogicalId=$(echo "${json}" | jq -r 'if has("parentLogicalId") then .parentLogicalId else "null" end')
  if [[ "${actualParent}" != "${expectedParent}" ]]; then
    echo "FAIL: state ${key} parentStack='${actualParent}' (expected '${expectedParent}')"
    exit 1
  fi
  if [[ "${actualLogicalId}" != "${expectedLogicalId}" ]]; then
    echo "FAIL: state ${key} parentLogicalId='${actualLogicalId}' (expected '${expectedLogicalId}')"
    exit 1
  fi
  echo "  OK: ${key} (parentStack='${actualParent}', parentLogicalId='${actualLogicalId}')"

  local ssm sns
  while IFS= read -r ssm; do
    [[ -n "${ssm}" ]] && SSM_PARAM_NAMES+=("${ssm}")
  done < <(echo "${json}" | jq -r '.resources | to_entries[] | select(.value.resourceType=="AWS::SSM::Parameter") | .value.physicalId')
  while IFS= read -r sns; do
    [[ -n "${sns}" ]] && SNS_TOPIC_ARNS+=("${sns}")
  done < <(echo "${json}" | jq -r '.resources | to_entries[] | select(.value.resourceType=="AWS::SNS::Topic") | .value.physicalId')
}

assert_level "${STACK}"           "null"            "null"
assert_level "${CHILD}"           "${STACK}"        "Child"
assert_level "${GRANDCHILD}"      "${CHILD}"        "Grandchild"
assert_level "${GREATGRANDCHILD}" "${GRANDCHILD}"   "GreatGrandchild"
assert_level "${FRAMED}"          "${STACK}"        "Framed"
assert_level "${FRAMED_GC}"       "${FRAMED}"       "FramedGrandchild"

if [[ ${#SSM_PARAM_NAMES[@]} -ne 16 ]]; then
  echo "FAIL: expected 16 SSM parameters across the tree, found ${#SSM_PARAM_NAMES[@]}: ${SSM_PARAM_NAMES[*]}"
  exit 1
fi
if [[ ${#SNS_TOPIC_ARNS[@]} -ne 2 ]]; then
  echo "FAIL: expected 2 SNS topics across the tree, found ${#SNS_TOPIC_ARNS[@]}: ${SNS_TOPIC_ARNS[*]}"
  exit 1
fi
echo "  OK: 6 state files, 16 SSM params + 2 SNS topics collected across all levels"

echo ""
echo "==> Step 3: each level's AWS resource exists"
for name in "${SSM_PARAM_NAMES[@]}"; do
  if ! aws ssm get-parameter --name "${name}" --region "${AWS_REGION}" >/dev/null 2>&1; then
    echo "FAIL: SSM parameter '${name}' not found on AWS after deploy"
    exit 1
  fi
  echo "  OK: SSM parameter exists: ${name}"
done
for arn in "${SNS_TOPIC_ARNS[@]}"; do
  if ! aws sns get-topic-attributes --topic-arn "${arn}" --region "${AWS_REGION}" >/dev/null 2>&1; then
    echo "FAIL: SNS topic '${arn}' not found on AWS after deploy"
    exit 1
  fi
  echo "  OK: SNS topic exists: ${arn}"
done

GGC_JSON=$(fetch_state "${GREATGRANDCHILD}")
GGC_VALUE=$(echo "${GGC_JSON}" | jq -r '.resources | to_entries[] | select(.value.resourceType=="AWS::SSM::Parameter") | .value.properties.Value')
if [[ "${GGC_VALUE}" != cdkd-3level-ggc-uses-root-topic:* ]]; then
  echo "FAIL: great-grandchild param value '${GGC_VALUE}' did not carry the downward root-topic Parameter"
  exit 1
fi
echo "  OK: downward Parameters forwarding reached depth=3 (value='${GGC_VALUE}')"

echo ""
echo "==> Step 3b: #3094 -- a secret through three levels, each leaf its own spelling"
ROOT_JSON=$(fetch_state "${STACK}")
CHILD_JSON=$(fetch_state "${CHILD}")
GC_JSON=$(fetch_state "${GRANDCHILD}")
jq_of() { # jq_of <json> <expr> -> raw value
  echo "$1" | jq -r "$2"
}
assert_eq() { # assert_eq <label> <actual> <expected> (values MASKED on mismatch)
  # Print LENGTHS only: the secrets are two characters, so any prefix can be the whole plaintext.
  if [[ "$2" != "$3" ]]; then
    echo "FAIL: $1" >&2
    echo "      expected: ***(len=${#3})" >&2
    echo "      actual:   ***(len=${#2})" >&2
    exit 1
  fi
  echo "  OK: $1"
}
assert_eq "root row keeps HandoffSecretA as its OWN expression" \
  "$(jq_of "${ROOT_JSON}" '.resources.Child.properties.Parameters.HandoffSecretA')" "${HANDOFF_EXPR_A}"
assert_eq "root row keeps HandoffSecretB as its OWN expression" \
  "$(jq_of "${ROOT_JSON}" '.resources.Child.properties.Parameters.HandoffSecretB')" "${HANDOFF_EXPR_B}"
assert_eq "child row keeps HandoffSecretA ({Ref}) as its OWN expression" \
  "$(jq_of "${CHILD_JSON}" '.resources.Grandchild.properties.Parameters.HandoffSecretA')" "${HANDOFF_EXPR_A}"
assert_eq "child row keeps HandoffSecretB ({Ref}) as its OWN expression" \
  "$(jq_of "${CHILD_JSON}" '.resources.Grandchild.properties.Parameters.HandoffSecretB')" "${HANDOFF_EXPR_B}"
GC_A="$(jq_of "${GC_JSON}" '.resources.SecretA.properties.Value')"
GC_B="$(jq_of "${GC_JSON}" '.resources.SecretB.properties.Value')"
if [[ "${GC_A}" == "${HANDOFF_EXPR_B}" || "${GC_B}" == "${HANDOFF_EXPR_A}" ]]; then
  echo "FAIL: a grandchild leaf persisted the OTHER spelling -- the three-level per-parameter carry collapsed onto the survivor (issue #3094 / #3093)" >&2
  exit 1
fi
if [[ "${GC_A}" == "${HANDOFF_PW_VALUE}" || "${GC_B}" == "${HANDOFF_PW_VALUE}" ]]; then
  echo "FAIL: a grandchild leaf persisted the secret PLAINTEXT (issue #3094)" >&2
  exit 1
fi
assert_eq "grandchild SecretA persists spelling A" "${GC_A}" "${HANDOFF_EXPR_A}"
assert_eq "grandchild SecretB persists spelling B" "${GC_B}" "${HANDOFF_EXPR_B}"
assert_eq "grandchild SecretA's observedProperties readback holds spelling A" \
  "$(jq_of "${GC_JSON}" '.resources.SecretA.observedProperties.Value // "<no readback>"')" "${HANDOFF_EXPR_A}"
assert_eq "grandchild SecretB's observedProperties readback holds spelling B" \
  "$(jq_of "${GC_JSON}" '.resources.SecretB.observedProperties.Value // "<no readback>"')" "${HANDOFF_EXPR_B}"
GC_A_NAME="$(jq_of "${GC_JSON}" '.resources.SecretA.physicalId')"
GC_B_NAME="$(jq_of "${GC_JSON}" '.resources.SecretB.physicalId')"
assert_eq "live SecretA holds the resolved plaintext" \
  "$(aws ssm get-parameter --name "${GC_A_NAME}" --region "${AWS_REGION}" --query 'Parameter.Value' --output text)" \
  "${HANDOFF_PW_VALUE}"
assert_eq "live SecretB holds the resolved plaintext" \
  "$(aws ssm get-parameter --name "${GC_B_NAME}" --region "${AWS_REGION}" --query 'Parameter.Value' --output text)" \
  "${HANDOFF_PW_VALUE}"
# Capture first: `$(fetch_state)` inside a here-string hides a failed fetch. No `| grep -q`
# (SIGPIPE under pipefail).
for lvl in "${LEVELS[@]}"; do
  lvl_json=$(fetch_state "${lvl}") || { echo "FAIL: could not fetch the state file of '${lvl}' for the plaintext scan" >&2; exit 1; }
  for plaintext in "${HANDOFF_PW_VALUE}" "${FRAMED_PLAINTEXTS[@]}" "${W1_PLAINTEXTS[@]}"; do
    if grep -qF "${plaintext}" <<<"${lvl_json}"; then
      echo "FAIL: state.json of '${lvl}' carries a secret plaintext" >&2
      exit 1
    fi
  done
done
echo "  OK: no level's state.json carries the plaintext"

echo ""
echo "==> Step 3c: #3156 -- sub-floor secrets in the intrinsic frames the carry used to refuse"
ROOT_TEMPLATE="cdk.out/${STACK}.template.json"
[[ -f "${ROOT_TEMPLATE}" ]] || { echo "FAIL: premise: ${ROOT_TEMPLATE} is missing after the deploy" >&2; exit 1; }
assert_eq "premise: the root's Framed row passes down exactly the five framed parameters" \
  "$(jq -c '.Resources.Framed.Properties.Parameters | keys' "${ROOT_TEMPLATE}")" \
  '["MidPinIf","MidPinNest","MidPinOut","MidPinSsm","MidPinVar"]'
assert_eq "premise: MidPinSsm is an Fn::Join whose ONE token spells ssm: with the account Ref inside it" \
  "$(jq -c '.Resources.Framed.Properties.Parameters.MidPinSsm' "${ROOT_TEMPLATE}")" \
  '{"Fn::Join":["",["pin3156s:{{resolve:ssm:cdkd-3level-pinssm-",{"Ref":"AWS::AccountId"},"}}"]]}'
assert_eq "premise: MidPinOut is an Fn::Join whose token is followed by a region Ref OUTSIDE it" \
  "$(jq -c '.Resources.Framed.Properties.Parameters.MidPinOut' "${ROOT_TEMPLATE}")" \
  '{"Fn::Join":["",["pin3156o:{{resolve:secretsmanager:cdkd-3level-secret-",{"Ref":"AWS::AccountId"},":SecretString:pin}}@",{"Ref":"AWS::Region"}]]}'
assert_eq "premise: MidPinNest is an Fn::Join whose token sits in a NESTED Fn::Sub part" \
  "$(jq -c '.Resources.Framed.Properties.Parameters.MidPinNest' "${ROOT_TEMPLATE}")" \
  '{"Fn::Join":["",["pin3306n:",{"Fn::Sub":"{{resolve:ssm:cdkd-3level-pinssm-${AWS::AccountId}}}"}]]}'
assert_eq "premise: MidPinVar is an Fn::Sub whose token a used STRING variable holds" \
  "$(jq -c '.Resources.Framed.Properties.Parameters.MidPinVar' "${ROOT_TEMPLATE}")" \
  "{\"Fn::Sub\":[\"pin3306v:\${V}\",{\"V\":\"{{resolve:ssm:${PIN_SSM_PARAM_NAME}}}\"}]}"
assert_eq "premise: MidPinIf is an Fn::If around an Fn::Join frame, on a condition true in every region" \
  "$(jq -c '[.Resources.Framed.Properties.Parameters.MidPinIf, .Conditions.Always3306]' "${ROOT_TEMPLATE}")" \
  '[{"Fn::If":["Always3306",{"Fn::Join":["",["pin3306i:{{resolve:ssm:cdkd-3level-pinssm-",{"Ref":"AWS::AccountId"},"}}"]]},"none"]},{"Fn::Not":[{"Fn::Equals":[{"Ref":"AWS::Region"},"none"]}]}]'
FRAMED_TEMPLATE="cdk.out/$(jq -r '.Resources.Framed.Metadata["aws:asset:path"] // empty' "${ROOT_TEMPLATE}")"
[[ -f "${FRAMED_TEMPLATE}" ]] || { echo "FAIL: premise: the Framed nested template was not found (${FRAMED_TEMPLATE})" >&2; exit 1; }
assert_eq "premise: the middle stack owns only its nested-stack row (and CDK metadata)" \
  "$(jq -c '[.Resources | to_entries[] | select(.value.Type != "AWS::CDK::Metadata") | .key]' "${FRAMED_TEMPLATE}")" \
  '["FramedGrandchild"]'
assert_eq "premise: the middle's nested-stack row passes down only Refs to its own parameters, bare or m- joined" \
  "$(jq -c '.Resources.FramedGrandchild.Properties.Parameters' "${FRAMED_TEMPLATE}")" \
  '{"GcSsmPass":{"Ref":"MidPinSsm"},"GcSsmWrap":{"Fn::Join":["",["m-",{"Ref":"MidPinSsm"}]]},"GcOutPass":{"Ref":"MidPinOut"},"GcOutWrap":{"Fn::Join":["",["m-",{"Ref":"MidPinOut"}]]},"GcNestPass":{"Ref":"MidPinNest"},"GcVarPass":{"Ref":"MidPinVar"},"GcIfPass":{"Ref":"MidPinIf"}}'
# CDK renders the asset bucket with the account folded in (env-named stack) or via `Fn::Sub`;
# accept both.
assert_eq "premise: the middle's nested-stack row carries nothing but Parameters and CDK's asset TemplateURL" \
  "$(jq --arg region "${AWS_REGION}" --arg account "${ACCOUNT_ID}" '(.Resources.FramedGrandchild.Properties | keys == ["Parameters", "TemplateURL"]) and (.Resources.FramedGrandchild.Properties.TemplateURL["Fn::Join"] as $j | ($j | length == 2) and $j[0] == "" and ($j[1][0:2] == ["https://s3.\($region).", {"Ref": "AWS::URLSuffix"}]) and ((($j[1] | length == 3) and ($j[1][2] | type == "string" and test("^/cdk-hnb659fds-assets-\($account)-\($region)/[0-9a-f]{64}\\.json$"))) or (($j[1] | length == 5) and $j[1][2] == "/" and $j[1][3] == {"Fn::Sub": "cdk-hnb659fds-assets-${AWS::AccountId}-\($region)"} and ($j[1][4] | type == "string" and test("^/[0-9a-f]{64}\\.json$")))))' "${FRAMED_TEMPLATE}")" "true"
FRAMED_JSON=$(fetch_state "${FRAMED}")
FRAMED_GC_JSON=$(fetch_state "${FRAMED_GC}")
assert_eq "root row keeps MidPinSsm as its framed expression" \
  "$(jq_of "${ROOT_JSON}" '.resources.Framed.properties.Parameters.MidPinSsm')" "${PIN_SSM_EXPR}"
assert_eq "root row keeps MidPinOut (Ref outside the token) as its framed expression" \
  "$(jq_of "${ROOT_JSON}" '.resources.Framed.properties.Parameters.MidPinOut')" "${PIN_OUT_EXPR}"
assert_eq "root row keeps MidPinNest (token in a nested part) as its framed expression" \
  "$(jq_of "${ROOT_JSON}" '.resources.Framed.properties.Parameters.MidPinNest')" "${PIN_NEST_EXPR}"
assert_eq "root row keeps MidPinVar (token in a Sub variable) as its framed expression" \
  "$(jq_of "${ROOT_JSON}" '.resources.Framed.properties.Parameters.MidPinVar')" "${PIN_VAR_EXPR}"
assert_eq "root row keeps MidPinIf (Fn::If around the frame) as its framed expression" \
  "$(jq_of "${ROOT_JSON}" '.resources.Framed.properties.Parameters.MidPinIf')" "${PIN_IF_EXPR}"
assert_eq "middle row keeps GcSsmPass ({Ref}) as the framed expression" \
  "$(jq_of "${FRAMED_JSON}" '.resources.FramedGrandchild.properties.Parameters.GcSsmPass')" "${PIN_SSM_EXPR}"
assert_eq "middle row keeps GcSsmWrap (m- + {Ref}) as the framed expression" \
  "$(jq_of "${FRAMED_JSON}" '.resources.FramedGrandchild.properties.Parameters.GcSsmWrap')" "m-${PIN_SSM_EXPR}"
assert_eq "middle row keeps GcOutPass ({Ref}) as the framed expression" \
  "$(jq_of "${FRAMED_JSON}" '.resources.FramedGrandchild.properties.Parameters.GcOutPass')" "${PIN_OUT_EXPR}"
assert_eq "middle row keeps GcOutWrap (m- + {Ref}) as the framed expression" \
  "$(jq_of "${FRAMED_JSON}" '.resources.FramedGrandchild.properties.Parameters.GcOutWrap')" "m-${PIN_OUT_EXPR}"
assert_eq "middle row keeps GcNestPass ({Ref}) as the framed expression" \
  "$(jq_of "${FRAMED_JSON}" '.resources.FramedGrandchild.properties.Parameters.GcNestPass')" "${PIN_NEST_EXPR}"
assert_eq "middle row keeps GcVarPass ({Ref}) as the framed expression" \
  "$(jq_of "${FRAMED_JSON}" '.resources.FramedGrandchild.properties.Parameters.GcVarPass')" "${PIN_VAR_EXPR}"
assert_eq "middle row keeps GcIfPass ({Ref}) as the framed expression" \
  "$(jq_of "${FRAMED_JSON}" '.resources.FramedGrandchild.properties.Parameters.GcIfPass')" "${PIN_IF_EXPR}"
for name in SsmPass SsmWrap OutPass OutWrap NestPass VarPass IfPass; do
  case "${name}" in
    SsmPass) expr="${PIN_SSM_EXPR}"; plain="${PIN_SSM_FRAMED}" ;;
    SsmWrap) expr="m-${PIN_SSM_EXPR}"; plain="m-${PIN_SSM_FRAMED}" ;;
    OutPass) expr="${PIN_OUT_EXPR}"; plain="${PIN_OUT_FRAMED}" ;;
    OutWrap) expr="m-${PIN_OUT_EXPR}"; plain="m-${PIN_OUT_FRAMED}" ;;
    NestPass) expr="${PIN_NEST_EXPR}"; plain="${PIN_NEST_FRAMED}" ;;
    VarPass) expr="${PIN_VAR_EXPR}"; plain="${PIN_VAR_FRAMED}" ;;
    IfPass) expr="${PIN_IF_EXPR}"; plain="${PIN_IF_FRAMED}" ;;
    *) echo "FAIL: no expected value for Framed${name}" >&2; exit 1 ;;
  esac
  assert_eq "grandchild Framed${name} persists gc- + the framed expression" \
    "$(jq_of "${FRAMED_GC_JSON}" ".resources.Framed${name}.properties.Value")" "gc-${expr}"
  live_name="$(jq_of "${FRAMED_GC_JSON}" ".resources.Framed${name}.physicalId")"
  assert_eq "live Framed${name} holds gc- + the resolved framed value" \
    "$(aws ssm get-parameter --name "${live_name}" --region "${AWS_REGION}" --query 'Parameter.Value' --output text)" \
    "gc-${plain}"
done

echo ""
echo "==> Step 3d: #4094 -- a child fed by a root parameter's Default"
assert_eq "premise: Stage4094 is a root parameter bound from its Default alone" \
  "$(jq -c '.Parameters.Stage4094' "${ROOT_TEMPLATE}")" '{"Type":"String","Default":"stage-4094"}'
assert_eq "premise: the root's Child row hands Stage4094 down as a Ref in exactly one parameter" \
  "$(jq -c '[.Resources.Child.Properties.Parameters[] | select(. == {"Ref": "Stage4094"})] | length' "${ROOT_TEMPLATE}")" '1'
assert_eq "the child's Param description persisted the root parameter's Default" \
  "$(jq_of "${CHILD_JSON}" '[.resources[] | select(.resourceType == "AWS::SSM::Parameter") | .properties.Description | strings | select(endswith("(stage stage-4094)"))] | length')" '1'

echo ""
echo "==> Step 4: 'cdkd diff ${STACK} --recursive' must report no changes"
CLEAN_OUT=$(${CDKD} diff ${STACK} --recursive --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1)
scan_output "cdkd diff --recursive" "${CLEAN_OUT}"
echo "${CLEAN_OUT}"
if ! grep -q "No changes detected" <<<"${CLEAN_OUT}"; then
  echo "FAIL: recursive diff of a freshly-deployed tree reported spurious changes"
  exit 1
fi
if grep -qE "\[~\]|\[\+\]|\[-\]" <<<"${CLEAN_OUT}"; then
  echo "FAIL: recursive diff of a freshly-deployed tree printed change markers"
  exit 1
fi
echo "  OK: clean recursive diff across every level (the #3094 chain and the #3156 branch included: by construction a leaf holding the OTHER spelling reports a change here -- the control run stopped at Step 3b, so this half is unmeasured)"

echo ""
echo "==> Step 4b: changed great-grandchild value surfaces under its nested header"
set +e
CHANGED_OUT=$(CDKD_INTEG_GGC_VALUE="${CHANGED_VALUE}" ${CDKD} diff ${STACK} --recursive --fail --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1)
CHANGED_RC=$?
set -e
scan_output "cdkd diff --recursive --fail (changed)" "${CHANGED_OUT}"
echo "${CHANGED_OUT}"
if [[ ${CHANGED_RC} -ne 1 ]]; then
  echo "FAIL: --recursive --fail exited ${CHANGED_RC} after a great-grandchild change (expected 1)"
  exit 1
fi
if ! grep -q "Nested stack: ${GREATGRANDCHILD}" <<<"${CHANGED_OUT}"; then
  echo "FAIL: recursive diff did not print a 'Nested stack: ${GREATGRANDCHILD}' block"
  exit 1
fi
if ! grep -q "\[~\]" <<<"${CHANGED_OUT}"; then
  echo "FAIL: recursive diff did not print an UPDATE ([~]) line for the changed great-grandchild"
  exit 1
fi
echo "  OK: depth=3 UPDATE surfaced under its Nested stack header"

# A non-composite physicalId makes the DELETE skip without AWS calls. The value change is needed
# to run child deploys.
echo ""
echo "==> Step 4c: #1989 -- a great-grandchild's skipped DELETE fails the root's exit code"
inject_1989
assert_eq "premise: the injected record is in the great-grandchild's state" \
  "$(jq_of "$(fetch_state "${GREATGRANDCHILD}")" ".resources | has(\"${INJECTED_1989}\")")" 'true'
set +e
SKIP_OUT=$(CDKD_INTEG_GGC_VALUE="${CHANGED_VALUE}" ${CDKD} deploy ${STACK} \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --yes 2>&1)
SKIP_RC=$?
set -e
scan_output "cdkd deploy (#1989 skip)" "${SKIP_OUT}"
echo "${SKIP_OUT}"
SKIP_TXT=$(printf '%s\n' "${SKIP_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if ! grep -F "${INJECTED_1989}" <<<"${SKIP_TXT}" | grep -qF "Skipping the delete"; then
  echo "FAIL: premise: no skip warning for ${INJECTED_1989} -- the great-grandchild never attempted its DELETE" >&2
  exit 1
fi
if [[ ${SKIP_RC} -ne 2 ]]; then
  echo "FAIL: #1989: the deploy exited ${SKIP_RC}; a run whose great-grandchild left a resource unaddressed must exit 2" >&2
  exit 1
fi
if ! grep -qE 'Skipped \(not deleted\): 1$' <<<"${SKIP_TXT}"; then
  echo "FAIL: #1989: the root's summary has no 'Skipped (not deleted): 1' row" >&2
  exit 1
fi
if ! grep -qF "Stack ${STACK} deployed, but 1 resource(s) were left unaddressed" <<<"${SKIP_TXT}"; then
  echo "FAIL: #1989: no unaddressed verdict line for ${STACK}" >&2
  exit 1
fi
if grep -qF "Deployment completed successfully" <<<"${SKIP_TXT}"; then
  echo "FAIL: #1989: the root still reports 'Deployment completed successfully'" >&2
  exit 1
fi
assert_eq "the skipped DELETE kept its record in the great-grandchild's state" \
  "$(jq_of "$(fetch_state "${GREATGRANDCHILD}")" ".resources | has(\"${INJECTED_1989}\")")" 'true'
echo "  OK: the depth-3 skip reached the root's summary row, verdict line and exit 2"

if ! grep -qxF "Drop the record with: cdkd state orphan '${GREATGRANDCHILD}' --stack-region ${AWS_REGION} --resource ${INJECTED_1989} --state-bucket ${STATE_BUCKET}" <<<"${SKIP_TXT}"; then
  echo "FAIL: #4602: no 'Drop the record with:' line naming --resource ${INJECTED_1989} in the great-grandchild's record" >&2
  exit 1
fi
if grep '^Drop the record with: cdkd state orphan ' <<<"${SKIP_TXT}" | grep -qvF -- ' --resource '; then
  echo "FAIL: #4602: a deploy-time skip still printed the whole-stack 'cdkd state orphan' (no --resource)" >&2
  exit 1
fi
echo "  OK: #4602: the engine's drop command names only the skipped record"

pending_marker_of() { # pending_marker_of <stack> <nested row id> -> the recorded count, or null
  local json
  json=$(fetch_state "$1") || return 1
  [[ -n "${json}" ]] || return 1
  jq -r --arg id "$2" '.resources[$id].properties["cdkd:PendingChildDeletes"]' <<<"${json}"
}
assert_eq "#4453: the root's Child row records one pending child DELETE" \
  "$(pending_marker_of "${STACK}" Child)" '1'
assert_eq "#4453: the child's Grandchild row records one pending child DELETE" \
  "$(pending_marker_of "${CHILD}" Grandchild)" '1'
assert_eq "#4453: the grandchild's GreatGrandchild row records one pending child DELETE" \
  "$(pending_marker_of "${GRANDCHILD}" GreatGrandchild)" '1'
MARKED_ROOT_JSON=$(fetch_state "${STACK}") || { echo "FAIL: could not fetch ${STACK} state for the #4453 secret check" >&2; exit 1; }
MARKED_CHILD_JSON=$(fetch_state "${CHILD}") || { echo "FAIL: could not fetch ${CHILD} state for the #4453 secret check" >&2; exit 1; }
assert_eq "#4453: the marked root row keeps HandoffSecretA as its expression" \
  "$(jq_of "${MARKED_ROOT_JSON}" '.resources.Child.properties.Parameters.HandoffSecretA')" "${HANDOFF_EXPR_A}"
assert_eq "#4453: the marked root row keeps HandoffSecretB as its expression" \
  "$(jq_of "${MARKED_ROOT_JSON}" '.resources.Child.properties.Parameters.HandoffSecretB')" "${HANDOFF_EXPR_B}"
assert_eq "#4453: the marked child row keeps HandoffSecretA as its expression" \
  "$(jq_of "${MARKED_CHILD_JSON}" '.resources.Grandchild.properties.Parameters.HandoffSecretA')" "${HANDOFF_EXPR_A}"
assert_eq "#4453: the marked child row keeps HandoffSecretB as its expression" \
  "$(jq_of "${MARKED_CHILD_JSON}" '.resources.Grandchild.properties.Parameters.HandoffSecretB')" "${HANDOFF_EXPR_B}"
for lvl in "${LEVELS[@]}"; do
  lvl_json=$(fetch_state "${lvl}") || { echo "FAIL: could not fetch the state file of '${lvl}' for the #4453 plaintext scan" >&2; exit 1; }
  for plaintext in "${HANDOFF_PW_VALUE}" "${FRAMED_PLAINTEXTS[@]}" "${W1_PLAINTEXTS[@]}"; do
    if grep -qF "${plaintext}" <<<"${lvl_json}"; then
      echo "FAIL: #4453: state.json of '${lvl}' carries a secret plaintext while a pending marker is recorded" >&2
      exit 1
    fi
  done
done
echo "  OK: #4453: the marked rows keep their secret expressions and no level holds plaintext"
set +e
RETRY_OUT=$(CDKD_INTEG_GGC_VALUE="${CHANGED_VALUE}" ${CDKD} deploy ${STACK} \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --yes 2>&1)
RETRY_RC=$?
set -e
scan_output "cdkd deploy (#4453 re-attempt)" "${RETRY_OUT}"
echo "${RETRY_OUT}"
RETRY_TXT=$(printf '%s\n' "${RETRY_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if ! grep -F "${INJECTED_1989}" <<<"${RETRY_TXT}" | grep -qF "Skipping the delete"; then
  echo "FAIL: #4453: the unchanged redeploy never re-attempted the great-grandchild's kept DELETE (exit ${RETRY_RC})" >&2
  exit 1
fi
if [[ ${RETRY_RC} -ne 2 ]]; then
  echo "FAIL: #4453: the unchanged redeploy exited ${RETRY_RC}; the still-skipped DELETE must exit 2 again" >&2
  exit 1
fi
if ! grep -qE 'Skipped \(not deleted\): 1$' <<<"${RETRY_TXT}"; then
  echo "FAIL: #4453: the unchanged redeploy's summary has no 'Skipped (not deleted): 1' row" >&2
  exit 1
fi
echo "  OK: #4453: an unchanged redeploy re-attempted the depth-3 DELETE and exited 2 again"

remove_injected_1989
set +e
CLEAN_DEPLOY_OUT=$(${CDKD} deploy ${STACK} \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --yes 2>&1)
CLEAN_DEPLOY_RC=$?
set -e
scan_output "cdkd deploy (#1989 control)" "${CLEAN_DEPLOY_OUT}"
echo "${CLEAN_DEPLOY_OUT}"
CLEAN_DEPLOY_TXT=$(printf '%s\n' "${CLEAN_DEPLOY_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if [[ ${CLEAN_DEPLOY_RC} -ne 0 ]]; then
  echo "FAIL: #1989 control: the deploy without the injected record exited ${CLEAN_DEPLOY_RC}" >&2
  exit 1
fi
if ! grep -qF "Deployment completed successfully" <<<"${CLEAN_DEPLOY_TXT}"; then
  echo "FAIL: #1989 control: no success line after the injected record was removed" >&2
  exit 1
fi
if grep -qF "Skipped (not deleted)" <<<"${CLEAN_DEPLOY_TXT}"; then
  echo "FAIL: #1989 control: a 'Skipped (not deleted)' row without any skip" >&2
  exit 1
fi
echo "  OK: #1989 control: the same tree without the skip exits 0"
for row in "${STACK}:Child" "${CHILD}:Grandchild" "${GRANDCHILD}:GreatGrandchild"; do
  assert_eq "#4453 control: ${row#*:} no longer records a pending child DELETE" \
    "$(pending_marker_of "${row%%:*}" "${row#*:}")" 'null'
done
if ! grep -qF "Updating nested stack" <<<"${CLEAN_DEPLOY_OUT}"; then
  echo "FAIL: premise: the control deploy printed no 'Updating nested stack' line, so its absence below would prove nothing" >&2
  exit 1
fi
set +e
QUIET_OUT=$(${CDKD} deploy ${STACK} \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --yes 2>&1)
QUIET_RC=$?
set -e
scan_output "cdkd deploy (#4453 quiet)" "${QUIET_OUT}"
echo "${QUIET_OUT}"
if [[ ${QUIET_RC} -ne 0 ]]; then
  echo "FAIL: #4453 control: an unchanged redeploy with nothing pending exited ${QUIET_RC}" >&2
  exit 1
fi
if grep -qF "Updating nested stack" <<<"${QUIET_OUT}"; then
  echo "FAIL: #4453 control: an unchanged redeploy with nothing pending still re-ran a nested stack" >&2
  exit 1
fi
echo "  OK: #4453 control: the markers cleared and an unchanged redeploy re-runs nothing"

# Compare the live W1Script value but never print it: it decodes to the w1 plaintext.
echo ""
echo "==> Step 4d: #4543 -- a new root-passed value reaches the child's masked script"
w1_live() { # w1_live <Value|Version>
  aws ssm get-parameter --name "${W1_PARAM_NAME}" --region "${AWS_REGION}" \
    --query "Parameter.$1" --output text
}
w1_record() { # w1_record <child state json> <jq path under .resources.W1Script>
  jq -r ".resources.W1Script.$2 // \"<absent>\"" <<<"$1"
}
w1_scan_states() { # w1_scan_states <label>: no level's state.json holds the w1 plaintext or an encoding
  local lvl lvl_json plaintext
  for lvl in "${LEVELS[@]}"; do
    lvl_json=$(fetch_state "${lvl}") || { echo "FAIL: could not fetch the state file of '${lvl}' for the #4543 scan ($1)" >&2; exit 1; }
    for plaintext in "${W1_PLAINTEXTS[@]}"; do
      if grep -qF "${plaintext}" <<<"${lvl_json}"; then
        echo "FAIL: #4543: state.json of '${lvl}' carries the w1 plaintext or an encoding of its script ($1)" >&2
        exit 1
      fi
    done
  done
}
assert_eq "premise: Input4543 is a plain root parameter whose Default is \"one\"" \
  "$(jq -c '.Parameters.Input4543' "${ROOT_TEMPLATE}")" '{"Type":"String","Default":"one"}'
assert_eq "premise: the root's Child row hands Input4543 down as its Ref" \
  "$(jq -c '.Resources.Child.Properties.Parameters.Input4543' "${ROOT_TEMPLATE}")" '{"Ref":"Input4543"}'
W1_JSON_ONE=$(fetch_state "${CHILD}") || { echo "FAIL: could not fetch ${CHILD} state for the #4543 premise" >&2; exit 1; }
W1_TEXT_ONE=$(w1_record "${W1_JSON_ONE}" 'maskedPropertyFingerprints.Value')
W1_INPUT_ONE=$(w1_record "${W1_JSON_ONE}" 'maskedPropertyInputFingerprints.Value')
assert_eq "premise: the child records W1Script's Value as the mask" \
  "$(w1_record "${W1_JSON_ONE}" 'properties.Value')" '***'
if [[ "${W1_TEXT_ONE}" != sha256:* || "${W1_INPUT_ONE}" != inputs-sha256:* \
  || "${W1_INPUT_ONE#*+}" != "${W1_TEXT_ONE}" ]]; then
  echo "FAIL: premise: W1Script carries no text fingerprint with an input fingerprint bound to it (read '${W1_TEXT_ONE}' / '${W1_INPUT_ONE}') -- the child stamped no input fingerprint for a value its parent classified clean (issue #4543)" >&2
  exit 1
fi
if [[ "$(w1_live Value)" != "${W1_ONE_B64}" ]]; then
  echo "FAIL: premise: ${W1_PARAM_NAME} does not hold the script for INPUT=one before the change (value withheld)" >&2
  exit 1
fi
W1_VERSION_ONE=$(w1_live Version)
echo "  OK: premise: W1Script is recorded '***' with a bound input fingerprint, and AWS holds INPUT=one (version ${W1_VERSION_ONE})"
assert_eq "#4543: W1Script was not re-sent by Step 4c's child deploys (version ${W1_VERSION_STEP1})" \
  "${W1_VERSION_ONE}" "${W1_VERSION_STEP1}"

set +e
W1_DEPLOY_OUT=$(CDKD_TEST_4543_INPUT=two ${CDKD} deploy ${STACK} \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --yes --verbose 2>&1)
W1_DEPLOY_RC=$?
set -e
scan_output "cdkd deploy --verbose (#4543 new root value)" "${W1_DEPLOY_OUT}"
echo "${W1_DEPLOY_OUT}"
if [[ ${W1_DEPLOY_RC} -ne 0 ]]; then
  echo "FAIL: #4543: the deploy with the new root value exited ${W1_DEPLOY_RC}" >&2
  exit 1
fi
assert_eq "premise: the #4543 deploy synthesized Input4543's Default as \"two\"" \
  "$(jq -c '.Parameters.Input4543.Default' "${ROOT_TEMPLATE}")" '"two"'
if [[ "$(w1_live Value)" != "${W1_TWO_B64}" ]]; then
  echo "FAIL: #4543: after a green deploy with the new root value, ${W1_PARAM_NAME} does not hold the script for INPUT=two -- the child never sent its masked property (value withheld)" >&2
  exit 1
fi
W1_VERSION_TWO=$(w1_live Version)
case "${W1_VERSION_ONE}${W1_VERSION_TWO}" in
  '' | *[!0-9]*)
    echo "FAIL: premise: ${W1_PARAM_NAME}'s version did not read as a number (${W1_VERSION_ONE} / ${W1_VERSION_TWO})" >&2
    exit 1
    ;;
esac
if [[ ${W1_VERSION_TWO} -le ${W1_VERSION_ONE} ]]; then
  echo "FAIL: #4543: ${W1_PARAM_NAME}'s version did not advance with the new root value (${W1_VERSION_ONE} -> ${W1_VERSION_TWO})" >&2
  exit 1
fi
W1_JSON_TWO=$(fetch_state "${CHILD}") || { echo "FAIL: could not fetch ${CHILD} state after the #4543 deploy" >&2; exit 1; }
W1_TEXT_TWO=$(w1_record "${W1_JSON_TWO}" 'maskedPropertyFingerprints.Value')
W1_INPUT_TWO=$(w1_record "${W1_JSON_TWO}" 'maskedPropertyInputFingerprints.Value')
assert_eq "#4543: the child still records W1Script's Value as the mask" \
  "$(w1_record "${W1_JSON_TWO}" 'properties.Value')" '***'
if [[ "${W1_TEXT_TWO}" != "${W1_TEXT_ONE}" || "${W1_INPUT_TWO#*+}" != "${W1_TEXT_TWO}" \
  || "${W1_INPUT_TWO}" == "${W1_INPUT_ONE}" || "${W1_INPUT_TWO}" != inputs-sha256:* ]]; then
  echo "FAIL: #4543: W1Script's fingerprints after the new root value are not 'same text, new bound input' (text ${W1_TEXT_ONE} -> ${W1_TEXT_TWO}, input ${W1_INPUT_ONE} -> ${W1_INPUT_TWO})" >&2
  exit 1
fi
w1_scan_states "after the new root value"
echo "  OK: #4543: the new root value reached the child's masked script (version ${W1_VERSION_ONE} -> ${W1_VERSION_TWO}); the input half moved, the text half did not"

set +e
W1_SAME_OUT=$(CDKD_TEST_4543_INPUT=two ${CDKD} deploy ${STACK} \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --yes 2>&1)
W1_SAME_RC=$?
set -e
scan_output "cdkd deploy (#4543 unchanged redeploy)" "${W1_SAME_OUT}"
echo "${W1_SAME_OUT}"
if [[ ${W1_SAME_RC} -ne 0 ]]; then
  echo "FAIL: #4543: the unchanged redeploy with the new root value exited ${W1_SAME_RC}" >&2
  exit 1
fi
assert_eq "#4543: an unchanged root redeploy does not touch W1Script" "$(w1_live Version)" "${W1_VERSION_TWO}"
w1_scan_states "after the unchanged redeploy"

# Keep CDKD_TEST_4543_INPUT=two on every deploy here. Never print the live value: it decodes to
# the w1 plaintext.
echo ""
echo "==> Step 4e: #4565 -- a new value of a clean child output reaches the root's masked script"
r4565_live() { # r4565_live <Value|Version>
  aws ssm get-parameter --name "${R4565_PARAM_NAME}" --region "${AWS_REGION}" \
    --query "Parameter.$1" --output text
}
r4565_record() { # r4565_record <root state json> <jq path under .resources.Root4565Script>
  jq -r ".resources.Root4565Script.$2 // \"<absent>\"" <<<"$1"
}
r4565_version_number() { # r4565_version_number <label> <version>
  case "$2" in
    '' | *[!0-9]*)
      echo "FAIL: premise: ${R4565_PARAM_NAME}'s version $1 did not read as a number ($2)" >&2
      exit 1
      ;;
  esac
}
r4565_deploy() {
  local rc label="$1" target="$2" ggc="$3"
  shift 3
  set +e
  R4565_OUT=$(CDKD_TEST_4543_INPUT=two CDKD_TEST_4565_TARGET="${target}" CDKD_INTEG_GGC_VALUE="${ggc}" \
    ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --yes --verbose "$@" 2>&1)
  rc=$?
  set -e
  scan_output "cdkd deploy --verbose (#4565 ${label})" "${R4565_OUT}"
  echo "${R4565_OUT}"
  if [[ ${rc} -ne 0 ]]; then
    echo "FAIL: #4565: the deploy (${label}) exited ${rc}" >&2
    exit 1
  fi
}
R4565_SKIP_LINE="Skipping Root4565Script: no actual changes after intrinsic function resolution"
R4565_GETATT=$(jq -c '.Resources.Root4565Script.Properties.Value["Fn::Base64"]["Fn::Join"][1][1]' "${ROOT_TEMPLATE}")
R4565_OUTPUT=$(jq -r '.["Fn::GetAtt"][1] // ""' <<<"${R4565_GETATT}")
if [[ "$(jq -r '.["Fn::GetAtt"][0] // ""' <<<"${R4565_GETATT}")" != "Child" || "${R4565_OUTPUT}" != Outputs.* ]]; then
  echo "FAIL: premise: Root4565Script does not read Fn::GetAtt [Child, Outputs.<Key>] (read ${R4565_GETATT})" >&2
  exit 1
fi
CHILD_TEMPLATE="cdk.out/$(jq -r '.Resources.Child.Metadata["aws:asset:path"]' "${ROOT_TEMPLATE}")"
[[ -f "${CHILD_TEMPLATE}" ]] || { echo "FAIL: premise: the child template ${CHILD_TEMPLATE} is missing" >&2; exit 1; }
assert_eq "premise: the output the root reads is the Ref of the child's Target4565" \
  "$(jq -c ".Outputs[\"${R4565_OUTPUT#Outputs.}\"].Value" "${CHILD_TEMPLATE}")" '{"Ref":"Target4565"}'
assert_eq "premise: Target4565's properties read no parameter, reference or attribute (a clean output)" \
  "$(jq -c '.Resources.Target4565.Properties | [.. | objects | keys[] | select(startswith("Fn::") or . == "Ref")] | length' "${CHILD_TEMPLATE}")" '0'
R4565_ROOT_TEXT=$(jq -c '.Resources.Root4565Script' "${ROOT_TEMPLATE}")
R4565_JSON_ONE=$(fetch_state "${STACK}") || { echo "FAIL: could not fetch ${STACK} state for the #4565 premise" >&2; exit 1; }
R4565_TEXT_ONE=$(r4565_record "${R4565_JSON_ONE}" 'maskedPropertyFingerprints.Value')
R4565_INPUT_ONE=$(r4565_record "${R4565_JSON_ONE}" 'maskedPropertyInputFingerprints.Value')
assert_eq "premise: the root records Root4565Script's Value as the mask" \
  "$(r4565_record "${R4565_JSON_ONE}" 'properties.Value')" '***'
if [[ "${R4565_TEXT_ONE}" != sha256:* || "${R4565_INPUT_ONE}" != inputs-sha256:* \
  || "${R4565_INPUT_ONE#*+}" != "${R4565_TEXT_ONE}" ]]; then
  echo "FAIL: premise: Root4565Script carries no text fingerprint with an input fingerprint bound to it (read '${R4565_TEXT_ONE}' / '${R4565_INPUT_ONE}')" >&2
  exit 1
fi
if [[ "$(r4565_live Value)" != "${R4565_ONE_B64}" ]]; then
  echo "FAIL: premise: ${R4565_PARAM_NAME} does not hold the script for TARGET=${T4565_NAME_ONE} (value withheld)" >&2
  exit 1
fi
R4565_VERSION_ONE=$(r4565_live Version)
r4565_version_number "before Step 4e" "${R4565_VERSION_ONE}"
assert_eq "#4565: Root4565Script was not re-sent by the deploys since Step 1 (version ${R4565_VERSION_STEP1})" \
  "${R4565_VERSION_ONE}" "${R4565_VERSION_STEP1}"

# A GGC value no output depends on makes the Child row an UPDATE, so the root's output reader is
# re-evaluated.
r4565_deploy "child change behind no output" one "cdkd-3level-ggc-4565"
grep -qF "Updating nested stack" <<<"${R4565_OUT}" \
  || { echo "FAIL: premise: the #4565 no-churn deploy re-ran no nested stack, so it compared nothing" >&2; exit 1; }
grep -qF "${R4565_SKIP_LINE}" <<<"${R4565_OUT}" \
  || { echo "FAIL: #4565: the no-churn deploy did not re-evaluate Root4565Script and skip it (no '${R4565_SKIP_LINE}' line)" >&2; exit 1; }
assert_eq "#4565: an unchanged output does not re-send Root4565Script" "$(r4565_live Version)" "${R4565_VERSION_ONE}"
assert_eq "#4565: an unchanged output leaves Root4565Script's input fingerprint as it was" \
  "$(r4565_record "$(fetch_state "${STACK}")" 'maskedPropertyInputFingerprints.Value')" "${R4565_INPUT_ONE}"

r4565_deploy "renamed child target" two "cdkd-3level-ggc-4565" --force-stateful-recreation
assert_eq "premise: the #4565 deploy synthesized Target4565's new name" \
  "$(jq -r '.Resources.Target4565.Properties.Name' "cdk.out/$(jq -r '.Resources.Child.Metadata["aws:asset:path"]' "${ROOT_TEMPLATE}")")" "${T4565_NAME_TWO}"
assert_eq "premise: the root's Root4565Script template text did not change" \
  "$(jq -c '.Resources.Root4565Script' "${ROOT_TEMPLATE}")" "${R4565_ROOT_TEXT}"
assert_gone "#4565: the replaced Target4565 '${T4565_NAME_ONE}' still exists" \
  aws ssm get-parameter --name "${T4565_NAME_ONE}" --region "${AWS_REGION}"
if [[ "$(r4565_live Value)" != "${R4565_TWO_B64}" ]]; then
  echo "FAIL: #4565: after a green deploy that replaced the child's Target4565, ${R4565_PARAM_NAME} does not hold the script for TARGET=${T4565_NAME_TWO} -- the root never sent its masked property (value withheld)" >&2
  exit 1
fi
R4565_VERSION_TWO=$(r4565_live Version)
r4565_version_number "after the send" "${R4565_VERSION_TWO}"
if [[ ${R4565_VERSION_TWO} -le ${R4565_VERSION_ONE} ]]; then
  echo "FAIL: #4565: ${R4565_PARAM_NAME}'s version did not advance with the new output value (${R4565_VERSION_ONE} -> ${R4565_VERSION_TWO})" >&2
  exit 1
fi
R4565_JSON_TWO=$(fetch_state "${STACK}") || { echo "FAIL: could not fetch ${STACK} state after the #4565 deploy" >&2; exit 1; }
R4565_TEXT_TWO=$(r4565_record "${R4565_JSON_TWO}" 'maskedPropertyFingerprints.Value')
R4565_INPUT_TWO=$(r4565_record "${R4565_JSON_TWO}" 'maskedPropertyInputFingerprints.Value')
assert_eq "#4565: the root still records Root4565Script's Value as the mask" \
  "$(r4565_record "${R4565_JSON_TWO}" 'properties.Value')" '***'
if [[ "${R4565_TEXT_TWO}" != "${R4565_TEXT_ONE}" || "${R4565_INPUT_TWO#*+}" != "${R4565_TEXT_TWO}" \
  || "${R4565_INPUT_TWO}" == "${R4565_INPUT_ONE}" || "${R4565_INPUT_TWO}" != inputs-sha256:* ]]; then
  echo "FAIL: #4565: Root4565Script's fingerprints after the new output value are not 'same text, new bound input' (text ${R4565_TEXT_ONE} -> ${R4565_TEXT_TWO}, input ${R4565_INPUT_ONE} -> ${R4565_INPUT_TWO})" >&2
  exit 1
fi
w1_scan_states "after the #4565 send"
echo "  OK: #4565: the new output value reached the root's masked script (version ${R4565_VERSION_ONE} -> ${R4565_VERSION_TWO}); the input half moved, the text half did not"

set +e
R4565_DIFF_OUT=$(CDKD_TEST_4543_INPUT=two CDKD_TEST_4565_TARGET=two CDKD_INTEG_GGC_VALUE="cdkd-3level-ggc-4565" \
  ${CDKD} diff ${STACK} --recursive --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1)
set -e
scan_output "cdkd diff --recursive (#4565)" "${R4565_DIFF_OUT}"
echo "${R4565_DIFF_OUT}"
if ! grep -q "No changes detected" <<<"${R4565_DIFF_OUT}" || grep -qE "\[~\]|\[\+\]|\[-\]" <<<"${R4565_DIFF_OUT}"; then
  echo "FAIL: #4565: cdkd diff after the send reports a change the deploy does not make" >&2
  exit 1
fi
echo "  OK: #4565: cdkd diff after the send is clean"

r4565_deploy "child change behind no output, after the send" two "cdkd-3level-ggc-4565b"
grep -qF "Updating nested stack" <<<"${R4565_OUT}" \
  || { echo "FAIL: premise: the #4565 settle deploy re-ran no nested stack, so it compared nothing" >&2; exit 1; }
grep -qF "${R4565_SKIP_LINE}" <<<"${R4565_OUT}" \
  || { echo "FAIL: #4565: the settle deploy did not re-evaluate Root4565Script and skip it (no '${R4565_SKIP_LINE}' line)" >&2; exit 1; }
assert_eq "#4565: the settle deploy does not re-send Root4565Script" "$(r4565_live Version)" "${R4565_VERSION_TWO}"
assert_eq "#4565: the settle deploy leaves the new input fingerprint as it was" \
  "$(r4565_record "$(fetch_state "${STACK}")" 'maskedPropertyInputFingerprints.Value')" "${R4565_INPUT_TWO}"
w1_scan_states "after the #4565 settle deploy"
echo "  OK: #4565: compared and skipped before and after the send; sent exactly once"

echo ""
echo "==> Step 5: 'cdkd state list --tree' renders the 4-level hierarchy"
TREE_OUT=$(${CDKD} state list --tree --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1)
scan_output "cdkd state list --tree" "${TREE_OUT}"
echo "${TREE_OUT}"
for lvl in "${LEVELS[@]}"; do
  if ! grep -qF "${lvl}" <<<"${TREE_OUT}"; then
    echo "FAIL: 'state list --tree' did not render level '${lvl}'"
    exit 1
  fi
done
if ! grep -qE '(└──|├──)' <<<"${TREE_OUT}"; then
  echo "FAIL: 'state list --tree' rendered no box-drawing branches (hierarchy not shown)"
  exit 1
fi
if ! echo "${TREE_OUT}" | grep -E '(└──|├──)' | grep -qF "GreatGrandchild"; then
  echo "FAIL: 'state list --tree' did not nest GreatGrandchild under a branch"
  exit 1
fi
echo "  OK: 4-level hierarchy rendered with box-drawing branches"

echo ""
echo "==> Step 6: cdkd destroy (cascade)"
${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force

for lvl in "${LEVELS[@]}"; do
  assert_gone "state file for '${lvl}' still present after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${lvl}/${AWS_REGION}/state.json"
  echo "  OK: state gone: ${lvl}"
done
if ${CDKD} state list --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1 | grep -q "${STACK}"; then
  echo "FAIL: 'cdkd state list' still shows ${STACK} after destroy"
  exit 1
fi

for name in "${SSM_PARAM_NAMES[@]}"; do
  assert_gone "SSM parameter '${name}' still exists on AWS after destroy (cascade leak)" aws ssm get-parameter --name "${name}" --region "${AWS_REGION}"
  echo "  OK: SSM parameter gone: ${name}"
done
for arn in "${SNS_TOPIC_ARNS[@]}"; do
  assert_gone "SNS topic '${arn}' still exists on AWS after destroy (cascade leak)" aws sns get-topic-attributes --topic-arn "${arn}" --region "${AWS_REGION}"
  echo "  OK: SNS topic gone: ${arn}"
done

if ! aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${AWS_REGION}" >/dev/null 2>&1; then
  echo "FAIL: destroy removed the out-of-band secret '${SECRET_NAME}', which cdkd does not manage" >&2
  exit 1
fi
aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
  --force-delete-without-recovery --region "${AWS_REGION}" >/dev/null
if ! aws ssm get-parameter --name "${PIN_SSM_PARAM_NAME}" --region "${AWS_REGION}" >/dev/null 2>&1; then
  echo "FAIL: destroy removed the out-of-band SecureString '${PIN_SSM_PARAM_NAME}', which cdkd does not manage" >&2
  exit 1
fi
aws ssm delete-parameter --name "${PIN_SSM_PARAM_NAME}" --region "${AWS_REGION}" >/dev/null
echo "  OK: out-of-band secret and SecureString left intact by destroy, removed by the fixture"
assert_gone "SSM parameter '${W1_PARAM_NAME}' (base64 of a script carrying the w1 plaintext) still exists after destroy" \
  aws ssm get-parameter --name "${W1_PARAM_NAME}" --region "${AWS_REGION}"
# Check by name: 6b only knows Step 2's names, and the renamed target was created later.
assert_gone "SSM parameter '${R4565_PARAM_NAME}' (base64 of a script carrying the w1 plaintext) still exists after destroy" \
  aws ssm get-parameter --name "${R4565_PARAM_NAME}" --region "${AWS_REGION}"
for t4565 in "${T4565_NAME_ONE}" "${T4565_NAME_TWO}"; do
  assert_gone "SSM parameter '${t4565}' (the #4565 child target) still exists after destroy" \
    aws ssm get-parameter --name "${t4565}" --region "${AWS_REGION}"
done

# The bucket is VERSIONED: state.json versions stay readable behind delete markers until swept.
echo ""
echo "==> Step 7: state-version sweep across all four levels"
trap - EXIT INT TERM
for lvl in "${LEVELS[@]}"; do
  prefix="$(s3_stack_prefix "${lvl}" "${AWS_REGION}")"
  s3_purge_prefix_versions "${STATE_BUCKET}" "${prefix}" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "${prefix}" "nested-stack-3level state teardown (${lvl})"
done

echo ""
echo "==> PASS: 4-level nested-stack deploy / parent-link / state-tree / destroy-cascade verified, the #3094 secret chain per leaf, the #3156 and #3306 framed carries, the #4543 root-passed input of a masked child property, the #4565 clean child output of a masked root property, zero surviving state versions"
