#!/usr/bin/env bash
# SECURITY: never print a resolved secret value; show only PASS/FAIL and masked snippets.

set -euo pipefail

# gone_probe requires `aws` first: a forgotten assert_gone description yields "command not found",
# which would pass as not-found.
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

# The state bucket is versioned: `aws s3 rm` leaves seeded plaintext readable in old versions.
. ../s3-versions.sh
. ../revert-identity.sh

STACK="CdkdSecretsArrayNestedExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

SECRET_NAME="cdkd-test-array-secret-${ACCOUNT_ID}"
TOKEN_SECRET_NAME="cdkd-test-array-token-${ACCOUNT_ID}"
FAMILY="cdkd-test-array-secret-${ACCOUNT_ID}"
SECRET_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:password}}"
TOKEN_EXPR="{{resolve:secretsmanager:${TOKEN_SECRET_NAME}:SecretString:ref}}"
EXPECTED_PASSWORD="cdkd-array-nested-pw-789"
EXPECTED_TOKEN_SHAPED="{{resolve:secretsmanager:cdkd-decoy-never-created:SecretString:key}}"

export CDKD_INTEG_ANCHOR_ARM=1
ANCHOR_PW_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:anchorPw}}"
AMBIG_ALPHA_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:ambigAlpha}}"
AMBIG_BRAVO_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:ambigBravo}}"
EXPECTED_ANCHOR_PW="cdkd-anchor-corroborated-pw-741"
EXPECTED_AMBIG_ALPHA="cdkd-anchor-ambiguous-alpha-742"
EXPECTED_AMBIG_BRAVO="cdkd-anchor-ambiguous-bravo-743"

export CDKD_INTEG_DRIFT_ARM=1
DRIFT_PROJECT="cdkd-test-array-drift-${ACCOUNT_ID}"
DRIFT_ROLE="cdkd-test-array-drift-${ACCOUNT_ID}"
DRIFT_PW_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:driftPw}}"
EXPECTED_DRIFT_PW="cdkd-drift-array-pw-744"
DRIFT_SENTINEL="cdkd-drift-injected-not-the-secret"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

assert_read() {
  local label="$1" value="$2"
  # `None` is the AWS CLI's empty JMESPath result and `null` is jq's; both would otherwise read as
  # real values.
  if [ -z "${value}" ] || [ "${value}" = "None" ] || [ "${value}" = "null" ]; then
    echo "FAIL: the read for ${label} returned no value (got: '${value}')." >&2
    echo "      This is the FIXTURE's query failing to select, not necessarily a cdkd defect." >&2
    exit 1
  fi
}

mask() {
  local v="$1"
  if [ -z "${v}" ]; then
    echo "<empty>"
    return
  fi
  local n=${#v}
  local head
  head=$(printf '%s' "${v}" | cut -c1-2)
  echo "${head}***(len=${n})"
}

cd_field_of() { # usage: cd_field_of <bag-json> <container> <CfnField>
  printf '%s' "$1" | jq -c --arg c "$2" --arg f "$3" \
    '[(.ContainerDefinitions // [])[] | select(.Name==$c) | (.[$f] // null)] | (.[0] // null)'
}
live_cd_field() { # usage: live_cd_field <containerDefinitions-json> <container> <sdkField>
  printf '%s' "$1" | jq -c --arg c "$2" --arg f "$3" \
    '[(. // [])[] | select(.name==$c) | (.[$f] // null)] | (.[0] // null)'
}
json_index() {
  printf '%s' "$1" | jq -r --argjson i "$2" '.[$i]'
}
# The identity-key check must run before the all-strings check, or it is unreachable for arrays of
# objects.
assert_unkeyed_string_array() {
  local label="$1" arr="$2" want_len="$3" got_len shapes keyed
  got_len=$(printf '%s' "${arr}" | jq -r 'if type=="array" then length else "not-an-array" end')
  if [ "${got_len}" != "${want_len}" ]; then
    echo "FAIL: ${label}: expected an array of ${want_len} elements, got '${got_len}'" >&2
    exit 1
  fi
  keyed=$(printf '%s' "${arr}" | jq -r '[.[] | select(type=="object") | (has("Name") or has("Key"))] | any')
  if [ "${keyed}" != "false" ]; then
    echo "FAIL: ${label}: an element carries an ARRAY_IDENTITY_KEYS member, so identityKeyFor would key this array and the anchor gate would never run" >&2
    exit 1
  fi
  shapes=$(printf '%s' "${arr}" | jq -r '[.[] | type] | unique | join(",")')
  if [ "${shapes}" != "string" ]; then
    echo "FAIL: ${label}: elements are '${shapes}', not all plain strings" >&2
    exit 1
  fi
}

deregister_family() { (
  set +eu
  # An empty family prefix would match EVERY task definition family. `exit`, not `return`: this is
  # a subshell.
  case "${FAMILY}" in
    cdkd-test-array-secret-?*) ;;
    *)
      echo "    WARN: teardown sweep refused a family prefix outside cdkd-test-array-secret-: '${FAMILY:-<empty>}'" >&2
      exit 0
      ;;
  esac
  local arns arn
  arns=$(aws ecs list-task-definitions --family-prefix "${FAMILY}" --status ACTIVE \
    --region "${REGION}" --query 'taskDefinitionArns[]' --output text 2>/dev/null)
  for arn in ${arns}; do
    aws ecs deregister-task-definition --task-definition "${arn}" --region "${REGION}" >/dev/null 2>&1
  done
) }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  destroy_rc=0
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  deregister_family
  aws codebuild delete-project --name "${DRIFT_PROJECT}" --region "${REGION}" >/dev/null 2>&1
  aws iam delete-role --role-name "${DRIFT_ROLE}" >/dev/null 2>&1
  if [ -n "${DRIFT_ERR_FILE:-}" ]; then
    rm -f "${DRIFT_ERR_FILE}" "${DRIFT_ERR_FILE}-revert-out" "${DRIFT_ERR_FILE}-ids-before" "${DRIFT_ERR_FILE}-ids-after"
  fi
  if [ -n "${SECRET_VALUE_FILE:-}" ]; then rm -f "${SECRET_VALUE_FILE}"; fi
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  aws secretsmanager delete-secret --secret-id "${TOKEN_SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    # Noncurrent versions only: on failure paths the live state.json may be the only record of
    # standing resources.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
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

echo "==> Creating the token-shaped secret out of band"
# Retried: Secrets Manager can report a just force-deleted name as still in use.
create_rc=1
create_out=""
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if create_out=$(aws secretsmanager create-secret --name "${TOKEN_SECRET_NAME}" \
      --secret-string "{\"ref\":\"${EXPECTED_TOKEN_SHAPED}\"}" \
      --region "${REGION}" 2>&1); then
    create_rc=0
    break
  fi
  echo "    create-secret attempt ${attempt} failed, retrying in 5s"
  sleep 5
done
if [ "${create_rc}" -ne 0 ]; then
  echo "FAIL: could not create the out-of-band secret '${TOKEN_SECRET_NAME}': ${create_out}" >&2
  exit 1
fi
STORED_TOKEN=$(aws secretsmanager get-secret-value --secret-id "${TOKEN_SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text | jq -r '.ref')
assert_read "the out-of-band secret's stored .ref" "${STORED_TOKEN}"
if [ "${STORED_TOKEN}" != "${EXPECTED_TOKEN_SHAPED}" ]; then
  echo "FAIL: the out-of-band secret does not hold the expected token-shaped value" >&2
  echo "      got:  $(mask "${STORED_TOKEN}")" >&2
  exit 1
fi
echo "    OK: token-shaped secret created with a {{resolve:...}} string as its VALUE"

# Phase 1 must not capture observedProperties: phase 2's auto-refresh reads AWS only for records
# that lack them.
echo "==> Phase 1: deploy with --no-capture-observed-state"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-capture-observed-state \
  --yes

echo "==> Reading the registered task definition from AWS"
# JMESPath: flatten with `[]` after each filter, or chained filter projections return nothing.
LIVE_ENV=$(aws ecs describe-task-definition --task-definition "${FAMILY}" --region "${REGION}" \
  --query 'taskDefinition.containerDefinitions[?name==`app`][].environment[?name==`DB_PASSWORD`][].value | [0]' \
  --output text)
assert_read "the live container env DB_PASSWORD" "${LIVE_ENV}"

case "${LIVE_ENV}" in
  *'{{resolve:'*)
    echo "FAIL: the live container env DB_PASSWORD is still the LITERAL dynamic reference: $(mask "${LIVE_ENV}")" >&2
    exit 1
    ;;
