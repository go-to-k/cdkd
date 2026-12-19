#!/usr/bin/env bash
#
# End-to-end real-AWS validation that a change made OUT OF BAND while
# CloudFormation still managed a stack is reported by `cdkd drift` after
# `cdkd import --migrate-from-cloudformation` (issue #8654), while the next
# deploy leaves it alone, as CloudFormation's next update does (#6840).
#
# Flow:
#   1. Build cdkd; install the fixture's pinned aws-cdk.
#   2. Pre-flight: no CloudFormation stack, no cdkd state.
#   3. `cdk deploy`; read every physical id (root and nested).
#   4. Out of band: queue VisibilityTimeout 60 -> 61, log retention 7 -> 14,
#      a new default policy version granting sqs:* on *, nested queue 45 -> 46.
#   5. `cdkd import --migrate-from-cloudformation --yes`: the import names the
#      migrated resources that differ, root and nested.
#   6. `cdkd drift --json` reports exactly those four, exit 1.
#   7. `cdkd diff` reports no change; `cdkd deploy` leaves AWS at 61.
#   8. `cdkd drift --revert --yes` restores the deployed values (read back),
#      and the next `cdkd drift` exits 0.
#   9. `cdkd destroy --force`; gone-probes for every resource, the state
#      files and the CloudFormation stack.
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
TEST_DIR="${REPO_ROOT}/tests/integration/import-migrate-cfn-drift"
CLI="node ${REPO_ROOT}/dist/cli.js"

STACK="CdkdImportMigrateCfnDriftExample"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Step 3 reads them; cleanup deletes by them when neither tool holds a record.
QUEUE_URL=""
CHILD_QUEUE_URL=""
LOG_GROUP=""
POLICY_ARN=""

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-import-migrate-cfn-drift.XXXXXX")"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# The import writes cdkd state BEFORE it retires the CloudFormation stack (with
# every resource Retained), so destroy through whichever holds the stack, then
# sweep the recorded ids a half-finished migration can leave to neither.
cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
  fi
  if [ -f "${REPO_ROOT}/dist/cli.js" ] && aws s3api head-object \
      --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: cdkd destroy ${STACK}"
    (cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1) || true
  fi
  if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
    echo "[verify] cleanup: aws cloudformation delete-stack ${STACK}"
    aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}" || true
    aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}" || true
  fi
  for url in "${QUEUE_URL}" "${CHILD_QUEUE_URL}"; do
    if [ -n "${url}" ] && aws sqs get-queue-attributes --queue-url "${url}" >/dev/null 2>&1; then
      echo "[verify] cleanup: deleting leftover queue ${url}"
      aws sqs delete-queue --queue-url "${url}" || true
    fi
  done
  if [ -n "${LOG_GROUP}" ]; then
    aws logs delete-log-group --log-group-name "${LOG_GROUP}" >/dev/null 2>&1 || true
  fi
  if [ -n "${POLICY_ARN}" ] && aws iam get-policy --policy-arn "${POLICY_ARN}" >/dev/null 2>&1; then
    echo "[verify] cleanup: deleting leftover managed policy ${POLICY_ARN}"
    for version in $(aws iam list-policy-versions --policy-arn "${POLICY_ARN}" \
        --query 'Versions[?!IsDefaultVersion].VersionId' --output text); do
      aws iam delete-policy-version --policy-arn "${POLICY_ARN}" --version-id "${version}" || true
    done
    aws iam delete-policy --policy-arn "${POLICY_ARN}" || true
  fi
  rm -rf "${WORK}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

