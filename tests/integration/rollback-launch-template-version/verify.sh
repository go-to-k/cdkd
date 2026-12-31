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

STACK="CdkdRollbackLaunchTemplateVersionExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CONSUMER="CdkdRollbackLaunchTemplateVersionConsumer"
CONSUMER_KEY="cdkd/${CONSUMER}/${REGION}/state.json"
FIXTURE_TAG="Name=tag:cdkd-fixture,Values=rollback-launch-template-version"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

run_cdkd() { # usage: run_cdkd <command> [args...]; both streams, colours stripped, cdkd's status
  cdkd_on "${STACK}" "$@"
}
cdkd_on() { # usage: cdkd_on <stack> <command> [args...]
  local stack="$1"
  shift
  node "${LOCAL_DIST}" "$1" "${stack}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "${@:2}" 2>&1 \
    | sed $'s/\x1b\\[[0-9;]*m//g'
}
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -
}
state_id() { # usage: state_id <logicalId>; the recorded physical id
  state_json | jq -r --arg id "$1" '.resources[$id].physicalId // empty'
}
recorded_versions() { # "<launch template> <group> <instance> <output>"
  state_json | jq -r '[
      .resources.Lt.attributes.LatestVersionNumber,
      .resources.Asg.properties.LaunchTemplate.Version,
      .resources.Inst.properties.LaunchTemplate.Version,
      .outputs.LtVersion
    ] | map(. // "<absent>" | tostring) | join(" ")'
}
live_version() { # usage: live_version <launch template id>
  aws ec2 describe-launch-templates --launch-template-ids "$1" --region "${REGION}" \
    --query 'LaunchTemplates[0].LatestVersionNumber' --output text
}
group_version() { # usage: group_version <group name>
  aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "$1" --region "${REGION}" \
    --query 'AutoScalingGroups[0].LaunchTemplate.Version' --output text
}
instance_field() { # usage: instance_field <instance id> <query under the instance>
  aws ec2 describe-instances --instance-ids "$1" --region "${REGION}" \
    --query "Reservations[0].Instances[0].$2" --output text
}
revision() { # usage: revision <machine|version>; the recorded revision id
  case "$1" in
    machine) state_json | jq -r '.resources.Sm.attributes.StateMachineRevisionId // "<absent>"' ;;
    version) state_json | jq -r '.resources.SmVersion.properties.StateMachineRevisionId // "<absent>"' ;;
  esac
}
kafka_versions() { # "<recorded revision> <live revision> <recorded reader> <live reader>"
  local state arn queue
  state="$(state_json)"
  arn="$(jq -r '.resources.Kafka.physicalId' <<<"${state}")"
  queue="$(jq -r '.resources.KafkaReader.physicalId' <<<"${state}")"
  echo "$(jq -r '.resources.Kafka.attributes | (.LatestRevision.Revision // .["LatestRevision.Revision"])' <<<"${state}")" \
    "$(aws kafka describe-configuration --arn "${arn}" --region "${REGION}" --query LatestRevision.Revision --output text)" \
    "$(jq -r '.resources.KafkaReader.properties.DelaySeconds' <<<"${state}")" \
    "$(aws sqs get-queue-attributes --queue-url "${queue}" --attribute-names DelaySeconds --region "${REGION}" \
      --query Attributes.DelaySeconds --output text)"
}
assert_kafka() { # usage: assert_kafka "<desc>" <expected>; SQS can take 60 s to show a new attribute
  local actual
  for _ in $(seq 1 18); do
    actual="$(kafka_versions)"
    [ "${actual}" = "$2" ] && return 0
    sleep 5
  done
  assert_equal "$1" "$2" "${actual}"
}
live_machine_versions() { # usage: live_machine_versions <state machine arn>; sorted, space separated
  aws stepfunctions list-state-machine-versions --state-machine-arn "$1" --region "${REGION}" \
    --query 'stateMachineVersions[].stateMachineVersionArn' --output text | tr '\t' '\n' | sort | xargs
}
assert_equal() { # usage: assert_equal "<desc>" <expected> <actual>
  if [ "$3" != "$2" ]; then
    echo "FAIL: #9140: $1: got '$3', expected '$2'" >&2
    exit 1
  fi
}
fail_with_output() { # usage: fail_with_output "<desc>" "<output>"
  printf '%s\n' "$2" | sed 's/^/  /'
  echo "FAIL: #9140: $1 (output above)" >&2
  exit 1
}
assert_instance_gone() { # usage: assert_instance_gone "<desc>" <instance id>
  local st
  st="$(instance_field "$2" State.Name)" || { echo "FAIL: $1: describe-instances failed" >&2; exit 1; }
  case "${st}" in shutting-down|terminated) ;; *) echo "FAIL: $1 (state ${st})" >&2; exit 1 ;; esac
}

