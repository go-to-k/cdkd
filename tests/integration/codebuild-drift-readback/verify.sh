#!/bin/bash
# cdkd integration test: `cdkd drift` on an AWS::CodeBuild::Project's webhook
# (`Triggers`) and `Source.Auth` (go-to-k/cdkd#8510). Both were declared
# drift-unknown, so neither change below was reported before.
#
#   1 deploy                   a GITHUB source on a repository that does not
#                              exist, authenticated by an in-stack secret; no
#                              Triggers. Drift is clean.
#   2 webhook added out of band (`create-webhook --manual-creation`, which
#                              never calls GitHub): drift reports Triggers.Webhook,
#                              `drift --revert` deletes the webhook, drift clean.
#   3 Source.Auth swapped out of band to the stack's second secret: drift
#                              reports Source.Auth.Resource, `drift --revert`
#                              restores the first, drift clean.
#   4 destroy                  project and both secrets gone.
#
# Required env vars:
#   STATE_BUCKET - cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   - defaults to us-east-1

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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdCodeBuildDriftReadbackExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PROJECT_NAME="${STACK}-project"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
AUTH_SECRET_ARN=""
OTHER_SECRET_ARN=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  state_destroy_rc=1
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" \
      --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    state_destroy_rc=$?
  fi
  # The webhook is manual (no hook on GitHub); DeleteProject removes it too.
  aws codebuild delete-webhook --project-name "${PROJECT_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws codebuild delete-project --name "${PROJECT_NAME}" --region "${REGION}" >/dev/null 2>&1
  # The secrets are swept by the ids this run read from its own state.
  for arn in "${AUTH_SECRET_ARN}" "${OTHER_SECRET_ARN}"; do
    [ -n "${arn}" ] && aws secretsmanager delete-secret --secret-id "${arn}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${state_destroy_rc:-1}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} -- run 'vp run build' from repo root first" >&2
  exit 1
fi

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

project_json() {
  aws codebuild batch-get-projects --names "${PROJECT_NAME}" --region "${REGION}" --output json \
    | jq -c '.projects[0] // "FAIL-PROJECT-NOT-FOUND"'
}

# Sets DRIFT_RC and CB_PATHS (the drifted CodeBuild paths, sorted, comma-joined).
codebuild_drift() {
  local report
  DRIFT_RC=0
  report="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json)" || DRIFT_RC=$?
  if ! jq -e . >/dev/null 2>&1 <<<"${report}"; then
    echo "FAIL: cdkd drift exited ${DRIFT_RC} without a JSON report" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  fi
  CB_PATHS="$(jq -r --arg stack "${STACK}" '[.[] | select(.stack == $stack) | (.drifted // [])[]
    | select(.type == "AWS::CodeBuild::Project") | .changes[].path] | unique | join(",")' <<<"${report}")"
}

assert_codebuild_clean() { # usage: assert_codebuild_clean <when>
  codebuild_drift
  if [ "${DRIFT_RC}" -gt 1 ] || [ -n "${CB_PATHS}" ]; then
    echo "FAIL: CodeBuild drift $1: rc=${DRIFT_RC}, paths '${CB_PATHS}'" >&2
    exit 1
  fi
  echo "    ok: no CodeBuild drift $1"
}

revert() {
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --revert --yes
}

# --- Phase 1 -------------------------------------------------------------
echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
AUTH_SECRET_ARN="$(jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::SecretsManager::Secret")
  | select(.key | startswith("AuthSecret")) | .value.physicalId] | first // ""' <<<"${STATE}")"
OTHER_SECRET_ARN="$(jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::SecretsManager::Secret")
  | select(.key | startswith("OtherAuthSecret")) | .value.physicalId] | first // ""' <<<"${STATE}")"
for arn in "${AUTH_SECRET_ARN}" "${OTHER_SECRET_ARN}"; do
  case "${arn}" in
    arn:aws*:secretsmanager:*) ;;
    *) echo "FAIL: expected two secret ARNs in state, got '${AUTH_SECRET_ARN}' / '${OTHER_SECRET_ARN}'" >&2; exit 1 ;;
  esac
done
PROVISIONED_BY="$(jq -r '[.resources[] | select(.resourceType == "AWS::CodeBuild::Project")
  | .provisionedBy // "sdk"] | join(" ")' <<<"${STATE}")"
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: project provisionedBy='${PROVISIONED_BY}', expected sdk" >&2
  exit 1
fi
echo "    ok: provisionedBy = sdk"
LIVE_AUTH="$(project_json | jq -r '.source.auth.resource // ""')"
if [ "${LIVE_AUTH}" != "${AUTH_SECRET_ARN}" ]; then
  echo "FAIL: live Source.Auth is '${LIVE_AUTH}', expected the stack's AuthSecret" >&2
  exit 1
