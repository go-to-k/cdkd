#!/usr/bin/env bash
# verify.sh — cdkd RDS Aurora integ test (issue #609 DBCluster security backfill).
#
# The rds-aurora fixture deploys an Aurora Serverless v2 L2 cluster + writer
# instance + DBProxy / DBProxyEndpoint family AND a standalone L1
# `rds.CfnDBCluster` ("SecurityCluster") added for the #609 DBCluster
# SDK-unwired security backfill (this fixture absorbed the DBCluster half of
# the former standalone `rds-security-backfill` fixture per the "do not
# proliferate per-property integ fixtures" directive).
#
# This script asserts that the SecurityCluster's #609 security props each
# reach AWS after `cdkd deploy` — each was SDK-unwired before #609:
#   ManageMasterUserPassword / MasterUserSecret / MonitoringRoleArn /
#   MonitoringInterval / EnableIAMDatabaseAuthentication
#   — asserted via DescribeDBClusters (MonitoringRoleArn deploy also proves the #794 IAM-race retry).
#
# #5004 (removal KEEPS the live value, as CloudFormation does): DeletionProtection
# + EnableIAMDatabaseAuthentication are SET on the SecurityCluster in phase 1 and
# DROPPED in the phase-2 UPDATE pass (CDKD_TEST_UPDATE=true). A real
# CloudFormation A/B (#5004) showed CFn KEEPS both on removal, and
# ModifyDBCluster treats an absent field as "no change", so cdkd sends no
# reset. Phase 2 asserts both are STILL true via DescribeDBClusters; the
# destroys pass --remove-protection because protection is retained.
# A companion change drops BackupRetentionPeriod (7 in phase 1), which
# CloudFormation RESETS to 1: asserting the reset BEFORE the keeps proves
# ModifyDBCluster fired in the removal deploy.
# #5466: the SecurityCluster's SecondsUntilAutoPause is 600 in phase 1 and
# 1800 in phase 2; each is asserted live (a pre-fix cdkd never sends it).
# #1160 (VpcSecurityGroupIds removal): phase 2 also drops the SecurityCluster's
# VpcSecurityGroupIds. A real CloudFormation A/B showed CloudFormation moves
# the cluster to the VPC's `default` security group, so phase 2 asserts that.
# #1160 (Port / monitoring / managed-password removal): phase 2 also drops
# Port (reset to 5432), MonitoringInterval + MonitoringRoleArn (kept), and
# ManageMasterUserPassword + MasterUserSecret with a MasterUserPassword added
# (managed password turned off), each as CloudFormation does (A/B on #1160).
#
# #1160 (DBProxy removal kept + warned): the proxy sets DebugLogging=true in
# phase 1 and DROPS it in phase 2. ModifyDBProxy keeps an omitted setting and
# CloudFormation keeps it too (CFn A/B on issue #1160), so cdkd sends no reset:
# phase 2 asserts the live DebugLogging is STILL true and the deploy printed
# the warning naming DebugLogging as left in place, as CloudFormation leaves it.
#
# #3993 (no Cloud Control final snapshot): the L2 AuroraCluster is routed via
# Cloud Control (its record is seeded to cc-api after phase 1, since #2762 the
# deploy creates it on the SDK route; asserted, so the arm cannot pass
# vacuously), whose registry
# delete handler took an untagged `rds-snapshot-<random>` on every delete. The
# run fails if any manual snapshot of that cluster was created after it began;
# cleanup deletes any such snapshot either way.
#
# #4030 (CloudFormation's default DeletionPolicy): the L1 SecurityCluster
# declares no DeletionPolicy (asserted), whose CloudFormation default for a
# DBCluster is Snapshot, so the phase-3 destroy must take exactly one
# `<cluster id>-final-<UTC timestamp>` snapshot; cleanup deletes it.
#
# #2204 (--remove-protection compensation): phase 2b starts with
# DeletionProtection still ON (phase 2 kept it), adds an out-of-band member instance to the
# SecurityCluster so DeleteDBCluster refuses TERMINALLY, runs
# `cdkd destroy --remove-protection` (which must fail) and asserts the guard
# is back ON — cdkd turned it off and the delete failed, so cdkd must restore
# it. The phase-3 destroy then passes --remove-protection too.
#
# #4087 (DBProxyTargetGroup is cc-broken): Cloud Control's read and delete
# handlers cannot address the type by its TargetGroupArn. Phase 1b deploys Tags
# on the proxy's target group (CDKD_TEST_TG_TAGS=v1) and asserts they reach AWS
# on the SDK route. Phase 1c rewrites the record to provisionedBy=cc-api (what a
# pre-fix binary recorded when an unhandled key routed it), then redeploys with
# changed Tags (v2): the record must flip back to sdk with the SAME physicalId,
# without a replacement, and the tag diff must land. Phase 2 drops Tags (all
# removed). Before phase 2b's destroy the record is seeded to cc-api again, so
# that destroy only passes the failure-set check if the target group is deleted
# through the SDK provider.
#
# #2762 (DBCluster parameter group, windows, CopyTagsToSnapshot, StorageType):
# phase 1 declares all five on the SecurityCluster and asserts each live
# (the provisionedBy=sdk guard is what a pre-fix cdkd fails). Phase 2 changes
# the maintenance window and drops the other four, which must be kept.
#
# #2762 (DBInstance PromotionTier): the L2 writer instance declares
# PromotionTier 0, its only key that was SDK-unwired; phase 1 asserts the
# writer is provisionedBy=sdk (what a pre-fix cdkd fails) with tier 0 live.
#
# #2762 (DBProxyEndpoint EndpointNetworkType): the reader endpoint declares
# EndpointNetworkType=IPV4. Before #2762 the key was SDK-unwired, which routed
# the endpoint to Cloud Control; phase 1 asserts provisionedBy=sdk, the recorded
# value, and the live value from DescribeDBProxyEndpoints. Only the routing
# check discriminates: IPV4 is also AWS's default, so the live value cannot
# prove cdkd sent the key (DUAL needs a dual-stack VPC). The unit and sdk-wire
# suites own the CreateDBProxyEndpoint send.
#
# #2762 (DBProxy DefaultAuthScheme / EndpointNetworkType /
# TargetConnectionNetworkType): the proxy declares NONE / IPV4 / IPV4. Before
# #2762 all three were SDK-unwired, which routed the proxy to Cloud Control;
# phase 1 asserts provisionedBy=sdk, the recorded values and the live values
# from DescribeDBProxies. As for the endpoint, only the routing check
# discriminates (the values are AWS's defaults here); the unit and sdk-wire
# suites own the CreateDBProxy / ModifyDBProxy send.
#
# go-to-k/cdkd#5639 (DBCluster EnableCloudwatchLogsExports): the
# SecurityCluster exports `postgresql` in phase 1 (asserted live; before #5639
# the provisionedBy=sdk guard fails) and swaps it for `iam-db-auth-error` in
# phase 2, which ModifyDBCluster's CloudwatchLogsExportConfiguration enables
# and disables in one call (asserted live). Cleanup deletes the CloudWatch log
# groups RDS created for the exports.
#
# go-to-k/cdkd#5639 (DBCluster AssociatedRoles): the SecurityCluster attaches
# an import role for `s3Import` in phase 1 (asserted live; before #5639 the
# provisionedBy=sdk guard fails), swaps it for an export role for `s3Export`
# in phase 1b, which detaches one and attaches the other, and drops the
# property in phase 2, which detaches the export role (each asserted live).
# Both roles are stack resources in every phase.
#
# go-to-k/cdkd#5639 (DBCluster scalars): phase 1 declares
# AutoMinorVersionUpgrade false, Performance Insights on with 7-day retention,
# NetworkType IPV4 and EnableHttpEndpoint true (each asserted live; before
# #5639 the provisionedBy=sdk guard fails). Phase 2 flips
# AutoMinorVersionUpgrade to true, raises the retention to 465 days with
# DatabaseInsightsMode `standard` -> `advanced`, and DROPS EnableHttpEndpoint,
# which turns the Data API off as CloudFormation does (each asserted live).
# NetworkType IPV4 is AWS's default: only the routing guard discriminates it.
# EngineLifecycleSupport (Extended Support disabled, asserted live) stays
# unchanged.
# go-to-k/cdkd#5707: phase 1a turns that declared Data API off out of band
# and asserts `cdkd drift --revert` turns it back on and converges.
# go-to-k/cdkd#8448: phase 1a-8448 does the same with the GlobalMemberCluster's
# declared global write forwarding, which the read once left out.
#
# go-to-k/cdkd#5639 (DBCluster BacktrackWindow, EnableLocalWriteForwarding,
# ClusterScalabilityType): the EngineCluster (aurora-mysql) declares
# ClusterScalabilityType standard in every phase, BacktrackWindow 3600 and
# write forwarding on in phase 1 (asserted live; before #5639 its
# provisionedBy=sdk check fails), BacktrackWindow 7200 in phases 1b / 1c
# (asserted live), and DROPS both in phase 2: the live window stays 7200 and
# forwarding turns off, as CloudFormation's handler does (both asserted live).
# go-to-k/cdkd#5639 (EngineMode, AvailabilityZones): the EngineCluster also
# declares EngineMode provisioned in every phase and the VPC's zones in phases
# 1-1c (route, record and live values asserted), and DROPS the zones in phase
# 2, which completes in place keeping the live zones (asserted).
# go-to-k/cdkd#5639 (DBInstanceParameterGroupName): the UpgradeCluster (one
# writer) records the 16 instance parameter group in phase 1 (route asserted),
# and phase 2 upgrades it 16.13 -> 17.9 with the 17 group, which its writer
# must hold once the upgrade settles (asserted live).
# go-to-k/cdkd#5639 (EnableGlobalWriteForwarding / ReplicationSourceIdentifier /
# SourceRegion): phase 1 asserts the GlobalMemberCluster requests global write
# forwarding, and that the ReplicaCluster (an Aurora MySQL read replica of an
# RDS for MySQL instance, SourceRegion declared) is provisionedBy=sdk and
# replicates from that instance's ARN (live).
#
# The SecurityCluster is also asserted to carry `provisionedBy=sdk` in cdkd
# state — a routing guard proving none of the set props flipped the resource
# to the Cloud Control path (which would make the SDK-provider verification
# meaningless). Also asserts the destroy path cleans up the whole stack.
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

# Phase 2 resolves the L2 cluster's generated master password into the
# SecurityCluster through a dynamic reference (issue #1160), so state versions
# are swept like every secret-consuming fixture (issue #2096). Sourced by
# absolute path before the `cd` below, so the helper exists before the first
# `cleanup` can fire.
REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
. "${REPO_ROOT}/tests/integration/s3-versions.sh"
. "${REPO_ROOT}/tests/integration/revert-identity.sh"

cd "$(dirname "$0")"

STACK="RdsAuroraStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# Issue #5467: tagged onto the EngineCluster, so cleanup's sweep for an
# unrecorded replacement matches only THIS run's clusters, never a peer's.
export CDKD_TEST_RUN_ID="rds-aurora-$(date +%s)-$$"
# go-to-k/cdkd#5639: the GlobalCluster's name, as lib/ derives it from the run id.
GLOBAL_CLUSTER_NAME="rdsaurorastack-${CDKD_TEST_RUN_ID}"
# The GlobalMemberCluster's generated identifier, resolved from state after phase 1.
GLOBAL_MEMBER_ID=""
# go-to-k/cdkd#5639: the UpgradeCluster, its writer and its two instance
# parameter groups, resolved from state after phase 1.
UPGRADE_CLUSTER_ID=""
UPGRADE_WRITER_ID=""
UPGRADE_PARAMS16=""
UPGRADE_PARAMS17=""
# go-to-k/cdkd#5639: the ReplicaCluster and its RDS for MySQL source instance,
# resolved from state after phase 1.
REPLICA_CLUSTER_ID=""
REPLICA_SOURCE_ID=""

EXPECTED_MONITORING_INTERVAL=60
EXPECTED_IAM_AUTH="true"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Auto-generated physical name; resolved from cdkd state after deploy.
DB_CLUSTER_ID=""
# go-to-k/cdkd#2762: the SecurityCluster's parameter group, for the cleanup below.
PARAMS_NAME=""
# Phase 2b's out-of-band cluster member (issue #2204). Not in cdkd state, so no
# cdkd destroy removes it: cleanup deletes it FIRST, or the SecurityCluster
# (and the VPC under it) cannot be deleted. Set just before the create.
OOB_INSTANCE_ID=""
# Phase 2b's captured destroy output; removed by cleanup too, since a signal
# landing mid-destroy never reaches the phase's own `rm`.
DESTROY_2B_LOG=""
# Phase 2b's go-to-k/cdkd#2319 check: the deployments/*.jsonl keys before the
# destroy, and the RESOURCE_FAILED events read after it (AWS text: removed by
# cleanup on every exit).
EVENT_KEYS_2B=""
EVENTS_2B=""
# Phase 1a's captured drift --revert output (issue #5707), likewise.
REVERT_1A_LOG=""
# Phase 1a's revert identity snapshots (go-to-k/cdkd#6639), removed by cleanup.
REVERT_1A_DIR=""
REVERT_8448_LOG=""
REVERT_8448_DIR=""
# Phase 1c's captured deploy output (issue #4087), removed by cleanup likewise.
DEPLOY_1C_LOG=""
# Phase 2's captured deploy output (issue #1160 DBProxy arm), likewise.
DEPLOY_2_LOG=""
# Phase 2c (issue #5467): the EngineCluster before and after its Engine swap,
# and the refused deploy's captured output. Cleanup deletes both clusters.
ENGINE_CLUSTER_OLD=""
ENGINE_CLUSTER_NEW=""
DEPLOY_2C_LOG=""
# When the forced swap began (UTC), bounding cleanup's sweep for a replacement
# an interrupted swap left unrecorded.
ENGINE_SWAP_START=""
# Issue #3993: the L2 cluster's identifier, and when this run began (UTC,
# second precision, the prefix AWS's SnapshotCreateTime is compared on).
AURORA_CLUSTER_ID=""
RUN_START=""

