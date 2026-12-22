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
STACK="CdkdCcServiceTagsExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="cdkd-tags-${CDKD_TEST_RUN_ID}"
STATE_PREFIX="cdkd-8873-${CDKD_TEST_RUN_ID}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
LOCK_KEY="${STATE_PREFIX}/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="${STATE_PREFIX}/${STACK}/${REGION}/rollback-journal.json"
ENDPOINT_TYPE=AWS::CertificateManager::AcmeEndpoint
PROVIDER_TYPE=AWS::CredentialBroker::CredentialProvider
POOL_TYPE=AWS::CredentialBroker::CredentialProviderPool
ENVIRONMENT_TYPE=AWS::Assurance::Environment
echo "==> Run ${NAME}"

state() { # logical id
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce --arg id "$1" '.resources[$id]'
}
assert_no_state() {
  local key
  for key in "${STATE_KEY}" "${LOCK_KEY}" "${JOURNAL_KEY}"; do
    assert_gone "${key} exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  done
}
model() { # type, identifier
  aws cloudcontrol get-resource --type-name "$1" --identifier "$2" --region "${REGION}" \
    --query ResourceDescription.Properties --output text
}
# Delete what this run created and the state does not hold: matched by the run's own name, or, for
# the endpoint, which has none, by the run's tag.
sweep() { # type, jq condition on the model
  local id
  for id in $(aws cloudcontrol list-resources --type-name "$1" --region "${REGION}" --output json |
    jq -r '.ResourceDescriptions[].Identifier'); do
    if model "$1" "${id}" | jq -e --arg n "${NAME}" --arg r "${CDKD_TEST_RUN_ID}" "$2" >/dev/null 2>&1; then
      echo "sweeping ${1}" >&2
      aws cloudcontrol delete-resource --type-name "$1" --identifier "${id}" --region "${REGION}" >/dev/null
    fi
  done
}
STARTED=false
cleanup() { (
  set +eu
  if [ "${STARTED}" = true ]; then
    case "${CDKD_TEST_RUN_ID}" in
      ????????????????) ;;
      *) echo "WARN: teardown sweep refused for '${CDKD_TEST_RUN_ID}'" >&2; return 1 ;;
    esac
    # A first deploy can fail with only some resources recorded, so destroy if state records any.
    if aws s3 cp "s3://${STATE_BUCKET:-}/${STATE_KEY}" - --region "${REGION}" |
      jq -e '(.resources // {}) | length > 0' >/dev/null; then
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
        --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
    fi
    sweep "${ENDPOINT_TYPE}" 'any(.Tags[]?; .Key == "Dropped" and .Value == $r)'
    sweep "${ENVIRONMENT_TYPE}" '.EnvironmentName == $n'
    sweep "${PROVIDER_TYPE}" '.Name == $n'
    sweep "${POOL_TYPE}" '.Name == $n'
  fi
) }
# EXIT owns teardown, even on interruption; the signal handler only reports it.
interrupted() { echo "Interrupted, cleaning up ${NAME}" >&2; }
trap cleanup EXIT
trap '(exit 130); interrupted; exit 130' INT
trap '(exit 143); interrupted; exit 143' TERM
assert_no_state
STARTED=true

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes "$@"
}
assert_tags() { # expected {key: value} of every resource
  local pair actual
  for pair in "${ENDPOINT_TYPE} ${ENDPOINT}" "${PROVIDER_TYPE} ${PROVIDER}" "${ENVIRONMENT_TYPE} ${ENVIRONMENT}"; do
    actual="$(model ${pair} | jq -cS '[.Tags[]? | {(.Key): .Value}] | add // {}')" || fail "cannot read ${pair%% *}"
    [ "${actual}" = "$(jq -cS . <<<"$1")" ] || fail "${pair%% *}: expected tags $1, got ${actual}"
  done
}

unset CDKD_TEST_UPDATE
echo "==> Create the three resources"
deploy
for id in Endpoint Provider Environment; do
  state "${id}" | jq -e '.provisionedBy == "cc-api"' >/dev/null || fail "${id} is not on Cloud Control"
done
ENDPOINT="$(state Endpoint | jq -er '.physicalId')"
PROVIDER="$(state Provider | jq -er '.physicalId')"
ENVIRONMENT="$(state Environment | jq -er '.physicalId')"
assert_tags "{\"Probe\":\"before\",\"Dropped\":\"${CDKD_TEST_RUN_ID}\"}"

echo "==> Change one tag and drop the other"
CDKD_TEST_UPDATE=after deploy
assert_tags '{"Probe":"after"}'

echo "==> A failed deploy puts the tags back"
if CDKD_TEST_UPDATE=rollback deploy; then fail "the refused role deployed"; fi
assert_tags '{"Probe":"after"}'

echo "==> Another change beside the tags fails before any tag of that resource changes"
if out="$(CDKD_TEST_UPDATE=mixed deploy 2>&1)"; then fail "Cloud Control now updates ${ENVIRONMENT_TYPE}: drop its tag step"; fi
grep -qF 'cdkd can change its Tags, in an update that changes nothing else' <<<"${out}" ||
  fail "the refusal does not say what can be changed: ${out}"
assert_tags '{"Probe":"after"}'

echo "==> Remove the tags"
CDKD_TEST_UPDATE=untagged deploy
assert_tags '{}'
for pair in "Endpoint ${ENDPOINT}" "Provider ${PROVIDER}" "Environment ${ENVIRONMENT}"; do
  [ "$(state "${pair%% *}" | jq -er '.physicalId')" = "${pair#* }" ] || fail "${pair%% *} was replaced"
done

echo "==> Destroy and verify cleanup"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force
assert_gone "ACME endpoint still exists" aws cloudcontrol get-resource --type-name "${ENDPOINT_TYPE}" --identifier "${ENDPOINT}" --region "${REGION}"
assert_gone "credential provider still exists" aws cloudcontrol get-resource --type-name "${PROVIDER_TYPE}" --identifier "${PROVIDER}" --region "${REGION}"
assert_gone "Assurance environment still exists" aws cloudcontrol get-resource --type-name "${ENVIRONMENT_TYPE}" --identifier "${ENVIRONMENT}" --region "${REGION}"
assert_no_state
trap - EXIT INT TERM
echo "[verify] PASS — tag changes, a rollback, a refused mixed update and a tag removal of three types Cloud Control cannot update, and clean destroy"
