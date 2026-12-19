#!/usr/bin/env bash
# verify.sh — cdkd Cloud Control update patches beside read-back spellings,
# declared read-only values and undeclared read-only members AWS holds
# (go-to-k/cdkd#8046, go-to-k/cdkd#8048, go-to-k/cdkd#8073).
#
# Phases:
#   1. Deploy: an EventBusPolicy in the Action / Principal / Condition form, an
#      AppSync function whose code is an S3 asset, and a CloudFront function
#      declaring the read-only FunctionMetadata.FunctionARN, and a Lightsail
#      instance with an attached disk under Hardware.Disks. Assert each
#      reached AWS and capture the AppSync function id, CloudFront ARN and
#      Lightsail instance ARN.
#   2. Re-deploy with CDKD_TEST_UPDATE=true: the policy's condition value
#      changes (#8046), the AppSync code changes (#8046) and the CloudFront
#      FunctionMetadata is removed (#8048), and the Lightsail disk element
#      gains SizeInGb (#8073: the Hardware op must carry the live read-only
#      CpuCount / RamSizeInGb). Before the fixes this deploy failed on each
#      (#8073 only while the live read was throttled). Assert it exits 0, the
#      condition and code reached AWS, and every resource was updated in place.
#   2b. Change the AppSync function's code out of band, then
#      `cdkd drift --revert` (#8659: the revert sent the read-back `Code`
#      beside the grafted write-only `CodeS3Location` and was refused). Assert
#      it exits 0 and the v2 code is back. Then change only the description
#      out of band and revert again (the template's CodeS3Location is sent
#      and the read-back Code removed); assert the declared description is
#      back and the v2 code stays.
#   3. Destroy + assert every resource and the state file are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail
export AWS_PAGER=""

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

STACK="CdkdCcPatchReadBackPathsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
BUS_NAME="cdkd-integ-ccpatch-bus"
STATEMENT_ID="cdkd-integ-ccpatch-apc"
API_NAME="cdkd-integ-ccpatch-api"
CF_FN_NAME="cdkd-integ-ccpatch-cffn"
LS_INSTANCE="cdkd-integ-ccpatch-ls-i"
LS_DISK="cdkd-integ-ccpatch-ls-d"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The AppSync API has no deterministic id: list by its exact name.
api_ids_by_name() {
  aws appsync list-graphql-apis --region "${REGION}" \
    --query "graphqlApis[?name=='${API_NAME}'].apiId" --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws events remove-permission --statement-id "${STATEMENT_ID}" --event-bus-name "${BUS_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-event-bus --name "${BUS_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  # Scope guard: the listing filters on the exact API name, which cannot be empty.
  case "${API_NAME}" in
    cdkd-integ-ccpatch?*)
      for id in $(api_ids_by_name 2>/dev/null); do
        aws appsync delete-graphql-api --api-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "WARN: teardown sweep refused: unexpected API name '${API_NAME}'" >&2
      ;;
  esac
  local etag
  etag="$(aws cloudfront describe-function --name "${CF_FN_NAME}" --query ETag --output text 2>/dev/null)"
  if [ -n "${etag}" ] && [ "${etag}" != "None" ]; then
    aws cloudfront delete-function --name "${CF_FN_NAME}" --if-match "${etag}" >/dev/null 2>&1 || true
  fi
  # The instance first: an attached disk cannot be deleted. Deletion is
  # asynchronous, so the disk delete is retried while the detach settles.
  aws lightsail delete-instance --instance-name "${LS_INSTANCE}" --force-delete-add-ons --region "${REGION}" >/dev/null 2>&1 || true
  local i out
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    out="$(aws lightsail delete-disk --disk-name "${LS_DISK}" --force-delete-add-ons --region "${REGION}" 2>&1)" && break
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && break
    sleep 10
  done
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

bus_policy() {
  aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}" --query Policy --output text
}
appsync_code() { # usage: appsync_code <api-id> <function-id>
  aws appsync get-function --api-id "$1" --function-id "$2" --region "${REGION}" \
    --query functionConfiguration.code --output text
}
ls_instance() { # the arn, then the attached data disk's path and state
  aws lightsail get-instance --instance-name "${LS_INSTANCE}" --region "${REGION}" \
    --query "[instance.arn, instance.hardware.disks[?name=='${LS_DISK}'].[path, attachmentState] | [0]]" \
    --output json | tr -d ' \n'
}
cf_fn_arn() {
  aws cloudfront describe-function --name "${CF_FN_NAME}" --stage DEVELOPMENT \
    --query FunctionSummary.FunctionMetadata.FunctionARN --output text
}

