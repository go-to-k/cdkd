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

assert_exists() { # usage: assert_exists "<missing description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  [ "${1:-}" = "aws" ] || { echo "FAIL: assert_exists: probe must start with aws (got: ${1:-<empty>})" >&2; exit 1; }
  local out
  if out="$("$@" 2>&1)"; then
    return 0
  fi
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    echo "FAIL: ${desc}" >&2
    exit 1
  fi
  echo "FAIL: exists-probe undetermined ($*): ${out}" >&2
  exit 1
}

cd "$(dirname "$0")"

export AWS_PAGER=""

LOCAL_DIST="../../../dist/cli.js"
REGION="${AWS_REGION:-us-east-1}"
BUCKET="${STATE_BUCKET:?STATE_BUCKET is required}"
STACK="NestedStackExample"
CHILD_STACK="${STACK}~Child"
PARENT_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
COND_STACK="${STACK}~CondChild"
COND_KEY="cdkd/${COND_STACK}/${REGION}/state.json"
COND_SECRET="pw-secret-9474-x7"
NUM_STACK="${STACK}~NumChild"
NUM_KEY="cdkd/${NUM_STACK}/${REGION}/state.json"
PROBE_KEY="cdkd-1777-probe.txt"

CHILD_BUCKET=""

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-1777-XXXXXX")"

echo "=== Nested-stack child-result propagation integ (issue #1777) ==="
echo "Stack:        ${STACK}"
echo "Child stack:  ${CHILD_STACK}"
echo "Region:       ${REGION}"
echo "State bucket: ${BUCKET}"

strip_ansi() { sed -e $'s/\033\\[[0-9;]*m//g'; }

