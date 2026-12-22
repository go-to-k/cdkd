#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

# The `aws` first-arg guard matters: a forgotten description would hit "command not found", match
# as not-found and pass silently.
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

# S3 HeadBucket can still answer 200 for a few seconds after DeleteBucket, hence the retries.
assert_gone_eventually() { # usage: assert_gone_eventually "<desc>" aws s3api head-bucket ...
  local desc="$1"; shift
  local attempt
  for attempt in $(seq 1 10); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 3
  done
  echo "FAIL: ${desc} (still present after 10 probes over ~30s)" >&2
  exit 1
}

assert_eq() { # usage: assert_eq "<what>" "<expected>" "<actual>"
  if [ "$2" != "$3" ]; then
    echo "FAIL: expected $1 = '$2', got '$3'" >&2
    exit 1
  fi
  echo "  ok: $1 = $2"
}

cd "$(dirname "$0")"

STACK="CdkdS3AnalyticsInventoryExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
SOURCE_BUCKET="cdkd-ai-source-${ACCOUNT_ID}"
REPORT_BUCKET="cdkd-ai-reports-${ACCOUNT_ID}"
REPORT_ARN="arn:aws:s3:::${REPORT_BUCKET}"
EMPTY_BUCKET="cdkd-ai-empty-${ACCOUNT_ID}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws s3api delete-bucket --bucket "${SOURCE_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${REPORT_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3api delete-bucket --bucket "${EMPTY_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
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

echo "==> Phase 1: deploy source bucket with analytics + inventory configurations"
DEPLOY_LOG="$(mktemp)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${DEPLOY_LOG}"
DEPLOY_RC="${PIPESTATUS[0]}"
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: phase 1 deploy exited ${DEPLOY_RC}" >&2
  exit 1
fi

echo "==> Phase 1: assert the ANALYTICS destination reached AWS"
ANALYTICS_P1="$(aws s3api get-bucket-analytics-configuration \
  --bucket "${SOURCE_BUCKET}" --id daily-analytics --region "${REGION}")"
assert_eq "analytics destination bucket" "${REPORT_ARN}" \
  "$(printf '%s' "${ANALYTICS_P1}" | jq -r '.AnalyticsConfiguration.StorageClassAnalysis.DataExport.Destination.S3BucketDestination.Bucket')"
assert_eq "analytics destination format" "CSV" \
  "$(printf '%s' "${ANALYTICS_P1}" | jq -r '.AnalyticsConfiguration.StorageClassAnalysis.DataExport.Destination.S3BucketDestination.Format')"
assert_eq "analytics destination prefix" "analytics-v1/" \
  "$(printf '%s' "${ANALYTICS_P1}" | jq -r '.AnalyticsConfiguration.StorageClassAnalysis.DataExport.Destination.S3BucketDestination.Prefix')"

echo "==> Phase 1: assert the INVENTORY destination reached AWS"
INVENTORY_P1="$(aws s3api get-bucket-inventory-configuration \
  --bucket "${SOURCE_BUCKET}" --id daily-inventory --region "${REGION}")"
assert_eq "inventory destination bucket" "${REPORT_ARN}" \
  "$(printf '%s' "${INVENTORY_P1}" | jq -r '.InventoryConfiguration.Destination.S3BucketDestination.Bucket')"
assert_eq "inventory destination format" "CSV" \
  "$(printf '%s' "${INVENTORY_P1}" | jq -r '.InventoryConfiguration.Destination.S3BucketDestination.Format')"
assert_eq "inventory destination prefix" "inventory-v1/" \
  "$(printf '%s' "${INVENTORY_P1}" | jq -r '.InventoryConfiguration.Destination.S3BucketDestination.Prefix')"

echo "==> Phase 1b: the declared-but-EMPTY lifecycle / CORS collection must ANNOUNCE its skip"
for COLLECTION in "LifecycleConfiguration.Rules" "CorsConfiguration.CorsRules"; do
  if grep -q "AWS::S3::Bucket ${COLLECTION} declares no rules" "${DEPLOY_LOG}"; then
    echo "  ok: the create-path skip of ${COLLECTION} was announced"
  else
    echo "FAIL: the create-path skip of ${COLLECTION} was SILENT (issue #1718 item 1)" >&2
    echo "      deploy log:" >&2
    cat "${DEPLOY_LOG}" >&2
    exit 1
  fi
done

if ! gone_probe aws s3api get-bucket-lifecycle-configuration \
  --bucket "${EMPTY_BUCKET}" --region "${REGION}"; then
  echo "FAIL: ${EMPTY_BUCKET} has a lifecycle configuration; the empty collection was APPLIED" >&2
  exit 1
fi
echo "  ok: no lifecycle configuration was applied"
if ! gone_probe aws s3api get-bucket-cors --bucket "${EMPTY_BUCKET}" --region "${REGION}"; then
  echo "FAIL: ${EMPTY_BUCKET} has a CORS configuration; the empty collection was APPLIED" >&2
  exit 1
fi
echo "  ok: no CORS configuration was applied"

STATE_EMPTY="$(node "${LOCAL_DIST}" state show "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json)"
assert_eq "the empty lifecycle collection is RECORDED (not dropped)" "[]" \
  "$(printf '%s' "${STATE_EMPTY}" \
     | jq -c '.state.resources.EmptyCollectionBucket.properties.LifecycleConfiguration.Rules')"
assert_eq "the empty CORS collection is RECORDED (not dropped)" "[]" \
  "$(printf '%s' "${STATE_EMPTY}" \
     | jq -c '.state.resources.EmptyCollectionBucket.properties.CorsConfiguration.CorsRules')"

echo "==> Phase 2a: re-deploy with BLANK OutputSchemaVersion / Format values — must be REFUSED before any write"
set +e
REFUSED_LOG="$(CDKD_TEST_UPDATE=malformed-substitute node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
REFUSED_RC=$?
set -e
printf '%s\n' "${REFUSED_LOG}"
if [ "${REFUSED_RC}" -eq 0 ]; then
  echo "FAIL: phase 2a: the blank values deployed (exit 0); issue #3740 refuses them on the template path" >&2
  exit 1
fi
case "${REFUSED_LOG}" in
  *"DataExport.OutputSchemaVersion must be a non-empty string"*"fix the template value"*) ;;
  *)
    echo "FAIL: phase 2a: the deploy failed, but not with the #3740 template-path refusal" >&2
    exit 1
    ;;
