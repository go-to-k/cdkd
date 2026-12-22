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
CRC_SUFFIX="r$(date +%s | tail -c 7)$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
export CRC_SUFFIX
# Run-unique, so cleanup never reaches another run's record or resources.
STACK="CdkdCcRemovalCfnCompletes-${CRC_SUFFIX}"
export CRC_STACK="${STACK}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
NAME="cdkd-crc-${CRC_SUFFIX}"
LOG=""
# Set by phase 1 only: cleanup must never act on an id inherited from the caller's environment.
FILES_ID="" LOCATION="" PACKAGE="" GATEWAY="" TARGET="" VPC="" SUBNETS="" KEY_A="" KEY_B=""

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
owned() { # usage: owned <state json> <logical id> -> the recorded physical id, empty when none
  jq -r --arg id "$2" '.resources[$id].physicalId // empty' <<<"$1" 2>/dev/null
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${LOG}" ] && rm -f "${LOG}"
  # The state names what phase 1 recorded; its own reads stand in once the state is gone.
  local st fs loc pkg gw target vpc keys subnets key id
  st="$(state_json 2>/dev/null)"
  fs="$(owned "${st}" Files)"
  loc="$(owned "${st}" Location)"
  pkg="$(owned "${st}" Package)"
  gw="$(owned "${st}" Gateway)"
  target="$(owned "${st}" Target)"
  vpc="$(jq -r '[.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId][0] // empty' <<<"${st}")"
  keys="$(jq -r '.resources[] | select(.resourceType == "AWS::KMS::Key") | .physicalId' <<<"${st}")"
  subnets="$(jq -r '.resources[] | select(.resourceType == "AWS::EC2::Subnet") | .physicalId' <<<"${st}")"
  fs="${fs:-${FILES_ID:-}}"
  loc="${loc:-${LOCATION:-}}"
  pkg="${pkg:-${PACKAGE:-}}"
  gw="${gw:-${GATEWAY:-}}"
  target="${target:-${TARGET:-}}"
  vpc="${vpc:-${VPC:-}}"
  keys="${keys:-${KEY_A:-} ${KEY_B:-}}"
  subnets="${subnets:-${SUBNETS:-}}"
  [ -n "${st}" ] && [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  # The names below are unique to this run.
  aws events delete-connection --name "${NAME}" --region "${REGION}" >/dev/null 2>&1
  aws events delete-archive --archive-name "${NAME}" --region "${REGION}" >/dev/null 2>&1
  aws events delete-event-bus --name "${NAME}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${loc}" ] && aws datasync delete-location --location-arn "${loc}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${pkg}" ] && aws sagemaker delete-model-package --model-package-name "${pkg}" --region "${REGION}" >/dev/null 2>&1
  aws sagemaker delete-model-package-group --model-package-group-name "${NAME}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${fs}" ] && aws s3files delete-file-system --file-system-id "${fs##*/}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${target}" ] && aws vpc-lattice delete-resource-configuration --resource-configuration-identifier "${target}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${gw}" ] && aws vpc-lattice delete-resource-gateway --resource-gateway-identifier "${gw}" --region "${REGION}" >/dev/null 2>&1
  for key in ${keys}; do
    aws kms schedule-key-deletion --key-id "${key}" --pending-window-in-days 7 --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${vpc}" ] && aws ec2 describe-vpcs --vpc-ids "${vpc}" --region "${REGION}" >/dev/null 2>&1; then
    sleep 30
    for id in ${subnets}; do
      aws ec2 delete-subnet --subnet-id "${id}" --region "${REGION}" >/dev/null 2>&1
    done
    aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" >/dev/null 2>&1
  fi
  aws s3 rm "s3://${NAME}" --recursive --region "${REGION}" >/dev/null 2>&1
  aws s3api delete-bucket --bucket "${NAME}" --region "${REGION}" >/dev/null 2>&1
  aws iam delete-role-policy --role-name "${NAME}" --policy-name p >/dev/null 2>&1
  aws iam delete-role --role-name "${NAME}" >/dev/null 2>&1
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
  CRC_PHASE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
