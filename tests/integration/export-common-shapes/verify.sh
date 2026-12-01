#!/usr/bin/env bash
#
# Real-AWS validation that `cdkd export` handles everyday CDK shapes
# (go-to-k/cdkd#7437):
#
#   - a Cognito user pool with an app client and a domain, whose composite
#     identifiers `[UserPoolId, ClientId]` / `[UserPoolId, Domain]` used to
#     block the export;
#   - an HTTP API with an `HttpUserPoolAuthorizer`, identifier
#     `[AuthorizerId, ApiId]`;
#   - an SNS topic with an SQS subscription, whose `AWS::SQS::QueuePolicy`
#     CloudFormation cannot import: phase 2 re-creates it, overwriting the
#     queue's policy in place;
#   - the topic's `AWS::SNS::TopicPolicy` (`addToResourcePolicy`), the same way.
#
# Steps:
#   1. cdkd deploy; read the ids the stack recorded; the queue holds the
#      subscription's policy.
#   2. cdkd export --include-non-importable --yes; the plan resolves the three
#      composite identifiers and lists the queue policy for pre-delete.
#   3. The CloudFormation stack is UPDATE_COMPLETE (phase 2 ran), it adopted
#      the SAME app client (no replacement), and the queue holds the policy
#      again, now from CloudFormation.
#   4. cdkd state is gone.
#   5. Delete the CloudFormation stack and probe every resource gone.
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
TEST_DIR="$(pwd)"
STACK="CdkdExportCommonShapesExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
EXPORT_LOG="$(mktemp -t cdkd-export-common-shapes.XXXXXX)"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: ${LOCAL_DIST} missing (run 'vp run build' first)" >&2; exit 1; }

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
# A Cognito domain prefix is global: carry the account id, and the same value
# into the deploy and the export synth.
export CDKD_EXPORT_SHAPES_DOMAIN_PREFIX="cdkd-export-shapes-${ACCOUNT_ID}"

# Fixture-local CLI (no step here calls the upstream `cdk`, but the fixture
# installs its pinned dependencies the same way every fixture does).
[ -x "${TEST_DIR}/node_modules/.bin/cdk" ] || vp install
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}

# The queue's `Policy` attribute ('' when it holds none).
queue_policy() { # usage: queue_policy <queueUrl>
  local out
  out="$(aws sqs get-queue-attributes --queue-url "$1" --attribute-names Policy \
    --region "${REGION}" --query 'Attributes.Policy' --output text)" || return 1
  [ "${out}" = "None" ] && out=''
  printf '%s' "${out}"
}

# The topic's `Policy` attribute.
topic_policy() { # usage: topic_policy <topicArn>
  aws sns get-topic-attributes --topic-arn "$1" --region "${REGION}" \
    --query 'Attributes.Policy' --output text
}
TOPIC_SID='CdkdExportShapesPublish'

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
    echo "[verify] export log (${EXPORT_LOG}):"
    sed 's/^/  /' "${EXPORT_LOG}" 2>/dev/null | tail -80
  fi
  # The export moved the stack to CloudFormation: delete it there.
  if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: aws cloudformation delete-stack ${STACK}"
    aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
    aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
  fi
  # A run that stopped before or during the export left cdkd state.
  if aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: cdkd destroy ${STACK}"
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
  fi
  aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" --region "${REGION}" >/dev/null 2>&1
  rm -f "${EXPORT_LOG}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# Pre-run cleanup: a previous run's CloudFormation stack or cdkd state.
if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] pre-run: deleting leftover CloudFormation stack ${STACK}"
  aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
  aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
fi

echo "[verify] step 1: cdkd deploy ${STACK}"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

POOL_ID="$(state_json | jq -r '.outputs.UserPoolId // empty')"
CLIENT_ID="$(state_json | jq -r '.outputs.UserPoolClientId // empty')"
API_ID="$(state_json | jq -r '.outputs.HttpApiId // empty')"
TOPIC_ARN="$(state_json | jq -r '.outputs.TopicArn // empty')"
QUEUE_URL="$(state_json | jq -r '.outputs.QueueUrl // empty')"
for v in POOL_ID CLIENT_ID API_ID TOPIC_ARN QUEUE_URL; do
  [ -n "${!v}" ] || { echo "[verify] FAIL: output for ${v} missing from cdkd state"; exit 1; }
done
echo "[verify]   pool=${POOL_ID} client=${CLIENT_ID} api=${API_ID}"

POLICY_BEFORE="$(queue_policy "${QUEUE_URL}")"
if ! grep -qF "${TOPIC_ARN}" <<<"${POLICY_BEFORE}"; then
  echo "[verify] FAIL: the queue's policy does not name the topic after the deploy: '${POLICY_BEFORE}'"
  exit 1
