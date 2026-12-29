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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off
STACK="CdkdDriftCcUnsetKeysExample"
WORKGROUP="cdkd-integ-drift-cc-unset-keys"
SES_NAME="cdkd-integ-drift-cc-unset-keys"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-cc-unset-keys"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi
LOG="$(mktemp)"

cleanup() {
  rc=$?
  rm -f "${LOG:-}"
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

expect_exit() {
  local want="$1" got=0
  shift
  "$@" >"${LOG}" 2>&1 </dev/null || got=$?
  cat "${LOG}"
  if [ "${got}" -ne "${want}" ]; then
    echo "[verify] FAIL: expected exit ${want}, got ${got}: $*"
    exit 1
  fi
}

record_of() { # usage: record_of <logicalId> <key>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "
import json, sys
r = json.load(sys.stdin)['resources'][sys.argv[1]]
listed = sys.argv[2] in (r.get('ccUnsetKeysAtCapture') or [])
absent = sys.argv[2] not in (r.get('observedProperties') or {})
print(r.get('provisionedBy', ''), r['physicalId'], 'listed' if listed and absent else 'unlisted')" "$1" "$2"
}

cc_props() { # usage: cc_props <type> <identifier>
  aws cloudcontrol get-resource --type-name "$1" --identifier "$2" --region "${REGION}" \
    --query ResourceDescription.Properties --output text
}
cc_set() { # usage: cc_set <type> <identifier> <patch>
  local token status="" event
  token="$(aws cloudcontrol update-resource --type-name "$1" --identifier "$2" --patch-document "$3" \
    --region "${REGION}" --query ProgressEvent.RequestToken --output text </dev/null)" || return 1
  for _ in $(seq 1 60); do
    event="$(aws cloudcontrol get-resource-request-status --request-token "${token}" --region "${REGION}" \
      --query ProgressEvent --output json)" || return 1
    status="$(jq -r .OperationStatus <<<"${event}")"
    case "${status}" in
      SUCCESS) return 0 ;;
      FAILED) break ;;
    esac
    sleep 2
  done
  echo "[verify] FAIL: out-of-band update of $1 ended ${status}: $(jq -r .StatusMessage <<<"${event}")"
  exit 1
}

echo "[verify] step 2: cdkd deploy (phase v1: bucket, topic and alarm on the SDK route)"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never -c phase=v1 </dev/null

echo "[verify] step 3: move the bucket, topic and alarm to Cloud Control (phase v2)"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never -c phase=v2 \
  --recreate-via-cc-api CcBucket --recreate-via-cc-api CcTopic --recreate-via-cc-api CcAlarm \
  --force-stateful-recreation --yes </dev/null

read -r BUCKET_ROUTE BUCKET BUCKET_LISTED <<<"$(record_of CcBucket VersioningConfiguration)"
read -r TOPIC_ROUTE TOPIC TOPIC_LISTED <<<"$(record_of CcTopic DisplayName)"
read -r ALARM_ROUTE ALARM ALARM_LISTED <<<"$(record_of CcAlarm ActionConfiguration)"
read -r WG_ROUTE _WG_ID WG_LISTED <<<"$(record_of Wg Description)"
read -r LIST_ROUTE _LIST_ID LIST_LISTED <<<"$(record_of List AttributesSchema)"
read -r SET_ROUTE _SET_ID SET_LISTED <<<"$(record_of ConfigSet ContactListOptions)"
cc_props AWS::SES::ContactList "${SES_NAME}" | jq -e '.Topics[0].SubscriptionManagement == "DISABLED"' >/dev/null \
  || { echo "[verify] FAIL: the topic does not hold SubscriptionManagement DISABLED"; exit 1; }
echo "[verify] bucket=${BUCKET} (${BUCKET_ROUTE}, ${BUCKET_LISTED}) topic=${TOPIC} (${TOPIC_ROUTE}, ${TOPIC_LISTED}) workgroup (${WG_ROUTE}, ${WG_LISTED})"
for pair in "CcBucket:${BUCKET_ROUTE}:VersioningConfiguration" "CcTopic:${TOPIC_ROUTE}:DisplayName" "CcAlarm:${ALARM_ROUTE}:ActionConfiguration" "Wg:${WG_ROUTE}:Description" "List:${LIST_ROUTE}:AttributesSchema" "ConfigSet:${SET_ROUTE}:ContactListOptions"; do
  IFS=: read -r lid route key <<<"${pair}"
  [ "${route}" = "cc-api" ] || { echo "[verify] FAIL: ${lid} is not routed through Cloud Control (${route})"; exit 1; }
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "
import json, sys
r = json.load(sys.stdin)['resources'][sys.argv[1]]
sys.exit(0 if sys.argv[2] not in (r.get('observedProperties') or {}) else 1)" "${lid}" "${key}" \
    || { echo "[verify] FAIL: ${lid}: the snapshot already holds ${key}; the fixture no longer reaches #8224"; exit 1; }
