#!/usr/bin/env bash
set -euo pipefail

# The `aws` guard matters: without a description, the shell's "command not found" would match the
# not-found signature and pass.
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
assert_gone_eventually() { # usage: assert_gone_eventually "<desc>" aws iam get-policy ...
  local desc="$1"; shift
  for _ in $(seq 1 30); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 30 probes over ~150s)" >&2
  exit 1
}
present_eventually() { # usage: present_eventually aws iam get-policy ...  (0 = present)
  for _ in $(seq 1 12); do
    if ! gone_probe "$@"; then
      return 0
    fi
    sleep 5
  done
  return 1
}

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdAccessKeyCloudMapFixForwardOrphan"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/access-key-cloudmap-fix-forward-orphan"
CLI="node ${REPO_ROOT}/dist/cli.js"

# Source by absolute path before the `cd` below, so the first `cleanup` already has it.
. "${REPO_ROOT}/tests/integration/s3-versions.sh"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

# Names must match those set in lib/access-key-cloudmap-fix-forward-orphan-stack.ts.
BASE_USER="cdkd-akcfo-base-user"
NAMESPACE="cdkd-akcfo-ns"
SERVICE_A="cdkd-akcfo-svc-a"
SERVICE_A_B="cdkd-akcfo-svc-a-b"

DENY_ROLE="${STACK}-no-wire"
DENY_POLICY_NAME="create-without-wiring"
DENY_ROLE_CREATED=""
# Armed only after preconditions pass: before that, these resources may belong to another run and
# must not be deleted.
CLEANUP_ARMED=""
LOG_DIR="$(mktemp -d)"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

user_key_ids() {
  local out
  out="$(aws iam list-access-keys --user-name "${BASE_USER}" \
    --query 'AccessKeyMetadata[].AccessKeyId' --output text)" || return 1
  [ "${out}" = "None" ] && out=""
  printf '%s' "${out}" | tr '\t' ' '
}
key_listed() { # usage: key_listed <access key id>  (0 = listed on BASE_USER)
  local ids
  ids="$(user_key_ids)" || { echo "[verify] FAIL: ListAccessKeys on ${BASE_USER} failed" >&2; exit 1; }
  case " ${ids} " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}
namespace_id() {
  local out
  out="$(aws servicediscovery list-namespaces \
    --query "Namespaces[?Name=='${NAMESPACE}'].Id" --output text)" || return 1
  [ "${out}" = "None" ] && out=""
  printf '%s' "${out}"
}

delete_user_keys() { ( # usage: delete_user_keys  (best-effort)
  set +eu
  for k in $(aws iam list-access-keys --user-name "${BASE_USER}" --query 'AccessKeyMetadata[].AccessKeyId' --output text 2>/dev/null); do
    aws iam delete-access-key --user-name "${BASE_USER}" --access-key-id "${k}" >/dev/null 2>&1
  done
  true
); }
delete_namespace_services() { ( # usage: delete_namespace_services <namespace id>  (best-effort)
  set +eu
  [ -n "$1" ] || exit 0
  for s in $(aws servicediscovery list-services --filters "Name=NAMESPACE_ID,Values=$1,Condition=EQ" --query 'Services[].Id' --output text 2>/dev/null); do
    aws servicediscovery delete-service --id "${s}" >/dev/null 2>&1
  done
  true
); }
delete_deny_role() { ( # usage: delete_deny_role
  set +eu
  aws iam delete-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" >/dev/null 2>&1
  aws iam delete-role --role-name "${DENY_ROLE}" >/dev/null 2>&1
  true
); }

