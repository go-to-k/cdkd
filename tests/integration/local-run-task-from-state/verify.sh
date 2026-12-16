#!/usr/bin/env bash
#
# End-to-end real-AWS validation for `cdkd local run-task --from-state`
# Tier 2 ECR Repository resolution (PR #267, closes #264).
#
# Why this exists: the existing `tests/integration/local-run-task/` and
# `local-run-task-multi-container/` integs only use public images
# (`public.ecr.aws/nginx/nginx:alpine` etc.), so the `--from-state` path
# is unit-tested but never exercised against real AWS. This integ closes
# that gap by deploying a same-stack `AWS::ECR::Repository`, pushing a
# tiny image to it, and running the task whose `Image` is a `Fn::Sub`
# reference to that repository's deployed physical id.
#
# Critical design decision (see lib/local-run-task-from-state-stack.ts):
# the synthesized `Image` is shaped as the 1-arg `Fn::Sub` form, NOT
# `Fn::Join`. CDK 2.x's `ContainerImage.fromEcrRepository(repo)`
# synthesizes a `Fn::Join` with nested `Fn::Select` / `Fn::Split` /
# `Fn::GetAtt`, which the Tier 2 resolver does NOT yet handle (issue
# #271). The fixture uses `CfnTaskDefinition` directly with an explicit
# `cdk.Fn.sub(...)` so the round-trip exercises the actually-supported
# `Fn::Sub` path.
#
# Steps:
#   1. install + build cdkd (root) + install fixture deps + docker pull
#   2. cdkd deploy CdkdLocalRunTaskFromStateFixture (creates the ECR
#      repository)
#   3. push a tiny nginx image to the deployed repository
#   4. cdkd local run-task --from-state — verify Tier 2 substituted the
#      `${MyRepo}` placeholder with the deployed physical name, the
#      container started against the pushed image, and the host port is
#      reachable
#   4d. issue #2189: run the JsonKeyTaskDef, whose `:json-key:` ValueFrom
#       points at a NON-JSON secret -- assert the refusal fires and withholds
#       the secret plaintext
#   5. clean up: local stop-task for each detached run, aws ecr
#      batch-delete-image to empty the repo (cdkd destroy fails if a repo
#      has images); cdkd destroy --force
#
# Run via `/run-integ local-run-task-from-state` (recommended) or directly:
#
#     bash tests/integration/local-run-task-from-state/verify.sh
#
# Requires Docker AND AWS credentials with deploy permissions in the
# target account.

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdLocalRunTaskFromStateFixture"
# Four TaskDefs:
#   - NginxTaskDef   : Fn::Sub-shape Image (L1 CfnTaskDefinition)        → port 18082
#   - NginxTaskDefL2 : Fn::Join-shape Image (L2 fromEcrRepository)       → port 18083
#   - EnvTaskDef     : intrinsic env vars + Ref secret (busybox printer) → no port (echoes)
#   - JsonKeyTaskDef : `:json-key:` ref to a NON-JSON secret (issue #2189)  → refuses, never starts
#   - NginxTaskDefDualStack / NginxTaskDefFips : the same image through the
#     dual-stack / FIPS registry host (issue #1855) → ports 18084 / 18085
# The Nginx TaskDefs share the deployed ECR repository (single deploy + push);
# EnvTaskDef uses busybox to focus on the env/secret resolver path (#291).
TASK_PATH_SUB="${STACK}/NginxTaskDef"
TASK_PATH_JOIN="${STACK}/NginxTaskDefL2"
TASK_PATH_ENV="${STACK}/EnvTaskDef"
TASK_PATH_JSONKEY="${STACK}/JsonKeyTaskDef"
TASK_PATH_ROLE="${STACK}/RoleTaskDef"
TASK_PATH_DUALSTACK="${STACK}/NginxTaskDefDualStack"
TASK_PATH_FIPS="${STACK}/NginxTaskDefFips"
# Issue #2189: the literal this fixture's PlainSecret holds. verify.sh greps
# for its ABSENCE from the refusal output, and for the absence of the 10-char
# prefix V8 actually emitted -- asserting only the whole value passes WITHOUT
# the fix, because V8 never emitted more than the prefix.
PLAIN_SECRET_VALUE="cdkd2189plaintextnotjson-abcdefghijklmnop"
PLAIN_SECRET_PREFIX="${PLAIN_SECRET_VALUE:0:10}"
HOST_PORT_SUB=18082
HOST_PORT_JOIN=18083
HOST_PORT_DUALSTACK=18084
HOST_PORT_FIPS=18085
SIDECAR_IMAGE="amazon/amazon-ecs-local-container-endpoints:latest-amd64"
NGINX_IMAGE="public.ecr.aws/nginx/nginx:alpine"
BUSYBOX_IMAGE="public.ecr.aws/docker/library/busybox:1.36"
AWSCLI_IMAGE="public.ecr.aws/aws-cli/aws-cli:2.31.0"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/local-run-task-from-state"
CDKD="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# Shared S3 VERSION-sweep helpers (issue #2096). This fixture seeds TWO secrets
# whose values land in the deployed state record: MySecret's generated JSON, and
# PlainSecret's literal (added for issue #2189, whose branch needs a secret that
# is deliberately NOT valid JSON). The state bucket is VERSIONED, so `aws s3 rm`
# writes a delete marker and removes nothing -- every state.json this fixture has
# ever written stays readable through GetObjectVersion. Sweeping the whole
# `cdkd/<stack>/<region>/` PREFIX rather than state.json alone is load-bearing:
# state.json carries BOTH secrets' values, and the prefix also covers
# lock.json / rollback-journal.json / deployments/**. (The #2189 arm's own
# failure writes no rollback journal -- `cdkd local run-task` never deploys --
# so the prefix form is justified by the state record, not by that arm.)
# Sourced by ABSOLUTE path, not `. ../s3-versions.sh`: the `cd "${TEST_DIR}"`
# below is seven lines later, so a relative source resolves against the
# CALLER's cwd. This script's own header documents running it as
# `bash tests/integration/local-run-task-from-state/verify.sh` from the repo
# root, and that spelling aborts at this line under `set -e`. The real runs
# passed only because the runner cds in first. docdb-neptune/verify.sh already
# hit this and uses the absolute form for the same reason.
. "${REPO_ROOT}/tests/integration/s3-versions.sh"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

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

echo "[verify] step 1c: pulling fixture images"
docker pull "${SIDECAR_IMAGE}"
docker pull "${NGINX_IMAGE}"
docker pull "${BUSYBOX_IMAGE}"
docker pull "${AWSCLI_IMAGE}"

# Cleanup trap: empty ECR repo (cdkd destroy fails if it has images),
# cdkd destroy, and stop this fixture's detached task. Runs on
# every exit path (including SIGINT and FAIL).
DEPLOYED_REPO=""
# Issue #1855: the non-plain-host arm's private docker config. It receives the
# ECR token cdkd's login writes, unencrypted, so cleanup removes it on every
# exit path.
PULL_DOCKER_CONFIG=""
# NOTE: `docker ps -a`, not `docker ps`. The step-4c env/secret container is a
# busybox that prints and EXITS, so by teardown time it is already `Exited` and
# a running-only `docker ps` never lists it — it survived every run until the
# issue 2183 pre-merge integs caught it twice in a row.
# Issue #5768: the image step 10b's --image-override builds. The tag is
# `cdkd-local-override-<first 24 chars of the slugged target>-<hash>:local`, so
# this prefix names this fixture's build only, whatever the hash.
OVERRIDE_IMAGE_PREFIX="cdkd-local-override-cdkdlocalruntaskfromstat-"
sweep_override_images() {
  ( set +eu
    docker images --format '{{.Repository}}:{{.Tag}}' | grep "^${OVERRIDE_IMAGE_PREFIX}" \
      | xargs -r docker rmi -f >/dev/null 2>&1
    true )
}

