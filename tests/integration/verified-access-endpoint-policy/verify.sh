#!/usr/bin/env bash
# verify.sh — cdkd Cloud Control update of a Verified Access endpoint beside an
# undeclared SseSpecification AWS kept (go-to-k/cdkd#8729).
#
# Cloud Control builds an update request from its read model, which still holds
# the endpoint's SseSpecification after the template dropped it (AWS keeps the
# key, as under CloudFormation). Removing the endpoint's policy then sent that
# SseSpecification along, and EC2 failed the update with "An internal error has
# occurred" (HTTP 500). CloudFormation's template-only request completes it: the
# policy ends disabled and empty, the key kept. cdkd now re-sends an unnamed
# refusal once without the undeclared members whose removal
# CC_TOP_LEVEL_REMOVALS records as kept (#8735).
#
# Phases (each endpoint create / delete takes about 20 minutes):
#   1. Deploy the endpoint with SseSpecification and a policy; assert it is on
#      the Cloud Control route, encrypted with the key, the policy enabled.
#   2. CDKD_TEST_STEP=sse-dropped: assert the deploy succeeds in place and AWS
#      keeps the key.
#   3. CDKD_TEST_STEP=policy-dropped: assert the deploy succeeds in place (a
#      pre-fix run fails here with "An internal error has occurred" and the
#      FAIL line names #8729), the policy is disabled and empty, and AWS keeps
#      the key.
#   4. Destroy; assert the endpoint, group, instance, trust provider and the
#      state file are gone and the key is pending deletion.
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

STACK="CdkdVerifiedAccessEndpointPolicyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# The tag every Verified Access resource and the VPC carry, and the key's alias
# (lib/verified-access-endpoint-policy-stack.ts): the fixture's deterministic handles.
TAG_VALUE="verified-access-endpoint-policy"
KEY_ALIAS="alias/cdkd-integ-va-endpoint-policy"
# The endpoint create / delete takes about 20 minutes; Cloud Control's wait must outlast it.
TIMEOUTS=(--resource-timeout AWS::EC2::VerifiedAccessEndpoint=60m)
DEPLOY_LOG="${TMPDIR:-/tmp}/cdkd-8729-va-endpoint.$$.log"

CLEANED_UP=0

tagged() { # usage: tagged <describe-verb> <list key> <id key> -> ids carrying the fixture tag
  aws ec2 "$1" --region "${REGION}" --filters "Name=tag:cdkd-integ,Values=${TAG_VALUE}" \
    --query "$2[].$3" --output text
}
# A deleted endpoint stays listed for a while (status `deleted`): never counted.
endpoint_ids() {
  aws ec2 describe-verified-access-endpoints --region "${REGION}" \
    --filters "Name=tag:cdkd-integ,Values=${TAG_VALUE}" \
    --query "VerifiedAccessEndpoints[?Status.Code!='deleted'].VerifiedAccessEndpointId" --output text
}
group_ids() { tagged describe-verified-access-groups VerifiedAccessGroups VerifiedAccessGroupId; }
instance_ids() { tagged describe-verified-access-instances VerifiedAccessInstances VerifiedAccessInstanceId; }
provider_ids() { tagged describe-verified-access-trust-providers VerifiedAccessTrustProviders VerifiedAccessTrustProviderId; }

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DEPLOY_LOG}"
  # Accepting arm first: the tag value is a literal, but the guard keeps an
  # edit that empties it from sweeping every Verified Access resource.
  case "${TAG_VALUE}" in
    verified-access-?*)
      # Re-sent each round: a delete sent while a crashed run's endpoint is
      # still pending or updating is refused, and would leak everything below.
      for _ in $(seq 1 60); do
        LEFT="$(aws ec2 describe-verified-access-endpoints --region "${REGION}" \
          --filters "Name=tag:cdkd-integ,Values=${TAG_VALUE}" \
          --query "VerifiedAccessEndpoints[?Status.Code!='deleted' && Status.Code!='deleting'].VerifiedAccessEndpointId" --output text)"
        for id in ${LEFT}; do
          aws ec2 delete-verified-access-endpoint --region "${REGION}" --verified-access-endpoint-id "${id}" >/dev/null 2>&1
        done
        [ -z "$(endpoint_ids)" ] && break
        sleep 30
      done
      for id in $(group_ids); do
        aws ec2 delete-verified-access-group --region "${REGION}" --verified-access-group-id "${id}" >/dev/null 2>&1
      done
      for vai in $(instance_ids); do
        for tp in $(provider_ids); do
          aws ec2 detach-verified-access-trust-provider --region "${REGION}" \
            --verified-access-instance-id "${vai}" --verified-access-trust-provider-id "${tp}" >/dev/null 2>&1
        done
      done
      sleep 20
      for id in $(provider_ids); do
        aws ec2 delete-verified-access-trust-provider --region "${REGION}" --verified-access-trust-provider-id "${id}" >/dev/null 2>&1
      done
      for id in $(instance_ids); do
        aws ec2 delete-verified-access-instance --region "${REGION}" --verified-access-instance-id "${id}" >/dev/null 2>&1
      done
      for vpc in $(tagged describe-vpcs Vpcs VpcId); do
        for sg in $(aws ec2 describe-security-groups --region "${REGION}" --filters "Name=vpc-id,Values=${vpc}" \
          --query "SecurityGroups[?GroupName!='default'].GroupId" --output text); do
          aws ec2 delete-security-group --region "${REGION}" --group-id "${sg}" >/dev/null 2>&1
        done
        for subnet in $(aws ec2 describe-subnets --region "${REGION}" --filters "Name=vpc-id,Values=${vpc}" \
          --query "Subnets[].SubnetId" --output text); do
          aws ec2 delete-subnet --region "${REGION}" --subnet-id "${subnet}" >/dev/null 2>&1
        done
        aws ec2 delete-vpc --region "${REGION}" --vpc-id "${vpc}" >/dev/null 2>&1
      done
      ;;
    *)
      echo "WARN: teardown sweep refused — '${TAG_VALUE}' is not this fixture's tag value" >&2
      ;;
  esac
  KEY_ID="$(aws kms describe-key --region "${REGION}" --key-id "${KEY_ALIAS}" --query KeyMetadata.KeyId --output text 2>/dev/null)"
  if [ -n "${KEY_ID}" ] && [ "${KEY_ID}" != "None" ]; then
    aws kms delete-alias --region "${REGION}" --alias-name "${KEY_ALIAS}" >/dev/null 2>&1
    aws kms schedule-key-deletion --region "${REGION}" --key-id "${KEY_ID}" --pending-window-in-days 7 >/dev/null 2>&1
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

