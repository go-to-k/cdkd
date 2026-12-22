#!/bin/bash

set -euo pipefail

# The aws first-arg guard matters: a "command not found" error would match the not-found signature
# and pass silently.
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

STACK="CdkdCodeBuildProjectExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

PROJECT_NAME="${STACK}-batch"
REGISTRY_PROJECT_NAME="${STACK}-registry"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  state_destroy_rc=1
  if [ -x "${LOCAL_DIST}" ]; then
    # Without --state-bucket this targets cdk.json's placeholder: the harness exports
    # STATE_BUCKET, not CDKD_STATE_BUCKET.
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" \
      --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    state_destroy_rc=$?
  fi
  # Sweep scaffolding only by ids from this run's state, never by name (parallel runs). Order:
  # project, SG and subnet, VPC.
  aws codebuild delete-project --name "${PROJECT_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws codebuild delete-project --name "${REGISTRY_PROJECT_NAME}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${REGISTRY_SECRET_ARN:-}" ] && aws secretsmanager delete-secret --secret-id "${REGISTRY_SECRET_ARN}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  [ -n "${SG_ID:-}" ] && aws ec2 delete-security-group --group-id "${SG_ID}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${SUBNET_ID:-}" ] && aws ec2 delete-subnet --subnet-id "${SUBNET_ID}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${VPC_ID:-}" ] && aws ec2 delete-vpc --vpc-id "${VPC_ID}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${ARTIFACT_BUCKET:-}" ] && aws s3 rb "s3://${ARTIFACT_BUCKET}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    # Remove state.json only if destroy succeeded: it is the only pointer to leftover resources.
    if [ "${state_destroy_rc:-1}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    # Remove lock.json unconditionally: a stranded lock makes `state destroy` itself fail.
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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
  echo "FAIL: local binary not built at ${LOCAL_DIST} -- run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

project_field() { # usage: project_field <jq-path>
  aws codebuild batch-get-projects --names "${PROJECT_NAME}" --region "${REGION}" \
    --output json | jq -r "if (.projects | length) == 0 then
        \"FAIL-PROJECT-NOT-FOUND\" else (.projects[0] | $1 | tostring) end"
}

assert_field() { # usage: assert_field <description> <jq-path> <expected>
  local desc="$1" path="$2" want="$3" got
  got="$(project_field "${path}")"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: ${desc}: expected '${want}', got '${got}'" >&2
    exit 1
  fi
  echo "    ok: ${desc} = ${got}"
}

# A key ARN reads back as is, but the removal reset reads back the ALIAS ARN. DescribeKey creates
# a missing AWS managed key.
CDKD_INTEG_CB_KEY_ARN="$(aws kms describe-key --key-id alias/aws/s3 --region "${REGION}" \
  --query 'KeyMetadata.Arn' --output text)"
case "${CDKD_INTEG_CB_KEY_ARN}" in
  arn:aws*:kms:*:key/?*) ;;
  *) echo "FAIL: could not resolve the aws/s3 managed key ARN (got '${CDKD_INTEG_CB_KEY_ARN}')" >&2; exit 1 ;;
esac
export CDKD_INTEG_CB_KEY_ARN

