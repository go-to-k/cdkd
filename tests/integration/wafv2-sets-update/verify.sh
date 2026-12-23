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
STACK="CdkdWafv2SetsUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
deploy_phase() { # CDKD_TEST_UPDATE
  CDKD_TEST_UPDATE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
record_field() { # IpSet|RegexSet|RuleGroup|Acl, jq field
  local vals
  vals=$(state_json | jq -c --arg p "${STACK}/$1" --arg f "$2" \
    '[.resources | to_entries[] | select(.value.constructPath == $p) | if $f == "key" then .key else .value[$f] end]') || return 1
  [ "$(jq 'length' <<<"${vals}")" = 1 ] || { echo "FAIL: expected one $1 record, got ${vals}" >&2; exit 1; }
  jq -r '.[0]' <<<"${vals}"
}
# Physical id format: "<name>|<id>|<scope>".
name_of() { cut -d'|' -f1 <<<"$1"; }
id_of() { cut -d'|' -f2 <<<"$1"; }
live_value() { # IpSet|RegexSet|RuleGroup, physical id
  local name id
  name=$(name_of "$2")
  id=$(id_of "$2")
  case "$1" in
    IpSet)
      aws wafv2 get-ip-set --scope REGIONAL --region "${REGION}" --name "${name}" --id "${id}" \
        --query "join(',', sort(IPSet.Addresses || \`[]\`))" --output text ;;
    RegexSet)
      aws wafv2 get-regex-pattern-set --scope REGIONAL --region "${REGION}" --name "${name}" --id "${id}" \
        --query "join(',', sort(RegexPatternSet.RegularExpressionList[].RegexString || \`[]\`))" --output text ;;
    RuleGroup)
      aws wafv2 get-rule-group --scope REGIONAL --region "${REGION}" --name "${name}" --id "${id}" \
        --query "join(',', sort(RuleGroup.Rules[0].Statement.GeoMatchStatement.CountryCodes || \`[]\`))" --output text ;;
  esac
}
expect_live() { # IpSet|RegexSet|RuleGroup, physical id, expected, label
  local got
  got=$(live_value "$1" "$2") || { echo "FAIL: live read failed for $4" >&2; exit 1; }
  [ "${got}" = "$3" ] || { echo "FAIL: $4: live value is '${got}', expected '$3'" >&2; exit 1; }
  echo "    OK: $4 is '${got}'"
}
drifted_ids() {
  local report
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
  jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" + ($r[0].notCompared | length | tostring) end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}

cleanup
CLEANED_UP=0

echo "==> Deploy the IP set, regex pattern set and rule group, none with a Description"
deploy_phase false
IP_SET=$(record_field IpSet physicalId) || exit 1
REGEX_SET=$(record_field RegexSet physicalId) || exit 1
RULE_GROUP=$(record_field RuleGroup physicalId) || exit 1
for pid in "${IP_SET}" "${REGEX_SET}" "${RULE_GROUP}"; do
  case "${pid}" in ?*'|'?*'|REGIONAL') ;; *) echo "FAIL: unexpected physical id '${pid}'" >&2; exit 1 ;; esac
done
for r in IpSet RegexSet RuleGroup; do
  [ "$(record_field "${r}" provisionedBy)" = cc-api ] || { echo "FAIL: ${r} is not on the Cloud Control route" >&2; exit 1; }
done
expect_live IpSet "${IP_SET}" "192.0.2.0/24" "IP set after the create"
expect_live RegexSet "${REGEX_SET}" "^/admin" "regex set after the create"
expect_live RuleGroup "${RULE_GROUP}" "KP" "rule group after the create"

