#!/usr/bin/env bash
# verify.sh — cdkd Cloud Control update of a member the read model masks
# (go-to-k/cdkd#8504).
#
# An AWS::EC2::VerifiedAccessTrustProvider declaring OidcOptions: Cloud Control
# reads OidcOptions.ClientSecret back as the literal `REDACTED` and applies an
# update patch onto that read, so before the fix every update that left
# OidcOptions out of its patch (a Tags-only one included) failed with "Value of
# parameter ClientSecret in OidcOptions ... can not be REDACTED".
#
# Phases:
#   1. Deploy the trust provider (Phase tag `create`); assert it exists on the
#      Cloud Control route with the tag.
#   2. Re-deploy with CDKD_TEST_UPDATE=true, which changes ONLY the Phase tag.
#      Assert the deploy succeeds, the tag reached AWS, and the provider is the
#      same one (in place). A pre-fix run fails this phase at its deploy, and
#      the FAIL line names #8504.
#   3. Change the description out of band (go-to-k/cdkd#8506). `cdkd drift`
#      reports the description and nothing under OidcOptions;
#      `cdkd drift --revert` must restore it (a pre-fix revert sent the
#      read model's REDACTED secret and failed, and its FAIL line names
#      #8506), and the next `cdkd drift` reports nothing. 3b: with the
#      observed baseline dropped, `cdkd drift` against the template must be
#      clean (a pre-fix run reported the secret against REDACTED).
#   3c. (go-to-k/cdkd#8729) CDKD_TEST_SSE_STEP adds a second provider with
#      SseSpecification (customer managed key), then removes SseSpecification
#      (AWS keeps the key), then removes OidcOptions. A pre-fix run fails the
#      last deploy with "Invalid value for parameter KmsKeyArn" (the #8165
#      re-send removed only KmsKeyArn, leaving the undeclared SseSpecification
#      half there). Assert the deploy succeeds and AWS keeps both members, as
#      CloudFormation does.
#   4. Destroy; assert the providers, the key and the state file are gone.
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

STACK="CdkdCcReadMaskedMembersExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# The stack's policy reference name: the one deterministic handle on the
# provider (its id is AWS-generated).
POLICY_REFERENCE_NAME="cdkdreadmasked"
# The #8729 arm's provider and its key's alias (lib/cc-read-masked-members-stack.ts).
SSE_POLICY_REFERENCE_NAME="cdkdreadmaskedsse"
SSE_KEY_ALIAS="alias/cdkd-integ-read-masked-sse"
SSE_LOG="${TMPDIR:-/tmp}/cdkd-8729-sse.$$.log"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
UPDATE_LOG="${TMPDIR:-/tmp}/cdkd-8504-update.$$.log"
DRIFT_LOG="${TMPDIR:-/tmp}/cdkd-8506-drift.$$.log"
REVERT_LOG="${TMPDIR:-/tmp}/cdkd-8506-revert.$$.log"
# The description the stack declares (lib/cc-read-masked-members-stack.ts).
DECLARED_DESCRIPTION="cdkd integ cc-read-masked-members"

CLEANED_UP=0

# The ids of every trust provider carrying this fixture's policy reference name.
provider_ids() { # usage: provider_ids [<policy reference name>]
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" \
    --query "VerifiedAccessTrustProviders[?PolicyReferenceName=='${1:-${POLICY_REFERENCE_NAME}}'].VerifiedAccessTrustProviderId" \
    --output text
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${UPDATE_LOG}" "${DRIFT_LOG}" "${REVERT_LOG}" "${SSE_LOG}"
  # Accepting arm first: the name is a literal, but the guard keeps an edit
  # that empties it from sweeping every trust provider in the account.
  case "${POLICY_REFERENCE_NAME}" in
    cdkdreadmasked)
      for id in $(provider_ids) $(provider_ids "${SSE_POLICY_REFERENCE_NAME}"); do
        aws ec2 delete-verified-access-trust-provider --region "${REGION}" \
          --verified-access-trust-provider-id "${id}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "WARN: teardown sweep refused — '${POLICY_REFERENCE_NAME}' is not this fixture's policy reference name" >&2
      ;;
  esac
  # The #8729 arm's key, found by its literal alias (deleted after the providers).
  SSE_KEY_ID="$(aws kms describe-key --region "${REGION}" --key-id "${SSE_KEY_ALIAS}" \
    --query KeyMetadata.KeyId --output text 2>/dev/null)"
  if [ -n "${SSE_KEY_ID}" ] && [ "${SSE_KEY_ID}" != "None" ]; then
    aws kms delete-alias --region "${REGION}" --alias-name "${SSE_KEY_ALIAS}" >/dev/null 2>&1 || true
    aws kms schedule-key-deletion --region "${REGION}" --key-id "${SSE_KEY_ID}" \
      --pending-window-in-days 7 >/dev/null 2>&1 || true
  fi
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

