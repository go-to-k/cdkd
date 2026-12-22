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
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"
JOURNAL_KEY="${STATE_PREFIX}rollback-journal.json"
ENDPOINT_TYPE=AWS::CertificateManager::AcmeEndpoint
PROVIDER_TYPE=AWS::CredentialBroker::CredentialProvider
POOL_TYPE=AWS::CredentialBroker::CredentialProviderPool
ENVIRONMENT_TYPE=AWS::Assurance::Environment
DATASET_TYPE=AWS::SCN::Dataset
INSTANCE_TYPE=AWS::SCN::Instance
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
cc_delete() { # type, identifier; waits, so that a pool goes after its provider
  local token status
  token="$(aws cloudcontrol delete-resource --type-name "$1" --identifier "$2" --region "${REGION}" \
    --query ProgressEvent.RequestToken --output text)" || return 1
  for _ in $(seq 1 60); do
    status="$(aws cloudcontrol get-resource-request-status --request-token "${token}" --region "${REGION}" \
      --query ProgressEvent.OperationStatus --output text)" || return 1
    case "${status}" in
      SUCCESS) return 0 ;;
      FAILED | CANCEL_COMPLETE) break ;;
    esac
    sleep 5
  done
  echo "WARN: $1 was not deleted (${status:-unknown})" >&2
  return 1
}
# Delete what this run created and the state does not hold, matched by the run's own name or, for
# the endpoint, which has none, by the run's tag.
sweep() { # type, jq condition on the model, optional list model
  local id
  for id in $(aws cloudcontrol list-resources --type-name "$1" --region "${REGION}" \
    ${3:+--resource-model "$3"} --output json | jq -r '.ResourceDescriptions[].Identifier'); do
    if model "$1" "${id}" | jq -e --arg n "${NAME}" --arg r "${CDKD_TEST_RUN_ID}" "$2" >/dev/null 2>&1; then
      echo "sweeping $1" >&2
      cc_delete "$1" "${id}" || echo "WARN: a $1 of run ${CDKD_TEST_RUN_ID} may still exist" >&2
    fi
  done
}
pool_ids() { # the CredentialProviderPoolIdentifier of the run's pool
  local id
  for id in $(aws cloudcontrol list-resources --type-name "${POOL_TYPE}" --region "${REGION}" --output json |
    jq -r '.ResourceDescriptions[].Identifier'); do
    model "${POOL_TYPE}" "${id}" |
      jq -r --arg n "${NAME}" 'select(.Name == $n) | .CredentialProviderPoolIdentifier'
  done
}
# The service creates two versioned buckets with an instance and leaves them behind when it is deleted,
# also under CloudFormation (measured).
service_buckets() { # instance id
  [[ "$1" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || return 1
  printf '%s\n' "aws-supply-chain-accesslogs$1" "aws-supply-chain-data-$1"
}
delete_service_buckets() { # instance id; only once the instance is gone
  local bucket batch names
  names="$(service_buckets "$1")" || { echo "WARN: no Supply Chain instance id: '$1'" >&2; return 1; }
  for bucket in ${names}; do
    # An access log can still arrive between the emptying and the delete.
    for _ in $(seq 1 12); do
      if (gone_probe aws s3api head-bucket --bucket "${bucket}" --region "${REGION}"); then continue 2; fi
      for _ in $(seq 1 20); do
        batch="$(aws s3api list-object-versions --bucket "${bucket}" --region "${REGION}" --max-items 500 --output json |
          jq -ce '[(.Versions // [])[], (.DeleteMarkers // [])[] | {Key, VersionId}] | select(length > 0) | {Objects: ., Quiet: true}')" || break
        aws s3api delete-objects --bucket "${bucket}" --region "${REGION}" --delete "${batch}" >/dev/null || break
      done
      aws s3api delete-bucket --bucket "${bucket}" --region "${REGION}" || sleep 5
    done
    echo "WARN: the bucket ${bucket} may still exist" >&2
  done
}
run_instance_id() { # by the run's name, for a deploy that failed before its state was read
  local id
  for id in $(aws cloudcontrol list-resources --type-name "${INSTANCE_TYPE}" --region "${REGION}" --output json |
    jq -r '.ResourceDescriptions[].Identifier'); do
    model "${INSTANCE_TYPE}" "${id}" | jq -r --arg n "${NAME}" 'select(.InstanceName == $n) | .InstanceId'
  done
}
ENDPOINT=""
INSTANCE=""
STARTED=false
cleanup() {
  (
    set +eu
    if [ "${STARTED}" = true ]; then
      case "${CDKD_TEST_RUN_ID}" in
        ????????????????) ;;
        *) echo "WARN: teardown sweep refused for '${CDKD_TEST_RUN_ID}'" >&2; return 1 ;;
      esac
      local instance_id="${INSTANCE##*/}"
      [ -n "${instance_id}" ] || instance_id="$(run_instance_id)"
      # A first deploy can fail with only some resources recorded, so destroy if state records any.
      if aws s3 cp "s3://${STATE_BUCKET:-}/${STATE_KEY}" - --region "${REGION}" |
        jq -e '(.resources // {}) | length > 0' >/dev/null; then
        node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
          --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
      fi
      # Its run tag is gone after the last update, so the recorded ARN comes first.
      if [ -n "${ENDPOINT}" ] && ! (gone_probe aws cloudcontrol get-resource --type-name "${ENDPOINT_TYPE}" --identifier "${ENDPOINT}" --region "${REGION}"); then
        cc_delete "${ENDPOINT_TYPE}" "${ENDPOINT}" || echo "WARN: the endpoint may still exist" >&2
      fi
      sweep "${ENDPOINT_TYPE}" 'any(.Tags[]?; .Key == "Run" and .Value == $r)'
      sweep "${ENVIRONMENT_TYPE}" '.EnvironmentName == $n'
      local pool
      for pool in $(pool_ids); do
        sweep "${PROVIDER_TYPE}" '.Name == $n or .Name == $n + "-new"' "{\"CredentialProviderPoolIdentifier\":\"${pool}\"}"
      done
      sweep "${POOL_TYPE}" '.Name == $n'
      # Its namespace and dataset go with the instance.
      sweep "${INSTANCE_TYPE}" '.InstanceName == $n'
      [ -z "${instance_id}" ] || delete_service_buckets "${instance_id}"
      local secret
      for secret in "${NAME}" "${NAME}-other"; do
        if ! (gone_probe aws secretsmanager describe-secret --secret-id "${secret}" --region "${REGION}"); then
          aws secretsmanager delete-secret --secret-id "${secret}" --force-delete-without-recovery \
            --region "${REGION}" >/dev/null || echo "WARN: the secret ${secret} may still exist" >&2
        fi
      done
      # The current state stays for `cdkd state destroy`.
      s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX}" noncurrent || true
    fi
  )
}
# EXIT owns teardown, even on interruption; the signal handler only reports it.
interrupted() { echo "Interrupted, cleaning up ${NAME}" >&2; }
trap cleanup EXIT
trap '(exit 130); interrupted; exit 130' INT
trap '(exit 143); interrupted; exit 143' TERM
assert_no_state
STARTED=true

