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
STACK="CdkdRdsFixForwardOrphan"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/rds-fix-forward-orphan"
CLI="node ${REPO_ROOT}/dist/cli.js"

# The literal master password lands in versioned state objects; source the version sweeper before
# `cd` so any cleanup has it.
. "${REPO_ROOT}/tests/integration/s3-versions.sh"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
case "${ACCOUNT_ID}" in *"${STATE_BUCKET}"*)
  echo "[verify] FAIL: precondition -- STATE_BUCKET is part of the account id, so the #2319 account-id checks cannot tell AWS's text from it" >&2
  exit 1 ;;
esac
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

ID_PREFIX="$(printf '%s' "${STACK}" | tr '[:upper:]' '[:lower:]')"
CLUSTER_A="${ID_PREFIX}-orphan-cluster"
CLUSTER_B="${ID_PREFIX}-orphan-cluster-b"
DB_A="${ID_PREFIX}-orphan-db"
DB_B="${ID_PREFIX}-orphan-db-b"
CLUSTER_HELD="${ID_PREFIX}-held-cluster"
CLUSTER_HELD_ADOPTED="${STACK}-Held-Cluster"

DENY_ROLE="${STACK}-no-rds-describe"
DENY_POLICY_NAME="create-without-describe"
DENY_ROLE_CREATED=""
# Arm cleanup only after preconditions pass: until then these names may belong to another run and
# must not be deleted.
CLEANUP_ARMED=""
LOG_DIR="$(mktemp -d)"

TIMEOUT_OVERRIDES=(
  --resource-timeout AWS::RDS::DBCluster=40m
  --resource-timeout AWS::RDS::DBInstance=40m
)

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# A member still `creating` refuses its delete, so wait for `available` first.
delete_instance_by_id() { ( # usage: delete_instance_by_id <identifier>
  set +eu
  aws rds wait db-instance-available --db-instance-identifier "$1" --region "${REGION}" >/dev/null 2>&1
  aws rds delete-db-instance --db-instance-identifier "$1" --skip-final-snapshot \
    --delete-automated-backups --region "${REGION}" >/dev/null 2>&1
  aws rds wait db-instance-deleted --db-instance-identifier "$1" --region "${REGION}" >/dev/null 2>&1
  true
); }
delete_cluster_by_id() { ( # usage: delete_cluster_by_id <identifier>
  set +eu
  aws rds wait db-cluster-available --db-cluster-identifier "$1" --region "${REGION}" >/dev/null 2>&1
  aws rds delete-db-cluster --db-cluster-identifier "$1" --skip-final-snapshot \
    --region "${REGION}" >/dev/null 2>&1
  aws rds wait db-cluster-deleted --db-cluster-identifier "$1" --region "${REGION}" >/dev/null 2>&1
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
    # Instances first: a subnet group in use refuses the destroy's delete.
    delete_instance_by_id "${DB_A}"
    delete_instance_by_id "${DB_B}"
    delete_cluster_by_id "${CLUSTER_A}"
    delete_cluster_by_id "${CLUSTER_B}"
    delete_cluster_by_id "${CLUSTER_HELD}"
    # cd first: a failure before the script's own `cd` would otherwise synthesize the app in the
    # caller's cwd.
    (cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force "${TIMEOUT_OVERRIDES[@]}")
  elif [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) before the preconditions passed -- nothing of this run to clean up"
  fi
  # Purge NONCURRENT versions only here: on failure the live state.json may be the only record of
  # what still stands.
  if [ -n "${CLEANUP_ARMED}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent
  fi
  exit "${rc}"
}
trap cleanup EXIT
# Drop the EXIT trap first, or the signal handler's `exit` runs cleanup a second time.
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
for id in "${CLUSTER_A}" "${CLUSTER_B}" "${CLUSTER_HELD}"; do
  assert_gone "precondition: DB cluster ${id} already exists (left by an earlier run); delete it first" \
    aws rds describe-db-clusters --db-cluster-identifier "${id}" --region "${REGION}"
done
for id in "${DB_A}" "${DB_B}"; do
  assert_gone "precondition: DB instance ${id} already exists (left by an earlier run); delete it first" \
    aws rds describe-db-instances --db-instance-identifier "${id}" --region "${REGION}"
done
assert_gone "precondition: role ${DENY_ROLE} already exists (left by an earlier run); delete it first" \
  aws iam get-role --role-name "${DENY_ROLE}"
CLEANUP_ARMED=1

echo "[verify] step 1: baseline deploy (VPC + DB subnet group)"
env -u WITH_ORPHANS -u ORPHAN_FIX_FORWARD ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  "${TIMEOUT_OVERRIDES[@]}"

echo "[verify] step 2: a role that may create RDS clusters and instances but not describe them"
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# Never widen to `*`. Describe and DeleteDBCluster stay denied so both CREATEs fail after AWS has
# made the resource.
DENY_POLICY="$(node -e 'const [bucket,stack]=process.argv.slice(1);process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],Resource:`arn:aws:s3:::${bucket}`},{Effect:"Allow",Action:["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],Resource:`arn:aws:s3:::${bucket}/cdkd/${stack}/*`},{Effect:"Allow",Action:["rds:CreateDBCluster","rds:CreateDBInstance","rds:AddTagsToResource","rds:ListTagsForResource","rds:Describe*","ec2:Describe*","cloudformation:Describe*","cloudformation:List*","ssm:GetParameter","ssm:GetParameters","kms:Decrypt","kms:GenerateDataKey","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Deny",Action:["rds:DescribeDBClusters","rds:DescribeDBInstances","rds:DeleteDBCluster"],Resource:"*"}]}))' "${STATE_BUCKET}" "${STACK}")"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=rds-fix-forward-orphan >/dev/null
DENY_ROLE_CREATED=1
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
DENY_CREDS=""
for _ in $(seq 1 24); do
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-rds-fix-forward \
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
# A profile would win over the key variables, so unset it; export in a subshell so the keys never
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
# Wait for the EXPLICIT deny: before the policy propagates, the same AccessDenied would fail the
# deploy before any CREATE.
DENY_PROBE=""
for _ in $(seq 1 24); do
  if DENY_PROBE="$(as_deny_role aws rds describe-db-clusters --max-records 20 --region "${REGION}" 2>&1)"; then
    DENY_PROBE=""
  elif grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
    break
  fi
  sleep 5
