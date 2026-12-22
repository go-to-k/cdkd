#!/usr/bin/env bash
# Nothing here may touch real AWS. Never evict a shared Docker image.

set -euo pipefail

# Only a not-found error means gone; the `aws` first-arg guard stops a shell "command not found"
# from passing as not-found.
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

# The script's own `aws` calls skip cdkd's env scrub: drop every identity source, endpoint
# override and region so none reaches real AWS.
unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
unset AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME
unset AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_AUTHORIZATION_TOKEN
unset AWS_REGION AWS_DEFAULT_REGION AWS_IGNORE_CONFIGURED_ENDPOINT_URLS
while IFS= read -r ENDPOINT_VAR; do
  unset "${ENDPOINT_VAR}"
done < <(env | sed -n 's/^\(AWS_ENDPOINT_URL[A-Z0-9_]*\)=.*/\1/p')
unset CDKD_AWS_EMULATOR CDKD_TEST_UPDATE CDKD_TEST_GROUP_REPLAY CDKD_TEST_SECRET_ATTACHMENT CDKD_ROLE_ARN CDKD_TEST_OIDC_CERT_ARN
OIDC_CERT_IMPORTED=""
# Dummy matching the DbPassword default in lib/; compare it, never print it.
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
DRIFT_LOG="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-drift.$$.log"
DRIFT_JSON="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-drift.$$.json"
OIDC_KEY="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-oidc.$$.key"
OIDC_CERT="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-oidc.$$.pem"
OIDC_ACTIONS="${TMPDIR:-/tmp}/cdkd-local-aws-emulator-oidc.$$.json"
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
  # Called under `set -e`: the status must not depend on the last probe.
  exit 0
) }

cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  cleanup_body
}
# Subshell body: a bare `set +eu` would leak into the script and turn every later check off.
cleanup_body() { (
  set +eu
  stop_api
  if [ -n "${OIDC_CERT_IMPORTED:-}" ]; then
    aws acm delete-certificate --certificate-arn "${OIDC_CERT_IMPORTED}" >/dev/null 2>&1
  fi
  docker rm -f "${CONTAINER}" >/dev/null 2>&1
  case "${PORT}" in
    [0-9]*)
      if [ -d "${RUN_DIR}" ]; then
        (cd "${EMU_HOME}" && rm -rf "./${PORT}")
      fi
      ;;
    *) echo "WARN: teardown sweep refused: PORT '${PORT}' is not a port number" >&2 ;;
  esac
  rm -f "${DEPLOY_LOG}" "${UPDATE_LOG}" "${DESTROY_LOG}" "${INVOKE_LOG}" "${API_LOG}" "${EXPORT_LOG}" "${DRIFT_LOG}" "${DRIFT_JSON}" "${OIDC_KEY}" "${OIDC_CERT}" "${OIDC_ACTIONS}" "${EVENT_FILE}" "${ALIAS_OUT}"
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

cleanup
CLEANED_UP=0

# cdkd colors its output even when redirected, so strip ANSI codes before grepping a log.
strip_ansi() { # usage: strip_ansi <file>
  perl -pi -e 's/\e\[[0-9;]*m//g' "$1"
}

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

# Never output the password, only whether it survived the merge.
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

