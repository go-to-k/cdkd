#!/usr/bin/env bash
# Shared by the local-run-task fixtures after they cd into the fixture.
# Their detached runs are sequential. A unique --cluster identifies this
# invocation's metadata sidecar even when the workload has already exited.
TASK_CLUSTER="cdkd-local-task-$(node -p 'require("node:crypto").randomBytes(12).toString("hex")')"
FIXTURE_TASK_ID=""

fixture_task_id() {
  docker ps -a --filter "name=^/${TASK_CLUSTER}-task-[0-9a-f]+-metadata$" \
    --format '{{.Label "io.cdkd.task-id"}}'
}

stop_fixture_task() {
  if [[ -z "${FIXTURE_TASK_ID}" ]]; then
    FIXTURE_TASK_ID=$(fixture_task_id) || return 1
  fi
  [[ "${FIXTURE_TASK_ID}" =~ ^[a-f0-9]{32}$ ]] || {
    echo "FAIL: expected one task ID for ${TASK_CLUSTER}" >&2
    return 1
  }
  ${CDKD} local stop-task "${FIXTURE_TASK_ID}" || return 1
  FIXTURE_TASK_ID=""
}

# EXIT/interrupt fallback, including a foreground run killed before handoff.
# Never sweep another run's containers, networks or task records.
cleanup_fixture_task() {
  ( set +eu
    if [[ -z "${FIXTURE_TASK_ID}" ]]; then
      FIXTURE_TASK_ID=$(fixture_task_id)
    fi
    if [[ -n "${FIXTURE_TASK_ID}" ]]; then
      stop_fixture_task
    fi
    case "${TASK_CLUSTER}" in
      cdkd-local-task-?*) ;;
      *) echo "teardown sweep refused for invalid cluster" >&2; exit 1 ;;
    esac
    for network in $(docker network ls --filter "name=^${TASK_CLUSTER}-task-" --format '{{.Name}}'); do
      docker ps -a --filter "network=${network}" --format '{{.ID}}' | xargs -r docker rm -f
      docker network rm "${network}"
    done
    true )
}
