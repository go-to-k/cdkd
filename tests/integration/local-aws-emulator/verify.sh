#!/usr/bin/env bash
# verify.sh — the documented `--aws-emulator` loop (docs/aws-emulator.md),
# end to end against a local AWS Emulator container.
#
# Nothing here touches real AWS: every `aws` call below goes to the emulator
# (the AWS_* variables are pointed at its run directory and the real
# credentials are unset), and every cdkd command passes `--aws-emulator`.
#
# Phases:
#   0. Start the emulator in Docker on 127.0.0.1:${PORT} and wait for its health
#      check.
#   1. `cdkd deploy --aws-emulator` into the empty emulator: the state bucket
#      and asset storage are bootstrapped on the way, and the
#      autoDeleteObjects / BucketDeployment custom resources run in the Lambda
#      runtime image locally. Assert the BucketDeployment's file landed and
#      each RDS database uses its custom parameter group with rds.force_ssl=1.
#      The secret attached to the cluster holds its engine, host, port and
#      dbClusterIdentifier beside the credentials (go-to-k/cdkd#8349).
#      A second secret rotates on rate(10 days) through the stack's function
#      and holds the declared resource policy, and the deploy warned that the
#      emulator stores the activity without creating it (go-to-k/cdkd#8351).
#      Two versions of a function exist, and its alias points at the first,
#      routes a quarter of its traffic to the second, holds provisioned
#      concurrency and answers an invoke of its ARN (go-to-k/cdkd#8357).
#   1b. Deploy the second stack, CdkdLocalAwsEmulatorSsl (go-to-k/cdkd#6636):
#      its enforceSSL-only queue, topic and bucket hold no aws:SecureTransport
#      Deny (the queue and bucket no policy, the topic its default), and the
#      queue's event source mapping exists. Destroyed in phase 5.
#   2. `cdkd local invoke --from-state --aws-emulator` on a top-level function
#      and on one inside a NestedStack: each writes an item to the table whose
#      name --from-state handed in and reads it back. Then the flag BEFORE the
#      target is refused with the placement remedy (go-to-k/cdkd#6382).
#   3. `cdkd local start-api --from-state --aws-emulator`: an HTTP API route
#      sends an SQS message to the deployed queue and receives it back.
#   4. UPDATE (CDKD_TEST_UPDATE=true): a GSI, more memory, a new env value,
#      rds.force_ssl=0 on both custom RDS parameter groups, and the secret
#      attachment moved to the instance (dbInstanceIdentifier replaces
#      dbClusterIdentifier), the rotation moved to rate(20 days) and the
#      resource policy's statement replaced (go-to-k/cdkd#8351), and the
#      alias moved to the second version with its routing and provisioned
#      concurrency removed (go-to-k/cdkd#8357).
#      Assert the table was updated in place (CreationDateTime unchanged), the
#      GSI and memory reached the emulator, and a local invoke sees the new
#      env value.
#   4b. `cdkd export --dry-run --aws-emulator` refuses the stack while the
#      emulator has no `cdk bootstrap` SSM parameter, naming it
#      (go-to-k/cdkd#6410), and plans every resource once the parameter exists,
#      types the emulator's registry lacks included (go-to-k/cdkd#6411).
#   4d. Rename the secret attachment (the old record's delete keeps the new
#      one's keys), then remove it (only the credentials remain)
#      (go-to-k/cdkd#8349); the same step removes the rotation schedule and
#      the resource policy, which turns rotation off and deletes the policy
#      (go-to-k/cdkd#8351), and removes the alias and the second version,
#      which deletes both from the emulator (go-to-k/cdkd#8357).
#   5. `cdkd destroy --aws-emulator`: the custom resources' Delete handlers run
#      locally again, and every resource plus the state record is gone.
#
# Requirements: Docker, and an AWS Emulator image built per
# docs/aws-emulator.md "Run the emulator" (default tag `aws-emulator`;
# override with CDKD_AWS_EMULATOR_IMAGE). STATE_BUCKET is not used: the state
# lives in the emulator. Set CDKD_TEST_COLD_FORWARDER=1 on a fresh Docker
# host to require a cache miss (#8292). Never evict a shared image.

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
. ../s3-versions.sh

STACK="CdkdLocalAwsEmulatorExample"
SSL_STACK="CdkdLocalAwsEmulatorSsl"
# Not the emulator's default 9297, so a developer's own emulator keeps running.
PORT="${CDKD_AWS_EMULATOR_PORT:-9311}"
API_PORT="${CDKD_LOCAL_API_PORT:-3911}"
IMAGE="${CDKD_AWS_EMULATOR_IMAGE:-aws-emulator}"
CONTAINER="cdkd-integ-local-aws-emulator"
EMU="https://127.0.0.1:${PORT}"
EMU_HOME="${HOME}/.aws/emulator"
RUN_DIR="${EMU_HOME}/${PORT}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

case "${PORT}" in
  '' | *[!0-9]*)
    echo "FAIL: CDKD_AWS_EMULATOR_PORT must be a port number (got '${PORT}')" >&2
    exit 1
    ;;
esac

# Every `aws` call in this script goes to the emulator, never to real AWS.
# The script's own `aws` calls do not pass through cdkd's --aws-emulator env
# scrub, so drop every identity source, every per-service endpoint override and
# the shell's region here. The region then comes from the emulator's config,
# the same one cdkd falls back to.
unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
unset AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME
unset AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_AUTHORIZATION_TOKEN
unset AWS_REGION AWS_DEFAULT_REGION AWS_IGNORE_CONFIGURED_ENDPOINT_URLS
while IFS= read -r ENDPOINT_VAR; do
  unset "${ENDPOINT_VAR}"
done < <(env | sed -n 's/^\(AWS_ENDPOINT_URL[A-Z0-9_]*\)=.*/\1/p')
unset CDKD_AWS_EMULATOR CDKD_TEST_UPDATE CDKD_TEST_GROUP_REPLAY CDKD_TEST_SECRET_ATTACHMENT CDKD_ROLE_ARN
# The DbPassword parameter's default in lib/: a dummy the emulator holds, compared, never printed.
FIXTURE_DB_PASSWORD=cdkd-emulator-fixture-only
export AWS_EC2_METADATA_DISABLED=true
export AWS_ENDPOINT_URL="${EMU}"
export AWS_CA_BUNDLE="${RUN_DIR}/ca.pem"
export AWS_CONFIG_FILE="${RUN_DIR}/config"
export AWS_SHARED_CREDENTIALS_FILE="${RUN_DIR}/emulator_credentials"
export AWS_PAGER=""

