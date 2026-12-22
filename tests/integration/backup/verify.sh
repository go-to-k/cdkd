#!/usr/bin/env bash

set -euo pipefail

# gone_probe: 0 = not found, 1 = exists, other errors are fatal. The `aws` first-arg check stops
# "command not found" passing as gone.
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
# Count rows, not length(): --query applies per page. `|| return 1` is needed because errexit is
# cleared inside `$( )`.
count_backup_vaults() { # usage: count_backup_vaults <vault-name> -> row count
  local out
  out=$(aws backup list-backup-vaults --region "${REGION}" \
    --query "BackupVaultList[?BackupVaultName=='$1'].BackupVaultName" --output text) || return 1
  printf '%s\n' "${out}" | tr '\t' '\n' | awk -v n="$1" '$0 == n { c++ } END { print c + 0 }'
}
count_backup_plans() { # usage: count_backup_plans <plan-name> -> row count
  local out
  out=$(aws backup list-backup-plans --region "${REGION}" \
    --query "BackupPlansList[?BackupPlanName=='$1'].BackupPlanName" --output text) || return 1
  printf '%s\n' "${out}" | tr '\t' '\n' | awk -v n="$1" '$0 == n { c++ } END { print c + 0 }'
}
cd "$(dirname "$0")"

STACK="CdkdBackupExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
VAULT="cdkdbackupexample-vault"
# Unique per run: a killed run's compliance-locked vault becomes undeletable after 3 days, so
# never reuse the name.
VAULT_V2_PREFIX="cdkdbackupexample-vault-v2"
export CDKD_TEST_VAULT_RUN="${CDKD_TEST_VAULT_RUN:-$(date +%s)}"
VAULT_V2="${VAULT_V2_PREFIX}-${CDKD_TEST_VAULT_RUN}"
PLAN="cdkdbackupexample-plan"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Remove the compliance lock before deleting the vault; it is removable only inside its 3-day
  # grace window.
  V2_ALL=$(aws backup list-backup-vaults --region "${REGION}" \
    --query "BackupVaultList[?starts_with(BackupVaultName, '${VAULT_V2_PREFIX}')].BackupVaultName" --output text 2>/dev/null)
  for V in "${VAULT}" ${V2_ALL}; do
    if ! LOCK_OUT=$(aws backup delete-backup-vault-lock-configuration --backup-vault-name "${V}" \
      --region "${REGION}" 2>&1); then
      LOCKED_NOW=$(aws backup describe-backup-vault --backup-vault-name "${V}" --region "${REGION}" \
        --query '[Locked, LockDate]' --output text 2>/dev/null)
      case "${LOCKED_NOW}" in
        True*) echo "WARNING: could not remove ${V}'s vault lock (${LOCKED_NOW}); delete it before the LockDate or the vault can never be deleted: ${LOCK_OUT}" >&2 ;;
      esac
    fi
  done
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for PLAN_ID in $(aws backup list-backup-plans --region "${REGION}" \
      --query "BackupPlansList[?BackupPlanName=='${PLAN}'].BackupPlanId" \
      --output text 2>/dev/null); do
    for SEL_ID in $(aws backup list-backup-selections --backup-plan-id "${PLAN_ID}" \
        --region "${REGION}" --query 'BackupSelectionsList[].SelectionId' \
        --output text 2>/dev/null); do
      aws backup delete-backup-selection --backup-plan-id "${PLAN_ID}" \
        --selection-id "${SEL_ID}" --region "${REGION}" >/dev/null 2>&1 || true
    done
    aws backup delete-backup-plan --backup-plan-id "${PLAN_ID}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws backup delete-backup-vault --backup-vault-name "${VAULT}" \
    --region "${REGION}" >/dev/null 2>&1 || true
  for V in ${V2_ALL}; do
    aws backup delete-backup-vault --backup-vault-name "${V}" \
      --region "${REGION}" >/dev/null 2>&1 || true
  done
  # Also delete the selection's IAM role, else a re-run fails with `Role ... already exists`.
  for ROLE in $(aws iam list-roles \
      --query "Roles[?starts_with(RoleName, '${STACK}-PlanSelectionRole')].RoleName" \
      --output text 2>/dev/null); do
    for POL in $(aws iam list-attached-role-policies --role-name "${ROLE}" \
        --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
      aws iam detach-role-policy --role-name "${ROLE}" --policy-arn "${POL}" >/dev/null 2>&1 || true
    done
    for INLINE in $(aws iam list-role-policies --role-name "${ROLE}" \
        --query 'PolicyNames[]' --output text 2>/dev/null); do
      aws iam delete-role-policy --role-name "${ROLE}" --policy-name "${INLINE}" >/dev/null 2>&1 || true
    done
    aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy Vault + Plan + Selection"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

VAULT_ARN=$(echo "${STATE}" | jq -r \
  '[.outputs | to_entries[] | select(.key | startswith("VaultArn")) | .value] | first // (.outputs.VaultArn // "")')
echo "    VaultArn output: ${VAULT_ARN}"
case "${VAULT_ARN}" in
  arn:aws:backup:*:backup-vault:${VAULT}*) ;;
  arn:aws:backup:*) ;;
  *)
    echo "FAIL: VaultArn output is not a real backup vault ARN (enrichment gap): '${VAULT_ARN}'" >&2
    echo "    (Fn::GetAtt(Vault, 'BackupVaultArn') fell through to the vault NAME — issue #984)" >&2
    echo "${STATE}" | jq .outputs >&2
    exit 1
    ;;
