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
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh

STACK="CdkdIamSecretDerivedPrincipals"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t iam-secret-derived-principals.XXXXXX)"

SUFFIX="$(date +%s)-$$"
EXT_ROLE="cdkd-integ-sdp-role-${SUFFIX}"
EXT_GROUP="cdkd-integ-sdp-group-${SUFFIX}"
EXT_USER="cdkd-integ-sdp-user-${SUFFIX}"
INLINE_POLICY="cdkd-integ-sdp-inline"
ELSE_ROLE="cdkd-integ-sdp-else-role-${SUFFIX}"
ELSE_GROUP="cdkd-integ-sdp-else-group-${SUFFIX}"
export SDP_SECRET_NAME="cdkd-integ-sdp-${SUFFIX}"
SEEDED_ROLE=0
SEEDED_GROUP=0
SEEDED_USER=0
SEEDED_ELSE_ROLE=0
SEEDED_ELSE_GROUP=0
SEEDED_SECRET=0
# Set just before the first deploy, so a run refused by pre-flight never destroys another run's
# stack.
DEPLOYED=0

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

delete_seeded_role() { # usage: delete_seeded_role <role-name>
  (
    set +eu
    arns="$(aws iam list-attached-role-policies --role-name "$1" \
      --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null)"
    for arn in ${arns}; do
      [ "${arn}" = "None" ] && continue
      aws iam detach-role-policy --role-name "$1" --policy-arn "${arn}" >/dev/null 2>&1
    done
    aws iam delete-role-policy --role-name "$1" --policy-name "${INLINE_POLICY}" >/dev/null 2>&1
    aws iam delete-role --role-name "$1" >/dev/null 2>&1
  )
}
delete_seeded_user() { # usage: delete_seeded_user <user-name>
  (
    set +eu
    groups="$(aws iam list-groups-for-user --user-name "$1" --query 'Groups[].GroupName' --output text 2>/dev/null)"
    for group in ${groups}; do
      [ "${group}" = "None" ] && continue
      aws iam remove-user-from-group --group-name "${group}" --user-name "$1" >/dev/null 2>&1
    done
    aws iam delete-user --user-name "$1" >/dev/null 2>&1
  )
}
delete_seeded_group() { # usage: delete_seeded_group <group-name>
  (
    set +eu
    users="$(aws iam get-group --group-name "$1" --query 'Users[].UserName' --output text 2>/dev/null)"
    for user in ${users}; do
      [ "${user}" = "None" ] && continue
      aws iam remove-user-from-group --group-name "$1" --user-name "${user}" >/dev/null 2>&1
    done
    aws iam delete-group --group-name "$1" >/dev/null 2>&1
  )
}
redact() {
  sed -e "s|${EXT_ROLE}|<secret-role>|g" -e "s|${EXT_GROUP}|<secret-group>|g" \
    -e "s|${EXT_USER}|<secret-user>|g"
}
log_tail() {
  tail -60 "${DEPLOY_LOG}" | redact >&2
}

