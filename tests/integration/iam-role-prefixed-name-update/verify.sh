#!/usr/bin/env bash
# verify.sh — cdkd in-place UPDATE of an IAM role whose user-supplied name
# starts with the stack name (`${stackName}-role`).
#
# Regression for the `--no-prefix-user-supplied-names` migration-check false
# positive: the check blindly stripped the `${stackName}-` prefix from the
# recorded physicalId, mis-predicted a rename (`MyStack-role` -> `role`), and
# raised a spurious REPLACEMENT confirm prompt that BLOCKED every routine
# in-place UPDATE in non-interactive runs. Post-fix the check only flags a
# genuine legacy auto-prefix (`physicalId === ${stackName}-${userName}`), so a
# verbatim user name that merely starts with the stack name is left alone.
#
# Phases (the first three deploys intentionally omit -y — the absence of an
# auto-confirm flag is the regression guard: pre-fix Phase 2 hard-fails with
# the migration prompt's non-interactive error; post-fix it succeeds with no
# prompt):
#   1. Deploy baseline (role with 1 inline-policy statement). Capture RoleId.
#   2. Re-deploy with CDKD_TEST_UPDATE=true (adds a 2nd statement) — an in-place
#      IAM update. Assert it succeeds WITHOUT -y, the RoleId is UNCHANGED (no
#      replacement), and the new statement reached AWS.
#   3. Re-deploy with CDKD_TEST_REMOVAL=true (keeps the phase-2 policy, DROPS
#      description + maxSessionDuration — issue #1160 iam-role batch). Assert
#      Description resets to '' (CloudFormation resets it) while
#      MaxSessionDuration is RETAINED at 7200 (CloudFormation keeps it, issue
#      #5004 A/B; IAM UpdateRole merges absent fields and cdkd sends none).
#   4. Re-deploy with CDKD_TEST_ROLE_PATH=true (issues #4739, go-to-k/cdkd#5064):
#      the unnamed PathRole, whose name cdkd generates, moves from `/` to
#      `/cdkd-4739/`. `Path` is createOnly, so this is a REPLACEMENT, and on a
#      stack with a stackInstanceId it creates the new role at the NEXT name
#      generation (1) — a NEW name — FIRST, then deletes the old one. So a
#      plain deploy (no --replace) must SUCCEED: the new role carries the name
#      derived from state.json's stackInstanceId at generation 1, its record
#      says `nameGeneration: 1`, the old role is gone, the function runs as the
#      new ARN, and the DefaultPolicy and the customer managed policy attached
#      by name follow it (go-to-k/cdkd#4461). (Before #5064 phase 2 the same
#      name collided: refused without --replace, delete-first with it.)
#   5. The same deploy again, no flags: the replaced role is stable (same
#      RoleId and name, still generation 1) — no --replace is needed, and
#      nothing replaces it a second time.
#   5b. (issue #6750) Add the named role to an instance profile created out of
#      band, and assert `cdkd destroy` refuses the role naming that profile (as
#      CloudFormation's DeleteConflict does) and leaves the role in it.
#   5d. (issue #6808; runs BEFORE 5c) Deploy with CDKD_TEST_6808=true: ReRole
#      and ReGroup, held by the stack's own ReProfile and ReMember. Hold them
#      with an instance profile and a user created out of band too, then
#      re-create both under the same name (--recreate-via-cc-api): the deploy
#      refuses naming the out-of-band holders and strips nothing, the stack's
#      own holders included. Once those are removed, the same deploy re-creates
#      both and re-attaches the stack's own profile and member (#4461); a
#      deploy without the flag then removes all four.
#   5c. (issue #6770; runs BEFORE 5b, whose refused destroy deletes every
#      unheld resource) Hold HeldRole and HeldGroup with an instance profile and
#      a user created out of band, then deploy with CDKD_TEST_DROP_HELD=true:
#      the template removal refuses both deletes naming the holders and leaves
#      them held; once the holders are removed, the same deploy deletes both.
#   7315. (issue #7315; its own stack, CdkdIamRoleRenameReaders7315Example)
#      Deploy a named role and a managed policy attached through its `Roles`
#      with --prefix-user-supplied-names, then without it while the role's
#      Description changes: the role's in-place update renames it, and the
#      policy the plan calls unchanged must end attached to the new name.
#   6. Destroy + assert the roles, the function and cdkd state are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------

