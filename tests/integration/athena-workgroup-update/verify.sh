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

STACK="CdkdAthenaWorkgroupUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
WG="${STACK}-wg"
BARE_WG="${STACK}-bare"
CR="${STACK}-cr"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

RESULTS_BUCKET=""

sweep_log_groups() {
  for lg in $(aws logs describe-log-groups \
    --log-group-name-prefix "/aws/lambda/${STACK}" --region "${REGION}" \
    --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws athena delete-work-group --work-group "${WG}" --recursive-delete-option --region "${REGION}" >/dev/null 2>&1 || true
  aws athena delete-work-group --work-group "${BARE_WG}" --recursive-delete-option --region "${REGION}" >/dev/null 2>&1 || true
  aws batch delete-consumable-resource --consumable-resource "${CR}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${RESULTS_BUCKET}" ]; then
    aws s3 rb "s3://${RESULTS_BUCKET}" --force >/dev/null 2>&1 || true
  fi
  sweep_log_groups
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

wg_field() { # usage: wg_field <jmespath under WorkGroup>
  aws athena get-work-group --work-group "${WG}" --region "${REGION}" \
    --query "WorkGroup.$1" --output text
}

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
WG_ARN="arn:aws:athena:${REGION}:${ACCOUNT}:workgroup/${WG}"
wg_tag() { # usage: wg_tag <key>  -> its value, or None
  aws athena list-tags-for-resource --resource-arn "${WG_ARN}" --region "${REGION}" \
    --query "Tags[?Key=='$1'].Value | [0]" --output text
}

echo "==> Phase 1: Deploy (base configuration, no EngineVersion declared)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_ENGINE \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RESULTS_BUCKET="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -r '.outputs.ResultsBucketName // empty')"
[ -n "${RESULTS_BUCKET}" ] || { echo "FAIL: no ResultsBucketName output in state" >&2; exit 1; }
WG_BY="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
  | jq -r '[.resources[] | select(.resourceType == "AWS::Athena::WorkGroup") | .provisionedBy // "<absent>"] | first // "<none>"')"
[ "${WG_BY}" = "cc-api" ] || { echo "FAIL: premise: the workgroup is provisioned by '${WG_BY}', not Cloud Control (the #6561 route)" >&2; exit 1; }

OUT_LOC=$(wg_field 'Configuration.ResultConfiguration.OutputLocation')
CUTOFF=$(wg_field 'Configuration.BytesScannedCutoffPerQuery')
ENFORCE=$(wg_field 'Configuration.EnforceWorkGroupConfiguration')
[ "${OUT_LOC}" = "s3://${RESULTS_BUCKET}/results/" ] || { echo "FAIL: base OutputLocation is '${OUT_LOC}'" >&2; exit 1; }
[ "${CUTOFF}" = "10000000" ] || { echo "FAIL: base BytesScannedCutoffPerQuery is '${CUTOFF}'" >&2; exit 1; }
[ "${ENFORCE}" = "True" ] || { echo "FAIL: base EnforceWorkGroupConfiguration is '${ENFORCE}'" >&2; exit 1; }
SELECTED=$(wg_field 'Configuration.EngineVersion.SelectedEngineVersion')
EFFECTIVE=$(wg_field 'Configuration.EngineVersion.EffectiveEngineVersion')
CREATED=$(wg_field 'CreationTime')
case "${EFFECTIVE}" in
  "" | None) echo "FAIL: premise: AWS holds no EffectiveEngineVersion (got '${EFFECTIVE}')" >&2; exit 1 ;;
esac
echo "    OK: base workgroup (EngineVersion ${SELECTED} / ${EFFECTIVE}, created ${CREATED})"

