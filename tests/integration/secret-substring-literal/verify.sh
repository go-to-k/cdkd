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

# The seeded state holds the secret's username token and the bucket is versioned, so teardown must
# sweep object versions.
. ../s3-versions.sh

STACK="CdkdSecretSubstringLiteral"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LITERAL="engine aurora-postgresql"
SECRET_ID=""
PARAM_NAME=""
SPLIT_PARAM_NAME=""
PIECE_PARAM_NAME=""
POINTED_PARAM_NAME=""
POINTED_NAMED_PARAM_NAME=""
POINTED_SECRET="cdkd-secret-substring-literal-pointed"
RULE_NAME=""
MACHINE_ARN=""
FUNCTION_NAME=""
FUNCTION_ROLE_NAME=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  destroy_rc=0
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${SECRET_ID}" ]; then
    aws secretsmanager delete-secret --secret-id "${SECRET_ID}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${FUNCTION_NAME}" ]; then
    aws lambda delete-function --function-name "${FUNCTION_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${FUNCTION_ROLE_NAME}" ]; then
    aws iam delete-role --role-name "${FUNCTION_ROLE_NAME}" >/dev/null 2>&1 || true
  fi
  aws secretsmanager delete-secret --secret-id "${POINTED_SECRET}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  for name in "${PARAM_NAME}" "${SPLIT_PARAM_NAME}" "${PIECE_PARAM_NAME}" "${POINTED_PARAM_NAME}" "${POINTED_NAMED_PARAM_NAME}"; do
    if [ -n "${name}" ]; then
      aws ssm delete-parameter --name "${name}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent || true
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi
if ! command -v jq >/dev/null 2>&1; then
  echo "FAIL: jq is required (state assertions parse JSON)" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

assert_eq() { # usage: assert_eq "<what>" <expected> <actual>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 — expected '$2', got '$3'" >&2
    exit 1
  fi
}
assert_nonempty() { # usage: assert_nonempty "<what>" <value>
  if [ -z "$2" ]; then
    echo "FAIL: $1 is empty — the assertion built on it would be vacuous" >&2
    exit 1
  fi
}

