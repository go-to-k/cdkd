#!/usr/bin/env bash
# verify.sh -- cdkd AWS::ECS::Cluster: capacity providers and ClusterSettings
# changed in the same update (issue #6562).
#
# `PutClusterCapacityProviders` leaves the cluster's attachments
# `UPDATE_IN_PROGRESS` for a few seconds, and ECS refuses the `UpdateCluster`
# cdkd sent right after it for the settings: the deploy rolled back,
# intermittently (3 of 7 on the issue's repro). cdkd now waits for the
# attachments between the two calls (`waitForClusterAttachments` in
# `src/provisioning/providers/ecs/cluster-attachments.ts`) and sends the Put
# only when `CapacityProviders` / `DefaultCapacityProviderStrategy` changed.
#
# Phases:
#   1. Deploy an L1 cluster: [FARGATE], a FARGATE strategy, containerInsights
#      disabled. Assert all three via describe-clusters.
#   2. UPDATE A (CDKD_TEST_UPDATE=true): [FARGATE, FARGATE_SPOT], a two-entry
#      strategy, containerInsights enabled, in ONE deploy. Assert the deploy
#      passed, cdkd sent the Put (its `--verbose` line), the providers, the
#      strategy and the setting reached AWS, the attachments settled, and the
#      cluster ARN is unchanged. Then `cdkd diff` is clean.
#   3. Settings only (A's providers, containerInsights enhanced). Assert the
#      setting reached AWS and cdkd sent NO PutClusterCapacityProviders.
#   4. Back to the base shape: providers AND the setting change together again.
#   5. UPDATE A again: a third providers + settings change. Phases 2, 4 and 5
#      are the race the issue hit; pre-fix each failed about half the time.
#   6. Remove BOTH properties (and set containerInsights disabled). Assert
#      cdkd sent the Put and both lists are empty, as CloudFormation leaves
#      them (measured: a raw CFn stack read back [] and []).
#   6b. (issue #7505, CDKD_TEST_KEEP=true) containerInsights enabled, an
#      in-stack HTTP namespace as the Service Connect default, exec logging
#      NONE. Assert all three reached AWS.
#   6c. ... plus CDKD_TEST_REMOVAL=true: ClusterSettings and
#      ServiceConnectDefaults removed, exec logging DEFAULT in the same deploy.
#      Assert logging reads DEFAULT (UpdateCluster was sent) while
#      containerInsights stays enabled and the namespace stays the default, as
#      CloudFormation keeps them (measured), and `cdkd diff` is clean.
#   6d. (issue #7507, + CDKD_TEST_EXEC_NONE=true) exec logging NONE again,
#      then (+ CDKD_TEST_NO_CONFIG=true) Configuration removed. Assert exec
#      logging stays NONE (kept, as CloudFormation keeps it; a reset would
#      read DEFAULT).
#   6e. ... plus CDKD_TEST_ROLLBACK=true: Configuration (exec logging
#      DEFAULT) added back beside a queue SQS refuses, created after the
#      cluster. Assert the deploy sent the cluster update, failed on that
#      queue and rolled back, and the rollback put back the pre-deploy NONE
#      the restored record no longer names (from its observed snapshot).
#   6f. (issue #7506, + CDKD_TEST_EMPTY_SETTINGS=true) ClusterSettings declared
#      as an empty list, exec logging DEFAULT. Assert cdkd's cluster update
#      sent the configuration and no settings, logging reads DEFAULT while
#      containerInsights stays enabled (CloudFormation keeps it for [] too,
#      measured), `cdkd diff` is clean and `cdkd drift` reads the cluster clean.
#   7. Destroy. Assert the cluster is INACTIVE, the namespace and the state
#      file are gone.
#
# Required env vars: STATE_BUCKET; AWS_REGION (defaults us-east-1).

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
export AWS_PAGER=""

STACK="CdkdEcsClusterCapacitySettings"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
CLUSTER_LOGICAL="Cluster"
# The keep phases' HTTP namespace (lib: `${stackName.toLowerCase()}-ns`).
NAMESPACE_NAME="cdkdecsclustercapacitysettings-ns"
DEPLOY_LOG="${TMPDIR:-/tmp}/cdkd-6562-deploy.$$.log"
# cdkd's own debug line after a PutClusterCapacityProviders
# (`updateCluster` in src/provisioning/providers/ecs/cluster-task-definition.ts).
PUT_NEEDLE="Updated capacity providers for ECS cluster"

