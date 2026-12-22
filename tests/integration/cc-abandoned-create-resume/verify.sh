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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdCcAbandonedCreateResume"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/cc-abandoned-create-resume"
CLI="node ${REPO_ROOT}/dist/cli.js"

. "${REPO_ROOT}/tests/integration/s3-versions.sh"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

PL_NAME="cdkd-ccacr"
PL_NAME_2="cdkd-ccacr-2"
LOGICAL_ID="PrefixList"
LOGICAL_ID_2="PrefixList2"
RESOURCE_TYPE="AWS::EC2::PrefixList"
SCHED_GROUP="cdkd-ccacr-sg"
LOGICAL_ID_SCHED="ScheduleGroup"
SCHED_TYPE="AWS::Scheduler::ScheduleGroup"
# This run's own, so the sweep cannot match another run's gateway.
TGW_NAME="cdkd-ccacr-tgw-$$-$(date +%s)"
LOGICAL_ID_TGW="Gateway"
TGW_TYPE="AWS::EC2::TransitGateway"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"

DENY_ROLE="${STACK}-no-status"
DENY_POLICY_NAME="create-without-status-read"
DENY_ROLE_CREATED=""
PL_A=""
PL_C=""
PL_D=""
# Armed only after the preconditions pass: before that, a failure-path delete could tear down
# another run's resources.
CLEANUP_ARMED=""
LOG_DIR="$(mktemp -d)"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# Pass only this script's literal names: the matches get deleted.
named_prefix_lists() { # usage: named_prefix_lists <name>[,<name>...]
  aws ec2 describe-managed-prefix-lists --region "${REGION}" \
    --filters "Name=prefix-list-name,Values=$1" \
    --query "PrefixLists[?State!='delete-complete'].PrefixListId" --output text
}
pl_state() { # usage: pl_state <pl-id>  (EC2's State for the list)
  aws ec2 describe-managed-prefix-lists --region "${REGION}" --prefix-list-ids "$1" \
    --query 'PrefixLists[0].State' --output text
}
# EC2 reports a deleted list as `delete-complete` for a while before answering NotFound: either is
# gone.
assert_pl_gone_eventually() { # usage: assert_pl_gone_eventually "<desc>" <pl-id>
  local desc="$1" id="$2" st
  for _ in $(seq 1 30); do
    if gone_probe aws ec2 describe-managed-prefix-lists --region "${REGION}" --prefix-list-ids "${id}"; then
      return 0
    fi
    st="$(pl_state "${id}")" || { echo "[verify] FAIL: could not read ${id}'s state" >&2; exit 1; }
    if [ "${st}" = "delete-complete" ]; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 30 probes over ~150s)" >&2
  exit 1
}
assert_pl_live() { # usage: assert_pl_live "<step>" <pl-id> "<why>"
  local st
  st="$(pl_state "$2")" || { echo "[verify] FAIL: $1 -- could not read $2's state" >&2; exit 1; }
  if [ "${st}" != "create-complete" ]; then
    echo "[verify] FAIL: $1 -- $2 reads '${st}' in EC2 (expected create-complete: $3)" >&2
    exit 1
  fi
}
delete_pl() { ( # usage: delete_pl <pl-id>  (best-effort)
  set +eu
  case "$1" in
    pl-?*) aws ec2 delete-managed-prefix-list --prefix-list-id "$1" --region "${REGION}" >/dev/null 2>&1 ;;
    *) echo "[verify] WARN: teardown sweep refused: '$1' is not a prefix-list id" >&2 ;;
  esac
  true
); }
delete_sched_group() { ( # usage: delete_sched_group  (best-effort; this script's literal name only)
  set +eu
  aws scheduler delete-schedule-group --name "${SCHED_GROUP}" --region "${REGION}" >/dev/null 2>&1
  true
); }
live_tgws() { # usage: live_tgws [name-filter]  (default: this run's own name; those matches get deleted)
  aws ec2 describe-transit-gateways --region "${REGION}" \
    --filters "Name=tag:Name,Values=${1:-${TGW_NAME}}" "Name=state,Values=pending,available,modifying" \
    --query 'TransitGateways[].TransitGatewayId' --output text
}
delete_tgw() { ( # usage: delete_tgw <tgw-id>  (best-effort; EC2 refuses it while pending)
  set +eu
  case "$1" in
    tgw-?*) ;;
    *) echo "[verify] WARN: teardown sweep refused: '$1' is not a transit gateway id" >&2; exit 0 ;;
  esac
  for _ in $(seq 1 30); do
    aws ec2 delete-transit-gateway --transit-gateway-id "$1" --region "${REGION}" >/dev/null 2>&1 && exit 0
    sleep 10
  done
  echo "[verify] WARN: transit gateway $1 could not be deleted; delete it by hand" >&2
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
    # Run from the fixture directory, else a failure before the script's `cd` synthesizes the
    # caller's cwd app.
    (cd "${TEST_DIR}" && CCACR_SECOND=true CCACR_SG=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
    leftover="$(named_prefix_lists "${PL_NAME},${PL_NAME_2},${PL_NAME}-f" 2>/dev/null)"
    for id in ${PL_A} ${PL_C} ${PL_D} ${leftover}; do
      delete_pl "${id}"
    done
    delete_sched_group
    leftover="$(live_tgws)" || echo "[verify] WARN: could not list transit gateways; check by hand that ${TGW_NAME} is gone" >&2
    for id in ${leftover}; do
      delete_tgw "${id}"
    done
    sleep 10
    leftover="$(named_prefix_lists "${PL_NAME},${PL_NAME_2}" 2>&1)" || leftover="<describe failed: ${leftover}>"
    if [ -n "${leftover}" ]; then
      echo "[verify] WARN: prefix list(s) ${leftover} (${PL_NAME} / ${PL_NAME_2}) could not be confirmed deleted; delete them by hand" >&2
    fi
    if ! ( gone_probe aws scheduler get-schedule-group --name "${SCHED_GROUP}" --region "${REGION}" ); then
      echo "[verify] WARN: schedule group ${SCHED_GROUP} could not be confirmed deleted; delete it by hand" >&2
    fi
  elif [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) before the preconditions passed -- nothing of this run to clean up"
  fi
  # NONCURRENT only: after a failure, a live state.json may be the only record of what is still
  # standing.
  if [ -n "${CLEANUP_ARMED}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent
  fi
  exit "${rc}"
}
trap cleanup EXIT
# Drop the EXIT trap first, or the handler's own `exit` runs cleanup a second time.
trap 'trap - EXIT; (exit 130); cleanup; exit 130' INT
trap 'trap - EXIT; (exit 143); cleanup; exit 143' TERM

echo "[verify] step 0: install + build cdkd, install fixture deps"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  npm install
fi

for key in "${STATE_KEY}" "${JOURNAL_KEY}"; do
  if HEAD_PRE="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" 2>&1)"; then
    echo "[verify] FAIL: s3://${STATE_BUCKET}/${key} already exists (left by an earlier run); destroy ${STACK} first" >&2
    exit 1
  elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${HEAD_PRE}"; then
    echo "[verify] FAIL: pre-probe of s3://${STATE_BUCKET}/${key} undetermined: ${HEAD_PRE}" >&2
    exit 1
  fi
