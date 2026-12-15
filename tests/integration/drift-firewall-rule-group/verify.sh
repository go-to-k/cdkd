#!/usr/bin/env bash
# verify.sh — issue #8077: `cdkd drift` right after a clean deploy reported
# drift on an AWS::Route53Resolver::FirewallRuleGroup's FirewallRules: Cloud
# Control reads every rule back with a read-only FirewallThreatProtectionId and
# an AWS-filled FirewallDomainRedirectionAction the template omits, and the
# comparator compared each list element whole. Phases:
#   1. deploy two domain lists and a group with two rules (Cloud Control route)
#   2. drift right after the deploy        -> clean (the observed baseline the
#                                             deploy captured)
#   3. strip Rg's observedProperties, so the TEMPLATE is the baseline (the
#      record an older cdkd wrote, or a deploy whose capture did not run — the
#      issue's state had none), then drift -> clean (before #8077: Rg drifted,
#      exit 1 — the negative control)
#   4. change the ALERT rule to ALLOW out of band
#                                          -> drift reports Rg / FirewallRules
#   4b. associate the group with a new VPC -> protected destroy refused (#8310)
#   4c. disable mutation protection in place on the same association
#   5. destroy                             -> association, VPC, group, lists and state gone

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------
cd "$(dirname "$0")"

# Per run, so this run's sweep never deletes a peer run's resources. The stack
# reads the same id.
RUN_ID="$(date +%s)-$$"
export CDKD_INTEG_RUN_ID="${RUN_ID}"
STACK="CdkdDriftFirewallRuleGroupExample-${RUN_ID}"
NAME_PREFIX="cdkd-integ-8077-"
GROUP_NAME="${NAME_PREFIX}rg-${RUN_ID}"
ASSOC_NAME="cdkd-integ-8310-assoc-${RUN_ID}"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_TMP=""

# This run's group ids and domain list ids, by name.
group_ids() {
  aws route53resolver list-firewall-rule-groups --region "${REGION}" \
    --query "FirewallRuleGroups[?Name=='${GROUP_NAME}'].Id" --output text
}
list_ids() {
  aws route53resolver list-firewall-domain-lists --region "${REGION}" \
    --query "FirewallDomainLists[?Name=='${NAME_PREFIX}dl1-${RUN_ID}' || Name=='${NAME_PREFIX}dl2-${RUN_ID}'].Id" \
    --output text
}
vpc_ids() {
  aws ec2 describe-vpcs --region "${REGION}" --filters "Name=tag:CdkdFirewallRun,Values=${RUN_ID}" \
    --query 'Vpcs[].VpcId' --output text
}
associations() {
  aws route53resolver list-firewall-rule-group-associations --region "${REGION}" \
    --query "FirewallRuleGroupAssociations[?Name=='${ASSOC_NAME}']" --output json
}

