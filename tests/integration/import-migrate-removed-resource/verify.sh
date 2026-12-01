#!/usr/bin/env bash
#
# End-to-end real-AWS validation that a resource the CDK code REMOVED after the
# last `cdk deploy` is adopted by `cdkd import --migrate-from-cloudformation`,
# so the next `cdkd deploy` deletes it -- or, under `DeletionPolicy: Retain`,
# keeps it in AWS -- exactly as the next `cdk deploy` would have (issue #7402).
#
# Flow:
#   1. Build cdkd; install the fixture's pinned aws-cdk.
#   2. Pre-flight: no CloudFormation stack, no cdkd state, no named resource.
#   3. `cdk deploy` WITHOUT CDKD_TEST_UPDATE (v1): two kept resources plus a
#      topic, an SqsSubscription (subscription + queue policy it DependsOn)
#      and a RETAIN queue the v2 code removes.
#   4. `cdkd import --migrate-from-cloudformation --yes` WITH
#      CDKD_TEST_UPDATE=true (v2). State must hold all six, the four removed
#      ones with their DEPLOYED DeletionPolicy and the subscription depending
#      on the queue policy, and the run must name them as removed from the
#      code and claim every resource for cdkd.
#   5. `cdkd diff --json` shows exactly the four removals: the topic, the
#      subscription and the queue policy WILL_DESTROY, the queue WILL_ORPHAN.
#   6. `cdkd deploy`: the topic, subscription and queue policy are gone from
#      AWS, the retained queue still exists, none of the four is in state; the
#      next diff is clean.
#   7. Delete the retained queue by API, `cdkd destroy --force`, and gone-probe
#      every resource, the state file and the CloudFormation stack.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/import-migrate-removed-resource"
CLI="node ${REPO_ROOT}/dist/cli.js"

STACK="CdkdImportMigrateRemovedExample"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_STATE_KEY="cdkd/${STACK}~Inner/${REGION}/state.json"
PARTITION="$(aws sts get-caller-identity --query Arn --output text | cut -d: -f2)"

KEPT_TOPIC_ARN="arn:${PARTITION}:sns:${REGION}:${ACCOUNT_ID}:cdkd-integ-mig-removed-kept-${REGION}"
INNER_KEPT_TOPIC_ARN="arn:${PARTITION}:sns:${REGION}:${ACCOUNT_ID}:cdkd-integ-mig-removed-inner-kept-${REGION}"
INNER_REMOVED_TOPIC_ARN="arn:${PARTITION}:sns:${REGION}:${ACCOUNT_ID}:cdkd-integ-mig-removed-inner-plain-${REGION}"
REMOVED_TOPIC_ARN="arn:${PARTITION}:sns:${REGION}:${ACCOUNT_ID}:cdkd-integ-mig-removed-plain-${REGION}"
KEPT_QUEUE_NAME="cdkd-integ-mig-removed-kept-${REGION}"
RETAINED_QUEUE_NAME="cdkd-integ-mig-removed-retained-${REGION}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-import-migrate-removed-resource.XXXXXX")"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# The import writes cdkd state BEFORE it retires the CloudFormation stack, so
# one of the two owns the resources at every point: destroy through whichever
# holds them. Every name is fixed, so a run that lost both records still
# leaves deterministic names to sweep; the RETAIN queue outlives both.
cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
  fi
  if [ -f "${REPO_ROOT}/dist/cli.js" ] && aws s3api head-object \
      --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: cdkd destroy ${STACK}"
    (cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1) || true
  fi
  if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: aws cloudformation delete-stack ${STACK}"
    aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}" || true
    aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}" || true
  fi
  # A root record lost before its nested one leaves the nested record behind.
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: removing leftover nested state ${CHILD_STATE_KEY}"
    aws s3 rm "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" --region "${REGION}" || true
  fi
  for topic in "${KEPT_TOPIC_ARN}" "${REMOVED_TOPIC_ARN}" "${INNER_KEPT_TOPIC_ARN}" "${INNER_REMOVED_TOPIC_ARN}"; do
    if aws sns get-topic-attributes --topic-arn "${topic}" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: deleting leftover topic ${topic}"
      aws sns delete-topic --topic-arn "${topic}" --region "${REGION}" || true
    fi
  done
  for queue in "${KEPT_QUEUE_NAME}" "${RETAINED_QUEUE_NAME}"; do
    url="$(aws sqs get-queue-url --queue-name "${queue}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
    if [ -n "${url}" ] && [ "${url}" != "None" ]; then
      echo "[verify] cleanup: deleting leftover queue ${queue}"
      aws sqs delete-queue --queue-url "${url}" --region "${REGION}" || true
    fi
  done
  rm -rf "${WORK}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 1: install + build cdkd, install fixture deps"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
