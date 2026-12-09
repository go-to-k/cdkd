#!/usr/bin/env bash
# verify.sh — cdkd CloudFront::Distribution Tags backfill integ test
# (issue #609).
#
# Asserts that the two CDK `Tags.of(distribution).add(...)` calls in
# `lib/s3-cloudfront-stack.ts` reach AWS — the `Tags` top-level CFn
# property was SDK-unwired on `AWS::CloudFront::Distribution` until
# this PR wired `CreateDistributionWithTagsCommand` + per-update
# `TagResource` / `UntagResource` diffing into the dedicated SDK
# Provider. Without the fix, every CDK-deployed CloudFront distro
# silently lost its tags on the way through cdkd.
#
# go-to-k/cdkd#6854: the out-of-band drift write also switches the standard
# logging bucket to AltLogBucket, and drift must report `Logging.Bucket`.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="S3CloudFrontStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local state_destroy_ok=1
  if [ -x "${LOCAL_DIST}" ]; then
    if node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
      state_destroy_ok=0
    fi
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    # Remove the state file ONLY when state destroy succeeded (or never had
    # anything to do). Force-removing it after a FAILED state destroy strands
    # the still-live AWS resources with no state handle — a failed run then
    # orphans an ENABLED CloudFront distribution that takes a manual
    # disable-wait-delete to clean up (bit this session twice, 2026-08-09).
    if [ "${state_destroy_ok}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # Belt-and-suspenders sweep of the deterministically-named standalone OAC
  # (`${STACK}-oac`). An interrupted prior run can leave it orphaned, and a
  # CREATE on the next run then hard-fails with "...already exists" before the
  # rest of the stack deploys. `state destroy` handles it when it is in state;
  # this name-based sweep covers the interrupted-mid-create case.
  local oac_id
  oac_id=$(aws cloudfront list-origin-access-controls \
    --query "OriginAccessControlList.Items[?Name=='${STACK}-oac'].Id | [0]" \
    --output text 2>/dev/null)
  if [ -n "${oac_id}" ] && [ "${oac_id}" != "None" ]; then
    local oac_etag
    oac_etag=$(aws cloudfront get-origin-access-control --id "${oac_id}" \
      --query ETag --output text 2>/dev/null)
    if [ -n "${oac_etag}" ] && [ "${oac_etag}" != "None" ]; then
      aws cloudfront delete-origin-access-control --id "${oac_id}" \
        --if-match "${oac_etag}" >/dev/null 2>&1 || true
    fi
  fi
  # Same sweep for the #5393 signer key group and public key (fixed names
  # `${STACK}-signer-kg` / `${STACK}-signer-key`): key group first, since a
  # public key cannot be deleted while a key group lists it. Exact names only.
  local kg_id kg_etag pk_id pk_etag
  kg_id=$(aws cloudfront list-key-groups \
    --query "KeyGroupList.Items[?KeyGroup.KeyGroupConfig.Name=='${STACK}-signer-kg'].KeyGroup.Id | [0]" \
    --output text 2>/dev/null)
  if [ -n "${kg_id}" ] && [ "${kg_id}" != "None" ]; then
    kg_etag=$(aws cloudfront get-key-group --id "${kg_id}" --query ETag --output text 2>/dev/null)
    if [ -n "${kg_etag}" ] && [ "${kg_etag}" != "None" ]; then
      aws cloudfront delete-key-group --id "${kg_id}" --if-match "${kg_etag}" >/dev/null 2>&1 || true
    fi
  fi
  pk_id=$(aws cloudfront list-public-keys \
    --query "PublicKeyList.Items[?Name=='${STACK}-signer-key'].Id | [0]" \
    --output text 2>/dev/null)
  if [ -n "${pk_id}" ] && [ "${pk_id}" != "None" ]; then
    pk_etag=$(aws cloudfront get-public-key --id "${pk_id}" --query ETag --output text 2>/dev/null)
    if [ -n "${pk_etag}" ] && [ "${pk_etag}" != "None" ]; then
      aws cloudfront delete-public-key --id "${pk_id}" --if-match "${pk_etag}" >/dev/null 2>&1 || true
    fi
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

# Issue #2613: how many statements of the bucket policy on $1 carry the
# UPDATE-mode Sid. A failed read FAILs with its own line instead of aborting
# inside the pipeline with none.
update_sid_count() {
  local policy
  if ! policy=$(aws s3api get-bucket-policy --bucket "$1" --region "${REGION}" --query Policy --output text); then
    echo "FAIL: get-bucket-policy on $1 failed (its error above)" >&2
    exit 1
  fi
  echo "${policy}" | jq '[.Statement[] | select(.Sid == "CdkdUpdateDenyInsecureTransport")] | length'
}

# --- Phase 1: deploy --------------------------------------------------
echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

DIST_ID=$(echo "${STATE}" | jq -r '.outputs.DistributionId // empty')
if [ -z "${DIST_ID}" ]; then
  echo "FAIL: cdkd state did not emit a DistributionId output" >&2
  echo "${STATE}" | jq .outputs
  exit 1
fi
echo "    OK: deployed distribution id = ${DIST_ID}"

# --- Assertion: CloudFormation's defaults reach a legacy distribution (#7741) ---
# LegacyDistribution omits every member below; before go-to-k/cdkd#7741 the
# API refused the create ("The parameter MinTTL is required.", ...), so the
# deploy above failed. Each value is what CloudFormation recorded for the same
# template (us-east-1, 2026-12-05).
LEGACY_ID=$(echo "${STATE}" | jq -r '.outputs.LegacyDistributionId // empty')
if [ -z "${LEGACY_ID}" ]; then
  echo "FAIL: cdkd state did not emit a LegacyDistributionId output (#7741)" >&2
  exit 1
fi
# usage: legacy_defaults '<DistributionConfig json>' -> one compact JSON line of
# the members the #7741 arm asserts.
legacy_defaults() {
  echo "$1" | jq -c '{
    d: (.DefaultCacheBehavior | {MinTTL, DefaultTTL, MaxTTL, H: .ForwardedValues.Headers.Quantity, Q: .ForwardedValues.QueryStringCacheKeys.Quantity, C: .ForwardedValues.Cookies.Forward}),
    api: (.CacheBehaviors.Items[0] | {MinTTL, H: .ForwardedValues.Headers.Quantity}),
    e: .CustomErrorResponses.Items[0].ErrorCachingMinTTL,
    oai: (.Origins.Items[] | select(.Id == "legacy-s3") | .S3OriginConfig.OriginAccessIdentity),
    ssl: (.Origins.Items[] | select(.Id == "legacy-custom") | .CustomOriginConfig.OriginSslProtocols.Items | sort),
    geo: (.Restrictions.GeoRestriction | {RestrictionType, Quantity}),
    mpv: .ViewerCertificate.MinimumProtocolVersion
  }'
}
LEGACY_CONF=$(aws cloudfront get-distribution-config --id "${LEGACY_ID}" --region "${REGION}" \
  --query 'DistributionConfig' --output json)
