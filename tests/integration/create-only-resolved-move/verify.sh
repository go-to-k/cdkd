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

STACK="CdkdCreateOnlyResolvedMoveExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STREAM_A="cdkd-integ-crm-source-a"
STREAM_B="cdkd-integ-crm-source-b"
ROLE_A="cdkd-integ-crm-spotfleet-a"
ROLE_B="cdkd-integ-crm-spotfleet-b"
SPOT_POLICY="arn:aws:iam::aws:policy/service-role/AmazonEC2SpotFleetTaggingRole"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

DELIVERY_STREAMS_SEEN=""
COMPUTE_ENVS_SEEN=""
QUEUES_SEEN=""

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -
}
state_fh() { # "<physicalId> <KinesisStreamARN>"
  state_json | jq -r '
    .resources | to_entries[] | select(.value.resourceType == "AWS::KinesisFirehose::DeliveryStream")
    | "\(.value.physicalId) \(.value.properties.KinesisStreamSourceConfiguration.KinesisStreamARN // "<absent>")"'
}
state_ce() { # "<logicalId> <physicalId> <SpotIamFleetRole>"
  state_json | jq -r '
    .resources | to_entries[] | select(.value.resourceType == "AWS::Batch::ComputeEnvironment")
    | "\(.key) \(.value.physicalId) \(.value.properties.ComputeResources.SpotIamFleetRole // "<absent>")"'
}
live_source() { # usage: live_source <delivery stream name>
  aws firehose describe-delivery-stream --delivery-stream-name "$1" --region "${REGION}" \
    --query 'DeliveryStreamDescription.Source.KinesisStreamSourceDescription.KinesisStreamARN' --output text
}
state_queue() { # the recorded job queue's physical id
  state_json | jq -r '
    .resources | to_entries[] | select(.value.resourceType == "AWS::Batch::JobQueue") | .value.physicalId'
}
queue_env() { # usage: queue_env <job queue arn or name>; the environment it sends jobs to
  aws batch describe-job-queues --job-queues "$1" --region "${REGION}" \
    --query 'jobQueues[0].computeEnvironmentOrder[0].computeEnvironment' --output text
}
ce_arn() { # usage: ce_arn <compute environment arn or name>
  aws batch describe-compute-environments --compute-environments "$1" --region "${REGION}" \
    --query 'computeEnvironments[0].computeEnvironmentArn' --output text
}
queue_rows() { # usage: queue_rows <job queue arn or name>; rows not DELETED
  local out
  out="$(aws batch describe-job-queues --job-queues "$1" --region "${REGION}" \
    --query 'jobQueues[?status!=`DELETED`].jobQueueArn' --output text)" || return 1
  printf '%s' "${out}" | tr -s '[:space:]' '\n' | grep -c . || true
}
wait_queue_gone() { # usage: wait_queue_gone "<desc>" <job queue arn or name>; 10 min cap
  local desc="$1" q="$2" i rows
  for i in $(seq 1 120); do
    rows="$(queue_rows "${q}")" || { echo "FAIL: ${desc}: describe-job-queues failed" >&2; exit 1; }
    if [ "${rows}" = "0" ]; then return 0; fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 10 min)" >&2
  exit 1
}
live_spot_role() { # usage: live_spot_role <compute environment arn or name>
  aws batch describe-compute-environments --compute-environments "$1" --region "${REGION}" \
    --query 'computeEnvironments[0].computeResources.spotIamFleetRole' --output text
}
# Batch answers an absent environment with an empty list, not an error: "gone" is a successful
# read with no row left that is not DELETED.
ce_rows() { # usage: ce_rows <compute environment arn or name>
  local out
  out="$(aws batch describe-compute-environments --compute-environments "$1" --region "${REGION}" \
    --query 'computeEnvironments[?status!=`DELETED`].computeEnvironmentArn' --output text)" || return 1
  printf '%s' "${out}" | tr -s '[:space:]' '\n' | grep -c . || true
}
wait_ce_gone() { # usage: wait_ce_gone "<desc>" <compute environment arn or name>; 10 min cap
  local desc="$1" ce="$2" i rows
  for i in $(seq 1 120); do
    rows="$(ce_rows "${ce}")" || { echo "FAIL: ${desc}: describe-compute-environments failed" >&2; exit 1; }
    if [ "${rows}" = "0" ]; then return 0; fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 10 min)" >&2
  exit 1
}
wait_gone() { # usage: wait_gone "<desc>" aws <service> <read-verb> [args...]; 5 min cap
  local desc="$1"
  shift
  local i
  for i in $(seq 1 60); do
    if gone_probe "$@"; then return 0; fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 5 min)" >&2
  exit 1
}

