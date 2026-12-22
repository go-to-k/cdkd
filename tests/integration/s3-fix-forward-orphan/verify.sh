#!/usr/bin/env bash
# Outside us-east-1, versioning/tagging/encryption/policy writes move a bucket's `CreationDate`;
# hence the us-west-2 default.
set -euo pipefail

# First-arg guard: without it, a non-aws command's "command not found" matches the not-found
# signature and passes silently.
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
# S3 propagates DeleteBucket to HeadBucket asynchronously, so retry the gone-probe.
assert_gone_eventually() { # usage: assert_gone_eventually "<desc>" aws s3api head-bucket ...
  local desc="$1"; shift
  for _ in $(seq 1 10); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 3
  done
  echo "FAIL: ${desc} (still present after 10 probes over ~30s)" >&2
  exit 1
}

REGION="${AWS_REGION:-us-west-2}"
export AWS_REGION="${REGION}"
STACK="CdkdS3FixForwardOrphan"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/s3-fix-forward-orphan"
CLI="node ${REPO_ROOT}/dist/cli.js"

# Source by absolute path, before the `cd` below, so the first `cleanup` already has it.
. "${REPO_ROOT}/tests/integration/s3-versions.sh"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

BASE_BUCKET="cdkd-s3ffo-base-${ACCOUNT_ID}"
BUCKET_A="cdkd-s3ffo-a-${ACCOUNT_ID}"
BUCKET_A_B="cdkd-s3ffo-a-b-${ACCOUNT_ID}"
BUCKET_C="cdkd-s3ffo-c-${ACCOUNT_ID}"
BUCKET_C_B="cdkd-s3ffo-c-b-${ACCOUNT_ID}"
BUCKET_D="cdkd-s3ffo-d-${ACCOUNT_ID}"
BUCKET_D_B="cdkd-s3ffo-d-b-${ACCOUNT_ID}"
BUCKET_E="cdkd-s3ffo-e-${ACCOUNT_ID}"
BUCKET_E_B="cdkd-s3ffo-e-b-${ACCOUNT_ID}"
BUCKET_F="cdkd-s3ffo-f-${ACCOUNT_ID}"
BUCKET_F_B="cdkd-s3ffo-f-b-${ACCOUNT_ID}"
ALL_BUCKETS=("${BASE_BUCKET}" "${BUCKET_A}" "${BUCKET_A_B}" "${BUCKET_C}" "${BUCKET_C_B}" "${BUCKET_D}" "${BUCKET_D_B}" "${BUCKET_E}" "${BUCKET_E_B}" "${BUCKET_F}" "${BUCKET_F_B}")

D_OBJECT_KEY="cdkd-integ/held-data.txt"

DENY_ROLE="${STACK}-no-tagging"
DENY_POLICY_NAME="create-without-configure"
DENY_ROLE_CREATED=""
# Stays unset until preconditions pass: before that, failure cleanup could delete another run's
# buckets or stack.
CLEANUP_ARMED=""
LOG_DIR="$(mktemp -d)"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# Normalized to the `Date#toISOString` form the provider journals; empty when unlisted.
listed_creation_date() { # usage: listed_creation_date <bucket>
  local raw
  raw="$(aws s3api list-buckets --prefix "$1" --region "${REGION}" \
    --query "Buckets[?Name=='$1'].CreationDate | [0]" --output text)" || return 1
  if [ -z "${raw}" ] || [ "${raw}" = "None" ]; then
    return 0
  fi
  node -e 'process.stdout.write(new Date(process.argv[1]).toISOString())' "${raw}"
}

CREATE_CFG=()
if [ "${REGION}" != "us-east-1" ]; then
  CREATE_CFG=(--create-bucket-configuration "LocationConstraint=${REGION}")