assert_listener_rule() { # usage: assert_listener_rule <priority> <condition field> <condition value> <action type> <transform count> <tag value>
  local actual expected="$1 $2 $3 $4 $5"
  actual="$(aws elbv2 describe-rules --rule-arns "${LISTENER_RULE_ARN}" \
    --query 'Rules[0].[Priority, Conditions[0].Field, (Conditions[0].PathPatternConfig.Values || Conditions[0].HostHeaderConfig.Values)[0], Actions[0].Type, length(Transforms || `[]`)]' \
    --output text)" || return 1
  actual="${actual//$'\t'/ }"
  [ "${actual}" = "${expected}" ] || { echo "FAIL: listener rule ${LISTENER_RULE_ARN} reads '${actual}', expected '${expected}' (priority, condition, action, transform count)" >&2; exit 1; }
  if [ "$4" = forward ]; then
    actual="$(aws elbv2 describe-rules --rule-arns "${LISTENER_RULE_ARN}" --query 'Rules[0].Actions[0].TargetGroupArn' --output text)" || return 1
    [ "${actual}" = "${RULE_TARGET_GROUP}" ] || { echo "FAIL: listener rule forwards to '${actual}', expected ${RULE_TARGET_GROUP}" >&2; exit 1; }
  fi
  actual="$(aws elbv2 describe-tags --resource-arns "${LISTENER_RULE_ARN}" --query "TagDescriptions[0].Tags[?Key=='cdkd-rule'].Value | [0]" --output text)" || return 1
  [ "${actual}" = "$6" ] || { echo "FAIL: listener rule tag cdkd-rule reads '${actual}', expected '$6'" >&2; exit 1; }
  actual="$(aws elbv2 describe-rules --listener-arn "${RULE_LISTENER}" --query 'Rules[?IsDefault==`false`].RuleArn' --output text)" || return 1
  [ "${actual}" = "${LISTENER_RULE_ARN}" ] || { echo "FAIL: listener ${RULE_LISTENER} holds rules '${actual}', expected only ${LISTENER_RULE_ARN}" >&2; exit 1; }
  echo "    OK: the listener holds the rule at priority $1 with $2 $3, a $4 action, $5 transform(s) and tag $6"
}

assert_secret_rotation_removed() {
  local enabled policy
  enabled="$(aws secretsmanager describe-secret --secret-id "${ROTATED_SECRET}" --query RotationEnabled --output text)" || return 1
  [ "${enabled}" = False ] || { echo "FAIL: secret ${ROTATED_SECRET} RotationEnabled is '${enabled}' after the schedule was removed" >&2; exit 1; }
  policy="$(aws secretsmanager get-resource-policy --secret-id "${ROTATED_SECRET}" --query ResourcePolicy --output text)" || return 1
  [ "${policy}" = None ] || { echo "FAIL: secret ${ROTATED_SECRET} still holds a resource policy after it was removed" >&2; exit 1; }
  echo "    OK: removing the schedule and policy turned rotation off and deleted the policy"
}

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

echo "==> Phase 0: start AWS Emulator (${IMAGE}) on ${EMU}"
mkdir -p "${EMU_HOME}"
PUBLISH=(-p "127.0.0.1:${PORT}:${PORT}")
USER_ARGS=()
if [ "$(uname -s)" = "Linux" ]; then
  # On Linux, cdkd local containers reach the emulator on the Docker bridge gateway.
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
# Exported so every phase and `cdkd local` synth declares the same OIDC listener and rule.
openssl req -x509 -newkey rsa:2048 -nodes -keyout "${OIDC_KEY}" -out "${OIDC_CERT}" -days 2 -subj /CN=cdkd-oidc.example.com 2>/dev/null
CDKD_TEST_OIDC_CERT_ARN="$(aws acm import-certificate --certificate "fileb://${OIDC_CERT}" --private-key "fileb://${OIDC_KEY}" --query CertificateArn --output text)"
case "${CDKD_TEST_OIDC_CERT_ARN}" in arn:aws:acm:*:certificate/?*) ;; *) echo "FAIL: no certificate ARN from the emulator's ACM" >&2; exit 1 ;; esac
OIDC_CERT_IMPORTED="${CDKD_TEST_OIDC_CERT_ARN}"
export CDKD_TEST_OIDC_CERT_ARN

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
RULE_LISTENER="$(output_value "${DEPLOY_LOG}" RuleListenerArn)"
RULE_TARGET_GROUP="$(output_value "${DEPLOY_LOG}" RuleTargetGroupArn)"
LISTENER_RULE_ARN="$(output_value "${DEPLOY_LOG}" ListenerRuleArn)"
OIDC_RULE_ARN="$(output_value "${DEPLOY_LOG}" OidcRuleArn)"
OIDC_LISTENER_B="$(output_value "${DEPLOY_LOG}" OidcListenerBArn)"
KEEP_RULE_ARN="$(output_value "${DEPLOY_LOG}" KeepSecretRuleArn)"
OIDC_DEFAULT_LISTENER="$(output_value "${DEPLOY_LOG}" OidcDefaultListenerArn)"
for V in "CLUSTER_GROUP=${CLUSTER_GROUP}" "INSTANCE_GROUP=${INSTANCE_GROUP}" "DB_CLUSTER=${DB_CLUSTER}" "DB_INSTANCE=${DB_INSTANCE}" "DB_SECRET=${DB_SECRET}" "DOCDB_SECRET=${DOCDB_SECRET}" "DOCDB_CLUSTER=${DOCDB_CLUSTER}" "ROTATED_SECRET=${ROTATED_SECRET}" "ROTATION_FN=${ROTATION_FN}" "VERSION_A_ARN=${VERSION_A_ARN}" "VERSION_B_ARN=${VERSION_B_ARN}" "ALIAS_ARN=${ALIAS_ARN}" "RULE_LISTENER=${RULE_LISTENER}" "RULE_TARGET_GROUP=${RULE_TARGET_GROUP}" "LISTENER_RULE_ARN=${LISTENER_RULE_ARN}" "OIDC_RULE_ARN=${OIDC_RULE_ARN}" "OIDC_LISTENER_B=${OIDC_LISTENER_B}" "KEEP_RULE_ARN=${KEEP_RULE_ARN}" "OIDC_DEFAULT_LISTENER=${OIDC_DEFAULT_LISTENER}"; do
  case "${V#*=}" in
    '' | None) echo "FAIL: ${V%%=*} output missing from the deploy log" >&2; exit 1 ;;
  esac
