#!/usr/bin/env bash
# A CloudWatch Logs resource policy whose PolicyDocument STRING lists several
# values at one position reads as clean in `cdkd drift` whatever order Logs
# returns them in, while an out-of-band principal is reported and
# `drift --revert` removes it (go-to-k/cdkd#7264).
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
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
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
      node "${LOCAL_DIST}" state destroy "${STACK}" \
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
# The policy document as the drift read returns it: Cloud Control GetResource.
live_document() {
  aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::Logs::ResourcePolicy \
    --identifier "${POLICY_NAME}" --output json |
    jq -r '.ResourceDescription.Properties | fromjson | .PolicyDocument'
}
# A document's Principal.Service list, in the order it holds (sorted=1: sorted).
services_of() { # document, sorted (0|1)
  jq -r --argjson sorted "$2" \
    'fromjson | .Statement[0].Principal.Service | if type == "string" then [.] else . end |
     (if $sorted == 1 then sort else . end) | join(",")' <<<"$1"
}
# The baseline document the drift compares against (observed, else template).
baseline_document() {
  state_json | jq -r --arg p "${STACK}/Rp" '
    [.resources[] | select(.constructPath == $p)] |
    if length != 1 then error("expected one Rp record") else
    .[0] | (.observedProperties // .properties).PolicyDocument end'
}
# cdkd drift --json for this stack: "<drifted logical ids, sorted>|<notCompared count>".
drifted_ids() {
  local report
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
  jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" + ($r[0].notCompared | length | tostring) end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}
policy_listed() {
  aws logs describe-resource-policies --region "${REGION}" --output json |
    jq -r --arg n "${POLICY_NAME}" '[.resourcePolicies[] | select(.policyName == $n)] | length'
}

cleanup
CLEANED_UP=0

echo "==> Deploy the resource policy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(state_json | jq -r '.outputs.PolicyName')" = "${POLICY_NAME}" ] || { echo "FAIL: no PolicyName output" >&2; exit 1; }
BASELINE=$(baseline_document) || { echo "FAIL: no baseline PolicyDocument in state" >&2; exit 1; }
BASELINE_ORDER=$(services_of "${BASELINE}" 0)
[ "$(services_of "${BASELINE}" 1)" = "${TEMPLATE_SERVICES}" ] || { echo "FAIL: baseline services are '${BASELINE_ORDER}'" >&2; exit 1; }
RP_ID=$(state_json | jq -r --arg p "${STACK}/Rp" '.resources | to_entries[] | select(.value.constructPath == $p) | .key')
echo "    OK: baseline holds ${BASELINE_ORDER}"

echo "==> Read drift six times: every read is clean whatever order Logs returns (#7264)"
REORDERED=0
for i in 1 2 3 4 5 6; do
  LIVE=$(live_document) || { echo "FAIL: Cloud Control read failed" >&2; exit 1; }
  LIVE_ORDER=$(services_of "${LIVE}" 0)
  [ "${LIVE_ORDER}" != "${BASELINE_ORDER}" ] && REORDERED=$((REORDERED + 1))
  GOT=$(drifted_ids)
  [ "${GOT}" = "|0" ] || { echo "FAIL: drift read ${i} not clean (live order ${LIVE_ORDER}): ${GOT}" >&2; exit 1; }
  echo "    OK: drift read ${i} clean (a read just before it returned ${LIVE_ORDER})"
  [ "${i}" = 6 ] || sleep 5
done
if [ "${REORDERED}" = 0 ]; then
  echo "    NOTE: no read returned an order other than the baseline's; this run did not exercise the reorder (#7264)"
else
  echo "    OK: ${REORDERED} of 6 reads returned an order other than the baseline's"
fi

echo "==> Add a principal out of band, then drift --revert"
OOB=$(jq -c '.Statement[0].Principal.Service += ["route53.amazonaws.com"]' <<<"${BASELINE}")
aws logs put-resource-policy --region "${REGION}" --policy-name "${POLICY_NAME}" \
  --policy-document "${OOB}" >/dev/null
[ "$(services_of "$(live_document)" 1)" = "${TEMPLATE_SERVICES},route53.amazonaws.com" ] || { echo "FAIL: the out-of-band principal did not land" >&2; exit 1; }
GOT=$(drifted_ids)
[ "${GOT}" = "${RP_ID}|0" ] || { echo "FAIL: drift did not report exactly Rp after the out-of-band principal: ${GOT}" >&2; exit 1; }
echo "    OK: drift reports Rp"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
[ "$(services_of "$(live_document)" 1)" = "${TEMPLATE_SERVICES}" ] || { echo "FAIL: drift --revert left services '$(services_of "$(live_document)" 1)'" >&2; exit 1; }
echo "    OK: drift --revert removed the out-of-band principal"
for i in 1 2 3; do
  GOT=$(drifted_ids)
  [ "${GOT}" = "|0" ] || { echo "FAIL: drift read ${i} after --revert not clean: ${GOT}" >&2; exit 1; }
  [ "${i}" = 3 ] || sleep 5
done
echo "    OK: drift is clean on three reads after --revert"

echo "==> Destroy and verify the policy and state are gone"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
[ "$(policy_listed)" = 0 ] || { echo "FAIL: resource policy ${POLICY_NAME} still exists" >&2; exit 1; }
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: a reordered Logs resource policy read clean on every drift read, an out-of-band principal was reported and reverted, clean destroy (#7264)"
