#!/usr/bin/env bash

set -euo pipefail

# The `aws` first-arg guard stops a "command not found" error matching the not-found pattern and
# passing as gone.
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

STACK="CdkdDynamoDBGlobalTableImpliedStreamExample"
REGION="${AWS_REGION:-us-east-1}"
if [ "${REGION}" = "us-west-2" ]; then SECOND_REGION="us-east-1"; else SECOND_REGION="us-west-2"; fi
export CDKD_INTEG_SECOND_REGION="${SECOND_REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TABLE="${STACK}-table"
LOGICAL_ID="ImpliedStreamTable"
EXPECTED_STREAM='{"StreamViewType":"NEW_AND_OLD_IMAGES"}'

LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_EDIT_DIR=""

recorded_stream() {
  local state
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  printf '%s' "${state}" | jq -c --arg lid "${LOGICAL_ID}" \
    '.resources[$lid].properties.StreamSpecification // "ABSENT"'
}

live_stream() {
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
    --query '[Table.StreamSpecification.StreamEnabled, Table.StreamSpecification.StreamViewType, Table.LatestStreamArn]' \
    --output text
}

creation_time() {
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
    --query 'Table.CreationDateTime' --output text
}

# A global table reads ACTIVE while a replica is still UPDATING, and changes or destroy then fail
# with ResourceInUseException.
wait_settled() {
  local i tbl reps
  for i in $(seq 1 90); do
    tbl="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
      --query 'Table.TableStatus' --output text)" || return 1
    reps="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
      --query "join(' ', Table.Replicas[].ReplicaStatus || \`[]\`)" --output text)" || return 1
    if [ "${tbl}" = "ACTIVE" ] && [ "${reps}" = "ACTIVE" ]; then
      echo "    settled (table=${tbl} replicas=${reps})"
      return 0
    fi
    sleep 10
  done
  echo "FAIL: table did not settle (table='${tbl}' replicas='${reps}')" >&2
  exit 1
}

assert_recorded_stream() { # usage: assert_recorded_stream "<phase>"
  local got
  got="$(recorded_stream)"
  if [ "${got}" != "${EXPECTED_STREAM}" ]; then
    echo "FAIL: $1: state records StreamSpecification=${got}, expected ${EXPECTED_STREAM} (issue #1723: the auto-enabled stream must be recorded)" >&2
    exit 1
  fi
  echo "    state records StreamSpecification=${got}"
}

assert_diff_clean() { # usage: assert_diff_clean "<phase>" "<CDKD_TEST_UPDATE modes, empty for none>"
  local rc
  set +e
  if [ -z "$2" ]; then
    env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail
  else
    CDKD_TEST_UPDATE="$2" node "${LOCAL_DIST}" diff "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail
  fi
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: $1: cdkd diff --fail exited ${rc} (expected 0, no changes)" >&2
    exit 1
  fi
  echo "    cdkd diff reports no changes"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Replica removal is async; DeleteTable fails with ResourceInUseException until the replica is
  # gone.
  if aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" >/dev/null 2>&1; then
    aws dynamodb update-table --table-name "${TABLE}" --region "${REGION}" \
      --replica-updates "Delete={RegionName=${SECOND_REGION}}" >/dev/null 2>&1
    gone=0
    for _ in $(seq 1 60); do
      if ! out="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
        --query "[Table.TableStatus, join(' ', Table.Replicas[].RegionName || \`[]\`)]" --output text 2>&1)"; then
        if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then gone=1; break; fi
        sleep 10
        continue
      fi
      status="$(printf '%s' "${out}" | cut -f1)"
      reps="$(printf '%s' "${out}" | cut -f2-)"
      case " ${reps} " in
        *" ${SECOND_REGION} "*)
          # A replica delete is refused while the replica is still CREATING, so re-issue it once
          # the table is ACTIVE.
          if [ "${status}" = "ACTIVE" ]; then
            aws dynamodb update-table --table-name "${TABLE}" --region "${REGION}" \
              --replica-updates "Delete={RegionName=${SECOND_REGION}}" >/dev/null 2>&1
          fi
          ;;
        *) [ "${status}" = "ACTIVE" ] && break ;;
      esac
      sleep 10
    done
    if [ "${gone}" = "0" ]; then
      aws dynamodb delete-table --table-name "${TABLE}" --region "${REGION}" >/dev/null 2>&1 ||
        echo "WARN: cleanup could not delete ${TABLE} in ${REGION}; delete it by hand" >&2
    fi
  fi
  if ! out="$(aws dynamodb delete-table --table-name "${TABLE}" --region "${SECOND_REGION}" 2>&1)"; then
    if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
      echo "WARN: cleanup could not delete ${TABLE} in ${SECOND_REGION}; delete it by hand" >&2
    fi
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_EDIT_DIR:-}" ]; then rm -rf "${STATE_EDIT_DIR}"; fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy two replicas (${REGION}, ${SECOND_REGION}) with no StreamSpecification"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled

