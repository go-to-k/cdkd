#!/usr/bin/env bash
# verify.sh — `cdkd drift` reports an update its provider reported applied but
# AWS never took (go-to-k/cdkd#8610).
#
# Phases:
#   1. Deploy baseline: the Cloud Map service's routing policy is MULTIVALUE;
#      `cdkd drift` is clean (exit 0).
#   2. Deploy CDKD_TEST_UPDATE=true (RoutingPolicy WEIGHTED): Cloud Map keeps
#      MULTIVALUE, as CloudFormation does (#5373). The deploy warns that the
#      read right after the update still shows the previous DnsConfig, and the
#      state record names DnsConfig unsettled.
#   3. `cdkd drift` reports the service drifted at DnsConfig (exit 1). Before
#      #8610 the post-write read was the baseline and drift reported no drift.
#   3b. A second CDKD_TEST_UPDATE=true deploy keeps the mark; drift still exits 1.
#   3c. `cdkd drift --revert --yes` refuses DnsConfig (exit 2), sends nothing
#      for it and keeps the mark.
#   4. `cdkd drift --accept --yes` records what AWS holds and clears the mark;
#      a plain `cdkd drift` is clean again.
#   5. Destroy; the service, namespace, VPC and the state file are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="CdkdDriftUnappliedUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SERVICE_NAME="cdkd-drift-unapplied-svc"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Recorded ids, so the teardown can confirm each is gone.
SERVICE_ID=""
NAMESPACE_ID=""
VPC_ID=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${P2_LOG:-}" ] && rm -f "${P2_LOG}"
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -
}
live_policy() {
  aws servicediscovery get-service --id "${SERVICE_ID}" --region "${REGION}" \
    --query 'Service.DnsConfig.RoutingPolicy' --output text
}
# run_drift <expected exit> <description> [extra flags...] -> prints the output.
run_drift() {
  local want="$1" desc="$2" rc=0 out
  shift 2
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" 2>&1)" || rc=$?
  if [ "${rc}" != "${want}" ]; then
    echo "FAIL: ${desc}: cdkd drift exited ${rc}, expected ${want} (go-to-k/cdkd#8610)" >&2
    echo "${out}" >&2
    exit 1
  fi
  printf '%s' "${out}"
}

# --- Phase 1: baseline ------------------------------------------------
echo "==> Phase 1: deploy the baseline (RoutingPolicy MULTIVALUE)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE="$(state_json)"
SERVICE_ID="$(jq -r '.resources.Service.physicalId // empty' <<<"${STATE}")"
NAMESPACE_ID="$(jq -r '.resources.Namespace.physicalId // empty' <<<"${STATE}")"
VPC_ID="$(jq -r '.resources.Vpc.physicalId // empty' <<<"${STATE}")"
if [ -z "${SERVICE_ID}" ] || [ -z "${NAMESPACE_ID}" ] || [ -z "${VPC_ID}" ]; then
  echo "FAIL: the state does not record the service, namespace and VPC" >&2
  exit 1
fi
if [ "$(live_policy)" != "MULTIVALUE" ]; then
  echo "FAIL: phase 1 RoutingPolicy is '$(live_policy)', expected MULTIVALUE" >&2
  exit 1
fi
run_drift 0 "phase 1 baseline drift" >/dev/null
echo "    OK: baseline deployed, drift clean"

# --- Phase 2: the update Cloud Map does not apply ---------------------
echo "==> Phase 2: deploy CDKD_TEST_UPDATE=true (RoutingPolicy WEIGHTED)"
P2_LOG="$(mktemp -t cdkd-drift-unapplied-p2.XXXXXX)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${P2_LOG}"
P2_FLAT="$(tr '\n' ' ' <"${P2_LOG}" | tr -s ' ')"
rm -f "${P2_LOG}"
P2_LOG=""
if ! grep -qF "the update reported success, but the read right after it still shows the previous DnsConfig" <<<"${P2_FLAT}"; then
  echo "FAIL: the phase 2 deploy did not warn that DnsConfig was left unapplied (go-to-k/cdkd#8610)" >&2
  exit 1
fi
if [ "$(live_policy)" != "MULTIVALUE" ]; then
  echo "FAIL: phase 2 RoutingPolicy is '$(live_policy)'; Cloud Map was expected to keep MULTIVALUE (go-to-k/cdkd#5373)" >&2
  exit 1