state_id() { # usage: state_id <logicalId>; the recorded physical id
  state_json | jq -r --arg id "$1" '.resources[$id].physicalId // empty'
}
instance_state() { # usage: instance_state <instance id>
  aws ec2 describe-instances --instance-ids "$1" --region "${REGION}" \
    --query 'Reservations[0].Instances[0].State.Name' --output text
}
assert_instance_gone() { # usage: assert_instance_gone "<desc>" <instance id>
  local st
  st="$(instance_state "$2")" || { echo "FAIL: $1: describe-instances failed" >&2; exit 1; }
  case "${st}" in shutting-down|terminated) ;; *) echo "FAIL: $1 (state ${st})" >&2; exit 1 ;; esac
}

INSTANCES_SEEN=""
cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] || [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for fh in ${DELIVERY_STREAMS_SEEN}; do
    aws firehose delete-delivery-stream --delivery-stream-name "${fh}" --region "${REGION}" >/dev/null 2>&1
  done
  for q in ${QUEUES_SEEN}; do
    aws batch update-job-queue --job-queue "${q}" --state DISABLED --region "${REGION}" >/dev/null 2>&1
    sleep 10
    aws batch delete-job-queue --job-queue "${q}" --region "${REGION}" >/dev/null 2>&1
  done
  for ce in ${COMPUTE_ENVS_SEEN}; do
    aws batch update-compute-environment --compute-environment "${ce}" --state DISABLED --region "${REGION}" >/dev/null 2>&1
    sleep 10
    aws batch delete-compute-environment --compute-environment "${ce}" --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${INSTANCES_SEEN}" ]; then
    # shellcheck disable=SC2086
    aws ec2 terminate-instances --instance-ids ${INSTANCES_SEEN} --region "${REGION}" >/dev/null 2>&1
  fi
  aws sns delete-topic --topic-arn "arn:aws:sns:${REGION}:$(aws sts get-caller-identity --query Account --output text 2>/dev/null):cdkd-integ-crm-hidden-lt" --region "${REGION}" >/dev/null 2>&1
  aws ec2 delete-launch-template --launch-template-name cdkd-integ-crm-hidden-lt --region "${REGION}" >/dev/null 2>&1
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  aws kinesis delete-stream --stream-name "${STREAM_A}" --enforce-consumer-deletion --region "${REGION}" >/dev/null 2>&1
  aws kinesis delete-stream --stream-name "${STREAM_B}" --enforce-consumer-deletion --region "${REGION}" >/dev/null 2>&1
  for role in "${ROLE_A}" "${ROLE_B}"; do
    aws iam detach-role-policy --role-name "${role}" --policy-arn "${SPOT_POLICY}" >/dev/null 2>&1
    aws iam delete-role --role-name "${role}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
wait_gone "stream ${STREAM_A} left by an earlier run" aws kinesis describe-stream-summary --stream-name "${STREAM_A}" --region "${REGION}"
wait_gone "stream ${STREAM_B} left by an earlier run" aws kinesis describe-stream-summary --stream-name "${STREAM_B}" --region "${REGION}"
assert_gone "role ${ROLE_A} left by an earlier run" aws iam get-role --role-name "${ROLE_A}"
assert_gone "role ${ROLE_B} left by an earlier run" aws iam get-role --role-name "${ROLE_B}"

echo "==> Phase 1: deploy baseline (stream ${STREAM_A}, role ${ROLE_A})"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

P1_FH="$(state_fh)"
FH_A="${P1_FH%% *}"
DELIVERY_STREAMS_SEEN="${FH_A}"
case "${P1_FH##* }" in */"${STREAM_A}") ;; *)
  echo "FAIL: Phase 1: state records the source as '${P1_FH##* }', expected stream ${STREAM_A}" >&2; exit 1 ;;
