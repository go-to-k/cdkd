#!/usr/bin/env bash
# verify.sh — local-run-task multi-container integ test
#
# Fully local. Two busybox containers mount /shared and run in dependency
# order. A host volume without a source path gives each an anonymous volume.
#
#     bash tests/integration/local-run-task-multi-container/verify.sh

set -euo pipefail

cd "$(dirname "$0")"
. ../local-task-cleanup.sh

CDKD="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-amd64"
BUSYBOX_IMAGE="public.ecr.aws/docker/library/busybox:1.36"
RUN_DIR=""

remove_fixture_volumes() {
  local file volume
  for file in "${RUN_DIR}"/*.volume; do
    [[ -f "${file}" ]] || continue
    volume=$(cat "${file}") || return 1
    [[ "${volume}" =~ ^[0-9a-f]{64}$ ]] || return 1
    docker volume rm -f "${volume}" || return 1
  done
}

cleanup() {
  echo "==> Cleanup: stopping any leftover containers"
  cleanup_fixture_task
  if [[ -n "${RUN_DIR}" ]]; then
    remove_fixture_volumes || true
    rm -rf "${RUN_DIR}"
  fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${BUSYBOX_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

# Capture the run output so we can assert on the `[app]`-prefixed line.
RUN_DIR=$(mktemp -d -t cdkd-multi-task-XXXXXX)
OUT_FILE="${RUN_DIR}/task.log"
# The synchronous run removes its containers before returning. Record the
# anonymous volumes while each /shared mount can still be inspected so we
# can clean up only this fixture's volumes, even on a failed assertion.
cat > "${RUN_DIR}/docker-shim" <<'SHIM'
#!/usr/bin/env bash
set -eu
if [[ "${1:-}" == run && " $* " == *" -v /shared "* ]]; then
  id=$(docker "$@")
  docker inspect --format '{{range .Mounts}}{{if eq .Destination "/shared"}}{{.Name}}{{end}}{{end}}' \
    "${id}" > "${CDKD_VERIFY_VOLUMES}/${id}.volume"
  echo "${id}"
  exit 0
fi
exec docker "$@"
SHIM
chmod +x "${RUN_DIR}/docker-shim"

echo "==> Running multi-container task"
# Run synchronously so `cdkd local run-task` waits for the essential
# container to exit; logs land on stdout with [container-name] prefix.
CDK_DOCKER="${RUN_DIR}/docker-shim" CDKD_VERIFY_VOLUMES="${RUN_DIR}" \
  ${CDKD} local run-task CdkdLocalRunTaskMultiFixture/AppTask --cluster "${TASK_CLUSTER}" --no-pull --container-host 127.0.0.1 \
  > "${OUT_FILE}" 2>&1

echo "==> Asserting [app] container logged 'hello from app'"
if ! grep -q '\[app\] hello from app' "${OUT_FILE}"; then
  echo "FAIL: expected '[app] hello from app' in run output"
  echo "----- run output -----"
  cat "${OUT_FILE}"
  echo "----------------------"
  exit 1
fi

echo ""

# This fixture runs synchronously, so CDKD tears the containers down itself --
# the assertion therefore checks cdkd's own teardown, not the script's. `-a` is
# load-bearing: these containers print and exit, so a running-only check passes
# while an orphan remains (the leak that survived every run of the sibling).
LEFTOVER_CONTAINERS=$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${LEFTOVER_CONTAINERS}" -ne 0 ]]; then
  echo "FAIL: ${LEFTOVER_CONTAINERS} container(s) still present after cleanup"
  docker ps -a --filter "name=cdkd-local-"
  exit 1
fi
echo "==> Teardown clean: 0 containers (incl. exited)"
VOLUME_FILES=("${RUN_DIR}"/*.volume)
[[ ${#VOLUME_FILES[@]} -eq 2 ]] || { echo "FAIL: expected two /shared mounts"; exit 1; }
remove_fixture_volumes
rm -f "${VOLUME_FILES[@]}"

echo "==> Verifying stop-task removes both anonymous volumes"
CDK_DOCKER="${RUN_DIR}/docker-shim" CDKD_VERIFY_VOLUMES="${RUN_DIR}" \
  ${CDKD} local run-task CdkdLocalRunTaskMultiFixture/AppTask --cluster "${TASK_CLUSTER}" \
  --detach --no-pull --container-host 127.0.0.1
VOLUME_FILES=("${RUN_DIR}"/*.volume)
[[ ${#VOLUME_FILES[@]} -eq 2 ]] || { echo "FAIL: expected two detached /shared mounts"; exit 1; }
for file in "${VOLUME_FILES[@]}"; do
  volume=$(cat "${file}")
  [[ "${volume}" =~ ^[0-9a-f]{64}$ ]] || { echo "FAIL: missing anonymous volume"; exit 1; }
  present=$(docker volume ls --filter "name=${volume}" --format '{{.Name}}')
  [[ "${present}" == "${volume}" ]] || { echo "FAIL: expected volume ${volume} before stop-task"; exit 1; }
done
FIXTURE_TASK_ID=$(fixture_task_id)
named=$(docker volume ls --filter "label=io.cdkd.task-id=${FIXTURE_TASK_ID}" --format '{{.Name}}')
[[ "${named}" =~ ^cdkd-local-scratch-[a-f0-9]{8}$ ]] || { echo "FAIL: missing labeled scratch volume"; exit 1; }
stop_fixture_task
remaining=$(docker volume ls --filter "name=^${named}$" --format '{{.Name}}')
[[ -z "${remaining}" ]] || { echo "FAIL: stop-task left scratch volume"; exit 1; }
for file in "${VOLUME_FILES[@]}"; do
  volume=$(cat "${file}")
  remaining=$(docker volume ls --filter "name=${volume}" --format '{{.Name}}')
  [[ -z "${remaining}" ]] || { echo "FAIL: stop-task left volume ${volume}"; exit 1; }
done
rm -f "${VOLUME_FILES[@]}"

echo "==> Multi-container local-run-task test passed"
