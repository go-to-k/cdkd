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

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdVpcLatticeDefaultName"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
TG_LOGICAL="TargetGroup"
SERVICE_LOGICAL="Service"
VPC_LOGICAL="Vpc8378EB38"
# Must match the lowercased stack name, which starts every name cdkd generates here.
NAME_PREFIX="cdkdvpclatticedefaultname-"
WORK_DIR=""

CLEANED_UP=0
PRE_RUN=0
tg_ids_by_prefix() {
  aws vpc-lattice list-target-groups --region "${REGION}" \
    --query "items[?starts_with(name, '${NAME_PREFIX}')].id" --output text 2>/dev/null | grep -v '^None$'
}
service_ids_by_prefix() {
  aws vpc-lattice list-services --region "${REGION}" \
    --query "items[?starts_with(name, '${NAME_PREFIX}')].id" --output text 2>/dev/null | grep -v '^None$'
}
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${WORK_DIR:-}" ]; then
    rm -f "${WORK_DIR:?}"/*.log
    rmdir "${WORK_DIR}" 2>/dev/null
  fi
  # `state destroy` fails when no state exists; anything but a clean not-found counts as existing,
  # so the record is kept.
  STATE_LEFT=0
  if [ -n "${STATE_BUCKET:-}" ]; then
    if STATE_HEAD="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
      STATE_LEFT=1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${STATE_HEAD}"; then
      STATE_LEFT=1
    fi
  fi
  if [ "${STATE_LEFT}" = "1" ] && [ -f "${LOCAL_DIST}" ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    STATE_LEFT=0
  fi
  # The account is shared and a peer may run this fixture: delete by name only in this run's own
  # teardown, never pre-run.
  LEFT_BY_NAME=""
  case "${NAME_PREFIX}" in
    cdkdvpclatticedefaultname-)
      for id in $(service_ids_by_prefix) $(tg_ids_by_prefix); do
        if [ "${PRE_RUN}" = "1" ]; then
          LEFT_BY_NAME="${LEFT_BY_NAME} ${id}"
        else
          case "${id}" in
            tg-*) aws vpc-lattice delete-target-group --region "${REGION}" --target-group-identifier "${id}" >/dev/null 2>&1 ||
              echo "WARN: could not delete VPC Lattice target group ${id}" >&2 ;;
            svc-*)
              # Only this run's own service may lose its listener.
              if [ "${SERVICE_ARN:-}" != "" ] && [ "${id}" = "${SERVICE_ARN##*/}" ]; then
                for lid in $(aws vpc-lattice list-listeners --region "${REGION}" --service-identifier "${id}" \
                  --query 'items[].id' --output text 2>/dev/null); do
                  aws vpc-lattice delete-listener --region "${REGION}" --service-identifier "${id}" \
                    --listener-identifier "${lid}" >/dev/null 2>&1
                done
              fi
              aws vpc-lattice delete-service --region "${REGION}" --service-identifier "${id}" >/dev/null 2>&1 ||
              echo "WARN: could not delete VPC Lattice service ${id}" >&2 ;;
          esac
        fi
      done
      ;;
    *)
      echo "WARN: teardown sweep refused: NAME_PREFIX='${NAME_PREFIX}' is not this fixture's" >&2
      ;;
  esac
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and resources of ${STACK} may remain" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
  if [ -n "${LEFT_BY_NAME}" ]; then
    echo "FAIL: ${STACK} resources exist before this run, possibly a peer's live run:${LEFT_BY_NAME}" >&2
    exit 1
  fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
PRE_RUN=1
cleanup
# Create after the pre-run cleanup, which removes it.
WORK_DIR="$(mktemp -d)"
PRE_RUN=0
CLEANED_UP=0