state_json() { # the whole state.json; a failed read returns non-zero
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - || return 1
}
param_field() { # usage: param_field <jq path under the Param record>
  local state
  state="$(state_json)" || return 1
  printf '%s' "${state}" | jq -r ".resources.Param${1} // \"\""
}
seed_mangled() {
  local state token seeded
  state="$(state_json)" || return 1
  token="$(printf '%s' "${state}" | jq -r '.resources.Param.properties.Value // ""')" || return 1
  case "${token}" in
    '{{resolve:secretsmanager:'*) : ;;
    *) echo "FAIL: seed: Param.properties.Value is not a secretsmanager reference (got '${token}')" >&2; return 1 ;;
  esac
  seeded="$(printf '%s' "${state}" | jq --arg m "engine aurora-${token}ql" '
    .resources.Param.properties.Description = $m
    | if .resources.Param.observedProperties.Description != null
      then .resources.Param.observedProperties.Description = $m else . end')" || return 1
  printf '%s\n' "${seeded}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || return 1
  case "$(param_field .properties.Description)" in
    "engine aurora-{{resolve:secretsmanager:"*"}}ql") : ;;
    *) echo "FAIL: seeding the mangled Description did not stick" >&2; return 1 ;;
  esac
}
seed_observed_mangled() { # the pre-#7353 spelling in observedProperties only
  local state token seeded
  state="$(state_json)" || return 1
  token="$(printf '%s' "${state}" | jq -r '.resources.Param.properties.Value // ""')" || return 1
  case "${token}" in
    '{{resolve:secretsmanager:'*) : ;;
    *) echo "FAIL: seed: Param.properties.Value is not a secretsmanager reference (got '${token}')" >&2; return 1 ;;
  esac
  seeded="$(printf '%s' "${state}" | jq --arg m "engine aurora-${token}ql" '
    .resources.Param.observedProperties.Description = $m')" || return 1
  printf '%s\n' "${seeded}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || return 1
  case "$(param_field .observedProperties.Description)" in
    "engine aurora-{{resolve:secretsmanager:"*"}}ql") : ;;
    *) echo "FAIL: seeding the mangled observed Description did not stick" >&2; return 1 ;;
  esac
}
assert_descriptions_literal() { # usage: assert_descriptions_literal "<phase>"
  assert_eq "$1 Param properties.Description" "${LITERAL}" "$(param_field .properties.Description)"
  local obs
  obs="$(param_field .observedProperties.Description)" || return 1
  if [ -n "${obs}" ]; then
    assert_eq "$1 Param observedProperties.Description" "${LITERAL}" "${obs}"
  fi
}
# Read only cdkd's verdict line: aws-cdk-lib `WARNING` lines also land in the output.
diff_out() {
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 \
    | sed $'s/\x1b\\[[0-9;]*m//g'
}
assert_diff_clean() { # usage: assert_diff_clean "<phase>"
  local out
  out="$(diff_out)" || { echo "FAIL: $1 cdkd diff exited non-zero" >&2; exit 1; }
  if ! grep -q "No changes detected for stack ${STACK}" <<<"${out}"; then
    printf '%s\n' "${out}" >&2
    echo "FAIL: $1 cdkd diff did not report 'No changes detected' (issue #6303: the plain literal is stored as a secret reference)" >&2
    exit 1
  fi
}
assert_diff_reports_param() { # usage: assert_diff_reports_param "<phase>"
  local out
  out="$(diff_out)" || { echo "FAIL: $1 cdkd diff exited non-zero" >&2; exit 1; }
  if grep -q "No changes detected for stack ${STACK}" <<<"${out}"; then
    printf '%s\n' "${out}" >&2
    echo "FAIL: $1 cdkd diff reports no change although the mangled record was seeded — the seed did not take" >&2
    exit 1
  fi
  if ! grep -q "Param" <<<"${out}"; then
    printf '%s\n' "${out}" >&2
    echo "FAIL: $1 cdkd diff reports a change but never names Param — its wording drifted" >&2
    exit 1
  fi
}
assert_password_absent() { # usage: assert_password_absent "<phase>"
  local password state
  password="$(aws secretsmanager get-secret-value --secret-id "${SECRET_ID}" --region "${REGION}" --query SecretString --output text | jq -r '.password')" || return 1
  assert_nonempty "$1 generated password" "${password}"
  state="$(state_json)" || { echo "FAIL: $1 could not read state.json" >&2; exit 1; }
  if grep -qF -- "${password}" <<<"${state}"; then
    echo "FAIL: $1 state.json holds the generated password (a Fn::Split piece of the secret, issue #7844)" >&2
    exit 1
  fi
}
assert_pieces_masked() { # usage: assert_pieces_masked "<phase>"
  local id state obs
  state="$(state_json)" || { echo "FAIL: $1 could not read state.json" >&2; exit 1; }
  for id in SplitParam PieceParam PointedParam; do
    assert_eq "$1 ${id} properties.Value" "***" "$(jq -r ".resources.${id}.properties.Value // \"\"" <<<"${state}")"
    obs="$(jq -r ".resources.${id}.observedProperties.Value // \"\"" <<<"${state}")"
    if [ -n "${obs}" ]; then
      assert_eq "$1 ${id} observedProperties.Value" "***" "${obs}"
    fi
  done
}
assert_targets_partly_masked() { # usage: assert_targets_partly_masked "<phase>"
  local state
  state="$(state_json)" || { echo "FAIL: $1 could not read state.json" >&2; exit 1; }
  assert_eq "$1 PieceRule observed targets" "one:***:5 two:***:5" \
    "$(jq -r '[.resources.PieceRule.observedProperties.Targets[] | "\(.Id):\(.Input):\(.RetryPolicy.MaximumRetryAttempts)"] | sort | join(" ")' <<<"${state}")"
}
live_retries() {
  aws events list-targets-by-rule --rule "${RULE_NAME}" --region "${REGION}" \
    --query "join(' ', sort(Targets[].join(':', [Id, to_string(RetryPolicy.MaximumRetryAttempts)])))" --output text
}
set_retries_of_two() { # usage: set_retries_of_two <n>; the target's input holds the secret, so print nothing
  local targets
  targets="$(aws events list-targets-by-rule --rule "${RULE_NAME}" --region "${REGION}" --output json)" || return 1
  targets="$(jq -c --argjson n "$1" '[.Targets[] | select(.Id == "two") | .RetryPolicy.MaximumRetryAttempts = $n]' <<<"${targets}")" || return 1
  aws events put-targets --rule "${RULE_NAME}" --region "${REGION}" --targets "${targets}" >/dev/null
}
secret_key() { # usage: secret_key <secret id> <key>; callers never print it
  aws secretsmanager get-secret-value --secret-id "$1" --region "${REGION}" --query SecretString --output text | jq -r --arg k "$2" '.[$k] // ""'
}
assert_pointed_live() { # usage: assert_pointed_live "<phase>" <key>; never prints a value
  local pointed beside named live live_named
  pointed="$(secret_key "${POINTED_SECRET}" "$2")" || return 1
  beside="$(secret_key "${POINTED_SECRET}" beside)" || return 1
  named="$(secret_key "${SECRET_ID}" password)" || return 1
  live="$(ssm_live "${POINTED_PARAM_NAME}" Value)" || return 1
  live_named="$(ssm_live "${POINTED_NAMED_PARAM_NAME}" Value)" || return 1
  if [ -z "${pointed}" ] || [ -z "${beside}" ] || [ -z "${named}" ]; then
    echo "FAIL: $1 a secret key is empty — the comparison would be vacuous" >&2
    exit 1
  fi
  if [ "${live}" != "${pointed}/${beside}" ]; then
    echo "FAIL: $1 the live PointedParam does not hold the secret its parameter points at (key $2)" >&2
    exit 1
  fi
  if [ "${live_named}" != "${pointed}/${named}" ]; then
    echo "FAIL: $1 the live PointedNamedParam does not hold the secret its parameter points at (key $2)" >&2
    exit 1
  fi
}
assert_pointed_named_record() { # usage: assert_pointed_named_record "<phase>" <key>
  local value
  value="$(state_json | jq -r '.resources.PointedNamedParam.properties.Value // ""')" || return 1
  case "${value}" in
    "{{resolve:secretsmanager:${POINTED_SECRET}:SecretString:$2}}/{{resolve:secretsmanager:"*":SecretString:password::}}") : ;;
    *) echo "FAIL: $1 PointedNamedParam is not recorded as its two references" >&2; exit 1 ;;
  esac
}
deploy_quiet() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
ssm_live() { # usage: ssm_live <name> <Value|Version>; the value is never printed by a caller
  aws ssm get-parameter --name "$1" --region "${REGION}" --query "Parameter.$2" --output text
}
param_live_description() {
  aws ssm describe-parameters --parameter-filters "Key=Name,Values=${PARAM_NAME}" \
    --region "${REGION}" --query 'Parameters[0].Description' --output text
}
param_live_version() {
  aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" --query 'Parameter.Version' --output text
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

# The L2 secret's logical id carries a CDK hash suffix, so select it by resource type.
SECRET_ID="$(printf '%s' "$(state_json)" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::SecretsManager::Secret" and (.key | startswith("DbSecret"))) | .value.physicalId] | if length == 1 then .[0] else "" end')"
PARAM_NAME="$(printf '%s' "$(state_json)" | jq -r '.resources.Param.physicalId // ""')"
assert_nonempty "Phase 1 DbSecret physicalId" "${SECRET_ID}"
assert_nonempty "Phase 1 Param physicalId" "${PARAM_NAME}"

