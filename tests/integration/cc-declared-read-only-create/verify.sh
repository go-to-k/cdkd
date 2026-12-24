#!/usr/bin/env bash

set -euo pipefail

# Mask account ids in ARNs, on stderr too: AWS CLI errors quote the ARN they were given.
mask() { sed -E 's/:[0-9]{12}:/:<ACCOUNT_ID>:/g'; }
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

STACK="CdkdCcDeclaredReadOnlyCreateExample"
# Cloud Control refuses declared read-only values in some Regions only; this one does (2026-12-24).
REGION="eu-west-3"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG=""

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
physical_id() { state_json | jq -r --arg id "$1" '.resources[$id].physicalId // empty'; }

app_ids() {
  aws appconfig list-applications --region "${REGION}" --output json |
    jq -r '.Items[] | select(.Name == "cdkd-roc-app") | .Id'
}
kafka_arns() {
  aws kafka list-configurations --region "${REGION}" --output json |
    jq -r '.Configurations[] | select(.Name == "cdkd-roc-kafka") | .Arn'
}

# Everything here has a name only this fixture uses.
cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -n "${LOG}" ] && rm -f "${LOG}"
  local id rule
  aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" >/dev/null 2>&1 &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for id in $(app_ids 2>/dev/null); do
    aws appconfig delete-application --application-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  aws cloudwatch delete-alarms --alarm-names cdkd-roc-alarm-a --region "${REGION}" >/dev/null 2>&1
  aws cloudwatch delete-alarms --alarm-names cdkd-roc-alarm-b --region "${REGION}" >/dev/null 2>&1
  for id in $(kafka_arns 2>/dev/null); do
    aws kafka delete-configuration --arn "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  for id in $(aws route53resolver list-firewall-rule-groups --region "${REGION}" \
    --query "FirewallRuleGroups[?Name=='cdkd-roc-rules'].Id" --output text 2>/dev/null); do
    for rule in $(aws route53resolver list-firewall-rules --firewall-rule-group-id "${id}" --region "${REGION}" \
      --query 'FirewallRules[].FirewallDomainListId' --output text 2>/dev/null); do
      aws route53resolver delete-firewall-rule --firewall-rule-group-id "${id}" \
        --firewall-domain-list-id "${rule}" --region "${REGION}" >/dev/null 2>&1
    done
    aws route53resolver delete-firewall-rule-group --firewall-rule-group-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  for id in $(aws route53resolver list-firewall-domain-lists --region "${REGION}" \
    --query "FirewallDomainLists[?Name=='cdkd-roc-domains-a' || Name=='cdkd-roc-domains-b'].Id" --output text 2>/dev/null); do
    aws route53resolver delete-firewall-domain-list --firewall-domain-list-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  aws s3 rm "s3://${STATE_BUCKET:-}/${STATE_KEY}" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  set -eu
}
[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
# Set the traps only after the preflight checks, so an early exit never runs the cleanup.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
echo "==> Pre-run cleanup"; cleanup
LOG="$(mktemp)"

deploy() { # usage: deploy <phase>
  RO_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 |
    tee "${LOG}" | mask
}
left_out() { # usage: left_out <type> <path>
  grep -F "does NOT reach AWS" "${LOG}" | grep -F "($1)" | grep -qF "$2"
}
no_unsettled() {
  if grep -qE 'cc-silent-noop|still shows the previous' "${LOG}"; then
    echo "FAIL: $1 left a read-only value unsettled" >&2
    exit 1
  fi
}
assert_live() { # usage: assert_live <phase>
  local id
  id="$(physical_id App)"
  [ -n "${id}" ] && [ "$(app_ids)" = "${id}" ] ||
    { echo "FAIL: $1: the App record holds '${id}', which is not the application in AWS" >&2; exit 1; }
  id="$(physical_id Rules)"
  aws route53resolver list-firewall-rules --firewall-rule-group-id "${id}" --region "${REGION}" --output json |
    jq -e '(.FirewallRules | length == 2) and ([.FirewallRules[].Priority] | sort == [1, 2])' >/dev/null ||
    { echo "FAIL: $1: the rule group does not hold the two declared rules" >&2; exit 1; }
  [ "$(kafka_arns)" = "$(physical_id Kafka)" ] ||
    { echo "FAIL: $1: the Kafka record is not the configuration in AWS" >&2; exit 1; }
}

echo "==> Phase 1: create with a read-only value declared on every resource"
deploy 1
# cdkd leaves an identifier out in every Region, so this also proves the wording matched below.
left_out AWS::AppConfig::Application ApplicationId ||
  { echo "FAIL: no warning names the read-only ApplicationId" >&2; exit 1; }
REFUSED=0
left_out AWS::CloudWatch::CompositeAlarm Arn && REFUSED=$((REFUSED + 1))
left_out AWS::MSK::Configuration LatestRevision.Revision && REFUSED=$((REFUSED + 1))
left_out AWS::Route53Resolver::FirewallRuleGroup 'FirewallRules.*.FirewallThreatProtectionId' && REFUSED=$((REFUSED + 1))
case "${REFUSED}" in
  3) echo "    OK: Cloud Control refused the values in ${REGION}, and cdkd created without them" ;;
  0) echo "    NOTE: Cloud Control in ${REGION} no longer refuses declared read-only values; the retry was NOT exercised" ;;
  *) echo "FAIL: only ${REFUSED} of 3 creates left their read-only value out" >&2; exit 1 ;;
