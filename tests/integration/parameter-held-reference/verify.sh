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

STACK="CdkdParameterHeldReferenceExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"

SECRET_NAME="cdkd-held-ref-in-${ACCOUNT_ID}"
SECURE_NAME="cdkd-held-ref-in-secure-${ACCOUNT_ID}"
PUBLIC_NAME="cdkd-held-ref-in-public-${ACCOUNT_ID}"
SECRET_VALUE="held-secret-marker-9209"
SECURE_VALUE="held-secure-marker-9209"
PUBLIC_VALUE="held-public-marker-9209"
SECRET_TOKEN="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pw}}"
SECURE_TOKEN="{{resolve:ssm-secure:${SECURE_NAME}:1}}"
PUBLIC_TOKEN="{{resolve:ssm:${PUBLIC_NAME}:1}}"
ROWS="secret secure public mapped joined nested"

expected_value() {
  case "$1" in
    secret | mapped | nested) echo "${SECRET_VALUE}" ;;
    secure) echo "${SECURE_VALUE}" ;;
    public) echo "${PUBLIC_VALUE}" ;;
    joined) echo "joined-${SECRET_VALUE}" ;;
  esac
}
token_of() {
  case "$1" in
    secret | mapped | nested) echo "${SECRET_TOKEN}" ;;
    secure) echo "${SECURE_TOKEN}" ;;
    public) echo "${PUBLIC_TOKEN}" ;;
  esac
}
live() { # usage: live <row> <Value|Version>
  aws ssm get-parameter --name "cdkd-held-ref-out-$1" --region "${REGION}" \
    --query "Parameter.$2" --output text
}
state_keys() {
  aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}" \
    --query "Contents[?ends_with(Key, '/${REGION}/state.json')].Key" --output text | tr '\t' '\n' | sed '/^None$/d'
}

cleanup() {
  set +eu
  local keys key
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    keys="$(state_keys)"
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    # `noncurrent` only: after a failure the current record must survive.
    for key in ${keys}; do
      s3_purge_prefix_versions "${STATE_BUCKET}" "${key%state.json}" noncurrent
    done
  fi
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" --region "${REGION}" \
    --force-delete-without-recovery >/dev/null 2>&1
  aws ssm delete-parameter --name "${SECURE_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${PUBLIC_NAME}" --region "${REGION}" >/dev/null 2>&1
  rm -rf "${WORK:-}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: dist/cli.js is not built; run 'vp run build' first" >&2; exit 1; }

[ -d node_modules ] || npm install

echo "==> Pre-run cleanup and seeds"
cleanup
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-held-ref.XXXXXX")"
# A force-deleted secret keeps its name for a moment.
for attempt in 1 2 3 4 5 6; do
  if aws secretsmanager create-secret --name "${SECRET_NAME}" --region "${REGION}" \
    --secret-string "{\"pw\":\"${SECRET_VALUE}\"}" >/dev/null; then
    break
  fi
  [ "${attempt}" -lt 6 ] || { echo "FAIL: could not seed the secret" >&2; exit 1; }
  sleep 10
done
aws ssm put-parameter --name "${SECURE_NAME}" --type SecureString --value "${SECURE_VALUE}" \
  --region "${REGION}" >/dev/null
aws ssm put-parameter --name "${PUBLIC_NAME}" --type String --value "${PUBLIC_VALUE}" \
  --region "${REGION}" >/dev/null

run_cdkd() { # usage: run_cdkd <cli> <log> <args...>
  local cli="$1" log="$2" rc=0
  shift 2
  node "${cli}" "$@" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" \
    >"${log}" 2>&1 || rc=$?
  if grep -qE "${SECRET_VALUE}|${SECURE_VALUE}" "${log}"; then
    echo "FAIL: the output of cdkd $1 holds a secret value (output withheld)" >&2
    exit 1
  fi
  if [ "${rc}" -ne 0 ]; then
    cat "${log}" >&2
    echo "FAIL: cdkd $1 exited ${rc}" >&2
    exit 1
  fi
}
assert_live() {
  local row got
  for row in ${ROWS}; do
    got="$(live "${row}" Value)"
    if [ "${got}" != "$(expected_value "${row}")" ]; then
      echo "FAIL: $1: ${row} holds '${got}' on AWS" >&2
      exit 1
    fi
  done
}
assert_state() {
  local key
  : >"${WORK}/state.json"
  for key in $(state_keys); do
    aws s3 cp "s3://${STATE_BUCKET}/${key}" - >>"${WORK}/state.json"
  done
  if grep -qE "${SECRET_VALUE}|${SECURE_VALUE}" "${WORK}/state.json"; then
    echo "FAIL: $1: a state record holds a secret value" >&2
    exit 1
  fi
  for token in "${SECRET_TOKEN}" "${SECURE_TOKEN}"; do
    if ! grep -qF "${token}" "${WORK}/state.json"; then
      echo "FAIL: $1: no state record holds ${token}" >&2
      exit 1
    fi
  done
}
versions() {
  local row
  for row in ${ROWS}; do echo "${row}=$(live "${row}" Version)"; done
}

