#!/usr/bin/env bash
# verify.sh — issue #7000: changing a TableV2 (`AWS::DynamoDB::GlobalTable`)
# stream view type failed every deploy with "Table already has an enabled
# stream", because the provider sent the new view type to an enabled stream.
# CloudFormation disables the stream and enables the new one. Phases:
#   1. deploy NEW_IMAGE with a Lambda consumer -> the mapping reads the stream
#   2. NEW_AND_OLD_IMAGES                      -> a new stream arn, the
#      mapping moved onto it (issue #6999), state records it, drift clean
#   2b. Kinesis precision MILLISECOND -> MICROSECOND under --no-wait
#      (go-to-k/cdkd#7132) -> the deploy returns with the destination
#      UPDATING (ACTIVE is accepted and recorded: then 2c cannot reach the
#      pre-send wait)
#   2c. back to MILLISECOND at once, default wait -> succeeds (DynamoDB
#      refuses an update to a destination still UPDATING, so the update waits
#      for ACTIVE before it sends) and reads ACTIVE MILLISECOND
#   2d-2f (go-to-k/cdkd#7538, a second PROVISIONED table with a stream,
#      CloudFormation A/B on the issue):
#   2d. its WriteProvisionedThroughputSettings removed -> refused before any
#      call, the write auto-scaling and the stream untouched
#   2e. its BillingMode and stream removed (asserted ABSENT in the synthesized
#      template first) -> still PROVISIONED with its capacity and write
#      auto-scaling, the stream disabled
#   2f. BillingMode PAY_PER_REQUEST beside a queue SQS refuses -> the rollback
#      restores PROVISIONED (from the record's observed snapshot), its read
#      capacity and its write auto-scaling
#   2g. #8485: SeedTable8485 (write auto-scaling with SeedCapacity; multi-Region
#      strong consistency, which takes the Cloud Control route), its scaling
#      target changed out of band, then a replica-tag-only update: the target
#      must stay.
#   3. destroy                                 -> tables, mapping, function,
#      Kinesis stream and state gone

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------
cd "$(dirname "$0")"

STACK="CdkdGlobalTableStreamViewType"
TABLE="CdkdGlobalTableStreamViewType"
CONSUMER="cdkd-gt-stream-view-type-consumer"
KINESIS_STREAM="cdkd-gt-stream-view-type-7132"
REMOVAL_TABLE="CdkdGlobalTableRemoval7538"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SEED_TABLE="CdkdGlobalTableSeed8485"
SEED_REGIONS="us-east-1 us-east-2 us-west-2"
# The Phase 2g MRSC table's replica set is fixed to these three regions, which
# must include the stack's own region.
case " ${SEED_REGIONS} " in
  *" ${REGION} "*) ;;
  *) echo "FAIL: AWS_REGION=${REGION} is outside the MRSC regions (${SEED_REGIONS}) Phase 2g needs" >&2; exit 1 ;;
esac

