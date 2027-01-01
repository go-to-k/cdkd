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

STACK_A="CdkdTokenScopeA"
STACK_B="CdkdTokenScopeB"
STACK_NET="CdkdTokenScopeNet"
STACK_FSX_A="CdkdTokenScopeFsxA"
STACK_FSX_B="CdkdTokenScopeFsxB"
REGION="${AWS_REGION:-us-east-1}"
# Literals, so neither cleanup filter can collapse to the empty string.
FS_TOKEN_PREFIX="cdkd-TokenScopeFs-"
OAI_COMMENT="cdkd-token-scope-4428"
FSX_TAG_VALUE="stack-copy-create-tokens"
DEPLOY_LOG="$(mktemp)"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

state_key() { printf 'cdkd/%s/%s/state.json' "$1" "${REGION}"; }
ledger_key() { printf 'cdkd/%s/%s/create-tokens.json' "$1" "${REGION}"; }

sweep_orphans() {
  (
    set +eu
    for fs in $(aws efs describe-file-systems --region "${REGION}" \
      --query "FileSystems[?starts_with(CreationToken, '${FS_TOKEN_PREFIX}')].FileSystemId" \
      --output text 2>/dev/null); do
      [ "${fs}" = "None" ] && continue
      echo "    sweeping file system ${fs}"
      # EFS refuses the delete while the file system is still being created.
      for _i in $(seq 1 24); do
        aws efs delete-file-system --file-system-id "${fs}" --region "${REGION}" >/dev/null 2>&1 && break
        [ "$(aws efs describe-file-systems --file-system-id "${fs}" --region "${REGION}" \
          --query 'FileSystems[0].LifeCycleState' --output text 2>/dev/null)" = "creating" ] || break
        sleep 5
      done
    done
    for oai in $(aws cloudfront list-cloud-front-origin-access-identities \
      --query "CloudFrontOriginAccessIdentityList.Items[?Comment=='${OAI_COMMENT}'].Id" \
      --output text 2>/dev/null); do
      [ "${oai}" = "None" ] && continue
      etag=$(aws cloudfront get-cloud-front-origin-access-identity --id "${oai}" \
        --query ETag --output text 2>/dev/null)
      [ -n "${etag}" ] || continue
      echo "    sweeping origin access identity ${oai}"
      aws cloudfront delete-cloud-front-origin-access-identity --id "${oai}" \
        --if-match "${etag}" >/dev/null 2>&1
    done
  )
}

# A live FSx file system holds an ENI in the Net subnet: delete and wait before destroying Net.
sweep_fsx_and_wait() {
  (
    set +eu
    local ids fsx_id _i out
    ids=$(aws fsx describe-file-systems --region "${REGION}" \
      --query "FileSystems[?Tags[?Key=='cdkd-integ' && Value=='${FSX_TAG_VALUE}']].FileSystemId" \
      --output text 2>/dev/null)
    [ "${ids}" = "None" ] && ids=""
    for fsx_id in ${ids}; do
      echo "    sweeping FSx file system ${fsx_id}"
      # A CREATING file system refuses the delete; retry until accepted.
      for _i in $(seq 1 60); do
        aws fsx delete-file-system --file-system-id "${fsx_id}" --region "${REGION}" >/dev/null 2>&1 && break
        out=$(aws fsx describe-file-systems --file-system-ids "${fsx_id}" --region "${REGION}" \
          --query 'FileSystems[0].Lifecycle' --output text 2>&1)
        grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && break
        [ "${out}" = "DELETING" ] && break
        sleep 20
      done
    done
    for fsx_id in ${ids}; do
      for _i in $(seq 1 120); do
        out=$(aws fsx describe-file-systems --file-system-ids "${fsx_id}" --region "${REGION}" 2>&1)
        grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && break
        sleep 10
      done
    done
  )
}