sse_of() { # usage: sse_of <endpoint id> -> "<CustomerManagedKeyEnabled> <KmsKeyArn>"
  aws ec2 describe-verified-access-endpoints --region "${REGION}" --verified-access-endpoint-ids "$1" \
    --query "VerifiedAccessEndpoints[0].[SseSpecification.CustomerManagedKeyEnabled, SseSpecification.KmsKeyArn]" \
    --output text
}
policy_of() { # usage: policy_of <endpoint id> -> "<PolicyEnabled> <PolicyDocument or None>"
  aws ec2 get-verified-access-endpoint-policy --region "${REGION}" --verified-access-endpoint-id "$1" \
    --query "[PolicyEnabled, PolicyDocument]" --output text
}
deploy_step() { # usage: deploy_step <step or empty>; exit status of the deploy, log in DEPLOY_LOG
  local rc=0
  if [ -z "$1" ]; then
    env -u CDKD_TEST_STEP node "${LOCAL_DIST}" deploy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "${TIMEOUTS[@]}" >"${DEPLOY_LOG}" 2>&1 || rc=$?
  else
    CDKD_TEST_STEP="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "${TIMEOUTS[@]}" >"${DEPLOY_LOG}" 2>&1 || rc=$?
  fi
  cat "${DEPLOY_LOG}"
  return "${rc}"
}

# --- Phase 1: deploy ---------------------------------------------------------
echo "==> Phase 1: deploy the endpoint with SseSpecification and a policy (about 20 minutes)"
if ! deploy_step ""; then
  echo "FAIL: the initial deploy failed" >&2
  exit 1
fi
ENDPOINT_ID="$(endpoint_ids)"
case "${ENDPOINT_ID}" in
  *[[:space:]]*) echo "FAIL: expected one endpoint tagged ${TAG_VALUE}, got several: ${ENDPOINT_ID}" >&2; exit 1 ;;
  vae-*) : ;;
  *) echo "FAIL: expected one endpoint tagged ${TAG_VALUE}, got '${ENDPOINT_ID}'" >&2; exit 1 ;;
esac
ROUTE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq -r '.resources.Endpoint.provisionedBy // empty')"
if [ "${ROUTE}" != "cc-api" ]; then
  echo "FAIL: Endpoint provisionedBy is '${ROUTE}', expected 'cc-api' (the premise of the #8729 arm)" >&2
  exit 1
fi
SSE_HELD="$(sse_of "${ENDPOINT_ID}")"
case "${SSE_HELD}" in
  True*arn:aws:kms:*) : ;;
  *) echo "FAIL: endpoint ${ENDPOINT_ID} SseSpecification is '${SSE_HELD}', expected a customer managed key" >&2; exit 1 ;;
esac
KEY_ARN="${SSE_HELD##*[[:space:]]}"
P1_POLICY="$(policy_of "${ENDPOINT_ID}")"
case "${P1_POLICY}" in
  True*permit*) : ;;
  *) echo "FAIL: endpoint ${ENDPOINT_ID} policy is '${P1_POLICY}', expected enabled with the declared document" >&2; exit 1 ;;
