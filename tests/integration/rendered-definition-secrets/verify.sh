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
DOC_NAME=""
API_ID=""
# The state as cdkd saved it, before a phase seeds a record that holds the values.
STATE_SAVED=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${ASSEMBLY:-}" ]; then rm -rf "${ASSEMBLY%/cdk.out}"; fi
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
  if [ -n "${DOC_NAME}" ]; then
    aws ssm delete-document --name "${DOC_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${API_ID}" ]; then
    aws apigatewayv2 delete-api --api-id "${API_ID}" --region "${REGION}" >/dev/null 2>&1 || true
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
document_content() {
  aws ssm get-document --name "${DOC_NAME}" --document-format YAML --region "${REGION}" --query Content --output text
}
set_default_document_version() { # usage: set_default_document_version <version> <text it holds>
  aws ssm update-document-default-version --name "${DOC_NAME}" --document-version "$1" --region "${REGION}" >/dev/null
  for _ in $(seq 1 60); do
    if grep -qF -- "$2" <<<"$(document_content)"; then return 0; fi
    sleep 1
  done
  echo "FAIL: AWS does not read back version $1 of the document" >&2
  exit 1
}
observed_document() { # usage: observed_document <jq path below Content>
  state_json | jq -r ".resources.Doc.observedProperties.Content$1 // \"MISSING\""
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
DRIFT_JSON=""
drift() { # usage: drift [flags...]; sets DRIFT_RC, DRIFT_OUT (all output) and DRIFT_JSON (stdout alone)
  local stderr_file stderr
  stderr_file="$(mktemp)"
  DRIFT_RC=0
  DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" 2>"${stderr_file}")" || DRIFT_RC=$?
  stderr="$(cat "${stderr_file}")"
  rm -f "${stderr_file}"
  DRIFT_OUT="${DRIFT_JSON}"$'\n'"${stderr}"
  case " $* " in *" --json "*)
    if [ -n "${stderr}" ]; then
      assert_no_secret "cdkd drift --json stderr" "${stderr}"
      printf '    cdkd drift --json said on stderr: %s\n' "${stderr}"
    fi
    ;;
  esac
}
assert_drift() { # usage: assert_drift "<phase>" <exit code>; every form of the command, and what each prints
  local form
  for form in "" --verbose "--revert --dry-run" "--accept --dry-run" --json; do
    # shellcheck disable=SC2086
    drift ${form}
    assert_no_secret "$1 cdkd drift ${form}" "${DRIFT_OUT}"
    case "${form}" in "" | --json) assert_eq "$1 cdkd drift ${form} exit code" "$2" "${DRIFT_RC}" ;; esac
  done
}
assert_drifted() { # usage: assert_drifted "<phase>" <logical id> <path>...; reads the last `drift --json`
  local phase="$1" id="$2" path paths
  shift 2
  paths="$(jq -r --arg id "${id}" '.[].drifted[] | select(.logicalId == $id) | .changes[].path' <<<"${DRIFT_JSON}")"
  for path in "$@"; do
    if ! grep -qxF -- "${path}" <<<"${paths}"; then
      echo "FAIL: ${phase} drift does not report ${path} of ${id}; it reports: ${paths}" >&2
      exit 1
    fi
  done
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
write_marks() { # what changes when a machine, the document or the flow is written
  local arn
  for arn in "${TEXT_ARN}" "${FILLED_ARN}"; do
    aws stepfunctions describe-state-machine --state-machine-arn "${arn}" --region "${REGION}" --query revisionId --output text
  done
  aws ssm describe-document --name "${DOC_NAME}" --region "${REGION}" --query Document.LatestVersion --output text
  aws cloudcontrol get-resource --type-name AWS::Bedrock::Flow --identifier "${FLOW_ID}" --region "${REGION}" \
    --query ResourceDescription.Properties --output text | jq -r '.UpdatedAt'
}
update_definition() { # usage: update_definition <arn> <definition>
  aws stepfunctions update-state-machine --state-machine-arn "$1" --definition "$2" --region "${REGION}" >/dev/null
}
wait_definition() { # usage: wait_definition <arn> <definition>; until AWS reads it back
  for _ in $(seq 1 60); do
    if [ "$(machine_definition "$1")" = "$2" ]; then return 0; fi
    sleep 1
  done
  echo "FAIL: AWS does not read back the definition set by hand" >&2
  exit 1
}
set_definition() { # usage: set_definition <arn> <definition>
  update_definition "$1" "$2"
  wait_definition "$1" "$2"
}
set_definitions() { # usage: set_definitions <of TextMachine> <of FilledMachine>
  update_definition "${TEXT_ARN}" "$1"
  update_definition "${FILLED_ARN}" "$2"
  wait_definition "${TEXT_ARN}" "$1"
  wait_definition "${FILLED_ARN}" "$2"
}
set_secrets() { # usage: set_secrets <pin> <long>
  aws secretsmanager put-secret-value --secret-id "${RDS_SECRET_PREFIX}-pin" --secret-string "$1" --region "${REGION}" >/dev/null
  aws secretsmanager put-secret-value --secret-id "${RDS_SECRET_PREFIX}-long" --secret-string "$2" --region "${REGION}" >/dev/null
}

ASSEMBLY="$(mktemp -d)/cdk.out"
node "${LOCAL_DIST}" synth "${STACK}" --output "${ASSEMBLY}" --region "${REGION}" >/dev/null
RETAGGED_ASSEMBLY="${ASSEMBLY%/cdk.out}/retagged"
CDKD_TEST_DOC_TAG=v2 node "${LOCAL_DIST}" synth "${STACK}" --output "${RETAGGED_ASSEMBLY}" --region "${REGION}" >/dev/null

DROPPED_ASSEMBLY="${ASSEMBLY%/cdk.out}/dropped"
CDKD_TEST_DROP_STAGE_VARIABLES=true node "${LOCAL_DIST}" synth "${STACK}" --output "${DROPPED_ASSEMBLY}" --region "${REGION}" >/dev/null

echo "==> [${SECONDS}s] Phase 0: create the secrets outside the stack"
aws secretsmanager create-secret --name "${RDS_SECRET_PREFIX}-pin" --secret-string "${PIN}" --region "${REGION}" >/dev/null
aws secretsmanager create-secret --name "${RDS_SECRET_PREFIX}-long" --secret-string "${LONG}" --region "${REGION}" >/dev/null

echo "==> [${SECONDS}s] Phase 1: deploy"
DEPLOY_OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" --app "${ASSEMBLY}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
  echo "FAIL: Phase 1 deploy exited non-zero" >&2
  sed -e "s/${PIN}/<pin>/g" -e "s/${PIECE}/<piece>/g" <<<"${DEPLOY_OUT}" >&2
  exit 1
}
assert_no_secret "Phase 1 deploy output" "${DEPLOY_OUT}"
TEXT_ARN="$(physical_id TextMachine)"
FILLED_ARN="$(physical_id FilledMachine)"
FLOW_ID="$(physical_id FilledFlow)"
DOC_NAME="$(physical_id Doc)"
API_ID="$(physical_id Api)"
assert_nonempty "Phase 1 TextMachine physicalId" "${TEXT_ARN}"
assert_nonempty "Phase 1 FilledMachine physicalId" "${FILLED_ARN}"
assert_nonempty "Phase 1 FilledFlow physicalId" "${FLOW_ID}"
assert_nonempty "Phase 1 Doc physicalId" "${DOC_NAME}"
assert_nonempty "Phase 1 Api physicalId" "${API_ID}"
assert_holds "Phase 1 live definition of TextMachine (pin)" "$(machine_definition "${TEXT_ARN}")" "x-${PIN}-y"
assert_holds "Phase 1 live definition of TextMachine (long)" "$(machine_definition "${TEXT_ARN}")" "x-${LONG}-y"
assert_holds "Phase 1 live definition of FilledMachine (piece)" "$(machine_definition "${FILLED_ARN}")" "x-${PIECE}-y"
assert_holds "Phase 1 live definition of FilledFlow (piece)" "$(flow_definition)" "x-${PIECE}-y"
assert_eq "Phase 1 the members AWS adds to the flow" '[[],[],[],[]]' "$(flow_definition | jq -c '
  (.Nodes | map({key: .Name, value: .}) | from_entries) as $n
  | $n.Pr.Configuration.Prompt.SourceConfiguration.Inline as $prompt
  | [$n.In.Inputs, $n.Out.Outputs, $prompt.TemplateConfiguration.Text.InputVariables, $prompt.InferenceConfiguration.Text.StopSequences]')"