fi
TOPIC_POLICY_BEFORE="$(topic_policy "${TOPIC_ARN}")" || { echo "[verify] FAIL: get-topic-attributes failed"; exit 1; }
if ! grep -qF "${TOPIC_SID}" <<<"${TOPIC_POLICY_BEFORE}"; then
  echo "[verify] FAIL: the topic's policy lacks ${TOPIC_SID} after the deploy: '${TOPIC_POLICY_BEFORE}'"
  exit 1
fi
echo "[verify] step 1 ok: the queue and the topic hold their policies"

echo "[verify] step 2: cdkd export --include-non-importable --yes"
set +e
node "${LOCAL_DIST}" export "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --include-non-importable --yes --verbose >"${EXPORT_LOG}" 2>&1
EXPORT_RC=$?
set -e
# The issue's symptom: a composite-identifier or not-importable refusal.
if grep -qE 'composite primary identifier|not supported for Import' "${EXPORT_LOG}"; then
  echo "[verify] FAIL: the export still refused a resource:"
  grep -E 'composite primary identifier|not supported for Import' "${EXPORT_LOG}" | sed 's/^/  /'
  exit 1
fi
# The resolved identifiers, by value. The plan row is
# `<logicalId> (<Type>) ← <Field>=<value>, <Field>=<value>`.
assert_plan_row() { # usage: assert_plan_row <label> <extended-regex>
  if ! grep -qE "$2" "${EXPORT_LOG}"; then
    echo "[verify] FAIL: the import plan has no ${1} row matching /${2}/"
    grep -F '(AWS::' "${EXPORT_LOG}" | sed 's/^/  /'
    exit 1
  fi
  echo "[verify]   ${1} resolved"
}
assert_plan_row 'AWS::Cognito::UserPoolClient' \
  "\\(AWS::Cognito::UserPoolClient\\) ← UserPoolId=\"?${POOL_ID}\"?, ClientId=\"?${CLIENT_ID}\"?"
assert_plan_row 'AWS::Cognito::UserPoolDomain' \
  "\\(AWS::Cognito::UserPoolDomain\\) ← UserPoolId=\"?${POOL_ID}\"?, Domain=\"?${CDKD_EXPORT_SHAPES_DOMAIN_PREFIX}\"?"
assert_plan_row 'AWS::ApiGatewayV2::Authorizer' \
  "\\(AWS::ApiGatewayV2::Authorizer\\) ← (AuthorizerId=\"?[a-z0-9]+\"?, ApiId=\"?${API_ID}\"?|ApiId=\"?${API_ID}\"?, AuthorizerId=\"?[a-z0-9]+\"?)"
# The queue policy is a pre-delete row, not an import row. Sentinel on the row
# shape `<id> (<Type>) — physicalId: <id>` and its line saying nothing is deleted.
assert_plan_row 'AWS::SQS::QueuePolicy pre-delete' '\(AWS::SQS::QueuePolicy\) — physicalId:'
assert_plan_row 'AWS::SQS::QueuePolicy in-place line' "nothing is deleted: phase 2's CREATE replaces the policy of queue"
assert_plan_row 'AWS::SNS::TopicPolicy pre-delete' '\(AWS::SNS::TopicPolicy\) — physicalId:'
assert_plan_row 'AWS::SNS::TopicPolicy in-place line' "nothing is deleted: phase 2's CREATE replaces the policy of topic"
# The between-phase step reads the queue / topic policy and deletes nothing.
# Sentinel: the read line must be present before its absence check can mean
# anything.
assert_plan_row 'AWS::SQS::QueuePolicy read step' 'Reading the policy of .*\(AWS::SQS::QueuePolicy\), which phase 2 replaces in place'
assert_plan_row 'AWS::SQS::QueuePolicy read result' '✓ read the policy of .*\(phase 2 replaces it in place\)'
if grep -qE 'Pre-deleting AWS resource for .*\(AWS::(SQS::QueuePolicy|SNS::TopicPolicy)\)' "${EXPORT_LOG}"; then
  echo "[verify] FAIL: the export announced a pre-delete of a queue or topic policy"
  exit 1
fi
# Checked AFTER the symptom and plan assertions, so a refusal is named by the
# shape it refused rather than by a bare exit code.
if [ "${EXPORT_RC}" -ne 0 ]; then
  echo "[verify] FAIL: cdkd export exited ${EXPORT_RC}"
  exit 1
fi
echo "[verify] step 2 ok"

echo "[verify] step 3: the CloudFormation stack"
STATUS="$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" \
  --query 'Stacks[0].StackStatus' --output text)"
# Phase 2 runs because of the queue policy, so the stack ends UPDATE_COMPLETE.
if [ "${STATUS}" != "UPDATE_COMPLETE" ]; then
  echo "[verify] FAIL: expected UPDATE_COMPLETE (IMPORT then the phase-2 UPDATE), got ${STATUS}"
  exit 1
