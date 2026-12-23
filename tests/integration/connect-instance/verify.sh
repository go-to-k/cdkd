#!/usr/bin/env bash
# Connect caps instance creates/deletes per 30 days: do not loop. The alias is global, so run in
# ONE region at a time.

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

STACK="CdkdConnectInstanceExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DRIFT_JSON="${TMPDIR:-/tmp}/cdkd-connect-drift.$$.json"

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
INSTANCE_ALIAS="cdkd-connect-${ACCOUNT}"
BUCKET_NAME="cdkd-connect-integ-${ACCOUNT}-${REGION}"

instance_id_by_alias() { # -> the instance id, or "None"
  # JSON, not --output text: text applies --query per page, so a second page would print "None"
  # beside the real id.
  local listing
  listing="$(aws connect list-instances --region "${REGION}" --output json)" || return 1
  jq -r --arg a "${INSTANCE_ALIAS}" 'first(.InstanceSummaryList[] | select(.InstanceAlias == $a) | .Id) // "None"' <<<"${listing}"
}

reap_instance() {
  (
    set +eu
    LEFT_ID="$(instance_id_by_alias)" || { echo "WARN: cleanup could not list Connect instances — ${INSTANCE_ALIAS} may still exist and MUST be checked" >&2; exit 0; }
    [ "${LEFT_ID}" = "None" ] && exit 0
    DELETE_ERR=""
    for _ in $(seq 1 40); do
      DELETE_ERR="$(aws connect delete-instance --instance-id "${LEFT_ID}" --region "${REGION}" 2>&1 >/dev/null)" && break
      grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${DELETE_ERR}" && break
      sleep 15
    done
    # The alias is reused by the next deploy, so wait for the delete to settle.
    for _ in $(seq 1 60); do
      gone_probe aws connect describe-instance --instance-id "${LEFT_ID}" --region "${REGION}" && exit 0
      sleep 5
    done
    echo "WARN: cleanup could not delete Connect instance ${LEFT_ID} (${INSTANCE_ALIAS}) — it MUST be checked. Last AWS error: ${DELETE_ERR}" >&2
  )
}

CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DRIFT_JSON}"
  # Exact names only: refuse the sweep when the account lookup came back empty.
  case "${ACCOUNT}" in
    [0-9]?*)
      reap_instance
      aws s3 rb "s3://${BUCKET_NAME}" --force --region "${REGION}" >/dev/null 2>&1 || true
      # Connect creates this log group when contact-flow logs are turned on, and deleting the
      # instance leaves it.
      aws logs delete-log-group --log-group-name "/aws/connect/${INSTANCE_ALIAS}" \
        --region "${REGION}" >/dev/null 2>&1 || true
      for lg in $(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${STACK}" \
        --region "${REGION}" --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
        aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "WARN: teardown sweep refused — account id '${ACCOUNT}' is not usable" >&2
      ;;
  esac
  if [ -x "${LOCAL_DIST}" ] || [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

unset CDKD_TEST_USER
CDKD_TEST_PASSWORD="Aa1!$(openssl rand -hex 12)"
export CDKD_TEST_PASSWORD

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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

echo "==> Phase 1: deploy the Connect instance + storage config"
T0="$(date +%s)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_ATTRS_REMOVED node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
DEPLOY_SECS=$(( $(date +%s) - T0 ))

INSTANCE_ID="$(instance_id_by_alias)"
if [ -z "${INSTANCE_ID}" ] || [ "${INSTANCE_ID}" = "None" ]; then
  echo "FAIL: no Connect instance with alias ${INSTANCE_ALIAS} after deploy" >&2
  exit 1
fi
STATUS="$(aws connect describe-instance --instance-id "${INSTANCE_ID}" --region "${REGION}" \
  --query 'join(`/`, [Instance.InstanceStatus, to_string(Instance.InboundCallsEnabled), to_string(Instance.OutboundCallsEnabled)])' --output text)"
if [ "${STATUS}" != "ACTIVE/true/true" ]; then
  echo "FAIL: instance status/inbound/outbound is '${STATUS}', expected ACTIVE/true/true" >&2
  exit 1
fi
flow_logs() {
  aws connect describe-instance-attribute --instance-id "${INSTANCE_ID}" --attribute-type CONTACTFLOW_LOGS \
    --region "${REGION}" --query 'Attribute.Value' --output text || return 1
}
early_media() {
  aws connect describe-instance-attribute --instance-id "${INSTANCE_ID}" --attribute-type EARLY_MEDIA \
    --region "${REGION}" --query 'Attribute.Value' --output text || return 1
}
instance_tag() {
  aws connect describe-instance --instance-id "${INSTANCE_ID}" --region "${REGION}" --output json \
    | jq -r '.Instance.Tags["cdkd-integ"] // "None"' || return 1
}
state_output() { # $1 = output key
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg k "$1" '.outputs[$k] // empty'
}
dependents() {
  local flows lambdas
  flows="$(aws connect list-contact-flows --instance-id "${INSTANCE_ID}" --region "${REGION}" --output json \
    | jq '[.ContactFlowSummaryList[] | select(.Name == "cdkd-integ-disconnect")] | length')" || return 1
  lambdas="$(aws connect list-lambda-functions --instance-id "${INSTANCE_ID}" --region "${REGION}" --output json \
    | jq --arg s "${STACK}" '[.LambdaFunctions[] | select(contains($s))] | length')" || return 1
  echo "${flows} ${lambdas}"
}
check_service_role_output() {
  local want got
  want="$(aws connect describe-instance --instance-id "${INSTANCE_ID}" --region "${REGION}" \
    --query 'Instance.ServiceRole' --output text)" || return 1
  got="$(state_output ServiceRole)" || return 1
  if [ -z "${got}" ] || [ "${got}" != "${want}" ] || [ "${want}" = "None" ]; then
    echo "FAIL: ServiceRole output is '${got}', the instance reports '${want}'" >&2
    exit 1
  fi
}
transcript_target() { # -> "<count> <association-id> <bucket>/<prefix>"
  aws connect list-instance-storage-configs --instance-id "${INSTANCE_ID}" --resource-type CHAT_TRANSCRIPTS \
    --region "${REGION}" --output json \
    | jq -r '"\(.StorageConfigs | length) \(.StorageConfigs[0].AssociationId) \(.StorageConfigs[0].S3Config.BucketName)/\(.StorageConfigs[0].S3Config.BucketPrefix)"' \
    || return 1
}
if [ "$(flow_logs)" != "false" ]; then
  echo "FAIL: CONTACTFLOW_LOGS is '$(flow_logs)' after the baseline deploy, expected false" >&2
  exit 1
fi
if [ "$(early_media)" != "false" ] || [ "$(instance_tag)" != "base" ]; then
  echo "FAIL: EARLY_MEDIA/tag is '$(early_media)/$(instance_tag)' after the baseline deploy, expected false/base" >&2
  exit 1
fi
BY="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Instance.provisionedBy // "<absent>"')"
if [ "${BY}" != "sdk" ]; then
  echo "FAIL: Instance provisionedBy is '${BY}', expected 'sdk'" >&2
  exit 1
fi
if [ "$(dependents)" != "1 1" ]; then
  echo "FAIL: flow/Lambda association count is '$(dependents)', expected '1 1'" >&2
  exit 1
fi
check_service_role_output
TARGET_P1="$(transcript_target)"
read -r CONFIG_COUNT ASSOCIATION_ID TARGET <<<"${TARGET_P1}"
if [ "${CONFIG_COUNT}" != "1" ] || [ "${TARGET}" != "${BUCKET_NAME}/chat" ]; then
  echo "FAIL: chat transcript storage is '${TARGET_P1}', expected exactly one config at ${BUCKET_NAME}/chat" >&2
  exit 1
fi
echo "    instance ${INSTANCE_ID} ACTIVE, transcripts -> ${BUCKET_NAME}/chat (deploy took ${DEPLOY_SECS}s)"

echo "==> Phase 2: cdkd drift reports every Connect resource clean"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${DRIFT_JSON}" 2>/dev/null || true
if [ "$(jq -r 'if type == "array" and length > 0 then "yes" else "no" end' "${DRIFT_JSON}" 2>/dev/null)" != "yes" ]; then
  echo "FAIL: cdkd drift --json produced no stack report:" >&2
  cat "${DRIFT_JSON}" >&2
  exit 1
fi
connect_count() { # $1 = bucket (clean|drifted|notSupported)
  jq --arg b "$1" '[.[][$b][] | select(.type | startswith("AWS::Connect::"))] | length' "${DRIFT_JSON}"
}
if [ "$(connect_count drifted)" != "0" ] || [ "$(connect_count notSupported)" != "0" ] || [ "$(connect_count clean)" != "4" ]; then
  echo "FAIL: expected all four Connect resources CLEAN; drifted=$(connect_count drifted) unknown=$(connect_count notSupported) clean=$(connect_count clean)" >&2
  jq '[.[] | {drifted, notSupported}]' "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    all four Connect resources CLEAN"

echo "==> Phase 3: turn on contact-flow logs and move the transcript prefix"
T0="$(date +%s)"
env -u CDKD_TEST_ATTRS_REMOVED CDKD_TEST_UPDATE=true CDKD_TEST_USER=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
UPDATE_SECS=$(( $(date +%s) - T0 ))
if [ "$(instance_id_by_alias)" != "${INSTANCE_ID}" ]; then
  echo "FAIL: instance was REPLACED (${INSTANCE_ID} -> $(instance_id_by_alias))" >&2
  exit 1
fi
if [ "$(flow_logs)" != "true" ]; then
  echo "FAIL: CONTACTFLOW_LOGS is '$(flow_logs)' after the update, expected true" >&2
  exit 1
fi
if [ "$(early_media)" != "true" ] || [ "$(instance_tag)" != "updated" ]; then
  echo "FAIL: EARLY_MEDIA/tag is '$(early_media)/$(instance_tag)' after the update, expected true/updated" >&2
  exit 1
fi
if [ "$(transcript_target)" != "1 ${ASSOCIATION_ID} ${BUCKET_NAME}/chat-v2" ]; then
  echo "FAIL: chat transcript storage is '$(transcript_target)' after the update, expected '1 ${ASSOCIATION_ID} ${BUCKET_NAME}/chat-v2'" >&2
  exit 1
fi
AGENT_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -er '.resources.Agent.physicalId')"
agent_phone() { # -> "<auto accept>/<after contact work seconds>"
  aws connect describe-user --instance-id "${INSTANCE_ID}" --user-id "${AGENT_ID##*/}" --region "${REGION}" \
    --query 'join(`/`, [to_string(User.PhoneConfig.AutoAccept), to_string(User.PhoneConfig.AfterContactWorkTimeLimit)])' \
    --output text || return 1
}
if [ "$(agent_phone)" != "true/30" ]; then
  echo "FAIL: the agent's phone settings are '$(agent_phone)' after create, expected true/30" >&2
  exit 1
fi
echo "    updated in place: flow logs on, transcripts -> chat-v2 (update took ${UPDATE_SECS}s)"

echo "==> Phase 3b: drop ContactflowLogs and EarlyMedia from Attributes, and PhoneConfig from the agent"
CDKD_TEST_UPDATE=true CDKD_TEST_ATTRS_REMOVED=true CDKD_TEST_USER=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ "$(instance_id_by_alias)" != "${INSTANCE_ID}" ]; then
  echo "FAIL: instance was REPLACED by the member removal (${INSTANCE_ID} -> $(instance_id_by_alias))" >&2
  exit 1
