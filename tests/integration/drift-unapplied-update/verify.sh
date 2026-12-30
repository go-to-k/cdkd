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

STACK="CdkdDriftUnappliedUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
SERVICE_NAME="cdkd-drift-unapplied-svc"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

SERVICE_ID=""
NAMESPACE_ID=""
VPC_ID=""
LOG_GROUP=""
TABLE=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${P2_LOG:-}" ] && rm -f "${P2_LOG}"
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  [ -n "${LOG_GROUP}" ] && aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${TABLE}" ] && aws dynamodb delete-table --table-name "${TABLE}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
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

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -
}
live_policy() {
  aws servicediscovery get-service --id "${SERVICE_ID}" --region "${REGION}" \
    --query 'Service.DnsConfig.RoutingPolicy' --output text
}
run_drift() {
  local want="$1" desc="$2" rc=0 out
  shift 2
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" 2>&1)" || rc=$?
  if [ "${rc}" != "${want}" ]; then
    echo "FAIL: ${desc}: cdkd drift exited ${rc}, expected ${want} (go-to-k/cdkd#8610)" >&2
    echo "${out}" >&2
    exit 1
  fi
  printf '%s' "${out}"
}

echo "==> Phase 1: deploy the baseline (RoutingPolicy MULTIVALUE)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE="$(state_json)"
SERVICE_ID="$(jq -r '.resources.Service.physicalId // empty' <<<"${STATE}")"
NAMESPACE_ID="$(jq -r '.resources.Namespace.physicalId // empty' <<<"${STATE}")"
VPC_ID="$(jq -r '.resources.Vpc.physicalId // empty' <<<"${STATE}")"
LOG_GROUP="$(jq -r '.resources.Logs.physicalId // empty' <<<"${STATE}")"
TABLE="$(jq -r '.resources.Table.physicalId // empty' <<<"${STATE}")"
if [ -z "${SERVICE_ID}" ] || [ -z "${NAMESPACE_ID}" ] || [ -z "${VPC_ID}" ] \
  || [ -z "${LOG_GROUP}" ] || [ -z "${TABLE}" ]; then
  echo "FAIL: the state does not record the service, namespace, VPC, log group and table" >&2
  exit 1
fi
if [ "$(live_policy)" != "MULTIVALUE" ]; then
  echo "FAIL: phase 1 RoutingPolicy is '$(live_policy)', expected MULTIVALUE" >&2
  exit 1
fi
run_drift 0 "phase 1 baseline drift" >/dev/null
echo "    OK: baseline deployed, drift clean"

echo "==> Phase 2: deploy CDKD_TEST_UPDATE=true (RoutingPolicy WEIGHTED)"
P2_LOG="$(mktemp -t cdkd-drift-unapplied-p2.XXXXXX)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${P2_LOG}"
P2_FLAT="$(tr '\n' ' ' <"${P2_LOG}" | tr -s ' ')"
rm -f "${P2_LOG}"
P2_LOG=""
if ! grep -qF "the update reported success, but the read right after it still shows the previous DnsConfig" <<<"${P2_FLAT}"; then
  echo "FAIL: the phase 2 deploy did not warn that DnsConfig was left unapplied (go-to-k/cdkd#8610)" >&2
  exit 1
fi
if [ "$(live_policy)" != "MULTIVALUE" ]; then
  echo "FAIL: phase 2 RoutingPolicy is '$(live_policy)'; Cloud Map was expected to keep MULTIVALUE (go-to-k/cdkd#5373)" >&2
  exit 1
fi
STATE="$(state_json)"
if [ "$(jq -r '.resources.Service.physicalId' <<<"${STATE}")" != "${SERVICE_ID}" ]; then
  echo "FAIL: the service was replaced; the routing policy change must update in place" >&2
  exit 1