done
PRE_LISTS="$(named_prefix_lists "${PL_NAME},${PL_NAME_2}")"
if [ -n "${PRE_LISTS}" ]; then
  echo "[verify] FAIL: precondition -- prefix list(s) ${PRE_LISTS} named ${PL_NAME} / ${PL_NAME_2} already exist (left by an earlier run); delete them first" >&2
  exit 1
fi
assert_gone "precondition: role ${DENY_ROLE} already exists (left by an earlier run); delete it first" \
  aws iam get-role --role-name "${DENY_ROLE}"
assert_gone "precondition: schedule group ${SCHED_GROUP} already exists (left by an earlier run); delete it first" \
  aws scheduler get-schedule-group --name "${SCHED_GROUP}" --region "${REGION}"
PRE_TGWS="$(live_tgws "cdkd-ccacr-tgw-*")"
if [ -n "${PRE_TGWS}" ]; then
  echo "[verify] FAIL: precondition -- transit gateway(s) ${PRE_TGWS} named cdkd-ccacr-tgw-* already exist (left by an earlier run); delete them first" >&2
  exit 1
fi
CLEANUP_ARMED=1

echo "[verify] step A: a role that may create a prefix list through Cloud Control but not read the request's status"
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# The EXPLICIT deny of GetResourceRequestStatus is the point: a non-transient failure, so cdkd
# abandons the wait at once.
DENY_POLICY="$(node -e 'const [bucket,stack,acct]=process.argv.slice(1);process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],Resource:`arn:aws:s3:::${bucket}`},{Effect:"Allow",Action:["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],Resource:`arn:aws:s3:::${bucket}/cdkd/${stack}/*`},{Effect:"Allow",Action:["s3:GetObject"],Resource:`arn:aws:s3:::${bucket}/_cdkd-registry/*/${stack}.json`},{Effect:"Allow",Action:["ssm:GetParameter","ssm:GetParameters"],Resource:`arn:aws:ssm:*:${acct}:parameter/cdk-bootstrap/*`},{Effect:"Allow",Action:["kms:Decrypt","kms:GenerateDataKey"],Resource:`arn:aws:kms:*:${acct}:key/*`,Condition:{StringLike:{"kms:ViaService":"s3.*.amazonaws.com"}}},{Effect:"Allow",Action:["cloudformation:Describe*","cloudformation:List*","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Allow",Action:["cloudformation:CreateResource","cloudformation:GetResource"],Resource:"*"},{Effect:"Allow",Action:["ec2:CreateManagedPrefixList"],Resource:`arn:aws:ec2:*:${acct}:prefix-list/*`},{Effect:"Allow",Action:["ec2:CreateTags"],Resource:`arn:aws:ec2:*:${acct}:prefix-list/*`,Condition:{StringEquals:{"ec2:CreateAction":"CreateManagedPrefixList"}}},{Effect:"Allow",Action:["ec2:DescribeManagedPrefixLists","ec2:GetManagedPrefixListEntries","ec2:GetManagedPrefixListAssociations"],Resource:"*"},{Effect:"Allow",Action:["scheduler:CreateScheduleGroup","scheduler:GetScheduleGroup","scheduler:TagResource","scheduler:ListTagsForResource"],Resource:`arn:aws:scheduler:*:${acct}:schedule-group/cdkd-ccacr-sg`},{Effect:"Deny",Action:["cloudformation:GetResourceRequestStatus"],Resource:"*"}]}))' "${STATE_BUCKET}" "${STACK}" "${ACCOUNT_ID}")"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=cc-abandoned-create-resume >/dev/null
DENY_ROLE_CREATED=1
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
DENY_CREDS=""
for _ in $(seq 1 24); do
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-cc-abandoned-create \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null)"; then
    break
  fi
  DENY_CREDS=""
  sleep 5
done
if [ -z "${DENY_CREDS}" ]; then
  echo "[verify] FAIL: precondition -- could not assume ${DENY_ROLE} within 2 minutes" >&2
  exit 1