fi
# S3 answers `OperationAborted` for a few seconds after a same-name delete.
plant_bucket() { # usage: plant_bucket <bucket>
  local out
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if out="$(aws s3api create-bucket --bucket "$1" --region "${REGION}" ${CREATE_CFG[@]+"${CREATE_CFG[@]}"} 2>&1)"; then
      return 0
    fi
    if ! grep -q 'OperationAborted' <<<"${out}"; then
      echo "[verify] FAIL: create-bucket $1: ${out}" >&2
      return 1
    fi
    echo "  (create-bucket $1: OperationAborted, attempt ${attempt}/10)"
    sleep 5
  done
  echo "[verify] FAIL: create-bucket $1 still OperationAborted after 10 attempts" >&2
  return 1
}

delete_bucket_by_name() { ( # usage: delete_bucket_by_name <bucket>  (best-effort)
  set +eu
  aws s3api delete-bucket --bucket "$1" --region "${REGION}" >/dev/null 2>&1
  true
); }
empty_bucket_by_name() { ( # usage: empty_bucket_by_name <bucket>
  set +eu
  for v in $(aws s3api list-object-versions --bucket "$1" --region "${REGION}" --prefix "${D_OBJECT_KEY}" \
    --query '[Versions[].VersionId, DeleteMarkers[].VersionId][]' --output text 2>/dev/null); do
    [ "${v}" = "None" ] && continue
    aws s3api delete-object --bucket "$1" --region "${REGION}" --key "${D_OBJECT_KEY}" --version-id "${v}" >/dev/null 2>&1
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
    # cd first: a failure before the script's own `cd` would synthesize whatever app the caller's
    # cwd holds.
    (cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
    empty_bucket_by_name "${BUCKET_D}"
    empty_bucket_by_name "${BUCKET_E}"
    empty_bucket_by_name "${BUCKET_F}"
    for b in "${ALL_BUCKETS[@]}"; do
      delete_bucket_by_name "${b}"
    done
  elif [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) before the preconditions passed -- nothing of this run to clean up"
  fi
  # NONCURRENT only: after a failure, the live state.json may be the only record of what still
  # stands.
  if [ -n "${CLEANUP_ARMED}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent
  fi
  exit "${rc}"
}
trap cleanup EXIT
# Drop the EXIT trap first, or the handler's `exit` runs cleanup a second time.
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
for b in "${ALL_BUCKETS[@]}"; do
  assert_gone "precondition: bucket ${b} already exists (left by an earlier run); delete it first" \
    aws s3api head-bucket --bucket "${b}" --region "${REGION}"
done
assert_gone "precondition: role ${DENY_ROLE} already exists (left by an earlier run); delete it first" \
  aws iam get-role --role-name "${DENY_ROLE}"
CLEANUP_ARMED=1

echo "[verify] step 1: baseline deploy (BaseBucket)"
env -u WITH_ORPHANS -u ORPHAN_FIX_FORWARD ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
BASE_CREATED="$(listed_creation_date "${BASE_BUCKET}")"

echo "[verify] step 2: a role that may create a bucket and enable its versioning but neither tag nor delete it"
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# Tagging must stay an IMPLICIT deny (retried as IAM propagation; explicit fails fast).
# DeleteBucket is explicitly denied.
DENY_POLICY="$(node -e 'const [bucket,stack,acct]=process.argv.slice(1);process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],Resource:`arn:aws:s3:::${bucket}`},{Effect:"Allow",Action:["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],Resource:`arn:aws:s3:::${bucket}/cdkd/${stack}/*`},{Effect:"Allow",Action:["s3:CreateBucket","s3:PutBucketVersioning","s3:ListBucket","s3:GetBucketLocation"],Resource:`arn:aws:s3:::cdkd-s3ffo-*-${acct}`},{Effect:"Allow",Action:["s3:ListAllMyBuckets","cloudformation:Describe*","cloudformation:List*","ssm:GetParameter","ssm:GetParameters","kms:Decrypt","kms:GenerateDataKey","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Deny",Action:["s3:DeleteBucket"],Resource:`arn:aws:s3:::cdkd-s3ffo-*-${acct}`}]}))' "${STATE_BUCKET}" "${STACK}" "${ACCOUNT_ID}")"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=s3-fix-forward-orphan >/dev/null
DENY_ROLE_CREATED=1
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
DENY_CREDS=""
for _ in $(seq 1 24); do
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-s3-fix-forward \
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
# Not a here-string: bash 3.2 backs it with a temp file, and these are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# A profile would win over the key variables, so unset it; export in a subshell to keep keys out
# of argv.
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
# Wait for the EXPLICIT deny to bind. Probe an existing bucket: a missing one answers NoSuchBucket
# before any policy check.
DENY_PROBE=""
for _ in $(seq 1 24); do
  if DENY_PROBE="$(as_deny_role aws s3api delete-bucket --bucket "${BASE_BUCKET}" --region "${REGION}" 2>&1)"; then
    echo "[verify] FAIL: precondition -- ${DENY_ROLE} DELETED ${BASE_BUCKET} (its policy must refuse DeleteBucket)" >&2
    exit 1
  elif grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
    break
  fi
  sleep 5
