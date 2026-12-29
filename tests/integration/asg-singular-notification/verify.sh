#!/usr/bin/env bash
# Cloud Control reads an Auto Scaling group's NotificationConfiguration back only as
# NotificationConfigurations: the deploy after a failed update has to look there (#9064).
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
STACK="CdkdAsgSingularNotificationExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(6).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="b15l41-${CDKD_TEST_RUN_ID}"
STATE_PREFIX="cdkd-9064-${CDKD_TEST_RUN_ID}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
LOCK_KEY="${STATE_PREFIX}/${STACK}/${REGION}/lock.json"
JOURNAL_KEY="${STATE_PREFIX}/${STACK}/${REGION}/rollback-journal.json"
echo "==> Run ${NAME}"

resource_state() { # usage: resource_state <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce --arg id "$1" '.resources[$id]'
}
assert_no_state() {
  local key
  for key in "${STATE_KEY}" "${LOCK_KEY}" "${JOURNAL_KEY}"; do
    assert_gone "${key} exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  done
}

STARTED=false
cleanup() { (
  set +eu
  if [ "${STARTED}" = true ] &&
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
  fi
) }
# EXIT owns teardown, even on interruption; the signal handler only reports it.
interrupted() { echo "Interrupted, cleaning up ${NAME}" >&2; }
trap cleanup EXIT
trap '(exit 130); interrupted; exit 130' INT
trap '(exit 143); interrupted; exit 143' TERM
assert_no_state
STARTED=true

deploy() { # usage: deploy <none|one|two> [flags...]
  local topic="$1"
  shift
  CDKD_TEST_TOPIC="${topic}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes "$@"
}
assert_topic() { # usage: assert_topic <topic ARN, or empty> <what>
  local live
  live="$(aws autoscaling describe-notification-configurations --auto-scaling-group-names "${GROUP}" \
    --region "${REGION}" --query 'NotificationConfigurations[].TopicARN' --output json)" || return 1
  live="$(jq -r 'unique | join(" ")' <<<"${live}")" || return 1
  [ "${live}" = "$1" ] || fail "$2: expected the topic '$1', got '${live}'"
}
# The launch template version does not exist, so AWS accepts the update and then fails it.
failed_deploy() { # usage: failed_deploy <none|one|two>
  local out
  if out="$(CDKD_TEST_BROKEN=true deploy "$1" --no-rollback 2>&1)"; then fail "the broken update deployed: ${out}"; fi
  resource_state Asg | jq -e '.unsettledProperties | index("NotificationConfiguration")' >/dev/null ||
    fail "the failed update did not mark NotificationConfiguration: ${out}"
}
notify() { # usage: notify <topic ARN>: what the failed update asked for, landed
  aws autoscaling put-notification-configuration --auto-scaling-group-name "${GROUP}" --region "${REGION}" \
    --topic-arn "$1" --notification-types autoscaling:EC2_INSTANCE_LAUNCH
}
assert_settled() {
  resource_state Asg | jq -e '.provisionedBy == "cc-api" and ((.unsettledProperties // []) | length == 0)' >/dev/null ||
    fail "$1: the group is unsettled or left Cloud Control"
}

drift() { # usage: drift [flags...]
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --state-prefix "${STATE_PREFIX}" \
    --region "${REGION}" "$@"
}
live_tag() { # usage: live_tag <key>: "<value> <PropagateAtLaunch>", empty without the tag
  aws autoscaling describe-tags --region "${REGION}" --output json \
    --filters "Name=auto-scaling-group,Values=${GROUP}" "Name=key,Values=$1" |
    jq -r '.Tags[] | "\(.Value) \(.PropagateAtLaunch)"'
}
set_tag() { # usage: set_tag <key> <value> <PropagateAtLaunch>
  aws autoscaling create-or-update-tags --region "${REGION}" \
    --tags "ResourceId=${GROUP},ResourceType=auto-scaling-group,Key=$1,Value=$2,PropagateAtLaunch=$3"
}
wait_tag() { # usage: wait_tag <key> <expected live_tag> <what>
  local got
  for _ in $(seq 1 12); do
    got="$(live_tag "$1")" || return 1
    [ "${got}" = "$2" ] && return 0
    sleep 5
  done
  fail "$3: expected the tag $1 to be '$2', got '${got}'"
}
drift_code() { # usage: drift_code <expected exit> <what> [flags...]
  local want="$1" what="$2" out rc=0
  shift 2
  out="$(drift "$@" 2>&1)" || rc=$?
  [ "${rc}" = "${want}" ] || fail "${what}: drift $* exited ${rc}, expected ${want}: ${out}"
}
reverted_tag() { # usage: reverted_tag <what>: the edit is drift, and a revert puts the tags back
  drift_code 1 "$1"
  drift_code 0 "$1" --revert --yes
  wait_tag team "core true" "$1, reverted"
  wait_tag other "kept false" "$1, reverted"
  drift_code 0 "$1, after the revert"
}
# Auto Scaling refuses a tag without PropagateAtLaunch, and a switch of it alone is an edit too (#9658).
tag_edits() { # usage: tag_edits <route> [older]: `older` the baseline is stripped, and again after each revert
  local older="${2:-}"
  GROUP="$(resource_state Asg | jq -er '.physicalId')"
  wait_tag team "core true" "$1, as deployed"
  drift_code 0 "$1, as deployed"
  set_tag team hand true
  wait_tag team "hand true" "$1, value edited"
  reverted_tag "$1, value edited"
  # The revert completed the recorded tags.
  strip_baseline "${older}"
  aws autoscaling delete-tags --region "${REGION}" \
    --tags "ResourceId=${GROUP},ResourceType=auto-scaling-group,Key=team"
  wait_tag team "" "$1, tag deleted"
  reverted_tag "$1, tag deleted"
  strip_baseline "${older}"
  set_tag team core false
  wait_tag team "core false" "$1, PropagateAtLaunch switched"
  reverted_tag "$1, PropagateAtLaunch switched"
}
# What an older cdkd recorded: the tags without the member.
strip_baseline() { # usage: strip_baseline <older or nothing>
  [ "$1" = older ] || return 0
  local state
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")" || return 1
  jq -e '.resources.Asg.observedProperties.Tags | all(has("PropagateAtLaunch"))' <<<"${state}" >/dev/null ||
    fail "the baseline has a tag without PropagateAtLaunch"
  jq -c '.resources.Asg.observedProperties.Tags |= map(del(.PropagateAtLaunch))' <<<"${state}" |
    aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --content-type application/json
}