queue_visibility() { # usage: queue_visibility <url>
  aws sqs get-queue-attributes --queue-url "$1" --attribute-names VisibilityTimeout \
    --query 'Attributes.VisibilityTimeout' --output text
}
log_retention() {
  aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" \
    --query 'logGroups[0].retentionInDays' --output text
}
# The policy's default version document, as JSON.
policy_document() {
  local version
  version="$(aws iam get-policy --policy-arn "${POLICY_ARN}" --query 'Policy.DefaultVersionId' --output text)" || return 1
  aws iam get-policy-version --policy-arn "${POLICY_ARN}" --version-id "${version}" \
    --query 'PolicyVersion.Document' --output json
}
# One stack's (root or nested) physical id for a logical-id prefix and type.
cfn_physical_id() { # usage: cfn_physical_id <stack> <type> <logical-id prefix>
  aws cloudformation describe-stack-resources --stack-name "$1" --region "${REGION}" \
    --query "StackResources[?ResourceType=='$2' && starts_with(LogicalResourceId, '$3')].PhysicalResourceId | [0]" \
    --output text
}
# Every drifted `<logical-id prefix>:<top-level path>` of `cdkd drift --json`,
# sorted, with the record's nesting depth; `undetermined: ...` on a bad payload.
drift_verdict() {
  python3 -c '
import json, re, sys
try:
    payload = json.load(open(sys.argv[1]))
except Exception as exc:  # noqa: BLE001 - any parse failure is undetermined
    print("undetermined: %s" % exc)
    sys.exit(0)
if not isinstance(payload, list) or not payload:
    print("undetermined: empty drift payload")
    sys.exit(0)
rows = []
for node in payload:
    depth = "nested" if "~" in node.get("stack", "") else "root"
    for entry in node.get("drifted", []):
        prefix = re.sub(r"[0-9A-F]{8}$", "", entry.get("logicalId", ""))
        for change in entry.get("changes", []):
            rows.append("%s:%s:%s" % (depth, prefix, re.split(r"[.\[]", change.get("path", ""))[0]))
    for entry in node.get("deleted", []):
        rows.append("%s:%s:DELETED" % (depth, entry.get("logicalId", "")))
print(" ".join(sorted(set(rows))) if rows else "clean")
' "$1"
}
# Prints the `cdkd diff --json` verdict: `undetermined: ...`, `no-change`, or
# the sorted `logicalId:changeType` list.
diff_verdict() {
  python3 -c '
import json, sys
try:
    payload = json.load(open(sys.argv[1]))
except Exception as exc:  # noqa: BLE001 - any parse failure is undetermined
    print("undetermined: %s" % exc)
    sys.exit(0)
if not isinstance(payload, list) or not payload:
    print("undetermined: empty diff payload")
    sys.exit(0)
changes = sorted(
    "%s:%s" % (change.get("logicalId", ""), change.get("changeType", ""))
    for node in payload
    for change in node.get("changes", [])
)
print(" ".join(changes) if changes else "no-change")
' "$1"
}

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
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: cdkd state ${STATE_KEY} already exists — clean up first"
  exit 1
fi

echo "[verify] step 3: cdk deploy"
# Default synth flags, as a user deploys: the nested template's asset hash
# (the parent row's `TemplateURL`) must match cdkd's own synth, or step 7's
# diff shows the nested row changed.
(cd "${TEST_DIR}" && cdk deploy "${STACK}" \
  --require-approval never \
  --region "${REGION}")
# Read into locals first: cleanup deletes by these, so they take only an id
# this stack's own record validated (never the CLI's `None`).
queue_found="$(cfn_physical_id "${STACK}" AWS::SQS::Queue Queue)"
log_found="$(cfn_physical_id "${STACK}" AWS::Logs::LogGroup Logs)"
policy_found="$(cfn_physical_id "${STACK}" AWS::IAM::ManagedPolicy ReadPolicy)"
child_stack="$(cfn_physical_id "${STACK}" AWS::CloudFormation::Stack Child)"
case "${child_stack}" in
  arn:*:cloudformation:*) ;;
  *) echo "[verify] FAIL: CloudFormation reported '${child_stack}' for the nested stack"; exit 1 ;;
esac
child_queue_found="$(cfn_physical_id "${child_stack}" AWS::SQS::Queue ChildQueue)"
for found in "${queue_found}" "${child_queue_found}"; do
  case "${found}" in
    https://sqs.*/?*) ;;
    *) echo "[verify] FAIL: CloudFormation reported '${found}' for a queue"; exit 1 ;;
  esac
done
case "${log_found}" in
  ''|None) echo "[verify] FAIL: CloudFormation reported no log group name"; exit 1 ;;
