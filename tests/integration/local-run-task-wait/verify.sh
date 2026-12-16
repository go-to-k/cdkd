#!/usr/bin/env bash
# verify.sh — local-run-task-wait integ test (go-to-k/cdkd#8403)
#
# Fully local: no AWS resources are deployed. `cdkd local run-task --detach`
# waits until the task is healthy before it exits:
#   1. a Fargate task with no container HealthCheck behind an
#      ApplicationLoadBalancedFargateService: the target group's health check
#      path answers 200 only after a delay, and run-task returns after that;
#   2. the same shape checked on a path that never answers 200: run-task exits
#      1, names the container, prints its log lines and keeps the task;
#   3. the same shape whose essential container exits 3 before serving;
#   4. a container HealthCheck (CMD-SHELL, go-to-k/cdkd#8419) that passes after
#      a delay;
#   5. --no-wait returns before the server is up.
#
# Run via `/run-integ local-run-task-wait` or directly:
#
#     bash tests/integration/local-run-task-wait/verify.sh
#
# Requires Docker. The task records live under a HOME of this run's own, so a
# record another run left behind is neither stopped nor in the way;
# DOCKER_CONFIG keeps the Docker context.

set -euo pipefail

cd "$(dirname "$0")"
. ../local-task-cleanup.sh

SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-amd64"
BUSYBOX_IMAGE="public.ecr.aws/docker/library/busybox:stable"
STACK="CdkdLocalRunTaskWaitFixture"
RUN_HOME=$(mktemp -d -t cdkd-8403-home-XXXX)
RUN_DOCKER_CONFIG="${DOCKER_CONFIG:-${HOME}/.docker}"
LOG_DIR=$(mktemp -d -t cdkd-8403-logs-XXXX)

cdkd() {
  HOME="${RUN_HOME}" DOCKER_CONFIG="${RUN_DOCKER_CONFIG}" AWS_SHARED_CREDENTIALS_FILE=/dev/null \
    AWS_CONFIG_FILE=/dev/null node ../../../dist/cli.js "$@"
}
CDKD=cdkd

cleanup() {
  echo "==> Cleanup: stopping any leftover task"
  for target in AlbReadyTask AlbNeverTask AlbCrashTask HealthCheckTask; do
    ${CDKD} local stop-task "${STACK}/${target}" >/dev/null 2>&1 || true
  done
  cleanup_fixture_task
  rm -rf "${RUN_HOME}" "${LOG_DIR}"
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

# run_detached <log> <target> [flags...]: run-task --detach --json, recording
# the wall-clock seconds in WAITED and the exit code in RC.
run_detached() {
  local log="$1" target="$2"
  shift 2
  local start end
  start=$(date +%s)
  RC=0
  ${CDKD} local run-task "${STACK}/${target}" --cluster "${TASK_CLUSTER}" --detach --json \
    --no-pull --container-host 127.0.0.1 "$@" </dev/null >"${log}.json" 2>"${log}" || RC=$?
  end=$(date +%s)
  WAITED=$((end - start))
}

# json_field <file> <expression over the parsed line `o`>
json_field() {
  node -e '
    const lines = require("node:fs").readFileSync(process.argv[1], "utf8").trim().split("\n");
    if (lines.length !== 1) throw Error("Expected one JSON line, got " + lines.length);
    const o = JSON.parse(lines[0]);
    console.log(eval(process.argv[2]));
  ' "$1" "$2"
}

fail() {
  echo "FAIL: $1. Log:"
  cat "$2"
  exit 1
}

echo "==> [1/5] target group fallback: returns only after the health check path answers 200"
run_detached "${LOG_DIR}/ready.log" AlbReadyTask --wait-timeout 90
[[ "${RC}" == 0 ]] || fail "run-task --detach exited ${RC}" "${LOG_DIR}/ready.log"
[[ "$(json_field "${LOG_DIR}/ready.log.json" 'o.health.status + " " + o.health.source')" == "healthy target-group" ]] ||
  fail "expected a healthy target-group result in $(cat "${LOG_DIR}/ready.log.json")" "${LOG_DIR}/ready.log"
[[ "$(json_field "${LOG_DIR}/ready.log.json" 'o.health.url')" == "http://127.0.0.1:18481/health" ]] ||
  fail "expected the probe URL of the target group's path" "${LOG_DIR}/ready.log"
# The server starts answering 8 s after the container starts.
[[ "${WAITED}" -ge 8 ]] || fail "run-task returned after ${WAITED}s, before the app was ready" "${LOG_DIR}/ready.log"
HTTP_CODE=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18481/health || true)
[[ "${HTTP_CODE}" == 200 ]] || fail "the app answered ${HTTP_CODE} right after run-task returned" "${LOG_DIR}/ready.log"
${CDKD} local stop-task "${STACK}/AlbReadyTask"
echo "    OK (returned after ${WAITED}s, healthy)"

