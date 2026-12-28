#!/usr/bin/env bash
# Never print a key or pass it as an argument (`ps` shows argv): compare via `grep -F -f` on a
# mode-600 file in a mode-700 directory.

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

STACK="CdkdIamAccessKeyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
CHILD_STACK="${STACK}~NestedKeyChild"
CHILD_STATE_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
CHILD_PREFIX="$(s3_stack_prefix "${CHILD_STACK}" "${REGION}")"
CONSUMER="CdkdIamAccessKeyConsumer"
CONSUMER_PREFIX="$(s3_stack_prefix "${CONSUMER}" "${REGION}")"
# The exports index is shared with other stacks: purge it by KEY only, and noncurrent versions
# only.
INDEX_KEY="cdkd/_index/${REGION}/exports.json"
NESTED_PARAM="/cdkd-iam-access-key/nested-key-7409"
IMPORTED_PARAM="/cdkd-iam-access-key/imported-key-7409"
JOIN_PARAM="/cdkd-iam-access-key/imported-join-7831"
KEY_EXPORT_NAME="CdkdIamAccessKeySecretExport-7409"

USER_NAME="cdkd-iam-access-key-user"
RENAMED_USER_NAME="cdkd-iam-access-key-renamed"
# The nested key needs its own user: IAM allows two keys per user, and the rotation needs the
# spare slot on USER_NAME.
NESTED_USER_NAME="cdkd-iam-access-key-nested-user"
LATE_PARAM="/cdkd-iam-access-key/late-reader-8832"
GROUP_NAME="cdkd-iam-access-key-group"
OOB_USER="cdkd-iam-access-key-oob-6750"
MOVED_PATH="/cdkd-moved/"
SECRET_NAME="cdkd-iam-access-key-secret"
LOGIN_SECRET_NAME="cdkd-iam-access-key-login-password"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

list_keys() {
  aws iam list-access-keys --user-name "${USER_NAME}" \
    --query 'AccessKeyMetadata[].[AccessKeyId,Status]' --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DRIFT_OUT:-}"
  # Remove the out-of-band user first: a group with a member refuses destroy.
  aws iam remove-user-from-group --group-name "${GROUP_NAME}" --user-name "${OOB_USER}" >/dev/null 2>&1
  aws iam delete-user --user-name "${OOB_USER}" >/dev/null 2>&1
  if [ -x "${LOCAL_DIST}" ]; then
    # Destroy the consumer first: its import holds the parent's export.
    node "${LOCAL_DIST}" state destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # Noncurrent only: this also runs pre-run and from traps, where a live state.json may be the
    # only record of standing resources.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX:-}" noncurrent || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_PREFIX:-}" noncurrent || true
    s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY:-}" noncurrent || true
  fi
  local kid user
  for user in "${USER_NAME}" "${RENAMED_USER_NAME}" "${NESTED_USER_NAME}"; do
    for kid in $(aws iam list-access-keys --user-name "${user}" \
      --query 'AccessKeyMetadata[].AccessKeyId' --output text 2>/dev/null); do
      aws iam delete-access-key --user-name "${user}" --access-key-id "${kid}" >/dev/null 2>&1
    done
  done
  aws iam delete-login-profile --user-name "${USER_NAME}" >/dev/null 2>&1
  aws iam delete-user --user-name "${USER_NAME}" >/dev/null 2>&1
  aws iam delete-login-profile --user-name "${RENAMED_USER_NAME}" >/dev/null 2>&1
  aws iam delete-user --user-name "${RENAMED_USER_NAME}" >/dev/null 2>&1
  aws iam delete-user --user-name "${NESTED_USER_NAME}" >/dev/null 2>&1
  # The Phase 2c inline policy makes DeleteGroup fail unless removed first.
  aws iam delete-group-policy --group-name "${GROUP_NAME}" --policy-name cdkd-7538-companion >/dev/null 2>&1
  aws iam delete-group --group-name "${GROUP_NAME}" >/dev/null 2>&1
  # Delete the secret without a recovery window: a scheduled deletion blocks the next run's
  # same-name create.
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  aws secretsmanager delete-secret --secret-id "${LOGIN_SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${NESTED_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${IMPORTED_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${JOIN_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${LATE_PARAM}" --region "${REGION}" >/dev/null 2>&1
  rm -f "${CMD_OUT:-}" "${CMD_SHOWN:-}"
  [ -n "${WORK_7538:-}" ] && rm -rf "${WORK_7538}"
  [ -n "${WORK_8832:-}" ] && rm -rf "${WORK_8832}"
  [ -n "${NEEDLE_DIR:-}" ] && rm -rf "${NEEDLE_DIR}"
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