assert_holds "Phase 1 live content of Doc (pin)" "$(document_content)" "x-${PIN}-y"
assert_no_secret "Phase 1 state.json" "$(state_json)"
assert_eq "Phase 1 observed public text of Doc" "as-is" "$(observed_document .description)"
case "$(observed_document '.mainSteps[0].inputs.runCommand[0]')" in
  'echo x-{{resolve:secretsmanager:'*'}}-y') : ;;
  *) echo "FAIL: Phase 1 the observed pin of Doc is not spelled as its reference" >&2; exit 1 ;;
esac
assert_eq "Phase 1 observed public text of TextMachine" "as-is" "$(observed_result TextMachine plain)"
case "$(observed_result TextMachine pin)" in
  'x-{{resolve:secretsmanager:'*'}}-y') : ;;
  *) echo "FAIL: Phase 1 the observed pin of TextMachine is not spelled as its reference" >&2; exit 1 ;;
esac
assert_eq "Phase 1 observed public text of FilledMachine" "as-is" "$(observed_result FilledMachine plain)"
assert_eq "Phase 1 observed piece of FilledMachine" "***" "$(observed_result FilledMachine piece)"
echo "    AWS holds the values; state.json and the deploy output hold none"

echo "==> [${SECONDS}s] Phase 2: drift is clean and shows no secret"
assert_drift "Phase 2" 0