# ECS answers a deleted cluster with rc 0 and an INACTIVE status or a MISSING
# failure, never a not-found error, so the canonical gone_probe cannot read
# it. Same contract: 0 gone, 1 present, hard FAIL undetermined.
ecs_cluster_gone_probe() { # usage: ecs_cluster_gone_probe <cluster>
  local out state rc
  out=$(aws ecs describe-clusters --clusters "$1" --region "${REGION}" --output json 2>&1) && rc=0 || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: gone-probe undetermined (cluster $1): ${out}" >&2
    exit 1
  fi
  state=$(jq -r '.clusters[0].status // .failures[0].reason // "UNDETERMINED"' <<<"${out}")
  case "${state}" in
    INACTIVE | MISSING) return 0 ;;
    ACTIVE | DRAINING | PROVISIONING | DEPROVISIONING) return 1 ;;
    *) echo "FAIL: gone-probe undetermined (cluster $1): ${out}" >&2; exit 1 ;;
  esac
}

CLEANED_UP=0
PRE_RUN=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DEPLOY_LOG}"
  # `state destroy` throws when there is no state, as before any run and after a
  # PASS, so its failure means something only for a state that exists. Anything
  # but a clean not-found counts as existing: keeping a record costs nothing.
  STATE_LEFT=0
  if [ -n "${STATE_BUCKET:-}" ]; then
    if STATE_HEAD="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
      STATE_LEFT=1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${STATE_HEAD}"; then
      STATE_LEFT=1
    fi
  fi
  if [ "${STATE_LEFT}" = "1" ] && [ -f "${LOCAL_DIST}" ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    STATE_LEFT=0
  fi
  # A deploy that failed before state recorded the cluster leaves a name
  # nothing here knows, and the generated name starts with the stack. The
  # account is shared and a peer may be running this fixture, so only this
  # run's own teardown deletes by prefix: before the run, a match is reported
  # and stops it.
  LEFT_BY_PREFIX=""
  case "${STACK}" in
    CdkdEcsCluster?*)
      if SWEPT="$(aws ecs list-clusters --region "${REGION}" \
        --query "clusterArns[?contains(@, ':cluster/${STACK}-')]" --output text 2>&1)"; then
        for arn in ${SWEPT}; do
          [ "${arn}" = "None" ] && continue
          if [ "${PRE_RUN}" = "1" ]; then
            LEFT_BY_PREFIX="${LEFT_BY_PREFIX} cluster:${arn##*/}"
          else
            aws ecs delete-cluster --cluster "${arn}" --region "${REGION}" >/dev/null 2>&1 ||
              echo "WARN: could not delete cluster ${arn}" >&2
          fi
        done
      else
        echo "WARN: could not list clusters of ${STACK}: ${SWEPT}" >&2
      fi
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' does not match CdkdEcsCluster?*" >&2
      ;;
  esac
  # The keep phases' namespace, by its fixed name (#7505).
  if NS_IDS="$(aws servicediscovery list-namespaces --region "${REGION}" \
    --query "Namespaces[?Name=='${NAMESPACE_NAME}'].Id" --output text 2>&1)"; then
    for ns in ${NS_IDS}; do
      [ "${ns}" = "None" ] && continue
      if [ "${PRE_RUN}" = "1" ]; then
        LEFT_BY_PREFIX="${LEFT_BY_PREFIX} namespace:${ns}"
      else
        aws servicediscovery delete-namespace --id "${ns}" --region "${REGION}" >/dev/null 2>&1 ||
          echo "WARN: could not delete namespace ${ns}" >&2
      fi
    done
  else
    echo "WARN: could not list namespaces named ${NAMESPACE_NAME}: ${NS_IDS}" >&2
  fi
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and the cluster of ${STACK} may remain" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
  if [ -n "${LEFT_BY_PREFIX}" ]; then
    echo "FAIL: ${STACK} resources exist before this run, possibly a peer's live run:${LEFT_BY_PREFIX}" >&2
    exit 1
  fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
PRE_RUN=1
cleanup
PRE_RUN=0
CLEANED_UP=0