# Order: stack, external principals, secret, then only noncurrent state versions (live state must
# survive).
cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +eu
  if [ "${DEPLOYED}" = "1" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    # Orphan ONLY these two, so a record left for any other reason still blocks the next
    # pre-flight.
    for path in SecretInlinePolicy SecretGroupAddition; do
      AWS_REGION="${REGION}" CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" orphan "${STACK}/${path}" \
        --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --yes >/dev/null 2>&1
    done
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  [ "${SEEDED_ROLE}" = "1" ] && delete_seeded_role "${EXT_ROLE}"
  [ "${SEEDED_ELSE_ROLE}" = "1" ] && delete_seeded_role "${ELSE_ROLE}"
  [ "${SEEDED_GROUP}" = "1" ] && delete_seeded_group "${EXT_GROUP}"
  [ "${SEEDED_USER}" = "1" ] && delete_seeded_user "${EXT_USER}"
  [ "${SEEDED_ELSE_GROUP}" = "1" ] && delete_seeded_group "${ELSE_GROUP}"
  if [ "${SEEDED_SECRET}" = "1" ]; then
    aws secretsmanager delete-secret --region "${REGION}" --secret-id "${SDP_SECRET_NAME}" \
      --force-delete-without-recovery >/dev/null 2>&1
  fi
  if [ "${DEPLOYED}" = "1" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${PREFIX}" noncurrent || true
  fi
  rm -f "${DEPLOY_LOG}" "${SECRET_FILE:-}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} - clean up first." >&2
  exit 1
fi

echo "==> Step 1: seed the external role, group and user, and the secret naming them"
aws iam create-role --role-name "${EXT_ROLE}" \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
  >/dev/null
SEEDED_ROLE=1
aws iam create-role --role-name "${ELSE_ROLE}" \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
  >/dev/null
SEEDED_ELSE_ROLE=1
aws iam create-group --group-name "${EXT_GROUP}" >/dev/null
SEEDED_GROUP=1
aws iam create-group --group-name "${ELSE_GROUP}" >/dev/null
SEEDED_ELSE_GROUP=1
aws iam create-user --user-name "${EXT_USER}" >/dev/null
SEEDED_USER=1
# From a file, not argv, so the value never shows in the process list.
SECRET_FILE="$(mktemp -t iam-secret-derived-principals-secret.XXXXXX)"
printf '{"role":"%s","group":"%s","user":"%s"}' "${EXT_ROLE}" "${EXT_GROUP}" "${EXT_USER}" > "${SECRET_FILE}"
aws secretsmanager create-secret --region "${REGION}" --name "${SDP_SECRET_NAME}" \
  --secret-string "file://${SECRET_FILE}" >/dev/null
SEEDED_SECRET=1
rm -f "${SECRET_FILE}"
aws iam wait role-exists --role-name "${EXT_ROLE}"
aws iam wait role-exists --role-name "${ELSE_ROLE}"
aws iam wait user-exists --user-name "${EXT_USER}"
for group in "${EXT_GROUP}" "${ELSE_GROUP}"; do
  seen=0
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if aws iam get-group --group-name "${group}" >/dev/null 2>&1; then
      seen=1
      break
    fi
    sleep 3
  done
  if [ "${seen}" -ne 1 ]; then
    echo "FAIL: a seeded group was not readable after 30s" >&2
    exit 1
  fi
done
echo "    OK: seeded (names withheld from the log)"

find_name() { # usage: find_name <list-verb> <collection> <name-field> <logical-id> [extra args...]
  local verb="$1" coll="$2" field="$3" id="$4"
  shift 4
  aws iam "${verb}" "$@" --query "${coll}[?contains(${field}, '${STACK}') && contains(${field}, '${id}')].${field}" \
    --output text | tr '\t' '\n' | awk 'NF{print; exit}'
}
user_groups() { # usage: user_groups <user-name>
  aws iam list-groups-for-user --user-name "$1" --query "Groups[].GroupName" --output text \
    | tr '\t' '\n' | awk 'NF' | sort | tr '\n' ' '
}
policy_on_role() { # usage: policy_on_role <role-name> -> 1 when attached, 0 when not
  aws iam list-attached-role-policies --role-name "$1" \
    --query "AttachedPolicies[?PolicyArn=='${POLICY_ARN}'] | length(@)" --output text
}
policy_roles() { # usage: policy_roles <unused> -> the roles IAM lists for the policy, sorted
  aws iam list-entities-for-policy --policy-arn "${POLICY_ARN}" --entity-filter Role \
    --query 'PolicyRoles[].RoleName' --output text | tr '\t' '\n' | awk 'NF' | sort | tr '\n' ' '
}
policy_document() { # usage: policy_document <unused> -> the default version's document, compact
  local version
  version="$(aws iam get-policy --policy-arn "${POLICY_ARN}" --query 'Policy.DefaultVersionId' --output text)" || return 1
  aws iam get-policy-version --policy-arn "${POLICY_ARN}" --version-id "${version}" \
    --query 'PolicyVersion.Document.Statement[0].Action' --output text | tr '\t' '\n' | sort | tr '\n' ' '
}
inline_on_role() { # usage: inline_on_role <role-name> -> 1 when the #4064 inline policy is on it, 0 when not
  aws iam list-role-policies --role-name "$1" \
    --query "PolicyNames[?@=='${INLINE_POLICY}'] | length(@)" --output text
}
inline_document() { # usage: inline_document <role-name> -> the inline policy's actions, sorted
  aws iam get-role-policy --role-name "$1" --policy-name "${INLINE_POLICY}" \
    --query 'PolicyDocument.Statement[0].Action' --output text | tr '\t' '\n' | sort | tr '\n' ' '
}
group_users() { # usage: group_users <group-name> -> its members, sorted
  aws iam get-group --group-name "$1" --query 'Users[].UserName' --output text \
    | tr '\t' '\n' | awk 'NF' | sort | tr '\n' ' '
}
expect_eq() { # usage: expect_eq <what> <want> <readback-fn> <arg>
  local got="" i
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    got=$("$3" "$4") || { echo "FAIL: $1: readback failed" >&2; exit 1; }
    [ "${got}" = "$2" ] && break
    sleep 5
  done
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1: want '$2', got '${got}'" | redact >&2
    exit 1
  fi
  echo "    OK: $1"
}
# Not for destroy logs: provider delete paths do not mask. Never echo the needle.
log_holds_no_plaintext() { # usage: log_holds_no_plaintext <phase>
  local needle
  for needle in "${EXT_ROLE}" "${EXT_GROUP}" "${EXT_USER}"; do
    if grep -qF "${needle}" "${DEPLOY_LOG}"; then
      echo "FAIL: the $1 log carries a secret-derived name in plaintext" >&2
      exit 1
    fi
  done
  echo "    OK: the $1 log carries neither name"
}
state_holds() { # usage: state_holds <literal> -> 0 when the current state.json contains it
  local body
  body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1)" || {
    echo "FAIL: could not read ${STATE_KEY}" >&2
    exit 1
  }
  # Here-string, not a pipe: `grep -q` exiting early SIGPIPEs printf, and pipefail turns a match
  # into no match.
  grep -qF -- "$1" <<< "${body}"
}