done

echo "[verify] step 4: cdkd drift is clean after the deploy (no phantom drift on unset keys)"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 5: set the six properties out of band"
aws s3api put-bucket-versioning --bucket "${BUCKET}" --versioning-configuration Status=Enabled --region "${REGION}" </dev/null
aws sns set-topic-attributes --topic-arn "${TOPIC}" --attribute-name DisplayName --attribute-value oob --region "${REGION}" </dev/null
aws athena update-work-group --work-group "${WORKGROUP}" --description oob --region "${REGION}" </dev/null
# PutMetricAlarm replaces the whole definition: resend every other setting unchanged, actions
# disabled.
aws cloudwatch put-metric-alarm --alarm-name "${ALARM}" --region "${REGION}" --cli-input-json '{
  "ActionsEnabled": false,
  "MetricName": "NoPublishedSamples",
  "Namespace": "CdkdRemovalAudit",
  "Statistic": "Sum",
  "Period": 300,
  "EvaluationPeriods": 2,
  "Threshold": 17,
  "ComparisonOperator": "GreaterThanThreshold",
  "ActionConfiguration": {"AlarmTagsPropagation": {"Enabled": true, "IncludedTagKeys": ["audit"]}}
}' </dev/null
cc_set AWS::SES::ContactList "${SES_NAME}" '[{"op":"add","path":"/AttributesSchema","value":{"plan":"STRING"}}]'
cc_set AWS::SES::ConfigurationSet "${SES_NAME}" \
  '[{"op":"add","path":"/ContactListOptions","value":{"ListManagementOptions":{"ContactListName":"'"${SES_NAME}"'"}}}]'
cc_props AWS::SES::ContactList "${SES_NAME}" | jq -e '.AttributesSchema.plan == "STRING"' >/dev/null \
  || { echo "[verify] FAIL: the attributes schema was not set"; exit 1; }
cc_props AWS::SES::ConfigurationSet "${SES_NAME}" | jq -e 'has("ContactListOptions")' >/dev/null \
  || { echo "[verify] FAIL: the contact list options were not set"; exit 1; }

read_alarm() {
  aws cloudwatch describe-alarms --alarm-names "${ALARM}" --region "${REGION}" --output json
}
read_alarm | jq -e '.MetricAlarms | length == 1 and .[0].ActionConfiguration.AlarmTagsPropagation.Enabled == true' >/dev/null \
  || { echo "[verify] FAIL: alarm tag propagation was not enabled"; exit 1; }

echo "[verify] step 6: cdkd drift reports all six (#8224)"
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
for needle in "CcBucket (AWS::S3::Bucket)" "VersioningConfiguration" "CcTopic (AWS::SNS::Topic)" "DisplayName" "CcAlarm (AWS::CloudWatch::Alarm)" "ActionConfiguration" "Wg (AWS::Athena::WorkGroup)" "Description" "List (AWS::SES::ContactList)" "AttributesSchema" "ConfigSet (AWS::SES::ConfigurationSet)" "ContactListOptions"; do
  grep -qF "${needle}" "${LOG}" || { echo "[verify] FAIL: drift did not report ${needle} (#8224)"; exit 1; }
done

for pair in "CcBucket:${BUCKET_LISTED}" "CcTopic:${TOPIC_LISTED}" "CcAlarm:${ALARM_LISTED}" "Wg:${WG_LISTED}" "List:${LIST_LISTED}" "ConfigSet:${SET_LISTED}"; do
  IFS=: read -r lid listed <<<"${pair}"
  [ "${listed}" = "listed" ] || { echo "[verify] FAIL: ${lid}: the capture did not record its unset property (#8224)"; exit 1; }
done

echo "[verify] step 7: revert the workgroup, topic, alarm, contact list and configuration set, refuse the bucket"
expect_exit 2 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
grep -qF "⊘ CcBucket (AWS::S3::Bucket): NOT reverted — VersioningConfiguration was not set when cdkd recorded this resource and cannot be unset again: S3 cannot turn versioning off" "${LOG}" \
  || { echo "[verify] FAIL: no unset-key refusal for CcBucket"; exit 1; }
grep -qF "provider.update on CcTopic" "${LOG}" || { echo "[verify] FAIL: the topic was not reverted"; exit 1; }
grep -qF "provider.update on CcAlarm" "${LOG}" || { echo "[verify] FAIL: the alarm was not reverted"; exit 1; }
read_alarm | jq -e '.MetricAlarms | length == 1 and .[0].ActionConfiguration == null and .[0].ActionsEnabled == false' >/dev/null \
  || { echo "[verify] FAIL: the alarm did not return to its original configuration"; exit 1; }
grep -qF "provider.update on Wg" "${LOG}" || { echo "[verify] FAIL: the workgroup was not reverted"; exit 1; }
for lid in List ConfigSet; do
  grep -qF "provider.update on ${lid}" "${LOG}" || { echo "[verify] FAIL: ${lid} was not reverted"; exit 1; }