NEEDLE_DIR=$(mktemp -d)
chmod 700 "${NEEDLE_DIR}"
NEEDLE_FILE="${NEEDLE_DIR}/keys"
LOGIN_NEEDLE_FILE="${NEEDLE_DIR}/login-password"
KNOWN_SECRETS=""
remember_secret() { # usage: remember_secret <value>
  if [ -n "$1" ]; then
    KNOWN_SECRETS="${KNOWN_SECRETS}$1"$'\n'
  fi
}
read_needle() { # usage: read_needle aws <service> <read-verb> [args...]
  local out
  if out="$("$@" 2>&1)"; then
    printf '%s\n' "${out}"
    return 0
  fi
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && return 0
  # A refused destroy still force-deletes the secret; AWS answers this until the delete finishes.
  grep -qF 'because it was marked for deletion' <<<"${out}" && return 0
  echo "FAIL: could not read a key to compare against ($2 $3): ${out}" >&2
  exit 1
}
key_needles() {
  local stage
  for stage in AWSCURRENT AWSPREVIOUS; do
    read_needle aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --version-stage "${stage}" \
      --region "${REGION}" --query 'SecretString' --output text
  done
  read_needle aws ssm get-parameter --name "${NESTED_PARAM}" --region "${REGION}" \
    --query 'Parameter.Value' --output text
  printf '%s' "${KNOWN_SECRETS}"
}
refresh_needles() { # usage: refresh_needles <label>
  local raw
  raw=$(key_needles) || { echo "FAIL: $1: could not collect the keys to compare against (output withheld)" >&2; exit 1; }
  (umask 077 && awk 'length($0) >= 20' <<<"${raw}" >"${NEEDLE_FILE}")
  [ -s "${NEEDLE_FILE}" ]
}
refresh_needles_strict() { # usage: refresh_needles_strict <label>
  refresh_needles "$1" || { echo "FAIL: $1: no key to compare against (the check would be vacuous)" >&2; exit 1; }
}
holds_key() { # usage: holds_key <file>|-
  grep -qF -f "${NEEDLE_FILE}" -- "$1"
}
assert_state_keyless() { # usage: assert_state_keyless <label> <state key>...
  local label="$1" key body
  shift
  refresh_needles_strict "${label}"
  for key in "$@"; do
    body=$(aws s3 cp "s3://${STATE_BUCKET}/${key}" -) ||
      { echo "FAIL: ${label}: could not read s3://${STATE_BUCKET}/${key}" >&2; exit 1; }
    [ -n "${body}" ] || { echo "FAIL: ${label}: s3://${STATE_BUCKET}/${key} is empty" >&2; exit 1; }
    if holds_key - <<<"${body}"; then
      echo "FAIL: ${label}: s3://${STATE_BUCKET}/${key} holds a SecretAccessKey in plaintext (value withheld; go-to-k/cdkd#8832)" >&2
      exit 1
    fi
  done
}
assert_state_shape() { # usage: assert_state_shape <label> <state key> <jq boolean>
  local got
  got=$(aws s3 cp "s3://${STATE_BUCKET}/$2" - | jq -r "$3") ||
    { echo "FAIL: $1: could not read or evaluate s3://${STATE_BUCKET}/$2" >&2; exit 1; }
  [ "${got}" = "true" ] || { echo "FAIL: $1 (got ${got}; values withheld)" >&2; exit 1; }
}
PARENT_MASKED='.resources.CiKey.attributes.SecretAccessKey == "***"
  and ((.resources.CiKey.noEchoAttributeNames // []) | index("SecretAccessKey") != null)
  and .resources.CiSecret.properties.SecretString == "***"
  and .resources.NestedKeyParam.properties.Value == "***"
  and .outputs.KeySecretExport == "***"'
CHILD_MASKED='.resources.NestedKey.attributes.SecretAccessKey == "***"
  and ((.resources.NestedKey.noEchoAttributeNames // []) | index("SecretAccessKey") != null)'
INDEX_MASKED=".exports[\"${KEY_EXPORT_NAME}\"].value == \"***\""
# The template outputs the key on purpose (KeySecretExport), so that one row of deploy output is
# dropped unjudged.
CMD_OUT=$(mktemp)
CMD_SHOWN=$(mktemp)
print_if_keyless() { # usage: print_if_keyless <label> <file>; returns 1 (output withheld) when no key can be read
  if ! refresh_needles "$1"; then
    echo "FAIL: $1: no key could be read from AWS to check the output against (output withheld)" >&2
    return 1
  fi
  grep -vF '.KeySecretExport = ' "$2" >"${CMD_SHOWN}" || true
  if [ "$(grep -cF '.KeySecretExport = ' "$2" || true)" -gt 1 ]; then
    echo "FAIL: $1 printed more than one KeySecretExport line (output withheld)" >&2
    exit 1
  fi
  if holds_key "${CMD_SHOWN}"; then
    echo "FAIL: $1 printed a SecretAccessKey in clear text (output withheld)" >&2
    exit 1
  fi
  cat "${CMD_SHOWN}"
}
run_guarded() { # usage: run_guarded <label> <command...>; output printed only once checked
  local label="$1" rc=0
  shift
  "$@" >"${CMD_OUT}" 2>&1 || rc=$?
  print_if_keyless "${label}" "${CMD_OUT}" || { echo "FAIL: ${label} exited ${rc}" >&2; exit 1; }
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: ${label} exited ${rc}" >&2
    exit 1
  fi
}

NO_MODES=(env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_PATH_ROLLBACK -u CDKD_TEST_ROTATE
  -u CDKD_TEST_LATE_READER -u CDKD_TEST_SECRET_SUFFIX -u CDKD_TEST_CONSUMER_SUFFIX
  -u CDKD_TEST_SECRET_DESCRIPTION -u CDKD_TEST_SECRET_JSON -u CDKD_TEST_USER_RENAME)

assert_join_masked() { # usage: assert_join_masked <prefix|whole> <label>
  grep -qF 'Resolved Fn::Join' "${CMD_SHOWN}" ||
    { echo "FAIL: $2 printed no Resolved Fn::Join line (sentinel)" >&2; exit 1; }
  if grep -F 'prefix-7831-' "${CMD_SHOWN}" | grep -vqF 'prefix-7831-***'; then
    echo "FAIL: a line of $2 prints the Fn::Join prefix without the masked key" >&2
    exit 1
  fi
  case "$1" in
    prefix)
      grep -qF 'prefix-7831-***' "${CMD_SHOWN}" ||
        { echo "FAIL: $2 printed no prefix-7831-*** line" >&2; exit 1; } ;;
    whole)
      grep -qE 'Resolved Fn::Join: (prefix-7831-)?\*\*\*$' "${CMD_SHOWN}" ||
        { echo "FAIL: $2 printed no masked Fn::Join line" >&2; exit 1; } ;;
    *) echo "FAIL: assert_join_masked: unknown shape $1" >&2; exit 1 ;;
  esac
}

# Deploy both stacks in ONE run: a cross-stack reader gets the key only in the run that creates
# it.
echo "==> Phase 1: deploy --all (user + access key + secret holding SecretAccessKey, and the consumer stack)"
run_guarded "Phase 1 deploy --all" "${NO_MODES[@]}" node "${LOCAL_DIST}" deploy --all \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes --verbose
assert_join_masked whole "the consumer's create deploy (--all --verbose)"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${CONSUMER}/${REGION}/state.json" >/dev/null ||
  { echo "FAIL: Phase 1: --all did not deploy ${CONSUMER} (no state at cdkd/${CONSUMER}/${REGION}/state.json)" >&2; exit 1; }

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

KEY_ID_1=$(printf '%s' "${STATE}" | python3 -c "import json,sys; s=json.load(sys.stdin); [print(r['physicalId']) for r in s['resources'].values() if r['resourceType']=='AWS::IAM::AccessKey']")
if [ -z "${KEY_ID_1}" ]; then
  echo "FAIL: no AWS::IAM::AccessKey resource in state after deploy" >&2
  exit 1
fi

KEYS=$(list_keys)
if ! grep -q "${KEY_ID_1}[[:space:]]*Active" <<<"${KEYS}"; then
  echo "FAIL: access key ${KEY_ID_1} is not Active on AWS after create (got: ${KEYS})" >&2
  exit 1
fi
echo "    OK: access key ${KEY_ID_1} exists and is Active"

SECRET_VALUE_1=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
if ! grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${SECRET_VALUE_1}"; then
  echo "FAIL: secret value is not a 40-char IAM secret access key (got length: ${#SECRET_VALUE_1})" >&2
  exit 1
fi
if grep -q 'Fn::GetAtt\|Token' <<<"${SECRET_VALUE_1}"; then
  echo "FAIL: secret value carries an unresolved intrinsic: ${SECRET_VALUE_1}" >&2
  exit 1
fi
remember_secret "${SECRET_VALUE_1}"
echo "    OK: secret holds a resolved 40-char SecretAccessKey"
NESTED_SECRET=$(aws ssm get-parameter --name "${NESTED_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if ! grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${NESTED_SECRET}" || [ "${NESTED_SECRET}" = "${SECRET_VALUE_1}" ]; then
  echo "FAIL: ${NESTED_PARAM} does not hold the nested child's own 40-char SecretAccessKey (length: ${#NESTED_SECRET})" >&2
  exit 1
fi
remember_secret "${NESTED_SECRET}"
echo "    OK: the parent's SSM parameter holds the nested child's SecretAccessKey"

echo "==> Phase 1a: state holds every SecretAccessKey only as *** (go-to-k/cdkd#8832)"
assert_state_keyless "Phase 1a" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1a: the parent's key, secret, nested parameter or exported Output is not stored as ***" \
  "${STATE_KEY}" "${PARENT_MASKED}"
assert_state_shape "Phase 1a: the nested child's key is not stored as ***" "${CHILD_STATE_KEY}" "${CHILD_MASKED}"
assert_state_shape "Phase 1a: the exports index entry ${KEY_EXPORT_NAME} is not stored as ***" \
  "${INDEX_KEY}" "${INDEX_MASKED}"
echo "    OK: parent and nested child state and the exports index hold the keys only as ***, with SecretAccessKey named NoEcho"

echo "==> Phase 1c: cdkd diff / state output must not print the SecretAccessKey"
assert_no_key() { # usage: assert_no_key <label> <file> <rc>
  refresh_needles_strict "$1"
  if holds_key "$2"; then
    echo "FAIL: $1 printed a SecretAccessKey in clear text (output withheld)" >&2
    exit 1
  fi
  if [ "$3" -ne 0 ]; then
    echo "FAIL: $1 exited $3:" >&2
    cat "$2" >&2
    exit 1
  fi
}
DIFF_OUT=$(mktemp)
for mode in ROTATE SECRET_SUFFIX; do
  for fmt in text json; do
    extra=()
    rc=0
    [ "${fmt}" = json ] && extra=(--json)
    env -u CDKD_TEST_UPDATE "CDKD_TEST_${mode}=true" node "${LOCAL_DIST}" diff "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" ${extra[@]+"${extra[@]}"} >"${DIFF_OUT}" 2>&1 || rc=$?
    assert_no_key "cdkd diff (${mode}, ${fmt})" "${DIFF_OUT}" "${rc}"
    grep -q 'SecretString' "${DIFF_OUT}" || { echo "FAIL: cdkd diff (${mode}, ${fmt}) reported no SecretString change" >&2; cat "${DIFF_OUT}" >&2; exit 1; }
  done
done
rc=0
env -u CDKD_TEST_UPDATE CDKD_TEST_SECRET_SUFFIX=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_OUT}" 2>&1 || rc=$?
assert_no_key "cdkd diff (SECRET_SUFFIX, text)" "${DIFF_OUT}" "${rc}"
grep -qF 'new: "***-x"' "${DIFF_OUT}" || { echo "FAIL: the suffixed SecretString's new side is not shown as \"***-x\"" >&2; exit 1; }
rc=0
node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_OUT}" 2>&1 || rc=$?
assert_no_key "cdkd state show" "${DIFF_OUT}" "${rc}"
grep -qE '^ +SecretAccessKey: "?\*\*\*"?$' "${DIFF_OUT}" || { echo "FAIL: cdkd state show does not render the SecretAccessKey as the stored ***" >&2; exit 1; }
rc=0
node "${LOCAL_DIST}" state resources "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DIFF_OUT}" 2>&1 || rc=$?
assert_no_key "cdkd state resources --json" "${DIFF_OUT}" "${rc}"
grep -qF '"SecretAccessKey"' "${DIFF_OUT}" || { echo "FAIL: cdkd state resources --json lists no SecretAccessKey attribute" >&2; exit 1; }
echo "    OK: diff (rotation and suffix, text and --json) and state commands print the key masked"