echo "==> [${SECONDS}s] Phase 2b: an unchanged redeploy writes no definition"
MARKS_BEFORE="$(write_marks)"
assert_eq "Phase 2b values read" "4" "$(grep -cvE '^(null)?$' <<<"${MARKS_BEFORE}")"
DEPLOY_OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" --app "${ASSEMBLY}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
  echo "FAIL: Phase 2b redeploy exited non-zero" >&2
  exit 1
}
assert_no_secret "Phase 2b deploy output" "${DEPLOY_OUT}"
assert_eq "Phase 2b revision of each machine, version of the document and update time of the flow" "${MARKS_BEFORE}" "$(write_marks)"

echo "==> [${SECONDS}s] Phase 2c: drift reports public text edited by hand"
DOC_BEFORE="$(document_content)"
EDITED_VERSION="$(aws ssm update-document --name "${DOC_NAME}" --document-version '$LATEST' --document-format YAML \
  --content "${DOC_BEFORE//as-is/edited-by-hand}" --region "${REGION}" --query DocumentDescription.DocumentVersion --output text)"
TEXT_BEFORE="$(machine_definition "${TEXT_ARN}")"
FILLED_BEFORE="$(machine_definition "${FILLED_ARN}")"
set_definitions "${TEXT_BEFORE//as-is/edited-by-hand}" "${FILLED_BEFORE//as-is/edited-by-hand}"
set_default_document_version "${EDITED_VERSION}" "edited-by-hand"
assert_drift "Phase 2c" 1
for id in TextMachine FilledMachine; do
  assert_drifted "Phase 2c" "${id}" "Definition.States.A.Result.plain"
  assert_holds "Phase 2c drift report of ${id}" "$(jq -c --arg id "${id}" '.[].drifted[] | select(.logicalId == $id)' <<<"${DRIFT_JSON}")" "edited-by-hand"
done
assert_drifted "Phase 2c" Doc "Content.description"
set_definition "${FILLED_ARN}" "${FILLED_BEFORE}"
drift --revert --yes
assert_eq "Phase 2c drift --revert exit code" "0" "${DRIFT_RC}"
assert_no_secret "Phase 2c cdkd drift --revert" "${DRIFT_OUT}"
for _ in $(seq 1 60); do
  AFTER="$(machine_definition "${TEXT_ARN}")"
  if [ "${AFTER}" != "${TEXT_BEFORE//as-is/edited-by-hand}" ]; then break; fi
  sleep 1
done
assert_holds "Phase 2c TextMachine after the revert (public text)" "${AFTER}" "as-is"
assert_holds "Phase 2c TextMachine after the revert (pin)" "${AFTER}" "x-${PIN}-y"
assert_holds "Phase 2c TextMachine after the revert (long)" "${AFTER}" "x-${LONG}-y"
for _ in $(seq 1 60); do
  AFTER="$(document_content)"
  if ! grep -qF -- "edited-by-hand" <<<"${AFTER}"; then break; fi
  sleep 1
done
assert_holds "Phase 2c Doc after the revert (public text)" "${AFTER}" "as-is"
assert_holds "Phase 2c Doc after the revert (pin)" "${AFTER}" "x-${PIN}-y"
drift
assert_eq "Phase 2c drift exit code after the revert" "0" "${DRIFT_RC}"
# Reads every version saved so far, those of the deploys included.
assert_no_version_holds_a_secret "Phase 2c"

echo "==> [${SECONDS}s] Phase 2d: a secret that left its place by hand is not shown"
moved() { # usage: moved "<what>" <jq edit> <path>...; one update of both machines, then one report
  local what="$1" edit="$2"
  shift 2
  set_definitions "$(jq -c "${edit}" <<<"${TEXT_BEFORE}")" "$(jq -c "${edit}" <<<"${FILLED_BEFORE}")"
  drift
  assert_no_secret "Phase 2d ${what}, cdkd drift" "${DRIFT_OUT}"
  drift --json
  assert_no_secret "Phase 2d ${what}, cdkd drift --json" "${DRIFT_OUT}"
  assert_eq "Phase 2d ${what}, drift exit code" "1" "${DRIFT_RC}"
  assert_drifted "Phase 2d ${what}" TextMachine "${@//@SECOND@/long}"
  assert_drifted "Phase 2d ${what}" FilledMachine "${@//@SECOND@/piece}"
}
moved "state renamed" '.StartAt = "Ren" | .States = {Ren: .States.A}' \
  "Definition.States.A" "Definition.States.***"
moved "value copied into a text and into a key" '.States.A.Result |= (.plain = .pin | .[.pin] = 1)' \
  "Definition.States.A.Result.plain" "Definition.States.A.Result.***"
moved "text beside one secret edited and another member removed" \
  '.States.A.Result |= ((if has("piece") then "piece" else "long" end) as $m | .[$m] |= sub("^x-"; "z-") | del(.pin))' \
  "Definition.States.A.Result.pin" "Definition.States.A.Result.@SECOND@"
set_definitions "${TEXT_BEFORE}" "${FILLED_BEFORE}"
drift
assert_eq "Phase 2d drift exit code with the definitions put back" "0" "${DRIFT_RC}"

echo "==> [${SECONDS}s] Phase 2e: after a rotation, a deploy that changes only a tag stores neither value (go-to-k/cdkd#9626)"
document_tag() {
  aws ssm list-tags-for-resource --resource-type Document --resource-id "${DOC_NAME}" --region "${REGION}" \
    --query "TagList[?Key=='cdkd-integ-rds'].Value | [0]" --output text
}
observed_command() { observed_document '.mainSteps[0].inputs.runCommand[0]'; }
tag_deploy() { # usage: tag_deploy <assembly> <tag it sets>; the document keeps its content
  DEPLOY_OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" --app "$1" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
    echo "FAIL: Phase 2e deploy of tag $2 exited non-zero" >&2
    exit 1
  }
  assert_no_secret "Phase 2e deploy output, tag $2" "${DEPLOY_OUT}"
  assert_eq "Phase 2e live tag" "$2" "$(document_tag)"
  assert_eq "Phase 2e physicalId of Doc" "${DOC_NAME}" "$(physical_id Doc)"
  assert_eq "Phase 2e version of Doc" "${VERSION_BEFORE}" "$(latest_document_version)"
  assert_holds "Phase 2e live content of Doc (the pin of before the rotation)" "$(document_content)" "x-${PIN}-y"
  assert_no_secret "Phase 2e state.json, tag $2" "$(state_json)"
  # Compared, not printed: a wrong value may be a secret.
  if [ "$(observed_command)" != "${COMMAND_BEFORE}" ]; then
    echo "FAIL: Phase 2e the observed command of Doc is not the reference stored before" >&2
    exit 1
  fi
}
latest_document_version() {
  aws ssm describe-document --name "${DOC_NAME}" --region "${REGION}" --query Document.LatestVersion --output text
}
COMMAND_BEFORE="$(observed_command)"
case "${COMMAND_BEFORE}" in
  'echo x-{{resolve:secretsmanager:'*'}}-y') : ;;
  *) echo "FAIL: Phase 2e the observed command of Doc is not spelled as its reference" >&2; exit 1 ;;