plain() { sed $'s/\x1b\\[[0-9;]*m//g'; }
deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes "$@"
}
assert_tags() { # expected {key: value} of every resource
  local pair actual
  for pair in "${ENDPOINT_TYPE} ${ENDPOINT}" "${PROVIDER_TYPE} ${PROVIDER}" "${ENVIRONMENT_TYPE} ${ENVIRONMENT}" "${DATASET_TYPE} ${DATASET}"; do
    actual="$(model ${pair} | jq -cS '[.Tags[]? | {(.Key): .Value}] | add // {}')" || fail "cannot read ${pair%% *}"
    [ "${actual}" = "$(jq -cS . <<<"$1")" ] || fail "${pair%% *}: expected tags $1, got ${actual}"
  done
}
assert_held() { # logical id, its other property, its Probe tag; no tag may be missing or added
  local read
  case "$1" in
    Environment) read="$(model "${ENVIRONMENT_TYPE}" "${ENVIRONMENT}" | jq -c '[.Description, .Tags]')" ;;
    Dataset) read="$(model "${DATASET_TYPE}" "${DATASET}" | jq -c '[.Description, .Tags]')" ;;
    Provider) read="$(model "${PROVIDER_TYPE}" "${PROVIDER}" | jq -c '[.Name, .Tags]')" ;;
    Endpoint) read="$(model "${ENDPOINT_TYPE}" "${ENDPOINT}" | jq -c '[
      .Contact + " " + (.CertificateAuthority.PublicCertificateAuthority.AllowedKeyAlgorithms // [] | sort | join(",")), .Tags]')" ;;
    *) fail "no mixed phase for $1" ;;
  esac
  jq -e --arg other "$2" --arg probe "$3" --arg run "${CDKD_TEST_RUN_ID}" '.[0] == $other
    and ([.[1][]? | {(.Key): .Value}] | add) == {Probe: $probe, Run: $run}' <<<"${read}" >/dev/null ||
    fail "$1: expected $2 and the tags Probe=$3 and Run, AWS holds ${read}"
}
assert_key() { # the API key the provider must hold; none is a real one, but no value is printed
  local arn held
  arn="$(model "${PROVIDER_TYPE}" "${PROVIDER}" | jq -er '.ProviderConfiguration.ApiKeyConfiguration.ApiKeySecretOutput.ApiKeySecretArn')" ||
    fail "the provider names no secret"
  held="$(aws secretsmanager get-secret-value --secret-id "${arn}" --region "${REGION}" --query SecretString --output text)" || return 1
  case "${held}" in
    "$1" | *"\"$1\""*) ;;
    *) fail "the provider does not hold the key of the phase: $2" ;;
  esac
}

