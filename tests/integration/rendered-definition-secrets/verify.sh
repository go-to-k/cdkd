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

# A record of an older cdkd is seeded with the live values and the bucket is versioned, so teardown
# must sweep object versions.
. ../s3-versions.sh

STACK="CdkdRenderedDefinitionSecrets"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
export RDS_SECRET_PREFIX="cdkd-integ-rds-$(openssl rand -hex 4)"
# `%` followed by no hex digit stands in no ARN, id or hash of the state file.
PIN="%7Z"
PIECE="$(openssl rand -hex 10)"
LONG="cdkdinteg-${PIECE}"
NEW_PIN="%8Y"
NEW_PIECE="$(openssl rand -hex 10)"
TEXT_ARN=""
FILLED_ARN=""
FLOW_ID=""
# The state as cdkd saved it, before a phase seeds a record that holds the values.
STATE_SAVED=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  destroy_rc=0
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  for arn in "${TEXT_ARN}" "${FILLED_ARN}"; do
    if [ -n "${arn}" ]; then
      aws stepfunctions delete-state-machine --state-machine-arn "${arn}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  if [ -n "${FLOW_ID}" ]; then
    aws cloudcontrol delete-resource --type-name AWS::Bedrock::Flow --identifier "${FLOW_ID}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  for name in pin long; do
    aws secretsmanager delete-secret --secret-id "${RDS_SECRET_PREFIX}-${name}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    elif [ -n "${STATE_SAVED}" ]; then
      # Keeps the record of what is left, without the values a seeded one holds.
      aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 <<<"${STATE_SAVED}" || true
    fi
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent || true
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi
if ! command -v jq >/dev/null 2>&1; then
  echo "FAIL: jq is required (state assertions parse JSON)" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

assert_eq() { # usage: assert_eq "<what>" <expected> <actual>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 — expected '$2', got '$3'" >&2
    exit 1
  fi
}
assert_nonempty() { # usage: assert_nonempty "<what>" <value>
  if [ -z "$2" ]; then
    echo "FAIL: $1 is empty — the assertion built on it would be vacuous" >&2
    exit 1
  fi
}
state_json() { # the whole state.json; a failed read returns non-zero
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - || return 1
}
put_state() { # stdin: the state to store
  aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
}
physical_id() { # usage: physical_id <logical id>
  state_json | jq -r --arg id "$1" '.resources[$id].physicalId // ""'
}
machine_definition() { # usage: machine_definition <arn>
  aws stepfunctions describe-state-machine --state-machine-arn "$1" --region "${REGION}" --query definition --output text
}
flow_definition() {
  aws cloudcontrol get-resource --type-name AWS::Bedrock::Flow --identifier "${FLOW_ID}" --region "${REGION}" \
    --query ResourceDescription.Properties --output text | jq -c '.Definition'
}
assert_holds() { # usage: assert_holds "<what>" <text> <value>; the value is never printed
  if ! grep -qF -- "$3" <<<"$2"; then
    echo "FAIL: $1 does not hold the expected value" >&2
    exit 1
  fi
}
assert_no_secret() { # usage: assert_no_secret "<what>" <text>; names the kind, never the value
  local kind value
  assert_nonempty "$1" "$2"
  for kind in PIN PIECE NEW_PIN NEW_PIECE; do
    value="${!kind}"
    if grep -qF -- "${value}" <<<"$2"; then
      echo "FAIL: $1 holds a secret in the clear (${kind})" >&2
      exit 1
    fi
  done
}
observed_result() { # usage: observed_result <logical id> <member>
  state_json | jq -r --arg id "$1" --arg m "$2" '.resources[$id].observedProperties.Definition.States.A.Result[$m] // "MISSING"'
}
DRIFT_RC=0
DRIFT_OUT=""
drift() { # usage: drift [flags...]; sets DRIFT_RC and DRIFT_OUT
  DRIFT_RC=0
  DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" 2>&1)" || DRIFT_RC=$?
}
assert_drift_shows_no_secret() { # usage: assert_drift_shows_no_secret "<phase>"; AWS and state stay as they are
  drift
  assert_no_secret "$1 cdkd drift" "${DRIFT_OUT}"
  drift --verbose
  assert_no_secret "$1 cdkd drift --verbose" "${DRIFT_OUT}"
  drift --revert --dry-run
  assert_no_secret "$1 cdkd drift --revert --dry-run" "${DRIFT_OUT}"
  drift --accept --dry-run
  assert_no_secret "$1 cdkd drift --accept --dry-run" "${DRIFT_OUT}"
  drift --json
  assert_no_secret "$1 cdkd drift --json" "${DRIFT_OUT}"
}
assert_no_version_holds_a_secret() { # usage: assert_no_version_holds_a_secret "<phase>"; state, journal and all else of the stack
  local key version body count=0 listed
  listed="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "${STATE_PREFIX}" --output json |
    jq -r '.Versions[]? | [.Key, .VersionId] | @tsv')" || return 1
  while IFS=$'\t' read -r key version; do
    [ -n "${key}" ] || continue
    body="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" --version-id "${version}" /dev/stdout | tr -d '\0')" || return 1
    assert_no_secret "$1 a version of ${key##*/}" "${body}"
    case "${key}" in "${STATE_KEY}") count=$((count + 1)) ;; esac
  done <<<"${listed}"
  if [ "${count}" -eq 0 ]; then
    echo "FAIL: $1 no version of state.json was read" >&2
    exit 1
  fi
  echo "    $1: ${count} version(s) of state.json and every other object of the stack hold no secret"
}
write_marks() { # what changes when a machine or the flow is written
  local arn
  for arn in "${TEXT_ARN}" "${FILLED_ARN}"; do
    aws stepfunctions describe-state-machine --state-machine-arn "${arn}" --region "${REGION}" --query revisionId --output text
  done
  aws cloudcontrol get-resource --type-name AWS::Bedrock::Flow --identifier "${FLOW_ID}" --region "${REGION}" \
    --query ResourceDescription.Properties --output text | jq -r '.UpdatedAt'
}
set_definition() { # usage: set_definition <arn> <definition>; waits until AWS reads it back
  aws stepfunctions update-state-machine --state-machine-arn "$1" --definition "$2" --region "${REGION}" >/dev/null
  for _ in $(seq 1 12); do
    if [ "$(machine_definition "$1")" = "$2" ]; then return 0; fi
    sleep 5
  done
  echo "FAIL: AWS does not read back the definition set by hand" >&2
  exit 1
}
set_secrets() { # usage: set_secrets <pin> <long>
  aws secretsmanager put-secret-value --secret-id "${RDS_SECRET_PREFIX}-pin" --secret-string "$1" --region "${REGION}" >/dev/null
  aws secretsmanager put-secret-value --secret-id "${RDS_SECRET_PREFIX}-long" --secret-string "$2" --region "${REGION}" >/dev/null
}