esac
echo "    VaultArn resolved to a real ARN (BackupVaultArn enrichment works)"

STATE_VAULT_ARN=$(echo "${STATE}" | jq -r \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::Backup::BackupVault") | .value.attributes.BackupVaultArn] | first // ""')
case "${STATE_VAULT_ARN}" in
  arn:aws:backup:*) echo "    state vault attribute BackupVaultArn is a real ARN: ${STATE_VAULT_ARN}" ;;
  *) echo "FAIL: state vault attribute BackupVaultArn is not an ARN: '${STATE_VAULT_ARN}'" >&2; exit 1 ;;
esac

SELECTION_REF=$(echo "${STATE}" | jq -r \
  '[.outputs | to_entries[] | select(.key | startswith("SelectionRef")) | .value] | first // (.outputs.SelectionRef // "")')
echo "    SelectionRef output: ${SELECTION_REF}"
REAL_SELECTION_ID=$(aws backup list-backup-selections --backup-plan-id "${PLAN_ID_FOR_ASSERT:-$(aws backup list-backup-plans --region "${REGION}" --query "BackupPlansList[?BackupPlanName=='${PLAN}'].BackupPlanId | [0]" --output text)}" \
  --region "${REGION}" --query 'BackupSelectionsList[0].SelectionId' --output text 2>/dev/null)
echo "    AWS real SelectionId: ${REAL_SELECTION_ID}"
if [ -z "${REAL_SELECTION_ID}" ] || [ "${REAL_SELECTION_ID}" = "None" ]; then
  echo "FAIL: could not read the real SelectionId from AWS to compare against" >&2
  exit 1
fi
if [ "${SELECTION_REF}" != "${REAL_SELECTION_ID}" ]; then
  echo "FAIL: Ref on BackupSelection is '${SELECTION_REF}' but should equal the bare SelectionId '${REAL_SELECTION_ID}' (issue #995 — returning the compound Id)" >&2
  exit 1
fi
case "${SELECTION_REF}" in
  *_*) echo "FAIL: SelectionRef still contains an underscore (compound Id leaked): '${SELECTION_REF}'" >&2; exit 1 ;;
esac
echo "    SelectionRef resolved to the bare SelectionId (Ref segment fix #995 works)"

echo "==> Phase 1b: rename the vault; the stateful guard must refuse"
set +e
RENAME_OUT=$(CDKD_TEST_RENAME_VAULT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
RENAME_RC=$?
set -e
echo "${RENAME_OUT}"

if ! grep -q 'Deploying stack:' <<<"${RENAME_OUT}"; then
  echo "FAIL: the renamed deploy never reached the stack -- this is NOT a guard result." >&2
  echo "      (synth / credentials / state-bucket failure; see the output above)" >&2
  exit 1
fi

# Match the pre-flight guard's own wording: the update-failure fallback also says "but it is a
# stateful resource".
GUARD_LINE=$(printf '%s\n' "${RENAME_OUT}" \
  | grep -m1 'requires replacement (immutable property changed:' || true)
if [ -z "${GUARD_LINE}" ]; then
  if grep -q 'but it is a stateful resource' <<<"${RENAME_OUT}"; then
    echo "FAIL: a stateful refusal fired but not the PROPERTY-DRIVEN one this fixture parses." >&2
    echo "      Either the pre-flight guard's wording drifted (update the needle in this" >&2
    echo "      file and in tests/unit/provisioning/stateful-guard-message-sync.test.ts) or" >&2
    echo "      the refusal came from the update-failure fallback instead." >&2
  elif grep -qE 'Failed to (update|create|delete) Vault' <<<"${RENAME_OUT}"; then
    echo "FAIL: the vault operation failed for a reason OTHER than the stateful guard." >&2
    echo "      This is NOT an issue #2553 regression -- read the output above." >&2
  else
    echo "FAIL: no property-driven stateful refusal in the output (issue #2553 regression)" >&2
  fi
  exit 1
fi
for NEEDLE in 'AWS::Backup::BackupVault' 'BackupVaultName' 'but it is a stateful resource' \
              'force-stateful-recreation'; do
  case "${GUARD_LINE}" in
    *"${NEEDLE}"*) ;;
    *)
      echo "FAIL: the refusal line does not carry '${NEEDLE}': ${GUARD_LINE}" >&2
      exit 1
      ;;
  esac
