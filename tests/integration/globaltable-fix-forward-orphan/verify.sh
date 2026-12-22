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
assert_gone_eventually() { # usage: assert_gone_eventually "<desc>" aws dynamodb describe-table ...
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdGlobalTableFixForwardOrphan"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/globaltable-fix-forward-orphan"
CLI="node ${REPO_ROOT}/dist/cli.js"

# Source by absolute path before the `cd`, so the first `cleanup` already has these helpers.
. "${REPO_ROOT}/tests/integration/s3-versions.sh"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

# Table names must match lib/globaltable-fix-forward-orphan-stack.ts.
BASE_TABLE="cdkd-gtffo-base"
TABLE_A="cdkd-gtffo-a"
TABLE_A_B="cdkd-gtffo-a-b"
TABLE_C="cdkd-gtffo-c"
TABLE_C_B="cdkd-gtffo-c-b"
ALL_TABLES=("${BASE_TABLE}" "${TABLE_A}" "${TABLE_A_B}" "${TABLE_C}" "${TABLE_C_B}")

DENY_ROLE="${STACK}-no-ttl"
DENY_POLICY_NAME="create-without-configure"
DENY_ROLE_CREATED=""
# Armed only after preconditions pass: earlier, the tables or stack may belong to another run and
# must not be deleted.
CLEANUP_ARMED=""
LOG_DIR="$(mktemp -d)"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

table_id() { # usage: table_id <table>  (empty when the read answers nothing)
  aws dynamodb describe-table --table-name "$1" --region "${REGION}" \
    --query 'Table.TableId' --output text
}

delete_table_by_name() { ( # usage: delete_table_by_name <table>  (best-effort)
  set +eu
  aws dynamodb delete-table --table-name "$1" --region "${REGION}" >/dev/null 2>&1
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
    # cd to the fixture: an early failure would otherwise synthesize whatever app is in the
    # caller's cwd.
    (cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
    for t in "${ALL_TABLES[@]}"; do
      delete_table_by_name "${t}"
    done
    for t in "${ALL_TABLES[@]}"; do
      aws dynamodb wait table-not-exists --table-name "${t}" --region "${REGION}" >/dev/null 2>&1 \
        || echo "[verify] WARN: table ${t} could not be confirmed deleted; delete it by hand" >&2
    done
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
# Drop the EXIT trap first, or cleanup runs a second time.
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
for t in "${ALL_TABLES[@]}"; do
  assert_gone "precondition: table ${t} already exists (left by an earlier run); delete it first" \
    aws dynamodb describe-table --table-name "${t}" --region "${REGION}"
done
assert_gone "precondition: role ${DENY_ROLE} already exists (left by an earlier run); delete it first" \
  aws iam get-role --role-name "${DENY_ROLE}"
CLEANUP_ARMED=1

echo "[verify] step 1: baseline deploy (BaseTable)"
env -u WITH_ORPHANS -u ORPHAN_FIX_FORWARD ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
BASE_ID="$(table_id "${BASE_TABLE}")"

echo "[verify] step 2: a role that may create a table but neither set its TTL nor delete it"
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# UpdateTimeToLive and DeleteTable are explicitly denied on purpose: each CREATE fails after the
# table exists and cannot clean it up.
DENY_POLICY="$(node -e 'const [bucket,stack,acct,region]=process.argv.slice(1);const tables=`arn:aws:dynamodb:${region}:${acct}:table/cdkd-gtffo-*`;process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],Resource:`arn:aws:s3:::${bucket}`},{Effect:"Allow",Action:["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],Resource:`arn:aws:s3:::${bucket}/cdkd/${stack}/*`},{Effect:"Allow",Action:["dynamodb:CreateTable","dynamodb:TagResource","dynamodb:DescribeTable","dynamodb:ListTagsOfResource","dynamodb:DescribeTimeToLive","dynamodb:DescribeContinuousBackups"],Resource:tables},{Effect:"Allow",Action:["ssm:GetParameter","ssm:GetParameters"],Resource:`arn:aws:ssm:*:${acct}:parameter/cdk-bootstrap/*`},{Effect:"Allow",Action:["kms:Decrypt","kms:GenerateDataKey"],Resource:`arn:aws:kms:*:${acct}:key/*`,Condition:{StringLike:{"kms:ViaService":"s3.*.amazonaws.com"}}},{Effect:"Allow",Action:["cloudformation:Describe*","cloudformation:List*","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Deny",Action:["dynamodb:UpdateTimeToLive","dynamodb:DeleteTable"],Resource:tables}]}))' "${STATE_BUCKET}" "${STACK}" "${ACCOUNT_ID}" "${REGION}")"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=globaltable-fix-forward-orphan >/dev/null
DENY_ROLE_CREATED=1
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
DENY_CREDS=""
for _ in $(seq 1 24); do
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-globaltable-fix-forward \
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
# No here-string: bash 3.2 backs it with a temp file, and these are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# Unset the profile (it would beat the key variables); export in a subshell so keys never appear
# in argv.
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
# Wait for the EXPLICIT deny: before it binds, the deploy fails ahead of any CREATE. The
# delete-table probe is refused either way.
DENY_PROBE=""
for _ in $(seq 1 24); do
  if DENY_PROBE="$(as_deny_role aws dynamodb delete-table --table-name "${BASE_TABLE}" --region "${REGION}" 2>&1)"; then
    echo "[verify] FAIL: precondition -- ${DENY_ROLE} DELETED ${BASE_TABLE} (its policy must refuse DeleteTable)" >&2
    exit 1
  elif grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
    break
  fi
  sleep 5