fi
RECORDED="$(jq -r '.resources.Service.properties.DnsConfig.RoutingPolicy' <<<"${STATE}")"
UNSETTLED="$(jq -c '.resources.Service.unsettledProperties // []' <<<"${STATE}")"
if [ "${RECORDED}" != "WEIGHTED" ] || [ "${UNSETTLED}" != '["DnsConfig"]' ]; then
  echo "FAIL: the record holds RoutingPolicy='${RECORDED}', unsettledProperties=${UNSETTLED}; expected WEIGHTED and [\"DnsConfig\"] (go-to-k/cdkd#8610)" >&2
  exit 1
fi
echo "    OK: the deploy warned and the record names DnsConfig unsettled"

echo "==> Phase 3: cdkd drift reports the service drifted at DnsConfig"
DRIFT_JSON="$(run_drift 1 "phase 3 drift after the unapplied update" --json)"
PATHS="$(jq -r '.[0].drifted[] | select(.logicalId == "Service") | .changes[].path' <<<"${DRIFT_JSON}")"
if [ "${PATHS}" != "DnsConfig.RoutingPolicy" ]; then
  echo "FAIL: drift did not report Service at DnsConfig.RoutingPolicy (got paths: ${PATHS:-<none>}) (go-to-k/cdkd#8610)" >&2
  echo "${DRIFT_JSON}" >&2
  exit 1
fi
echo "    OK: drift reports Service at DnsConfig.RoutingPolicy (exit 1)"

echo "==> Phase 3b: redeploy CDKD_TEST_UPDATE=true; the mark persists and drift still reports it"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ "$(state_json | jq -c '.resources.Service.unsettledProperties // []')" != '["DnsConfig"]' ]; then
  echo "FAIL: the redeploy cleared the DnsConfig mark while AWS still holds MULTIVALUE (go-to-k/cdkd#8610)" >&2
  exit 1
fi
run_drift 1 "phase 3b drift after the redeploy" >/dev/null

if [ "$(state_json | jq -r '.resources.Service.observedProperties.DnsConfig.RoutingPolicy')" != "WEIGHTED" ]; then
  echo "FAIL: after the redeploy the baseline holds the value AWS still shows, not the sent one (go-to-k/cdkd#9094)" >&2
  exit 1
fi

echo "==> Phase 3c: cdkd drift --revert --yes sends the declared value again and keeps the mark"
REVERT_OUT="$(run_drift 2 "phase 3c drift --revert" --revert --yes)"
if ! grep -qF "not applied by AWS" <<<"${REVERT_OUT}"; then
  echo "FAIL: --revert did not say that AWS did not apply DnsConfig (go-to-k/cdkd#9094)" >&2
  echo "${REVERT_OUT}" >&2
  exit 1
fi
run_drift 1 "phase 3c drift after --revert" >/dev/null
if [ "$(state_json | jq -c '.resources.Service.unsettledProperties // []')" != '["DnsConfig"]' ]; then
  echo "FAIL: --revert cleared the DnsConfig mark (go-to-k/cdkd#8610)" >&2
  exit 1
fi
if [ "$(live_policy)" != "MULTIVALUE" ]; then
  echo "FAIL: --revert changed RoutingPolicy to '$(live_policy)'" >&2
  exit 1
fi
echo "    OK: the redeploy and --revert kept the mark, and drift still reports it"

echo "==> Phase 4: cdkd drift --accept --yes, then a clean drift"
run_drift 0 "phase 4 drift --accept" --accept --yes >/dev/null
STATE="$(state_json)"
if [ "$(jq -c '.resources.Service.unsettledProperties // []' <<<"${STATE}")" != "[]" ]; then
  echo "FAIL: --accept left DnsConfig unsettled (go-to-k/cdkd#8610)" >&2
  exit 1
fi
run_drift 0 "phase 4 drift after --accept" >/dev/null
echo "    OK: --accept cleared the mark; drift is clean"