check_member_baseline() { # usage: check_member_baseline <type> <key> <phase label> [env args...]
  local type="$1" key="$2" label="$3" report rc=0
  shift 3
  report=$(env "$@" node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || rc=$?
  if [ "${rc}" -gt 2 ] || ! jq -e . >/dev/null 2>&1 <<<"${report}"; then
    echo "FAIL: cdkd drift exited ${rc} without a JSON report after ${label}" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  fi
  if ! jq -e --arg stack "${STACK}" --arg type "${type}" --arg key "${key}" '
    def member: .path == $key or (.path | startswith($key + ".")) or (.path | startswith($key + "["));
    [.[] | select(.stack == $stack)] as $reports |
    ($reports | length) == 1 and
    ([$reports[0].clean[], ($reports[0].drifted // [])[] | select(.type == $type)] | length) >= 1 and
    ([($reports[0].drifted // [])[] | select(.type == $type) | .changes[] | select(member)] | length) == 0 and
    ([($reports[0].notCompared // [])[] | select(.type == $type)] | length) == 0
  ' <<<"${report}" >/dev/null; then
    echo "FAIL: ${type} ${key} is drifted, or a ${type} is not compared, after ${label} (#6609)" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  fi
  echo "    OK: every ${type} ${key} is drift-clean after ${label} (#6609)"
}

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
state_lids() { # usage: state_lids <resourceType> -- every logical id of that type
  state_json | jq -r --arg t "$1" '.resources | to_entries[] | select(.value.resourceType == $t) | .key'
}
state_field() { # usage: state_field <logical-id> <jq path into the record>
  state_json | jq -r --arg l "$1" ".resources[\$l] | $2"
}
# Read the state baseline directly: drift skips a key whose live value is the declared one, hiding
# a stale baseline.
assert_observed_member() { # usage: assert_observed_member <logical-id> <jq path into observedProperties> <live JSON, '' for none> <label>
  local recorded live
  recorded=$(state_json | jq -cS --arg l "$1" \
    ".resources[\$l].observedProperties as \$o | if \$o == null then \"<no baseline>\" else ((\$o | $2) // \"<absent>\") end") \
    || { echo "FAIL: cannot read the state record of $1 after $4" >&2; exit 1; }
  if [ -z "$3" ]; then live='"<absent>"'; else live=$(jq -cS . <<<"$3"); fi
  if [ "${recorded}" != "${live}" ]; then
    echo "FAIL: $1's recorded baseline $2 is not what AWS holds after $4 (#6609)" >&2
    echo "  recorded: ${recorded}" >&2
    echo "  live:     ${live}" >&2
    exit 1
  fi
  echo "    OK: $1's baseline $2 is the live value after $4 (#6609)"
}

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

echo "==> Phase 1: assert every optional field landed"
assert_field "buildBatchConfig.timeoutInMins"  '.buildBatchConfig.timeoutInMins' '120'
assert_field "buildBatchConfig.combineArtifacts" '.buildBatchConfig.combineArtifacts' 'true'
# CloudFormation drops BatchReportMode on a source that does not report build status.
assert_field "buildBatchConfig.batchReportMode dropped" '.buildBatchConfig.batchReportMode' 'null'
assert_field "description"                     '.description'            'cdkd-integ-description'
assert_field "timeoutInMinutes"                '.timeoutInMinutes'       '25'
assert_field "queuedTimeoutInMinutes"          '.queuedTimeoutInMinutes' '100'
assert_field "concurrentBuildLimit"            '.concurrentBuildLimit'   '2'
assert_field "autoRetryLimit"                  '.autoRetryLimit'         '3'
assert_field "cache.type"                      '.cache.type'             'LOCAL'
assert_field "logsConfig.cloudWatchLogs.status" '.logsConfig.cloudWatchLogs.status' 'DISABLED'
assert_field "encryptionKey (the managed key's KEY ARN)" '.encryptionKey' "${CDKD_INTEG_CB_KEY_ARN}"
assert_field "user tags"                       '[.tags[]? | select(.key | startswith("aws:") | not) | "\(.key)=\(.value)"] | join(",")' 'cdkd-integ-tag=phase1'
assert_field "vpcConfig subnet + security group count" \
  '[(.vpcConfig.subnets // [] | length), (.vpcConfig.securityGroupIds // [] | length)] | join(",")' '1,1'
VPC_ID_P1="$(project_field '.vpcConfig.vpcId')"
case "${VPC_ID_P1}" in
  vpc-?*) echo "    ok: vpcConfig.vpcId = ${VPC_ID_P1}" ;;
  *) echo "FAIL: vpcConfig.vpcId: expected a vpc- id, got '${VPC_ID_P1}'" >&2; exit 1 ;;
esac
assert_field "fileSystemLocations identifiers"  '[.fileSystemLocations[]?.identifier] | join(",")' 'efs1'
assert_field "secondarySources identifiers"     '[.secondarySources[]?.sourceIdentifier] | join(",")' 'src2'
assert_field "secondarySourceVersions"          '[.secondarySourceVersions[]? | "\(.sourceIdentifier)=\(.sourceVersion)"] | join(",")' 'src2=refs/heads/main'
assert_field "secondaryArtifacts identifiers"   '[.secondaryArtifacts[]?.artifactIdentifier] | join(",")' 'art2'
assert_field "badge.badgeEnabled"               '.badge.badgeEnabled' 'true'
assert_field "projectVisibility"               '.projectVisibility'      'PUBLIC_READ'
ROLE_ARN_P1="$(project_field '.serviceRole')"
assert_field "resourceAccessRole (the service role)" '.resourceAccessRole' "${ROLE_ARN_P1}"
PROVISIONED_BY_P1="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r \
  '[.resources[] | select(.resourceType == "AWS::CodeBuild::Project") | .provisionedBy // "sdk"] | unique | join(" ")')"
if [ "${PROVISIONED_BY_P1}" != "sdk" ]; then
  echo "FAIL: the project's routing layer is '${PROVISIONED_BY_P1}', expected 'sdk'" >&2
  exit 1
fi
echo "    ok: provisionedBy = sdk"

PROJECT_ARN_P1="$(project_field '.arn')"
PROJECT_CREATED_P1="$(project_field '.created')"

state_physical_id() { # usage: state_physical_id <resourceType>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg t "$1" \
    '[.resources[] | select(.resourceType == $t) | .physicalId] | if length == 1 then .[0] else "" end'
}
VPC_ID="$(state_physical_id 'AWS::EC2::VPC')"
SUBNET_ID="$(state_physical_id 'AWS::EC2::Subnet')"
SG_ID="$(state_physical_id 'AWS::EC2::SecurityGroup')"
ARTIFACT_BUCKET="$(state_physical_id 'AWS::S3::Bucket')"
# Read here so cleanup() sweeps the secret whatever fails next.
REGISTRY_SECRET_ARN="$(state_physical_id 'AWS::SecretsManager::Secret')"
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: state VPC id: expected one vpc- id, got '${VPC_ID}'" >&2; exit 1 ;; esac
case "${SUBNET_ID}" in subnet-?*) ;; *) echo "FAIL: state subnet id: expected one subnet- id, got '${SUBNET_ID}'" >&2; exit 1 ;; esac
case "${SG_ID}" in sg-?*) ;; *) echo "FAIL: state security group id: expected one sg- id, got '${SG_ID}'" >&2; exit 1 ;; esac
if [ -z "${ARTIFACT_BUCKET}" ]; then
  echo "FAIL: state secondary-artifact bucket: expected one bucket name, got none" >&2
  exit 1
fi
assert_field "vpcConfig.vpcId is the recorded VPC" '.vpcConfig.vpcId' "${VPC_ID}"
echo "    ok: scaffolding ids ${VPC_ID} ${SUBNET_ID} ${SG_ID} ${ARTIFACT_BUCKET}"
check_member_baseline AWS::CodeBuild::Project Visibility "Phase 1 (the PUBLIC_READ write)"
CB_LIDS=$(state_lids AWS::CodeBuild::Project)
[ -n "${CB_LIDS}" ] || { echo "FAIL: no AWS::CodeBuild::Project in state after Phase 1" >&2; exit 1; }
for _lid in ${CB_LIDS}; do
  assert_observed_member "${_lid}" .Visibility "$(aws codebuild batch-get-projects --region "${REGION}" \
    --names "$(state_field "${_lid}" .physicalId)" --query 'projects[0].projectVisibility' --output json)" \
    "Phase 1 (the PUBLIC_READ write)"
done

# The out-of-band value is the secret NAME, read back as sent: it differs from the ARN but names
# the same secret.
echo "==> Phase 1a: drift reports a registry credential changed out of band, and --revert restores it"
case "${REGISTRY_SECRET_ARN}" in
  arn:aws*:secretsmanager:*) ;;
  *) echo "FAIL: state registry secret: expected one secret ARN, got '${REGISTRY_SECRET_ARN}'" >&2; exit 1 ;;
esac
registry_env() {
  aws codebuild batch-get-projects --names "${REGISTRY_PROJECT_NAME}" --region "${REGION}" \
    --output json | jq -c '.projects[0].environment'
}
REG_ENV="$(registry_env)"
if [ "$(jq -r '.registryCredential.credential' <<<"${REG_ENV}")" != "${REGISTRY_SECRET_ARN}" ]; then
  echo "FAIL: the registry project's credential is not the stack's secret ARN: ${REG_ENV}" >&2
  exit 1
fi
REGISTRY_SECRET_NAME="$(aws secretsmanager describe-secret --secret-id "${REGISTRY_SECRET_ARN}" \
  --region "${REGION}" --query Name --output text)"
aws codebuild update-project --name "${REGISTRY_PROJECT_NAME}" --region "${REGION}" \
  --environment "$(jq -c --arg n "${REGISTRY_SECRET_NAME}" '.registryCredential.credential = $n' <<<"${REG_ENV}")" \
  >/dev/null
codebuild_drift_paths() { # prints the drifted CodeBuild paths; sets DRIFT_RC / DRIFT_REPORT
  DRIFT_RC=0
  DRIFT_REPORT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json)" || DRIFT_RC=$?
  REG_PATHS="$(jq -r --arg stack "${STACK}" '[.[] | select(.stack == $stack) | (.drifted // [])[]
    | select(.type == "AWS::CodeBuild::Project") | .changes[].path] | unique | join(",")' <<<"${DRIFT_REPORT}")"
}
codebuild_drift_paths
if [ "${DRIFT_RC}" != "1" ] || [ "${REG_PATHS}" != "Environment.RegistryCredential.Credential" ]; then
  echo "FAIL: drift after the out-of-band credential change: rc=${DRIFT_RC}, CodeBuild paths '${REG_PATHS}'" \
    "(expected rc=1 and Environment.RegistryCredential.Credential, go-to-k/cdkd#8510)" >&2
  printf '%s\n' "${DRIFT_REPORT}" >&2
  exit 1