phase_tag() { # usage: phase_tag <id> -> the provider's Phase tag value
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" \
    --verified-access-trust-provider-ids "$1" \
    --query "VerifiedAccessTrustProviders[0].Tags[?Key=='Phase'].Value | [0]" --output text
}

# --- Phase 1: deploy -------------------------------------------------------
echo "==> Phase 1: deploy the trust provider with OidcOptions"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

PROVIDER_ID="$(provider_ids)"
case "${PROVIDER_ID}" in
  *[[:space:]]*) echo "FAIL: expected exactly one trust provider named ${POLICY_REFERENCE_NAME}, got several: ${PROVIDER_ID}" >&2; exit 1 ;;
  vatp-*) : ;;
  *) echo "FAIL: expected exactly one trust provider named ${POLICY_REFERENCE_NAME}, got '${PROVIDER_ID}'" >&2; exit 1 ;;
esac
if [ "$(phase_tag "${PROVIDER_ID}")" != "create" ]; then
  echo "FAIL: trust provider ${PROVIDER_ID} Phase tag is '$(phase_tag "${PROVIDER_ID}")', expected 'create'" >&2
  exit 1
fi
# Premise: the arm is about the Cloud Control route's read model.
ROUTE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq -r '[.resources[] | select(.resourceType == "AWS::EC2::VerifiedAccessTrustProvider") | .provisionedBy] | join(",")')"
if [ "${ROUTE}" != "cc-api" ]; then
  echo "FAIL: trust provider provisionedBy is '${ROUTE}', expected 'cc-api' (the premise of the #8504 arm)" >&2
  exit 1
fi
echo "    trust provider ${PROVIDER_ID} created on the Cloud Control route, Phase=create"

# --- Phase 2: Tags-only update (go-to-k/cdkd#8504) --------------------------
echo "==> Phase 2: re-deploy changing only the Phase tag"
set +e
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${UPDATE_LOG}" 2>&1
UPDATE_EXIT=$?
set -e
cat "${UPDATE_LOG}"
if [ "${UPDATE_EXIT}" -ne 0 ]; then
  if grep -q 'can not be REDACTED' "${UPDATE_LOG}"; then
    echo "FAIL (issue #8504): the Tags-only update sent the read model's REDACTED client secret; the declared OidcOptions must be re-sent with every Cloud Control update" >&2
  else
    echo "FAIL: the Tags-only update failed (exit ${UPDATE_EXIT})" >&2
  fi
  exit 1
fi
if [ "$(provider_ids)" != "${PROVIDER_ID}" ]; then
  echo "FAIL: the Tags-only update replaced the trust provider (${PROVIDER_ID} -> '$(provider_ids)')" >&2
  exit 1
fi
P2_TAG=""
for _ in $(seq 1 12); do
  P2_TAG="$(phase_tag "${PROVIDER_ID}")"
  [ "${P2_TAG}" = "update" ] && break
  sleep 5
done
if [ "${P2_TAG}" != "update" ]; then
  echo "FAIL (issue #8504): trust provider ${PROVIDER_ID} Phase tag is '${P2_TAG}' after the update, expected 'update'" >&2
  exit 1
fi
echo "    the Tags-only update applied in place: Phase=update on ${PROVIDER_ID}"

# --- Phase 3: drift --revert of an out-of-band change (go-to-k/cdkd#8506) ---
description_of() { # usage: description_of <id>
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" \
    --verified-access-trust-provider-ids "$1" \
    --query "VerifiedAccessTrustProviders[0].Description" --output text
}
echo "==> Phase 3: change the description out of band, then drift and drift --revert"
aws ec2 modify-verified-access-trust-provider --region "${REGION}" \
  --verified-access-trust-provider-id "${PROVIDER_ID}" --description "cdkd integ out of band" >/dev/null
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DRIFT_LOG}" 2>&1
DRIFT_EXIT=$?
set -e
cat "${DRIFT_LOG}"
# The change row's AWS side (`+ <path>: <value>`), not any line naming the key.
if [ "${DRIFT_EXIT}" -ne 1 ] || ! grep -qF '+ Description: cdkd integ out of band' "${DRIFT_LOG}"; then
  echo "FAIL: cdkd drift did not report the out-of-band description (exit ${DRIFT_EXIT})" >&2
  exit 1