(cd "${TEST_DIR}" && { [ -x node_modules/.bin/cdk ] || npm install; })
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"
CDK_RESOLVED="$(command -v cdk)"
CDK_VERSION="$(cdk --version)"
echo "[verify] step 1 ok: using ${CDK_RESOLVED} (${CDK_VERSION})"

echo "[verify] step 2: pre-flight orphan scan"
if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${STACK} already exists — clean up first"
  exit 1
fi
for key in "${STATE_KEY}" "${CHILD_STATE_KEY}"; do
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] FAIL: cdkd state ${key} already exists — clean up first"
    exit 1
  fi
done
for topic in "${KEPT_TOPIC_ARN}" "${REMOVED_TOPIC_ARN}" "${INNER_KEPT_TOPIC_ARN}" "${INNER_REMOVED_TOPIC_ARN}"; do
  if ! gone_probe aws sns get-topic-attributes --topic-arn "${topic}" --region "${REGION}"; then
    echo "[verify] FAIL: topic ${topic} already exists — clean up first"
    exit 1
  fi
done
for queue in "${KEPT_QUEUE_NAME}" "${RETAINED_QUEUE_NAME}"; do
  if ! gone_probe aws sqs get-queue-url --queue-name "${queue}" --region "${REGION}"; then
    echo "[verify] FAIL: queue ${queue} already exists — clean up first"
    exit 1
  fi
done

echo "[verify] step 3: cdk deploy WITHOUT the removal (v1)"
(cd "${TEST_DIR}" && env -u CDKD_TEST_UPDATE cdk deploy "${STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}")
aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --output json > "${WORK}/cfn-resources.json"
SUBSCRIPTION_ARN="$(python3 -c '
import json, sys
rows = json.load(open(sys.argv[1]))["StackResources"]
subs = [r["PhysicalResourceId"] for r in rows if r["ResourceType"] == "AWS::SNS::Subscription"]
print(subs[0] if len(subs) == 1 else "EXPECTED-ONE-SUBSCRIPTION-GOT-%d" % len(subs))
' "${WORK}/cfn-resources.json")"
QUEUE_POLICY_ID="$(python3 -c '
import json, sys
rows = json.load(open(sys.argv[1]))["StackResources"]
ids = [r["PhysicalResourceId"] for r in rows if r["ResourceType"] == "AWS::SQS::QueuePolicy"]
print(ids[0] if len(ids) == 1 else "EXPECTED-ONE-QUEUE-POLICY-GOT-%d" % len(ids))
' "${WORK}/cfn-resources.json")"
case "${QUEUE_POLICY_ID}" in
  EXPECTED-*) echo "[verify] FAIL: ${QUEUE_POLICY_ID}"; exit 1 ;;
