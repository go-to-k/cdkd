#!/usr/bin/env bash

set -euo pipefail

mask() { sed -E 's/[0-9]{12}/<ACCOUNT_ID>/g'; }
exec 2> >(mask >&2)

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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WUR_SUFFIX="r$(date +%s | tail -c 7)$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
export WUR_SUFFIX
# Run-unique, so cleanup never reaches another run's record or resources.
STACK="CdkdCcWriteOnlyUnreadRemovals-${WUR_SUFFIX}"
export WUR_STACK="${STACK}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
NAME="cdkd-wur-${WUR_SUFFIX}"
LOG=""
# Set by phase 1 only: cleanup must never act on an id inherited from the caller's environment.
APP_ID="" MACHINE="" ALIAS="" ACTION="" POOL="" STATES_ROLE="" DELIVERY_ROLE=""

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
owned() { # usage: owned <state json> <logical id prefix> <type> -> the recorded physical id, empty when none
  jq -r --arg id "$2" --arg t "$3" '[.resources | to_entries[] | select((.key | startswith($id)) and .value.resourceType == $t) | .value.physicalId][0] // empty' <<<"$1" 2>/dev/null
}
drop_role() { # usage: drop_role <role name>
  [ -n "$1" ] && aws iam delete-role --role-name "$1" >/dev/null 2>&1
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${LOG}" ] && rm -f "${LOG}"
  # The state names what phase 1 recorded; its own reads stand in once the state is gone.
  local st app machine action pool states delivery
  st="$(state_json 2>/dev/null)"
  app="$(owned "${st}" App AWS::Amplify::App)"
  machine="$(owned "${st}" Machine AWS::StepFunctions::StateMachine)"
  action="$(owned "${st}" Action AWS::ServiceCatalog::ServiceAction)"
  pool="$(owned "${st}" Pool AWS::Cognito::UserPool)"
  states="$(owned "${st}" StatesRole AWS::IAM::Role)"
  delivery="$(owned "${st}" DeliveryRole AWS::IAM::Role)"
  app="${app:-${APP_ID:-}}"
  machine="${machine:-${MACHINE:-}}"
  action="${action:-${ACTION:-}}"
  pool="${pool:-${POOL:-}}"
  states="${states:-${STATES_ROLE:-}}"
  delivery="${delivery:-${DELIVERY_ROLE:-}}"
  [ -n "${st}" ] && [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  # The names below are unique to this run.
  [ -n "${app}" ] && aws amplify delete-app --app-id "${app##*/}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${machine}" ] && aws stepfunctions delete-state-machine --state-machine-arn "${machine}" --region "${REGION}" >/dev/null 2>&1
  aws events remove-permission --event-bus-name "${NAME}" --remove-all-permissions --region "${REGION}" >/dev/null 2>&1
  aws events delete-event-bus --name "${NAME}" --region "${REGION}" >/dev/null 2>&1
  aws firehose delete-delivery-stream --delivery-stream-name "${NAME}" --region "${REGION}" >/dev/null 2>&1
  aws cloudformation delete-stack-set --stack-set-name "${NAME}" --region "${REGION}" >/dev/null 2>&1
  aws location delete-key --key-name "${NAME}" --force-delete --region "${REGION}" >/dev/null 2>&1
  [ -n "${action}" ] && aws servicecatalog delete-service-action --id "${action}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${pool}" ] && aws cognito-idp delete-user-pool --user-pool-id "${pool}" --region "${REGION}" >/dev/null 2>&1
  drop_role "${states}"
  drop_role "${delivery}"
  aws s3 rm "s3://${NAME}" --recursive --region "${REGION}" >/dev/null 2>&1
  aws s3api delete-bucket --bucket "${NAME}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
LOG="$(mktemp)"

