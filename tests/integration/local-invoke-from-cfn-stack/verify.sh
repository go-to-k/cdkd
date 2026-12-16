#!/usr/bin/env bash
#
# End-to-end real-AWS validation for `cdkd local invoke --from-cfn-stack`
# (issue #606).
#
# Why this exists: the existing `local-invoke-from-state` integ exercises
# the cdkd-deployed path (cdkd deploy + cdkd state read). Issue #606 adds
# a parallel path for CDK apps deployed via the upstream CDK CLI (cdk
# deploy → CloudFormation). The only way to exercise that round-trip is
# to deploy the fixture via `cdk deploy` (NOT `cdkd deploy`) and then
# invoke locally with `--from-cfn-stack`, which reads physical IDs via
# `cloudformation:DescribeStackResources` instead of cdkd's S3 state.
#
# Steps:
#   1. install + build cdkd (root) + Docker check + docker pull
#   2. pre-flight orphan scan
#   3. cdk deploy CdkdLocalInvokeFromCfnStackFixture (upstream CDK CLI)
#   4. read the deployed table name / ARN and the runtime id from AWS
#   5. baseline: cdkd local invoke (no --from-cfn-stack) — assert TABLE_NAME
#      and TABLE_ARN come through as "unset" (intrinsic-valued, dropped).
#   6. issue #606: cdkd local invoke --from-cfn-stack — assert TABLE_NAME is
#      the deployed table name, STATIC_VALUE passes through, and (#8377)
#      TABLE_ARN, an Fn::GetAtt, is read back from the deployed function.
#   6b. issue #8431: under --verbose, TABLE_ARN is read from the deployed
#      table through Cloud Control, and not filled from the deployed function.
#   7. issue #3240: the same invoke under a NO-permission --role-arn, with the
#      caller's credentials as a static env triple — assert TABLE_NAME and
#      TABLE_ARN still resolve (the stack and the function are read as the
#      caller, not the role).
#   8. issue #8377: cdkd local start-api --from-cfn-stack — assert GET /echo
#      returns the same TABLE_ARN, and the server leaves no container behind.
#   9. issue #8382: bare --assume-role under --from-cfn-stack resolves the
#      deployed role — local invoke from GetFunctionConfiguration, local
#      invoke-agentcore from GetAgentRuntime.
#   9c. issue #8431: local invoke-agentcore --from-cfn-stack — the runtime's
#      TABLE_ARN, an Fn::GetAtt no deployed configuration holds, is read back
#      from the deployed table through Cloud Control.
#   9d. issue #8431: local run-task --from-cfn-stack — the container's
#      TABLE_ARN, the same Fn::GetAtt, is read back the same way.
#   9e. PR #8440: local run-task --from-cfn-stack on a task whose image is
#      Fn::GetAtt [EcrRepo, RepositoryUri] — the URI is built from the
#      attribute-less CFn record, not refused as needing state. Nothing is
#      pushed, so the run itself fails at the image; the arm reads the URI.
#  10. cdk destroy --force (NOT cdkd destroy — the fixture lives in CFn), then
#      assert every resource the run created is gone.
#
# Run via `/run-integ local-invoke-from-cfn-stack` (recommended) or directly:
#
#     bash tests/integration/local-invoke-from-cfn-stack/verify.sh
#
# Requires Docker AND AWS credentials with deploy permissions in the
# target account. The `cdk` (aws-cdk) CLI comes from this fixture's own
# devDependencies (node_modules/.bin is prepended to PATH below) so a
# stale global CLI can't hit a cloud-assembly schema-version mismatch
# against the freshly-installed aws-cdk-lib.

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
STACK="CdkdLocalInvokeFromCfnStackFixture"
IMAGE="public.ecr.aws/lambda/nodejs:20"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-invoke-from-cfn-stack"
CLI="node ${REPO_ROOT}/dist/cli.js"
# Vendored cdk CLI: install the fixture's deps when absent (node_modules is
# gitignored, and the repo-root pnpm install does NOT populate fixture dirs),
# otherwise the PATH prepend is inert and `cdk` falls through to a possibly
# stale global CLI.
[ -x "${TEST_DIR}/node_modules/.bin/cdk" ] || (cd "${TEST_DIR}" && npm install)
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"

echo "[verify] region=${REGION} stack=${STACK} (CloudFormation-deployed)"

echo "[verify] step 1a: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"

echo "[verify] step 1b: verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "[verify] step 1c: pulling ${IMAGE} (one-time, ~600MB if not cached)"
docker pull "${IMAGE}"
# Issue #8431: the EchoTask container's image, for `local run-task --no-pull`.
TASK_IMAGE="public.ecr.aws/docker/library/busybox:1.36"
docker pull "${TASK_IMAGE}"

