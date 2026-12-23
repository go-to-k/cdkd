#!/usr/bin/env bash
# Keep BSD/macOS-portable (no `grep -P`, no `date -d`).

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

STACK="CdkdRedshiftClusterExample"
REGION="${AWS_REGION:-us-east-1}"
ADDR_PARAM="/cdkd-integ/redshift-cluster/endpoint-address"
PORT_PARAM="/cdkd-integ/redshift-cluster/endpoint-port"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t rsc-deploy.XXXXXX)"
CLUSTER_ID="cdkdredshift-getatt"
DEPLOY_STARTED=0
GRANT_REQUESTED=0
LOG_BUCKET="cdkd-rs-getatt-logs-$(date +%s)-$(od -An -N4 -tx4 /dev/urandom | tr -d ' \n')"
export CDKD_TEST_LOG_BUCKET="${LOG_BUCKET}"
COPY_REGION="us-west-2"
[ "${REGION}" = "us-west-2" ] && COPY_REGION="us-east-2"
COPY_GRANT="cdkd-rs-getatt-$(date +%s)-$(od -An -N4 -tx4 /dev/urandom | tr -d ' \n')"
export CDKD_TEST_COPY_GRANT="${COPY_GRANT}"

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

masked_log() { tail -n "$1" "${DEPLOY_LOG}" | sed -E 's/[0-9]{12}/<ACCOUNT_ID>/g'; }

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  # Stack and SSM names are fixed: before this run has deployed, they may be another run's, so
  # touch nothing.
  if [ "${DEPLOY_STARTED}" = "1" ]; then
    aws s3 rm "s3://${LOG_BUCKET}" --recursive --quiet >/dev/null 2>&1 || true
    if [ -x "${LOCAL_DIST}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    fi
    aws ssm delete-parameter --name "${ADDR_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
    aws ssm delete-parameter --name "${PORT_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ "${DEPLOY_STARTED}" = "1" ] && [ -x "${LOCAL_DIST}" ]; then
    # Never delete the state record by hand: a re-run's destroy needs it to find the VPC resources
    # (ENIs can hold them).
    aws s3 rm "s3://${LOG_BUCKET}" --recursive --quiet >/dev/null 2>&1 || true
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    if aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      echo "    state record kept: ${STACK} still lists resources; re-run cdkd state destroy ${STACK} --region ${REGION} --state-bucket ${STATE_BUCKET:-} --yes" >&2
    fi
  fi
  # A grant in use by a cluster cannot be deleted, so it goes last.
  if [ "${GRANT_REQUESTED}" = "1" ]; then
    GRANT_OUT=$(aws redshift delete-snapshot-copy-grant --snapshot-copy-grant-name "${COPY_GRANT}" --region "${COPY_REGION}" 2>&1)
    if [ $? -ne 0 ] && ! grep -q 'SnapshotCopyGrantNotFoundFault' <<<"${GRANT_OUT}"; then
      echo "WARN: the snapshot copy grant ${COPY_GRANT} may remain in ${COPY_REGION}; delete it once no cluster uses it" >&2
    fi
  fi
  rm -f "${DEPLOY_LOG}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if aws s3 ls "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} — clean up first." >&2
  exit 1
fi

echo "==> Step 1: deploy (Redshift Cluster via Cloud Control)"
# Only HeadBucket's explicit 404 counts as absent: otherwise this run could delete a bucket it did
# not create.
set +e
HEAD_OUT=$(aws s3api head-bucket --bucket "${LOG_BUCKET}" 2>&1)
HEAD_RC=$?
set -e
if [ "${HEAD_RC}" -eq 0 ] || ! grep -q '(404)' <<<"${HEAD_OUT}"; then
  echo "FAIL: log bucket ${LOG_BUCKET} exists or its absence is unconfirmed (${HEAD_OUT:-exists}) — clean up first." >&2
  exit 1
fi
aws ssm delete-parameter --name "${ADDR_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
aws ssm delete-parameter --name "${PORT_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
# The grant lives in the region the copies go to; the stack deploys to one region.
GRANT_RC=0
GRANT_OUT=$(aws redshift describe-snapshot-copy-grants --snapshot-copy-grant-name "${COPY_GRANT}" --region "${COPY_REGION}" 2>&1) || GRANT_RC=$?
if [ "${GRANT_RC}" = 0 ] || ! grep -q 'SnapshotCopyGrantNotFoundFault' <<<"${GRANT_OUT}"; then
  echo "FAIL: snapshot copy grant ${COPY_GRANT} exists or its absence is unconfirmed — clean up first." >&2
  exit 1