cleanup() {
  rc=$?
  set +eu
  rm -rf "${LOG_DIR}"
  if [ -n "${DENY_ROLE_CREATED}" ]; then
    delete_deny_role
    for _ in $(seq 1 12); do
      if ( gone_probe aws iam get-role --role-name "${DENY_ROLE}" ); then break; fi
      sleep 5
    done
    if ! ( gone_probe aws iam get-role --role-name "${DENY_ROLE}" ); then
      echo "[verify] WARN: role ${DENY_ROLE} could not be confirmed deleted; delete it by hand" >&2
    fi
  fi
  if [ "${rc}" -ne 0 ] && [ -n "${CLEANUP_ARMED}" ]; then
    echo "[verify] FAIL (exit ${rc}) -- attempting cleanup"
    # Orphans first: no state record holds them, and an orphan service blocks the namespace
    # delete.
    delete_user_keys
    NS_CLEAN="$(namespace_id 2>/dev/null)"
    delete_namespace_services "${NS_CLEAN}"
    # Destroy from the fixture dir, or a failure before the script's `cd` synthesizes the app in
    # the caller's cwd.
    (cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
    NS_CLEAN="$(namespace_id 2>/dev/null)"
    if [ -n "${NS_CLEAN}" ]; then
      delete_namespace_services "${NS_CLEAN}"
      aws servicediscovery delete-namespace --id "${NS_CLEAN}" >/dev/null 2>&1
    fi
    delete_user_keys
    aws iam delete-user --user-name "${BASE_USER}" >/dev/null 2>&1
    for _ in $(seq 1 24); do
      if [ -z "$(namespace_id 2>/dev/null)" ] && ( gone_probe aws iam get-user --user-name "${BASE_USER}" ); then break; fi
      sleep 5
    done
    [ -z "$(namespace_id 2>/dev/null)" ] \
      || echo "[verify] WARN: namespace ${NAMESPACE} could not be confirmed deleted; delete its services and it by hand" >&2
    ( gone_probe aws iam get-user --user-name "${BASE_USER}" ) \
      || echo "[verify] WARN: user ${BASE_USER} could not be confirmed deleted; delete its access keys and it by hand" >&2
  elif [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) before the preconditions passed -- nothing of this run to clean up"
  fi
  # Noncurrent only: after a failure the live state.json may be the only record of what still
  # exists.
  if [ -n "${CLEANUP_ARMED}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent
  fi
  exit "${rc}"
}
trap cleanup EXIT
# Drop the EXIT trap first, or the handler's `exit` runs cleanup twice.
trap 'trap - EXIT; (exit 130); cleanup; exit 130' INT
trap 'trap - EXIT; (exit 143); cleanup; exit 143' TERM

echo "[verify] step 0: install + build cdkd, install fixture deps"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  npm install
fi

if HEAD_PRE="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" 2>&1)"; then
  echo "[verify] FAIL: a state record for ${STACK} already exists at ${STATE_KEY} (left by an earlier run); destroy it first" >&2
  exit 1
elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${HEAD_PRE}"; then
  echo "[verify] FAIL: pre-probe of the state record undetermined: ${HEAD_PRE}" >&2
  exit 1
fi
if HEAD_PRE="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" 2>&1)"; then
  echo "[verify] FAIL: a rollback journal for ${STACK} already exists at ${JOURNAL_KEY} (left by an earlier run); delete what it records, then the journal (aws s3 rm s3://${STATE_BUCKET}/${JOURNAL_KEY}), first" >&2
  exit 1
elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${HEAD_PRE}"; then
  echo "[verify] FAIL: pre-probe of the rollback journal undetermined: ${HEAD_PRE}" >&2
  exit 1
fi
assert_gone "precondition: user ${BASE_USER} already exists (left by an earlier run); delete its access keys and it first" \
  aws iam get-user --user-name "${BASE_USER}"
NS_PRE="$(namespace_id)" || { echo "[verify] FAIL: precondition -- ListNamespaces failed" >&2; exit 1; }
if [ -n "${NS_PRE}" ]; then
  echo "[verify] FAIL: precondition: namespace ${NAMESPACE} already exists as ${NS_PRE} (left by an earlier run); delete its services and it first" >&2
  exit 1