cd "$(dirname "$0")"

STACK="CdkdIamRolePrefixedNameUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ROLE_NAME="${STACK}-role"
# Issue #6750: the out-of-stack instance profile Phase 5b adds the role to.
OOB_PROFILE="${STACK}-oob-6750"
# Issue #6770: the role and group CDKD_TEST_DROP_HELD removes from the
# template, and the out-of-stack profile and user Phase 5c holds them with.
HELD_ROLE="${STACK}-held-role"
HELD_GROUP="${STACK}-held-group"
OOB_PROFILE_5C="${STACK}-oob-6770"
OOB_USER_5C="${STACK}-oob-6770-user"
# Only Phase 5c sets it, per deploy.
unset CDKD_TEST_DROP_HELD
# Issue #6808: Phase 5d's role and group, the stack's own holders of them, and
# the out-of-stack profile and user it holds them with. Only Phase 5d sets
# CDKD_TEST_6808, per deploy.
unset CDKD_TEST_6808
RE_ROLE="${STACK}-re-role"
RE_GROUP="${STACK}-re-group"
RE_PROFILE="${STACK}-re-profile"
RE_MEMBER="${STACK}-re-member"
OOB_PROFILE_5D="${STACK}-oob-6808"
OOB_USER_5D="${STACK}-oob-6808-user"
# Issue #7315: Phase 7315's own stack, its role's names under and without
# `--prefix-user-supplied-names`, and its managed policy's.
unset CDKD_TEST_7315_V2
STACK_7315="CdkdIamRoleRenameReaders7315Example"
STATE_KEY_7315="cdkd/${STACK_7315}/${REGION}/state.json"
ROLE_7315="cdkd-integ-7315-role"
ROLE_7315_PFX="${STACK_7315}-${ROLE_7315}"
MP_7315="cdkd-integ-7315-mp"
FN_NAME="${STACK}-path-fn"
# cdkd's generated name for the unnamed PathRole: `${STACK}-<logicalId>` (CDK
# suffixes the logical id with a hash) cut to 64 - 13 characters, then `-` and
# the 12-hex stack instance suffix of the record's name generation
# (go-to-k/cdkd#5064). The cut keeps this prefix.
PATH_ROLE_PREFIX="${STACK}-PathRole"
# The customer managed policy attached to PathRole through its own `Roles`.
PATH_MANAGED_NAME="${STACK}-path-managed"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The 12-hex suffix cdkd gives a generated name at name generation <g> of
# <logicalId> (go-to-k/cdkd#5064): sha256(id NUL logicalId)[:12] at 0,
# sha256(id NUL logicalId NUL g)[:12] above, the id being state.json's
# stackInstanceId. Read from S3 into node's stdin: the id is never printed.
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

# One field of PathRole's state record (`physicalId`, `nameGeneration`, ...),
# `none` when absent.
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
  # A destructive prefix sweep: refuse a scope that is empty or wider than this
  # fixture's generated PathRole names.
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
  # A destructive delete by name: refuse a name that is empty or not this
  # fixture's own.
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

# Phase 7315's stack, state and resources, under every name they can hold: the
# role prefixed and not, the managed policy under its own name or prefixed.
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
  # First: a profile still holding the role refuses its destroy (#6750).
  aws iam remove-role-from-instance-profile --instance-profile-name "${OOB_PROFILE}" \
    --role-name "${ROLE_NAME}" >/dev/null 2>&1
  aws iam delete-instance-profile --instance-profile-name "${OOB_PROFILE}" >/dev/null 2>&1
  # Likewise Phase 5c's holders (#6770), which refuse the held role's and
  # group's deletes.
  aws iam remove-role-from-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" \
    --role-name "${HELD_ROLE}" >/dev/null 2>&1
  aws iam delete-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" >/dev/null 2>&1
  aws iam remove-user-from-group --group-name "${HELD_GROUP}" \
    --user-name "${OOB_USER_5C}" >/dev/null 2>&1
  aws iam delete-user --user-name "${OOB_USER_5C}" >/dev/null 2>&1
  # And Phase 5d's (#6808).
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
  # Phase 5c's role and group, by their fixed names, should state destroy
  # have left them.
  aws iam delete-role --role-name "${HELD_ROLE}" >/dev/null 2>&1
  aws iam delete-group --group-name "${HELD_GROUP}" >/dev/null 2>&1
  # Phase 5d's, likewise.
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