LEGACY_GOT=$(legacy_defaults "${LEGACY_CONF}")
LEGACY_WANT='{"d":{"MinTTL":0,"DefaultTTL":86400,"MaxTTL":31536000,"H":0,"Q":0,"C":"none"},"api":{"MinTTL":5,"H":1},"e":300,"oai":"","ssl":["TLSv1","TLSv1.1","TLSv1.2"],"geo":{"RestrictionType":"whitelist","Quantity":1},"mpv":"TLSv1"}'
if [ "${LEGACY_GOT}" != "${LEGACY_WANT}" ]; then
  echo "FAIL: legacy distribution ${LEGACY_ID} after create is ${LEGACY_GOT}, expected CloudFormation's ${LEGACY_WANT} (#7741)" >&2
  exit 1
fi
echo "    OK: legacy distribution created with CloudFormation's defaults (#7741)"

# Issue #2613: the bucket the policy is on, read off the policy's state record
# (its physical id is the bucket name), for the Phase 1.5 policy assertion.
POLICY_BUCKET=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::S3::BucketPolicy") | .value.physicalId] | if length == 1 then .[0] else empty end')
if [ -z "${POLICY_BUCKET}" ]; then
  echo "FAIL: cdkd state does not hold exactly one AWS::S3::BucketPolicy record" >&2
  exit 1
fi
PRE_SIDS=$(update_sid_count "${POLICY_BUCKET}")
if [ "${PRE_SIDS}" != "0" ]; then
  echo "FAIL: bucket policy on ${POLICY_BUCKET} already carries the UPDATE-mode statement after create (matches=${PRE_SIDS})" >&2
  exit 1
fi

# --- Assertion: a multi-tenant distribution is created (#7911) ---------
# The Phase 1.5 update of it is the arm: before go-to-k/cdkd#7911 every update
# of a tenant-only distribution was refused ("You can't specify the
# TrustedSigners field for a multi-tenant distribution").
TENANT_ID=$(echo "${STATE}" | jq -r '.outputs.TenantDistributionId // empty')
if [ -z "${TENANT_ID}" ]; then
  echo "FAIL: cdkd state did not emit a TenantDistributionId output (#7911)" >&2
  exit 1
fi
# usage: tenant_shape -> one compact JSON line of the members the #7911 arm asserts.
tenant_shape() {
  aws cloudfront get-distribution-config --id "${TENANT_ID}" --region "${REGION}" \
    --query 'DistributionConfig' --output json \
    | jq -cS '{c: .Comment, m: .ConnectionMode, s: .TenantConfig.ParameterDefinitions[0].Definition.StringSchema}'
}
TENANT_GOT=$(tenant_shape)
TENANT_WANT='{"c":"cdkd #7911 tenant-only","m":"tenant-only","s":{"Comment":"cdkd #7911","DefaultValue":"d1","Required":false}}'
if [ "${TENANT_GOT}" != "${TENANT_WANT}" ]; then
  echo "FAIL: tenant-only distribution ${TENANT_ID} after create is ${TENANT_GOT}, expected ${TENANT_WANT} (#7911)" >&2
  exit 1
fi
echo "    OK: tenant-only distribution created (#7911)"

DIST_ARN=$(aws cloudfront get-distribution --id "${DIST_ID}" --region "${REGION}" \
  --query 'Distribution.ARN' --output text)
if [ -z "${DIST_ARN}" ] || [ "${DIST_ARN}" = "None" ]; then
  echo "FAIL: GetDistribution returned no ARN for ${DIST_ID}" >&2
  exit 1
fi

# --- Assertion: the distribution actually carries an OriginGroup -------
# Proves the OriginGroups drift path (#873) is genuinely exercised — if a
# future fixture change drops the origin group, this fails loudly rather than
# silently stop testing OriginGroups normalization.
OG_QTY=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" \
  --query 'DistributionConfig.OriginGroups.Quantity' --output text 2>/dev/null)
if [ "${OG_QTY}" != "1" ]; then
  echo "FAIL: distribution does not carry exactly 1 OriginGroup (got Quantity=${OG_QTY}) — the #873 drift path is not being exercised" >&2
  exit 1
fi
echo "    OK: distribution carries an OriginGroup (exercises #873 OriginGroups drift normalization)"

# --- Assertion: CFn -> SDK casing + GeoRestriction shape (#1370) -------
# The CDK L2 synthesizes `IPV6Enabled: true` and a bare
# `Restrictions.GeoRestriction.Locations` array. Before #1370 both were
# silently dropped on the way to the SDK (wrong key spelling / wrong shape):
# IPv6 ended up disabled and the geo allowlist never reached AWS.
IPV6=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" \
  --query 'DistributionConfig.IsIPV6Enabled' --output text)
