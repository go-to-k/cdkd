#!/usr/bin/env bash
# verify.sh — cdkd's wait modes on a PlatformVersion V2 Bedrock AgentCore
# runtime.
#
# A V2 runtime stays CREATING / UPDATING for minutes, so the wait mode decides
# how long a deploy takes:
#   Phase 1 creates it with --no-wait: the deploy returns while the runtime is
#           still CREATING, and the runtime runs on V2. The script then polls
#           it to READY itself.
#   Phase 2 updates it (a new version) in the default mode: the deploy returns
#           only once the runtime is READY on the new version, minutes later.
#   Phase 3 updates it again with --no-wait (the deploy returns while it is
#           UPDATING), then destroys at once: the destroy prints its wait for
#           the UPDATING runtime before the delete, and the runtime and the
#           state file are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1
# Runtime: ~15 min.

set -euo pipefail

export AWS_PAGER=""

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

STACK="CdkdNoWaitAgentcoreRuntimeV2Example"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DESTROY_LOG=""

# The name lives in the stack file; read it rather than re-typing it.
RUNTIME_NAME="$(grep -oE "RUNTIME_NAME = '[A-Za-z0-9_]+'" lib/no-wait-agentcore-runtime-v2-stack.ts | grep -oE "'[^']+'" | tr -d "'" || true)"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DESTROY_LOG}"
  destroy_rc=0
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  # A runtime no state of this run holds, found by its exact name. AWS refuses
  # the delete while it is CREATING / UPDATING, so wait for it to settle first.
  # The name is a literal of the stack file; an empty one would match nothing
  # here, since the query compares equality.
  case "${RUNTIME_NAME}" in
    cdkdNoWaitV2?*)
      for rt in $(aws bedrock-agentcore-control list-agent-runtimes --region "${REGION}" \
        --query "agentRuntimes[?agentRuntimeName=='${RUNTIME_NAME}'].agentRuntimeId" --output text); do
        for _ in $(seq 1 180); do
          st="$(aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${rt}" \
            --region "${REGION}" --query status --output text 2>/dev/null)"
          case "${st}" in CREATING | UPDATING) sleep 10 ;; *) break ;; esac
        done
        aws bedrock-agentcore-control delete-agent-runtime --agent-runtime-id "${rt}" --region "${REGION}" >/dev/null 2>&1
      done
      ;;
    *)
      echo "    WARN: teardown sweep refused: runtime name '${RUNTIME_NAME}' is outside this fixture's scope" >&2
      ;;
  esac
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi
if [ -z "${RUNTIME_NAME}" ]; then
  echo "FAIL: could not read RUNTIME_NAME from the stack file" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
runtime_field() { # usage: runtime_field <query>
  aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${RUNTIME_ID}" \
    --region "${REGION}" --query "$1" --output text
}

# --- Phase 1: create with --no-wait -----------------------------------------
echo "==> Phase 1: deploy --no-wait (create)"
START=$(date +%s)
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --yes --no-wait
echo "    create --no-wait took $(($(date +%s) - START))s"

RUNTIME_ID="$(state_json | jq -r '.outputs.RuntimeId // empty')"
[ -n "${RUNTIME_ID}" ] || { echo "FAIL: no RuntimeId output" >&2; exit 1; }
RUNTIME_STATUS="$(runtime_field status)"
if [ "${RUNTIME_STATUS}" != "CREATING" ]; then
  echo "FAIL: runtime ${RUNTIME_ID} is '${RUNTIME_STATUS}' right after the --no-wait deploy, expected CREATING (the deploy waited)" >&2
  exit 1
fi
echo "    OK: the --no-wait deploy returned while runtime ${RUNTIME_ID} was CREATING"
PLATFORM="$(runtime_field platformVersion)"
[ "${PLATFORM}" = "V2" ] || { echo "FAIL: runtime ${RUNTIME_ID} runs on platform '${PLATFORM}', expected V2" >&2; exit 1; }
echo "    OK: runtime ${RUNTIME_ID} runs on V2"

for _ in $(seq 1 180); do
  RUNTIME_STATUS="$(runtime_field status)"
  [ "${RUNTIME_STATUS}" = "CREATING" ] || break
  sleep 10
done
[ "${RUNTIME_STATUS}" = "READY" ] || { echo "FAIL: runtime ${RUNTIME_ID} ended '${RUNTIME_STATUS}', not READY" >&2; exit 1; }
echo "    OK: runtime ${RUNTIME_ID} is READY $(($(date +%s) - START))s after the deploy started"
VERSION_1="$(runtime_field agentRuntimeVersion)"

