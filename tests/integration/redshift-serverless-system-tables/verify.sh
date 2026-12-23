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

STACK="CdkdRedshiftSystemTablesExample"
REGION="${AWS_REGION:-us-east-1}"
NAMESPACE="cdkd-integ-system-tables"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PUBLISHED=""
KEY_ID=""
DEPLOYED=""
unset CDKD_TEST_PHASE

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }

# The namespace id with underscores: AWS names a namespace-scoped publication after it.
own_namespace() { [[ "$1" =~ ^[0-9a-f]{8}(_[0-9a-f]{4}){3}_[0-9a-f]{12}_sys$ ]]; }
# AWS keeps the published tables after the namespace is gone. PUBLISHED names this run's own.
sweep_published() {
  ( set +eu
    if ! own_namespace "${PUBLISHED}"; then
      echo "teardown sweep refused: '${PUBLISHED}' is no namespace this run published" >&2; exit 1
    fi
    bucket="$(aws s3tables list-table-buckets --region "${REGION}" \
      --query "tableBuckets[?name=='aws-redshift'].arn" --output text)" || return 1
    case "${bucket}" in arn:?*) ;; *) echo "teardown sweep refused: no aws-redshift table bucket" >&2; exit 1 ;; esac
    for table in $(aws s3tables list-tables --region "${REGION}" --table-bucket-arn "${bucket}" \
      --namespace "${PUBLISHED}" --query 'tables[].name' --output text); do
      aws s3tables delete-table --region "${REGION}" --table-bucket-arn "${bucket}" \
        --namespace "${PUBLISHED}" --name "${table}"
    done
    aws s3tables delete-namespace --region "${REGION}" --table-bucket-arn "${bucket}" --namespace "${PUBLISHED}" )
}
expect_swept() {
  local bucket left
  bucket="$(aws s3tables list-table-buckets --region "${REGION}" \
    --query "tableBuckets[?name=='aws-redshift'].arn" --output text)" || return 1
  left="$(aws s3tables list-namespaces --region "${REGION}" --table-bucket-arn "${bucket}" \
    --prefix "${PUBLISHED}" --query 'namespaces[].namespace[0]' --output text)" || return 1
  [ -z "${left}" ] || { echo "FAIL: published tables left in ${left}" >&2; return 1; }
}
cleanup() {
  echo "==> Cleanup"
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws redshift-serverless delete-namespace --namespace-name "${NAMESPACE}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${PUBLISHED}" ]; then sweep_published
  elif [ -n "${DEPLOYED}" ]; then
    echo "WARN: a run that failed early may leave S3 Tables of its namespace in aws-redshift, and its KMS key" >&2
  fi
  aws s3 rm "s3://${STATE_BUCKET:-}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

live() { # usage: live <jq path> -- through Cloud Control: an older AWS CLI leaves the member out
  local props
  props="$(aws cloudcontrol get-resource --type-name AWS::RedshiftServerless::Namespace --identifier "${NAMESPACE}" \
    --region "${REGION}" --query ResourceDescription.Properties --output text)" || return 1
  jq -r "$1" <<<"${props}"
}
deploy() { # usage: deploy <stack phase>
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
expect_live() { # usage: expect_live <phase> <system tables, sorted, or "none"> <log exports, sorted>
  local tables logs
  tables="$(live '(.SystemTableIntegration.SystemTables // ["none"]) | sort | join(" ")')" || return 1
  logs="$(live '(.LogExports // []) | sort | join(" ")')" || return 1
  [ "${tables}" = "$2" ] || { echo "FAIL: $1: publishes '${tables}', expected '$2'" >&2; return 1; }
  [ "${logs}" = "$3" ] || { echo "FAIL: $1: exports '${logs}', expected '$3'" >&2; return 1; }
}
expect_encrypted() { # usage: expect_encrypted <phase> <table>... -- each under the stack's key
  local phase="$1" bucket key table
  shift
  bucket="$(aws s3tables list-table-buckets --region "${REGION}" \
    --query "tableBuckets[?name=='aws-redshift'].arn" --output text)" || return 1
  for table in "$@"; do
    key="$(aws s3tables get-table-encryption --region "${REGION}" --table-bucket-arn "${bucket}" \
      --namespace "${PUBLISHED}" --name "${table}" --query encryptionConfiguration.kmsKeyArn --output text)" || return 1
    [ "${key##*/}" = "${KEY_ID}" ] || { echo "FAIL: ${phase}: ${table} is encrypted with '${key}'" >&2; return 1; }
  done
}
expect_no_drift() { # usage: expect_no_drift <phase> <stack phase>
  CDKD_TEST_PHASE="$2" node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || {
    echo "FAIL: $1: cdkd drift reports drift" >&2; return 1; }
}

echo "==> Phase 1: create a namespace that publishes a system table"
DEPLOYED=1
deploy on
FOUND="$(live '.SystemTableIntegration.S3TableNamespace // ""')"
EXPECTED="$(aws redshift-serverless get-namespace --namespace-name "${NAMESPACE}" --region "${REGION}" \
  --query namespace.namespaceId --output text | tr '-' '_')_sys"
if ! own_namespace "${FOUND}" || [ "${FOUND}" != "${EXPECTED}" ]; then
  echo "FAIL: phase 1: published namespace '${FOUND}', expected '${EXPECTED}'" >&2; exit 1
fi
PUBLISHED="${FOUND}"
KEY_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | \
  jq -r '.resources[] | select(.resourceType == "AWS::KMS::Key") | .physicalId')"
[ -n "${KEY_ID}" ] || { echo "FAIL: phase 1: no key in the state" >&2; exit 1; }
expect_live "phase 1" "sys_query_history" "userlog"
expect_encrypted "phase 1" sys_query_history
expect_no_drift "phase 1" on

echo "==> Phase 2: another property changes while the integration stays"
deploy logs
expect_live "phase 2" "sys_query_history" "connectionlog userlog"

echo "==> Phase 3: the published tables change"
deploy tables
expect_live "phase 3" "sys_query_detail sys_query_history" "connectionlog userlog"
expect_encrypted "phase 3" sys_query_history sys_query_detail

echo "==> Phase 4: the integration is removed beside another change"
deploy off
expect_live "phase 4" "none" "userlog"
expect_no_drift "phase 4" off

echo "==> Phase 5: turned on again, then removed alone"
deploy on
expect_live "phase 5" "sys_query_history" "userlog"
deploy off
expect_live "phase 5 (removed)" "none" "userlog"

echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "namespace ${NAMESPACE} still exists after destroy" \
  aws redshift-serverless get-namespace --namespace-name "${NAMESPACE}" --region "${REGION}"
assert_gone "state file of ${STACK} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
KEY_STATE="$(aws kms describe-key --key-id "${KEY_ID}" --region "${REGION}" --query KeyMetadata.KeyState --output text)"
[ "${KEY_STATE}" = "PendingDeletion" ] || { echo "FAIL: key ${KEY_ID} is ${KEY_STATE} after destroy" >&2; exit 1; }
sweep_published
expect_swept
PUBLISHED=""
DEPLOYED=""

echo ""
echo "[verify] PASS — a Redshift Serverless namespace publishes its system tables and stops when the property is removed"