fi
# Set first: a create that is interrupted can still have made the grant.
GRANT_REQUESTED=1
aws redshift create-snapshot-copy-grant --snapshot-copy-grant-name "${COPY_GRANT}" --region "${COPY_REGION}" >/dev/null
DEPLOY_STARTED=1
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  echo "--- CREATE failure reason(s) ---" >&2
  grep -iE "Failed to create|CREATE failed for|Invalid|ValidationException|not valid|not authorized|exceeded|quota" "${DEPLOY_LOG}" | sed -E 's/[0-9]{12}/<ACCOUNT_ID>/g' >&2 || true
  echo "--- deploy log tail ---" >&2
  masked_log 60 >&2
  exit 1
fi
echo "    OK: deploy exited 0"

echo "==> Step 2 (LOAD-BEARING): assert GetAtt Endpoint.Address resolved to the REAL Redshift endpoint"
ADDR=$(aws ssm get-parameter --name "${ADDR_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
PORT=$(aws ssm get-parameter --name "${PORT_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
echo "    Endpoint.Address = '${ADDR}'  Endpoint.Port = '${PORT}'"
case "${ADDR}" in
  *.redshift.amazonaws.com)
    echo "    OK: Endpoint.Address is a real Redshift endpoint hostname"
    ;;
  *)
    echo "FAIL: Endpoint.Address is '${ADDR}', not a *.redshift.amazonaws.com endpoint." >&2
    echo "      This is the CC-API physicalId-fallback bug (GetAtt returned the cluster id)." >&2
    exit 1
    ;;
esac
case "${PORT}" in
  ''|*[!0-9]*)
    echo "FAIL: Endpoint.Port is '${PORT}', expected a numeric port (e.g. 5439)." >&2
    exit 1
    ;;
  *)
    echo "    OK: Endpoint.Port is numeric (${PORT})"
    ;;
esac

echo "==> Step 2b (LOAD-BEARING, go-to-k/cdkd#8579): update SnapshotCopyRetentionPeriod 1 -> 2"
# Create leaves snapshot copy OFF (the handler never enables it at create, under CloudFormation
# too); the next update does.
copy_status() {
  aws redshift describe-clusters --cluster-identifier "${CLUSTER_ID}" --region "${REGION}" \
    --query 'Clusters[0].ClusterSnapshotCopyStatus.[DestinationRegion,RetentionPeriod,SnapshotCopyGrantName,ManualSnapshotRetentionPeriod]' --output text
}
# -1 keeps manual copies for good: re-sending the declared SnapshotCopyManual would make them expire.
COPY_WANTED="$(printf '%s\t%s\t%s\t%s' "${COPY_REGION}" 2 "${COPY_GRANT}" -1)"
echo "    ClusterSnapshotCopyStatus before the update = '$(copy_status)'"
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
UPDATE_RC=$?
set -e
if [ "${UPDATE_RC}" -ne 0 ]; then
  echo "FAIL: the retention update exited ${UPDATE_RC} (go-to-k/cdkd#8579: CloudFormation applies it)" >&2
  grep -iE "Failed to update|UPDATE failed for|No S3 bucket" "${DEPLOY_LOG}" | sed -E 's/[0-9]{12}/<ACCOUNT_ID>/g' >&2 || true
  masked_log 40 >&2
  exit 1
fi
COPY_STATUS=$(copy_status)
echo "    ClusterSnapshotCopyStatus = '${COPY_STATUS}'"
if [ "${COPY_STATUS}" != "${COPY_WANTED}" ]; then
  echo "FAIL: snapshot copy is '${COPY_STATUS}', expected '${COPY_WANTED}', as CloudFormation's update leaves it (go-to-k/cdkd#8579, #9007)" >&2
  exit 1
fi
LOGGING=$(aws redshift describe-logging-status --cluster-identifier cdkdredshift-getatt --region "${REGION}" \
  --query 'LoggingEnabled' --output text)
if [ "${LOGGING}" != "False" ]; then
  echo "FAIL: audit logging is '${LOGGING}' after the update; the template declares none" >&2
  exit 1
fi
echo "    OK: the update enabled snapshot copy to ${COPY_REGION} (retention 2) with the declared grant and left logging off"