fi
STATE="$(state_json)"
if [ "$(jq -r '.resources.Service.physicalId' <<<"${STATE}")" != "${SERVICE_ID}" ]; then
  echo "FAIL: the service was replaced; the routing policy change must update in place" >&2
  exit 1
fi
RECORDED="$(jq -r '.resources.Service.properties.DnsConfig.RoutingPolicy' <<<"${STATE}")"
UNSETTLED="$(jq -c '.resources.Service.unsettledProperties // []' <<<"${STATE}")"
if [ "${RECORDED}" != "WEIGHTED" ] || [ "${UNSETTLED}" != '["DnsConfig"]' ]; then
  echo "FAIL: the record holds RoutingPolicy='${RECORDED}', unsettledProperties=${UNSETTLED}; expected WEIGHTED and [\"DnsConfig\"] (go-to-k/cdkd#8610)" >&2
  exit 1
fi
echo "    OK: the deploy warned and the record names DnsConfig unsettled"

# --- Phase 3: drift reports the disagreement --------------------------
echo "==> Phase 3: cdkd drift reports the service drifted at DnsConfig"
DRIFT_JSON="$(run_drift 1 "phase 3 drift after the unapplied update" --json)"
PATHS="$(jq -r '.[0].drifted[] | select(.logicalId == "Service") | .changes[].path' <<<"${DRIFT_JSON}")"
if [ "${PATHS}" != "DnsConfig" ]; then
  echo "FAIL: drift did not report Service at DnsConfig (got paths: ${PATHS:-<none>}) (go-to-k/cdkd#8610)" >&2
  echo "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    OK: drift reports Service at DnsConfig (exit 1)"

# --- Phase 3b: a redeploy keeps the mark; --revert refuses it ---------
echo "==> Phase 3b: redeploy CDKD_TEST_UPDATE=true; the mark persists and drift still reports it"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ "$(state_json | jq -c '.resources.Service.unsettledProperties // []')" != '["DnsConfig"]' ]; then
  echo "FAIL: the redeploy cleared the DnsConfig mark while AWS still holds MULTIVALUE (go-to-k/cdkd#8610)" >&2
  exit 1
fi
run_drift 1 "phase 3b drift after the redeploy" >/dev/null

echo "==> Phase 3c: cdkd drift --revert --yes refuses DnsConfig and keeps the mark"
REVERT_OUT="$(run_drift 2 "phase 3c drift --revert" --revert --yes)"
if ! grep -qF "refused to revert DnsConfig" <<<"${REVERT_OUT}"; then
  echo "FAIL: --revert did not name its refusal of DnsConfig (go-to-k/cdkd#8610)" >&2
  echo "${REVERT_OUT}" >&2
  exit 1
fi
if [ "$(state_json | jq -c '.resources.Service.unsettledProperties // []')" != '["DnsConfig"]' ]; then
  echo "FAIL: --revert cleared the DnsConfig mark (go-to-k/cdkd#8610)" >&2
  exit 1
fi
if [ "$(live_policy)" != "MULTIVALUE" ]; then
  echo "FAIL: --revert changed RoutingPolicy to '$(live_policy)'" >&2
  exit 1
fi
echo "    OK: the redeploy kept the mark; --revert refused DnsConfig (exit 2) and kept it"

# --- Phase 4: --accept settles it -------------------------------------
echo "==> Phase 4: cdkd drift --accept --yes, then a clean drift"
run_drift 0 "phase 4 drift --accept" --accept --yes >/dev/null
STATE="$(state_json)"
if [ "$(jq -c '.resources.Service.unsettledProperties // []' <<<"${STATE}")" != "[]" ]; then
  echo "FAIL: --accept left DnsConfig unsettled (go-to-k/cdkd#8610)" >&2
  exit 1
fi
run_drift 0 "phase 4 drift after --accept" >/dev/null
echo "    OK: --accept cleared the mark; drift is clean"

# --- Phase 5: destroy -------------------------------------------------
echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "the Cloud Map service ${SERVICE_ID} survived destroy" \
  aws servicediscovery get-service --id "${SERVICE_ID}" --region "${REGION}"
assert_gone "the Cloud Map namespace ${NAMESPACE_ID} survived destroy" \
  aws servicediscovery get-namespace --id "${NAMESPACE_ID}" --region "${REGION}"
assert_gone "the VPC ${VPC_ID} survived destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "the state file survived destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroy left nothing behind"

trap - EXIT INT TERM
echo "==> PASS: drift-unapplied-update"