DEPLOY_LOG="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-deploy.$$.log"
UPDATE_LOG="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-update.$$.log"
DESTROY_LOG="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-destroy.$$.log"
INVOKE_LOG="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-invoke.$$.log"
API_LOG="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-api.$$.log"
EXPORT_LOG="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-export.$$.log"
EVENT_FILE="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-event.$$.json"
ALIAS_OUT="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-alias.$$.json"
API_PID=""
CLEANED_UP=0

stop_api() { (
  set +eu
  if [ -n "${API_PID}" ] && kill -0 "${API_PID}" 2>/dev/null; then
    # SIGINT is start-api's own stop path: it removes the containers it started.
    kill -INT "${API_PID}" 2>/dev/null
    for _ in $(seq 1 30); do
      kill -0 "${API_PID}" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "${API_PID}" 2>/dev/null; then
      kill -TERM "${API_PID}" 2>/dev/null
    fi
  fi
  # A helper called under `set -e`: its status must not depend on the last
  # probe above.
  exit 0
) }

# The body runs in a subshell: a bare `set +eu` here would leak into the
# script itself after the pre-run call below and turn every later check off.
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  cleanup_body
}
cleanup_body() { (
  set +eu
  stop_api
  # The emulator keeps every resource in memory, so removing its container
  # discards the whole deployment, state bucket included.
  docker rm -f "${CONTAINER}" >/dev/null 2>&1
  # Its run directory (keys, certificate, config) for THIS port only.
  case "${PORT}" in
    [0-9]*)
      if [ -d "${RUN_DIR}" ]; then
        (cd "${EMU_HOME}" && rm -rf "./${PORT}")
      fi
      ;;
    *) echo "WARN: teardown sweep refused: PORT '${PORT}' is not a port number" >&2 ;;
  esac
  rm -f "${DEPLOY_LOG}" "${UPDATE_LOG}" "${DESTROY_LOG}" "${INVOKE_LOG}" "${API_LOG}" "${EXPORT_LOG}" "${EVENT_FILE}" "${ALIAS_OUT}"
  exit 0
) }
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found -- run 'vp run build' first" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "FAIL: Docker is not running" >&2
  exit 1
fi
if ! docker image inspect "${IMAGE}" >/dev/null 2>&1; then
  echo "FAIL: no AWS Emulator image '${IMAGE}'. Build one per docs/aws-emulator.md \"Run the emulator\", or set CDKD_AWS_EMULATOR_IMAGE." >&2
  exit 1
fi

# Pre-run cleanup: a container or run directory left by an interrupted run.
cleanup
CLEANED_UP=0

# cdkd always colors its output (src/utils/colors.ts), redirected or not, so
# every log is stripped of ANSI codes before anything greps it.
strip_ansi() { # usage: strip_ansi <file>
  perl -pi -e 's/\e\[[0-9;]*m//g' "$1"
}

# cdkd prints "Name = value" for each stack output.
output_value() { # usage: output_value <log> <OutputKey> [stack, default ${STACK}]
  sed -n "s/^ *${3:-${STACK}}\.$2 = //p" "$1" | tail -n 1
}

assert_rds_parameter_groups() {
  local expected="$1" actual
  local parameter_query="Parameters[?ParameterName=='rds.force_ssl'].ParameterValue | [0]"
  actual="$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER}" \
    --query 'DBClusters[0].DBClusterParameterGroup' --output text)" || return 1
  [ "${actual}" = "${CLUSTER_GROUP}" ] || { echo "FAIL: cluster ${DB_CLUSTER} uses parameter group '${actual}', expected ${CLUSTER_GROUP}" >&2; exit 1; }
  actual="$(aws rds describe-db-instances --db-instance-identifier "${DB_INSTANCE}" \
    --query 'DBInstances[0].DBParameterGroups[0].DBParameterGroupName' --output text)" || return 1
  [ "${actual}" = "${INSTANCE_GROUP}" ] || { echo "FAIL: instance ${DB_INSTANCE} uses parameter group '${actual}', expected ${INSTANCE_GROUP}" >&2; exit 1; }
  actual="$(aws rds describe-db-cluster-parameters --db-cluster-parameter-group-name "${CLUSTER_GROUP}" \
    --source user --query "${parameter_query}" --output text)" || return 1
  [ "${actual}" = "${expected}" ] || { echo "FAIL: cluster group ${CLUSTER_GROUP} has user rds.force_ssl='${actual}', expected ${expected}" >&2; exit 1; }
  actual="$(aws rds describe-db-parameters --db-parameter-group-name "${INSTANCE_GROUP}" \
    --source user --query "${parameter_query}" --output text)" || return 1
  [ "${actual}" = "${expected}" ] || { echo "FAIL: instance group ${INSTANCE_GROUP} has user rds.force_ssl='${actual}', expected ${expected}" >&2; exit 1; }
  echo "    OK: both databases use their custom parameter groups with user rds.force_ssl=${expected}"
}

# go-to-k/cdkd#8349: the attachment's keys in the secret, as one line that
# never includes the password itself (only whether it survived the merge).
assert_secret_attachment() { # usage: assert_secret_attachment cluster|instance
  local expected actual endpoint
  if [ "$1" = cluster ]; then
    endpoint="$(aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER}" \
      --query 'DBClusters[0].[Endpoint,Port]' --output text)" || return 1
    expected="postgres ${endpoint//$'\t'/ } ${DB_CLUSTER} - cdkd true"
  else
    endpoint="$(aws rds describe-db-instances --db-instance-identifier "${DB_INSTANCE}" \
      --query 'DBInstances[0].[Endpoint.Address,Endpoint.Port]' --output text)" || return 1
    expected="postgres ${endpoint//$'\t'/ } - ${DB_INSTANCE} cdkd true"
  fi
  actual="$(aws secretsmanager get-secret-value --secret-id "${DB_SECRET}" --query SecretString --output text \
    | jq -r --arg pw "${FIXTURE_DB_PASSWORD}" '[.engine, .host, (.port | tostring), (.dbClusterIdentifier // "-"), (.dbInstanceIdentifier // "-"), .username, (.password == $pw | tostring)] | join(" ")')" || return 1
  [ "${actual}" = "${expected}" ] || { echo "FAIL: secret ${DB_SECRET} reads '${actual}', expected '${expected}' (engine host port cluster instance username password-unchanged)" >&2; exit 1; }
  echo "    OK: the secret holds the ${1}'s connection information beside its credentials"
}

