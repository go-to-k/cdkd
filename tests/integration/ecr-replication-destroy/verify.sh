#!/usr/bin/env bash
# go-to-k/cdkd#8546: destroying an ECR registry replication configuration names
# the destination repository replication created, cautiously and with no --force.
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
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
BASE="CdkdEcrReplicationDestroyExample"
REGION="${AWS_REGION:-us-east-1}"
if [ "${REGION}" = "us-west-2" ]; then DEST_REGION="us-east-2"; else DEST_REGION="us-west-2"; fi
export CDKD_TEST_ECR_DEST="${DEST_REGION}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET to the integration state bucket}"
RUN="$(node -p "require('node:crypto').randomBytes(6).toString('hex')")"
export CDKD_INTEG_RUN_ID="${RUN}"
STACK="${BASE}-${RUN}"
REPO="cdkd-integ-${RUN}/app"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"
test -f "${LOCAL_DIST}"
echo "==> Testing ${STACK} (${REGION} -> ${DEST_REGION}), state prefix ${STATE_PREFIX}"

# The registry replication configuration of a region, compact JSON.
registry_rules() {
  aws ecr describe-registry --region "${REGION}" --output json | jq -c '.replicationConfiguration.rules // []'
}

# A replication configuration is registry-wide: deploying over a non-empty one
# would replace another workload's replication. Refuse, never overwrite.
PRE_RULES="$(registry_rules)"
if [ "${PRE_RULES}" != "[]" ]; then
  echo "FAIL: teardown sweep refused before deploy: the ${REGION} registry already has a replication configuration (${PRE_RULES}); this fixture replaces it, so it runs only on an empty one" >&2
  exit 1
fi