esac
if [ "${LIVE_ENV}" != "${EXPECTED_PASSWORD}" ]; then
  echo "FAIL: the live container env DB_PASSWORD resolved to the WRONG value." >&2
  echo "      got:  $(mask "${LIVE_ENV}")" >&2
  echo "      want: $(mask "${EXPECTED_PASSWORD}")" >&2
  exit 1
fi
echo "    OK: the array-nested reference reached AWS RESOLVED -> $(mask "${LIVE_ENV}")"

LIVE_TOKEN=$(aws ecs describe-task-definition --task-definition "${FAMILY}" --region "${REGION}" \
  --query 'taskDefinition.containerDefinitions[?name==`app`][].environment[?name==`TOKEN_SHAPED`][].value | [0]' \
  --output text)
assert_read "the live container env TOKEN_SHAPED" "${LIVE_TOKEN}"
if [ "${LIVE_TOKEN}" != "${EXPECTED_TOKEN_SHAPED}" ]; then
  echo "FAIL: the live container env TOKEN_SHAPED is not the expected token-shaped value." >&2
  echo "      got:  $(mask "${LIVE_TOKEN}")" >&2
  exit 1
fi
echo "    OK: the token-shaped secret reached AWS as its literal resolved value"

LIVE_CDS=$(aws ecs describe-task-definition --task-definition "${FAMILY}" --region "${REGION}" \
  --query 'taskDefinition.containerDefinitions' --output json)
LIVE_ANCHOR_CMD=$(live_cd_field "${LIVE_CDS}" anchorprobe command)
assert_read "the live anchorprobe Command" "${LIVE_ANCHOR_CMD}"
assert_unkeyed_string_array "the live anchorprobe Command" "${LIVE_ANCHOR_CMD}" 3
LIVE_ANCHOR_CMD_1=$(json_index "${LIVE_ANCHOR_CMD}" 1)
assert_read "the live anchorprobe Command[1]" "${LIVE_ANCHOR_CMD_1}"
case "${LIVE_ANCHOR_CMD_1}" in
  *'{{resolve:'*)
    echo "FAIL: the anchor-arm Command position is still the LITERAL dynamic reference: $(mask "${LIVE_ANCHOR_CMD_1}")" >&2
    exit 1
    ;;
esac
if [ "${LIVE_ANCHOR_CMD_1}" != "${EXPECTED_ANCHOR_PW}" ]; then
  echo "FAIL: the anchor-arm reference did not reach AWS RESOLVED." >&2
  echo "      got:  $(mask "${LIVE_ANCHOR_CMD_1}")" >&2
  echo "      want: $(mask "${EXPECTED_ANCHOR_PW}")" >&2
  echo "      Every #2012 assertion below would then be vacuous: there is no plaintext to redact." >&2
  exit 1
fi
if [ "$(json_index "${LIVE_ANCHOR_CMD}" 0)" != "-c" ] \
  || [ "$(json_index "${LIVE_ANCHOR_CMD}" 2)" != "-v" ]; then
  echo "FAIL: AWS did not echo the Command anchors back unchanged, so the pairing has no evidence to rest on" >&2
  exit 1
fi
echo "    OK: the UNKEYED Command array reached AWS resolved, between anchors AWS echoed verbatim"

LIVE_ANCHOR_EP=$(live_cd_field "${LIVE_CDS}" anchorprobe entryPoint)
assert_read "the live anchorprobe EntryPoint" "${LIVE_ANCHOR_EP}"
assert_unkeyed_string_array "the live anchorprobe EntryPoint" "${LIVE_ANCHOR_EP}" 4
LIVE_EP_1=$(json_index "${LIVE_ANCHOR_EP}" 1)
LIVE_EP_3=$(json_index "${LIVE_ANCHOR_EP}" 3)
assert_read "the live anchorprobe EntryPoint[1]" "${LIVE_EP_1}"
assert_read "the live anchorprobe EntryPoint[3]" "${LIVE_EP_3}"
if [ "${LIVE_EP_1}" != "${EXPECTED_AMBIG_ALPHA}" ] || [ "${LIVE_EP_3}" != "${EXPECTED_AMBIG_BRAVO}" ]; then
  echo "FAIL: the negative control's two references did not reach AWS resolved to their own values." >&2
  echo "      got[1]: $(mask "${LIVE_EP_1}")  got[3]: $(mask "${LIVE_EP_3}")" >&2
  exit 1
fi
if [ "${EXPECTED_AMBIG_ALPHA}" = "${EXPECTED_AMBIG_BRAVO}" ]; then
  echo "FAIL: the negative control's two plaintexts are equal, so a mis-assignment between them would be invisible" >&2
  exit 1
fi
if [ "$(json_index "${LIVE_ANCHOR_EP}" 0)" != "-p" ] \
  || [ "$(json_index "${LIVE_ANCHOR_EP}" 2)" != "-p" ]; then
  echo "FAIL: the negative control's anchors are not the identical pair that makes it a control" >&2
  exit 1
fi
echo "    OK: the negative control reached AWS resolved, behind two IDENTICAL anchors"

echo "==> Reading cdkd state after phase 1"
STATE_JSON=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json)

