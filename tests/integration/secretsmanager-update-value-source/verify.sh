#!/usr/bin/env bash

set -euo pipefail

# The aws-first guard stops a shell "command not found" from matching the not-found signature and
# passing silently.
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
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

STACK="CdkdSecretsmanagerUpdateValueSourceExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
GENERATED_NAME="${STACK}-generated"
LITERAL_NAME="${STACK}-literal"
TYPED_NAME="${STACK}-typed"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Drop a stale lock first, or `state destroy` refuses.
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  destroy_rc=0
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  for name in "${GENERATED_NAME}" "${LITERAL_NAME}" "${TYPED_NAME}"; do
    aws secretsmanager delete-secret --secret-id "${name}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    # Remove state ONLY after a successful `state destroy`: otherwise the noncurrent purge below
    # reaps the record of standing resources.
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    # `noncurrent` only: cleanup also runs on failure, where the current state.json is kept.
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
  echo "FAIL: jq is required (version-ledger assertions parse JSON)" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

# Count with jq: `--query length(...)` under `--output text` is unreliable.
versions_json() { # usage: versions_json <secret-name>
  aws secretsmanager list-secret-version-ids --secret-id "$1" --include-deprecated \
    --region "${REGION}" --output json || return 1
}
current_version_id() { # usage: current_version_id <secret-name>
  local out
  out="$(versions_json "$1")" || return 1
  printf '%s' "${out}" | jq -r '[.Versions[] | select(.VersionStages | index("AWSCURRENT")) | .VersionId] | first // ""'
}
previous_version_id() { # usage: previous_version_id <secret-name>
  local out
  out="$(versions_json "$1")" || return 1
  printf '%s' "${out}" | jq -r '[.Versions[] | select(.VersionStages | index("AWSPREVIOUS")) | .VersionId] | first // ""'
}
version_count() { # usage: version_count <secret-name>
  local out
  out="$(versions_json "$1")" || return 1
  printf '%s' "${out}" | jq -r '.Versions | length'
}
probe_tag_value() { # usage: probe_tag_value <secret-name> -> value of cdkd-update-probe or ""
  aws secretsmanager describe-secret --secret-id "$1" --region "${REGION}" \
    --query "Tags[?Key=='cdkd-update-probe'].Value | [0]" --output text || return 1
}
secret_field() { # usage: secret_field <secret-name> <Type|Description|ARN>
  aws secretsmanager describe-secret --secret-id "$1" --region "${REGION}" \
    --query "$2" --output text || return 1
}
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

echo "==> Phase 1: deploy baseline (generated + literal secret, no tag)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

GEN_V1="$(current_version_id "${GENERATED_NAME}")"
LIT_V1="$(current_version_id "${LITERAL_NAME}")"
assert_nonempty "Phase 1 generated AWSCURRENT VersionId" "${GEN_V1}"
assert_nonempty "Phase 1 literal AWSCURRENT VersionId" "${LIT_V1}"
assert_eq "Phase 1 generated version count" "1" "$(version_count "${GENERATED_NAME}")"
assert_eq "Phase 1 literal version count" "1" "$(version_count "${LITERAL_NAME}")"
assert_eq "Phase 1 generated probe tag (must be absent)" "None" "$(probe_tag_value "${GENERATED_NAME}")"
echo "    generated AWSCURRENT=${GEN_V1}, literal AWSCURRENT=${LIT_V1}, one version each"
assert_eq "Phase 1 typed secret Type" "DatadogApiKey" "$(secret_field "${TYPED_NAME}" Type)"
assert_eq "Phase 1 typed secret Description" "cdkd issue #1160 probe: Type declared" "$(secret_field "${TYPED_NAME}" Description)"
TYPED_ARN_1="$(secret_field "${TYPED_NAME}" ARN)"
assert_nonempty "Phase 1 typed secret ARN" "${TYPED_ARN_1}"
echo "    typed secret Type=DatadogApiKey"