done
if [ "${RENAME_RC}" = "0" ]; then
  echo "FAIL: the refused deploy exited 0 -- the guard printed but did not block" >&2
  exit 1
fi
echo "    the guard refused the rename (rc=${RENAME_RC})"

if ! LIVE_V1=$(count_backup_vaults "${VAULT}"); then
  echo "FAIL: could not list backup vaults after the refused rename" >&2; exit 1
fi
if [ "${LIVE_V1}" != "1" ]; then
  echo "FAIL: the original vault ${VAULT} is gone after a REFUSED rename (count=${LIVE_V1})" >&2; exit 1
fi
if ! LIVE_V2=$(count_backup_vaults "${VAULT_V2}"); then
  echo "FAIL: could not list backup vaults after the refused rename" >&2; exit 1
fi
if [ "${LIVE_V2}" != "0" ]; then
  echo "FAIL: the renamed vault ${VAULT_V2} exists -- the replacement was NOT blocked" >&2; exit 1
fi
echo "    ${VAULT} still live and ${VAULT_V2} never created"

echo "==> Phase 1c: re-run the rename with --force-stateful-recreation"
CDKD_TEST_RENAME_VAULT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --force-stateful-recreation

if ! LIVE_V1=$(count_backup_vaults "${VAULT}"); then
  echo "FAIL: could not list backup vaults after the forced rename" >&2; exit 1
fi
if [ "${LIVE_V1}" != "0" ]; then
  echo "FAIL: ${VAULT} still exists after the forced replacement (count=${LIVE_V1})" >&2; exit 1
fi
if ! LIVE_V2=$(count_backup_vaults "${VAULT_V2}"); then
  echo "FAIL: could not list backup vaults after the forced rename" >&2; exit 1
fi
if [ "${LIVE_V2}" != "1" ]; then
  echo "FAIL: ${VAULT_V2} was not created by the forced replacement (count=${LIVE_V2})" >&2; exit 1
fi
echo "    --force-stateful-recreation replaced ${VAULT} with ${VAULT_V2}"

echo "==> Phase 1d: add a governance-mode vault lock"
CDKD_TEST_RENAME_VAULT=true CDKD_TEST_VAULT_LOCK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if ! LOCKED=$(aws backup describe-backup-vault --backup-vault-name "${VAULT_V2}" \
  --region "${REGION}" --query 'Locked' --output text); then
  echo "FAIL: could not read ${VAULT_V2}'s lock after Phase 1d" >&2; exit 1
fi
if [ "${LOCKED}" != "True" ]; then
  echo "FAIL: ${VAULT_V2} is not locked after deploying LockConfiguration (Locked=${LOCKED})" >&2
  exit 1
fi
echo "    ${VAULT_V2} locked"

echo "==> Phase 1e: remove LockConfiguration; the deploy must refuse before any AWS call"
set +e
UNLOCK_OUT=$(CDKD_TEST_RENAME_VAULT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
UNLOCK_RC=$?
set -e
echo "${UNLOCK_OUT}"
if [ "${UNLOCK_RC}" = "0" ]; then
  echo "FAIL: removing write-only LockConfiguration deployed (rc=0); AWS keeps the lock (#8081)" >&2
  exit 1
fi
for NEEDLE in 'a write-only property removal cannot be applied' \
              '(AWS::Backup::BackupVault): LockConfiguration is removed from the template' \
              'No resource was changed'; do
  if ! grep -qF "${NEEDLE}" <<<"${UNLOCK_OUT}"; then
    echo "FAIL: the refusal does not carry '${NEEDLE}' (rc=${UNLOCK_RC})" >&2
    exit 1
  fi
done
if ! LOCKED=$(aws backup describe-backup-vault --backup-vault-name "${VAULT_V2}" \
  --region "${REGION}" --query 'Locked' --output text); then
  echo "FAIL: could not read ${VAULT_V2}'s lock after Phase 1e" >&2; exit 1
fi
if [ "${LOCKED}" != "True" ]; then
  echo "FAIL: ${VAULT_V2} lost its lock although the deploy was refused (Locked=${LOCKED})" >&2
  exit 1
fi
if ! RECORDED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '[.resources[] | select(.resourceType == "AWS::Backup::BackupVault")
      | .properties.LockConfiguration.MinRetentionDays] | first // "absent"'); then
  echo "FAIL: could not read the state record after Phase 1e" >&2; exit 1