echo "==> Phase 1: deploy"
run_cdkd "${LOCAL_DIST}" "${WORK}/deploy.log" deploy "${STACK}" --yes
assert_live "after the deploy"
assert_state "after the deploy"
FIRST="$(versions)"
echo "    OK: AWS holds the values, state holds the references"

echo "==> Phase 2: a second deploy sends nothing"
run_cdkd "${LOCAL_DIST}" "${WORK}/again.log" deploy "${STACK}" --yes
[ "$(versions)" = "${FIRST}" ] || { echo "FAIL: the second deploy sent an update: $(versions)" >&2; exit 1; }
run_cdkd "${LOCAL_DIST}" "${WORK}/diff.log" diff "${STACK}" --recursive --fail

echo "==> Phase 3: the records and the AWS values an earlier cdkd left behind"
for row in secret secure public mapped nested; do
  # --cli-input-json: the CLI must not read the text as anything but a string.
  jq -n --arg n "cdkd-held-ref-out-${row}" --arg v "$(token_of "${row}")" \
    '{Name: $n, Value: $v, Type: "String", Overwrite: true}' >"${WORK}/put.json"
  aws ssm put-parameter --cli-input-json "file://${WORK}/put.json" --region "${REGION}" >/dev/null
done
STATE_COUNT=0
for key in $(state_keys); do
  aws s3 cp "s3://${STATE_BUCKET}/${key}" "${WORK}/old.json" --quiet
  # An earlier child was handed the text with no word on where it had been resolved.
  case "${key}" in *"~"*) child=true ;; *) child=false ;; esac
  jq --arg value "${PUBLIC_VALUE}" --arg token "${PUBLIC_TOKEN}" --argjson child "${child}" '
    walk(if type == "object" and $child and (.referenceProvenance | type) == "object"
      then .referenceProvenance |= map_values({}) else . end)
    | walk(if type == "object" then del(.throughParameter) elif . == $value then $token else . end)
  ' "${WORK}/old.json" >"${WORK}/older.json"
  if cmp -s <(jq -S . "${WORK}/old.json") <(jq -S . "${WORK}/older.json"); then
    echo "FAIL: ${key} records nothing that came through a parameter" >&2
    exit 1
  fi
  aws s3 cp "${WORK}/older.json" "s3://${STATE_BUCKET}/${key}" --quiet
  STATE_COUNT=$((STATE_COUNT + 1))
done
[ "${STATE_COUNT}" -eq 2 ] || { echo "FAIL: expected 2 state records, found ${STATE_COUNT}" >&2; exit 1; }
BEFORE="$(versions)"
run_cdkd "${LOCAL_DIST}" "${WORK}/diff-old.log" diff "${STACK}" --recursive
if ! grep -qF 'AWS may not hold this value; sent again' "${WORK}/diff-old.log"; then
  cat "${WORK}/diff-old.log" >&2
  echo "FAIL: cdkd diff does not announce the update" >&2
  exit 1
fi
run_cdkd "${LOCAL_DIST}" "${WORK}/heal.log" deploy "${STACK}" --yes
assert_live "after the upgrade deploy"
assert_state "after the upgrade deploy"
AFTER="$(versions)"
for row in ${ROWS}; do
  before="$(sed -n "s/^${row}=//p" <<<"${BEFORE}")"
  after="$(sed -n "s/^${row}=//p" <<<"${AFTER}")"
  want=$((before + 1))
  [ "${row}" != joined ] || want="${before}"
  if [ "${after}" != "${want}" ]; then
    echo "FAIL: ${row} went from version ${before} to ${after}, expected ${want}" >&2
    exit 1
  fi
done
echo "    OK: each value was sent once, in place"
run_cdkd "${LOCAL_DIST}" "${WORK}/settled.log" deploy "${STACK}" --yes
[ "$(versions)" = "${AFTER}" ] || { echo "FAIL: the values were sent a second time: $(versions)" >&2; exit 1; }
run_cdkd "${LOCAL_DIST}" "${WORK}/drift.log" drift "${STACK}"

echo "==> Phase 4: destroy"
LEFT_KEYS="$(state_keys)"
run_cdkd "${LOCAL_DIST}" "${WORK}/destroy.log" destroy "${STACK}" --force
for row in ${ROWS}; do
  assert_gone "SSM parameter ${row} still exists after destroy" aws ssm get-parameter --name "cdkd-held-ref-out-${row}" --region "${REGION}"
done
for key in ${LEFT_KEYS}; do
  assert_gone "state file ${key} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
for key in ${LEFT_KEYS}; do
  s3_purge_prefix_versions "${STATE_BUCKET}" "${key%state.json}" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "${key%state.json}" "parameter-held-reference state teardown"
done
assert_gone "secure input still exists after cleanup" aws ssm get-parameter --name "${SECURE_NAME}" --region "${REGION}"
assert_gone "public input still exists after cleanup" aws ssm get-parameter --name "${PUBLIC_NAME}" --region "${REGION}"

echo "[verify] PASS — a reference held by a parameter or a mapping reaches AWS as its value, once"
