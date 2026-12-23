#!/usr/bin/env bash

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdLocalRunTaskCdkdAssetsFixture"
TASK_PATH="${STACK}/AssetTask"
MARKER="CDKD_CUSTOM_QUALIFIER_ASSET_OK"
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-$(docker version --format '{{.Server.Arch}}')"
BUSYBOX_BASE="public.ecr.aws/docker/library/busybox:1.36"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-run-task-cdkd-assets"
CDKD="node ${REPO_ROOT}/dist/cli.js"

echo "[verify] region=${REGION} stack=${STACK} (no AWS deploy — local Docker only)"

echo "[verify] step 1a: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
. ../local-task-cleanup.sh
if [ ! -d node_modules ]; then
  vp install --prefer-offline
fi

echo "[verify] step 1b: verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "[verify] step 1c: pre-pulling sidecar + asset base image"
docker pull "${SIDECAR_IMAGE}"
docker pull "${BUSYBOX_BASE}"

cleanup() {
  rc=$?
  set +e
  echo "[verify] cleanup (exit ${rc}) — tearing down local Docker"
  cleanup_fixture_task
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd local run-task ${TASK_PATH} (custom-qualifier fromAsset image)"
# `--detach` leaves the one-shot container in place for `docker logs`.
RUN_OUT="$(${CDKD} local run-task "${TASK_PATH}" --cluster "${TASK_CLUSTER}" --detach --container-host 127.0.0.1 2>&1)"
echo "${RUN_OUT}" | sed 's/^/[verify]   run-task> /'

if grep -qiE "not an ECR URI|ECR pull|is not in the local docker cache|pull .* failed" <<<"${RUN_OUT}"; then
  echo "[verify] FAIL: run-task attempted an ECR pull instead of building the custom-qualifier asset"
  exit 1
fi

echo "[verify] step 3: locate the built asset container + assert its marker"
sleep 3
CID="$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}} {{.Names}}' | grep -i printer | awk '{print $1}' | head -n 1)"
[ -n "${CID}" ] || { echo "[verify] FAIL: no cdkd-local printer container was created (asset was not built + run)"; exit 1; }

LOGS="$(docker logs "${CID}" 2>&1)"
echo "${LOGS}" | sed 's/^/[verify]   container> /'
if ! grep -qF "${MARKER}" <<<"${LOGS}"; then
  echo "[verify] FAIL: expected marker '${MARKER}' in the container logs — asset build / run did not complete"
  exit 1
fi

stop_fixture_task
echo ""
echo "[verify] All checks passed: cdkd local run-task classified the custom-qualifier"
echo "[verify] container-assets image URI as a CDK asset, built it from cdk.out, and ran it."