fi
if [ "${RECORDED}" != "1" ]; then
  echo "FAIL: the record lost LockConfiguration after a refused removal (got ${RECORDED})" >&2
  exit 1
fi
echo "    the removal was refused (rc=${UNLOCK_RC}); AWS and the record keep the lock"

echo "==> Phase 1f: lock with ChangeableForDays (grace window), tag a"
CDKD_TEST_RENAME_VAULT=true CDKD_TEST_VAULT_LOCK=changeable CDKD_TEST_VAULT_TAG=a node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if ! LOCK_DATE_1=$(aws backup describe-backup-vault --backup-vault-name "${VAULT_V2}" \
  --region "${REGION}" --query 'LockDate' --output text); then
  echo "FAIL: could not read ${VAULT_V2}'s LockDate after Phase 1f" >&2; exit 1
fi
case "${LOCK_DATE_1}" in
  "" | None) echo "FAIL: ${VAULT_V2} has no LockDate after Phase 1f: the grace-window lock did not land" >&2; exit 1 ;;
esac
echo "    ${VAULT_V2} LockDate ${LOCK_DATE_1}"

echo "==> Phase 1g: tag a -> b only; LockDate must not move"
CDKD_TEST_RENAME_VAULT=true CDKD_TEST_VAULT_LOCK=changeable CDKD_TEST_VAULT_TAG=b node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if ! VAULT_V2_ARN=$(aws backup describe-backup-vault --backup-vault-name "${VAULT_V2}" \
  --region "${REGION}" --query 'BackupVaultArn' --output text); then
  echo "FAIL: could not read ${VAULT_V2}'s ARN after Phase 1g" >&2; exit 1
fi
if ! TAG_NOW=$(aws backup list-tags --resource-arn "${VAULT_V2_ARN}" --region "${REGION}" \
  --query 'Tags."cdkd-8485"' --output text); then
  echo "FAIL: could not read ${VAULT_V2}'s tags after Phase 1g" >&2; exit 1
fi
if [ "${TAG_NOW}" != "b" ]; then
  echo "FAIL: the tag change never reached AWS (cdkd-8485=${TAG_NOW}): Phase 1g proves nothing" >&2; exit 1
fi
if ! LOCK_DATE_2=$(aws backup describe-backup-vault --backup-vault-name "${VAULT_V2}" \
  --region "${REGION}" --query 'LockDate' --output text); then
  echo "FAIL: could not read ${VAULT_V2}'s LockDate after Phase 1g" >&2; exit 1
fi
if [ "${LOCK_DATE_2}" != "${LOCK_DATE_1}" ]; then
  echo "FAIL [#8485]: a tags-only deploy restarted the vault lock's grace window (LockDate ${LOCK_DATE_1} -> ${LOCK_DATE_2})" >&2
  exit 1
fi
echo "    tag b landed; LockDate unchanged (${LOCK_DATE_2})"
aws backup delete-backup-vault-lock-configuration --backup-vault-name "${VAULT_V2}" --region "${REGION}"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

if ! REMAINING_PLANS=$(count_backup_plans "${PLAN}"); then
  echo "FAIL: could not list backup plans after destroy (probe failed)" >&2; exit 1
fi
if [ "${REMAINING_PLANS}" != "0" ]; then
  echo "FAIL: backup plan ${PLAN} still exists after destroy" >&2; exit 1
fi
# AWS Backup reports a missing vault as AccessDeniedException, so gone_probe cannot be used. Check
# both vault names.
if ! REMAINING_V2=$(count_backup_vaults "${VAULT_V2}"); then
  echo "FAIL: could not list backup vaults after destroy" >&2; exit 1
fi
if [ "${REMAINING_V2}" != "0" ]; then
  echo "FAIL: backup vault ${VAULT_V2} still exists after destroy" >&2; exit 1
fi
if ! REMAINING_VAULTS=$(count_backup_vaults "${VAULT}"); then
  echo "FAIL: could not list backup vaults after destroy (probe failed)" >&2; exit 1
fi
if [ "${REMAINING_VAULTS}" != "0" ]; then
  echo "FAIL: backup vault ${VAULT} still exists after destroy" >&2; exit 1
fi
echo "    Vault / Plan / Selection deleted"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — BackupVaultArn Fn::GetAtt enrichment works end-to-end and the tier-2 stateful guard refuses / allows the vault rename, and a write-only LockConfiguration removal is refused (#8081), and a tags-only deploy keeps the lock's grace window (#8485), 8 phases passed"