# Subshell body: `set +eu` must not leak, and calling this from the trap must never re-arm strict
# mode.
cleanup() {
  (
    set +eu
    echo "=== cleanup: emptying child bucket + destroying ${STACK} ==="
    if [ -n "${CHILD_BUCKET}" ]; then
      aws s3 rm "s3://${CHILD_BUCKET}" --recursive --region "${REGION}"
    fi
    node "${LOCAL_DIST}" destroy "${STACK}" \
      --region "${REGION}" --state-bucket "${BUCKET:-}" --force
    node "${LOCAL_DIST}" state destroy "${CHILD_STACK}" \
      --state-bucket "${BUCKET:-}" --region "${REGION}" --yes
    node "${LOCAL_DIST}" state destroy "${COND_STACK}" \
      --state-bucket "${BUCKET:-}" --region "${REGION}" --yes
    node "${LOCAL_DIST}" state destroy "${NUM_STACK}" \
      --state-bucket "${BUCKET:-}" --region "${REGION}" --yes
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${BUCKET:-}" --region "${REGION}" --yes
    rm -rf "${WORK_DIR:-}"
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "=== Phase A: deploying ${STACK} ==="
node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}" --state-bucket "${BUCKET}"

assert_exists "the parent state.json was not written by the deploy" \
  aws s3api head-object --bucket "${BUCKET}" --key "${PARENT_KEY}" --region "${REGION}"
assert_exists "the child state.json was not written by the deploy" \
  aws s3api head-object --bucket "${BUCKET}" --key "${CHILD_KEY}" --region "${REGION}"
echo "PASS: parent + child state files exist after deploy"

child_state="$(aws s3 cp "s3://${BUCKET}/${CHILD_KEY}" - --region "${REGION}")"
CHILD_BUCKET="$(printf '%s' "${child_state}" | python3 -c '
import json, sys
s = json.load(sys.stdin)
for v in s["resources"].values():
    if v["resourceType"] == "AWS::S3::Bucket":
        print(v["physicalId"])
        break
')"
if [ -z "${CHILD_BUCKET}" ]; then
  echo "FAIL: child state has no AWS::S3::Bucket entry" >&2
  exit 1
fi
echo "PASS: child bucket resolved from child state: ${CHILD_BUCKET}"

echo "=== Phase A0: a Number parameter given 1.50 reaches the child as 1.50 (go-to-k/cdkd#9385) ==="
num_state="$(aws s3 cp "s3://${BUCKET}/${NUM_KEY}" - --region "${REGION}")"
GIVEN_NAME="$(printf '%s' "${num_state}" | python3 -c '
import json, sys
print(json.load(sys.stdin)["resources"].get("Given9385", {}).get("physicalId", ""))
')"
if [ -z "${GIVEN_NAME}" ]; then
  echo "FAIL: the deploy did not create ${NUM_STACK}'s Given9385, so its N was not 1.50" >&2
  exit 1
fi
echo "PASS: the deploy handed ${NUM_STACK} the text 1.50"
set +e
num_diff="$(node "${LOCAL_DIST}" diff "${STACK}" --recursive --json \
  --region "${REGION}" --state-bucket "${BUCKET}" 2>/dev/null)"
num_diff_rc=$?
set -e
if [ "${num_diff_rc}" -ne 0 ]; then
  printf '%s\n' "${num_diff}"
  echo "FAIL: cdkd diff --recursive --json exited ${num_diff_rc} on the unchanged tree" >&2
  exit 1
fi
# Find the child's node first: no node would make "no Given9385 change" vacuous.
num_verdict="$(NUM_STACK="${NUM_STACK}" python3 -c '
import json, os, sys
def walk(nodes):
    for n in nodes:
        yield n
        yield from walk(n.get("children", []))
nodes = [n for n in walk(json.load(sys.stdin)) if n.get("stack") == os.environ["NUM_STACK"]]
if not nodes:
    print("no-node")
elif any(c.get("logicalId") == "Given9385" for c in nodes[0].get("changes", [])):
    print("changed")
else:
    print("unchanged")
' <<<"${num_diff}")"
if [ "${num_verdict}" = "no-node" ]; then
  printf '%s\n' "${num_diff}"
  echo "FAIL: cdkd diff --recursive --json has no node for ${NUM_STACK}" >&2
  exit 1
fi
if [ "${num_verdict}" != "unchanged" ]; then
  printf '%s\n' "${num_diff}"
  echo "FAIL: the diff shows a change to ${NUM_STACK}'s Given9385: it handed the child 1.5, not 1.50" >&2
  exit 1
fi
echo "PASS: cdkd diff --recursive hands ${NUM_STACK} 1.50 too: Given9385 unchanged"

echo "=== Phase A1: a whole-block Fn::If Parameters (go-to-k/cdkd#9474) ==="
cond_state="$(aws s3 cp "s3://${BUCKET}/${COND_KEY}" - --region "${REGION}")"
FROM_P_NAME="$(printf '%s' "${cond_state}" | python3 -c '
import json, sys
s = json.load(sys.stdin)
for k, v in s["resources"].items():
    if k.startswith("FromP") and v["resourceType"] == "AWS::SSM::Parameter":
        print(v["physicalId"])
        break
')"
FROM_Q_NAME="$(printf '%s' "${cond_state}" | python3 -c '
import json, sys
s = json.load(sys.stdin)
for k, v in s["resources"].items():
    if k.startswith("FromQ") and v["resourceType"] == "AWS::SSM::Parameter":
        print(v["physicalId"])
        break
')"
if [ -z "${FROM_P_NAME}" ] || [ -z "${FROM_Q_NAME}" ]; then
  echo "FAIL: ${COND_STACK} state lacks its FromP or FromQ SSM parameter" >&2
  exit 1
fi
from_p="$(aws ssm get-parameter --name "${FROM_P_NAME}" --region "${REGION}" --query Parameter.Value --output text)"
if [ "${from_p}" != "a-9474" ]; then
  echo "FAIL: the deploy passed P='${from_p}' to ${COND_STACK}, expected the taken branch's a-9474" >&2
  exit 1
fi
echo "PASS: the deploy passed the taken branch's P to ${COND_STACK}"

set +e
cond_diff="$(node "${LOCAL_DIST}" diff "${STACK}" --recursive --fail \
  --region "${REGION}" --state-bucket "${BUCKET}" 2>&1 | strip_ansi)"
cond_diff_rc=$?
set -e
printf '%s\n' "${cond_diff}"
if [ "${cond_diff_rc}" -ne 0 ]; then
  echo "FAIL: cdkd diff --recursive --fail exited ${cond_diff_rc} on the unchanged tree" >&2
  echo "      (pre-#9474 the child read one parameter named Fn::If and diffed P as its Default)" >&2
  exit 1
fi
if grep -qF "dflt-9474" <<<"${cond_diff}"; then
  echo "FAIL: the diff shows ${COND_STACK}'s P as its Default, not the taken branch's value" >&2
  exit 1
fi
if grep -qF "${COND_SECRET}" <<<"${cond_diff}"; then
  echo "FAIL: the diff printed the NoEcho value passed in the taken branch" >&2
  exit 1
fi
echo "PASS: cdkd diff --recursive reads the taken branch: no change, NoEcho value not printed"

set +e
novalue_diff="$(node "${LOCAL_DIST}" diff "${STACK}" --recursive -c stage9474=dev \
  --region "${REGION}" --state-bucket "${BUCKET}" 2>&1 | strip_ansi)"
novalue_diff_rc=$?
set -e
printf '%s\n' "${novalue_diff}"
if [ "${novalue_diff_rc}" -ne 0 ]; then
  echo "FAIL: cdkd diff --recursive -c stage9474=dev exited ${novalue_diff_rc}, expected 0" >&2
  exit 1
fi
if ! grep -qF "dflt-9474" <<<"${novalue_diff}" || ! grep -qF "q-default-9474" <<<"${novalue_diff}"; then
  echo "FAIL: the AWS::NoValue branch did not diff ${COND_STACK} against its Defaults" >&2
  exit 1
fi
if grep -qF "${COND_SECRET}" <<<"${novalue_diff}"; then
  echo "FAIL: the NoValue-branch diff printed the NoEcho value recorded for Q" >&2
  exit 1
fi
echo "PASS: the AWS::NoValue branch passes nothing, so ${COND_STACK} diffs against its Defaults"

echo "=== Phase A2: drift over the parent checks the child, counts only what it read ==="
set +e
drift_out="$(node "${LOCAL_DIST}" drift "${STACK}" \
  --region "${REGION}" --state-bucket "${BUCKET}" 2>&1 | strip_ansi)"
drift_rc=$?
set -e
printf '%s\n' "${drift_out}"

if [ "${drift_rc}" -ne 0 ]; then
  echo "FAIL: drift exited ${drift_rc}, expected 0 (nothing drifted, nothing refused)" >&2
  exit 1
fi

if ! grep -qF "${STACK} (${REGION}): no drift detected (1 resource checked, 0 unsupported)" <<<"${drift_out}"; then
  echo "FAIL: the parent's drift summary did not read '1 resource checked, 0 unsupported'" >&2
  echo "      the pre-#2141 arithmetic renders '2 resources checked', the pre-#4533 row '1 unsupported'" >&2
  exit 1
fi
echo "PASS: the parent's summary counts only its SSM parameter as checked"

if ! grep -qF "${CHILD_STACK} (${REGION}): no drift detected" <<<"${drift_out}"; then
  echo "FAIL: drift over the parent did not check the nested stack ${CHILD_STACK} (go-to-k/cdkd#4533)" >&2
  exit 1
fi
echo "PASS: drift over the parent checked ${CHILD_STACK} in its own block"

if grep -qF '? Child (AWS::CloudFormation::Stack)' <<<"${drift_out}"; then
  echo "FAIL: the nested-stack row still reads as drift unknown though its child was checked" >&2
  exit 1
fi
echo "PASS: the nested-stack row is skipped, not drift unknown"

if grep -qF '? ParentReferenceToChildBucket' <<<"${drift_out}"; then
  echo "FAIL: the parent SSM parameter reported as unsupported -- it has readCurrentState" >&2
  exit 1
fi
echo "PASS: the parameter is the checked one"

echo "=== Phase A3: drift over the parent reports a resource deleted inside the child ==="
CHILD_PARAM_ROW="$(printf '%s' "${child_state}" | python3 -c '
import json, sys
s = json.load(sys.stdin)
for k, v in s["resources"].items():
    if v["resourceType"] == "AWS::SSM::Parameter":
        print(k + " " + v.get("physicalId", ""))
        break
')"
CHILD_PARAM_ID="${CHILD_PARAM_ROW%% *}"
CHILD_PARAM_NAME="${CHILD_PARAM_ROW#* }"
if [ -z "${CHILD_PARAM_ID}" ] || [ -z "${CHILD_PARAM_NAME}" ] || [ "${CHILD_PARAM_ID}" = "${CHILD_PARAM_ROW}" ]; then
  echo "FAIL: child state has no AWS::SSM::Parameter entry" >&2
  exit 1
fi
aws ssm delete-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}"
assert_gone "the child's SSM parameter ${CHILD_PARAM_NAME} survived its out-of-band delete" \
  aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}"