TD_RECORD=$(printf '%s' "${STATE_JSON}" \
  | jq -c '.state.resources | to_entries[]
             | select(.value.resourceType=="AWS::ECS::TaskDefinition") | .value')
if [ -z "${TD_RECORD}" ] || [ "${TD_RECORD}" = "null" ]; then
  echo "FAIL: no AWS::ECS::TaskDefinition record in cdkd state" >&2
  exit 1
fi

# Select by name, never by index: list order is not guaranteed.
env_value_of() { # usage: env_value_of <bag-json> <container> <var>
  printf '%s' "$1" | jq -r --arg c "$2" --arg v "$3" \
    '(.ContainerDefinitions // [])[] | select(.Name==$c) | (.Environment // [])[]
       | select(.Name==$v) | .Value'
}

P1_PROPS=$(printf '%s' "${TD_RECORD}" | jq -c '.properties')
P1_STATE_SECRET=$(env_value_of "${P1_PROPS}" app DB_PASSWORD)
assert_read "state properties ContainerDefinitions[app].Environment[DB_PASSWORD]" "${P1_STATE_SECRET}"
if [ "${P1_STATE_SECRET}" != "${SECRET_EXPR}" ]; then
  echo "FAIL: state properties must hold the unresolved expression at the array-nested leaf." >&2
  echo "      got:  $(mask "${P1_STATE_SECRET}")" >&2
  echo "      want: ${SECRET_EXPR}" >&2
  exit 1
fi
echo "    OK: state properties hold the {{resolve:...}} expression at ContainerDefinitions[].Environment[]"

P1_STATE_TOKEN=$(env_value_of "${P1_PROPS}" app TOKEN_SHAPED)
assert_read "state properties ContainerDefinitions[app].Environment[TOKEN_SHAPED]" "${P1_STATE_TOKEN}"
if [ "${P1_STATE_TOKEN}" != "${TOKEN_EXPR}" ]; then
  echo "FAIL: state properties must hold the expression for the token-shaped secret (issue #1917)." >&2
  echo "      got:  $(mask "${P1_STATE_TOKEN}")" >&2
  echo "      want: ${TOKEN_EXPR}" >&2
  exit 1
fi
echo "    OK: the token-shaped secret is persisted as its own expression"

P1_ANCHOR_CMD=$(cd_field_of "${P1_PROPS}" anchorprobe Command)
assert_read "state properties ContainerDefinitions[anchorprobe].Command" "${P1_ANCHOR_CMD}"
assert_unkeyed_string_array "state properties anchorprobe Command" "${P1_ANCHOR_CMD}" 3
P1_ANCHOR_CMD_1=$(json_index "${P1_ANCHOR_CMD}" 1)
if [ "${P1_ANCHOR_CMD_1}" != "${ANCHOR_PW_EXPR}" ]; then
  echo "FAIL: state properties must hold the unresolved expression at the UNKEYED array position." >&2
  echo "      got:  $(mask "${P1_ANCHOR_CMD_1}")" >&2
  echo "      want: ${ANCHOR_PW_EXPR}" >&2
  exit 1
fi
P1_ANCHOR_EP=$(cd_field_of "${P1_PROPS}" anchorprobe EntryPoint)
assert_read "state properties ContainerDefinitions[anchorprobe].EntryPoint" "${P1_ANCHOR_EP}"
assert_unkeyed_string_array "state properties anchorprobe EntryPoint" "${P1_ANCHOR_EP}" 4
if [ "$(json_index "${P1_ANCHOR_EP}" 1)" != "${AMBIG_ALPHA_EXPR}" ] \
  || [ "$(json_index "${P1_ANCHOR_EP}" 3)" != "${AMBIG_BRAVO_EXPR}" ]; then
  echo "FAIL: state properties must hold the two DISTINCT expressions of the negative control" >&2
  exit 1
fi
if [ "${AMBIG_ALPHA_EXPR}" = "${AMBIG_BRAVO_EXPR}" ]; then
  echo "FAIL: the negative control's two expressions are equal, so rule 3 would have nothing to tell apart" >&2
  exit 1
fi
echo "    OK: both UNKEYED anchor-arm arrays hold their expressions in state properties"

P1_PHYSICAL_ID=$(printf '%s' "${TD_RECORD}" | jq -r '.physicalId')
if [ -z "${P1_PHYSICAL_ID}" ] || [ "${P1_PHYSICAL_ID}" = "null" ]; then
  echo "FAIL: could not read the task definition physicalId from state" >&2
  exit 1
fi
echo "    Task definition revision after phase 1: ${P1_PHYSICAL_ID}"

P1_OBSERVED=$(printf '%s' "${TD_RECORD}" | jq -r 'if .observedProperties == null then "absent" else "present" end')
if [ "${P1_OBSERVED}" != "absent" ]; then
  echo "FAIL: expected NO observedProperties after --no-capture-observed-state (got: ${P1_OBSERVED}) — phase 2 would be vacuous" >&2
  exit 1
fi
echo "    OK: the record carries no observed baseline yet (phase 2 is armed)"

# Grep only the consumer record: the secret's own record legitimately holds its unsafePlainText
# value.
if grep -qF "${EXPECTED_PASSWORD}" <<<"${TD_RECORD}"; then
  echo "FAIL: the resolved secret plaintext is present in the task definition record after phase 1" >&2
  exit 1
fi
if grep -qF "cdkd-decoy-never-created" <<<"${TD_RECORD}"; then
  echo "FAIL: the token-shaped secret plaintext is present in the task definition record after phase 1 (issue #1917)" >&2
  exit 1
fi
for anchor_needle in "${EXPECTED_ANCHOR_PW}" "${EXPECTED_AMBIG_ALPHA}" "${EXPECTED_AMBIG_BRAVO}"; do
  if grep -qF "${anchor_needle}" <<<"${TD_RECORD}"; then
    echo "FAIL: an anchor-arm plaintext is present in the task definition record after phase 1 (issue #2012)" >&2
    exit 1
  fi
done
echo "    OK: no resolved plaintext in the consumer record after phase 1"

echo "==> Phase 1d: cdkd drift on the array-nested secret (issue #1947)"

DRIFT_NEEDLES=("${EXPECTED_PASSWORD}" "${EXPECTED_ANCHOR_PW}" "${EXPECTED_AMBIG_ALPHA}"
  "${EXPECTED_AMBIG_BRAVO}" "${EXPECTED_DRIFT_PW}" "cdkd-decoy-never-created")
DRIFT_ERR_FILE=$(mktemp)

assert_no_drift_plaintext() {
  local what="$1" text="$2" needle
  for needle in "${DRIFT_NEEDLES[@]}"; do
    if grep -qF "${needle}" <<< "${text}"; then
      echo "FAIL: ${what} carries a resolved secret plaintext" >&2
      exit 1
    fi
  done
  echo "    OK: ${what} carries no plaintext"
}

assert_no_sentinel() { # assert_no_sentinel "<what>" "<text>"
  if grep -qF "${DRIFT_SENTINEL}" <<< "$2"; then
    echo "FAIL: $1 carried the AWS-current value at a secret-bearing array verbatim" >&2
    exit 1
  fi
}

diag_masked() {
  local out="$1" needle
  for needle in "${DRIFT_NEEDLES[@]}" "${DRIFT_SENTINEL}"; do
    out=${out//"${needle}"/***}
  done
  printf '%s\n' "${out}" >&2
}

run_drift() { # run_drift <extra args...> -> DRIFT_OUT / DRIFT_RC, stderr folded in
  set +e
  DRIFT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" "$@" 2>&1)
  DRIFT_RC=$?
  set -e
}

run_drift_json() { # -> DRIFT_JSON (stdout only) / DRIFT_JSON_ERR / DRIFT_JSON_RC
  set +e
  DRIFT_JSON=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json 2>"${DRIFT_ERR_FILE}")
  DRIFT_JSON_RC=$?
  set -e
  DRIFT_JSON_ERR=$(cat "${DRIFT_ERR_FILE}")
  if ! printf '%s' "${DRIFT_JSON}" | jq -e 'type == "array" and length == 1' >/dev/null; then
    echo "FAIL: 'cdkd drift --json' did not print one stack's report (rc=${DRIFT_JSON_RC})" >&2
    diag_masked "${DRIFT_JSON}${DRIFT_JSON_ERR}"
    exit 1
  fi
}

project_env() {
  aws codebuild batch-get-projects --names "${DRIFT_PROJECT}" --region "${REGION}" \
    | jq -r --arg k "$1" \
      '[.projects[0].environment.environmentVariables[]? | select(.name==$k) | .value] | (.[0] // empty)'
}

# Echo nothing here: the readback carries the resolved secret.
set_project_env() { # set_project_env <var> <value>
  local env_json
  env_json=$(aws codebuild batch-get-projects --names "${DRIFT_PROJECT}" --region "${REGION}" \
    | jq -c --arg k "$1" --arg v "$2" \
      '.projects[0].environment | .environmentVariables |= map(if .name == $k then .value = $v else . end)') \
    || return 1
  aws codebuild update-project --name "${DRIFT_PROJECT}" --region "${REGION}" \
    --environment "${env_json}" >/dev/null
}

project_state_env() {
  printf '%s' "$1" | jq -r --arg v "$2" \
    '[(.Environment.EnvironmentVariables // [])[] | select(.Name==$v) | .Value] | (.[0] // null)'
}

read_record() { # read_record <resourceType> -> that record from a fresh `state show`
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json \
    | jq -c --arg t "$1" '[.state.resources | to_entries[] | select(.value.resourceType==$t) | .value] | (.[0] // null)'
}

LIVE_DRIFT_PW=$(project_env DB_PASSWORD)
assert_read "the live CodeBuild env DB_PASSWORD" "${LIVE_DRIFT_PW}"
if [ "${LIVE_DRIFT_PW}" != "${EXPECTED_DRIFT_PW}" ]; then
  echo "FAIL: the project's array-nested reference did not reach AWS resolved: $(mask "${LIVE_DRIFT_PW}")" >&2
  exit 1
fi
PROJECT_RECORD=$(read_record AWS::CodeBuild::Project)
assert_read "the CodeBuild project record" "${PROJECT_RECORD}"
P1D_PROJECT_SECRET=$(project_state_env "$(printf '%s' "${PROJECT_RECORD}" | jq -c '.properties')" DB_PASSWORD)
if [ "${P1D_PROJECT_SECRET}" != "${DRIFT_PW_EXPR}" ]; then
  echo "FAIL: the project's state properties must hold the expression at the array-nested leaf" >&2
  echo "      got:  $(mask "${P1D_PROJECT_SECRET}")" >&2
  exit 1
fi
if [ "$(printf '%s' "${PROJECT_RECORD}" | jq -r '.observedProperties == null')" != "true" ]; then
  echo "FAIL: the project already carries an observed baseline, so this stop is not on the properties baseline" >&2
  exit 1
fi
echo "    OK: premise -- the project reached AWS resolved, and state holds the expression with no observed baseline"

run_drift
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift' reported drift on the freshly deployed stack (rc=${DRIFT_RC})" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift' on the clean stack" "${DRIFT_OUT}"
run_drift_json
if [ "${DRIFT_JSON_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --json' exited ${DRIFT_JSON_RC} on the freshly deployed stack" >&2
  diag_masked "${DRIFT_JSON}${DRIFT_JSON_ERR}"
  exit 1
fi
for consumer_type in AWS::ECS::TaskDefinition AWS::CodeBuild::Project; do
  if [ "$(printf '%s' "${DRIFT_JSON}" | jq -r --arg t "${consumer_type}" '[.[0].clean[] | select(.type==$t)] | length')" != "1" ]; then
    echo "FAIL: '${consumer_type}' is not reported compared-and-matched on the freshly deployed stack" >&2
    diag_masked "${DRIFT_JSON}"
    exit 1
  fi
done
if [ "$(printf '%s' "${DRIFT_JSON}" | jq -r '(.[0].drifted | length) + (.[0].notCompared | length)')" != "0" ]; then
  echo "FAIL: the freshly deployed stack has a drifted or not-compared resource" >&2
  diag_masked "${DRIFT_JSON}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift --json' on the clean stack" "${DRIFT_JSON}${DRIFT_JSON_ERR}"
echo "    OK: no drift -- both array consumers compared and matched"

echo "==> Injecting out-of-band drift on the project's array-nested DB_PASSWORD"
set_project_env DB_PASSWORD "${DRIFT_SENTINEL}"
if [ "$(project_env DB_PASSWORD)" != "${DRIFT_SENTINEL}" ]; then
  echo "FAIL: the console edit of DB_PASSWORD did not land -- the assertions below would be vacuous" >&2
  exit 1
fi
if [ "$(project_env MODE)" != "production" ]; then
  echo "FAIL: the console edit disturbed the non-secret sibling MODE" >&2
  exit 1
fi

run_drift
if [ "${DRIFT_RC}" -eq 0 ]; then
  echo "FAIL: 'cdkd drift' saw no drift after DB_PASSWORD was changed out of band" >&2
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift' on the drifted array" "${DRIFT_OUT}"
assert_no_sentinel "'cdkd drift'" "${DRIFT_OUT}"
DRIFT_AWS_LINE=$(grep -F "+ Environment.EnvironmentVariables:" <<< "${DRIFT_OUT}" || true)
if [ -z "${DRIFT_AWS_LINE}" ] || ! grep -qF '***' <<< "${DRIFT_AWS_LINE}"; then
  echo "FAIL: 'cdkd drift' did not report the drifted array's AWS side masked" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
run_drift_json
DRIFT_SET=$(printf '%s' "${DRIFT_JSON}" \
  | jq -r '[.[0].drifted[] | .type as $t | .changes[] | "\($t) \(.path)"] | sort | join(",")')
if [ "${DRIFT_SET}" != "AWS::CodeBuild::Project Environment.EnvironmentVariables" ]; then
  echo "FAIL: expected exactly one drifted path, the project's env-var array; got: '${DRIFT_SET}'" >&2
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift --json' on the drifted array" "${DRIFT_JSON}${DRIFT_JSON_ERR}"
assert_no_sentinel "'cdkd drift --json'" "${DRIFT_JSON}${DRIFT_JSON_ERR}"
echo "    OK: the console edit is reported at the array, masked, with no phantom drift elsewhere"

echo "==> Asserting --accept refuses the secret-bearing array"
run_drift --accept --yes
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --accept' failed instead of refusing the array (rc=${DRIFT_RC})" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift --accept'" "${DRIFT_OUT}"
assert_no_sentinel "'cdkd drift --accept'" "${DRIFT_OUT}"
if ! grep -qF "not accepting" <<< "${DRIFT_OUT}"; then
  echo "FAIL: --accept did not say it was refusing the secret-bearing array" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
PROJECT_RECORD=$(read_record AWS::CodeBuild::Project)
assert_read "the CodeBuild project record after --accept" "${PROJECT_RECORD}"
assert_no_drift_plaintext "the project record after --accept" "${PROJECT_RECORD}"
if grep -qF "${DRIFT_SENTINEL}" <<< "${PROJECT_RECORD}"; then
  echo "FAIL: --accept persisted the injected value at a secret-bearing array" >&2
  exit 1
fi
if grep -qF '"***"' <<< "${PROJECT_RECORD}"; then
  echo "FAIL: --accept persisted the MASK into the project record" >&2
  exit 1
fi
if [ "$(project_state_env "$(printf '%s' "${PROJECT_RECORD}" | jq -c '.properties')" DB_PASSWORD)" != "${DRIFT_PW_EXPR}" ]; then
  echo "FAIL: --accept did not leave DB_PASSWORD on its own {{resolve:...}} expression" >&2
  exit 1
fi
echo "    OK: --accept refused the array and left the expression in state"

echo "==> Reverting the injected drift"
revert_identity_snapshot "${DRIFT_ERR_FILE}-ids-before" "${STACK}" ArrayDriftProject || exit 1
run_drift --revert --yes
printf '%s\n' "${DRIFT_OUT}" > "${DRIFT_ERR_FILE}-revert-out"
revert_identity_verify "${DRIFT_ERR_FILE}-ids-before" "${DRIFT_ERR_FILE}-ids-after" 1 "${DRIFT_ERR_FILE}-revert-out" || exit 1
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --revert' failed (rc=${DRIFT_RC})" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift --revert'" "${DRIFT_OUT}"
assert_no_sentinel "'cdkd drift --revert'" "${DRIFT_OUT}"
REVERTED_PW=$(project_env DB_PASSWORD)
case "${REVERTED_PW}" in
  *'{{resolve:'*)
    echo "FAIL: --revert wrote the LITERAL {{resolve:...}} token into the live array" >&2
    exit 1
    ;;
esac
if [ "${REVERTED_PW}" != "${EXPECTED_DRIFT_PW}" ]; then
  echo "FAIL: --revert left DB_PASSWORD as $(mask "${REVERTED_PW}"), expected the resolved secret" >&2
  exit 1
fi
if [ "$(project_env MODE)" != "production" ]; then
  echo "FAIL: --revert corrupted the non-secret sibling MODE it re-sent in the same array" >&2
  exit 1
fi
echo "    OK: --revert restored the RESOLVED secret into the live array"
PROJECT_RECORD=$(read_record AWS::CodeBuild::Project)
assert_read "the CodeBuild project record after --revert" "${PROJECT_RECORD}"
assert_no_drift_plaintext "the project record after --revert" "${PROJECT_RECORD}"
if [ "$(project_state_env "$(printf '%s' "${PROJECT_RECORD}" | jq -c '.properties')" DB_PASSWORD)" != "${DRIFT_PW_EXPR}" ]; then
  echo "FAIL: the revert's state write did not keep DB_PASSWORD's expression" >&2
  exit 1
fi
run_drift
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift' still reports drift after --revert (rc=${DRIFT_RC})" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift' after --revert" "${DRIFT_OUT}"
echo "    OK: the stack is clean again after --revert"

echo "==> Asserting the resolution-failure path masks the array too"
ORIG_SECRET_STRING=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query SecretString --output text)
assert_read "the fixture secret's SecretString" "${ORIG_SECRET_STRING}"
STRIPPED_SECRET_STRING=$(printf '%s' "${ORIG_SECRET_STRING}" | jq -c 'del(.driftPw)')
# Pass secret values through a 0600 file, not argv, where `ps` would expose them.
SECRET_VALUE_FILE=$(umask 077 && mktemp)
put_secret_string() { # put_secret_string <value>
  printf '%s' "$1" > "${SECRET_VALUE_FILE}"
  aws secretsmanager put-secret-value --secret-id "${SECRET_NAME}" --region "${REGION}" \
    --secret-string "file://${SECRET_VALUE_FILE}" >/dev/null
  : > "${SECRET_VALUE_FILE}"
}
if [ "$(printf '%s' "${STRIPPED_SECRET_STRING}" | jq -r 'has("driftPw") or (has("password") | not)')" != "false" ]; then
  echo "FAIL: could not build a secret value lacking only driftPw -- the failure path would not be reached" >&2
  exit 1
