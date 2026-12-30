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

. ../s3-versions.sh

STACK="CdkdNestedPaddedSecretExample"
CONSUMER="CdkdNestedPaddedSecretConsumerExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"

SECRET_NAME="cdkd-padded-secret-in-${ACCOUNT_ID}"
MARKER="padded-secret-marker-9413"
# Compared as JSON text: a command substitution would cut the newline.
PADDED_JSON="\"  ${MARKER}\\n\""
BOUND_JSON="\"${MARKER}\""
# The parameter is `u:` and the secret: only its own edges are trimmed.
URL="db://u:  ${MARKER}@h"
HIDDEN_URL="one://n:  ${MARKER}@h"
ENCODED_URL="one://u:  ${MARKER}@h"
FUNCTION="cdkd-padded-secret-out"
DOCUMENT="${FUNCTION}-document"
SECRET_STRING="{\"pw\":${PADDED_JSON},\"document\":\"  ${DOCUMENT}\\n\"}"
ROLE_NAME="cdkd-padded-secret-out-role"
ROWS="child parent direct masked consumer"
HELD_ROWS="child parent consumer"

live() { # usage: live <row> <variable>, as JSON
  aws lambda get-function-configuration --function-name "${FUNCTION}-$1" --region "${REGION}" \
    --output json | jq -c --arg k "$2" '.Environment.Variables[$k]'
}
sent_at() {
  local row
  for row in ${ROWS}; do
    aws lambda get-function-configuration --function-name "${FUNCTION}-${row}" --region "${REGION}" \
      --query LastModified --output text
  done
}
state_keys() {
  aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/CdkdNestedPaddedSecret" \
    --query "Contents[?ends_with(Key, '/${REGION}/state.json')].Key" --output text | tr '\t' '\n' | sed '/^None$/d'
}

cleanup() {
  set +eu
  local keys key row
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    keys="$(state_keys)"
    for key in "${CONSUMER}" "${STACK}"; do
      node "${LOCAL_DIST}" state destroy "${key}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes >/dev/null 2>&1
    done
    # `noncurrent` only: after a failure the current record must survive.
    for key in ${keys}; do
      s3_purge_prefix_versions "${STATE_BUCKET}" "${key%state.json}" noncurrent
    done
  fi
  # What a failed destroy left behind.
  for row in ${ROWS}; do
    aws lambda delete-function --function-name "${FUNCTION}-${row}" --region "${REGION}" >/dev/null 2>&1
  done
  aws ssm delete-document --name "${DOCUMENT}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${FUNCTION}-refused" --region "${REGION}" >/dev/null 2>&1
  aws iam delete-role --role-name "${ROLE_NAME}" >/dev/null 2>&1
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" --region "${REGION}" \
    --force-delete-without-recovery >/dev/null 2>&1
  [ -z "${WORK:-}" ] || rm -rf "${WORK}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: dist/cli.js is not built; run 'vp run build' first" >&2; exit 1; }

[ -d node_modules ] || npm install

echo "==> Pre-run cleanup and seed"
cleanup
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-padded-secret.XXXXXX")"
# A force-deleted secret keeps its name for a moment.
for attempt in 1 2 3 4 5 6; do
  if aws secretsmanager create-secret --name "${SECRET_NAME}" --region "${REGION}" \
    --secret-string "${SECRET_STRING}" >/dev/null; then
    break
  fi
  [ "${attempt}" -lt 6 ] || { echo "FAIL: could not seed the secret" >&2; exit 1; }
  sleep 10
done
SEEDED="$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --region "${REGION}" \
  --output json | jq -c '.SecretString | fromjson | .pw')"
[ "${SEEDED}" = "${PADDED_JSON}" ] || { echo "FAIL: the seeded secret lost its whitespace" >&2; exit 1; }