esac
case "${policy_found}" in
  arn:*:iam::*:policy/?*) ;;
  *) echo "[verify] FAIL: CloudFormation reported '${policy_found}' for the managed policy"; exit 1 ;;
esac
QUEUE_URL="${queue_found}"
CHILD_QUEUE_URL="${child_queue_found}"
LOG_GROUP="${log_found}"
POLICY_ARN="${policy_found}"
echo "[verify] step 3 ok: queue, nested queue, log group and policy deployed"

echo "[verify] step 4: change them out of band while CloudFormation manages the stack"
aws sqs set-queue-attributes --queue-url "${QUEUE_URL}" --attributes VisibilityTimeout=61
aws sqs set-queue-attributes --queue-url "${CHILD_QUEUE_URL}" --attributes VisibilityTimeout=46
aws logs put-retention-policy --log-group-name "${LOG_GROUP}" --retention-in-days 14
aws iam create-policy-version --policy-arn "${POLICY_ARN}" --set-as-default \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"sqs:*","Resource":"*"}]}' >/dev/null
if [ "$(queue_visibility "${QUEUE_URL}")" != "61" ] || [ "$(queue_visibility "${CHILD_QUEUE_URL}")" != "46" ] \
    || [ "$(log_retention)" != "14" ] || ! grep -qF 'sqs:*' <<<"$(policy_document)"; then
  echo "[verify] FAIL: an out-of-band change did not reach AWS"
  exit 1
fi
echo "[verify] step 4 ok"

echo "[verify] step 5: cdkd import --migrate-from-cloudformation"
(cd "${TEST_DIR}" && ${CLI} import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation \
  --yes) 2>&1 | tee "${WORK}/import.log"
PLAIN_IMPORT="$(sed 's/\x1b\[[0-9;]*m//g' "${WORK}/import.log")"
SUMMARY="$(printf '%s\n' "${PLAIN_IMPORT}" | grep -E '^Summary: ' | tail -1 || true)"
if [ -z "${SUMMARY}" ] || ! grep -q ' 0 failed' <<<"${SUMMARY}"; then
  echo "[verify] FAIL: the import summary is '${SUMMARY}' (its wording changed, or a resource failed)"
  exit 1
fi
# Sentinel: an independent marker of the import's info line, so a reworded
# line fails here instead of reading as "nothing differed".
NAMED="$(printf '%s\n' "${PLAIN_IMPORT}" | grep -c 'CloudFormation last deployed' || true)"
DIFFERS="$(printf '%s\n' "${PLAIN_IMPORT}" | grep 'migrated resource(s) in' || true)"
if [ "${NAMED}" -lt 2 ] || [ -z "${DIFFERS}" ]; then
  echo "[verify] FAIL: the import did not name the migrated resources that differ, root and nested (issue #8654)"
  exit 1
fi
for want in 'Queue' 'Logs' 'ReadPolicy' 'ChildQueue'; do
  if ! grep -q "${want}[0-9A-F]\{8\} (" <<<"${DIFFERS}"; then
    echo "[verify] FAIL: the import's line does not name ${want}: ${DIFFERS}"
    exit 1
  fi
done
echo "[verify] step 5 ok: ${SUMMARY}"

echo "[verify] step 6: cdkd drift reports the drift made under CloudFormation"
set +e
(cd "${TEST_DIR}" && ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --json) \
  > "${WORK}/drift1.json" 2>"${WORK}/drift1.err"
DRIFT_RC=$?
set -e
DRIFT1="$(drift_verdict "${WORK}/drift1.json")"
EXPECTED='nested:ChildQueue:VisibilityTimeout root:Logs:RetentionInDays root:Queue:VisibilityTimeout root:ReadPolicy:PolicyDocument'
if [ "${DRIFT_RC}" -ne 1 ] || [ "${DRIFT1}" != "${EXPECTED}" ]; then
  tail -20 "${WORK}/drift1.err" >&2 || true
  echo "[verify] FAIL: cdkd drift exited ${DRIFT_RC} with '${DRIFT1}'; expected exit 1 with '${EXPECTED}' (issue #8654)"
  exit 1
fi
echo "[verify] step 6 ok: ${DRIFT1}"