done
if ! grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE}'s explicit deny on DeleteTable never bound within 2 minutes (last answer: ${DENY_PROBE:-<allowed>})" >&2
  exit 1
fi
ALLOW_PROBE=""
for _ in $(seq 1 24); do
  if ALLOW_PROBE="$(as_deny_role aws dynamodb describe-table --table-name "${BASE_TABLE}" --region "${REGION}" \
    --query 'Table.TableName' --output text 2>&1)" && [ "${ALLOW_PROBE}" = "${BASE_TABLE}" ]; then
    break
  fi
  ALLOW_PROBE=""
  sleep 5
done
if [ -z "${ALLOW_PROBE}" ]; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE} could not DescribeTable ${BASE_TABLE} within 2 minutes" >&2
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
echo "[verify] step 2: --no-rollback deploy as ${DENY_ROLE}: every orphan CREATE fails after DynamoDB made the table"
set +e
as_deny_role env -u ORPHAN_FIX_FORWARD WITH_ORPHANS=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/inject.log" 2>&1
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
for t in "${TABLE_A}" "${TABLE_C}"; do
  if gone_probe aws dynamodb describe-table --table-name "${t}" --region "${REGION}"; then
    echo "[verify] FAIL: table ${t} does not exist after step 2 -- its CREATE failed before CreateTable returned (output above)" >&2
    exit 1
  fi
  T_TTL="$(aws dynamodb describe-time-to-live --table-name "${t}" --region "${REGION}" \
    --query 'TimeToLiveDescription.TimeToLiveStatus' --output text)"
  if [ "${T_TTL}" != "DISABLED" ]; then
    echo "[verify] FAIL: table ${t}'s TTL reads '${T_TTL}' after step 2 (expected DISABLED: the CREATE must fail on UpdateTimeToLive)" >&2
    exit 1
  fi
done
STATE_2="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
for lid in OrphanA OrphanC; do
  if [ "$(printf '%s' "${STATE_2}" | jq --arg l "${lid}" '.resources | has($l)')" != "false" ]; then
    echo "[verify] FAIL: state records ${lid} after step 2 (expected no record for a CREATE that threw)" >&2
    exit 1
  fi
