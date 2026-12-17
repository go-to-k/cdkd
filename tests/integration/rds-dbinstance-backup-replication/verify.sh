#!/usr/bin/env bash
# verify.sh — cdkd RDS DBInstance automated backup replication on the SDK
# route (go-to-k/cdkd#5640).
#
# Before #5640 AutomaticBackupReplicationRegion / -RetentionPeriod routed the
# whole instance to Cloud Control; the provisionedBy=sdk assertion in every
# phase is what a pre-fix cdkd fails.
#
# CloudFormation's handler starts the replication once the instance is
# available, with a call to the DESTINATION region naming the instance's ARN;
# a changed retention stops it and starts it again; a removed region stops it
# (`ResourceModelHelper.shouldStart/StopAutomaticBackupReplication`).
#
# Phases (`CDKD_TEST_BR`; the destination is DEST_REGION, never the stack's):
#   1. create with retention 2: the instance lists a replication to
#      DEST_REGION, whose automated backup there reads retention 2; the
#      instance routes via the SDK provider; `cdkd drift` reports it clean.
#   2. retention: 3: the same instance replicates to DEST_REGION with
#      retention 3; `cdkd drift` reports it clean.
#   2b. keyless (go-to-k/cdkd#7538): the template drops only
#      AutomaticBackupReplicationKmsKeyId. The instance is storage-encrypted,
#      so RDS refuses a keyless restart; CloudFormation fails the update with
#      the replication unchanged. cdkd must refuse it before the stop: the
#      deploy fails naming the key, and the instance still lists the SAME
#      replication (same automated-backup ARN, retention 3). A pre-fix cdkd
#      stops it first, and the refused restart leaves none.
#   3. removed: the instance lists no replication; `cdkd drift` reports it
#      clean.
#   3b. the managed master password turned off out of band: `cdkd drift`
#      reports ManageMasterUserPassword (before go-to-k/cdkd#8535 only
#      MasterUserSecret), `drift --revert` turns it back on, drift clean.
#   4. destroy: the instance and the state file are gone. The replicated
#      automated backups this instance left in DEST_REGION are then counted
#      (a NOTE: CloudFormation's delete makes no replication call either) and
#      swept, by this instance's identifier only.
#
# Budget: create ~8 min, each replication start or stop a few minutes, the
# delete ~5 min.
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

STACK="CdkdRdsDbInstanceBackupReplicationExample"
REGION="${AWS_REGION:-us-east-1}"
# Any region other than the stack's that takes the replication.
if [ "${REGION}" = "us-west-2" ]; then
  DEST_REGION="us-east-1"
else
  DEST_REGION="us-west-2"
fi
export CDKD_TEST_BR_DEST="${DEST_REGION}"
# The instance is storage-encrypted, so each start needs a KMS key in
# DEST_REGION: that region's AWS managed RDS key (no key is created here).
# Resolved after the cleanup helpers are defined (see "Pre-run cleanup").
CDKD_TEST_BR_KMS=""
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# The stack file's INSTANCE_ID.
INSTANCE_ID="cdkd-rds-bkrepl-integ"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DRIFT_JSON="${TMPDIR:-/tmp}/cdkd-5640-bkrepl-drift.$$.json"

# The replicated automated backups' ARNs `assert_replicating` read off the
# instance this run, space-separated.
SEEN_BACKUP_ARNS=""

