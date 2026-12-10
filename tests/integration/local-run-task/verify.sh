#!/usr/bin/env bash
# verify.sh — local-run-task integ test
#
# Fully local: no AWS resources are deployed. Exercises `cdkd local
# run-task` end-to-end against Docker + the AWS-published
# `amazon-ecs-local-container-endpoints` sidecar + a single nginx
# container exposing port 80 → 18080 on the host.
#
# Run via `/run-integ local-run-task` (recommended) or directly:
#
#     bash tests/integration/local-run-task/verify.sh
#
# Requires Docker. The script pulls the sidecar + nginx images up front
# so the run is self-sufficient.

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-amd64"
NGINX_IMAGE="public.ecr.aws/nginx/nginx:alpine"

SHIM_DIR=""
FILL_DIR=""
TASK_PID=""

cleanup() {
  echo "==> Cleanup: stopping any leftover containers"
  if [[ -n "${TASK_PID:-}" ]] && kill -0 "${TASK_PID}" 2>/dev/null; then
    kill -KILL "${TASK_PID}" 2>/dev/null || true
  fi
  docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls --filter "name=cdkd-local-task-" --format '{{.ID}}' | xargs -r docker network rm >/dev/null 2>&1 || true
  [[ -n "${SHIM_DIR:-}" ]] && rm -rf "${SHIM_DIR}" || true
  [[ -n "${FILL_DIR:-}" ]] && rm -rf "${FILL_DIR}" || true
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${NGINX_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

echo "==> [1/5] Starting task via --detach"
${CDKD} local run-task CdkdLocalRunTaskFixture/NginxTask --detach --no-pull --container-host 127.0.0.1

echo "==> [2/5] Curling http://127.0.0.1:18080/"
# Give nginx ~5s to listen.
sleep 5
HTTP_CODE=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/ || true)
echo "    HTTP code: ${HTTP_CODE}"
if [[ "${HTTP_CODE}" != "200" ]]; then
  echo "FAIL: expected 200, got ${HTTP_CODE}"
  exit 1
fi

echo ""

# Tear down explicitly so the assertion below has something to assert ABOUT --
# this fixture runs `--detach`, so without this the containers are still Up and
# only the EXIT trap would remove them (mirrors local-run-task-awsvpc).
cleanup

# Assert the teardown actually swept. `-a` is load-bearing: a print-and-exit
# task container is already `Exited` here, so a running-only check passes while
# the orphan remains — the leak that survived every run of the sibling fixture.
LEFTOVER_CONTAINERS=$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${LEFTOVER_CONTAINERS}" -ne 0 ]]; then
  echo "FAIL: ${LEFTOVER_CONTAINERS} container(s) still present after cleanup"
  docker ps -a --filter "name=cdkd-local-"
  exit 1
fi
echo "==> Teardown clean: 0 containers (incl. exited)"

# Test 3 — issue #4495: a ^C that lands while the task container's `docker run`
# is in flight must not leave the container that run starts. The container is
# recorded only once `docker run` returns, so cdkd's cleanup used to stop and
# remove what it knew, exit, and leave the in-flight run's container behind. A
# `CDK_DOCKER` shim holds the nginx container's `docker run` until the script
# releases it right after the ^C (capped at 60s), so the ^C lands inside it
# deterministically; only cdkd's node process is signalled, so the shim's run
# completes either way and the check reads what cdkd left.
echo "==> [3/5] ^C during the task container's docker run leaves no container"
SHIM_DIR=$(mktemp -d -t cdkd-docker-shim-XXXX)
TASK_LOG="${SHIM_DIR}/task.log"
cat > "${SHIM_DIR}/docker-shim" <<'SHIM'
#!/usr/bin/env bash
d="${CDKD_VERIFY_SHIM_DIR}"
if [[ "${1:-}" == "run" && "$*" == *nginx* && -f "${d}/armed" ]]; then
  rm -f "${d}/armed"
  touch "${d}/in-run"
  for _ in $(seq 1 120); do [[ -f "${d}/release" ]] && break; sleep 0.5; done
  rc=0
  docker "$@" > "${d}/run-id" 2>"${d}/run-err" || rc=$?
  cat "${d}/run-id"
  echo "${rc}" > "${d}/run-done"
  exit "${rc}"
fi
exec docker "$@"
SHIM
chmod +x "${SHIM_DIR}/docker-shim"
touch "${SHIM_DIR}/armed"

CDK_DOCKER="${SHIM_DIR}/docker-shim" CDKD_VERIFY_SHIM_DIR="${SHIM_DIR}" \
  ${CDKD} local run-task CdkdLocalRunTaskFixture/NginxTask --no-pull --container-host 127.0.0.1 \
  </dev/null >"${TASK_LOG}" 2>&1 &
TASK_PID=$!
for _ in $(seq 1 120); do
  [[ -f "${SHIM_DIR}/in-run" ]] && break
  kill -0 "${TASK_PID}" 2>/dev/null || break
  sleep 1
done
[[ -f "${SHIM_DIR}/in-run" ]] || {
  echo "FAIL: the task never reached its container's docker run. Log:"
  cat "${TASK_LOG}"
  exit 1
}

# Guards against vacuity: the run must still be in flight at the ^C.
[[ ! -f "${SHIM_DIR}/run-done" ]] || {
  echo "FAIL: the held docker run finished before the ^C. Log:"
  cat "${TASK_LOG}"
  exit 1
}
kill -INT "${TASK_PID}"
sleep 1
touch "${SHIM_DIR}/release"
# Bounded: a cleanup that never settles must fail here, not hang the run.
for _ in $(seq 1 60); do
  kill -0 "${TASK_PID}" 2>/dev/null || break
  sleep 1
done
kill -0 "${TASK_PID}" 2>/dev/null && {
  echo "FAIL: cdkd did not exit within 60s of the ^C. Log:"
  cat "${TASK_LOG}"
  exit 1
}
TASK_RC=0
wait "${TASK_PID}" || TASK_RC=$?
TASK_PID=""
for _ in $(seq 1 30); do
  [[ -f "${SHIM_DIR}/run-done" ]] && break
  sleep 1
done
[[ -f "${SHIM_DIR}/run-done" ]] || {
  echo "FAIL: the held docker run never finished. Log:"
  cat "${TASK_LOG}"
  exit 1
}
RUN_ID=$(cat "${SHIM_DIR}/run-id" 2>/dev/null || true)
LEFT=""
[[ -n "${RUN_ID}" ]] && LEFT=$(docker ps -a --filter "id=${RUN_ID}" --format ' {{.Names}}')
LEFT="${LEFT}$(docker ps -a --filter "name=cdkd-local-" --format ' {{.Names}} ({{.Status}})')"
LEFT="${LEFT}$(docker network ls --filter "name=cdkd-local-task-" --format ' {{.Name}}')"
[[ -z "${LEFT}" ]] || {
  echo "FAIL: ^C during the container's docker run left resources behind:${LEFT}. Log:"
  cat "${TASK_LOG}"
  exit 1
}
# Guards the check above against vacuity: the held run really started a
# container (on a network cdkd had not yet torn down), so the empty listing
# means cdkd removed it.
[[ "$(cat "${SHIM_DIR}/run-done")" == "0" && -n "${RUN_ID}" ]] || {
  echo "FAIL: the held docker run did not start a container (rc $(cat "${SHIM_DIR}/run-done"); stderr: $(cat "${SHIM_DIR}/run-err" 2>/dev/null)). Log:"
  cat "${TASK_LOG}"
  exit 1
}
[[ "${TASK_RC}" == "130" ]] || {
  echo "FAIL: expected cdkd to exit 130 on ^C, got ${TASK_RC}. Log:"
  cat "${TASK_LOG}"
  exit 1
}
echo "    [^C during docker run] OK (container removed, exit 130)"

# Test 4 — go-to-k/cdkd#6285: a SIGTERM (`kill`, `timeout`, an IDE stop, a CI
# cancellation) must tear down what a ^C does. With only a SIGINT handler armed,
# Node's default terminate skipped the teardown and left the task container, its
# sidecar and the per-task network behind; the network's subnet then refused the
# next run. Only cdkd's node process is signalled, by its exact PID.
echo "==> [4/5] SIGTERM during a running task leaves no container or network"
TERM_LOG="${SHIM_DIR}/term.log"
${CDKD} local run-task CdkdLocalRunTaskFixture/NginxTask --no-pull --container-host 127.0.0.1 \
  </dev/null >"${TERM_LOG}" 2>&1 &
TASK_PID=$!
HTTP_CODE=""
for _ in $(seq 1 60); do
  kill -0 "${TASK_PID}" 2>/dev/null || break
  HTTP_CODE=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/ || true)
  [[ "${HTTP_CODE}" == "200" ]] && break
  sleep 1