fi
assert_gone "precondition: role ${DENY_ROLE} already exists (left by an earlier run); delete it first" \
  aws iam get-role --role-name "${DENY_ROLE}"
CLEANUP_ARMED=1

echo "[verify] step 1: baseline deploy (BaseUser, BaseNamespace)"
env -u WITH_ORPHANS -u ORPHAN_FIX_FORWARD ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
if ! present_eventually aws iam get-user --user-name "${BASE_USER}"; then
  echo "[verify] FAIL: ${BASE_USER} does not read back after step 1" >&2
  exit 1
fi
STATE_1="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
NS_ID="$(printf '%s' "${STATE_1}" | jq -r '.resources.BaseNamespace.physicalId // empty')"
if [ -z "${NS_ID}" ] || [ "$(namespace_id)" != "${NS_ID}" ]; then
  echo "[verify] FAIL: state records BaseNamespace as '${NS_ID}', but ListNamespaces names ${NAMESPACE} '$(namespace_id)'" >&2
  exit 1
fi
# The only real-AWS check of the namespace id form `isSameResource` accepts.
if ! grep -qE '^ns-[a-z0-9]{16}$' <<<"${NS_ID}"; then
  echo "[verify] FAIL: Cloud Map names ${NAMESPACE} '${NS_ID}', which is not the ns- plus 16 lowercase alphanumerics form isSameResource accepts" >&2
  exit 1
fi
KEYS_1="$(user_key_ids)" || { echo "[verify] FAIL: ListAccessKeys on ${BASE_USER} failed after step 1" >&2; exit 1; }
if [ -n "${KEYS_1}" ]; then
  echo "[verify] FAIL: ${BASE_USER} holds access keys (${KEYS_1}) after the baseline deploy (expected none)" >&2
  exit 1
fi

echo "[verify] step 2: a role that may create an access key or a service but neither wire nor delete it"
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# UpdateAccessKey stays implicitly denied (retried), UpdateServiceAttributes explicitly (fails
# fast), so ServiceA fails first. sts:AssumeRole is denied.
DENY_POLICY="$(node -e 'const [bucket,stack,acct]=process.argv.slice(1);const user=`arn:aws:iam::${acct}:user/cdkd-akcfo-*`;process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],Resource:`arn:aws:s3:::${bucket}`},{Effect:"Allow",Action:["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],Resource:`arn:aws:s3:::${bucket}/cdkd/${stack}/*`},{Effect:"Allow",Action:["iam:CreateAccessKey","iam:ListAccessKeys","iam:GetAccessKeyLastUsed","iam:GetUser","iam:ListUserPolicies","iam:ListAttachedUserPolicies","iam:ListUserTags","iam:ListGroupsForUser"],Resource:user},{Effect:"Allow",Action:["servicediscovery:CreateService","servicediscovery:GetService","servicediscovery:GetNamespace","servicediscovery:GetOperation","servicediscovery:GetServiceAttributes","servicediscovery:ListNamespaces","servicediscovery:ListServices","servicediscovery:ListTagsForResource"],Resource:"*"},{Effect:"Allow",Action:["ssm:GetParameter","ssm:GetParameters"],Resource:`arn:aws:ssm:*:${acct}:parameter/cdk-bootstrap/*`},{Effect:"Allow",Action:["kms:Decrypt","kms:GenerateDataKey"],Resource:`arn:aws:kms:*:${acct}:key/*`,Condition:{StringLike:{"kms:ViaService":"s3.*.amazonaws.com"}}},{Effect:"Allow",Action:["cloudformation:Describe*","cloudformation:List*","iam:ListPolicies","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Deny",Action:["iam:DeleteAccessKey","iam:DeleteUser","iam:PassRole"],Resource:user},{Effect:"Deny",Action:["servicediscovery:UpdateServiceAttributes","servicediscovery:DeleteServiceAttributes","servicediscovery:DeleteService","servicediscovery:DeleteNamespace"],Resource:"*"},{Effect:"Deny",Action:"sts:AssumeRole",Resource:"*"}]}))' "${STATE_BUCKET}" "${STACK}" "${ACCOUNT_ID}")"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=access-key-cloudmap-fix-forward-orphan >/dev/null
DENY_ROLE_CREATED=1
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
DENY_CREDS=""
assume_err=""
for _ in $(seq 1 24); do
  # Only stderr goes to the log; stdout holds live credentials and stays in the variable.
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-access-key-cloudmap-fix-forward \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>"${LOG_DIR}/assume-err")"; then
    break
  fi
  DENY_CREDS=""
  assume_err="$(tail -3 "${LOG_DIR}/assume-err" 2>/dev/null || true)"
  sleep 5
