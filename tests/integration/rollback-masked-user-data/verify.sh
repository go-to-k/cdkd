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

STACK="CdkdRollbackMaskedUserDataExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

run_cdkd() { # usage: run_cdkd <command> [args...]; both streams, colours stripped, cdkd's status
  node "${LOCAL_DIST}" "$1" "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "${@:2}" 2>&1 \
    | sed $'s/\x1b\\[[0-9;]*m//g'
}
state_id() { # usage: state_id <logicalId>; the recorded physical id
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "$1" '.resources[$id].physicalId // empty'
}
live_user_data() { # usage: live_user_data <launch template id>; the latest version's, decoded
  aws ec2 describe-launch-template-versions --launch-template-id "$1" --versions '$Latest' --region "${REGION}" \
    --query 'LaunchTemplateVersions[0].LaunchTemplateData.UserData' --output text | base64 --decode
}
assert_equal() { # usage: assert_equal "<desc>" <expected> <actual>
  if [ "$3" != "$2" ]; then
    echo "FAIL: #9691: $1: got '$3', expected '$2'" >&2
    exit 1
  fi
}
fail_with_output() { # usage: fail_with_output "<desc>" "<output>"
  printf '%s\n' "$2" | sed 's/^/  /'
  echo "FAIL: #9691: $1 (output above)" >&2
  exit 1
}
script_text() { # usage: script_text <text> <token>
  printf '#!/bin/bash\necho %s\nexport TOKEN=%s' "$1" "$2"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ] \
    && aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes \
      || echo "    cleanup: 'state destroy ${STACK}' failed; its state file is kept" >&2
  fi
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

unset MASKED_UD_TOKEN MASKED_UD_TEXT MASKED_UD_FAIL

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy"
run_cdkd deploy --yes
PLAIN="$(state_id Plain)"
SCRIPT="$(state_id Script)"
if [ -z "${PLAIN}" ] || [ -z "${SCRIPT}" ]; then
  echo "FAIL: Phase 1: state records launch templates '${PLAIN}' and '${SCRIPT}'" >&2
  exit 1
fi
assert_equal "Phase 1: Plain's user data" "made-up-token-one" "$(live_user_data "${PLAIN}")"
assert_equal "Phase 1: Script's user data" "$(script_text one made-up-token-one)" "$(live_user_data "${SCRIPT}")"

echo "==> Phase 2: a deploy that changes both under the mask fails, without a rollback"
P2_RC=0
P2_OUT="$(MASKED_UD_TOKEN=made-up-token-two MASKED_UD_TEXT=two MASKED_UD_FAIL=true \
  run_cdkd deploy --yes --no-rollback)" || P2_RC=$?
if [ "${P2_RC}" -eq 0 ] || ! grep -qF 'Failing' <<<"${P2_OUT}"; then
  fail_with_output "Phase 2: the deploy did not fail on the refused parameter (rc ${P2_RC})" "${P2_OUT}"
fi
# Premise: the failed deploy changed AWS. Without it, the checks below show nothing.
assert_equal "Phase 2: premise: Plain's user data" "made-up-token-two" "$(live_user_data "${PLAIN}")"
assert_equal "Phase 2: premise: Script's user data" "$(script_text two made-up-token-two)" "$(live_user_data "${SCRIPT}")"

for pass in first second; do
  echo "==> Phase 3: the ${pass} rollback fails and says why"
  P3_RC=0
  P3_OUT="$(run_cdkd rollback --yes)" || P3_RC=$?
  if [ "${P3_RC}" -eq 0 ]; then
    fail_with_output "Phase 3: the ${pass} rollback exited 0 while AWS keeps the failed deploy's user data" "${P3_OUT}"
  fi
  if grep -qF 'already reverted' <<<"${P3_OUT}"; then
    fail_with_output "Phase 3: the ${pass} rollback reports a launch template as already reverted" "${P3_OUT}"
  fi
  for id in Plain Script; do
    if ! grep -qE "Cannot roll ${id} back: .*redaction mask" <<<"${P3_OUT}"; then
      fail_with_output "Phase 3: the ${pass} rollback does not say why ${id} stays" "${P3_OUT}"
    fi
  done
  if grep -qF 'made-up-token' <<<"${P3_OUT}"; then
    echo "FAIL: #9691: Phase 3: the ${pass} rollback prints the NoEcho value" >&2
    exit 1
  fi
  assert_equal "Phase 3: Plain's user data, with nothing sent" "made-up-token-two" "$(live_user_data "${PLAIN}")"
done

echo "==> Phase 4: the original template restores both"
run_cdkd deploy --yes
assert_equal "Phase 4: Plain's user data" "made-up-token-one" "$(live_user_data "${PLAIN}")"
assert_equal "Phase 4: Script's user data" "$(script_text one made-up-token-one)" "$(live_user_data "${SCRIPT}")"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for id in "${PLAIN}" "${SCRIPT}"; do
  assert_gone "launch template ${id} still exists after destroy" \
    aws ec2 describe-launch-templates --launch-template-ids "${id}" --region "${REGION}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS - a rollback names an update hidden under a masked property instead of reporting it as already reverted (#9691)"
