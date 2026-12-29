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

STACK="CdkdServicecatalogProductStackExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
PRODUCT_NAME="${STACK}-prod"
PORTFOLIO_NAME="${STACK}-pf"
ACTION_NAME="${STACK}-action"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

delete_product() { # usage: delete_product <productId>
  (
    set +eu
    for pf in $(aws servicecatalog list-portfolios-for-product --product-id "$1" --region "${REGION}" \
      --query 'PortfolioDetails[].Id' --output text 2>/dev/null); do
      [ "${pf}" = "None" ] && continue
      aws servicecatalog disassociate-product-from-portfolio --product-id "$1" --portfolio-id "${pf}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    done
    aws servicecatalog delete-product --id "$1" --region "${REGION}" >/dev/null 2>&1 || true
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local state id
  if [ -n "${STATE_BUCKET:-}" ]; then
    state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)"
    if [ -n "${state}" ]; then
      for id in $(printf '%s' "${state}" | jq -r '.resources.Product.physicalId // empty' 2>/dev/null); do
        delete_product "${id}"
      done
      for id in $(printf '%s' "${state}" | jq -r '.resources.Portfolio.physicalId // empty' 2>/dev/null); do
        aws servicecatalog delete-portfolio --id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
      done
    fi
  fi
  if [ -x "${LOCAL_DIST}" ] || [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  case "${STACK}" in
    CdkdServicecatalogProductStack?*)
      for id in $(aws servicecatalog search-products-as-admin --region "${REGION}" \
        --filters "FullTextSearch=${PRODUCT_NAME}" \
        --query "ProductViewDetails[?ProductViewSummary.Name=='${PRODUCT_NAME}'].ProductViewSummary.ProductId" \
        --output text 2>/dev/null); do
        [ "${id}" = "None" ] && continue
        delete_product "${id}"
      done
      for id in $(aws servicecatalog list-service-actions --region "${REGION}" \
        --query "ServiceActionSummaries[?Name=='${ACTION_NAME}'].Id" --output text 2>/dev/null); do
        [ "${id}" = "None" ] && continue
        aws servicecatalog delete-service-action --id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      for id in $(aws servicecatalog list-portfolios --region "${REGION}" \
        --query "PortfolioDetails[?DisplayName=='${PORTFOLIO_NAME}'].Id" --output text 2>/dev/null); do
        [ "${id}" = "None" ] && continue
        aws servicecatalog delete-portfolio --id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' is outside CdkdServicecatalogProductStack?*" >&2
      ;;
  esac
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" >/dev/null 2>&1 || true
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

state_physical_id() { # usage: state_physical_id <logicalId>
  local state
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  printf '%s' "${state}" | jq -r --arg l "$1" '.resources[$l].physicalId // empty'
}

check_product_options() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e --arg phase "$1" '
    .resources.Product |
    .provisionedBy == "cc-api" and
    (.properties | if $phase == "create" then
      .AcceptLanguage == "jp" and .ReplaceProvisioningArtifacts == true
    else
      (has("AcceptLanguage") or has("ReplaceProvisioningArtifacts")) | not
    end)' >/dev/null || {
      echo "FAIL: unexpected Product route or request options after $1" >&2
      exit 1
    }
}

artifact_id() { # usage: artifact_id <productId> <name>
  aws servicecatalog list-provisioning-artifacts --product-id "$1" --region "${REGION}" \
    --query "ProvisioningArtifactDetails[?Name=='$2'].Id | [0]" --output text
}

artifact_names() { # usage: artifact_names <productId>
  aws servicecatalog list-provisioning-artifacts --product-id "$1" --region "${REGION}" \
    --query "join(' ', sort(ProvisioningArtifactDetails[].Name || \`[]\`))" --output text
}