check_run() { # usage: check_run <exit> <expected exit> <log> <what ran>
  if grep -qF "${MARKER}" "$3"; then
    echo "FAIL: the output of $4 holds the secret value (output withheld)" >&2
    exit 1
  fi
  if [ "$1" -ne "$2" ]; then
    cat "$3" >&2
    echo "FAIL: $4 exited $1, expected $2" >&2
    exit 1
  fi
}

run_cdkd() { # usage: run_cdkd <expected exit> <log> <args...>
  local want="$1" log="$2" rc=0
  shift 2
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" \
    >"${log}" 2>&1 || rc=$?
  check_run "${rc}" "${want}" "${log}" "cdkd $1"
}
clean_drift() { # usage: clean_drift <log> <stack>, read again only while AWS throttles the reads
  local attempt rc
  for attempt in 1 2 3 4; do
    rc=0
    node "${LOCAL_DIST}" drift "$2" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" \
      >"$1" 2>&1 || rc=$?
    if [ "${rc}" -ne 2 ] || ! grep -q "Rate exceeded" "$1" || [ "${attempt}" -eq 4 ]; then break; fi
    sleep 20
  done
  check_run "${rc}" 0 "$1" "cdkd drift"
}
assert_value() { # usage: assert_value "<when>" <row> <variable> <JSON text>
  local attempt
  for attempt in 1 2 3 4 5 6; do
    [ "$(live "$2" "$3")" != "$4" ] || return 0
    [ "${attempt}" -eq 6 ] || sleep 5
  done
  echo "FAIL: $1: $3 of $2 holds another text than expected on AWS (withheld)" >&2
  exit 1
}
assert_live() { # usage: assert_live "<when>"
  local row
  for row in ${HELD_ROWS}; do assert_value "$1" "${row}" HELD "${BOUND_JSON}"; done
  assert_value "$1" child OWN "${PADDED_JSON}"
  assert_value "$1" child STEP '"first"'
  # A nested output that holds text around the secret, read by its parent and by another stack.
  assert_value "$1" direct URL "\"url=${URL}\""
  assert_value "$1" consumer URL "\"${URL}\""
  # Nested outputs that state holds as ***.
  assert_value "$1" masked URL "\"${HIDDEN_URL}\""
  assert_value "$1" masked ENCODED "\"$(printf '%s' "${ENCODED_URL}" | base64 | tr -d '\n')\""
}
assert_state() { # usage: assert_state "<when>"
  local key
  : >"${WORK}/state.json"
  for key in $(state_keys); do
    aws s3 cp "s3://${STATE_BUCKET}/${key}" - >>"${WORK}/state.json"
  done
  if grep -qF "${MARKER}" "${WORK}/state.json"; then
    echo "FAIL: $1: a state record holds the secret value" >&2
    exit 1
  fi
  if ! jq -se 'any(.[].outputs?["cdkd-padded-secret-bound-url"]?;
      type == "string" and test("^'"${PADDED_SCHEME:-db}"'://u: *[{][{]resolve:secretsmanager:[^{}]*[}][}]@h$"))' \
    "${WORK}/state.json" >/dev/null; then
    echo "FAIL: $1: the parent's record does not hold its output as the text with the reference" >&2
    exit 1
  fi
  if ! jq -se '[.[].resources[]? | select(.resourceType == "AWS::CloudFormation::Stack")
      | .attributes | to_entries[] | select(.value == "***")] | length == 2' "${WORK}/state.json" >/dev/null; then
    echo "FAIL: $1: the parent's record does not hold two nested outputs as ***" >&2
    exit 1
  fi
  if ! jq -se '[.[] | .resources[]? | select(.resourceType == "AWS::Lambda::Function")
      | select(.properties.Environment.Variables | has("HELD")) | .referenceProvenance[]?.trimmedAt["/properties/Environment/Variables/HELD"]]
      == ["both", "both", "both"]' "${WORK}/state.json" >/dev/null; then
    echo "FAIL: $1: a record does not say that its value was sent trimmed" >&2
    jq -c '.stackName as $s | .resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function")
      | [$s, .key, .value.properties.Environment, .value.referenceProvenance]' "${WORK}/state.json" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy"