fi
# Process substitution, not a here-string: bash 3.2 backs a here-string with a temp file, and
# these are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# Drop the profile, which would win over the key variables; export in a subshell so keys never
# appear in argv.
as_deny_role() {
  (
    unset AWS_PROFILE AWS_DEFAULT_PROFILE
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
# Wait for the EXPLICIT deny: before the policy propagates, the implicit deny makes the deploy
# fail for the wrong reason.
DENY_PROBE=""
for _ in $(seq 1 24); do
  if DENY_PROBE="$(as_deny_role aws cloudcontrol get-resource-request-status --region "${REGION}" \
    --request-token 00000000-0000-0000-0000-000000000000 2>&1)"; then
    echo "[verify] FAIL: precondition -- ${DENY_ROLE} READ a request status (its policy must refuse GetResourceRequestStatus)" >&2
    exit 1
  elif grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
    break
  fi
  sleep 5
done
if ! grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE}'s explicit deny on GetResourceRequestStatus never bound within 2 minutes (last answer: ${DENY_PROBE:-<allowed>})" >&2
  exit 1
fi
ALLOW_PROBE=""
for _ in $(seq 1 24); do
  if ALLOW_PROBE="$(as_deny_role aws ec2 describe-managed-prefix-lists --region "${REGION}" \
    --filters "Name=prefix-list-name,Values=${PL_NAME}" --query 'length(PrefixLists)' --output text 2>&1)" \
    && grep -qE '^[0-9]+$' <<<"${ALLOW_PROBE}"; then
    break
  fi
  ALLOW_PROBE=""
  sleep 5
done
if [ -z "${ALLOW_PROBE}" ]; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE} could not DescribeManagedPrefixLists within 2 minutes" >&2
  exit 1
fi

assert_abandoned() {
  local step="$1" log="$2" lid="$3" rtype="${4:-${RESOURCE_TYPE}}" flat journal pending op
  flat="$(sed 's/\x1b\[[0-9;]*m//g' "${log}" | tr '\n' ' ' | tr -s ' ')"
  if ! grep -qF "CREATE of ${lid} was accepted by Cloud Control API, but cdkd stopped waiting for it" <<<"${flat}"; then
    echo "[verify] FAIL: ${step} -- the failed deploy does not say cdkd stopped waiting for the CREATE of ${lid} (output above)" >&2
    exit 1
  fi
  if ! grep -qF 'cdkd could not read the operation status and the failure is not retryable' <<<"${flat}"; then
    echo "[verify] FAIL: ${step} -- the wait was not abandoned on the non-retryable status-read arm (expected the AccessDenied on GetResourceRequestStatus to abandon it at once; output above)" >&2
    exit 1
  fi
  journal="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)" || {
    echo "[verify] FAIL: ${step} -- no rollback journal at ${JOURNAL_KEY} after the abandoned CREATE (go-to-k/cdkd#3252 journals its token)" >&2
    exit 1
  }
  pending="$(printf '%s' "${journal}" | jq -c '[.segments[]?.failedOperations[]? | select(.pendingCloudControlRequest != null)]')"
  if [ "$(printf '%s' "${pending}" | jq 'length')" != "1" ]; then
    echo "[verify] FAIL: ${step} -- the journal holds $(printf '%s' "${pending}" | jq 'length') failed op(s) with a pendingCloudControlRequest (expected exactly 1): ${pending}" >&2
    exit 1
  fi
  op="$(printf '%s' "${pending}" | jq -c '.[0]')"
  TOKEN="$(printf '%s' "${op}" | jq -r '.pendingCloudControlRequest.requestToken // ""')"
  if [ -z "${TOKEN}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.logicalId')" != "${lid}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.resourceType')" != "${rtype}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.changeType')" != "CREATE" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.provisionedBy // "<absent>"')" != "cc-api" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalId // "<absent>"')" != "<absent>" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')" != "<absent>" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.attemptedProperties | type')" != "object" ]; then
    echo "[verify] FAIL: ${step} -- the journaled op is not a cc-api CREATE of ${lid} (${rtype}) with a request token, its attempted properties and no physical id: ${op}" >&2
    exit 1
  fi
}
poll_token() {
  local step="$1" token="$2" want="${3:-}" out="" st=""
  MADE=""
  for _ in $(seq 1 60); do
    out="$(aws cloudcontrol get-resource-request-status --region "${REGION}" --request-token "${token}" \
      --query 'ProgressEvent.[OperationStatus,Identifier,ErrorCode,StatusMessage]' --output json)" || return 1
    st="$(printf '%s' "${out}" | jq -r '.[0] // ""')" || return 1
    MADE="$(printf '%s' "${out}" | jq -r '.[1] // ""')" || return 1
    case "${st}" in
      SUCCESS | FAILED | CANCEL_COMPLETE) break ;;
    esac
    sleep 5
  done
  if [ "${st}" != "SUCCESS" ]; then
    echo "[verify] FAIL: ${step} -- the abandoned CREATE ended '${st:-<still running after 5 minutes>}' in Cloud Control (expected SUCCESS; a FAILED one usually means the role lacks a permission the handler needs): ${out}" >&2
    exit 1
  fi
  if [ -n "${want}" ]; then
    if [ "${MADE}" != "${want}" ]; then
      echo "[verify] FAIL: ${step} -- the SUCCESS event names '${MADE}', not ${want}" >&2
      exit 1
    fi
    return 0
  fi
  case "${MADE}" in
    pl-?*) ;;
    *)
      echo "[verify] FAIL: ${step} -- the SUCCESS event names '${MADE}', not a prefix-list id" >&2
      exit 1
      ;;
  esac
}

echo "[verify] step A: deploy as ${DENY_ROLE}: CreateResource is accepted, the status poll is refused, the wait is abandoned"
set +e
as_deny_role env -u CCACR_SECOND ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/abandon-a.log" 2>&1
A_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/abandon-a.log" || true
if [ "${A_RC}" -eq 0 ]; then
  echo "[verify] FAIL: step A -- the deploy as ${DENY_ROLE} unexpectedly SUCCEEDED (its status polls are denied)" >&2
  exit 1
