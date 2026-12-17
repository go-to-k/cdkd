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
#   3. Destroy; assert the provider and the state file are gone.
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
LOCAL_DIST="${PWD}/../../../dist/cli.js"
UPDATE_LOG="${TMPDIR:-/tmp}/cdkd-8504-update.$$.log"

CLEANED_UP=0

# The ids of every trust provider carrying this fixture's policy reference name.
provider_ids() {
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" \
    --query "VerifiedAccessTrustProviders[?PolicyReferenceName=='${POLICY_REFERENCE_NAME}'].VerifiedAccessTrustProviderId" \
    --output text
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${UPDATE_LOG}"
  # Accepting arm first: the name is a literal, but the guard keeps an edit
  # that empties it from sweeping every trust provider in the account.
  case "${POLICY_REFERENCE_NAME}" in
    cdkdreadmasked)
      for id in $(provider_ids); do
        aws ec2 delete-verified-access-trust-provider --region "${REGION}" \
          --verified-access-trust-provider-id "${id}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "WARN: teardown sweep refused — '${POLICY_REFERENCE_NAME}' is not this fixture's policy reference name" >&2
      ;;
  esac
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

# --- Phase 3: destroy --------------------------------------------------------
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "trust provider ${PROVIDER_ID} still exists after destroy" \
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" --verified-access-trust-provider-ids "${PROVIDER_ID}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — a Cloud Control trust provider with OidcOptions updated in place on a Tags-only deploy (#8504) and was destroyed"