esac
VERSION_BEFORE="$(latest_document_version)"
assert_eq "Phase 2e live tag before" "v1" "$(document_tag)"
set_secrets "${NEW_PIN}" "cdkdinteg-${NEW_PIECE}"
tag_deploy "${RETAGGED_ASSEMBLY}" v2
set_secrets "${PIN}" "${LONG}"
tag_deploy "${ASSEMBLY}" v1
assert_no_version_holds_a_secret "Phase 2e"
drift
assert_eq "Phase 2e drift exit code with the secrets put back" "0" "${DRIFT_RC}"
# With no rotation, a tag-only deploy must not hide an edit beside the secret.
DEFAULT_BEFORE="$(aws ssm describe-document --name "${DOC_NAME}" --region "${REGION}" --query Document.DefaultVersion --output text)"
EDITED="$(document_content | sed 's/^description: as-is$/description: edited by hand/')"
assert_holds "Phase 2e edited content of Doc" "${EDITED}" "edited by hand"
aws ssm update-document --name "${DOC_NAME}" --document-version '$LATEST' --document-format YAML \
  --content "${EDITED}" --region "${REGION}" >/dev/null
VERSION_BEFORE="$(latest_document_version)"
set_default_document_version "${VERSION_BEFORE}" "edited by hand"
tag_deploy "${RETAGGED_ASSEMBLY}" v2
drift --json
assert_eq "Phase 2e drift exit code after the edit and a tag-only deploy" "1" "${DRIFT_RC}"
assert_drifted "Phase 2e the edit" Doc Content.description
set_default_document_version "${DEFAULT_BEFORE}" "as-is"
tag_deploy "${ASSEMBLY}" v1
drift
assert_eq "Phase 2e drift exit code with the edit undone" "0" "${DRIFT_RC}"

