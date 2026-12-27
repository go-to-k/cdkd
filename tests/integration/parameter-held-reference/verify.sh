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
ROTATED_VALUE="held-rotated-marker-9209"
OTHER_VALUE="held-other-marker-9209"
SECURE_VALUE="held-secure-marker-9209"
PUBLIC_VALUE="held-public-marker-9209"
SECRET_TOKEN="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pw}}"
SECURE_TOKEN="{{resolve:ssm-secure:${SECURE_NAME}:1}}"
PUBLIC_TOKEN="{{resolve:ssm:${PUBLIC_NAME}:1}}"
ROWS="secret secure public mapped joined nested own hidden hiddenjoined hiddennested hiddenown encoded encodednested"
MOVED_VALUE="${SECRET_VALUE}"
FUNCTION="cdkd-held-ref-out"
ROLE_NAME="cdkd-held-ref-out-role"
READ_BACK_ROWS="source readback readbackjoined"

expected_value() {
  case "$1" in
    secret | mapped | nested | own | hidden | hiddennested | hiddenown) echo "${SECRET_VALUE}" ;;
    secure) echo "${SECURE_VALUE}" ;;
    public) echo "${PUBLIC_VALUE}" ;;
    joined | hiddenjoined) echo "joined-${SECRET_VALUE}" ;;
    encoded | encodednested) printf '%s' "${MOVED_VALUE}" | base64 ;;
  esac
}
token_of() {
  case "$1" in
    secret | mapped | nested | own | hidden | hiddennested | hiddenown) echo "${SECRET_TOKEN}" ;;
    secure) echo "${SECURE_TOKEN}" ;;
    public) echo "${PUBLIC_TOKEN}" ;;
  esac
}
live() { # usage: live <row> <Environment.Variables.HELD|LastModified>
  aws lambda get-function-configuration --function-name "${FUNCTION}-$1" --region "${REGION}" \
    --query "$2" --output text
}
# A read can still answer with what a write replaced.
eventually() { # usage: eventually "<what>" <command...>
  local what="$1" attempt
  shift
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if "$@"; then return 0; fi
    [ "${attempt}" -eq 12 ] || sleep 5
  done
  echo "FAIL: ${what} did not become readable" >&2
  exit 1
}
holds() { # usage: holds <row> <value>
  [ "$(live "$1" Environment.Variables.HELD)" = "$2" ]
}
secret_is() { # usage: secret_is <value>, three reads in a row
  local n
  for n in 1 2 3; do
    [ "$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --region "${REGION}" \
      --query SecretString --output text 2>/dev/null)" = "{\"pw\":\"$1\",\"other\":\"${OTHER_VALUE}\"}" ] || return 1
  done
}
parameter_is() { # usage: parameter_is <name> <value>
  [ "$(aws ssm get-parameter --name "$1" --with-decryption --region "${REGION}" \
    --query Parameter.Value --output text 2>/dev/null)" = "$2" ]
}
read_back() { # each parameter's value and version, one per line
  local row out
  for row in ${READ_BACK_ROWS}; do
    out="$(aws ssm get-parameter --name "${FUNCTION}-${row}" --region "${REGION}" \
      --query 'join(`@`, [Parameter.Value, to_string(Parameter.Version)])' --output text)" || return 1
    printf '%s=%s\n' "${row}" "${out}"
  done
}
read_back_is() { # usage: read_back_is <value> <version>
  [ "$(read_back)" = "source=$1@$2
readback=$1@$2
readbackjoined=pre/$1@$2" ]
}
state_keys() {
  aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}" \
    --query "Contents[?ends_with(Key, '/${REGION}/state.json')].Key" --output text | tr '\t' '\n' | sed '/^None$/d'
}