fi
echo "    ok: drift reports Environment.RegistryCredential.Credential"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
if [ "$(registry_env | jq -r '.registryCredential.credential')" != "${REGISTRY_SECRET_ARN}" ]; then
  echo "FAIL: drift --revert did not restore the registry credential (go-to-k/cdkd#8510)" >&2
  exit 1
fi
codebuild_drift_paths
if [ "${DRIFT_RC}" -gt 1 ] || [ -n "${REG_PATHS}" ]; then
  echo "FAIL: CodeBuild drift after the registry credential revert: rc=${DRIFT_RC}, paths '${REG_PATHS}' (go-to-k/cdkd#8510)" >&2
  printf '%s\n' "${DRIFT_REPORT}" >&2
  exit 1
fi
echo "    ok: --revert restored the secret ARN and no CodeBuild project drifts"

echo "==> Phase 1b: --recreate-via-cc-api moves the project onto Cloud Control, and back"
PROJECT_LID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::CodeBuild::Project")
    | select(.key | startswith("BatchProject")) | .key] | first // ""')"
if [ -z "${PROJECT_LID}" ]; then
  echo "FAIL: could not read the project's logical id from ${STATE_KEY}" >&2
  exit 1
fi
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --recreate-via-cc-api "${PROJECT_LID}" \
  --yes