cleanup() {
  rc=$?
  set +e
  echo "[verify] cleanup (exit ${rc}) — emptying repo + destroying stack + tearing down docker"

  # Stop the active local task before removing its image.
  cleanup_fixture_task
  # Issue #5768: step 10b's --image-override build, also when its run failed.
  sweep_override_images
  if [ -n "${PULL_DOCKER_CONFIG}" ]; then
    rm -rf "${PULL_DOCKER_CONFIG}"
  fi

  # Empty the ECR repository so cdkd destroy can remove it. If we never
  # resolved the deployed repo name (stack failed before step 2b), best
  # effort: pull it from state.
  if [ -z "${DEPLOYED_REPO}" ]; then
    DEPLOYED_REPO="$(${CDKD} state resources "${STACK}" --state-bucket "${STATE_BUCKET}" --json 2>/dev/null \
      | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);for(const r of j){if(r.resourceType==="AWS::ECR::Repository"){console.log(r.physicalId);process.exit(0)}}}catch(e){}process.exit(1)})' 2>/dev/null)"
  fi
  if [ -n "${DEPLOYED_REPO}" ]; then
    IMAGE_IDS_JSON="$(aws ecr list-images --repository-name "${DEPLOYED_REPO}" --region "${REGION}" --query 'imageIds' --output json 2>/dev/null || echo '[]')"
    if [ "${IMAGE_IDS_JSON}" != "[]" ] && [ -n "${IMAGE_IDS_JSON}" ]; then
      aws ecr batch-delete-image --repository-name "${DEPLOYED_REPO}" --region "${REGION}" --image-ids "${IMAGE_IDS_JSON}" >/dev/null 2>&1 || true
    fi
  fi

  ${CDKD} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1 | tail -5 || true
  # PIPESTATUS[0], NOT `$?` (issue #2225). The pipe to `tail` is what hides the
  # destroy's failure in the first place, so `$?` here would report tail's
  # status -- reproducing the bug inside its own fix. Measured on bash 3.2 and
  # 5.x: the trailing `|| true` does NOT clobber PIPESTATUS, so the house
  # belt-and-braces form is kept. This capture must stay on the line
  # IMMEDIATELY after the pipeline; any command in between overwrites
  # PIPESTATUS. `tests/unit/scripts/integ-s3-versions-harness.test.ts` enforces
  # both the capture and its adjacency.
  destroy_rc=${PIPESTATUS[0]}

  # State-version sweep (issue #2096), INSIDE cleanup on purpose. `cleanup`
  # ends with `exit "${rc}"`, so calling it from the success path terminates
  # the script -- an earlier revision of this arm put the sweep after an
  # explicit `cleanup` call and the sweep never ran, which the first real-AWS
  # run of this arm is what revealed. Here it runs on EVERY exit path, which is
  # also the right scope: a FAILED run seeds state too.
  #
  # Mode matters, and the MODE FOLLOWS THE DESTROY, not this script's status
  # (issue #2225). `all` is correct only once the stack is gone for good. A run
  # whose assertions ALL PASSED and whose destroy then FAILED has `rc` 0 with
  # resources still standing, so gating on `rc` alone would take the `all`
  # branch and delete the very state.json a later `cdkd state destroy` needs to
  # clean them up -- orphan resources with no state record, which is exactly
  # the hazard the mode comment in ../s3-versions.sh warns about. Both statuses
  # must be zero; otherwise purge only NONCURRENT versions (where a seeded
  # plaintext lives) and do not assert.
  if [ "${rc}" -eq 0 ] && [ "${destroy_rc}" -eq 0 ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
    s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "local-run-task-from-state state teardown"
  else
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent || true
  fi

  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy ${STACK}"
${CDKD} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 2b: reading deployed ECR repository name from cdkd state"
DEPLOYED_REPO="$(${CDKD} state resources "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);for(const r of j){if(r.resourceType==="AWS::ECR::Repository"){console.log(r.physicalId);process.exit(0)}}process.exit(1)})')"
echo "[verify]   deployed repo: ${DEPLOYED_REPO}"
[ -n "${DEPLOYED_REPO}" ] || { echo "[verify] FAIL: could not read deployed repo name from state"; exit 1; }

REPO_URI="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com/${DEPLOYED_REPO}"

echo "[verify] step 3: tag + push nginx into ${REPO_URI}:latest"
aws ecr get-login-password --region "${REGION}" \
  | docker login --username AWS --password-stdin "${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com" >/dev/null
docker tag "${NGINX_IMAGE}" "${REPO_URI}:latest"
docker push "${REPO_URI}:latest"

# Helper: run-task + curl + per-task cleanup for one TaskDef path.
# Used twice — once for the Fn::Sub fixture (NginxTaskDef:18082), once
# for the Fn::Join fixture (NginxTaskDefL2:18083). Both share the same
# deployed ECR repository + pushed `:latest` image — only the resolver
# path differs.
run_and_curl_task() {
  local task_path="$1"
  local host_port="$2"
  local shape_label="$3"

  echo "[verify] cdkd local run-task --from-state ${task_path} (shape: ${shape_label})"
  ${CDKD} local run-task "${task_path}" --cluster "${TASK_CLUSTER}" \
    --from-state \
    --detach \
    --no-pull \
    --container-host 127.0.0.1 \
    --state-bucket "${STATE_BUCKET}"

  echo "[verify]   curl http://127.0.0.1:${host_port}/ (allow ~5s for nginx to listen)"
  sleep 5
  local http_code
  http_code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${host_port}/" || true)
  echo "[verify]   HTTP code: ${http_code}"
  if [ "${http_code}" != "200" ]; then
    echo "[verify] FAIL (${shape_label}): expected 200, got ${http_code}"
    exit 1
  fi

  # Tear down THIS task's containers + network before moving on so the
  # next task can claim the 169.254.170.0/24 subnet.
  echo "[verify]   tearing down ${shape_label} task containers + network"
  stop_fixture_task
}

echo "[verify] step 4a: Tier 2 via Fn::Sub shape (L1 CfnTaskDefinition)"
run_and_curl_task "${TASK_PATH_SUB}" "${HOST_PORT_SUB}" "Fn::Sub"

echo "[verify] step 4b: Tier 2 via Fn::Join shape (L2 ContainerImage.fromEcrRepository)"
run_and_curl_task "${TASK_PATH_JOIN}" "${HOST_PORT_JOIN}" "Fn::Join"