sweep_net_vpc() {
  (
    set +eu
    local vpc sg subnet igw rtb
    for vpc in $(aws ec2 describe-vpcs --region "${REGION}" \
      --filters "Name=tag:cdkd-integ,Values=${FSX_TAG_VALUE}" \
      --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
      [ "${vpc}" = "None" ] && continue
      echo "    sweeping VPC ${vpc}"
      for sg in $(aws ec2 describe-security-groups --region "${REGION}" \
        --filters "Name=vpc-id,Values=${vpc}" \
        --query "SecurityGroups[?GroupName!='default'].GroupId" --output text 2>/dev/null); do
        aws ec2 delete-security-group --group-id "${sg}" --region "${REGION}" >/dev/null 2>&1
      done
      for subnet in $(aws ec2 describe-subnets --region "${REGION}" \
        --filters "Name=vpc-id,Values=${vpc}" --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
        aws ec2 delete-subnet --subnet-id "${subnet}" --region "${REGION}" >/dev/null 2>&1
      done
      for igw in $(aws ec2 describe-internet-gateways --region "${REGION}" \
        --filters "Name=attachment.vpc-id,Values=${vpc}" \
        --query 'InternetGateways[].InternetGatewayId' --output text 2>/dev/null); do
        aws ec2 detach-internet-gateway --internet-gateway-id "${igw}" --vpc-id "${vpc}" --region "${REGION}" >/dev/null 2>&1
        aws ec2 delete-internet-gateway --internet-gateway-id "${igw}" --region "${REGION}" >/dev/null 2>&1
      done
      for rtb in $(aws ec2 describe-route-tables --region "${REGION}" \
        --filters "Name=vpc-id,Values=${vpc}" \
        --query 'RouteTables[?!(Associations[?Main])].RouteTableId' --output text 2>/dev/null); do
        aws ec2 delete-route-table --route-table-id "${rtb}" --region "${REGION}" >/dev/null 2>&1
      done
      aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" >/dev/null 2>&1
    done
  )
}

state_destroy() { # usage: state_destroy <stack>; returns the destroy's rc
  local rc=1
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "$1" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/$(state_key "$1")" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # A killed first deploy leaves a create-token ledger with no state, which `state destroy`
  # misses.
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/$(ledger_key "$1")" >/dev/null 2>&1 || true
  fi
  return "${rc}"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${KILLED_PID:-}" ] && kill -9 "${KILLED_PID}" 2>/dev/null
  local stack
  # Order matters: FSx copies, then unrecorded file systems, then the network they sit in.
  state_destroy "${STACK_FSX_B}"
  state_destroy "${STACK_FSX_A}"
  sweep_fsx_and_wait
  if ! state_destroy "${STACK_NET}"; then
    state_destroy "${STACK_NET}" || sweep_net_vpc
  fi
  for stack in "${STACK_B}" "${STACK_A}"; do
    state_destroy "${stack}"
  done
  sweep_orphans
  rm -f "${DEPLOY_LOG}"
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} -- run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

output_of() { # usage: output_of <stack> <output key>
  local state value
  state=$(aws s3 cp "s3://${STATE_BUCKET}/$(state_key "$1")" -) || return 1
  value=$(printf '%s' "${state}" | jq -r --arg k "$2" '.outputs[$k] // empty')
  if [ -z "${value}" ]; then
    echo "FAIL: output $2 missing from ${1}'s state" >&2
    exit 1
  fi
  printf '%s' "${value}"
}

creation_token_of() { # usage: creation_token_of <file system id>
  local token
  token=$(aws efs describe-file-systems --file-system-id "$1" --region "${REGION}" \
    --query 'FileSystems[0].CreationToken' --output text) || return 1
  if [ -z "${token}" ] || [ "${token}" = "None" ]; then
    echo "FAIL: no CreationToken read back for file system $1" >&2
    exit 1
  fi
  printf '%s' "${token}"
}

echo "==> Phase 1: deploy ${STACK_A}, then ${STACK_B} (same logical ids, same inputs)"
node "${LOCAL_DIST}" deploy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
FS_A=$(output_of "${STACK_A}" FileSystemId)
OAI_A=$(output_of "${STACK_A}" OaiId)
echo "    ${STACK_A}: file system ${FS_A}, OAI ${OAI_A}"

if ! node "${LOCAL_DIST}" deploy "${STACK_B}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1 | tee "${DEPLOY_LOG}"; then
  if grep -q 'FileSystemAlreadyExists\|already exists with creation token' "${DEPLOY_LOG}"; then
    echo "FAIL: deploying the second copy ${STACK_B} failed -- EFS refused its file system: its creation token collided with ${STACK_A}'s (issue #4428 NOT closed)" >&2
  else
    echo "FAIL: deploying the second copy ${STACK_B} failed (see the deploy output above)" >&2
  fi
  exit 1
fi
FS_B=$(output_of "${STACK_B}" FileSystemId)
OAI_B=$(output_of "${STACK_B}" OaiId)
echo "    ${STACK_B}: file system ${FS_B}, OAI ${OAI_B}"

if [ "${FS_A}" = "${FS_B}" ]; then
  echo "FAIL: both copies recorded file system ${FS_A}" >&2
  exit 1
fi
if [ "${OAI_A}" = "${OAI_B}" ]; then
  echo "FAIL: ${STACK_B} was handed ${STACK_A}'s origin access identity ${OAI_A} (OAI CallerReference NOT stack-scoped)" >&2
  exit 1
fi
TOKEN_A=$(creation_token_of "${FS_A}")
TOKEN_B=$(creation_token_of "${FS_B}")
case "${TOKEN_A}" in "${FS_TOKEN_PREFIX}"*) ;; *)
  echo "FAIL: ${STACK_A}'s creation token '${TOKEN_A}' lacks the ${FS_TOKEN_PREFIX} prefix the orphan sweep relies on" >&2
  exit 1 ;;
