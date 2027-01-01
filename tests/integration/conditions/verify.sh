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

STACK="CdkdConditionsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t conditions.XXXXXX)"

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  rm -f "${DEPLOY_LOG}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
PROD_BUCKET="cdkd-prod-bucket-${ACCOUNT}"

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} - clean up first." >&2
  exit 1
fi
for name in ReplicasIsZero RatioAsGiven RatioCanonical PaddedJoined PaddedMapped PaddedIndexed SecretJoined SecretMapped SecretSelected UseBig ReadsBucket; do
  assert_gone "marker /cdkd-integ/${STACK}/${name} left by an earlier run - clean up first" \
    aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}"
done

echo "==> Step 1: deploy (default params: Environment=Development, EnableVersioning=false)"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: deploy exited ${DEPLOY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: deploy exited 0"

echo "==> Step 2 (LOAD-BEARING): assert the condition-gated ProductionBucket was NOT created"
assert_gone "ProductionBucket ${PROD_BUCKET} exists despite non-production condition (Fn::If gate failed)" \
  aws s3api head-bucket --bucket "${PROD_BUCKET}"
echo "    OK: ProductionBucket suppressed by the Development condition"

echo "==> Step 3: assert the always-on basic bucket WAS created"
BASIC_BUCKET=$(aws s3api list-buckets \
  --query "Buckets[?contains(Name, 'cdkdconditionsexample')].Name" \
  --output text | tr '\t' '\n' | awk 'NF{print; exit}')
if [ -z "${BASIC_BUCKET}" ]; then
  echo "FAIL: no basic bucket found for ${STACK} (always-on resource missing)" >&2
  exit 1
fi
echo "    OK: basic bucket present (${BASIC_BUCKET})"

echo "==> Step 3b (LOAD-BEARING, #9253): Number-parameter conditions compare the text CloudFormation compares"
for name in ReplicasIsZero RatioAsGiven; do
  if ! aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}" >/dev/null 2>&1; then
    echo "FAIL: ${name}Marker missing: its Fn::Equals on a Number parameter is true in CloudFormation" >&2
    exit 1
  fi
done
assert_gone "RatioCanonicalMarker exists: CloudFormation compares the Default '1.50', which is not '1.5'" \
  aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/RatioCanonical"
echo "    OK: Number parameters compared by their text"

echo "==> Step 3c (LOAD-BEARING, #9388, #9402, #9396, #9460): text built from a Number parameter, NoEcho too, is its given text"
for name in PaddedJoined PaddedMapped PaddedIndexed SecretJoined SecretMapped SecretSelected; do
  if ! aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}" >/dev/null 2>&1; then
    echo "FAIL: ${name}Marker missing: CloudFormation builds the Number parameter's text '007', not '7' (PaddedIndexed: its Fn::Select index looks up '007'; SecretSelected: a bare Ref equals an Fn::Select at a computed index reading the same NoEcho Number)" >&2
    exit 1
  fi
done
echo "    OK: Number parameter text, NoEcho too, compared through Join / FindInMap / an Fn::Select index"

echo "==> Step 3c2 (LOAD-BEARING, #9493): a property Fn::Join / Fn::Sub build from a Number parameter holds its given text"
for pair in "TextSub=v1.50" "TextJoin=n007" "TextList=1.50,007"; do
  name="${pair%%=*}"
  want="${pair#*=}"
  got=$(aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}" \
    --query Parameter.Value --output text) || { echo "FAIL: could not read ${name}" >&2; exit 1; }
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${name} is '${got}': CloudFormation writes the given text '${want}', not the number's" >&2
    exit 1
  fi
done
echo "    OK: Fn::Join / Fn::Sub write a Number parameter's given text"

echo "==> Step 3c3 (LOAD-BEARING, #9969): an output and an export name that read a Number parameter hold its given text"
OUTPUTS=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c '.outputs')
for pair in "NumberText=1.50" "${STACK}-ratio=1.50" "SelectedNumberText=007" "0099690=named"; do
  name="${pair%%=*}"
  want="${pair#*=}"
  if ! jq -e --arg k "${name}" --arg v "${want}" '.[$k] == $v' <<<"${OUTPUTS}" >/dev/null; then
    echo "FAIL: output ${name} is $(jq -c --arg k "${name}" '.[$k]' <<<"${OUTPUTS}"): CloudFormation publishes the given text \"${want}\"" >&2
    exit 1
  fi
done
echo "    OK: outputs publish a Number parameter's given text"

echo "==> Step 3d (LOAD-BEARING, #9391): a Conditions section CloudFormation refuses is refused, writing nothing"
set +e
CDKD_TEST_REFUSED_CONDITIONS=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
REFUSED_RC=$?
set -e
if [ "${REFUSED_RC}" -eq 0 ]; then
  echo "FAIL: deploy of a Conditions section using Fn::If and a resource reference exited 0" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
for needle in 'condition UseBig uses Fn::If' 'condition ReadsBucket references resource'; do
  if ! grep -qF "${needle}" "${DEPLOY_LOG}"; then
    if grep -qF "Conditions section" "${DEPLOY_LOG}"; then
      echo "FAIL: the refusal's wording drifted: '${needle}' not found" >&2
    else
      echo "FAIL: deploy failed for another reason than the Conditions refusal ('${needle}' not found)" >&2
    fi
    tail -60 "${DEPLOY_LOG}" >&2
    exit 1
  fi
done
for name in UseBig ReadsBucket; do
  assert_gone "${name}Marker exists: the refused deploy provisioned a resource" \
    aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}"
done
echo "    OK: deploy refused (rc ${REFUSED_RC}) naming both conditions; no marker written"

echo "==> Step 3e: the stack still deploys once the refused conditions are gone"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: redeploy after the refused one exited ${DEPLOY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
for name in ReplicasIsZero RatioAsGiven PaddedJoined PaddedMapped PaddedIndexed SecretJoined SecretMapped SecretSelected; do
  if ! aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}" >/dev/null 2>&1; then
    echo "FAIL: ${name}Marker missing after the redeploy" >&2
    exit 1
  fi
done
echo "    OK: redeploy exited 0 with the earlier resources intact"

echo "==> Step 4: destroy"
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

echo "==> Step 5: assert 0 orphans"
assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "basic bucket ${BASIC_BUCKET} still exists after destroy" \
  aws s3api head-bucket --bucket "${BASIC_BUCKET}"
for name in ReplicasIsZero RatioAsGiven PaddedJoined PaddedMapped PaddedIndexed SecretJoined SecretMapped SecretSelected UseBig ReadsBucket; do
  assert_gone "${name}Marker still exists after destroy" \
    aws ssm get-parameter --region "${REGION}" --name "/cdkd-integ/${STACK}/${name}"
done
echo "    OK: 0 orphans (state, basic bucket and markers all gone)"

echo ""
echo "==> conditions test passed: Fn::If suppressed the production bucket, basic bucket created + destroyed clean, 0 orphans"
trap - EXIT INT TERM