done
if [ -z "${DENY_CREDS}" ]; then
  echo "[verify] FAIL: precondition -- could not assume ${DENY_ROLE} within 2 minutes (last answer: ${assume_err:-<none>})" >&2
  exit 1
fi
# Not a here-string: bash 3.2 backs it with a temp file, and these are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# A profile would override the key variables and CDKD_ROLE_ARN would AssumeRole (denied). Export
# in a subshell to keep keys out of argv.
as_deny_role() {
  (
    unset AWS_PROFILE AWS_DEFAULT_PROFILE CDKD_ROLE_ARN
    export AWS_ACCESS_KEY_ID="${DENY_AK}" AWS_SECRET_ACCESS_KEY="${DENY_SK}" AWS_SESSION_TOKEN="${DENY_ST}"
    exec "$@"
  )
}
DENY_ARN=""
deny_id_err=""
for _ in $(seq 1 24); do
  if DENY_ARN="$(as_deny_role aws sts get-caller-identity --query Arn --output text 2>"${LOG_DIR}/id-err")"; then
    break
  fi
  DENY_ARN=""
  deny_id_err="$(cat "${LOG_DIR}/id-err" 2>/dev/null || true)"
  sleep 5
done
if [ -z "${DENY_ARN}" ]; then
  echo "[verify] FAIL: precondition -- STS never accepted ${DENY_ROLE}'s credentials within 2 minutes (last answer: ${deny_id_err})" >&2
  exit 1
fi
case "${DENY_ARN}" in
  *":assumed-role/${DENY_ROLE}/"*) ;;
  *)
    echo "[verify] FAIL: precondition -- the role's commands run as '${DENY_ARN}', not ${DENY_ROLE}" >&2
    exit 1
    ;;
esac
# Wait for the EXPLICIT denies: before the policy propagates all is implicitly denied. The probes
# are safe: nothing allows these deletes.
deny_binds() { # usage: deny_binds <desc> aws ...  (exits on an allowed call or a deny that never binds)
  local desc="$1" out=""
  shift
  for _ in $(seq 1 24); do
    if out="$(as_deny_role "$@" 2>&1)"; then
      echo "[verify] FAIL: precondition -- ${DENY_ROLE} was ALLOWED to ${desc} (its policy must refuse it)" >&2
      exit 1
    elif grep -qi 'explicit deny' <<<"${out}"; then
      return 0
    fi
    sleep 5
  done
  echo "[verify] FAIL: precondition -- ${DENY_ROLE}'s explicit deny on ${desc} never bound within 2 minutes (last answer: ${out:-<allowed>})" >&2
  exit 1
}
deny_binds "delete ${BASE_USER}" aws iam delete-user --user-name "${BASE_USER}"
deny_binds "delete namespace ${NS_ID}" aws servicediscovery delete-namespace --id "${NS_ID}"
ALLOW_PROBE=""
for _ in $(seq 1 24); do
  if ALLOW_PROBE="$(as_deny_role aws iam get-user --user-name "${BASE_USER}" \
    --query 'User.UserName' --output text 2>&1)" && [ "${ALLOW_PROBE}" = "${BASE_USER}" ] \
    && [ "$(as_deny_role aws servicediscovery get-namespace --id "${NS_ID}" --query 'Namespace.Id' --output text 2>&1)" = "${NS_ID}" ]; then
    break
  fi
  ALLOW_PROBE=""
  sleep 5
