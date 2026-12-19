#!/usr/bin/env bash
# verify.sh - cdkd S3Vectors::VectorBucket Tags backfill assertion (#609).
#
# Deploys the s3-vectors fixture (now with Tags on the L1 CfnVectorBucket)
# and asserts that the user tags reach AWS via the CreateVectorBucket
# wire path. ListTagsForResource is the read-back call; the assertion
# matches what cdkd's readCurrentState surfaces. Phase 1.9 (issue #6749)
# creates an index outside the stack in its VectorBucket and asserts
# `cdkd destroy` is refused naming it, as CloudFormation refuses it, and that
# the index survives. Phase 1.95 (issue #8667) moves the nameless bucket onto
# Cloud Control, puts an index outside the stack in it, and re-creates it
# (back on the SDK provider) under --force-stateful-recreation: its Cloud Control delete must empty it as
# the SDK delete does (before #8667 the handler refused the non-empty bucket).
#
# Required env vars:
#   STATE_BUCKET - cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   - defaults to us-east-1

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
# PR #8389: VectorLogBucket's autoDeleteObjects handler leaves its Lambda log
# group behind; `cleanup` sweeps it.
. ../cr-log-groups.sh

STACK="S3VectorsStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Issue #6749: the out-of-stack index Phase 1.9 creates, deleted here first
# when a run stops before the phase deletes it, or the destroy below is refused.
OOB_INDEX="cdkd-oob-index-6749"
OOB_INDEX_BUCKET=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${OOB_INDEX_BUCKET}" ]; then
    aws s3vectors delete-index --vector-bucket-name "${OOB_INDEX_BUCKET}" --index-name "${OOB_INDEX}" \
      --region "${REGION}" >/dev/null 2>&1
  fi
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" = "0" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  [ -n "${DEPLOY_LOG:-}" ] && rm -f "${DEPLOY_LOG}"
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

# PR #8389: a vector bucket's logging status as compact JSON, read through the
# repo's own @aws-sdk/client-s3vectors: the AWS CLI has no
# get-vector-bucket-logging verb.
REPO_ROOT="$(cd "${PWD}/../../.." && pwd)"
vector_logging() { # usage: vector_logging <bucket name>
  VB_NAME="$1" REGION="${REGION}" REPO_ROOT="${REPO_ROOT}" node -e '
    const sdk = require(require.resolve("@aws-sdk/client-s3vectors", {
      paths: [process.env.REPO_ROOT],
    }));
    new sdk.S3VectorsClient({ region: process.env.REGION })
      .send(new sdk.GetVectorBucketLoggingCommand({ vectorBucketName: process.env.VB_NAME }))
      .then((r) => console.log(JSON.stringify(r.vectorBucketLoggingStatus ?? null)))
      .catch((e) => {
        console.error(`FAIL: GetVectorBucketLogging ${process.env.VB_NAME}: ${e.name}: ${e.message}`);
        process.exit(1);
      });
  ' || return 1
}
# PR #8389: enable logging out of band (Phase 1.7), through the same SDK.
vector_logging_enable() { # usage: vector_logging_enable <bucket name> <target bucket>
  VB_NAME="$1" LOG_TARGET="$2" REGION="${REGION}" REPO_ROOT="${REPO_ROOT}" node -e '
    const sdk = require(require.resolve("@aws-sdk/client-s3vectors", {
      paths: [process.env.REPO_ROOT],
    }));
    new sdk.S3VectorsClient({ region: process.env.REGION })
      .send(new sdk.PutVectorBucketLoggingCommand({
        vectorBucketName: process.env.VB_NAME,
        vectorBucketLoggingStatus: { loggingEnabled: {
          targetBucket: process.env.LOG_TARGET,
          targetPrefix: "oob/",
          targetObjectKeyFormat: { partitionedPrefix: { partitionDateSource: "EventTime" } },
        } },
      }))
      .catch((e) => {
        console.error(`FAIL: PutVectorBucketLogging ${process.env.VB_NAME}: ${e.name}: ${e.message}`);
        process.exit(1);
      });
  ' || return 1
}
# The expected status for a logging configuration (PR #8389).
expected_logging() { # usage: expected_logging <target bucket> <prefix> <date source>
  jq -cn --arg b "$1" --arg p "$2" --arg d "$3" \
    '{loggingEnabled: {targetBucket: $b, targetPrefix: $p, targetObjectKeyFormat: {partitionedPrefix: {partitionDateSource: $d}}}}'
}
# PR #8389: `cdkd drift --json`'s verdict on the VectorBucket alone: `clean`,
# `drifted` or `not-compared`.
vector_bucket_drift() {
  local report
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
  jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[] | .logicalId] | index("VectorBucket")) as $d |
    ([$r[0].notCompared[] | if type == "object" then .logicalId else . end] | index("VectorBucket")) as $n |
    if $d != null then "drifted" elif $n != null then "not-compared" else "clean" end end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; return 1; }
}

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

