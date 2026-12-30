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
cd "$(dirname "$0")"

STACK="CdkdSyntheticsCanaryExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CANARY="cdkd-integ-canary"
# Must start with CANARY so the cwsyn-${CANARY} sweeps cover it.
LCANARY="cdkd-integ-canary-l10"
BUCKET="$(echo "${STACK}" | tr '[:upper:]' '[:lower:]')-artifacts"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

sweep_canary_backend() {
  for fn in $(aws lambda list-functions --region "${REGION}" \
    --query "Functions[?starts_with(FunctionName,'cwsyn-${CANARY}')].FunctionName" --output text 2>/dev/null); do
    aws lambda delete-function --function-name "${fn}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for lg in $(aws logs describe-log-groups --region "${REGION}" \
    --log-group-name-prefix "/aws/lambda/cwsyn-${CANARY}" \
    --query "logGroups[].logGroupName" --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for layer in $(aws lambda list-layers --region "${REGION}" \
    --query "Layers[?starts_with(LayerName,'cwsyn-${CANARY}')].LayerName" --output text 2>/dev/null); do
    for v in $(aws lambda list-layer-versions --layer-name "${layer}" --region "${REGION}" \
      --query "LayerVersions[].Version" --output text 2>/dev/null); do
      aws lambda delete-layer-version --layer-name "${layer}" --version-number "${v}" --region "${REGION}" >/dev/null 2>&1 || true
    done
  done
}

# The multi-location arms. Each name is random and its canary carries this run's tag. Teardown
# deletes by name only while the canary still has the Id it first read there.
REPLICA_TAG=""
REPLICA_REGION=""
REPLICA_NAMES=()
REPLICA_IDS=()
REPLICA_ROLE_NAME=""
REPLICA_LOG=""
REPLICA_PID=""
DESTROY_LOG=""
replica_id() { # usage: replica_id <name> <region>; prints the Id of this run's canary
  local model primary=""
  # A replica has no tags: it is this run's when it shows the Id first read for its primary.
  if [ "$2" = "${REPLICA_REGION}" ]; then primary=$(known_replica_id "$1" "${REGION}"); fi
  model=$(aws synthetics get-canary --name "$1" --region "$2" --output json) || return 1
  jq -er --arg name "$1" --arg probe "${REPLICA_TAG}" --arg primary "${primary}" '
    .Canary | select(.Name == $name)
    | select(.Tags.Probe == $probe
        or ($primary != "" and .Id == $primary and .MultiLocationConfig.LocationType == "Replica"))
    | .Id | select(type == "string" and length > 0)' <<<"${model}"
}
known_replica_id() { # usage: known_replica_id <name> <region>; prints nothing when none was read
  local entry
  for entry in ${REPLICA_IDS[@]+"${REPLICA_IDS[@]}"}; do
    case "${entry}" in "$1 $2 "*) echo "${entry##* }"; return 0 ;; esac
  done
}
remember_replica_id() { # usage: remember_replica_id <name> <region>; keeps the first Id read, sets FOUND_ID
  FOUND_ID=$(replica_id "$1" "$2") || return 1
  local known
  known=$(known_replica_id "$1" "$2")
  if [ -z "${known}" ]; then
    REPLICA_IDS+=("$1 $2 ${FOUND_ID}")
  elif [ "${known}" != "${FOUND_ID}" ]; then
    echo "FAIL: $1 in $2 is now ${FOUND_ID}, not ${known}" >&2
    return 1
  fi
}
remove_canary_backend() { # usage: remove_canary_backend <name> <id> <region>; exact names only
  local backend="cwsyn-$1-$2" versions v
  if ! (gone_probe aws lambda get-function --function-name "${backend}" --region "$3"); then
    aws lambda delete-function --function-name "${backend}" --region "$3" >/dev/null || return 1
  fi
  versions=$(aws lambda list-layer-versions --layer-name "${backend}" --region "$3" \
    --query 'LayerVersions[].Version' --output text) || return 1
  for v in ${versions}; do
    aws lambda delete-layer-version --layer-name "${backend}" --version-number "${v}" --region "$3" || return 1
  done
}
remove_replica_canary() { # usage: remove_replica_canary <name> <region>
  local name="$1" region="$2" token id location
  if ! (gone_probe aws synthetics get-canary --name "${name}" --region "${region}"); then
    remember_replica_id "${name}" "${region}" || { echo "FAIL: cannot identify the test canary ${name} in ${region}, refusing teardown" >&2; return 1; }
    # DeleteCanary refuses a canary with working replicas; Cloud Control refuses one without a function.
    # One attempt each: the CLI must not send a delete by name again without a new check of the Id.
    if ! AWS_MAX_ATTEMPTS=1 aws synthetics delete-canary --name "${name}" --region "${region}" --delete-lambda >/dev/null 2>&1; then
      # The refusal can be a lost answer: go by name again only if the canary is still the same.
      if ! (gone_probe aws synthetics get-canary --name "${name}" --region "${region}"); then
        remember_replica_id "${name}" "${region}" || return 1
        token=$(AWS_MAX_ATTEMPTS=1 aws cloudcontrol delete-resource --type-name AWS::Synthetics::Canary --identifier "${name}" \
          --region "${region}" --query 'ProgressEvent.RequestToken' --output text) || return 1
        aws cloudcontrol wait resource-request-success --request-token "${token}" --region "${region}" || {
          aws cloudcontrol get-resource-request-status --request-token "${token}" --region "${region}" \
            --query 'ProgressEvent.[OperationStatus,ErrorCode,StatusMessage]' --output text >&2
          return 1
        }
      fi
    fi
    (wait_for_replica_removal "${name}" "${region}") || return 1
  fi
  id=$(known_replica_id "${name}" "${region}")
  [ -n "${id}" ] || return 0
  for location in "${REGION}" "${REPLICA_REGION}"; do
    remove_canary_backend "${name}" "${id}" "${location}" || return 1
  done
}
wait_for_replica_removal() { # usage: wait_for_replica_removal <name> <region>
  local i
  for ((i=0; i<30; i++)); do
    if gone_probe aws synthetics get-canary --name "$1" --region "$2"; then return 0; fi
    sleep 5
  done
  assert_gone "test canary $1 remains in $2" aws synthetics get-canary --name "$1" --region "$2"
}