done
if [ -z "${ALLOW_PROBE}" ]; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE} could not GetUser ${BASE_USER} and GetNamespace ${NS_ID} within 2 minutes" >&2
  exit 1
fi

echo "[verify] step 2: --no-rollback deploy as ${DENY_ROLE}: each orphan CREATE fails after AWS made the key or service"
set +e
as_deny_role env -u ORPHAN_FIX_FORWARD WITH_ORPHANS=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/inject.log" 2>&1
INJECT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/inject.log" || true
# Keep the role flagged until confirmed gone, so cleanup retries the delete.
unset DENY_AK DENY_SK DENY_ST
delete_deny_role
for _ in $(seq 1 12); do
  if gone_probe aws iam get-role --role-name "${DENY_ROLE}"; then break; fi
  sleep 5
done
assert_gone "role ${DENY_ROLE} still exists a minute after its delete" aws iam get-role --role-name "${DENY_ROLE}"
DENY_ROLE_CREATED=""
if [ "${INJECT_RC}" -eq 0 ]; then
  echo "[verify] FAIL: the --no-rollback deploy as ${DENY_ROLE} unexpectedly SUCCEEDED" >&2
  exit 1
fi
INJECT_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/inject.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF "Failed to clean up partially-created IAM access key KeyA" <<<"${INJECT_FLAT}"; then
  echo "[verify] FAIL: the step-2 deploy did not report KeyA's refused cleanup (output above)" >&2
  exit 1
fi
if ! grep -qF "Failed to clean up partially-created ServiceDiscovery Service ServiceA" <<<"${INJECT_FLAT}"; then
  echo "[verify] FAIL: the step-2 deploy did not report ServiceA's refused cleanup (output above)" >&2
  exit 1
fi
STATE_2="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
for lid in KeyA ServiceA; do
  if [ "$(printf '%s' "${STATE_2}" | jq --arg l "${lid}" '.resources | has($l)')" != "false" ]; then
    echo "[verify] FAIL: state records ${lid} after step 2 (expected no record for a CREATE that threw)" >&2
    exit 1
  fi
done
JOURNAL_2="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
journaled_id() { # usage: journaled_id <logicalId>  -> the proven orphan's physical id (sdk), or fails
  local op
  op="$(printf '%s' "${JOURNAL_2}" | jq -c --arg l "$1" '[.segments[-1].failedOperations[]? | select(.logicalId == $l)] | first // empty')" || return 1
  if [ -z "${op}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')" != "true" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.provisionedBy // "<absent>"')" != "sdk" ]; then
    echo "[verify] FAIL: the journal does not carry $1 as a proven orphan via sdk after step 2 (op: ${op:-<none>})" >&2
    return 1
  fi
  printf '%s' "${op}" | jq -r '.physicalId // empty'
}
KEY_J="$(journaled_id KeyA)" || exit 1
SRV_J="$(journaled_id ServiceA)" || exit 1
case "${KEY_J}" in
  AKIA????????????????) ;;
  *) echo "[verify] FAIL: the journal records KeyA as '${KEY_J}' (expected an AKIA access key id)" >&2; exit 1 ;;
esac
case "${SRV_J}" in
  srv-*) ;;
  *) echo "[verify] FAIL: the journal records ServiceA as '${SRV_J}' (expected a srv- service id)" >&2; exit 1 ;;
esac
KEY_J_STATUS="$(aws iam list-access-keys --user-name "${BASE_USER}" \
  --query "AccessKeyMetadata[?AccessKeyId=='${KEY_J}'].Status" --output text)"