esac
P1_CE="$(state_ce)"
read -r CE_ID CE_A CE_A_ROLE <<<"${P1_CE}"
COMPUTE_ENVS_SEEN="${CE_A}"
case "${CE_A_ROLE}" in */"${ROLE_A}") ;; *)
  echo "FAIL: Phase 1: state records the spot fleet role as '${CE_A_ROLE}', expected ${ROLE_A}" >&2; exit 1 ;;
esac
LIVE_CE_A="$(live_spot_role "${CE_A}")"
case "${LIVE_CE_A}" in */"${ROLE_A}") ;; *)
  echo "FAIL: Phase 1: compute environment ${CE_A} uses spot fleet role '${LIVE_CE_A}', expected ${ROLE_A}" >&2; exit 1 ;;
esac
QUEUE="$(state_queue)"
QUEUES_SEEN="${QUEUE}"
if [ -z "${QUEUE}" ]; then
  echo "FAIL: Phase 1: state records no job queue" >&2; exit 1
fi
P1_QUEUE_ENV="$(queue_env "${QUEUE}")"
if [ "${P1_QUEUE_ENV}" != "$(ce_arn "${CE_A}")" ]; then
  echo "FAIL: Phase 1: job queue ${QUEUE} sends to '${P1_QUEUE_ENV}', not ${CE_A}" >&2; exit 1
fi
echo "    delivery stream ${FH_A} reads ${STREAM_A}; compute environment ${CE_ID} uses ${ROLE_A}; the job queue sends to it"

LT_INSTANCE_A="$(state_id LtInstance)"
HIDDEN_INSTANCE_A="$(state_id HiddenInstance)"
INSTANCES_SEEN="${LT_INSTANCE_A} ${HIDDEN_INSTANCE_A}"
if [ -z "${LT_INSTANCE_A}" ] || [ -z "${HIDDEN_INSTANCE_A}" ]; then
  echo "FAIL: Phase 1: state records no launch template instances" >&2; exit 1
fi

echo "==> Phase 1a: the same app again under --require-approval destructive, with nobody to answer"
TOPIC_A="$(state_id HiddenTopic)"
if [ -z "${TOPIC_A}" ]; then echo "FAIL: Phase 1a: state records no topic" >&2; exit 1; fi
P1B="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --require-approval destructive </dev/null 2>&1)" || {
  printf '%s\n' "${P1B:-}" | sed 's/^/  /'
  echo "FAIL: #9086: an unchanged NoEcho value asked for a destructive approval (output above)" >&2
  exit 1
}
if grep -qE "was not approved|may be replaced" <<<"${P1B}"; then
  printf '%s\n' "${P1B}" | sed 's/^/  /'
  echo "FAIL: #9086: an unchanged NoEcho value was taken for a replacement (output above)" >&2
  exit 1
fi
if [ "$(state_id HiddenTopic)" != "${TOPIC_A}" ] || [ "$(state_id HiddenInstance)" != "${HIDDEN_INSTANCE_A}" ]; then
  echo "FAIL: #9086: a resource reading an unchanged NoEcho value was replaced" >&2; exit 1
fi
echo "    nothing asked, nothing replaced"

echo "==> Phase 1b: rename only the role, with nobody to answer the question asked during the deploy"
set +e
P1B="$(env -u CDKD_TEST_UPDATE CDKD_TEST_ROLE_ONLY=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --require-approval destructive \
  --allow-change AWS::IAM::Role </dev/null 2>&1 | sed $'s/\x1b\\[[0-9;]*m//g')"