check_replica_backend() { # usage: check_replica_backend <name> <region>; reports every kind of residue
  local name="$1" location="$2" left bad=0
  left=$(aws lambda list-functions --region "${location}" \
    --query "Functions[?starts_with(FunctionName,'cwsyn-${name}-')].FunctionName" --output text) || return 1
  [ -z "${left}" ] || { echo "FAIL: backing Lambda of ${name} in ${location}: ${left}" >&2; bad=1; }
  left=$(aws lambda list-layers --region "${location}" \
    --query "Layers[?starts_with(LayerName,'cwsyn-${name}-')].LayerName" --output text) || return 1
  [ -z "${left}" ] || { echo "FAIL: code layer of ${name} in ${location}: ${left}" >&2; bad=1; }
  left=$(aws logs describe-log-groups --region "${location}" \
    --log-group-name-prefix "/aws/lambda/cwsyn-${name}-" --query 'logGroups[].logGroupName' --output text) || return 1
  [ -z "${left}" ] || { echo "FAIL: log group of ${name} in ${location}: ${left}" >&2; bad=1; }
  return "${bad}"
}

assert_no_replica_canary() { # usage: assert_no_replica_canary <name>; checks both Regions before it fails
  local location bad=0
  for location in "${REGION}" "${REPLICA_REGION}"; do
    (wait_for_replica_removal "$1" "${location}") || bad=1
    check_replica_backend "$1" "${location}" || bad=1
  done
  [ "${bad}" = 0 ] || exit 1
}