done
assert_rds_parameter_groups 1
assert_secret_attachment cluster
assert_docdb_secret_attachment
assert_secret_rotation 'rate(10 days)' CdkdReadV1
grep -qF "AWS Emulator's Cloud Control stores AWS::StepFunctions::Activity without creating it" "${DEPLOY_LOG}" \
  || { echo "FAIL: the deploy did not warn that the emulator stores the activity without creating it" >&2; grep -n 'Activity' "${DEPLOY_LOG}" >&2; exit 1; }
echo "    OK: the deploy warned about the activity the emulator does not create"
assert_lambda_alias base
assert_listener_rule 10 path-pattern '/cdkd/*' forward 0 v1
if grep -qF 'AWS::ElasticLoadBalancingV2::ListenerRule' <(grep -F -- '--aws-emulator: ' "${DEPLOY_LOG}"); then
  echo "FAIL: the deploy still warned about AWS::ElasticLoadBalancingV2::ListenerRule on the emulator" >&2
  grep -n 'ListenerRule' "${DEPLOY_LOG}" >&2
  exit 1
fi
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
BUS_A="${STACK}-bus-a"
BUS_B="${STACK}-bus-b"
aws events describe-event-bus --name "${BUS_A}" >/dev/null || { echo "FAIL: event bus ${BUS_A} not found in the emulator after deploy" >&2; exit 1; }
aws events describe-event-bus --name "${BUS_A}-follower" >/dev/null || { echo "FAIL: event bus ${BUS_A}-follower not found in the emulator after deploy" >&2; exit 1; }
echo "    OK: deployed; both custom resources ran locally; BucketDeployment file and state record present"

# Reusing DEPLOY_LOG is safe only because the main stack's outputs were already read.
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

