#!/usr/bin/env bash
# ELBv2 restores only changed attributes on both routes (#8332).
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
# shellcheck source=../s3-versions.sh
source ../s3-versions.sh
. ../revert-identity.sh
WORK=""
BASE="CdkdCcElbv2AttributesExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET to the integration state bucket}"
RUN="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_INTEG_RUN_ID="${RUN}"
STACK="${BASE}-${RUN}"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"

echo "==> Testing ${STACK} with state prefix ${STATE_PREFIX}"
test -f "${LOCAL_DIST}"
unset CDKD_TEST_UPDATE

assert_empty() {
  assert_gone "state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "lock still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
  assert_gone "rollback journal still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"
}

# Never tear down another run or purge the evidence from a failed recovery.
cleanup() {
  local destroy_rc=0
  trap - EXIT INT TERM
  if [ -n "${WORK}" ]; then rm -rf "${WORK}"; fi
  if [ "${STACK_PHASE}" = before ]; then
    assert_empty
    return
  fi
  if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
    echo "WARN: lock present or unreadable, preserving ${STATE_PREFIX}" >&2
    return 1
  fi
  if [ "${STACK_PHASE}" = active ]; then
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
      set +e
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes
      destroy_rc=$?
      set -e
    fi
  fi
  if [ "${destroy_rc}" -eq 0 ]; then
    assert_empty
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
    s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
  else
    return "${destroy_rc}"
  fi
}

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

ids() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --only-show-errors |
    jq -ce --arg route "$1" '.resources |
      [.Alb, .Targets, .Listener] |
      select(all(.[]; .provisionedBy == $route and (.physicalId | startswith("arn:")))) |
      map(.physicalId)'
}

# Compare every reported value, including keys outside the template, by key.
attributes() {
  local alb targets listener
  alb="$(aws elbv2 describe-load-balancer-attributes --load-balancer-arn "${ALB}" --region "${REGION}" --output json)" || return 1
  targets="$(aws elbv2 describe-target-group-attributes --target-group-arn "${TARGETS}" --region "${REGION}" --output json)" || return 1
  listener="$(aws elbv2 describe-listener-attributes --listener-arn "${LISTENER}" --region "${REGION}" --output json)" || return 1
  jq -cs 'map(.Attributes | map({key:.Key,value:.Value}) | from_entries)' <<<"${alb}
${targets}
${listener}" | jq -Sc .
}

assert_values() {
  jq -e --arg timeout "$1" --arg delay "$2" --arg server "$3" '
    .[0]["idle_timeout.timeout_seconds"] == $timeout and
    .[1]["deregistration_delay.timeout_seconds"] == $delay and
    .[2]["routing.http.response.server.enabled"] == $server' >/dev/null
}

STACK_PHASE=before
cleanup
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
WORK="$(mktemp -d)"
STACK_PHASE=active
deploy

for mode in sdk cc-api template; do
  echo "==> Update and revert three ELBv2 attribute changes on ${mode}"
  route="${mode}"
  PIN=()
  if [ "${mode}" != sdk ]; then
    route=cc-api
    PIN=(--pin-cc-api Alb --pin-cc-api Targets --pin-cc-api Listener)
    if [ "${mode}" = cc-api ]; then
      deploy --recreate-via-cc-api Alb --recreate-via-cc-api Targets --recreate-via-cc-api Listener
    else
      # Repeat on the same resources without an observed baseline.
      PIN+=(--no-capture-observed-state)
      deploy "${PIN[@]}"
    fi
  fi
  BEFORE="$(ids "${route}")"
  ALB="$(jq -er '.[0]' <<<"${BEFORE}")"
  TARGETS="$(jq -er '.[1]' <<<"${BEFORE}")"
  LISTENER="$(jq -er '.[2]' <<<"${BEFORE}")"
  attributes | assert_values 80 45 true
  CDKD_TEST_UPDATE=true deploy ${PIN[@]+"${PIN[@]}"}
  test "$(ids "${route}")" = "${BEFORE}"
  if [ "${mode}" = template ]; then
    aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --only-show-errors |
      jq -e '.resources | [.Alb, .Targets, .Listener] | all(.[]; .observedProperties == null)'
    # This switch is outside the template. It must survive the timeout revert.
    aws elbv2 modify-load-balancer-attributes --region "${REGION}" --load-balancer-arn "${ALB}" \
      --attributes Key=routing.http2.enabled,Value=false >/dev/null
    attributes | jq -e '.[0]["routing.http2.enabled"] == "false"'
  fi
  BASELINE="$(attributes)"
  assert_values 90 60 false <<<"${BASELINE}"
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

  aws elbv2 modify-load-balancer-attributes --region "${REGION}" --load-balancer-arn "${ALB}" \
    --attributes Key=idle_timeout.timeout_seconds,Value=80 >/dev/null
  aws elbv2 modify-target-group-attributes --region "${REGION}" --target-group-arn "${TARGETS}" \
    --attributes Key=deregistration_delay.timeout_seconds,Value=45 >/dev/null
  aws elbv2 modify-listener-attributes --region "${REGION}" --listener-arn "${LISTENER}" \
    --attributes Key=routing.http.response.server.enabled,Value=true >/dev/null
  attributes | assert_values 80 45 true
  RC=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${WORK}/drift.json" || RC=$?
  test "${RC}" -eq 1
  jq -e '[.[].drifted[].logicalId] | sort == ["Alb","Listener","Targets"]' "${WORK}/drift.json"

  revert_identity_snapshot "${WORK}/before" "${STACK}" Alb Listener Targets
  RC=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes >"${WORK}/revert.log" 2>&1 || RC=$?
  revert_identity_verify "${WORK}/before" "${WORK}/after" 3 "${WORK}/revert.log"
  cat "${WORK}/revert.log"
  test "${RC}" -eq 0
  test "$(ids "${route}")" = "${BEFORE}"
  test "$(attributes)" = "${BASELINE}"
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
  if [ "${route}" = sdk ]; then SDK_IDS="${BEFORE}"; fi
done

node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty
for resources in "${SDK_IDS}" "${BEFORE}"; do
  assert_gone "listener still present" aws elbv2 describe-listeners --region "${REGION}" --listener-arns "$(jq -er '.[2]' <<<"${resources}")"
  assert_gone "target group still present" aws elbv2 describe-target-groups --region "${REGION}" --target-group-arns "$(jq -er '.[1]' <<<"${resources}")"
  assert_gone "load balancer still present" aws elbv2 describe-load-balancers --region "${REGION}" --load-balancer-arns "$(jq -er '.[0]' <<<"${resources}")"
done
cleanup
echo "[verify] PASS — ELBv2 attributes restored in place on both routes"
