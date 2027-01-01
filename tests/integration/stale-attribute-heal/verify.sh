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

STACK="CdkdStaleAttributeHealExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PARAM_NAME="/cdkd-test/stale-attribute-heal/param"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${SYNTH_DIR:-}" ] && rm -rf "${SYNTH_DIR}"
  [ -n "${DIFF_ERR_FILE:-}" ] && rm -f "${DIFF_ERR_FILE}"
  # Also delete by physical name: state destroy may fail on a damaged record and leak the
  # parameter.
  aws ssm delete-parameter --name "${PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

read_state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --quiet
}

# VersionId makes this a write detector: a byte-identical rewrite must still be caught.
state_object_identity() {
  local identity
  identity=$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
    --query '[VersionId, ETag]' --output text) || return 1
  case "${identity}" in
    None*|null*|"")
      echo "FAIL: the state object has no VersionId (${identity}) - the state bucket must be versioned for the no-write assertions" >&2
      return 1
      ;;
  esac
  printf '%s\n' "${identity}"
}

param_revision() {
  aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" \
    --query 'Parameter.[Version, LastModifiedDate]' --output text
}

echo "==> Premise: v1 vs v2 differ ONLY by the ParamArn output"
SYNTH_DIR=$(mktemp -d)
if ! env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" synth --region "${REGION}" --output "${SYNTH_DIR}/v1" >/dev/null 2>&1; then
  echo "FAIL: cdkd synth (v1) failed" >&2
  exit 1
fi
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" synth --region "${REGION}" --output "${SYNTH_DIR}/v2" >/dev/null 2>&1; then
  echo "FAIL: cdkd synth (v2) failed" >&2
  exit 1
fi
T1="${SYNTH_DIR}/v1/${STACK}.template.json"
T2="${SYNTH_DIR}/v2/${STACK}.template.json"
PARAM_ID=$(jq -r '[.Resources | to_entries[] | select(.value.Type == "AWS::SSM::Parameter") | .key] | if length == 1 then .[0] else error("expected exactly one AWS::SSM::Parameter") end' "${T2}")
# AWS::CDK::Metadata is excluded: its Analytics blob changes when the CfnOutput is added.
if [ "$(jq -S -c '.Resources | with_entries(select(.value.Type != "AWS::CDK::Metadata"))' "${T1}")" != \
     "$(jq -S -c '.Resources | with_entries(select(.value.Type != "AWS::CDK::Metadata"))' "${T2}")" ]; then
  echo "FAIL: the resources differ between v1 and v2 — phase 4 would not be the no-change deploy under test" >&2
  exit 1
fi
if [ "$(jq -c '(.Outputs // {}) | keys' "${T1}")" != '[]' ]; then
  echo "FAIL: v1 declares outputs: $(jq -c '(.Outputs // {}) | keys' "${T1}")" >&2
  exit 1
fi
if [ "$(jq -c '(.Outputs // {}) | keys' "${T2}")" != '["ParamArn"]' ]; then
  echo "FAIL: v2 must declare exactly the ParamArn output: $(jq -c '(.Outputs // {}) | keys' "${T2}")" >&2
  exit 1
fi
if [ "$(jq -c '.Outputs.ParamArn.Value' "${T2}")" != "{\"Fn::GetAtt\":[\"${PARAM_ID}\",\"Arn\"]}" ]; then
  echo "FAIL: v2's ParamArn output is not a bare Fn::GetAtt on the parameter's Arn: $(jq -c '.Outputs.ParamArn' "${T2}")" >&2
  exit 1
fi
rm -rf "${SYNTH_DIR}"
SYNTH_DIR=""
echo "    OK: parameter logical id ${PARAM_ID}"

echo "==> Phase 1: deploy v1 (no reference to the Arn)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

REAL_ARN=$(aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" --query 'Parameter.ARN' --output text)
case "${REAL_ARN}" in
  arn:*:ssm:"${REGION}":*:parameter/cdkd-test/stale-attribute-heal/param) ;;
  *)
    echo "FAIL: AWS reported an unexpected ARN for ${PARAM_NAME}: ${REAL_ARN}" >&2
    exit 1
    ;;
esac
STATE_1=$(read_state)
RECORDED_ARN_1=$(jq -r --arg id "${PARAM_ID}" '.resources[$id].attributes.Arn // "<absent>"' <<<"${STATE_1}")
if [ "${RECORDED_ARN_1}" != "${REAL_ARN}" ]; then
  echo "FAIL: this binary did not record the parameter's Arn at create (got ${RECORDED_ARN_1}, AWS says ${REAL_ARN}) — the strip below would reproduce nothing" >&2
  exit 1
