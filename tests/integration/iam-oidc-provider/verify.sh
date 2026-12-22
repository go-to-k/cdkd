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

STACK="CdkdIamOidcProviderExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
# Never use a real provider's issuer URL: an account holds one provider per URL, and cleanup/destroy
# delete whatever is there.
OIDC_HOST_PREFIX="cdkd-integ-oidc"
CDKD_OIDC_HOST="${OIDC_HOST_PREFIX}-$(date +%s)-$$.example.com"
export CDKD_OIDC_HOST
PROVIDER_ARN="arn:aws:iam::${ACCOUNT_ID}:oidc-provider/${CDKD_OIDC_HOST}"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws iam delete-open-id-connect-provider --open-id-connect-provider-arn "${PROVIDER_ARN}" >/dev/null 2>&1 || true
  # An empty STACK makes these sweeps account-wide deletes (`set +eu` hides it); `case`, not
  # `exit`, so teardown continues.
  case "${STACK}" in
    Cdkd?*)
      for role in $(aws iam list-roles --query "Roles[?starts_with(RoleName, '${STACK}')].RoleName" --output text 2>/dev/null); do
        for parn in $(aws iam list-attached-role-policies --role-name "${role}" --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
          aws iam detach-role-policy --role-name "${role}" --policy-arn "${parn}" >/dev/null 2>&1 || true
        done
        for pname in $(aws iam list-role-policies --role-name "${role}" --query 'PolicyNames[]' --output text 2>/dev/null); do
          aws iam delete-role-policy --role-name "${role}" --policy-name "${pname}" >/dev/null 2>&1 || true
        done
        aws iam delete-role --role-name "${role}" >/dev/null 2>&1 || true
      done
      # Sweep log groups by prefix, not via list-functions: a function's log group outlives the
      # function.
      for fn in $(aws lambda list-functions --region "${REGION}" --query "Functions[?starts_with(FunctionName, '${STACK}')].FunctionName" --output text 2>/dev/null); do
        aws lambda delete-function --function-name "${fn}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      for lg in $(aws logs describe-log-groups --region "${REGION}" --log-group-name-prefix "/aws/lambda/${STACK}" --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
        aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "    WARN: teardown sweep refused a stack scope outside Cdkd*: '${STACK:-<empty>}'" >&2
      ;;
  esac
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
# An empty prefix would widen the sweep to every *.example.com provider.
case "${OIDC_HOST_PREFIX}" in
  cdkd-integ-oidc) ;;
  *)
    echo "FAIL: refusing the leftover-provider sweep for prefix '${OIDC_HOST_PREFIX:-<empty>}'" >&2
    exit 1
    ;;
esac
for arn in $(aws iam list-open-id-connect-providers --query 'OpenIDConnectProviderList[].Arn' --output text); do
  case "${arn}" in
    "arn:aws:iam::${ACCOUNT_ID}:oidc-provider/${OIDC_HOST_PREFIX}"*.example.com)
      echo "    deleting leftover provider ${arn}"
      aws iam delete-open-id-connect-provider --open-id-connect-provider-arn "${arn}" >/dev/null 2>&1 || true
      ;;
  esac
done

echo "==> Phase 1: deploy OIDC provider with single clientId"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

CLIENT_IDS_P1="$(aws iam get-open-id-connect-provider --open-id-connect-provider-arn "${PROVIDER_ARN}" \
  --query 'ClientIDList' --output text)"
if [ "${CLIENT_IDS_P1}" != "sts.amazonaws.com" ]; then
  echo "FAIL: expected ClientIDList [sts.amazonaws.com], got '${CLIENT_IDS_P1}'" >&2
  exit 1
fi
CREATE_DATE_P1="$(aws iam get-open-id-connect-provider --open-id-connect-provider-arn "${PROVIDER_ARN}" \
  --query 'CreateDate' --output text)"
echo "    provider created (CreateDate=${CREATE_DATE_P1}, clientIds=[${CLIENT_IDS_P1}])"

echo "==> Phase 2: re-deploy adding a second clientId (custom resource UPDATE)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

CLIENT_ID_COUNT_P2="$(aws iam get-open-id-connect-provider --open-id-connect-provider-arn "${PROVIDER_ARN}" \
  --query 'length(ClientIDList)' --output text)"
if [ "${CLIENT_ID_COUNT_P2}" != "2" ]; then
  echo "FAIL: expected 2 clientIds after update, got ${CLIENT_ID_COUNT_P2}" >&2
  exit 1
fi
CREATE_DATE_P2="$(aws iam get-open-id-connect-provider --open-id-connect-provider-arn "${PROVIDER_ARN}" \
  --query 'CreateDate' --output text)"
if [ "${CREATE_DATE_P1}" != "${CREATE_DATE_P2}" ]; then
  echo "FAIL: provider was RECREATED (CreateDate ${CREATE_DATE_P1} -> ${CREATE_DATE_P2})" >&2
  exit 1
fi
echo "    clientId added in place (CreateDate unchanged) — custom resource UPDATE OK"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "OIDC provider still exists after destroy" aws iam get-open-id-connect-provider --open-id-connect-provider-arn "${PROVIDER_ARN}"
echo "    provider deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — IAM OIDC provider custom resource create/update/delete lifecycle, all 3 phases passed"