# --- Phase 1: deploy --------------------------------------------------
echo "==> Phase 1: deploy with the local binary"
DEPLOY_LOG="$(mktemp -t cdkd-s3-vectors-deploy.XXXXXX)"
# Issue #5309: the fixture's NamelessVectorBucket declares no name. Before the
# fix the provider refused its create, failing this deploy; name that refusal
# instead of leaving only the deploy's exit code.
deploy_rc=0
# --verbose: the refusal check below reads AWS's own text, which cdkd prints
# only with it (#5271).
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes --verbose 2>&1 | tee "${DEPLOY_LOG}" || deploy_rc=$?
if [ "${deploy_rc}" != "0" ]; then
  if grep -qF 'VectorBucketName is required' "${DEPLOY_LOG}"; then
    echo "FAIL: the nameless VectorBucket's create was refused (issue #5309 NOT closed)" >&2
  else
    echo "FAIL: Phase 1 deploy exited ${deploy_rc}" >&2
  fi
  exit 1
fi

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
# The outputs carry each bucket's Ref, which since #6255 is its ARN, as in
# CloudFormation; every s3vectors call below takes the bare name.
bucket_name_of() { printf '%s' "${1##*:bucket/}"; }
BUCKET_NAME=$(bucket_name_of "$(echo "${STATE}" | jq -r '.outputs.VectorBucketName // empty')")
if [ -z "${BUCKET_NAME}" ]; then
  echo "FAIL: state.outputs.VectorBucketName missing after deploy" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi

EXPECTED_KEY_ARN=$(echo "${STATE}" | jq -r '.outputs.VectorBucketKeyArn // empty')
if [ -z "${EXPECTED_KEY_ARN}" ]; then
  echo "FAIL: state.outputs.VectorBucketKeyArn missing after deploy" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi

# One GetVectorBucket read serves both the ARN resolution (ListTagsForResource
# is keyed by ARN, not name) and the #1385 encryption assertion below.
BUCKET_JSON=$(aws s3vectors get-vector-bucket \
  --vector-bucket-name "${BUCKET_NAME}" --region "${REGION}" \
  --query 'vectorBucket' --output json)
BUCKET_ARN=$(echo "${BUCKET_JSON}" | jq -r '.vectorBucketArn // empty')
if [ -z "${BUCKET_ARN}" ]; then
  echo "FAIL: GetVectorBucket(${BUCKET_NAME}) returned no ARN" >&2
  exit 1
fi

# --- Assertion: EncryptionConfiguration reached AWS (issue #1385) ----
# The provider used to read the non-existent CFn keys `SSEType` / `KMSKeyArn`,
# so both were always undefined and the bucket came up with the account-default
# AES256 encryption while cdkd reported success. Assert the CMK actually stuck.
SSE_TYPE=$(echo "${BUCKET_JSON}" | jq -r '.encryptionConfiguration.sseType // empty')
KMS_KEY_ARN=$(echo "${BUCKET_JSON}" | jq -r '.encryptionConfiguration.kmsKeyArn // empty')

if [ "${SSE_TYPE}" != "aws:kms" ]; then
  echo "FAIL: encryptionConfiguration.sseType is '${SSE_TYPE}', expected 'aws:kms' (issue #1385 NOT closed)" >&2
  echo "      raw bucket: ${BUCKET_JSON}" >&2
  exit 1