done
if ! grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE}'s explicit deny on DeleteBucket never bound within 2 minutes (last answer: ${DENY_PROBE:-<allowed>})" >&2
  exit 1
fi

echo "[verify] step 2: --no-rollback deploy as ${DENY_ROLE}: every orphan CREATE fails after S3 made and versioned the bucket"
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
if ! grep -qF 'IAM-propagation retr' "${LOG_DIR}/inject.log"; then
  echo "[verify] FAIL: the refused tagging call was not retried as IAM propagation (no 'IAM-propagation retr' give-up line -- output above)" >&2
  exit 1
fi
for b in "${BUCKET_A}" "${BUCKET_C}" "${BUCKET_D}" "${BUCKET_E}" "${BUCKET_F}"; do
  if ! aws s3api head-bucket --bucket "${b}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] FAIL: bucket ${b} does not exist after step 2 -- its CREATE failed before CreateBucket returned (output above)" >&2
    exit 1
  fi
  B_VERSIONING="$(aws s3api get-bucket-versioning --bucket "${b}" --region "${REGION}" --query Status --output text)"
  if [ "${B_VERSIONING}" != "Enabled" ]; then
    echo "[verify] FAIL: bucket ${b}'s versioning reads '${B_VERSIONING}' after step 2 (expected Enabled: the CREATE must fail AFTER a configuration write)" >&2
    exit 1
  fi
done
STATE_2="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
for lid in OrphanA OrphanC OrphanD OrphanE OrphanF; do
  if [ "$(printf '%s' "${STATE_2}" | jq --arg l "${lid}" '.resources | has($l)')" != "false" ]; then
    echo "[verify] FAIL: state records ${lid} after step 2 (expected no record for a CREATE that threw)" >&2
    exit 1
  fi