echo "==> Phase 5: an SDK-route removal the read still showed (go-to-k/cdkd#9108)"
live_desc() {
  aws servicediscovery get-service --id "${SERVICE_ID}" --region "${REGION}" \
    --query 'Service.Description' --output text
}
REFUSAL="Service (AWS::ServiceDiscovery::Service): refused to revert Description"
revert_once() { # usage: revert_once -- sets REVERT_OUT and REVERT_RC; the refusal is asserted first
  REVERT_RC=0
  REVERT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --revert --yes 2>&1)" || REVERT_RC=$?
}
assert_revert_rc() { # usage: assert_revert_rc "<phase>"
  if [ "${REVERT_RC}" != "2" ]; then
    echo "FAIL: $1: cdkd drift --revert exited ${REVERT_RC}, expected 2 (go-to-k/cdkd#9108)" >&2
    echo "${REVERT_OUT}" >&2
    exit 1
  fi
}
CDKD_TEST_UPDATE=true CDKD_TEST_DESC=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ "$(live_desc)" != "cdkd desc" ]; then
  echo "FAIL: phase 5 Description is '$(live_desc)', expected 'cdkd desc' (premise)" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
DESC="$(live_desc)"
if [ "${DESC}" != "None" ]; then
  echo "FAIL: phase 5 removal left Description '${DESC}' (premise)" >&2
  exit 1
fi
STATE="$(state_json)"
if [ "$(jq -r '.resources.Service.provisionedBy // "sdk"' <<<"${STATE}")" != "sdk" ] \
  || [ "$(jq -r '.resources.Service.properties.Description // ""' <<<"${STATE}")" != "" ]; then
  echo "FAIL: the service is not an SDK-route record without Description (premise)" >&2
  exit 1
fi
# The read right after a removal AWS applies late still shows the value: seed what that capture leaves.
SEEDED="$(jq '.resources.Service.observedProperties.Description = "cdkd desc"
  | .resources.Service.sdkRemovalShownKeys = ["Description"]
  | del(.resources.Service.unsettledProperties, .resources.Service.sentUnshownKeys)' <<<"${STATE}")"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null

echo "==> Phase 5a: AWS holds no Description; drift --revert refuses it"
revert_once
LINE="$(grep -F "${REFUSAL}" <<<"${REVERT_OUT}" || true)"
if ! grep -qF "${REFUSAL}: AWS holds what the last deploy left there" <<<"${LINE}"; then
  echo "FAIL: drift --revert did not refuse Description, which the deploy removed (go-to-k/cdkd#9108)" >&2
  echo "${REVERT_OUT}" >&2
  exit 1
fi
if grep -qF "cdkd desc" <<<"${LINE}"; then
  echo "FAIL: the refusal printed the property value" >&2
  exit 1
fi
DESC="$(live_desc)"
if [ "${DESC}" != "None" ]; then
  echo "FAIL: drift --revert put Description '${DESC}' back (go-to-k/cdkd#9108)" >&2
  exit 1
fi
assert_revert_rc "phase 5a"
echo "    OK: the revert kept the deploy's removal"

echo "==> Phase 5b: an out-of-band Description; drift --revert sends the removal again (go-to-k/cdkd#9781)"
aws servicediscovery update-service --id "${SERVICE_ID}" --region "${REGION}" \
  --service 'Description=oob,DnsConfig={DnsRecords=[{Type=A,TTL=60}]}' >/dev/null
for _ in $(seq 1 30); do
  [ "$(live_desc)" = "oob" ] && break
  sleep 2
done
if [ "$(live_desc)" != "oob" ]; then
  echo "FAIL: the out-of-band Description did not land (premise)" >&2
  exit 1
fi
revert_once
if grep -qF "${REFUSAL}" <<<"${REVERT_OUT}" \
  || ! grep -qF "removes Description again, as the last deploy did" <<<"${REVERT_OUT}"; then
  echo "FAIL: drift --revert did not send the removal of Description again (go-to-k/cdkd#9781)" >&2
  echo "${REVERT_OUT}" >&2
  exit 1
fi
# The seeded baseline is the REMOVED value: the revert must leave AWS without it and say so.
DESC="$(live_desc)"
if [ "${DESC}" != "None" ]; then
  echo "FAIL: drift --revert left Description '${DESC}', expected none (go-to-k/cdkd#9781)" >&2
  exit 1
fi
if ! grep -qF "the last deploy removed Description and the revert sent that removal again" <<<"${REVERT_OUT}"; then
  echo "FAIL: drift --revert did not say that AWS holds another value than the recorded one" >&2
  echo "${REVERT_OUT}" >&2
  exit 1
