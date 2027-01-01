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

CDKD_TEST_RUN_ID="$(node -p 'crypto.randomUUID()')"
export CDKD_TEST_RUN_ID
STACK="CdkdFsxRouteTablesExample${CDKD_TEST_RUN_ID}"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SCOPE="${STACK}-${REGION}"
QUEUE="${STACK}-fail"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
FS_IDS=""
VPC_ID=""
[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }

tagged_filesystems() {
  aws fsx describe-file-systems --region "${REGION}" \
    --query "FileSystems[?Tags[?Key=='cdkd-integ' && Value=='${SCOPE}']].FileSystemId" --output text
}

sweep_backups() {
  local fs="$1" rows id status deadline=$((SECONDS + 900))
  case "${fs}" in
    fs-?*) ;;
    *) echo "WARNING: teardown sweep refused for '${fs}'" >&2; return 1 ;;
  esac
  while [ "${SECONDS}" -lt "${deadline}" ]; do
    rows="$(aws fsx describe-backups --region "${REGION}" --filters "Name=file-system-id,Values=${fs}" \
      --query "Backups[?Lifecycle!='DELETED'].[BackupId,Lifecycle]" --output text)" || return 1
    [ -n "${rows}" ] || return 0
    while read -r id status; do
      case "${status}" in
        AVAILABLE|FAILED) aws fsx delete-backup --region "${REGION}" --backup-id "${id}" >/dev/null || return 1 ;;
      esac
    done <<<"${rows}"
    sleep 15
  done
  echo "FAIL: backups remain for ${fs}: ${rows}" >&2
  return 1
}

cleanup() { (
  set +eu
  local tagged fs id deadline url filter="Name=tag:cdkd-integ,Values=${SCOPE}"
  case "${SCOPE}" in
    CdkdFsxRouteTablesExample?*-"${REGION}") ;;
    *) echo "WARNING: teardown sweep refused for '${SCOPE}'" >&2; return 1 ;;
  esac
  tagged="$(tagged_filesystems)" || echo "WARNING: failed to list ${STACK} file systems" >&2
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --stack-region "${REGION}" --yes
  if url="$(aws sqs get-queue-url --queue-name "${QUEUE}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"; then
    aws sqs delete-queue --queue-url "${url}" --region "${REGION}"
  fi
  for fs in ${tagged}; do
    deadline=$((SECONDS + 1800))
    while [ "${SECONDS}" -lt "${deadline}" ]; do
      if (gone_probe aws fsx describe-file-systems --region "${REGION}" --file-system-ids "${fs}"); then break; fi
      aws fsx delete-file-system --region "${REGION}" --file-system-id "${fs}" >/dev/null
      sleep 15
    done
    [ "${SECONDS}" -lt "${deadline}" ] || echo "WARNING: check file system ${fs}" >&2
  done
  for fs in ${FS_IDS} ${tagged}; do
    sweep_backups "${fs}" || echo "WARNING: check backups for ${fs}" >&2
  done
  for id in $(aws ec2 describe-subnets --region "${REGION}" --filters "${filter}" --query 'Subnets[].SubnetId' --output text); do
    aws ec2 delete-subnet --region "${REGION}" --subnet-id "${id}"
  done
  for id in $(aws ec2 describe-route-tables --region "${REGION}" --filters "${filter}" --query 'RouteTables[].RouteTableId' --output text); do
    aws ec2 delete-route-table --region "${REGION}" --route-table-id "${id}"
  done
  for id in $(aws ec2 describe-vpcs --region "${REGION}" --filters "${filter}" --query 'Vpcs[].VpcId' --output text); do
    aws ec2 delete-vpc --region "${REGION}" --vpc-id "${id}"
  done
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}"
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json"
) }

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
cleanup

