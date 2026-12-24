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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
CLR_SUFFIX="r$(date +%s | tail -c 7)$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
export CLR_SUFFIX
# Run-unique, so cleanup's `state destroy` never reaches another run's record.
STACK="CdkdCcRemovalLiftedRefusals-${CLR_SUFFIX}"
export CLR_STACK="${STACK}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
SMS_ROLE="cdkd-clr-sms-${CLR_SUFFIX}"
FLOW_ROLE="cdkd-clr-flow-${CLR_SUFFIX}"
BUCKET_NAME="cdkd-clr-media-${CLR_SUFFIX}"
TOPIC_NAME="cdkd-clr-${CLR_SUFFIX}"
OPT_OUT_NAME="cdkd-clr-${CLR_SUFFIX}"
FLOW_NAME="cdkd-clr-flow-${CLR_SUFFIX}"
ASSISTANT_NAME="cdkd-clr-${CLR_SUFFIX}"
MEDIA_NAME="cdkd-clr-${CLR_SUFFIX}"
SCHEMA_NAME="cdkd-clr-${CLR_SUFFIX}"
AUDIT_NAME="cdkd-clr-${CLR_SUFFIX}"
GLUE_NAME="cdkd-clr-${CLR_SUFFIX}"
AUDIT_ROLE="cdkd-clr-audit-${CLR_SUFFIX}"
RCS_ID=""

flow_id_by_name() { # this run's flow id, empty when none
  aws bedrock-agent list-flows --region "${REGION}" \
    --query "flowSummaries[?name=='${FLOW_NAME}'].id | [0]" --output text | sed 's/^None$//'
}
assistant_id_by_name() { # this run's assistant id, empty when none
  aws qconnect list-assistants --region "${REGION}" \
    --query "assistantSummaries[?name=='${ASSISTANT_NAME}'].assistantId | [0]" --output text | sed 's/^None$//'
}