# The DocumentDB cluster's secret: engine mongo, its endpoint and identifier.
assert_docdb_secret_attachment() {
  local expected actual endpoint
  endpoint="$(aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_CLUSTER}" \
    --query 'DBClusters[0].[Endpoint,Port]' --output text)" || return 1
  expected="mongo ${endpoint//$'\t'/ } ${DOCDB_CLUSTER} cdkd true"
  actual="$(aws secretsmanager get-secret-value --secret-id "${DOCDB_SECRET}" --query SecretString --output text \
    | jq -r --arg pw "${FIXTURE_DB_PASSWORD}" '[.engine, .host, (.port | tostring), .dbClusterIdentifier, .username, (.password == $pw | tostring)] | join(" ")')" || return 1
  [ "${actual}" = "${expected}" ] || { echo "FAIL: secret ${DOCDB_SECRET} reads '${actual}', expected '${expected}' (engine host port cluster username password-unchanged)" >&2; exit 1; }
  echo "    OK: the DocumentDB secret holds the cluster's connection information"
}

assert_secret_detached() {
  local actual
  actual="$(aws secretsmanager get-secret-value --secret-id "${DB_SECRET}" --query SecretString --output text \
    | jq -r --arg pw "${FIXTURE_DB_PASSWORD}" '[(keys - ["password", "username"] | join(",")), .username, (.password == $pw | tostring)] | join(" ")')" || return 1
  [ "${actual}" = " cdkd true" ] || { echo "FAIL: secret ${DB_SECRET} reads '${actual}' after the attachment was removed, expected ' cdkd true' (other keys, username, password-unchanged)" >&2; exit 1; }
  echo "    OK: removing the attachment left only the credentials"
}

# go-to-k/cdkd#8351: the rotation schedule and resource policy on ROTATED_SECRET.
assert_secret_rotation() { # usage: assert_secret_rotation <schedule expression> <policy Sid>
  local actual expected="True ${ROTATION_FN} $1"
  actual="$(aws secretsmanager describe-secret --secret-id "${ROTATED_SECRET}" \
    --query '[RotationEnabled, RotationLambdaARN, RotationRules.ScheduleExpression]' --output text)" || return 1
  actual="${actual//$'\t'/ }"
  [ "${actual}" = "${expected}" ] || { echo "FAIL: secret ${ROTATED_SECRET} rotation reads '${actual}', expected '${expected}' (enabled function schedule)" >&2; exit 1; }
  actual="$(aws secretsmanager get-resource-policy --secret-id "${ROTATED_SECRET}" --query ResourcePolicy --output text \
    | jq -r '[.Statement[].Sid] | join(",")')" || return 1
  [ "${actual}" = "$2" ] || { echo "FAIL: secret ${ROTATED_SECRET} policy statements are '${actual}', expected '$2'" >&2; exit 1; }
  echo "    OK: the secret rotates on $1 and holds policy statement $2"
}

assert_secret_rotation_removed() {
  local enabled policy
  enabled="$(aws secretsmanager describe-secret --secret-id "${ROTATED_SECRET}" --query RotationEnabled --output text)" || return 1
  [ "${enabled}" = False ] || { echo "FAIL: secret ${ROTATED_SECRET} RotationEnabled is '${enabled}' after the schedule was removed" >&2; exit 1; }
  policy="$(aws secretsmanager get-resource-policy --secret-id "${ROTATED_SECRET}" --query ResourcePolicy --output text)" || return 1
  [ "${policy}" = None ] || { echo "FAIL: secret ${ROTATED_SECRET} still holds a resource policy after it was removed" >&2; exit 1; }
  echo "    OK: removing the schedule and policy turned rotation off and deleted the policy"
}

# go-to-k/cdkd#8357: the versions and the alias of the AliasFn function.
# Version numbers are read from the emulator, never written here.
assert_lambda_alias() { # usage: assert_lambda_alias <base|update>
  local actual expected weight concurrency status
  VERSION_A="$(aws lambda get-function-configuration --function-name "${VERSION_A_ARN}" --query '[Version, Description]' --output text)" || return 1
  [ "${VERSION_A#*$'\t'}" = cdkd-a ] || { echo "FAIL: version ${VERSION_A_ARN} reads '${VERSION_A}', expected description cdkd-a" >&2; exit 1; }
  VERSION_A="${VERSION_A%%$'\t'*}"
  VERSION_B="$(aws lambda get-function-configuration --function-name "${VERSION_B_ARN}" --query Version --output text)" || return 1
  case "${VERSION_A}:${VERSION_B}" in
    *[!0-9:]* | :* | *:) echo "FAIL: versions read '${VERSION_A}' and '${VERSION_B}', expected two version numbers" >&2; exit 1 ;;
  esac
  [ "${VERSION_A}" -lt "${VERSION_B}" ] || { echo "FAIL: version A (${VERSION_A}) is not below version B (${VERSION_B})" >&2; exit 1; }
  actual="$(aws lambda get-alias --function-name "${ALIAS_ARN%:*}" --name live --query '[FunctionVersion, Description]' --output text)" || return 1
  actual="${actual//$'\t'/ }"
  if [ "$1" = base ]; then
    expected="${VERSION_A} cdkd-v1"
    weight="$(aws lambda get-alias --function-name "${ALIAS_ARN%:*}" --name live --query "RoutingConfig.AdditionalVersionWeights.\"${VERSION_B}\"" --output text)" || return 1
    [ "${weight}" = 0.25 ] || { echo "FAIL: alias routes '${weight}' to version ${VERSION_B}, expected 0.25" >&2; exit 1; }
    concurrency="$(aws lambda get-provisioned-concurrency-config --function-name "${ALIAS_ARN%:*}" --qualifier live --query RequestedProvisionedConcurrentExecutions --output text)" || return 1
    [ "${concurrency}" = 1 ] || { echo "FAIL: alias provisioned concurrency is '${concurrency}', expected 1" >&2; exit 1; }
  else
    expected="${VERSION_B} cdkd-v2"
    weight="$(aws lambda get-alias --function-name "${ALIAS_ARN%:*}" --name live --query 'length(keys(RoutingConfig.AdditionalVersionWeights || `{}`))' --output text)" || return 1
    [ "${weight}" = 0 ] || { echo "FAIL: alias still routes to ${weight} other version(s) after RoutingConfig was removed" >&2; exit 1; }
    assert_gone "alias provisioned concurrency still set after it was removed" aws lambda get-provisioned-concurrency-config --function-name "${ALIAS_ARN%:*}" --qualifier live
  fi
  [ "${actual}" = "${expected}" ] || { echo "FAIL: alias ${ALIAS_ARN} reads '${actual}', expected '${expected}' (version description)" >&2; exit 1; }
  status="$(aws lambda invoke --function-name "${ALIAS_ARN}" --query '[StatusCode, FunctionError]' --output text "${ALIAS_OUT}")" || return 1
  [ "${status//$'\t'/ }" = "200 None" ] || { echo "FAIL: invoking alias ${ALIAS_ARN} answered '${status}'" >&2; cat "${ALIAS_OUT}" >&2; exit 1; }
  echo "    OK: versions ${VERSION_A} and ${VERSION_B} exist; alias live reads '${expected}' and answers an invoke"
}

