#!/usr/bin/env bash
# verify.sh — AWS::OpenSearchService::Domain CC-API GetAtt endpoint enrichment
# (failure-seeking).
#
# OpenSearch Domain has NO SDK provider → always CC-routed. Pre-fix,
# Fn::GetAtt(<Domain>, 'DomainEndpoint') / 'Arn' fell through the resolver's
# constructAttribute to the physicalId (the domain NAME) instead of the real
# *.es.amazonaws.com endpoint / arn:aws:es:... ARN. This fixture stores those
# GetAtts into SSM Parameters and asserts the stored values are the real
# endpoint / ARN, not the domain name.
#
# BSD/macOS-portable (no grep -P, no date -d). Real rc captured. Explicit PASS.
# NOTE: OpenSearch domain create + delete are SLOW (~15-20 min each).
#
# Step 2b (issue #6676) updates the access policy and `drift --revert`s an
# out-of-band change: Cloud Control reads back defaults the template never
# declared (`AdvancedOptions.override_main_response_version`, `AIMLOptions`)
# that `UpdateDomainConfig` refused on every update.
#
# Step 2c (issue #8716) fails an update of `EncryptionAtRestOptions` and deploys
# the restored template: the unsettled block AWS filled in must re-send only its
# declared leaves.
#
# Step 2d (issue #8724) leaves `AdvancedOptions` unsettled with `--no-rollback`
# and deploys a template that dropped one option: the next deploy's patch
# removes it (OpenSearch keeps an omitted advanced option either way).
#
# Runs ~100 min with Steps 2c and 2d (each domain update ~20-35 min).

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

