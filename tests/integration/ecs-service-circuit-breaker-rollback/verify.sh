#!/usr/bin/env bash
# verify.sh — cdkd ECS Service rollback over an added deployment circuit
# breaker (issue #7278).
#
# A deploy that ADDS `circuitBreaker` to a service whose previous template
# declared none, and then fails, used to leave the breaker enabled after the
# rollback: UpdateService keeps a breaker it is not sent, and the restored
# template omits it. CloudFormation's rollback of the same templates turns it
# back off (measured, us-east-1). The fix sends the breaker AWS reported for
# the restored record.
#
# Phases:
#   1. Deploy the service without a breaker. Assert the breaker is off.
#   2. Deploy the update (breaker on, 50/150) with a failing queue ordered
#      after the service. Assert the deploy fails after updating the service,
#      and the automatic rollback put back 100/200 AND turned the breaker off.
#   3. The same deploy under --no-rollback, then `cdkd rollback`. Assert the
#      breaker was on before the rollback command and off after it.
#   4. Deploy the update without the failing queue. Assert the breaker is on
#      (the forward path still applies it).
#   4b. Deploy the base template again. Assert the breaker stays on (a forward
#      removal keeps it, as CloudFormation does) and 100/200 is applied.
#   5. Destroy + assert the service, the cluster and the cdkd state are gone.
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

STACK="CdkdEcsCircuitBreakerRollbackExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLUSTER="cdkd-ecs-cb-rollback-test"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    fi
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  [ -n "${P2_LOG:-}" ] && rm -f "${P2_LOG}"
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

service_arn() {
  aws ecs list-services --cluster "${CLUSTER}" --region "${REGION}" \
    --query 'serviceArns[0]' --output text
}
# "<enable>|<rollback>|<minimumHealthyPercent>|<maximumPercent>"
deployment_config() {
  aws ecs describe-services --cluster "${CLUSTER}" --services "$1" --region "${REGION}" \
    --query 'services[0].deploymentConfiguration.[deploymentCircuitBreaker.enable, deploymentCircuitBreaker.rollback, minimumHealthyPercent, maximumPercent]' \
    --output text | tr '\t' '|'
}
deploy_failing() { # usage: deploy_failing <log> [extra deploy flags...]
  local log="$1"
  shift
  set +e
  CDKD_TEST_UPDATE=true CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@" >"${log}" 2>&1
  local rc=$?
  set -e
  cat "${log}"
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: the failing deploy succeeded, but the failing queue should have failed it" >&2
    exit 1
  fi
  # Sentinel: the run must have updated the service before the queue failed,
  # or the rollback arm is not exercised.
  if ! grep -qE 'Svc[0-9A-Za-z]* \(AWS::ECS::Service\).*updated' <<<"$(sed 's/\x1b\[[0-9;]*m//g' "${log}")"; then
    echo "FAIL: the failing deploy never updated the service; the rollback arm was not exercised" >&2
    exit 1
  fi
}

# --- Phase 1: base ------------------------------------------------------
echo "==> Phase 1: deploy the service without a circuit breaker"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

SVC="$(service_arn)"
if [ -z "${SVC}" ] || [ "${SVC}" = "None" ]; then
  echo "FAIL: no service in cluster ${CLUSTER} after Phase 1" >&2
  exit 1
fi
CFG_P1="$(deployment_config "${SVC}")"
echo "    breaker enable|rollback|min|max (Phase 1): ${CFG_P1}"
if [ "${CFG_P1}" != "False|False|100|200" ]; then
  echo "FAIL: Phase 1 baseline not in place, got '${CFG_P1}'" >&2
  exit 1
fi

# --- Phase 2: update + failure -> automatic rollback ---------------------
echo "==> Phase 2: deploy the update with a failing queue (automatic rollback)"
P2_LOG="$(mktemp -t cdkd-ecs-cb-rollback-p2.XXXXXX)"
deploy_failing "${P2_LOG}"
CFG_P2="$(deployment_config "${SVC}")"
echo "    breaker enable|rollback|min|max (Phase 2): ${CFG_P2}"
if [ "${CFG_P2}" != "False|False|100|200" ]; then
  echo "FAIL: the automatic rollback did not restore the pre-deploy configuration (issue #7278: the breaker stays on), got '${CFG_P2}'" >&2
  exit 1
fi
if grep -qF "the circuit breaker the failed deploy applied stays" <<<"$(sed 's/\x1b\[[0-9;]*m//g' "${P2_LOG}")"; then
  echo "FAIL: the rollback warned that it had no pre-deploy reading of the breaker" >&2
  exit 1
fi

# --- Phase 3: --no-rollback, then cdkd rollback --------------------------
echo "==> Phase 3: the same deploy under --no-rollback, then cdkd rollback"
deploy_failing "${P2_LOG}" --no-rollback
CFG_P3A="$(deployment_config "${SVC}")"
echo "    breaker enable|rollback|min|max (after --no-rollback): ${CFG_P3A}"
if [ "${CFG_P3A}" != "True|True|50|150" ]; then
  echo "FAIL: --no-rollback did not leave the update applied, got '${CFG_P3A}'" >&2
  exit 1
fi
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
CFG_P3B="$(deployment_config "${SVC}")"
echo "    breaker enable|rollback|min|max (after cdkd rollback): ${CFG_P3B}"
if [ "${CFG_P3B}" != "False|False|100|200" ]; then
  echo "FAIL: cdkd rollback did not restore the pre-deploy configuration (issue #7278), got '${CFG_P3B}'" >&2
  exit 1
fi
rm -f "${P2_LOG}"

# --- Phase 4: the update without the failure ----------------------------
echo "==> Phase 4: deploy the update (must reach AWS)"
env -u CDKD_TEST_FAIL CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
CFG_P4="$(deployment_config "${SVC}")"
echo "    breaker enable|rollback|min|max (Phase 4): ${CFG_P4}"
if [ "${CFG_P4}" != "True|True|50|150" ]; then
  echo "FAIL: the update did not reach AWS, got '${CFG_P4}'" >&2
  exit 1
fi

# --- Phase 4b: a forward deploy that drops the breaker keeps it ---------
# CloudFormation parity (measured): a forward update omitting the breaker
# leaves it enabled; only a rollback turns it off.
echo "==> Phase 4b: deploy the base template again (forward removal keeps the breaker)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
CFG_P4B="$(deployment_config "${SVC}")"
echo "    breaker enable|rollback|min|max (Phase 4b): ${CFG_P4B}"
if [ "${CFG_P4B}" != "True|True|100|200" ]; then
  echo "FAIL: a forward deploy dropping the breaker must keep it (CloudFormation parity) and apply 100/200, got '${CFG_P4B}'" >&2
  exit 1
fi

# --- Phase 5: destroy ----------------------------------------------------
echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

STATUS="$(aws ecs describe-clusters --clusters "${CLUSTER}" --region "${REGION}" --query 'clusters[0].status' --output text)"
if [ "${STATUS}" != "INACTIVE" ] && [ "${STATUS}" != "None" ]; then
  echo "FAIL: cluster ${CLUSTER} is still '${STATUS}' after destroy" >&2
  exit 1
fi
echo "    cluster ${CLUSTER} deleted (${STATUS})"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — both rollback paths turn off a circuit breaker the failed deploy added, and the forward deploy still applies it"