# --- Phase 1: deploy baseline (NO -y) ---------------------------------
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
# go-to-k/cdkd#8318: MaxSigninSessionDuration reached CreateRole.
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

# The unnamed PathRole the function runs as, on the default path.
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
# PathRole's logical id, from the ONE IAM::Role record naming it.
PATH_ROLE_LID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg n "${PATH_ROLE_NAME}" \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role" and .value.physicalId == $n) | .key]
   | if length == 1 then .[0] else error("expected exactly one AWS::IAM::Role record named \($n), found \(length)") end')" || exit 1
# The derivation phase 4 predicts the replacement's name with must reproduce
# the name cdkd minted at generation 0; a mismatch here is the derivation, not
# the replacement.
PATH_ROLE_SUFFIX_G0="$(state_name_suffix "${PATH_ROLE_LID}" 0)" || exit 1
if [ "${PATH_ROLE_NAME##*-}" != "${PATH_ROLE_SUFFIX_G0}" ] || [ "$(path_role_record nameGeneration)" != "none" ]; then
  echo "FAIL: ${PATH_ROLE_NAME} is not ${PATH_ROLE_LID}'s generation-0 name (suffix derived from state.json's stackInstanceId: ${PATH_ROLE_SUFFIX_G0}; recorded nameGeneration: $(path_role_record nameGeneration))" >&2
  exit 1
fi
# What is attached to the role by name from the outside, which Phase 4's
# replacement must move onto the new role: the DefaultPolicy (a separate
# AWS::IAM::Policy) and the customer managed policy whose `Roles` names the role.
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

# --- Phase 2: in-place UPDATE (NO -y — regression guard) --------------
echo "==> Phase 2: re-deploy adding an inline-policy statement (in-place, NO -y)"
# Pre-fix this hard-fails: "--no-prefix-user-supplied-names migration confirm
# prompt cannot run in a non-interactive environment. Pass --yes ...".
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

# --- Phase 3: removal-reset (issue #1160 iam-role batch) ----------------
echo "==> Phase 3: re-deploy dropping description + maxSessionDuration (description reset, maxSessionDuration retained)"
env -u CDKD_TEST_ROLE_PATH CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"

ROLE_ID_P3="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.RoleId' --output text)"
if [ "${ROLE_ID_P1}" != "${ROLE_ID_P3}" ]; then
  echo "FAIL: role was REPLACED during the removal redeploy (RoleId ${ROLE_ID_P1} -> ${ROLE_ID_P3})" >&2
  exit 1
fi
# Cleared Description comes back as absent (text output 'None'); MaxSessionDuration
# must still be the phase-1 7200: CloudFormation keeps it on removal (issue
# #5004 A/B), so cdkd must not reset it to 3600.
DESC_P3="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.Description' --output text)"
MAX_P3="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.MaxSessionDuration' --output text)"
if { [ "${DESC_P3}" != "None" ] && [ -n "${DESC_P3}" ]; } || [ "${MAX_P3}" != "7200" ]; then
  echo "FAIL: expected Description cleared / MaxSessionDuration retained at 7200 after removal redeploy, got '${DESC_P3}' / '${MAX_P3}'" >&2
  exit 1