if [ "${IPV6}" != "True" ] && [ "${IPV6}" != "true" ]; then
  echo "FAIL: IsIPV6Enabled is '${IPV6}' (expected true) — the #1370 IPV6Enabled -> IsIPV6Enabled rename regressed" >&2
  exit 1
fi
echo "    OK: IsIPV6Enabled=true reached AWS (#1370 casing rename)"

GEO_JSON=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" \
  --query 'DistributionConfig.Restrictions.GeoRestriction' --output json)
GEO_TYPE=$(echo "${GEO_JSON}" | jq -r '.RestrictionType')
GEO_QTY=$(echo "${GEO_JSON}" | jq -r '.Quantity')
GEO_HAS_JP=$(echo "${GEO_JSON}" | jq '[.Items[]? | select(. == "JP")] | length')
GEO_HAS_US=$(echo "${GEO_JSON}" | jq '[.Items[]? | select(. == "US")] | length')
if [ "${GEO_TYPE}" != "whitelist" ] || [ "${GEO_QTY}" != "2" ] || [ "${GEO_HAS_JP}" != "1" ] || [ "${GEO_HAS_US}" != "1" ]; then
  echo "FAIL: GeoRestriction not applied (got: ${GEO_JSON}) — the #1370 Locations -> {Quantity, Items} conversion regressed" >&2
  exit 1
fi
echo "    OK: GeoRestriction whitelist [JP, US] reached AWS (#1370 shape conversion)"

# --- Assertion: OriginCustomHeaders -> CustomHeaders rename (#1373) ----
# The CDK L2 `customHeaders` synthesizes the CFn `OriginCustomHeaders` key;
# the SDK member is `CustomHeaders` ({ Quantity, Items }). Before #1373 the
# rename did not exist, so the header list was silently dropped on create.
OCH_COUNT=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" \
  --query 'DistributionConfig.Origins.Items' --output json \
  | jq '[.[].CustomHeaders.Items[]? | select(.HeaderName == "X-Cdkd-Test-Header" and .HeaderValue == "cdkd-integ")] | length')
if [ "${OCH_COUNT}" != "1" ]; then
  echo "FAIL: origin custom header X-Cdkd-Test-Header did not reach AWS (matches=${OCH_COUNT}) — the #1373 OriginCustomHeaders -> CustomHeaders rename regressed" >&2
  exit 1
fi
echo "    OK: OriginCustomHeaders reached AWS as CustomHeaders (#1373 rename)"

# --- Assertion: TrustedKeyGroups carries Enabled (#5393) ----------------
# The `/private/*` behavior's bare CFn `TrustedKeyGroups` list must reach AWS
# as { Enabled: true, Quantity: 1, Items: [<the stack's key group>] }. Before
# #5393 the wrapper had no `Enabled` and CloudFront refused the whole
# distribution with MalformedXML, so Phase 1's deploy itself failed.
KG_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::CloudFront::KeyGroup") | .value.physicalId] | if length == 1 then .[0] else empty end')
PK_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::CloudFront::PublicKey") | .value.physicalId] | if length == 1 then .[0] else empty end')
if [ -z "${KG_ID}" ] || [ -z "${PK_ID}" ]; then
  echo "FAIL: cdkd state does not hold exactly one AWS::CloudFront::KeyGroup ('${KG_ID}') and one AWS::CloudFront::PublicKey ('${PK_ID}') record" >&2
  exit 1
fi
# usage: tkg_of '<DistributionConfig json>' -> the /private/* TrustedKeyGroups
# as compact JSON ("null" when the behavior or the member is missing).
tkg_of() {
  echo "$1" | jq -c '[.CacheBehaviors.Items[]? | select(.PathPattern == "/private/*") | .TrustedKeyGroups] | if length == 1 then .[0] else null end'
}
TKG_EXPECTED=$(jq -cn --arg id "${KG_ID}" '{Enabled: true, Quantity: 1, Items: [$id]}')
# Read into a variable first: inside the function's argument a failed read
# would surface as an empty TrustedKeyGroups instead of its AWS error.
TKG_CONF=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" \
  --query 'DistributionConfig' --output json)
TKG_JSON=$(tkg_of "${TKG_CONF}")
if [ "$(echo "${TKG_JSON}" | jq -c '{Enabled, Quantity, Items}')" != "${TKG_EXPECTED}" ]; then
  echo "FAIL: /private/* TrustedKeyGroups is ${TKG_JSON}, expected ${TKG_EXPECTED} (issue #5393)" >&2
  exit 1
fi
echo "    OK: /private/* TrustedKeyGroups reached AWS with Enabled: true (#5393)"

# --- Assertion: AWS reflects the two CDK Tags -------------------------
TAGS_JSON=$(aws cloudfront list-tags-for-resource --resource "${DIST_ARN}" --region "${REGION}" \
  --query 'Tags.Items' --output json)

OWNER=$(echo "${TAGS_JSON}" | jq -r '.[] | select(.Key == "cdkd-test-owner") | .Value // empty')
ENV_TAG=$(echo "${TAGS_JSON}" | jq -r '.[] | select(.Key == "cdkd-test-env") | .Value // empty')

if [ "${OWNER}" != "integ" ]; then
  echo "FAIL: tag 'cdkd-test-owner' missing or wrong value (got: '${OWNER}', expected 'integ')" >&2
  echo "${TAGS_JSON}" | jq .
  exit 1
fi
echo "    OK: tag cdkd-test-owner=integ present on distribution"

if [ "${ENV_TAG}" != "integ-env" ]; then
  echo "FAIL: tag 'cdkd-test-env' missing or wrong value (got: '${ENV_TAG}', expected 'integ-env')" >&2
  echo "${TAGS_JSON}" | jq .
  exit 1
fi
echo "    OK: tag cdkd-test-env=integ-env present on distribution"
echo "    OK: CloudFront::Distribution Tags silent-drop CLOSED by #609"