# A failed protected deploy can leave no state record to drive destroy.
# Only disassociate the exact run name on a VPC tagged by this same run.
# Both the protection change and the disassociation are asynchronous.
cleanup_vpc() {
  local vpc="$1" rows id status protection i
  case "${vpc}" in
    vpc-?*) ;;
    *) echo "WARN: teardown sweep refused: unexpected VPC id '${vpc}'" >&2; return 1 ;;
  esac
  for i in {1..30}; do
    rows="$(associations | jq -r --arg vpc "${vpc}" '
      .[] | select(.VpcId == $vpc) | [.Id, .Status, .MutationProtection] | @tsv')" || return 1
    if [ -z "${rows}" ]; then
      aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" && return 0
    else
      while read -r id status protection; do
        [ "${status}" = COMPLETE ] || continue
        if [ "${protection}" = ENABLED ]; then
          aws route53resolver update-firewall-rule-group-association --region "${REGION}" \
            --firewall-rule-group-association-id "${id}" --mutation-protection DISABLED >/dev/null
        elif [ "${protection}" = DISABLED ]; then
          aws route53resolver disassociate-firewall-rule-group --region "${REGION}" \
            --firewall-rule-group-association-id "${id}" >/dev/null
        fi
      done <<<"${rows}"
    fi
    sleep 4
  done
  return 1
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  case "${ASSOC_NAME}" in
    cdkd-integ-8310-assoc-?*)
      for vpc in $(vpc_ids); do
        cleanup_vpc "${vpc}" || echo "WARN: could not remove this run's VPC ${vpc} and association" >&2
      done
      ;;
    *) echo "WARN: teardown sweep refused: unexpected association name" >&2 ;;
  esac
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  case "${GROUP_NAME}" in
    cdkd-integ-8077-rg-?*)
      for gid in $(group_ids 2>/dev/null); do
        for dl in $(aws route53resolver list-firewall-rules --firewall-rule-group-id "${gid}" --region "${REGION}" \
          --query 'FirewallRules[].FirewallDomainListId' --output text 2>/dev/null); do
          aws route53resolver delete-firewall-rule --firewall-rule-group-id "${gid}" \
            --firewall-domain-list-id "${dl}" --region "${REGION}" >/dev/null 2>&1 || true
        done
        aws route53resolver delete-firewall-rule-group --firewall-rule-group-id "${gid}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      for lid in $(list_ids 2>/dev/null); do
        aws route53resolver delete-firewall-domain-list --firewall-domain-list-id "${lid}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      ;;
    *)
      echo "WARN: teardown sweep refused: GROUP_NAME '${GROUP_NAME}' is outside this fixture's scope" >&2
      ;;
  esac
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  [ -n "${STATE_TMP:-}" ] && rm -f "${STATE_TMP}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

# One field of the state record for a logical id.
record_field() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const r = JSON.parse(s).resources[process.argv[1]];
      console.log(r ? String(r[process.argv[2]]) : "<no record>");
    });' "$1" "$2"
}

# cdkd drift --json for this stack: the drifted logical ids with their change
# paths (`Rg:FirewallRules`), sorted; `|` the not-compared count; `|` the bucket
# Rg landed in (clean / drifted / deleted / notSupported / absent); `|` the
# deleted + notSupported count. So a clean summary proves Rg was compared.
drift_summary() {
  local report
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
  jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[] | .logicalId as $id | .changes[] | "\($id):\(.path)"] | sort | join(",")) + "|" +
    ($r[0].notCompared | length | tostring) + "|" +
    ([("clean", "drifted", "deleted", "notSupported") as $b
      | select([$r[0][$b][]?.logicalId] | index("Rg")) | $b] | first // "absent") + "|" +
    (($r[0].deleted | length) + ($r[0].notSupported | length) | tostring) end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}

echo "==> Phase 1: deploy two domain lists and a rule group with two rules"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
GROUP_ID="$(record_field Rg physicalId)"
ALERT_LIST="$(record_field Dl2 physicalId)"
BLOCK_LIST="$(record_field Dl1 physicalId)"
case "${GROUP_ID}" in rslvr-frg-?*) ;; *) echo "FAIL: Phase 1: state records group id '${GROUP_ID}'" >&2; exit 1 ;; esac
for lid in "${BLOCK_LIST}" "${ALERT_LIST}"; do
  case "${lid}" in rslvr-fdl-?*) ;; *) echo "FAIL: Phase 1: state records list id '${lid}'" >&2; exit 1 ;; esac
done
[ "$(record_field Rg provisionedBy)" = cc-api ] || { echo "FAIL: Phase 1: Rg is not on the Cloud Control route" >&2; exit 1; }
RULES="$(aws route53resolver list-firewall-rules --firewall-rule-group-id "${GROUP_ID}" --region "${REGION}" \
  --query 'length(FirewallRules)' --output text)"
[ "${RULES}" = 2 ] || { echo "FAIL: Phase 1: group ${GROUP_ID} holds ${RULES} rules, expected 2" >&2; exit 1; }
echo "    OK: group ${GROUP_ID} holds 2 rules"