assert_descriptions_literal "Phase 1 (issue #6303)"
case "$(param_field .properties.Value)" in
  '{{resolve:secretsmanager:'*) : ;;
  *) echo "FAIL: Phase 1 Param properties.Value is not a {{resolve:secretsmanager:...}} reference — the positive control (a real reference stays a reference) is vacuous" >&2; exit 1 ;;
esac
PASSWORD="$(aws secretsmanager get-secret-value --secret-id "${SECRET_ID}" --region "${REGION}" \
  --query SecretString --output text | jq -r '.password')"
assert_nonempty "Phase 1 generated password" "${PASSWORD}"
STATE_ALL="$(state_json)"
if grep -qF -- "${PASSWORD}" <<<"${STATE_ALL}"; then
  echo "FAIL: Phase 1 state.json contains the generated password in plaintext" >&2
  exit 1
fi
PASSWORD=""
STATE_ALL=""
assert_eq "Phase 1 live SSM Description" "${LITERAL}" "$(param_live_description)"
VERSION_1="$(param_live_version)"
assert_nonempty "Phase 1 live SSM parameter Version" "${VERSION_1}"
echo "    Description stored as the literal; Value still a secret reference; password not in state"

SPLIT_PARAM_NAME="$(jq -r '.resources.SplitParam.physicalId // ""' <<<"$(state_json)")"
PIECE_PARAM_NAME="$(jq -r '.resources.PieceParam.physicalId // ""' <<<"$(state_json)")"
assert_nonempty "Phase 1 SplitParam physicalId" "${SPLIT_PARAM_NAME}"
assert_nonempty "Phase 1 PieceParam physicalId" "${PIECE_PARAM_NAME}"
POINTED_PARAM_NAME="$(jq -r '.resources.PointedParam.physicalId // ""' <<<"$(state_json)")"
assert_nonempty "Phase 1 PointedParam physicalId" "${POINTED_PARAM_NAME}"
POINTED_NAMED_PARAM_NAME="$(jq -r '.resources.PointedNamedParam.physicalId // ""' <<<"$(state_json)")"
assert_nonempty "Phase 1 PointedNamedParam physicalId" "${POINTED_NAMED_PARAM_NAME}"
assert_pointed_named_record "Phase 1" first
assert_pieces_masked "Phase 1 (issue #7844)"
RULE_NAME="$(jq -r '.resources.PieceRule.physicalId // ""' <<<"$(state_json)")"
RULE_NAME="${RULE_NAME##*/}"
MACHINE_ARN="$(jq -r '.resources.PieceMachine.physicalId // ""' <<<"$(state_json)")"
assert_nonempty "Phase 1 PieceRule physicalId" "${RULE_NAME}"
assert_nonempty "Phase 1 PieceMachine physicalId" "${MACHINE_ARN}"
assert_targets_partly_masked "Phase 1 (issue #9077)"
assert_password_absent "Phase 1 (issue #7844)"
SPLIT_LIVE_LEN="$(ssm_live "${SPLIT_PARAM_NAME}" Value | tr -d '\n' | wc -c | tr -d ' ')"
SECRET_LEN="$(aws secretsmanager get-secret-value --secret-id "${SECRET_ID}" --region "${REGION}" \
  --query SecretString --output text | tr -d '\n' | wc -c | tr -d ' ')"