fi
# A read right after PutSecretValue can still return the previous version, so poll.
secret_has_drift_pw() {
  aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --region "${REGION}" \
    --query SecretString --output text | jq -r 'has("driftPw")'
}
wait_secret_has_drift_pw() { # wait_secret_has_drift_pw <true|false>
  local _
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ "$(secret_has_drift_pw)" = "$1" ] && return 0
    sleep 3
  done
  echo "FAIL: the fixture secret never reported has(driftPw)=$1" >&2
  exit 1
}
put_secret_string "${STRIPPED_SECRET_STRING}"
wait_secret_has_drift_pw false
run_drift
FAILPATH_OUT="${DRIFT_OUT}"
FAILPATH_RC="${DRIFT_RC}"
run_drift_json
put_secret_string "${ORIG_SECRET_STRING}"
rm -f "${SECRET_VALUE_FILE}"
wait_secret_has_drift_pw true
if [ "$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --region "${REGION}" \
    --query SecretString --output text | jq -r '.driftPw // empty')" != "${EXPECTED_DRIFT_PW}" ]; then
  echo "FAIL: could not restore the fixture secret's driftPw after the failure-path runs" >&2
  exit 1
fi
if [ "${FAILPATH_RC}" -eq 0 ]; then
  echo "FAIL: 'cdkd drift' exited 0 with the project's reference unresolvable -- the failure path never reported it" >&2
  diag_masked "${FAILPATH_OUT}"
  exit 1