echo "==> Create the group, and put back edits of its tags"
deploy none
tag_edits "SDK route"
strip_baseline older
tag_edits "SDK route, older baseline" older

echo "==> Move the group to Cloud Control"
deploy none --recreate-via-cc-api Asg
aws cloudcontrol get-resource --type-name AWS::AutoScaling::AutoScalingGroup --region "${REGION}" \
  --identifier "$(resource_state Asg | jq -er '.physicalId')" --query ResourceDescription.Properties --output text |
  jq -c '{NotificationConfigurations}'
GROUP="$(resource_state Asg | jq -er '.physicalId')"
ONE="$(resource_state TopicOne | jq -er '.physicalId')"
TWO="$(resource_state TopicTwo | jq -er '.physicalId')"
assert_topic "" "create"
tag_edits "Cloud Control route"

echo "==> A failed update adds the notification, then the template goes back"
failed_deploy one
notify "${ONE}"
deploy none
assert_topic "" "removal after a failed addition"
assert_settled "removal after a failed addition"

echo "==> A failed removal is sent again"
deploy one
assert_topic "${ONE}" "addition"
failed_deploy none
notify "${ONE}"
deploy none
assert_topic "" "retried removal"
assert_settled "retried removal"

echo "==> A failed change is sent again and confirmed"
deploy one
failed_deploy two
out="$(deploy two 2>&1)" || fail "the retried change failed: ${out}"
if grep -qF 'did not hold' <<<"${out}"; then fail "the retried change was not confirmed: ${out}"; fi
assert_topic "${TWO}" "retried change"
assert_settled "retried change"

echo "==> A failed move to the plural spelling is sent again and settles"
deploy one
export CDKD_TEST_PLURAL=true
failed_deploy one
out="$(deploy one 2>&1)" || fail "the retried move failed: ${out}"
unset CDKD_TEST_PLURAL
if grep -qF 'did not hold' <<<"${out}"; then fail "the retried move was not confirmed: ${out}"; fi
assert_topic "${ONE}" "move to the plural"
assert_settled "move to the plural"

echo "==> A removal leaves a notification that someone else added"
deploy one
failed_deploy none
notify "${ONE}"
notify "${TWO}"
out="$(deploy none 2>&1)" || fail "the removal beside another notification failed: ${out}"
[ "$(grep -cF "AWS also holds a notification to ${TWO}" <<<"${out}")" = 1 ] || fail "no single warning: ${out}"
grep -qF "The notification to ${ONE}, which the template no longer declares, stays too" <<<"${out}" ||
  fail "the warning does not name the stack's own notification: ${out}"
assert_topic "$(jq -rn --arg a "${ONE}" --arg b "${TWO}" '[$a, $b] | unique | join(" ")')" "kept notification"
assert_settled "kept notification"

echo "==> Destroy and verify cleanup"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force
[ "$(aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${GROUP}" --region "${REGION}" \
  --query 'length(AutoScalingGroups)' --output text)" = 0 ] || fail "the group still exists"
assert_gone "topic still exists" aws sns get-topic-attributes --topic-arn "${ONE}" --region "${REGION}"
assert_gone "topic still exists" aws sns get-topic-attributes --topic-arn "${TWO}" --region "${REGION}"
assert_no_state
trap - EXIT INT TERM
echo "[verify] PASS — NotificationConfiguration removed and changed after a failed update, tag edits reverted"
