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

. ../s3-versions.sh

STACK="CdkdRefreshObservedDeclaredDrift"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK_DIR=""

run_drift() { # usage: run_drift <json file>
  local rc
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --json >"$1" 2>"$1.err"
  rc=$?
  set -e
  echo "${rc}"
}

drifted_paths() { # usage: drifted_paths <json file>
  jq -er '[.[] | .drifted[]? | .logicalId as $id | .changes[]? | "\($id).\(.path)"] | sort | join(" ")' "$1"
}

assert_drift() { # usage: assert_drift "<phase>" "<expected rc>" "<expected paths>"
  local file="${WORK_DIR}/drift-$(tr -c 'a-zA-Z0-9' '-' <<<"$1").json" rc paths
  rc="$(run_drift "${file}")"
  paths="$(drifted_paths "${file}")" || {
    echo "FAIL: $1: drift --json is not readable (rc ${rc})" >&2
    cat "${file}" "${file}.err" >&2
    exit 1
  }
  if [ "${rc}" != "$2" ] || [ "${paths}" != "$3" ]; then
    echo "FAIL: $1: drift exited ${rc} naming [${paths}]; expected exit $2 naming [$3]" >&2
    cat "${file}.err" >&2
    exit 1
  fi
  echo "    $1: drift exit ${rc} [${paths}]"
}

refresh() { # usage: refresh "<phase>"
  local rc=0
  node "${LOCAL_DIST}" state refresh-observed "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --yes >"${WORK_DIR}/refresh.txt" 2>&1 || rc=$?
  if [ "${rc}" != "0" ]; then
    echo "FAIL: $1: state refresh-observed exited ${rc}" >&2
    tail -20 "${WORK_DIR}/refresh.txt" >&2
    exit 1
  fi
}

visibility_timeout() {
  aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" \
    --attribute-names VisibilityTimeout --query Attributes.VisibilityTimeout --output text
}

filter_pattern() {
  aws logs describe-metric-filters --region "${REGION}" --log-group-name "${LOG_GROUP}" \
    --query 'metricFilters[0].filterPattern' --output text
}

put_filter_pattern() { # usage: put_filter_pattern <pattern>
  aws logs put-metric-filter --region "${REGION}" --log-group-name "${LOG_GROUP}" \
    --filter-name "${FILTER_NAME}" --filter-pattern "$1" \
    --metric-transformations metricNamespace=CdkdRefreshObservedDeclaredDrift,metricName=Errors,metricValue=1
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  if [ -n "${WORK_DIR:-}" ]; then rm -rf "${WORK_DIR}"; fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup
WORK_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy without snapshots"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --no-capture-observed-state --yes
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK_DIR}/state.json" >/dev/null
SNAPSHOTS="$(jq '[.resources[] | select(has("observedProperties"))] | length' "${WORK_DIR}/state.json")"
if [ "${SNAPSHOTS}" != "0" ]; then
  echo "FAIL: Phase 1 premise: ${SNAPSHOTS} records hold a snapshot" >&2
  exit 1
fi
QUEUE_URL="$(jq -er '.resources.Queue.physicalId' "${WORK_DIR}/state.json")"
LOG_GROUP="$(jq -er '.resources.Logs.physicalId' "${WORK_DIR}/state.json")"
FILTER_ROUTE="$(jq -er '.resources.Filter.provisionedBy' "${WORK_DIR}/state.json")"
QUEUE_ROUTE="$(jq -er '.resources.Queue.provisionedBy' "${WORK_DIR}/state.json")"
if [ "${FILTER_ROUTE}" != "cc-api" ] || [ "${QUEUE_ROUTE}" != "sdk" ]; then
  echo "FAIL: Phase 1 premise: Filter on ${FILTER_ROUTE} (want cc-api), Queue on ${QUEUE_ROUTE} (want sdk)" >&2
  exit 1
fi
FILTER_NAME="$(aws logs describe-metric-filters --region "${REGION}" --log-group-name "${LOG_GROUP}" \
  --query 'metricFilters[0].filterName' --output text)"
assert_drift "Phase 1" 0 ""

echo "==> Phase 2: change a declared property of each out of band"
aws sqs set-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" --attributes VisibilityTimeout=90
put_filter_pattern WARN
assert_drift "Phase 2" 1 "Filter.FilterPattern Queue.VisibilityTimeout"

echo "==> Phase 3: refresh-observed keeps both changes visible (#9580)"
refresh "Phase 3"
assert_drift "Phase 3" 1 "Filter.FilterPattern Queue.VisibilityTimeout"

echo "==> Phase 4: --revert puts both back"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
if [ "$(visibility_timeout)" != "45" ] || [ "$(filter_pattern)" != "ERROR" ]; then
  echo "FAIL: Phase 4: AWS holds VisibilityTimeout $(visibility_timeout), pattern $(filter_pattern) after --revert" >&2
  exit 1
fi
assert_drift "Phase 4" 0 ""