echo "==> Phase 1d: Output-propagated credentials stay masked (issue #7409)"
INDEX_VALUE_MASKED=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - |
  jq -r --arg n "${KEY_EXPORT_NAME}" '(.exports[$n].value // "absent") == "***"') || exit 1
if [ "${INDEX_VALUE_MASKED}" != "true" ]; then
  echo "FAIL: the exports index entry ${KEY_EXPORT_NAME} does not hold the key as ***" >&2
  exit 1
fi
run_guarded "Phase 1d consumer no-change deploy" "${NO_MODES[@]}" \
  node "${LOCAL_DIST}" deploy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose
assert_join_masked prefix "the consumer's no-change deploy --verbose"
IMPORTED_SECRET=$(aws ssm get-parameter --name "${IMPORTED_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${IMPORTED_SECRET}" != "${SECRET_VALUE_1}" ]; then
  echo "FAIL: ${IMPORTED_PARAM} does not hold the exported SecretAccessKey (premise; length: ${#IMPORTED_SECRET})" >&2
  exit 1
fi
JOINED_SECRET=$(aws ssm get-parameter --name "${JOIN_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${JOINED_SECRET}" != "prefix-7831-${SECRET_VALUE_1}" ]; then
  echo "FAIL: ${JOIN_PARAM} does not hold the prefixed SecretAccessKey (premise; length: ${#JOINED_SECRET})" >&2
  exit 1
fi
unset IMPORTED_SECRET JOINED_SECRET
assert_state_keyless "Phase 1d" "cdkd/${CONSUMER}/${REGION}/state.json"
assert_state_shape "Phase 1d: the consumer's ImportedKeyParam / ImportedJoinParam Value is not stored as ***" \
  "cdkd/${CONSUMER}/${REGION}/state.json" \
  '.resources.ImportedKeyParam.properties.Value == "***" and .resources.ImportedJoinParam.properties.Value == "***"'
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" >/dev/null ||
  { echo "FAIL: no nested child state at s3://${STATE_BUCKET}/${CHILD_STATE_KEY} (premise)" >&2; exit 1; }
MARKED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
  jq -r '[.resources.NestedKeyChild.attributes // {} | to_entries[] | select((.key | startswith("Outputs.")) and (.key | endswith("SecretAccessKey")))] | (length == 1 and all(.value == "***"))') || exit 1
if [ "${MARKED}" != "true" ]; then
  echo "FAIL: the NestedKeyChild row's credential-carrying Outputs attribute is not exactly one masked value (got ${MARKED:-nothing})" >&2
  exit 1
fi
for stack in "${STACK}" "${CONSUMER}"; do
  for fmt in text json; do
    extra=()
    rc=0
    [ "${fmt}" = json ] && extra=(--json)
    env -u CDKD_TEST_UPDATE CDKD_TEST_CONSUMER_SUFFIX=true node "${LOCAL_DIST}" diff "${stack}" -e \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" ${extra[@]+"${extra[@]}"} >"${DIFF_OUT}" 2>&1 || rc=$?
    assert_no_key "cdkd diff ${stack} (${fmt})" "${DIFF_OUT}" "${rc}"
    if ! grep -q 'Value' "${DIFF_OUT}" || ! grep -qF '"***-x"' "${DIFF_OUT}"; then
      echo "FAIL: cdkd diff ${stack} (${fmt}) shows no Value row with the masked new side \"***-x\":" >&2
      cat "${DIFF_OUT}" >&2
      exit 1
    fi
  done
done
for nested in "" --show-nested; do
  extra=()
  rc=0
  [ -n "${nested}" ] && extra=("${nested}")
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    ${extra[@]+"${extra[@]}"} >"${DIFF_OUT}" 2>&1 || rc=$?
  assert_no_key "cdkd state show ${nested:-(parent only)}" "${DIFF_OUT}" "${rc}"
  grep -qE '^ +Value: "?\*\*\*"?$' "${DIFF_OUT}" ||
    { echo "FAIL: cdkd state show ${nested:-(parent only)} does not render the nested key's Value as the stored ***" >&2; cat "${DIFF_OUT}" >&2; exit 1; }
done
run_guarded "Phase 1d consumer destroy" node "${LOCAL_DIST}" destroy "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "parameter ${IMPORTED_PARAM} still exists after the consumer's destroy" \
  aws ssm get-parameter --name "${IMPORTED_PARAM}" --region "${REGION}"
assert_gone "parameter ${JOIN_PARAM} still exists after the consumer's destroy" \
  aws ssm get-parameter --name "${JOIN_PARAM}" --region "${REGION}"
rm -f "${DIFF_OUT}"
echo "    OK: parent and consumer diffs (text and --json) and state show print neither key"

assert_refusal() { # usage: assert_refusal <label> <head> <line> <remedy> <sentinel ERE>; reads ${CMD_SHOWN}
  local plain
  plain=$(sed $'s/\x1b\\[[0-9;]*m//g' "${CMD_SHOWN}")
  if grep -qF -- "$2" <<<"${plain}" && grep -qF -- "$3" <<<"${plain}" && grep -qF -- "$4" <<<"${plain}"; then
    return 0
  fi
  if grep -qE -- "$5" <<<"${plain}"; then
    echo "FAIL: $1 names the reader and what it reads on one line but not in the expected refusal wording (sentinel: the wording drifted)" >&2
  else
    echo "FAIL: $1 printed no refusal matching: $3" >&2
  fi
  exit 1
}
CRED_HEAD="Cannot create, replace or update a resource that needs a credential AWS returns only when it is created:"
XSTACK_HEAD="Cannot create or update a resource that reads a value another stack's state holds only as ***:"

echo "==> Phase 1h: a new consumer of the masked export in a later run is refused (go-to-k/cdkd#8832)"
XSTACK_LINE="- ImportedKeyParam reads Fn::ImportValue '${KEY_EXPORT_NAME}'"
XSTACK_REMEDY="change its Serial property and deploy both stacks together"
XSTACK_SENTINEL="ImportedKeyParam.*${KEY_EXPORT_NAME}"
rc=0
"${NO_MODES[@]}" node "${LOCAL_DIST}" diff "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1h diff" "${CMD_OUT}"
[ "${rc}" -eq 0 ] || { echo "FAIL: Phase 1h: cdkd diff ${CONSUMER} exited ${rc}; the refusal is a warning there" >&2; exit 1; }
assert_refusal "Phase 1h: cdkd diff" "${XSTACK_HEAD}" "${XSTACK_LINE}" "${XSTACK_REMEDY}" "${XSTACK_SENTINEL}"
rc=0
"${NO_MODES[@]}" node "${LOCAL_DIST}" deploy "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1h deploy" "${CMD_OUT}"
[ "${rc}" -ne 0 ] || { echo "FAIL: Phase 1h: the later-run deploy of a new consumer of the masked export succeeded" >&2; exit 1; }
assert_refusal "Phase 1h: cdkd deploy" "${XSTACK_HEAD}" "${XSTACK_LINE}" "${XSTACK_REMEDY}" "${XSTACK_SENTINEL}"
assert_gone "Phase 1h: ${IMPORTED_PARAM} exists after the refused deploy (the refusal must precede any AWS write)" \
  aws ssm get-parameter --name "${IMPORTED_PARAM}" --region "${REGION}"
assert_gone "Phase 1h: ${JOIN_PARAM} exists after the refused deploy (the refusal must precede any AWS write)" \
  aws ssm get-parameter --name "${JOIN_PARAM}" --region "${REGION}"
assert_gone "Phase 1h: the refused deploy wrote ${CONSUMER}'s state" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${CONSUMER}/${REGION}/state.json"
assert_state_keyless "Phase 1h" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1h: the exports index entry ${KEY_EXPORT_NAME} is not stored as ***" \
  "${INDEX_KEY}" "${INDEX_MASKED}"
echo "    OK: diff warned, deploy refused before any write; neither parameter nor the consumer's state exists"