echo "PASS: deleted the child's SSM parameter ${CHILD_PARAM_NAME} out of band"

set +e
drift_del_out="$(node "${LOCAL_DIST}" drift "${STACK}" \
  --region "${REGION}" --state-bucket "${BUCKET}" 2>&1 | strip_ansi)"
drift_del_rc=$?
set -e
printf '%s\n' "${drift_del_out}"

if [ "${drift_del_rc}" -ne 1 ]; then
  echo "FAIL: drift over the parent exited ${drift_del_rc}, expected 1 for a resource deleted in its nested stack" >&2
  exit 1
fi
if ! grep -qF "${CHILD_STACK} (${REGION}): drift detected on 1 resource" <<<"${drift_del_out}"; then
  echo "FAIL: the child's block did not report drift on 1 resource" >&2
  exit 1
fi
if ! grep -qF -- "- ${CHILD_PARAM_ID} (AWS::SSM::Parameter) — DELETED outside cdkd" <<<"${drift_del_out}"; then
  echo "FAIL: the deleted child parameter ${CHILD_PARAM_ID} was not reported DELETED" >&2
  exit 1
fi
if ! grep -qF "${STACK} (${REGION}): no drift detected (1 resource checked, 0 unsupported)" <<<"${drift_del_out}"; then
  echo "FAIL: the parent's block changed although nothing in it was touched" >&2
  exit 1