describe_cluster() { # the cluster with its settings and attachments, as JSON
  aws ecs describe-clusters --clusters "${CLUSTER_NAME}" --include SETTINGS ATTACHMENTS \
    --region "${REGION}" --query 'clusters[0]' --output json
}
cluster_field() { # usage: cluster_field <jq filter over describe_cluster>
  jq -r "$1" <<<"$(describe_cluster)"
}
# $1 = phase label, $2 = expected sorted providers, $3 = expected strategy
# (`provider:weight:base` entries, sorted), $4 = expected containerInsights.
assert_cluster() {
  local json providers strategy insights arn status
  json="$(describe_cluster)"
  providers="$(jq -r '[(.capacityProviders // [])[]] | sort | join(" ")' <<<"${json}")"
  strategy="$(jq -r '[(.defaultCapacityProviderStrategy // [])[] | "\(.capacityProvider):\(.weight):\(.base // 0)"] | sort | join(" ")' <<<"${json}")"
  insights="$(jq -r '[(.settings // [])[] | select(.name == "containerInsights") | .value] | join(" ")' <<<"${json}")"
  arn="$(jq -r '.clusterArn' <<<"${json}")"
  status="$(jq -r '.status' <<<"${json}")"
  [ "${status}" = "ACTIVE" ] ||
    { echo "FAIL: $1: cluster status '${status}', expected ACTIVE" >&2; exit 1; }
  [ "${providers}" = "$2" ] ||
    { echo "FAIL: $1: capacityProviders '${providers}', expected '$2'" >&2; exit 1; }
  [ "${strategy}" = "$3" ] ||
    { echo "FAIL: $1: defaultCapacityProviderStrategy '${strategy}', expected '$3'" >&2; exit 1; }
  [ "${insights}" = "$4" ] ||
    { echo "FAIL: $1: containerInsights '${insights}', expected '$4'" >&2; exit 1; }
  [ "${arn}" = "${CLUSTER_ARN}" ] ||
    { echo "FAIL: $1: the cluster was replaced ('${CLUSTER_ARN}' -> '${arn}')" >&2; exit 1; }
  echo "    $1: providers '${providers}', strategy '${strategy}', containerInsights ${insights}, same ARN"
}
# usage: deploy_logged env [-u VAR | VAR=value]... -- the deploy runs under that env.
deploy_logged() {
  if ! "$@" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --yes --verbose >"${DEPLOY_LOG}" 2>&1; then
    echo "FAIL: the deploy failed. Tail:" >&2
    tail -30 "${DEPLOY_LOG}" >&2
    exit 1
  fi
}
assert_put_sent() { # $1 = phase label, $2 = yes | no
  if grep -qF "${PUT_NEEDLE}" "${DEPLOY_LOG}"; then
    [ "$2" = "yes" ] ||
      { echo "FAIL: $1: cdkd sent PutClusterCapacityProviders although the providers did not change (#6562)" >&2; exit 1; }
  else
    [ "$2" = "no" ] ||
      { echo "FAIL: $1: cdkd sent no PutClusterCapacityProviders although the providers changed. Tail:" >&2; tail -30 "${DEPLOY_LOG}" >&2; exit 1; }
  fi
}
assert_attachments_settled() { # $1 = phase label
  local att
  att="$(cluster_field '.attachmentsStatus // "NONE"')"
  # cdkd waited for the attachments before its UpdateCluster; ECS keeps the
  # last status, so a settled update reads UPDATE_COMPLETE.
  [ "${att}" = "UPDATE_COMPLETE" ] ||
    { echo "FAIL: $1: attachmentsStatus '${att}', expected UPDATE_COMPLETE" >&2; exit 1; }
}

BASE_PROVIDERS="FARGATE"
BASE_STRATEGY="FARGATE:1:0"
A_PROVIDERS="FARGATE FARGATE_SPOT"
A_STRATEGY="FARGATE:1:1 FARGATE_SPOT:2:0"

# --- Phase 1: deploy the base shape -----------------------------------------
echo "==> Phase 1: deploy ([FARGATE], containerInsights disabled)"
deploy_logged env -u CDKD_TEST_NO_PROVIDERS -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
CLUSTER_NAME="$(jq -r ".resources.${CLUSTER_LOGICAL}.physicalId" <<<"${STATE_JSON}")"
CLUSTER_ROUTE="$(jq -r ".resources.${CLUSTER_LOGICAL}.provisionedBy // \"sdk\"" <<<"${STATE_JSON}")"
case "${CLUSTER_NAME}" in
  "${STACK}-"?*) ;;
  *) echo "FAIL: ${CLUSTER_LOGICAL} physicalId '${CLUSTER_NAME}' does not start with ${STACK}-" >&2; exit 1 ;;