# --- Phase 0: start the emulator ---------------------------------------------
echo "==> Phase 0: start AWS Emulator (${IMAGE}) on ${EMU}"
mkdir -p "${EMU_HOME}"
PUBLISH=(-p "127.0.0.1:${PORT}:${PORT}")
USER_ARGS=()
if [ "$(uname -s)" = "Linux" ]; then
  # docs/aws-emulator.md "Linux": cdkd local containers reach the emulator on
  # the Docker bridge gateway.
  GATEWAY="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')"
  PUBLISH+=(-p "${GATEWAY}:${PORT}:${PORT}")
  USER_ARGS=(--user "$(id -u):$(id -g)")
fi
docker run -d --rm --name "${CONTAINER}" --memory=2g --memory-swap=2g \
  "${USER_ARGS[@]+"${USER_ARGS[@]}"}" "${PUBLISH[@]}" \
  -e HOME="${HOME}" -v "${EMU_HOME}:${EMU_HOME}" \
  "${IMAGE}" -p "${PORT}" >/dev/null

HEALTHY=0
for _ in $(seq 1 60); do
  if [ -f "${RUN_DIR}/ca.pem" ] && curl -fsS --cacert "${RUN_DIR}/ca.pem" "${EMU}/__admin/health" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 1
done
if [ "${HEALTHY}" != 1 ]; then
  echo "FAIL: the emulator did not answer its health check within 60s" >&2
  docker logs "${CONTAINER}" 2>&1 | tail -20 >&2
  exit 1
fi
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
REGION="$(awk -F' *= *' '$1 == "region" { print $2; exit }' "${AWS_CONFIG_FILE}")"
REGION="${REGION:-us-east-1}"
STATE_BUCKET_EMU="cdkd-state-${ACCOUNT}"
STATE_PREFIX="cdkd/${STACK}/${REGION}/"
STATE_KEY="${STATE_PREFIX}state.json"
echo "    OK: emulator healthy (account ${ACCOUNT}, region ${REGION})"

# --- Phase 1: deploy into the empty emulator ---------------------------------
FORWARDER="$(node --input-type=module -e "import { LOOPBACK_FORWARDER_IMAGE } from 'cdk-local/internal'; console.log(LOOPBACK_FORWARDER_IMAGE)")"
if INSPECT_ERROR="$(docker image inspect "${FORWARDER}" 2>&1 >/dev/null)"; then
  if [ "${CDKD_TEST_COLD_FORWARDER:-0}" = 1 ]; then
    echo "FAIL: cold-cache run requested but the forwarder is already cached. Use a fresh Docker host." >&2
    exit 1
  fi
  echo "    Forwarder image already cached"
elif [[ "${INSPECT_ERROR}" == *"No such image"* ]]; then
  echo "    Forwarder image missing; deploy must fetch it"
else
  echo "FAIL: cannot check the forwarder image cache: ${INSPECT_ERROR}" >&2
  exit 1
fi
echo "==> Phase 1: deploy --aws-emulator (bootstraps the empty emulator)"
if ! node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}" >"${DEPLOY_LOG}" 2>&1; then
  echo "FAIL: deploy failed" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
strip_ansi "${DEPLOY_LOG}"
docker image inspect "${FORWARDER}" >/dev/null || { echo "FAIL: deploy did not prepare the forwarder image" >&2; exit 1; }
grep -q 'Deployment completed successfully' "${DEPLOY_LOG}" || { echo "FAIL: no deploy success line" >&2; tail -40 "${DEPLOY_LOG}" >&2; exit 1; }
for CR in BucketAutoDeleteObjectsCustomResource SiteCustomResource; do
  if ! grep -qE "Running custom resource ${CR}[0-9A-F]*'s function .* in the Lambda runtime image locally" "${DEPLOY_LOG}"; then
    echo "FAIL: deploy did not run custom resource ${CR} locally" >&2
    tail -40 "${DEPLOY_LOG}" >&2
    exit 1
  fi
done
TABLE="$(output_value "${DEPLOY_LOG}" TableName)"
BUCKET="$(output_value "${DEPLOY_LOG}" BucketName)"
[ -n "${TABLE}" ] && [ -n "${BUCKET}" ] || { echo "FAIL: TableName / BucketName outputs missing from the deploy log" >&2; exit 1; }
CLUSTER_GROUP="$(output_value "${DEPLOY_LOG}" ClusterParameterGroupName)"
INSTANCE_GROUP="$(output_value "${DEPLOY_LOG}" InstanceParameterGroupName)"
DB_CLUSTER="$(output_value "${DEPLOY_LOG}" DbClusterIdentifier)"
DB_INSTANCE="$(output_value "${DEPLOY_LOG}" DbInstanceIdentifier)"
DB_SECRET="$(output_value "${DEPLOY_LOG}" DbSecretArn)"
DOCDB_SECRET="$(output_value "${DEPLOY_LOG}" DocDbSecretArn)"
DOCDB_CLUSTER="$(output_value "${DEPLOY_LOG}" DocDbClusterIdentifier)"
ROTATED_SECRET="$(output_value "${DEPLOY_LOG}" RotatedSecretArn)"
ROTATION_FN="$(output_value "${DEPLOY_LOG}" RotationFnArn)"
VERSION_A_ARN="$(output_value "${DEPLOY_LOG}" VersionAArn)"
VERSION_B_ARN="$(output_value "${DEPLOY_LOG}" VersionBArn)"
ALIAS_ARN="$(output_value "${DEPLOY_LOG}" AliasArn)"
for V in "CLUSTER_GROUP=${CLUSTER_GROUP}" "INSTANCE_GROUP=${INSTANCE_GROUP}" "DB_CLUSTER=${DB_CLUSTER}" "DB_INSTANCE=${DB_INSTANCE}" "DB_SECRET=${DB_SECRET}" "DOCDB_SECRET=${DOCDB_SECRET}" "DOCDB_CLUSTER=${DOCDB_CLUSTER}" "ROTATED_SECRET=${ROTATED_SECRET}" "ROTATION_FN=${ROTATION_FN}" "VERSION_A_ARN=${VERSION_A_ARN}" "VERSION_B_ARN=${VERSION_B_ARN}" "ALIAS_ARN=${ALIAS_ARN}"; do
  case "${V#*=}" in
    '' | None) echo "FAIL: ${V%%=*} output missing from the deploy log" >&2; exit 1 ;;
  esac