assert_eq "Phase 1 SplitParam live value length (the real rejoined pieces)" "${SECRET_LEN}" "${SPLIT_LIVE_LEN}"
SPLIT_VERSION_1="$(ssm_live "${SPLIT_PARAM_NAME}" Version)"
PIECE_VERSION_1="$(ssm_live "${PIECE_PARAM_NAME}" Version)"
echo "    split pieces stored as the mask; AWS holds the real value; password not in state"

echo "==> Phase 2: cdkd diff reports no change"
assert_diff_clean "Phase 2"
echo "    diff clean"

echo "==> Phase 3: seed the pre-fix spelling, then repair it with cdkd scrub"
seed_mangled
assert_diff_reports_param "Phase 3 (after seeding)"
node "${LOCAL_DIST}" scrub "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
assert_descriptions_literal "Phase 3 (after scrub)"
assert_diff_clean "Phase 3 (after scrub)"
echo "    scrub rewrote the mangled record to the literal"

echo "==> Phase 4: seed the pre-fix spelling, then repair it with an unchanged-template deploy"
seed_mangled
PHASE4_OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | sed $'s/\x1b\\[[0-9;]*m//g')" || {
  printf '%s\n' "${PHASE4_OUT}" >&2
  echo "FAIL: Phase 4 deploy exited non-zero" >&2
  exit 1
}
printf '%s\n' "${PHASE4_OUT}"
assert_descriptions_literal "Phase 4 (after deploy)"
assert_diff_clean "Phase 4 (after deploy)"
# The plan lists Param as an update (secret unresolved) but the engine skips it, so check the SSM
# Version and summary count.
assert_eq "Phase 4 live SSM Version (an update was sent to AWS)" "${VERSION_1}" "$(param_live_version)"
assert_eq "Phase 4 live SSM Description" "${LITERAL}" "$(param_live_description)"
if ! grep -q "Deployment Summary:" <<<"${PHASE4_OUT}"; then
  echo "FAIL: Phase 4 deploy printed no 'Deployment Summary:' line — its wording drifted" >&2
  exit 1
fi
if ! grep -qE '^ +Updated: 0$' <<<"${PHASE4_OUT}"; then
  echo "FAIL: Phase 4 deploy summary counts an update for an unchanged template" >&2
  exit 1
fi
echo "    deploy rewrote the record without an AWS update (Version ${VERSION_1}, summary Updated 0)"
assert_eq "Phase 4 SplitParam live Version (an unchanged piece was re-sent)" "${SPLIT_VERSION_1}" "$(ssm_live "${SPLIT_PARAM_NAME}" Version)"
assert_eq "Phase 4 PieceParam live Version (an unchanged piece was re-sent)" "${PIECE_VERSION_1}" "$(ssm_live "${PIECE_PARAM_NAME}" Version)"
assert_pieces_masked "Phase 4"
assert_password_absent "Phase 4"
assert_diff_clean "Phase 4 (issue #7844, the masked pieces)"