fi
if ! grep -qF "could not resolve the dynamic reference" <<< "${FAILPATH_OUT}"; then
  echo "FAIL: 'cdkd drift' did not report the unresolvable reference, so the failure path is unproven" >&2
  diag_masked "${FAILPATH_OUT}"
  exit 1
fi
if [ "$(printf '%s' "${DRIFT_JSON}" | jq -r '[.[0].notCompared[] | select(.type=="AWS::CodeBuild::Project")] | length')" != "1" ]; then
  echo "FAIL: 'cdkd drift --json' does not report the project as not fully compared" >&2
  diag_masked "${DRIFT_JSON}"
  exit 1
fi
FAILPATH_SET=$(printf '%s' "${DRIFT_JSON}" \
  | jq -r '[.[0].drifted[] | select(.type=="AWS::CodeBuild::Project") | .changes[] | "\(.path) \(.awsValue == "***")"] | join(",")')
if [ "${FAILPATH_SET}" != "Environment.EnvironmentVariables true" ]; then
  echo "FAIL: expected the project's env-var array reported once with a masked AWS side; got: '${FAILPATH_SET}'" >&2
  exit 1
fi
FAILPATH_AWS_LINE=$(grep -F "+ Environment.EnvironmentVariables:" <<< "${FAILPATH_OUT}" || true)
if [ -z "${FAILPATH_AWS_LINE}" ] || ! grep -qF '***' <<< "${FAILPATH_AWS_LINE}"; then
  echo "FAIL: 'cdkd drift' did not report the array's AWS side masked on the resolution-failure path" >&2
  diag_masked "${FAILPATH_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift' on the resolution-failure path" "${FAILPATH_OUT}"
assert_no_drift_plaintext "'cdkd drift --json' on the resolution-failure path" "${DRIFT_JSON}${DRIFT_JSON_ERR}"
echo "    OK: with the reference unresolvable, the array is still masked by position"

TD_RECORD=$(read_record AWS::ECS::TaskDefinition)
assert_read "the task definition record after phase 1d" "${TD_RECORD}"
if [ "$(printf '%s' "${TD_RECORD}" | jq -r '.observedProperties == null')" != "true" ] \
  || [ "$(printf '%s' "${TD_RECORD}" | jq -r '.physicalId')" != "${P1_PHYSICAL_ID}" ]; then
  echo "FAIL: phase 1d changed the task definition record, so phase 2 would prove nothing" >&2
  exit 1
fi
assert_no_drift_plaintext "the task definition record after phase 1d" "${TD_RECORD}"
echo "    OK: the task definition record is as phase 1 left it"