provider_updated_at() { model "${PROVIDER_TYPE}" "${PROVIDER}" | jq -er '.UpdatedAt'; }

unset CDKD_TEST_UPDATE
echo "==> Create the resources"
deploy
for id in Endpoint Provider Environment Dataset; do
  state "${id}" | jq -e '.provisionedBy == "cc-api"' >/dev/null || fail "${id} is not on Cloud Control"
done
ENDPOINT="$(state Endpoint | jq -er '.physicalId')"
PROVIDER="$(state Provider | jq -er '.physicalId')"
POOL="$(state Pool | jq -er '.physicalId')"
ENVIRONMENT="$(state Environment | jq -er '.physicalId')"
DATASET="$(state Dataset | jq -er '.physicalId')"
INSTANCE="$(state Instance | jq -er '.physicalId')"
assert_tags "{\"Probe\":\"before\",\"Dropped\":\"x\",\"Run\":\"${CDKD_TEST_RUN_ID}\"}"

UPDATED_AT="$(provider_updated_at)"
AFTER="{\"Probe\":\"after\",\"Run\":\"${CDKD_TEST_RUN_ID}\"}"
echo "==> Change one tag and drop another"
CDKD_TEST_UPDATE=after deploy
assert_tags "${AFTER}"
[ "$(provider_updated_at)" = "${UPDATED_AT}" ] || fail "a tag change also updated the credential provider"
assert_key not-a-real-key "after a tag change"

PREFIX="$(model "${ENVIRONMENT_TYPE}" "${ENVIRONMENT}" | jq -er '.DomainPrefix')"
case "${PREFIX}" in
  [0-9]*) echo "Generated DomainPrefix ${PREFIX}: Cloud Control refuses it, so the environment updates through Assurance" ;;
  *) echo "NOTICE: generated DomainPrefix ${PREFIX}: this run updates the environment through Cloud Control only" ;;
esac

