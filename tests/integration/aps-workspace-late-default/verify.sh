#!/usr/bin/env bash
set -euo pipefail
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

cd "$(dirname "$0")"
STACK="CdkdApsWorkspaceLateDefaultExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
ALIAS="${STACK}-ws"
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    # Also delete a workspace a failed create left out of state.
    for id in $(aws amp list-workspaces --alias "${ALIAS}" --region "${REGION}" \
      --query 'workspaces[].workspaceId' --output text 2>/dev/null); do
      [ "${id}" = None ] || aws amp delete-workspace --workspace-id "${id}" --region "${REGION}"
    done
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
live_windows() { # "<out-of-order window> <rule query offset> <status>" as AWS holds them
  aws amp describe-workspace-configuration --workspace-id "${WS_ID}" --region "${REGION}" --output text \
    --query 'join(`" "`, [to_string(workspaceConfiguration.outOfOrderTimeWindowInSeconds), to_string(workspaceConfiguration.ruleQueryOffsetInSeconds), workspaceConfiguration.status.statusCode])'
}
drift_line() { # "<drifted logical ids>|<1 if Ws compared clean>|<exit code>"
  local report rc=0
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || rc=$?
  jq -r --arg stack "${STACK}" --arg ws "${WS}" --arg rc "${rc}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" +
    (if ([$r[0].clean[] | select(.logicalId == $ws)] | length) == 1 then "1" else "0" end) + "|" + $rc end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}
expect_clean() { # label
  local got
  got=$(drift_line)
  [ "${got}" = "|1|0" ] || { echo "FAIL: $1: drift reported '${got}', expected '|1|0' (drifted|workspace clean|rc)" >&2; exit 1; }
  echo "    OK: $1"
}
wait_windows() { # expected "<a> <b> <status>", label
  local i got=""
  for i in $(seq 1 24); do
    got=$(live_windows) || return 1
    [ "${got}" = "$1" ] && return 0
    sleep 5
  done
  echo "FAIL: $2: AWS holds '${got}' after 120 s, expected '$1'" >&2
  exit 1
}

cleanup
CLEANED_UP=0

echo "==> Deploy the workspace"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
WS=$(state_json | jq -r --arg p "${STACK}/Ws" '.resources | to_entries[] | select(.value.constructPath == $p) | .key')
[ -n "${WS}" ] || { echo "FAIL: no Ws record in state" >&2; exit 1; }
[ "$(state_json | jq -r --arg id "${WS}" '.resources[$id].provisionedBy')" = "cc-api" ] ||
  { echo "FAIL: Ws is not Cloud Control-routed; this fixture measures the Cloud Control drift compare" >&2; exit 1; }
WS_ID=$(state_json | jq -r --arg id "${WS}" '.resources[$id].attributes.WorkspaceId')
CAPTURED=$(state_json | jq -r --arg id "${WS}" '.resources[$id].observedProperties.WorkspaceConfiguration | "\(.OutOfOrderTimeWindowInSeconds) \(.RuleQueryOffsetInSeconds)"')
[ "${CAPTURED}" = "0 0" ] ||
  { echo "FAIL: the baseline recorded '${CAPTURED}', not '0 0'; AWS applied its defaults before the capture and the #9273 arm exercises nothing" >&2; exit 1; }

echo "==> AWS applies its defaults after the create: drift stays clean (#9273)"
wait_windows "60 60 ACTIVE" "AWS default after the create"
expect_clean "drift clean once AWS applied 60"

echo "==> Change the out-of-order window out of band: drift reports it, --revert restores AWS default"
aws amp update-workspace-configuration --workspace-id "${WS_ID}" --out-of-order-time-window-in-seconds 120 \
  --region "${REGION}" >/dev/null
wait_windows "120 60 ACTIVE" "the out-of-band change"
got=$(drift_line)
[ "${got%%|*}" = "${WS}" ] || { echo "FAIL: drift reported '${got}', expected ${WS} drifted" >&2; exit 1; }
echo "    OK: drift reports the out-of-band change"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
wait_windows "60 60 ACTIVE" "drift --revert (#9273: sent the create's interim 0 back)"
echo "    OK: drift --revert restored 60"
expect_clean "drift clean after --revert"

echo "==> Destroy and verify the workspace and the state are gone"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "workspace ${WS_ID} still exists" aws amp describe-workspace --workspace-id "${WS_ID}" --region "${REGION}"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: AWS's own defaults on an APS workspace's undeclared settings are no drift, an out-of-band change reverts to them, clean destroy (#9273)"