esac
grep -qE 'declared-one|arn:declared|abc1111' "${LOG}" && { echo "FAIL: the output prints a declared value" >&2; exit 1; }
assert_live "phase 1"
state_json | jq -e '.resources | .App.properties.ApplicationId == "abc1111" and .Alarm.properties.Arn == "arn:declared:one"
    and .Kafka.properties.LatestRevision.Revision == 7
    and .Rules.properties.FirewallRules[0].FirewallThreatProtectionId == "declared-one"' >/dev/null ||
  { echo "FAIL: the record does not hold the template's values" >&2; exit 1; }
echo "    OK: created, and the record follows the template"

echo "==> Phase 1 again: nothing changes"
APP_ID="$(physical_id App)"
deploy 1
grep -qE 'Unchanged: [^0-9]*(\[[0-9]+m)?6' "${LOG}" || { echo "FAIL: the same template was not a no-op" >&2; exit 1; }

echo "==> Phase 2: change only the read-only values"
deploy 2
no_unsettled "phase 2"
assert_live "phase 2"
[ "$(physical_id App)" = "${APP_ID}" ] || { echo "FAIL: phase 2 replaced the application" >&2; exit 1; }
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" 2>&1 | tee "${LOG}" | mask
grep -qF "no drift detected" "${LOG}" || { echo "FAIL: drift after phase 2" >&2; exit 1; }
grep -qF "unsettled" "${LOG}" && { echo "FAIL: drift reports an unsettled property" >&2; exit 1; }
echo "    OK: a clean update, and no drift"

echo "==> Phase 3: a replacement creates again with the value declared"
deploy 3
[ "${REFUSED}" = 0 ] || left_out AWS::CloudWatch::CompositeAlarm Arn ||
  { echo "FAIL: the replacement create did not leave Arn out" >&2; exit 1; }
[ "$(physical_id Alarm)" = "cdkd-roc-alarm-b" ] || { echo "FAIL: the alarm was not replaced" >&2; exit 1; }
echo "    OK: replaced"

echo "==> Phase 4: destroy"
RULES_ID="$(physical_id Rules)"
KAFKA_ARN="$(physical_id Kafka)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | mask
assert_gone "the AppConfig application survived destroy" aws appconfig get-application --application-id "${APP_ID}" --region "${REGION}"
LEFT="$(app_ids)"
[ -z "${LEFT}" ] || { echo "FAIL: AppConfig applications survived destroy: ${LEFT}" >&2; exit 1; }
LEFT="$(aws cloudwatch describe-alarms --alarm-name-prefix cdkd-roc-alarm- --alarm-types CompositeAlarm --region "${REGION}" --query 'CompositeAlarms[].AlarmName' --output text)"
[ -z "${LEFT}" ] || { echo "FAIL: alarms survived destroy: ${LEFT}" >&2; exit 1; }
LEFT="$(kafka_arns)"
[ -z "${LEFT}" ] || { echo "FAIL: ${KAFKA_ARN} survived destroy" >&2; exit 1; }
assert_gone "the rule group survived destroy" aws route53resolver get-firewall-rule-group --firewall-rule-group-id "${RULES_ID}" --region "${REGION}"
assert_gone "state survived destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "==> PASS"