fi
if [ "$(project_json | jq -r '.webhook')" != "null" ]; then
  echo "FAIL: the project has a webhook right after the deploy" >&2
  exit 1
fi
assert_codebuild_clean "after the deploy"

# --- Phase 2 -------------------------------------------------------------
echo "==> Phase 2: a webhook added out of band is drift, and --revert deletes it"
# The answer carries the webhook's secret: discarded unread.
aws codebuild create-webhook --project-name "${PROJECT_NAME}" --region "${REGION}" \
  --manual-creation >/dev/null
if [ "$(project_json | jq -r '.webhook.status // ""')" = "" ]; then
  echo "FAIL: the out-of-band webhook is not on the project" >&2
  exit 1
fi
codebuild_drift
case ",${CB_PATHS}," in
  *,Triggers.Webhook,*) ;;
  *)
    echo "FAIL: drift after an out-of-band webhook: rc=${DRIFT_RC}, CodeBuild paths '${CB_PATHS}'," \
      "expected Triggers.Webhook (go-to-k/cdkd#8510)" >&2
    exit 1
    ;;
esac
if [ "${DRIFT_RC}" != "1" ] || [ -n "$(tr ',' '\n' <<<"${CB_PATHS}" | grep -v '^Triggers\.')" ]; then
  echo "FAIL: drift after an out-of-band webhook: rc=${DRIFT_RC}, CodeBuild paths '${CB_PATHS}' (only Triggers.* expected)" >&2
  exit 1
fi
echo "    ok: drift reports ${CB_PATHS}"
revert
if [ "$(project_json | jq -r '.webhook')" != "null" ]; then
  echo "FAIL: drift --revert left the out-of-band webhook (go-to-k/cdkd#8510)" >&2
  exit 1
fi
echo "    ok: --revert deleted the webhook"
assert_codebuild_clean "after the webhook revert"

# --- Phase 3 -------------------------------------------------------------
echo "==> Phase 3: Source.Auth swapped out of band is drift, and --revert restores it"
aws codebuild update-project --name "${PROJECT_NAME}" --region "${REGION}" \
  --source "$(project_json | jq -c --arg arn "${OTHER_SECRET_ARN}" '.source | .auth.resource = $arn')" >/dev/null
if [ "$(project_json | jq -r '.source.auth.resource')" != "${OTHER_SECRET_ARN}" ]; then
  echo "FAIL: the out-of-band Source.Auth swap did not land" >&2
  exit 1
fi
codebuild_drift
if [ "${DRIFT_RC}" != "1" ] || [ "${CB_PATHS}" != "Source.Auth.Resource" ]; then
  echo "FAIL: drift after the Source.Auth swap: rc=${DRIFT_RC}, CodeBuild paths '${CB_PATHS}'," \
    "expected rc=1 and Source.Auth.Resource (go-to-k/cdkd#8510)" >&2
  exit 1
fi
echo "    ok: drift reports Source.Auth.Resource"
revert
if [ "$(project_json | jq -r '.source.auth.resource')" != "${AUTH_SECRET_ARN}" ]; then
  echo "FAIL: drift --revert did not restore Source.Auth (go-to-k/cdkd#8510)" >&2
  exit 1
fi
echo "    ok: --revert restored Source.Auth"
assert_codebuild_clean "after the Source.Auth revert"

# --- Phase 4 -------------------------------------------------------------
echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
NOT_FOUND_COUNT="$(aws codebuild batch-get-projects --names "${PROJECT_NAME}" \
  --region "${REGION}" --query 'length(projectsNotFound)' --output text)"
if [ "${NOT_FOUND_COUNT}" != "1" ]; then
  echo "FAIL: CodeBuild project ${PROJECT_NAME} survived destroy (projectsNotFound=${NOT_FOUND_COUNT})" >&2
  exit 1
fi
# A force-deleted secret can answer describe-secret for a few seconds more.
for arn in "${AUTH_SECRET_ARN}" "${OTHER_SECRET_ARN}"; do
  gone=0
  for _ in $(seq 1 15); do
    if gone_probe aws secretsmanager describe-secret --secret-id "${arn}" --region "${REGION}"; then
      gone=1
      break
    fi
    sleep 2
  done
  [ "${gone}" = 1 ] || { echo "FAIL: secret ${arn} survived destroy" >&2; exit 1; }
done
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "PASS: drift reports and --revert restores a CodeBuild webhook and Source.Auth (go-to-k/cdkd#8510)"
