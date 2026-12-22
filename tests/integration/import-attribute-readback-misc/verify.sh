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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/import-attribute-readback-misc"
CLI="node ${REPO_ROOT}/dist/cli.js"

STACK="CdkdImportAttrReadbackMisc"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-import-attr-misc.XXXXXX")"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# The import writes cdkd state before retiring the CFn stack: destroy through whichever holds the
# resources.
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
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: cdkd state ${STATE_KEY} already exists — clean up first"
  exit 1
fi

echo "[verify] step 3: cdk deploy (the CloudFormation stack to migrate)"
(cd "${TEST_DIR}" && cdk deploy "${STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}")

physical_of() {
  aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
    --query "StackResources[?LogicalResourceId==\`$1\`].PhysicalResourceId" --output text
}
USER_NAME="$(physical_of User)"
GROUP_NAME="$(physical_of Group)"
PROFILE_NAME="$(physical_of Profile)"
EVAL_ARN="$(physical_of Evaluator)"
EVAL_FN="$(aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query "StackResources[?ResourceType=='AWS::Lambda::Function'].PhysicalResourceId | [0]" --output text)"
# An empty id would make the aws CLI hang on `--function-name ""` instead of failing.
for pair in "User=${USER_NAME}" "Group=${GROUP_NAME}" "Profile=${PROFILE_NAME}" "Evaluator=${EVAL_ARN}" "EvalFn=${EVAL_FN}"; do
  case "${pair#*=}" in
    ""|None) echo "[verify] FAIL: could not resolve the physical id of ${pair%%=*}"; exit 1 ;;
  esac
done
# Expected values must be what CloudFormation resolved; deriving them here would repeat cdkd's own
# logic.
python3 - "${WORK}/expected.json" <<'PY'
import json, subprocess, sys
names = ["SourceTypeParam", "SourceValueParam", "ProfileArnParam", "UserArnParam", "GroupArnParam",
         "EvalStatusParam", "EvalCreatedAtParam"]
def aws(*args):
    return subprocess.run(["aws", *args], check=True, capture_output=True, text=True).stdout.strip()
out = {}
for logical in names:
    physical = aws("cloudformation", "describe-stack-resource", "--stack-name", "CdkdImportAttrReadbackMisc",
                   "--logical-resource-id", logical, "--query", "StackResourceDetail.PhysicalResourceId",
                   "--output", "text")
    out[logical] = aws("ssm", "get-parameter", "--name", physical, "--query", "Parameter.Value", "--output", "text")
json.dump(out, open(sys.argv[1], "w"), indent=2)
PY
echo "[verify] step 3 ok: expected values captured"

echo "[verify] step 4: cdkd import --migrate-from-cloudformation"
(cd "${TEST_DIR}" && ${CLI} import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation \
  --yes) 2>&1 | tee "${WORK}/import.log"
# Do not exit on failure here: step 5 must still report every row.
IMPORT_FAILED=0
if grep -q 'Failed to resolve intrinsics' "${WORK}/import.log"; then
  echo "[verify] FAIL: import left an unresolved intrinsic (issue #3627)"
  IMPORT_FAILED=1
fi
if grep -q 'Unknown attribute' "${WORK}/import.log"; then
  echo "[verify] FAIL: import fell back to the physical id for an attribute (issue #3627)"
  IMPORT_FAILED=1
fi

echo "[verify] step 5: assert the imported parameter records carry AWS's values"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/state.json" --region "${REGION}" >/dev/null
python3 - "${WORK}/state.json" "${WORK}/expected.json" "${EVAL_ARN}" <<'PY'
import datetime, json, sys
res = json.load(open(sys.argv[1]))["resources"]
want = json.load(open(sys.argv[2]))
eval_arn = sys.argv[3]
empty = [k for k, v in want.items() if v in ("", "None", "null")]
if empty:
    print("[verify] FAIL: could not read the expected value for: " + ", ".join(empty))
    sys.exit(1)
got = {k: res.get(k, {}).get("properties", {}).get("Value") for k in want}
bad = []
for k, v in want.items():
    if k == "EvalStatusParam":
        if got[k] not in ("ACTIVE", "CREATING", "UPDATING"):
            bad.append(f"{k}: got {got[k]!r}, want an evaluator status (the ARN is {eval_arn!r})")
    elif k == "EvalCreatedAtParam":
        try:
            datetime.datetime.fromisoformat(str(got[k]).replace("Z", "+00:00"))
        except ValueError:
            bad.append(f"{k}: got {got[k]!r}, want an ISO timestamp (CloudFormation wrote {v!r})")
    elif got[k] != v:
        bad.append(f"{k}.properties.Value: got {got[k]!r}, want {v!r}")
if bad:
    print("[verify] FAIL:\n  " + "\n  ".join(bad))
    sys.exit(1)
print("[verify] step 5 ok: " + ", ".join(want))
PY
[ "${IMPORT_FAILED}" = 0 ] || exit 1

echo "[verify] step 6: cdkd deploy with an unchanged template"
(cd "${TEST_DIR}" && ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}") 2>&1 | tee "${WORK}/deploy.log"
if grep -q 'Unknown attribute' "${WORK}/deploy.log"; then
  echo "[verify] FAIL: deploy fell back to the physical id for an attribute (issue #3627)"
  exit 1
fi
if sed 's/\x1b\[[0-9;]*m//g' "${WORK}/deploy.log" | grep -qE '✓ .* updated'; then
  echo "[verify] FAIL: an unchanged deploy updated a resource the import should have recorded resolved"
  exit 1
fi
echo "[verify] step 6 ok"

echo "[verify] step 7: cdkd destroy --force"
(cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
assert_gone "user ${USER_NAME} still exists after destroy" aws iam get-user --user-name "${USER_NAME}"
assert_gone "group ${GROUP_NAME} still exists after destroy" aws iam get-group --group-name "${GROUP_NAME}"
assert_gone "instance profile ${PROFILE_NAME} still exists after destroy" aws iam get-instance-profile --instance-profile-name "${PROFILE_NAME}"
assert_gone "evaluator ${EVAL_ARN} still exists after destroy" aws bedrock-agentcore-control get-evaluator --evaluator-id "${EVAL_ARN##*/}" --region "${REGION}"
assert_gone "function ${EVAL_FN} still exists after destroy" aws lambda get-function --function-name "${EVAL_FN}" --region "${REGION}"
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
echo "[verify] step 7 ok: resources and state gone"

trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS"
