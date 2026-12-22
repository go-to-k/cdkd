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
TEST_DIR="${REPO_ROOT}/tests/integration/import-attribute-readback-final"
CLI="node ${REPO_ROOT}/dist/cli.js"

STACK="CdkdImportAttrReadbackFinal"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-import-attr-final.XXXXXX")"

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
(cd "${TEST_DIR}" && env -u CDKD_IARF_ACL_BLOCK cdk deploy "${STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}")

physical_of() {
  aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
    --query "StackResources[?LogicalResourceId==\`$1\`].PhysicalResourceId" --output text
}
MACHINE_ARN="$(physical_of Machine)"
ACL_ID_COMPOUND="$(physical_of Acl)"
POOL_ID="$(physical_of Pool)"
DB_ID="$(physical_of Db)"
VECTORS_ID="$(physical_of Vectors)"
# The aws CLI can hang on an empty-string argument instead of rejecting it.
for pair in "Machine=${MACHINE_ARN}" "Acl=${ACL_ID_COMPOUND}" "Pool=${POOL_ID}" "Db=${DB_ID}" "Vectors=${VECTORS_ID}"; do
  case "${pair#*=}" in
    ""|None) echo "[verify] FAIL: could not resolve the physical id of ${pair%%=*}"; exit 1 ;;
  esac
done
# Expected values must be what CloudFormation resolved; deriving them here would repeat cdkd's own
# logic.
python3 - "${WORK}/expected.json" <<'PY'
import json, subprocess, sys
names = ["MachineNameParam", "MachineRevisionParam", "AclIdParam", "AclLabelNamespaceParam",
         "PoolProviderNameParam", "PoolProviderUrlParam", "DbEndpointParam", "DbPortParam",
         "DbReadEndpointParam", "VectorsArnParam"]
def aws(*args):
    return subprocess.run(["aws", *args], check=True, capture_output=True, text=True).stdout.strip()
out = {}
for logical in names:
    physical = aws("cloudformation", "describe-stack-resource", "--stack-name", "CdkdImportAttrReadbackFinal",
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
if ! sed 's/\x1b\[[0-9;]*m//g' "${WORK}/import.log" | grep -E '^Summary: ' | tail -1 | grep -q ' 0 not found.* 0 failed'; then
  echo "[verify] FAIL: the import did not adopt every resource (issue #3627)"
  IMPORT_FAILED=1
fi
if grep -q 'Unknown attribute' "${WORK}/import.log"; then
  echo "[verify] FAIL: import fell back to the physical id for an attribute (issue #3627)"
  IMPORT_FAILED=1
fi

echo "[verify] step 5: assert the imported parameter records carry AWS's values"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/state.json" --region "${REGION}" >/dev/null
python3 - "${WORK}/state.json" "${WORK}/expected.json" <<'PY'
import json, sys
res = json.load(open(sys.argv[1]))["resources"]
want = json.load(open(sys.argv[2]))
empty = [k for k, v in want.items() if v in ("", "None", "null")]
if empty:
    print("[verify] FAIL: could not read the expected value for: " + ", ".join(empty))
    sys.exit(1)
got = {k: res.get(k, {}).get("properties", {}).get("Value") for k in want}
bad = [f"{k}.properties.Value: got {got[k]!r}, want {v!r}" for k, v in want.items() if got[k] != v]
if bad:
    print("[verify] FAIL:\n  " + "\n  ".join(bad))
    sys.exit(1)
print("[verify] step 5 ok: " + ", ".join(want))
PY
[ "${IMPORT_FAILED}" = 0 ] || exit 1

echo "[verify] step 6: cdkd deploy with an unchanged template"
(cd "${TEST_DIR}" && env -u CDKD_IARF_ACL_BLOCK ${CLI} deploy "${STACK}" \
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

# Separate assignments, so a failed `aws` / `jq` trips `set -e` instead of comparing as empty.
ACL_NAME="${ACL_ID_COMPOUND%%|*}"; ACL_REST="${ACL_ID_COMPOUND#*|}"; ACL_ID="${ACL_REST%%|*}"
acl_state_id() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -r '.resources.Acl.physicalId // ""'
}
acl_block_action() { # prints `{}` when DefaultAction is Block, `null` otherwise
  # Query the parent, not `.Block`: the CLI's JSON output prints nothing for an empty object.
  aws wafv2 get-web-acl --name "${ACL_NAME}" --id "${ACL_ID}" --scope REGIONAL --region "${REGION}" \
    --query 'WebACL.DefaultAction' --output json | jq -c '.Block'
}
PRE_ACL_STATE_ID="$(acl_state_id)"
case "${PRE_ACL_STATE_ID}" in ""|None|null) echo "[verify] FAIL: Acl has no physicalId in state before step 6b"; exit 1 ;; esac
PRE_ACL_BLOCK="$(acl_block_action)"
if [ "${PRE_ACL_BLOCK}" != "null" ]; then
  echo "[verify] FAIL: web ACL ${ACL_ID} DefaultAction is already Block before step 6b (got '${PRE_ACL_BLOCK}')"
  exit 1
