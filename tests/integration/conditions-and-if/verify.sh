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

STACK="CdkdConditionsIfExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

TIER_LABEL_PARAM="/cdkd-conditions-if/${ACCOUNT_ID}/tier-label"
PREMIUM_ONLY_PARAM="/cdkd-conditions-if/${ACCOUNT_ID}/premium-only"
PREMIUM_PRIMARY_PARAM="/cdkd-conditions-if/${ACCOUNT_ID}/premium-primary"
JOINED_TIER_PARAM="/cdkd-conditions-if/${ACCOUNT_ID}/joined-tier"
PADDED_ONLY_PARAM="/cdkd-conditions-if/${ACCOUNT_ID}/padded-only"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

TOPIC_ARN=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  aws ssm delete-parameter --name "${TIER_LABEL_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${PREMIUM_ONLY_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${PREMIUM_PRIMARY_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${JOINED_TIER_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${PADDED_ONLY_PARAM}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

ssm_value() {
  local name="$1" out
  if gone_probe aws ssm get-parameter --name "${name}" --region "${REGION}"; then
    echo ""
    return 0
  fi
  if ! out="$(aws ssm get-parameter --name "${name}" --region "${REGION}" \
      --query 'Parameter.Value' --output text 2>&1)"; then
    # TOCTOU: the parameter can vanish between gone_probe and this requery.
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" \
      && { echo ""; return 0; } \
      || { echo "FAIL: get-parameter requery undetermined (${name}): ${out}" >&2; exit 1; }
  fi
  printf '%s\n' "${out}"
}

ssm_exists() {
  ! gone_probe aws ssm get-parameter --name "$1" --region "${REGION}"
}

topic_tag_value() {
  local key="$1"
  aws sns list-tags-for-resource --resource-arn "${TOPIC_ARN}" --region "${REGION}" \
    --query "Tags[?Key=='${key}'].Value | [0]" --output text 2>/dev/null
}

echo ""
echo "==> Phase 1: deploy with -c tier=premium (premium + primary region)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  -c tier=premium \
  --yes

LABEL=$(ssm_value "${TIER_LABEL_PARAM}")
if [ "${LABEL}" != "tier-is-premium" ]; then
  echo "FAIL: TierLabelParam Value is '${LABEL}', expected 'tier-is-premium' (Fn::If premium branch)" >&2
  exit 1
fi
echo "    OK: Fn::If property branch reached AWS == 'tier-is-premium'"

JOINED=$(ssm_value "${JOINED_TIER_PARAM}")
if [ "${JOINED}" != "tier,premium,end" ]; then
  echo "FAIL: JoinedTierParam Value is '${JOINED}', expected 'tier,premium,end' (Fn::Join with the Fn::If value part)" >&2
  exit 1
fi
echo "    OK: Fn::Join with an Fn::If part reached AWS == 'tier,premium,end'"


if ! ssm_exists "${PADDED_ONLY_PARAM}"; then
  echo "FAIL: PaddedOnlyParam '${PADDED_ONLY_PARAM}' is ABSENT: Fn::Equals [PaddedTier, premium] must be true on the trimmed Default (go-to-k/cdkd#9406)" >&2
  exit 1
fi
echo "    OK: a condition on a padded parameter Default sees the trimmed value (PaddedOnlyParam PRESENT)"

if ! ssm_exists "${PREMIUM_ONLY_PARAM}"; then
  echo "FAIL: PremiumOnlyParam '${PREMIUM_ONLY_PARAM}' is ABSENT but should exist in premium tier" >&2
  exit 1
fi
echo "    OK: condition-gated PremiumOnlyParam (Fn::Equals) PRESENT in premium"

if ! ssm_exists "${PREMIUM_PRIMARY_PARAM}"; then
  echo "FAIL: PremiumPrimaryParam '${PREMIUM_PRIMARY_PARAM}' is ABSENT but should exist (premium AND primary)" >&2
  exit 1
fi
echo "    OK: Fn::And condition-gated PremiumPrimaryParam PRESENT in premium+primary"

TOPIC_ARN=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
  | jq -r '.outputs.TopicArn // empty')
if [ -z "${TOPIC_ARN}" ]; then
  echo "FAIL: could not resolve TopicArn from cdkd state output" >&2
  exit 1
fi
echo "    OK: resolved topic ARN ${TOPIC_ARN}"

DISPLAY=$(aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
  --query 'Attributes.DisplayName' --output text)
if [ "${DISPLAY}" != "Premium Notifications" ]; then
  echo "FAIL: SNS DisplayName is '${DISPLAY}', expected 'Premium Notifications' (Fn::If set branch)" >&2
  exit 1