read_state() { # $1 = python expression over `s` (the state fetched into STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
tg_field() { # usage: tg_field <query>; strict, no fallback
  aws vpc-lattice get-target-group --region "${REGION}" --target-group-identifier "${TG_ARN}" --query "$1" --output text
}
service_field() { # usage: service_field <query>; strict, no fallback
  aws vpc-lattice get-service --region "${REGION}" --service-identifier "${SERVICE_ARN}" --query "$1" --output text
}
target_states() { # prints `<id>=<status>` per target
  aws vpc-lattice list-targets --region "${REGION}" --target-group-identifier "${TG_ARN}" \
    --query 'items[].[id,status]' --output text | awk '{print $1 "=" $2}' | sort | tr '\n' ' '
}
# Cloud Control must still list the draining target, or the phase proves nothing.
assert_draining_premise() { # $1 = phase label
  local states listed
  states="$(target_states)" || return 1
  listed="$(aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::VpcLattice::TargetGroup \
    --identifier "${TG_ARN}" --query 'ResourceDescription.Properties' --output text)" || return 1
  if ! grep -qF '10.0.0.11=DRAINING' <<<"${states}" || ! grep -qF '10.0.0.11' <<<"${listed}"; then
    echo "FAIL: premise gone $1: 10.0.0.11 is not draining on AWS and listed by Cloud Control (${states}/ ${listed})" >&2
    exit 1
  fi
  echo "    premise $1: ${states}"
}
assert_target_registered() { # $1 = phase label
  local states=""
  for _ in $(seq 1 60); do
    states="$(target_states)" || return 1
    if grep -qE '10\.0\.0\.11=(INITIAL|HEALTHY|UNHEALTHY|UNAVAILABLE)' <<<"${states}"; then return 0; fi
    sleep 5
  done
  echo "FAIL: 10.0.0.11 is not registered $1 (${states})" >&2
  exit 1
}
run_drift() { # usage: run_drift <expected exit code> <phase label> [args...]
  local want="$1" label="$2" rc=0
  shift 2
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" >"${WORK_DIR}/drift.log" 2>&1 || rc=$?
  cat "${WORK_DIR}/drift.log"
  [ "${rc}" -eq "${want}" ] ||
    { echo "FAIL: drift ${label} exited ${rc}, expected ${want} (go-to-k/cdkd#9083)" >&2; exit 1; }
}
wait_active() { # $1 = label, $2 = field function
  local s=""
  for _ in $(seq 1 60); do
    s="$("$2" status)"
    [ "${s}" = "ACTIVE" ] && return 0
    sleep 5
  done
  echo "FAIL: $1 status '${s}', expected ACTIVE" >&2
  exit 1
}
assert_generated_name() { # $1 = label, $2 = name, $3 = the pattern's refused prefix, $4 = max length
  case "$2" in
    "${NAME_PREFIX}"*) ;;
    *) echo "FAIL: $1 is named '$2', not a generated ${NAME_PREFIX}... name (go-to-k/cdkd#8063)" >&2; exit 1 ;;
  esac
  python3 -c "import re, sys; n = sys.argv[1]; sys.exit(0 if re.fullmatch(r'(?!' + re.escape(sys.argv[2]) + r')(?![-])(?!.*[-]$)(?!.*[-]{2})[a-z0-9-]+', n) and 3 <= len(n) <= int(sys.argv[3]) else 1)" "$2" "$3" "$4" ||
    { echo "FAIL: $1 name '$2' does not fit the schema's pattern (3-$4 of [a-z0-9-], not starting $3)" >&2; exit 1; }
}
assert_clean_diff() { # $1 = phase label; runs under the caller's CDKD_TEST_UPDATE
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${WORK_DIR}/diff.log" 2>&1
  if ! grep -qF "No changes detected for stack ${STACK}" "${WORK_DIR}/diff.log"; then
    echo "FAIL: diff $1 is not clean. Tail:" >&2
    tail -20 "${WORK_DIR}/diff.log" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy (a VPC, an IP target group and a service, neither named)"
DEPLOY_RC=0
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${WORK_DIR}/deploy.log" 2>&1 || DEPLOY_RC=$?
cat "${WORK_DIR}/deploy.log"
if grep -qF 'same client token as a previous, but non-identical request' "${WORK_DIR}/deploy.log"; then
  echo "FAIL: the Cloud Control create of an un-named VPC Lattice resource was refused for a reused client token (go-to-k/cdkd#8063)" >&2
  exit 1
fi
[ "${DEPLOY_RC}" -eq 0 ] || { echo "FAIL: deploy exited ${DEPLOY_RC}" >&2; exit 1; }

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
TG_ARN="$(read_state "s['resources']['${TG_LOGICAL}']['physicalId']")"
SERVICE_ARN="$(read_state "s['resources']['${SERVICE_LOGICAL}']['physicalId']")"
VPC_ID="$(read_state "s['resources']['${VPC_LOGICAL}']['physicalId']")"
for logical in "${TG_LOGICAL}" "${SERVICE_LOGICAL}"; do
  route="$(read_state "s['resources']['${logical}'].get('provisionedBy', '')")"
  [ "${route}" = "cc-api" ] || { echo "FAIL: ${logical} provisionedBy '${route}', expected cc-api" >&2; exit 1; }
done
case "${TG_ARN}" in arn:*:vpc-lattice:*:targetgroup/tg-*) ;; *) echo "FAIL: target group physicalId '${TG_ARN}' is not a target group ARN" >&2; exit 1 ;; esac
case "${SERVICE_ARN}" in arn:*:vpc-lattice:*:service/svc-*) ;; *) echo "FAIL: service physicalId '${SERVICE_ARN}' is not a service ARN" >&2; exit 1 ;; esac
case "${VPC_ID}" in vpc-*) ;; *) echo "FAIL: VPC physicalId '${VPC_ID}' is not a VPC id" >&2; exit 1 ;; esac
wait_active "target group" tg_field
wait_active "service" service_field
TG_NAME="$(tg_field name)"
SERVICE_NAME="$(service_field name)"
assert_generated_name "the target group" "${TG_NAME}" "tg-" 128
assert_generated_name "the service" "${SERVICE_NAME}" "svc-" 40
[ "$(tg_field config.healthCheck.path)" = "/" ] ||
  { echo "FAIL: target group health check path '$(tg_field config.healthCheck.path)', expected /" >&2; exit 1; }
