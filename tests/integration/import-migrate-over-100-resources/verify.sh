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
TEST_DIR="${REPO_ROOT}/tests/integration/import-migrate-over-100-resources"
CLI="node ${REPO_ROOT}/dist/cli.js"
STACK="CdkdImportMigrateOver100ResourcesExample"
RESOURCES=130
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-import-migrate-over-100.XXXXXX")"

live_parameters() {
  aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=tag:cdkd-integ,Values=import-migrate-over-100" \
    --query 'Parameters[].Name' --output text | tr '\t' '\n' | sed -e '/^None$/d' -e '/^$/d' | LC_ALL=C sort
}

cleanup() {
  rc=$?
  set +eu
  [ "${rc}" -eq 0 ] || echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    (cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1) || true
  fi
  if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
    aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}" || true
    aws cloudformation wait stack-delete-complete --stack-name "${STACK}" --region "${REGION}" || true
  fi
  # A migration that leaves parameters out leaves them under no stack.
  live_parameters | xargs -n 10 aws ssm delete-parameters --region "${REGION}" --names >/dev/null 2>&1 || true
  rm -rf "${WORK}"
  exit "${rc}"
}

echo "[verify] step 1: install + build cdkd, install fixture deps"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
(cd "${TEST_DIR}" && { [ -x node_modules/.bin/cdk ] || npm install; })
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"

echo "[verify] step 2: pre-flight orphan scan"
assert_gone "${STACK} already exists in CloudFormation: clean up first" \
  aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
assert_gone "cdkd state ${STATE_KEY} already exists: clean up first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
ORPHANS="$(live_parameters)"
[ -z "${ORPHANS}" ] || { echo "[verify] FAIL: parameters of an earlier run are left, delete them first: ${ORPHANS}"; exit 1; }
# Armed here: what an earlier step found is not this run's to delete.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 3: cdk deploy ${RESOURCES} parameters"
(cd "${TEST_DIR}" && cdk deploy "${STACK}" --require-approval never --no-version-reporting --region "${REGION}")
aws cloudformation list-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query "StackResourceSummaries[?ResourceType=='AWS::SSM::Parameter'].[LogicalResourceId,PhysicalResourceId]" \
  --output text | LC_ALL=C sort > "${WORK}/cfn.tsv"
[ "$(wc -l < "${WORK}/cfn.tsv" | tr -d ' ')" = "${RESOURCES}" ] ||
  { echo "[verify] FAIL: CloudFormation does not list ${RESOURCES} parameters"; exit 1; }
DESCRIBED="$(aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" --query 'length(StackResources)' --output text)"
[ "${DESCRIBED}" -lt "${RESOURCES}" ] ||
  { echo "[verify] FAIL: premise broken: DescribeStackResources lists ${DESCRIBED} resources, so this fixture proves nothing"; exit 1; }

echo "[verify] step 4: cdkd import --migrate-from-cloudformation adopts all of them"
(cd "${TEST_DIR}" && ${CLI} import "${STACK}" --state-bucket "${STATE_BUCKET}" --migrate-from-cloudformation --yes) 2>&1 | tee "${WORK}/import.log"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/state.json" --region "${REGION}" --only-show-errors
jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::SSM::Parameter") | [.key, .value.physicalId] | @tsv' \
  "${WORK}/state.json" | LC_ALL=C sort > "${WORK}/state.tsv"
if ! diff "${WORK}/cfn.tsv" "${WORK}/state.tsv" > "${WORK}/missing.txt"; then
  echo "[verify] FAIL: state holds $(wc -l < "${WORK}/state.tsv" | tr -d ' ') of ${RESOURCES} parameters (issue #10025)"
  head -5 "${WORK}/missing.txt"
  exit 1
fi
# Each of parameters 65 to 129 holds the name of the one 65 before it.
if ! jq -e '.resources as $r | [range(65; 130) | $r["Parameter\(.)"].properties.Value == $r["Parameter\(. - 65)"].physicalId] | all' "${WORK}/state.json" >/dev/null; then
  echo "[verify] FAIL: the import left an unresolved reference"
  exit 1
fi
assert_gone "CloudFormation stack ${STACK} still exists" aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
echo "[verify] step 4 ok: state holds all ${RESOURCES} parameters under CloudFormation's names"

echo "[verify] step 5: diff and drift are clean"
(cd "${TEST_DIR}" && ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" --fail)
(cd "${TEST_DIR}" && ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}")

echo "[verify] step 6: cdkd destroy removes every parameter"
(cd "${TEST_DIR}" && ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
LEFT="$(live_parameters)"
[ -z "${LEFT}" ] || { echo "[verify] FAIL: parameters left after destroy: ${LEFT}"; exit 1; }
assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"

trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS — a stack of ${RESOURCES} resources migrated whole: all adopted, diff and drift clean, destroyed (#10025)"