done
JOURNAL_2="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
assert_journaled() { # usage: assert_journaled <logicalId> <table>
  local op want
  want="$(table_id "$2")" || { echo "[verify] FAIL: DescribeTable $2 failed after step 2 (output above)" >&2; exit 1; }
  if [ -z "${want}" ] || [ "${want}" = "None" ]; then
    echo "[verify] FAIL: DescribeTable reports no TableId for $2 after step 2" >&2
    exit 1
  fi
  op="$(printf '%s' "${JOURNAL_2}" | jq -c --arg l "$1" '[.segments[-1].failedOperations[]? | select(.logicalId == $l)] | first // empty')" || { echo "[verify] FAIL: could not read $1 from the rollback journal after step 2" >&2; exit 1; }
  if [ -z "${op}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalId // "<absent>"')" != "$2" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')" != "true" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.provisionedBy // "<absent>"')" != "sdk" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.createdResourceIdentity // "<absent>"')" != "${want}" ]; then
    echo "[verify] FAIL: the journal does not carry $1's proven id $2 (via sdk) with its identity ${want} after step 2 (op: ${op:-<none>})" >&2
    exit 1
  fi
}
assert_journaled OrphanA "${TABLE_A}"
assert_journaled OrphanC "${TABLE_C}"
C_ID="$(table_id "${TABLE_C}")"
# AWS's error text carries the account id and role ARN: a FAIL here prints only cdkd's own head
# and the length.
INJECT_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${LOG_DIR}/inject.log")"
for t in "${TABLE_A}" "${TABLE_C}"; do
  cleanup_head="Partial-create cleanup failed for ${t}: "
  cleanup_line="$(grep -F "${cleanup_head}" <<<"${INJECT_PLAIN}" | tail -n 1 || true)"
  if [ -z "${cleanup_line}" ]; then
    echo "[verify] FAIL: step 2 printed no '${cleanup_head}...' warning: the cleanup DeleteTable was not refused (output above)" >&2
    exit 1
  fi
  if ! grep -qE "Partial-create cleanup failed for ${t}: [A-Za-z0-9]+\. Re-run with --verbose for AWS's own message\. To remove" <<<"${cleanup_line}"; then
    echo "[verify] FAIL: the refused cleanup warning for ${t} is not '${cleanup_head}<ErrorClass>. Re-run with --verbose for AWS's own message. To remove ...' (#2319); ${#cleanup_line} chars" >&2
    exit 1
  fi
done
if grep -F "Partial-create cleanup" <<<"${INJECT_PLAIN}" | grep -F "${ACCOUNT_ID}" >/dev/null; then
  echo "[verify] FAIL: a partial-create cleanup warning quotes AWS's text, with this account's id (#2319)" >&2
  exit 1
fi
if ! EVENT_KEYS_2="$(deployment_event_keys | LC_ALL=C comm -13 "${LOG_DIR}/event-keys-before-2" -)"; then
  echo "[verify] FAIL: could not list s3://${STATE_BUCKET}/${STATE_PREFIX}deployments/ after step 2" >&2
  exit 1
fi
# Keep inside LOG_DIR, which `cleanup` removes: the file holds AWS error text.
FAILED_2="${LOG_DIR}/failed-events-2.jsonl"
: > "${FAILED_2}"
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" - --quiet \
    | jq -c 'select(.eventType == "RESOURCE_FAILED")' >> "${FAILED_2}"