echo '{}' >"${EVENT_FILE}"
# cdkd local synthesizes the app itself: without CDKD_TEST_UPDATE=true after the update, it gets
# the baseline env values.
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
[ "$(output_value "${UPDATE_LOG}" ListenerRuleArn)" = "${LISTENER_RULE_ARN}" ] || { echo "FAIL: the listener rule was replaced, expected an in-place update of ${LISTENER_RULE_ARN}" >&2; grep -n 'ListenerRule' "${UPDATE_LOG}" >&2; exit 1; }
assert_listener_rule 20 host-header cdkd.example.com fixed-response 1 v2
drift_report() { # usage: drift_report; sets DRIFT_RC, leaves the report in DRIFT_JSON
  DRIFT_RC=0
  CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --aws-emulator="${EMU}" --json >"${DRIFT_JSON}" 2>"${DRIFT_LOG}" || DRIFT_RC=$?
  local expected
  # Check every report, nested stacks included: the exit code aggregates them all.
  expected="$(jq -r --arg stack "${STACK}" '
    if ([.[] | select(.stack == $stack)] | length) != 1 then error("no single report for the stack") else
    if any(.[]; ((.drifted | length) + (.deleted | length)) > 0) then "1"
    elif any(.[]; ((.notSupported | length) > 0) or any(.notCompared[];
      (.cause | IN("unresolvedToken", "noEchoParameter", "maskedEcho", "derivedSecret")) | not)) then "2"
    else "0" end end
  ' "${DRIFT_JSON}")" || { echo "FAIL: drift printed no readable report (exit ${DRIFT_RC})" >&2; tail -30 "${DRIFT_LOG}" >&2; exit 1; }
  [ "${DRIFT_RC}" = "${expected}" ] || { echo "FAIL: drift exited ${DRIFT_RC}, but its report implies ${expected}" >&2; jq -c '.' "${DRIFT_JSON}" >&2; tail -30 "${DRIFT_LOG}" >&2; exit 1; }
  if jq -e --arg stack "${STACK}" 'any(.[] | select(.stack == $stack) | .notCompared[]; .logicalId == "ListenerRule")' "${DRIFT_JSON}" >/dev/null; then
    echo "FAIL: drift did not compare the listener rule" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1
  fi
}
rule_in() { # usage: rule_in clean|drifted; exits 0 when ListenerRule is in that array of the report
  jq -e --arg stack "${STACK}" --arg bucket "$1" \
    'any(.[] | select(.stack == $stack) | .[$bucket][]; .logicalId == "ListenerRule")' "${DRIFT_JSON}" >/dev/null
}
drift_report
rule_in clean || { echo "FAIL: drift did not compare the listener rule clean right after its deploy" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1; }
aws elbv2 set-rule-priorities --rule-priorities "RuleArn=${LISTENER_RULE_ARN},Priority=33" >/dev/null
aws elbv2 modify-rule --rule-arn "${LISTENER_RULE_ARN}" --conditions 'Field=host-header,HostHeaderConfig={Values=[oob.example.com]}' >/dev/null
drift_report
rule_in drifted || { echo "FAIL: drift did not report the out-of-band change to the listener rule" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1; }
jq -e --arg stack "${STACK}" \
  'any(.[] | select(.stack == $stack) | .drifted[] | select(.logicalId == "ListenerRule") | .changes[]; .path == "Priority" and .awsValue == 33)' \
  "${DRIFT_JSON}" >/dev/null || { echo "FAIL: drift did not name the rule's new priority" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1; }