done
if ! grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE}'s explicit deny on DescribeDBClusters never bound within 2 minutes (last answer: ${DENY_PROBE:-<allowed>})" >&2
  exit 1
fi

deployment_event_keys() {
  local listed
  listed="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
    --prefix "${STATE_PREFIX}deployments/" --output json)" || return 1
  printf '%s' "${listed}" | jq -r '.Contents // [] | .[].Key | select(endswith(".jsonl"))' | LC_ALL=C sort
}
if ! deployment_event_keys > "${LOG_DIR}/event-keys-before-2"; then
  echo "[verify] FAIL: could not list s3://${STATE_BUCKET}/${STATE_PREFIX}deployments/ before step 2" >&2
  exit 1
fi
echo "[verify] step 2: --no-rollback deploy as ${DENY_ROLE}: all three CREATEs fail after AWS made the resource"
set +e
as_deny_role env -u ORPHAN_FIX_FORWARD WITH_ORPHANS=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --no-rollback "${TIMEOUT_OVERRIDES[@]}" > "${LOG_DIR}/inject.log" 2>&1
INJECT_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/inject.log" || true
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
if ! CLUSTER_A_RID="$(aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_A}" --region "${REGION}" \
  --query 'DBClusters[0].DbClusterResourceId' --output text)"; then
  echo "[verify] FAIL: DB cluster ${CLUSTER_A} does not exist after step 2 -- its CREATE failed before CreateDBCluster returned (output above)" >&2
  exit 1
fi
if ! CLUSTER_HELD_RID="$(aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_HELD}" --region "${REGION}" \
  --query 'DBClusters[0].DbClusterResourceId' --output text)"; then
  echo "[verify] FAIL: DB cluster ${CLUSTER_HELD} does not exist after step 2 -- its CREATE failed before CreateDBCluster returned (output above)" >&2
  exit 1