fi
assert_revert_rc "phase 5b"
STATE="$(state_json)"
if [ "$(jq -c '.resources.Service.unsettledProperties // []' <<<"${STATE}")" != "[]" ] \
  || [ "$(jq -r '.resources.Service.physicalId' <<<"${STATE}")" != "${SERVICE_ID}" ]; then
  echo "FAIL: the revert marked Description unsettled or changed the recorded service id" >&2
  exit 1
fi
run_drift 0 "phase 5b --accept" --accept --yes >/dev/null
run_drift 0 "phase 5b drift after --accept" >/dev/null
echo "    OK: the revert removed Description again, never sent the baseline, and --accept settled it"

echo "==> Phase 5c: AWS holds the sent Description in a spelling drift does not fold; the read did not show it"
CDKD_TEST_UPDATE=true CDKD_TEST_DESC=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ "$(live_desc)" != "cdkd desc" ]; then
  echo "FAIL: phase 5c Description is '$(live_desc)', expected 'cdkd desc' (premise)" >&2
  exit 1
fi
aws servicediscovery update-service --id "${SERVICE_ID}" --region "${REGION}" \
  --service 'Description=cdkd-desc,DnsConfig={DnsRecords=[{Type=A,TTL=60}]}' >/dev/null
for _ in $(seq 1 30); do
  [ "$(live_desc)" = "cdkd-desc" ] && break
  sleep 2
done
if [ "$(live_desc)" != "cdkd-desc" ]; then
  echo "FAIL: the respelled Description did not land (premise)" >&2
  exit 1
fi
# The capture a stale read leaves: the baseline holds the value the deploy replaced.
SEEDED="$(state_json | jq '.resources.Service.observedProperties.Description = "stale desc"
  | .resources.Service.sentUnshownKeys = ["Description"]
  | del(.resources.Service.unsettledProperties)')"
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" \
  --content-type application/json >/dev/null
revert_once
LINE="$(grep -F "${REFUSAL}" <<<"${REVERT_OUT}" || true)"
if ! grep -qF "${REFUSAL}: the read right after the last deploy did not show what it left there" <<<"${LINE}"; then
  echo "FAIL: drift --revert did not refuse Description, whose read did not show the sent value (go-to-k/cdkd#9108)" >&2
  echo "${REVERT_OUT}" >&2
  exit 1
fi
if grep -qF "stale desc" <<<"${LINE}" || grep -qF "cdkd-desc" <<<"${LINE}"; then
  echo "FAIL: the refusal printed a property value" >&2
  exit 1
fi
if [ "$(live_desc)" != "cdkd-desc" ]; then
  echo "FAIL: drift --revert changed Description to '$(live_desc)' (go-to-k/cdkd#9108)" >&2
  exit 1
fi
assert_revert_rc "phase 5c"
STATE="$(state_json)"
if [ "$(jq -c '.resources.Service.unsettledProperties // []' <<<"${STATE}")" != '["Description"]' ] \
  || [ "$(jq -c '.resources.Service.sentUnshownKeys // []' <<<"${STATE}")" != '["Description"]' ]; then
  echo "FAIL: the refusal did not mark Description unsettled, or dropped its note (go-to-k/cdkd#9108)" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true CDKD_TEST_DESC=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ "$(live_desc)" != "cdkd desc" ]; then
  echo "FAIL: the deploy after the refusal did not send Description again (got '$(live_desc)') (go-to-k/cdkd#9108)" >&2
  exit 1
fi
if [ "$(state_json | jq -c '.resources.Service.unsettledProperties // []')" != "[]" ]; then
  echo "FAIL: the deploy left Description unsettled after AWS took it" >&2
  exit 1
fi
echo "    OK: the revert refused and marked Description, and the next deploy sent the template's value"

