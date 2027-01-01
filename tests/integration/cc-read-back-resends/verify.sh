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
. ../cr-log-groups.sh
. ../supply-chain-buckets.sh
STACK="CdkdCcReadBackResendsExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="${STACK}-${CDKD_TEST_RUN_ID}"
STATE_PREFIX="cdkd-8644-${CDKD_TEST_RUN_ID}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
LOCK_KEY="${STATE_PREFIX}/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="${STATE_PREFIX}/${STACK}/${REGION}/rollback-journal.json"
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
# Each line: a list command's jq filter over the per-run name, then the delete it feeds.
sweep_read_model_resends() {
  local id kind
  for id in $(aws securityagent list-agent-spaces --region "${REGION}" --output json |
    jq -r --arg n "${NAME}" '.agentSpaceSummaries[]? | select(.name == $n) | .agentSpaceId'); do
    aws securityagent delete-agent-space --agent-space-id "${id}" --region "${REGION}" >/dev/null
  done
  for id in $(aws supplychain list-instances --region "${REGION}" --output json |
    jq -r --arg n "${NAME}" '.instances[]? | select(.instanceName == $n and .state != "Deleted" and .state != "Deleting") | .instanceId'); do
    aws supplychain delete-instance --instance-id "${id}" --region "${REGION}" >/dev/null
  done
  if ! (gone_probe aws sagemaker describe-feature-group --feature-group-name "${NAME}" --region "${REGION}"); then
    aws sagemaker delete-feature-group --feature-group-name "${NAME}" --region "${REGION}"
  fi
  for id in $(aws b2bi list-partnerships --region "${REGION}" --output json |
    jq -r --arg n "${NAME}" '.partnerships[]? | select(.name == $n) | .partnershipId'); do
    aws b2bi delete-partnership --partnership-id "${id}" --region "${REGION}"
  done
  for kind in capability:capabilities profile:profiles transformer:transformers; do
    for id in $(aws b2bi "list-${kind#*:}" --region "${REGION}" --output json |
      jq -r --arg n "${NAME}" --arg k "${kind#*:}" --arg i "${kind%:*}Id" '.[$k][]? | select(.name == $n) | .[$i]'); do
      aws b2bi "delete-${kind%:*}" "--${kind%:*}-id" "${id}" --region "${REGION}"
    done
  done
}
INSTANCE=""
STARTED=false
cleanup() { (
  set +eu
  if [ "${STARTED}" = true ]; then
    case "${NAME}" in
      CdkdCcReadBackResendsExample-?*) ;;
      *) echo "WARN: teardown sweep refused for '${NAME}'" >&2; return 1 ;;
    esac
    local instance_id="${INSTANCE##*/}"
    [ -n "${instance_id}" ] || instance_id="$(supply_chain_instance_id "${NAME}" "${REGION}")"
    # A first deploy can fail with only the bucket or role recorded, so destroy if state records
    # any resource.
    if aws s3 cp "s3://${STATE_BUCKET:-}/${STATE_KEY}" - --region "${REGION}" |
      jq -e '(.resources // {}) | length > 0' >/dev/null; then
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
        --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
    fi
    # A failed create can leave an unrecorded stream or pool: sweep both by the exact per-run
    # name.
    aws firehose delete-delivery-stream --delivery-stream-name "${NAME}" --region "${REGION}" >/dev/null 2>&1
    aws appsync list-graphql-apis --region "${REGION}" --output json |
      jq -r --arg name "${NAME}" '.graphqlApis[] | select(.name == $name) | .apiId' |
      while read -r id; do aws appsync delete-graphql-api --api-id "${id}" --region "${REGION}"; done
    sweep_read_model_resends
    if [ -n "${instance_id}" ]; then supply_chain_delete_buckets "${instance_id}" "${REGION}"; else echo "no Supply Chain instance of this run is listed"; fi >&2
    sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
    local page token="" id
    local -a args=()
    while :; do
      page="$(aws cognito-idp list-user-pools --region "${REGION}" --max-results 60 \
        --no-paginate "${args[@]}" --output json)" || break
      jq -r --arg name "${NAME}" '.UserPools[] | select(.Name == $name) | .Id' <<<"${page}" |
        while read -r id; do
          if aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${id}" --output json |
            jq -e --arg name "${NAME}" --arg id "${id}" '.UserPool | .Id == $id and .Name == $name' >/dev/null; then
            aws cognito-idp delete-user-pool --region "${REGION}" --user-pool-id "${id}"
          fi
        done
      token="$(jq -r '.NextToken // empty' <<<"${page}")"
      [ -n "${token}" ] || break
      args=(--next-token "${token}")
    done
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
assert_cc() { # logical id
  state "$1" | jq -e '.provisionedBy == "cc-api"' >/dev/null || fail "$1 left Cloud Control"
}
assert_pool() { # tag
  local live
  live="$(aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}" --output json |
    jq -ce --arg name "${NAME}" '.UserPool | select(.Name == $name) | {tier: .UserPoolTier, tag: .UserPoolTags.Probe}')" ||
    fail "unexpected pool"
  jq -e --arg tag "$1" '.tier == "LITE" and .tag == $tag' <<<"${live}" >/dev/null ||
    fail "expected a LITE pool tagged $1, got ${live}"
}
assert_stream() { # tag and prefix phase
  local tag prefix
  tag="$(aws firehose list-tags-for-delivery-stream --delivery-stream-name "${NAME}" --region "${REGION}" \
    --output json | jq -er '.Tags[] | select(.Key == "Probe") | .Value')" || return 1
  prefix="$(aws firehose describe-delivery-stream --delivery-stream-name "${NAME}" --region "${REGION}" \
    --output json | jq -er '.DeliveryStreamDescription.Destinations[0].ExtendedS3DestinationDescription.Prefix')" || return 1
  [ "${tag}" = "$1" ] && [ "${prefix}" = "$1/" ] || fail "expected stream tag $1 and prefix $1/, got ${tag} ${prefix}"
}
assert_resolver() { # phase
  local api code
  api="$(aws appsync list-graphql-apis --region "${REGION}" --output json |
    jq -er --arg name "${NAME}" '[.graphqlApis[] | select(.name == $name) | .apiId] | if length == 1 then .[0] else error("not one api") end')" || return 1
  code="$(aws appsync get-resolver --api-id "${api}" --type-name Query --field-name probe --region "${REGION}" \
    --output json | jq -er '.resolver.code')" || return 1
  grep -qF "resends-$1" <<<"${code}" || fail "expected the resolver to run the $1 code, got ${code}"
}