esac
KEPT_QUEUE_URL="$(aws sqs get-queue-url --queue-name "${KEPT_QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text)"
kept_queue_policy() {
  aws sqs get-queue-attributes --queue-url "${KEPT_QUEUE_URL}" --attribute-names Policy \
    --region "${REGION}" --query 'Attributes.Policy' --output text
}
PREMISE_POLICY="$(kept_queue_policy)"
if [ -z "${PREMISE_POLICY}" ] || [ "${PREMISE_POLICY}" = "None" ]; then
  echo "[verify] FAIL: after cdk deploy the kept queue has no policy ('${PREMISE_POLICY}'); the SqsSubscription premise does not hold"
  exit 1
fi
case "${SUBSCRIPTION_ARN}" in
  arn:*:sns:*) ;;
  *) echo "[verify] FAIL: the subscription's physical id is '${SUBSCRIPTION_ARN}', expected an SNS subscription ARN"; exit 1 ;;
esac
RETAINED_QUEUE_URL="$(aws sqs get-queue-url --queue-name "${RETAINED_QUEUE_NAME}" --region "${REGION}" --query QueueUrl --output text)"
# The premise: v2 really drops the three, so the next `cdk deploy` would delete
# (or orphan) them. Were they still in the v2 template, every later step would
# pass on the pre-fix code too.
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true cdk synth "${STACK}" --quiet \
  --no-version-reporting --no-asset-metadata --no-path-metadata -o "${WORK}/cdk.out.v2")
V2_TYPES="$(python3 -c '
import json, sys
resources = json.load(open(sys.argv[1]))["Resources"]
print(" ".join(sorted(r["Type"] for r in resources.values())))
' "${WORK}/cdk.out.v2/${STACK}.template.json")"
if [ "${V2_TYPES}" != "AWS::CloudFormation::Stack AWS::SNS::Topic AWS::SQS::Queue" ]; then
  echo "[verify] FAIL: the v2 template holds '${V2_TYPES}', expected only the kept topic, queue and nested stack"
  exit 1
fi
V2_INNER_TOPICS="$(python3 -c '
import glob, json, sys
names = []
for path in glob.glob(sys.argv[1] + "/*.nested.template.json"):
    for r in json.load(open(path))["Resources"].values():
        if r["Type"] == "AWS::SNS::Topic":
            names.append(str(r.get("Properties", {}).get("TopicName")))
print(" ".join(sorted(names)))
' "${WORK}/cdk.out.v2")"
case "${V2_INNER_TOPICS}" in
  *inner-kept*) ;;
  *) echo "[verify] FAIL: the v2 nested template holds topics '${V2_INNER_TOPICS}', expected the kept one"; exit 1 ;;
esac
case "${V2_INNER_TOPICS}" in
  *inner-plain*) echo "[verify] FAIL: the v2 nested template still declares the removed topic"; exit 1 ;;
esac
echo "[verify] step 3 ok: subscription=${SUBSCRIPTION_ARN}, retained queue=${RETAINED_QUEUE_URL}"

echo "[verify] step 4: cdkd import --migrate-from-cloudformation WITH the removal (v2)"
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation \
  --yes) 2>&1 | tee "${WORK}/import.log"
PLAIN_IMPORT="$(sed 's/\x1b\[[0-9;]*m//g' "${WORK}/import.log")"
SUMMARY="$(printf '%s\n' "${PLAIN_IMPORT}" | grep -E '^Summary: ' | tail -1)"
if [ -z "${SUMMARY}" ]; then
  echo "[verify] FAIL: the import printed no 'Summary:' line (its wording changed?)"
  exit 1
fi
echo "[verify] import ${SUMMARY}"
# Seven root rows: the two kept resources, the `Inner` nested-stack row and the
# four removed ones (the nested child's rows are written with its own state).
if ! grep -q '^Summary: 7 imported (4 of them removed from the code' <<<"${SUMMARY}" \
    || ! grep -q ' 0 not found' <<<"${SUMMARY}" || ! grep -q ' 0 failed' <<<"${SUMMARY}"; then
  echo "[verify] FAIL: the import did not adopt the four removed resources beside the two kept ones and the nested stack row (issue #7402)"
  exit 1