run_cdkd 0 "${WORK}/deploy.log" deploy "${STACK}" --yes
run_cdkd 0 "${WORK}/deploy-consumer.log" deploy "${CONSUMER}" --yes
assert_live "after the deploy"
assert_state "after the deploy"
echo "    OK: the parameter's value is trimmed in the child, the parent and the other stack"

echo "==> Phase 2: drift is clean, and a second deploy sends nothing"
clean_drift "${WORK}/drift.log" "${STACK}"
clean_drift "${WORK}/drift-consumer.log" "${CONSUMER}"
BEFORE="$(sent_at)"
run_cdkd 0 "${WORK}/again.log" deploy "${STACK}" --yes
run_cdkd 0 "${WORK}/again-consumer.log" deploy "${CONSUMER}" --yes
[ "$(sent_at)" = "${BEFORE}" ] || { echo "FAIL: the second deploy sent an update" >&2; exit 1; }
assert_state "after the second deploy"

echo "==> Phase 3: drift --revert writes the value that was sent"
for row in ${HELD_ROWS}; do
  aws lambda get-function-configuration --function-name "${FUNCTION}-${row}" --region "${REGION}" \
    --output json | jq '{Variables: (.Environment.Variables | .HELD = "changed-by-hand")}' >"${WORK}/env.json"
  aws lambda update-function-configuration --function-name "${FUNCTION}-${row}" \
    --environment "file://${WORK}/env.json" --region "${REGION}" >/dev/null
  aws lambda wait function-updated --function-name "${FUNCTION}-${row}" --region "${REGION}"
  assert_value "after the change by hand" "${row}" HELD '"changed-by-hand"'
done
run_cdkd 1 "${WORK}/drifted.log" drift "${STACK}"
run_cdkd 0 "${WORK}/revert.log" drift "${STACK}" --revert --yes
run_cdkd 0 "${WORK}/revert-consumer.log" drift "${CONSUMER}" --revert --yes
assert_live "after drift --revert"
clean_drift "${WORK}/drift-after.log" "${STACK}"
clean_drift "${WORK}/drift-after-consumer.log" "${CONSUMER}"

echo "==> Phase 4: a rollback writes the value that was sent"
BEFORE="$(sent_at)"
# The importing stack is in the run, or the changed nested stack is refused before any update.
PADDED_FAIL=true run_cdkd 1 "${WORK}/failed.log" deploy "${STACK}" "${CONSUMER}" --yes
if [ "$(sent_at)" = "${BEFORE}" ]; then
  cat "${WORK}/failed.log" >&2
  echo "FAIL: the failed deploy updated nothing, so its rollback proves nothing" >&2
  exit 1
fi
assert_live "after the rollback"
clean_drift "${WORK}/drift-rolled-back.log" "${STACK}"
run_cdkd 0 "${WORK}/after-rollback.log" deploy "${STACK}" --yes
assert_live "after the next deploy"
assert_state "after the next deploy"

echo "==> Phase 5: cdkd rollback reverts a failed update that holds the trimmed value"
document_step() {
  aws ssm list-tags-for-resource --resource-type Document --resource-id "${DOCUMENT}" --region "${REGION}" \
    --query "TagList[?Key=='step'].Value | [0]" --output text
}
[ "$(document_step)" = "first" ] || { echo "FAIL: the document does not hold its first tag" >&2; exit 1; }
PADDED_FAIL=document run_cdkd 1 "${WORK}/failed-document.log" deploy "${STACK}" "${CONSUMER}" --yes --no-rollback
grep -q "Failed to update SSM document Document" "${WORK}/failed-document.log" || {
  cat "${WORK}/failed-document.log" >&2
  echo "FAIL: the deploy failed elsewhere than at the document's update" >&2
  exit 1
}
[ "$(document_step)" = "None" ] || {
  echo "FAIL: the failed update left nothing to revert, so the rollback proves nothing" >&2
  exit 1
}
run_cdkd 0 "${WORK}/rollback.log" rollback "${STACK}" --force --revert-failed
if [ "$(document_step)" != "first" ]; then
  cat "${WORK}/rollback.log" >&2
  echo "FAIL: the rollback did not put the document back" >&2
  exit 1