# Print the manual snapshots of cluster $1 created at or after RUN_START, one
# id per line. Fails (rc 1) when the listing or a timestamp is unreadable, so
# a caller cannot read an error as "none".
this_run_cluster_snapshots() { # usage: this_run_cluster_snapshots <cluster id>
  local out
  out=$(aws rds describe-db-cluster-snapshots --db-cluster-identifier "$1" \
    --snapshot-type manual --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r --arg start "${RUN_START}" '
    .DBClusterSnapshots
    | if all(.[]; (.SnapshotCreateTime // "") | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(\\+00:00|Z)$"))
      then .[] | select(.SnapshotCreateTime[0:19] >= $start) | .DBClusterSnapshotIdentifier
      else error("unreadable SnapshotCreateTime") end'
}

# Delete the out-of-band member and wait for it to be gone. One still
# `creating` refuses the delete, so wait for `available` first.
delete_oob_instance() { # usage: delete_oob_instance <instance id>
  aws rds wait db-instance-available --db-instance-identifier "$1" --region "${REGION}" || true
  aws rds delete-db-instance --db-instance-identifier "$1" --region "${REGION}" >/dev/null || return 1
  aws rds wait db-instance-deleted --db-instance-identifier "$1" --region "${REGION}"
}

# Issue #4087 helpers. The target group's logical id, from state.
TG_TYPE="AWS::RDS::DBProxyTargetGroup"
tg_field() { # usage: tg_field <jq path under the resource, e.g. .physicalId>
  local state
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  echo "${state}" | jq -r --arg t "${TG_TYPE}" "[.resources | to_entries[] | select(.value.resourceType == \$t) | .value${1}] | first // \"\""
}
# The target group's user tags as sorted `k=v` pairs, space-joined.
tg_tags() { # usage: tg_tags <target group arn>
  aws rds list-tags-for-resource --resource-name "$1" --region "${REGION}" \
    --query "join(' ', sort(TagList[?!starts_with(Key, 'aws:')].join('=', [Key, Value]) || \`[]\`))" \
    --output text
}
# Rewrite the target group's record to provisionedBy=cc-api, the record a
# pre-fix binary wrote when an unhandled key auto-routed it to Cloud Control.
seed_tg_cc_api() {
  local state seeded
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  seeded=$(echo "${state}" | jq --arg t "${TG_TYPE}" \
    '.resources |= with_entries(if .value.resourceType == $t then .value.provisionedBy = "cc-api" else . end)') || return 1
  printf '%s\n' "${seeded}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || return 1
  [ "$(tg_field .provisionedBy)" = "cc-api" ] || { echo "FAIL: seeding the target group record to cc-api did not stick" >&2; return 1; }
}

# Issue #3993 premise: rewrite the L2 AuroraCluster's record to
# provisionedBy=cc-api, the record a binary that routed it through Cloud Control
# wrote (every one before go-to-k/cdkd#2762 wired its last unhandled key). Both
# routes record the DBClusterIdentifier as the physical id, and the record
# stays cc-api on later deploys (AWS::RDS::DBCluster is not in
# STICKY_CC_MIGRATION_EXEMPT), so the arm no longer depends on which DBCluster
# properties the SDK provider handles.
seed_aurora_cc_api() {
  local state seeded by
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  # Simulate a record from before unset-key capture. Carrying the SDK read's
  # omissions over to a Cloud Control read invents AllocatedStorage drift (#8303).
  seeded=$(echo "${state}" | jq -e '.resources |= with_entries(
    if .value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))
    then .value.provisionedBy = "cc-api" | del(.value.ccUnsetKeysAtCapture)
    else . end)') || return 1
  printf '%s\n' "${seeded}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null || return 1
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  by=$(echo "${state}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))) | .value.provisionedBy // "sdk"] | first // ""')
  [ "${by}" = "cc-api" ] || { echo "FAIL: seeding the L2 AuroraCluster record to cc-api did not stick (got '${by}')" >&2; return 1; }
}

# This stack's deployments/*.jsonl keys, sorted, one per line (go-to-k/cdkd#2319).
# A failed listing returns non-zero, so a caller never reads an empty list as
# "no new events".
deployment_event_keys() {
  local listed
  listed="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
    --prefix "cdkd/${STACK}/${REGION}/deployments/" --output json)" || return 1
  printf '%s' "${listed}" | jq -r '.Contents // [] | .[].Key | select(endswith(".jsonl"))' | LC_ALL=C sort
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS RDS resources"
  # Do NOT silence stderr on `state destroy` — a partial-failure (e.g. a VPC
  # dependency still 'deleting' from an in-flight DBCluster) silently leaves
  # orphan resources otherwise. See PR #735 retrospective. The stdout-piped
  # calls below ARE allowed to be silent: the redundant delete is best-effort
  # (state destroy already handled it on the happy path) and the `s3 rm`
  # calls are expected to NotFound after state destroy succeeds.
  set +eu
  [ -n "${DESTROY_2B_LOG}" ] && rm -f "${DESTROY_2B_LOG}"
  [ -n "${EVENT_KEYS_2B}" ] && rm -f "${EVENT_KEYS_2B}"
  [ -n "${EVENTS_2B}" ] && rm -f "${EVENTS_2B}"
  [ -n "${DEPLOY_1C_LOG}" ] && rm -f "${DEPLOY_1C_LOG}"
  [ -n "${REVERT_1A_LOG}" ] && rm -f "${REVERT_1A_LOG}"
  [ -n "${REVERT_1A_DIR}" ] && rm -rf "${REVERT_1A_DIR}"
  [ -n "${REVERT_8448_LOG}" ] && rm -f "${REVERT_8448_LOG}"
  [ -n "${REVERT_8448_DIR}" ] && rm -rf "${REVERT_8448_DIR}"
  [ -n "${DEPLOY_2_LOG}" ] && rm -f "${DEPLOY_2_LOG}"
  [ -n "${DEPLOY_2C_LOG}" ] && rm -f "${DEPLOY_2C_LOG}"
  if [ -n "${OOB_INSTANCE_ID}" ]; then
    delete_oob_instance "${OOB_INSTANCE_ID}" || true
  fi
  # go-to-k/cdkd#5639: RDS creates one log group per exported log type and
  # deletes none of them with the cluster. Named exactly, never swept by
  # prefix; RDS names them by the lower-cased identifier. On the pre-run pass,
  # the cluster a leftover state record names.
  LOG_CLUSTER_ID="${DB_CLUSTER_ID}"
  if [ -z "${LOG_CLUSTER_ID}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    LOG_CLUSTER_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
      jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.physicalId // empty] | first // ""')
  fi
  # go-to-k/cdkd#5639: RDS refuses to delete a cluster mid-upgrade, so let an
  # in-flight phase-2 upgrade settle first (up to 60 minutes). Only a cluster
  # still `upgrading` / `modifying` is waited on; a gone one ends it at once.
  # The writer is waited on too: it can still read `upgrading` once the
  # cluster reads `available`.
  if [ -n "${UPGRADE_CLUSTER_ID}" ]; then
    for _ in $(seq 1 120); do
      UPGRADE_STATUS_CLEAN=$(aws rds describe-db-clusters --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" \
        --region "${REGION}" --query 'DBClusters[0].Status' --output text 2>&1)
      UPGRADE_WRITER_STATUS_CLEAN=""
      [ -n "${UPGRADE_WRITER_ID}" ] && UPGRADE_WRITER_STATUS_CLEAN=$(aws rds describe-db-instances \
        --db-instance-identifier "${UPGRADE_WRITER_ID}" --region "${REGION}" \
        --query 'DBInstances[0].DBInstanceStatus' --output text 2>&1)
      case "${UPGRADE_STATUS_CLEAN} ${UPGRADE_WRITER_STATUS_CLEAN}" in
        upgrading* | modifying* | *" upgrading" | *" modifying") sleep 30 ;;
        *) break ;;
      esac
    done
  fi
  # go-to-k/cdkd#5639: the ReplicaCluster and its source instance. A failed
  # phase 1 never set their ids, so read them from a leftover state record,
  # before state destroy deletes it. RDS refuses to delete a cluster or an
  # instance still `creating`, so let either settle first (up to 60 minutes);
  # a gone one ends the wait at once.
  if [ -z "${REPLICA_CLUSTER_ID}${REPLICA_SOURCE_ID}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    REPLICA_STATE_CLEAN=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true)
    if [ -n "${REPLICA_STATE_CLEAN}" ]; then
      REPLICA_CLUSTER_ID=$(jq -r '.resources.ReplicaCluster.physicalId // ""' <<<"${REPLICA_STATE_CLEAN}" 2>/dev/null)
      REPLICA_SOURCE_ID=$(jq -r '.resources.ReplicaSourceInstance.physicalId // ""' <<<"${REPLICA_STATE_CLEAN}" 2>/dev/null)
    fi
  fi
  if [ -n "${REPLICA_CLUSTER_ID}${REPLICA_SOURCE_ID}" ]; then
    for _ in $(seq 1 120); do
      REPLICA_STATUS_CLEAN=""
      [ -n "${REPLICA_CLUSTER_ID}" ] && REPLICA_STATUS_CLEAN=$(aws rds describe-db-clusters \
        --db-cluster-identifier "${REPLICA_CLUSTER_ID}" --region "${REGION}" \
        --query 'DBClusters[0].Status' --output text 2>&1)
      REPLICA_SOURCE_STATUS_CLEAN=""
      [ -n "${REPLICA_SOURCE_ID}" ] && REPLICA_SOURCE_STATUS_CLEAN=$(aws rds describe-db-instances \
        --db-instance-identifier "${REPLICA_SOURCE_ID}" --region "${REGION}" \
        --query 'DBInstances[0].DBInstanceStatus' --output text 2>&1)
      case "${REPLICA_STATUS_CLEAN} ${REPLICA_SOURCE_STATUS_CLEAN}" in
        creating* | backing-up* | modifying* | *" creating" | *" backing-up" | *" modifying") sleep 30 ;;
        *) break ;;
      esac
    done
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # --remove-protection: an aborted run can leave the phase-1
    # DeletionProtection=true live on the SecurityCluster (#1160 fixture
    # shape); idempotent when protection is already off.
    # --skip-final-snapshot: the policy-less L1 resource defaults to Snapshot
    # (#4030), and a cleanup snapshot would outlive the run (RUN_START is empty
    # before the run) or be refused on a resource still `creating`.
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --remove-protection \
      --skip-final-snapshot \
      --yes
  fi
  if [ -n "${DB_CLUSTER_ID}" ]; then
    # Best-effort flip-off before the redundant raw delete — a protected
    # cluster (aborted between phases 1 and 2) refuses delete-db-cluster.
    aws rds modify-db-cluster \
      --db-cluster-identifier "${DB_CLUSTER_ID}" \
      --region "${REGION}" \
      --no-deletion-protection \
      --apply-immediately >/dev/null 2>&1 || true
    aws rds delete-db-cluster \
      --db-cluster-identifier "${DB_CLUSTER_ID}" \
      --region "${REGION}" \
      --skip-final-snapshot >/dev/null 2>&1 || true
  fi
  # go-to-k/cdkd#5639: the UpgradeCluster's writer, the cluster and its two
  # instance parameter groups, in that order; a no-op once state destroy
  # deleted them. Each waits for the previous delete, since RDS refuses to
  # delete a cluster with a member or a group still in use.
  if [ -n "${UPGRADE_WRITER_ID}" ]; then
    if UPGRADE_DELETE_OUT=$(aws rds delete-db-instance --db-instance-identifier "${UPGRADE_WRITER_ID}" \
      --region "${REGION}" --skip-final-snapshot 2>&1); then
      aws rds wait db-instance-deleted --db-instance-identifier "${UPGRADE_WRITER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif grep -qiE 'already being deleted|deleting' <<<"${UPGRADE_DELETE_OUT}"; then
      # state destroy's delete is still in flight: wait for it instead.
      aws rds wait db-instance-deleted --db-instance-identifier "${UPGRADE_WRITER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${UPGRADE_DELETE_OUT}"; then
      echo "WARN: cleanup could not delete the #5639 UpgradeWriter ${UPGRADE_WRITER_ID}; delete it by hand: ${UPGRADE_DELETE_OUT}" >&2
    fi
  fi
  if [ -n "${UPGRADE_CLUSTER_ID}" ]; then
    if UPGRADE_DELETE_OUT=$(aws rds delete-db-cluster --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" \
      --region "${REGION}" --skip-final-snapshot 2>&1); then
      aws rds wait db-cluster-deleted --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif grep -qiE 'already being deleted|deleting' <<<"${UPGRADE_DELETE_OUT}"; then
      # state destroy's delete is still in flight: wait for it instead.
      aws rds wait db-cluster-deleted --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${UPGRADE_DELETE_OUT}"; then
      echo "WARN: cleanup could not delete the #5639 UpgradeCluster ${UPGRADE_CLUSTER_ID}; delete it by hand: ${UPGRADE_DELETE_OUT}" >&2
    fi
  fi
  for upgrade_params in "${UPGRADE_PARAMS16}" "${UPGRADE_PARAMS17}"; do
    [ -n "${upgrade_params}" ] || continue
    if ! UPGRADE_DELETE_OUT=$(aws rds delete-db-parameter-group --db-parameter-group-name "${upgrade_params}" \
      --region "${REGION}" 2>&1); then
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${UPGRADE_DELETE_OUT}" \
        || echo "WARN: cleanup could not delete the #5639 parameter group ${upgrade_params}; delete it by hand: ${UPGRADE_DELETE_OUT}" >&2
    fi
  done
  # go-to-k/cdkd#2762: the SecurityCluster's parameter group, which RDS refuses
  # to delete while the cluster still uses it, so after the cluster is gone.
  # Best effort: a no-op once state destroy deleted it.
  if [ -n "${PARAMS_NAME}" ]; then
    # Wait only for a cluster already `deleting`: one a refused delete left
    # `available` would hold the waiter for its full 30 minutes.
    if [ -n "${DB_CLUSTER_ID}" ] && [ "$(aws rds describe-db-clusters \
      --db-cluster-identifier "${DB_CLUSTER_ID}" --region "${REGION}" \
      --query 'DBClusters[0].Status' --output text 2>/dev/null)" = "deleting" ]; then
      aws rds wait db-cluster-deleted --db-cluster-identifier "${DB_CLUSTER_ID}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    fi
    if ! PARAMS_DELETE_OUT=$(aws rds delete-db-cluster-parameter-group \
      --db-cluster-parameter-group-name "${PARAMS_NAME}" --region "${REGION}" 2>&1); then
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${PARAMS_DELETE_OUT}" \
        || echo "WARN: cleanup could not delete the #2762 parameter group ${PARAMS_NAME}: ${PARAMS_DELETE_OUT}" >&2
    fi
  fi
  # go-to-k/cdkd#5639: the exported-log groups RDS created; resolved above,
  # before `state destroy` deleted the record.
  if [ -n "${LOG_CLUSTER_ID}" ]; then
    LOG_CLUSTER_LOWER=$(printf '%s' "${LOG_CLUSTER_ID}" | tr '[:upper:]' '[:lower:]')
    for log_type in postgresql iam-db-auth-error; do
      LOG_GROUP="/aws/rds/cluster/${LOG_CLUSTER_LOWER}/${log_type}"
      if LOG_DELETE_OUT=$(aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" 2>&1); then
        echo "    cleanup: deleted log group ${LOG_GROUP}"
      elif ! grep -q 'ResourceNotFoundException' <<<"${LOG_DELETE_OUT}"; then
        echo "    WARN: cleanup could not delete log group ${LOG_GROUP}; delete it by hand: ${LOG_DELETE_OUT}" >&2
      fi
    done
  fi
  # Issue #5467: the EngineCluster (DeletionPolicy Delete, no instance), both
  # before and after phase 2c's replacement; a no-op once destroyed. A forced
  # swap interrupted before its record was saved leaves a replacement no
  # variable names: only then, sweep the EngineCluster names created since that
  # deploy began that carry THIS run's `cdkd-integ-run` tag, never the old one
  # and never a peer run's.
  ENGINE_CLUSTERS_THIS_RUN=""
  if [ -z "${ENGINE_CLUSTER_NEW}" ] && [ -n "${ENGINE_SWAP_START}" ]; then
    ENGINE_CLUSTERS_THIS_RUN=$(aws rds describe-db-clusters --region "${REGION}" \
      --query "DBClusters[?starts_with(DBClusterIdentifier, 'rdsaurorastack-enginecluster') && DBClusterIdentifier != '${ENGINE_CLUSTER_OLD}' && ClusterCreateTime >= '${ENGINE_SWAP_START}' && length(TagList[?Key=='cdkd-integ-run' && Value=='${CDKD_TEST_RUN_ID}'] || \`[]\`) > \`0\`].DBClusterIdentifier" \
      --output text 2>/dev/null | tr '\t' ' ')
  fi
  for engine_cluster in ${ENGINE_CLUSTER_OLD} ${ENGINE_CLUSTER_NEW} ${ENGINE_CLUSTERS_THIS_RUN}; do
    aws rds delete-db-cluster \
      --db-cluster-identifier "${engine_cluster}" \
      --region "${REGION}" \
      --skip-final-snapshot >/dev/null 2>&1 || true
  done
  # go-to-k/cdkd#5639: this run's GlobalMemberCluster and global cluster; a
  # no-op once destroyed. A member must leave before either delete is accepted.
  # The members are read from this run's global cluster too, so a member whose
  # create returned before its state record was saved is still swept.
  GLOBAL_MEMBER_ARNS_CLEAN=$(aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" \
    --region "${REGION}" --query "join(' ', GlobalClusters[0].GlobalClusterMembers[].DBClusterArn || \`[]\`)" --output text 2>/dev/null)
  if [ -n "${GLOBAL_MEMBER_ID}" ]; then
    GLOBAL_MEMBER_ARN_CLEAN=$(aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
      --region "${REGION}" --query 'DBClusters[0].DBClusterArn' --output text 2>/dev/null)
    case " ${GLOBAL_MEMBER_ARNS_CLEAN} " in
      *" ${GLOBAL_MEMBER_ARN_CLEAN} "*) ;;
      *) [ -n "${GLOBAL_MEMBER_ARN_CLEAN}" ] && [ "${GLOBAL_MEMBER_ARN_CLEAN}" != "None" ] \
        && GLOBAL_MEMBER_ARNS_CLEAN="${GLOBAL_MEMBER_ARNS_CLEAN} ${GLOBAL_MEMBER_ARN_CLEAN}" ;;
    esac
  fi
  [ "${GLOBAL_MEMBER_ARNS_CLEAN}" = "None" ] && GLOBAL_MEMBER_ARNS_CLEAN=""
  for member_arn in ${GLOBAL_MEMBER_ARNS_CLEAN}; do
    # Only a cluster ARN: an unexpected `None` or other text never reaches a call.
    case "${member_arn}" in arn:*:cluster:?*) ;; *) continue ;; esac
    aws rds remove-from-global-cluster --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" \
      --db-cluster-identifier "${member_arn}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${GLOBAL_MEMBER_ARNS_CLEAN}" ]; then
    # The detach is asynchronous, and RDS refuses either delete until the
    # member list is empty: wait up to 10 minutes for it.
    for _ in $(seq 1 60); do
      GLOBAL_MEMBERS_CLEAN=$(aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" \
        --region "${REGION}" --query "length(GlobalClusters[0].GlobalClusterMembers || \`[]\`)" --output text 2>&1)
      [ "${GLOBAL_MEMBERS_CLEAN}" = "0" ] && break
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${GLOBAL_MEMBERS_CLEAN}" && break
      sleep 10
    done
  fi
  for member_arn in ${GLOBAL_MEMBER_ARNS_CLEAN}; do
    case "${member_arn}" in arn:*:cluster:?*) ;; *) continue ;; esac
    member_id="${member_arn##*:cluster:}"
    # A just-detached cluster is `modifying` for a while: wait up to 10
    # minutes for `available` (or gone) before the delete.
    for _ in $(seq 1 60); do
      MEMBER_STATUS_CLEAN=$(aws rds describe-db-clusters --db-cluster-identifier "${member_id}" \
        --region "${REGION}" --query 'DBClusters[0].Status' --output text 2>&1)
      [ "${MEMBER_STATUS_CLEAN}" = "available" ] && break
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${MEMBER_STATUS_CLEAN}" && break
      sleep 10
    done
    if ! MEMBER_DELETE_OUT=$(aws rds delete-db-cluster --db-cluster-identifier "${member_id}" \
      --region "${REGION}" --skip-final-snapshot 2>&1); then
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${MEMBER_DELETE_OUT}" \
        || echo "WARN: cleanup could not delete the #5639 global-cluster member ${member_id}; delete it by hand: ${MEMBER_DELETE_OUT}" >&2
    fi
  done
  # go-to-k/cdkd#5639: the ReplicaCluster, then its source instance, which
  # RDS keeps while a replica reads from it; a no-op once state destroy
  # deleted them.
  if [ -n "${REPLICA_CLUSTER_ID}" ]; then
    if REPLICA_DELETE_OUT=$(aws rds delete-db-cluster --db-cluster-identifier "${REPLICA_CLUSTER_ID}" \
      --region "${REGION}" --skip-final-snapshot 2>&1); then
      aws rds wait db-cluster-deleted --db-cluster-identifier "${REPLICA_CLUSTER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif grep -qiE 'already being deleted|deleting' <<<"${REPLICA_DELETE_OUT}"; then
      # state destroy's delete is still in flight: wait for it instead.
      aws rds wait db-cluster-deleted --db-cluster-identifier "${REPLICA_CLUSTER_ID}" --region "${REGION}" >/dev/null 2>&1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${REPLICA_DELETE_OUT}"; then
      echo "WARN: cleanup could not delete the #5639 ReplicaCluster ${REPLICA_CLUSTER_ID}; delete it by hand: ${REPLICA_DELETE_OUT}" >&2
    fi
  fi
  if [ -n "${REPLICA_SOURCE_ID}" ]; then
    if REPLICA_DELETE_OUT=$(aws rds delete-db-instance --db-instance-identifier "${REPLICA_SOURCE_ID}" \
      --region "${REGION}" --skip-final-snapshot --delete-automated-backups 2>&1); then
      :
    elif grep -qiE 'already being deleted|deleting' <<<"${REPLICA_DELETE_OUT}"; then
      # state destroy's delete is still in flight.
      :
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${REPLICA_DELETE_OUT}"; then
      echo "WARN: cleanup could not delete the #5639 ReplicaSourceInstance ${REPLICA_SOURCE_ID}; delete it by hand: ${REPLICA_DELETE_OUT}" >&2
    fi
  fi
  if ! GLOBAL_DELETE_OUT=$(aws rds delete-global-cluster \
    --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" --region "${REGION}" 2>&1); then
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${GLOBAL_DELETE_OUT}" \
      || echo "WARN: cleanup could not delete the #5639 global cluster ${GLOBAL_CLUSTER_NAME}; delete it by hand: ${GLOBAL_DELETE_OUT}" >&2
  fi
  # Issue #4030: the SecurityCluster's final snapshot from this run's destroy.
  # Older ones are not this run's to delete.
  if [ -n "${DB_CLUSTER_ID}" ] && [ -n "${RUN_START}" ]; then
    if ! SEC_SNAPS_TO_CLEAN=$(this_run_cluster_snapshots "${DB_CLUSTER_ID}"); then
      echo "    WARN: cleanup could not list the manual snapshots of ${DB_CLUSTER_ID}; check for a leftover by hand" >&2
      SEC_SNAPS_TO_CLEAN=""
    fi
    for snap in ${SEC_SNAPS_TO_CLEAN}; do
      aws rds wait db-cluster-snapshot-available --db-cluster-snapshot-identifier "${snap}" --region "${REGION}"
      aws rds delete-db-cluster-snapshot --db-cluster-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null \
        && echo "    cleanup: deleted this run's manual snapshot ${snap}"
    done
  fi
  # go-to-k/cdkd#5639: RDS takes a manual `preupgrade-<cluster>-...` snapshot
  # of the UpgradeCluster before phase 2's major upgrade, and no destroy
  # deletes it. This run's cluster only (its name is generated per run).
  if [ -n "${UPGRADE_CLUSTER_ID}" ] && [ -n "${RUN_START}" ]; then
    if ! UPGRADE_SNAPS_TO_CLEAN=$(this_run_cluster_snapshots "${UPGRADE_CLUSTER_ID}"); then
      echo "    WARN: cleanup could not list the manual snapshots of ${UPGRADE_CLUSTER_ID}; check for a leftover preupgrade-* by hand" >&2
      UPGRADE_SNAPS_TO_CLEAN=""
    fi
    for snap in ${UPGRADE_SNAPS_TO_CLEAN}; do
      aws rds wait db-cluster-snapshot-available --db-cluster-snapshot-identifier "${snap}" --region "${REGION}"
      aws rds delete-db-cluster-snapshot --db-cluster-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null \
        && echo "    cleanup: deleted this run's manual snapshot ${snap}"
    done
  fi
  # Issue #3993: a manual snapshot of the L2 cluster this run created (the
  # leak, or the reverted-fix proof). Older ones are not this run's to delete.
  if [ -n "${AURORA_CLUSTER_ID}" ] && [ -n "${RUN_START}" ]; then
    if ! SNAPS_TO_CLEAN=$(this_run_cluster_snapshots "${AURORA_CLUSTER_ID}"); then
      echo "    WARN: cleanup could not list the manual snapshots of ${AURORA_CLUSTER_ID}; check for a leftover rds-snapshot-* by hand" >&2
      SNAPS_TO_CLEAN=""
    fi
    for snap in ${SNAPS_TO_CLEAN}; do
      aws rds wait db-cluster-snapshot-available --db-cluster-snapshot-identifier "${snap}" --region "${REGION}"
      aws rds delete-db-cluster-snapshot --db-cluster-snapshot-identifier "${snap}" --region "${REGION}" >/dev/null \
        && echo "    cleanup: deleted this run's manual snapshot ${snap}"
    done
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # NONCURRENT only, per ../s3-versions.sh: this also runs from the failure
  # and signal traps, where a live state.json may be the only record of a
  # standing resource. The success path does the full sweep.
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent || true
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

# --- Phase 1: deploy --------------------------------------------------
RUN_START=$(date -u +%Y-%m-%dT%H:%M:%S)
echo "==> Phase 1: deploy with the local binary (run start ${RUN_START}Z)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi
# Issue #3993: put the L2 AuroraCluster on the Cloud Control route (see
# seed_aurora_cc_api) before the premise check below reads the record.
seed_aurora_cc_api
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)

# Resolve the security cluster's auto-generated identifier from cdkd state.
# The L2 DatabaseCluster and the L1 EngineCluster (issue #5467) also produce
# an AWS::RDS::DBCluster, so select by logical id stem ('SecurityCluster') to
# disambiguate.
DB_CLUSTER_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.physicalId] | first // ""')
if [ -z "${DB_CLUSTER_ID}" ] || [ "${DB_CLUSTER_ID}" = "null" ]; then
  echo "FAIL: could not resolve the SecurityCluster DBCluster identifier from state" >&2
  echo "${STATE}" | jq '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster") | {key, physicalId: .value.physicalId}]'
  exit 1
fi
echo "    resolved SecurityCluster identifier: ${DB_CLUSTER_ID}"

# Issue #3993 premise: the L2 AuroraCluster must be Cloud Control-routed, or
# the no-snapshot assertion (after phase 3; phase 2b's destroy is the one that
# deletes this cluster) tests the SDK path it always passed. Its record is
# seeded to cc-api above: since go-to-k/cdkd#2762 every key the L2 emits is
# handled, so the deploy itself creates it on the SDK route.
AURORA_CLUSTER_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))) | .value.physicalId] | first // ""')
AURORA_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))) | .value.provisionedBy // "sdk"] | first // ""')
if [ -z "${AURORA_CLUSTER_ID}" ] || [ "${AURORA_CLUSTER_ID}" = "null" ]; then
  echo "FAIL: could not resolve the L2 AuroraCluster identifier from state" >&2
  exit 1
fi
if [ "${AURORA_PROVISIONED_BY}" != "cc-api" ]; then
  echo "FAIL: #3993 premise: the L2 AuroraCluster is routed via '${AURORA_PROVISIONED_BY}', expected 'cc-api'" >&2
  exit 1
fi
echo "    OK: L2 AuroraCluster ${AURORA_CLUSTER_ID} is provisionedBy=cc-api (#3993 premise)"
# Without --skip-final-snapshot the fix applies to a RECORDED
# `DeletionPolicy: Delete` only; an absent one is CloudFormation's `Snapshot`
# default, which the Cloud Control route refuses (#4030).
AURORA_DELETION_POLICY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("^AuroraCluster"))) | .value.deletionPolicy // "absent"] | first // ""')
if [ "${AURORA_DELETION_POLICY}" != "Delete" ]; then
  echo "FAIL: #3993 premise: the L2 AuroraCluster records DeletionPolicy '${AURORA_DELETION_POLICY}', expected 'Delete'" >&2
  exit 1
fi

# go-to-k/cdkd#2762 (DBInstance PromotionTier): the L2 writer instance
# declares PromotionTier 0 (RDS's default is 1), its only key that was
# SDK-unwired, which routed the writer to Cloud Control. It must now be
# created on the SDK route, with the tier live. A recorded provisionedBy
# absent from the record is a legacy SDK one; an absent RECORD is not.
WRITER_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^AuroraClusterWriter"))) | .value.provisionedBy // "sdk"] | first // "<no writer record>"')
if [ "${WRITER_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #2762: the L2 writer instance is routed via '${WRITER_PROVISIONED_BY}', expected 'sdk' (PromotionTier still SDK-unwired)" >&2
  exit 1
fi
WRITER_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBInstance" and (.key | test("^AuroraClusterWriter"))) | .value.physicalId] | first // ""')
if [ -z "${WRITER_ID}" ] || [ "${WRITER_ID}" = "null" ]; then
  echo "FAIL: could not resolve the L2 writer instance identifier from state" >&2
  exit 1
fi
WRITER_TIER=$(aws rds describe-db-instances --db-instance-identifier "${WRITER_ID}" \
  --region "${REGION}" --query 'DBInstances[0].PromotionTier' --output text)
if [ "${WRITER_TIER}" != "0" ]; then
  echo "FAIL: #2762: the writer ${WRITER_ID} has PromotionTier '${WRITER_TIER}', expected 0" >&2
  exit 1
fi
echo "    OK: L2 writer ${WRITER_ID} is provisionedBy=sdk with PromotionTier 0 (#2762)"

# --- Routing guard: the SecurityCluster must be SDK-provisioned -------
# If any set prop were still SDK-unwired, #614 routing would flip the
# resource to the Cloud Control path (provisionedBy=cc-api) and the
# SDK-provider assertions below would prove nothing.
CLUSTER_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.provisionedBy] | first // "sdk"')
if [ "${CLUSTER_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: SecurityCluster routed via '${CLUSTER_PROVISIONED_BY}', expected 'sdk' (a set prop is still SDK-unwired → CC-API routing)" >&2
  exit 1
fi
echo "    OK: SecurityCluster provisionedBy=sdk (no SDK-unwired CC-API flip)"

# go-to-k/cdkd#5639 (EngineMode, AvailabilityZones): the EngineCluster
# declares EngineMode `provisioned` and the VPC's zones. Before #5639 either
# routed the cluster to Cloud Control, so the record line below fails a
# pre-fix cdkd. Neither is read back by cdkd; the live DescribeDBClusters
# must report the engine mode and every declared zone (RDS may list more).
ENGINE_AZ_RECORD=$(echo "${STATE}" | jq -r '.resources.EngineCluster | "\(.provisionedBy // "sdk") \(.properties.EngineMode // "absent") \((.properties.AvailabilityZones // []) | length)"')
if [ "${ENGINE_AZ_RECORD}" != "sdk provisioned 2" ]; then
  echo "FAIL: #5639: EngineCluster record [provisionedBy, EngineMode, declared zone count] is '${ENGINE_AZ_RECORD}', want 'sdk provisioned 2' (EngineMode / AvailabilityZones still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
ENGINE_AZ_DECLARED=$(echo "${STATE}" | jq -r '.resources.EngineCluster.properties.AvailabilityZones | sort | join(",")')
ENGINE_AZ_CLUSTER_ID=$(echo "${STATE}" | jq -r '.resources.EngineCluster.physicalId // ""')
# usage: engine_cluster_azs -> "<EngineMode> <sorted live zones, comma-joined>"
engine_cluster_azs() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "${ENGINE_AZ_CLUSTER_ID}" \
    --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r '.DBClusters[0] | "\(.EngineMode // "absent") \((.AvailabilityZones // []) | sort | join(","))"'
}
if [ -z "${ENGINE_AZ_CLUSTER_ID}" ]; then
  echo "FAIL: #5639: could not resolve the EngineCluster identifier from state" >&2
  exit 1
fi
ENGINE_AZ_LIVE=$(engine_cluster_azs) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_AZ_LIVE%% *}" != "provisioned" ]; then
  echo "FAIL: #5639: EngineCluster live EngineMode is '${ENGINE_AZ_LIVE%% *}', want 'provisioned'" >&2
  exit 1
fi
for zone in $(echo "${ENGINE_AZ_DECLARED}" | tr ',' ' '); do
  case ",${ENGINE_AZ_LIVE#* }," in
    *",${zone},"*) ;;
    *)
      echo "FAIL: #5639: declared zone ${zone} is not among the EngineCluster's live zones '${ENGINE_AZ_LIVE#* }'" >&2
      exit 1
      ;;
  esac
done
echo "    OK: EngineCluster provisionedBy=sdk, EngineMode provisioned, zones ${ENGINE_AZ_DECLARED} live (#5639)"

# go-to-k/cdkd#5639: the EngineCluster declares MasterUserAuthenticationType
# `password` (the SecurityCluster cannot: CreateDBCluster refuses any declared
# type beside its Data API). Before #5639 the property routed the cluster to
# Cloud Control; it is write-only (no Describe field), so the route and the
# record are what can be checked.
ENGINE_ROUTE=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("EngineCluster"))) | "\(.value.provisionedBy // "sdk") \(.value.properties.MasterUserAuthenticationType // "absent")"] | first // "<no EngineCluster record>"')
if [ "${ENGINE_ROUTE}" != "sdk password" ]; then
  echo "FAIL: #5639: EngineCluster [provisionedBy, recorded MasterUserAuthenticationType] is '${ENGINE_ROUTE}', want 'sdk password' (MasterUserAuthenticationType is still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
echo "    OK: EngineCluster provisionedBy=sdk with MasterUserAuthenticationType password (#5639)"

# go-to-k/cdkd#5639: the EngineCluster also declares ClusterScalabilityType,
# BacktrackWindow and EnableLocalWriteForwarding, each SDK-unwired before
# #5639 (the route check above fails a pre-fix cdkd). Live values, in one
# line: [BacktrackWindow, write forwarding on/off, ClusterScalabilityType].
# Forwarding reads as CloudFormation projects LocalWriteForwardingStatus:
# `requested` / `enabled` are on. A status still in transition prints itself,
# which no assertion accepts: the deploy returns only once it settled.
# `standard` is AWS's default scalability type, so a describe that omits the
# field reads as `standard`: only the route check discriminates that value.
ENGINE_CLUSTER_ID=$(echo "${STATE}" | jq -r '.resources.EngineCluster.physicalId // ""')
if [ -z "${ENGINE_CLUSTER_ID}" ]; then
  echo "FAIL: #5639: could not resolve the EngineCluster identifier from state" >&2
  exit 1
fi
# usage: engine_cluster_5639 -> "<window> <on|off|status> <scalability type>"
engine_cluster_5639() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "${ENGINE_CLUSTER_ID}" \
    --region "${REGION}" --output json) || return 1
  echo "${out}" | jq -r '.DBClusters[0] | [(.BacktrackWindow // "absent" | tostring), (.LocalWriteForwardingStatus // "absent" | if . == "enabled" or . == "requested" then "on" elif . == "disabled" or . == "absent" then "off" else . end), (.ClusterScalabilityType // "standard")] | join(" ")'
}
ENGINE_5639=$(engine_cluster_5639) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_5639}" != "3600 on standard" ]; then
  echo "FAIL: #5639: phase 1: EngineCluster [BacktrackWindow, write forwarding, ClusterScalabilityType] is '${ENGINE_5639}', want '3600 on standard' (CreateDBCluster did not send them, or returned before forwarding settled)" >&2
  exit 1
fi
echo "    OK: phase 1: EngineCluster backtracks 3600 s, forwards writes, scalability standard (#5639)"

# go-to-k/cdkd#5639 (DBCluster GlobalClusterIdentifier): the GlobalMemberCluster
# joins this run's empty global cluster on create. Before #5639 the declared
# GlobalClusterIdentifier routed it to Cloud Control, which the route check
# fails; the global cluster's member list proves the join reached AWS.
GLOBAL_MEMBER_RECORD=$(echo "${STATE}" | jq -r '.resources.GlobalMemberCluster | "\(.provisionedBy // "sdk") \(.properties.GlobalClusterIdentifier // "absent")"')
if [ "${GLOBAL_MEMBER_RECORD}" != "sdk ${GLOBAL_CLUSTER_NAME}" ]; then
  echo "FAIL: #5639: phase 1: GlobalMemberCluster record [provisionedBy, GlobalClusterIdentifier] is '${GLOBAL_MEMBER_RECORD}', want 'sdk ${GLOBAL_CLUSTER_NAME}' (a property it declares, GlobalClusterIdentifier or EnableGlobalWriteForwarding, is still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
GLOBAL_MEMBER_ID=$(echo "${STATE}" | jq -r '.resources.GlobalMemberCluster.physicalId // ""')
if [ -z "${GLOBAL_MEMBER_ID}" ]; then
  echo "FAIL: #5639: could not resolve the GlobalMemberCluster identifier from state" >&2
  exit 1
fi
# usage: global_member_arn -> the GlobalMemberCluster's ARN
global_member_arn() {
  aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
    --region "${REGION}" --query 'DBClusters[0].DBClusterArn' --output text
}
# usage: global_cluster_members -> the global cluster's member ARNs, sorted, space-joined
global_cluster_members() {
  aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" \
    --region "${REGION}" \
    --query "join(' ', sort(GlobalClusters[0].GlobalClusterMembers[].DBClusterArn || \`[]\`))" \
    --output text
}
GLOBAL_MEMBER_ARN=$(global_member_arn) || { echo "FAIL: #5639: DescribeDBClusters on the GlobalMemberCluster failed" >&2; exit 1; }
if [ -z "${GLOBAL_MEMBER_ARN}" ] || [ "${GLOBAL_MEMBER_ARN}" = "None" ]; then
  echo "FAIL: #5639: could not read the GlobalMemberCluster ARN" >&2
  exit 1
fi
GLOBAL_MEMBERS=$(global_cluster_members) || { echo "FAIL: #5639: DescribeGlobalClusters on ${GLOBAL_CLUSTER_NAME} failed" >&2; exit 1; }
if [ "${GLOBAL_MEMBERS}" != "${GLOBAL_MEMBER_ARN}" ]; then
  echo "FAIL: #5639: phase 1: global cluster ${GLOBAL_CLUSTER_NAME} lists members '${GLOBAL_MEMBERS}', want '${GLOBAL_MEMBER_ARN}' (CreateDBCluster did not send GlobalClusterIdentifier)" >&2
  exit 1
fi
echo "    OK: phase 1: GlobalMemberCluster provisionedBy=sdk and the only member of ${GLOBAL_CLUSTER_NAME} (#5639)"

# go-to-k/cdkd#5639 (DBCluster EnableGlobalWriteForwarding): the
# GlobalMemberCluster's CreateDBCluster carried the flag, which RDS reports as
# requested. Before #5639 the declared key routed it to Cloud Control, which
# the route check above fails.
GLOBAL_FORWARDING_RECORD=$(echo "${STATE}" | jq -r '.resources.GlobalMemberCluster.properties.EnableGlobalWriteForwarding // "absent" | tostring')
if [ "${GLOBAL_FORWARDING_RECORD}" != "true" ]; then
  echo "FAIL: #5639: phase 1: GlobalMemberCluster recorded EnableGlobalWriteForwarding is '${GLOBAL_FORWARDING_RECORD}', want 'true'" >&2
  exit 1
fi
GLOBAL_FORWARDING_LIVE=$(aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
  --region "${REGION}" --query 'DBClusters[0].GlobalWriteForwardingRequested' --output text) \
  || { echo "FAIL: #5639: DescribeDBClusters on the GlobalMemberCluster failed" >&2; exit 1; }
if [ "${GLOBAL_FORWARDING_LIVE}" != "True" ]; then
  echo "FAIL: #5639: phase 1: GlobalMemberCluster GlobalWriteForwardingRequested is '${GLOBAL_FORWARDING_LIVE}', want 'True' (CreateDBCluster did not send EnableGlobalWriteForwarding)" >&2
  exit 1
fi
echo "    OK: phase 1: GlobalMemberCluster requests global write forwarding (#5639)"

# go-to-k/cdkd#5639 (DBCluster ReplicationSourceIdentifier / SourceRegion):
# the ReplicaCluster is a read replica of the ReplicaSourceInstance. Before
# #5639 either declared key routed it to Cloud Control, which the route check
# fails; the live ReplicationSourceIdentifier proves CreateDBCluster sent it.
REPLICA_CLUSTER_ID=$(echo "${STATE}" | jq -r '.resources.ReplicaCluster.physicalId // ""')
REPLICA_SOURCE_ID=$(echo "${STATE}" | jq -r '.resources.ReplicaSourceInstance.physicalId // ""')
if [ -z "${REPLICA_CLUSTER_ID}" ] || [ -z "${REPLICA_SOURCE_ID}" ]; then
  echo "FAIL: #5639: could not resolve the ReplicaCluster / ReplicaSourceInstance identifiers from state" >&2
  exit 1
fi
REPLICA_RECORD=$(echo "${STATE}" | jq -r '.resources.ReplicaCluster | "\(.provisionedBy // "sdk") \(.properties.SourceRegion // "absent")"')
if [ "${REPLICA_RECORD}" != "sdk ${REGION}" ]; then
  echo "FAIL: #5639: phase 1: ReplicaCluster record [provisionedBy, SourceRegion] is '${REPLICA_RECORD}', want 'sdk ${REGION}' (ReplicationSourceIdentifier or SourceRegion is still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
REPLICA_SOURCE_ARN=$(aws rds describe-db-instances --db-instance-identifier "${REPLICA_SOURCE_ID}" \
  --region "${REGION}" --query 'DBInstances[0].DBInstanceArn' --output text) \
  || { echo "FAIL: #5639: DescribeDBInstances on the ReplicaSourceInstance failed" >&2; exit 1; }
REPLICA_LIVE_SOURCE=$(aws rds describe-db-clusters --db-cluster-identifier "${REPLICA_CLUSTER_ID}" \
  --region "${REGION}" --query 'DBClusters[0].ReplicationSourceIdentifier' --output text) \
  || { echo "FAIL: #5639: DescribeDBClusters on the ReplicaCluster failed" >&2; exit 1; }
if [ -z "${REPLICA_SOURCE_ARN}" ] || [ "${REPLICA_SOURCE_ARN}" = "None" ] \
  || [ "${REPLICA_LIVE_SOURCE}" != "${REPLICA_SOURCE_ARN}" ]; then
  echo "FAIL: #5639: phase 1: ReplicaCluster ReplicationSourceIdentifier is '${REPLICA_LIVE_SOURCE}', want the source ARN '${REPLICA_SOURCE_ARN}' (CreateDBCluster did not send it)" >&2
  exit 1
fi
echo "    OK: phase 1: ReplicaCluster provisionedBy=sdk and replicates from ${REPLICA_SOURCE_ID} (#5639)"

# go-to-k/cdkd#5639 (DBCluster DBInstanceParameterGroupName): the
# UpgradeCluster declares the 16 instance parameter group, which
# CreateDBCluster cannot carry. Before #5639 the declared key routed the
# cluster to Cloud Control, which the route check fails. The writer starts on
# the engine's default instance group, which phase 2's upgrade replaces.
UPGRADE_PARAMS16=$(echo "${STATE}" | jq -r '.resources.UpgradeInstanceParams16.physicalId // ""')
UPGRADE_PARAMS17=$(echo "${STATE}" | jq -r '.resources.UpgradeInstanceParams17.physicalId // ""')
UPGRADE_CLUSTER_ID=$(echo "${STATE}" | jq -r '.resources.UpgradeCluster.physicalId // ""')
UPGRADE_WRITER_ID=$(echo "${STATE}" | jq -r '.resources.UpgradeWriter.physicalId // ""')
if [ -z "${UPGRADE_PARAMS16}" ] || [ -z "${UPGRADE_PARAMS17}" ] || [ -z "${UPGRADE_CLUSTER_ID}" ] || [ -z "${UPGRADE_WRITER_ID}" ]; then
  echo "FAIL: #5639: could not resolve the UpgradeCluster, its writer and both instance parameter groups from state" >&2
  exit 1
fi
UPGRADE_RECORD=$(echo "${STATE}" | jq -r '.resources.UpgradeCluster | "\(.provisionedBy // "sdk") \(.properties.DBInstanceParameterGroupName // "absent")"')
if [ "${UPGRADE_RECORD}" != "sdk ${UPGRADE_PARAMS16}" ]; then
  echo "FAIL: #5639: phase 1: UpgradeCluster record [provisionedBy, DBInstanceParameterGroupName] is '${UPGRADE_RECORD}', want 'sdk ${UPGRADE_PARAMS16}' (DBInstanceParameterGroupName is still SDK-unwired, so the cluster routed via Cloud Control)" >&2
  exit 1
fi
# usage: upgrade_state -> "<cluster status> <engine version> <writer status> <writer parameter group> <its apply status>"
upgrade_state() {
  local cluster writer
  cluster=$(aws rds describe-db-clusters --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" \
    --region "${REGION}" --query 'DBClusters[0].[Status, EngineVersion]' --output text) || return 1
  writer=$(aws rds describe-db-instances --db-instance-identifier "${UPGRADE_WRITER_ID}" \
    --region "${REGION}" \
    --query 'DBInstances[0].[DBInstanceStatus, DBParameterGroups[0].DBParameterGroupName, DBParameterGroups[0].ParameterApplyStatus]' \
    --output text) || return 1
  printf '%s %s\n' "${cluster}" "${writer}" | tr -s '\t ' ' '
}
UPGRADE_1=$(upgrade_state) || { echo "FAIL: #5639: describing the UpgradeCluster or its writer failed" >&2; exit 1; }
if [ "${UPGRADE_1}" != "available 16.13 available default.aurora-postgresql16 in-sync" ]; then
  echo "FAIL: #5639: phase 1: UpgradeCluster [status, version, writer status, writer parameter group, apply status] is '${UPGRADE_1}', want 'available 16.13 available default.aurora-postgresql16 in-sync'" >&2
  exit 1
fi
echo "    OK: phase 1: UpgradeCluster provisionedBy=sdk on 16.13, ${UPGRADE_PARAMS16} recorded, writer on the default group (#5639)"

# Issue #4030 premise: the L1 SecurityCluster declares NO DeletionPolicy, so
# its destroy applies CloudFormation's default for a DBCluster, Snapshot.
SEC_DELETION_POLICY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.deletionPolicy // "absent"] | first // ""')
if [ "${SEC_DELETION_POLICY}" != "absent" ]; then
  echo "FAIL: #4030 premise: the SecurityCluster records DeletionPolicy '${SEC_DELETION_POLICY}', expected none" >&2
  exit 1
fi
echo "    OK: SecurityCluster records no DeletionPolicy (#4030 premise)"

# --- Assertions: DBCluster security props reached AWS -----------------
CLUSTER=$(aws rds describe-db-clusters \
  --db-cluster-identifier "${DB_CLUSTER_ID}" \
  --region "${REGION}" \
  --query 'DBClusters[0]' --output json 2>/dev/null)
if [ -z "${CLUSTER}" ] || [ "${CLUSTER}" = "null" ]; then
  echo "FAIL: DescribeDBClusters returned empty for ${DB_CLUSTER_ID}" >&2
  exit 1
fi

# MonitoringInterval: Enhanced Monitoring interval in seconds (fixture sets 60;
# AWS default is 0). A silent-drop would leave AWS at 0. This deploying cleanly
# is also the real-AWS proof of the #794 retry fix (the same-stack monitoring
# role races IAM propagation on the cluster create; the deploy engine now
# retries on the ENHANCED_MONITORING signal until it propagates).
ACTUAL_INTERVAL=$(echo "${CLUSTER}" | jq -r '.MonitoringInterval // "null"')
if [ "${ACTUAL_INTERVAL}" != "${EXPECTED_MONITORING_INTERVAL}" ]; then
  echo "FAIL: DBCluster MonitoringInterval is '${ACTUAL_INTERVAL}', expected '${EXPECTED_MONITORING_INTERVAL}' (silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: DBCluster MonitoringInterval == ${EXPECTED_MONITORING_INTERVAL} (silent-drop CLOSED by #609; #794 retry survived the IAM race)"

# MonitoringRoleArn: present and non-empty proves the role ARN rode the create.
ACTUAL_ROLE=$(echo "${CLUSTER}" | jq -r '.MonitoringRoleArn // "null"')
if [ "${ACTUAL_ROLE}" = "null" ] || [ -z "${ACTUAL_ROLE}" ]; then
  echo "FAIL: DBCluster MonitoringRoleArn is empty (MonitoringRoleArn silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: DBCluster MonitoringRoleArn == ${ACTUAL_ROLE} (silent-drop CLOSED by #609)"

# EnableIAMDatabaseAuthentication: AWS surfaces it as
# IAMDatabaseAuthenticationEnabled. Use the explicit-presence check —
# jq's `//` treats `false` as missing (alternative-on-null-or-false).
ACTUAL_IAM=$(echo "${CLUSTER}" | jq -r 'if has("IAMDatabaseAuthenticationEnabled") then .IAMDatabaseAuthenticationEnabled | tostring else "null" end')
if [ "${ACTUAL_IAM}" != "${EXPECTED_IAM_AUTH}" ]; then
  echo "FAIL: DBCluster IAMDatabaseAuthenticationEnabled is '${ACTUAL_IAM}', expected '${EXPECTED_IAM_AUTH}' (silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: DBCluster EnableIAMDatabaseAuthentication == ${EXPECTED_IAM_AUTH} (silent-drop CLOSED by #609)"

# DeletionProtection: SET true by the phase-1 template (#1160 removable
# field). Same false-vs-null jq trap — use the explicit-presence check.
ACTUAL_PROTECTION=$(echo "${CLUSTER}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end')
if [ "${ACTUAL_PROTECTION}" != "true" ]; then
  echo "FAIL: base DBCluster DeletionProtection is '${ACTUAL_PROTECTION}', expected 'true'" >&2
  exit 1
fi
echo "    OK: base DBCluster DeletionProtection == true (#1160 phase-1 field set)"

# BackupRetentionPeriod: SET to 7 by the phase-1 template (AWS default 1);
# phase 2 drops it and asserts the reset to 1 (the #5004 companion change).
ACTUAL_RETENTION=$(echo "${CLUSTER}" | jq -r '.BackupRetentionPeriod // "null"')
if [ "${ACTUAL_RETENTION}" != "7" ]; then
  echo "FAIL: base DBCluster BackupRetentionPeriod is '${ACTUAL_RETENTION}', expected '7' (phase-2 reset premise)" >&2
  exit 1
fi
echo "    OK: base DBCluster BackupRetentionPeriod == 7 (phase-2 reset premise)"

# #1160 VpcSecurityGroupIds removal premise: phase 1 puts the SecurityCluster
# on AuroraSecurityGroup, which is not the VPC's default group.
# cluster_sgs <cluster id>: "<sg id>:<status>" pairs, sorted.
cluster_sgs() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "$1" --region "${REGION}" \
    --query 'DBClusters[0].VpcSecurityGroups' --output json) || return 1
  echo "${out}" | jq -r '[(. // [])[] | "\(.VpcSecurityGroupId):\(.Status)"] | sort | join(" ")'
}
CUSTOM_SG_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup" and (.key | test("^AuroraSecurityGroup"))) | .value.physicalId] | first // ""')
SG_VPC_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::VPC") | .value.physicalId] | first // ""')
DEFAULT_SG_ID=""
if [ -n "${SG_VPC_ID}" ]; then
  DEFAULT_SG_ID=$(aws ec2 describe-security-groups --region "${REGION}" \
    --filters "Name=vpc-id,Values=${SG_VPC_ID}" "Name=group-name,Values=default" \
    --query 'SecurityGroups[0].GroupId' --output text)
fi
case "${CUSTOM_SG_ID}" in sg-?*) ;; *) echo "FAIL: could not resolve AuroraSecurityGroup's id from state (got '${CUSTOM_SG_ID}')" >&2; exit 1 ;; esac
# --output text prints `None` for an empty match, so match the id shape.
case "${DEFAULT_SG_ID}" in sg-?*) ;; *) echo "FAIL: could not resolve the default security group of VPC '${SG_VPC_ID}' (got '${DEFAULT_SG_ID}')" >&2; exit 1 ;; esac
if [ "${CUSTOM_SG_ID}" = "${DEFAULT_SG_ID}" ]; then
  echo "FAIL: #1160 premise: AuroraSecurityGroup is the VPC default group, so the removal arm could not tell the two apart" >&2
  exit 1