# ─── Issue #1855: pull through a NON-PLAIN registry host ──────────────
#
# The two arms above pass `--no-pull`, so `pullEcrImage` only probes the local
# cache and never reaches `ecrLogin`. These run WITHOUT it, so cdkd itself does
# `docker login` + `docker pull`. `GetAuthorizationToken` reports the PLAIN host
# as `proxyEndpoint`; before the fix the login went there while the pull went
# to the dual-stack / FIPS host, and docker -- whose credential store is keyed
# on the hostname verbatim -- sent no credentials (`no basic auth credentials`).
#
# Each arm gets a FRESH `DOCKER_CONFIG` with no `credsStore`, no leftover auth
# from step 3's plain-host login and no host credential helper, so the only
# credentials docker holds are the ones cdkd's own login writes. That is what
# makes the arm discriminate: with the operator's real config a stale entry for
# the pull host would authenticate the pull regardless.
#
# The seed is NOT `{}`: docker falls back to a DETECTED platform store
# (`osxkeychain` on macOS) for a config holding no auth at all, which would put
# the token in the operator's keychain, outliving this run. One placeholder
# `auths` entry (an unresolvable `.invalid` name) keeps it in this file, which
# cleanup deletes; the check after the run asserts that is where it landed.
#
# That fresh config also carries no `currentContext`, so a docker call made
# under it talks to the `default` context (`/var/run/docker.sock`) while every
# other call talks to the operator's current one. On a host with no default
# socket (Docker Desktop's `~/.docker/run/docker.sock`, colima) the arm reds
# with "docker daemon is not reachable". Pin the daemon once, from the current
# context, unless the operator already did -- local-start-service does the same.
if [[ -z "${DOCKER_HOST:-}" ]]; then
  DOCKER_HOST="$(docker context inspect -f '{{.Endpoints.docker.Host}}')"
  export DOCKER_HOST
  echo "[verify] pinned DOCKER_HOST=${DOCKER_HOST} from the current docker context"
fi
run_pull_and_curl_task() {
  local task_path="$1"
  local host_port="$2"
  local pull_host="$3"
  local label="$4"

  rm -rf "${PULL_DOCKER_CONFIG}"
  PULL_DOCKER_CONFIG="$(mktemp -d)"
  printf '{"auths":{"cdkd-verify.invalid":{}}}\n' >"${PULL_DOCKER_CONFIG}/config.json"
  # The pull must reach the registry, not a local tag left by an earlier arm.
  docker image rm -f "${pull_host}/${DEPLOYED_REPO}:latest" >/dev/null 2>&1 || true

  echo "[verify] cdkd local run-task --from-state ${task_path} (${label}, pulls ${pull_host})"
  local run_out
  if ! run_out="$(DOCKER_CONFIG="${PULL_DOCKER_CONFIG}" ${CDKD} local run-task "${task_path}" --cluster "${TASK_CLUSTER}" \
    --from-state \
    --detach \
    --container-host 127.0.0.1 \
    --state-bucket "${STATE_BUCKET}" 2>&1)"; then
    echo "${run_out}"
    echo "[verify] FAIL (${label}): run-task exited non-zero pulling through ${pull_host}"
    exit 1
  fi
  echo "${run_out}"

  # The login must have been issued against the PULL host, and its token must
  # sit in THIS file: an exact key match (docker stores the host with or without
  # `https://`), a non-empty `auth`, no `credsStore` diverting it elsewhere, and
  # -- the sentinel -- nothing stored for the PLAIN host, which would mean the
  # login went there and something else authenticated the pull.
  if ! node -e '
    const [file, pullHost, plainHost] = process.argv.slice(1);
    const j = require(file);
    const auths = j.auths || {};
    const entry = (h) => auths[h] || auths["https://" + h];
    const problems = [];
    if ("credsStore" in j) problems.push("credsStore=" + j.credsStore);
    if (!(entry(pullHost) && entry(pullHost).auth)) problems.push("no stored token for " + pullHost);
    if (entry(plainHost)) problems.push("an entry for the PLAIN host " + plainHost);
    if (problems.length) {
      console.log(problems.join("; ") + " -- keys: " + JSON.stringify(Object.keys(auths)));
      process.exit(1);
    }
  ' "${PULL_DOCKER_CONFIG}/config.json" "${pull_host}" "${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"; then
    echo "[verify] FAIL (${label}): the docker login did not store its token for ${pull_host} in the arm's config"
    exit 1
  fi

  echo "[verify]   curl http://127.0.0.1:${host_port}/ (allow ~5s for nginx to listen)"
  sleep 5
  local http_code
  http_code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${host_port}/" || true)
  echo "[verify]   HTTP code: ${http_code}"
  if [ "${http_code}" != "200" ]; then
    echo "[verify] FAIL (${label}): expected 200, got ${http_code}"
    exit 1
  fi

  stop_fixture_task
  docker image rm -f "${pull_host}/${DEPLOYED_REPO}:latest" >/dev/null 2>&1 || true
  rm -rf "${PULL_DOCKER_CONFIG}"
  PULL_DOCKER_CONFIG=""
}

echo "[verify] step 4b-dualstack: ECR pull through the dual-stack host (issue #1855)"
run_pull_and_curl_task "${TASK_PATH_DUALSTACK}" "${HOST_PORT_DUALSTACK}" \
  "${ACCOUNT_ID}.dkr-ecr.${REGION}.on.aws" "dual-stack"

# AWS serves the FIPS registry endpoint in these six regions only.
case "${REGION}" in
  us-east-1 | us-east-2 | us-west-1 | us-west-2 | us-gov-east-1 | us-gov-west-1)
    echo "[verify] step 4b-fips: ECR pull through the FIPS host (issue #1855)"
    run_pull_and_curl_task "${TASK_PATH_FIPS}" "${HOST_PORT_FIPS}" \
      "${ACCOUNT_ID}.dkr.ecr-fips.${REGION}.amazonaws.com" "FIPS"
    ;;
  *)
    echo "[verify] step 4b-fips: SKIPPED -- ${REGION} has no FIPS ECR endpoint"
    ;;
esac

# ─── Issue #291: env vars + secret substitution via state ─────────────
#
# The EnvTaskDef container echoes 4 env vars + the length of the
# secret-derived DB_SECRET to stdout. cdkd's `--from-state` should:
#   - Substitute TABLE_NAME from the deployed DDB table's physicalId
#     (Ref against AWS::DynamoDB::Table = the table name).
#   - Substitute TABLE_ARN from state.attributes.Arn (Fn::GetAtt).
#   - Substitute ENDPOINT's Fn::Sub interpolation against the table name
#     and AWS::Region (pseudo parameter from sts:GetCallerIdentity).
#   - Substitute JOINED's Fn::Join over a Ref(MyTable) + literal.
#   - Resolve Secrets[].ValueFrom = `Ref: MySecret` to the deployed
#     secret ARN, then fetch the JSON value via SecretsManager and
#     inject the JSON blob as DB_SECRET (length > 0).
#
# We capture container output via `docker logs` (the EnvTaskDef
# container has no port; it prints + exits naturally). cdkd's local
# run-task waits for the essential container's exit, so a non-detach
# invocation blocks until the printer finishes.
echo "[verify] step 4c: Issue #291 — env vars + Ref secret via --from-state"
echo "[verify]   reading deployed DDB table name from cdkd state"
DEPLOYED_TABLE="$(${CDKD} state resources "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);for(const r of j){if(r.resourceType==="AWS::DynamoDB::Table"){console.log(r.physicalId);process.exit(0)}}process.exit(1)})')"
echo "[verify]   deployed table: ${DEPLOYED_TABLE}"
[ -n "${DEPLOYED_TABLE}" ] || { echo "[verify] FAIL: could not read deployed table name from state"; exit 1; }

# Run the env task in detached mode so the container ID is recorded for
# `docker logs` lookup; the printer exits within ~1s, then we read its
# captured stdout.
ENV_RUN_OUT="$(${CDKD} local run-task "${TASK_PATH_ENV}" --cluster "${TASK_CLUSTER}" \
  --from-state \
  --detach \
  --no-pull \
  --container-host 127.0.0.1 \
  --state-bucket "${STATE_BUCKET}" 2>&1)"
echo "${ENV_RUN_OUT}"

# Give the container time to print and exit (busybox echo + exit is
# basically instant, but the metadata sidecar may delay a beat).
sleep 3