LIVE="$(live_stream)"
read -r LIVE_ENABLED LIVE_VIEW STREAM_ARN_BEFORE <<<"${LIVE}"
if [ "${LIVE_ENABLED}" != "True" ] || [ "${LIVE_VIEW}" != "NEW_AND_OLD_IMAGES" ] ||
  [ -z "${STREAM_ARN_BEFORE}" ] || [ "${STREAM_ARN_BEFORE}" = "None" ]; then
  echo "FAIL: premise: expected the auto-enabled NEW_AND_OLD_IMAGES stream, AWS reports enabled=${LIVE_ENABLED} view=${LIVE_VIEW}" >&2
  exit 1
fi
SECOND_STATUS="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${SECOND_REGION}" \
  --query 'Table.TableStatus' --output text)"
if [ "${SECOND_STATUS}" != "ACTIVE" ]; then
  echo "FAIL: premise: the ${SECOND_REGION} replica is '${SECOND_STATUS}', expected ACTIVE" >&2
  exit 1
fi
echo "    live stream enabled (${LIVE_VIEW}), ${SECOND_REGION} replica ACTIVE"
CREATED_AT="$(creation_time)"
assert_recorded_stream "Phase 1"

echo "==> Phase 2: unchanged template -> no changes, record survives a redeploy"
assert_diff_clean "Phase 2" ""
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_recorded_stream "Phase 2"

echo "==> Phase 3: add TTL (in-place update through update())"
CDKD_TEST_UPDATE=ttl node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled

TTL_STATUS="$(aws dynamodb describe-time-to-live --table-name "${TABLE}" --region "${REGION}" \
  --query 'TimeToLiveDescription.[TimeToLiveStatus, AttributeName]' --output text)"
case "${TTL_STATUS}" in
  "ENABLED"*expiresAt | "ENABLING"*expiresAt) echo "    TTL reached AWS (${TTL_STATUS})" ;;
  *) echo "FAIL: Phase 3: TTL did not reach AWS (got '${TTL_STATUS}') — the update phase proves nothing" >&2; exit 1 ;;
esac
if [ "$(creation_time)" != "${CREATED_AT}" ]; then
  echo "FAIL: Phase 3: CreationDateTime changed — the table was replaced, not updated in place" >&2
  exit 1
fi
LIVE="$(live_stream)"
read -r _ _ STREAM_ARN_AFTER_TTL <<<"${LIVE}"
if [ "${STREAM_ARN_AFTER_TTL}" != "${STREAM_ARN_BEFORE}" ]; then
  echo "FAIL: Phase 3: LatestStreamArn changed (${STREAM_ARN_BEFORE} -> ${STREAM_ARN_AFTER_TTL})" >&2
  exit 1
fi
assert_recorded_stream "Phase 3"

echo "==> Phase 4: template now DECLARES StreamSpecification NEW_AND_OLD_IMAGES"
assert_diff_clean "Phase 4" "ttl,declare-stream"
CDKD_TEST_UPDATE=ttl,declare-stream node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
LIVE="$(live_stream)"
read -r _ _ STREAM_ARN_AFTER_DECLARE <<<"${LIVE}"
if [ "${STREAM_ARN_AFTER_DECLARE}" != "${STREAM_ARN_BEFORE}" ]; then
  echo "FAIL: Phase 4: LatestStreamArn changed (${STREAM_ARN_BEFORE} -> ${STREAM_ARN_AFTER_DECLARE})" >&2
  exit 1
