#!/usr/bin/env bash

set -euo pipefail

# The `aws` first-arg guard stops a forgotten assert_gone description passing as "not found"
# (command not found).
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

STACK="CdkdIamRolePrefixedNameUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ROLE_NAME="${STACK}-role"
OOB_PROFILE="${STACK}-oob-6750"
HELD_ROLE="${STACK}-held-role"
HELD_GROUP="${STACK}-held-group"
OOB_PROFILE_5C="${STACK}-oob-6770"
OOB_USER_5C="${STACK}-oob-6770-user"
unset CDKD_TEST_DROP_HELD
unset CDKD_TEST_6808
RE_ROLE="${STACK}-re-role"
RE_GROUP="${STACK}-re-group"
RE_PROFILE="${STACK}-re-profile"
RE_MEMBER="${STACK}-re-member"
OOB_PROFILE_5D="${STACK}-oob-6808"
OOB_USER_5D="${STACK}-oob-6808-user"
unset CDKD_TEST_7315_V2
STACK_7315="CdkdIamRoleRenameReaders7315Example"
STATE_KEY_7315="cdkd/${STACK_7315}/${REGION}/state.json"
ROLE_7315="cdkd-integ-7315-role"
ROLE_7315_PFX="${STACK_7315}-${ROLE_7315}"
MP_7315="cdkd-integ-7315-mp"
FN_NAME="${STACK}-path-fn"
# cdkd's generated name: `<stack>-<logicalId>` cut to 51 chars, then `-` and a 12-hex suffix.
PATH_ROLE_PREFIX="${STACK}-PathRole"
PATH_MANAGED_NAME="${STACK}-path-managed"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Suffix: sha256(stackInstanceId\0logicalId[\0generation])[:12], generation omitted at 0. Never
# print the id.
state_name_suffix() { # usage: state_name_suffix <logicalId> <generation>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
const { createHash } = require("node:crypto");
let raw = "";
process.stdin.on("data", (c) => (raw += c)).on("end", () => {
  const [logicalId, generation] = process.argv.slice(1);
  const id = JSON.parse(raw).stackInstanceId;
  if (typeof id !== "string" || id === "" || !/^(0|[1-9][0-9]*)$/.test(generation ?? "")) {
    process.stderr.write("state.json carries no stackInstanceId, or the generation is not a number\n");
    process.exit(1);
  }
  const hash = createHash("sha256").update(id).update("\0").update(logicalId);
  if (generation !== "0") hash.update("\0").update(generation);
  process.stdout.write(hash.digest("hex").slice(0, 12));
});' "$1" "$2"
}

path_role_record() { # usage: path_role_record <field>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -r --arg k "${PATH_ROLE_LID}" --arg f "$1" '.resources[$k][$f] // "none"'
}

delete_role() {
  for p in $(aws iam list-role-policies --role-name "${ROLE_NAME}" \
    --query 'PolicyNames[]' --output text 2>/dev/null); do
    aws iam delete-role-policy --role-name "${ROLE_NAME}" --policy-name "${p}" >/dev/null 2>&1 || true
  done
  aws iam delete-role --role-name "${ROLE_NAME}" >/dev/null 2>&1 || true
}

delete_path_roles() {
  case "${PATH_ROLE_PREFIX}" in
    "${STACK}-PathRole") ;;
    *) echo "WARN: teardown sweep refused (unexpected prefix '${PATH_ROLE_PREFIX}')" >&2; return 0 ;;
  esac
  for r in $(aws iam list-roles \
    --query "Roles[?starts_with(RoleName, '${PATH_ROLE_PREFIX}')].RoleName" --output text 2>/dev/null); do
    [ "${r}" = "None" ] && continue
    for p in $(aws iam list-role-policies --role-name "${r}" --query 'PolicyNames[]' --output text 2>/dev/null); do
      aws iam delete-role-policy --role-name "${r}" --policy-name "${p}" >/dev/null 2>&1 || true
    done
    for a in $(aws iam list-attached-role-policies --role-name "${r}" \
      --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
      aws iam detach-role-policy --role-name "${r}" --policy-arn "${a}" >/dev/null 2>&1 || true
    done
    aws iam delete-role --role-name "${r}" >/dev/null 2>&1 \
      || echo "WARN: could not delete leftover role ${r}; delete it by hand" >&2
  done
}

delete_path_managed_policy() {
  case "${PATH_MANAGED_NAME}" in
    "${STACK}-path-managed") ;;
    *) echo "WARN: teardown sweep refused (unexpected policy name '${PATH_MANAGED_NAME}')" >&2; return 0 ;;
  esac
  local arn
  arn="$(aws iam list-policies --scope Local \
    --query "Policies[?PolicyName=='${PATH_MANAGED_NAME}'].Arn | [0]" --output text 2>/dev/null)" || return 0
  [ -n "${arn}" ] && [ "${arn}" != "None" ] || return 0
  for r in $(aws iam list-entities-for-policy --policy-arn "${arn}" \
    --query 'PolicyRoles[].RoleName' --output text 2>/dev/null); do
    aws iam detach-role-policy --role-name "${r}" --policy-arn "${arn}" >/dev/null 2>&1 || true
  done
  for v in $(aws iam list-policy-versions --policy-arn "${arn}" \
    --query 'Versions[?!IsDefaultVersion].VersionId' --output text 2>/dev/null); do
    aws iam delete-policy-version --policy-arn "${arn}" --version-id "${v}" >/dev/null 2>&1 || true
  done
  aws iam delete-policy --policy-arn "${arn}" >/dev/null 2>&1 \
    || echo "WARN: could not delete leftover policy ${PATH_MANAGED_NAME}; delete it by hand" >&2
}