# Gate the cleanup trap on a "we created the stack" sentinel. Without
# this guard, the EXIT trap would fire on the pre-flight orphan scan's
# `exit 1` (when a same-named stack pre-exists in the user's account)
# and run `cdk destroy` on a stack we did NOT create, silently deleting
# user resources. The sentinel is set only after `cdk deploy` succeeds.
WE_CREATED_STACK=0
SERVER_PID=""
SERVER_LOG=""
SERVER_LEFT=""
# Stop the start-api server and remove what it left. The pool names its
# containers cdkd-local-<logicalId>-<server pid>-<n>; a forced stop (SIGKILL
# after 60 s) skips its own cleanup, so the containers of THIS server (and no
# other session's: the pid scopes them) are removed here on every path, the
# failure and interrupt traps included. SERVER_LEFT names what had to be
# removed, which the step under test treats as a failure.
stop_server() {
  local pid="${SERVER_PID}"
  if [ -n "${SERVER_PID}" ] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
    for _ in $(seq 1 60); do
      kill -0 "${SERVER_PID}" 2>/dev/null || break
      sleep 1
    done
    kill -KILL "${SERVER_PID}" 2>/dev/null || true
  fi
  SERVER_LEFT=""
  if [ -n "${pid}" ]; then
    SERVER_LEFT=$(docker ps -a --format '{{.Names}}' | grep -E "^cdkd-local-.*-${pid}-[0-9]+$" || true)
    [ -z "${SERVER_LEFT}" ] || echo "${SERVER_LEFT}" | xargs docker rm -f >/dev/null 2>&1 || true
  fi
  SERVER_PID=""
  [ -z "${SERVER_LOG}" ] || rm -f "${SERVER_LOG}"
  SERVER_LOG=""
}
cleanup() {
  rc=$?
  stop_server
  if [ "${rc}" -ne 0 ] && [ "${WE_CREATED_STACK}" -eq 1 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cdk destroy to clean up"
    (cd "${TEST_DIR}" && cdk destroy "${STACK}" --force --region "${REGION}" \
      --no-version-reporting --no-asset-metadata --no-path-metadata) || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: pre-flight orphan scan"
if aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1; then
  echo "[verify] FAIL: ${STACK} already exists in CloudFormation — clean up first via:"
  echo "          aws cloudformation delete-stack --stack-name ${STACK} --region ${REGION}"
  exit 1
fi

echo "[verify] step 3: cdk deploy (upstream CDK CLI, NOT cdkd)"
# The fixture deliberately uses upstream `cdk deploy` so the resulting
# stack is owned by CloudFormation, not cdkd. The cdk CLI is the fixture's
# own vendored devDependency (node_modules/.bin was prepended to PATH
# above) so it always matches the freshly-installed aws-cdk-lib.
# Set the sentinel BEFORE `cdk deploy` rather than after — pre-flight
# has already verified the namespace is clean, so once we issue the
# deploy command we OWN the namespace (cdk destroy is a no-op on
# stacks that never reached AWS, so this is safe even on early-failure
# paths). Mirrors the matching fix in
# `tests/integration/local-invoke-from-cfn-stack-multi-stack/verify.sh`.
WE_CREATED_STACK=1
cdk deploy "${STACK}" \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}"
echo "[verify] step 3 ok: cdk deploy completed"

echo "[verify] step 4: read the deployed DynamoDB table name from CloudFormation"
DEPLOYED_TABLE=$(aws cloudformation describe-stack-resources \
  --stack-name "${STACK}" \
  --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::DynamoDB::Table`].PhysicalResourceId | [0]' \
  --output text)
echo "[verify]   deployed table: ${DEPLOYED_TABLE}"
if [ -z "${DEPLOYED_TABLE}" ] || [ "${DEPLOYED_TABLE}" = "None" ]; then
  echo "[verify] FAIL: could not read deployed table name from CloudFormation"
  exit 1
fi
DEPLOYED_TABLE_ARN=$(aws dynamodb describe-table --table-name "${DEPLOYED_TABLE}" \
  --region "${REGION}" --query 'Table.TableArn' --output text)
echo "[verify]   deployed table ARN: ${DEPLOYED_TABLE_ARN}"
case "${DEPLOYED_TABLE_ARN}" in
  arn:aws*:dynamodb:*:table/*) ;;
  *) echo "[verify] FAIL: could not read the deployed table ARN (got '${DEPLOYED_TABLE_ARN}')"; exit 1 ;;
esac
stack_output() {
  aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}
HANDLER_ROLE_ARN=$(stack_output HandlerRoleArn)
AGENT_ROLE_ARN=$(stack_output AgentRoleArn)
TASK_ROLE_ARN=$(stack_output EchoTaskRoleArn)
TASK_DEF_ARN=$(aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::ECS::TaskDefinition` && starts_with(LogicalResourceId, `EchoTask`)].PhysicalResourceId | [0]' --output text)
ECR_TASK_DEF_ARN=$(aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::ECS::TaskDefinition` && starts_with(LogicalResourceId, `EcrTask`)].PhysicalResourceId | [0]' --output text)
ECR_REPO=$(aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::ECR::Repository`].PhysicalResourceId | [0]' --output text)
ECR_TASK_ROLE_ARN=$(stack_output EcrTaskRoleArn)
ECR_EXECUTION_ROLE_ARN=$(stack_output EcrTaskExecutionRoleArn)
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
DEPLOYED_FUNCTION=$(aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::Lambda::Function`].PhysicalResourceId | [0]' --output text)
RUNTIME_ID=$(aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::BedrockAgentCore::Runtime`].PhysicalResourceId | [0]' --output text)
REST_API_ID=$(aws cloudformation describe-stack-resources --stack-name "${STACK}" --region "${REGION}" \
  --query 'StackResources[?ResourceType==`AWS::ApiGateway::RestApi`].PhysicalResourceId | [0]' --output text)
for v in HANDLER_ROLE_ARN AGENT_ROLE_ARN TASK_ROLE_ARN TASK_DEF_ARN DEPLOYED_FUNCTION RUNTIME_ID REST_API_ID \
  ECR_TASK_DEF_ARN ECR_REPO ECR_TASK_ROLE_ARN ECR_EXECUTION_ROLE_ARN ACCOUNT; do
  case "${!v}" in ''|None) echo "[verify] FAIL: could not read ${v} from the deployed stack"; exit 1 ;; esac