echo "==> Phase 4b: cdkd drift shows the declared literal as written"
PARAM_VALUE="$(aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" --query 'Parameter.Value' --output text)"
assert_nonempty "Phase 4b live SSM value" "${PARAM_VALUE}"
aws ssm put-parameter --name "${PARAM_NAME}" --value "${PARAM_VALUE}" --description "edited out of band" \
  --overwrite --region "${REGION}" >/dev/null
assert_eq "Phase 4b live SSM Description (out of band)" "edited out of band" "$(param_live_description)"
DRIFT_RC=0
DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || DRIFT_RC=$?
assert_eq "Phase 4b drift exit code (drift detected)" "1" "${DRIFT_RC}"
DRIFT_STATE_SIDE="$(jq -r '[.[].drifted[].changes[] | select(.path == "Description")] | if length == 1 then .[0].stateValue else "MISSING-\(length)" end' <<<"${DRIFT_JSON}")"
assert_eq "Phase 4b drift report Description (state side)" "${LITERAL}" "${DRIFT_STATE_SIDE}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
assert_eq "Phase 4b live SSM Description (after --revert)" "${LITERAL}" "$(param_live_description)"
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || DRIFT_RC=$?
assert_eq "Phase 4b drift exit code after --revert (clean)" "0" "${DRIFT_RC}"
assert_pieces_masked "Phase 4b (after --revert)"
assert_password_absent "Phase 4b (after --revert)"
echo "    drift reported the literal, --revert restored it, drift is clean"
# PointedParam is recorded as ***, so it is named as not compared and --revert leaves it alone: in
# the record as written, and in one an older cdkd wrote (no list of masked positions).
assert_pointed_not_compared() { # usage: assert_pointed_not_compared "<phase>"
  local version json out rc=0
  version="$(ssm_live "${POINTED_PARAM_NAME}" Version)"
  assert_nonempty "$1 PointedParam live Version" "${version}"
  json="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || rc=$?
  assert_eq "$1 drift exit code" "0" "${rc}"
  assert_eq "$1 PointedParam cause" "derivedSecret" \
    "$(jq -r '[.[].notCompared[] | select(.logicalId == "PointedParam") | .cause] | join(" ")' <<<"${json}")"
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes 2>&1)" || {
    printf '%s\n' "${out}" >&2; echo "FAIL: $1 drift --revert exited non-zero" >&2; exit 1; }
  if grep -q "PointedParam.*: reverted" <<<"${out}"; then
    printf '%s\n' "${out}" >&2
    echo "FAIL: $1 drift --revert says it reverted PointedParam" >&2
    exit 1
  fi
  assert_eq "$1 PointedParam live Version (--revert sent nothing)" "${version}" "$(ssm_live "${POINTED_PARAM_NAME}" Version)"
}
assert_pointed_not_compared "Phase 4b (issue #9210)"
LISTED_STATE="$(state_json)"
assert_eq "Phase 4b PointedParam names its masked position" '[["Value"]]' \
  "$(jq -c '.resources.PointedParam.derivedSecretLeaves' <<<"${LISTED_STATE}")"
jq 'del(.resources.PointedParam.derivedSecretLeaves)' <<<"${LISTED_STATE}" \
  | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
assert_eq "Phase 4b the list is removed" "null" "$(state_json | jq -c '.resources.PointedParam.derivedSecretLeaves')"
assert_pointed_not_compared "Phase 4b (issue #9210, older record)"
printf '%s\n' "${LISTED_STATE}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
echo "    the masked parameter was named as not compared, and --revert sent nothing for it"

echo "==> Phase 4c: a re-spelled observed baseline is reported and refreshed as the literal"
seed_observed_mangled
aws ssm put-parameter --name "${PARAM_NAME}" --value "${PARAM_VALUE}" --description "edited out of band again" \
  --overwrite --region "${REGION}" >/dev/null
DRIFT_RC=0
DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || DRIFT_RC=$?
assert_eq "Phase 4c drift exit code (drift detected)" "1" "${DRIFT_RC}"
DRIFT_STATE_SIDE="$(jq -r '[.[].drifted[].changes[] | select(.path == "Description")] | if length == 1 then .[0].stateValue else "MISSING-\(length)" end' <<<"${DRIFT_JSON}")"
assert_eq "Phase 4c drift report Description (state side, not masked)" "${LITERAL}" "${DRIFT_STATE_SIDE}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
assert_eq "Phase 4c live SSM Description (after --revert)" "${LITERAL}" "$(param_live_description)"
seed_observed_mangled
node "${LOCAL_DIST}" state refresh-observed "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_eq "Phase 4c observed Description (after refresh-observed)" "${LITERAL}" "$(param_field .observedProperties.Description)"
assert_pieces_masked "Phase 4c (after refresh-observed)"
assert_password_absent "Phase 4c (after refresh-observed)"
echo "    the re-spelled observed copy was reported as the literal and refreshed to it"