# --- Phase 2: update in the default mode ------------------------------------
echo "==> Phase 2: deploy (update, default wait)"
START=$(date +%s)
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
UPDATE_SECONDS=$(($(date +%s) - START))
echo "    update with the default wait took ${UPDATE_SECONDS}s"
# A V2 update stays UPDATING for minutes (Phase 3 asserts it is still in
# flight when a --no-wait deploy returns), so a deploy that returned within a
# minute did not wait for it, whatever status the read below catches.
if [ "${UPDATE_SECONDS}" -lt 60 ]; then
  echo "FAIL: the default-mode update returned after ${UPDATE_SECONDS}s, too soon to have waited for a V2 runtime" >&2
  exit 1
fi
RUNTIME_STATUS="$(runtime_field status)"
[ "${RUNTIME_STATUS}" = "READY" ] || {
  echo "FAIL: runtime ${RUNTIME_ID} is '${RUNTIME_STATUS}' right after the default-mode deploy, expected READY" >&2
  exit 1
}
VERSION_2="$(runtime_field agentRuntimeVersion)"
if [ "${VERSION_2}" = "${VERSION_1}" ]; then
  echo "FAIL: the runtime is still on version ${VERSION_1}: the update minted no new version" >&2
  exit 1
fi
PLATFORM="$(runtime_field platformVersion)"
[ "${PLATFORM}" = "V2" ] || { echo "FAIL: runtime ${RUNTIME_ID} runs on platform '${PLATFORM}' after the update, expected V2" >&2; exit 1; }
echo "    OK: the default-mode deploy returned with runtime ${RUNTIME_ID} READY on version ${VERSION_2}, still V2"

# --- Phase 3: update with --no-wait, then destroy while UPDATING ------------
echo "==> Phase 3: deploy --no-wait (update), then destroy at once"
CDKD_TEST_UPDATE=phase3 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --yes --no-wait
RUNTIME_STATUS="$(runtime_field status)"
if [ "${RUNTIME_STATUS}" != "UPDATING" ]; then
  echo "FAIL: runtime ${RUNTIME_ID} is '${RUNTIME_STATUS}' right after the --no-wait update, expected UPDATING (the deploy waited)" >&2
  exit 1
fi
echo "    OK: the --no-wait update returned while runtime ${RUNTIME_ID} was UPDATING"

START=$(date +%s)
DESTROY_LOG="$(mktemp)"
if ! node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose \
  >"${DESTROY_LOG}" 2>&1; then
  cat "${DESTROY_LOG}" >&2
  echo "FAIL: the destroy of the UPDATING runtime failed" >&2
  exit 1
fi
echo "    destroy took $(($(date +%s) - START))s"
DESTROY_OUT="$(cat "${DESTROY_LOG}")"
rm -f "${DESTROY_LOG}"
# The destroy met the runtime still UPDATING and waited before its delete
# (AWS refuses the delete of an in-flight runtime). Sentinel: a line that
# speaks of waiting before the delete but no longer matches the full wording.
if ! grep -qE "Runtime ${RUNTIME_ID} is UPDATING; waiting before the delete" <<<"${DESTROY_OUT}"; then
  if grep -q "before the delete" <<<"${DESTROY_OUT}"; then
    echo "FAIL: the pre-delete wait line changed wording; update this fixture's pattern" >&2
  else
    echo "FAIL: the destroy never met runtime ${RUNTIME_ID} UPDATING (no pre-delete wait line)" >&2
  fi
  printf '%s\n' "${DESTROY_OUT}" | tail -40 >&2
  exit 1
fi
echo "    OK: the destroy waited for the UPDATING runtime before its delete"

# A runtime reads DELETING for a while after the delete; poll until it is gone.
RUNTIME_GONE=""
for _ in $(seq 1 60); do
  if gone_probe aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${RUNTIME_ID}" --region "${REGION}"; then
    RUNTIME_GONE="yes"
    break
  fi
  sleep 5
done
[ -n "${RUNTIME_GONE}" ] || { echo "FAIL: runtime ${RUNTIME_ID} still exists after destroy" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: runtime and state gone"

echo ""
echo "[verify] PASS — no-wait-agentcore-runtime-v2: a V2 runtime returned in flight under --no-wait, READY in the default mode, and destroyed while UPDATING"