cleanup_7315() {
  (
    set +eu
    if [ -x "${LOCAL_DIST}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK_7315}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes >/dev/null 2>&1
    fi
    account="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"
    for mp in "${MP_7315}" "${STACK_7315}-${MP_7315}"; do
      [ -n "${account}" ] || break
      arn="arn:aws:iam::${account}:policy/${mp}"
      for r in "${ROLE_7315}" "${ROLE_7315_PFX}"; do
        aws iam detach-role-policy --role-name "${r}" --policy-arn "${arn}" >/dev/null 2>&1
      done
      aws iam delete-policy --policy-arn "${arn}" >/dev/null 2>&1
    done
    for r in "${ROLE_7315}" "${ROLE_7315_PFX}"; do
      aws iam delete-role --role-name "${r}" >/dev/null 2>&1
    done
    if [ -n "${STATE_BUCKET:-}" ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY_7315}" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK_7315}/${REGION}/lock.json" >/dev/null 2>&1
    fi
    true
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Remove out-of-band holders first: they make the role and group deletes refuse.
  aws iam remove-role-from-instance-profile --instance-profile-name "${OOB_PROFILE}" \
    --role-name "${ROLE_NAME}" >/dev/null 2>&1
  aws iam delete-instance-profile --instance-profile-name "${OOB_PROFILE}" >/dev/null 2>&1
  aws iam remove-role-from-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" \
    --role-name "${HELD_ROLE}" >/dev/null 2>&1
  aws iam delete-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" >/dev/null 2>&1
  aws iam remove-user-from-group --group-name "${HELD_GROUP}" \
    --user-name "${OOB_USER_5C}" >/dev/null 2>&1
  aws iam delete-user --user-name "${OOB_USER_5C}" >/dev/null 2>&1
  aws iam remove-role-from-instance-profile --instance-profile-name "${OOB_PROFILE_5D}" \
    --role-name "${RE_ROLE}" >/dev/null 2>&1
  aws iam delete-instance-profile --instance-profile-name "${OOB_PROFILE_5D}" >/dev/null 2>&1
  aws iam remove-user-from-group --group-name "${RE_GROUP}" \
    --user-name "${OOB_USER_5D}" >/dev/null 2>&1
  aws iam delete-user --user-name "${OOB_USER_5D}" >/dev/null 2>&1
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  delete_role
  aws iam delete-role --role-name "${HELD_ROLE}" >/dev/null 2>&1
  aws iam delete-group --group-name "${HELD_GROUP}" >/dev/null 2>&1
  aws iam remove-role-from-instance-profile --instance-profile-name "${RE_PROFILE}" \
    --role-name "${RE_ROLE}" >/dev/null 2>&1
  aws iam delete-instance-profile --instance-profile-name "${RE_PROFILE}" >/dev/null 2>&1
  aws iam remove-user-from-group --group-name "${RE_GROUP}" --user-name "${RE_MEMBER}" >/dev/null 2>&1
  aws iam delete-user --user-name "${RE_MEMBER}" >/dev/null 2>&1
  aws iam delete-role --role-name "${RE_ROLE}" >/dev/null 2>&1
  aws iam delete-group --group-name "${RE_GROUP}" >/dev/null 2>&1
  aws lambda delete-function --function-name "${FN_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  delete_path_managed_policy
  cleanup_7315
  delete_path_roles
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy baseline role (name starts with stack name)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_ROLE_PATH node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"

ROLE_ID_P1="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.RoleId' --output text)"
echo "    role created, RoleId=${ROLE_ID_P1}"
DESC_P1="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.Description' --output text)"
MAX_P1="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.MaxSessionDuration' --output text)"
if [ "${DESC_P1}" != "cdkd f1160 removal-reset probe" ] || [ "${MAX_P1}" != "7200" ]; then
  echo "FAIL: expected Description='cdkd f1160 removal-reset probe' / MaxSessionDuration=7200 after Phase 1, got '${DESC_P1}' / '${MAX_P1}'" >&2
  exit 1
fi
echo "    description + maxSessionDuration set (7200)"
SIGNIN_P1="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.MaxSigninSessionDuration' --output text)"
if [ "${SIGNIN_P1}" != "10800" ]; then
  echo "FAIL: expected MaxSigninSessionDuration=10800 after Phase 1, got '${SIGNIN_P1}'" >&2
  exit 1
fi
echo "    maxSigninSessionDuration set (10800)"
STMTS_P1="$(aws iam get-role-policy --role-name "${ROLE_NAME}" --policy-name own \
  --query 'length(PolicyDocument.Statement)' --output text)"
if [ "${STMTS_P1}" != "1" ]; then
  echo "FAIL: expected 1 inline-policy statement after Phase 1, got ${STMTS_P1}" >&2
  exit 1
fi

FN_ROLE_P1="$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" \
  --query 'Role' --output text)" || exit 1
PATH_ROLE_NAME="${FN_ROLE_P1##*/}"
case "${PATH_ROLE_NAME}" in
  "${PATH_ROLE_PREFIX}"*) ;;
  *) echo "FAIL: ${FN_NAME} runs as '${FN_ROLE_P1}', expected a role named ${PATH_ROLE_PREFIX}*" >&2; exit 1 ;;
