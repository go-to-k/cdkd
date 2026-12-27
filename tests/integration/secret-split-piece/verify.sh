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

STACK="CdkdSecretSplitPieceExample"
REGION="${AWS_REGION:-us-east-1}"
PRODUCER="CdkdSecretSplitPieceProducer"
CONSUMER="CdkdSecretSplitPieceConsumer"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=""

# Synth reads the suffix, so every command of the run must see the same one.
CDKD_TEST_SUFFIX="$(date +%s)"
export CDKD_TEST_SUFFIX
SECRET_CUT="cdkd-split-piece-cut-${CDKD_TEST_SUFFIX}"
SECRET_UNCUT="cdkd-split-piece-uncut-${CDKD_TEST_SUFFIX}"
SECRET_MOVED="cdkd-split-piece-moved-${CDKD_TEST_SUFFIX}"
FIRST="cdkdsplitfirst${CDKD_TEST_SUFFIX}"
SECOND="cdkdsplitsecond${CDKD_TEST_SUFFIX}"
WHOLE="${FIRST}-${SECOND}"
UNCUT="cdkdsplituncut${CDKD_TEST_SUFFIX}"
MOVED_1="cdkdsplitmoveda${CDKD_TEST_SUFFIX}"
MOVED_2="cdkdsplitmovedb${CDKD_TEST_SUFFIX}"
MOVED_TAIL="cdkdsplittail${CDKD_TEST_SUFFIX}"
PREFIX="/cdkd-split-piece/${CDKD_TEST_SUFFIX}"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # The consumer first: it reads the outputs of the producer.
  for stack in "${CONSUMER}" "${PRODUCER}" "${STACK}"; do
    if [ -n "${STATE_BUCKET:-}" ]; then
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}/${REGION}/lock.json" >/dev/null 2>&1 || true
    fi
    destroy_rc=0
    if [ -f "${LOCAL_DIST}" ]; then
      node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes >/dev/null 2>&1
      destroy_rc=$?
    fi
    if [ -n "${STATE_BUCKET:-}" ]; then
      # Remove state only after destroy succeeds; else the noncurrent purge reaps the only record.
      if [ "${destroy_rc}" -eq 0 ]; then
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}/${REGION}/state.json" >/dev/null 2>&1 || true
      fi
      s3_purge_prefix_versions "${STATE_BUCKET}" "$(s3_stack_prefix "${stack}" "${REGION}")" noncurrent || true
    fi
  done
  for name in "${PREFIX}/plain" "${PREFIX}/reader" "${PREFIX}/same-plain" \
    "${PREFIX}/moved/piece" "${PREFIX}/moved/whole" "${PREFIX}/moved/in-place" \
    "${PREFIX}/moved/note" "${PREFIX}/moved/note-reader" \
    "${PREFIX}/moved/derived" "${PREFIX}/moved/by-${MOVED_1}" "${PREFIX}/moved/by-${MOVED_2}" \
    "${WHOLE}" "${FIRST}" "${UNCUT}"; do
    aws ssm delete-parameter --name "${name}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for secret in "${SECRET_CUT}" "${SECRET_UNCUT}" "${SECRET_MOVED}"; do
    aws secretsmanager delete-secret --secret-id "${secret}" --force-delete-without-recovery \
      --region "${REGION}" >/dev/null 2>&1 || true
  done
  rm -f "${LOG:-}"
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
  echo "FAIL: jq is required (state and diff assertions parse JSON)" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
# Create after the pre-run cleanup, which removes this file.
LOG="$(mktemp "${TMPDIR:-/tmp}/cdkd-split-piece.XXXXXX")"

