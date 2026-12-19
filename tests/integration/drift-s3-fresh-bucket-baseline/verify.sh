#!/usr/bin/env bash
# A bare S3 bucket created in us-east-1 gets its drift baseline right after the
# create, so `cdkd drift` reports versioning and a website enabled out of band
# (go-to-k/cdkd#8569). A `--no-rollback` deploy that fails after creating a
# bare bucket keeps it marked, so `cdkd drift` reports it as not compared
# rather than clean (go-to-k/cdkd#8575). The fixed redeploy that refreshes the
# missing baselines keeps a declared value AWS lost out of band reported, and
# `drift --revert` restores it (go-to-k/cdkd#8661).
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
# go-to-k/cdkd#8575: the --no-rollback stack (a bucket, then a refused queue).
STACK2="CdkdDriftS3NoRollbackBaseline"
STATE_KEY2="cdkd/${STACK2}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
BUCKET=""
BUCKET2=""
QUEUE2=""
CLEANED_UP=0
# The queue URL STACK2's state records for KeptQueue, empty when none.
recorded_queue() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY2}" - --region "${REGION}" --only-show-errors 2>/dev/null |
    jq -r '.resources.KeptQueue.physicalId // empty' 2>/dev/null
}
# The bucket name a stack's state records, empty when none.
recorded_bucket() { # state key
  aws s3 cp "s3://${STATE_BUCKET}/$1" - --region "${REGION}" --only-show-errors 2>/dev/null |
    jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::S3::Bucket") | .value.physicalId' 2>/dev/null
}
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      [ -n "${BUCKET}" ] || BUCKET=$(recorded_bucket "${STATE_KEY}")
      [ -n "${BUCKET2}" ] || BUCKET2=$(recorded_bucket "${STATE_KEY2}")
      [ -n "${QUEUE2}" ] || QUEUE2=$(recorded_queue)
      for s in "${STACK}" "${STACK2}"; do
        node "${LOCAL_DIST}" state destroy "${s}" \
          --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
      done
    fi
    # Each bucket by the name its record held (versioning on: delete versions too).
    for b in "${BUCKET}" "${BUCKET2}"; do
      case "${b}" in
        cdkddrifts3freshbucketbaselineexample-bucket* | cdkddrifts3norollbackbaseline-bucket*)
          aws s3 rm "s3://${b}" --recursive --region "${REGION}" >/dev/null 2>&1
          aws s3api delete-bucket --bucket "${b}" --region "${REGION}" >/dev/null 2>&1
          ;;
      esac
    done
    case "${QUEUE2}" in
      https://sqs.*/CdkdDriftS3NoRollbackBaseline* | https://sqs.*/cdkddrifts3norollbackbaseline*)
        aws sqs delete-queue --queue-url "${QUEUE2}" --region "${REGION}" >/dev/null 2>&1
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
# cdkd drift --json for a stack (default STACK), its exit code in DRIFT_RC.
DRIFT_RC=0
DRIFT_STACK="${STACK}"
drift_json() { # [stack]
  DRIFT_STACK="${1:-${STACK}}"
  DRIFT_RC=0
  DRIFT_OUT=$(node "${LOCAL_DIST}" drift "${DRIFT_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || DRIFT_RC=$?
  jq -e --arg stack "${DRIFT_STACK}" '[.[] | select(.stack == $stack)] | length == 1' <<<"${DRIFT_OUT}" >/dev/null ||
    { echo "FAIL: unreadable drift report (rc ${DRIFT_RC}): ${DRIFT_OUT}" >&2; exit 1; }
}
report() { # jq filter over the last drift_json stack's report
  jq -r --arg stack "${DRIFT_STACK}" "[.[] | select(.stack == \$stack)][0] | $1" <<<"${DRIFT_OUT}"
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

echo "==> A --no-rollback deploy fails after creating a bare bucket: drift reports it not compared (#8575)"
DEPLOY2_RC=0
DEPLOY2_OUT=$(node "${LOCAL_DIST}" deploy "${STACK2}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --yes --no-rollback 2>&1) || DEPLOY2_RC=$?
[ "${DEPLOY2_RC}" != 0 ] ||
  { echo "FAIL: the --no-rollback deploy succeeded; its queue was meant to be refused: ${DEPLOY2_OUT}" >&2; exit 1; }
grep -q 'RefusedQueue' <<<"${DEPLOY2_OUT}" ||
  { echo "FAIL: the --no-rollback deploy failed elsewhere than the refused queue: ${DEPLOY2_OUT}" >&2; exit 1; }
STATE2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY2}" - --region "${REGION}" --only-show-errors)
BUCKET2_ID=$(jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::S3::Bucket") | .key' <<<"${STATE2}")
BUCKET2=$(jq -r --arg id "${BUCKET2_ID}" '.resources[$id].physicalId' <<<"${STATE2}")
[ -n "${BUCKET2_ID}" ] && [ -n "${BUCKET2}" ] || { echo "FAIL: the failed deploy kept no bucket record: ${STATE2}" >&2; exit 1; }
case "${BUCKET2}" in
  cdkddrifts3norollbackbaseline-bucket*) ;;
  *) echo "FAIL: unexpected bucket name '${BUCKET2}' (cleanup sweeps by this prefix)" >&2; exit 1 ;;
esac
# The failed deploy never drained its capture: the record carries the marker.
jq -e --arg id "${BUCKET2_ID}" '.resources[$id].observedProperties == null and .resources[$id].observedCaptureMissed == true' \
  <<<"${STATE2}" >/dev/null ||
  { echo "FAIL: the failed deploy's bucket record is not marked observedCaptureMissed (#8575): $(jq -c --arg id "${BUCKET2_ID}" '.resources[$id]' <<<"${STATE2}")" >&2; exit 1; }
echo "    OK: the failed deploy kept the bucket marked, with no baseline"
aws s3api put-bucket-versioning --bucket "${BUCKET2}" --region "${REGION}" \
  --versioning-configuration Status=Enabled
drift_json "${STACK2}"
[ "${DRIFT_RC}" = 2 ] || { echo "FAIL: drift exit ${DRIFT_RC}, expected 2 (not compared): ${DRIFT_OUT}" >&2; exit 1; }
[ "$(report '.drifted | length')" = 0 ] ||
  { echo "FAIL: drift reported drift on a template-only comparison: ${DRIFT_OUT}" >&2; exit 1; }
[ "$(jq -r --arg stack "${STACK2}" --arg id "${BUCKET2_ID}" '[.[] | select(.stack == $stack)][0].notCompared[] | select(.logicalId == $id) | .cause' <<<"${DRIFT_OUT}")" = captureMissed ] ||
  { echo "FAIL: drift did not report ${BUCKET2_ID} as not compared (captureMissed): ${DRIFT_OUT}" >&2; exit 1; }
echo "    OK: drift reported the failed deploy's bucket as not compared (captureMissed), exit 2"

echo "==> A declared value changed out of band, then the fixed redeploy refreshes the baselines: drift reports it (#8661)"
QUEUE2=$(jq -r '.resources.KeptQueue.physicalId // empty' <<<"${STATE2}")
case "${QUEUE2}" in
  https://sqs.*/CdkdDriftS3NoRollbackBaseline* | https://sqs.*/cdkddrifts3norollbackbaseline*) ;;
  *) echo "FAIL: unexpected KeptQueue URL '${QUEUE2}' (cleanup deletes by this prefix): ${STATE2}" >&2; exit 1 ;;