fi
assert_abandoned "step A" "${LOG_DIR}/abandon-a.log" "${LOGICAL_ID}"
TOKEN_A="${TOKEN}"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  STATE_A="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
  if [ "$(printf '%s' "${STATE_A}" | jq --arg l "${LOGICAL_ID}" '(.resources // {}) | has($l)')" != "false" ]; then
    echo "[verify] FAIL: step A -- state records ${LOGICAL_ID} (expected no record for a CREATE whose wait was abandoned)" >&2
    exit 1
  fi
fi
poll_token "step A" "${TOKEN_A}" \
  || { echo "[verify] FAIL: step A -- could not read the abandoned request's status (aws or jq failed; output above)" >&2; exit 1; }
PL_A="${MADE}"
assert_pl_live "step A" "${PL_A}" "the abandoned CREATE completed"
echo "[verify] step A ok: the wait was abandoned, the journal holds token ${TOKEN_A}, and the CREATE went on to make ${PL_A}"

echo "[verify] step B: deploy with the caller's credentials: the token is re-polled and ${PL_A} taken over"
set +e
env -u CCACR_SECOND ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/resume.log" 2>&1
B_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/resume.log" || true
if [ "${B_RC}" -ne 0 ]; then
  echo "[verify] FAIL: step B -- the deploy exited ${B_RC} (expected 0: the same template takes ${PL_A} over -- output above)" >&2
  exit 1
fi
STATE_B="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
B_PID="$(printf '%s' "${STATE_B}" | jq -r --arg l "${LOGICAL_ID}" '.resources[$l].physicalId // "<absent>"')"
B_BY="$(printf '%s' "${STATE_B}" | jq -r --arg l "${LOGICAL_ID}" '.resources[$l].provisionedBy // "<absent>"')"
if [ "${B_PID}" != "${PL_A}" ] || [ "${B_BY}" != "cc-api" ]; then
  echo "[verify] FAIL: step B -- state records ${LOGICAL_ID} as ${B_PID} via ${B_BY} (expected the abandoned create's ${PL_A} via cc-api)" >&2
  exit 1
fi
assert_pl_live "step B" "${PL_A}" "the record's list"
assert_gone "step B -- the deploy kept the rollback journal (expected it removed once the token was taken over)" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
B_LISTS="$(named_prefix_lists "${PL_NAME}")"
if [ "${B_LISTS}" != "${PL_A}" ]; then
  echo "[verify] FAIL: step B -- the lists named ${PL_NAME} are '${B_LISTS}' (expected ${PL_A} alone: a takeover creates nothing)" >&2
  exit 1
fi
B_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/resume.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF "stopped waiting for the Cloud Control CREATE of ${LOGICAL_ID} (${RESOURCE_TYPE})" <<<"${B_FLAT}"; then
  echo "[verify] FAIL: step B -- the deploy did not report re-polling the abandoned CREATE of ${LOGICAL_ID} (output above)" >&2
  exit 1
fi
if ! grep -qF "completed in AWS after cdkd stopped waiting, and made ${PL_A}; this deploy's CREATE of it takes that resource over when it sends the same properties" <<<"${B_FLAT}"; then
  echo "[verify] FAIL: step B -- the deploy did not offer ${PL_A} for takeover (output above)" >&2
  exit 1
fi
if ! grep -qF "${LOGICAL_ID}: took over ${PL_A}, the resource the earlier CREATE made, instead of creating another" <<<"${B_FLAT}"; then
  echo "[verify] FAIL: step B -- the deploy did not report taking ${PL_A} over (output above)" >&2
  exit 1
fi
if grep -qF 'creates the resource again' <<<"${B_FLAT}"; then
  echo "[verify] FAIL: step B -- the deploy says it creates ${LOGICAL_ID} again (the template did not change: the takeover's bag comparison failed; output above)" >&2
  exit 1
fi
if grep -qF 'Skipping failed CREATE' <<<"${B_FLAT}"; then
  echo "[verify] FAIL: step B -- the deploy skipped a failed CREATE (expected the takeover to leave no orphan; output above)" >&2
  exit 1
fi
echo "[verify] step B ok: ${PL_A} was taken over and recorded, the token dropped, no second list created"

echo "[verify] step C: PrefixList2 added; deploy as ${DENY_ROLE} again: its CREATE is abandoned"
set +e
as_deny_role env -u CCACR_SG CCACR_SECOND=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/abandon-c.log" 2>&1
C_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/abandon-c.log" || true
if [ "${C_RC}" -eq 0 ]; then
  echo "[verify] FAIL: step C -- the deploy as ${DENY_ROLE} unexpectedly SUCCEEDED (its status polls are denied)" >&2
  exit 1
fi
assert_abandoned "step C" "${LOG_DIR}/abandon-c.log" "${LOGICAL_ID_2}"
TOKEN_C="${TOKEN}"
STATE_C="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
if [ "$(printf '%s' "${STATE_C}" | jq -r --arg l "${LOGICAL_ID}" '.resources[$l].physicalId // "<absent>"')" != "${PL_A}" ] \
  || [ "$(printf '%s' "${STATE_C}" | jq --arg l "${LOGICAL_ID_2}" '.resources | has($l)')" != "false" ]; then
  echo "[verify] FAIL: step C -- after the abandoned deploy state must still record ${LOGICAL_ID} as ${PL_A} and hold no ${LOGICAL_ID_2}: $(printf '%s' "${STATE_C}" | jq -c '.resources | map_values(.physicalId)')" >&2
  exit 1
fi
poll_token "step C" "${TOKEN_C}" \
  || { echo "[verify] FAIL: step C -- could not read the abandoned request's status (aws or jq failed; output above)" >&2; exit 1; }
