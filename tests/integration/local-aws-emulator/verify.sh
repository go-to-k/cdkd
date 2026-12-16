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
#      The listener holds one rule at priority 10 with a path condition, and
#      the deploy did not warn about the rule type (go-to-k/cdkd#8391).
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
#      concurrency removed (go-to-k/cdkd#8357), and the listener rule moved
#      in place to priority 20 with a host condition, a fixed response, a URL
#      rewrite and tag v2; `cdkd drift` then reads it clean, reports an
#      out-of-band priority and condition change, and `drift --revert`
#      restores both (go-to-k/cdkd#8391).
#      Assert the table was updated in place (CreationDateTime unchanged), the
#      GSI and memory reached the emulator, and a local invoke sees the new
#      env value.
#   4b. `cdkd export --dry-run --aws-emulator` refuses the stack while the
#      emulator has no `cdk bootstrap` SSM parameter, naming it
#      (go-to-k/cdkd#6410), and plans every resource once the parameter exists,
#      types the emulator's registry lacks included (go-to-k/cdkd#6411).
#   4c. A deploy that fails after updating an RDS parameter group and the
#      listener rule (priority 30, /flip/*), then `cdkd rollback`, which
#      restores both (go-to-k/cdkd#8391 for the rule).
#   4d. Rename the secret attachment (the old record's delete keeps the new
#      one's keys; the same step drops the rule's URL rewrite, a reset), then
#      remove it (only the credentials remain)
#      (go-to-k/cdkd#8349); the same step removes the rotation schedule and
#      the resource policy, which turns rotation off and deletes the policy
#      (go-to-k/cdkd#8351), and removes the alias and the second version,
#      which deletes both from the emulator (go-to-k/cdkd#8357), and removes
#      the listener rule, which leaves the listener only its default rule
#      (go-to-k/cdkd#8391).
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
unset CDKD_AWS_EMULATOR CDKD_TEST_UPDATE CDKD_TEST_GROUP_REPLAY CDKD_TEST_SECRET_ATTACHMENT CDKD_ROLE_ARN CDKD_TEST_OIDC_CERT_ARN
# The certificate THIS run imported, the only one its cleanup deletes.
OIDC_CERT_IMPORTED=""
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
  # The OIDC listener's imported certificate, should a failed run leave it.
  if [ -n "${OIDC_CERT_IMPORTED:-}" ]; then
    aws acm delete-certificate --certificate-arn "${OIDC_CERT_IMPORTED}" >/dev/null 2>&1
  fi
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

# go-to-k/cdkd#8391: the stack's one listener rule, as the emulator's ELBv2 API reads it.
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
# go-to-k/cdkd#8391: the HTTPS listener of the stack's OIDC rule needs a
# certificate; a self-signed one imported into the emulator, exported so every
# phase (and every `cdkd local` synth) declares the same listener and rule.
openssl req -x509 -newkey rsa:2048 -nodes -keyout "${OIDC_KEY}" -out "${OIDC_CERT}" -days 2 -subj /CN=cdkd-oidc.example.com 2>/dev/null
CDKD_TEST_OIDC_CERT_ARN="$(aws acm import-certificate --certificate "fileb://${OIDC_CERT}" --private-key "fileb://${OIDC_KEY}" --query CertificateArn --output text)"
case "${CDKD_TEST_OIDC_CERT_ARN}" in arn:aws:acm:*:certificate/?*) ;; *) echo "FAIL: no certificate ARN from the emulator's ACM" >&2; exit 1 ;; esac
OIDC_CERT_IMPORTED="${CDKD_TEST_OIDC_CERT_ARN}"
export CDKD_TEST_OIDC_CERT_ARN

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
# go-to-k/cdkd#8351: the pre-flight warning for a type the emulator stores without creating.
grep -qF "AWS Emulator's Cloud Control stores AWS::StepFunctions::Activity without creating it" "${DEPLOY_LOG}" \
  || { echo "FAIL: the deploy did not warn that the emulator stores the activity without creating it" >&2; grep -n 'Activity' "${DEPLOY_LOG}" >&2; exit 1; }