STACK_PHASE=before
DESTROY_LOG=""
DESTROY_RC=1
cleanup() {
  local rc=0 destroy_rc=0
  trap - EXIT INT TERM
  [ -z "${DESTROY_LOG}" ] || rm -f "${DESTROY_LOG}"
  if [ "${STACK_PHASE}" = active ]; then
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
      echo "WARN: lock present or unreadable, preserving ${STATE_PREFIX}" >&2
      return 1
    fi
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
      set +e
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes
      destroy_rc=$?
      set -e
      [ "${destroy_rc}" -eq 0 ] || rc=1
    fi
  fi
  # This run's repositories only, by exact name (the run id is in the name).
  case "${REPO}" in
    cdkd-integ-?*/app)
      for r in "${REGION}" "${DEST_REGION}"; do
        aws ecr delete-repository --region "${r}" --repository-name "${REPO}" --force >/dev/null 2>&1 || true
      done
      ;;
    *) echo "WARN: teardown sweep refused: '${REPO}' is not this fixture's repository name" >&2; return 1 ;;
  esac
  # The configuration this run put must be gone, the registry as found.
  if [ "$(registry_rules)" != "[]" ]; then
    echo "FAIL: the ${REGION} registry replication configuration is not empty after cleanup: $(registry_rules)" >&2
    rc=1
  fi
  # Every version goes only once a destroy finished cleanly; otherwise keep
  # the current state.json a later `cdkd state destroy` needs.
  if [ "${rc}" -eq 0 ] && [ "${destroy_rc}" -eq 0 ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
  else
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent || true
  fi
  return "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Phase 1: deploy the repository and the replication rule"
STACK_PHASE=active
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
test "$(registry_rules | jq -r --arg d "${DEST_REGION}" '.[0].destinations[0].region')" = "${DEST_REGION}" ||
  { echo "FAIL: the replication rule did not reach the ${REGION} registry: $(registry_rules)" >&2; exit 1; }

echo "==> Phase 2: push one tiny image without docker"
WORK="$(mktemp -d)"
printf 'cdkd-8546' > "${WORK}/layer.txt"
tar -C "${WORK}" -czf "${WORK}/layer.tgz" layer.txt
LAYER_DIGEST="sha256:$(shasum -a 256 "${WORK}/layer.tgz" | cut -d' ' -f1)"
LAYER_SIZE="$(wc -c < "${WORK}/layer.tgz" | tr -d ' ')"
DIFF_ID="sha256:$(gzip -dc "${WORK}/layer.tgz" | shasum -a 256 | cut -d' ' -f1)"
jq -cn --arg d "${DIFF_ID}" '{architecture:"amd64",os:"linux",config:{},rootfs:{type:"layers",diff_ids:[$d]}}' | tr -d '\n' > "${WORK}/config.json"
CONFIG_DIGEST="sha256:$(shasum -a 256 "${WORK}/config.json" | cut -d' ' -f1)"
CONFIG_SIZE="$(wc -c < "${WORK}/config.json" | tr -d ' ')"
upload_blob() { # file digest
  local id size
  size="$(wc -c < "$1" | tr -d ' ')"
  id="$(aws ecr initiate-layer-upload --region "${REGION}" --repository-name "${REPO}" --query uploadId --output text)"
  aws ecr upload-layer-part --region "${REGION}" --repository-name "${REPO}" --upload-id "${id}" \
    --part-first-byte 0 --part-last-byte "$(( size - 1 ))" --layer-part-blob "fileb://$1" >/dev/null
  aws ecr complete-layer-upload --region "${REGION}" --repository-name "${REPO}" --upload-id "${id}" --layer-digests "$2" >/dev/null
}
upload_blob "${WORK}/layer.tgz" "${LAYER_DIGEST}"
upload_blob "${WORK}/config.json" "${CONFIG_DIGEST}"
jq -cn --arg c "${CONFIG_DIGEST}" --argjson cs "${CONFIG_SIZE}" --arg l "${LAYER_DIGEST}" --argjson ls "${LAYER_SIZE}" \
  '{schemaVersion:2,mediaType:"application/vnd.docker.distribution.manifest.v2+json",config:{mediaType:"application/vnd.docker.container.image.v1+json",size:$cs,digest:$c},layers:[{mediaType:"application/vnd.docker.image.rootfs.diff.tar.gzip",size:$ls,digest:$l}]}' > "${WORK}/manifest.json"
aws ecr put-image --region "${REGION}" --repository-name "${REPO}" --image-tag v1 --image-manifest "file://${WORK}/manifest.json" >/dev/null
rm -rf "${WORK}"

echo "==> Phase 3: wait for the replicated copy in ${DEST_REGION}"
STATUS=""
for _ in $(seq 1 60); do
  if ! STATUS="$(aws ecr describe-image-replication-status --region "${REGION}" --repository-name "${REPO}" \
      --image-id imageTag=v1 --query 'replicationStatuses[0].status' --output text 2>&1)"; then
    # Only the image not yet visible is a wait; any other failure stops the run.
    grep -q 'ImageNotFoundException' <<<"${STATUS}" || { echo "FAIL: replication status undetermined: ${STATUS}" >&2; exit 1; }
    STATUS="pending"
  fi
  [ "${STATUS}" = COMPLETE ] && break
  [ "${STATUS}" = FAILED ] && break
  sleep 10
done
[ "${STATUS}" = COMPLETE ] || { echo "FAIL: #8546 premise: the image never replicated to ${DEST_REGION} (status '${STATUS}')" >&2; exit 1; }
aws ecr describe-images --region "${DEST_REGION}" --repository-name "${REPO}" --image-ids imageTag=v1 >/dev/null ||
  { echo "FAIL: #8546 premise: ${REPO} holds no replicated image in ${DEST_REGION}" >&2; exit 1; }

echo "==> Phase 4: destroy"
DESTROY_LOG="$(mktemp)"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${DESTROY_LOG}"
DESTROY_RC=${PIPESTATUS[0]}
set -e
[ "${DESTROY_RC}" -eq 0 ] || { echo "FAIL: cdkd destroy exited ${DESTROY_RC}" >&2; exit 1; }
STACK_PHASE=destroyed
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "source repository ${REPO} still exists after destroy" aws ecr describe-repositories --region "${REGION}" --repository-names "${REPO}"
test "$(registry_rules)" = "[]" || { echo "FAIL: the destroy left the replication configuration: $(registry_rules)" >&2; exit 1; }
# The copy outlives the destroy (cleanup removes it).
aws ecr describe-repositories --region "${DEST_REGION}" --repository-names "${REPO}" >/dev/null ||
  { echo "FAIL: #8546 premise: the destroy removed the replicated repository ${REPO} in ${DEST_REGION}" >&2; exit 1; }

# --- #8546: the destroy names the replicated repository it leaves ---------
grep -Fq "ECR repository ${REPO} in ${DEST_REGION}, which may have been created by replication" "${DESTROY_LOG}" &&
  grep -Eq "aws( --profile [^ ]+)? ecr describe-images --repository-name ${REPO} --region ${DEST_REGION}" "${DESTROY_LOG}" &&
  grep -Eq "aws( --profile [^ ]+)? ecr delete-repository --repository-name ${REPO} --region ${DEST_REGION}" "${DESTROY_LOG}" || {
  echo "FAIL [#8546]: the destroy did not name the replicated repository ${REPO} in ${DEST_REGION}" >&2
  exit 1
}
if grep -E "delete-repository" "${DESTROY_LOG}" | grep -Fq -- "--force"; then
  echo "FAIL [#8546]: the destroy printed a forced repository delete" >&2
  exit 1
fi
echo "    destroy named ${REPO} in ${DEST_REGION}, cautiously, with no forced delete"

cleanup
trap - EXIT INT TERM
assert_gone "replicated repository ${REPO} still exists after cleanup" aws ecr describe-repositories --region "${DEST_REGION}" --repository-names "${REPO}"
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
echo "[verify] PASS — ECR registry replication destroy names the replicated repository it leaves (#8546)"