# `|| [ -n "${key}" ]` reads the last row, which `$(...)` leaves unterminated. Delete markers have
# no body.
assert_no_plaintext_in_versions() { # usage: assert_no_plaintext_in_versions <plaintext> <description>
  local needle="$1" desc="$2" rows key vid body scanned=0
  if ! rows="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
      --prefix "${PREFIX}" --query 'Versions[].[Key,VersionId]' --output text 2>&1)"; then
    echo "FAIL: ${desc}: could not list object versions under s3://${STATE_BUCKET}/${PREFIX}" >&2
    exit 1
  fi
  while IFS=$'\t' read -r key vid || [ -n "${key}" ]; do
    [ -n "${key}" ] || continue
    [ -n "${vid}" ] || continue
    [ "${vid}" != "None" ] || continue
    if ! body="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" \
        --version-id "${vid}" /dev/stdout < /dev/null 2>&1)"; then
      echo "FAIL: ${desc}: could not read s3://${STATE_BUCKET}/${key} version ${vid} - undetermined" >&2
      exit 1
    fi
    if grep -qF -- "${needle}" <<< "${body}"; then
      echo "FAIL: ${desc}: s3://${STATE_BUCKET}/${key} version ${vid} carries the plaintext" >&2
      exit 1
    fi
    scanned=$((scanned + 1))
  done <<< "${rows}"
  if [ "${scanned}" -eq 0 ]; then
    echo "FAIL: ${desc}: scanned ZERO object versions under s3://${STATE_BUCKET}/${PREFIX}" >&2
    exit 1
  fi
  echo "    OK: ${desc}: ${scanned} surviving object version(s) scanned, none carries it"
}

echo "==> Step 2: deploy (policy on the secret-named role, user in the secret-named group)"
DEPLOYED=1
set +e
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  log_tail
  exit 1