# The replicated automated backups of THIS fixture's instance in DEST_REGION,
# one ARN per line; empty when RDS lists none (it answers not-found then).
# Scoped by the fixed DBInstanceIdentifier only, never a broader listing, and
# to backups whose Region is not DEST_REGION: a replicated backup reports its
# source's region, so a same-named instance's own retained backups there (a
# run of this fixture in DEST_REGION) are left alone.
replicated_backups() {
  local out
  if ! out="$(aws rds describe-db-instance-automated-backups \
      --db-instance-identifier "${INSTANCE_ID}" --region "${DEST_REGION}" \
      --query "DBInstanceAutomatedBackups[?Region!='${DEST_REGION}'].DBInstanceAutomatedBackupsArn" \
      --output text 2>&1)"; then
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && return 0
    echo "${out}" >&2
    return 1
  fi
  [ "${out}" = "None" ] || printf '%s\n' ${out}
  # Every replicated backup this run SAW listed on the instance, whether or not
  # the identifier listing above reaches it in DEST_REGION.
  local arn
  for arn in ${SEEN_BACKUP_ARNS}; do
    if ! out="$(aws rds describe-db-instance-automated-backups \
        --db-instance-automated-backups-arn "${arn}" --region "${DEST_REGION}" \
        --query 'DBInstanceAutomatedBackups[0].DBInstanceAutomatedBackupsArn' --output text 2>&1)"; then
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && continue
      echo "${out}" >&2
      return 1
    fi
    [ "${out}" = "None" ] || printf '%s\n' "${out}"
  done
}

# Deletes each replicated backup `replicated_backups` lists, until it lists
# none (one still settling can refuse the delete for a while); idempotent.
# Returns 1 when some remain after ~5 min or the listing fails.
sweep_replicated_backups() {
  local arns arn
  for _ in $(seq 1 30); do
    arns="$(replicated_backups | sort -u)" || return 1
    [ -z "${arns}" ] && return 0
    for arn in ${arns}; do
      case "${arn}" in
        arn:aws*:rds:"${DEST_REGION}":*:auto-backup:?*) ;;
        *)
          echo "WARN: teardown sweep refused: '${arn}' is not an automated backup ARN in ${DEST_REGION}" >&2
          continue
          ;;
      esac
      # Best effort; the listing above is what decides.
      aws rds delete-db-instance-automated-backup \
        --db-instance-automated-backups-arn "${arn}" --region "${DEST_REGION}" >/dev/null 2>&1 || true
    done
    sleep 10
  done
  return 1
}

CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DRIFT_JSON}"
  # Phase 3b's out-of-band password file, if an abort left it.
  [ -n "${OOB_INPUT:-}" ] && rm -f "${OOB_INPUT}"
  # The replication first, by the instance's own ARN, then the instance by its
  # fixed name, waited out: a run aborted before the create returned has no
  # record naming it, and while it lives its subnet group, security group and
  # VPC cannot be deleted by `state destroy` below.
  local arn
  arn="$(aws rds describe-db-instances --db-instance-identifier "${INSTANCE_ID}" \
    --region "${REGION}" --query 'DBInstances[0].DBInstanceArn' --output text 2>/dev/null)"
  case "${arn}" in
    arn:aws*:rds:*:db:"${INSTANCE_ID}")
      # A leftover instance's replicated backup joins the sweep below, whether
      # or not the identifier listing reaches it.
      local leftover
      leftover="$(aws rds describe-db-instances --db-instance-identifier "${INSTANCE_ID}" \
        --region "${REGION}" \
        --query 'DBInstances[0].DBInstanceAutomatedBackupsReplications[0].DBInstanceAutomatedBackupsArn' \
        --output text 2>/dev/null)"
      case "${leftover}" in
        arn:aws*:rds:"${DEST_REGION}":*:auto-backup:?*) SEEN_BACKUP_ARNS="${SEEN_BACKUP_ARNS} ${leftover}" ;;
      esac
      aws rds stop-db-instance-automated-backups-replication \
        --source-db-instance-arn "${arn}" --region "${DEST_REGION}" >/dev/null 2>&1
      ;;
  esac
  aws rds delete-db-instance \
    --db-instance-identifier "${INSTANCE_ID}" \
    --region "${REGION}" \
    --skip-final-snapshot \
    --delete-automated-backups >/dev/null 2>&1
  aws rds wait db-instance-deleted --db-instance-identifier "${INSTANCE_ID}" \
    --region "${REGION}" >/dev/null 2>&1
  sweep_replicated_backups
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # Not silenced: a VPC still held by a deleting instance must show.
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --skip-final-snapshot \
      --yes
  fi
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

