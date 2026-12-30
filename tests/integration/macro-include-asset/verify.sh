#!/usr/bin/env bash
# AWS::Include snippets that are file assets of the same app: diff and deploy must expand them
# although nothing has published them, and leave no temporary copy behind.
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
STACK="CdkdMacroIncludeAsset"
REPO_ROOT="$(git rev-parse --show-toplevel)"
CLI="node ${REPO_ROOT}/dist/cli.js"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
export CDKD_TEST_RUN="run$(date +%s)x${RANDOM}"
WORK="$(mktemp -d -t cdkd-macro-include.XXXXXX)"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET} run=${CDKD_TEST_RUN}"

cd "${REPO_ROOT}/tests/integration/macro-include-asset"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace
fi

cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  rm -rf "${WORK}" snippets.generated cdk.out
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# The names of the temporary uploads are in the --verbose log. A delete marker holds no content.
assert_no_upload_left() { # usage: assert_no_upload_left <log>
  local prefix left prefixes count
  prefixes="$(grep -oE 'cdkd-migrate-tmp/cdkd-macro-expand-[0-9a-f-]+-include-[0-9]+/' "$1" | sort -u || true)"
  count="$(grep -c . <<<"${prefixes}" || true)"
  # An expansion that AWS early validation rejects is retried with new copies.
  if [ "${count}" -lt 3 ]; then
    echo "FAIL: $1 names ${count} uploaded snippet(s), expected at least 3" >&2
    exit 1
  fi
  for prefix in ${prefixes}; do
    left="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "${prefix}" \
      --query 'length(Versions || `[]`)' --output text)" || return 1
    if [ "${left}" != "0" ]; then
      echo "FAIL: ${left} version(s) left under ${prefix}" >&2
      exit 1
    fi
  done
}

api_paths() {
  aws apigateway get-resources --rest-api-id "${API_ID}" --query 'items[].path' --output text | tr '\t' '\n' | sort | paste -sd, -
}
visibility() {
  aws sqs get-queue-attributes --queue-url "${QUEUE_URL}" --attribute-names VisibilityTimeout --query Attributes.VisibilityTimeout --output text
}
included_output() {
  aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/state.json" - | jq -r '.outputs.Included'
}
expect() { # usage: expect "<what>" <expected> <actual>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1: expected '$2', got '$3'" >&2
    exit 1
  fi
  echo "[verify]   ✓ $1: $3"
}

echo "[verify] step 1: diff before anything is published"
${CLI} diff "${STACK}" --recursive --state-bucket "${STATE_BUCKET}" --verbose > "${WORK}/diff.log" 2>&1 || {
  tail -20 "${WORK}/diff.log"
  exit 1
}
grep -qF "AWS::ApiGateway::RestApi" "${WORK}/diff.log" || { echo "FAIL: diff does not list the API" >&2; exit 1; }
assert_no_upload_left "${WORK}/diff.log"

echo "[verify] step 2: deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose > "${WORK}/deploy.log" 2>&1 || {
  tail -20 "${WORK}/deploy.log"
  exit 1
}
assert_no_upload_left "${WORK}/deploy.log"
STATE="$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/state.json" -)"
API_ID="$(jq -r '.resources[] | select(.resourceType == "AWS::ApiGateway::RestApi") | .physicalId' <<<"${STATE}")"
CHILD="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}~" \
  --query "Contents[?ends_with(Key, '/state.json')].Key" --output text)"
QUEUE_URL="$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD}" - | jq -r '.resources[] | select(.resourceType == "AWS::SQS::Queue") | .physicalId')"
expect "API paths" "/,/orders" "$(api_paths)"
expect "nested queue visibility timeout" "40" "$(visibility)"
expect "included output" "${CDKD_TEST_RUN}:/orders" "$(included_output)"

echo "[verify] step 3: deploy again after every snippet changed"
CDKD_TEST_UPDATE=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${WORK}/update.log" 2>&1 || {
  tail -20 "${WORK}/update.log"
  exit 1
}
expect "API paths" "/,/orders-v2" "$(api_paths)"
expect "nested queue visibility timeout" "50" "$(visibility)"
expect "included output" "${CDKD_TEST_RUN}:/orders-v2" "$(included_output)"

echo "[verify] step 4: destroy"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
assert_gone "API ${API_ID} still exists" aws apigateway get-rest-api --rest-api-id "${API_ID}"
# SQS can answer for a deleted queue for up to 60s.
for _ in $(seq 1 10); do
  if gone_probe aws sqs get-queue-attributes --queue-url "${QUEUE_URL}"; then
    break
  fi
  sleep 10
done
assert_gone "queue ${QUEUE_URL} still exists" aws sqs get-queue-attributes --queue-url "${QUEUE_URL}"
assert_gone "state of ${STACK} still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/state.json"

echo "[verify] PASS"