echo "==> Phase 0: create the secrets outside the stack"
aws secretsmanager create-secret --name "${RDS_SECRET_PREFIX}-pin" --secret-string "${PIN}" --region "${REGION}" >/dev/null
aws secretsmanager create-secret --name "${RDS_SECRET_PREFIX}-long" --secret-string "${LONG}" --region "${REGION}" >/dev/null

echo "==> Phase 1: deploy"
DEPLOY_OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
  echo "FAIL: Phase 1 deploy exited non-zero" >&2
  sed -e "s/${PIN}/<pin>/g" -e "s/${PIECE}/<piece>/g" <<<"${DEPLOY_OUT}" >&2
  exit 1
}
assert_no_secret "Phase 1 deploy output" "${DEPLOY_OUT}"
TEXT_ARN="$(physical_id TextMachine)"
FILLED_ARN="$(physical_id FilledMachine)"
FLOW_ID="$(physical_id FilledFlow)"
assert_nonempty "Phase 1 TextMachine physicalId" "${TEXT_ARN}"
assert_nonempty "Phase 1 FilledMachine physicalId" "${FILLED_ARN}"
assert_nonempty "Phase 1 FilledFlow physicalId" "${FLOW_ID}"
assert_holds "Phase 1 live definition of TextMachine (pin)" "$(machine_definition "${TEXT_ARN}")" "x-${PIN}-y"
assert_holds "Phase 1 live definition of TextMachine (long)" "$(machine_definition "${TEXT_ARN}")" "x-${LONG}-y"
assert_holds "Phase 1 live definition of FilledMachine (piece)" "$(machine_definition "${FILLED_ARN}")" "x-${PIECE}-y"
assert_holds "Phase 1 live definition of FilledFlow (piece)" "$(flow_definition)" "x-${PIECE}-y"
assert_no_secret "Phase 1 state.json" "$(state_json)"
assert_eq "Phase 1 observed public text of TextMachine" "as-is" "$(observed_result TextMachine plain)"
case "$(observed_result TextMachine pin)" in
  'x-{{resolve:secretsmanager:'*'}}-y') : ;;
  *) echo "FAIL: Phase 1 the observed pin of TextMachine is not spelled as its reference" >&2; exit 1 ;;