echo "==> [2/5] a target group check that never passes exits non-zero and keeps the task"
run_detached "${LOG_DIR}/never.log" AlbNeverTask --wait-timeout 20
[[ "${RC}" == 1 ]] || fail "run-task exited ${RC}, expected 1, although /missing never answers 200" "${LOG_DIR}/never.log"
for needle in "Container web was not healthy within 20 seconds (http://127.0.0.1:18482/missing)" \
  "[web] cdkd-fixture-server-starting" \
  "The task is kept for inspection. To clean up, run: cdkd local stop-task"; do
  grep -qF "${needle}" "${LOG_DIR}/never.log" || fail "the failure does not say '${needle}'" "${LOG_DIR}/never.log"
done
[[ "$(json_field "${LOG_DIR}/never.log.json" 'o.health.status + " " + o.health.container')" == "timeout web" ]] ||
  fail "expected a timeout naming container web" "${LOG_DIR}/never.log"
NEVER_ID=$(json_field "${LOG_DIR}/never.log.json" 'o.taskId')
${CDKD} local list-tasks --json | node -e '
  const rows = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (!rows.some((r) => r.taskId === process.argv[1] && r.status === "RUNNING")) throw Error("task not kept");
' "${NEVER_ID}"
${CDKD} local stop-task "${STACK}/AlbNeverTask"
echo "    OK (exit ${RC}, task kept until stop-task)"

echo "==> [3/5] an essential container that exits before it is healthy fails the wait at once"
run_detached "${LOG_DIR}/crash.log" AlbCrashTask --wait-timeout 90
[[ "${RC}" == 1 ]] || fail "run-task exited ${RC}, expected 1, after the container exited 3" "${LOG_DIR}/crash.log"
grep -qF "Essential container web exited with code 3 before the task was healthy." "${LOG_DIR}/crash.log" ||
  fail "the failure does not name the exit" "${LOG_DIR}/crash.log"
[[ "$(json_field "${LOG_DIR}/crash.log.json" 'o.health.status + " " + o.health.exitCode')" == "exited 3" ]] ||
  fail "expected an exited result with code 3" "${LOG_DIR}/crash.log"
# Failed at the exit, not at the 90 s timeout.
[[ "${WAITED}" -lt 60 ]] || fail "the wait took ${WAITED}s after the container exited" "${LOG_DIR}/crash.log"
${CDKD} local stop-task "${STACK}/AlbCrashTask"
echo "    OK (exit 1 after ${WAITED}s, exit code 3 named)"

echo "==> [4/5] a container HealthCheck that passes after a delay"
run_detached "${LOG_DIR}/hc.log" HealthCheckTask --wait-timeout 90
[[ "${RC}" == 0 ]] || fail "run-task --detach exited ${RC}" "${LOG_DIR}/hc.log"
[[ "$(json_field "${LOG_DIR}/hc.log.json" 'o.health.status + " " + o.health.source')" == "healthy container-health-check" ]] ||
  fail "expected a healthy container-health-check result" "${LOG_DIR}/hc.log"
[[ "${WAITED}" -ge 8 ]] || fail "run-task returned after ${WAITED}s, before the check could pass" "${LOG_DIR}/hc.log"
[[ "$(docker inspect --format '{{.State.Health.Status}}' "$(docker ps -q --filter "publish=18483")")" == healthy ]] ||
  fail "the container is not healthy after run-task returned" "${LOG_DIR}/hc.log"
${CDKD} local stop-task "${STACK}/HealthCheckTask"
echo "    OK (returned after ${WAITED}s, healthy)"

echo "==> [5/5] --no-wait returns at start, with no health result"
run_detached "${LOG_DIR}/nowait.log" HealthCheckTask --no-wait
[[ "${RC}" == 0 ]] || fail "run-task --detach --no-wait exited ${RC}" "${LOG_DIR}/nowait.log"
[[ "$(json_field "${LOG_DIR}/nowait.log.json" 'Object.keys(o).join(",")')" == taskId ]] ||
  fail "expected only taskId with --no-wait" "${LOG_DIR}/nowait.log"
# The server answers 8 s after the container starts: --no-wait returned first.
HTTP_CODE=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18483/health || true)
[[ "${HTTP_CODE}" != 200 ]] || fail "the server already answered when --no-wait returned" "${LOG_DIR}/nowait.log"
${CDKD} local stop-task "${STACK}/HealthCheckTask"
echo "    OK (returned after ${WAITED}s, before the server answered)"

echo "==> All local-run-task-wait tests passed"