check_state() {
  local phase="$1" expected="$2" time="$3" state ids live
  state="$(node "${LOCAL_DIST}" state show "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --json)"
  ids="$(jq -er '.state.resources | [.Ontap.physicalId, .OpenZFS.physicalId] |
    select(all(.[]; startswith("fs-")) and .[0] != .[1]) | join(" ")' <<<"${state}")"
  if [ -n "${FS_IDS}" ] && [ "${FS_IDS}" != "${ids}" ]; then
    echo "FAIL: file systems replaced: ${FS_IDS} -> ${ids}" >&2
    exit 1
  fi
  FS_IDS="${ids}"
  VPC_ID="$(jq -er '.state.resources.Vpc.physicalId | select(startswith("vpc-"))' <<<"${state}")"
  live="$(aws fsx describe-file-systems --region "${REGION}" --file-system-ids ${FS_IDS} --output json)"
  jq -e --argjson live "${live}" --arg table "${expected}" --arg time "${time}" --arg phase "${phase}" --arg outside "${4:-}" '
    .state.resources as $r |
    (if $table == "" then [] else [$r[$table].physicalId] end) as $routes |
    ($r.FailingQueue.properties.MessageRetentionPeriod | tostring) == "345600" and
    all($routes[]; startswith("rtb-")) and $r.RouteA.physicalId != $r.RouteB.physicalId and
    all("Ontap", "OpenZFS";
      . as $name | $r[$name] as $record | ($name + "Configuration") as $key |
      $record.properties[$key] as $declared | $record.observedProperties[$key] as $observed |
      [$live.FileSystems[] | select(.FileSystemId == $record.physicalId)] as $fs |
      $record.provisionedBy == "sdk" and ($fs | length) == 1 and $fs[0].Lifecycle == "AVAILABLE" and
      $declared.WeeklyMaintenanceStartTime == $time and
      (if $phase == "omit" then ($declared | has("RouteTableIds") | not)
       else $declared.RouteTableIds == $routes end) and
      $observed.WeeklyMaintenanceStartTime == $time and $observed.RouteTableIds == $routes and
      $fs[0][$key].WeeklyMaintenanceStartTime == $time and
      ($fs[0][$key].RouteTableIds // []) == ($routes + (if $outside == "" then [] else [$outside] end))
    )' <<<"${state}" >/dev/null || {
    echo "FAIL: ${phase}, expected ${expected:-no routes} and maintenance ${time}" >&2
    jq 'def routes: (.OntapConfiguration // .OpenZFSConfiguration).RouteTableIds;
      .state.resources | {Ontap,OpenZFS}[] | {physicalId,provisionedBy,
      declared: (.properties | routes), observed: (.observedProperties | routes)}' <<<"${state}" >&2
    jq '.FileSystems[] | {FileSystemId,Lifecycle} +
      ((.OntapConfiguration // .OpenZFSConfiguration) | {RouteTableIds,WeeklyMaintenanceStartTime})' <<<"${live}" >&2
    exit 1
  }
  # FSx tags associated route tables after EC2 creates them.
  local report rc=0
  report="$(node "${LOCAL_DIST}" drift "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --json)" || rc=$?
  if [ -n "${4:-}" ]; then
    if [ "${rc}" -gt 1 ] || ! jq -e --arg outside "$4" '
      length == 1 and (.[0].drifted |
        [.[] | select(.type == "AWS::FSx::FileSystem")] |
        (map(.logicalId) | sort) == ["Ontap", "OpenZFS"] and
        all(.[]; .referencesUnresolved == false and
          .changes == [{path: (.logicalId + "Configuration.RouteTableIds"), stateValue: [], awsValue: [$outside]}]))
      ' <<<"${report}" >/dev/null; then
      echo "FAIL: outside ${phase} routes not reported as drift (exit ${rc}): ${report}" >&2
      exit 1
    fi
    echo "    both outside associations remain in AWS only and are reported as drift"
    return 0
  fi
  if [ "${rc}" -gt 1 ] || ! jq -e --arg stack "${STACK}" '
    length == 1 and (.[0] |
      .stack == $stack and
      ([.clean[] | select(.type == "AWS::FSx::FileSystem" and .referencesUnresolved == false) | .logicalId] |
        sort == ["Ontap", "OpenZFS"]) and
      ((.deleted + .notSupported + .skipped + .notCompared) | length == 0) and
      all(.drifted[];
        .type == "AWS::EC2::RouteTable" and (.logicalId == "RouteA" or .logicalId == "RouteB") and
        (.changes | length == 1) and (.changes[0] |
          .path == "Tags" and
          (.awsValue | sort) == ((.stateValue + [{Key:"AmazonFSx", Value:"ManagedByAmazonFSx"}]) | sort)))
    )' <<<"${report}" >/dev/null; then
    echo "FAIL: unexpected drift after ${phase} (exit ${rc}): ${report}" >&2
    exit 1
  fi
}

