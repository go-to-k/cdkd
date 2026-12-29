#!/usr/bin/env bash
# `cdkd rollback` reads every stack's record under the state prefix: give this test its own state
# bucket.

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

STACK="CdkdRollbackRecreateMarkerTypesExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
ROLE="cdkd-integ-rrmt-role"
PROFILE="cdkd-integ-rrmt-profile"
TABLE="cdkd-integ-rrmt-table"
MARKER_KEY="cdkd:rollback-recreate"
# The write floors the stack declares.
TABLE_SCALED="${TABLE}=1,gsi=2"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "[verify] FAIL: ${LOCAL_DIST} not found — run 'vp run build' at the repo root first" >&2
  exit 1
fi

cleanup() {
  rc=$?
  echo "[verify] cleanup (rc=${rc})"
  (
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --region "${REGION}" --yes >/dev/null 2>&1 || true
  aws iam remove-role-from-instance-profile --instance-profile-name "${PROFILE}" --role-name "${ROLE}" >/dev/null 2>&1 || true
  aws iam delete-instance-profile --instance-profile-name "${PROFILE}" >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1 || true
  for index in "" /index/gsi; do
    for dimension in table index; do
      aws application-autoscaling deregister-scalable-target --service-namespace dynamodb \
        --resource-id "table/${TABLE}${index}" --scalable-dimension "dynamodb:${dimension}:WriteCapacityUnits" >/dev/null 2>&1 || true
    done
  done
  # The waiter polls a missing table for minutes, so only wait for one that is there.
  if aws dynamodb describe-table --table-name "${TABLE}" >/dev/null 2>&1; then
    aws dynamodb wait table-exists --table-name "${TABLE}" >/dev/null 2>&1 || true
    aws dynamodb delete-table --table-name "${TABLE}" >/dev/null 2>&1 || true
  fi
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/" --recursive >/dev/null 2>&1 || true
  )
  exit "${rc}"
}

# Look for a leftover or concurrent run BEFORE arming the trap, so a refusal never deletes it.
if ! gone_probe aws iam get-role --role-name "${ROLE}" \
  || ! gone_probe aws iam get-instance-profile --instance-profile-name "${PROFILE}" \
  || ! gone_probe aws dynamodb describe-table --table-name "${TABLE}" \
  || ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "[verify] FAIL: a cdkd-integ-rrmt-* resource or this stack's state already exists before the run — nothing was touched; remove it if it is a leftover (or wait for a concurrent run to finish)" >&2
  exit 1
fi

LEFTOVER_TARGETS=$(aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
  --resource-ids "table/${TABLE}" "table/${TABLE}/index/gsi" --query 'length(ScalableTargets)' --output text)
if [ "${LEFTOVER_TARGETS}" != "0" ]; then
  echo "[verify] FAIL: ${LEFTOVER_TARGETS} scalable target(s) of ${TABLE} already exist before the run — nothing was touched" >&2
  exit 1
fi

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi

expect_eq() { # usage: expect_eq <what> <actual> <expected>
  if [ "$2" != "$3" ]; then
    echo "[verify] FAIL: $1: got '$2', expected '$3'" >&2
    exit 1
  fi
}
state_body() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -
}
copy_id() { # usage: copy_id Profile|Table — the id AWS mints anew for every copy of the name
  case "$1" in
    Profile) aws iam get-instance-profile --instance-profile-name "${PROFILE}" --query InstanceProfile.InstanceProfileId --output text ;;
    Table) aws dynamodb describe-table --table-name "${TABLE}" --query Table.TableId --output text ;;
  esac
}
marker_of() { # prints the re-create tag's value, or "absent"
  local tags arn
  case "$1" in
    Profile) tags=$(aws iam list-instance-profile-tags --instance-profile-name "${PROFILE}" --output json) || return 1 ;;
    Table)
      arn=$(aws dynamodb describe-table --table-name "${TABLE}" --query Table.TableArn --output text) || return 1
      tags=$(aws dynamodb list-tags-of-resource --resource-arn "${arn}" --output json) || return 1
      ;;
  esac
  jq -r --arg key "${MARKER_KEY}" '[.Tags[]? | select(.Key == $key) | .Value] | first // "absent"' <<<"${tags}"
}
later_write() { # what calls after the creating one set: the profile's roles; the table's recovery and scaling
  case "$1" in
    Profile) aws iam get-instance-profile --instance-profile-name "${PROFILE}" --query 'InstanceProfile.Roles[].RoleName | join(`,`, @)' --output text ;;
    Table)
      local recovery scaled
      recovery=$(aws dynamodb describe-continuous-backups --table-name "${TABLE}" --query ContinuousBackupsDescription.PointInTimeRecoveryDescription.PointInTimeRecoveryStatus --output text) || return 1
      scaled=$(aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
        --resource-ids "table/${TABLE}" "table/${TABLE}/index/gsi" --output json) || return 1
      jq -r --arg recovery "${recovery}" '"\($recovery) \([.ScalableTargets[] | "\(.ResourceId | split("/") | last)=\(.MinCapacity)"] | sort | join(","))"' <<<"${scaled}"
      ;;
  esac
}
assert_absent() {
  case "$1" in
    Profile) assert_gone "$2" aws iam get-instance-profile --instance-profile-name "${PROFILE}" ;;
    Table) assert_gone "$2" aws dynamodb describe-table --table-name "${TABLE}" ;;
  esac
}

echo "[verify] phase 1: baseline deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes </dev/null
expect_eq "baseline: the profile's role" "$(later_write Profile)" "${ROLE}"
expect_eq "baseline: the table's recovery and scaling" "$(later_write Table)" "ENABLED ${TABLE_SCALED}"
echo "[verify] phase 1 ok"