fi
BASE_SGS=$(cluster_sgs "${DB_CLUSTER_ID}")
if [ "${BASE_SGS}" != "${CUSTOM_SG_ID}:active" ]; then
  echo "FAIL: #1160 premise: the SecurityCluster must start on AuroraSecurityGroup only (want '${CUSTOM_SG_ID}:active', got '${BASE_SGS}')" >&2
  exit 1
fi
echo "    OK: base SecurityCluster on AuroraSecurityGroup ${CUSTOM_SG_ID}, not the VPC default ${DEFAULT_SG_ID} (#1160 premise)"

# NOTE: PubliclyAccessible is NOT asserted — AWS rejects it for aurora-postgresql
# ("PubliclyAccessible isn't supported for DB engine aurora-postgresql"); it is
# valid only for Multi-AZ DB clusters (non-Aurora). The provider wiring is
# correct + unit-tested; a real-AWS assertion would need a Multi-AZ DB cluster
# fixture (deferred). See the fixture comment for the full rationale.

# ManageMasterUserPassword + MasterUserSecret: a managed master password is
# reflected by a populated MasterUserSecret (with SecretArn + KmsKeyId).
# Without ManageMasterUserPassword the create would have failed outright
# (no MasterUserPassword was supplied — they are mutually exclusive), so a
# populated secret proves both props rode.
ACTUAL_SECRET=$(echo "${CLUSTER}" | jq -r '.MasterUserSecret.SecretArn // "null"')
if [ "${ACTUAL_SECRET}" = "null" ] || [ -z "${ACTUAL_SECRET}" ]; then
  echo "FAIL: DBCluster MasterUserSecret.SecretArn is empty (ManageMasterUserPassword / MasterUserSecret silent-drop NOT closed)" >&2
  echo "${CLUSTER}" | jq '.MasterUserSecret'
  exit 1