ENV_CONTAINER_ID="$(docker ps -a --filter "name=cdkd-local-cdkd-local-run-task-from-state-env-fixture-printer-" --format '{{.ID}}' | head -n 1)"
[ -n "${ENV_CONTAINER_ID}" ] || { echo "[verify] FAIL: env-task container not found"; exit 1; }

ENV_LOGS="$(docker logs "${ENV_CONTAINER_ID}" 2>&1)"
echo "[verify]   env task container output:"
echo "${ENV_LOGS}" | sed 's/^/[verify]     /'

assert_in_logs() {
  local needle="$1"
  if ! grep -qF "${needle}" <<<"${ENV_LOGS}"; then
    echo "[verify] FAIL: expected '${needle}' in env-task container output"
    exit 1
  fi
}

assert_in_logs "TABLE_NAME=${DEPLOYED_TABLE}"
assert_in_logs "TABLE_ARN=arn:aws:dynamodb:${REGION}:${ACCOUNT_ID}:table/${DEPLOYED_TABLE}"
assert_in_logs "ENDPOINT=local-${REGION}-${DEPLOYED_TABLE}"
assert_in_logs "JOINED=${DEPLOYED_TABLE}|literal"
# Issue #6271: a Command element `Ref: MyTable` resolves against state. The
# pre-fix resolver dropped it, so the container printed an empty `CMD_ARG=`.
assert_in_logs "CMD_ARG=${DEPLOYED_TABLE}"
# The generated secret is JSON like {"user":"cdkd","password":"<16char>"}
# (~38-45 chars); assert a non-trivial DB_SECRET_LEN was injected. Cheap
# regex: at least two digits, i.e. >= 10 chars resolved.
if ! grep -qE 'DB_SECRET_LEN=[0-9]{2,}' <<<"${ENV_LOGS}"; then
  echo "[verify] FAIL: DB_SECRET was not resolved to a non-empty value"
  exit 1
fi

# Teardown the env task before moving on.
stop_fixture_task

# Assert the teardown actually swept — the reason the exited env-task container
# survived every run before this was that NOTHING checked afterwards. Mirrors
# local-run-task-awsvpc/verify.sh. `-a` is load-bearing: the env container
# prints and exits, so a running-only check passes while the orphan remains.
LEFTOVER_CONTAINERS=$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${LEFTOVER_CONTAINERS}" -ne 0 ]]; then
  echo "[verify] FAIL: ${LEFTOVER_CONTAINERS} container(s) still present after teardown"
  docker ps -a --filter "name=cdkd-local-"
  exit 1
fi
LEFTOVER_NETWORKS=$(docker network ls --filter "name=cdkd-local-task-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${LEFTOVER_NETWORKS}" -ne 0 ]]; then
  echo "[verify] FAIL: ${LEFTOVER_NETWORKS} network(s) still present after teardown"
  docker network ls --filter "name=cdkd-local-task-"
  exit 1
fi
echo "[verify]   teardown clean: 0 containers (incl. exited), 0 task networks"

# ─── Issue #6271: an unresolvable Command element refuses the run ─────
#
# Without a state source the `Ref: MyTable` element cannot resolve. cdkd used
# to drop it and run a different command; it must now refuse BEFORE any
# container starts, naming the container and the element index.
echo "[verify] step 4c-cmd: Issue #6271 — EnvTaskDef without --from-state refuses"
set +e
CMD_REFUSE_OUT="$(${CDKD} local run-task "${TASK_PATH_ENV}" --cluster "${TASK_CLUSTER}" \
  --detach \
  --no-pull \
  --container-host 127.0.0.1 2>&1)"
CMD_REFUSE_RC=$?
set -e
echo "${CMD_REFUSE_OUT}" | tail -8 | sed 's/^/[verify]     /'
if [ "${CMD_REFUSE_RC}" -eq 0 ]; then
  echo "[verify] FAIL: run-task without --from-state exited 0 with an unresolvable Command element"
  exit 1
fi
if ! grep -qF "Container 'printer' Command[4]" <<<"${CMD_REFUSE_OUT}"; then
  echo "[verify] FAIL: refusal did not name Container 'printer' Command[4]"
  exit 1
fi
CMD_REFUSE_CONTAINERS=$(docker ps -a --filter "name=cdkd-local-cdkd-local-run-task-from-state-env-fixture-printer-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${CMD_REFUSE_CONTAINERS}" -ne 0 ]]; then
  echo "[verify] FAIL: the refused run still started ${CMD_REFUSE_CONTAINERS} container(s)"
  exit 1
fi
echo "[verify]   refused before any container started"

# ─── Issue #3622: upper-cased AWS_REGION with NO --region ─────────────
#
# The handler folded only the flag, so the env spelling reached the SDK
# clients cdkd builds with no region (the `--from-state` S3 client among
# them), whose region the AWS SDK reads from AWS_REGION directly. The same
# env task runs again under an upper-cased AWS_REGION / AWS_DEFAULT_REGION and
# must resolve the same state-derived values, with `${AWS::Region}` canonical.
UPPER_REGION="$(printf '%s' "${REGION}" | tr '[:lower:]' '[:upper:]')"
[ "${UPPER_REGION}" != "${REGION}" ] || { echo "[verify] FAIL: region-case arm is vacuous for '${REGION}'"; exit 1; }
echo "[verify] step 4c-env: AWS_REGION=${UPPER_REGION} --from-state (no --region), issue #3622"
ENV_UPPER_OUT="$(AWS_REGION="${UPPER_REGION}" AWS_DEFAULT_REGION="${UPPER_REGION}" \
  ${CDKD} local run-task "${TASK_PATH_ENV}" --cluster "${TASK_CLUSTER}" \
  --from-state \
  --detach \
  --no-pull \
  --container-host 127.0.0.1 \
  --state-bucket "${STATE_BUCKET}" 2>&1)" || {
  echo "[verify] FAIL: run-task under AWS_REGION=${UPPER_REGION} exited non-zero:"
  echo "${ENV_UPPER_OUT}" | tail -20
  exit 1
}
echo "${ENV_UPPER_OUT}" | tail -5
sleep 3
ENV_CONTAINER_ID="$(docker ps -a --filter "name=cdkd-local-cdkd-local-run-task-from-state-env-fixture-printer-" --format '{{.ID}}' | head -n 1)"
[ -n "${ENV_CONTAINER_ID}" ] || { echo "[verify] FAIL: env-task container not found (upper-cased AWS_REGION run)"; exit 1; }
ENV_LOGS="$(docker logs "${ENV_CONTAINER_ID}" 2>&1)"
echo "${ENV_LOGS}" | sed 's/^/[verify]     /'
assert_in_logs "TABLE_NAME=${DEPLOYED_TABLE}"
assert_in_logs "TABLE_ARN=arn:aws:dynamodb:${REGION}:${ACCOUNT_ID}:table/${DEPLOYED_TABLE}"
assert_in_logs "ENDPOINT=local-${REGION}-${DEPLOYED_TABLE}"
if ! grep -qE 'DB_SECRET_LEN=[0-9]{2,}' <<<"${ENV_LOGS}"; then
  echo "[verify] FAIL: DB_SECRET was not resolved under AWS_REGION=${UPPER_REGION}"
  exit 1
fi
stop_fixture_task
echo "[verify]   upper-cased AWS_REGION resolved the same state-derived values"

# ─── Issue #8404: the secret is fetched in its ARN's region ─────────────
#
# The shell's default region differs from the stack's, and no --region is
# passed (a CI role with another default region; AWS Emulator's `config`
# region copied into AWS_REGION). --stack-region finds the state record, so
# every state-derived value resolves; the Secrets entry's ARN names ${REGION},
# and cdkd's own GetSecretValue must go there, not to AWS_REGION, where the
# secret does not exist (ResourceNotFoundException before the fix).
case "${REGION}" in
  us-west-2) OTHER_REGION="eu-west-1" ;;
  *) OTHER_REGION="us-west-2" ;;