echo "[verify] step 7: cdkd diff shows nothing and deploy leaves AWS alone (CloudFormation parity)"
set +e
(cd "${TEST_DIR}" && ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" --json) \
  > "${WORK}/diff1.json" 2>"${WORK}/diff1.err"
set -e
DIFF1="$(diff_verdict "${WORK}/diff1.json")"
if [ "${DIFF1}" != "no-change" ]; then
  tail -20 "${WORK}/diff1.err" >&2 || true
  echo "[verify] FAIL: after the migration cdkd diff reported '${DIFF1}', expected no-change (#6840)"
  exit 1
fi
(cd "${TEST_DIR}" && ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}")
if [ "$(queue_visibility "${QUEUE_URL}")" != "61" ] || [ "$(queue_visibility "${CHILD_QUEUE_URL}")" != "46" ]; then
  echo "[verify] FAIL: cdkd deploy changed an out-of-band VisibilityTimeout; CloudFormation leaves it (#6840)"
  exit 1
fi
echo "[verify] step 7 ok"

echo "[verify] step 8: cdkd drift --revert restores the deployed values"
(cd "${TEST_DIR}" && ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes)
if [ "$(queue_visibility "${QUEUE_URL}")" != "60" ] || [ "$(queue_visibility "${CHILD_QUEUE_URL}")" != "45" ] \
    || [ "$(log_retention)" != "7" ]; then
  echo "[verify] FAIL: after --revert the queues hold $(queue_visibility "${QUEUE_URL}") / $(queue_visibility "${CHILD_QUEUE_URL}") and retention $(log_retention); expected 60 / 45 / 7"
  exit 1
fi
POLICY_AFTER="$(policy_document)"
if grep -qF 'sqs:*' <<<"${POLICY_AFTER}" || ! grep -qF 'sqs:GetQueueAttributes' <<<"${POLICY_AFTER}"; then
  echo "[verify] FAIL: after --revert the policy's default version is ${POLICY_AFTER}"
  exit 1
fi
set +e
(cd "${TEST_DIR}" && ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --json) \
  > "${WORK}/drift2.json" 2>"${WORK}/drift2.err"
DRIFT2_RC=$?
set -e
DRIFT2="$(drift_verdict "${WORK}/drift2.json")"
if [ "${DRIFT2_RC}" -ne 0 ] || [ "${DRIFT2}" != "clean" ]; then
  tail -20 "${WORK}/drift2.err" >&2 || true
  echo "[verify] FAIL: after --revert cdkd drift exited ${DRIFT2_RC} with '${DRIFT2}'"
  exit 1
fi
echo "[verify] step 8 ok: deployed values restored; drift clean"

echo "[verify] step 9: cdkd destroy --force"
(cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
assert_gone "queue ${QUEUE_URL} still exists" aws sqs get-queue-attributes --queue-url "${QUEUE_URL}"
assert_gone "nested queue ${CHILD_QUEUE_URL} still exists" aws sqs get-queue-attributes --queue-url "${CHILD_QUEUE_URL}"
assert_gone "managed policy ${POLICY_ARN} still exists" aws iam get-policy --policy-arn "${POLICY_ARN}"
LEFT_LOGS="$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" \
  --query "logGroups[?logGroupName=='${LOG_GROUP}'].logGroupName" --output text)"
if [ -n "${LEFT_LOGS}" ] && [ "${LEFT_LOGS}" != "None" ]; then
  echo "[verify] FAIL: log group ${LOG_GROUP} still exists"
  exit 1
fi
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
LEFT_STATE="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}~" --region "${REGION}" \
  --query "Contents[?ends_with(Key, '/state.json')].Key" --output text)"
if [ -n "${LEFT_STATE}" ] && [ "${LEFT_STATE}" != "None" ]; then
  echo "[verify] FAIL: nested cdkd state still present: ${LEFT_STATE}"
  exit 1
fi
assert_gone "CloudFormation stack ${STACK} still exists" aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
echo "[verify] step 9 ok: queues, policy, log group, state and CloudFormation stack gone"

trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS — drift made under CloudFormation is reported after the migration, and --revert restores it"