remove_replica_role() {
  local model
  [ -n "${REPLICA_ROLE_NAME}" ] || return 0
  if gone_probe aws iam get-role --role-name "${REPLICA_ROLE_NAME}"; then return 0; fi
  model=$(aws iam get-role --role-name "${REPLICA_ROLE_NAME}" --output json) || return 1
  jq -e --arg marker "cdkd replica probe ${REPLICA_TAG}" '.Role.Description == $marker' <<<"${model}" >/dev/null || return 1
  aws iam delete-role --role-name "${REPLICA_ROLE_NAME}" || return 1
  assert_gone "test role remains after teardown" aws iam get-role --role-name "${REPLICA_ROLE_NAME}"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -n "${REPLICA_PID}" ]; then
    # SIGINT lets cdkd stop its work and release the lock; SIGTERM ends one that does not. A
    # terminal's Ctrl-C has reached cdkd already, and a second SIGINT would force it to quit.
    local i
    for ((i=0; i<10; i++)); do
      kill -0 "${REPLICA_PID}" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "${REPLICA_PID}" 2>/dev/null && ! grep -q "^Interrupted" "${REPLICA_LOG}"; then
      kill -INT "${REPLICA_PID}" 2>/dev/null
    fi
    for ((i=0; i<90; i++)); do
      kill -0 "${REPLICA_PID}" 2>/dev/null || break
      sleep 2
    done
    kill "${REPLICA_PID}" 2>/dev/null
    wait "${REPLICA_PID}" 2>/dev/null
    REPLICA_PID=""
  fi
  [ -z "${REPLICA_LOG}" ] || rm -f -- "${REPLICA_LOG}"
  [ -z "${DESTROY_LOG}" ] || rm -f -- "${DESTROY_LOG}"
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local name
  for name in ${REPLICA_NAMES[@]+"${REPLICA_NAMES[@]}"}; do
    remove_replica_canary "${name}" "${REGION}"
    remove_replica_canary "${name}" "${REPLICA_REGION}"
    (assert_no_replica_canary "${name}") || echo "FAIL: check ${name} in ${REGION} and ${REPLICA_REGION}" >&2
  done
  (remove_replica_role) || echo "FAIL: could not verify and remove ${REPLICA_ROLE_NAME}" >&2
  aws synthetics delete-canary --name "${CANARY}" --region "${REGION}" >/dev/null 2>&1 || true
  aws synthetics delete-canary --name "${LCANARY}" --region "${REGION}" --delete-lambda >/dev/null 2>&1 || true
  aws s3 rb "s3://${BUCKET}" --force >/dev/null 2>&1 || true
  sweep_canary_backend
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Deploy (base: rate(30 minutes))"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" \
  --query 'Canary.Status.State' --output text)
if [ "${STATE}" != "READY" ] && [ "${STATE}" != "STOPPED" ]; then
  echo "FAIL: canary state is '${STATE}', expected READY/STOPPED" >&2
  exit 1
fi
EXPR=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" \
  --query 'Canary.Schedule.Expression' --output text)
[ "${EXPR}" = "rate(30 minutes)" ] || { echo "FAIL: base schedule is '${EXPR}'" >&2; exit 1; }
echo "    OK: canary reached AWS (State: ${STATE}, Schedule: ${EXPR})"
BASE_LAYER=$(aws synthetics get-canary --name "${LCANARY}" --region "${REGION}" \
  --query 'Canary.Code.SourceLocationArn' --output text)
[ -n "${BASE_LAYER}" ] && [ "${BASE_LAYER}" != "None" ] \
  || { echo "FAIL: the puppeteer 10.0 canary has no Code.SourceLocationArn" >&2; exit 1; }

CANARY_ID=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" --query 'Canary.Id' --output text)
LCANARY_ID=$(aws synthetics get-canary --name "${LCANARY}" --region "${REGION}" --query 'Canary.Id' --output text)
[ -n "${CANARY_ID}" ] && [ -n "${LCANARY_ID}" ] || { echo "FAIL: could not read the canary Ids" >&2; exit 1; }
foreign_layers() {
  local layers
  layers=$(aws lambda list-layers --region "${REGION}" \
    --query "Layers[?starts_with(LayerName,'cwsyn-${CANARY}')].LayerName" --output text) || return 1
  for layer in ${layers}; do
    case "${layer}" in
      "cwsyn-${CANARY}-${CANARY_ID}" | "cwsyn-${LCANARY}-${LCANARY_ID}") ;;
      *) echo "${layer}" ;;
    esac
  done
}
FOREIGN=$(foreign_layers) || { echo "FAIL: could not list the cwsyn-* layers" >&2; exit 1; }
[ -z "${FOREIGN}" ] || { echo "FAIL: a failed attempt's code layer was left behind: ${FOREIGN}" >&2; exit 1; }
echo "    OK: every cwsyn-* layer belongs to a live canary (${CANARY_ID}, ${LCANARY_ID})"

echo "==> UPDATE (schedule -> rate(1 hour); the 10.0 canary's script -> 'ok-v2')"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

EXPR=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" \
  --query 'Canary.Schedule.Expression' --output text)
[ "${EXPR}" = "rate(1 hour)" ] || { echo "FAIL: updated schedule is '${EXPR}'" >&2; exit 1; }
echo "    OK: in-place UPDATE reached AWS (Schedule: ${EXPR})"
NEW_LAYER=$(aws synthetics get-canary --name "${LCANARY}" --region "${REGION}" \
  --query 'Canary.Code.SourceLocationArn' --output text)