fi
if [ "${KMS_KEY_ARN}" != "${EXPECTED_KEY_ARN}" ]; then
  echo "FAIL: encryptionConfiguration.kmsKeyArn is '${KMS_KEY_ARN}', expected '${EXPECTED_KEY_ARN}' (issue #1385 NOT closed)" >&2
  echo "      raw bucket: ${BUCKET_JSON}" >&2
  exit 1
fi
echo "    OK: VectorBucket encrypted with the requested CMK (SseType/KmsKeyArn reach AWS)"

# --- Assertion: Tags reached AWS via CreateVectorBucket.tags ---------
TAGS_JSON=$(aws s3vectors list-tags-for-resource \
  --resource-arn "${BUCKET_ARN}" --region "${REGION}" \
  --query 'tags' --output json 2>/dev/null)
ENV_TAG=$(echo "${TAGS_JSON}" | jq -r '.env // empty')
TEAM_TAG=$(echo "${TAGS_JSON}" | jq -r '.team // empty')

if [ "${ENV_TAG}" != "cdkd-integ" ]; then
  echo "FAIL: tag 'env' is '${ENV_TAG}', expected 'cdkd-integ' (silent-drop NOT closed)" >&2
  echo "      raw tags: ${TAGS_JSON}" >&2
  exit 1
fi
if [ "${TEAM_TAG}" != "platform" ]; then
  echo "FAIL: tag 'team' is '${TEAM_TAG}', expected 'platform' (silent-drop NOT closed)" >&2
  echo "      raw tags: ${TAGS_JSON}" >&2
  exit 1
fi
echo "    OK: VectorBucket tags { env=cdkd-integ, team=platform } reached AWS (Tags backfill CLOSED)"

# --- Assertion: LoggingConfiguration reached AWS (PR #8389) ----------
LOG_BUCKET=$(echo "${STATE}" | jq -r '.outputs.VectorLogBucketName // empty')
if [ -z "${LOG_BUCKET}" ]; then
  echo "FAIL: state.outputs.VectorLogBucketName missing after deploy (PR #8389)" >&2
  exit 1
fi
LOGGING_NOW="$(vector_logging "${BUCKET_NAME}")" || exit 1
LOGGING_WANT="$(expected_logging "${LOG_BUCKET}" 'vlogs/' 'EventTime')"
if [ "$(jq -cS . <<<"${LOGGING_NOW}")" != "$(jq -cS . <<<"${LOGGING_WANT}")" ]; then
  echo "FAIL: VectorBucket logging is ${LOGGING_NOW}, expected ${LOGGING_WANT} (PR #8389)" >&2
  exit 1
fi
echo "    OK: VectorBucket logging { ${LOG_BUCKET}, vlogs/, EventTime } reached AWS (PR #8389)"
DRIFT_NOW="$(vector_bucket_drift)" || exit 1
if [ "${DRIFT_NOW}" != "clean" ]; then
  echo "FAIL: cdkd drift reports the VectorBucket ${DRIFT_NOW} right after the deploy (LoggingConfiguration read-back shape, PR #8389)" >&2
  exit 1
fi
echo "    OK: cdkd drift compares the VectorBucket clean (logging read back in the CFn shape)"

# --- Assertion: a nameless VectorBucket gets a generated name (#5309) ---
# cdkd generates `{stack}-{logicalId}-{suffix}`, lowercased: vector bucket
# names are 3-63 characters of lowercase letters, digits and hyphens. A fresh
# stack always carries an instance id, so the 12-hex suffix is required (a
# suffix-less legacy name here would be a regression).
NAMELESS_NAME=$(bucket_name_of "$(echo "${STATE}" | jq -r '.outputs.NamelessVectorBucketName // empty')")
if [ -z "${NAMELESS_NAME}" ]; then
  echo "FAIL: state.outputs.NamelessVectorBucketName missing after deploy (issue #5309)" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
if ! grep -qE '^s3vectorsstack-namelessvectorbucket-[0-9a-f]{12}$' <<<"${NAMELESS_NAME}"; then
  echo "FAIL: nameless VectorBucket is named '${NAMELESS_NAME}', expected the generated s3vectorsstack-namelessvectorbucket-<12 hex> (issue #5309)" >&2
  exit 1