fi
echo "    OK: deploy exited 0"
log_holds_no_plaintext deploy

POLICY_ARN=$(aws iam list-policies --scope Local \
  --query "Policies[?contains(PolicyName, '${STACK}') && contains(PolicyName, 'SecretPolicy')].Arn" \
  --output text | tr '\t' '\n' | awk 'NF{print; exit}')
ADDED_ROLE=$(find_name list-roles Roles RoleName AddedRole)
ADDED_GROUP=$(find_name list-groups Groups GroupName AddedGroup)
MEMBER=$(find_name list-users Users UserName SecretMember)
ADDITION_GROUP=$(find_name list-groups Groups GroupName AdditionGroup)
for v in POLICY_ARN ADDED_ROLE ADDED_GROUP MEMBER ADDITION_GROUP; do
  if [ -z "${!v}" ]; then echo "FAIL: ${v} not found for ${STACK}" >&2; exit 1; fi
done

echo "==> Step 3 (PREMISE): state records the redacted expression, not the names"
for field in role group user; do
  if ! state_holds "{{resolve:secretsmanager:${SDP_SECRET_NAME}:SecretString:${field}::}}"; then
    echo "FAIL: state does not record the {{resolve:secretsmanager: expression for the ${field}; that list is not secret-derived, so the update below would not exercise its live read" >&2
    exit 1
  fi
done
for needle in "${EXT_ROLE}" "${EXT_GROUP}" "${EXT_USER}"; do
  if state_holds "${needle}"; then
    echo "FAIL: the current state.json carries a secret-derived name in plaintext" >&2
    exit 1
  fi
done
echo "    OK: state holds the expression and neither name"
expect_eq "SecretPolicy on the secret-named role" "1" policy_on_role "${EXT_ROLE}"
expect_eq "the user's groups" "${EXT_GROUP} " user_groups "${MEMBER}"
expect_eq "the inline policy on the secret-named role" "1" inline_on_role "${EXT_ROLE}"
expect_eq "the addition group's members" "${EXT_USER} " group_users "${ADDITION_GROUP}"

echo "==> Step 3b: attach the policy and add the user BY HAND to principals no template names"
aws iam attach-role-policy --role-name "${ELSE_ROLE}" --policy-arn "${POLICY_ARN}"
aws iam add-user-to-group --group-name "${ELSE_GROUP}" --user-name "${MEMBER}"
expect_eq "SecretPolicy on the hand-attached role" "1" policy_on_role "${ELSE_ROLE}"
WANT_ROLES=$(printf '%s\n%s\n' "${EXT_ROLE}" "${ELSE_ROLE}" | sort | tr '\n' ' ')
expect_eq "the roles IAM lists for SecretPolicy" "${WANT_ROLES}" policy_roles -
WANT_BASE=$(printf '%s\n%s\n' "${EXT_GROUP}" "${ELSE_GROUP}" | sort | tr '\n' ' ')
expect_eq "the user's groups (hand-added one included)" "${WANT_BASE}" user_groups "${MEMBER}"

echo "==> Step 4 (LOAD-BEARING): update - a document change plus one ADDED principal per list"
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
UPDATE_RC=$?
set -e
if [ "${UPDATE_RC}" -ne 0 ]; then
  echo "FAIL: update deploy exited ${UPDATE_RC}; a secret-derived recorded list was not read from IAM (ManagedPolicy / User) or was refused (inline Policy / UserToGroupAddition, go-to-k/cdkd#4064)" >&2
  log_tail
  exit 1
fi
echo "    OK: update deploy exited 0"
log_holds_no_plaintext update
for marker in "cdkd detaches none of them" "cdkd removes the user from none of them"; do
  if ! grep -qF "${marker}" "${DEPLOY_LOG}"; then
    echo "FAIL: the update log has no '${marker}' warning; the secret-derived record was not read from IAM ADD-only (or the wording drifted)" >&2
    log_tail
    exit 1
  fi