echo "    OK: the deploy warned about the activity the emulator does not create"
assert_lambda_alias base
assert_listener_rule 10 path-pattern '/cdkd/*' forward 0 v1
# go-to-k/cdkd#8391: the rule now goes to its emulator provider, so neither
# pre-flight line names its type. The activity line above is the sentinel
# that the warning still prints.
if grep -qF 'AWS::ElasticLoadBalancingV2::ListenerRule' <(grep -F -- '--aws-emulator: ' "${DEPLOY_LOG}"); then
  echo "FAIL: the deploy still warned about AWS::ElasticLoadBalancingV2::ListenerRule on the emulator" >&2
  grep -n 'ListenerRule' "${DEPLOY_LOG}" >&2
  exit 1
fi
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
# In place: the same rule ARN, at its new priority and condition.
[ "$(output_value "${UPDATE_LOG}" ListenerRuleArn)" = "${LISTENER_RULE_ARN}" ] || { echo "FAIL: the listener rule was replaced, expected an in-place update of ${LISTENER_RULE_ARN}" >&2; grep -n 'ListenerRule' "${UPDATE_LOG}" >&2; exit 1; }
assert_listener_rule 20 host-header cdkd.example.com fixed-response 1 v2
# go-to-k/cdkd#8391: `cdkd drift --json` COMPARES the rule and finds it clean
# (its logical id in `clean`, which holds only compared-and-matched records,
# and never in `notCompared`), reports an out-of-band priority and condition
# change, and `drift --revert` restores both, after which the rule is
# compared clean again. Each run's exit code must be the one its report
# implies (src/cli/commands/drift/outcome.ts `outcomeExitSignal`): 1 with
# anything drifted or deleted; else 2 with anything not supported or not
# compared for a cause other than unresolvedToken, noEchoParameter,
# maskedEcho or derivedSecret; else 0. A crash prints no report, so the parse
# fails.
drift_report() { # usage: drift_report; sets DRIFT_RC, leaves the report in DRIFT_JSON
  DRIFT_RC=0
  CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --aws-emulator="${EMU}" --json >"${DRIFT_JSON}" 2>"${DRIFT_LOG}" || DRIFT_RC=$?
  local expected
  # Across EVERY report the run printed (the nested Inner stack's too): the
  # exit code aggregates them all.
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
# go-to-k/cdkd#8391: the OIDC rule's client secret is write-only, so a revert
# of an out-of-band change to its action would send the action without it,
# which the emulator accepts while leaving the secret empty. cdkd refuses that
# revert before any write: the rule keeps the out-of-band priority and client.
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
# go-to-k/cdkd#8399: the OIDC default-action listener's deploy captured its
# read-back with no client secret, and drift compared it clean (the arm
# above); now an out-of-band PORT-only change, which the revert would send
# with the whole default action.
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
# Put the rule back as deployed, so the stack is clean for the later phases,
# but keep the out-of-band secret: the renamed step's update captures the
# rule's read-back into state, which must not hold it (Phase 4d).
oidc_actions cdkd oob-dummy
aws elbv2 modify-rule --rule-arn "${OIDC_RULE_ARN}" --actions "file://${OIDC_ACTIONS}" >/dev/null
aws elbv2 set-rule-priorities --rule-priorities "RuleArn=${OIDC_RULE_ARN},Priority=5" >/dev/null
drift_report
jq -e --arg stack "${STACK}" 'any(.[] | select(.stack == $stack) | .clean[]; .logicalId == "OidcRule")' "${DRIFT_JSON}" >/dev/null \
  || { echo "FAIL: drift did not compare the restored OIDC rule clean" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1; }
jq -e --arg stack "${STACK}" 'any(.[] | select(.stack == $stack) | .clean[]; .logicalId == "OidcDefaultListener")' "${DRIFT_JSON}" >/dev/null \
  || { echo "FAIL: drift did not compare the restored OIDC listener clean" >&2; jq -c '.' "${DRIFT_JSON}" >&2; exit 1; }
echo "    OK: drift --revert refused the OIDC rule's and listener's secret-less actions and wrote nothing"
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
# go-to-k/cdkd#8391: the failing deploy flipped the rule before it failed.
assert_listener_rule 30 path-pattern '/flip/*' fixed-response 1 v2
# ...and moved KeepSecretRule to the second listener (a replacement: the new
# copy created, the old one kept until the deploy succeeds). Deleting the old
# copy out of band makes the rollback re-create it from its record, whose
# OIDC action keeps the existing secret and carries none: cdkd refuses that
# re-create before any write, leaving the new copy in place.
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
# ...nor under another ARN: the old listener holds no rule at priority 7, and
# no rule but OidcRule.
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
# go-to-k/cdkd#8391: the renamed step drops the rule's transform, which resets it.
assert_listener_rule 20 host-header cdkd.example.com fixed-response 0 v2
# The same step moves OidcRule to priority 4 (no action sent), after which
# its read-back is captured into state while the rule holds the out-of-band
# secret the OIDC arm left: the write-only secret must not be in the record.
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET_EMU}/${STATE_KEY}" -)" || { echo "FAIL: cannot read ${STATE_KEY}" >&2; exit 1; }
jq -e '.resources.OidcRule.observedProperties.Priority == 4' <<<"${STATE_JSON}" >/dev/null \
  || { echo "FAIL: no read-back of OidcRule at priority 4 was captured into state" >&2; jq -c '.resources.OidcRule' <<<"${STATE_JSON}" >&2; exit 1; }
