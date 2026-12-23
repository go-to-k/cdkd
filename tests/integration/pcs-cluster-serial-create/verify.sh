#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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

STACK="CdkdPcsClusterSerialCreateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# Unique per run, so the cleanup by name deletes only what this run created.
export CDKD_TEST_PREFIX="cdkd-integ-serial-$(od -An -N5 -tx1 /dev/urandom | tr -d ' \n')"
OTHER="${CDKD_TEST_PREFIX}-other"
LOG="$(mktemp -t pcs-serial.XXXXXX)"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install

list_clusters() { # usage: list_clusters <JMESPath over clusters[]>
  aws pcs list-clusters --region "${REGION}" --query "$1" --output text
}

# Before the trap: a cleanup must not destroy a stack or a cluster another run left.
assert_gone "state exists at ${STATE_KEY} before the run, check it first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
LEFT="$(list_clusters "clusters[?starts_with(name, 'cdkd-integ-serial-') || status=='CREATING'].name")"
[ -z "${LEFT}" ] || { echo "FAIL: clusters this run would collide with: ${LEFT}" >&2; exit 1; }

delete_cluster() { # usage: delete_cluster <name>. A cluster holds network interfaces in the stack's subnet.
  local name="$1"
  aws pcs delete-cluster --cluster-identifier "${name}" --region "${REGION}" >/dev/null 2>&1
  for _ in $(seq 1 60); do
    if gone_probe aws pcs get-cluster --cluster-identifier "${name}" --region "${REGION}"; then return 0; fi
    # A delete sent while the cluster is still creating is refused.
    aws pcs delete-cluster --cluster-identifier "${name}" --region "${REGION}" >/dev/null 2>&1
    sleep 20
  done
  return 1
}
cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  # By name: an interrupted create may be in no state file.
  for name in "${OTHER}" "${CDKD_TEST_PREFIX}-first" "${CDKD_TEST_PREFIX}-second"; do (delete_cluster "${name}"); done
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --region "${REGION}" --yes >/dev/null 2>&1
  rm -f "${LOG}"
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

fail_with_log() {
  echo "FAIL: $1" >&2
  grep -vF ' DEBUG' "${LOG}" | tail -60 >&2
  exit 1
}
run_deploy() { # usage: run_deploy <true|false: with the clusters>
  CDKD_TEST_CLUSTERS="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose > "${LOG}" 2>&1 \
    || fail_with_log "the deploy (clusters: $1) failed"
}

echo "==> Step 1: deploy the network"
run_deploy false
STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
SUBNET="$(jq -r '.outputs.SubnetId // ""' <<<"${STATE}")"
GROUP="$(jq -r '.outputs.SecurityGroupId // ""' <<<"${STATE}")"
[ -n "${SUBNET}" ] && [ -n "${GROUP}" ] || { echo "FAIL: no subnet or security group in the outputs" >&2; exit 1; }

echo "==> Step 2: another process starts creating a cluster"
aws pcs create-cluster --cluster-name "${OTHER}" --size SMALL --scheduler type=SLURM,version=25.05 \
  --networking "subnetIds=${SUBNET},securityGroupIds=${GROUP}" --region "${REGION}" >/dev/null

echo "==> Step 3 (#9005): two clusters are created while it is"
run_deploy true
grep -qE 'First: waiting for .*, which is still creating' "${LOG}" \
  || fail_with_log "First did not wait for ${OTHER}"
grep -qF 'Second: waiting for another AWS::PCS::Cluster to finish creating' "${LOG}" \
  || fail_with_log "Second did not wait for First"
for id in First Second; do
  SENT="$(grep -cF "Create request submitted for ${id}," "${LOG}" || true)"
  [ "${SENT}" = 1 ] || fail_with_log "the create of ${id} was sent ${SENT} times, expected 1"
done
ACTIVE="$(list_clusters "length(clusters[?starts_with(name, '${CDKD_TEST_PREFIX}-') && status=='ACTIVE'])")"
[ "${ACTIVE}" = 3 ] || fail_with_log "${ACTIVE} clusters are ACTIVE, expected 3"

echo "==> Step 4: destroy"
delete_cluster "${OTHER}" || { echo "FAIL: ${OTHER} was not deleted" >&2; exit 1; }
CDKD_TEST_CLUSTERS=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force > "${LOG}" 2>&1 \
  || fail_with_log "destroy failed"
LEFT="$(list_clusters "clusters[?starts_with(name, '${CDKD_TEST_PREFIX}-')].name")"
[ -z "${LEFT}" ] || { echo "FAIL: clusters left after destroy: ${LEFT}" >&2; exit 1; }
assert_gone "subnet ${SUBNET} still exists after destroy" aws ec2 describe-subnets --subnet-ids "${SUBNET}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS - AWS PCS clusters are created one at a time, also beside another process's (#9005)"
trap - EXIT INT TERM
rm -f "${LOG}"