REVERT_RC=0
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --aws-emulator="${EMU}" --revert -y >"${DRIFT_LOG}" 2>&1 || REVERT_RC=$?
strip_ansi "${DRIFT_LOG}"
grep -qF '/ListenerRule (AWS::ElasticLoadBalancingV2::ListenerRule): reverted' "${DRIFT_LOG}" || { echo "FAIL: drift --revert did not revert the listener rule (exit ${REVERT_RC})" >&2; tail -30 "${DRIFT_LOG}" >&2; exit 1; }
case "${REVERT_RC}" in 0 | 2) ;; *) echo "FAIL: drift --revert exited ${REVERT_RC}" >&2; tail -30 "${DRIFT_LOG}" >&2; exit 1 ;; esac
assert_listener_rule 20 host-header cdkd.example.com fixed-response 1 v2
drift_report
rule_in clean || { echo "FAIL: drift did not compare the listener rule clean after --revert" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1; }
echo "    OK: drift compared the rule clean, reported the out-of-band change, and --revert restored it"
case "${OIDC_RULE_ARN}" in arn:aws:elasticloadbalancing:*:listener-rule/?*) ;; *) echo "FAIL: OidcRuleArn '${OIDC_RULE_ARN}' is not a listener rule ARN" >&2; exit 1 ;; esac
oidc_rule() { # prints the OIDC rule's priority and client id
  local out
  out="$(aws elbv2 describe-rules --rule-arns "${OIDC_RULE_ARN}" \
    --query 'Rules[0].[Priority, Actions[?Type==`authenticate-oidc`] | [0].AuthenticateOidcConfig.ClientId]' --output text)" || return 1
  printf '%s\n' "${out//$'\t'/ }"
}
[ "$(oidc_rule)" = "5 cdkd" ] || { echo "FAIL: the OIDC rule reads '$(oidc_rule)', expected '5 cdkd'" >&2; exit 1; }
oidc_actions() { # usage: oidc_actions <client id> <secret>; writes the rule's actions as modify-rule takes them
  jq -n --arg client "$1" --arg secret "$2" '[
    {Type: "authenticate-oidc", Order: 1, AuthenticateOidcConfig: {
      Issuer: "https://idp.example.com", AuthorizationEndpoint: "https://idp.example.com/authorize",
      TokenEndpoint: "https://idp.example.com/token", UserInfoEndpoint: "https://idp.example.com/userinfo",
      ClientId: $client, ClientSecret: $secret}},
    {Type: "fixed-response", Order: 2, FixedResponseConfig: {StatusCode: "200"}}]' >"${OIDC_ACTIONS}"
}
oidc_actions oob oob-dummy
aws elbv2 modify-rule --rule-arn "${OIDC_RULE_ARN}" --actions "file://${OIDC_ACTIONS}" >/dev/null
aws elbv2 set-rule-priorities --rule-priorities "RuleArn=${OIDC_RULE_ARN},Priority=6" >/dev/null
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET_EMU}/${STATE_KEY}" -)" || { echo "FAIL: cannot read ${STATE_KEY}" >&2; exit 1; }
jq -e '[.resources.OidcDefaultListener.observedProperties.DefaultActions[] | select(.Type == "authenticate-oidc") | .AuthenticateOidcConfig] as $o |
  ($o | length) == 1 and $o[0].ClientId == "cdkd" and ($o[0] | has("ClientSecret") | not)' <<<"${STATE_JSON}" >/dev/null \
  || { echo "FAIL: OidcDefaultListener's captured read-back lost its OIDC action or holds a client secret" >&2; jq -c '.resources.OidcDefaultListener.observedProperties' <<<"${STATE_JSON}" >&2; exit 1; }
oidc_listener() { # prints the OIDC default-action listener's port, client id and secret
  local out
  out="$(aws elbv2 describe-listeners --listener-arns "${OIDC_DEFAULT_LISTENER}" \
    --query 'Listeners[0].[Port, DefaultActions[?Type==`authenticate-oidc`] | [0].AuthenticateOidcConfig.ClientId, DefaultActions[?Type==`authenticate-oidc`] | [0].AuthenticateOidcConfig.ClientSecret]' --output text)" || return 1
  printf '%s\n' "${out//$'\t'/ }"
}
[ "$(oidc_listener)" = "9443 cdkd cdkd-emulator-listener-dummy" ] || { echo "FAIL: the OIDC listener reads '$(oidc_listener)', expected '9443 cdkd cdkd-emulator-listener-dummy'" >&2; exit 1; }
aws elbv2 modify-listener --listener-arn "${OIDC_DEFAULT_LISTENER}" --port 9444 >/dev/null
drift_report
jq -e --arg stack "${STACK}" 'any(.[] | select(.stack == $stack) | .drifted[]; .logicalId == "OidcDefaultListener")' "${DRIFT_JSON}" >/dev/null \
  || { echo "FAIL: drift did not report the OIDC listener's out-of-band port" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1; }
if grep -qF 'cdkd-emulator-listener-dummy' "${DRIFT_JSON}"; then
  echo "FAIL: drift printed the OIDC listener's client secret" >&2
  exit 1
fi
REVERT_RC=0
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --aws-emulator="${EMU}" --revert -y >"${DRIFT_LOG}" 2>&1 || REVERT_RC=$?
strip_ansi "${DRIFT_LOG}"
[ "${REVERT_RC}" != 0 ] || { echo "FAIL: drift --revert exited 0 over a refused OIDC rule" >&2; tail -30 "${DRIFT_LOG}" >&2; exit 1; }
grep -qF 'OidcRule: an authenticate-oidc action would be sent without its client secret, and cdkd cannot prove AWS Emulator still holds it' "${DRIFT_LOG}" \
  || { echo "FAIL: drift --revert did not refuse the OIDC rule's secret-less action" >&2; tail -30 "${DRIFT_LOG}" >&2; exit 1; }