# --- Assertion: cdkd drift is clean on the freshly-deployed DISTRIBUTION ---
# Exercises CloudFrontDistributionProvider.readCurrentState +
# getDriftUnknownPaths (this PR). Before this PR the type fell back to the
# CC-API GetResource path, whose deeply-nested DistributionConfig shape
# (AWS-injected Quantity wrappers / defaults) diverged from cdkd state and
# surfaced phantom drift. The new readCurrentState inverts convertToSdkFormat
# so a no-change distribution reports NO drift.
#
# This fixture also exercises the S3 BucketPolicy OAI-principal drift
# normalization (issue #872): cdkd stores the OAI grant principal as the S3
# canonical user id at deploy time, but GetBucketPolicy returns it as a
# transient IAM-unique-id and then the settled
# `arn:aws:iam::cloudfront:user/CloudFront Origin Access Identity <id>` form.
# S3BucketPolicyProvider.readCurrentState now canonicalizes all three forms
# back to the canonical user id, so BOTH the distribution AND the bucket policy
# must report clean on a fresh deploy.
echo "==> Asserting cdkd drift reports NO false-positive on the fresh DISTRIBUTION + BucketPolicy"
set +e
DRIFT_JSON=$(node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --json 2>/dev/null)
set -e
# The distribution must be in the `clean` bucket and NOT in `drifted`.
DIST_CLEAN=$(echo "${DRIFT_JSON}" | jq '[.[].clean[] | select(.type == "AWS::CloudFront::Distribution")] | length')
DIST_DRIFTED=$(echo "${DRIFT_JSON}" | jq '[.[].drifted[] | select(.type == "AWS::CloudFront::Distribution")] | length')
# Three distributions: the L2 one, the #7741 legacy one, whose filled
# defaults must not read as drift either, and the #7911 tenant-only one.
if [ "${DIST_CLEAN}" != "3" ] || [ "${DIST_DRIFTED}" != "0" ]; then
  echo "FAIL: CloudFront::Distribution drift not clean on a fresh deploy (clean=${DIST_CLEAN}, drifted=${DIST_DRIFTED})" >&2
  echo "${DRIFT_JSON}" | jq '.[].drifted[] | select(.type == "AWS::CloudFront::Distribution")' >&2
  exit 1
fi
echo "    OK: CloudFront::Distribution reports clean on a fresh deploy — no phantom drift"

# The S3 BucketPolicy granting the OAI must ALSO report clean now (issue #872):
# the OAI-principal forms are canonicalized in readCurrentState.
BP_CLEAN=$(echo "${DRIFT_JSON}" | jq '[.[].clean[] | select(.type == "AWS::S3::BucketPolicy")] | length')
BP_DRIFTED=$(echo "${DRIFT_JSON}" | jq '[.[].drifted[] | select(.type == "AWS::S3::BucketPolicy")] | length')
if [ "${BP_CLEAN}" != "1" ] || [ "${BP_DRIFTED}" != "0" ]; then
  echo "FAIL: S3::BucketPolicy drift not clean on a fresh deploy (clean=${BP_CLEAN}, drifted=${BP_DRIFTED}) — OAI principal canonicalization (#872) regressed" >&2
  echo "${DRIFT_JSON}" | jq '.[].drifted[] | select(.type == "AWS::S3::BucketPolicy")' >&2
  exit 1
fi
echo "    OK: S3::BucketPolicy reports clean on a fresh deploy — OAI principal phantom drift (#872) CLOSED"

# --- Assertion: repeated drift reads stay clean in any list order (#7761) ---
# IAM returns the EdgeTrustRole trust policy's Principal.Service list, and
# CloudFront an origin's custom headers, in a varying order (us-east-1,
# 2026-12-05: 6 of 6 GetRole reads of three services differed from the order
# sent; 6 of 8 GetDistributionConfig reads reordered three headers). Before
# the fix drift compared both lists by position, so a read whose order
# differed from the deploy-time baseline reported drift. Five reads of three
# three-element lists make an all-clean pre-fix run vanishingly unlikely. Each
# list's orders are collected per list, the role's starting from its recorded
# baseline and each header list's from its declared (sent) order; a run where every list kept one order (so no reorder was compared)
# proves nothing and FAILs.
EDGE_ROLE=$(echo "${STATE}" | jq -r '.outputs.EdgeTrustRoleName // empty')
if [ -z "${EDGE_ROLE}" ] || [ -z "${LEGACY_ID}" ]; then
  echo "FAIL: #7761 premise: no EdgeTrustRoleName output (got '${EDGE_ROLE}') or no legacy distribution" >&2
  exit 1