[ "$(service_field authType)" = "NONE" ] ||
  { echo "FAIL: service auth type '$(service_field authType)', expected NONE" >&2; exit 1; }
TG_CREATED="$(tg_field createdAt)"
SERVICE_CREATED="$(service_field createdAt)"
echo "    target group ${TG_NAME} and service ${SERVICE_NAME} created under generated names via cc-api"

echo "==> Phase 2: diff (expect no changes)"
CDKD_TEST_UPDATE= assert_clean_diff "after the create"
echo "    diff reports no changes"

echo "==> Phase 3: update (health check path /healthz, one target taken off, service auth type AWS_IAM)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${WORK_DIR}/update.log" 2>&1 ||
  { cat "${WORK_DIR}/update.log"; echo "FAIL: the update failed" >&2; exit 1; }
assert_draining_premise "after the update"
cat "${WORK_DIR}/update.log"
if grep -qF 'cc-silent-noop' "${WORK_DIR}/update.log"; then
  echo "FAIL: the update reports the draining target as not applied (go-to-k/cdkd#9083)" >&2
  exit 1
fi
run_drift 0 "after the update"
wait_active "target group" tg_field
wait_active "service" service_field
[ "$(tg_field config.healthCheck.path)" = "/healthz" ] ||
  { echo "FAIL: target group health check path after the update '$(tg_field config.healthCheck.path)', expected /healthz" >&2; exit 1; }
[ "$(service_field authType)" = "AWS_IAM" ] ||
  { echo "FAIL: service auth type after the update '$(service_field authType)', expected AWS_IAM" >&2; exit 1; }