esac
assert_eq "recorded analytics OutputSchemaVersion after the refused deploy (unchanged)" "V_1" \
  "$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json \
    | jq -r '.state.resources.SourceBucket.properties.AnalyticsConfigurations[0].StorageClassAnalysis.DataExport.OutputSchemaVersion')" 

echo "==> Phase 2b: fail a valid UPDATE, doctor the journal's previous record with the blanks, then cdkd rollback"
# Doctor the journal after the failed deploy, not state before it, so that deploy's own diff stays
# an ordinary valid update.
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
set +e
CDKD_TEST_UPDATE=updated,inject-fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback
INJECT_RC=$?
set -e
if [ "${INJECT_RC}" -eq 0 ]; then
  echo "FAIL: phase 2b: the inject-fail deploy SUCCEEDED, so there is no journal to roll back" >&2
  exit 1
fi
JOURNAL_FILE="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" "${JOURNAL_FILE}" >/dev/null
DOCTORED_FILE="$(mktemp)"
jq --arg blank '   ' '
  (.segments[].operations[] | select(.logicalId == "SourceBucket" and .changeType == "UPDATE")
    | .previousState.properties) |= (
      .AnalyticsConfigurations[0].StorageClassAnalysis.DataExport.OutputSchemaVersion = $blank
      | .AnalyticsConfigurations[0].StorageClassAnalysis.DataExport.Destination.Format = $blank
      | .InventoryConfigurations[0].Destination.Format = $blank)
' "${JOURNAL_FILE}" > "${DOCTORED_FILE}"
DOCTORED_COUNT="$(jq '[.segments[].operations[] | select(.logicalId == "SourceBucket" and .changeType == "UPDATE")
  | .previousState.properties.InventoryConfigurations[0].Destination.Format | select(. == "   ")] | length' "${DOCTORED_FILE}")"
if [ "${DOCTORED_COUNT}" != "1" ]; then
  echo "FAIL: phase 2b: expected exactly one SourceBucket UPDATE op to doctor in the journal, got ${DOCTORED_COUNT}" >&2
  jq -c '[.segments[].operations[] | {logicalId, changeType}]' "${JOURNAL_FILE}" >&2
  exit 1