fi
NAMELESS_ARN=$(aws s3vectors get-vector-bucket \
  --vector-bucket-name "${NAMELESS_NAME}" --region "${REGION}" \
  --query 'vectorBucket.vectorBucketArn' --output text)
if [ -z "${NAMELESS_ARN}" ] || [ "${NAMELESS_ARN}" = "None" ]; then
  echo "FAIL: GetVectorBucket(${NAMELESS_NAME}) returned no ARN (issue #5309)" >&2
  exit 1
fi
echo "    OK: nameless VectorBucket created as '${NAMELESS_NAME}' (issue #5309)"

# --- Phase 1.5: in-place Tags UPDATE ---------------------------------
# Re-deploy with CDKD_TEST_UPDATE=true so the fixture changes the tag set
# (env value changed, owner added, team removed). This exercises the
# VectorBucket update() path — TagResource + UntagResource — which was a
# silent no-op before the fix. Assert the AWS-side tags reflect the change.
echo "==> Phase 1.5: in-place Tags update (CDKD_TEST_UPDATE=true)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

UPD_TAGS_JSON=$(aws s3vectors list-tags-for-resource \
  --resource-arn "${BUCKET_ARN}" --region "${REGION}" \
  --query 'tags' --output json 2>/dev/null)
UPD_ENV=$(echo "${UPD_TAGS_JSON}" | jq -r '.env // empty')
UPD_OWNER=$(echo "${UPD_TAGS_JSON}" | jq -r '.owner // empty')
UPD_TEAM=$(echo "${UPD_TAGS_JSON}" | jq -r 'if has("team") then .team else "ABSENT" end')

if [ "${UPD_ENV}" != "cdkd-integ-updated" ]; then
  echo "FAIL: after update, tag 'env' is '${UPD_ENV}', expected 'cdkd-integ-updated' (TagResource not applied)" >&2
  echo "      raw tags: ${UPD_TAGS_JSON}" >&2
  exit 1
fi
if [ "${UPD_OWNER}" != "cdkd" ]; then
  echo "FAIL: after update, tag 'owner' is '${UPD_OWNER}', expected 'cdkd' (TagResource not applied)" >&2
  echo "      raw tags: ${UPD_TAGS_JSON}" >&2
  exit 1
fi
if [ "${UPD_TEAM}" != "ABSENT" ]; then
  echo "FAIL: after update, tag 'team' is '${UPD_TEAM}', expected ABSENT (UntagResource not applied)" >&2
  echo "      raw tags: ${UPD_TAGS_JSON}" >&2
  exit 1
fi
echo "    OK: tags updated on AWS { env=cdkd-integ-updated, owner=cdkd, team removed } (update() path works)"

# PR #8389: the update changed the logging prefix and date source in place.
UPD_LOGGING="$(vector_logging "${BUCKET_NAME}")" || exit 1
UPD_LOGGING_WANT="$(expected_logging "${LOG_BUCKET}" 'vlogs-updated/' 'DeliveryTime')"
if [ "$(jq -cS . <<<"${UPD_LOGGING}")" != "$(jq -cS . <<<"${UPD_LOGGING_WANT}")" ]; then
  echo "FAIL: after update, VectorBucket logging is ${UPD_LOGGING}, expected ${UPD_LOGGING_WANT} (PR #8389)" >&2
  exit 1
fi
echo "    OK: VectorBucket logging updated in place { vlogs-updated/, DeliveryTime } (PR #8389)"

# Issue #5309: the redeploy must keep the nameless bucket's generated name (no
# replacement, no second bucket).
UPD_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
UPD_NAMELESS_NAME=$(bucket_name_of "$(echo "${UPD_STATE}" | jq -r '.outputs.NamelessVectorBucketName // empty')")
if [ "${UPD_NAMELESS_NAME}" != "${NAMELESS_NAME}" ]; then
  echo "FAIL: after update, the nameless VectorBucket is '${UPD_NAMELESS_NAME}', expected '${NAMELESS_NAME}' (issue #5309)" >&2
  exit 1
fi
echo "    OK: nameless VectorBucket kept its generated name across the update"