esac
[ "${CLUSTER_ROUTE}" = "sdk" ] ||
  { echo "FAIL: ${CLUSTER_LOGICAL} provisionedBy='${CLUSTER_ROUTE}', expected sdk" >&2; exit 1; }
CLUSTER_ARN="$(cluster_field '.clusterArn')"
assert_cluster "after the create" "${BASE_PROVIDERS}" "${BASE_STRATEGY}" "disabled"

# --- Phase 2: providers + settings in one update ----------------------------
echo "==> Phase 2: update ([FARGATE, FARGATE_SPOT] + containerInsights enabled, one deploy)"
deploy_logged env -u CDKD_TEST_NO_PROVIDERS -u CDKD_TEST_SETTINGS_ONLY CDKD_TEST_UPDATE=true
assert_put_sent "update A" yes
assert_cluster "after update A" "${A_PROVIDERS}" "${A_STRATEGY}" "enabled"
assert_attachments_settled "after update A"

DIFF_OUT="$(env -u CDKD_TEST_NO_PROVIDERS -u CDKD_TEST_SETTINGS_ONLY CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || true
# cdkd's own line (src/cli/commands/diff.ts), naming this stack.
grep -qF "No changes detected for stack ${STACK}" <<<"${DIFF_OUT}" ||
  { echo "FAIL: diff after update A is not clean: ${DIFF_OUT}" >&2; exit 1; }
echo "    diff after update A reports no changes"

# --- Phase 3: settings only -------------------------------------------------
echo "==> Phase 3: settings-only update (containerInsights enhanced, providers unchanged)"
deploy_logged env -u CDKD_TEST_NO_PROVIDERS CDKD_TEST_UPDATE=true CDKD_TEST_SETTINGS_ONLY=true
assert_put_sent "settings-only update" no
assert_cluster "after the settings-only update" "${A_PROVIDERS}" "${A_STRATEGY}" "enhanced"

# --- Phase 4: back to the base shape (providers + settings again) -----------
echo "==> Phase 4: update back to [FARGATE] + containerInsights disabled"
deploy_logged env -u CDKD_TEST_NO_PROVIDERS -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY
assert_put_sent "update back to base" yes
assert_cluster "after the update back to base" "${BASE_PROVIDERS}" "${BASE_STRATEGY}" "disabled"
assert_attachments_settled "after the update back to base"

# --- Phase 5: update A again ------------------------------------------------
echo "==> Phase 5: update A again"
deploy_logged env -u CDKD_TEST_NO_PROVIDERS -u CDKD_TEST_SETTINGS_ONLY CDKD_TEST_UPDATE=true
assert_put_sent "update A again" yes
assert_cluster "after update A again" "${A_PROVIDERS}" "${A_STRATEGY}" "enabled"
assert_attachments_settled "after update A again"

# --- Phase 6: remove both properties ---------------------------------------
echo "==> Phase 6: update declaring no capacity providers (containerInsights disabled)"
deploy_logged env -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY CDKD_TEST_NO_PROVIDERS=true
assert_put_sent "removing both properties" yes
assert_cluster "after removing both properties" "" "" "disabled"

# --- Phase 6b/6c: a removed ClusterSettings / ServiceConnectDefaults is kept (#7505)
keep_cluster() { # the cluster with settings and configuration, as JSON
  aws ecs describe-clusters --clusters "${CLUSTER_NAME}" --include SETTINGS CONFIGURATIONS \
    --region "${REGION}" --query 'clusters[0]' --output json
}
# $1 = phase label, $2 = containerInsights, $3 = default namespace ARN, $4 = exec logging
assert_keep_cluster() {
  local json insights ns logging arn
  json="$(keep_cluster)"
  insights="$(jq -r '[(.settings // [])[] | select(.name == "containerInsights") | .value] | join(" ")' <<<"${json}")"
  ns="$(jq -r '.serviceConnectDefaults.namespace // ""' <<<"${json}")"
  logging="$(jq -r '.configuration.executeCommandConfiguration.logging // ""' <<<"${json}")"
  arn="$(jq -r '.clusterArn' <<<"${json}")"
  [ "${insights}" = "$2" ] ||
    { echo "FAIL: $1: containerInsights '${insights}', expected '$2'" >&2; exit 1; }
  [ "${ns}" = "$3" ] ||
    { echo "FAIL: $1: serviceConnectDefaults.namespace '${ns}', expected '$3'" >&2; exit 1; }
  [ "${logging}" = "$4" ] ||
    { echo "FAIL: $1: executeCommandConfiguration.logging '${logging}', expected '$4'" >&2; exit 1; }
  [ "${arn}" = "${CLUSTER_ARN}" ] ||
    { echo "FAIL: $1: the cluster was replaced ('${CLUSTER_ARN}' -> '${arn}')" >&2; exit 1; }
  echo "    $1: containerInsights ${insights}, namespace ${ns##*/}, exec logging ${logging}, same ARN"
}