audit_config_role() { # the role of the account's audit configuration in this Region, empty when none
  aws iot describe-account-audit-configuration --region "${REGION}" --query roleArn --output text | sed 's/^None$//'
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  # `state destroy` deletes the Region's audit configuration: run it only when that is this run's
  # or absent. The deletes below name only this run's resources.
  local audit_role keep_state=
  if ! audit_role=$(audit_config_role 2>/dev/null) ||
    { [ -n "${audit_role}" ] && [[ "${audit_role}" != *":role/${AUDIT_ROLE}" ]]; }; then
    keep_state=1
    echo "    WARN: skipped state destroy: the IoT audit configuration of ${REGION} is unreadable or not this run's. If stack ${STACK} was deployed, its state record is kept; check what is left of it" >&2
  elif [ -f "${LOCAL_DIST}" ]; then
    CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  fi
  [ -n "${RCS_ID}" ] && aws pinpoint-sms-voice-v2 delete-rcs-agent --rcs-agent-id "${RCS_ID}" --region "${REGION}" >/dev/null 2>&1
  aws pinpoint-sms-voice-v2 delete-opt-out-list --opt-out-list-name "${OPT_OUT_NAME}" --region "${REGION}" >/dev/null 2>&1
  local f a g
  f=$(flow_id_by_name 2>/dev/null)
  [ -n "${f}" ] && aws bedrock-agent delete-flow --flow-identifier "${f}" --skip-resource-in-use-check --region "${REGION}" >/dev/null 2>&1
  a=$(assistant_id_by_name 2>/dev/null)
  if [ -n "${a}" ]; then
    for g in $(aws qconnect list-ai-guardrails --assistant-id "${a}" --region "${REGION}" --query 'aiGuardrailSummaries[].aiGuardrailId' --output text 2>/dev/null); do
      aws qconnect delete-ai-guardrail --assistant-id "${a}" --ai-guardrail-id "${g}" --region "${REGION}" >/dev/null 2>&1
    done
    aws qconnect delete-assistant --assistant-id "${a}" --region "${REGION}" >/dev/null 2>&1
  fi
  aws mediapackagev2 delete-origin-endpoint --channel-group-name "${MEDIA_NAME}" --channel-name "${MEDIA_NAME}" --origin-endpoint-name "${MEDIA_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws mediapackagev2 delete-channel --channel-group-name "${MEDIA_NAME}" --channel-name "${MEDIA_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws mediapackagev2 delete-channel-group --channel-group-name "${MEDIA_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws schemas delete-schema --registry-name "${SCHEMA_NAME}" --schema-name "${SCHEMA_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws schemas delete-registry --registry-name "${SCHEMA_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws glue delete-schema --schema-id "RegistryName=${GLUE_NAME},SchemaName=${GLUE_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws glue delete-registry --registry-id "RegistryName=${GLUE_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws iot delete-scheduled-audit --scheduled-audit-name "${AUDIT_NAME}" --region "${REGION}" >/dev/null 2>&1
  # Delete the account's audit configuration only when it names THIS run's role.
  if [[ "$(audit_config_role 2>/dev/null)" == *":role/${AUDIT_ROLE}" ]]; then
    aws iot delete-account-audit-configuration --region "${REGION}" >/dev/null 2>&1
  fi
  aws iam detach-role-policy --role-name "${AUDIT_ROLE}" --policy-arn arn:aws:iam::aws:policy/service-role/AWSIoTDeviceDefenderAudit >/dev/null 2>&1
  aws iam delete-role --role-name "${AUDIT_ROLE}" >/dev/null 2>&1
  local acct
  acct=$(aws sts get-caller-identity --query Account --output text 2>/dev/null)
  [ -n "${acct}" ] && aws sns delete-topic --topic-arn "arn:aws:sns:${REGION}:${acct}:${TOPIC_NAME}" --region "${REGION}" >/dev/null 2>&1
  # Delete the bucket only when it carries THIS run's ownership tag.
  local owner probe
  if probe=$(aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" 2>&1); then
    owner=$(aws s3api get-bucket-tagging --bucket "${BUCKET_NAME}" --region "${REGION}" \
      --query "TagSet[?Key=='cdkd-integ-run'].Value | [0]" --output text 2>/dev/null)
    if [ "${owner}" = "${CLR_SUFFIX}" ]; then
      aws s3 rm "s3://${BUCKET_NAME}" --recursive --region "${REGION}" >/dev/null 2>&1
      aws s3api delete-bucket --bucket "${BUCKET_NAME}" --region "${REGION}" >/dev/null 2>&1
    else
      echo "    WARN: teardown sweep refused bucket ${BUCKET_NAME}: it does not carry this run's cdkd-integ-run tag" >&2
    fi
  else
    case "${probe}" in
      *"(404) when calling the HeadBucket operation"*) ;;
      *) echo "    WARN: teardown sweep refused bucket ${BUCKET_NAME}: head-bucket could not tell whether it exists" >&2 ;;
    esac
  fi
  for r in "${SMS_ROLE}" "${FLOW_ROLE}"; do
    aws iam delete-role-policy --role-name "${r}" --policy-name p >/dev/null 2>&1
    aws iam delete-role --role-name "${r}" >/dev/null 2>&1
  done
  if [ -z "${keep_state}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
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
AUDIT_BEFORE=$(audit_config_role)
[ -z "${AUDIT_BEFORE}" ] || { echo "FAIL: ${REGION} already has an IoT audit configuration, which this fixture would replace" >&2; exit 1; }

record() { # usage: record <logical id> -> "<physicalId> <provisionedBy>"
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c '
import json, sys
r = json.load(sys.stdin)["resources"].get(sys.argv[1], {})
print(r.get("physicalId", "") or "<absent>", r.get("provisionedBy", "") or "<absent>")
' "$1"
}
cc_record() { # usage: cc_record <logical id> -> the physical id; FAILs unless routed through Cloud Control
  local rec pid by
  rec=$(record "$1") || return 1
  read -r pid by <<<"${rec}"
  [ "${by}" = "cc-api" ] || { echo "FAIL: $1 provisionedBy is '${by}', expected cc-api" >&2; return 1; }
  [ "${pid}" != "<absent>" ] || { echo "FAIL: $1 has no recorded physical id" >&2; return 1; }
  printf '%s\n' "${pid}"
}
recorded_property() { # usage: recorded_property <logical id> <property> -> the recorded value, "null" when absent
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg id "$1" --arg p "$2" '.resources[$id].properties[$p] | if . == null then "null" else tostring end'
}
read_rcs() { # usage: read_rcs <agent id> -> the agent as JSON
  aws pinpoint-sms-voice-v2 describe-rcs-agents --rcs-agent-ids "$1" --region "${REGION}" \
    --query 'RcsAgents[0]' --output json
}
read_flow() { # usage: read_flow <flow id> -> the flow as JSON
  aws bedrock-agent get-flow --flow-identifier "$1" --region "${REGION}" --output json
}
read_guardrail() { # usage: read_guardrail <assistant id> <guardrail id> -> the guardrail as JSON
  aws qconnect get-ai-guardrail --assistant-id "$1" --ai-guardrail-id "$2" --region "${REGION}" \
    --query aiGuardrail --output json
}
read_endpoint() { # -> this run's origin endpoint as JSON
  aws mediapackagev2 get-origin-endpoint --channel-group-name "${MEDIA_NAME}" --channel-name "${MEDIA_NAME}" \
    --origin-endpoint-name "${MEDIA_NAME}" --region "${REGION}" --output json
}
read_schema() { # -> this run's schema as JSON
  aws schemas describe-schema --registry-name "${SCHEMA_NAME}" --schema-name "${SCHEMA_NAME}" --region "${REGION}" --output json
}
read_audit() { # -> this run's scheduled audit as JSON
  aws iot describe-scheduled-audit --scheduled-audit-name "${AUDIT_NAME}" --region "${REGION}" --output json
}
read_glue() { # -> this run's Glue schema as JSON
  aws glue get-schema --schema-id "RegistryName=${GLUE_NAME},SchemaName=${GLUE_NAME}" --region "${REGION}" --output json
}
member() { jq -r "$1 | if . == null then \"null\" else tostring end" <<<"$2"; }
# Never print an account id in a failure message.
mask() { sed -E 's/[0-9]{12}/<ACCOUNT_ID>/g'; }
got() { member "$1" "$2" | mask; }

echo "==> Deploy (phase 1: declared shape)"
env -u CDKD_TEST_REMOVAL -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RCS_PID=$(cc_record Rcs)
RCS_ID="${RCS_PID##*/}"
FLOW_PID=$(cc_record Flow)
FLOW_ID="${FLOW_PID##*/}"
GUARD_PID=$(cc_record Guardrail)
GUARD_ID="${GUARD_PID%%|*}"
ASSISTANT_ID=$(assistant_id_by_name)
[ -n "${ASSISTANT_ID}" ] || { echo "FAIL: phase 1: assistant ${ASSISTANT_NAME} not found" >&2; exit 1; }

TOPIC_REC=$(record Topic)
TOPIC_ARN="${TOPIC_REC%% *}"
[[ "${TOPIC_ARN}" == arn:aws:sns:*":${TOPIC_NAME}" ]] || { echo "FAIL: phase 1: Topic record: $(mask <<<"${TOPIC_REC}")" >&2; exit 1; }
FLOW=$(read_flow "${FLOW_ID}")
[ "$(member '[.definition.nodes[].name] | sort | join(",")' "${FLOW}")" = "In,OutDefinition" ] || { echo "FAIL: phase 1: flow nodes: $(got '[.definition.nodes[]?.name] | sort | join(",")' "${FLOW}")" >&2; exit 1; }
GUARD=$(read_guardrail "${ASSISTANT_ID}" "${GUARD_ID}")
[ "$(member '.wordPolicyConfig.wordsConfig[0].text' "${GUARD}")" = "cdkdbadword" ] || { echo "FAIL: phase 1: guardrail word policy: $(got .wordPolicyConfig "${GUARD}")" >&2; exit 1; }
[ "$(member '.topicPolicyConfig.topicsConfig[0].name' "${GUARD}")" = "t1" ] || { echo "FAIL: phase 1: guardrail topic policy: $(got .topicPolicyConfig "${GUARD}")" >&2; exit 1; }
SCHEMA_PID=$(cc_record Schema)
ENDPOINT_PID=$(cc_record Endpoint)
SCHEMA=$(read_schema)
[ "$(member .Description "${SCHEMA}")" = "cdkd integ schema" ] || { echo "FAIL: phase 1: schema description: $(got .Description "${SCHEMA}")" >&2; exit 1; }
SCHEMA_V1=$(member '.SchemaVersion | select(. != null)' "${SCHEMA}")
[ -n "${SCHEMA_V1}" ] || { echo "FAIL: phase 1: the schema has no version" >&2; exit 1; }
RECORDED=$(recorded_property Schema Description)
[ "${RECORDED}" = "cdkd integ schema" ] || { echo "FAIL: phase 1: recorded schema description: ${RECORDED}" >&2; exit 1; }
ENDPOINT=$(read_endpoint)
[ "$(member '.DashManifests[0].ManifestName' "${ENDPOINT}")" = "dash" ] || { echo "FAIL: phase 1: DASH manifest: $(got .DashManifests "${ENDPOINT}")" >&2; exit 1; }
[ "$(member '.HlsManifests[0].ManifestName' "${ENDPOINT}")" = "hls" ] || { echo "FAIL: phase 1: HLS manifest: $(got .HlsManifests "${ENDPOINT}")" >&2; exit 1; }
AUDIT_PID=$(cc_record Audit)
AUDIT_NOW=$(audit_config_role)
[[ "${AUDIT_NOW}" == *":role/${AUDIT_ROLE}" ]] || { echo "FAIL: phase 1: the IoT audit configuration does not name this run's role" >&2; exit 1; }
AUDIT=$(read_audit)
[ "$(member '.frequency + "/" + .dayOfWeek' "${AUDIT}")" = "WEEKLY/THU" ] || { echo "FAIL: phase 1: scheduled audit: $(got '{frequency, dayOfWeek}' "${AUDIT}")" >&2; exit 1; }
GLUE_PID=$(cc_record GlueSchema)
GLUE=$(read_glue)
[ "$(member '.Compatibility + "/" + .Description' "${GLUE}")" = "BACKWARD/cdkd integ glue schema" ] || { echo "FAIL: phase 1: Glue schema: $(got '{Compatibility, Description}' "${GLUE}")" >&2; exit 1; }
echo "    OK: Definition, both guardrail policies, the schema, both manifests and the weekly audit are live, all on cc-api"

echo "==> Deploy (CDKD_TEST_UPDATE=true: the RCS agent's media triple, the role now propagated)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(cc_record Rcs)" = "${RCS_PID}" ] || { echo "FAIL: the media update replaced the RCS agent or moved it off cc-api" >&2; exit 1; }
RCS=$(read_rcs "${RCS_ID}")
[ "$(member .TwoWayMediaS3BucketName "${RCS}")" = "${BUCKET_NAME}" ] || { echo "FAIL: RCS agent media bucket: $(got .TwoWayMediaS3BucketName "${RCS}")" >&2; exit 1; }
[ "$(member .TwoWayMediaS3KeyPrefix "${RCS}")" = "in/" ] || { echo "FAIL: RCS agent media key prefix: $(got .TwoWayMediaS3KeyPrefix "${RCS}")" >&2; exit 1; }
[[ "$(member .TwoWayMediaS3Role "${RCS}")" == *":role/${SMS_ROLE}" ]] || { echo "FAIL: RCS agent media role: $(got .TwoWayMediaS3Role "${RCS}")" >&2; exit 1; }
SCHEMA=$(read_schema)
[ "$(member .Description "${SCHEMA}")" = "cdkd integ schema new" ] || { echo "FAIL: schema description after a new text beside a Content change: $(got .Description "${SCHEMA}")" >&2; exit 1; }
SCHEMA_V2=$(member '.SchemaVersion | select(. != null)' "${SCHEMA}")
[ -n "${SCHEMA_V2}" ] && [ "${SCHEMA_V2}" != "${SCHEMA_V1}" ] || { echo "FAIL: the schema still has version ${SCHEMA_V1} after its Content change" >&2; exit 1; }
echo "    OK: the media triple and the schema's new Description are live"

echo "==> Deploy (the Glue schema's Description removal alone: refused before any AWS call)"
if ALONE_OUT=$(CDKD_TEST_UPDATE=true CLR_GLUE_ALONE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1); then
  echo "FAIL: cdkd deployed a Glue schema Description removal with nothing else to change" >&2; exit 1
fi
grep -q 'GlueSchema .*keep Description in the template' <<<"${ALONE_OUT}" || { echo "FAIL: the deploy failed for another reason: $(tail -5 <<<"${ALONE_OUT}" | mask)" >&2; exit 1; }
grep -q 'Refusing to deploy' <<<"${ALONE_OUT}" || { echo "FAIL: the Description removal reached AWS instead of being refused by the plan" >&2; exit 1; }
[ "$(member .Description "$(read_glue)")" = "cdkd integ glue schema" ] || { echo "FAIL: the refused deploy changed the live Glue schema" >&2; exit 1; }
RECORDED=$(recorded_property GlueSchema Description)
[ "${RECORDED}" = "cdkd integ glue schema" ] || { echo "FAIL: the refused deploy changed the recorded Glue schema Description: ${RECORDED}" >&2; exit 1; }
echo "    OK: refused, and the state is unchanged"

echo "==> Deploy (CDKD_TEST_REMOVAL=true: the shapes a sibling lifts)"
env -u CDKD_TEST_UPDATE CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

[ "$(cc_record Rcs)" = "${RCS_PID}" ] || { echo "FAIL: the RCS agent was replaced or left cc-api" >&2; exit 1; }
[ "$(cc_record Flow)" = "${FLOW_PID}" ] || { echo "FAIL: the flow was replaced or left cc-api" >&2; exit 1; }
[ "$(cc_record Guardrail)" = "${GUARD_PID}" ] || { echo "FAIL: the guardrail was replaced or left cc-api" >&2; exit 1; }

RCS=$(read_rcs "${RCS_ID}")
for k in TwoWayMediaS3BucketName TwoWayMediaS3KeyPrefix TwoWayMediaS3Role; do
  [ "$(member ".${k}" "${RCS}")" = "null" ] || { echo "FAIL: ${k} still set on the RCS agent after its removal: $(got ".${k}" "${RCS}")" >&2; exit 1; }
done
[ "$(member .TwoWayEnabled "${RCS}")" = "true" ] || { echo "FAIL: TwoWayEnabled changed with the media triple: $(got .TwoWayEnabled "${RCS}")" >&2; exit 1; }
[[ "$(member .TwoWayChannelArn "${RCS}")" == *":${TOPIC_NAME}" ]] || { echo "FAIL: TwoWayChannelArn changed with the media triple: $(got .TwoWayChannelArn "${RCS}")" >&2; exit 1; }
FLOW=$(read_flow "${FLOW_ID}")
[ "$(member '[.definition.nodes[].name] | sort | join(",")' "${FLOW}")" = "In,OutString" ] || { echo "FAIL: the flow does not hold DefinitionString's definition, nodes: $(got '[.definition.nodes[]?.name] | sort | join(",")' "${FLOW}")" >&2; exit 1; }
GUARD=$(read_guardrail "${ASSISTANT_ID}" "${GUARD_ID}")
[ "$(member .wordPolicyConfig "${GUARD}")" = "null" ] || { echo "FAIL: the guardrail kept WordPolicyConfig after its removal: $(got .wordPolicyConfig "${GUARD}")" >&2; exit 1; }
[ "$(member '.topicPolicyConfig.topicsConfig[0].name' "${GUARD}")" = "t1" ] || { echo "FAIL: the guardrail lost TopicPolicyConfig: $(got .topicPolicyConfig "${GUARD}")" >&2; exit 1; }
[ "$(cc_record Schema)" = "${SCHEMA_PID}" ] || { echo "FAIL: the schema was replaced or left cc-api" >&2; exit 1; }
[ "$(cc_record Endpoint)" = "${ENDPOINT_PID}" ] || { echo "FAIL: the origin endpoint was replaced or left cc-api" >&2; exit 1; }
SCHEMA=$(read_schema)
[ "$(member .SchemaVersion "${SCHEMA}")" != "${SCHEMA_V2}" ] || { echo "FAIL: the schema still has version ${SCHEMA_V2} after its Content change" >&2; exit 1; }
[ "$(member '.Content | fromjson | .info.version' "${SCHEMA}")" = "2.0.0" ] || { echo "FAIL: the schema does not hold the new Content" >&2; exit 1; }
RECORDED=$(recorded_property Schema Description)
[ "${RECORDED}" = "null" ] || { echo "FAIL: the state still records the removed schema Description: ${RECORDED}" >&2; exit 1; }
[ "$(member .Description "${SCHEMA}")" = "cdkd integ schema new" ] || { echo "FAIL: AWS no longer keeps the removed schema Description: $(got .Description "${SCHEMA}")" >&2; exit 1; }
ENDPOINT=$(read_endpoint)
[ "$(member '(.DashManifests // []) | length' "${ENDPOINT}")" = "0" ] || { echo "FAIL: the endpoint kept DashManifests after its removal: $(got .DashManifests "${ENDPOINT}")" >&2; exit 1; }
[ "$(member '.HlsManifests[0].ManifestName' "${ENDPOINT}")" = "hls" ] || { echo "FAIL: the endpoint lost HlsManifests: $(got .HlsManifests "${ENDPOINT}")" >&2; exit 1; }
[ "$(cc_record Audit)" = "${AUDIT_PID}" ] || { echo "FAIL: the scheduled audit was replaced or left cc-api" >&2; exit 1; }
AUDIT=$(read_audit)
[ "$(member .frequency "${AUDIT}")" = "DAILY" ] || { echo "FAIL: the scheduled audit does not hold the new Frequency: $(got .frequency "${AUDIT}")" >&2; exit 1; }
[ "$(member .dayOfWeek "${AUDIT}")" = "null" ] || { echo "FAIL: the scheduled audit kept DayOfWeek after its removal: $(got .dayOfWeek "${AUDIT}")" >&2; exit 1; }
[ "$(cc_record GlueSchema)" = "${GLUE_PID}" ] || { echo "FAIL: the Glue schema was replaced or left cc-api" >&2; exit 1; }
GLUE=$(read_glue)
[ "$(member .Compatibility "${GLUE}")" = "FULL" ] || { echo "FAIL: the Glue schema does not hold the new Compatibility: $(got .Compatibility "${GLUE}")" >&2; exit 1; }
[ "$(member .Description "${GLUE}")" = "cdkd integ glue schema" ] || { echo "FAIL: AWS no longer keeps the removed Glue schema Description: $(got .Description "${GLUE}")" >&2; exit 1; }
RECORDED=$(recorded_property GlueSchema Description)
[ "${RECORDED}" = "null" ] || { echo "FAIL: the state still records the removed Glue schema Description: ${RECORDED}" >&2; exit 1; }
echo "    OK: the Glue schema took the new Compatibility and AWS keeps its Description"
echo "    OK: the audit runs daily without a DayOfWeek"
echo "    OK: new schema version beside the Description removal, AWS keeps the text, DASH gone and HLS kept — in place, on cc-api"
echo "    OK: media triple cleared, flow on DefinitionString, word policy gone, topic policy kept — in place, on cc-api"

echo "==> Destroy"
AUDIT_NOW=$(audit_config_role)
[[ "${AUDIT_NOW}" == *":role/${AUDIT_ROLE}" ]] || { echo "FAIL: the IoT audit configuration is no longer this run's; not destroying it" >&2; exit 1; }
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "RCS agent ${RCS_ID} still exists after destroy" aws pinpoint-sms-voice-v2 describe-rcs-agents --rcs-agent-ids "${RCS_ID}" --region "${REGION}"
assert_gone "opt-out list ${OPT_OUT_NAME} still exists after destroy" aws pinpoint-sms-voice-v2 describe-opt-out-lists --opt-out-list-names "${OPT_OUT_NAME}" --region "${REGION}"
assert_gone "flow ${FLOW_ID} still exists after destroy" aws bedrock-agent get-flow --flow-identifier "${FLOW_ID}" --region "${REGION}"
assert_gone "assistant ${ASSISTANT_ID} still exists after destroy" aws qconnect get-assistant --assistant-id "${ASSISTANT_ID}" --region "${REGION}"
assert_gone "schema ${SCHEMA_NAME} still exists after destroy" aws schemas describe-schema --registry-name "${SCHEMA_NAME}" --schema-name "${SCHEMA_NAME}" --region "${REGION}"
assert_gone "schema registry ${SCHEMA_NAME} still exists after destroy" aws schemas describe-registry --registry-name "${SCHEMA_NAME}" --region "${REGION}"
assert_gone "channel group ${MEDIA_NAME} still exists after destroy" aws mediapackagev2 get-channel-group --channel-group-name "${MEDIA_NAME}" --region "${REGION}"
assert_gone "bucket ${BUCKET_NAME} still exists after destroy" aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}"
assert_gone "topic ${TOPIC_NAME} still exists after destroy" aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "scheduled audit ${AUDIT_NAME} still exists after destroy" aws iot describe-scheduled-audit --scheduled-audit-name "${AUDIT_NAME}" --region "${REGION}"
assert_gone "Glue schema ${GLUE_NAME} still exists after destroy" aws glue get-schema --schema-id "RegistryName=${GLUE_NAME},SchemaName=${GLUE_NAME}" --region "${REGION}"
assert_gone "Glue registry ${GLUE_NAME} still exists after destroy" aws glue get-registry --registry-id "RegistryName=${GLUE_NAME}" --region "${REGION}"
AUDIT_AFTER=$(audit_config_role)
[ -z "${AUDIT_AFTER}" ] || { echo "FAIL: the IoT audit configuration still names a role after destroy" >&2; exit 1; }
assert_gone "${AUDIT_ROLE} still exists after destroy" aws iam get-role --role-name "${AUDIT_ROLE}"
assert_gone "${SMS_ROLE} still exists after destroy" aws iam get-role --role-name "${SMS_ROLE}"
assert_gone "${FLOW_ROLE} still exists after destroy" aws iam get-role --role-name "${FLOW_ROLE}"
assert_gone "state ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: every resource and the state are gone"
trap - EXIT INT TERM
cleanup
# Purge AFTER cleanup: its `aws s3 rm` of each key writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-removal-lifted-refusals state teardown"
echo ""
echo "[verify] PASS — cc-removal-lifted-refusals"