fi
echo "==> Reading cdkd drift five times: the role and both distributions stay clean whatever order AWS returns (#7761)"
ROLE_BASELINE=$(echo "${STATE}" | jq -c '[.resources | to_entries[] | select(.key == "EdgeTrustRole") | (.value.observedProperties // .value.properties).AssumeRolePolicyDocument.Statement[0].Principal.Service] | .[0] // empty')
ROLE_SEEN="${ROLE_BASELINE}"$'\n'
# The declared (sent) header order counts as one order for each distribution,
# as the role's recorded baseline does: an AWS fixed order that differs from
# the sent one is then a second order.
SENT_HDR_JQ='[.resources | to_entries[] | select(.value.resourceType == "AWS::CloudFront::Distribution" and .value.physicalId == $id) | .value.properties.DistributionConfig.Origins[] | select((.OriginCustomHeaders // []) | length > 1) | [.OriginCustomHeaders[].HeaderName]] | select(length > 0)'
L2_SENT=$(echo "${STATE}" | jq -c --arg id "${DIST_ID}" "${SENT_HDR_JQ}")
LEGACY_SENT=$(echo "${STATE}" | jq -c --arg id "${LEGACY_ID}" "${SENT_HDR_JQ}")
L2_SEEN="${L2_SENT}"$'\n'
LEGACY_SEEN="${LEGACY_SENT}"$'\n'
for i in 1 2 3 4 5; do
  ROLE_ORDER=$(aws iam get-role --role-name "${EDGE_ROLE}" --query 'Role.AssumeRolePolicyDocument.Statement[0].Principal.Service' --output json </dev/null | jq -c .)
  HDR_ORDER=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" --output json </dev/null \
    | jq -c '[.DistributionConfig.Origins.Items[] | select(.CustomHeaders.Quantity > 1) | [.CustomHeaders.Items[].HeaderName]]')
  LEGACY_HDR_ORDER=$(aws cloudfront get-distribution-config --id "${LEGACY_ID}" --region "${REGION}" --output json </dev/null \
    | jq -c '[.DistributionConfig.Origins.Items[] | select(.CustomHeaders.Quantity > 1) | [.CustomHeaders.Items[].HeaderName]]')
  ROLE_SEEN="${ROLE_SEEN}${ROLE_ORDER}"$'\n'
  L2_SEEN="${L2_SEEN}${HDR_ORDER}"$'\n'
  LEGACY_SEEN="${LEGACY_SEEN}${LEGACY_HDR_ORDER}"$'\n'
  set +e
  DRIFT_JSON=$(node "${LOCAL_DIST}" drift "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --json 2>/dev/null)
  set -e
  BAD=$(echo "${DRIFT_JSON}" | jq -c '[.[].drifted[] | select(.type == "AWS::CloudFront::Distribution" or .type == "AWS::IAM::Role") | {logicalId, paths: [.changes[].path]}]')
  ROLE_CLEAN=$(echo "${DRIFT_JSON}" | jq '[.[].clean[] | select(.logicalId == "EdgeTrustRole")] | length')
  DISTS_CLEAN=$(echo "${DRIFT_JSON}" | jq '[.[].clean[] | select(.type == "AWS::CloudFront::Distribution")] | length')
  if [ "${BAD}" != "[]" ] || [ "${ROLE_CLEAN}" != "1" ] || [ "${DISTS_CLEAN}" != "3" ]; then
    echo "FAIL: drift read ${i} reported ${BAD} (EdgeTrustRole clean matches=${ROLE_CLEAN}, distributions clean=${DISTS_CLEAN} of 3); a list AWS returned in another order read as drift (#7761). Live orders just before it: role=${ROLE_ORDER} l2=${HDR_ORDER} legacy=${LEGACY_HDR_ORDER}" >&2
    exit 1
  fi
  echo "    read ${i} clean (role ${ROLE_ORDER}, L2 headers ${HDR_ORDER}, legacy headers ${LEGACY_HDR_ORDER})"
done
distinct() { printf '%s' "$1" | sort -u | grep -c . || true; }
ROLE_N=$(distinct "${ROLE_SEEN}")
L2_N=$(distinct "${L2_SEEN}")
LEGACY_N=$(distinct "${LEGACY_SEEN}")
if [ -z "${ROLE_BASELINE}" ] || { [ "${ROLE_N}" -lt 2 ] && [ "${L2_N}" -lt 2 ] && [ "${LEGACY_N}" -lt 2 ]; }; then
  echo "FAIL: #7761 arm is vacuous: no list was read in a second order (role baseline '${ROLE_BASELINE}', orders seen: role ${ROLE_N}, L2 headers ${L2_N}, legacy headers ${LEGACY_N})" >&2
  exit 1
fi
echo "    OK: orders seen over five reads: role ${ROLE_N} (with its baseline), L2 headers ${L2_N}, legacy headers ${LEGACY_N} (each with its sent order); every drift read clean (#7761)"

# --- Assertion: cdkd drift DETECTS an out-of-band console-style change ---
# Mutate the distribution Comment via update-distribution (the console path)
# and assert cdkd drift now exits 1 and names the changed key.
echo "==> Mutating distribution Comment out-of-band, then asserting drift detects it"
ETAG=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" \
  --query 'ETag' --output text)
CONF=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" \
  --query 'DistributionConfig' --output json)
# go-to-k/cdkd#6854: the same write switches the log bucket to AltLogBucket.
LOG_BUCKET_DOMAIN=$(echo "${STATE}" | jq -r '.outputs.LogBucketDomain // empty')
ALT_LOG_BUCKET_DOMAIN=$(echo "${STATE}" | jq -r '.outputs.AltLogBucketDomain // empty')
LIVE_LOG_BUCKET=$(echo "${CONF}" | jq -r '.Logging.Bucket')
if [ -z "${ALT_LOG_BUCKET_DOMAIN}" ] || [ -z "${LOG_BUCKET_DOMAIN}" ] || [ "${LIVE_LOG_BUCKET}" != "${LOG_BUCKET_DOMAIN}" ]; then
  echo "FAIL: #6854 premise: the distribution does not log to LogBucket (live '${LIVE_LOG_BUCKET}', LogBucketDomain '${LOG_BUCKET_DOMAIN}', AltLogBucketDomain '${ALT_LOG_BUCKET_DOMAIN}')" >&2
  exit 1
fi
DRIFTED_CONF=$(echo "${CONF}" | jq --arg alt "${ALT_LOG_BUCKET_DOMAIN}" \
  '.Comment = "drifted-out-of-band" | .Logging.Bucket = $alt')
echo "${DRIFTED_CONF}" > /tmp/cdkd-cf-drift-conf.json
aws cloudfront update-distribution --id "${DIST_ID}" --region "${REGION}" \
  --if-match "${ETAG}" \
  --distribution-config "file:///tmp/cdkd-cf-drift-conf.json" >/dev/null

set +e
DRIFT_JSON=$(node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --json 2>/dev/null)
set -e
# Scope the assertion to the distribution: it must now be in `drifted` with a
# Comment change. (The exit code is 1 once ANYTHING drifts, so we assert on the
# per-resource JSON instead of the exit code to stay distribution-scoped.)
DIST_COMMENT_DRIFT=$(echo "${DRIFT_JSON}" | jq '[.[].drifted[] | select(.type == "AWS::CloudFront::Distribution") | .changes[] | select(.path | test("Comment"))] | length')
if [ "${DIST_COMMENT_DRIFT}" -lt 1 ]; then
  echo "FAIL: cdkd drift did not detect the out-of-band Comment change on the distribution" >&2
  echo "${DRIFT_JSON}" | jq '.[].drifted[] | select(.type == "AWS::CloudFront::Distribution")' >&2
  exit 1
fi
echo "    OK: cdkd drift detected the out-of-band Comment change on the distribution"
# go-to-k/cdkd#6854: Logging.Bucket was a drift-unknown path, so the switch
# reported nothing.
DIST_LOG_BUCKET_DRIFT=$(echo "${DRIFT_JSON}" | jq '[.[].drifted[] | select(.type == "AWS::CloudFront::Distribution") | .changes[] | select(.path | test("Logging\\.Bucket$"))] | length')
if [ "${DIST_LOG_BUCKET_DRIFT}" -lt 1 ]; then
  echo "FAIL: cdkd drift did not detect the out-of-band Logging.Bucket switch on the distribution (#6854)" >&2
  echo "${DRIFT_JSON}" | jq '.[].drifted[] | select(.type == "AWS::CloudFront::Distribution")' >&2
  exit 1
fi
echo "    OK: cdkd drift detected the out-of-band Logging.Bucket switch (#6854)"

# Revert the out-of-band change so the disable+delete in Phase 2 starts from
# the cdkd-managed config (avoids an extra propagation cycle on a drifted config).
echo "==> Reverting the out-of-band change"
ETAG=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" \
  --query 'ETag' --output text)
echo "${CONF}" > /tmp/cdkd-cf-drift-conf.json
aws cloudfront update-distribution --id "${DIST_ID}" --region "${REGION}" \
  --if-match "${ETAG}" \
  --distribution-config "file:///tmp/cdkd-cf-drift-conf.json" >/dev/null
rm -f /tmp/cdkd-cf-drift-conf.json
echo "    OK: reverted; CloudFront::Distribution drift blind spot CLOSED"

# Issue #2613: the OAC and the OAI ids, and their pre-update description /
# comment, for the in-place update assertions after Phase 1.5. The pre-update
# values are checked so the post-update match cannot pass on a value that was
# already there.
OAC_ID=$(echo "${STATE}" | jq -r '.outputs.OACId // empty')
OAI_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::CloudFront::CloudFrontOriginAccessIdentity") | .value.physicalId] | if length == 1 then .[0] else empty end')
if [ -z "${OAC_ID}" ] || [ -z "${OAI_ID}" ]; then
  echo "FAIL: cdkd state carries no OAC id (OACId output='${OAC_ID}') or no single OAI record ('${OAI_ID}')" >&2
  exit 1
fi
oac_description() {
  aws cloudfront get-origin-access-control --id "${OAC_ID}" \
    --query 'OriginAccessControl.OriginAccessControlConfig.Description' --output text
}
oai_comment() {
  aws cloudfront get-cloud-front-origin-access-identity --id "${OAI_ID}" \
    --query 'CloudFrontOriginAccessIdentity.CloudFrontOriginAccessIdentityConfig.Comment' --output text
}
PRE_OAC_DESC=$(oac_description)
PRE_OAI_COMMENT=$(oai_comment)
if [ "${PRE_OAC_DESC}" != "OAC for S3 origin" ]; then
  echo "FAIL: OAC ${OAC_ID} description after create is '${PRE_OAC_DESC}', expected 'OAC for S3 origin'" >&2
  exit 1
fi
if [ "${PRE_OAI_COMMENT}" != "OAI for ${POLICY_BUCKET}" ]; then
  echo "FAIL: OAI ${OAI_ID} comment after create is '${PRE_OAI_COMMENT}', expected 'OAI for ${POLICY_BUCKET}'" >&2
  exit 1
fi

# --- Phase 1.5: UPDATE via the read-modify-write merge (#1371) --------
# Re-deploy with CDKD_TEST_UPDATE=true (new comment + narrowed geo
# allowlist). Before #1371 this UpdateDistribution failed unconditionally
# with "WebACLId is missing for the resource": the provider sent the
# template's DistributionConfig verbatim instead of merging it over the
# live config, so every member the template legitimately omits was absent
# from the read-modify-write payload.
echo "==> Phase 1.5: update (comment + geo allowlist through the #1371 merge, plus a bucket policy statement)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

# CloudFront's control-plane read-after-write is eventually consistent —
# poll briefly for the updated config to become visible.
UPDATED_OK=""
for _ in $(seq 1 12); do
  POST_CONF=$(aws cloudfront get-distribution-config --id "${DIST_ID}" --region "${REGION}" \
    --query 'DistributionConfig' --output json)
  POST_COMMENT=$(echo "${POST_CONF}" | jq -r '.Comment')
  POST_GEO_QTY=$(echo "${POST_CONF}" | jq -r '.Restrictions.GeoRestriction.Quantity')
  POST_GEO_JP=$(echo "${POST_CONF}" | jq '[.Restrictions.GeoRestriction.Items[]? | select(. == "JP")] | length')
  if [ "${POST_COMMENT}" = "S3 CloudFront Distribution (cdkd integration test, updated)" ] \
    && [ "${POST_GEO_QTY}" = "1" ] && [ "${POST_GEO_JP}" = "1" ]; then
    UPDATED_OK=1
    break
  fi
  sleep 5
done
if [ -z "${UPDATED_OK}" ]; then
  echo "FAIL: updated config not visible after Phase 1.5 (Comment='${POST_COMMENT}', GeoQty='${POST_GEO_QTY}') — the #1371 merge regressed" >&2
  exit 1
fi
# Template-carried members re-sent through the merge keep their value
# (the CDK L2 synthesizes IPV6Enabled: true, so this re-checks the #1370
# rename on the UPDATE path; the never-templated-member preserve side of
# #1371 is proven by the update SUCCEEDING at all — before the merge it
# failed on the template-omitted WebACLId).
POST_IPV6=$(echo "${POST_CONF}" | jq -r '.IsIPV6Enabled')
if [ "${POST_IPV6}" != "true" ]; then
  echo "FAIL: IsIPV6Enabled flipped to '${POST_IPV6}' across the #1371 merge update (expected true)" >&2
  exit 1
fi
echo "    OK: update applied (comment + geo narrowed to [JP]); #1370 rename holds on the update path (#1371 merge)"

# The origin custom header must SURVIVE the merge update: before #1373 the
# update path's absent-only required-field fill saw no (unrenamed)
# CustomHeaders member and wiped the live headers with { Quantity: 0 }.
POST_OCH_COUNT=$(echo "${POST_CONF}" \
  | jq '[.Origins.Items[].CustomHeaders.Items[]? | select(.HeaderName == "X-Cdkd-Test-Header" and .HeaderValue == "cdkd-integ")] | length')
if [ "${POST_OCH_COUNT}" != "1" ]; then
  echo "FAIL: origin custom header X-Cdkd-Test-Header wiped by the update merge (matches=${POST_OCH_COUNT}) — the #1373 rename regressed on the update path" >&2
  exit 1
fi
echo "    OK: OriginCustomHeaders survived the merge update (#1373 update-wipe closed)"

# The update re-sends the template's CacheBehaviors, so the #5393 Enabled
# derivation runs on the UpdateDistribution path too.
POST_TKG_JSON=$(tkg_of "${POST_CONF}")
if [ "$(echo "${POST_TKG_JSON}" | jq -c '{Enabled, Quantity, Items}')" != "${TKG_EXPECTED}" ]; then
  echo "FAIL: /private/* TrustedKeyGroups after Phase 1.5 is ${POST_TKG_JSON}, expected ${TKG_EXPECTED} (issue #5393 on the update path)" >&2
  exit 1
fi
echo "    OK: /private/* TrustedKeyGroups kept Enabled: true across the update (#5393)"

# go-to-k/cdkd#7741: the same update removed the /api/* behavior's MinTTL and
# Headers and the geo Locations; CloudFormation ends on MinTTL 0, no headers
# and RestrictionType none. The update itself used to be refused for the
# missing MinimumProtocolVersion and TTLs.
LEGACY_UPDATED=""
for _ in $(seq 1 12); do
  LEGACY_CONF=$(aws cloudfront get-distribution-config --id "${LEGACY_ID}" --region "${REGION}" \
    --query 'DistributionConfig' --output json)
  if [ "$(echo "${LEGACY_CONF}" | jq -r '.Comment')" = "cdkd #7741 legacy defaults (updated)" ]; then
    LEGACY_UPDATED=1
    break
  fi
  sleep 5
done
LEGACY_GOT=$(legacy_defaults "${LEGACY_CONF}")
LEGACY_WANT='{"d":{"MinTTL":0,"DefaultTTL":86400,"MaxTTL":31536000,"H":0,"Q":0,"C":"none"},"api":{"MinTTL":0,"H":0},"e":300,"oai":"","ssl":["TLSv1","TLSv1.1","TLSv1.2"],"geo":{"RestrictionType":"none","Quantity":0},"mpv":"TLSv1"}'
if [ -z "${LEGACY_UPDATED}" ] || [ "${LEGACY_GOT}" != "${LEGACY_WANT}" ]; then
  echo "FAIL: legacy distribution ${LEGACY_ID} after Phase 1.5 is ${LEGACY_GOT} (comment updated: ${LEGACY_UPDATED:-no}), expected CloudFormation's ${LEGACY_WANT} (#7741)" >&2
  exit 1
fi
echo "    OK: legacy distribution updated; removed MinTTL / Headers / Locations reset to CloudFormation's defaults (#7741)"

echo "==> Asserting cdkd drift is clean on the updated legacy distribution (#7741)"
set +e
DRIFT_JSON=$(node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --json 2>/dev/null)
set -e
LEGACY_CLEAN=$(echo "${DRIFT_JSON}" | jq '[.[].clean[] | select(.logicalId | startswith("LegacyDistribution"))] | length')
if [ "${LEGACY_CLEAN}" != "1" ]; then
  echo "FAIL: legacy distribution is not drift-clean after Phase 1.5 (clean matches=${LEGACY_CLEAN}); a filled default read as drift (#7741)" >&2
  echo "${DRIFT_JSON}" | jq '.[].drifted[] | select(.logicalId | startswith("LegacyDistribution"))' >&2
  exit 1
fi
echo "    OK: legacy distribution drift-clean after the update (#7741)"

# go-to-k/cdkd#7911: the same update changed the tenant-only distribution's
# comment and removed its parameter definition's Comment, as CloudFormation
# applies them. Before the fix the deploy above failed on this resource.
TENANT_WANT='{"c":"cdkd #7911 tenant-only (updated)","m":"tenant-only","s":{"DefaultValue":"d1","Required":false}}'
TENANT_GOT=""
for _ in $(seq 1 12); do
  TENANT_GOT=$(tenant_shape || true)
  [ "${TENANT_GOT}" = "${TENANT_WANT}" ] && break
  sleep 5
done
if [ "${TENANT_GOT}" != "${TENANT_WANT}" ]; then
  echo "FAIL: tenant-only distribution ${TENANT_ID} after Phase 1.5 is ${TENANT_GOT}, expected ${TENANT_WANT} (#7911)" >&2
  exit 1
fi
TENANT_CLEAN=$(echo "${DRIFT_JSON}" | jq '[.[].clean[] | select(.logicalId | startswith("TenantDistribution"))] | length')
if [ "${TENANT_CLEAN}" != "1" ]; then
  echo "FAIL: tenant-only distribution is not drift-clean after Phase 1.5 (clean matches=${TENANT_CLEAN}) (#7911)" >&2
  echo "${DRIFT_JSON}" | jq '.[].drifted[] | select(.logicalId | startswith("TenantDistribution"))' >&2
  exit 1
fi
echo "    OK: tenant-only distribution updated in place and drift-clean (#7911)"

# Issue #2613: the same update adds a bucket policy statement, an in-place
# PutBucketPolicy through the provider's update() and its recorded-region guard.
POST_SIDS=$(update_sid_count "${POLICY_BUCKET}")
if [ "${POST_SIDS}" != "1" ]; then
  echo "FAIL: bucket policy on ${POLICY_BUCKET} does not carry the UPDATE-mode statement after Phase 1.5 (matches=${POST_SIDS}; issue #2613: the bucket policy update() did not apply)" >&2
  exit 1
fi
echo "    OK: bucket policy updated in place (issue #2613)"

# Issue #2613: the same update changes the OAC description and the OAI
# comment, each an in-place update through its provider's update() and its
# recorded-region guard. The ids must not move: a replacement would also
# satisfy the new value.
POST_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
POST_OAC_ID=$(echo "${POST_STATE}" | jq -r '.outputs.OACId // empty')
POST_OAI_ID=$(echo "${POST_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::CloudFront::CloudFrontOriginAccessIdentity") | .value.physicalId] | if length == 1 then .[0] else empty end')
if [ "${POST_OAC_ID}" != "${OAC_ID}" ] || [ "${POST_OAI_ID}" != "${OAI_ID}" ]; then
  echo "FAIL: OAC / OAI id moved across Phase 1.5 (OAC ${OAC_ID} -> '${POST_OAC_ID}', OAI ${OAI_ID} -> '${POST_OAI_ID}'); expected an in-place update" >&2
  exit 1