echo "==> Phase 1b: flip the login profile's PasswordResetRequired out of band, then drift"
LOGIN_PW=$(aws secretsmanager get-secret-value --secret-id "${LOGIN_SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
[ "${#LOGIN_PW}" -eq 32 ] || { echo "FAIL: the generated login password is ${#LOGIN_PW} characters, expected 32" >&2; exit 1; }
(umask 077 && printf '%s\n' "${LOGIN_PW}" >"${LOGIN_NEEDLE_FILE}")
if grep -qF -f "${LOGIN_NEEDLE_FILE}" <<<"${STATE}"; then
  echo "FAIL: the login password is in state.json in plaintext" >&2
  exit 1
fi
USER_ID=$(printf '%s' "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::User") | .key] | first // ""')
[ -n "${USER_ID}" ] || { echo "FAIL: no AWS::IAM::User in state" >&2; exit 1; }
DRIFT_OUT=$(mktemp)
user_drift() { # usage: user_drift; fills ${DRIFT_OUT}, prints the user's report bucket
  local rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_OUT}" || rc=$?
  case "${rc}" in 0 | 1 | 2) ;; *) echo "FAIL: cdkd drift exited ${rc}" >&2; exit 1 ;; esac
  if grep -qF -f "${LOGIN_NEEDLE_FILE}" -- "${DRIFT_OUT}"; then
    echo "FAIL: cdkd drift printed the login password (output withheld)" >&2
    exit 1
  fi
  jq -r --arg id "${USER_ID}" '[.[0] | to_entries[] | select((.value | type) == "array") | .key as $b | .value[]? | objects | select(.logicalId == $id) | $b] | join(",")' "${DRIFT_OUT}"
}
wait_reset_required() { # usage: wait_reset_required <true|false>
  local got="" _i
  for _i in $(seq 1 12); do
    got=$(aws iam get-login-profile --user-name "${USER_NAME}" --query 'LoginProfile.PasswordResetRequired' --output text) || return 1
    # `--output text` renders a boolean as True / False.
    [ "$(tr '[:upper:]' '[:lower:]' <<<"${got}")" = "$1" ] && return 0
    sleep 5
  done
  echo "FAIL: PasswordResetRequired is '${got}' 60s after setting it to $1" >&2
  exit 1
}
BUCKET=$(user_drift)
[ "${BUCKET}" = "clean" ] || { echo "FAIL: ${USER_ID} is '${BUCKET}' right after the deploy, expected clean" >&2; jq '.[0].drifted' "${DRIFT_OUT}" >&2; exit 1; }
if [ "$(printf '%s' "${STATE}" | jq -c --arg id "${USER_ID}" '.resources[$id].observedProperties.LoginProfile // null')" != '{"PasswordResetRequired":false}' ]; then
  echo "FAIL: the deploy-time baseline does not read the login profile back as {PasswordResetRequired: false}" >&2
  exit 1
fi
aws iam update-login-profile --user-name "${USER_NAME}" --password-reset-required
wait_reset_required true || { echo "FAIL: get-login-profile ${USER_NAME} failed while waiting for PasswordResetRequired=true" >&2; exit 1; }
BUCKET=$(user_drift)
if [ "${BUCKET}" != "drifted" ] ||
  ! jq -e --arg id "${USER_ID}" '[.[0].drifted[]? | select(.logicalId == $id) | .changes[]?.path] | index("LoginProfile.PasswordResetRequired") != null' "${DRIFT_OUT}" >/dev/null; then
  echo "FAIL: ${USER_ID} with PasswordResetRequired flipped out of band is '${BUCKET}', expected drifted at LoginProfile.PasswordResetRequired:" >&2
  jq --arg id "${USER_ID}" '.[0].drifted[]? | select(.logicalId == $id)' "${DRIFT_OUT}" >&2
  exit 1
fi
echo "    OK: the flipped PasswordResetRequired is drift at LoginProfile.PasswordResetRequired"
aws iam update-login-profile --user-name "${USER_NAME}" --no-password-reset-required
wait_reset_required false || { echo "FAIL: get-login-profile ${USER_NAME} failed while waiting for PasswordResetRequired=false" >&2; exit 1; }
BUCKET=$(user_drift)
[ "${BUCKET}" = "clean" ] || { echo "FAIL: ${USER_ID} is '${BUCKET}' once PasswordResetRequired is flipped back, expected clean" >&2; exit 1; }
unset LOGIN_PW
rm -f "${DRIFT_OUT}"
echo "    OK: flipped back by hand, the user compares clean again; the password reached no output"

echo "==> Phase 1e: a record holding the key in plaintext (pre-#8832 shape) is masked by deploy and by scrub"
WORK_8832=$(mktemp -d)
chmod 700 "${WORK_8832}"
plant_pre_8832_record() {
  local src="${WORK_8832}/state.json" dst="${WORK_8832}/planted.json" val="${WORK_8832}/value"
  aws s3api get-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" "${src}" >/dev/null
  (umask 077 && printf '%s' "${SECRET_VALUE_1}" >"${val}")
  jq --rawfile plant "${val}" '
    .resources.CiKey.attributes.SecretAccessKey = $plant
    | del(.resources.CiKey.noEchoAttributeNames)
    | .resources.CiSecret.properties.SecretString = $plant
    | del(.resources.CiSecret.noEchoLeaves, .resources.CiSecret.noEchoExactEchoLeaves,
          .resources.CiSecret.noEchoValueMacs,
          .resources.CiSecret.maskedPropertyFingerprints.SecretString,
          .resources.CiSecret.maskedPropertyInputFingerprints.SecretString)' "${src}" >"${dst}"
  aws s3api put-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --body "${dst}" \
    --content-type application/json >/dev/null
  rm -f "${src}" "${dst}" "${val}"
  assert_state_shape "Phase 1e premise: the planted record does not hold the key in plaintext" "${STATE_KEY}" \
    '(.resources.CiKey.attributes.SecretAccessKey | length) == 40
      and (.resources.CiKey | has("noEchoAttributeNames") | not)
      and .resources.CiSecret.properties.SecretString == .resources.CiKey.attributes.SecretAccessKey'
}
plant_pre_8832_record
run_guarded "Phase 1e no-change deploy" "${NO_MODES[@]}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_state_keyless "Phase 1e (after the no-change deploy)" "${STATE_KEY}" "${CHILD_STATE_KEY}"
assert_state_shape "Phase 1e: the no-change deploy did not mask the pre-#8832 record" "${STATE_KEY}" "${PARENT_MASKED}"
echo "    OK: a no-change deploy masked the planted record"
plant_pre_8832_record
run_guarded "Phase 1e scrub" "${NO_MODES[@]}" node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
assert_state_keyless "Phase 1e (after cdkd scrub)" "${STATE_KEY}" "${CHILD_STATE_KEY}"
assert_state_shape "Phase 1e: cdkd scrub did not mask the pre-#8832 record" "${STATE_KEY}" "${PARENT_MASKED}"
rm -rf "${WORK_8832}"
echo "    OK: cdkd scrub masked the planted record"

echo "==> Phase 1f: a new reader of the existing key (CDKD_TEST_LATE_READER=true) is refused (go-to-k/cdkd#8832)"
LATE_LINE="- LateReaderParam reads CiKey.SecretAccessKey (AWS::IAM::AccessKey)"
assert_late_refusal() { # usage: assert_late_refusal <label>; reads ${CMD_SHOWN}
  assert_refusal "$1" "${CRED_HEAD}" "${LATE_LINE}" 'change its Serial property' 'LateReaderParam.*CiKey'
}
rc=0
"${NO_MODES[@]}" CDKD_TEST_LATE_READER=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1f diff" "${CMD_OUT}"
[ "${rc}" -eq 0 ] || { echo "FAIL: Phase 1f: cdkd diff exited ${rc}; the refusal is a warning there" >&2; exit 1; }
assert_late_refusal "Phase 1f: cdkd diff"
rc=0
"${NO_MODES[@]}" CDKD_TEST_LATE_READER=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1f deploy" "${CMD_OUT}"
[ "${rc}" -ne 0 ] || { echo "FAIL: Phase 1f: the deploy adding a late reader of the key succeeded" >&2; exit 1; }
assert_late_refusal "Phase 1f: cdkd deploy"
assert_gone "Phase 1f: ${LATE_PARAM} exists after the refused deploy (the refusal must precede any AWS write)" \
  aws ssm get-parameter --name "${LATE_PARAM}" --region "${REGION}"
KEYS=$(list_keys)
[ "$(printf '%s\n' "${KEYS}" | awk 'NF' | wc -l | tr -d ' ')" = "1" ] && grep -q "${KEY_ID_1}[[:space:]]*Active" <<<"${KEYS}" ||
  { echo "FAIL: Phase 1f: the refused deploy changed ${USER_NAME}'s keys (got: ${KEYS}; want ${KEY_ID_1} Active alone)" >&2; exit 1; }
SECRET_1F=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
[ "${SECRET_1F}" = "${SECRET_VALUE_1}" ] ||
  { echo "FAIL: Phase 1f: the refused deploy changed the secret's value (values withheld)" >&2; exit 1; }
unset SECRET_1F
assert_state_keyless "Phase 1f" "${STATE_KEY}" "${CHILD_STATE_KEY}"
echo "    OK: diff warned, deploy refused before any write; the parameter does not exist, key and secret unchanged"