fi
echo "PASS: drift over the parent reports ${CHILD_PARAM_ID} deleted in ${CHILD_STACK} and exits 1"

echo "=== Phase B: seeding an object so the child's bucket delete fails ==="
printf 'cdkd issue 1777 probe object\n' > "${WORK_DIR}/probe.txt"
aws s3api put-object \
  --bucket "${CHILD_BUCKET}" --key "${PROBE_KEY}" \
  --body "${WORK_DIR}/probe.txt" --region "${REGION}" >/dev/null
echo "PASS: probe object PUT into ${CHILD_BUCKET}"

echo "=== Phase B: destroying ${STACK} (expected to FAIL) ==="
rc=0
node "${LOCAL_DIST}" destroy "${STACK}" \
  --region "${REGION}" --state-bucket "${BUCKET}" --force \
  > "${WORK_DIR}/destroy-fail.log" 2>&1 || rc=$?
strip_ansi < "${WORK_DIR}/destroy-fail.log" > "${WORK_DIR}/destroy-fail.txt"
cat "${WORK_DIR}/destroy-fail.txt"

if [ "${rc}" -ne 2 ]; then
  echo "FAIL: expected exit code 2 from the failing destroy, got ${rc}" >&2
  exit 1
fi
echo "PASS: failing destroy exited 2 (PartialFailureError)"

if grep -qE '✓ Child \(AWS::CloudFormation::Stack\) deleted' "${WORK_DIR}/destroy-fail.txt"; then
  echo "FAIL: parent reported the nested stack DELETED while the child failed" >&2
  exit 1
fi
echo "PASS: no '✓ Child (AWS::CloudFormation::Stack) deleted' line on the failing run"

if ! grep -q "Nested stack ${CHILD_STACK} failed to destroy" "${WORK_DIR}/destroy-fail.txt"; then
  echo "FAIL: the parent's failure did not name the child stack's destroy failure" >&2
  exit 1
fi
echo "PASS: the failure names the child stack"

if ! grep -qE "^Drop the record with: cdkd state orphan '${CHILD_STACK}' --stack-region " \
  "${WORK_DIR}/destroy-fail.txt"; then
  echo "FAIL: the failed-delete remedy did not name the child's state target" >&2
  echo "      (expected a trailing line: Drop the record with: cdkd state orphan" >&2
  echo "       '${CHILD_STACK}' --stack-region <region>)" >&2
  exit 1
fi
# Quotes must stay optional: cdkd quotes the child name (it has `~`) but emits the parent name
# bare.
if grep -qE "cdkd state orphan '?${STACK}'?( |$)" "${WORK_DIR}/destroy-fail.txt"; then
  echo "FAIL: the remedy still names the PARENT state target -- following it" >&2
  echo "      would drop the Child row this fix preserves" >&2
  exit 1
fi
echo "PASS: the failed-delete remedy names the child's state target, not the parent's"

assert_exists "the parent state.json was DELETED by the failing destroy" \
  aws s3api head-object --bucket "${BUCKET}" --key "${PARENT_KEY}" --region "${REGION}"