fi
echo "    OK: DBCluster MasterUserSecret populated (${ACTUAL_SECRET}); ManageMasterUserPassword + MasterUserSecret CLOSED by #609"

# #1160 Port removal premise: phase 1 declares Port 5433 (the engine default
# is 5432), so phase 2's reset to the default is observable.
ACTUAL_PORT=$(echo "${CLUSTER}" | jq -r '.Port // "null"')
if [ "${ACTUAL_PORT}" != "5433" ]; then
  echo "FAIL: #1160 premise: base SecurityCluster Port is '${ACTUAL_PORT}', expected 5433" >&2
  exit 1
fi
echo "    OK: base SecurityCluster Port == 5433 (#1160 phase-2 reset premise)"

# Issue #5466: phase 1 declares SecondsUntilAutoPause 600 (AWS default 300).
ACTUAL_AUTO_PAUSE=$(echo "${CLUSTER}" | jq -r '.ServerlessV2ScalingConfiguration.SecondsUntilAutoPause // "null"')
if [ "${ACTUAL_AUTO_PAUSE}" != "600" ]; then
  echo "FAIL: #5466: base SecurityCluster SecondsUntilAutoPause is '${ACTUAL_AUTO_PAUSE}', expected 600 (CreateDBCluster did not send it)" >&2
  exit 1
fi
echo "    OK: base SecurityCluster SecondsUntilAutoPause == 600 (#5466)"

# go-to-k/cdkd#2762: phase 1 declares DBClusterParameterGroupName (this stack's
# SecurityClusterParams), PreferredBackupWindow 03:00-03:30,
# PreferredMaintenanceWindow sun:05:00-sun:05:30, CopyTagsToSnapshot true and
# StorageType aurora-iopt1, each a non-default. Before #2762 each routed the
# cluster to Cloud Control (the provisionedBy=sdk guard above); here each must
# be live. RDS stores a parameter group name in lower case.
PARAMS_NAME=$(echo "${STATE}" | jq -r '.resources.SecurityClusterParams.physicalId // ""')
if [ -z "${PARAMS_NAME}" ]; then
  echo "FAIL: #2762: could not resolve SecurityClusterParams' name from state" >&2
  exit 1
fi
PARAMS_NAME=$(printf '%s' "${PARAMS_NAME}" | tr '[:upper:]' '[:lower:]')
BASE_2762=$(echo "${CLUSTER}" | jq -r '[.DBClusterParameterGroup, .PreferredBackupWindow, .PreferredMaintenanceWindow, (.CopyTagsToSnapshot | tostring), (.StorageType // "absent")] | join(" ")')
WANT_2762="${PARAMS_NAME} 03:00-03:30 sun:05:00-sun:05:30 true aurora-iopt1"
if [ "${BASE_2762}" != "${WANT_2762}" ]; then
  echo "FAIL: #2762: base SecurityCluster [parameter group, backup window, maintenance window, CopyTagsToSnapshot, StorageType] is '${BASE_2762}', want '${WANT_2762}' (CreateDBCluster did not send them)" >&2
  exit 1
fi
echo "    OK: base SecurityCluster carries the declared parameter group, windows, CopyTagsToSnapshot and StorageType (#2762)"

# go-to-k/cdkd#5639: the exported log types, sorted (RDS answers in its own
# order), with nothing pending: the deploy returns once the change applied.
# usage: sec_log_exports <DescribeDBClusters JSON>
sec_log_exports() {
  echo "${1}" | jq -r '"\([.EnabledCloudwatchLogsExports[]?] | sort | join(" ")) pending=\(.PendingModifiedValues.PendingCloudwatchLogsExports // null | tojson)"'
}
BASE_LOGS=$(sec_log_exports "${CLUSTER}")
if [ "${BASE_LOGS}" != "postgresql pending=null" ]; then
  echo "FAIL: #5639: phase 1: SecurityCluster EnabledCloudwatchLogsExports is '${BASE_LOGS}', want 'postgresql pending=null' (CreateDBCluster did not send EnableCloudwatchLogsExports)" >&2
  exit 1
fi
echo "    OK: phase 1: SecurityCluster exports postgresql (#5639)"

# go-to-k/cdkd#5639: the scalars, in one line so a mismatch prints them all.
# usage: sec_scalars <DescribeDBClusters JSON>
sec_scalars() {
  echo "${1}" | jq -r '[(.AutoMinorVersionUpgrade | tostring), (.PerformanceInsightsEnabled | tostring), (.PerformanceInsightsRetentionPeriod | tostring), (.NetworkType // "absent"), (.HttpEndpointEnabled // false | tostring), (.DatabaseInsightsMode // "absent"), (.EngineLifecycleSupport // "absent")] | join(" ")'
}
BASE_SCALARS=$(sec_scalars "${CLUSTER}")
if [ "${BASE_SCALARS}" != "false true 7 IPV4 true standard open-source-rds-extended-support-disabled" ]; then
  echo "FAIL: #5639: phase 1: SecurityCluster [AutoMinorVersionUpgrade, PerformanceInsightsEnabled, PerformanceInsightsRetentionPeriod, NetworkType, HttpEndpointEnabled, DatabaseInsightsMode, EngineLifecycleSupport] is '${BASE_SCALARS}', want 'false true 7 IPV4 true standard open-source-rds-extended-support-disabled' (CreateDBCluster did not send them)" >&2
  exit 1
fi
echo "    OK: phase 1: SecurityCluster carries AutoMinorVersionUpgrade false, Performance Insights on (7 days), NetworkType IPV4, the Data API on, Database Insights standard and Extended Support disabled (#5639)"

# go-to-k/cdkd#5639: the associations, as `<role name>:<feature>` sorted (RDS
# answers in its own order). cdkd returns once each change reads back. An
# unread cluster or a missing list prints a marker, never the empty string a
# detached list prints.
# usage: sec_roles <DescribeDBClusters JSON>
sec_roles() {
  echo "${1}" | jq -r 'if type != "object" then "<no cluster read>" elif .AssociatedRoles == null then "<no AssociatedRoles field>" else ([.AssociatedRoles[] | ((.RoleArn | split("/") | last) + ":" + (.FeatureName // ""))] | sort | join(" ")) end'
}
# usage: state_role_name <logical id fragment> -> the IAM role's name from state
state_role_name() {
  echo "${STATE}" | jq -r --arg frag "$1" '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role" and (.key | test($frag))) | .value.physicalId] | first // ""'
}
IMPORT_ROLE_NAME=$(state_role_name "SecurityS3ImportRole")
EXPORT_ROLE_NAME=$(state_role_name "SecurityS3ExportRole")
if [ -z "${IMPORT_ROLE_NAME}" ] || [ -z "${EXPORT_ROLE_NAME}" ]; then
  echo "FAIL: #5639: could not resolve the SecurityCluster's import / export role names from state (got '${IMPORT_ROLE_NAME}' / '${EXPORT_ROLE_NAME}')" >&2
  exit 1
fi
BASE_ROLES=$(sec_roles "${CLUSTER}")
if [ "${BASE_ROLES}" != "${IMPORT_ROLE_NAME}:s3Import" ]; then
  echo "FAIL: #5639: phase 1: SecurityCluster AssociatedRoles is '${BASE_ROLES}', want '${IMPORT_ROLE_NAME}:s3Import' (the create did not attach the declared role)" >&2
  exit 1
fi
echo "    OK: phase 1: SecurityCluster has the import role attached for s3Import (#5639)"