fi
echo "    removal reset reached AWS (description cleared, maxSessionDuration retained at 7200), role identity preserved"
# go-to-k/cdkd#8318: unlike MaxSessionDuration, CloudFormation RESETS a removed
# MaxSigninSessionDuration. An unset value follows MaxSessionDuration (still 7200 here), so
# the reset reads back as MAX_P3; a missing reset leaves the phase-2 14400.
SIGNIN_P3="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.MaxSigninSessionDuration' --output text)"
if [ "${SIGNIN_P3}" != "${MAX_P3}" ]; then
  echo "FAIL: expected MaxSigninSessionDuration reset (following MaxSessionDuration '${MAX_P3}') after the removal redeploy, got '${SIGNIN_P3}'" >&2
  exit 1
fi
echo "    maxSigninSessionDuration removal reset (follows maxSessionDuration: ${SIGNIN_P3})"

# --- Phase 4: Path change replaces PathRole create-first, under a new name --
# Issues #4739 and go-to-k/cdkd#5064 phase 2. The replacement's name is
# PREDICTED before the deploy: the generation-0 name's base (everything before
# its 12-hex suffix) plus the generation-1 suffix derived from state.json.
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
# Pre-#5064-phase-2 this was REFUSED (the same generated name collided), and
# before #4739 it failed from the provider's in-place update. A plain deploy
# must now succeed; no --replace is passed.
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

# --- Phase 5: the same deploy again — the replaced role is stable -----------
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

# --- Phase 5d: a same-name re-create strips only the stack's own holders (#6808)
# ReRole and ReGroup are held by the stack's own ReProfile and ReMember and,
# from outside the stack, by an instance profile and a user created here.
# Before #6808 their delete-first removed the role from EVERY profile and
# every member from the group, so the re-create succeeded and the out-of-band
# holders silently lost the role and the group; now it refuses, as
# CloudFormation's DeleteConflict does, and changes nothing.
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
# The count of profile <profile> holding RE_ROLE, and of user <user> in RE_GROUP.
profile_holds() {
  aws iam get-instance-profile --instance-profile-name "$1" \
    --query "length(InstanceProfile.Roles[?RoleName=='${RE_ROLE}'])" --output text
}
group_has() {
  aws iam get-group --group-name "${RE_GROUP}" --query "length(Users[?UserName=='$1'])" --output text
}
# IAM is eventually consistent: wait until the re-create's own listings show
# both out-of-band holders, so the deploy below meets them.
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
# Nothing stripped: the out-of-band holders, and the stack's own ones, which
# the refusal ran before.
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
# The out-of-band holders gone (IAM may list them a while: the refusal's own
# settle waits that out), the same re-create goes through and re-attaches the
# stack's own profile and member (#4461).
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

# --- Phase 5c: a deploy's template removal refuses like a destroy (#6770) ---
# The deploy drops HeldRole and HeldGroup from the template while an instance
# profile and a user created outside the stack still hold them. Before #6770
# the removal stripped both holders and the deploy succeeded; now the role and
# group deletes refuse (CloudFormation's DeleteConflict) and leave them held.
# Runs before Phase 5b, whose refused destroy still deletes every unheld
# resource, HeldRole and HeldGroup included.
echo "==> Phase 5c: a deploy removing a held role and group refuses, leaving the holders (issue #6770)"
aws iam get-role --role-name "${HELD_ROLE}" >/dev/null \
  || { echo "FAIL: ${HELD_ROLE} does not exist before Phase 5c (premise)" >&2; exit 1; }
aws iam get-group --group-name "${HELD_GROUP}" >/dev/null \
  || { echo "FAIL: ${HELD_GROUP} does not exist before Phase 5c (premise)" >&2; exit 1; }
aws iam create-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${OOB_PROFILE_5C}" --role-name "${HELD_ROLE}"
aws iam create-user --user-name "${OOB_USER_5C}" >/dev/null
aws iam add-user-to-group --group-name "${HELD_GROUP}" --user-name "${OOB_USER_5C}"
# IAM is eventually consistent: wait until both associations list, so the
# deploy below meets them.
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
# The holders gone, the same removal goes through.
CDKD_TEST_DROP_HELD=true CDKD_TEST_ROLE_PATH=true CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "role ${HELD_ROLE} still exists after its removal deploy" aws iam get-role --role-name "${HELD_ROLE}"
assert_gone "group ${HELD_GROUP} still exists after its removal deploy" aws iam get-group --group-name "${HELD_GROUP}"
echo "    OK: with the holders gone, the removal deploy deleted ${HELD_ROLE} and ${HELD_GROUP}"