if [ "${KEY_J_STATUS}" != "Active" ]; then
  echo "[verify] FAIL: the journaled key ${KEY_J} reads as '${KEY_J_STATUS}' on ${BASE_USER} after step 2 (expected Active: listed, its Inactive update refused)" >&2
  exit 1
fi
SRV_J_READ="$(aws servicediscovery get-service --id "${SRV_J}" --query '[Service.Name,Service.NamespaceId]' --output text | tr '\t' ' ')"
if [ "${SRV_J_READ}" != "${SERVICE_A} ${NS_ID}" ]; then
  echo "[verify] FAIL: the journaled service ${SRV_J} reads as '${SRV_J_READ}' (expected '${SERVICE_A} ${NS_ID}')" >&2
  exit 1
fi
SRV_J_ATTRS="$(aws servicediscovery get-service-attributes --service-id "${SRV_J}" \
  --query 'length(ServiceAttributes.Attributes || `{}`)' --output text 2>&1)" || SRV_J_ATTRS="<read failed: ${SRV_J_ATTRS}>"
if [ "${SRV_J_ATTRS}" != "0" ]; then
  echo "[verify] WARN: the journaled service ${SRV_J} carries attributes (${SRV_J_ATTRS}); its CREATE was expected to fail on UpdateServiceAttributes" >&2
fi
echo "[verify] step 2 ok: access key ${KEY_J} and service ${SRV_J} are in AWS, journaled as proven orphans, with no state record"

EVENT_KEYS_2="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${STATE_PREFIX}deployments/" --output json \
  | jq -r '.Contents // [] | .[].Key | select(endswith(".jsonl"))')"
# Keep inside LOG_DIR, which `cleanup` removes: the file holds AWS error text.
FAILED_2="${LOG_DIR}/failed-events-2.jsonl"
: > "${FAILED_2}"
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" - --quiet \
    | jq -c 'select(.eventType == "RESOURCE_FAILED")' >> "${FAILED_2}"
done <<< "${EVENT_KEYS_2}"
SRV_FAILED_MSG="$(jq -r 'select(.logicalId == "ServiceA") | .error.message // empty' "${FAILED_2}" \
  | grep -F "service discovery service ServiceA" | tail -n 1 || true)"
# Never print the account id or deny role name on FAIL.
SRV_FAILED_SHOWN="$(printf '%s' "${SRV_FAILED_MSG}" | sed -e "s/${ACCOUNT_ID}/<account>/g" -e "s/${DENY_ROLE}/<deny-role>/g")"
if [ -z "${SRV_FAILED_MSG}" ]; then
  echo "[verify] FAIL: no RESOURCE_FAILED event for ServiceA carries its provider wrap ('... service discovery service ServiceA') under s3://${STATE_BUCKET}/${STATE_PREFIX}deployments/ after step 2: the premise (ServiceA's explicitly denied UpdateServiceAttributes fails it first) no longer holds, and the #2319 checks below would pass for free. ServiceA's RESOURCE_FAILED messages:" >&2
  jq -r 'select(.logicalId == "ServiceA") | .error.message // "<no message>"' "${FAILED_2}" \
    | sed -e "s/${ACCOUNT_ID}/<account>/g" -e "s/${DENY_ROLE}/<deny-role>/g" -e 's/^/  /' >&2
  rm -f "${FAILED_2}"
  exit 1
fi
rm -f "${FAILED_2}"
if ! grep -qE "Failed to create service discovery service ServiceA: [A-Za-z0-9]+\. Re-run with [-][-]verbose for AWS's own message\." <<<"${SRV_FAILED_MSG}"; then
  echo "[verify] FAIL: ServiceA's RESOURCE_FAILED message is not 'Failed to create service discovery service ServiceA: <ErrorClass> plus the verbose-mode pointer' (#2319); observed: ${SRV_FAILED_SHOWN}" >&2
  exit 1