fi
echo "    OK: Fn::If DisplayName SET to 'Premium Notifications' in premium"

TIER_TAG=$(topic_tag_value "Tier")
if [ "${TIER_TAG}" != "premium" ]; then
  echo "FAIL: SNS Tier tag is '${TIER_TAG}', expected 'premium' (Fn::If tag branch)" >&2
  exit 1
fi
echo "    OK: Fn::If tag value branch reached AWS == 'premium'"

OR_TAG=$(topic_tag_value "PremiumOrSecondary")
if [ "${OR_TAG}" != "yes" ]; then
  echo "FAIL: SNS PremiumOrSecondary tag is '${OR_TAG}', expected 'yes' (Fn::Or true)" >&2
  exit 1
fi
echo "    OK: Fn::Or condition branch reached AWS == 'yes'"

PADDED_POLICY_ARN=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
  | jq -r '.outputs.PaddedPolicyArn // empty')
if [ -z "${PADDED_POLICY_ARN}" ]; then
  echo "FAIL: could not resolve PaddedPolicyArn from cdkd state output" >&2
  exit 1
fi
PHASE1_DESCRIPTION=$(aws iam get-policy --policy-arn "${PADDED_POLICY_ARN}" --output json | jq -r '.Policy.Description')
if [ "${PHASE1_DESCRIPTION}" != "$(printf '  cdkd padded policy\t\n')" ]; then
  echo "FAIL: IAM does not keep the padded Description (got '${PHASE1_DESCRIPTION}'), so phase 2c proves nothing" >&2
  exit 1
fi
echo "    OK: PaddedPolicy created with a literal padded Description (${PADDED_POLICY_ARN})"

echo ""
echo "==> Phase 2: redeploy with -c tier=basic (conditions flip)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  -c tier=basic \
  --yes

LABEL=$(ssm_value "${TIER_LABEL_PARAM}")
if [ "${LABEL}" != "tier-is-basic" ]; then
  echo "FAIL: TierLabelParam Value is '${LABEL}', expected 'tier-is-basic' (Fn::If basic branch)" >&2
  exit 1
fi
echo "    OK: Fn::If property branch flipped on AWS == 'tier-is-basic'"

PHASE2_POLICY_ARN=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
  | jq -r '.outputs.PaddedPolicyArn // empty')
if [ "${PHASE2_POLICY_ARN}" != "${PADDED_POLICY_ARN}" ]; then
  echo "FAIL: PaddedPolicy was replaced (${PADDED_POLICY_ARN} -> ${PHASE2_POLICY_ARN}): its create-only Description now comes from a parameter whose Default is the same padded text, which an untrimmed binding gives unchanged (go-to-k/cdkd#9422)" >&2
  exit 1
fi
if gone_probe aws iam get-policy --policy-arn "${PADDED_POLICY_ARN}"; then
  echo "FAIL: PaddedPolicy ${PADDED_POLICY_ARN} is gone after phase 2 (go-to-k/cdkd#9422)" >&2
  exit 1
fi
echo "    OK: PaddedPolicy kept its physical id when its padded Description moved to a parameter"

JOINED=$(ssm_value "${JOINED_TIER_PARAM}")
if [ "${JOINED}" != "tier,end" ]; then
  echo "FAIL: JoinedTierParam Value is '${JOINED}', expected 'tier,end' (an Fn::Join part that is AWS::NoValue drops out with its delimiter; 'tier,Symbol(AWS::NoValue),end' is go-to-k/cdkd#9255)" >&2
  exit 1
fi
echo "    OK: Fn::Join dropped the AWS::NoValue part on AWS == 'tier,end'"

if ssm_exists "${PREMIUM_ONLY_PARAM}"; then
  echo "FAIL: PremiumOnlyParam '${PREMIUM_ONLY_PARAM}' STILL EXISTS but should be removed in basic tier" >&2
  exit 1
fi
echo "    OK: condition-gated PremiumOnlyParam ABSENT in basic (resource removed)"

if ssm_exists "${PREMIUM_PRIMARY_PARAM}"; then
  echo "FAIL: PremiumPrimaryParam '${PREMIUM_PRIMARY_PARAM}' STILL EXISTS but should be removed (not premium+primary)" >&2
  exit 1
fi
echo "    OK: Fn::And condition-gated PremiumPrimaryParam ABSENT in basic"

DISPLAY=$(aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
  --query 'Attributes.DisplayName' --output text)
if [ -n "${DISPLAY}" ] && [ "${DISPLAY}" != "None" ]; then
  echo "FAIL: SNS DisplayName is '${DISPLAY}', expected ABSENT (Fn::If -> AWS::NoValue)" >&2
  exit 1