CDKD_TEST_BR_KMS="$(aws kms describe-key --key-id alias/aws/rds --region "${DEST_REGION}" \
  --query 'KeyMetadata.Arn' --output text)" || CDKD_TEST_BR_KMS=""
case "${CDKD_TEST_BR_KMS}" in
  arn:aws*:kms:"${DEST_REGION}":*:key/?*) export CDKD_TEST_BR_KMS ;;
  *)
    echo "FAIL: could not resolve the aws/rds KMS key in ${DEST_REGION} ('${CDKD_TEST_BR_KMS}')" >&2
    exit 1
    ;;
esac

deploy_phase() { # usage: deploy_phase <CDKD_TEST_BR value, empty for the create>
  if [ -z "$1" ]; then
    env -u CDKD_TEST_BR node "${LOCAL_DIST}" deploy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  else
    CDKD_TEST_BR="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  fi
}

instance_field() { # usage: instance_field <JMESPath under DBInstances[0]>
  aws rds describe-db-instances --db-instance-identifier "${INSTANCE_ID}" --region "${REGION}" \
    --query "DBInstances[0].$1" --output text || return 1
}

# The ARN of the instance's replicated automated backup ("None" when it lists
# no replication).
replication_arn() {
  instance_field 'DBInstanceAutomatedBackupsReplications[0].DBInstanceAutomatedBackupsArn' || return 1
}

assert_sdk_route() { # usage: assert_sdk_route <phase label>
  local by
  by="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r '[.resources[] | select(.resourceType == "AWS::RDS::DBInstance") | .provisionedBy // "missing"] | if length == 1 then .[0] else "records:\(length)" end')" || {
    echo "FAIL ($1): could not read the state record" >&2
    exit 1
  }
  if [ "${by}" != "sdk" ]; then
    echo "FAIL ($1): the DB instance is provisionedBy '${by}', expected sdk — AutomaticBackupReplication* must not route it to Cloud Control (go-to-k/cdkd#5640)" >&2
    exit 1
  fi
}

assert_replicating() { # usage: assert_replicating <expected retention> <phase label>
  local arn retention
  arn="$(replication_arn)"
  case "${arn}" in
    arn:aws*:rds:"${DEST_REGION}":*:auto-backup:?*) SEEN_BACKUP_ARNS="${SEEN_BACKUP_ARNS} ${arn}" ;;
    *)
      echo "FAIL ($2): the instance lists replication '${arn}', expected one to ${DEST_REGION} (go-to-k/cdkd#5640)" >&2
      instance_field 'DBInstanceAutomatedBackupsReplications' >&2 || true
      exit 1
      ;;
  esac
  if ! retention="$(aws rds describe-db-instance-automated-backups \
      --db-instance-automated-backups-arn "${arn}" --region "${DEST_REGION}" \
      --query 'DBInstanceAutomatedBackups[0].BackupRetentionPeriod' --output text)"; then
    echo "FAIL ($2): could not read the replicated automated backup ${arn}" >&2
    return 1
  fi
  if [ "${retention}" != "$1" ]; then
    echo "FAIL ($2): the replicated automated backup reads retention '${retention}', expected '$1' (go-to-k/cdkd#5640)" >&2
    exit 1
  fi
  echo "    OK ($2): replicating to ${DEST_REGION}, retention ${retention}"
}

assert_drift_clean() { # usage: assert_drift_clean <phase label>
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json >"${DRIFT_JSON}" 2>/dev/null || true
  if [ "$(jq -r 'if type == "array" and length > 0 then "yes" else "no" end' "${DRIFT_JSON}" 2>/dev/null)" != "yes" ]; then
    echo "FAIL ($1): cdkd drift --json produced no stack report:" >&2
    cat "${DRIFT_JSON}" >&2
    exit 1
  fi
  local clean drifted
  clean="$(jq '[.[].clean[] | select(.type == "AWS::RDS::DBInstance")] | length' "${DRIFT_JSON}")"
  drifted="$(jq '[.[].drifted[] | select(.type == "AWS::RDS::DBInstance")] | length' "${DRIFT_JSON}")"
  if [ "${clean}" != "1" ] || [ "${drifted}" != "0" ]; then
    echo "FAIL ($1): cdkd drift reports the DB instance clean=${clean} drifted=${drifted}, expected it clean (go-to-k/cdkd#5640)" >&2
    jq '[.[].drifted[] | select(.type == "AWS::RDS::DBInstance")]' "${DRIFT_JSON}" >&2
    exit 1
  fi
  echo "    OK ($1): cdkd drift reports the DB instance clean"
}