echo "==> Phase 5d: removals whose AWS default reads back, changed outside cdkd (go-to-k/cdkd#9781)"
live_retention() {
  aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
    --query "logGroups[?logGroupName=='${LOG_GROUP}'].retentionInDays | [0]" --output text
}
live_table() { # usage: live_table "<query>"
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" --query "Table.$1" --output text
}
if [ "$(live_retention)" != "7" ] || [ "$(live_table BillingModeSummary.BillingMode)" != "PAY_PER_REQUEST" ]; then
  echo "FAIL: phase 5d starts from retention '$(live_retention)' and '$(live_table BillingModeSummary.BillingMode)' (premise)" >&2
  exit 1
fi
TABLE_ID="$(live_table TableId)"
live_log_group_created() {
  aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
    --query "logGroups[?logGroupName=='${LOG_GROUP}'].creationTime | [0]" --output text
}
LOG_GROUP_CREATED="$(live_log_group_created)"
CDKD_TEST_UPDATE=true CDKD_TEST_DESC=true CDKD_TEST_DEFAULTS=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE="$(state_json)"
if [ "$(jq -c '.resources.Logs.sdkRemovalShownKeys // []' <<<"${STATE}")" != '["RetentionInDays"]' ] \
  || [ "$(jq -c '.resources.Table.sdkRemovalShownKeys // []' <<<"${STATE}")" != '["BillingMode"]' ]; then
  echo "FAIL: the deploy did not record the two removals its read still showed (premise)" >&2
  exit 1
fi
run_drift 0 "phase 5d drift after the removals" >/dev/null
aws logs put-retention-policy --log-group-name "${LOG_GROUP}" --retention-in-days 3 --region "${REGION}"
aws dynamodb update-table --table-name "${TABLE}" --billing-mode PAY_PER_REQUEST --region "${REGION}" >/dev/null
aws dynamodb wait table-exists --table-name "${TABLE}" --region "${REGION}"
if [ "$(live_retention)" != "3" ] || [ "$(live_table BillingModeSummary.BillingMode)" != "PAY_PER_REQUEST" ]; then
  echo "FAIL: the out-of-band retention or billing mode did not land (premise)" >&2
  exit 1
fi
revert_once
if [ "${REVERT_RC}" != "0" ] || grep -qF "refused to revert" <<<"${REVERT_OUT}"; then
  echo "FAIL: drift --revert exited ${REVERT_RC}, expected 0 with no refusal (go-to-k/cdkd#9781)" >&2
  echo "${REVERT_OUT}" >&2
  exit 1
fi
if [ "$(live_retention)" != "None" ]; then
  echo "FAIL: drift --revert left retention '$(live_retention)', expected none (go-to-k/cdkd#9781)" >&2
  exit 1
fi
if [ "$(live_table BillingModeSummary.BillingMode)" != "PROVISIONED" ] \
  || [ "$(live_table ProvisionedThroughput.ReadCapacityUnits)" != "1" ]; then
  echo "FAIL: drift --revert left the table '$(live_table BillingModeSummary.BillingMode)' (go-to-k/cdkd#9781)" >&2
  exit 1
fi
if [ "$(live_table TableId)" != "${TABLE_ID}" ] \
  || [ "$(live_log_group_created)" != "${LOG_GROUP_CREATED}" ]; then
  echo "FAIL: drift --revert replaced the table or the log group (go-to-k/cdkd#9781)" >&2
  exit 1
fi
run_drift 0 "phase 5d drift after the revert" >/dev/null
echo "    OK: the revert reset both properties in place and drift is clean"

echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "the Cloud Map service ${SERVICE_ID} survived destroy" \
  aws servicediscovery get-service --id "${SERVICE_ID}" --region "${REGION}"
assert_gone "the Cloud Map namespace ${NAMESPACE_ID} survived destroy" \
  aws servicediscovery get-namespace --id "${NAMESPACE_ID}" --region "${REGION}"
assert_gone "the VPC ${VPC_ID} survived destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "the table ${TABLE} survived destroy" \
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "the log group ${LOG_GROUP} survived destroy" \
  aws logs describe-log-streams --log-group-name "${LOG_GROUP}" --region "${REGION}"
assert_gone "the state file survived destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroy left nothing behind"

trap - EXIT INT TERM
echo "==> PASS: drift-unapplied-update"