destroy_leftover() { # usage: destroy_leftover <stack>; keeps the state file unless the destroy succeeded
  local stack="$1" out rc
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${stack}/${REGION}/state.json" >/dev/null 2>&1 || return 0
  out="$(node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes 2>&1)"
  rc=$?
  if [ "${rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}/${REGION}/state.json" >/dev/null 2>&1
  else
    printf '%s\n' "${out}" | sed 's/^/  /' >&2
    echo "    cleanup: 'state destroy ${stack}' exited ${rc}; its state file is kept" >&2
  fi
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}/${REGION}/lock.json" >/dev/null 2>&1
}
cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    destroy_leftover "${CONSUMER}"
    destroy_leftover "${STACK}"
  fi
  local left
  left="$(aws ec2 describe-instances --region "${REGION}" --filters "${FIXTURE_TAG}" \
    'Name=instance-state-name,Values=pending,running,stopping,stopped' \
    --query 'Reservations[].Instances[].InstanceId' --output text)"
  if [ -n "${left}" ]; then
    echo "    cleanup: terminating leftover instances: ${left}" >&2
    # shellcheck disable=SC2086
    aws ec2 terminate-instances --instance-ids ${left} --region "${REGION}" >/dev/null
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

unset LT_VERSION_HOPS LT_VERSION_FAIL LT_VERSION_ANOTHER LT_VERSION_TAG

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy; the readers use version 1"
run_cdkd deploy --yes
LT="$(state_id Lt)"
GROUP="$(state_id Asg)"
INSTANCE_A="$(state_id Inst)"
MACHINE="$(state_id Sm)"
PUBLISHED_A="$(state_id SmVersion)"
if [ -z "${MACHINE}" ] || [ "${PUBLISHED_A}" != "${MACHINE}:1" ]; then
  echo "FAIL: Phase 1: state records state machine '${MACHINE}', version '${PUBLISHED_A}'" >&2
  exit 1
fi
REVISION_A="$(revision machine)"
assert_equal "Phase 1: the revision the state machine version reads" "${REVISION_A}" "$(revision version)"
if [ -z "${LT}" ] || [ -z "${GROUP}" ] || [ -z "${INSTANCE_A}" ]; then
  echo "FAIL: Phase 1: state records launch template '${LT}', group '${GROUP}', instance '${INSTANCE_A}'" >&2
  exit 1
fi
assert_equal "Phase 1: recorded versions (template, group, instance, output)" "1 1 1 1" "$(recorded_versions)"
assert_kafka "Phase 1: MSK revision and its reader (recorded, live)" "1 1 1 1"
KAFKA="$(state_id Kafka)"
assert_equal "Phase 1: the instance's hop limit" "2" "$(instance_field "${INSTANCE_A}" MetadataOptions.HttpPutResponseHopLimit)"

echo "==> Phase 2: a failed deploy of a launch template change, and its rollback"
P2_RC=0
P2_OUT="$(LT_VERSION_HOPS=3 LT_VERSION_FAIL=true run_cdkd deploy --yes)" || P2_RC=$?
if [ "${P2_RC}" -eq 0 ]; then
  fail_with_output "Phase 2: the deploy with a refused queue succeeded" "${P2_OUT}"
fi
if ! grep -qF 'FailingQueue' <<<"${P2_OUT}"; then
  fail_with_output "Phase 2: the deploy failed without naming the refused queue" "${P2_OUT}"
fi
# Premise: the rollback made version 3. Without it, the checks below show nothing.
if [ "$(live_version "${LT}")" != "3" ]; then
  fail_with_output "Phase 2: the launch template is at version $(live_version "${LT}"), expected 3" "${P2_OUT}"
fi
assert_equal "Phase 2: recorded versions (template, group, instance, output)" "3 1 1 1" "$(recorded_versions)"
assert_kafka "Phase 2: MSK revision and its reader (recorded, live)" "3 3 1 1"
# Premise: the rollback made another revision too.
if [ "$(revision machine)" = "${REVISION_A}" ]; then
  fail_with_output "Phase 2: the state machine is still at revision ${REVISION_A}" "${P2_OUT}"