cleanup() {
  set +eu
  local keys key row
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    keys="$(state_keys)"
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    # `noncurrent` only: after a failure the current record must survive.
    for key in ${keys}; do
      s3_purge_prefix_versions "${STATE_BUCKET}" "${key%state.json}" noncurrent
    done
  fi
  # What a failed destroy left behind.
  for row in ${ROWS}; do
    aws lambda delete-function --function-name "${FUNCTION}-${row}" --region "${REGION}" >/dev/null 2>&1
  done
  aws lambda delete-function --function-name "${FUNCTION}-typed" --region "${REGION}" >/dev/null 2>&1
  aws iam delete-role --role-name "${ROLE_NAME}" >/dev/null 2>&1
  for row in ${READ_BACK_ROWS}; do
    aws ssm delete-parameter --name "${FUNCTION}-${row}" --region "${REGION}" >/dev/null 2>&1
  done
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
    --secret-string "{\"pw\":\"${SECRET_VALUE}\",\"other\":\"${OTHER_VALUE}\"}" >/dev/null; then
    break
  fi
  [ "${attempt}" -lt 6 ] || { echo "FAIL: could not seed the secret" >&2; exit 1; }
  sleep 10
done
aws ssm put-parameter --name "${SECURE_NAME}" --type SecureString --value "${SECURE_VALUE}" \
  --region "${REGION}" >/dev/null
aws ssm put-parameter --name "${PUBLIC_NAME}" --type String --value "${PUBLIC_VALUE}" \
  --region "${REGION}" >/dev/null
eventually "the secret" secret_is "${SECRET_VALUE}"
eventually "the secure parameter" parameter_is "${SECURE_NAME}" "${SECURE_VALUE}"
eventually "the public parameter" parameter_is "${PUBLIC_NAME}" "${PUBLIC_VALUE}"

# What no output and no record may hold, plain or as Fn::Base64 gives it.
SECRETS="${SECRET_VALUE}|${SECURE_VALUE}|${ROTATED_VALUE}|${OTHER_VALUE}|$(printf '%s' "${SECRET_VALUE}" | base64)|$(printf '%s' "${OTHER_VALUE}" | base64)"
run_cdkd() { # usage: run_cdkd <cli> <log> <args...>
  local cli="$1" log="$2" rc=0
  shift 2
  node "${cli}" "$@" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" \
    >"${log}" 2>&1 || rc=$?
  if grep -qE "${SECRETS}" "${log}"; then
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
  local row got attempt
  for row in ${ROWS}; do
    for attempt in 1 2 3 4 5 6; do
      got="$(live "${row}" Environment.Variables.HELD)"
      [ "${got}" != "$(expected_value "${row}")" ] || break
      [ "${attempt}" -eq 6 ] || sleep 5
    done
    case "${got}" in
      "$(expected_value "${row}")") ;;
      *'{{resolve:'*) echo "FAIL: $1: ${row} holds the text of a reference on AWS" >&2; exit 1 ;;
      *) echo "FAIL: $1: ${row} holds another value than expected on AWS (withheld)" >&2; exit 1 ;;
    esac
  done
}
assert_state() {
  local key
  : >"${WORK}/state.json"
  for key in $(state_keys); do
    aws s3 cp "s3://${STATE_BUCKET}/${key}" - >>"${WORK}/state.json"
  done
  if grep -qE "${SECRETS}" "${WORK}/state.json"; then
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
# The time of each function's last update, once two reads 5 seconds apart agree.
sent_at() {
  local row now before="" attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
    now="$(for row in ${ROWS}; do echo "${row}=$(live "${row}" LastModified)"; done)"
    [ "${now}" != "${before}" ] || break
    before="${now}"
    sleep 5
  done
  echo "${now}"
}

echo "==> Phase 0: an SSM-typed parameter that names a SecureString is refused"
rc=0
HELD_SSM_TYPED=secure node "${LOCAL_DIST}" deploy "${STACK}" --yes --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" >"${WORK}/refused.log" 2>&1 || rc=$?
if grep -qE "${SECRETS}" "${WORK}/refused.log"; then
  echo "FAIL: the output of the refused deploy holds a secret value (output withheld)" >&2
  exit 1
fi
if [ "${rc}" -eq 0 ] || ! grep -qF 'It is a SecureString' "${WORK}/refused.log" ||
  ! grep -qF 'template parameter TypedSecure' "${WORK}/refused.log"; then
  cat "${WORK}/refused.log" >&2
  echo "FAIL: the deploy did not refuse the SecureString by name (exit ${rc})" >&2
  exit 1
fi
assert_gone "the refused deploy created role ${ROLE_NAME}" aws iam get-role --role-name "${ROLE_NAME}"
[ -z "$(state_keys)" ] || { echo "FAIL: the refused deploy wrote a state record" >&2; exit 1; }
echo "    OK: refused before anything was created"

echo "==> Phase 1: deploy"
run_cdkd "${LOCAL_DIST}" "${WORK}/deploy.log" deploy "${STACK}" --yes
assert_live "after the deploy"
assert_state "after the deploy"
FIRST="$(sent_at)"
echo "    OK: AWS holds the values, state holds the references"

echo "==> Phase 2: a second deploy sends nothing"
run_cdkd "${LOCAL_DIST}" "${WORK}/again.log" deploy "${STACK}" --yes
[ "$(sent_at)" = "${FIRST}" ] || { echo "FAIL: the second deploy sent an update: $(sent_at)" >&2; exit 1; }
run_cdkd "${LOCAL_DIST}" "${WORK}/diff.log" diff "${STACK}" --recursive --fail
read_back_is "${SECRET_VALUE}" 1 || { echo "FAIL: a value read back was sent again (values withheld)" >&2; exit 1; }

echo "==> Phase 3: the records and the AWS values an earlier cdkd left behind"
for row in secret secure public mapped nested own hidden hiddennested hiddenown; do
  jq -n --arg v "$(token_of "${row}")" '{Variables: {HELD: $v}}' >"${WORK}/env.json"
  aws lambda update-function-configuration --function-name "${FUNCTION}-${row}" \
    --environment "file://${WORK}/env.json" --region "${REGION}" >/dev/null
  aws lambda wait function-updated --function-name "${FUNCTION}-${row}" --region "${REGION}"
  eventually "the text in ${row}" holds "${row}" "$(token_of "${row}")"
done
# The MAC an earlier cdkd recorded for Hidden: of the text, as that is what it sent.
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/top.json" --quiet
HIDDEN_KEY="$(jq -er '.resources.Hidden.noEchoValueMacs.Environment.HiddenText
  | capture("^kms-hmac-sha256:(?<key>arn:.*):[^:]+$").key' "${WORK}/top.json")"
INSTANCE="$(jq -er '.stackInstanceId' "${WORK}/top.json")"
printf 'cdkd-noecho-mac/v1\0instance\0%s\0HiddenText\0s\0%s' "${INSTANCE}" "${SECRET_TOKEN}" \
  >"${WORK}/mac-message"
TEXT_MAC="$(aws kms generate-mac --key-id "${HIDDEN_KEY}" --mac-algorithm HMAC_SHA_256 \
  --message "fileb://${WORK}/mac-message" --region "${REGION}" --query Mac --output text)"
[ -n "${TEXT_MAC}" ] || { echo "FAIL: no MAC of the text" >&2; exit 1; }
STATE_COUNT=0
for key in $(state_keys); do
  aws s3 cp "s3://${STATE_BUCKET}/${key}" "${WORK}/old.json" --quiet
  # A first deploy that only sent text recorded no provenance, a later write an empty entry;
  # what was joined had been resolved, and names its Region. A NoEcho value left the mask. Hidden
  # keeps the MAC of the text; the others have none, so AWS is what tells the text from the value.
  case "${key}" in *"~"*) child=true ;; *) child=false ;; esac
  jq --arg value "${PUBLIC_VALUE}" --arg token "${PUBLIC_TOKEN}" --argjson child "${child}" \
    --arg mac "kms-hmac-sha256:${HIDDEN_KEY}:${TEXT_MAC}" '
    .resources |= with_entries(
      # An earlier cdkd did not record which reference stands behind a mask.
      del(.value.maskedPropertySpelledFingerprints) |
      if .key == "Hidden" then .value.noEchoValueMacs.Environment.HiddenText = $mac
      elif .key == "HiddenNested" or .key == "HiddenOwn" or .key == "Child"
        then del(.value.noEchoValueMacs) else . end
      | if (.value.referenceProvenance | type) != "object" or .key == "Joined" or .key == "Encoded" or .key == "EncodedNested"
        or .value.resourceType == "AWS::SSM::Parameter" then .
      elif $child then .value.referenceProvenance |= map_values({})
      else del(.value.referenceProvenance) end)
    | walk(if type == "object" then del(.throughParameter) elif . == $value then $token else . end)
  ' "${WORK}/old.json" >"${WORK}/older.json"
  if cmp -s <(jq -S . "${WORK}/old.json") <(jq -S . "${WORK}/older.json"); then
    echo "FAIL: ${key} records nothing that came through a parameter" >&2
    exit 1
  fi
  aws s3 cp "${WORK}/older.json" "s3://${STATE_BUCKET}/${key}" --quiet
  STATE_COUNT=$((STATE_COUNT + 1))