echo "==> [${SECONDS}s] Phase 2f: a map with a secret that AWS keeps after the template drops it is not drift (go-to-k/cdkd#9652)"
live_stage() { # usage: live_stage <JMESPath>
  aws apigatewayv2 get-stage --api-id "${API_ID}" --stage-name kept --region "${REGION}" --query "$1" --output text
}
deploy_stage() { # usage: deploy_stage <assembly>
  DEPLOY_OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" --app "$1" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
    echo "FAIL: Phase 2f deploy exited non-zero" >&2
    exit 1
  }
  assert_no_secret "Phase 2f deploy output" "${DEPLOY_OUT}"
}
assert_stage_kept() { # usage: assert_stage_kept "<when>"; AWS still has the variables, and state only their mask
  assert_holds "Phase 2f $1, the live variable" "$(live_stage StageVariables.db)" "x-${LONG}-y"
  assert_no_secret "Phase 2f $1, state.json" "$(state_json)"
  assert_eq "Phase 2f $1, the observed variables" '{"db":"***","mode":"***"}' \
    "$(state_json | jq -cS '.resources.Stage.observedProperties.StageVariables')"
  assert_eq "Phase 2f $1, the masked positions" '[["StageVariables"]]' \
    "$(state_json | jq -c '.resources.Stage.observedMaskedLeaves')"
}
stage_in_drift() { # the last `drift --json`: how it lists the stage
  jq -c '[.[] | (.drifted[] | select(.logicalId == "Stage") | .changes[].path), (.notCompared[] | select(.logicalId == "Stage") | .cause)]' <<<"${DRIFT_JSON}"
}
deploy_stage "${DROPPED_ASSEMBLY}"
assert_stage_kept "after the drop"
assert_drift "Phase 2f" 0
assert_eq "Phase 2f how drift lists the stage" '["maskedEcho"]' "$(stage_in_drift)"
set_secrets "${PIN}" "cdkdinteg-${NEW_PIECE}"
drift --json
assert_no_secret "Phase 2f drift after a rotation" "${DRIFT_OUT}"
assert_eq "Phase 2f how drift lists the stage after a rotation" '["maskedEcho"]' "$(stage_in_drift)"
set_secrets "${PIN}" "${LONG}"
aws apigatewayv2 update-stage --api-id "${API_ID}" --stage-name kept --description edited-by-hand --region "${REGION}" >/dev/null
drift --json
assert_eq "Phase 2f drift exit code after an edit of the description" "1" "${DRIFT_RC}"
assert_drifted "Phase 2f" Stage Description
assert_eq "Phase 2f how drift lists the edited stage" '["Description","maskedEcho"]' "$(stage_in_drift)"
drift --revert --yes
assert_no_secret "Phase 2f drift --revert" "${DRIFT_OUT}"
[ "${DRIFT_RC}" = 0 ] || printf '%s\n' "${DRIFT_OUT}" >&2
assert_eq "Phase 2f drift --revert exit code" "0" "${DRIFT_RC}"
assert_eq "Phase 2f live description after the revert" "as-is" "$(live_stage Description)"
assert_stage_kept "after the revert"
drift
assert_eq "Phase 2f drift exit code after the revert" "0" "${DRIFT_RC}"
deploy_stage "${ASSEMBLY}"
drift
assert_eq "Phase 2f drift exit code with the variables declared again" "0" "${DRIFT_RC}"
assert_no_version_holds_a_secret "Phase 2f"