echo "==> Phase 4d: an edit beside a secret piece in a list element is drift (issue #9077)"
DRIFT_RC=0
DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || DRIFT_RC=$?
assert_eq "Phase 4d drift exit code before the edit (the state machine is not incomplete)" "0" "${DRIFT_RC}"
set_retries_of_two 9
assert_eq "Phase 4d live retry limits after the edit" "one:5 two:9" "$(live_retries)"
DRIFT_RC=0
DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || DRIFT_RC=$?
assert_eq "Phase 4d drift exit code (drift detected)" "1" "${DRIFT_RC}"
assert_eq "Phase 4d drifted properties" "PieceRule.Targets" \
  "$(jq -r '[.[].drifted[] | .logicalId as $id | .changes[] | "\($id).\(.path)"] | join(" ")' <<<"${DRIFT_JSON}")"
PASSWORD="$(aws secretsmanager get-secret-value --secret-id "${SECRET_ID}" --region "${REGION}" \
  --query SecretString --output text | jq -r '.password')"
assert_nonempty "Phase 4d generated password" "${PASSWORD}"
if grep -qF -- "${PASSWORD}" <<<"${DRIFT_JSON}"; then
  echo "FAIL: Phase 4d the drift report holds the generated password" >&2
  exit 1
fi
PASSWORD=""
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes || DRIFT_RC=$?
assert_eq "Phase 4d --revert exit code (refused: no recorded value for the piece)" "2" "${DRIFT_RC}"
assert_eq "Phase 4d live retry limits after the refused --revert" "one:5 two:9" "$(live_retries)"
set_retries_of_two 5
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || DRIFT_RC=$?
assert_eq "Phase 4d drift exit code after the edit was undone" "0" "${DRIFT_RC}"
assert_targets_partly_masked "Phase 4d"
assert_password_absent "Phase 4d"
echo "    the edited retry limit was reported, the piece was not, and --revert sent no mask"

echo "==> Phase 4e: secret pieces beside a NoEcho parameter in one property"
export CDKD_TEST_PIECE_FUNCTION=true
deploy_plain() { # the deploy's output, colours stripped
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 \
    | sed $'s/\x1b\\[[0-9;]*m//g'
}
function_modified() {
  aws lambda get-function-configuration --function-name "${FUNCTION_NAME}" --region "${REGION}" \
    --query LastModified --output text
}
assert_function_masked() { # usage: assert_function_masked "<phase>"
  assert_eq "$1 PieceFunction recorded variables" "FIRST=*** LAST=*** PASSWORD=***" \
    "$(state_json | jq -r '[.resources.PieceFunction.properties.Environment.Variables | to_entries[] | "\(.key)=\(.value)"] | sort | join(" ")')"
}
deploy_plain >/dev/null || { echo "FAIL: Phase 4e deploy adding PieceFunction exited non-zero" >&2; exit 1; }
STATE_4E="$(state_json)"
FUNCTION_NAME="$(jq -r '.resources.PieceFunction.physicalId // ""' <<<"${STATE_4E}")"
FUNCTION_ROLE_NAME="$(jq -r '[.resources | to_entries[] | select(.key | startswith("FunctionRole")) | .value.physicalId] | if length == 1 then .[0] else "" end' <<<"${STATE_4E}")"
STATE_4E=""
assert_nonempty "Phase 4e PieceFunction physicalId" "${FUNCTION_NAME}"
assert_nonempty "Phase 4e FunctionRole physicalId" "${FUNCTION_ROLE_NAME}"
assert_function_masked "Phase 4e"
assert_password_absent "Phase 4e"
assert_diff_clean "Phase 4e (nothing changed)"
MODIFIED_1="$(function_modified)"
assert_nonempty "Phase 4e PieceFunction LastModified" "${MODIFIED_1}"
OUT_4E="$(deploy_plain)" || { printf '%s\n' "${OUT_4E}" >&2; echo "FAIL: Phase 4e unchanged deploy exited non-zero" >&2; exit 1; }
if ! grep -qE '^ +Updated: 0$' <<<"${OUT_4E}"; then
  printf '%s\n' "${OUT_4E}" >&2
  echo "FAIL: Phase 4e an unchanged deploy did not report 'Updated: 0'" >&2
  exit 1