esac
ROLE_P1="$(aws iam get-role --role-name "${PATH_ROLE_NAME}" \
  --query '[Role.Path, Role.Arn, Role.RoleId]' --output text)" || exit 1
read -r PATH_P1 PATH_ROLE_ARN_P1 PATH_ROLE_ID_P1 <<<"${ROLE_P1}"
if [ "${PATH_P1}" != "/" ] || [ "${PATH_ROLE_ARN_P1}" != "${FN_ROLE_P1}" ]; then
  echo "FAIL: expected ${PATH_ROLE_NAME} on path / with the function's ARN, got '${PATH_P1}' / '${PATH_ROLE_ARN_P1}' (function: ${FN_ROLE_P1})" >&2
  exit 1
fi
PATH_ROLE_LID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg n "${PATH_ROLE_NAME}" \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role" and .value.physicalId == $n) | .key]
   | if length == 1 then .[0] else error("expected exactly one AWS::IAM::Role record named \($n), found \(length)") end')" || exit 1
PATH_ROLE_SUFFIX_G0="$(state_name_suffix "${PATH_ROLE_LID}" 0)" || exit 1
if [ "${PATH_ROLE_NAME##*-}" != "${PATH_ROLE_SUFFIX_G0}" ] || [ "$(path_role_record nameGeneration)" != "none" ]; then
  echo "FAIL: ${PATH_ROLE_NAME} is not ${PATH_ROLE_LID}'s generation-0 name (suffix derived from state.json's stackInstanceId: ${PATH_ROLE_SUFFIX_G0}; recorded nameGeneration: $(path_role_record nameGeneration))" >&2
  exit 1
fi
assert_path_role_attachments() { # usage: assert_path_role_attachments <phase>
  local inline managed
  inline="$(aws iam list-role-policies --role-name "${PATH_ROLE_NAME}" \
    --query "PolicyNames[?starts_with(@, 'PathRoleDefaultPolicy')] | length(@)" --output text)" || return 1
  managed="$(aws iam list-attached-role-policies --role-name "${PATH_ROLE_NAME}" \
    --query "AttachedPolicies[?PolicyName=='${PATH_MANAGED_NAME}'] | length(@)" --output text)" || return 1
  if [ "${inline}" != "1" ] || [ "${managed}" != "1" ]; then
    echo "FAIL ($1): ${PATH_ROLE_NAME} has ${inline} PathRoleDefaultPolicy* inline / ${managed} ${PATH_MANAGED_NAME} attached, expected 1 / 1" >&2
    exit 1
  fi
}
assert_path_role_attachments "Phase 1"
echo "    ${FN_NAME} runs as ${PATH_ROLE_NAME} on path /, with its DefaultPolicy and ${PATH_MANAGED_NAME}"

# No -y on purpose: this in-place update is a regression guard and must deploy without it.
echo "==> Phase 2: re-deploy adding an inline-policy statement (in-place, NO -y)"
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_ROLE_PATH CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"

ROLE_ID_P2="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.RoleId' --output text)"
if [ "${ROLE_ID_P1}" != "${ROLE_ID_P2}" ]; then
  echo "FAIL: role was REPLACED (RoleId ${ROLE_ID_P1} -> ${ROLE_ID_P2})" >&2
  exit 1
fi
echo "    role identity preserved (RoleId unchanged) — no replacement"

STMTS_P2="$(aws iam get-role-policy --role-name "${ROLE_NAME}" --policy-name own \
  --query 'length(PolicyDocument.Statement)' --output text)"
if [ "${STMTS_P2}" != "2" ]; then
  echo "FAIL: expected 2 inline-policy statements after the in-place UPDATE, got ${STMTS_P2}" >&2
  exit 1
fi
echo "    in-place UPDATE reached AWS (inline policy now has 2 statements), no migration prompt"
SIGNIN_P2="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.MaxSigninSessionDuration' --output text)"
if [ "${SIGNIN_P2}" != "14400" ]; then
  echo "FAIL: expected MaxSigninSessionDuration=14400 after the Phase 2 update, got '${SIGNIN_P2}'" >&2
  exit 1
fi
echo "    maxSigninSessionDuration updated (14400)"

echo "==> Phase 3: re-deploy dropping description + maxSessionDuration (description reset, maxSessionDuration retained)"
env -u CDKD_TEST_ROLE_PATH CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"

ROLE_ID_P3="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.RoleId' --output text)"
if [ "${ROLE_ID_P1}" != "${ROLE_ID_P3}" ]; then
  echo "FAIL: role was REPLACED during the removal redeploy (RoleId ${ROLE_ID_P1} -> ${ROLE_ID_P3})" >&2
  exit 1
fi
# CloudFormation keeps a removed MaxSessionDuration but resets Description, which reads back as
# 'None'.
DESC_P3="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.Description' --output text)"
MAX_P3="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.MaxSessionDuration' --output text)"
if { [ "${DESC_P3}" != "None" ] && [ -n "${DESC_P3}" ]; } || [ "${MAX_P3}" != "7200" ]; then
  echo "FAIL: expected Description cleared / MaxSessionDuration retained at 7200 after removal redeploy, got '${DESC_P3}' / '${MAX_P3}'" >&2
  exit 1