P1B_RC=$?
set -e
if [ "${P1B_RC}" -eq 0 ]; then
  printf '%s\n' "${P1B}" | sed 's/^/  /'
  echo "FAIL: #9095: the deploy went on after a replacement nobody approved (output above)" >&2
  exit 1
fi
if ! grep -qF "${CE_ID}: the create-only ComputeResources moved once resolved, and the replacement was not approved" <<<"${P1B}"; then
  printf '%s\n' "${P1B}" | sed 's/^/  /'
  echo "FAIL: #9095: the deploy did not stop on the compute environment's unapproved replacement (output above)" >&2
  exit 1
fi
read -r _ CE_1B CE_1B_ROLE <<<"$(state_ce)"
if [ "${CE_1B}" != "${CE_A}" ] || [ "${CE_1B_ROLE}" != "${CE_A_ROLE}" ]; then
  echo "FAIL: #9095: state records compute environment ${CE_1B} with role ${CE_1B_ROLE}, expected ${CE_A} with ${CE_A_ROLE}" >&2; exit 1
fi
if [ "$(live_spot_role "${CE_A}")" != "${LIVE_CE_A}" ]; then
  echo "FAIL: #9095: the kept compute environment no longer uses ${ROLE_A}" >&2; exit 1
fi
wait_gone "role ${ROLE_B} survived the rollback" aws iam get-role --role-name "${ROLE_B}"
echo "    the deploy stopped, the compute environment and its record are unchanged, the new role is gone"

echo "==> Phase 2: diff with the stream and the role renamed"
P2_PLAIN="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 | sed $'s/\x1b\\[[0-9;]*m//g')"
P2_ROW="$(grep -E '^ +- KinesisStreamSourceConfiguration:' <<<"${P2_PLAIN}" || true)"
if ! grep -qF '[replacement propagated]' <<<"${P2_ROW}"; then
  printf '%s\n' "${P2_PLAIN}" | sed 's/^/  /'
  echo "FAIL: #8609: no propagated KinesisStreamSourceConfiguration row in the diff (output above)" >&2
  exit 1
fi
if ! grep -qF '[may require replacement]' <<<"${P2_ROW}"; then
  printf '%s\n' "${P2_PLAIN}" | sed 's/^/  /'
  echo "FAIL: #8609: the formatArn-built Firehose source is not previewed as a possible replacement: ${P2_ROW}" >&2
  exit 1
fi
set +e
P2_DESTRUCTIVE="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail-on destructive 2>&1)"
P2_RC=$?
set -e
if ! grep -qE 'AWS::EC2::Instance .*LtInstance may be replaced' <<<"${P2_DESTRUCTIVE}"; then
  printf '%s\n' "${P2_DESTRUCTIVE}" | sed 's/^/  /'
  echo "FAIL: #9079: the instance reading the new launch template version is not reported as a possible replacement (output above)" >&2
  exit 1
fi
if ! grep -qE '^ +\[~\] LtInstanceId ' <<<"${P2_PLAIN}"; then
  printf '%s\n' "${P2_PLAIN}" | sed 's/^/  /'
  echo "FAIL: #9079: the reader of the replaced instance is missing from the diff (output above)" >&2
  exit 1
fi
if grep -qE 'HiddenInstance (may|will) be replaced' <<<"${P2_DESTRUCTIVE}"; then
  printf '%s\n' "${P2_DESTRUCTIVE}" | sed 's/^/  /'
  echo "FAIL: #9079: an unchanged NoEcho value is reported as a possible replacement (output above)" >&2
  exit 1
fi
if [ "${P2_RC}" -ne 1 ]; then
  echo "FAIL: #8609: diff --fail-on destructive exited ${P2_RC}, expected 1" >&2
  exit 1
fi
echo "    diff previews the formatArn-built source as a possible replacement; --fail-on destructive exits 1"