echo "==> Phase 2: re-deploy with a tag added to both secrets (Tags-only in-place UPDATE)"
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_eq "Phase 2 generated probe tag" "true" "$(probe_tag_value "${GENERATED_NAME}")"
assert_eq "Phase 2 literal probe tag" "true" "$(probe_tag_value "${LITERAL_NAME}")"
GEN_V2="$(current_version_id "${GENERATED_NAME}")"
LIT_V2="$(current_version_id "${LITERAL_NAME}")"
assert_eq "Phase 2 generated AWSCURRENT (issue #2472: a Tags-only update re-rolled the password)" "${GEN_V1}" "${GEN_V2}"
assert_eq "Phase 2 literal AWSCURRENT (issue #2472: an unchanged literal was re-sent)" "${LIT_V1}" "${LIT_V2}"
assert_eq "Phase 2 generated version count" "1" "$(version_count "${GENERATED_NAME}")"
assert_eq "Phase 2 literal version count" "1" "$(version_count "${LITERAL_NAME}")"
echo "    tag reached AWS; AWSCURRENT unchanged on both secrets; still one version each"

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
secret_logical_id() { # usage: secret_logical_id <secret-name> -> the one state record holding it
  local ids
  ids="$(state_json | jq -c --arg n "$1-" '[.resources | to_entries[]
    | select(.value.resourceType == "AWS::SecretsManager::Secret" and (.value.physicalId | contains(":secret:" + $n))) | .key]')" || return 1
  [ "$(jq 'length' <<<"${ids}")" = 1 ] || { echo "FAIL: expected one record holding $1, got ${ids}" >&2; exit 1; }
  jq -r '.[0]' <<<"${ids}"
}
baseline_user_tags() { # usage: baseline_user_tags <logical-id> -> compact JSON sorted by key
  state_json | jq -c --arg id "$1" \
    '.resources[$id].observedProperties.Tags | map(select(.Key | startswith("aws:") | not)) | sort_by(.Key)'
}
live_user_tags() { # usage: live_user_tags <secret-name>
  aws secretsmanager describe-secret --secret-id "$1" --region "${REGION}" --output json \
    | jq -c '(.Tags // []) | map(select(.Key | startswith("aws:") | not)) | sort_by(.Key)'
}
await_live_user_tags() { # usage: await_live_user_tags <secret-name> <compact JSON> <label>; 3 reads in a row
  local seen=0 got=""
  for _ in $(seq 1 30); do
    got="$(live_user_tags "$1" 2>/dev/null)" || got="read-failed"
    if [ "${got}" = "$2" ]; then seen=$((seen + 1)); else seen=0; fi
    [ "${seen}" -ge 3 ] && return 0
    sleep 2
  done
  echo "FAIL: $3: the live tags of $1 never settled on $2 (last: ${got})" >&2
  exit 1
}
PROBE_TAGS='[{"Key":"cdkd-update-probe","Value":"true"}]'
GEN_ID="$(secret_logical_id "${GENERATED_NAME}")"
LIT_ID="$(secret_logical_id "${LITERAL_NAME}")"
assert_eq "Phase 2 generated baseline Tags (#6609: the pre-write tags recorded)" "${PROBE_TAGS}" "$(baseline_user_tags "${GEN_ID}")"
assert_eq "Phase 2 literal baseline Tags (#6609: the pre-write tags recorded)" "${PROBE_TAGS}" "$(baseline_user_tags "${LIT_ID}")"
echo "    the observed baseline Tags of both secrets hold the tag this deploy added"

echo "==> Phase 2r: untag the literal secret out of band; drift reports Tags, drift --revert restores them (#6609)"
aws secretsmanager untag-resource --secret-id "${LITERAL_NAME}" --region "${REGION}" \
  --tag-keys cdkd-update-probe >/dev/null
await_live_user_tags "${LITERAL_NAME}" '[]' "after the out-of-band untag"
set +e
P2R_DRIFT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)"
set -e
P2R_PATHS="$(jq -c --arg id "${LIT_ID}" '[.[].drifted[] | select(.logicalId == $id) | .changes[].path]' <<<"${P2R_DRIFT}")" || {
  echo "FAIL: Phase 2r: could not parse cdkd drift --json" >&2
  printf '%s\n' "${P2R_DRIFT}" >&2
  exit 1
}
# Only the literal secret may have drifted: --revert pushes EVERY drifted resource.
P2R_DRIFTED="$(jq -c '[.[].drifted[].logicalId] | unique' <<<"${P2R_DRIFT}")"
assert_eq "Phase 2r drifted resources (only the out-of-band untagged secret)" "[\"${LIT_ID}\"]" "${P2R_DRIFTED}"
case "${P2R_PATHS}" in
  *Tags*) echo "    drift reports the out-of-band untag (${P2R_PATHS})" ;;
  *) echo "FAIL: Phase 2r: drift did not report Tags on ${LIT_ID} (paths: ${P2R_PATHS})" >&2; printf '%s\n' "${P2R_DRIFT}" >&2; exit 1 ;;