# --- Phase 5b: an out-of-stack instance profile refuses the destroy (#6750)
# CloudFormation's delete handler holds no iam:RemoveRoleFromInstanceProfile,
# so DeleteRole answers DeleteConflict while a profile holds the role. Before
# #6750 cdkd removed the role from the profile and the destroy succeeded.
echo "==> Phase 5b: destroy refuses a role an out-of-stack instance profile holds (issue #6750)"
aws iam create-instance-profile --instance-profile-name "${OOB_PROFILE}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${OOB_PROFILE}" --role-name "${ROLE_NAME}"
# IAM is eventually consistent: wait until the role's own listing shows the
# profile, so the destroy below meets the association.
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

# --- Phase 7315: a role an in-place update renames takes its readers along --
# Issue #7315. Its own stack, since --prefix-user-supplied-names is stack-wide.
# Deployed with the flag, the role is `${STACK_7315}-${ROLE_7315}`; deployed
# again without it while its Description changes, the role is renamed (a new
# physical id) and the old one deleted. Since #7324 the engine replaces it
# create-first (before, its provider's update() did it in place). The managed
# policy attached through its own `Roles` must follow it in the same deploy.
# Before #7315 the deploy exited 0 with the policy attached to nothing
# (AttachmentCount 0). Since #7316 the plan also names the policy's own rename,
# so it is replaced rather than promoted.
echo "==> Phase 7315: the managed policy of a role an in-place update renames follows it (issue #7315)"
env -u CDKD_TEST_7315_V2 node "${LOCAL_DIST}" deploy "${STACK_7315}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --prefix-user-supplied-names --yes
# The ONE record of a type in Phase 7315's state, by logical id: `<field>`, or
# `none` when absent.
record_7315() { # usage: record_7315 <resourceType> <jq path below the record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY_7315}" - | jq -c --arg t "$1" \
    "[.resources | to_entries[] | select(.value.resourceType == \$t) | .value]
     | if length == 1 then (.[0]$2 // \"none\") else error(\"expected one \(\$t) record, found \(length)\") end"
}
# The count of roles <role> the policy <arn> is attached to, read until it is 1
# (IAM's reads lag its writes) or 15 tries pass.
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
# The premise: the deploy replaced the role under the new name for the prefix
# rename (go-to-k/cdkd#7324: the engine's replacement, no longer its update()).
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
# The subject: the policy (re-read: a rename of its own would move its ARN)
# is attached to the renamed role, in AWS and in state.
MP_ARN_7315="$(record_7315 AWS::IAM::ManagedPolicy .physicalId | jq -r .)" || exit 1
ATTACHED_7315="$(attached_7315 "${ROLE_7315}" "${MP_ARN_7315}")" || exit 1
COUNT_7315="$(aws iam get-policy --policy-arn "${MP_ARN_7315}" --query 'Policy.AttachmentCount' --output text)" || exit 1
ROLES_7315="$(record_7315 AWS::IAM::ManagedPolicy .properties.Roles)" || exit 1
if [ "${ATTACHED_7315}" != "1" ] || [ "${COUNT_7315}" != "1" ] || [ "${ROLES_7315}" != "[\"${ROLE_7315}\"]" ]; then
  echo "FAIL: after the rename, ${MP_ARN_7315} is attached to ${ROLE_7315} ${ATTACHED_7315} time(s), AttachmentCount ${COUNT_7315}, state Roles ${ROLES_7315}; expected 1 / 1 / [\"${ROLE_7315}\"] (issue #7315)" >&2
  exit 1
fi
# And cdkd says why the policy moved: since #7316 the plan names the policy's
# own rename among the migration's replacements; a promotion line (#7315) is
# what a plan that called the policy unchanged prints instead.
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

# --- Phase 6: destroy --------------------------------------------------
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