ROUTE_P1B="$(state_field "${PROJECT_LID}" .provisionedBy)"
if [ "${ROUTE_P1B}" != "cc-api" ]; then
  echo "FAIL: after --recreate-via-cc-api the project is recorded provisionedBy '${ROUTE_P1B}', expected 'cc-api'" >&2
  exit 1
fi
PROJECT_ARN_P1B="$(project_field '.arn')"
if [ "${PROJECT_ARN_P1B}" != "${PROJECT_ARN_P1}" ]; then
  echo "FAIL: the Cloud Control re-create changed the project ARN (${PROJECT_ARN_P1} -> ${PROJECT_ARN_P1B})" >&2
  exit 1
fi
PROJECT_CREATED_P1B="$(project_field '.created')"
if [ "${PROJECT_CREATED_P1B}" = "${PROJECT_CREATED_P1}" ]; then
  echo "FAIL: --recreate-via-cc-api did not re-create the project (created ${PROJECT_CREATED_P1} unchanged)" >&2
  exit 1
fi
assert_field "vpcConfig.vpcId survives the Cloud Control re-create" '.vpcConfig.vpcId' "${VPC_ID}"
echo "    ok: project re-created by Cloud Control (created ${PROJECT_CREATED_P1B})"

node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --recreate-via-sdk-provider "${PROJECT_LID}" \
  --yes
ROUTE_P1C="$(state_field "${PROJECT_LID}" .provisionedBy)"
if [ "${ROUTE_P1C}" != "sdk" ]; then
  echo "FAIL: after --recreate-via-sdk-provider the project is recorded provisionedBy '${ROUTE_P1C}', expected 'sdk'" >&2
  exit 1
fi
PROJECT_CREATED_P1C="$(project_field '.created')"
if [ "${PROJECT_CREATED_P1C}" = "${PROJECT_CREATED_P1B}" ]; then
  echo "FAIL: --recreate-via-sdk-provider did not re-create the project (created ${PROJECT_CREATED_P1B} unchanged)" >&2
  exit 1
fi
echo "    ok: project back on its SDK provider (created ${PROJECT_CREATED_P1C})"

echo "==> Phase 2: redeploy with CDKD_TEST_REMOVAL=true (drops the optional fields)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