# --- Phase 1.6: LoggingConfiguration removal (PR #8389) ----------------
# CDKD_TEST_REMOVAL=true drops LoggingConfiguration, keeping the update mode so
# the tags stay as Phase 1.5 left them (the retained sibling). CloudFormation
# turns logging off on this removal (measured: GetVectorBucketLogging then
# answers an empty status), so cdkd must too.
echo "==> Phase 1.6: LoggingConfiguration removal (CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
RM_LOGGING="$(vector_logging "${BUCKET_NAME}")" || exit 1
if [ "$(jq -c . <<<"${RM_LOGGING}")" != "{}" ]; then
  echo "FAIL: after the removal, VectorBucket logging is ${RM_LOGGING}, expected an empty status (logging off, as CloudFormation leaves it; PR #8389)" >&2
  exit 1
fi
RM_TAGS_JSON=$(aws s3vectors list-tags-for-resource \
  --resource-arn "${BUCKET_ARN}" --region "${REGION}" \
  --query 'tags' --output json)
if [ "$(echo "${RM_TAGS_JSON}" | jq -r '.env // empty')" != "cdkd-integ-updated" ]; then
  echo "FAIL: after the logging removal, tag 'env' changed (the retained sibling; raw tags: ${RM_TAGS_JSON})" >&2
  exit 1
fi
DRIFT_RM="$(vector_bucket_drift)" || exit 1
if [ "${DRIFT_RM}" != "clean" ]; then
  echo "FAIL: cdkd drift reports the VectorBucket ${DRIFT_RM} after the logging removal (PR #8389)" >&2
  exit 1
fi
echo "    OK: LoggingConfiguration removal turned logging off, tags kept, drift clean (PR #8389)"

# --- Phase 1.7: drift --revert of logging enabled out of band (PR #8389) ----
# The record captured logging unset; an out-of-band PutVectorBucketLogging is
# drift, and `cdkd drift --revert` turns it off again (the SDK route's
# measured reset-by-operation verdict, unset-revert-verdicts.ts).
echo "==> Phase 1.7: drift --revert of out-of-band logging (PR #8389)"
vector_logging_enable "${BUCKET_NAME}" "${LOG_BUCKET}" || exit 1
OOB_LOGGING="$(vector_logging "${BUCKET_NAME}")" || exit 1
if [ "$(jq -c 'has("loggingEnabled")' <<<"${OOB_LOGGING}")" != "true" ]; then
  echo "FAIL: the out-of-band PutVectorBucketLogging did not enable logging (${OOB_LOGGING}; premise, PR #8389)" >&2
  exit 1
fi
DRIFT_OOB="$(vector_bucket_drift)" || exit 1
if [ "${DRIFT_OOB}" != "drifted" ]; then
  echo "FAIL: cdkd drift reports the VectorBucket ${DRIFT_OOB} with logging enabled out of band, expected drifted (PR #8389)" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
REV_LOGGING="$(vector_logging "${BUCKET_NAME}")" || exit 1
if [ "$(jq -c . <<<"${REV_LOGGING}")" != "{}" ]; then
  echo "FAIL: after drift --revert, VectorBucket logging is ${REV_LOGGING}, expected an empty status (PR #8389)" >&2
  exit 1
fi
DRIFT_REV="$(vector_bucket_drift)" || exit 1
if [ "${DRIFT_REV}" != "clean" ]; then
  echo "FAIL: cdkd drift reports the VectorBucket ${DRIFT_REV} after drift --revert (PR #8389)" >&2
  exit 1
fi
echo "    OK: drift reported out-of-band logging, drift --revert turned it off, drift clean (PR #8389)"

# --- Phase 1.9: an out-of-stack index refuses the destroy (#6749) ------
# CloudFormation's delete handler holds only s3vectors:DeleteVectorBucket, so a
# bucket still holding an index the stack did not create fails its delete.
# Before #6749 cdkd deleted every index first and the destroy succeeded. The
# index goes in the SSE-S3 nameless bucket: the named one's CMK key policy is
# CDK's default, which grants the S3 Vectors indexing service nothing.
echo "==> Phase 1.9: destroy refuses a vector bucket holding an out-of-stack index (issue #6749)"
OOB_INDEX_BUCKET="${NAMELESS_NAME}"
aws s3vectors create-index --vector-bucket-name "${NAMELESS_NAME}" --index-name "${OOB_INDEX}" \
  --data-type float32 --dimension 4 --distance-metric cosine --region "${REGION}" >/dev/null