# --- Phase 1: create with a replication ---------------------------------------
echo "==> Phase 1: create the instance replicating to ${DEST_REGION}, retention 2"
deploy_phase ""
assert_sdk_route "phase 1"
assert_replicating 2 "phase 1: the replication started after the create"
RESOURCE_ID="$(instance_field 'DbiResourceId')"
case "${RESOURCE_ID}" in
  db-?*) echo "    instance ${INSTANCE_ID} is ${RESOURCE_ID}" ;;
  *) echo "FAIL: could not read the instance's DbiResourceId ('${RESOURCE_ID}')" >&2; exit 1 ;;
esac
assert_drift_clean "phase 1"

assert_same_instance() { # usage: assert_same_instance <phase label>
  local now
  now="$(instance_field 'DbiResourceId')"
  if [ "${now}" != "${RESOURCE_ID}" ]; then
    echo "FAIL ($1): the instance was REPLACED (DbiResourceId ${RESOURCE_ID} -> ${now}); the replication properties are mutable" >&2
    exit 1
  fi
}

# --- Phase 2: a changed retention restarts it ---------------------------------
echo "==> Phase 2: retention 3"
deploy_phase retention
assert_sdk_route "phase 2"
assert_same_instance "phase 2"
assert_replicating 3 "phase 2: the replication restarted with the new retention"
assert_drift_clean "phase 2"

# --- Phase 2b: dropping only the KMS key is refused (go-to-k/cdkd#7538) --------
echo "==> Phase 2b: drop only the replication's KMS key (refused, replication kept)"
P2_ARN="$(replication_arn)"
P2B_LOG="${TMPDIR:-/tmp}/cdkd-7538-bkrepl-keyless.$$.log"
if deploy_phase keyless >"${P2B_LOG}" 2>&1; then
  echo "FAIL (phase 2b): the deploy dropping only AutomaticBackupReplicationKmsKeyId of an encrypted instance succeeded; CloudFormation fails it (go-to-k/cdkd#7538)" >&2
  tail -40 "${P2B_LOG}" >&2
  rm -f "${P2B_LOG}"
  exit 1
fi
if ! grep -qF 'without an AutomaticBackupReplicationKmsKeyId' "${P2B_LOG}"; then
  echo "FAIL (phase 2b): the deploy failed, but not with cdkd's keyless-restart refusal (go-to-k/cdkd#7538):" >&2
  tail -40 "${P2B_LOG}" >&2
  rm -f "${P2B_LOG}"
  exit 1
fi
rm -f "${P2B_LOG}"
echo "    OK (phase 2b): the deploy was refused naming AutomaticBackupReplicationKmsKeyId"
assert_same_instance "phase 2b"
P2B_ARN="$(replication_arn)"
if [ "${P2B_ARN}" != "${P2_ARN}" ]; then
  echo "FAIL (phase 2b): the replication changed from '${P2_ARN}' to '${P2B_ARN}': the refused update stopped it (go-to-k/cdkd#7538)" >&2
  exit 1
fi
assert_replicating 3 "phase 2b: the replication is unchanged"

# --- Phase 3: removal stops it --------------------------------------------------
echo "==> Phase 3: drop the replication"
deploy_phase removed
assert_sdk_route "phase 3"
assert_same_instance "phase 3"
P3_ARN="$(replication_arn)"
if [ "${P3_ARN}" != "None" ]; then
  echo "FAIL (phase 3): the instance still lists replication '${P3_ARN}' after the template dropped it (go-to-k/cdkd#5640)" >&2
  exit 1
fi
echo "    OK (phase 3): the instance lists no replication"
assert_drift_clean "phase 3"