fi
assert_equal "Phase 2: the revision the state machine version reads" "${REVISION_A}" "$(revision version)"
assert_equal "Phase 2: the group's live version" "1" "$(group_version "${GROUP}")"
assert_equal "Phase 2: the recorded instance" "${INSTANCE_A}" "$(state_id Inst)"
echo "    AWS and the template's record hold version 3; the readers stay on version 1"

echo "==> Phase 3: the original template changes nothing"
P3_RC=0
P3_OUT="$(run_cdkd diff --fail)" || P3_RC=$?
if [ "${P3_RC}" -ne 0 ]; then
  fail_with_output "Phase 3: diff --fail exited ${P3_RC} on the original template" "${P3_OUT}"
fi
if ! grep -qF "No changes detected for stack ${STACK}" <<<"${P3_OUT}"; then
  fail_with_output "Phase 3: diff does not report the stack as unchanged" "${P3_OUT}"
fi
run_cdkd deploy --yes
assert_equal "Phase 3: the instance" "${INSTANCE_A}" "$(state_id Inst)"
assert_equal "Phase 3: the instance's state" "running" "$(instance_field "${INSTANCE_A}" State.Name)"
assert_equal "Phase 3: the launch template's live version" "3" "$(live_version "${LT}")"
assert_equal "Phase 3: the group's live version" "1" "$(group_version "${GROUP}")"
assert_kafka "Phase 3: MSK revision and its reader (recorded, live)" "3 3 1 1"
assert_equal "Phase 3: the state machine version" "${PUBLISHED_A}" "$(state_id SmVersion)"
assert_equal "Phase 3: the live state machine versions" "${PUBLISHED_A}" "$(live_machine_versions "${MACHINE}")"
assert_equal "Phase 3: the launch template's earlier versions with the same content" '{"current":"3","earlier":["1"]}' \
  "$(state_json | jq -c '.resources.Lt.sameContentVersions.LatestVersionNumber')"
echo "    diff --fail is clean; instance ${INSTANCE_A} and ${PUBLISHED_A} are kept"

echo "==> Phase 4: a tag edit of the state machine makes no revision, and its version stays"
REVISION_C="$(revision machine)"
LT_VERSION_TAG=edited run_cdkd deploy --yes
TAGGED="$(aws stepfunctions list-tags-for-resource --resource-arn "${MACHINE}" --region "${REGION}" \
  --query "tags[?key=='edit'].value" --output text)"
assert_equal "Phase 4: the state machine's live tag" "edited" "${TAGGED}"
# Premise: AWS keeps the revision over a tag edit.
assert_equal "Phase 4: premise: the state machine's revision after a tag edit" "${REVISION_C}" "$(revision machine)"
assert_equal "Phase 4: the state machine version" "${PUBLISHED_A}" "$(state_id SmVersion)"
P4_RC=0
P4_OUT="$(LT_VERSION_TAG=edited run_cdkd diff --fail)" || P4_RC=$?
if [ "${P4_RC}" -ne 0 ]; then
  fail_with_output "Phase 4: diff --fail exited ${P4_RC} after the tag edit" "${P4_OUT}"
fi
LT_VERSION_TAG=edited run_cdkd deploy --yes
assert_equal "Phase 4: the state machine version after a second deploy" "${PUBLISHED_A}" "$(state_id SmVersion)"
assert_equal "Phase 4: the live state machine versions" "${PUBLISHED_A}" "$(live_machine_versions "${MACHINE}")"
echo "    revision ${REVISION_C} and ${PUBLISHED_A} are kept over two deploys"

echo "==> Phase 5: another stack imports the version"
cdkd_on "${CONSUMER}" deploy --yes
PARAMETER="$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_KEY}" - | jq -r '.resources.Imported.physicalId // empty')"
assert_equal "Phase 5: the imported version" "1" "$(aws ssm get-parameter --name "${PARAMETER}" --region "${REGION}" \
  --query Parameter.Value --output text)"

echo "==> Phase 6: new readers get the current version; a group update keeps its own"
P6_RC=0
P6_OUT="$(LT_VERSION_ANOTHER=true run_cdkd diff --fail-on destructive)" || P6_RC=$?
if [ "${P6_RC}" -ne 0 ]; then
  fail_with_output "Phase 6: diff --fail-on destructive exited ${P6_RC}, expected 0" "${P6_OUT}"
fi
LT_VERSION_ANOTHER=true run_cdkd deploy --yes
NEW_GROUP="$(state_id NewAsg)"
assert_equal "Phase 6: the new group's live version" "3" "$(group_version "${NEW_GROUP}")"
assert_equal "Phase 6: the group's live version" "1" "$(group_version "${GROUP}")"
assert_equal "Phase 6: the group's live maximum size" "1" "$(aws autoscaling describe-auto-scaling-groups \
  --auto-scaling-group-names "${GROUP}" --region "${REGION}" --query 'AutoScalingGroups[0].MaxSize' --output text)"