# Premise: the bucket holds exactly the in-stack StackIndex and the
# out-of-stack index, so the destroy below really has the stack's own index to
# delete first. StackIndex's record names it by ARN (Cloud Control's primary
# identifier) or by bare name.
STACK_INDEX_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.StackIndex.physicalId // empty')"
[ -n "${STACK_INDEX_ID}" ] || { echo "FAIL: state records no physical id for StackIndex (premise, issue #6749)" >&2; exit 1; }
STACK_INDEX_NAME="${STACK_INDEX_ID##*/index/}"
PRE_INDEXES="$(aws s3vectors list-indexes --vector-bucket-name "${NAMELESS_NAME}" --region "${REGION}" \
  --query 'indexes[].indexName' --output json | jq -r 'sort | join(" ")')"
WANT_INDEXES="$(printf '%s\n%s\n' "${OOB_INDEX}" "${STACK_INDEX_NAME}" | sort | paste -sd' ' -)"
if [ "${PRE_INDEXES}" != "${WANT_INDEXES}" ]; then
  echo "FAIL: before the destroy the bucket lists '${PRE_INDEXES}', expected exactly '${WANT_INDEXES}' (StackIndex and the out-of-stack index; premise, issue #6749)" >&2
  exit 1
fi
set +e
REFUSE_LOG="$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)"
refuse_rc=$?
set -e
REFUSE_PLAIN="$(printf '%s' "${REFUSE_LOG}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${refuse_rc}" -eq 0 ]; then
  echo "FAIL: destroy succeeded although VectorBucket '${NAMELESS_NAME}' held the out-of-stack index '${OOB_INDEX}' (issue #6749)" >&2
  exit 1
fi
NEEDLE="vector bucket ${NAMELESS_NAME} is not empty: it holds vector index(es) ${OOB_INDEX}."
if ! grep -qF -- "${NEEDLE}" <<<"${REFUSE_PLAIN}"; then
  # Which path the bucket delete took: a refusal naming more than the
  # out-of-stack index means the in-stack StackIndex was still listed when the
  # bucket delete ran, i.e. its Cloud Control delete returned before the
  # bucket's listing cleared.
  HELD_LINE="$(grep -F "vector bucket ${NAMELESS_NAME} is not empty: it holds vector index(es) " <<<"${REFUSE_PLAIN}" | head -1)"
  if [ -n "${HELD_LINE}" ]; then
    echo "FAIL: the bucket delete was refused with the in-stack index still listed (${HELD_LINE}); the Cloud Control index delete returned before the listing cleared (issue #6749)" >&2
  else
    echo "FAIL: the refused destroy does not name the out-of-stack index (expected: ${NEEDLE})" >&2
  fi
  printf '%s\n' "${REFUSE_PLAIN}" >&2
  exit 1
fi
# The in-stack index is gone, the out-of-stack one is all that is left.
LEFT_INDEXES="$(aws s3vectors list-indexes --vector-bucket-name "${NAMELESS_NAME}" --region "${REGION}" \
  --query 'indexes[].indexName' --output text)"
if [ "${LEFT_INDEXES}" != "${OOB_INDEX}" ]; then
  echo "FAIL: after the refused destroy the bucket lists '${LEFT_INDEXES}', expected only '${OOB_INDEX}' (the in-stack StackIndex must be deleted; issue #6749)" >&2
  exit 1
fi
echo "    NOTE (#6749): the bucket delete met only the out-of-stack index: the in-stack StackIndex's Cloud Control delete had cleared the listing"
aws s3vectors get-index --vector-bucket-name "${NAMELESS_NAME}" --index-name "${OOB_INDEX}" \
  --region "${REGION}" >/dev/null || {
  echo "FAIL: the out-of-stack index '${OOB_INDEX}' did not survive the refused destroy (issue #6749)" >&2
  exit 1
}
echo "    OK: destroy refused, naming the out-of-stack index, and the index survived"
aws s3vectors delete-index --vector-bucket-name "${NAMELESS_NAME}" --index-name "${OOB_INDEX}" \
  --region "${REGION}"
