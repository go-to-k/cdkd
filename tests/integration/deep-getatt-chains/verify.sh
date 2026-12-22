#!/usr/bin/env bash

set -euo pipefail

# The `aws` guard matters: a shifted arg would run a missing command, whose "command not found"
# reads as gone.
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

STACK="CdkdDeepGetAttChainsExample"
REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

TOPIC_NAME="cdkd-getatt-chain-topic"
ALARM_NAME="cdkd-getatt-chain-alarm"
MATH_ALARM_NAME="cdkd-getatt-chain-math-alarm"
COMPOSITE_ALARM_NAME="cdkd-getatt-chain-composite"
PARAM_NAME="/cdkd/getatt-chain/composite-and-alarm-arns"
FUNCTION_NAME="cdkd-getatt-chain-fn"
FIXTURE_TAG_KEY="cdkd:integ-fixture"
FIXTURE_TAG_VALUE="deep-getatt-chains"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

fail() {
  echo "[verify] FAIL: $*" >&2
  exit 1
}

cleanup() {
  echo "==> Cleanup (errors during this block are tolerated)"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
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

if [ ! -f "${LOCAL_DIST}" ]; then
  fail "local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first"
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

echo ""
echo "==> Phase 1: deploy"
set +e
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1 | tee /tmp/cdkd-getatt-chain-deploy.log
DEPLOY_RC=${PIPESTATUS[0]}
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "[verify] deploy failed (rc=${DEPLOY_RC}); failing resource + error:" >&2
  grep -iE 'fail|error|✗|rollback' /tmp/cdkd-getatt-chain-deploy.log | tail -20 >&2 || true
  fail "deploy did not complete cleanly"
fi

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || true)
if [ -z "${STATE}" ]; then
  fail "no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy"
fi

echo ""
echo "==> Reading real upstream attributes from AWS"

REAL_TOPIC_ARN=$(aws sns list-topics --region "${REGION}" \
  --query "Topics[?ends_with(TopicArn, ':${TOPIC_NAME}')].TopicArn | [0]" \
  --output text)
[ -n "${REAL_TOPIC_ARN}" ] && [ "${REAL_TOPIC_ARN}" != "None" ] \
  || fail "could not resolve real TopicArn for ${TOPIC_NAME}"
echo "    A SNS TopicArn        = ${REAL_TOPIC_ARN}"

REAL_ALARM_ARN=$(aws cloudwatch describe-alarms --region "${REGION}" \
  --alarm-names "${ALARM_NAME}" --alarm-types MetricAlarm \
  --query 'MetricAlarms[0].AlarmArn' --output text)
[ -n "${REAL_ALARM_ARN}" ] && [ "${REAL_ALARM_ARN}" != "None" ] \
  || fail "could not resolve real AlarmArn for ${ALARM_NAME}"
echo "    B Alarm Arn           = ${REAL_ALARM_ARN}"

REAL_COMPOSITE_ARN=$(aws cloudwatch describe-alarms --region "${REGION}" \
  --alarm-names "${COMPOSITE_ALARM_NAME}" --alarm-types CompositeAlarm \
  --query 'CompositeAlarms[0].AlarmArn' --output text)
[ -n "${REAL_COMPOSITE_ARN}" ] && [ "${REAL_COMPOSITE_ARN}" != "None" ] \
  || fail "could not resolve real CompositeAlarm Arn for ${COMPOSITE_ALARM_NAME} (CC-API link)"
echo "    C Composite Arn       = ${REAL_COMPOSITE_ARN}"

echo ""
echo "==> Link A->B (SDK->SDK): SNS TopicArn must reach alarm B's AlarmActions"
B_ACTION=$(aws cloudwatch describe-alarms --region "${REGION}" \
  --alarm-names "${ALARM_NAME}" --alarm-types MetricAlarm \
  --query 'MetricAlarms[0].AlarmActions[0]' --output text)