fi
# Regression net only: the observed baseline holds REDACTED as well (Phase 3b proves the rule).
if grep -q 'ClientSecret\|OidcOptions' "${DRIFT_LOG}"; then
  echo "FAIL (issue #8506): cdkd drift reported the masked OidcOptions client secret, which AWS never shows" >&2
  exit 1
fi
set +e
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${REVERT_LOG}" 2>&1
REVERT_EXIT=$?
set -e
cat "${REVERT_LOG}"
if [ "${REVERT_EXIT}" -ne 0 ]; then
  if grep -q 'can not be REDACTED' "${REVERT_LOG}"; then
    echo "FAIL (issue #8506): drift --revert sent the read model's REDACTED client secret; it must send the template's OidcOptions" >&2
  else
    echo "FAIL: drift --revert failed (exit ${REVERT_EXIT})" >&2
  fi
  exit 1
fi
P3_DESCRIPTION=""
for _ in $(seq 1 12); do
  P3_DESCRIPTION="$(description_of "${PROVIDER_ID}")"
  [ "${P3_DESCRIPTION}" = "${DECLARED_DESCRIPTION}" ] && break
  sleep 5
done
if [ "${P3_DESCRIPTION}" != "${DECLARED_DESCRIPTION}" ]; then
  echo "FAIL (issue #8506): description is '${P3_DESCRIPTION}' after drift --revert, expected '${DECLARED_DESCRIPTION}'" >&2
  exit 1
fi
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DRIFT_LOG}" 2>&1
DRIFT_EXIT=$?
set -e
if [ "${DRIFT_EXIT}" -ne 0 ]; then
  cat "${DRIFT_LOG}"
  echo "FAIL (issue #8506): cdkd drift still reports drift after the revert (exit ${DRIFT_EXIT})" >&2
  exit 1
fi
echo "    drift --revert restored the description; drift is clean"

# The deploy's observed baseline captured REDACTED too, so the checks above
# compare REDACTED with REDACTED. Against the TEMPLATE baseline (a record with
# no observed baseline) a pre-fix drift compared the declared secret with
# REDACTED and reported it on every run.
echo "==> Phase 3b: drift against the template baseline (observedProperties dropped)"
STRIPPED_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq '(.resources[] | select(.resourceType == "AWS::EC2::VerifiedAccessTrustProvider")) |= del(.observedProperties)')"
if [ "$(jq '[.resources[] | select(.resourceType == "AWS::EC2::VerifiedAccessTrustProvider" and (has("observedProperties") | not))] | length' <<<"${STRIPPED_STATE}")" != "1" ]; then
  echo "FAIL: could not drop the trust provider's observed baseline (the Phase 3b check would be vacuous)" >&2
  exit 1
fi
aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" <<<"${STRIPPED_STATE}" >/dev/null
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DRIFT_LOG}" 2>&1
DRIFT_EXIT=$?
set -e
if [ "${DRIFT_EXIT}" -ne 0 ]; then
  cat "${DRIFT_LOG}"
  if grep -q 'ClientSecret' "${DRIFT_LOG}"; then
    echo "FAIL (issue #8506): cdkd drift compared the template's client secret with the read model's REDACTED" >&2
  else
    echo "FAIL: cdkd drift against the template baseline reported drift (exit ${DRIFT_EXIT})" >&2
  fi
  exit 1
fi
echo "    drift against the template baseline is clean"