# --- Phase 1: deploy --------------------------------------------------------
echo "==> Phase 1: deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"

POLICY_P1="$(bus_policy)"
if ! grep -qF 'o-abcdefghij' <<<"${POLICY_P1}" || ! grep -qF 'events:PutEvents' <<<"${POLICY_P1}"; then
  echo "FAIL: Phase 1 bus policy lacks the declared condition / action: ${POLICY_P1}" >&2
  exit 1
fi
API_ID="$(api_ids_by_name)"
case "${API_ID}" in
  '' | *[[:space:]]*) echo "FAIL: expected exactly one AppSync API named ${API_NAME}, got '${API_ID}'" >&2; exit 1 ;;
esac
FN_ID="$(aws appsync list-functions --api-id "${API_ID}" --region "${REGION}" \
  --query "functions[?name=='ccpatchfn'].functionId" --output text)"
[ -n "${FN_ID}" ] && [ "${FN_ID}" != "None" ] || { echo "FAIL: AppSync function ccpatchfn not found after Phase 1" >&2; exit 1; }
CODE_P1="$(appsync_code "${API_ID}" "${FN_ID}")"
grep -qF 'ccpatch-v1' <<<"${CODE_P1}" || { echo "FAIL: Phase 1 AppSync code is not the v1 asset: ${CODE_P1}" >&2; exit 1; }
CF_ARN_P1="$(cf_fn_arn)"
case "${CF_ARN_P1}" in
  arn:*:function/${CF_FN_NAME}) ;;
  *) echo "FAIL: CloudFront function ${CF_FN_NAME} not found after Phase 1: '${CF_ARN_P1}'" >&2; exit 1 ;;
esac

LS_P1="$(ls_instance)"
case "${LS_P1}" in
  '["arn:'*':Instance/'*'",["/dev/xvdf","attached"]]') ;;
  *) echo "FAIL: Phase 1 Lightsail instance ${LS_INSTANCE} lacks ${LS_DISK} attached at /dev/xvdf: '${LS_P1}'" >&2; exit 1 ;;
esac

# --- Phase 2: the updates Cloud Control used to refuse ----------------------
echo "==> Phase 2: re-deploy (condition value, AppSync code, FunctionMetadata removed)"
P2_LOG="$(mktemp)"
P2_RC=0
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${P2_LOG}" 2>&1 || P2_RC=$?
cat "${P2_LOG}"
if [ "${P2_RC}" -ne 0 ]; then
  echo "FAIL: Phase 2 deploy exited ${P2_RC} (#8046: 'A Statement parameter can't be combined' / 'Cannot set both the Code and the CodeS3Location'; #8048 / #8073: 'readOnlyProperties ... cannot be updated')" >&2
  exit 1
fi

POLICY_P2="$(bus_policy)"
if ! grep -qF 'o-bcdefghijk' <<<"${POLICY_P2}" || grep -qF 'o-abcdefghij' <<<"${POLICY_P2}"; then
  echo "FAIL: #8046: the bus policy condition did not move to the new org id: ${POLICY_P2}" >&2
  exit 1
fi
grep -qF 'events:PutEvents' <<<"${POLICY_P2}" || { echo "FAIL: #8046: the bus policy lost its action: ${POLICY_P2}" >&2; exit 1; }
[ "$(api_ids_by_name)" = "${API_ID}" ] || { echo "FAIL: the AppSync API was replaced in Phase 2" >&2; exit 1; }
CODE_P2="$(appsync_code "${API_ID}" "${FN_ID}")"
grep -qF 'ccpatch-v2' <<<"${CODE_P2}" || { echo "FAIL: #8046: the AppSync function (id ${FN_ID}, in place) does not run the v2 code: ${CODE_P2}" >&2; exit 1; }
CF_ARN_P2="$(cf_fn_arn)"
[ "${CF_ARN_P2}" = "${CF_ARN_P1}" ] || { echo "FAIL: #8048: CloudFront function changed identity: '${CF_ARN_P1}' -> '${CF_ARN_P2}'" >&2; exit 1; }
# CloudFormation's outcome for the SizeInGb member: the instance updated in
# place, the disk still attached where it was.
LS_P2="$(ls_instance)"
[ "${LS_P2}" = "${LS_P1}" ] || { echo "FAIL: #8073: the Lightsail instance or its disk changed: '${LS_P1}' -> '${LS_P2}'" >&2; exit 1; }
P2_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${P2_LOG}")"
rm -f "${P2_LOG}"
grep -qE 'LsInstance .*updated' <<<"${P2_PLAIN}" || { echo "FAIL: #8073: Phase 2 did not update LsInstance (the SizeInGb change never reached the Hardware op)" >&2; exit 1; }

