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
. ../revert-identity.sh
. ../cr-log-groups.sh
STACK=CdkdS3ConfigurationOrderExample
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?set STATE_BUCKET}"
[ -f "${LOCAL_DIST}" ] || { echo 'Run vp run build first' >&2; exit 1; }
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET="cdkd-s3-configuration-order-${ACCOUNT}-${REGION}"
WORK=$(mktemp -d)
STARTED=no
WRITTEN=no
PROBE="probe-${WORK##*/}"

cleanup() {
  (
    set +eu
    if [ "${WRITTEN:-}" = yes ]; then
      aws s3api delete-object --region "${REGION}" --bucket "${BUCKET}" --key "${PROBE}"
    fi
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
    if [ "${STARTED:-}" = yes ]; then
      (cd "${WORK}" && rm -f before after revert.log)
      rmdir "${WORK}"
    fi
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
cleanup
STARTED=yes

check_lists() {
  local prefix="$1" kind rows expected
  for kind in metrics analytics intelligent-tiering inventory; do
    rows=$(aws s3api "list-bucket-${kind}-configurations" --region "${REGION}" --bucket "${BUCKET}" --output json)
    expected="${prefix}"
    case "${kind}:${prefix}" in
      metrics:v2/) expected='[2024]' ;;
      metrics:hand/) expected='[ 2024 ]' ;;
      analytics:*)
        jq -e '[.AnalyticsConfigurationList[] | [.Id, .StorageClassAnalysis.DataExport.OutputSchemaVersion]] | sort == [["alpha",null],["zulu","V_1"]]' <<<"${rows}" >/dev/null ||
          { echo 'FAIL: expected only zulu to export analytics' >&2; exit 1; }
        ;;
    esac
    jq -e --arg prefix "${expected}" '
      [.[] | arrays | .[] | [.Id, (.Filter.Prefix // .Destination.S3BucketDestination.Prefix)]] | sort ==
        [["alpha","stable/"],["zulu",$prefix]]
    ' <<<"${rows}" >/dev/null || { echo "FAIL: ${kind} expected ${expected} and stable/, got ${rows}" >&2; exit 1; }
  done
}

env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes
check_lists v1/
# A marker in the bucket also detects a delete and re-create under the same name.
aws s3api put-object --region "${REGION}" --bucket "${BUCKET}" --key "${PROBE}" >/dev/null
WRITTEN=yes
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes
check_lists v2/
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
if ! jq -e --arg bucket "${BUCKET}" '.resources.Data | .physicalId == $bucket and .provisionedBy == "sdk" and (.sentUnshownKeys // []) == [] and (.unsettledProperties // []) == []' <<<"${STATE}"; then
  echo 'FAIL: the update failed to confirm all four S3 configurations' >&2
  jq '.resources.Data | {sentUnshownKeys, unsettledProperties}' <<<"${STATE}" >&2
  exit 1
fi

# Exercise pre-fix marks beside the two newly captured lists.
jq '.resources.Data.sentUnshownKeys = ["AnalyticsConfigurations","MetricsConfigurations"]' <<<"${STATE}" |
  aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json

for kind in metrics analytics intelligent-tiering inventory; do
  config=$(aws s3api "get-bucket-${kind}-configuration" --region "${REGION}" --bucket "${BUCKET}" --id zulu --output json |
    jq -ce --arg kind "${kind}" '.[] | if .Destination then .Destination.S3BucketDestination.Prefix = "hand/" elif $kind == "metrics" then .Filter.Prefix = "[ 2024 ]" else .Filter.Prefix = "hand/" end')
  aws s3api "put-bucket-${kind}-configuration" --region "${REGION}" --bucket "${BUCKET}" --id zulu "--${kind}-configuration" "${config}"
done
check_lists hand/
revert_identity_snapshot "${WORK}/before" "${STACK}" Data || exit 1
node "${LOCAL_DIST}" drift "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --revert --yes 2>&1 | tee "${WORK}/revert.log"
revert_identity_verify "${WORK}/before" "${WORK}/after" 1 "${WORK}/revert.log" || exit 1
check_lists v2/
node "${LOCAL_DIST}" drift "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}"
aws s3api head-object --region "${REGION}" --bucket "${BUCKET}" --key "${PROBE}" >/dev/null
aws s3api delete-object --region "${REGION}" --bucket "${BUCKET}" --key "${PROBE}"
WRITTEN=no
node "${LOCAL_DIST}" destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --force
assert_gone "bucket survived destroy" aws s3api head-bucket --region "${REGION}" --bucket "${BUCKET}"
assert_gone "state survived destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
trap - EXIT INT TERM
(cd "${WORK}" && rm -f before after revert.log)
rmdir "${WORK}"
echo "[verify] PASS — S3 kept the bucket and restored all four configuration lists"