fi
assert_eq "Phase 4e PieceFunction LastModified (an unchanged deploy sent an update)" "${MODIFIED_1}" "$(function_modified)"

export CDKD_TEST_PIECE_CHANGED=true
OUT_4E="$(diff_out)" || { echo "FAIL: Phase 4e cdkd diff of a changed piece exited non-zero" >&2; exit 1; }
if ! grep -qF 'PieceFunction' <<<"${OUT_4E}" || grep -qF "No changes detected for stack ${STACK}" <<<"${OUT_4E}"; then
  printf '%s\n' "${OUT_4E}" >&2
  echo "FAIL: Phase 4e cdkd diff does not report the changed piece of PieceFunction" >&2
  exit 1
fi
PASSWORD="$(aws secretsmanager get-secret-value --secret-id "${SECRET_ID}" --region "${REGION}" \
  --query SecretString --output text | jq -r '.password')"
assert_nonempty "Phase 4e generated password" "${PASSWORD}"
if grep -qF -e "${PASSWORD}" -e 'cdkd-integ-hidden-value' <<<"${OUT_4E}"; then
  echo "FAIL: Phase 4e cdkd diff prints a secret value" >&2
  exit 1
fi
PASSWORD=""
deploy_plain >/dev/null || { echo "FAIL: Phase 4e deploy of a changed piece exited non-zero" >&2; exit 1; }
if [ "$(function_modified)" = "${MODIFIED_1}" ]; then
  echo "FAIL: Phase 4e the changed piece never reached the function" >&2
  exit 1
fi
# The verdict only: the values are secret.
LIVE_4E="$(aws lambda get-function-configuration --function-name "${FUNCTION_NAME}" --region "${REGION}" \
  --query Environment.Variables --output json \
  | jq -r '(.FIRST | length > 0) and .FIRST == .LAST and .PASSWORD == "cdkd-integ-hidden-value" and ([.[] | contains("***")] | any | not)')"
assert_eq "Phase 4e live variables of PieceFunction hold the resolved values after the change" "true" "${LIVE_4E}"
assert_function_masked "Phase 4e (after the change)"
assert_password_absent "Phase 4e (after the change)"
assert_diff_clean "Phase 4e (after the change)"
echo "    unchanged pieces are no change and nothing is sent; a changed piece is reported and sent"

echo "==> Phase 4f: a parameter pointed at another secret, beside a second one, is sent (issue #9182)"
assert_pointed_live "Phase 4f (before)" first
POINTED_VERSION="$(ssm_live "${POINTED_PARAM_NAME}" Version)"
export POINTED_KEY=second
POINTED_DIFF="$(diff_out)" || { echo "FAIL: Phase 4f cdkd diff exited non-zero" >&2; exit 1; }
if ! grep -q "PointedParam" <<<"${POINTED_DIFF}"; then
  printf '%s\n' "${POINTED_DIFF}" >&2
  echo "FAIL: Phase 4f cdkd diff does not show PointedParam" >&2
  exit 1
fi
if ! grep -q "PointedNamedParam" <<<"${POINTED_DIFF}"; then
  printf '%s\n' "${POINTED_DIFF}" >&2
  echo "FAIL: Phase 4f cdkd diff does not show PointedNamedParam" >&2
  exit 1
fi
deploy_quiet
assert_pointed_live "Phase 4f (after)" second
assert_eq "Phase 4f PointedParam live Version (sent once)" "$((POINTED_VERSION + 1))" "$(ssm_live "${POINTED_PARAM_NAME}" Version)"
assert_pieces_masked "Phase 4f"
assert_pointed_named_record "Phase 4f" second
assert_password_absent "Phase 4f"
assert_diff_clean "Phase 4f"
deploy_quiet
assert_eq "Phase 4f PointedParam live Version (unchanged deploy)" "$((POINTED_VERSION + 1))" "$(ssm_live "${POINTED_PARAM_NAME}" Version)"

# A record an older cdkd wrote: warned of and recorded, never sent; the next retarget is sent.
pointed_entries() {
  state_json | jq '.resources.PointedParam.maskedPropertySpelledFingerprints // {} | length'
}
assert_eq "Phase 4f the entry was there to remove" "1" "$(pointed_entries)"
POINTED_STATE="$(state_json | jq 'del(.resources.PointedParam.maskedPropertySpelledFingerprints)')"
printf '%s\n' "${POINTED_STATE}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
assert_eq "Phase 4f the entry is removed" "0" "$(pointed_entries)"
assert_diff_clean "Phase 4f (older record)"
POINTED_OUT="$(deploy_quiet 2>&1)" || { printf '%s\n' "${POINTED_OUT}" >&2; echo "FAIL: Phase 4f deploy over the older record exited non-zero" >&2; exit 1; }
if ! grep -q "PointedParam: Value .*cannot be proven unchanged" <<<"${POINTED_OUT}"; then
  printf '%s\n' "${POINTED_OUT}" >&2
  echo "FAIL: Phase 4f the deploy over the older record did not warn about PointedParam" >&2
  exit 1
