#!/usr/bin/env bash
# Size any watchdog at 3000s or more.

set -euo pipefail

# Only a not-found error means gone; the `aws` guard stops a shell "command not found" from
# matching it.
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

STACK="CdkdElastiCacheSnapshotArnsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
READER_FN="${STACK}-seed-reader"
READER_LOG_GROUP="/aws/lambda/${READER_FN}"
SEED_KEY="cdkd5635:seed"
SEED_OBJECT="seed/dump.rdb"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK_DIR="$(mktemp -d -t ecsnap.XXXXXX)"
DEPLOY_LOG="${WORK_DIR}/deploy.log"
SEED_BUCKET=""

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

delete_seed_bucket() {
  (
    set +eu
    case "${SEED_BUCKET}" in
      cdkd-integ-5635-seed-[0-9]?*) ;;
      *)
        echo "WARN: teardown sweep refused -- '${SEED_BUCKET}' is not this fixture's seed bucket" >&2
        exit 0
        ;;
    esac
    aws s3 rm "s3://${SEED_BUCKET}" --recursive --region "${REGION}" >/dev/null 2>&1
    aws s3api delete-bucket --bucket "${SEED_BUCKET}" --region "${REGION}" >/dev/null 2>&1
    exit 0
  )
}

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +eu
  # Destroy the stack before the seed. A cluster interrupted while `creating` fails state destroy;
  # delete it by hand.
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" \
      --state-bucket "${STATE_BUCKET:-}" --yes
  fi
  [ -n "${SEED_BUCKET}" ] && delete_seed_bucket
  aws logs delete-log-group --log-group-name "${READER_LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  rm -rf "${WORK_DIR}"
  set -eu
  return "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
case "${ACCOUNT}" in
  [0-9]*) ;;
  *) echo "FAIL: could not read the account id (got '${ACCOUNT}')" >&2; exit 1 ;;
esac
SEED_BUCKET="cdkd-integ-5635-seed-${ACCOUNT}-${REGION}"
SEED_ARN="arn:aws:s3:::${SEED_BUCKET}/${SEED_OBJECT}"
# Unique per run so a stale seed or leftover cluster cannot pass the read-back.
SEED_VALUE="cdkd-5635-$(date -u +%Y%m%d%H%M%S)-$$"

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install

echo "==> Pre-run cleanup"
cleanup
# cleanup removes WORK_DIR, so re-create it.
mkdir -p "${WORK_DIR}"

echo "==> Step 1: seed the RDB file in s3://${SEED_BUCKET}/${SEED_OBJECT}"
if [ "${REGION}" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "${SEED_BUCKET}" --region "${REGION}" >/dev/null
else
  aws s3api create-bucket --bucket "${SEED_BUCKET}" --region "${REGION}" \
    --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
fi
cat > "${WORK_DIR}/policy.json" <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ElastiCacheSnapshotAccess",
      "Effect": "Allow",
      "Principal": { "Service": "${REGION}.elasticache-snapshot.amazonaws.com" },
      "Action": ["s3:GetObject", "s3:ListBucket", "s3:GetBucketAcl"],
      "Resource": ["arn:aws:s3:::${SEED_BUCKET}", "arn:aws:s3:::${SEED_BUCKET}/*"]
    }
  ]
}
EOF
aws s3api put-bucket-policy --bucket "${SEED_BUCKET}" --region "${REGION}" \
  --policy "file://${WORK_DIR}/policy.json"
node make-seed-rdb.mjs "${WORK_DIR}/dump.rdb" "${SEED_KEY}" "${SEED_VALUE}"
aws s3 cp "${WORK_DIR}/dump.rdb" "s3://${SEED_BUCKET}/${SEED_OBJECT}" --region "${REGION}" >/dev/null
echo "    OK: seeded ${SEED_KEY}=${SEED_VALUE}"

echo "==> Step 2: deploy (redis CacheCluster with SnapshotArns + in-VPC seed reader)"
set +e
CDKD_TEST_SEED_RDB_ARN="${SEED_ARN}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  if grep -q 'is restore-failed' "${DEPLOY_LOG}"; then
    echo "      the cluster is restore-failed: SnapshotArns reached AWS, but ElastiCache could not load the seed (bucket policy or RDB format)" >&2
  fi
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: deploy exited 0"

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
CLUSTER_ID=$(jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::ElastiCache::CacheCluster") | .value.physicalId] | first // ""' <<<"${STATE}")
if [ -z "${CLUSTER_ID}" ]; then
  echo "FAIL: no AWS::ElastiCache::CacheCluster record in state" >&2
  exit 1
fi
echo "    cache cluster: ${CLUSTER_ID}"

echo "==> Step 3: routing guard -- the CacheCluster is provisionedBy=sdk"
# An absent provisionedBy is a legacy SDK record; an absent record is not.
PROVISIONED_BY=$(jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::ElastiCache::CacheCluster") | .value.provisionedBy // "sdk"] | first // "<no CacheCluster record>"' <<<"${STATE}")
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: CacheCluster routed via '${PROVISIONED_BY}', expected 'sdk' (SnapshotArns is still SDK-unwired -> Cloud Control, issue #5635)" >&2
  exit 1
fi
echo "    OK: CacheCluster provisionedBy=sdk"

echo "==> Step 4 (LOAD-BEARING): the seeded key is in the cluster"
STATUS=$(aws elasticache describe-cache-clusters --cache-cluster-id "${CLUSTER_ID}" \
  --region "${REGION}" --query 'CacheClusters[0].CacheClusterStatus' --output text)
if [ "${STATUS}" != "available" ]; then
  echo "FAIL: cache cluster ${CLUSTER_ID} is '${STATUS}', expected 'available'" >&2
  exit 1
fi
aws elasticache describe-events --source-type cache-cluster --source-identifier "${CLUSTER_ID}" \
  --duration 120 --region "${REGION}" --query 'Events[].Message' --output text | tr '\t' '\n' | sed 's/^/    event: /' ||
  echo "    (describe-events failed; not asserted)"

REDIS_HOST=$(aws elasticache describe-cache-clusters --cache-cluster-id "${CLUSTER_ID}" \
  --show-cache-node-info --region "${REGION}" \
  --query 'CacheClusters[0].CacheNodes[0].Endpoint.Address' --output text)
REDIS_PORT=$(aws elasticache describe-cache-clusters --cache-cluster-id "${CLUSTER_ID}" \
  --show-cache-node-info --region "${REGION}" \
  --query 'CacheClusters[0].CacheNodes[0].Endpoint.Port' --output text)
case "${REDIS_HOST}" in
  *.cache.amazonaws.com) ;;
  *) echo "FAIL: could not read the cluster endpoint host (got '${REDIS_HOST}')" >&2; exit 1 ;;
esac
case "${REDIS_PORT}" in
  '' | *[!0-9]*) echo "FAIL: could not read the cluster endpoint port (got '${REDIS_PORT}')" >&2; exit 1 ;;
