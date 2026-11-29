#!/usr/bin/env bash
# A CloudWatch Logs resource policy (PolicyDocument, a JSON string) and a log
# group's ResourcePolicyDocument (an object) listing several values at one
# position read as clean in `cdkd drift` whatever order Logs returns them in,
# while an out-of-band principal on each is reported and `drift --revert`
# removes it (go-to-k/cdkd#7264).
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
STACK="CdkdLogsResourcePolicyDriftOrderExample"
GROUP_STACK="CdkdLogsResourcePolicyDriftOrderGroupExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
GROUP_STATE_KEY="cdkd/${GROUP_STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
POLICY_NAME="${STACK}-rp"
TEMPLATE_SERVICES="delivery.logs.amazonaws.com,events.amazonaws.com"
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      for s in "${STACK}" "${GROUP_STACK}"; do
        node "${LOCAL_DIST}" state destroy "${s}" \
          --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
      done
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
state_json() { # [state key]
  aws s3 cp "s3://${STATE_BUCKET}/${1:-${STATE_KEY}}" - --region "${REGION}" --only-show-errors
}
# The policy document as the drift read returns it: Cloud Control GetResource.
live_document() {
  aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::Logs::ResourcePolicy \
    --identifier "${POLICY_NAME}" --output json |
    jq -r '.ResourceDescription.Properties | fromjson | .PolicyDocument'
}
# A document's Principal.Service list, in the order it holds (sorted=1: sorted).
services_of() { # document, sorted (0|1)
  jq -r --argjson sorted "$2" \
    '.Statement[0].Principal.Service | if type == "string" then [.] else . end |
     (if $sorted == 1 then sort else . end) | join(",")' <<<"$1"
}
# The baseline document the drift compares against (observed, else template).
baseline_document() {
  state_json | jq -r --arg p "${STACK}/Rp" '
    [.resources[] | select(.constructPath == $p)] |
    if length != 1 then error("expected one Rp record") else
    .[0] | (.observedProperties // .properties).PolicyDocument end'
}
# cdkd drift --json for one stack: "<drifted logical ids, sorted>|<notCompared count>".
drifted_ids() { # stack
  local report
  report=$(node "${LOCAL_DIST}" drift "$1" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
  jq -r --arg stack "$1" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" + ($r[0].notCompared | length | tostring) end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}
policy_listed() {
  aws logs describe-resource-policies --region "${REGION}" --output json |
    jq -r --arg n "${POLICY_NAME}" '[.resourcePolicies[] | select(.policyName == $n)] | length'
}
# The log group's ResourcePolicyDocument Principal.Service order, as Cloud Control reads it.
group_services() {
  aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::Logs::LogGroup \
    --identifier "${GROUP_NAME}" --output json |
    jq -r '.ResourceDescription.Properties | fromjson | .ResourcePolicyDocument |
      if type == "string" then fromjson else . end | .Statement[0].Principal.Service |
      if type == "string" then [.] else . end | join(",")'
}
# The log group's ResourcePolicyDocument as an object, keys sorted (a list order
# difference is what is left between two of them).
group_document() {
  aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::Logs::LogGroup \
    --identifier "${GROUP_NAME}" --output json |
    jq -cS '.ResourceDescription.Properties | fromjson | .ResourcePolicyDocument |
      if type == "string" then fromjson else . end'
}
# Write the log group's ResourcePolicyDocument out of band, through Cloud
# Control (the handler cdkd itself writes this property with), and wait.
set_group_document() { # document (JSON)
  local token
  token=$(aws cloudcontrol update-resource --region "${REGION}" --type-name AWS::Logs::LogGroup \
    --identifier "${GROUP_NAME}" --output json \
    --patch-document "$(jq -cn --argjson d "$1" '[{op: "replace", path: "/ResourcePolicyDocument", value: $d}]')" |
    jq -r '.ProgressEvent.RequestToken')
  [ -n "${token}" ] || { echo "FAIL: no Cloud Control request token" >&2; exit 1; }
  aws cloudcontrol wait resource-request-success --region "${REGION}" --request-token "${token}"
}
# One read of the policy: the live document, counted in DIFFERED when it differs
# from the baseline STRING (what, before the fix, was reported as drift) and in
# REORDERED when it still differs with formatting and key order folded (a list
# order difference). Beside it, the log group: its object-form document's
# principal order, GROUP_REORDERED when its document differs from the
# baseline's in list order, and its stack's drift, which must be clean too.
DIFFERED=0
REORDERED=0
READS=0
GROUP_ORDERS=""
GROUP_REORDERED=0
read_live() { # label
  local live group_order group_report group_doc
  live=$(live_document) || { echo "FAIL: Cloud Control read failed" >&2; exit 1; }
  READS=$((READS + 1))
  [ "${live}" != "${BASELINE}" ] && DIFFERED=$((DIFFERED + 1))
  # Formatting and key order folded away: what is left differing is list order.
  [ "$(jq -cS . <<<"${live}")" != "$(jq -cS . <<<"${BASELINE}")" ] && REORDERED=$((REORDERED + 1))
  group_order=$(group_services) || { echo "FAIL: Cloud Control log group read failed" >&2; exit 1; }
  GROUP_ORDERS="${GROUP_ORDERS} ${group_order}"
  group_doc=$(group_document) || { echo "FAIL: Cloud Control log group read failed" >&2; exit 1; }
  [ "${group_doc}" != "${GROUP_BASELINE_DOC}" ] && GROUP_REORDERED=$((GROUP_REORDERED + 1))
  group_report=$(drifted_ids "${GROUP_STACK}")
  [ "${group_report}" = "|0" ] || { echo "FAIL: log group drift read ${READS} not clean (live order ${group_order}): ${group_report}" >&2; exit 1; }
  LIVE_ORDER=$(services_of "${live}" 0)
}
expect_drift() { # expected drifted_ids line, label, [stack]
  local got
  got=$(drifted_ids "${3:-${STACK}}")
  [ "${got}" = "$1" ] || { echo "FAIL: $2: drift reported '${got}', expected '$1'" >&2; exit 1; }
  echo "    OK: $2"
}

cleanup
CLEANED_UP=0

echo "==> Deploy the resource policy, and the measured log group in its own stack"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
node "${LOCAL_DIST}" deploy "${GROUP_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(state_json | jq -r '.outputs.PolicyName')" = "${POLICY_NAME}" ] || { echo "FAIL: no PolicyName output" >&2; exit 1; }
GROUP_NAME=$(state_json "${GROUP_STATE_KEY}" | jq -r '.outputs.LogGroupName')
case "${GROUP_NAME}" in /cdkd-integ/?*) ;; *) echo "FAIL: no LogGroupName output" >&2; exit 1 ;; esac
BASELINE=$(baseline_document) || { echo "FAIL: no baseline PolicyDocument in state" >&2; exit 1; }
BASELINE_ORDER=$(services_of "${BASELINE}" 0)
[ "$(services_of "${BASELINE}" 1)" = "${TEMPLATE_SERVICES}" ] || { echo "FAIL: baseline services are '${BASELINE_ORDER}'" >&2; exit 1; }
RP_ID=$(state_json | jq -r --arg p "${STACK}/Rp" '.resources | to_entries[] | select(.value.constructPath == $p) | .key')
[ -n "${RP_ID}" ] || { echo "FAIL: no Rp record in state" >&2; exit 1; }
LG_ID=$(state_json "${GROUP_STATE_KEY}" | jq -r --arg p "${GROUP_STACK}/Lg" '.resources | to_entries[] | select(.value.constructPath == $p) | .key')
[ -n "${LG_ID}" ] || { echo "FAIL: no Lg record in state" >&2; exit 1; }
# The log group's baseline principal order (observed, else template; an object).
GROUP_BASELINE_ORDER=$(state_json "${GROUP_STATE_KEY}" | jq -r --arg id "${LG_ID}" '
  .resources[$id] | (.observedProperties // .properties).ResourcePolicyDocument |
  if type == "string" then fromjson else . end | .Statement[0].Principal.Service | join(",")')
[ "$(tr , "\n" <<<"${GROUP_BASELINE_ORDER}" | sort | paste -sd, -)" = "${TEMPLATE_SERVICES}" ] ||
  { echo "FAIL: log group baseline services are '${GROUP_BASELINE_ORDER}'" >&2; exit 1; }
GROUP_BASELINE_DOC=$(state_json "${GROUP_STATE_KEY}" | jq -cS --arg id "${LG_ID}" '
  .resources[$id] | (.observedProperties // .properties).ResourcePolicyDocument |
  if type == "string" then fromjson else . end')
echo "    OK: Rp baseline holds ${BASELINE_ORDER}"

echo "==> Read drift six times: Rp is clean whatever order Logs returns (#7264)"
for i in 1 2 3 4 5 6; do
  read_live
  expect_drift "|0" "drift read ${i} clean (a read just before it returned ${LIVE_ORDER})"
  [ "${i}" = 6 ] || sleep 5
done

echo "==> Store both policies with every list reversed (the resource policy's keys reordered too): both still read clean"
# Same sets, other order and formatting, written out of band, so a read is
# more likely to differ from the baseline string; DIFFERED counts the reads
# that did.
REVERSED=$(jq -S '.Statement[0] |= (.Principal.Service |= reverse | .Action |= reverse | .Resource |= reverse)' <<<"${BASELINE}")
aws logs put-resource-policy --region "${REGION}" --policy-name "${POLICY_NAME}" \
  --policy-document "${REVERSED}" >/dev/null
REV_LIST='if type == "array" then reverse else . end'
set_group_document "$(jq -c ".Statement[0] |= (.Principal.Service |= ${REV_LIST} | .Action |= ${REV_LIST} | .Resource |= ${REV_LIST})" <<<"${GROUP_BASELINE_DOC}")"
GOT=$(group_services)
[ "$(tr , "\n" <<<"${GOT}" | sort | paste -sd, -)" = "${TEMPLATE_SERVICES}" ] ||
  { echo "FAIL: the reversed log group document changed the principal set: ${GOT}" >&2; exit 1; }
for i in 1 2 3; do
  read_live
  [ "$(services_of "$(live_document)" 1)" = "${TEMPLATE_SERVICES}" ] || { echo "FAIL: the reversed document changed the principal set" >&2; exit 1; }
  expect_drift "|0" "drift read ${i} after the reversed write clean (live order ${LIVE_ORDER})"
  [ "${i}" = 3 ] || sleep 5
done
echo "    OK: ${DIFFERED} of ${READS} reads differed from the baseline string, ${REORDERED} in list order, and drift read each clean"
if [ "${REORDERED}" = 0 ]; then
  echo "    NOTE: no read returned the lists in an order other than the baseline's, so this run did not exercise the reorder (#7264)"
fi

echo "==> Add a principal out of band, then drift --revert"
OOB=$(jq -c '.Statement[0].Principal.Service += ["route53.amazonaws.com"]' <<<"${BASELINE}")
aws logs put-resource-policy --region "${REGION}" --policy-name "${POLICY_NAME}" \
  --policy-document "${OOB}" >/dev/null
[ "$(services_of "$(live_document)" 1)" = "${TEMPLATE_SERVICES},route53.amazonaws.com" ] || { echo "FAIL: the out-of-band principal did not land" >&2; exit 1; }
expect_drift "${RP_ID}|0" "drift reports Rp after the out-of-band principal"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
[ "$(services_of "$(live_document)" 1)" = "${TEMPLATE_SERVICES}" ] || { echo "FAIL: drift --revert left services '$(services_of "$(live_document)" 1)'" >&2; exit 1; }
echo "    OK: drift --revert removed the out-of-band principal"
for i in 1 2 3; do
  expect_drift "|0" "drift read ${i} after --revert clean"
  [ "${i}" = 3 ] || sleep 5
done

echo "    OK: the log group's drift read clean on all ${READS} reads; ${GROUP_REORDERED} returned an order other than the baseline's (orders:${GROUP_ORDERS})"
if [ "${GROUP_REORDERED}" = 0 ]; then
  echo "    NOTE: no log group read returned another order, so this run did not exercise the object-form reorder (#7264)"
fi

echo "==> Add a principal to the log group's policy out of band, then drift --revert"
set_group_document "$(jq -c '.Statement[0].Principal.Service += ["route53.amazonaws.com"]' <<<"${GROUP_BASELINE_DOC}")"
GOT=$(group_services)
[ "$(tr , "\n" <<<"${GOT}" | sort | paste -sd, -)" = "${TEMPLATE_SERVICES},route53.amazonaws.com" ] ||
  { echo "FAIL: the out-of-band log group principal did not land: ${GOT}" >&2; exit 1; }
expect_drift "${LG_ID}|0" "drift reports the log group after the out-of-band principal" "${GROUP_STACK}"
node "${LOCAL_DIST}" drift "${GROUP_STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
GOT=$(group_services)
[ "$(tr , "\n" <<<"${GOT}" | sort | paste -sd, -)" = "${TEMPLATE_SERVICES}" ] ||
  { echo "FAIL: drift --revert left log group services '${GOT}'" >&2; exit 1; }
echo "    OK: drift --revert removed the log group's out-of-band principal"
for i in 1 2 3; do
  expect_drift "|0" "log group drift read ${i} after --revert clean" "${GROUP_STACK}"
  [ "${i}" = 3 ] || sleep 5
done

echo "==> Destroy both stacks and verify the policy, log group and state are gone"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
node "${LOCAL_DIST}" destroy "${GROUP_STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
[ "$(policy_listed)" = 0 ] || { echo "FAIL: resource policy ${POLICY_NAME} still exists" >&2; exit 1; }
[ "$(aws logs describe-log-groups --region "${REGION}" --log-group-name-prefix "${GROUP_NAME}" --output json |
  jq -r --arg n "${GROUP_NAME}" '[.logGroups[] | select(.logGroupName == $n)] | length')" = 0 ] ||
  { echo "FAIL: log group ${GROUP_NAME} still exists" >&2; exit 1; }
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "log group stack state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${GROUP_STATE_KEY}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: a Logs resource policy and a log group policy read clean on every drift read whatever order their lists came back in, an out-of-band principal on each was reported and reverted, clean destroy (#7264)"