echo "==> Phase 1b: a rollback of a description change leaves an undeclared setting alone (#9288)"
bare_field() { # usage: bare_field <jmespath under WorkGroup>
  aws athena get-work-group --work-group "${BARE_WG}" --region "${REGION}" --query "WorkGroup.$1" --output text
}
METRICS_BEFORE="$(bare_field 'Configuration.PublishCloudWatchMetricsEnabled')"
[ "${METRICS_BEFORE}" = "False" ] || { echo "FAIL: Phase 1b: premise: AWS holds PublishCloudWatchMetricsEnabled '${METRICS_BEFORE}' after the create, want False" >&2; exit 1; }
P1B_LOG="$(mktemp)"
P1B_RC=0
env -u CDKD_TEST_UPDATE -u CDKD_TEST_ENGINE CDKD_TEST_FAIL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose </dev/null >"${P1B_LOG}" 2>&1 || P1B_RC=$?
[ "${P1B_RC}" -ne 0 ] || { tail -40 "${P1B_LOG}" >&2; echo "FAIL: Phase 1b: the deploy succeeded, expected the queue to fail it" >&2; exit 1; }
P1B_PATCHES="$(grep -cE 'Generated [0-9]+ patch operations for BareWorkGroup:' "${P1B_LOG}" || true)"
[ "${P1B_PATCHES}" = "2" ] || { cat "${P1B_LOG}" >&2; echo "FAIL: Phase 1b: premise: ${P1B_PATCHES} updates of BareWorkGroup, want the deploy's and the rollback's" >&2; exit 1; }
[ "$(bare_field 'Description')" = "cdkd bare" ] || { echo "FAIL: Phase 1b: the rollback left Description '$(bare_field 'Description')'" >&2; exit 1; }
METRICS_AFTER="$(bare_field 'Configuration.PublishCloudWatchMetricsEnabled')"
[ "${METRICS_AFTER}" = "False" ] || { cat "${P1B_LOG}" >&2; echo "FAIL: Phase 1b: the rollback changed PublishCloudWatchMetricsEnabled to '${METRICS_AFTER}', which the template never declared (#9288)" >&2; exit 1; }
rm -f "${P1B_LOG}"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_ENGINE \
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: the rollback restored the description alone and drift is clean"

echo "==> Phase 2: UPDATE (configuration, description, tags) -- the #6561 refused patch"
env -u CDKD_TEST_ENGINE CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

OUT_LOC=$(wg_field 'Configuration.ResultConfiguration.OutputLocation')
CUTOFF=$(wg_field 'Configuration.BytesScannedCutoffPerQuery')
ENFORCE=$(wg_field 'Configuration.EnforceWorkGroupConfiguration')
DESC=$(wg_field 'Description')
[ "${OUT_LOC}" = "s3://${RESULTS_BUCKET}/results-v2/" ] || { echo "FAIL: updated OutputLocation is '${OUT_LOC}'" >&2; exit 1; }
[ "${CUTOFF}" = "20000000" ] || { echo "FAIL: updated BytesScannedCutoffPerQuery is '${CUTOFF}'" >&2; exit 1; }
[ "${ENFORCE}" = "False" ] || { echo "FAIL: updated EnforceWorkGroupConfiguration is '${ENFORCE}'" >&2; exit 1; }
[ "${DESC}" = "cdkd athena workgroup update (updated)" ] || { echo "FAIL: updated Description is '${DESC}'" >&2; exit 1; }
[ "$(wg_tag phase)" = "updated" ] || { echo "FAIL: tag phase is '$(wg_tag phase)'" >&2; exit 1; }
[ "$(wg_tag added)" = "yes" ] || { echo "FAIL: tag added is '$(wg_tag added)'" >&2; exit 1; }
echo "    OK: the configuration, description and tags reached AWS"

AFTER_SELECTED=$(wg_field 'Configuration.EngineVersion.SelectedEngineVersion')
AFTER_EFFECTIVE=$(wg_field 'Configuration.EngineVersion.EffectiveEngineVersion')
[ "${AFTER_SELECTED}" = "${SELECTED}" ] && [ "${AFTER_EFFECTIVE}" = "${EFFECTIVE}" ] || {
  echo "FAIL: EngineVersion changed across the update (${SELECTED} / ${EFFECTIVE} -> ${AFTER_SELECTED} / ${AFTER_EFFECTIVE}); the template never declared it" >&2
  exit 1
}
[ "$(wg_field 'CreationTime')" = "${CREATED}" ] || { echo "FAIL: the workgroup was replaced (CreationTime changed)" >&2; exit 1; }
echo "    OK: EngineVersion intact, updated in place"