done
echo "[verify]   handler role: ${HANDLER_ROLE_ARN}; agent role: ${AGENT_ROLE_ARN}; runtime: ${RUNTIME_ID}"

# Local invoke is flaky on cold dockers: the rie-client's TCP probe can
# succeed before RIE has fully wired up its HTTP listener, producing a
# `TypeError: fetch failed`. Retry up to 3 times so a hot-cache run (the
# common case) is fast and a cold-cache run is still reliable.
invoke_with_retry() {
  local args=("$@")
  local attempts=3
  local i=1
  local err
  err="$(mktemp)"
  while [ $i -le $attempts ]; do
    if out=$(${CLI} local invoke "${args[@]}" 2>"${err}" | tail -1) && \
       grep -q '"tableName":' <<<"${out}"; then
      rm -f "${err}"
      printf '%s' "${out}"
      return 0
    fi
    if [ $i -lt $attempts ]; then
      echo "[verify]   invoke attempt ${i} failed (last stdout line: ${out}); stderr tail:" >&2
      tail -5 "${err}" >&2
      echo "[verify]   retrying..." >&2
      sleep 2
    fi
    i=$((i+1))
  done
  echo "[verify]   all ${attempts} invoke attempts failed (last stdout line: ${out}); last attempt's stderr below:" >&2
  tail -20 "${err}" >&2
  rm -f "${err}"
  return 1
}

echo "[verify] step 5: cdkd local invoke (no --from-cfn-stack) — expect TABLE_NAME=unset"
RESULT_BASELINE=$(invoke_with_retry "${STACK}/EchoTableHandler" --no-pull)
echo "[verify]   response: ${RESULT_BASELINE}"
grep -q '"tableName":"unset"' <<<"${RESULT_BASELINE}" || {
  echo "[verify] FAIL: expected TABLE_NAME to be dropped (default warn-and-drop), got: ${RESULT_BASELINE}"
  exit 1
}
grep -q '"tableArn":"unset"' <<<"${RESULT_BASELINE}" || {
  echo "[verify] FAIL: expected TABLE_ARN to be dropped (default warn-and-drop), got: ${RESULT_BASELINE}"
  exit 1
}
grep -q '"staticValue":"always-the-same"' <<<"${RESULT_BASELINE}" || {
  echo "[verify] FAIL: expected STATIC_VALUE=always-the-same in baseline response, got: ${RESULT_BASELINE}"
  exit 1
}