fi
assert_eq "Phase 4f PointedParam live Version (older record, not sent)" "$((POINTED_VERSION + 1))" "$(ssm_live "${POINTED_PARAM_NAME}" Version)"
assert_eq "Phase 4f the entry is recorded again" "1" "$(pointed_entries)"
export POINTED_KEY=first
deploy_quiet
assert_eq "Phase 4f PointedParam live Version (retarget after the entry)" "$((POINTED_VERSION + 2))" "$(ssm_live "${POINTED_PARAM_NAME}" Version)"
assert_pointed_live "Phase 4f (retarget after the entry)" first
assert_diff_clean "Phase 4f (retarget after the entry)"
echo "    the retargeted parameter was sent once; an older record was warned of, not sent, and recorded"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# A force delete is asynchronous: poll up to 60 s, stopping at the first "gone".
await_secret_gone() {
  for _ in $(seq 1 12); do
    if gone_probe aws secretsmanager describe-secret --secret-id "$1" --region "${REGION}"; then
      return 0
    fi
    sleep 5
  done
  assert_gone "$2" aws secretsmanager describe-secret --secret-id "$1" --region "${REGION}"
}

# A destroyed secret may only be scheduled for deletion (DeletedDate set), so force-delete it.
if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_ID}" --region "${REGION}"; then
  DELETED_DATE="GONE"
elif ! DELETED_DATE="$(aws secretsmanager describe-secret --secret-id "${SECRET_ID}" --region "${REGION}" \
    --query 'DeletedDate' --output text 2>&1)"; then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${DELETED_DATE}" \
    && DELETED_DATE="GONE" \
    || { echo "FAIL: describe-secret requery undetermined: ${DELETED_DATE}" >&2; exit 1; }
fi
if [ "${DELETED_DATE}" = "None" ]; then
  echo "FAIL: secret ${SECRET_ID} still live (not deleted/scheduled) after destroy" >&2
  exit 1
fi
echo "    secret deleted (state: ${DELETED_DATE})"
if [ "${DELETED_DATE}" != "GONE" ]; then
  aws secretsmanager delete-secret --secret-id "${SECRET_ID}" --force-delete-without-recovery --region "${REGION}" >/dev/null
  await_secret_gone "${SECRET_ID}" "secret ${SECRET_ID} still exists after force delete"
fi
aws secretsmanager delete-secret --secret-id "${POINTED_SECRET}" --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
await_secret_gone "${POINTED_SECRET}" "secret ${POINTED_SECRET} still exists after destroy"
assert_gone "SSM parameter ${POINTED_NAMED_PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${POINTED_NAMED_PARAM_NAME}" --region "${REGION}"
assert_gone "SSM parameter ${POINTED_PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${POINTED_PARAM_NAME}" --region "${REGION}"
assert_gone "SSM parameter ${PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
assert_gone "SSM parameter ${SPLIT_PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${SPLIT_PARAM_NAME}" --region "${REGION}"
assert_gone "SSM parameter ${PIECE_PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${PIECE_PARAM_NAME}" --region "${REGION}"
assert_gone "rule ${RULE_NAME} still exists after destroy" aws events describe-rule --name "${RULE_NAME}" --region "${REGION}"
assert_gone "function ${FUNCTION_NAME} still exists after destroy" aws lambda get-function --function-name "${FUNCTION_NAME}" --region "${REGION}"
assert_gone "role ${FUNCTION_ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${FUNCTION_ROLE_NAME}"
MACHINE_STATUS=DELETING
for _ in $(seq 1 24); do
  if gone_probe aws stepfunctions describe-state-machine --state-machine-arn "${MACHINE_ARN}" --query status --output text --region "${REGION}"; then
    MACHINE_STATUS=GONE
    break
  fi
  sleep 5
done
assert_eq "state machine after destroy" "GONE" "${MACHINE_STATUS}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "secret-substring-literal state teardown"
echo "    state bucket versions swept"

echo "[verify] PASS — a plain literal containing a secret's username stays a literal in state; scrub and an unchanged deploy repair the legacy spelling without an AWS update (issue #6303)"