esac
if [ "${TOKEN_A}" = "${TOKEN_B}" ]; then
  echo "FAIL: both file systems carry creation token ${TOKEN_A}" >&2
  exit 1
fi
echo "    OK: each copy owns its own file system and OAI, with distinct creation tokens"

echo "==> Phase 3: destroy ${STACK_B}"
node "${LOCAL_DIST}" destroy "${STACK_B}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "file system ${FS_B} still exists after destroying ${STACK_B}" aws efs describe-file-systems --file-system-id "${FS_B}" --region "${REGION}"
assert_gone "OAI ${OAI_B} still exists after destroying ${STACK_B}" aws cloudfront get-cloud-front-origin-access-identity --id "${OAI_B}"
aws efs describe-file-systems --file-system-id "${FS_A}" --region "${REGION}" >/dev/null
aws cloudfront get-cloud-front-origin-access-identity --id "${OAI_A}" >/dev/null
echo "    OK: ${STACK_A}'s file system and OAI survived ${STACK_B}'s destroy"

echo "==> Phase 4: destroy ${STACK_A}"
node "${LOCAL_DIST}" destroy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "file system ${FS_A} still exists after destroy" aws efs describe-file-systems --file-system-id "${FS_A}" --region "${REGION}"
assert_gone "OAI ${OAI_A} still exists after destroy" aws cloudfront get-cloud-front-origin-access-identity --id "${OAI_A}"
for stack in "${STACK_A}" "${STACK_B}"; do
  assert_gone "state file for ${stack} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")"
  assert_gone "create-token ledger for ${stack} still exists after destroy (#4438)" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(ledger_key "${stack}")"
done
echo "    OK: both copies destroyed cleanly"

delete_efs_and_wait() { # usage: delete_efs_and_wait <file system id>
  aws efs delete-file-system --file-system-id "$1" --region "${REGION}"
  local _i
  for _i in $(seq 1 30); do
    if gone_probe aws efs describe-file-systems --file-system-id "$1" --region "${REGION}"; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: file system $1 is still present 150s after its delete" >&2
  exit 1
}

efs_state_of() { # usage: efs_state_of <file system id>
  aws efs describe-file-systems --file-system-id "$1" --region "${REGION}" \
    --query 'FileSystems[0].LifeCycleState' --output text
}

echo "==> Phase 5: deploy ${STACK_A} with a RETAINed file system, destroy, redeploy"
CDKD_TEST_RETAIN=true node "${LOCAL_DIST}" deploy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
FS_KEPT=$(output_of "${STACK_A}" FileSystemId)
CDKD_TEST_RETAIN=true node "${LOCAL_DIST}" destroy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force
if [ "$(efs_state_of "${FS_KEPT}")" != "available" ]; then
  echo "FAIL: the RETAINed file system ${FS_KEPT} is not available after destroy (premise)" >&2
  exit 1
fi