deploy_phase() {
  set +e
  CDKD_TEST_UPDATE=true CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
  local rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: phase $1 deploy exited ${rc}" >&2
    grep -iE "Failed to update|UPDATE failed for" "${DEPLOY_LOG}" | sed -E 's/[0-9]{12}/<ACCOUNT_ID>/g' >&2 || true
    masked_log 40 >&2
    exit 1
  fi
}
logging_enabled() {
  aws redshift describe-logging-status --cluster-identifier "${CLUSTER_ID}" --region "${REGION}" \
    --query 'LoggingEnabled' --output text
}

echo "==> Step 2c (go-to-k/cdkd#8800): declare audit logging to S3"
deploy_phase 3
LOGGING=$(logging_enabled)
if [ "${LOGGING}" != "True" ]; then
  echo "FAIL: audit logging is '${LOGGING}' after declaring LoggingProperties" >&2
  exit 1
fi
echo "    OK: audit logging is on"

echo "==> Step 2d (go-to-k/cdkd#8800): remove LoggingProperties"
deploy_phase 4
LOGGING=$(logging_enabled)
if [ "${LOGGING}" != "False" ]; then
  echo "FAIL: audit logging is '${LOGGING}' after the template removed LoggingProperties" >&2
  exit 1
fi
echo "    OK: audit logging is off"

echo "==> Step 2e (LOAD-BEARING, go-to-k/cdkd#8800): a Tags-only update keeps logging off"
deploy_phase 5
TAG=$(aws redshift describe-clusters --cluster-identifier "${CLUSTER_ID}" --region "${REGION}" \
  --query "Clusters[0].Tags[?Key=='cdkd-phase'].Value | [0]" --output text)
if [ "${TAG}" != "5" ]; then
  echo "FAIL: tag cdkd-phase is '${TAG}', expected 5: the Tags-only update did not apply" >&2
  exit 1
fi
LOGGING=$(logging_enabled)
if [ "${LOGGING}" != "False" ]; then
  echo "FAIL: audit logging is '${LOGGING}' after a Tags-only update; the template declares none (go-to-k/cdkd#8800)" >&2
  exit 1
fi
if ! grep -q 'remove /LoggingProperties goes out as the template has it' "${DEPLOY_LOG}"; then
  echo "FAIL: the update did not remove the read model's kept LoggingProperties (go-to-k/cdkd#8800)" >&2
  exit 1
fi
echo "    OK: the Tags-only update applied and logging stayed off"

echo "==> Step 2f (LOAD-BEARING, go-to-k/cdkd#8807): drift --revert of a window keeps logging off"
deploy_phase 6
if [ "$(logging_enabled)" != "False" ]; then
  echo "FAIL: audit logging is on after the phase 6 deploy, before the revert (go-to-k/cdkd#8800)" >&2
  exit 1
fi
aws redshift modify-cluster --cluster-identifier "${CLUSTER_ID}" --region "${REGION}" \
  --preferred-maintenance-window 'tue:06:00-tue:06:30' >/dev/null
aws redshift wait cluster-available --cluster-identifier "${CLUSTER_ID}" --region "${REGION}"
WINDOW=$(aws redshift describe-clusters --cluster-identifier "${CLUSTER_ID}" --region "${REGION}" \
  --query 'Clusters[0].PreferredMaintenanceWindow' --output text)
if [ "${WINDOW}" != "tue:06:00-tue:06:30" ]; then
  echo "FAIL: the out-of-band window change did not apply ('${WINDOW}'); nothing to revert" >&2
  exit 1
fi
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_PHASE=6 node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose > "${DEPLOY_LOG}" 2>&1
REVERT_RC=$?
set -e
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "FAIL: drift --revert exited ${REVERT_RC}" >&2
  masked_log 40 >&2
  exit 1
fi
WINDOW=$(aws redshift describe-clusters --cluster-identifier "${CLUSTER_ID}" --region "${REGION}" \
  --query 'Clusters[0].PreferredMaintenanceWindow' --output text)
if [ "${WINDOW}" != "sun:08:00-sun:08:30" ]; then
  echo "FAIL: maintenance window is '${WINDOW}' after drift --revert, expected sun:08:00-sun:08:30" >&2
  exit 1
fi
LOGGING=$(logging_enabled)
if [ "${LOGGING}" != "False" ]; then
  echo "FAIL: audit logging is '${LOGGING}' after drift --revert; the template declares none (go-to-k/cdkd#8807)" >&2
  exit 1