fi
REMOVED_ROWS="$(grep -c "removed from the code after the last 'cdk deploy'" <<<"${PLAIN_IMPORT}" | tr -d '[:space:]' || true)"
if [ "${REMOVED_ROWS}" != "4" ]; then
  echo "[verify] FAIL: the import plan marked ${REMOVED_ROWS} row(s) as removed from the code, expected 4"
  exit 1
fi
if grep -q 'cdkd cannot adopt it' <<<"${PLAIN_IMPORT}"; then
  echo "[verify] FAIL: the import left a removed resource unadopted"
  exit 1
fi
if grep -q 'Failed to resolve intrinsics' <<<"${PLAIN_IMPORT}"; then
  echo "[verify] FAIL: the import left an unresolved intrinsic"
  exit 1
fi
if ! grep -q 'AWS resources are now solely managed by cdkd' <<<"${PLAIN_IMPORT}"; then
  echo "[verify] FAIL: the retirement did not claim every resource for cdkd"
  exit 1
fi
assert_gone "CloudFormation stack ${STACK} still exists after the migration" aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/state.json" --region "${REGION}" >/dev/null
STATE_VERDICT="$(python3 -c '
import json, sys
resources = json.load(open(sys.argv[1]))["resources"]
by_id = {v.get("physicalId"): (k, v) for k, v in resources.items()}
expected = {
    sys.argv[2]: ("AWS::SNS::Topic", None),
    sys.argv[3]: ("AWS::SNS::Subscription", None),
    sys.argv[4]: ("AWS::SQS::Queue", "Retain"),
}
problems = []
if len(resources) != 7:
    problems.append("state holds %d resources, expected 7 (six plus the nested stack row)" % len(resources))
policies = [k for k, v in resources.items() if v.get("resourceType") == "AWS::SQS::QueuePolicy"]
if len(policies) != 1:
    problems.append("expected one queue policy record, got %d" % len(policies))
elif policies[0] not in by_id.get(sys.argv[3], (None, {}))[1].get("dependencies", []):
    problems.append("the subscription record does not depend on the queue policy %s" % policies[0])
elif resources[policies[0]].get("deletionPolicy") is not None:
    problems.append("the queue policy records DeletionPolicy %r" % resources[policies[0]].get("deletionPolicy"))
for physical_id, (resource_type, policy) in expected.items():
    if physical_id not in by_id:
        problems.append("no record for %s" % physical_id)
        continue
    logical_id, record = by_id[physical_id]
    if record.get("resourceType") != resource_type:
        problems.append("%s recorded as %r" % (logical_id, record.get("resourceType")))
    if record.get("deletionPolicy") != policy:
        problems.append("%s records DeletionPolicy %r, deployed %r" % (logical_id, record.get("deletionPolicy"), policy))
sub = by_id.get(sys.argv[3], (None, {}))[1]
props = sub.get("properties", {})
if props.get("TopicArn") != sys.argv[5] or not str(props.get("Endpoint", "")).endswith(":" + sys.argv[6]):
    problems.append("subscription properties not resolved against the kept siblings: %r" % (props,))
print("; ".join(problems) if problems else "ok")
' "${WORK}/state.json" "${REMOVED_TOPIC_ARN}" "${SUBSCRIPTION_ARN}" "${RETAINED_QUEUE_URL}" "${KEPT_TOPIC_ARN}" "${KEPT_QUEUE_NAME}")"
if [ "${STATE_VERDICT}" != "ok" ]; then
  echo "[verify] FAIL: ${STATE_VERDICT} (issue #7402)"
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" "${WORK}/child-state.json" --region "${REGION}" >/dev/null
CHILD_VERDICT="$(python3 -c '
import json, sys
resources = json.load(open(sys.argv[1]))["resources"]
by_id = {v.get("physicalId"): v for v in resources.values()}
removed = by_id.get(sys.argv[2])
if len(resources) != 2:
    print("nested state holds %d resources, expected 2" % len(resources))