echo "==> Phase 2: drift right after the deploy is clean"
SUMMARY="$(drift_summary)"
[ "${SUMMARY}" = "|0|clean|0" ] || { echo "FAIL: Phase 2: drift not clean right after the deploy: ${SUMMARY}" >&2; exit 1; }
echo "    OK: drift is clean on the observed baseline"

echo "==> Phase 3: drift on the template baseline is clean"
# The deploy captured an observed model holding the AWS-filled members on both
# sides, which a binary without #8077 also compares clean. Dropping it makes the
# template the baseline, where every rule is read back with members the
# template omits. Before #8077: `Rg:FirewallRules|0`.
STATE_TMP="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_TMP}" --region "${REGION}" --only-show-errors
node -e '
const fs = require("fs");
const p = process.argv[1];
const s = JSON.parse(fs.readFileSync(p, "utf8"));
const r = s.resources?.Rg;
if (!r) throw new Error("no state record for Rg");
const rules = r.properties?.FirewallRules;
if (!Array.isArray(rules) || rules.length !== 2) throw new Error("Rg does not template two FirewallRules");
// The premise: the template omits both members the read fills.
for (const rule of rules) {
  if ("FirewallThreatProtectionId" in rule || "FirewallDomainRedirectionAction" in rule) {
    throw new Error("Rg templates a member the fix strips; the control would not discriminate");
  }
}
delete r.observedProperties;
fs.writeFileSync(p, JSON.stringify(s));
' "${STATE_TMP}"
aws s3 cp "${STATE_TMP}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --only-show-errors
[ "$(record_field Rg observedProperties)" = undefined ] \
  || { echo "FAIL: Phase 3: Rg still records observedProperties after the strip" >&2; exit 1; }
SUMMARY="$(drift_summary)"
[ "${SUMMARY}" = "|0|clean|0" ] || { echo "FAIL: Phase 3: drift not clean on the template baseline: ${SUMMARY}" >&2; exit 1; }
echo "    OK: drift is clean on the template baseline"

echo "==> Phase 4: change the ALERT rule to ALLOW out of band"
aws route53resolver update-firewall-rule --firewall-rule-group-id "${GROUP_ID}" \
  --firewall-domain-list-id "${ALERT_LIST}" --action ALLOW --region "${REGION}" >/dev/null
LIVE_ACTION="$(aws route53resolver list-firewall-rules --firewall-rule-group-id "${GROUP_ID}" --region "${REGION}" \
  --query "FirewallRules[?FirewallDomainListId=='${ALERT_LIST}'].Action | [0]" --output text)"
[ "${LIVE_ACTION}" = ALLOW ] || { echo "FAIL: Phase 4: the rule's live action is '${LIVE_ACTION}', expected ALLOW" >&2; exit 1; }
SUMMARY="$(drift_summary)"
[ "${SUMMARY}" = "Rg:FirewallRules|0|drifted|0" ] \
  || { echo "FAIL: Phase 4: drift should report Rg:FirewallRules only, got: ${SUMMARY}" >&2; exit 1; }
# ...and the reported live side is the ALLOW rule, so the drift is the Action.
REPORTED="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json || true)"
ALLOWED="$(jq -r --arg stack "${STACK}" --arg dl "${ALERT_LIST}" '
  [.[] | select(.stack == $stack) | .drifted[] | select(.logicalId == "Rg") | .changes[]
   | select(.path == "FirewallRules") | .awsValue[] | select(.FirewallDomainListId == $dl) | .Action] | join(",")
' <<<"${REPORTED}")" || { echo "FAIL: Phase 4: unreadable drift report: ${REPORTED}" >&2; exit 1; }
[ "${ALLOWED}" = ALLOW ] \
  || { echo "FAIL: Phase 4: the reported live rule for ${ALERT_LIST} has Action '${ALLOWED}', expected ALLOW" >&2; exit 1; }
echo "    OK: the out-of-band Action change is reported as Rg:FirewallRules (live Action ALLOW)"