fi
echo "    removal reset reached AWS (description cleared, maxSessionDuration retained at 7200), role identity preserved"
# CloudFormation resets a removed MaxSigninSessionDuration; unset, it follows MaxSessionDuration.
SIGNIN_P3="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.MaxSigninSessionDuration' --output text)"
if [ "${SIGNIN_P3}" != "${MAX_P3}" ]; then
  echo "FAIL: expected MaxSigninSessionDuration reset (following MaxSessionDuration '${MAX_P3}') after the removal redeploy, got '${SIGNIN_P3}'" >&2
  exit 1
fi
echo "    maxSigninSessionDuration removal reset (follows maxSessionDuration: ${SIGNIN_P3})"

PATH_ROLE_NAME_G0="${PATH_ROLE_NAME}"
PATH_ROLE_SUFFIX_G1="$(state_name_suffix "${PATH_ROLE_LID}" 1)" || exit 1
PATH_ROLE_NAME_G1="${PATH_ROLE_NAME_G0%-*}-${PATH_ROLE_SUFFIX_G1}"
if [ "${PATH_ROLE_NAME_G1}" = "${PATH_ROLE_NAME_G0}" ]; then
  echo "FAIL: generation 1's name equals generation 0's (${PATH_ROLE_NAME_G0}) — the derivation is wrong" >&2
  exit 1
fi
if ! gone_probe aws iam get-role --role-name "${PATH_ROLE_NAME_G1}"; then
  echo "FAIL: ${PATH_ROLE_NAME_G1} exists before the replacement that should create it" >&2
  exit 1
fi
echo "==> Phase 4: re-deploy moving ${PATH_ROLE_NAME_G0} to /cdkd-4739/ (no --replace) — replaced create-first as ${PATH_ROLE_NAME_G1}"
CDKD_TEST_ROLE_PATH=true CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

if [ "$(path_role_record physicalId)" != "${PATH_ROLE_NAME_G1}" ] || [ "$(path_role_record nameGeneration)" != "1" ]; then
  echo "FAIL: state records ${PATH_ROLE_LID} as '$(path_role_record physicalId)' at nameGeneration '$(path_role_record nameGeneration)', expected ${PATH_ROLE_NAME_G1} at 1" >&2
  exit 1
fi
assert_gone "the replaced role ${PATH_ROLE_NAME_G0} still exists after the replacement" \
  aws iam get-role --role-name "${PATH_ROLE_NAME_G0}"
PATH_ROLE_NAME="${PATH_ROLE_NAME_G1}"
ROLE_P4="$(aws iam get-role --role-name "${PATH_ROLE_NAME}" \
  --query '[Role.Path, Role.Arn, Role.RoleId]' --output text)" || exit 1
read -r PATH_P4 PATH_ROLE_ARN_P4 PATH_ROLE_ID_P4 <<<"${ROLE_P4}"
if [ "${PATH_P4}" != "/cdkd-4739/" ]; then
  echo "FAIL: expected ${PATH_ROLE_NAME} on path /cdkd-4739/ after the replacement, got '${PATH_P4}'" >&2
  exit 1
fi
if [ "${PATH_ROLE_ID_P4}" = "${PATH_ROLE_ID_P1}" ]; then
  echo "FAIL: ${PATH_ROLE_NAME} carries the old RoleId ${PATH_ROLE_ID_P1}: it was not created anew" >&2
  exit 1
fi
case "${PATH_ROLE_ARN_P4}" in
  *":role/cdkd-4739/${PATH_ROLE_NAME}") ;;
  *) echo "FAIL: the new role's ARN '${PATH_ROLE_ARN_P4}' does not carry the new path and name" >&2; exit 1 ;;
esac
FN_ROLE_P4="$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" \
  --query 'Role' --output text)" || exit 1
if [ "${FN_ROLE_P4}" != "${PATH_ROLE_ARN_P4}" ]; then
  echo "FAIL: ${FN_NAME} runs as '${FN_ROLE_P4}', expected the new role '${PATH_ROLE_ARN_P4}'" >&2
  exit 1
fi
assert_path_role_attachments "Phase 4"
echo "    ${PATH_ROLE_NAME_G0} replaced by ${PATH_ROLE_NAME} on /cdkd-4739/ (RoleId ${PATH_ROLE_ID_P1} -> ${PATH_ROLE_ID_P4}, nameGeneration 1); ${FN_NAME} runs as the new ARN"

echo "==> Phase 5: the same deploy again, no flags (no --replace needed; nothing replaced twice)"
CDKD_TEST_ROLE_PATH=true CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

PATH_ROLE_ID_P5="$(aws iam get-role --role-name "${PATH_ROLE_NAME}" --query 'Role.RoleId' --output text)" || exit 1
FN_ROLE_P5="$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" \
  --query 'Role' --output text)" || exit 1
if [ "${PATH_ROLE_ID_P5}" != "${PATH_ROLE_ID_P4}" ] || [ "${FN_ROLE_P5}" != "${PATH_ROLE_ARN_P4}" ]; then
  echo "FAIL: the repeat deploy replaced ${PATH_ROLE_NAME} again (RoleId ${PATH_ROLE_ID_P4} -> ${PATH_ROLE_ID_P5}, function role '${FN_ROLE_P5}')" >&2
  exit 1