done
[ "${STATE_COUNT}" -eq 3 ] || { echo "FAIL: expected 3 state records, found ${STATE_COUNT}" >&2; exit 1; }
BEFORE="$(sent_at)"
run_cdkd "${LOCAL_DIST}" "${WORK}/diff-old.log" diff "${STACK}" --recursive
if ! grep -qF 'AWS may not hold this value; sent again' "${WORK}/diff-old.log"; then
  cat "${WORK}/diff-old.log" >&2
  echo "FAIL: cdkd diff does not announce the update" >&2
  exit 1
fi
for row in Nested Own; do
  if ! awk -v head="[~] ${row} (" 'index($0, " (AWS::") { on = index($0, head) > 0 } on' \
    "${WORK}/diff-old.log" | grep -qF 'AWS may not hold this value; sent again'; then
    cat "${WORK}/diff-old.log" >&2
    echo "FAIL: cdkd diff does not announce the update of ${row} in the nested stack" >&2
    exit 1
  fi
done
# Only its MAC tells that of Hidden: the diff does not read AWS.
if ! grep -qE 'Hidden\.Environment.*hold the text of a' "${WORK}/diff-old.log"; then
  cat "${WORK}/diff-old.log" >&2
  echo "FAIL: cdkd diff does not say that Hidden holds the text of a reference" >&2
  exit 1