eq() { # usage: eq <description> <got> <want>
  [ "$2" = "$3" ] || { echo "FAIL: $1: got '$2', expected '$3'" >&2; exit 1; }
}
sync_rules() { # the file system's rules, without the counter AWS moves
  aws s3files get-synchronization-configuration --file-system-id "${FILES_ID}" --region "${REGION}" --output json |
    jq -cS '{i: [.importDataRules[] | {prefix, trigger, sizeLessThan}], e: [.expirationDataRules[].daysAfterLastAccess]}'
}
connection_read() {
  aws events describe-connection --name "${NAME}" --region "${REGION}" --output json |
    jq -c '[.ConnectionState, (.InvocationConnectivityParameters != null), .Description, .AuthParameters.ApiKeyAuthParameters.ApiKeyName]'
}
connection_secret_key() { # never prints the value: only whether the key is still the declared one
  local arn
  arn="$(aws events describe-connection --name "${NAME}" --region "${REGION}" --query SecretArn --output text)" || return 1
  aws secretsmanager get-secret-value --secret-id "${arn}" --region "${REGION}" --query SecretString --output text |
    jq -r 'if .api_key_value == "cdkd-integ-dummy" then "same" else "changed" end'
}
archive_read() {
  aws events describe-archive --archive-name "${NAME}" --region "${REGION}" --output json |
    jq -c '[.Description, (.KmsKeyIdentifier | split("/") | last)]'
}
location_key() { # the CMK DataSync encrypts the location's secret with
  aws datasync describe-location-object-storage --location-arn "${LOCATION}" --region "${REGION}" --output json |
    jq -r '.CmkSecretConfig.KmsKeyArn // "<none>" | split("/") | last'
}
approval() {
  aws sagemaker describe-model-package --model-package-name "${PACKAGE}" --region "${REGION}" --output json |
    jq -r '.ApprovalDescription // "<none>"'
}
recorded_without() { # usage: recorded_without <logical id> <property>
  state_json | jq -e --arg id "$1" --arg p "$2" '.resources[$id].properties | has($p) | not' >/dev/null ||
    { echo "FAIL: the record of $1 still names $2" >&2; exit 1; }
}

DECLARED_RULES='{"e":[7],"i":[{"prefix":"","sizeLessThan":65536,"trigger":"ON_FILE_ACCESS"}]}'
DEFAULT_RULES='{"e":[30],"i":[{"prefix":"","sizeLessThan":131072,"trigger":"ON_DIRECTORY_FIRST_ACCESS"}]}'

echo "==> Phase 1: deploy every property under test"
deploy 1 2>&1 | mask
# The archive has an SDK provider that writes all it declares, so only a flag moves it to Cloud Control.
deploy 1 --recreate-via-cc-api Archive --force-stateful-recreation 2>&1 | mask
STATE="$(state_json)"
for id in Files Connection Archive Location Package; do
  eq "phase 1: the route of ${id}" "$(jq -r --arg id "${id}" '.resources[$id].provisionedBy // "<absent>"' <<<"${STATE}")" cc-api
done
IDS="$(jq -cS '[.resources | (.Files, .Connection, .Archive, .Location, .Package) | .physicalId]' <<<"${STATE}")"
FILES_ID="$(owned "${STATE}" Files)"
FILES_ID="${FILES_ID##*/}"
LOCATION="$(owned "${STATE}" Location)"
PACKAGE="$(owned "${STATE}" Package)"
GATEWAY="$(owned "${STATE}" Gateway)"
TARGET="$(owned "${STATE}" Target)"
VPC="$(jq -r '[.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId][0] // empty' <<<"${STATE}")"
SUBNETS="$(jq -r '.resources[] | select(.resourceType == "AWS::EC2::Subnet") | .physicalId' <<<"${STATE}")"
for id in "${FILES_ID}" "${LOCATION}" "${PACKAGE}" "${GATEWAY}" "${TARGET}" "${VPC}"; do
  [ -n "${id}" ] || { echo "FAIL: phase 1: the state lacks a resource this fixture checks" >&2; exit 1; }
done
KEY_A="$(jq -r '[.resources | to_entries[] | select(.key | startswith("KeyA")) | .value.physicalId][0]' <<<"${STATE}")"
KEY_B="$(jq -r '[.resources | to_entries[] | select(.key | startswith("KeyB")) | .value.physicalId][0]' <<<"${STATE}")"
eq "phase 1: synchronization rules" "$(sync_rules)" "${DECLARED_RULES}"
eq "phase 1: connection" "$(connection_read)" '["ACTIVE",true,"cdkd integ","k"]'
eq "phase 1: archive" "$(archive_read)" "[\"cdkd integ archive\",\"${KEY_A}\"]"
eq "phase 1: location key" "$(location_key)" "${KEY_A}"
echo "    OK: all five on Cloud Control; every value checked here is live (phase 2 checks ApprovalDescription)"

echo "==> Phase 2: set the model package's ApprovalDescription by update"
deploy 2 --pin-cc-api Archive 2>&1 | mask
eq "phase 2: ApprovalDescription" "$(approval)" second
echo "    OK: ApprovalDescription is live"