echo "==> Phase 3: deploy the stream and role renames"
# The stream is stateful, so its replacement needs --force-stateful-recreation.
P3_PLAIN="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes 2>&1 | sed $'s/\x1b\\[[0-9;]*m//g')" || {
  printf '%s\n' "${P3_PLAIN:-}" | sed 's/^/  /'
  echo "FAIL: #8609: the rename deploy failed (output above)" >&2
  exit 1
}
printf '%s\n' "${P3_PLAIN}" | sed 's/^/  /'
if ! grep -qE 'Replacing Fh \(AWS::KinesisFirehose::DeliveryStream\) - immutable properties changed: KinesisStreamSourceConfiguration' <<<"${P3_PLAIN}"; then
  echo "FAIL: #8609: the delivery stream was not replaced through KinesisStreamSourceConfiguration (output above)" >&2
  exit 1
fi
if ! grep -qF "${CE_ID}: the create-only ComputeResources moved once resolved" <<<"${P3_PLAIN}"; then
  echo "FAIL: #8609: the compute environment's moved spot fleet role was not decided once resolved (output above)" >&2
  exit 1
fi
if ! grep -qE "Replacing ${CE_ID} \(AWS::Batch::ComputeEnvironment\) - immutable properties changed: ComputeResources" <<<"${P3_PLAIN}"; then
  echo "FAIL: #8609: the compute environment was not replaced through ComputeResources (output above)" >&2
  exit 1
fi

P3_FH="$(state_fh)"
FH_B="${P3_FH%% *}"
DELIVERY_STREAMS_SEEN="${FH_A} ${FH_B}"
if [ "${FH_B}" = "${FH_A}" ]; then
  echo "FAIL: #8609: state still records the old delivery stream ${FH_A}" >&2
  exit 1
fi
case "${P3_FH##* }" in */"${STREAM_B}") ;; *)
  echo "FAIL: #8609: state records the source as '${P3_FH##* }', expected stream ${STREAM_B}" >&2; exit 1 ;;
esac
LIVE_B="$(live_source "${FH_B}")"
if [ "${LIVE_B}" != "${P3_FH##* }" ]; then
  echo "FAIL: #8609: delivery stream ${FH_B} reads '${LIVE_B}' while state records '${P3_FH##* }'" >&2
  exit 1
fi

P3_CE="$(state_ce)"
read -r _ CE_B CE_B_ROLE <<<"${P3_CE}"
COMPUTE_ENVS_SEEN="${CE_A} ${CE_B}"
if [ "${CE_B}" = "${CE_A}" ]; then
  echo "FAIL: #8609: state still records the old compute environment ${CE_A}" >&2
  exit 1
fi
case "${CE_B_ROLE}" in */"${ROLE_B}") ;; *)
  echo "FAIL: #8609: state records the spot fleet role as '${CE_B_ROLE}', expected ${ROLE_B}" >&2; exit 1 ;;
esac
LIVE_CE_B="$(live_spot_role "${CE_B}")"
if [ "${LIVE_CE_B}" != "${CE_B_ROLE}" ]; then
  echo "FAIL: #8609: compute environment ${CE_B} uses '${LIVE_CE_B}' while state records '${CE_B_ROLE}'" >&2
  exit 1
fi

P3_QUEUE="$(state_queue)"
if [ "${P3_QUEUE}" != "${QUEUE}" ]; then
  echo "FAIL: #8609: the job queue was replaced (${QUEUE} -> ${P3_QUEUE}); it must be updated in place" >&2; exit 1
fi
P3_QUEUE_ENV="$(queue_env "${QUEUE}")"
CE_B_ARN="$(ce_arn "${CE_B}")"
if [ "${P3_QUEUE_ENV}" != "${CE_B_ARN}" ]; then
  echo "FAIL: #8609: job queue ${QUEUE} sends to '${P3_QUEUE_ENV}', not the replacement ${CE_B_ARN}" >&2; exit 1
fi
P3_STATE_QUEUE_ENV="$(state_json | jq -r --arg q "${QUEUE}" '
  .resources | to_entries[] | select(.value.physicalId == $q) | .value.properties.ComputeEnvironmentOrder[0].ComputeEnvironment')"