done
# Guards against vacuity: the task is up, with containers and a network to leak.
[[ "${HTTP_CODE}" == "200" ]] || {
  echo "FAIL: the task never served 200 before the SIGTERM (last: ${HTTP_CODE}). Log:"
  cat "${TERM_LOG}"
  exit 1
}
BEFORE_CONTAINERS=$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
BEFORE_NETWORKS=$(docker network ls --filter "name=cdkd-local-task-" --format '{{.ID}}' | wc -l | tr -d ' ')
[[ "${BEFORE_CONTAINERS}" -gt 0 && "${BEFORE_NETWORKS}" -gt 0 ]] || {
  echo "FAIL: expected task containers and a task network before the SIGTERM" \
    "(containers=${BEFORE_CONTAINERS}, networks=${BEFORE_NETWORKS})"
  exit 1
}
kill -TERM "${TASK_PID}"
for _ in $(seq 1 60); do
  kill -0 "${TASK_PID}" 2>/dev/null || break
  sleep 1
done
kill -0 "${TASK_PID}" 2>/dev/null && {
  echo "FAIL: cdkd did not exit within 60s of the SIGTERM. Log:"
  cat "${TERM_LOG}"
  exit 1
}
TASK_RC=0
wait "${TASK_PID}" || TASK_RC=$?
TASK_PID=""
LEFT="$(docker ps -a --filter "name=cdkd-local-" --format ' {{.Names}} ({{.Status}})')"
LEFT="${LEFT}$(docker network ls --filter "name=cdkd-local-task-" --format ' {{.Name}}')"
[[ -z "${LEFT}" ]] || {
  echo "FAIL: SIGTERM left resources behind:${LEFT}. Log:"
  cat "${TERM_LOG}"
  exit 1
}
grep -q 'Stopping task' "${TERM_LOG}" || {
  echo "FAIL: the SIGTERM did not run the teardown (no 'Stopping task' line). Log:"
  cat "${TERM_LOG}"
  exit 1
}
[[ "${TASK_RC}" == "143" ]] || {
  echo "FAIL: expected cdkd to exit 143 on SIGTERM, got ${TASK_RC}. Log:"
  cat "${TERM_LOG}"
  exit 1
}
echo "    [SIGTERM] OK (${BEFORE_CONTAINERS} container(s) and ${BEFORE_NETWORKS} network(s) removed, exit 143)"