fi
echo "    OK: Fn::If -> AWS::NoValue OMITTED DisplayName on AWS in basic"

TIER_TAG=$(topic_tag_value "Tier")
if [ "${TIER_TAG}" != "basic" ]; then
  echo "FAIL: SNS Tier tag is '${TIER_TAG}', expected 'basic' after flip" >&2
  exit 1
fi
echo "    OK: Fn::If tag value flipped on AWS == 'basic'"

OR_TAG=$(topic_tag_value "PremiumOrSecondary")
if [ "${OR_TAG}" != "no" ]; then
  echo "FAIL: SNS PremiumOrSecondary tag is '${OR_TAG}', expected 'no' (Fn::Or false)" >&2
  exit 1
fi
echo "    OK: Fn::Or condition flipped on AWS == 'no'"

echo ""
echo "==> Phase 2b: unchanged basic template diffs to no changes (#4471)"
set +e
DIFF_OUT=$(node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  -c tier=basic --fail 2>&1)
DIFF_RC=$?
set -e
[ "${DIFF_RC}" -eq 0 ] || {
  printf '%s\n' "${DIFF_OUT}" >&2
  echo "FAIL: cdkd diff -c tier=basic --fail exited ${DIFF_RC} on the just-deployed template (expected 0, no changes). 1 with the topic's DisplayName listed as changed is go-to-k/cdkd#4471 (a top-level Fn::If -> AWS::NoValue diffed as a perpetual UPDATE); anything else is a failed diff run." >&2
  exit 1
}
echo "    OK: diff --fail exits 0 (the NoValue-omitted DisplayName is not a change)"

REDEPLOY_OUT=$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  -c tier=basic --yes 2>&1) || {
  printf '%s\n' "${REDEPLOY_OUT}" >&2
  echo "FAIL: the unchanged basic redeploy failed" >&2
  exit 1
}
# Must match the no-change log line in deploy-flow.ts.
if ! grep -qF 'No changes detected. Stack is up to date.' <<<"${REDEPLOY_OUT}"; then
  printf '%s\n' "${REDEPLOY_OUT}" >&2
  echo "FAIL: the unchanged basic redeploy planned a change (expected 'No changes detected. Stack is up to date.'); an UPDATE of the topic is go-to-k/cdkd#4471 on the deploy path" >&2
  exit 1
fi
echo "    OK: unchanged basic redeploy is a no-op"

echo ""
echo "==> Phase 2c: a real change of the padded Description reaches AWS trimmed (go-to-k/cdkd#9422)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  -c tier=basic \
  -c description=other \
  --yes
CHANGED_POLICY_ARN=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
  | jq -r '.outputs.PaddedPolicyArn // empty')
if [ -z "${CHANGED_POLICY_ARN}" ]; then
  echo "FAIL: could not resolve PaddedPolicyArn after the Description change" >&2
  exit 1
fi
CHANGED_DESCRIPTION=$(aws iam get-policy --policy-arn "${CHANGED_POLICY_ARN}" --query 'Policy.Description' --output text)
if [ "${CHANGED_DESCRIPTION}" != "other" ]; then
  echo "FAIL: PaddedPolicy Description is '${CHANGED_DESCRIPTION}', expected 'other': a parameter Default '  other\\t\\n' binds trimmed, as CloudFormation does (go-to-k/cdkd#9422)" >&2
  exit 1
fi
echo "    OK: a changed padded Default reached AWS trimmed (${CHANGED_POLICY_ARN})"

echo ""
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

if ssm_exists "${TIER_LABEL_PARAM}"; then
  echo "FAIL: TierLabelParam still exists after destroy" >&2
  exit 1
fi
if ssm_exists "${JOINED_TIER_PARAM}"; then
  echo "FAIL: JoinedTierParam still exists after destroy" >&2
  exit 1
fi
for padded in "${PADDED_ONLY_PARAM}"; do
  assert_gone "SSM parameter '${padded}' still exists after destroy" aws ssm get-parameter --name "${padded}" --region "${REGION}"
done
assert_gone "IAM policy '${PADDED_POLICY_ARN}' still exists after destroy" aws iam get-policy --policy-arn "${PADDED_POLICY_ARN}"
assert_gone "IAM policy '${CHANGED_POLICY_ARN}' still exists after destroy" aws iam get-policy --policy-arn "${CHANGED_POLICY_ARN}"
assert_gone "SNS topic '${TOPIC_ARN}' still exists after destroy" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
echo "    OK: all AWS resources gone after destroy"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> conditions-and-if test passed"