echo "==> Phase 2: redeploy UNCHANGED with the observed capture enabled"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE_JSON=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json)
TD_RECORD=$(printf '%s' "${STATE_JSON}" \
  | jq -c '.state.resources | to_entries[]
             | select(.value.resourceType=="AWS::ECS::TaskDefinition") | .value')

P2_OBSERVED_PRESENT=$(printf '%s' "${TD_RECORD}" | jq -r 'if .observedProperties == null then "absent" else "present" end')
if [ "${P2_OBSERVED_PRESENT}" != "present" ]; then
  echo "FAIL: expected observedProperties to be captured on the unchanged redeploy (got: ${P2_OBSERVED_PRESENT}) — the case under test never ran" >&2
  exit 1
fi
echo "    OK: an observed baseline was captured"

# An unchanged revision is what proves the unchanged path; observedProperties is captured on an
# UPDATE too.
P2_PHYSICAL_ID=$(printf '%s' "${TD_RECORD}" | jq -r '.physicalId')
if [ "${P2_PHYSICAL_ID}" != "${P1_PHYSICAL_ID}" ]; then
  echo "FAIL: the task definition was UPDATED on the redeploy (revision changed), so the resource did not take the unchanged path" >&2
  echo "      phase 1: ${P1_PHYSICAL_ID}" >&2
  echo "      phase 2: ${P2_PHYSICAL_ID}" >&2
  echo "      Every assertion below would pass via the value scan, proving nothing about issue #1915." >&2
  exit 1
fi
echo "    OK: same task definition revision — the resource took the UNCHANGED path"

P2_OBSERVED=$(printf '%s' "${TD_RECORD}" | jq -c '.observedProperties')
# The template sets none of these three members, so their presence proves an AWS readback
# (`Family` would not).
for member in Volumes PlacementConstraints Tags; do
  if [ "$(printf '%s' "${P2_OBSERVED}" | jq -r --arg m "${member}" 'has($m)')" != "true" ]; then
    echo "FAIL: observedProperties lacks '${member}', which only readCurrentStateTaskDefinition emits — the baseline is not an AWS readback, so the assertions below prove nothing" >&2
    exit 1
  fi
  if [ "$(printf '%s' "${P1_PROPS}" | jq -r --arg m "${member}" 'has($m)')" != "false" ]; then
    echo "FAIL: template properties already carry '${member}', so it cannot discriminate a readback from a copy — pick a different member" >&2
    exit 1
  fi
done
echo "    OK: the baseline carries AWS-only members, so it is a real readback"

P2_OBSERVED_SECRET=$(env_value_of "${P2_OBSERVED}" app DB_PASSWORD)
assert_read "observedProperties ContainerDefinitions[app].Environment[DB_PASSWORD]" "${P2_OBSERVED_SECRET}"
if [ "${P2_OBSERVED_SECRET}" != "${SECRET_EXPR}" ]; then
  echo "FAIL: observedProperties must hold the unresolved expression at the array-nested leaf (issue #1915)." >&2
  echo "      got:  $(mask "${P2_OBSERVED_SECRET}")" >&2
  echo "      want: ${SECRET_EXPR}" >&2
  exit 1
fi
echo "    OK: observedProperties hold the {{resolve:...}} expression at the array-nested leaf"

P2_OBSERVED_TOKEN=$(env_value_of "${P2_OBSERVED}" app TOKEN_SHAPED)
assert_read "observedProperties ContainerDefinitions[app].Environment[TOKEN_SHAPED]" "${P2_OBSERVED_TOKEN}"
if [ "${P2_OBSERVED_TOKEN}" != "${TOKEN_EXPR}" ]; then
  echo "FAIL: observedProperties must hold the expression for the token-shaped secret (issue #1917)." >&2
  echo "      got:  $(mask "${P2_OBSERVED_TOKEN}")" >&2
  echo "      want: ${TOKEN_EXPR}" >&2
  exit 1
fi
echo "    OK: the token-shaped secret is redacted in the observed baseline too"

P2_MODE=$(env_value_of "${P2_OBSERVED}" app MODE)
P2_ROLE=$(env_value_of "${P2_OBSERVED}" sidecar ROLE)
assert_read "observedProperties ContainerDefinitions[app].Environment[MODE]" "${P2_MODE}"
assert_read "observedProperties ContainerDefinitions[sidecar].Environment[ROLE]" "${P2_ROLE}"
if [ "${P2_MODE}" != "production" ] || [ "${P2_ROLE}" != "sidecar" ]; then
  echo "FAIL: non-secret array siblings were altered (MODE='${P2_MODE}', sidecar ROLE='${P2_ROLE}')" >&2
  exit 1
fi
echo "    OK: non-secret siblings in the same arrays are untouched"

P2_ANCHOR_CMD=$(cd_field_of "${P2_OBSERVED}" anchorprobe Command)
assert_read "observedProperties ContainerDefinitions[anchorprobe].Command" "${P2_ANCHOR_CMD}"
assert_unkeyed_string_array "observedProperties anchorprobe Command" "${P2_ANCHOR_CMD}" 3
if [ "$(json_index "${P2_ANCHOR_CMD}" 0)" != "-c" ] \
  || [ "$(json_index "${P2_ANCHOR_CMD}" 2)" != "-v" ]; then
  echo "FAIL: the readback's Command anchors are not what the source spells, so the gate had no evidence to pair on" >&2
  exit 1
fi
P2_ANCHOR_CMD_1=$(json_index "${P2_ANCHOR_CMD}" 1)
assert_read "observedProperties anchorprobe Command[1]" "${P2_ANCHOR_CMD_1}"
if [ "${P2_ANCHOR_CMD_1}" != "${ANCHOR_PW_EXPR}" ]; then
  echo "FAIL: observedProperties must hold the expression at the UNKEYED array position (issue #2012)." >&2
  echo "      got:  $(mask "${P2_ANCHOR_CMD_1}")" >&2
  echo "      want: ${ANCHOR_PW_EXPR}" >&2
  exit 1
fi
echo "    OK: the anchor gate PAIRED the unkeyed Command array and persisted the expression"

P2_ANCHOR_EP=$(cd_field_of "${P2_OBSERVED}" anchorprobe EntryPoint)
assert_read "observedProperties ContainerDefinitions[anchorprobe].EntryPoint" "${P2_ANCHOR_EP}"
assert_unkeyed_string_array "observedProperties anchorprobe EntryPoint" "${P2_ANCHOR_EP}" 4
if [ "$(json_index "${P2_ANCHOR_EP}" 0)" != "-p" ] \
  || [ "$(json_index "${P2_ANCHOR_EP}" 2)" != "-p" ]; then
  echo "FAIL: the negative control's anchors were rewritten, so its refusal would not be attributable to rule 3" >&2
  exit 1
fi
P2_EP_1=$(json_index "${P2_ANCHOR_EP}" 1)
P2_EP_3=$(json_index "${P2_ANCHOR_EP}" 3)
assert_read "observedProperties anchorprobe EntryPoint[1]" "${P2_EP_1}"
assert_read "observedProperties anchorprobe EntryPoint[3]" "${P2_EP_3}"
if [ "${P2_EP_1}" != "***" ] || [ "${P2_EP_3}" != "***" ]; then
  echo "FAIL: a refused indistinguishable position must FAIL CLOSED to the literal mask (issue #2012 rule 3 disposition per issue #2852)." >&2
  echo "      plaintext here is the old leak; the EXPRESSION here is a pair-everything mutation; only '***' is correct." >&2
  echo "      got[1]: $(mask "${P2_EP_1}")  got[3]: $(mask "${P2_EP_3}")" >&2
  exit 1
fi
echo "    OK: the anchor gate REFUSED the indistinguishable array and FAILED CLOSED to the mask"

if grep -qF "${EXPECTED_PASSWORD}" <<<"${TD_RECORD}"; then
  echo "FAIL: the resolved secret plaintext is present in the task definition record after the unchanged redeploy (issue #1915)" >&2
  exit 1
fi
if grep -qF "cdkd-decoy-never-created" <<<"${TD_RECORD}"; then
  echo "FAIL: the token-shaped secret plaintext is present in the task definition record after the unchanged redeploy (issue #1917)" >&2
  exit 1
fi
if grep -qF "${EXPECTED_ANCHOR_PW}" <<<"${TD_RECORD}"; then
  echo "FAIL: the anchor-paired plaintext is present in the task definition record after the unchanged redeploy (issue #2012)" >&2
  exit 1
fi
if grep -qF "${EXPECTED_AMBIG_ALPHA}" <<<"${TD_RECORD}" \
  || grep -qF "${EXPECTED_AMBIG_BRAVO}" <<<"${TD_RECORD}"; then
  echo "FAIL: a refused indistinguishable position persisted its decrypted readback -- the issue #2852 fail-closed contract is broken" >&2
  exit 1
fi
echo "    OK: no resolved plaintext in the consumer record after phase 2"
PROJECT_RECORD=$(read_record AWS::CodeBuild::Project)
assert_read "the CodeBuild project record after phase 2" "${PROJECT_RECORD}"
assert_no_drift_plaintext "the CodeBuild project record after phase 2" "${PROJECT_RECORD}"

echo "==> Asserting the redacted state still diffs clean"
DIFF_RC=0
DIFF_OUT=$(node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --fail 2>&1) || DIFF_RC=$?
if [ "${DIFF_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --fail' reported a change after redaction (rc=${DIFF_RC})." >&2
  echo "      A redaction that stores the WRONG expression shows up exactly here." >&2
  printf '%s\n' "${DIFF_OUT}" \
    | sed -e "s|${EXPECTED_PASSWORD}|***|g" -e "s|${EXPECTED_TOKEN_SHAPED}|***|g" >&2
  exit 1
fi
echo "    OK: no spurious change after redaction"

echo "==> Phase 2d: cdkd drift over the masked observed baseline (issues #1947 / #3595)"
TD_LOGICAL_ID=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json \
  | jq -r '[.state.resources | to_entries[] | select(.value.resourceType=="AWS::ECS::TaskDefinition") | .key] | (.[0] // empty)')
assert_read "the task definition's logical id" "${TD_LOGICAL_ID}"

run_drift
if [ "${DRIFT_RC}" -ne 2 ]; then
  echo "FAIL: 'cdkd drift' over the masked baseline exited ${DRIFT_RC}, expected 2 (not compared, nothing drifted)" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift' over the masked baseline" "${DRIFT_OUT}"
run_drift_json
TD_CAUSE=$(printf '%s' "${DRIFT_JSON}" | jq -r --arg id "${TD_LOGICAL_ID}" \
  '[.[0].notCompared[] | select(.logicalId==$id) | .cause] | join(",")')
DRIFTED_COUNT=$(printf '%s' "${DRIFT_JSON}" | jq -r '.[0].drifted | length')
if [ "${TD_CAUSE}" != "uncertifiedBaseline" ] || [ "${DRIFTED_COUNT}" != "0" ]; then
  echo "FAIL: expected the task definition not-compared as 'uncertifiedBaseline' and nothing drifted; got cause '${TD_CAUSE}', ${DRIFTED_COUNT} drifted" >&2
  exit 1
fi
echo "    OK: the masked positions are reported not compared (uncertifiedBaseline), nothing drifted"
assert_no_drift_plaintext "'cdkd drift --json' over the masked baseline" "${DRIFT_JSON}${DRIFT_JSON_ERR}"

for plan_mode in --accept --revert; do
  run_drift "${plan_mode}" --dry-run
  if [ "${DRIFT_RC}" -ne 0 ]; then
    echo "FAIL: 'cdkd drift ${plan_mode} --dry-run' failed over the masked baseline (rc=${DRIFT_RC})" >&2
    diag_masked "${DRIFT_OUT}"
    exit 1
  fi
  assert_no_drift_plaintext "'cdkd drift ${plan_mode} --dry-run' over the masked baseline" "${DRIFT_OUT}"
done

TD_OBSERVED_BEFORE=$(read_record AWS::ECS::TaskDefinition | jq -cS '.observedProperties')
assert_read "the task definition's observed baseline before --accept" "${TD_OBSERVED_BEFORE}"
run_drift --accept --yes
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --accept' failed over the masked baseline (rc=${DRIFT_RC})" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift --accept' over the masked baseline" "${DRIFT_OUT}"
TD_RECORD=$(read_record AWS::ECS::TaskDefinition)
assert_read "the task definition record after --accept" "${TD_RECORD}"
assert_no_drift_plaintext "the task definition record after --accept" "${TD_RECORD}"
PROJECT_RECORD=$(read_record AWS::CodeBuild::Project)
assert_read "the CodeBuild project record after --accept" "${PROJECT_RECORD}"
assert_no_drift_plaintext "the CodeBuild project record after --accept" "${PROJECT_RECORD}"
if [ "$(printf '%s' "${TD_RECORD}" | jq -cS '.observedProperties')" != "${TD_OBSERVED_BEFORE}" ]; then
  echo "FAIL: --accept rewrote the task definition's observed baseline over a not-compared position" >&2
  exit 1
fi
P2D_OBSERVED=$(printf '%s' "${TD_RECORD}" | jq -c '.observedProperties')
P2D_EP=$(cd_field_of "${P2D_OBSERVED}" anchorprobe EntryPoint)
assert_read "observedProperties anchorprobe EntryPoint after --accept" "${P2D_EP}"
if [ "$(json_index "${P2D_EP}" 1)" != "***" ] || [ "$(json_index "${P2D_EP}" 3)" != "***" ] \
  || [ "$(json_index "$(cd_field_of "${P2D_OBSERVED}" anchorprobe Command)" 1)" != "${ANCHOR_PW_EXPR}" ] \
  || [ "$(env_value_of "${P2D_OBSERVED}" app DB_PASSWORD)" != "${SECRET_EXPR}" ]; then
  echo "FAIL: --accept rewrote the masked observed baseline instead of leaving it as it was" >&2
  exit 1
fi
echo "    OK: --accept left the mask, the paired expression and the keyed expression in place"

echo "==> Phase 2r: rotate ambigBravo, redeploy UNCHANGED, re-capture the masked baseline (issue #3595)"
ROTATED_AMBIG_BRAVO="cdkd-anchor-ambiguous-bravo-rotated-745"
DRIFT_NEEDLES+=("${ROTATED_AMBIG_BRAVO}")
P2R_BEFORE=$(read_record AWS::ECS::TaskDefinition | jq -cS '.observedProperties')
assert_read "the task definition's observed baseline before the re-capture" "${P2R_BEFORE}"
P2R_BEFORE_EP=$(cd_field_of "${P2R_BEFORE}" anchorprobe EntryPoint)
if [ "$(json_index "${P2R_BEFORE_EP}" 1)" != "***" ] || [ "$(json_index "${P2R_BEFORE_EP}" 3)" != "***" ]; then
  echo "FAIL: premise: both refused EntryPoint positions must be masked before the re-capture, or it has nothing to repair" >&2
  exit 1
fi
ROT_ORIG_SECRET=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query SecretString --output text)
assert_read "the fixture secret's SecretString before the rotation" "${ROT_ORIG_SECRET}"
ROT_NEW_SECRET=$(printf '%s' "${ROT_ORIG_SECRET}" | jq -c --arg v "${ROTATED_AMBIG_BRAVO}" '.ambigBravo = $v')
SECRET_VALUE_FILE=$(umask 077 && mktemp)
put_secret_string "${ROT_NEW_SECRET}"
rm -f "${SECRET_VALUE_FILE}"
rotated=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if [ "$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --region "${REGION}" \
      --query SecretString --output text | jq -r '.ambigBravo // empty')" = "${ROTATED_AMBIG_BRAVO}" ]; then
    rotated=1
    break
  fi
  sleep 3