fi
if [ "$(path_role_record physicalId)" != "${PATH_ROLE_NAME}" ] || [ "$(path_role_record nameGeneration)" != "1" ]; then
  echo "FAIL: the repeat deploy moved ${PATH_ROLE_LID}'s record off ${PATH_ROLE_NAME} at nameGeneration 1" >&2
  exit 1
fi
echo "    ${PATH_ROLE_NAME} unchanged (RoleId ${PATH_ROLE_ID_P5}, nameGeneration 1)"

echo "==> Phase 5d: a same-name re-create refuses an out-of-stack holder and strips nothing (issue #6808)"
FLAGS_5D=(CDKD_TEST_6808=true CDKD_TEST_ROLE_PATH=true CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=true)
env "${FLAGS_5D[@]}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
RE_ROLE_ID_0="$(aws iam get-role --role-name "${RE_ROLE}" --query 'Role.RoleId' --output text)" || exit 1
RE_GROUP_ID_0="$(aws iam get-group --group-name "${RE_GROUP}" --query 'Group.GroupId' --output text)" || exit 1
aws iam create-instance-profile --instance-profile-name "${OOB_PROFILE_5D}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${OOB_PROFILE_5D}" --role-name "${RE_ROLE}"
aws iam create-user --user-name "${OOB_USER_5D}" >/dev/null
aws iam add-user-to-group --group-name "${RE_GROUP}" --user-name "${OOB_USER_5D}"
profile_holds() {
  aws iam get-instance-profile --instance-profile-name "$1" \
    --query "length(InstanceProfile.Roles[?RoleName=='${RE_ROLE}'])" --output text
}
group_has() {
  aws iam get-group --group-name "${RE_GROUP}" --query "length(Users[?UserName=='$1'])" --output text
}
for _ in $(seq 1 15); do
  LISTED_PROFILES="$(aws iam list-instance-profiles-for-role --role-name "${RE_ROLE}" \
    --query "length(InstanceProfiles[?InstanceProfileName=='${OOB_PROFILE_5D}'])" --output text)"
  [ "${LISTED_PROFILES}" = "1" ] && [ "$(group_has "${OOB_USER_5D}")" = "1" ] && break
  sleep 2
done
if [ "${LISTED_PROFILES}" != "1" ] || [ "$(group_has "${OOB_USER_5D}")" != "1" ]; then
  echo "FAIL: ${OOB_PROFILE_5D} / ${OOB_USER_5D} never listed as holding ${RE_ROLE} / ${RE_GROUP} (premise)" >&2
  exit 1
fi
if [ "$(profile_holds "${RE_PROFILE}")" != "1" ] || [ "$(group_has "${RE_MEMBER}")" != "1" ]; then
  echo "FAIL: the stack's own ${RE_PROFILE} / ${RE_MEMBER} do not hold ${RE_ROLE} / ${RE_GROUP} before the re-create (premise)" >&2
  exit 1
fi
recreate_5d() {
  env "${FLAGS_5D[@]}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --recreate-via-cc-api ReRole --recreate-via-cc-api ReGroup --yes 2>&1
}
set +e
REFUSE_5D_LOG="$(recreate_5d)"
refuse_5d_rc=$?
set -e
REFUSE_5D_PLAIN="$(printf '%s' "${REFUSE_5D_LOG}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${refuse_5d_rc}" -eq 0 ]; then
  echo "FAIL: the same-name re-create of ${RE_ROLE} and ${RE_GROUP} succeeded although out-of-stack holders held them (issue #6808)" >&2
  exit 1
fi
NEEDLE_5D_ROLE="role ${RE_ROLE} is still in instance profile(s) ${OOB_PROFILE_5D}, which this run did not delete"
NEEDLE_5D_GROUP="group ${RE_GROUP} still has user(s) ${OOB_USER_5D}, whose membership this run did not remove"
for needle in "${NEEDLE_5D_ROLE}" "${NEEDLE_5D_GROUP}"; do
  if ! grep -qF -- "${needle}" <<<"${REFUSE_5D_PLAIN}"; then
    echo "FAIL: the refused re-create does not name the out-of-stack holder alone (expected: ${needle})" >&2
    printf '%s\n' "${REFUSE_5D_PLAIN}" | tail -30 >&2
    exit 1
  fi
done
for pair in "${OOB_PROFILE_5D}:$(profile_holds "${OOB_PROFILE_5D}")" \
  "${RE_PROFILE}:$(profile_holds "${RE_PROFILE}")" \
  "${OOB_USER_5D}:$(group_has "${OOB_USER_5D}")" "${RE_MEMBER}:$(group_has "${RE_MEMBER}")"; do
  if [ "${pair##*:}" != "1" ]; then
    echo "FAIL: the refused re-create stripped ${pair%%:*} (holds ${pair##*:} of ${RE_ROLE} / ${RE_GROUP}, expected 1; issue #6808)" >&2
    exit 1
  fi
done
if [ "$(aws iam get-role --role-name "${RE_ROLE}" --query 'Role.RoleId' --output text)" != "${RE_ROLE_ID_0}" ] \
  || [ "$(aws iam get-group --group-name "${RE_GROUP}" --query 'Group.GroupId' --output text)" != "${RE_GROUP_ID_0}" ]; then
  echo "FAIL: the refused re-create still replaced ${RE_ROLE} or ${RE_GROUP}" >&2
  exit 1