echo "==> Phase 2b: UPDATE (cutoff) with DescribeType failing -- the read-only snapshot answers (#8009)"
UNREACHABLE_CFN="http://127.0.0.1:9"
P2B_LOG="$(mktemp)"
LOOKUP_8009="Failed to resolve read-only properties for AWS::Athena::WorkGroup via cloudformation:DescribeType"
SNAPSHOT_8009="Using cdkd's bundled read-only snapshot for AWS::Athena::WorkGroup"
expect_2b_log() { # usage: expect_2b_log <fixed string> <what>
  grep -qF -- "$1" "${P2B_LOG}" || { cat "${P2B_LOG}" >&2; echo "FAIL: Phase 2b: $2 (missing: $1)" >&2; exit 1; }
}
if AWS_ENDPOINT_URL_CLOUDFORMATION="${UNREACHABLE_CFN}" aws cloudformation describe-type --type RESOURCE \
    --type-name AWS::Athena::WorkGroup --region "${REGION}" --query TypeName --output text >/dev/null 2>&1; then
  echo "FAIL: Phase 2b: DescribeType succeeded through ${UNREACHABLE_CFN} — the override is not honored" >&2
  exit 1
fi
P2B_RC=0
env -u CDKD_TEST_ENGINE CDKD_TEST_UPDATE=true CDKD_TEST_CUTOFF_BUMP=true \
  AWS_ENDPOINT_URL_CLOUDFORMATION="${UNREACHABLE_CFN}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose </dev/null >"${P2B_LOG}" 2>&1 || P2B_RC=$?
[ "${P2B_RC}" -eq 0 ] || { cat "${P2B_LOG}" >&2; echo "FAIL: Phase 2b: the deploy exited ${P2B_RC}, want 0" >&2; exit 1; }
expect_2b_log "${LOOKUP_8009}" "the read-only lookup did not fail"
expect_2b_log "${SNAPSHOT_8009}" "the failed lookup did not answer from the read-only snapshot"
if grep -qF "cannot be updated" "${P2B_LOG}"; then
  cat "${P2B_LOG}" >&2; echo "FAIL: Phase 2b: Cloud Control refused a read-only property" >&2; exit 1
fi
CUTOFF=$(wg_field 'Configuration.BytesScannedCutoffPerQuery')
[ "${CUTOFF}" = "30000000" ] || { echo "FAIL: Phase 2b: BytesScannedCutoffPerQuery is '${CUTOFF}'" >&2; exit 1; }
AFTER_SELECTED=$(wg_field 'Configuration.EngineVersion.SelectedEngineVersion')
AFTER_EFFECTIVE=$(wg_field 'Configuration.EngineVersion.EffectiveEngineVersion')
[ "${AFTER_SELECTED}" = "${SELECTED}" ] && [ "${AFTER_EFFECTIVE}" = "${EFFECTIVE}" ] || {
  echo "FAIL: Phase 2b: EngineVersion changed (${SELECTED} / ${EFFECTIVE} -> ${AFTER_SELECTED} / ${AFTER_EFFECTIVE})" >&2
  exit 1
}
[ "$(wg_field 'CreationTime')" = "${CREATED}" ] || { echo "FAIL: Phase 2b: the workgroup was replaced (CreationTime changed)" >&2; exit 1; }
SHORT_PIN="q7z"
[ "$(wg_field 'Description')" = "${SHORT_PIN}" ] || { echo "FAIL: Phase 2b: premise: the NoEcho Pin did not reach Description on AWS" >&2; exit 1; }
P2B_ATTRS="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c '.resources.WorkGroup.attributes')"
[ "$(jq -r '.Description // "<absent>"' <<<"${P2B_ATTRS}")" = "***" ] || { echo "FAIL: Phase 2b: the recorded Description attribute is not masked" >&2; exit 1; }
# Other masks also hide a NoEcho Description, so a plain sent property proves this one ran.
P2B_CUTOFF="$(jq -r '.WorkGroupConfiguration.BytesScannedCutoffPerQuery // "<absent>" | tostring' <<<"${P2B_ATTRS}")"
[ "${P2B_CUTOFF}" = "***" ] || { echo "FAIL: Phase 2b: the recorded attributes hold the sent cutoff as '${P2B_CUTOFF}', want it masked" >&2; exit 1; }
P2B_ENGINE="$(jq -r '.WorkGroupConfiguration.EngineVersion.EffectiveEngineVersion // "<absent>"' <<<"${P2B_ATTRS}")"
[ "${P2B_ENGINE}" = "${EFFECTIVE}" ] || { echo "FAIL: Phase 2b: the read-only EffectiveEngineVersion attribute is recorded as '${P2B_ENGINE}', want '${EFFECTIVE}'" >&2; exit 1; }
rm -f "${P2B_LOG}"
echo "    OK: updated in place from the snapshot, EngineVersion intact, the short NoEcho value masked"