fi
echo "[verify] step 6b: cdkd deploy with the web ACL DefaultAction changed to Block (issue #2613)"
(cd "${TEST_DIR}" && CDKD_IARF_ACL_BLOCK=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}")
POST_ACL_STATE_ID="$(acl_state_id)"
if [ "${POST_ACL_STATE_ID}" != "${PRE_ACL_STATE_ID}" ]; then
  echo "[verify] FAIL: the web ACL was replaced in step 6b (${PRE_ACL_STATE_ID} -> ${POST_ACL_STATE_ID}); a DefaultAction change must update it in place (issue #2613)"
  exit 1
fi
POST_ACL_BLOCK="$(acl_block_action)"
if [ "${POST_ACL_BLOCK}" != "{}" ]; then
  echo "[verify] FAIL: web ACL ${ACL_ID} DefaultAction.Block is '${POST_ACL_BLOCK}' after step 6b, expected '{}' (issue #2613: the WAFv2 update() did not apply)"
  exit 1
fi
echo "[verify] step 6b ok: web ACL DefaultAction updated in place"

echo "[verify] step 7: cdkd destroy --force"
(cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
machine_gone=0
for _ in $(seq 1 30); do
  if gone_probe aws stepfunctions describe-state-machine --state-machine-arn "${MACHINE_ARN}" --region "${REGION}"; then
    machine_gone=1
    break
  fi
  sleep 5
done
[ "${machine_gone}" = 1 ] || { echo "FAIL: state machine ${MACHINE_ARN} still exists 150 seconds after destroy" >&2; exit 1; }
assert_gone "web ACL ${ACL_ID} still exists after destroy" aws wafv2 get-web-acl --name "${ACL_NAME}" --id "${ACL_ID}" --scope REGIONAL --region "${REGION}"
assert_gone "user pool ${POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${POOL_ID}" --region "${REGION}"
case "${VECTORS_ID}" in
  arn:*) assert_gone "vector bucket ${VECTORS_ID} still exists after destroy" aws s3vectors get-vector-bucket --vector-bucket-arn "${VECTORS_ID}" --region "${REGION}" ;;
  *) assert_gone "vector bucket ${VECTORS_ID} still exists after destroy" aws s3vectors get-vector-bucket --vector-bucket-name "${VECTORS_ID}" --region "${REGION}" ;;
esac
db_gone=0
for _ in $(seq 1 60); do
  if gone_probe aws rds describe-db-clusters --db-cluster-identifier "${DB_ID}" --region "${REGION}"; then
    db_gone=1
    break
  fi
  sleep 10
done
[ "${db_gone}" = 1 ] || { echo "FAIL: DB cluster ${DB_ID} still exists 10 minutes after destroy" >&2; exit 1; }
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
echo "[verify] step 7 ok: resources and state gone"

trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS"