esac
READ_PAYLOAD=$(jq -nc --arg key "${SEED_KEY}" --arg host "${REDIS_HOST}" --argjson port "${REDIS_PORT}" \
  '{key: $key, host: $host, port: $port}')

# cdkd does not wait for Lambda Active, and a VPC function stays Pending for minutes.
READER_STATE=""
for _ in $(seq 1 90); do
  if READER_CFG=$(aws lambda get-function-configuration --function-name "${READER_FN}" \
    --region "${REGION}" --output json); then
    READER_STATE=$(jq -r '.State // ""' <<<"${READER_CFG}")
  else
    READER_CFG='{"State":"<read failed>"}'
    READER_STATE=""
  fi
  [ "${READER_STATE}" = "Active" ] && break
  [ "${READER_STATE}" = "Failed" ] && break
  sleep 10
done
if [ "${READER_STATE}" != "Active" ]; then
  echo "FAIL: seed reader ${READER_FN} is not Active after 15 minutes: $(jq -c '{State, StateReason, StateReasonCode}' <<<"${READER_CFG}")" >&2
  exit 1
fi
echo "    OK: seed reader is Active"

READ_OUT="${WORK_DIR}/read.json"
INVOKE_ERR=""
for attempt in 1 2 3 4 5; do
  rm -f "${READ_OUT}"
  if INVOKE_META=$(aws lambda invoke --function-name "${READER_FN}" --region "${REGION}" \
    --cli-binary-format raw-in-base64-out --payload "${READ_PAYLOAD}" \
    "${READ_OUT}" --output json); then
    INVOKE_ERR=$(jq -r '.FunctionError // ""' <<<"${INVOKE_META}")
  else
    INVOKE_ERR="aws lambda invoke failed"
  fi
  [ -z "${INVOKE_ERR}" ] && break
  echo "    reader attempt ${attempt} failed (${INVOKE_ERR}): $(cat "${READ_OUT}" 2>/dev/null)"
  sleep 15
done
if [ -n "${INVOKE_ERR}" ]; then
  echo "FAIL: the seed reader kept failing (${INVOKE_ERR}): $(cat "${READ_OUT}" 2>/dev/null)" >&2
  exit 1
fi
FOUND=$(jq -r '.found' "${READ_OUT}") || {
  echo "FAIL: the seed reader's output is missing or not JSON: $(cat "${READ_OUT}" 2>/dev/null)" >&2
  exit 1
}
GOT=$(jq -r '.value // ""' "${READ_OUT}")
if [ "${FOUND}" != "true" ]; then
  echo "FAIL: ${SEED_KEY} is absent from the cluster: CreateCacheCluster carried no SnapshotArns (issue #5635)" >&2
  exit 1
fi
if [ "${GOT}" != "${SEED_VALUE}" ]; then
  echo "FAIL: ${SEED_KEY} is '${GOT}', expected this run's '${SEED_VALUE}'" >&2
  exit 1
fi
echo "    OK: ${SEED_KEY}=${GOT} -- the cluster was seeded from SnapshotArns"

echo "==> Step 5: destroy"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: destroy exited 0"

echo "==> Step 6: assert 0 orphans, then delete the seed"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "cache cluster ${CLUSTER_ID} still exists after destroy" aws elasticache describe-cache-clusters --cache-cluster-id "${CLUSTER_ID}" --region "${REGION}"
assert_gone "seed reader ${READER_FN} still exists after destroy" aws lambda get-function --function-name "${READER_FN}" --region "${REGION}"
aws logs delete-log-group --log-group-name "${READER_LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1 || true
delete_seed_bucket
assert_gone "seed bucket ${SEED_BUCKET} still exists" aws s3api head-bucket --bucket "${SEED_BUCKET}" --region "${REGION}"
echo "    OK: 0 orphans (state + cluster + reader + seed bucket gone)"

trap - EXIT INT TERM
rm -rf "${WORK_DIR}"
echo ""
echo "[verify] PASS -- elasticache-snapshot-arns: SnapshotArns sent on the SDK route (provisionedBy=sdk, seeded key read back), clean destroy"