PL_C="${MADE}"
if [ "${PL_C}" = "${PL_A}" ]; then
  echo "[verify] FAIL: step C -- the second abandoned CREATE reports ${PL_C}, the list ${LOGICAL_ID} holds" >&2
  exit 1
fi
assert_pl_live "step C" "${PL_C}" "the abandoned CREATE completed"
echo "[verify] step C: the CREATE of ${LOGICAL_ID_2} was abandoned (token ${TOKEN_C}) and made ${PL_C}; destroy with the caller's credentials"
set +e
env -u CCACR_SG CCACR_SECOND=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force \
  > "${LOG_DIR}/destroy.log" 2>&1
D_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/destroy.log" || true
if [ "${D_RC}" -ne 0 ]; then
  echo "[verify] FAIL: step C -- the destroy exited ${D_RC} (expected 0: ${PL_C} is deleted, not warned about -- output above)" >&2
  exit 1
fi
assert_pl_gone_eventually "step C -- ${PL_A} (state's ${LOGICAL_ID}) still exists after destroy" "${PL_A}"
assert_pl_gone_eventually "step C -- ${PL_C} (the abandoned CREATE of ${LOGICAL_ID_2}) still exists after destroy" "${PL_C}"
assert_gone "step C -- the destroy kept the rollback journal (expected the token settled and its orphan deleted)" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
D_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/destroy.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF "stopped waiting for the Cloud Control CREATE of ${LOGICAL_ID_2} (${RESOURCE_TYPE})" <<<"${D_FLAT}"; then
  echo "[verify] FAIL: step C -- the destroy did not report re-polling the abandoned CREATE of ${LOGICAL_ID_2} (output above)" >&2
  exit 1
fi
if ! grep -qF "completed in AWS after cdkd stopped waiting, and made ${PL_C}." <<<"${D_FLAT}"; then
  echo "[verify] FAIL: step C -- the destroy did not report that the abandoned CREATE completed and made ${PL_C} (output above)" >&2
  exit 1
fi
if ! grep -qF "deleting partially-created ${LOGICAL_ID_2} (${RESOURCE_TYPE})" <<<"${D_FLAT}"; then
  echo "[verify] FAIL: step C -- the destroy did not report deleting ${LOGICAL_ID_2}'s list ${PL_C} (output above)" >&2
  exit 1
fi
if grep -qF 'Skipping failed CREATE' <<<"${D_FLAT}"; then
  echo "[verify] FAIL: step C -- the destroy skipped a failed CREATE (expected ${PL_C}, an EC2-minted id, deleted; output above)" >&2
  exit 1
fi
echo "[verify] step C ok: the destroy settled ${LOGICAL_ID_2}'s token and deleted ${PL_C} and ${PL_A} (rc=${D_RC})"

echo "[verify] step D: deploy with the caller's credentials: ${LOGICAL_ID} is recorded again"
set +e
env -u CCACR_SECOND -u CCACR_SG ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/deploy-d.log" 2>&1
D0_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-d.log" || true
if [ "${D0_RC}" -ne 0 ]; then
  echo "[verify] FAIL: step D -- the deploy exited ${D0_RC} (expected 0: an ordinary create of ${LOGICAL_ID} -- output above)" >&2
  exit 1
fi
PL_D="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "${LOGICAL_ID}" '.resources[$l].physicalId // ""')"
case "${PL_D}" in
  pl-?*) ;;
  *)
    echo "[verify] FAIL: step D -- state records ${LOGICAL_ID} as '${PL_D}' (expected a prefix-list id)" >&2
    exit 1
    ;;
esac

echo "[verify] step D: ${LOGICAL_ID_SCHED} added; deploy as ${DENY_ROLE}: its CREATE is abandoned"
set +e
as_deny_role env -u CCACR_SECOND CCACR_SG=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/abandon-d.log" 2>&1
D1_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/abandon-d.log" || true
delete_deny_role
for _ in $(seq 1 12); do
  if gone_probe aws iam get-role --role-name "${DENY_ROLE}"; then break; fi
  sleep 5
done
assert_gone "role ${DENY_ROLE} still exists a minute after its delete" aws iam get-role --role-name "${DENY_ROLE}"
DENY_ROLE_CREATED=""
if [ "${D1_RC}" -eq 0 ]; then
  echo "[verify] FAIL: step D -- the deploy as ${DENY_ROLE} unexpectedly SUCCEEDED (its status polls are denied)" >&2
  exit 1
fi
assert_abandoned "step D" "${LOG_DIR}/abandon-d.log" "${LOGICAL_ID_SCHED}" "${SCHED_TYPE}"
TOKEN_D="${TOKEN}"
poll_token "step D" "${TOKEN_D}" "${SCHED_GROUP}" \
  || { echo "[verify] FAIL: step D -- could not read the abandoned request's status (aws or jq failed; output above)" >&2; exit 1; }
SCHED_STATE="$(aws scheduler get-schedule-group --name "${SCHED_GROUP}" --region "${REGION}" --query State --output text)" \
  || { echo "[verify] FAIL: step D -- could not read schedule group ${SCHED_GROUP}" >&2; exit 1; }
if [ "${SCHED_STATE}" != "ACTIVE" ]; then
  echo "[verify] FAIL: step D -- schedule group ${SCHED_GROUP} reads '${SCHED_STATE}' (expected ACTIVE: the abandoned CREATE completed)" >&2
  exit 1
fi

echo "[verify] step D: delete ${SCHED_GROUP} out of band, then destroy with the caller's credentials"
aws scheduler delete-schedule-group --name "${SCHED_GROUP}" --region "${REGION}"
# A deleted group reads DELETING for a moment; wait until the destroy's read would get not-found.
for _ in $(seq 1 24); do
  if gone_probe aws scheduler get-schedule-group --name "${SCHED_GROUP}" --region "${REGION}"; then break; fi
  sleep 5