cc_model() { # logical id
  local type id
  type="$(state "$1" | jq -er '.resourceType')" || return 1
  id="$(state "$1" | jq -er '.physicalId')" || return 1
  AWS_MAX_ATTEMPTS=10 aws cloudcontrol get-resource --type-name "${type}" --identifier "${id}" --region "${REGION}" \
    --query ResourceDescription.Properties --output text
}
assert_model() { # logical id, jq condition, [jq args...]
  local id="$1" condition="$2" model
  shift 2
  assert_cc "${id}"
  model="$(cc_model "${id}")" || fail "cannot read ${id}"
  jq -e "$@" "${condition}" <<<"${model}" >/dev/null || fail "${id}: expected ${condition}, got ${model}"
}
assert_read_model_resends() { # phase
  # The premises: without these values in the read models nothing here is refused.
  [ "$1" = before ] || assert_model AgentSpace '.CodeReviewSettings == {}'
  assert_model Partnership '.CapabilityOptions.OutboundEdi.X12.Common.Delimiters == {}'
  local tag='[.Tags[]? | select(.Key == "Probe") | .Value]' want='[$phase]'
  [ "$1" != untagged ] || want='[]'
  assert_model AgentSpace ".Description == \$phase and ${tag} == ${want}" --arg phase "$1"
  assert_model SupplyChain "${tag} == ${want} and any(.Tags[]?; .Key | startswith(\"aws:scn:\"))" --arg phase "$1"
  assert_model Partnership \
    "${tag} == ${want} and .CapabilityOptions.InboundEdi.X12.AcknowledgmentOptions.FunctionalAcknowledgment == \"GENERATE_ALL_SEGMENTS\"" \
    --arg phase "$1"
  local keys='["inherited","own"]'
  [ "$1" != untagged ] || keys='["own"]'
  assert_model TwinChild ".Description == \$phase and (.PropertyDefinitions | keys) == ${keys}" --arg phase "$1"
  local tags='{Probe: $phase}'
  [ "$1" != untagged ] || tags='{}'
  # The premise: the read model holds members the template does not declare.
  assert_model TwinUsed "(.Tags // {}) == ${tags} and .IsSingleton == false and .PropertyDefinitions.own.IsTimeSeries == false" \
    --arg phase "$1"
}
assert_feature_group() { # sorted features, throughput mode, each capacity or null
  local want live
  want="$(jq -ncS --arg f "$1" --arg mode "$2" --argjson units "$3" '[$f, $mode, $units, $units, {Unit: "Days", Value: 1}]')"
  live="$(aws sagemaker describe-feature-group --feature-group-name "${NAME}" --region "${REGION}" --output json |
    jq -cS '[([.FeatureDefinitions[].FeatureName] | sort | join(" ")), (.ThroughputConfig | .ThroughputMode, .ProvisionedReadCapacityUnits, .ProvisionedWriteCapacityUnits), .OnlineStoreConfig.TtlDuration]')" || return 1
  [ "${live}" = "${want}" ] || fail "expected the feature group to hold ${want}, got ${live}"
  state FeatureGroup | jq -e --argjson want "${want}" '
    (.properties | [([.FeatureDefinitions[].FeatureName] | sort | join(" ")),
      (.ThroughputConfig // {ThroughputMode: "OnDemand"} | .ThroughputMode, .ProvisionedReadCapacityUnits, .ProvisionedWriteCapacityUnits), .OnlineStoreConfig.TtlDuration]) == $want
    and (.unsettledProperties // []) == []' >/dev/null ||
    fail "the state of the feature group differs from ${want}"
}
SECOND_CALL="FeatureGroup: Cloud Control reported a failure, but AWS holds the sent"
update_with_second_call() { # phase, sent property; the output is shown either way
  local out rc=0
  out="$(CDKD_TEST_UPDATE="$1" deploy --verbose --pin-cc-api Pool --pin-cc-api Stream --pin-cc-api Resolver 2>&1)" || rc=$?
  printf '%s\n' "${out}"
  [ "${rc}" = 0 ] || fail "the $1 deploy failed"
  grep -qF "${SECOND_CALL} $2" <<<"${out}" ||
    fail "Cloud Control now updates a feature group with a TTL: review feature-group-second-call.ts"
}

unset CDKD_TEST_UPDATE
echo "==> Create the pool and the stream, then move both to Cloud Control"
deploy
IDS="$(for r in AgentSpace SupplyChain Partnership TwinChild TwinUsed; do state "${r}" | jq -er '.physicalId'; done)"
INSTANCE="$(state SupplyChain | jq -er '.physicalId')"
deploy --recreate-via-cc-api Pool --recreate-via-cc-api Stream --recreate-via-cc-api Resolver \
  --force-stateful-recreation
assert_cc Pool
assert_cc Stream
assert_cc Resolver
POOL="$(state Pool | jq -er '.physicalId')"
assert_pool before
assert_stream before
assert_resolver before
assert_read_model_resends before
assert_feature_group "id ts" OnDemand null

echo "==> Update the LITE pool's tag, the stream's tag and prefix, and the resolver's code on Cloud Control"
update_with_second_call after FeatureDefinitions
assert_feature_group "added id ts" OnDemand null
assert_cc Pool
assert_cc Stream
assert_cc Resolver
[ "$(state Pool | jq -er '.physicalId')" = "${POOL}" ] || fail "the pool was replaced"
assert_pool after
assert_stream after
assert_resolver after
assert_read_model_resends after

echo "==> Remove the tags and the inheritance: AWS refuses each update with the values it reads back"
update_with_second_call untagged ThroughputConfig
assert_feature_group "added id ts" Provisioned 1
assert_read_model_resends untagged
KEPT_IDS="$(for r in AgentSpace SupplyChain Partnership TwinChild TwinUsed; do state "${r}" | jq -er '.physicalId'; done)"
[ "${KEPT_IDS}" = "${IDS}" ] || fail "a resource was replaced: ${IDS} -> ${KEPT_IDS}"

echo "==> Destroy and verify cleanup"
BUCKET="$(state Bucket83908E77 | jq -er '.physicalId')"
ROLE="$(state Role1ABCC5F0 | jq -er '.physicalId')"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force
assert_gone "Cloud Control pool still exists" aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}"
assert_gone "Cloud Control stream still exists" aws firehose describe-delivery-stream --delivery-stream-name "${NAME}" --region "${REGION}"
assert_gone "bucket ${BUCKET} still exists" aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}"
assert_gone "role ${ROLE} still exists" aws iam get-role --role-name "${ROLE}"
APIS="$(aws appsync list-graphql-apis --region "${REGION}" --output json |
  jq -er --arg name "${NAME}" '[.graphqlApis[] | select(.name == $name)] | length')"