assert_artifact_retention() { # usage: assert_artifact_retention <productId> <artifactId> <seconds>
  local url body got
  url="$(aws servicecatalog describe-provisioning-artifact --product-id "$1" \
    --provisioning-artifact-id "$2" --verbose --region "${REGION}" \
    --query 'Info.TemplateUrl' --output text)" || return 1
  if [ -z "${url}" ] || [ "${url}" = "None" ]; then
    echo "FAIL: artifact $2 has no Info.TemplateUrl" >&2
    exit 1
  fi
  # The asset bucket is private (bare curl gets 403), so resolve the URL to bucket/key and read it
  # with the CLI.
  local s3path bucket key
  s3path="$(sed -E -e 's#^https?://s3[.-]([a-z0-9-]+\.)?amazonaws\.com/##' -e 's#^https?://([^.]+)\.s3[.-]([a-z0-9-]+\.)?amazonaws\.com/#\1/#' <<<"${url%%\?*}")"
  bucket="${s3path%%/*}"; key="${s3path#*/}"
  body="$(aws s3 cp "s3://${bucket}/${key}" - --region "${REGION}")" || { echo "FAIL: cannot read s3://${bucket}/${key} (from ${url})" >&2; return 1; }
  got="$(jq -r '[.Resources[] | select(.Type == "AWS::SQS::Queue") | .Properties.MessageRetentionPeriod] | map(tostring) | join(",")' <<<"${body}")" || return 1
  if [ "${got}" != "$3" ]; then
    echo "FAIL: artifact $2's template has MessageRetentionPeriod '${got}', expected '$3'" >&2
    exit 1
  fi
}

assert_readers_follow() { # usage: assert_readers_follow <productId> <artifactId>
  local param got actions
  param="$(state_physical_id ArtifactReader)" || return 1
  got="$(aws ssm get-parameter --name "${param}" --region "${REGION}" --query Parameter.Value --output text)" || return 1
  if [ "${got}" != "$2" ]; then
    echo "FAIL (#9627): the parameter reading ProvisioningArtifactIds holds '${got}', the product's artifact is '$2'" >&2
    exit 1
  fi
  actions="$(aws servicecatalog list-service-actions-for-provisioning-artifact --product-id "$1" \
    --provisioning-artifact-id "$2" --region "${REGION}" --query 'ServiceActionSummaries[].Name' --output text)" || return 1
  if [ "${actions}" != "${ACTION_NAME}" ]; then
    echo "FAIL (#9627): artifact $2 has the service actions '${actions}', expected ${ACTION_NAME}" >&2
    exit 1
  fi
}

echo "==> Phase 0: deploy with the first version named v0"
env -u CDKD_TEST_UPDATE CDKD_TEST_FIRST_VERSION=v0 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
P0_ID="$(state_physical_id Product)"
V0_ID="$(artifact_id "${P0_ID}" v0)"
assert_readers_follow "${P0_ID}" "${V0_ID}"
echo "    OK: the readers hold ${V0_ID}"

echo "==> Phase 0b: renaming the version plans every reader of the artifact id (#9627)"
RC=0
DIFF="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" --fail-on destructive \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || RC=$?
if [ "${RC}" != "1" ] || ! grep -q 'ArtifactReader' <<<"${DIFF}" ||
  ! grep -q 'ActionAssociation.*may be replaced' <<<"${DIFF}"; then
  echo "FAIL (#9627): diff --fail-on destructive exited ${RC} without both readers:" >&2
  echo "${DIFF}" >&2
  exit 1
fi
echo "    OK: diff lists the parameter and the replacement of the association"

echo "==> Phase 1: deploy (product with version v1 from a ProductStack)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

check_product_options create
PRODUCT_ID="$(state_physical_id Product)"
PORTFOLIO_ID="$(state_physical_id Portfolio)"
if [ -z "${PRODUCT_ID}" ] || [ -z "${PORTFOLIO_ID}" ]; then
  echo "FAIL: no recorded physicalId for Product ('${PRODUCT_ID}') or Portfolio ('${PORTFOLIO_ID}')" >&2
  exit 1
fi
NAME="$(aws servicecatalog describe-product-as-admin --id "${PRODUCT_ID}" --region "${REGION}" \
  --query 'ProductViewDetail.ProductViewSummary.Name' --output text)"
if [ "${NAME}" != "${PRODUCT_NAME}" ]; then
  echo "FAIL: product ${PRODUCT_ID} is named '${NAME}', expected '${PRODUCT_NAME}'" >&2
  exit 1
fi
PF_OF_PRODUCT="$(aws servicecatalog list-portfolios-for-product --product-id "${PRODUCT_ID}" \
  --region "${REGION}" --query "PortfolioDetails[?Id=='${PORTFOLIO_ID}'].Id | [0]" --output text)"
if [ "${PF_OF_PRODUCT}" != "${PORTFOLIO_ID}" ]; then
  echo "FAIL: product ${PRODUCT_ID} is not associated with portfolio ${PORTFOLIO_ID}" >&2
  exit 1