fi
ATTRS_KEPT_1=$(jq -S -c --arg id "${PARAM_ID}" '.resources[$id].attributes | del(.Arn)' <<<"${STATE_1}")
PROPS_1=$(jq -S -c --arg id "${PARAM_ID}" '.resources[$id].properties' <<<"${STATE_1}")
PHYSICAL_1=$(jq -r --arg id "${PARAM_ID}" '.resources[$id].physicalId' <<<"${STATE_1}")
REVISION_1=$(param_revision)
echo "    OK: record holds ${REAL_ARN}; parameter revision: ${REVISION_1}"

echo "==> Phase 2: strip attributes.Arn out of band (a record a pre-#1824 binary wrote)"
STRIPPED=$(jq -c --arg id "${PARAM_ID}" 'del(.resources[$id].attributes.Arn)' <<<"${STATE_1}")
if [ "$(jq -r --arg id "${PARAM_ID}" '.resources[$id].attributes | has("Arn")' <<<"${STRIPPED}")" != "false" ]; then
  echo "FAIL: could not strip attributes.Arn from the state document" >&2
  exit 1
fi
printf '%s' "${STRIPPED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet
if [ "$(read_state | jq -r --arg id "${PARAM_ID}" '.resources[$id].attributes | has("Arn")')" != "false" ]; then
  echo "FAIL: the stripped state document did not land in S3" >&2
  exit 1
fi
echo "    OK: the record no longer holds Arn"

echo "==> Phase 3: cdkd diff of v2 writes no state"
IDENTITY_BEFORE_DIFF=$(state_object_identity)
# stderr is kept apart so a warning cannot land between a report row and the value under it.
DIFF_ERR_FILE=$(mktemp diff-stderr.XXXXXX)
set +e
DIFF_OUT=$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>"${DIFF_ERR_FILE}")
DIFF_RC=$?
set -e
DIFF_ERR=$(cat "${DIFF_ERR_FILE}")
rm -f "${DIFF_ERR_FILE}"
DIFF_ERR_FILE=""
if [ "${DIFF_RC}" -ne 0 ]; then
  echo "FAIL: cdkd diff exited ${DIFF_RC}" >&2
  echo "${DIFF_OUT}" >&2
  echo "${DIFF_ERR}" >&2
  exit 1
fi
IDENTITY_AFTER_DIFF=$(state_object_identity)
if [ "${IDENTITY_AFTER_DIFF}" != "${IDENTITY_BEFORE_DIFF}" ]; then
  echo "FAIL: cdkd diff WROTE state (object identity ${IDENTITY_BEFORE_DIFF} -> ${IDENTITY_AFTER_DIFF})" >&2
  exit 1
fi
if [ "$(read_state | jq -r --arg id "${PARAM_ID}" '.resources[$id].attributes | has("Arn")')" != "false" ]; then
  echo "FAIL: the record gained Arn during cdkd diff" >&2
  exit 1
fi
echo "    OK: state object identity unchanged (${IDENTITY_AFTER_DIFF})"
if ! grep -qF -- "[+] ParamArn" <<<"${DIFF_OUT}"; then
  echo "FAIL: cdkd diff did not preview the ParamArn output as an addition" >&2
  echo "${DIFF_OUT}" >&2
  echo "${DIFF_ERR}" >&2
  exit 1
fi
PARAM_ARN_ROW_VALUE=$(awk '/\[\+\] ParamArn$/ { getline; sub(/^ +/, ""); print; exit }' <<<"${DIFF_OUT}")
if [ "${PARAM_ARN_ROW_VALUE}" != "new: \"${REAL_ARN}\"" ]; then
  echo "FAIL: cdkd diff previewed ParamArn as '${PARAM_ARN_ROW_VALUE}', not the ARN AWS reports (${REAL_ARN}) — it did not re-read the stale record" >&2
  echo "${DIFF_OUT}" >&2
  echo "${DIFF_ERR}" >&2
  exit 1
fi
echo "    OK: the diff previews ParamArn = ${REAL_ARN} without writing it"

echo "==> Phase 4: deploy v2 (adds ONLY the output) over the stale record"
set +e
DEPLOY_2=$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
DEPLOY_2_RC=$?
set -e
echo "${DEPLOY_2}"
if [ "${DEPLOY_2_RC}" -ne 0 ]; then
  echo "FAIL: the deploy over the stale record exited ${DEPLOY_2_RC} (pre-#1852: the *Arn shape refusal)" >&2
  exit 1