deploy_and_check() {
  echo "==> ${STACK}: $1"
  node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes --no-rollback \
    --resource-timeout AWS::FSx::FileSystem=2h
  check_state "$@"
}

rollback_and_check() {
  local out plain name
  local -a options=(--yes)
  if [ "$1" = interrupted ]; then options+=(--no-rollback); fi
  echo "==> ${STACK}: fail the dependent queue update ($1)"
  if out="$(CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}" \
    --state-bucket "${STATE_BUCKET}" "${options[@]}" 2>&1)"; then
    echo "FAIL: SQS accepted a one-second retention period: ${out}" >&2
    exit 1
  fi
  plain="$(sed $'s/\033\\[[0-9;]*m//g' <<<"${out}")"
  # CDK can also mention MessageRetentionPeriod in a synth warning.
  if ! grep -qE 'Failed to update SQS queue FailingQueue: .*(InvalidAttributeValue|MessageRetentionPeriod)' <<<"${plain}"; then
    echo "FAIL: expected the dependent queue retention refusal: ${out}" >&2
    exit 1
  fi
  for name in Ontap OpenZFS; do
    if ! grep -qF "${name} (AWS::FSx::FileSystem) updated" <<<"${plain}" ||
       { [ "$1" != interrupted ] && ! grep -qE "Rollback: ${name} restored successfully$" <<<"${plain}"; }; then
      echo "FAIL: missing update or successful rollback for ${name}: ${out}" >&2
      exit 1
    fi
  done
  if [ "$1" = interrupted ]; then
    aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
      jq -e '.resources as $r | all("Ontap", "OpenZFS"; . as $name |
        $r[$name] as $fs | $fs.observedCaptureMissed == true and
        $fs.observedProperties == null and ($fs.properties[$name + "Configuration"] | has("RouteTableIds") | not))' >/dev/null ||
      { echo "FAIL: expected two completed omissions without readback" >&2; exit 1; }
    return 0
  fi
  check_state "$@"
}

seed_route_retry() {
  local journal key="cdkd/${STACK}/${REGION}/rollback-journal.json"
  echo "==> ${STACK}: simulate an interrupted update from $1 to $2"
  assert_gone "a journal remains after rollback" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  journal="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
    jq -e --arg stack "${STACK}" --arg region "${REGION}" --arg before "$1" --arg after "$2" '
      .resources as $r |
      {journalVersion: 1, stackName: $stack, region: $region, segments: [{
        timestamp: (now * 1000 | floor), reason: "no-rollback-failure", initialDeploy: false,
        operations: [], failedOperations: [
          ("Ontap", "OpenZFS") as $name | ($name + "Configuration") as $key |
          $r[$name] as $prev |
          if ($prev.properties[$key] | has("RouteTableIds")) or
             $prev.observedProperties[$key].RouteTableIds != [$r[$before].physicalId]
          then error("unexpected route baseline") else
          {logicalId: $name, physicalId: $prev.physicalId, changeType: "UPDATE",
           resourceType: $prev.resourceType, provisionedBy: "sdk", previousState: $prev,
           acceptedWrite: true,
           attemptedProperties: ($prev.properties | .[$key].RouteTableIds = [$r[$after].physicalId])}
          end
        ]
      }]}')"
  printf '%s' "${journal}" | aws s3 cp - "s3://${STATE_BUCKET}/${key}" --region "${REGION}"
}