echo "[verify] step 6: cdkd local invoke --from-cfn-stack — expect TABLE_NAME=${DEPLOYED_TABLE}"
# Bare --from-cfn-stack uses the cdkd stack name verbatim as the CFn
# stack name — which matches here because the CDK app exports the same
# name to both.
RESULT_FROM_CFN=$(invoke_with_retry "${STACK}/EchoTableHandler" --from-cfn-stack --no-pull)
echo "[verify]   response: ${RESULT_FROM_CFN}"
grep -q "\"tableName\":\"${DEPLOYED_TABLE}\"" <<<"${RESULT_FROM_CFN}" || {
  echo "[verify] FAIL: expected TABLE_NAME=${DEPLOYED_TABLE}, got: ${RESULT_FROM_CFN}"
  exit 1
}
# Issue #8377: an Fn::GetAtt, read back from the deployed function's configuration.
grep -q "\"tableArn\":\"${DEPLOYED_TABLE_ARN}\"" <<<"${RESULT_FROM_CFN}" || {
  echo "[verify] FAIL (#8377): expected TABLE_ARN=${DEPLOYED_TABLE_ARN} (Fn::GetAtt read back from the deployed function), got: ${RESULT_FROM_CFN}"
  exit 1
}
grep -q '"staticValue":"always-the-same"' <<<"${RESULT_FROM_CFN}" || {
  echo "[verify] FAIL: STATIC_VALUE regressed under --from-cfn-stack, got: ${RESULT_FROM_CFN}"
  exit 1
}

echo "[verify] step 6b: TABLE_ARN came from the Cloud Control read-back, not the deployed-env fallback (issue #8431)"
READBACK_ERR="$(mktemp)"
# The values were asserted in step 6; this run only reads the log, which the
# read-back writes before any container starts, so a cold-RIE invoke failure
# (step 6 retries for it) does not decide this step.
# shellcheck disable=SC2086 # CLI is "node <path>", split on purpose
${CLI} local invoke "${STACK}/EchoTableHandler" --from-cfn-stack --no-pull --verbose \
  >/dev/null 2>"${READBACK_ERR}" || true
if ! grep -qE "read .*AWS::DynamoDB::Table.* through Cloud Control" "${READBACK_ERR}"; then
  echo "[verify] FAIL (#8431): no Cloud Control read of the table in the --verbose log; stderr tail:"
  tail -20 "${READBACK_ERR}"
  rm -f "${READBACK_ERR}"
  exit 1
fi
if grep -qF "filled env var TABLE_ARN from deployed function config" "${READBACK_ERR}"; then
  echo "[verify] FAIL (#8431): TABLE_ARN was filled from the deployed function, not read back"
  rm -f "${READBACK_ERR}"
  exit 1
fi
rm -f "${READBACK_ERR}"
echo "[verify] step 6b ok"

echo "[verify] step 7: --from-cfn-stack under a no-permission --role-arn reads the stack as the CALLER (issue #3240)"
# The role has no permissions. Before #3240 the --from-cfn-stack reader ran as
# it, ListStackResources failed with AccessDenied and TABLE_NAME was dropped;
# now the reader uses the caller's own credentials. The caller's identity is
# handed over as a STATIC env triple with AWS_PROFILE unset, because an
# exported AWS_PROFILE made the pre-fix reader resolve the caller too and the
# step would pass on both trees. Credentials live only in shell variables and
# in the environment of the subshell that runs cdkd: nothing is written to a
# file and nothing is echoed.
ROLE_ARN=$(aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}" \
  --query "Stacks[0].Outputs[?OutputKey=='NoPermissionRoleArn'].OutputValue | [0]" --output text)