echo "==> Phase 6b: containerInsights enabled + a Service Connect default namespace + exec logging NONE"
deploy_logged env -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY -u CDKD_TEST_REMOVAL CDKD_TEST_NO_PROVIDERS=true CDKD_TEST_KEEP=true
NAMESPACE_ARN="$(aws servicediscovery list-namespaces --region "${REGION}" \
  --query "Namespaces[?Name=='${NAMESPACE_NAME}'].Arn" --output text)"
case "${NAMESPACE_ARN}" in
  arn:aws:servicediscovery:*:namespace/ns-?*) ;;
  *) echo "FAIL: expected one namespace named ${NAMESPACE_NAME}, got '${NAMESPACE_ARN}'" >&2; exit 1 ;;
esac
assert_keep_cluster "before the removal" "enabled" "${NAMESPACE_ARN}" "NONE"

echo "==> Phase 6c: remove ClusterSettings + ServiceConnectDefaults, exec logging DEFAULT"
deploy_logged env -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY CDKD_TEST_NO_PROVIDERS=true CDKD_TEST_KEEP=true CDKD_TEST_REMOVAL=true
assert_keep_cluster "after the removal" "enabled" "${NAMESPACE_ARN}" "DEFAULT"
DIFF_OUT="$(env -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY CDKD_TEST_NO_PROVIDERS=true CDKD_TEST_KEEP=true CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || true
grep -qF "No changes detected for stack ${STACK}" <<<"${DIFF_OUT}" ||
  { echo "FAIL: diff after the removal is not clean: ${DIFF_OUT}" >&2; exit 1; }
echo "    diff after the removal reports no changes"

# --- Phase 6d/6e: a rollback resets a Configuration the failed deploy added (#7507)
echo "==> Phase 6d: exec logging NONE again, then remove Configuration"
deploy_logged env -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY -u CDKD_TEST_ROLLBACK -u CDKD_TEST_NO_CONFIG CDKD_TEST_NO_PROVIDERS=true CDKD_TEST_KEEP=true CDKD_TEST_REMOVAL=true CDKD_TEST_EXEC_NONE=true
assert_keep_cluster "after exec logging NONE" "enabled" "${NAMESPACE_ARN}" "NONE"
deploy_logged env -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY -u CDKD_TEST_ROLLBACK CDKD_TEST_NO_PROVIDERS=true CDKD_TEST_KEEP=true CDKD_TEST_REMOVAL=true CDKD_TEST_EXEC_NONE=true CDKD_TEST_NO_CONFIG=true
assert_keep_cluster "after removing Configuration" "enabled" "${NAMESPACE_ARN}" "NONE"

echo "==> Phase 6e: add Configuration back beside a queue SQS refuses (expect a rollback)"
if env -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY CDKD_TEST_NO_PROVIDERS=true CDKD_TEST_KEEP=true CDKD_TEST_REMOVAL=true \
  CDKD_TEST_EXEC_NONE=true CDKD_TEST_NO_CONFIG=true CDKD_TEST_ROLLBACK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${DEPLOY_LOG}" 2>&1; then
  echo "FAIL: the deploy with the refused queue succeeded. Tail:" >&2
  tail -30 "${DEPLOY_LOG}" >&2
  exit 1