# --- Phase 1a: drift --revert restores a DECLARED Data API (#5707) -----
# The template declares EnableHttpEndpoint: true. Turn the Data API off out of
# band; `cdkd drift --revert` must turn it back on, because the template (not
# only the readback baseline) declares it. Before #5707 the revert withheld
# every enable and warned instead.
# usage: sec_http_endpoint -> "<HttpEndpointEnabled> <Status>"
sec_http_endpoint() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" --query "DBClusters[0].[HttpEndpointEnabled || \`false\`, Status]" --output text) || return 1
  printf '%s' "${out}" | tr '\t' ' ' | tr '[:upper:]' '[:lower:]'
}
# usage: wait_http_endpoint <want "true available" / "false available">
wait_http_endpoint() {
  local got="" i
  for i in $(seq 1 60); do
    got=$(sec_http_endpoint) || return 1
    [ "${got}" = "$1" ] && return 0
    sleep 10
  done
  echo "FAIL: #5707: SecurityCluster [HttpEndpointEnabled, Status] is '${got}', want '$1' after 10 min" >&2
  return 1
}
# Scoped to the SecurityCluster's own row: once the cluster is drifted on
# purpose, the stack's exit code no longer says which row moved.
# usage: sec_drift_row -> the SecurityCluster's drift JSON section(s), comma-joined
# ("clean", "drifted:<path> <path>", ...); empty when the report lacks the row.
sec_drift_row() {
  local out rc=0
  out=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json) || rc=$?
  case "${rc}" in
    0|1|2) ;;
    *) echo "FAIL: #5707: cdkd drift --json exited ${rc}" >&2; return 1 ;;
  esac
  printf '%s' "${out}" | jq -r --arg id "${SEC_LOGICAL}" '[.[] |
    ((.drifted[]? | select(.logicalId == $id) | "drifted:" + ([.changes[].path] | sort | join(" "))),
     (.clean[]? | select(.logicalId == $id) | "clean"),
     (.deleted[]? | select(.logicalId == $id) | "deleted"),
     (.notSupported[]? | select(.logicalId == $id) | "notSupported"),
     (.skipped[]? | select(.logicalId == $id) | "skipped"),
     (.notCompared[]? | select(.logicalId == $id) | "notCompared:" + .cause))] | join(",")' || return 1
}
echo "==> Phase 1a: drift --revert turns a declared Data API back on (#5707)"
SEC_CLUSTER_ARN=$(echo "${CLUSTER}" | jq -r '.DBClusterArn // ""')
case "${SEC_CLUSTER_ARN}" in
  arn:aws:rds:*:cluster:*) ;;
  *) echo "FAIL: #5707: could not read the SecurityCluster ARN (got '${SEC_CLUSTER_ARN}')" >&2; exit 1 ;;
esac
SEC_LOGICAL=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .key] | first // ""')
if [ -z "${SEC_LOGICAL}" ]; then
  echo "FAIL: #5707: could not resolve the SecurityCluster logical id from state" >&2
  exit 1
fi
# go-to-k/cdkd#5723: the untouched stack is drift-clean as a whole. Before the
# fix the AuroraProxy's secrets-auth `Auth` entries read back with
# `undefined`-valued members the persisted baseline lacks: phantom drift, exit 1.
STACK_DRIFT_RC=0
STACK_DRIFT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json) || STACK_DRIFT_RC=$?
if [ "${STACK_DRIFT_RC}" -ne 0 ]; then
  # go-to-k/cdkd#7198: exit 2 is a clean but INCOMPLETE run (a resource not
  # compared or not supported), so name those rows and the warnings too: one
  # run then says which resource and why. The JSON row spells the type `type`.
  printf '%s' "${STACK_DRIFT}" | jq -r '.[] | (
      (.drifted[]? | "drifted: " + .logicalId + " (" + .type + "): " + ([.changes[].path] | join(" "))),
      (.notCompared[]? | "notCompared: " + .logicalId + " (" + .type + "): cause " + (.cause | tostring)),
      (.notSupported[]? | "notSupported: " + .logicalId + " (" + .type + ")"),
      (.deleted[]? | "deleted: " + .logicalId + " (" + .type + ")"),
      (.warnings[]? | "warning: " + .)
    )' >&2 || printf 'raw drift output: %s\n' "${STACK_DRIFT}" >&2
  echo "FAIL: #5723: cdkd drift on the freshly deployed stack exited ${STACK_DRIFT_RC}, want 0 (phantom drift; an AWS::RDS::DBProxy Auth row is #5723)" >&2
  exit 1
fi
echo "    OK: phase 1a: the freshly deployed stack is drift-clean, AuroraProxy Auth included (#5723)"
PRE_ROW=$(sec_drift_row)
if [ "${PRE_ROW}" != "clean" ]; then
  echo "FAIL: #5707 premise: before the out-of-band change, drift reports ${SEC_LOGICAL} as '${PRE_ROW}', want 'clean'" >&2
  exit 1
fi
aws rds disable-http-endpoint --resource-arn "${SEC_CLUSTER_ARN}" --region "${REGION}" >/dev/null
wait_http_endpoint "false available"
OOB_ROW=$(sec_drift_row)
if [ "${OOB_ROW}" != "drifted:EnableHttpEndpoint" ]; then
  echo "FAIL: #5707: after turning the Data API off, drift reports ${SEC_LOGICAL} as '${OOB_ROW}', want 'drifted:EnableHttpEndpoint'" >&2
  exit 1
fi
# The stack was drift-clean above, so the SecurityCluster is the only row the
# revert touches and it must succeed outright.
REVERT_1A_LOG="$(mktemp)"
REVERT_1A_DIR="$(mktemp -d)"
revert_identity_snapshot "${REVERT_1A_DIR}/revert-ids-1-before" "${STACK}" "${SEC_LOGICAL}" || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --revert --yes >"${REVERT_1A_LOG}" 2>&1 || REVERT_RC=$?
revert_identity_verify "${REVERT_1A_DIR}/revert-ids-1-before" "${REVERT_1A_DIR}/revert-ids-1-after" 1 "${REVERT_1A_LOG}" || exit 1
REVERT_1A_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${REVERT_1A_LOG}")"
if [ "${REVERT_RC}" -ne 0 ]; then
  printf '%s\n' "${REVERT_1A_PLAIN}" >&2
  echo "FAIL: #5707: drift --revert exited ${REVERT_RC}, want 0" >&2
  exit 1
fi
if grep -qF "/${SEC_LOGICAL} " <<<"$(grep -F '✗' <<<"${REVERT_1A_PLAIN}" || true)"; then
  printf '%s\n' "${REVERT_1A_PLAIN}" >&2
  echo "FAIL: #5707: drift --revert reported a failure for ${SEC_LOGICAL}" >&2
  exit 1
fi
if grep -qF 'does not turn the Data API' <<<"${REVERT_1A_PLAIN}"; then
  printf '%s\n' "${REVERT_1A_PLAIN}" >&2
  echo "FAIL: #5707: drift --revert withheld the Data API the template declares" >&2
  exit 1
fi
wait_http_endpoint "true available"
POST_ROW=$(sec_drift_row)
if [ "${POST_ROW}" != "clean" ]; then
  echo "FAIL: #5707: after the revert, drift reports ${SEC_LOGICAL} as '${POST_ROW}', want 'clean' (the revert must converge)" >&2
  exit 1
fi
echo "    OK: phase 1a: drift --revert turned the declared Data API back on, and ${SEC_LOGICAL} is drift-clean after it (#5707)"

# --- Phase 1a-8448: drift reads the declared global write forwarding --------
# go-to-k/cdkd#8448: DescribeDBClusters returns GlobalWriteForwardingRequested,
# which the read once left out, so the GlobalMemberCluster's declared
# EnableGlobalWriteForwarding: true was never compared: turning it off out of
# band was not reported. Off out of band, drift must report it and
# `drift --revert` must turn it back on.
# usage: member_forwarding -> "<GlobalWriteForwardingRequested> <Status>", lower-cased
member_forwarding() {
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
    --region "${REGION}" --query "DBClusters[0].[GlobalWriteForwardingRequested || \`false\`, Status]" --output text) || return 1
  printf '%s' "${out}" | tr '\t' ' ' | tr '[:upper:]' '[:lower:]'
}
# usage: wait_member_forwarding <want "true available" / "false available">
# Two matching reads 20 s apart: right after ModifyDBCluster, RDS reports the
# new request while the cluster still reads `available`, then goes `modifying`
# (measured), and a ModifyDBCluster then is refused (InvalidDBClusterStateFault).
wait_member_forwarding() {
  local got="" i hits=0
  for i in $(seq 1 60); do
    got=$(member_forwarding) || return 1
    if [ "${got}" = "$1" ]; then
      hits=$((hits + 1))
      [ "${hits}" -ge 2 ] && return 0
    else
      hits=0
    fi
    sleep 20
  done
  echo "FAIL: #8448: GlobalMemberCluster [GlobalWriteForwardingRequested, Status] is '${got}', want '$1' after 20 min" >&2
  return 1
}
# usage: member_drift_row -> the GlobalMemberCluster's drift JSON section(s), as sec_drift_row
member_drift_row() {
  local out rc=0
  out=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json) || rc=$?
  case "${rc}" in
    0|1|2) ;;
    *) echo "FAIL: #8448: cdkd drift --json exited ${rc}" >&2; return 1 ;;
  esac
  printf '%s' "${out}" | jq -r --arg id GlobalMemberCluster '[.[] |
    ((.drifted[]? | select(.logicalId == $id) | "drifted:" + ([.changes[].path] | sort | join(" "))),
     (.clean[]? | select(.logicalId == $id) | "clean"),
     (.deleted[]? | select(.logicalId == $id) | "deleted"),
     (.notSupported[]? | select(.logicalId == $id) | "notSupported"),
     (.skipped[]? | select(.logicalId == $id) | "skipped"),
     (.notCompared[]? | select(.logicalId == $id) | "notCompared:" + .cause))] | join(",")' || return 1
}
echo "==> Phase 1a-8448: drift reports, and --revert restores, a declared global write forwarding turned off out of band (#8448)"
wait_member_forwarding "true available"
PRE_8448_ROW=$(member_drift_row)
if [ "${PRE_8448_ROW}" != "clean" ]; then
  echo "FAIL: #8448 premise: before the out-of-band change, drift reports GlobalMemberCluster as '${PRE_8448_ROW}', want 'clean'" >&2
  exit 1
fi
aws rds modify-db-cluster --db-cluster-identifier "${GLOBAL_MEMBER_ID}" --no-enable-global-write-forwarding \
  --apply-immediately --region "${REGION}" >/dev/null
wait_member_forwarding "false available"
OOB_8448_ROW=$(member_drift_row)
if [ "${OOB_8448_ROW}" != "drifted:EnableGlobalWriteForwarding" ]; then
  echo "FAIL: #8448: after turning global write forwarding off, drift reports GlobalMemberCluster as '${OOB_8448_ROW}', want 'drifted:EnableGlobalWriteForwarding' (the read does not compare GlobalWriteForwardingRequested)" >&2
  exit 1
fi
REVERT_8448_LOG="$(mktemp)"
REVERT_8448_DIR="$(mktemp -d)"
revert_identity_snapshot "${REVERT_8448_DIR}/revert-ids-1-before" "${STACK}" GlobalMemberCluster || exit 1
REVERT_8448_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --revert --yes >"${REVERT_8448_LOG}" 2>&1 || REVERT_8448_RC=$?
revert_identity_verify "${REVERT_8448_DIR}/revert-ids-1-before" "${REVERT_8448_DIR}/revert-ids-1-after" 1 "${REVERT_8448_LOG}" || exit 1
if [ "${REVERT_8448_RC}" -ne 0 ]; then
  sed $'s/\x1b\\[[0-9;]*m//g' "${REVERT_8448_LOG}" >&2
  echo "FAIL: #8448: drift --revert exited ${REVERT_8448_RC}, want 0" >&2
  exit 1
fi
wait_member_forwarding "true available"
POST_8448_ROW=$(member_drift_row)
if [ "${POST_8448_ROW}" != "clean" ]; then
  echo "FAIL: #8448: after the revert, drift reports GlobalMemberCluster as '${POST_8448_ROW}', want 'clean' (the revert must converge)" >&2
  exit 1
fi
echo "    OK: phase 1a-8448: drift reported the global write forwarding turned off, and --revert turned it back on (#8448)"

# --- Phase 1b: Tags on the DBProxyTargetGroup (issue #4087) -----------
TG_ARN=$(tg_field .physicalId)
TG_LOGICAL=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg t "${TG_TYPE}" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key] | first // ""')
case "${TG_ARN}" in
  arn:aws:rds:*:target-group:*) ;;
  *) echo "FAIL: could not resolve the DBProxyTargetGroup TargetGroupArn from state (got '${TG_ARN}')" >&2; exit 1 ;;
esac
[ -n "$(tg_tags "${TG_ARN}")" ] && { echo "FAIL: #4087 premise: the target group already carries user tags before phase 1b: $(tg_tags "${TG_ARN}")" >&2; exit 1; }

echo "==> Phase 1b: deploy Tags on the proxy target group (CDKD_TEST_TG_TAGS=v1)"
CDKD_TEST_TG_TAGS=v1 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
TG_LAYER=$(tg_field .provisionedBy)
if [ "${TG_LAYER}" != "sdk" ]; then
  echo "FAIL: #4087: Tags routed the target group via '${TG_LAYER}', expected sdk (Cloud Control cannot delete this type)" >&2
  exit 1
fi
TAGS=$(tg_tags "${TG_ARN}")
if [ "${TAGS}" != "cdkd-drop=me cdkd-team=db" ]; then
  echo "FAIL: #4087: target group tags are '${TAGS}', expected 'cdkd-drop=me cdkd-team=db'" >&2
  exit 1
fi
echo "    OK: Tags reached the target group on the SDK route (${TAGS})"

# go-to-k/cdkd#5639: phase 1b changes the EngineCluster's BacktrackWindow
# 3600 -> 7200 (keyed on CDKD_TEST_TG_TAGS); ModifyDBCluster must send it.
ENGINE_5639=$(engine_cluster_5639) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_5639}" != "7200 on standard" ]; then
  echo "FAIL: #5639: phase 1b: EngineCluster [BacktrackWindow, write forwarding, ClusterScalabilityType] is '${ENGINE_5639}', want '7200 on standard' (the changed BacktrackWindow was not sent, or the update returned before it applied)" >&2
  exit 1
fi
echo "    OK: phase 1b: EngineCluster BacktrackWindow changed to 7200 s in place (#5639)"

# go-to-k/cdkd#5639: phase 1b swapped the import role (s3Import) for the export
# role (s3Export). cdkd returns once the detach and the attach read back, so
# one read decides: a cdkd sending neither call keeps the import role.
ROLES_1B_JSON=$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" \
  --region "${REGION}" --query 'DBClusters[0]' --output json)
ROLES_1B=$(sec_roles "${ROLES_1B_JSON}")
if [ "${ROLES_1B}" != "${EXPORT_ROLE_NAME}:s3Export" ]; then
  echo "FAIL: #5639: phase 1b: SecurityCluster AssociatedRoles is '${ROLES_1B}', want '${EXPORT_ROLE_NAME}:s3Export' (the update must detach the dropped import role and attach the export role)" >&2
  exit 1
fi
echo "    OK: phase 1b: SecurityCluster detached the import role and attached the export role for s3Export (#5639)"

# --- Phase 1c: a cc-api record returns to the SDK provider (issue #4087) --
echo "==> Phase 1c: seed provisionedBy=cc-api, then redeploy with changed Tags (CDKD_TEST_TG_TAGS=v2)"
seed_tg_cc_api
DEPLOY_1C_LOG="$(mktemp)"
if ! CDKD_TEST_TG_TAGS=v2 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${DEPLOY_1C_LOG}" 2>&1; then
  cat "${DEPLOY_1C_LOG}" >&2
  rm -f "${DEPLOY_1C_LOG}"
  echo "FAIL: #4087: the redeploy over a cc-api target group record failed" >&2
  exit 1
fi
DEPLOY_1C_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_1C_LOG}")"
rm -f "${DEPLOY_1C_LOG}"
DEPLOY_1C_LOG=""
printf '%s\n' "${DEPLOY_1C_PLAIN}"
TG_LAYER=$(tg_field .provisionedBy)
TG_ARN_AFTER=$(tg_field .physicalId)
if [ "${TG_LAYER}" != "sdk" ]; then
  echo "FAIL: #4087: the cc-api record did not flip back (provisionedBy=${TG_LAYER}, expected sdk)" >&2
  exit 1
fi
if [ "${TG_ARN_AFTER}" != "${TG_ARN}" ]; then
  echo "FAIL: #4087: the flip changed the physicalId (${TG_ARN} -> ${TG_ARN_AFTER})" >&2
  exit 1
fi
# The witness that the flip was an in-place update: no replacement line for
# the target group, and the flip announced itself. The ARN check above is
# weaker than it looks -- the proxy's `default` group keeps its ARN even
# across a replacement on the same proxy -- so the `Replacing` grep is the
# real witness, trusted because the flip line at the same info level must
# match. The announcement's
# sentinel is the flipped record above: a flip with no line means the wording
# drifted, not the behavior.
if grep -qE "Replacing ${TG_LOGICAL} " <<<"${DEPLOY_1C_PLAIN}"; then
  echo "FAIL: #4087: the flip REPLACED ${TG_LOGICAL} instead of updating it in place" >&2
  exit 1
fi
if ! grep -qF "${TG_LOGICAL} (${TG_TYPE}): moving to the SDK provider" <<<"${DEPLOY_1C_PLAIN}"; then
  echo "FAIL: #4087: the record flipped to sdk, but no 'moving to the SDK provider' line names ${TG_LOGICAL} -- the wording drifted" >&2
  exit 1
fi
TAGS=$(tg_tags "${TG_ARN}")
if [ "${TAGS}" != "cdkd-team=platform" ]; then
  echo "FAIL: #4087: after the v2 update the target group tags are '${TAGS}', expected 'cdkd-team=platform' (one changed, one removed)" >&2
  exit 1
fi
echo "    OK: the cc-api record returned to the SDK provider in place (${TG_ARN}); tag diff applied (${TAGS})"

# --- go-to-k/cdkd#3945 premise: the proxy target group before its UPDATE ---
# Re-read: phases 1b/1c above rewrote the record (Tags, the cc-api flip).
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
# Phase 2 sets MaxConnectionsPercent=90 on the proxy, which reaches AWS only
# through the DBProxyTargetGroup provider's `update()` — the method that now
# reads both DBClusterIdentifiers sides as identifier lists before any call.
PROXY_NAME=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.physicalId] | first // ""')
if [ -z "${PROXY_NAME}" ] || [ "${PROXY_NAME}" = "null" ]; then
  echo "FAIL: could not resolve the DBProxy name from state" >&2
  exit 1
fi
# The target group must be SDK-routed, or phase 2 runs Cloud Control's update
# and passes without reaching the provider under test.
TG_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxyTargetGroup") | .value.provisionedBy // "sdk"] | first // ""')
if [ "${TG_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #3945 premise: the DBProxyTargetGroup is routed via '${TG_PROVISIONED_BY}', expected 'sdk'" >&2
  exit 1
fi
# The recorded side the update will read must be the well-formed list naming
# the L2 cluster, or phase 2 proves nothing about reading one.
RECORDED_TG_CLUSTERS=$(echo "${STATE}" | jq -c '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxyTargetGroup") | .value.properties.DBClusterIdentifiers] | first')
if [ "${RECORDED_TG_CLUSTERS}" != "[\"${AURORA_CLUSTER_ID}\"]" ]; then
  echo "FAIL: #3945 premise: the DBProxyTargetGroup records DBClusterIdentifiers ${RECORDED_TG_CLUSTERS}, expected [\"${AURORA_CLUSTER_ID}\"]" >&2
  exit 1
fi
PRE_MAX_CONN=$(aws rds describe-db-proxy-target-groups --db-proxy-name "${PROXY_NAME}" \
  --target-group-name default --region "${REGION}" \
  --query 'TargetGroups[0].ConnectionPoolConfig.MaxConnectionsPercent' --output text)
if [ "${PRE_MAX_CONN}" = "90" ]; then
  echo "FAIL: #3945 premise: MaxConnectionsPercent is already 90 before phase 2, so the UPDATE arm cannot show the change landed" >&2
  exit 1
fi
echo "    OK: #3945 premise: proxy ${PROXY_NAME} target group records [${AURORA_CLUSTER_ID}], MaxConnectionsPercent=${PRE_MAX_CONN}"

# --- #2762: DBProxy auth / network keys keep the SDK route -----------------
# Ahead of the #1160 premise, which checks the route too: a pre-fix binary
# fails HERE, naming these keys. PROXY_NAME was read above (#3945).
PROXY_LOGICAL=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .key] | first // ""')
PROXY_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.provisionedBy // "sdk"] | first // ""')
if [ "${PROXY_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #2762: ${PROXY_LOGICAL} (AWS::RDS::DBProxy) is routed via '${PROXY_PROVISIONED_BY}', expected 'sdk' (DefaultAuthScheme / EndpointNetworkType / TargetConnectionNetworkType must not route it to Cloud Control)" >&2
  exit 1
fi
for PAIR in DefaultAuthScheme=NONE EndpointNetworkType=IPV4 TargetConnectionNetworkType=IPV4; do
  KEY="${PAIR%%=*}"
  WANT="${PAIR#*=}"
  RECORDED_VALUE=$(echo "${STATE}" | jq -r --arg k "${KEY}" '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.properties | if has($k) then .[$k] | tostring else "absent" end] | first // ""')
  if [ "${RECORDED_VALUE}" != "${WANT}" ]; then
    echo "FAIL: #2762: ${PROXY_LOGICAL} records ${KEY}=${RECORDED_VALUE}, expected ${WANT}" >&2
    exit 1
  fi
  LIVE_VALUE=$(aws rds describe-db-proxies --db-proxy-name "${PROXY_NAME}" --region "${REGION}" \
    --query "DBProxies[0].${KEY}" --output text)
  if [ "${LIVE_VALUE}" != "${WANT}" ]; then
    echo "FAIL: #2762: live ${KEY} of ${PROXY_NAME} is '${LIVE_VALUE}', expected ${WANT}" >&2
    exit 1
  fi
done
echo "    OK: #2762: ${PROXY_LOGICAL} (sdk) records and holds DefaultAuthScheme=NONE, EndpointNetworkType=IPV4, TargetConnectionNetworkType=IPV4"

# --- #1160 DBProxy removal premise: DebugLogging is set, live and recorded --
# The proxy must be SDK-routed (Cloud Control's update would never print the
# provider's warning), its record must carry DebugLogging=true (or phase 2
# removes nothing), and AWS must hold true (or "kept" is indistinguishable
# from the default false).
PROXY_LOGICAL=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .key] | first // ""')
PROXY_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.provisionedBy // "sdk"] | first // ""')
if [ "${PROXY_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #1160 DBProxy premise: ${PROXY_LOGICAL} is routed via '${PROXY_PROVISIONED_BY}', expected 'sdk'" >&2
  exit 1
fi
RECORDED_DEBUG=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxy") | .value.properties | if has("DebugLogging") then .DebugLogging | tostring else "absent" end] | first // ""')
if [ "${RECORDED_DEBUG}" != "true" ]; then
  echo "FAIL: #1160 DBProxy premise: ${PROXY_LOGICAL} records DebugLogging=${RECORDED_DEBUG}, expected true" >&2
  exit 1
fi
PRE_DEBUG=$(aws rds describe-db-proxies --db-proxy-name "${PROXY_NAME}" --region "${REGION}" \
  --query 'DBProxies[0].DebugLogging' --output text)
if [ "${PRE_DEBUG}" != "True" ]; then
  echo "FAIL: #1160 DBProxy premise: live DebugLogging is '${PRE_DEBUG}' before phase 2, expected True" >&2
  exit 1
fi
echo "    OK: #1160 DBProxy premise: ${PROXY_LOGICAL} (sdk) records and holds DebugLogging=true"

# --- #2762: DBProxyEndpoint EndpointNetworkType stays on the SDK route -------
# The stack declares exactly one DBProxyEndpoint; read its record once.
EP_ENTRY=$(echo "${STATE}" | jq -c '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxyEndpoint")] | first // {}')
EP_LOGICAL=$(echo "${EP_ENTRY}" | jq -r '.key // ""')
EP_NAME=$(echo "${EP_ENTRY}" | jq -r '.value.physicalId // ""')
if [ -z "${EP_LOGICAL}" ] || [ -z "${EP_NAME}" ]; then
  echo "FAIL: #2762: could not resolve the DBProxyEndpoint from state" >&2
  exit 1
fi
EP_PROVISIONED_BY=$(echo "${EP_ENTRY}" | jq -r '.value.provisionedBy // "sdk"')
if [ "${EP_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: #2762: ${EP_LOGICAL} (AWS::RDS::DBProxyEndpoint) is routed via '${EP_PROVISIONED_BY}', expected 'sdk' (EndpointNetworkType must not route it to Cloud Control)" >&2
  exit 1
fi
RECORDED_EP_NETWORK=$(echo "${EP_ENTRY}" | jq -r '.value.properties | if has("EndpointNetworkType") then .EndpointNetworkType | tostring else "absent" end')
if [ "${RECORDED_EP_NETWORK}" != "IPV4" ]; then
  echo "FAIL: #2762: ${EP_LOGICAL} records EndpointNetworkType=${RECORDED_EP_NETWORK}, expected IPV4" >&2
  exit 1
fi
LIVE_EP_NETWORK=$(aws rds describe-db-proxy-endpoints --db-proxy-endpoint-name "${EP_NAME}" --region "${REGION}" \
  --query 'DBProxyEndpoints[0].EndpointNetworkType' --output text)
if [ "${LIVE_EP_NETWORK}" != "IPV4" ]; then
  echo "FAIL: #2762: live EndpointNetworkType of ${EP_NAME} is '${LIVE_EP_NETWORK}', expected IPV4" >&2
  exit 1
fi
echo "    OK: #2762: ${EP_LOGICAL} (sdk) records and holds EndpointNetworkType=IPV4"

# --- Phase 2: UPDATE pass (#5004 removal keeps) --------------------
echo "==> Phase 2: redeploy with CDKD_TEST_UPDATE=true (SecondsUntilAutoPause 600 -> 1800; DROP DeletionProtection + EnableIAMDatabaseAuthentication + MonitoringInterval + MonitoringRoleArn, all KEPT; DROP Port, reset to 5432; DROP the managed password for a MasterUserPassword; change PreferredMaintenanceWindow, DROP the parameter group / backup window / CopyTagsToSnapshot / StorageType, all KEPT (#2762); drop proxy DebugLogging; set proxy MaxConnectionsPercent=90)"
DEPLOY_2_LOG="$(mktemp)"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${DEPLOY_2_LOG}" 2>&1; then
  cat "${DEPLOY_2_LOG}" >&2
  rm -f "${DEPLOY_2_LOG}"
  echo "FAIL: the phase-2 UPDATE deploy failed" >&2
  exit 1
fi
DEPLOY_2_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_2_LOG}")"
rm -f "${DEPLOY_2_LOG}"
DEPLOY_2_LOG=""
printf '%s\n' "${DEPLOY_2_PLAIN}"

# go-to-k/cdkd#5639: phase 2 DROPS the EngineCluster's BacktrackWindow (sent
# nothing, so the live 7200 is kept) and EnableLocalWriteForwarding: true
# (sent false, as CloudFormation's handler does, so forwarding is off). The
# disable is the witness that this deploy's ModifyDBCluster reached the
# cluster, so the kept window is not vacuous. The record must hold neither.
ENGINE_5639=$(engine_cluster_5639) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_5639}" != "7200 off standard" ]; then
  echo "FAIL: #5639: phase 2: EngineCluster [BacktrackWindow, write forwarding, ClusterScalabilityType] is '${ENGINE_5639}', want '7200 off standard' (a removed BacktrackWindow keeps the live window; a removed EnableLocalWriteForwarding: true turns forwarding off)" >&2
  exit 1
fi
ENGINE_5639_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) \
  || { echo "FAIL: #5639: could not read the state file" >&2; exit 1; }
ENGINE_5639_RECORD=$(echo "${ENGINE_5639_STATE}" | jq -r '.resources.EngineCluster | "\(.provisionedBy // "sdk") \(if .properties | has("BacktrackWindow") then (.properties.BacktrackWindow | tostring) else "absent" end) \(if .properties | has("EnableLocalWriteForwarding") then (.properties.EnableLocalWriteForwarding | tostring) else "absent" end)"')
if [ "${ENGINE_5639_RECORD}" != "sdk absent absent" ]; then
  echo "FAIL: #5639: phase 2: EngineCluster record [provisionedBy, BacktrackWindow, EnableLocalWriteForwarding] is '${ENGINE_5639_RECORD}', want 'sdk absent absent'" >&2
  exit 1
fi
echo "    OK: phase 2: dropping BacktrackWindow kept 7200 s, dropping EnableLocalWriteForwarding turned forwarding off (#5639)"

# go-to-k/cdkd#5639 (DBCluster DBInstanceParameterGroupName): phase 2 upgrades
# the UpgradeCluster 16.13 -> 17.9 and swaps its instance parameter group for
# the 17 one, which ModifyDBCluster carries beside EngineVersion and
# AllowMajorVersionUpgrade, as CloudFormation's handler sends it. cdkd does not
# wait for an engine upgrade, so wait here (up to 60 minutes) for the cluster
# and its writer to settle on 17.9, then assert the writer took the 17 group:
# RDS applies the parameter group to every instance only when the call
# carried it, so a cdkd that never sent it leaves the writer on
# default.aurora-postgresql17.
UPGRADE_2=""
for _ in $(seq 1 120); do
  UPGRADE_2=$(upgrade_state) || { echo "FAIL: #5639: describing the UpgradeCluster or its writer failed" >&2; exit 1; }
  case "${UPGRADE_2}" in "available 17.9 available "*" in-sync") break ;; esac
  # A failed upgrade rolls back to `available` on 16.13 and says so only in
  # the cluster's events: stop at once rather than wait out the hour.
  # Only a fail-fast aid: a failed read (a throttle) waits on, warned.
  if ! UPGRADE_EVENTS=$(aws rds describe-events --source-type db-cluster --source-identifier "${UPGRADE_CLUSTER_ID}" \
    --duration 120 --region "${REGION}" --query 'Events[].Message' --output text 2>&1); then
    echo "    WARN: #5639: describe-events on the UpgradeCluster failed; waiting on: ${UPGRADE_EVENTS}" >&2
    UPGRADE_EVENTS=""
  fi
  # Both wordings: the probe's rollback said "pg_upgrade can not be completed".
  if grep -qiE 'cannot be upgraded|can not be completed' <<<"${UPGRADE_EVENTS}"; then
    echo "FAIL: #5639: phase 2: RDS rolled the UpgradeCluster's major upgrade back (${UPGRADE_2}): $(tr '\t' '\n' <<<"${UPGRADE_EVENTS}" | grep -iE 'cannot be upgraded|can not be completed')" >&2
    exit 1
  fi
  sleep 30
done
if [ "${UPGRADE_2}" != "available 17.9 available ${UPGRADE_PARAMS17} in-sync" ]; then
  echo "FAIL: #5639: phase 2: UpgradeCluster [status, version, writer status, writer parameter group, apply status] is '${UPGRADE_2}', want 'available 17.9 available ${UPGRADE_PARAMS17} in-sync' (ModifyDBCluster did not carry DBInstanceParameterGroupName beside the engine upgrade)" >&2
  exit 1
fi
UPGRADE_STATE_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) \
  || { echo "FAIL: #5639: could not read the state file" >&2; exit 1; }
UPGRADE_RECORD_2=$(echo "${UPGRADE_STATE_2}" | jq -r '.resources.UpgradeCluster | "\(.provisionedBy // "sdk") \(.properties.EngineVersion // "absent") \(.properties.DBInstanceParameterGroupName // "absent")"')
if [ "${UPGRADE_RECORD_2}" != "sdk 17.9 ${UPGRADE_PARAMS17}" ]; then
  echo "FAIL: #5639: phase 2: UpgradeCluster record [provisionedBy, EngineVersion, DBInstanceParameterGroupName] is '${UPGRADE_RECORD_2}', want 'sdk 17.9 ${UPGRADE_PARAMS17}'" >&2
  exit 1
fi
echo "    OK: phase 2: UpgradeCluster upgraded to 17.9 and its writer took ${UPGRADE_PARAMS17} (#5639)"

# go-to-k/cdkd#5639: phase 2 also DROPS the EngineCluster's AvailabilityZones.
# ModifyDBCluster has no member for it and CloudFormation's update sends none,
# so the drop completes in place: the same cluster, the same live zones, and a
# record without the list. The forwarding disable above proves this deploy
# reached the cluster, so the kept zones are not vacuous.
ENGINE_AZ_RECORD_2=$(echo "${ENGINE_5639_STATE}" | jq -r '.resources.EngineCluster | "\(.physicalId // "") \(.provisionedBy // "sdk") \(.properties.EngineMode // "absent") \(if .properties | has("AvailabilityZones") then "declared" else "absent" end)"')
if [ "${ENGINE_AZ_RECORD_2}" != "${ENGINE_AZ_CLUSTER_ID} sdk provisioned absent" ]; then
  echo "FAIL: #5639: phase 2: EngineCluster record [physicalId, provisionedBy, EngineMode, AvailabilityZones] is '${ENGINE_AZ_RECORD_2}', want '${ENGINE_AZ_CLUSTER_ID} sdk provisioned absent' (dropping AvailabilityZones must update in place, not replace)" >&2
  exit 1
fi
ENGINE_AZ_LIVE_2=$(engine_cluster_azs) || { echo "FAIL: #5639: DescribeDBClusters on the EngineCluster failed" >&2; exit 1; }
if [ "${ENGINE_AZ_LIVE_2}" != "${ENGINE_AZ_LIVE}" ]; then
  echo "FAIL: #5639: phase 2: EngineCluster [EngineMode, live zones] is '${ENGINE_AZ_LIVE_2}', want '${ENGINE_AZ_LIVE}' (a dropped AvailabilityZones keeps the live zones)" >&2
  exit 1
fi
echo "    OK: phase 2: dropping AvailabilityZones kept ${ENGINE_AZ_CLUSTER_ID} and its zones in place (#5639)"

# go-to-k/cdkd#5639: phase 2 DROPS the GlobalMemberCluster's
# GlobalClusterIdentifier, which detaches it in place, as CloudFormation's
# update handler does: the same cluster, on the SDK route, a record without the
# key, an empty member list, and the cluster `available` (standalone).
GLOBAL_MEMBER_RECORD_2=$(echo "${ENGINE_5639_STATE}" | jq -r '.resources.GlobalMemberCluster | "\(.physicalId // "") \(.provisionedBy // "sdk") \(if .properties | has("GlobalClusterIdentifier") then "declared" else "absent" end)"')
if [ "${GLOBAL_MEMBER_RECORD_2}" != "${GLOBAL_MEMBER_ID} sdk absent" ]; then
  echo "FAIL: #5639: phase 2: GlobalMemberCluster record [physicalId, provisionedBy, GlobalClusterIdentifier] is '${GLOBAL_MEMBER_RECORD_2}', want '${GLOBAL_MEMBER_ID} sdk absent' (dropping GlobalClusterIdentifier must detach in place, not replace)" >&2
  exit 1
fi
GLOBAL_MEMBERS_2=$(global_cluster_members) || { echo "FAIL: #5639: DescribeGlobalClusters on ${GLOBAL_CLUSTER_NAME} failed" >&2; exit 1; }
if [ -n "${GLOBAL_MEMBERS_2}" ]; then
  echo "FAIL: #5639: phase 2: global cluster ${GLOBAL_CLUSTER_NAME} still lists '${GLOBAL_MEMBERS_2}' (a dropped GlobalClusterIdentifier must detach the cluster)" >&2
  exit 1
fi
GLOBAL_MEMBER_STATUS_2=$(aws rds describe-db-clusters --db-cluster-identifier "${GLOBAL_MEMBER_ID}" \
  --region "${REGION}" --query 'DBClusters[0].Status' --output text) \
  || { echo "FAIL: #5639: DescribeDBClusters on the GlobalMemberCluster failed" >&2; exit 1; }
case "${GLOBAL_MEMBER_STATUS_2}" in
  available | modifying) ;;
  *)
    echo "FAIL: #5639: phase 2: GlobalMemberCluster is '${GLOBAL_MEMBER_STATUS_2}' after the detach, want it standing (available, or modifying from the update's ModifyDBCluster)" >&2
    exit 1
    ;;
esac
echo "    OK: phase 2: dropping GlobalClusterIdentifier detached ${GLOBAL_MEMBER_ID} from ${GLOBAL_CLUSTER_NAME} in place (#5639)"

# --- #1160 DBProxy removal: kept on AWS, and warned about -------------
if ! grep -qF "${PROXY_LOGICAL} (AWS::RDS::DBProxy): property DebugLogging was removed from the template and keeps its current AWS value, as CloudFormation leaves it; ModifyDBProxy keeps a setting it is not sent" <<<"${DEPLOY_2_PLAIN}"; then
  echo "FAIL: #1160: phase 2 dropped DebugLogging from ${PROXY_LOGICAL}, but the deploy printed no warning naming it as left in place" >&2
  exit 1
fi
POST_DEBUG=$(aws rds describe-db-proxies --db-proxy-name "${PROXY_NAME}" --region "${REGION}" \
  --query 'DBProxies[0].DebugLogging' --output text)
if [ "${POST_DEBUG}" != "True" ]; then
  echo "FAIL: #1160: after phase 2 dropped DebugLogging, live DebugLogging is '${POST_DEBUG}', expected True (cdkd sends no reset, as CloudFormation leaves it)" >&2
  exit 1
fi
echo "    OK: #1160: dropping DebugLogging kept the live value (True) and the deploy warned about it"

# #5004: the removed fields must be KEPT (CloudFormation keeps them on
# removal), NOT reset to false. Premise (phase 1) asserted both true above.
# Wait for the cluster to be 'available' (guards the steps below against an
# InvalidDBClusterState race), then assert both are still true. A deploy that
# wrongly sent a reset would flip them to false within this window.
echo "==> Waiting for the SecurityCluster to settle, then asserting DeletionProtection + IAM auth were KEPT (#5004)"
SETTLED=""
for _ in $(seq 1 60); do
  AFTER=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0]' --output json)
  AFTER_STATUS=$(echo "${AFTER}" | jq -r '.Status // "null"')
  if [ "${AFTER_STATUS}" = "available" ]; then
    SETTLED="yes"
    break
  fi
  sleep 10
done
# Companion change: phase 2 also dropped BackupRetentionPeriod (7 in phase 1),
# which CloudFormation RESETS to 1. A live 1 proves ModifyDBCluster FIRED in this
# deploy -- asserted BEFORE the KEEP checks, so a skipped modify cannot leave the
# kept fields passing vacuously -- and pins #5004's RESET row on real AWS.
AFTER_RETENTION=$(echo "${AFTER}" | jq -r '.BackupRetentionPeriod // "null"')
if [ -z "${SETTLED}" ] || [ "${AFTER_RETENTION}" != "1" ]; then
  echo "FAIL: after phase 2 dropped BackupRetentionPeriod, the live value is '${AFTER_RETENTION}' (status='${AFTER_STATUS}'), expected 1 -- ModifyDBCluster did not fire or did not reset, so the KEEP assertions below would prove nothing (#5004)" >&2
  exit 1
fi
echo "    OK: phase 2 ModifyDBCluster fired (BackupRetentionPeriod 7 -> 1, CloudFormation's reset) -- the KEEP assertions are non-vacuous"
AFTER_PROTECTION=$(echo "${AFTER}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end')
AFTER_IAM=$(echo "${AFTER}" | jq -r 'if has("IAMDatabaseAuthenticationEnabled") then .IAMDatabaseAuthenticationEnabled | tostring else "null" end')
if [ -z "${SETTLED}" ] || [ "${AFTER_PROTECTION}" != "true" ] || [ "${AFTER_IAM}" != "true" ]; then
  echo "FAIL: after removal, SecurityCluster did not keep DeletionProtection=true + IAMDatabaseAuthenticationEnabled=true (status='${AFTER_STATUS}', protection='${AFTER_PROTECTION}', iamAuth='${AFTER_IAM}') — #5004: CloudFormation keeps both on removal" >&2
  exit 1
fi
echo "    OK: after removal, AWS kept DeletionProtection=true + IAMDatabaseAuthenticationEnabled=true (#5004, matches CloudFormation)"

# Issue #5466: phase 2 changes SecondsUntilAutoPause 600 -> 1800. Polled, as
# a scaling change can land after the `available` read above.
AFTER_AUTO_PAUSE=""
for i in $(seq 1 12); do
  AFTER_AUTO_PAUSE=$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0].ServerlessV2ScalingConfiguration.SecondsUntilAutoPause' --output text)
  [ "${AFTER_AUTO_PAUSE}" = "1800" ] && break
  if [ "${i}" -lt 12 ]; then
    sleep 10
  fi
done
if [ "${AFTER_AUTO_PAUSE}" != "1800" ]; then
  echo "FAIL: #5466: after phase 2, the SecurityCluster SecondsUntilAutoPause is '${AFTER_AUTO_PAUSE}', expected 1800 (ModifyDBCluster did not send it)" >&2
  exit 1
fi
echo "    OK: after phase 2, SecondsUntilAutoPause == 1800 (#5466)"

# #1160: phase 2 removed the SecurityCluster's VpcSecurityGroupIds. It must
# move to the VPC default group, as CloudFormation does; a pre-fix cdkd sends
# nothing and the cluster stays on AuroraSecurityGroup, which fails HERE.
# Polled, because the swap can sit in `adding` / `removing` after `available`.
AFTER_SGS=""
for i in $(seq 1 30); do
  AFTER_SGS=$(cluster_sgs "${DB_CLUSTER_ID}")
  [ "${AFTER_SGS}" = "${DEFAULT_SG_ID}:active" ] && break
  if [ "${i}" -lt 30 ]; then
    sleep 10
  fi
done
if [ "${AFTER_SGS}" != "${DEFAULT_SG_ID}:active" ]; then
  echo "FAIL: #1160: after VpcSecurityGroupIds was removed, the SecurityCluster's groups are '${AFTER_SGS}', want '${DEFAULT_SG_ID}:active' (the VPC default group, as CloudFormation does; still '${CUSTOM_SG_ID}' means the removal sent nothing)" >&2
  exit 1
fi
echo "    OK: after VpcSecurityGroupIds removal, the SecurityCluster moved to the VPC default ${DEFAULT_SG_ID} (#1160, matches CloudFormation)"

# #1160 (comment 6401151077, CloudFormation A/B): phase 2 dropped Port,
# MonitoringInterval + MonitoringRoleArn, and ManageMasterUserPassword +
# MasterUserSecret (adding a MasterUserPassword). CloudFormation resets Port to
# the engine default, keeps both monitoring values, and turns the managed
# password off. A pre-fix cdkd keeps Port 5433 and sends MonitoringInterval 0,
# which fail the checks below. It also never sends ManageMasterUserPassword
# false while sending the new MasterUserPassword, which RDS is expected to
# refuse: that half goes red at the phase-2 deploy itself, above.
# Polled: turning the managed password off and the port change settle
# asynchronously, and the `available` read above can predate them.
AFTER=""
for i in $(seq 1 30); do
  AFTER=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0]' --output json)
  if [ "$(echo "${AFTER}" | jq -r '.Status // "null"')" = "available" ] \
    && [ "$(echo "${AFTER}" | jq -r '.Port // "null"')" = "5432" ] \
    && [ "$(echo "${AFTER}" | jq -r '.MasterUserSecret.SecretArn // "null"')" = "null" ]; then
    break
  fi
  if [ "${i}" -lt 30 ]; then
    sleep 10
  fi
done
AFTER_PORT=$(echo "${AFTER}" | jq -r '.Port // "null"')
if [ "${AFTER_PORT}" != "5432" ]; then
  echo "FAIL: #1160: after Port was removed, the SecurityCluster's Port is '${AFTER_PORT}', want 5432 (CloudFormation resets it to the engine default; 5433 means the removal sent nothing)" >&2
  exit 1
fi
echo "    OK: after Port removal, the SecurityCluster is on 5432 (#1160, matches CloudFormation)"
AFTER_INTERVAL=$(echo "${AFTER}" | jq -r '.MonitoringInterval // "null"')
AFTER_ROLE=$(echo "${AFTER}" | jq -r '.MonitoringRoleArn // "null"')
if [ "${AFTER_INTERVAL}" != "${EXPECTED_MONITORING_INTERVAL}" ] || [ "${AFTER_ROLE}" != "${ACTUAL_ROLE}" ]; then
  echo "FAIL: #1160: after MonitoringInterval + MonitoringRoleArn were removed, the SecurityCluster has interval '${AFTER_INTERVAL}' and role '${AFTER_ROLE}', want '${EXPECTED_MONITORING_INTERVAL}' and '${ACTUAL_ROLE}' (CloudFormation keeps both; interval 0 means cdkd sent a reset)" >&2
  exit 1
fi
echo "    OK: after MonitoringInterval + MonitoringRoleArn removal, AWS kept ${AFTER_INTERVAL} and the role (#1160, matches CloudFormation)"
AFTER_SECRET=$(echo "${AFTER}" | jq -r '.MasterUserSecret.SecretArn // "null"')
if [ "${AFTER_SECRET}" != "null" ]; then
  echo "FAIL: #1160: after ManageMasterUserPassword was removed with a MasterUserPassword added, the SecurityCluster still has the managed secret '${AFTER_SECRET}' (CloudFormation sends ManageMasterUserPassword false, which turns it off)" >&2
  exit 1
fi
echo "    OK: after ManageMasterUserPassword removal, the managed master password is off (#1160, matches CloudFormation)"

# go-to-k/cdkd#2762: phase 2 changed PreferredMaintenanceWindow to
# mon:06:00-mon:06:30 and dropped the parameter group, the backup window,
# CopyTagsToSnapshot and StorageType. The new window proves ModifyDBCluster
# sent the change; CloudFormation's handler sends nothing for the four removed
# ones, so each must still hold its phase-1 value. Polled for the window.
AFTER_2762=""
for i in $(seq 1 12); do
  # A transient AWS error is one more poll, not the end of the run; its
  # stderr shows, and the last read is still what the check below asserts.
  if ! AFTER_2762_JSON=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0]' --output json); then
    sleep 10
    continue
  fi
  AFTER_2762=$(echo "${AFTER_2762_JSON}" | jq -r '[.DBClusterParameterGroup, .PreferredBackupWindow, .PreferredMaintenanceWindow, (.CopyTagsToSnapshot | tostring), (.StorageType // "absent")] | join(" ")')
  [ "$(echo "${AFTER_2762_JSON}" | jq -r '.PreferredMaintenanceWindow // "null"')" = "mon:06:00-mon:06:30" ] && break
  if [ "${i}" -lt 12 ]; then
    sleep 10
  fi
done
WANT_AFTER_2762="${PARAMS_NAME} 03:00-03:30 mon:06:00-mon:06:30 true aurora-iopt1"
if [ "${AFTER_2762}" != "${WANT_AFTER_2762}" ]; then
  echo "FAIL: #2762: after phase 2, the SecurityCluster [parameter group, backup window, maintenance window, CopyTagsToSnapshot, StorageType] is '${AFTER_2762}', want '${WANT_AFTER_2762}' (the changed window must be live; the four removed members must be KEPT, as CloudFormation keeps them)" >&2
  exit 1
fi
echo "    OK: after phase 2, the maintenance window changed and the removed parameter group, backup window, CopyTagsToSnapshot and StorageType were kept (#2762)"

# go-to-k/cdkd#5639: phase 2 swapped `postgresql` for `iam-db-auth-error`.
# cdkd returns once the change applied, so a single read decides: a cdkd that
# sends no CloudwatchLogsExportConfiguration leaves `postgresql`.
AFTER_LOGS_JSON=$(aws rds describe-db-clusters \
  --db-cluster-identifier "${DB_CLUSTER_ID}" \
  --region "${REGION}" \
  --query 'DBClusters[0]' --output json)
AFTER_LOGS=$(sec_log_exports "${AFTER_LOGS_JSON}")
if [ "${AFTER_LOGS}" != "iam-db-auth-error pending=null" ]; then
  echo "FAIL: #5639: phase 2: SecurityCluster EnabledCloudwatchLogsExports is '${AFTER_LOGS}', want 'iam-db-auth-error pending=null' (ModifyDBCluster must enable the added log type and disable the dropped one)" >&2
  exit 1
fi
echo "    OK: phase 2: SecurityCluster exports iam-db-auth-error only; postgresql was disabled (#5639)"

# go-to-k/cdkd#5639: phase 2 dropped AssociatedRoles; phase 1b asserted the
# export role live. cdkd returns once the detach reads back, so the same read
# decides: a cdkd sending nothing on a removal keeps the export role.
AFTER_ROLES=$(sec_roles "${AFTER_LOGS_JSON}")
if [ "${AFTER_ROLES}" != "" ]; then
  echo "FAIL: #5639: phase 2: SecurityCluster AssociatedRoles is '${AFTER_ROLES}', want none (a removed AssociatedRoles must detach the recorded export role)" >&2
  exit 1
fi
echo "    OK: phase 2: the removed AssociatedRoles detached the export role (#5639)"

# go-to-k/cdkd#5639: phase 2 flipped AutoMinorVersionUpgrade, raised the
# Performance Insights retention to 465 days with DatabaseInsightsMode
# `advanced`, and dropped EnableHttpEndpoint. cdkd returns once the Data API
# reports off, so the same read decides. EngineLifecycleSupport is unchanged.
AFTER_SCALARS=$(sec_scalars "${AFTER_LOGS_JSON}")
if [ "${AFTER_SCALARS}" != "true true 465 IPV4 false advanced open-source-rds-extended-support-disabled" ]; then
  echo "FAIL: #5639: phase 2: SecurityCluster [AutoMinorVersionUpgrade, PerformanceInsightsEnabled, PerformanceInsightsRetentionPeriod, NetworkType, HttpEndpointEnabled, DatabaseInsightsMode, EngineLifecycleSupport] is '${AFTER_SCALARS}', want 'true true 465 IPV4 false advanced open-source-rds-extended-support-disabled' (ModifyDBCluster must send the changed flag, retention and Database Insights mode; the removed EnableHttpEndpoint must turn the Data API off)" >&2
  exit 1
fi
echo "    OK: phase 2: AutoMinorVersionUpgrade true, retention 465 days, Database Insights advanced, Data API off after its removal (#5639)"

# Phase 2 sets no CDKD_TEST_TG_TAGS, so the template dropped Tags (#4087).
TAGS=$(tg_tags "${TG_ARN}")
if [ -n "${TAGS}" ]; then
  echo "FAIL: #4087: the template dropped Tags but the target group still carries '${TAGS}'" >&2
  exit 1
fi
echo "    OK: dropping Tags from the template removed them from the target group (#4087)"

# --- go-to-k/cdkd#3945: the DBProxyTargetGroup UPDATE -----------------
# The pool change landed (so `update()` ran past its list reads rather than
# refusing a well-formed list), and the cluster target is still the one
# registered: no Deregister of the real target, no stray registration.
POST_MAX_CONN=$(aws rds describe-db-proxy-target-groups --db-proxy-name "${PROXY_NAME}" \
  --target-group-name default --region "${REGION}" \
  --query 'TargetGroups[0].ConnectionPoolConfig.MaxConnectionsPercent' --output text)
if [ "${POST_MAX_CONN}" != "90" ]; then
  echo "FAIL: #3945: after phase 2, MaxConnectionsPercent is '${POST_MAX_CONN}', expected 90 -- the DBProxyTargetGroup update did not apply" >&2
  exit 1
fi
# jq over the whole list, not `--query`: the CLI applies a query per PAGE.
POST_TARGETS_JSON=$(aws rds describe-db-proxy-targets --db-proxy-name "${PROXY_NAME}" \
  --target-group-name default --region "${REGION}" --output json)
POST_CLUSTERS=$(echo "${POST_TARGETS_JSON}" | jq -c '[.Targets[] | select(.Type == "TRACKED_CLUSTER") | .RdsResourceId] | sort')
if [ "${POST_CLUSTERS}" != "[\"${AURORA_CLUSTER_ID}\"]" ]; then
  echo "FAIL: #3945: after phase 2 the proxy's cluster targets are ${POST_CLUSTERS}, expected [\"${AURORA_CLUSTER_ID}\"]" >&2
  exit 1
fi
# An instance target that is not a member of the tracked cluster is a stray
# registration (the pre-fix walk registered one-letter identifiers).
STRAY_INSTANCES=$(echo "${POST_TARGETS_JSON}" | jq -c --arg c "${AURORA_CLUSTER_ID}" '[.Targets[] | select(.Type == "RDS_INSTANCE" and .TrackedClusterId != $c) | .RdsResourceId]')
if [ "${STRAY_INSTANCES}" != "[]" ]; then
  echo "FAIL: #3945: after phase 2 the proxy holds instance targets outside ${AURORA_CLUSTER_ID}: ${STRAY_INSTANCES}" >&2
  exit 1
fi
POST_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
POST_TG_CLUSTERS=$(echo "${POST_STATE}" | jq -c '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBProxyTargetGroup") | .value.properties.DBClusterIdentifiers] | first')
if [ "${POST_TG_CLUSTERS}" != "[\"${AURORA_CLUSTER_ID}\"]" ]; then
  echo "FAIL: #3945: after phase 2 the DBProxyTargetGroup records DBClusterIdentifiers ${POST_TG_CLUSTERS}, expected [\"${AURORA_CLUSTER_ID}\"]" >&2
  exit 1
fi
echo "    OK: #3945: target group update applied MaxConnectionsPercent=90; ${AURORA_CLUSTER_ID} is still the only cluster target"

# go-to-k/cdkd#7697: the same template minus SecondsUntilAutoPause. RDS keeps
# an omitted delay on ModifyDBCluster, so a pre-fix cdkd leaves 1800 live;
# CloudFormation's removal resets it to the 300-second default. It runs after
# phase 2's settle-polled checks, so no other ModifyDBCluster is pending; the
# later phases deploy without CDKD_TEST_AUTOPAUSE_DROP and put 1800 back, which
# no later assertion reads.
echo "==> Phase 2-autopause: drop SecondsUntilAutoPause (expect the 300-second default, #7697)"
AUTOPAUSE_SYNTH_DIR="$(mktemp -d)"
CDKD_TEST_UPDATE=true CDKD_TEST_AUTOPAUSE_DROP=true node "${LOCAL_DIST}" synth --region "${REGION}" --output "${AUTOPAUSE_SYNTH_DIR}" >/dev/null
DROPPED_SCALING=$(jq -cS '[.Resources | to_entries[] | select(.value.Type == "AWS::RDS::DBCluster" and (.key | test("SecurityCluster"))) | .value.Properties.ServerlessV2ScalingConfiguration] | first' \
  "${AUTOPAUSE_SYNTH_DIR}/${STACK}.template.json")
rm -rf "${AUTOPAUSE_SYNTH_DIR}"
if [ "${DROPPED_SCALING}" != '{"MaxCapacity":1,"MinCapacity":0}' ]; then
  echo "FAIL: #7697 premise: the synthesized SecurityCluster scaling block is ${DROPPED_SCALING}, expected MinCapacity 0 / MaxCapacity 1 with no SecondsUntilAutoPause" >&2
  exit 1
fi
DEPLOY_AP_LOG="$(mktemp)"
if ! CDKD_TEST_UPDATE=true CDKD_TEST_AUTOPAUSE_DROP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${DEPLOY_AP_LOG}" 2>&1; then
  cat "${DEPLOY_AP_LOG}" >&2
  rm -f "${DEPLOY_AP_LOG}"
  echo "FAIL: #7697: the SecondsUntilAutoPause removal deploy failed" >&2
  exit 1
fi
rm -f "${DEPLOY_AP_LOG}"
DROPPED_AUTO_PAUSE=""
for i in $(seq 1 12); do
  DROPPED_AUTO_PAUSE=$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0].ServerlessV2ScalingConfiguration.SecondsUntilAutoPause' --output text)
  [ "${DROPPED_AUTO_PAUSE}" = "300" ] && break
  if [ "${i}" -lt 12 ]; then
    sleep 10
  fi
done
if [ "${DROPPED_AUTO_PAUSE}" != "300" ]; then
  echo "FAIL: #7697: after dropping SecondsUntilAutoPause, the SecurityCluster reads '${DROPPED_AUTO_PAUSE}', expected the 300-second default (RDS kept the omitted delay)" >&2
  exit 1
fi
echo "    OK: SecondsUntilAutoPause dropped -> 300 (#7697)"

# --- Phase 2d: the pool block leaves the template (go-to-k/cdkd#7538) -------
# CloudFormation keeps the live pool settings on this removal (real A/B; no
# ModifyDBProxyTargetGroup was sent). cdkd used to send `{}`; it now sends
# nothing and names the kept block.
echo "==> Phase 2d: drop the target group's ConnectionPoolConfigurationInfo (kept, as CloudFormation keeps it)"
POOL_SYNTH_DIR="$(mktemp -d)"
CDKD_TEST_UPDATE=true CDKD_TEST_POOL_REMOVAL=true node "${LOCAL_DIST}" synth --region "${REGION}" --output "${POOL_SYNTH_DIR}" >/dev/null
POOL_DECLARED=$(jq '[.Resources[] | select(.Type == "AWS::RDS::DBProxyTargetGroup") | .Properties | has("ConnectionPoolConfigurationInfo")] | any' \
  "${POOL_SYNTH_DIR}/${STACK}.template.json")
rm -rf "${POOL_SYNTH_DIR}"
if [ "${POOL_DECLARED}" != "false" ]; then
  echo "FAIL: #7538 premise: the phase-2d template still declares ConnectionPoolConfigurationInfo" >&2
  exit 1
fi
# The whole pool config, every member, compared before and after (#7538).
pool_config() {
  aws rds describe-db-proxy-target-groups --db-proxy-name "${PROXY_NAME}" \
    --target-group-name default --region "${REGION}" --output json \
    | jq -c '.TargetGroups[0].ConnectionPoolConfig | {MaxConnectionsPercent, MaxIdleConnectionsPercent, ConnectionBorrowTimeout, InitQuery, SessionPinningFilters}'
}
POOL_BEFORE="$(pool_config)"
if [ "$(echo "${POOL_BEFORE}" | jq -r '.MaxConnectionsPercent')" != "90" ]; then
  echo "FAIL: #7538 premise: before phase 2d the pool reads ${POOL_BEFORE}, expected MaxConnectionsPercent 90" >&2
  exit 1
fi
POOL_LOG="$(mktemp)"
if ! CDKD_TEST_UPDATE=true CDKD_TEST_POOL_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${POOL_LOG}" 2>&1; then
  tail -n 40 "${POOL_LOG}" >&2
  rm -f "${POOL_LOG}"
  echo "FAIL: #7538: the phase-2d deploy (pool block removed) failed" >&2
  exit 1
fi
if ! grep -qF "ConnectionPoolConfigurationInfo was removed from the template; the target group keeps its current pool settings, as CloudFormation keeps them" "${POOL_LOG}"; then
  tail -n 40 "${POOL_LOG}" >&2
  rm -f "${POOL_LOG}"
  echo "FAIL: #7538: the phase-2d deploy did not name the kept pool settings" >&2
  exit 1
fi
rm -f "${POOL_LOG}"
POOL_AFTER="$(pool_config)"
if [ "${POOL_AFTER}" != "${POOL_BEFORE}" ]; then
  echo "FAIL: #7538: the pool config changed when its block left the template: before ${POOL_BEFORE}, after ${POOL_AFTER}" >&2
  exit 1
fi
echo "    OK: #7538: the removed pool block was kept (${POOL_AFTER}) and named"

# --- Phase 2c: an Engine change replaces the EngineCluster (issue #5467) ---
# CloudFormation replaces a DBCluster whose Engine changes (measured), where a
# pre-fix cdkd reported the deploy done and kept the old engine. The cluster is
# stateful, so the swap must be REFUSED without --force-stateful-recreation
# (the pre-fix silent success fails HERE), then replace it with the flag.
echo "==> Phase 2c: swap the EngineCluster's Engine (aurora-mysql -> aurora-postgresql), first without --force-stateful-recreation"
engine_cluster_id() {
  local state
  state=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) \
    || { echo "FAIL: #5467: could not read s3://${STATE_BUCKET}/${STATE_KEY}" >&2; exit 1; }
  echo "${state}" \
    | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::RDS::DBCluster" and (.key | test("EngineCluster"))) | .value.physicalId] | first // ""'
}
cluster_engine() { # usage: cluster_engine <cluster id>
  aws rds describe-db-clusters --db-cluster-identifier "$1" --region "${REGION}" \
    --query 'DBClusters[0].Engine' --output text
}
ENGINE_CLUSTER_OLD=$(engine_cluster_id)
if [ -z "${ENGINE_CLUSTER_OLD}" ] || [ "$(cluster_engine "${ENGINE_CLUSTER_OLD}")" != "aurora-mysql" ]; then
  echo "FAIL: #5467 premise: no EngineCluster on aurora-mysql in state ('${ENGINE_CLUSTER_OLD}')" >&2
  exit 1
fi
DEPLOY_2C_LOG="$(mktemp)"
if CDKD_TEST_UPDATE=true CDKD_TEST_ENGINE_SWAP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${DEPLOY_2C_LOG}" 2>&1; then
  cat "${DEPLOY_2C_LOG}" >&2
  echo "FAIL: #5467: the Engine swap deployed without --force-stateful-recreation; a replacement of the stateful EngineCluster must be refused (a pre-fix cdkd reports it done and keeps the old engine)" >&2
  exit 1
fi
DEPLOY_2C_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DEPLOY_2C_LOG}")"
if ! grep -qF "requires replacement (immutable property changed: Engine)" <<<"${DEPLOY_2C_PLAIN}"; then
  cat "${DEPLOY_2C_LOG}" >&2
  echo "FAIL: #5467: the Engine swap failed, but not with the stateful-replacement refusal naming Engine" >&2
  exit 1
fi
rm -f "${DEPLOY_2C_LOG}"
DEPLOY_2C_LOG=""
if [ "$(engine_cluster_id)" != "${ENGINE_CLUSTER_OLD}" ] || [ "$(cluster_engine "${ENGINE_CLUSTER_OLD}")" != "aurora-mysql" ]; then
  echo "FAIL: #5467: the refused Engine swap changed the EngineCluster (state now '$(engine_cluster_id)', was '${ENGINE_CLUSTER_OLD}')" >&2
  exit 1
fi
echo "    OK: the Engine swap was refused without --force-stateful-recreation; ${ENGINE_CLUSTER_OLD} is untouched (#5467)"

echo "==> Phase 2c: the same swap with --force-stateful-recreation replaces the EngineCluster"
ENGINE_SWAP_START=$(date -u +%Y-%m-%dT%H:%M:%S)
CDKD_TEST_UPDATE=true CDKD_TEST_ENGINE_SWAP=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force-stateful-recreation \
  --yes
ENGINE_CLUSTER_NEW=$(engine_cluster_id)
if [ -z "${ENGINE_CLUSTER_NEW}" ] || [ "${ENGINE_CLUSTER_NEW}" = "${ENGINE_CLUSTER_OLD}" ]; then
  echo "FAIL: #5467: the forced Engine swap did not replace the EngineCluster (state '${ENGINE_CLUSTER_NEW}', was '${ENGINE_CLUSTER_OLD}')" >&2
  exit 1
fi
NEW_ENGINE=$(cluster_engine "${ENGINE_CLUSTER_NEW}")
if [ "${NEW_ENGINE}" != "aurora-postgresql" ]; then
  echo "FAIL: #5467: the replacement EngineCluster ${ENGINE_CLUSTER_NEW} runs '${NEW_ENGINE}', expected aurora-postgresql" >&2
  exit 1
fi
# Polled: the old cluster's delete can still be in flight.
OLD_GONE=""
for i in $(seq 1 60); do
  if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${ENGINE_CLUSTER_OLD}" --region "${REGION}"; then
    OLD_GONE="yes"
    break
  fi
  if [ "${i}" -lt 60 ]; then
    sleep 10
  fi
done
if [ -z "${OLD_GONE}" ]; then
  echo "FAIL: #5467: the replaced EngineCluster ${ENGINE_CLUSTER_OLD} still exists 10 minutes after the replacement" >&2
  exit 1
fi
echo "    OK: the forced Engine swap replaced ${ENGINE_CLUSTER_OLD} with ${ENGINE_CLUSTER_NEW} (aurora-postgresql), and the old cluster is gone (#5467, matches CloudFormation)"

# --- Phase 2b: --remove-protection compensation (issue #2204) ---------
# The failure has to be TERMINAL (a retryable one is retried, and a sequence
# that exhausts its attempts is a deliberate non-compensated case) and has to
# land AFTER the flip but BEFORE AWS accepts the delete. A cluster member cdkd
# does not own gives exactly that: cdkd flips the SecurityCluster's guard off
# and DeleteDBCluster refuses (InvalidDBClusterStateFault, "still contains DB
# instances"), which matches no retryable pattern.
#
# The discriminator is the READBACK, not cdkd's output: before #2204 the flip
# was never undone, so the cluster reads DeletionProtection=false here.
#
# What this destroy deletes: cdkd's destroy has no per-resource target, so it
# deletes everything the refused SecurityCluster does not depend on (the L2
# AuroraCluster, the proxy family). Since go-to-k/cdkd#5670 it keeps what the
# refused cluster still references after phase 2, directly or through others
# (its parameter group and subnet group, and the subnets and VPC behind
# them), as CloudFormation's DELETE_FAILED does, and counts them as blocked.
# Anything else the out-of-band member's ENI holds (the shared SG) answers
# DependencyViolation, which the EC2 provider and the destroy loop retry, so
# this phase can still take several minutes. The failure-set assertion below proves nothing ELSE failed
# along the way, and phase 3 deletes what is left.
echo "==> Phase 2b: --remove-protection compensation after a terminal delete failure (issue #2204)"
# The guard is already ON: phase 1 set it and phase 2 KEPT it (#5004), so no
# out-of-band flip is needed; the premise check below pins it.

cluster_protection() { # usage: cluster_protection <cluster id>
  local out
  out=$(aws rds describe-db-clusters --db-cluster-identifier "$1" \
    --region "${REGION}" --query 'DBClusters[0]' --output json) || return 1
  echo "${out}" | jq -r 'if has("DeletionProtection") then .DeletionProtection | tostring else "null" end'
}
# PREMISE: the guard is ON before the destroy. A guard that was already off
# must be LEFT off, so without this "false afterwards" would be correct.
PRE_PROTECTION=$(cluster_protection "${DB_CLUSTER_ID}")
if [ "${PRE_PROTECTION}" != "true" ]; then
  echo "FAIL: phase 2b premise: DeletionProtection is '${PRE_PROTECTION}' before the destroy, expected 'true'" >&2
  exit 1
fi

# The destroy below deletes SecurityMonitoringRole: phase 2's template no
# longer references it from the cluster, so it is not one of the refused
# cluster's dependencies the destroy keeps (go-to-k/cdkd#5670). Phase 3 then
# has to MODIFY a cluster whose MonitoringRoleArn names a role that no longer
# exists. Turn Enhanced Monitoring off first, so phase 3's flip and cleanup's
# raw flip-off never depend on RDS accepting a cluster in that state. The #609 monitoring
# assertions ran in phase 1, so nothing later reads these fields.
aws rds modify-db-cluster --db-cluster-identifier "${DB_CLUSTER_ID}" \
  --region "${REGION}" --monitoring-interval 0 --apply-immediately >/dev/null
aws rds wait db-cluster-available --db-cluster-identifier "${DB_CLUSTER_ID}" --region "${REGION}"

# A run-unique name, so a leftover from an aborted run cannot collide. The id
# is recorded BEFORE the create: a create AWS accepted but the CLI reported as
# failed must still be deleted by cleanup (deleting an absent one is absorbed).
OOB_INSTANCE_ID="cdkd-ra-oob-member-$(date +%s)"
aws rds create-db-instance --db-instance-identifier "${OOB_INSTANCE_ID}" \
  --db-instance-class db.serverless --engine aurora-postgresql \
  --db-cluster-identifier "${DB_CLUSTER_ID}" --region "${REGION}" >/dev/null
# Waiting takes the create's own timing out of the arm, and cleanup can only
# delete an available member anyway.
aws rds wait db-instance-available --db-instance-identifier "${OOB_INSTANCE_ID}" --region "${REGION}"

# Issue #4087: destroy a target group recorded cc-api. It must be deleted
# through the SDK provider: Cloud Control's delete fails for the type, and the
# failure-set check below admits no DBProxyTargetGroup.
seed_tg_cc_api

EVENT_KEYS_2B="$(mktemp)"
if ! deployment_event_keys > "${EVENT_KEYS_2B}"; then
  echo "FAIL: phase 2b: could not list the deployments/ prefix before the destroy" >&2
  exit 1
fi
DESTROY_2B_LOG="$(mktemp)"
if node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force \
  --remove-protection \
  --verbose >"${DESTROY_2B_LOG}" 2>&1; then
  cat "${DESTROY_2B_LOG}" >&2
  echo "FAIL: phase 2b destroy exited 0; the SecurityCluster still holds an out-of-band member, so DeleteDBCluster must refuse" >&2
  exit 1
fi
DESTROY_2B_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DESTROY_2B_LOG}")"
rm -f "${DESTROY_2B_LOG}"
DESTROY_2B_LOG=""
printf '%s\n' "${DESTROY_2B_PLAIN}" >&2
# PREMISE: the failure is the engineered one. A destroy that died before the
# flip leaves the guard ON too, which would pass the readback while testing
# nothing. The thrown wrap names AWS's error by its class only
# (go-to-k/cdkd#2319), and the same class also covers the final-snapshot
# refusal "isn't currently in the available state" (#5184), so the member
# refusal itself is read on the wrap's --verbose debug line. Both lines are
# the provider's own DeleteDBCluster catch-wrap. This destroy IS --verbose,
# so the wrap carries no "Re-run with --verbose" pointer (go-to-k/cdkd#6162):
# the class ends the message (the line may close its quote).
if ! grep -qE "Failed to delete DBCluster SecurityCluster: InvalidDBClusterStateFault\.(\"|$)" <<<"${DESTROY_2B_PLAIN}"; then
  echo "FAIL: phase 2b destroy failed, but not with the DeleteDBCluster catch-wrap (InvalidDBClusterStateFault, class only) -- the arm did not reach the compensation" >&2
  exit 1
fi
if ! grep -qE "Failed to delete DBCluster SecurityCluster: .*(still contains DB instances|non-deleting state)" <<<"${DESTROY_2B_PLAIN}"; then
  echo "FAIL: phase 2b: DeleteDBCluster refused with InvalidDBClusterStateFault, but its --verbose line is not the member refusal (the #5184 final-snapshot race reads \"isn't currently in the available state\") -- the arm did not reach the compensation" >&2
  exit 1
fi
# The FAILURE SET: the SecurityCluster, and nothing but it and what the
# surviving cluster and its out-of-band member hold: the cluster's subnet group
# and its parameter group (SecurityClusterParams, go-to-k/cdkd#2762; RDS refuses
# to delete a group a live cluster's members use), and what the member's ENI
# holds (the shared SG, the VPC and its subnets). Anything else failing here
# would otherwise be absorbed silently by phase 3's destroy.
FAILED_2B="$(printf '%s\n' "${DESTROY_2B_PLAIN}" | sed -n 's/^.*✗ Failed to delete \([A-Za-z0-9]*\):.*$/\1/p' | sort -u)"
if ! grep -qx SecurityCluster <<<"${FAILED_2B}"; then
  echo "FAIL: phase 2b: SecurityCluster is not among the failed deletes (got: $(printf '%s ' ${FAILED_2B}))" >&2
  exit 1
fi
UNEXPECTED_2B="$(printf '%s\n' "${FAILED_2B}" | grep -vE '^(SecurityCluster|SecuritySubnetGroup|SecurityClusterParams|AuroraSecurityGroup[0-9A-F]{8}|AuroraVpc[A-Za-z0-9]*)$' || true)"
if [ -n "${UNEXPECTED_2B}" ]; then
  echo "FAIL: phase 2b: deletes failed outside the engineered set: $(printf '%s ' ${UNEXPECTED_2B})" >&2
  exit 1
fi
# go-to-k/cdkd#2319: the failed deletes' persisted RESOURCE_FAILED events name
# AWS's refusal by its class, and deployments/*.jsonl outlives the run. The
# engineered member refusal may quote no account id, so the account-id check
# guards a regression rather than proving this change. Only this destroy's
# new event files are read, so an earlier run's events cannot answer.
EVENTS_2B="$(mktemp)"
if ! NEW_EVENT_KEYS_2B="$(deployment_event_keys | LC_ALL=C comm -13 "${EVENT_KEYS_2B}" -)"; then
  echo "FAIL: phase 2b: could not list the deployments/ prefix after the destroy" >&2
  exit 1
fi
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" - --quiet \
    | jq -c 'select(.eventType == "RESOURCE_FAILED")' >> "${EVENTS_2B}"
done <<< "${NEW_EVENT_KEYS_2B}"
EVENT_ACCOUNT_2B="$(aws sts get-caller-identity --query Account --output text)"
# A FAIL prints only the cdkd-authored prefix and the length: the rest may be
# AWS's text, naming accounts, roles or sessions.
# The cdkd-authored prefix of a persisted message, never AWS's text: a message
# with no colon has no prefix of cdkd's (go-to-k/cdkd#2319).
msg_prefix() { case "$1" in *:*) printf '%s' "${1%%:*}" ;; *) printf '<none>' ;; esac; }
assert_failed_event_class_only_2B() { # usage: <logicalId> <wrap prefix>
  local msg
  # One value, not a line: a message can span lines.
  msg="$(jq -rs --arg l "$1" '[.[] | select(.logicalId == $l) | .error.message // empty] | last // empty' "${EVENTS_2B}")"
  if [ -z "${msg}" ]; then
    echo "FAIL: phase 2b: the destroy persisted no RESOURCE_FAILED event with an error message for $1 (the #2319 checks below would pass for free)" >&2
    exit 1
  fi
  # The destroy is --verbose, so no "Re-run with --verbose" pointer (#6162).
  if ! grep -qE "$2: [A-Za-z0-9]+\.(\"|$)" <<<"${msg}"; then
    echo "FAIL: phase 2b: $1's RESOURCE_FAILED message is not '$2: <ErrorClass>.' (#2319, #6162); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
  # Every FAILED event this destroy wrote for it, not only the last.
  if jq -r --arg l "$1" 'select(.logicalId == $l) | .error.message // empty' "${EVENTS_2B}" \
    | grep -F "${EVENT_ACCOUNT_2B}" >/dev/null; then
    echo "FAIL: phase 2b: $1's RESOURCE_FAILED message quotes AWS's text, with this account's id (#2319); observed prefix: '$(msg_prefix "${msg}")', ${#msg} chars" >&2
    exit 1
  fi
}
assert_failed_event_class_only_2B SecurityCluster "Failed to delete DBCluster SecurityCluster"
rm -f "${EVENTS_2B}" "${EVENT_KEYS_2B}"
EVENTS_2B=""
EVENT_KEYS_2B=""
echo "phase 2b ok: the SecurityCluster RESOURCE_FAILED event names the AWS failure by its class, with no account id"

POST_PROTECTION=""
for i in $(seq 1 12); do
  POST_PROTECTION=$(cluster_protection "${DB_CLUSTER_ID}")
  [ "${POST_PROTECTION}" = "true" ] && break
  if [ "${i}" -lt 12 ]; then
    sleep 5
  fi
done
if [ "${POST_PROTECTION}" != "true" ]; then
  echo "FAIL: phase 2b: a failed destroy left DeletionProtection='${POST_PROTECTION}' on ${DB_CLUSTER_ID} (expected true) -- the --remove-protection flip was not compensated (issue #2204)" >&2
  exit 1
fi
# The narration's sentinel is the readback above: a restored guard with no
# line means the wording drifted, not the behavior.
if ! grep -qF -- "--remove-protection had turned DeletionProtection off, so it was re-enabled on ${DB_CLUSTER_ID}." <<<"${DESTROY_2B_PLAIN}"; then
  echo "FAIL: phase 2b: DeletionProtection is back ON, but no restore line names ${DB_CLUSTER_ID} -- the compensation wording drifted" >&2
  exit 1
fi
echo "    OK: SecurityCluster DeletionProtection restored after the terminal delete failure (#2204)"

# Issue #4087: the target group seeded to cc-api must have been DELETED, not
# merely absent from the failure set -- a skipped or never-attempted delete
# prints no failure line and keeps its record. State survives this destroy
# (the SecurityCluster failed), so the record's absence is readable.
TG_LEFT=$(tg_field .physicalId)
if [ -n "${TG_LEFT}" ]; then
  echo "FAIL: #4087: the cc-api DBProxyTargetGroup record survived the phase 2b destroy (${TG_LEFT}); it was not deleted through the SDK provider" >&2
  exit 1
fi
echo "    OK: the cc-api target group record was deleted through the SDK provider (#4087)"

delete_oob_instance "${OOB_INSTANCE_ID}"
OOB_INSTANCE_ID=""
echo "    OK: out-of-band member deleted"

# --- Phase 3: destroy -------------------------------------------------
# --remove-protection: phase 2b left the SecurityCluster's guard ON, so this is
# also the flip's live SUCCESS path. The #1160 reset is proven by phase 2's
# readback above.
echo "==> Phase 3: destroy --remove-protection (phase 2b left the guard ON)"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force \
  --remove-protection

# RDS Delete* is async: resources linger in 'deleting' for a few minutes
# before describe returns *NotFoundFault. cdkd's delete path waits for the
# terminal NotFound, but the post-delete S3 state cleanup is the verifiable
# signal here.
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

# Spot-check the security cluster is gone or in 'deleting'.
if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER_ID}" --region "${REGION}"; then
  CLUSTER_STATUS="gone"
elif ! CLUSTER_STATUS=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${DB_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0].Status' --output text 2>&1); then
  # TOCTOU: the cluster can vanish between gone_probe and this requery.
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${CLUSTER_STATUS}" \
    && CLUSTER_STATUS="gone" \
    || { echo "FAIL: describe-db-clusters requery undetermined: ${CLUSTER_STATUS}" >&2; exit 1; }
fi
if [ "${CLUSTER_STATUS}" = "gone" ] || [ "${CLUSTER_STATUS}" = "deleting" ]; then
  echo "    OK: SecurityCluster is gone or deleting (status: ${CLUSTER_STATUS})"
else
  echo "FAIL: SecurityCluster still in unexpected state after destroy: ${CLUSTER_STATUS}" >&2
  exit 1
fi

# Issue #5467: the replacement EngineCluster is gone or deleting too.
if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${ENGINE_CLUSTER_NEW}" --region "${REGION}"; then
  ENGINE_STATUS="gone"
elif ! ENGINE_STATUS=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${ENGINE_CLUSTER_NEW}" \
    --region "${REGION}" \
    --query 'DBClusters[0].Status' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${ENGINE_STATUS}" \
    && ENGINE_STATUS="gone" \
    || { echo "FAIL: describe-db-clusters requery undetermined: ${ENGINE_STATUS}" >&2; exit 1; }
fi
if [ "${ENGINE_STATUS}" != "gone" ] && [ "${ENGINE_STATUS}" != "deleting" ]; then
  echo "FAIL: #5467: the replacement EngineCluster ${ENGINE_CLUSTER_NEW} is '${ENGINE_STATUS}' after destroy" >&2
  exit 1
fi
echo "    OK: EngineCluster ${ENGINE_CLUSTER_NEW} is gone or deleting (status: ${ENGINE_STATUS})"

# go-to-k/cdkd#5639: the UpgradeCluster is gone or deleting too.
if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" --region "${REGION}"; then
  UPGRADE_STATUS="gone"
elif ! UPGRADE_STATUS=$(aws rds describe-db-clusters \
    --db-cluster-identifier "${UPGRADE_CLUSTER_ID}" \
    --region "${REGION}" \
    --query 'DBClusters[0].Status' --output text 2>&1); then
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${UPGRADE_STATUS}" \
    && UPGRADE_STATUS="gone" \
    || { echo "FAIL: describe-db-clusters requery undetermined: ${UPGRADE_STATUS}" >&2; exit 1; }
fi
if [ "${UPGRADE_STATUS}" != "gone" ] && [ "${UPGRADE_STATUS}" != "deleting" ]; then
  echo "FAIL: #5639: the UpgradeCluster ${UPGRADE_CLUSTER_ID} is '${UPGRADE_STATUS}' after destroy" >&2
  exit 1
fi
echo "    OK: UpgradeCluster ${UPGRADE_CLUSTER_ID} is gone or deleting (status: ${UPGRADE_STATUS})"

# go-to-k/cdkd#5639: the destroy deleted this run's global cluster.
assert_gone "global cluster ${GLOBAL_CLUSTER_NAME} still exists after destroy (#5639)" aws rds describe-global-clusters --global-cluster-identifier "${GLOBAL_CLUSTER_NAME}" --region "${REGION}"
echo "    OK: global cluster ${GLOBAL_CLUSTER_NAME} is gone (#5639)"

# Issue #4030: the phase-3 destroy of the policy-less SecurityCluster took
# exactly one cdkd final snapshot (CloudFormation's default is Snapshot).
# Before the fix it took none. Cleanup deletes it.
if ! SEC_SNAPSHOTS=$(this_run_cluster_snapshots "${DB_CLUSTER_ID}"); then
  echo "FAIL: could not list the manual snapshots of ${DB_CLUSTER_ID}" >&2
  exit 1
fi
SEC_FINAL_COUNT=$(printf '%s\n' "${SEC_SNAPSHOTS}" | grep -c -- "^${DB_CLUSTER_ID}-final-[0-9]\{8\}-[0-9]\{6\}$" || true)
SEC_OTHER=$(printf '%s\n' "${SEC_SNAPSHOTS}" | grep -v -- "^${DB_CLUSTER_ID}-final-" | grep -v '^$' || true)
if [ "${SEC_FINAL_COUNT}" != "1" ] || [ -n "${SEC_OTHER}" ]; then
  echo "FAIL: destroying the policy-less ${DB_CLUSTER_ID} took ${SEC_FINAL_COUNT} cdkd final snapshot(s), expected 1 (CloudFormation's default DeletionPolicy is Snapshot; #4030); this run's snapshots: $(printf '%s ' ${SEC_SNAPSHOTS})" >&2
  exit 1
fi
echo "    OK: SecurityCluster destroy took the final snapshot $(printf '%s' "${SEC_SNAPSHOTS}") (#4030; cleanup deletes it)"

# Issue #3993: phase 2b's destroy deleted the Cloud Control-routed L2 cluster.
# Before the fix its registry handler left a manual final snapshot there.
if ! LEAKED_SNAPSHOTS=$(this_run_cluster_snapshots "${AURORA_CLUSTER_ID}"); then
  echo "FAIL: could not list the manual snapshots of ${AURORA_CLUSTER_ID}" >&2
  exit 1
fi
if [ -n "${LEAKED_SNAPSHOTS}" ]; then
  echo "FAIL: destroying the Cloud Control-routed ${AURORA_CLUSTER_ID} (DeletionPolicy: Delete) left manual snapshot(s): $(printf '%s ' ${LEAKED_SNAPSHOTS})(issue #3993)" >&2
  exit 1
fi
echo "    OK: no manual snapshot of ${AURORA_CLUSTER_ID} since ${RUN_START}Z (#3993)"

# --- State-version sweep, on the success path ------------------------------
# The bucket is VERSIONED: `aws s3 rm` and destroy leave every prior state
# version readable. State records the `{{resolve:...}}` expression, not the
# phase-2 master password; the sweep is defense in depth. Run cleanup
# (it deletes this run's final snapshot) with the trap disarmed, then sweep.
trap - EXIT INT TERM
cleanup
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rds-aurora state teardown"

echo ""
echo "=== PASS: RDS Aurora integ + #609 DBCluster security backfill + #5004 removal keeps ==="