[ "$(oidc_rule)" = "6 oob" ] || { echo "FAIL: the refused revert wrote to the OIDC rule: it reads '$(oidc_rule)', expected '6 oob'" >&2; exit 1; }
grep -qF 'OidcDefaultListener: an authenticate-oidc action would be sent without its client secret, and cdkd cannot prove AWS Emulator still holds it' "${DRIFT_LOG}" \
  || { echo "FAIL: drift --revert did not refuse the OIDC listener's port-only revert" >&2; tail -30 "${DRIFT_LOG}" >&2; exit 1; }
[ "$(oidc_listener)" = "9444 cdkd cdkd-emulator-listener-dummy" ] || { echo "FAIL: the refused revert wrote to the OIDC listener: it reads '$(oidc_listener)', expected '9444 cdkd cdkd-emulator-listener-dummy'" >&2; exit 1; }
if grep -qF 'cdkd-emulator-listener-dummy' "${DRIFT_LOG}"; then
  echo "FAIL: drift --revert printed the OIDC listener's client secret" >&2
  exit 1
fi
aws elbv2 modify-listener --listener-arn "${OIDC_DEFAULT_LISTENER}" --port 9443 >/dev/null
# Restore the rule but keep the out-of-band secret: Phase 4d checks the read-back captured into
# state does not hold it.
oidc_actions cdkd oob-dummy
aws elbv2 modify-rule --rule-arn "${OIDC_RULE_ARN}" --actions "file://${OIDC_ACTIONS}" >/dev/null
aws elbv2 set-rule-priorities --rule-priorities "RuleArn=${OIDC_RULE_ARN},Priority=5" >/dev/null
drift_report
jq -e --arg stack "${STACK}" 'any(.[] | select(.stack == $stack) | .clean[]; .logicalId == "OidcRule")' "${DRIFT_JSON}" >/dev/null \
  || { echo "FAIL: drift did not compare the restored OIDC rule clean" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1; }
jq -e --arg stack "${STACK}" 'any(.[] | select(.stack == $stack) | .clean[]; .logicalId == "OidcDefaultListener")' "${DRIFT_JSON}" >/dev/null \
  || { echo "FAIL: drift did not compare the restored OIDC listener clean" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1; }
echo "    OK: drift --revert refused the OIDC rule's and listener's secret-less actions and wrote nothing"
aws events describe-event-bus --name "${BUS_B}" >/dev/null || { echo "FAIL: the renamed event bus ${BUS_B} was not created: the rename was not planned as a replacement" >&2; grep -n 'RenamedBus' "${UPDATE_LOG}" >&2; exit 1; }
assert_gone "event bus ${BUS_A} still exists after its rename replaced it" aws events describe-event-bus --name "${BUS_A}"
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
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" export "${STACK}" --aws-emulator="${EMU}" --dry-run >"${EXPORT_LOG}" 2>&1; then
  echo "FAIL: export --dry-run still failed after ${BOOTSTRAP_PARAM} was created" >&2
  tail -30 "${EXPORT_LOG}" >&2
  exit 1
fi
strip_ansi "${EXPORT_LOG}"
grep -qE -- '--dry-run: no CloudFormation changesets? will be created\.' "${EXPORT_LOG}" || { echo "FAIL: export --dry-run did not reach the end of its plan" >&2; tail -30 "${EXPORT_LOG}" >&2; exit 1; }
echo "    OK: the preview names the missing parameter, and plans the whole stack once it exists"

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
assert_listener_rule 30 path-pattern '/flip/*' fixed-response 1 v2
keep_rules() { # usage: keep_rules <listener arn>; prints the rule ARNs at priority 7
  aws elbv2 describe-rules --listener-arn "$1" --query "Rules[?Priority=='7'].RuleArn" --output text || return 1
}
KEEP_NEW="$(keep_rules "${OIDC_LISTENER_B}")" || exit 1
case "${KEEP_NEW}" in arn:aws:elasticloadbalancing:*:listener-rule/?*) ;; *) echo "FAIL: the failing deploy did not create KeepSecretRule's new copy on ${OIDC_LISTENER_B} (got '${KEEP_NEW}')" >&2; exit 1 ;; esac
aws elbv2 delete-rule --rule-arn "${KEEP_RULE_ARN}"
ROLLBACK_LOG="${UPDATE_LOG}"
ROLLBACK_RC=0
node "${LOCAL_DIST}" rollback "${STACK}" --aws-emulator="${EMU}" --force >"${ROLLBACK_LOG}" 2>&1 || ROLLBACK_RC=$?
strip_ansi "${ROLLBACK_LOG}"
[ "${ROLLBACK_RC}" = 2 ] || { echo "FAIL: cdkd rollback exited ${ROLLBACK_RC}, expected 2 (KeepSecretRule refused, the rest reverted)" >&2; tail -30 "${ROLLBACK_LOG}" >&2; exit 1; }
grep -qF 'KeepSecretRule: an authenticate-oidc action would be sent without its client secret' "${ROLLBACK_LOG}" \
  || { echo "FAIL: the rollback did not refuse re-creating KeepSecretRule without its secret" >&2; tail -30 "${ROLLBACK_LOG}" >&2; exit 1; }