change_live_routes() {
  local fs input live deadline=$((SECONDS + 900)) add="${1:-}"
  echo "==> ${STACK}: move both associations to ${add:-no routes}"
  for fs in ${FS_IDS}; do
    input="$(aws fsx describe-file-systems --region "${REGION}" --file-system-ids "${fs}" --output json |
      jq -ce --arg scope "${SCOPE}" --arg add "${add}" '.FileSystems[0] | select(any(.Tags[]; .Key == "cdkd-integ" and .Value == $scope)) |
        (if .FileSystemType == "ONTAP" then "OntapConfiguration" else "OpenZFSConfiguration" end) as $k |
        (.[$k].RouteTableIds // []) as $old |
        select(($old | length) == 1 or ($old == [] and $add != "")) |
        {FileSystemId, ($k): ((if $old == [] then {} else {RemoveRouteTableIds: $old} end) +
          (if $add == "" then {} else {AddRouteTableIds: [$add]} end))}')" || return 1
    aws fsx update-file-system --region "${REGION}" --cli-input-json "${input}" >/dev/null
  done
  while [ "${SECONDS}" -lt "${deadline}" ]; do
    live="$(aws fsx describe-file-systems --region "${REGION}" --file-system-ids ${FS_IDS} --output json)" || return 1
    if jq -e --arg add "${add}" '(.FileSystems | length) == 2 and all(.FileSystems[];
      .Lifecycle == "AVAILABLE" and
      ((.OntapConfiguration // .OpenZFSConfiguration).RouteTableIds // []) == (if $add == "" then [] else [$add] end) and
      all(.AdministrativeActions[]?; .AdministrativeActionType != "FILE_SYSTEM_UPDATE" or
        (.Status != "PENDING" and .Status != "IN_PROGRESS")))' <<<"${live}" >/dev/null; then
      return 0
    fi
    sleep 10
  done
  echo "FAIL: both route changes did not settle" >&2
  exit 1
}

unset CDKD_TEST_UPDATE CDKD_TEST_REMOVAL CDKD_TEST_FAIL
deploy_and_check baseline RouteA 1:05:00
CDKD_TEST_REMOVAL=true rollback_and_check baseline RouteA 1:05:00
change_live_routes
CDKD_TEST_REMOVAL=true rollback_and_check baseline RouteA 1:05:00
CDKD_TEST_REMOVAL=true rollback_and_check interrupted
CDKD_TEST_UPDATE=true deploy_and_check redeclare RouteB 2:06:00
deploy_and_check baseline RouteA 1:05:00
CDKD_TEST_REMOVAL=true deploy_and_check omit RouteA 2:06:00
CDKD_TEST_UPDATE=true rollback_and_check omit RouteA 2:06:00
# A clean rollback can journal the failed queue. Settle it before seeding a new interruption.
CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=sibling deploy_and_check omit RouteA 3:07:00
CDKD_TEST_REMOVAL=true deploy_and_check omit RouteA 2:06:00
seed_route_retry RouteA RouteB
CDKD_TEST_UPDATE=true deploy_and_check redeclare RouteB 2:06:00
assert_gone "the retry left a journal" aws s3api head-object --bucket "${STATE_BUCKET}" \
  --key "cdkd/${STACK}/${REGION}/rollback-journal.json" --region "${REGION}"
CDKD_TEST_REMOVAL=true deploy_and_check omit RouteB 2:06:00
ROUTE_A="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -er '.resources.RouteA.physicalId | select(startswith("rtb-"))')"
change_live_routes "${ROUTE_A}"
seed_route_retry RouteB RouteA
CDKD_TEST_REMOVAL=true deploy_and_check omit RouteA 2:06:00
CDKD_TEST_UPDATE=clear deploy_and_check clear '' 2:06:00
CDKD_TEST_REMOVAL=true deploy_and_check omit '' 2:06:00
CDKD_TEST_UPDATE=true rollback_and_check omit '' 2:06:00

# A was cleared. An operator now associates it without changing the template.
change_live_routes "${ROUTE_A}"
CDKD_TEST_UPDATE=true rollback_and_check omit '' 2:06:00 "${ROUTE_A}"
CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=sibling deploy_and_check omit '' 3:07:00 "${ROUTE_A}"
CDKD_TEST_UPDATE=clear deploy_and_check clear '' 2:06:00 "${ROUTE_A}"
change_live_routes
check_state clear '' 2:06:00

node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  --resource-timeout AWS::FSx::FileSystem=2h
for fs in ${FS_IDS}; do
  assert_gone "file system ${fs} remains" aws fsx describe-file-systems --region "${REGION}" --file-system-ids "${fs}"
  sweep_backups "${fs}"
done
assert_gone "VPC ${VPC_ID} remains" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC_ID}"
assert_gone "queue ${QUEUE} remains" aws sqs get-queue-url --queue-name "${QUEUE}" --region "${REGION}"
assert_gone "state file remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
trap - EXIT INT TERM
echo "[verify] PASS — ONTAP and OpenZFS retain omitted routes, reconcile explicit lists, roll back both updates and clear [] in place"