fi
aws s3 cp "${DOCTORED_FILE}" "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null
rm -f "${JOURNAL_FILE}" "${DOCTORED_FILE}"

set +e
MALFORMED_LOG="$(node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)"
ROLLBACK_RC=$?
set -e
printf '%s\n' "${MALFORMED_LOG}"
if [ "${ROLLBACK_RC}" -ne 0 ]; then
  echo "FAIL: phase 2b: cdkd rollback exited ${ROLLBACK_RC}" >&2
  exit 1
fi
case "${MALFORMED_LOG}" in
  *"SourceBucket"*) ;;
  *) echo "FAIL: phase 2b: the rollback never touched SourceBucket" >&2; exit 1 ;;
esac

echo "==> Phase 2b: assert each substitution was ANNOUNCED"
# Substituted values equal phase 1's, so only the warning proves the substitution arm ran.
assert_warned() { # usage: assert_warned "<CFn path of the refused field>"
  case "${MALFORMED_LOG}" in
    *"$1 must be a non-empty string"*) echo "  ok: warned about $1" ;;
    *)
      echo "FAIL: no warn-and-substitute warning for $1 — the applier never saw the blank" >&2
      exit 1
      ;;
  esac
}
assert_warned "AWS::S3::Bucket AnalyticsConfigurations[].StorageClassAnalysis.DataExport.OutputSchemaVersion"
assert_warned "AWS::S3::Bucket AnalyticsConfigurations[].StorageClassAnalysis.DataExport.Destination.Format"
assert_warned "AWS::S3::Bucket InventoryConfigurations[].Destination.Format"

echo "==> Phase 2b: assert AWS holds the SUBSTITUTED values"
ANALYTICS_SUB="$(aws s3api get-bucket-analytics-configuration \
  --bucket "${SOURCE_BUCKET}" --id daily-analytics --region "${REGION}")"
assert_eq "analytics OutputSchemaVersion on AWS" "V_1" \
  "$(printf '%s' "${ANALYTICS_SUB}" | jq -r '.AnalyticsConfiguration.StorageClassAnalysis.DataExport.OutputSchemaVersion')"
assert_eq "analytics destination format on AWS" "CSV" \
  "$(printf '%s' "${ANALYTICS_SUB}" | jq -r '.AnalyticsConfiguration.StorageClassAnalysis.DataExport.Destination.S3BucketDestination.Format')"
INVENTORY_SUB="$(aws s3api get-bucket-inventory-configuration \
  --bucket "${SOURCE_BUCKET}" --id daily-inventory --region "${REGION}")"
assert_eq "inventory destination format on AWS" "CSV" \
  "$(printf '%s' "${INVENTORY_SUB}" | jq -r '.InventoryConfiguration.Destination.S3BucketDestination.Format')"

echo "==> Phase 2b: assert the STATE record holds what was SENT, not what was declared"
STATE_SUB="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --json)"
SRC_RES='.state.resources.SourceBucket'
DATA_EXPORT="${SRC_RES}.properties.AnalyticsConfigurations[0].StorageClassAnalysis.DataExport"
OBS_DATA_EXPORT="${SRC_RES}.observedProperties.AnalyticsConfigurations[0].StorageClassAnalysis.DataExport"
INV_DEST="${SRC_RES}.properties.InventoryConfigurations[0].Destination"
assert_eq "recorded analytics OutputSchemaVersion (#1670)" "V_1" \
  "$(printf '%s' "${STATE_SUB}" | jq -r "${DATA_EXPORT}.OutputSchemaVersion")"
assert_eq "recorded analytics destination Format (#1670)" "CSV" \
  "$(printf '%s' "${STATE_SUB}" | jq -r "${DATA_EXPORT}.Destination.Format")"
assert_eq "recorded inventory destination Format (#1670)" "CSV" \
  "$(printf '%s' "${STATE_SUB}" | jq -r "${INV_DEST}.Format")"
assert_eq "recorded analytics destination is the FLATTENED CFn shape" "${REPORT_ARN}" \
  "$(printf '%s' "${STATE_SUB}" | jq -r "${DATA_EXPORT}.Destination.BucketArn")"
assert_eq "recorded analytics destination has no SDK nested wrapper" "null" \
  "$(printf '%s' "${STATE_SUB}" | jq -r "${DATA_EXPORT}.Destination.S3BucketDestination")"