fi
if ! DB_A_RID="$(aws rds describe-db-instances --db-instance-identifier "${DB_A}" --region "${REGION}" \
  --query 'DBInstances[0].DbiResourceId' --output text)"; then
  echo "[verify] FAIL: DB instance ${DB_A} does not exist after step 2 -- its CREATE failed before CreateDBInstance returned (output above)" >&2
  exit 1
fi
STATE_2="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
for lid in OrphanCluster OrphanInstance HeldCluster; do
  if [ "$(printf '%s' "${STATE_2}" | jq --arg l "${lid}" '.resources | has($l)')" != "false" ]; then
    echo "[verify] FAIL: state records ${lid} after step 2 (expected no record for a CREATE that threw)" >&2
    exit 1
  fi
done
JOURNAL_2="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
assert_journaled() { # usage: assert_journaled <logicalId> <identifier> <resource id>
  local op
  op="$(printf '%s' "${JOURNAL_2}" | jq -c --arg l "$1" '[.segments[-1].failedOperations[]? | select(.logicalId == $l)] | first // empty')" || return 1
  if [ -z "${op}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalId // "<absent>"')" != "$2" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')" != "true" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.createdResourceIdentity // "<absent>"')" != "$3" ]; then
    echo "[verify] FAIL: the journal does not carry $1's proven id $2 with its resource id $3 after step 2 (op: ${op:-<none>})" >&2
    exit 1
  fi
}
case "${CLUSTER_A_RID}" in cluster-?*) ;; *)
  echo "[verify] FAIL: ${CLUSTER_A}'s DbClusterResourceId reads '${CLUSTER_A_RID}' (expected cluster-...)" >&2
  exit 1 ;;
esac
case "${CLUSTER_HELD_RID}" in cluster-?*) ;; *)
  echo "[verify] FAIL: ${CLUSTER_HELD}'s DbClusterResourceId reads '${CLUSTER_HELD_RID}' (expected cluster-...)" >&2
  exit 1 ;;
esac
case "${DB_A_RID}" in db-?*) ;; *)
  echo "[verify] FAIL: ${DB_A}'s DbiResourceId reads '${DB_A_RID}' (expected db-...)" >&2
  exit 1 ;;
esac
assert_journaled OrphanCluster "${CLUSTER_A}" "${CLUSTER_A_RID}"
assert_journaled OrphanInstance "${DB_A}" "${DB_A_RID}"
assert_journaled HeldCluster "${CLUSTER_HELD}" "${CLUSTER_HELD_RID}"
# AWS's deny text holds the account id and role ARN: a FAIL prints only the cdkd-authored head and
# the length.
INJECT_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${LOG_DIR}/inject.log")"
CLEANUP_HEAD="Failed to delete partially-created DBCluster OrphanCluster (${CLUSTER_A}): "
CLEANUP_LINE="$(grep -F "${CLEANUP_HEAD}" <<<"${INJECT_PLAIN}" | tail -n 1 || true)"
if [ -z "${CLEANUP_LINE}" ]; then
  echo "[verify] FAIL: step 2 printed no '${CLEANUP_HEAD}...' warning: the self-cleanup delete was not refused (output above)" >&2
  exit 1
fi
if ! grep -qE "partially-created DBCluster OrphanCluster \(${CLUSTER_A}\): [A-Za-z0-9]+\. Re-run with --verbose for AWS's own message\. THE CLUSTER" <<<"${CLEANUP_LINE}"; then
  echo "[verify] FAIL: the refused self-cleanup warning is not '${CLEANUP_HEAD}<ErrorClass>. Re-run with --verbose for AWS's own message. THE CLUSTER ...' (#2319); ${#CLEANUP_LINE} chars" >&2
  exit 1
fi
# The default state bucket name holds the account id, so blank the typed bucket before the
# account-id check.
if grep -F "partially-created DBCluster" <<<"${INJECT_PLAIN//"${STATE_BUCKET}"/<state-bucket>}" \
  | grep -F "${ACCOUNT_ID}" >/dev/null; then
  echo "[verify] FAIL: a partially-created DBCluster cleanup warning quotes AWS's text, with this account's id (#2319)" >&2
  exit 1