esac
echo "[verify] step 4c-xregion: AWS_REGION=${OTHER_REGION} --stack-region ${REGION} (no --region), issue #8404"
XREGION_OUT="$(AWS_REGION="${OTHER_REGION}" AWS_DEFAULT_REGION="${OTHER_REGION}" \
  ${CDKD} local run-task "${TASK_PATH_ENV}" --cluster "${TASK_CLUSTER}" \
  --from-state \
  --stack-region "${REGION}" \
  --detach \
  --no-pull \
  --container-host 127.0.0.1 \
  --state-bucket "${STATE_BUCKET}" 2>&1)" || {
  echo "[verify] FAIL: run-task under AWS_REGION=${OTHER_REGION} exited non-zero:"
  echo "${XREGION_OUT}" | tail -20
  exit 1
}
echo "${XREGION_OUT}" | tail -5
sleep 3
ENV_CONTAINER_ID="$(docker ps -a --filter "name=cdkd-local-cdkd-local-run-task-from-state-env-fixture-printer-" --format '{{.ID}}' | head -n 1)"
[ -n "${ENV_CONTAINER_ID}" ] || { echo "[verify] FAIL: env-task container not found (AWS_REGION=${OTHER_REGION} run)"; exit 1; }
ENV_LOGS="$(docker logs "${ENV_CONTAINER_ID}" 2>&1)"
echo "${ENV_LOGS}" | sed 's/^/[verify]     /'
assert_in_logs "TABLE_NAME=${DEPLOYED_TABLE}"
if ! grep -qE 'DB_SECRET_LEN=[0-9]{2,}' <<<"${ENV_LOGS}"; then
  echo "[verify] FAIL: DB_SECRET was not resolved under AWS_REGION=${OTHER_REGION} (issue #8404)"
  exit 1
fi
stop_fixture_task
echo "[verify]   the secret resolved in its ARN's region, not AWS_REGION's"

# --- Issue #2189: a `:json-key:` ref to a NON-JSON secret must refuse -----
#
# The refusal is the POINT of this arm, so the run is EXPECTED to exit
# non-zero and that non-zero rc is asserted as a positive marker. Reading
# only "the plaintext is absent" would be a confluence point: an arm that
# died before ever reaching the resolver satisfies it just as well.
#
# The premise is proved first, in its own step, so a green result cannot come
# from an arm that never reached the branch:
#   (a) the secret really is non-JSON (read back from AWS), and
#   (b) the run really did reach the json-key branch (the message names the
#       container, the env var and the requested key).
echo "[verify] step 4d: issue #2189 - :json-key: against a NON-JSON secret must refuse without echoing it"

PLAIN_SECRET_ARN="$(${CDKD} state resources "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);for(const r of j){if(r.resourceType==="AWS::SecretsManager::Secret"&&/PlainSecret/i.test(r.physicalId||"")){console.log(r.physicalId);process.exit(0)}}process.exit(1)})')"
[ -n "${PLAIN_SECRET_ARN}" ] || { echo "[verify] FAIL: could not read PlainSecret from state"; exit 1; }

# Premise (a): AWS holds exactly the non-JSON literal this arm assumes. If a
# future edit makes it valid JSON the branch stops being reachable and the
# whole arm silently stops testing anything - so fail loudly here instead.
LIVE_PLAIN="$(aws secretsmanager get-secret-value --secret-id "${PLAIN_SECRET_ARN}" \
  --region "${REGION}" --query SecretString --output text)"
if [ "${LIVE_PLAIN}" != "${PLAIN_SECRET_VALUE}" ]; then
  echo "[verify] FAIL: PlainSecret does not hold the expected fixture literal"
  exit 1
fi
if echo "${LIVE_PLAIN}" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{JSON.parse(d.trim());process.exit(0)}catch(e){process.exit(1)}})'; then
  echo "[verify] FAIL: PlainSecret parses as JSON - the #2189 branch is unreachable, this arm tests nothing"
  exit 1
fi
echo "[verify]   premise ok: PlainSecret is present and is NOT valid JSON"

set +e
JSONKEY_OUT="$(${CDKD} local run-task "${TASK_PATH_JSONKEY}" --cluster "${TASK_CLUSTER}" \
  --from-state \
  --no-pull \
  --container-host 127.0.0.1 \
  --state-bucket "${STATE_BUCKET}" 2>&1)"
JSONKEY_RC=$?
set -e

# Never echo ${JSONKEY_OUT} raw: if the fix regressed, printing it here would
# put the plaintext into the CI log this arm exists to keep it out of.
echo "[verify]   run-task exited rc=${JSONKEY_RC} (${#JSONKEY_OUT} bytes of output, withheld)"

# Positive marker 1: it REFUSED. A zero rc means resolution succeeded, which
# for a non-JSON secret under a json-key reference is itself the bug.
if [ "${JSONKEY_RC}" -eq 0 ]; then
  echo "[verify] FAIL: json-key against a non-JSON secret exited 0 - expected a refusal"
  exit 1
fi
if grep -qF "UNEXPECTED_RESOLUTION_SUCCEEDED" <<<"${JSONKEY_OUT}"; then
  echo "[verify] FAIL: the container ran - resolution did not refuse"
  exit 1
fi

# Positive marker 2: it refused for the RIGHT reason, in the json-key branch.
# Without these, any unrelated failure (bad credentials, missing state) would
# satisfy the absence assertions below.
# The last entry is the CONTIGUOUS message, not another loose token: each of
# the four tokens above occurs elsewhere (`not valid JSON` alone appears at
# eight other src sites), so only the whole phrase pins the message to THIS
# branch. It is byte-identical before and after the fix and the error path does
# no wrapping, so asserting it costs nothing and is strictly stronger.
for needle in "jsonkey" "DB_PASS" "password" "not valid JSON" \
  "secret DB_PASS specified json-key password but the secret value is not valid JSON"; do
  if ! grep -qF "${needle}" <<<"${JSONKEY_OUT}"; then
    # Plain single quotes: they are literal inside a double-quoted string. The
    # `'"'"'` idiom escapes a quote inside SINGLE quotes, and using it here
    # closed the double quoting and left ${needle} unquoted -- a needle holding
    # a glob character expanded against the cwd (measured).
    echo "[verify] FAIL: refusal message did not name '${needle}' - it did not reach the json-key branch"
    exit 1
  fi
done
echo "[verify]   refusal reached the json-key branch and named the container, env var and key"

# The actual issue #2189 assertion: no secret-derived text in the output.
if grep -qF "${PLAIN_SECRET_VALUE}" <<<"${JSONKEY_OUT}"; then
  echo "[verify] FAIL: the refusal echoed the WHOLE secret plaintext"
  exit 1
fi
if grep -qF "${PLAIN_SECRET_PREFIX}" <<<"${JSONKEY_OUT}"; then
  echo "[verify] FAIL: the refusal echoed the secret plaintext prefix (the #2189 leak)"
  exit 1
fi
echo "[verify]   no secret plaintext (whole or 10-char prefix) in the refusal output"

# Negative control: the ORDINARY secret path still resolves. Step 4c above
# already asserted DB_SECRET_LEN > 0 on the same run, so a refusal that fired
# on everything would have been caught there rather than here - this line
# records that the control exists and where it lives.
echo "[verify]   negative control: step 4c resolved MySecret normally on this same run"