esac
assert_eq "Phase 1 observed public text of FilledMachine" "as-is" "$(observed_result FilledMachine plain)"
assert_eq "Phase 1 observed piece of FilledMachine" "***" "$(observed_result FilledMachine piece)"
echo "    AWS holds the values; state.json and the deploy output hold none"

echo "==> Phase 2: drift is clean and shows no secret"
assert_drift_shows_no_secret "Phase 2"
drift
assert_eq "Phase 2 drift exit code" "0" "${DRIFT_RC}"
assert_no_version_holds_a_secret "Phase 2"

echo "==> Phase 2b: an unchanged redeploy writes no definition"
MARKS_BEFORE="$(write_marks)"
assert_eq "Phase 2b values read" "3" "$(grep -cvE '^(null)?$' <<<"${MARKS_BEFORE}")"
DEPLOY_OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
  echo "FAIL: Phase 2b redeploy exited non-zero" >&2
  exit 1
}
assert_no_secret "Phase 2b deploy output" "${DEPLOY_OUT}"
assert_eq "Phase 2b revision of each machine and update time of the flow" "${MARKS_BEFORE}" "$(write_marks)"
assert_no_version_holds_a_secret "Phase 2b"

echo "==> Phase 2c: drift reports public text edited by hand"
for id in FilledMachine TextMachine; do
  arn="$(physical_id "${id}")"
  BEFORE="$(machine_definition "${arn}")"
  set_definition "${arn}" "${BEFORE//as-is/edited-by-hand}"
  assert_drift_shows_no_secret "Phase 2c ${id}"
  drift --json
  assert_eq "Phase 2c drift exit code after an edit of ${id}" "1" "${DRIFT_RC}"
  assert_holds "Phase 2c drift report of ${id}" "${DRIFT_OUT}" "edited-by-hand"
  if [ "${id}" = "FilledMachine" ]; then
    set_definition "${arn}" "${BEFORE}"
    continue
  fi
  drift --revert --yes
  assert_eq "Phase 2c drift --revert exit code" "0" "${DRIFT_RC}"
  assert_no_secret "Phase 2c cdkd drift --revert" "${DRIFT_OUT}"
  for _ in $(seq 1 12); do
    AFTER="$(machine_definition "${arn}")"
    if [ "${AFTER}" != "${BEFORE//as-is/edited-by-hand}" ]; then break; fi
    sleep 5
  done
  assert_holds "Phase 2c ${id} after the revert (public text)" "${AFTER}" "as-is"
  assert_holds "Phase 2c ${id} after the revert (pin)" "${AFTER}" "x-${PIN}-y"
  assert_holds "Phase 2c ${id} after the revert (long)" "${AFTER}" "x-${LONG}-y"
done
drift
assert_eq "Phase 2c drift exit code after the revert" "0" "${DRIFT_RC}"
assert_no_version_holds_a_secret "Phase 2c"

echo "==> Phase 2d: a secret that left its place by hand is not shown"
for id in FilledMachine TextMachine; do
  arn="$(physical_id "${id}")"
  BEFORE="$(machine_definition "${arn}")"
  for edit in \
    '.StartAt = "Ren" | .States = {Ren: .States.A}' \
    '.States.A.Result.plain = .States.A.Result.pin' \
    '.States.A.Result[.States.A.Result.pin] = 1' \
    '.States.A.Result |= (keys_unsorted[0] as $first | .[$first] |= sub("^x-"; "z-"))' \
    'del(.States.A.Result.pin)'; do
    set_definition "${arn}" "$(jq -c "${edit}" <<<"${BEFORE}")"
    assert_drift_shows_no_secret "Phase 2d ${id} after ${edit}"
    drift
    assert_eq "Phase 2d drift exit code of ${id} after ${edit}" "1" "${DRIFT_RC}"
  done
  set_definition "${arn}" "${BEFORE}"
done
drift
assert_eq "Phase 2d drift exit code with the definitions put back" "0" "${DRIFT_RC}"