done
if [ "${rotated}" -ne 1 ]; then
  echo "FAIL: the fixture secret never reported the rotated ambigBravo" >&2
  exit 1
fi
echo "    OK: ambigBravo rotated out of band; the registered revision still holds the old value"

# --verbose output can hold every seeded plaintext, so it is captured and only printed masked.
redeploy_verbose() { # -> P2R_DEPLOY_OUT; a failed deploy prints masked and exits
  local rc=0
  P2R_DEPLOY_OUT=$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --verbose --yes 2>&1) || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: the NO_CHANGE redeploy failed (rc=${rc})" >&2
    diag_masked "${P2R_DEPLOY_OUT}"
    exit 1
  fi
}
redeploy_verbose
assert_no_drift_plaintext "the re-capturing deploy's --verbose output" "${P2R_DEPLOY_OUT}"
TD_RECORD=$(read_record AWS::ECS::TaskDefinition)
assert_read "the task definition record after the re-capture" "${TD_RECORD}"
if [ "$(printf '%s' "${TD_RECORD}" | jq -r '.physicalId')" != "${P1_PHYSICAL_ID}" ]; then
  echo "FAIL: the task definition was UPDATED on the redeploy, so the re-capture was not what rewrote its baseline" >&2
  exit 1
fi
P2R_OBSERVED=$(printf '%s' "${TD_RECORD}" | jq -c '.observedProperties')
P2R_EP=$(cd_field_of "${P2R_OBSERVED}" anchorprobe EntryPoint)
assert_read "observedProperties anchorprobe EntryPoint after the re-capture" "${P2R_EP}"
assert_unkeyed_string_array "observedProperties anchorprobe EntryPoint after the re-capture" "${P2R_EP}" 4
P2R_EP_1=$(json_index "${P2R_EP}" 1)
P2R_EP_3=$(json_index "${P2R_EP}" 3)
if [ "${P2R_EP_1}" != "${AMBIG_ALPHA_EXPR}" ]; then
  echo "FAIL: a NO_CHANGE redeploy must re-capture the certifiable masked position as its expression (issue #3595)." >&2
  echo "      got:  $(mask "${P2R_EP_1}")" >&2
  echo "      want: ${AMBIG_ALPHA_EXPR}" >&2
  exit 1
fi
echo "    OK: the certifiable masked position was re-captured as its expression"
if [ "${P2R_EP_3}" != "***" ]; then
  echo "FAIL: the rotated position must stay masked after the re-capture: got $(mask "${P2R_EP_3}")" >&2
  exit 1
fi
echo "    OK: the uncertifiable (rotated) position stayed masked"
P2R_RESTORED=$(printf '%s' "${P2R_OBSERVED}" \
  | jq -cS '(.ContainerDefinitions[] | select(.Name=="anchorprobe") | .EntryPoint[1]) |= "***"')
if [ "${P2R_RESTORED}" != "${P2R_BEFORE}" ]; then
  echo "FAIL: the re-capture changed the observed baseline outside the masked position it certified" >&2
  exit 1
fi
echo "    OK: nothing else in the observed baseline changed"
assert_no_drift_plaintext "the task definition record after the re-capture" "${TD_RECORD}"

run_drift
if [ "${DRIFT_RC}" -ne 2 ]; then
  echo "FAIL: 'cdkd drift' after the re-capture exited ${DRIFT_RC}, expected 2 (the rotated position is still not compared)" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift' after the re-capture" "${DRIFT_OUT}"
run_drift_json
P2R_CAUSE=$(printf '%s' "${DRIFT_JSON}" | jq -r --arg id "${TD_LOGICAL_ID}" \
  '[.[0].notCompared[] | select(.logicalId==$id) | .cause] | join(",")')
P2R_DRIFTED=$(printf '%s' "${DRIFT_JSON}" | jq -r '.[0].drifted | length')
if [ "${P2R_CAUSE}" != "uncertifiedBaseline" ] || [ "${P2R_DRIFTED}" != "0" ]; then
  echo "FAIL: expected the task definition still not compared as 'uncertifiedBaseline' and nothing drifted; got cause '${P2R_CAUSE}', ${P2R_DRIFTED} drifted" >&2
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift --json' after the re-capture" "${DRIFT_JSON}${DRIFT_JSON_ERR}"
echo "    OK: the remaining masked position is still reported not compared (uncertifiedBaseline)"

redeploy_verbose
assert_no_drift_plaintext "the second NO_CHANGE deploy's --verbose output" "${P2R_DEPLOY_OUT}"
if [ "$(read_record AWS::ECS::TaskDefinition | jq -cS '.observedProperties')" \
  != "$(printf '%s' "${P2R_OBSERVED}" | jq -cS '.')" ]; then
  echo "FAIL: a second NO_CHANGE redeploy changed the re-captured baseline" >&2
  exit 1
fi
echo "    OK: a second NO_CHANGE redeploy left the re-captured baseline as it was"

SECRET_VALUE_FILE=$(umask 077 && mktemp)
put_secret_string "${ROT_ORIG_SECRET}"
rm -f "${SECRET_VALUE_FILE}"
unset ROT_ORIG_SECRET ROT_NEW_SECRET
restored=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if [ "$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --region "${REGION}" \
      --query SecretString --output text | jq -r '.ambigBravo // empty')" = "${EXPECTED_AMBIG_BRAVO}" ]; then
    restored=1
    break
  fi
  sleep 3
done
if [ "${restored}" -ne 1 ]; then
  echo "FAIL: the fixture secret never reported ambigBravo rotated back" >&2
  exit 1
fi
redeploy_verbose
assert_no_drift_plaintext "the third NO_CHANGE deploy's --verbose output" "${P2R_DEPLOY_OUT}"
TD_RECORD=$(read_record AWS::ECS::TaskDefinition)
assert_read "the task definition record after the rotate-back re-capture" "${TD_RECORD}"
if [ "$(printf '%s' "${TD_RECORD}" | jq -r '.physicalId')" != "${P1_PHYSICAL_ID}" ]; then
  echo "FAIL: the task definition was UPDATED on the rotate-back redeploy" >&2
  exit 1
fi
P2R_FINAL_EP=$(cd_field_of "$(printf '%s' "${TD_RECORD}" | jq -c '.observedProperties')" anchorprobe EntryPoint)
assert_read "observedProperties anchorprobe EntryPoint after the rotate-back re-capture" "${P2R_FINAL_EP}"
if [ "$(json_index "${P2R_FINAL_EP}" 1)" != "${AMBIG_ALPHA_EXPR}" ] \
  || [ "$(json_index "${P2R_FINAL_EP}" 3)" != "${AMBIG_BRAVO_EXPR}" ]; then
  echo "FAIL: after ambigBravo was rotated back, a NO_CHANGE redeploy must clear the last mask too" >&2
  echo "      got[1]: $(mask "$(json_index "${P2R_FINAL_EP}" 1)")  got[3]: $(mask "$(json_index "${P2R_FINAL_EP}" 3)")" >&2
  exit 1