esac
echo "    endpoint ${ENDPOINT_ID} on the Cloud Control route, encrypted, policy enabled"

# --- Phase 2: drop SseSpecification ------------------------------------------
echo "==> Phase 2: drop SseSpecification (AWS keeps the key)"
if ! deploy_step sse-dropped; then
  echo "FAIL: the SseSpecification removal failed" >&2
  exit 1
fi
if [ "$(endpoint_ids)" != "${ENDPOINT_ID}" ]; then
  echo "FAIL: the SseSpecification removal replaced the endpoint (${ENDPOINT_ID} -> '$(endpoint_ids)')" >&2
  exit 1
fi
if [ "$(sse_of "${ENDPOINT_ID}")" != "${SSE_HELD}" ]; then
  echo "FAIL: SseSpecification is '$(sse_of "${ENDPOINT_ID}")' after its removal, expected the kept '${SSE_HELD}' (CloudFormation keeps it)" >&2
  exit 1
fi
echo "    SseSpecification removed from the template; AWS keeps the key"

# --- Phase 3: drop the policy (go-to-k/cdkd#8729) ----------------------------
echo "==> Phase 3: drop PolicyDocument and PolicyEnabled beside the undeclared SseSpecification"
if ! deploy_step policy-dropped; then
  if grep -q 'An internal error has occurred' "${DEPLOY_LOG}"; then
    echo "FAIL (issue #8729): the policy removal carried the read model's undeclared SseSpecification and EC2 refused it; the re-send must leave it out" >&2
  else
    echo "FAIL: the policy removal failed" >&2
  fi
  exit 1
fi
if [ "$(endpoint_ids)" != "${ENDPOINT_ID}" ]; then
  echo "FAIL: the policy removal replaced the endpoint (${ENDPOINT_ID} -> '$(endpoint_ids)')" >&2
  exit 1
fi
P3_POLICY=""
for _ in $(seq 1 12); do
  P3_POLICY="$(policy_of "${ENDPOINT_ID}" | tr '\t' ' ')"
  case "${P3_POLICY}" in False*) break ;; esac
  sleep 5
done
case "${P3_POLICY}" in
  False | "False None") : ;;
  *) echo "FAIL (issue #8729): endpoint policy is '${P3_POLICY}' after its removal, expected disabled and empty (CloudFormation's end state)" >&2; exit 1 ;;
esac
if [ "$(sse_of "${ENDPOINT_ID}")" != "${SSE_HELD}" ]; then
  echo "FAIL (issue #8729): SseSpecification is '$(sse_of "${ENDPOINT_ID}")', expected the kept '${SSE_HELD}'" >&2
  exit 1
fi
# The arm guards the #8729 re-send only while AWS still refuses the first request.
if ! grep -q 'whose removal AWS is measured to ignore' "${DEPLOY_LOG}"; then
  echo "FAIL: premise gone: the policy removal succeeded without the #8729 re-send; re-measure the endpoint and retire or re-target this arm" >&2
  exit 1
fi
echo "    policy removed in place: disabled and empty; AWS keeps the key, as CloudFormation"

# --- Phase 4: destroy --------------------------------------------------------
echo "==> Phase 4: destroy (about 20 minutes)"
GROUP_ID="$(group_ids)"
INSTANCE_ID="$(instance_ids)"
PROVIDER_ID="$(provider_ids)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force "${TIMEOUTS[@]}"

ENDPOINT_STATE="$(endpoint_ids)"
if [ -n "${ENDPOINT_STATE}" ]; then
  echo "FAIL: endpoint(s) ${ENDPOINT_STATE} still exist after destroy" >&2
  exit 1
fi
assert_gone "group ${GROUP_ID} still exists after destroy" \
  aws ec2 describe-verified-access-groups --region "${REGION}" --verified-access-group-ids "${GROUP_ID}"
assert_gone "instance ${INSTANCE_ID} still exists after destroy" \
  aws ec2 describe-verified-access-instances --region "${REGION}" --verified-access-instance-ids "${INSTANCE_ID}"
assert_gone "trust provider ${PROVIDER_ID} still exists after destroy" \
  aws ec2 describe-verified-access-trust-providers --region "${REGION}" --verified-access-trust-provider-ids "${PROVIDER_ID}"
KEY_STATE="$(aws kms describe-key --region "${REGION}" --key-id "${KEY_ARN}" --query KeyMetadata.KeyState --output text)"
if [ "${KEY_STATE}" != "PendingDeletion" ]; then
  echo "FAIL: key ${KEY_ARN} is '${KEY_STATE}' after destroy, expected PendingDeletion" >&2
  exit 1
fi
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — a Cloud Control Verified Access endpoint's policy was removed in place beside the undeclared SseSpecification AWS kept (#8729), as CloudFormation does, and the stack was destroyed"