fi
if ! grep -q 'LoggingProperties goes out removed' "${DEPLOY_LOG}"; then
  echo "FAIL: the revert did not send the read model's kept LoggingProperties removed (go-to-k/cdkd#8807)" >&2
  exit 1
fi
echo "    OK: drift --revert restored the window and logging stayed off"

echo "==> Step 2g (LOAD-BEARING, go-to-k/cdkd#9007): a copy running without the declared grant is reported, and the named steps apply it"
COPY_STATUS=$(copy_status)
if [ "${COPY_STATUS}" != "${COPY_WANTED}" ]; then
  echo "FAIL: snapshot copy is '${COPY_STATUS}' after the later updates, expected '${COPY_WANTED}': one re-sent a copy setting" >&2
  exit 1
fi
aws redshift disable-snapshot-copy --cluster-identifier "${CLUSTER_ID}" --region "${REGION}" >/dev/null
aws redshift wait cluster-available --cluster-identifier "${CLUSTER_ID}" --region "${REGION}"
aws redshift enable-snapshot-copy --cluster-identifier "${CLUSTER_ID}" --region "${REGION}" \
  --destination-region "${COPY_REGION}" --retention-period 2 >/dev/null
aws redshift wait cluster-available --cluster-identifier "${CLUSTER_ID}" --region "${REGION}"
deploy_phase 7
if ! grep -q 'SnapshotCopyGrantName is declared but not in effect' "${DEPLOY_LOG}"; then
  echo "FAIL: the update did not report the copy running without its declared grant (go-to-k/cdkd#9007)" >&2
  exit 1
fi
deploy_phase 8
COPY_STATUS=$(copy_status)
if [ "${COPY_STATUS}" != "None" ]; then
  echo "FAIL: snapshot copy is '${COPY_STATUS}' after the template removed DestinationRegion" >&2
  exit 1
fi
deploy_phase 9
COPY_STATUS=$(copy_status)
if [ "${COPY_STATUS}" != "${COPY_WANTED}" ]; then
  echo "FAIL: snapshot copy is '${COPY_STATUS}' after the named steps, expected '${COPY_WANTED}' (go-to-k/cdkd#9007)" >&2
  exit 1
fi
if grep -q 'go-to-k/cdkd#9007' "${DEPLOY_LOG}"; then
  echo "FAIL: the deploy that applied the grant still warns about it (go-to-k/cdkd#9007)" >&2
  exit 1
fi
echo "    OK: turning the copy off and on through the template applied the grant"

echo "==> Step 3: destroy"
destroy_once() {
  aws s3 rm "s3://${LOG_BUCKET}" --recursive --quiet
  set +e
  CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
  DESTROY_RC=$?
  set -e
}
destroy_once
if [ "${DESTROY_RC}" -ne 0 ] && grep -q 'BucketNotEmpty' "${DEPLOY_LOG}"; then
  echo "    destroy hit BucketNotEmpty (a late log object); its log follows, then one retry"
  masked_log 20
  sleep 60
  destroy_once
fi
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  masked_log 60 >&2
  exit 1
fi
echo "    OK: destroy exited 0"

echo "==> Step 4: assert 0 orphans"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "SSM parameter ${ADDR_PARAM} still exists after destroy" aws ssm get-parameter --name "${ADDR_PARAM}" --region "${REGION}"
assert_gone "SSM parameter ${PORT_PARAM} still exists after destroy" aws ssm get-parameter --name "${PORT_PARAM}" --region "${REGION}"
assert_gone "log bucket ${LOG_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${LOG_BUCKET}"
CL_LEFT=$(aws redshift describe-clusters --region "${REGION}" \
  --query "Clusters[?DBName=='cdkddb' && contains(ClusterIdentifier, 'cdkdredshift')] | length(@)" \
  --output text)
if [ "${CL_LEFT}" != "0" ]; then
  echo "FAIL: ${CL_LEFT} Redshift cluster(s) still exist after destroy (orphan)" >&2
  exit 1
fi
aws redshift delete-snapshot-copy-grant --snapshot-copy-grant-name "${COPY_GRANT}" --region "${COPY_REGION}" >/dev/null
echo "    OK: 0 orphans (state + SSM params + log bucket + cluster all gone)"

echo ""
echo "==> redshift-cluster-getatt test passed: GetAtt Endpoint resolved to the real endpoint, the snapshot copy update matched CloudFormation (#8579), a Tags-only update kept removed logging off (#8800), clean destroy 0 orphans"
trap - EXIT INT TERM