# The refusal happens before any container starts (ecs-task-runner resolves
# secrets before createTaskNetwork and before any boot), so nothing should be
# left. COUNT FIRST, then sweep: an earlier revision swept and then counted,
# which cannot fail -- `docker rm -f` had already removed whatever it was
# supposed to detect.
JSONKEY_LEFTOVER=$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
JSONKEY_NET_LEFTOVER=$(docker network ls --filter "name=cdkd-local-task-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${JSONKEY_LEFTOVER}" -ne 0 ]]; then
  echo "[verify] FAIL: ${JSONKEY_LEFTOVER} container(s) left after the refusal arm"
  exit 1
fi
# Networks too, mirroring step 4c. This is not symmetry for its own sake: the
# arm's premise is that the refusal fires BEFORE createTaskNetwork, so a
# surviving cdkd-local-task-* network is exactly the regression that would show
# the refusal had moved later in the path.
if [[ "${JSONKEY_NET_LEFTOVER}" -ne 0 ]]; then
  echo "[verify] FAIL: ${JSONKEY_NET_LEFTOVER} task network(s) left after the refusal arm"
  exit 1
fi

# ---------------------------------------------------------------------------
# Issue #4857: an STS failure on `--assume-task-role` is RENDERED, not relayed
# raw. Before the fix `assumeTaskRole` had no catch, so `formatError` printed
# the SDK error as `AccessDenied: User ... is not authorized ...` with no cdkd
# context. The role below does not exist, so STS answers with a MODELED
# AccessDenied, which the policy keeps: the operation prefix, AWS's diagnosis
# exactly once, and a `Caused by:` line naming only the operation.
# ---------------------------------------------------------------------------
echo "[verify] step 7: --assume-task-role naming a role that cannot be assumed (#4857)"
NOT_ASSUMABLE_ROLE="cdkd-4857-not-assumable"
NOT_ASSUMABLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${NOT_ASSUMABLE_ROLE}"
# The premise is NoSuchEntity specifically: a missing iam:GetRole grant would
# also fail the probe while saying nothing about whether the role exists.
GET_ROLE_ERR="$(aws iam get-role --role-name "${NOT_ASSUMABLE_ROLE}" 2>&1 >/dev/null || true)"
if ! grep -qF "NoSuchEntity" <<<"${GET_ROLE_ERR}"; then
  echo "[verify] FAIL: premise broken - role ${NOT_ASSUMABLE_ROLE} is not known to be absent: ${GET_ROLE_ERR:-it exists}"
  exit 1
fi
set +e
ASSUME_OUT="$(${CDKD} local run-task "${TASK_PATH_SUB}" --cluster "${TASK_CLUSTER}" \
  --from-state \
  --no-pull \
  --container-host 127.0.0.1 \
  --assume-task-role "${NOT_ASSUMABLE_ARN}" \
  --state-bucket "${STATE_BUCKET}" 2>&1)"
ASSUME_RC=$?
set -e
echo "${ASSUME_OUT}" | tail -5
if [ "${ASSUME_RC}" -eq 0 ]; then
  echo "[verify] FAIL: run-task with a non-assumable --assume-task-role exited 0"
  exit 1
fi
for needle in "--assume-task-role: STS AssumeRole(${NOT_ASSUMABLE_ARN}) failed: AccessDenied: " \
  "Caused by: STS AssumeRole failed"; do
  if ! grep -qF -- "${needle}" <<<"${ASSUME_OUT}"; then
    echo "[verify] FAIL: the refusal did not carry '${needle}'"
    exit 1
  fi
done
DIAGNOSIS_COUNT=$(echo "${ASSUME_OUT}" | grep -cF "is not authorized to perform" || true)
if [ "${DIAGNOSIS_COUNT}" -ne 1 ]; then
  echo "[verify] FAIL: AWS's diagnosis printed ${DIAGNOSIS_COUNT} times, expected exactly once"
  exit 1
fi
if grep -qF "message withheld" <<<"${ASSUME_OUT}"; then
  echo "[verify] FAIL: a modeled AccessDenied was withheld - it is the diagnosis and must print"
  exit 1
fi
# The refusal fires before any container or task network exists.
ASSUME_LEFTOVER=$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
ASSUME_NET_LEFTOVER=$(docker network ls --filter "name=cdkd-local-task-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${ASSUME_LEFTOVER}" -ne 0 || "${ASSUME_NET_LEFTOVER}" -ne 0 ]]; then
  echo "[verify] FAIL: ${ASSUME_LEFTOVER} container(s) / ${ASSUME_NET_LEFTOVER} network(s) left after the refusal arm"
  exit 1
fi
echo "[verify]   the AssumeRole failure rendered with its operation, AWS's diagnosis once, and an operation-only Caused by line"

# ---------------------------------------------------------------------------
# Issue #5756: a Secrets entry whose key `--env-vars` gives is NOT fetched.
# JsonKeyTaskDef's DB_PASS is the json-key reference step 4d proved refuses
# when fetched. With `--env-vars` giving DB_PASS, the fetch must be skipped, so
# the task RUNS and the container sees the override. Before the fix the fetch
# ran anyway and the run refused exactly as in step 4d.
# ---------------------------------------------------------------------------
echo "[verify] step 8: --env-vars giving a Secrets key skips its fetch (#5756)"
ENV_VARS_5756="$(mktemp)"
printf '%s\n' '{"jsonkey":{"DB_PASS":"cdkd5756-override-value"}}' >"${ENV_VARS_5756}"
set +e
SKIP_OUT="$(${CDKD} local run-task "${TASK_PATH_JSONKEY}" --cluster "${TASK_CLUSTER}" \
  --from-state \
  --detach \
  --no-pull \
  --container-host 127.0.0.1 \
  --env-vars "${ENV_VARS_5756}" \
  --state-bucket "${STATE_BUCKET}" 2>&1)"
SKIP_RC=$?
set -e
rm -f "${ENV_VARS_5756}"
echo "${SKIP_OUT}" | tail -5
if [ "${SKIP_RC}" -ne 0 ]; then
  echo "[verify] FAIL: run-task with --env-vars giving DB_PASS exited rc=${SKIP_RC}; the secret was still fetched"
  exit 1
fi
if grep -qF "not valid JSON" <<<"${SKIP_OUT}"; then
  echo "[verify] FAIL: the json-key refusal fired - the overridden secret was fetched"
  exit 1
fi
sleep 3
SKIP_CONTAINER_ID="$(docker ps -a --filter "name=cdkd-local-cdkd-local-run-task-from-state-jsonkey-fixture-jsonkey-" --format '{{.ID}}' | head -n 1)"
[ -n "${SKIP_CONTAINER_ID}" ] || { echo "[verify] FAIL: jsonkey container not found after the --env-vars run"; exit 1; }
SKIP_LOGS="$(docker logs "${SKIP_CONTAINER_ID}" 2>&1)"
echo "${SKIP_LOGS}" | sed 's/^/[verify]     /'
if ! grep -qxF "DB_PASS_VALUE=cdkd5756-override-value" <<<"${SKIP_LOGS}"; then
  echo "[verify] FAIL: the container did not receive the --env-vars value for DB_PASS"
  exit 1
fi
# That the override value of a declared secret stays off the `docker run`
# argv is guarded by the unit suite (ecs-task-runner-runner.test.ts, #5756):
# `docker inspect` shows the container's own args, never the CLI's argv.
stop_fixture_task
echo "[verify]   the overridden secret was not fetched and the container got the --env-vars value"