# usage: killed_rollback <logical id> <type> <template mode> <create action> <name> <before> <after>
#   before / after: what later_write answers on the bare copy, and on the finished one.
killed_rollback() {
  local id="$1" type="$2" mode="$3" action="$4" name="$5" before="$6" after="$7"
  local out rc token old_id copy marker
  old_id=$(copy_id "${id}")

  echo "[verify] ${id}: a --replace deploy whose new create fails after the old one was deleted"
  set +e
  out=$(CDKD_TEST_UPDATE="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes --replace --force-stateful-recreation --no-rollback </dev/null 2>&1)
  rc=$?
  set -e
  out="$(printf '%s' "${out}" | sed 's/\x1b\[[0-9;]*m//g')"
  echo "${out}" | sed 's/^/  /'
  if [ "${rc}" -eq 0 ]; then
    echo "[verify] FAIL: ${id} premise: the failing deploy SUCCEEDED" >&2
    exit 1
  fi
  # The failed create's cleanup returns while AWS is still deleting the table.
  if [ "${id}" = "Table" ]; then aws dynamodb wait table-not-exists --table-name "${TABLE}"; fi
  assert_absent "${id}" "${id} premise: ${name} survived the delete-first deploy"
  token=$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - \
    | jq -r --arg id "${id}" '[.segments[-1].failedOperations[]? | select(.logicalId == $id) | .recreateToken] | first // "absent"')
  if [ "${token}" = "absent" ] || [ -z "${token}" ]; then
    echo "[verify] FAIL: ${id} premise: the failed deploy journaled no recreateToken" >&2
    exit 1
  fi

  echo "[verify] ${id}: cdkd rollback, killed when AWS answered ${action}"
  set +e
  out=$(CDKD_INTEG_KILL_ACTION="${action}" CDKD_INTEG_KILL_NAME="${name}" \
    NODE_OPTIONS="--import ${PWD}/kill-after-create.mjs" \
    node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --force </dev/null 2>&1)
  rc=$?
  set -e
  printf '%s\n' "${out}" | sed 's/\x1b\[[0-9;]*m//g' | sed 's/^/  /'
  expect_eq "${id} premise: the first cdkd rollback was killed (128+9)" "${rc}" "137"
  if [ "${id}" = "Table" ]; then aws dynamodb wait table-exists --table-name "${TABLE}"; fi
  copy=$(copy_id "${id}")
  if [ "${copy}" = "${old_id}" ]; then
    echo "[verify] FAIL: ${id} premise: ${name} keeps id ${old_id}; the killed rollback never re-created it" >&2
    exit 1
  fi
  expect_eq "${id}: the re-created copy carries the journaled token" "$(marker_of "${id}")" "${token}"
  expect_eq "${id} premise: the kill came before the later write" "$(later_write "${id}")" "${before}"
  # The killed run cannot release its lock.
  node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --yes </dev/null

  echo "[verify] ${id}: cdkd rollback again"
  set +e
  out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --force </dev/null 2>&1)
  rc=$?
  set -e
  out="$(printf '%s' "${out}" | sed 's/\x1b\[[0-9;]*m//g')"
  echo "${out}" | sed 's/^/  /'
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL: ${id}: the re-run over the killed rollback's own copy exited ${rc} (#9677)" >&2
    exit 1
  fi
  if ! grep -qF -- "Rollback: ${id} (${type}) was already re-created by an earlier rollback that stopped before recording it" <<<"${out}"; then
    echo "[verify] FAIL: ${id}: the re-run did not recognise the copy by its tag (#9677)" >&2
    exit 1
  fi
  expect_eq "${id}: the re-run kept the copy" "$(copy_id "${id}")" "${copy}"
  expect_eq "${id}: the re-run made the write the kill cut off" "$(later_write "${id}")" "${after}"
  # DynamoDB removes a tag asynchronously: a list right after can still name it.
  for _ in $(seq 1 12); do
    marker=$(marker_of "${id}")
    [ "${marker}" = "absent" ] && break
    sleep 5
  done
  expect_eq "${id}: the re-run removed its tag" "${marker}" "absent"
  expect_eq "${id}: state never names the tag" \
    "$(state_body | jq -r --arg key "${MARKER_KEY}" 'tostring | contains($key)')" "false"
  assert_gone "${id}: rollback-journal.json survived the re-run" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"

  set +e
  out=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" </dev/null 2>&1)
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    echo "${out}" >&2
    echo "[verify] FAIL: ${id}: cdkd drift after the re-run exited ${rc}, expected 0" >&2
    exit 1
  fi
  echo "[verify] ${id} ok: recognised by its tag, completed, and created once"
}

killed_rollback Profile AWS::IAM::InstanceProfile profile CreateInstanceProfile "${PROFILE}" "" "${ROLE}"
killed_rollback Table AWS::DynamoDB::GlobalTable table CreateTable "${TABLE}" "DISABLED " "ENABLED ${TABLE_SCALED}"

echo "[verify] destroy ${STACK}"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force </dev/null
assert_absent Profile "instance profile ${PROFILE} still exists after destroy"
expect_eq "scalable targets left after destroy" "$(aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
  --resource-ids "table/${TABLE}" "table/${TABLE}/index/gsi" --query 'length(ScalableTargets)' --output text)" "0"
assert_absent Table "table ${TABLE} still exists after destroy"
assert_gone "role ${ROLE} still exists after destroy" aws iam get-role --role-name "${ROLE}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/" --recursive >/dev/null 2>&1 || true

trap - EXIT INT TERM
echo "[verify] PASS — an instance profile and a global table re-created by a killed cdkd rollback were each recognised by their tag and completed"