fi
if ! EVENT_KEYS_2="$(deployment_event_keys | LC_ALL=C comm -13 "${LOG_DIR}/event-keys-before-2" -)"; then
  echo "[verify] FAIL: could not list s3://${STATE_BUCKET}/${STATE_PREFIX}deployments/ after step 2" >&2
  exit 1
fi
# Keep inside LOG_DIR, which cleanup removes on every exit: it holds AWS text.
FAILED_2="${LOG_DIR}/failed-events-2.jsonl"
: > "${FAILED_2}"
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" - --quiet \
    | jq -c 'select(.eventType == "RESOURCE_FAILED")' >> "${FAILED_2}"
done <<< "${EVENT_KEYS_2}"
# Print only the cdkd-authored prefix before the colon, never AWS's text.
msg_prefix() { case "$1" in *:*) printf '%s' "${1%%:*}" ;; *) printf '<none>' ;; esac; }
assert_failed_event_redacted() { # usage: assert_failed_event_redacted <logicalId> <wrap prefix>
  local msg
  # Take one whole value, not a line: a message can span lines.
  msg="$(jq -rs --arg l "$1" '[.[] | select(.logicalId == $l) | .error.message // empty] | last // empty' "${FAILED_2}")"
  if [ -z "${msg}" ]; then
    echo "[verify] FAIL: no RESOURCE_FAILED event with an error message for $1 under s3://${STATE_BUCKET}/${STATE_PREFIX}deployments/ after step 2 (the #2319 checks below would pass for free)" >&2
    exit 1
  fi
  if ! grep -qE "$2: [A-Za-z0-9]+\. Re-run with --verbose for AWS's own message\." <<<"${msg}"; then
    echo "[verify] FAIL: $1's RESOURCE_FAILED message is not '$2: <ErrorClass>. Re-run with --verbose for AWS's own message.' (#2319); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
  if jq -r --arg l "$1" --arg b "${STATE_BUCKET}" \
    'select(.logicalId == $l) | .error.message // empty | split($b) | join("<state-bucket>")' "${FAILED_2}" \
    | grep -F "${ACCOUNT_ID}" >/dev/null; then
    echo "[verify] FAIL: $1's RESOURCE_FAILED message quotes AWS's text, with this account's id (#2319); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
}
assert_failed_event_redacted OrphanCluster "Failed to create DBCluster OrphanCluster"
assert_failed_event_redacted OrphanInstance "Failed to create DBInstance OrphanInstance"
rm -f "${FAILED_2}"
echo "[verify] step 2 ok: ${CLUSTER_A}, ${DB_A} and ${CLUSTER_HELD} are in AWS, journaled with their resource ids, with no state record"

aws rds wait db-cluster-available --db-cluster-identifier "${CLUSTER_A}" --region "${REGION}"
aws rds wait db-instance-available --db-instance-identifier "${DB_A}" --region "${REGION}"
aws rds wait db-cluster-available --db-cluster-identifier "${CLUSTER_HELD}" --region "${REGION}"

echo "[verify] step 3a: cdkd import adopts ${CLUSTER_HELD} as AdoptedCluster, spelled ${CLUSTER_HELD_ADOPTED} (go-to-k/cdkd#4692)"
if ! env WITH_ORPHANS=true ORPHAN_FIX_FORWARD=true ${CLI} import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --resource "AdoptedCluster=${CLUSTER_HELD_ADOPTED}" \
  --yes > "${LOG_DIR}/import.log" 2>&1; then
  sed 's/^/  /' "${LOG_DIR}/import.log" || true
  echo "[verify] FAIL: cdkd import of AdoptedCluster=${CLUSTER_HELD_ADOPTED} failed (output above)" >&2
  exit 1
fi
sed 's/^/  /' "${LOG_DIR}/import.log" || true
STATE_3A="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
ADOPTED_PID="$(printf '%s' "${STATE_3A}" | jq -r '.resources.AdoptedCluster.physicalId // "<absent>"')"
ADOPTED_RID="$(printf '%s' "${STATE_3A}" | jq -r '.resources.AdoptedCluster.attributes.DBClusterResourceId // "<absent>"')"
if [ "${ADOPTED_PID}" != "${CLUSTER_HELD}" ] || [ "${CLUSTER_HELD_ADOPTED}" = "${CLUSTER_HELD}" ]; then
  echo "[verify] FAIL: state records AdoptedCluster as '${ADOPTED_PID}' (expected ${CLUSTER_HELD}, as RDS stores it)" >&2
  exit 1
