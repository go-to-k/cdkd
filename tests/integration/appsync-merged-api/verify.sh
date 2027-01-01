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

STACK="CdkdAppsyncMergedApiExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t cdkd-appsync-merged.XXXXXX)"
# Until the deploy starts, cleanup must touch nothing: any state is someone else's.
DEPLOY_STARTED=0

cleanup() {
  echo "==> Cleanup: dropping this run's state + AWS resources"
  set +eu
  rm -f "${DEPLOY_LOG}"
  if [ "${DEPLOY_STARTED}" = "1" ] && [ -n "${STATE_BUCKET:-}" ]; then
    if node "${LOCAL_DIST}" state destroy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}"; then
      aws s3 rm "s3://${STATE_BUCKET:-}/${STATE_KEY}" >/dev/null 2>&1 || true
      aws s3 rm "s3://${STATE_BUCKET:-}/${LOCK_KEY}" >/dev/null 2>&1 || true
    fi
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "==> Installing fixture deps"
  npm install
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}"; then
  echo "FAIL: pre-flight: state ${STATE_KEY} already exists (another run, or a leftover); destroy it before running this fixture" >&2
  exit 1
fi

read_state() { # $1 = jq filter
  aws s3 cp "s3://${STATE_BUCKET:-}/${STATE_KEY}" - --region "${REGION}" | jq -r "$1"
}

# A replay deletes the failed association first, so exactly two prove none was left behind.
assert_merged() { # $1 = expected sorted comma-separated descriptions
  local ids id status descriptions=""
  ids="$(aws appsync list-source-api-associations --api-id "${MERGED_ID}" --region "${REGION}" \
    --query 'sourceApiAssociationSummaries[].associationId' --output json | jq -r '.[]')" || return 1
  if [ "$(wc -l <<<"${ids}" | tr -d ' ')" != "2" ]; then
    echo "FAIL: merged API ${MERGED_ID} has associations '${ids}', expected 2" >&2
    exit 1
  fi
  while IFS= read -r id || [ -n "${id}" ]; do
    status=""
    for _ in $(seq 1 24); do
      status="$(aws appsync get-source-api-association --merged-api-identifier "${MERGED_ID}" --association-id "${id}" \
        --region "${REGION}" --query sourceApiAssociation.sourceApiAssociationStatus --output text)" || return 1
      if [ "${status}" = "MERGE_SUCCESS" ]; then break; fi
      sleep 5
    done
    if [ "${status}" != "MERGE_SUCCESS" ]; then
      echo "FAIL: association ${id} is ${status}, expected MERGE_SUCCESS" >&2
      exit 1
    fi
    descriptions+="$(aws appsync get-source-api-association --merged-api-identifier "${MERGED_ID}" --association-id "${id}" \
      --region "${REGION}" --query sourceApiAssociation.description --output text)"$'\n' || return 1
  done <<<"${ids}"
  descriptions="$(grep -v '^$' <<<"${descriptions}" | LC_ALL=C sort | paste -sd, -)"
  if [ "${descriptions}" != "$1" ]; then
    echo "FAIL: association descriptions '${descriptions}', expected '$1'" >&2
    exit 1
  fi
  echo "    OK: two associations merged (${descriptions})"
}

# The merged API answers with both sources' fields only when both merges reached its schema.
assert_query() { # $1 = query fields; a field that never merged answers with an error
  local url key answer=""
  url="$(aws appsync get-graphql-api --api-id "${MERGED_ID}" --region "${REGION}" --query graphqlApi.uris.GRAPHQL --output text)" || return 1
  key="$(aws appsync list-api-keys --api-id "${MERGED_ID}" --region "${REGION}" --query 'apiKeys[0].id' --output text)" || return 1
  for _ in $(seq 1 24); do
    answer="$(curl -s -m 10 -H "x-api-key: ${key}" -H 'content-type: application/json' \
      --data-raw "{\"query\":\"{ $1 }\"}" "${url}" || true)"
    if [ "$(jq -r 'if .errors then "error" else [.data.book, .data.author] | join(",") end' <<<"${answer}" 2>/dev/null)" = "book-ok,author-ok" ]; then
      echo "    OK: the merged API answers { $1 }"
      return 0
    fi
    sleep 5
  done
  echo "FAIL: the merged API answered: ${answer}" >&2
  exit 1
}

echo "==> Phase 1: deploy the merged API, its role and its associations together"
DEPLOY_STARTED=1
if ! env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose 2>&1 | tee "${DEPLOY_LOG}"; then
  echo "FAIL: phase 1: the deploy failed; 'did not stabilize' means the retry for go-to-k/cdkd#9946 did not cover it" >&2
  exit 1
fi
# The race is intermittent, so the retry count is a report, not an assertion.
RETRIED="$(grep -cE 'Retrying Merged[A-Za-z]+Association[A-Za-z0-9]* in .*did not stabilize' "${DEPLOY_LOG}" || true)"
echo "    association retries: ${RETRIED}"
MERGED_ID="$(read_state .outputs.MergedApiId)"
ROLE_NAME="$(read_state '.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role") | .value.physicalId')"
SOURCE_IDS="$(aws appsync list-source-api-associations --api-id "${MERGED_ID}" --region "${REGION}" \
  --query 'sourceApiAssociationSummaries[].sourceApiId' --output json | jq -r '.[]')"
assert_merged "None,books"
assert_query "book author"

echo "==> Phase 2: change one source's schema and its association"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
assert_merged "None,books two"
assert_query "book author isbn"

echo "==> Phase 3: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
assert_gone "merged API ${MERGED_ID} still exists after destroy" aws appsync get-graphql-api --api-id "${MERGED_ID}" --region "${REGION}"
while IFS= read -r api || [ -n "${api}" ]; do
  assert_gone "source API ${api} still exists after destroy" aws appsync get-graphql-api --api-id "${api}" --region "${REGION}"
done <<<"${SOURCE_IDS}"
assert_gone "role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DEPLOY_LOG}"
echo "[verify] PASS — appsync-merged-api (both sources merged on the first deploy, updated, destroyed)"