echo "[verify]   no-permission role: ${ROLE_ARN}"
case "${ROLE_ARN}" in
  arn:aws*:iam::*:role/*) ;;
  *) echo "[verify] FAIL: could not read the NoPermissionRoleArn output (got '${ROLE_ARN}')"; exit 1 ;;
esac

CALLER_ENV=$(aws configure export-credentials --format env-no-export) || {
  echo "[verify] FAIL: aws configure export-credentials failed (AWS CLI v2.9+ and resolvable credentials are required)"
  exit 1
}
CALLER_AKID=$(printf '%s\n' "${CALLER_ENV}" | awk -F= '$1=="AWS_ACCESS_KEY_ID"{print substr($0,length($1)+2)}')
CALLER_SECRET=$(printf '%s\n' "${CALLER_ENV}" | awk -F= '$1=="AWS_SECRET_ACCESS_KEY"{print substr($0,length($1)+2)}')
CALLER_TOKEN=$(printf '%s\n' "${CALLER_ENV}" | awk -F= '$1=="AWS_SESSION_TOKEN"{print substr($0,length($1)+2)}')
unset CALLER_ENV
if [ -z "${CALLER_AKID}" ] || [ -z "${CALLER_SECRET}" ]; then
  echo "[verify] FAIL: aws configure export-credentials returned no static credentials for the caller"
  exit 1
fi

# Run a command as the caller's static identity, in a subshell so nothing
# leaks into this shell's environment.
run_as_caller() {
  (
    unset AWS_PROFILE
    export AWS_ACCESS_KEY_ID="${CALLER_AKID}" AWS_SECRET_ACCESS_KEY="${CALLER_SECRET}"
    if [ -n "${CALLER_TOKEN}" ]; then export AWS_SESSION_TOKEN="${CALLER_TOKEN}"; else unset AWS_SESSION_TOKEN; fi
    "$@"
  )
}

# Premise guard: the role must really be unable to read the stack, or a green
# below proves nothing. IAM propagation can lag the deploy, so the assume is
# retried; the denial itself must be a measured AccessDenied.
ROLE_CREDS=""
for _ in $(seq 1 12); do
  ROLE_CREDS=$(run_as_caller aws sts assume-role --role-arn "${ROLE_ARN}" --role-session-name cdkd-integ-3240 \
    --region "${REGION}" \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null) && break
  ROLE_CREDS=""
  sleep 5
done
if [ -z "${ROLE_CREDS}" ]; then
  echo "[verify] FAIL: could not assume ${ROLE_ARN} within 60s"
  exit 1
fi
# Exported inside a subshell rather than passed through `env`, whose argv would
# show the keys to `ps`; split with `set --` rather than a here-string, which
# bash 3.2 backs with a temp file.
DENIED=$(
  # shellcheck disable=SC2086 # split the three tab-separated fields on purpose
  set -- ${ROLE_CREDS}
  unset AWS_PROFILE
  export AWS_ACCESS_KEY_ID="$1" AWS_SECRET_ACCESS_KEY="$2" AWS_SESSION_TOKEN="$3"
  aws cloudformation list-stack-resources --stack-name "${STACK}" --region "${REGION}" 2>&1 >/dev/null || true
)
unset ROLE_CREDS
grep -q 'AccessDenied' <<<"${DENIED}" || {
  echo "[verify] FAIL: premise broken: the no-permission role was not denied ListStackResources (got: ${DENIED})"
  exit 1
}
echo "[verify]   premise ok: the role is denied ListStackResources"

ROLE_ERR="$(mktemp)"
RESULT_ROLE=""
for attempt in 1 2 3; do
  # shellcheck disable=SC2086 # CLI is "node <path>", split on purpose
  RESULT_ROLE=$(run_as_caller ${CLI} local invoke "${STACK}/EchoTableHandler" \
    --from-cfn-stack --no-pull --role-arn "${ROLE_ARN}" 2>"${ROLE_ERR}" | tail -1) || true
  grep -q '"tableName":' <<<"${RESULT_ROLE}" && break
  echo "[verify]   invoke attempt ${attempt} returned no payload; stderr tail:" >&2
  tail -5 "${ROLE_ERR}" >&2
  sleep 2
done
unset CALLER_AKID CALLER_SECRET CALLER_TOKEN
echo "[verify]   response: ${RESULT_ROLE}"
if ! grep -q "\"tableName\":\"${DEPLOYED_TABLE}\"" <<<"${RESULT_ROLE}"; then
  if grep -q 'ListStackResources.*AccessDenied\|AccessDenied.*ListStackResources' "${ROLE_ERR}"; then
    echo "[verify] FAIL (#3240): --from-cfn-stack read the stack AS THE --role-arn ROLE (ListStackResources AccessDenied); expected the caller's identity"
  else
    echo "[verify] FAIL: expected TABLE_NAME=${DEPLOYED_TABLE} under --role-arn, got: ${RESULT_ROLE}"
  fi
  tail -20 "${ROLE_ERR}"
  rm -f "${ROLE_ERR}"
  exit 1
fi
# Guard against a vacuous pass: if `--role-arn` were silently ignored, the
# stack would also read as the caller and TABLE_NAME would match on BOTH trees.
# cdkd prints this line only after its own AssumeRole succeeded.
if ! awk -v arn="${ROLE_ARN}" 'index($0, "Assumed role ") && index($0, arn) { found = 1 } END { exit !found }' "${ROLE_ERR}"; then
  echo "[verify] FAIL: cdkd did not report assuming ${ROLE_ARN}; --role-arn may have been ignored"
  tail -20 "${ROLE_ERR}"
  rm -f "${ROLE_ERR}"
  exit 1
fi
# Issue #8377: the deployed-function readback (lambda:GetFunctionConfiguration)
# is a --from-cfn-stack read too, so it runs as the caller: the role has no
# permission to read the function.
if ! grep -q "\"tableArn\":\"${DEPLOYED_TABLE_ARN}\"" <<<"${RESULT_ROLE}"; then
  echo "[verify] FAIL (#8377): expected TABLE_ARN=${DEPLOYED_TABLE_ARN} under --role-arn (the readback must run as the caller), got: ${RESULT_ROLE}"
  tail -20 "${ROLE_ERR}"
  rm -f "${ROLE_ERR}"
  exit 1
fi
rm -f "${ROLE_ERR}"
echo "[verify] step 7 ok: the stack was read as the caller under a no-permission --role-arn"

echo "[verify] step 8: cdkd local start-api --from-cfn-stack — expect GET /echo to carry TABLE_ARN (issue #8377)"
SERVER_LOG="$(mktemp)"
# shellcheck disable=SC2086 # CLI is "node <path>", split on purpose
${CLI} local start-api --from-cfn-stack --no-pull --port 3797 --container-host 127.0.0.1 \
  >"${SERVER_LOG}" 2>&1 &
SERVER_PID=$!
READY=0
for _ in $(seq 1 120); do
  grep -q 'Server listening' "${SERVER_LOG}" 2>/dev/null && { READY=1; break; }
  kill -0 "${SERVER_PID}" 2>/dev/null || break
  sleep 1
done
if [ "${READY}" -ne 1 ]; then
  echo "[verify] FAIL: local start-api did not come up; log tail:"
  tail -30 "${SERVER_LOG}"
  exit 1
fi
API_PORT=$(grep -E 'Server listening on http://' "${SERVER_LOG}" | sed -E 's|.*://[^:]+:([0-9]+).*|\1|' | head -1)
RESULT_API=""
for _ in 1 2 3 4 5; do
  RESULT_API=$(curl -sf "http://127.0.0.1:${API_PORT}/echo" 2>/dev/null) && grep -q '"tableName":' <<<"${RESULT_API}" && break
  sleep 2
done
echo "[verify]   response: ${RESULT_API}"
if ! grep -q "\"tableArn\":\"${DEPLOYED_TABLE_ARN}\"" <<<"${RESULT_API}" \
  || ! grep -q "\"tableName\":\"${DEPLOYED_TABLE}\"" <<<"${RESULT_API}"; then
  echo "[verify] FAIL (#8377): expected tableName=${DEPLOYED_TABLE} and tableArn=${DEPLOYED_TABLE_ARN} from local start-api, got: ${RESULT_API}; log tail:"
  tail -30 "${SERVER_LOG}"
  exit 1
fi
stop_server
if [ -n "${SERVER_LEFT}" ]; then
  echo "[verify] FAIL: local start-api left its containers behind (removed): ${SERVER_LEFT}"
  exit 1
fi
echo "[verify] step 8 ok: local start-api filled the Fn::GetAtt from the deployed function"

echo "[verify] step 9a: bare --assume-role under --from-cfn-stack — local invoke reads the deployed function's role (issue #8382)"
# The caller cannot assume a Lambda execution role (it trusts the Lambda
# service), so cdkd falls back to the caller's credentials after the assume;
# what this arm checks is WHICH role it resolved.
ROLE_ERR="$(mktemp)"
# shellcheck disable=SC2086 # CLI is "node <path>", split on purpose
${CLI} local invoke "${STACK}/EchoTableHandler" --from-cfn-stack --assume-role --no-pull \
  >/dev/null 2>"${ROLE_ERR}" || true
if ! grep -qF "auto-resolved execution role from GetFunctionConfiguration: ${HANDLER_ROLE_ARN}" "${ROLE_ERR}"; then
  echo "[verify] FAIL (#8382): local invoke --from-cfn-stack --assume-role did not resolve ${HANDLER_ROLE_ARN}; stderr tail:"
  tail -20 "${ROLE_ERR}"
  rm -f "${ROLE_ERR}"
  exit 1
fi
echo "[verify] step 9a ok"

echo "[verify] step 9b: bare --assume-role under --from-cfn-stack — local invoke-agentcore reads the deployed runtime's role (issue #8382)"
# shellcheck disable=SC2086 # CLI is "node <path>", split on purpose
${CLI} local invoke-agentcore "${STACK}/EchoAgent" --from-cfn-stack --assume-role --no-pull \
  >/dev/null 2>"${ROLE_ERR}" || true
if ! grep -qF "auto-resolved execution role from GetAgentRuntime: ${AGENT_ROLE_ARN}" "${ROLE_ERR}"; then
  echo "[verify] FAIL (#8382): local invoke-agentcore --from-cfn-stack --assume-role did not resolve ${AGENT_ROLE_ARN}; stderr tail:"
  tail -20 "${ROLE_ERR}"
  rm -f "${ROLE_ERR}"
  exit 1
fi
rm -f "${ROLE_ERR}"
echo "[verify] step 9b ok"

echo "[verify] step 9c: local invoke-agentcore --from-cfn-stack — expect TABLE_ARN read back from the deployed table (issue #8431)"
AGENT_ERR="$(mktemp)"
# shellcheck disable=SC2086 # CLI is "node <path>", split on purpose
AGENT_OUT=$(${CLI} local invoke-agentcore "${STACK}/EchoAgent" --from-cfn-stack --no-pull \
  2>"${AGENT_ERR}") || {
  echo "[verify] FAIL (#8431): local invoke-agentcore exited non-zero; stderr tail:"
  tail -20 "${AGENT_ERR}"
  rm -f "${AGENT_ERR}"
  exit 1
}
RESULT_AGENT=$(grep '"env":' <<<"${AGENT_OUT}" | tail -1 || true)
echo "[verify]   response: ${RESULT_AGENT}"
if ! grep -q "\"TABLE_ARN\":\"${DEPLOYED_TABLE_ARN}\"" <<<"${RESULT_AGENT}"; then
  echo "[verify] FAIL (#8431): expected TABLE_ARN=${DEPLOYED_TABLE_ARN} from local invoke-agentcore, got: ${RESULT_AGENT}; stderr tail:"
  tail -20 "${AGENT_ERR}"
  rm -f "${AGENT_ERR}"
  exit 1
fi
rm -f "${AGENT_ERR}"
echo "[verify] step 9c ok"

echo "[verify] step 9d: local run-task --from-cfn-stack — expect the container's TABLE_ARN read back (issue #8431)"
# shellcheck disable=SC2086 # CLI is "node <path>", split on purpose
RUN_OUT="$(${CLI} local run-task "${STACK}/EchoTask" --from-cfn-stack --no-pull \
  --container-host 127.0.0.1 2>&1)" || {
  echo "[verify] FAIL (#8431): local run-task exited non-zero:"
  echo "${RUN_OUT}" | tail -30
  exit 1
}
echo "${RUN_OUT}" | tail -8 | sed 's/^/[verify]   /'
if ! grep -qF "ECHO_TASK TABLE_ARN=${DEPLOYED_TABLE_ARN}" <<<"${RUN_OUT}"; then
  echo "[verify] FAIL (#8431): expected 'ECHO_TASK TABLE_ARN=${DEPLOYED_TABLE_ARN}' from local run-task"
  exit 1
fi
echo "[verify] step 9d ok"

echo "[verify] step 9e: local run-task --from-cfn-stack — an image Fn::GetAtt [EcrRepo, RepositoryUri] is built from the attribute-less record (PR #8440)"
EXPECTED_URI="${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${ECR_REPO}"
ECR_ERR="$(mktemp)"
# Nothing is pushed to the repository, so the run fails at the image: the
# exit code is not the verdict; cdkd's output is.
# shellcheck disable=SC2086 # CLI is "node <path>", split on purpose
${CLI} local run-task "${STACK}/EcrTask" --from-cfn-stack --no-pull \
  --container-host 127.0.0.1 >"${ECR_ERR}" 2>&1 || true
if grep -qF "cannot resolve the repository URI without state" "${ECR_ERR}"; then
  echo "[verify] FAIL (#8440): local run-task --from-cfn-stack refused the repository URI as needing state:"
  tail -20 "${ECR_ERR}"
  rm -f "${ECR_ERR}"
  exit 1
fi
# --no-pull checks the local cache for the built URI (and fails there: it was
# never pushed). Sentinel: the cache-check line, whatever URI it names. If it
# is there but the URI is not, the URI or the wording changed: fail loudly.
if ! grep -qF "Skipping ECR pull (--no-pull). Verifying " "${ECR_ERR}"; then
  echo "[verify] FAIL (#8440): local run-task never reached the ECR image (wording drift or an earlier refusal):"
  tail -20 "${ECR_ERR}"
  rm -f "${ECR_ERR}"
  exit 1
fi
# A GetAtt RepositoryUri carries no tag: the puller names it `:latest`, the tag
# Docker and ECS default an untagged reference to.
if ! grep -qF "Skipping ECR pull (--no-pull). Verifying ${EXPECTED_URI}:latest is in local cache" "${ECR_ERR}"; then
  echo "[verify] FAIL (#8440): expected the image ${EXPECTED_URI}; got:"
  grep -F "Skipping ECR pull (--no-pull). Verifying " "${ECR_ERR}" || true
  rm -f "${ECR_ERR}"
  exit 1
fi
rm -f "${ECR_ERR}"
echo "[verify] step 9e ok: ${EXPECTED_URI}"

echo "[verify] step 10: cdk destroy --force"
cdk destroy "${STACK}" --force --region "${REGION}" \
  --no-version-reporting --no-asset-metadata --no-path-metadata
WE_CREATED_STACK=0

# AgentCore writes the runtime's log groups itself; nothing in the stack owns
# them, so they outlive the destroy.
for g in $(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "/aws/bedrock-agentcore/runtimes/${RUNTIME_ID}" \
  --query 'logGroups[].logGroupName' --output text); do
  aws logs delete-log-group --region "${REGION}" --log-group-name "${g}"
done

echo "[verify] step 10b: everything the run created is gone"
assert_gone "stack ${STACK} still exists after destroy" \
  aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
assert_gone "function ${DEPLOYED_FUNCTION} still exists after destroy" \
  aws lambda get-function --function-name "${DEPLOYED_FUNCTION}" --region "${REGION}"
assert_gone "table ${DEPLOYED_TABLE} still exists after destroy" \
  aws dynamodb describe-table --table-name "${DEPLOYED_TABLE}" --region "${REGION}"
assert_gone "REST API EchoApi (${REST_API_ID}) still exists after destroy" \
  aws apigateway get-rest-api --rest-api-id "${REST_API_ID}" --region "${REGION}"
# A runtime can read DELETING for a while after the stack delete returns.
for _ in $(seq 1 24); do
  if gone_probe aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${RUNTIME_ID}" \
    --region "${REGION}"; then
    break
  fi
  sleep 5
done
assert_gone "AgentCore runtime ${RUNTIME_ID} still exists after destroy" \
  aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${RUNTIME_ID}" --region "${REGION}"
TASK_DEF_STATUS=$(aws ecs describe-task-definition --task-definition "${TASK_DEF_ARN}" --region "${REGION}" \
  --query 'taskDefinition.status' --output text)
if [ "${TASK_DEF_STATUS}" = "ACTIVE" ]; then
  echo "[verify] FAIL: task definition ${TASK_DEF_ARN##*/} is still ACTIVE after destroy"
  exit 1