done <<< "${EVENT_KEYS_2}"
# Print only cdkd's prefix, never AWS's text; a message with no colon has no cdkd prefix.
msg_prefix() { case "$1" in *:*) printf '%s' "${1%%:*}" ;; *) printf '<none>' ;; esac; }
assert_failed_event_redacted() { # usage: assert_failed_event_redacted <logicalId> <wrap prefix>
  local msg
  # Slurp into one value: a message can span lines.
  msg="$(jq -rs --arg l "$1" '[.[] | select(.logicalId == $l) | .error.message // empty] | last // empty' "${FAILED_2}")"
  if [ -z "${msg}" ]; then
    echo "[verify] FAIL: no RESOURCE_FAILED event with an error message for $1 under s3://${STATE_BUCKET}/${STATE_PREFIX}deployments/ after step 2 (the #2319 checks below would pass for free)" >&2
    exit 1
  fi
  if ! grep -qE "$2: [A-Za-z0-9]+\. Re-run with --verbose for AWS's own message\." <<<"${msg}"; then
    echo "[verify] FAIL: $1's RESOURCE_FAILED message is not '$2: <ErrorClass>. Re-run with --verbose for AWS's own message.' (#2319); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
  if jq -r --arg l "$1" 'select(.logicalId == $l) | .error.message // empty' "${FAILED_2}" \
    | grep -F "${ACCOUNT_ID}" >/dev/null; then
    echo "[verify] FAIL: $1's RESOURCE_FAILED message quotes AWS's text, with this account's id (#2319); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
}
assert_failed_event_redacted OrphanA "Failed to create DynamoDB GlobalTable OrphanA"
assert_failed_event_redacted OrphanC "Failed to create DynamoDB GlobalTable OrphanC"
rm -f "${FAILED_2}"
echo "[verify] step 2 ok: ${TABLE_A} and ${TABLE_C} are in AWS, journaled with their TableIds, with no state record"

echo "[verify] step 2b: ${TABLE_C} is deleted and its name re-used outside the stack"
aws dynamodb delete-table --table-name "${TABLE_C}" --region "${REGION}" >/dev/null
assert_gone_eventually "step 2b: ${TABLE_C} survived its delete" \
  aws dynamodb describe-table --table-name "${TABLE_C}" --region "${REGION}"
C_MARKER="phase2b-$(date -u +%s)"
aws dynamodb create-table --table-name "${TABLE_C}" --region "${REGION}" \
  --attribute-definitions AttributeName=id,AttributeType=S \
  --key-schema AttributeName=id,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST \
  --tags "Key=cdkd-integ-marker,Value=${C_MARKER}" >/dev/null
aws dynamodb wait table-exists --table-name "${TABLE_C}" --region "${REGION}"
C_ARN="$(aws dynamodb describe-table --table-name "${TABLE_C}" --region "${REGION}" --query 'Table.TableArn' --output text)"
C2_ID="$(table_id "${TABLE_C}")"
if [ -z "${C2_ID}" ] || [ "${C2_ID}" = "None" ] || [ "${C2_ID}" = "${C_ID}" ]; then
  echo "[verify] FAIL: premise -- the re-created ${TABLE_C} reports TableId '${C2_ID}', the deleted one '${C_ID}': a TableId that does not change on re-create cannot tell the two apart (go-to-k/cdkd#4606's DynamoDB global table identity is then unsound)" >&2
  exit 1
fi
echo "[verify] step 2b ok: ${TABLE_C} re-created outside the stack (TableId ${C_ID} -> ${C2_ID})"

echo "[verify] step 3: the fix-forward (same logical ids, other names)"
set +e
env WITH_ORPHANS=true ORPHAN_FIX_FORWARD=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/fix-forward.log" 2>&1
FF_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/fix-forward.log" || true
if [ "${FF_RC}" -ne 2 ]; then
  echo "[verify] FAIL: the fix-forward deploy exited ${FF_RC} (expected 2: OrphanC's re-used name is warned about and kept -- output above)" >&2
  exit 1
fi
assert_gone_eventually "the earlier attempt's table ${TABLE_A} still exists after the fix-forward deploy (go-to-k/cdkd#4606)" \
  aws dynamodb describe-table --table-name "${TABLE_A}" --region "${REGION}"
C_TAG="$(aws dynamodb list-tags-of-resource --resource-arn "${C_ARN}" --region "${REGION}" \
  --query "Tags[?Key=='cdkd-integ-marker'].Value | [0]" --output text 2>&1)" || C_TAG="<list-tags-of-resource failed: ${C_TAG}>"
if [ "${C_TAG}" != "${C_MARKER}" ] || [ "$(table_id "${TABLE_C}")" != "${C2_ID}" ]; then
  echo "[verify] FAIL: the re-created ${TABLE_C} was not left untouched by the fix-forward (marker tag '${C_TAG}', expected '${C_MARKER}'; TableId expected ${C2_ID})" >&2
  exit 1