esac
P2R_DIR="$(mktemp -d)"
revert_identity_snapshot "${P2R_DIR}/ids-before" "${STACK}" "${LIT_ID}" || exit 1
P2R_RC=0
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes >"${P2R_DIR}/revert.log" 2>&1 || P2R_RC=$?
revert_identity_verify "${P2R_DIR}/ids-before" "${P2R_DIR}/ids-after" 1 "${P2R_DIR}/revert.log" || exit 1
[ "${P2R_RC}" -eq 0 ] || { echo "FAIL: Phase 2r: cdkd drift --revert exited ${P2R_RC}" >&2; cat "${P2R_DIR}/revert.log" >&2; exit 1; }
rm -rf "${P2R_DIR}"
await_live_user_tags "${LITERAL_NAME}" "${PROBE_TAGS}" "after drift --revert"
assert_eq "Phase 2r literal AWSCURRENT" "${LIT_V2}" "$(current_version_id "${LITERAL_NAME}")"
set +e
P2R_AFTER="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)"
set -e
if ! jq -e --arg id "${LIT_ID}" '
  ([.[].clean[] | select(.logicalId == $id)] | length) == 1 and
  ([.[].drifted[] | select(.logicalId == $id)] | length) == 0
' <<<"${P2R_AFTER}" >/dev/null; then
  echo "FAIL: Phase 2r: ${LIT_ID} is not drift-clean after --revert" >&2
  printf '%s\n' "${P2R_AFTER}" >&2
  exit 1
fi
echo "    --revert restored the tag on the same secret (identity proven, AWSCURRENT kept); drift clean"

echo "==> Phase 3: re-deploy with GenerateSecretString changed (PasswordLength 40) and a new literal"
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=regen node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

GEN_V3="$(current_version_id "${GENERATED_NAME}")"
LIT_V3="$(current_version_id "${LITERAL_NAME}")"
assert_nonempty "Phase 3 generated AWSCURRENT VersionId" "${GEN_V3}"
assert_nonempty "Phase 3 literal AWSCURRENT VersionId" "${LIT_V3}"
if [ "${GEN_V3}" = "${GEN_V2}" ]; then
  echo "FAIL: Phase 3 generated AWSCURRENT did not move (${GEN_V3}) although the GenerateSecretString block changed — the Phase 2 assertion is vacuous" >&2
  exit 1
fi
if [ "${LIT_V3}" = "${LIT_V2}" ]; then
  echo "FAIL: Phase 3 literal AWSCURRENT did not move (${LIT_V3}) although the literal changed — the Phase 2 assertion is vacuous" >&2
  exit 1
fi
assert_eq "Phase 3 generated AWSPREVIOUS (the Phase 2 current)" "${GEN_V2}" "$(previous_version_id "${GENERATED_NAME}")"
assert_eq "Phase 3 literal AWSPREVIOUS (the Phase 2 current)" "${LIT_V2}" "$(previous_version_id "${LITERAL_NAME}")"
assert_eq "Phase 3 generated version count" "2" "$(version_count "${GENERATED_NAME}")"
assert_eq "Phase 3 literal version count" "2" "$(version_count "${LITERAL_NAME}")"
echo "    both values moved: new AWSCURRENT, previous current is AWSPREVIOUS, two versions each"

echo "==> Phase 4: re-deploy with the typed secret's Type removed and its Description changed"
CDKD_TEST_UPDATE=regen CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_eq "Phase 4 typed secret Description (UpdateSecret must have fired)" "cdkd issue #1160 probe: Type removed" "$(secret_field "${TYPED_NAME}" Description)"
assert_eq "Phase 4 typed secret ARN (in-place update, no replacement)" "${TYPED_ARN_1}" "$(secret_field "${TYPED_NAME}" ARN)"
assert_eq "Phase 4 typed secret Type (issue #1160: CloudFormation keeps a removed Type)" "DatadogApiKey" "$(secret_field "${TYPED_NAME}" Type)"
echo "    Description updated in place; removed Type kept (DatadogApiKey)"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

for name in "${GENERATED_NAME}" "${LITERAL_NAME}" "${TYPED_NAME}"; do
  if gone_probe aws secretsmanager describe-secret --secret-id "${name}" --region "${REGION}"; then
    DELETED_DATE="GONE"
  elif ! DELETED_DATE="$(aws secretsmanager describe-secret --secret-id "${name}" --region "${REGION}" \
      --query 'DeletedDate' --output text 2>&1)"; then
    # TOCTOU: the secret can vanish between gone_probe and this requery.
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${DELETED_DATE}" \
      && DELETED_DATE="GONE" \
      || { echo "FAIL: describe-secret requery undetermined for ${name}: ${DELETED_DATE}" >&2; exit 1; }
  fi
  if [ "${DELETED_DATE}" = "None" ]; then
    echo "FAIL: secret ${name} still live (not deleted/scheduled) after destroy" >&2
    exit 1
  fi
  echo "    secret ${name} deleted (state: ${DELETED_DATE})"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "secretsmanager-update-value-source state teardown"
echo "    state bucket versions swept"

echo "[verify] PASS — Secrets Manager in-place UPDATE keeps the value unless its source changed (issue #2472), and keeps a removed Type (issue #1160)"