[ "$(tg_field arn)" = "${TG_ARN}" ] && [ "$(tg_field createdAt)" = "${TG_CREATED}" ] && [ "$(tg_field name)" = "${TG_NAME}" ] ||
  { echo "FAIL: the target group was replaced or renamed by the update" >&2; exit 1; }
[ "$(service_field arn)" = "${SERVICE_ARN}" ] && [ "$(service_field createdAt)" = "${SERVICE_CREATED}" ] && [ "$(service_field name)" = "${SERVICE_NAME}" ] ||
  { echo "FAIL: the service was replaced or renamed by the update" >&2; exit 1; }
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
[ "$(read_state "s['resources']['${TG_LOGICAL}']['physicalId']")" = "${TG_ARN}" ] &&
  [ "$(read_state "s['resources']['${SERVICE_LOGICAL}']['physicalId']")" = "${SERVICE_ARN}" ] ||
  { echo "FAIL: a state physical id changed across the update" >&2; exit 1; }
CDKD_TEST_UPDATE=true assert_clean_diff "after the update"
echo "    both updated in place under their generated names; diff under the update mode is clean"

echo "==> Phase 3b: register the target again by hand, then drift --revert"
UNREGISTERED="$(aws vpc-lattice register-targets --region "${REGION}" --target-group-identifier "${TG_ARN}" \
  --targets id=10.0.0.11,port=80 --query 'length(unsuccessful || `[]`)' --output text)"
[ "${UNREGISTERED}" = "0" ] || { echo "FAIL: 10.0.0.11 could not be registered by hand" >&2; exit 1; }
assert_target_registered "by hand"
run_drift 1 "after the hand registration"
grep -qF '10.0.0.11' "${WORK_DIR}/drift.log" || { echo "FAIL: drift does not name the added target" >&2; exit 1; }
run_drift 0 "--revert" --revert --yes
assert_draining_premise "after the revert"
run_drift 0 "after the revert"

echo "==> Phase 3c: deploy the target again while it drains, then take it off again"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
grep -qE '10\.0\.0\.11=(INITIAL|HEALTHY|UNHEALTHY|UNAVAILABLE)' <<<"$(target_states)" ||
  { echo "FAIL: the deploy left 10.0.0.11 unregistered: $(target_states)" >&2; exit 1; }
CDKD_TEST_UPDATE= run_drift 0 "after the target was declared again"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_draining_premise "before the destroy"

echo "==> Phase 4: destroy (while the target drains)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# Lattice deletes are asynchronous.
for _ in $(seq 1 60); do
  if gone_probe aws vpc-lattice get-target-group --region "${REGION}" --target-group-identifier "${TG_ARN}" &&
    gone_probe aws vpc-lattice get-service --region "${REGION}" --service-identifier "${SERVICE_ARN}"; then
    break
  fi
  sleep 5
done
assert_gone "VPC Lattice target group ${TG_ARN} still exists after destroy" \
  aws vpc-lattice get-target-group --region "${REGION}" --target-group-identifier "${TG_ARN}"
assert_gone "VPC Lattice service ${SERVICE_ARN} still exists after destroy" \
  aws vpc-lattice get-service --region "${REGION}" --service-identifier "${SERVICE_ARN}"
# Check target groups of any name: a handler-named remnant is not in state.
LEFT_IN_VPC="$(aws vpc-lattice list-target-groups --region "${REGION}" --vpc-identifier "${VPC_ID}" --query 'items[].name' --output text)"
[ -z "${LEFT_IN_VPC}" ] || [ "${LEFT_IN_VPC}" = "None" ] ||
  { echo "FAIL: target groups left in ${VPC_ID} after destroy: ${LEFT_IN_VPC}" >&2; exit 1; }
assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC_ID}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — an un-named VPC Lattice target group and service deployed under generated names, updated in place, diff clean, destroy left nothing"