[ "$(keep_rules "${OIDC_LISTENER_B}")" = "${KEEP_NEW}" ] || { echo "FAIL: the refused rollback deleted KeepSecretRule's new copy ${KEEP_NEW}" >&2; exit 1; }
assert_gone "the refused rollback re-created KeepSecretRule's old copy ${KEEP_RULE_ARN}" aws elbv2 describe-rules --rule-arns "${KEEP_RULE_ARN}"
KEEP_OLD_LISTENER="${KEEP_RULE_ARN/:listener-rule\//:listener/}"
KEEP_OLD_LISTENER="${KEEP_OLD_LISTENER%/*}"
KEEP_ON_OLD="$(keep_rules "${KEEP_OLD_LISTENER}")" || exit 1
[ -z "${KEEP_ON_OLD}" ] || { echo "FAIL: the refused rollback re-created KeepSecretRule as ${KEEP_ON_OLD} on ${KEEP_OLD_LISTENER}" >&2; exit 1; }
ON_OLD="$(aws elbv2 describe-rules --listener-arn "${KEEP_OLD_LISTENER}" --query 'Rules[?IsDefault==`false`].RuleArn' --output text)" || exit 1
[ "${ON_OLD}" = "${OIDC_RULE_ARN}" ] || { echo "FAIL: ${KEEP_OLD_LISTENER} holds rules '${ON_OLD}', expected only OidcRule ${OIDC_RULE_ARN}" >&2; exit 1; }
echo "    OK: the rollback refused re-creating KeepSecretRule without its secret, and kept its new copy"
assert_listener_rule 20 host-header cdkd.example.com fixed-response 1 v2
assert_rds_parameter_groups 0
added=$(instance_setting log_min_duration_statement) || exit 1
[ "${added}" = None ] || { echo "FAIL: rollback retained the added override" >&2; exit 1; }
echo "    OK: rollback restored the retained value and reset the new override"

echo "==> Phase 4d: rename, then remove, the secret attachment"
if ! CDKD_TEST_UPDATE=true CDKD_TEST_SECRET_ATTACHMENT=renamed node "${LOCAL_DIST}" deploy "${STACK}" --aws-emulator="${EMU}" >"${UPDATE_LOG}" 2>&1; then
  echo "FAIL: deploy renaming the secret attachment failed" >&2
  tail -30 "${UPDATE_LOG}" >&2
  exit 1
fi
assert_secret_attachment instance
assert_listener_rule 20 host-header cdkd.example.com fixed-response 0 v2
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET_EMU}/${STATE_KEY}" -)" || { echo "FAIL: cannot read ${STATE_KEY}" >&2; exit 1; }
jq -e '.resources.OidcRule.observedProperties.Priority == 4' <<<"${STATE_JSON}" >/dev/null \
  || { echo "FAIL: no read-back of OidcRule at priority 4 was captured into state" >&2; jq -c '.resources.OidcRule' <<<"${STATE_JSON}" >&2; exit 1; }
if grep -qF 'oob-dummy' <<<"${STATE_JSON}"; then
  echo "FAIL: the state record holds the OIDC rule's out-of-band client secret" >&2
  exit 1