fi
ECR_TASK_DEF_STATUS=$(aws ecs describe-task-definition --task-definition "${ECR_TASK_DEF_ARN}" --region "${REGION}" \
  --query 'taskDefinition.status' --output text)
if [ "${ECR_TASK_DEF_STATUS}" = "ACTIVE" ]; then
  echo "[verify] FAIL: task definition ${ECR_TASK_DEF_ARN##*/} is still ACTIVE after destroy"
  exit 1
fi
assert_gone "ECR repository ${ECR_REPO} still exists after destroy" \
  aws ecr describe-repositories --repository-names "${ECR_REPO}" --region "${REGION}"
for ROLE in "${HANDLER_ROLE_ARN}" "${AGENT_ROLE_ARN}" "${TASK_ROLE_ARN}" "${ECR_TASK_ROLE_ARN}" \
  "${ECR_EXECUTION_ROLE_ARN}" "${ROLE_ARN}"; do
  assert_gone "IAM role ${ROLE##*/} still exists after destroy" aws iam get-role --role-name "${ROLE##*/}"
done
# A list that comes back empty is gone; a failed list fails the run (set -e).
LEFT_LOGS=$(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "/aws/lambda/${DEPLOYED_FUNCTION}" --query 'logGroups[].logGroupName' --output text)
LEFT_LOGS="${LEFT_LOGS}$(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "/aws/bedrock-agentcore/runtimes/${RUNTIME_ID}" --query 'logGroups[].logGroupName' --output text)"
if [ -n "${LEFT_LOGS}" ]; then
  echo "[verify] FAIL: log groups still exist after destroy: ${LEFT_LOGS}"
  exit 1
fi

echo ""
echo "[verify] All checks passed: --from-cfn-stack substituted TABLE_NAME, read TABLE_ARN back from the deployed function and (run-task, invoke-agentcore) from the deployed table, and resolved both deployed roles for a bare --assume-role."