OOB_INDEX_BUCKET=""

# --- Phase 1.95: a Cloud Control bucket is emptied on a consented re-create (#8667)
echo "==> Phase 1.95: a Cloud Control vector bucket is emptied on a --force-stateful-recreation re-create (issue #8667)"
vectors_deploy() {
  CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
nameless_record() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r ".resources.NamelessVectorBucket$1 // \"\""; }
vectors_deploy --recreate-via-cc-api NamelessVectorBucket --force-stateful-recreation
[ "$(nameless_record .provisionedBy)" = "cc-api" ] \
  || { echo "FAIL: premise: NamelessVectorBucket is provisioned by '$(nameless_record .provisionedBy)', not Cloud Control (the #8667 route)" >&2; exit 1; }
CC_NAMELESS="$(bucket_name_of "$(nameless_record .physicalId)")"
[ -n "${CC_NAMELESS}" ] || { echo "FAIL: no name for the Cloud Control nameless bucket" >&2; exit 1; }
OOB_INDEX_BUCKET="${CC_NAMELESS}"
aws s3vectors create-index --vector-bucket-name "${CC_NAMELESS}" --index-name "${OOB_INDEX}" \
  --data-type float32 --dimension 4 --distance-metric cosine --region "${REGION}" >/dev/null
# The second re-create goes to the SDK provider: --recreate-via-cc-api of a
# cc-api record is refused as a no-op. The old copy's delete is Cloud Control's.
vectors_deploy --recreate-via-sdk-provider NamelessVectorBucket --force-stateful-recreation || {
  echo "FAIL: the re-create of the Cloud Control bucket ${CC_NAMELESS} holding ${OOB_INDEX} failed (#8667: its delete did not empty it)" >&2
  exit 1
}
[ "$(bucket_name_of "$(nameless_record .physicalId)")" != "${CC_NAMELESS}" ] \
  || { echo "FAIL: premise: the re-create kept bucket ${CC_NAMELESS}" >&2; exit 1; }
assert_gone "Cloud Control VectorBucket '${CC_NAMELESS}' still exists after its consented re-create (#8667)" \
  aws s3vectors get-vector-bucket --vector-bucket-name "${CC_NAMELESS}" --region "${REGION}"
OOB_INDEX_BUCKET=""
NAMELESS_NAME="$(bucket_name_of "$(nameless_record .physicalId)")"
echo "    OK: the Cloud Control bucket and its out-of-stack index were deleted on the re-create (#8667)"

# --- Phase 2: destroy -------------------------------------------------
echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "VectorBucket '${BUCKET_NAME}' still exists after destroy" aws s3vectors get-vector-bucket --vector-bucket-name "${BUCKET_NAME}" --region "${REGION}"
echo "    OK: VectorBucket is gone"
assert_gone "VectorBucket '${NAMELESS_NAME}' still exists after destroy" aws s3vectors get-vector-bucket --vector-bucket-name "${NAMELESS_NAME}" --region "${REGION}"
echo "    OK: nameless VectorBucket is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

# The CMK is NOT an orphan: AWS never hard-deletes a KMS key, so a destroyed
# `RemovalPolicy.DESTROY` key lands in PendingDeletion (7-day default window)
# rather than disappearing. Assert that state explicitly so a key left ENABLED
# (a real leak — the destroy never scheduled it) still fails the run.
KEY_STATE=$(aws kms describe-key --key-id "${EXPECTED_KEY_ARN}" --region "${REGION}" \
  --query 'KeyMetadata.KeyState' --output text) || {
  echo "FAIL: describe-key on ${EXPECTED_KEY_ARN} failed — cannot determine whether the CMK was scheduled for deletion" >&2
  exit 1
}
if [ "${KEY_STATE}" != "PendingDeletion" ]; then
  echo "FAIL: CMK ${EXPECTED_KEY_ARN} is '${KEY_STATE}' after destroy, expected PendingDeletion" >&2
  exit 1
fi
echo "    OK: CMK scheduled for deletion (PendingDeletion)"

echo ""
echo "==> s3-vectors test passed (Tags backfill + #1385 CMK encryption + #5309 generated name + #8389 logging + clean destroy)"