fi
echo "    OK: re-create refused, naming ${OOB_PROFILE_5D} and ${OOB_USER_5D}; every holder still holds"
aws iam remove-role-from-instance-profile --instance-profile-name "${OOB_PROFILE_5D}" --role-name "${RE_ROLE}"
aws iam delete-instance-profile --instance-profile-name "${OOB_PROFILE_5D}"
aws iam remove-user-from-group --group-name "${RE_GROUP}" --user-name "${OOB_USER_5D}"
aws iam delete-user --user-name "${OOB_USER_5D}"
if ! RECREATE_5D_LOG="$(recreate_5d)"; then
  echo "FAIL: the re-create of ${RE_ROLE} and ${RE_GROUP} failed once only the stack's own holders held them" >&2
  printf '%s\n' "${RECREATE_5D_LOG}" | tail -30 >&2
  exit 1
fi
if [ "$(aws iam get-role --role-name "${RE_ROLE}" --query 'Role.RoleId' --output text)" = "${RE_ROLE_ID_0}" ] \
  || [ "$(aws iam get-group --group-name "${RE_GROUP}" --query 'Group.GroupId' --output text)" = "${RE_GROUP_ID_0}" ]; then
  echo "FAIL: the re-create did not re-create ${RE_ROLE} and ${RE_GROUP} (same RoleId / GroupId)" >&2
  exit 1
fi
if [ "$(profile_holds "${RE_PROFILE}")" != "1" ] || [ "$(group_has "${RE_MEMBER}")" != "1" ]; then
  echo "FAIL: the re-create did not re-attach the stack's own ${RE_PROFILE} / ${RE_MEMBER} (issue #4461)" >&2
  exit 1
fi
echo "    OK: with only the stack's own holders left, the re-create replaced both and re-attached them"
env CDKD_TEST_ROLE_PATH=true CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "role ${RE_ROLE} still exists after its removal deploy" aws iam get-role --role-name "${RE_ROLE}"
assert_gone "group ${RE_GROUP} still exists after its removal deploy" aws iam get-group --group-name "${RE_GROUP}"
assert_gone "profile ${RE_PROFILE} still exists after its removal deploy" \
  aws iam get-instance-profile --instance-profile-name "${RE_PROFILE}"
assert_gone "user ${RE_MEMBER} still exists after its removal deploy" aws iam get-user --user-name "${RE_MEMBER}"

# Must run before Phase 5b, whose refused destroy still deletes every unheld resource.
echo "==> Phase 5c: a deploy removing a held role and group refuses, leaving the holders (issue #6770)"
aws iam get-role --role-name "${HELD_ROLE}" >/dev/null \
  || { echo "FAIL: ${HELD_ROLE} does not exist before Phase 5c (premise)" >&2; exit 1; }
aws iam get-group --group-name "${HELD_GROUP}" >/dev/null \
  || { echo "FAIL: ${HELD_GROUP} does not exist before Phase 5c (premise)" >&2; exit 1; }
aws iam create-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" --role-name "${HELD_ROLE}"
aws iam create-user --user-name "${OOB_USER_5C}" >/dev/null
aws iam add-user-to-group --group-name "${HELD_GROUP}" --user-name "${OOB_USER_5C}"
for _ in $(seq 1 15); do
  HELD_PROFILES="$(aws iam list-instance-profiles-for-role --role-name "${HELD_ROLE}" \
    --query "length(InstanceProfiles[?InstanceProfileName=='${OOB_PROFILE_5C}'])" --output text)"
  HELD_USERS="$(aws iam get-group --group-name "${HELD_GROUP}" \
    --query "length(Users[?UserName=='${OOB_USER_5C}'])" --output text)"
  [ "${HELD_PROFILES}" = "1" ] && [ "${HELD_USERS}" = "1" ] && break
  sleep 2
done
if [ "${HELD_PROFILES}" != "1" ] || [ "${HELD_USERS}" != "1" ]; then
  echo "FAIL: ${OOB_PROFILE_5C} / ${OOB_USER_5C} never listed as holding ${HELD_ROLE} / ${HELD_GROUP} (premise)" >&2
  exit 1
fi
set +e
REFUSE_5C_LOG="$(CDKD_TEST_DROP_HELD=true CDKD_TEST_ROLE_PATH=true CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
refuse_5c_rc=$?
set -e
REFUSE_5C_PLAIN="$(printf '%s' "${REFUSE_5C_LOG}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${refuse_5c_rc}" -eq 0 ]; then
  echo "FAIL: the deploy removing ${HELD_ROLE} and ${HELD_GROUP} succeeded although out-of-stack holders held them (issue #6770)" >&2
  exit 1
fi
NEEDLE_5C_ROLE="role ${HELD_ROLE} is still in instance profile(s) ${OOB_PROFILE_5C}, which this run did not delete"
NEEDLE_5C_GROUP="group ${HELD_GROUP} still has user(s) ${OOB_USER_5C}, whose membership this run did not remove"
for needle in "${NEEDLE_5C_ROLE}" "${NEEDLE_5C_GROUP}"; do
  if ! grep -qF -- "${needle}" <<<"${REFUSE_5C_PLAIN}"; then
    echo "FAIL: the refused deploy does not name the out-of-stack holder (expected: ${needle})" >&2
    printf '%s\n' "${REFUSE_5C_PLAIN}" | tail -30 >&2
    exit 1
  fi