done
echo "    OK: the update read the secret-derived lists from IAM, ADD-only"
for sibling in 'Attached arn:.* to role ' 'Attached inline policy .* to role '; do
  if ! grep -qE "${sibling}" "${DEPLOY_LOG}"; then
    echo "FAIL: the update log has no '${sibling}' line; its debug output is missing (or the wording drifted), so the no-detach check below would pass on nothing" >&2
    log_tail
    exit 1
  fi
done
ADD_LINES=$(grep -cE 'Added user .* to group ' "${DEPLOY_LOG}" || true)
# At least, not exactly: withRetry re-runs a whole update(), and the provider re-logs its adds.
if [ "${ADD_LINES}" -lt 3 ]; then
  echo "FAIL: the update log has ${ADD_LINES} 'Added user ... to group' line(s), want at least 3 (User arm 1 + UserToGroupAddition 2)" >&2
  log_tail
  exit 1
fi
for forbidden in 'Detached .* from (role|group|user) ' 'Removed user .* from group ' \
  'Removed inline policy .* from (role|group|user) '; do
  if grep -qE "${forbidden}" "${DEPLOY_LOG}"; then
    echo "FAIL: the update log carries a '${forbidden}' line; an update that only adds principals detached or removed one" >&2
    log_tail
    exit 1
  fi
done
echo "    OK: the update log carries no detach or removal"
for marker in "(AWS::IAM::Policy): the recorded Roles holds a secret reference the template still spells the same way" \
  "(AWS::IAM::UserToGroupAddition): the recorded Users holds a secret reference the template still spells the same way"; do
  if ! grep -qF "${marker}" "${DEPLOY_LOG}"; then
    echo "FAIL: the update log has no '${marker}' warning; the #4064 path did not run (or the wording drifted)" >&2
    log_tail
    exit 1
  fi
done
echo "    OK: the no-live-source records took the #4064 path"

echo "==> Step 5 (LOAD-BEARING): the added principals joined, the secret-named ones stayed"
expect_eq "the policy's document change landed" "logs:DescribeLogGroups logs:GetLogEvents " policy_document -
expect_eq "SecretPolicy on the ADDED role" "1" policy_on_role "${ADDED_ROLE}"
expect_eq "SecretPolicy still on the secret-named role" "1" policy_on_role "${EXT_ROLE}"
expect_eq "SecretPolicy still on the hand-attached role (ADD-only: no template names it)" "1" policy_on_role "${ELSE_ROLE}"
WANT_GROUPS=$(printf '%s\n%s\n%s\n%s\n' "${EXT_GROUP}" "${ELSE_GROUP}" "${ADDED_GROUP}" "${ADDITION_GROUP}" | sort | tr '\n' ' ')
expect_eq "the user's groups (added and addition ones joined; secret-named and hand-added ones kept, ADD-only)" "${WANT_GROUPS}" user_groups "${MEMBER}"
for needle in "${EXT_ROLE}" "${EXT_GROUP}" "${EXT_USER}"; do
  if state_holds "${needle}"; then
    echo "FAIL: the current state.json carries a secret-derived name in plaintext after the update" >&2
    exit 1
  fi
done
echo "    OK: state still holds no name"

echo "==> Step 5b (LOAD-BEARING, go-to-k/cdkd#4064): the no-live-source arms updated by record diff"
expect_eq "the inline policy's document change landed" "logs:DescribeLogGroups logs:GetLogEvents " inline_document "${EXT_ROLE}"
expect_eq "the inline policy on the ADDED role" "1" inline_on_role "${ADDED_ROLE}"
expect_eq "the inline policy still on the secret-named role" "1" inline_on_role "${EXT_ROLE}"
WANT_ADDITION=$(printf '%s\n%s\n' "${EXT_USER}" "${MEMBER}" | sort | tr '\n' ' ')
expect_eq "the addition group's members (stack user joined, secret-named user kept)" "${WANT_ADDITION}" group_users "${ADDITION_GROUP}"

echo "==> Step 6: destroy"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  log_tail
  exit 1