# --- Phase 3b: the managed master password turned off out of band (go-to-k/cdkd#8535) ---
echo "==> Phase 3b: turn the managed master password off out of band"
# The password goes through a private file, never argv.
OOB_SUFFIX="$(openssl rand -hex 16)"
OOB_INPUT="$(umask 077 && mktemp)"
printf '{"DBInstanceIdentifier":"%s","ManageMasterUserPassword":false,"MasterUserPassword":"Cdkd%s","ApplyImmediately":true}' \
  "${INSTANCE_ID}" "${OOB_SUFFIX}" >"${OOB_INPUT}"
unset OOB_SUFFIX
aws rds modify-db-instance --region "${REGION}" --cli-input-json "file://${OOB_INPUT}" >/dev/null \
  || { rm -f "${OOB_INPUT}"; echo "FAIL (phase 3b): could not turn the managed password off" >&2; exit 1; }
rm -f "${OOB_INPUT}"
SECRET="unread"
STATUS="unread"
for _ in $(seq 1 60); do
  SECRET="$(instance_field 'MasterUserSecret.SecretArn')" || SECRET="unreadable"
  STATUS="$(instance_field 'DBInstanceStatus')" || STATUS="unreadable"
  [ "${SECRET}" = "None" ] && [ "${STATUS}" = "available" ] && break
  sleep 20
done
if [ "${SECRET}" != "None" ] || [ "${STATUS}" != "available" ]; then
  echo "FAIL (phase 3b): ${INSTANCE_ID} still holds a managed secret or is not available (${STATUS})" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${DRIFT_JSON}" 2>/dev/null || true
MANAGED_DRIFT="$(jq '[.[].drifted[] | select(.type == "AWS::RDS::DBInstance") | .changes[] | select(.path == "ManageMasterUserPassword")] | length' "${DRIFT_JSON}" 2>/dev/null || echo 0)"
if [ "${MANAGED_DRIFT}" != "1" ]; then
  echo "FAIL (phase 3b): cdkd drift does not report ManageMasterUserPassword after it was turned off out of band (go-to-k/cdkd#8535)" >&2
  jq '[.[].drifted[] | select(.type == "AWS::RDS::DBInstance")]' "${DRIFT_JSON}" >&2 || cat "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    OK (phase 3b): cdkd drift reports ManageMasterUserPassword"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --revert --yes
SECRET="$(instance_field 'MasterUserSecret.SecretArn')" || SECRET="unreadable"
case "${SECRET}" in
  arn:*) echo "    OK (phase 3b): drift --revert turned the managed master password back on" ;;
  *) echo "FAIL (phase 3b): no managed secret after drift --revert ('${SECRET}')" >&2; exit 1 ;;
esac
assert_drift_clean "phase 3b"

# --- Phase 3c: replicate again, so the destroy has a copy to leave (go-to-k/cdkd#8546) ---
# Phase 3 stopped the replication (which removes the replicated backups), so
# without this the destroy below would have nothing in DEST_REGION to leave
# and the #8546 arm would pass vacuously.
echo "==> Phase 3c: replicate again (retention 3) and wait for the replicated backup"
deploy_phase retention
assert_sdk_route "phase 3c"
assert_same_instance "phase 3c"
assert_replicating 3 "phase 3c: the replication started again"
P3C_START="$(date +%s)"
P3C_STATUS=""
for _ in $(seq 1 60); do
  if ! P3C_STATUS="$(aws rds describe-db-instance-automated-backups \
      --db-instance-identifier "${INSTANCE_ID}" --region "${DEST_REGION}" \
      --query "DBInstanceAutomatedBackups[?Region!='${DEST_REGION}'].Status | [0]" --output text 2>&1)"; then
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${P3C_STATUS}" ||
      { echo "FAIL (phase 3c): replicated backup read undetermined: ${P3C_STATUS}" >&2; exit 1; }
    P3C_STATUS="absent"
  fi
  [ "${P3C_STATUS}" = "replicating" ] && break
  sleep 30