deploy() { # usage: deploy <phase> [flags...]
  local phase="$1"
  shift
  WUR_PHASE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
eq() { # usage: eq <description> <got> <want>
  [ "$2" = "$3" ] || { echo "FAIL: $1: got '$2', expected '$3'" >&2; exit 1; }
}
app_read() {
  aws amplify get-app --app-id "${APP_ID}" --region "${REGION}" --output json |
    jq -c '.app | [.description, .enableBasicAuth, .enableAutoBranchCreation, .autoBranchCreationPatterns]'
}
branch_read() {
  aws amplify get-branch --app-id "${APP_ID}" --branch-name main --region "${REGION}" --output json |
    jq -c '.branch | [.description, .enableBasicAuth]'
}
alias_read() { # the versions the alias points at, by number
  aws stepfunctions describe-state-machine-alias --state-machine-alias-arn "${ALIAS}" --region "${REGION}" --output json |
    jq -c '[.description, (.routingConfiguration[] | [(.stateMachineVersionArn | split(":") | last), .weight])]'
}
bus_policy() {
  aws events describe-event-bus --name "${NAME}" --region "${REGION}" --query Policy --output text |
    jq -c '[.Statement[] | [.Sid, .Principal, (.Condition != null)]]' | mask
}
stream_read() {
  aws firehose describe-delivery-stream --delivery-stream-name "${NAME}" --region "${REGION}" --output json |
    jq -c '.DeliveryStreamDescription.Destinations[0].ExtendedS3DestinationDescription | [.BufferingHints.IntervalInSeconds, (.ProcessingConfiguration.Enabled // false)]'
}
key_expiry() { # AWS returns no ExpireTime for a key that never expires
  aws location describe-key --key-name "${NAME}" --region "${REGION}" --output json | jq -c '[.Description, (.ExpireTime // "never")]'
}
descriptions() {
  aws cloudformation describe-stack-set --stack-set-name "${NAME}" --region "${REGION}" --query StackSet.Description --output text
  aws servicecatalog describe-service-action --id "${ACTION}" --region "${REGION}" --query ServiceActionDetail.ServiceActionSummary.Description --output text
}
physical_ids() { state_json | jq -cS '[.resources | to_entries[] | select(.key | test("^(Second|FailingQueue)") | not) | [.key, .value.physicalId]]'; }

UNDER_TEST="App Branch Alias BusPolicy Stream StackSet MapKey Action Branding"

echo "==> Phase 1: deploy every property under test"
deploy 1 2>&1 | mask
# The stream has an SDK provider that writes all it declares, so only a flag moves it to Cloud Control.
deploy 1 --recreate-via-cc-api Stream --force-stateful-recreation 2>&1 | mask
STATE="$(state_json)"
for id in ${UNDER_TEST}; do
  eq "phase 1: the route of ${id}" "$(jq -r --arg id "${id}" '.resources[$id].provisionedBy // "<absent>"' <<<"${STATE}")" cc-api
done
APP_ID="$(owned "${STATE}" App AWS::Amplify::App)"
APP_ID="${APP_ID##*/}"
MACHINE="$(owned "${STATE}" Machine AWS::StepFunctions::StateMachine)"
ALIAS="$(owned "${STATE}" Alias AWS::StepFunctions::StateMachineAlias)"
ACTION="$(owned "${STATE}" Action AWS::ServiceCatalog::ServiceAction)"
POOL="$(owned "${STATE}" Pool AWS::Cognito::UserPool)"
STATES_ROLE="$(owned "${STATE}" StatesRole AWS::IAM::Role)"
DELIVERY_ROLE="$(owned "${STATE}" DeliveryRole AWS::IAM::Role)"
for id in "${APP_ID}" "${MACHINE}" "${ALIAS}" "${ACTION}" "${POOL}" "${STATES_ROLE}" "${DELIVERY_ROLE}"; do
  [ -n "${id}" ] || { echo "FAIL: phase 1: the state lacks a resource this fixture checks" >&2; exit 1; }
done
IDS="$(physical_ids)"
eq "phase 1: app" "$(app_read)" '["one",true,true,["feat/*"]]'
eq "phase 1: branch" "$(branch_read)" '["one",true]'
eq "phase 1: alias" "$(alias_read)" '["one",["1",100]]'
eq "phase 1: bus policy" "$(bus_policy)" '[["s","*",true]]'
eq "phase 1: stream" "$(stream_read)" '[60,false]'
eq "phase 1: key" "$(key_expiry)" '["one","never"]'
echo "    OK: all nine on Cloud Control, every value checked here is live"

echo "==> Phase 2: remove them, or move them to their other spelling"
deploy 2 --pin-cc-api Stream 2>&1 | mask
STATE="$(state_json)"
eq "phase 2: the route of Stream" "$(jq -r .resources.Stream.provisionedBy <<<"${STATE}")" cc-api
eq "phase 2: physical ids" "$(physical_ids)" "${IDS}"
eq "phase 2: app keeps its settings" "$(app_read)" '["two",true,true,["feat/*"]]'
eq "phase 2: branch keeps its settings" "$(branch_read)" '["two",true]'
eq "phase 2: alias on the new version" "$(alias_read)" '["two",["2",100]]'
eq "phase 2: bus policy" "$(bus_policy)" '[["s",{"AWS":"arn:aws:iam::<ACCOUNT_ID>:root"},false]]'
eq "phase 2: stream" "$(stream_read)" '[120,true]'
eq "phase 2: key" "$(key_expiry)" '["two","never"]'
eq "phase 2: descriptions" "$(descriptions | paste -sd, -)" "two,two"
for pair in App:BasicAuthConfig App:AutoBranchCreationConfig Branch:BasicAuthConfig Alias:DeploymentPreference \
  BusPolicy:Action BusPolicy:Principal BusPolicy:Condition Stream:S3DestinationConfiguration \
  StackSet:OperationPreferences MapKey:NoExpiry MapKey:ForceUpdate Action:AcceptLanguage Branding:ReturnMergedResources; do
  jq -e --arg id "${pair%%:*}" --arg p "${pair##*:}" '.resources[$id].properties | has($p) | not' <<<"${STATE}" >/dev/null ||
    { echo "FAIL: phase 2: the record of ${pair%%:*} still names ${pair##*:}" >&2; exit 1; }
done
echo "    OK: the values AWS keeps are kept, both spellings moved, all in place"

echo "==> Phase 2 again: no drift and nothing to deploy"
WUR_PHASE=2 node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 | mask
deploy 2 --pin-cc-api Stream >"${LOG}" 2>&1 || { mask <"${LOG}" >&2; echo "FAIL: the unchanged deploy failed" >&2; exit 1; }
grep -qi "no changes" "${LOG}" || { mask <"${LOG}" >&2; echo "FAIL: the unchanged deploy changed something" >&2; exit 1; }
echo "    OK: clean"

echo "==> Phase 3: add some back beside a failing queue; the rollback removes them again"
set +e
deploy 3 --pin-cc-api Stream >"${LOG}" 2>&1
RC=$?
set -e
mask <"${LOG}"
[ "${RC}" != "0" ] || { echo "FAIL: phase 3 deploy exited 0; the failing queue did not fail" >&2; exit 1; }
for needle in "App restored successfully" "Alias restored successfully" "BusPolicy restored successfully" "Stream restored successfully" \
  "leaves ProcessingConfiguration of the previous ExtendedS3DestinationConfiguration in effect" \
  "declare BasicAuthConfig, and AWS keeps the setting the reverted deploy sent"; do
  grep -qF "${needle}" "${LOG}" || { echo "FAIL: phase 3 output lacks '${needle}'" >&2; exit 1; }
done
eq "phase 3: physical ids" "$(physical_ids)" "${IDS}"
eq "phase 3: app" "$(app_read)" '["two",true,true,["feat/*"]]'
eq "phase 3: alias" "$(alias_read)" '["two",["2",100]]'
eq "phase 3: bus policy" "$(bus_policy)" '[["s",{"AWS":"arn:aws:iam::<ACCOUNT_ID>:root"},false]]'
eq "phase 3: stream" "$(stream_read)" '[120,true]'
STATE="$(state_json)"
eq "phase 3: the record holds the phase 2 spellings" "$(jq -c '.resources | [
  (.App.properties | has("BasicAuthConfig")),
  (.Alias.properties | has("DeploymentPreference"), has("RoutingConfiguration")),
  (.BusPolicy.properties | has("Action"), has("Statement")),
  (.Stream.properties | has("S3DestinationConfiguration"), has("ExtendedS3DestinationConfiguration"))]' <<<"${STATE}")" \
  '[false,false,true,false,true,false,true]'