echo "==> Change one property of each (#7262)"
deploy_phase true
[ "$(record_field IpSet physicalId)" = "${IP_SET}" ] || { echo "FAIL: the IP set was replaced" >&2; exit 1; }
[ "$(record_field RegexSet physicalId)" = "${REGEX_SET}" ] || { echo "FAIL: the regex set was replaced" >&2; exit 1; }
[ "$(record_field RuleGroup physicalId)" = "${RULE_GROUP}" ] || { echo "FAIL: the rule group was replaced" >&2; exit 1; }
expect_live IpSet "${IP_SET}" "192.0.2.0/24,198.51.100.0/24" "IP set after the update"
expect_live RegexSet "${REGEX_SET}" "^/admin,^/debug" "regex set after the update"
expect_live RuleGroup "${RULE_GROUP}" "IR,KP" "rule group after the update"
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift not clean after the update: $(drifted_ids)" >&2; exit 1; }
echo "    OK: drift is clean after the update"

echo "==> Change the IP set and the regex set out of band, then drift --revert"
LOCK=$(aws wafv2 get-ip-set --scope REGIONAL --region "${REGION}" --name "$(name_of "${IP_SET}")" \
  --id "$(id_of "${IP_SET}")" --query LockToken --output text)
aws wafv2 update-ip-set --scope REGIONAL --region "${REGION}" --name "$(name_of "${IP_SET}")" \
  --id "$(id_of "${IP_SET}")" --addresses 203.0.113.0/24 --lock-token "${LOCK}" >/dev/null
LOCK=$(aws wafv2 get-regex-pattern-set --scope REGIONAL --region "${REGION}" --name "$(name_of "${REGEX_SET}")" \
  --id "$(id_of "${REGEX_SET}")" --query LockToken --output text)
aws wafv2 update-regex-pattern-set --scope REGIONAL --region "${REGION}" --name "$(name_of "${REGEX_SET}")" \
  --id "$(id_of "${REGEX_SET}")" --regular-expression-list 'RegexString=^/oob' --lock-token "${LOCK}" >/dev/null
IP_SET_ID=$(record_field IpSet key) || exit 1
REGEX_SET_ID=$(record_field RegexSet key) || exit 1
EXPECTED_DRIFT=$(printf '%s\n%s\n' "${IP_SET_ID}" "${REGEX_SET_ID}" | sort | paste -sd, -)
[ "$(drifted_ids)" = "${EXPECTED_DRIFT}|0" ] || { echo "FAIL: drift did not report exactly the two sets: $(drifted_ids)" >&2; exit 1; }
echo "    OK: drift reports the IP set and the regex set"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect_live IpSet "${IP_SET}" "192.0.2.0/24,198.51.100.0/24" "IP set after drift --revert"
expect_live RegexSet "${REGEX_SET}" "^/admin,^/debug" "regex set after drift --revert"
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift not clean after --revert: $(drifted_ids)" >&2; exit 1; }
echo "    OK: drift is clean after --revert"

ip_set_description() {
  aws wafv2 get-ip-set --scope REGIONAL --region "${REGION}" --name "$(name_of "${IP_SET}")" \
    --id "$(id_of "${IP_SET}")" --query 'IPSet.Description' --output text
}
echo "==> Declare a description on the IP set, then remove it from the template"
deploy_phase desc
[ "$(record_field IpSet physicalId)" = "${IP_SET}" ] || { echo "FAIL: the IP set was replaced" >&2; exit 1; }
DESC=$(ip_set_description) || { echo "FAIL: get-ip-set failed" >&2; exit 1; }
[ "${DESC}" = "declared by the fixture" ] || { echo "FAIL: IP set description is '${DESC}' after declaring it" >&2; exit 1; }
echo "    OK: the declared description is live"
deploy_phase true
[ "$(record_field IpSet physicalId)" = "${IP_SET}" ] || { echo "FAIL: the IP set was replaced" >&2; exit 1; }
DESC=$(ip_set_description) || { echo "FAIL: get-ip-set failed" >&2; exit 1; }
# --output text prints an empty string as an empty line, and an absent one as None.
case "${DESC}" in ''|None) ;; *) echo "FAIL: IP set description is '${DESC}' after removing it from the template" >&2; exit 1 ;; esac
expect_live IpSet "${IP_SET}" "192.0.2.0/24,198.51.100.0/24" "IP set after the description removal"
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift not clean after the description removal: $(drifted_ids)" >&2; exit 1; }
echo "    OK: the removed description is gone and drift is clean"