# --- Phase 3c: an update beside an undeclared SseSpecification (go-to-k/cdkd#8729)
sse_of() { # usage: sse_of <id> -> "<CustomerManagedKeyEnabled> <KmsKeyArn>"
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" \
    --verified-access-trust-provider-ids "$1" \
    --query "VerifiedAccessTrustProviders[0].[SseSpecification.CustomerManagedKeyEnabled, SseSpecification.KmsKeyArn]" \
    --output text
}
client_id_of() { # usage: client_id_of <id>
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" \
    --verified-access-trust-provider-ids "$1" \
    --query "VerifiedAccessTrustProviders[0].OidcOptions.ClientId" --output text
}
echo "==> Phase 3c: a customer-managed-key provider, SseSpecification dropped, then OidcOptions dropped"
for step in declared sse-dropped oidc-dropped; do
  set +e
  CDKD_TEST_UPDATE=true CDKD_TEST_SSE_STEP="${step}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${SSE_LOG}" 2>&1
  STEP_EXIT=$?
  set -e
  cat "${SSE_LOG}"
  if [ "${STEP_EXIT}" -ne 0 ]; then
    if grep -q 'Invalid value for parameter KmsKeyArn' "${SSE_LOG}"; then
      echo "FAIL (issue #8729): step ${step}: the re-send removed only SseSpecification.KmsKeyArn; the whole undeclared SseSpecification must go" >&2
    else
      echo "FAIL: step ${step} deploy failed (exit ${STEP_EXIT})" >&2
    fi
    exit 1
  fi
  if [ "${step}" = "declared" ]; then
    SSE_PROVIDER_ID="$(provider_ids "${SSE_POLICY_REFERENCE_NAME}")"
    case "${SSE_PROVIDER_ID}" in
      vatp-*) case "${SSE_PROVIDER_ID}" in *[[:space:]]*) echo "FAIL: several providers named ${SSE_POLICY_REFERENCE_NAME}: ${SSE_PROVIDER_ID}" >&2; exit 1 ;; esac ;;
      *) echo "FAIL: expected one provider named ${SSE_POLICY_REFERENCE_NAME}, got '${SSE_PROVIDER_ID}'" >&2; exit 1 ;;
    esac
    SSE_ROUTE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
      | jq -r '.resources.SseTrustProvider.provisionedBy // empty')"
    if [ "${SSE_ROUTE}" != "cc-api" ]; then
      echo "FAIL: SseTrustProvider provisionedBy is '${SSE_ROUTE}', expected 'cc-api' (the premise of the #8729 arm)" >&2
      exit 1
    fi
    SSE_HELD="$(sse_of "${SSE_PROVIDER_ID}")"
    case "${SSE_HELD}" in
      True*arn:aws:kms:*) : ;;
      *) echo "FAIL: provider ${SSE_PROVIDER_ID} SseSpecification is '${SSE_HELD}', expected a customer managed key" >&2; exit 1 ;;
    esac
    SSE_KEY_ARN="${SSE_HELD##*[[:space:]]}"
  elif [ "$(provider_ids "${SSE_POLICY_REFERENCE_NAME}")" != "${SSE_PROVIDER_ID}" ]; then
    echo "FAIL: step ${step} replaced the provider (${SSE_PROVIDER_ID} -> '$(provider_ids "${SSE_POLICY_REFERENCE_NAME}")')" >&2
    exit 1
  fi
done
# CloudFormation's measured end state: both removals keep what AWS holds.
if [ "$(sse_of "${SSE_PROVIDER_ID}")" != "${SSE_HELD}" ]; then
  echo "FAIL (issue #8729): SseSpecification is '$(sse_of "${SSE_PROVIDER_ID}")', expected the kept '${SSE_HELD}'" >&2
  exit 1
fi
if [ "$(client_id_of "${SSE_PROVIDER_ID}")" != "cdkd-integ-read-masked-sse" ]; then
  echo "FAIL (issue #8729): OidcOptions.ClientId is '$(client_id_of "${SSE_PROVIDER_ID}")', expected the kept 'cdkd-integ-read-masked-sse'" >&2
  exit 1
fi
echo "    OidcOptions removed beside the undeclared SseSpecification; AWS keeps both, as CloudFormation"

# --- Phase 4: destroy --------------------------------------------------------
echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "trust provider ${PROVIDER_ID} still exists after destroy" \
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" --verified-access-trust-provider-ids "${PROVIDER_ID}"
assert_gone "trust provider ${SSE_PROVIDER_ID} still exists after destroy" \
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" --verified-access-trust-provider-ids "${SSE_PROVIDER_ID}"
SSE_KEY_STATE="$(aws kms describe-key --region "${REGION}" --key-id "${SSE_KEY_ARN}" --query KeyMetadata.KeyState --output text)"
if [ "${SSE_KEY_STATE}" != "PendingDeletion" ]; then
  echo "FAIL: key ${SSE_KEY_ARN} is '${SSE_KEY_STATE}' after destroy, expected PendingDeletion" >&2
  exit 1
fi
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — a Cloud Control trust provider with OidcOptions updated in place on a Tags-only deploy (#8504), drift --revert restored an out-of-band change (#8506), OidcOptions was removed beside an undeclared SseSpecification (#8729), and both were destroyed"