[ "${APIS}" = 0 ] || fail "${APIS} GraphQL API(s) named ${NAME} still exist"
for LEFT in \
  "securityagent list-agent-spaces .agentSpaceSummaries[]?|select(.name==\$n)" \
  "supplychain list-instances .instances[]?|select(.instanceName==\$n and .state!=\"Deleted\")" \
  "b2bi list-partnerships .partnerships[]?|select(.name==\$n)"; do
  read -r SERVICE VERB FILTER <<<"${LEFT}"
  COUNT="$(aws "${SERVICE}" "${VERB}" --region "${REGION}" --output json | jq -er --arg n "${NAME}" "[${FILTER}] | length")"
  [ "${COUNT}" = 0 ] || fail "${COUNT} left by ${SERVICE} ${VERB}"
done
supply_chain_delete_buckets "${INSTANCE##*/}" "${REGION}"
supply_chain_assert_buckets_gone "${INSTANCE##*/}" "${REGION}"
assert_gone "feature group still exists" aws sagemaker describe-feature-group --feature-group-name "${NAME}" --region "${REGION}"
assert_gone "TwinMaker workspace still exists" aws iottwinmaker get-workspace --workspace-id "${NAME}" --region "${REGION}"
assert_no_state
trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
echo "[verify] PASS — Cloud Control updates of a legacy-S3 Firehose stream, a LITE Cognito user pool, an S3-code AppSync resolver, types whose read model their own update refuses, and a feature group with a TTL, and clean destroy"
