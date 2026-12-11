#!/usr/bin/env bash
# verify.sh -- cdkd AWS::VpcLattice::TargetGroup and AWS::VpcLattice::Service
# without a Name (issue #8063).
#
# The types have no SDK provider, so they go through Cloud Control. Their
# schemas leave `Name` optional, and the create handler names an un-named one
# `random-<uuid>` on EACH invocation: the re-invocation re-sends the create
# under the same client token with another name, and VPC Lattice refuses it
# ("The request uses the same client token as a previous, but non-identical
# request"). The create failed on every stack and left the first target group
# behind out of state. cdkd now fills a generated name on the create
# (`FALLBACK_NAME_RULES` in `src/provisioning/resource-name/fallback-rules.ts`),
# as CloudFormation generates one, and takes it back out of the update bag.
#
# Phases:
#   1. Deploy a VPC (no NAT), an IP target group and a service, neither named.
#      Assert: the deploy succeeds; state records both on the Cloud Control
#      route; AWS reports each ACTIVE under a generated
#      `cdkdvpclatticedefaultname-...` name (never the handler's `random-...`)
#      that fits the schema's pattern.
#   2. `cdkd diff` reports no changes (the generated name must not read as a
#      create-only change on the next run).
#   3. UPDATE (CDKD_TEST_UPDATE=true: health check path /healthz, service auth
#      type AWS_IAM). Assert both reached AWS in place (same ARN, same creation
#      time, same name); a diff under the same mode is clean.
#   4. Destroy. Assert the target group, the service, the VPC and the state
#      file are gone, and no target group of any name is left in the VPC.
#
# Required env vars: STATE_BUCKET; AWS_REGION (defaults us-east-1).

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

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdVpcLatticeDefaultName"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
TG_LOGICAL="TargetGroup"
SERVICE_LOGICAL="Service"
VPC_LOGICAL="Vpc8378EB38"
# Every name cdkd generates here starts with the lowercased stack name.
NAME_PREFIX="cdkdvpclatticedefaultname-"
WORK_DIR=""

CLEANED_UP=0
PRE_RUN=0
# Ids of this fixture's target groups / services, by the generated-name prefix.
# Best-effort: the sweep below runs under `set +eu`.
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
  # `state destroy` throws when there is no state, as before any run and after a
  # PASS, so its failure means something only for a state that exists. Anything
  # but a clean not-found counts as existing: keeping a record costs nothing.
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
  # A deploy that failed before state recorded them leaves resources nothing
  # here knows, named NAME_PREFIX... The account is shared and a peer may be
  # running this fixture, so only this run's own teardown deletes by name:
  # before the run, a match is reported and stops it.
  LEFT_BY_NAME=""
  case "${NAME_PREFIX}" in
    cdkdvpclatticedefaultname-)
      for id in $(tg_ids_by_prefix) $(service_ids_by_prefix); do
        if [ "${PRE_RUN}" = "1" ]; then
          LEFT_BY_NAME="${LEFT_BY_NAME} ${id}"
        else
          case "${id}" in
            tg-*) aws vpc-lattice delete-target-group --region "${REGION}" --target-group-identifier "${id}" >/dev/null 2>&1 ||
              echo "WARN: could not delete VPC Lattice target group ${id}" >&2 ;;
            svc-*) aws vpc-lattice delete-service --region "${REGION}" --service-identifier "${id}" >/dev/null 2>&1 ||
              echo "WARN: could not delete VPC Lattice service ${id}" >&2 ;;
          esac
        fi
      done
      ;;
    *)
      echo "WARN: teardown sweep refused: NAME_PREFIX='${NAME_PREFIX}' is not this fixture's" >&2
      ;;
  esac
  # The state is the only record of what a failed `state destroy` left behind.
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
# Created AFTER the pre-run cleanup above, which removes it.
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
# The Lattice creates and updates settle asynchronously.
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
# The schema's Name pattern (CloudFormation registry, 2026-12-11) and the
# generated prefix; never the handler's `random-<uuid>`.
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
  # cdkd's own line (src/cli/commands/diff.ts), naming this stack.
  if ! grep -qF "No changes detected for stack ${STACK}" "${WORK_DIR}/diff.log"; then
    echo "FAIL: diff $1 is not clean. Tail:" >&2
    tail -20 "${WORK_DIR}/diff.log" >&2
    exit 1
  fi
}

# --- Phase 1: deploy --------------------------------------------------------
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

# --- Phase 2: diff is clean -------------------------------------------------
echo "==> Phase 2: diff (expect no changes)"
CDKD_TEST_UPDATE= assert_clean_diff "after the create"
echo "    diff reports no changes"

# --- Phase 3: UPDATE in place -----------------------------------------------
echo "==> Phase 3: update (health check path /healthz, service auth type AWS_IAM)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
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

# --- Phase 4: destroy -------------------------------------------------------
echo "==> Phase 4: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# Lattice deletes are asynchronous: wait out DELETE_IN_PROGRESS (bounded) before the strict probes.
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
# No target group of ANY name in the VPC: a handler-named remnant is not in state.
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