fi
clean_drift "${WORK}/drift-reverted.log" "${STACK}"
run_cdkd 0 "${WORK}/after-revert.log" deploy "${STACK}" --yes
assert_live "after the reverted update"
assert_state "after the reverted update"

echo "==> Phase 6: a change of the text around the secret alone reaches the readers"
export PADDED_SCHEME=db2
URL="db2://u:  ${MARKER}@h"
run_cdkd 0 "${WORK}/scheme.log" deploy "${STACK}" "${CONSUMER}" --yes
assert_live "after the text changed"
assert_state "after the text changed"
BEFORE="$(sent_at)"
run_cdkd 0 "${WORK}/scheme-again.log" deploy "${STACK}" "${CONSUMER}" --yes
[ "$(sent_at)" = "${BEFORE}" ] || { echo "FAIL: the deploy after the text changed sent an update" >&2; exit 1; }

echo "==> Phase 7: nested outputs that state holds as *** reach their reader"
export PADDED_HIDDEN=two
HIDDEN_URL="two://n:  ${MARKER}@h"
ENCODED_URL="two://u:  ${MARKER}@h"
run_cdkd 0 "${WORK}/hidden.log" deploy "${STACK}" "${CONSUMER}" --yes
assert_live "after the text of a masked output changed"
assert_state "after the text of a masked output changed"
BEFORE="$(sent_at)"
run_cdkd 0 "${WORK}/hidden-again.log" deploy "${STACK}" "${CONSUMER}" --yes
[ "$(sent_at)" = "${BEFORE}" ] || { echo "FAIL: the deploy after a masked output changed sent an update" >&2; exit 1; }
# Only the reader is edited: the nested stack runs to give the values again.
export PADDED_EDIT=second
run_cdkd 0 "${WORK}/edited.log" deploy "${STACK}" "${CONSUMER}" --yes
assert_value "after the reader alone changed" masked EDIT '"second"'
assert_live "after the reader alone changed"
assert_state "after the reader alone changed"

echo "==> Phase 8: destroy"
LEFT_KEYS="$(state_keys)"
for stack in "${CONSUMER}" "${STACK}"; do
  rc=0
  node "${LOCAL_DIST}" destroy "${stack}" --force --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    >"${WORK}/destroy.log" 2>&1 || rc=$?
  check_run "${rc}" 0 "${WORK}/destroy.log" "the removal of ${stack}"
done
for row in ${ROWS}; do
  assert_gone "function ${row} still exists after destroy" aws lambda get-function-configuration --function-name "${FUNCTION}-${row}" --region "${REGION}"
done
assert_gone "document ${DOCUMENT} still exists after destroy" aws ssm describe-document --name "${DOCUMENT}" --region "${REGION}"
assert_gone "role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
assert_gone "the refused parameter exists" aws ssm get-parameter --name "${FUNCTION}-refused" --region "${REGION}"
for key in ${LEFT_KEYS}; do
  assert_gone "state file ${key} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}"
done

cleanup
trap - EXIT INT TERM
for key in ${LEFT_KEYS}; do
  s3_purge_prefix_versions "${STATE_BUCKET}" "${key%state.json}" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "${key%state.json}" "nested-padded-secret state teardown"
done
# A force-deleted secret stays readable for a moment.
for attempt in 1 2 3 4 5 6; do
  if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
    break
  fi
  [ "${attempt}" -lt 6 ] || { echo "FAIL: secret input still exists after cleanup" >&2; exit 1; }
  sleep 10
done

echo "[verify] PASS — a secret bound without its edge whitespace stays so on every route"