done
assert_gone "step D -- schedule group ${SCHED_GROUP} still exists two minutes after its delete" \
  aws scheduler get-schedule-group --name "${SCHED_GROUP}" --region "${REGION}"
assert_gone "step D -- Cloud Control still reports ${SCHED_GROUP} after Scheduler stopped" \
  aws cloudcontrol get-resource --region "${REGION}" --type-name "${SCHED_TYPE}" --identifier "${SCHED_GROUP}"
set +e
env -u CCACR_SECOND CCACR_SG=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force \
  > "${LOG_DIR}/destroy-d.log" 2>&1
DD_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/destroy-d.log" || true
if [ "${DD_RC}" -ne 0 ]; then
  echo "[verify] FAIL: step D -- the destroy exited ${DD_RC} (expected 0: ${SCHED_GROUP} is gone, so its orphan settles with no warning -- go-to-k/cdkd#7975; output above)" >&2
  exit 1
fi
assert_pl_gone_eventually "step D -- ${PL_D} (state's ${LOGICAL_ID}) still exists after destroy" "${PL_D}"
assert_gone "step D -- the destroy kept the rollback journal (expected the token settled and its orphan settled as gone)" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
DD_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/destroy-d.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF "stopped waiting for the Cloud Control CREATE of ${LOGICAL_ID_SCHED} (${SCHED_TYPE})" <<<"${DD_FLAT}"; then
  echo "[verify] FAIL: step D -- the destroy did not report re-polling the abandoned CREATE of ${LOGICAL_ID_SCHED} (output above)" >&2
  exit 1
fi
if ! grep -qF "completed in AWS after cdkd stopped waiting, and made ${SCHED_GROUP}." <<<"${DD_FLAT}"; then
  echo "[verify] FAIL: step D -- the destroy did not report that the abandoned CREATE completed and made ${SCHED_GROUP} (output above)" >&2
  exit 1
fi
if ! grep -qF "partially-created ${LOGICAL_ID_SCHED} (${SCHED_TYPE}) is already gone" <<<"${DD_FLAT}"; then
  echo "[verify] FAIL: step D -- the destroy did not settle ${LOGICAL_ID_SCHED} as already gone (go-to-k/cdkd#7975; output above)" >&2
  exit 1
fi
if grep -qF 'Skipping failed CREATE' <<<"${DD_FLAT}" || grep -qF 'left in AWS' <<<"${DD_FLAT}"; then
  echo "[verify] FAIL: step D -- the destroy skipped a failed CREATE or left a resource in AWS (expected ${SCHED_GROUP}, gone, settled with no warning -- go-to-k/cdkd#7975; output above)" >&2
  exit 1
fi
echo "[verify] step D ok: the destroy settled ${LOGICAL_ID_SCHED}'s token, found ${SCHED_GROUP} gone and deleted ${PL_D} (rc=${DD_RC})"

echo "[verify] step E: deploy with a 4s --resource-timeout for ${RESOURCE_TYPE}; the rollback follows the abandoned CREATE (go-to-k/cdkd#8728)"
set +e
env -u CCACR_SECOND CCACR_SG=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --resource-timeout "${RESOURCE_TYPE}=4s" --resource-warn-after "${RESOURCE_TYPE}=2s" \
  > "${LOG_DIR}/deploy-e.log" 2>&1
DE_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-e.log" || true
if [ "${DE_RC}" -eq 0 ]; then
  echo "[verify] FAIL: step E -- the deploy SUCCEEDED (expected ${LOGICAL_ID}'s 4s limit to stop its nine-second create; output above)" >&2
  exit 1
fi
DE_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/deploy-e.log" | tr '\n' ' ' | tr -s ' ')"
for needle in \
  "CREATE of ${LOGICAL_ID} was accepted by Cloud Control API, but cdkd stopped waiting for it" \
  "the per-resource deadline for ${LOGICAL_ID} (--resource-timeout) was about to run out" \
  "This deploy stopped waiting for the Cloud Control CREATE of ${LOGICAL_ID} (${RESOURCE_TYPE}); the rollback checks how it ended first" \
  "; the rollback deletes it unless its DeletionPolicy keeps it." \
  "Rollback: ${LOGICAL_ID} deleted successfully" \
  "Rollback: ${LOGICAL_ID_SCHED} deleted successfully"; do
  if ! grep -qF "${needle}" <<<"${DE_FLAT}"; then
    echo "[verify] FAIL: step E -- the deploy's output lacks '${needle}' (output above)" >&2
    exit 1
  fi
done
if grep -qF 'Skipping failed CREATE' <<<"${DE_FLAT}" || grep -qF 'left in AWS' <<<"${DE_FLAT}" \
  || grep -qF 'The rollback journal keeps the request' <<<"${DE_FLAT}"; then
  echo "[verify] FAIL: step E -- the rollback skipped the CREATE, left it in AWS or kept its request (output above)" >&2
  exit 1
fi
E_PL_LINE="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/deploy-e.log" | grep -nF "Rollback: ${LOGICAL_ID} deleted successfully" | head -1 | cut -d: -f1)"
E_SG_LINE="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/deploy-e.log" | grep -nF "Rollback: ${LOGICAL_ID_SCHED} deleted successfully" | head -1 | cut -d: -f1)"
if [ "${E_PL_LINE}" -ge "${E_SG_LINE}" ]; then
  echo "[verify] FAIL: step E -- the rollback deleted ${LOGICAL_ID_SCHED} (line ${E_SG_LINE}) before the abandoned ${LOGICAL_ID} (line ${E_PL_LINE}); the CREATE it stopped waiting for goes first" >&2
  exit 1
fi
for _ in $(seq 1 30); do
  E_LEFT="$(named_prefix_lists "${PL_NAME}")"
  [ -z "${E_LEFT}" ] && break
  sleep 5