done
JOURNAL_2="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
assert_journaled() { # usage: assert_journaled <logicalId> <bucket>
  local op created want
  created="$(listed_creation_date "$2")" || return 1
  if [ -z "${created}" ]; then
    echo "[verify] FAIL: ListBuckets does not list $2 after step 2" >&2
    exit 1
  fi
  want="$2|${REGION}|${created}"
  op="$(printf '%s' "${JOURNAL_2}" | jq -c --arg l "$1" '[.segments[-1].failedOperations[]? | select(.logicalId == $l)] | first // empty')" || return 1
  if [ -z "${op}" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalId // "<absent>"')" != "$2" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')" != "true" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.provisionedBy // "<absent>"')" != "sdk" ] \
    || [ "$(printf '%s' "${op}" | jq -r '.createdResourceIdentity // "<absent>"')" != "${want}" ]; then
    echo "[verify] FAIL: the journal does not carry $1's proven id $2 (via sdk) with its identity ${want} after step 2 (op: ${op:-<none>})" >&2
    exit 1
  fi
}
assert_journaled OrphanA "${BUCKET_A}"
assert_journaled OrphanC "${BUCKET_C}"
assert_journaled OrphanD "${BUCKET_D}"
assert_journaled OrphanE "${BUCKET_E}"
assert_journaled OrphanF "${BUCKET_F}"
C_CREATED="$(listed_creation_date "${BUCKET_C}")"
echo "[verify] step 2 ok: ${BUCKET_A} and ${BUCKET_C} are in AWS, journaled with their identities, with no state record"

echo "[verify] step 2b: ${BUCKET_C} is deleted and its name re-used outside the stack"
aws s3api delete-bucket --bucket "${BUCKET_C}" --region "${REGION}"
assert_gone_eventually "step 2b: ${BUCKET_C} survived its delete" \
  aws s3api head-bucket --bucket "${BUCKET_C}" --region "${REGION}"
plant_bucket "${BUCKET_C}"
C_MARKER="phase2b-$(date -u +%s)"
aws s3api put-bucket-tagging --bucket "${BUCKET_C}" --region "${REGION}" \
  --tagging "TagSet=[{Key=cdkd-integ-marker,Value=${C_MARKER}}]"
# Polled: ListBuckets can lag a create.
C2_CREATED=""
for _ in $(seq 1 20); do
  C2_CREATED="$(listed_creation_date "${BUCKET_C}")"
  if [ -n "${C2_CREATED}" ] && [ "${C2_CREATED}" != "${C_CREATED}" ]; then break; fi
  sleep 3
done
if [ -z "${C2_CREATED}" ] || [ "${C2_CREATED}" = "${C_CREATED}" ]; then
  echo "[verify] FAIL: premise -- the re-created ${BUCKET_C} reports CreationDate '${C2_CREATED}', the deleted one '${C_CREATED}': a CreationDate that does not change on re-create cannot tell the two apart (go-to-k/cdkd#4606's S3 identity is then unsound)" >&2
  exit 1
fi
echo "[verify] step 2b ok: ${BUCKET_C} re-created outside the stack (CreationDate ${C_CREATED} -> ${C2_CREATED})"

echo "[verify] step 2c: something writes data into ${BUCKET_D}"
D_CREATED="$(listed_creation_date "${BUCKET_D}")"
printf 'held by someone else\n' > "${LOG_DIR}/held-data.txt"
for b in "${BUCKET_D}" "${BUCKET_E}" "${BUCKET_F}"; do
  aws s3api put-object --bucket "${b}" --region "${REGION}" --key "${D_OBJECT_KEY}" \
    --body "${LOG_DIR}/held-data.txt" >/dev/null
done
# An object write must not move CreationDate, or step 3 tests the wrong guard. Polled to catch a
# late move.
D_CREATED_AFTER=""
for _ in 1 2 3 4 5; do
  D_CREATED_AFTER="$(listed_creation_date "${BUCKET_D}")"
  [ "${D_CREATED_AFTER}" != "${D_CREATED}" ] && break
  sleep 3
done
if [ -z "${D_CREATED}" ] || [ "${D_CREATED_AFTER}" != "${D_CREATED}" ]; then
  echo "[verify] FAIL: premise -- ${BUCKET_D}'s CreationDate moved from '${D_CREATED}' to '${D_CREATED_AFTER}' on an object write, so step 3 could not tell the never-empty guard from an identity mismatch" >&2
  exit 1
fi

echo "[verify] step 3: the fix-forward (same logical ids, other names)"
set +e
env WITH_ORPHANS=true ORPHAN_FIX_FORWARD=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/fix-forward.log" 2>&1
FF_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/fix-forward.log" || true
# Exit 2 means orphans were kept with warnings; any other code is a failed deploy or skipped
# warnings.
if [ "${FF_RC}" -ne 2 ]; then
  echo "[verify] FAIL: the fix-forward deploy exited ${FF_RC} (expected 2: OrphanC's re-used name and the D/E/F non-empty buckets are warned about and kept -- output above)" >&2
  exit 1
fi
if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: the fix-forward dropped the rollback journal (expected it kept with the D/E/F entries, whose deletes the never-empty guard skipped -- output above)" >&2
  exit 1
fi
JOURNAL_3="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"
J3_IDS="$(printf '%s' "${JOURNAL_3}" | jq -r '[.segments[].failedOperations[]? | select(.physicalIdRecoveredFromError == true) | .logicalId] | sort | join(",")')"
if [ "${J3_IDS}" != "OrphanD,OrphanE,OrphanF" ]; then
  echo "[verify] FAIL: after the fix-forward the journal keeps proven orphans [${J3_IDS}] (expected exactly [OrphanD,OrphanE,OrphanF])" >&2
  exit 1
fi
assert_gone_eventually "the earlier attempt's bucket ${BUCKET_A} still exists after the fix-forward deploy (go-to-k/cdkd#4606)" \
  aws s3api head-bucket --bucket "${BUCKET_A}" --region "${REGION}"
C_TAG="$(aws s3api get-bucket-tagging --bucket "${BUCKET_C}" --region "${REGION}" \
  --query "TagSet[?Key=='cdkd-integ-marker'].Value | [0]" --output text 2>&1)" || C_TAG="<get-bucket-tagging failed: ${C_TAG}>"
if [ "${C_TAG}" != "${C_MARKER}" ]; then
  echo "[verify] FAIL: the re-created ${BUCKET_C} was not left untouched by the fix-forward (marker tag '${C_TAG}', expected '${C_MARKER}')" >&2
  exit 1
fi
D_OBJECT="$(aws s3api head-object --bucket "${BUCKET_D}" --region "${REGION}" --key "${D_OBJECT_KEY}" \
  --query ContentLength --output text 2>&1)" || D_OBJECT="<head-object failed: ${D_OBJECT}>"
case "${D_OBJECT}" in
  ''|*[!0-9]*)
    echo "[verify] FAIL: ${BUCKET_D}'s object ${D_OBJECT_KEY} is gone after the fix-forward (${D_OBJECT}): a failed CREATE's orphan must never be emptied (go-to-k/cdkd#4606)" >&2
    exit 1
    ;;