fi
assert_gone "the fix-forward kept the rollback journal (expected it removed: OrphanA deleted, OrphanC warned about)" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
for t in "${TABLE_A_B}" "${TABLE_C_B}" "${BASE_TABLE}"; do
  if gone_probe aws dynamodb describe-table --table-name "${t}" --region "${REGION}"; then
    echo "[verify] FAIL: the record's table ${t} is missing after the fix-forward (the settle must not delete the records' tables)" >&2
    exit 1
  fi
done
if [ "$(table_id "${BASE_TABLE}")" != "${BASE_ID}" ]; then
  echo "[verify] FAIL: ${BASE_TABLE}'s TableId changed during the run (expected the baseline's ${BASE_ID})" >&2
  exit 1
fi
STATE_3="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
assert_record() { # usage: assert_record <logicalId> <table>
  local pid by
  pid="$(printf '%s' "${STATE_3}" | jq -r --arg l "$1" '.resources[$l].physicalId // "<absent>"')" || { echo "[verify] FAIL: could not read $1 from the state record after step 3" >&2; exit 1; }
  by="$(printf '%s' "${STATE_3}" | jq -r --arg l "$1" '.resources[$l].provisionedBy // "<absent>"')" || { echo "[verify] FAIL: could not read $1 from the state record after step 3" >&2; exit 1; }
  if [ "${pid}" != "$2" ] || [ "${by}" != "sdk" ]; then
    echo "[verify] FAIL: state records $1 as ${pid} via ${by} (expected $2 via sdk, where isSameResource lives)" >&2
    exit 1
  fi
}
assert_record OrphanA "${TABLE_A_B}"
assert_record OrphanC "${TABLE_C_B}"
assert_record BaseTable "${BASE_TABLE}"
FF_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/fix-forward.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF 'deleting partially-created OrphanA' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the fix-forward deploy did not delete the earlier attempt's OrphanA (output above)" >&2
  exit 1
fi
if grep -qF 'OrphanA (AWS::DynamoDB::GlobalTable), which a failed deploy' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the fix-forward deploy still warned about the earlier OrphanA instead of deleting it (output above)" >&2
  exit 1
fi
# Guards the negative OrphanA grep: OrphanC's warning has the same head, so a reworded head fails
# here.
if ! grep -qF 'OrphanC (AWS::DynamoDB::GlobalTable), which a failed deploy' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the settle's keep-warning head changed (no 'OrphanC (AWS::DynamoDB::GlobalTable), which a failed deploy' in the output): update the OrphanA check above" >&2
  exit 1
fi
if grep -qF 'deleting partially-created OrphanC' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the fix-forward deploy tried to delete OrphanC's re-used name (output above)" >&2
  exit 1
fi
if ! grep -qF 'is not deleted: the resource now under its physical id is another one' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the fix-forward deploy did not warn that OrphanC's name now holds another table (output above)" >&2
  exit 1
fi
echo "[verify] step 3 ok: the fix-forward deleted ${TABLE_A}, kept the re-created ${TABLE_C} untouched, and the records hold the -b tables (rc=${FF_RC})"

echo "[verify] step 4: delete the re-created ${TABLE_C} (this run's, no record's), then destroy"
aws dynamodb delete-table --table-name "${TABLE_C}" --region "${REGION}" >/dev/null
assert_gone_eventually "step 4: ${TABLE_C} survived its delete" \
  aws dynamodb describe-table --table-name "${TABLE_C}" --region "${REGION}"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
for t in "${ALL_TABLES[@]}"; do
  assert_gone_eventually "table ${t} still exists after destroy" \
    aws dynamodb describe-table --table-name "${t}" --region "${REGION}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "role ${DENY_ROLE} still exists after the run" \
  aws iam get-role --role-name "${DENY_ROLE}"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "globaltable-fix-forward-orphan state teardown"

echo "[verify] PASS -- the fix-forward deleted the earlier failed CREATE's global table and kept one whose name was re-used (go-to-k/cdkd#4606)"