elif removed is None:
    print("no nested record for the removed topic %s" % sys.argv[2])
elif removed.get("deletionPolicy") is not None:
    # cdkd injected Retain on every child row before this read would have been possible
    print("the removed nested topic records DeletionPolicy %r, deployed none" % removed.get("deletionPolicy"))
else:
    print("ok")
' "${WORK}/child-state.json" "${INNER_REMOVED_TOPIC_ARN}")"
if [ "${CHILD_VERDICT}" != "ok" ]; then
  echo "[verify] FAIL: ${CHILD_VERDICT} (issue #7402)"
  exit 1
fi
echo "[verify] step 4 ok: state records the four removed resources and the nested one with their deployed policies"

echo "[verify] step 5: cdkd diff shows the four removals"
set +e
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --recursive --json) > "${WORK}/diff1.json" 2>"${WORK}/diff1.err"
DIFF_RC=$?
set -e
DIFF1="$(python3 -c '
import json, sys
try:
    payload = json.load(open(sys.argv[1]))
except Exception as exc:  # noqa: BLE001 - any parse failure is undetermined
    print("undetermined: %s" % exc)
    sys.exit(0)
if not isinstance(payload, list) or not payload:
    print("undetermined: empty diff payload")
    sys.exit(0)
def nodes(items):
    for node in items:
        yield node
        yield from nodes(node.get("children", []))
all_nodes = list(nodes(payload))
# The nested stack row may show as an UPDATE (its child changes); every other
# change must be one of the removals.
changes = sorted(
    "%s:%s" % (c.get("resourceType", ""), c.get("changeType", ""))
    for node in all_nodes for c in node.get("changes", [])
    if not (c.get("resourceType") == "AWS::CloudFormation::Stack" and c.get("changeType") == "UPDATE")
)
impacts = sorted(
    "%s:%s" % (d.get("resourceType", ""), d.get("impact", ""))
    for node in all_nodes for d in node.get("destructiveChanges", [])
)
print(" ".join(changes) + " | " + " ".join(impacts))
' "${WORK}/diff1.json")"
EXPECTED_DIFF1="AWS::SNS::Subscription:DELETE AWS::SNS::Topic:DELETE AWS::SNS::Topic:DELETE AWS::SQS::Queue:DELETE AWS::SQS::QueuePolicy:DELETE | AWS::SNS::Subscription:WILL_DESTROY AWS::SNS::Topic:WILL_DESTROY AWS::SNS::Topic:WILL_DESTROY AWS::SQS::Queue:WILL_ORPHAN AWS::SQS::QueuePolicy:WILL_DESTROY"
if [ "${DIFF1}" != "${EXPECTED_DIFF1}" ]; then
  tail -20 "${WORK}/diff1.err" >&2 || true
  echo "[verify] FAIL: after the migration cdkd diff reported '${DIFF1}' (exit ${DIFF_RC}); expected '${EXPECTED_DIFF1}' (issue #7402)"
  exit 1
fi
echo "[verify] step 5 ok: ${DIFF1}"

echo "[verify] step 6: cdkd deploy deletes the plain ones and keeps the retained queue"
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}") 2>&1 | tee "${WORK}/deploy.log"
assert_gone "removed topic ${REMOVED_TOPIC_ARN} still exists after cdkd deploy (issue #7402)" \
  aws sns get-topic-attributes --topic-arn "${REMOVED_TOPIC_ARN}" --region "${REGION}"
assert_gone "removed subscription ${SUBSCRIPTION_ARN} still exists after cdkd deploy (issue #7402)" \
  aws sns get-subscription-attributes --subscription-arn "${SUBSCRIPTION_ARN}" --region "${REGION}"
# SQS documents up to 60 s for an attribute change to read back.
POLICY_AFTER=""
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13; do
  POLICY_AFTER="$(kept_queue_policy)"
  [ "${POLICY_AFTER}" = "None" ] && break
  sleep 5