done
assert_rds_parameter_groups 1
assert_secret_attachment cluster
assert_docdb_secret_attachment
assert_secret_rotation 'rate(10 days)' CdkdReadV1
# go-to-k/cdkd#8351: the pre-flight warning for a type the emulator stores without creating.
grep -qF "AWS Emulator's Cloud Control stores AWS::StepFunctions::Activity without creating it" "${DEPLOY_LOG}" \
  || { echo "FAIL: the deploy did not warn that the emulator stores the activity without creating it" >&2; grep -n 'Activity' "${DEPLOY_LOG}" >&2; exit 1; }
echo "    OK: the deploy warned about the activity the emulator does not create"
assert_lambda_alias base
# go-to-k/cdkd#8357: both types now go to their emulator providers, so the
# pre-flight warns about neither. The activity line above is the sentinel
# that the warning still prints.
if grep -qE "stores AWS::Lambda::(Version|Alias) without creating it" "${DEPLOY_LOG}"; then
  echo "FAIL: the deploy still warned that the emulator stores a Lambda version or alias without creating it" >&2
  grep -n 'AWS::Lambda::' "${DEPLOY_LOG}" >&2
  exit 1
fi
aws s3api head-object --bucket "${BUCKET}" --key index.html >/dev/null
INNER_TABLE="$(aws dynamodb list-tables --query "TableNames[?starts_with(@, '${STACK}-Inner')] | [0]" --output text)"
QUEUE_NAME="$(aws sqs list-queues --queue-name-prefix "${STACK}-Queue" --query 'QueueUrls[0]' --output text)"
QUEUE_NAME="${QUEUE_NAME##*/}"
API_ID="$(aws apigatewayv2 get-apis --query "Items[?Name=='HttpApi'].ApiId | [0]" --output text)"
for V in "INNER_TABLE=${INNER_TABLE}" "QUEUE_NAME=${QUEUE_NAME}" "API_ID=${API_ID}"; do
  case "${V#*=}" in
    '' | None) echo "FAIL: ${V%%=*} not found in the emulator after deploy" >&2; exit 1 ;;
  esac
done
aws s3api head-object --bucket "${STATE_BUCKET_EMU}" --key "${STATE_KEY}" >/dev/null
# go-to-k/cdkd#8366: the event bus Phase 4 renames.
BUS_A="${STACK}-bus-a"
BUS_B="${STACK}-bus-b"
aws events describe-event-bus --name "${BUS_A}" >/dev/null || { echo "FAIL: event bus ${BUS_A} not found in the emulator after deploy" >&2; exit 1; }
aws events describe-event-bus --name "${BUS_A}-follower" >/dev/null || { echo "FAIL: event bus ${BUS_A}-follower not found in the emulator after deploy" >&2; exit 1; }
echo "    OK: deployed; both custom resources ran locally; BucketDeployment file and state record present"

# --- Phase 1b: enforceSSL-only policies (go-to-k/cdkd#6636) --------------------
# A policy of only the enforceSSL Deny denies every request on the emulator, so
# cdkd sets none (the topic keeps its default). The DEPLOY_LOG is reused: the
# main stack's outputs were read above.
echo "==> Phase 1b: deploy ${SSL_STACK} (enforceSSL-only queue + event source mapping, topic, bucket)"
if ! node "${LOCAL_DIST}" deploy "${SSL_STACK}" --aws-emulator="${EMU}" >"${DEPLOY_LOG}" 2>&1; then
  echo "FAIL: deploy of ${SSL_STACK} failed" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
strip_ansi "${DEPLOY_LOG}"
SSL_QUEUE_URL="$(output_value "${DEPLOY_LOG}" SslQueueUrl "${SSL_STACK}")"
SSL_QUEUE_ARN="$(output_value "${DEPLOY_LOG}" SslQueueArn "${SSL_STACK}")"
SSL_TOPIC_ARN="$(output_value "${DEPLOY_LOG}" SslTopicArn "${SSL_STACK}")"
SSL_BUCKET="$(output_value "${DEPLOY_LOG}" SslBucketName "${SSL_STACK}")"
for V in "SSL_QUEUE_URL=${SSL_QUEUE_URL}" "SSL_QUEUE_ARN=${SSL_QUEUE_ARN}" "SSL_TOPIC_ARN=${SSL_TOPIC_ARN}" "SSL_BUCKET=${SSL_BUCKET}"; do
  [ -n "${V#*=}" ] || { echo "FAIL: ${V%%=*} output missing from the deploy log" >&2; exit 1; }
done
SSL_QUEUE_POLICY="$(aws sqs get-queue-attributes --queue-url "${SSL_QUEUE_URL}" --attribute-names Policy --query 'Attributes.Policy' --output text)"
case "${SSL_QUEUE_POLICY}" in
  '' | None) ;;
  *) echo "FAIL: enforceSSL-only queue still holds a policy: ${SSL_QUEUE_POLICY}" >&2; exit 1 ;;
esac
SSL_TOPIC_POLICY="$(aws sns get-topic-attributes --topic-arn "${SSL_TOPIC_ARN}" --query 'Attributes.Policy' --output text)"
if grep -qi 'SecureTransport' <<<"${SSL_TOPIC_POLICY}"; then
  echo "FAIL: enforceSSL-only topic still holds the SecureTransport Deny: ${SSL_TOPIC_POLICY}" >&2
  exit 1
fi
if ! gone_probe aws s3api get-bucket-policy --bucket "${SSL_BUCKET}"; then
  echo "FAIL: enforceSSL-only bucket ${SSL_BUCKET} still holds a policy" >&2
  exit 1
fi
ESM_COUNT="$(aws lambda list-event-source-mappings --event-source-arn "${SSL_QUEUE_ARN}" --query 'length(EventSourceMappings)' --output text)"
[ "${ESM_COUNT}" = "1" ] || { echo "FAIL: expected 1 event source mapping on ${SSL_QUEUE_ARN}, got ${ESM_COUNT}" >&2; exit 1; }
echo "    OK: enforceSSL-only queue / bucket hold no policy, the topic no SecureTransport Deny; the queue's event source mapping exists"