[ "${NEW_LAYER}" != "${BASE_LAYER}" ] \
  || { echo "FAIL: script change published no new code layer (${NEW_LAYER})" >&2; exit 1; }
LAYER_URL=$(aws lambda get-layer-version-by-arn --arn "${NEW_LAYER}" --region "${REGION}" \
  --query 'Content.Location' --output text)
LAYER_ZIP="$(mktemp -d)/layer.zip"
curl -fsS -o "${LAYER_ZIP}" "${LAYER_URL}"
if ! unzip -p "${LAYER_ZIP}" | grep -q "ok-v2"; then
  rm -rf "$(dirname "${LAYER_ZIP}")"
  echo "FAIL: the canary's new code layer does not carry the updated script" >&2
  exit 1
fi
rm -rf "$(dirname "${LAYER_ZIP}")"
echo "    OK: script UPDATE reached AWS (code layer ${BASE_LAYER##*:} -> ${NEW_LAYER##*:})"

REPLICA_TAG="$(openssl rand -hex 16)"
REPLICA_REGION=us-west-2
if [ "${REGION}" = "${REPLICA_REGION}" ]; then REPLICA_REGION=us-east-1; fi
new_replica_name() { # sets REPLICA_NAME
  REPLICA_NAME="cdkd-r-$(openssl rand -hex 7)"
  local location
  for location in "${REGION}" "${REPLICA_REGION}"; do
    assert_gone "test name occupied in ${location}" aws synthetics get-canary --name "${REPLICA_NAME}" --region "${location}"
  done
  REPLICA_NAMES+=("${REPLICA_NAME}")
}
exec_replica_deploy() { # usage: exec_replica_deploy <mode>; replaces its shell, so $! is cdkd itself
  exec env CDKD_TEST_REPLICA_NAME="${REPLICA_NAME}" CDKD_TEST_REPLICA_TAG="${REPLICA_TAG}" CDKD_TEST_REPLICA_MODE="$1" \
    CDKD_TEST_REPLICA_REGION="${REPLICA_REGION}" CDKD_TEST_UPDATE=true \
    node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${REPLICA_LOG}" 2>&1
}
deploy_replica() { # usage: deploy_replica <mode>
  (exec_replica_deploy "$1")
}
REPLICA_LOG=$(mktemp)
REMOVED_LINE=""
log_count() { # usage: log_count <text>
  grep -Fc -- "$1" "${REPLICA_LOG}" || true
}
fail_replica() { # usage: fail_replica <message>
  tail -30 "${REPLICA_LOG}" >&2
  echo "FAIL: $1" >&2
  exit 1
}

create_holder() { # usage: create_holder <region>; another holder's canary under REPLICA_NAME, sets FOUND_ID
  local state token
  state=$(jq -nc --arg name "${REPLICA_NAME}" --arg role "${HOLDER_ROLE}" --arg s3 "s3://${BUCKET}/replica" --arg tag "${REPLICA_TAG}" '{
    Name: $name, ExecutionRoleArn: $role, ArtifactS3Location: $s3, RuntimeVersion: "syn-nodejs-puppeteer-19.1",
    Code: {Handler: "index.handler", Script: "exports.handler = async () => {};"}, Schedule: {Expression: "rate(1 hour)"},
    StartCanaryAfterCreation: false, ProvisionedResourceCleanup: "AUTOMATIC", Tags: [{Key: "Probe", Value: $tag}]}')
  token=$(aws cloudcontrol create-resource --type-name AWS::Synthetics::Canary --desired-state "${state}" \
    --region "$1" --query 'ProgressEvent.RequestToken' --output text)
  aws cloudcontrol wait resource-request-success --request-token "${token}" --region "$1"
  remember_replica_id "${REPLICA_NAME}" "$1"
}
HOLDER_ROLE=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" --query 'Canary.ExecutionRoleArn' --output text)

echo "==> #8375: a multi-location create that meets another holder's name leaves it alone"
new_replica_name
create_holder "${REGION}"
HOLDER_ID="${FOUND_ID}"
if deploy_replica held; then echo "FAIL: #8375 expected the taken name to be refused" >&2; exit 1; fi
grep -Fq 'already exists' "${REPLICA_LOG}" || fail_replica "#8375 did not meet the taken name"
if grep -Fq "shows this request's own failure" "${REPLICA_LOG}" ||
   [ "$(replica_id "${REPLICA_NAME}" "${REGION}")" != "${HOLDER_ID}" ]; then
  fail_replica "#8375 touched the canary another create made"