esac
jq -e '.resources.KeptQueue.observedProperties == null and .resources.KeptQueue.observedCaptureMissed == true' \
  <<<"${STATE2}" >/dev/null ||
  { echo "FAIL: KeptQueue has a baseline before the fixed redeploy, so the refresh is not exercised: $(jq -c '.resources.KeptQueue' <<<"${STATE2}")" >&2; exit 1; }
aws sqs set-queue-attributes --queue-url "${QUEUE2}" --region "${REGION}" --attributes VisibilityTimeout=61
[ "$(aws sqs get-queue-attributes --queue-url "${QUEUE2}" --region "${REGION}" --attribute-names VisibilityTimeout --query Attributes.VisibilityTimeout --output text)" = 61 ] ||
  { echo "FAIL: the out-of-band VisibilityTimeout did not land" >&2; exit 1; }
CDKD_TEST_FIXED=true node "${LOCAL_DIST}" deploy "${STACK2}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY2}" - --region "${REGION}" --only-show-errors)
# The refresh ran: a baseline landed, holding the record's value, not AWS's.
jq -e '.resources.KeptQueue.observedProperties | type == "object"' <<<"${STATE2}" >/dev/null ||
  { echo "FAIL: the fixed redeploy did not refresh KeptQueue's baseline: $(jq -c '.resources.KeptQueue' <<<"${STATE2}")" >&2; exit 1; }