assert_protection() {
  local expected="$1"
  if ! aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
    jq -e --arg id "${ASSOC_ID}" --arg group "${GROUP_ID}" --arg vpc "${VPC_ID}" --arg expected "${expected}" '
      .resources | .Rg.physicalId == $group and .Vpc.physicalId == $vpc and
      .Association.resourceType == "AWS::Route53Resolver::FirewallRuleGroupAssociation" and
      .Association.provisionedBy == "cc-api" and .Association.physicalId == $id and
      .Association.properties.MutationProtection == $expected' >/dev/null; then
    echo "FAIL: expected the same group, VPC and association with MutationProtection=${expected} in state" >&2
    exit 1
  fi
  if ! aws route53resolver get-firewall-rule-group-association --region "${REGION}" \
    --firewall-rule-group-association-id "${ASSOC_ID}" --output json |
    jq -e --arg id "${ASSOC_ID}" --arg name "${ASSOC_NAME}" --arg group "${GROUP_ID}" \
      --arg vpc "${VPC_ID}" --arg expected "${expected}" '
      .FirewallRuleGroupAssociation | .Id == $id and .Name == $name and
      .FirewallRuleGroupId == $group and .VpcId == $vpc and
      .MutationProtection == $expected and .Status == "COMPLETE"' >/dev/null; then
    echo "FAIL: expected ${ASSOC_ID} with MutationProtection=${expected} in AWS" >&2
    exit 1
  fi
}

echo "==> Phase 4b: --remove-protection must not clear MutationProtection (#8310)"
CDKD_TEST_UPDATE=association node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
ASSOC_ID="$(record_field Association physicalId)"
VPC_ID="$(record_field Vpc physicalId)"
assert_protection ENABLED
PROTECTED_RC=0
PROTECTED_OUT="$(node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force --remove-protection 2>&1)" || PROTECTED_RC=$?
echo "${PROTECTED_OUT}"
if [ "${PROTECTED_RC}" != 2 ] || ! grep -Fq 'cdkd refused to delete AWS::Route53Resolver::FirewallRuleGroupAssociation because MutationProtection is set' <<<"${PROTECTED_OUT}"; then
  echo "FAIL: expected cdkd's protection refusal (rc=${PROTECTED_RC}, #8310)" >&2
  exit 1
fi
assert_protection ENABLED

echo "==> Phase 4c: disable MutationProtection on the same association"
CDKD_TEST_UPDATE=association,unprotect node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_protection DISABLED

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "association ${ASSOC_ID} remains" \
  aws route53resolver get-firewall-rule-group-association --firewall-rule-group-association-id "${ASSOC_ID}" --region "${REGION}"
assert_gone "VPC ${VPC_ID} remains" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
LEFT="$(associations | jq -e 'length')"
[ "${LEFT}" = 0 ] || { echo "FAIL: associations named ${ASSOC_NAME} remain" >&2; exit 1; }
LEFT="$(vpc_ids)"
[ -z "${LEFT}" ] || { echo "FAIL: VPCs of this run remain: ${LEFT}" >&2; exit 1; }
assert_gone "rule group ${GROUP_ID} remains" \
  aws route53resolver get-firewall-rule-group --firewall-rule-group-id "${GROUP_ID}" --region "${REGION}"
for lid in "${BLOCK_LIST}" "${ALERT_LIST}"; do
  assert_gone "domain list ${lid} remains" \
    aws route53resolver get-firewall-domain-list --firewall-domain-list-id "${lid}" --region "${REGION}"
done
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
LEFT="$(list_ids)"
[ -z "${LEFT}" ] || { echo "FAIL: domain lists of this run remain: ${LEFT}" >&2; exit 1; }
LEFT="$(group_ids)"
[ -z "${LEFT}" ] || { echo "FAIL: rule groups named ${GROUP_NAME} remain: ${LEFT}" >&2; exit 1; }
echo "    OK: association, VPC, group, lists and state gone"
trap - EXIT INT TERM
echo ""
echo "[verify] PASS — drift-firewall-rule-group: drift detected, protected destroy refused, unprotected destroy clean"