fi
CF_UPDATED_OK=""
for _ in $(seq 1 12); do
  # A failed read is retried like an unpropagated one; a read failing on
  # every attempt ends in the FAIL below with the empty value it left.
  POST_OAC_DESC=$(oac_description || true)
  POST_OAI_COMMENT=$(oai_comment || true)
  if [ "${POST_OAC_DESC}" = "OAC for S3 origin (updated)" ] \
    && [ "${POST_OAI_COMMENT}" = "${PRE_OAI_COMMENT} (updated)" ]; then
    CF_UPDATED_OK=1
    break
  fi
  sleep 5
done
if [ -z "${CF_UPDATED_OK}" ]; then
  echo "FAIL: OAC description ('${POST_OAC_DESC}') or OAI comment ('${POST_OAI_COMMENT}') not updated after Phase 1.5 (issue #2613: the OAC / OAI update() did not apply)" >&2
  exit 1
fi
echo "    OK: OAC description and OAI comment updated in place (issue #2613)"

# --- Phase 2: destroy -------------------------------------------------
echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

# CloudFront destroy is slow — disable + propagation + delete. Wait up
# to ~20 minutes for the GetDistribution call to start returning NoSuch.
DIST_GONE=""
for _ in $(seq 1 80); do
  if gone_probe aws cloudfront get-distribution --id "${DIST_ID}" --region "${REGION}"; then
    DIST_GONE=1
    break
  fi
  sleep 15