esac
for b in "${BUCKET_A_B}" "${BUCKET_C_B}" "${BUCKET_D_B}" "${BUCKET_E_B}" "${BUCKET_F_B}" "${BASE_BUCKET}"; do
  if ! aws s3api head-bucket --bucket "${b}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] FAIL: the record's bucket ${b} is missing after the fix-forward (the settle must not delete the records' buckets)" >&2
    exit 1
  fi
done
if [ "$(listed_creation_date "${BASE_BUCKET}")" != "${BASE_CREATED}" ]; then
  echo "[verify] FAIL: ${BASE_BUCKET}'s CreationDate moved during the run (expected the baseline's ${BASE_CREATED})" >&2
  exit 1
fi
STATE_3="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
assert_record() { # usage: assert_record <logicalId> <bucket>
  local pid by
  pid="$(printf '%s' "${STATE_3}" | jq -r --arg l "$1" '.resources[$l].physicalId // "<absent>"')" || return 1
  by="$(printf '%s' "${STATE_3}" | jq -r --arg l "$1" '.resources[$l].provisionedBy // "<absent>"')" || return 1
  if [ "${pid}" != "$2" ] || [ "${by}" != "sdk" ]; then
    echo "[verify] FAIL: state records $1 as ${pid} via ${by} (expected $2 via sdk, where isSameResource lives)" >&2
    exit 1
  fi
}
assert_record OrphanA "${BUCKET_A_B}"
assert_record OrphanC "${BUCKET_C_B}"
assert_record OrphanD "${BUCKET_D_B}"
assert_record OrphanE "${BUCKET_E_B}"
assert_record OrphanF "${BUCKET_F_B}"
assert_record BaseBucket "${BASE_BUCKET}"
FF_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/fix-forward.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF 'deleting partially-created OrphanA' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the fix-forward deploy did not delete the earlier attempt's OrphanA (output above)" >&2
  exit 1
fi
if grep -qF 'OrphanA (AWS::S3::Bucket), which a failed deploy' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the fix-forward deploy still warned about the earlier OrphanA instead of deleting it (output above)" >&2
  exit 1
fi
# Sentinel: OrphanC's warning shares this head, so a reword cannot silently blind the OrphanA
# check.
if ! grep -qF 'OrphanC (AWS::S3::Bucket), which a failed deploy' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the settle's keep-warning head changed (no 'OrphanC (AWS::S3::Bucket), which a failed deploy' in the output): update the OrphanA check above" >&2
  exit 1