# ---------------------------------------------------------------------------
# Issue #5763: `--assume-task-role` credentials reach an SDK in the container.
# Before the fix the containers got AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=
# /role/<arn>, which the sidecar answers 404, so `sts get-caller-identity`
# found no credentials. Now it is /creds and the container runs as the role.
# ---------------------------------------------------------------------------
echo "[verify] step 9: --assume-task-role serves the task role at /creds (#5763)"
ROLE_NAME_5763="$(${CDKD} state resources "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);for(const r of j){if(r.logicalId==="RoleTaskDefTaskRole"){console.log(r.physicalId);process.exit(0)}}process.exit(1)})')"
[ -n "${ROLE_NAME_5763}" ] || { echo "[verify] FAIL: could not read RoleTaskDefTaskRole from state"; exit 1; }
ROLE_ARN_5763="arn:aws:iam::${ACCOUNT_ID}:role/${ROLE_NAME_5763}"
# IAM trust propagation is eventually consistent: wait until the caller can
# assume the role, so a red below is the container's, not IAM's.
PROPAGATED_5763=0
for _ in $(seq 1 20); do
  if aws sts assume-role --role-arn "${ROLE_ARN_5763}" --role-session-name cdkd-5763-probe \
    --duration-seconds 900 --query 'AssumedRoleUser.Arn' --output text >/dev/null 2>&1; then
    PROPAGATED_5763=1
    break
  fi
  sleep 3
done
[ "${PROPAGATED_5763}" -eq 1 ] || { echo "[verify] FAIL: sts:AssumeRole into ${ROLE_ARN_5763} did not succeed within 60s"; exit 1; }
set +e
ROLE_OUT="$(${CDKD} local run-task "${TASK_PATH_ROLE}" --cluster "${TASK_CLUSTER}" \
  --from-state \
  --detach \
  --no-pull \
  --container-host 127.0.0.1 \
  --assume-task-role "${ROLE_ARN_5763}" \
  --state-bucket "${STATE_BUCKET}" 2>&1)"
ROLE_RC=$?
set -e
echo "${ROLE_OUT}" | tail -5
[ "${ROLE_RC}" -eq 0 ] || { echo "[verify] FAIL: run-task --assume-task-role exited rc=${ROLE_RC}"; exit 1; }
ROLE_CONTAINER_ID="$(docker ps -a --filter "name=cdkd-local-cdkd-local-run-task-from-state-role-fixture-identity-" --format '{{.ID}}' | head -n 1)"
[ -n "${ROLE_CONTAINER_ID}" ] || { echo "[verify] FAIL: identity container not found"; exit 1; }
ROLE_LOGS=""
for _ in $(seq 1 30); do
  ROLE_LOGS="$(docker logs "${ROLE_CONTAINER_ID}" 2>&1)"
  grep -q '^CALLER=' <<<"${ROLE_LOGS}" && break
  sleep 2
done
echo "${ROLE_LOGS}" | sed 's/^/[verify]     /'
if ! grep -qxF "RELATIVE_URI=/creds" <<<"${ROLE_LOGS}"; then
  echo "[verify] FAIL: the container's AWS_CONTAINER_CREDENTIALS_RELATIVE_URI is not /creds"
  exit 1
fi
if ! grep -qF "CALLER=arn:aws:sts::${ACCOUNT_ID}:assumed-role/${ROLE_NAME_5763}/" <<<"${ROLE_LOGS}"; then
  echo "[verify] FAIL: sts get-caller-identity in the container did not run as the task role"
  exit 1
fi
stop_fixture_task
echo "[verify]   the container ran as the task role through the sidecar's /creds route"

# ---------------------------------------------------------------------------
# Issue #6189: the BARE `--assume-task-role` with `--from-state` assumes the
# deployed role. RoleTaskDefTaskRole has no roleName, so it is deployed as
# `<Stack>-RoleTaskDefTaskRole-<suffix>`. Before the fix the bare flag asked
# STS for `role/RoleTaskDefTaskRole`, which does not exist, and the run failed
# with AccessDenied before any container started.
# ---------------------------------------------------------------------------
echo "[verify] step 9b: bare --assume-task-role --from-state assumes the deployed role (#6189)"
set +e
BARE_OUT="$(${CDKD} local run-task "${TASK_PATH_ROLE}" --cluster "${TASK_CLUSTER}" \
  --from-state \
  --detach \
  --no-pull \
  --container-host 127.0.0.1 \
  --assume-task-role \
  --state-bucket "${STATE_BUCKET}" 2>&1)"
BARE_RC=$?
set -e
echo "${BARE_OUT}" | tail -5
[ "${BARE_RC}" -eq 0 ] || { echo "[verify] FAIL: bare --assume-task-role --from-state exited rc=${BARE_RC} (#6189)"; exit 1; }
if grep -qF "assumes a role named" <<<"${BARE_OUT}"; then
  echo "[verify] FAIL: bare --assume-task-role warned that it fell back to the logical id under --from-state (#6189)"
  exit 1
fi
BARE_CONTAINER_ID="$(docker ps -a --filter "name=cdkd-local-cdkd-local-run-task-from-state-role-fixture-identity-" --format '{{.ID}}' | head -n 1)"
[ -n "${BARE_CONTAINER_ID}" ] || { echo "[verify] FAIL: identity container not found (#6189)"; exit 1; }
BARE_LOGS=""
for _ in $(seq 1 30); do
  BARE_LOGS="$(docker logs "${BARE_CONTAINER_ID}" 2>&1)"
  grep -q '^CALLER=' <<<"${BARE_LOGS}" && break
  sleep 2
done
echo "${BARE_LOGS}" | sed 's/^/[verify]     /'
if ! grep -qF "CALLER=arn:aws:sts::${ACCOUNT_ID}:assumed-role/${ROLE_NAME_5763}/" <<<"${BARE_LOGS}"; then
  echo "[verify] FAIL: the bare --assume-task-role container did not run as the deployed task role (#6189)"
  exit 1
fi
stop_fixture_task
echo "[verify]   the bare flag read the deployed role from state"

# ---------------------------------------------------------------------------
# Issue #5768: `--image-override` on `cdkd local run-task`. Without a state
# source, NginxTaskDefL2's image (ContainerImage.fromEcrRepository on the
# same-stack MyRepo) has no URI to pull.
#   10a: uncovered, the run REFUSES before any container or network exists,
#        naming the repository and --image-override.
#   10b: covered by --image-override + --image-context, the task RUNS a local
#        build whose COPY reaches outside the Dockerfile's directory, and
#        serves the marker the build baked in.
# Before the fix 10a's message did not name --image-override and 10b failed
# on `unknown option '--image-override'`.
# ---------------------------------------------------------------------------
echo "[verify] step 10a: an uncovered same-stack ECR image refuses before boot (#5768)"
set +e
UNCOVERED_OUT="$(${CDKD} local run-task "${TASK_PATH_JOIN}" --cluster "${TASK_CLUSTER}" \
  --no-pull \
  --no-interactive-overrides \
  --container-host 127.0.0.1 2>&1)"
UNCOVERED_RC=$?
set -e
echo "${UNCOVERED_OUT}" | tail -3
if [ "${UNCOVERED_RC}" -eq 0 ]; then
  echo "[verify] FAIL: run-task with an uncovered same-stack ECR image exited 0"
  exit 1
fi
for needle in "references same-stack ECR repository 'MyRepo' via Fn::Join" \
  "or pass --image-override to build it from a local Dockerfile"; do
  if ! grep -qF -- "${needle}" <<<"${UNCOVERED_OUT}"; then
    echo "[verify] FAIL: the refusal did not carry '${needle}'"
    exit 1
  fi