if ! node "${LOCAL_DIST}" deploy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1 | tee "${DEPLOY_LOG}"; then
  if grep -q "NOT recorded in cdkd state" "${DEPLOY_LOG}"; then
    echo "FAIL: the redeploy after a RETAIN destroy refused the kept file system ${FS_KEPT}: the create token was NOT renewed (issue #4438 NOT closed)" >&2
  else
    echo "FAIL: the redeploy after a RETAIN destroy failed (see the deploy output above)" >&2
  fi
  exit 1
fi
FS_NEW=$(output_of "${STACK_A}" FileSystemId)
if [ "${FS_NEW}" = "${FS_KEPT}" ]; then
  echo "FAIL: the redeploy recorded the kept file system ${FS_KEPT} as new" >&2
  exit 1
fi
if [ "$(efs_state_of "${FS_KEPT}")" != "available" ]; then
  echo "FAIL: the kept file system ${FS_KEPT} is not available after the redeploy" >&2
  exit 1
fi
echo "    OK: the redeploy created ${FS_NEW}; the kept ${FS_KEPT} is untouched"

node "${LOCAL_DIST}" destroy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force
assert_gone "file system ${FS_NEW} still exists after destroy" aws efs describe-file-systems --file-system-id "${FS_NEW}" --region "${REGION}"
assert_gone "create-token ledger for ${STACK_A} still exists after the RETAIN arm's final destroy (#4438)" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(ledger_key "${STACK_A}")"
delete_efs_and_wait "${FS_KEPT}"
echo "    OK: RETAIN arm cleaned up"

echo "==> Phase 5b: deploy ${STACK_A}, orphan its file system, redeploy"
node "${LOCAL_DIST}" deploy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
FS_ORPHANED=$(output_of "${STACK_A}" FileSystemId)
node "${LOCAL_DIST}" orphan "${STACK_A}/TokenScopeFs" \
  --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" \
  --yes
if ! node "${LOCAL_DIST}" deploy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1 | tee "${DEPLOY_LOG}"; then
  echo "FAIL: the redeploy after orphaning ${FS_ORPHANED} failed (see the deploy output above)" >&2
  exit 1
fi
FS_AFTER_ORPHAN=$(output_of "${STACK_A}" FileSystemId)
if [ "${FS_AFTER_ORPHAN}" = "${FS_ORPHANED}" ]; then
  echo "FAIL: the redeploy recorded the orphaned file system ${FS_ORPHANED} again" >&2
  exit 1
fi
echo "    OK: the redeploy created ${FS_AFTER_ORPHAN}; the orphaned ${FS_ORPHANED} was left alone"
node "${LOCAL_DIST}" destroy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force
delete_efs_and_wait "${FS_ORPHANED}"
assert_gone "state file for ${STACK_A} still exists after the orphan arm" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${STACK_A}")"
assert_gone "create-token ledger for ${STACK_A} still exists after the orphan arm (#4438)" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(ledger_key "${STACK_A}")"
echo "    OK: orphan arm cleaned up"

echo "==> Phase 5c: a failed deploy keeps its file system, the next one drops it, then destroy"
if CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --no-rollback \
  --yes > "${DEPLOY_LOG}" 2>&1; then
  cat "${DEPLOY_LOG}"
  echo "FAIL: the deploy with the refused queue succeeded (premise)" >&2
  exit 1
fi
cat "${DEPLOY_LOG}"
if ! grep -q "FailingQueue" "${DEPLOY_LOG}"; then
  echo "FAIL: the deploy failed on something else than FailingQueue (premise)" >&2
  exit 1
fi
FS_DROPPED=$(aws s3 cp "s3://${STATE_BUCKET}/$(state_key "${STACK_A}")" - | jq -r '.resources.TokenScopeFs.physicalId // empty')
OLD_ENTRY=$(aws s3 cp "s3://${STATE_BUCKET}/$(ledger_key "${STACK_A}")" - | jq -c '.sent.TokenScopeFs // empty')
if [ -z "${FS_DROPPED}" ] || [ -z "${OLD_ENTRY}" ]; then
  echo "FAIL: the failed deploy kept no file system ('${FS_DROPPED}') or no ledger entry ('${OLD_ENTRY}') (premise)" >&2
  exit 1
fi