fi
if grep -qF 'deleting partially-created OrphanC' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the fix-forward deploy tried to delete OrphanC's re-used name (output above)" >&2
  exit 1
fi
if ! grep -qF 'cdkd never empties such a bucket' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the fix-forward deploy did not say why it kept OrphanD's non-empty bucket (output above)" >&2
  exit 1
fi
if ! grep -qF 'is not deleted: the resource now under its physical id is another one' <<<"${FF_FLAT}"; then
  echo "[verify] FAIL: the fix-forward deploy did not warn that OrphanC's name now holds another bucket (output above)" >&2
  exit 1
fi
echo "[verify] step 3 ok: the fix-forward deleted ${BUCKET_A}, kept the re-created ${BUCKET_C} untouched and ${BUCKET_D} with its data, and the records hold the -b buckets (rc=${FF_RC})"

echo "[verify] step 3b: OrphanD emptied by hand; the next deploy's settle deletes it"
D_CREATED_BEFORE_EMPTY="$(listed_creation_date "${BUCKET_D}")"
empty_bucket_by_name "${BUCKET_D}"
D_LEFT="$(aws s3api list-object-versions --bucket "${BUCKET_D}" --region "${REGION}" \
  --query 'length([Versions || `[]`, DeleteMarkers || `[]`][])' --output text)"
if [ "${D_LEFT}" != "0" ]; then
  echo "[verify] FAIL: ${BUCKET_D} still holds ${D_LEFT} object version(s) after emptying it" >&2
  exit 1
fi
D_CREATED_AFTER_EMPTY=""
for _ in 1 2 3 4 5; do
  D_CREATED_AFTER_EMPTY="$(listed_creation_date "${BUCKET_D}")"
  [ "${D_CREATED_AFTER_EMPTY}" != "${D_CREATED_BEFORE_EMPTY}" ] && break
  sleep 3
done
if [ -z "${D_CREATED_BEFORE_EMPTY}" ] || [ "${D_CREATED_AFTER_EMPTY}" != "${D_CREATED_BEFORE_EMPTY}" ]; then
  echo "[verify] FAIL: premise -- ${BUCKET_D}'s CreationDate moved from '${D_CREATED_BEFORE_EMPTY}' to '${D_CREATED_AFTER_EMPTY}' when it was emptied, so the settle cannot prove it again" >&2
  exit 1
fi
set +e
env WITH_ORPHANS=true ORPHAN_FIX_FORWARD=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/settle-d.log" 2>&1
SD_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/settle-d.log" || true
if [ "${SD_RC}" -ne 2 ]; then
  echo "[verify] FAIL: the deploy after emptying ${BUCKET_D} exited ${SD_RC} (expected 2: its settle deletes the now-empty orphan and keeps the non-empty ${BUCKET_E} / ${BUCKET_F} -- output above)" >&2
  exit 1
fi
SD_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/settle-d.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF 'deleting partially-created OrphanD' <<<"${SD_FLAT}"; then
  echo "[verify] FAIL: the deploy after emptying ${BUCKET_D} did not delete it (output above)" >&2
  exit 1
fi
assert_gone_eventually "step 3b: ${BUCKET_D} still exists after the settle that deleted it" \
  aws s3api head-bucket --bucket "${BUCKET_D}" --region "${REGION}"
J3B_IDS="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - | jq -r '[.segments[].failedOperations[]? | select(.physicalIdRecoveredFromError == true) | .logicalId] | sort | join(",")')"
if [ "${J3B_IDS}" != "OrphanE,OrphanF" ]; then
  echo "[verify] FAIL: after the settle deleted ${BUCKET_D} the journal keeps proven orphans [${J3B_IDS}] (expected exactly [OrphanE,OrphanF])" >&2
  exit 1
fi
echo "[verify] step 3b ok: the settle deleted the emptied ${BUCKET_D} and kept the non-empty E and F in the journal"