fi
remove_replica_canary "${REPLICA_NAME}" "${REGION}"
assert_no_replica_canary "${REPLICA_NAME}"
echo "    OK: the other holder's canary was left alone"

echo "==> #9837: another holder of the name in the replica Region stops the cleanup"
new_replica_name
create_holder "${REPLICA_REGION}"
HOLDER_ID="${FOUND_ID}"
if deploy_replica held; then echo "FAIL: #9837 expected the replica's taken name to be refused" >&2; exit 1; fi
grep -Fq "another canary has the name in ${REPLICA_REGION}" "${REPLICA_LOG}" ||
  fail_replica "#9837 did not see the holder in ${REPLICA_REGION}"
[ "$(replica_id "${REPLICA_NAME}" "${REPLICA_REGION}")" = "${HOLDER_ID}" ] ||
  fail_replica "#9837 touched the canary another create made in ${REPLICA_REGION}"
remember_replica_id "${REPLICA_NAME}" "${REGION}" || fail_replica "#9837 expected the failed canary to be kept"
grep -Fq "cdkd did not delete the multi-location canary ${REPLICA_NAME} (ID ${FOUND_ID}) that this request made" "${REPLICA_LOG}" ||
  fail_replica "#9837 did not name the canary it kept"
[ "$(log_count 'Create request submitted for ReplicaCanary')" = 1 ] || fail_replica "#9837 retried over a kept canary"
remove_replica_canary "${REPLICA_NAME}" "${REGION}"
[ "$(replica_id "${REPLICA_NAME}" "${REPLICA_REGION}")" = "${HOLDER_ID}" ] || fail_replica "the teardown touched the holder"
remove_replica_canary "${REPLICA_NAME}" "${REPLICA_REGION}"
assert_no_replica_canary "${REPLICA_NAME}"
echo "    OK: the holder kept its Id ${HOLDER_ID}, and cdkd named its own failed canary"

echo "==> #9837: a create that fails in the replica Region leaves nothing in either Region"
new_replica_name
REMOVED_LINE="Removed failed-create remnant ${REPLICA_NAME} for ReplicaCanary in every Region"
if deploy_replica broken; then echo "FAIL: #9837 expected the replica's security group to be refused" >&2; exit 1; fi
grep -Fq 'Replication failed: ' "${REPLICA_LOG}" || fail_replica "#9837 did not fail in the replica Region"
CREATES=$(log_count 'Create request submitted for ReplicaCanary')
REMOVALS=$(log_count "${REMOVED_LINE}")
if [ "${CREATES}" -lt 1 ] || [ "${REMOVALS}" != "${CREATES}" ]; then
  fail_replica "#9837 expected one removal per failed create, got ${REMOVALS} for ${CREATES}"
fi
assert_no_replica_canary "${REPLICA_NAME}"
echo "    OK: ${CREATES} failed canaries, with their replicas and functions, are gone"

echo "==> #9837: a multi-location canary and its new role deploy in one go"
# Lambda cannot use the role until this script corrects its trust, so the first create always fails.
new_replica_name
REMOVED_LINE="Removed failed-create remnant ${REPLICA_NAME} for ReplicaCanary in every Region"
REPLICA_ROLE_NAME="${REPLICA_NAME}-role"
assert_gone "test role already exists" aws iam get-role --role-name "${REPLICA_ROLE_NAME}"
exec_replica_deploy late-trust &
REPLICA_PID=$!
for ((i=0; i<150; i++)); do
  if grep -Fq "${REMOVED_LINE}" "${REPLICA_LOG}" || ! kill -0 "${REPLICA_PID}" 2>/dev/null; then break; fi
  sleep 2
done
grep -Fq "${REMOVED_LINE}" "${REPLICA_LOG}" || fail_replica "#9837 cdkd did not remove its first failed canary"
aws iam update-assume-role-policy --role-name "${REPLICA_ROLE_NAME}" --policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
REPLICA_RC=0
wait "${REPLICA_PID}" || REPLICA_RC=$?
REPLICA_PID=""
[ "${REPLICA_RC}" = 0 ] || fail_replica "#9837 the deploy did not recover"
CREATES=$(log_count 'Create request submitted for ReplicaCanary')
REMOVALS=$(log_count "${REMOVED_LINE}")
[ "${CREATES}" -ge 2 ] && [ "${REMOVALS}" = "$((CREATES - 1))" ] ||
  fail_replica "#9837 expected every failed create but the last to be removed, got ${REMOVALS} of ${CREATES}"