CDKD_TEST_DROP_FS=true node "${LOCAL_DIST}" deploy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
assert_gone "file system ${FS_DROPPED} still exists after the deploy that drops it" aws efs describe-file-systems --file-system-id "${FS_DROPPED}" --region "${REGION}"
LEDGER_NOW=$(aws s3 cp "s3://${STATE_BUCKET}/$(ledger_key "${STACK_A}")" -)
if jq -e '.sent.TokenScopeFs' <<<"${LEDGER_NOW}" >/dev/null; then
  echo "FAIL: the ledger still names the deleted file system ${FS_DROPPED} (issue #9145 NOT closed)" >&2
  exit 1
fi
echo "    OK: the deploy that deleted ${FS_DROPPED} forgot its ledger entry"

# What a cdkd before #9145 leaves: the entry of the deleted file system, with no type and no id.
jq -c --argjson e "${OLD_ENTRY}" '.sent.TokenScopeFs = ($e | del(.resourceType, .createdId))' <<<"${LEDGER_NOW}" \
  | aws s3 cp - "s3://${STATE_BUCKET}/$(ledger_key "${STACK_A}")" --content-type application/json
DESTROY_RC=0
CDKD_TEST_DROP_FS=true node "${LOCAL_DIST}" destroy "${STACK_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force > "${DEPLOY_LOG}" 2>&1 || DESTROY_RC=$?
cat "${DEPLOY_LOG}"
if [ "${DESTROY_RC}" -ne 0 ]; then
  # An entry with no type may be an FSx one, and FSx does not say which create made a file system.
  if grep -q "AWS::FSx::FileSystem .* was created about when its create was sent" "${DEPLOY_LOG}"; then
    echo "FAIL: an FSx file system in the creation time window holds the untyped entry. The window includes a 24-hour clock margin. Re-run in a Region with no other FSx file systems (#9145)" >&2
    exit 1
  fi
  echo "FAIL: the destroy exited ${DESTROY_RC} with an old ledger entry of a file system AWS no longer has (issue #9145 NOT closed)" >&2
  exit 1
fi
assert_gone "state file for ${STACK_A} still exists after the dropped-file-system arm" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${STACK_A}")"
assert_gone "create-token ledger for ${STACK_A} still exists after the dropped-file-system arm (#9145)" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(ledger_key "${STACK_A}")"
echo "    OK: the destroy finished"
if [ "$(jq -r '.resourceType // empty' <<<"${OLD_ENTRY}")" != "AWS::EFS::FileSystem" ] \
  || [ "$(jq -r '.createdId // empty' <<<"${OLD_ENTRY}")" != "${FS_DROPPED}" ]; then
  echo "FAIL: the ledger entry does not name its resource type and ${FS_DROPPED}: ${OLD_ENTRY}" >&2
  exit 1
fi

echo "==> Phase 6: deploy ${STACK_NET}, then ${STACK_FSX_A} and ${STACK_FSX_B} (shared subnet + security group)"
node "${LOCAL_DIST}" deploy "${STACK_NET}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

fsx_ids_tagged() {
  aws fsx describe-file-systems --region "${REGION}" \
    --query "FileSystems[?Tags[?Key=='cdkd-integ' && Value=='${FSX_TAG_VALUE}']].FileSystemId" \
    --output text
}
node "${LOCAL_DIST}" deploy "${STACK_FSX_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes > "${DEPLOY_LOG}" 2>&1 &
KILLED_PID=$!
FSX_INTERRUPTED=""
for _i in $(seq 1 60); do
  FSX_INTERRUPTED=$(fsx_ids_tagged)
  [ "${FSX_INTERRUPTED}" = "None" ] && FSX_INTERRUPTED=""
  [ -n "${FSX_INTERRUPTED}" ] && break
  if ! kill -0 "${KILLED_PID}" 2>/dev/null; then
    cat "${DEPLOY_LOG}"
    echo "FAIL: the deploy of ${STACK_FSX_A} ended before its file system appeared (premise)" >&2
    exit 1
  fi
  sleep 5
done
if [ -z "${FSX_INTERRUPTED}" ]; then
  kill -9 "${KILLED_PID}" 2>/dev/null || true
  echo "FAIL: no file system appeared within 300s of deploying ${STACK_FSX_A} (premise)" >&2
  exit 1
fi
kill -9 "${KILLED_PID}"
wait "${KILLED_PID}" 2>/dev/null || true
unset KILLED_PID
echo "    killed the deploy of ${STACK_FSX_A} while ${FSX_INTERRUPTED} was being created"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${STACK_FSX_A}")"; then
  echo "FAIL: the killed first deploy of ${STACK_FSX_A} left a state record (premise: the file system is unrecorded)" >&2
  exit 1