fi
if [ "${ADOPTED_RID}" != "${CLUSTER_HELD_RID}" ]; then
  echo "[verify] FAIL: AdoptedCluster's DBClusterResourceId is '${ADOPTED_RID}', not ${CLUSTER_HELD}'s ${CLUSTER_HELD_RID}: the record does not hold the journaled cluster" >&2
  exit 1
fi
# A record of an older version keeps the spelling the import was given (go-to-k/cdkd#9987).
printf '%s' "${STATE_3A}" | jq --arg id "${CLUSTER_HELD_ADOPTED}" '.resources.AdoptedCluster.physicalId = $id' \
  | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json --only-show-errors
ADOPTED_PID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.AdoptedCluster.physicalId // "<absent>"')"
if [ "${ADOPTED_PID}" != "${CLUSTER_HELD_ADOPTED}" ]; then
  echo "[verify] FAIL: state records AdoptedCluster as '${ADOPTED_PID}' (expected the mixed-case ${CLUSTER_HELD_ADOPTED} just written)" >&2
  exit 1
fi
echo "[verify] step 3a ok: AdoptedCluster records ${ADOPTED_PID}, the cluster journaled as ${CLUSTER_HELD}"

echo "[verify] step 3: the fix-forward (same logical ids, other identifiers)"
set +e
env WITH_ORPHANS=true ORPHAN_FIX_FORWARD=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" "${TIMEOUT_OVERRIDES[@]}" > "${LOG_DIR}/fix-forward.log" 2>&1
FF_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/fix-forward.log" || true
if [ "${FF_RC}" -ne 0 ]; then
  echo "[verify] FAIL: the fix-forward deploy exited ${FF_RC} (expected 0: the earlier cluster and instance are proven other resources and deleted, and AdoptedCluster's record tracks the held cluster -- output above)" >&2
  echo "         (before go-to-k/cdkd#4606 it exited 2 and left both)" >&2
  exit 1
fi
assert_gone "the rollback journal is still present after the fix-forward deploy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
aws rds wait db-cluster-deleted --db-cluster-identifier "${CLUSTER_A}" --region "${REGION}"
aws rds wait db-instance-deleted --db-instance-identifier "${DB_A}" --region "${REGION}"
assert_gone "the earlier attempt's DB cluster ${CLUSTER_A} still exists after the fix-forward deploy (go-to-k/cdkd#4606)" \
  aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_A}" --region "${REGION}"
assert_gone "the earlier attempt's DB instance ${DB_A} still exists after the fix-forward deploy (go-to-k/cdkd#4606)" \
  aws rds describe-db-instances --db-instance-identifier "${DB_A}" --region "${REGION}"
FF_CLUSTER_STATUS="$(aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_B}" --region "${REGION}" \
  --query 'DBClusters[0].Status' --output text)"
FF_DB_STATUS="$(aws rds describe-db-instances --db-instance-identifier "${DB_B}" --region "${REGION}" \
  --query 'DBInstances[0].DBInstanceStatus' --output text)"
if [ "${FF_CLUSTER_STATUS}" != "available" ] || [ "${FF_DB_STATUS}" != "available" ]; then
  echo "[verify] FAIL: the fix-forward cluster ${CLUSTER_B} is '${FF_CLUSTER_STATUS}' and instance ${DB_B} is '${FF_DB_STATUS}' (expected both available -- the settle must not delete the records' resources)" >&2
  exit 1
fi
if ! HELD_STATUS="$(aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_HELD}" --region "${REGION}" \
  --query "join(' ', [DBClusters[0].Status, DBClusters[0].DbClusterResourceId])" --output text 2>&1)"; then
  HELD_STATUS="<describe failed: ${HELD_STATUS}>"