fi
if grep -qF "Cannot resolve Fn::GetAtt" <<<"${DEPLOY_2}"; then
  echo "FAIL: the deploy exited 0 but still refused the Fn::GetAtt (the output was skipped, not resolved)" >&2
  exit 1
fi
if ! grep -qF "Persisted Outputs-only change (no resource diff)." <<<"${DEPLOY_2}" ||
   ! grep -qF "Output keys (including export aliases): 1 added, 0 changed, 0 removed." <<<"${DEPLOY_2}" ||
   grep -qF "Stack is up to date." <<<"${DEPLOY_2}"; then
  echo "FAIL: the v2 deploy did not report the healed output as its only change" >&2
  exit 1
fi

STATE_2=$(read_state)
OUTPUT_2=$(jq -r '.outputs.ParamArn // "<absent>"' <<<"${STATE_2}")
if [ "${OUTPUT_2}" != "${REAL_ARN}" ]; then
  echo "FAIL: the ParamArn output is ${OUTPUT_2}, expected the ARN AWS reports (${REAL_ARN})" >&2
  exit 1
fi
RECORDED_ARN_2=$(jq -r --arg id "${PARAM_ID}" '.resources[$id].attributes.Arn // "<absent>"' <<<"${STATE_2}")
if [ "${RECORDED_ARN_2}" != "${REAL_ARN}" ]; then
  echo "FAIL: the state record was not healed (attributes.Arn is ${RECORDED_ARN_2}, expected ${REAL_ARN})" >&2
  exit 1
fi
ATTRS_KEPT_2=$(jq -S -c --arg id "${PARAM_ID}" '.resources[$id].attributes | del(.Arn)' <<<"${STATE_2}")
if [ "${ATTRS_KEPT_2}" != "${ATTRS_KEPT_1}" ]; then
  echo "FAIL: the heal changed the record's other attributes (${ATTRS_KEPT_1} -> ${ATTRS_KEPT_2})" >&2
  exit 1
fi
PROPS_2=$(jq -S -c --arg id "${PARAM_ID}" '.resources[$id].properties' <<<"${STATE_2}")
PHYSICAL_2=$(jq -r --arg id "${PARAM_ID}" '.resources[$id].physicalId' <<<"${STATE_2}")
if [ "${PROPS_2}" != "${PROPS_1}" ] || [ "${PHYSICAL_2}" != "${PHYSICAL_1}" ]; then
  echo "FAIL: the heal touched properties / physicalId (${PROPS_1} / ${PHYSICAL_1} -> ${PROPS_2} / ${PHYSICAL_2})" >&2
  exit 1
fi
REVISION_2=$(param_revision)
if [ "${REVISION_2}" != "${REVISION_1}" ]; then
  echo "FAIL: the parameter was written during the heal deploy (revision ${REVISION_1} -> ${REVISION_2})" >&2
  exit 1
fi
echo "    OK: output + record healed to ${REAL_ARN}; parameter untouched"

echo "==> Phase 5: no-change re-deploy of v2 writes nothing more"
IDENTITY_BEFORE_REDEPLOY=$(state_object_identity)
set +e
DEPLOY_3=$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
DEPLOY_3_RC=$?
set -e
if [ "${DEPLOY_3_RC}" -ne 0 ] || ! grep -qF "No changes detected" <<<"${DEPLOY_3}" ||
   grep -qF "No resource changes." <<<"${DEPLOY_3}"; then
  echo "FAIL: the re-deploy did not take the no-change path (rc=${DEPLOY_3_RC})" >&2
  echo "${DEPLOY_3}" >&2
  exit 1
fi
IDENTITY_AFTER_REDEPLOY=$(state_object_identity)
if [ "${IDENTITY_AFTER_REDEPLOY}" != "${IDENTITY_BEFORE_REDEPLOY}" ]; then
  echo "FAIL: the re-deploy wrote state again although the record was already healed (${IDENTITY_BEFORE_REDEPLOY} -> ${IDENTITY_AFTER_REDEPLOY})" >&2
  exit 1
fi
echo "    OK: nothing re-written"

echo "==> Phase 6: destroy"
set +e
DESTROY_OUT=$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)
DESTROY_RC=$?
set -e
echo "${DESTROY_OUT}"
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  exit 1
fi

assert_gone "SSM parameter ${PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "PASS: stale-attribute-heal"