fi
echo "    OK: destroy exited 0"
for marker in "the recorded Roles holds a secret reference, resolved to the principals the secret names NOW" \
  "the recorded Users holds a secret reference, resolved to the users the secret names NOW"; do
  if ! grep -qF "${marker}" "${DEPLOY_LOG}"; then
    echo "FAIL: the destroy log has no '${marker}' warning; the secret-derived record was not resolved on delete (or the wording drifted)" >&2
    log_tail
    exit 1
  fi
done
# Check only the role: other destroy lines legitimately name the secret-named group and user.
if grep -qF "${EXT_ROLE}" "${DEPLOY_LOG}"; then
  echo "FAIL: the destroy log carries the secret-named role in plaintext" >&2
  exit 1
fi
echo "    OK: both records were resolved and deleted by cdkd, the role name masked"

echo "==> Step 7: assert 0 orphans from the stack"
assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "managed policy ${POLICY_ARN} still exists after destroy" \
  aws iam get-policy --policy-arn "${POLICY_ARN}"
assert_gone "IAM role ${ADDED_ROLE} still exists after destroy" \
  aws iam get-role --role-name "${ADDED_ROLE}"
assert_gone "IAM group ${ADDED_GROUP} still exists after destroy" \
  aws iam get-group --group-name "${ADDED_GROUP}"
assert_gone "IAM user ${MEMBER} still exists after destroy" \
  aws iam get-user --user-name "${MEMBER}"
assert_gone "IAM group ${ADDITION_GROUP} still exists after destroy" \
  aws iam get-group --group-name "${ADDITION_GROUP}"
echo "    OK: 0 orphans (state, policy, added role and group, user, addition group all gone)"
expect_eq "the inline policy removed from the secret-named role by cdkd's delete" "0" inline_on_role "${EXT_ROLE}"

echo "==> Step 8 (LOAD-BEARING): no surviving state version carries either name"
assert_no_plaintext_in_versions "${EXT_ROLE}" "the secret-named role"
assert_no_plaintext_in_versions "${EXT_GROUP}" "the secret-named group"
assert_no_plaintext_in_versions "${EXT_USER}" "the secret-named user"

echo "==> Step 9: remove the seeded roles, groups and secret"
aws iam delete-role --role-name "${EXT_ROLE}"
SEEDED_ROLE=0
aws iam delete-role --role-name "${ELSE_ROLE}"
SEEDED_ELSE_ROLE=0
aws iam delete-group --group-name "${EXT_GROUP}"
SEEDED_GROUP=0
aws iam delete-group --group-name "${ELSE_GROUP}"
SEEDED_ELSE_GROUP=0
aws iam delete-user --user-name "${EXT_USER}"
SEEDED_USER=0
aws secretsmanager delete-secret --region "${REGION}" --secret-id "${SDP_SECRET_NAME}" \
  --force-delete-without-recovery >/dev/null
SEEDED_SECRET=0
assert_gone "the seeded secret-named role still exists" aws iam get-role --role-name "${EXT_ROLE}"
assert_gone "the seeded secret-named group still exists" aws iam get-group --group-name "${EXT_GROUP}"
assert_gone "the seeded hand-attached role still exists" aws iam get-role --role-name "${ELSE_ROLE}"
assert_gone "the seeded hand-added group still exists" aws iam get-group --group-name "${ELSE_GROUP}"
assert_gone "the seeded secret-named user still exists" aws iam get-user --user-name "${EXT_USER}"
echo "    OK: seeded principals and secret removed"

trap - EXIT INT TERM
rm -f "${DEPLOY_LOG}" 2>/dev/null || true

echo "==> Step 10: sweep every object version under the stack's state prefix"
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"
echo ""
echo "==> iam-secret-derived-principals test passed: the secret-derived lists were read from IAM ADD-only (ManagedPolicy / User) or with the unchanged reference dropped from the recorded side (inline Policy / UserToGroupAddition), the added principals joined, the secret-named ones stayed, destroy clean, no plaintext in any state version"