echo "==> Phase 3: remove the five properties"
deploy 3 --pin-cc-api Archive 2>&1 | mask
eq "phase 3: the route of Archive" "$(state_json | jq -r .resources.Archive.provisionedBy)" cc-api
eq "phase 3: physical ids" "$(state_json | jq -cS '[.resources | (.Files, .Connection, .Archive, .Location, .Package) | .physicalId]')" "${IDS}"
eq "phase 3: synchronization rules are AWS's defaults" "$(sync_rules)" "${DEFAULT_RULES}"
eq "phase 3: connection without its private endpoint" "$(connection_read)" '["AUTHORIZED",false,"cdkd integ","k"]'
eq "phase 3: the connection's API key" "$(connection_secret_key)" same
eq "phase 3: archive keeps its text beside the new key" "$(archive_read)" "[\"cdkd integ archive\",\"${KEY_B}\"]"
eq "phase 3: location keeps its key" "$(location_key)" "${KEY_A}"
eq "phase 3: ApprovalDescription" "$(approval)" "<none>"
recorded_without Files SynchronizationConfiguration
recorded_without Connection InvocationConnectivityParameters
recorded_without Archive Description
recorded_without Location CmkSecretConfig
recorded_without Package ApprovalDescription
echo "    OK: two resets, one clear and two kept values, as CloudFormation leaves them, all in place"

echo "==> Phase 4: add two back beside a failing queue; the rollback removes them again"
set +e
deploy 4 --pin-cc-api Archive >"${LOG}" 2>&1
RC=$?
set -e
mask <"${LOG}"
[ "${RC}" != "0" ] || { echo "FAIL: phase 4 deploy exited 0; the failing queue did not fail" >&2; exit 1; }
for needle in "Files restored successfully" "Connection restored successfully"; do
  grep -qF "${needle}" "${LOG}" || { echo "FAIL: phase 4 output lacks '${needle}'" >&2; exit 1; }
done
eq "phase 4: synchronization rules" "$(sync_rules)" "${DEFAULT_RULES}"
eq "phase 4: connection" "$(connection_read)" '["AUTHORIZED",false,"cdkd integ","k"]'
eq "phase 4: the connection's API key" "$(connection_secret_key)" same
recorded_without Files SynchronizationConfiguration
recorded_without Connection InvocationConnectivityParameters
echo "    OK: the rollback reset both again"

echo "==> Destroy"
CRC_PHASE=3 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | mask
assert_gone "file system ${FILES_ID} still exists after destroy" aws s3files get-file-system --file-system-id "${FILES_ID}" --region "${REGION}"
assert_gone "connection ${NAME} still exists after destroy" aws events describe-connection --name "${NAME}" --region "${REGION}"
assert_gone "archive ${NAME} still exists after destroy" aws events describe-archive --archive-name "${NAME}" --region "${REGION}"
assert_gone "event bus ${NAME} still exists after destroy" aws events describe-event-bus --name "${NAME}" --region "${REGION}"
assert_gone "bucket ${NAME} still exists after destroy" aws s3api head-bucket --bucket "${NAME}" --region "${REGION}"
assert_gone "role ${NAME} still exists after destroy" aws iam get-role --role-name "${NAME}"
assert_gone "the location still exists after destroy" aws datasync describe-location-object-storage --location-arn "${LOCATION}" --region "${REGION}"
assert_gone "the model package group still exists after destroy" aws sagemaker describe-model-package-group --model-package-group-name "${NAME}" --region "${REGION}"
assert_gone "the model package still exists after destroy" aws sagemaker describe-model-package --model-package-name "${PACKAGE}" --region "${REGION}"
assert_gone "the resource configuration still exists after destroy" aws vpc-lattice get-resource-configuration --resource-configuration-identifier "${TARGET}" --region "${REGION}"
assert_gone "the resource gateway still exists after destroy" aws vpc-lattice get-resource-gateway --resource-gateway-identifier "${GATEWAY}" --region "${REGION}"
assert_gone "the VPC still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
for key in "${KEY_A}" "${KEY_B}"; do
  eq "after destroy: the state of a KMS key" "$(aws kms describe-key --key-id "${key}" --region "${REGION}" --query KeyMetadata.KeyState --output text)" PendingDeletion
done
assert_gone "state ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: every resource and the state are gone"
trap - EXIT INT TERM
cleanup
# Purge after cleanup: each `aws s3 rm` writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-removal-cfn-completes state teardown"
echo ""
echo "[verify] PASS -- cc-removal-cfn-completes"