if [ "${P3_STATE_QUEUE_ENV}" != "${CE_B_ARN}" ]; then
  echo "FAIL: #8609: state records the job queue sending to '${P3_STATE_QUEUE_ENV}', not ${CE_B_ARN}" >&2; exit 1
fi

LT_INSTANCE_B="$(state_id LtInstance)"
LT_ID="$(state_id Lt)"
HIDDEN_INSTANCE_B="$(state_id HiddenInstance)"
INSTANCES_SEEN="${LT_INSTANCE_A} ${LT_INSTANCE_B} ${HIDDEN_INSTANCE_A} ${HIDDEN_INSTANCE_B}"
if [ "${LT_INSTANCE_B}" = "${LT_INSTANCE_A}" ]; then
  echo "FAIL: #9079: the instance was not replaced for the new launch template version" >&2; exit 1
fi
if [ "${HIDDEN_INSTANCE_B}" != "${HIDDEN_INSTANCE_A}" ]; then
  echo "FAIL: #9079: the instance reading an unchanged NoEcho value was replaced" >&2; exit 1
fi
LT_HOPS="$(aws ec2 describe-instances --instance-ids "${LT_INSTANCE_B}" --region "${REGION}" \
  --query 'Reservations[0].Instances[0].MetadataOptions.HttpPutResponseHopLimit' --output text)"
if [ "${LT_HOPS}" != "3" ]; then
  echo "FAIL: #9079: the replacement has hop limit '${LT_HOPS}', expected 3 from the new version" >&2; exit 1
fi
assert_instance_gone "the old instance ${LT_INSTANCE_A} survived the replacement" "${LT_INSTANCE_A}"

wait_gone "the old delivery stream ${FH_A} survived the replacement" \
  aws firehose describe-delivery-stream --delivery-stream-name "${FH_A}" --region "${REGION}"
wait_ce_gone "the old compute environment ${CE_A} survived the replacement" "${CE_A}"
wait_gone "the old spot fleet role ${ROLE_A} survived the replacement" aws iam get-role --role-name "${ROLE_A}"
echo "    delivery stream replaced (${FH_A} -> ${FH_B}) onto ${STREAM_B}; compute environment replaced onto ${ROLE_B}; the job queue re-pointed; state agrees with AWS"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

wait_gone "delivery stream ${FH_B} still exists after destroy" \
  aws firehose describe-delivery-stream --delivery-stream-name "${FH_B}" --region "${REGION}"
wait_queue_gone "job queue ${QUEUE} still exists after destroy" "${QUEUE}"
wait_ce_gone "compute environment ${CE_B} still exists after destroy" "${CE_B}"
wait_gone "stream ${STREAM_A} still exists after destroy" \
  aws kinesis describe-stream-summary --stream-name "${STREAM_A}" --region "${REGION}"
wait_gone "stream ${STREAM_B} still exists after destroy" \
  aws kinesis describe-stream-summary --stream-name "${STREAM_B}" --region "${REGION}"
assert_instance_gone "instance ${LT_INSTANCE_B} still exists after destroy" "${LT_INSTANCE_B}"
assert_instance_gone "instance ${HIDDEN_INSTANCE_B} still exists after destroy" "${HIDDEN_INSTANCE_B}"
assert_gone "topic ${TOPIC_A} still exists after destroy" aws sns get-topic-attributes --topic-arn "${TOPIC_A}" --region "${REGION}"
assert_gone "launch template cdkd-integ-crm-hidden-lt still exists after destroy" \
  aws ec2 describe-launch-templates --launch-template-names cdkd-integ-crm-hidden-lt --region "${REGION}"
assert_gone "launch template ${LT_ID} still exists after destroy" \
  aws ec2 describe-launch-templates --launch-template-ids "${LT_ID}" --region "${REGION}"
assert_gone "role ${ROLE_B} still exists after destroy" aws iam get-role --role-name "${ROLE_B}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    delivery stream, compute environment, streams, roles and cdkd state removed"

echo "[verify] PASS — create-only values that move once resolved replace their readers (#8609), all 4 phases passed"
