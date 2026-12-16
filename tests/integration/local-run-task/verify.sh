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
. ../local-task-cleanup.sh

CDKD="node ../../../dist/cli.js"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-amd64"
NGINX_IMAGE="public.ecr.aws/nginx/nginx:alpine"

TARGET="CdkdLocalRunTaskFixture/NginxTask"
PROFILE_DIR=""
SHIM_DIR=""
FILL_DIR=""
T7_HOME=""
CA_DIR=""
REFUSE_DIR=""
TASK_PID=""

cleanup() {
  echo "==> Cleanup: stopping any leftover containers"
  if [[ -n "${TASK_PID:-}" ]] && kill -0 "${TASK_PID}" 2>/dev/null; then
    kill -KILL "${TASK_PID}" 2>/dev/null || true
  fi
  cleanup_fixture_task
  [[ -n "${PROFILE_DIR:-}" ]] && rm -rf "${PROFILE_DIR}" || true
  [[ -n "${SHIM_DIR:-}" ]] && rm -rf "${SHIM_DIR}" || true
  [[ -n "${FILL_DIR:-}" ]] && rm -rf "${FILL_DIR}" || true
  [[ -n "${T7_HOME:-}" ]] && rm -rf "${T7_HOME}" || true
  [[ -n "${CA_DIR:-}" ]] && rm -rf "${CA_DIR}" || true
  [[ -n "${REFUSE_DIR:-}" ]] && rm -rf "${REFUSE_DIR}" || true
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

# Each invocation reads the registry afresh. Select this task by ID even if
# there are other records for the same target, and parse ALL of stdout.
listed_task_id() {
  ${CDKD} local list-tasks --json | node -e '
    const [id, target, mode, status] = process.argv.slice(1);
    const tasks = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const rows = tasks.filter(task => task.taskId === id);
    if (status === "absent") {
      if (rows.length) throw Error("Stopped task still listed");
    } else {
      const [row] = rows;
      if (rows.length !== 1 || row.mode !== mode || row.target !== target ||
          row.status !== status || !Number.isFinite(Date.parse(row.createdAt))) {
        throw Error("Expected one " + status + " " + mode + " task for " + target);
      }
      console.log(row.taskId);
    }
  ' "$1" "${TARGET}" "$2" "$3"
}

assert_task_removed() {
  listed_task_id "$1" "$2" absent
  local containers networks volumes
  containers=$(docker ps -a --filter "label=io.cdkd.task-id=$1" --format '{{.ID}}')
  networks=$(docker network ls --filter "label=io.cdkd.task-id=$1" --format '{{.ID}}')
  volumes=$(docker volume ls --filter "label=io.cdkd.task-id=$1" --format '{{.Name}}')
  [[ -z "${containers}${networks}${volumes}" ]] || {
    echo "FAIL: leftover containers, networks or volumes after stop-task $1"
    exit 1
  }
}

echo "==> [1/9] Starting task via --detach --json with a disposable profile"
PROFILE_DIR=$(mktemp -d -t cdkd-task-profile-XXXXXX)
cat > "${PROFILE_DIR}/input" <<'PROFILE'
[fixture]
aws_access_key_id = fixture
aws_secret_access_key = fixture
aws_session_token = fixture
PROFILE
# Use the assembly above so the synthetic profile needs no real AWS access.
DETACHED=$(AWS_SHARED_CREDENTIALS_FILE="${PROFILE_DIR}/input" \
  AWS_CONFIG_FILE=/dev/null ${CDKD} local run-task "${TARGET}" --cluster "${TASK_CLUSTER}" \
  --app cdk.out --profile fixture --detach --json --no-pull --container-host 127.0.0.1)
TASK_ID=$(node -e '
  const row = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  // go-to-k/cdkd#8403: the line carries the health result. nginx defines no
  // health source, so there was nothing to wait on.
  if (Object.keys(row).join() !== "taskId,health" || typeof row.taskId !== "string" ||
      !/^[0-9a-f]{32}$/.test(row.taskId)) throw Error("Expected taskId and health");
  if (row.health.status !== "none" || !/no essential container defines a HealthCheck/.test(row.health.reason))
    throw Error("Expected nothing to wait on, got " + JSON.stringify(row.health));
  console.log(row.taskId);
' <<<"${DETACHED}")
FIXTURE_TASK_ID=$(fixture_task_id)
[[ "${TASK_ID}" == "${FIXTURE_TASK_ID}" ]] || { echo "FAIL: wrong task ID from --detach"; exit 1; }
listed_task_id "${TASK_ID}" detach RUNNING
NGINX_ID=$(docker ps --filter "label=io.cdkd.task-id=${TASK_ID}" --filter "ancestor=${NGINX_IMAGE}" --format '{{.ID}}')
docker exec "${NGINX_ID}" test -s /cdkd-aws/credentials
CREDENTIALS=("${TMPDIR:-/tmp}"/cdkd-profile-creds-"${TASK_ID}"-*/credentials)
[[ ${#CREDENTIALS[@]} -eq 1 && -s "${CREDENTIALS[0]}" ]] || { echo "FAIL: missing temporary credentials file"; exit 1; }
NETWORK=$(docker network ls --filter "label=io.cdkd.task-id=${TASK_ID}" --format '{{.Name}}')
[[ "${NETWORK}" == "${TASK_CLUSTER}-task-"* ]] || { echo "FAIL: missing task network"; exit 1; }

echo "==> [2/9] Curling http://127.0.0.1:18080/"
# Give nginx ~5s to listen.
sleep 5
HTTP_CODE=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/ || true)
echo "    HTTP code: ${HTTP_CODE}"
if [[ "${HTTP_CODE}" != "200" ]]; then
  echo "FAIL: expected 200, got ${HTTP_CODE}"
  exit 1
fi

echo ""

stop_fixture_task
assert_task_removed "${TASK_ID}" detach
[[ ! -e "${CREDENTIALS[0]%/*}" ]] || { echo "FAIL: temporary credentials directory survived stop-task"; exit 1; }
# A second stop must succeed after the first one removed everything.
${CDKD} local stop-task "${TASK_ID}"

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
echo "==> [3/9] ^C during the task container's docker run leaves no container"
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
  ${CDKD} local run-task "${TARGET}" --cluster "${TASK_CLUSTER}" --no-pull --container-host 127.0.0.1 \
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
echo "==> [4/9] SIGTERM during a running task leaves no container or network"
TERM_LOG="${SHIM_DIR}/term.log"
${CDKD} local run-task "${TARGET}" --cluster "${TASK_CLUSTER}" --no-pull --container-host 127.0.0.1 \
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
echo "==> [5/9] --env-vars \${NAME} fills from the environment, off the docker run argv"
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
  ${CDKD} local run-task "${TARGET}" --cluster "${TASK_CLUSTER}" --detach --no-pull --container-host 127.0.0.1 \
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
stop_fixture_task

echo "    unset reference: refused before any container starts"
: > "${ARGV_LOG}"
if env -u CDKD_INTEG_7993_SECRET CDK_DOCKER="${FILL_DIR}/argv-shim" CDKD_VERIFY_ARGV_LOG="${ARGV_LOG}" \
  ${CDKD} local run-task "${TARGET}" --cluster "${TASK_CLUSTER}" --detach --no-pull --container-host 127.0.0.1 \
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

echo "==> [6/9] --keep-running leaves an exited task listed until stop-task"
KEEP_LOG="${SHIM_DIR}/keep.log"
${CDKD} local run-task "${TARGET}" --cluster "${TASK_CLUSTER}" --keep-running \
  --no-pull --container-host 127.0.0.1 </dev/null >"${KEEP_LOG}" 2>&1 &
TASK_PID=$!
NGINX_ID=""
READY=false
for _ in $(seq 1 90); do
  kill -0 "${TASK_PID}" 2>/dev/null || break
  FIXTURE_TASK_ID=$(fixture_task_id)
  if [[ -n "${FIXTURE_TASK_ID}" ]]; then
    NGINX_ID=$(docker ps --filter "label=io.cdkd.task-id=${FIXTURE_TASK_ID}" --filter "ancestor=${NGINX_IMAGE}" --format '{{.ID}}')
    if [[ -n "${NGINX_ID}" ]] && curl -fsS --max-time 3 http://127.0.0.1:18080/ >/dev/null; then
      READY=true
      break
    fi
  fi
  sleep 1
done
[[ "${READY}" == true ]] || { echo "FAIL: no running retained nginx container"; cat "${KEEP_LOG}"; exit 1; }
# Exit the essential container normally. Its stopped container must remain
# discoverable across CLI processes even after the metadata sidecar is gone.
docker exec "${NGINX_ID}" nginx -s quit
for _ in $(seq 1 60); do
  kill -0 "${TASK_PID}" 2>/dev/null || break
  sleep 1
done
kill -0 "${TASK_PID}" 2>/dev/null && { echo "FAIL: --keep-running hung"; cat "${KEEP_LOG}"; exit 1; }
wait "${TASK_PID}" || { echo "FAIL: --keep-running failed"; cat "${KEEP_LOG}"; exit 1; }
TASK_PID=""
[[ "$(docker inspect --format '{{.State.Status}}' "${NGINX_ID}")" == exited ]] || {
  echo "FAIL: --keep-running did not preserve the exited container"
  exit 1
}
TASK_ID=$(listed_task_id "${FIXTURE_TASK_ID}" keep-running STOPPED)
${CDKD} local stop-task "${TASK_ID}"
assert_task_removed "${TASK_ID}" keep-running
FIXTURE_TASK_ID=""

# Test 7 — go-to-k/cdkd#8402: a retained task's network holds the endpoint
# subnet. The next run-task refuses before synthesis, names it and stops
# nothing, and `stop-task <target>` removes every task of the target. The task
# records live under a HOME of
# this stage's own, so a record another run left for the same target (or one
# from another Docker engine) is neither stopped nor in the way; DOCKER_CONFIG
# keeps the Docker context the rest of the fixture uses.
echo "==> [7/9] a live detached task refuses the next run; stop-task <target> clears it"
REFUSE_LOG="${SHIM_DIR}/refuse.log"
T7_HOME=$(mktemp -d -t cdkd-8402-home-XXXX)
CDKD_OUTER="${CDKD}"
T7_DOCKER_CONFIG="${DOCKER_CONFIG:-${HOME}/.docker}"
t7_cdkd() { HOME="${T7_HOME}" DOCKER_CONFIG="${T7_DOCKER_CONFIG}" AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_CONFIG_FILE=/dev/null node ../../../dist/cli.js "$@"; }
CDKD=t7_cdkd
start_detached() {
  local out
  out=$(${CDKD} local run-task "${TARGET}" --cluster "${TASK_CLUSTER}" --detach --json \
    --no-pull --container-host 127.0.0.1 "$@" </dev/null) || return 1
  node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0, "utf8")).taskId)' <<<"${out}"
}
FIRST_ID=$(start_detached) || { echo "FAIL: the first --detach run failed"; exit 1; }
listed_task_id "${FIRST_ID}" detach RUNNING >/dev/null
NETWORKS_BEFORE=$(docker network ls --filter "name=^${TASK_CLUSTER}-task-" --format '{{.ID}}' | wc -l | tr -d ' ')
if ${CDKD} local run-task "${TARGET}" --cluster "${TASK_CLUSTER}" --detach --no-pull \
  --container-host 127.0.0.1 </dev/null >"${REFUSE_LOG}" 2>&1; then
  echo "FAIL: a second run-task started while ${FIRST_ID} holds the endpoint subnet. Log:"
  cat "${REFUSE_LOG}"
  exit 1
fi
for needle in "holds the ECS endpoint subnet" "${FIRST_ID} (target ${TARGET})"; do
  grep -qF "${needle}" "${REFUSE_LOG}" || {
    echo "FAIL: the refusal does not name '${needle}'. Log:"
    cat "${REFUSE_LOG}"
    exit 1
  }
done
# The command sits on a line of its own, so nothing sticks to a pasted target.
# The logger colours the final line, so compare the text without ANSI codes.
sed $'s/\x1b\\[[0-9;]*m//g' "${REFUSE_LOG}" | grep -qxF "    cdkd local stop-task ${TARGET}" || {
  echo "FAIL: the refusal does not print 'cdkd local stop-task ${TARGET}' on its own line. Log:"
  cat "${REFUSE_LOG}"
  exit 1
}
# Refused up front: no synthesis, and no second network or task record.
if grep -q 'Synthesizing CDK app' "${REFUSE_LOG}"; then
  echo "FAIL: the refusal came after synthesis. Log:"
  cat "${REFUSE_LOG}"
  exit 1
fi
NETWORKS_AFTER=$(docker network ls --filter "name=^${TASK_CLUSTER}-task-" --format '{{.ID}}' | wc -l | tr -d ' ')
[[ "${NETWORKS_BEFORE}" == 1 && "${NETWORKS_AFTER}" == 1 ]] || {
  echo "FAIL: expected exactly the first task's network (before=${NETWORKS_BEFORE}, after=${NETWORKS_AFTER})"
  exit 1
}
listed_task_id "${FIRST_ID}" detach RUNNING >/dev/null

# The refusal stopped nothing: the first task is still the one running.
${CDKD} local stop-task "${TARGET}"
assert_task_removed "${FIRST_ID}" detach
SECOND_ID=$(start_detached) || { echo "FAIL: run-task failed after stop-task <target>"; exit 1; }
listed_task_id "${SECOND_ID}" detach RUNNING >/dev/null
FIXTURE_TASK_ID="${SECOND_ID}"
${CDKD} local stop-task "${TARGET}"
assert_task_removed "${SECOND_ID}" detach
FIXTURE_TASK_ID=""
# Idempotent: nothing of the target is left to stop.
${CDKD} local stop-task "${TARGET}"
CDKD="${CDKD_OUTER}"
echo "    [subnet preflight] OK (refused naming ${FIRST_ID}; stop-task <target> cleared it)"

# Test 8 — go-to-k/cdkd#8401: a detached task's containers bind-mount the AWS
# wiring's temp files (here the --ca-bundle copy). cdkd's exit used to delete
# them, so the mount source was gone and the container could not restart. The
# task record now owns the dir until stop-task. Same stage HOME as test 7, so
# the record read below is this run's own.
echo "==> [8/9] --ca-bundle files a detached task mounts outlive cdkd until stop-task"
CDKD=t7_cdkd
CA_DIR=$(mktemp -d -t cdkd-8401-ca-XXXX)
node -e "process.stdout.write(require('tls').rootCertificates[0])" > "${CA_DIR}/ca.pem"
WIRING_LOG="${SHIM_DIR}/wiring.log"
WIRING_OUT=$(${CDKD} local run-task "${TARGET}" --cluster "${TASK_CLUSTER}" --detach --json --no-wait \
  --no-pull --container-host 127.0.0.1 --ca-bundle "${CA_DIR}/ca.pem" </dev/null 2>"${WIRING_LOG}") || {
  echo "FAIL: run-task --detach --ca-bundle failed. Log:"
  cat "${WIRING_LOG}"
  exit 1
}
WIRING_ID=$(node -e 'console.log(JSON.parse(process.argv[1]).taskId)' "${WIRING_OUT}")
FIXTURE_TASK_ID="${WIRING_ID}"
# (a) The record names the wiring dir, which still exists after cdkd exited.
WIRING_DIR=$(node -e '
  const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const dirs = r.wiringDirs ?? [];
  if (dirs.length !== 1) throw Error("expected one wiringDirs entry, got " + JSON.stringify(dirs));
  console.log(dirs[0]);
' "${T7_HOME}/.cdkd/local/tasks/${WIRING_ID}.json") || {
  echo "FAIL: the task record does not name one wiring dir. Log:"
  cat "${WIRING_LOG}"
  exit 1
}
[[ -s "${WIRING_DIR}/ca-bundle.pem" ]] || {
  echo "FAIL: ${WIRING_DIR}/ca-bundle.pem is gone after cdkd exited"
  ls -la "${WIRING_DIR}" 2>&1 || true
  exit 1
}
# (b) The app container restarts with its mount and still reads the bundle.
APP_ID=$(docker ps --filter "label=io.cdkd.task-id=${WIRING_ID}" --filter "ancestor=${NGINX_IMAGE}" --format '{{.ID}}')
[[ -n "${APP_ID}" ]] || { echo "FAIL: no running nginx container for task ${WIRING_ID}"; exit 1; }
RESTART_ERR=$(docker restart "${APP_ID}" 2>&1 >/dev/null) || {
  echo "FAIL: the task container could not restart after cdkd exited: ${RESTART_ERR}"
  exit 1
}
# grep inside the container: a pipe from `cat` into `grep -q` dies of SIGPIPE
# under pipefail once the bundle outgrows the pipe buffer.
docker exec "${APP_ID}" grep -q 'BEGIN CERTIFICATE' /cdkd-aws/ca-bundle.pem || {
  echo "FAIL: /cdkd-aws/ca-bundle.pem is not readable in the restarted container"
  exit 1
}
# (c) stop-task removes the dir with the task, and Docker is clean.
${CDKD} local stop-task "${TARGET}"
FIXTURE_TASK_ID=""
assert_task_removed "${WIRING_ID}" detach
[[ ! -e "${WIRING_DIR}" ]] || { echo "FAIL: stop-task left the wiring dir ${WIRING_DIR}"; exit 1; }
rm -rf "${CA_DIR}"
CDKD="${CDKD_OUTER}"
echo "    [--ca-bundle wiring files] OK (kept in ${WIRING_DIR##*/} until stop-task; container restarted)"

echo "==> [9/9] an image no override covers refuses before --assume-task-role's STS call"
# go-to-k/cdkd#8422: --image-override covers RefuseTask's representative
# container (app) only; sidecar's same-stack image cannot be addressed. The run
# must refuse sidecar BEFORE assuming the task role: the role below does not
# exist, so a run that got as far as STS fails on it instead.
REFUSE_DIR=$(mktemp -d -t cdkd-8422-XXXX)
printf 'FROM scratch\n' > "${REFUSE_DIR}/Dockerfile"
REFUSE_8422_LOG="${REFUSE_DIR}/run.log"
if ${CDKD} local run-task CdkdLocalRunTaskFixture/RefuseTask --cluster "${TASK_CLUSTER}" --no-pull \
  --no-interactive-overrides --image-override "CdkdLocalRunTaskFixture/RefuseTask=${REFUSE_DIR}/Dockerfile" \
  --assume-task-role arn:aws:iam::000000000000:role/cdkd-8422-no-such-role </dev/null >"${REFUSE_8422_LOG}" 2>&1; then
  echo "FAIL: run-task started although sidecar's image cannot be resolved. Log:"
  cat "${REFUSE_8422_LOG}"
  exit 1
fi
grep -q "Container 'sidecar'.*same-stack ECR repository" "${REFUSE_8422_LOG}" || {
  echo "FAIL: the refusal does not name sidecar's same-stack image (go-to-k/cdkd#8422). Log:"
  cat "${REFUSE_8422_LOG}"
  exit 1
}
if grep -qiE "AssumeRole|cdkd-8422-no-such-role" "${REFUSE_8422_LOG}"; then
  echo "FAIL: the task role was assumed before the image refusal (go-to-k/cdkd#8422). Log:"
  cat "${REFUSE_8422_LOG}"
  exit 1
fi
rm -rf "${REFUSE_DIR}"
echo "    [image refused first] OK (sidecar refused before STS)"

echo "==> All local-run-task tests passed"