# Test 5 — go-to-k/cdkd#7993: an `--env-vars` value `${NAME}` fills from cdkd's
# own environment reaches the container, and travels the way a secret does:
# a value-less `-e KEY` on the `docker run` argv, the value in the spawn env. A
# `CDK_DOCKER` shim records every argv; the assertion reads what was spawned.
echo "==> [5/5] --env-vars \${NAME} fills from the environment, off the docker run argv"
FILL_DIR=$(mktemp -d -t cdkd-env-vars-fill-XXXX)
ENV_FILE="${FILL_DIR}/env-vars.json"
ARGV_LOG="${FILL_DIR}/argv.log"
FILL_LOG="${FILL_DIR}/fill.log"
cat > "${ENV_FILE}" <<'JSON'
{ "Parameters": { "FILLED_7993": "${CDKD_INTEG_7993_SECRET}", "LITERAL_7993": "$${CDKD_INTEG_7993_SECRET}" } }
JSON
cat > "${FILL_DIR}/argv-shim" <<'SHIM'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${CDKD_VERIFY_ARGV_LOG}"
exec docker "$@"
SHIM
chmod +x "${FILL_DIR}/argv-shim"
SECRET_VALUE="integ-7993-$$-value"
CDK_DOCKER="${FILL_DIR}/argv-shim" CDKD_VERIFY_ARGV_LOG="${ARGV_LOG}" CDKD_INTEG_7993_SECRET="${SECRET_VALUE}" \
  ${CDKD} local run-task CdkdLocalRunTaskFixture/NginxTask --detach --no-pull --container-host 127.0.0.1 \
  --env-vars "${ENV_FILE}" </dev/null >"${FILL_LOG}" 2>&1 || {
  echo "FAIL: run-task with a \${NAME} --env-vars value failed. Log:"
  cat "${FILL_LOG}"
  exit 1
}
NGINX_ID=$(docker ps --filter "name=cdkd-local-" --filter "ancestor=${NGINX_IMAGE}" --format '{{.ID}}' | head -1 || true)
[[ -n "${NGINX_ID}" ]] || {
  echo "FAIL: no running nginx task container. Log:"
  cat "${FILL_LOG}"
  exit 1
}
IN_CONTAINER=$(docker exec "${NGINX_ID}" printenv FILLED_7993 2>&1 || true)
[[ "${IN_CONTAINER}" == "${SECRET_VALUE}" ]] || {
  echo "FAIL: FILLED_7993 inside the container is '${IN_CONTAINER}', expected the filled value"
  exit 1
}
LITERAL_IN=$(docker exec "${NGINX_ID}" printenv LITERAL_7993 2>&1 || true)
[[ "${LITERAL_IN}" == '${CDKD_INTEG_7993_SECRET}' ]] || {
  echo "FAIL: LITERAL_7993 inside the container is '${LITERAL_IN}', expected the literal \${CDKD_INTEG_7993_SECRET}"
  exit 1
}
# Guards against vacuity: the shim saw the nginx container's run, with the key.
grep -E '^run .*-e FILLED_7993( |$)' "${ARGV_LOG}" | grep -q nginx || {
  echo "FAIL: no nginx 'docker run' carrying a value-less '-e FILLED_7993' was recorded. Argv log:"
  cat "${ARGV_LOG}"
  exit 1
}
if grep -qF "${SECRET_VALUE}" "${ARGV_LOG}" "${FILL_LOG}"; then
  echo "FAIL: the filled value appeared on a docker argv or in cdkd's output"
  exit 1