fi
if [ "$(flow_logs)" != "false" ] || [ "$(early_media)" != "false" ]; then
  echo "FAIL: after removing them from Attributes, CONTACTFLOW_LOGS=$(flow_logs) EARLY_MEDIA=$(early_media), expected false false (#7901)" >&2
  exit 1
fi
if [ "$(agent_phone)" != "false/0" ]; then
  echo "FAIL: after removing PhoneConfig the agent's phone settings are '$(agent_phone)', expected false/0 (#8876)" >&2
  exit 1
fi
echo "    removed members turned off: flow logs and early media false, agent phone settings reset"

echo "==> Phase 4: destroy"
T0="$(date +%s)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
DESTROY_SECS=$(( $(date +%s) - T0 ))
for _ in $(seq 1 60); do
  gone_probe aws connect describe-instance --instance-id "${INSTANCE_ID}" --region "${REGION}" && break
  sleep 5
done
assert_gone "Connect instance ${INSTANCE_ID} still exists after destroy" \
  aws connect describe-instance --instance-id "${INSTANCE_ID}" --region "${REGION}"
assert_gone "bucket ${BUCKET_NAME} still exists after destroy" \
  aws s3api head-bucket --bucket "${BUCKET_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws logs delete-log-group --log-group-name "/aws/connect/${INSTANCE_ALIAS}" \
  --region "${REGION}" >/dev/null 2>&1 || true
echo "    destroyed (destroy took ${DESTROY_SECS}s)"

# UPDATE props on purpose: `true` attributes are written at readiness, without waiting for the
# instance's own defaults.
echo "==> Phase 5: re-deploy at once with the same alias, --no-wait"
T0="$(date +%s)"
env -u CDKD_TEST_ATTRS_REMOVED CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-wait
NOWAIT_SECS=$(( $(date +%s) - T0 ))
INSTANCE_ID="$(instance_id_by_alias)"
if [ -z "${INSTANCE_ID}" ] || [ "${INSTANCE_ID}" = "None" ]; then
  echo "FAIL: no Connect instance with alias ${INSTANCE_ALIAS} after the --no-wait re-deploy" >&2
  exit 1
fi
if [ "$(dependents)" != "1 1" ]; then
  echo "FAIL: flow/Lambda association count is '$(dependents)' after --no-wait, expected '1 1'" >&2
  exit 1
fi
check_service_role_output
if [ "$(flow_logs)" != "true" ] || [ "$(early_media)" != "true" ]; then
  echo "FAIL: after ACTIVE, CONTACTFLOW_LOGS=$(flow_logs) EARLY_MEDIA=$(early_media), expected true true" >&2
  exit 1
fi
echo "    --no-wait re-deploy with the same alias succeeded (took ${NOWAIT_SECS}s)"

T0="$(date +%s)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
DESTROY2_SECS=$(( $(date +%s) - T0 ))
assert_gone "Connect instance ${INSTANCE_ID} still exists after the second destroy" \
  aws connect describe-instance --instance-id "${INSTANCE_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after the second destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws logs delete-log-group --log-group-name "/aws/connect/${INSTANCE_ALIAS}" \
  --region "${REGION}" >/dev/null 2>&1 || true

trap - EXIT INT TERM
rm -f "${DRIFT_JSON}"
echo "[verify] PASS — Connect instance deployed (${DEPLOY_SECS}s), drift-clean, updated in place (${UPDATE_SECS}s), destroyed (${DESTROY_SECS}s), re-created with the same alias under --no-wait with attributes written at readiness (${NOWAIT_SECS}s), destroyed (${DESTROY2_SECS}s)"