done
if [ -z "${DIST_GONE}" ]; then
  echo "FAIL: CloudFront distribution ${DIST_ID} still exists ~20min after destroy" >&2
  exit 1
fi
echo "    OK: CloudFront distribution is gone"
LEGACY_GONE=""
for _ in $(seq 1 80); do
  if gone_probe aws cloudfront get-distribution --id "${LEGACY_ID}" --region "${REGION}"; then
    LEGACY_GONE=1
    break
  fi
  sleep 15
done
if [ -z "${LEGACY_GONE}" ]; then
  echo "FAIL: legacy CloudFront distribution ${LEGACY_ID} still exists ~20min after destroy (#7741)" >&2
  exit 1
fi
echo "    OK: legacy CloudFront distribution is gone (#7741)"
TENANT_GONE=""
for _ in $(seq 1 80); do
  if gone_probe aws cloudfront get-distribution --id "${TENANT_ID}" --region "${REGION}"; then
    TENANT_GONE=1
    break
  fi
  sleep 15
done
if [ -z "${TENANT_GONE}" ]; then
  echo "FAIL: tenant-only CloudFront distribution ${TENANT_ID} still exists ~20min after destroy (#7911)" >&2
  exit 1
fi
echo "    OK: tenant-only CloudFront distribution is gone (#7911)"

# The key group can only go once the distribution no longer references it,
# and the public key only once the key group is gone (#5393 arm).
assert_gone "CloudFront key group ${KG_ID} still exists after destroy" aws cloudfront get-key-group --id "${KG_ID}"
assert_gone "CloudFront public key ${PK_ID} still exists after destroy" aws cloudfront get-public-key --id "${PK_ID}"
assert_gone "IAM role ${EDGE_ROLE} still exists after destroy (#7761)" aws iam get-role --role-name "${EDGE_ROLE}"
echo "    OK: CloudFront key group and public key are gone"

# go-to-k/cdkd#6854: the two log buckets.
for domain in "${LOG_BUCKET_DOMAIN}" "${ALT_LOG_BUCKET_DOMAIN}"; do
  log_bucket="${domain%%.s3.*}"
  assert_gone "log bucket ${log_bucket} still exists after destroy" aws s3api head-bucket --bucket "${log_bucket}"
done
echo "    OK: both log buckets are gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> s3-cloudfront test passed (Tags backfill closed + clean destroy)"