# --- Phase 2b: drift --revert of the AppSync code (#8659) -------------------
# The revert's desired bag is the read-back baseline, which holds the inline
# `Code`, with the template's write-only `CodeS3Location` grafted back. Before
# #8659 both were sent and Cloud Control refused: "Cannot set both the Code and
# the CodeS3Location.".
echo "==> Phase 2b: change the AppSync code out of band, then drift --revert"
aws appsync update-function --api-id "${API_ID}" --function-id "${FN_ID}" --name ccpatchfn \
  --data-source-name ccpatchnone --runtime name=APPSYNC_JS,runtimeVersion=1.0.0 \
  --code $'// ccpatch-oob\nexport function request(ctx) { return {}; }\nexport function response(ctx) { return ctx.result; }\n' \
  --description cdkd-ccpatch \
  --region "${REGION}" >/dev/null
grep -qF 'ccpatch-oob' <<<"$(appsync_code "${API_ID}" "${FN_ID}")" || { echo "FAIL: the out-of-band AppSync code change did not land" >&2; exit 1; }
REVERT_LOG="$(mktemp)"
REVERT_RC=0
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${REVERT_LOG}" 2>&1 || REVERT_RC=$?
cat "${REVERT_LOG}"
rm -f "${REVERT_LOG}"
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL: #8659: drift --revert exited ${REVERT_RC} ('Cannot set both the Code and the CodeS3Location.')" >&2; exit 1; }
CODE_P2B="$(appsync_code "${API_ID}" "${FN_ID}")"
if ! grep -qF 'ccpatch-v2' <<<"${CODE_P2B}" || grep -qF 'ccpatch-oob' <<<"${CODE_P2B}"; then
  echo "FAIL: #8659: drift --revert did not restore the v2 code: ${CODE_P2B}" >&2
  exit 1
fi
# The other arm: a drift that leaves the code alone (a description), so the
# revert sends the template's CodeS3Location and removes the read-back Code.
aws appsync update-function --api-id "${API_ID}" --function-id "${FN_ID}" --name ccpatchfn \
  --data-source-name ccpatchnone --runtime name=APPSYNC_JS,runtimeVersion=1.0.0 \
  --code "${CODE_P2B}" --description cdkd-ccpatch-oob --region "${REGION}" >/dev/null
REVERT_RC=0
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" || REVERT_RC=$?
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL: #8659: drift --revert of the description exited ${REVERT_RC} ('Cannot set both the Code and the CodeS3Location.')" >&2; exit 1; }
DESC_P2B="$(aws appsync get-function --api-id "${API_ID}" --function-id "${FN_ID}" --region "${REGION}" \
  --query functionConfiguration.description --output text)"
[ "${DESC_P2B}" = "cdkd-ccpatch" ] || { echo "FAIL: #8659: drift --revert did not restore the declared description: '${DESC_P2B}'" >&2; exit 1; }
grep -qF 'ccpatch-v2' <<<"$(appsync_code "${API_ID}" "${FN_ID}")" || { echo "FAIL: #8659: the description revert lost the v2 code" >&2; exit 1; }

# --- Phase 3: destroy -------------------------------------------------------
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "event bus ${BUS_NAME} still exists after destroy" aws events describe-event-bus --name "${BUS_NAME}" --region "${REGION}"
assert_gone "AppSync API ${API_ID} still exists after destroy" aws appsync get-graphql-api --api-id "${API_ID}" --region "${REGION}"
assert_gone "CloudFront function ${CF_FN_NAME} still exists after destroy" aws cloudfront describe-function --name "${CF_FN_NAME}"
assert_gone "Lightsail instance ${LS_INSTANCE} still exists after destroy" aws lightsail get-instance --instance-name "${LS_INSTANCE}" --region "${REGION}"
assert_gone "Lightsail disk ${LS_DISK} still exists after destroy" aws lightsail get-disk --disk-name "${LS_DISK}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "[verify] PASS — an EventBusPolicy in the Action/Principal/Condition form and an AppSync function on an S3 code asset update in place (#8046), and a declared read-only CloudFront FunctionMetadata is removed without an AWS refusal (#8048), and a Lightsail instance's Hardware op carries the live read-only CpuCount / RamSizeInGb (#8073), and drift --revert restores out-of-band AppSync code (#8659)"