if [ "${B_ACTION}" != "${REAL_TOPIC_ARN}" ]; then
  fail "link A->B broken: alarm AlarmActions[0] is '${B_ACTION}', expected real TopicArn '${REAL_TOPIC_ARN}' (Fn::GetAtt[Topic,TopicArn] mis-resolved)"
fi
echo "    OK: alarm AlarmActions[0] == real SNS TopicArn"

echo ""
echo "==> Link B->C (SDK->CC-API): alarm B's name must reach composite C's AlarmRule"
C_RULE=$(aws cloudwatch describe-alarms --region "${REGION}" \
  --alarm-names "${COMPOSITE_ALARM_NAME}" --alarm-types CompositeAlarm \
  --query 'CompositeAlarms[0].AlarmRule' --output text)
# AWS may rewrite AlarmRule to reference the alarm by ARN, so accept either the name or the ARN.
case "${C_RULE}" in
  *"${ALARM_NAME}"*) ;;
  *) fail "link B->C broken: composite AlarmRule '${C_RULE}' does not reference alarm '${ALARM_NAME}' (Fn::Sub[Ref ChainAlarm] mis-resolved)" ;;
esac
echo "    OK: composite AlarmRule references alarm B's name"

echo ""
echo "==> Alarm B2 (SDK): the metric-math alarm's Metrics[].AccountId must reach AWS"
[ -n "${ACCOUNT_ID}" ] && [ "${ACCOUNT_ID}" != "None" ] \
  || fail "could not resolve this account's id from sts get-caller-identity"
B2_ACCOUNT=$(aws cloudwatch describe-alarms --region "${REGION}" \
  --alarm-names "${MATH_ALARM_NAME}" --alarm-types MetricAlarm \
  --query 'MetricAlarms[0].Metrics[?MetricStat].AccountId | [0]' --output text)
if [ "${B2_ACCOUNT}" != "${ACCOUNT_ID}" ]; then
  fail "alarm ${MATH_ALARM_NAME} MetricStat AccountId is '${B2_ACCOUNT}', expected '${ACCOUNT_ID}' (Metrics[].AccountId dropped before PutMetricAlarm)"
fi
echo "    OK: math alarm's MetricStat entry carries AccountId == this account"

echo ""
echo "==> Link C->D (CC-API->SDK): composite C.Arn + alarm B.Arn must reach SSM param D's Value"
EXPECTED_PARAM_VALUE="composite=${REAL_COMPOSITE_ARN};alarm=${REAL_ALARM_ARN}"
REAL_PARAM_VALUE=$(aws ssm get-parameter --region "${REGION}" \
  --name "${PARAM_NAME}" --query 'Parameter.Value' --output text)
if [ "${REAL_PARAM_VALUE}" != "${EXPECTED_PARAM_VALUE}" ]; then
  fail "link C->D broken: SSM param Value is '${REAL_PARAM_VALUE}', expected '${EXPECTED_PARAM_VALUE}' (Fn::GetAtt[CompositeAlarm,Arn] CC-API attr mis-resolved)"
fi
echo "    OK: SSM param Value == joined real composite Arn + alarm Arn"

echo ""
echo "==> Link {A,C,D}->E (terminal multi-attr): Lambda env must resolve every upstream attr"
ENV_JSON=$(aws lambda get-function-configuration --region "${REGION}" \
  --function-name "${FUNCTION_NAME}" --query 'Environment.Variables' --output json)

E_TOPIC=$(echo "${ENV_JSON}" | jq -r '.UPSTREAM_TOPIC_ARN // empty')
[ "${E_TOPIC}" = "${REAL_TOPIC_ARN}" ] \
  || fail "link A->E broken: Lambda UPSTREAM_TOPIC_ARN is '${E_TOPIC}', expected '${REAL_TOPIC_ARN}'"

E_COMPOSITE=$(echo "${ENV_JSON}" | jq -r '.UPSTREAM_COMPOSITE_ARN // empty')
[ "${E_COMPOSITE}" = "${REAL_COMPOSITE_ARN}" ] \
  || fail "link C->E broken: Lambda UPSTREAM_COMPOSITE_ARN is '${E_COMPOSITE}', expected '${REAL_COMPOSITE_ARN}' (CC-API attr mis-resolved)"