fi
run_cdkd "${LOCAL_DIST}" "${WORK}/heal.log" deploy "${STACK}" --yes
assert_live "after the upgrade deploy"
assert_state "after the upgrade deploy"
AFTER="$(sent_at)"
for row in ${ROWS}; do
  before="$(sed -n "s/^${row}=//p" <<<"${BEFORE}")"
  after="$(sed -n "s/^${row}=//p" <<<"${AFTER}")"
  case "${row}" in joined | hiddenjoined | encoded | encodednested) right=true ;; *) right=false ;; esac
  if "${right}"; then
    [ "${after}" = "${before}" ] || { echo "FAIL: ${row} was sent again, though it was right" >&2; exit 1; }
  elif [ "${after}" = "${before}" ]; then
    echo "FAIL: ${row} was not sent" >&2
    exit 1
  fi
done
echo "    OK: each value was sent once, in place"
run_cdkd "${LOCAL_DIST}" "${WORK}/settled.log" deploy "${STACK}" --yes
[ "$(sent_at)" = "${AFTER}" ] || { echo "FAIL: the values were sent a second time: $(sent_at)" >&2; exit 1; }
run_cdkd "${LOCAL_DIST}" "${WORK}/drift.log" drift "${STACK}"
for row in Encoded EncodedNested; do
  if ! grep -qE "(^|[^A-Za-z])${row}([^A-Za-z]|$)" "${WORK}/drift.log"; then
    cat "${WORK}/drift.log" >&2
    echo "FAIL: cdkd drift does not name ${row}, which it does not compare" >&2
    exit 1
  fi
done

echo "==> Phase 4: a parameter pointed at another secret value"
BEFORE="${AFTER}"
export HELD_MOVED_FIELD=other
MOVED_VALUE="${OTHER_VALUE}"
run_cdkd "${LOCAL_DIST}" "${WORK}/diff-moved.log" diff "${STACK}" --recursive
if ! grep -qF 'Encoded (AWS::Lambda::Function)' "${WORK}/diff-moved.log"; then
  cat "${WORK}/diff-moved.log" >&2
  echo "FAIL: cdkd diff does not show the function that reads the moved reference" >&2
  exit 1