# go-to-k/cdkd#8541: cdkd's destroy of an MRSC table fails ("Deletion of only one
# table replica is not supported ..."). Until that fix lands, remove every
# other replica in ONE UpdateTable first; the fix deletes this workaround.
seed_unreplicate() { # usage: seed_unreplicate -> 0 once the table has no replica left (or is gone)
  local others updates
  others="$(aws dynamodb describe-table --table-name "${SEED_TABLE}" --region "${REGION}" \
    --query "Table.Replicas[?RegionName!='${REGION}'].RegionName" --output text 2>/dev/null)" || return 0
  [ -n "${others}" ] && [ "${others}" != "None" ] || return 0
  updates="$(for r in ${others}; do printf '{"Delete":{"RegionName":"%s"}},' "${r}"; done)"
  aws dynamodb update-table --table-name "${SEED_TABLE}" --region "${REGION}" \
    --replica-updates "[${updates%,}]" >/dev/null || return 1
  for _ in $(seq 1 80); do
    [ "$(aws dynamodb describe-table --table-name "${SEED_TABLE}" --region "${REGION}" \
      --query "join(',', [Table.TableStatus, to_string(length(Table.Replicas || \`[]\`))])" --output text)" = "ACTIVE,0" ] && return 0
    sleep 15
  done
  return 1
}
seed_targets_sweep() { # deregister every scaling target of the table, in each MRSC region
  local rg dim
  for rg in ${SEED_REGIONS}; do
    for dim in $(aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
        --resource-ids "table/${SEED_TABLE}" --region "${rg}" \
        --query 'ScalableTargets[].ScalableDimension' --output text 2>/dev/null); do
      aws application-autoscaling deregister-scalable-target --service-namespace dynamodb \
        --resource-id "table/${SEED_TABLE}" --scalable-dimension "${dim}" --region "${rg}" >/dev/null 2>&1 || true
    done
  done
}
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws dynamodb delete-table --table-name "${TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb delete-table --table-name "${REMOVAL_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  # #8541: the MRSC seed table needs its replicas removed before any delete.
  seed_unreplicate || echo "WARN: could not remove ${SEED_TABLE}'s replicas; its MRSC table may still bill in ${SEED_REGIONS} — delete it there by hand" >&2
  aws dynamodb delete-table --table-name "${SEED_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws dynamodb wait table-not-exists --table-name "${SEED_TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  seed_targets_sweep
  aws application-autoscaling deregister-scalable-target --service-namespace dynamodb \
    --resource-id "table/${REMOVAL_TABLE}" --scalable-dimension dynamodb:table:WriteCapacityUnits \
    --region "${REGION}" >/dev/null 2>&1 || true
  aws lambda delete-function --function-name "${CONSUMER}" --region "${REGION}" >/dev/null 2>&1 || true
  aws kinesis delete-stream --stream-name "${KINESIS_STREAM}" --enforce-consumer-deletion --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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
aws dynamodb wait table-not-exists --table-name "${TABLE}" --region "${REGION}"
aws dynamodb wait table-not-exists --table-name "${REMOVAL_TABLE}" --region "${REGION}"
aws kinesis wait stream-not-exists --stream-name "${KINESIS_STREAM}" --region "${REGION}"

view_type() {
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
    --query 'Table.StreamSpecification.StreamViewType' --output text
}
stream_arn() {
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
    --query 'Table.LatestStreamArn' --output text
}
# The consumer's mappings other than one Lambda is still deleting: a
# replacement creates the new mapping first and its old one lingers in
# `Deleting` for a while after the deploy returns.
esm_arns() {
  aws lambda list-event-source-mappings --function-name "${CONSUMER}" --region "${REGION}" \
    --query "EventSourceMappings[?State!='Deleting'].EventSourceArn" --output json | jq -r '.[]'
}
assert_esm_on() { # usage: assert_esm_on <stream arn> <phase>
  local arns=""
  for _ in $(seq 1 12); do
    arns="$(esm_arns)" || return 1
    [ "${arns}" = "$1" ] && break
    sleep 5
  done
  if [ "${arns}" != "$1" ]; then
    echo "FAIL: $2: the consumer's event source mapping reads '${arns}', expected exactly '$1'" >&2
    return 1
  fi
  echo "    OK: $2: the consumer's mapping reads ${1##*/stream/}"
}

echo "==> Phase 1: deploy a NEW_IMAGE stream with a consumer"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(view_type)" = "NEW_IMAGE" ] || { echo "FAIL: Phase 1: StreamViewType is '$(view_type)', expected NEW_IMAGE" >&2; exit 1; }
ARN_1="$(stream_arn)"
case "${ARN_1}" in
  arn:*:table/"${TABLE}"/stream/?*) ;;
  *) echo "FAIL: Phase 1: no LatestStreamArn (got '${ARN_1}')" >&2; exit 1 ;;
esac
assert_esm_on "${ARN_1}" "Phase 1" || exit 1

echo "==> Phase 2: change the view type to NEW_AND_OLD_IMAGES"
# Before #7000 this deploy failed: "Table already has an enabled stream".
CDKD_TEST_UPDATE=viewtype node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(view_type)" = "NEW_AND_OLD_IMAGES" ] || { echo "FAIL: Phase 2: StreamViewType is '$(view_type)', expected NEW_AND_OLD_IMAGES" >&2; exit 1; }
ARN_2="$(stream_arn)"
if [ -z "${ARN_2}" ] || [ "${ARN_2}" = "None" ] || [ "${ARN_2}" = "${ARN_1}" ]; then
  echo "FAIL: Phase 2: the view type change did not mint a new stream arn (before '${ARN_1}', after '${ARN_2}')" >&2
  exit 1
fi
assert_esm_on "${ARN_2}" "Phase 2" || exit 1
ESM_UUID="$(aws lambda list-event-source-mappings --function-name "${CONSUMER}" --region "${REGION}" \
  --query "EventSourceMappings[?State!='Deleting'].UUID" --output json | jq -r '.[0] // ""')"
[ -n "${ESM_UUID}" ] || { echo "FAIL: Phase 2: no live event source mapping UUID" >&2; exit 1; }
# By physical id: the stack carries a second GlobalTable (RemovalTable7538).
RECORDED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg t "${TABLE}" '[.resources[] | select(.resourceType == "AWS::DynamoDB::GlobalTable" and .physicalId == $t) | .attributes.StreamArn] | if length == 1 then .[0] else "" end')"
[ "${RECORDED}" = "${ARN_2}" ] || { echo "FAIL: Phase 2: state records StreamArn '${RECORDED}', expected '${ARN_2}'" >&2; exit 1; }
echo "    OK: state records the new stream arn"
DRIFT_RC=0
CDKD_TEST_UPDATE=viewtype node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" >"${LOG_DIR}/drift.log" 2>&1 || DRIFT_RC=$?
[ "${DRIFT_RC}" -eq 0 ] || { cat "${LOG_DIR}/drift.log" >&2; echo "FAIL: Phase 2: drift exited ${DRIFT_RC}, expected 0 (clean)" >&2; exit 1; }
echo "    OK: drift clean"

# --- Phases 2b-2c: Kinesis precision updates settle (go-to-k/cdkd#7132) -----
# UpdateKinesisStreamingDestination leaves the destination UPDATING for
# minutes (CloudFormation's update took ~137 s, measured), and DynamoDB
# refuses another update until it is ACTIVE. 2b deploys under --no-wait, which
# skips the post-update wait, so it returns with the destination UPDATING;
# 2c, sent the moment 2b returns under the default wait, must then wait for
# ACTIVE BEFORE it sends (waitForKinesisUpdatable runs under --no-wait too),
# succeed, and read ACTIVE with its precision right after it returns (the
# post-update wait).
kinesis_destination() { # -> "<status>|<precision>" of the one destination
  local out
  out=$(aws dynamodb describe-kinesis-streaming-destination --table-name "${TABLE}" --region "${REGION}" \
    --query 'KinesisDataStreamDestinations[*].[DestinationStatus, ApproximateCreationDateTimePrecision]' \
    --output text) || return 1
  printf '%s' "${out}" | tr '\t' '|'
}
P2B_BEFORE="$(kinesis_destination)" || { echo "FAIL: Phase 2b: describe-kinesis-streaming-destination failed" >&2; exit 1; }
[ "${P2B_BEFORE}" = "ACTIVE|MILLISECOND" ] || { echo "FAIL: Phase 2b premise: the destination reads '${P2B_BEFORE}', expected ACTIVE|MILLISECOND" >&2; exit 1; }
echo "==> Phase 2b: Kinesis precision MILLISECOND -> MICROSECOND under --no-wait (go-to-k/cdkd#7132)"
CDKD_TEST_UPDATE=viewtype,micro node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-wait --yes
P2B_AFTER="$(kinesis_destination)" || { echo "FAIL: Phase 2b: describe-kinesis-streaming-destination failed" >&2; exit 1; }
case "${P2B_AFTER}" in
  UPDATING\|*)
    echo "    OK: Phase 2b: the --no-wait deploy returned with the destination '${P2B_AFTER}'; 2c is sent while it is UPDATING" ;;
  "ACTIVE|MICROSECOND")
    echo "    NOTE: Phase 2b: the destination already read ACTIVE|MICROSECOND right after the --no-wait deploy; 2c does NOT exercise the pre-send wait this run" ;;
  *)
    echo "FAIL: Phase 2b: right after the --no-wait deploy the destination reads '${P2B_AFTER}', expected UPDATING|<any> or ACTIVE|MICROSECOND" >&2
    exit 1 ;;
esac
echo "==> Phase 2c: back to MILLISECOND at once, default wait (go-to-k/cdkd#7132)"
CDKD_TEST_UPDATE=viewtype,micro,back node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
P2C_AFTER="$(kinesis_destination)" || { echo "FAIL: Phase 2c: describe-kinesis-streaming-destination failed" >&2; exit 1; }
[ "${P2C_AFTER}" = "ACTIVE|MILLISECOND" ] || { echo "FAIL: Phase 2c: right after the deploy returned the destination reads '${P2C_AFTER}', expected ACTIVE|MILLISECOND" >&2; exit 1; }
echo "    OK: Phase 2c: the immediate second update succeeded and read ACTIVE|MILLISECOND"

# --- Phases 2d-2f: the #7538 removals on RemovalTable7538 ---------------------
# "<billing mode> <read> <write>": a PROVISIONED table reports no
# BillingModeSummary (go-to-k/cdkd#7462), so an absent one reads PROVISIONED.
removal_billing() {
  local out
  out="$(aws dynamodb describe-table --table-name "${REMOVAL_TABLE}" --region "${REGION}" \
    --query '[Table.BillingModeSummary.BillingMode, Table.ProvisionedThroughput.ReadCapacityUnits]' \
    --output text)" || return 1
  printf '%s' "${out}" | awk '{ m = ($1 == "None" ? "PROVISIONED" : $1); print m, $2 }'
}
removal_stream_enabled() {
  aws dynamodb describe-table --table-name "${REMOVAL_TABLE}" --region "${REGION}" \
    --query 'Table.StreamSpecification.StreamEnabled' --output text
}
removal_write_target() { # -> "<min> <max>" of the table's write scalable target, or empty
  aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
    --resource-ids "table/${REMOVAL_TABLE}" --scalable-dimension dynamodb:table:WriteCapacityUnits \
    --region "${REGION}" --query 'ScalableTargets[0].[MinCapacity, MaxCapacity]' --output text
}
assert_removal_provisioned() { # usage: assert_removal_provisioned <phase>
  local billing target
  billing="$(removal_billing)" || { echo "FAIL: $1: describe-table ${REMOVAL_TABLE} failed" >&2; return 1; }
  [ "${billing}" = "PROVISIONED 2" ] ||
    { echo "FAIL: $1: ${REMOVAL_TABLE} reads '${billing}', expected 'PROVISIONED 2' (mode, read capacity)" >&2; return 1; }
  target="$(removal_write_target)" || { echo "FAIL: $1: describe-scalable-targets failed" >&2; return 1; }
  [ "$(printf '%s' "${target}" | tr -s '[:space:]' ' ')" = "1 5" ] ||
    { echo "FAIL: $1: the write scalable target reads '${target}', expected '1 5'" >&2; return 1; }
  echo "    OK: $1: ${REMOVAL_TABLE} is PROVISIONED, read 2, write auto-scaled 1-5"
}
assert_removal_provisioned "Phase 1" || exit 1
[ "$(removal_stream_enabled)" = "True" ] ||
  { echo "FAIL: Phase 1: ${REMOVAL_TABLE}'s stream is not enabled" >&2; exit 1; }

echo "==> Phase 2d: remove ${REMOVAL_TABLE}'s WriteProvisionedThroughputSettings (expect a refusal, go-to-k/cdkd#7538)"
if CDKD_TEST_UPDATE=viewtype,micro,back,refuse-write node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/deploy2d.log" 2>&1; then
  echo "FAIL: Phase 2d: the deploy removing the write auto-scaling succeeded. Tail:" >&2
  tail -30 "${LOG_DIR}/deploy2d.log" >&2
  exit 1
fi
grep -qF "WriteProvisionedThroughputSettings cannot be removed from a table that stays PROVISIONED" "${LOG_DIR}/deploy2d.log" ||
  { echo "FAIL: Phase 2d: the deploy failed without the removal refusal. Tail:" >&2; tail -30 "${LOG_DIR}/deploy2d.log" >&2; exit 1; }
assert_removal_provisioned "Phase 2d" || exit 1
[ "$(removal_stream_enabled)" = "True" ] ||
  { echo "FAIL: Phase 2d: ${REMOVAL_TABLE}'s stream changed under a refused deploy" >&2; exit 1; }
echo "    OK: Phase 2d: refused, as CloudFormation refuses it; nothing changed"

echo "==> Phase 2e: synth the removal template and assert BillingMode and StreamSpecification are ABSENT"
SYNTH_DIR="${LOG_DIR}/synth-removals"
CDKD_TEST_UPDATE=viewtype,micro,back,removals node "${LOCAL_DIST}" synth --region "${REGION}" \
  --output "${SYNTH_DIR}" >/dev/null
REMOVAL_HAS="$(jq -c '[.Resources | to_entries[] | select(.key | startswith("RemovalTable7538")) | .value.Properties
  | [has("BillingMode"), has("StreamSpecification"), has("WriteProvisionedThroughputSettings")]]' \
  "${SYNTH_DIR}/${STACK}.template.json")"
[ "${REMOVAL_HAS}" = "[[false,false,true]]" ] ||
  { echo "FAIL: Phase 2e premise: the removal template reads ${REMOVAL_HAS} (BillingMode, StreamSpecification, WriteProvisionedThroughputSettings), expected [[false,false,true]]" >&2; exit 1; }
echo "==> Phase 2e: deploy with ${REMOVAL_TABLE}'s BillingMode and stream removed (go-to-k/cdkd#7538)"
CDKD_TEST_UPDATE=viewtype,micro,back,removals node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_removal_provisioned "Phase 2e" || exit 1
P2E_STREAM="$(removal_stream_enabled)"
[ "${P2E_STREAM}" != "True" ] ||
  { echo "FAIL: Phase 2e: ${REMOVAL_TABLE}'s stream is still enabled after its StreamSpecification was removed" >&2; exit 1; }
echo "    OK: Phase 2e: the stream is disabled (StreamEnabled '${P2E_STREAM}'), as CloudFormation does"

echo "==> Phase 2f: BillingMode PAY_PER_REQUEST beside a queue SQS refuses (expect a rollback)"
if CDKD_TEST_UPDATE=viewtype,micro,back,removals,flip-fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${LOG_DIR}/deploy2f.log" 2>&1; then
  echo "FAIL: Phase 2f: the deploy with the refused queue succeeded. Tail:" >&2
  tail -30 "${LOG_DIR}/deploy2f.log" >&2
  exit 1
fi
grep -iE "DoomedQueue7538.*(fail|error)|(fail|error).*DoomedQueue7538" "${LOG_DIR}/deploy2f.log" >/dev/null ||
  { echo "FAIL: Phase 2f: no failure line names DoomedQueue7538. Tail:" >&2; tail -30 "${LOG_DIR}/deploy2f.log" >&2; exit 1; }
grep -qiF "rollback completed" "${LOG_DIR}/deploy2f.log" ||
  { echo "FAIL: Phase 2f: the failed deploy did not report a completed rollback. Tail:" >&2; tail -30 "${LOG_DIR}/deploy2f.log" >&2; exit 1; }
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed" "${LOG_DIR}/deploy2f.log"; then
  echo "FAIL: Phase 2f: the rollback reported failed operations. Tail:" >&2; tail -30 "${LOG_DIR}/deploy2f.log" >&2; exit 1
fi
if grep -qF "recorded no usable pre-deploy reading" "${LOG_DIR}/deploy2f.log"; then
  echo "FAIL: Phase 2f: the rollback found no observed snapshot to restore from. Tail:" >&2; tail -30 "${LOG_DIR}/deploy2f.log" >&2; exit 1
fi
assert_removal_provisioned "Phase 2f" || exit 1
echo "    OK: Phase 2f: the rollback restored PROVISIONED with its capacity and write auto-scaling"

# --- Phase 2g: a tags-only update keeps an out-of-band scaling target (#8485) --
M2G=viewtype,micro,back,removals
seed_target() {
  aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
    --resource-ids "table/${SEED_TABLE}" --scalable-dimension dynamodb:table:WriteCapacityUnits \
    --region "${REGION}" --query 'ScalableTargets[0].[MinCapacity,MaxCapacity]' --output text
}
echo "==> Phase 2g: SeedTable8485 (MRSC, on Cloud Control), then a replica-tag-only update (#8485)"
# MultiRegionConsistency is SDK-unwired: the table is created on Cloud Control.
CDKD_TEST_UPDATE="${M2G}" CDKD_TEST_SEED_TAG=a node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.SeedTable8485.provisionedBy')" = "cc-api" ] ||
  { echo "FAIL: #8485 premise: SeedTable8485 is not on the Cloud Control route" >&2; exit 1; }
aws application-autoscaling register-scalable-target --service-namespace dynamodb \
  --resource-id "table/${SEED_TABLE}" --scalable-dimension dynamodb:table:WriteCapacityUnits \
  --min-capacity 2 --max-capacity 3 --region "${REGION}" >/dev/null
OOB="$(seed_target)"
[ "${OOB}" = "$(printf '2\t3')" ] || { echo "FAIL: #8485 premise: the out-of-band target reads '${OOB}', expected 2/3" >&2; exit 1; }
CDKD_TEST_UPDATE="${M2G}" CDKD_TEST_SEED_TAG=b node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SEED_ARN="$(aws dynamodb describe-table --table-name "${SEED_TABLE}" --region "${REGION}" --query 'Table.TableArn' --output text)"
SEED_TAG_NOW="$(aws dynamodb list-tags-of-resource --resource-arn "${SEED_ARN}" --region "${REGION}" \
  --query "Tags[?Key=='cdkd-8485'].Value | [0]" --output text)"
[ "${SEED_TAG_NOW}" = "b" ] || { echo "FAIL: SeedTable8485's tag change never reached AWS (cdkd-8485=${SEED_TAG_NOW})" >&2; exit 1; }
AFTER="$(seed_target)"
if [ "${AFTER}" != "${OOB}" ]; then
  echo "FAIL [#8485]: a tags-only update re-applied SeedTable8485's declared scaling target ($(tr '\t' / <<<"${OOB}") -> $(tr '\t' / <<<"${AFTER}"))" >&2
  exit 1
fi
echo "    OK: Phase 2g: tag b landed; the out-of-band scaling target 2/3 kept"

echo "==> Phase 3: destroy"
# Workaround for go-to-k/cdkd#8541 (cdkd cannot yet delete an MRSC table): remove
# SeedTable8485's other replicas out of band first. That issue's fix removes this.
echo "    NOTE: removing ${SEED_TABLE}'s replicas out of band before the destroy (workaround for go-to-k/cdkd#8541)"
seed_unreplicate || { echo "FAIL: could not remove ${SEED_TABLE}'s replicas before the destroy" >&2; exit 1; }
CDKD_TEST_UPDATE=viewtype,micro,back,removals node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
aws dynamodb wait table-not-exists --table-name "${TABLE}" --region "${REGION}"
aws dynamodb wait table-not-exists --table-name "${REMOVAL_TABLE}" --region "${REGION}"
aws dynamodb wait table-not-exists --table-name "${SEED_TABLE}" --region "${REGION}"
assert_gone "table ${SEED_TABLE} remains" aws dynamodb describe-table --table-name "${SEED_TABLE}" --region "${REGION}"
assert_gone "table ${TABLE} remains" aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "table ${REMOVAL_TABLE} remains" aws dynamodb describe-table --table-name "${REMOVAL_TABLE}" --region "${REGION}"
TARGETS_LEFT="$(aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
  --resource-ids "table/${REMOVAL_TABLE}" --region "${REGION}" --query 'length(ScalableTargets)' --output text)"
[ "${TARGETS_LEFT}" = "0" ] ||
  { echo "FAIL: ${REMOVAL_TABLE} still has ${TARGETS_LEFT} scalable target(s) after destroy" >&2; exit 1; }
SEED_TARGETS_LEFT="$(aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
  --resource-ids "table/${SEED_TABLE}" --region "${REGION}" --query 'length(ScalableTargets)' --output text)"
[ "${SEED_TARGETS_LEFT}" = "0" ] ||
  { echo "FAIL: ${SEED_TABLE} still has ${SEED_TARGETS_LEFT} scalable target(s) after destroy" >&2; exit 1; }
# The replicas removed out of band leave their regions' targets behind (#8541).
seed_targets_sweep
assert_gone "function ${CONSUMER} remains" aws lambda get-function --function-name "${CONSUMER}" --region "${REGION}"
MAPPING_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws lambda get-event-source-mapping --uuid "${ESM_UUID}" --region "${REGION}"; then
    MAPPING_GONE=1
    break
  fi
  sleep 5
done
[ -n "${MAPPING_GONE}" ] || { echo "FAIL: event source mapping ${ESM_UUID} still exists ~2 min after destroy" >&2; exit 1; }
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
# Kinesis deletes asynchronously: DELETING right after the destroy is a delete
# in progress, anything else a leak.
if ! gone_probe aws kinesis describe-stream-summary --stream-name "${KINESIS_STREAM}" --region "${REGION}"; then
  KINESIS_STATUS="$(aws kinesis describe-stream-summary --stream-name "${KINESIS_STREAM}" --region "${REGION}" \
    --query 'StreamDescriptionSummary.StreamStatus' --output text 2>&1)" || KINESIS_STATUS="<describe failed: ${KINESIS_STATUS}>"
  [ "${KINESIS_STATUS}" = "DELETING" ] || { echo "FAIL: Kinesis stream ${KINESIS_STREAM} is '${KINESIS_STATUS}' after destroy, expected gone or DELETING" >&2; exit 1; }
fi
echo "    OK: tables, scalable target, mapping, function, Kinesis stream and state gone"
trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
echo ""
echo "==> globaltable-stream-view-type test passed"