echo "==> Raise the rule group's capacity: it is replaced and the web ACL follows (#9049)"
ACL=$(record_field Acl physicalId) || exit 1 # an ARN: .../webacl/<name>/<id>
OLD_RULE_GROUP="${RULE_GROUP}"
RULE_GROUP_ID=$(record_field RuleGroup key) || exit 1
# The preview must mark the replacement, so the destructive gate sees it.
DIFF_RC=0
DIFF_OUT=$(CDKD_TEST_UPDATE=capacity node "${LOCAL_DIST}" diff "${STACK}" --fail-on destructive \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || DIFF_RC=$?
[ "${DIFF_RC}" = 1 ] || { echo "FAIL: diff --fail-on destructive exited ${DIFF_RC}: ${DIFF_OUT}" >&2; exit 1; }
grep -q 'Capacity: \[requires replacement\]' <<<"${DIFF_OUT}" || { echo "FAIL: the diff shows no replacement of ${RULE_GROUP_ID}: ${DIFF_OUT}" >&2; exit 1; }
deploy_phase capacity
RULE_GROUP=$(record_field RuleGroup physicalId) || exit 1
[ "$(id_of "${RULE_GROUP}")" != "$(id_of "${OLD_RULE_GROUP}")" ] || { echo "FAIL: the rule group was not replaced" >&2; exit 1; }
CAPACITY=$(aws wafv2 get-rule-group --scope REGIONAL --region "${REGION}" --name "$(name_of "${RULE_GROUP}")" \
  --id "$(id_of "${RULE_GROUP}")" --query RuleGroup.Capacity --output text)
[ "${CAPACITY}" = 50 ] || { echo "FAIL: live capacity is '${CAPACITY}', expected 50" >&2; exit 1; }
expect_live RuleGroup "${RULE_GROUP}" "IR,KP" "rule group after the replacement"
assert_gone "replaced rule group still exists" aws wafv2 get-rule-group --scope REGIONAL --region "${REGION}" \
  --name "$(name_of "${OLD_RULE_GROUP}")" --id "$(id_of "${OLD_RULE_GROUP}")"
[ "$(record_field Acl physicalId)" = "${ACL}" ] || { echo "FAIL: the web ACL was replaced" >&2; exit 1; }
ACL_GROUP=$(aws wafv2 get-web-acl --scope REGIONAL --region "${REGION}" --name "$(cut -d/ -f3 <<<"${ACL}")" --id "${ACL##*/}" \
  --query 'WebACL.Rules[0].Statement.RuleGroupReferenceStatement.ARN' --output text)
case "${ACL_GROUP}" in */"$(id_of "${RULE_GROUP}")") ;; *) echo "FAIL: the web ACL reads '${ACL_GROUP}'" >&2; exit 1 ;; esac
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift not clean after the replacement: $(drifted_ids)" >&2; exit 1; }
echo "    OK: the group was replaced and the web ACL uses the new one"

echo "==> Destroy and verify resources and state are gone"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "IP set still exists" aws wafv2 get-ip-set --scope REGIONAL --region "${REGION}" \
  --name "$(name_of "${IP_SET}")" --id "$(id_of "${IP_SET}")"
assert_gone "regex pattern set still exists" aws wafv2 get-regex-pattern-set --scope REGIONAL --region "${REGION}" \
  --name "$(name_of "${REGEX_SET}")" --id "$(id_of "${REGEX_SET}")"
assert_gone "rule group still exists" aws wafv2 get-rule-group --scope REGIONAL --region "${REGION}" \
  --name "$(name_of "${RULE_GROUP}")" --id "$(id_of "${RULE_GROUP}")"
assert_gone "web ACL still exists" aws wafv2 get-web-acl --scope REGIONAL --region "${REGION}" \
  --name "$(cut -d/ -f3 <<<"${ACL}")" --id "${ACL##*/}"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: description-less WAFv2 IP set, regex set and rule group updated in place, drift --revert restored an out-of-band change, a capacity change replaced the rule group (#9049), clean destroy (#7262)"