echo "==> Phase 3: after a rotation drift shows neither the old nor the new value"
set_secrets "${NEW_PIN}" "cdkdinteg-${NEW_PIECE}"
assert_drift_shows_no_secret "Phase 3"
drift
assert_eq "Phase 3 drift exit code (AWS holds the old value)" "1" "${DRIFT_RC}"

echo "==> Phase 4: without a snapshot"
STATE_SAVED="$(state_json)"
jq '.resources |= map_values(del(.observedProperties, .observedMaskedLeaves))' <<<"${STATE_SAVED}" | put_state
assert_eq "Phase 4 seeded record has no snapshot" "MISSING" "$(observed_result TextMachine plain)"
assert_drift_shows_no_secret "Phase 4"
drift
assert_eq "Phase 4 drift exit code (AWS holds the old value)" "1" "${DRIFT_RC}"

echo "==> Phase 5: a snapshot an older cdkd saved in the clear"
set_secrets "${PIN}" "${LONG}"
jq --argjson text "$(machine_definition "${TEXT_ARN}")" --argjson filled "$(machine_definition "${FILLED_ARN}")" \
  --argjson flow "$(flow_definition)" '
  .resources.TextMachine.observedProperties.Definition = $text
  | .resources.FilledMachine.observedProperties.Definition = $filled
  | .resources.FilledFlow.observedProperties.Definition = $flow' <<<"${STATE_SAVED}" | put_state
assert_holds "Phase 5 seeded state.json (pin)" "$(state_json)" "x-${PIN}-y"
assert_holds "Phase 5 seeded state.json (piece)" "$(state_json)" "x-${PIECE}-y"
assert_drift_shows_no_secret "Phase 5"
drift
assert_eq "Phase 5 drift exit code before scrub" "0" "${DRIFT_RC}"
SCRUB_RC=0
SCRUB_OUT="$(node "${LOCAL_DIST}" scrub "${STACK}" --dry-run --fail --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || SCRUB_RC=$?
assert_eq "Phase 5 scrub --dry-run --fail exit code (a finding)" "1" "${SCRUB_RC}"
assert_no_secret "Phase 5 scrub --dry-run output" "${SCRUB_OUT}"
SCRUB_OUT="$(node "${LOCAL_DIST}" scrub "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || {
  echo "FAIL: Phase 5 scrub exited non-zero" >&2
  exit 1
}
assert_no_secret "Phase 5 scrub output" "${SCRUB_OUT}"
assert_no_secret "Phase 5 state.json after scrub" "$(state_json)"
assert_eq "Phase 5 observed public text of TextMachine after scrub" "as-is" "$(observed_result TextMachine plain)"
drift
assert_eq "Phase 5 drift exit code after scrub" "0" "${DRIFT_RC}"
echo "    drift printed none of it and scrub removed it"

echo "==> Phase 6: destroy"
DESTROY_RC=0
DESTROY_OUT="$(node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose 2>&1)" || DESTROY_RC=$?
assert_no_secret "Phase 6 destroy output" "${DESTROY_OUT}"
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: Phase 6 destroy exited ${DESTROY_RC}" >&2
  tail -40 <<<"${DESTROY_OUT}" >&2
  exit 1
fi
for arn in "${TEXT_ARN}" "${FILLED_ARN}"; do
  MACHINE_STATUS=DELETING
  for _ in $(seq 1 24); do
    if gone_probe aws stepfunctions describe-state-machine --state-machine-arn "${arn}" --query status --output text --region "${REGION}"; then
      MACHINE_STATUS=GONE
      break
    fi
    sleep 5
  done
  assert_eq "state machine after destroy" "GONE" "${MACHINE_STATUS}"
done
assert_gone "flow ${FLOW_ID} still exists after destroy" aws cloudcontrol get-resource --type-name AWS::Bedrock::Flow --identifier "${FLOW_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
for name in pin long; do
  # A forced delete takes a moment to show.
  for _ in $(seq 1 12); do
    if gone_probe aws secretsmanager describe-secret --secret-id "${RDS_SECRET_PREFIX}-${name}" --region "${REGION}"; then break; fi
    sleep 5
  done
  assert_gone "secret ${name} still exists after cleanup" aws secretsmanager describe-secret --secret-id "${RDS_SECRET_PREFIX}-${name}" --region "${REGION}"
done
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rendered-definition-secrets state teardown"

echo "[verify] PASS — a secret in a rendered definition reaches neither state nor the drift report, and scrub removes one an older cdkd saved (issue #9221)"