done
UNCOVERED_LEFTOVER=$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
UNCOVERED_NET_LEFTOVER=$(docker network ls --filter "name=cdkd-local-task-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${UNCOVERED_LEFTOVER}" -ne 0 || "${UNCOVERED_NET_LEFTOVER}" -ne 0 ]]; then
  echo "[verify] FAIL: ${UNCOVERED_LEFTOVER} container(s) / ${UNCOVERED_NET_LEFTOVER} network(s) left after the refusal"
  exit 1
fi
echo "[verify]   refused before boot, naming the repository and --image-override"

echo "[verify] step 10b: --image-override + --image-context build and run it locally (#5768)"
OVERRIDE_APP="${TEST_DIR}/override-app"
OVERRIDE_MARKER="$(tr -d '\n' <"${OVERRIDE_APP}/shared/index.html")"
[ -n "${OVERRIDE_MARKER}" ] || { echo "[verify] FAIL: override-app/shared/index.html is empty"; exit 1; }
${CDKD} local run-task "${TASK_PATH_JOIN}" --cluster "${TASK_CLUSTER}" \
  --detach \
  --no-pull \
  --no-interactive-overrides \
  --container-host 127.0.0.1 \
  --image-override "${TASK_PATH_JOIN}=${OVERRIDE_APP}/apps/web/Dockerfile" \
  --image-context "${OVERRIDE_APP}"
sleep 5
OVERRIDE_BODY="$(curl -s "http://127.0.0.1:${HOST_PORT_JOIN}/" || true)"
echo "[verify]   body: ${OVERRIDE_BODY}"
OVERRIDE_IMAGE_COUNT=$(docker images --format '{{.Repository}}' | grep -c "^${OVERRIDE_IMAGE_PREFIX}" || true)
stop_fixture_task
sweep_override_images
if [ "${OVERRIDE_IMAGE_COUNT}" -lt 1 ]; then
  echo "[verify] FAIL: no ${OVERRIDE_IMAGE_PREFIX}* image was built - the sweep prefix no longer matches the tag"
  exit 1
fi
if [ "${OVERRIDE_BODY}" != "${OVERRIDE_MARKER}" ]; then
  echo "[verify] FAIL: the task did not serve the --image-override build (want '${OVERRIDE_MARKER}')"
  exit 1
fi
echo "[verify]   the task ran the local build, its context set by --image-context"

# ---------------------------------------------------------------------------
# Issue #8418: WITH --from-state, a same-stack repository the deployed state
# has no record of (`-c cdkd8418Undeployed=true` adds UndeployedRepo and its
# task to the synth only; the deploy never saw them).
#   10c: uncovered, the run refuses before boot with the resolver's message.
#   10d: covered by --image-override, the task RUNS the local build.
# Before the fix 10d refused with the resolver's Fn::Join message before the
# override applied. Since cdk-local 0.173.2 the refusal names the missing
# record rather than an unsupported Fn::Join shape (go-to-k/cdk-local#1067).
# ---------------------------------------------------------------------------
TASK_PATH_UNDEPLOYED="${STACK}/UndeployedRepoTaskDef"
HOST_PORT_UNDEPLOYED=18086
echo "[verify] step 10c: --from-state, repository absent from state, no override: refuses before boot (#8418)"
set +e
UNDEPLOYED_OUT="$(${CDKD} local run-task "${TASK_PATH_UNDEPLOYED}" --cluster "${TASK_CLUSTER}" \
  -c cdkd8418Undeployed=true \
  --from-state \
  --state-bucket "${STATE_BUCKET}" \
  --no-pull \
  --no-interactive-overrides \
  --container-host 127.0.0.1 2>&1)"
UNDEPLOYED_RC=$?
set -e
echo "${UNDEPLOYED_OUT}" | tail -3
if [ "${UNDEPLOYED_RC}" -eq 0 ]; then
  echo "[verify] FAIL: run-task with an uncovered, undeployed same-stack repository exited 0"
  exit 1
fi
if ! grep -qF -- "Container 'web' in task 'UndeployedRepoTaskDef' references same-stack ECR repository 'UndeployedRepo' via Fn::Join" <<<"${UNDEPLOYED_OUT}"; then
  echo "[verify] FAIL: the refusal did not name the same-stack repository"
  exit 1
fi
if ! grep -qF -- "The loaded stack state has no record of the repository" <<<"${UNDEPLOYED_OUT}"; then
  echo "[verify] FAIL: the refusal did not name the missing state record"
  exit 1
fi
UNDEPLOYED_LEFTOVER=$(docker ps -a --filter "name=cdkd-local-" --format '{{.ID}}' | wc -l | tr -d ' ')
UNDEPLOYED_NET_LEFTOVER=$(docker network ls --filter "name=cdkd-local-task-" --format '{{.ID}}' | wc -l | tr -d ' ')
if [[ "${UNDEPLOYED_LEFTOVER}" -ne 0 || "${UNDEPLOYED_NET_LEFTOVER}" -ne 0 ]]; then
  echo "[verify] FAIL: ${UNDEPLOYED_LEFTOVER} container(s) / ${UNDEPLOYED_NET_LEFTOVER} network(s) left after the refusal"
  exit 1
fi
echo "[verify]   refused before boot with the resolver's message"

echo "[verify] step 10d: --from-state + --image-override run it although the state lacks the repository (#8418)"
UNDEPLOYED_RUN_RC=0
${CDKD} local run-task "${TASK_PATH_UNDEPLOYED}" --cluster "${TASK_CLUSTER}" \
  -c cdkd8418Undeployed=true \
  --from-state \
  --state-bucket "${STATE_BUCKET}" \
  --detach \
  --no-pull \
  --no-interactive-overrides \
  --container-host 127.0.0.1 \
  --image-override "${TASK_PATH_UNDEPLOYED}=${OVERRIDE_APP}/apps/web/Dockerfile" \
  --image-context "${OVERRIDE_APP}" || UNDEPLOYED_RUN_RC=$?
if [ "${UNDEPLOYED_RUN_RC}" -ne 0 ]; then
  echo "[verify] FAIL: --image-override did not run the task (rc=${UNDEPLOYED_RUN_RC}); the original image was resolved first"
  exit 1
fi
sleep 5
UNDEPLOYED_BODY="$(curl -s "http://127.0.0.1:${HOST_PORT_UNDEPLOYED}/" || true)"
echo "[verify]   body: ${UNDEPLOYED_BODY}"
stop_fixture_task
sweep_override_images
if [ "${UNDEPLOYED_BODY}" != "${OVERRIDE_MARKER}" ]; then
  echo "[verify] FAIL: the task did not serve the --image-override build (want '${OVERRIDE_MARKER}')"
  exit 1
fi
echo "[verify]   the task ran the local build; its original image was never resolved"

# NOTE: no explicit `cleanup` call here. It ends with `exit "${rc}"`, so calling
# it would terminate the script before anything after it ran -- the trap is what
# invokes it, and the state-version sweep lives inside it.
echo ""
echo "[verify] All checks passed: --from-state substituted ECR Repository ref (Fn::Sub + Fn::Join), env-var / Ref-secret intrinsics (issue #291), the issue #2189 json-key refusal withheld the secret plaintext, the issue #4857 --assume-task-role failure rendered once with its operation, the issue #5756 --env-vars override skipped the secret fetch, the issue #5763 task role reached the container via /creds, the issue #5768 --image-override built and ran a same-stack ECR image locally (and its absence refused before boot), the issue #8418 --image-override ran a task whose same-stack repository the state lacks, and zero state versions survived - all against deployed cdkd state."
