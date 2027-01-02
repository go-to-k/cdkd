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
. ../state-schema-version.sh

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
) }

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
cleanup

check_state() {
  local phase="$1" expected="$2" time="$3" state ids live version
  state="$(node "${LOCAL_DIST}" state show "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --json)"
  version="$(jq '.state' <<<"${state}" | expected_state_schema_version -)"
  jq -e --argjson version "${version}" '.state.version == $version' <<<"${state}" >/dev/null ||
    { echo "FAIL: ${phase} expected schema ${version}" >&2; exit 1; }
  ids="$(jq -er '.state.resources | [.Ontap.physicalId, .OpenZFS.physicalId] |
    select(all(.[]; startswith("fs-")) and .[0] != .[1]) | join(" ")' <<<"${state}")"
  if [ -n "${FS_IDS}" ] && [ "${FS_IDS}" != "${ids}" ]; then
    echo "FAIL: file systems replaced: ${FS_IDS} -> ${ids}" >&2
    exit 1
  fi
  FS_IDS="${ids}"
  VPC_ID="$(jq -er '.state.resources.Vpc.physicalId | select(startswith("vpc-"))' <<<"${state}")"
  live="$(aws fsx describe-file-systems --region "${REGION}" --file-system-ids ${FS_IDS} --output json)"
  jq -e --argjson live "${live}" --arg table "${expected}" --arg time "${time}" --arg phase "${phase}" --arg outside "${4:-}" --arg initial "${5:-}" '
    .state.resources as $r |
    (if $table == "" then [] else [$r[$table].physicalId] end) as $routes |
    (if $phase == "accepted-removal" then [] elif $phase == "accepted-write" then [$r.RouteB.physicalId] elif $initial == "" then $routes else $routes + [$initial] end) as $baseline |
    ($r.FailingQueue.properties.MessageRetentionPeriod | tostring) == "345600" and
    all($routes[]; startswith("rtb-")) and $r.RouteA.physicalId != $r.RouteB.physicalId and
    all("Ontap", "OpenZFS";
      . as $name | $r[$name] as $record | ($name + "Configuration") as $key |
      $record.properties[$key] as $declared | $record.observedProperties[$key] as $observed |
      [$live.FileSystems[] | select(.FileSystemId == $record.physicalId)] as $fs |
      $record.provisionedBy == "sdk" and ($fs | length) == 1 and $fs[0].Lifecycle == "AVAILABLE" and
      $declared.WeeklyMaintenanceStartTime == $time and
      (if $phase == "omit" or $phase == "accepted-write" then ($declared | has("RouteTableIds") | not) and
         $record.retainedFsxRouteTableIds == $routes
       elif $phase == "legacy" then ($declared | has("RouteTableIds") | not) and
         ($record | has("retainedFsxRouteTableIds") | not)
       else $declared.RouteTableIds == $routes and ($record | has("retainedFsxRouteTableIds") | not) end) and
      (if $phase == "restored-missed" then
         $record.observedCaptureMissed == true and $record.observedProperties == null and
         $record.unsettledProperties == null and $record.unsettledItems == null
       else $observed.WeeklyMaintenanceStartTime == $time and $observed.RouteTableIds == $baseline end) and
      (($initial == "" and $phase != "accepted-removal" and $phase != "accepted-write") or ($record.unsettledProperties == null and $record.unsettledItems == null)) and
      $fs[0][$key].WeeklyMaintenanceStartTime == $time and
      ($fs[0][$key].RouteTableIds // []) == ($baseline + (if $outside == "" then [] else [$outside] end))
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
  if [ "${rc}" -gt 1 ] || ! jq -e --arg stack "${STACK}" --arg phase "${phase}" '
    length == 1 and (.[0] |
      .stack == $stack and
      ((.deleted + .notSupported + .skipped) | length == 0) and
      (if $phase == "restored-missed" then
         all(.clean[]; .type != "AWS::FSx::FileSystem") and
         (.notCompared | (map(.logicalId) | sort) == ["Ontap", "OpenZFS"] and
           all(.[]; .type == "AWS::FSx::FileSystem" and .referencesUnresolved == true and .cause == "captureMissed"))
       else
         (.notCompared | length == 0) and
         ([.clean[] | select(.type == "AWS::FSx::FileSystem" and .referencesUnresolved == false) | .logicalId] |
           sort == ["Ontap", "OpenZFS"])
       end) and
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
  if [ "$1" = interrupted ] || [[ "$1" = accepted* ]] || [ -n "${4:-}" ]; then options+=(--no-rollback); fi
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
       { [ "$1" != interrupted ] && [[ "$1" != accepted* ]] && [ -z "${4:-}" ] && ! grep -qE "Rollback: ${name} restored successfully$" <<<"${plain}"; }; then
      echo "FAIL: missing update or successful rollback for ${name}: ${out}" >&2
      exit 1
    fi
  done
  if [[ "$1" = accepted* ]]; then
    # A failed --no-rollback deploy can leave a missed observation. Recover it before making drift.
    node "${LOCAL_DIST}" state refresh-observed "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes
    if [ "$1" = accepted-removal ]; then
      check_state baseline RouteA 2:06:00
      change_live_routes
    else
      check_state clear '' 3:07:00
      change_live_routes "$5"
    fi
    node "${LOCAL_DIST}" drift "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --accept --yes
    if [ "$1" = accepted-removal ]; then
      check_state accepted-removal RouteA 2:06:00
      # Replay after the maintenance revert saved its marks and was interrupted.
      local pending
      pending="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
        jq -ce '.resources.RouteA.physicalId as $a | .version = 20 |
          reduce ("Ontap", "OpenZFS") as $name (.;
            ($name + "Configuration") as $key |
            .resources[$name].unsettledProperties = [$key] |
            .resources[$name].unsettledItems = {($key + ".RouteTableIds"): [$a]})')"
      printf '%s' "${pending}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}"
    else
      check_state clear '' 3:07:00 '' "$5"
    fi
    node "${LOCAL_DIST}" rollback "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes --revert-failed
    assert_gone "unfinished rollback" aws s3api head-object --bucket "${STATE_BUCKET}" \
      --key "cdkd/${STACK}/${REGION}/rollback-journal.json" --region "${REGION}"
  fi
  if [ "$1" = stacked ]; then return 0; fi
  if [ "$1" = retry-revert ]; then
    if [ -f "${RELEASED}" ]; then
      local journal_key="cdkd/${STACK}/${REGION}/rollback-journal.json" journal_before state_before old
      journal_before="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${journal_key}" --region "${REGION}" --query VersionId --output text)" || return 1
      state_before="$(state_version_id)"
      aws s3 cp "s3://${STATE_BUCKET}/${journal_key}" - --region "${REGION}" | jq -e '.journalVersion == 3' >/dev/null
      node "${RELEASED}" state show "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --json |
        jq -e '.state.version == 16' >/dev/null
      if old="$(node "${RELEASED}" rollback "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes 2>&1)" ||
         ! grep -Fq 'has journalVersion 3' <<<"${old}" || [ "${state_before}" != "$(state_version_id)" ] ||
         [ "${journal_before}" != "$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${journal_key}" --region "${REGION}" --query VersionId --output text)" ]; then
        echo "FAIL: an older rollback must refuse journal version 3 without changing either record" >&2
        exit 1
      fi
    fi
    # A second failed deploy rolls back the clear and pops its own operations.
    CDKD_TEST_UPDATE=clear rollback_and_check stacked
  fi
  if [ "$1" = interrupted ]; then
    aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
      jq -e '.resources as $r | all("Ontap", "OpenZFS"; . as $name |
        $r[$name] as $fs | $fs.observedCaptureMissed == true and
        $fs.retainedFsxRouteTableIds == [$r.RouteA.physicalId] and
        $fs.observedProperties == null and ($fs.properties[$name + "Configuration"] | has("RouteTableIds") | not))' >/dev/null ||
      { echo "FAIL: expected two completed omissions without readback" >&2; exit 1; }
    return 0
  fi
  if [ -n "${4:-}" ]; then
    # The rollback may have stopped before or after FSx applied it.
    local marked
    marked="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
      jq -ce '.resources as $r |
        if all("Ontap", "OpenZFS"; . as $n |
          $r[$n].properties[$n + "Configuration"].RouteTableIds == [$r.RouteB.physicalId])
        then .resources.Ontap.unsettledProperties = ["OntapConfiguration"] |
          .resources.OpenZFS.unsettledProperties = ["OpenZFSConfiguration"]
        else error("missing forward route declaration") end')"
    if [ "$1" = retry-revert ]; then
      jq -e 'all((.resources.Ontap, .resources.OpenZFS); .observedCaptureMissed == true and .observedProperties == null)' <<<"${marked}" >/dev/null ||
        { echo "FAIL: expected the original missing baselines before retry" >&2; exit 1; }
      aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" - --region "${REGION}" |
        jq -e --arg a "$4" '
          [.segments[] | select(any(.operations[]; .resourceType == "AWS::FSx::FileSystem"))] as $segments |
          $segments[0] as $prior |
          [$prior.operations[] | select(.resourceType == "AWS::FSx::FileSystem")] as $ops |
          .journalVersion == 3 and ($segments | length) == 1 and ($ops | length) == 2 and all($ops[]; .logicalId as $id |
            ($prior.supersededLogicalIds | index($id) != null) and
            ($prior.restoredRecords[$id] | type == "string") and .changeType == "UPDATE" and
            .previousState.retainedFsxRouteTableIds == [$a] and .physicalId == .previousState.physicalId)' >/dev/null ||
        { echo "FAIL: missing rollback proof or completed operations with the omitted A route" >&2; exit 1; }
      marked="$(jq -ce --argjson targets "${REVERT_TARGETS}" '
        .version = 20 |
        .resources.Ontap.unsettledItems = $targets.Ontap |
        .resources.OpenZFS.unsettledItems = $targets.OpenZFS' <<<"${marked}")"
      change_live_routes "$4"
      printf '%s' "${marked}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}"
      return 0
    fi
    aws fsx describe-file-systems --file-system-ids ${FS_IDS} --region "${REGION}" --output json |
      jq -e --arg a "$4" --arg b "$(jq -er '.resources.RouteB.physicalId' <<<"${marked}")" '
        (.FileSystems | length) == 2 and all(.FileSystems[];
          ((.OntapConfiguration // .OpenZFSConfiguration).RouteTableIds | sort) == ([$a,$b] | sort))' >/dev/null ||
      { echo "FAIL: expected the outside A and the stack's B before rollback" >&2; exit 1; }
    printf '%s' "${marked}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}"
    node "${LOCAL_DIST}" rollback "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes --revert-failed
    assert_gone "unfinished rollback" aws s3api head-object --bucket "${STATE_BUCKET}" \
      --key "cdkd/${STACK}/${REGION}/rollback-journal.json" --region "${REGION}"
  fi
  check_state "$@"
}

# Replay the actual pre-send marks saved by a prior automatic rollback of B to A.
revert_targets() {
  local version versions body found='{}'
  versions="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --region "${REGION}" \
    --prefix "${STATE_KEY}" --output json |
    jq -er --arg key "${STATE_KEY}" --arg stop "$1" '
      [.Versions[] | select(.Key == $key) | .VersionId] |
      index($stop) as $n | if $n == null then error("missing starting version") else .[:$n][] end')" || return 1
  for version in ${versions}; do
    aws s3api get-object --bucket "${STATE_BUCKET}" --region "${REGION}" --key "${STATE_KEY}" \
      --version-id "${version}" "${RELEASED_DIR}/prior.json" >/dev/null || return 1
    body="$(jq -ce '.resources as $r | .version as $version |
      [("Ontap","OpenZFS") as $n | ($n + "Configuration") as $k | ($k + ".RouteTableIds") as $p |
        $r[$n] as $fs | select($version == 20 and $fs.properties[$k].RouteTableIds == [$r.RouteB.physicalId] and
          (($fs.unsettledProperties // []) | index($k) != null) and
          $fs.unsettledItems[$p] == [$r.RouteA.physicalId]) |
        {key: $n, value: {($p): $fs.unsettledItems[$p]}}] | from_entries' "${RELEASED_DIR}/prior.json")" || return 1
    found="$(jq -ce --argjson more "${body}" '. + $more' <<<"${found}")" || return 1
    if jq -e 'length == 2' <<<"${found}" >/dev/null; then printf '%s' "${found}"; return 0; fi
  done
  echo "FAIL: missing saved pre-send route targets for ONTAP or OpenZFS" >&2
  return 1
}

seed_route_retry() {
  local journal key="cdkd/${STACK}/${REGION}/rollback-journal.json"
  echo "==> ${STACK}: simulate an interrupted update from $1 to $2"
  assert_gone "a journal remains after rollback" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  journal="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
    jq -e --arg stack "${STACK}" --arg region "${REGION}" --arg before "$1" --arg after "$2" '
      .resources as $r |
      {journalVersion: 3, stackName: $stack, region: $region, segments: [{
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
  local fs input live deadline=$((SECONDS + 900)) add="${1:-}" maintenance="${2:-}"
  echo "==> ${STACK}: move both associations to ${add:-no routes}"
  for fs in ${FS_IDS}; do
    input="$(aws fsx describe-file-systems --region "${REGION}" --file-system-ids "${fs}" --output json |
      jq -ce --arg scope "${SCOPE}" --arg add "${add}" --arg time "${maintenance}" '.FileSystems[0] | select(any(.Tags[]; .Key == "cdkd-integ" and .Value == $scope)) |
        (if .FileSystemType == "ONTAP" then "OntapConfiguration" else "OpenZFSConfiguration" end) as $k |
        (.[$k].RouteTableIds // []) as $old |
        if $time != "" then
          select($old == [$add]) | {FileSystemId, ($k): {WeeklyMaintenanceStartTime: $time}}
        else
          select(($old | length) == 1 or ($old == [] and $add != "")) |
          {FileSystemId, ($k): ((if $old == [] then {} else {RemoveRouteTableIds: $old} end) +
            (if $add == "" then {} else {AddRouteTableIds: [$add]} end))}
        end')" || return 1
    aws fsx update-file-system --region "${REGION}" --cli-input-json "${input}" >/dev/null
  done
  while [ "${SECONDS}" -lt "${deadline}" ]; do
    live="$(aws fsx describe-file-systems --region "${REGION}" --file-system-ids ${FS_IDS} --output json)" || return 1
    if jq -e --arg add "${add}" --arg time "${maintenance}" '(.FileSystems | length) == 2 and all(.FileSystems[];
      .Lifecycle == "AVAILABLE" and
      ($time == "" or (.OntapConfiguration // .OpenZFSConfiguration).WeeklyMaintenanceStartTime == $time) and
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
echo "==> Create with a release that reads through schema v19"
RELEASED_DIR="$(mktemp -d)"
release_cleanup() {
  (cd "$(dirname "${RELEASED_DIR}")" && rm -rf "./$(basename "${RELEASED_DIR}")")
}
trap 'release_cleanup; cleanup' EXIT
npm install --ignore-scripts --no-audit --no-fund --prefix "${RELEASED_DIR}" @cdkd/cli@0.389.1
RELEASED="${RELEASED_DIR}/node_modules/@cdkd/cli/dist/cli.js"
node "${RELEASED}" deploy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes --no-rollback \
  --resource-timeout AWS::FSx::FileSystem=2h
state_version_id() {
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}" --output json |
    jq -er '.VersionId | select(type == "string" and length > 0 and . != "null")'
}
before="$(state_version_id)"
check_state baseline RouteA 1:05:00
[ "${before}" = "$(state_version_id)" ] || { echo "FAIL: read changed the old state" >&2; exit 1; }
CDKD_TEST_REMOVAL=true deploy_and_check omit RouteA 2:06:00
before="$(state_version_id)"
if old="$(node "${RELEASED}" state show "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --json 2>&1)" ||
   ! grep -Fq 'Unsupported state schema version 20' <<<"${old}" || [ "${before}" != "$(state_version_id)" ]; then
  echo "FAIL: the old reader must refuse the new record without a write" >&2
  exit 1
fi
deploy_and_check baseline RouteA 1:05:00
node "${RELEASED}" state show "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --json |
  jq -e '.state.version == 16' >/dev/null

echo "==> An older completed omission lacks ownership even if a snapshot lists A"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e 'if .version != 16 then error("unexpected starting version") else
    del(.resources.Ontap.properties.OntapConfiguration.RouteTableIds,
        .resources.OpenZFS.properties.OpenZFSConfiguration.RouteTableIds) end' |
  aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}"
if refusal="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}" \
  --state-bucket "${STATE_BUCKET}" --yes --no-rollback 2>&1)" ||
   ! grep -qF 'Cannot determine which' <<<"${refusal}"; then
  echo "FAIL: expected a refusal before an ambiguous update: ${refusal}" >&2
  exit 1
fi
aws fsx describe-file-systems --file-system-ids ${FS_IDS} --region "${REGION}" --output json |
  jq -e --arg a "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -er '.resources.RouteA.physicalId')" '
    (.FileSystems | length) == 2 and all(.FileSystems[];
      (.OntapConfiguration // .OpenZFSConfiguration) |
        .RouteTableIds == [$a] and .WeeklyMaintenanceStartTime == "1:05:00")' >/dev/null
# Declare exactly A and change the maintenance window. Undo only the window.
CDKD_TEST_UPDATE=adopt rollback_and_check legacy RouteA 1:05:00
deploy_and_check baseline RouteA 1:05:00
CDKD_TEST_REMOVAL=true rollback_and_check baseline RouteA 1:05:00
change_live_routes
CDKD_TEST_REMOVAL=true rollback_and_check baseline RouteA 1:05:00
CDKD_TEST_REMOVAL=true rollback_and_check interrupted
CDKD_TEST_UPDATE=true deploy_and_check redeclare RouteB 2:06:00
deploy_and_check baseline RouteA 1:05:00
CDKD_TEST_REMOVAL=true deploy_and_check omit RouteA 2:06:00
before="$(state_version_id)"
CDKD_TEST_UPDATE=true rollback_and_check omit RouteA 2:06:00
REVERT_TARGETS="$(revert_targets "${before}")"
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
# Interrupt a revert from B after AWS restores A. The same B template must reapply it.
CDKD_TEST_UPDATE=true rollback_and_check retry-revert RouteB 2:06:00 "${ROUTE_A}"
release_cleanup
trap cleanup EXIT
node "${LOCAL_DIST}" state refresh-observed "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e '.resources as $r | all("Ontap", "OpenZFS"; . as $n | ($n + "Configuration") as $k |
    $r[$n] as $fs | $fs.properties[$k].RouteTableIds == [$r.RouteB.physicalId] and
    $fs.observedProperties[$k].RouteTableIds == [$r.RouteA.physicalId] and
    ($fs.unsettledProperties | index($k) != null) and
    $fs.unsettledItems[$k + ".RouteTableIds"] == [$r.RouteA.physicalId])' >/dev/null ||
  { echo "FAIL: expected a refreshed observation of the interrupted revert" >&2; exit 1; }
CDKD_TEST_UPDATE=true deploy_and_check redeclare RouteB 2:06:00
# Repeat the interrupt. This time the omission succeeds but the queue forces a return to B.
deploy_and_check baseline RouteA 1:05:00
CDKD_TEST_REMOVAL=true deploy_and_check omit RouteA 2:06:00
CDKD_TEST_UPDATE=true rollback_and_check retry-revert RouteB 2:06:00 "${ROUTE_A}"
CDKD_TEST_REMOVAL=true rollback_and_check restored-missed RouteB 2:06:00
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

# A declared empty list did not let AWS choose a default. Do not accept an outside addition.
CDKD_TEST_UPDATE=clear-sibling node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}" \
  --state-bucket "${STATE_BUCKET}" --yes --no-rollback --no-capture-observed-state
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e 'all((.resources.Ontap, .resources.OpenZFS); .observedProperties == null and
    (.properties.OntapConfiguration // .properties.OpenZFSConfiguration).RouteTableIds == [])' >/dev/null ||
  { echo "FAIL: expected an explicit clear without an observation" >&2; exit 1; }
change_live_routes "${ROUTE_A}"
CDKD_TEST_UPDATE=clear deploy_and_check clear '' 2:06:00 "${ROUTE_A}"
change_live_routes
check_state clear '' 2:06:00

# Accept only after the maintenance update succeeded and its dependent queue failed.
CDKD_TEST_UPDATE=clear-sibling rollback_and_check accepted '' 2:06:00 '' "${ROUTE_A}"
change_live_routes
node "${LOCAL_DIST}" drift "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --accept --yes
check_state clear '' 2:06:00

# Accept a managed route's removal between the failed maintenance edit and its rollback.
deploy_and_check baseline RouteA 1:05:00
CDKD_TEST_UPDATE=adopt rollback_and_check accepted-removal RouteA 1:05:00
change_live_routes "${ROUTE_A}"
node "${LOCAL_DIST}" drift "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --accept --yes
check_state baseline RouteA 1:05:00
CDKD_TEST_UPDATE=clear deploy_and_check clear '' 2:06:00

# Accept the read after a failed route write. The retry still has to undo the write.
ROUTE_B="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -er '.resources.RouteB.physicalId | select(startswith("rtb-"))')"
for retry in rollback deploy; do
  deploy_and_check baseline RouteA 1:05:00
  CDKD_TEST_REMOVAL=true deploy_and_check omit RouteA 2:06:00
  seed_route_retry RouteA RouteB
  change_live_routes "${ROUTE_B}"
  node "${LOCAL_DIST}" drift "${STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --accept --yes
  check_state accepted-write RouteA 2:06:00
  if [ "${retry}" = rollback ]; then
    # Only the association was attempted. A separate maintenance edit must survive the revert.
    change_live_routes "${ROUTE_B}" 3:07:00
    node "${LOCAL_DIST}" rollback "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET}" --yes --revert-failed
    aws fsx describe-file-systems --region "${REGION}" --file-system-ids ${FS_IDS} --output json |
      jq -e --arg table "${ROUTE_A}" '(.FileSystems | length) == 2 and all(.FileSystems[];
        (.OntapConfiguration // .OpenZFSConfiguration) |
        .WeeklyMaintenanceStartTime == "3:07:00" and .RouteTableIds == [$table])' >/dev/null ||
      { echo "FAIL: a route-only rollback must preserve outside maintenance changes" >&2; exit 1; }
    change_live_routes "${ROUTE_A}" 2:06:00
    check_state omit RouteA 2:06:00
  else
    CDKD_TEST_UPDATE=adopt deploy_and_check redeclare RouteA 2:06:00
  fi
  assert_gone "unfinished ${retry}" aws s3api head-object --bucket "${STATE_BUCKET}" \
    --key "cdkd/${STACK}/${REGION}/rollback-journal.json" --region "${REGION}"
done
CDKD_TEST_UPDATE=clear deploy_and_check clear '' 2:06:00

# Reproduce the first observation after AWS selected a route at creation.
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" --region "${REGION}" \
  --state-bucket "${STATE_BUCKET}" --yes --no-rollback --no-capture-observed-state
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e 'all((.resources.Ontap, .resources.OpenZFS);
    .retainedFsxRouteTableIds == [] and .observedProperties == null)' >/dev/null ||
  { echo "FAIL: expected an omission without a first observation" >&2; exit 1; }
change_live_routes "${ROUTE_A}"
CDKD_TEST_REMOVAL=true CDKD_TEST_UPDATE=sibling deploy_and_check omit '' 3:07:00 '' "${ROUTE_A}"
CDKD_TEST_REMOVAL=true deploy_and_check omit '' 2:06:00 '' "${ROUTE_A}"
CDKD_TEST_UPDATE=clear deploy_and_check clear '' 2:06:00 '' "${ROUTE_A}"
CDKD_TEST_UPDATE=true rollback_and_check clear '' 2:06:00 '' "${ROUTE_A}"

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