# Every later deploy must keep CDKD_TEST_ROTATE: dropping it reverts the Serial and rotates again.
echo "==> Phase 1g: rotate the key (CDKD_TEST_ROTATE=true, Serial 2, no --force-stateful-recreation)"
run_guarded "Phase 1g deploy" "${NO_MODES[@]}" CDKD_TEST_ROTATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
KEY_ID_ROT=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""')
if [ -z "${KEY_ID_ROT}" ] || [ "${KEY_ID_ROT}" = "${KEY_ID_1}" ]; then
  echo "FAIL: Phase 1g: state records CiKey as '${KEY_ID_ROT}' after the rotation, expected a new id (old: ${KEY_ID_1})" >&2
  exit 1
fi
SECRET_VALUE_ROT=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
remember_secret "${SECRET_VALUE_ROT}"
if ! grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${SECRET_VALUE_ROT}"; then
  echo "FAIL: Phase 1g: the secret is not a 40-char key after the rotation (length: ${#SECRET_VALUE_ROT})" >&2
  exit 1
fi
[ "${SECRET_VALUE_ROT}" != "${SECRET_VALUE_1}" ] ||
  { echo "FAIL: Phase 1g: the secret still holds the rotated-away key's secret (value withheld)" >&2; exit 1; }
for _ in $(seq 1 12); do
  KEYS=$(list_keys)
  grep -qF "${KEY_ID_1}" <<<"${KEYS}" || break
  sleep 5
done
if grep -qF "${KEY_ID_1}" <<<"${KEYS}"; then
  echo "FAIL: Phase 1g: the rotated-away key ${KEY_ID_1} still exists 60s after the rotation (got: ${KEYS})" >&2
  exit 1
fi
grep -q "${KEY_ID_ROT}[[:space:]]*Active" <<<"${KEYS}" ||
  { echo "FAIL: Phase 1g: the new key ${KEY_ID_ROT} is not Active on ${USER_NAME} (got: ${KEYS})" >&2; exit 1; }
assert_state_keyless "Phase 1g" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1g: the rotated key, or a reader of it, is not stored as ***" "${STATE_KEY}" "${PARENT_MASKED}"
assert_state_shape "Phase 1g: the exports index entry ${KEY_EXPORT_NAME} is not stored as *** after the rotation" \
  "${INDEX_KEY}" "${INDEX_MASKED}"
echo "    OK: rotated ${KEY_ID_1} -> ${KEY_ID_ROT}; the secret took the new 40-char key, the old key is gone, state holds no plaintext"

secret_current_version() {
  aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}" --output json |
    jq -r '[.VersionIdsToStages | to_entries[] | select(.value | index("AWSCURRENT")) | .key] | first // ""'
}
assert_secret_unchanged() { # usage: assert_secret_unchanged <label> <version id before>
  local now value
  now=$(secret_current_version) || return 1
  [ -n "${now}" ] && [ "${now}" = "$2" ] ||
    { echo "FAIL: $1: the secret's AWSCURRENT version moved (${2} -> ${now:-none}), so SecretString was sent" >&2; exit 1; }
  value=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
    --region "${REGION}" --query 'SecretString' --output text) || return 1
  [ "${value}" = "${SECRET_VALUE_ROT}" ] ||
    { echo "FAIL: $1: the secret's value changed (values withheld)" >&2; exit 1; }
}
VERSION_ROT=$(secret_current_version)
[ -n "${VERSION_ROT}" ] || { echo "FAIL: the secret has no AWSCURRENT version after the rotation (premise)" >&2; exit 1; }

echo "==> Phase 1i: change only the secret's Description (CDKD_TEST_SECRET_DESCRIPTION=true)"
run_guarded "Phase 1i deploy (Description set)" "${NO_MODES[@]}" CDKD_TEST_ROTATE=true CDKD_TEST_SECRET_DESCRIPTION=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
DESC_1I=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}" \
  --query 'Description' --output text)
[ "${DESC_1I}" = "cdkd-8832 description-only update" ] ||
  { echo "FAIL: Phase 1i premise: the Description update did not land (got '${DESC_1I}')" >&2; exit 1; }
assert_secret_unchanged "Phase 1i (Description set)" "${VERSION_ROT}"
assert_state_keyless "Phase 1i (Description set)" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1i: the key, or a reader of it, is not stored as *** after the Description update" \
  "${STATE_KEY}" "${PARENT_MASKED}"
run_guarded "Phase 1i deploy (Description dropped)" "${NO_MODES[@]}" CDKD_TEST_ROTATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_secret_unchanged "Phase 1i (Description dropped)" "${VERSION_ROT}"
assert_state_keyless "Phase 1i (Description dropped)" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1i: the key, or a reader of it, is not stored as *** after the Description removal" \
  "${STATE_KEY}" "${PARENT_MASKED}"
echo "    OK: Description-only updates deployed without sending SecretString; version and value unchanged, state masked"

echo "==> Phase 1j: a JSON SecretString embedding the key (CDKD_TEST_SECRET_JSON=true) is refused"
JSON_LINE="- CiSecret reads CiKey.SecretAccessKey (AWS::IAM::AccessKey)"
rc=0
"${NO_MODES[@]}" CDKD_TEST_ROTATE=true CDKD_TEST_SECRET_JSON=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1j diff" "${CMD_OUT}"
[ "${rc}" -eq 0 ] || { echo "FAIL: Phase 1j: cdkd diff exited ${rc}; the refusal is a warning there" >&2; exit 1; }
assert_refusal "Phase 1j: cdkd diff" "${CRED_HEAD}" "${JSON_LINE}" 'change its Serial property' 'CiSecret.*CiKey'
rc=0
"${NO_MODES[@]}" CDKD_TEST_ROTATE=true CDKD_TEST_SECRET_JSON=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1j deploy" "${CMD_OUT}"
[ "${rc}" -ne 0 ] || { echo "FAIL: Phase 1j: the deploy embedding the key in a JSON SecretString succeeded" >&2; exit 1; }
assert_refusal "Phase 1j: cdkd deploy" "${CRED_HEAD}" "${JSON_LINE}" 'change its Serial property' 'CiSecret.*CiKey'
assert_secret_unchanged "Phase 1j" "${VERSION_ROT}"
KEYS=$(list_keys)
[ "$(printf '%s\n' "${KEYS}" | awk 'NF' | wc -l | tr -d ' ')" = "1" ] && grep -q "${KEY_ID_ROT}[[:space:]]*Active" <<<"${KEYS}" ||
  { echo "FAIL: Phase 1j: the refused deploy changed ${USER_NAME}'s keys (got: ${KEYS}; want ${KEY_ID_ROT} Active alone)" >&2; exit 1; }
assert_state_keyless "Phase 1j" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1j: the key, or a reader of it, is not stored as *** after the refused deploy" \
  "${STATE_KEY}" "${PARENT_MASKED}"
echo "    OK: diff warned, deploy refused before any write; the secret's version and value and the keys are unchanged"

echo "==> Phase 2: update (Status Active -> Inactive)"
run_guarded "Phase 2 deploy" "${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_ROTATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

KEYS=$(list_keys)
if ! grep -q "${KEY_ID_ROT}[[:space:]]*Inactive" <<<"${KEYS}"; then
  echo "FAIL: access key ${KEY_ID_ROT} is not Inactive after the Status update (got: ${KEYS})" >&2
  exit 1
fi
echo "    OK: Status flip landed in-place (Inactive)"

KEY_ID_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""')
if [ "${KEY_ID_2}" != "${KEY_ID_ROT}" ]; then
  echo "FAIL: physical id changed across the in-place update (${KEY_ID_ROT} -> ${KEY_ID_2})" >&2
  exit 1
fi
echo "    OK: physical id stable across the in-place update"

SECRET_VALUE_2=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
if [ "${SECRET_VALUE_2}" != "${SECRET_VALUE_ROT}" ]; then
  echo "FAIL: secret value changed across the Status update (values withheld)" >&2
  exit 1
fi
assert_state_keyless "Phase 2" "${STATE_KEY}" "${CHILD_STATE_KEY}"
assert_state_shape "Phase 2: the key, or a reader of it, is not stored as *** after the update" "${STATE_KEY}" "${PARENT_MASKED}"
echo "    OK: the secret survived the update, and state still holds the key only as ***"

USER_PATH=$(aws iam get-user --user-name "${USER_NAME}" --query 'User.Path' --output text)
GROUP_PATH=$(aws iam get-group --group-name "${GROUP_NAME}" --query 'Group.Path' --output text)
if [ "${USER_PATH}" != "${MOVED_PATH}" ] || [ "${GROUP_PATH}" != "${MOVED_PATH}" ]; then
  echo "FAIL: the Path update did not reach IAM (user: ${USER_PATH}, group: ${GROUP_PATH}; want ${MOVED_PATH})" >&2
  exit 1