fi
echo "    stream unchanged"
assert_recorded_stream "Phase 4"
wait_settled

echo "==> Phase 5: pre-#1723 record (no StreamSpecification) + declared stream + tag change"
STATE_EDIT_DIR="$(mktemp -d)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_EDIT_DIR}/state.json" >/dev/null
jq --arg lid "${LOGICAL_ID}" 'del(.resources[$lid].properties.StreamSpecification)' \
  "${STATE_EDIT_DIR}/state.json" > "${STATE_EDIT_DIR}/state-legacy.json"
aws s3 cp "${STATE_EDIT_DIR}/state-legacy.json" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
LEGACY="$(recorded_stream)"
if [ "${LEGACY}" != '"ABSENT"' ]; then
  echo "FAIL: Phase 5 premise: the rewritten record still reads StreamSpecification=${LEGACY}" >&2
  exit 1
fi
assert_diff_clean "Phase 5 (declare only)" "ttl,declare-stream"
CDKD_TEST_UPDATE=ttl,declare-stream,tag node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled
TABLE_ARN="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
  --query 'Table.TableArn' --output text)"
TAG_VALUE="$(aws dynamodb list-tags-of-resource --resource-arn "${TABLE_ARN}" --region "${REGION}" \
  --query "Tags[?Key=='Cdkd1723'].Value | [0]" --output text)"
if [ "${TAG_VALUE}" != "tagged" ]; then
  echo "FAIL: Phase 5: the tag change did not reach AWS (got '${TAG_VALUE}') — update() never ran, so the stream arm was not exercised" >&2
  exit 1
fi
LIVE="$(live_stream)"
read -r LIVE_ENABLED LIVE_VIEW STREAM_ARN_AFTER_LEGACY <<<"${LIVE}"
if [ "${LIVE_ENABLED}" != "True" ] || [ "${STREAM_ARN_AFTER_LEGACY}" != "${STREAM_ARN_BEFORE}" ]; then
  echo "FAIL: Phase 5: stream is enabled=${LIVE_ENABLED} arn=${STREAM_ARN_AFTER_LEGACY}, expected the original ${STREAM_ARN_BEFORE}" >&2
  exit 1
fi
echo "    tag applied, stream untouched"
assert_recorded_stream "Phase 5"

pitr_period() { # prints "<status> <period>" of the local replica
  aws dynamodb describe-continuous-backups --table-name "${TABLE}" --region "${REGION}" \
    --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.[PointInTimeRecoveryStatus, RecoveryPeriodInDays]' \
    --output text
}
assert_pitr() { # usage: assert_pitr <period> <phase>
  local got=""
  for _ in $(seq 1 24); do
    got="$(pitr_period)" || return 1
    [ "${got}" = "ENABLED"$'\t'"$1" ] && { echo "    OK ($2): recovery ENABLED at $1 days"; return 0; }
    sleep 5
  done
  echo "FAIL ($2, issue #7680): recovery is '${got}', expected ENABLED at $1 days" >&2
  exit 1
}
echo "==> Phase 5b: recovery at 7 days, then the period removed (go-to-k/cdkd#7680)"
CDKD_TEST_UPDATE=ttl,declare-stream,tag,pitr7 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled
assert_pitr 7 "Phase 5b premise" || { echo "FAIL (Phase 5b premise): describe-continuous-backups failed" >&2; exit 1; }
CDKD_TEST_UPDATE=ttl,declare-stream,tag,pitr-default node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_settled
assert_pitr 35 "Phase 5b" || { echo "FAIL (Phase 5b): describe-continuous-backups failed" >&2; exit 1; }

echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "table ${TABLE} still exists in ${REGION} after destroy" aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "replica ${TABLE} still exists in ${SECOND_REGION} after destroy" aws dynamodb describe-table --table-name "${TABLE}" --region "${SECOND_REGION}"
echo "    table deleted in both regions"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — GlobalTable implied stream is recorded, diffs clean and is never re-sent (issue #1723), all 6 phases passed"