fi
# The forward update reached the cluster (cdkd's debug line in `updateCluster`,
# once forward and once for the rollback), the deploy failed on the queue, and
# it rolled back.
CONFIG_UPDATES="$(grep -cF "config=true" "${DEPLOY_LOG}" || true)"
[ "${CONFIG_UPDATES}" -ge 2 ] ||
  { echo "FAIL: expected the forward and the rollback cluster update (config=true), saw ${CONFIG_UPDATES}. Tail:" >&2; tail -30 "${DEPLOY_LOG}" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${DEPLOY_LOG}" >/dev/null ||
  { echo "FAIL: no failure line names DoomedQueue. Tail:" >&2; tail -30 "${DEPLOY_LOG}" >&2; exit 1; }
grep -qiF "rollback completed" "${DEPLOY_LOG}" ||
  { echo "FAIL: the failed deploy did not report a completed rollback. Tail:" >&2; tail -30 "${DEPLOY_LOG}" >&2; exit 1; }
assert_keep_cluster "after the rollback" "enabled" "${NAMESPACE_ARN}" "NONE"

# --- Phase 6f: a declared empty ClusterSettings is kept (#7506) --------------
echo "==> Phase 6f: declare ClusterSettings: [] with exec logging DEFAULT"
EMPTY_ENV=(env -u CDKD_TEST_UPDATE -u CDKD_TEST_SETTINGS_ONLY -u CDKD_TEST_ROLLBACK CDKD_TEST_NO_PROVIDERS=true
  CDKD_TEST_KEEP=true CDKD_TEST_REMOVAL=true CDKD_TEST_EXEC_NONE=true CDKD_TEST_NO_CONFIG=true CDKD_TEST_EMPTY_SETTINGS=true)
deploy_logged "${EMPTY_ENV[@]}"
# cdkd's debug line in `updateCluster`: the update ran for the configuration
# and sent no settings.
grep -qF "(settings=false, config=true, svcConnect=false)" "${DEPLOY_LOG}" ||
  { echo "FAIL: expected one cluster update sending the configuration and no settings. Tail:" >&2; tail -30 "${DEPLOY_LOG}" >&2; exit 1; }
# Logging DEFAULT proves UpdateCluster ran; containerInsights stays enabled as
# CloudFormation keeps it for a declared [] (measured, #7506).
assert_keep_cluster "after declaring ClusterSettings: []" "enabled" "${NAMESPACE_ARN}" "DEFAULT"
DIFF_OUT="$("${EMPTY_ENV[@]}" node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || true
grep -qF "No changes detected for stack ${STACK}" <<<"${DIFF_OUT}" ||
  { echo "FAIL: diff after declaring ClusterSettings: [] is not clean: ${DIFF_OUT}" >&2; exit 1; }
# Drift compares the captured readback (enabled), not the declared [], so the
# kept setting is no drift.
set +e
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)"
DRIFT_RC=$?
set -e
if [ "${DRIFT_RC}" -gt 2 ] || ! jq -e --arg stack "${STACK}" --arg lid "${CLUSTER_LOGICAL}" '
  [.[] | select(.stack == $stack)] as $r |
  ($r | length) == 1 and ([$r[0].clean[] | select(.logicalId == $lid)] | length) == 1
' <<<"${DRIFT_OUT}" >/dev/null; then
  echo "FAIL: cdkd drift (exit ${DRIFT_RC}) does not report ${CLUSTER_LOGICAL} as compared and clean after declaring ClusterSettings: []: ${DRIFT_OUT}" >&2
  exit 1
fi
echo "    diff is clean and drift reads ${CLUSTER_LOGICAL} as clean"

# --- Phase 7: destroy -------------------------------------------------------
echo "==> Phase 7: destroy"
CDKD_TEST_NO_PROVIDERS=true CDKD_TEST_KEEP=true CDKD_TEST_REMOVAL=true CDKD_TEST_EXEC_NONE=true CDKD_TEST_NO_CONFIG=true \
  CDKD_TEST_EMPTY_SETTINGS=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

if ! ecs_cluster_gone_probe "${CLUSTER_NAME}"; then
  echo "FAIL: cluster ${CLUSTER_NAME} still exists after destroy" >&2
  exit 1
fi
assert_gone "namespace ${NAMESPACE_ARN} still exists after destroy" \
  aws servicediscovery get-namespace --id "${NAMESPACE_ARN##*/}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — capacity providers and settings changed together three times, a settings-only update sent no Put, removing both cleared them, a removed ClusterSettings / ServiceConnectDefaults / Configuration was kept as CloudFormation keeps it, a rollback put back the pre-deploy Configuration its record no longer names, destroy left nothing"
