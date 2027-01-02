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

STACK="Route53Stack"
REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
EXPECTED_GEO_REGION="us-east-1"
SET_IDENTIFIER="geo-use1"
CIDR_SET_IDENTIFIER="cidr-office"
EXPECTED_CIDR_LOCATION="office"
DS_CALLER_PREFIX="cdkd-integ-route53-${ACCOUNT_ID}-"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Through the SDK because the aws CLI (2.38.4) lacks the record set protection verbs.
record_protection() {
  node --input-type=module -e '
    import { createRequire } from "node:module";
    const r53 = createRequire(process.argv[1])("@aws-sdk/client-route-53");
    const [region, op, HostedZoneId, RecordName, RecordType] = process.argv.slice(2);
    const client = new r53.Route53Client({ region });
    const Protections = [{ RecordName, RecordType }];
    const Command = op === "create"
      ? r53.CreateResourceRecordSetProtectionsCommand
      : r53.DeleteResourceRecordSetProtectionsCommand;
    await client.send(new Command({ HostedZoneId, Protections }));
  ' "${PWD}/../../../package.json" "${REGION}" "$@"
}

KEPT_RECORD_NAME="kept.cdkd-test-${ACCOUNT_ID}.internal."
# Set from this run's state only: cleanup deletes the kept record in this zone.
ZONE_ID=""
# The Retain survivor of RetainRenameRecord's rename (#9407): no record tracks it, and the zone's
# delete refuses while it is there.
delete_kept_record() { # usage: delete_kept_record <hosted zone id> [record name]
  aws route53 change-resource-record-sets --hosted-zone-id "$1" --region "${REGION}" \
    --change-batch "{\"Changes\":[{\"Action\":\"DELETE\",\"ResourceRecordSet\":{\"Name\":\"${2:-${KEPT_RECORD_NAME}}\",\"Type\":\"A\",\"TTL\":60,\"ResourceRecords\":[{\"Value\":\"192.0.2.10\"}]}}]}" \
    --output json
}