echo "==> A failed deploy puts the tags and every other property back, also beside the marks an earlier cdkd left"
MARKED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce '
  .resources.Endpoint.unsettledProperties = ["CertificateAuthority", "Tags"]
  | .resources.Provider.unsettledProperties = ["ProviderConfigurationInput", "Tags"]')"
aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" <<<"${MARKED}"
# Colors are stripped after the run: a pipe would die first on Ctrl-C, and cdkd with it.
if out="$(CDKD_TEST_UPDATE=rollback deploy --verbose 2>&1)"; then fail "the refused role deployed"; fi
! grep -qF not-a-real-key <<<"${out}" || fail "the output of the rollback shows the key"
out="$(plain <<<"${out}")"
grep -qF 'Failed to create resource Refused' <<<"${out}" || fail "the role was not what failed: ${out}"
for id in Endpoint Provider Environment Dataset; do
  grep -qE "✓ ${id} .*updated" <<<"${out}" || fail "${id} was not updated before the failure: ${out}"
  grep -qF "Rollback: ${id} restored successfully" <<<"${out}" || fail "${id} was not rolled back: ${out}"
done
assert_tags "${AFTER}"
assert_held Environment probe after
assert_held Endpoint 'REQUIRED ' after
assert_held Provider "${NAME}" after
assert_held Dataset probe after
assert_key not-a-real-key "after the rollback"

echo "==> Another change beside the tags is applied to each"
for id in Environment Endpoint Provider Dataset; do
  case "${id}" in
    Environment) OLD=probe NEW=changed ;;
    Endpoint) OLD='REQUIRED ' NEW='NOT_REQUIRED ' ;;
    Provider) OLD="${NAME}" NEW="${NAME}-new" ;;
    # The space and the capital must reach AWS, and be read back, as written.
    Dataset) OLD=probe NEW='Changed ' ;;
  esac
  out="$(CDKD_TEST_UPDATE="mixed-${id}" deploy --no-rollback --verbose 2>&1)" || fail "the update of ${id} failed: ${out}"
  assert_held "${id}" "${NEW}" "mixed-${id}"
  state "${id}" | jq -e '(.unsettledProperties // []) == []' >/dev/null || fail "${id} was left unsettled"
  through="${id}: Cloud Control refused its own read model; updated through the service's API"
  case "${id}${PREFIX}" in
    Environment[!0-9]*)
      grep -qF 'Update request submitted for Environment, token' <<<"${out}" || fail "the update did not go through Cloud Control"
      ! grep -qF "${through}" <<<"${out}" || fail "Cloud Control refused the prefix ${PREFIX}"
      ;;
    *) grep -qF "${through}" <<<"${out}" || fail "Cloud Control now updates ${id}: review service-tag-types.ts" ;;
  esac
  if [ "${id}" = Provider ]; then
    assert_key not-a-real-key-other "after the key changed"
    ! grep -qF not-a-real-key <<<"${out}" || fail "the output shows the key"
  fi
  CDKD_TEST_UPDATE=after deploy
  assert_held "${id}" "${OLD}" after
  assert_tags "${AFTER}"
done
assert_key not-a-real-key "after the key changed back"

echo "==> The endpoint takes an algorithm limit, and a key rotated behind an unchanged reference goes with the next update of the provider, as with CloudFormation"
aws secretsmanager put-secret-value --secret-id "${NAME}" --secret-string not-a-real-key-rotated --region "${REGION}" >/dev/null
out="$(CDKD_TEST_UPDATE=renamed deploy --verbose 2>&1)" || fail "the rename failed: ${out}"
grep -qF "Endpoint: Cloud Control refused its own read model; updated through the service's API" <<<"${out}" ||
  fail "Cloud Control now updates an endpoint without a limit: review service-tag-types.ts"
! grep -qF not-a-real-key <<<"${out}" || fail "the output shows the key"
assert_held Endpoint 'REQUIRED RSA_2048' after
[ "$(model "${PROVIDER_TYPE}" "${PROVIDER}" | jq -r .Name)" = "${NAME}-new" ] || fail "the provider was not renamed"
assert_key not-a-real-key-rotated "after the rename"
CDKD_TEST_UPDATE=after deploy
assert_held Endpoint 'REQUIRED RSA_2048' after
UPDATED_AT="$(provider_updated_at)"