[ "$(jq -r '.resources.KeptQueue.observedProperties.VisibilityTimeout | tostring' <<<"${STATE2}")" = 60 ] ||
  { echo "FAIL: KeptQueue's refreshed baseline holds AWS's VisibilityTimeout, not the record's 60 (#8661): $(jq -c '.resources.KeptQueue.observedProperties' <<<"${STATE2}")" >&2; exit 1; }
drift_json "${STACK2}"
[ "${DRIFT_RC}" = 1 ] || { echo "FAIL: drift exit ${DRIFT_RC}, expected 1 (#8661): ${DRIFT_OUT}" >&2; exit 1; }
[ "$(report '[.drifted[] | select(.logicalId == "KeptQueue") | .changes[].path] | join(",")')" = VisibilityTimeout ] ||
  { echo "FAIL: drift did not report KeptQueue VisibilityTimeout alone (#8661): ${DRIFT_OUT}" >&2; exit 1; }
echo "    OK: drift reported KeptQueue VisibilityTimeout after the refresh"
node "${LOCAL_DIST}" drift "${STACK2}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
[ "$(aws sqs get-queue-attributes --queue-url "${QUEUE2}" --region "${REGION}" --attribute-names VisibilityTimeout --query Attributes.VisibilityTimeout --output text)" = 60 ] ||
  { echo "FAIL: drift --revert did not restore VisibilityTimeout 60" >&2; exit 1; }
drift_json "${STACK2}"
[ "${DRIFT_RC}" = 0 ] && [ "$(report '.drifted | length')" = 0 ] ||
  { echo "FAIL: drift after --revert is not clean (rc ${DRIFT_RC}): ${DRIFT_OUT}" >&2; exit 1; }
echo "    OK: drift --revert restored it, drift clean"
CDKD_TEST_FIXED=true node "${LOCAL_DIST}" destroy "${STACK2}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "bucket ${BUCKET2} still exists" aws s3api head-bucket --bucket "${BUCKET2}" --region "${REGION}"
# SQS takes up to 60 s to delete a queue; a read in that window still answers.
QUEUE_GONE=0
for _ in $(seq 1 18); do
  if gone_probe aws sqs get-queue-attributes --queue-url "${QUEUE2}" --region "${REGION}"; then
    QUEUE_GONE=1
    break
  fi
  sleep 5
done
[ "${QUEUE_GONE}" = 1 ] || { echo "FAIL: queue ${QUEUE2} still exists 90 s after destroy" >&2; exit 1; }
assert_gone "state ${STATE_KEY2} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY2}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: a fresh bare bucket got its drift baseline and out-of-band versioning and website were reported (#8569); a failed --no-rollback deploy's bucket was reported not compared (#8575); the fixed redeploy's refresh kept a declared out-of-band change reported and --revert restored it (#8661); clean destroy"
