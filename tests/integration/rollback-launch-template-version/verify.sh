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
LOCAL_DIST="${PWD}/../../../dist/cli.js"

INSTANCES_SEEN=""

run_cdkd() { # usage: run_cdkd <command> [args...]; both streams, colours stripped, cdkd's status
  node "${LOCAL_DIST}" "$1" "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "${@:2}" 2>&1 \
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

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${INSTANCES_SEEN}" ]; then
    # shellcheck disable=SC2086
    aws ec2 terminate-instances --instance-ids ${INSTANCES_SEEN} --region "${REGION}" >/dev/null 2>&1
  fi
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

unset LT_VERSION_HOPS LT_VERSION_FAIL LT_VERSION_ANOTHER

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy; the readers use version 1"
run_cdkd deploy --yes
LT="$(state_id Lt)"
GROUP="$(state_id Asg)"
INSTANCE_A="$(state_id Inst)"
INSTANCES_SEEN="${INSTANCE_A}"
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
assert_equal "Phase 2: the launch template's earlier versions with the same content" '{"current":"3","earlier":["1"]}' \
  "$(state_json | jq -c '.resources.Lt.sameContentVersions.LatestVersionNumber')"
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
assert_equal "Phase 3: the state machine version" "${PUBLISHED_A}" "$(state_id SmVersion)"
assert_equal "Phase 3: the live state machine versions" "${PUBLISHED_A}" "$(live_machine_versions "${MACHINE}")"
echo "    diff --fail is clean; instance ${INSTANCE_A} and ${PUBLISHED_A} are kept"

echo "==> Phase 4: new readers get the current version; a group update keeps its own"
P4_RC=0
P4_OUT="$(LT_VERSION_ANOTHER=true run_cdkd diff --fail-on destructive)" || P4_RC=$?
if [ "${P4_RC}" -ne 0 ]; then
  fail_with_output "Phase 4: diff --fail-on destructive exited ${P4_RC}, expected 0" "${P4_OUT}"
fi
LT_VERSION_ANOTHER=true run_cdkd deploy --yes
NEW_GROUP="$(state_id NewAsg)"
assert_equal "Phase 4: the new group's live version" "3" "$(group_version "${NEW_GROUP}")"
assert_equal "Phase 4: the group's live version" "1" "$(group_version "${GROUP}")"
assert_equal "Phase 4: the group's live maximum size" "1" "$(aws autoscaling describe-auto-scaling-groups \
  --auto-scaling-group-names "${GROUP}" --region "${REGION}" --query 'AutoScalingGroups[0].MaxSize' --output text)"
assert_equal "Phase 4: the instance" "${INSTANCE_A}" "$(state_id Inst)"
assert_equal "Phase 4: the state machine version" "${PUBLISHED_A}" "$(state_id SmVersion)"
assert_equal "Phase 4: the new state machine version" "${MACHINE}:2" "$(state_id NewSmVersion)"
assert_equal "Phase 4: recorded versions (template, group, instance, output)" "3 1 1 1" "$(recorded_versions)"
echo "    group ${NEW_GROUP} uses version 3; ${MACHINE##*:}:2 is published"

echo "==> Phase 5: a real change moves every reader"
P5_RC=0
P5_OUT="$(LT_VERSION_HOPS=3 run_cdkd diff --fail-on destructive)" || P5_RC=$?
if [ "${P5_RC}" -ne 1 ]; then
  fail_with_output "Phase 5: diff --fail-on destructive exited ${P5_RC}, expected 1" "${P5_OUT}"
fi
if ! grep -qE 'AWS::EC2::Instance .*Inst (may|will) be replaced' <<<"${P5_OUT}"; then
  fail_with_output "Phase 5: diff does not report the instance's replacement" "${P5_OUT}"
fi
LT_VERSION_HOPS=3 run_cdkd deploy --yes
INSTANCE_B="$(state_id Inst)"
INSTANCES_SEEN="${INSTANCE_A} ${INSTANCE_B}"
if [ "${INSTANCE_B}" = "${INSTANCE_A}" ]; then
  echo "FAIL: #9140: Phase 5: the instance was not replaced for launch template version 4" >&2
  exit 1
fi
assert_equal "Phase 5: the launch template's live version" "4" "$(live_version "${LT}")"
assert_equal "Phase 5: recorded versions (template, group, instance, output)" "4 4 4 4" "$(recorded_versions)"
assert_equal "Phase 5: the group's live version" "4" "$(group_version "${GROUP}")"
assert_equal "Phase 5: the new instance's hop limit" "3" "$(instance_field "${INSTANCE_B}" MetadataOptions.HttpPutResponseHopLimit)"
assert_instance_gone "the old instance ${INSTANCE_A} survived the replacement" "${INSTANCE_A}"
PUBLISHED_B="$(state_id SmVersion)"
assert_equal "Phase 5: the state machine version" "${MACHINE}:3" "${PUBLISHED_B}"
assert_equal "Phase 5: the revision the state machine version reads" "$(revision machine)" "$(revision version)"
assert_equal "Phase 5: the live state machine versions" "${PUBLISHED_B}" "$(live_machine_versions "${MACHINE}")"
echo "    instance replaced (${INSTANCE_A} -> ${INSTANCE_B}); the group moved to version 4"

echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_instance_gone "instance ${INSTANCE_B} still exists after destroy" "${INSTANCE_B}"
GROUPS_LEFT="$(aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${GROUP}" \
  --region "${REGION}" --query 'length(AutoScalingGroups)' --output text)"
assert_equal "Phase 6: groups left after destroy" "0" "${GROUPS_LEFT}"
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
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS - readers of a rolled-back launch template keep their version (#9140), all 6 phases passed"