assert_eq "observed analytics destination is the FLATTENED CFn shape" "${REPORT_ARN}" \
  "$(printf '%s' "${STATE_SUB}" | jq -r "${OBS_DATA_EXPORT}.Destination.BucketArn")"
assert_eq "observed analytics destination has no SDK nested wrapper" "null" \
  "$(printf '%s' "${STATE_SUB}" | jq -r "${OBS_DATA_EXPORT}.Destination.S3BucketDestination")"
assert_eq "observed analytics OutputSchemaVersion" "V_1" \
  "$(printf '%s' "${STATE_SUB}" | jq -r "${OBS_DATA_EXPORT}.OutputSchemaVersion")"

echo "==> Phase 3: two consecutive reads must report no difference on the fixed properties"
# Use `cdkd diff`, not `drift`: drift compares two readbacks from the same mapper, so a wrong
# shape agrees with itself.
assert_no_diff_on_configs() { # usage: assert_no_diff_on_configs <run label>
  local label="$1"
  local raw json paths
  raw="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)"
  # `cdkd diff --json` prints INFO progress lines to stdout ahead of the payload.
  json="$(printf '%s\n' "${raw}" | sed -n '/^\[$/,$p')"
  if [ -z "${json}" ]; then
    echo "FAIL: diff ${label} emitted no JSON payload:" >&2
    printf '%s\n' "${raw}" >&2
    exit 1
  fi
  paths="$(printf '%s' "${json}" | jq -r '
    [ .[].changes[]?
      | select(.logicalId == "SourceBucket")
      | .propertyChanges[]?
      | .path
      | select(startswith("AnalyticsConfigurations") or startswith("InventoryConfigurations")) ]
    | join(",")')"
  if [ -n "${paths}" ]; then
    echo "FAIL: diff ${label} still reports the substituted properties as changed: ${paths}" >&2
    printf '%s\n' "${json}" >&2
    exit 1
  fi
  echo "  ok: diff ${label} reports no analytics/inventory difference"
}
assert_no_diff_on_configs "run 1"
assert_no_diff_on_configs "run 2"

echo "==> Phase 3b: a NESTED-spelled record is no longer folded (issue #3602)"
STATE_FLAT="$(mktemp)"
STATE_NESTED="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_FLAT}"
jq '(.resources.SourceBucket.properties.AnalyticsConfigurations[0].StorageClassAnalysis.DataExport.Destination)
      |= { S3BucketDestination: . }' "${STATE_FLAT}" > "${STATE_NESTED}"
assert_eq "the seeded record is NESTED" "${REPORT_ARN}" \
  "$(jq -r '.resources.SourceBucket.properties.AnalyticsConfigurations[0].StorageClassAnalysis.DataExport.Destination.S3BucketDestination.BucketArn' \
     "${STATE_NESTED}")"
assert_eq "the seeded record dropped the flattened spelling" "null" \
  "$(jq -r '.resources.SourceBucket.properties.AnalyticsConfigurations[0].StorageClassAnalysis.DataExport.Destination.BucketArn' \
     "${STATE_NESTED}")"
aws s3 cp "${STATE_NESTED}" "s3://${STATE_BUCKET}/${STATE_KEY}"
NESTED_DIFF=""
if NESTED_DIFF="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)"; then
  echo "FAIL: a nested-spelled record compared EQUAL — the #3602 removal of the" >&2
  echo "      S3BucketDestination fold did not reach the comparator" >&2
  printf '%s\n' "${NESTED_DIFF}" >&2
  exit 1
fi
case "${NESTED_DIFF}" in
  *AnalyticsConfigurations*S3BucketDestination*)
    echo "  ok: the nested-spelled record reports the difference" ;;
  *)
    echo "FAIL: diff exited non-zero but never named the nested destination:" >&2
    printf '%s\n' "${NESTED_DIFF}" >&2
    exit 1
    ;;
esac
aws s3 cp "${STATE_FLAT}" "s3://${STATE_BUCKET}/${STATE_KEY}"
rm -f "${STATE_NESTED}"

echo "==> Phase 3c: the SDK Schedule spelling must converge too (issues #1686 / #1717)"
# Seeded into state: aws-cdk-lib's L1 drops the undeclared `Schedule` member, so no template can
# carry it.
STATE_SDK_SCHEDULE="$(mktemp)"
jq '(.resources.SourceBucket.properties.InventoryConfigurations[0])
      |= (. + { Schedule: { Frequency: .ScheduleFrequency } } | del(.ScheduleFrequency))' \
  "${STATE_FLAT}" > "${STATE_SDK_SCHEDULE}"