STACK="CdkdOpenSearchDomainExample"
REGION="${AWS_REGION:-us-east-1}"
ENDPOINT_PARAM="/cdkd-integ/opensearch-domain/endpoint"
ARN_PARAM="/cdkd-integ/opensearch-domain/arn"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t osd-deploy.XXXXXX)"

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${ENDPOINT_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${ARN_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  rm -f "${DEPLOY_LOG}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if aws s3 ls "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} — clean up first." >&2
  exit 1
fi
aws ssm delete-parameter --name "${ENDPOINT_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
aws ssm delete-parameter --name "${ARN_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true

echo "==> Step 1: deploy (OpenSearch Domain via Cloud Control — SLOW, ~15-20 min)"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  # Surface the actual CREATE-failure reason first — a verbose rollback can
  # push it out of a plain `tail`, forcing a manual diagnostic re-deploy.
  echo "--- CREATE failure reason(s) ---" >&2
  grep -iE "Failed to create|CREATE failed for|Invalid|ValidationException|not valid|not authorized|exceeded|quota" "${DEPLOY_LOG}" >&2 || true
  echo "--- deploy log tail ---" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: deploy exited 0"

echo "==> Step 2 (LOAD-BEARING): assert GetAtt DomainEndpoint / Arn resolved to the REAL values"
ENDPOINT=$(aws ssm get-parameter --name "${ENDPOINT_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
ARN=$(aws ssm get-parameter --name "${ARN_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
echo "    DomainEndpoint = '${ENDPOINT}'  Arn = '${ARN}'"
case "${ENDPOINT}" in
  *.es.amazonaws.com)
    echo "    OK: DomainEndpoint is a real OpenSearch endpoint hostname"
    ;;
  *)
    echo "FAIL: DomainEndpoint is '${ENDPOINT}', not a *.es.amazonaws.com endpoint." >&2
    echo "      This is the CC-API physicalId-fallback bug (GetAtt returned the domain name)." >&2
    exit 1
    ;;
esac
case "${ARN}" in
  arn:aws:es:*:domain/*)
    echo "    OK: Arn is a real OpenSearch domain ARN"
    ;;
  *)
    echo "FAIL: Arn is '${ARN}', expected arn:aws:es:...:domain/..." >&2
    exit 1
    ;;
esac

echo "==> Step 2b: update the access policy, then drift --revert an out-of-band change (issue #6676)"
# Cloud Control reads back `AdvancedOptions.override_main_response_version` and
# `AIMLOptions` defaults the template never declared, and `UpdateDomainConfig`
# refused them on every update until cdkd drops them from the patch.
DOMAIN_NAME="cdkd-opensearch-getatt"
domain_policy() {
  aws opensearch describe-domain-config --domain-name "${DOMAIN_NAME}" --region "${REGION}" \
    --query 'DomainConfig.AccessPolicies.Options' --output text
}
wait_domain_settled() { # an out-of-band config change leaves the domain processing
  local i
  for i in $(seq 1 90); do
    [ "$(aws opensearch describe-domain --domain-name "${DOMAIN_NAME}" --region "${REGION}" \
      --query 'DomainStatus.Processing' --output text)" = "False" ] && return 0
    sleep 20
  done
  echo "FAIL: domain ${DOMAIN_NAME} still processing after 30 min" >&2
  exit 1
}
CDKD_TEST_UPDATE=policy node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
case "$(domain_policy)" in
  *ESHttpGet*) echo "    OK: the update reached AWS (policy allows es:ESHttpGet)" ;;
  *) echo "FAIL: access policy after the update lacks es:ESHttpGet: $(domain_policy)" >&2; exit 1 ;;
esac
wait_domain_settled

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
aws opensearch update-domain-config --domain-name "${DOMAIN_NAME}" --region "${REGION}" \
  --access-policies "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"AWS\":\"arn:aws:iam::${ACCOUNT_ID}:root\"},\"Action\":\"es:ESHttpHead\",\"Resource\":\"arn:aws:es:${REGION}:${ACCOUNT_ID}:domain/${DOMAIN_NAME}/*\"}]}" \
  >/dev/null
wait_domain_settled
case "$(domain_policy)" in
  *ESHttpHead*) ;;
  *) echo "FAIL: the out-of-band policy change did not land: $(domain_policy)" >&2; exit 1 ;;
esac
CDKD_TEST_UPDATE=policy node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
case "$(domain_policy)" in
  *ESHttpHead*) echo "FAIL: drift --revert left the out-of-band policy: $(domain_policy)" >&2; exit 1 ;;
  *ESHttpGet*) ;;
  *) echo "FAIL: access policy after drift --revert lacks es:ESHttpGet: $(domain_policy)" >&2; exit 1 ;;
esac
CDKD_TEST_UPDATE=policy node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    OK: drift --revert restored the policy and drift is clean"

echo "==> Step 2c: a failed update leaves EncryptionAtRestOptions unsettled; the restored template deploys (issue #8716)"
# AWS fills `KmsKeyId` / `EncryptionMode` beside the declared `Enabled: true`.
# Disabling encryption at rest is refused, which leaves the block unsettled;
# every later send of it (the rollback's revert, the restored template's
# deploy) re-sent the template's whole block, dropping `KmsKeyId`, and
# OpenSearch refused that `NotUpdatable` until the stack was destroyed.
kms_key() {
  aws opensearch describe-domain --domain-name "${DOMAIN_NAME}" --region "${REGION}" \
    --query 'DomainStatus.EncryptionAtRestOptions.KmsKeyId' --output text
}
KMS_BEFORE="$(kms_key)"
case "${KMS_BEFORE}" in
  ""|None) echo "FAIL: the domain holds no KMS key; the arm's premise (an AWS-filled member) is gone" >&2; exit 1 ;;
esac
set +e
CDKD_TEST_UPDATE=policy,encryption-off node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${DEPLOY_LOG}" 2>&1
OFF_RC=$?
set -e
if [ "${OFF_RC}" -eq 0 ]; then
  echo "FAIL: disabling encryption at rest deployed; the arm needs AWS to refuse it" >&2
  exit 1
fi
if ! grep -q "EncryptionAtRestOptions" "${DEPLOY_LOG}"; then
  echo "FAIL: the refused update does not name EncryptionAtRestOptions" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -q "reverting what the failed UPDATE of Domain[0-9A-F]* (AWS::OpenSearchService::Domain) left unsettled" "${DEPLOY_LOG}"; then
  echo "FAIL: the failed update left nothing unsettled; the arm's premise is gone" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if grep -q "the automatic rollback could not revert" "${DEPLOY_LOG}"; then
  echo "FAIL: the rollback's revert of the unchanged-in-AWS block was refused (issue #8716)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: disabling was refused and the rollback reverted"
wait_domain_settled
set +e
CDKD_TEST_UPDATE=policy node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${DEPLOY_LOG}" 2>&1
RESTORE_RC=$?
set -e
if [ "${RESTORE_RC}" -ne 0 ]; then
  echo "FAIL: the restored template's deploy exited ${RESTORE_RC} (issue #8716)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if [ "$(kms_key)" != "${KMS_BEFORE}" ]; then
  echo "FAIL: the domain's KMS key changed: ${KMS_BEFORE} -> $(kms_key)" >&2
  exit 1
fi
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
if [ -z "${STATE_JSON}" ]; then
  echo "FAIL: could not read the state record s3://${STATE_BUCKET}/${STATE_KEY}" >&2
  exit 1
fi
case "${STATE_JSON}" in
  *'"unsettledProperties"'*)
    echo "FAIL: the record still names unsettled properties after the restored deploy" >&2
    exit 1
    ;;
esac
echo "    OK: the restored template deployed, the KMS key stayed and nothing is unsettled"

echo "==> Step 2d: a failed update leaves AdvancedOptions unsettled; its next deploy removes the dropped option (issue #8724)"
# The re-send of an unsettled block sends only its declared leaves (#8716);
# the member the template dropped must still be removed, from the record's
# own value, while the defaults AWS filled in beside it stay.
advanced_options() {
  aws opensearch describe-domain-config --domain-name "${DOMAIN_NAME}" --region "${REGION}" \
    --query 'DomainConfig.AdvancedOptions.Options' --output json
}
CDKD_TEST_UPDATE=policy,advanced-two node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_domain_settled
case "$(advanced_options)" in
  *indices.fielddata.cache.size*) ;;
  *) echo "FAIL: the declared option did not land: $(advanced_options)" >&2; exit 1 ;;
esac
set +e
CDKD_TEST_UPDATE=policy,advanced-one,encryption-off node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback > "${DEPLOY_LOG}" 2>&1
FAILED_RC=$?
set -e
if [ "${FAILED_RC}" -eq 0 ]; then
  echo "FAIL: disabling encryption at rest deployed; the arm needs AWS to refuse it" >&2
  exit 1
fi
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
if [ -z "${STATE_JSON}" ]; then
  echo "FAIL: could not read the state record s3://${STATE_BUCKET}/${STATE_KEY}" >&2
  exit 1
fi
if ! printf '%s' "${STATE_JSON}" | jq -e '[.resources[] | select(.resourceType == "AWS::OpenSearchService::Domain") | .unsettledProperties // [] | index("AdvancedOptions")] | any' >/dev/null; then
  echo "FAIL: the refused update left AdvancedOptions settled; the arm's premise is gone" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
case "$(advanced_options)" in
  *indices.fielddata.cache.size*) ;;
  *) echo "FAIL: the refused update removed the option already; the arm's premise is gone" >&2; exit 1 ;;
esac
wait_domain_settled
set +e
CDKD_TEST_UPDATE=policy,advanced-one node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose > "${DEPLOY_LOG}" 2>&1
NEXT_RC=$?
set -e
if [ "${NEXT_RC}" -ne 0 ]; then
  echo "FAIL: the deploy after the refused update exited ${NEXT_RC}" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
# What cdkd sent, from the patch's debug line (operations and paths only):
# the member the record declared and the template dropped is removed, the one
# the template keeps goes as its own leaf, and the block is never re-sent
# whole. Whether AWS then drops the option is OpenSearch's: an omitted advanced
# option keeps its value on `UpdateDomainConfig` (measured for #6676, see
# src/provisioning/cc-read-back-default-paths.ts), as under CloudFormation,
# so the arm asserts the patch, not the domain.
PATCH_LINES="$(grep 'patch operations for Domain' "${DEPLOY_LOG}" || true)"
case "${PATCH_LINES}" in
  *'"op":"remove","path":"/AdvancedOptions/indices.fielddata.cache.size"'*) ;;
  *)
    echo "FAIL: the deploy did not remove the dropped option (issue #8724): ${PATCH_LINES}" >&2
    exit 1
    ;;
esac
case "${PATCH_LINES}" in
  *'"path":"/AdvancedOptions"}'*|*'"path":"/AdvancedOptions",'*)
    echo "FAIL: the deploy re-sent AdvancedOptions whole (issue #8716): ${PATCH_LINES}" >&2
    exit 1
    ;;
esac
wait_domain_settled
case "$(advanced_options)" in
  *indices.query.bool.max_clause_count*) ;;
  *) echo "FAIL: the declared option is gone: $(advanced_options)" >&2; exit 1 ;;
esac
if [ "$(kms_key)" != "${KMS_BEFORE}" ]; then
  echo "FAIL: the domain's KMS key changed: ${KMS_BEFORE} -> $(kms_key)" >&2
  exit 1
fi
echo "    OK: the deploy removed the dropped option in its patch and the KMS key stayed"

echo "==> Step 3: destroy (SLOW, ~15-20 min)"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: destroy exited 0"

echo "==> Step 4: assert 0 orphans"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "SSM parameter ${ENDPOINT_PARAM} still exists after destroy" aws ssm get-parameter --name "${ENDPOINT_PARAM}" --region "${REGION}"
DOM_LEFT=$(aws opensearch list-domain-names --region "${REGION}" \
  --query "DomainNames[?contains(DomainName, 'cdkd-opensearch')] | length(@)" \
  --output text)
if [ "${DOM_LEFT}" != "0" ]; then
  echo "FAIL: ${DOM_LEFT} OpenSearch domain(s) still exist after destroy (orphan)" >&2
  exit 1
fi
echo "    OK: 0 orphans (state + SSM params + domain all gone)"

echo ""
echo "==> opensearch-domain-getatt test passed: GetAtt DomainEndpoint/Arn resolved to the real values, clean destroy 0 orphans"
trap - EXIT INT TERM