fi
STATE_ARNS=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "import json,sys; s=json.load(sys.stdin); [print(r.get('attributes',{}).get('Arn','')) for r in s['resources'].values() if r['resourceType'] in ('AWS::IAM::User','AWS::IAM::Group')]")
for want in "user${MOVED_PATH}${USER_NAME}" "group${MOVED_PATH}${GROUP_NAME}"; do
  if ! grep -qF ":${want}" <<<"${STATE_ARNS}"; then
    echo "FAIL: state records no ARN ending in ${want} after the Path update (got: ${STATE_ARNS})" >&2
    exit 1
  fi
done
echo "    OK: user and group moved to ${MOVED_PATH} in place, and state records their new ARNs"

RESET_2=$(aws iam get-login-profile --user-name "${USER_NAME}" --query 'LoginProfile.PasswordResetRequired' --output text)
[ "$(tr '[:upper:]' '[:lower:]' <<<"${RESET_2}")" = "true" ] ||
  { echo "FAIL: Phase 2 premise: PasswordResetRequired is '${RESET_2}' after the update declared true (go-to-k/cdkd#7898)" >&2; exit 1; }
echo "    OK: the update set PasswordResetRequired to true"

WORK_7538=$(mktemp -d)
principal_paths() { # usage: principal_paths; prints "<user path> <group path>"
  printf '%s %s\n' \
    "$(aws iam get-user --user-name "${USER_NAME}" --query 'User.Path' --output text)" \
    "$(aws iam get-group --group-name "${GROUP_NAME}" --query 'Group.Path' --output text)"
}
principal_ids() { # usage: principal_ids; prints "<UserId> <GroupId>"
  printf '%s %s\n' \
    "$(aws iam get-user --user-name "${USER_NAME}" --query 'User.UserId' --output text)" \
    "$(aws iam get-group --group-name "${GROUP_NAME}" --query 'Group.GroupId' --output text)"
}
IDS_2=$(principal_ids)

echo "==> Phase 2c: synth the removal template and assert Path is ABSENT"
"${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ROTATE=true node "${LOCAL_DIST}" synth --region "${REGION}" \
  --output "${WORK_7538}/synth" >/dev/null
HAS_PATH=$(jq -c '[.Resources[] | select(.Type == "AWS::IAM::User" or .Type == "AWS::IAM::Group")
  | .Properties | has("Path")]' "${WORK_7538}/synth/${STACK}.template.json")
[ "${HAS_PATH}" = "[false,false]" ] ||
  { echo "FAIL: Phase 2c premise: the removal template still declares Path (user, group: ${HAS_PATH})" >&2; exit 1; }
HAS_RESET=$(jq -c '[.Resources[] | select(.Type == "AWS::IAM::User") | .Properties.LoginProfile
  | [has("Password"), has("PasswordResetRequired")]] | first' "${WORK_7538}/synth/${STACK}.template.json")
[ "${HAS_RESET}" = "[true,false]" ] ||
  { echo "FAIL: Phase 2c premise: the removal template's LoginProfile is not {Password} alone ([Password, PasswordResetRequired]: ${HAS_RESET})" >&2; exit 1; }

echo "==> Phase 2c: re-deploy with Path removed from the user and the group"
run_guarded "Phase 2c deploy" "${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ROTATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
TAG_2C=$(aws iam list-user-tags --user-name "${USER_NAME}" --query "Tags[?Key=='cdkd-7538'].Value" --output text)
[ "${TAG_2C}" = "removal" ] ||
  { echo "FAIL: Phase 2c premise: the user's companion tag did not land (got '${TAG_2C}'), so its update never ran" >&2; exit 1; }
POLICIES_2C=$(aws iam list-group-policies --group-name "${GROUP_NAME}" --query 'PolicyNames' --output text)
grep -qxF cdkd-7538-companion <<<"$(tr '\t' '\n' <<<"${POLICIES_2C}")" ||
  { echo "FAIL: Phase 2c premise: the group's companion policy did not land (got '${POLICIES_2C}'), so its update never ran" >&2; exit 1; }
PATHS_2C=$(principal_paths)
if [ "${PATHS_2C}" != "${MOVED_PATH} ${MOVED_PATH}" ]; then
  echo "FAIL: Phase 2c: removing Path moved the principals (user, group: ${PATHS_2C}); CloudFormation keeps ${MOVED_PATH} (go-to-k/cdkd#7538)" >&2
  exit 1
fi
[ "$(principal_ids)" = "${IDS_2}" ] ||
  { echo "FAIL: Phase 2c: the user or group was replaced (ids ${IDS_2} -> $(principal_ids)), expected an in-place update" >&2; exit 1; }
RESET_2C=$(aws iam get-login-profile --user-name "${USER_NAME}" --query 'LoginProfile.PasswordResetRequired' --output text)
[ "$(tr '[:upper:]' '[:lower:]' <<<"${RESET_2C}")" = "true" ] ||
  { echo "FAIL: Phase 2c: removing PasswordResetRequired lifted the forced reset (got '${RESET_2C}'); CloudFormation keeps true (go-to-k/cdkd#7898)" >&2; exit 1; }