remember_replica_id "${REPLICA_NAME}" "${REGION}"
REPLICA_ID="${FOUND_ID}"
for location in "${REGION}" "${REPLICA_REGION}"; do
  LIVE=$(aws synthetics get-canary --name "${REPLICA_NAME}" --region "${location}" --query 'Canary.[Id,Status.State]' --output text)
  [ "${LIVE}" = "${REPLICA_ID}	READY" ] || { echo "FAIL: #9837 canary in ${location} is '${LIVE}'" >&2; exit 1; }
  LEFT=$(aws lambda list-functions --region "${location}" \
    --query "Functions[?starts_with(FunctionName,'cwsyn-${REPLICA_NAME}-')].FunctionName" --output text)
  [ "${LEFT}" = "cwsyn-${REPLICA_NAME}-${REPLICA_ID}" ] || { echo "FAIL: #9837 functions in ${location}: '${LEFT}'" >&2; exit 1; }
done
echo "    OK: create ${CREATES} is READY in ${REGION} and ${REPLICA_REGION}, with one function each"

echo "==> Destroy"
DESTROY_LOG="$(mktemp)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${DESTROY_LOG}" 2>&1 \
  || { cat "${DESTROY_LOG}"; echo "FAIL: destroy failed" >&2; exit 1; }
L10_LAYER="cwsyn-${LCANARY}-${LCANARY_ID}"
L10_LEFT="aws lambda delete-layer-version --layer-name ${L10_LAYER} --version-number ${BASE_LAYER##*:} --region ${REGION}"
grep -qF -- "${L10_LEFT}" "${DESTROY_LOG}" \
  || { cat "${DESTROY_LOG}"; echo "FAIL: #8232: the destroy did not name the kept layer version: ${L10_LEFT}" >&2; exit 1; }
grep -qF -- "--version-number ${NEW_LAYER##*:} " "${DESTROY_LOG}" \
  && { cat "${DESTROY_LOG}"; echo "FAIL: #8232: the destroy named the deleted current layer version" >&2; exit 1; }
# shellcheck disable=SC2086 # cdkd's printed command, unquoted words
${L10_LEFT} >/dev/null
L10_VERSIONS=$(aws lambda list-layer-versions --layer-name "${L10_LAYER}" --region "${REGION}" \
  --query 'length(LayerVersions)' --output text)
[ "${L10_VERSIONS}" = "0" ] || { echo "FAIL: #8232: ${L10_VERSIONS} layer versions remain after the printed delete" >&2; exit 1; }
echo "    OK: destroy named the kept layer version ${BASE_LAYER##*:}; its printed command deleted it (#8232)"

assert_no_replica_canary "${REPLICA_NAME}"
assert_gone "test role remains after destroy" aws iam get-role --role-name "${REPLICA_ROLE_NAME}"
echo "    OK: the multi-location canary is gone in both Regions (#9837)"

assert_gone "canary still exists after destroy" aws synthetics get-canary --name "${CANARY}" --region "${REGION}"
assert_gone "puppeteer 10.0 canary still exists after destroy" aws synthetics get-canary --name "${LCANARY}" --region "${REGION}"
echo "    OK: canaries gone"
LEFT=$(aws lambda list-functions --region "${REGION}" \
  --query "Functions[?starts_with(FunctionName,'cwsyn-${CANARY}')].FunctionName" --output text)
[ -n "${LEFT}" ] && { echo "FAIL: backing lambda remains: ${LEFT}" >&2; exit 1; }
echo "    OK: no cwsyn-* backing lambda remains"
FOREIGN=$(foreign_layers) || { echo "FAIL: could not list the cwsyn-* layers" >&2; exit 1; }
[ -z "${FOREIGN}" ] || { echo "FAIL: a failed attempt's code layer was left behind: ${FOREIGN}" >&2; exit 1; }
echo "    OK: no cwsyn-* layer of a failed attempt remains"
assert_gone "artifacts bucket remains" aws s3api head-bucket --bucket "${BUCKET}"
echo "    OK: artifacts bucket gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> synthetics-canary test passed"