done
cc_props AWS::SES::ContactList "${SES_NAME}" |
  jq -e '(has("AttributesSchema") | not) and .Topics[0].SubscriptionManagement == "DISABLED"' >/dev/null \
  || { echo "[verify] FAIL: the attributes schema was not cleared alone"; exit 1; }
cc_props AWS::SES::ConfigurationSet "${SES_NAME}" | jq -e 'has("ContactListOptions") | not' >/dev/null \
  || { echo "[verify] FAIL: the contact list options were not cleared"; exit 1; }
if grep -qF "provider.update on CcBucket" "${LOG}"; then
  echo "[verify] FAIL: the plan announced an update for a refused resource"
  exit 1
fi
LIVE_VERSIONING="$(aws s3api get-bucket-versioning --bucket "${BUCKET}" --region "${REGION}" --query Status --output text)"
[ "${LIVE_VERSIONING}" = "Enabled" ] || { echo "[verify] FAIL: bucket versioning changed (${LIVE_VERSIONING}); nothing should have been sent"; exit 1; }
LIVE_DISPLAY="$(aws sns get-topic-attributes --topic-arn "${TOPIC}" --region "${REGION}" --query Attributes.DisplayName --output text)"
[ -z "${LIVE_DISPLAY}" ] || { echo "[verify] FAIL: topic DisplayName was not reset (${LIVE_DISPLAY})"; exit 1; }
LIVE_DESC="$(aws athena get-work-group --work-group "${WORKGROUP}" --region "${REGION}" --query 'WorkGroup.Description' --output text)"
case "${LIVE_DESC}" in
  ""|None) ;;
  *) echo "[verify] FAIL: the workgroup description was not removed (${LIVE_DESC})"; exit 1 ;;
esac

echo "[verify] step 8: cdkd drift --accept records the bucket, topic and configuration set values; drift is clean"
aws sns set-topic-attributes --topic-arn "${TOPIC}" --attribute-name DisplayName --attribute-value accepted --region "${REGION}" </dev/null
# Left set for the destroy: SES refuses to delete the list before the configuration set.
cc_set AWS::SES::ConfigurationSet "${SES_NAME}" \
  '[{"op":"add","path":"/ContactListOptions","value":{"ListManagementOptions":{"ContactListName":"'"${SES_NAME}"'"}}}]'
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
grep -qF "DisplayName" "${LOG}" || { echo "[verify] FAIL: second topic drift missing"; exit 1; }
grep -qF "ContactListOptions" "${LOG}" || { echo "[verify] FAIL: second configuration set drift missing"; exit 1; }
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --accept --yes
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 9: cdkd destroy"
if aws sesv2 delete-contact-list --contact-list-name "${SES_NAME}" --region "${REGION}" >"${LOG}" 2>&1 </dev/null; then
  echo "[verify] FAIL: SES deleted a contact list a configuration set names"; exit 1
fi
grep -qF "is used by ConfigurationSet" "${LOG}" || { echo "[verify] FAIL: list delete failed for another reason: $(cat "${LOG}")"; exit 1; }
echo "[verify] SES refused the list's delete: $(cat "${LOG}")"
expect_exit 0 ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
SET_LINE="$(grep -nF "AWS::SES::ConfigurationSet" "${LOG}" | grep -F deleted | cut -d: -f1)" || SET_LINE=""
LIST_LINE="$(grep -nF "AWS::SES::ContactList" "${LOG}" | grep -F deleted | cut -d: -f1)" || LIST_LINE=""
if [ -z "${SET_LINE}" ] || [ -z "${LIST_LINE}" ] || [ "${SET_LINE}" -ge "${LIST_LINE}" ]; then
  echo "[verify] FAIL: the configuration set was not deleted before the contact list"; exit 1
fi
assert_gone "bucket ${BUCKET} leaked" aws s3api head-bucket --bucket "${BUCKET}" --region "${REGION}"
assert_gone "topic ${TOPIC} leaked" aws sns get-topic-attributes --topic-arn "${TOPIC}" --region "${REGION}"
read_alarm | jq -e '.MetricAlarms == []' >/dev/null || { echo "[verify] FAIL: alarm survived destroy"; exit 1; }
assert_gone "workgroup ${WORKGROUP} leaked" aws athena get-work-group --work-group "${WORKGROUP}" --region "${REGION}"
assert_gone "contact list leaked" aws sesv2 get-contact-list --contact-list-name "${SES_NAME}" --region "${REGION}"
assert_gone "configuration set leaked" aws sesv2 get-configuration-set --configuration-set-name "${SES_NAME}" --region "${REGION}"
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>"${LOG}"; then
  echo "[verify] FAIL: state.json survived the destroy"
  exit 1
fi
grep -qE 'Not Found|404' "${LOG}" || { echo "[verify] FAIL: state probe undetermined: $(cat "${LOG}")"; exit 1; }

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS"