echo "[verify] step 4: the user cleans up E and F by hand and runs cdkd destroy, not another deploy"
aws s3api delete-bucket --bucket "${BUCKET_C}" --region "${REGION}"
E_CREATED_BEFORE_EMPTY="$(listed_creation_date "${BUCKET_E}")"
empty_bucket_by_name "${BUCKET_E}"
E_LEFT="$(aws s3api list-object-versions --bucket "${BUCKET_E}" --region "${REGION}" \
  --query 'length([Versions || `[]`, DeleteMarkers || `[]`][])' --output text)"
if [ "${E_LEFT}" != "0" ]; then
  echo "[verify] FAIL: ${BUCKET_E} still holds ${E_LEFT} object version(s) after emptying it" >&2
  exit 1
fi
E_CREATED_AFTER_EMPTY=""
for _ in 1 2 3 4 5; do
  E_CREATED_AFTER_EMPTY="$(listed_creation_date "${BUCKET_E}")"
  [ "${E_CREATED_AFTER_EMPTY}" != "${E_CREATED_BEFORE_EMPTY}" ] && break
  sleep 3
done
if [ -z "${E_CREATED_BEFORE_EMPTY}" ] || [ "${E_CREATED_AFTER_EMPTY}" != "${E_CREATED_BEFORE_EMPTY}" ]; then
  echo "[verify] FAIL: premise -- ${BUCKET_E}'s CreationDate moved from '${E_CREATED_BEFORE_EMPTY}' to '${E_CREATED_AFTER_EMPTY}' when it was emptied, so the destroy cannot prove it again" >&2
  exit 1
fi
empty_bucket_by_name "${BUCKET_F}"
F_LEFT="$(aws s3api list-object-versions --bucket "${BUCKET_F}" --region "${REGION}" \
  --query 'length([Versions || `[]`, DeleteMarkers || `[]`][])' --output text)"
if [ "${F_LEFT}" != "0" ]; then
  echo "[verify] FAIL: ${BUCKET_F} still holds ${F_LEFT} object version(s) after emptying it" >&2
  exit 1
fi
aws s3api delete-bucket --bucket "${BUCKET_F}" --region "${REGION}"
# The replay's identity read calls GetBucketLocation first, so wait until that reports the bucket
# gone.
assert_gone_eventually "step 4: ${BUCKET_F} still located after its delete" \
  aws s3api get-bucket-location --bucket "${BUCKET_F}" --region "${REGION}"
set +e
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/destroy.log" 2>&1
DESTROY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/destroy.log" || true
DS_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/destroy.log" | tr '\n' ' ' | tr -s ' ')"
if grep -qF 'which is not the resource state tracks under this id' <<<"${DS_FLAT}"; then
  echo "[verify] FAIL: the destroy skipped a kept orphan unchecked (\"manual attention\", go-to-k/cdkd#4754 -- output above)" >&2
  exit 1
fi
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "[verify] FAIL: the destroy exited ${DESTROY_RC} (expected 0: ${BUCKET_E} deleted, ${BUCKET_F} found gone -- output above)" >&2
  exit 1
fi
if ! grep -qF 'deleting partially-created OrphanE' <<<"${DS_FLAT}"; then
  echo "[verify] FAIL: the destroy did not delete OrphanE's emptied bucket (output above)" >&2
  exit 1
fi
if ! grep -qF 'partially-created OrphanF (AWS::S3::Bucket) is already gone' <<<"${DS_FLAT}"; then
  echo "[verify] FAIL: the destroy did not settle OrphanF's hand-deleted bucket as gone (output above)" >&2
  exit 1
fi
echo "[verify] step 4 ok: the destroy deleted ${BUCKET_E}, found ${BUCKET_F} gone, exited 0"
for b in "${ALL_BUCKETS[@]}"; do
  assert_gone_eventually "bucket ${b} still exists after destroy" \
    aws s3api head-bucket --bucket "${b}" --region "${REGION}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "role ${DENY_ROLE} still exists after the run" \
  aws iam get-role --role-name "${DENY_ROLE}"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "s3-fix-forward-orphan state teardown"

echo "[verify] PASS -- the fix-forward deleted the earlier failed CREATE's bucket and kept one whose name was re-used (go-to-k/cdkd#4606); a later destroy re-checked the kept orphans (go-to-k/cdkd#4754)"