has_secret() { # has_secret <text> -> 0 when any secret value or piece is in it
  grep -qF -e "${FIRST}" -e "${SECOND}" -e "${UNCUT}" -e "${MOVED_1}" -e "${MOVED_2}" \
    -e "${MOVED_TAIL}" <<<"$1"
}
show_log() {
  if has_secret "$(cat "${LOG}")"; then
    echo "      output: <WITHHELD — it carries a secret value>" >&2
    return 0
  fi
  cat "${LOG}"
}
run_cdkd() { # run_cdkd <description> <args...>; the output is in LOG
  local what="$1"
  shift
  if ! node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG}" 2>&1; then
    echo "FAIL: ${what} exited non-zero" >&2
    show_log >&2
    exit 1
  fi
  if has_secret "$(cat "${LOG}")"; then
    echo "FAIL: ${what} printed a secret value (output withheld)" >&2
    exit 1
  fi
  show_log
}
expect_parameter() { # expect_parameter <phase> <what> <name> <field> <expected>
  local got
  got="$(aws ssm get-parameter --name "$3" --region "${REGION}" --query "Parameter.$4" --output text)" || return 1
  if [ "${got}" != "$5" ]; then
    echo "FAIL ($1): $2: AWS does not hold the expected $4 (values withheld)" >&2
    exit 1
  fi
}
assert_state() { # assert_state <phase>
  local state kept
  state="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json 2>/dev/null)" || { echo "FAIL ($1): could not read state" >&2; exit 1; }
  # Physical ids are left out: Named and SameNamed take their AWS name from the secret.
  kept="$(jq -c '[.state.outputs, (.state.resources | .Plain.properties, .SamePlain.properties, .Named.properties, .SameNamed.properties)]' <<<"${state}")"
  if ! jq -e '.[1].Value and .[3].Name' <<<"${kept}" >/dev/null; then
    echo "FAIL ($1): premise: state holds no Plain.Value or Named.Name" >&2
    exit 1
  fi
  if has_secret "${kept}"; then
    echo "FAIL ($1): state holds a secret value in the clear" >&2
    exit 1
  fi
}
diff_json() { # diff_json <phase>
  local out
  out="$(node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json 2>/dev/null)" || { echo "FAIL ($1): cdkd diff --json failed" >&2; return 1; }
  if has_secret "${out}"; then
    echo "FAIL ($1): cdkd diff --json printed a secret value (output withheld)" >&2
    return 1
  fi
  printf '%s\n' "${out}"
}
piece_output_change() { # piece_output_change <phase> -> the change type of the Piece output
  local out
  out="$(diff_json "$1")" || return 1
  jq -r '[.. | objects | .outputChanges? // empty | .[] | select(.name == "Piece") | .changeType] | first // "none"' <<<"${out}"
}
changed_parameters() { # changed_parameters <phase> -> the changed logical ids, `!` where replaced
  local out
  out="$(diff_json "$1")" || return 1
  jq -r '[.. | objects | select(has("logicalId") and has("changeType") and .changeType != "NO_CHANGE")
    | .logicalId + (if ([.propertyChanges[]?.requiresReplacement] | any) then "!" else "" end)]
    | unique | join(" ")' <<<"${out}"
}

echo "==> Phase 0: creating the secrets out of band"
aws secretsmanager create-secret --name "${SECRET_CUT}" --secret-string "${WHOLE}" \
  --region "${REGION}" >/dev/null
aws secretsmanager create-secret --name "${SECRET_UNCUT}" --secret-string "${UNCUT}" \
  --region "${REGION}" >/dev/null
aws secretsmanager create-secret --name "${SECRET_MOVED}" \
  --secret-string "${MOVED_1}-${MOVED_TAIL}" --region "${REGION}" >/dev/null

echo "==> Phase 1: deploy the whole secrets"
unset CDKD_TEST_UPDATE
run_cdkd "deploy" deploy "${STACK}" --yes
expect_parameter "Phase 1" "Plain" "${PREFIX}/plain" Value "${WHOLE}"
expect_parameter "Phase 1" "Named" "${WHOLE}" Value named
expect_parameter "Phase 1" "Reader" "${PREFIX}/reader" Value "${WHOLE}"
expect_parameter "Phase 1" "SameNamed" "${UNCUT}" Version 1
assert_state "Phase 1"
CHANGED="$(changed_parameters "Phase 1")"
if [ -n "${CHANGED}" ]; then
  echo "FAIL (Phase 1): cdkd diff shows a change on an unchanged stack: ${CHANGED}" >&2
  exit 1
fi
SAME_NAMED_MODIFIED="$(aws ssm get-parameter --name "${UNCUT}" --region "${REGION}" \
  --query Parameter.LastModifiedDate --output text)"

