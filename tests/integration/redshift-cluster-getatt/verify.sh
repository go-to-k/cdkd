#!/usr/bin/env bash
# verify.sh — AWS::Redshift::Cluster CC-API GetAtt endpoint enrichment
# (failure-seeking).
#
# Redshift Cluster has NO SDK provider → always CC-routed. Pre-fix,
# Fn::GetAtt(<Cluster>, 'Endpoint.Address') fell through the resolver's
# constructAttribute to the physicalId (the cluster id) instead of the real
# *.redshift.amazonaws.com endpoint. This fixture stores that GetAtt into an
# SSM Parameter and asserts the stored value is the real endpoint, not the id.
#
# BSD/macOS-portable (no grep -P, no date -d). Real rc captured. Explicit PASS.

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

STACK="CdkdRedshiftClusterExample"
REGION="${AWS_REGION:-us-east-1}"
ADDR_PARAM="/cdkd-integ/redshift-cluster/endpoint-address"
PORT_PARAM="/cdkd-integ/redshift-cluster/endpoint-port"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t rsc-deploy.XXXXXX)"
CLUSTER_ID="cdkdredshift-getatt"
DEPLOY_STARTED=0
# One bucket name per run, shared by every phase's synth: a concurrent run
# never empties or deletes this one (go-to-k/cdkd#8800).
LOG_BUCKET="cdkd-rs-getatt-logs-$(date +%s)-$(od -An -N4 -tx4 /dev/urandom | tr -d ' \n')"
export CDKD_TEST_LOG_BUCKET="${LOG_BUCKET}"

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

# The verbose log names ARNs; a failure dump masks the account id (12 digits).
masked_log() { tail -n "$1" "${DEPLOY_LOG}" | sed -E 's/[0-9]{12}/<ACCOUNT_ID>/g'; }

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  # Audit logs (step 2c on) would keep the bucket, and so the state, from being
  # destroyed. Only once this run deployed: before that, nothing of this run's is there.
  # The stack name and SSM names are fixed: before this run deployed (a
  # pre-flight abort), they may be another run's, so nothing is touched.
  if [ "${DEPLOY_STARTED}" = "1" ]; then
    aws s3 rm "s3://${LOG_BUCKET}" --recursive --quiet >/dev/null 2>&1 || true
    if [ -x "${LOCAL_DIST}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    fi
    aws ssm delete-parameter --name "${ADDR_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
    aws ssm delete-parameter --name "${PORT_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ "${DEPLOY_STARTED}" = "1" ] && [ -x "${LOCAL_DIST}" ]; then
    # A late log object can refill the bucket and fail the destroy above. Empty
    # it again and destroy once more: state destroy deletes what remains and
    # drops what is gone. The record is never deleted by hand: it also tracks
    # the VPC, subnets, security group and subnet group (a Redshift ENI can
    # hold them for minutes), and a re-run's destroy needs it to find them.
    aws s3 rm "s3://${LOG_BUCKET}" --recursive --quiet >/dev/null 2>&1 || true
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    if aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      echo "    state record kept: ${STACK} still lists resources; re-run cdkd state destroy ${STACK} --region ${REGION} --state-bucket ${STATE_BUCKET:-} --yes" >&2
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
# Only HeadBucket's explicit 404 counts as absent: otherwise this run would
# empty and delete a bucket it did not create.
set +e
HEAD_OUT=$(aws s3api head-bucket --bucket "${LOG_BUCKET}" 2>&1)
HEAD_RC=$?
set -e
if [ "${HEAD_RC}" -eq 0 ] || ! grep -q '(404)' <<<"${HEAD_OUT}"; then
  echo "FAIL: log bucket ${LOG_BUCKET} exists or its absence is unconfirmed (${HEAD_OUT:-exists}) — clean up first." >&2
  exit 1
fi
# Stale SSM parameters only once every pre-flight check passed.
aws ssm delete-parameter --name "${ADDR_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
aws ssm delete-parameter --name "${PORT_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
DEPLOY_STARTED=1
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  # Surface the actual CREATE-failure reason first — a verbose rollback can
  # push it out of a plain `tail`, forcing a manual diagnostic re-deploy.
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
# The create leaves cross-region snapshot copy OFF under CloudFormation and
# cdkd alike (the handler never enables it at create); CloudFormation's next
# update enables it with the declared region and retention. Pre-fix cdkd's
# update failed with "No S3 bucket has been specified" (the request emptied
# LoggingProperties, so the handler called EnableLogging), and without the
# declared DestinationRegion re-stated the copy stayed off.
COPY_REGION="us-west-2"
[ "${REGION}" = "us-west-2" ] && COPY_REGION="us-east-2"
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
COPY_STATUS=$(aws redshift describe-clusters --cluster-identifier cdkdredshift-getatt --region "${REGION}" \
  --query 'Clusters[0].ClusterSnapshotCopyStatus.[DestinationRegion,RetentionPeriod]' --output text)
echo "    ClusterSnapshotCopyStatus = '${COPY_STATUS}'"
if [ "${COPY_STATUS}" != "$(printf '%s\t%s' "${COPY_REGION}" 2)" ]; then
  echo "FAIL: snapshot copy is '${COPY_STATUS}', expected ${COPY_REGION} with retention 2, as CloudFormation's update leaves it" >&2
  exit 1
fi
LOGGING=$(aws redshift describe-logging-status --cluster-identifier cdkdredshift-getatt --region "${REGION}" \
  --query 'LoggingEnabled' --output text)
if [ "${LOGGING}" != "False" ]; then
  echo "FAIL: audit logging is '${LOGGING}' after the update; the template declares none" >&2
  exit 1
fi
echo "    OK: the update enabled snapshot copy to ${COPY_REGION} (retention 2) and left logging off"

# go-to-k/cdkd#8800: deploy phase $1 of the stack, failing the run on a non-zero exit.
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
# The read model still holds the bucket after the removal. Pre-fix the update
# carried it and the handler turned logging back on; CloudFormation's request
# omits the undeclared key and leaves logging off.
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
# Phase 6 declares the maintenance window; an out-of-band change to it is then
# reverted. The revert's bag comes from the read model, which still holds the
# bucket: pre-fix the revert carried it and the handler turned logging back on.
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

echo "==> Step 3: destroy"
# Redshift wrote audit logs during step 2c; a non-empty bucket cannot be
# deleted. A log object delivered late can refill it: only that refusal
# (BucketNotEmpty) empties the bucket again and retries the destroy once.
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
echo "    OK: 0 orphans (state + SSM params + log bucket + cluster all gone)"

echo ""
echo "==> redshift-cluster-getatt test passed: GetAtt Endpoint resolved to the real endpoint, the snapshot copy update matched CloudFormation (#8579), a Tags-only update kept removed logging off (#8800), clean destroy 0 orphans"
trap - EXIT INT TERM