fi
assert_no_drift_plaintext "the task definition record after the rotate-back re-capture" "${TD_RECORD}"
echo "    OK: the last masked position was re-captured once it became certifiable"
run_drift
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift' after the last mask cleared exited ${DRIFT_RC}, expected 0" >&2
  diag_masked "${DRIFT_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift' after the last mask cleared" "${DRIFT_OUT}"
run_drift_json
if [ "$(printf '%s' "${DRIFT_JSON}" | jq -r --arg id "${TD_LOGICAL_ID}" '[.[0].clean[] | select(.logicalId==$id)] | length')" != "1" ]; then
  echo "FAIL: the task definition is not reported compared-and-matched once its baseline holds no mask" >&2
  diag_masked "${DRIFT_JSON}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd drift --json' after the last mask cleared" "${DRIFT_JSON}${DRIFT_JSON_ERR}"
echo "    OK: the task definition now reads compared-and-matched"

P2R_REFRESH_RC=0
P2R_REFRESH_OUT=$(node "${LOCAL_DIST}" state refresh-observed "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1) || P2R_REFRESH_RC=$?
if [ "${P2R_REFRESH_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd state refresh-observed' failed (rc=${P2R_REFRESH_RC})" >&2
  diag_masked "${P2R_REFRESH_OUT}"
  exit 1
fi
assert_no_drift_plaintext "'cdkd state refresh-observed' output" "${P2R_REFRESH_OUT}"
P2R_REFRESH_EP=$(cd_field_of "$(read_record AWS::ECS::TaskDefinition | jq -c '.observedProperties')" anchorprobe EntryPoint)
assert_read "observedProperties anchorprobe EntryPoint after refresh-observed" "${P2R_REFRESH_EP}"
if [ "$(json_index "${P2R_REFRESH_EP}" 1)" != "***" ] || [ "$(json_index "${P2R_REFRESH_EP}" 3)" != "***" ]; then
  echo "FAIL: 'cdkd state refresh-observed' must write both refused positions back as the mask (rule 3, empty map)" >&2
  echo "      got[1]: $(mask "$(json_index "${P2R_REFRESH_EP}" 1)")  got[3]: $(mask "$(json_index "${P2R_REFRESH_EP}" 3)")" >&2
  exit 1
fi
echo "    OK: refresh-observed wrote the masks back"
redeploy_verbose
assert_no_drift_plaintext "the post-refresh NO_CHANGE deploy's --verbose output" "${P2R_DEPLOY_OUT}"
if [ "$(read_record AWS::ECS::TaskDefinition | jq -r '.physicalId')" != "${P1_PHYSICAL_ID}" ]; then
  echo "FAIL: the task definition was UPDATED on the post-refresh redeploy, so the re-capture was not what rewrote its baseline" >&2
  exit 1
fi
P2R_AGAIN_EP=$(cd_field_of "$(read_record AWS::ECS::TaskDefinition | jq -c '.observedProperties')" anchorprobe EntryPoint)
if [ "$(json_index "${P2R_AGAIN_EP}" 1)" != "${AMBIG_ALPHA_EXPR}" ] \
  || [ "$(json_index "${P2R_AGAIN_EP}" 3)" != "${AMBIG_BRAVO_EXPR}" ]; then
  echo "FAIL: the NO_CHANGE deploy after refresh-observed must re-capture both positions" >&2
  exit 1
fi
assert_no_drift_plaintext "the task definition record after the post-refresh re-capture" "$(read_record AWS::ECS::TaskDefinition)"
echo "    OK: the next NO_CHANGE deploy re-captured both positions"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

# Deregistered task definitions remain as INACTIVE, and list-task-definitions is eventually
# consistent, so poll for no ACTIVE revision.
ACTIVE_TDS=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  ACTIVE_TDS=$(aws ecs list-task-definitions --family-prefix "${FAMILY}" --status ACTIVE \
    --region "${REGION}" --query 'length(taskDefinitionArns)' --output text)
  [ "${ACTIVE_TDS}" = "0" ] && break
  sleep 3
done
if [ "${ACTIVE_TDS}" != "0" ]; then
  echo "FAIL: ${ACTIVE_TDS} ACTIVE revision(s) of task definition family '${FAMILY}' remain after destroy" >&2
  exit 1
fi
echo "    OK: no ACTIVE task definition revision remains"

# batch-get-projects succeeds for a missing name, so count the results instead of using
# gone_probe.
DRIFT_PROJECTS_LEFT=$(aws codebuild batch-get-projects --names "${DRIFT_PROJECT}" \
  --region "${REGION}" --query 'length(projects)' --output text)
if [ "${DRIFT_PROJECTS_LEFT}" != "0" ]; then
  echo "FAIL: CodeBuild project '${DRIFT_PROJECT}' still exists after destroy" >&2
  exit 1
fi
assert_gone "IAM role ${DRIFT_ROLE} still exists after destroy" aws iam get-role --role-name "${DRIFT_ROLE}"
echo "    OK: the drift arm's project and role are gone"

# DeleteSecret only schedules deletion by default, so a set DeletedDate is a pass.
if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
  SECRET_DELETED_DATE="GONE"
elif ! SECRET_DELETED_DATE=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
    --region "${REGION}" --query 'DeletedDate' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${SECRET_DELETED_DATE}" \
    && SECRET_DELETED_DATE="GONE" \
    || { echo "FAIL: describe-secret requery undetermined: ${SECRET_DELETED_DATE}" >&2; exit 1; }
fi
if [ "${SECRET_DELETED_DATE}" = "GONE" ]; then
  echo "    OK: secret is gone"
elif [ -n "${SECRET_DELETED_DATE}" ] && [ "${SECRET_DELETED_DATE}" != "None" ]; then
  echo "    OK: secret is scheduled for deletion (DeletedDate=${SECRET_DELETED_DATE})"
else
  echo "FAIL: secret '${SECRET_NAME}' still ACTIVE after destroy (no DeletedDate set)" >&2
  exit 1
fi

if gone_probe aws secretsmanager describe-secret --secret-id "${TOKEN_SECRET_NAME}" --region "${REGION}"; then
  echo "FAIL: destroy deleted the out-of-band secret '${TOKEN_SECRET_NAME}' — cdkd must not touch a resource it does not manage" >&2
  exit 1
fi
# Not assert_read: an empty DeletedDate is the PASS case here.
TOKEN_DELETED_DATE=$(aws secretsmanager describe-secret --secret-id "${TOKEN_SECRET_NAME}" \
  --region "${REGION}" --query 'DeletedDate' --output text)
if [ -n "${TOKEN_DELETED_DATE}" ] && [ "${TOKEN_DELETED_DATE}" != "None" ]; then
  echo "FAIL: destroy scheduled the out-of-band secret '${TOKEN_SECRET_NAME}' for deletion (DeletedDate=${TOKEN_DELETED_DATE})" >&2
  exit 1
fi
echo "    OK: destroy left the unmanaged token-shaped secret intact"
aws secretsmanager delete-secret --secret-id "${TOKEN_SECRET_NAME}" \
  --force-delete-without-recovery --region "${REGION}" >/dev/null
# --force-delete-without-recovery is asynchronous, so poll.
token_gone=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if gone_probe aws secretsmanager describe-secret --secret-id "${TOKEN_SECRET_NAME}" --region "${REGION}"; then
    token_gone=1
    break
  fi
  sleep 3
done
if [ "${token_gone}" -ne 1 ]; then
  echo "FAIL: out-of-band secret '${TOKEN_SECRET_NAME}' still exists after its explicit delete" >&2
  exit 1
fi
echo "    OK: out-of-band token-shaped secret is gone"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

# Run cleanup on the success path too: the version sweep would be skipped once the trap is
# disarmed.
echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "secrets-array-nested state teardown"

echo "[verify] PASS — an array-nested secret is redacted in observedProperties on the UNCHANGED-resource path (issue #1915), a token-shaped secret plaintext is redacted on both the template-sourced and same-generation rows (issue #1917), an UNKEYED array is redacted by ANCHOR PAIRING while its indistinguishable twin is refused and FAILS CLOSED to the mask (issues #2012 / #2852), non-secret siblings untouched, cdkd drift on the array shape is clean when fresh, masks a drifted array, refuses to --accept it and --reverts it RESOLVED, and reports a masked baseline position as not compared and leaks nothing over it (issues #1947 / #3595), a NO_CHANGE redeploy re-captures a certifiable masked position and keeps a rotated one masked (issue #3595), clean destroy"