echo "==> Phase 2: the ONE field CFn resets must be gone"
assert_field "buildBatchConfig cleared on removal" '.buildBatchConfig' 'null'
assert_field "projectVisibility reset on removal" '.projectVisibility'  'PRIVATE'
assert_field "resourceAccessRole cleared on removal" '.resourceAccessRole' 'null'
assert_field "encryptionKey reset to the managed key on removal" \
  '(.encryptionKey // "") | test(":alias/aws/s3$")' 'true'
assert_field "user tags removed on removal" \
  '[.tags[]? | select(.key | startswith("aws:") | not)] | length' '0'

echo "==> Phase 2: the seven fields CFn RETAINS must be unchanged"
assert_field "description retained"            '.description'            'cdkd-integ-description'
assert_field "timeoutInMinutes retained"       '.timeoutInMinutes'       '25'
assert_field "queuedTimeoutInMinutes retained" '.queuedTimeoutInMinutes' '100'
assert_field "concurrentBuildLimit retained"   '.concurrentBuildLimit'   '2'
assert_field "autoRetryLimit retained"         '.autoRetryLimit'         '3'
assert_field "cache.type retained"             '.cache.type'             'LOCAL'
assert_field "logsConfig retained"             '.logsConfig.cloudWatchLogs.status' 'DISABLED'

echo "==> Phase 2: the six fields CFn KEEPS (go-to-k/cdkd#5492) must be unchanged"
assert_field "vpcConfig retained"               '.vpcConfig.vpcId' "${VPC_ID_P1}"
assert_field "fileSystemLocations retained"     '[.fileSystemLocations[]?.identifier] | join(",")' 'efs1'
assert_field "secondarySources retained"        '[.secondarySources[]?.sourceIdentifier] | join(",")' 'src2'
assert_field "secondarySourceVersions retained" '[.secondarySourceVersions[]? | "\(.sourceIdentifier)=\(.sourceVersion)"] | join(",")' 'src2=refs/heads/main'
assert_field "secondaryArtifacts retained"      '[.secondaryArtifacts[]?.artifactIdentifier] | join(",")' 'art2'
assert_field "badge.badgeEnabled retained"      '.badge.badgeEnabled' 'true'

PROJECT_ARN_P2="$(project_field '.arn')"
if [ "${PROJECT_ARN_P1}" != "${PROJECT_ARN_P2}" ]; then
  echo "FAIL: project was REPLACED across the removal update (${PROJECT_ARN_P1} -> ${PROJECT_ARN_P2}); the reset must be in-place" >&2
  exit 1
fi
echo "    ok: project ARN unchanged (in-place update)"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

echo "==> Phase 3: assert the project is gone"
# batch-get-projects exits 0 for a missing name (listed in projectsNotFound), so assert_gone would
# false-FAIL.
NOT_FOUND_COUNT="$(aws codebuild batch-get-projects --names "${PROJECT_NAME}" \
  --region "${REGION}" --query 'length(projectsNotFound)' --output text)"
if [ "${NOT_FOUND_COUNT}" != "1" ]; then
  echo "FAIL: CodeBuild project ${PROJECT_NAME} survived destroy (projectsNotFound=${NOT_FOUND_COUNT})" >&2
  exit 1
fi
NOT_FOUND_COUNT="$(aws codebuild batch-get-projects --names "${REGISTRY_PROJECT_NAME}" \
  --region "${REGION}" --query 'length(projectsNotFound)' --output text)"
if [ "${NOT_FOUND_COUNT}" != "1" ]; then
  echo "FAIL: CodeBuild project ${REGISTRY_PROJECT_NAME} survived destroy (projectsNotFound=${NOT_FOUND_COUNT})" >&2
  exit 1
fi

echo "==> Phase 3: assert the go-to-k/cdkd#5492 scaffolding is gone"
assert_gone "VPC ${VPC_ID} survived destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "subnet ${SUBNET_ID} survived destroy" \
  aws ec2 describe-subnets --subnet-ids "${SUBNET_ID}" --region "${REGION}"
assert_gone "security group ${SG_ID} survived destroy" \
  aws ec2 describe-security-groups --group-ids "${SG_ID}" --region "${REGION}"
assert_gone "secondary-artifact bucket ${ARTIFACT_BUCKET} survived destroy" \
  aws s3api head-bucket --bucket "${ARTIFACT_BUCKET}"

echo "==> Phase 3: assert state was removed"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "PASS: BuildBatchConfig removal reset + the seven CFn-retained fields verified end to end"