echo "    OK: PasswordResetRequired removed from the template, the forced reset stays"
DRIFT_7538="${WORK_7538}/drift.json"
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_7538}" || DRIFT_RC=$?
case "${DRIFT_RC}" in 0 | 1 | 2) ;; *) echo "FAIL: Phase 2c: cdkd drift exited ${DRIFT_RC}" >&2; exit 1 ;; esac
LOGIN_PW_2C=$(aws secretsmanager get-secret-value --secret-id "${LOGIN_SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
[ -n "${LOGIN_PW_2C}" ] || { echo "FAIL: Phase 2c: could not read the login password to guard the drift output" >&2; exit 1; }
(umask 077 && printf '%s\n' "${LOGIN_PW_2C}" >"${LOGIN_NEEDLE_FILE}")
if grep -qF -f "${LOGIN_NEEDLE_FILE}" -- "${DRIFT_7538}"; then
  echo "FAIL: Phase 2c: cdkd drift printed the login password (output withheld)" >&2
  exit 1
fi
unset LOGIN_PW_2C
STATE_2C=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
for type in AWS::IAM::User AWS::IAM::Group; do
  ID_2C=$(printf '%s' "${STATE_2C}" | jq -r --arg t "${type}" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key] | first // ""')
  [ -n "${ID_2C}" ] || { echo "FAIL: Phase 2c: no ${type} in state" >&2; exit 1; }
  BUCKET_2C=$(jq -r --arg id "${ID_2C}" '[.[0] | to_entries[] | select((.value | type) == "array") | .key as $b | .value[]? | objects | select(.logicalId == $id) | $b] | join(",")' "${DRIFT_7538}")
  [ "${BUCKET_2C}" = "clean" ] ||
    { echo "FAIL: Phase 2c: ${type} ${ID_2C} is '${BUCKET_2C}' in drift after the Path removal, expected clean:" >&2
      jq --arg id "${ID_2C}" '.[0].drifted[]? | select(.logicalId == $id) | .changes' "${DRIFT_7538}" >&2; exit 1; }
done
echo "    OK: Path removed from the template, user and group stay at ${MOVED_PATH} in place, no drift"

echo "==> Phase 2d: deploy /cdkd-rollback/ beside a refused queue; the rollback must restore ${MOVED_PATH}"
DEPLOY_2D_RC=0
"${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_PATH_ROLLBACK=true CDKD_TEST_ROTATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose \
  >"${CMD_OUT}" 2>&1 || DEPLOY_2D_RC=$?
cp "${CMD_OUT}" "${WORK_7538}/deploy2d.log"
print_if_keyless "Phase 2d deploy" "${CMD_OUT}"
DEPLOY_2D_LOG="${WORK_7538}/deploy2d.log"
[ "${DEPLOY_2D_RC}" -ne 0 ] ||
  { echo "FAIL: Phase 2d: the deploy beside the refused DoomedQueue succeeded" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${DEPLOY_2D_LOG}" >/dev/null ||
  { echo "FAIL: Phase 2d: no failure line names DoomedQueue" >&2; exit 1; }
grep -qiF "rollback completed" "${DEPLOY_2D_LOG}" ||
  { echo "FAIL: Phase 2d: the failed deploy did not report a completed rollback" >&2; exit 1; }
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed" "${DEPLOY_2D_LOG}"; then
  echo "FAIL: Phase 2d: the rollback reported failed operations" >&2; exit 1
fi
for principal in "user ${USER_NAME}" "group ${GROUP_NAME}"; do
  grep -qF "Moved ${principal} to path /cdkd-rollback/" "${DEPLOY_2D_LOG}" ||
    { echo "FAIL: Phase 2d premise: the forward deploy never moved ${principal} to /cdkd-rollback/" >&2; exit 1; }
done
if grep -qF "recorded no usable pre-deploy reading" "${DEPLOY_2D_LOG}"; then
  echo "FAIL: Phase 2d: the rollback found no observed snapshot to restore Path from" >&2; exit 1
fi
PATHS_2D=$(principal_paths)
if [ "${PATHS_2D}" != "${MOVED_PATH} ${MOVED_PATH}" ]; then
  echo "FAIL: Phase 2d: after the rollback the principals are at (user, group) ${PATHS_2D}, expected ${MOVED_PATH} back (go-to-k/cdkd#7538)" >&2
  exit 1
fi
[ "$(principal_ids)" = "${IDS_2}" ] ||
  { echo "FAIL: Phase 2d: the user or group was replaced across the rollback" >&2; exit 1; }
echo "    OK: the rollback put both back at ${MOVED_PATH} from the observed snapshot"

echo "==> Phase 2e: rotate again (CDKD_TEST_ROTATE=3) beside the refused queue; observe the rollback"
DEPLOY_2E_RC=0
"${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_PATH_ROLLBACK=true CDKD_TEST_ROTATE=3 \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${CMD_OUT}" 2>&1 || DEPLOY_2E_RC=$?
print_if_keyless "Phase 2e deploy" "${CMD_OUT}"
[ "${DEPLOY_2E_RC}" -ne 0 ] ||
  { echo "FAIL: Phase 2e: the deploy beside the refused DoomedQueue succeeded" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${CMD_SHOWN}" >/dev/null ||
  { echo "FAIL: Phase 2e: no failure line names DoomedQueue" >&2; exit 1; }
if ! grep -F "may now hold a secret minted by the new copy" "${CMD_SHOWN}" >/dev/null; then
  if grep -F "which finishes the rotation" "${CMD_SHOWN}" >/dev/null; then
    echo "FAIL: Phase 2e: the rotation refusal's remedy printed without its cause (wording drift?)" >&2
  else
    echo "FAIL: Phase 2e: the rollback did not refuse to revert the secret over the rotated key" >&2
  fi
  exit 1
fi
KEY_ID_2E=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""') || exit 1
if [ -z "${KEY_ID_2E}" ] || [ "${KEY_ID_2E}" = "${KEY_ID_ROT}" ]; then
  echo "FAIL: Phase 2e: state records CiKey as '${KEY_ID_2E}' after the refused rollback, expected the new key (old: ${KEY_ID_ROT})" >&2
  exit 1
fi
KEYS=$(list_keys)
grep -q "^${KEY_ID_2E}[[:space:]]" <<<"${KEYS}" ||
  { echo "FAIL: Phase 2e: the kept key ${KEY_ID_2E} is not on ${USER_NAME} (got: ${KEYS})" >&2; exit 1; }
# Exclude both earlier keys: AWSPREVIOUS still holds Phase 1's after Phase 1g, so excluding only
# one passes vacuously.
ROTATED_2E=0
for stage in AWSCURRENT AWSPREVIOUS; do
  V_2E=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --version-stage "${stage}" \
    --region "${REGION}" --query 'SecretString' --output text)
  remember_secret "${V_2E}"
  if grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${V_2E}" && [ "${V_2E}" != "${SECRET_VALUE_ROT}" ] &&
    [ "${V_2E}" != "${SECRET_VALUE_1}" ]; then
    ROTATED_2E=1
  fi
done
unset V_2E
[ "${ROTATED_2E}" = "1" ] ||
  { echo "FAIL: Phase 2e premise: the secret never took a new key before the failure (the rotation did not land)" >&2; exit 1; }
assert_state_keyless "Phase 2e (after the rollback)" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
# Check every VERSION of the journal: a plaintext key in an old version is a leak too.
JOURNAL_KEY="${STATE_PREFIX}rollback-journal.json"
assert_journal_keyless() { # usage: assert_journal_keyless <label> [none-ok]
  local ids id n=0 copy="${NEEDLE_DIR}/journal.json"
  refresh_needles_strict "$1"
  ids=$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "${JOURNAL_KEY}" --output json |
    jq -r --arg k "${JOURNAL_KEY}" '.Versions[]? | select(.Key == $k) | .VersionId') ||
    { echo "FAIL: $1: could not list the versions of s3://${STATE_BUCKET}/${JOURNAL_KEY}" >&2; exit 1; }
  while IFS= read -r id; do
    [ -n "${id}" ] || continue
    (umask 077 && aws s3api get-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" \
      --version-id "${id}" "${copy}" >/dev/null) ||
      { echo "FAIL: $1: could not read version ${id} of s3://${STATE_BUCKET}/${JOURNAL_KEY}" >&2; exit 1; }
    if holds_key "${copy}"; then
      rm -f "${copy}"
      echo "FAIL: $1: version ${id} of s3://${STATE_BUCKET}/${JOURNAL_KEY} holds a SecretAccessKey in plaintext (value withheld; go-to-k/cdkd#8832)" >&2
      exit 1
    fi
    rm -f "${copy}"
    n=$((n + 1))
  done <<<"${ids}"
  [ "${n}" -gt 0 ] || [ "${2:-}" = "none-ok" ] ||
    { echo "FAIL: $1: no version of s3://${STATE_BUCKET}/${JOURNAL_KEY} exists, though a failed deploy wrote one (premise)" >&2; exit 1; }
  echo "    OK: $1: ${n} version(s) of the rollback journal hold no key"
}
assert_journal_keyless "Phase 2e (the rollback journal)"
echo "    OK: the rotated deploy failed on DoomedQueue; no state object holds a key"

echo "==> Phase 2e: retry the rotation without the queue"
run_guarded "Phase 2e retry deploy" "${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ROTATE=3 \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
remember_secret "$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)"
assert_state_keyless "Phase 2e (after the retry)" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_journal_keyless "Phase 2e (the rollback journal, after the retry)" none-ok
assert_state_shape "Phase 2e: the key, or a reader of it, is not stored as *** after the retry" "${STATE_KEY}" "${PARENT_MASKED}"
keys_match_state() { # usage: keys_match_state <user> <state key> <logical id>
  local want got _i
  want=$(aws s3 cp "s3://${STATE_BUCKET}/$2" - | jq -r --arg id "$3" '.resources[$id].physicalId // ""') || return 1
  [ -n "${want}" ] || { echo "FAIL: Phase 2e: $2 records no $3" >&2; exit 1; }
  for _i in $(seq 1 12); do
    got=$(aws iam list-access-keys --user-name "$1" --query 'AccessKeyMetadata[].AccessKeyId' --output text) || return 1
    [ "${got}" = "${want}" ] && return 0
    sleep 5
  done
  echo "FAIL: Phase 2e: $1 holds access keys '${got}', state records '${want}' alone (an orphan or a missing key)" >&2
  exit 1
}
keys_match_state "${USER_NAME}" "${STATE_KEY}" CiKey ||
  { echo "FAIL: Phase 2e: could not read ${USER_NAME}'s keys or the parent state" >&2; exit 1; }
keys_match_state "${NESTED_USER_NAME}" "${CHILD_STATE_KEY}" NestedKey ||
  { echo "FAIL: Phase 2e: could not read ${NESTED_USER_NAME}'s keys or the child state" >&2; exit 1; }
SECRET_2E=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${SECRET_2E}" ||
  { echo "FAIL: Phase 2e: the secret is not a 40-char key after the retry (length: ${#SECRET_2E})" >&2; exit 1; }
unset SECRET_2E
echo "    OK: the retry succeeded; each user holds exactly the key its state records, state holds no plaintext"

RENAME_MODES=("${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ROTATE=3)
KEY_ID_2F=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""')
[ -n "${KEY_ID_2F}" ] || { echo "FAIL: Phase 2f premise: state records no CiKey" >&2; exit 1; }
VERSION_2F=$(secret_current_version)
[ -n "${VERSION_2F}" ] || { echo "FAIL: Phase 2f premise: the secret has no AWSCURRENT version" >&2; exit 1; }

echo "==> Phase 2f: a case-only change of the user's name (CDKD_TEST_USER_RENAME=case) is still refused (go-to-k/cdkd#9550)"
rc=0
"${RENAME_MODES[@]}" CDKD_TEST_USER_RENAME=case node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force-stateful-recreation >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 2f deploy (case)" "${CMD_OUT}"
[ "${rc}" -ne 0 ] || { echo "FAIL: Phase 2f: the deploy changing only the case of the user's name succeeded" >&2; exit 1; }
assert_refusal "Phase 2f: cdkd deploy (case)" "${CRED_HEAD}" "${JSON_LINE}" 'change its Serial property' 'CiSecret.*CiKey'
[ "$(secret_current_version)" = "${VERSION_2F}" ] ||
  { echo "FAIL: Phase 2f: the refused deploy wrote the secret" >&2; exit 1; }
keys_match_state "${USER_NAME}" "${STATE_KEY}" CiKey ||
  { echo "FAIL: Phase 2f: could not read ${USER_NAME}'s keys or the parent state" >&2; exit 1; }
[ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""')" = "${KEY_ID_2F}" ] ||
  { echo "FAIL: Phase 2f: the refused deploy replaced the key" >&2; exit 1; }
echo "    OK: the case-only change is refused before any write"

echo "==> Phase 2f: rename the user (CDKD_TEST_USER_RENAME=true): its key is replaced and the secret takes the new key"
rc=0
"${RENAME_MODES[@]}" CDKD_TEST_USER_RENAME=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 2f diff" "${CMD_OUT}"
[ "${rc}" -eq 0 ] || { echo "FAIL: Phase 2f: cdkd diff exited ${rc}" >&2; exit 1; }
grep -qF "${RENAMED_USER_NAME}" "${CMD_SHOWN}" ||
  { echo "FAIL: Phase 2f premise: cdkd diff shows no rename to ${RENAMED_USER_NAME}" >&2; exit 1; }
if grep -qF "${CRED_HEAD}" "${CMD_SHOWN}"; then
  echo "FAIL: Phase 2f: cdkd diff warns that the key's secret is unavailable, though the rename makes a new key (go-to-k/cdkd#9550)" >&2
  exit 1
fi
# The flag is for the user: replacing a user is guarded, replacing a key is not.
run_guarded "Phase 2f deploy" "${RENAME_MODES[@]}" CDKD_TEST_USER_RENAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force-stateful-recreation
KEY_ID_RENAMED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""')
if [ -z "${KEY_ID_RENAMED}" ] || [ "${KEY_ID_RENAMED}" = "${KEY_ID_2F}" ]; then
  echo "FAIL: Phase 2f: state records CiKey as '${KEY_ID_RENAMED}' after the rename, expected a new id (old: ${KEY_ID_2F})" >&2
  exit 1
fi
keys_match_state "${RENAMED_USER_NAME}" "${STATE_KEY}" CiKey ||
  { echo "FAIL: Phase 2f: could not read ${RENAMED_USER_NAME}'s keys or the parent state" >&2; exit 1; }
SECRET_2F=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
remember_secret "${SECRET_2F}"
grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${SECRET_2F}" ||
  { echo "FAIL: Phase 2f: the secret is not a 40-char key after the rename (length: ${#SECRET_2F})" >&2; exit 1; }
# Only the new key's own secret can sign as the new user. The template leaves the key Inactive.
aws iam update-access-key --user-name "${RENAMED_USER_NAME}" --access-key-id "${KEY_ID_RENAMED}" --status Active
CALLER_2F=""
for _ in $(seq 1 24); do
  CALLER_2F=$(
    unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_SESSION_TOKEN
    export AWS_ACCESS_KEY_ID="${KEY_ID_RENAMED}" AWS_SECRET_ACCESS_KEY="${SECRET_2F}"
    aws sts get-caller-identity --region "${REGION}" --query 'Arn' --output text 2>/dev/null
  ) || CALLER_2F=""
  [ -n "${CALLER_2F}" ] && break
  sleep 5
done
unset SECRET_2F
aws iam update-access-key --user-name "${RENAMED_USER_NAME}" --access-key-id "${KEY_ID_RENAMED}" --status Inactive
[ "${CALLER_2F##*/}" = "${RENAMED_USER_NAME}" ] ||
  { echo "FAIL: Phase 2f: the secret does not hold the secret of the new key ${KEY_ID_RENAMED} (it signs as '${CALLER_2F##*/}')" >&2; exit 1; }
# IAM deletes no user that still has a key, so the old key is gone with its user.
OLD_USER_GONE=0
for _ in $(seq 1 12); do
  if gone_probe aws iam get-user --user-name "${USER_NAME}"; then
    OLD_USER_GONE=1
    break
  fi
  sleep 5
done
[ "${OLD_USER_GONE}" = "1" ] ||
  { echo "FAIL: Phase 2f: the old user ${USER_NAME} (key ${KEY_ID_2F}) still exists 60s after the rename" >&2; exit 1; }
assert_state_keyless "Phase 2f" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 2f: the key, or a reader of it, is not stored as *** after the rename" "${STATE_KEY}" "${PARENT_MASKED}"
echo "    OK: renamed ${USER_NAME} -> ${RENAMED_USER_NAME}; the secret holds the new key, the old user and key are gone, state holds no plaintext"

echo "==> Phase 2b: destroy refuses a group an out-of-stack user is in (issue #6750)"
aws iam create-user --user-name "${OOB_USER}" >/dev/null
aws iam add-user-to-group --group-name "${GROUP_NAME}" --user-name "${OOB_USER}"
for _ in $(seq 1 15); do
  OOB_LISTED="$(aws iam get-group --group-name "${GROUP_NAME}" \
    --query "length(Users[?UserName=='${OOB_USER}'])" --output text)"
  [ "${OOB_LISTED}" = "1" ] && break
  sleep 2
done
[ "${OOB_LISTED}" = "1" ] || { echo "FAIL: ${GROUP_NAME} never listed ${OOB_USER} (premise)" >&2; exit 1; }
set +e
REFUSE_2B_LOG="$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)"
refuse_2b_rc=$?
set -e
REFUSE_2B_PLAIN="$(printf '%s' "${REFUSE_2B_LOG}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${refuse_2b_rc}" -eq 0 ]; then
  echo "FAIL: destroy succeeded although the out-of-stack user ${OOB_USER} was in ${GROUP_NAME} (issue #6750)" >&2
  exit 1
fi
NEEDLE_2B="group ${GROUP_NAME} still has user(s) ${OOB_USER}, whose membership this destroy did not remove"
if ! grep -qF -- "${NEEDLE_2B}" <<<"${REFUSE_2B_PLAIN}"; then
  echo "FAIL: the refused destroy does not name the out-of-stack user (expected: ${NEEDLE_2B})" >&2
  printf '%s\n' "${REFUSE_2B_PLAIN}" >&2
  exit 1
fi
OOB_MEMBER="$(aws iam get-group --group-name "${GROUP_NAME}" \
  --query "length(Users[?UserName=='${OOB_USER}'])" --output text)"
if [ "${OOB_MEMBER}" != "1" ]; then
  echo "FAIL: the refused destroy removed ${OOB_USER} from ${GROUP_NAME} (member count ${OOB_MEMBER}, expected 1; issue #6750)" >&2
  exit 1
fi
echo "    OK: destroy refused, naming ${OOB_USER}, which is still in the group"
aws iam remove-user-from-group --group-name "${GROUP_NAME}" --user-name "${OOB_USER}"
aws iam delete-user --user-name "${OOB_USER}"

echo "==> Phase 3: destroy"
run_guarded "Phase 3 destroy" node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "user ${USER_NAME} still exists after destroy (key deletion must precede user deletion)" \
  aws iam get-user --user-name "${USER_NAME}"
assert_gone "renamed user ${RENAMED_USER_NAME} still exists after destroy" \
  aws iam get-user --user-name "${RENAMED_USER_NAME}"
echo "    OK: user (and its access key) are gone"
assert_gone "nested child's user ${NESTED_USER_NAME} still exists after destroy" \
  aws iam get-user --user-name "${NESTED_USER_NAME}"
echo "    OK: the nested child's user (and its access key) are gone"
assert_gone "group ${GROUP_NAME} still exists after destroy" \
  aws iam get-group --group-name "${GROUP_NAME}"
echo "    OK: group is gone"

# DeleteSecret with ForceDeleteWithoutRecovery is async: DescribeSecret can still return it
# briefly, so poll.
SECRET_GONE=0
for _ in $(seq 1 12); do
  if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
    SECRET_GONE=1
    break
  fi
  sleep 5
done
if [ "${SECRET_GONE}" != "1" ]; then
  echo "FAIL: secret ${SECRET_NAME} still exists 60s after destroy" >&2
  exit 1
fi
echo "    OK: secret is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"
assert_gone "nested child state file s3://${STATE_BUCKET}/${CHILD_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}"
assert_gone "parameter ${NESTED_PARAM} still exists after destroy" \
  aws ssm get-parameter --name "${NESTED_PARAM}" --region "${REGION}"
echo "    OK: nested child state and the parent's parameter are gone"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_PREFIX}" all || true
s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "iam-access-key state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CHILD_PREFIX}" "iam-access-key nested child state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CONSUMER_PREFIX}" "iam-access-key consumer state teardown"
s3_assert_key_versions_swept "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent \
  "iam-access-key exports index (the exported SecretAccessKey)"

echo ""
echo "==> iam-access-key test passed (one-run create + masked state and index + late-reader and cross-stack refusals + rotation + Description-only update + JSON SecretString refusal + in-place Status and Path update + secret preservation + renamed user + clean destroy + zero surviving state versions)"