echo "==> [${SECONDS}s] Phase 3: after a rotation drift shows neither the old nor the new value"
set_secrets "${NEW_PIN}" "cdkdinteg-${NEW_PIECE}"
assert_drift "Phase 3" 1

echo "==> [${SECONDS}s] Phase 4: without a snapshot"
STATE_SAVED="$(state_json)"
jq '.resources |= map_values(del(.observedProperties, .observedMaskedLeaves))' <<<"${STATE_SAVED}" | put_state
assert_eq "Phase 4 seeded record has no snapshot" "MISSING" "$(observed_result TextMachine plain)"
assert_drift "Phase 4" 1

echo "==> [${SECONDS}s] Phase 5: a snapshot an older cdkd saved in the clear"
set_secrets "${PIN}" "${LONG}"
jq --argjson text "$(machine_definition "${TEXT_ARN}")" --argjson filled "$(machine_definition "${FILLED_ARN}")" \
  --argjson flow "$(flow_definition)" --arg command "echo x-${PIN}-y" '
  .resources.TextMachine.observedProperties.Definition = $text
  | .resources.FilledMachine.observedProperties.Definition = $filled
  | .resources.FilledFlow.observedProperties.Definition = $flow
  | .resources.Doc.observedProperties.Content.mainSteps[0].inputs.runCommand[0] = $command' <<<"${STATE_SAVED}" | put_state
assert_holds "Phase 5 seeded state.json (pin)" "$(state_json)" "x-${PIN}-y"
assert_holds "Phase 5 seeded state.json (piece)" "$(state_json)" "x-${PIECE}-y"
assert_drift "Phase 5 before scrub" 0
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

echo "==> [${SECONDS}s] Phase 6: destroy"
DESTROY_RC=0
DESTROY_OUT="$(node "${LOCAL_DIST}" destroy "${STACK}" --app "${ASSEMBLY}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose 2>&1)" || DESTROY_RC=$?
assert_no_secret "Phase 6 destroy output" "${DESTROY_OUT}"
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: Phase 6 destroy exited ${DESTROY_RC}" >&2
  tail -40 <<<"${DESTROY_OUT}" >&2
  exit 1
fi
for arn in "${TEXT_ARN}" "${FILLED_ARN}"; do
  MACHINE_STATUS=DELETING
  for _ in $(seq 1 60); do
    if gone_probe aws stepfunctions describe-state-machine --state-machine-arn "${arn}" --query status --output text --region "${REGION}"; then
      MACHINE_STATUS=GONE
      break
    fi
    sleep 2
  done
  assert_eq "state machine after destroy" "GONE" "${MACHINE_STATUS}"
done
assert_gone "flow ${FLOW_ID} still exists after destroy" aws cloudcontrol get-resource --type-name AWS::Bedrock::Flow --identifier "${FLOW_ID}" --region "${REGION}"
assert_gone "document ${DOC_NAME} still exists after destroy" aws ssm describe-document --name "${DOC_NAME}" --region "${REGION}"
assert_gone "API ${API_ID} still exists after destroy" aws apigatewayv2 get-api --api-id "${API_ID}" --region "${REGION}"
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

echo "[verify] PASS — a secret in a rendered definition reaches neither state nor the drift report, also after a rotation and a tag-only deploy, and scrub removes one an older cdkd saved (${SECONDS}s) (issues #9221, #9237, #9626, #9652)"