assert_equal "Phase 6: the instance" "${INSTANCE_A}" "$(state_id Inst)"
assert_equal "Phase 6: the state machine version" "${PUBLISHED_A}" "$(state_id SmVersion)"
assert_equal "Phase 6: the new state machine version" "${MACHINE}:2" "$(state_id NewSmVersion)"
assert_equal "Phase 6: recorded versions (template, group, instance, output)" "3 1 1 1" "$(recorded_versions)"
echo "    group ${NEW_GROUP} uses version 3; ${MACHINE##*:}:2 is published"

echo "==> Phase 7: a real change moves every reader"
# An export in use cannot change, so its importer goes first.
node "${LOCAL_DIST}" destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "parameter ${PARAMETER} still exists after destroy" \
  aws ssm get-parameter --name "${PARAMETER}" --region "${REGION}"
P7_RC=0
P7_OUT="$(LT_VERSION_HOPS=3 run_cdkd diff --fail-on destructive)" || P7_RC=$?
if [ "${P7_RC}" -ne 1 ]; then
  fail_with_output "Phase 7: diff --fail-on destructive exited ${P7_RC}, expected 1" "${P7_OUT}"
fi
if ! grep -qE 'AWS::EC2::Instance .*Inst (may|will) be replaced' <<<"${P7_OUT}"; then
  fail_with_output "Phase 7: diff does not report the instance's replacement" "${P7_OUT}"
fi
LT_VERSION_HOPS=3 run_cdkd deploy --yes
INSTANCE_B="$(state_id Inst)"
if [ "${INSTANCE_B}" = "${INSTANCE_A}" ]; then
  echo "FAIL: #9140: Phase 7: the instance was not replaced for launch template version 4" >&2
  exit 1
fi
assert_equal "Phase 7: the launch template's live version" "4" "$(live_version "${LT}")"
assert_equal "Phase 7: recorded versions (template, group, instance, output)" "4 4 4 4" "$(recorded_versions)"
assert_kafka "Phase 7: MSK revision and its reader (recorded, live)" "4 4 4 4"
assert_equal "Phase 7: the group's live version" "4" "$(group_version "${GROUP}")"
assert_equal "Phase 7: the new instance's hop limit" "3" "$(instance_field "${INSTANCE_B}" MetadataOptions.HttpPutResponseHopLimit)"
assert_instance_gone "the old instance ${INSTANCE_A} survived the replacement" "${INSTANCE_A}"
PUBLISHED_B="$(state_id SmVersion)"
assert_equal "Phase 7: the state machine version" "${MACHINE}:3" "${PUBLISHED_B}"
assert_equal "Phase 7: the revision the state machine version reads" "$(revision machine)" "$(revision version)"
assert_equal "Phase 7: the live state machine versions" "${PUBLISHED_B}" "$(live_machine_versions "${MACHINE}")"
echo "    instance replaced (${INSTANCE_A} -> ${INSTANCE_B}); the group moved to version 4"

echo "==> Phase 8: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_instance_gone "instance ${INSTANCE_B} still exists after destroy" "${INSTANCE_B}"
GROUPS_LEFT="$(aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${GROUP}" \
  --region "${REGION}" --query 'length(AutoScalingGroups)' --output text)"
assert_equal "Phase 8: groups left after destroy" "0" "${GROUPS_LEFT}"
# A deleted state machine stays DELETING for a moment.
for _ in $(seq 1 12); do
  if gone_probe aws stepfunctions describe-state-machine --state-machine-arn "${MACHINE}" --region "${REGION}"; then
    break
  fi
  sleep 5
done
assert_gone "state machine ${MACHINE} still exists after destroy" \
  aws stepfunctions describe-state-machine --state-machine-arn "${MACHINE}" --region "${REGION}"
assert_gone "launch template ${LT} still exists after destroy" \
  aws ec2 describe-launch-templates --launch-template-ids "${LT}" --region "${REGION}"
KAFKA_LEFT="$(aws kafka list-configurations --region "${REGION}" \
  --query "Configurations[?Arn=='${KAFKA}'].Arn" --output text)"
assert_equal "Phase 8: MSK configurations left after destroy" "" "${KAFKA_LEFT}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS - readers of a rolled-back launch template keep their version (#9140), all 8 phases passed"