assert_eq "the seeded record carries the SDK spelling" "Daily" \
  "$(jq -r '.resources.SourceBucket.properties.InventoryConfigurations[0].Schedule.Frequency' \
     "${STATE_SDK_SCHEDULE}")"
assert_eq "the seeded record dropped the CFn spelling" "null" \
  "$(jq -r '.resources.SourceBucket.properties.InventoryConfigurations[0].ScheduleFrequency' \
     "${STATE_SDK_SCHEDULE}")"
aws s3 cp "${STATE_SDK_SCHEDULE}" "s3://${STATE_BUCKET}/${STATE_KEY}"
if SCHEDULE_DIFF="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)"; then
  echo "  ok: the SDK-spelled schedule compares EQUAL to the CFn-spelled template"
else
  echo "FAIL: the SDK Schedule spelling still reports a difference — the #1717 twin" >&2
  echo "      is not folding both comparison sides" >&2
  printf '%s\n' "${SCHEDULE_DIFF}" >&2
  exit 1
fi
aws s3 cp "${STATE_FLAT}" "s3://${STATE_BUCKET}/${STATE_KEY}"
rm -f "${STATE_SDK_SCHEDULE}"

echo "==> Phase 3d: the twin must NOT blind the comparator to a real change"
STATE_WRONG="$(mktemp)"
jq '(.resources.SourceBucket.properties.AnalyticsConfigurations[0].StorageClassAnalysis.DataExport.Destination)
      |= (. + { BucketArn: "arn:aws:s3:::cdkd-ai-not-the-report-bucket" })' \
  "${STATE_FLAT}" > "${STATE_WRONG}"
assert_eq "the seeded record names a DIFFERENT bucket" \
  "arn:aws:s3:::cdkd-ai-not-the-report-bucket" \
  "$(jq -r '.resources.SourceBucket.properties.AnalyticsConfigurations[0].StorageClassAnalysis.DataExport.Destination.BucketArn' \
     "${STATE_WRONG}")"
aws s3 cp "${STATE_WRONG}" "s3://${STATE_BUCKET}/${STATE_KEY}"
WRONG_DIFF=""
if WRONG_DIFF="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)"; then
  echo "FAIL: a record naming a DIFFERENT destination bucket compared EQUAL — the" >&2
  echo "      canonicalization is folding away real differences" >&2
  printf '%s\n' "${WRONG_DIFF}" >&2
  exit 1
fi
case "${WRONG_DIFF}" in
  *AnalyticsConfigurations*) echo "  ok: a real destination change is still reported" ;;
  *)
    echo "FAIL: diff exited non-zero but never named AnalyticsConfigurations:" >&2
    printf '%s\n' "${WRONG_DIFF}" >&2
    exit 1
    ;;
esac
aws s3 cp "${STATE_FLAT}" "s3://${STATE_BUCKET}/${STATE_KEY}"
rm -f "${STATE_WRONG}"

echo "==> Phase 3e: an UNCHANGED template must redeploy as a no-op (issue #1717)"
REDEPLOY_LOG="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
printf '%s\n' "${REDEPLOY_LOG}"
# `deploy` colorizes its summary counters, so strip ANSI before matching.
REDEPLOY_PLAIN="$(printf '%s' "${REDEPLOY_LOG}" | sed -E 's/\x1b\[[0-9;]*m//g')"
case "${REDEPLOY_PLAIN}" in
  *"No changes detected"*) ;;
  *)
    echo "FAIL: redeploying an unchanged template reported changes (issue #1717)" >&2
    exit 1
    ;;
esac
assert_eq "redeploy created nothing" "  Created: 0" \
  "$(printf '%s' "${REDEPLOY_PLAIN}" | grep -E '^  Created: ' || true)"
assert_eq "redeploy updated nothing" "  Updated: 0" \
  "$(printf '%s' "${REDEPLOY_PLAIN}" | grep -E '^  Updated: ' || true)"
assert_eq "redeploy deleted nothing" "  Deleted: 0" \
  "$(printf '%s' "${REDEPLOY_PLAIN}" | grep -E '^  Deleted: ' || true)"