echo "==> Phase 3: UPDATE (the template declares EngineVersion)"
CDKD_TEST_UPDATE=true CDKD_TEST_ENGINE=declare \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

SELECTED=$(wg_field 'Configuration.EngineVersion.SelectedEngineVersion')
[ "${SELECTED}" = "Athena engine version 3" ] || { echo "FAIL: declared SelectedEngineVersion is '${SELECTED}'" >&2; exit 1; }
echo "    OK: declared EngineVersion reached AWS (${SELECTED})"

echo "==> Phase 4: UPDATE (the template removes EngineVersion) -- the #6561 removed-block patch"
env -u CDKD_TEST_ENGINE CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

SELECTED=$(wg_field 'Configuration.EngineVersion.SelectedEngineVersion')
EFFECTIVE=$(wg_field 'Configuration.EngineVersion.EffectiveEngineVersion')
[ "${SELECTED}" = "AUTO" ] || { echo "FAIL: SelectedEngineVersion after removal is '${SELECTED}' (CloudFormation resets it to AUTO)" >&2; exit 1; }
case "${EFFECTIVE}" in
  "" | None) echo "FAIL: EffectiveEngineVersion is gone after removal (got '${EFFECTIVE}')" >&2; exit 1 ;;
esac
[ "$(wg_field 'CreationTime')" = "${CREATED}" ] || { echo "FAIL: the workgroup was replaced (CreationTime changed)" >&2; exit 1; }
echo "    OK: EngineVersion removed in place (${SELECTED} / ${EFFECTIVE})"

echo "==> Phase 4b: UPDATE (description only) -- the unchanged WorkGroupConfiguration stays out (#8485)"
P4B_LOG="$(mktemp)"
P4B_RC=0
env -u CDKD_TEST_ENGINE CDKD_TEST_UPDATE=true CDKD_TEST_DESC_BUMP=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose </dev/null >"${P4B_LOG}" 2>&1 || P4B_RC=$?
[ "${P4B_RC}" -eq 0 ] || { cat "${P4B_LOG}" >&2; echo "FAIL: Phase 4b: the deploy exited ${P4B_RC}, want 0" >&2; exit 1; }
P4B_PATCH=$(grep -E 'Generated [0-9]+ patch operations for WorkGroup:' "${P4B_LOG}" || true)
[ -n "${P4B_PATCH}" ] || { cat "${P4B_LOG}" >&2; echo "FAIL: Phase 4b: no 'Generated N patch operations for WorkGroup' line" >&2; exit 1; }
case "${P4B_PATCH}" in
  *'"/Description"'*) ;;
  *) echo "${P4B_PATCH}" >&2; echo "FAIL: Phase 4b: the patch does not write /Description" >&2; exit 1 ;;
esac
case "${P4B_PATCH}" in
  *WorkGroupConfiguration*) echo "${P4B_PATCH}" >&2; echo "FAIL: Phase 4b: the unchanged WorkGroupConfiguration was re-sent" >&2; exit 1 ;;
esac
rm -f "${P4B_LOG}"
[ "$(wg_field 'Description')" = "cdkd athena workgroup update (description only)" ] \
  || { echo "FAIL: Phase 4b: Description is '$(wg_field 'Description')'" >&2; exit 1; }
[ "$(wg_field 'Configuration.ResultConfiguration.OutputLocation')" = "s3://${RESULTS_BUCKET}/results-v2/" ] \
  || { echo "FAIL: Phase 4b: OutputLocation is '$(wg_field 'Configuration.ResultConfiguration.OutputLocation')'" >&2; exit 1; }
[ "$(wg_field 'Configuration.BytesScannedCutoffPerQuery')" = "20000000" ] \
  || { echo "FAIL: Phase 4b: BytesScannedCutoffPerQuery is '$(wg_field 'Configuration.BytesScannedCutoffPerQuery')'" >&2; exit 1; }
[ "$(wg_field 'Configuration.EnforceWorkGroupConfiguration')" = "False" ] \
  || { echo "FAIL: Phase 4b: EnforceWorkGroupConfiguration is '$(wg_field 'Configuration.EnforceWorkGroupConfiguration')'" >&2; exit 1; }
[ "$(wg_field 'Configuration.EngineVersion.SelectedEngineVersion')" = "AUTO" ] \
  || { echo "FAIL: Phase 4b: SelectedEngineVersion is '$(wg_field 'Configuration.EngineVersion.SelectedEngineVersion')'" >&2; exit 1; }