echo "==> Phase 5: with a baseline recorded, a refresh still keeps a declared change"
refresh "Phase 5a"
aws sqs set-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" --attributes VisibilityTimeout=120
refresh "Phase 5b"
assert_drift "Phase 5" 1 "Queue.VisibilityTimeout"

echo "==> Phase 6: an undeclared property changed out of band becomes the new baseline"
aws sqs set-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}" --attributes VisibilityTimeout=45,DelaySeconds=5
assert_drift "Phase 6a" 1 "Queue.DelaySeconds"
refresh "Phase 6b"
assert_drift "Phase 6b" 0 ""

echo "==> Phase 7: a declared property set again after --accept took its removal (#9582)"
FN_NAME="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -er '.resources.Fn.physicalId')"
reserved() {
  aws lambda get-function --region "${REGION}" --function-name "${FN_NAME}" \
    --query 'Concurrency.ReservedConcurrentExecutions' --output text
}
aws lambda delete-function-concurrency --region "${REGION}" --function-name "${FN_NAME}"
assert_drift "Phase 7a" 1 "Fn.ReservedConcurrentExecutions"
node "${LOCAL_DIST}" drift "${STACK}" --accept --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
assert_drift "Phase 7b" 0 ""
aws lambda put-function-concurrency --region "${REGION}" --function-name "${FN_NAME}" \
  --reserved-concurrent-executions 2 >/dev/null
assert_drift "Phase 7c" 1 "Fn.ReservedConcurrentExecutions"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
if [ "$(reserved)" != "None" ]; then
  echo "FAIL: Phase 7d: reserved concurrency is $(reserved) after --revert (want none, as accepted)" >&2
  exit 1
fi
assert_drift "Phase 7d" 0 ""

echo "==> Phase 8: a plain variable beside a secret stays reported after a refresh (#9581)"
ENV_FN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -er '.resources.EnvFn.physicalId')"
SECRET_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -er '.resources.DbSecret.physicalId')"
SECRET_VALUE="$(aws secretsmanager get-secret-value --region "${REGION}" --secret-id "${SECRET_ID}" \
  --query SecretString --output text)"
aws lambda get-function-configuration --region "${REGION}" --function-name "${ENV_FN}" \
  --query Environment --output json | jq -c '.Variables.LOG_LEVEL = "debug"' >"${WORK_DIR}/env.json"
aws lambda update-function-configuration --region "${REGION}" --function-name "${ENV_FN}" \
  --environment "file://${WORK_DIR}/env.json" >/dev/null
rm -f "${WORK_DIR}/env.json"
aws lambda wait function-updated-v2 --region "${REGION}" --function-name "${ENV_FN}"
assert_drift "Phase 8a" 1 "EnvFn.Environment.Variables.LOG_LEVEL"
refresh "Phase 8b"
assert_drift "Phase 8b" 1 "EnvFn.Environment.Variables.LOG_LEVEL"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK_DIR}/state8.json" >/dev/null
if grep -qF "${SECRET_VALUE}" "${WORK_DIR}/state8.json"; then
  echo "FAIL: Phase 8b: the state record holds the secret's value in plaintext" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
LOG_LEVEL="$(aws lambda get-function-configuration --region "${REGION}" --function-name "${ENV_FN}" \
  --query Environment.Variables.LOG_LEVEL --output text)"
if [ "${LOG_LEVEL}" != "info" ]; then
  echo "FAIL: Phase 8c: LOG_LEVEL is ${LOG_LEVEL} after --revert (want info)" >&2
  exit 1
fi
assert_drift "Phase 8c" 0 ""

echo "==> Phase 9: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
# A force-deleted secret is still described for a few seconds.
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  gone_probe aws secretsmanager describe-secret --region "${REGION}" --secret-id "${SECRET_ID}" && break
  sleep 5
done
assert_gone "secret still exists after destroy" aws secretsmanager describe-secret --region "${REGION}" --secret-id "${SECRET_ID}"
assert_gone "function ${ENV_FN} still exists after destroy" aws lambda get-function --region "${REGION}" --function-name "${ENV_FN}"
assert_gone "function ${FN_NAME} still exists after destroy" aws lambda get-function --region "${REGION}" --function-name "${FN_NAME}"
assert_gone "queue still exists after destroy" aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QUEUE_URL}"
assert_gone "log group ${LOG_GROUP} still exists after destroy" aws logs list-tags-for-resource --region "${REGION}" \
  --resource-arn "arn:aws:logs:${REGION}:$(aws sts get-caller-identity --query Account --output text):log-group:${LOG_GROUP}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    resources and state gone"

trap - EXIT INT TERM
rm -rf "${WORK_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "refresh-observed-declared-drift state teardown"
echo "[verify] PASS — state refresh-observed keeps a declared property changed outside cdkd in the baseline on the SDK and Cloud Control routes, a recorded baseline included, and still takes AWS at an undeclared one (issue #9580), and reports a declared property set again after --accept took its removal (issue #9582), and keeps a plain variable beside a secret reported without storing the secret (issue #9581), all 9 phases passed"