echo "==> Phase 1b: a failed deploy rolls the pieces back to the whole secrets"
export CDKD_TEST_FAIL=true
if node "${LOCAL_DIST}" deploy "${STACK}" --yes --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" >"${LOG}" 2>&1; then
  echo "FAIL (Phase 1b): premise: the deploy with a refused parameter succeeded" >&2
  exit 1
fi
unset CDKD_TEST_FAIL
if has_secret "$(cat "${LOG}")"; then
  echo "FAIL (Phase 1b): the failed deploy printed a secret value (output withheld)" >&2
  exit 1
fi
show_log
expect_parameter "Phase 1b" "Plain" "${PREFIX}/plain" Value "${WHOLE}"
expect_parameter "Phase 1b" "SamePlain" "${PREFIX}/same-plain" Value "${UNCUT}"
PLAIN_VERSION="$(aws ssm get-parameter --name "${PREFIX}/plain" --region "${REGION}" \
  --query Parameter.Version --output text)"
if [ "${PLAIN_VERSION}" -lt 3 ]; then
  echo "FAIL (Phase 1b): premise: Plain was not sent and rolled back (version ${PLAIN_VERSION})" >&2
  exit 1
fi
SAME_PLAIN_VERSION="$(aws ssm get-parameter --name "${PREFIX}/same-plain" --region "${REGION}" \
  --query Parameter.Version --output text)"
if [ "${SAME_PLAIN_VERSION}" -lt 3 ]; then
  echo "FAIL (Phase 1b): premise: SamePlain was not sent and rolled back (version ${SAME_PLAIN_VERSION})" >&2
  exit 1
fi
assert_gone "the refused parameter exists" aws ssm get-parameter --name "${PREFIX}/refused" --region "${REGION}"
assert_state "Phase 1b"
CHANGED="$(changed_parameters "Phase 1b")"
if [ -n "${CHANGED}" ]; then
  echo "FAIL (Phase 1b): cdkd diff shows a change after the rollback: ${CHANGED}" >&2
  exit 1
fi

echo "==> Phase 2: cdkd diff shows the change to the first piece"
export CDKD_TEST_UPDATE=true
CHANGED="$(changed_parameters "Phase 2")"
for id in Plain 'Named!'; do
  if ! grep -qwF -- "${id}" <<<"${CHANGED}"; then
    echo "FAIL (Phase 2): cdkd diff does not show ${id} ('!' = replaced); it shows: ${CHANGED}" >&2
    exit 1
  fi
done

if [ "$(piece_output_change "Phase 2")" != "MODIFY" ]; then
  echo "FAIL (Phase 2): cdkd diff does not show the Piece output as modified" >&2
  exit 1
fi

echo "==> Phase 3: deploy the pieces"
run_cdkd "the update deploy" deploy "${STACK}" --yes --force-stateful-recreation
expect_parameter "Phase 3" "Plain" "${PREFIX}/plain" Value "${FIRST}"
expect_parameter "Phase 3" "Named" "${FIRST}" Value named
expect_parameter "Phase 3" "Reader" "${PREFIX}/reader" Value "${FIRST}"
assert_gone "the parameter under the old name still exists" aws ssm get-parameter --name "${WHOLE}" --region "${REGION}"
assert_state "Phase 3"

echo "==> Phase 3b: a piece equal to the whole secret was neither sent nor replaced"
expect_parameter "Phase 3b" "SamePlain" "${PREFIX}/same-plain" Version "${SAME_PLAIN_VERSION}"
expect_parameter "Phase 3b" "SameNamed" "${UNCUT}" LastModifiedDate "${SAME_NAMED_MODIFIED}"

PLAIN_VERSION="$(aws ssm get-parameter --name "${PREFIX}/plain" --region "${REGION}" \
  --query Parameter.Version --output text)"

echo "==> Phase 4: nothing is left to show or send"
CHANGED="$(changed_parameters "Phase 4")"
if [ -n "${CHANGED}" ]; then
  echo "FAIL (Phase 4): cdkd diff still shows a change: ${CHANGED}" >&2
  exit 1
fi
run_cdkd "the unchanged deploy" deploy "${STACK}" --yes
expect_parameter "Phase 4" "Plain" "${PREFIX}/plain" Version "${PLAIN_VERSION}"
expect_parameter "Phase 4" "SamePlain" "${PREFIX}/same-plain" Version "${SAME_PLAIN_VERSION}"