# --- Phase 2: local invoke --from-state ---------------------------------------
echo '{}' >"${EVENT_FILE}"
# cdkd local synthesizes the app itself, so the UPDATE phase's invoke needs
# CDKD_TEST_UPDATE=true too, or it runs the baseline template's env values.
invoke() { # usage: invoke <target> [update]; leaves the output in INVOKE_LOG
  local mode=false
  [ "${2:-}" = update ] && mode=true
  if ! CDKD_TEST_UPDATE="${mode}" node "${LOCAL_DIST}" local invoke "$1" --from-state --aws-emulator="${EMU}" --event "${EVENT_FILE}" >"${INVOKE_LOG}" 2>&1; then
    echo "FAIL: local invoke $1 failed" >&2
    tail -30 "${INVOKE_LOG}" >&2
    exit 1
  fi
  strip_ansi "${INVOKE_LOG}"
}
echo "==> Phase 2: local invoke --from-state --aws-emulator"
invoke "${STACK}/TableFn"
if ! grep -qF "{\"table\":\"${TABLE}\",\"stored\":\"v1\",\"version\":\"v1\"}" "${INVOKE_LOG}"; then
  echo "FAIL: TableFn did not write and read back v1 in ${TABLE}" >&2
  tail -30 "${INVOKE_LOG}" >&2
  exit 1
fi
STORED="$(aws dynamodb get-item --table-name "${TABLE}" --key '{"id":{"S":"k1"}}' --query 'Item.v.S' --output text)"
[ "${STORED}" = "v1" ] || { echo "FAIL: the emulator's table holds '${STORED}', expected v1" >&2; exit 1; }
invoke "${STACK}/Inner/TableFn"
if ! grep -qE '"stored":"nested","version":"nested"' "${INVOKE_LOG}"; then
  echo "FAIL: the nested stack's TableFn did not write and read back its item" >&2
  tail -30 "${INVOKE_LOG}" >&2
  exit 1
fi
echo "    OK: both functions reached the emulator's DynamoDB through --from-state names"

# The flag BEFORE the required target (go-to-k/cdkd#6382): the URL is optional,
# so the target is read as the URL. The run must refuse with the placement
# remedy, not commander's "missing required argument". "takes an http(s) URL"
# is the sentinel: present without the remedy means the wording drifted.
echo "==> Phase 2b: --aws-emulator before the target is refused with the placement remedy"
if node "${LOCAL_DIST}" local invoke --aws-emulator "${STACK}/TableFn" --event "${EVENT_FILE}" >"${INVOKE_LOG}" 2>&1; then
  echo "FAIL: local invoke --aws-emulator <target> succeeded; it must refuse the target as a URL" >&2
  tail -30 "${INVOKE_LOG}" >&2
  exit 1
fi
strip_ansi "${INVOKE_LOG}"
if grep -qF 'missing required argument' "${INVOKE_LOG}"; then
  echo "FAIL: the refusal is commander's missing-argument error, not the placement remedy" >&2
  tail -30 "${INVOKE_LOG}" >&2
  exit 1
fi
if ! grep -qF 'put --aws-emulator after the target, or write --aws-emulator=<url>' "${INVOKE_LOG}"; then
  if grep -qF 'takes an http(s) URL' "${INVOKE_LOG}"; then
    echo "FAIL: the refusal's wording drifted; update this check" >&2
  else
    echo "FAIL: local invoke --aws-emulator <target> did not print the placement remedy" >&2
  fi
  tail -30 "${INVOKE_LOG}" >&2
  exit 1
fi
if grep -qF 'Fatal error:' "${INVOKE_LOG}" || grep -qE '^[[:space:]]+at ' "${INVOKE_LOG}"; then
  echo "FAIL: the refusal surfaced as a Fatal error with a stack trace" >&2
  tail -30 "${INVOKE_LOG}" >&2
  exit 1
fi
echo "    OK: the misplaced flag is refused with the placement remedy"

# --- Phase 3: local start-api --from-state ------------------------------------
echo "==> Phase 3: local start-api --from-state --aws-emulator"
node "${LOCAL_DIST}" local start-api --stack "${STACK}" --from-state --aws-emulator="${EMU}" --port "${API_PORT}" >"${API_LOG}" 2>&1 &
API_PID=$!
READY=0
for _ in $(seq 1 120); do
  if grep -q "Server listening on http://127.0.0.1:${API_PORT}" "${API_LOG}"; then
    READY=1
    break
  fi
  kill -0 "${API_PID}" 2>/dev/null || break
  sleep 1
done
if [ "${READY}" != 1 ]; then
  echo "FAIL: start-api did not start listening" >&2
  tail -30 "${API_LOG}" >&2
  exit 1
fi
if ! RESP="$(curl -fsS -m 90 "http://127.0.0.1:${API_PORT}/send")"; then
  echo "FAIL: GET /send failed" >&2
  tail -30 "${API_LOG}" >&2
  exit 1
fi
if ! grep -qF '"via /send"' <<<"${RESP}"; then
  echo "FAIL: /send did not receive its own SQS message back (got: ${RESP})" >&2
  tail -30 "${API_LOG}" >&2
  exit 1
fi
stop_api
API_PID=""
echo "    OK: the route's SQS round trip stayed on the emulator"

# --- Phase 4: UPDATE in place -------------------------------------------------
echo "==> Phase 4: update deploy (GSI, memory, env value, RDS parameter groups)"
CREATED_BEFORE="$(aws dynamodb describe-table --table-name "${TABLE}" --query 'Table.CreationDateTime' --output text)"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}" >"${UPDATE_LOG}" 2>&1; then
  echo "FAIL: update deploy failed" >&2
  tail -40 "${UPDATE_LOG}" >&2
  exit 1
