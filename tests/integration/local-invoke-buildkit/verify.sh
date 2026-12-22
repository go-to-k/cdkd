#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
BASE_IMAGE="public.ecr.aws/lambda/nodejs:20"

EXPECTED_BUILD_ARG="compiled-in-from-cdk"
EXPECTED_SECRET_SHA=$(sha256sum docker/secret.txt | cut -d' ' -f1)

echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${BASE_IMAGE} (one-time, ~600MB)"
docker pull "${BASE_IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Force-rebuilding (clear stale cdkd local image so --secret / --target are re-exercised)"
docker image ls --filter 'reference=cdkd-local-invoke-*' --format '{{.Repository}}:{{.Tag}}' | while read -r tag; do
  docker image rm -f "${tag}" >/dev/null 2>&1 || true
done

echo "==> Synthesizing fixture CDK app"
${CDKD} synth >/dev/null

echo "==> [1/3] Building + invoking BuildkitHandler (exercises every BuildKit feature)"
${CDKD} local invoke CdkdLocalInvokeBuildkitFixture/BuildkitHandler --no-pull >/tmp/cdkd-buildkit-1.log 2>&1
RESULT_1=$(grep -E '"(buildArg|secretSha|fromBuildkitImage)"' /tmp/cdkd-buildkit-1.log | tail -1)
echo "    response: ${RESULT_1}"

grep -q "\"buildArg\":\"${EXPECTED_BUILD_ARG}\"" <<<"${RESULT_1}" || {
  echo "FAIL: --build-arg did not flow through. Expected buildArg=${EXPECTED_BUILD_ARG}"
  echo "      response: ${RESULT_1}"
  cat /tmp/cdkd-buildkit-1.log
  exit 1
}
grep -q "\"secretSha\":\"${EXPECTED_SECRET_SHA}\"" <<<"${RESULT_1}" || {
  echo "FAIL: --secret did not flow through. Expected secretSha=${EXPECTED_SECRET_SHA}"
  echo "      response: ${RESULT_1}"
  cat /tmp/cdkd-buildkit-1.log
  exit 1
}
grep -q '"multiStageTarget":"final"' <<<"${RESULT_1}" || {
  echo "FAIL: multi-stage --target final did not run (app.js missing from image)"
  cat /tmp/cdkd-buildkit-1.log
  exit 1
}
grep -q '"greeting":"hello-buildkit"' <<<"${RESULT_1}" || {
  echo "FAIL: GREETING env var did not flow through"
  cat /tmp/cdkd-buildkit-1.log
  exit 1
}
echo "    ✓ build-arg=${EXPECTED_BUILD_ARG}"
echo "    ✓ secret-sha=${EXPECTED_SECRET_SHA}"
echo "    ✓ multi-stage --target=final"

echo "==> [2/3] Verifying secret content NEVER baked into image layers (security property of --secret)"
SECRET_LITERAL=$(cat docker/secret.txt | head -1)
CDKD_TAG=$(docker image ls --filter 'reference=cdkd-local-invoke-*' --format '{{.Repository}}:{{.Tag}}' | head -1)
if [[ -z "${CDKD_TAG}" ]]; then
  echo "FAIL: no cdkd-local-invoke-* image found — build did not happen"
  exit 1
fi
TMP_DUMP=$(mktemp)
trap 'rm -rf "${TMP_DUMP}"' EXIT
docker save "${CDKD_TAG}" | tar -t 2>/dev/null > "${TMP_DUMP}"
if docker save "${CDKD_TAG}" 2>/dev/null | grep -aq "${SECRET_LITERAL}"; then
  echo "FAIL: secret literal '${SECRET_LITERAL}' found in image layers — --mount=type=secret is leaking!"
  exit 1
fi
echo "    ✓ secret content absent from all image layers"

echo "==> [3/3] Re-invoking under --no-build to confirm tag stability"
${CDKD} local invoke CdkdLocalInvokeBuildkitFixture/BuildkitHandler --no-pull --no-build >/tmp/cdkd-buildkit-3.log 2>&1
RESULT_3=$(grep -E '"buildArg"' /tmp/cdkd-buildkit-3.log | tail -1)
grep -q "\"buildArg\":\"${EXPECTED_BUILD_ARG}\"" <<<"${RESULT_3}" || {
  echo "FAIL: --no-build re-invocation did not pick up the same baked image"
  cat /tmp/cdkd-buildkit-3.log
  exit 1
}
echo "    ✓ --no-build reused the cached tag"

rm -f /tmp/cdkd-buildkit-1.log /tmp/cdkd-buildkit-3.log

echo "==> Cleanup: removing cdkd-built images"
docker image ls --filter 'reference=cdkd-local-invoke-*' --format '{{.Repository}}:{{.Tag}}' | while read -r tag; do
  docker image rm -f "${tag}" >/dev/null 2>&1 || true
done
docker image prune -f --filter "label=cdkd-local-invoke" >/dev/null 2>&1 || true

echo ""
echo "==> All 3 BuildKit-Dockerfile checks passed"
echo "    Every BuildKit feature this PR forwards is end-to-end verified:"
echo "    - # syntax=docker/dockerfile:1"
echo "    - multi-stage --target final"
echo "    - --build-arg GREETING_BUILD_ARG=${EXPECTED_BUILD_ARG}"
echo "    - heredocs (RUN <<EOF)"
echo "    - RUN --mount=type=cache"
echo "    - RUN --mount=type=secret id=mysecret (sha256=${EXPECTED_SECRET_SHA})"