done
if [ "${P3C_STATUS}" != "replicating" ]; then
  echo "FAIL (phase 3c): no replicated automated backup of ${INSTANCE_ID} in ${DEST_REGION} after 30 min (last status '${P3C_STATUS}'); the #8546 arm below would prove nothing" >&2
  exit 1
fi
echo "    OK (phase 3c): a replicated backup is replicating in ${DEST_REGION} after $(( $(date +%s) - P3C_START ))s"

# --- Phase 4: destroy ---------------------------------------------------------
echo "==> Phase 4: destroy"
DESTROY_LOG="$(mktemp)"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1 | tee "${DESTROY_LOG}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
if gone_probe aws rds describe-db-instances --db-instance-identifier "${INSTANCE_ID}" --region "${REGION}"; then
  STATUS="gone"
elif ! STATUS="$(aws rds describe-db-instances --db-instance-identifier "${INSTANCE_ID}" \
    --region "${REGION}" --query 'DBInstances[0].DBInstanceStatus' --output text 2>&1)"; then
  # The instance can vanish between the probe and this requery.
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${STATUS}" \
    && STATUS="gone" \
    || { echo "FAIL: describe-db-instances requery undetermined: ${STATUS}" >&2; exit 1; }
fi
if [ "${STATUS}" != "gone" ] && [ "${STATUS}" != "deleting" ]; then
  echo "FAIL: ${INSTANCE_ID} is '${STATUS}' after destroy" >&2
  exit 1
fi
echo "    OK: ${INSTANCE_ID} is ${STATUS}"

LEFT="$(replicated_backups | sort -u)"
echo "NOTE: replicated automated backups of ${INSTANCE_ID} left in ${DEST_REGION} after destroy: $(printf '%s' "${LEFT}" | grep -c . || true)"
# go-to-k/cdkd#8546: RDS keeps the replicated backups (retained) when the
# instance is deleted; the destroy must name them with their delete command.
# Phase 3c made one, so none left is a broken premise, never a pass.
if [ -z "${LEFT}" ]; then
  echo "FAIL [#8546] premise: the destroy left no replicated automated backup in ${DEST_REGION} (phase 3c saw one replicating)" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
for arn in ${LEFT}; do
  if ! LEFT_STATUS="$(aws rds describe-db-instance-automated-backups --db-instance-automated-backups-arn "${arn}" \
      --region "${DEST_REGION}" --query 'DBInstanceAutomatedBackups[0].Status' --output text 2>&1)"; then
    echo "FAIL [#8546]: could not read the left backup ${arn}: ${LEFT_STATUS}" >&2
    rm -f "${DESTROY_LOG}"
    exit 1
  fi
  [ "${LEFT_STATUS}" = "retained" ] ||
    { echo "FAIL [#8546] premise: the left backup ${arn} is '${LEFT_STATUS}', not retained" >&2; rm -f "${DESTROY_LOG}"; exit 1; }
done
echo "    OK [#8546]: the replicated backups in ${DEST_REGION} outlived the destroy as retained"
if [ -n "${LEFT}" ]; then
  grep -Eq "aws( --profile [^ ]+)? rds delete-db-instance-automated-backup --db-instance-automated-backups-arn arn:aws[a-z-]*:rds:${DEST_REGION}:[0-9]+:auto-backup:[^ ]+ --region ${DEST_REGION}" "${DESTROY_LOG}" || {
    echo "FAIL [#8546]: the destroy left replicated automated backups in ${DEST_REGION} without naming them" >&2
    rm -f "${DESTROY_LOG}"
    exit 1
  }
  echo "    OK [#8546]: the destroy named the replicated backups in ${DEST_REGION}"
fi
rm -f "${DESTROY_LOG}"
if ! sweep_replicated_backups; then
  echo "FAIL: the sweep left replicated automated backups of ${INSTANCE_ID} in ${DEST_REGION}" >&2
  replicated_backups >&2 || true
  exit 1
fi

cleanup
trap - EXIT INT TERM

echo "[verify] PASS — RDS DBInstance automated backup replication on the SDK route (go-to-k/cdkd#5640)"
