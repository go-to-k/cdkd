#!/usr/bin/env bash
# A bare S3 bucket created in us-east-1 gets its drift baseline right after the
# create, so `cdkd drift` reports versioning and a website enabled out of band
# (go-to-k/cdkd#8569).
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
STACK="CdkdDriftS3FreshBucketBaselineExample"
# us-east-1 only (bin/app.ts): the create's pre-flight is sent there alone.
REGION="us-east-1"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
BUCKET=""
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      if [ -z "${BUCKET}" ]; then
        BUCKET=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors 2>/dev/null |
          jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::S3::Bucket") | .value.physicalId' 2>/dev/null)
      fi
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    # The bucket by the name its record held (versioning on: delete versions too).
    case "${BUCKET}" in
      cdkddrifts3freshbucketbaselineexample-bucket*)
        aws s3 rm "s3://${BUCKET}" --recursive --region "${REGION}" >/dev/null 2>&1
        aws s3api delete-bucket --bucket "${BUCKET}" --region "${REGION}" >/dev/null 2>&1
        ;;
    esac
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
# cdkd drift --json for the stack, its exit code in DRIFT_RC.
DRIFT_RC=0
drift_json() {
  DRIFT_RC=0
  DRIFT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || DRIFT_RC=$?
  jq -e --arg stack "${STACK}" '[.[] | select(.stack == $stack)] | length == 1' <<<"${DRIFT_OUT}" >/dev/null ||
    { echo "FAIL: unreadable drift report (rc ${DRIFT_RC}): ${DRIFT_OUT}" >&2; exit 1; }
}
report() { # jq filter over the stack's report
  jq -r --arg stack "${STACK}" "[.[] | select(.stack == \$stack)][0] | $1" <<<"${DRIFT_OUT}"
}

cleanup
CLEANED_UP=0

echo "==> Deploy the bare bucket"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE=$(state_json)
BUCKET_ID=$(jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::S3::Bucket") | .key' <<<"${STATE}")
BUCKET=$(jq -r --arg id "${BUCKET_ID}" '.resources[$id].physicalId' <<<"${STATE}")
[ -n "${BUCKET_ID}" ] && [ -n "${BUCKET}" ] || { echo "FAIL: no bucket record in state" >&2; exit 1; }
case "${BUCKET}" in
  cdkddrifts3freshbucketbaselineexample-bucket*) ;;
  *) echo "FAIL: unexpected bucket name '${BUCKET}' (cleanup sweeps by this prefix)" >&2; exit 1 ;;
esac
# go-to-k/cdkd#8569: the capture right after the create recorded a baseline.
jq -e --arg id "${BUCKET_ID}" '.resources[$id].observedProperties | type == "object"' <<<"${STATE}" >/dev/null ||
  { echo "FAIL: the freshly created bucket has no observedProperties (#8569)" >&2; exit 1; }
jq -e --arg id "${BUCKET_ID}" '.resources[$id].observedCaptureMissed == null' <<<"${STATE}" >/dev/null ||
  { echo "FAIL: the bucket's record carries observedCaptureMissed (#8569)" >&2; exit 1; }
echo "    OK: the bucket's record holds an observed baseline"
drift_json
[ "${DRIFT_RC}" = 0 ] && [ "$(report '.drifted | length')" = 0 ] && [ "$(report '.notCompared | length')" = 0 ] ||
  { echo "FAIL: drift after deploy is not clean (rc ${DRIFT_RC}): ${DRIFT_OUT}" >&2; exit 1; }
echo "    OK: drift clean after deploy"

echo "==> Enable versioning and a website out of band: drift reports both"
aws s3api put-bucket-versioning --bucket "${BUCKET}" --region "${REGION}" \
  --versioning-configuration Status=Enabled
aws s3api put-bucket-website --bucket "${BUCKET}" --region "${REGION}" \
  --website-configuration '{"IndexDocument":{"Suffix":"index.html"}}'
[ "$(aws s3api get-bucket-versioning --bucket "${BUCKET}" --region "${REGION}" --query Status --output text)" = Enabled ] ||
  { echo "FAIL: the out-of-band versioning did not land" >&2; exit 1; }
drift_json
[ "${DRIFT_RC}" = 1 ] || { echo "FAIL: drift exit ${DRIFT_RC}, expected 1: ${DRIFT_OUT}" >&2; exit 1; }
[ "$(report '[.drifted[].logicalId] | join(",")')" = "${BUCKET_ID}" ] ||
  { echo "FAIL: drift did not report ${BUCKET_ID}: ${DRIFT_OUT}" >&2; exit 1; }
PATHS=$(report '[.drifted[].changes[].path] | join("\n")')
for key in VersioningConfiguration WebsiteConfiguration; do
  grep -q "^${key}" <<<"${PATHS}" ||
    { echo "FAIL: drift did not report ${key}: ${DRIFT_OUT}" >&2; exit 1; }
done
echo "    OK: drift reported VersioningConfiguration and WebsiteConfiguration"

echo "==> Destroy and verify the bucket and state are gone"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "bucket ${BUCKET} still exists" aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: a fresh bare bucket got its drift baseline and out-of-band versioning and website were reported, clean destroy (#8569)"