fi
if [ "${HELD_STATUS}" != "available ${CLUSTER_HELD_RID}" ]; then
  echo "[verify] FAIL: the cluster AdoptedCluster holds (${CLUSTER_HELD}, ${CLUSTER_HELD_RID}) reads '${HELD_STATUS}' after the fix-forward (expected available -- the settle deleted a cluster a state record holds in another case, go-to-k/cdkd#4692)" >&2
  exit 1
fi
STATE_3="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
assert_record() { # usage: assert_record <logicalId> <identifier>
  local pid by
  pid="$(printf '%s' "${STATE_3}" | jq -r --arg l "$1" '.resources[$l].physicalId // "<absent>"')" || return 1
  by="$(printf '%s' "${STATE_3}" | jq -r --arg l "$1" '.resources[$l].provisionedBy // "<absent>"')" || return 1
  if [ "${pid}" != "$2" ] || [ "${by}" != "sdk" ]; then
    echo "[verify] FAIL: state records $1 as ${pid} via ${by} (expected $2 via sdk, where isSameResource lives)" >&2
    exit 1
  fi
}
assert_record OrphanCluster "${CLUSTER_B}"
assert_record OrphanInstance "${DB_B}"
assert_record AdoptedCluster "${CLUSTER_HELD_ADOPTED}"
SUBNET_GROUP="$(printf '%s' "${STATE_3}" | jq -r '.resources.SubnetGroup.physicalId // empty')"
VPC_ID="$(printf '%s' "${STATE_3}" | jq -r '[.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId] | first // empty')"
if [ -z "${SUBNET_GROUP}" ] || [ -z "${VPC_ID}" ]; then
  echo "[verify] FAIL: state names no DB subnet group ('${SUBNET_GROUP}') or VPC ('${VPC_ID}') after step 3" >&2
  exit 1
fi
for lid in OrphanCluster OrphanInstance; do
  if ! grep -q "deleting partially-created ${lid}" "${LOG_DIR}/fix-forward.log"; then
    echo "[verify] FAIL: the fix-forward deploy did not delete the earlier attempt's ${lid} (output above)" >&2
    exit 1
  fi
  if grep -q "Skipping failed CREATE of ${lid}" "${LOG_DIR}/fix-forward.log"; then
    echo "[verify] FAIL: the fix-forward deploy still warned about the earlier ${lid} instead of deleting it (output above)" >&2
    exit 1
  fi
done
if grep -q "partially-created HeldCluster" "${LOG_DIR}/fix-forward.log"; then
  echo "[verify] FAIL: the fix-forward deploy acted on HeldCluster, which AdoptedCluster holds (go-to-k/cdkd#4692; output above)" >&2
  exit 1
fi
echo "[verify] step 3 ok: the fix-forward deleted ${CLUSTER_A} and ${DB_A}, kept ${CLUSTER_B}, ${DB_B} and the adopted ${CLUSTER_HELD}, exited 0 and dropped the journal"

echo "[verify] step 4: destroy"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force "${TIMEOUT_OVERRIDES[@]}"
assert_gone "DB cluster ${CLUSTER_B} still exists after destroy" \
  aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_B}" --region "${REGION}"
assert_gone "DB instance ${DB_B} still exists after destroy" \
  aws rds describe-db-instances --db-instance-identifier "${DB_B}" --region "${REGION}"
assert_gone "DB cluster ${CLUSTER_HELD} (AdoptedCluster) still exists after destroy" \
  aws rds describe-db-clusters --db-cluster-identifier "${CLUSTER_HELD}" --region "${REGION}"
assert_gone "DB subnet group ${SUBNET_GROUP} still exists after destroy" \
  aws rds describe-db-subnet-groups --db-subnet-group-name "${SUBNET_GROUP}" --region "${REGION}"
assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "role ${DENY_ROLE} still exists after the run" \
  aws iam get-role --role-name "${DENY_ROLE}"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rds-fix-forward-orphan state teardown"

echo "[verify] PASS -- the fix-forward deleted the earlier failed CREATE's DB cluster and DB instance (go-to-k/cdkd#4606) and kept the one a record holds in another case (go-to-k/cdkd#4692)"
