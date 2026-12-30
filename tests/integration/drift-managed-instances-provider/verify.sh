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
. ../revert-identity.sh

STACK="CdkdDriftManagedInstancesProviderExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
unset CDKD_TEST_UPDATE
DRIFT_LOG=""
CLUSTER=""
PROVIDER=""
LOGICAL_ID=""
WORK=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}"
  if [ -n "${WORK:-}" ]; then
    rm -f "${WORK}/ids-before" "${WORK}/ids-after" "${WORK}/update.json"
    rmdir "${WORK}" 2>/dev/null
  fi
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # The records go only with the resources: a failed destroy leaves them for the next one.
    if node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
    fi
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

provider_config() { # usage: provider_config -> the live managedInstancesProvider as JSON
  local out
  if ! out="$(aws ecs describe-capacity-providers --cluster "${CLUSTER}" --region "${REGION}" \
    --query "capacityProviders[?name=='${PROVIDER}'] | [0].managedInstancesProvider" --output json)"; then
    echo "FAIL: describe-capacity-providers ${PROVIDER} failed" >&2
    exit 1
  fi
  if [ -z "${out}" ] || [ "${out}" = "null" ]; then
    echo "FAIL: capacity provider ${PROVIDER} is not in cluster ${CLUSTER}" >&2
    exit 1
  fi
  printf '%s' "${out}"
}
expect_live() { # usage: expect_live <label> <want vCpu max> <want propagateTags>
  # UpdateCapacityProvider is asynchronous: wait for the expected value and a finished update.
  local config got status deadline=$((SECONDS + 120))
  while :; do
    config="$(provider_config)" || exit 1
    got="$(jq -r '"\(.instanceLaunchTemplate.instanceRequirements.vCpuCount.max) \(.propagateTags // "absent")"' <<<"${config}")"
    if ! status="$(aws ecs describe-capacity-providers --cluster "${CLUSTER}" --region "${REGION}" \
      --query "capacityProviders[?name=='${PROVIDER}'] | [0].updateStatus" --output text)"; then
      echo "FAIL: describe-capacity-providers ${PROVIDER} failed" >&2
      exit 1
    fi
    case "${status}" in *IN_PROGRESS) ;; *) [ "${got}" = "$2 $3" ] && break ;; esac
    if [ "${SECONDS}" -ge "${deadline}" ]; then
      echo "FAIL: $1: want vCpu max and propagateTags [$2 $3], got [${got}] (update status ${status})" >&2
      exit 1
    fi
    sleep 3
  done
  echo "    ok: $1 vCpu max and propagateTags [${got}]"
}
expect_recorded() { # usage: expect_recorded <label> <want recorded PropagateTags>
  local state got
  if ! state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"; then
    echo "FAIL: could not read ${STATE_KEY}" >&2
    exit 1
  fi
  got="$(jq -r --arg id "${LOGICAL_ID}" '.resources[$id].observedProperties.ManagedInstancesProvider
    | if type != "object" then "MISSING" else (.PropagateTags // "absent") end' <<<"${state}")"
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1 recorded PropagateTags: want $2, got ${got}" >&2
    exit 1
  fi
  echo "    ok: $1 recorded PropagateTags ${got}"
}
update_outside() { # usage: update_outside <jq filter over the update input>
  local config
  config="$(provider_config)" || exit 1
  # capacityOptionType cannot be changed, so an update does not take it.
  jq '{infrastructureRoleArn, instanceLaunchTemplate} | del(.instanceLaunchTemplate.capacityOptionType)' \
    <<<"${config}" | jq "$1" >"${WORK}/update.json"
  aws ecs update-capacity-provider --name "${PROVIDER}" --cluster "${CLUSTER}" --region "${REGION}" \
    --managed-instances-provider "file://${WORK}/update.json" >/dev/null
}
expect_report() { # usage: expect_report <label> <names|omits> <needle>
  local found=omits
  if grep -q "$3" "${DRIFT_LOG}"; then found=names; fi
  if [ "${found}" != "$2" ]; then
    echo "FAIL: $1: the drift report ${found} $3, want it ${2}" >&2
    exit 1
  fi
}
run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  [ -n "${DRIFT_LOG}" ] || DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
CLUSTER="$(jq -r '.outputs.ClusterName // empty' <<<"${STATE_JSON}")"
PROVIDER="$(jq -r '.outputs.ProviderName // empty' <<<"${STATE_JSON}")"
LOGICAL_ID="$(jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::ECS::CapacityProvider") | .key' <<<"${STATE_JSON}")"
if [ -z "${CLUSTER}" ] || [ -z "${PROVIDER}" ] || [ -z "${LOGICAL_ID}" ]; then
  echo "FAIL: no ClusterName or ProviderName output, or no capacity provider in state" >&2
  exit 1
fi
# The premise: a provider that was never updated reads back without the member.
expect_live "Phase 1" 2 absent
expect_recorded "Phase 1" absent
run_drift
expect_drift_rc 0 "Phase 1"

echo "==> Phase 2: the first update is made outside cdkd, and AWS fills in PropagateTags"
WORK="$(mktemp -d)"
update_outside '.instanceLaunchTemplate.instanceRequirements.vCpuCount.max = 4'
expect_live "Phase 2 (out-of-band)" 4 NONE
run_drift
expect_drift_rc 1 "Phase 2"
expect_report "Phase 2" names VCpuCount
expect_report "Phase 2" omits PropagateTags
revert_identity_snapshot "${WORK}/ids-before" "${STACK}" "${LOGICAL_ID}" || exit 1
run_drift --revert -y
revert_identity_verify "${WORK}/ids-before" "${WORK}/ids-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 2 (--revert)"
expect_live "Phase 2 (after --revert)" 2 NONE
run_drift
expect_drift_rc 0 "Phase 2 (after --revert)"

echo "==> Phase 3: another PropagateTags value set outside cdkd is still drift"
update_outside '.propagateTags = "CAPACITY_PROVIDER"'
expect_live "Phase 3 (out-of-band)" 2 CAPACITY_PROVIDER
run_drift
expect_drift_rc 1 "Phase 3"
expect_report "Phase 3" names PropagateTags
revert_identity_snapshot "${WORK}/ids-before" "${STACK}" "${LOGICAL_ID}" || exit 1
run_drift --revert -y
revert_identity_verify "${WORK}/ids-before" "${WORK}/ids-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 3 (--revert)"
expect_live "Phase 3 (after --revert)" 2 NONE
run_drift
expect_drift_rc 0 "Phase 3 (after --revert)"

echo "==> Phase 4: a deploy that updates the provider records the filled-in value"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_live "Phase 4" 3 NONE
expect_recorded "Phase 4" NONE
run_drift
expect_drift_rc 0 "Phase 4"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
# A deleted ECS cluster stays listed as INACTIVE for a while.
STATUS="$(aws ecs describe-clusters --clusters "${CLUSTER}" --region "${REGION}" --query 'clusters[0].status' --output text)"
case "${STATUS}" in
  INACTIVE | None) echo "    ok: cluster ${CLUSTER} is ${STATUS}" ;;
  *) echo "FAIL: cluster ${CLUSTER} leaked (status ${STATUS})" >&2; exit 1 ;;
esac
VPC_ID="$(jq -r '.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId' <<<"${STATE_JSON}")"
assert_gone "VPC ${VPC_ID} leaked" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
cd "${WORK}" && rm -f ids-before ids-after update.json && cd / && rmdir "${WORK}"
echo "[verify] PASS — drift-managed-instances-provider"