done
HELD_PROFILES="$(aws iam get-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" \
  --query "length(InstanceProfile.Roles[?RoleName=='${HELD_ROLE}'])" --output text)"
HELD_USERS="$(aws iam get-group --group-name "${HELD_GROUP}" \
  --query "length(Users[?UserName=='${OOB_USER_5C}'])" --output text)"
if [ "${HELD_PROFILES}" != "1" ] || [ "${HELD_USERS}" != "1" ]; then
  echo "FAIL: the refused deploy stripped a holder (${OOB_PROFILE_5C} holds ${HELD_PROFILES} of ${HELD_ROLE}, ${HELD_GROUP} has ${HELD_USERS} of ${OOB_USER_5C}; expected 1 and 1; issue #6770)" >&2
  exit 1
fi
echo "    OK: deploy refused, naming ${OOB_PROFILE_5C} and ${OOB_USER_5C}, which still hold the role and group"
aws iam remove-role-from-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" --role-name "${HELD_ROLE}"
aws iam delete-instance-profile --instance-profile-name "${OOB_PROFILE_5C}"
aws iam remove-user-from-group --group-name "${HELD_GROUP}" --user-name "${OOB_USER_5C}"
aws iam delete-user --user-name "${OOB_USER_5C}"
CDKD_TEST_DROP_HELD=true CDKD_TEST_ROLE_PATH=true CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "role ${HELD_ROLE} still exists after its removal deploy" aws iam get-role --role-name "${HELD_ROLE}"
assert_gone "group ${HELD_GROUP} still exists after its removal deploy" aws iam get-group --group-name "${HELD_GROUP}"
echo "    OK: with the holders gone, the removal deploy deleted ${HELD_ROLE} and ${HELD_GROUP}"

echo "==> Phase 5b: destroy refuses a role an out-of-stack instance profile holds (issue #6750)"
aws iam create-instance-profile --instance-profile-name "${OOB_PROFILE}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${OOB_PROFILE}" --role-name "${ROLE_NAME}"
for _ in $(seq 1 15); do
  OOB_LISTED="$(aws iam list-instance-profiles-for-role --role-name "${ROLE_NAME}" \
    --query "length(InstanceProfiles[?InstanceProfileName=='${OOB_PROFILE}'])" --output text)"
  [ "${OOB_LISTED}" = "1" ] && break
  sleep 2
done
[ "${OOB_LISTED}" = "1" ] || { echo "FAIL: ${OOB_PROFILE} never listed for ${ROLE_NAME} (premise)" >&2; exit 1; }
set +e
REFUSE_5B_LOG="$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)"
refuse_5b_rc=$?
set -e
REFUSE_5B_PLAIN="$(printf '%s' "${REFUSE_5B_LOG}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${refuse_5b_rc}" -eq 0 ]; then
  echo "FAIL: destroy succeeded although the out-of-stack instance profile ${OOB_PROFILE} held ${ROLE_NAME} (issue #6750)" >&2
  exit 1
fi
NEEDLE_5B="role ${ROLE_NAME} is still in instance profile(s) ${OOB_PROFILE}, which this destroy did not delete"
if ! grep -qF -- "${NEEDLE_5B}" <<<"${REFUSE_5B_PLAIN}"; then
  echo "FAIL: the refused destroy does not name the out-of-stack instance profile (expected: ${NEEDLE_5B})" >&2
  printf '%s\n' "${REFUSE_5B_PLAIN}" | tail -20 >&2
  exit 1
fi
OOB_HOLDS="$(aws iam get-instance-profile --instance-profile-name "${OOB_PROFILE}" \
  --query "length(InstanceProfile.Roles[?RoleName=='${ROLE_NAME}'])" --output text)"
if [ "${OOB_HOLDS}" != "1" ]; then
  echo "FAIL: the refused destroy removed ${ROLE_NAME} from ${OOB_PROFILE} (holds ${OOB_HOLDS}, expected 1; issue #6750)" >&2
  exit 1
fi
echo "    OK: destroy refused, naming ${OOB_PROFILE}, which still holds the role"
aws iam remove-role-from-instance-profile --instance-profile-name "${OOB_PROFILE}" --role-name "${ROLE_NAME}"
aws iam delete-instance-profile --instance-profile-name "${OOB_PROFILE}"