fi
cfn_physical_id() { # usage: cfn_physical_id <resource type>; one row expected
  aws cloudformation list-stack-resources --stack-name "${STACK}" --region "${REGION}" \
    --query "StackResourceSummaries[?ResourceType=='$1'].PhysicalResourceId" --output text
}
CFN_CLIENT="$(cfn_physical_id AWS::Cognito::UserPoolClient)" || { echo "[verify] FAIL: list-stack-resources failed"; exit 1; }
if [ "${CFN_CLIENT}" != "${CLIENT_ID}" ]; then
  echo "[verify] FAIL: CloudFormation holds app client '${CFN_CLIENT}', not the deployed '${CLIENT_ID}'"
  exit 1
fi
LIVE_CLIENTS="$(aws cognito-idp list-user-pool-clients --user-pool-id "${POOL_ID}" --region "${REGION}" \
  --query 'UserPoolClients[].ClientId' --output text)" || { echo "[verify] FAIL: list-user-pool-clients failed"; exit 1; }
if [ "${LIVE_CLIENTS}" != "${CLIENT_ID}" ]; then
  echo "[verify] FAIL: the pool's clients are '${LIVE_CLIENTS}', expected only '${CLIENT_ID}' (replaced?)"
  exit 1
fi
CFN_QUEUE_POLICY="$(cfn_physical_id AWS::SQS::QueuePolicy)" || { echo "[verify] FAIL: list-stack-resources failed"; exit 1; }
if [ -z "${CFN_QUEUE_POLICY}" ] || [ "${CFN_QUEUE_POLICY}" = "None" ]; then
  echo "[verify] FAIL: the CloudFormation stack holds no AWS::SQS::QueuePolicy"
  exit 1
fi
# SQS applies a policy change within about a minute; read until it names the topic.
POLICY_AFTER=''
for _ in $(seq 1 12); do
  POLICY_AFTER="$(queue_policy "${QUEUE_URL}")" || { echo "[verify] FAIL: get-queue-attributes failed"; exit 1; }
  grep -qF "${TOPIC_ARN}" <<<"${POLICY_AFTER}" && break
  sleep 5
done
if ! grep -qF "${TOPIC_ARN}" <<<"${POLICY_AFTER}"; then
  echo "[verify] FAIL: the queue's policy does not name the topic after the export: '${POLICY_AFTER}'"
  exit 1
fi
CFN_TOPIC_POLICY="$(cfn_physical_id AWS::SNS::TopicPolicy)" || { echo "[verify] FAIL: list-stack-resources failed"; exit 1; }
if [ -z "${CFN_TOPIC_POLICY}" ] || [ "${CFN_TOPIC_POLICY}" = "None" ]; then
  echo "[verify] FAIL: the CloudFormation stack holds no AWS::SNS::TopicPolicy"
  exit 1
fi
TOPIC_POLICY_AFTER=''
for _ in $(seq 1 12); do
  TOPIC_POLICY_AFTER="$(topic_policy "${TOPIC_ARN}")" || { echo "[verify] FAIL: get-topic-attributes failed"; exit 1; }
  grep -qF "${TOPIC_SID}" <<<"${TOPIC_POLICY_AFTER}" && break
  sleep 5
done
if ! grep -qF "${TOPIC_SID}" <<<"${TOPIC_POLICY_AFTER}"; then
  echo "[verify] FAIL: the topic's policy lacks ${TOPIC_SID} after the export: '${TOPIC_POLICY_AFTER}'"
  exit 1
fi
echo "[verify] step 3 ok: ${STATUS}, client ${CLIENT_ID} kept, queue and topic policies re-created"

echo "[verify] step 4: cdkd state is gone"
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
echo "[verify] step 4 ok"

echo "[verify] step 5: delete the CloudFormation stack"
aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}"
aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}"
assert_gone "user pool ${POOL_ID} still exists" \
  aws cognito-idp describe-user-pool --user-pool-id "${POOL_ID}" --region "${REGION}"
assert_gone "HTTP API ${API_ID} still exists" \
  aws apigatewayv2 get-api --api-id "${API_ID}" --region "${REGION}"
assert_gone "topic ${TOPIC_ARN} still exists" \
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "queue ${QUEUE_URL} still exists" \
  aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --attribute-names QueueArn --region "${REGION}"
# A missing domain answers an empty description, not an error.
DOMAIN_POOL="$(aws cognito-idp describe-user-pool-domain --domain "${CDKD_EXPORT_SHAPES_DOMAIN_PREFIX}" \
  --region "${REGION}" --query 'DomainDescription.UserPoolId' --output text)" \
  || { echo "[verify] FAIL: describe-user-pool-domain failed"; exit 1; }
if [ -n "${DOMAIN_POOL}" ] && [ "${DOMAIN_POOL}" != "None" ]; then
  echo "[verify] FAIL: domain ${CDKD_EXPORT_SHAPES_DOMAIN_PREFIX} still belongs to pool ${DOMAIN_POOL}"
  exit 1
fi
echo "[verify] step 5 ok: every resource gone"

trap - EXIT INT TERM
rm -f "${EXPORT_LOG}"
echo "[verify] PASS — cdkd export adopted the Cognito client / domain and HTTP API authorizer, and re-created the queue policy"