fi
strip_ansi "${UPDATE_LOG}"
grep -q 'Changes: 0 to create, [1-9][0-9]* to update, 0 to delete' "${UPDATE_LOG}" || { echo "FAIL: the update was not in place" >&2; grep 'Changes:' "${UPDATE_LOG}" >&2; exit 1; }
assert_rds_parameter_groups 0
assert_secret_attachment instance
assert_secret_rotation 'rate(20 days)' CdkdReadV2
assert_lambda_alias update
# go-to-k/cdkd#8366: `Name` is create-only and has no hand replacement rule,
# and the emulator's registry answers a stub schema for AWS::Events::EventBus,
# so only the committed snapshot makes the rename a replacement. Planned in
# place, the old bus stayed and no bus took the new name.
aws events describe-event-bus --name "${BUS_B}" >/dev/null || { echo "FAIL: the renamed event bus ${BUS_B} was not created: the rename was not planned as a replacement" >&2; grep -n 'RenamedBus' "${UPDATE_LOG}" >&2; exit 1; }
assert_gone "event bus ${BUS_A} still exists after its rename replaced it" aws events describe-event-bus --name "${BUS_A}"
# The follower's name is a GetAtt of the replaced bus: the diff's promoted
# reader reads the emulator's write-only answer from the snapshot.
aws events describe-event-bus --name "${BUS_B}-follower" >/dev/null || { echo "FAIL: the follower event bus ${BUS_B}-follower was not created: its GetAtt-driven rename was not a replacement" >&2; grep -n 'FollowerBus' "${UPDATE_LOG}" >&2; exit 1; }
assert_gone "event bus ${BUS_A}-follower still exists after its rename replaced it" aws events describe-event-bus --name "${BUS_A}-follower"
CREATED_AFTER="$(aws dynamodb describe-table --table-name "${TABLE}" --query 'Table.CreationDateTime' --output text)"
[ "${CREATED_BEFORE}" = "${CREATED_AFTER}" ] || { echo "FAIL: table was replaced (CreationDateTime ${CREATED_BEFORE} -> ${CREATED_AFTER})" >&2; exit 1; }
GSI="$(aws dynamodb describe-table --table-name "${TABLE}" --query 'Table.GlobalSecondaryIndexes[].IndexName' --output text)"
[ "${GSI}" = "byV" ] || { echo "FAIL: GSI byV missing after update (got '${GSI}')" >&2; exit 1; }
FN="$(aws lambda list-functions --query "Functions[?starts_with(FunctionName, '${STACK}-TableFn')].FunctionName" --output text)"
[ -n "${FN}" ] || { echo "FAIL: TableFn not found in the emulator" >&2; exit 1; }
MEM="$(aws lambda get-function-configuration --function-name "${FN}" --query MemorySize --output text)"
[ "${MEM}" = "256" ] || { echo "FAIL: TableFn MemorySize is ${MEM}, expected 256" >&2; exit 1; }
invoke "${STACK}/TableFn" update
if ! grep -qF "{\"table\":\"${TABLE}\",\"stored\":\"v2\",\"version\":\"v2\"}" "${INVOKE_LOG}"; then
  echo "FAIL: TableFn did not run with the updated VERSION v2" >&2
  tail -30 "${INVOKE_LOG}" >&2
  exit 1
fi
echo "    OK: updated in place; GSI + memory reached the emulator; local invoke sees v2; the renamed event bus was replaced"

# --- Phase 4b: export --dry-run without CDK bootstrap (go-to-k/cdkd#6410) -----
# The emulator starts without `cdk bootstrap`, so the stack's BootstrapVersion
# parameter names an SSM parameter that does not exist. CloudFormation would
# fail the IMPORT changeset on it; the preview must refuse it by name first.
echo "==> Phase 4b: export --dry-run refuses the missing BootstrapVersion SSM parameter"
BOOTSTRAP_PARAM="/cdk-bootstrap/hnb659fds/version"
assert_gone "SSM parameter ${BOOTSTRAP_PARAM} exists before the export preview" aws ssm get-parameter --name "${BOOTSTRAP_PARAM}"
if CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" export "${STACK}" --aws-emulator="${EMU}" --dry-run >"${EXPORT_LOG}" 2>&1; then
  echo "FAIL: export --dry-run passed with ${BOOTSTRAP_PARAM} missing" >&2
  tail -30 "${EXPORT_LOG}" >&2
  exit 1
fi
strip_ansi "${EXPORT_LOG}"
if ! grep -qF "'BootstrapVersion': SSM parameter ${BOOTSTRAP_PARAM} is created by 'cdk bootstrap'" "${EXPORT_LOG}"; then
  echo "FAIL: export --dry-run failed without naming ${BOOTSTRAP_PARAM}" >&2
  tail -30 "${EXPORT_LOG}" >&2
  exit 1
fi
aws ssm put-parameter --name "${BOOTSTRAP_PARAM}" --type String --value 30 >/dev/null
# The emulator's registry has no schema for several of the stack's types, so
# their identifiers come from cdkd's offline snapshot (go-to-k/cdkd#6411).
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" export "${STACK}" --aws-emulator="${EMU}" --dry-run >"${EXPORT_LOG}" 2>&1; then
  echo "FAIL: export --dry-run still failed after ${BOOTSTRAP_PARAM} was created" >&2
  tail -30 "${EXPORT_LOG}" >&2
  exit 1
fi
strip_ansi "${EXPORT_LOG}"
# The stack holds a NestedStack, so the preview plans a tree of changesets;
# it ends this way only when nothing blocked the export.
grep -qE -- '--dry-run: no CloudFormation changesets? will be created\.' "${EXPORT_LOG}" || { echo "FAIL: export --dry-run did not reach the end of its plan" >&2; tail -30 "${EXPORT_LOG}" >&2; exit 1; }
echo "    OK: the preview names the missing parameter, and plans the whole stack once it exists"

# --- Phase 4c: replay an update over an omitted Parameters map -------------------
echo "==> Phase 4c: restore retained and newly overridden RDS settings"
CDKD_TEST_UPDATE=true CDKD_TEST_GROUP_REPLAY=omit node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}"
assert_rds_parameter_groups 0
if CDKD_TEST_UPDATE=true CDKD_TEST_GROUP_REPLAY=fail node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}" --no-rollback >"${UPDATE_LOG}" 2>&1; then
  echo "FAIL: the instance with a missing parameter group deployed" >&2
  exit 1
fi
strip_ansi "${UPDATE_LOG}"
grep -q 'DBParameterGroupNotFoundFault' "${UPDATE_LOG}" || { echo "FAIL: deploy failed for an unexpected reason" >&2; tail -30 "${UPDATE_LOG}" >&2; exit 1; }
instance_setting() {
  aws rds describe-db-parameters --db-parameter-group-name "${INSTANCE_GROUP}" --source user \
    --query "Parameters[?ParameterName=='$1'].ParameterValue | [0]" --output text || return 1
}
retained=$(instance_setting rds.force_ssl) || exit 1
added=$(instance_setting log_min_duration_statement) || exit 1
[ "${retained}" = 1 ] || { echo "FAIL: retained setting never changed" >&2; exit 1; }
[ "${added}" = 200 ] || { echo "FAIL: new override never applied" >&2; exit 1; }
node "${LOCAL_DIST}" rollback "${STACK}" --aws-emulator="${EMU}" --force
assert_rds_parameter_groups 0
added=$(instance_setting log_min_duration_statement) || exit 1
[ "${added}" = None ] || { echo "FAIL: rollback retained the added override" >&2; exit 1; }
echo "    OK: rollback restored the retained value and reset the new override"