E_PARAM=$(echo "${ENV_JSON}" | jq -r '.UPSTREAM_PARAM_NAME // empty')
[ "${E_PARAM}" = "${PARAM_NAME}" ] \
  || fail "link D->E broken: Lambda UPSTREAM_PARAM_NAME is '${E_PARAM}', expected '${PARAM_NAME}'"

E_JOINED=$(echo "${ENV_JSON}" | jq -r '.UPSTREAM_JOINED // empty')
EXPECTED_JOINED="topic=${REAL_TOPIC_ARN}|composite=${REAL_COMPOSITE_ARN}|param=${PARAM_NAME}"
[ "${E_JOINED}" = "${EXPECTED_JOINED}" ] \
  || fail "link {A,C,D}->E broken: Lambda UPSTREAM_JOINED is '${E_JOINED}', expected '${EXPECTED_JOINED}' (multi-attr Fn::Sub mis-resolved)"

echo "    OK: Lambda env resolves topic + composite + param + joined to real upstream attrs"

echo ""
echo "==> Phase 2: destroy"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1 | tee /tmp/cdkd-getatt-chain-destroy.log
DESTROY_RC=${PIPESTATUS[0]}
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "[verify] destroy failed (rc=${DESTROY_RC}); tail:" >&2
  tail -20 /tmp/cdkd-getatt-chain-destroy.log >&2 || true
  fail "destroy did not complete cleanly"
fi

echo ""
echo "==> Post-destroy: assert named resources are gone"

assert_gone "Lambda ${FUNCTION_NAME} still exists after destroy" aws lambda get-function-configuration --region "${REGION}" --function-name "${FUNCTION_NAME}"
echo "    OK: Lambda E is gone"

assert_gone "SSM parameter ${PARAM_NAME} still exists after destroy" aws ssm get-parameter --region "${REGION}" --name "${PARAM_NAME}"
echo "    OK: SSM param D is gone"

C_LEFT=$(aws cloudwatch describe-alarms --region "${REGION}" \
  --alarm-names "${COMPOSITE_ALARM_NAME}" --alarm-types CompositeAlarm \
  --query 'CompositeAlarms[0].AlarmArn' --output text)
if [ -n "${C_LEFT}" ] && [ "${C_LEFT}" != "None" ]; then
  fail "CompositeAlarm ${COMPOSITE_ALARM_NAME} still exists after destroy"
fi
echo "    OK: composite alarm C is gone"

B_LEFT=$(aws cloudwatch describe-alarms --region "${REGION}" \
  --alarm-names "${ALARM_NAME}" --alarm-types MetricAlarm \
  --query 'MetricAlarms[0].AlarmArn' --output text)
if [ -n "${B_LEFT}" ] && [ "${B_LEFT}" != "None" ]; then
  fail "Alarm ${ALARM_NAME} still exists after destroy"
fi
echo "    OK: alarm B is gone"

B2_LEFT=$(aws cloudwatch describe-alarms --region "${REGION}" \
  --alarm-names "${MATH_ALARM_NAME}" --alarm-types MetricAlarm \
  --query 'MetricAlarms[0].AlarmArn' --output text)
if [ -n "${B2_LEFT}" ] && [ "${B2_LEFT}" != "None" ]; then
  fail "Alarm ${MATH_ALARM_NAME} still exists after destroy"
fi
echo "    OK: math alarm B2 is gone"

A_LEFT=$(aws sns list-topics --region "${REGION}" \
  --query "Topics[?ends_with(TopicArn, ':${TOPIC_NAME}')].TopicArn | [0]" \
  --output text)
if [ -n "${A_LEFT}" ] && [ "${A_LEFT}" != "None" ]; then
  fail "SNS topic ${TOPIC_NAME} still exists after destroy"
fi
echo "    OK: SNS topic A is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "[verify] PASS: deep GetAtt chain resolved correctly across all SDK + CC-API links, and destroy was clean"