fi
if grep -qF "${ACCOUNT_ID}" <<<"${SRV_FAILED_MSG}" \
  || grep -qiF "not authorized" <<<"${SRV_FAILED_MSG}" \
  || grep -qF "${DENY_ROLE}" <<<"${SRV_FAILED_MSG}"; then
  echo "[verify] FAIL: ServiceA's RESOURCE_FAILED message quotes AWS's text (account id, deny role or 'not authorized') (#2319); observed: ${SRV_FAILED_SHOWN}" >&2
  exit 1
fi
echo "[verify] step 2 ok: ServiceA's RESOURCE_FAILED event names the AWS failure by its class, with no account id or AWS text"

echo "[verify] step 2b: the keys the journal does not name are deleted (go-to-k/cdkd#4945)"
# An extra key would fill the 2-key quota that the fix-forward's CREATE needs.
KEYS_2="$(user_key_ids)" || { echo "[verify] FAIL: ListAccessKeys on ${BASE_USER} failed after step 2" >&2; exit 1; }
for k in ${KEYS_2}; do
  if [ "${k}" != "${KEY_J}" ]; then
    echo "[verify] NOTE: deleting ${k}, which step 2 minted but the journal does not name (go-to-k/cdkd#4945)"
    aws iam delete-access-key --user-name "${BASE_USER}" --access-key-id "${k}"
  fi
done
KEYS_2B=""
for _ in $(seq 1 12); do
  KEYS_2B="$(user_key_ids)" || { echo "[verify] FAIL: ListAccessKeys on ${BASE_USER} failed in step 2b" >&2; exit 1; }
  if [ "${KEYS_2B}" = "${KEY_J}" ]; then break; fi
  sleep 5
done
if [ "${KEYS_2B}" != "${KEY_J}" ]; then
  echo "[verify] FAIL: ${BASE_USER} holds keys '${KEYS_2B}' after step 2b (expected the journaled ${KEY_J} alone)" >&2
  exit 1
fi

echo "[verify] step 3: the fix-forward (same logical ids, the key Active, the service as -b)"
set +e
env WITH_ORPHANS=true ORPHAN_FIX_FORWARD=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/fix-forward.log" 2>&1
FF_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/fix-forward.log" || true
FF_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/fix-forward.log" | tr '\n' ' ' | tr -s ' ')"
kept_hint() { # usage: kept_hint <logicalId> <type>
  if grep -qF "$1 ($2), which a failed deploy" <<<"${FF_FLAT}"; then
    echo "[verify] WARN: $1 was kept with a keep warning (output above): isSameResource answered unknown. If the provider has isSameResource, IAM's or Cloud Map's eventual consistency most likely hid the just-created record resource from the settle's read; re-run before reading this as a regression" >&2
  fi
}
if [ "${FF_RC}" -ne 0 ]; then
  kept_hint KeyA AWS::IAM::AccessKey
  kept_hint ServiceA AWS::ServiceDiscovery::Service
  echo "[verify] FAIL: the fix-forward deploy exited ${FF_RC} (expected 0: the earlier KeyA and ServiceA are proven other resources and deleted -- output above)" >&2
  exit 1
fi
KEY_J_GONE=""
for _ in $(seq 1 30); do
  if ! key_listed "${KEY_J}"; then
    KEY_J_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${KEY_J_GONE}" ]; then
  echo "[verify] FAIL: the earlier attempt's access key ${KEY_J} is still on ${BASE_USER} after the fix-forward deploy (go-to-k/cdkd#4606) (still listed after 30 probes over ~150s)" >&2
  exit 1
fi
assert_gone_eventually "the earlier attempt's service ${SRV_J} still exists after the fix-forward deploy (go-to-k/cdkd#4606)" \
  aws servicediscovery get-service --id "${SRV_J}"