if grep -qF 'oob-dummy' <<<"${STATE_JSON}"; then
  echo "FAIL: the state record holds the OIDC rule's out-of-band client secret" >&2
  exit 1
fi
# The record keeps the action itself, declared and read back, with no secret in
# the read-back; and cdkd wrote no secret to AWS: the live rule (whose secret
# the emulator returns) still holds the out-of-band one.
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
assert_gone "listener ${RULE_LISTENER} still exists after destroy" aws elbv2 describe-listeners --listener-arns "${RULE_LISTENER}"
assert_gone "OIDC rule ${OIDC_RULE_ARN} still exists after destroy" aws elbv2 describe-rules --rule-arns "${OIDC_RULE_ARN}"
# The rule ARN without its last segment, as a listener ARN.
OIDC_LISTENER="${OIDC_RULE_ARN/:listener-rule\//:listener/}"
OIDC_LISTENER="${OIDC_LISTENER%/*}"
assert_gone "OIDC listener ${OIDC_LISTENER} still exists after destroy" aws elbv2 describe-listeners --listener-arns "${OIDC_LISTENER}"
assert_gone "OIDC listener ${OIDC_LISTENER_B} still exists after destroy" aws elbv2 describe-listeners --listener-arns "${OIDC_LISTENER_B}"
assert_gone "OIDC default-action listener ${OIDC_DEFAULT_LISTENER} still exists after destroy" aws elbv2 describe-listeners --listener-arns "${OIDC_DEFAULT_LISTENER}"
aws acm delete-certificate --certificate-arn "${CDKD_TEST_OIDC_CERT_ARN}"
assert_gone "imported certificate ${CDKD_TEST_OIDC_CERT_ARN} still exists after its delete" aws acm describe-certificate --certificate-arn "${CDKD_TEST_OIDC_CERT_ARN}"
# The listener ARN without its last segment, as a load balancer ARN.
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

# The RDS credential belongs to the main stack. The EXIT trap removes the
# emulator container and its entire in-memory state on every exit path.
s3_purge_prefix_versions "${STATE_BUCKET_EMU}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET_EMU}" "${STATE_PREFIX}" "emulator RDS fixture state teardown"

echo "[verify] PASS — --aws-emulator deploy, local invoke (incl. nested), start-api, in-place update and destroy all ran against AWS Emulator"