fi
run_cdkd "${LOCAL_DIST}" "${WORK}/moved.log" deploy "${STACK}" --yes
assert_live "after the reference moved"
assert_state "after the reference moved"
AFTER="$(sent_at)"
for row in ${ROWS}; do
  before="$(sed -n "s/^${row}=//p" <<<"${BEFORE}")"
  after="$(sed -n "s/^${row}=//p" <<<"${AFTER}")"
  case "${row}" in
    encoded | encodednested)
      [ "${after}" != "${before}" ] || { echo "FAIL: ${row} was not sent" >&2; exit 1; } ;;
    *)
      [ "${after}" = "${before}" ] || { echo "FAIL: ${row} was sent, though it did not change" >&2; exit 1; } ;;
  esac
done
run_cdkd "${LOCAL_DIST}" "${WORK}/moved-settled.log" deploy "${STACK}" --yes
[ "$(sent_at)" = "${AFTER}" ] || { echo "FAIL: the moved values were sent a second time: $(sent_at)" >&2; exit 1; }

run_cdkd "${LOCAL_DIST}" "${WORK}/moved-drift.log" drift "${STACK}"

echo "==> Phase 5: a rotated secret is not a change"
aws secretsmanager put-secret-value --secret-id "${SECRET_NAME}" --region "${REGION}" \
  --secret-string "{\"pw\":\"${ROTATED_VALUE}\",\"other\":\"${OTHER_VALUE}\"}" >/dev/null
eventually "the rotated secret" secret_is "${ROTATED_VALUE}"
run_cdkd "${LOCAL_DIST}" "${WORK}/rotated.log" deploy "${STACK}" --yes
[ "$(sent_at)" = "${AFTER}" ] || { echo "FAIL: a rotation alone sent an update: $(sent_at)" >&2; exit 1; }
if ! grep -qE 'Hidden.*rotated' "${WORK}/rotated.log"; then
  cat "${WORK}/rotated.log" >&2
  echo "FAIL: the deploy does not say that the secret was rotated" >&2
  exit 1
fi

read_back_is "${SECRET_VALUE}" 1 || { echo "FAIL: a rotation alone sent a value read back (values withheld)" >&2; exit 1; }
export HELD_SOURCE_DESCRIPTION=two
run_cdkd "${LOCAL_DIST}" "${WORK}/source.log" deploy "${STACK}" --yes
# The versions the first deploy recorded tell the next one which readers hold the old value.
run_cdkd "${LOCAL_DIST}" "${WORK}/followed.log" deploy "${STACK}" --yes
eventually "the rotated value in each reader" read_back_is "${ROTATED_VALUE}" 2
run_cdkd "${LOCAL_DIST}" "${WORK}/followed-settled.log" deploy "${STACK}" --yes
read_back_is "${ROTATED_VALUE}" 2 || { echo "FAIL: the rotated value was sent a second time (values withheld)" >&2; exit 1; }

echo "==> Phase 6: destroy"
LEFT_KEYS="$(state_keys)"
run_cdkd "${LOCAL_DIST}" "${WORK}/destroy.log" destroy "${STACK}" --force
for row in ${ROWS}; do
  assert_gone "function ${row} still exists after destroy" aws lambda get-function-configuration --function-name "${FUNCTION}-${row}" --region "${REGION}"
done
assert_gone "role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
for row in ${READ_BACK_ROWS}; do
  assert_gone "parameter ${row} still exists after destroy" aws ssm get-parameter --name "${FUNCTION}-${row}" --region "${REGION}"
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

# A force-deleted secret stays readable for a moment.
for attempt in 1 2 3 4 5 6; do
  if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
    break
  fi
  [ "${attempt}" -lt 6 ] || { echo "FAIL: secret input still exists after cleanup" >&2; exit 1; }
  sleep 10
done

echo "[verify] PASS — a reference held by a parameter or a mapping reaches AWS as its value, once"