NO_SNAPSHOT_DIR=""
cleanup() {
  [ -z "${NO_SNAPSHOT_DIR}" ] || rm -rf "${NO_SNAPSHOT_DIR}"
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  rm -f "${LIVE_NS_STDERR:-}" 2>/dev/null || true
  rm -f "${IMPORT_MAP:-}" "${IMPORT_STDERR:-}" "${IMPORT_STDOUT:-}" 2>/dev/null || true
  rm -f "${PIPE_DRIFT_JSON:-}" 2>/dev/null || true
  rm -f "${DESTROY_LOG:-}" "${RENAME_LOG:-}" 2>/dev/null || true
  case "${INSYNC_DIR:-}" in
    */cdkd-route53-7132.?*) rm -rf "${INSYNC_DIR}" 2>/dev/null || true ;;
  esac
  set +eu
  local destroy_rc=0
  if [ -n "${PROTECTED_RECORD_NAME:-}" ]; then
    record_protection delete "${ZONE_ID}" "${PROTECTED_RECORD_NAME}" A >/dev/null 2>&1 || true
  fi
  # The pre-run sweep has no zone yet: take a previous run's from its state.
  local kept_zone="${ZONE_ID:-}"
  if [ -z "${kept_zone}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    kept_zone=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
      | jq -r '.outputs.HostedZoneId // empty' 2>/dev/null)
    kept_zone="${kept_zone##*/}"
  fi
  if [ -n "${kept_zone}" ]; then
    delete_kept_record "${kept_zone}" >/dev/null 2>&1 || true
    # A failed run can leave the renamed record untracked too; state destroy reads a gone one as deleted.
    delete_kept_record "${kept_zone}" "kept-renamed.cdkd-test-${ACCOUNT_ID}.internal." >/dev/null 2>&1 || true
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # `state destroy` rejects `--force`. A failed destroy must keep state, or AWS resources are
    # orphaned.
    node "${LOCAL_DIST}" state destroy "${STACK}" --yes \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  if [ "${destroy_rc}" -eq 0 ]; then
    # Sweep other delegation sets only after an hour: a younger one may belong to a parallel run.
    local ds
    for ds in $(aws route53 list-reusable-delegation-sets --output json 2>/dev/null \
      | jq -r --arg p "${DS_CALLER_PREFIX}" --arg mine "${CDKD_TEST_DELEGATION_SET_ID:-}" \
        --argjson cutoff "$(( $(date +%s) - 3600 ))" \
        '.DelegationSets[]? | select(.CallerReference | startswith($p))
          | select((.Id | sub("^/delegationset/"; "")) == $mine
            or ((.CallerReference | ltrimstr($p) | tonumber? // 0) < $cutoff)) | .Id'); do
      aws route53 delete-reusable-delegation-set --id "${ds##*/}" >/dev/null 2>&1 \
        || echo "WARN: could not delete reusable delegation set ${ds}" >&2
    done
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

DS_ID_RAW=$(aws route53 create-reusable-delegation-set \
  --caller-reference "${DS_CALLER_PREFIX}$(date +%s)" \
  --query 'DelegationSet.Id' --output text)
CDKD_TEST_DELEGATION_SET_ID="${DS_ID_RAW##*/}"
if [ -z "${CDKD_TEST_DELEGATION_SET_ID}" ] || [ "${CDKD_TEST_DELEGATION_SET_ID}" = "None" ]; then
  echo "FAIL: create-reusable-delegation-set returned no id ('${DS_ID_RAW}')" >&2
  exit 1
fi
export CDKD_TEST_DELEGATION_SET_ID
echo "    Reusable delegation set: ${CDKD_TEST_DELEGATION_SET_ID}"

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

ZONE_ID_RAW=$(echo "${STATE}" | jq -r '.outputs.HostedZoneId // empty')
if [ -z "${ZONE_ID_RAW}" ]; then
  echo "FAIL: no HostedZoneId output in state" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
ZONE_ID="${ZONE_ID_RAW##*/}"
echo "    Resolved hosted zone id: ${ZONE_ID}"

JOINED_NAME_SERVERS=$(echo "${STATE}" | jq -r '.outputs.HostedZoneNameServers // empty')
if [ -z "${JOINED_NAME_SERVERS}" ]; then
  echo "FAIL: no HostedZoneNameServers output in state (Fn::Join over NameServers did not resolve)" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi

JOINED_NAME_SERVERS_SORTED=$(printf '%s' "${JOINED_NAME_SERVERS}" \
  | jq -Rr 'split(",") | sort | join(",")')

# Keep stderr out of the captured JSON (no `2>&1`): the AWS CLI writes warnings there on success
# too.
LIVE_NS_STDERR=$(mktemp)
if ! LIVE_NAME_SERVERS=$(aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" \
  --query 'DelegationSet.NameServers' --output json 2>"${LIVE_NS_STDERR}"); then
  LIVE_NS_ERR=$(cat "${LIVE_NS_STDERR}")
  rm -f "${LIVE_NS_STDERR}"
  # Keep narrower than gone_probe's regex: SSO-token and missing-binary errors must not read as
  # "zone gone".
  ROUTE53_ZONE_NOT_FOUND_RE='NoSuchHostedZone|no hosted zone found'
  if grep -qiE "${ROUTE53_ZONE_NOT_FOUND_RE}" <<<"${LIVE_NS_ERR}"; then
    echo "FAIL: hosted zone ${ZONE_ID} does not exist while asserting its NameServers" >&2
  else
    echo "FAIL: get-hosted-zone probe undetermined for ${ZONE_ID}" >&2
  fi
  echo "  aws said: ${LIVE_NS_ERR}" >&2
  exit 1
fi
rm -f "${LIVE_NS_STDERR}"

if ! printf '%s' "${LIVE_NAME_SERVERS}" | jq -e 'type == "array" and length > 0' >/dev/null 2>&1; then
  echo "FAIL: get-hosted-zone did not return a NameServers array for ${ZONE_ID}" >&2
  echo "  aws said: ${LIVE_NAME_SERVERS}" >&2
  exit 1
fi
LIVE_NAME_SERVERS_SORTED=$(printf '%s' "${LIVE_NAME_SERVERS}" \
  | jq -r 'sort | join(",")')

# Sorted: Route 53 does not guarantee the delegation set's order across calls.
if [ "${JOINED_NAME_SERVERS_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: HostedZoneNameServers output does not match Route 53" >&2
  echo "  got:      ${JOINED_NAME_SERVERS_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  echo "  (raw output value: ${JOINED_NAME_SERVERS})" >&2
  exit 1
fi
echo "    OK: Fn::Join resolved the HostedZone NameServers list (${JOINED_NAME_SERVERS})"

NS_LIST_TYPE=$(echo "${STATE}" | jq -r '.outputs.HostedZoneNameServersList | type')
if [ "${NS_LIST_TYPE}" != "array" ]; then
  echo "FAIL: HostedZoneNameServersList is '${NS_LIST_TYPE}', expected 'array'" >&2
  echo "  a bare Fn::GetAtt over a list-valued attribute must persist a JSON array" >&2
  echo "${STATE}" | jq '.outputs.HostedZoneNameServersList'
  exit 1
fi

NS_LIST_COUNT=$(echo "${STATE}" | jq -r '.outputs.HostedZoneNameServersList | length')
LIVE_NAME_SERVERS_COUNT=$(printf '%s' "${LIVE_NAME_SERVERS}" | jq -r 'length')
if [ "${NS_LIST_COUNT}" != "${LIVE_NAME_SERVERS_COUNT}" ]; then
  echo "FAIL: HostedZoneNameServersList has ${NS_LIST_COUNT} element(s), Route 53 reports ${LIVE_NAME_SERVERS_COUNT}" >&2
  echo "  (1 element vs several is the pre-#1868 comma-string collapse)" >&2
  echo "${STATE}" | jq '.outputs.HostedZoneNameServersList'
  exit 1
fi

NS_LIST_SORTED=$(echo "${STATE}" | jq -r '.outputs.HostedZoneNameServersList | sort | join(",")')
if [ "${NS_LIST_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: HostedZoneNameServersList members do not match Route 53" >&2
  echo "  got:      ${NS_LIST_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi
echo "    OK: bare Fn::GetAtt persisted a ${NS_LIST_COUNT}-element LIST matching the live delegation set (#1873)"

CIDR_REF=$(echo "${STATE}" | jq -r '.outputs.CidrRecordRef // empty')
EXPECTED_CIDR_NAME="cidr.cdkd-test-${ACCOUNT_ID}.internal"
if [ -z "${CIDR_REF}" ]; then
  echo "FAIL: no CidrRecordRef output in state" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
case "${CIDR_REF}" in
  *'|'*)
    echo "FAIL: issue #1681 NOT closed — Ref to the RecordSet resolved to the composite" >&2
    echo "  got:      ${CIDR_REF}" >&2
    echo "  expected: ${EXPECTED_CIDR_NAME} (the MIDDLE segment)" >&2
    exit 1
    ;;
esac
if [ "${CIDR_REF}" != "${EXPECTED_CIDR_NAME}" ]; then
  echo "FAIL: Ref to the RecordSet is not the record name" >&2
  echo "  got:      ${CIDR_REF}" >&2
  echo "  expected: ${EXPECTED_CIDR_NAME}" >&2
  exit 1
fi
echo "    OK: Ref to the RecordSet resolved to the record name (${CIDR_REF})"

REF_CASE_NAME="ref-case.cdkd-test-${ACCOUNT_ID}.internal"
assert_ref_case() { # usage: assert_ref_case "<what>" "<got>" "<expected>"
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 is '$2', expected '$3' (#10021)" >&2
    exit 1
  fi
}
REF_CASE_FN=$(echo "${STATE}" | jq -r '.outputs.RefCaseFnName // empty')
REF_CASE_API=$(aws lambda get-function-configuration --function-name "${REF_CASE_FN}" --region "${REGION}" \
  --query 'Environment.Variables.API' --output text)
REF_CASE_ORIGIN=$(aws lambda get-function-url-config --function-name "${REF_CASE_FN}" --region "${REGION}" \
  --query 'Cors.AllowOrigins[0]' --output text)
REF_CASE_ALIAS=$(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" --output json \
  | jq -r --arg n "ref-alias.cdkd-test-${ACCOUNT_ID}.internal." \
    '.ResourceRecordSets[] | select(.Name == $n) | .AliasTarget.DNSName')
assert_ref_case "Ref of the record" "$(echo "${STATE}" | jq -r '.outputs.RefCaseRecordRef // empty')" "${REF_CASE_NAME}"
assert_ref_case "the function's API variable" "${REF_CASE_API}" "https://${REF_CASE_NAME}/v1"
assert_ref_case "the function URL's CORS origin" "${REF_CASE_ORIGIN}" "https://${REF_CASE_NAME}"
assert_ref_case "the alias target" "${REF_CASE_ALIAS}" "${REF_CASE_NAME}."
echo "    OK: Ref of a mixed-case record is the name CloudFormation gives (${REF_CASE_NAME})"

GROUP_REF=$(echo "${STATE}" | jq -r '.outputs.RecordGroupRef // empty')
if ! [[ "${GROUP_REF}" =~ ^${STACK}-RecordGroup-[0-9a-f]{12}$ ]]; then
  echo "FAIL: Ref to the RecordSetGroup is not '${STACK}-RecordGroup-<12 hex>' (got '${GROUP_REF}') (#6540)" >&2
  exit 1
fi
GROUP_PHYSICAL_ID=$(echo "${STATE}" | jq -r '.resources.RecordGroup.physicalId // empty')
if [ "${GROUP_PHYSICAL_ID}" != "${GROUP_PHYSICAL_ID%%|*}|${GROUP_REF}" ] || [ "${GROUP_PHYSICAL_ID}" = "${GROUP_REF}" ]; then
  echo "FAIL: RecordSetGroup physical id is not '<zoneId>|${GROUP_REF}' (got '${GROUP_PHYSICAL_ID}')" >&2
  exit 1
fi
GROUP_ZONE_ID="${GROUP_PHYSICAL_ID%%|*}"
if [ "${GROUP_ZONE_ID}" != "${ZONE_ID}" ]; then
  echo "FAIL: RecordSetGroup resolved HostedZoneName to zone '${GROUP_ZONE_ID}', not the stack's zone '${ZONE_ID}' (#6530)" >&2
  exit 1
fi
GROUP_RECORDS=$(aws route53 list-resource-record-sets --hosted-zone-id "${GROUP_ZONE_ID}" \
  --region "${REGION}" --output json)
for grp_check in "grp-a A 1" "grp-b TXT 1" "grp-c A 1" "grp-d A 0"; do
  read -r grp_name grp_type grp_want <<<"${grp_check}"
  grp_got=$(printf '%s' "${GROUP_RECORDS}" | jq --arg n "${grp_name}.cdkd-test-${ACCOUNT_ID}.internal." --arg t "${grp_type}" \
    '[.ResourceRecordSets[] | select(.Name == $n and .Type == $t)] | length')
  if [ "${grp_got}" != "${grp_want}" ]; then
    echo "FAIL: RecordSetGroup record ${grp_name} ${grp_type}: found ${grp_got}, expected ${grp_want} (#6530)" >&2
    printf '%s' "${GROUP_RECORDS}" | jq -c '.ResourceRecordSets[] | {Name, Type}' >&2
    exit 1
  fi
done
GRP_B_VALUE=$(printf '%s' "${GROUP_RECORDS}" | jq -r --arg n "grp-b.cdkd-test-${ACCOUNT_ID}.internal." \
  '[.ResourceRecordSets[] | select(.Name == $n and .Type == "TXT") | .ResourceRecords[].Value] | join(",")')
if [ "${GRP_B_VALUE}" != '"v1"' ]; then
  echo "FAIL: RecordSetGroup record grp-b is '${GRP_B_VALUE}', expected '\"v1\"' (#6530)" >&2
  exit 1
fi
echo "    OK: RecordSetGroup created its three records in zone ${GROUP_ZONE_ID}; Ref is '${GROUP_REF}'"
ZONE_KEY_ID_BEFORE=$(echo "${STATE}" | jq -r '.resources.ZoneKeyRecord.physicalId // empty')
if [ -z "${ZONE_KEY_ID_BEFORE}" ]; then
  echo "FAIL: ZoneKeyRecord is missing from state after Phase 1 (#6537)" >&2
  exit 1
fi

PIPE_NAME="sep|pipe.cdkd-test-${ACCOUNT_ID}.internal"
PIPE_AWS_NAME='sep\174pipe.cdkd-test-'"${ACCOUNT_ID}"'.internal.'
PIPE_ID_RE='^[^|]+\|sep\|pipe\.cdkd-test-'"${ACCOUNT_ID}"'\.internal\|A$'
assert_pipe_record() { # usage: assert_pipe_record <state json> <expected TTL> <phase label>
  local pipe_id pipe_ref pipe_records pipe_count pipe_ttl
  pipe_id=$(printf '%s' "$1" | jq -r '.resources.PipeRecord.physicalId // empty')
  if ! grep -qE "${PIPE_ID_RE}" <<<"${pipe_id}"; then
    echo "FAIL ($3): PipeRecord's recorded id is not <zoneId>|${PIPE_NAME}|A (issue #3890)" >&2
    echo "  got: ${pipe_id:-<absent>}" >&2
    exit 1
  fi
  pipe_ref=$(printf '%s' "$1" | jq -r '.outputs.PipeRecordRef // empty')
  if [ "${pipe_ref}" != "${PIPE_NAME}" ]; then
    echo "FAIL ($3): Ref to PipeRecord is not the whole record name (issue #3890)" >&2
    echo "  got:      ${pipe_ref:-<absent>}" >&2
    echo "  expected: ${PIPE_NAME}" >&2
    exit 1
  fi
  pipe_records=$(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" \
    --region "${REGION}" --output json) || return 1
  pipe_count=$(printf '%s' "${pipe_records}" | jq --arg n "${PIPE_AWS_NAME}" \
    '[.ResourceRecordSets[] | select(.Name == $n and .Type == "A")] | length')
  pipe_ttl=$(printf '%s' "${pipe_records}" | jq -r --arg n "${PIPE_AWS_NAME}" \
    '[.ResourceRecordSets[] | select(.Name == $n and .Type == "A") | .TTL] | first // empty')
  if [ "${pipe_count}" != "1" ] || [ "${pipe_ttl}" != "$2" ]; then
    echo "FAIL ($3): expected ONE live A record ${PIPE_AWS_NAME} with TTL $2 (found ${pipe_count}, TTL '${pipe_ttl}')" >&2
    printf '%s' "${pipe_records}" | jq -c '.ResourceRecordSets[] | {Name, Type, TTL}' >&2
    exit 1
  fi
  echo "    OK ($3): PipeRecord recorded as ${pipe_id}, Ref '${pipe_ref}', live with TTL ${pipe_ttl}"
}
assert_pipe_record "${STATE}" 300 "Phase 1"

PIPE_DRIFT_JSON=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${PIPE_DRIFT_JSON}" 2>/dev/null
PIPE_DRIFT_RC=$?
set -e
PIPE_DRIFT_BUCKET=$(jq -r '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == "PipeRecord") | $bucket] | join(",")' \
  "${PIPE_DRIFT_JSON}" 2>/dev/null || true)
if [ "${PIPE_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL: cdkd drift did not report PipeRecord clean (bucket '${PIPE_DRIFT_BUCKET}', rc=${PIPE_DRIFT_RC}) -- a read that misses the record lands it in another bucket (issue #3890):" >&2
  cat "${PIPE_DRIFT_JSON}" >&2
  rm -f "${PIPE_DRIFT_JSON}"
  exit 1
fi
DRIFT_ZONE_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::Route53::HostedZone") | .key] | if length == 1 then .[0] else empty end')
ZONE_DRIFT_BUCKET=$(jq -r --arg id "${DRIFT_ZONE_ID}" '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == $id) | $bucket] | join(",")' \
  "${PIPE_DRIFT_JSON}" 2>/dev/null || true)
if [ -z "${DRIFT_ZONE_ID}" ] || [ "${ZONE_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL: cdkd drift did not report hosted zone '${DRIFT_ZONE_ID}' clean (bucket '${ZONE_DRIFT_BUCKET}', rc=${PIPE_DRIFT_RC}) -- the DelegationSetId (#2762) or HostedZoneFeatures (#5465) readback disagrees with its baseline:" >&2
  cat "${PIPE_DRIFT_JSON}" >&2
  rm -f "${PIPE_DRIFT_JSON}"
  exit 1
fi
GROUP_DRIFT_BUCKET=$(jq -r '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == "RecordGroup") | $bucket] | join(",")' \
  "${PIPE_DRIFT_JSON}" 2>/dev/null || true)
REF_CASE_NOT_CLEAN=$(jq -r '[to_entries[]?, (.. | objects | to_entries[])
  | select((.value | type) == "array" and .key != "clean") | .value[]? | objects
  | .logicalId? // empty | select(startswith("RefCase"))] | unique | join(",")' "${PIPE_DRIFT_JSON}")
REF_CASE_CLEAN=$(jq -r '[.. | objects | to_entries[] | select(.key == "clean" and (.value | type) == "array")
  | .value[]? | objects | .logicalId? // empty | select(startswith("RefCase"))] | unique | length' "${PIPE_DRIFT_JSON}")
if [ -n "${REF_CASE_NOT_CLEAN}" ] || [ "${REF_CASE_CLEAN}" -lt 3 ]; then
  echo "FAIL: cdkd drift reports '${REF_CASE_NOT_CLEAN}' (${REF_CASE_CLEAN} RefCase resources clean) (#10021):" >&2
  cat "${PIPE_DRIFT_JSON}" >&2
  exit 1
fi

# Without its snapshot the alias compares against the template's target, the lower-case `Ref`, and
# Route 53 returns the same name with a trailing dot.
NO_SNAPSHOT_DIR=$(mktemp -d)
printf '%s' "${STATE}" >"${NO_SNAPSHOT_DIR}/state.json"
REF_CASE_ALIAS_ID=$(jq -er '[.resources | to_entries[] | select((.key | startswith("RefCaseAlias"))
  and .value.observedProperties != null) | .key] | if length == 1 then .[0] else empty end' "${NO_SNAPSHOT_DIR}/state.json")
jq --arg id "${REF_CASE_ALIAS_ID}" 'del(.resources[$id].observedProperties)' \
  "${NO_SNAPSHOT_DIR}/state.json" >"${NO_SNAPSHOT_DIR}/none.json"
aws s3 cp "${NO_SNAPSHOT_DIR}/none.json" "s3://${STATE_BUCKET}/${STATE_KEY}" --only-show-errors
NO_SNAPSHOT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${NO_SNAPSHOT_DIR}/drift.json" || NO_SNAPSHOT_RC=$?
aws s3 cp "${NO_SNAPSHOT_DIR}/state.json" "s3://${STATE_BUCKET}/${STATE_KEY}" --only-show-errors
NO_SNAPSHOT_BUCKET=$(jq -r --arg id "${REF_CASE_ALIAS_ID}" '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == $id) | $bucket] | join(",")' "${NO_SNAPSHOT_DIR}/drift.json")
if [ "${NO_SNAPSHOT_BUCKET}" != "clean" ]; then
  echo "FAIL: without its snapshot, ${REF_CASE_ALIAS_ID} is '${NO_SNAPSHOT_BUCKET}' (rc=${NO_SNAPSHOT_RC}) (#10021):" >&2
  cat "${NO_SNAPSHOT_DIR}/drift.json" >&2
  exit 1
fi
rm -rf "${NO_SNAPSHOT_DIR}"
NO_SNAPSHOT_DIR=""
echo "    OK: without its snapshot, the alias target compares clean (#10021)"
if [ "${GROUP_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL: cdkd drift did not report RecordGroup clean (bucket '${GROUP_DRIFT_BUCKET}', rc=${PIPE_DRIFT_RC}) (#6530):" >&2
  cat "${PIPE_DRIFT_JSON}" >&2
  rm -f "${PIPE_DRIFT_JSON}"
  exit 1
fi
AZA_DRIFT_BUCKET=$(jq -r '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == "AzAffinityRecord") | $bucket] | join(",")' \
  "${PIPE_DRIFT_JSON}" 2>/dev/null || true)
if [ "${AZA_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL: cdkd drift did not report AzAffinityRecord clean (bucket '${AZA_DRIFT_BUCKET}', rc=${PIPE_DRIFT_RC}) -- the AZAffinity readback disagrees with its baseline (#6719):" >&2
  cat "${PIPE_DRIFT_JSON}" >&2
  rm -f "${PIPE_DRIFT_JSON}"
  exit 1
fi
rm -f "${PIPE_DRIFT_JSON}"
echo "    OK: cdkd drift read PipeRecord back and reported it clean"
echo "    OK: cdkd drift read AzAffinityRecord back and reported it clean (#6719)"
echo "    OK: cdkd drift read the RecordSetGroup back and reported it clean (#6530)"
echo "    OK: cdkd drift reported hosted zone ${DRIFT_ZONE_ID} clean (#2762)"

RECORDS=$(aws route53 list-resource-record-sets \
  --hosted-zone-id "${ZONE_ID}" --region "${REGION}" \
  --output json 2>/dev/null)

ACTUAL_GEO_REGION=$(echo "${RECORDS}" | jq -r \
  --arg sid "${SET_IDENTIFIER}" \
  '.ResourceRecordSets[]
     | select((.Name | startswith("geo.")) and (.SetIdentifier == $sid))
     | .GeoProximityLocation.AWSRegion // "null"')

if [ "${ACTUAL_GEO_REGION}" != "${EXPECTED_GEO_REGION}" ]; then
  echo "FAIL: GeoProximityLocation.AWSRegion is '${ACTUAL_GEO_REGION}', expected '${EXPECTED_GEO_REGION}' (silent-drop NOT closed)" >&2
  echo "${RECORDS}" | jq '.ResourceRecordSets[] | select(.SetIdentifier == "'"${SET_IDENTIFIER}"'")'
  exit 1
fi
echo "    OK: GeoProximityLocation.AWSRegion == ${EXPECTED_GEO_REGION} on AWS (silent-drop CLOSED by #609)"

CIDR_RECORD=$(echo "${RECORDS}" | jq -c \
  --arg sid "${CIDR_SET_IDENTIFIER}" \
  '.ResourceRecordSets[]
     | select((.Name | startswith("cidr.")) and (.SetIdentifier == $sid))')

if [ -z "${CIDR_RECORD}" ]; then
  echo "FAIL: no CIDR-routing record (Name 'cidr.*', SetIdentifier '${CIDR_SET_IDENTIFIER}') found on AWS" >&2
  echo "${RECORDS}" | jq '.ResourceRecordSets[] | {Name, SetIdentifier}'
  exit 1
fi

ACTUAL_CIDR_COLLECTION=$(echo "${CIDR_RECORD}" | jq -r '.CidrRoutingConfig.CollectionId // ""')
ACTUAL_CIDR_LOCATION=$(echo "${CIDR_RECORD}" | jq -r '.CidrRoutingConfig.LocationName // "null"')

if [ -z "${ACTUAL_CIDR_COLLECTION}" ]; then
  echo "FAIL: CidrRoutingConfig.CollectionId is empty on AWS (silent-drop NOT closed)" >&2
  echo "${CIDR_RECORD}" | jq '.'
  exit 1
fi
if [ "${ACTUAL_CIDR_LOCATION}" != "${EXPECTED_CIDR_LOCATION}" ]; then
  echo "FAIL: CidrRoutingConfig.LocationName is '${ACTUAL_CIDR_LOCATION}', expected '${EXPECTED_CIDR_LOCATION}' (silent-drop NOT closed)" >&2
  echo "${CIDR_RECORD}" | jq '.'
  exit 1
fi
echo "    OK: CidrRoutingConfig reached AWS (CollectionId='${ACTUAL_CIDR_COLLECTION}', LocationName='${ACTUAL_CIDR_LOCATION}') — silent-drop CLOSED by #609"

# Read through the SDK: the aws CLI (2.38.4) drops AZAffinity from its output.
assert_az_affinity() {
  local state="$1" want_type="$2" want_id="$3" phase="$4"
  local by live
  by=$(echo "${state}" | jq -r '.resources.AzAffinityRecord.provisionedBy // "<absent>"')
  if [ "${by}" != "sdk" ]; then
    echo "FAIL: ${phase}: AzAffinityRecord routing layer is '${by}', expected 'sdk' (AZAffinity still routes it to Cloud Control, #6719)" >&2
    exit 1
  fi
  live=$(node --input-type=module -e '
    import { createRequire } from "node:module";
    const r53 = createRequire(process.argv[1])("@aws-sdk/client-route-53");
    const [region, HostedZoneId, StartRecordName] = process.argv.slice(2);
    const client = new r53.Route53Client({ region });
    const out = await client.send(new r53.ListResourceRecordSetsCommand({
      HostedZoneId, StartRecordName, StartRecordType: "A" }));
    const hits = (out.ResourceRecordSets ?? []).filter(
      (r) => r.Name.startsWith("aza.") && r.SetIdentifier === "aza-1");
    console.log(JSON.stringify(hits.map((r) => r.AZAffinity
      ? { LocationType: r.AZAffinity.LocationType, LocationId: r.AZAffinity.LocationId }
      : null)));
  ' "${PWD}/../../../package.json" "${REGION}" "${ZONE_ID}" "aza.cdkd-test-${ACCOUNT_ID}.internal") || {
    echo "FAIL: ${phase}: the SDK read of the AZ-affinity record failed (#6719)" >&2
    exit 1
  }
  local want="[{\"LocationType\":\"${want_type}\",\"LocationId\":\"${want_id}\"}]"
  if [ "${live}" != "${want}" ]; then
    echo "FAIL: ${phase}: live AZAffinity of aza.* / aza-1 is ${live}, expected ${want} (#6719)" >&2
    exit 1
  fi
  echo "    OK: ${phase}: AZAffinity ${want_type} / ${want_id} is live on the SDK route (#6719)"
}
assert_az_affinity "${STATE}" Region "${REGION}" "Phase 1"

ACCEL_RECOVERY=$(aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" \
  --query 'HostedZone.Features.AcceleratedRecoveryStatus' --output text 2>/dev/null)

case "${ACCEL_RECOVERY}" in
  ENABLED) ;;
  ENABLING|ENABLING_HOSTED_ZONE_LOCKED)
    echo "FAIL: HostedZone.Features.AcceleratedRecoveryStatus is '${ACCEL_RECOVERY}' after the deploy returned -- the create did not wait for ENABLED (#5465)" >&2
    exit 1
    ;;
  *)
    echo "FAIL: HostedZone.Features.AcceleratedRecoveryStatus is '${ACCEL_RECOVERY}', expected 'ENABLED' (declared EnableAcceleratedRecovery never sent, #5465)" >&2
    aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" | jq '.HostedZone'
    exit 1
    ;;
esac
echo "    OK: HostedZone.Features.AcceleratedRecoveryStatus == 'ENABLED' on AWS when the deploy returned (#609 / #5465)"

ZONE_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::Route53::HostedZone")
  | .provisionedBy // "<absent>"] | join(" ")')
if [ "${ZONE_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: AWS::Route53::HostedZone routing layer is '${ZONE_PROVISIONED_BY}', expected 'sdk' (DelegationSetId still routes it to Cloud Control, #2762)" >&2
  exit 1
fi
LIVE_DS_ID=$(aws route53 get-hosted-zone --id "${ZONE_ID}" \
  --query 'DelegationSet.Id' --output text 2>/dev/null)
if [ "${LIVE_DS_ID}" != "/delegationset/${CDKD_TEST_DELEGATION_SET_ID}" ]; then
  echo "FAIL: hosted zone DelegationSet.Id is '${LIVE_DS_ID}', expected '/delegationset/${CDKD_TEST_DELEGATION_SET_ID}' (#2762)" >&2
  exit 1
fi
echo "    OK: hosted zone is on reusable delegation set ${CDKD_TEST_DELEGATION_SET_ID} (#2762)"

BASELINE_TAGS=$(aws route53 list-tags-for-resource \
  --resource-type hostedzone --resource-id "${ZONE_ID}" --region "${REGION}" \
  --query 'ResourceTagSet.Tags[].Key' --output json 2>/dev/null)

for expected_key in Keep Dropped; do
  if ! echo "${BASELINE_TAGS}" | jq -e --arg k "${expected_key}" 'index($k)' >/dev/null; then
    echo "FAIL: baseline hosted-zone tag '${expected_key}' is not on AWS" >&2
    echo "${BASELINE_TAGS}" | jq '.'
    exit 1
  fi
done
echo "    OK: baseline hosted-zone tags Keep + Dropped are live"

BASELINE_QLC=$(aws route53 list-query-logging-configs \
  --hosted-zone-id "${ZONE_ID}" --region "${REGION}" \
  --query 'length(QueryLoggingConfigs)' --output text 2>/dev/null)
if [ "${BASELINE_QLC}" != "1" ]; then
  echo "FAIL: expected exactly 1 baseline query logging config, got '${BASELINE_QLC}'" >&2
  aws route53 list-query-logging-configs --hosted-zone-id "${ZONE_ID}" --region "${REGION}" | jq '.'
  exit 1
fi
echo "    OK: baseline query logging config is live"

echo "==> Phase 2: REMOVAL redeploy (drop the Dropped tag + QueryLoggingConfig + HostedZoneFeatures)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

REMOVAL_TAGS=$(aws route53 list-tags-for-resource \
  --resource-type hostedzone --resource-id "${ZONE_ID}" --region "${REGION}" \
  --query 'ResourceTagSet.Tags[].Key' --output json 2>/dev/null)

if echo "${REMOVAL_TAGS}" | jq -e 'index("Dropped")' >/dev/null; then
  echo "FAIL: hosted-zone tag 'Dropped' survived its removal from the template (no untag diff)" >&2
  echo "${REMOVAL_TAGS}" | jq '.'
  exit 1
fi
KEPT_VALUE=$(aws route53 list-tags-for-resource \
  --resource-type hostedzone --resource-id "${ZONE_ID}" --region "${REGION}" \
  --query 'ResourceTagSet.Tags[?Key==`Keep`].Value | [0]' --output text)
if [ "${KEPT_VALUE}" != "yes" ]; then
  echo "FAIL: hosted-zone tag 'Keep' is '${KEPT_VALUE}', expected 'yes' (removed or clobbered)" >&2
  echo "${REMOVAL_TAGS}" | jq '.'
  exit 1
fi
echo "    OK: 'Dropped' untagged and 'Keep' retained (#1160 HostedZoneTags removal reset)"

REMOVAL_QLC=$(aws route53 list-query-logging-configs \
  --hosted-zone-id "${ZONE_ID}" --region "${REGION}" \
  --query 'length(QueryLoggingConfigs)' --output text 2>/dev/null)
if [ "${REMOVAL_QLC}" != "0" ]; then
  echo "FAIL: query logging config survived its removal from the template (got ${REMOVAL_QLC}, expected 0)" >&2
  aws route53 list-query-logging-configs --hosted-zone-id "${ZONE_ID}" --region "${REGION}" | jq '.'
  exit 1
fi
echo "    OK: query logging config deleted (#1160 QueryLoggingConfig removal reset)"

REMOVAL_ACCEL=$(aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" \
  --query 'HostedZone.Features.AcceleratedRecoveryStatus' --output text 2>/dev/null)
if [ "${REMOVAL_ACCEL}" != "DISABLED" ]; then
  echo "FAIL: AcceleratedRecoveryStatus is '${REMOVAL_ACCEL}' after the removal redeploy, expected 'DISABLED' (removed HostedZoneFeatures not disabled, or not waited for, #5465)" >&2
  exit 1
fi
echo "    OK: AcceleratedRecoveryStatus == 'DISABLED' when the removal redeploy returned (#5465)"

REMOVAL_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
assert_az_affinity "${REMOVAL_STATE}" Global global "Phase 2 update"

echo "==> Phase 2.5: re-adopt the hosted zone via cdkd import (#1875)"

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: could not read state at s3://${STATE_BUCKET}/${STATE_KEY} before the import phase" >&2
  exit 1
fi
ZONE_LOGICAL_ID=$(echo "${STATE}" | jq -r '
  .resources | to_entries[]
  | select(.value.resourceType == "AWS::Route53::HostedZone") | .key' | head -1)
if [ -z "${ZONE_LOGICAL_ID}" ]; then
  echo "FAIL: no AWS::Route53::HostedZone row in state to re-import" >&2
  echo "${STATE}" | jq '.resources | map_values(.resourceType)'
  exit 1
fi
echo "    Hosted zone logical id: ${ZONE_LOGICAL_ID}"

# Keep --dry-run: a persisted auto import drops Cloud Control rows (no import()), so destroy leaks
# them.
IMPORT_MAP=$(mktemp)
IMPORT_STDERR=$(mktemp)
IMPORT_STDOUT=$(mktemp)
STATE_BEFORE_DRYRUN=$(printf '%s' "${STATE}" | jq -S -c '.')
# `--force` is required even with `--dry-run`: the existing-state guard runs before the dry-run
# return.
if ! AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --auto --dry-run --force --record-resource-mapping "${IMPORT_MAP}" \
  --state-bucket "${STATE_BUCKET}" \
  --yes >"${IMPORT_STDOUT}" 2>"${IMPORT_STDERR}"; then
  echo "FAIL: cdkd import --auto --dry-run failed" >&2
  cat "${IMPORT_STDOUT}" >&2
  cat "${IMPORT_STDERR}" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDERR}" "${IMPORT_STDOUT}"
  exit 1
fi
rm -f "${IMPORT_STDERR}"

if ! jq -e 'type == "object"' "${IMPORT_MAP}" >/dev/null 2>&1; then
  echo "FAIL: --record-resource-mapping did not write a JSON object" >&2
  echo "  file said: $(cat "${IMPORT_MAP}")" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi
MAPPED_ZONE_RAW=$(jq -r --arg k "${ZONE_LOGICAL_ID}" '.[$k] // empty' "${IMPORT_MAP}")
if [ "${MAPPED_ZONE_RAW}" != "${ZONE_ID}" ]; then
  echo "FAIL: auto import mapped ${ZONE_LOGICAL_ID} to '${MAPPED_ZONE_RAW}', expected the deployed zone ${ZONE_ID}" >&2
  echo "  The zone Name synthesizes to an Fn::Join over AWS::AccountId; the import" >&2
  echo "  pre-pass must resolve it so the name lookup finds the zone (issue #1897)." >&2
  echo "  If the plan shows the row FAILED as ambiguous, a zone of the same name leaked" >&2
  echo "  from an earlier run is the likelier cause (the name route refuses to guess)." >&2
  echo "  The import plan said:" >&2
  cat "${IMPORT_STDOUT}" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi

LOG_GROUP_LOGICAL_ID=$(echo "${STATE}" | jq -r '
  .resources | to_entries[]
  | select(.value.resourceType == "AWS::Logs::LogGroup") | .key' | head -1)
if [ -z "${LOG_GROUP_LOGICAL_ID}" ]; then
  echo "FAIL: no AWS::Logs::LogGroup row in state to check the import mapping against" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi
EXPECTED_LOG_GROUP_NAME="/aws/route53/cdkd-test-${ACCOUNT_ID}.internal"
MAPPED_LOG_GROUP=$(jq -r --arg k "${LOG_GROUP_LOGICAL_ID}" '.[$k] // empty' "${IMPORT_MAP}")
if [ "${MAPPED_LOG_GROUP}" != "${EXPECTED_LOG_GROUP_NAME}" ]; then
  echo "FAIL: auto import mapped ${LOG_GROUP_LOGICAL_ID} to '${MAPPED_LOG_GROUP}', expected '${EXPECTED_LOG_GROUP_NAME}'" >&2
  echo "  The LogGroupName is the same account-built Fn::Join (issue #1897). The import plan said:" >&2
  cat "${IMPORT_STDOUT}" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi

ZONE_PLAN_LINE=$(grep -F "${ZONE_LOGICAL_ID} (AWS::Route53::HostedZone)" "${IMPORT_STDOUT}" || true)
if ! grep -qF "(${ZONE_ID})" <<<"${ZONE_PLAN_LINE}"; then
  echo "FAIL: the import plan does not report ${ZONE_LOGICAL_ID} imported as ${ZONE_ID}; it said:" >&2
  echo "  ${ZONE_PLAN_LINE:-<no row>}" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi
rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"

STATE_AFTER_DRYRUN=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -S -c '.')
if [ "${STATE_BEFORE_DRYRUN}" != "${STATE_AFTER_DRYRUN}" ]; then
  echo "FAIL: --dry-run import mutated the state document" >&2
  exit 1
fi
echo "    OK: auto mode resolved the intrinsic-Name zone and log group (issue #1897) and wrote no state"

# The `/hostedzone/` prefix is deliberate: a changed physical id stops import carrying over old
# attributes.
AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --resource "${ZONE_LOGICAL_ID}=/hostedzone/${ZONE_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --force --yes

IMPORTED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
IMPORTED_ZONE=$(echo "${IMPORTED_STATE}" | jq -c --arg k "${ZONE_LOGICAL_ID}" '.resources[$k] // empty')
if [ -z "${IMPORTED_ZONE}" ]; then
  echo "FAIL: ${ZONE_LOGICAL_ID} is missing from state after the selective import" >&2
  exit 1
fi

IMPORTED_PHYSICAL_ID=$(echo "${IMPORTED_ZONE}" | jq -r '.physicalId')
if [ "${IMPORTED_PHYSICAL_ID}" = "${ZONE_ID}" ]; then
  echo "FAIL: physical id is still '${ZONE_ID}', so import.ts carried the prior attributes over" >&2
  echo "  this arm cannot discriminate in that state -- the override must change the recorded id" >&2
  exit 1
fi

IMPORTED_ATTR_ID=$(echo "${IMPORTED_ZONE}" | jq -r '.attributes.Id // empty')
if [ "${IMPORTED_ATTR_ID}" != "${ZONE_ID}" ]; then
  echo "FAIL: imported attributes.Id is '${IMPORTED_ATTR_ID}', expected the bare '${ZONE_ID}'" >&2
  echo "  a /hostedzone/-prefixed override must be normalized the way createHostedZone does" >&2
  exit 1
fi

if ! echo "${IMPORTED_ZONE}" | jq -e '.attributes.NameServers | type == "array" and length > 0' >/dev/null 2>&1; then
  echo "FAIL: imported attributes.NameServers is not a non-empty array" >&2
  echo "${IMPORTED_ZONE}" | jq '.attributes'
  exit 1
fi
IMPORTED_NS_SORTED=$(echo "${IMPORTED_ZONE}" | jq -r '.attributes.NameServers | sort | join(",")')
if [ "${IMPORTED_NS_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: imported NameServers do not match Route 53" >&2
  echo "  got:      ${IMPORTED_NS_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi
echo "    OK: the --resource branch recorded a bare Id + a live-matching NameServers LIST"

# Restore the bare id before any deploy, or the records' HostedZoneId changes and their
# replacement collides.
AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --resource "${ZONE_LOGICAL_ID}=${ZONE_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --force --yes

REIMPORT_BASE_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${REIMPORT_BASE_STATE}" ]; then
  echo "FAIL: could not read state after the restoring import" >&2
  exit 1
fi
RESTORED_ZONE=$(echo "${REIMPORT_BASE_STATE}" \
  | jq -c --arg k "${ZONE_LOGICAL_ID}" '.resources[$k] // empty')
RESTORED_PHYSICAL_ID=$(echo "${RESTORED_ZONE}" | jq -r '.physicalId // empty')
if [ "${RESTORED_PHYSICAL_ID}" != "${ZONE_ID}" ]; then
  echo "FAIL: physical id is '${RESTORED_PHYSICAL_ID}' after the restore, expected ${ZONE_ID}" >&2
  exit 1
fi
if ! echo "${RESTORED_ZONE}" | jq -e '.attributes.NameServers | type == "array" and length > 0' >/dev/null 2>&1; then
  echo "FAIL: NameServers were lost by the restoring import" >&2
  echo "${RESTORED_ZONE}" | jq '.attributes'
  exit 1
fi
RESTORED_NS_SORTED=$(echo "${RESTORED_ZONE}" | jq -r '.attributes.NameServers | sort | join(",")')
if [ "${RESTORED_NS_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: NameServers re-read by the restoring import do not match Route 53" >&2
  echo "  got:      ${RESTORED_NS_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi
RESTORED_ATTR_ID=$(echo "${RESTORED_ZONE}" | jq -r '.attributes.Id // empty')
if [ "${RESTORED_ATTR_ID}" != "${ZONE_ID}" ]; then
  echo "FAIL: restored attributes.Id is '${RESTORED_ATTR_ID}', expected '${ZONE_ID}'" >&2
  exit 1
fi
echo "    OK: canonical physical id restored, attributes re-read and matching Route 53"

# Drop both outputs first: import and a failed resolve keep old values, so the assertions would
# pass anyway.
echo "==> Phase 2.5d: drop the two NameServers outputs so the redeploy must re-resolve them"
PRUNED_STATE=$(echo "${REIMPORT_BASE_STATE}" \
  | jq 'del(.outputs.HostedZoneNameServers, .outputs.HostedZoneNameServersList)')
if ! printf '%s' "${PRUNED_STATE}" | jq -e '.outputs | has("HostedZoneNameServers") | not' >/dev/null 2>&1; then
  echo "FAIL: could not remove HostedZoneNameServers from the state document" >&2
  exit 1
fi
printf '%s' "${PRUNED_STATE}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}"

PRUNED_READBACK=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if printf '%s' "${PRUNED_READBACK}" | jq -e '.outputs | has("HostedZoneNameServers") or has("HostedZoneNameServersList")' >/dev/null 2>&1; then
  echo "FAIL: the NameServers outputs are still in S3 state; the redeploy assertion would be vacuous" >&2
  printf '%s' "${PRUNED_READBACK}" | jq '.outputs | keys'
  exit 1
fi

echo "==> Phase 2.5d: redeploy so the Outputs re-resolve from the imported record"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

REIMPORTED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)

REIMPORTED_JOINED=$(echo "${REIMPORTED_STATE}" | jq -r '.outputs.HostedZoneNameServers // empty')
if [ -z "${REIMPORTED_JOINED}" ]; then
  echo "FAIL: HostedZoneNameServers output is absent after re-import (#1875 symptom)" >&2
  echo "${REIMPORTED_STATE}" | jq '.outputs'
  exit 1
fi
REIMPORTED_JOINED_SORTED=$(printf '%s' "${REIMPORTED_JOINED}" | jq -Rr 'split(",") | sort | join(",")')
if [ "${REIMPORTED_JOINED_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: HostedZoneNameServers output does not match Route 53 after re-import" >&2
  echo "  got:      ${REIMPORTED_JOINED_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi

REIMPORTED_LIST_TYPE=$(echo "${REIMPORTED_STATE}" | jq -r '.outputs.HostedZoneNameServersList | type')
if [ "${REIMPORTED_LIST_TYPE}" != "array" ]; then
  echo "FAIL: HostedZoneNameServersList is '${REIMPORTED_LIST_TYPE}' after re-import, expected 'array'" >&2
  echo "  an IMPORTED zone must persist the same JSON array a DEPLOYED one does" >&2
  echo "${REIMPORTED_STATE}" | jq '.outputs.HostedZoneNameServersList'
  exit 1
fi
REIMPORTED_LIST_COUNT=$(echo "${REIMPORTED_STATE}" | jq -r '.outputs.HostedZoneNameServersList | length')
if [ "${REIMPORTED_LIST_COUNT}" != "${LIVE_NAME_SERVERS_COUNT}" ]; then
  echo "FAIL: HostedZoneNameServersList has ${REIMPORTED_LIST_COUNT} element(s) after re-import, Route 53 reports ${LIVE_NAME_SERVERS_COUNT}" >&2
  echo "${REIMPORTED_STATE}" | jq '.outputs.HostedZoneNameServersList'
  exit 1
fi
REIMPORTED_LIST_SORTED=$(echo "${REIMPORTED_STATE}" | jq -r '.outputs.HostedZoneNameServersList | sort | join(",")')
if [ "${REIMPORTED_LIST_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: HostedZoneNameServersList members do not match Route 53 after re-import" >&2
  echo "  got:      ${REIMPORTED_LIST_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi
echo "    OK: an IMPORTED zone resolved both Outputs identically to a DEPLOYED one (${REIMPORTED_LIST_COUNT}-element LIST)"

ZONE_NAME="cdkd-test-${ACCOUNT_ID}.internal."
count_records() {
  jq --arg n "$1" --arg t "$2" --arg s "$3" \
    '[.ResourceRecordSets[] | select(.Name == $n and .Type == $t and ((.SetIdentifier // "") == $s))] | length'
}
list_zone_records() {
  aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" --region "${REGION}" --output json
}
expect_records() { # usage: expect_records <json> <name> <type> <setId> <expected count> <description>
  local got
  got=$(printf '%s' "$1" | count_records "$2" "$3" "$4") || return 1
  if [ "${got}" != "$5" ]; then
    echo "FAIL: $6 (found ${got} record(s) named $2 type $3 SetIdentifier '${4}', expected $5)" >&2
    printf '%s' "$1" | jq -c '.ResourceRecordSets[] | {Name, Type, SetIdentifier}' >&2
    exit 1
  fi
}

# While AcceleratedRecovery is transitioning, Route 53 refuses every record mutation.
ACCEL_SETTLED=""
for _ in $(seq 1 90); do
  ACCEL_NOW=$(aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" \
    --query 'HostedZone.Features.AcceleratedRecoveryStatus' --output text)
  case "${ACCEL_NOW}" in
    ENABLED|DISABLED|None) ACCEL_SETTLED="${ACCEL_NOW}"; break ;;
  esac
  sleep 10
done
if [ -z "${ACCEL_SETTLED}" ]; then
  echo "FAIL: AcceleratedRecoveryStatus did not settle within 900s (last: ${ACCEL_NOW:-unknown})" >&2
  exit 1
fi
echo "    OK: AcceleratedRecoveryStatus settled at ${ACCEL_SETTLED}"

PRE_RENAME_RECORDS=$(list_zone_records)
expect_records "${PRE_RENAME_RECORDS}" "test.${ZONE_NAME}" A "" 1 "baseline A record is not live"
expect_records "${PRE_RENAME_RECORDS}" "swap.${ZONE_NAME}" A "" 1 "baseline swap A record is not live"
expect_records "${PRE_RENAME_RECORDS}" "geo.${ZONE_NAME}" A "${SET_IDENTIFIER}" 1 "baseline geo record is not live"
echo "    OK: the three records to rename are live"

echo "==> Phase 2.6z: diff of a record rename beside a hosted zone replacement (#7851)"
ZONE_RENAME_DIFF=$(CDKD_TEST_RENAME=name,zone node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --json)
impact_of() {
  printf '%s' "${ZONE_RENAME_DIFF}" | jq -r --arg p "$1" \
    '[.[0].destructiveChanges[] | select(.constructPath == $p) | .impact] | join(",")'
}
ZONE_IMPACT=$(impact_of "${STACK}/TestZone/Resource")
A_IMPACT=$(impact_of "${STACK}/TestARecord/Resource")
if [ "${ZONE_IMPACT}" != "WILL_REPLACE" ]; then
  echo "FAIL: the zone rename did not preview as a replacement ('${ZONE_IMPACT}'); the 'zone' mode did not reach the template" >&2
  exit 1
fi
if [ "${A_IMPACT}" != "WILL_REPLACE" ]; then
  echo "FAIL: the renamed A record beside a zone replacement previews as '${A_IMPACT}', expected WILL_REPLACE (#7851)" >&2
  exit 1
fi
A_ID=$(printf '%s' "${ZONE_RENAME_DIFF}" | jq -r --arg p "${STACK}/TestARecord/Resource" \
  '[.[0].destructiveChanges[] | select(.constructPath == $p) | .logicalId] | join(",")')
A_REASON=$(printf '%s' "${ZONE_RENAME_DIFF}" | jq -r --arg id "${A_ID}" \
  '[.[0].changes[] | select(.logicalId == $id) | .providerReplacement // ""] | join(",")')
case "${A_REASON}" in
  *"Name changed"*) ;;
  *)
    echo "FAIL: the renamed A record (${A_ID}) carries no rename reason beside the zone replacement ('${A_REASON}', #7851)" >&2
    exit 1
    ;;
esac
echo "    OK: the renamed record previews as a certain replacement beside the zone's"

echo "==> Phase 2.7a: RENAME redeploy (Name, #3741; under UpdateReplacePolicy: Retain, #9407)"
RENAME_LOG=$(mktemp)
CDKD_TEST_RENAME=name node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1 | tee "${RENAME_LOG}"

NAME_RENAMED_RECORDS=$(list_zone_records)
expect_records "${NAME_RENAMED_RECORDS}" "${KEPT_RECORD_NAME}" A "" 1 "the Retain record's OLD name was deleted by its rename (#9407)"
expect_records "${NAME_RENAMED_RECORDS}" "kept-renamed.${ZONE_NAME}" A "" 1 "the Retain record's NEW name is not live (#9407)"
# Parsed: the logical id, the policy and "no longer tracked" on one line. Sentinel: a line naming
# the record with "RETAINED", the warning's other marker, means the parsed wording drifted.
RENAME_PLAIN=$(sed $'s/\x1b\\[[0-9;]*m//g' "${RENAME_LOG}")
KEPT_LINE=$(printf '%s\n' "${RENAME_PLAIN}" \
  | grep -F 'RetainRenameRecord has UpdateReplacePolicy: Retain' \
  | grep -F 'no longer tracked by cdkd' || true)
if [ -z "${KEPT_LINE}" ]; then
  if grep -F 'RetainRenameRecord' <<<"${RENAME_PLAIN}" | grep -F 'RETAINED' >/dev/null; then
    echo "FAIL: the Retain warning for RetainRenameRecord changed wording; update this needle (#9407):" >&2
    printf '%s\n' "${RENAME_PLAIN}" | grep -F 'RetainRenameRecord' >&2
  else
    echo "FAIL: the rename did not report RetainRenameRecord's old record as kept (#9407)" >&2
  fi
  rm -f "${RENAME_LOG}"
  exit 1
fi
case "${KEPT_LINE}" in
  *"|kept.cdkd-test-"*) ;;
  *)
    echo "FAIL: the Retain warning does not name the old record ('${KEPT_LINE}', #9407)" >&2
    rm -f "${RENAME_LOG}"
    exit 1
    ;;
esac
rm -f "${RENAME_LOG}"
KEPT_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
KEPT_RECORD_ID=$(printf '%s' "${KEPT_STATE}" | jq -r '.resources.RetainRenameRecord.physicalId // empty')
case "${KEPT_RECORD_ID}" in
  *"|kept-renamed.cdkd-test-"*"|A") ;;
  *)
    echo "FAIL: state's RetainRenameRecord is '${KEPT_RECORD_ID}', not the renamed record (#9407)" >&2
    exit 1
    ;;
esac
KEPT_LISTED=$(printf '%s' "${KEPT_STATE}" | jq '[(.supersededResources // [])[] | select(.logicalId == "RetainRenameRecord")] | length')
if [ "${KEPT_LISTED}" != "0" ]; then
  echo "FAIL: the kept record is listed superseded, so a later deploy would delete it (#9407)" >&2
  exit 1
fi
echo "    OK: the rename under Retain kept the old record, reported it kept and tracks the new one (#9407)"
expect_records "${NAME_RENAMED_RECORDS}" "test.${ZONE_NAME}" A "" 0 "the renamed A record's OLD name is still live (#3741)"
expect_records "${NAME_RENAMED_RECORDS}" "test-renamed.${ZONE_NAME}" A "" 1 "the renamed A record's NEW name is not live"
expect_records "${NAME_RENAMED_RECORDS}" "swap.${ZONE_NAME}" A "" 1 "the swap A record changed before its own phase"
expect_records "${NAME_RENAMED_RECORDS}" "geo.${ZONE_NAME}" A "${SET_IDENTIFIER}" 1 "the geo record changed before its own phase"
echo "    OK: the Name rename replaced the old record (no leftover)"
expect_records "${NAME_RENAMED_RECORDS}" "grp-c.${ZONE_NAME}" A "" 0 "the group record removed from the template is still live (#6530)"
expect_records "${NAME_RENAMED_RECORDS}" "grp-d.${ZONE_NAME}" A "" 1 "the group record added to the template is not live (#6530)"
expect_records "${NAME_RENAMED_RECORDS}" "grp-a.${ZONE_NAME}" A "" 1 "the unchanged group record is gone (#6530)"
GRP_B_UPDATED=$(printf '%s' "${NAME_RENAMED_RECORDS}" | jq -r --arg n "grp-b.${ZONE_NAME}" \
  '[.ResourceRecordSets[] | select(.Name == $n and .Type == "TXT") | .ResourceRecords[].Value] | join(",")')
if [ "${GRP_B_UPDATED}" != '"v2"' ]; then
  echo "FAIL: the changed group record grp-b is '${GRP_B_UPDATED}', expected '\"v2\"' (#6530)" >&2
  exit 1
fi
echo "    OK: the RecordSetGroup update added, changed and removed its records in one batch"
ZONE_KEY_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${ZONE_KEY_STATE}" ]; then
  echo "FAIL: could not read state after the Phase 2.7a redeploy (#6537)" >&2
  exit 1
fi
ZONE_KEY_ID_AFTER=$(echo "${ZONE_KEY_STATE}" | jq -r '.resources.ZoneKeyRecord.physicalId // empty')
GROUP_ID_AFTER=$(echo "${ZONE_KEY_STATE}" | jq -r '.resources.RecordGroup.physicalId // empty')
ZONE_KEY_RECORDED=$(echo "${ZONE_KEY_STATE}" | jq -r '.resources.ZoneKeyRecord.properties.HostedZoneId // empty')
if [ "${ZONE_KEY_ID_AFTER}" != "${ZONE_KEY_ID_BEFORE}" ] || [ "${GROUP_ID_AFTER}" != "${GROUP_PHYSICAL_ID}" ]; then
  echo "FAIL: the HostedZoneName -> HostedZoneId switch changed a physical id (#6537): ZoneKeyRecord '${ZONE_KEY_ID_BEFORE}' -> '${ZONE_KEY_ID_AFTER}', RecordGroup '${GROUP_PHYSICAL_ID}' -> '${GROUP_ID_AFTER}'" >&2
  exit 1
fi
if [ "${ZONE_KEY_RECORDED}" != "${GROUP_ZONE_ID}" ]; then
  echo "FAIL: ZoneKeyRecord's state records HostedZoneId '${ZONE_KEY_RECORDED}', not the stack zone '${GROUP_ZONE_ID}' (#6537)" >&2
  exit 1
fi
expect_records "${NAME_RENAMED_RECORDS}" "zonekey.${ZONE_NAME}" A "" 1 "the zone-key switch left ZoneKeyRecord not live (#6537)"
echo "    OK: HostedZoneName -> HostedZoneId updated ZoneKeyRecord and RecordGroup in place (#6537)"

PIPE_UPDATE_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${PIPE_UPDATE_STATE}" ]; then
  echo "FAIL: could not read state after the Phase 2.7a redeploy" >&2
  exit 1
fi
assert_pipe_record "${PIPE_UPDATE_STATE}" 600 "Phase 2.7a update"

echo "==> Phase 2.7b: RENAME redeploy (SetIdentifier + Type A -> CNAME, #3741)"
CDKD_TEST_RENAME=name,swap node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

POST_RENAME_RECORDS=$(list_zone_records)
expect_records "${POST_RENAME_RECORDS}" "geo.${ZONE_NAME}" A "${SET_IDENTIFIER}" 0 "the geo record's OLD SetIdentifier is still live (#3741)"
expect_records "${POST_RENAME_RECORDS}" "geo.${ZONE_NAME}" A "${SET_IDENTIFIER}-renamed" 1 "the geo record's NEW SetIdentifier is not live"
expect_records "${POST_RENAME_RECORDS}" "swap.${ZONE_NAME}" A "" 0 "the swapped record's OLD type (A) is still live (#3741)"
expect_records "${POST_RENAME_RECORDS}" "swap.${ZONE_NAME}" CNAME "" 1 "the swapped record's NEW type (CNAME) is not live"
expect_records "${POST_RENAME_RECORDS}" "test-renamed.${ZONE_NAME}" A "" 1 "the renamed A record is gone after 2.7b"
echo "    OK: the SetIdentifier and Type renames replaced the old records"
expect_records "${POST_RENAME_RECORDS}" "grp-a.${ZONE_NAME}" A "" 0 "the group record's OLD type (A) is still live (#6530)"
expect_records "${POST_RENAME_RECORDS}" "grp-a.${ZONE_NAME}" CNAME "" 1 "the group record's NEW type (CNAME) is not live (#6530)"
echo "    OK: the RecordSetGroup swapped grp-a from A to CNAME in one batch"

echo "==> Phase 2.7c: CNAME -> A rename, failed deploy, automatic rollback (#3741)"
set +e
CDKD_TEST_RENAME=name,swap,unswap,inject-fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
ROLLBACK_DEPLOY_RC=$?
set -e
if [ "${ROLLBACK_DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL [phase 2.7c]: the inject-fail deploy SUCCEEDED, so nothing was rolled back" >&2
  exit 1
fi
ROLLED_BACK_RECORDS=$(list_zone_records)
expect_records "${ROLLED_BACK_RECORDS}" "swap.${ZONE_NAME}" CNAME "" 1 "the rollback did not restore the CNAME (#3741)"
expect_records "${ROLLED_BACK_RECORDS}" "swap.${ZONE_NAME}" A "" 0 "the rollback left the swapped-in A record live (#3741)"
expect_records "${ROLLED_BACK_RECORDS}" "test-renamed.${ZONE_NAME}" A "" 1 "an untouched record changed during the rollback"
expect_records "${ROLLED_BACK_RECORDS}" "grp-a.${ZONE_NAME}" CNAME "" 1 "the rollback did not restore the group's CNAME (#6530)"
expect_records "${ROLLED_BACK_RECORDS}" "grp-a.${ZONE_NAME}" A "" 0 "the rollback left the group's swapped-in A record live (#6530)"
echo "    OK: the rollback deleted the A and restored the CNAME"
echo "    OK: the rollback restored the RecordSetGroup's CNAME in one batch (#6530)"

RENAME_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${RENAME_STATE}" ]; then
  echo "FAIL: could not read state after the rename redeploy" >&2
  exit 1
fi
A_RECORD_ID=$(printf '%s' "${RENAME_STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::Route53::RecordSet") | .physicalId | select(test("\\|test(-renamed)?\\."))] | join(" ")')
# Exact ids, not globs. The ARecord L2 renders a trailing dot; the L1 swap record does not.
EXPECTED_A_RECORD_ID="${ZONE_ID}|test-renamed.cdkd-test-${ACCOUNT_ID}.internal.|A"
if [ "${A_RECORD_ID}" != "${EXPECTED_A_RECORD_ID}" ]; then
  echo "FAIL: state's A record physical id is '${A_RECORD_ID}', expected '${EXPECTED_A_RECORD_ID}'" >&2
  exit 1
fi
SWAP_RECORD_ID=$(printf '%s' "${RENAME_STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::Route53::RecordSet") | .physicalId | select(test("\\|swap\\."))] | join(" ")')
EXPECTED_SWAP_RECORD_ID="${ZONE_ID}|swap.cdkd-test-${ACCOUNT_ID}.internal|CNAME"
if [ "${SWAP_RECORD_ID}" != "${EXPECTED_SWAP_RECORD_ID}" ]; then
  echo "FAIL: state's swap record physical id is '${SWAP_RECORD_ID}', expected '${EXPECTED_SWAP_RECORD_ID}'" >&2
  exit 1
fi
echo "    OK: state tracks the renamed records (${A_RECORD_ID}, ${SWAP_RECORD_ID})"

INSYNC_DIR="$(mktemp -d -t cdkd-route53-7132.XXXXXX)"
sdk_calls() { # usage: sdk_calls <call log> <Client.Command>
  jq -s --arg k "$2" '[.[].counts[$k] // 0] | add // 0' "$1"
}
insync_deploy() { # usage: insync_deploy <phase> <rename modes> <extra deploy flag or ""> <expected value>
  local calls="${INSYNC_DIR}/$1-calls.jsonl" log="${INSYNC_DIR}/$1.log" rc changes gets records value
  set +e
  # shellcheck disable=SC2086 # $3 is one optional flag
  CDKD_SDK_CALL_LOG="${calls}" CDKD_TEST_RENAME="$2" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes $3 >"${log}" 2>&1
  rc=$?
  set -e
  cat "${log}"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL [$1]: the deploy failed (rc=${rc}, log above)" >&2
    exit 1
  fi
  if [ ! -s "${calls}" ]; then
    echo "FAIL [$1]: the SDK call log ${calls} was not written; CDKD_SDK_CALL_LOG did not take effect" >&2
    exit 1
  fi
  changes=$(sdk_calls "${calls}" Route53Client.ChangeResourceRecordSetsCommand)
  gets=$(sdk_calls "${calls}" Route53Client.GetChangeCommand)
  if [ "${changes}" -lt 1 ]; then
    echo "FAIL [$1]: the call log records no ChangeResourceRecordSets, so the GetChange count proves nothing (the PipeRecord value change was not sent)" >&2
    cat "${calls}" >&2
    exit 1
  fi
  records=$(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" --region "${REGION}" --output json) || return 1
  value=$(printf '%s' "${records}" | jq -r --arg n "${PIPE_AWS_NAME}" '[.ResourceRecordSets[] | select(.Name == $n and .Type == "A") | .ResourceRecords[].Value] | join(",")')
  if [ "${value}" != "$4" ]; then
    echo "FAIL [$1]: PipeRecord reads '${value}' right after the deploy, expected '$4'" >&2
    exit 1
  fi
  INSYNC_GETS="${gets}"
  INSYNC_LOG="${log}"
}
echo "==> Phase 2.7d: PipeRecord value change under --full-wait waits for INSYNC (go-to-k/cdkd#7132)"
insync_deploy 2.7d name,swap,insync --full-wait 198.51.100.10
if [ "${INSYNC_GETS}" -lt 1 ]; then
  echo "FAIL [2.7d]: the --full-wait deploy sent no GetChange; it returned before the change reached INSYNC" >&2
  exit 1
fi
# A wait that gives up only warns and the deploy still succeeds, so check the log.
if grep -E 'The Route 53 change for .*(INSYNC|could not be read)' "${INSYNC_LOG}" >&2; then
  echo "FAIL [2.7d]: the --full-wait deploy gave up waiting for INSYNC (line above)" >&2
  exit 1
fi
echo "    OK [2.7d]: --full-wait polled GetChange ${INSYNC_GETS} time(s) and returned with the change live"
echo "==> Phase 2.7e: the same change under the default wait sends no GetChange (go-to-k/cdkd#7132)"
insync_deploy 2.7e name,swap,insync,insync2 "" 198.51.100.11
if [ "${INSYNC_GETS}" != "0" ]; then
  echo "FAIL [2.7e]: the default deploy sent ${INSYNC_GETS} GetChange call(s); INSYNC is waited for under --full-wait only" >&2
  exit 1
fi
echo "    OK [2.7e]: the default deploy returned with the change live and no GetChange"
rm -rf "${INSYNC_DIR}"

echo "==> Phase 2.7f: RecordSetGroup entry with AZAffinity is refused before any write (go-to-k/cdkd#7944)"
AZGROUP_LOG=$(mktemp)
set +e
CDKD_TEST_RENAME=name,swap,insync,insync2,azgroup node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${AZGROUP_LOG}" 2>&1
AZGROUP_RC=$?
set -e
AZGROUP_PLAIN=$(sed -E 's/\x1b\[[0-9;]*m//g' "${AZGROUP_LOG}")
rm -f "${AZGROUP_LOG}"
printf '%s\n' "${AZGROUP_PLAIN}"
if [ "${AZGROUP_RC}" -eq 0 ]; then
  echo "FAIL [2.7f]: the deploy carrying RecordSets[0].AZAffinity on a RecordSetGroup SUCCEEDED; CloudFormation refuses it (#7944)" >&2
  exit 1
fi
if ! grep -qF "The following resources declare a property their type does not have" <<<"${AZGROUP_PLAIN}"; then
  echo "FAIL [2.7f]: the deploy failed (rc=${AZGROUP_RC}) without the undeclared-property refusal (#7944)" >&2
  exit 1
fi
if ! grep -qE "RecordGroup[^ ]* \(AWS::Route53::RecordSetGroup\): propert(y|ies) .*RecordSets\[0\]\.AZAffinity" <<<"${AZGROUP_PLAIN}"; then
  echo "FAIL [2.7f]: the refusal does not name RecordGroup's RecordSets[0].AZAffinity (#7944)" >&2
  exit 1
fi
AZGROUP_RECORDS=$(list_zone_records)
expect_records "${AZGROUP_RECORDS}" "aza-grp.${ZONE_NAME}" A "aza-grp-1" 0 "[2.7f] the refused group's AZ-affinity record was created live (#7944)"
GRP_B_AFTER_REFUSAL=$(printf '%s' "${AZGROUP_RECORDS}" | jq -r --arg n "grp-b.${ZONE_NAME}" \
  '[.ResourceRecordSets[] | select(.Name == $n and .Type == "TXT") | .ResourceRecords[].Value] | join(",")')
if [ "${GRP_B_AFTER_REFUSAL}" != '"v2"' ]; then
  echo "FAIL [2.7f]: grp-b is '${GRP_B_AFTER_REFUSAL}' after the refused deploy, expected '\"v2\"' (the group was written, #7944)" >&2
  exit 1
fi
AZGROUP_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${AZGROUP_STATE}" ]; then
  echo "FAIL [2.7f]: could not read state after the refused deploy" >&2
  exit 1
fi
AZGROUP_STATE_ROW=$(printf '%s' "${AZGROUP_STATE}" | jq -c '[(.resources.RecordGroup.properties.RecordSets // null | length), ([.resources.RecordGroup.properties.RecordSets[]? | select(has("AZAffinity"))] | length)]')
if [ "${AZGROUP_STATE_ROW}" != "[3,0]" ]; then
  echo "FAIL [2.7f]: state's RecordGroup [record count, records with AZAffinity] is ${AZGROUP_STATE_ROW}, expected [3,0] (the refused group was recorded, #7944)" >&2
  exit 1
fi
echo "    OK [2.7f]: the deploy was refused naming RecordSets[0].AZAffinity, and nothing was written"

CC_REC_RENAME=name,swap,insync,insync2
cc_record_deploy() { # usage: cc_record_deploy <phase> <mode> <log> [deploy flags...]
  local phase="$1" mode="$2" log="$3" rc
  shift 3
  set +e
  CDKD_TEST_RENAME="${CC_REC_RENAME}" CDKD_TEST_CC_RECORD="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes "$@" >"${log}" 2>&1
  rc=$?
  set -e
  cat "${log}"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL [${phase}]: the deploy failed (rc=${rc}, log above)" >&2
    exit 1
  fi
}
cc_record_state() { # prints "<provisionedBy> <physicalId>" of CcWeightedRecord
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
    | jq -r '.resources.CcWeightedRecord | "\(.provisionedBy) \(.physicalId)"'
}
CC_REC_NAME="ccw.${ZONE_NAME}"
CC_REC_LOG=$(mktemp)
echo "==> Phase 2.8a: create CcWeightedRecord (weighted), then move it onto Cloud Control"
cc_record_deploy 2.8a weighted "${CC_REC_LOG}"
cc_record_deploy 2.8a weighted "${CC_REC_LOG}" --recreate-via-cc-api CcWeightedRecord --force-stateful-recreation
CC_REC_STATE=$(cc_record_state)
if [ "${CC_REC_STATE}" != "cc-api ${CC_REC_NAME}|${ZONE_ID}|A|ccw-1" ]; then
  echo "FAIL [2.8a]: CcWeightedRecord state is '${CC_REC_STATE}', expected 'cc-api ${CC_REC_NAME}|${ZONE_ID}|A|ccw-1'" >&2
  exit 1
fi
echo "    OK [2.8a]: CcWeightedRecord is on Cloud Control as ${CC_REC_NAME}|${ZONE_ID}|A|ccw-1"

echo "==> Phase 2.8b: drop SetIdentifier and Weight on the Cloud Control route (#8695)"
cc_record_deploy 2.8b simple "${CC_REC_LOG}" --pin-cc-api CcWeightedRecord
if grep -E 'cc-cleared-sibling\] CcWeightedRecord |CcWeightedRecord .*could not read it back' "${CC_REC_LOG}" >&2; then
  echo "FAIL [2.8b]: the update could not read CcWeightedRecord back (line above): it read the identifier it moved off (#8695)" >&2
  exit 1
fi
CC_REC_STATE=$(cc_record_state)
if [ "${CC_REC_STATE}" != "cc-api ${CC_REC_NAME}|${ZONE_ID}|A|" ]; then
  echo "FAIL [2.8b]: CcWeightedRecord state is '${CC_REC_STATE}', expected 'cc-api ${CC_REC_NAME}|${ZONE_ID}|A|' (#8695)" >&2
  exit 1
fi
CC_REC_RECORDS=$(list_zone_records)
expect_records "${CC_REC_RECORDS}" "${CC_REC_NAME}" A "ccw-1" 0 "the weighted CcWeightedRecord is still live after 2.8b"
expect_records "${CC_REC_RECORDS}" "${CC_REC_NAME}" A "" 1 "the simple CcWeightedRecord is not live after 2.8b"
CC_REC_DRIFT_JSON=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${CC_REC_DRIFT_JSON}" 2>/dev/null
CC_REC_DRIFT_RC=$?
set -e
CC_REC_DRIFT_BUCKET=$(jq -r '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == "CcWeightedRecord") | $bucket] | join(",")' \
  "${CC_REC_DRIFT_JSON}" 2>/dev/null || true)
if [ "${CC_REC_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL [2.8b]: cdkd drift did not report CcWeightedRecord clean (bucket '${CC_REC_DRIFT_BUCKET}', rc=${CC_REC_DRIFT_RC}); pre-fix it was 'deleted' (#8695):" >&2
  cat "${CC_REC_DRIFT_JSON}" >&2
  exit 1
fi
rm -f "${CC_REC_DRIFT_JSON}" "${CC_REC_LOG}"
echo "    OK [2.8b]: CcWeightedRecord records ${CC_REC_NAME}|${ZONE_ID}|A|, is live as a simple record and drifts clean"

PROTECTED_RECORD_NAME="test-renamed.cdkd-test-${ACCOUNT_ID}.internal."
echo "==> Phase 3a: protect ${PROTECTED_RECORD_NAME} (A), then destroy must fail on it (#6549)"
record_protection create "${ZONE_ID}" "${PROTECTED_RECORD_NAME}" A
echo "==> Phase 3a: destroy"
# --verbose is needed: a skipped DELETE logs only at DEBUG, naming the physical id, not the
# logical id.
DESTROY_LOG=$(mktemp)
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force --verbose >"${DESTROY_LOG}" 2>&1
DESTROY_RC=$?
set -e
sed $'s/\x1b\\[[0-9;]*m//g' "${DESTROY_LOG}" | grep -v ' DEBUG ' || true
if [ "${DESTROY_RC}" -eq 0 ]; then
  echo "FAIL: destroy exited 0 over the protected record ${PROTECTED_RECORD_NAME} (issue #6549)" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
if ! grep -F 'Failed to delete record set' "${DESTROY_LOG}" | grep -qF 'has a Route 53 resource record set protection'; then
  if grep -qF 'Failed to delete record set' "${DESTROY_LOG}"; then
    echo "FAIL: destroy failed on a record set, but without the protection note (issue #6549):" >&2
    grep -F 'Failed to delete record set' "${DESTROY_LOG}" >&2
  else
    echo "FAIL: destroy exited ${DESTROY_RC} without failing the protected record's delete (issue #6549)" >&2
  fi
  rm -f "${DESTROY_LOG}"
  exit 1
fi
LIVE_AFTER_JSON=$(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" \
  --region "${REGION}" --output json)
PROTECTED_LEFT=$(printf '%s' "${LIVE_AFTER_JSON}" | jq --arg n "${PROTECTED_RECORD_NAME}" \
  '[.ResourceRecordSets[] | select(.Name == $n and .Type == "A")] | length')
if [ "${PROTECTED_LEFT}" != "1" ]; then
  echo "FAIL: the protected record ${PROTECTED_RECORD_NAME} is not live after the failed destroy (found ${PROTECTED_LEFT})" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
PIPE_LEFT=$(printf '%s' "${LIVE_AFTER_JSON}" | jq --arg n "${PIPE_AWS_NAME}" \
  '[.ResourceRecordSets[] | select(.Name == $n)] | length')
if [ "${PIPE_LEFT}" != "0" ]; then
  echo "FAIL: PipeRecord ${PIPE_AWS_NAME} is still live -- its DELETE did not match the stored record (issue #3890)" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
PROTECTED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
PROTECTED_IN_STATE=$(printf '%s' "${PROTECTED_STATE}" | jq -r \
  '[.resources | to_entries[] | select(.key | startswith("TestARecord")) | .value.physicalId] | join(" ")')
if [ "${PROTECTED_IN_STATE}" != "${EXPECTED_A_RECORD_ID}" ]; then
  echo "FAIL: state's TestARecord is '${PROTECTED_IN_STATE}' after the failed destroy, expected '${EXPECTED_A_RECORD_ID}' (issue #6549)" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
echo "    OK: destroy failed on the protected record, which stays live and in state (#6549)"
if grep -F 'sep|pipe' "${DESTROY_LOG}" | grep -qiE 'does not exist, skipping deletion'; then
  echo "FAIL: destroy skipped PipeRecord's DELETE as already gone (issue #3890):" >&2
  grep -F 'sep|pipe' "${DESTROY_LOG}" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
if grep -F 'PipeRecord' "${DESTROY_LOG}" | grep -qiE 'skip|warn|already deleted|not found'; then
  echo "FAIL: destroy reported PipeRecord as skipped or already gone instead of deleting it (issue #3890):" >&2
  grep -F 'PipeRecord' "${DESTROY_LOG}" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
rm -f "${DESTROY_LOG}"
echo "    OK: destroy deleted PipeRecord with no skip or already-gone report"
expect_records "${LIVE_AFTER_JSON}" "${KEPT_RECORD_NAME}" A "" 1 "destroy deleted the Retain survivor, which no record tracks (#9407)"
expect_records "${LIVE_AFTER_JSON}" "kept-renamed.${ZONE_NAME}" A "" 0 "destroy left RetainRenameRecord's tracked record live (#9407)"
echo "    OK: destroy left the Retain survivor and deleted the tracked record (#9407)"
delete_kept_record "${ZONE_ID}" >/dev/null
if [ "$(list_zone_records | count_records "${KEPT_RECORD_NAME}" A "")" != "0" ]; then
  echo "FAIL: the Retain survivor ${KEPT_RECORD_NAME} is still live after its delete (#9407)" >&2
  exit 1
fi
echo "    OK: the fixture deleted the Retain survivor before the zone's delete"

echo "==> Phase 3b: lift the protection, destroy again"
record_protection delete "${ZONE_ID}" "${PROTECTED_RECORD_NAME}" A
PROTECTED_RECORD_NAME=""
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "hosted zone ${ZONE_ID} still exists after destroy" aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}"
echo "    OK: hosted zone is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

LEFTOVER_LG=$(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "/aws/route53/cdkd-test-${ACCOUNT_ID}.internal" \
  --query 'length(logGroups)' --output text 2>/dev/null)
if [ "${LEFTOVER_LG}" != "0" ]; then
  echo "FAIL: ${LEFTOVER_LG} query-logging log group(s) left behind after destroy" >&2
  aws logs describe-log-groups --region "${REGION}" --log-group-name-prefix "/aws/route53/cdkd-test-${ACCOUNT_ID}.internal" | jq '.logGroups[].logGroupName'
  exit 1
fi
echo "    OK: query-logging log group is gone"

aws route53 delete-reusable-delegation-set --id "${CDKD_TEST_DELEGATION_SET_ID}" >/dev/null
assert_gone "reusable delegation set ${CDKD_TEST_DELEGATION_SET_ID} still exists" aws route53 get-reusable-delegation-set --id "${CDKD_TEST_DELEGATION_SET_ID}"
echo "    OK: reusable delegation set is gone"

echo ""
echo "==> route53 test passed (HostedZoneFeatures + GeoProximityLocation + CidrRoutingConfig + AZAffinity backfills closed + #1160 HostedZoneTags / QueryLoggingConfig removal resets + #3741 record renames + #3890 '|' in a record name + #2762 DelegationSetId + #6549 protected record fails destroy + #9407 Retain rename keeps the old record + clean destroy)"