done
if [ -n "${E_LEFT}" ]; then
  echo "[verify] FAIL: step E -- prefix list(s) ${E_LEFT} named ${PL_NAME} still exist after the rollback (before go-to-k/cdkd#8728 the abandoned CREATE's list was left untracked)" >&2
  exit 1
fi
assert_gone "step E -- schedule group ${SCHED_GROUP} still exists after the rollback" \
  aws scheduler get-schedule-group --name "${SCHED_GROUP}" --region "${REGION}"
assert_gone "step E -- the clean rollback kept the rollback journal" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
E_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -c '.resources // {} | keys' 2>/dev/null || echo '[]')"
if [ "${E_STATE}" != "[]" ]; then
  echo "[verify] FAIL: step E -- state still records ${E_STATE} after the rollback (expected none)" >&2
  exit 1
fi
echo "[verify] step E ok: the rollback followed ${LOGICAL_ID}'s abandoned CREATE and deleted it before ${LOGICAL_ID_SCHED} (rc=${DE_RC})"
set +e
env -u CCACR_SECOND CCACR_SG=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force \
  > "${LOG_DIR}/destroy-e.log" 2>&1
set -e

echo "[verify] step F: a REPLACEMENT whose Cloud Control create is abandoned is followed by the rollback (go-to-k/cdkd#8770)"
env -u CCACR_SECOND -u CCACR_SG ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/deploy-f1.log" 2>&1 \
  || { sed 's/^/  /' "${LOG_DIR}/deploy-f1.log"; echo "[verify] FAIL: step F -- the initial IPv4 deploy failed (output above)" >&2; exit 1; }
PL_F_OLD="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "${LOGICAL_ID}" '.resources[$l].physicalId // ""')"
case "${PL_F_OLD}" in
  pl-?*) ;;
  *) echo "[verify] FAIL: step F -- state records ${LOGICAL_ID} as '${PL_F_OLD}' (expected a prefix-list id)" >&2; exit 1 ;;
esac
set +e
env -u CCACR_SECOND -u CCACR_SG CCACR_F_NAME=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --replace-resource "${LOGICAL_ID}" --force-stateful-recreation \
  --resource-timeout "${RESOURCE_TYPE}=4s" --resource-warn-after "${RESOURCE_TYPE}=2s" \
  > "${LOG_DIR}/deploy-f2.log" 2>&1
DF_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-f2.log" || true
if [ "${DF_RC}" -eq 0 ]; then
  echo "[verify] FAIL: step F -- the replacing deploy SUCCEEDED (expected the 4s limit to stop its nine-second create)" >&2
  exit 1
fi
DF_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/deploy-f2.log" | tr '\n' ' ' | tr -s ' ')"
for needle in \
  "CREATE of ${LOGICAL_ID} was accepted by Cloud Control API, but cdkd stopped waiting for it" \
  "This deploy stopped waiting for the Cloud Control CREATE of ${LOGICAL_ID} (${RESOURCE_TYPE}); the rollback checks how it ended first" \
  "; the rollback deletes it unless its DeletionPolicy keeps it."; do
  if ! grep -qF "${needle}" <<<"${DF_FLAT}"; then
    echo "[verify] FAIL: step F -- the deploy's output lacks '${needle}' (before go-to-k/cdkd#8770 a replacement's abandoned CREATE was not journaled; output above)" >&2
    exit 1
  fi
done
PL_F_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "${LOGICAL_ID}" '.resources[$l].physicalId // ""')"
if [ "${PL_F_STATE}" != "${PL_F_OLD}" ]; then
  echo "[verify] FAIL: step F -- state records ${LOGICAL_ID} as '${PL_F_STATE}' after the rollback (expected the old ${PL_F_OLD})" >&2
  exit 1
fi
assert_pl_live "step F" "${PL_F_OLD}" "the rollback keeps the replaced list"
F_LEFT=""
for _ in $(seq 1 30); do
  F_LEFT="$(named_prefix_lists "${PL_NAME}-f")"
  [ -z "${F_LEFT}" ] && break
  sleep 5
done
if [ -n "${F_LEFT}" ]; then
  echo "[verify] FAIL: step F -- prefix list(s) ${F_LEFT} named ${PL_NAME}-f still exist (the replacement's new copy was left untracked)" >&2
  exit 1
fi
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null 2>&1; then
  F_PENDING="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - | jq '[.segments[]?.failedOperations[]? | select(.pendingCloudControlRequest != null)] | length')"
  if [ "${F_PENDING}" != "0" ]; then
    echo "[verify] FAIL: step F -- the journal still holds ${F_PENDING} pending request(s) after the rollback followed the create" >&2
    exit 1
  fi
fi
echo "[verify] step F ok: the rollback followed the replacement's abandoned CREATE and deleted its new copy (rc=${DF_RC})"
set +e
env -u CCACR_SECOND -u CCACR_SG ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/destroy-f.log" 2>&1
set -e
assert_pl_gone_eventually "step F -- ${PL_F_OLD} still exists after destroy" "${PL_F_OLD}"

echo "[verify] step G: Ctrl-C while 'cdkd rollback' checks an abandoned CREATE stops it at once and keeps the request (go-to-k/cdkd#8869)"
set +e
env -u CCACR_SECOND -u CCACR_SG CCACR_TGW="${TGW_NAME}" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback \
  --resource-timeout "${TGW_TYPE}=5s" --resource-warn-after "${TGW_TYPE}=2s" > "${LOG_DIR}/deploy-g.log" 2>&1