assert_gone "the fix-forward kept the rollback journal (expected it removed: both orphans deleted)" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
STATE_3="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
record_id() { # usage: record_id <logicalId>  -> its physical id via sdk, or fails
  local pid by
  pid="$(printf '%s' "${STATE_3}" | jq -r --arg l "$1" '.resources[$l].physicalId // "<absent>"')" || return 1
  by="$(printf '%s' "${STATE_3}" | jq -r --arg l "$1" '.resources[$l].provisionedBy // "<absent>"')" || return 1
  if [ "${by}" != "sdk" ] || [ "${pid}" = "<absent>" ]; then
    echo "[verify] FAIL: state records $1 as ${pid} via ${by} (expected a physical id via sdk, where isSameResource lives)" >&2
    return 1
  fi
  printf '%s' "${pid}"
}
KEY_B="$(record_id KeyA)" || exit 1
SRV_B="$(record_id ServiceA)" || exit 1
if [ "${KEY_B}" = "${KEY_J}" ] || [ "${SRV_B}" = "${SRV_J}" ]; then
  echo "[verify] FAIL: state records KeyA as ${KEY_B} and ServiceA as ${SRV_B}, the journaled ids (expected the fix-forward's new key and service)" >&2
  exit 1
fi
KEYS_3="$(user_key_ids)" || { echo "[verify] FAIL: ListAccessKeys on ${BASE_USER} failed after step 3" >&2; exit 1; }
if [ "${KEYS_3}" != "${KEY_B}" ]; then
  echo "[verify] FAIL: ${BASE_USER} holds keys '${KEYS_3}' after the fix-forward (expected the record's ${KEY_B} alone)" >&2
  exit 1
fi
SRV_B_NAME="$(aws servicediscovery get-service --id "${SRV_B}" --query 'Service.Name' --output text)"
if [ "${SRV_B_NAME}" != "${SERVICE_A_B}" ]; then
  echo "[verify] FAIL: the record's service ${SRV_B} reads as '${SRV_B_NAME}' (expected ${SERVICE_A_B}: the settle must not delete the record's service)" >&2
  exit 1
fi
for pair in "KeyA AWS::IAM::AccessKey" "ServiceA AWS::ServiceDiscovery::Service"; do
  set -- ${pair}
  if ! grep -qF "deleting partially-created $1 ($2)" <<<"${FF_FLAT}"; then
    echo "[verify] FAIL: the fix-forward deploy did not delete the earlier attempt's $1 (no 'deleting partially-created $1 ($2)' in the output above)" >&2
    exit 1
  fi
  if grep -qF "$1 ($2), which a failed deploy" <<<"${FF_FLAT}"; then
    echo "[verify] FAIL: the fix-forward deploy still warned about the earlier $1 instead of deleting it (output above)" >&2
    exit 1
  fi
done
set --
echo "[verify] step 3 ok: the fix-forward deleted ${KEY_J} and ${SRV_J}, and the records hold ${KEY_B} and ${SRV_B} (rc=${FF_RC})"

echo "[verify] step 4: destroy"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
assert_gone_eventually "user ${BASE_USER} still exists after destroy" \
  aws iam get-user --user-name "${BASE_USER}"
assert_gone_eventually "service ${SRV_B} still exists after destroy" \
  aws servicediscovery get-service --id "${SRV_B}"
assert_gone_eventually "service ${SRV_J} still exists after destroy" \
  aws servicediscovery get-service --id "${SRV_J}"
assert_gone_eventually "namespace ${NS_ID} still exists after destroy" \
  aws servicediscovery get-namespace --id "${NS_ID}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "role ${DENY_ROLE} still exists after the run" \
  aws iam get-role --role-name "${DENY_ROLE}"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "access-key-cloudmap-fix-forward-orphan state teardown"

echo "[verify] PASS -- the fix-forward deleted the earlier failed CREATE's IAM access key and Cloud Map service (go-to-k/cdkd#4606)"