echo "    OK: the rollback restored all four"

echo "==> Phase 4: turn both settings off by declaring it"
deploy 4 --pin-cc-api Stream 2>&1 | mask
eq "phase 4: app" "$(app_read | jq -c '.[1:3]')" '[false,false]'
echo "    OK: off"

echo "==> Destroy"
WUR_PHASE=2 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | mask
assert_gone "app ${APP_ID} still exists after destroy" aws amplify get-app --app-id "${APP_ID}" --region "${REGION}"
assert_gone "the state machine alias still exists after destroy" aws stepfunctions describe-state-machine-alias --state-machine-alias-arn "${ALIAS}" --region "${REGION}"
assert_gone "event bus ${NAME} still exists after destroy" aws events describe-event-bus --name "${NAME}" --region "${REGION}"
assert_gone "delivery stream ${NAME} still exists after destroy" aws firehose describe-delivery-stream --delivery-stream-name "${NAME}" --region "${REGION}"
assert_gone "stack set ${NAME} still exists after destroy" aws cloudformation describe-stack-set --stack-set-name "${NAME}" --region "${REGION}"
assert_gone "API key ${NAME} still exists after destroy" aws location describe-key --key-name "${NAME}" --region "${REGION}"
assert_gone "the service action still exists after destroy" aws servicecatalog describe-service-action --id "${ACTION}" --region "${REGION}"
assert_gone "the user pool still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}"
assert_gone "bucket ${NAME} still exists after destroy" aws s3api head-bucket --bucket "${NAME}" --region "${REGION}"
assert_gone "role ${STATES_ROLE} still exists after destroy" aws iam get-role --role-name "${STATES_ROLE}"
assert_gone "role ${DELIVERY_ROLE} still exists after destroy" aws iam get-role --role-name "${DELIVERY_ROLE}"
assert_gone "state ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: every resource and the state are gone"
trap - EXIT INT TERM
cleanup
# Purge after cleanup: each `aws s3 rm` writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-write-only-unread-removals state teardown"
echo ""
echo "[verify] PASS -- cc-write-only-unread-removals"