DG_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-g.log" || true
[ "${DG_RC}" -ne 0 ] || { echo "[verify] FAIL: step G premise -- the deploy SUCCEEDED (expected ${LOGICAL_ID_TGW}'s 5s limit to stop its create)" >&2; exit 1; }
g_pending() { # usage: g_pending  (the journal's pending requests for the gateway)
  aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - | jq --arg l "${LOGICAL_ID_TGW}" \
    '[.segments[]?.failedOperations[]? | select(.logicalId == $l and .pendingCloudControlRequest != null)] | length'
}
[ "$(g_pending)" = "1" ] || { echo "[verify] FAIL: step G premise -- the journal does not hold ${LOGICAL_ID_TGW}'s request" >&2; exit 1; }
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force > "${LOG_DIR}/rollback-g.log" 2>&1 &
RG_PID=$!
RG_ASKED=""
for _ in $(seq 1 120); do
  if grep -qF 'checking how it ended' "${LOG_DIR}/rollback-g.log"; then RG_ASKED=1; break; fi
  kill -0 "${RG_PID}" 2>/dev/null || break
  sleep 0.5
done
sleep 3
if [ -z "${RG_ASKED}" ] || ! kill -0 "${RG_PID}" 2>/dev/null; then
  RG_RC=0; wait "${RG_PID}" || RG_RC=$?
  sed 's/^/  /' "${LOG_DIR}/rollback-g.log"
  echo "[verify] FAIL: step G premise -- the rollback ended (rc=${RG_RC}) before it could be interrupted during the check (output above)" >&2
  exit 1
fi
kill -INT "${RG_PID}"
RG_SENT="$(date +%s)"
RG_RC=0
wait "${RG_PID}" || RG_RC=$?
RG_SECONDS=$(($(date +%s) - RG_SENT))
sed 's/^/  /' "${LOG_DIR}/rollback-g.log"
# Before go-to-k/cdkd#8869 it followed the create to its end, then rolled back.
if [ "${RG_RC}" -ne 2 ] || [ "${RG_SECONDS}" -gt 20 ] \
  || ! tr '\n' ' ' < "${LOG_DIR}/rollback-g.log" | grep -qF 'Rollback interrupted. Journal preserved'; then
  echo "[verify] FAIL: step G -- the interrupted rollback exited ${RG_RC} after ${RG_SECONDS}s (expected 2 within 20s, reporting the interrupt; output above)" >&2
  exit 1
fi
[ "$(g_pending)" = "1" ] || { echo "[verify] FAIL: step G -- the interrupted rollback dropped ${LOGICAL_ID_TGW}'s request from the journal" >&2; exit 1; }
assert_gone "step G -- the interrupted rollback kept the stack lock" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
G_LIVE="$(live_tgws)"
case "${G_LIVE}" in
  *[[:space:]]* | "") echo "[verify] FAIL: step G -- expected one transit gateway named ${TGW_NAME}, left for the next rollback; found '${G_LIVE}'" >&2; exit 1 ;;
esac
RG2_RC=0
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force > "${LOG_DIR}/rollback-g2.log" 2>&1 || RG2_RC=$?
sed 's/^/  /' "${LOG_DIR}/rollback-g2.log"
[ "${RG2_RC}" -eq 0 ] || { echo "[verify] FAIL: step G -- the second rollback exited ${RG2_RC} (output above)" >&2; exit 1; }
# By id, and EC2 reports a deleted gateway as `deleted` for a while: either answer is gone.
G_STATE=""
for _ in $(seq 1 60); do
  if gone_probe aws ec2 describe-transit-gateways --region "${REGION}" --transit-gateway-ids "${G_LIVE}"; then
    G_STATE="deleted"
  else
    G_STATE="$(aws ec2 describe-transit-gateways --region "${REGION}" --transit-gateway-ids "${G_LIVE}" --query 'TransitGateways[0].State' --output text)"
  fi
  [ "${G_STATE}" = "deleted" ] && break
  sleep 5
done
[ "${G_STATE}" = "deleted" ] || { echo "[verify] FAIL: step G -- transit gateway ${G_LIVE} is '${G_STATE}' after the second rollback, not deleted" >&2; exit 1; }
echo "[verify] step G ok: Ctrl-C ended the check in ${RG_SECONDS}s; the next rollback followed ${G_LIVE} to its end and deleted it"
set +e
env -u CCACR_SECOND -u CCACR_SG CCACR_TGW="${TGW_NAME}" ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/destroy-g.log" 2>&1
set -e

echo "[verify] final gone-probes"
assert_pl_gone_eventually "prefix list ${PL_A} still exists after the run" "${PL_A}"
assert_pl_gone_eventually "prefix list ${PL_C} still exists after the run" "${PL_C}"
assert_pl_gone_eventually "prefix list ${PL_D} still exists after the run" "${PL_D}"
assert_gone "schedule group ${SCHED_GROUP} still exists after the run" \
  aws scheduler get-schedule-group --name "${SCHED_GROUP}" --region "${REGION}"
LEFT_LISTS="$(named_prefix_lists "${PL_NAME},${PL_NAME_2},${PL_NAME}-f")"
if [ -n "${LEFT_LISTS}" ]; then
  echo "[verify] FAIL: prefix list(s) ${LEFT_LISTS} named ${PL_NAME} / ${PL_NAME_2} / ${PL_NAME}-f still exist after the run" >&2
  exit 1
fi
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "rollback journal ${JOURNAL_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
assert_gone "role ${DENY_ROLE} still exists after the run" \
  aws iam get-role --role-name "${DENY_ROLE}"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-abandoned-create-resume state teardown"

echo "[verify] PASS -- an abandoned Cloud Control CREATE was taken over by the next deploy, a second one was settled and named by destroy (go-to-k/cdkd#3252), a name-keyed one deleted out of band was settled as gone (go-to-k/cdkd#7975), a failed deploy's rollback followed one to its end (go-to-k/cdkd#8728), and Ctrl-C stopped a rollback that was following one (go-to-k/cdkd#8869)"