MOVED="${PREFIX}/moved"
moved_versions() { # moved_versions -> the SSM versions of the readers nobody edits
  aws ssm get-parameters --names "${MOVED}/in-place" "${MOVED}/derived" --region "${REGION}" \
    --query 'sort_by(Parameters,&Name)[].Version' --output text
}
assert_readers_unsent() { # assert_readers_unsent <phase>
  local now
  now="$(moved_versions)"
  if [ "${now}" != "${MOVED_VERSIONS}" ]; then
    echo "FAIL ($1): an unedited reader of another stack was sent (versions ${MOVED_VERSIONS} -> ${now})" >&2
    exit 1
  fi
  expect_parameter "$1" "InPlace" "${MOVED}/in-place" Value "${MOVED_1}"
  expect_parameter "$1" "Derived" "${MOVED}/derived" Value "${MOVED_1}"
  expect_parameter "$1" "CreateOnly" "${MOVED}/by-${MOVED_1}" LastModifiedDate "${BY_NAME_MODIFIED}"
  expect_parameter "$1" "NoteReader" "${MOVED}/note-reader" Version 1
}
assert_moved_state() { # assert_moved_state <phase>: the physical id of CreateOnly is its name
  local state kept
  state="$(node "${LOCAL_DIST}" state show "${CONSUMER}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json 2>/dev/null)" || { echo "FAIL ($1): could not read state" >&2; exit 1; }
  kept="$(jq -c '[.state.resources | .InPlace, .Derived, .CreateOnly.properties]' <<<"${state}")"
  if ! jq -e '.[0].properties.Value and .[1].properties.Value' <<<"${kept}" >/dev/null; then
    echo "FAIL ($1): premise: the consumer's state holds no readers" >&2
    exit 1
  fi
  if has_secret "${kept}"; then
    echo "FAIL ($1): the consumer's state holds a secret value in the clear" >&2
    exit 1
  fi
}

echo "==> Phase 5: another stack reads what this one makes of a secret"
run_cdkd "the producer deploy" deploy "${PRODUCER}" --exclusively --yes
run_cdkd "the consumer deploy" deploy "${CONSUMER}" --exclusively --yes
expect_parameter "Phase 5" "InPlace" "${MOVED}/in-place" Value "${MOVED_1}"
expect_parameter "Phase 5" "Derived" "${MOVED}/derived" Value "${MOVED_1}"
expect_parameter "Phase 5" "NoteReader" "${MOVED}/note-reader" Value "*** do not edit ***"
assert_moved_state "Phase 5"
MOVED_VERSIONS="$(moved_versions)"
BY_NAME_MODIFIED="$(aws ssm get-parameter --name "${MOVED}/by-${MOVED_1}" --region "${REGION}" \
  --query Parameter.LastModifiedDate --output text)"

echo "==> Phase 5b: an edit of the producer beside the secret sends and replaces no reader"
export CDKD_TEST_PRODUCER_TEXT=second
run_cdkd "the edited producer deploy" deploy "${PRODUCER}" --exclusively --yes
expect_parameter "Phase 5b" "Piece" "${MOVED}/piece" Version 2
run_cdkd "the unedited consumer deploy" deploy "${CONSUMER}" --exclusively --yes
assert_readers_unsent "Phase 5b"

echo "==> Phase 5c: a rotation alone sends nothing"
aws secretsmanager put-secret-value --secret-id "${SECRET_MOVED}" \
  --secret-string "${MOVED_2}-${MOVED_TAIL}" --region "${REGION}" >/dev/null
run_cdkd "the unedited producer deploy" deploy "${PRODUCER}" --exclusively --yes
expect_parameter "Phase 5c" "Piece" "${MOVED}/piece" Version 2
run_cdkd "the unedited consumer deploy" deploy "${CONSUMER}" --exclusively --yes
assert_readers_unsent "Phase 5c"