fi
# Stop the detached task before the next run; the files stay for it.
docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | xargs -r docker rm -f >/dev/null 2>&1 || true
docker network ls --filter "name=cdkd-local-task-" --format '{{.ID}}' | xargs -r docker network rm >/dev/null 2>&1 || true

echo "    unset reference: refused before any container starts"
: > "${ARGV_LOG}"
if env -u CDKD_INTEG_7993_SECRET CDK_DOCKER="${FILL_DIR}/argv-shim" CDKD_VERIFY_ARGV_LOG="${ARGV_LOG}" \
  ${CDKD} local run-task CdkdLocalRunTaskFixture/NginxTask --detach --no-pull --container-host 127.0.0.1 \
  --env-vars "${ENV_FILE}" </dev/null >"${FILL_LOG}" 2>&1; then
  echo "FAIL: run-task succeeded although CDKD_INTEG_7993_SECRET is unset. Log:"
  cat "${FILL_LOG}"
  exit 1
fi
grep -q 'references the environment variable CDKD_INTEG_7993_SECRET, which is not set' "${FILL_LOG}" || {
  echo "FAIL: expected the unset-reference error naming CDKD_INTEG_7993_SECRET. Log:"
  cat "${FILL_LOG}"
  exit 1
}
if grep -q '^run ' "${ARGV_LOG}"; then
  echo "FAIL: a container was started although the --env-vars file could not be filled"
  exit 1
fi
echo "    [\${NAME} --env-vars] OK (value in the container, not on the argv; unset refused)"

echo "==> All local-run-task tests passed"