# --- Phase 4d: rename, then remove, the secret attachment (go-to-k/cdkd#8349) ---
# The renamed attachment is created before the old one is deleted, both on one
# secret: the old record's delete must leave the new one's keys.
echo "==> Phase 4d: rename, then remove, the secret attachment"
if ! CDKD_TEST_UPDATE=true CDKD_TEST_SECRET_ATTACHMENT=renamed node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}" >"${UPDATE_LOG}" 2>&1; then
  echo "FAIL: deploy renaming the secret attachment failed" >&2
  tail -30 "${UPDATE_LOG}" >&2
  exit 1
fi
assert_secret_attachment instance
if ! CDKD_TEST_UPDATE=true CDKD_TEST_SECRET_ATTACHMENT=removed node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}" >"${UPDATE_LOG}" 2>&1; then
  echo "FAIL: deploy removing the secret attachment failed" >&2
  tail -30 "${UPDATE_LOG}" >&2
  exit 1
fi
assert_secret_detached
assert_secret_rotation_removed
assert_gone "alias ${ALIAS_ARN} still exists after it was removed" aws lambda get-alias --function-name "${ALIAS_ARN%:*}" --name live
assert_gone "version ${VERSION_B_ARN} still exists after it was removed" aws lambda get-function-configuration --function-name "${VERSION_B_ARN}"
aws lambda get-function-configuration --function-name "${VERSION_A_ARN}" --query Version --output text >/dev/null
echo "    OK: removing the alias and version B deleted both; version A remains"

# --- Phase 5: destroy -----------------------------------------------------------
echo "==> Phase 5: destroy --aws-emulator"
if ! node "${LOCAL_DIST}" destroy "${STACK}" --aws-emulator="${EMU}" --force >"${DESTROY_LOG}" 2>&1; then
  echo "FAIL: destroy failed" >&2
  tail -40 "${DESTROY_LOG}" >&2
  exit 1
fi
strip_ansi "${DESTROY_LOG}"
for CR in BucketAutoDeleteObjectsCustomResource SiteCustomResource; do
  if ! grep -qE "Running custom resource ${CR}[0-9A-F]*'s function .* in the Lambda runtime image locally" "${DESTROY_LOG}"; then
    echo "FAIL: destroy did not run custom resource ${CR}'s Delete locally" >&2
    tail -40 "${DESTROY_LOG}" >&2
    exit 1
  fi
done
assert_gone "table ${TABLE} still exists after destroy" aws dynamodb describe-table --table-name "${TABLE}"
assert_gone "bucket ${BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${BUCKET}"
assert_gone "function ${FN} still exists after destroy" aws lambda get-function --function-name "${FN}"
assert_gone "nested table ${INNER_TABLE} still exists after destroy" aws dynamodb describe-table --table-name "${INNER_TABLE}"
assert_gone "queue ${QUEUE_NAME} still exists after destroy" aws sqs get-queue-url --queue-name "${QUEUE_NAME}"
assert_gone "HTTP API ${API_ID} still exists after destroy" aws apigatewayv2 get-api --api-id "${API_ID}"
assert_gone "cluster ${DB_CLUSTER} still exists after destroy" aws rds describe-db-clusters --db-cluster-identifier "${DB_CLUSTER}"
assert_gone "instance ${DB_INSTANCE} still exists after destroy" aws rds describe-db-instances --db-instance-identifier "${DB_INSTANCE}"
assert_gone "cluster parameter group ${CLUSTER_GROUP} still exists after destroy" aws rds describe-db-cluster-parameter-groups --db-cluster-parameter-group-name "${CLUSTER_GROUP}"
assert_gone "instance parameter group ${INSTANCE_GROUP} still exists after destroy" aws rds describe-db-parameter-groups --db-parameter-group-name "${INSTANCE_GROUP}"
assert_gone "secret ${DB_SECRET} still exists after destroy" aws secretsmanager describe-secret --secret-id "${DB_SECRET}"
assert_gone "secret ${DOCDB_SECRET} still exists after destroy" aws secretsmanager describe-secret --secret-id "${DOCDB_SECRET}"
assert_gone "secret ${ROTATED_SECRET} still exists after destroy" aws secretsmanager describe-secret --secret-id "${ROTATED_SECRET}"
assert_gone "DocumentDB cluster ${DOCDB_CLUSTER} still exists after destroy" aws docdb describe-db-clusters --db-cluster-identifier "${DOCDB_CLUSTER}"
assert_gone "version ${VERSION_A_ARN} still exists after destroy" aws lambda get-function-configuration --function-name "${VERSION_A_ARN}"
assert_gone "event bus ${BUS_B} still exists after destroy" aws events describe-event-bus --name "${BUS_B}"
assert_gone "event bus ${BUS_B}-follower still exists after destroy" aws events describe-event-bus --name "${BUS_B}-follower"
echo "==> Phase 5b: destroy --aws-emulator ${SSL_STACK}"
if ! node "${LOCAL_DIST}" destroy "${SSL_STACK}" --aws-emulator="${EMU}" --force >"${DESTROY_LOG}" 2>&1; then
  echo "FAIL: destroy of ${SSL_STACK} failed" >&2
  tail -40 "${DESTROY_LOG}" >&2
  exit 1
fi
assert_gone "enforceSSL-only queue ${SSL_QUEUE_URL} still exists after destroy" aws sqs get-queue-attributes --queue-url "${SSL_QUEUE_URL}" --attribute-names QueueArn
assert_gone "enforceSSL-only topic ${SSL_TOPIC_ARN} still exists after destroy" aws sns get-topic-attributes --topic-arn "${SSL_TOPIC_ARN}"
assert_gone "enforceSSL-only bucket ${SSL_BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${SSL_BUCKET}"
assert_gone "state file of ${SSL_STACK} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET_EMU}" --key "cdkd/${SSL_STACK}/${REGION}/state.json"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET_EMU}" --key "${STATE_KEY}"
LEFT="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET_EMU}" --prefix "cdkd/${STACK}" --query 'Contents[].Key' --output text)"
if grep -qE '(^|[[:space:]])[^[:space:]]*/state\.json' <<<"${LEFT}"; then
  echo "FAIL: a state record survived destroy (nested stack?): ${LEFT}" >&2
  exit 1
fi
echo "    OK: destroyed; Delete handlers ran locally; resources and state records gone"

# The RDS credential belongs to the main stack. The EXIT trap removes the
# emulator container and its entire in-memory state on every exit path.
s3_purge_prefix_versions "${STATE_BUCKET_EMU}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET_EMU}" "${STATE_PREFIX}" "emulator RDS fixture state teardown"

echo "[verify] PASS — --aws-emulator deploy, local invoke (incl. nested), start-api, in-place update and destroy all ran against AWS Emulator"
