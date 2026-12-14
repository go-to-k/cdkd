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

cleanup() {
  echo "==> Cleanup: stopping any leftover containers"
  cleanup_fixture_task
  if [[ -n "${RUN_DIR}" ]]; then
    # Failed publication can leave exited containers off the task network.
    # Remove only the IDs and volumes the shim captured for this invocation.
    for file in "${RUN_DIR}"/*.volume; do
      [[ -f "${file}" ]] || continue
      id=${file##*/}
      id=${id%.volume}
      if [[ "${id}" =~ ^[0-9a-f]{64}$ ]]; then
        docker rm -fv "${id}" >/dev/null 2>&1 || true
      fi
    done
    for file in "${RUN_DIR}"/*.volume "${RUN_DIR}"/*.scratch; do
      [[ -s "${file}" ]] || continue
      volume=$(cat "${file}") || continue
      if [[ "${volume}" =~ ^[0-9a-f]{64}$ || "${volume}" =~ ^cdkd-local-scratch-[a-f0-9]{8}$ ]]; then
        docker volume rm -f "${volume}" || true
      fi
    done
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
  if [[ " $* " == *":/scratch "* ]]; then
    docker inspect --format '{{range .Mounts}}{{if eq .Destination "/scratch"}}{{.Name}}{{end}}{{end}}' \
      "${id}" > "${CDKD_VERIFY_VOLUMES}/app.scratch"
  fi
  if [[ -n "${CDKD_VERIFY_PROFILE:-}" ]]; then
    task_id=$(docker inspect --format '{{index .Config.Labels "io.cdkd.task-id"}}' "${id}")
    files=("${CDKD_VERIFY_PROFILE}"/cdkd-profile-creds-"${task_id}"-*/credentials)
    [[ ${#files[@]} -eq 1 && -s "${files[0]}" ]]
    echo "${task_id}" > "${CDKD_VERIFY_VOLUMES}/${id}.task"
  fi
  echo "${id}"
  exit 0
fi
exec docker "$@"
SHIM
chmod +x "${RUN_DIR}/docker-shim"

assert_mounts_removed() {
  local file volume remaining
  local files=("${RUN_DIR}"/*.volume)
  [[ ${#files[@]} -eq 2 ]] || { echo "FAIL: expected two /shared mounts"; exit 1; }
  for file in "${files[@]}" "${RUN_DIR}/app.scratch"; do
    volume=$(cat "${file}")
    [[ "${volume}" =~ ^[0-9a-f]{64}$ || "${volume}" =~ ^cdkd-local-scratch-[a-f0-9]{8}$ ]] || {
      echo "FAIL: missing volume ID for ${file}"
      exit 1
    }
    remaining=$(docker volume ls --filter "name=${volume}" --format '{{.Name}}')
    [[ -z "${remaining}" ]] || { echo "FAIL: teardown left volume ${volume}"; exit 1; }
  done
  rm -f "${files[@]}" "${RUN_DIR}/app.scratch"
}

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
assert_mounts_removed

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
assert_mounts_removed

# Fail creation of the task registry only after both containers started.
# Keep Docker's original configuration and inherited context, and run the
# existing assembly with synthetic credentials in a private home.
verify_failed_handoff() {
  local mode="$1" home="${RUN_DIR}/$1" docker_config="${DOCKER_CONFIG:-${HOME}/.docker}"
  local task_id other containers networks volumes credentials
  echo "==> Verifying failed --${mode} publication tears down the task"
  mkdir -p "${home}/.cdkd/local" "${home}/tmp"
  : > "${home}/.cdkd/local/tasks"
  cat > "${home}/profile" <<'PROFILE'
[fixture]
aws_access_key_id = fixture
aws_secret_access_key = fixture
aws_session_token = fixture
PROFILE
  if HOME="${home}" TMPDIR="${home}/tmp" DOCKER_CONFIG="${docker_config}" \
    AWS_SHARED_CREDENTIALS_FILE="${home}/profile" AWS_CONFIG_FILE=/dev/null \
    CDK_DOCKER="${RUN_DIR}/docker-shim" CDKD_VERIFY_VOLUMES="${RUN_DIR}" CDKD_VERIFY_PROFILE="${home}/tmp" \
    ${CDKD} local run-task CdkdLocalRunTaskMultiFixture/AppTask --cluster "${TASK_CLUSTER}" \
    --app cdk.out --profile fixture "--${mode}" --no-pull --container-host 127.0.0.1 \
    > "${home}/task.log" 2>&1; then
    echo "FAIL: --${mode} succeeded despite an inaccessible task registry"
    exit 1
  fi
  if ! grep -Eq 'EEXIST|ENOTDIR' "${home}/task.log" || ! grep -Fq '.cdkd/local/tasks' "${home}/task.log"; then
    echo "FAIL: --${mode} failed for a reason other than writing its task record"
    cat "${home}/task.log"
    exit 1
  fi
  local tasks=("${RUN_DIR}"/*.task)
  [[ ${#tasks[@]} -eq 2 ]] || { echo "FAIL: expected two containers with mounted credentials"; exit 1; }
  task_id=$(cat "${tasks[0]}")
  other=$(cat "${tasks[1]}")
  [[ "${task_id}" =~ ^[0-9a-f]{32}$ && "${task_id}" == "${other}" ]] || {
    echo "FAIL: containers lack a shared task ID"
    exit 1
  }
  containers=$(docker ps -a --filter "label=io.cdkd.task-id=${task_id}" --format '{{.ID}}')
  networks=$(docker network ls --filter "label=io.cdkd.task-id=${task_id}" --format '{{.Name}}')
  volumes=$(docker volume ls --filter "label=io.cdkd.task-id=${task_id}" --format '{{.Name}}')
  credentials=$(find "${home}/tmp" -name 'cdkd-profile-creds-*' -print)
  [[ -z "${containers}${networks}${volumes}${credentials}" ]] || {
    echo "FAIL: failed --${mode} handoff leaked Docker resources or profile credentials"
    exit 1
  }
  assert_mounts_removed
  rm -f "${tasks[@]}"
}

verify_failed_handoff detach
verify_failed_handoff keep-running

echo "==> Multi-container local-run-task test passed"