done
if [ "${POLICY_AFTER}" != "None" ]; then
  echo "[verify] FAIL: the kept queue still holds the removed queue policy 65 s after cdkd deploy (issue #7402)"
  exit 1
fi
assert_gone "removed nested topic ${INNER_REMOVED_TOPIC_ARN} still exists after cdkd deploy (issue #7402)" \
  aws sns get-topic-attributes --topic-arn "${INNER_REMOVED_TOPIC_ARN}" --region "${REGION}"
if gone_probe aws sns get-topic-attributes --topic-arn "${INNER_KEPT_TOPIC_ARN}" --region "${REGION}"; then
  echo "[verify] FAIL: cdkd deploy deleted the kept nested topic"
  exit 1
fi
if gone_probe aws sqs get-queue-url --queue-name "${RETAINED_QUEUE_NAME}" --region "${REGION}"; then
  echo "[verify] FAIL: cdkd deploy deleted the RETAIN queue ${RETAINED_QUEUE_NAME}; its deployed DeletionPolicy keeps it"
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/state2.json" --region "${REGION}" >/dev/null
STATE2_TYPES="$(python3 -c '
import json, sys
resources = json.load(open(sys.argv[1]))["resources"]
print(" ".join(sorted(v.get("resourceType", "") for v in resources.values())))
' "${WORK}/state2.json")"
if [ "${STATE2_TYPES}" != "AWS::CloudFormation::Stack AWS::SNS::Topic AWS::SQS::Queue" ]; then
  echo "[verify] FAIL: after cdkd deploy state holds '${STATE2_TYPES}', expected only the kept topic, queue and nested stack"
  exit 1
fi
set +e
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --recursive --json) > "${WORK}/diff2.json" 2>"${WORK}/diff2.err"
set -e
DIFF2_COUNT="$(python3 -c '
import json, sys
try:
    payload = json.load(open(sys.argv[1]))
    def nodes(items):
        for node in items:
            yield node
            yield from nodes(node.get("children", []))
    print(sum(len(node.get("changes", [])) for node in nodes(payload)) if payload else "empty")
except Exception as exc:  # noqa: BLE001
    print("undetermined: %s" % exc)
' "${WORK}/diff2.json")"
if [ "${DIFF2_COUNT}" != "0" ]; then
  tail -20 "${WORK}/diff2.err" >&2 || true
  echo "[verify] FAIL: after the deploy cdkd diff reported ${DIFF2_COUNT} change(s), expected none"
  exit 1
fi
echo "[verify] step 6 ok: topic, subscription, queue policy and nested topic deleted, retained queue kept, diff clean"

echo "[verify] step 7: delete the retained queue by API, then cdkd destroy --force"
aws sqs delete-queue --queue-url "${RETAINED_QUEUE_URL}" --region "${REGION}"
(cd "${TEST_DIR}" && CDKD_TEST_UPDATE=true ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
assert_gone "kept topic ${KEPT_TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --topic-arn "${KEPT_TOPIC_ARN}" --region "${REGION}"
assert_gone "kept nested topic ${INNER_KEPT_TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --topic-arn "${INNER_KEPT_TOPIC_ARN}" --region "${REGION}"
assert_gone "nested cdkd state still present at s3://${STATE_BUCKET}/${CHILD_STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" --region "${REGION}"
assert_gone "kept queue ${KEPT_QUEUE_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${KEPT_QUEUE_NAME}" --region "${REGION}"
assert_gone "retained queue ${RETAINED_QUEUE_NAME} still exists after its API delete" aws sqs get-queue-url --queue-name "${RETAINED_QUEUE_NAME}" --region "${REGION}"
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
assert_gone "CloudFormation stack ${STACK} still exists" aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
echo "[verify] step 7 ok: every resource, the state file and the CloudFormation stack gone"

trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS — resources removed from the code after the last cdk deploy are adopted by the migration and deleted (or orphaned) by the next cdkd deploy"