fi
if ! aws s3 cp "s3://${STATE_BUCKET}/$(ledger_key "${STACK_FSX_A}")" - | jq -e '.sent.TokenScopeFsx.token' >/dev/null; then
  echo "FAIL: the killed deploy of ${STACK_FSX_A} left no create-token ledger entry for TokenScopeFsx (premise)" >&2
  exit 1
fi
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK_FSX_A}/${REGION}/lock.json" >/dev/null

if ! node "${LOCAL_DIST}" deploy "${STACK_FSX_A}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1 | tee "${DEPLOY_LOG}"; then
  if grep -q "predates this create" "${DEPLOY_LOG}"; then
    echo "FAIL: the re-run refused ${FSX_INTERRUPTED}, the file system its own interrupted run made (issue #4438 NOT closed)" >&2
  else
    echo "FAIL: the re-run of ${STACK_FSX_A} failed (see the deploy output above)" >&2
  fi
  exit 1
fi
FSX_A=$(output_of "${STACK_FSX_A}" FileSystemId)
if [ "${FSX_A}" != "${FSX_INTERRUPTED}" ]; then
  echo "FAIL: the re-run recorded ${FSX_A}, not ${FSX_INTERRUPTED} the interrupted run made" >&2
  exit 1
fi
if [ "$(fsx_ids_tagged | wc -w | tr -d ' ')" != "1" ]; then
  echo "FAIL: the re-run created a second file system: $(fsx_ids_tagged)" >&2
  exit 1
fi
echo "    OK: the re-run took ${FSX_A}, the file system its interrupted run made"
if ! node "${LOCAL_DIST}" deploy "${STACK_FSX_B}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1 | tee "${DEPLOY_LOG}"; then
  echo "FAIL: deploying the second FSx copy ${STACK_FSX_B} failed (see the deploy output above)" >&2
  exit 1
fi
FSX_B=$(output_of "${STACK_FSX_B}" FileSystemId)
echo "    ${STACK_FSX_A}: ${FSX_A}; ${STACK_FSX_B}: ${FSX_B}"
if [ "${FSX_A}" = "${FSX_B}" ]; then
  echo "FAIL: ${STACK_FSX_B} was handed ${STACK_FSX_A}'s FSx file system ${FSX_A} (ClientRequestToken NOT stack-scoped)" >&2
  exit 1
fi

node "${LOCAL_DIST}" destroy "${STACK_FSX_B}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force
assert_gone "FSx file system ${FSX_B} still exists after destroying ${STACK_FSX_B}" aws fsx describe-file-systems --file-system-ids "${FSX_B}" --region "${REGION}"
FSX_A_STATE=$(aws fsx describe-file-systems --file-system-ids "${FSX_A}" --region "${REGION}" \
  --query 'FileSystems[0].Lifecycle' --output text)
if [ "${FSX_A_STATE}" != "AVAILABLE" ]; then
  echo "FAIL: ${STACK_FSX_A}'s file system ${FSX_A} is '${FSX_A_STATE}' after destroying ${STACK_FSX_B}" >&2
  exit 1
fi
echo "    OK: ${STACK_FSX_A}'s file system survived ${STACK_FSX_B}'s destroy"

for stack in "${STACK_FSX_A}" "${STACK_NET}"; do
  node "${LOCAL_DIST}" destroy "${stack}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --force
done
assert_gone "FSx file system ${FSX_A} still exists after destroy" aws fsx describe-file-systems --file-system-ids "${FSX_A}" --region "${REGION}"
for stack in "${STACK_FSX_A}" "${STACK_FSX_B}" "${STACK_NET}"; do
  assert_gone "state file for ${stack} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")"
  assert_gone "create-token ledger for ${stack} still exists after destroy (#4438)" aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(ledger_key "${stack}")"
done
echo "    OK: FSx arm destroyed cleanly"

echo "[verify] PASS -- two copies of one stack each own their EFS file system, CloudFront OAI and FSx file system (#4428); a redeploy after a RETAIN destroy or a cdkd orphan creates anew, and a re-run after a killed create takes what it made (#4438); a stack that dropped its file system can be destroyed (#9145)"