fi
NAMES="$(artifact_names "${PRODUCT_ID}")"
if [ "${NAMES}" != "v1" ]; then
  echo "FAIL (#8027): product ${PRODUCT_ID} has provisioning artifacts '${NAMES}', expected 'v1'" >&2
  exit 1
fi
V1_ID="$(artifact_id "${PRODUCT_ID}" v1)"
if [ "${PRODUCT_ID}" != "${P0_ID}" ] || [ "${V1_ID}" = "${V0_ID}" ]; then
  echo "FAIL: premise: a renamed version must replace the artifact of the same product (${P0_ID}/${V0_ID} -> ${PRODUCT_ID}/${V1_ID})" >&2
  exit 1
fi
assert_readers_follow "${PRODUCT_ID}" "${V1_ID}"
RC=0
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" --fail \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" || RC=$?
if [ "${RC}" != "0" ]; then
  echo "FAIL (#9627): diff --fail exited ${RC} right after the deploy" >&2
  exit 1
fi
assert_artifact_retention "${PRODUCT_ID}" "${V1_ID}" 3600
echo "    OK: product ${PRODUCT_ID} has version v1 (${V1_ID}) loaded from the published ProductStack template"

echo "==> Phase 2: redeploy adding version v2 (CDKD_TEST_UPDATE=true)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

check_product_options update
UPDATED_ID="$(state_physical_id Product)"
if [ "${UPDATED_ID}" != "${PRODUCT_ID}" ]; then
  echo "FAIL: the product's recorded id changed (${PRODUCT_ID} -> ${UPDATED_ID}) — replaced, not updated in place" >&2
  exit 1
fi
NAMES="$(artifact_names "${PRODUCT_ID}")"
if [ "${NAMES}" != "v1 v2" ]; then
  echo "FAIL (#8027): product ${PRODUCT_ID} has provisioning artifacts '${NAMES}', expected 'v1 v2'" >&2
  exit 1
fi
if [ "$(artifact_id "${PRODUCT_ID}" v1)" != "${V1_ID}" ]; then
  echo "FAIL: v1's provisioning artifact id changed (was ${V1_ID})" >&2
  exit 1
fi
V2_ID="$(artifact_id "${PRODUCT_ID}" v2)"
assert_artifact_retention "${PRODUCT_ID}" "${V2_ID}" 7200
PARAM_VALUE="$(aws ssm get-parameter --name "$(state_physical_id ArtifactReader)" --region "${REGION}" --query Parameter.Value --output text)"
if [ "$(tr '|' '\n' <<<"${PARAM_VALUE}" | sort | xargs)" != "$(printf '%s\n' "${V1_ID}" "${V2_ID}" | sort | xargs)" ]; then
  echo "FAIL (#9627): the parameter holds '${PARAM_VALUE}', expected ${V1_ID} and ${V2_ID}" >&2
  exit 1
fi
PF_VALUE="$(aws ssm get-parameter --name "$(state_physical_id NameReader)" --region "${REGION}" --query Parameter.Value --output text)"
if [ "${PF_VALUE}" != "${PORTFOLIO_NAME}2" ]; then
  echo "FAIL (#9627): the reader of an unmeasured attribute holds '${PF_VALUE}', expected ${PORTFOLIO_NAME}2" >&2
  exit 1
fi
RC=0
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" --fail \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" || RC=$?
if [ "${RC}" != "0" ]; then
  echo "FAIL (#9627): diff --fail exited ${RC} right after the update" >&2
  exit 1
fi
ACTION_ID="$(state_physical_id Action)"
PARAM_NAME="$(state_physical_id ArtifactReader)"
echo "    OK: v2 (${V2_ID}) added from a newly published template; v1 kept"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "product ${PRODUCT_ID} still exists after destroy" aws servicecatalog describe-product-as-admin --id "${PRODUCT_ID}" --region "${REGION}"
assert_gone "portfolio ${PORTFOLIO_ID} still exists after destroy" aws servicecatalog describe-portfolio --id "${PORTFOLIO_ID}" --region "${REGION}"
assert_gone "service action ${ACTION_ID} still exists after destroy" aws servicecatalog describe-service-action --id "${ACTION_ID}" --region "${REGION}"
assert_gone "parameter ${PARAM_NAME} still exists after destroy" aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
echo "    OK: the product, the portfolio, the action and the parameter are gone"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

trap - EXIT INT TERM

echo "[verify] PASS — a ProductStack product's template is published, v1 and an added v2 load from it, destroy clean"
