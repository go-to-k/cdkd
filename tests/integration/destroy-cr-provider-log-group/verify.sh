#!/usr/bin/env bash
# go-to-k/cdkd#7272: `cdkd destroy` of a CDK `cr.Provider` custom resource
# must not leave the framework's or the user handler's log group behind.
#
# The destroy's Delete invokes the framework function, which invokes the user
# `onEvent` handler; both functions log to a log group declared by name and
# are deleted, with their log groups, seconds later. Lambda delivers those
# invocations' logs a few seconds after they return and creates a deleted
# group again (measured: 3 of 4 deletes 1-3 s after an invoke came back), so
# without the fix a group can come back after a destroy that reported
# success. The race is not deterministic: a PASS without the fix is possible,
# a FAIL with it is a regression.
#
#   1. Deploy. Both log groups exist and the handler's Create logged into its
#      group (the premise: the handler writes there).
#   2. Destroy, 0 errors. Both functions and both log groups are gone, and
#      stay gone for 60 s (12 polls), past the late delivery.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail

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

STACK="CdkdDestroyCrProviderLogGroupExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
USER_FN="${STACK}-user"
FRAMEWORK_FN="${STACK}-framework"
USER_LOGS="/aws/lambda/${USER_FN}"
FRAMEWORK_LOGS="/aws/lambda/${FRAMEWORK_FN}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DESTROY_LOG="${TMPDIR:-/tmp}/cdkd-7272-destroy.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET is not set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found -- run 'vp run build' at the repo root first" >&2
  exit 1
fi

export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off

# How many log groups carry exactly this name (0 or 1). A failed listing fails
# the run: it must never read as "gone".
log_group_count() { # usage: log_group_count <name>
  aws logs describe-log-groups --region "${REGION}" --log-group-name-prefix "$1" \
    --query "length(logGroups[?logGroupName=='$1'])" --output text
}

CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then return 0; fi
  CLEANED_UP=1
  set +eu
  echo "==> Cleanup"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --region "${REGION}" --yes >/dev/null 2>&1
  for fn in "${USER_FN}" "${FRAMEWORK_FN}"; do
    aws lambda delete-function --region "${REGION}" --function-name "${fn}" >/dev/null 2>&1
  done
  # The log groups of this stack's functions only: the guard dominates the
  # sweep, accepting arm first, and refuses a widened (empty) scope.
  case "${STACK:-}" in
    CdkdDestroyCrProviderLogGroup?*)
      for group in $(aws logs describe-log-groups --region "${REGION}" \
        --log-group-name-prefix "/aws/lambda/${STACK}" \
        --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
        aws logs delete-log-group --region "${REGION}" --log-group-name "${group}" >/dev/null 2>&1
      done
      ;;
    *)
      echo "WARN: teardown sweep refused -- STACK '${STACK:-}' is not this fixture's" >&2
      ;;
  esac
  rm -f "${DESTROY_LOG}"
  set -euo pipefail
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

for group in "${USER_LOGS}" "${FRAMEWORK_LOGS}"; do
  if [ "$(log_group_count "${group}")" != "1" ]; then
    echo "FAIL: log group ${group} does not exist after the deploy" >&2
    exit 1
  fi
done
# The premise: the handler ran (the Create) and wrote into its declared group.
# Delivery lags the invoke, so poll.
LOGGED=""
for _ in $(seq 1 12); do
  EVENTS="$(aws logs filter-log-events --region "${REGION}" --log-group-name "${USER_LOGS}" \
    --filter-pattern '"cdkd-7272 Create"' --query 'length(events)' --output text)"
  if [ "${EVENTS}" != "0" ]; then LOGGED=1; break; fi
  sleep 5
done
if [ -z "${LOGGED}" ]; then
  echo "FAIL: the handler's Create never logged into ${USER_LOGS} -- the premise does not hold" >&2
  exit 1
fi
echo "    OK: both log groups exist, and the handler logs into ${USER_LOGS}"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force 2>&1 | tee "${DESTROY_LOG}"
if ! sed 's/\x1b\[[0-9;]*m//g' "${DESTROY_LOG}" | grep -q 'destroyed (.* 0 errors)'; then
  echo "FAIL: the destroy did not report 0 errors" >&2
  exit 1
fi
for fn in "${USER_FN}" "${FRAMEWORK_FN}"; do
  assert_gone "function ${fn} still exists after destroy" \
    aws lambda get-function --region "${REGION}" --function-name "${fn}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

# The load-bearing arm: past Lambda's late delivery, neither group came back.
for i in $(seq 1 12); do
  for group in "${USER_LOGS}" "${FRAMEWORK_LOGS}"; do
    if [ "$(log_group_count "${group}")" != "0" ]; then
      echo "FAIL: log group ${group} exists $((i * 5)) s after the destroy (re-created by the late log delivery, #7272)" >&2
      exit 1
    fi
  done
  sleep 5
done
echo "    OK: both functions, both log groups and the state file are gone, and stayed gone for 60 s"

trap - EXIT INT TERM
cleanup
echo "[verify] PASS — cr.Provider destroy leaves no log group behind (#7272)"
