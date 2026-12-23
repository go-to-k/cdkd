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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdGameLiftFleetPortsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }
[ -d node_modules ] || npm install

assert_gone "state of an earlier run exists; destroy ${STACK} first" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
STARTED=0
FLEET=""
cleanup() {
  [ "${STARTED}" = 1 ] || return 0
  echo "==> Cleanup"
  set +eu
  [ -n "${FLEET}" ] || FLEET="$(recorded_id Fleet 2>/dev/null)"
  node "${LOCAL_DIST}" state destroy "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  case "${FLEET}" in
    fleet-?*) aws gamelift delete-fleet --fleet-id "${FLEET}" --region "${REGION}" >/dev/null 2>&1 ;;
    *) ;;
  esac
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    echo "WARN: ${STACK} still lists resources; re-run cdkd state destroy ${STACK} --region ${REGION} --yes" >&2
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

deploy() { # usage: deploy <phase> [deploy options...]
  local phase="$1"
  shift
  echo "==> Phase ${phase}: deploy"
  STARTED=1
  CDKD_TEST_PHASE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes "$@"
}
record() { # usage: record <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -e --arg id "$1" '.resources[$id]'
}
recorded_id() { # usage: recorded_id <logical id>
  record "$1" | jq -er '.physicalId'
}
drift_report() {
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --stack-region "${REGION}" --json
}

ports() {
  aws gamelift describe-fleet-port-settings --fleet-id "${FLEET}" --region "${REGION}" --output json |
    jq -c '[.InboundPermissions[] | "\(.FromPort)-\(.ToPort)/\(.Protocol) \(.IpRange)"] | sort'
}
expect_ports() { # usage: expect_ports <json list of the declared ports> <phase>
  local held wanted
  wanted="$(jq -cn --argjson own "$1" --argjson service "${SERVICE_PORTS}" '$own + $service | sort')"
  held="$(ports)"
  [ "${held}" = "${wanted}" ] || { echo "FAIL: after phase $2 the fleet's ports are ${held}, expected ${wanted} (go-to-k/cdkd#9006)" >&2; exit 1; }
  [ "$(recorded_id Fleet)" = "${FLEET}" ] || { echo "FAIL: phase $2 replaced the fleet" >&2; exit 1; }
  echo "    OK: ports are ${held}"
}

deploy 1
FLEET="$(recorded_id Fleet)"
SERVICE_PORTS="$(ports | jq -c '. - ["33600-33610/UDP 10.0.0.0/8","33620-33625/UDP 10.0.0.0/8"]')"
MEASURED='["1900-2000/TCP 0.0.0.0/0","33400-33500/UDP 0.0.0.0/0"]'
if [ "${SERVICE_PORTS}" != "${MEASURED}" ]; then
  echo "FAIL: GameLift opened ${SERVICE_PORTS}, not ${MEASURED}: update src/provisioning/cc-service-added-entries.ts" >&2
  exit 1
fi
expect_ports '["33600-33610/UDP 10.0.0.0/8","33620-33625/UDP 10.0.0.0/8"]' 1
# Load-bearing: writing or removing the declared list alone closes GameLift's own ports.
deploy 2
expect_ports '["33600-33610/UDP 10.0.0.0/8"]' 2
echo "==> Drift after phase 2, against the snapshot"
DRIFT_RC=0
DRIFT="$(drift_report)" || DRIFT_RC=$?
if [ "${DRIFT_RC}" != 0 ] || ! jq -e 'length == 1 and .[0].drifted == [] and ([.[0].clean[] | select(.logicalId == "Fleet")] | length) == 1' <<<"${DRIFT}" >/dev/null; then
  echo "FAIL: cdkd drift (exit ${DRIFT_RC}) did not find the unchanged fleet clean: ${DRIFT} (go-to-k/cdkd#9006)" >&2
  exit 1
fi
echo "    OK: the fleet is clean"
deploy 3
expect_ports '[]' 3
deploy 4 --no-capture-observed-state
expect_ports '["33630-33635/UDP 10.0.0.0/8"]' 4
echo "==> Drift after phase 4, against the template alone"
record Fleet | jq -e 'has("observedProperties") | not' >/dev/null || { echo "FAIL: premise: phase 4 recorded a snapshot" >&2; exit 1; }
# Load-bearing: the template does not declare GameLift's own ports.
DRIFT="$(drift_report)" || true
if [ -z "${DRIFT}" ] || ! jq -e 'length == 1 and ([.[0] | .clean[], .drifted[] | select(.logicalId == "Fleet")] | length) == 1 and ([.[0].drifted[].changes[].path | select(startswith("EC2InboundPermissions"))] | length) == 0' <<<"${DRIFT}" >/dev/null; then
  echo "FAIL: cdkd drift reported the ports GameLift opened, or did not compare the fleet: ${DRIFT} (go-to-k/cdkd#9006)" >&2
  exit 1
fi
echo "    OK: GameLift's own ports are not drift"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
assert_gone "fleet ${FLEET} still exists after destroy" aws gamelift describe-fleet-port-settings --fleet-id "${FLEET}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
trap - EXIT INT TERM
echo "[verify] PASS — a GameLift Realtime fleet keeps the ports GameLift opened when the declared list changes"