fi
jq -e '.resources.OidcRule as $r |
  ([$r.properties.Actions[] | select(.Type == "authenticate-oidc") | .AuthenticateOidcConfig.ClientId] == ["cdkd"]) and
  ([$r.observedProperties.Actions[] | select(.Type == "authenticate-oidc") | .AuthenticateOidcConfig] as $o |
    ($o | length) == 1 and $o[0].Issuer == "https://idp.example.com" and $o[0].ClientId == "cdkd" and ($o[0] | has("ClientSecret") | not))' \
  <<<"${STATE_JSON}" >/dev/null \
  || { echo "FAIL: OidcRule's record lost its OIDC action or recorded a client secret" >&2; jq -c '.resources.OidcRule' <<<"${STATE_JSON}" >&2; exit 1; }
LIVE_SECRET="$(aws elbv2 describe-rules --rule-arns "${OIDC_RULE_ARN}" \
  --query 'Rules[0].Actions[?Type==`authenticate-oidc`] | [0].AuthenticateOidcConfig.ClientSecret' --output text)" || exit 1
[ "${LIVE_SECRET}" = oob-dummy ] || { echo "FAIL: the live OIDC rule's secret changed (the out-of-band one is gone): cdkd wrote to it" >&2; exit 1; }
echo "    OK: the captured read-back of OidcRule holds its OIDC action and no client secret; the live secret is untouched"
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
assert_gone "listener rule ${LISTENER_RULE_ARN} still exists after it was removed" aws elbv2 describe-rules --rule-arns "${LISTENER_RULE_ARN}"
RULES_LEFT="$(aws elbv2 describe-rules --listener-arn "${RULE_LISTENER}" --query 'Rules[?IsDefault==`false`].RuleArn' --output text)"
[ -z "${RULES_LEFT}" ] || { echo "FAIL: listener ${RULE_LISTENER} still holds rules '${RULES_LEFT}' after the rule was removed" >&2; exit 1; }
echo "    OK: removing the listener rule deleted it; the listener keeps only its default rule"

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
assert_gone "listener ${RULE_LISTENER} still exists after destroy" aws elbv2 describe-listeners --listener-arns "${RULE_LISTENER}"
assert_gone "OIDC rule ${OIDC_RULE_ARN} still exists after destroy" aws elbv2 describe-rules --rule-arns "${OIDC_RULE_ARN}"
OIDC_LISTENER="${OIDC_RULE_ARN/:listener-rule\//:listener/}"
OIDC_LISTENER="${OIDC_LISTENER%/*}"
assert_gone "OIDC listener ${OIDC_LISTENER} still exists after destroy" aws elbv2 describe-listeners --listener-arns "${OIDC_LISTENER}"
assert_gone "OIDC listener ${OIDC_LISTENER_B} still exists after destroy" aws elbv2 describe-listeners --listener-arns "${OIDC_LISTENER_B}"
assert_gone "OIDC default-action listener ${OIDC_DEFAULT_LISTENER} still exists after destroy" aws elbv2 describe-listeners --listener-arns "${OIDC_DEFAULT_LISTENER}"
aws acm delete-certificate --certificate-arn "${CDKD_TEST_OIDC_CERT_ARN}"
assert_gone "imported certificate ${CDKD_TEST_OIDC_CERT_ARN} still exists after its delete" aws acm describe-certificate --certificate-arn "${CDKD_TEST_OIDC_CERT_ARN}"
RULE_LB="${RULE_LISTENER/:listener\//:loadbalancer/}"
RULE_LB="${RULE_LB%/*}"
assert_gone "load balancer ${RULE_LB} still exists after destroy" aws elbv2 describe-load-balancers --load-balancer-arns "${RULE_LB}"
assert_gone "target group ${RULE_TARGET_GROUP} still exists after destroy" aws elbv2 describe-target-groups --target-group-arns "${RULE_TARGET_GROUP}"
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

s3_purge_prefix_versions "${STATE_BUCKET_EMU}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET_EMU}" "${STATE_PREFIX}" "emulator RDS fixture state teardown"

echo "[verify] PASS — --aws-emulator deploy, local invoke (incl. nested), start-api, in-place update and destroy all ran against AWS Emulator"