echo "==> Remove the tags, the environment's regions and the endpoint's contact; AWS keeps the last two"
CDKD_TEST_UPDATE=untagged deploy
assert_tags '{}'
model "${ENVIRONMENT_TYPE}" "${ENVIRONMENT}" | jq -e --arg r "${REGION}" '
  .Regions == [$r] and .Description == "probe" and .EnvironmentScope == "SINGLE_ACCOUNT"' >/dev/null ||
  fail "the environment does not hold its regions, description and scope"
model "${ENDPOINT_TYPE}" "${ENDPOINT}" | jq -e '.Contact == "REQUIRED"' >/dev/null || fail "the endpoint lost its contact"
for pair in "Dataset ${DATASET}" "Endpoint ${ENDPOINT}" "Provider ${PROVIDER}" "Environment ${ENVIRONMENT}"; do
  [ "$(state "${pair%% *}" | jq -er '.physicalId')" = "${pair#* }" ] || fail "${pair%% *} was replaced"
done

[ "$(provider_updated_at)" = "${UPDATED_AT}" ] || fail "the tag removal also updated the credential provider"

echo "==> Destroy and verify cleanup"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force
assert_gone "ACME endpoint still exists" aws cloudcontrol get-resource --type-name "${ENDPOINT_TYPE}" --identifier "${ENDPOINT}" --region "${REGION}"
assert_gone "credential provider still exists" aws cloudcontrol get-resource --type-name "${PROVIDER_TYPE}" --identifier "${PROVIDER}" --region "${REGION}"
assert_gone "Supply Chain instance still exists" aws cloudcontrol get-resource --type-name "${INSTANCE_TYPE}" --identifier "${INSTANCE}" --region "${REGION}"
# Below a deleted instance the service answers that the instance is not the account's, which proves the
# dataset gone only because the instance was just proven gone.
if out="$(aws cloudcontrol get-resource --type-name "${DATASET_TYPE}" --identifier "${DATASET}" --region "${REGION}" 2>&1)"; then
  fail "dataset still exists"
fi
grep -qE 'HandlerErrorCode: NotFound|Access denied, instance not belong to account' <<<"${out}" || fail "cannot check the dataset: ${out}"
delete_service_buckets "${INSTANCE##*/}"
BUCKETS="$(service_buckets "${INSTANCE##*/}")" || fail "no instance id in ${INSTANCE}"
for bucket in ${BUCKETS}; do
  # A deleted bucket can show once more for a moment, so one read that finds it proves nothing.
  GONE=false
  for _ in $(seq 1 12); do
    if gone_probe aws s3api head-bucket --bucket "${bucket}" --region "${REGION}"; then GONE=true && break; fi
    sleep 5
  done
  [ "${GONE}" = true ] || fail "bucket ${bucket} still exists"
done
assert_gone "Assurance environment still exists" aws cloudcontrol get-resource --type-name "${ENVIRONMENT_TYPE}" --identifier "${ENVIRONMENT}" --region "${REGION}"
assert_gone "credential provider pool still exists" aws cloudcontrol get-resource --type-name "${POOL_TYPE}" --identifier "${POOL}" --region "${REGION}"
# A deleted secret can stay describable for a moment, with its deletion date.
for secret in "${NAME}" "${NAME}-other"; do
  if out="$(aws secretsmanager describe-secret --secret-id "${secret}" --region "${REGION}" --query DeletedDate --output text 2>&1)"; then
    [ "${out}" != None ] || fail "secret ${secret} still exists"
  else
    grep -qF ResourceNotFoundException <<<"${out}" || fail "cannot check the secret: ${out}"
  fi
done
assert_no_state
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-service-tags state teardown"
echo "[verify] PASS — tag changes, a rollback, mixed updates and a tag removal of four types, and clean destroy"