echo "  ok: the identical template redeploys as a complete no-op"

echo "==> Phase 4: hand-patch the state record malformed, then redeploy the valid template"
STATE_MALFORMED="$(mktemp)"
jq '(.resources.SourceBucket.properties.AnalyticsConfigurations[0].StorageClassAnalysis.DataExport)
      |= (.OutputSchemaVersion = "   " | .Destination.Format = "   ")
    | (.resources.SourceBucket.properties.InventoryConfigurations[0].Destination.Format) = "   "' \
  "${STATE_FLAT}" > "${STATE_MALFORMED}"
aws s3 cp "${STATE_MALFORMED}" "s3://${STATE_BUCKET}/${STATE_KEY}"

env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE_HEALED="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --json)"
assert_eq "healed analytics OutputSchemaVersion" "V_1" \
  "$(printf '%s' "${STATE_HEALED}" | jq -r "${DATA_EXPORT}.OutputSchemaVersion")"
assert_eq "healed analytics destination Format" "CSV" \
  "$(printf '%s' "${STATE_HEALED}" | jq -r "${DATA_EXPORT}.Destination.Format")"
assert_eq "healed inventory destination Format" "CSV" \
  "$(printf '%s' "${STATE_HEALED}" | jq -r "${INV_DEST}.Format")"
rm -f "${STATE_FLAT}" "${STATE_MALFORMED}"

echo "==> Phase 5: re-deploy with changed prefixes + inventory format (UPDATE path)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

echo "==> Phase 5: assert the analytics destination was UPDATED, not dropped"
ANALYTICS_P2="$(aws s3api get-bucket-analytics-configuration \
  --bucket "${SOURCE_BUCKET}" --id daily-analytics --region "${REGION}")"
assert_eq "analytics destination bucket (after update)" "${REPORT_ARN}" \
  "$(printf '%s' "${ANALYTICS_P2}" | jq -r '.AnalyticsConfiguration.StorageClassAnalysis.DataExport.Destination.S3BucketDestination.Bucket')"
assert_eq "analytics destination prefix (after update)" "analytics-v2/" \
  "$(printf '%s' "${ANALYTICS_P2}" | jq -r '.AnalyticsConfiguration.StorageClassAnalysis.DataExport.Destination.S3BucketDestination.Prefix')"

echo "==> Phase 5: assert the inventory destination was UPDATED, not dropped"
INVENTORY_P2="$(aws s3api get-bucket-inventory-configuration \
  --bucket "${SOURCE_BUCKET}" --id daily-inventory --region "${REGION}")"
assert_eq "inventory destination bucket (after update)" "${REPORT_ARN}" \
  "$(printf '%s' "${INVENTORY_P2}" | jq -r '.InventoryConfiguration.Destination.S3BucketDestination.Bucket')"
assert_eq "inventory destination format (after update)" "ORC" \
  "$(printf '%s' "${INVENTORY_P2}" | jq -r '.InventoryConfiguration.Destination.S3BucketDestination.Format')"
assert_eq "inventory destination prefix (after update)" "inventory-v2/" \
  "$(printf '%s' "${INVENTORY_P2}" | jq -r '.InventoryConfiguration.Destination.S3BucketDestination.Prefix')"

echo "==> Phase 5: assert the source bucket was NOT replaced"
SOURCE_ID_P2="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --json | jq -r '.state.resources.SourceBucket.physicalId')"
assert_eq "source bucket physicalId" "${SOURCE_BUCKET}" "${SOURCE_ID_P2}"

echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

echo "==> Phase 6: assert every bucket is gone"
assert_gone_eventually "empty-collection bucket ${EMPTY_BUCKET} still exists after destroy" \
  aws s3api head-bucket --bucket "${EMPTY_BUCKET}" --region "${REGION}"
assert_gone_eventually "source bucket ${SOURCE_BUCKET} still exists after destroy" \
  aws s3api head-bucket --bucket "${SOURCE_BUCKET}" --region "${REGION}"
assert_gone_eventually "report bucket ${REPORT_BUCKET} still exists after destroy" \
  aws s3api head-bucket --bucket "${REPORT_BUCKET}" --region "${REGION}"

echo "==> Phase 6: assert the state file is gone"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

assert_gone "rollback journal ${JOURNAL_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"

echo "PASS: s3-analytics-inventory"