echo "    OK: description changed alone; the configuration was left out and AWS kept it"

echo "==> Phase 4c: a workgroup and a consumable resource made by hand under the recorded names survive the destroy (#8926)"
wg_recorded_time() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.WorkGroup.attributes.CreationTime // empty'
}
cr_recorded_time() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Consumable.attributes.CreatedAt | select(type == "number")'
}
cr_live() { # prints how many live consumable resources hold the name
  aws batch list-consumable-resources --region "${REGION}" \
    --query "length(consumableResources[?consumableResourceName=='${CR}'])" --output json
}
CR_RECORDED_TIME="$(cr_recorded_time)"
[ -n "${CR_RECORDED_TIME}" ] || { echo "FAIL: Phase 4c: premise: the state records no numeric CreatedAt for Consumable" >&2; exit 1; }
aws batch delete-consumable-resource --consumable-resource "${CR}" --region "${REGION}"
aws batch create-consumable-resource --consumable-resource-name "${CR}" --resource-type REPLENISHABLE --total-quantity 1 --region "${REGION}" >/dev/null
RECORDED_TIME="$(wg_recorded_time)"
[ -n "${RECORDED_TIME}" ] || { echo "FAIL: Phase 4c: premise: the state records no CreationTime for WorkGroup" >&2; exit 1; }
aws athena delete-work-group --work-group "${WG}" --recursive-delete-option --region "${REGION}"
aws athena create-work-group --name "${WG}" --region "${REGION}"
P4C_LOG="$(mktemp)"
P4C_RC=0
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${P4C_LOG}" 2>&1 || P4C_RC=$?
[ "${P4C_RC}" -ne 0 ] || { tail -40 "${P4C_LOG}" >&2; echo "FAIL: Phase 4c: the destroy succeeded, expected a refusal" >&2; exit 1; }
grep -q "its CreationTime differs from the recorded one" "${P4C_LOG}" \
  || { tail -40 "${P4C_LOG}" >&2; echo "FAIL: Phase 4c: the destroy failed without naming the CreationTime" >&2; exit 1; }
grep -q "its CreatedAt differs from the recorded one" "${P4C_LOG}" \
  || { tail -40 "${P4C_LOG}" >&2; echo "FAIL: Phase 4c: the destroy failed without naming the CreatedAt" >&2; exit 1; }
[ "$(cr_live)" = "1" ] || { echo "FAIL: Phase 4c: the hand-made consumable resource did not survive the destroy" >&2; exit 1; }
[ "$(cr_recorded_time)" = "${CR_RECORDED_TIME}" ] || { echo "FAIL: Phase 4c: the refused destroy did not keep the consumable resource's record" >&2; exit 1; }
[ "$(wg_field 'Name')" = "${WG}" ] || { echo "FAIL: Phase 4c: the hand-made workgroup did not survive the destroy" >&2; exit 1; }
[ "$(wg_recorded_time)" = "${RECORDED_TIME}" ] || { echo "FAIL: Phase 4c: the refused destroy did not keep the record" >&2; exit 1; }
rm -f "${P4C_LOG}"
echo "    OK: the hand-made workgroup and consumable resource and both records are kept"
# The destroy below finds both recorded resources gone.
aws batch delete-consumable-resource --consumable-resource "${CR}" --region "${REGION}"
aws athena delete-work-group --work-group "${WG}" --recursive-delete-option --region "${REGION}"

echo "==> Phase 5: Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "workgroup ${WG} still exists after destroy" aws athena get-work-group --work-group "${WG}" --region "${REGION}"
assert_gone "workgroup ${BARE_WG} still exists after destroy" aws athena get-work-group --work-group "${BARE_WG}" --region "${REGION}"
echo "    OK: workgroups gone"
[ "$(cr_live)" = "0" ] || { echo "FAIL: consumable resource ${CR} still exists after destroy" >&2; exit 1; }
echo "    OK: consumable resource gone"
assert_gone "bucket ${RESULTS_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${RESULTS_BUCKET}" --region "${REGION}"
echo "    OK: results bucket gone"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
sweep_log_groups
echo "    OK: lambda log groups swept"

echo "[verify] PASS -- Athena workgroup configuration updated in place, EngineVersion intact, declared then removed, clean destroy"