assert_exists "the child state.json was DELETED by the failing destroy" \
  aws s3api head-object --bucket "${BUCKET}" --key "${CHILD_KEY}" --region "${REGION}"
echo "PASS: parent AND child state files both survived the failed destroy"

parent_state="$(aws s3 cp "s3://${BUCKET}/${PARENT_KEY}" - --region "${REGION}")"
has_child_row="$(printf '%s' "${parent_state}" | python3 -c '
import json, sys
s = json.load(sys.stdin)
row = s["resources"].get("Child")
print("yes" if row and row["resourceType"] == "AWS::CloudFormation::Stack" else "no")
')"
if [ "${has_child_row}" != "yes" ]; then
  echo "FAIL: the parent state no longer carries its Child (AWS::CloudFormation::Stack) row" >&2
  exit 1
fi
echo "PASS: the parent's pointer to the child stack is preserved"

child_state_after="$(aws s3 cp "s3://${BUCKET}/${CHILD_KEY}" - --region "${REGION}")"
child_bucket_row="$(printf '%s' "${child_state_after}" | python3 -c '
import json, sys
s = json.load(sys.stdin)
for v in s["resources"].values():
    if v["resourceType"] == "AWS::S3::Bucket":
        print(v["physicalId"])
        break
')"
if [ "${child_bucket_row}" != "${CHILD_BUCKET}" ]; then
  echo "FAIL: the child state no longer lists the un-deleted bucket (got '${child_bucket_row}', want '${CHILD_BUCKET}')" >&2
  exit 1
fi
echo "PASS: the child state still lists the un-deleted bucket ${CHILD_BUCKET}"

echo "=== Phase C: emptying the child bucket and re-destroying (clean path) ==="
aws s3api delete-object \
  --bucket "${CHILD_BUCKET}" --key "${PROBE_KEY}" --region "${REGION}" >/dev/null

node "${LOCAL_DIST}" destroy "${STACK}" \
  --region "${REGION}" --state-bucket "${BUCKET}" --force \
  > "${WORK_DIR}/destroy-ok.log" 2>&1
strip_ansi < "${WORK_DIR}/destroy-ok.log" > "${WORK_DIR}/destroy-ok.txt"
cat "${WORK_DIR}/destroy-ok.txt"

if ! grep -qE '✓ Child \(AWS::CloudFormation::Stack\) deleted' "${WORK_DIR}/destroy-ok.txt"; then
  echo "FAIL: a clean child destroy no longer reports the nested stack deleted" >&2
  exit 1
fi
echo "PASS: a clean child destroy still reports '✓ Child (AWS::CloudFormation::Stack) deleted'"

assert_gone "parent state.json survived a CLEAN destroy" \
  aws s3api head-object --bucket "${BUCKET}" --key "${PARENT_KEY}" --region "${REGION}"
assert_gone "child state.json survived a CLEAN destroy" \
  aws s3api head-object --bucket "${BUCKET}" --key "${CHILD_KEY}" --region "${REGION}"
assert_gone "${COND_STACK} state.json survived a CLEAN destroy" \
  aws s3api head-object --bucket "${BUCKET}" --key "${COND_KEY}" --region "${REGION}"
assert_gone "${COND_STACK}'s SSM parameter ${FROM_P_NAME} survived the destroy" \
  aws ssm get-parameter --name "${FROM_P_NAME}" --region "${REGION}"
assert_gone "${COND_STACK}'s SSM parameter ${FROM_Q_NAME} survived the destroy" \
  aws ssm get-parameter --name "${FROM_Q_NAME}" --region "${REGION}"
assert_gone "${NUM_STACK} state.json survived a CLEAN destroy" \
  aws s3api head-object --bucket "${BUCKET}" --key "${NUM_KEY}" --region "${REGION}"
assert_gone "${NUM_STACK}'s SSM parameter ${GIVEN_NAME} survived the destroy" \
  aws ssm get-parameter --name "${GIVEN_NAME}" --region "${REGION}"
assert_gone "child bucket ${CHILD_BUCKET} still exists after destroy" \
  aws s3api head-bucket --bucket "${CHILD_BUCKET}" --region "${REGION}"
echo "PASS: both state files and the child bucket are gone after the clean destroy"

CHILD_BUCKET=""
trap - EXIT INT TERM
rm -rf "${WORK_DIR}"
echo "=== nested-stack (issue #1777) integ PASSED ==="