echo "==> Phase 5d: once the producer is sent the new version, its readers follow or are refused"
export CDKD_TEST_PRODUCER_TEXT=third
run_cdkd "the producer deploy after the rotation" deploy "${PRODUCER}" --exclusively --yes
expect_parameter "Phase 5d" "Piece" "${MOVED}/piece" Value "${MOVED_2}"
if node "${LOCAL_DIST}" deploy "${CONSUMER}" --exclusively --yes --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" >"${LOG}" 2>&1; then
  echo "FAIL (Phase 5d): the deploy that moves a create-only name was not refused" >&2
  show_log >&2
  exit 1
fi
if has_secret "$(cat "${LOG}")"; then
  echo "FAIL (Phase 5d): the refused deploy printed a secret value (output withheld)" >&2
  exit 1
fi
if ! grep -qF 'requires replacement (immutable property changed: Name)' "${LOG}"; then
  echo "FAIL (Phase 5d): the refusal does not name the create-only property" >&2
  show_log >&2
  exit 1
fi
expect_parameter "Phase 5d" "CreateOnly" "${MOVED}/by-${MOVED_1}" LastModifiedDate "${BY_NAME_MODIFIED}"
assert_gone "a parameter exists under the new name" aws ssm get-parameter --name "${MOVED}/by-${MOVED_2}" --region "${REGION}"
export CDKD_TEST_NAMED=false
run_cdkd "the consumer deploy without the name" deploy "${CONSUMER}" --exclusively --yes
expect_parameter "Phase 5d" "InPlace" "${MOVED}/in-place" Value "${MOVED_2}"
expect_parameter "Phase 5d" "Derived" "${MOVED}/derived" Value "${MOVED_2}"
assert_moved_state "Phase 5d"
MOVED_VERSIONS="$(moved_versions)"
run_cdkd "the repeated consumer deploy" deploy "${CONSUMER}" --exclusively --yes
if [ "$(moved_versions)" != "${MOVED_VERSIONS}" ]; then
  echo "FAIL (Phase 5d): a repeated deploy sent a reader again" >&2
  exit 1
fi

echo "==> Phase 6: destroy"
for stack in "${CONSUMER}" "${PRODUCER}" "${STACK}"; do
  if ! node "${LOCAL_DIST}" destroy "${stack}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --force >"${LOG}" 2>&1; then
    echo "FAIL: destroy of ${stack} exited non-zero" >&2
    show_log >&2
    exit 1
  fi
  if has_secret "$(cat "${LOG}")"; then
    echo "FAIL: destroy of ${stack} printed a secret value (output withheld)" >&2
    exit 1
  fi
  show_log
done
for name in "${PREFIX}/plain" "${PREFIX}/reader" "${PREFIX}/same-plain" "${FIRST}" "${UNCUT}" \
  "${MOVED}/piece" "${MOVED}/whole" "${MOVED}/in-place" "${MOVED}/derived" "${MOVED}/by-${MOVED_1}" \
  "${MOVED}/by-${MOVED_2}" "${MOVED}/note" "${MOVED}/note-reader"; do
  assert_gone "a parameter still exists after destroy" aws ssm get-parameter --name "${name}" --region "${REGION}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
for stack in "${CONSUMER}" "${PRODUCER}"; do
  assert_gone "the state file of ${stack} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${stack}/${REGION}/state.json"
done

cleanup
trap - EXIT INT TERM
for secret in "${SECRET_CUT}" "${SECRET_UNCUT}" "${SECRET_MOVED}"; do
  if deleted="$(aws secretsmanager describe-secret --secret-id "${secret}" --region "${REGION}" \
    --query DeletedDate --output text 2>&1)"; then
    if [ "${deleted}" = "None" ]; then
      echo "FAIL: secret ${secret} still exists after the cleanup" >&2
      exit 1
    fi
  elif ! grep -q ResourceNotFoundException <<<"${deleted}"; then
    echo "FAIL: could not tell whether secret ${secret} is deleted: ${deleted}" >&2
    exit 1
  fi
done
for stack in "${CONSUMER}" "${PRODUCER}" "${STACK}"; do
  STATE_PREFIX="$(s3_stack_prefix "${stack}" "${REGION}")"
  s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "secret-split-piece state teardown"
done

echo "[verify] PASS — a whole secret reference changed to its first piece is sent, or its resource replaced; a reader in another stack follows its producer"
