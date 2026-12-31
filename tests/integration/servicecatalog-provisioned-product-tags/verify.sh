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

STACK="CdkdServicecatalogPpTagsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
PORTFOLIO_NAME="${STACK}-pf"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

# For an assumed-role session this must be the role's full ARN.
principal_arn() {
  local arn role
  arn="$(aws sts get-caller-identity --query Arn --output text)" || return 1
  case "${arn}" in
    arn:*:sts::*:assumed-role/*)
      role="${arn#*:assumed-role/}"
      role="${role%%/*}"
      aws iam get-role --role-name "${role}" --query Role.Arn --output text
      ;;
    *) printf '%s\n' "${arn}" ;;
  esac
}

delete_product() { # usage: delete_product <productId>
  (
    set +eu
    for pf in $(aws servicecatalog list-portfolios-for-product --product-id "$1" --region "${REGION}" \
      --query 'PortfolioDetails[].Id' --output text 2>/dev/null); do
      [ "${pf}" = "None" ] && continue
      for c in $(aws servicecatalog list-constraints-for-portfolio --portfolio-id "${pf}" --product-id "$1" \
        --region "${REGION}" --query 'ConstraintDetails[].ConstraintId' --output text 2>/dev/null); do
        [ "${c}" = "None" ] && continue
        aws servicecatalog delete-constraint --id "${c}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      aws servicecatalog disassociate-product-from-portfolio --product-id "$1" --portfolio-id "${pf}" \
        --region "${REGION}" >/dev/null 2>&1 || true
    done
    aws servicecatalog delete-product --id "$1" --region "${REGION}" >/dev/null 2>&1 || true
  )
}

terminate_pp() { # usage: terminate_pp <name>
  (
    set +eu
    aws servicecatalog terminate-provisioned-product --provisioned-product-name "$1" \
      --ignore-errors --region "${REGION}" >/dev/null 2>&1 || return 0
    for _ in $(seq 1 60); do
      aws servicecatalog describe-provisioned-product --name "$1" --region "${REGION}" >/dev/null 2>&1 || return 0
      sleep 5
    done
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  case "${STACK}" in
    CdkdServicecatalogPpTags?*)
      terminate_pp "${STACK}-pp-allowed"
      terminate_pp "${STACK}-pp-plain"
      local id pf
      for name in "${STACK}-allowed" "${STACK}-plain"; do
        for id in $(aws servicecatalog search-products-as-admin --region "${REGION}" \
          --filters "FullTextSearch=${name}" \
          --query "ProductViewDetails[?ProductViewSummary.Name=='${name}'].ProductViewSummary.ProductId" \
          --output text 2>/dev/null); do
          [ "${id}" = "None" ] && continue
          delete_product "${id}"
        done
      done
      for pf in $(aws servicecatalog list-portfolios --region "${REGION}" \
        --query "PortfolioDetails[?DisplayName=='${PORTFOLIO_NAME}'].Id" --output text 2>/dev/null); do
        [ "${pf}" = "None" ] && continue
        for p in $(aws servicecatalog list-principals-for-portfolio --portfolio-id "${pf}" --region "${REGION}" \
          --query 'Principals[].PrincipalARN' --output text 2>/dev/null); do
          [ "${p}" = "None" ] && continue
          aws servicecatalog disassociate-principal-from-portfolio --portfolio-id "${pf}" --principal-arn "${p}" \
            --region "${REGION}" >/dev/null 2>&1 || true
        done
        aws servicecatalog delete-portfolio --id "${pf}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' is outside CdkdServicecatalogPpTags?*" >&2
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

CDKD_INTEG_PRINCIPAL_ARN="$(principal_arn)"
export CDKD_INTEG_PRINCIPAL_ARN
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

echo "==> Pre-run cleanup"
cleanup

state_physical_id() { # usage: state_physical_id <logicalId>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "$1" '.resources[$l].physicalId // empty'
}

state_tags() { # usage: state_tags <logicalId>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -r --arg l "$1" '[(.resources[$l].properties.Tags // [])[] | "\(.Key)=\(.Value)"] | sort | join(" ")'
}

stack_tags() { # usage: stack_tags <provisionedProductId>
  aws cloudformation describe-stacks --stack-name "SC-${ACCOUNT}-$1" --region "${REGION}" \
    --query 'Stacks[0].Tags' --output json |
    jq -r '[.[] | select(.Key | startswith("aws:") | not) | "\(.Key)=\(.Value)"] | sort | join(" ")'
}

stack_p1() { # usage: stack_p1 <provisionedProductId>
  aws cloudformation describe-stacks --stack-name "SC-${ACCOUNT}-$1" --region "${REGION}" \
    --query "Stacks[0].Parameters[?ParameterKey=='P1'].ParameterValue | [0]" --output text
}

expect_eq() { # usage: expect_eq <what> <got> <want>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 is '$2', expected '$3'" >&2
    exit 1
  fi
}

deploy() { # usage: deploy <phase> <log>
  local rc=0
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"$2" 2>&1 || rc=$?
  cat "$2"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: deploy (phase '$1') exited ${rc}" >&2
    exit 1
  fi
}

LOG="$(mktemp)"

echo "==> Phase 1: deploy (both tagged k1=v1, P1=x1)"
deploy "" "${LOG}"
PA="$(state_physical_id PpAllowed)"
PP="$(state_physical_id PpPlain)"
if [ -z "${PA}" ] || [ -z "${PP}" ]; then
  echo "FAIL: no recorded physicalId for PpAllowed ('${PA}') or PpPlain ('${PP}')" >&2
  exit 1
fi
expect_eq "PpAllowed stack tags" "$(stack_tags "${PA}")" "k1=v1"
expect_eq "PpPlain stack tags" "$(stack_tags "${PP}")" "k1=v1"
echo "    OK: both provisioned products' stacks carry k1=v1"

echo "==> Phase 2: change the tags (CDKD_TEST_PHASE=change)"
deploy change "${LOG}"
expect_eq "PpAllowed stack tags after the change (regression)" "$(stack_tags "${PA}")" "k1=v2 k2=v2"
expect_eq "PpAllowed parameter P1 after the tag change" "$(stack_p1 "${PA}")" "x1"
expect_eq "PpAllowed physicalId" "$(state_physical_id PpAllowed)" "${PA}"
echo "    OK: PpAllowed's stack carries k1=v2 k2=v2, P1 still x1, same provisioned product"
if ! grep -q 'Service Catalog refused the provisioned product.s Tags change' <<<"$(cat "${LOG}")"; then
  echo "FAIL (#8180): no warning that Service Catalog refused PpPlain's tag change" >&2
  exit 1
fi
if ! grep -q 'TagUpdateOnProvisionedProduct set to ALLOWED' <<<"$(cat "${LOG}")"; then
  echo "FAIL (#8180): the refusal warning does not name the RESOURCE_UPDATE constraint remedy" >&2
  exit 1
fi
expect_eq "PpPlain stack tags after the refused change" "$(stack_tags "${PP}")" "k1=v1"
expect_eq "PpPlain recorded Tags after the refused change (#8180)" "$(state_tags PpPlain)" "k1=v1"
expect_eq "PpAllowed recorded Tags" "$(state_tags PpAllowed)" "k1=v2 k2=v2"
echo "    OK: PpPlain's refused change warned, left k1=v1 in AWS and in the record"

echo "==> Phase 3: re-run the same deploy"
deploy change "${LOG}"
if ! grep -q 'Service Catalog refused the provisioned product.s Tags change' <<<"$(cat "${LOG}")"; then
  echo "FAIL (#8180): the re-run did not try PpPlain's tag change again" >&2
  exit 1
fi
expect_eq "PpPlain recorded Tags after the re-run" "$(state_tags PpPlain)" "k1=v1"
echo "    OK: the re-run tried PpPlain's change again and warned again"

echo "==> Phase 4: remove the tags (CDKD_TEST_PHASE=remove)"
deploy remove "${LOG}"
for pp in PpAllowed PpPlain; do
  if ! grep -qF "${pp}: applying the provisioned product's Tags through Service Catalog" "${LOG}"; then
    echo "FAIL (#8180): the deploy did not send ${pp}'s tag removal to Service Catalog" >&2
    exit 1
  fi
  expect_eq "${pp} recorded Tags after the removal" "$(state_tags "${pp}")" ""
done
# Service Catalog keeps the tags when it is sent an empty list. A CloudFormation stack ends the same.
expect_eq "PpAllowed stack tags after the removal (#8180)" "$(stack_tags "${PA}")" "k1=v2 k2=v2"
expect_eq "PpPlain stack tags after the removal (#8180)" "$(stack_tags "${PP}")" "k1=v1"
expect_eq "PpAllowed parameter P1 after the removal" "$(stack_p1 "${PA}")" "x1"
expect_eq "PpPlain parameter P1 after the removal" "$(stack_p1 "${PP}")" "x1"
echo "    OK: both stacks keep their tags, as under CloudFormation, P1 still x1"

echo "==> Phase 5: destroy"
PORTFOLIO_ID="$(state_physical_id Portfolio)"
PRODUCT_A="$(state_physical_id ProductAllowed)"
PRODUCT_P="$(state_physical_id ProductPlain)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "provisioned product ${PA} still exists after destroy" aws servicecatalog describe-provisioned-product --id "${PA}" --region "${REGION}"
assert_gone "provisioned product ${PP} still exists after destroy" aws servicecatalog describe-provisioned-product --id "${PP}" --region "${REGION}"
assert_gone "product ${PRODUCT_A} still exists after destroy" aws servicecatalog describe-product-as-admin --id "${PRODUCT_A}" --region "${REGION}"
assert_gone "product ${PRODUCT_P} still exists after destroy" aws servicecatalog describe-product-as-admin --id "${PRODUCT_P}" --region "${REGION}"
assert_gone "portfolio ${PORTFOLIO_ID} still exists after destroy" aws servicecatalog describe-portfolio --id "${PORTFOLIO_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: provisioned products, products, portfolio and state are gone"
rm -f "${LOG}"

trap - EXIT INT TERM

echo "[verify] PASS — provisioned product Tags added and changed, and kept after their removal, as under CloudFormation; a refused change warned and stayed unrecorded"