echo "==> Phase 7315: the managed policy of a role an in-place update renames follows it (issue #7315)"
env -u CDKD_TEST_7315_V2 node "${LOCAL_DIST}" deploy "${STACK_7315}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --prefix-user-supplied-names --yes
record_7315() { # usage: record_7315 <resourceType> <jq path below the record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY_7315}" - | jq -c --arg t "$1" \
    "[.resources | to_entries[] | select(.value.resourceType == \$t) | .value]
     | if length == 1 then (.[0]$2 // \"none\") else error(\"expected one \(\$t) record, found \(length)\") end"
}
attached_7315() { # usage: attached_7315 <role> <policy arn>
  local n=""
  for _ in $(seq 1 15); do
    n="$(aws iam list-attached-role-policies --role-name "$1" \
      --query "length(AttachedPolicies[?PolicyArn=='$2'])" --output text)" || return 1
    [ "${n}" = "1" ] && break
    sleep 2
  done
  printf '%s' "${n}"
}
MP_ARN_7315="$(record_7315 AWS::IAM::ManagedPolicy .physicalId | jq -r .)" || exit 1
case "${MP_ARN_7315}" in
  arn:aws:iam::*:policy/*) ;;
  *) echo "FAIL: Phase 7315's managed policy record is '${MP_ARN_7315}', expected a policy ARN (premise)" >&2; exit 1 ;;
esac
if [ "$(record_7315 AWS::IAM::Role .physicalId | jq -r .)" != "${ROLE_7315_PFX}" ] \
  || [ "$(attached_7315 "${ROLE_7315_PFX}" "${MP_ARN_7315}")" != "1" ]; then
  echo "FAIL: after the prefixed deploy, expected ${ROLE_7315_PFX} with ${MP_ARN_7315} attached (premise)" >&2
  exit 1
fi
set +e
RENAME_7315_LOG="$(CDKD_TEST_7315_V2=true node "${LOCAL_DIST}" deploy "${STACK_7315}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
rename_7315_rc=$?
set -e
RENAME_7315_PLAIN="$(printf '%s' "${RENAME_7315_LOG}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${rename_7315_rc}" -ne 0 ]; then
  echo "FAIL: the unprefixed deploy of ${STACK_7315} failed (rc ${rename_7315_rc})" >&2
  printf '%s\n' "${RENAME_7315_PLAIN}" | tail -30 >&2
  exit 1
fi
if ! grep -qE "Replacing NamedRole[A-Za-z0-9]* \(AWS::IAM::Role\) - its name drops the stack-name prefix" <<<"${RENAME_7315_PLAIN}"; then
  echo "FAIL: the unprefixed deploy did not report the role replaced for its prefix rename (premise)" >&2
  printf '%s\n' "${RENAME_7315_PLAIN}" | tail -30 >&2
  exit 1
fi
assert_gone "the prefixed role ${ROLE_7315_PFX} still exists after the rename" \
  aws iam get-role --role-name "${ROLE_7315_PFX}"
if [ "$(record_7315 AWS::IAM::Role .physicalId | jq -r .)" != "${ROLE_7315}" ]; then
  echo "FAIL: state records Phase 7315's role as '$(record_7315 AWS::IAM::Role .physicalId)', expected ${ROLE_7315} (premise)" >&2
  exit 1
fi
MP_ARN_7315="$(record_7315 AWS::IAM::ManagedPolicy .physicalId | jq -r .)" || exit 1
ATTACHED_7315="$(attached_7315 "${ROLE_7315}" "${MP_ARN_7315}")" || exit 1
COUNT_7315="$(aws iam get-policy --policy-arn "${MP_ARN_7315}" --query 'Policy.AttachmentCount' --output text)" || exit 1
ROLES_7315="$(record_7315 AWS::IAM::ManagedPolicy .properties.Roles)" || exit 1
if [ "${ATTACHED_7315}" != "1" ] || [ "${COUNT_7315}" != "1" ] || [ "${ROLES_7315}" != "[\"${ROLE_7315}\"]" ]; then
  echo "FAIL: after the rename, ${MP_ARN_7315} is attached to ${ROLE_7315} ${ATTACHED_7315} time(s), AttachmentCount ${COUNT_7315}, state Roles ${ROLES_7315}; expected 1 / 1 / [\"${ROLE_7315}\"] (issue #7315)" >&2
  exit 1
fi
if ! grep -qE "NamedMp[A-Za-z0-9]* reads NamedRole[A-Za-z0-9]*, which its in-place update replaced: updating it|^  - NamedMp[A-Za-z0-9]* \(AWS::IAM::ManagedPolicy\): from " \
  <<<"${RENAME_7315_PLAIN}"; then
  echo "FAIL: the deploy named neither the managed policy's planned rename nor its promotion (issues #7315 / #7316)" >&2
  printf '%s\n' "${RENAME_7315_PLAIN}" | tail -30 >&2
  exit 1
fi
echo "    OK: ${ROLE_7315_PFX} renamed to ${ROLE_7315} by its update; ${MP_ARN_7315} followed it (AttachmentCount 1)"
node "${LOCAL_DIST}" destroy "${STACK_7315}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "role ${ROLE_7315} still exists after its destroy" aws iam get-role --role-name "${ROLE_7315}"
assert_gone "policy ${MP_ARN_7315} still exists after its destroy" aws iam get-policy --policy-arn "${MP_ARN_7315}"
assert_gone "state file ${STATE_KEY_7315} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY_7315}"

echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
echo "    role deleted"
assert_gone "role ${PATH_ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${PATH_ROLE_NAME}"
assert_gone "function ${FN_NAME} still exists after destroy" aws lambda get-function --function-name "${FN_NAME}" --region "${REGION}"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)" || exit 1
assert_gone "policy ${PATH_MANAGED_NAME} still exists after destroy" aws iam get-policy \
  --policy-arn "arn:aws:iam::${ACCOUNT_ID}:policy/${PATH_MANAGED_NAME}"
echo "    path role + function + ${PATH_MANAGED_NAME} deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — in-place UPDATE of an IAM role whose name starts with the stack name is NOT blocked by a spurious prefix-migration replacement prompt; a Path change on an unnamed role replaces it create-first under its generation-1 name with no --replace"
